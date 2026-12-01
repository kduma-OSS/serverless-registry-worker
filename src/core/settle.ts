/**
 * Rebuilding what is derived from a package's manifests (index files, dependency graph entries,
 * `_meta/packages.json` entry) so that it stays correct when requests overlap.
 */

import { getAdapter } from "../adapters/index";
import type { Adapter, Eco, IndexContext, Manifest } from "../adapters/types";
import type { Env } from "../env";
import { ValidationError } from "./errors";
import {
  addPackageToMeta,
  deleteIndexFiles,
  encodePackageName,
  listManifestsWithFingerprint,
  manifestFingerprint,
  manifestKey,
  packageMetaEntry,
  removePackageFromMeta,
  removeVersionDeps,
  replacePackageDeps,
  setVersionDeps,
  writeIndexFiles,
} from "./storage";
import { rfc3339 } from "./time";

export interface SettleOptions {
  /** The version the request is about. */
  target?: { version: string } | undefined;
  /** `target`: only the target's graph entry is set or removed; `all`: the whole package's. */
  deps: "target" | "all";
  /** Advance `updated` of the meta entry even when nothing else in it changed. */
  touch: boolean;
  /**
   * Index file keys known to belong to the package (`adapter.buildIndex(...)` of any manifest
   * the caller had). Every key built in any round is added; once no manifest object is left,
   * all of them are deleted.
   */
  indexKeys?: readonly string[] | undefined;
}

export interface Settled {
  /** The valid manifests the derived state was built from, lowest version first. */
  manifests: Manifest[];
  /** Whether the target's manifest was present (always `false` without a target). */
  targetPresent: boolean;
}

const ROUNDS = 5;

/** Prefix of the repair markers left by a rebuild that did not settle. */
export const REPAIR_PREFIX = "_meta/repair/";

/** A rebuild that ran out of rounds; a repair marker was left for the scheduled cleanup. */
export class SettleExhaustedError extends ValidationError {}

interface RepairMarker {
  eco: Eco;
  name: string;
  publicUrl: string;
  indexKeys: string[];
  at: string;
}

function isRepairMarker(value: unknown): value is RepairMarker {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.eco === "string" &&
    typeof v.name === "string" &&
    typeof v.publicUrl === "string" &&
    Array.isArray(v.indexKeys) &&
    v.indexKeys.every((k) => typeof k === "string") &&
    typeof v.at === "string"
  );
}

/**
 * Rebuilds the index, the dependency graph entries and the meta entry of a package from its
 * manifests and returns once the result is known to agree with them.
 *
 * Correctness: each round reads the manifests after a listing and before anything is written;
 * the fingerprint holds the etags of the objects those reads returned (content hashes). After
 * the writes it is compared with a fresh listing. Any manifest change made after our reads
 * alters it (bytes restored later by another request are the same bytes we built from), so the
 * round is redone with fresh data. A change made after our final check is followed by that
 * writer's own rebuild, whose writes come after all of ours. Hence the last write of the index
 * and the meta entry always reflects the final manifests, however requests overlap. Unchanged
 * files are not written, and a repeated request still repairs state a crashed one left behind.
 * Read errors abort the round before anything is deleted; derived state is only deleted when no
 * manifest object is present at all. When the rounds run out, the last one may have left a stale
 * write, so a repair marker is stored (see {@link repairPackages}) before the error is thrown.
 */
