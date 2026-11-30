import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { ValidationError } from "../../src/core/errors";
import {
  addableConstraints,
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
      validatePublicGrant({ eco: "cargo", package: "acme-*", versions: "^1", transitive: true }),
    ).toEqual({ eco: "cargo", package: "acme-*", versions: "^1", transitive: true });
  });

  it("rejects what credential grants reject", () => {
    refused(() => validatePublicGrant({ eco: "pip", package: "x" }));
    refused(() => validatePublicGrant({ eco: "npm", package: "a*b" }));
    refused(() => validatePublicGrant({ eco: "npm", package: "x", versions: "not a range" }));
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
    ).toEqual([{ eco: "npm", package: "x", versions: "*", transitive: false }]);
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

describe("Add to public", () => {
  const dep = {
    eco: "npm" as const,
    name: "@acme/http",
    constraints: ["^1.1", "^2", "file:../http", "*"],
    versions: ["2.0.0", "1.4.0", "1.1.0"],
    missing: ["1.4.0"],
    requiredBy: [],
  };

  it("offers valid constraints that open a missing version and are not granted yet", () => {
    expect(addableConstraints(dep, [])).toEqual(["^1.1", "*"]);
    const granted = validatePublicGrants([{ eco: "npm", package: "@ACME/http", versions: "^1.1" }]);
    expect(addableConstraints(dep, granted)).toEqual(["*"]);
    expect(addableConstraints({ ...dep, missing: [] }, [])).toEqual([]);
  });

  it("folds case, keeps exact and range forms, and offers all versions once", () => {
    const nuget = {
      eco: "nuget" as const,
      name: "acme.core",
      constraints: ["[1.0,2.0)"],
      versions: ["1.5.0"],
      missing: ["1.5.0"],
      requiredBy: [],
    };
    expect(addableConstraints(nuget, [])).toEqual(["[1.0,2.0)"]);
    const granted = validatePublicGrants([
      { eco: "nuget", package: "Acme.Core", versions: "[1.0,2.0)" },
    ]);
    expect(addableConstraints(nuget, granted)).toEqual([]);
    const maven = {
      ...nuget,
      eco: "maven" as const,
      name: "com.acme:core",
      constraints: ["[1.5.0]"],
    };
    expect(addableConstraints(maven, [])).toEqual(["[1.5.0]"]);
    const cargo = {
      eco: "cargo" as const,
      name: "acme-core",
      constraints: ["=1.0.229", "", "*"],
      versions: ["1.0.229"],
      missing: ["1.0.229"],
      requiredBy: [],
    };
    expect(addableConstraints(cargo, [])).toEqual(["=1.0.229", "*"]);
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

  it("adds a grant once, with transitive off", async () => {
    await writePublicGrants(env, []);
    expect(await addPublicGrant(env, "npm", "@acme/http", "^1.1")).toBe(true);
    expect(await addPublicGrant(env, "npm", "@acme/http", "^1.1")).toBe(false);
    expect(await readPublicGrants(env, { fresh: true })).toEqual([
      { eco: "npm", package: "@acme/http", versions: "^1.1", transitive: false, dependency: true },
    ]);
    await expect(addPublicGrant(env, "npm", "@acme/http", "not a range")).rejects.toThrow(
      ValidationError,
    );
  });
});

describe("markPublic", () => {
  it("marks the packages a public grant covers in a listed version", async () => {
    await writePublicGrants(env, [{ eco: "npm", package: "@acme/ui", versions: "^1" }]);
    const marked = await markPublic(env, [
      { eco: "npm" as const, name: "@acme/ui", versions: [{ version: "1.2.0" }] },
      { eco: "npm" as const, name: "@acme/ui-old", versions: [{ version: "1.0.0" }] },
      { eco: "npm" as const, name: "@ACME/UI", versions: [{ version: "2.0.0" }] },
    ]);
    expect(marked.map((p) => p.public === true)).toEqual([true, false, false]);
    await writePublicGrants(env, []);
    expect((await markPublic(env, marked.slice(1)))[0]?.public).toBeUndefined();
  });
});
