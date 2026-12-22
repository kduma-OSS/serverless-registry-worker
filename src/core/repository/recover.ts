/**
 * Recovery of an upload whose staging record is about to be removed: until then that record is
 * what tells where the upload's objects are, afterwards the state document has to.
 */

import { packagePrefix } from "../storage";
import {
  blobRef,
  generationOfKey,
  generationPrefix,
  generationRef,
  isGenerationOf,
  type ObjectRef,
} from "./keys";
import {
  checkNotPurging,
  emptyState,
  entryOf,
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

/** Whether the repository has versions although it has no state document. */
async function hasLostState(c: RepoContext): Promise<boolean> {
  const prefix = packagePrefix(c.adapter.eco, c.name);
  return (await c.bucket.list({ prefix, limit: 1 })).objects.length > 0;
}

/**
 * Hands what an upload left behind over to garbage collection, with one state write: the
 * manifests of its commits that did not succeed are condemned, and unless one succeeded its
 * blobs become candidates. The staging record may be removed only if this returns `true`.
 *
 * It returns `false` when there are manifests but no state document. Whether one of them was
 * live is then unknown – the state may be missing from a restored backup – so nothing may be
 * condemned before the state exists again.
 *
 * A commit of the upload may still be running: it then finds its manifest condemned, or takes
 * its blobs back from the candidates.
 */
export async function recoverUpload(c: RepoContext, upload: StaleUpload): Promise<boolean> {
  const { uploadId, version } = upload;
  const generations = await generationsOf(c, upload);
  return mutateState<boolean>(c, async (state): Promise<Plan<boolean>> => {
    checkNotPurging(state);
    if (state === null && (await hasLostState(c))) return { keep: false };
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
    const blobs = isCommitted
      ? []
      : [...new Set(upload.blobs)].map((hex) => blobRef(hex, uploadId)).filter(isNew);
    if (dead.length + blobs.length === 0) return { keep: true };
    return {
      write: {
        ...base,
        candidates: withEntries(base.candidates, blobs, nextRevision(state)),
        condemned: [...base.condemned, ...dead],
      },
      result: true,
    };
  });
}
