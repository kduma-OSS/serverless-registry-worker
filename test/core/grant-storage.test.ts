/**
 * How grants sit in KV and how the three read funnels treat them (docs/spec.md, "Grants"): a
 * value without the `grantSyntax` marker is a 0.5.0 value translated in memory (narrowed grants
 * reported, unsupported ones inactive), a marked value is read as stored, and every writer keeps
 * the marker and the issues.
 */

import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { ADAPTERS } from "../../src/adapters/index";
import { addSecret, expireSecret, updateGrants, updateSecret } from "../../src/core/admin";
import {
  clearCredentialCache,
  type AuthRecordEntry,
  getCredential,
  listCredentials,
  putCredential,
  writeCredential,
  type CredentialRecord,
} from "../../src/core/auth";
import { cleanup } from "../../src/core/cron";
import { isAllowed, type Grant } from "../../src/core/grants";
import type { MigrationIssue } from "../../src/core/grantMigration";
import {
  addPublicGrant,
  PUBLIC_ACCESS_KEY,
  PUBLIC_REPOSITORIES_KEY,
  readPublicAccess,
  readPublicGrants,
  readPublicRepositories,
  resetPublicCache,
  resetPublicRepositoriesCache,
  writePublicGrants,
  writePublicRepositories,
} from "../../src/core/public";
import { reconcileMigrationIssues } from "../../src/core/grantStorage";
import { recordOf } from "../records";

let counter = 0;
const unique = (prefix: string) => `${prefix}${++counter}`;

const KEY_ENTRY: AuthRecordEntry = {
  type: "key",
  hash: "sha256:" + "a".repeat(64),
  created: "2026-01-01T00:00:00Z",
  expires: null,
};

/** One 0.5.0 grant of each kind: equivalent, narrowed and unsupported. */
const LEGACY_READ = [
  { eco: "npm", package: "@acme/a", versions: "^2.0" },
  { eco: "nuget", package: "Acme.Core", versions: "[1.0,2.0)" },
  { eco: "composer", package: "acme/c", versions: "!=1.5.0" },
  { eco: "npm", package: "@acme/all", versions: "*" },
];

async function putRaw(project: string, value: unknown): Promise<void> {
  clearCredentialCache();
  await env.AUTH.put(`cred:${project}`, JSON.stringify(value));
}

const storedCredential = async (project: string) =>
  (await env.AUTH.get(`cred:${project}`, "json")) as Record<string, unknown>;

beforeEach(() => {
  clearCredentialCache();
  resetPublicCache();
  resetPublicRepositoriesCache();
});

