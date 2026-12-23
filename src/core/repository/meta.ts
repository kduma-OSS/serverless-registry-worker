/** Keeping `_meta/packages.json`, which the package lists read, in step with a repository. */

import type { Adapter } from "../../adapters/types";
import { ValidationError } from "../errors";
import { addPackageToMeta, type PackageMetaEntry, removePackageFromMeta } from "../storage";
import { readAvailableState } from "./availability";
import { entryOf, type RepoContext, type RepositoryState } from "./state";

const ROUNDS = 5;

type Description = Required<Pick<PackageMetaEntry, "versions" | "names" | "latestYanked">>;

/**
 * What the entry says about the versions, lowest first; `null` when there are none, or none any
 * more because the repository is being deleted.
 */
function describe(adapter: Adapter, state: RepositoryState | null): Description | null {
  if (state === null || state.purge !== undefined) return null;
  const names = Object.keys(state.versions).sort((a, b) => adapter.compareVersions(a, b));
  const newest = names.at(-1);
  if (newest === undefined) return null;
  return {
    versions: names.length,
    names,
    latestYanked: entryOf(state.versions, newest)?.yanked === true,
  };
}

/**
 * Makes the entry of the repository agree with its state document. Like `settlePackage`, it looks
 * again after writing and starts over if the versions have changed: a change made after that look
 * is followed by a settlement of its own, so the last write always reflects the final state. When
 * this throws, the caller has to leave a repair marker.
 *
 * `updated` (RFC 3339) is the time of the change; with `touch` it is recorded even if nothing
 * else in the entry differs. The entry never gets an earlier time than `notBefore`.
 */
export async function settleRepositoryMeta(
  c: RepoContext,
  options: { updated: string; touch: boolean; notBefore?: string | undefined },
): Promise<void> {
  const env = { R2_BUCKET: c.bucket };
  const { eco } = c.adapter;
  // Also the newest time of an entry that an earlier round removed.
  let floor = options.notBefore;
  let wanted = describe(c.adapter, await readAvailableState(c));
  for (let round = 0; round < ROUNDS; round++) {
    if (wanted === null) {
      const removed = await removePackageFromMeta(env, eco, c.name);
      if (removed !== undefined && (floor === undefined || removed.updated > floor)) {
        floor = removed.updated;
      }
    } else {
      await addPackageToMeta(
        env,
        eco,
        c.name,
        { ...wanted, updated: options.updated },
        { touch: options.touch, ...(floor === undefined ? {} : { notBefore: floor }) },
      );
    }
    const current = describe(c.adapter, await readAvailableState(c));
    if (JSON.stringify(current) === JSON.stringify(wanted)) return;
    wanted = current;
  }
  throw new ValidationError(
    "internal_error",
    `Concurrent changes of ${eco} ${c.name} did not settle; try again.`,
  );
}
