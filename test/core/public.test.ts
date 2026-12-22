import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { ValidationError } from "../../src/core/errors";
import {
  addableProposals,
  constraintToGrantVersions,
  dependencyProposals,
  translateConstraint,
  addPublicGrant,
  markPublic,
  PUBLIC_ACCESS_KEY,
  PUBLIC_PROJECT,
  normalizePublicGrants,
  parsePublicAccessBody,
  publicDependencies,
  publicIdentity,
  readPublicGrants,
  validatePublicGrant,
  validatePublicGrants,
  writePublicGrants,
} from "../../src/core/public";
import { SLUG_RE } from "../../src/core/auth";

function refused(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as ValidationError).code).toBe("invalid_request");
    return (err as ValidationError).message;
  }
  throw new Error("expected a ValidationError");
}

describe("public grant validation", () => {
  it("defaults transitive to false, unlike a credential grant", () => {
    expect(validatePublicGrant({ eco: "npm", package: "@acme/sdk" })).toEqual({
      eco: "npm",
      package: "@acme/sdk",
      versions: "*",
      transitive: false,
    });
  });

  it("keeps an explicit transitive", () => {
    expect(
      validatePublicGrant({ eco: "cargo", package: "acme-*", versions: "1.*", transitive: true }),
    ).toEqual({ eco: "cargo", package: "acme-*", versions: "1.*", transitive: true });
  });

  it("rejects what credential grants reject", () => {
    refused(() => validatePublicGrant({ eco: "pip", package: "x" }));
    refused(() => validatePublicGrant({ eco: "npm", package: "a*b" }));
    refused(() => validatePublicGrant({ eco: "npm", package: "x", versions: "not a range" }));
    // Native syntax is no grant syntax any more.
    refused(() => validatePublicGrant({ eco: "npm", package: "x", versions: "^1.2" }));
    refused(() => validatePublicGrant({ eco: "npm", package: "x", transitive: "yes" }));
    refused(() => validatePublicGrant({ eco: "npm", package: "x", transitive: null }));
    refused(() => validatePublicGrant("npm:x"));
    expect(refused(() => validatePublicGrants({}))).toContain("array");
  });
});

describe("stored public grants", () => {
  it("reads a missing or unreadable value as no grants", async () => {
    await env.AUTH.delete(PUBLIC_ACCESS_KEY);
    expect(await readPublicGrants(env, { fresh: true })).toEqual([]);
    await env.AUTH.put(PUBLIC_ACCESS_KEY, "{not json");
    expect(await readPublicGrants(env, { fresh: true })).toEqual([]);
  });

  it("drops invalid entries and reads an absent transitive as false", () => {
    expect(
      normalizePublicGrants({
        grants: [
          { eco: "composer", package: "acme/sdk", versions: "*" },
          { eco: "nope", package: "x" },
          { eco: "npm", package: "@acme/*", versions: "*", transitive: true },
          { eco: "npm", package: "@acme/open", versions: "*", transitive: "true" },
        ],
      }),
    ).toEqual([
      { eco: "composer", package: "acme/sdk", versions: "*", transitive: false },
      { eco: "npm", package: "@acme/*", versions: "*", transitive: true },
    ]);
    expect(normalizePublicGrants(null)).toEqual([]);
    expect(normalizePublicGrants({ grants: "x" })).toEqual([]);
  });

  it("writes transitive explicitly and serves the write from the isolate cache", async () => {
    await writePublicGrants(env, [{ eco: "generic", package: "acme/tool", versions: "*" }]);
    const stored = await env.AUTH.get(PUBLIC_ACCESS_KEY, "json");
    expect(stored).toEqual({
      grants: [{ eco: "generic", package: "acme/tool", versions: "*", transitive: false }],
      grantSyntax: 2,
    });
    // A change made elsewhere shows only once the cached copy expires (or when read fresh).
    await env.AUTH.put(PUBLIC_ACCESS_KEY, JSON.stringify({ grants: [] }));
    expect(await readPublicGrants(env)).toHaveLength(1);
    expect(await readPublicGrants(env, { now: Date.now() + 61_000 })).toEqual([]);
  });
});

