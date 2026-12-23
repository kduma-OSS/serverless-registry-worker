/**
 * What the API does to a repository besides publishing and reading it (docs/api.md 6.8 to 6.11
 * and 6.31 to 6.33). These functions look up the repository, translate the kernel functions'
 * results into responses and bring the package list up to date afterwards.
 */

import type { Adapter, Eco, RepositorySupport } from "../../adapters/types";
import type { Env } from "../../env";
import type { OciVersion } from "../admin";
import type { Identity } from "../auth";
import type { AccessIdentity } from "../closure";
import { untaggedRetentionDays } from "../config";
import { ValidationError } from "../errors";
import { mayPublishTo, publishScope } from "../publishGrant";
import { withPublicGrants } from "../public";
import { countingBucket } from "../settle";
import { readPackagesMeta } from "../storage";
import { rfc3339 } from "../time";
import { type LoadedVersion, loadVersion, loadVersions, tagReader } from "../versions";
import { hasManifests, readAvailableState } from "./availability";
import { repositoryContext } from "./context";
import { type Budget, collect, type CollectResult } from "./gc";
import { isOwnKeyName } from "./keys";
import { deleteVersion, removeTag, setTag, setYanked } from "./modify";
import { settleRepositoryMeta } from "./meta";
import { settleOrMark } from "./publish";
import { DAY_MS, previewPrune, pruneStep, type PruneStep } from "./prune";
import { beginPurge, continuePurge } from "./purge";
import { type ReindexCursor, reindexStep } from "./reindex";
import { SCAN_PHASES, type ScanCursor, scanStep, unreadable } from "./scan";
import {
  checkNotPurging,
  entryOf,
  readState,
  type RepoContext,
  type RepositoryState,
} from "./state";

export type RepositoryEnv = Pick<Env, "R2_BUCKET" | "AUTH" | "ECOSYSTEMS">;

/** A repository a request names. */
export interface RepositoryTarget {
  adapter: Adapter;
  /** In the form in which it is stored. */
  name: string;
  now: Date;
  publicUrl: string;
}

const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;

/** The API has checked the caller's grants for the name and version; they depend on no more. */
const checked = () => true;

function notFound(message = "Package not found."): never {
  throw new ValidationError("not_found", message);
}

/** The context of a repository; `404` for a name that only shares its keys with one. */
function contextOf(env: RepositoryEnv, { adapter, name, now }: RepositoryTarget): RepoContext {
  if (!isOwnKeyName(adapter.eco, name)) notFound();
  return repositoryContext(env.R2_BUCKET, adapter, name, now);
}

/** Its state, too; `404` when there is none, `repository_unavailable` when it is lost. */
async function open(
  env: RepositoryEnv,
  target: RepositoryTarget,
): Promise<{ c: RepoContext; state: RepositoryState }> {
  const c = contextOf(env, target);
  const state = await readAvailableState(c);
  return state === null ? notFound() : { c, state };
}

/** The version as the caller sees it, which does not need its manifest to be readable. */
async function describeVersion(
  env: RepositoryEnv,
  { adapter, name }: RepositoryTarget,
  version: string,
  identity: AccessIdentity,
): Promise<LoadedVersion> {
  const reads = await tagReader(env, await withPublicGrants(env, identity), adapter);
  const loaded =
    (await loadVersion(env, adapter, name, version, reads)) ??
    (await loadVersions(env, adapter, name, reads)).find((v) => v.manifest.version === version);
  return loaded ?? notFound("Version not found.");
}

/** Yanks or unyanks a version, for a caller who may do it. */
export async function yankRepositoryVersion(
  env: RepositoryEnv,
  target: RepositoryTarget,
  version: string,
  yanked: boolean,
  identity: AccessIdentity,
): Promise<{ manifest: LoadedVersion["manifest"]; oci?: OciVersion }> {
  const { c, state } = await open(env, target);
  const before = entryOf(state.versions, version);
  await setYanked(c, { version, yanked, allows: checked });
  // Also when nothing changed: an earlier request may have failed at this point.
  const touch = (before?.yanked === true) !== yanked;
  await settleOrMark(env, c, { updated: rfc3339(target.now), touch }, target.publicUrl);
  return describeVersion(env, target, version, identity);
}

/** R2 operations after which a delete leaves the referrers of what it deleted to the cron. */
export const CASCADE_BUDGET = 100;

/** Of a version that was deleted without its manifest. */
function logDamaged(c: RepoContext, version: string): void {
  console.error(
    `The manifest of ${c.adapter.eco}/${c.name} ${version} was missing or damaged: ` +
      "only a full scan (gc) finds the objects of the version.",
  );
}

