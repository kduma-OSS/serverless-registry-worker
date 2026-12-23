/**
 * Publishing a version of a repository: the commit of an upload whose blobs are already in R2
 * under their final keys. The one write that publishes is that of the state document; everything
 * written before it is invisible, and is removed again when the commit fails.
 *
 * A commit races garbage collection, deletes, tag changes and other commits. What keeps it from
 * publishing a version with a missing blob: an object disappears only after a state write put it
 * into `condemned`, and the write that takes it out again raises `swept`. So the state that the
 * commit's own conditional write is based on tells whether any object it verified earlier can be
 * gone.
 */

import type { Manifest, ManifestFile } from "../../adapters/types";
import { ValidationError } from "../errors";
import {
  deleteGeneration,
  type DigestHolder,
  isEntryRole,
  liveOf,
  manifestDigests,
  mapLimit,
  objectsOf,
  type StoredGeneration,
  writeGeneration,
} from "./entries";
import {
  blobRef,
  generationKey,
  generationRef,
  isGenerationOf,
  newGeneration,
  objectRefKey,
  type ObjectRef,
  parseObjectRef,
  uploadTime,
} from "./keys";
import { checkReferable, referrerRefs } from "./referrers";
import {
  AmbiguousWriteError,
  checkNotPurging,
  emptyState,
  entryOf,
  type LiveVersion,
  mutateState,
  nextRevision,
  type Plan,
  readState,
  type RepoContext,
  type RepositoryState,
  type VersionKind,
  withEntries,
  withEntry,
  withoutEntry,
  withTags,
} from "./state";

/**
 * How long after its `init` an upload can be committed: one hour less than the age at which the
 * cron recovers it, and long after its last upload can have started (upload.ts, which explains
 * how these times depend on each other). No version can lose a blob if a commit is still running at that point, but
 * what a commit writes after its upload was recovered, and does not live to remove, would be
 * garbage that nothing knows of.
 */
export const COMMIT_WINDOW_MS = 23 * 60 * 60 * 1000;

/** An object that `init` found in the index, and the live version that vouched for it. */
export type ExistingObject = Pick<DigestHolder, "object" | "via">;

/** Where the bytes of a file are; at least one of the two. */
export interface FileSource {
  /** Referenced as long as the version that vouched for it is live. */
  readonly existing?: ExistingObject;
  /**
   * Whether the caller was to upload the file itself, to the blob key of this upload. It may use
   * `existing` without having done so only through a version for which
   * {@link CommitInput.mayReference} holds: otherwise the upload is the proof that it has the
   * content, and the commit checks that it is there.
   */
  readonly uploaded: boolean;
}

/** Lower-case hex SHA-256 of a stream, which it reads to its end. */
export type Hasher = (body: ReadableStream) => Promise<string>;

export interface CommitInput {
  readonly uploadId: string;
  /**
   * The epoch that the state had at `init`. A commit in another one is refused: the repository
   * was deleted in the meantime, and a purge that has not ended yet may still remove any object
   * that was stored before. Not checked when absent.
   */
  readonly epoch?: string;
  /** Name, version, files (each with a role), publication time and `native` of the version. */
  readonly manifest: Manifest;
  readonly kind: VersionKind;
  readonly root: { readonly digest: string; readonly mediaType: string; readonly size: number };
  /**
   * Digest of the manifest a referrer refers to. It needs an owner (referrers.ts) for which
   * {@link CommitInput.mayReference} holds.
   */
  readonly subject?: string;
  /** By file name. */
  readonly mediaTypes: Readonly<Record<string, string>>;
  /** By file name. */
  readonly sources: ReadonlyMap<string, FileSource>;
  /** Manual tags that point at the version afterwards. */
  readonly tags: readonly string[];
  /** Whether a version is in the publish scope, from which the caller may reuse blobs. */
  mayReference(version: string): boolean;
  /** Whether the caller may take a tag away from the version it points at now. */
  mayMoveTag(tag: string, holder: string): boolean;
  /** Hashes objects for which R2 has no SHA-256; {@link sha256Hex} by default. */
  readonly hash?: Hasher;
}

