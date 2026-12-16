import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { commit, init } from "../../src/core/publish";
import { repairPackages } from "../../src/core/settle";
import {
  encodePackageName,
  manifestKey,
  readIndex,
  readManifest,
  readStagingResult,
  stagingKey,
} from "../../src/core/storage";
import { identityOf } from "../records";

const NOW = new Date("2026-10-28T10:12:00Z");
const T1 = new Date("2026-11-01T10:00:00Z");
const BASE = "https://packages.example.com";

let counter = 0;
const unique = () => `acme/record${(counter += 1)}`;

interface Hooks {
  put?: (key: string) => Promise<void>;
}

/** The real bucket with a hook that runs before a `put`. */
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
      return call;
    },
  });
  return { ...env, R2_BUCKET: bucket };
}

const publisher = () =>
  identityOf("ci-acme", "publish", [{ eco: "composer", package: "acme/*", versions: "*" }]);

const hex = (buf: ArrayBuffer) =>
  [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

async function prepare(name: string, version: string) {
  const bytes = new TextEncoder().encode(`zip ${version}`);
  const sha = hex(await crypto.subtle.digest("SHA-256", bytes));
  const sha1 = hex(await crypto.subtle.digest("SHA-1", bytes));
  const started = await init(
    env,
    publisher(),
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
  return { uploadId: started.uploadId, sha1 };
}

async function offered(name: string): Promise<{ version?: string; shasum?: string }[]> {
  const stored = await readIndex(env, `composer/index/p2/${name}.json`);
  if (stored === null) return [];
  const body = JSON.parse(stored.body) as {
    packages: Record<string, { version?: string; dist?: { shasum?: string } }[]>;
  };
  return (body.packages[name] ?? []).map((v) => ({
    ...(v.version === undefined ? {} : { version: v.version }),
    ...(v.dist?.shasum === undefined ? {} : { shasum: v.dist.shasum }),
  }));
}

const resultKey = (uploadId: string) => stagingKey(uploadId, "result.json");

/** Throws on the first `put` of `key`; `skip` earlier puts of it are let through. */
function failing(match: (key: string) => boolean, skip = 0) {
  let seen = 0;
  let thrown = false;
  return async (key: string): Promise<void> => {
    if (!match(key) || thrown) return;
    if (seen < skip) {
      seen += 1;
      return;
    }
    thrown = true;
    throw new Error("R2 down");
  };
}

async function repairKeys(name: string): Promise<string[]> {
  const prefix = `_meta/repair/composer/${encodePackageName(name)}/`;
  return (await env.R2_BUCKET.list({ prefix })).objects.map((o) => o.key);
}

describe("recording a commit once its files are stored", () => {
  it("survives a failed first write of the result", async () => {
    const name = unique();
    const { uploadId } = await prepare(name, "1.0.0");
    const flaky = hooked({ put: failing((k) => k === resultKey(uploadId)) });
    const res = await commit(flaky, publisher(), { uploadId }, NOW, BASE);
    expect(res.version).toBe("1.0.0");
    expect((await offered(name)).map((v) => v.version)).toEqual(["1.0.0"]);
    const stored = await readStagingResult(env, uploadId);
    expect(stored?.settled).toBeUndefined();
    expect(stored?.response).toEqual({ ...res });
  });

  it("a commit that failed recording its digests is finished by a retry", async () => {
    const name = unique();
    const { uploadId, sha1 } = await prepare(name, "1.0.0");
    // The first put of the manifest creates it, the second records the digests.
    const flaky = hooked({
      put: failing((k) => k === manifestKey("composer", name, "1.0.0"), 1),
    });
    await expect(commit(flaky, publisher(), { uploadId }, NOW, BASE)).rejects.toThrow("R2 down");
    const pending = await readStagingResult(env, uploadId);
    expect(pending?.settled).toBe(false);
    expect(pending?.digests).toEqual({
      "lib.zip": { sha256: expect.stringMatching(/^[0-9a-f]{64}$/), digests: { sha1 } },
    });

    // A repair marker covers a client that never retries.
    expect(await repairKeys(name)).toHaveLength(1);
    expect(await repairPackages({ ...env, ECOSYSTEMS: "composer" }, T1)).toBeGreaterThan(0);
    expect(await offered(name)).toEqual([{ version: "1.0.0" }]);

    const retry = await commit(env, publisher(), { uploadId }, T1, BASE);
    expect(retry).toEqual(pending?.response);
    const manifest = await readManifest(env, "composer", name, "1.0.0");
    expect(manifest?.files[0]?.digests?.sha1).toBe(sha1);
    expect(await offered(name)).toEqual([{ version: "1.0.0", shasum: sha1 }]);
    const settled = await readStagingResult(env, uploadId);
    expect(settled?.settled).toBeUndefined();
    expect(settled?.digests).toBeUndefined();
  });

  it("a resume keeps the digests the manifest already has", async () => {
    const name = unique();
    const { uploadId, sha1 } = await prepare(name, "1.0.0");
    const flaky = hooked({
      put: failing((k) => k === manifestKey("composer", name, "1.0.0"), 1),
    });
    await expect(commit(flaky, publisher(), { uploadId }, NOW, BASE)).rejects.toThrow("R2 down");
    const pending = await readStagingResult(env, uploadId);
    expect(pending?.digests?.["lib.zip"]?.digests).toEqual({ sha1 });

    // The version was deleted and republished with other bytes meanwhile.
    const stored = await readManifest(env, "composer", name, "1.0.0");
    if (stored === null) throw new Error("manifest");
    await env.R2_BUCKET.put(
      manifestKey("composer", name, "1.0.0"),
      JSON.stringify({
        ...stored,
        files: stored.files.map((f) => ({ ...f, digests: { sha1: "new" } })),
      }),
    );

    const retry = await commit(env, publisher(), { uploadId }, T1, BASE);
    expect(retry).toEqual(pending?.response);
    const manifest = await readManifest(env, "composer", name, "1.0.0");
    expect(manifest?.files[0]?.digests?.sha1).toBe("new");
    expect(await offered(name)).toEqual([{ version: "1.0.0", shasum: "new" }]);
    expect((await readStagingResult(env, uploadId))?.settled).toBeUndefined();
  });

  it("a resume settles as deleted when the manifest is gone", async () => {
    const name = unique();
    const { uploadId } = await prepare(name, "1.0.0");
    const flaky = hooked({
      put: failing((k) => k === manifestKey("composer", name, "1.0.0"), 1),
    });
    await expect(commit(flaky, publisher(), { uploadId }, NOW, BASE)).rejects.toThrow("R2 down");
    const pending = await readStagingResult(env, uploadId);
    // The manifest disappears after the resume read it, before the digests are recorded.
    let dropped = false;
    const racing = {
      ...env,
      R2_BUCKET: new Proxy(env.R2_BUCKET, {
        get(target, prop) {
          const value = Reflect.get(target, prop, target) as unknown;
          if (typeof value !== "function") return value;
          const call = (value as (...a: unknown[]) => unknown).bind(target);
          if (prop !== "get") return call;
          return async (key: string, ...rest: unknown[]) => {
            const found = await call(key, ...rest);
            if (key === manifestKey("composer", name, "1.0.0") && !dropped) {
              dropped = true;
              await target.delete(key);
            }
            return found;
          };
        },
      }),
    } as typeof env;
    expect(await commit(racing, publisher(), { uploadId }, T1, BASE)).toEqual(pending?.response);
    expect(dropped).toBe(true);
    expect(await readManifest(env, "composer", name, "1.0.0")).toBeNull();
    expect(await offered(name)).toEqual([]);
    expect((await readStagingResult(env, uploadId))?.settled).toBeUndefined();
  });

  it("leaves a repair marker when neither the result nor the digests were recorded", async () => {
    const name = unique();
    const { uploadId } = await prepare(name, "1.0.0");
    const manifestPut = failing((k) => k === manifestKey("composer", name, "1.0.0"), 1);
    // Every write of the result fails, the retry of the pending write included.
    const resultPut = async (key: string): Promise<void> => {
      if (key === resultKey(uploadId)) throw new Error("R2 down");
    };
    const flaky = hooked({
      put: async (key) => {
        await resultPut(key);
        await manifestPut(key);
      },
    });
    await expect(commit(flaky, publisher(), { uploadId }, NOW, BASE)).rejects.toThrow("R2 down");
    expect(await readStagingResult(env, uploadId)).toBeNull();
    expect(await repairKeys(name)).toHaveLength(1);
    expect(await offered(name)).toEqual([]);

    expect(await repairPackages({ ...env, ECOSYSTEMS: "composer" }, T1)).toBeGreaterThan(0);
    // Degraded: indexed without the digests.
    expect(await offered(name)).toEqual([{ version: "1.0.0" }]);
    expect(await repairKeys(name)).toEqual([]);
  });

  it("returns the response when only the final result write fails", async () => {
    const name = unique();
    const { uploadId } = await prepare(name, "1.0.0");
    // The first put of the result is the pending record, the second the settled one.
    const flaky = hooked({ put: failing((k) => k === resultKey(uploadId), 1) });
    const res = await commit(flaky, publisher(), { uploadId }, NOW, BASE);
    expect(res.version).toBe("1.0.0");
    expect((await offered(name)).map((v) => v.version)).toEqual(["1.0.0"]);
    const stored = await readStagingResult(env, uploadId);
    expect(stored?.settled).toBe(false);
    expect(await commit(env, publisher(), { uploadId }, T1, BASE)).toEqual(res);
    expect((await readStagingResult(env, uploadId))?.settled).toBeUndefined();
  });

  it("records the settled result when both the pending and the final write fail", async () => {
    const name = unique();
    const { uploadId } = await prepare(name, "1.0.0");
    // Puts of the result: the pending record, the final write, then the extra attempt.
    let failures = 2;
    const flaky = hooked({
      put: async (key) => {
        if (key === resultKey(uploadId) && failures > 0) {
          failures -= 1;
          throw new Error("R2 down");
        }
      },
    });
    const res = await commit(flaky, publisher(), { uploadId }, NOW, BASE);
    expect(failures).toBe(0);
    expect(res.version).toBe("1.0.0");
    expect((await offered(name)).map((v) => v.version)).toEqual(["1.0.0"]);
    const stored = await readStagingResult(env, uploadId);
    expect(stored).not.toBeNull();
    expect(stored?.settled).toBeUndefined();
    expect(stored?.response).toEqual({ ...res });
    expect(await commit(env, publisher(), { uploadId }, T1, BASE)).toEqual(res);
  });

  it("a resume fills digests only into files with the bytes they were computed from", async () => {
    const name = unique();
    const { uploadId } = await prepare(name, "1.0.0");
    const flaky = hooked({
      put: failing((k) => k === manifestKey("composer", name, "1.0.0"), 1),
    });
    await expect(commit(flaky, publisher(), { uploadId }, NOW, BASE)).rejects.toThrow("R2 down");
    const pending = await readStagingResult(env, uploadId);
    const stored = await readManifest(env, "composer", name, "1.0.0");
    if (stored === null || pending?.digests === undefined) throw new Error("setup");

    // Republished with other bytes: the digests of the old upload do not belong to them.
    const other = "b".repeat(64);
    await env.R2_BUCKET.put(
      manifestKey("composer", name, "1.0.0"),
      JSON.stringify({ ...stored, files: stored.files.map((f) => ({ ...f, sha256: other })) }),
    );
    expect(await commit(env, publisher(), { uploadId }, T1, BASE)).toEqual(pending.response);
    const foreign = await readManifest(env, "composer", name, "1.0.0");
    expect(foreign?.files[0]?.digests).toBeUndefined();
    expect(await offered(name)).toEqual([{ version: "1.0.0" }]);
  });

  it("a resume fills the digests into a file with unchanged bytes", async () => {
    const name = unique();
    const { uploadId, sha1 } = await prepare(name, "1.0.0");
    const flaky = hooked({
      put: failing((k) => k === manifestKey("composer", name, "1.0.0"), 1),
    });
    await expect(commit(flaky, publisher(), { uploadId }, NOW, BASE)).rejects.toThrow("R2 down");
    const stored = await readManifest(env, "composer", name, "1.0.0");
    expect(stored?.files[0]?.digests).toBeUndefined();
    await commit(env, publisher(), { uploadId }, T1, BASE);
    const manifest = await readManifest(env, "composer", name, "1.0.0");
    expect(manifest?.files[0]?.digests).toEqual({ sha1 });
    expect(await offered(name)).toEqual([{ version: "1.0.0", shasum: sha1 }]);
  });

  it("records the pending result again when the settle fails after a failed first write", async () => {
    const name = unique();
    const { uploadId } = await prepare(name, "1.0.0");
    const indexKey = `composer/index/p2/${name}.json`;
    const resultFail = failing((k) => k === resultKey(uploadId));
    const settleFail = failing((k) => k === indexKey);
    const flaky = hooked({
      put: async (key) => {
        await resultFail(key);
        await settleFail(key);
      },
    });
    await expect(commit(flaky, publisher(), { uploadId }, NOW, BASE)).rejects.toThrow("R2 down");
    const pending = await readStagingResult(env, uploadId);
    expect(pending?.settled).toBe(false);

    const retry = await commit(env, publisher(), { uploadId }, T1, BASE);
    expect(retry).toEqual(pending?.response);
    expect(retry.version).toBe("1.0.0");
    expect((await offered(name)).map((v) => v.version)).toEqual(["1.0.0"]);
    expect((await readStagingResult(env, uploadId))?.settled).toBeUndefined();
  });

  it("a resume answers even when its final result write fails", async () => {
    const name = unique();
    const { uploadId } = await prepare(name, "1.0.0");
    const flaky = hooked({
      put: failing((k) => k === manifestKey("composer", name, "1.0.0"), 1),
    });
    await expect(commit(flaky, publisher(), { uploadId }, NOW, BASE)).rejects.toThrow("R2 down");
    const pending = await readStagingResult(env, uploadId);
    const resumeFlaky = hooked({ put: failing((k) => k === resultKey(uploadId)) });
    expect(await commit(resumeFlaky, publisher(), { uploadId }, T1, BASE)).toEqual(
      pending?.response,
    );
    expect((await readStagingResult(env, uploadId))?.settled).toBe(false);
    expect((await offered(name)).map((v) => v.version)).toEqual(["1.0.0"]);
    expect(await commit(env, publisher(), { uploadId }, T1, BASE)).toEqual(pending?.response);
    expect((await readStagingResult(env, uploadId))?.settled).toBeUndefined();
  });

  it("settles as deleted when the version vanishes before the digests are written", async () => {
    const name = unique();
    const { uploadId } = await prepare(name, "1.0.0");
    const key = manifestKey("composer", name, "1.0.0");
    // The first put of the manifest creates it; the next one is the digest write.
    let puts = 0;
    let dropped = false;
    const racing = hooked({
      put: async (k) => {
        if (k !== key) return;
        puts += 1;
        if (puts === 2) {
          dropped = true;
          await env.R2_BUCKET.delete(key);
        }
      },
    });
    const res = await commit(racing, publisher(), { uploadId }, NOW, BASE);
    expect(dropped).toBe(true);
    expect(res.version).toBe("1.0.0");
    expect(await readManifest(env, "composer", name, "1.0.0")).toBeNull();
    expect(await offered(name)).toEqual([]);
    expect(await repairKeys(name)).toEqual([]);
    const stored = await readStagingResult(env, uploadId);
    expect(stored?.settled).toBeUndefined();
    expect(stored?.response).toEqual({ ...res });
  });
});
