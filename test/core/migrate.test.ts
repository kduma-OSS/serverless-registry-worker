import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  MIGRATE6_CHUNK,
  MIGRATE6_CURSOR_KEY,
  MIGRATE_LOCK_KEY,
  MIGRATIONS,
  SCHEMA_STAMP_INTERVAL_MS,
  SCHEMA_VERSION_KEY,
  ensureMigrated,
  readSchemaVersion,
  resetMigrationState,
  runMigrations,
  type Migration,
} from "../../src/core/migrate";
import {
  PACKAGES_META_KEY,
  addPackageToMeta,
  depsGraphKey,
  readDepsGraph,
  readIndex,
  readPackagesMeta,
  writeManifest,
} from "../../src/core/storage";
import { getAdapter } from "../../src/adapters/index";
import type { Eco, Manifest } from "../../src/adapters/types";
import {
  clearCredentialCache,
  getCredential,
  listCredentials,
  putCredential,
} from "../../src/core/auth";
import { MIGRATE_LOCK_TTL } from "../../src/core/migrate";
import { updateGrants } from "../../src/core/admin";
import {
  PUBLIC_ACCESS_KEY,
  PUBLIC_REPOSITORIES_KEY,
  readPublicAccess,
  readPublicRepositories,
  resetPublicCache,
  resetPublicRepositoriesCache,
  writePublicGrants,
  writePublicRepositories,
} from "../../src/core/public";
import { REPAIR_CURSOR_KEY, REPAIR_PREFIX, repairPackages } from "../../src/core/settle";
import { SCHEMA_VERSION } from "../../src/version";
import { legacy } from "../records";

beforeEach(async () => {
  resetMigrationState();
  await env.AUTH.delete(SCHEMA_VERSION_KEY);
  await env.AUTH.delete(MIGRATE_LOCK_KEY);
  await env.R2_BUCKET.delete(PACKAGES_META_KEY);
});

function recorder(): { migrations: Migration[]; log: number[] } {
  const log: number[] = [];
  const migrations = [3, 1, 2].map((to) => ({
    to,
    async run() {
      expect(await env.AUTH.get(MIGRATE_LOCK_KEY)).not.toBeNull();
      log.push(to);
    },
  }));
  return { migrations, log };
}

describe("readSchemaVersion", () => {
  it.each([
    [null, 0],
    ["1", 1],
    [" 7 ", 7],
    ["x", 0],
    ["-1", 0],
    ["1.5", 0],
  ])("reads %j as %j", async (stored, expected) => {
    if (stored !== null) await env.AUTH.put(SCHEMA_VERSION_KEY, stored);
    expect(await readSchemaVersion(env)).toBe(expected);
  });
});

