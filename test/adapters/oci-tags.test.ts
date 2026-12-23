import { describe, expect, it } from "vitest";
import { automaticTags, resolveAutomatic } from "../../src/adapters/oci/tags";

const VERSIONS = [
  "1.10.0",
  "1.9.3",
  "1.9.12",
  "2.0.0-rc.1",
  "2.1.0-alpine",
  "0.1.0",
  "v1.2.0",
  "v3.0.0",
  "main",
  "constructor",
  "untagged-sha256-00",
];

const TAGS = {
  "0": "0.1.0",
  "0.1": "0.1.0",
  "1": "1.10.0",
  "1.9": "1.9.12",
  "1.10": "1.10.0",
  v1: "v1.2.0",
  "v1.2": "v1.2.0",
  v3: "v3.0.0",
  "v3.0": "v3.0.0",
  latest: "v3.0.0",
};

describe("automatic tags", () => {
  it("name the highest stable version of each line, whatever the order", () => {
    expect(automaticTags(VERSIONS)).toEqual(TAGS);
    expect(automaticTags([...VERSIONS].reverse())).toEqual(TAGS);
  });

  it("resolve one by one to the same versions", () => {
    for (const [tag, version] of Object.entries(TAGS)) {
      expect(resolveAutomatic(tag, VERSIONS), tag).toBe(version);
    }
    for (const tag of ["2", "2.0", "2.1", "v2", "1.8", "1.10.0", "main", "constructor", "V1", ""]) {
      expect(resolveAutomatic(tag, VERSIONS), tag).toBeNull();
    }
  });

  it("do not exist without a stable version", () => {
    expect(automaticTags([])).toEqual({});
    expect(automaticTags(["1.0.0-rc.1", "1.0.0-alpine", "main"])).toEqual({});
    expect(resolveAutomatic("latest", ["1.0.0-rc.1"])).toBeNull();
  });

  it("break ties of precedence by the order of versions", () => {
    expect(resolveAutomatic("latest", ["v1.0.0", "1.0.0"])).toBe("1.0.0");
    expect(resolveAutomatic("1", ["1.0.0_2", "1.0.0", "1.0.0_1"])).toBe("1.0.0_2");
    expect(resolveAutomatic("v1", ["v1.0.0", "1.5.0"])).toBe("v1.0.0");
  });

  it("compare numbers of any size", () => {
    const large = "1.0.99999999999999999999";
    expect(resolveAutomatic("1.0", ["1.0.99999999999999999998", large, "1.0.9"])).toBe(large);
  });
});
