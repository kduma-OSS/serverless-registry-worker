/**
 * The full scan of a repository: finds what garbage collection does not know of, because no
 * version, upload or delete left a record of it. It lists all objects and compares them with the
 * index, and it only nominates them as candidates. Collection still decides from the manifests,
 * so an index that is incomplete, or a publish that is under way, does no harm.
 *
 * An index entry can be left behind without the manifest that names it. It is deleted directly:
 * a commit writes its manifest first and nothing but the end of a generation removes one, so an
 * entry without a manifest whose generation is not live belongs to one that never will be.
 */

import { ValidationError } from "../errors";
import { packagePrefix } from "../storage";
import { chunks, DELETE_LIMIT, mapLimit, readGeneration } from "./entries";
import { type Budget, collect, isPastGrace, isStillLive, SCAN_PAGE, versionsAfter } from "./gc";
import {
  blobPrefix,
  generationKey,
  generationRef,
  objectRefOfKey,
  type ObjectRef,
  parseEntryKey,
  parseObjectRef,
  repositoryIndexPrefix,
} from "./keys";
import {
  checkNotPurging,
  entryOf,
  MAX_CANDIDATES,
  mutateState,
  nextRevision,
  type Plan,
  readState,
  type RepoContext,
  type RepositoryState,
  withEntries,
} from "./state";

/** In this order. */
export const SCAN_PHASES = ["manifests", "generations", "blobs", "referrers", "collect"] as const;
export type ScanPhase = (typeof SCAN_PHASES)[number];

/** Where the next step goes on: after a version, a key or a digest, as the phase has it. */
export interface ScanCursor {
  readonly phase: ScanPhase;
  readonly after: string | null;
}

export interface ScanStep {
  /** Manifests, blobs and index entries looked at. */
  readonly scanned: number;
  /** Objects recorded as candidates; with `dryRun`, those that would be. */
  readonly candidates: number;
  /**
   * Objects deleted; with `dryRun`, those that a run would delete now, except nominated referrers
   * without an owner, which only collection can tell.
   */
  readonly deleted: number;
  /** `null` after the last step. */
  readonly next: ScanCursor | null;
}

/** Unreferenced objects after which a step ends, so that they are recorded. */
const FOUND_LIMIT = 1000;

const HEX_RE = /^[0-9a-f]{64}$/;

interface Found {
  scanned: number;
  unreferenced: ObjectRef[];
  /** Entries that are not of a live generation. */
  dead: { key: string; version: string; gen: string }[];
}

/** One step of the scan; some progress is made however small the budget. */
export async function scanStep(
  c: RepoContext,
  cursor: ScanCursor | null,
  options: { readonly dryRun: boolean; readonly budget: Budget },
): Promise<ScanStep> {
  const { dryRun, budget } = options;
  const { state } = await readState(c);
  if (state === null) throw new ValidationError("not_found");
  checkNotPurging(state);
  const found: Found = { scanned: 0, unreferenced: [], dead: [] };
  const limited: Budget = {
    exhausted: () => budget.exhausted() || found.unreferenced.length >= FOUND_LIMIT,
  };
  const result = { candidates: 0, deleted: 0 };

  let next: ScanCursor | null = cursor ?? { phase: "manifests", after: null };
  while (next !== null && next.phase !== "collect") {
    const { phase, after }: ScanCursor = next;
    const stopped: string | null = await LISTINGS[phase](c, state, after, limited, found);
    next =
      stopped === null
        ? { phase: SCAN_PHASES[SCAN_PHASES.indexOf(phase) + 1] ?? "collect", after: null }
        : { phase, after: stopped };
    if (limited.exhausted()) break;
  }

  const entries = await orphans(c, found);
  result.deleted += entries.length;
  if (dryRun) {
    const condemned = new Set(state.condemned);
    result.candidates = nominees(state, found.unreferenced).length;
    result.deleted += found.unreferenced.filter(
      (ref) => !condemned.has(ref) && isPastGrace(c, ref),
    ).length;
    if (next?.phase === "collect") {
      // Collection counts all that is condemned, also what a delete has removed already.
      result.deleted += state.condemned.length;
      next = null;
    }
    return { scanned: found.scanned, ...result, next };
  }
  for (const keys of chunks(entries, DELETE_LIMIT)) await c.bucket.delete(keys);
  result.candidates = await nominate(c, found.unreferenced);
  if (next?.phase === "collect" && (cursor?.phase === "collect" || !budget.exhausted())) {
    const { outcome, deleted, unreadable: damaged } = await collect(c, budget);
    result.deleted += deleted;
    if (outcome === "unreadable") unreadable(damaged);
    if (outcome !== "more") next = null;
  }
  return { scanned: found.scanned, ...result, next };
}