describe("runMigrations", () => {
  it("runs the pending migrations in order and stores the version", async () => {
    await env.AUTH.put(SCHEMA_VERSION_KEY, "1");
    const { migrations, log } = recorder();

    const result = await runMigrations(env, { migrations, target: 3 });

    expect(result).toEqual({ status: "migrated", from: 1, to: 3, ran: [2, 3] });
    expect(log).toEqual([2, 3]);
    expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBe("3");
    expect(await env.AUTH.get(MIGRATE_LOCK_KEY)).toBeNull();
  });

  it("does nothing when the data is current or newer", async () => {
    const { migrations, log } = recorder();
    await env.AUTH.put(SCHEMA_VERSION_KEY, "5");
    expect(await runMigrations(env, { migrations, target: 3 })).toEqual({
      status: "current",
      from: 5,
      to: 5,
      ran: [],
    });
    expect(log).toEqual([]);
    expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBe("5");
  });

  it("stops at the target and records the target without a migration for it", async () => {
    const { migrations, log } = recorder();
    expect((await runMigrations(env, { migrations, target: 2 })).ran).toEqual([1, 2]);
    expect(log).toEqual([1, 2]);
    expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBe("2");

    expect((await runMigrations(env, { migrations: [], target: 4 })).ran).toEqual([]);
    expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBe("4");
  });

  it("skips while another run holds the lock", async () => {
    await env.AUTH.put(MIGRATE_LOCK_KEY, "someone-else", { expirationTtl: 300 });
    const { migrations, log } = recorder();
    expect((await runMigrations(env, { migrations, target: 3 })).status).toBe("locked");
    expect(log).toEqual([]);
    expect(await env.AUTH.get(MIGRATE_LOCK_KEY)).toBe("someone-else");
  });

  it("runs nothing when another isolate finished before the lock was taken", async () => {
    const racing = {
      AUTH: new Proxy(env.AUTH, {
        get(target, prop) {
          if (prop === "put") {
            return async (key: string, value: string, options?: KVNamespacePutOptions) => {
              await target.put(key, value, options);
              if (key === MIGRATE_LOCK_KEY) await target.put(SCHEMA_VERSION_KEY, "3");
            };
          }
          const member = Reflect.get(target, prop, target) as unknown;
          return typeof member === "function" ? member.bind(target) : member;
        },
      }),
      R2_BUCKET: env.R2_BUCKET,
    } as unknown as typeof env;
    const { migrations, log } = recorder();
    expect(await runMigrations(racing, { migrations, target: 3 })).toEqual({
      status: "current",
      from: 3,
      to: 3,
      ran: [],
    });
    expect(log).toEqual([]);
    expect(await env.AUTH.get(MIGRATE_LOCK_KEY)).toBeNull();
    expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBe("3");
  });

  it("keeps the progress of a failing run and releases the lock", async () => {
    // A slow first step (the injected clock moves a second) is stamped before the next one fails.
    const clock = { t: 0 };
    const migrations: Migration[] = [
      {
        to: 1,
        run: async () => {
          clock.t += SCHEMA_STAMP_INTERVAL_MS;
        },
      },
      {
        to: 2,
        run: async () => {
          throw new Error("boom");
        },
      },
    ];
    await expect(runMigrations(env, { migrations, target: 2, now: () => clock.t })).rejects.toThrow(
      "boom",
    );
    expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBe("1");
    expect(await env.AUTH.get(MIGRATE_LOCK_KEY)).toBeNull();
  });
});

describe("migration 1", () => {
  it("creates _meta/packages.json from the manifests when missing", async () => {
    await writeManifest(env, {
      eco: "cargo",
      name: "acme-core",
      version: "1.0.0",
      files: [{ name: "acme-core-1.0.0.crate", size: 1, sha256: "0".repeat(64) }],
      published: "2026-10-28T10:12:00Z",
      publishedBy: "ci-acme",
      yanked: false,
      native: {},
    });

    expect((await runMigrations(env, { target: 1 })).ran).toEqual([1]);

    expect(await env.R2_BUCKET.head(PACKAGES_META_KEY)).not.toBeNull();
    expect(Object.keys((await readPackagesMeta(env)).cargo)).toEqual(["acme-core"]);
    expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBe("1");
  });

  it("leaves an existing _meta/packages.json alone", async () => {
    const entry = { versions: 3, updated: "2026-10-28T10:12:00Z" };
    await addPackageToMeta(env, "npm", "@acme/sdk", entry);
    await runMigrations(env);
    expect((await readPackagesMeta(env)).npm).toEqual({ "@acme/sdk": entry });
  });
});

describe("migration 2", () => {
  it("rebuilds the gh-repo index from every credential", async () => {
    const gh = (repository: string) => ({
      type: "gh" as const,
      repository,
      ref: null,
      workflow: null,
      created: "2026-10-28T09:00:00Z",
      expires: null,
    });
    await putCredential(
      env,
      legacy({
        project: "mig-ci",
        kind: "publish",
        auth: [gh("Acme/SDK"), gh("acme/*")],
        grants: [],
      }),
    );
    await putCredential(
      env,
      legacy({
        project: "mig-read",
        kind: "read",
        auth: [gh("acme/sdk")],
        grants: [],
      }),
    );
    await env.AUTH.put("gh-repo:old/repo", JSON.stringify(["gone"]));
    await env.AUTH.put(SCHEMA_VERSION_KEY, "1");

    expect((await runMigrations(env, { target: 2 })).ran).toEqual([2]);

    expect(await env.AUTH.get("gh-repo:acme/sdk", "json")).toEqual(["mig-ci", "mig-read"]);
    expect(await env.AUTH.get("gh-repo:acme/*", "json")).toEqual(["mig-ci"]);
    expect(await env.AUTH.get("gh-repo:old/repo")).toBeNull();
    expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBe("2");
  });
});

