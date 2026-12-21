import { describe, expect, it } from "vitest";
import { ADAPTERS } from "../../src/adapters/index";
import type { Eco } from "../../src/adapters/types";
import { compileGrants, validateGrant, type Grant } from "../../src/core/grants";
import {
  MAX_GRANT_VERSIONS_CLAUSES,
  MAX_GRANT_VERSIONS_LENGTH,
  formatGrantVersions,
  parseGrantVersions,
} from "../../src/core/grantVersions";
import { parsePublicAccess } from "../../src/core/public";
import { translateLegacyGrant } from "../../src/core/grantMigration";

const ECOS = Object.keys(ADAPTERS) as Eco[];

/** mulberry32: a small seeded generator, so a failure reproduces. */
function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function refusal(fn: () => unknown): { message: string; details: Record<string, unknown> } {
  try {
    fn();
  } catch (error) {
    const e = error as { message: string; details?: Record<string, unknown> };
    return { message: e.message, details: e.details ?? {} };
  }
  throw new Error("expected a refusal");
}

const LONG = Array.from({ length: 60 }, (_, i) => `=1.0.0-beta.${100 + i}`).join("||");

describe("the limits apply to the canonical text", () => {
  it("rejects an accepted-looking input whose canonical text is over the limit", () => {
    expect(LONG.length).toBeLessThanOrEqual(MAX_GRANT_VERSIONS_LENGTH);
    const error = refusal(() =>
      validateGrant({ eco: "npm", package: "@acme/sdk", versions: LONG }),
    );
    expect(error.message).toContain("once written canonically");
    expect(error.details["clause"]).toBeNull();
    expect(error.details["example"]).toEqual(expect.any(String));
  });

  it("round-trips an expression just under the limit through grants and public storage", () => {
    const versions = Array.from({ length: 50 }, (_, i) => `=1.0.0-beta.${100 + i}`).join(" || ");
    expect(versions.length).toBeLessThanOrEqual(MAX_GRANT_VERSIONS_LENGTH);
    const grant = validateGrant({ eco: "npm", package: "@acme/sdk", versions });
    expect(grant.versions).toBe(versions);
    expect(compileGrants([grant], ADAPTERS.npm).allows("@acme/sdk", "1.0.0-beta.100")).toBe(true);
    const list = parsePublicAccess({ grantSyntax: 2, grants: [grant] });
    expect(list.grants).toEqual([grant]);
  });

  // Translator output is already canonical, so only hand-written input reaches the
  // canonical-length branch (the validateGrant test above); a translation is refused by the
  // raw-length check.
  it("makes a 0.5.0 translation that is over the limit unsupported", () => {
    const alternatives = (count: number) =>
      Array.from({ length: count }, (_, i) => `1.0.${i}-beta.${100 + i}`).join(" || ");
    const inputs = {
      npm: alternatives(60),
      maven: Array.from({ length: 60 }, (_, i) => `[1.${i}.0,1.${i}.5)`).join(","),
      nuget: `[1.0.0-${"a".repeat(1100)}]`,
    } as const;
    expect(inputs.npm.length).toBe(1126);
    for (const eco of ["npm", "maven", "nuget"] as const) {
      const result = translateLegacyGrant(
        { eco, package: "x", versions: inputs[eco] },
        ADAPTERS[eco],
      );
      expect(result.status).toBe("unsupported");
      expect(result.grant).toBeNull();
      expect(result.reason).toContain("expression too long (more than 1024 characters)");
    }
  });

  it("translates an expression just under the limit and round-trips it", () => {
    const legacy = Array.from({ length: 50 }, (_, i) => `1.0.${i}-beta.${100 + i}`).join(" || ");
    const result = translateLegacyGrant(
      { eco: "npm", package: "x", versions: legacy },
      ADAPTERS.npm,
    );
    expect(result.status).toBe("equivalent");
    expect(result.grant).not.toBeNull();
    const grant = validateGrant(result.grant as Grant);
    expect(grant.versions.length).toBeLessThanOrEqual(MAX_GRANT_VERSIONS_LENGTH);
    const parsed = parseGrantVersions(grant.versions, ADAPTERS.npm);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(formatGrantVersions(parsed.value)).toBe(grant.versions);
  });

  it("still limits the clause count", () => {
    const many = Array.from({ length: MAX_GRANT_VERSIONS_CLAUSES + 1 }, () => "=1.0.0").join("||");
    expect(parseGrantVersions(many, ADAPTERS.npm).ok).toBe(false);
  });
});

describe("parse, format and parse again is a fixed point", () => {
  const ATOMS = [
    "*",
    "1.*",
    "1.2.*",
    "10.20.*",
    "=1.0.0",
    "=1.2.3",
    "=1.0.0-beta.1",
    "=1.0.0-rc.12",
    "1.2.* @pre",
    "1.0.0-*",
    "1.0.0-beta.*",
    "2.0.0-rc.*",
    ">=1.0.0",
    ">1.0.0 <2.0.0",
    ">=1.0.0 <=2.5.0 @pre",
    "<3.0.0",
    ">=1.0.0-beta.1 <2.0.0",
    "=1.0.0-alpha",
    "=1.0.0.0",
    "=1.0",
    "=1",
  ];
  const SPACES = ["", " ", "  ", "\t", "\n"];

  for (const eco of ECOS) {
    it(`${eco}: generated expressions`, () => {
      const next = rng(0xc0ffee + eco.length);
      const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)] as T;
      let accepted = 0;
      for (let round = 0; round < 600; round++) {
        // Mostly short expressions, some close to (and over) the limits.
        const count = round % 10 === 0 ? 20 + Math.floor(next() * 60) : 1 + Math.floor(next() * 4);
        const clauses = Array.from({ length: count }, (_, i) =>
          round % 10 === 0 && i > 0 ? `=1.0.0-beta.${i + 99}` : pick(ATOMS),
        );
        const text = clauses
          .map((c) => `${pick(SPACES)}${c}${pick(SPACES)}`)
          .join(pick(["||", " || ", "  ||\t"]));
        const first = parseGrantVersions(text, ADAPTERS[eco]);
        if (!first.ok) continue;
        accepted++;
        const canonical = formatGrantVersions(first.value);
        expect(canonical.length).toBeLessThanOrEqual(MAX_GRANT_VERSIONS_LENGTH);
        const second = parseGrantVersions(canonical, ADAPTERS[eco]);
        if (!second.ok) throw new Error(`${eco} ${JSON.stringify(text)} -> ${canonical}`);
        expect(formatGrantVersions(second.value)).toBe(canonical);
        expect(second.value).toEqual(first.value);
      }
      expect(accepted).toBeGreaterThan(50);
    });
  }
});
