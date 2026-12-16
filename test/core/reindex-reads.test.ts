import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Manifest } from "../../src/adapters/types";
import { reindex } from "../../src/core/admin";
import { writeManifest } from "../../src/core/storage";

const NOW = new Date("2026-11-01T10:00:00Z");
const BASE = "https://registry.test";

function manifestOf(name: string, version: string): Manifest {
  return {
    eco: "npm",
    name,
    version,
    files: [{ name: `r-${version}.tgz`, size: 3, sha256: "a".repeat(64), role: "archive" }],
    published: "2026-10-01T00:00:00Z",
    publishedBy: "ci",
    yanked: false,
    native: { name, version },
  };
}

describe("reindex reads", () => {
  it("fetches each manifest once", async () => {
    const name = "@a/many";
    for (const v of ["1.0.0", "1.1.0", "1.2.0"]) {
      await writeManifest(env, manifestOf(name, v));
    }
    let reads = 0;
    const bucket = new Proxy(env.R2_BUCKET, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target) as unknown;
        if (typeof value !== "function") return value;
        const fn = (value as (...a: unknown[]) => unknown).bind(target);
        if (prop !== "get") return fn;
        return (key: string, ...rest: unknown[]) => {
          if (key.endsWith("/manifest.json")) reads += 1;
          return fn(key, ...rest);
        };
      },
    });
    const counted = { ...env, R2_BUCKET: bucket } as typeof env;
    const result = await reindex(counted, "npm", name, NOW, BASE);
    expect(result.manifests).toBe(3);
    expect(reads).toBe(3);
  });
});