describe("migration 3", () => {
  it("is followed by migrations up to the current schema version", () => {
    expect(SCHEMA_VERSION).toBe(6);
    expect(MIGRATIONS.map((m) => m.to)).toEqual([1, 2, 3, 6]);
  });

  it("builds the dependency graph of every ecosystem from the manifests", async () => {
    const manifest = (
      eco: "composer" | "npm",
      name: string,
      version: string,
      native: Record<string, unknown>,
      yanked = false,
    ) =>
      writeManifest(env, {
        eco,
        name,
        version,
        files: [{ name: "a.zip", size: 1, sha256: "0".repeat(64), role: "archive" }],
        published: "2026-10-28T10:12:00Z",
        publishedBy: "ci-acme",
        yanked,
        native,
      });
    await manifest("composer", "mig/app", "1.0.0", {
      name: "mig/app",
      require: { php: "^8.1", "mig/lib": "^1.0" },
      "require-dev": { "mig/lib": "^1.2" },
    });
    await manifest("composer", "mig/lib", "1.2.0", { name: "mig/lib" }, true);
    await manifest("npm", "@mig/sdk", "2.0.0", {
      name: "@mig/sdk",
      version: "2.0.0",
      dependencies: { "@mig/core": "^1.0" },
    });
    await env.R2_BUCKET.put(depsGraphKey("composer"), JSON.stringify({ "mig/gone": {} }));
    await env.AUTH.put(SCHEMA_VERSION_KEY, "2");

    expect((await runMigrations(env, { target: 3 })).ran).toEqual([3]);

    expect(await readDepsGraph(env, "composer")).toEqual({
      "mig/app": { "1.0.0": { "mig/lib": ["^1.0", "^1.2"] } },
      "mig/lib": { "1.2.0": {} },
    });
    expect(await readDepsGraph(env, "npm")).toEqual({
      "@mig/sdk": { "2.0.0": { "@mig/core": "^1.0" } },
    });
    expect(await env.R2_BUCKET.head(depsGraphKey("generic"))).not.toBeNull();
    expect(await readDepsGraph(env, "generic")).toEqual({});
    expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBe("3");
  });
});

describe("ensureMigrated", () => {
  it("migrates once per isolate and shares a concurrent run", async () => {
    await Promise.all([ensureMigrated(env), ensureMigrated(env)]);
    expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBe(String(SCHEMA_VERSION));

    // Once migrated, the isolate no longer looks at KV.
    await env.AUTH.put(SCHEMA_VERSION_KEY, "0");
    await ensureMigrated(env);
    expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBe("0");
  });

  it("tries again on the next call while another isolate holds the lock", async () => {
    await env.AUTH.put(MIGRATE_LOCK_KEY, "someone-else", { expirationTtl: 300 });
    await ensureMigrated(env);
    expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBeNull();

    await env.AUTH.delete(MIGRATE_LOCK_KEY);
    await ensureMigrated(env);
    expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBe(String(SCHEMA_VERSION));
  });
});

// ---------------------------------------------------------------------------------------------
// Migrations 4 and 5: no-ops, the conversion happens on read
// ---------------------------------------------------------------------------------------------

const KEY_ENTRY = {
  type: "key",
  hash: "sha256:" + "0".repeat(64),
  created: "2026-01-01",
  expires: null,
};
const OLD_GRANTS = {
  npm: { eco: "npm", package: "@acme/a", versions: "^2.0", transitive: true },
  nugetNarrowed: { eco: "nuget", package: "Acme.Core", versions: "[1.0,2.0)", transitive: false },
  composerUnsupported: { eco: "composer", package: "acme/c", versions: "!=1.5.0" },
  all: { eco: "npm", package: "@acme/all", versions: "*", transitive: true },
  cargo: { eco: "cargo", package: "acme-core", versions: ">=1.4, <2", transitive: true },
  generic: { eco: "generic", package: "tool", versions: "1.2.*", transitive: true },
  swift: { eco: "swift", package: "acme.kit", versions: "1.0.0", transitive: false },
  maven: { eco: "maven", package: "com.acme:sdk", versions: "[1.0,2.0)", transitive: true },
};

