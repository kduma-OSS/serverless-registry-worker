import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { getAdapter } from "../../src/adapters/index";
import type { Manifest } from "../../src/adapters/types";
import { deletePackage, deleteVersion, reindex, unyank, yank } from "../../src/core/admin";
import { ValidationError } from "../../src/core/errors";
import { commit, init } from "../../src/core/publish";
import { repairPackages, settlePackage } from "../../src/core/settle";
import {
  encodePackageName,
  fileKey,
  manifestKey,
  readDepsGraph,
  readIndex,
  readPackagesMeta,
  readStagingResult,
  stagingKey,
  writeManifest,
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

async function code(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof ValidationError) return err.code;
    throw err;
  }
  return "ok";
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
