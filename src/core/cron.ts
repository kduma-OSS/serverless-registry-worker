/**
 * The hourly `scheduled` cleanup (see "Publishing" in docs/spec.md): uncommitted uploads older
 * than 24 hours and auth entries whose `expires` has passed. Nothing else is touched; a
 * credential record is never deleted, even when its last entry expires. For the repositories of
 * the OCI module it also hands over what a stale upload left behind to garbage collection, and
 * runs that within a budget. Both also happen while the ecosystem is disabled: disabling it
 * must not turn blobs into garbage nobody knows of.
 */

import { ADAPTERS } from "../adapters/index";
import { type Adapter, ECOS, type Manifest } from "../adapters/types";
import type { Env } from "../env";
import { getCredential, listCredentials, putCredential, type AuthRecordEntry } from "./auth";
import { configuredPublicUrl } from "./config";
import { repositoryContext } from "./repository/context";
import { type Budget, collect } from "./repository/gc";
import { REPOSITORY_CURSOR_KEY, repositoryOfStateKey, statePrefix } from "./repository/keys";
import { settleOrMark } from "./repository/publish";
import { continuePurge } from "./repository/purge";
import { recoverUpload } from "./repository/recover";
import { countingBucket, repairPackages } from "./settle";
import { syncGhRepoIndex } from "./ghindex";
import {
  deleteStaging,
  listStaleUploads,
  packageMetaEntry,
  readPackagesMeta,
  type StagingMeta,
  upgradePackagesMeta,
} from "./storage";
import { rfc3339 } from "./time";
import { isUnreadableRepository, loadVersions } from "./versions";

export type CronEnv = Pick<Env, "AUTH" | "R2_BUCKET" | "ECOSYSTEMS" | "PUBLIC_URL">;

/** Age after which a staging upload (committed or not) is removed. */
export const STAGING_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export interface CleanupResult {
  /** Upload ids whose `_staging/<upload-id>/` prefix was removed. */
  staleUploads: number;
  /** Objects deleted under those prefixes. */
  stagingObjects: number;
  /** Auth entries removed because they expired. */
  expiredSecrets: number;
  /** Credential records rewritten. */
  updatedCredentials: number;
  /** Packages whose entry in `_meta/packages.json` got the description of its versions. */
  upgradedPackages: number;
  /** Packages whose rebuild had not settled and was repaired from a marker. */
  repairedPackages: number;
  /** Objects of repositories deleted by garbage collection, or because the repository was. */
  collectedObjects: number;
}

/** Soft limits of R2 operations per run for the recovery of uploads and for collection. */
export const RECOVERY_BUDGET = 300;
export const COLLECTION_BUDGET = 300;

/**
 * The packages given the description of their versions in one run. Each costs a listing and a
 * read of every manifest, so a run stays well inside the limits of a Worker invocation; an
 * old registry is caught up over several runs.
 */
export const META_UPGRADES_PER_RUN = 20;

/** Whether an entry has a parsable `expires` at or before `now`. Unparsable dates are kept. */
function isExpired(entry: AuthRecordEntry, now: number): boolean {
  if (entry.expires === null || entry.expires === undefined) return false;
  const expires = Date.parse(entry.expires);
  return !Number.isNaN(expires) && expires <= now;
}

/** A bucket whose operations use up a budget. */
function budgeted(bucket: R2Bucket, limit: number): { bucket: R2Bucket; budget: Budget } {
  const counted = countingBucket(bucket);
  return { bucket: counted.bucket, budget: { exhausted: () => counted.count() >= limit } };
}

/** Only the message: nothing of a request is at hand here, and no secret. */
function logFailure(what: string, reason: unknown): void {
  console.error(`${what}:`, reason instanceof Error ? reason.message : String(reason));
}

