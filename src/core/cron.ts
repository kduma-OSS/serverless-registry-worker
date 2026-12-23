/**
 * The hourly `scheduled` cleanup (see "Publishing" in docs/spec.md): uncommitted uploads older
 * than 24 hours and auth entries whose `expires` has passed. Nothing else is touched; a
 * credential record is never deleted, even when its last entry expires. For the repositories of
 * the OCI module it also hands over what a stale upload left behind to garbage collection, and
 * runs that within a budget. Both also happen while the ecosystem is disabled: disabling it
 * must not turn blobs into garbage nobody knows of. Only when a retention period is set does it
 * delete published versions: untagged ones that are older.
 */

import { ADAPTERS } from "../adapters/index";
import { type Adapter, ECOS, type Manifest } from "../adapters/types";
import type { Env } from "../env";
import { getCredential, listCredentials, putCredential, type AuthRecordEntry } from "./auth";
import { configuredPublicUrl, enabledEcosystems, untaggedRetentionDays } from "./config";
import { repositoryContext } from "./repository/context";
import { type Budget, collect } from "./repository/gc";
import {
  RECOVERY_CURSOR_KEY,
  REPOSITORY_CURSOR_KEY,
  repositoryOfStateKey,
  RETENTION_CURSOR_KEY,
  statePrefix,
} from "./repository/keys";
import { pruneVersions } from "./repository/operations";
import { DAY_MS, prunable } from "./repository/prune";
import { settleOrMark } from "./repository/publish";
import { continuePurge } from "./repository/purge";
import { recoverUpload } from "./repository/recover";
import { readState, warn } from "./repository/state";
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

export type CronEnv = Pick<
  Env,
  "AUTH" | "R2_BUCKET" | "ECOSYSTEMS" | "PUBLIC_URL" | "OCI_UNTAGGED_RETENTION_DAYS"
>;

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
  /** Untagged versions deleted because they were older than the retention period. */
  prunedVersions: number;
}

/**
 * Records of old uploads read per run. After a busy day there can be more of them than an
 * invocation may do R2 operations.
 */
export const STALE_UPLOADS_PER_RUN = 500;

/** Soft limits of R2 operations per run for the recovery of uploads, retention and collection. */
export const RECOVERY_BUDGET = 300;
export const RETENTION_BUDGET = 300;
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

/** The digests of the files that the publisher was to upload. */
function uploadedFiles({ files, repository }: StagingMeta): string[] {
  const present = new Set<unknown>(Array.isArray(repository?.present) ? repository.present : []);
  return files.filter(({ name }) => !present.has(name)).map(({ sha256 }) => sha256);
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
      blobs: uploadedFiles(meta),
    });
    if (recovered === "recorded") return true;
    logFailure(
      what,
      recovered === "full"
        ? "too many objects wait for garbage collection"
        : "the state document of the repository is missing",
    );
    return false;
  } catch (e) {
    logFailure(what, e);
    return false;
  }
}

/**
 * Removes the stale uploads; the state document of a repository learns first where the objects of
 * an upload to it are. Such a recovery costs R2 operations, of which `limit` is the budget. One
 * that fails is likely to fail for the other uploads to the repository as well, so these wait for
 * the next run. When the budget is used up, the next run goes on after the last upload tried: a
 * repository that fails every time does not keep the others waiting. The same holds when there are
 * more than `records` old uploads.
 */
export async function cleanupStaging(
  env: Pick<CronEnv, "R2_BUCKET">,
  now: Date,
  limit: number = RECOVERY_BUDGET,
  records: number = STALE_UPLOADS_PER_RUN,
): Promise<{ uploads: number; objects: number }> {
  const { start, store } = await openCursor(env.R2_BUCKET, RECOVERY_CURSOR_KEY);
  const { stale, last: end } = await listStaleUploads(
    env,
    new Date(now.getTime() - STAGING_MAX_AGE_MS),
    { limit: records, after: start },
  );
  const { bucket, budget } = budgeted(env.R2_BUCKET, limit);
  const toRepository: { uploadId: string; meta: StagingMeta; adapter: Adapter }[] = [];
  let uploads = 0;
  let objects = 0;
  const remove = async (uploadId: string) => {
    objects += await deleteStaging(env, uploadId);
    uploads += 1;
  };
  for (const { uploadId, meta } of stale) {
    const adapter = meta === null ? null : ADAPTERS[meta.eco];
    if (meta !== null && adapter?.repository !== undefined) {
      toRepository.push({ uploadId, meta, adapter });
    } else await remove(uploadId);
  }
  const failed = new Set<string>();
  let last: string | undefined;
  for (const { uploadId, meta, adapter } of toRepository) {
    // What is not recovered now keeps its record and is stale in the next run, too.
    const repository = `${meta.eco}/${meta.name}`;
    if (failed.has(repository)) continue;
    if (last !== undefined && budget.exhausted()) {
      await store(last);
      return { uploads, objects };
    }
    last = uploadId;
    if (await recover(bucket, adapter, uploadId, meta, now)) await remove(uploadId);
    else failed.add(repository);
  }
  await store(end);
  return { uploads, objects };
}

/** Where the last run stopped, and how this one stores where it did; see {@link openCursor}. */
interface Cursor {
  /** `undefined` when the last run reached the end. */
  start: string | undefined;
  store(after: string | undefined): Promise<void>;
}

async function openCursor(bucket: R2Bucket, cursorKey: string): Promise<Cursor> {
  const start = await readCursor(bucket, cursorKey);
  let stored = start;
  const store = async (after: string | undefined) => {
    if (after === stored) return;
    // Best effort: without the cursor the next run only begins somewhere else.
    try {
      if (after === undefined) await bucket.delete(cursorKey);
      else {
        await bucket.put(cursorKey, JSON.stringify({ after }), {
          httpMetadata: { contentType: "application/json" },
        });
      }
      stored = after;
    } catch {
      // Ignored.
    }
  };
  return { start, store };
}

