/**
 * `init` and `commit` for the repositories of an ecosystem whose versions share objects
 * (docs/api.md 6.4 and 6.5, "oci"). Files are uploaded straight to their final keys, one object
 * per upload; `init` also tells which files need no upload because a version in the caller's
 * `publish` scope has them. What `init` found is remembered in the staging record, so `commit`
 * looks nothing up again, but it checks every decision on the current state.
 */

import type {
  Adapter,
  Manifest,
  PreparedPublish,
  PublishInit,
  RepositorySupport,
} from "../../adapters/types";
import type { Identity } from "../auth";
import { presignConfig } from "../config";
import { ValidationError } from "../errors";
import { deriveSigningKey, presignPut, sha256HexToBase64 } from "../presign";
import type { CommitResponse, InitResponse, PublishEnv, UploadTarget } from "../publish";
import { mayPublishTo, publishScope, requireGrant } from "../publishGrant";
import { writeRepairMarker } from "../settle";
import { type StagingMeta, writeStagingMeta, writeStagingResult } from "../storage";
import { rfc3339 } from "../time";
import { newUploadId, REPOSITORY_UPLOAD_TTL_SECONDS } from "../upload";
import { ensureState, readAvailableState } from "./availability";
import {
  checkPublishable,
  commitGeneration,
  type ExistingObject,
  type FileSource,
  verifyObject,
} from "./commit";
import { repositoryContext } from "./context";
import { type DigestHolder, findDigest, mapLimit } from "./entries";
import { blobKey, type ObjectRef } from "./keys";
import { settleRepositoryMeta } from "./meta";
import { checkReferable, refuseSubject } from "./referrers";
import { checkNotPurging, entryOf, type RepoContext } from "./state";

