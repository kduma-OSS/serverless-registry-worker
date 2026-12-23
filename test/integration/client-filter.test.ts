/** What clients older than the first OCI-capable `sreg` see and may do (docs/api.md section 3). */

import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  authEntryId,
  getCredential,
  issueLoginToken,
  type LoginAuthRecord,
  putCredential,
} from "../../src/core/auth";
import { hiddenEcos } from "../../src/core/clientFilter";
import type { MigrationIssue } from "../../src/core/grantMigration";
import type { Grant } from "../../src/core/grants";
import { MIN_CLIENT_VERSION, OCI_CLIENT_VERSION } from "../../src/version";
import { initBody, singleArch } from "../fixtures/oci/images";
import { NOW } from "../support/repository";
import { call, credential, publishComposer } from "./helpers";
import { init, publishImage, upload } from "./ociPublish";

const OLD = "0.6.9";
const CLIENTS = { old: OLD, new: OCI_CLIENT_VERSION, none: undefined };

const oci: Grant = { eco: "oci", package: "acme/**", versions: "*", transitive: true };
const composer: Grant = { eco: "composer", package: "acme/*", versions: "*", transitive: true };
const both = [oci, composer];
const issue = (eco: "oci" | "composer", id: string): MigrationIssue => ({
  id,
  role: "read",
  status: "unsupported",
  original: { eco, package: "acme/x", versions: "~1.0", transitive: true },
  result: null,
  reason: "test",
});
const issues = [issue("oci", "read-7"), issue("composer", "read-8")];

const IMAGE = await singleArch([1]);

let admin: string;
let publisher: string;
let reader: string;
let approved: string;
let operator: string;

async function send(
  method: string,
  path: string,
  token: string | undefined,
  version: string | undefined,
  body?: unknown,
) {
  const response = await call(method, path, {
    ...(token === undefined ? {} : { token }),
    ...(body === undefined ? {} : { body }),
    headers: version === undefined ? {} : { "x-client-version": version },
  });
  expect(response.headers.get("x-min-client-version")).toBe(MIN_CLIENT_VERSION);
  const text = await response.text();
  return { status: response.status, text, body: JSON.parse(text) as Record<string, unknown> };
}

/** Everything in KV, byte for byte. */
async function kv(): Promise<Record<string, string | null>> {
  const { keys } = await env.AUTH.list();
  const values = await Promise.all(keys.map(({ name }) => env.AUTH.get(name)));
  return Object.fromEntries(keys.map(({ name }, i) => [name, values[i] ?? null]));
}

/** The ecosystems named anywhere in a value, as `eco` or in a grant. */
const ecosIn = (text: string) =>
  [...new Set([...text.matchAll(/"eco":"([a-z]+)"/g)].map(([, eco]) => eco))].sort();

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  admin = await credential("root", "admin");
  publisher = await credential("publisher", "publish", both);
  reader = await credential("reader", "read", both);
  await credential("plain", "read", [composer]);
  await credential("mixed", "read", both);
  const mixed = await getCredential(env, "mixed");
  if (mixed === null) throw new Error("No credential.");
  await putCredential(env, {
    ...mixed,
    roles: ["read", "publish", "yank", "delete"],
    grants: { read: [composer], publish: both, yank: both, delete: both },
    migrationIssues: issues,
  });

  const login: LoginAuthRecord = {
    type: "login",
    password: "unused",
    created: "2026-01-01T00:00:00Z",
    expires: null,
  };
  const withLogin = async (project: string) => {
    const record = await getCredential(env, project);
    if (record === null) throw new Error("No credential.");
    await putCredential(env, { ...record, auth: [...record.auth, login] });
    return authEntryId(login);
  };
  const until = NOW.getTime() + 60 * 60 * 1000;
  const scopes = (["oci", "composer"] as const).map((eco) => ({
    eco,
    package: "acme/api",
    version: "2.0.0",
  }));
  approved = await issueLoginToken(env, "publisher", await withLogin("publisher"), until, scopes);
  operator = await issueLoginToken(
    env,
    "root",
    await withLogin("root"),
    until,
    undefined,
    scopes.map((scope) => ({ ...scope, op: "delete" as const })),
  );

  expect((await publishImage(publisher, IMAGE, "1.0.0")).status).toBe(201);
  expect((await publishComposer(publisher, "acme/sdk", "1.0.0")).status).toBe(201);
  const access = await send("PUT", "/api/v2/public-access", admin, undefined, { grants: both });
  expect(access.status).toBe(200);
  for (const [id, grants] of Object.entries({ images: both, plain: [composer] })) {
    const created = await send("POST", "/api/v2/public-repositories", admin, undefined, {
      id,
      hosts: [`${id}.example.com`],
      grants,
    });
    expect(created.status).toBe(201);
  }
});