describe("credential records without the marker (0.5.0)", () => {
  it("read as translated active grants plus issues; unsupported grants are inactive", async () => {
    const project = unique("legacy-");
    await putRaw(project, {
      project,
      roles: ["read", "publish"],
      auth: [KEY_ENTRY],
      grants: {
        read: LEGACY_READ,
        publish: [{ eco: "cargo", package: "acme-core", versions: ">=1.4, <2" }],
        yank: [],
        delete: [],
      },
    });
    const record = await getCredential(env, project);
    expect(record?.grants.read).toEqual([
      { eco: "npm", package: "@acme/a", versions: "2.*", transitive: true },
      { eco: "nuget", package: "Acme.Core", versions: ">=1.0 <2.0", transitive: true },
      { eco: "npm", package: "@acme/all", versions: "*", transitive: true },
    ]);
    expect(record?.grants.publish).toEqual([
      { eco: "cargo", package: "acme-core", versions: ">=1.4.0 <2.0.0", transitive: true },
    ]);
    expect(record?.migrationIssues.map((i) => [i.id, i.role, i.status])).toEqual([
      ["read-1", "read", "narrowed"],
      ["read-2", "read", "unsupported"],
    ]);
    const narrowed = record?.migrationIssues[0] as MigrationIssue;
    expect(narrowed.original).toEqual({
      eco: "nuget",
      package: "Acme.Core",
      versions: "[1.0,2.0)",
    });
    expect(narrowed.result).toEqual({
      eco: "nuget",
      package: "Acme.Core",
      versions: ">=1.0 <2.0",
      transitive: true,
    });
    expect(narrowed.reason).not.toBe("");
    const inactive = record?.migrationIssues[1] as MigrationIssue;
    expect(inactive.result).toBeNull();
    expect(inactive.original.versions).toBe("!=1.5.0");
  });

  it("never lets an inactive grant authorize, list or open anything", async () => {
    const project = unique("inactive-");
    await putRaw(project, {
      project,
      roles: ["read"],
      auth: [KEY_ENTRY],
      grants: {
        read: [{ eco: "composer", package: "acme/c", versions: "!=1.5.0" }],
        publish: [],
        yank: [],
        delete: [],
      },
    });
    const record = await getCredential(env, project);
    expect(record?.grants.read).toEqual([]);
    expect(record?.migrationIssues).toHaveLength(1);
    for (const version of ["1.0.0", "1.4.0", "1.5.0", "1.6.0", "2.0.0-beta.1"]) {
      expect(
        isAllowed(record?.grants.read ?? [], "composer", "acme/c", version, ADAPTERS.composer),
      ).toBe(false);
    }
  });

  it("reads the flat-list legacy shape too, with the issue ids of that list", async () => {
    const project = unique("flat-");
    await putRaw(project, {
      project,
      kind: "read",
      auth: [KEY_ENTRY],
      grants: [
        { eco: "npm", package: "@acme/a", versions: "~1.2.3" },
        { eco: "npm", package: "@acme/b", versions: "not a range" },
      ],
    });
    const record = await getCredential(env, project);
    expect(record?.grants.read.map((g) => g.versions)).toEqual([">=1.2.3 <1.3.0"]);
    expect(record?.migrationIssues.map((i) => [i.id, i.status])).toEqual([
      ["read-1", "unsupported"],
    ]);
    expect(record?.migrationIssues[0]?.reason).toContain("did not parse");
  });

  it("leaves malformed grants out without shifting the ids of the others", async () => {
    const project = unique("odd-");
    await putRaw(project, {
      project,
      roles: ["read"],
      auth: [KEY_ENTRY],
      grants: {
        read: [
          null,
          { eco: "nope", package: "x", versions: "*" },
          { eco: "npm", package: "@a/b", versions: "!=1.0.0" },
        ],
        publish: [],
        yank: [],
        delete: [],
      },
    });
    const record = await getCredential(env, project);
    expect(record?.grants.read).toEqual([]);
    expect(record?.migrationIssues.map((i) => i.id)).toEqual(["read-2"]);
  });

  it("reads without deprecate grants, which 0.5.0 did not have", async () => {
    const project = unique("no-deprecate-");
    await putRaw(project, {
      project,
      roles: ["yank"],
      auth: [KEY_ENTRY],
      grants: { read: [], publish: [], yank: LEGACY_READ, delete: [] },
    });
    const record = await getCredential(env, project);
    expect(record?.grants.deprecate).toEqual([]);
    expect(record?.grants.yank).toHaveLength(3);
  });

  it("is translated again, identically, on every read (nothing is written by a read)", async () => {
    const project = unique("readonly-");
    const raw = {
      project,
      roles: ["read"],
      auth: [KEY_ENTRY],
      grants: { read: LEGACY_READ, publish: [], yank: [], delete: [] },
    };
    await putRaw(project, raw);
    const first = await getCredential(env, project, { fresh: true });
    const second = await getCredential(env, project, { fresh: true });
    expect(second).toEqual(first);
    expect(await storedCredential(project)).toEqual(raw);
  });
});

