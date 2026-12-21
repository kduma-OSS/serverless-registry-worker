import { describe, expect, it } from "vitest";
import { ADAPTERS } from "../../src/adapters/index";
import type { Eco, LegacyVersionsTranslation } from "../../src/adapters/types";

type Status = LegacyVersionsTranslation["status"];

/** `[native constraint, translation (null when unsupported), status]`. */
type Row = [string, string | null, Status];

function translate(eco: Eco, constraint: string): LegacyVersionsTranslation {
  return ADAPTERS[eco].translateLegacyVersions(constraint);
}

function check(eco: Eco, rows: Row[]): void {
  for (const [old, expected, status] of rows) {
    const t = translate(eco, old);
    expect({ old, versions: t.versions, status: t.status }, `${eco} ${old}`).toEqual({
      old,
      versions: expected,
      status,
    });
    expect(t.reason === null, `${eco} ${old} reason`).toBe(status === "equivalent");
  }
}

const NPM_ROWS: Row[] = [
  ["1.2", "1.2.*", "equivalent"],
  ["1.2.x", "1.2.*", "equivalent"],
  ["1.2.*", "1.2.*", "equivalent"],
  ["1", "1.*", "equivalent"],
  ["^1.0", "1.*", "equivalent"],
  ["^1.0 || ^3.0", "1.* || 3.*", "equivalent"],
  ["^1.2.3", ">=1.2.3 <2.0.0", "equivalent"],
  ["^0.2.3", ">=0.2.3 <0.3.0", "equivalent"],
  ["^0", "0.*", "equivalent"],
  ["~1.2.3", ">=1.2.3 <1.3.0", "equivalent"],
  ["~1.2", "1.2.*", "equivalent"],
  ["~1", "1.*", "equivalent"],
  [">=1.2.0-beta.1 <2.0.0", ">=1.2.0-beta.1 <2.0.0", "equivalent"],
  ["^1.2.3-beta.2", ">=1.2.3-beta.2 <2.0.0", "equivalent"],
  ["x", ">=0.0.0", "equivalent"],
  ["X.X", ">=0.0.0", "equivalent"],
  ["1.2.3", "=1.2.3", "equivalent"],
  ["=1.2.3-rc.1", "=1.2.3-rc.1", "equivalent"],
  ["v1.2.3", "=1.2.3", "equivalent"],
  ["1.2.3 - 2.3.4", ">=1.2.3 <=2.3.4", "equivalent"],
  ["1.0 - 2.0", ">=1.0.0 <2.1.0", "equivalent"],
  [">1.2", ">=1.3.0", "equivalent"],
  ["<=1.2", "<1.3.0", "equivalent"],
  [">=1.0.0 >=1.2.0 <3", ">=1.2.0 <3.0.0", "equivalent"],
  [">1.0.0 >=1.0.0 <=2.0.0 <2.0.0", ">1.0.0 <2.0.0", "equivalent"],
  [">=1.0.0-rc.1 >=1.2.0 <2.0.0", ">=1.2.0 <2.0.0", "equivalent"],
  ["=1.2.3 >=1.0.0", "=1.2.3", "equivalent"],
  ["=1.2.3 =1.2.3", "=1.2.3", "equivalent"],
  ["^1.2 || 1.2.* || ^1.2", ">=1.2.0 <2.0.0 || 1.2.*", "equivalent"],
  ["^1.0 || ^1.0.0", "1.*", "equivalent"],
  [">=1.0.0 <1.1.0", ">=1.0.0 <1.1.0", "equivalent"],
  ["~1.0.0", "1.0.*", "equivalent"],
  [">=0.0.0 <1.0.0", ">=0.0.0 <1.0.0", "equivalent"],
  ["0.x", "0.*", "equivalent"],
  [">=1.0.0 <=1.0.0", ">=1.0.0 <=1.0.0", "equivalent"],
  ["<2.0.0", "<2.0.0", "equivalent"],
  [">1.0.0", ">1.0.0", "equivalent"],
  // Contradictory sets and the `NEVER` set match nothing and are dropped.
  [">2.0.0 <1.0.0 || 1.2.*", "1.2.*", "equivalent"],
  ["=1.0.0 =2.0.0 || ^3.0", "3.*", "equivalent"],
  ["=1.0.0 >=2.0.0 || ^3.0", "3.*", "equivalent"],
  [">* || 1.2.*", "1.2.*", "equivalent"],
  [">=1.0.0 <1.0.0 || 2.*", "2.*", "equivalent"],
  [">=1.0.0 <1.0.0", null, "unsupported"],
  [">*", null, "unsupported"],
  [">2.0.0 <1.0.0", null, "unsupported"],
  // Not parsable in 0.5.0: matched nothing.
  ["1.2.3.4", null, "unsupported"],
  ["^^1.0", null, "unsupported"],
  ["!=1.0.0", null, "unsupported"],
  [">=1.0.0 || ", null, "unsupported"],
  ["1.0.0 ||", null, "unsupported"],
];

