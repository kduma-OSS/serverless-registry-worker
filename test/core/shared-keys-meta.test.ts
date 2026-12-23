import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Manifest } from "../../src/adapters/types";
import { upgradePackageEntries } from "../../src/core/cron";
import { listPackageSummaries } from "../../src/core/packages";
import { rebuildPackagesMeta } from "../../src/core/packagesMeta";
import {
  addPackageToMeta,
  manifestKey,
  readPackagesMeta,
  writeManifest,
} from "../../src/core/storage";
import { identityOf } from "../records";

// The valid npm names `@a/b__c` and `@a__b/c` encode to the same R2 keys, so they share the
// manifest prefix. These tests cover the meta (`_meta/packages.json`) paths that read it.

function manifestOf(eco: "npm" | "composer", name: string, version: string): Manifest {
  return {
    eco,
    name,
    version,
    files: [{ name: "a.tgz", size: 3, sha256: "a".repeat(64), role: "archive" }],
    published: "2026-10-01T00:00:00Z",
    publishedBy: "ci",
    yanked: false,
    native: { name, version },
  };
}

describe("old-format meta entries under a shared prefix", () => {
  async function seedLegacy(first: string, second: string): Promise<void> {
    await writeManifest(env, manifestOf("npm", first, "1.0.0"));
    await writeManifest(env, manifestOf("npm", second, "2.0.0"));
    await addPackageToMeta(env, "npm", first, { versions: 1, updated: "2026-10-01T00:00:00Z" });
  }

  it("lists only the package's own versions in the summaries", async () => {
    const first = "@y1/b__c";
    await seedLegacy(first, "@y1__b/c");
    const reader = identityOf("someone", "read", [{ eco: "npm", package: first, versions: "*" }]);
    const mine = (await listPackageSummaries(env, reader)).filter((p) => p.eco === "npm");
    expect(mine).toEqual([
      { eco: "npm", name: first, versions: [{ version: "1.0.0", yanked: false }] },
    ]);
  });

  it("upgrades the entry from the package's own manifests only", async () => {
    const first = "@y5/b__c";
    await seedLegacy(first, "@y5__b/c");
    expect(await upgradePackageEntries(env)).toBeGreaterThanOrEqual(1);
    const entry = (await readPackagesMeta(env)).npm[first];
    expect(entry?.names).toEqual(["1.0.0"]);
    expect(entry?.versions).toBe(1);
  });
});

describe("rebuildPackagesMeta with names that share keys", () => {
  it("records a lone @y2__b/c under its own name", async () => {
    await writeManifest(env, manifestOf("npm", "@y2__b/c", "1.0.0"));
    const meta = await rebuildPackagesMeta(env, "npm");
    expect(meta.npm["@y2__b/c"]?.versions).toBe(1);
    expect(meta.npm["@y2/b__c"]).toBeUndefined();
  });

  it("records each of two names with its own version count", async () => {
    await writeManifest(env, manifestOf("npm", "@y3/b__c", "1.0.0"));
    await writeManifest(env, manifestOf("npm", "@y3/b__c", "1.1.0"));
    await writeManifest(env, manifestOf("npm", "@y3__b/c", "2.0.0"));
    const meta = await rebuildPackagesMeta(env, "npm");
    expect(meta.npm["@y3/b__c"]?.versions).toBe(2);
    expect(meta.npm["@y3__b/c"]?.versions).toBe(1);
  });
});

describe("listPackageSummaries when a manifest cannot be read", () => {
  it("still lists the other packages, and this one with its fallback data", async () => {
    for (const name of ["y4/bad", "y4/ok"]) {
      await writeManifest(env, manifestOf("composer", name, "1.0.0"));
      await addPackageToMeta(env, "composer", name, {
        versions: 1,
        updated: "2026-10-01T00:00:00Z",
      });
    }
    const broken = manifestKey("composer", "y4/bad", "1.0.0");
    const bucket = new Proxy(env.R2_BUCKET, {
      get(target, prop) {
        const value: unknown = Reflect.get(target, prop, target);
        if (typeof value !== "function") return value;
        return async (...args: unknown[]) => {
          const result: unknown = await (value as (...a: unknown[]) => unknown).apply(target, args);
          if (prop === "get" && args[0] === broken && result !== null) {
            return { ...(result as object), text: () => Promise.reject(new Error("body")) };
          }
          return result;
        };
      },
    });
    const list = await listPackageSummaries(
      { ...env, R2_BUCKET: bucket },
      identityOf("someone", "admin"),
    );
    const mine = list.filter((p) => p.name.startsWith("y4/"));
    expect(mine.map((p) => p.name)).toEqual(["y4/bad", "y4/ok"]);
    expect(mine[0]?.versions).toEqual([{ version: "1.0.0", yanked: false }]);
  });
});

describe("listPackageSummaries with an old entry whose manifest cannot be read", () => {
  it("still lists the other packages, and this one with its fallback data", async () => {
    const shared = "@y6/b__c";
    await writeManifest(env, manifestOf("npm", shared, "1.0.0"));
    await writeManifest(env, manifestOf("composer", "y6/ok", "1.0.0"));
    await addPackageToMeta(env, "npm", shared, { versions: 1, updated: "2026-10-01T00:00:00Z" });
    await addPackageToMeta(env, "composer", "y6/ok", {
      versions: 1,
      updated: "2026-10-01T00:00:00Z",
    });
    const broken = manifestKey("npm", shared, "1.0.0");
    const bucket = new Proxy(env.R2_BUCKET, {
      get(target, prop) {
        const value: unknown = Reflect.get(target, prop, target);
        if (typeof value !== "function") return value;
        return async (...args: unknown[]) => {
          const result: unknown = await (value as (...a: unknown[]) => unknown).apply(target, args);
          if (prop === "get" && args[0] === broken && result !== null) {
            return { ...(result as object), text: () => Promise.reject(new Error("body")) };
          }
          return result;
        };
      },
    });
    const list = await listPackageSummaries(
      { ...env, R2_BUCKET: bucket },
      identityOf("someone", "admin"),
    );
    const mine = list.filter((p) => p.name.startsWith("@y6/") || p.name.startsWith("y6/"));
    expect(mine.map((p) => p.name)).toEqual(["y6/ok", "@y6/b__c"]);
    expect(mine.find((p) => p.name === shared)?.versions).toEqual([
      { version: "1.0.0", yanked: false },
    ]);
  });
});

describe("rebuildPackagesMeta with an ambiguous manifest that cannot be read", () => {
  it("rejects instead of recording the decoded name", async () => {
    const name = "@y7__b/c";
    await writeManifest(env, manifestOf("npm", name, "1.0.0"));
    const broken = manifestKey("npm", name, "1.0.0");
    const bucket = new Proxy(env.R2_BUCKET, {
      get(target, prop) {
        const value: unknown = Reflect.get(target, prop, target);
        if (typeof value !== "function") return value;
        return async (...args: unknown[]) => {
          const result: unknown = await (value as (...a: unknown[]) => unknown).apply(target, args);
          if (prop === "get" && args[0] === broken && result !== null) {
            return { ...(result as object), text: () => Promise.reject(new Error("body")) };
          }
          return result;
        };
      },
    });
    await expect(rebuildPackagesMeta({ ...env, R2_BUCKET: bucket }, "npm")).rejects.toThrow("body");
  });
});
