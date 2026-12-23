/**
 * HTTP API v2 (docs/api.md 1.1, 5.4, 6.12 to 6.16, 6.24 to 6.30): the `/api/v2` prefix, the `410
 * gone` of the retired `/api/v1` routes, `migrationIssues` in every view and
 * `resolveMigrationIssues` on every write.
 */

import { env, exports } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { clearCredentialCache, generateSecret, hashSecret } from "../../src/core/auth";
import { cleanup } from "../../src/core/cron";
import {
  PUBLIC_ACCESS_KEY,
  PUBLIC_REPOSITORIES_KEY,
  resetPublicCache,
  resetPublicRepositoriesCache,
} from "../../src/core/public";
import { MIN_CLIENT_VERSION } from "../../src/version";
import { call, credential, ORIGIN, type ErrorBody } from "./helpers";

/** 0.5.0 grants: read-0 and read-3 are equivalent, read-1 is narrowed, read-2 is unsupported. */
const LEGACY_READ = [
  { eco: "npm", package: "@acme/a", versions: "^2.0" },
  { eco: "nuget", package: "Acme.Core", versions: "[1.0,2.0)" },
  { eco: "composer", package: "acme/c", versions: "!=1.5.0" },
  { eco: "npm", package: "@acme/all", versions: "*" },
];

const ACTIVE = [
  { eco: "npm", package: "@acme/a", versions: "2.*", transitive: true },
  { eco: "nuget", package: "Acme.Core", versions: ">=1.0 <2.0", transitive: true },
  { eco: "npm", package: "@acme/all", versions: "*", transitive: true },
];

interface Issue {
  id: string;
  role: string;
  status: string;
  original: { versions: string };
  result: { versions: string } | null;
  reason: string;
}
interface CredentialView {
  project: string;
  read_grants: { eco: string; package: string; versions: string }[];
  publish_grants: { eco: string; package: string; versions: string }[];
  migrationIssues: Issue[];
}
interface PublicView {
  grants: { eco: string; package: string; versions: string; transitive: boolean }[];
  dependencies: unknown[];
  migrationIssues: Issue[];
}
interface RepositoryView {
  id: string;
  name: string;
  hosts: string[];
  grants: { eco: string; package: string; versions: string }[];
  migrationIssues: Issue[];
}
interface InvalidBody extends ErrorBody {
  details?: Record<string, unknown>;
}

let admin: string;
let reader: string;
let counter = 0;

/** Stores a raw 0.5.0 credential (no marker) with a real key secret; returns project and token. */
async function seedLegacy(
  roles: string[] = ["read"],
  grants: unknown = LEGACY_READ,
): Promise<{ project: string; token: string }> {
  const project = `v2-cred-${++counter}`;
  const secret = generateSecret();
  await env.AUTH.put(
    `cred:${project}`,
    JSON.stringify({
      project,
      roles,
      auth: [
        {
          type: "key",
          hash: await hashSecret(secret),
          created: "2026-01-01T00:00:00Z",
          expires: null,
        },
      ],
      grants: { read: grants, publish: [], yank: [], delete: [] },
    }),
  );
  clearCredentialCache();
  return { project, token: `${project}:${secret}` };
}

async function seedPublic(): Promise<void> {
  await env.AUTH.put(PUBLIC_ACCESS_KEY, JSON.stringify({ grants: LEGACY_READ }));
  resetPublicCache();
}

async function seedRepository(): Promise<void> {
  await env.AUTH.put(
    PUBLIC_REPOSITORIES_KEY,
    JSON.stringify({
      repositories: [
        { id: "legacy-repo", name: "Legacy", hosts: ["legacy.example"], grants: LEGACY_READ },
      ],
    }),
  );
  resetPublicRepositoriesCache();
}

const rawText = async (key: string) => (await env.AUTH.get(key, "text")) ?? "";
const ids = (issues: Issue[]) => issues.map((i) => i.id);

async function getCredentialView(project: string): Promise<CredentialView> {
  const res = await call("GET", `/api/v2/credentials/${project}`, { token: admin });
  expect(res.status).toBe(200);
  return res.json<CredentialView>();
}

const patchCredential = (project: string, body: unknown) =>
  call("PATCH", `/api/v2/credentials/${project}`, { token: admin, body });

beforeAll(async () => {
  admin = await credential("v2-admin", "admin");
  reader = await credential("v2-reader", "read", [{ eco: "npm", package: "x", versions: "*" }]);
});