/** The `after` of a stored cursor. */
async function readCursor(bucket: R2Bucket, cursorKey: string): Promise<string | undefined> {
  const object = await bucket.get(cursorKey);
  if (object === null) return undefined;
  try {
    const value = await object.json<{ after?: unknown } | null>();
    return typeof value?.after === "string" ? value.after : undefined;
  } catch {
    // Without a readable cursor the run starts at the beginning.
    return undefined;
  }
}

/** A repository that {@link visitRepositories} has come to. */
interface Visit {
  adapter: Adapter;
  name: string;
  /**
   * Called before the first expensive step: should that end the invocation, the next run goes on
   * with another repository.
   */
  begin(): Promise<void>;
}

/**
 * Walks the repositories that `wants` accepts by the listed state document, and starts none once
 * the budget was used up. Where it stopped is stored under `cursorKey`; the next run continues
 * there, so that a large repository, or one that fails every time, does not keep the others
 * waiting. A visit handles its own errors.
 */
async function visitRepositories(
  bucket: R2Bucket,
  budget: Budget,
  cursorKey: string,
  wants: (stateObject: R2Object) => boolean,
  visit: (repository: Visit) => Promise<void>,
): Promise<void> {
  const adapters = Object.values(ADAPTERS).filter((a) => a.repository !== undefined);
  const { start, store } = await openCursor(bucket, cursorKey);

  let last: string | undefined;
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
      for (const object of page.objects) {
        const { key } = object;
        const name = repositoryOfStateKey(adapter.eco, key);
        if (name === null || !wants(object)) continue;
        if (last !== undefined && budget.exhausted()) return store(last);
        last = key;
        await visit({ adapter, name, begin: () => store(key) });
      }
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor !== undefined);
  }
  await store(undefined);
}

/**
 * Collects garbage in the repositories that have work, and goes on deleting those whose delete
 * was interrupted; which ones, the custom metadata `work` of their state documents tells.
 * `limit` is the budget of R2 operations. Returns the objects deleted.
 */
export async function collectRepositories(
  env: Pick<CronEnv, "R2_BUCKET" | "PUBLIC_URL">,
  now: Date,
  limit: number = COLLECTION_BUDGET,
): Promise<number> {
  const { bucket, budget } = budgeted(env.R2_BUCKET, limit);
  const hasWork = ({ customMetadata }: R2Object) => customMetadata?.work === "1";
  let deleted = 0;
  await visitRepositories(
    bucket,
    budget,
    REPOSITORY_CURSOR_KEY,
    hasWork,
    async ({ adapter, name, begin }) => {
      await begin();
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
          // Nothing of the repository is collected until somebody does this.
          warn(c, "repository_collection_stopped", {
            version: result.unreadable,
            reason: "The manifest of this version is missing or damaged; delete the version.",
          });
        }
      } catch (e) {
        logFailure(what, e);
      }
    },
  );
  return deleted;
}

/**
 * Prunes the untagged versions that are older than `OCI_UNTAGGED_RETENTION_DAYS`; nothing while
 * that is unset or the ecosystem is disabled. Every repository costs a read of its state
 * document, those with old versions the deletes. Returns the versions deleted, without the
 * referrers that went with them.
 */
export async function pruneRepositories(
  env: Pick<CronEnv, "R2_BUCKET" | "PUBLIC_URL" | "ECOSYSTEMS" | "OCI_UNTAGGED_RETENTION_DAYS">,
  now: Date,
  limit: number = RETENTION_BUDGET,
): Promise<number> {
  const days = untaggedRetentionDays(env);
  const enabled = new Set(enabledEcosystems(env));
  if (days === null || !Object.values(ADAPTERS).some((a) => a.repository && enabled.has(a.eco))) {
    return 0;
  }
  const { bucket, budget } = budgeted(env.R2_BUCKET, limit);
  let pruned = 0;
  await visitRepositories(
    bucket,
    budget,
    RETENTION_CURSOR_KEY,
    () => true,
    async ({ adapter, name, begin }) => {
      if (!enabled.has(adapter.eco)) return;
      try {
        const c = repositoryContext(bucket, adapter, name, now);
        const { state } = await readState(c);
        if (state === null || state.purge !== undefined) return;
        if (prunable(state, now.getTime() - days * DAY_MS).length === 0) return;
        await begin();
        const { step } = await pruneVersions(
          env,
          c,
          { days, after: null, limit: Infinity, budget },
          // The collection of this run follows, with a budget of its own.
          () => budget,
          configuredPublicUrl(env) ?? "",
        );
        pruned += step.deleted.length;
      } catch (e) {
        logFailure(`Retention of ${adapter.eco}/${name}`, e);
      }
    },
  );
  return pruned;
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
  // One after the other: each leaves work for the next, and they write the same documents.
  const pruned = recovered
    .then(() => pruneRepositories(env, now))
    .catch((e: unknown) => {
      logFailure("Retention of untagged versions", e);
      return 0;
    });
  const [staging, auth, upgraded, repaired, prunedVersions, collected] = await Promise.all([
    recovered,
    cleanupSecrets(env, now),
    upgradePackageEntries(env),
    repairPackages(env, now),
    pruned,
    pruned.then(() => collectRepositories(env, now)),
  ]);
  return {
    upgradedPackages: upgraded,
    repairedPackages: repaired,
    prunedVersions,
    collectedObjects: collected,
    staleUploads: staging.uploads,
    stagingObjects: staging.objects,
    expiredSecrets: auth.secrets,
    updatedCredentials: auth.credentials,
  };
}