/** Tells the state document about the objects of an upload; `false` keeps the staging record. */
async function recover(
  bucket: R2Bucket,
  adapter: Adapter,
  uploadId: string,
  meta: StagingMeta,
  now: Date,
): Promise<boolean> {
  const what = `Recovery of upload ${uploadId} to ${meta.eco}/${meta.name}`;
  try {
    const recovered = await recoverUpload(repositoryContext(bucket, adapter, meta.name, now), {
      uploadId,
      version: meta.version,
      blobs: meta.files.map((file) => file.sha256),
    });
    if (!recovered) logFailure(what, "the state document of the repository is missing");
    return recovered;
  } catch (e) {
    logFailure(what, e);
    return false;
  }
}

async function cleanupStaging(
  env: CronEnv,
  now: Date,
): Promise<{ uploads: number; objects: number }> {
  const stale = await listStaleUploads(env, new Date(now.getTime() - STAGING_MAX_AGE_MS));
  const { bucket, budget } = budgeted(env.R2_BUCKET, RECOVERY_BUDGET);
  let uploads = 0;
  let objects = 0;
  for (const { uploadId, meta } of stale) {
    const adapter = meta === null ? null : ADAPTERS[meta.eco];
    if (meta !== null && adapter?.repository !== undefined) {
      // What is not recovered now keeps its record and is stale in the next run, too.
      if (budget.exhausted()) continue;
      if (!(await recover(bucket, adapter, uploadId, meta, now))) continue;
    }
    objects += await deleteStaging(env, uploadId);
    uploads += 1;
  }
  return { uploads, objects };
}

/** The state document the last run stopped at; `undefined` when it reached the end. */
async function readRepositoryCursor(bucket: R2Bucket): Promise<string | undefined> {
  const object = await bucket.get(REPOSITORY_CURSOR_KEY);
  if (object === null) return undefined;
  try {
    const value = await object.json<{ after?: unknown } | null>();
    return typeof value?.after === "string" ? value.after : undefined;
  } catch {
    // Without a readable cursor the run starts at the beginning.
    return undefined;
  }
}

/**
 * Collects garbage in the repositories that have work, and goes on deleting those whose delete
 * was interrupted; which ones, the custom metadata `work` of their state documents tells.
 * A run starts no further repository once `limit` R2 operations were used; the next one
 * continues after the last repository handled, so that a large one, or one that fails every
 * time, does not keep the others waiting. Returns the objects deleted.
 */
export async function collectRepositories(
  env: Pick<CronEnv, "R2_BUCKET" | "PUBLIC_URL">,
  now: Date,
  limit: number = COLLECTION_BUDGET,
): Promise<number> {
  const { bucket, budget } = budgeted(env.R2_BUCKET, limit);
  const adapters = Object.values(ADAPTERS).filter((a) => a.repository !== undefined);
  const start = await readRepositoryCursor(bucket);
  let stored = start;
  const store = async (after: string | undefined) => {
    if (after === stored) return;
    // Best effort: without the cursor the next run only begins somewhere else.
    try {
      if (after === undefined) await bucket.delete(REPOSITORY_CURSOR_KEY);
      else {
        await bucket.put(REPOSITORY_CURSOR_KEY, JSON.stringify({ after }), {
          httpMetadata: { contentType: "application/json" },
        });
      }
      stored = after;
    } catch {
      // Ignored.
    }
  };

  let deleted = 0;
  let handled = false;
  for (const adapter of adapters.sort((a, b) => (a.eco < b.eco ? -1 : 1))) {
    const prefix = statePrefix(adapter.eco);
    if (start !== undefined && start > prefix && !start.startsWith(prefix)) continue;
    let cursor: string | undefined;
    do {
      const page: R2Objects = await bucket.list({
        prefix,
        include: ["customMetadata"],
        ...(cursor !== undefined
          ? { cursor }
          : start?.startsWith(prefix) === true
            ? { startAfter: start }
            : {}),
      });
      for (const { key, customMetadata } of page.objects) {
        const name = repositoryOfStateKey(adapter.eco, key);
        if (customMetadata?.work !== "1" || name === null) continue;
        if (handled && budget.exhausted()) return deleted;
        // Before the work: a repository that ends the invocation is not the next one again.
        await store(key);
        handled = true;
        const what = `Garbage collection of ${adapter.eco}/${name}`;
        try {
          const c = repositoryContext(bucket, adapter, name, now);
          const result = await collect(c, budget);
          deleted += result.deleted;
          if (result.outcome === "purge") deleted += (await continuePurge(c, budget)).deleted;
          // The request behind this work may have ended before it changed the package list.
          const updated = { updated: rfc3339(now), touch: false };
          await settleOrMark(env, c, updated, configuredPublicUrl(env) ?? "");
          if (result.outcome === "unreadable") {
            logFailure(what, "stopped, the manifest of a live version cannot be read");
          }
        } catch (e) {
          logFailure(what, e);
        }
      }
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor !== undefined);
  }
  await store(undefined);
  return deleted;
}