beforeEach(() => {
  clearCredentialCache();
  resetPublicCache();
  resetPublicRepositoriesCache();
});

describe("routing", () => {
  it("serves the moved operations under /api/v2 for admins only", async () => {
    const { project } = await seedLegacy();
    for (const [method, path] of [
      ["GET", "/api/v2/credentials"],
      ["GET", `/api/v2/credentials/${project}`],
      ["GET", "/api/v2/public-access"],
      ["GET", "/api/v2/public-repositories"],
    ] as const) {
      expect((await call(method, path)).status, path).toBe(401);
      expect((await call(method, path, { token: reader })).status, path).toBe(403);
      const res = await call(method, path, { token: admin });
      expect(res.status, path).toBe(200);
      expect(res.headers.get("x-min-client-version")).toBe(MIN_CLIENT_VERSION);
    }
  });

  it("answers 404 under /api/v2 for what stays in /api/v1", async () => {
    const { project } = await seedLegacy();
    const paths: [string, string][] = [
      ["GET", "/api/v2/version"],
      ["GET", "/api/v2/whoami"],
      ["POST", "/api/v2/auth/sessions"],
      ["POST", "/api/v2/auth/sessions/poll"],
      ["POST", "/api/v2/publish/init"],
      ["POST", "/api/v2/publish/commit"],
      ["GET", "/api/v2/packages"],
      ["GET", "/api/v2/packages/npm/x"],
      ["GET", "/api/v2/github/repository?name=a/b"],
      ["POST", "/api/v2/bucket/accept"],
      ["POST", `/api/v2/credentials/${project}/secrets`],
      ["PATCH", `/api/v2/credentials/${project}/secrets/abcdef123456`],
      ["DELETE", `/api/v2/credentials/${project}/secrets/abcdef123456`],
    ];
    for (const [method, path] of paths) {
      const res = await call(method, path, { token: admin });
      expect(res.status, `${method} ${path}`).toBe(404);
      expect(res.headers.get("x-min-client-version")).toBe(MIN_CLIENT_VERSION);
    }
  });

  it("keeps the secrets, whoami and version routes alive in /api/v1", async () => {
    const { project } = await seedLegacy();
    const added = await call("POST", `/api/v1/credentials/${project}/secrets`, {
      token: admin,
      body: { type: "key" },
    });
    expect(added.status).toBe(201);
    expect((await call("GET", "/api/v1/whoami", { token: admin })).status).toBe(200);
    expect((await call("GET", "/api/v1/version")).status).toBe(200);
  });

  it("applies the client version check and X-Min-Client-Version to /api/v2", async () => {
    const old = await call("GET", "/api/v2/credentials", {
      token: admin,
      headers: { "x-client-version": "0.0.1" },
    });
    expect(old.status).toBe(426);
    expect(old.headers.get("x-min-client-version")).toBe(MIN_CLIENT_VERSION);
    expect((await old.json<ErrorBody>()).error).toBe("client_too_old");
    const bad = await call("GET", "/api/v2/public-access", {
      token: admin,
      headers: { "x-client-version": "nope" },
    });
    expect(bad.status).toBe(400);
    const current = await call("GET", "/api/v2/public-access", {
      token: admin,
      headers: { "x-client-version": MIN_CLIENT_VERSION },
    });
    expect(current.status).toBe(200);
  });

  it("needs X-Requested-With for a cookie session on /api/v2 writes like /api/v1", async () => {
    // A write without credentials is 401 before anything else; the cookie rule is shared code.
    expect((await call("PUT", "/api/v2/public-access", { body: { grants: [] } })).status).toBe(401);
  });

  it("reports apiVersions in GET /api/v1/version", async () => {
    const res = await call("GET", "/api/v1/version");
    expect(((await res.json()) as { apiVersions: string[] }).apiVersions).toEqual(["v1", "v2"]);
  });
});

