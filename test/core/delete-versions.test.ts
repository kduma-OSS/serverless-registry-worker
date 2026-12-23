import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { getAdapter } from "../../src/adapters/index";
import type { Adapter, Manifest } from "../../src/adapters/types";
import { deleteVersions, reindex } from "../../src/core/admin";
import { REPAIR_PREFIX, repairPackages } from "../../src/core/settle";
import {
  PACKAGES_META_KEY,
  depsGraphKey,
  fileKey,
  readDepsGraph,
  readIndex,
  readManifest,
  readPackagesMeta,
  writeManifest,
} from "../../src/core/storage";

// Deleting several versions of a package with one rebuild (`deleteVersions` of admin.ts).

const SEEDED = new Date("2026-10-28T10:12:00Z");
const NOW = new Date("2026-11-01T10:00:00Z");
const BASE = "https://packages.example.com";

function adapterOf(eco: string): Adapter {
  const found = getAdapter(env, eco);
  if (found === null) throw new Error(`no ${eco} adapter`);
  return found;
}
const composer = adapterOf("composer");

let counter = 0;
const unique = () => `acme/bulk${(counter += 1)}`;
const indexKeyOf = (name: string) => `composer/index/p2/${name}.json`;

async function seed(name: string, versions: string[]): Promise<void> {
  for (const version of versions) {
    const m: Manifest = {
      eco: "composer",
      name,
      version,
      files: [{ name: "a.zip", size: 3, sha256: "a".repeat(64), role: "archive" }],
      published: "2026-10-01T00:00:00Z",
      publishedBy: "ci-acme",
      yanked: false,
      native: { name, require: { "acme/dep": `^${version}` } },
    };
    await writeManifest(env, m);
    await env.R2_BUCKET.put(fileKey("composer", name, version, "a.zip"), "zip");
  }
  await reindex(env, "composer", name, SEEDED, BASE);
}

async function p2Versions(name: string): Promise<string[] | null> {
  const index = await readIndex(env, indexKeyOf(name));
  if (index === null) return null;
  const body = JSON.parse(index.body) as { packages: Record<string, { version?: string }[]> };
  return (body.packages[name] ?? []).map((v) => v.version ?? "").sort();
}

async function graphVersions(name: string): Promise<string[]> {
  return Object.keys((await readDepsGraph(env, "composer"))[name] ?? {}).sort();
}

async function markers(name: string): Promise<number> {
  const listed = await env.R2_BUCKET.list({ prefix: REPAIR_PREFIX });
  return listed.objects.filter((o) => o.key.includes(name.replace("/", "__"))).length;
}

interface Hooks {
  put?: (key: string) => void;
  delete?: (keys: string[]) => void;
}

/** The real bucket with hooks that run (and may throw) before a `put` or a `delete`. */
function hooked(hooks: Hooks): typeof env {
  const bucket = new Proxy(env.R2_BUCKET, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown;
      if (typeof value !== "function") return value;
      const call = (value as (...a: unknown[]) => unknown).bind(target);
      if (prop === "put") {
        return async (key: string, ...rest: unknown[]) => {
          hooks.put?.(key);
          return call(key, ...rest);
        };
      }
      if (prop === "delete") {
        return async (keys: string | string[]) => {
          hooks.delete?.(Array.isArray(keys) ? keys : [keys]);
          return call(keys);
        };
      }
      return call;
    },
  });
  return { ...env, R2_BUCKET: bucket };
}

