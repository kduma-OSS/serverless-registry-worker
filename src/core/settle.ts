/**
 * Rebuilding what is derived from a package's manifests (index files, dependency graph entries,
 * `_meta/packages.json` entry) so that it stays correct when requests overlap.
 */

import type { Adapter, IndexContext, Manifest } from "../adapters/types";
import type { Env } from "../env";
import { ValidationError } from "./errors";
import {
  addPackageToMeta,
  deleteIndexFiles,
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
  /** The version the request is about, with any manifest of the package for index keys. */
  target?: { version: string; sample: Manifest } | undefined;
  /** `target`: only the target's graph entry is set or removed; `all`: the whole package's. */
  deps: "target" | "all";
  /** Advance `updated` of the meta entry even when nothing else in it changed. */
  touch: boolean;
  /** Any manifest of the package, to find the index keys to delete (none: never delete). */
  sample?: Manifest | undefined;
}

export interface Settled {
  /** The valid manifests the derived state was built from, lowest version first. */
  manifests: Manifest[];
  /** Whether the target's manifest was present (always `false` without a target). */
  targetPresent: boolean;
}

const ROUNDS = 5;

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
 * manifest object is present at all.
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
  const sample = target?.sample ?? options.sample;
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

    if (manifests.length > 0) {
      await writeIndexFiles(env, adapter.buildIndex(name, manifests, ctx), {
        skipUnchanged: true,
      });
    } else if (keys.length === 0 && sample !== undefined) {
      await deleteIndexFiles(
        env,
        adapter.buildIndex(name, [sample], ctx).map((f) => f.key),
      );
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
  throw new ValidationError(
    "internal_error",
    `Concurrent changes of ${eco} ${name} did not settle; try again.`,
  );
}
