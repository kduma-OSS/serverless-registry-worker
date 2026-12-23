import { describe, expect, it } from "vitest";
import { compareMavenVersions } from "../../src/adapters/maven/version";
import { compareNuGetVersions } from "../../src/adapters/nuget/version";
import {
  channelFromRef,
  compareDevBuilds,
  formatDevVersion,
  headlineOf,
  isDevVersion,
  isValidChannel,
  isValidChannelPattern,
  matchesChannelPattern,
  newestDevBuilds,
  parseDevVersion,
  withoutDevBuilds,
  type DevVersion,
} from "../../src/core/devbuild";
import { compareVersions } from "../../src/core/semver";
import fixtures from "./devbuild.fixtures.json";

const valid = fixtures.versions.flatMap(({ version, parsed }) =>
  parsed === null ? [] : [{ version, parsed }],
);

describe("isValidChannel", () => {
  it.each(fixtures.channels)("$channel: $valid", ({ channel, valid }) => {
    expect(isValidChannel(channel)).toBe(valid);
  });
});

describe("parseDevVersion", () => {
  it.each(fixtures.versions)("reads $version", ({ version, parsed }) => {
    expect(parseDevVersion(version)).toEqual(parsed);
    expect(isDevVersion(version)).toBe(parsed !== null);
  });
});

describe("formatDevVersion", () => {
  it.each(valid)("writes $version", ({ version, parsed }) => {
    expect(formatDevVersion(parsed)).toBe(version);
  });

  it.each([
    { base: "1.0" },
    { base: "01.0.0" },
    { channel: "latest" },
    { channel: "a.b" },
    { number: "01" },
    { number: "1000000000000000" },
    { sha: "g123456" },
    { sha: "1234567+x" },
    // Reads as a valid version, but with other parts than these.
    { channel: "main.1.g1234567", number: "" },
  ])("refuses %j", (part) => {
    const parts = { base: "1.0.0", channel: "main", number: "1", sha: "1234567", ...part };
    expect(formatDevVersion(parts)).toBeNull();
  });
});

describe("channelFromRef", () => {
  it.each(fixtures.refs)("maps '$ref' to $channel", async ({ ref, channel }) => {
    const result = await channelFromRef(ref);
    expect(result).toBe(channel);
    if (result !== null) expect(isValidChannel(result)).toBe(true);
  });
});

describe("matchesChannelPattern", () => {
  it.each(fixtures.patterns)("$pattern on $channel: $matches", ({ pattern, channel, matches }) => {
    expect(matchesChannelPattern(pattern, channel)).toBe(matches);
  });

  it("tells patterns from other strings", () => {
    for (const pattern of ["*", "main", "pr-*", "release-*", "*-hotfix"]) {
      expect(isValidChannelPattern(pattern)).toBe(true);
    }
    for (const pattern of ["", "A*", "a?", "a_b", "a".repeat(41)]) {
      expect(isValidChannelPattern(pattern)).toBe(false);
    }
  });
});

describe("compareDevBuilds", () => {
  const build = (base: string, number: string, sha = "1234567"): DevVersion => ({
    base,
    channel: "main",
    number,
    sha,
  });

  it("orders by base, then build number, then sha", () => {
    const ordered = [
      build("0.9.9", "999999999999999"),
      build("1.0.0", "9"),
      build("1.0.0", "10", "aaaaaaa"),
      build("1.0.0", "10", "bbbbbbb"),
      build("1.0.0", "999999999999998"),
      build("1.0.0", "999999999999999"),
      build("1.0.2", "1"),
      build("1.0.10", "1"),
      build("1.2.0", "1"),
      build("10.0.0", "1"),
      build("9007199254740992.0.0", "1"),
      build("9007199254740993.0.0", "1"),
    ];
    for (const [i, a] of ordered.entries()) {
      for (const [j, b] of ordered.entries()) {
        expect(compareDevBuilds(a, b)).toBe(Math.sign(i - j));
      }
    }
  });
});

describe("precedence in the ecosystems", () => {
  // Channels that are qualifiers to Maven are the likeliest to upset its ordering.
  const qualifiers = ["alpha", "beta", "rc", "snapshot", "sp", "ga", "final", "release", "m1"];
  const versions = [
    ...valid.map(({ version }) => version),
    ...qualifiers.map((channel) => `1.0.0-alpha.0.${channel}.1.g1234567`),
  ];
  const comparators = {
    semver: compareVersions,
    nuget: compareNuGetVersions,
    maven: compareMavenVersions,
  };

  describe.each(Object.entries(comparators))("%s", (_, compare) => {
    it.each(versions)("sorts %s below its release and below alpha.1", (version) => {
      const base = parseDevVersion(version)?.base;
      expect(compare(version, `${base}`)).toBeLessThan(0);
      expect(compare(version, `${base}-alpha.1`)).toBeLessThan(0);
    });
  });
});

describe("dev builds among the versions of a package", () => {
  const MAIN_OLD = "1.4.3-alpha.0.main.100.gaaaaaaa";
  const MAIN_LONG = "1.4.3-alpha.0.main.1000.g0000000";
  const MAIN_BASE = "1.10.0-alpha.0.main.5.gbbbbbbb";
  const PR = "9.0.0-alpha.0.pr-7.150.gccccccc";
  const versions = ["1.4.2", MAIN_OLD, PR, MAIN_BASE, "1.4.3-alpha.1", MAIN_LONG];

  it("drops the dev builds and keeps the order", () => {
    expect(withoutDevBuilds(versions)).toEqual(["1.4.2", "1.4.3-alpha.1"]);
    expect(withoutDevBuilds([PR])).toEqual([]);
  });

  it("finds the newest build of every channel by base, then number", () => {
    expect([...newestDevBuilds(versions)]).toEqual([
      ["main", MAIN_BASE],
      ["pr-7", PR],
    ]);
    expect([...newestDevBuilds([MAIN_LONG, MAIN_OLD])]).toEqual([["main", MAIN_LONG]]);
    expect([...newestDevBuilds([MAIN_OLD, MAIN_LONG])]).toEqual([["main", MAIN_LONG]]);
    expect(newestDevBuilds(["1.4.2", "1.4.3-alpha.1"]).size).toBe(0);
  });

  it("takes the first version that is not a dev build as the headline", () => {
    const same = (v: string): string => v;
    expect(headlineOf([PR, MAIN_BASE, "1.4.3-alpha.1", "1.4.2"], same)).toBe("1.4.3-alpha.1");
    expect(headlineOf(["1.4.2", MAIN_OLD], same)).toBe("1.4.2");
    expect(headlineOf([PR, MAIN_OLD], same)).toBe(PR);
    expect(headlineOf([], same)).toBeUndefined();
    expect(headlineOf([{ v: PR }, { v: "1.0.0" }], (item) => item.v)).toEqual({ v: "1.0.0" });
  });
});
