import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { commit, init } from "../../src/core/publish";
import { manifestKey, readManifest, readStagingResult, stagingKey } from "../../src/core/storage";
import { identityOf } from "../records";

const NOW = new Date("2026-10-28T10:12:00Z");
const T1 = new Date("2026-11-01T10:00:00Z");
const BASE = "https://packages.example.com";

let counter = 0;
const unique = () => `acme/pubread${(counter += 1)}`;

interface Hooks {
  put?: (key: string) => Promise<void>;
  /** Runs for a `get`; `true` makes the body of the object it returns fail to read, once. */
  breakBody?: (key: string) => boolean;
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
      if (prop === "get") {
        return async (key: string, ...rest: unknown[]) => {
          const object = (await call(key, ...rest)) as R2ObjectBody | null;
          if (object === null || hooks.breakBody?.(key) !== true) return object;
          return new Proxy(object, {
            get(o, p) {
              if (p === "text") return () => Promise.reject(new Error("body lost"));
              const v = Reflect.get(o, p, o) as unknown;
              return typeof v === "function" ? (v as () => unknown).bind(o) : v;
            },
          });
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

describe("resuming a commit", () => {
  it("stays pending when the manifest body cannot be read", async () => {
    const name = unique();
    const { uploadId, sha1 } = await prepare(name, "1.0.0");
    const key = manifestKey("composer", name, "1.0.0");
    const flaky = hooked({
      put: failing((k) => k === key, 1),
    });
    await expect(commit(flaky, publisher(), { uploadId }, NOW, BASE)).rejects.toThrow("R2 down");
    const pending = await readStagingResult(env, uploadId);
    expect(pending?.settled).toBe(false);
    expect(pending?.digests?.["lib.zip"]?.digests).toEqual({ sha1 });

    let broken = 0;
    const unreadable = hooked({
      breakBody: (k) => k === key && (broken += 1) === 1,
    });
    await expect(commit(unreadable, publisher(), { uploadId }, T1, BASE)).rejects.toThrow(
      "body lost",
    );
    const still = await readStagingResult(env, uploadId);
    expect(still?.settled).toBe(false);
    expect(still?.digests).toEqual(pending?.digests);

    const retry = await commit(env, publisher(), { uploadId }, T1, BASE);
    expect(retry).toEqual(pending?.response);
    const manifest = await readManifest(env, "composer", name, "1.0.0");
    expect(manifest?.files[0]?.digests?.sha1).toBe(sha1);
    const settled = await readStagingResult(env, uploadId);
    expect(settled?.settled).toBeUndefined();
    expect(settled?.digests).toBeUndefined();
  });
});