export async function settlePackage(
  env: Pick<Env, "R2_BUCKET">,
  adapter: Adapter,
  name: string,
  ctx: IndexContext,
  now: Date,
  options: SettleOptions,
): Promise<Settled> {
  const { eco } = adapter;
  const target = options.target;
  const known = new Set(options.indexKeys ?? []);
  for (let round = 0; round < ROUNDS; round++) {
    const { manifests, fingerprint, keys } = await listManifestsWithFingerprint(
      env,
      eco,
      name,
      adapter.compareVersions,
    );
    const listedTarget =
      target === undefined ? undefined : manifests.find((m) => m.version === target.version);
    const targetPresent =
      target !== undefined && keys.includes(manifestKey(eco, name, target.version));
    if (options.deps === "target" && target !== undefined && targetPresent && !listedTarget) {
      throw new ValidationError(
        "internal_error",
        `The manifest of ${eco} ${name} ${target.version} is not valid.`,
      );
    }
    if (options.deps === "all" && keys.length > 0 && manifests.length === 0) {
      throw new ValidationError("internal_error", `The manifests of ${eco} ${name} are not valid.`);
    }

    if (manifests.length > 0) {
      const files = adapter.buildIndex(name, manifests, ctx);
      for (const f of files) known.add(f.key);
      await writeIndexFiles(env, files, { skipUnchanged: true });
    } else if (keys.length === 0 && known.size > 0) {
      await deleteIndexFiles(env, [...known]);
    }

    if (options.deps === "all") {
      await replacePackageDeps(
        env,
        eco,
        name,
        new Map(manifests.map((m) => [m.version, adapter.dependencies(m)])),
      );
    } else if (target !== undefined) {
      if (listedTarget === undefined) await removeVersionDeps(env, eco, name, target.version);
      else {
        // Yanked versions stay in the graph unmarked (they keep taking part in transitive
        // access); setting the entry again only repairs a graph that missed the version.
        await setVersionDeps(env, eco, name, target.version, adapter.dependencies(listedTarget));
      }
    }

    if (manifests.length > 0) {
      await addPackageToMeta(env, eco, name, packageMetaEntry(adapter, manifests, rfc3339(now)), {
        touch: options.touch,
      });
    } else if (keys.length === 0) await removePackageFromMeta(env, eco, name);

    if ((await manifestFingerprint(env, eco, name)) === fingerprint) {
      return { manifests, targetPresent };
    }
  }
  const marker: RepairMarker = {
    eco,
    name,
    publicUrl: ctx.publicUrl,
    indexKeys: [...known],
    at: rfc3339(now),
  };
  await env.R2_BUCKET.put(
    `${REPAIR_PREFIX}${eco}/${encodePackageName(name)}/${crypto.randomUUID()}.json`,
    JSON.stringify(marker),
    { httpMetadata: { contentType: "application/json" } },
  );
  throw new SettleExhaustedError(
    "internal_error",
    `Concurrent changes of ${eco} ${name} did not settle; try again.`,
  );
}

/**
 * Settles the packages that have repair markers (left by rebuilds that ran out of rounds),
 * at most `limit` markers per call, and deletes the markers it handled. A package whose repair
 * fails keeps its markers, except when the failure is another exhaustion (it left a newer
 * marker); markers of disabled ecosystems are kept. Returns how many packages were repaired.
 */
export async function repairPackages(
  env: Pick<Env, "R2_BUCKET" | "ECOSYSTEMS">,
  now: Date,
  limit = 50,
): Promise<number> {
  const page = await env.R2_BUCKET.list({ prefix: REPAIR_PREFIX, limit });
  const groups = new Map<string, { keys: string[]; markers: RepairMarker[] }>();
  for (const { key } of page.objects) {
    // A marker that cannot be read is kept for the next run; only text that does not parse is
    // not a marker and is removed below.
    let text: string;
    try {
      const object = await env.R2_BUCKET.get(key);
      if (object === null) continue;
      text = await object.text();
    } catch {
      continue;
    }
    let value: unknown = null;
    try {
      value = JSON.parse(text) as unknown;
    } catch {
      // Not a marker: removed below.
    }
    if (!isRepairMarker(value)) {
      await env.R2_BUCKET.delete(key);
      continue;
    }
    const id = `${value.eco}\n${value.name}`;
    const group = groups.get(id) ?? { keys: [], markers: [] };
    group.keys.push(key);
    group.markers.push(value);
    groups.set(id, group);
  }
  let repaired = 0;
  for (const { keys, markers } of groups.values()) {
    const newest = markers.reduce((a, b) => (b.at > a.at ? b : a));
    const adapter = getAdapter(env, newest.eco);
    if (adapter === null) continue;
    try {
      await settlePackage(env, adapter, newest.name, { publicUrl: newest.publicUrl }, now, {
        deps: "all",
        touch: false,
        indexKeys: [...new Set(markers.flatMap((m) => m.indexKeys))],
      });
      repaired += 1;
    } catch (err) {
      if (!(err instanceof SettleExhaustedError)) continue;
    }
    await env.R2_BUCKET.delete(keys);
  }
  return repaired;
}