/** The default {@link Hasher}: nothing is buffered. */
export const sha256Hex: Hasher = async (body) => {
  const sink = new crypto.DigestStream("SHA-256");
  await body.pipeTo(sink);
  return toHex(await sink.digest);
};

function toHex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The live version if an attempt of this upload committed it. */
function committed(state: RepositoryState | null, input: CommitInput): LiveVersion | null {
  const live = state === null ? undefined : entryOf(state.versions, input.manifest.version);
  return live !== undefined && isGenerationOf(live.gen, input.uploadId) ? live : null;
}

/**
 * The refusals that depend on the state only: `version_exists`, `tag_conflict`, `forbidden` for a
 * tag's holder, and `rate_limited` while the repository is being deleted.
 */
export function checkPublishable(
  state: RepositoryState | null,
  input: { readonly version: string } & Pick<CommitInput, "tags" | "mayMoveTag">,
): void {
  const { version } = input;
  checkNotPurging(state);
  if (state !== null && entryOf(state.versions, version) !== undefined) {
    throw new ValidationError("version_exists");
  }
  if (state !== null && entryOf(state.tags, version) !== undefined) {
    throw new ValidationError("tag_conflict", `${version} is a tag of this repository.`);
  }
  for (const tag of input.tags) {
    if (tag === version || (state !== null && entryOf(state.versions, tag) !== undefined)) {
      throw new ValidationError("tag_conflict", `${tag} is a version of this repository.`);
    }
    const holder = state === null ? undefined : entryOf(state.tags, tag);
    if (holder !== undefined && !input.mayMoveTag(tag, holder.version)) {
      throw new ValidationError("forbidden", `This credential may not move the tag ${tag}.`);
    }
  }
}

/** {@link checkPublishable} for a commit, which runs it on every fresh state. */
function checkState(state: RepositoryState | null, input: CommitInput): void {
  checkPublishable(state, {
    version: input.manifest.version,
    tags: input.tags,
    mayMoveTag: (tag, holder) => input.mayMoveTag(tag, holder),
  });
  if (input.epoch !== undefined && state === null) {
    // Lost while the commit was running.
    throw new ValidationError("repository_unavailable");
  }
  if (input.epoch !== undefined && state?.epoch !== input.epoch) {
    throw new ValidationError(
      "upload_stale",
      "The repository was deleted after this upload began; start the publish again.",
    );
  }
}

/** The rules on the subject of a referrer, on every fresh state, too. */
function checkReferrer(
  c: RepoContext,
  state: RepositoryState | null,
  subject: string,
  input: CommitInput,
): Promise<void> {
  return checkReferable(c, state, subject, (version) => input.mayReference(version));
}

/**
 * Compares a stored object with the declaration of a file. One for which R2 has no SHA-256, e.g.
 * because a backup tool restored it, is read and hashed by `hash`, or is `unverified` when that
 * is `null`.
 */
export async function verifyObject(
  c: RepoContext,
  ref: ObjectRef,
  file: Pick<ManifestFile, "size" | "sha256">,
  hash: Hasher | null,
): Promise<"ok" | "missing" | "mismatch" | "unverified"> {
  const key = objectRefKey(c.adapter.eco, c.name, ref);
  const head = await c.bucket.head(key);
  if (head === null) return "missing";
  if (head.size !== file.size) return "mismatch";
  let sha256 = head.checksums.sha256 === undefined ? null : toHex(head.checksums.sha256);
  if (sha256 === null) {
    if (hash === null) return "unverified";
    const object = await c.bucket.get(key);
    if (object === null) return "missing";
    sha256 = await hash(object.body);
  }
  return sha256 === file.sha256 ? "ok" : "mismatch";
}