/** The raw 0.5.0 values: `cred:*` (all shapes), `public-access` and `public-repositories`. */
function rawSeed(): Record<string, unknown> {
  const o = OLD_GRANTS;
  const roles = (
    read: unknown[],
    publish: unknown[] = [],
    yank: unknown[] = [],
    del: unknown[] = [],
  ) => ({
    read,
    publish,
    yank,
    delete: del,
  });
  const seed: Record<string, unknown> = {
    "cred:flat-read": {
      project: "flat-read",
      kind: "read",
      auth: [KEY_ENTRY],
      grants: [o.npm, o.nugetNarrowed],
    },
    "cred:flat-publish": {
      project: "flat-publish",
      kind: "publish",
      auth: [KEY_ENTRY],
      grants: [o.cargo, o.composerUnsupported],
    },
    "cred:flat-admin": { project: "flat-admin", kind: "admin", auth: [KEY_ENTRY], grants: [] },
    "cred:all-roles": {
      project: "all-roles",
      roles: ["read", "publish", "yank", "delete"],
      auth: [KEY_ENTRY],
      grants: roles(
        [o.npm, o.composerUnsupported, o.all],
        [o.cargo],
        [o.nugetNarrowed, o.generic],
        [o.swift, o.maven],
      ),
      include_public: true,
    },
    "cred:no-yank": {
      project: "no-yank",
      roles: ["read"],
      auth: [KEY_ENTRY],
      grants: { read: [o.generic, o.swift, o.maven], publish: [] },
    },
    "cred:equivalent": {
      project: "equivalent",
      roles: ["publish"],
      auth: [KEY_ENTRY],
      grants: roles([], [o.all, o.generic]),
    },
    "cred:empty": { project: "empty", roles: ["read"], auth: [], grants: roles([]) },
    // Not credentials: left untouched.
    "cred:broken": "not json at all {",
    "cred:wrong-project": {
      project: "someone-else",
      roles: ["read"],
      auth: [],
      grants: roles([o.npm]),
    },
    "cred:no-grants": { project: "no-grants", roles: ["read"], auth: [] },
  };
  for (let i = 0; i < 9; i++) {
    const project = `bulk-${String(i).padStart(2, "0")}`;
    seed[`cred:${project}`] = {
      project,
      roles: ["read", "publish"],
      auth: [KEY_ENTRY],
      grants: roles([o.npm, i % 2 === 0 ? o.nugetNarrowed : o.composerUnsupported], [o.cargo]),
    };
  }
  seed[PUBLIC_ACCESS_KEY] = {
    grants: [o.npm, o.composerUnsupported, o.maven, { eco: "bogus", package: "x", versions: "1" }],
  };
  seed[PUBLIC_REPOSITORIES_KEY] = {
    repositories: [
      {
        id: "sdk",
        name: "SDK",
        hosts: ["sdk.example.com"],
        grants: [o.nugetNarrowed, o.composerUnsupported, o.generic],
      },
      { id: "docs", name: "Docs", hosts: ["docs.example.com"], grants: [o.all] },
    ],
  };
  return seed;
}

async function wipe(): Promise<void> {
  for (const prefix of ["cred:", "public-", "migrate:"]) {
    for (const key of (await env.AUTH.list({ prefix })).keys) await env.AUTH.delete(key.name);
  }
  clearCredentialCache();
  resetPublicCache();
  resetPublicRepositoriesCache();
}

async function seedRaw(seed: Record<string, unknown>): Promise<void> {
  await wipe();
  for (const [key, value] of Object.entries(seed)) {
    await env.AUTH.put(key, typeof value === "string" ? value : JSON.stringify(value));
  }
  await env.AUTH.put(SCHEMA_VERSION_KEY, "4");
}

/** Every migration-relevant KV entry as raw text, by key. */
async function dump(): Promise<Record<string, string | null>> {
  const out: Record<string, string | null> = {};
  for (const prefix of ["cred:", "public-", "migrate:"]) {
    for (const key of (await env.AUTH.list({ prefix })).keys) {
      out[key.name] = await env.AUTH.get(key.name, "text");
    }
  }
  return out;
}

