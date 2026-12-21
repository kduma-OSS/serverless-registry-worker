import { describe, expect, it } from "vitest";
import { ADAPTERS } from "../../src/adapters/index";
import { placeholderAdapter } from "../../src/adapters/placeholder";
import { ECOS, type Eco, type PrereleaseInfo } from "../../src/adapters/types";

/** `[version, isPrerelease, prereleaseInfo]`. */
type Row = [string, boolean, PrereleaseInfo | null];

const info = (target: string, ...identifiers: string[]): PrereleaseInfo => ({
  target,
  identifiers,
});

const SEMVER_ROWS: Row[] = [
  ["1.2.0", false, null],
  ["1.2.0-beta.1", true, info("1.2.0", "beta", "1")],
  ["1.2.0-beta", true, info("1.2.0", "beta")],
  ["1.2.0-Beta.2.x", true, info("1.2.0", "Beta", "2", "x")],
  ["1.2.0-rc.01x", true, info("1.2.0", "rc", "01x")],
  ["0.0.1-0", true, info("0.0.1", "0")],
  ["1.2.0-1.2", true, info("1.2.0", "1", "2")],
  ["1.2.3-beta.1+build.5", true, info("1.2.3", "beta", "1")],
  ["1.2.3+build.5", false, null],
  ["10.20.30-alpha-1.b-2", true, info("10.20.30", "alpha-1", "b-2")],
];

const INVALID: string[] = [
  "",
  " ",
  "abc",
  "1",
  "1.2",
  "1.2.3.4.5",
  "1.2.3-",
  "1.2.3-beta..1",
  "-1.2.3",
  "1.2.3-01",
  "99999999999999999999.0.0-beta.1",
  "\u0000",
];

const SEMVER_ECOS: Eco[] = ["npm", "cargo", "generic", "swift"];

describe.each(SEMVER_ECOS)("%s prerelease information", (eco) => {
  const adapter = ADAPTERS[eco];

  it.each(SEMVER_ROWS)("%s", (version, pre, expected) => {
    // Build metadata is not accepted for publishing, but parsing tolerates it.
    expect(adapter.validateVersion(version)).toBe(!version.includes("+"));
    expect(adapter.isPrerelease(version)).toBe(pre);
    expect(adapter.prereleaseInfo(version)).toEqual(expected);
  });

  it.each(INVALID)("does not throw on %j", (version) => {
    expect(() => adapter.isPrerelease(version)).not.toThrow();
    expect(() => adapter.prereleaseInfo(version)).not.toThrow();
    expect(adapter.prereleaseInfo(version)).toBeNull();
  });

  it("compares by semver precedence without a textual tie-break", () => {
    const cmp = adapter.compareGrantVersions;
    expect(cmp("1.0.0", "1.0.0")).toBe(0);
    expect(cmp("1.0.0+a", "1.0.0+b")).toBe(0);
    expect(cmp("1.0.0-alpha", "1.0.0")).toBeLessThan(0);
    expect(cmp("1.0.0-alpha.1", "1.0.0-alpha.beta")).toBeLessThan(0);
    expect(cmp("1.0.0-rc.1", "1.0.0-beta.11")).toBeGreaterThan(0);
    expect(cmp("1.10.0", "1.9.0")).toBeGreaterThan(0);
    expect(cmp("2.0.0-rc.1", "1.9.9")).toBeGreaterThan(0);
  });
});

describe("placeholder adapter", () => {
  it.each(ECOS)("delegates to semver for %s", (eco) => {
    const adapter = placeholderAdapter(eco);
    expect(adapter.isPrerelease("1.2.0-rc.1")).toBe(true);
    expect(adapter.isPrerelease("1.2.0")).toBe(false);
    expect(adapter.prereleaseInfo("1.2.0-rc.1")).toEqual(info("1.2.0", "rc", "1"));
    expect(adapter.prereleaseInfo("nope")).toBeNull();
    expect(adapter.compareGrantVersions("1.0.0-rc.1", "1.0.0")).toBeLessThan(0);
    expect(adapter.compareGrantVersions("1.0.0+a", "1.0.0+b")).toBe(0);
  });
});

