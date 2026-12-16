import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { getAdapter } from "../../src/adapters/index";
import type { Manifest } from "../../src/adapters/types";
import { yank } from "../../src/core/admin";
import { REPAIR_CURSOR_KEY, repairPackages, settlePackage } from "../../src/core/settle";
import {
  encodePackageName,
  fileKey,
  readIndex,
  readPackagesMeta,
  writeManifest,
} from "../../src/core/storage";

const T0 = new Date("2026-11-01T10:00:00Z");
const T1 = new Date("2026-11-02T10:00:00Z");
const T2 = new Date("2026-11-03T10:00:00Z");
const BASE = "https://packages.example.com";
const only = { ...env, ECOSYSTEMS: "composer" };
const adapter = (() => {
  const a = getAdapter(env, "composer");
  if (a === null) throw new Error("composer adapter");
  return a;
})();

let counter = 0;
const indexKeyOf = (name: string) => `composer/index/p2/${name}.json`;

function manifestOf(name: string, version: string): Manifest {
  return {
    eco: "composer",
    name,
    version,
    files: [{ name: "a.zip", size: 3, sha256: "a".repeat(64), role: "archive" }],
    published: "2026-10-01T00:00:00Z",
    publishedBy: "ci-acme",
    yanked: false,
    native: { name, require: { "acme/dep": "^1.0" } },
  };
}

/** A package with 1.0.0 and 2.0.0, settled at T0. */
async function seeded(): Promise<string> {
  counter += 1;
  const name = `acme/updated${counter}`;
  for (const v of ["1.0.0", "2.0.0"]) {
    await writeManifest(env, manifestOf(name, v));
    await env.R2_BUCKET.put(fileKey("composer", name, v, "a.zip"), "zip");
  }
  await settlePackage(env, adapter, name, { publicUrl: BASE }, T0, { deps: "all", touch: true });
  return name;
}

async function offered(name: string): Promise<Record<string, boolean>> {
  const stored = await readIndex(env, indexKeyOf(name));
  const body = JSON.parse(stored?.body ?? "{}") as {
    packages?: Record<string, { version?: string; abandoned?: unknown }[]>;
  };
  return Object.fromEntries((body.packages?.[name] ?? []).map((v) => [v.version ?? "", true]));
}

const updatedOf = async (name: string) => (await readPackagesMeta(env)).composer[name]?.updated;

async function markers(name: string): Promise<{ key: string; value: Record<string, unknown> }[]> {
  const prefix = `_meta/repair/composer/${encodePackageName(name)}/`;
  const listed = await env.R2_BUCKET.list({ prefix });
  const out = [];
  for (const { key } of listed.objects) {
    const object = await env.R2_BUCKET.get(key);
    out.push({ key, value: JSON.parse((await object?.text()) ?? "{}") as Record<string, unknown> });
  }
  return out;
}

/** The real bucket whose `put` of a key fails while `failing()` holds. */
function failingPut(match: (key: string) => boolean, failing: () => boolean): typeof only {
  const bucket = new Proxy(env.R2_BUCKET, {
    get(target, prop) {
      const value: unknown = Reflect.get(target, prop, target);
      if (typeof value !== "function") return value;
      if (prop !== "put") return value.bind(target);
      return async (key: string, ...rest: unknown[]) => {
        if (failing() && match(key)) throw new Error("r2 down");
        return (target.put as (...a: unknown[]) => Promise<unknown>)(key, ...rest);
      };
    },
  });
  return { ...only, R2_BUCKET: bucket };
}

async function clearRepair(): Promise<void> {
  const listed = await env.R2_BUCKET.list({ prefix: "_meta/repair/" });
  await env.R2_BUCKET.delete([...listed.objects.map((o) => o.key), REPAIR_CURSOR_KEY]);
}

describe("repair keeps the time of a failed mutation", () => {
  it("(d) a yank of an older version whose index write failed", async () => {
    await clearRepair();
    const name = await seeded();
    expect(await updatedOf(name)).toBe("2026-11-01T10:00:00Z");
    const failing = failingPut(
      (key) => key === indexKeyOf(name),
      () => true,
    );
    await expect(yank(failing, "composer", name, "1.0.0", T1, BASE)).rejects.toThrow();
    // The manifest changed, the meta entry did not.
    expect(await updatedOf(name)).toBe("2026-11-01T10:00:00Z");
    const [marker] = await markers(name);
    expect(marker?.value.updated).toBe("2026-11-02T10:00:00Z");

    expect(await repairPackages(only, T2)).toBe(1);
    expect(await updatedOf(name)).toBe("2026-11-02T10:00:00Z");
    // The yanked version is no longer offered.
    expect(Object.keys(await offered(name))).toEqual(["2.0.0"]);
    expect(await markers(name)).toEqual([]);
  });

  it("(e) a marker without `updated` still repairs and leaves `updated` alone", async () => {
    await clearRepair();
    const name = await seeded();
    await env.R2_BUCKET.put(indexKeyOf(name), JSON.stringify({ packages: { [name]: [] } }));
    await env.R2_BUCKET.put(
      `_meta/repair/composer/${encodePackageName(name)}/${crypto.randomUUID()}.json`,
      JSON.stringify({
        eco: "composer",
        name,
        publicUrl: BASE,
        indexKeys: [indexKeyOf(name)],
        at: "2026-11-01T00:00:00Z",
      }),
    );
    expect(await repairPackages(only, T2)).toBe(1);
    expect(Object.keys(await offered(name)).sort()).toEqual(["1.0.0", "2.0.0"]);
    expect(await updatedOf(name)).toBe("2026-11-01T10:00:00Z");
    expect(await markers(name)).toEqual([]);
  });

  it("(e2) a marker whose `updated` is not a string is not a marker", async () => {
    await clearRepair();
    const name = await seeded();
    const key = `_meta/repair/composer/${encodePackageName(name)}/${crypto.randomUUID()}.json`;
    await env.R2_BUCKET.put(
      key,
      JSON.stringify({
        eco: "composer",
        name,
        publicUrl: BASE,
        indexKeys: [],
        at: "2026-11-01T00:00:00Z",
        updated: 5,
      }),
    );
    expect(await repairPackages(only, T2)).toBe(0);
    expect(await markers(name)).toEqual([]);
  });

  it("(f) the fresh marker of a repair that fails after writing carries the time", async () => {
    await clearRepair();
    const name = await seeded();
    await env.R2_BUCKET.put(indexKeyOf(name), JSON.stringify({ packages: { [name]: [] } }));
    await env.R2_BUCKET.put(
      `_meta/repair/composer/${encodePackageName(name)}/${crypto.randomUUID()}.json`,
      JSON.stringify({
        eco: "composer",
        name,
        publicUrl: BASE,
        indexKeys: [indexKeyOf(name)],
        at: "2026-11-02T00:00:00Z",
        updated: "2026-11-02T10:00:00Z",
      }),
    );
    // The index is written, then the meta entry cannot be.
    const failing = failingPut(
      (key) => key === "_meta/packages.json",
      () => true,
    );
    expect(await repairPackages(failing, T2)).toBe(0);
    const left = await markers(name);
    expect(left).toHaveLength(1);
    expect(left[0]?.value.updated).toBe("2026-11-02T10:00:00Z");
    await clearRepair();
  });
});
