import { describe, expect, it } from "vitest";
import { ADAPTERS } from "../../src/adapters/index";
import { placeholderAdapter } from "../../src/adapters/placeholder";
import type { Eco } from "../../src/adapters/types";
import { migrateLegacyGrants, translateLegacyGrant } from "../../src/core/grantMigration";
import type { Grant } from "../../src/core/grants";

function grant(eco: Eco, versions: string, extra: Partial<Grant> = {}): Grant {
  return { eco, package: "acme/pkg", versions, ...extra };
}

describe("translateLegacyGrant", () => {
  it("keeps the literal * and blank as * for every ecosystem", () => {
    for (const eco of Object.keys(ADAPTERS) as Eco[]) {
      for (const versions of ["*", " * ", "", "  "]) {
        expect(translateLegacyGrant(grant(eco, versions), ADAPTERS[eco])).toEqual({
          status: "equivalent",
          grant: grant(eco, "*"),
          reason: null,
        });
      }
    }
  });

  it("opens nothing for an oci grant, which 0.5.0 did not have", () => {
    expect(translateLegacyGrant(grant("oci", "1.*"), ADAPTERS.oci)).toMatchObject({
      status: "unsupported",
      grant: null,
    });
  });

  it("translates a native constraint and keeps the other fields", () => {
    const g = grant("npm", "^1.0 || ^3.0", {
      package: "@acme/*",
      transitive: false,
      dependency: true,
    });
    expect(translateLegacyGrant(g, ADAPTERS.npm)).toEqual({
      status: "equivalent",
      grant: { ...g, versions: "1.* || 3.*" },
      reason: null,
    });
    expect(g.versions).toBe("^1.0 || ^3.0");
  });

  it("never reads the old text with the new grammar", () => {
    // npm `1.2.3` is an exact version; the new grammar would reject it, and `1.2` is a line.
    expect(translateLegacyGrant(grant("npm", "1.2.3"), ADAPTERS.npm).grant?.versions).toBe(
      "=1.2.3",
    );
    expect(translateLegacyGrant(grant("composer", "1.2"), ADAPTERS.composer).grant?.versions).toBe(
      "=1.2.0",
    );
    expect(translateLegacyGrant(grant("cargo", "1.2"), ADAPTERS.cargo).grant?.versions).toBe(
      ">=1.2.0 <2.0.0",
    );
  });

  it("reports narrowed translations with their reason", () => {
    const result = translateLegacyGrant(grant("maven", "[1.0,2.0)"), ADAPTERS.maven);
    expect(result).toEqual({
      status: "narrowed",
      grant: grant("maven", ">=1.0 <2.0"),
      reason: "prereleases inside the range are no longer included",
    });
  });

  it("is unsupported when any alternative is unsupported", () => {
    expect(translateLegacyGrant(grant("composer", "^1.0 || !=2.0"), ADAPTERS.composer)).toEqual({
      status: "unsupported",
      grant: null,
      reason: expect.stringContaining("!="),
    });
    expect(translateLegacyGrant(grant("maven", "[1.0,2.0),(,)"), ADAPTERS.maven).status).toBe(
      "unsupported",
    );
  });

  it("makes a constraint that never parsed in 0.5.0 unsupported", () => {
    expect(translateLegacyGrant(grant("npm", "not a range"), ADAPTERS.npm)).toEqual({
      status: "unsupported",
      grant: null,
      reason: "it did not parse in 0.5.0 and matched no version",
    });
  });

  it("never turns a native match-all into *", () => {
    expect(translateLegacyGrant(grant("nuget", "*-*"), ADAPTERS.nuget).grant?.versions).toBe(
      ">=0.0.0 @pre",
    );
    // The literal `*` is the grant `*`; only the adapter sees NuGet's native `*` (stable only).
    expect(ADAPTERS.nuget.translateLegacyVersions("*").versions).toBe(">=0.0.0");
    // A blank constraint called on the adapter directly is never the bare `*` either.
    expect(ADAPTERS.nuget.translateLegacyVersions("").versions).toBe(">=0.0.0 @pre");
    expect(translateLegacyGrant(grant("npm", "x"), ADAPTERS.npm).grant?.versions).toBe(">=0.0.0");
    expect(translateLegacyGrant(grant("maven", "(,)"), ADAPTERS.maven).grant).toBeNull();
    expect(translateLegacyGrant(grant("maven", "[,]"), ADAPTERS.maven).grant).toBeNull();
  });

  it("replaces the translation by its canonical form (the safety net)", () => {
    const adapter = {
      ...ADAPTERS.npm,
      translateLegacyVersions: () => ({
        status: "equivalent" as const,
        versions: "1.*   ||   =2.0.0",
        reason: null,
      }),
    };
    expect(translateLegacyGrant(grant("npm", "whatever"), adapter).grant?.versions).toBe(
      "1.* || =2.0.0",
    );
  });

  it("rejects a translation the grammar does not parse", () => {
    const stub = (versions: string) => ({
      ...ADAPTERS.npm,
      translateLegacyVersions: () => ({ status: "equivalent" as const, versions, reason: null }),
    });
    for (const bad of ["1.2.3", "^1.0", "1.* ||", ">= 1.0.0", "=not-a-version", "1.2.3.*"]) {
      const result = translateLegacyGrant(grant("npm", "x"), stub(bad));
      expect(result.status, bad).toBe("unsupported");
      expect(result.grant).toBeNull();
      expect(result.reason, bad).toContain("is not valid");
    }
  });

  it("enforces the length and clause limits", () => {
    const many = Array.from({ length: 65 }, (_, i) => `=1.0.${i}`).join(" || ");
    const adapter = {
      ...ADAPTERS.npm,
      translateLegacyVersions: () => ({
        status: "equivalent" as const,
        versions: many,
        reason: null,
      }),
    };
    expect(translateLegacyGrant(grant("npm", "x"), adapter).status).toBe("unsupported");
    const long = Array.from({ length: 64 }, (_, i) => `=1.0.${i}-${"a".repeat(20)}`).join(" || ");
    const wide = {
      ...adapter,
      translateLegacyVersions: () => ({
        status: "equivalent" as const,
        versions: long,
        reason: null,
      }),
    };
    const rejected = translateLegacyGrant(grant("npm", "x"), wide);
    expect(rejected.status).toBe("unsupported");
    // The quoted translation is truncated, not embedded whole.
    expect(rejected.reason?.length).toBeLessThan(300);
    expect(rejected.reason).toContain("...");
  });

  it("refuses a translation that came out as *", () => {
    const adapter = {
      ...ADAPTERS.npm,
      translateLegacyVersions: () => ({
        status: "equivalent" as const,
        versions: "*",
        reason: null,
      }),
    };
    expect(translateLegacyGrant(grant("npm", "x"), adapter)).toEqual({
      status: "unsupported",
      grant: null,
      reason: expect.stringContaining("`*`"),
    });
  });

  it("treats an adapter's unsupported result as such, whatever versions it carries", () => {
    const adapter = {
      ...ADAPTERS.npm,
      translateLegacyVersions: () => ({
        status: "unsupported" as const,
        versions: "1.*",
        reason: "nope",
      }),
    };
    expect(translateLegacyGrant(grant("npm", "x"), adapter)).toEqual({
      status: "unsupported",
      grant: null,
      reason: "nope",
    });
  });

  it("works with the placeholder adapter", () => {
    expect(
      translateLegacyGrant(grant("npm", "^2.1"), placeholderAdapter("npm")).grant?.versions,
    ).toBe(">=2.1.0 <3.0.0");
  });
});

