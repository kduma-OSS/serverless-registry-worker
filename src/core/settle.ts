/**
 * Rebuilding what is derived from a package's manifests (index files, dependency graph entries,
 * `_meta/packages.json` entry) so that it stays correct when requests overlap.
 */

import { getAdapter } from "../adapters/index";
import type { Adapter, Eco, IndexContext, Manifest } from "../adapters/types";
import type { Env } from "../env";
import { configuredPublicUrl } from "./config";
import { ValidationError } from "./errors";
import { ownsManifest } from "./identity";
import { repositoryContext } from "./repository/context";
import { settleRepositoryMeta } from "./repository/meta";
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
  /**
   * A floor (RFC 3339) for `updated` of the meta entry: the time of a mutation whose rebuild
   * failed earlier, carried by its repair marker. The entry is never left with an earlier one.
   */
  notBefore?: string | undefined;
  /**
   * When to leave a repair marker for a rebuild that fails. `written` (default): on a failure
   * once this call has started writing derived state in any round. `always`: also on a failure
   * before any write, for a caller that changed a manifest before the rebuild.
   */
  marker?: "written" | "always" | undefined;
  /**
   * Called with the key of the repair marker this call stored after a failure or when the
   * rounds ran out (not when storing it failed). That marker carries every key of `indexKeys`
   * and the `publicUrl` used, so a repair may drop the markers it started from.
   */
  onMarker?: ((key: string) => void) | undefined;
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

/** Where the scheduled repair stopped; outside {@link REPAIR_PREFIX} so it is never a marker. */
export const REPAIR_CURSOR_KEY = "_meta/repair-cursor.json";

/** A rebuild that ran out of rounds; a repair marker was left for the scheduled cleanup. */
export class SettleExhaustedError extends ValidationError {}

interface RepairMarker {
  eco: Eco;
  name: string;
  publicUrl: string;
  indexKeys: string[];
  at: string;
  /** The time the meta entry of the package should have at least (RFC 3339); absent in older markers. */
  updated?: string;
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
    typeof v.at === "string" &&
    (v.updated === undefined || typeof v.updated === "string")
  );
}

/** A manifest the rebuild cannot decode; no repair can fix it, so it never leaves a marker. */
class InvalidManifestError extends ValidationError {}

/**
 * Stores a repair marker for a package and returns its key. A marker says that the derived
 * state of the package may be stale and must be rebuilt by {@link repairPackages}. `updated`
 * is the time a request that moved `updated` of the meta entry had; the repair keeps the entry
 * at or after it.
 */
export async function writeRepairMarker(
  env: Pick<Env, "R2_BUCKET">,
  eco: Eco,
  name: string,
  publicUrl: string,
  indexKeys: readonly string[],
  now: Date,
  options: { updated?: string | undefined } = {},
): Promise<string> {
  const marker: RepairMarker = {
    eco,
    name,
    publicUrl,
    indexKeys: [...indexKeys],
    at: rfc3339(now),
    ...(options.updated === undefined ? {} : { updated: options.updated }),
  };
  const key = `${REPAIR_PREFIX}${eco}/${encodePackageName(name)}/${crypto.randomUUID()}.json`;
  await env.R2_BUCKET.put(key, JSON.stringify(marker), {
    httpMetadata: { contentType: "application/json" },
  });
  return key;
}