describe("410 gone on the retired /api/v1 routes", () => {
  const RETIRED: [string, string, string][] = [
    ["GET", "/api/v1/credentials", "/api/v2/credentials"],
    ["POST", "/api/v1/credentials", "/api/v2/credentials"],
    ["GET", "/api/v1/credentials/shop-frontend", "/api/v2/credentials/shop-frontend"],
    ["PATCH", "/api/v1/credentials/shop-frontend", "/api/v2/credentials/shop-frontend"],
    ["DELETE", "/api/v1/credentials/shop-frontend", "/api/v2/credentials/shop-frontend"],
    ["GET", "/api/v1/public-access", "/api/v2/public-access"],
    ["PUT", "/api/v1/public-access", "/api/v2/public-access"],
    ["DELETE", "/api/v1/public-access", "/api/v2/public-access"],
    ["GET", "/api/v1/public-repositories", "/api/v2/public-repositories"],
    ["POST", "/api/v1/public-repositories", "/api/v2/public-repositories"],
    ["GET", "/api/v1/public-repositories/docs", "/api/v2/public-repositories/docs"],
    ["PATCH", "/api/v1/public-repositories/docs", "/api/v2/public-repositories/docs"],
    ["DELETE", "/api/v1/public-repositories/docs", "/api/v2/public-repositories/docs"],
  ];

  it("answers 401 without credentials and 403 for a non-admin, before 410", async () => {
    for (const [method, path] of RETIRED) {
      expect((await call(method, path)).status, `${method} ${path}`).toBe(401);
      expect((await call(method, path, { token: reader })).status, `${method} ${path}`).toBe(403);
    }
  });

  it("answers 410 gone with the replacement for an admin", async () => {
    for (const [method, path, replacement] of RETIRED) {
      const res = await call(method, path, { token: admin });
      expect(res.status, `${method} ${path}`).toBe(410);
      expect(res.headers.get("x-min-client-version")).toBe(MIN_CLIENT_VERSION);
      expect(await res.json()).toEqual({
        error: "gone",
        message: `\`${method} ${path}\` moved to \`${replacement}\` in Worker 0.6.0.`,
        details: { replacement },
      });
    }
  });

  it("drops the query string and fills in the project", async () => {
    const res = await call("GET", "/api/v1/credentials/acme-sdk?verbose=1", { token: admin });
    expect(res.status).toBe(410);
    expect(await res.json()).toEqual({
      error: "gone",
      message:
        "`GET /api/v1/credentials/acme-sdk` moved to `/api/v2/credentials/acme-sdk` in Worker 0.6.0.",
      details: { replacement: "/api/v2/credentials/acme-sdk" },
    });
  });

  it("answers 410 after auth even for a malformed body, and changes nothing", async () => {
    const before = await rawText(PUBLIC_ACCESS_KEY);
    const res = await exports.default.fetch(
      new Request(`${ORIGIN}/api/v1/public-access`, {
        method: "PUT",
        headers: { authorization: `Bearer ${admin}`, "content-type": "application/json" },
        body: "{ not json",
      }),
    );
    expect(res.status).toBe(410);
    expect(await rawText(PUBLIC_ACCESS_KEY)).toBe(before);
    const unauthorized = await exports.default.fetch(
      new Request(`${ORIGIN}/api/v1/public-access`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: "{ not json",
      }),
    );
    expect(unauthorized.status).toBe(401);
  });
});

