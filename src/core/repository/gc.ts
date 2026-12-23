/**
 * Garbage collection of a repository: deletes the objects no live version refers to. The state
 * document nominates the objects (`candidates`), the manifests of the live versions decide, and
 * a state write (`condemned`) comes before every delete, so that a commit which wants the same
 * object either takes it back first or sees that it is lost.
 *
 * A scan of the manifests may take many invocations while versions come and go. It starts at a
 * revision of the state, and its verdict counts only for candidates that were last added at or
 * before that revision: a version committed later has removed its objects from the candidates,
 * and the delete of a version adds them again with a later revision.
 *
 * The same scan and the same rule decide on the referrers that a delete has nominated
 * (referrers.ts): those without an owner are deleted as versions. No grace period applies to them.
 */

import {
  chunks,
  type Contents,
  contentsOf,
  DELETE_LIMIT,
  deleteEntries,
  mapLimit,
  readGeneration,
} from "./entries";
import {
  gcScratchKey,
  generationRef,
  objectRefKey,
  objectTime,
  type ObjectRef,
  parseObjectRef,
} from "./keys";
import {
  type Doomed,
  nominatedReferrer,
  openSubjects,
  type OwnerScan,
  withoutOwner,
  withoutVersions,
  withOwners,
} from "./referrers";
import {
  entryOf,
  type LiveVersion,
  mutateState,
  nextRevision,
  readState,
  type RepoContext,
  type RepositoryState,
  withoutEntry,
} from "./state";

/** Age, counted from the start of its upload, before which no object is condemned. */
export const GRACE_MS = 24 * 60 * 60 * 1000;

/** Manifests read between two looks at the budget; the progress is stored as often. */
export const SCAN_PAGE = 50;

/** Condemned generations deleted between two looks at the budget. */
const SWEEP_PAGE = 20;

/**
 * Referrers without an owner deleted with one state write. Each costs a read of its manifest, and
 * the deletes of many versions can leave thousands of them.
 */
export const ORPHAN_PAGE = 100;

/** Limits a run. Asked between two pieces of work, of which at least one is always done. */
export interface Budget {
  exhausted(): boolean;
}

export interface CollectResult {
  /**
   * `done`: nothing is left to do at this time. `more`: another call continues, because the
   * budget was used up or because objects became candidates after the scan had started.
   * `unreadable`: the manifest of a live version is missing or damaged; nothing was condemned,
   * and nothing will be until the version is repaired or deleted. `purge`: the repository is
   * being deleted.
   */
  readonly outcome: "done" | "more" | "unreadable" | "purge";
  /** Objects deleted, manifests of dead generations included. */
  readonly deleted: number;
  /** Objects newly condemned. */
  readonly condemned: number;
  /** With the outcome `unreadable`: the version whose manifest it is. */
  readonly unreadable?: string;
}

/** Progress of a scan, `<eco>/gc/<repo>.json`. Every stored one is valid, however old. */
interface Scan extends OwnerScan {
  readonly epoch: string;
  /** Revision of the state the scan started from. */
  readonly start: number;
  /** The last version looked at, in the order of {@link versionsAfter}. */
  readonly after: string | null;
  /** The candidates at the start that no manifest read so far refers to. */
  readonly unreferenced: readonly ObjectRef[];
}

function isScan(value: unknown): value is Scan {
  if (typeof value !== "object" || value === null) return false;
  const { epoch, start, after, unreferenced, unowned, links } = value as Partial<
    Record<keyof Scan, unknown>
  >;
  return (
    typeof epoch === "string" &&
    Number.isSafeInteger(start) &&
    (after === null || typeof after === "string") &&
    Array.isArray(unreferenced) &&
    unreferenced.every((ref) => typeof ref === "string") &&
    Array.isArray(unowned) &&
    Array.isArray(links)
  );
}

/** The live versions behind a name, in an order that never changes. */
export function versionsAfter(state: RepositoryState, after: string | null): string[] {
  return Object.keys(state.versions)
    .filter((version) => after === null || version > after)
    .sort();
}

/** Whether an object is old enough to be condemned. */
export function isPastGrace(c: RepoContext, ref: ObjectRef): boolean {
  return objectTime(ref) + GRACE_MS <= c.now.getTime();
}

/**
 * Deletes what is condemned, then takes it off the list and moves `swept`. The deletes can be
 * repeated: a condemned key is never used again.
 */
