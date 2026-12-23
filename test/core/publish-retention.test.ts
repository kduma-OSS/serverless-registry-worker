import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { getAdapter } from "../../src/adapters/index";
import type { Identity } from "../../src/core/auth";
import { parseDevVersion } from "../../src/core/devbuild";
import { commit, init } from "../../src/core/publish";
import { REPAIR_PREFIX, repairPackages } from "../../src/core/settle";
import {
  depsGraphKey,
  encodePackageName,
  manifestKey,
  packagePrefix,
  readDepsGraph,
  readIndex,
  readManifest,
  readPackagesMeta,
  readStagingResult,
  stagingKey,
} from "../../src/core/storage";
import { identityOf } from "../records";

// The retention of dev builds inside `commit` (docs/spec.md "Dev builds"): where it sits among
// the writes of a commit, and what a failure or a retry leaves behind.

const T0 = new Date("2026-12-01T10:00:00Z");
const T1 = new Date("2026-12-20T10:00:00Z");
const T2 = new Date("2026-12-20T10:05:00Z");
const BASE = "https://packages.example.com";

const npm = (() => {
  const found = getAdapter(env, "npm");
  if (found === null) throw new Error("no npm adapter");
  return found;
})();

const dev = (channel: string, number: number) => `1.0.1-alpha.0.${channel}.${number}.g0000abc`;
const MAIN_1 = dev("main", 1);
const MAIN_2 = dev("main", 2);
const MAIN_3 = dev("main", 3);
const PR_1 = dev("pr-7", 1);
const PR_2 = dev("pr-7", 2);

let counter = 0;
const unique = () => `@retain/lib${(counter += 1)}`;
const publisher = (): Identity =>
  identityOf("ci-retain", "publish", [
    { eco: "npm", package: "@retain/*", versions: "*" },
    { eco: "npm", package: "@retain/*", versions: "dev:*" },
  ]);
const bytes = new TextEncoder().encode("tarball");

type TestEnv = typeof env & { DEV_RETENTION_DAYS?: string };

async function start(name: string, version: string, now: Date): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const sha256 = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  const parts = parseDevVersion(version);
  const started = await init(
    env,
    publisher(),
    {
      eco: "npm",
      name,
      version,
      files: [{ name: "lib.tgz", size: bytes.length, sha256 }],
      manifest: { name, version, dependencies: { "@retain/dep": "^1.0.0" } },
      ...(parts === null
        ? {}
        : { dev: { channel: parts.channel, sha: parts.sha.padEnd(40, "0") } }),
    },
    now,
  );
  await env.R2_BUCKET.put(stagingKey(started.uploadId, "lib.tgz"), bytes, { sha256 });
  return started.uploadId;
}

async function publish(name: string, version: string, now: Date, bindings: TestEnv = env) {
  const uploadId = await start(name, version, now);
  return commit(bindings, publisher(), { uploadId }, now, BASE);
}

const indexKeyOf = (name: string): string => {
  const [file] = npm.buildIndex(
    name,
    [
      {
        eco: "npm",
        name,
        version: "1.0.0",
        files: [],
        published: "2026-12-01T10:00:00Z",
        publishedBy: "ci-retain",
        yanked: false,
        native: { name, version: "1.0.0" },
      },
    ],
    { publicUrl: BASE },
  );
  if (file === undefined) throw new Error("no index file");
  return file.key;
};

async function indexed(name: string): Promise<string[]> {
  const index = await readIndex(env, indexKeyOf(name));
  if (index === null) return [];
  return Object.keys((JSON.parse(index.body) as { versions: object }).versions).sort();
}

async function graph(name: string): Promise<string[]> {
  return Object.keys((await readDepsGraph(env, "npm"))[name] ?? {}).sort();
}

async function markers(name: string): Promise<number> {
  const prefix = `${REPAIR_PREFIX}npm/${encodePackageName(name)}/`;
  return (await env.R2_BUCKET.list({ prefix })).objects.length;
}

interface Hooks {
  put?: (key: string) => void;
  get?: (key: string) => void;
  delete?: (keys: string[]) => void;
  list?: (prefix: string) => void;
}

