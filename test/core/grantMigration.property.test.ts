/**
 * The never-widen guarantee of the 0.5.0 grant migration, checked by property tests: for every
 * ecosystem, several hundred legacy constraints generated from the native grammar (with a
 * seeded PRNG, so a failure reproduces) are translated, and the translation is compared with
 * the old evaluation over a large synthetic universe of versions that
 * includes future versions and prereleases of every channel. A translation that is not
 * `unsupported` must admit no version the old constraint rejected, and an `equivalent` one must
 * admit exactly the same versions.
 *
 * The old evaluation is the real 0.5.0 code: a frozen copy of the tag's comparators lives in
 * `test/fixtures/v050` (see its `oracle.ts`), so a change to the current comparators cannot
 * change the reference. Only constraints that 0.5.0 accepted count. Extra cases use numeric
 * identifiers and numbers around 2^53 (where 0.5.0 compared inexactly) in bounds and versions.
 */

import { describe, expect, it } from "vitest";
import { ADAPTERS } from "../../src/adapters/index";
import type { Eco } from "../../src/adapters/types";
import { translateLegacyGrant } from "../../src/core/grantMigration";
import { matchesGrantVersions, parseGrantVersions } from "../../src/core/grantVersions";
import { v050Allows, v050ValidRange } from "../fixtures/v050/oracle";

// ---------------------------------------------------------------------------------------------
// Deterministic randomness
// ---------------------------------------------------------------------------------------------

type Rng = () => number;

/** mulberry32: a small seeded generator with a 32-bit state. */
function mulberry32(seed: number): Rng {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: Rng, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)] as T;
}

function chance(rng: Rng, probability: number): boolean {
  return rng() < probability;
}

