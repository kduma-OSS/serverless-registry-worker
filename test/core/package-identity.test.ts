import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  deletePackage,
  deleteVersion,
  deprecate,
  reindex,
  unyank,
  yank,
} from "../../src/core/admin";
import type { Manifest } from "../../src/adapters/types";
import { backfillDigests } from "../../src/core/backfill";
import { ValidationError } from "../../src/core/errors";
import type { Grant } from "../../src/core/grants";
import { getPackage } from "../../src/core/packages";
import { fileKey, readManifest, writeManifest } from "../../src/core/storage";
import { call, credential } from "../integration/helpers";
import { identityOf } from "../records";

// The R2 key of a generic name turns `/` into `__`, so the (invalid) name `acme__plugin-foo`
// reaches the manifests of `acme/plugin-foo`. Grants are checked against the name in the URL.

const NOW = new Date("2026-11-01T10:00:00Z");
const BASE = "https://registry.test";
const REAL = "acme/plugin-foo";
const ALIAS = "acme__plugin-foo";

async function code(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof ValidationError) return err.code;
    throw err;
  }
  return "ok";
}

async function seed(name: string, versions: [string, boolean][]): Promise<void> {
  for (const [version, yanked] of versions) {
    const m: Manifest = {
      eco: "generic",
      name,
      version,
      files: [{ name: "a.bin", size: 3, sha256: "a".repeat(64), role: "archive" }],
      published: "2026-10-01T00:00:00Z",
      publishedBy: "ci",
      yanked,
      native: {},
    };
    await writeManifest(env, m);
    await env.R2_BUCKET.put(fileKey("generic", name, version, "a.bin"), "bin");
  }
  await reindex(env, "generic", name, NOW, BASE);
}

async function snapshot(): Promise<string> {
  const listed = await env.R2_BUCKET.list({ prefix: "generic/" });
  const meta = await env.R2_BUCKET.list({ prefix: "_meta/deps/generic" });
  const packages = await env.R2_BUCKET.head("_meta/packages.json");
  return [...listed.objects, ...meta.objects, ...(packages === null ? [] : [packages])]
    .map((o) => `${o.key}@${o.etag}`)
    .join("\n");
}

async function metaNames(): Promise<string[]> {
  const object = await env.R2_BUCKET.get("_meta/packages.json");
  if (object === null) return [];
  const meta = await object.json<{ generic?: Record<string, unknown> }>();
  return Object.keys(meta.generic ?? {});
}

describe("a name that aliases another package's keys", () => {
  it("does not unyank, yank or delete the other package", async () => {
    await seed(REAL, [
      ["1.0.0", true],
      ["1.1.0", false],
    ]);
    const before = await snapshot();
    expect(await code(unyank(env, "generic", ALIAS, "1.0.0", NOW, BASE))).toBe("not_found");
    expect(await code(yank(env, "generic", ALIAS, "1.1.0", NOW, BASE))).toBe("not_found");
    expect(await code(deleteVersion(env, "generic", ALIAS, "1.0.0", NOW, BASE))).toBe("not_found");
    expect(await code(deletePackage(env, "generic", ALIAS, BASE, NOW))).toBe("not_found");
    expect(await snapshot()).toBe(before);
    expect((await readManifest(env, "generic", REAL, "1.0.0"))?.yanked).toBe(true);
    expect((await readManifest(env, "generic", REAL, "1.1.0"))?.yanked).toBe(false);
  });

  it("does not deprecate or clear the deprecation of the other package", async () => {
    await seed(REAL, [
      ["6.0.0", false],
      ["6.1.0", false],
    ]);
    await deprecate(env, "generic", REAL, "6.0.0", "Real", NOW, BASE);
    const before = await snapshot();
    expect(await code(deprecate(env, "generic", ALIAS, "6.0.0", "Alias", NOW, BASE))).toBe(
      "not_found",
    );
    expect(await code(deprecate(env, "generic", ALIAS, "6.0.0", null, NOW, BASE))).toBe(
      "not_found",
    );
    expect(await code(deprecate(env, "generic", ALIAS, "6.1.0", "Alias", NOW, BASE))).toBe(
      "not_found",
    );
    expect(await snapshot()).toBe(before);
    expect((await readManifest(env, "generic", REAL, "6.0.0"))?.deprecated?.message).toBe("Real");
    expect((await readManifest(env, "generic", REAL, "6.1.0"))?.deprecated).toBeUndefined();
  });

  it("does not reindex or backfill the other package", async () => {
    await seed(REAL, [["2.0.0", false]]);
    const before = await snapshot();
    expect(await code(reindex(env, "generic", ALIAS, NOW, BASE))).toBe("not_found");
    expect(await code(backfillDigests(env, "generic", ALIAS, "2.0.0"))).toBe("not_found");
    expect(await snapshot()).toBe(before);
    expect(await metaNames()).not.toContain(ALIAS);
  });

  it("does not list the other package's versions under the alias", async () => {
    await seed(REAL, [["3.0.0", false]]);
    // Identities that do see the real package's manifests: an admin, and a grant matching both.
    const admin = identityOf("root", "admin");
    const wide = identityOf("app", "read", [{ eco: "generic", package: "*", versions: "*" }]);
    expect((await getPackage(env, admin, "generic", REAL)).versions).not.toHaveLength(0);
    expect(await code(getPackage(env, admin, "generic", ALIAS))).toBe("not_found");
    expect(await code(getPackage(env, wide, "generic", ALIAS))).toBe("not_found");
  });

  it("keeps the real name working", async () => {
    await seed(REAL, [["4.0.0", true]]);
    expect((await unyank(env, "generic", REAL, "4.0.0", NOW, BASE)).yanked).toBe(false);
    expect((await yank(env, "generic", REAL, "4.0.0", NOW, BASE)).yanked).toBe(true);
    const reader = identityOf("app", "read", [
      { eco: "generic", package: "acme/*", versions: "*" },
    ]);
    const view = await getPackage(env, reader, "generic", REAL);
    expect(view.versions.map((v) => v.version)).toContain("4.0.0");
  });

  it("refuses the alias through the API for a credential granted only the alias", async () => {
    await seed(REAL, [["5.0.0", true]]);
    const grant: Grant = { eco: "generic", package: "acme*", versions: "*" };
    const yanker = await credential("alias-yanker", "yank", [grant]);
    const before = await snapshot();
    const res = await call("POST", `/api/v1/packages/generic/${ALIAS}/5.0.0/unyank`, {
      token: yanker,
    });
    expect(res.status).toBe(404);
    expect(await snapshot()).toBe(before);
    expect((await readManifest(env, "generic", REAL, "5.0.0"))?.yanked).toBe(true);
  });

  it("refuses the alias through the API for a credential granted only the alias to deprecate", async () => {
    await seed(REAL, [["7.0.0", false]]);
    await deprecate(env, "generic", REAL, "7.0.0", "Real", NOW, BASE);
    const grant: Grant = { eco: "generic", package: "acme*", versions: "*" };
    const deprecator = await credential("alias-deprecator", "deprecate", [grant]);
    const before = await snapshot();
    const url = `/api/v1/packages/generic/${ALIAS}/7.0.0/deprecate`;
    const set = await call("POST", url, { token: deprecator, body: { message: "Alias" } });
    expect(set.status).toBe(404);
    expect((await call("DELETE", url, { token: deprecator })).status).toBe(404);
    expect(await snapshot()).toBe(before);
    expect((await readManifest(env, "generic", REAL, "7.0.0"))?.deprecated?.message).toBe("Real");
  });
});
