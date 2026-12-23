/**
 * Changes to the published versions of a repository: yank, manual tags and the delete of a
 * version. Each is one conditional write of the state document. The caller's authorisation is a
 * predicate that is asked again on every fresh state, because the version behind a tag, or behind
 * a version name, may have changed since the request was checked.
 */

import { ValidationError } from "../errors";
import { contentsOf, deleteGeneration, readGeneration, type StoredGeneration } from "./entries";
import { nominatedReferrer, withoutVersions } from "./referrers";
import {
  AmbiguousWriteError,
  checkNotPurging,
  entryOf,
  type LiveVersion,
  type ManualTag,
  mutateState,
  type Plan,
  readState,
  type RepoContext,
  type RepositoryState,
  withEntry,
  withoutEntry,
  withTags,
} from "./state";

/** Whether the caller may do this to a version; asked on every fresh state. */
export type VersionPredicate = (version: string, live: LiveVersion) => boolean;

function forbidden(version: string): never {
  throw new ValidationError("forbidden", `This credential may not change ${version}.`);
}

/** The state and one of its live versions, which the caller may change. */
function requireVersion(
  state: RepositoryState | null,
  version: string,
  allows: VersionPredicate,
): { state: RepositoryState; live: LiveVersion } {
  checkNotPurging(state);
  const live = state === null ? undefined : entryOf(state.versions, version);
  if (state === null || live === undefined) throw new ValidationError("not_found");
  if (!allows(version, live)) forbidden(version);
  return { state, live };
}

/** Whether the caller may change the version a tag points at. */
function mayChange(
  state: RepositoryState,
  { version }: ManualTag,
  allows: VersionPredicate,
): boolean {
  const live = entryOf(state.versions, version);
  return live !== undefined && allows(version, live);
}

/**
 * {@link mutateState} for a change that can be recognised in the document. When the outcome of
 * the write is unknown, `applied` looks at the state once more; what it returns, unless `null`,
 * is the result. The write is not repeated: others may have seen it applied and changed the same
 * thing since.
 */
export async function change<T>(
  c: RepoContext,
  plan: (state: RepositoryState | null) => Promise<Plan<T>>,
  applied: (state: RepositoryState | null) => T | null,
): Promise<T> {
  try {
    return await mutateState(c, plan);
  } catch (e) {
    if (!(e instanceof AmbiguousWriteError)) throw e;
    let result: T | null;
    try {
      result = applied((await readState(c)).state);
    } catch {
      throw e;
    }
    if (result === null) throw e;
    return result;
  }
}

/** Yanks a version or takes the yank back; nothing is written when it is already so. */
export function setYanked(
  c: RepoContext,
  input: { version: string; yanked: boolean; allows: VersionPredicate },
): Promise<LiveVersion> {
  const { version, yanked, allows } = input;
  return change<LiveVersion>(
    c,
    async (current) => {
      const { state, live } = requireVersion(current, version, allows);
      if ((live.yanked === true) === yanked) return { keep: live };
      const next: Omit<LiveVersion, "yanked"> & { yanked?: true } = { ...live, yanked: true };
      if (!yanked) delete next.yanked;
      return {
        write: { ...state, versions: withEntry(state.versions, version, next) },
        result: next,
      };
    },
    (state) => {
      const live = state === null ? undefined : entryOf(state.versions, version);
      return live !== undefined && (live.yanked === true) === yanked ? live : null;
    },
  );
}

/**
 * Points a manual tag at a live version whose root digest is `digest`. `allows` must hold for
 * the version and for the one the tag points at now. Whether the name can be a manual tag at all
 * is the adapter's rule and not checked here.
 */