/** Fails unless the caller's own upload of a file is there and is what was declared. */
async function requireUpload(
  c: RepoContext,
  own: ObjectRef,
  file: ManifestFile,
  hash: Hasher,
): Promise<void> {
  const found = await verifyObject(c, own, file, hash);
  if (found === "missing") {
    throw new ValidationError("upload_incomplete", `File ${file.name} has not been uploaded.`);
  }
  if (found === "mismatch") {
    throw new ValidationError(
      "upload_mismatch",
      `The uploaded ${file.name} does not match its declared size or SHA-256.`,
    );
  }
}

/**
 * Picks and verifies the object of one file. The Worker hashes an object itself only where there
 * is no other to refer to: the caller's own upload, or one that `init` called present and that has
 * lost its checksum since. Where the caller has uploaded the file, too, that object is taken
 * instead, and so the next version need not ask again.
 */
async function chooseObject(
  c: RepoContext,
  state: RepositoryState | null,
  input: CommitInput,
  file: ManifestFile,
): Promise<ObjectRef> {
  const source = input.sources.get(file.name);
  const hash = input.hash ?? sha256Hex;
  const existing = source?.existing;
  const uploaded = source?.uploaded === true;
  const own = blobRef(file.sha256, input.uploadId);
  if (state !== null && existing !== undefined) {
    const { object, via } = existing;
    const ref = parseObjectRef(object);
    const inScope = input.mayReference(via.version);
    const usable =
      ref?.kind === "blob" &&
      ref.hex === file.sha256 &&
      entryOf(state.versions, via.version)?.gen === via.gen &&
      !state.condemned.includes(object) &&
      (uploaded || inScope);
    if (usable && !inScope) await requireUpload(c, own, file, hash);
    const found = usable && (await verifyObject(c, object, file, uploaded ? null : hash));
    if (found === "ok") return object;
  }
  if (!uploaded) throw new ValidationError("upload_stale");

  if (state?.condemned.includes(own) === true) throw new ValidationError("upload_stale");
  await requireUpload(c, own, file, hash);
  return own;
}

/** Fails unless every object is still there. Their contents cannot change: keys are write-once. */
async function requireObjects(c: RepoContext, keys: readonly string[]): Promise<void> {
  const heads = await mapLimit(c.concurrency, keys, (key) => c.bucket.head(key));
  if (heads.includes(null)) throw new ValidationError("upload_stale");
}

/**
 * Removes what a failed attempt wrote. Only for an attempt whose generation is certainly not
 * live and never will be. Best effort: the upload's recovery finds what is left.
 */
async function withdraw(c: RepoContext, generation: StoredGeneration): Promise<void> {
  try {
    await deleteGeneration(c, generation);
  } catch {
    // The error of the commit is the one to report.
  }
}

/**
 * Commits an upload and returns the live version. Repeating a commit that succeeded returns the
 * same version, whatever attempt of the upload published it. Errors: `version_exists`,
 * `tag_conflict`, `forbidden` (a tag's holder, or the owners of a referrer's subject),
 * `referrer_limit`, `upload_incomplete`, `upload_mismatch`,
 * `upload_stale` (start again from `init`), `rate_limited`. After an {@link AmbiguousWriteError}
 * or any other error the same commit can be repeated.
 */