/**
 * Deletes the referrers that deletes have left without an owner, and garbage that is due. A
 * failure is only logged: nobody can read them any more, and the cron goes on where this stopped.
 */
async function collectOrphans(
  c: RepoContext,
  budget: Budget,
  what: string,
): Promise<CollectResult | null> {
  try {
    return await collect(c, budget);
  } catch (e) {
    console.error(
      `The referrers of ${what} were not all deleted:`,
      e instanceof Error ? e.message : String(e),
    );
    return null;
  }
}

/**
 * Deletes a version, for a caller who may do it. What it alone referred to is left to garbage
 * collection, which the cron runs; only if referrers may have lost their last owner a first,
 * limited run follows at once.
 */
export async function deleteRepositoryVersion(
  env: RepositoryEnv,
  target: RepositoryTarget,
  version: string,
): Promise<void> {
  const counted = countingBucket(env.R2_BUCKET);
  const { c } = await open({ ...env, R2_BUCKET: counted.bucket }, target);
  const { damaged, cascade } = await deleteVersion(c, { version, allows: checked });
  if (damaged) logDamaged(c, version);
  if (cascade) {
    const limit = counted.count() + CASCADE_BUDGET;
    const what = `${target.adapter.eco}/${target.name} ${version}`;
    await collectOrphans(c, { exhausted: () => counted.count() >= limit }, what);
  }
  await settleOrMark(env, c, { updated: rfc3339(target.now), touch: true }, target.publicUrl);
}

/** R2 operations a request spends on removing objects; the cron does the rest. */
export const PURGE_BUDGET = 300;

/** Deletes a whole repository; returns the versions it had, highest first. */
export async function deleteRepository(
  env: RepositoryEnv,
  target: RepositoryTarget,
): Promise<string[]> {
  const { adapter, name, now, publicUrl } = target;
  const { state } = await open(env, target);
  const counted = countingBucket(env.R2_BUCKET);
  const c = repositoryContext(counted.bucket, adapter, name, now);
  const listed = Object.hasOwn((await readPackagesMeta(env))[adapter.eco], name);
  const empty = state.purge === undefined && Object.keys(state.versions).length === 0;
  if (empty && !listed) notFound();
  // Only an entry of the package list that should not be there is left of an empty one.
  const versions = empty ? [] : await beginPurge(c);
  await settleOrMark(env, c, { updated: rfc3339(now), touch: true }, publicUrl);
  if (!empty) {
    const limit = counted.count() + PURGE_BUDGET;
    try {
      await continuePurge(c, { exhausted: () => counted.count() >= limit });
    } catch (e) {
      // For everybody the repository is gone already, and the cron goes on where this stopped.
      console.error(
        `The objects of ${adapter.eco}/${name} were not all deleted:`,
        e instanceof Error ? e.message : String(e),
      );
    }
  }
  return versions.sort((a, b) => adapter.compareVersions(b, a));
}

/** R2 operations after which a step of a reindex or of a full scan ends. */
export const STEP_BUDGET = 300;

/** The context of a request that works in steps, with its budget. */
function stepOf(env: RepositoryEnv, target: RepositoryTarget, limit: number) {
  const { bucket, count } = countingBucket(env.R2_BUCKET);
  const c = contextOf({ ...env, R2_BUCKET: bucket }, target);
  return { c, budget: { exhausted: () => count() >= limit } };
}

/** The cursor of a request body; clients hand back what they got and never look into it. */
function decodeCursor<T>(value: unknown, isValid: (cursor: Fields) => boolean): T | null {
  if (value === undefined || value === null) return null;
  let cursor: unknown;
  try {
    cursor = JSON.parse(decodeURIComponent(value as string));
  } catch {
    // Not one of ours.
  }
  if (
    typeof value !== "string" ||
    typeof cursor !== "object" ||
    cursor === null ||
    !isValid(cursor as Fields)
  ) {
    throw new ValidationError("invalid_request", "`cursor` is not valid.");
  }
  return cursor as T;
}

type Fields = Record<string, unknown>;

function encodeCursor(cursor: ReindexCursor | ScanCursor | PruneCursor | null): string | null {
  return cursor === null ? null : encodeURIComponent(JSON.stringify(cursor));
}

const isReindexCursor = ({ recovery, after, manifests }: Fields) =>
  typeof recovery === "string" || (typeof after === "string" && Number.isSafeInteger(manifests));

const isScanCursor = ({ phase, after }: Fields) =>
  (SCAN_PHASES as readonly unknown[]).includes(phase) &&
  (after === null || typeof after === "string");

const isPruneCursor = ({ after }: Fields) => after === null || typeof after === "string";

