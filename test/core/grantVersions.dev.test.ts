import { describe, expect, it } from "vitest";
import { ADAPTERS } from "../../src/adapters/index";
import type { Eco } from "../../src/adapters/types";
import { DependencyGraph, closureOf } from "../../src/core/closure";
import { grantShorthand, grantSummary } from "../../src/core/grantIssues";
import { translateLegacyGrant } from "../../src/core/grantMigration";
import {
  describeGrantVersions,
  describeGrantVersionsError,
  formatGrantVersions,
  hasDevClause,
  isAllVersions,
  matchesGrantVersions,
  parseGrantVersions,
  type GrantVersions,
  type GrantVersionsError,
} from "../../src/core/grantVersions";
import {
  compileGrants,
  coversAllVersions,
  isAllowed,
  isDependencyOnly,
  parseGrantShorthand,
  validateGrant,
  type Grant,
} from "../../src/core/grants";
import { mayModify } from "../../src/core/modify";
import {
  dependencyProposals,
  publicIdentity,
  translateConstraint,
  type PublicDependency,
} from "../../src/core/public";
import type { DepsGraph } from "../../src/core/storage";
import { identityOf, roleGrants } from "../records";

const ECOS = Object.keys(ADAPTERS) as Eco[];

const RELEASE = "1.4.3";
const PRERELEASE = "1.4.3-alpha.1";
const DEV_MAIN = "1.4.3-alpha.0.main.20261223101502.g3f2a1bc";
const DEV_PR = "1.4.3-alpha.0.pr-7.20261223101502.g9c0ffee";
/** Dev-like, but no dev build: the commit part is missing. */
const NEAR_MISS = "1.4.3-alpha.0.main.20261223101502";

function parse(eco: Eco, text: string): GrantVersions {
  const result = parseGrantVersions(text, ADAPTERS[eco]);
  if (!result.ok) {
    throw new Error(`${eco} ${JSON.stringify(text)}: ${describeGrantVersionsError(result.error)}`);
  }
  return result.value;
}

function parseError(eco: Eco, text: string): GrantVersionsError {
  const result = parseGrantVersions(text, ADAPTERS[eco]);
  if (result.ok) throw new Error(`${eco} ${JSON.stringify(text)} unexpectedly parsed`);
  return result.error;
}

function matches(eco: Eco, expression: string, version: string): boolean {
  return matchesGrantVersions(parse(eco, expression), version, ADAPTERS[eco]);
}

