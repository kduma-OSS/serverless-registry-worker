import { describe, expect, it } from "vitest";
import { ADAPTERS } from "../../src/adapters/index";
import type { Eco } from "../../src/adapters/types";
import { translateLegacyGrant } from "../../src/core/grantMigration";
import { compileGrants, validateGrant } from "../../src/core/grants";

const A = "9007199254740992"; // 2^53
const B = "9007199254740993"; // 2^53 + 1
const C = "18014398509481984"; // 2^54

function allows(eco: Eco, versions: string, version: string): boolean {
  const grant = validateGrant({ eco, package: "pkg", versions });
  return compileGrants([grant], ADAPTERS[eco]).allows("pkg", version);
}

describe("NuGet: numeric prerelease identifiers beyond 2^53 compare exactly", () => {
  const nuget = ADAPTERS.nuget;
  it.each([
    [`1.0.0-${A}`, `1.0.0-${B}`],
    [`1.0.0-${B}`, `1.0.0-${C}`],
    [`1.0.0-a.${A}`, `1.0.0-a.${B}`],
    ["1.0.0-9", `1.0.0-${A}`],
    [`1.0.0-${B}`, "1.0.0-beta"],
  ])("%s < %s", (low, high) => {
    expect(nuget.validateVersion(low) && nuget.validateVersion(high)).toBe(true);
    expect(nuget.compareGrantVersions(low, high)).toBeLessThan(0);
    expect(nuget.compareGrantVersions(high, low)).toBeGreaterThan(0);
    expect(nuget.compareGrantVersions(low, low)).toBe(0);
    expect(allows("nuget", `>=${high}`, low)).toBe(false);
    expect(allows("nuget", `>=${high}`, high)).toBe(true);
    expect(allows("nuget", `<=${low}`, high)).toBe(false);
    expect(allows("nuget", `<=${low}`, low)).toBe(true);
    expect(nuget.satisfies(low, `[${high},)`)).toBe(false);
    expect(nuget.satisfies(high, `[${high},)`)).toBe(true);
    expect(nuget.satisfies(high, `(,${low}]`)).toBe(false);
    expect(nuget.satisfies(low, `[${low}]`)).toBe(true);
    expect(nuget.satisfies(high, `[${low}]`)).toBe(false);
  });

  it("NuGet lower bounds distinguish adjacent large numeric prerelease identifiers", () => {
    expect(allows("nuget", `>=1.0.0-${B}`, `1.0.0-${A}`)).toBe(false);
  });

  it("NuGet translations marked equivalent preserve numeric prerelease matches", () => {
    const grant = { eco: "nuget" as const, package: "sdk", versions: `[1.0.0-${A}]` };
    const v = `1.0.0-${B}`;
    const adapter = ADAPTERS.nuget;
    const translated = translateLegacyGrant(grant, adapter);
    expect(adapter.validateVersion(v)).toBe(true);
    expect(adapter.satisfies(v, grant.versions)).toBe(false);
    const after =
      translated.grant !== null && compileGrants([translated.grant], adapter).allows("sdk", v);
    expect(after).toBe(false);
  });
});

describe("Parsers that bound release and prerelease numbers refuse numbers beyond 2^53", () => {
  it.each([
    ["npm", `1.0.0-${B}`],
    ["npm", `${B}.0.0`],
    ["cargo", `1.0.0-${B}`],
    ["cargo", `1.${B}.0`],
    ["swift", `1.0.0-${B}`],
    ["swift", `1.0.${B}`],
    ["composer", `${B}.0.0`],
    ["composer", `1.0.0-rc${B}`],
    ["composer", `1.0.0-rc.${B}`],
    ["nuget", `${B}.0.0`],
  ] as [Eco, string][])("%s refuses %s", (eco, version) => {
    expect(ADAPTERS[eco].validateVersion(version)).toBe(false);
    expect(() =>
      compileGrants([validateGrant({ eco, package: "p", versions: `=${version}` })], ADAPTERS[eco]),
    ).toThrow();
  });

  it("composer ranges with a huge stability number never match", () => {
    expect(ADAPTERS.composer.satisfies(`1.0.0-rc${B}`, ">=1.0.0-rc1")).toBe(false);
    expect(ADAPTERS.composer.satisfies("1.0.0-rc1", `>=1.0.0-rc${B}`)).toBe(false);
  });
});

describe("Maven: numeric items beyond 2^53 compare exactly", () => {
  const maven = ADAPTERS.maven;
  it.each([
    [`${A}`, `${B}`],
    [`1.${B}`, `1.${C}`],
    [`1.0-${A}`, `1.0-${B}`],
    [`1.0-beta-${A}`, `1.0-beta-${B}`],
  ])("%s < %s", (low, high) => {
    expect(maven.validateVersion(low) && maven.validateVersion(high)).toBe(true);
    expect(maven.compareGrantVersions(low, high)).toBeLessThan(0);
    expect(maven.compareGrantVersions(high, low)).toBeGreaterThan(0);
    expect(allows("maven", `>=${high}`, low)).toBe(false);
    expect(allows("maven", `>=${high}`, high)).toBe(true);
    expect(allows("maven", `<=${low}`, high)).toBe(false);
    expect(maven.satisfies(low, `[${high},)`)).toBe(false);
    expect(maven.satisfies(high, `[${high},)`)).toBe(true);
    expect(maven.satisfies(high, `(,${low}]`)).toBe(false);
  });
});

describe("a translation marked equivalent allows what native satisfies allows", () => {
  const cases: [Eco, string[], string[]][] = [
    [
      "nuget",
      [`[1.0.0-${A}]`, `[1.0.0-${B},)`, `(,1.0.0-${B}]`, `(1.0.0-${A},1.0.0-${C})`, `[${A}.0.0]`],
      [`1.0.0-${A}`, `1.0.0-${B}`, `1.0.0-${C}`, "1.0.0-9", "1.0.0", "1.0.0-beta"],
    ],
    [
      "maven",
      [`[${A}]`, `[${B},)`, `(,${B}]`, `(${A},${C})`, `[1.0-${B}]`],
      [A, B, C, `1.0-${A}`, `1.0-${B}`, `1.0-${C}`, "1.0", "9"],
    ],
    [
      "npm",
      [`>=1.0.0-${B}`, `=1.0.0-${A}`, `^${B}.0.0`, `~1.${B}.0`],
      [`1.0.0-${A}`, `1.0.0-${B}`, `${B}.0.0`, `${A}.0.0`, "1.0.0", "1.2.3"],
    ],
    [
      "composer",
      [`>=1.0.0-rc${B}`, `^${B}.0.0`, `1.0.0-rc${A}`],
      [`1.0.0-rc${A}`, `1.0.0-rc${B}`, `${B}.0.0`, `${A}.0.0`, "1.0.0", "1.0.0-rc1"],
    ],
  ];
  for (const [eco, ranges, samples] of cases) {
    it.each(ranges)(`${eco} %s`, (range) => {
      const adapter = ADAPTERS[eco];
      const translated = translateLegacyGrant({ eco, package: "p", versions: range }, adapter);
      if (translated.status !== "equivalent") return;
      if (translated.grant === null) throw new Error("equivalent without a grant");
      const compiled = compileGrants([translated.grant], adapter);
      for (const v of samples) {
        if (!adapter.validateVersion(v)) continue;
        expect(compiled.allows("p", v), `${eco} ${range} on ${v}`).toBe(
          adapter.satisfies(v, range),
        );
      }
    });
  }
});
