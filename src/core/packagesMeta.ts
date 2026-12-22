/** Rebuilding `_meta/packages.json` from what the bucket holds. */

import { ADAPTERS } from "../adapters/index";
import { type Adapter, type Eco, ECOS } from "../adapters/types";
import { mapLimit } from "./repository/entries";
import { repositoryOfStateKey, statePrefix } from "./repository/keys";
import {
  listAll,
  type PackageMetaEntry,
  packageMetaEntry,
  type PackagesMeta,
  replacePackagesMeta,
  scanPackages,
  type StorageEnv,
} from "./storage";
import { isUnreadableRepository, loadVersions } from "./versions";

/** Simultaneous R2 reads; a Worker invocation may have six connections open. */
const CONCURRENCY = 6;

/**
 * The entries of an ecosystem of repositories, from their state documents: the manifests do not
 * tell which versions are live. A repository whose document is damaged is left out until it is
 * reindexed; a read that fails is thrown.
 */
async function scanRepositories(
  env: StorageEnv,
  adapter: Adapter,
): Promise<Record<string, PackageMetaEntry>> {
  const { eco } = adapter;
  const names = (await listAll(env, statePrefix(eco)))
    .map(({ key }) => repositoryOfStateKey(eco, key))
    .filter((name) => name !== null);
  const entries = await mapLimit(CONCURRENCY, names, async (name) => {
    try {
      const manifests = (await loadVersions(env, adapter, name, () => false)).map(
        ({ manifest }) => manifest,
      );
      const updated = manifests.map(({ published }) => published).sort();
      return packageMetaEntry(adapter, manifests, updated.at(-1) ?? "");
    } catch (err) {
      if (!isUnreadableRepository(err)) throw err;
      console.error(`Left ${eco} ${name} out of the package list:`, (err as Error).message);
      return null;
    }
  });
  const out: Record<string, PackageMetaEntry> = {};
  names.forEach((name, i) => {
    const entry = entries[i] ?? null;
    if (entry !== null && entry.versions > 0) out[name] = entry;
  });
  return out;
}

/**
 * Recomputes `_meta/packages.json`, for one ecosystem or for all of them: from the listing of
 * manifests (version count per package and the newest manifest upload as `updated`), or for
 * repositories from their state documents (complete entries, `updated` being the newest publish).
 */
export async function rebuildPackagesMeta(env: StorageEnv, eco?: Eco): Promise<PackagesMeta> {
  const scanned = await Promise.all(
    (eco === undefined ? ECOS : [eco]).map(async (e) => {
      const adapter = ADAPTERS[e];
      const entries =
        adapter.repository === undefined
          ? await scanPackages(env, e)
          : await scanRepositories(env, adapter);
      return [e, entries] as const;
    }),
  );
  return replacePackagesMeta(env, scanned);
}