/** Removes a repair marker written by {@link writeRepairMarker}. */
export async function deleteRepairMarker(env: Pick<Env, "R2_BUCKET">, key: string): Promise<void> {
  await env.R2_BUCKET.delete(key);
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
 * manifest object is present at all. When the rounds run out, or any error is thrown after a
 * round started writing (the verification listing failing, a later round failing), the writes
 * may be stale, so a repair marker is stored (see {@link SettleOptions.marker} and
 * {@link repairPackages}) before the error is thrown.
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
  const mode = options.marker ?? "written";
  const known = new Set(options.indexKeys ?? []);
  // Sticky across rounds: a write of an earlier round may be stale whatever a later one does.
  let wrote = false;
  // The newest `updated` of a meta entry removed by an earlier round.
  let floor: string | undefined = options.notBefore;
  // The time a repair must restore: that of this request when it means to move `updated`, and
  // whatever an earlier failed mutation or a removed entry had.
  const markerUpdated = (): string | undefined =>
    [options.touch ? rfc3339(now) : undefined, options.notBefore, floor]
      .filter((t) => t !== undefined)
      .sort()
      .pop();
  try {
    for (let round = 0; round < ROUNDS; round++) {
      const listed = await listManifestsWithFingerprint(env, eco, name, adapter.compareVersions);
      const { fingerprint } = listed;
      // R2 keys encode a name lossily (`@a/b__c` and `@a__b/c` share them), so the prefix may
      // hold another package's manifests. Those stay in the fingerprint (a change of them still
      // redoes the round) but count as absent for everything else.
      const manifests = listed.manifests.filter((m) => ownsManifest(adapter, name, m));
      const foreign = listed.manifests.length !== manifests.length;
      const foreignKeys = new Set(
        listed.manifests
          .filter((m) => !manifests.includes(m))
          .map((m) => manifestKey(eco, name, m.version)),
      );
      const keys = listed.keys.filter((k) => !foreignKeys.has(k));
      const listedTarget =
        target === undefined ? undefined : manifests.find((m) => m.version === target.version);
      const targetPresent =
        target !== undefined && keys.includes(manifestKey(eco, name, target.version));
      if (options.deps === "target" && target !== undefined && targetPresent && !listedTarget) {
        throw new InvalidManifestError(
          "internal_error",
          `The manifest of ${eco} ${name} ${target.version} is not valid.`,
        );
      }
      if (options.deps === "all" && keys.length > 0 && manifests.length === 0) {
        throw new InvalidManifestError(
          "internal_error",
          `The manifests of ${eco} ${name} are not valid.`,
        );
      }

      // The index keys come from the encoded name, so with another package's manifests under
      // the prefix the files are shared with it, and there is room for one packument only.
      if (manifests.length > 0) {
        // This package has manifests: it writes its own files even when another package's are
        // present (legacy data written before such names were refused). The last package
        // settled wins the shared key; its readers get the current state, a yank takes effect,
        // and the adapter answers 404 for the other package until that one is settled again.
        // Leaving the files alone would keep both stale, and nothing would rebuild them.
        const files = adapter.buildIndex(name, manifests, ctx);
        for (const f of files) known.add(f.key);
        wrote = true;
        await writeIndexFiles(env, files, { skipUnchanged: true });
      } else if (foreign) {
        // No manifest of ours, so the files are not ours to delete. Hand them to one of the
        // other packages under the prefix at once, built from its own manifests (a survivor of
        // a deletion serves its own packument without waiting for a settle). Which one is
        // arbitrary but deterministic: the first of the names in sorted order. Leaving the files
        // alone would keep serving a packument that names the deleted package.
        const foreignManifests = listed.manifests.filter((m) => !manifests.includes(m));
        const [other] = [
          ...new Set(foreignManifests.map((m) => adapter.storedName?.(m.name) ?? m.name)),
        ].sort();
        if (other !== undefined) {
          const files = adapter.buildIndex(
            other,
            foreignManifests.filter((m) => ownsManifest(adapter, other, m)),
            ctx,
          );
          wrote = true;
          await writeIndexFiles(env, files, { skipUnchanged: true });
        }
      } else if (keys.length === 0 && known.size > 0) {
        // Index files are never deleted while a foreign manifest is present (handled above).
        wrote = true;
        await deleteIndexFiles(env, [...known]);
      }

      if (options.deps === "all") {
        wrote = true;
        await replacePackageDeps(
          env,
          eco,
          name,
          new Map(manifests.map((m) => [m.version, adapter.dependencies(m)])),
        );
      } else if (target !== undefined) {
        wrote = true;
        if (listedTarget === undefined) await removeVersionDeps(env, eco, name, target.version);
        else {
          // Yanked versions stay in the graph unmarked (they keep taking part in transitive
          // access); setting the entry again only repairs a graph that missed the version.
          await setVersionDeps(env, eco, name, target.version, adapter.dependencies(listedTarget));
        }
      }

      if (manifests.length > 0) {
        // A removal in an earlier round may have taken the entry of a newer publish; the entry
        // is never restored with an earlier time than it had, even when another request put
        // an identical one back in between.
        wrote = true;
        await addPackageToMeta(env, eco, name, packageMetaEntry(adapter, manifests, rfc3339(now)), {
          touch: options.touch,
          ...(floor === undefined ? {} : { notBefore: floor }),
        });
      } else if (keys.length === 0) {
        wrote = true;
        const removed = await removePackageFromMeta(env, eco, name);
        if (removed !== undefined && (floor === undefined || removed.updated > floor)) {
          floor = removed.updated;
        }
      }

      if ((await manifestFingerprint(env, eco, name)) === fingerprint) {
        return { manifests, targetPresent };
      }
    }
  } catch (err) {
    const useless = err instanceof InvalidManifestError;
    if (wrote || (mode === "always" && !useless)) {
      try {
        const key = await writeRepairMarker(env, eco, name, ctx.publicUrl, [...known], now, {
          updated: markerUpdated(),
        });
        options.onMarker?.(key);
      } catch {
        // Best effort: the original error is the one to report.
      }
    }
    throw err;
  }
  try {
    const key = await writeRepairMarker(env, eco, name, ctx.publicUrl, [...known], now, {
      updated: markerUpdated(),
    });
    options.onMarker?.(key);
  } catch {
    // Best effort, as for any other failure.
  }
  throw new SettleExhaustedError(
    "internal_error",
    `Concurrent changes of ${eco} ${name} did not settle; try again.`,
  );
}