export async function commitGeneration(c: RepoContext, input: CommitInput): Promise<LiveVersion> {
  const { uploadId, manifest, root } = input;
  const { version, files } = manifest;
  if (manifest.eco !== c.adapter.eco || manifest.name !== c.name) {
    throw new TypeError("The manifest belongs to another repository.");
  }
  for (const { name, role } of files) {
    if (!isEntryRole(role) || !entryOf(input.mediaTypes, name)) {
      throw new TypeError(`File ${name} has no role or media type.`);
    }
  }

  const { state: first } = await readState(c);
  const earlier = committed(first, input);
  if (earlier !== null) return earlier;
  if (c.now.getTime() >= uploadTime(uploadId) + COMMIT_WINDOW_MS) {
    throw new ValidationError("upload_stale", "This upload has expired; start the publish again.");
  }
  checkState(first, input);
  if (input.subject !== undefined) await checkReferrer(c, first, input.subject, input);

  const chosen = await mapLimit(c.concurrency, files, (file) =>
    chooseObject(c, first, input, file),
  );
  /** Nothing that left `condemned` up to this revision can be one of our objects. */
  let verified = first?.revision ?? 0;

  const gen = newGeneration(uploadId, () => c.newId());
  const generation: StoredGeneration = {
    ...manifest,
    yanked: false,
    gen,
    objects: Object.fromEntries(files.map(({ name }, i) => [name, chosen[i] as ObjectRef])),
    mediaTypes: Object.fromEntries(
      files.map(({ name }) => [name, entryOf(input.mediaTypes, name) as string]),
    ),
    kind: input.kind,
    root: { digest: root.digest, mediaType: root.mediaType, size: root.size },
    ...(input.subject === undefined ? {} : { subject: input.subject }),
  };
  const objects = objectsOf(generation);
  const unused = [
    ...new Set(
      files
        .filter(({ name }) => input.sources.get(name)?.uploaded === true)
        .map(({ sha256 }) => blobRef(sha256, uploadId)),
    ),
  ].filter((ref) => !objects.includes(ref));
  const live = liveOf(generation);

  const plan = async (state: RepositoryState | null): Promise<Plan<LiveVersion>> => {
    const winner = committed(state, input);
    if (winner !== null) return { keep: winner };
    checkState(state, input);
    if (input.subject !== undefined) await checkReferrer(c, state, input.subject, input);
    const base = state ?? emptyState(c.newId());
    const condemned = new Set(base.condemned);
    const needed = [...objects, generationRef(version, gen)];
    if (needed.some((ref) => condemned.has(ref))) throw new ValidationError("upload_stale");
    if (base.swept > verified) {
      await requireObjects(c, [
        ...objects.map((ref) => objectRefKey(c.adapter.eco, c.name, ref)),
        generationKey(c.adapter.eco, c.name, version, gen),
      ]);
      verified = base.revision;
    }

    return {
      write: {
        ...withTags(
          { ...base, versions: withEntry(base.versions, version, live) },
          withEntries(base.tags, input.tags, { version, digest: root.digest }),
          c.now,
        ),
        candidates: withEntries(
          // Referrers of its manifests that may have lost their last owner have one again.
          withoutEntry(
            base.candidates,
            ...needed,
            ...referrerRefs(base, manifestDigests(manifest)),
          ),
          unused.filter((ref) => !condemned.has(ref)),
          nextRevision(state),
        ),
      },
      result: live,
    };
  };

  let winner: LiveVersion;
  try {
    await writeGeneration(c, generation);
    winner = await mutateState(c, plan);
  } catch (e) {
    const known = e instanceof AmbiguousWriteError ? await outcomeOf(c, input, e) : "failed";
    if (known === "unknown") throw e;
    // A reindex that rebuilds the lost state document may be adopting this generation. The
    // recovery of the upload removes it if none does.
    if (e instanceof ValidationError && e.code === "repository_unavailable") throw e;
    if (known === "failed") {
      await withdraw(c, generation);
      throw e;
    }
    winner = known;
  }
  // Another attempt of the same upload, e.g. a repeated request, was faster.
  if (winner.gen !== gen) await withdraw(c, generation);
  return winner;
}

/** What became of a state write that gave no definite answer. */
async function outcomeOf(
  c: RepoContext,
  input: CommitInput,
  error: AmbiguousWriteError,
): Promise<LiveVersion | "failed" | "unknown"> {
  try {
    const { state, etag } = await readState(c);
    const live = committed(state, input);
    if (live !== null) return live;
    return etag === error.baseEtag ? "unknown" : "failed";
  } catch {
    return "unknown";
  }
}
