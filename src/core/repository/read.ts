/**
 * Reading a repository as one caller sees it (docs/api.md 14.1 and 14.2). What may be read is
 * decided here alone, for version names, tags, manifests and blobs: the caller may read some
 * versions, and through them everything they contain.
 *
 * By name – a version or a tag – only versions that are not yanked are found; by digest yanked
 * ones, too, so that what is pinned to a digest keeps working.
 *
 * A referrer is read through the owners of its subject (referrers.ts), whatever the grants say
 * about its own name. It is found by digest when one of them may be read, and by its name or in
 * the list of referrers when one of them could be found by name.
 */

import type { RepositorySupport } from "../../adapters/types";
import { readAvailableState } from "./availability";
import {
  type DigestHolder,
  findInVersion,
  holdersOf,
  mapLimit,
  readDescriptor,
  type ReferrerDescriptor,
} from "./entries";
import { hasKnownOwner, hasOwner, type OwnerRule, referrersOf } from "./referrers";
import { entryOf, type RepoContext, type RepositoryState } from "./state";

/** A repository with the versions the caller may read. */
export interface RepositoryView {
  readonly c: RepoContext;
  readonly support: RepositorySupport;
  readonly state: RepositoryState;
  /**
   * Whether a version is live and the caller may read it; yanked or not. Of a referrer, whose
   * owners may have to be looked up in the index, `false` says nothing: ask {@link mayRead}.
   */
  readable(version: string): boolean;
}

/** `sha256:<hex>`, the only digests there are. */
const DIGEST_RE = /^sha256:([0-9a-f]{64})$/;

/** The view of a state document; `allows` are the caller's `read` grants for the repository. */
export function viewOf(
  c: RepoContext,
  support: RepositorySupport,
  state: RepositoryState,
  allows: (version: string) => boolean,
): RepositoryView {
  const known = new Map<string, boolean>();
  return {
    c,
    support,
    state,
    readable(version) {
      let answer = known.get(version);
      if (answer === undefined) {
        const live = entryOf(state.versions, version);
        answer =
          live?.kind === "referrer"
            ? live.subject !== undefined && hasKnownOwner(state, live.subject, { accepts: allows })
            : live !== undefined && allows(version);
        known.set(version, answer);
      }
      return answer;
    },
  };
}

/**
 * The state of a repository that can be read; `null` when it does not exist, or no longer: a
 * repository that is being deleted has lost some of its objects already. Throws
 * `repository_unavailable` when the state document is lost.
 */
export async function readServedState(c: RepoContext): Promise<RepositoryState | null> {
  const state = await readAvailableState(c);
  return state === null || state.purge !== undefined ? null : state;
}

/** Whether the caller may read a version of any kind. */
export async function mayRead(view: RepositoryView, version: string): Promise<boolean> {
  if (view.readable(version)) return true;
  const live = entryOf(view.state.versions, version);
  if (live?.kind !== "referrer" || live.subject === undefined) return false;
  return hasOwner(view.c, view.state, live.subject, { accepts: (owner) => view.readable(owner) });
}

/** Whether the caller can get the version by a name; not for referrers. */
function offered(view: RepositoryView, version: string): boolean {
  const live = entryOf(view.state.versions, version);
  return live?.kind !== "referrer" && live?.yanked !== true && view.readable(version);
}

/** Whether the referrers of a manifest are shown: one owner that is not yanked is enough. */
function isShown(view: RepositoryView, subject: string): Promise<boolean> {
  const rule: OwnerRule = {
    accepts: (owner) => offered(view, owner),
    passes: ({ yanked }) => yanked !== true,
  };
  return hasOwner(view.c, view.state, subject, rule);
}

/** The versions automatic tags are computed from. */
function images(view: RepositoryView): string[] {
  return Object.entries(view.state.versions)
    .filter(([version, { kind }]) => kind === "image" && offered(view, version))
    .map(([version]) => version);
}

