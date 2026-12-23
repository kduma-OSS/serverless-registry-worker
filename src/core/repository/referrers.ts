/**
 * Referrers: versions attached to a manifest, their subject, such as a signature. A referrer lives
 * and is accessed through the owners of its subject, the live versions that contain that manifest
 * as their root or as one of their other manifests. An owner can be a referrer itself (a signed
 * SBOM); what counts in the end is a version that is none, so that referrers which only hold each
 * other have no owner.
 *
 * Owners are looked up in the index, whose entries are written before a version goes live and
 * removed after it is deleted: an owner that is found is one. That none is found proves nothing,
 * since an index can be incomplete. So a delete only nominates the referrers that may have lost
 * their last owner: it adds their manifests to `candidates`, in the write that deletes. The commit
 * of a version that contains a subject takes its referrers off again, and garbage collection
 * decides from the manifests, by the rule for every candidate (gc.ts).
 */

import { ValidationError } from "../errors";
import { type Contents, holdersOf } from "./entries";
import { generationRef, type ObjectRef, parseObjectRef } from "./keys";
import {
  entryOf,
  type LiveVersion,
  nextRevision,
  type RepoContext,
  type RepositoryState,
  withEntries,
  withoutEntry,
} from "./state";

type Versions = RepositoryState["versions"];

/** The live versions by the digest of their root, and the referrers by their subject. */
interface Relations {
  readonly byRoot: ReadonlyMap<string, readonly string[]>;
  readonly bySubject: ReadonlyMap<string, readonly string[]>;
}

/** State documents are immutable and shared by requests, so this is computed once for each. */
const relations = new WeakMap<Versions, Relations>();

function relationsOf(versions: Versions): Relations {
  let known = relations.get(versions);
  if (known === undefined) {
    const byRoot = new Map<string, string[]>();
    const bySubject = new Map<string, string[]>();
    const add = (to: Map<string, string[]>, digest: string, version: string) => {
      const list = to.get(digest);
      if (list === undefined) to.set(digest, [version]);
      else list.push(version);
    };
    for (const [version, { kind, digest, subject }] of Object.entries(versions)) {
      add(byRoot, digest, version);
      if (kind === "referrer" && subject !== undefined) add(bySubject, subject, version);
    }
    relations.set(versions, (known = { byRoot, bySubject }));
  }
  return known;
}

/** The live referrers of a manifest, whether or not it has an owner. */
export function referrersOf(state: RepositoryState, subject: string): readonly string[] {
  return relationsOf(state.versions).bySubject.get(subject) ?? [];
}

// ---------------------------------------------------------------------------------------------
// Owners
// ---------------------------------------------------------------------------------------------

/** Which owners count. */
export interface OwnerRule {
  /** Whether a version that is no referrer does. */
  accepts(version: string, live: LiveVersion): boolean;
  /** Whether a referrer hands on what holds for its own owners; by default it does. */
  passes?(live: LiveVersion): boolean;
}

/** Follows owners upwards; `digests` grows by the subjects of the referrers among them. */
function follower(state: RepositoryState, subject: string, rule: OwnerRule) {
  const digests = new Set([subject]);
  const isOwner = (version: string): boolean => {
    const live = entryOf(state.versions, version);
    if (live === undefined) return false;
    if (live.kind !== "referrer") return rule.accepts(version, live);
    if (live.subject !== undefined && rule.passes?.(live) !== false) digests.add(live.subject);
    return false;
  };
  /** By root digests alone, which the state knows. A set also visits what is added meanwhile. */
  const inState = (): boolean => {
    const { byRoot } = relationsOf(state.versions);
    for (const digest of digests) if (byRoot.get(digest)?.some(isOwner) === true) return true;
    return false;
  };
  return { digests, isOwner, inState };
}

/** {@link hasOwner} as far as the state document can tell: `false` means unknown. */
export function hasKnownOwner(state: RepositoryState, subject: string, rule: OwnerRule): boolean {
  return follower(state, subject, rule).inState();
}

/** Whether a manifest has an owner that counts. */
export async function hasOwner(
  c: RepoContext,
  state: RepositoryState,
  subject: string,
  rule: OwnerRule,
): Promise<boolean> {
  const { digests, isOwner, inState } = follower(state, subject, rule);
  if (inState()) return true;
  for (const digest of digests) {
    for await (const { role, via } of holdersOf(c, state, digest.slice("sha256:".length))) {
      if (role === "manifest" && isOwner(via.version)) return true;
    }
  }
  return false;
}

/** The one refusal for a subject without an owner that the caller may publish, whatever the reason. */
export function refuseSubject(subject: string): never {
  throw new ValidationError(
    "forbidden",
    `This credential may not publish a version that contains the subject ${subject}.`,
  );
}

/**
 * The refusals for a new referrer of `subject`: `forbidden` when no owner is in the caller's
 * publish scope, which does not tell whether there is one, and `referrer_limit`. The state decides
 * both, so a commit that asks this for the state it replaces cannot exceed the limit.
 */
export async function checkReferable(
  c: RepoContext,
  state: RepositoryState | null,
  subject: string,
  inScope: (version: string) => boolean,
): Promise<void> {
  if (state === null || !(await hasOwner(c, state, subject, { accepts: inScope }))) {
    refuseSubject(subject);
  }
  const limit = c.adapter.repository?.limits.referrers ?? 0;
  if (referrersOf(state, subject).length >= limit) {
    throw new ValidationError(
      "referrer_limit",
      `The subject ${subject} has ${limit} referrers already, which is the limit.`,
    );
  }
}

// ---------------------------------------------------------------------------------------------
// The cascade
// ---------------------------------------------------------------------------------------------

