import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getAdapter } from "../../src/adapters/index";
import type { Manifest } from "../../src/adapters/types";
import { deletePackage, deleteVersion, deprecate, reindex, yank } from "../../src/core/admin";
import { ValidationError } from "../../src/core/errors";
import { commit, init } from "../../src/core/publish";
import { repairPackages, settlePackage } from "../../src/core/settle";
import {
  fileKey,
  manifestKey,
  readPackagesMeta,
  stagingKey,
  writeManifest,
} from "../../src/core/storage";
import { call, credential, sha256Hex } from "../integration/helpers";
import { identityOf } from "../records";

// The valid npm names `@x/b__c` and `@x__b/c` encode to the same R2 keys, so they share the
// manifest prefix and the packument. These tests cover the legacy state in which both already
// have versions under those keys (written before such names were refused).

const T0 = new Date("2026-11-01T10:00:00Z");
const T1 = new Date("2026-11-02T10:00:00Z");
const T2 = new Date("2026-11-03T10:00:00Z");
const BASE = "https://registry.test";

/** A pair of names with the same keys; each test uses its own, as the bucket is shared. */
function pair(n: number): { a: string; b: string } {
  return { a: `@x${n}/b__c`, b: `@x${n}__b/c` };
}

function manifestOf(name: string, version: string): Manifest {
  const file = `${name.slice(name.indexOf("/") + 1)}-${version}.tgz`;
  return {
    eco: "npm",
    name,
    version,
    files: [{ name: file, size: 3, sha256: "a".repeat(64), role: "archive" }],
    published: "2026-10-01T00:00:00Z",
    publishedBy: "ci",
    yanked: false,
    native: { name, version },
  };
}

async function seed(name: string, version: string): Promise<void> {
  const m = manifestOf(name, version);
  await writeManifest(env, m);
  await env.R2_BUCKET.put(fileKey("npm", name, version, m.files[0]?.name ?? ""), "tgz");
}

/** Both packages with versions, settled so that `last` holds the shared packument. */
async function coexist(
  a: string,
  b: string,
  versionsOfA: string[],
  versionsOfB: string[],
): Promise<void> {
  for (const v of versionsOfA) await seed(a, v);
  for (const v of versionsOfB) await seed(b, v);
  await reindex(env, "npm", a, T0, BASE);
  await reindex(env, "npm", b, T0, BASE);
}

/** The versions the packument route serves for a name, or the status when it is not served. */
async function served(name: string): Promise<string[] | number> {
  const token = await credential("wide", "read", [{ eco: "npm", package: "*", versions: "*" }]);
  const res = await call("GET", `/npm/${encodeURIComponent(name)}`, { token });
  if (res.status !== 200) return res.status;
  const body = await res.json<{ versions: Record<string, unknown> }>();
  return Object.keys(body.versions).sort();
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a package settled while another one shares its keys", () => {
  it("(a) keeps its packument current: a yank and a new version take effect", async () => {
    const { a, b } = pair(1);
    await coexist(a, b, ["1.0.0", "2.0.0"], ["4.0.0"]);
    expect(await served(a)).toBe(404);

    await yank(env, "npm", a, "1.0.0", T1, BASE);
    expect(await served(a)).toEqual(["2.0.0"]);
    expect(await served(b)).toBe(404);

    await seed(a, "3.0.0");
    await reindex(env, "npm", a, T2, BASE);
    expect(await served(a)).toEqual(["2.0.0", "3.0.0"]);
  });

  it("(b) hands the packument to the survivor when the other deletes its last version", async () => {
    const { a, b } = pair(2);
    await coexist(a, b, ["1.0.0"], ["2.0.0"]);
    expect(await served(b)).toEqual(["2.0.0"]);

    await deleteVersion(env, "npm", b, "2.0.0", T1, BASE);

    expect(await served(a)).toEqual(["1.0.0"]);
    expect(await served(b)).toBe(404);
  });
});