/** Collection stops at a manifest that cannot be read; only deleting the version helps. */
export function unreadable(version?: string): never {
  const which = version === undefined ? "a version" : version;
  throw new ValidationError(
    "internal_error",
    `The manifest of ${which} is missing or damaged, so nothing can be collected; ` +
      "delete that version first.",
  );
}

/** Looks at objects from `after` on; returns where it stopped, `null` at the end. */
type Listing = (
  c: RepoContext,
  state: RepositoryState,
  after: string | null,
  budget: Budget,
  found: Found,
) => Promise<string | null>;

const LISTINGS: Record<Exclude<ScanPhase, "collect">, Listing> = {
  /** Collection could not decide anything without all of the manifests, so they come first. */
  async manifests(c, state, after, budget, found) {
    let last: string | null = null;
    for (const versions of chunks(versionsAfter(state, after), SCAN_PAGE)) {
      if (last !== null && budget.exhausted()) return last;
      await mapLimit(c.concurrency, versions, async (version) => {
        const gen = entryOf(state.versions, version)?.gen ?? "";
        const generation = await readGeneration(c, version, gen);
        if (typeof generation === "string" && (await isStillLive(c, version, gen))) {
          unreadable(version);
        }
      });
      found.scanned += versions.length;
      last = versions.at(-1) ?? null;
    }
    return null;
  },

  async generations(c, state, after, budget, found) {
    let last: string | null = null;
    for await (const { key } of list(c, packagePrefix(c.adapter.eco, c.name), after)) {
      if (last !== null && budget.exhausted()) return last;
      last = key;
      const ref = objectRefOfKey(c.adapter.eco, c.name, key);
      const parsed = ref === null ? null : parseObjectRef(ref);
      if (ref === null || parsed?.kind !== "generation") continue;
      // The live ones were counted when they were read.
      if (entryOf(state.versions, parsed.version)?.gen === parsed.gen) continue;
      found.scanned += 1;
      found.unreferenced.push(ref);
    }
    return null;
  },

  /** Both listings are ordered by digest, so they are read side by side. */
  async blobs(c, state, after, budget, found) {
    const { eco } = c.adapter;
    const blobs = await byDigest(c, `${blobPrefix(eco, c.name)}sha256/`, after);
    const entries = await byDigest(c, `${repositoryIndexPrefix(eco, c.name)}digests/`, after);
    let last: string | null = null;
    for (;;) {
      const heads = [blobs.hex(), entries.hex()].filter((hex) => hex !== null).sort();
      const [hex] = heads;
      if (hex === undefined) return null;
      if (last !== null && budget.exhausted()) return last;
      last = hex;
      const referenced = new Set<ObjectRef>();
      for (; entries.hex() === hex; await entries.advance()) {
        found.scanned += 1;
        const { key, customMetadata } = entries.object();
        const via = parseEntryKey(key);
        if (via === null) continue;
        if (entryOf(state.versions, via.version)?.gen === via.gen) {
          referenced.add(customMetadata?.object ?? "");
        } else {
          found.dead.push({ key, ...via });
        }
      }
      for (; blobs.hex() === hex; await blobs.advance()) {
        found.scanned += 1;
        const ref = objectRefOfKey(eco, c.name, blobs.object().key);
        if (ref !== null && !referenced.has(ref)) found.unreferenced.push(ref);
      }
    }
  },

  /** These entries name no objects, so only dead ones matter. */
  async referrers(c, state, after, budget, found) {
    let last: string | null = null;
    const prefix = `${repositoryIndexPrefix(c.adapter.eco, c.name)}referrers/`;
    for await (const { key } of list(c, prefix, after)) {
      if (last !== null && budget.exhausted()) return last;
      last = key;
      found.scanned += 1;
      const via = parseEntryKey(key);
      if (via === null || entryOf(state.versions, via.version)?.gen === via.gen) continue;
      found.dead.push({ key, ...via });
    }
    return null;
  },
};