/** An env whose `AUTH.put` calls are counted by key. */
function countingEnv(): { env: Pick<typeof env, "AUTH" | "R2_BUCKET">; puts: Map<string, number> } {
  const puts = new Map<string, number>();
  const AUTH = new Proxy(env.AUTH, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown;
      if (typeof value !== "function") return value;
      if (prop === "put") {
        return (key: string, ...rest: unknown[]) => {
          puts.set(key, (puts.get(key) ?? 0) + 1);
          return (value as (...a: unknown[]) => Promise<void>).call(target, key, ...rest);
        };
      }
      return (value as (...a: unknown[]) => unknown).bind(target);
    },
  });
  return { env: { AUTH, R2_BUCKET: env.R2_BUCKET }, puts };
}

/** Every credential and public value as the Worker reads it (every cache cold). */
async function readAll(): Promise<{
  records: Record<string, unknown>;
  access: unknown;
  repositories: unknown;
}> {
  clearCredentialCache();
  resetPublicCache();
  resetPublicRepositoriesCache();
  const records: Record<string, unknown> = {};
  for (const key of (await env.AUTH.list({ prefix: "cred:" })).keys) {
    records[key.name] = await getCredential(env, key.name.slice("cred:".length), { fresh: true });
  }
  return {
    records,
    access: await readPublicAccess(env, { fresh: true }),
    repositories: await readPublicRepositories(env, { fresh: true }),
  };
}