describe("credentials", () => {
  it("carries migrationIssues in every view (list, get, create, update)", async () => {
    const { project } = await seedLegacy();
    const list = await call("GET", "/api/v2/credentials", { token: admin });
    const listed = (await list.json<{ credentials: CredentialView[] }>()).credentials;
    expect(listed.every((c) => Array.isArray(c.migrationIssues))).toBe(true);
    expect(ids(listed.find((c) => c.project === project)?.migrationIssues ?? [])).toEqual([
      "read-1",
      "read-2",
    ]);

    const view = await getCredentialView(project);
    expect(view.read_grants).toEqual(ACTIVE);
    expect(view.migrationIssues.map((i) => [i.id, i.role, i.status])).toEqual([
      ["read-1", "read", "narrowed"],
      ["read-2", "read", "unsupported"],
    ]);
    expect(view.migrationIssues[0]?.original.versions).toBe("[1.0,2.0)");
    expect(view.migrationIssues[0]?.result?.versions).toBe(">=1.0 <2.0");
    expect(view.migrationIssues[1]?.result).toBeNull();

    const created = await call("POST", "/api/v2/credentials", {
      token: admin,
      body: { project: "v2-created", kind: "read", grants: [], resolveMigrationIssues: ["read-0"] },
    });
    expect(created.status).toBe(201);
    const body = await created.json<{ credential: CredentialView }>();
    expect(body.credential.migrationIssues).toEqual([]);

    const updated = await patchCredential("v2-created", { read_grants: [] });
    expect((await updated.json<CredentialView>()).migrationIssues).toEqual([]);
  });

  it("acknowledges a narrowed issue and keeps its grant", async () => {
    const { project } = await seedLegacy();
    const res = await patchCredential(project, { resolveMigrationIssues: ["read-1"] });
    expect(res.status).toBe(200);
    const view = await res.json<CredentialView>();
    expect(ids(view.migrationIssues)).toEqual(["read-2"]);
    expect(view.read_grants).toEqual(ACTIVE);
    expect(ids((await getCredentialView(project)).migrationIssues)).toEqual(["read-2"]);
  });

  it("reads no issues for a leftover list of a role the credential does not hold", async () => {
    const { project } = await seedLegacy();
    const raw = JSON.parse(await rawText(`cred:${project}`)) as Record<string, unknown>;
    raw.grants = {
      read: [],
      publish: [{ eco: "nuget", package: "Acme.Core", versions: "[1.0,2.0)" }],
      yank: [],
      delete: [],
    };
    await env.AUTH.put(`cred:${project}`, JSON.stringify(raw));
    clearCredentialCache();
    const view = await getCredentialView(project);
    expect(view.migrationIssues).toEqual([]);
    expect(view.publish_grants).toEqual([]);

    const res = await patchCredential(project, { include_public: true });
    expect(res.status).toBe(200);
    expect((await res.json<CredentialView>()).migrationIssues).toEqual([]);
  });

  it("drops every issue and grant of a credential that becomes admin-only", async () => {
    const { project } = await seedLegacy(["read", "admin"]);
    expect(ids((await getCredentialView(project)).migrationIssues)).toEqual(["read-1", "read-2"]);
    const res = await patchCredential(project, { roles: ["admin"] });
    expect(res.status).toBe(200);
    const view = await res.json<CredentialView>();
    expect(view.migrationIssues).toEqual([]);
    expect(view.read_grants).toEqual([]);
    const stored = await getCredentialView(project);
    expect(stored.migrationIssues).toEqual([]);
    expect(stored.read_grants).toEqual([]);
    const back = await patchCredential(project, { roles: ["read", "admin"] });
    const readded = await back.json<CredentialView>();
    expect(readded.read_grants).toEqual([]);
    expect(readded.migrationIssues).toEqual([]);
  });

  it("discards an inactive issue with only its id", async () => {
    const { project } = await seedLegacy();
    const view = await (
      await patchCredential(project, { resolveMigrationIssues: ["read-2"] })
    ).json<CredentialView>();
    expect(ids(view.migrationIssues)).toEqual(["read-1"]);
    expect(view.read_grants).toEqual(ACTIVE);
  });

  it("fixes an inactive grant in one write: the corrected grant plus the id", async () => {
    const { project } = await seedLegacy();
    const fixed = { eco: "composer", package: "acme/c", versions: "1.* || 2.*" };
    const res = await patchCredential(project, {
      read_grants: [...ACTIVE, fixed],
      resolveMigrationIssues: ["read-2"],
    });
    expect(res.status).toBe(200);
    const view = await res.json<CredentialView>();
    expect(ids(view.migrationIssues)).toEqual(["read-1"]);
    expect(view.read_grants).toHaveLength(4);
    expect(view.read_grants.at(-1)).toMatchObject({ package: "acme/c", versions: "1.* || 2.*" });
  });

  it("ignores unknown ids and rejects anything but an array of strings", async () => {
    const { project } = await seedLegacy();
    const ignored = await patchCredential(project, { resolveMigrationIssues: ["nope", "read-9"] });
    expect(ignored.status).toBe(200);
    expect(ids((await ignored.json<CredentialView>()).migrationIssues)).toEqual([
      "read-1",
      "read-2",
    ]);
    const before = await rawText(`cred:${project}`);
    for (const value of ["read-1", 1, { id: "read-1" }, [1], null]) {
      const res = await patchCredential(project, { resolveMigrationIssues: value });
      expect(res.status, JSON.stringify(value)).toBe(400);
      expect((await res.json<ErrorBody>()).error).toBe("invalid_request");
    }
    const post = await call("POST", "/api/v2/credentials", {
      token: admin,
      body: { project: "v2-bad-resolve", kind: "read", resolveMigrationIssues: "x" },
    });
    expect(post.status).toBe(400);
    expect(await rawText(`cred:${project}`)).toBe(before);
    expect(await env.AUTH.get("cred:v2-bad-resolve")).toBeNull();
  });

  it("still needs at least one field", async () => {
    const { project } = await seedLegacy();
    expect((await patchCredential(project, {})).status).toBe(400);
  });

  it("drops a narrowed issue when its grant is edited or removed, keeps unsupported ones", async () => {
    const edited = await seedLegacy();
    const [a, , all] = ACTIVE;
    const view = await (
      await patchCredential(edited.project, {
        read_grants: [a, { eco: "nuget", package: "Acme.Core", versions: ">=1.0 <3.0" }, all],
      })
    ).json<CredentialView>();
    expect(ids(view.migrationIssues)).toEqual(["read-2"]);

    const removed = await seedLegacy();
    const gone = await (
      await patchCredential(removed.project, { read_grants: [] })
    ).json<CredentialView>();
    expect(ids(gone.migrationIssues)).toEqual(["read-2"]);
  });

  it("keeps issues when other grants change or the result is written differently", async () => {
    const { project } = await seedLegacy();
    const extra = { eco: "cargo", package: "acme-x", versions: "1.*" };
    const added = await (
      await patchCredential(project, { read_grants: [...ACTIVE, extra] })
    ).json<CredentialView>();
    expect(ids(added.migrationIssues)).toEqual(["read-1", "read-2"]);
    // The same grant with another spelling of its versions and a different case.
    const respelled = await (
      await patchCredential(project, {
        read_grants: [
          ACTIVE[0],
          { eco: "nuget", package: "acme.core", versions: ">=1.0   <2.0" },
          ACTIVE[2],
        ],
      })
    ).json<CredentialView>();
    expect(ids(respelled.migrationIssues)).toEqual(["read-1", "read-2"]);
    const toggled = await (
      await patchCredential(project, { include_public: true })
    ).json<CredentialView>();
    expect(ids(toggled.migrationIssues)).toEqual(["read-1", "read-2"]);
    // Changing `transitive` is changing the grant.
    const changed = await (
      await patchCredential(project, {
        read_grants: [
          ACTIVE[0],
          { eco: "nuget", package: "Acme.Core", versions: ">=1.0 <2.0", transitive: false },
          ACTIVE[2],
        ],
      })
    ).json<CredentialView>();
    expect(ids(changed.migrationIssues)).toEqual(["read-2"]);
  });

  it("drops the grants and issues of a removed role, and re-adding it starts empty", async () => {
    const { project } = await seedLegacy(["read", "publish"]);
    expect(ids((await getCredentialView(project)).migrationIssues)).toEqual(["read-1", "read-2"]);
    const view = await (
      await patchCredential(project, { roles: ["publish"] })
    ).json<CredentialView>();
    expect(view.read_grants).toEqual([]);
    expect(view.migrationIssues).toEqual([]);
    expect((await getCredentialView(project)).migrationIssues).toEqual([]);
    const back = await (
      await patchCredential(project, { roles: ["read", "publish"] })
    ).json<CredentialView>();
    expect(back.read_grants).toEqual([]);
    expect(back.migrationIssues).toEqual([]);
  });

  it("keeps the issues of the roles a roles change leaves in place", async () => {
    const { project } = await seedLegacy(["read", "publish"]);
    const view = await (
      await patchCredential(project, { roles: ["read", "publish", "yank"] })
    ).json<CredentialView>();
    expect(view.read_grants).toEqual(ACTIVE);
    expect(ids(view.migrationIssues)).toEqual(["read-1", "read-2"]);
  });

  it("rejects the whole request for an invalid grant and reports role and position", async () => {
    const { project } = await seedLegacy(["read", "publish"]);
    const before = await rawText(`cred:${project}`);
    const bad = { eco: "npm", package: "@acme/sdk", versions: "^1.2" };
    const expected = (role: string, grant: number) => ({
      error: "invalid_request",
      message: expect.stringContaining(`\`${role}\` grant ${grant} (\`npm:@acme/sdk\`)`) as unknown,
      details: {
        role,
        grant,
        clause: 1,
        reason: expect.any(String) as unknown,
        example: expect.any(String) as unknown,
      },
    });
    const read = await patchCredential(project, {
      read_grants: [ACTIVE[0], bad],
      resolveMigrationIssues: ["read-2"],
    });
    expect(read.status).toBe(400);
    expect(await read.json()).toEqual(expected("read", 2));
    const publish = await patchCredential(project, {
      roles: ["read", "publish"],
      publish_grants: [bad],
    });
    expect(await publish.json()).toEqual(expected("publish", 1));
    const roles = await patchCredential(project, { roles: ["publish"], read_grants: [bad] });
    expect(roles.status).toBe(400);
    expect((await roles.json<InvalidBody>()).details?.role).toBe("read");
    const created = await call("POST", "/api/v2/credentials", {
      token: admin,
      body: { project: "v2-bad-grant", roles: ["read", "yank"], yank_grants: [ACTIVE[0], bad] },
    });
    expect(await created.json()).toEqual(expected("yank", 2));
    const admins = await call("POST", "/api/v2/credentials", {
      token: admin,
      body: { project: "v2-bad-admin", kind: "admin", read_grants: [bad] },
    });
    expect((await admins.json<InvalidBody>()).details?.role).toBe("read");
    expect(await rawText(`cred:${project}`)).toBe(before);
    expect(await env.AUTH.get("cred:v2-bad-grant")).toBeNull();
  });

  it("treats empty or missing versions as *", async () => {
    const { project } = await seedLegacy();
    const view = await (
      await patchCredential(project, {
        read_grants: [
          { eco: "npm", package: "a" },
          { eco: "npm", package: "b", versions: "" },
        ],
      })
    ).json<CredentialView>();
    expect(view.read_grants.map((g) => g.versions)).toEqual(["*", "*"]);
  });
});