describe("credential records with the marker", () => {
  it("are read as stored, never translated", async () => {
    const project = unique("marked-");
    // Native npm would not parse `1.2.0-*`; in the shared syntax it is a prerelease pattern.
    const grants = [
      { eco: "npm", package: "@acme/a", versions: "1.2.0-* || =1.2.0", transitive: false },
      { eco: "npm", package: "@acme/b", versions: ">=1.0.0 <2.0.0 @pre", transitive: true },
    ];
    await putRaw(project, {
      project,
      roles: ["read"],
      auth: [KEY_ENTRY],
      grants: { read: grants, publish: [], yank: [], delete: [] },
      grantSyntax: 2,
    });
    const record = await getCredential(env, project);
    expect(record?.grants.read).toEqual(grants);
    expect(record?.migrationIssues).toEqual([]);
  });

  it("carry their issues, and an unreadable issue is dropped", async () => {
    const project = unique("issues-");
    const issue: MigrationIssue = {
      id: "read-0",
      role: "read",
      status: "unsupported",
      original: { eco: "composer", package: "acme/c", versions: "!=1.5.0" },
      result: null,
      reason: "`!=` cannot be expressed",
    };
    await putRaw(project, {
      project,
      roles: ["read"],
      auth: [KEY_ENTRY],
      grants: { read: [], publish: [], yank: [], delete: [] },
      grantSyntax: 2,
      migrationIssues: [issue, { id: 7 }, "x"],
    });
    expect((await getCredential(env, project))?.migrationIssues).toEqual([issue]);
  });

  it("are written by putCredential: always marked, issues only when there are any", async () => {
    const project = unique("writer-");
    const record = recordOf(project, "read", [KEY_ENTRY]);
    await putCredential(env, record);
    expect(await storedCredential(project)).toEqual({
      project,
      roles: ["read"],
      auth: [KEY_ENTRY],
      grants: { read: [], publish: [], yank: [], delete: [], deprecate: [] },
      grantSyntax: 2,
    });
    const issue: MigrationIssue = {
      id: "read-0",
      role: "read",
      status: "unsupported",
      original: { eco: "npm", package: "x", versions: "!=1.0.0" },
      result: null,
      reason: "r",
    };
    await putCredential(env, { ...record, migrationIssues: [issue] });
    expect((await storedCredential(project)).migrationIssues).toEqual([issue]);
    expect((await getCredential(env, project))?.migrationIssues).toEqual([issue]);
  });

  it("make a legacy record a new-format one on its next write, with the same grants", async () => {
    const project = unique("rewrite-");
    await putRaw(project, {
      project,
      roles: ["read"],
      auth: [KEY_ENTRY],
      grants: { read: LEGACY_READ, publish: [], yank: [], delete: [] },
    });
    const before = await getCredential(env, project, { fresh: true });
    await writeCredential(env, before, before as CredentialRecord);
    const stored = await storedCredential(project);
    expect(stored.grantSyntax).toBe(2);
    expect((stored.grants as { read: Grant[] }).read.map((g) => g.versions)).toEqual([
      "2.*",
      ">=1.0 <2.0",
      "*",
    ]);
    const after = await getCredential(env, project, { fresh: true });
    expect(after).toEqual(before);
    expect(await listCredentials(env)).toContainEqual(after);
  });
});

describe("migration issues survive the other writers of a credential", () => {
  const issue: MigrationIssue = {
    id: "read-4",
    role: "read",
    status: "unsupported",
    original: { eco: "composer", package: "acme/c", versions: "!=1.5.0" },
    result: null,
    reason: "`!=` cannot be expressed",
  };
  const NOW = new Date("2026-10-28T10:00:00Z");

  async function withIssue(project: string, auth = [KEY_ENTRY]): Promise<void> {
    await putCredential(env, { ...recordOf(project, "read", auth), migrationIssues: [issue] });
  }

  const issuesOf = async (project: string) =>
    (await storedCredential(project)).migrationIssues as MigrationIssue[] | undefined;

  it("secret edits (add, update, expire)", async () => {
    const project = unique("secrets-");
    await withIssue(project);
    const added = await addSecret(env, project, { type: "key" }, NOW);
    expect(await issuesOf(project)).toEqual([issue]);
    await updateSecret(env, project, added.secret.id, { description: "ci" }, NOW);
    expect(await issuesOf(project)).toEqual([issue]);
    await expireSecret(env, project, added.secret.id, {}, NOW);
    expect(await issuesOf(project)).toEqual([issue]);
    expect((await storedCredential(project)).grantSyntax).toBe(2);
  });

  it("a roles and include_public change", async () => {
    const project = unique("roles-");
    await withIssue(project);
    await updateGrants(env, project, { include_public: true });
    expect(await issuesOf(project)).toEqual([issue]);
  });

  it("the hourly cleanup of expired secrets", async () => {
    const project = unique("cron-");
    const expired = {
      ...KEY_ENTRY,
      hash: "sha256:" + "b".repeat(64),
      expires: "2026-01-02T00:00:00Z",
    };
    await withIssue(project, [KEY_ENTRY, expired]);
    const result = await cleanup(env, NOW);
    expect(result.expiredSecrets).toBeGreaterThanOrEqual(1);
    expect((await getCredential(env, project, { fresh: true }))?.auth).toHaveLength(1);
    expect(await issuesOf(project)).toEqual([issue]);
  });
});