describe("translateLegacyVersions: npm, generic and swift (dialect npm)", () => {
  for (const eco of ["npm", "generic", "swift"] as const) {
    it(`translates the ${eco} table`, () => {
      check(eco, NPM_ROWS);
    });
  }

  it("explains why an unparsable constraint is unsupported", () => {
    expect(translate("npm", "1.2.3.4").reason).toBe(
      "it did not parse in 0.5.0 and matched no version",
    );
    expect(translate("npm", ">=1.0.0 <1.0.0").reason).toBe("it matches no version");
  });
});

describe("translateLegacyVersions: composer", () => {
  it("translates the composer table", () => {
    check("composer", [
      ["1.2", "=1.2.0", "equivalent"],
      ["1", "=1.0.0", "equivalent"],
      ["1.2.*", "1.2.*", "equivalent"],
      ["1.*", "1.*", "equivalent"],
      ["1.2.3", "=1.2.3", "equivalent"],
      ["==1.2.3", "=1.2.3", "equivalent"],
      ["^1.2", ">=1.2.0 <2.0.0", "equivalent"],
      ["~1.2", ">=1.2.0 <2.0.0", "equivalent"],
      ["~1.2.3", ">=1.2.3 <1.3.0", "equivalent"],
      [">=1.0 <2.0", ">=1.0.0 <2.0.0", "equivalent"],
      [">=1.0,<2.0", ">=1.0.0 <2.0.0", "equivalent"],
      [">=1.0, <2.0", ">=1.0.0 <2.0.0", "equivalent"],
      [">=1.0@dev", ">=1.0.0", "equivalent"],
      ["^1.0 | ^3.0", "1.* || 3.*", "equivalent"],
      ["*", ">=0.0.0", "equivalent"],
      ["@dev", ">=0.0.0", "equivalent"],
      ["1.0.0-rc2", ">=1.0.0-rc.2 <=1.0.0-rc.2", "equivalent"],
      ["1.0.0-rc.2", ">=1.0.0-rc.2 <=1.0.0-rc.2", "equivalent"],
      ["1.0.0-RC2", ">=1.0.0-rc.2 <=1.0.0-rc.2", "equivalent"],
      ["1.0.0-beta", ">=1.0.0-beta <=1.0.0-beta", "equivalent"],
      ["=1.0.0-rc2 >=1.0.0", null, "unsupported"],
      [">=1.0.0-beta1 <1.0.0", ">=1.0.0-beta.1 <1.0.0", "equivalent"],
      ["^1.0.0-rc2", ">=1.0.0-rc.2 <2.0.0", "equivalent"],
      ["!=1.5.0", null, "unsupported"],
      [">=1.0 !=1.5.0", null, "unsupported"],
      ["<>1.5.0 || ^2.0", null, "unsupported"],
      // Labels Composer's adapter cannot store.
      [">=1.0.0-dev", null, "unsupported"],
      [">=1.0.0-patch1 <2.0.0", null, "unsupported"],
      ["dev-main", null, "unsupported"],
    ]);
  });

  it("explains the unsupported rows", () => {
    expect(translate("composer", "!=1.5.0").reason).toMatch(/!=/);
    expect(translate("composer", ">=1.0.0-dev").reason).toBe(
      "`1.0.0-dev` is not a valid composer version",
    );
  });
});

describe("translateLegacyVersions: cargo", () => {
  it("translates the cargo table", () => {
    check("cargo", [
      ["1.2", ">=1.2.0 <2.0.0", "equivalent"],
      ["1", "1.*", "equivalent"],
      ["0.2", "0.2.*", "equivalent"],
      ["1.2.3", ">=1.2.3 <2.0.0", "equivalent"],
      ["1.2.*", "1.2.*", "equivalent"],
      ["1.2.x", "1.2.*", "equivalent"],
      ["1.*", "1.*", "equivalent"],
      ["=1.2.3", "=1.2.3", "equivalent"],
      ["=1.2", "1.2.*", "equivalent"],
      ["~1.2", "1.2.*", "equivalent"],
      ["~1.2.3", ">=1.2.3 <1.3.0", "equivalent"],
      ["^1.2.3", ">=1.2.3 <2.0.0", "equivalent"],
      [">=1.4, <2", ">=1.4.0 <2.0.0", "equivalent"],
      [">=1.4,<2", ">=1.4.0 <2.0.0", "equivalent"],
      ["*", ">=0.0.0", "equivalent"],
      ["1.2.3-beta.1", ">=1.2.3-beta.1 <2.0.0", "equivalent"],
      ["=1.2.3-beta.1", "=1.2.3-beta.1", "equivalent"],
      ["<0.0.0-0", null, "unsupported"],
      ["1.0 || 2.0", null, "unsupported"],
      ["!=1.0", null, "unsupported"],
    ]);
  });
});