/** What a step of a reindex answers. */
export interface ReindexResponse {
  eco: Eco;
  name: string;
  manifests: number;
  damaged: string[];
  cursor: string | null;
  /** Only when the state document was lost and had to be rebuilt. */
  recovered?: true;
  message?: string;
}

/** `POST /api/v1/packages/oci/<name>/reindex`, one step. */
export async function reindexRepository(
  env: RepositoryEnv,
  target: RepositoryTarget,
  body: Fields,
  limit = STEP_BUDGET,
): Promise<ReindexResponse> {
  const { adapter, name } = target;
  const cursor = decodeCursor<ReindexCursor>(body.cursor, isReindexCursor);
  const { c, budget } = stepOf(env, target, limit);
  // Not `open`: a lost state document is what this can repair.
  if ((await readState(c)).state === null && !(await hasManifests(c))) notFound();
  const { manifests, damaged, recovered, next } = await reindexStep(c, cursor, budget);
  if (next === null) {
    await settleRepositoryMeta(c, { updated: rfc3339(target.now), touch: true });
    const { state } = await readState(c);
    const isEmpty = state === null || Object.keys(state.versions).length === 0;
    if (cursor === null && !recovered && isEmpty) notFound();
  }
  return {
    eco: adapter.eco,
    name,
    manifests,
    damaged: [...damaged],
    cursor: encodeCursor(next),
    ...(recovered
      ? {
          recovered,
          message:
            "The state document of this repository was missing; it is rebuilt from the stored " +
            "manifests. All yanks and manual tags are lost and have to be set again.",
        }
      : {}),
  };
}

/** `POST /api/v1/packages/oci/<name>/gc`, one step. */
export async function scanRepository(
  env: RepositoryEnv,
  target: RepositoryTarget,
  body: Fields,
  limit = STEP_BUDGET,
): Promise<{
  eco: Eco;
  name: string;
  dryRun: boolean;
  scanned: number;
  candidates: number;
  deleted: number;
  cursor: string | null;
}> {
  const { adapter, name } = target;
  supportOf(adapter);
  const { dryRun = false } = body;
  if (typeof dryRun !== "boolean") {
    throw new ValidationError("invalid_request", "`dryRun` must be a boolean.");
  }
  const cursor = decodeCursor<ScanCursor>(body.cursor, isScanCursor);
  const { c, budget } = stepOf(env, target, limit);
  if ((await readAvailableState(c)) === null) notFound();
  const { next, ...counts } = await scanStep(c, cursor, { dryRun, budget });
  return { eco: adapter.eco, name, dryRun, ...counts, cursor: encodeCursor(next) };
}

/** Where the next step of a prune goes on. */
interface PruneCursor {
  readonly after: string | null;
}

/**
 * Versions a request prunes at most. Each is a write of the state document, of which R2 accepts
 * about one per second, and a client does not wait for ever.
 */
export const PRUNE_PAGE = 20;
/** Versions a dry run names at most. */
export const PREVIEW_PAGE = 1000;

/**
 * Prunes some versions, and collects once if that is needed: for the referrers of what was
 * deleted, or because there are too many candidates to go on. `collected` is `null` when there was
 * no collection, or a failed one. The package list follows if anything was deleted.
 */
export async function pruneVersions(
  env: Pick<RepositoryEnv, "R2_BUCKET">,
  c: RepoContext,
  options: { days: number; after: string | null; limit: number; budget: Budget },
  collection: () => Budget,
  publicUrl: string,
): Promise<{ step: PruneStep; collected: CollectResult | null }> {
  const { days, ...rest } = options;
  const step = await pruneStep(c, { ...rest, before: c.now.getTime() - days * DAY_MS });
  for (const version of step.damaged) logDamaged(c, version);
  const collected =
    step.cascade || step.full
      ? await collectOrphans(c, collection(), `pruned versions of ${c.adapter.eco}/${c.name}`)
      : null;
  if (step.deleted.length > 0) {
    await settleOrMark(env, c, { updated: rfc3339(c.now), touch: true }, publicUrl);
  }
  return { step, collected };
}

