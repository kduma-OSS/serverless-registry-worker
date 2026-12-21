/**
 * Regression tests for legacy constraints with numeric identifiers above 2^53 - 1. 0.5.0
 * compared two such NuGet prerelease identifiers with `Number()`, so different identifiers
 * could compare equal; the current comparator is exact. A translation must therefore refuse
 * such bounds (`unsupported`) instead of widening access or calling a different set
 * `equivalent`. The reference is the frozen 0.5.0 code in `test/fixtures/v050`.
 */

import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { ADAPTERS } from "../../src/adapters/index";
import type { Eco } from "../../src/adapters/types";
import { translateLegacyGrant } from "../../src/core/grantMigration";
import { compileGrants } from "../../src/core/grants";
import {
  PUBLIC_ACCESS_KEY,
  dependencyProposals,
  readPublicAccess,
  resetPublicCache,
  translateConstraint,
} from "../../src/core/public";
import { v050Allows, v050ValidRange } from "../fixtures/v050/oracle";

const LOW = "1.0.0-9007199254740992";
const HIGH = "1.0.0-9007199254740993";

function translate(eco: Eco, versions: string) {
  return translateLegacyGrant({ eco, package: "sdk", versions }, ADAPTERS[eco]);
}

function allowsAfter(eco: Eco, versions: string, version: string): boolean {
  const converted = translate(eco, versions);
  return (
    converted.grant !== null &&
    compileGrants([converted.grant], ADAPTERS[eco]).allows("sdk", version)
  );
}

/** The never-widen guarantee for one constraint and version, against the 0.5.0 code. */
function expectFaithful(eco: Eco, versions: string, version: string): void {
  expect(ADAPTERS[eco].validateVersion(version), `${version} is a valid version`).toBe(true);
  expect(v050ValidRange(eco, versions), `${versions} was valid in 0.5.0`).toBe(true);
  const before = v050Allows(eco, version, versions);
  const after = allowsAfter(eco, versions, version);
  const converted = translate(eco, versions);
  const context = JSON.stringify({
    before,
    after,
    status: converted.status,
    rule: converted.grant,
  });
  if (converted.status === "equivalent") expect(after, context).toBe(before);
  else if (!before) expect(after, context).toBe(false);
}