afterAll(() => {
  vi.useRealTimers();
});

describe("hiddenEcos", () => {
  it.each([
    [null, []],
    ["0.1.0", ["oci"]],
    ["0.6.99", ["oci"]],
    ["0.7.0-beta.1", ["oci"]],
    ["0.7.0", []],
    ["0.7.0+build", []],
    ["1.0.0", []],
  ])("%s", (version, hidden) => {
    expect([...hiddenEcos(version)]).toEqual(hidden);
  });
});

describe("lists", () => {
  const lists: [string, string, () => string][] = [
    ["whoami", "/api/v1/whoami", () => reader],
    ["whoami with scopes", "/api/v1/whoami", () => approved],
    ["whoami with ops", "/api/v1/whoami", () => operator],
    ["packages", "/api/v1/packages", () => reader],
    ["packages of an admin", "/api/v1/packages", () => admin],
    ["credentials", "/api/v2/credentials", () => admin],
    ["a credential", "/api/v2/credentials/mixed", () => admin],
    ["public access", "/api/v2/public-access", () => admin],
    ["public repositories", "/api/v2/public-repositories", () => admin],
    ["a public repository", "/api/v2/public-repositories/images", () => admin],
  ];

  it.each(lists)("%s: only an old client gets no oci entries", async (_, path, token) => {
    for (const [client, version] of Object.entries(CLIENTS)) {
      const { status, text } = await send("GET", path, token(), version);
      expect(status).toBe(200);
      expect(ecosIn(text), client).toEqual(client === "old" ? ["composer"] : ["composer", "oci"]);
      if (client === "old") expect(text).not.toContain('"oci"');
    }
  });

  it("leave everything else as it is", async () => {
    const drop = (value: unknown): unknown => {
      if (Array.isArray(value)) {
        return value
          .filter((v: { eco?: string; original?: Grant } | null) => {
            return v?.eco !== "oci" && v?.original?.eco !== "oci";
          })
          .map(drop);
      }
      if (typeof value !== "object" || value === null) return value;
      return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, drop(v)]));
    };
    for (const [, path, token] of lists) {
      const full = await send("GET", path, token(), undefined);
      expect((await send("GET", path, token(), OLD)).body).toEqual(drop(full.body));
    }
    const { body } = await send("GET", "/api/v2/credentials/mixed", admin, OLD);
    expect(body).toMatchObject({
      publish_grants: [composer],
      migrationIssues: [{ id: "read-8" }],
    });
  });

  it("are filtered in the answers to writes, too", async () => {
    const created = await send("POST", "/api/v2/credentials", admin, OLD, {
      project: "fresh",
      kind: "read",
      grants: both,
    });
    expect(created.status).toBe(201);
    expect(created.body.token).toEqual(expect.any(String));
    expect(ecosIn(created.text)).toEqual(["composer"]);
    const repository = await send("POST", "/api/v2/public-repositories", admin, OLD, {
      id: "fresh",
      hosts: ["fresh.example.com"],
      grants: both,
    });
    expect(repository.status).toBe(201);
    expect(ecosIn(repository.text)).toEqual(["composer"]);
    const display = await send("PATCH", "/api/v2/public-access", admin, OLD, {
      group_display: "full",
    });
    expect(display.status).toBe(200);
    expect(ecosIn(display.text)).toEqual(["composer"]);
    // The grants it was not shown are still there.
    expect(ecosIn((await send("GET", "/api/v2/public-access", admin, undefined)).text)).toEqual([
      "composer",
      "oci",
    ]);
  });
});

