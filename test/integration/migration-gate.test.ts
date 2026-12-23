/**
 * The `503 migration_in_progress` gate (docs/api.md, error codes): while this isolate has not
 * finished the migrations (another isolate holds the lock) every route answers 503 with `Retry-After`, except the version endpoint,
 * static files and what an admin needs to confirm the bucket.
 */

import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearCredentialCache } from "../../src/core/auth";
import { INSTALLATION_ID_KEY, clearBucketCache } from "../../src/core/bucket";
import { MIGRATE_LOCK_KEY, SCHEMA_VERSION_KEY, resetMigrationState } from "../../src/core/migrate";
import { INSTALLATION_MARKER_KEY } from "../../src/core/storage";
import { SCHEMA_VERSION } from "../../src/version";
import worker from "../../src/index";
import type { Env } from "../../src/env";
import { call, credential, expectHeadParity, ORIGIN, type ErrorBody } from "./helpers";

const KEY_ENTRY = {
  type: "key",
  hash: "sha256:" + "0".repeat(64),
  created: "2026-01-01",
  expires: null,
};
const FORM = {
  "content-type": "application/x-www-form-urlencoded",
  origin: ORIGIN,
  "sec-fetch-site": "same-origin",
};

/** Raw 0.5.0 credentials: every one needs the migration. */
async function seedLegacy(count: number): Promise<void> {
  for (let i = 0; i < count; i++) {
    const project = `old-${String(i).padStart(2, "0")}`;
    await env.AUTH.put(
      `cred:${project}`,
      JSON.stringify({
        project,
        kind: "read",
        auth: [KEY_ENTRY],
        grants: [{ eco: "npm", package: "@acme/a", versions: "^2.0" }],
      }),
    );
  }
}

/** One request through the Worker. */
function send(method: string, path: string, init: RequestInit = {}): Promise<Response> {
  return exports.default.fetch(
    new Request(`${ORIGIN}${path}`, { method, redirect: "manual", ...init }),
  );
}

async function failure(res: Response): Promise<ErrorBody> {
  return (await res.json()) as ErrorBody;
}