/** The version that a name – its own, or a tag – stands for; `null` when there is none. */
async function resolveName(view: RepositoryView, name: string): Promise<string | null> {
  const { state, support } = view;
  const live = entryOf(state.versions, name);
  if (live?.kind === "referrer") {
    const { subject, yanked } = live;
    if (subject === undefined || yanked === true || !support.isReferrerName(name)) return null;
    return (await isShown(view, subject)) ? name : null;
  }
  if (live !== undefined) return offered(view, name) ? name : null;
  const tag = entryOf(state.tags, name);
  if (tag !== undefined) return offered(view, tag.version) ? tag.version : null;
  return support.resolveAutomatic(name, images(view));
}

/** Every tag, automatic or manual, that {@link resolveName} resolves, with its version. */
export function resolvedTags(view: RepositoryView): [tag: string, version: string][] {
  const manual = Object.entries(view.state.tags)
    .filter(([, { version }]) => offered(view, version))
    .map(([tag, { version }]): [string, string] => [tag, version]);
  return [...Object.entries(view.support.automaticTags(images(view))), ...manual];
}

/**
 * The names the caller can pull by, in byte order: versions with a name of their own, and tags.
 * `null` when it may read no version at all.
 */
export function pullNames(view: RepositoryView): string[] | null {
  if (!Object.keys(view.state.versions).some((version) => view.readable(version))) return null;
  return [...images(view), ...resolvedTags(view).map(([tag]) => tag)].sort();
}

/**
 * How the caller gets at a digest: through one of the versions that contain it, as a manifest if
 * `role` says so.
 */
async function findHolder(
  view: RepositoryView,
  hex: string,
  role?: "manifest",
): Promise<DigestHolder | null> {
  const { c, state } = view;
  /** By subject: referrers of which the state alone does not tell whether they may be read. */
  const open = new Map<string, DigestHolder>();
  for await (const holder of holdersOf(c, state, hex)) {
    if (role !== undefined && holder.role !== role) continue;
    const { version } = holder.via;
    if (view.readable(version)) return holder;
    const live = entryOf(state.versions, version);
    if (live?.kind === "referrer" && live.subject !== undefined) open.set(live.subject, holder);
  }
  // Each takes a listing, so they come last.
  for (const holder of open.values()) if (await mayRead(view, holder.via.version)) return holder;
  return null;
}

/** The blob of a digest, whatever the versions with it use it as. */
export async function findBlob(view: RepositoryView, digest: string): Promise<DigestHolder | null> {
  const hex = DIGEST_RE.exec(digest)?.[1];
  return hex === undefined ? null : findHolder(view, hex);
}

/** The manifest that a digest, a version or a tag names. */
export async function findManifest(
  view: RepositoryView,
  reference: string,
): Promise<DigestHolder | null> {
  const { c, state } = view;
  const hex = DIGEST_RE.exec(reference)?.[1];
  // One version may contain as a layer what is a manifest of another.
  if (hex !== undefined) return findHolder(view, hex, "manifest");
  const version = await resolveName(view, reference);
  const root = version === null ? undefined : entryOf(state.versions, version)?.digest;
  if (version === null || root === undefined) return null;
  return findInVersion(c, state, root.slice("sha256:".length), version);
}

/** A referrer with the version it is stored as. */
export interface FoundReferrer {
  readonly version: string;
  readonly descriptor: ReferrerDescriptor;
}

/**
 * The referrers of a manifest, oldest first, as their index entries describe them. Empty for a
 * manifest that does not exist or that the caller does not get to see.
 */
export async function findReferrers(
  view: RepositoryView,
  subject: string,
): Promise<FoundReferrer[]> {
  const { c, state } = view;
  const shown = referrersOf(state, subject)
    .flatMap((version) => {
      const live = entryOf(state.versions, version);
      return live === undefined || live.yanked === true ? [] : [{ version, live }];
    })
    .sort(
      (a, b) =>
        a.live.published.localeCompare(b.live.published) || (a.version < b.version ? -1 : 1),
    );
  if (shown.length === 0 || !(await isShown(view, subject))) return [];
  // The same artifact can be there twice, as a referrer of its own and under a reserved name.
  const byDigest = new Map(shown.reverse().map((entry) => [entry.live.digest, entry]));
  const found = await mapLimit(
    c.concurrency,
    [...byDigest.values()].reverse(),
    async ({ version, live }) => {
      const descriptor = await readDescriptor(c, version, live);
      return descriptor === null ? null : { version, descriptor };
    },
  );
  return found.filter((referrer) => referrer !== null);
}
