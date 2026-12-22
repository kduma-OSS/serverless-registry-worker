/**
 * What the API does to a repository besides publishing and reading it (docs/api.md 6.8 to 6.11
 * and 6.31 to 6.33). These functions look up the repository, translate the kernel functions'
 * results into responses and bring the package list up to date afterwards.
 */

import type { Adapter, Eco, RepositorySupport } from "../../adapters/types";
import type { Env } from "../../env";
import type { OciVersion } from "../admin";
import type { Identity } from "../auth";
import type { AccessIdentity } from "../closure";
import { ValidationError } from "../errors";
import { publishScope } from "../publishGrant";
import { withPublicGrants } from "../public";
import { rfc3339 } from "../time";
import { type LoadedVersion, loadVersion, loadVersions, tagReader } from "../versions";
import { readAvailableState } from "./availability";
import { repositoryContext } from "./context";
import { isOwnKeyName } from "./keys";
import { removeTag, setTag, setYanked } from "./modify";
import { settleOrMark } from "./publish";
import { entryOf, type RepoContext, type RepositoryState } from "./state";

export type RepositoryEnv = Pick<Env, "R2_BUCKET" | "AUTH" | "ECOSYSTEMS">;

/** A repository a request names. */
export interface RepositoryTarget {
  adapter: Adapter;
  /** In the form in which it is stored. */
  name: string;
  now: Date;
  publicUrl: string;
}

const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;

/** The API has checked the caller's grants for the name and version; they depend on no more. */
const checked = () => true;

function notFound(message = "Package not found."): never {
  throw new ValidationError("not_found", message);
}

/** The context of a repository; `404` for a name that only shares its keys with one. */
function contextOf(env: RepositoryEnv, { adapter, name, now }: RepositoryTarget): RepoContext {
  if (!isOwnKeyName(adapter.eco, name)) notFound();
  return repositoryContext(env.R2_BUCKET, adapter, name, now);
}

/** Its state, too; `404` when there is none, `repository_unavailable` when it is lost. */
async function open(
  env: RepositoryEnv,
  target: RepositoryTarget,
): Promise<{ c: RepoContext; state: RepositoryState }> {
  const c = contextOf(env, target);
  const state = await readAvailableState(c);
  return state === null ? notFound() : { c, state };
}

/** The version as the caller sees it, which does not need its manifest to be readable. */
async function describeVersion(
  env: RepositoryEnv,
  { adapter, name }: RepositoryTarget,
  version: string,
  identity: AccessIdentity,
): Promise<LoadedVersion> {
  const reads = await tagReader(env, await withPublicGrants(env, identity), adapter);
  const loaded =
    (await loadVersion(env, adapter, name, version, reads)) ??
    (await loadVersions(env, adapter, name, reads)).find((v) => v.manifest.version === version);
  return loaded ?? notFound("Version not found.");
}

/** Yanks or unyanks a version, for a caller who may do it. */
export async function yankRepositoryVersion(
  env: RepositoryEnv,
  target: RepositoryTarget,
  version: string,
  yanked: boolean,
  identity: AccessIdentity,
): Promise<{ manifest: LoadedVersion["manifest"]; oci?: OciVersion }> {
  const { c, state } = await open(env, target);
  const before = entryOf(state.versions, version);
  await setYanked(c, { version, yanked, allows: checked });
  // Also when nothing changed: an earlier request may have failed at this point.
  const touch = (before?.yanked === true) !== yanked;
  await settleOrMark(env, c, { updated: rfc3339(target.now), touch }, target.publicUrl);
  return describeVersion(env, target, version, identity);
}

/** The adapter's part for repositories; `404` for an ecosystem that has none. */
function supportOf(adapter: Adapter): RepositorySupport {
  return adapter.repository ?? notFound("Not found.");
}

/** `PUT /api/v1/packages/oci/<name>/tags/<tag>`. */
export async function putTag(
  env: RepositoryEnv,
  target: RepositoryTarget,
  identity: Identity,
  tag: string,
  body: Record<string, unknown>,
): Promise<{ eco: Eco; name: string; tag: string; version: string; digest: string }> {
  const { adapter, name } = target;
  supportOf(adapter).checkTagName(tag);
  const { version, digest } = body;
  if (typeof version !== "string") {
    throw new ValidationError("invalid_request", "`version` must be a string.");
  }
  if (typeof digest !== "string" || !DIGEST_RE.test(digest)) {
    throw new ValidationError("invalid_request", "`digest` must be `sha256:<64 hex>`.");
  }
  if (!adapter.validateVersion(version)) notFound("Version not found.");
  const allows = publishScope(identity, adapter, name);
  // Before the state is read: whether a version exists is not told to who may not publish it.
  if (!allows(version)) {
    throw new ValidationError("forbidden", `This credential may not change ${version}.`);
  }
  const { c } = await open(env, target);
  await setTag(c, { tag, version, digest, allows });
  return { eco: adapter.eco, name, tag, version, digest };
}

/** `DELETE /api/v1/packages/oci/<name>/tags/<tag>`. */
export async function deleteTag(
  env: RepositoryEnv,
  target: RepositoryTarget,
  identity: Identity,
  tag: string,
): Promise<{ eco: Eco; name: string; tag: string; deleted: true }> {
  const { adapter, name } = target;
  supportOf(adapter);
  const { c } = await open(env, target);
  await removeTag(c, { tag, allows: publishScope(identity, adapter, name) });
  return { eco: adapter.eco, name, tag, deleted: true };
}