/** A live referrer whose manifest is a candidate. */
export interface Nominated {
  readonly version: string;
  readonly live: LiveVersion;
  readonly subject: string;
}

/** The live referrer whose manifest a candidate is; `null` for any other object. */
export function nominatedReferrer(state: RepositoryState, ref: ObjectRef): Nominated | null {
  const parsed = parseObjectRef(ref);
  if (parsed?.kind !== "generation") return null;
  const { version, gen } = parsed;
  const live = entryOf(state.versions, version);
  if (live?.gen !== gen || live.kind !== "referrer" || live.subject === undefined) return null;
  return { version, live, subject: live.subject };
}

/** The manifests of all referrers of the given digests. */
export function referrerRefs(state: RepositoryState, digests: readonly string[]): ObjectRef[] {
  return digests.flatMap((digest) =>
    referrersOf(state, digest).map((version) =>
      generationRef(version, entryOf(state.versions, version)?.gen ?? ""),
    ),
  );
}

/** The manifests of every referrer, for when it is unknown what has been lost. */
export function allReferrerRefs(versions: Versions): ObjectRef[] {
  return Object.entries(versions)
    .filter(([, { kind }]) => kind === "referrer")
    .map(([version, { gen }]) => generationRef(version, gen));
}

/**
 * The referrers that may have no owner any more once versions with these manifests are gone, and
 * the referrers of those in turn. They are nominated together because they may hold each other.
 */
function bereft(versions: Versions, digests: Iterable<string>): ObjectRef[] {
  const { byRoot, bySubject } = relationsOf(versions);
  const refs: ObjectRef[] = [];
  const lost = new Set(digests);
  const isImage = (version: string) => entryOf(versions, version)?.kind !== "referrer";
  for (const digest of lost) {
    if (byRoot.get(digest)?.some(isImage) === true) continue;
    for (const version of bySubject.get(digest) ?? []) {
      const live = entryOf(versions, version);
      if (live === undefined) continue;
      refs.push(generationRef(version, live.gen));
      lost.add(live.digest);
    }
  }
  return refs;
}

/** A live version that is to be deleted; `contents` is `null` when its manifest is damaged. */
export interface Doomed {
  readonly version: string;
  readonly live: LiveVersion;
  readonly contents: Contents | null;
}

/**
 * The state without some versions: the tags that point at them go, too, their blobs become
 * candidates, their manifests are condemned, and the referrers that may have lost their last
 * owner are nominated.
 */
export function withoutVersions(
  state: RepositoryState,
  doomed: readonly Doomed[],
): RepositoryState {
  const gone = new Set(doomed.map(({ version }) => version));
  const manifests = doomed.map(({ version, live }) => generationRef(version, live.gen));
  const versions = withoutEntry(state.versions, ...gone);
  const objects = doomed.flatMap(({ contents }) => contents?.objects ?? []);
  const referrers = doomed.some(({ contents }) => contents === null)
    ? allReferrerRefs(versions)
    : bereft(
        versions,
        doomed.flatMap(({ contents }) => contents?.manifests ?? []),
      );
  const tags = Object.entries(state.tags)
    .filter(([, holder]) => gone.has(holder.version))
    .map(([tag]) => tag);
  return {
    ...state,
    versions,
    tags: withoutEntry(state.tags, ...tags),
    candidates: withEntries(
      withoutEntry(state.candidates, ...manifests),
      [...objects, ...referrers],
      nextRevision(state),
    ),
    condemned: [...state.condemned, ...manifests],
  };
}

/** What a scan of all manifests found out about the subjects of the nominated referrers. */
export interface OwnerScan {
  /** Those that no version contains which is not a referrer. */
  readonly unowned: readonly string[];
  /** The referrers that contain one of them. */
  readonly links: readonly (readonly [version: string, subject: string])[];
}

/** The subjects of the nominated referrers, before any manifest was read. */
export function openSubjects(state: RepositoryState): string[] {
  const subjects = Object.keys(state.candidates).flatMap(
    (ref) => nominatedReferrer(state, ref)?.subject ?? [],
  );
  return [...new Set(subjects)];
}

/** A live version whose manifest a scan has read. */
export type ReadVersion = Pick<Contents, "manifests"> &
  Pick<LiveVersion, "kind"> & {
    readonly version: string;
  };

/** Takes the manifests of some live versions into account. */
export function withOwners(scan: OwnerScan, read: readonly ReadVersion[]): OwnerScan {
  if (scan.unowned.length === 0) return scan;
  const owned = new Set(read.filter(({ kind }) => kind !== "referrer").flatMap((v) => v.manifests));
  const unowned = scan.unowned.filter((subject) => !owned.has(subject));
  const open = new Set(unowned);
  const links = read
    .filter(({ kind }) => kind === "referrer")
    .flatMap(({ version, manifests }) =>
      manifests
        .filter((digest) => open.has(digest))
        .map((digest): [string, string] => [version, digest]),
    );
  return { unowned, links: [...scan.links.filter(([, subject]) => open.has(subject)), ...links] };
}

/**
 * Which of the nominated referrers have no owner. One that is contained in another referrer keeps
 * its owner as long as that one is not among them.
 */
export function withoutOwner(
  state: RepositoryState,
  scan: OwnerScan,
  nominated: readonly Nominated[],
): Nominated[] {
  const unowned = new Set(scan.unowned);
  let lost = nominated.filter(({ subject }) => unowned.has(subject));
  for (;;) {
    const names = new Set(lost.map(({ version }) => version));
    const held = new Set(
      scan.links
        .filter(([v]) => !names.has(v) && entryOf(state.versions, v) !== undefined)
        .map(([, subject]) => subject),
    );
    const left = lost.filter(({ subject }) => !held.has(subject));
    if (left.length === lost.length) return lost;
    lost = left;
  }
}