describe("the anonymous identity", () => {
  it("reads with the public grants under a project no credential can have", () => {
    const grants = [
      { eco: "npm" as const, package: "@acme/sdk", versions: "*", transitive: false },
    ];
    const identity = publicIdentity(grants);
    expect(identity.roles).toEqual(["read"]);
    expect(identity.grants.read).toEqual(grants);
    expect(identity.grants.publish).toEqual([]);
    expect(identity.project).toBe(PUBLIC_PROJECT);
    expect(SLUG_RE.test(PUBLIC_PROJECT)).toBe(false);
  });
});

describe("the PUT body", () => {
  it("requires grants, ignores dependencies and refuses other fields", () => {
    expect(
      parsePublicAccessBody({ grants: [{ eco: "npm", package: "x" }], dependencies: [{}] }),
    ).toEqual({
      grants: [{ eco: "npm", package: "x", versions: "*", transitive: false }],
      group_display: undefined,
    });
    expect(parsePublicAccessBody({ grants: [], group_display: "full" }).group_display).toBe("full");
    expect(refused(() => parsePublicAccessBody({}))).toContain("required");
    expect(refused(() => parsePublicAccessBody({ grants: [], extra: 1 }))).toContain("extra");
  });
});

describe("the dependencies of the public versions", () => {
  async function graph(eco: string, value: unknown): Promise<void> {
    await env.R2_BUCKET.put(`_meta/deps/${eco}.json`, JSON.stringify(value));
  }

  it("names packages as stored, follows cycles once and orders by ecosystem and name", async () => {
    await graph("nuget", {
      "acme.app": { "1.0.0": { "acme.core": "[1.0,2.0)" } },
      "acme.core": { "1.0.0": {}, "1.5.0": { "acme.app": "1.0.0" } },
    });
    await graph("cargo", {
      "acme-x": { "1.0.0": { "acme-y": "^9", "acme-z": "^1" } },
      "acme-y": { "1.0.0": {} },
      "acme-z": { "1.2.0": {} },
    });
    const grants = validatePublicGrants([
      { eco: "nuget", package: "Acme.App" },
      { eco: "cargo", package: "acme-x" },
    ]);
    expect(await publicDependencies(env, grants)).toEqual([
      // acme-y is left out: its constraint admits no stored version.
      {
        eco: "cargo",
        name: "acme-z",
        constraints: ["^1"],
        versions: ["1.2.0"],
        missing: ["1.2.0"],
        requiredBy: ["acme-x"],
      },
      // A public source reached back through a cycle is listed as public.
      {
        eco: "nuget",
        name: "acme.app",
        constraints: ["1.0.0"],
        versions: ["1.0.0"],
        missing: [],
        requiredBy: [],
      },
      {
        eco: "nuget",
        name: "acme.core",
        constraints: ["[1.0,2.0)"],
        versions: ["1.5.0", "1.0.0"],
        missing: ["1.5.0", "1.0.0"],
        requiredBy: ["acme.app"],
      },
    ]);
  });

  it("starts from the versions a public expression covers, prereleases only when it names them", async () => {
    await graph("npm", {
      "@acme/ui": {
        "1.0.0": { "@acme/core": "^1.0.0" },
        "1.1.0-beta.1": { "@acme/beta": "*" },
        "2.0.0": { "@acme/major": "*" },
      },
      "@acme/core": { "1.0.0": {}, "1.5.0": {} },
      "@acme/beta": { "3.0.0": {} },
      "@acme/major": { "4.0.0": {} },
    });
    const stable = await publicDependencies(
      env,
      validatePublicGrants([{ eco: "npm", package: "@acme/ui", versions: "1.*" }]),
    );
    expect(stable.map((d) => d.name)).toEqual(["@acme/core"]);
    const withPre = await publicDependencies(
      env,
      validatePublicGrants([{ eco: "npm", package: "@acme/ui", versions: "1.* @pre" }]),
    );
    expect(withPre.map((d) => d.name)).toEqual(["@acme/beta", "@acme/core"]);
    const channel = await publicDependencies(
      env,
      validatePublicGrants([{ eco: "npm", package: "@acme/ui", versions: "1.1.0-beta.*" }]),
    );
    expect(channel.map((d) => d.name)).toEqual(["@acme/beta"]);
    // A public grant on the dependency itself makes the versions it covers public.
    const covered = await publicDependencies(
      env,
      validatePublicGrants([
        { eco: "npm", package: "@acme/ui", versions: "1.*" },
        { eco: "npm", package: "@acme/core", versions: "=1.5.0" },
      ]),
    );
    expect(covered.find((d) => d.name === "@acme/core")?.missing).toEqual(["1.0.0"]);
  });

  it("leaves out disabled ecosystems", async () => {
    await graph("cargo", { "acme-x": { "1.0.0": { "acme-z": "^1" } }, "acme-z": { "1.2.0": {} } });
    await graph("nuget", {
      "acme.app": { "1.0.0": { "acme.core": "1.0" } },
      "acme.core": { "1.0.0": {} },
    });
    const grants = validatePublicGrants([
      { eco: "nuget", package: "acme.app" },
      { eco: "cargo", package: "acme-x" },
    ]);
    const deps = await publicDependencies({ ...env, ECOSYSTEMS: "cargo" }, grants);
    expect(deps.map((d) => `${d.eco}:${d.name}`)).toEqual(["cargo:acme-z"]);
  });
});