describe("the endpoints of the ecosystem", () => {
  const refused = {
    status: 426,
    body: { error: "client_too_old", message: expect.stringContaining("0.7.0") as string },
  };

  it("refuse an old client before they look at its credential", async () => {
    const paths: [string, string][] = [
      ["GET", "acme%2Fapi"],
      ["DELETE", "acme%2Fapi"],
      ["DELETE", "acme%2Fapi/1.0.0"],
      ["POST", "acme%2Fapi/1.0.0/yank"],
      ["POST", "acme%2Fapi/1.0.0/unyank"],
      ["POST", "acme%2Fapi/reindex"],
      ["POST", "acme%2Fapi/gc"],
      ["POST", "acme%2Fapi/prune"],
      ["PUT", "acme%2Fapi/tags/stable"],
      ["DELETE", "acme%2Fapi/tags/stable"],
      ["GET", "no/such/route"],
    ];
    for (const [method, path] of paths) {
      for (const eco of ["oci", "%6Fci"]) {
        const url = `/api/v1/packages/${eco}/${path}`;
        expect(await send(method, url, undefined, OLD), url).toMatchObject(refused);
      }
      const known = await send(method, `/api/v1/packages/oci/${path}`, undefined, "0.7.0");
      expect(known.status, path).not.toBe(426);
    }
    const start = initBody(IMAGE, "3.0.0");
    expect(await send("POST", "/api/v1/publish/init", undefined, OLD, start)).toMatchObject(
      refused,
    );
  });

  it("do not concern other ecosystems", async () => {
    const one = await send("GET", "/api/v1/packages/composer/acme%2Fsdk", reader, OLD);
    expect(one.status).toBe(200);
    expect((await send("GET", "/api/v1/packages/npm/x", reader, OLD)).status).toBe(404);
  });

  it("refuse the commit of an upload, also a repeated one; it stays usable", async () => {
    const started = await init(publisher, IMAGE, "3.0.0");
    await upload(started, IMAGE);
    const { uploadId } = started;
    const commit = (token: string, version?: string) =>
      send("POST", "/api/v1/publish/commit", token, version, { uploadId });
    expect(await commit(publisher, OLD)).toMatchObject(refused);
    // Whose upload it is comes first: nobody learns of the uploads of others.
    const other = await credential("other", "publish", both);
    expect((await commit(other, OLD)).status).toBe(404);
    expect((await commit(publisher, "0.7.0")).status).toBe(201);
    expect(await commit(publisher, OLD)).toMatchObject(refused);
    expect((await commit(publisher)).status).toBe(201);
  });
});

describe("writes that replace a list", () => {
  const writes: [string, string, string, unknown][] = [
    ["a credential", "PATCH", "/api/v2/credentials/reader", { read_grants: [composer] }],
    ["its other roles", "PATCH", "/api/v2/credentials/mixed", { read_grants: [composer] }],
    ["the public grants", "PUT", "/api/v2/public-access", { grants: [composer] }],
    ["the removal of all public grants", "DELETE", "/api/v2/public-access", undefined],
    ["a repository", "PATCH", "/api/v2/public-repositories/images", { grants: [composer] }],
  ];

  it.each(writes)("%s: an old client changes nothing", async (_, method, path, body) => {
    const before = await kv();
    expect(await send(method, path, admin, OLD, body)).toMatchObject({
      status: 426,
      body: { error: "client_too_old", message: expect.stringContaining("0.7.0") as string },
    });
    expect(await kv()).toEqual(before);
    // Whether there is such a list is not told to anyone else.
    expect((await send(method, path, reader, OLD, body)).status).toBe(403);
  });

  it("without oci grants are done", async () => {
    const grants = [{ ...composer, versions: "1.*" }];
    const plain = await send("PATCH", "/api/v2/credentials/plain", admin, OLD, {
      read_grants: grants,
    });
    expect(plain).toMatchObject({ status: 200, body: { read_grants: grants } });
    const repository = await send("PATCH", "/api/v2/public-repositories/plain", admin, OLD, {
      grants,
    });
    expect(repository).toMatchObject({ status: 200, body: { repository: { grants } } });
    expect((await send("PATCH", "/api/v2/credentials/none", admin, OLD, {})).status).toBe(404);
  });

  it.each(writes)("%s: newer clients and those without a version do", async (_, m, path, body) => {
    for (const version of ["0.7.0", undefined]) {
      expect((await send(m, path, admin, version, body)).status).toBe(200);
    }
  });

  it("are possible again once no oci grant is left", async () => {
    const put = (version: string | undefined, grants: Grant[]) =>
      send("PUT", "/api/v2/public-access", admin, version, { grants });
    expect((await put(OLD, [composer])).status).toBe(200);
    expect((await put("0.7.0", both)).status).toBe(200);
    expect((await put(OLD, [composer])).status).toBe(426);
    // Removing all would remove the ones it was not shown, too.
    const remove = (version: string) => send("DELETE", "/api/v2/public-access", admin, version);
    expect((await remove(OLD)).status).toBe(426);
    expect((await put("0.7.0", [composer])).status).toBe(200);
    expect(await remove(OLD)).toMatchObject({ status: 200, body: { grants: [] } });
    // A credential is deleted as a whole, by its name.
    expect((await send("DELETE", "/api/v2/credentials/fresh", admin, OLD)).status).toBe(200);
  });
});