async function cleanupSecrets(
  env: CronEnv,
  now: Date,
): Promise<{ secrets: number; credentials: number }> {
  const time = now.getTime();
  let secrets = 0;
  let credentials = 0;
  for (const listed of await listCredentials(env)) {
    if (!listed.auth.some((e) => isExpired(e, time))) continue;
    // Read again right before writing to keep the window for a lost concurrent edit small.
    const record = await getCredential(env, listed.project, { fresh: true });
    if (record === null) continue;
    const auth = record.auth.filter((e) => !isExpired(e, time));
    if (auth.length === record.auth.length) continue;
    const next = { ...record, auth };
    await putCredential(env, next);
    await syncGhRepoIndex(env, record, next);
    secrets += record.auth.length - auth.length;
    credentials += 1;
  }
  return { secrets, credentials };
}

/**
 * Gives the packages whose entry in `_meta/packages.json` was written by an older release (no
 * version numbers) the full description, up to {@link META_UPGRADES_PER_RUN} of them, so that
 * the package lists can do without listing and reading the bucket for them. A package changed
 * meanwhile is left to the next run.
 */
export async function upgradePackageEntries(
  env: CronEnv,
  limit: number = META_UPGRADES_PER_RUN,
): Promise<number> {
  const meta = await readPackagesMeta(env);
  const old = ECOS.flatMap((eco) =>
    Object.entries(meta[eco])
      .filter(([, entry]) => entry.names === undefined)
      .map(([name, entry]) => ({ eco, name, updated: entry.updated })),
  ).slice(0, limit);
  const upgrades = [];
  for (const { eco, name, updated } of old) {
    const adapter = ADAPTERS[eco];
    let manifests: Manifest[];
    try {
      manifests = (await loadVersions(env, adapter, name, () => false)).map((v) => v.manifest);
    } catch (err) {
      // It keeps its entry until it is reindexed; the others must not wait for that.
      if (!isUnreadableRepository(err)) throw err;
      continue;
    }
    if (manifests.length === 0) continue;
    upgrades.push({
      eco,
      name,
      expectedUpdated: updated,
      entry: packageMetaEntry(adapter, manifests, updated),
    });
  }
  return upgradePackagesMeta(env, upgrades);
}

/** Runs the hourly cleanup at `now`. */
export async function cleanup(env: CronEnv, now: Date = new Date()): Promise<CleanupResult> {
  const recovered = cleanupStaging(env, now);
  const [staging, auth, upgraded, repaired, collected] = await Promise.all([
    recovered,
    cleanupSecrets(env, now),
    upgradePackageEntries(env),
    repairPackages(env, now),
    recovered.then(() => collectRepositories(env, now)),
  ]);
  return {
    upgradedPackages: upgraded,
    repairedPackages: repaired,
    collectedObjects: collected,
    staleUploads: staging.uploads,
    stagingObjects: staging.objects,
    expiredSecrets: auth.secrets,
    updatedCredentials: auth.credentials,
  };
}