describe("translateLegacyVersions: placeholder adapter", () => {
  it("falls back to the semver dialects", async () => {
    const { placeholderAdapter } = await import("../../src/adapters/placeholder");
    expect(placeholderAdapter("npm").translateLegacyVersions("^1.0")).toEqual({
      status: "equivalent",
      versions: "1.*",
      reason: null,
    });
    expect(placeholderAdapter("composer").translateLegacyVersions("1.2").versions).toBe("=1.2.0");
    expect(placeholderAdapter("cargo").translateLegacyVersions("1.2").versions).toBe(
      ">=1.2.0 <2.0.0",
    );
  });
});

describe("translateLegacyVersions: NuGet", () => {
  it("translates the NuGet table", () => {
    check("nuget", [
      ["1.2.*", "1.2.*", "equivalent"],
      ["1.*", "1.*", "equivalent"],
      ["01.2.*", "1.2.*", "equivalent"],
      ["1.2.*-*", "1.2.* @pre", "equivalent"],
      ["1.*-*", "1.* @pre", "equivalent"],
      ["1.2.3.*", ">=1.2.3 <1.2.4", "equivalent"],
      ["1.2.3.*-*", ">=1.2.3 <1.2.4 @pre", "equivalent"],
      ["*", ">=0.0.0", "equivalent"],
      ["*-*", ">=0.0.0 @pre", "equivalent"],
      ["1.2.0-*", "1.2.0-* || =1.2.0", "equivalent"],
      ["01.2.0-*", "1.2.0-* || =1.2.0", "equivalent"],
      ["1.2.3.4-*", "1.2.3.4-* || =1.2.3.4", "equivalent"],
      ["1.2.3.0-*", "1.2.3-* || =1.2.3", "equivalent"],
      ["1.2.0-beta.*", "1.2.0-beta.* || =1.2.0", "equivalent"],
      ["1.2.0-Beta.*", "1.2.0-beta.* || =1.2.0", "equivalent"],
      ["[1.0]", "=1.0", "equivalent"],
      ["[1.0.0-beta]", "=1.0.0-beta", "equivalent"],
      ["[1.0,1.0.0]", "=1.0", "equivalent"],
      ["(1.0,)", ">1.0 @pre", "equivalent"],
      ["(,2.0]", "<=2.0 @pre", "equivalent"],
      ["(1.0,2.0]", ">1.0 <=2.0 @pre", "equivalent"],
      ["(,2.0)", "<2.0 @pre", "narrowed"],
      ["(1.0,2.0)", ">1.0 <2.0 @pre", "narrowed"],
      ["[1.0,2.0)", ">=1.0 <2.0", "narrowed"],
      ["[1.0,2.0]", ">=1.0 <=2.0", "narrowed"],
      ["[ 1.0 , 2.0 )", ">=1.0 <2.0", "narrowed"],
      ["[1.0,)", ">=1.0", "narrowed"],
      ["1.0", ">=1.0", "narrowed"],
      ["  1.0.0 ", ">=1.0.0", "narrowed"],
      ["[1.0.0-beta.1,2.0.0)", ">=1.0.0-beta.1 <2.0.0", "narrowed"],
      ["(1.0,2.0.0-rc.1)", ">1.0 <2.0.0-rc.1", "narrowed"],
      ["(,2.0.0-rc.1]", "<=2.0.0-rc.1", "narrowed"],
      // `R-label*` is a prefix match on the label: the stable release and some prereleases.
      ["1.2.0-beta*", "=1.2.0 || =1.2.0-beta || 1.2.0-beta.*", "narrowed"],
      ["1.2.0-be*", "=1.2.0 || =1.2.0-be || 1.2.0-be.*", "narrowed"],
      ["1.2.0-beta.1*", "=1.2.0 || =1.2.0-beta.1", "narrowed"],
      ["1.2.0-rc.1*", "=1.2.0 || =1.2.0-rc.1", "narrowed"],
      ["1.2.0-1*", "=1.2.0 || =1.2.0-1", "narrowed"],
      // A native match-all stays a bounded expression.
      ["0.0.0-0", ">=0.0.0-0", "narrowed"],
      // Not parsable in 0.5.0.
      ["[1.0", null, "unsupported"],
      ["1.2.3.4.*", null, "unsupported"],
      ["(,)", null, "unsupported"],
      ["[2.0,1.0]", null, "unsupported"],
      ["abc", null, "unsupported"],
      ["1.2.3.*-x", null, "unsupported"],
    ]);
  });

  it("treats a dotted label as no channel", () => {
    expect(translate("nuget", "1.2.0-a.b.*")).toMatchObject({
      status: "narrowed",
      versions: "=1.2.0",
    });
  });

  it("refuses a float whose patch part cannot be incremented", () => {
    expect(translate("nuget", "1.2.2147483647.*").status).toBe("unsupported");
  });

  it("explains narrowed rows", () => {
    expect(translate("nuget", "[1.0,2.0)").reason).toBe(
      "prereleases inside the range are no longer included",
    );
    expect(translate("nuget", "(,2.0)").reason).toBe(
      "prereleases of the upper bound are no longer included",
    );
    expect(translate("nuget", "1.2.0-beta*").reason).toContain("betax");
  });
});