describe("migrations 4 and 5", () => {
  beforeEach(async () => {
    resetMigrationState();
    await env.AUTH.delete(MIGRATE_LOCK_KEY);
  });
  afterEach(async () => {
    await wipe();
    await env.AUTH.delete(SCHEMA_VERSION_KEY);
  });

  it("has a five minute lock", () => {
    expect(MIGRATE_LOCK_TTL).toBe(300);
  });

  it("advances the schema version to 5 and writes no credential or public key", async () => {
    await seedRaw(rawSeed());
    const before = await dump();
    expect((await runMigrations(env, { target: 5 })).ran).toEqual([]);
    expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBe("5");
    expect(await dump()).toEqual(before);

    await env.AUTH.put(SCHEMA_VERSION_KEY, "3");
    expect((await runMigrations(env, { target: 5 })).ran).toEqual([]);
    expect(await dump()).toEqual(before);
  });

  it("writes nothing at all on an empty namespace but the lock and the version", async () => {
    await wipe();
    await env.AUTH.put(SCHEMA_VERSION_KEY, "4");
    const counted = countingEnv();
    expect((await runMigrations(counted.env, { target: 5 })).ran).toEqual([]);
    const keys = [...counted.puts.keys()].filter(
      (k) => k !== MIGRATE_LOCK_KEY && k !== SCHEMA_VERSION_KEY,
    );
    expect(keys).toEqual([]);
  });

  it("reads every stored shape exactly as the old rewriting migration stored it", async () => {
    await seedRaw(rawSeed());
    await runMigrations(env);
    const lazy = await readAll();

    // The old migrations 4 and 5: read each record, put it back; public values written back.
    for (const record of await listCredentials(env)) await putCredential(env, record);
    const rewrittenPublic = lazy.access as Awaited<ReturnType<typeof readPublicAccess>>;
    await writePublicGrants(
      env,
      rewrittenPublic.grants,
      Date.now(),
      rewrittenPublic.migrationIssues,
    );
    await writePublicRepositories(
      env,
      lazy.repositories as Awaited<ReturnType<typeof readPublicRepositories>>,
    );
    const rewritten = await readAll();

    expect(lazy.records).toEqual(rewritten.records);
    expect(lazy.access).toEqual(rewritten.access);
    expect(lazy.repositories).toEqual(rewritten.repositories);
    // The rewrite did change the stored bytes, so the comparison above is not vacuous.
    expect(await env.AUTH.get("cred:flat-read", "text")).toContain('"grantSyntax":2');
  });

  it("translates legacy kind, flat grants, versions and reports narrowed and unsupported ones", async () => {
    await seedRaw(rawSeed());
    await runMigrations(env);
    const { records } = await readAll();
    const read = (project: string) =>
      records[`cred:${project}`] as NonNullable<Awaited<ReturnType<typeof getCredential>>>;

    const flatRead = read("flat-read");
    expect(flatRead.roles).toEqual(["read"]);
    expect(flatRead.grants.read).toEqual([
      { eco: "npm", package: "@acme/a", versions: "2.*", transitive: true },
      { eco: "nuget", package: "Acme.Core", versions: ">=1.0 <2.0", transitive: false },
    ]);
    expect(flatRead.migrationIssues).toMatchObject([
      { id: "read-1", role: "read", status: "narrowed" },
    ]);

    const flatPublish = read("flat-publish");
    expect(flatPublish.grants.publish).toEqual([
      { eco: "cargo", package: "acme-core", versions: ">=1.4.0 <2.0.0", transitive: true },
    ]);
    expect(flatPublish.migrationIssues).toMatchObject([
      { id: "publish-1", role: "publish", status: "unsupported", result: null },
    ]);

    expect(read("flat-admin").roles).toEqual(["admin"]);
    const all = read("all-roles");
    expect(all.include_public).toBe(true);
    expect(all.migrationIssues.map((i) => [i.id, i.status])).toEqual([
      ["read-1", "unsupported"],
      ["yank-0", "narrowed"],
      ["delete-1", "narrowed"],
    ]);
    expect(read("equivalent").migrationIssues).toEqual([]);
    expect(read("no-yank").grants.yank).toEqual([]);

    // Not credentials: still none.
    for (const project of ["broken", "wrong-project", "no-grants"]) {
      expect(records[`cred:${project}`] ?? null).toBeNull();
    }

    const access = (await readPublicAccess(env, { fresh: true })).grants;
    expect(access.map((g) => g.versions)).toEqual(["2.*", ">=1.0 <2.0"]);
    const repos = await readPublicRepositories(env, { fresh: true });
    expect(repos.map((r) => r.id)).toEqual(["docs", "sdk"]);
    const sdk = repos.find((r) => r.id === "sdk");
    expect(sdk?.grants.map((g) => g.versions)).toEqual([">=1.0 <2.0", "1.2.*"]);
    expect(sdk?.migrationIssues.map((i) => i.status)).toEqual(["narrowed", "unsupported"]);
  });

  it("leaves every stored cred:, public-access and public-repositories byte unchanged", async () => {
    await seedRaw(rawSeed());
    const before = await dump();
    await ensureMigrated(env);
    expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBe("6");
    expect(await dump()).toEqual(before);
    expect(Object.keys(before).filter((k) => k.startsWith("migrate:"))).toEqual([]);
    // Reading converts in memory only.
    await readAll();
    expect(await dump()).toEqual(before);
  });

  it("stores the converted form by the next normal write", async () => {
    await seedRaw(rawSeed());
    await runMigrations(env);
    expect(((await env.AUTH.get("cred:flat-read", "json")) as { kind?: string }).kind).toBe("read");
    const record = await getCredential(env, "flat-read", { fresh: true });
    if (record === null) throw new Error("missing record");
    await putCredential(env, record);
    expect(await env.AUTH.get("cred:flat-read", "json")).toMatchObject({
      roles: ["read"],
      grantSyntax: 2,
    });
  });

  it("a late migration run cannot restore a revoked grant", async () => {
    const key = "cred:review";
    await env.AUTH.put(SCHEMA_VERSION_KEY, "4");
    await env.AUTH.put(
      key,
      JSON.stringify({
        project: "review",
        roles: ["read"],
        auth: [],
        grants: { read: [{ eco: "npm", package: "@acme/sdk", versions: "^1.0" }], publish: [] },
      }),
    );
    const resume = Promise.withResolvers<undefined>();
    const paused = Promise.withResolvers<undefined>();
    // The first run stalls before it stamps the version; its lock expires meanwhile.
    const slow = new Proxy(env.AUTH, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target) as unknown;
        if (typeof value !== "function") return value;
        if (prop === "put") {
          return async (...args: unknown[]) => {
            if (args[0] === SCHEMA_VERSION_KEY) {
              paused.resolve(undefined);
              await resume.promise;
            }
            return (value as (...a: unknown[]) => Promise<void>).apply(target, args);
          };
        }
        return (value as (...a: unknown[]) => unknown).bind(target);
      },
    });
    const started = runMigrations({ ...env, AUTH: slow });
    await paused.promise;
    try {
      await env.AUTH.delete(MIGRATE_LOCK_KEY);
      expect((await runMigrations(env)).status).toBe("migrated");
      const response = await updateGrants(env, "review", { read_grants: [] });
      expect(response.read_grants).toEqual([]);
    } finally {
      resume.resolve(undefined);
      await started;
    }
    const after = (await env.AUTH.get(key, "json")) as { grants: { read: unknown[] } };
    expect(after.grants.read).toEqual([]);
    expect((await getCredential(env, "review", { fresh: true }))?.grants.read).toEqual([]);
  });

  it("migrates an isolate once and leaves the data to the next write", async () => {
    await seedRaw(rawSeed());
    expect(await ensureMigrated(env)).toBe(true);
    expect(await ensureMigrated(env)).toBe(true);
    expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBe("6");
  });
});

