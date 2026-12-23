/**
 * Pruning a repository: deletes the versions of kind `untagged` that no manual tag points at and
 * that are older than a period, counted from when the last tag left them. Which ones is decided by the state document alone, and again by
 * the state that each delete replaces, so a version that is tagged meanwhile stays. Referrers are
 * never chosen: they go with the last version that contains their subject (referrers.ts).
 */

import { ValidationError } from "../errors";
import { parseTimestamp } from "../time";
import type { Budget } from "./gc";
import { deleteVersion } from "./modify";
import {
  checkNotPurging,
  entryOf,
  type LiveVersion,
  MAX_CANDIDATES,
  readState,
  type RepoContext,
  type RepositoryState,
} from "./state";

export const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Whether a version is untagged and both was published and lost its last manual tag, if it ever
 * had one, at `before` (in milliseconds) or earlier.
 */
function isOld({ kind, published, released }: LiveVersion, before: number): boolean {
  if (kind !== "untagged") return false;
  return [published, released ?? published].every((value) => {
    const time = parseTimestamp(value)?.getTime();
    return time !== undefined && time <= before;
  });
}

/** The versions to prune, by name. */
export function prunable(state: RepositoryState, before: number): string[] {
  const tagged = new Set(Object.values(state.tags).map(({ version }) => version));
  return Object.entries(state.versions)
    .filter(([version, live]) => !tagged.has(version) && isOld(live, before))
    .map(([version]) => version)
    .sort();
}

/** {@link prunable} for one version. */
function isPrunable(state: RepositoryState, version: string, before: number): boolean {
  const live = entryOf(state.versions, version);
  const isTagged = Object.values(state.tags).some((tag) => tag.version === version);
  return live !== undefined && !isTagged && isOld(live, before);
}

/** Whether garbage collection has to catch up before more versions may be pruned. */
function isFull(state: RepositoryState): boolean {
  return Object.keys(state.candidates).length >= MAX_CANDIDATES;
}

/** Why a delete was called off: the version is to stay, or there are too many candidates. */
class CalledOff extends Error {
  constructor(readonly reason: "kept" | "full") {
    super(`The version was not pruned: ${reason}.`);
  }
}

export interface PruneOptions {
  /** Versions published, or released by their last tag, after this time stay; in milliseconds. */
  readonly before: number;
  /** Goes on after the version of this name. */
  readonly after: string | null;
  /** Versions looked at in this step at most. */
  readonly limit: number;
  readonly budget: Budget;
}

export interface PruneStep {
  readonly deleted: readonly string[];
  /** Those of them whose manifest was missing or damaged ({@link deleteVersion}). */
  readonly damaged: readonly string[];
  /** Whether a collection has to follow, because referrers may have lost their last owner. */
  readonly cascade: boolean;
  /** Whether the step ended because the state document has too many candidates. */
  readonly full: boolean;
  /** Whether versions are left for another step, which goes on after `after`. */
  readonly more: boolean;
  readonly after: string | null;
}

/**
 * One step of a prune. At least one version is looked at however small the budget. An error after
 * the first delete only ends the step, so that the caller learns what was deleted; the next step
 * meets it again if it lasts.
 */
export async function pruneStep(c: RepoContext, options: PruneOptions): Promise<PruneStep> {
  const { before, limit, budget } = options;
  const { state } = await readState(c);
  if (state === null) throw new ValidationError("not_found");
  checkNotPurging(state);
  let { after } = options;
  const start = after;
  const due = prunable(state, before).filter((version) => start === null || version > start);
  const deleted: string[] = [];
  const damaged: string[] = [];
  let cascade = false;
  const stop = (more: boolean, full = false): PruneStep => ({
    deleted,
    damaged,
    cascade,
    full,
    more,
    after,
  });

  for (const [i, version] of due.entries()) {
    if (i > 0 && (i >= limit || budget.exhausted())) return stop(true);
    const check = (current: RepositoryState) => {
      if (isFull(current)) throw new CalledOff("full");
      if (!isPrunable(current, version, before)) throw new CalledOff("kept");
    };
    try {
      const result = await deleteVersion(c, { version, allows: () => true, check });
      deleted.push(version);
      if (result.damaged) damaged.push(version);
      cascade ||= result.cascade;
    } catch (e) {
      if (e instanceof CalledOff && e.reason === "full") return stop(true, true);
      const isGone = e instanceof ValidationError && e.code === "not_found";
      if (!(e instanceof CalledOff) && !isGone) {
        if (deleted.length === 0) throw e;
        return stop(true);
      }
    }
    after = version;
  }
  return stop(false);
}

/** What a prune would delete: a page of names, and whether there are more. */
export async function previewPrune(
  c: RepoContext,
  { before, after, limit }: Omit<PruneOptions, "budget">,
): Promise<Pick<PruneStep, "deleted" | "more" | "after">> {
  const { state } = await readState(c);
  if (state === null) throw new ValidationError("not_found");
  checkNotPurging(state);
  const due = prunable(state, before).filter((version) => after === null || version > after);
  const deleted = due.slice(0, limit);
  return { deleted, more: due.length > limit, after: deleted.at(-1) ?? after };
}
