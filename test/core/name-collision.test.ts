import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Manifest } from "../../src/adapters/types";
import { reindex } from "../../src/core/admin";
import { ValidationError } from "../../src/core/errors";
import { init } from "../../src/core/publish";
import { repairPackages, writeRepairMarker } from "../../src/core/settle";
import {
  fileKey,
  manifestKey,
  readDepsGraph,
  readPackagesMeta,
  writeManifest,
} from "../../src/core/storage";
import { call, credential } from "../integration/helpers";
import { identityOf } from "../records";

// The valid npm names `@a/b__c` and `@a__b/c` encode to the same R2 keys (`@a__b__c`), so they
// share the manifest prefix and the packument.

const NOW = new Date("2026-11-01T10:00:00Z");
const BASE = "https://registry.test";

/** A pair of names with the same keys; each test uses its own, as the bucket is shared. */
function pair(n: number): { first: string; second: string } {
  return { first: `@a${n}/b__c`, second: `@a${n}__b/c` };
}

function manifestOf(name: string, version: string): Manifest {
  const file = `${name.slice(name.indexOf("/") + 1)}-${version}.tgz`;
  return {
    eco: "npm",
    name,
    version,
    files: [{ name: file, size: 3, sha256: "a".repeat(64), role: "archive" }],
    published: "2026-10-01T00:00:00Z",
    publishedBy: "ci",
    yanked: false,
    native: { name, version, dependencies: { "@a/dep": "^1.0.0" } },
  };
}

async function seed(name: string, version: string): Promise<void> {
  const m = manifestOf(name, version);
  await writeManifest(env, m);
  await env.R2_BUCKET.put(fileKey("npm", name, version, m.files[0]?.name ?? ""), "tgz");
  await reindex(env, "npm", name, NOW, BASE);
}

async function code(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof ValidationError) return err.code;
    throw err;
  }
  return "ok";
}

describe("a repair marker of a package whose keys another package took over", () => {
  it("leaves the live package's index, meta entry and graph alone", async () => {
    const { first: FIRST, second: SECOND } = pair(1);
    await seed(FIRST, "1.0.0");
    // Delete the first package, leaving a marker (as an interrupted delete does).
    await env.R2_BUCKET.delete([
      manifestKey("npm", FIRST, "1.0.0"),
      fileKey("npm", FIRST, "1.0.0", "b__c-1.0.0.tgz"),
    ]);
    await writeRepairMarker(env, "npm", FIRST, BASE, [], NOW);
    // The second package is published before the cleanup ran.
    await seed(SECOND, "2.0.0");

    expect(await repairPackages(env, NOW)).toBe(1);

    const object = await env.R2_BUCKET.get("npm/index/@a1__b__c.json");
    const packument = await object?.json<{ versions: Record<string, unknown> }>();
    expect(Object.keys(packument?.versions ?? {})).toEqual(["2.0.0"]);
    const meta = await readPackagesMeta(env);
    expect(Object.keys(meta.npm)).toContain(SECOND);
    expect(Object.keys(meta.npm)).not.toContain(FIRST);
    expect(Object.keys(await readDepsGraph(env, "npm"))).toContain(SECOND);
  });
});

describe("publish init for names that share keys", () => {
  const publisher = identityOf("ci", "publish", [{ eco: "npm", package: "*", versions: "*" }]);

  function declaration(name: string, version: string): Record<string, unknown> {
    const sha = "b".repeat(64);
    return {
      eco: "npm",
      name,
      version,
      files: [{ name: `c-${version}.tgz`, size: 3, sha256: sha }],
      manifest: { name, version },
    };
  }

  it("refuses a name whose keys hold another package, and keeps the owner working", async () => {
    const { first: FIRST, second: SECOND } = pair(2);
    await writeManifest(env, manifestOf(FIRST, "1.0.0"));
    let message = "";
    try {
      await init(env, publisher, declaration(SECOND, "1.0.0"), NOW);
    } catch (err) {
      if (!(err instanceof ValidationError)) throw err;
      expect(err.code).toBe("invalid_request");
      message = err.message;
    }
    expect(message).not.toBe("");
    expect(message).not.toContain(FIRST);
    expect(await code(init(env, publisher, declaration(FIRST, "2.0.0"), NOW))).toBe("ok");
  });
});

describe("native reads of a packument stored under shared keys", () => {
  it("serves a packument only to the package it belongs to", async () => {
    const { second: SECOND } = pair(3);
    await seed(SECOND, "1.0.0");
    const token = await credential("wide", "read", [{ eco: "npm", package: "*", versions: "*" }]);
    expect((await call("GET", "/npm/%40a3%2fb__c", { token })).status).toBe(404);
    expect((await call("GET", "/npm/%40a3%2fb__c/1.0.0", { token })).status).toBe(404);
    const own = await call("GET", "/npm/%40a3__b%2fc", { token });
    expect(own.status).toBe(200);
    expect((await own.json<{ name: string }>()).name).toBe(SECOND);
  });
});