async function* list(
  c: RepoContext,
  prefix: string,
  startAfter: string | null,
): AsyncGenerator<R2Object> {
  let cursor: string | undefined;
  do {
    const page: R2Objects = await c.bucket.list({
      prefix,
      include: ["customMetadata"],
      ...(cursor === undefined ? {} : { cursor }),
      ...(cursor === undefined && startAfter !== null ? { startAfter } : {}),
    });
    yield* page.objects;
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor !== undefined);
}

/** Walks the objects `<prefix><hex>/…` that follow those of the digest `after`. */
async function byDigest(c: RepoContext, prefix: string, after: string | null) {
  // `0` is the character after `/`.
  const objects = list(c, prefix, after === null ? null : `${prefix}${after}0`);
  let current: { hex: string; object: R2Object } | null = null;
  const advance = async (): Promise<void> => {
    for (;;) {
      const { value, done } = await objects.next();
      if (done === true) return void (current = null);
      const [hex = ""] = value.key.slice(prefix.length).split("/");
      if (HEX_RE.test(hex)) return void (current = { hex, object: value });
    }
  };
  await advance();
  return {
    advance,
    hex: () => current?.hex ?? null,
    object: () => {
      if (current === null) throw new Error("There is no object left.");
      return current.object;
    },
  };
}

/** The keys of the dead entries whose manifest is gone; those of others go with it. */
async function orphans(c: RepoContext, { dead }: Found): Promise<string[]> {
  if (dead.length === 0) return [];
  const { eco } = c.adapter;
  const generations = new Map(dead.map(({ version, gen }) => [generationRef(version, gen), gen]));
  const gone = new Set<ObjectRef>();
  await mapLimit(c.concurrency, [...generations.keys()], async (ref) => {
    const parsed = parseObjectRef(ref);
    if (parsed?.kind !== "generation") return;
    const key = generationKey(eco, c.name, parsed.version, parsed.gen);
    if ((await c.bucket.head(key)) === null) gone.add(ref);
  });
  // It may have been committed since, and then have lost its manifest.
  const { state } = await readState(c);
  if (state === null || state.purge !== undefined) return [];
  return dead
    .filter(({ version, gen }) => entryOf(state.versions, version)?.gen !== gen)
    .filter(({ version, gen }) => gone.has(generationRef(version, gen)))
    .map(({ key }) => key);
}

/** The objects that can become candidates: not known yet, and not a live manifest. */
function nominees(state: RepositoryState, refs: readonly ObjectRef[]): ObjectRef[] {
  const condemned = new Set(state.condemned);
  // What does not fit is found by the next scan.
  const room = Math.max(0, MAX_CANDIDATES - Object.keys(state.candidates).length);
  return refs
    .filter((ref) => {
      const parsed = parseObjectRef(ref);
      const isLive =
        parsed?.kind === "generation" &&
        entryOf(state.versions, parsed.version)?.gen === parsed.gen;
      return !isLive && !condemned.has(ref) && entryOf(state.candidates, ref) === undefined;
    })
    .slice(0, room);
}

function nominate(c: RepoContext, refs: readonly ObjectRef[]): Promise<number> {
  if (refs.length === 0) return Promise.resolve(0);
  return mutateState<number>(c, async (state): Promise<Plan<number>> => {
    if (state === null || state.purge !== undefined) return { keep: 0 };
    const added = nominees(state, refs);
    if (added.length === 0) return { keep: 0 };
    const candidates = withEntries(state.candidates, added, nextRevision(state));
    return { write: { ...state, candidates }, result: added.length };
  });
}