/** `StagingMeta.repository`: what `commit` needs besides the declaration. */
interface StagedPublish extends Omit<PreparedPublish, "manifest"> {
  /** That of the state document; the upload cannot be committed in another one. */
  epoch: string;
  /** Names of the files the caller was told not to upload. */
  present: string[];
  /** By file name: an object that a live version had at `init`, in the caller's scope or not. */
  existing: Record<string, ExistingObject>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The record is written by {@link initRepository} alone, so only its outline is checked. */
function stagedPublish(meta: StagingMeta): StagedPublish {
  const staged = meta.repository;
  const complete =
    staged !== undefined &&
    typeof staged.kind === "string" &&
    typeof staged.epoch === "string" &&
    Array.isArray(staged.tags) &&
    Array.isArray(staged.present) &&
    [staged.root, staged.mediaTypes, staged.existing].every(isRecord);
  if (!complete) {
    throw new ValidationError("internal_error", "The declaration of this upload is damaged.");
  }
  return staged as unknown as StagedPublish;
}

/** What `init` decided for one file: who has it, and whether the caller has to upload it. */
interface Choice {
  name: string;
  holder: DigestHolder | null;
  present: boolean;
}

/**
 * What can be refused before the repository is looked at. A referrer is authorised by the owners
 * of its subject, not by its own name; but they are versions of the same repository, so without a
 * grant for any of them the answer is known already.
 */
function authorise(
  identity: Identity,
  adapter: Adapter,
  version: Pick<Manifest, "eco" | "name" | "version">,
  subject: string | undefined,
): void {
  if (subject === undefined) requireGrant(identity, adapter, version);
  else if (!mayPublishTo(identity, adapter, version.name)) refuseSubject(subject);
}

/** `POST /api/v1/publish/init` for a repository. */
export async function initRepository(
  env: PublishEnv,
  identity: Identity,
  adapter: Adapter,
  support: RepositorySupport,
  input: PublishInit,
  now: Date,
): Promise<InitResponse> {
  const { manifest, ...prepared } = await support.prepare(input);
  const { name, version, files } = manifest;
  const { subject } = prepared;
  authorise(identity, adapter, manifest, subject);
  const inScope = publishScope(identity, adapter, name);

  const c = repositoryContext(env.R2_BUCKET, adapter, name, now);
  const state = await readAvailableState(c);
  if (subject !== undefined) {
    checkNotPurging(state);
    await checkReferable(c, state, subject, inScope);
  }
  checkPublishable(state, {
    version,
    tags: prepared.tags,
    mayMoveTag: (_, holder) => inScope(holder),
  });
  // Here rather than at the first commit, which writes the document itself: R2 accepts about one
  // write per second to a key.
  const epoch = state?.epoch ?? (await ensureState(c));
  const choices = await mapLimit(c.concurrency, files, async (file): Promise<Choice> => {
    const nobody: Choice = { name: file.name, holder: null, present: false };
    if (state === null) return nobody;
    // The commit refuses a damaged object, and then the caller has to have uploaded the file:
    // told that it is present, it would start again from here for ever. And one without a stored
    // SHA-256 would have to be hashed for every publish; uploaded once more it has one.
    const isIntact = async (object: ObjectRef) =>
      (await verifyObject(c, object, file, null)) === "ok";
    const { readable, other } = await findDigest(c, state, file.sha256, inScope, isIntact);
    if (readable !== null) return { name: file.name, holder: readable, present: true };
    // With another size the declaration is wrong, and R2 will refuse the upload.
    return other?.size === file.size ? { name: file.name, holder: other, present: false } : nobody;
  });
  const present = choices.filter((choice) => choice.present).map((choice) => choice.name);

  const uploadId = newUploadId(now);
  const expires = rfc3339(new Date(now.getTime() + REPOSITORY_UPLOAD_TTL_SECONDS * 1000));
  const staged: StagedPublish = {
    ...prepared,
    epoch,
    present,
    existing: Object.fromEntries(
      choices.flatMap(({ name: file, holder }) =>
        holder === null ? [] : [[file, { object: holder.object, via: holder.via }]],
      ),
    ),
  };
  // Name, version and files are also what the cron needs to recover an abandoned upload.
  await writeStagingMeta(env, uploadId, {
    eco: adapter.eco,
    name,
    version,
    files,
    manifest: manifest.native,
    repository: { ...staged },
    publishedBy: identity.project,
    createdAt: rfc3339(now),
    expires,
  });

  const config = presignConfig(env);
  const signingKey = await deriveSigningKey(config.secretAccessKey, now);
  const isPresent = new Set(present);
  const uploads = await Promise.all(
    files
      .filter((file) => !isPresent.has(file.name))
      .map(async (file): Promise<UploadTarget> => {
        const signed = await presignPut({
          ...config,
          signingKey,
          key: blobKey(adapter.eco, name, file.sha256, uploadId),
          contentLength: file.size,
          sha256Base64: sha256HexToBase64(file.sha256),
          expiresSeconds: REPOSITORY_UPLOAD_TTL_SECONDS,
          now,
        });
        return { name: file.name, putUrl: signed.url, headers: signed.headers };
      }),
  );
  return { uploadId, expires, present, uploads };
}

/**
 * Brings the package list up to date. The repository has changed already, so a failure only
 * leaves a repair marker; if not even that can be stored the error is thrown, and repeating the
 * request settles again.
 */
export async function settleOrMark(
  env: Pick<PublishEnv, "R2_BUCKET">,
  c: RepoContext,
  options: { updated: string; touch: boolean },
  publicUrl: string,
): Promise<void> {
  try {
    await settleRepositoryMeta(c, options);
  } catch (e) {
    console.error(
      `The package list entry of ${c.adapter.eco}/${c.name} was not updated:`,
      e instanceof Error ? e.message : String(e),
    );
    const time = options.touch ? { updated: options.updated } : {};
    await writeRepairMarker(env, c.adapter.eco, c.name, publicUrl, [], c.now, time);
  }
}

/** `POST /api/v1/publish/commit` for a repository; `meta` is the staging record of the caller. */
export async function commitRepository(
  env: PublishEnv,
  identity: Identity,
  adapter: Adapter,
  uploadId: string,
  meta: StagingMeta,
  now: Date,
  publicUrl: string,
): Promise<CommitResponse> {
  const { name, version, files } = meta;
  const { epoch, kind, tags, subject, root, mediaTypes, present, existing } = stagedPublish(meta);
  authorise(identity, adapter, meta, subject);
  const manifest: Manifest = {
    eco: adapter.eco,
    name,
    version,
    files,
    published: rfc3339(now),
    publishedBy: identity.project,
    yanked: false,
    native: meta.manifest,
  };
  const isPresent = new Set(present);
  const sources = new Map(
    files.map((file): [string, FileSource] => {
      const object = entryOf(existing, file.name);
      const uploaded = !isPresent.has(file.name);
      return [file.name, { uploaded, ...(object === undefined ? {} : { existing: object }) }];
    }),
  );
  const inScope = publishScope(identity, adapter, name);

  const c = repositoryContext(env.R2_BUCKET, adapter, name, now);
  await ensureState(c);
  const live = await commitGeneration(c, {
    uploadId,
    epoch,
    manifest,
    kind,
    root,
    ...(subject === undefined ? {} : { subject }),
    mediaTypes,
    sources,
    tags,
    mayReference: inScope,
    mayMoveTag: (_, holder) => inScope(holder),
  });

  await settleOrMark(env, c, { updated: live.published, touch: true }, publicUrl);
  const response: CommitResponse = {
    eco: adapter.eco,
    name,
    version,
    url: adapter.versionUrl(manifest, publicUrl),
    files: files.map((file) => ({
      name: file.name,
      url: adapter.fileUrl(manifest, file, publicUrl),
    })),
  };
  // Last, so that a repeated commit settles again unless that is certainly done. Best effort:
  // without the record a repeat finds the version live and arrives at the same response.
  try {
    await writeStagingResult(env, uploadId, {
      publishedBy: identity.project,
      committedAt: live.published,
      response: { ...response },
    });
  } catch {
    // Ignored.
  }
  return response;
}