describe("legacy NuGet bounds that 0.5.0 compared inexactly", () => {
  it.each([
    [`(${LOW},)`, HIGH],
    [`(,${HIGH})`, LOW],
    [`[${LOW}]`, HIGH],
  ])("the review case %s with %s is refused", (versions, version) => {
    // 0.5.0 really compared the two identifiers as equal.
    expect(v050Allows("nuget", LOW, `[${HIGH}]`)).toBe(true);
    expectFaithful("nuget", versions, version);
    const converted = translate("nuget", versions);
    expect(converted.status).toBe("unsupported");
    expect(converted.grant).toBeNull();
    expect(converted.reason).toContain("2^53 - 1");
  });

  it.each([
    ["(1.0.0-9007199254740992,)", "1.0.0-9007199254740993"],
    ["(,1.0.0-9007199254740993)", "1.0.0-9007199254740992"],
    ["[1.0.0-9007199254740992]", "1.0.0-9007199254740993"],
    ["1-9007199254740992.beta", "1.0.0.0-9007199254740993.18446744073709551617.1"],
    ["[1-9007199254740992.9007199254740992,1.2-rc]", "1.0-9007199254740993.11"],
    ["[1-9007199254740993]", "1.0.0-9007199254740992"],
    ["[1.0.0-9007199254740992.rc]", "01.0.0-9007199254740993.rc"],
    ["[1.0.0-9007199254740993,1.0.0-9007199254740992]", "1.0.0-9007199254740992"],
  ])("the audit counterexample %s with %s is refused", (versions, version) => {
    expectFaithful("nuget", versions, version);
    expect(translate("nuget", versions).status).toBe("unsupported");
  });

  it("refuses 2^53 itself, the first identifier that is not exact", () => {
    expect(translate("nuget", "[1.0.0-9007199254740992]").status).toBe("unsupported");
    expect(translate("nuget", "(1.0.0-18446744073709551617,)").status).toBe("unsupported");
    expect(translate("nuget", "[1.0.0-123456789012345678901234567890,2.0.0)").status).toBe(
      "unsupported",
    );
  });

  it("still translates bounds up to 2^53 - 1, whatever the versions", () => {
    for (const versions of [
      "[1.0.0-9007199254740991]",
      "(1.0.0-9007199254740990,)",
      "(,1.0.0-9007199254740991]",
      "[1.0.0-9007199254740990,1.0.0-9007199254740991)",
    ]) {
      expect(translate("nuget", versions).status, versions).not.toBe("unsupported");
      for (const version of [
        "1.0.0-9007199254740990",
        "1.0.0-9007199254740991",
        LOW,
        HIGH,
        "1.0.0-18446744073709551617",
        "1.0.0-9007199254740991.rc",
        "1.0.0-9007199254740993.9007199254740992",
        "2.0.0",
      ]) {
        expectFaithful("nuget", versions, version);
      }
    }
  });

  it("does not refuse a huge id in a version, a release part or a numeric float", () => {
    expect(translate("nuget", "[1.0.0,2.0.0)").status).not.toBe("unsupported");
    expect(translate("nuget", "1.0.0-beta*").status).not.toBe("unsupported");
    expect(translate("nuget", "1.*").status).toBe("equivalent");
    expect(translate("nuget", "[1.0.0-beta9007199254740993]").status).not.toBe("unsupported");
    expect(translate("nuget", "(1.0.0-0,)").status).not.toBe("unsupported");
    expectFaithful("nuget", "[1.0.0,2.0.0)", "1.5.0");
    expectFaithful("nuget", "[1.0.0,2.0.0)", "1.5.0-9007199254740993");
    expectFaithful("nuget", "(1.0.0-1,)", "1.0.0-9007199254740993");
  });

  it('leaves a leading-zero unsafe id to the "did not parse" reason', () => {
    for (const versions of [
      "[1.0.0-0009007199254740992,)",
      "(,1-0009007199254740993]",
      "[,1.0-beta.0009007199254740993]",
    ]) {
      expect(v050ValidRange("nuget", versions), versions).toBe(false);
      const converted = translate("nuget", versions);
      expect(converted.status, versions).toBe("unsupported");
      expect(converted.reason, versions).toContain(
        "it did not parse in 0.5.0 and matched no version",
      );
    }
  });
});

describe("other ecosystems with numbers above 2^53 - 1 (the audit)", () => {
  it("composer: a huge label number is unsupported, never widened", () => {
    for (const versions of [
      "<1.0.0-beta9007199254740993",
      ">=1.0.0-beta9007199254740993",
      "1.0.0-beta9007199254740993",
      "<=1.0.0-beta9007199254740992 || 2.0.0",
    ]) {
      expect(v050ValidRange("composer", versions), versions).toBe(true);
      const converted = translate("composer", versions);
      expect(converted.status, versions).toBe("unsupported");
      expect(converted.grant, versions).toBeNull();
    }
  });

  it("npm, cargo, generic and swift: huge numbers are not a valid range in 0.5.0 either", () => {
    for (const eco of ["npm", "cargo", "generic", "swift"] as const) {
      for (const versions of ["<1.0.0-9007199254740993", ">=9007199254740993.0.0"]) {
        expect(v050ValidRange(eco, versions), `${eco} ${versions}`).toBe(false);
      }
    }
    expect(translate("npm", ">1.0.0-9007199254740993").status).toBe("unsupported");
  });

  it("maven: huge numbers compare exactly in 0.5.0 and now, and never widen", () => {
    for (const [versions, version] of [
      ["[9007199254740993]", "9007199254740992"],
      ["[9007199254740993]", "9007199254740993"],
      ["(,9007199254740992)", "9007199254740993"],
      ["[1.9007199254740992,1.9007199254740993)", "1.9007199254740993"],
      ["[1.9007199254740992,1.9007199254740993)", "1.9007199254740992"],
    ] as const) {
      expectFaithful("maven", versions, version);
    }
  });
});

