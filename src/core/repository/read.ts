/**
 * Reading a repository as one caller sees it (docs/api.md 14.1 and 14.2). What may be read is
 * decided here alone, for version names, tags, manifests and blobs: the caller may read some
 * versions, and through them everything they contain.
 *
 * By name – a version or a tag – only versions that are not yanked are found; by digest yanked
 * ones, too, so that what is pinned to a digest keeps working.
 */

import type { RepositorySupport } from "../../adapters/types";
import { readAvailableState } from "./availability";
import { type DigestHolder, findDigest, findInVersion } from "./entries";
import { entryOf, type RepoContext, type RepositoryState } from "./state";

/** A repository with the versions the caller may read. */
export interface RepositoryView {
  readonly c: RepoContext;
  readonly support: RepositorySupport;
  readonly state: RepositoryState;
  /** Whether a version is live and the caller may read it; yanked or not. */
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
        answer = entryOf(state.versions, version) !== undefined && allows(version);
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

/** Whether the caller can get the version by a name. */
function offered(view: RepositoryView, version: string): boolean {
  return view.readable(version) && entryOf(view.state.versions, version)?.yanked !== true;
}

/** The versions automatic tags are computed from. */
function images(view: RepositoryView): string[] {
  return Object.entries(view.state.versions)
    .filter(([version, { kind }]) => kind === "image" && offered(view, version))
    .map(([version]) => version);
}

/** The version that a name – its own, or a tag – stands for; `null` when there is none. */
export function resolveName(view: RepositoryView, name: string): string | null {
  const { state, support } = view;
  if (entryOf(state.versions, name) !== undefined) return offered(view, name) ? name : null;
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

/** The blob of a digest, whatever the versions with it use it as. */
export async function findBlob(view: RepositoryView, digest: string): Promise<DigestHolder | null> {
  const hex = DIGEST_RE.exec(digest)?.[1];
  if (hex === undefined) return null;
  return (await findDigest(view.c, view.state, hex, (version) => view.readable(version))).readable;
}

/** The manifest that a digest, a version or a tag names. */
export async function findManifest(
  view: RepositoryView,
  reference: string,
): Promise<DigestHolder | null> {
  const { c, state } = view;
  const hex = DIGEST_RE.exec(reference)?.[1];
  if (hex !== undefined) {
    // One version may contain as a layer what is a manifest of another.
    const readable = (version: string, role: string) =>
      role === "manifest" && view.readable(version);
    return (await findDigest(c, state, hex, readable)).readable;
  }
  const version = resolveName(view, reference);
  const root = version === null ? undefined : entryOf(state.versions, version)?.digest;
  if (version === null || root === undefined) return null;
  return findInVersion(c, state, root.slice("sha256:".length), version);
}
