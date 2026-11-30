import { describe, expect, it } from "vitest";
import { channelFromVersion, channelOf, isValidChannel } from "../../src/core/channels";

describe("channelFromVersion", () => {
  it("is stable for versions without a prerelease part", () => {
    for (const v of ["1.0.0", "v2.3.4", "1.2", "10.0.0+build.5", "1.0.0-final", "2.0-GA"]) {
      expect(channelFromVersion(v)).toBe("stable");
    }
  });

  it("takes the first alphabetic label of the prerelease part", () => {
    expect(channelFromVersion("2.0.0-beta.3")).toBe("beta");
    expect(channelFromVersion("1.0.0-RC1")).toBe("rc");
    expect(channelFromVersion("1.0.0-alpha")).toBe("alpha");
    expect(channelFromVersion("1.6.0-SNAPSHOT")).toBe("snapshot");
    expect(channelFromVersion("1.0.0-next.1+sha.abc")).toBe("next");
  });

  it("falls back to preview when the prerelease part has no label", () => {
    expect(channelFromVersion("1.0.0-1")).toBe("preview");
    expect(channelFromVersion("1.0.0-0.3.7")).toBe("preview");
  });
});

describe("channelOf", () => {
  it("prefers the stored channel over the derived one", () => {
    expect(channelOf({ version: "1.0.0", channel: "lts" })).toBe("lts");
    expect(channelOf({ version: "1.0.0-beta.1" })).toBe("beta");
    expect(channelOf({ version: "1.0.0" })).toBe("stable");
  });
});

describe("isValidChannel", () => {
  it("accepts lower-case slugs only", () => {
    for (const ok of ["stable", "beta", "rc", "nightly-2", "v1.x", "a_b"]) {
      expect(isValidChannel(ok)).toBe(true);
    }
    for (const bad of ["", "Beta", "-x", "a b", "a/b", "*", "x".repeat(33), 3, null]) {
      expect(isValidChannel(bad)).toBe(false);
    }
  });
});