function between(rng: Rng, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

function repeat<T>(rng: Rng, min: number, max: number, make: () => T): T[] {
  return Array.from({ length: between(rng, min, max) }, make);
}

// ---------------------------------------------------------------------------------------------
// Legacy constraint generators, one per native grammar
// ---------------------------------------------------------------------------------------------

type Generator = (rng: Rng) => string;

const SMALL = [0, 1, 2, 3] as const;

/** A partial or full version of a semver range (`1`, `1.2`, `1.x`, `1.2.3-rc.1`, `v1.2.3`). */
function semverPartial(rng: Rng, prereleases: readonly string[], wildcards: readonly string[]) {
  const parts = between(rng, 1, 3);
  const numbers = Array.from({ length: parts }, () => String(pick(rng, SMALL)));
  if (parts < 3 && chance(rng, 0.25)) numbers.push(pick(rng, wildcards));
  else if (parts === 3 && chance(rng, 0.1)) numbers[2] = pick(rng, wildcards);
  const pre = numbers.length === 3 && !numbers.includes("x") ? pick(rng, prereleases) : "";
  const prefix = chance(rng, 0.05) ? "v" : "";
  return `${prefix}${numbers.join(".")}${pre}`;
}

const NPM_PRE = ["", "", "", "", "-alpha.1", "-beta.1", "-rc.1", "-rc.2", "-0", "-beta", "-1"];
const NPM_WILD = ["x", "X", "*"];
const NPM_OPS = ["", "=", "<", "<=", ">", ">=", "^", "~", "~>"];

const npmConstraint: Generator = (rng) => {
  const sets = repeat(rng, 1, 3, () => {
    if (chance(rng, 0.12)) {
      const from = semverPartial(rng, NPM_PRE, NPM_WILD);
      return `${from} - ${semverPartial(rng, NPM_PRE, NPM_WILD)}`;
    }
    return repeat(rng, 1, 3, () => {
      const op = pick(rng, NPM_OPS);
      return `${op}${chance(rng, 0.1) ? " " : ""}${semverPartial(rng, NPM_PRE, NPM_WILD)}`;
    }).join(" ");
  });
  return sets.join(" || ");
};

const COMPOSER_PRE = [
  "",
  "",
  "",
  "-rc2",
  "-rc.2",
  "-RC1",
  "-beta1",
  "-beta.2",
  "-beta",
  "-alpha",
  "-alpha.1",
  "-rc",
  "-dev",
  "-patch1",
];
const COMPOSER_OPS = ["", "=", "==", "!=", "<>", "<", "<=", ">", ">=", "^", "~"];

const composerConstraint: Generator = (rng) => {
  if (chance(rng, 0.02)) return pick(rng, ["@dev", "@stable", "*", ""]);
  const sets = repeat(rng, 1, 3, () => {
    if (chance(rng, 0.1)) {
      return `${semverPartial(rng, COMPOSER_PRE, NPM_WILD)} - ${semverPartial(rng, COMPOSER_PRE, NPM_WILD)}`;
    }
    return repeat(rng, 1, 3, () => {
      const op = pick(rng, COMPOSER_OPS);
      const flag = chance(rng, 0.05) ? pick(rng, ["@dev", "@stable", "@rc"]) : "";
      return `${op}${semverPartial(rng, COMPOSER_PRE, NPM_WILD)}${flag}`;
    }).join(pick(rng, [" ", ",", ", ", " ,"]));
  });
  return sets.join(pick(rng, [" || ", " | ", "||"]));
};

const CARGO_PRE = ["", "", "", "", "-alpha.1", "-beta.1", "-rc.1", "-rc.2", "-0", "-beta"];
const CARGO_OPS = ["", "=", "<", "<=", ">", ">=", "^", "~"];

const cargoConstraint: Generator = (rng) =>
  repeat(rng, 1, 3, () => {
    const op = pick(rng, CARGO_OPS);
    return `${op}${chance(rng, 0.1) ? " " : ""}${semverPartial(rng, CARGO_PRE, NPM_WILD)}`;
  }).join(pick(rng, [", ", ","]));

/** A NuGet version: 1 to 4 parts, optionally a prerelease. */
function nugetVersion(rng: Rng, prereleaseChance: number): string {
  const parts = between(rng, 1, 4);
  const base = Array.from({ length: parts }, () => String(pick(rng, SMALL))).join(".");
  if (!chance(rng, prereleaseChance)) return base;
  return `${base}-${pick(rng, ["alpha", "beta", "beta.1", "Beta.2", "rc.1", "rc.10", "0", "1", "x-y"])}`;
}

const NUGET_LABELS = [
  "",
  "beta",
  "beta.",
  "Beta.",
  "rc.1",
  "rc.",
  "a.b.",
  "1",
  "1.",
  "be",
  "x-",
  "beta-",
];

const nugetConstraint: Generator = (rng) => {
  const kind = between(rng, 0, 5);
  if (kind === 0) return nugetVersion(rng, 0.2);
  if (kind === 1) return `[${nugetVersion(rng, 0.2)}]`;
  if (kind === 2) {
    const prefix = Array.from({ length: between(rng, 0, 3) }, () => String(pick(rng, SMALL)));
    const body = prefix.length === 0 ? "*" : `${prefix.join(".")}.*`;
    return chance(rng, 0.4) ? `${body}-*` : body;
  }
  if (kind === 3) {
    const release = Array.from({ length: between(rng, 1, 4) }, () => pick(rng, SMALL)).join(".");
    return `${release}-${pick(rng, NUGET_LABELS)}*`;
  }
  const open = pick(rng, ["[", "("]);
  const close = pick(rng, ["]", ")"]);
  const lower = chance(rng, 0.15) ? "" : nugetVersion(rng, 0.2);
  const upper = chance(rng, 0.15) ? "" : nugetVersion(rng, 0.2);
  return `${open}${lower}${chance(rng, 0.2) ? " , " : ","}${upper}${close}`;
};

const MAVEN_QUALIFIERS = [
  "",
  "",
  "",
  "",
  "-rc1",
  "-RC1",
  "-beta-2",
  "-alpha",
  "-alpha-1",
  "-m3",
  "-SP1",
  "-sp1",
  "-final",
  ".Final",
  "-foo",
  "-SNAPSHOT",
  "-cr2",
  "-ga",
];
const MAVEN_BASES = ["0.9", "1", "1.0", "1.0.0", "1.5", "2", "2.0", "2.0.0", "2.3.1", "3.0", "10"];

function mavenBound(rng: Rng): string {
  return `${pick(rng, MAVEN_BASES)}${pick(rng, MAVEN_QUALIFIERS)}`;
}

function mavenRestriction(rng: Rng): string {
  if (chance(rng, 0.15)) return `[${mavenBound(rng)}]`;
  const open = pick(rng, ["[", "("]);
  const close = pick(rng, ["]", ")"]);
  const lower = chance(rng, 0.2) ? "" : mavenBound(rng);
  const upper = chance(rng, 0.2) ? "" : mavenBound(rng);
  return `${open}${lower},${chance(rng, 0.1) ? " " : ""}${upper}${close}`;
}

const mavenConstraint: Generator = (rng) => {
  if (chance(rng, 0.15)) return mavenBound(rng);
  return repeat(rng, 1, 3, () => mavenRestriction(rng)).join(pick(rng, [",", ", ", ""]));
};

// ---------------------------------------------------------------------------------------------
// Huge numbers: just below, at and above 2^53 (0.5.0 compared numbers above 2^53 - 1 inexactly)
// ---------------------------------------------------------------------------------------------

const HUGE_IDS = [
  "9007199254740990",
  "9007199254740991",
  "9007199254740992",
  "9007199254740993",
  "9007199254740994",
  "9007199254740995",
  "09007199254740993",
  "18446744073709551616",
  "18446744073709551617",
  "123456789012345678901234567890",
  "1",
  "2",
];

/** A prerelease (without the leading `-`) with one or two numeric ids, maybe a label after. */
function hugePrerelease(rng: Rng): string {
  const ids = repeat(rng, 1, 2, () => pick(rng, HUGE_IDS));
  if (chance(rng, 0.3)) ids.push(pick(rng, ["rc", "beta", "a", "1"]));
  return ids.join(".");
}

function hugeNuGetVersion(rng: Rng): string {
  const base = pick(rng, ["1.0.0", "1", "1.0", "01.0.0", "1.0.0.0", "1.0.0.1", "2.0.0"]);
  return `${base}-${hugePrerelease(rng)}`;
}

const nugetHugeConstraint: Generator = (rng) => {
  const kind = between(rng, 0, 5);
  const a = chance(rng, 0.15) ? nugetVersion(rng, 0.2) : hugeNuGetVersion(rng);
  const b = hugeNuGetVersion(rng);
  if (kind === 0) return a;
  if (kind === 1) return `[${a}]`;
  if (kind === 2) return `${pick(rng, ["(", "["])}${a},)`;
  if (kind === 3) return `(,${b}${pick(rng, [")", "]"])}`;
  return `${pick(rng, ["(", "["])}${a},${b}${pick(rng, [")", "]"])}`;
};

/**
 * NuGet constraints built to exercise 0.5.0 validity: Number-equal bounds with every bracket
 * combination (0.5.0 rejected the ones not inclusive on both sides), and build metadata with
 * dashes and huge numbers (which is not a prerelease).
 */
const nugetEdgeConstraint: Generator = (rng) => {
  const lo = pick(rng, HUGE_IDS);
  const hi = pick(rng, HUGE_IDS);
  const build = pick(rng, ["+ci-9007199254740993", "+x.9007199254740993-y", "+b-1", ""]);
  const a = `1.0.0-${lo}${chance(rng, 0.3) ? build : ""}`;
  const b = `${pick(rng, ["1.0.0", "2.0.0"])}${chance(rng, 0.6) ? `-${hi}` : ""}${build}`;
  const kind = between(rng, 0, 3);
  if (kind === 0) return `1.0.0${build}`;
  if (kind === 1) return `[1.0.0${build}]`;
  return `${pick(rng, ["(", "["])}${kind === 2 ? a : `1.0.0${build}`},${b}${pick(rng, [")", "]"])}`;
};

const semverHugeConstraint: Generator = (rng) => {
  const version = () => {
    const kind = between(rng, 0, 2);
    if (kind === 0) return `1.0.0-${hugePrerelease(rng)}`;
    if (kind === 1) return `${pick(rng, HUGE_IDS)}.0.0`;
    return `1.${pick(rng, HUGE_IDS)}.0`;
  };
  return repeat(rng, 1, 2, () =>
    repeat(rng, 1, 2, () => `${pick(rng, NPM_OPS)}${version()}`).join(" "),
  ).join(" || ");
};

const composerHugeConstraint: Generator = (rng) =>
  repeat(rng, 1, 2, () =>
    repeat(rng, 1, 2, () => {
      const pre = chance(rng, 0.7)
        ? `-${pick(rng, ["beta", "rc", "RC", "alpha"])}${pick(rng, HUGE_IDS)}`
        : "";
      return `${pick(rng, COMPOSER_OPS)}1.0.0${pre}`;
    }).join(" "),
  ).join(" || ");

const cargoHugeConstraint: Generator = (rng) =>
  repeat(rng, 1, 2, () => `${pick(rng, CARGO_OPS)}1.0.0-${hugePrerelease(rng)}`).join(", ");

const mavenHugeConstraint: Generator = (rng) => {
  const bound = () =>
    `${pick(rng, ["1.", "", "2."])}${pick(rng, HUGE_IDS)}${pick(rng, ["", ".0", "-rc1", "-1"])}`;
  const kind = between(rng, 0, 3);
  if (kind === 0) return bound();
  if (kind === 1) return `[${bound()}]`;
  return `${pick(rng, ["[", "("])}${chance(rng, 0.2) ? "" : bound()},${chance(rng, 0.2) ? "" : bound()}${pick(rng, ["]", ")"])}`;
};

function hugeSemverUniverse(): string[] {
  return HUGE_IDS.flatMap((id) => [
    `1.0.0-${id}`,
    `1.0.0-${id}.rc`,
    `1.0.0-${id}.1`,
    `1.0.0-${id}.9007199254740993`,
    `1.0.0-rc.${id}`,
    `1.0.0-beta${id}`,
    `${id}.0.0`,
    `1.${id}.0`,
  ]).concat(["1.0.0", "1.0.0-1", "1.0.0-rc", "0.9.0", "2.0.0"]);
}

const NUGET_HUGE_UNIVERSE = HUGE_IDS.flatMap((id) =>
  ["1.0.0", "1", "1.0", "01.0.0", "1.0.0.0", "1.0.0.1", "2.0.0"].flatMap((base) => [
    `${base}-${id}`,
    `${base}-${id}.rc`,
    `${base}-${id}.11`,
    `${base}-${id}.9007199254740993`,
    `${base}-${id}.18446744073709551617.1`,
  ]),
).concat(["1.0.0", "1.0.0-rc", "1.0.0-1", "0.9.0"]);

const MAVEN_HUGE_UNIVERSE = HUGE_IDS.flatMap((id) => [
  id,
  `1.${id}`,
  `2.${id}`,
  `1.${id}.0`,
  `1.${id}-rc1`,
  `${id}-1`,
]).concat(["1", "1.0", "2", "0.9"]);

// ---------------------------------------------------------------------------------------------
// Synthetic version universes
// ---------------------------------------------------------------------------------------------

function cross(bases: readonly string[], suffixes: readonly string[]): string[] {
  return bases.flatMap((base) => suffixes.map((suffix) => `${base}${suffix}`));
}

function triples(numbers: readonly number[]): string[] {
  return numbers.flatMap((a) => numbers.flatMap((b) => numbers.map((c) => `${a}.${b}.${c}`)));
}

const SEMVER_SUFFIXES = [
  "",
  "-alpha",
  "-alpha.1",
  "-beta",
  "-beta.1",
  "-beta.2",
  "-rc.1",
  "-rc.2",
  "-rc.10",
  "-0",
  "-1",
  "-Beta.1",
  "-x.7",
  "-rc.1.2",
  "-rc-1",
];
const SEMVER_UNIVERSE = [
  ...cross(triples([0, 1, 2, 3]), SEMVER_SUFFIXES),
  ...cross(["9.9.9", "10.0.0", "1.10.0", "1.2.10"], SEMVER_SUFFIXES),
];

const COMPOSER_SUFFIXES = [
  "",
  "-alpha",
  "-alpha1",
  "-alpha.1",
  "-beta",
  "-beta2",
  "-beta.2",
  "-rc",
  "-rc0",
  "-rc1",
  "-rc.1",
  "-rc2",
  "-rc.2",
  "-rc10",
];
const COMPOSER_UNIVERSE = [
  ...cross(triples([0, 1, 2, 3]), COMPOSER_SUFFIXES),
  ...cross(["9.9.9", "10.0.0", "1.10.0"], COMPOSER_SUFFIXES),
];

const NUGET_SUFFIXES = [
  "",
  "-alpha",
  "-beta",
  "-beta.1",
  "-beta.2",
  "-Beta.1",
  "-betamax",
  "-beta2",
  "-beta-x",
  "-rc.1",
  "-rc.10",
  "-rc.1.2",
  "-0",
  "-1",
  "-x-y",
  "-a.b",
];
const NUGET_BASES = [
  ...triples([0, 1, 2, 3]),
  "1",
  "2",
  "1.2",
  "1.0.0.0",
  "1.2.3.0",
  "1.2.3.4",
  "1.2.3.1",
  "1.2.0.1",
  "1.0.0.1",
  "2.0.0.1",
  "0.0.0.1",
  "01.2.0",
  "3.0.0.0",
  "10.0.0",
];
const NUGET_UNIVERSE = cross(NUGET_BASES, NUGET_SUFFIXES);

const MAVEN_UNIVERSE_SUFFIXES = [
  "",
  "-alpha",
  "-alpha-1",
  "-alpha1",
  "-a1",
  "-beta",
  "-beta-2",
  ".beta2",
  "-b2",
  "-m3",
  "-M.1",
  "-milestone-1",
  "-rc1",
  "-RC1",
  "-rc-1",
  "-cr2",
  ".RC1",
  "-snapshot-1",
  "-sp1",
  "-SP1",
  "-final",
  "-ga",
  ".Final",
  "-jre",
  "-ea",
  "-1",
  "-1-beta",
  "-SP1-beta",
  "-rc1-foo",
  "-alpha-beta",
  "-sp1-rc1",
  "-foo",
  "-rc.1+build.5",
  "+build",
  "-rc1.0",
];
const MAVEN_UNIVERSE_BASES = [
  "0.9",
  "1",
  "1.0",
  "1.0.0",
  "1.0.1",
  "1.5",
  "1.9.9",
  "2",
  "2.0",
  "2.0.0",
  "2.3.1",
  "3.0",
  "3.1",
  "10",
  "10.0.0.1",
];
const MAVEN_UNIVERSE = [
  ...cross(MAVEN_UNIVERSE_BASES, MAVEN_UNIVERSE_SUFFIXES),
  "latest",
  "v1.0",
  "abc",
  "RELEASE",
  "1.x",
  "0",
  "0-alpha",
];

// ---------------------------------------------------------------------------------------------
// The property
// ---------------------------------------------------------------------------------------------

interface Case {
  eco: Eco;
  generate: Generator;
  universe: readonly string[];
  /** Constraints to generate besides the fixed ones. */
  count: number;
  /** Hand-written constraints that must be part of the run (edge cases of the grammar). */
  fixed: readonly string[];
  seed: number;
  /** A run with numbers around 2^53 (many constraints are `unsupported`, the universe is partly invalid). */
  huge?: boolean;
}

interface Tally {
  equivalent: number;
  narrowed: number;
  unsupported: number;
  checked: number;
  /** Constraints that 0.5.0 accepted. */
  valid: number;
}

function check(c: Case): Tally {
  const adapter = ADAPTERS[c.eco];
  const rng = mulberry32(c.seed);
  const constraints = [...c.fixed, ...Array.from({ length: c.count }, () => c.generate(rng))];
  const universe = c.universe.filter((v) => adapter.validateVersion(v));
  // A huge universe holds versions some ecosystems reject; the others must be all valid.
  if (!c.huge)
    expect(universe.length, "universe is valid for the ecosystem").toBe(c.universe.length);
  expect(universe.length).toBeGreaterThan(0);
  const tally: Tally = { equivalent: 0, narrowed: 0, unsupported: 0, checked: 0, valid: 0 };
  const failures: string[] = [];
  for (const constraint of constraints) {
    const trimmed = constraint.trim();
    if (trimmed === "" || trimmed === "*") continue;
    // A constraint 0.5.0 rejected matched nothing: it must never become an active grant.
    if (!v050ValidRange(c.eco, constraint)) {
      const rejected = translateLegacyGrant(
        { eco: c.eco, package: "p", versions: constraint },
        adapter,
      );
      if (rejected.status !== "unsupported" || rejected.grant !== null) {
        failures.push(
          `INVALID IN 0.5.0 BUT ACTIVE ${JSON.stringify(constraint)} -> ${JSON.stringify(rejected.grant)}`,
        );
      }
      continue;
    }
    tally.valid++;
    const result = translateLegacyGrant(
      { eco: c.eco, package: "p", versions: constraint },
      adapter,
    );
    tally[result.status]++;
    if (result.grant === null) continue;
    const parsed = parseGrantVersions(result.grant.versions, adapter);
    if (!parsed.ok) {
      failures.push(`${JSON.stringify(constraint)} -> ${result.grant.versions}: does not parse`);
      continue;
    }
    for (const version of universe) {
      const before = v050Allows(c.eco, version, constraint);
      const after = matchesGrantVersions(parsed.value, version, adapter);
      tally.checked++;
      if (after && !before) {
        failures.push(
          `WIDENED ${JSON.stringify(constraint)} -> ${result.grant.versions} on ${version}`,
        );
      } else if (result.status === "equivalent" && before !== after) {
        failures.push(
          `NOT EQUIVALENT ${JSON.stringify(constraint)} -> ${result.grant.versions} on ${version}: old ${before}, new ${after}`,
        );
      }
      if (failures.length >= 8) break;
    }
    if (failures.length >= 8) break;
  }
  expect(failures).toEqual([]);
  return tally;
}

const CASES: Case[] = [
  {
    eco: "npm",
    generate: npmConstraint,
    universe: SEMVER_UNIVERSE,
    count: 600,
    seed: 0x6e706d,
    fixed: [
      "^1.0",
      "^1.2.3-beta.1",
      "~1.2",
      ">=1.0.0-rc.1 >=1.2.0 <2.0.0",
      ">=1.2.0-beta.1 <2.0.0",
      ">=1.0.0-beta.1 <3.0.0-rc.1",
      "<2.0.0-0",
      ">1.0.0-rc.1 <=1.0.0-rc.2",
      "1.0.0-rc.1 || 2.0.0-beta.1",
      "x",
      "<*",
      "1.2.3 - 2.3.4",
    ],
  },
  {
    eco: "generic",
    generate: npmConstraint,
    universe: SEMVER_UNIVERSE,
    count: 250,
    seed: 0x67656e,
    fixed: [],
  },
  {
    eco: "swift",
    generate: npmConstraint,
    universe: SEMVER_UNIVERSE,
    count: 250,
    seed: 0x737766,
    fixed: [],
  },
  {
    eco: "cargo",
    generate: cargoConstraint,
    universe: SEMVER_UNIVERSE,
    count: 500,
    seed: 0x636172,
    fixed: ["1.2", "0.2", "=1.2", "~1.2", ">=1.4, <2", "1.2.3-beta.1", "*", "<0.0.0-0"],
  },
  {
    eco: "composer",
    generate: composerConstraint,
    universe: COMPOSER_UNIVERSE,
    count: 600,
    seed: 0x636f6d,
    fixed: [
      "1.2",
      "1.0.0-rc2",
      "=1.0.0-rc.2",
      ">=1.0.0-rc2 <1.0.0",
      "^1.0.0-beta1",
      "1.2.* | 2.0",
      "!=1.5.0",
      ">=1.0 !=1.5.0-beta.1",
      "@dev",
    ],
  },
  {
    eco: "nuget",
    generate: nugetConstraint,
    universe: NUGET_UNIVERSE,
    count: 600,
    seed: 0x6e7567,
    fixed: [
      "*",
      "*-*",
      "1.2.0-*",
      "1.2.0-beta*",
      "1.2.0-beta.*",
      "1.2.3.*-*",
      "[1.0,2.0)",
      "(1.0,)",
      "(,2.0]",
      "(,2.0)",
      "[1.0]",
      "[1.0.0-beta.1,2.0.0)",
      "0.0.0-0",
    ],
  },
  {
    eco: "maven",
    generate: mavenConstraint,
    universe: MAVEN_UNIVERSE,
    count: 450,
    seed: 0x6d6176,
    fixed: [
      "[1.0,2.0)",
      "[1.0,2.0),[3.0,4.0)",
      "1.0",
      "(,1.0]",
      "[1.0]",
      "[2.3.1]",
      "[2.0-rc1]",
      "[1.0-rc1,2.0)",
      "(,)",
      "[1.0,1.0.0)",
      "latest",
    ],
  },
  {
    eco: "nuget",
    generate: nugetHugeConstraint,
    universe: NUGET_HUGE_UNIVERSE,
    count: 1500,
    seed: 0x6e7568,
    huge: true,
    fixed: [
      "(1.0.0-9007199254740992,)",
      "(,1.0.0-9007199254740993)",
      "[1.0.0-9007199254740992]",
      "[1.0.0-9007199254740991,1.0.0-9007199254740992)",
      "(1.0.0-9007199254740990,1.0.0-9007199254740991]",
    ],
  },
  {
    eco: "npm",
    generate: semverHugeConstraint,
    universe: hugeSemverUniverse(),
    count: 400,
    seed: 0x6e7068,
    huge: true,
    fixed: [">1.0.0-9007199254740991", "<=1.0.0-9007199254740992"],
  },
  {
    eco: "generic",
    generate: semverHugeConstraint,
    universe: hugeSemverUniverse(),
    count: 200,
    seed: 0x676568,
    huge: true,
    fixed: [],
  },
  {
    eco: "swift",
    generate: semverHugeConstraint,
    universe: hugeSemverUniverse(),
    count: 200,
    seed: 0x737768,
    huge: true,
    fixed: [],
  },
  {
    eco: "cargo",
    generate: cargoHugeConstraint,
    universe: hugeSemverUniverse(),
    count: 300,
    seed: 0x636168,
    huge: true,
    fixed: [">=1.0.0-9007199254740991"],
  },
  {
    eco: "composer",
    generate: composerHugeConstraint,
    universe: hugeSemverUniverse().concat(
      HUGE_IDS.flatMap((id) => [`1.0.0-beta${id}`, `1.0.0-rc${id}`]),
    ),
    count: 400,
    seed: 0x636f68,
    huge: true,
    fixed: [
      "<1.0.0-beta9007199254740993",
      ">=1.0.0-beta9007199254740993",
      "1.0.0-beta9007199254740993",
    ],
  },
  {
    eco: "maven",
    generate: mavenHugeConstraint,
    universe: MAVEN_HUGE_UNIVERSE,
    count: 400,
    seed: 0x6d6168,
    huge: true,
    fixed: ["[9007199254740993]", "(,9007199254740992)", "[1.9007199254740992,1.9007199254740993)"],
  },
  {
    eco: "nuget",
    generate: nugetEdgeConstraint,
    universe: hugeSemverUniverse(),
    count: 600,
    seed: 0x6e6564,
    huge: true,
    fixed: [
      "[1.0.0-9007199254740992,1.0.0-9007199254740993)",
      "(1.0.0-9007199254740992,1.0.0-9007199254740993]",
      "(1.0.0-9007199254740992,1.0.0-9007199254740993)",
      "[1.0.0-9007199254740993,1.0.0-9007199254740992]",
      "[1.0.0+ci-9007199254740993]",
      "[1.0.0+x.9007199254740993-y,2.0.0)",
    ],
  },
];

describe("migration never widens access (property tests)", () => {
  for (const c of CASES) {
    const label = c.huge === true ? "huge numbers: " : "";
    it(`${label}${c.eco}: translations admit no version the 0.5.0 constraint rejected`, () => {
      const tally = check(c);
      // The run is not vacuous: plenty of translations were actually compared.
      if (c.huge === true) {
        expect(tally.valid).toBeGreaterThan(5);
        expect(tally.checked).toBeGreaterThan(100);
      } else {
        expect(tally.checked).toBeGreaterThan(50_000);
        expect(tally.equivalent + tally.narrowed).toBeGreaterThan(c.count / 4);
      }
      if (c.eco === "nuget" && c.huge === true) {
        // Bounds beyond 2^53 - 1 are refused, the others still translate.
        expect(tally.unsupported).toBeGreaterThan(100);
        expect(tally.equivalent + tally.narrowed).toBeGreaterThan(100);
      }
    }, 60_000);
  }

  it("is deterministic: the same seed generates the same constraints", () => {
    const a = Array.from({ length: 20 }, mulberry32(7).bind(null));
    const b = Array.from({ length: 20 }, mulberry32(7).bind(null));
    expect(a).toEqual(b);
    expect(npmConstraint(mulberry32(1))).toBe(npmConstraint(mulberry32(1)));
  });
});
