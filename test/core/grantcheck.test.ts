import { describe, expect, it } from "vitest";
import { cargoAdapter } from "../../src/adapters/cargo/index";
import { composerAdapter } from "../../src/adapters/composer/index";
import { npmAdapter } from "../../src/adapters/npm/index";
import { nugetAdapter } from "../../src/adapters/nuget/index";
import type { Adapter, Eco } from "../../src/adapters/types";
import type { GrantRole } from "../../src/core/auth";
import { DependencyGraph } from "../../src/core/closure";
import {
  YANK_CHECK_BUDGET,
  checkGrants,
  parseGrantCheckBody,
  type GrantCheck,
  type GrantCheckInput,
} from "../../src/core/grantcheck";
import { ValidationError } from "../../src/core/errors";
import type { Grant } from "../../src/core/grants";
import type { DepsGraph } from "../../src/core/storage";

function graphOf(adapter: Adapter, graph: DepsGraph): [Eco, DependencyGraph] {
  return [adapter.eco, new DependencyGraph(adapter, graph)];
}

/**
 * A composer registry: `acme/app` 1.0.0 → `acme/lib` ^1.0, `acme/util` ^2.0 (only 1.x stored),
 * `other/ext` (not in the registry); `acme/app` 2.0.0 → `acme/lib` ^1.1; `acme/lib` 1.0.0 →
 * `acme/core` ^1.0; `other/x` → `acme/core` ^1.0.
 */
const COMPOSER: DepsGraph = {
  "acme/app": {
    "1.0.0": { "acme/lib": "^1.0", "acme/util": "^2.0", "other/ext": "^1.0" },
    "2.0.0": { "acme/lib": "^1.1" },
  },
  "acme/lib": { "1.0.0": { "acme/core": "^1.0" }, "1.1.0": {}, "1.2.0": {} },
  "acme/core": { "1.0.0": {} },
  "acme/util": { "1.0.0": {}, "1.5.0": {} },
  "other/x": { "1.0.0": { "ACME/Core": "^1.0" } },
};

function composer(graph: DepsGraph = COMPOSER): Map<Eco, DependencyGraph> {
  return new Map([graphOf(composerAdapter, graph)]);
}

function grant(
  pkg: string,
  versions = "*",
  options: Partial<Pick<Grant, "eco" | "transitive" | "dependency">> = {},
): Grant {
  return { eco: "composer", package: pkg, versions, transitive: true, ...options };
}

/** Records every `isYanked` call and answers from a set of `<name>@<version>`. */
function yanked(versions: string[] = []) {
  const calls: string[] = [];
  const isYanked = async (_eco: Eco, name: string, version: string) => {
    calls.push(`${name}@${version}`);
    return versions.includes(`${name}@${version}`);
  };
  return { calls, isYanked };
}

function check(
  grants: Grant[],
  options: Partial<GrantCheckInput> & { role?: GrantRole } = {},
): Promise<GrantCheck> {
  return checkGrants({
    role: "read",
    grants,
    graphs: composer(),
    isYanked: yanked().isYanked,
    ...options,
  });
}

function codes(result: GrantCheck): string[] {
  return result.warnings.map((w) => `${w.code} ${w.package} ${w.constraint ?? ""}`.trim());
}

