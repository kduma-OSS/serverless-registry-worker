import { describe, expect, it } from "vitest";
import {
  comparePrecedence,
  compareVersionNames,
  isAutomaticTagName,
  isReservedName,
  isSemverLike,
  isTagSyntax,
  isUnstable,
  isVersionName,
  prereleaseInfo,
} from "../../src/adapters/oci/version";

const HEX = "05b3abf2579a5eb66403cd78be557fd860633a1fe2103c7642030defe32c657f";

const STABLE = ["1.4.2", "v1.4.2", "0.0.0", "1.4.2_20261220", "1.4.2_a.b-c", "v1.0.0_001"];
const PRERELEASE = ["1.4.2-rc.1", "1.4.2-alpine", "v1.4.2-rc.1", "1.4.2-rc.1_5", "1.0.0-0.x-y.z"];
const OPAQUE = [
  "2026-12-20",
  "main-abc123",
  "main",
  "stable",
  "_x",
  "1.2.3.4",
  "1.4.2_",
  "1.4.2-",
  "1.4.2_a_b",
  "01.4.2",
  "1.4.2-01",
  "V1.4.2",
  "vv1.4.2",
  "1.4-alpine",
  "v",
  "01",
];
const AUTOMATIC = ["latest", "1", "0", "1.4", "0.2", "v1", "v1.4", "2026"];
/** Reserved, but versions of their own: what a publish without a chosen name sends. */
const INTERNAL_VERSIONS = [
  `untagged-sha256-${HEX}`,
  `sha256-${HEX}.sig`,
  `sha256-${HEX}.att`,
  `sha256-${HEX}.sbom`,
];
const INTERNAL_OTHER = [
  `sha256-${HEX}`,
  "sha256-abc123",
  "sha256-abc123.sig",
  "untagged-sha256-",
  "untagged-sha256-abc",
  `untagged-sha256-${HEX.toUpperCase()}`,
  `untagged-sha256-${HEX}.sig`,
];
const NOT_A_TAG = ["", ".x", "-x", "a/b", "1.4.2+5", "a b", "x\n", "ż", "a".repeat(129)];

describe("classification", () => {
  it.each<[string, readonly string[], [boolean, boolean, boolean, boolean]]>([
    // tag syntax, semver-like, reserved, version
    ["stable", STABLE, [true, true, false, true]],
    ["prerelease", PRERELEASE, [true, true, false, true]],
    ["opaque", OPAQUE, [true, false, false, true]],
    ["automatic tag", AUTOMATIC, [true, false, true, false]],
    ["internal version", INTERNAL_VERSIONS, [true, false, true, true]],
    ["other internal", INTERNAL_OTHER, [true, false, true, false]],
    ["not a tag", NOT_A_TAG, [false, false, false, false]],
  ])("%s names", (_, names, expected) => {
    for (const name of names) {
      const found = [
        isTagSyntax(name),
        isSemverLike(name),
        isReservedName(name),
        isVersionName(name),
      ];
      expect(found, JSON.stringify(name)).toEqual(expected);
    }
  });

  it("separates the automatic tags from the other reserved names", () => {
    for (const name of AUTOMATIC) expect(isAutomaticTagName(name), name).toBe(true);
    for (const name of [...STABLE, ...OPAQUE, ...INTERNAL_VERSIONS, ...INTERNAL_OTHER]) {
      expect(isAutomaticTagName(name), name).toBe(false);
    }
  });

  it("allows 128 characters", () => {
    expect(isVersionName("a".repeat(128))).toBe(true);
    expect(isSemverLike(`1.0.0-${"a".repeat(122)}`)).toBe(true);
    expect(isSemverLike(`1.0.0-${"a".repeat(123)}`)).toBe(false);
  });
});

describe("prerelease information", () => {
  it.each<[string, { target: string; identifiers: string[] }]>([
    ["1.4.2-alpine", { target: "1.4.2", identifiers: ["alpine"] }],
    ["1.4.2-rc.1", { target: "1.4.2", identifiers: ["rc", "1"] }],
    ["v1.4.2-rc.1_5", { target: "1.4.2", identifiers: ["rc", "1"] }],
  ])("%s", (name, info) => {
    expect(isUnstable(name)).toBe(true);
    expect(prereleaseInfo(name)).toEqual(info);
  });

  it("is null for stable names, and for opaque ones, which never count as stable", () => {
    for (const name of STABLE) {
      expect(isUnstable(name), name).toBe(false);
      expect(prereleaseInfo(name), name).toBeNull();
    }
    for (const name of [...OPAQUE, ...INTERNAL_VERSIONS, ...NOT_A_TAG]) {
      expect(isUnstable(name), name).toBe(true);
      expect(prereleaseInfo(name), name).toBeNull();
    }
  });
});

describe("order", () => {
  /** Ascending, opaque names first (in reverse byte order). */
  const ORDERED = [
    "main",
    "Main",
    "2026-12-20",
    "v0.9.0",
    "0.9.0",
    "1.0.0-1",
    "1.0.0-2",
    "1.0.0-10",
    "1.0.0-alpha",
    "1.0.0-alpha.1",
    "1.0.0-beta",
    "v1.0.0",
    "1.0.0",
    "v1.0.0_10",
    "1.0.0_10",
    "1.0.0_9",
    "1.0.0_a",
    "1.2.0",
    "1.10.0",
    "9007199254740992.0.0",
    "9007199254740993.0.0",
  ];

  it("is total: every pair compares by its position", () => {
    for (const [i, a] of ORDERED.entries()) {
      for (const [j, b] of ORDERED.entries()) {
        expect(Math.sign(compareVersionNames(a, b)), `${a} ? ${b}`).toBe(Math.sign(i - j));
      }
    }
  });

  it("lists highest first as docs/api.md 6.6 does", () => {
    const listed = ["b", "1.0.0", "a", "2.0.0", "v2.0.0"].sort((a, b) => compareVersionNames(b, a));
    expect(listed).toEqual(["2.0.0", "v2.0.0", "1.0.0", "a", "b"]);
  });

  it("compares by precedence alone for grants", () => {
    expect(comparePrecedence("v1.4.2", "1.4.2")).toBe(0);
    expect(comparePrecedence("1.4.2_20261220", "1.4.2")).toBe(0);
    expect(comparePrecedence("1.4.2-rc.1", "1.4.2")).toBeLessThan(0);
    expect(comparePrecedence("1.10.0", "v1.9.0_1")).toBeGreaterThan(0);
    expect(() => comparePrecedence("main", "1.0.0")).toThrow(TypeError);
  });
});