describe("public-access", () => {
  const read = async () => readPublicAccess(env, { fresh: true });

  async function putPublic(value: unknown): Promise<void> {
    resetPublicCache();
    await env.AUTH.put(PUBLIC_ACCESS_KEY, JSON.stringify(value));
  }

  it("translates a 0.5.0 value from the raw list, keeping what 0.5.0 would have dropped as issues", async () => {
    await putPublic({
      grants: [
        { eco: "npm", package: "@acme/a", versions: "^1.2" },
        { eco: "npm", package: "@acme/b", versions: "not a range" },
        { eco: "nuget", package: "Acme.Core", versions: "[1.0,2.0)", transitive: true },
        { eco: "nope", package: "x" },
        { eco: "npm", package: "@acme/c" },
      ],
    });
    const access = await read();
    expect(access.grants).toEqual([
      { eco: "npm", package: "@acme/a", versions: ">=1.2.0 <2.0.0", transitive: false },
      { eco: "nuget", package: "Acme.Core", versions: ">=1.0 <2.0", transitive: true },
      { eco: "npm", package: "@acme/c", versions: "*", transitive: false },
    ]);
    expect(access.migrationIssues.map((i) => [i.id, i.status])).toEqual([
      ["read-1", "unsupported"],
      ["read-2", "narrowed"],
    ]);
    expect((await readPublicGrants(env, { fresh: true })).map((g) => g.package)).toEqual([
      "@acme/a",
      "Acme.Core",
      "@acme/c",
    ]);
  });

  it("reads a marked value as stored and drops a marked grant that fails the new validation", async () => {
    await putPublic({
      grants: [
        { eco: "npm", package: "@acme/a", versions: "1.2.0-* || =1.2.0" },
        { eco: "npm", package: "@acme/b", versions: "^1.2" },
        { eco: "npm", package: "@acme/c", versions: "1.2.3" },
      ],
      grantSyntax: 2,
    });
    expect((await read()).grants).toEqual([
      { eco: "npm", package: "@acme/a", versions: "1.2.0-* || =1.2.0", transitive: false },
    ]);
  });

  it("an all-inactive 0.5.0 list reads as public access off, issues kept", async () => {
    await putPublic({ grants: [{ eco: "composer", package: "acme/c", versions: "!=1.5.0" }] });
    const access = await read();
    expect(access.grants).toEqual([]);
    expect(access.migrationIssues).toHaveLength(1);
  });

  it("is written marked, with the issues it had", async () => {
    await putPublic({ grants: [{ eco: "composer", package: "acme/c", versions: "!=1.5.0" }] });
    const before = await read();
    await addPublicGrant(env, "npm", "@acme/dep", "1.*");
    expect(await env.AUTH.get(PUBLIC_ACCESS_KEY, "json")).toEqual({
      grants: [
        { eco: "npm", package: "@acme/dep", versions: "1.*", transitive: false, dependency: true },
      ],
      grantSyntax: 2,
      migrationIssues: before.migrationIssues,
    });
    // A plain write keeps the issues unless it is told otherwise.
    await writePublicGrants(env, []);
    expect(
      ((await env.AUTH.get(PUBLIC_ACCESS_KEY, "json")) as { migrationIssues: unknown[] })
        .migrationIssues,
    ).toHaveLength(1);
    await writePublicGrants(env, [], Date.now(), []);
    expect(await env.AUTH.get(PUBLIC_ACCESS_KEY, "json")).toEqual({ grants: [], grantSyntax: 2 });
  });
});