describe("checkGrants: what each grant matches", () => {
  it("counts the packages and stored versions each grant covers", async () => {
    const result = await check([
      grant("acme/lib"),
      grant("acme/*"),
      grant("*"),
      grant("acme/lib", ">=1.1.0 <2.0.0"),
    ]);
    expect(result.grants).toEqual([
      { packages: 1, versions: 3 },
      { packages: 4, versions: 8 },
      { packages: 5, versions: 9 },
      { packages: 1, versions: 2 },
    ]);
  });

  it("folds the case of npm, composer and nuget names but not of cargo ones", async () => {
    const graphs = new Map([
      graphOf(composerAdapter, COMPOSER),
      graphOf(npmAdapter, { "@acme/sdk": { "1.0.0": {} }, "@acme/cli": { "1.0.0": {} } }),
      graphOf(nugetAdapter, { "acme.core": { "1.0.0": {}, "2.0.0": {} } }),
      graphOf(cargoAdapter, { "acme-core": { "1.0.0": {} } }),
    ]);
    const result = await check(
      [
        grant("ACME/Lib"),
        grant("@Acme/*", "*", { eco: "npm" }),
        grant("Acme.Core", "1.*", { eco: "nuget" }),
        grant("Acme-core", "*", { eco: "cargo" }),
      ],
      { role: "publish", graphs },
    );
    expect(result.grants).toEqual([
      { packages: 1, versions: 3 },
      { packages: 2, versions: 2 },
      { packages: 1, versions: 1 },
      { packages: 0, versions: 0 },
    ]);
    expect(codes(result)).toEqual(["no_match Acme-core"]);
  });

  it("reports a grant of a disabled ecosystem instead of matching it", async () => {
    const result = await check([grant("@acme/*", "*", { eco: "npm" }), grant("acme/lib")]);
    expect(result.grants[0]).toEqual({ packages: 0, versions: 0 });
    expect(result.warnings).toEqual([
      {
        code: "ecosystem_disabled",
        grant: 0,
        eco: "npm",
        package: "@acme/*",
        message: "The npm ecosystem is not enabled; the grant takes effect once it is.",
      },
    ]);
  });

  it("warns about a grant that matches no package or no version", async () => {
    const result = await check([grant("acme/nope"), grant("acme/lib", "9.*"), grant("acme/core")]);
    expect(result.warnings).toEqual([
      {
        code: "no_match",
        grant: 1,
        eco: "composer",
        package: "acme/lib",
        constraint: "9.*",
        message: "The constraint 9.* matches no stored version of acme/lib.",
      },
      {
        code: "no_match",
        grant: 0,
        eco: "composer",
        package: "acme/nope",
        message: "No composer package matches acme/nope.",
      },
    ]);
  });
});

describe("checkGrants: effective read access", () => {
  it("splits explicit and transitive versions and names what leads to them", async () => {
    const result = await check([
      grant("acme/app"),
      grant("acme/lib", "=1.2.0", { transitive: false }),
      grant("other/x"),
    ]);
    expect(result.packages).toEqual([
      {
        eco: "composer",
        name: "acme/app",
        versions: 2,
        explicit: 2,
        transitive: 0,
        via: [],
        dependency: false,
      },
      {
        eco: "composer",
        name: "acme/core",
        versions: 1,
        explicit: 0,
        transitive: 1,
        via: ["acme/app", "other/x"],
        dependency: false,
      },
      {
        eco: "composer",
        name: "acme/lib",
        versions: 3,
        explicit: 1,
        transitive: 2,
        via: ["acme/app"],
        dependency: false,
      },
      {
        eco: "composer",
        name: "other/x",
        versions: 1,
        explicit: 1,
        transitive: 0,
        via: [],
        dependency: false,
      },
    ]);
  });

  it("names only the sources that lead to the transitive versions", async () => {
    // `other/z` leads only to `acme/lib` 1.0.0, which is granted explicitly.
    const graph: DepsGraph = { ...COMPOSER, "other/z": { "1.0.0": { "acme/lib": "1.0.0" } } };
    const result = await check(
      [
        grant("acme/app", "=2.0.0"),
        grant("acme/lib", "=1.0.0", { transitive: false }),
        grant("other/z"),
      ],
      { graphs: composer(graph) },
    );
    const byName = Object.fromEntries(result.packages.map((p) => [p.name, p]));
    expect(byName["acme/lib"]).toMatchObject({ explicit: 1, transitive: 2, via: ["acme/app"] });
    expect(byName["acme/core"]).toMatchObject({ explicit: 0, transitive: 1, via: ["other/z"] });
  });

  it("marks the packages that only dependency grants cover", async () => {
    const result = await check([
      grant("acme/app", "*", { transitive: false }),
      grant("acme/lib", "*", { transitive: false, dependency: true }),
      grant("acme/core", "*", { transitive: false, dependency: true }),
      grant("acme/core", "1.*", { transitive: false }),
    ]);
    expect(result.packages.map((p) => [p.name, p.dependency])).toEqual([
      ["acme/app", false],
      ["acme/core", false],
      ["acme/lib", true],
    ]);
  });

  it("counts the public grants as explicit grants", async () => {
    const result = await check([grant("acme/app", "=2.0.0", { transitive: false })], {
      publicGrants: [grant("acme/lib", ">=1.1.0 <2.0.0", { transitive: false }), grant("other/x")],
    });
    expect(result.grants).toEqual([{ packages: 1, versions: 1 }]);
    expect(result.packages.map((p) => [p.name, p.explicit, p.transitive, p.via])).toEqual([
      ["acme/app", 1, 0, []],
      ["acme/core", 0, 1, ["other/x"]],
      ["acme/lib", 2, 0, []],
      ["other/x", 1, 0, []],
    ]);
    // The public grant opens what `acme/app` 2.0.0 needs.
    expect(codes(result)).toEqual([]);
  });

  it("analyses no dependencies for other roles", async () => {
    const { calls, isYanked } = yanked();
    const result = await check([grant("acme/app"), grant("acme/nope")], {
      role: "publish",
      isYanked,
    });
    expect(result.packages).toEqual([]);
    expect(result.grants).toEqual([
      { packages: 1, versions: 2 },
      { packages: 0, versions: 0 },
    ]);
    expect(codes(result)).toEqual(["no_match acme/nope"]);
    expect(result.yankCheckIncomplete).toBe(false);
    expect(calls).toEqual([]);
  });
});