describe("composer prerelease information", () => {
  const adapter = ADAPTERS.composer;
  const rows: Row[] = [
    ["1.2.0", false, null],
    ["1.2.0-beta1", true, info("1.2.0", "beta", "1")],
    ["1.2.0-beta.1", true, info("1.2.0", "beta", "1")],
    ["1.2.0-beta", true, info("1.2.0", "beta")],
    ["1.2.0-beta0", true, info("1.2.0", "beta", "0")],
    ["1.2.0-beta.0", true, info("1.2.0", "beta", "0")],
    ["1.0.0-rc2", true, info("1.0.0", "rc", "2")],
    ["1.0.0-rc.2", true, info("1.0.0", "rc", "2")],
    ["10.0.3-alpha12", true, info("10.0.3", "alpha", "12")],
    ["0.1.0-alpha", true, info("0.1.0", "alpha")],
  ];

  it.each(rows)("%s", (version, pre, expected) => {
    expect(adapter.validateVersion(version)).toBe(true);
    expect(adapter.isPrerelease(version)).toBe(pre);
    expect(adapter.prereleaseInfo(version)).toEqual(expected);
  });

  it.each([...INVALID, "1.0.0-RC1", "1.0.0-RC.1", "1.0.0-dev", "1.0.0-beta.1.2", "v1.0.0-rc1"])(
    "does not throw on %j and reports no prerelease",
    (version) => {
      expect(() => adapter.isPrerelease(version)).not.toThrow();
      expect(adapter.isPrerelease(version)).toBe(false);
      expect(adapter.prereleaseInfo(version)).toBeNull();
    },
  );

  it("uses Composer precedence", () => {
    const cmp = adapter.compareGrantVersions;
    expect(cmp("1.0.0-rc2", "1.0.0-rc.2")).toBe(0);
    expect(cmp("1.0.0-beta", "1.0.0-beta1")).toBeLessThan(0);
    expect(cmp("1.0.0-alpha9", "1.0.0-beta1")).toBeLessThan(0);
    expect(cmp("1.0.0-rc1", "1.0.0")).toBeLessThan(0);
    expect(cmp("1.0.10", "1.0.9")).toBeGreaterThan(0);
  });
});

describe("nuget prerelease information", () => {
  const adapter = ADAPTERS.nuget;
  const rows: Row[] = [
    ["1.2.3", false, null],
    ["1.2.3.4", false, null],
    ["1.2.3-beta.1", true, info("1.2.3", "beta", "1")],
    ["1.2.3.4-beta.1", true, info("1.2.3.4", "beta", "1")],
    ["1.2.3.0-beta.1", true, info("1.2.3", "beta", "1")],
    ["1.2-beta", true, info("1.2.0", "beta")],
    ["1-RC.2", true, info("1.0.0", "rc", "2")],
    ["1.2.0-Beta.X", true, info("1.2.0", "beta", "x")],
    ["1.2.0-beta.1+meta", true, info("1.2.0", "beta", "1")],
    ["1.2.0+meta", false, null],
    ["01.02.03-rc.1", true, info("1.2.3", "rc", "1")],
  ];

  it.each(rows)("%s", (version, pre, expected) => {
    expect(adapter.validateVersion(version)).toBe(true);
    expect(adapter.isPrerelease(version)).toBe(pre);
    expect(adapter.prereleaseInfo(version)).toEqual(expected);
  });

  it.each([...INVALID, "1.2.3.4.5-beta", "1.2.3-beta.01", "2147483648.0.0-beta"])(
    "does not throw on %j",
    (version) => {
      expect(() => adapter.isPrerelease(version)).not.toThrow();
      expect(() => adapter.prereleaseInfo(version)).not.toThrow();
      expect(adapter.prereleaseInfo(version)).toBeNull();
    },
  );

  it("compares like NuGet", () => {
    const cmp = adapter.compareGrantVersions;
    expect(cmp("1.2", "1.2.0.0")).toBe(0);
    expect(cmp("1.2.3-Beta", "1.2.3-beta")).toBe(0);
    expect(cmp("1.2.3+a", "1.2.3+b")).toBe(0);
    expect(cmp("1.2.3.4", "1.2.3")).toBeGreaterThan(0);
    expect(cmp("1.2.3-rc", "1.2.3")).toBeLessThan(0);
    expect(cmp("1.2.3.4-beta", "1.2.3")).toBeGreaterThan(0);
  });
});