describe("the dev build clause: syntax", () => {
  it("parses `dev:<pattern>` in every ecosystem", () => {
    for (const eco of ECOS) {
      expect(parse(eco, "dev:main")).toEqual({
        kind: "anyOf",
        clauses: [{ kind: "dev", pattern: "main" }],
      });
      expect(parse(eco, " dev:pr-* ")).toEqual({
        kind: "anyOf",
        clauses: [{ kind: "dev", pattern: "pr-*" }],
      });
      expect(parse(eco, "dev:*")).toEqual({
        kind: "anyOf",
        clauses: [{ kind: "dev", pattern: "*" }],
      });
    }
  });

  it("combines with other clauses through `||` and keeps its text", () => {
    const value = parse("npm", "1.*||dev:main || dev:pr-*");
    expect(value.kind === "anyOf" && value.clauses.map((c) => c.kind)).toEqual([
      "interval",
      "dev",
      "dev",
    ]);
    expect(formatGrantVersions(value)).toBe("1.* || dev:main || dev:pr-*");
    expect(formatGrantVersions(parse("npm", formatGrantVersions(value)))).toBe(
      "1.* || dev:main || dev:pr-*",
    );
    expect(hasDevClause(value)).toBe(true);
    expect(hasDevClause(parse("npm", "1.*"))).toBe(false);
    expect(hasDevClause(parse("npm", "*"))).toBe(false);
  });

  it("does not judge whether a pattern with `*` can match a dev channel", () => {
    for (const text of ["dev:9*", "dev:-*", "dev:*-", "dev:lates*", "dev:*true", "dev:**"]) {
      expect(formatGrantVersions(parse("npm", text))).toBe(text);
    }
  });

  it("is not `*`: `dev:*` does not cover every version", () => {
    expect(isAllVersions(parse("npm", "dev:*"))).toBe(false);
    expect(parseError("npm", "* || dev:main").reason).toBe("`*` must stand alone");
  });

  it("describes the clause", () => {
    expect(describeGrantVersions(parse("npm", "dev:main || dev:* || dev:pr-*"))).toEqual([
      "dev builds of channel `main`",
      "dev builds of every channel",
      "dev builds of channels matching `pr-*`",
    ]);
    expect(describeGrantVersions(parse("npm", "*"))).toEqual([
      "every version, prereleases included, except dev builds",
    ]);
    expect(grantSummary({ eco: "maven", package: "com.acme:sdk", versions: "dev:main" })).toEqual([
      "dev builds of channel `main`",
    ]);
  });

  it.each([
    ["dev:", "a dev build clause needs a dev channel or a pattern after `dev:`", "dev:main"],
    ["dev", "a dev build clause needs a dev channel or a pattern after `dev:`", "dev:main"],
    ["dev:Main", "a dev build clause is written in lower case", "dev:main"],
    ["DEV:pr-*", "a dev build clause is written in lower case", "dev:pr-*"],
    ["dev:main @pre", "`@pre` cannot follow a dev build clause", "dev:main"],
    ["dev:main 1.*", "a dev build clause cannot be combined with other terms", "1.* || dev:main"],
    ["1.* dev:main", "a dev build clause cannot be combined with other terms", "1.* || dev:main"],
    [
      ">=1.0.0 dev:main",
      "a dev build clause cannot be combined with other terms",
      "1.* || dev:main",
    ],
    [
      "dev:main dev:next",
      "a dev build clause cannot be combined with other terms",
      "1.* || dev:main",
    ],
    ["dev:latest", "`latest` is a reserved name, not a dev channel", "dev:main"],
    ["dev:dev", "`dev` is a reserved name, not a dev channel", "dev:main"],
    ["dev:true", "`true` is a reserved name, not a dev channel", "dev:main"],
    ["dev:dependency", "`dependency` is a reserved name, not a dev channel", "dev:main"],
    ["dev:9x", "`9x` is not a dev channel: a dev channel starts with a letter", "dev:main"],
    ["dev:-x", "`-x` is not a dev channel: a dev channel starts with a letter", "dev:main"],
    ["dev:x-", "`x-` is not a dev channel: a dev channel cannot end with `-`", "dev:main"],
    [
      "dev:Latest",
      "`Latest` is not a dev channel pattern (lower-case letters, digits, `-` and `*`, at most 40 characters)",
      "dev:main",
    ],
  ])("rejects %j", (text, reason, example) => {
    for (const eco of ECOS) {
      expect(parseError(eco, text)).toMatchObject({ clause: 1, reason, example });
    }
  });

  it.each(["dev:feature/x", "dev:a.b", "dev:a_b", "dev:main:x", `dev:${"a".repeat(41)}`])(
    "rejects the pattern of %j",
    (text) => {
      const error = parseError("npm", text);
      expect(error.reason).toContain("is not a dev channel pattern");
      expect(error.example).toBe("dev:main");
    },
  );

  it("names the clause of a longer expression", () => {
    expect(parseError("npm", "1.* || dev:a.b")).toMatchObject({ clause: 2, clauseText: "dev:a.b" });
    expect(describeGrantVersionsError(parseError("npm", "1.* || dev:main @pre"))).toBe(
      "Grant `versions` is invalid: clause 2 `dev:main @pre`: `@pre` cannot follow a dev build clause. Example: `dev:main`.",
    );
  });
});