/**
 * The stored cursor: whether one exists, and the marker key it points after (none when it is
 * unreadable or foreign, which means starting from the beginning).
 */
async function readRepairCursor(
  env: Pick<Env, "R2_BUCKET">,
): Promise<{ present: boolean; after?: string }> {
  try {
    const object = await env.R2_BUCKET.get(REPAIR_CURSOR_KEY);
    if (object === null) return { present: false };
    try {
      const value = JSON.parse(await object.text()) as unknown;
      const after = (value as { after?: unknown } | null)?.after;
      return typeof after === "string" && after.startsWith(REPAIR_PREFIX)
        ? { present: true, after }
        : { present: true };
    } catch {
      return { present: true };
    }
  } catch {
    return { present: false };
  }
}

/**
 * Soft limit of R2 operations a repair run starts new packages under. Workers Free allows 1000
 * subrequests per invocation and the other cleanup tasks share them, so this leaves room. A
 * package that is being rebuilt is never cut off by it.
 */
export const REPAIR_BUDGET = 500;

/**
 * The bucket with a count of the operations called on it (any method: get, head, put, delete,
 * list, ...). The cast is needed because a Proxy over an `R2Bucket` is typed as `unknown`
 * members; the wrapper only forwards each call to the real bucket (bound to it, as the native
 * binding requires) so the type is unchanged.
 */