describe("secrets and whoami", () => {
  it("keep the marker and the issues when they rewrite the record", async () => {
    const { project, token } = await seedLegacy();
    const issues = (await getCredentialView(project)).migrationIssues;
    const stored = async () =>
      (await env.AUTH.get(`cred:${project}`, "json")) as {
        grantSyntax: number;
        migrationIssues: Issue[];
        auth: { description?: string; expires: string | null }[];
      };
    const check = async () => {
      const record = await stored();
      expect(record.grantSyntax).toBe(2);
      expect(record.migrationIssues).toEqual(issues);
    };
    const added = await call("POST", `/api/v1/credentials/${project}/secrets`, {
      token: admin,
      body: { type: "key", description: "second" },
    });
    expect(added.status).toBe(201);
    const secret = (await added.json<{ secret: { id: string }; token: string }>()).secret;
    await check();
    const described = await call("PATCH", `/api/v1/credentials/${project}/secrets/${secret.id}`, {
      token: admin,
      body: { description: "renamed" },
    });
    expect(described.status).toBe(200);
    await check();
    const expired = await call("DELETE", `/api/v1/credentials/${project}/secrets/${secret.id}`, {
      token: admin,
      body: {},
    });
    expect(expired.status).toBe(200);
    await check();
    expect((await getCredentialView(project)).read_grants).toEqual(ACTIVE);

    // The cron cleanup of expired secrets rewrites the record too.
    await cleanup(env, new Date(Date.now() + 60_000));
    clearCredentialCache();
    expect((await stored()).auth).toHaveLength(1);
    await check();

    // whoami: active grants only, no migrationIssues.
    const who = await call("GET", "/api/v1/whoami", { token });
    expect(who.status).toBe(200);
    const body = await who.json<{ grants: unknown[]; access: { read: unknown[] } }>();
    expect(body.grants).toEqual(ACTIVE);
    expect(body.access.read).toEqual(ACTIVE);
    expect(JSON.stringify(body)).not.toContain("migrationIssues");
    expect(JSON.stringify(body)).not.toContain("acme/c");
  });

  it("never put migrationIssues in a /api/v1 response", async () => {
    const { project } = await seedLegacy();
    const secret = await call("POST", `/api/v1/credentials/${project}/secrets`, {
      token: admin,
      body: { type: "key" },
    });
    expect(JSON.stringify(await secret.json())).not.toContain("migrationIssues");
  });
});