describe("runMigrations with an incomplete migration", () => {
  it("does not stamp its version, releases the lock and continues on the next call", async () => {
    await env.AUTH.put(SCHEMA_VERSION_KEY, "1");
    let calls = 0;
    const migrations: Migration[] = [
      {
        to: 2,
        async run() {
          calls++;
          return calls < 3 ? "incomplete" : undefined;
        },
      },
      { to: 3, run: () => Promise.resolve() },
    ];
    const first = await runMigrations(env, { migrations, target: 3 });
    expect(first).toEqual({ status: "incomplete", from: 1, to: 1, ran: [] });
    expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBe("1");
    expect(await env.AUTH.get(MIGRATE_LOCK_KEY)).toBeNull();
    expect((await runMigrations(env, { migrations, target: 3 })).status).toBe("incomplete");
    expect(await runMigrations(env, { migrations, target: 3 })).toEqual({
      status: "migrated",
      from: 1,
      to: 3,
      ran: [2, 3],
    });
    expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBe("3");
  });
});

describe("migration 6", () => {
  const BASE = "https://packages.example.com";
  const NOW = new Date("2026-12-01T08:00:00Z");
  const withUrl = { ...env, PUBLIC_URL: `${BASE}/` };
  const entry = { versions: 1, updated: "2026-10-28T10:12:00Z" };

  async function markers(): Promise<Record<string, unknown>[]> {
    const listed = await env.R2_BUCKET.list({ prefix: REPAIR_PREFIX });
    const out = [];
    for (const { key } of listed.objects) {
      const object = await env.R2_BUCKET.get(key);
      out.push(JSON.parse((await object?.text()) ?? "{}") as Record<string, unknown>);
    }
    return out;
  }

  beforeEach(async () => {
    const listed = await env.R2_BUCKET.list({ prefix: REPAIR_PREFIX });
    if (listed.objects.length > 0) await env.R2_BUCKET.delete(listed.objects.map((o) => o.key));
    await env.R2_BUCKET.delete(REPAIR_CURSOR_KEY);
    await env.R2_BUCKET.put(PACKAGES_META_KEY, "{}");
    await env.AUTH.put(SCHEMA_VERSION_KEY, "5");
    await env.AUTH.delete(MIGRATE6_CURSOR_KEY);
  });

  it("queues a repair of every composer and cargo package", async () => {
    const packages: [Eco, string][] = [
      ["composer", "m6/app"],
      ["composer", "m6/lib"],
      ["cargo", "m6-core"],
      ["npm", "@m6/sdk"],
      ["generic", "m6-tool"],
    ];
    for (const [eco, name] of packages) await addPackageToMeta(env, eco, name, entry);

    expect((await runMigrations(withUrl, { now: () => NOW.getTime() })).ran).toEqual([6]);

    const found = (await markers()).map((m) => `${String(m.eco)} ${String(m.name)}`).sort();
    expect(found).toEqual(["cargo m6-core", "composer m6/app", "composer m6/lib"]);
    for (const marker of await markers()) {
      expect(marker).toMatchObject({ publicUrl: BASE, indexKeys: [], at: "2026-12-01T08:00:00Z" });
    }
    expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBe("6");
  });

  it("continues after the last whole chunk when a run is cut short", async () => {
    // Composer names first in the meta, so the order cannot come from the stored order.
    const names = Array.from(
      { length: MIGRATE6_CHUNK + 20 },
      (_, i) => `m6/p${String(i).padStart(4, "0")}`,
    );
    const composer = Object.fromEntries(names.map((n) => [n, entry]));
    await env.R2_BUCKET.put(
      PACKAGES_META_KEY,
      JSON.stringify({ composer, cargo: { "m6-crate": entry } }),
    );
    // The order: every cargo package, then every composer package, by name.
    const order = ["cargo m6-crate", ...names.map((n) => `composer ${n}`)];

    // The put of the marker after the first whole chunk and one more fails.
    let puts = 0;
    const bucket = new Proxy(env.R2_BUCKET, {
      get(target, prop) {
        const value: unknown = Reflect.get(target, prop, target);
        if (prop !== "put" || typeof value !== "function") {
          return typeof value === "function" ? value.bind(target) : value;
        }
        return (key: string, ...rest: unknown[]) => {
          if (key.startsWith(REPAIR_PREFIX) && ++puts === MIGRATE6_CHUNK + 2) {
            throw new Error("subrequest limit");
          }
          return Reflect.apply(value, target, [key, ...rest]) as unknown;
        };
      },
    });
    await expect(
      runMigrations({ ...withUrl, R2_BUCKET: bucket }, { now: () => NOW.getTime() }),
    ).rejects.toThrow("subrequest limit");
    expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBe("5");
    expect(await env.AUTH.get(MIGRATE6_CURSOR_KEY)).toBe(
      `composer/${names[MIGRATE6_CHUNK - 2] ?? ""}`,
    );

    expect((await runMigrations(withUrl, { now: () => NOW.getTime() })).ran).toEqual([6]);

    const counts = new Map<string, number>();
    for (const m of await markers()) {
      const id = `${String(m.eco)} ${String(m.name)}`;
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    // Only the package after the cursor, written before the failure, was written twice.
    expect(order.map((id) => counts.get(id))).toEqual(
      order.map((_, i) => (i === MIGRATE6_CHUNK ? 2 : 1)),
    );
    expect(counts.size).toBe(order.length);
    expect(await env.AUTH.get(MIGRATE6_CURSOR_KEY)).toBeNull();
    expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBe("6");
  });

  it("writes nothing for an empty registry", async () => {
    expect((await runMigrations(withUrl, { now: () => NOW.getTime() })).ran).toEqual([6]);
    expect(await markers()).toEqual([]);
    expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBe("6");
  });

  it("writes nothing without PUBLIC_URL, which the markers need", async () => {
    await addPackageToMeta(env, "composer", "m6/nourl", entry);
    expect((await runMigrations(env, { now: () => NOW.getTime() })).ran).toEqual([6]);
    expect(await markers()).toEqual([]);
  });

  it("lets the hourly repair rebuild the indexes", async () => {
    const manifests: Manifest[] = [
      {
        eco: "composer",
        name: "m6/rebuilt",
        version: "1.0.0",
        files: [{ name: "a.zip", size: 1, sha256: "a".repeat(64), role: "archive" }],
        published: "2026-10-28T10:12:00Z",
        publishedBy: "ci-acme",
        yanked: false,
        native: { name: "m6/rebuilt" },
      },
      {
        eco: "cargo",
        name: "m6-rebuilt",
        version: "1.0.0",
        files: [{ name: "m6-rebuilt-1.0.0.crate", size: 1, sha256: "b".repeat(64) }],
        published: "2026-10-28T10:12:00Z",
        publishedBy: "ci-acme",
        yanked: false,
        native: { deps: [], features: {} },
      },
    ];
    const expected = [];
    for (const m of manifests) {
      await writeManifest(env, m);
      await addPackageToMeta(env, m.eco, m.name, entry);
      const adapter = getAdapter(env, m.eco);
      if (adapter === null) throw new Error(m.eco);
      for (const file of adapter.buildIndex(m.name, [m], { publicUrl: BASE })) {
        // The index as an older Worker wrote it: stale.
        await env.R2_BUCKET.put(file.key, "stale");
        expected.push(file);
      }
    }
    expect(expected.length).toBeGreaterThanOrEqual(2);

    await runMigrations(withUrl, { now: () => NOW.getTime() });
    expect(await repairPackages(withUrl, NOW)).toBe(2);

    for (const file of expected) expect((await readIndex(env, file.key))?.body).toBe(file.body);
    expect(await markers()).toEqual([]);
  });
});