describe("public-repositories", () => {
  const legacyRepos = {
    repositories: [
      {
        id: "docs",
        name: "Docs",
        hosts: ["docs.example.com"],
        grants: [
          { eco: "nuget", package: "Acme.Docs", versions: "[1.0,2.0)" },
          { eco: "composer", package: "acme/c", versions: "!=1.5.0" },
        ],
      },
      {
        id: "sdk",
        hosts: ["sdk.example.com"],
        grants: [{ eco: "npm", package: "@acme/sdk", versions: "~1.2.3" }],
      },
    ],
  };

  it("translates a 0.5.0 value with the issues of each repository", async () => {
    resetPublicRepositoriesCache();
    await env.AUTH.put(PUBLIC_REPOSITORIES_KEY, JSON.stringify(legacyRepos));
    const [docs, sdk] = await readPublicRepositories(env, { fresh: true });
    expect(docs?.grants.map((g) => g.versions)).toEqual([">=1.0 <2.0"]);
    expect(docs?.migrationIssues.map((i) => [i.id, i.status])).toEqual([
      ["read-0", "narrowed"],
      ["read-1", "unsupported"],
    ]);
    expect(sdk?.grants.map((g) => g.versions)).toEqual([">=1.2.3 <1.3.0"]);
    expect(sdk?.migrationIssues).toEqual([]);
  });

  it("writes the marker on the container and the issues per repository", async () => {
    resetPublicRepositoriesCache();
    await env.AUTH.put(PUBLIC_REPOSITORIES_KEY, JSON.stringify(legacyRepos));
    const repositories = await readPublicRepositories(env, { fresh: true });
    await writePublicRepositories(env, repositories);
    const stored = (await env.AUTH.get(PUBLIC_REPOSITORIES_KEY, "json")) as {
      grantSyntax: number;
      repositories: { id: string; migrationIssues?: unknown[] }[];
    };
    expect(stored.grantSyntax).toBe(2);
    expect(stored.repositories.map((r) => [r.id, r.migrationIssues?.length])).toEqual([
      ["docs", 2],
      ["sdk", undefined],
    ]);
    expect(await readPublicRepositories(env, { fresh: true })).toEqual(repositories);
  });

  it("reads a marked value as stored and drops marked grants that fail the new validation", async () => {
    resetPublicRepositoriesCache();
    await env.AUTH.put(
      PUBLIC_REPOSITORIES_KEY,
      JSON.stringify({
        repositories: [
          {
            id: "docs",
            hosts: ["docs.example.com"],
            grants: [
              { eco: "npm", package: "@a/b", versions: "2.0.0-rc.*" },
              { eco: "npm", package: "@a/c", versions: "^2.0" },
            ],
          },
        ],
        grantSyntax: 2,
      }),
    );
    const [docs] = await readPublicRepositories(env, { fresh: true });
    expect(docs?.grants.map((g) => g.package)).toEqual(["@a/b"]);
  });
});

describe("reconcileMigrationIssues", () => {
  const result = { eco: "npm", package: "x", versions: ">=1.0", transitive: true } as Grant;
  const narrowed: MigrationIssue = {
    id: "publish-0",
    role: "publish",
    status: "narrowed",
    original: { eco: "npm", package: "x", versions: "^1.0" },
    result,
    reason: "narrowed",
  };

  const unsupported: MigrationIssue = {
    ...narrowed,
    id: "publish-1",
    status: "unsupported",
    result: null,
  };

  it("drops every issue of a role absent from the active lists", () => {
    expect(reconcileMigrationIssues([narrowed, unsupported], { read: [] })).toEqual([]);
  });

  it("keeps the unsupported issue of a held role and drops a narrowed one that lost its result", () => {
    expect(reconcileMigrationIssues([narrowed, unsupported], { publish: [] })).toEqual([
      unsupported,
    ]);
    expect(reconcileMigrationIssues([narrowed, unsupported], { publish: [result] })).toEqual([
      narrowed,
      unsupported,
    ]);
  });

  it("drops a resolved issue of a held role", () => {
    expect(
      reconcileMigrationIssues([narrowed, unsupported], { publish: [result] }, ["publish-1"]),
    ).toEqual([narrowed]);
  });

  it("a removed role keeps neither grants nor issues when it is added back", async () => {
    await env.AUTH.put(
      "cred:lifecycle",
      JSON.stringify({
        project: "lifecycle",
        roles: ["read", "publish"],
        auth: [],
        grants: {
          read: [{ eco: "maven", package: "org:sdk", versions: "[1.0,2.0)" }],
          publish: [],
        },
      }),
    );
    const removed = await updateGrants(env, "lifecycle", { roles: ["publish"] });
    expect(removed.read_grants).toEqual([]);
    expect(removed.migrationIssues).toEqual([]);
    const added = await updateGrants(env, "lifecycle", { roles: ["read", "publish"] });
    expect(added.read_grants).toEqual([]);
    expect(added.migrationIssues).toEqual([]);
  });
});