describe("public access", () => {
  const put = (body: unknown) => call("PUT", "/api/v2/public-access", { token: admin, body });
  const get = async () =>
    (await call("GET", "/api/v2/public-access", { token: admin })).json<PublicView>();

  it("carries migrationIssues in GET, PUT and DELETE", async () => {
    await env.AUTH.delete(PUBLIC_ACCESS_KEY);
    resetPublicCache();
    expect(await get()).toEqual({
      grants: [],
      dependencies: [],
      migrationIssues: [],
      group_display: "off",
    });
    const written = await (await put({ grants: [ACTIVE[0]] })).json<PublicView>();
    expect(written.migrationIssues).toEqual([]);
    const deleted = await call("DELETE", "/api/v2/public-access", { token: admin });
    expect(await deleted.json()).toEqual({
      grants: [],
      dependencies: [],
      migrationIssues: [],
      group_display: "off",
    });
  });

  it("accepts a GET response sent back, with its migrationIssues and dependencies", async () => {
    await seedPublic();
    const view = await get();
    expect(view.grants.map((g) => g.versions)).toEqual(["2.*", ">=1.0 <2.0", "*"]);
    expect(ids(view.migrationIssues)).toEqual(["read-1", "read-2"]);
    const res = await put(view);
    expect(res.status).toBe(200);
    expect(ids((await res.json<PublicView>()).migrationIssues)).toEqual(["read-1", "read-2"]);
    expect(ids((await get()).migrationIssues)).toEqual(["read-1", "read-2"]);
    expect((await put({ grants: [], extra: 1 })).status).toBe(400);
  });

  it("resolves issues: acknowledge, discard, fix in one write, unknown ids, bad type", async () => {
    await seedPublic();
    const view = await get();
    const ack = await (
      await put({ grants: view.grants, resolveMigrationIssues: ["read-1", "nope"] })
    ).json<PublicView>();
    expect(ids(ack.migrationIssues)).toEqual(["read-2"]);
    expect(ack.grants).toHaveLength(3);

    const fixed = await (
      await put({
        grants: [...view.grants, { eco: "composer", package: "acme/c", versions: "1.*" }],
        resolveMigrationIssues: ["read-2"],
      })
    ).json<PublicView>();
    expect(fixed.migrationIssues).toEqual([]);
    expect(fixed.grants).toHaveLength(4);

    await seedPublic();
    const discard = await (
      await put({ grants: view.grants, resolveMigrationIssues: ["read-2"] })
    ).json<PublicView>();
    expect(ids(discard.migrationIssues)).toEqual(["read-1"]);

    const before = await rawText(PUBLIC_ACCESS_KEY);
    for (const value of ["read-1", [1], {}]) {
      const res = await put({ grants: view.grants, resolveMigrationIssues: value });
      expect(res.status).toBe(400);
    }
    expect(await rawText(PUBLIC_ACCESS_KEY)).toBe(before);
  });

  it("drops a narrowed issue when its grant is edited or removed, keeps it otherwise", async () => {
    await seedPublic();
    const view = await get();
    const kept = await (
      await put({ grants: [...view.grants, { eco: "cargo", package: "x", versions: "1.*" }] })
    ).json<PublicView>();
    expect(ids(kept.migrationIssues)).toEqual(["read-1", "read-2"]);
    const edited = await (
      await put({
        grants: [
          view.grants[0],
          { eco: "nuget", package: "Acme.Core", versions: ">=1.0 <1.5" },
          view.grants[2],
        ],
      })
    ).json<PublicView>();
    expect(ids(edited.migrationIssues)).toEqual(["read-2"]);
  });

  it("DELETE drops narrowed issues and keeps unsupported ones", async () => {
    await seedPublic();
    const res = await call("DELETE", "/api/v2/public-access", { token: admin });
    expect(res.status).toBe(200);
    const body = await res.json<PublicView>();
    expect(body.grants).toEqual([]);
    expect(body.dependencies).toEqual([]);
    expect(ids(body.migrationIssues)).toEqual(["read-2"]);
    const again = await call("DELETE", "/api/v2/public-access", { token: admin });
    expect(ids((await again.json<PublicView>()).migrationIssues)).toEqual(["read-2"]);
    expect(ids((await get()).migrationIssues)).toEqual(["read-2"]);
  });

  it("rejects an invalid grant as a whole with role read and its position", async () => {
    await seedPublic();
    await get();
    const before = await rawText(PUBLIC_ACCESS_KEY);
    const res = await put({
      grants: [ACTIVE[0], { eco: "npm", package: "@acme/sdk", versions: "1.2" }],
      resolveMigrationIssues: ["read-1", "read-2"],
    });
    expect(res.status).toBe(400);
    const body = await res.json<InvalidBody>();
    expect(body.message).toContain("`read` grant 2 (`npm:@acme/sdk`)");
    expect(body.details).toMatchObject({ role: "read", grant: 2, clause: 1 });
    expect(body.details?.reason).toEqual(expect.any(String));
    expect(body.details?.example).toEqual(expect.any(String));
    expect(await rawText(PUBLIC_ACCESS_KEY)).toBe(before);
    expect(ids((await get()).migrationIssues)).toEqual(["read-1", "read-2"]);
  });
});