describe("the dev build clause: matching", () => {
  // Expression -> whether it matches [release, ordinary prerelease, dev build of main, of pr-7].
  const MATRIX: [string, [boolean, boolean, boolean, boolean]][] = [
    ["*", [true, true, false, false]],
    ["1.*", [true, false, false, false]],
    ["1.* @pre", [true, true, false, false]],
    ["1.4.3-*", [false, true, false, false]],
    ["1.4.3-alpha.*", [false, true, false, false]],
    [">=1.4.0 <2.0.0 @pre", [true, true, false, false]],
    [`=${DEV_MAIN}`, [false, false, false, false]],
    [`=${DEV_PR}`, [false, false, false, false]],
    [`>=${DEV_MAIN} <2.0.0`, [true, true, false, false]],
    ["dev:*", [false, false, true, true]],
    ["dev:main", [false, false, true, false]],
    ["dev:pr-*", [false, false, false, true]],
    ["1.* || dev:main", [true, false, true, false]],
  ];

  describe.each(["npm", "nuget", "maven", "cargo", "generic", "swift"] as Eco[])("%s", (eco) => {
    // Maven finds no target version in such a prerelease, so it refuses it as a bound.
    const rows = MATRIX.filter(
      ([expression]) => eco !== "maven" || !expression.startsWith(">=1.4.3-"),
    );
    it.each(rows)("%s", (expression, expected) => {
      const got = [RELEASE, PRERELEASE, DEV_MAIN, DEV_PR].map((v) => matches(eco, expression, v));
      expect(got).toEqual(expected);
    });

    it("leaves a version that only resembles a dev build to the ordinary clauses", () => {
      expect(matches(eco, "*", NEAR_MISS)).toBe(true);
      // Maven finds no target version in it, so there only `*` and `=` match it.
      expect(matches(eco, "1.4.3-*", NEAR_MISS)).toBe(eco !== "maven");
      expect(matches(eco, `=${NEAR_MISS}`, NEAR_MISS)).toBe(true);
      expect(matches(eco, "dev:*", NEAR_MISS)).toBe(false);
    });
  });

  it("matches the dev channel as a whole, with `*` for any run of characters", () => {
    const of = (channel: string) => `0.0.0-alpha.0.${channel}.1.g0000000`;
    expect(matches("npm", "dev:main", of("main"))).toBe(true);
    expect(matches("npm", "dev:main", of("main2"))).toBe(false);
    expect(matches("npm", "dev:main", of("my-main"))).toBe(false);
    expect(matches("npm", "dev:pr-*", of("pr-123"))).toBe(true);
    expect(matches("npm", "dev:pr-*", of("b-pr-1-0a1b2c3d"))).toBe(false);
    expect(matches("npm", "dev:*-fix", of("b-hot-fix"))).toBe(true);
    expect(matches("npm", "dev:b-*-*", of("b-x-0a1b2c3d"))).toBe(true);
  });

  it("decides by the version text where the ecosystem's validator refuses the version", () => {
    expect(ADAPTERS.composer.validateVersion(DEV_MAIN)).toBe(false);
    expect(matches("composer", "*", DEV_MAIN)).toBe(false);
    expect(matches("composer", "1.* @pre", DEV_MAIN)).toBe(false);
    expect(matches("composer", "dev:*", DEV_MAIN)).toBe(true);
    expect(matches("composer", "dev:main", DEV_MAIN)).toBe(true);
    expect(matches("composer", "dev:pr-*", DEV_MAIN)).toBe(false);
    expect(matches("composer", "1.* || dev:main", DEV_MAIN)).toBe(true);
  });

  it("classifies the stored form, so another spelling of a NuGet dev build is one too", () => {
    const spellings = [
      "1.4.3-ALPHA.0.Main.20261223101502.G3F2A1BC",
      "1.4.3.0-alpha.0.main.20261223101502.g3f2a1bc",
      "01.4.03-alpha.0.main.20261223101502.g3f2a1bc",
      `${DEV_MAIN}+build.5`,
    ];
    for (const version of spellings) {
      expect(ADAPTERS.nuget.storedVersion?.(version), version).toBe(DEV_MAIN);
      expect(matches("nuget", "*", version), version).toBe(false);
      expect(matches("nuget", "1.* @pre", version), version).toBe(false);
      expect(matches("nuget", "1.4.3-*", version), version).toBe(false);
      expect(matches("nuget", "dev:main", version), version).toBe(true);
      expect(matches("nuget", "dev:pr-*", version), version).toBe(false);
    }
  });

  it("never throws for a version that is no version at all", () => {
    for (const eco of ECOS) {
      for (const version of ["", "dev:main", "not a version", "1.4.3-alpha.0.main.x.g3f2a1bc"]) {
        expect(matches(eco, "dev:*", version)).toBe(false);
      }
    }
  });
});