describe("translateLegacyVersions: Maven", () => {
  it("translates the Maven table", () => {
    check("maven", [
      ["[1.0,2.0)", ">=1.0 <2.0", "narrowed"],
      ["(1.0,2.0]", ">1.0 <=2.0", "narrowed"],
      ["[1.0,2.0),[3.0,4.0)", ">=1.0 <2.0 || >=3.0 <4.0", "narrowed"],
      ["[1.0,2.0)[3.0,4.0)", ">=1.0 <2.0 || >=3.0 <4.0", "narrowed"],
      ["[1.0,2.0), [1.0,2.0)", ">=1.0 <2.0", "narrowed"],
      ["1.0", ">=1.0", "narrowed"],
      [" 1.0 ", ">=1.0", "narrowed"],
      ["latest", ">=latest", "narrowed"],
      ["(,1.0]", "<=1.0", "narrowed"],
      ["[1.0,)", ">=1.0", "narrowed"],
      ["(1.0,)", ">1.0", "narrowed"],
      ["[1.0]", ">=1.0 <=1.0", "equivalent"],
      ["[2.3.1.Final]", ">=2.3.1.Final <=2.3.1.Final", "equivalent"],
      ["[1.0,1.0.0]", ">=1.0 <=1.0.0", "equivalent"],
      ["[1.0,1.0.0)", null, "unsupported"],
      ["[1.0,1.0.0), [2.0,3.0)", ">=2.0 <3.0", "narrowed"],
      ["[2.0-rc1]", ">=2.0-rc1 <=2.0-rc1", "narrowed"],
      ["[1.0-rc1,2.0)", ">=1.0-rc1 <2.0", "narrowed"],
      ["[1.0,2.0-beta-2)", ">=1.0 <2.0-beta-2", "narrowed"],
      ["[ 1.0 , 2.0 )", ">=1.0 <2.0", "narrowed"],
      // Native match-alls are never `*`.
      ["(,)", null, "unsupported"],
      ["[,]", null, "unsupported"],
      ["[,)", null, "unsupported"],
      ["[1.0,2.0),(,)", null, "unsupported"],
      // Bounds the grant syntax cannot hold.
      ["[1.0,2.0-SNAPSHOT)", null, "unsupported"],
      ["1.0-SNAPSHOT", null, "unsupported"],
      ["[1.0-rc1-foo,2.0)", null, "unsupported"],
      ["[1.0-SP1-beta,2.0)", null, "unsupported"],
      ["[1.0.0-rc.1+build.5]", null, "unsupported"],
      ["[1.0,2.0), [3.0-SNAPSHOT,4.0)", null, "unsupported"],
      // Not parsable in 0.5.0.
      ["[1.0,2.0", null, "unsupported"],
      ["^1.0", null, "unsupported"],
      [">=1.0", null, "unsupported"],
      ["[1.0,2.0),", null, "unsupported"],
    ]);
  });

  it("explains the unsupported rows", () => {
    expect(translate("maven", "(,)").reason).toBe(
      "it matches every version; use the grant `*` if that is intended",
    );
    expect(translate("maven", "[1.0,2.0-SNAPSHOT)").reason).toBe(
      "the bound `2.0-SNAPSHOT` is not a valid Maven version",
    );
    expect(translate("maven", "[1.0-rc1-foo,2.0)").reason).toBe(
      "the prerelease bound `1.0-rc1-foo` has no recognizable target version",
    );
  });
});
