/**
 * The delete of a whole repository. One state write, `purge`, deletes it for everybody: nothing
 * is served any more and every other change is refused. The objects are then removed page by page,
 * by the request, by the cron, or by both at once, and the last step replaces the state document
 * by an empty one, so that the name can be used again.
 *
 * The document is never removed. Its revision goes on rising and its `epoch` is new, so no etag
 * of the old history comes back, and an upload that began in the old epoch can no longer be
 * committed (`CommitInput.epoch`). That is what makes a stalled purge harmless: whatever it has
 * listed was stored for the old epoch, and nothing in the new one can refer to it.
 */

import { ValidationError } from "../errors";
import { packagePrefix } from "../storage";
import { mapLimit, readGeneration } from "./entries";
import { type Budget, isStillLive } from "./gc";
import { blobPrefix, gcScratchKey, repositoryIndexPrefix } from "./keys";
import { change } from "./modify";
import {
  emptyState,
  mutateState,
  nextRevision,
  type Plan,
  readState,
  type RepoContext,
  type RepositoryState,
} from "./state";

/** Fails when the manifest of a live version that is not in `validated` cannot be read. */
async function validateManifests(
  c: RepoContext,
  state: RepositoryState,
  validated: Set<string>,
): Promise<void> {
  const open = Object.entries(state.versions).filter(([, { gen }]) => !validated.has(gen));
  await mapLimit(c.concurrency, open, async ([version, { gen }]) => {
    const generation = await readGeneration(c, version, gen);
    // One that was deleted since is no problem: the mark is planned again on the new state.
    if (typeof generation === "string" && (await isStillLive(c, version, gen))) {
      throw new ValidationError(
        "internal_error",
        `The manifest of ${version} is missing or damaged, so nothing was deleted; ` +
          "delete that version first.",
      );
    }
    validated.add(gen);
  });
}

/**
 * Marks the repository as deleted and returns its versions, unsorted. Nothing happens unless the
 * manifests of all of them can be read: a damaged one hints at a problem that an administrator
 * should look at while everything is still there. A delete that is in progress already is joined.
 */
export async function beginPurge(c: RepoContext): Promise<string[]> {
  const id = c.newId();
  const validated = new Set<string>();
  const versionsOf = (state: RepositoryState) => Object.keys(state.versions);
  return change<string[]>(
    c,
    async (state): Promise<Plan<string[]>> => {
      if (state === null) throw new ValidationError("not_found");
      if (state.purge !== undefined) return { keep: versionsOf(state) };
      await validateManifests(c, state, validated);
      return { write: { ...state, purge: { id } }, result: versionsOf(state) };
    },
    (state) => (state?.purge?.id === id ? versionsOf(state) : null),
  );
}

export interface PurgeResult {
  /** Nothing is left to do: the state document is an empty one. */
  readonly done: boolean;
  /** Objects deleted, index entries included. */
  readonly deleted: number;
}

/**
 * Removes the objects of a repository that is being deleted, then resets its state document.
 * What it has done need not be stored, so after an error, or when the budget is used up, the
 * next call continues. Calls may overlap.
 */
export async function continuePurge(c: RepoContext, budget: Budget): Promise<PurgeResult> {
  const { eco } = c.adapter;
  const id = (await readState(c)).state?.purge?.id;
  if (id === undefined) return { done: true, deleted: 0 };
  // The manifests last: they are what tells about everything else.
  const prefixes = [
    repositoryIndexPrefix(eco, c.name),
    blobPrefix(eco, c.name),
    packagePrefix(eco, c.name),
  ];
  let deleted = 0;
  /**
   * A commit that was under way may still write, first its manifest and then its entries. So the
   * end is reached when one pass over all three prefixes finds nothing.
   */
  for (let found = true; found;) {
    found = false;
    for (const prefix of prefixes) {
      for (let truncated = true; truncated;) {
        if (deleted > 0 && budget.exhausted()) return { done: false, deleted };
        const page = await c.bucket.list({ prefix });
        ({ truncated } = page);
        if (page.objects.length === 0) break;
        found = true;
        // Another call may have finished, and what was listed may belong to a repository created since.
        if ((await readState(c)).state?.purge?.id !== id) return { done: true, deleted };
        await c.bucket.delete(page.objects.map(({ key }) => key));
        deleted += page.objects.length;
      }
    }
  }
  await c.bucket.delete(gcScratchKey(eco, c.name));
  await mutateState<null>(c, async (state): Promise<Plan<null>> => {
    if (state?.purge?.id !== id) return { keep: null };
    return { write: { ...emptyState(c.newId()), swept: nextRevision(state) }, result: null };
  });
  return { done: true, deleted };
}