describe("grants and dev builds", () => {
  const grant = (versions: string, extra: Partial<Grant> = {}): Grant => ({
    eco: "npm",
    package: "@acme/sdk",
    versions,
    ...extra,
  });
  const npm = ADAPTERS.npm;

  it("opens a dev build only through a `dev:` grant", () => {
    expect(isAllowed([grant("*")], "npm", "@acme/sdk", DEV_MAIN, npm)).toBe(false);
    expect(isAllowed([grant("*")], "npm", "@acme/sdk", PRERELEASE, npm)).toBe(true);
    expect(isAllowed([grant("dev:main")], "npm", "@acme/sdk", DEV_MAIN, npm)).toBe(true);
    expect(isAllowed([grant("dev:main")], "npm", "@acme/sdk", DEV_PR, npm)).toBe(false);
    expect(isAllowed([grant("dev:main")], "npm", "@acme/sdk", RELEASE, npm)).toBe(false);
    expect(isAllowed([grant("*"), grant("dev:pr-*")], "npm", "@acme/sdk", DEV_PR, npm)).toBe(true);
    expect(isAllowed([grant("dev:*")], "npm", "@acme/other", DEV_MAIN, npm)).toBe(false);
  });

  it("keeps `coversAll` for exactly `*`", () => {
    expect(coversAllVersions([grant("*")], "npm", "@acme/sdk", npm)).toBe(true);
    expect(coversAllVersions([grant("dev:*")], "npm", "@acme/sdk", npm)).toBe(false);
    expect(coversAllVersions([grant(">=0.0.0 @pre || dev:*")], "npm", "@acme/sdk", npm)).toBe(
      false,
    );
    const compiled = compileGrants([grant("dev:main")], npm);
    expect(compiled.packageGranted("@acme/sdk")).toBe(true);
    expect(compiled.coversAll("@acme/sdk")).toBe(false);
  });

  it("counts only the grants that cover a version for `dependencyOnly`", () => {
    const grants = [grant("*", { dependency: true }), grant("dev:main")];
    expect(isDependencyOnly(grants, "npm", "@acme/sdk", [RELEASE], npm)).toBe(true);
    expect(isDependencyOnly(grants, "npm", "@acme/sdk", [DEV_MAIN], npm)).toBe(false);
    expect(isDependencyOnly([grants[0] as Grant], "npm", "@acme/sdk", [DEV_MAIN], npm)).toBe(false);
  });

  it.each(["publish", "yank", "delete"] as const)("applies the same rule to %s", (role) => {
    const env = { ECOSYSTEMS: "npm" };
    const op = role === "publish" ? null : role;
    const may = (versions: string, version?: string): boolean => {
      if (op === null) {
        const identity = identityOf("ci", "publish", [grant(versions)]);
        return isAllowed(identity.grants.publish, "npm", "@acme/sdk", version ?? "", npm);
      }
      return mayModify(env, [role], roleGrants(role, [grant(versions)]), {
        op,
        eco: "npm",
        package: "@acme/sdk",
        ...(version === undefined ? {} : { version }),
      });
    };
    expect(may("*", RELEASE)).toBe(true);
    expect(may("*", DEV_MAIN)).toBe(false);
    expect(may("dev:main", DEV_MAIN)).toBe(true);
    expect(may("dev:main", DEV_PR)).toBe(false);
    expect(may("dev:*", RELEASE)).toBe(false);
    expect(may(`=${DEV_MAIN}`, DEV_MAIN)).toBe(false);
  });

  it("deletes a whole package with exactly `*`, as before", () => {
    const env = { ECOSYSTEMS: "npm" };
    const whole = (versions: string) =>
      mayModify(env, ["delete"], roleGrants("delete", [grant(versions)]), {
        op: "delete",
        eco: "npm",
        package: "@acme/sdk",
      });
    expect(whole("*")).toBe(true);
    expect(whole("dev:*")).toBe(false);
    expect(
      mayModify(env, ["admin"], roleGrants("admin"), {
        op: "delete",
        eco: "npm",
        package: "@acme/sdk",
        version: DEV_MAIN,
      }),
    ).toBe(true);
  });

  it("checks another spelling of a NuGet dev build as the dev build it is stored as", () => {
    const env = { ECOSYSTEMS: "nuget" };
    const may = (versions: string) =>
      mayModify(
        env,
        ["delete"],
        roleGrants("delete", [{ eco: "nuget", package: "acme.sdk", versions }]),
        {
          op: "delete",
          eco: "nuget",
          package: "acme.sdk",
          version: "1.4.3-ALPHA.0.main.20261223101502.g3f2a1bc",
        },
      );
    expect(may("*")).toBe(false);
    expect(may("dev:main")).toBe(true);
  });

  it("validates and stores the clause canonically", () => {
    expect(
      validateGrant({ eco: "npm", package: "@acme/sdk", versions: " 1.*||dev:main " }),
    ).toEqual({ eco: "npm", package: "@acme/sdk", versions: "1.* || dev:main", transitive: true });
    expect(() => validateGrant({ eco: "npm", package: "@acme/sdk", versions: "dev:" })).toThrow(
      "clause 1 `dev:`: a dev build clause needs a dev channel or a pattern after `dev:`. Example: `dev:main`.",
    );
  });
});

