import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { getAdapter } from "../../src/adapters/index";
import type { Manifest } from "../../src/adapters/types";
import { deletePackage, deleteVersion, reindex, unyank, yank } from "../../src/core/admin";
import { ValidationError } from "../../src/core/errors";
import { commit, init } from "../../src/core/publish";
import { REPAIR_CURSOR_KEY, repairPackages, settlePackage } from "../../src/core/settle";
import {
  encodePackageName,
  fileKey,
  addPackageToMeta,
  manifestKey,
  packageMetaEntry,
  readDepsGraph,
  readIndex,
  readManifest,
  readPackagesMeta,
  readStagingResult,
  stagingKey,
  writeManifest,
  writeStagingResult,
} from "../../src/core/storage";
import { identityOf } from "../records";

const NOW = new Date("2026-10-28T10:12:00Z");
const T1 = new Date("2026-11-01T10:00:00Z");
const T2 = new Date("2026-11-02T10:00:00Z");
const BASE = "https://packages.example.com";
const ctx = { publicUrl: BASE };
const adapter = (() => {
  const a = getAdapter(env, "composer");
  if (a === null) throw new Error("composer adapter");
  return a;
})();

let counter = 0;
function unique(): string {
  counter += 1;
  return `acme/settle${counter}`;
}

function keysOf(m: Manifest): string[] {
  return adapter.buildIndex(m.name, [m], ctx).map((f) => f.key);
}

function manifestOf(name: string, version: string, extra: Partial<Manifest> = {}): Manifest {
  return {
    eco: "composer",
    name,
    version,
    files: [{ name: "a.zip", size: 3, sha256: "a".repeat(64), role: "archive" }],
    published: "2026-10-01T00:00:00Z",
    publishedBy: "ci-acme",
    yanked: false,
    native: { name, require: { "acme/dep": "^1.0" } },
    ...extra,
  };
}

async function store(name: string, versions: string[]): Promise<Manifest[]> {
  const all = versions.map((v) => manifestOf(name, v));
  for (const m of all) await writeManifest(env, m);
  return all;
}

const indexKeyOf = (name: string) => `composer/index/p2/${name}.json`;

async function indexFiles(name: string): Promise<string[]> {
  const listed = await env.R2_BUCKET.list({ prefix: "composer/index/" });
  return listed.objects.filter((o) => o.key.includes(name)).map((o) => o.key);
}

interface Hooks {
  put?: (key: string) => Promise<void>;
  get?: (key: string) => Promise<void>;
  delete?: () => Promise<void>;
  list?: (prefix: string | undefined) => Promise<void>;
}

/** The real bucket with hooks that run before a `put`, `get` or `delete`. */
function hooked(hooks: Hooks): typeof env {
  const bucket = new Proxy(env.R2_BUCKET, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown;
      if (typeof value !== "function") return value;
      const call = (value as (...a: unknown[]) => unknown).bind(target);
      if (prop === "put") {
        return async (key: string, ...rest: unknown[]) => {
          await hooks.put?.(key);
          return call(key, ...rest);
        };
      }
      if (prop === "get") {
        return async (key: string, ...rest: unknown[]) => {
          await hooks.get?.(key);
          return call(key, ...rest);
        };
      }
      if (prop === "list") {
        return async (options?: R2ListOptions) => {
          await hooks.list?.(options?.prefix);
          return call(options);
        };
      }
      if (prop === "delete") {
        return async (...rest: unknown[]) => {
          await hooks.delete?.();
          return call(...rest);
        };
      }
      return call;
    },
  });
  return { ...env, R2_BUCKET: bucket };
}

function once(fn: () => Promise<unknown>): () => Promise<void> {
  let fired = false;
  return async () => {
    if (fired) return;
    fired = true;
    await fn();
  };
}

