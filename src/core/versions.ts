/**
 * The versions of a package, whatever way its ecosystem stores them: one manifest per version,
 * or a repository, whose state document says which versions are live. The package lists and the
 * panel read versions only through this module.
 */

import type { Adapter, Manifest, ManifestFile } from "../adapters/types";
import type { Env } from "../env";
import type { OciVersion } from "./admin";
import { hasRole } from "./auth";
import { accessFor, type AccessIdentity } from "./closure";
import { ValidationError } from "./errors";
import { ownsManifest } from "./identity";
import { repositoryContext } from "./repository/context";
import { readGeneration } from "./repository/entries";
import { isOwnKeyName, type ObjectRef, objectRefKey } from "./repository/keys";
import { readServedState, type RepositoryView, resolvedTags, viewOf } from "./repository/read";
import { entryOf, type LiveVersion, MalformedStateError } from "./repository/state";
import { fileKey, listManifests, readManifest } from "./storage";

export type VersionsEnv = Pick<Env, "R2_BUCKET">;

export interface LoadedVersion {
  /**
   * The stored manifest. In a list, that of a repository's version is made from the state
   * document alone: its only file is the root manifest, and `publishedBy` and `native` are empty.
   */
  manifest: Manifest;
  /** Only for a repository. */
  oci?: OciVersion;
  /** The object of each file by its name; only for one version of a repository. */
  objects?: Readonly<Record<string, ObjectRef>>;
  /** The repository as `reads` sees it; only for one version of a repository. */
  view?: RepositoryView;
}

/** Whether an error says that a repository's state document is lost or damaged. */
export function isUnreadableRepository(err: unknown): boolean {
  return (
    err instanceof MalformedStateError ||
    (err instanceof ValidationError && err.code === "repository_unavailable")
  );
}

/**
 * Which versions of a package tags are resolved among: those the identity may read, by the rule
 * of the native protocol. The `yank` and `delete` grants, by which the lists show versions, too,
 * do not count. The public grants have to be in the identity already.
 */
export async function tagReader(
  env: VersionsEnv,
  identity: AccessIdentity,
  adapter: Adapter,
): Promise<(name: string, version: string) => boolean> {
  if (adapter.repository === undefined || !hasRole(identity, "read", "admin")) return () => false;
  return (await accessFor(env, identity, adapter.eco, adapter)).allows;
}

type Readable = (name: string, version: string) => boolean;

/** A repository's live versions with their tags; `null` when the package is not one, or gone. */
async function readRepository(env: VersionsEnv, adapter: Adapter, name: string, reads: Readable) {
  const support = adapter.repository;
  if (support === undefined || !isOwnKeyName(adapter.eco, name)) return null;
  const c = repositoryContext(env.R2_BUCKET, adapter, name, new Date());
  const state = await readServedState(c);
  if (state === null) return null;
  const tags = new Map<string, string[]>();
  const view = viewOf(c, support, state, (v) => reads(name, v));
  for (const [tag, version] of resolvedTags(view)) {
    tags.set(version, [...(tags.get(version) ?? []), tag]);
  }
  const describe = (version: string, live: LiveVersion): OciVersion => ({
    digest: live.digest,
    mediaType: live.mediaType,
    kind: live.kind,
    tags: (tags.get(version) ?? []).sort(),
  });
  return { c, support, state, view, describe };
}

/**
 * Every version of a package, yanked ones included, lowest first. `reads` decides which versions
 * the tags are resolved among ({@link tagReader}). Costs one read for a repository.
 */
export async function loadVersions(
  env: VersionsEnv,
  adapter: Adapter,
  name: string,
  reads: Readable,
): Promise<LoadedVersion[]> {
  if (adapter.repository === undefined) {
    // Manifests under the same keys that belong to another package (an alias) are not its own.
    return (await listManifests(env, adapter.eco, name, adapter.compareVersions))
      .filter((m) => ownsManifest(adapter, name, m))
      .map((manifest) => ({ manifest }));
  }
  const repository = await readRepository(env, adapter, name, reads);
  if (repository === null) return [];
  const { state, support, describe } = repository;
  return Object.entries(state.versions)
    .sort(([a], [b]) => adapter.compareVersions(a, b))
    .map(([version, live]) => ({
      manifest: {
        eco: adapter.eco,
        name,
        version,
        files: [support.rootFile(live)],
        published: live.published,
        publishedBy: "",
        yanked: live.yanked === true,
        native: {},
      },
      oci: describe(version, live),
    }));
}

/** One version with all its files; `null` when it does not exist or its manifest is lost. */
export async function loadVersion(
  env: VersionsEnv,
  adapter: Adapter,
  name: string,
  version: string,
  reads: Readable,
): Promise<LoadedVersion | null> {
  if (adapter.repository === undefined) {
    const manifest = await readManifest(env, adapter.eco, name, version);
    return manifest !== null && ownsManifest(adapter, name, manifest, version)
      ? { manifest }
      : null;
  }
  const repository = await readRepository(env, adapter, name, reads);
  if (repository === null) return null;
  const live = entryOf(repository.state.versions, version);
  if (live === undefined) return null;
  const generation = await readGeneration(repository.c, version, live.gen);
  if (typeof generation === "string") return null;
  const { eco, files, published, publishedBy, native, objects } = generation;
  const yanked = live.yanked === true;
  return {
    manifest: { eco, name, version, files, published, publishedBy, yanked, native },
    oci: repository.describe(version, live),
    objects,
    view: repository.view,
  };
}

/** The R2 key of a file of a version that {@link loadVersion} returned. */
export function objectKeyOf(loaded: LoadedVersion, file: ManifestFile): string {
  const { manifest, objects } = loaded;
  if (objects === undefined) {
    return fileKey(manifest.eco, manifest.name, manifest.version, file.name);
  }
  const object = entryOf(objects, file.name);
  if (object === undefined) throw new TypeError(`File ${file.name} has no object.`);
  return objectRefKey(manifest.eco, manifest.name, object);
}