describe("deprecate with keys shared with another package", () => {
  it("(i) answers 404 for the other package's version and changes nothing", async () => {
    const { a, b } = pair(9);
    await coexist(a, b, ["1.0.0"], ["2.0.0"]);
    await deprecate(env, "npm", a, "1.0.0", "Use 2", T1, BASE);
    const etags = async () =>
      Promise.all(
        [manifestKey("npm", a, "1.0.0"), manifestKey("npm", b, "2.0.0"), "_meta/packages.json"].map(
          async (key) => (await env.R2_BUCKET.head(key))?.etag,
        ),
      );
    const before = await etags();
    const code = async (promise: Promise<unknown>) =>
      promise.then(
        () => "ok",
        (err: unknown) => (err instanceof ValidationError ? err.code : "error"),
      );
    expect(await code(deprecate(env, "npm", b, "1.0.0", "x", T2, BASE))).toBe("not_found");
    expect(await code(deprecate(env, "npm", b, "1.0.0", null, T2, BASE))).toBe("not_found");
    expect(await code(deprecate(env, "npm", a, "2.0.0", "x", T2, BASE))).toBe("not_found");
    expect(await etags()).toEqual(before);
    expect((await readPackagesMeta(env)).npm[a]?.updated).toBe("2026-11-02T10:00:00Z");
  });
});

describe("commit with keys that another package took after init", () => {
  const publisher = identityOf("ci", "publish", [{ eco: "npm", package: "*", versions: "*" }]);

  it("(c) refuses the name and writes nothing", async () => {
    const { a, b } = pair(3);
    const bytes = new TextEncoder().encode("tgz");
    const sha = await sha256Hex(bytes);
    const started = await init(
      env,
      publisher,
      {
        eco: "npm",
        name: b,
        version: "2.0.0",
        files: [{ name: "c-2.0.0.tgz", size: bytes.length, sha256: sha }],
        manifest: { name: b, version: "2.0.0" },
      },
      T0,
    );
    await env.R2_BUCKET.put(stagingKey(started.uploadId, "c-2.0.0.tgz"), bytes, { sha256: sha });
    // The other package arrives between init and commit.
    await seed(a, "1.0.0");

    let code = "";
    try {
      await commit(env, publisher, { uploadId: started.uploadId }, T1, BASE);
    } catch (err) {
      if (!(err instanceof ValidationError)) throw err;
      code = err.code;
    }
    expect(code).toBe("invalid_request");
    expect(await env.R2_BUCKET.head(manifestKey("npm", b, "2.0.0"))).toBeNull();
    expect(await env.R2_BUCKET.head(fileKey("npm", b, "2.0.0", "c-2.0.0.tgz"))).toBeNull();
  });
});

describe("deletePackage with keys shared with another package", () => {
  it("(d) deletes only its own versions and leaves the other package served", async () => {
    const { a, b } = pair(4);
    await coexist(a, b, ["1.0.0", "2.0.0"], ["3.0.0"]);

    const res = await deletePackage(env, "npm", a, BASE, T1);

    expect(res.deletedVersions.sort()).toEqual(["1.0.0", "2.0.0"]);
    expect(await env.R2_BUCKET.head(manifestKey("npm", a, "1.0.0"))).toBeNull();
    expect(await env.R2_BUCKET.head(fileKey("npm", a, "2.0.0", "b__c-2.0.0.tgz"))).toBeNull();
    expect(await env.R2_BUCKET.head(manifestKey("npm", b, "3.0.0"))).not.toBeNull();
    expect(await env.R2_BUCKET.head(fileKey("npm", b, "3.0.0", "c-3.0.0.tgz"))).not.toBeNull();
    expect(await served(b)).toEqual(["3.0.0"]);
    expect(await served(a)).toBe(404);
    const meta = await readPackagesMeta(env);
    expect(Object.keys(meta.npm)).toContain(b);
    expect(Object.keys(meta.npm)).not.toContain(a);
  });
});