describe("the shorthand with a dev build clause", () => {
  it.each([
    ["npm:@acme/sdk:dev:main", "@acme/sdk", "dev:main", true, false],
    ["npm:@acme/sdk:1.* || dev:main:false", "@acme/sdk", "1.* || dev:main", false, false],
    ["maven:com.acme:sdk:1.* || dev:pr-*:false", "com.acme:sdk", "1.* || dev:pr-*", false, false],
    ["maven:com.acme:sdk:dev:main", "com.acme:sdk", "dev:main", true, false],
    ["maven:com.acme:*:dev:*", "com.acme:*", "dev:*", true, false],
    ["maven:com.acme.*:*:dev:main", "com.acme.*:*", "dev:main", true, false],
    ["maven:*:dev:main", "*", "dev:main", true, false],
    ["cargo:acme-core:dev:*:false:dependency", "acme-core", "dev:*", false, true],
  ])("%s round-trips", (text, pkg, versions, transitive, dependency) => {
    const parsed = parseGrantShorthand(text);
    expect(parsed).toEqual({
      eco: text.slice(0, text.indexOf(":")),
      package: pkg,
      versions,
      transitive,
      ...(dependency ? { dependency: true } : {}),
    });
    expect(parseGrantShorthand(grantShorthand(parsed))).toEqual(parsed);
  });

  it("refuses a dev channel named like a flag, with or without a flag after it", () => {
    // `:true` is read as the flag, which leaves the versions `dev`.
    expect(() => parseGrantShorthand("npm:pkg:dev:true")).toThrow(
      "Grant `versions` is invalid: clause 1 `dev`: a dev build clause needs a dev channel or a pattern after `dev:`. Example: `dev:main`.",
    );
    expect(() => parseGrantShorthand("npm:pkg:1.* || dev:false")).toThrow("clause 2 `dev`");
    expect(() => parseGrantShorthand("npm:pkg:dev:dependency")).toThrow("clause 1 `dev`");
    for (const name of ["true", "false", "dependency"]) {
      expect(() => parseGrantShorthand(`npm:pkg:dev:${name}:true`)).toThrow(
        `clause 1 \`dev:${name}\`: \`${name}\` is a reserved name, not a dev channel. Example: \`dev:main\`.`,
      );
    }
    expect(grantShorthand({ eco: "npm", package: "@acme/sdk", versions: "dev:main" })).toBe(
      "npm:@acme/sdk:dev:main",
    );
  });

  it("has no valid versions that end like a flag of the shorthand", () => {
    const FLAGS = ["true", "false", "dependency"];
    for (const eco of ECOS) {
      for (const flag of FLAGS) {
        const texts = [
          `dev:${flag}`,
          `1.* || dev:${flag}`,
          `=1.0.0:${flag}`,
          `=1.0.0-rc:${flag}`,
          `>=1.0.0:${flag}`,
          `1.0.0-${flag}:${flag}`,
          flag,
        ];
        for (const text of texts) {
          expect(parseGrantVersions(text, ADAPTERS[eco]).ok, `${eco} ${text}`).toBe(false);
        }
        // A glob may end in the word, but then not in `:<flag>`.
        expect(formatGrantVersions(parse(eco, `dev:*${flag}`))).toBe(`dev:*${flag}`);
        expect(formatGrantVersions(parse(eco, `dev:x-${flag}`))).toBe(`dev:x-${flag}`);
      }
    }
  });
});

