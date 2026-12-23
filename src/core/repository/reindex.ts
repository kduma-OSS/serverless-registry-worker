/**
 * Writing the index of a repository again from the manifests of its live versions, and, when the
 * state document itself is lost, rebuilding that from the manifests that are stored.
 *
 * A reindex only adds entries. It may do so for a version that is deleted at the same time, after
 * the delete has removed them, so it looks at the state once more afterwards and takes back what
 * it wrote for a generation that is not live any more.
 *
 * It also makes a state document that was restored from a backup fit for garbage collection again
 * ({@link renewCollection}).
 *
 * The recovery cannot tell which manifests were live. It adopts the newest generation of each
 * version whose objects are all there; yanks and manual tags are lost, and a publish or a delete
 * that was interrupted may turn out as completed or undone. Nothing is deleted: what is not
 * adopted stays until a full scan (`gc`) finds it.
 */

import { ValidationError } from "../errors";
import { packagePrefix } from "../storage";
import { rfc3339 } from "../time";
import {
  deleteEntries,
  liveOf,
  mapLimit,
  readGeneration,
  type StoredGeneration,
  writeEntries,
} from "./entries";
import { type Budget, isStillLive, versionsAfter } from "./gc";
import { gcScratchKey, objectRefKey, objectRefOfKey, type ObjectRef, parseObjectRef } from "./keys";
import { allReferrerRefs } from "./referrers";
import {
  checkNotPurging,
  emptyState,
  entryOf,
  hasPendingWork,
  type LiveVersion,
  mutateState,
  nextRevision,
  type Plan,
  readState,
  record,
  type RepoContext,
  type RepositoryState,
  withEntries,
} from "./state";

/** Where the next step goes on; `manifests` counts those read so far. */
export type ReindexCursor =
  | { readonly after: string; readonly manifests: number }
  /** Of a recovery, whose progress is in the scratch file. */
  | { readonly recovery: string };

export interface ReindexStep {
  readonly manifests: number;
  /** Live versions whose manifest is missing or damaged, or, in a recovery, not adopted ones. */
  readonly damaged: readonly string[];
  /** Whether this step belongs to a recovery. */
  readonly recovered: boolean;
  /** `null` after the last step. */
  readonly next: ReindexCursor | null;
}

/**
 * One step of a reindex; at least one version is handled however small the budget. The caller
 * makes sure that the repository exists, and settles the package list after the last step.
 */
export async function reindexStep(
  c: RepoContext,
  cursor: ReindexCursor | null,
  budget: Budget,
): Promise<ReindexStep> {
  const { state } = await readState(c);
  if (state === null) {
    if (cursor !== null && !("recovery" in cursor)) startAgain();
    return recoverStep(c, cursor?.recovery ?? null, budget);
  }
  // Another recovery may have ended meanwhile; what it adopted is indexed from the beginning.
  const from = cursor === null || "recovery" in cursor ? null : cursor;
  // Before the refusal: an interrupted delete, too, goes on only if the cron can find it.
  if (from === null) await renewCollection(c);
  checkNotPurging(state);
  return entriesStep(c, state, from, budget);
}

/**
 * Lets garbage collection start afresh. After a restore two things may be wrong: the state
 * document has lost the metadata by which the cron finds repositories with work, and the scratch
 * file has a scan of what came after the backup, which would condemn what the restored versions
 * need.
 *
 * Writing the document sets the metadata. Its candidates count as added by this write, so the
 * verdict of every scan that started before it is void, also of one that a collection holds in
 * memory now and stores again after the delete below. That delete is for a scan that started at a
 * revision the restored document has yet to reach. If it hits a scan that has only just begun,
 * the next collection begins another.
 *
 * A recovery needs none of this: its document is new, and so is the epoch.
 */
async function renewCollection(c: RepoContext): Promise<void> {
  await mutateState<null>(c, async (state): Promise<Plan<null>> => {
    if (state === null || !hasPendingWork(state)) return { keep: null };
    const refs = Object.keys(state.candidates);
    const candidates = withEntries(state.candidates, refs, nextRevision(state));
    return { write: { ...state, candidates }, result: null };
  });
  await c.bucket.delete(gcScratchKey(c.adapter.eco, c.name));
}

function startAgain(): never {
  throw new ValidationError(
    "invalid_request",
    "This reindex cannot be continued; start it again without a cursor.",
  );
}

/** Whether a generation is the live one of a repository that is not being deleted. */
async function isServed(c: RepoContext, { version, gen }: StoredGeneration): Promise<boolean> {
  const { state } = await readState(c);
  return (
    state !== null && state.purge === undefined && entryOf(state.versions, version)?.gen === gen
  );
}

