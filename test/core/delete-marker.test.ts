import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { deletePackage, deleteVersion, reindex } from "../../src/core/admin";
import type { Manifest } from "../../src/adapters/types";
import { REPAIR_PREFIX } from "../../src/core/settle";
import { fileKey, readManifest, writeManifest } from "../../src/core/storage";

const NOW = new Date("2026-11-01T10:00:00Z");
const BASE = "https://registry.test";

async function seed(name: string, versions: string[]): Promise<void> {
  for (const version of versions) {
    const m: Manifest = {
      eco: "generic",
      name,
      version,
      files: [{ name: "a.bin", size: 3, sha256: "a".repeat(64), role: "archive" }],
      published: "2026-10-01T00:00:00Z",
      publishedBy: "ci",
      yanked: false,
      native: {},
    };
    await writeManifest(env, m);
    await env.R2_BUCKET.put(fileKey("generic", name, version, "a.bin"), "bin");
  }
  await reindex(env, "generic", name, NOW, BASE);
}

async function listed(name: string): Promise<boolean> {
  const object = await env.R2_BUCKET.get("_meta/packages.json");
  if (object === null) return false;
  const meta = await object.json<{ generic?: Record<string, unknown> }>();
  return Object.hasOwn(meta.generic ?? {}, name);
}

describe("a repair marker that cannot be removed after a delete", () => {
  function failingMarkerDelete(): typeof env {
    const bucket = new Proxy(env.R2_BUCKET, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target) as unknown;
        if (typeof value !== "function") return value;
        if (prop === "delete") {
          return (keys: string | string[]) => {
            const list = Array.isArray(keys) ? keys : [keys];
            if (list.some((k) => k.startsWith(REPAIR_PREFIX))) {
              return Promise.reject(new Error("R2 unavailable"));
            }
            return (value as (k: string | string[]) => Promise<void>).call(target, keys);
          };
        }
        return value.bind(target) as unknown;
      },
    });
    return { ...env, R2_BUCKET: bucket };
  }

  async function markers(): Promise<number> {
    return (await env.R2_BUCKET.list({ prefix: REPAIR_PREFIX })).objects.length;
  }

  it("still answers a finished deleteVersion", async () => {
    await seed("acme/marker-one", ["1.0.0", "1.1.0"]);
    const before = await markers();
    const res = await deleteVersion(
      failingMarkerDelete(),
      "generic",
      "acme/marker-one",
      "1.1.0",
      NOW,
      BASE,
    );
    expect(res.deleted).toBe(true);
    expect(await readManifest(env, "generic", "acme/marker-one", "1.1.0")).toBeNull();
    expect(await markers()).toBeGreaterThan(before);
  });

  it("still answers a finished deletePackage", async () => {
    await seed("acme/marker-two", ["1.0.0"]);
    const before = await markers();
    const res = await deletePackage(failingMarkerDelete(), "generic", "acme/marker-two", BASE, NOW);
    expect(res.deletedVersions).toEqual(["1.0.0"]);
    expect(await listed("acme/marker-two")).toBe(false);
    expect(await markers()).toBeGreaterThan(before);
  });
});