/** Signs an admin in through the panel; the session cookie. */
async function panelLogin(token: string): Promise<string> {
  const res = await send("POST", "/login", {
    headers: FORM,
    body: new URLSearchParams({ mode: "token", token }),
  });
  expect(res.status).toBe(303);
  return (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
}

/** Stores the state of an installation that still has schema 4 data, and forgets the isolate's. */
async function downgradeToSchema4(): Promise<void> {
  await env.AUTH.put(SCHEMA_VERSION_KEY, "4");
  resetMigrationState();
  clearCredentialCache();
}

beforeEach(async () => {
  // Initialise the installation (bucket marker, schema) once, then pretend it is a 0.5.0 one.
  await env.AUTH.delete(MIGRATE_LOCK_KEY);
  await env.AUTH.delete(INSTALLATION_ID_KEY);
  await env.R2_BUCKET.delete(INSTALLATION_MARKER_KEY);
  for (const key of (await env.AUTH.list({ prefix: "cred:" })).keys)
    await env.AUTH.delete(key.name);
  resetMigrationState();
  clearBucketCache();
  clearCredentialCache();
  await call("GET", "/api/v1/version");
});

afterEach(async () => {
  await env.AUTH.delete(MIGRATE_LOCK_KEY);
});

describe("while another isolate holds the migration lock", () => {
  beforeEach(async () => {
    await seedLegacy(3);
    await downgradeToSchema4();
    await env.AUTH.put(MIGRATE_LOCK_KEY, "someone-else", { expirationTtl: 60 });
  });

  it("answers native, API and panel requests with 503 and Retry-After", async () => {
    await expectHeadParity("/composer/packages.json");
    const native = await send("GET", "/composer/packages.json");
    expect(native.status).toBe(503);
    expect(native.headers.get("retry-after")).toBe("5");
    expect((await failure(native)).error).toBe("migration_in_progress");

    const api = await call("GET", "/api/v1/whoami", { token: "x:y" });
    expect(api.status).toBe(503);
    expect(api.headers.get("retry-after")).toBe("5");
    expect(await failure(api)).toEqual({
      error: "migration_in_progress",
      message: "The registry is migrating its data; try again in a moment.",
    });

    const panel = await send("GET", "/admin/packages");
    expect(panel.status).toBe(503);
    expect(panel.headers.get("retry-after")).toBe("5");
    expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBe("4");
  });

  it("answers /api/v2 with 503, Retry-After and X-Min-Client-Version too", async () => {
    for (const [method, path] of [
      ["GET", "/api/v2/credentials"],
      ["PUT", "/api/v2/public-access"],
      ["GET", "/api/v2/public-repositories"],
    ] as const) {
      const res = await call(method, path, { token: "x:y" });
      expect(res.status, `${method} ${path}`).toBe(503);
      expect(res.headers.get("retry-after")).toBe("5");
      expect(res.headers.get("x-min-client-version")).not.toBeNull();
      expect((await failure(res)).error).toBe("migration_in_progress");
    }
  });

  it("refuses sign-in without a bucket problem but still serves sign-out", async () => {
    for (const [method, path] of [
      ["POST", "/login"],
      ["GET", "/login/code"],
      ["POST", "/login/code"],
    ] as const) {
      const res = await send(method, path, method === "POST" ? { headers: FORM, body: "" } : {});
      expect(res.status, `${method} ${path}`).toBe(503);
      expect(res.headers.get("retry-after")).toBe("5");
      expect((await failure(res)).error).toBe("migration_in_progress");
    }
    expect((await send("POST", "/logout", { headers: FORM })).status).toBe(303);
  });

  it("still answers the version endpoint and static files", async () => {
    expect((await call("HEAD", "/api/v1/version")).status).toBe(404);
    const version = await call("GET", "/api/v1/version");
    expect(version.status).toBe(200);
    expect(((await version.json()) as { schemaVersion: number }).schemaVersion).toBe(
      SCHEMA_VERSION,
    );
    expect((await send("GET", "/app.css")).status).toBe(200);
  });

  it("serves normally once the lock is gone and leaves the stored records alone", async () => {
    const before = await env.AUTH.get("cred:old-02", "text");
    expect((await send("GET", "/composer/packages.json")).status).toBe(503);
    expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBe("4");

    await env.AUTH.delete(MIGRATE_LOCK_KEY);
    expect((await send("GET", "/composer/packages.json")).status).not.toBe(503);
    expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBe("6");
    expect(await env.AUTH.get("cred:old-02", "text")).toBe(before);
  });
});

describe("a bucket problem while the schema is below the current version", () => {
  /** The installation used another bucket and still holds schema 4 data. */
  async function pendingWithBadBucket(): Promise<string> {
    const admin = await credential("root", "admin");
    await seedLegacy(3);
    await downgradeToSchema4();
    await env.AUTH.put(INSTALLATION_ID_KEY, "the-old-bucket");
    clearBucketCache();
    return admin;
  }

  it("keeps the bucket error on bucket routes and gates the rest", async () => {
    const admin = await pendingWithBadBucket();

    const packages = await call("GET", "/api/v1/packages", { token: admin });
    expect(packages.status).toBe(503);
    expect((await failure(packages)).error).toBe("bucket_mismatch");

    const whoami = await call("GET", "/api/v1/whoami", { token: admin });
    expect(whoami.status).toBe(503);
    expect(whoami.headers.get("retry-after")).toBe("5");
    expect((await failure(whoami)).error).toBe("migration_in_progress");

    expect((await call("GET", "/api/v1/version")).status).toBe(200);
    // No migration ran in the wrong bucket.
    expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBe("4");
  });

  it("lets an admin sign in, see the banner and accept the bucket in the panel", async () => {
    const admin = await pendingWithBadBucket();

    const cookie = await panelLogin(admin);
    const page = await send("GET", "/admin/packages", { headers: { cookie } });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("The R2 bucket is not the one this registry used before.");
    expect(html).toContain('action="/admin/bucket/accept"');
    // Other pages wait for the migration.
    expect((await send("GET", "/admin/credentials", { headers: { cookie } })).status).toBe(503);

    const accepted = await send("POST", "/admin/bucket/accept", {
      headers: { ...FORM, cookie },
      body: new URLSearchParams({ confirm: "1" }),
    });
    expect(accepted.status).toBe(303);

    // Now nothing is wrong with the bucket and the migration runs on the next request.
    const done = await call("GET", "/api/v1/whoami", { token: admin });
    expect(done.status).toBe(200);
    expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBe("6");
    // The migration writes no credential: the record is converted on read.
    expect(
      ((await env.AUTH.get("cred:old-00", "json")) as { grantSyntax?: number }).grantSyntax,
    ).toBeUndefined();
    const signedOut = await send("POST", "/logout", { headers: { ...FORM, cookie } });
    expect(signedOut.status).toBe(303);
  });

  it("lets an admin accept the bucket through the API", async () => {
    const admin = await pendingWithBadBucket();

    const res = await call("POST", "/api/v1/bucket/accept", { token: admin });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ accepted: true });

    expect((await call("GET", "/api/v1/whoami", { token: admin })).status).toBe(200);
    expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBe("6");
  });
});

describe("a migration that fails", () => {
  /** Every write to KV throws, as when the daily write quota is exhausted. */
  function failingWrites(request: Request): Promise<Response> {
    const broken = {
      ...env,
      AUTH: new Proxy(env.AUTH, {
        get(target, prop) {
          if (prop === "put") return () => Promise.reject(new Error("KV put limit exceeded"));
          const member = Reflect.get(target, prop, target) as unknown;
          return typeof member === "function" ? member.bind(target) : member;
        },
      }),
    } as unknown as Env;
    return worker.fetch(request as Parameters<typeof worker.fetch>[0], broken, {
      waitUntil: () => undefined,
      passThroughOnException: () => undefined,
    } as unknown as ExecutionContext);
  }

  it("still serves the exempt routes and answers 500 for the rest", async () => {
    await downgradeToSchema4();

    const version = await failingWrites(new Request(`${ORIGIN}/api/v1/version`));
    expect(version.status).toBe(200);
    const css = await failingWrites(new Request(`${ORIGIN}/app.css`));
    expect(css.status).toBe(200);

    for (const path of ["/composer/packages.json", "/api/v1/whoami"]) {
      const res = await failingWrites(new Request(`${ORIGIN}${path}`));
      expect(res.status, path).toBe(500);
      expect(await failure(res)).toEqual({
        error: "internal_error",
        message: "Data migration failed; try again later.",
      });
    }
  });
});