async function entriesStep(
  c: RepoContext,
  state: RepositoryState,
  from: { readonly after: string; readonly manifests: number } | null,
  budget: Budget,
): Promise<ReindexStep> {
  let manifests = from?.manifests ?? 0;
  const damaged: string[] = [];
  let after: string | null = null;
  for (const version of versionsAfter(state, from?.after ?? null)) {
    if (after !== null && budget.exhausted()) {
      return { manifests, damaged, recovered: false, next: { after, manifests } };
    }
    after = version;
    const gen = entryOf(state.versions, version)?.gen ?? "";
    const generation = await readGeneration(c, version, gen);
    if (typeof generation === "string") {
      if (await isStillLive(c, version, gen)) damaged.push(version);
      continue;
    }
    manifests += 1;
    await writeEntries(c, generation);
    if (!(await isServed(c, generation))) await deleteEntries(c, generation);
  }
  return { manifests, damaged, recovered: false, next: null };
}

// ---------------------------------------------------------------------------------------------
// Recovery
// ---------------------------------------------------------------------------------------------

/**
 * Progress of a recovery, in the scratch file, which garbage collection does not use while there
 * is no state document.
 */
interface Recovery {
  readonly recovery: string;
  /** Key of the last manifest looked at. */
  readonly after: string | null;
  readonly manifests: number;
  readonly versions: readonly (readonly [string, LiveVersion])[];
}

async function loadRecovery(c: RepoContext, id: string): Promise<Recovery> {
  const object = await c.bucket.get(gcScratchKey(c.adapter.eco, c.name));
  if (object === null) return startAgain();
  // Written by this module and never restored from anywhere, so its form is not checked.
  const stored = await object.json<Partial<Recovery>>();
  return stored.recovery === id ? (stored as Recovery) : startAgain();
}

/** The stored generations, by version; each list from the oldest to the newest. */
async function* generationsByVersion(
  c: RepoContext,
  after: string | null,
): AsyncGenerator<{ version: string; gens: string[]; last: string }> {
  const { eco } = c.adapter;
  let group: { version: string; gens: string[]; last: string } | null = null;
  let cursor: string | undefined;
  do {
    const page: R2Objects = await c.bucket.list({
      prefix: packagePrefix(eco, c.name),
      ...(cursor === undefined ? {} : { cursor }),
      ...(cursor === undefined && after !== null ? { startAfter: after } : {}),
    });
    for (const { key } of page.objects) {
      const parsed = parseObjectRef(objectRefOfKey(eco, c.name, key) ?? "");
      if (parsed?.kind !== "generation") continue;
      if (group !== null && group.version !== parsed.version) {
        yield group;
        group = null;
      }
      group ??= { version: parsed.version, gens: [], last: key };
      group.gens.push(parsed.gen);
      group.last = key;
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor !== undefined);
  if (group !== null) yield group;
}

async function recoverStep(
  c: RepoContext,
  id: string | null,
  budget: Budget,
): Promise<ReindexStep> {
  const { eco } = c.adapter;
  const from = id === null ? null : await loadRecovery(c, id);
  const versions = [...(from?.versions ?? [])];
  let manifests = from?.manifests ?? 0;
  let last: string | null = null;
  const damaged: string[] = [];

  /** Sizes of the objects looked at in this step; versions share most of them. */
  const sizes = new Map<ObjectRef, number | null>();
  const isComplete = async (generation: StoredGeneration): Promise<boolean> => {
    const found = await mapLimit(c.concurrency, generation.files, async ({ name, size }) => {
      const ref = entryOf(generation.objects, name) as ObjectRef;
      let stored = sizes.get(ref);
      if (stored === undefined) {
        stored = (await c.bucket.head(objectRefKey(eco, c.name, ref)))?.size ?? null;
        sizes.set(ref, stored);
      }
      return stored === size;
    });
    return !found.includes(false);
  };

  for await (const group of generationsByVersion(c, from?.after ?? null)) {
    if (last !== null && budget.exhausted()) {
      const recovery = id ?? c.newId();
      const progress: Recovery = { recovery, after: last, manifests, versions };
      await c.bucket.put(gcScratchKey(eco, c.name), JSON.stringify(progress), {
        httpMetadata: { contentType: "application/json" },
      });
      return { manifests, damaged, recovered: true, next: { recovery } };
    }
    last = group.last;
    let adopted = false;
    for (const gen of group.gens.reverse()) {
      const generation = await readGeneration(c, group.version, gen);
      if (typeof generation === "string") continue;
      manifests += 1;
      if (!(await isComplete(generation))) continue;
      await writeEntries(c, generation);
      versions.push([group.version, liveOf(generation)]);
      adopted = true;
      break;
    }
    if (!adopted) damaged.push(group.version);
  }
  await mutateState<null>(c, async (state): Promise<Plan<null>> => {
    // Another recovery was faster.
    if (state !== null) return { keep: null };
    const empty = emptyState(c.newId());
    // Which versions had a manual tag is lost. Retention counts from now for all of them, so that
    // there is time to set the tags again.
    const released = rfc3339(c.now);
    const adopted = record(
      versions.map(([version, live]): [string, LiveVersion] => [version, { ...live, released }]),
    );
    // One whose last owner was deleted may have been adopted; collection decides on each.
    const candidates = withEntries(empty.candidates, allReferrerRefs(adopted), nextRevision(null));
    return { write: { ...empty, versions: adopted, candidates }, result: null };
  });
  if (id !== null) await c.bucket.delete(gcScratchKey(eco, c.name));
  return { manifests, damaged, recovered: true, next: null };
}
