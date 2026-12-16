import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { getAdapter } from "../../src/adapters/index";
import type { Manifest } from "../../src/adapters/types";
import { settlePackage } from "../../src/core/settle";
import {
  encodePackageName,
  manifestKey,
  readManifest,
  writeIndexFiles,
  writeManifest,
} from "../../src/core/storage";

const NOW = new Date("2026-10-28T10:12:00Z");
const BASE = "https://packages.example.com";
const ctx = { publicUrl: BASE };
const adapter = (() => {
  const a = getAdapter(env, "composer");
  if (a === null) throw new Error("composer adapter");
  return a;
})();

let counter = 0;
const unique = () => `acme/storageio${(counter += 1)}`;

interface Hooks {
  put?: (key: string) => Promise<void>;
  get?: (key: string) => Promise<void>;
}

/** The real bucket with hooks that run before a `put` or a `get`. */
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
      return call;
    },
  });
  return { ...env, R2_BUCKET: bucket };
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Resolves `"pending"` when the promise has not settled after a short wait. */
async function state(promise: Promise<unknown>): Promise<"pending" | "settled"> {
  const done = promise.then(
    () => "settled" as const,
    () => "settled" as const,
  );
  return Promise.race([done, sleep(50).then(() => "pending" as const)]);
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i++) await sleep(5);
  expect(check()).toBe(true);
}

function manifestOf(name: string, version: string): Manifest {
  return {
    eco: "composer",
    name,
    version,
    files: [{ name: "a.zip", size: 3, sha256: "a".repeat(64), role: "archive" }],
    published: "2026-10-01T00:00:00Z",
    publishedBy: "ci-acme",
    yanked: false,
    native: { name },
  };
}

describe("readManifest", () => {
  it("throws when the body cannot be read", async () => {
    const name = unique();
    await writeManifest(env, manifestOf(name, "1.0.0"));
    const key = manifestKey("composer", name, "1.0.0");
    const broken = {
      ...env,
      R2_BUCKET: new Proxy(env.R2_BUCKET, {
        get(target, prop) {
          const value = Reflect.get(target, prop, target) as unknown;
          if (typeof value !== "function") return value;
          const call = (value as (...a: unknown[]) => unknown).bind(target);
          if (prop !== "get") return call;
          return async (k: string, ...rest: unknown[]) => {
            const object = (await call(k, ...rest)) as R2ObjectBody | null;
            if (object === null || k !== key) return object;
            return new Proxy(object, {
              get(o, p) {
                if (p === "text") return () => Promise.reject(new Error("body lost"));
                const v = Reflect.get(o, p, o) as unknown;
                return typeof v === "function" ? (v as () => unknown).bind(o) : v;
              },
            });
          };
        },
      }),
    };
    await expect(readManifest(broken, "composer", name, "1.0.0")).rejects.toThrow("body lost");
  });

  it("returns null for a body that is not JSON", async () => {
    const name = unique();
    await env.R2_BUCKET.put(manifestKey("composer", name, "1.0.0"), "not json{");
    expect(await readManifest(env, "composer", name, "1.0.0")).toBeNull();
  });
});

describe("writeIndexFiles", () => {
  it("settles every write before it reports a failed read", async () => {
    const dir = `composer/index/p2/${unique()}`;
    const a = { key: `${dir}-a.json`, body: "{}", contentType: "application/json" };
    const b = { key: `${dir}-b.json`, body: "{}", contentType: "application/json" };
    const gate = deferred();
    const events: string[] = [];
    const bucket = hooked({
      put: async (key) => {
        if (key !== a.key) return;
        events.push("put-a-start");
        await gate.promise;
        events.push("put-a-end");
      },
      get: async (key) => {
        if (key !== b.key) return;
        events.push("get-b-fail");
        throw new Error("read b failed");
      },
    });
    const run = writeIndexFiles(bucket, [a, b], { skipUnchanged: true });
    const outcome = run.then(
      () => "ok",
      (e: Error) => e.message,
    );
    await until(() => events.includes("put-a-start") && events.includes("get-b-fail"));
    expect(await state(run)).toBe("pending");
    gate.resolve();
    expect(await outcome).toBe("read b failed");
    expect(events.slice(0, 2).sort()).toEqual(["get-b-fail", "put-a-start"]);
    expect(events.slice(2)).toEqual(["put-a-end"]);
    expect(await env.R2_BUCKET.head(a.key)).not.toBeNull();
  });

  it("reports the first failure in file order and counts the writes otherwise", async () => {
    const dir = `composer/index/p2/${unique()}`;
    const files = ["a", "b", "c"].map((n) => ({
      key: `${dir}-${n}.json`,
      body: "{}",
      contentType: "application/json",
    }));
    expect(await writeIndexFiles(env, files, { skipUnchanged: true })).toBe(3);
    expect(await writeIndexFiles(env, files, { skipUnchanged: true })).toBe(0);
    const failing = hooked({
      put: async (key) => {
        if (key !== files[0]?.key && key !== files[2]?.key) return;
        throw new Error(`put ${key.endsWith("a.json") ? "a" : "c"}`);
      },
    });
    await expect(writeIndexFiles(failing, files)).rejects.toThrow("put a");
  });
});

describe("settlePackage with a slow index write", () => {
  it("writes the repair marker only after every index write finished", async () => {
    const name = unique();
    const manifest = manifestOf(name, "1.0.0");
    await writeManifest(env, manifest);
    const mainKey = `composer/index/p2/${name}.json`;
    const devKey = `composer/index/p2/${name}~dev.json`;
    const keys = adapter.buildIndex(name, [manifest], ctx).map((f) => f.key);
    expect(keys).toContain(mainKey);
    expect(keys).toContain(devKey);
    const gate = deferred();
    const events: string[] = [];
    const bucket = hooked({
      put: async (key) => {
        if (key === mainKey) {
          events.push("put-index-start");
          await gate.promise;
          events.push("put-index-end");
        } else if (key.startsWith(`_meta/repair/composer/${encodePackageName(name)}/`)) {
          events.push("marker");
        }
      },
      get: async (key) => {
        if (key !== devKey) return;
        events.push("get-dev-fail");
        throw new Error("r2 down");
      },
    });
    const run = settlePackage(bucket, adapter, name, ctx, NOW, {
      deps: "all",
      touch: true,
      marker: "always",
      indexKeys: keys,
    });
    const outcome = run.then(
      () => "ok",
      (e: Error) => e.message,
    );
    await until(() => events.includes("put-index-start") && events.includes("get-dev-fail"));
    expect(await state(run)).toBe("pending");
    gate.resolve();
    expect(await outcome).toBe("r2 down");
    expect(events.slice(0, 2).sort()).toEqual(["get-dev-fail", "put-index-start"]);
    expect(events.slice(2)).toEqual(["put-index-end", "marker"]);
  });
});
