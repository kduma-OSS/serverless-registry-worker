import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Manifest } from "../../src/adapters/types";
import { REPAIR_CURSOR_KEY, repairPackages } from "../../src/core/settle";
import { encodePackageName, fileKey, readIndex, writeManifest } from "../../src/core/storage";

const T1 = new Date("2026-11-01T10:00:00Z");
const BASE = "https://packages.example.com";
const only = { ...env, ECOSYSTEMS: "composer" };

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

/** A package whose index was emptied and that has one repair marker. */
async function stale(prefix: string): Promise<string> {
  counter += 1;
  const name = `acme/${prefix}${counter}`;
  for (const v of ["1.0.0", "1.1.0"]) {
    await writeManifest(env, manifestOf(name, v));
    await env.R2_BUCKET.put(fileKey("composer", name, v, "a.zip"), "zip");
  }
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
  return name;
}

async function repaired(name: string): Promise<boolean> {
  const stored = await readIndex(env, indexKeyOf(name));
  if (stored === null) return false;
  const body = JSON.parse(stored.body) as { packages: Record<string, unknown[]> };
  return (body.packages[name] ?? []).length === 2;
}

async function markerKeys(): Promise<string[]> {
  return (await env.R2_BUCKET.list({ prefix: "_meta/repair/" })).objects.map((o) => o.key);
}

async function clearRepair(): Promise<void> {
  await env.R2_BUCKET.delete([...(await markerKeys()), REPAIR_CURSOR_KEY]);
}

/** The real bucket; `before(method, key)` runs ahead of every call and may throw. */
function hooked(before: (method: string, key: string) => void): typeof only {
  const bucket = new Proxy(env.R2_BUCKET, {
    get(target, prop) {
      const value: unknown = Reflect.get(target, prop, target);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        const first = args[0];
        const key =
          typeof first === "string"
            ? first
            : ((first as { prefix?: string } | undefined)?.prefix ?? "");
        before(String(prop), key);
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  return { ...only, R2_BUCKET: bucket };
}

describe("the repair queue under a budget", () => {
  it("(a) skips a package whose repair killed the invocation", async () => {
    await clearRepair();
    const names = [await stale("budgeta"), await stale("budgeta"), await stale("budgeta")].sort();
    const [p1, p2, p3] = names as [string, string, string];
    let dead = false;
    const dying = hooked((method, key) => {
      if (dead) throw new Error("subrequest limit");
      if (method === "list" && key.startsWith(`composer/pkg/${encodePackageName(p1)}/`)) {
        dead = true;
      }
    });
    // The first listing of the manifests succeeds; every operation after it throws.
    expect(await repairPackages(dying, T1)).toBe(0);
    expect(await repaired(p1)).toBe(false);

    expect(await repairPackages(only, T1)).toBe(2);
    expect(await repaired(p2)).toBe(true);
    expect(await repaired(p3)).toBe(true);
    expect(await repaired(p1)).toBe(false);

    // The queue wrapped around: p1 gets its turn again.
    expect(await repairPackages(only, T1)).toBe(1);
    expect(await repaired(p1)).toBe(true);
    expect(await markerKeys()).toEqual([]);
  });

  it("(b) stops starting packages at the budget and continues next run", async () => {
    await clearRepair();
    const names = [];
    for (let i = 0; i < 5; i++) names.push(await stale("budgetb"));
    const seen: string[][] = [];
    let guard = 0;
    while ((await markerKeys()).length > 0 && guard++ < 10) {
      const before = new Set(names.filter((n) => !seen.flat().includes(n)));
      const done = await repairPackages(only, T1, 50, 10);
      const now = [];
      for (const n of before) if (await repaired(n)) now.push(n);
      expect(now.length).toBe(done);
      seen.push(now);
      // No run repairs a package a previous run already repaired: they only move forward.
      if ((await markerKeys()).length > 0) expect(done).toBeLessThan(names.length);
    }
    expect(seen[0]?.length).toBeGreaterThan(0);
    expect(seen[0]?.length).toBeLessThan(5);
    expect(seen.length).toBeGreaterThan(1);
    expect(seen.flat().sort()).toEqual([...names].sort());
    expect(await markerKeys()).toEqual([]);
    expect(await env.R2_BUCKET.get(REPAIR_CURSOR_KEY)).toBeNull();
  });

  it("(c) reads the markers of a package only when its turn comes", async () => {
    await clearRepair();
    for (let i = 0; i < 4; i++) await stale("budgetc");
    const markerGets: string[] = [];
    const counting = hooked((method, key) => {
      if (method === "get" && key.startsWith("_meta/repair/")) markerGets.push(key);
    });
    expect(await repairPackages(counting, T1, 50, 1)).toBe(1);
    expect(markerGets).toHaveLength(1);
    expect(await markerKeys()).toHaveLength(3);
    await clearRepair();
  });
});