describe("migrateLegacyGrants", () => {
  const lists = {
    read: [
      grant("npm", "^1.0"),
      grant("maven", "[1.0,2.0)", { package: "org.acme:lib", transitive: false }),
      grant("composer", "!=1.0.0", { package: "acme/x" }),
      grant("nuget", "*", { package: "Acme.*" }),
    ],
    publish: [grant("cargo", "1.2", { package: "crate" }), grant("npm", "1.2.3.4.5")],
    yank: [],
    delete: [grant("maven", "(,)"), grant("swift", "1.2.x")],
  };

  it("keeps active grants and reports the rest with stable ids", () => {
    const { grants, issues } = migrateLegacyGrants(lists);
    expect(grants).toEqual({
      read: [
        grant("npm", "1.*"),
        grant("maven", ">=1.0 <2.0", { package: "org.acme:lib", transitive: false }),
        grant("nuget", "*", { package: "Acme.*" }),
      ],
      publish: [grant("cargo", ">=1.2.0 <2.0.0", { package: "crate" })],
      yank: [],
      delete: [grant("swift", "1.2.*")],
    });
    expect(issues).toEqual([
      {
        id: "read-1",
        role: "read",
        status: "narrowed",
        original: lists.read[1],
        result: grants.read[1],
        reason: "prereleases inside the range are no longer included",
      },
      {
        id: "read-2",
        role: "read",
        status: "unsupported",
        original: lists.read[2],
        result: null,
        reason: expect.stringContaining("!="),
      },
      {
        id: "publish-1",
        role: "publish",
        status: "unsupported",
        original: lists.publish[1],
        result: null,
        reason: "it did not parse in 0.5.0 and matched no version",
      },
      {
        id: "delete-0",
        role: "delete",
        status: "unsupported",
        original: lists.delete[0],
        result: null,
        reason: expect.stringContaining("every version"),
      },
    ]);
  });

  it("accepts missing roles and is deterministic", () => {
    expect(migrateLegacyGrants({})).toEqual({
      grants: { read: [], publish: [], yank: [], delete: [] },
      issues: [],
    });
    expect(migrateLegacyGrants(lists)).toEqual(migrateLegacyGrants(lists));
  });

  it("leaves invalid legacy Maven subgroup patterns inactive and keeps issue indexes", () => {
    const { grants, issues } = migrateLegacyGrants({
      read: [
        grant("maven", "*", { package: "com.acme.*:*" }),
        grant("maven", "[1.0,2.0)", { package: "com.acme:*" }),
      ],
    });
    expect(grants.read).toEqual([grant("maven", ">=1.0 <2.0", { package: "com.acme:*" })]);
    expect(issues.map((issue) => issue.id)).toEqual(["read-1"]);
  });

  it("does not modify its input", () => {
    const copy = structuredClone(lists);
    migrateLegacyGrants(lists);
    expect(lists).toEqual(copy);
  });

  it("translates the grants of every ecosystem, enabled or not", () => {
    const { grants, issues } = migrateLegacyGrants({
      read: (Object.keys(ADAPTERS) as Eco[]).map((eco) => grant(eco, "*")),
    });
    expect(grants.read).toHaveLength(Object.keys(ADAPTERS).length);
    expect(issues).toEqual([]);
  });
});