describe("the transitive closure and dev builds", () => {
  const nuget = ADAPTERS.nuget;
  const maven = ADAPTERS.maven;

  function reader(eco: Eco, pkg: string, versions: string) {
    return identityOf("reader", "read", [{ eco, package: pkg, versions }]);
  }

  function plain(graph: DependencyGraph, identity: ReturnType<typeof reader>) {
    return Object.fromEntries(
      [...closureOf(graph, identity)].map(([name, versions]) => [name, [...versions].sort()]),
    );
  }

  it("never opens a NuGet dev build as a dependency, by an interval or by an exact pin", () => {
    expect(nuget.satisfies(DEV_MAIN, "[1.0.0-0, 2.0.0)")).toBe(true);
    expect(nuget.satisfies(DEV_MAIN, `[${DEV_MAIN}]`)).toBe(true);
    const deps: DepsGraph = {
      app: {
        "1.0.0": { core: "[1.0.0-0, 2.0.0)" },
        "1.1.0": { core: `[${DEV_MAIN}]` },
      },
      core: { "1.0.0": {}, "1.4.3-alpha.1": {}, [DEV_MAIN]: { base: "[1.0.0, )" }, [DEV_PR]: {} },
      base: { "1.0.0": {} },
    };
    const graph = new DependencyGraph(nuget, deps);
    // `base` is only reachable through the dev build, so it stays closed as well.
    expect(plain(graph, reader("nuget", "app", "*"))).toEqual({
      core: ["1.0.0", "1.4.3-alpha.1"],
    });
  });

  it("never opens a Maven dev build as a dependency, by a range or by an exact pin", () => {
    expect(maven.satisfies(DEV_MAIN, "[1.0,2.0)")).toBe(true);
    expect(maven.satisfies(DEV_MAIN, `[${DEV_MAIN}]`)).toBe(true);
    const deps: DepsGraph = {
      "com.acme:app": {
        "1.0.0": { "com.acme:core": "[1.0,2.0)" },
        "1.1.0": { "com.acme:core": `[${DEV_MAIN}]` },
      },
      "com.acme:core": { "1.0.0": {}, [DEV_MAIN]: {}, [DEV_PR]: {} },
    };
    const graph = new DependencyGraph(maven, deps);
    expect(plain(graph, reader("maven", "com.acme:app", "*"))).toEqual({
      "com.acme:core": ["1.0.0"],
    });
  });

  it("follows the ordinary dependencies of an explicitly granted dev build", () => {
    const deps: DepsGraph = {
      app: {
        "1.0.0": { core: "[9.0.0, )" },
        [DEV_MAIN]: { core: "[1.0.0, 2.0.0)", tools: `[${DEV_MAIN}]` },
      },
      core: { "1.0.0": { base: "[1.0.0, )" }, "9.0.0": {}, [DEV_MAIN]: {} },
      base: { "1.0.0": {} },
      tools: { [DEV_MAIN]: {} },
    };
    const graph = new DependencyGraph(nuget, deps);
    // The dev build of `app` is a source; neither the dev build of `core` nor that of `tools`
    // is opened by it, and `*` would have started from 1.0.0 instead.
    expect(plain(graph, reader("nuget", "app", "dev:main"))).toEqual({
      core: ["1.0.0"],
      base: ["1.0.0"],
    });
    expect(plain(graph, reader("nuget", "app", "*"))).toEqual({ core: ["9.0.0"] });
  });
});

describe("public access and dev builds (kernel)", () => {
  const nuget = ADAPTERS.nuget;

  it("opens a dev build to anonymous clients only through `dev:`", () => {
    const open = (versions: string) =>
      compileGrants(
        publicIdentity([{ eco: "nuget", package: "acme.sdk", versions }]).grants.read,
        nuget,
      );
    expect(open("*").allows("acme.sdk", DEV_MAIN)).toBe(false);
    expect(open("*").allows("acme.sdk", RELEASE)).toBe(true);
    expect(open("dev:main").allows("acme.sdk", DEV_MAIN)).toBe(true);
    expect(open("dev:main").allows("acme.sdk", DEV_PR)).toBe(false);
  });

  it("never proposes a dev build clause for a dependency", () => {
    const dep: PublicDependency = {
      eco: "nuget",
      name: "core",
      constraints: ["[1.0.0, 2.0.0)"],
      versions: ["1.0.0"],
      missing: ["1.0.0", DEV_MAIN],
      requiredBy: ["app"],
    };
    const { proposals, uncovered } = dependencyProposals(dep, []);
    expect(proposals.map((p) => p.versions).some((v) => v.includes("dev:"))).toBe(false);
    // Even if a dev build were listed as missing, no proposal would claim to cover it.
    expect(proposals.flatMap((p) => p.covers)).toEqual(["1.0.0"]);
    expect(uncovered).toEqual([DEV_MAIN]);
    for (const eco of ECOS) {
      const translation = translateConstraint(eco, "dev:main");
      expect("versions" in translation ? translation.versions : "").not.toContain("dev:");
    }
  });

  it("never translates a 0.5.0 grant into a dev build clause", () => {
    for (const eco of ECOS) {
      for (const versions of ["dev:main", "dev:*", "1.* || dev:main", "dev-main"]) {
        const result = translateLegacyGrant({ eco, package: "p", versions }, ADAPTERS[eco]);
        expect(result.grant?.versions ?? "", `${eco} ${versions}`).not.toContain("dev:");
      }
      expect(
        translateLegacyGrant({ eco, package: "p", versions: "*" }, ADAPTERS[eco]),
      ).toMatchObject({ status: "equivalent", grant: { versions: "*" } });
    }
  });
});