export function countingBucket(bucket: R2Bucket): { bucket: R2Bucket; count: () => number } {
  let count = 0;
  const proxy = new Proxy(bucket, {
    get(target, prop) {
      const value: unknown = Reflect.get(target, prop, target);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        count += 1;
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  return { bucket: proxy, count: () => count };
}

/** The markers of one package (one key prefix) are stored next to each other. */
function markerPrefixOf(key: string): string {
  return key.slice(0, key.lastIndexOf("/") + 1);
}

/**
 * Settles the packages that have repair markers (left by rebuilds that may be stale), at most
 * `limit` markers per call, and deletes the markers of a package once it settled. A package
 * whose repair fails keeps its markers for a later run, except that a repair that fails
 * after it started writing (or does not settle) leaves a fresh marker of its own: a marker it
 * read may belong to a request that finished (and removed it) while the repair worked, so its
 * stale writes must not depend on the markers it started from. That fresh marker carries the
 * index keys of all the markers read, so they are deleted as after a success and a package
 * whose repair keeps failing keeps one marker. When no fresh marker was stored (the repair
 * failed before writing, or storing it failed) the markers read are kept. Markers of disabled
 * ecosystems are kept.
 *
 * Retained markers would fill the first page for good, so a cursor
 * (`_meta/repair-cursor.json`) records where the run is and the next run continues after it;
 * the run that reaches the end starts over. The page is handled package by package (markers
 * under one key prefix), and the cursor is stored before a package's markers are read and its
 * rebuild starts: a package that exhausts the invocation (a large one, or the subrequest limit)
 * is skipped by the next run instead of blocking the queue, and gets its turn again after the
 * queue wraps around. The run counts its R2 operations and starts no further package once
 * `budget` were used and a package was handled (a soft limit; the cursor then points after the
 * last package handled). Packages are rebuilt with the current `PUBLIC_URL` (the URL recorded in
 * the newest marker only when it is not set). Returns how many packages were repaired.
 */
export async function repairPackages(
  env: Pick<Env, "R2_BUCKET" | "ECOSYSTEMS" | "PUBLIC_URL">,
  now: Date,
  limit = 50,
  budget = REPAIR_BUDGET,
): Promise<number> {
  const counted = countingBucket(env.R2_BUCKET);
  const run = { ...env, R2_BUCKET: counted.bucket };
  const { present, after } = await readRepairCursor(run);
  let page = await run.R2_BUCKET.list({
    prefix: REPAIR_PREFIX,
    limit,
    ...(after === undefined ? {} : { startAfter: after }),
  });
  if (page.objects.length === 0 && after !== undefined) {
    page = await run.R2_BUCKET.list({ prefix: REPAIR_PREFIX, limit });
  }
  const keys = page.objects.map((o) => o.key);
  const groups: string[][] = [];
  for (const key of keys) {
    const previous = groups[groups.length - 1];
    if (previous !== undefined && markerPrefixOf(previous[0] ?? "") === markerPrefixOf(key)) {
      previous.push(key);
    } else {
      groups.push([key]);
    }
  }

  // What the cursor object holds: undefined when none exists, "" when its content is unknown.
  let stored: string | undefined = present ? (after ?? "") : undefined;
  const store = async (wanted: string | undefined): Promise<void> => {
    if (wanted === stored) return;
    // Best effort: a cursor that cannot be stored only means the next run starts over.
    try {
      if (wanted !== undefined) {
        await run.R2_BUCKET.put(REPAIR_CURSOR_KEY, JSON.stringify({ after: wanted }), {
          httpMetadata: { contentType: "application/json" },
        });
      } else {
        await run.R2_BUCKET.delete(REPAIR_CURSOR_KEY);
      }
      stored = wanted;
    } catch {
      // Ignored.
    }
  };

  let repaired = 0;
  let handledTo: string | undefined;
  let stopped = false;
  for (const group of groups) {
    if (handledTo !== undefined && counted.count() >= budget) {
      stopped = true;
      break;
    }
    const lastKey = group[group.length - 1] ?? "";
    // Before the work: an invocation that dies inside the rebuild must not meet it again first.
    await store(lastKey);
    handledTo = lastKey;
    repaired += await repairPage(run, group, now);
  }
  // Truncated page or budget stop: continue after what was handled; otherwise start over.
  await store(stopped || page.truncated ? handledTo : undefined);
  return repaired;
}

/** Repairs the packages whose markers are the given keys (one key prefix). */
async function repairPage(
  env: Pick<Env, "R2_BUCKET" | "ECOSYSTEMS" | "PUBLIC_URL">,
  objects: readonly string[],
  now: Date,
): Promise<number> {
  const groups = new Map<string, { keys: string[]; markers: RepairMarker[] }>();
  for (const key of objects) {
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
      await deleteBestEffort(env, key);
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
    let fresh = false;
    // A failed mutation's time, carried by the markers, is a floor for `updated`.
    const notBefore = markers
      .map((m) => m.updated)
      .filter((t) => t !== undefined)
      .sort()
      .pop();
    try {
      if (adapter.repository !== undefined) {
        // Only the entry is derived from what a request may have left unfinished. A failure keeps
        // the markers read.
        await settleRepositoryMeta(repositoryContext(env.R2_BUCKET, adapter, newest.name, now), {
          updated: rfc3339(now),
          touch: false,
          notBefore,
        });
        repaired += 1;
        await deleteBestEffort(env, keys);
        continue;
      }
      // A marker may outlive a change of PUBLIC_URL: the current setting wins over the URL
      // recorded, which is only the fallback when the setting is absent.
      const publicUrl = configuredPublicUrl(env) ?? newest.publicUrl;
      await settlePackage(env, adapter, newest.name, { publicUrl }, now, {
        deps: "all",
        touch: false,
        indexKeys: [...new Set(markers.flatMap((m) => m.indexKeys))],
        notBefore,
        onMarker: () => {
          fresh = true;
        },
      });
    } catch {
      // A fresh marker holds the keys of the markers read and the URL used: they are redundant.
      if (fresh) await deleteBestEffort(env, keys);
      continue;
    }
    repaired += 1;
    await deleteBestEffort(env, keys);
  }
  return repaired;
}

/**
 * Deletes markers; a failure leaves them for a later run (settling is idempotent) and must not
 * keep the rest of the page from being handled.
 */
async function deleteBestEffort(
  env: Pick<Env, "R2_BUCKET">,
  keys: string | string[],
): Promise<void> {
  try {
    await env.R2_BUCKET.delete(keys);
  } catch {
    // Handled again by a later run.
  }
}