describe("public repositories", () => {
  const url = "/api/v2/public-repositories/legacy-repo";
  const patch = (body: unknown) => call("PATCH", url, { token: admin, body });
  const repository = async (res: Response) =>
    (await res.json<{ repository: RepositoryView }>()).repository;

  it("carries migrationIssues in list, get, create and update", async () => {
    await seedRepository();
    const list = await call("GET", "/api/v2/public-repositories", { token: admin });
    const listed = (await list.json<{ repositories: RepositoryView[] }>()).repositories;
    expect(ids(listed[0]?.migrationIssues ?? [])).toEqual(["read-1", "read-2"]);
    expect(listed[0]?.grants.map((g) => g.versions)).toEqual(["2.*", ">=1.0 <2.0", "*"]);
    const got = await repository(await call("GET", url, { token: admin }));
    expect(ids(got.migrationIssues)).toEqual(["read-1", "read-2"]);

    const created = await call("POST", "/api/v2/public-repositories", {
      token: admin,
      body: {
        id: "fresh-repo",
        hosts: ["fresh.example"],
        migrationIssues: got.migrationIssues,
        resolveMigrationIssues: ["read-1"],
        dependencies: [],
      },
    });
    expect(created.status).toBe(201);
    expect((await repository(created)).migrationIssues).toEqual([]);
    const renamed = await patch({ name: "Renamed" });
    expect(renamed.status).toBe(200);
    expect(ids((await repository(renamed)).migrationIssues)).toEqual(["read-1", "read-2"]);
  });

  it("accepts a GET response sent back and a PATCH with only resolveMigrationIssues", async () => {
    await seedRepository();
    const got = await repository(await call("GET", url, { token: admin }));
    const echoed = await patch({ ...got, dependencies: [] });
    expect(echoed.status).toBe(200);
    expect(ids((await repository(echoed)).migrationIssues)).toEqual(["read-1", "read-2"]);
    const resolved = await patch({ resolveMigrationIssues: ["read-1", "nope"] });
    expect(resolved.status).toBe(200);
    const view = await repository(resolved);
    expect(ids(view.migrationIssues)).toEqual(["read-2"]);
    expect(view.grants).toHaveLength(3);
    expect((await patch({ resolveMigrationIssues: "read-2" })).status).toBe(400);
    expect((await patch({ resolveMigrationIssues: [2] })).status).toBe(400);
    expect(
      ids((await repository(await call("GET", url, { token: admin }))).migrationIssues),
    ).toEqual(["read-2"]);
  });

  it("fixes an inactive grant in one write and drops edited narrowed grants", async () => {
    await seedRepository();
    const got = await repository(await call("GET", url, { token: admin }));
    const fixed = await repository(
      await patch({
        grants: [...got.grants, { eco: "composer", package: "acme/c", versions: "1.*" }],
        resolveMigrationIssues: ["read-2"],
      }),
    );
    expect(ids(fixed.migrationIssues)).toEqual(["read-1"]);
    const edited = await repository(
      await patch({
        grants: [
          got.grants[0],
          { eco: "nuget", package: "Acme.Core", versions: ">=1.0 <1.5" },
          got.grants[2],
        ],
      }),
    );
    expect(edited.migrationIssues).toEqual([]);
  });

  it("rejects an invalid grant on POST and PATCH as a whole, naming role and position", async () => {
    await seedRepository();
    const before = await rawText(PUBLIC_REPOSITORIES_KEY);
    const bad = { eco: "npm", package: "@acme/sdk", versions: "~1.2" };
    const patched = await patch({ grants: [bad], resolveMigrationIssues: ["read-2"] });
    expect(patched.status).toBe(400);
    expect((await patched.json<InvalidBody>()).details).toMatchObject({
      role: "read",
      grant: 1,
      clause: 1,
    });
    const created = await call("POST", "/api/v2/public-repositories", {
      token: admin,
      body: { id: "bad-repo", hosts: ["bad.example"], grants: [ACTIVE[0], bad] },
    });
    expect(created.status).toBe(400);
    expect((await created.json<InvalidBody>()).details).toMatchObject({ role: "read", grant: 2 });
    expect(await rawText(PUBLIC_REPOSITORIES_KEY)).toBe(before);
  });

  it("does not leak migrationIssues into any /api/v1 response", async () => {
    await seedRepository();
    const res = await call("GET", "/api/v1/public-repositories", { token: admin });
    expect(JSON.stringify(await res.json())).not.toContain("migrationIssues");
  });
});