describe("the 0.5.0 hazards belong to stored grants only", () => {
  const NUGET_REASON =
    "a bound has a numeric identifier above 2^53 - 1, which 0.5.0 compared inexactly";
  const COMPOSER_REASON =
    "a prerelease label has a number above 2^53 - 1, which 0.5.0 compared as text";

  it("nuget: a reversed interval of Number-equal bounds is the inexact bound, not unparsable", () => {
    const versions = `[${HIGH},${LOW}]`;
    expect(v050ValidRange("nuget", versions)).toBe(true);
    expect(translate("nuget", versions)).toEqual({
      status: "unsupported",
      grant: null,
      reason: NUGET_REASON,
    });
    // Truly reversed in 0.5.0 as well: it never parsed.
    const reversed = "[1.0.0-9007199254740993,1.0.0-5]";
    expect(v050ValidRange("nuget", reversed)).toBe(false);
    expect(translate("nuget", reversed).reason).toContain("did not parse in 0.5.0");
  });

  it("nuget: a plain version, the exact form and each side of an interval are bounds", () => {
    for (const versions of [HIGH, `[${HIGH}]`, `(${LOW},)`, `(,${HIGH}]`, `[1.0.0-1,${HIGH})`]) {
      expect(translate("nuget", versions).reason, versions).toBe(NUGET_REASON);
    }
    for (const versions of [
      "1.*",
      "1.0.0-beta*",
      "[1.0.0,2.0.0)",
      "[1.0.0-beta9007199254740993]",
    ]) {
      expect(translate("nuget", versions).reason, versions).not.toBe(NUGET_REASON);
    }
  });

  it("nuget: a manifest constraint with an unsafe bound is translated exactly (a proposal)", () => {
    for (const constraint of [`(${LOW},)`, `[${HIGH}]`, `[1.0.0-1,${HIGH})`]) {
      const translation = translateConstraint("nuget", constraint);
      expect(translation, constraint).toHaveProperty("versions");
      const plan = dependencyProposals(
        {
          eco: "nuget",
          name: "sdk",
          constraints: [constraint],
          versions: [HIGH],
          missing: [HIGH],
          requiredBy: [],
        },
        [],
      );
      expect(plan.untranslatable, constraint).toEqual([]);
      expect(plan.proposals, constraint).toHaveLength(1);
    }
  });

  it("composer: a label with a number above 2^53 - 1 is unsupported with its own reason", () => {
    for (const versions of [
      "<1.0.0-beta9007199254740993",
      ">=1.0.0-BETA9007199254740993",
      "1.0.0-beta9007199254740993",
      "<=1.0.0-rc.beta9007199254740992 || 2.0.0",
      "^1.0.0-RC9007199254740993@beta",
      ">=v1.0.0-beta9007199254740993, <2.0.0",
      "1.0.0-alpha1 - 1.0.0-beta9007199254740993",
      "1.0.0-beta9007199254740993+build",
    ]) {
      expect(v050ValidRange("composer", versions), versions).toBe(true);
      expect(translate("composer", versions), versions).toEqual({
        status: "unsupported",
        grant: null,
        reason: COMPOSER_REASON,
      });
    }
    // 0.5.0 really admitted a version the label sorts above as text.
    expect(v050Allows("composer", "1.0.0-beta1", "<1.0.0-beta9007199254740993")).toBe(true);
  });

  it('composer: what 0.5.0 did not parse keeps the "did not parse" reason', () => {
    for (const versions of [
      "<1.0.0-9007199254740993", // a purely numeric identifier
      "<1.0.0-beta9007199254740993 <<2.0",
      ">>1.0",
    ]) {
      const expected = v050ValidRange("composer", versions);
      const converted = translate("composer", versions);
      if (!expected) expect(converted.reason, versions).toContain("did not parse in 0.5.0");
      else expect(converted.reason, versions).toBe(COMPOSER_REASON);
    }
    expect(v050ValidRange("composer", "<1.0.0-9007199254740993")).toBe(false);
    expect(translate("composer", "<1.0.0-9007199254740993").reason).toContain("did not parse");
    expect(translate("composer", "<1.0.0-beta9007199254740991").status).not.toBe("unsupported");
  });

  it("composer: a manifest constraint is not given the 0.5.0 reasons", () => {
    const translation = translateConstraint("composer", "<1.0.0-beta9007199254740993");
    expect(translation).toHaveProperty("reason");
    expect(JSON.stringify(translation)).not.toContain("0.5.0");
  });
});