export function setTag(
  c: RepoContext,
  input: { tag: string; version: string; digest: string; allows: VersionPredicate },
): Promise<ManualTag> {
  const { tag, version, digest, allows } = input;
  const target: ManualTag = { version, digest };
  const isTarget = (t: ManualTag | undefined) => t?.version === version && t.digest === digest;
  return change<ManualTag>(
    c,
    async (current) => {
      const { state, live } = requireVersion(current, version, allows);
      const holder = entryOf(state.tags, tag);
      if (holder !== undefined && !mayChange(state, holder, allows)) {
        // Not which version that is: the caller may not know of it.
        throw new ValidationError("forbidden", `This credential may not move the tag ${tag}.`);
      }
      if (entryOf(state.versions, tag) !== undefined) {
        throw new ValidationError("tag_conflict", `${tag} is a version of this repository.`);
      }
      if (live.kind === "referrer") {
        throw new ValidationError("invalid_request", `${version} is a referrer and has no tags.`);
      }
      if (live.digest !== digest) {
        throw new ValidationError("tag_conflict", `${version} has another digest.`);
      }
      if (isTarget(holder)) return { keep: target };
      return { write: withTags(state, withEntry(state.tags, tag, target), c.now), result: target };
    },
    (state) => (state !== null && isTarget(entryOf(state.tags, tag)) ? target : null),
  );
}

/**
 * Removes a manual tag; `allows` must hold for the version it points at. One for which it does not
 * is refused like one that does not exist, so that nothing is told about either.
 */
export async function removeTag(
  c: RepoContext,
  input: { tag: string; allows: VersionPredicate },
): Promise<void> {
  const { tag, allows } = input;
  await change<true>(
    c,
    async (state) => {
      checkNotPurging(state);
      const holder = state === null ? undefined : entryOf(state.tags, tag);
      if (state === null || holder === undefined || !mayChange(state, holder, allows)) {
        throw new ValidationError(
          "not_found",
          `The repository has no manual tag ${tag} that this credential may remove.`,
        );
      }
      return { write: withTags(state, withoutEntry(state.tags, tag), c.now), result: true };
    },
    (state) => (state === null || entryOf(state.tags, tag) === undefined ? true : null),
  );
}

export interface DeletedVersion {
  /** The version as it was. */
  readonly live: LiveVersion;
  /**
   * Its manifest was missing or not valid. The version is deleted all the same, but its blobs
   * were not recorded as candidates and its index entries stay: only a full scan finds them.
   */
  readonly damaged: boolean;
  /**
   * Whether referrers may have lost their last owner. The next collection deletes those that
   * have; until then nobody can read them.
   */
  readonly cascade: boolean;
}

/** Whether there are nominated referrers for a collection to decide on. */
function cascades(state: RepositoryState): boolean {
  return Object.keys(state.candidates).some((ref) => nominatedReferrer(state, ref) !== null);
}

/**
 * Deletes a version with the tags that point at it. Its blobs become candidates for garbage
 * collection, and its manifest is condemned, in the write that removes it; the manifest and the
 * index entries are then deleted right away if possible, else by the next collection.
 *
 * `check` is for a caller that has chosen the version by the state: it runs on every fresh one,
 * and what it throws stops the delete.
 */
export async function deleteVersion(
  c: RepoContext,
  input: {
    version: string;
    allows: VersionPredicate;
    check?: (state: RepositoryState) => void;
  },
): Promise<DeletedVersion> {
  const { version, allows, check } = input;
  /** The version the last plan would delete; `generation` is `null` when it is damaged. */
  const last: { target?: { live: LiveVersion; generation: StoredGeneration | null } } = {};
  const plan = async (current: RepositoryState | null): Promise<Plan<DeletedVersion>> => {
    const { state, live } = requireVersion(current, version, allows);
    check?.(state);
    let generation = last.target?.live.gen === live.gen ? last.target.generation : undefined;
    if (generation === undefined) {
      const read = await readGeneration(c, version, live.gen);
      generation = typeof read === "string" ? null : read;
    }
    last.target = { live, generation };
    const contents = generation === null ? null : contentsOf(generation);
    const write = withoutVersions(state, [{ version, live, contents }]);
    return { write, result: { live, damaged: generation === null, cascade: cascades(write) } };
  };
  const deleted = await change<DeletedVersion>(c, plan, (state) => {
    const { target } = last;
    const live = state === null ? undefined : entryOf(state.versions, version);
    if (target === undefined || live?.gen === target.live.gen) return null;
    const damaged = target.generation === null;
    return { live: target.live, damaged, cascade: state !== null && cascades(state) };
  });

  const generation = last.target?.generation ?? null;
  if (generation !== null) {
    try {
      await deleteGeneration(c, generation);
    } catch {
      // It is condemned, so garbage collection deletes it.
    }
  }
  return deleted;
}