/** The expressions "Add to public" accepts for a dependency, in the order of its constraints. */
function addableConstraints(
  dep: Parameters<typeof addableProposals>[0],
  grants: Parameters<typeof addableProposals>[1],
): string[] {
  return addableProposals(dep, grants).map((p) => p.versions);
}

describe("dependency proposals", () => {
  const dep = {
    eco: "npm" as const,
    name: "@acme/http",
    constraints: ["^1.1", "~1.1", "file:../http", "*", "^1.1"],
    versions: ["2.0.0", "1.4.0", "1.1.0", "1.1.5"],
    missing: ["2.0.0", "1.4.0", "1.1.0", "1.1.5"],
    requiredBy: [],
  };

  it("translates every distinct constraint, with what each covers of the missing versions", () => {
    const plan = dependencyProposals(dep, []);
    expect(plan.proposals).toEqual([
      {
        versions: ">=1.1.0 <2.0.0",
        constraints: ["^1.1"],
        covers: ["1.4.0", "1.1.0", "1.1.5"],
        granted: false,
      },
      {
        versions: "1.1.*",
        constraints: ["~1.1"],
        covers: ["1.1.0", "1.1.5"],
        granted: false,
      },
      {
        versions: ">=0.0.0",
        constraints: ["*"],
        covers: ["2.0.0", "1.4.0", "1.1.0", "1.1.5"],
        granted: false,
      },
    ]);
    expect(plan.untranslatable).toEqual([
      { constraint: "file:../http", reason: expect.stringContaining("") as string },
    ]);
    expect(plan.untranslatable[0]?.reason.length).toBeGreaterThan(0);
    expect(plan.uncovered).toEqual([]);
  });

  it("joins constraints that translate to the same expression into one proposal", () => {
    const plan = dependencyProposals(
      { ...dep, constraints: ["^1.1", ">=1.1.0 <2.0.0", "1.x"] },
      [],
    );
    const stable = plan.proposals.filter((p) => p.versions === ">=1.1.0 <2.0.0");
    expect(stable).toHaveLength(1);
    expect(stable[0]?.constraints).toEqual(["^1.1", ">=1.1.0 <2.0.0"]);
  });

  it("marks a proposal that is granted already, whatever its spelling", () => {
    const granted = validatePublicGrants([
      { eco: "npm", package: "@ACME/http", versions: ">=1.1.0   <2.0.0" },
    ]);
    const plan = dependencyProposals(dep, granted);
    expect(plan.proposals.map((p) => [p.versions, p.granted])).toEqual([
      [">=1.1.0 <2.0.0", true],
      ["1.1.*", false],
      [">=0.0.0", false],
    ]);
  });

  it("lists the versions no proposal covers: they stay unavailable", () => {
    const plan = dependencyProposals(
      { ...dep, constraints: ["~1.1", "file:../http"], missing: ["1.4.0", "1.1.5"] },
      [],
    );
    expect(plan.uncovered).toEqual(["1.4.0"]);
    expect(plan.untranslatable.map((u) => u.constraint)).toEqual(["file:../http"]);
    // Nothing translates: everything stays unavailable and nothing is proposed.
    const none = dependencyProposals({ ...dep, constraints: ["file:../http"] }, []);
    expect(none.proposals).toEqual([]);
    expect(none.uncovered).toEqual(dep.missing);
  });

  it("leaves a prerelease that the narrower grant syntax does not reach uncovered", () => {
    const maven = {
      eco: "maven" as const,
      name: "com.acme:core",
      constraints: ["[1.0,2.0)"],
      versions: ["1.5", "1.5-SNAPSHOT"],
      missing: ["1.5", "1.5-SNAPSHOT"],
      requiredBy: [],
    };
    const plan = dependencyProposals(maven, []);
    expect(plan.proposals[0]?.versions).toBe(">=1.0 <2.0");
    expect(plan.proposals[0]?.covers).toEqual(["1.5"]);
    expect(plan.uncovered).toEqual(["1.5-SNAPSHOT"]);
  });

  it("proposes nothing for an empty list of missing versions, and never the literal *", () => {
    const plan = dependencyProposals({ ...dep, missing: [] }, []);
    expect(plan.proposals.every((p) => p.covers.length === 0)).toBe(true);
    expect(addableProposals({ ...dep, missing: [] }, [])).toEqual([]);
    for (const constraint of ["*", "", "x", ">=0"]) {
      expect(constraintToGrantVersions("npm", constraint)).toBe(">=0.0.0");
    }
  });

  it("says why a constraint cannot be proposed", () => {
    const refused = translateConstraint("npm", "workspace:*");
    expect("reason" in refused && refused.reason.length > 0).toBe(true);
    expect(translateConstraint("npm", "^1.2")).toEqual({ versions: ">=1.2.0 <2.0.0" });
    expect(constraintToGrantVersions("npm", "workspace:*")).toBeNull();
  });

  it("words the reason for a manifest constraint, not for a stored 0.5.0 grant", () => {
    for (const constraint of ["latest", "<>weird"]) {
      const refused = translateConstraint("npm", constraint);
      expect("reason" in refused).toBe(true);
      expect("reason" in refused ? refused.reason : "").not.toContain("0.5.0");
    }
  });
});

