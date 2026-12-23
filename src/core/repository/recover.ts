/**
 * Recovery of an upload whose staging record is about to be removed: until then that record is
 * what tells where the upload's objects are, afterwards the state document has to.
 */

import { hasManifests } from "./availability";
import { mapLimit } from "./entries";
import {
  blobRef,
  generationOfKey,
  generationPrefix,
  generationRef,
  isGenerationOf,
  type ObjectRef,
  objectRefKey,
} from "./keys";
import {
  checkNotPurging,
  emptyState,
  entryOf,
  MAX_CANDIDATES,
  mutateState,
  nextRevision,
  type Plan,
  type RepoContext,
  type RepositoryState,
  withEntries,
} from "./state";

export interface StaleUpload {
  readonly uploadId: string;
  readonly version: string;
  /** Lower-case hex SHA-256 of the files it may have uploaded. */
  readonly blobs: readonly string[];
}

/** The generations that commits of this upload wrote, live or not. */
async function generationsOf(c: RepoContext, upload: StaleUpload): Promise<string[]> {
  const prefix = generationPrefix(c.adapter.eco, c.name, upload.version) + upload.uploadId;
  const found: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await c.bucket.list({ prefix, ...(cursor === undefined ? {} : { cursor }) });
    for (const { key } of page.objects) {
      const gen = generationOfKey(key);
      if (gen !== null && isGenerationOf(gen, upload.uploadId)) found.push(gen);
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor !== undefined);
  return found;
}

/** Those of the upload's blobs that are stored: some may never have been uploaded. */
async function uploadedBlobs(c: RepoContext, upload: StaleUpload): Promise<ObjectRef[]> {
  const refs = [...new Set(upload.blobs)].map((hex) => blobRef(hex, upload.uploadId));
  const heads = await mapLimit(c.concurrency, refs, (ref) =>
    c.bucket.head(objectRefKey(c.adapter.eco, c.name, ref)),
  );
  return refs.filter((_, i) => heads[i] !== null);
}

/**
 * What became of the records of an upload. `recorded`: the state document has them.
 * `unavailable`: there are manifests but no state document. Whether one of them was live is then
 * unknown – the state may be missing from a restored backup – so nothing may be condemned before
 * the state exists again. `full`: the document has too many candidates for more; collection has to
 * catch up first.
 */
export type Recovery = "recorded" | "unavailable" | "full";

/**
 * Hands what an upload left behind over to garbage collection, with one state write: the
 * manifests of its commits that did not succeed are condemned, and unless one succeeded its
 * blobs become candidates. The staging record may be removed only if this returns `recorded`;
 * otherwise nothing was changed. Its upload URLs have long expired, so a blob that is not there
 * will not come.
 *
 * A commit of the upload may still be running: it then finds its manifest condemned, or takes
 * its blobs back from the candidates.
 */
export async function recoverUpload(c: RepoContext, upload: StaleUpload): Promise<Recovery> {
  const { uploadId, version } = upload;
  const generations = await generationsOf(c, upload);
  /** Looked for only when needed; most uploads were committed. */
  let uploaded: Promise<ObjectRef[]> | undefined;
  return mutateState<Recovery>(c, async (state): Promise<Plan<Recovery>> => {
    checkNotPurging(state);
    if (state === null && (await hasManifests(c))) return { keep: "unavailable" };
    const base: RepositoryState = state ?? emptyState(c.newId());
    const live = entryOf(base.versions, version)?.gen;
    const isCommitted = live !== undefined && isGenerationOf(live, uploadId);
    const known = new Set<ObjectRef>([...base.condemned, ...Object.keys(base.candidates)]);
    const isNew = (ref: ObjectRef) => !known.has(ref);
    const dead = generations
      .filter((gen) => gen !== live)
      .map((gen) => generationRef(version, gen))
      .filter(isNew);
    // A commit that succeeded has recorded the uploads it did not need.
    const blobs = isCommitted ? [] : (await (uploaded ??= uploadedBlobs(c, upload))).filter(isNew);
    if (dead.length + blobs.length === 0) return { keep: "recorded" };
    if (Object.keys(base.candidates).length + blobs.length > MAX_CANDIDATES) {
      return { keep: "full" };
    }
    return {
      write: {
        ...base,
        candidates: withEntries(base.candidates, blobs, nextRevision(state)),
        condemned: [...base.condemned, ...dead],
      },
      result: "recorded",
    };
  });
}