describe("NuGet hazards are judged on the parsed bounds", () => {
  const NUGET_REASON =
    "a bound has a numeric identifier above 2^53 - 1, which 0.5.0 compared inexactly";
  const DID_NOT_PARSE = "it did not parse in 0.5.0 and matched no version";

  it("build metadata is not a prerelease: dashes and huge numbers there are harmless", () => {
    for (const [versions, version] of [
      ["[1.0.0+ci-9007199254740993]", "1.0.0"],
      ["1.0.0+build-9007199254740993", "1.0.0"],
      ["1.0.0+build-9007199254740993", "2.0.0"],
      ["[1.0.0+x.9007199254740993-y,2.0.0)", "1.5.0"],
      ["[1.0.0+x.9007199254740993-y,2.0.0)", "2.0.0"],
    ] as const) {
      expect(translate("nuget", versions).status, versions).not.toBe("unsupported");
      expectFaithful("nuget", versions, version);
    }
    expect(allowsAfter("nuget", "[1.0.0+ci-9007199254740993]", "1.0.0")).toBe(true);
  });

  it("a real prerelease with build metadata is still a hazard", () => {
    const converted = translate("nuget", "[1.0.0-9007199254740993+ci-1]");
    expect(converted.status).toBe("unsupported");
    expect(converted.reason).toBe(NUGET_REASON);
  });

  it("a range 0.5.0 rejected for Number-equal bounds stays inactive", () => {
    for (const versions of [
      `[${LOW},${HIGH})`,
      `(${LOW},${HIGH}]`,
      `(${LOW},${HIGH})`,
      `(${HIGH},${LOW})`,
    ]) {
      expect(v050ValidRange("nuget", versions), versions).toBe(false);
      const converted = translate("nuget", versions);
      expect(converted.status, versions).toBe("unsupported");
      expect(converted.grant, versions).toBeNull();
      expect(converted.reason, versions).toContain(DID_NOT_PARSE);
    }
    // Both bounds inclusive: 0.5.0 accepted it (equal), a hazard.
    expect(v050ValidRange("nuget", `[${HIGH},${LOW}]`)).toBe(true);
    expect(translate("nuget", `[${HIGH},${LOW}]`).reason).toBe(NUGET_REASON);
  });

  it("the public-access reader keeps such a stored grant inactive", async () => {
    resetPublicCache();
    await env.AUTH.put(
      PUBLIC_ACCESS_KEY,
      JSON.stringify({
        grants: [{ eco: "nuget", package: "sdk", versions: `[${LOW},${HIGH})` }],
      }),
    );
    try {
      const access = await readPublicAccess(env, { fresh: true });
      expect(access.grants).toEqual([]);
      expect(access.migrationIssues).toMatchObject([{ status: "unsupported", result: null }]);
      expect(access.migrationIssues[0]?.reason).toContain(DID_NOT_PARSE);
    } finally {
      await env.AUTH.delete(PUBLIC_ACCESS_KEY);
      resetPublicCache();
    }
  });
});