describe("Add to public", () => {
  const dep = {
    eco: "npm" as const,
    name: "@acme/http",
    constraints: ["^1.1", "^2", "file:../http", "*"],
    versions: ["2.0.0", "1.4.0", "1.1.0"],
    missing: ["1.4.0"],
    requiredBy: [],
  };

  it("offers the constraints, translated to the grant syntax, that open a missing version", () => {
    // `^2` opens no missing version, `file:` has no translation, `*` becomes `>=0.0.0`.
    expect(addableConstraints(dep, [])).toEqual([">=1.1.0 <2.0.0", ">=0.0.0"]);
    const granted = validatePublicGrants([
      { eco: "npm", package: "@ACME/http", versions: ">=1.1.0   <2.0.0" },
    ]);
    expect(addableConstraints(dep, granted)).toEqual([">=0.0.0"]);
    expect(addableConstraints({ ...dep, missing: [] }, [])).toEqual([]);
  });

  it("never proposes the literal `*`, even for a constraint that admits every version", () => {
    for (const constraints of [["*"], [""], ["x"], [">=0"]]) {
      const proposed = addableConstraints({ ...dep, constraints }, []);
      expect(proposed).toEqual([">=0.0.0"]);
    }
    for (const eco of ["composer", "cargo", "generic", "swift", "nuget"] as const) {
      const every = { ...dep, eco, name: "acme.core", constraints: ["*"], missing: ["1.4.0"] };
      expect(addableConstraints(every, []).every((v) => v !== "*")).toBe(true);
    }
  });

  it("covers only the missing versions a proposal admits and drops repeats", () => {
    const nuget = {
      eco: "nuget" as const,
      name: "acme.core",
      constraints: ["[1.0,2.0)", "[2.0,3.0)", "[1.0,2.0)"],
      versions: ["2.5.0", "1.5.0"],
      missing: ["1.5.0"],
      requiredBy: [],
    };
    expect(addableConstraints(nuget, [])).toEqual([">=1.0 <2.0"]);
    // The same expression written differently is the same grant (canonical forms are compared).
    const granted = validatePublicGrants([
      { eco: "nuget", package: "Acme.Core", versions: ">=1.0  <2.0" },
    ]);
    expect(addableConstraints(nuget, granted)).toEqual([]);
    const maven = {
      ...nuget,
      eco: "maven" as const,
      name: "com.acme:core",
      constraints: ["[1.5.0]"],
    };
    expect(addableConstraints(maven, [])).toEqual([">=1.5.0 <=1.5.0"]);
    const cargo = {
      eco: "cargo" as const,
      name: "acme-core",
      constraints: ["=1.0.229", "", "*"],
      versions: ["1.0.229"],
      missing: ["1.0.229"],
      requiredBy: [],
    };
    expect(addableConstraints(cargo, [])).toEqual(["=1.0.229", ">=0.0.0"]);
    expect(
      addableConstraints(
        {
          eco: "npm",
          name: "@a/b",
          constraints: ["workspace:*"],
          versions: ["1.0.0"],
          missing: ["1.0.0"],
          requiredBy: [],
        },
        [],
      ),
    ).toEqual([]);
  });

  it("does not let a prerelease missing version be covered by a stable proposal", () => {
    const pre = { ...dep, constraints: ["^1.1", ">=1.1.0-beta.1 <2.0.0"], missing: ["1.1.0-rc.1"] };
    expect(addableConstraints(pre, [])).toEqual([">=1.1.0-beta.1 <2.0.0"]);
  });

  it("adds a grant once, with transitive off", async () => {
    await writePublicGrants(env, []);
    expect(await addPublicGrant(env, "npm", "@acme/http", ">=1.1.0 <2.0.0")).toBe(true);
    expect(await addPublicGrant(env, "npm", "@acme/http", ">=1.1.0   <2.0.0")).toBe(false);
    expect(await readPublicGrants(env, { fresh: true })).toEqual([
      {
        eco: "npm",
        package: "@acme/http",
        versions: ">=1.1.0 <2.0.0",
        transitive: false,
        dependency: true,
      },
    ]);
    await expect(addPublicGrant(env, "npm", "@acme/http", "not a range")).rejects.toThrow(
      ValidationError,
    );
    await expect(addPublicGrant(env, "npm", "@acme/http", "^1.1")).rejects.toThrow(ValidationError);
  });

  it("adds several proposals in one write, all or nothing", async () => {
    await writePublicGrants(env, []);
    expect(await addPublicGrant(env, "npm", "@acme/http", ["1.*", "2.*", "1.*"])).toBe(true);
    expect((await readPublicGrants(env, { fresh: true })).map((g) => g.versions)).toEqual([
      "1.*",
      "2.*",
    ]);
    await expect(addPublicGrant(env, "npm", "@acme/http", ["3.*", "oops"])).rejects.toThrow(
      ValidationError,
    );
    expect((await readPublicGrants(env, { fresh: true })).map((g) => g.versions)).toEqual([
      "1.*",
      "2.*",
    ]);
    // An empty selection never becomes the grant `*`.
    await expect(addPublicGrant(env, "npm", "@acme/http", [])).rejects.toThrow(ValidationError);
    expect(await readPublicGrants(env, { fresh: true })).toHaveLength(2);
  });
});

