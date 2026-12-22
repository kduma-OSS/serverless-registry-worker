import { describe, expect, it } from "vitest";
import { DEFAULT_ECOS, ECOS, isEco, isManifestFile, rebaseUrl } from "../../src/adapters/types";

describe("isEco", () => {
  it("accepts every ecosystem", () => {
    for (const eco of ECOS) expect(isEco(eco)).toBe(true);
    const defaults = ["composer", "npm", "cargo", "generic", "nuget", "swift", "maven"];
    expect(ECOS).toEqual([...defaults, "oci"]);
    expect(DEFAULT_ECOS).toEqual(defaults);
  });

  it("rejects anything else", () => {
    for (const value of ["pypi", "", "NPM", null, 1, undefined]) expect(isEco(value)).toBe(false);
  });
});

describe("isManifestFile", () => {
  it("accepts files with optional role and labels", () => {
    expect(isManifestFile({ name: "a.zip", size: 1, sha256: "0".repeat(64) })).toBe(true);
    expect(
      isManifestFile({
        name: "a.tar.gz",
        size: 1,
        sha256: "0".repeat(64),
        role: "archive",
        labels: { os: "linux", arch: "x86_64" },
      }),
    ).toBe(true);
  });

  it.each([
    null,
    [],
    { name: "a", size: "1", sha256: "x" },
    { name: "a", size: 1 },
    { name: "a", size: 1, sha256: "x", role: 1 },
    { name: "a", size: 1, sha256: "x", labels: { os: 1 } },
    { name: "a", size: 1, sha256: "x", labels: ["linux"] },
  ])("rejects %j", (value) => {
    expect(isManifestFile(value)).toBe(false);
  });
});

describe("rebaseUrl", () => {
  const base = "https://registry.example/public";

  it("keeps the path, query and fragment and replaces the origin", () => {
    expect(rebaseUrl("https://old.example/npm/@a/b/-/b-1.0.0.tgz", base)).toBe(
      `${base}/npm/@a/b/-/b-1.0.0.tgz`,
    );
    expect(rebaseUrl("https://registry.example/nuget/registration/x/index.json#1.0.0", base)).toBe(
      `${base}/nuget/registration/x/index.json#1.0.0`,
    );
    expect(rebaseUrl("https://registry.example/generic/a%2Fb/1.0.0/f?x=1", base)).toBe(
      `${base}/generic/a%2Fb/1.0.0/f?x=1`,
    );
  });

  it("leaves values that are not absolute URLs alone", () => {
    expect(rebaseUrl("/composer/p2/%package%.json", base)).toBe("/composer/p2/%package%.json");
    expect(rebaseUrl("", base)).toBe("");
  });
});