/** `once()` that only counts calls for which `match(key)` holds. */
function onceFor(fn: () => Promise<unknown>, match: (key: string) => boolean) {
  const run = once(fn);
  return async (key: string): Promise<void> => {
    if (match(key)) await run();
  };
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

const markerPrefix = (name: string) => `_meta/repair/composer/${encodePackageName(name)}/`;
const manifestPrefix = (name: string) => `composer/pkg/${encodePackageName(name)}/`;

async function markerKeys(prefix = "_meta/repair/"): Promise<string[]> {
  return (await env.R2_BUCKET.list({ prefix })).objects.map((o) => o.key);
}

async function clearRepair(): Promise<void> {
  const keys = await markerKeys();
  await env.R2_BUCKET.delete([...keys, REPAIR_CURSOR_KEY]);
}

describe("settlePackage", () => {
  it("writes the index, the graph and the meta entry from the manifests", async () => {
    const name = unique();
    const [first] = await store(name, ["1.0.0", "1.1.0"]);
    const settled = await settlePackage(env, adapter, name, ctx, NOW, {
      target: { version: "1.0.0" },
      indexKeys: keysOf(first as Manifest),
      deps: "target",
      touch: true,
    });
    expect(settled.manifests.map((m) => m.version)).toEqual(["1.0.0", "1.1.0"]);
    expect(settled.targetPresent).toBe(true);
    expect(await readIndex(env, indexKeyOf(name))).not.toBeNull();
    expect(Object.keys((await readDepsGraph(env, "composer"))[name] ?? {})).toEqual(["1.0.0"]);
    expect((await readPackagesMeta(env)).composer[name]?.updated).toBe("2026-10-28T10:12:00Z");
  });

  it("deletes the derived state only when no manifest object is present", async () => {
    const name = unique();
    const [only] = await store(name, ["1.0.0"]);
    const options = { deps: "all", touch: true, indexKeys: keysOf(only as Manifest) } as const;
    await settlePackage(env, adapter, name, ctx, NOW, options);
    expect(await indexFiles(name)).not.toEqual([]);

    // Present but not a valid manifest: nothing is deleted or rewritten, and a rebuild of
    // the whole package refuses to replace its graph entries.
    await env.R2_BUCKET.put(manifestKey("composer", name, "1.0.0"), "{ not json");
    expect(await code(settlePackage(env, adapter, name, ctx, NOW, options))).toBe("internal_error");
    expect(Object.keys((await readDepsGraph(env, "composer"))[name] ?? {})).toEqual(["1.0.0"]);
    const settled = await settlePackage(env, adapter, name, ctx, NOW, {
      target: { version: "9.9.9" },
      deps: "target",
      touch: true,
      indexKeys: options.indexKeys,
    });
    expect(settled.manifests).toEqual([]);
    expect(await indexFiles(name)).not.toEqual([]);
    expect((await readPackagesMeta(env)).composer[name]).toBeDefined();

    await env.R2_BUCKET.delete(manifestKey("composer", name, "1.0.0"));
    await settlePackage(env, adapter, name, ctx, NOW, options);
    expect(await indexFiles(name)).toEqual([]);
    expect((await readPackagesMeta(env)).composer[name]).toBeUndefined();
    expect((await readDepsGraph(env, "composer"))[name]).toBeUndefined();
  });

  it("never deletes index files without known keys", async () => {
    const name = unique();
    const [only] = await store(name, ["1.0.0"]);
    await settlePackage(env, adapter, name, ctx, NOW, {
      deps: "all",
      touch: true,
      indexKeys: keysOf(only as Manifest),
    });
    await env.R2_BUCKET.delete(manifestKey("composer", name, "1.0.0"));
    await settlePackage(env, adapter, name, ctx, NOW, { deps: "all", touch: true });
    expect(await indexFiles(name)).not.toEqual([]);
  });

  it("sets or removes the graph entry of the target, and refuses an invalid one", async () => {
    const name = unique();
    const [one, two] = await store(name, ["1.0.0", "1.1.0"]);
    const sample = one as Manifest;
    const run = (version: string) =>
      settlePackage(env, adapter, name, ctx, NOW, {
        target: { version },
        indexKeys: keysOf(sample),
        deps: "target",
        touch: false,
      });
    await run("1.0.0");
    await run("1.1.0");
    expect(Object.keys((await readDepsGraph(env, "composer"))[name] ?? {})).toEqual([
      "1.0.0",
      "1.1.0",
    ]);

    await env.R2_BUCKET.delete(manifestKey("composer", name, "1.1.0"));
    const gone = await run("1.1.0");
    expect(gone.targetPresent).toBe(false);
    expect(Object.keys((await readDepsGraph(env, "composer"))[name] ?? {})).toEqual(["1.0.0"]);

    await env.R2_BUCKET.put(manifestKey("composer", name, "1.1.0"), "{}");
    expect(await code(run("1.1.0"))).toBe("internal_error");
    expect(two).toBeDefined();
  });

  it("advances `updated` only with touch, and never backwards", async () => {
    const name = unique();
    const [one, two] = await store(name, ["1.0.0", "2.0.0"]);
    const updated = async () => (await readPackagesMeta(env)).composer[name]?.updated;
    const run = (now: Date, touch: boolean) =>
      settlePackage(env, adapter, name, ctx, now, {
        target: { version: "1.0.0" },
        indexKeys: keysOf(one as Manifest),
        deps: "target",
        touch,
      });
    await run(NOW, true);
    await run(T1, false);
    expect(await updated()).toBe("2026-10-28T10:12:00Z");
    await run(T1, true);
    expect(await updated()).toBe("2026-11-01T10:00:00Z");
    await run(NOW, true);
    expect(await updated()).toBe("2026-11-01T10:00:00Z");
    // A change of the entry beyond `updated` is recorded even without touch.
    await writeManifest(env, { ...(two as Manifest), yanked: true }, { overwrite: true });
    await run(T2, false);
    expect((await readPackagesMeta(env)).composer[name]?.latestYanked).toBe(true);
    expect(await updated()).toBe("2026-11-02T10:00:00Z");
  });

  it("deletes every index key it knows once no manifest is left", async () => {
    const name = unique();
    const [one] = await store(name, ["1.0.0"]);
    await settlePackage(env, adapter, name, ctx, NOW, { deps: "all", touch: true });
    const stale = indexKeyOf(`${name}~extra`);
    await env.R2_BUCKET.put(stale, "{}");
    await env.R2_BUCKET.delete(manifestKey("composer", name, "1.0.0"));
    await settlePackage(env, adapter, name, ctx, NOW, {
      deps: "all",
      touch: true,
      indexKeys: [...keysOf(one as Manifest), stale],
    });
    expect(await indexFiles(name)).toEqual([]);
  });

  it("fails after five rounds when the manifests keep changing", async () => {
    const name = unique();
    const [one] = await store(name, ["1.0.0"]);
    let n = 0;
    const busy = hooked({
      put: async (key) => {
        if (key !== indexKeyOf(name)) return;
        n += 1;
        await writeManifest(env, manifestOf(name, `1.0.${n}`));
      },
    });
    const run = settlePackage(busy, adapter, name, ctx, NOW, {
      deps: "all",
      touch: true,
      indexKeys: keysOf(one as Manifest),
    });
    expect(await code(run)).toBe("internal_error");
    const markers = await env.R2_BUCKET.list({
      prefix: `_meta/repair/composer/${encodePackageName(name)}/`,
    });
    expect(markers.objects).toHaveLength(1);
  });

  it("leaves one marker when a later round fails after an earlier one wrote", async () => {
    await clearRepair();
    const name = unique();
    const [one] = await store(name, ["1.0.0"]);
    let lists = 0;
    const flaky = hooked({
      put: onceFor(
        async () => {
          await writeManifest(env, manifestOf(name, "1.0.1"));
        },
        (key) => key === indexKeyOf(name),
      ),
      list: async (p) => {
        if (p !== manifestPrefix(name)) return;
        lists += 1;
        // Listings: 1 and 2 are round 1 (read, check), 3 is the first of round 2.
        if (lists === 3) throw new Error("r2 down");
      },
    });
    const run = settlePackage(flaky, adapter, name, ctx, NOW, {
      deps: "all",
      touch: true,
      indexKeys: keysOf(one as Manifest),
    });
    await expect(run).rejects.toThrow("r2 down");
    expect(await markerKeys(markerPrefix(name))).toHaveLength(1);
    await clearRepair();
  });

  it("leaves no marker when the first listing fails before anything is written", async () => {
    await clearRepair();
    const name = unique();
    const [one] = await store(name, ["1.0.0"]);
    const down = hooked({
      list: async (p) => {
        if (p === manifestPrefix(name)) throw new Error("r2 down");
      },
    });
    const run = settlePackage(down, adapter, name, ctx, NOW, {
      deps: "all",
      touch: true,
      indexKeys: keysOf(one as Manifest),
    });
    await expect(run).rejects.toThrow("r2 down");
    expect(await markerKeys()).toEqual([]);
  });

  it("reports the original error when the marker cannot be written", async () => {
    await clearRepair();
    const name = unique();
    const [one] = await store(name, ["1.0.0"]);
    let lists = 0;
    let markerPuts = 0;
    const broken = hooked({
      put: async (key) => {
        if (!key.startsWith("_meta/repair/")) return;
        markerPuts += 1;
        throw new Error("marker down");
      },
      list: async (p) => {
        if (p !== manifestPrefix(name)) return;
        lists += 1;
        if (lists === 2) throw new Error("list down");
      },
    });
    const run = settlePackage(broken, adapter, name, ctx, NOW, {
      deps: "all",
      touch: true,
      indexKeys: keysOf(one as Manifest),
    });
    await expect(run).rejects.toThrow("list down");
    expect(markerPuts).toBe(1);
    expect(await markerKeys()).toEqual([]);
  });

  it("keeps the time of a removed entry when an older reindex recreates it unchanged", async () => {
    const name = unique();
    const first = manifestOf(name, "1.0.0");
    const entryAt = (updated: string) => packageMetaEntry(adapter, [first], updated);
    // The entry of a version published at T2, whose manifest the repair's listing misses.
    await addPackageToMeta(env, "composer", name, entryAt("2026-11-02T10:00:00Z"));
    let lists = 0;
    const racing = hooked({
      list: async (prefix) => {
        if (!prefix?.startsWith(manifestPrefix(name))) return;
        lists += 1;
        // The verification listing of round one: the manifest has appeared and a reindex run
        // at an older time put back an entry identical to the one that was removed.
        if (lists !== 2) return;
        await writeManifest(env, first);
        await addPackageToMeta(env, "composer", name, entryAt("2026-10-01T00:00:00Z"));
      },
    });
    await settlePackage(racing, adapter, name, ctx, T1, { deps: "all", touch: false });
    expect(lists).toBe(4);
    expect((await readPackagesMeta(env)).composer[name]).toEqual(entryAt("2026-11-02T10:00:00Z"));
  });

  it("replaces the original marker with a fresh one when the repair keeps being overtaken", async () => {
    await clearRepair();
    const name = unique();
    const [one] = await store(name, ["1.0.0"]);
    const key = `${markerPrefix(name)}${crypto.randomUUID()}.json`;
    await env.R2_BUCKET.put(
      key,
      JSON.stringify({
        eco: "composer",
        name,
        publicUrl: BASE,
        indexKeys: keysOf(one as Manifest),
        at: "2026-11-01T00:00:00Z",
      }),
    );
    let n = 0;
    const busy = hooked({
      put: async (k) => {
        if (k !== indexKeyOf(name)) return;
        n += 1;
        await writeManifest(env, manifestOf(name, `1.0.${n}`));
      },
    });
    expect(await repairPackages({ ...busy, ECOSYSTEMS: "composer" }, T1)).toBe(0);
    const left = await markerKeys();
    expect(left).toHaveLength(1);
    expect(left).not.toContain(key);
    await clearRepair();
  });

  it("keeps one marker, with the original keys, while a repair keeps failing after writing", async () => {
    await clearRepair();
    const name = unique();
    const [one] = await store(name, ["1.0.0"]);
    const original = keysOf(one as Manifest);
    await env.R2_BUCKET.put(
      `${markerPrefix(name)}${crypto.randomUUID()}.json`,
      JSON.stringify({
        eco: "composer",
        name,
        publicUrl: BASE,
        indexKeys: original,
        at: "2026-11-01T00:00:00Z",
      }),
    );
    let broken = true;
    const bad = hooked({
      put: async (k) => {
        if (broken && k === "_meta/packages.json") throw new Error("boom");
      },
    });
    for (let i = 0; i < 4; i++) {
      const at = new Date(T1.getTime() + i * 3600_000);
      expect(await repairPackages({ ...bad, ECOSYSTEMS: "composer" }, at)).toBe(0);
      const keys = await markerKeys(markerPrefix(name));
      expect(keys).toHaveLength(1);
      const object = await env.R2_BUCKET.get(keys[0] as string);
      if (object === null) throw new Error("marker");
      const stored = JSON.parse(await object.text()) as { indexKeys: string[] };
      for (const k of original) expect(stored.indexKeys).toContain(k);
    }
    broken = false;
    expect(await repairPackages({ ...bad, ECOSYSTEMS: "composer" }, T2)).toBe(1);
    expect(await markerKeys(markerPrefix(name))).toEqual([]);
  });

  it("keeps the original marker and adds none when the repair fails before writing", async () => {
    await clearRepair();
    const name = unique();
    const [one] = await store(name, ["1.0.0"]);
    const key = `${markerPrefix(name)}${crypto.randomUUID()}.json`;
    await env.R2_BUCKET.put(
      key,
      JSON.stringify({
        eco: "composer",
        name,
        publicUrl: BASE,
        indexKeys: keysOf(one as Manifest),
        at: "2026-11-01T00:00:00Z",
      }),
    );
    const down = hooked({
      list: async (p) => {
        if (p === manifestPrefix(name)) throw new Error("r2 down");
      },
    });
    for (let i = 0; i < 3; i++) {
      expect(await repairPackages({ ...down, ECOSYSTEMS: "composer" }, T1)).toBe(0);
      expect(await markerKeys(markerPrefix(name))).toEqual([key]);
    }
    await clearRepair();
  });
});

describe("operations that overlap a rebuild", () => {
  async function prepare(name: string, version: string): Promise<string> {
    const bytes = new TextEncoder().encode(`zip ${version}`);
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    const sha = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
    const who = publisher();
    const started = await init(
      env,
      who,
      {
        eco: "composer",
        name,
        version,
        files: [{ name: "lib.zip", size: bytes.length, sha256: sha }],
        manifest: { name, type: "library" },
      },
      NOW,
    );
    await env.R2_BUCKET.put(stagingKey(started.uploadId, "lib.zip"), bytes, { sha256: sha });
    return started.uploadId;
  }

  const publisher = () =>
    identityOf("ci-acme", "publish", [{ eco: "composer", package: "acme/*", versions: "*" }]);

  async function publishVersion(e: typeof env, name: string, version: string) {
    return commit(e, publisher(), { uploadId: await prepare(name, version) }, NOW, BASE);
  }

  async function seedAll(name: string, versions: string[]): Promise<void> {
    for (const m of await store(name, versions)) {
      await env.R2_BUCKET.put(fileKey("composer", name, m.version, "a.zip"), "zip");
    }
    await settlePackage(env, adapter, name, ctx, NOW, { deps: "all", touch: true });
  }

  async function offered(name: string): Promise<string[]> {
    const stored = await readIndex(env, indexKeyOf(name));
    if (stored === null) return [];
    const body = JSON.parse(stored.body) as { packages: Record<string, { version?: string }[]> };
    return (body.packages[name] ?? []).map((v) => v.version ?? "").sort();
  }

  it("publish keeps a yank of another version that lands during its rebuild", async () => {
    const name = unique();
    await seedAll(name, ["1.0.0", "2.0.0"]);
    const yankNewest = once(() => yank(env, "composer", name, "2.0.0", T1, BASE));
    const racing = hooked({
      put: async (key) => {
        if (key === indexKeyOf(name)) await yankNewest();
      },
    });
    await publishVersion(racing, name, "1.5.0");
    expect(await offered(name)).toEqual(["1.0.0", "1.5.0"]);
    const entry = (await readPackagesMeta(env)).composer[name];
    expect(entry?.names).toEqual(["1.0.0", "1.5.0", "2.0.0"]);
    expect(entry?.latestYanked).toBe(true);
  });

  it("deleteVersion keeps an unyank of another version that lands during its rebuild", async () => {
    const name = unique();
    await seedAll(name, ["1.0.0", "1.1.0", "2.0.0"]);
    await yank(env, "composer", name, "2.0.0", NOW, BASE);
    const restore = once(() => unyank(env, "composer", name, "2.0.0", T1, BASE));
    const racing = hooked({
      put: async (key) => {
        if (key === indexKeyOf(name)) await restore();
      },
    });
    await deleteVersion(racing, "composer", name, "1.0.0", T2, BASE);
    expect(await offered(name)).toEqual(["1.1.0", "2.0.0"]);
    const entry = (await readPackagesMeta(env)).composer[name];
    expect(entry?.names).toEqual(["1.1.0", "2.0.0"]);
    expect(entry?.latestYanked).toBe(false);
    expect(Object.keys((await readDepsGraph(env, "composer"))[name] ?? {}).sort()).toEqual([
      "1.1.0",
      "2.0.0",
    ]);
  });

  it("deletePackage leaves a version published mid-delete visible", async () => {
    const name = unique();
    await seedAll(name, ["1.0.0", "1.1.0"]);
    const land = once(() => publishVersion(env, name, "3.0.0"));
    const racing = hooked({ delete: land });
    const res = await deletePackage(racing, "composer", name, BASE, T1);
    expect(res.deletedVersions.sort()).toEqual(["1.0.0", "1.1.0"]);
    expect(await offered(name)).toEqual(["3.0.0"]);
    expect((await readPackagesMeta(env)).composer[name]?.names).toEqual(["3.0.0"]);
    expect(Object.keys((await readDepsGraph(env, "composer"))[name] ?? {})).toEqual(["3.0.0"]);
  });

  it("deletePackage still removes everything when nothing lands", async () => {
    const name = unique();
    await seedAll(name, ["1.0.0"]);
    await deletePackage(env, "composer", name, BASE, T1);
    expect(await indexFiles(name)).toEqual([]);
    expect((await readPackagesMeta(env)).composer[name]).toBeUndefined();
  });

  it("reindex cleans up when the last version is deleted after it read it", async () => {
    const name = unique();
    await seedAll(name, ["1.0.0"]);
    const drop = once(() => deleteVersion(env, "composer", name, "1.0.0", T1, BASE));
    const racing = hooked({
      get: async (key) => {
        if (key === indexKeyOf(name)) await drop();
      },
    });
    expect(await code(reindex(racing, "composer", name, T2, BASE))).toBe("not_found");
    expect(await indexFiles(name)).toEqual([]);
    expect((await readPackagesMeta(env)).composer[name]).toBeUndefined();
  });

  it("deletePackage keeps a version published between its listing and the meta read", async () => {
    const name = unique();
    await seedAll(name, ["1.0.0"]);
    await env.R2_BUCKET.delete(manifestKey("composer", name, "1.0.0"));
    const land = once(() => publishVersion(env, name, "3.0.0"));
    const racing = hooked({
      get: async (key) => {
        if (key === "_meta/packages.json") await land();
      },
    });
    const res = await deletePackage(racing, "composer", name, BASE, T1);
    expect(res.deletedVersions).toEqual([]);
    expect(await offered(name)).toEqual(["3.0.0"]);
    expect((await readPackagesMeta(env)).composer[name]?.names).toEqual(["3.0.0"]);
    expect(Object.keys((await readDepsGraph(env, "composer"))[name] ?? {})).toEqual(["3.0.0"]);
  });

  it("reindex keeps the graph when no manifest of the package can be decoded", async () => {
    const name = unique();
    await seedAll(name, ["1.0.0"]);
    await env.R2_BUCKET.put(manifestKey("composer", name, "1.0.0"), "{ not json");
    expect(await code(reindex(env, "composer", name, T1, BASE))).toBe("internal_error");
    expect(Object.keys((await readDepsGraph(env, "composer"))[name] ?? {})).toEqual(["1.0.0"]);
    expect(await offered(name)).toEqual(["1.0.0"]);
  });

  it("a commit whose rebuild did not settle is finished by a retry", async () => {
    const name = unique();
    await seedAll(name, ["1.0.0"]);
    const uploadId = await prepare(name, "2.0.0");
    const prefix = `composer/pkg/${encodePackageName(name)}/`;
    let active = true;
    let lists = 0;
    let extra = 0;
    const busy = hooked({
      list: async (p) => {
        if (!active || p !== prefix) return;
        lists += 1;
        // Every second listing is the check after a round: change a manifest before it.
        if (lists % 2 === 0) {
          extra += 1;
          await writeManifest(env, manifestOf(name, `0.0.${extra}`));
        }
      },
    });
    expect(await code(commit(busy, publisher(), { uploadId }, NOW, BASE))).toBe("internal_error");
    active = false;
    const stored = await readStagingResult(env, uploadId);
    expect(stored?.settled).toBe(false);

    const retry = await commit(env, publisher(), { uploadId }, T1, BASE);
    expect(retry).toEqual(stored?.response);
    expect(await offered(name)).toContain("2.0.0");
    expect((await readStagingResult(env, uploadId))?.settled).toBeUndefined();
    expect(await commit(env, publisher(), { uploadId }, T2, BASE)).toEqual(retry);
  });

  describe("a commit whose promotion fails", () => {
    const finalKey = (name: string) => fileKey("composer", name, "2.0.0", "lib.zip");

    it("rebuilds after the rollback when a rebuild indexed its manifest", async () => {
      const name = unique();
      await seedAll(name, ["1.0.0"]);
      const uploadId = await prepare(name, "2.0.0");
      const racing = hooked({
        put: onceFor(
          async () => {
            // Its rebuild indexes the provisional manifest of 2.0.0.
            await yank(env, "composer", name, "1.0.0", T1, BASE);
            throw new Error("R2 down");
          },
          (key) => key === finalKey(name),
        ),
      });
      expect(await code(commit(racing, publisher(), { uploadId }, NOW, BASE))).toBe(
        "upload_mismatch",
      );
      expect(await readManifest(env, "composer", name, "2.0.0")).toBeNull();
      expect(await offered(name)).not.toContain("2.0.0");
      expect((await readPackagesMeta(env)).composer[name]?.names).toEqual(["1.0.0"]);
      expect(Object.keys((await readDepsGraph(env, "composer"))[name] ?? {})).toEqual(["1.0.0"]);
    });

    it("leaves nothing of a version that deletePackage rebuilt while it was provisional", async () => {
      const name = unique();
      await seedAll(name, ["1.0.0"]);
      await env.R2_BUCKET.delete(manifestKey("composer", name, "1.0.0"));
      const uploadId = await prepare(name, "2.0.0");
      let reached: () => void = () => undefined;
      const atPromotion = new Promise<void>((resolve) => (reached = resolve));
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const second = hooked({
        put: async (key) => {
          if (key !== finalKey(name)) return;
          // The manifest exists now; the delete's rebuild may run before promotion fails.
          reached();
          await gate;
          throw new Error("R2 down");
        },
      });
      let commitRun: Promise<unknown> = Promise.resolve();
      const start = once(async () => {
        commitRun = commit(second, publisher(), { uploadId }, NOW, BASE);
        commitRun.catch(() => undefined);
        await atPromotion;
      });
      const racing = hooked({
        get: async (key) => {
          if (key === "_meta/packages.json") await start();
        },
      });
      await deletePackage(racing, "composer", name, BASE, T1);
      // Its rebuild has run with the provisional manifest in place.
      release();
      expect(await code(commitRun)).toBe("upload_mismatch");
      expect(await indexFiles(name)).toEqual([]);
      expect((await readPackagesMeta(env)).composer[name]).toBeUndefined();
      expect((await readDepsGraph(env, "composer"))[name]).toBeUndefined();
    });

    it("leaves a marker when the rebuild after the rollback fails, and reports the original", async () => {
      await clearRepair();
      const name = unique();
      await seedAll(name, ["1.0.0"]);
      const uploadId = await prepare(name, "2.0.0");
      let failed = false;
      const racing = hooked({
        put: onceFor(
          async () => {
            await yank(env, "composer", name, "1.0.0", T1, BASE);
            failed = true;
            throw new Error("R2 down");
          },
          (key) => key === finalKey(name),
        ),
        list: async (p) => {
          if (failed && p === manifestPrefix(name)) throw new Error("list down");
        },
      });
      expect(await code(commit(racing, publisher(), { uploadId }, NOW, BASE))).toBe(
        "upload_mismatch",
      );
      expect(await offered(name)).toContain("2.0.0");
      expect(await markerKeys(markerPrefix(name))).not.toEqual([]);

      expect(await repairPackages({ ...env, ECOSYSTEMS: "composer" }, T2)).toBe(1);
      expect(await offered(name)).not.toContain("2.0.0");
      expect((await readPackagesMeta(env)).composer[name]?.names).toEqual(["1.0.0"]);
      expect(Object.keys((await readDepsGraph(env, "composer"))[name] ?? {})).toEqual(["1.0.0"]);
      await clearRepair();
    });
  });

  describe("resuming a commit that did not settle", () => {
    /** Commits 2.0.0 with a rebuild that never settles; returns what a retry needs. */
    async function leavePending(name: string) {
      await seedAll(name, ["1.0.0"]);
      const uploadId = await prepare(name, "2.0.0");
      let lists = 0;
      let extra = 0;
      const busy = hooked({
        list: async (p) => {
          if (p !== manifestPrefix(name)) return;
          lists += 1;
          if (lists % 2 === 0) {
            extra += 1;
            await writeManifest(env, manifestOf(name, `0.0.${extra}`));
          }
        },
      });
      expect(await code(commit(busy, publisher(), { uploadId }, NOW, BASE))).toBe("internal_error");
      const stored = await readStagingResult(env, uploadId);
      expect(stored?.settled).toBe(false);
      await clearRepair();
      return { uploadId, stored };
    }

    const pendingOf = async (uploadId: string) => (await readStagingResult(env, uploadId))?.settled;

    it("checks the current publish grant before resuming", async () => {
      const name = unique();
      const { uploadId } = await leavePending(name);
      const other = identityOf("ci-acme", "publish", [
        { eco: "composer", package: "other/*", versions: "*" },
      ]);
      expect(await code(commit(env, other, { uploadId }, T1, BASE))).toBe("forbidden");
      expect(await pendingOf(uploadId)).toBe(false);
    });

    it("checks the scopes of a login token before resuming", async () => {
      const name = unique();
      const { uploadId } = await leavePending(name);
      const login = {
        ...publisher(),
        scopes: [{ eco: "composer" as const, package: name, version: "9.9.9" }],
      };
      expect(await code(commit(env, login, { uploadId }, T1, BASE))).toBe("forbidden");
      expect(await pendingOf(uploadId)).toBe(false);
    });

    it("stays pending while the ecosystem is disabled and finishes once it is enabled", async () => {
      const name = unique();
      const { uploadId, stored } = await leavePending(name);
      const disabled = { ...env, ECOSYSTEMS: "npm" };
      expect(await code(commit(disabled, publisher(), { uploadId }, T1, BASE))).toBe(
        "invalid_request",
      );
      expect(await pendingOf(uploadId)).toBe(false);

      expect(await commit(env, publisher(), { uploadId }, T2, BASE)).toEqual(stored?.response);
      expect(await offered(name)).toContain("2.0.0");
      expect(await pendingOf(uploadId)).toBeUndefined();
    });

    it("does not bump `updated` when the resume finds the version deleted meanwhile", async () => {
      const name = unique();
      const { uploadId } = await leavePending(name);
      await deleteVersion(env, "composer", name, "2.0.0", T1, BASE);
      await commit(env, publisher(), { uploadId }, T2, BASE);
      expect(await pendingOf(uploadId)).toBeUndefined();
      expect(await offered(name)).not.toContain("2.0.0");
      expect((await readPackagesMeta(env)).composer[name]?.updated).toBe("2026-11-01T10:00:00Z");
      await clearRepair();
    });

    it("keeps a stored result with a damaged response pending", async () => {
      const name = unique();
      const { uploadId, stored } = await leavePending(name);
      await writeStagingResult(env, uploadId, {
        publishedBy: "ci-acme",
        committedAt: "2026-10-28T10:12:00Z",
        response: { ...stored?.response, name: 5 },
        settled: false,
      });
      expect(await code(commit(env, publisher(), { uploadId }, T1, BASE))).toBe("internal_error");
      expect(await pendingOf(uploadId)).toBe(false);
    });

    it("leaves a marker when the first rebuild fails before it wrote anything", async () => {
      await clearRepair();
      const name = unique();
      await seedAll(name, ["1.0.0"]);
      const uploadId = await prepare(name, "2.0.0");
      const down = hooked({
        list: async (p) => {
          if (p === manifestPrefix(name)) throw new Error("r2 down");
        },
      });
      await expect(commit(down, publisher(), { uploadId }, NOW, BASE)).rejects.toThrow("r2 down");
      expect(await markerKeys(markerPrefix(name))).not.toEqual([]);

      expect(await repairPackages({ ...env, ECOSYSTEMS: "composer" }, T1)).toBe(1);
      expect(await offered(name)).toContain("2.0.0");
      await clearRepair();
    });
  });

  it("deleteVersion leaves a marker when verification fails after a publish landed", async () => {
    await clearRepair();
    const name = unique();
    await seedAll(name, ["1.0.0", "1.1.0"]);
    let failList = false;
    const racing = hooked({
      put: async (key) => {
        if (key !== indexKeyOf(name) || failList) return;
        await publishVersion(env, name, "3.0.0");
        failList = true;
      },
      list: async (p) => {
        if (failList && p === manifestPrefix(name)) throw new Error("r2 down");
      },
    });
    const run = deleteVersion(racing, "composer", name, "1.0.0", T1, BASE);
    await expect(run).rejects.toThrow("r2 down");
    await expect(run).rejects.not.toBeInstanceOf(ValidationError);
    // Two: the one written before the delete, and the rebuild's own (the hourly repair may
    // consume the first while the request still runs, so each failure leaves a fresh one).
    expect(await markerKeys(markerPrefix(name))).toHaveLength(2);

    expect(await repairPackages({ ...env, ECOSYSTEMS: "composer" }, T2)).toBe(1);
    expect(await offered(name)).toEqual(["1.1.0", "3.0.0"]);
    expect(await markerKeys(markerPrefix(name))).toEqual([]);
    await clearRepair();
  });

  it("deleteVersion leaves a marker when the repair consumed its pre-written one", async () => {
    await clearRepair();
    const name = unique();
    await seedAll(name, ["1.0.0", "1.1.0"]);
    const interfere = once(async () => {
      // The hourly repair runs now: it settles the package and removes the first marker, then
      // a stale index lands, as an overlapping request's write could leave it.
      await repairPackages({ ...env, ECOSYSTEMS: "composer" }, T1);
      await env.R2_BUCKET.put(indexKeyOf(name), JSON.stringify({ packages: { [name]: [] } }));
      throw new Error("r2 down");
    });
    const racing = hooked({
      list: async (p) => {
        if (p === manifestPrefix(name)) await interfere();
      },
    });
    await expect(deleteVersion(racing, "composer", name, "1.0.0", T1, BASE)).rejects.toThrow(
      "r2 down",
    );
    expect(await markerKeys(markerPrefix(name))).not.toEqual([]);

    expect(await repairPackages({ ...env, ECOSYSTEMS: "composer" }, T2)).toBe(1);
    expect(await offered(name)).toEqual(["1.1.0"]);
    expect(await markerKeys()).toEqual([]);
  });

  it("deleteVersion leaves a marker when it fails before the rebuild wrote anything", async () => {
    await clearRepair();
    const name = unique();
    await seedAll(name, ["1.0.0"]);
    const down = hooked({
      list: async (p) => {
        if (p === manifestPrefix(name)) throw new Error("r2 down");
      },
    });
    await expect(deleteVersion(down, "composer", name, "1.0.0", T1, BASE)).rejects.toThrow(
      "r2 down",
    );
    // Two, as above: the one written before the delete and the rebuild's own.
    expect(await markerKeys(markerPrefix(name))).toHaveLength(2);
    // The version is gone, so a retry of the delete cannot repair anything.
    expect(await code(deleteVersion(env, "composer", name, "1.0.0", T1, BASE))).toBe("not_found");

    expect(await repairPackages({ ...env, ECOSYSTEMS: "composer" }, T2)).toBe(1);
    expect(await offered(name)).toEqual([]);
    expect((await readPackagesMeta(env)).composer[name]).toBeUndefined();
    expect(await markerKeys()).toEqual([]);
  });

  it("deleteVersion and deletePackage leave no marker once they succeed", async () => {
    await clearRepair();
    const name = unique();
    await seedAll(name, ["1.0.0", "1.1.0"]);
    await deleteVersion(env, "composer", name, "1.0.0", T1, BASE);
    await deletePackage(env, "composer", name, BASE, T2);
    expect(await markerKeys()).toEqual([]);
  });

  it("a removal that takes the entry of a newer publish does not move `updated` back", async () => {
    const name = unique();
    await seedAll(name, ["1.0.0"]);
    const land = once(async () => {
      const uploadId = await prepare(name, "3.0.0");
      await commit(env, publisher(), { uploadId }, T2, BASE);
    });
    const racing = hooked({
      get: async (key) => {
        if (key === "_meta/packages.json") await land();
      },
    });
    await deleteVersion(racing, "composer", name, "1.0.0", T1, BASE);
    const entry = (await readPackagesMeta(env)).composer[name];
    expect(entry?.names).toEqual(["3.0.0"]);
    expect(entry?.updated).toBe("2026-11-02T10:00:00Z");
    expect(await offered(name)).toEqual(["3.0.0"]);
  });

  describe("the repair queue", () => {
    const only = { ...env, ECOSYSTEMS: "composer" };
    const marker = async (eco: string, pkg: string, keys: string[]): Promise<string> => {
      const key = `_meta/repair/${eco}/${encodePackageName(pkg)}/${crypto.randomUUID()}.json`;
      await env.R2_BUCKET.put(
        key,
        JSON.stringify({
          eco,
          name: pkg,
          publicUrl: BASE,
          indexKeys: keys,
          at: "2026-11-01T00:00:00Z",
        }),
      );
      return key;
    };
    const cursor = async (): Promise<unknown> => {
      const object = await env.R2_BUCKET.get(REPAIR_CURSOR_KEY);
      return object === null ? null : (JSON.parse(await object.text()) as unknown);
    };
    /** A package whose index was emptied and whose marker is stored. */
    const stale = async (): Promise<string> => {
      const name = unique();
      await seedAll(name, ["1.0.0", "1.1.0"]);
      await env.R2_BUCKET.put(indexKeyOf(name), JSON.stringify({ packages: { [name]: [] } }));
      await marker("composer", name, [indexKeyOf(name)]);
      return name;
    };

    it("moves on past markers it keeps, run after run", async () => {
      await clearRepair();
      const first = await marker("cargo", "acme-one", []);
      const second = await marker("cargo", "acme-two", []);
      const name = await stale();
      const lastCargo = [first, second].sort()[1];

      expect(await repairPackages(only, T1, 2)).toBe(0);
      expect(await offered(name)).toEqual([]);
      expect(await cursor()).toEqual({ after: lastCargo });

      expect(await repairPackages(only, T2, 2)).toBe(1);
      expect(await offered(name)).toEqual(["1.0.0", "1.1.0"]);
      expect(await cursor()).toBeNull();
      expect(await markerKeys()).toEqual([first, second].sort());
      await clearRepair();
    });

    it("starts over when the cursor is stale, invalid or unreadable", async () => {
      await clearRepair();
      const name = await stale();
      await env.R2_BUCKET.put(REPAIR_CURSOR_KEY, JSON.stringify({ after: "_meta/repair/zzz" }));
      expect(await repairPackages(only, T1)).toBe(1);
      expect(await offered(name)).toEqual(["1.0.0", "1.1.0"]);
      expect(await cursor()).toBeNull();

      const other = await stale();
      await env.R2_BUCKET.put(REPAIR_CURSOR_KEY, "{ nope");
      expect(await repairPackages(only, T2)).toBe(1);
      expect(await offered(other)).toEqual(["1.0.0", "1.1.0"]);
      expect(await cursor()).toBeNull();

      const third = await stale();
      await env.R2_BUCKET.put(REPAIR_CURSOR_KEY, JSON.stringify({ after: "elsewhere/key" }));
      expect(await repairPackages(only, T2)).toBe(1);
      expect(await offered(third)).toEqual(["1.0.0", "1.1.0"]);
      await clearRepair();
    });

    it("handles the rest of the page when deleting a package's markers fails", async () => {
      await clearRepair();
      const one = await stale();
      const two = await stale();
      let failed = false;
      const flaky = new Proxy(env.R2_BUCKET, {
        get(target, prop) {
          const value: unknown = Reflect.get(target, prop, target);
          if (typeof value !== "function") return value;
          if (prop !== "delete") return value.bind(target);
          return async (keys: string | string[]) => {
            if (!failed && [keys].flat().some((k) => k.startsWith("_meta/repair/"))) {
              failed = true;
              throw new Error("r2 down");
            }
            return target.delete(keys);
          };
        },
      });
      // Both settled, so both count; the markers whose deletion failed stay for a later run.
      expect(await repairPackages({ ...only, R2_BUCKET: flaky }, T1)).toBe(2);
      expect(await offered(one)).toEqual(["1.0.0", "1.1.0"]);
      expect(await offered(two)).toEqual(["1.0.0", "1.1.0"]);
      expect(await markerKeys()).toHaveLength(1);
      expect(await repairPackages(only, T2)).toBe(1);
      expect(await markerKeys()).toEqual([]);
    });

    it("leaves a fresh marker when a repair fails after writing over a finished delete", async () => {
      await clearRepair();
      const name = unique();
      await seedAll(name, ["1.0.0", "1.1.0"]);
      await env.R2_BUCKET.put(indexKeyOf(name), JSON.stringify({ packages: { [name]: [] } }));
      // The marker the repair works from; it stands for the pre-written marker of a delete.
      const original = await marker("composer", name, [indexKeyOf(name)]);
      let stale = false;
      let failed = false;
      const racing = hooked({
        put: onceFor(
          async () => {
            // The delete finishes (and removes its marker) after the repair read the manifests.
            await deleteVersion(env, "composer", name, "1.0.0", T1, BASE);
            await env.R2_BUCKET.delete(original);
            stale = true;
          },
          (key) => key === indexKeyOf(name),
        ),
        list: async (prefix) => {
          if (stale && !failed && prefix?.startsWith(manifestPrefix(name))) {
            failed = true;
            throw new Error("r2 down");
          }
        },
      });
      expect(await repairPackages({ ...racing, ECOSYSTEMS: "composer" }, T2)).toBe(0);
      expect(failed).toBe(true);
      expect(await offered(name)).toEqual(["1.0.0", "1.1.0"]);
      expect((await markerKeys(markerPrefix(name))).length).toBeGreaterThan(0);

      expect(await repairPackages(only, T2)).toBe(1);
      expect(await offered(name)).toEqual(["1.1.0"]);
      expect(await markerKeys(markerPrefix(name))).toEqual([]);
    });

    it("rebuilds with the current PUBLIC_URL, and the recorded one when it is not set", async () => {
      await clearRepair();
      const name = unique();
      await seedAll(name, ["1.0.0"]);
      const old = "https://old.example.com";
      const recorded = () =>
        env.R2_BUCKET.put(
          `${markerPrefix(name)}${crypto.randomUUID()}.json`,
          JSON.stringify({
            eco: "composer",
            name,
            publicUrl: old,
            indexKeys: [indexKeyOf(name)],
            at: "2026-11-01T00:00:00Z",
          }),
        );
      const body = async () => (await readIndex(env, indexKeyOf(name)))?.body ?? "";
      expect(await body()).toContain(BASE);

      await recorded();
      const current = { ...only, PUBLIC_URL: "https://new.example.com/" };
      expect(await repairPackages(current, T1)).toBe(1);
      expect(await body()).toContain("https://new.example.com/");
      expect(await body()).not.toContain(old);
      expect(await body()).not.toContain(BASE);

      await recorded();
      expect(await repairPackages({ ...only, PUBLIC_URL: "  " }, T2)).toBe(1);
      expect(await body()).toContain(old);
      expect(await body()).not.toContain("new.example.com");
      expect(await markerKeys(markerPrefix(name))).toEqual([]);
    });

    it("creates and deletes nothing when there are no markers and no cursor", async () => {
      await clearRepair();
      const before = (await env.R2_BUCKET.list({ prefix: "_meta/" })).objects.map((o) => o.key);
      expect(await repairPackages(only, T1)).toBe(0);
      const after = (await env.R2_BUCKET.list({ prefix: "_meta/" })).objects.map((o) => o.key);
      expect(after).toEqual(before);
    });
  });

  it("repairs a stale index from a marker and keeps markers it cannot handle", async () => {
    const wipeMarkers = async () => {
      const listed = await env.R2_BUCKET.list({ prefix: "_meta/repair/" });
      if (listed.objects.length > 0) await env.R2_BUCKET.delete(listed.objects.map((o) => o.key));
    };
    await wipeMarkers();
    const name = unique();
    await seedAll(name, ["1.0.0", "1.1.0"]);
    await env.R2_BUCKET.put(indexKeyOf(name), JSON.stringify({ packages: { [name]: [] } }));
    expect(await offered(name)).toEqual([]);
    const marker = (eco: string, pkg: string, keys: string[]) =>
      env.R2_BUCKET.put(
        `_meta/repair/${eco}/${encodePackageName(pkg)}/${crypto.randomUUID()}.json`,
        JSON.stringify({
          eco,
          name: pkg,
          publicUrl: BASE,
          indexKeys: keys,
          at: "2026-11-01T00:00:00Z",
        }),
      );
    await marker("composer", name, [indexKeyOf(name)]);
    await marker("npm", "@acme/other", []);
    const only = { ...env, ECOSYSTEMS: "composer" };

    expect(await repairPackages(only, T1)).toBe(1);
    expect(await offered(name)).toEqual(["1.0.0", "1.1.0"]);
    const left = await env.R2_BUCKET.list({ prefix: "_meta/repair/" });
    expect(left.objects.map((o) => o.key)).toHaveLength(1);
    expect(left.objects[0]?.key).toContain("/npm/");

    // A package whose manifests cannot be decoded keeps its marker.
    const broken = unique();
    await seedAll(broken, ["1.0.0"]);
    await env.R2_BUCKET.put(manifestKey("composer", broken, "1.0.0"), "{ not json");
    await marker("composer", broken, []);
    expect(await repairPackages(only, T2)).toBe(0);
    const kept = await env.R2_BUCKET.list({ prefix: `_meta/repair/composer/` });
    expect(kept.objects).toHaveLength(1);

    // A marker whose body cannot be read is kept for the next run, not taken for garbage.
    await wipeMarkers();
    await marker("composer", name, [indexKeyOf(name)]);
    const failing = new Proxy(env.R2_BUCKET, {
      get(target, prop) {
        if (prop === "get") {
          return async (key: string) => {
            const object = await target.get(key);
            if (object === null || !key.startsWith("_meta/repair/")) return object;
            return new Proxy(object, {
              get(o, p) {
                if (p === "text") return () => Promise.reject(new Error("read failed"));
                const value: unknown = Reflect.get(o, p, o);
                return typeof value === "function" ? value.bind(o) : value;
              },
            });
          };
        }
        const value: unknown = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    expect(await repairPackages({ ...only, R2_BUCKET: failing }, T2)).toBe(0);
    const unread = await env.R2_BUCKET.list({ prefix: "_meta/repair/" });
    expect(unread.objects).toHaveLength(1);
    await wipeMarkers();
  });
});