describe("checkGrants: warnings", () => {
  it("warns about direct dependencies a non-transitive grant leaves closed", async () => {
    const result = await check([grant("acme/app", "*", { transitive: false })]);
    const notTransitive = result.warnings.filter((w) => w.code === "not_transitive");
    expect(notTransitive).toEqual([
      {
        code: "not_transitive",
        grant: 0,
        eco: "composer",
        package: "acme/lib",
        constraint: "^1.0",
        requiredBy: ["acme/app"],
        message:
          "acme/app depends on acme/lib ^1.0, which no grant opens: this grant is not transitive.",
      },
      {
        code: "not_transitive",
        grant: 0,
        eco: "composer",
        package: "acme/lib",
        constraint: "^1.1",
        requiredBy: ["acme/app"],
        message:
          "acme/app depends on acme/lib ^1.1, which no grant opens: this grant is not transitive.",
      },
    ]);
  });

  it("does not warn about dependencies another grant already opens", async () => {
    // An explicit grant of the dependency.
    let result = await check([
      grant("acme/app", "*", { transitive: false }),
      grant("acme/lib", "=1.2.0", { transitive: false }),
    ]);
    expect(codes(result)).toEqual(["unsatisfiable acme/util ^2.0"]);

    // The closure of another transitive grant.
    const graph: DepsGraph = { ...COMPOSER, "other/y": { "1.0.0": { "acme/lib": "1.1.0" } } };
    result = await check([grant("acme/app", "=2.0.0", { transitive: false }), grant("other/y")], {
      graphs: composer(graph),
    });
    expect(codes(result)).toEqual([]);

    // A transitive grant has nothing to warn about.
    result = await check([grant("acme/app", "=2.0.0")]);
    expect(codes(result)).toEqual([]);
  });

  it("warns about a constraint no stored version satisfies", async () => {
    const graph: DepsGraph = {
      ...COMPOSER,
      "acme/tool": { "1.0.0": { "acme/util": "^2.0" } },
    };
    const result = await check([grant("acme/app", "=1.0.0"), grant("acme/tool")], {
      graphs: composer(graph),
    });
    expect(result.warnings).toEqual([
      {
        code: "unsatisfiable",
        eco: "composer",
        package: "acme/util",
        constraint: "^2.0",
        requiredBy: ["acme/app", "acme/tool"],
        message: "No stored version of acme/util satisfies ^2.0, required by acme/app, acme/tool.",
      },
    ]);
  });

  it("looks only at the versions the access reaches", async () => {
    // `acme/app` 2.0.0 does not depend on `acme/util`; 1.0.0 is not granted.
    const result = await check([grant("acme/app", "=2.0.0")]);
    expect(codes(result)).toEqual([]);
  });

  it("ignores constraints the adapter cannot evaluate and packages outside the registry", async () => {
    const { calls, isYanked } = yanked();
    const graphs = new Map([
      graphOf(npmAdapter, {
        "@acme/a": { "1.0.0": { "@acme/b": "file:../b", "left-pad": "^1.0.0" } },
        "@acme/b": { "1.0.0": {} },
      }),
    ]);
    const result = await check([grant("@acme/a", "*", { eco: "npm", transitive: false })], {
      graphs,
      isYanked,
    });
    expect(result.warnings).toEqual([]);
    expect(calls).toEqual([]);
    expect(result.packages.map((p) => p.name)).toEqual(["@acme/a"]);
  });

  it("warns when every satisfying version of a dependency is yanked", async () => {
    const { calls, isYanked } = yanked(["acme/lib@1.2.0", "acme/lib@1.1.0"]);
    const result = await check([grant("acme/app", "=2.0.0")], { isYanked });
    // Highest first, all of them.
    expect(calls).toEqual(["acme/lib@1.2.0", "acme/lib@1.1.0"]);
    expect(result.warnings).toEqual([
      {
        code: "all_yanked",
        eco: "composer",
        package: "acme/lib",
        constraint: "^1.1",
        requiredBy: ["acme/app"],
        message: "Every version of acme/lib that satisfies ^1.1 is yanked, required by acme/app.",
      },
    ]);
    expect(result.yankCheckIncomplete).toBe(false);
  });

  it("stops at the highest version that is not yanked", async () => {
    const { calls, isYanked } = yanked(["acme/lib@1.1.0"]);
    const result = await check([grant("acme/app", "=2.0.0")], { isYanked });
    expect(calls).toEqual(["acme/lib@1.2.0"]);
    expect(result.warnings).toEqual([]);
  });

  it("stops checking for yanked versions when the budget runs out", async () => {
    // Reached: `acme/lib` ^1.0 and ^1.1, `acme/core` ^1.0 (`acme/util` ^2.0 is unsatisfiable).
    let probe = yanked();
    let result = await check([grant("acme/app")], { isYanked: probe.isYanked, yankBudget: 1 });
    expect(probe.calls).toEqual(["acme/core@1.0.0"]);
    expect(result.yankCheckIncomplete).toBe(true);
    expect(codes(result)).toEqual(["unsatisfiable acme/util ^2.0"]);

    // One answer serves every constraint on the same version.
    probe = yanked();
    result = await check([grant("acme/app")], { isYanked: probe.isYanked });
    expect(probe.calls).toEqual(["acme/core@1.0.0", "acme/lib@1.2.0"]);
    expect(result.yankCheckIncomplete).toBe(false);
    expect(YANK_CHECK_BUDGET).toBe(20);
  });

  it("sorts the warnings by code, ecosystem, package and constraint", async () => {
    const graphs = new Map([
      graphOf(composerAdapter, COMPOSER),
      graphOf(cargoAdapter, { "acme-core": { "1.0.0": {} } }),
    ]);
    const result = await check(
      [
        grant("acme/app", "*", { transitive: false }),
        grant("zeta", "*", { eco: "cargo" }),
        grant("@acme/*", "*", { eco: "npm" }),
        grant("acme/nope"),
      ],
      { graphs, isYanked: yanked(["acme/lib@1.0.0", "acme/lib@1.1.0", "acme/lib@1.2.0"]).isYanked },
    );
    expect(codes(result)).toEqual([
      "ecosystem_disabled @acme/*",
      "no_match zeta",
      "no_match acme/nope",
      "not_transitive acme/lib ^1.0",
      "not_transitive acme/lib ^1.1",
      "unsatisfiable acme/util ^2.0",
      "all_yanked acme/lib ^1.0",
      "all_yanked acme/lib ^1.1",
    ]);
  });
});