/** The real bucket with hooks that run (and may throw) before an operation. */
function hooked(hooks: Hooks, bindings: TestEnv = env): TestEnv {
  const bucket = new Proxy(env.R2_BUCKET, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown;
      if (typeof value !== "function") return value;
      const call = (value as (...a: unknown[]) => unknown).bind(target);
      if (prop === "put" || prop === "get") {
        const hook = prop === "put" ? hooks.put : hooks.get;
        return async (key: string, ...rest: unknown[]) => {
          hook?.(key);
          return call(key, ...rest);
        };
      }
      if (prop === "delete") {
        return async (keys: string | string[]) => {
          hooks.delete?.([keys].flat());
          return call(keys);
        };
      }
      if (prop === "list") {
        return async (options?: R2ListOptions) => {
          hooks.list?.(options?.prefix ?? "");
          return call(options);
        };
      }
      return call;
    },
  });
  return { ...bindings, R2_BUCKET: bucket };
}

describe("the retention of dev builds in a commit", () => {
  it("covers the deleted builds with the one rebuild of the commit", async () => {
    const name = unique();
    for (const version of ["1.0.0", MAIN_1, MAIN_2, PR_1, PR_2]) await publish(name, version, T0);
    const puts: string[] = [];
    const gets: string[] = [];
    const lists: string[] = [];
    const counted = hooked({
      put: (key) => void puts.push(key),
      get: (key) => void gets.push(key),
      list: (prefix) => void lists.push(prefix),
    });
    const uploadId = await start(name, MAIN_3, T1);
    const before = { puts: puts.length, gets: gets.length, lists: lists.length };
    await commit(counted, publisher(), { uploadId }, T1, BASE);

    expect(await indexed(name)).toEqual(["1.0.0", MAIN_3, PR_2].sort());
    expect(await graph(name)).toEqual(["1.0.0", MAIN_3, PR_2].sort());
    expect((await readPackagesMeta(env)).npm[name]).toMatchObject({
      versions: 3,
      updated: "2026-12-20T10:00:00Z",
    });
    const written = puts.slice(before.puts);
    expect(written.filter((k) => k === indexKeyOf(name))).toHaveLength(1);
    expect(written.filter((k) => k === depsGraphKey("npm"))).toHaveLength(1);
    // The marker precedes the deletes and is gone after the rebuild.
    expect(written.filter((k) => k.startsWith(REPAIR_PREFIX))).toHaveLength(1);
    expect(await markers(name)).toBe(0);
    expect((await readStagingResult(env, uploadId))?.settled).toBeUndefined();

    // The selection reads the manifests of the other dev builds and no other version's: the
    // release is read by the rebuild alone, an expired build never again.
    const read = (version: string) =>
      gets.slice(before.gets).filter((k) => k === manifestKey("npm", name, version)).length;
    const release = read("1.0.0");
    expect(read(PR_2)).toBe(release + 1);
    expect(read(MAIN_1)).toBe(1);
    expect(read(MAIN_2)).toBe(1);
    expect(read(PR_1)).toBe(1);
    // One listing per deleted version, under its own prefix.
    const prefix = packagePrefix("npm", name);
    const deep = lists.slice(before.lists).filter((p) => p !== prefix && p.startsWith(prefix));
    expect(deep.sort()).toEqual([MAIN_1, MAIN_2, PR_1].map((v) => `${prefix}${v}/`).sort());
  });

  it("adds nothing to the commit of a release, or with the retention off", async () => {
    const name = unique();
    for (const version of [MAIN_1, MAIN_2]) await publish(name, version, T0);
    const count = async (version: string, bindings: TestEnv): Promise<number> => {
      let reads = 0;
      const counted = hooked(
        {
          get: (key) => {
            if (key === manifestKey("npm", name, MAIN_1)) reads += 1;
          },
        },
        bindings,
      );
      await publish(name, version, T1, counted);
      return reads;
    };
    // Only the rebuild reads the manifest of the old build.
    expect(await count("1.0.0", env)).toBe(1);
    expect(await count(MAIN_3, { ...env, DEV_RETENTION_DAYS: "0" })).toBe(1);
    expect(await indexed(name)).toEqual(["1.0.0", MAIN_1, MAIN_2, MAIN_3].sort());
  });

  it("publishes when the builds cannot be read, and deletes nothing", async () => {
    const name = unique();
    for (const version of [MAIN_1, MAIN_2]) await publish(name, version, T0);
    let failed = false;
    const flaky = hooked({
      get: (key) => {
        if (key === manifestKey("npm", name, MAIN_1) && !failed) {
          failed = true;
          throw new Error("R2 down");
        }
      },
    });
    const res = await publish(name, MAIN_3, T1, flaky);
    expect(res.version).toBe(MAIN_3);
    expect(failed).toBe(true);
    expect(await indexed(name)).toEqual([MAIN_1, MAIN_2, MAIN_3].sort());
    expect(await markers(name)).toBe(0);
  });

  it("publishes when a delete fails half way: the rebuild covers what is gone", async () => {
    const name = unique();
    for (const version of [MAIN_1, MAIN_2, PR_1]) await publish(name, version, T0);
    const prefix = packagePrefix("npm", name);
    let deletes = 0;
    const flaky = hooked({
      delete: (keys) => {
        if (!keys.some((k) => k.startsWith(prefix))) return;
        deletes += 1;
        if (deletes === 2) throw new Error("R2 down");
      },
    });
    const res = await publish(name, MAIN_3, T1, flaky);
    expect(res.version).toBe(MAIN_3);
    const left = (await readManifest(env, "npm", name, MAIN_1)) === null ? MAIN_2 : MAIN_1;
    expect(await indexed(name)).toEqual([left, MAIN_3, PR_1].sort());
    expect(await graph(name)).toEqual([left, MAIN_3, PR_1].sort());
    expect((await readPackagesMeta(env)).npm[name]?.versions).toBe(3);
    // Both markers of the failed delete stay for the repair.
    expect(await markers(name)).toBe(2);
    await repairPackages(env, T2, 1000, 100000);
    expect(await markers(name)).toBe(0);
    expect(await indexed(name)).toEqual([left, MAIN_3, PR_1].sort());
  });

  it("is finished by a resumed commit when the rebuild failed", async () => {
    const name = unique();
    for (const version of ["1.0.0", MAIN_1, MAIN_2]) await publish(name, version, T0);
    const uploadId = await start(name, MAIN_3, T1);
    const failing = hooked({
      put: (key) => {
        if (key === indexKeyOf(name)) throw new Error("R2 down");
      },
    });
    await expect(commit(failing, publisher(), { uploadId }, T1, BASE)).rejects.toThrow("R2 down");

    // The version is stored and the expired builds are gone, but nothing derived was written.
    expect((await readStagingResult(env, uploadId))?.settled).toBe(false);
    expect(await readManifest(env, "npm", name, MAIN_3)).not.toBeNull();
    expect(await readManifest(env, "npm", name, MAIN_1)).toBeNull();
    expect(await readManifest(env, "npm", name, MAIN_2)).toBeNull();
    expect(await indexed(name)).toEqual(["1.0.0", MAIN_1, MAIN_2].sort());
    expect(await graph(name)).toEqual(["1.0.0", MAIN_1, MAIN_2].sort());
    expect(await markers(name)).toBeGreaterThanOrEqual(1);

    // The retry rebuilds the whole package: no entry of a deleted build is left in the graph.
    const retry = await commit(env, publisher(), { uploadId }, T2, BASE);
    expect(retry.version).toBe(MAIN_3);
    expect((await readStagingResult(env, uploadId))?.settled).toBeUndefined();
    expect(await indexed(name)).toEqual(["1.0.0", MAIN_3].sort());
    expect(await graph(name)).toEqual(["1.0.0", MAIN_3].sort());
    expect((await readPackagesMeta(env)).npm[name]).toMatchObject({ versions: 2 });
  });

  it("is finished by the repair when no retry comes", async () => {
    const name = unique();
    for (const version of ["1.0.0", MAIN_1, MAIN_2]) await publish(name, version, T0);
    const failing = hooked({
      put: (key) => {
        if (key === indexKeyOf(name)) throw new Error("R2 down");
      },
    });
    await expect(publish(name, MAIN_3, T1, failing)).rejects.toThrow("R2 down");
    await repairPackages(env, T2, 1000, 100000);
    expect(await indexed(name)).toEqual(["1.0.0", MAIN_3].sort());
    expect(await graph(name)).toEqual(["1.0.0", MAIN_3].sort());
    expect(await markers(name)).toBe(0);
  });

  it("never deletes the version it commits, however late the commit is resumed", async () => {
    const name = unique();
    await publish(name, MAIN_3, T0);
    const uploadId = await start(name, MAIN_2, T0);
    let failed = false;
    const failing = hooked({
      put: (key) => {
        if (key === indexKeyOf(name) && !failed) {
          failed = true;
          throw new Error("R2 down");
        }
      },
    });
    await expect(commit(failing, publisher(), { uploadId }, T0, BASE)).rejects.toThrow("R2 down");
    // Resumed weeks later: the build is old and not the newest of its channel.
    await commit(env, publisher(), { uploadId }, T1, BASE);
    expect(await readManifest(env, "npm", name, MAIN_2)).not.toBeNull();
    expect(await indexed(name)).toEqual([MAIN_2, MAIN_3].sort());
    // The next dev build of the package removes it, and the build that was the newest too.
    await publish(name, dev("main", 4), T2);
    expect(await indexed(name)).toEqual([dev("main", 4)]);
  });
});