async function sweep(c: RepoContext, budget: Budget): Promise<{ deleted: number; all: boolean }> {
  const { state } = await readState(c);
  if (state === null || state.purge !== undefined) return { deleted: 0, all: true };
  const isBlob = (ref: ObjectRef) => parseObjectRef(ref)?.kind === "blob";
  const pages = [
    ...chunks(state.condemned.filter(isBlob), DELETE_LIMIT),
    ...chunks(
      state.condemned.filter((ref) => !isBlob(ref)),
      SWEEP_PAGE,
    ),
  ];
  const deleted = new Set<ObjectRef>();
  for (const page of pages) {
    if (deleted.size > 0 && budget.exhausted()) break;
    await mapLimit(c.concurrency, page, async (ref) => {
      const parsed = parseObjectRef(ref);
      if (parsed?.kind !== "generation") return;
      // Without a readable manifest there is no telling which entries it had.
      const generation = await readGeneration(c, parsed.version, parsed.gen);
      if (typeof generation !== "string") await deleteEntries(c, generation);
    });
    await c.bucket.delete(page.map((ref) => objectRefKey(c.adapter.eco, c.name, ref)));
    for (const ref of page) deleted.add(ref);
  }
  if (deleted.size > 0) {
    await mutateState<null>(c, async (current) => {
      if (current === null || current.purge !== undefined) return { keep: null };
      const condemned = current.condemned.filter((ref) => !deleted.has(ref));
      if (condemned.length === current.condemned.length) return { keep: null };
      return { write: { ...current, condemned, swept: nextRevision(current) }, result: null };
    });
  }
  return { deleted: deleted.size, all: deleted.size === state.condemned.length };
}

async function loadScan(c: RepoContext, state: RepositoryState): Promise<Scan | null> {
  const object = await c.bucket.get(gcScratchKey(c.adapter.eco, c.name));
  if (object === null) return null;
  const text = await object.text();
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  // Another epoch, or a revision that is still to come, belongs to another history.
  return isScan(value) && value.epoch === state.epoch && value.start <= state.revision
    ? value
    : null;
}

async function saveScan(c: RepoContext, scan: Scan): Promise<void> {
  await c.bucket.put(gcScratchKey(c.adapter.eco, c.name), JSON.stringify(scan), {
    httpMetadata: { contentType: "application/json" },
  });
}

/** Whether a version is still live with the generation whose manifest could not be read. */
export async function isStillLive(c: RepoContext, version: string, gen: string): Promise<boolean> {
  const { state } = await readState(c);
  return state !== null && entryOf(state.versions, version)?.gen === gen;
}

/** Whether a scan has anything to decide about a candidate at this time. */
function isDue(c: RepoContext, state: RepositoryState, ref: ObjectRef): boolean {
  return isPastGrace(c, ref) || nominatedReferrer(state, ref) !== null;
}

interface Verdict {
  condemned: number;
  /** Whether candidates that are due remain for another scan. */
  undecided: boolean;
  /** Whether there are more referrers to delete by the verdict of this scan. */
  left: boolean;
}

/**
 * The end of a scan: condemns what it found unreferenced, forgets what is referenced, and deletes
 * the nominated referrers that have no owner, {@link ORPHAN_PAGE} at most.
 */
function condemn(c: RepoContext, scan: Scan): Promise<Verdict> {
  const unreferenced = new Set(scan.unreferenced);
  /** Of the referrers to delete, by generation; they never change. */
  const known = new Map<string, Contents>();
  const doom = async (version: string, live: LiveVersion): Promise<Doomed | null> => {
    let contents = known.get(live.gen);
    if (contents === undefined) {
      const read = await readGeneration(c, version, live.gen);
      // Damaged since the scan has read it: the next one stops there.
      if (typeof read === "string") return null;
      known.set(live.gen, (contents = contentsOf(read)));
    }
    return { version, live, contents };
  };
  return mutateState<Verdict>(c, async (state) => {
    if (state === null || state.purge !== undefined || state.epoch !== scan.epoch) {
      return { keep: { condemned: 0, undecided: false, left: false } };
    }
    const undecided = Object.entries(state.candidates).some(
      ([ref, since]) => since > scan.start && isDue(c, state, ref),
    );
    const already = new Set(state.condemned);
    const decided = Object.entries(state.candidates).filter(([, since]) => since <= scan.start);
    const nominated = decided.flatMap(([ref]) => nominatedReferrer(state, ref) ?? []);
    const lost = withoutOwner(state, scan, nominated);
    const page = lost.slice(0, ORPHAN_PAGE);
    const doomed = (
      await mapLimit(c.concurrency, page, ({ version, live }) => doom(version, live))
    ).filter((next) => next !== null);
    // A damaged one stays, and only a new scan reports it.
    const left = lost.length > page.length && doomed.length === page.length;
    const orphans = new Set(lost.map(({ version, live }) => generationRef(version, live.gen)));
    const referenced = decided
      .map(([ref]) => ref)
      .filter((ref) => !unreferenced.has(ref) && !orphans.has(ref));
    const condemned = decided
      .map(([ref]) => ref)
      .filter(
        (ref) =>
          unreferenced.has(ref) &&
          isPastGrace(c, ref) &&
          !already.has(ref) &&
          nominatedReferrer(state, ref) === null,
      );
    if (referenced.length + condemned.length + doomed.length === 0) {
      return { keep: { condemned: 0, undecided: undecided || lost.length > 0, left } };
    }
    const next: RepositoryState = {
      ...state,
      candidates: withoutEntry(state.candidates, ...referenced, ...condemned),
      condemned: [...state.condemned, ...condemned],
    };
    return {
      write: doomed.length === 0 ? next : withoutVersions(next, doomed),
      result: {
        condemned: condemned.length + doomed.length,
        // The blobs of deleted referrers have become candidates only now.
        undecided: undecided || lost.length > 0,
        left,
      },
    };
  });
}