describe("maven prerelease information", () => {
  const adapter = ADAPTERS.maven;
  const rows: Row[] = [
    ["2.0.0-rc1", true, info("2.0.0", "rc", "1")],
    ["2.0.0-RC1", true, info("2.0.0", "rc", "1")],
    ["2.0.0-CR2", true, info("2.0.0", "rc", "2")],
    ["2.0.0-rc.1", true, info("2.0.0", "rc", "1")],
    ["2.0-rc-3", true, info("2.0", "rc", "3")],
    ["2.0.0-rc", true, info("2.0.0", "rc")],
    ["2.0.0-rc007", true, info("2.0.0", "rc", "7")],
    ["1.0-beta-2", true, info("1.0", "beta", "2")],
    ["1.0-beta", true, info("1.0", "beta")],
    ["1.0.0.RC1", true, info("1.0.0", "rc", "1")],
    ["1.0alpha1", true, info("1.0", "alpha", "1")],
    ["1.0-alpha-1", true, info("1.0", "alpha", "1")],
    ["3-milestone-4", true, info("3", "milestone", "4")],
    ["2.0.0-M3", true, info("2.0.0", "milestone", "3")],
    ["2.0.0-m-3", true, info("2.0.0", "milestone", "3")],
    ["2.0.0-a1", true, info("2.0.0", "alpha", "1")],
    ["2.0.0-a-1", true, info("2.0.0", "alpha", "1")],
    ["2.0.0-B2", true, info("2.0.0", "beta", "2")],
    ["2.0.0b2", true, info("2.0.0", "beta", "2")],
    ["2.0.0-rc99999999999999999999", true, info("2.0.0", "rc", "99999999999999999999")],
    // `M` is an alias of `milestone` only directly before a number: an unknown qualifier here.
    ["2.0.0-M.1", false, null],
    // Prerelease for Maven, but not recognised safely: no target.
    ["1.0.0-rc.1+build.5", true, null],
    ["1.0-SP1-beta", true, null],
    ["1.0-rc1-SNAPSHOT", false, null],
    ["1.0-beta.1.2", true, null],
    ["1.0-alpha-beta", true, null],
    // Not prereleases: Maven orders these after the release, or they are the release.
    ["1.0", false, null],
    ["1.0-SP1", false, null],
    ["1.0-jre", false, null],
    ["1.0.Final", false, null],
    ["1.0-ga", false, null],
    ["1.0-ea", false, null],
    ["1.0-a", false, null],
    ["1.0-b", false, null],
    ["1.0-m", false, null],
    ["1.0+meta", false, null],
  ];

  it.each(rows)("%s", (version, pre, expected) => {
    if (version !== "1.0-rc1-SNAPSHOT") {
      expect(adapter.validateVersion(version)).toBe(true);
      expect(adapter.isPrerelease(version)).toBe(pre);
    }
    expect(adapter.prereleaseInfo(version)).toEqual(expected);
  });

  it("never recognises snapshots", () => {
    expect(adapter.validateVersion("1.0-SNAPSHOT")).toBe(false);
    expect(adapter.prereleaseInfo("1.0-SNAPSHOT")).toBeNull();
    expect(adapter.prereleaseInfo("1.0.0-snapshot1")).toBeNull();
  });

  it.each([
    ...INVALID.filter((v) => !v.startsWith("99999")),
    "1.0 rc1",
    "rc1",
    "-rc1",
    ".rc1",
    "é-rc1",
    "1.0-rc1\n",
  ])("does not throw on %j", (version) => {
    expect(() => adapter.isPrerelease(version)).not.toThrow();
    expect(() => adapter.prereleaseInfo(version)).not.toThrow();
    expect(adapter.prereleaseInfo(version)).toBeNull();
  });

  it("compares without a textual tie-break", () => {
    const cmp = adapter.compareGrantVersions;
    expect(cmp("2.3.1", "2.3.1.Final")).toBe(0);
    expect(cmp("1", "1.0.0")).toBe(0);
    expect(cmp("2.0.0-rc1", "2.0.0-RC1")).toBe(0);
    expect(cmp("2.0.0-rc1", "2.0.0-cr1")).toBe(0);
    expect(cmp("2.0.0-beta-2", "2.0.0-rc1")).toBeLessThan(0);
    expect(cmp("2.0.0-rc1", "2.0.0")).toBeLessThan(0);
    expect(cmp("2.0.0-SP1", "2.0.0")).toBeGreaterThan(0);
    expect(cmp("2.0.0-M3", "2.0.0-m-3")).toBe(0);
  });

  it("keeps the textual tie-break in compareVersions", () => {
    expect(adapter.compareVersions("2.3.1", "2.3.1.Final")).not.toBe(0);
  });
});
