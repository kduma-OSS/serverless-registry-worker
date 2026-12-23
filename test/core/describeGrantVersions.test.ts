import { describe, expect, it } from "vitest";
import { ADAPTERS } from "../../src/adapters/index";
import type { Eco } from "../../src/adapters/types";
import { describeGrantVersions, parseGrantVersions } from "../../src/core/grantVersions";

function describeText(eco: Eco, text: string, withScheme = true): string[] {
  const parsed = parseGrantVersions(text, ADAPTERS[eco]);
  if (!parsed.ok) throw new Error(`${eco} ${text}: ${parsed.error.reason}`);
  return describeGrantVersions(parsed.value, withScheme ? ADAPTERS[eco] : undefined);
}

describe("describeGrantVersions", () => {
  it.each<[Eco, string, string[]]>([
    ["npm", "*", ["every version, prereleases included, except dev builds"]],
    ["npm", "", ["every version, prereleases included, except dev builds"]],
    ["npm", "=3.0.0-beta.2", ["exactly 3.0.0-beta.2"]],
    ["npm", "=1.2.3", ["exactly 1.2.3"]],
    ["npm", "1.2.*", ["1.2.x releases, without prereleases"]],
    ["npm", "1.*", ["1.x releases, without prereleases"]],
    ["npm", "1.* @pre", ["1.x releases and their prereleases"]],
    ["composer", "1.2.* @pre", ["1.2.x releases and their prereleases"]],
    [
      "npm",
      ">=1.2.0 <2.0.0",
      ["releases from 1.2.0 up to, not including, 2.0.0, without prereleases"],
    ],
    [
      "npm",
      ">=1.2.0 <=2.0.0",
      ["releases from 1.2.0 up to and including 2.0.0, without prereleases"],
    ],
    [
      "npm",
      ">1.0.0 <=2.0.0",
      ["releases above 1.0.0 up to and including 2.0.0, without prereleases"],
    ],
    ["npm", ">=1.2.0", ["releases from 1.2.0 on, without prereleases"]],
    ["npm", ">1.2.0", ["releases above 1.2.0, without prereleases"]],
    ["npm", "<2.0.0", ["releases up to, not including, 2.0.0, without prereleases"]],
    ["npm", "<=2.0.0", ["releases up to and including 2.0.0, without prereleases"]],
    [
      "npm",
      "<2.0.0 >=1.2.0",
      ["releases from 1.2.0 up to, not including, 2.0.0, without prereleases"],
    ],
    [
      "npm",
      ">=1.2.0 <2.0.0 @pre",
      ["releases from 1.2.0 up to, not including, 2.0.0, and their prereleases"],
    ],
    ["npm", ">=1.2.0 @pre", ["releases from 1.2.0 on, and their prereleases"]],
    ["npm", "1.2.0-*", ["every prerelease of 1.2.0, not 1.2.0 itself"]],
    ["npm", "2.0.0-rc.*", ["prereleases of 2.0.0 on the rc channel"]],
    [
      "npm",
      ">=2.0.0-rc.2 <3.0.0",
      ["versions from 2.0.0-rc.2 up to, not including, 3.0.0; prereleases only of 2.0.0"],
    ],
    [
      "npm",
      ">=1.0.0 <=2.0.0-rc.1",
      ["versions from 1.0.0 up to and including 2.0.0-rc.1; prereleases only of 2.0.0"],
    ],
    [
      "npm",
      ">=1.0.0-beta.1 <=2.0.0-rc.1",
      [
        "versions from 1.0.0-beta.1 up to and including 2.0.0-rc.1; prereleases only of 1.0.0 and 2.0.0",
      ],
    ],
    [
      "npm",
      "1.* || 2.0.0-beta.*",
      ["1.x releases, without prereleases", "prereleases of 2.0.0 on the beta channel"],
    ],
    [
      "composer",
      "1.2.* || 1.5.* @pre",
      ["1.2.x releases, without prereleases", "1.5.x releases and their prereleases"],
    ],
    [
      "nuget",
      "1.2.0-* || =1.2.0",
      ["every prerelease of 1.2.0, not 1.2.0 itself", "exactly 1.2.0"],
    ],
  ])("%s %j", (eco, text, sentences) => {
    expect(describeText(eco, text)).toEqual(sentences);
  });

  it("gives one sentence per clause, in order", () => {
    expect(describeText("npm", "=1.0.0 || 1.* || 2.* @pre || 3.0.0-*")).toHaveLength(4);
  });

  it("describes a prerelease bound without a scheme less specifically", () => {
    expect(describeText("npm", ">=2.0.0-rc.2 <3.0.0", false)).toEqual([
      "versions from 2.0.0-rc.2 up to, not including, 3.0.0; prereleases only of the bounds' own releases",
    ]);
    expect(describeText("npm", "1.* @pre", false)).toEqual(["1.x releases and their prereleases"]);
  });

  it("reads the target of a prerelease bound in the ecosystem's own terms", () => {
    expect(describeText("maven", ">=2.0.0-rc2 <3.0.0")[0]).toContain("prereleases only of 2.0.0");
    expect(describeText("nuget", ">=2.0.0-rc.2 <3.0.0")[0]).toContain("prereleases only of 2.0.0");
  });

  it("names the channel the ecosystem matches, with the spelling written", () => {
    expect(describeText("maven", "2.0.0-CR.*")).toEqual([
      "prereleases of 2.0.0 on the rc channel (CR)",
    ]);
    expect(describeText("nuget", "1.2.0-Beta.*")).toEqual([
      "prereleases of 1.2.0 on the beta channel (Beta)",
    ]);
    // Already normal, or no scheme to ask: as written.
    expect(describeText("maven", "2.0.0-rc.*")).toEqual(["prereleases of 2.0.0 on the rc channel"]);
    expect(describeText("maven", "2.0.0-CR.*", false)).toEqual([
      "prereleases of 2.0.0 on the CR channel",
    ]);
  });
});