describe("deleteVersions", () => {
  it("deletes the versions with one rebuild of the index, the graph and the meta entry", async () => {
    const name = unique();
    await seed(name, ["1.0.0", "1.1.0", "1.2.0", "2.0.0"]);
    const puts: string[] = [];
    const counted = hooked({ put: (key) => void puts.push(key) });

    const res = await deleteVersions(
      counted,
      composer,
      name,
      ["1.1.0", "9.9.9", "1.0.0", "1.1.0"],
      NOW,
      BASE,
    );

    // The missing version is skipped, the repeated one counts once.
    expect(res).toEqual({ eco: "composer", name, deletedVersions: ["1.1.0", "1.0.0"] });
    for (const version of ["1.0.0", "1.1.0"]) {
      expect(await readManifest(env, "composer", name, version)).toBeNull();
      expect(await env.R2_BUCKET.head(fileKey("composer", name, version, "a.zip"))).toBeNull();
    }
    for (const version of ["1.2.0", "2.0.0"]) {
      expect(await readManifest(env, "composer", name, version)).not.toBeNull();
      expect(await env.R2_BUCKET.head(fileKey("composer", name, version, "a.zip"))).not.toBeNull();
    }
    expect(await p2Versions(name)).toEqual(["1.2.0", "2.0.0"]);
    expect((await readDepsGraph(env, "composer"))[name]).toEqual({
      "1.2.0": { "acme/dep": "^1.2.0" },
      "2.0.0": { "acme/dep": "^2.0.0" },
    });
    expect((await readPackagesMeta(env)).composer[name]).toMatchObject({
      versions: 2,
      names: ["1.2.0", "2.0.0"],
      updated: "2026-11-01T10:00:00Z",
    });
    // One rebuild: each derived object is written once, after one marker.
    expect(puts.filter((k) => k === indexKeyOf(name))).toHaveLength(1);
    expect(puts.filter((k) => k === depsGraphKey("composer"))).toHaveLength(1);
    expect(puts.filter((k) => k === PACKAGES_META_KEY)).toHaveLength(1);
    expect(puts.filter((k) => k.startsWith(REPAIR_PREFIX))).toHaveLength(1);
    expect(puts.findIndex((k) => k.startsWith(REPAIR_PREFIX))).toBe(0);
    expect(await markers(name)).toBe(0);
  });

  it("lets a deleted version be published again", async () => {
    const name = unique();
    await seed(name, ["1.0.0", "1.1.0"]);
    await deleteVersions(env, composer, name, ["1.1.0"], NOW, BASE);
    await seed(name, ["1.1.0"]);
    expect(await p2Versions(name)).toEqual(["1.0.0", "1.1.0"]);
  });

  it("removes everything derived when no version is left", async () => {
    const name = unique();
    await seed(name, ["1.0.0", "1.1.0"]);
    const res = await deleteVersions(env, composer, name, ["1.0.0", "1.1.0"], NOW, BASE);
    expect(res.deletedVersions).toEqual(["1.0.0", "1.1.0"]);
    expect(await p2Versions(name)).toBeNull();
    expect(await graphVersions(name)).toEqual([]);
    expect((await readPackagesMeta(env)).composer[name]).toBeUndefined();
    expect(await markers(name)).toBe(0);
  });

  it("writes nothing when none of the versions exists", async () => {
    const name = unique();
    await seed(name, ["1.0.0"]);
    const writes: string[] = [];
    const counted = hooked({
      put: (key) => void writes.push(key),
      delete: (keys) => void writes.push(...keys),
    });
    const res = await deleteVersions(counted, composer, name, ["3.0.0"], NOW, BASE);
    expect(res.deletedVersions).toEqual([]);
    expect(await deleteVersions(counted, composer, name, [], NOW, BASE)).toMatchObject({
      deletedVersions: [],
    });
    expect(writes).toEqual([]);
    expect((await readPackagesMeta(env)).composer[name]?.updated).toBe("2026-10-28T10:12:00Z");
  });

  it("leaves the marker when a delete fails, and the repair converges", async () => {
    const name = unique();
    await seed(name, ["1.0.0", "1.1.0", "1.2.0"]);
    let deletes = 0;
    const failing = hooked({
      delete: (keys) => {
        if (keys.some((k) => k.startsWith(REPAIR_PREFIX))) return;
        deletes += 1;
        if (deletes === 2) throw new Error("R2 down");
      },
    });
    await expect(
      deleteVersions(failing, composer, name, ["1.0.0", "1.1.0"], NOW, BASE),
    ).rejects.toThrow("R2 down");

    // The first version is gone, nothing was rebuilt, and the markers say so.
    expect(await readManifest(env, "composer", name, "1.0.0")).toBeNull();
    expect(await readManifest(env, "composer", name, "1.1.0")).not.toBeNull();
    expect(await p2Versions(name)).toEqual(["1.0.0", "1.1.0", "1.2.0"]);
    expect(await markers(name)).toBe(2);

    await repairPackages(env, NOW, 1000, 100000);
    expect(await p2Versions(name)).toEqual(["1.1.0", "1.2.0"]);
    expect(await graphVersions(name)).toEqual(["1.1.0", "1.2.0"]);
    expect((await readPackagesMeta(env)).composer[name]?.names).toEqual(["1.1.0", "1.2.0"]);
    expect(await markers(name)).toBe(0);
  });

  it("leaves a marker when the rebuild fails", async () => {
    const name = unique();
    await seed(name, ["1.0.0", "1.1.0"]);
    const failing = hooked({
      put: (key) => {
        if (key === indexKeyOf(name)) throw new Error("R2 down");
      },
    });
    await expect(deleteVersions(failing, composer, name, ["1.0.0"], NOW, BASE)).rejects.toThrow(
      "R2 down",
    );
    expect(await readManifest(env, "composer", name, "1.0.0")).toBeNull();
    expect(await markers(name)).toBeGreaterThanOrEqual(1);
    await repairPackages(env, NOW, 1000, 100000);
    expect(await p2Versions(name)).toEqual(["1.1.0"]);
    expect(await graphVersions(name)).toEqual(["1.1.0"]);
    expect(await markers(name)).toBe(0);
  });

  it("leaves the versions of another package under the same keys alone", async () => {
    // `@bulk/a__b` and `@bulk__a/b` are stored under the same keys.
    const npm = adapterOf("npm");
    const mine = "@bulk/a__b";
    const other = "@bulk__a/b";
    const foreign: Manifest = {
      eco: "npm",
      name: other,
      version: "1.0.0",
      files: [{ name: "b-1.0.0.tgz", size: 3, sha256: "a".repeat(64), role: "archive" }],
      published: "2026-10-01T00:00:00Z",
      publishedBy: "ci-acme",
      yanked: false,
      native: { name: other, version: "1.0.0" },
    };
    await writeManifest(env, foreign);
    const res = await deleteVersions(env, npm, mine, ["1.0.0"], NOW, BASE);
    expect(res.deletedVersions).toEqual([]);
    expect(await readManifest(env, "npm", other, "1.0.0")).toEqual(foreign);
    expect(await markers("@bulk")).toBe(0);
    // Its owner can delete it.
    expect((await deleteVersions(env, npm, other, ["1.0.0"], NOW, BASE)).deletedVersions).toEqual([
      "1.0.0",
    ]);
    expect(await readManifest(env, "npm", other, "1.0.0")).toBeNull();
  });
});