/** `POST /api/v1/packages/oci/<name>/prune`, one step, for a caller who may delete all of it. */
export async function pruneRepository(
  env: RepositoryEnv & Pick<Env, "OCI_UNTAGGED_RETENTION_DAYS">,
  target: RepositoryTarget,
  body: Fields,
  limits: { versions?: number; preview?: number } = {},
): Promise<{
  eco: Eco;
  name: string;
  dryRun: boolean;
  olderThanDays: number;
  deletedVersions: readonly string[];
  cursor: string | null;
}> {
  const { adapter, name, now } = target;
  supportOf(adapter);
  const { dryRun = false, olderThanDays: days = untaggedRetentionDays(env) } = body;
  if (typeof dryRun !== "boolean") {
    throw new ValidationError("invalid_request", "`dryRun` must be a boolean.");
  }
  if (days === null) {
    throw new ValidationError(
      "invalid_request",
      "`olderThanDays` is required: this registry has no OCI_UNTAGGED_RETENTION_DAYS.",
    );
  }
  if (typeof days !== "number" || !Number.isSafeInteger(days) || days < 0) {
    throw new ValidationError(
      "invalid_request",
      "`olderThanDays` must be a non-negative whole number.",
    );
  }
  const after = decodeCursor<PruneCursor>(body.cursor, isPruneCursor)?.after ?? null;
  const counted = countingBucket(env.R2_BUCKET);
  const { c, state } = await open({ ...env, R2_BUCKET: counted.bucket }, target);
  checkNotPurging(state);
  const answer = (step: Pick<PruneStep, "deleted" | "more" | "after">) => ({
    eco: adapter.eco,
    name,
    dryRun,
    olderThanDays: days,
    deletedVersions: step.deleted,
    cursor: step.more ? encodeCursor({ after: step.after }) : null,
  });
  if (dryRun) {
    const before = now.getTime() - days * DAY_MS;
    return answer(await previewPrune(c, { before, after, limit: limits.preview ?? PREVIEW_PAGE }));
  }

  const { step, collected } = await pruneVersions(
    env,
    c,
    {
      days,
      after,
      limit: limits.versions ?? PRUNE_PAGE,
      budget: { exhausted: () => counted.count() >= STEP_BUDGET },
    },
    () => {
      const limit = counted.count() + CASCADE_BUDGET;
      return { exhausted: () => counted.count() >= limit };
    },
    target.publicUrl,
  );
  // The next step would find the same: a client that follows the cursor must not run in circles.
  const isStuck = collected?.outcome !== "more" && (collected?.deleted ?? 0) === 0;
  if (step.full && step.deleted.length === 0 && isStuck) {
    if (collected?.outcome === "unreadable") unreadable(collected.unreadable);
    throw new ValidationError(
      "rate_limited",
      "Too many objects of this repository wait for garbage collection; continue in some hours.",
    );
  }
  return answer(step);
}

/** `404` unless the repository has the version, for operations that have nothing to do. */
export async function requireRepositoryVersion(
  env: RepositoryEnv,
  target: RepositoryTarget,
  version: string,
): Promise<void> {
  const { state } = await open(env, target);
  if (entryOf(state.versions, version) === undefined) notFound("Version not found.");
}

/** The adapter's part for repositories; `404` for an ecosystem that has none. */
function supportOf(adapter: Adapter): RepositorySupport {
  return adapter.repository ?? notFound("Not found.");
}

/** `PUT /api/v1/packages/oci/<name>/tags/<tag>`. */
export async function putTag(
  env: RepositoryEnv,
  target: RepositoryTarget,
  identity: Identity,
  tag: string,
  body: Record<string, unknown>,
): Promise<{ eco: Eco; name: string; tag: string; version: string; digest: string }> {
  const { adapter, name } = target;
  supportOf(adapter).checkTagName(tag);
  const { version, digest } = body;
  if (typeof version !== "string") {
    throw new ValidationError("invalid_request", "`version` must be a string.");
  }
  if (typeof digest !== "string" || !DIGEST_RE.test(digest)) {
    throw new ValidationError("invalid_request", "`digest` must be `sha256:<64 hex>`.");
  }
  if (!adapter.validateVersion(version)) notFound("Version not found.");
  const allows = publishScope(identity, adapter, name);
  // Before the state is read: whether a version exists is not told to who may not publish it.
  if (!allows(version)) {
    throw new ValidationError("forbidden", `This credential may not change ${version}.`);
  }
  const { c } = await open(env, target);
  await setTag(c, { tag, version, digest, allows });
  return { eco: adapter.eco, name, tag, version, digest };
}

/**
 * `DELETE /api/v1/packages/oci/<name>/tags/<tag>`. A tag of a version that the caller may not
 * publish is answered like a missing one.
 */
export async function deleteTag(
  env: RepositoryEnv,
  target: RepositoryTarget,
  identity: Identity,
  tag: string,
): Promise<{ eco: Eco; name: string; tag: string; deleted: true }> {
  const { adapter, name } = target;
  supportOf(adapter);
  // Before the state is read, as in putTag.
  if (!mayPublishTo(identity, adapter, name)) {
    throw new ValidationError("forbidden", `This credential may not publish to ${name}.`);
  }
  const { c } = await open(env, target);
  await removeTag(c, { tag, allows: publishScope(identity, adapter, name) });
  return { eco: adapter.eco, name, tag, deleted: true };
}
