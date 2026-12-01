import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { getAdapter } from "../../src/adapters/index";
import type { Manifest } from "../../src/adapters/types";
import { deletePackage, deleteVersion, unyank, yank } from "../../src/core/admin";
import { ValidationError } from "../../src/core/errors";
import { commit, init } from "../../src/core/publish";
import { settlePackage } from "../../src/core/settle";
import {
  fileKey,
  manifestKey,
  readDepsGraph,
  readIndex,
  readPackagesMeta,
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
      target: { version: "1.0.0", sample: first as Manifest },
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
    const options = { deps: "all", touch: true, sample: only } as const;
    await settlePackage(env, adapter, name, ctx, NOW, options);
    expect(await indexFiles(name)).not.toEqual([]);

    // Present but not a valid manifest: nothing is deleted or rewritten.
    await env.R2_BUCKET.put(manifestKey("composer", name, "1.0.0"), "{ not json");
    const settled = await settlePackage(env, adapter, name, ctx, NOW, options);
    expect(settled.manifests).toEqual([]);
    expect(await indexFiles(name)).not.toEqual([]);
    expect((await readPackagesMeta(env)).composer[name]).toBeDefined();

    await env.R2_BUCKET.delete(manifestKey("composer", name, "1.0.0"));
    await settlePackage(env, adapter, name, ctx, NOW, options);
    expect(await indexFiles(name)).toEqual([]);
    expect((await readPackagesMeta(env)).composer[name]).toBeUndefined();
    expect((await readDepsGraph(env, "composer"))[name]).toBeUndefined();
  });

  it("never deletes index files without a sample", async () => {
    const name = unique();
    const [only] = await store(name, ["1.0.0"]);
    await settlePackage(env, adapter, name, ctx, NOW, { deps: "all", touch: true, sample: only });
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
        target: { version, sample },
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
        target: { version: "1.0.0", sample: one as Manifest },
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
      sample: one,
    });
    expect(await code(run)).toBe("internal_error");
  });
});

describe("operations that overlap a rebuild", () => {
  async function publishVersion(e: typeof env, name: string, version: string) {
    const bytes = new TextEncoder().encode(`zip ${version}`);
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    const sha = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
    const who = identityOf("ci-acme", "publish", [
      { eco: "composer", package: "acme/*", versions: "*" },
    ]);
    const started = await init(
      e,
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
    return commit(e, who, { uploadId: started.uploadId }, NOW, BASE);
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
});