describe("a delete that fails before removing anything", () => {
  it("(e) leaves `updated` unchanged after the repair", async () => {
    const adapter = getAdapter(env, "npm");
    if (adapter === null) throw new Error("npm adapter");
    const name = "@x5/pkg";
    await seed(name, "1.0.0");
    await seed(name, "2.0.0");
    await settlePackage(env, adapter, name, { publicUrl: BASE }, T0, { deps: "all", touch: true });
    const updated = async () => (await readPackagesMeta(env)).npm[name]?.updated;
    expect(await updated()).toBe("2026-11-01T10:00:00Z");

    const del = vi.spyOn(env.R2_BUCKET, "delete").mockRejectedValue(new Error("boom"));
    await expect(deleteVersion(env, "npm", name, "1.0.0", T1, BASE)).rejects.toThrow("boom");
    del.mockRestore();

    expect(await repairPackages(env, T2)).toBeGreaterThan(0);
    expect(await env.R2_BUCKET.head(manifestKey("npm", name, "1.0.0"))).not.toBeNull();
    expect(await updated()).toBe("2026-11-01T10:00:00Z");
  });
});

describe("init for a name that cannot share its keys", () => {
  function counting(): { bucket: R2Bucket; calls: string[] } {
    const calls: string[] = [];
    const bucket = new Proxy(env.R2_BUCKET, {
      get(target, prop) {
        const value: unknown = Reflect.get(target, prop, target);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          if (prop === "list" || prop === "get") calls.push(String(prop));
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
    return { bucket, calls };
  }

  it.each([
    ["npm", "@z1/b_c", "b_c-1.0.0.tgz"],
    ["composer", "z1/my_pkg", "my_pkg-1.0.0.zip"],
  ])("does not list or read the shared keys of %s %s", async (eco, name, file) => {
    const publisher = identityOf("ci", "publish", [
      { eco: eco as "npm" | "composer", package: "*", versions: "*" },
    ]);
    const { bucket, calls } = counting();
    const manifest =
      eco === "npm"
        ? { name, version: "1.0.0" }
        : { name, version: "1.0.0", dist: { type: "zip" } };
    await init(
      { ...env, R2_BUCKET: bucket },
      publisher,
      {
        eco,
        name,
        version: "1.0.0",
        files: [{ name: file, size: 3, sha256: "a".repeat(64) }],
        manifest,
      },
      T0,
    );
    expect(calls).toEqual([]);
  });
});

describe("init for a name whose shared keys hold legacy data", () => {
  const publisher = identityOf("ci", "publish", [{ eco: "npm", package: "*", versions: "*" }]);

  function initOf(name: string, version: string, bucket?: R2Bucket): Promise<unknown> {
    return init(
      bucket === undefined ? env : { ...env, R2_BUCKET: bucket },
      publisher,
      {
        eco: "npm",
        name,
        version,
        files: [{ name: "c.tgz", size: 3, sha256: "a".repeat(64) }],
        manifest: { name, version },
      },
      T0,
    );
  }

  it("(f) refuses even when its own manifest sorts first", async () => {
    const { a, b } = pair(6);
    await seed(a, "1.0.0");
    await seed(b, "2.0.0");
    await expect(initOf(a, "3.0.0")).rejects.toMatchObject({ code: "invalid_request" });
    await expect(initOf(b, "3.0.0")).rejects.toMatchObject({ code: "invalid_request" });
  });

  it("(g) fails instead of passing when a manifest body cannot be read", async () => {
    const { a } = pair(7);
    await seed(a, "1.0.0");
    const broken = manifestKey("npm", a, "1.0.0");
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
    await expect(initOf(a, "2.0.0", bucket)).rejects.toThrow("body");
  });
});

describe("deleting the last-settled one of three packages that share keys", () => {
  it("(h) hands the packument to the first remaining name in sorted order", async () => {
    const names = ["@x8/b__c__d", "@x8__b/c__d", "@x8__b__c/d"];
    const versions = ["1.0.0", "2.0.0", "3.0.0"];
    for (const [i, n] of names.entries()) await seed(n, versions[i] ?? "");
    for (const n of names) await reindex(env, "npm", n, T0, BASE);
    expect(await served(names[2] ?? "")).toEqual(["3.0.0"]);

    await deleteVersion(env, "npm", names[2] ?? "", "3.0.0", T1, BASE);

    const sorted = [names[0] ?? "", names[1] ?? ""].sort();
    expect(await served(names[2] ?? "")).toBe(404);
    const first = names.indexOf(sorted[0] ?? "");
    expect(await served(sorted[0] ?? "")).toEqual([versions[first]]);
    expect(await served(sorted[1] ?? "")).toBe(404);
  });
});