describe("parseGrantCheckBody", () => {
  const lib = { eco: "composer", package: "acme/lib", versions: "1.*" };

  it("defaults the role to read and include_public to false", () => {
    expect(parseGrantCheckBody({ grants: [lib] })).toEqual({
      role: "read",
      grants: [{ ...lib, transitive: true }],
      includePublic: false,
    });
    expect(parseGrantCheckBody({ grants: [], role: "yank", include_public: true })).toEqual({
      role: "yank",
      grants: [],
      includePublic: true,
    });
  });

  it.each([
    [{}, "`grants` is required."],
    [{ grants: {} }, "`grants` must be an array."],
    [{ grants: [], role: "admin" }, "`role` must be one of read, publish, yank and delete."],
    [{ grants: [], role: null }, "`role` must be one of read, publish, yank and delete."],
    [{ grants: [], include_public: "true" }, "`include_public` must be a boolean."],
    [{ grants: [], dependencies: [] }, "Unknown field `dependencies`."],
  ])("rejects %j", (body, message) => {
    const parse = () => parseGrantCheckBody(body as Record<string, unknown>);
    expect(parse).toThrow(ValidationError);
    expect(parse).toThrow(message);
  });

  it("validates each grant like a credential's", () => {
    expect(() => parseGrantCheckBody({ grants: [{ ...lib, versions: "not a range" }] })).toThrow(
      ValidationError,
    );
  });
});