describe("markPublic", () => {
  it("marks the packages a public grant covers in a listed version", async () => {
    await writePublicGrants(env, [{ eco: "npm", package: "@acme/ui", versions: "1.*" }]);
    const marked = await markPublic(env, [
      { eco: "npm" as const, name: "@acme/ui", versions: [{ version: "1.2.0" }] },
      { eco: "npm" as const, name: "@acme/ui-old", versions: [{ version: "1.0.0" }] },
      { eco: "npm" as const, name: "@ACME/UI", versions: [{ version: "2.0.0" }] },
    ]);
    expect(marked.map((p) => p.public === true)).toEqual([true, false, false]);
    await writePublicGrants(env, []);
    expect((await markPublic(env, marked.slice(1)))[0]?.public).toBeUndefined();
  });

  it("marks by the expression: a prerelease only when a grant names it", async () => {
    const pkg = (name: string, ...versions: string[]) => ({
      eco: "npm" as const,
      name,
      versions: versions.map((version) => ({ version })),
    });
    await writePublicGrants(env, [
      { eco: "npm", package: "@acme/a", versions: "1.*" },
      { eco: "npm", package: "@acme/b", versions: "1.* @pre" },
      { eco: "npm", package: "@acme/c", versions: ">=2.0.0-rc.2 <3.0.0" },
      { eco: "npm", package: "@acme/d", versions: "=1.0.0" },
    ]);
    const marked = await markPublic(env, [
      pkg("@acme/a", "1.2.0-beta.1"),
      pkg("@acme/b", "1.2.0-beta.1"),
      pkg("@acme/c", "2.0.0-rc.1"),
      pkg("@acme/c", "2.0.0-rc.3"),
      pkg("@acme/d", "1.0.0-rc.1", "1.0.0"),
    ]);
    expect(marked.map((p) => p.public === true)).toEqual([false, true, false, true, true]);
    await writePublicGrants(env, []);
  });
});
