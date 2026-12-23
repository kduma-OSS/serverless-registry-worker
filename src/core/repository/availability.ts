/**
 * Telling a new repository from one that lost its state document, e.g. because the bucket was
 * restored from an incomplete backup. Which of the stored manifests are live is then unknown: a
 * new document would hide every version and let their names be published again. So such a
 * repository is unavailable until an administrator reindexes it.
 *
 * What makes the two distinguishable: a publish creates the state document before it writes its
 * manifest ({@link ensureState}), and the document is never deleted. A manifest without a state
 * document is therefore not the trace of a first publish that crashed.
 */

import { ValidationError } from "../errors";
import { packagePrefix } from "../storage";
import {
  emptyState,
  mutateState,
  type Plan,
  readState,
  type RepoContext,
  type RepositoryState,
} from "./state";

/** Whether the repository, which has no state document, has manifests. */
export async function hasManifests(c: RepoContext): Promise<boolean> {
  const prefix = packagePrefix(c.adapter.eco, c.name);
  return (await c.bucket.list({ prefix, limit: 1 })).objects.length > 0;
}

/**
 * The state of the repository, `null` when it is a new one. Throws `repository_unavailable` when
 * the state document is lost.
 */
export async function readAvailableState(c: RepoContext): Promise<RepositoryState | null> {
  const { state } = await readState(c);
  if (state !== null || !(await hasManifests(c))) return state;
  // The first publish may have created both since the document was looked for.
  const { state: created } = await readState(c);
  if (created === null) throw new ValidationError("repository_unavailable");
  return created;
}

/**
 * Creates the state document of a new repository; throws `repository_unavailable`, too. Returns
 * the epoch of the document, created or not.
 */
export async function ensureState(c: RepoContext): Promise<string> {
  const known = await readAvailableState(c);
  if (known !== null) return known.epoch;
  return mutateState<string>(c, async (state): Promise<Plan<string>> => {
    if (state !== null) return { keep: state.epoch };
    const write = emptyState(c.newId());
    return { write, result: write.epoch };
  });
}