/** Scans the manifests of the live versions, from where the last run stopped. */
async function scan(
  c: RepoContext,
  budget: Budget,
  page: number,
): Promise<Omit<CollectResult, "deleted">> {
  const { state } = await readState(c);
  if (state === null) return { outcome: "done", condemned: 0 };
  if (state.purge !== undefined) return { outcome: "purge", condemned: 0 };
  const candidates = Object.keys(state.candidates);
  if (!candidates.some((ref) => isDue(c, state, ref))) return { outcome: "done", condemned: 0 };

  const loaded = await loadScan(c, state);
  let current: Scan = loaded ?? {
    epoch: state.epoch,
    start: state.revision,
    after: null,
    // Young ones too: at the end, a candidate that is not in this list counts as referenced.
    unreferenced: candidates,
    unowned: openSubjects(state),
    links: [],
  };
  const pages = chunks(versionsAfter(state, current.after), page);
  for (const [i, versions] of pages.entries()) {
    if (i > 0 && budget.exhausted()) return { outcome: "more", condemned: 0 };
    const found = await mapLimit(c.concurrency, versions, async (version) => {
      const { gen } = entryOf(state.versions, version) ?? { gen: "" };
      const generation = await readGeneration(c, version, gen);
      // Only what is needed: the manifests of a page together can take more than there is memory.
      if (typeof generation !== "string") {
        return { version, gen, kind: generation.kind, ...contentsOf(generation) };
      }
      // Deleted since: that made its objects candidates again, with a later revision.
      return (await isStillLive(c, version, gen)) ? "unreadable" : "deleted";
    });
    const unreadable = versions[found.indexOf("unreadable")];
    if (unreadable !== undefined) return { outcome: "unreadable", condemned: 0, unreadable };
    const read = found.filter((version) => typeof version !== "string");
    const referenced = new Set(
      read.flatMap(({ version, gen, objects }) => [...objects, generationRef(version, gen)]),
    );
    current = {
      ...current,
      ...withOwners(current, read),
      after: versions.at(-1) ?? null,
      unreferenced: current.unreferenced.filter((ref) => !referenced.has(ref)),
    };
    if (i < pages.length - 1) await saveScan(c, current);
  }
  const { condemned, undecided, left } = await condemn(c, current);
  if (left) {
    // The next call goes on with them; what was committed since has taken its own off the list.
    await saveScan(c, current);
  } else if (loaded !== null || pages.length > 1) {
    await c.bucket.delete(gcScratchKey(c.adapter.eco, c.name));
  }
  return { outcome: undecided ? "more" : "done", condemned };
}

/**
 * One run of garbage collection: deletes what is condemned, scans for unreferenced candidates,
 * condemns them and deletes them. Everything it has done is stored, so after a `more` result,
 * a crash or an error the next call continues. Runs may overlap.
 */
export async function collect(
  c: RepoContext,
  budget: Budget,
  page = SCAN_PAGE,
): Promise<CollectResult> {
  const before = await sweep(c, budget);
  if (!before.all || (before.deleted > 0 && budget.exhausted())) {
    return { outcome: "more", deleted: before.deleted, condemned: 0 };
  }
  const scanned = await scan(c, budget, page);
  const { outcome, condemned } = scanned;
  if (condemned === 0) return { ...scanned, deleted: before.deleted };
  const after = await sweep(c, budget);
  return {
    outcome: after.all ? outcome : "more",
    deleted: before.deleted + after.deleted,
    condemned,
  };
}
