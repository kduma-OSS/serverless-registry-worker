/**
 * Publishing (see "Publishing" in docs/spec.md and docs/api.md 6.4–6.5): `init` validates a
 * declaration and hands out presigned `PUT` URLs for its files, `commit` verifies the staged
 * objects, writes the version manifest, moves the files to their final keys and rebuilds the
 * package index, `_meta/packages.json` and the ecosystem's dependency graph.
 */

import { getAdapter } from "../adapters/index";
import type {
  Adapter,
  DevPublish,
  DigestAlgorithm,
  Eco,
  Manifest,
  ManifestBuild,
  ManifestFile,
  PublishInit,
} from "../adapters/types";
import { isEco } from "../adapters/types";
import type { Env } from "../env";
import { removeVersions } from "./admin";
import { requireRole, type Identity } from "./auth";
import { appendWindowHours, devRetentionDays, maxUploadBytes, presignConfig } from "./config";
import {
  channelFromRef,
  expiredDevBuilds,
  isValidChannel,
  parseDevVersion,
  type DevVersion,
} from "./devbuild";
import { ValidationError } from "./errors";
import { devBuildOf } from "./grantVersions";
import { foldCase, isAllowed } from "./grants";
import { ownsManifest } from "./identity";
import { presignPut, sha256HexToBase64 } from "./presign";
import {
  appendFilesToManifest,
  deleteVersion,
  encodePackageName,
  headStaged,
  isManifest,
  listVersionNames,
  mayShareKeys,
  manifestExists,
  manifestKey,
  packagePrefix,
  promoteStagedWithDigests,
  readManifest,
  readStagingMeta,
  readStagingResult,
  stagingKey,
  updateJson,
  writeManifest,
  writeStagingMeta,
  writeStagingResult,
  type StagedDigests,
  type StagingMeta,
  type StagingResult,
} from "./storage";
import { deleteRepairMarker, settlePackage, writeRepairMarker } from "./settle";
import { rfc3339 } from "./time";

export type PublishEnv = Pick<
  Env,
  | "R2_BUCKET"
  | "AUTH"
  | "ECOSYSTEMS"
  | "MAX_UPLOAD_BYTES"
  | "APPEND_WINDOW_HOURS"
  | "DEV_RETENTION_DAYS"
  | "S3_ENDPOINT"
  | "S3_ACCESS_KEY_ID"
  | "S3_SECRET_ACCESS_KEY"
  | "R2_BUCKET_NAME"
>;

/** Lifetime of the presigned upload URLs: 10 minutes. */
export const UPLOAD_TTL_SECONDS = 600;

/** File names: `[A-Za-z0-9._+-]{1,255}`, not `.`/`..`, not a name the storage layout uses. */
const FILE_NAME_RE = /^[A-Za-z0-9._+-]{1,255}$/;
/** Swift manifest variants may also contain `@` (`Package@swift-5.9.swift`, docs/api.md 6.4). */
const SWIFT_FILE_NAME_RE = /^[A-Za-z0-9._+@-]{1,255}$/;
const RESERVED_FILE_NAMES = new Set([".", "..", "manifest.json", "meta.json", "result.json"]);

const SHA256_RE = /^[0-9a-f]{64}$/;

/** Upload ids: 26 characters of Crockford base32 (a ULID: 48-bit time, 80 random bits). */
export const UPLOAD_ID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** One presigned upload of the `init` response. */
export interface UploadTarget {
  name: string;
  putUrl: string;
  headers: { "content-length": string; "x-amz-checksum-sha256": string };
}

/** Response of `POST /api/v1/publish/init`. */
export interface InitResponse {
  uploadId: string;
  /** RFC 3339: when the presigned URLs stop working. */
  expires: string;
  uploads: UploadTarget[];
}

/** Response of `POST /api/v1/publish/commit`. */
export interface CommitResponse {
  eco: Eco;
  name: string;
  version: string;
  /** Native download URL of the version's archive. */
  url: string;
  /** The files committed by this upload with their native download URLs. */
  files: { name: string; url: string | null }[];
}

/** A new upload id: a ULID whose time part is `now`. */
export function newUploadId(now: Date): string {
  let time = Math.max(0, Math.floor(now.getTime()));
  let id = "";
  for (let i = 0; i < 10; i++) {
    id = CROCKFORD[time % 32] + id;
    time = Math.floor(time / 32);
  }
  for (const byte of crypto.getRandomValues(new Uint8Array(16))) id += CROCKFORD[byte & 31];
  return id;
}

function invalid(message: string): never {
  throw new ValidationError("invalid_request", message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return isRecord(value) && Object.values(value).every((v) => typeof v === "string");
}

/** Validates the `files` of an `init` body: shape, names, sizes and digests. */
export function validateFiles(value: unknown, maxBytes: number, eco?: Eco): ManifestFile[] {
  if (!Array.isArray(value) || value.length === 0) {
    invalid("`files` must be a non-empty array.");
  }
  const nameRe = eco === "swift" ? SWIFT_FILE_NAME_RE : FILE_NAME_RE;
  const names = new Set<string>();
  return value.map((item: unknown, i) => {
    if (!isRecord(item)) invalid(`files[${i}] must be an object.`);
    const { name, size, sha256, role, labels } = item;
    if (typeof name !== "string" || !nameRe.test(name) || RESERVED_FILE_NAMES.has(name)) {
      invalid(`files[${i}].name must match [A-Za-z0-9._+-]{1,255} and not be a reserved name.`);
    }
    if (names.has(name)) invalid(`File name ${name} is declared twice.`);
    names.add(name);
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 1) {
      invalid(`files[${i}].size must be a positive integer.`);
    }
    if (size > maxBytes) {
      throw new ValidationError(
        "payload_too_large",
        `File ${name} is larger than the limit of ${maxBytes} bytes.`,
      );
    }
    if (typeof sha256 !== "string" || !SHA256_RE.test(sha256)) {
      invalid(`files[${i}].sha256 must be 64 lower-case hexadecimal characters.`);
    }
    if (role !== undefined && (typeof role !== "string" || role === "")) {
      invalid(`files[${i}].role must be a non-empty string.`);
    }
    if (labels !== undefined && !isStringRecord(labels)) {
      invalid(`files[${i}].labels must be an object of strings.`);
    }
    return {
      name,
      size,
      sha256,
      ...(role === undefined ? {} : { role }),
      ...(labels === undefined ? {} : { labels }),
    };
  });
}

const COMMIT_SHA_RE = /^[0-9a-f]{40}$/;
const REPOSITORY_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const RUN_NUMBER_RE = /^\d{1,20}$/;
const MAX_REF_LENGTH = 255;
const MAX_REPOSITORY_LENGTH = 140;

/**
 * Validates the `dev` field of an `init` body (docs/api.md 6.4.2) on its own: the shapes and
 * lengths of its fields. Whether it fits the version is {@link checkDevBuild}'s business.
 */
export function parseDevField(value: unknown): DevPublish {
  if (!isRecord(value)) invalid("`dev` must be an object.");
  const { channel, sha, ref, repository, runId, runAttempt } = value;
  if (typeof channel !== "string" || !isValidChannel(channel)) {
    invalid("`dev.channel` must be a dev channel name.");
  }
  if (typeof sha !== "string" || !COMMIT_SHA_RE.test(sha)) {
    invalid("`dev.sha` must be 40 lower-case hexadecimal characters.");
  }
  const ok = (v: unknown, test: (text: string) => boolean): v is string | undefined =>
    v === undefined || (typeof v === "string" && test(v));
  // No control characters or blanks: a ref is shown in the panel and in logs of clients.
  if (!ok(ref, (t) => t.length <= MAX_REF_LENGTH && /^refs\/[\x21-\x7e]+$/.test(t))) {
    invalid(`\`dev.ref\` must start with \`refs/\` and be at most ${MAX_REF_LENGTH} characters.`);
  }
  if (!ok(repository, (t) => t.length <= MAX_REPOSITORY_LENGTH && REPOSITORY_RE.test(t))) {
    invalid(
      `\`dev.repository\` must be \`owner/repo\` of at most ${MAX_REPOSITORY_LENGTH} characters.`,
    );
  }
  if (!ok(runId, (t) => RUN_NUMBER_RE.test(t))) {
    invalid("`dev.runId` must be a decimal number of at most 20 digits.");
  }
  if (!ok(runAttempt, (t) => RUN_NUMBER_RE.test(t))) {
    invalid("`dev.runAttempt` must be a decimal number of at most 20 digits.");
  }
  return {
    channel,
    sha,
    ...(ref === undefined ? {} : { ref }),
    ...(repository === undefined ? {} : { repository }),
    ...(runId === undefined ? {} : { runId }),
    ...(runAttempt === undefined ? {} : { runAttempt }),
  };
}

/**
 * The rules tying a declaration to dev builds (docs/api.md 6.4.2); returns the parts of the dev
 * build version, or `null` for any other version. With `dev` the version must be a dev build of
 * that channel and commit and nothing is appended; without it the version must not be a dev
 * build (as sent or in its stored form), so a dev build is never published, or appended to, as an
 * ordinary version.
 */
export function checkDevBuild(
  adapter: Pick<Adapter, "eco" | "validateVersion" | "storedVersion">,
  input: Pick<PublishInit, "version" | "dev" | "append">,
): DevVersion | null {
  const { dev } = input;
  if (dev === undefined) {
    if (devBuildOf(input.version, adapter) !== null) {
      invalid(
        "This version format (`<base>-alpha.0.<channel>.<number>.g<sha>`) is reserved for dev " +
          `builds; publish one with \`sreg ${adapter.eco} publish --dev\`.`,
      );
    }
    return null;
  }
  if (input.append) invalid("Files cannot be appended to a dev build.");
  const version = parseDevVersion(input.version);
  if (version === null) {
    invalid(
      "`dev` needs a dev build version: `<base>-alpha.0.<channel>.<number>.g<sha>`, lower case.",
    );
  }
  if (version.channel !== dev.channel) {
    invalid(`\`dev.channel\` is not the channel of the version (\`${version.channel}\`).`);
  }
  if (!dev.sha.startsWith(version.sha)) {
    invalid(`\`dev.sha\` does not start with the commit of the version (\`${version.sha}\`).`);
  }
  return version;
}

function forbiddenDev(message: string): never {
  throw new ValidationError("forbidden", message);
}

/**
 * Checks a dev build against the caller and returns its provenance. For a GitHub Actions OIDC
 * credential the channel must be the one of the token's `ref` and the commit the token's `sha`
 * (`403 forbidden` otherwise, also when a claim is missing): a pull request's workflow cannot
 * publish into the channel of a branch. Its provenance is the claims, `verified`, and what the
 * client sent besides the channel and the commit is ignored. For any other credential the
 * provenance is what the client sent, not `verified`.
 */
export async function resolveBuild(
  identity: Pick<Identity, "github">,
  dev: DevPublish,
  version: DevVersion,
): Promise<ManifestBuild> {
  const run = identity.github;
  if (run === undefined) {
    return {
      channel: dev.channel,
      sha: dev.sha,
      number: version.number,
      ...(dev.ref === undefined ? {} : { ref: dev.ref }),
      ...(dev.repository === undefined ? {} : { repository: dev.repository }),
      ...(dev.runId === undefined ? {} : { runId: dev.runId }),
      ...(dev.runAttempt === undefined ? {} : { runAttempt: dev.runAttempt }),
      verified: false,
    };
  }
  if (run.ref === undefined || run.sha === undefined) {
    forbiddenDev("This GitHub token has no `ref` or `sha` claim, so it cannot publish dev builds.");
  }
  const channel = await channelFromRef(run.ref);
  if (channel === null) {
    forbiddenDev(
      "The `ref` of this GitHub token is neither a branch nor a pull request; no dev channel belongs to it.",
    );
  }
  if (channel !== dev.channel) {
    forbiddenDev(
      `The \`ref\` of this GitHub token publishes dev builds of channel \`${channel}\`, not \`${dev.channel}\`.`,
    );
  }
  if (run.sha !== dev.sha) {
    forbiddenDev("`dev.sha` is not the commit (`sha`) of this GitHub token.");
  }
  return {
    channel,
    sha: run.sha,
    number: version.number,
    ref: run.ref,
    repository: run.repository,
    ...(run.runId === undefined ? {} : { runId: run.runId }),
    ...(run.runAttempt === undefined ? {} : { runAttempt: run.runAttempt }),
    ...(run.event === undefined ? {} : { event: run.event }),
    verified: true,
  };
}

/** Validates the kernel-level fields of an `init` body (docs/api.md 6.4). */
export function parseInitBody(body: Record<string, unknown>, maxBytes: number): PublishInit {
  const { eco, name, version, files, manifest, tag, append, dev } = body;
  if (!isEco(eco)) invalid("`eco` must name a supported ecosystem.");
  if (typeof name !== "string" || name === "") invalid("`name` must be a non-empty string.");
  if (typeof version !== "string" || version === "") {
    invalid("`version` must be a non-empty string.");
  }
  if (version.includes("/")) invalid("`version` must not contain `/`.");
  const checkedFiles = validateFiles(files, maxBytes, eco);
  if (!isRecord(manifest)) invalid("`manifest` must be an object.");
  if (tag !== undefined && typeof tag !== "string") invalid("`tag` must be a string.");
  if (append !== undefined && typeof append !== "boolean") invalid("`append` must be a boolean.");
  const checkedDev = dev === undefined ? undefined : parseDevField(dev);
  return {
    eco,
    name,
    version,
    files: checkedFiles,
    manifest,
    ...(tag === undefined ? {} : { tag }),
    ...(append === true ? { append: true } : {}),
    ...(checkedDev === undefined ? {} : { dev: checkedDev }),
  };
}

function adapterFor(env: Pick<Env, "ECOSYSTEMS">, eco: Eco): Adapter {
  const adapter = getAdapter(env, eco);
  if (adapter === null) invalid(`The ${eco} ecosystem is not enabled in this registry.`);
  return adapter;
}

/**
 * The adapter's validation of the declaration, plus the version rules of the kernel. The
 * ecosystem's validator comes before the dev build rules, so a dev build of an ecosystem that
 * cannot have one is an invalid version like any other. Also returns the parts of the version
 * when the declaration is a dev build.
 */
function parseWithAdapter(
  adapter: Adapter,
  input: PublishInit,
): { parsed: Manifest; devVersion: DevVersion | null } {
  if (input.append && !adapter.supportsAppend) {
    invalid(`Files cannot be appended to ${adapter.eco} versions.`);
  }
  if (!adapter.validateVersion(input.version)) invalid(`Invalid ${adapter.eco} version.`);
  const devVersion = checkDevBuild(adapter, input);
  const parsed = adapter.parseManifest(input);
  // The stored form (NuGet normalises) must name the same build the `dev` field was checked for.
  if (devVersion !== null && parsed.version !== input.version) {
    invalid("A dev build version must be sent in its stored form.");
  }
  return { parsed, devVersion };
}

function requireGrant(
  identity: Identity,
  adapter: Adapter,
  m: Pick<Manifest, "eco" | "name" | "version">,
): void {
  if (!isAllowed(identity.grants.publish, adapter.eco, m.name, m.version, adapter)) {
    throw new ValidationError(
      "forbidden",
      `This credential may not publish ${m.name} ${m.version}.`,
    );
  }
  // A login token approved for particular versions allows nothing else (docs/api.md 2.6).
  const allowed =
    identity.scopes === undefined ||
    identity.scopes.some(
      (s) =>
        s.eco === m.eco &&
        foldCase(m.eco, s.package) === foldCase(m.eco, m.name) &&
        s.version === m.version,
    );
  if (!allowed) {
    throw new ValidationError(
      "forbidden",
      `This login token was not approved for ${m.name} ${m.version}.`,
    );
  }
}

/**
 * Checks that files may still be added to a version (docs/api.md 6.4.1): it is not yanked and
 * was published within `APPEND_WINDOW_HOURS` (`409 version_closed`) and has none of the names
 * (`409 file_exists`). Returns the existing manifest, or `null` when the version does not
 * exist yet: an append to a new version is a normal publish.
 */
async function checkAppend(env: PublishEnv, m: Manifest, now: Date): Promise<Manifest | null> {
  const existing = await readManifest(env, m.eco, m.name, m.version);
  if (existing === null) return null;
  if (existing.yanked) {
    throw new ValidationError("version_closed", "Files cannot be added to a yanked version.");
  }
  const published = Date.parse(existing.published);
  const windowMs = appendWindowHours(env) * 60 * 60 * 1000;
  if (Number.isNaN(published) || published + windowMs < now.getTime()) {
    throw new ValidationError(
      "version_closed",
      `Files can only be added within ${appendWindowHours(env)} hours of publishing.`,
    );
  }
  const taken = new Set(existing.files.map((f) => f.name));
  const clash = m.files.find((f) => taken.has(f.name));
  if (clash !== undefined) {
    throw new ValidationError("file_exists", `File ${clash.name} already exists.`);
  }
  return existing;
}

/**
 * Refuses a name whose storage keys hold another package's manifests. `/` becomes `__` in a
 * key, so `@a/b__c` and `@a__b/c` share theirs. Only an encoded name in which `__` occurs at
 * more than one position can be decoded in more than one way (see `mayShareKeys`); every
 * other name owns its keys, and ecosystems whose names have no `/` are not encoded at all,
 * so only the names that can collide pay for the listing and the reads.
 *
 * Every manifest under the prefix is looked at, and a single one that does not belong to the
 * name refuses it: legacy data may hold both packages, and the outcome must not depend on which
 * version key sorts first. A body that is not JSON is skipped; one that cannot be read fails the
 * check (like `readJson`) instead of letting it pass.
 */
async function checkKeysUnshared(env: PublishEnv, m: Manifest): Promise<void> {
  if (!mayShareKeys(m.eco, encodePackageName(m.name))) return;
  const prefix = packagePrefix(m.eco, m.name);
  let cursor: string | undefined;
  do {
    const page = await env.R2_BUCKET.list({ prefix, ...(cursor === undefined ? {} : { cursor }) });
    for (const { key } of page.objects) {
      const rest = key.slice(prefix.length).split("/");
      if (rest.length !== 2 || rest[1] !== "manifest.json") continue;
      const object = await env.R2_BUCKET.get(key);
      if (object === null) continue;
      const text = await object.text();
      let value: unknown;
      try {
        value = JSON.parse(text);
      } catch {
        continue;
      }
      if (isManifest(value) && !ownsManifest(adapterFor(env, m.eco), m.name, value)) {
        throw new ValidationError(
          "invalid_request",
          "This name shares its storage keys with another package; publish under another name.",
        );
      }
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor !== undefined);
}

/**
 * `POST /api/v1/publish/init`: validates the declaration, checks the `publish` grant and
 * immutability, stores the declaration in staging and presigns one `PUT` per file.
 */
export async function init(
  env: PublishEnv,
  identity: Identity,
  body: Record<string, unknown>,
  now: Date,
): Promise<InitResponse> {
  requireRole(identity, "publish");
  const input = parseInitBody(body, maxUploadBytes(env));
  const adapter = adapterFor(env, input.eco);
  const { parsed, devVersion } = parseWithAdapter(adapter, input);
  requireGrant(identity, adapter, parsed);
  const build =
    input.dev === undefined || devVersion === null
      ? undefined
      : await resolveBuild(identity, input.dev, devVersion);
  await checkKeysUnshared(env, parsed);
  if (input.append) await checkAppend(env, parsed, now);
  else if (await manifestExists(env, parsed.eco, parsed.name, parsed.version)) {
    throw new ValidationError("version_exists");
  }

  const config = presignConfig(env);
  const uploadId = newUploadId(now);
  const uploads = await Promise.all(
    parsed.files.map(async (file): Promise<UploadTarget> => {
      const signed = await presignPut({
        ...config,
        key: stagingKey(uploadId, file.name),
        contentLength: file.size,
        sha256Base64: sha256HexToBase64(file.sha256),
        expiresSeconds: UPLOAD_TTL_SECONDS,
        now,
      });
      return { name: file.name, putUrl: signed.url, headers: signed.headers };
    }),
  );
  const expires = new Date(now.getTime() + UPLOAD_TTL_SECONDS * 1000);
  // The declaration as sent: `commit` validates it again with the adapter, which may normalise
  // the name and version (NuGet) and checks them against `manifest`.
  const meta: StagingMeta = {
    eco: parsed.eco,
    name: input.name,
    version: input.version,
    files: parsed.files,
    manifest: input.manifest,
    ...(input.tag === undefined ? {} : { tag: input.tag }),
    ...(input.append ? { append: true } : {}),
    ...(adapter.digests !== undefined && adapter.digests.length > 0
      ? { digests: [...adapter.digests] }
      : {}),
    ...(input.dev === undefined || build === undefined ? {} : { dev: input.dev, build }),
    publishedBy: identity.project,
    createdAt: rfc3339(now),
    expires: rfc3339(expires),
  };
  await writeStagingMeta(env, uploadId, meta);
  return { uploadId, expires: rfc3339(expires), uploads };
}

function toHex(buffer: ArrayBuffer): string {
  return [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** `head()` of every staged file against the declaration. */
async function verifyStaged(
  env: PublishEnv,
  uploadId: string,
  files: readonly ManifestFile[],
): Promise<void> {
  const heads = await Promise.all(files.map((f) => headStaged(env, uploadId, f.name)));
  files.forEach((file, i) => {
    const head = heads[i];
    if (head === null || head === undefined) {
      throw new ValidationError("upload_incomplete", `File ${file.name} has not been uploaded.`);
    }
    const sha = head.checksums.sha256;
    if (head.size !== file.size || (sha !== undefined && toHex(sha) !== file.sha256)) {
      throw new ValidationError(
        "upload_mismatch",
        `The uploaded ${file.name} does not match its declared size or SHA-256.`,
      );
    }
  });
}

/**
 * Moves the staged files to their final keys; R2 verifies the declared SHA-256. Computes the
 * extra `digests` on the way and returns them by file name (only for files that got any).
 */
async function promoteFiles(
  env: PublishEnv,
  adapter: Adapter,
  uploadId: string,
  m: Manifest,
  files: readonly ManifestFile[],
  digests: readonly DigestAlgorithm[],
): Promise<Map<string, StagedDigests>> {
  const computed = new Map<string, StagedDigests>();
  for (const file of files) {
    let promoted: Awaited<ReturnType<typeof promoteStagedWithDigests>>;
    try {
      promoted = await promoteStagedWithDigests(
        env,
        uploadId,
        file.name,
        adapter.fileKey(m, file),
        { sha256: file.sha256, digests },
      );
    } catch {
      throw new ValidationError(
        "upload_mismatch",
        `The uploaded ${file.name} does not match its declared SHA-256.`,
      );
    }
    if (promoted === null) {
      throw new ValidationError("upload_incomplete", `File ${file.name} has not been uploaded.`);
    }
    if (Object.keys(promoted.digests).length > 0)
      computed.set(file.name, { sha256: file.sha256, digests: promoted.digests });
  }
  return computed;
}

/**
 * Stores the digests computed while promoting in the version manifest; returns it. A file gets
 * its digests only when its SHA-256 is the one they were computed from: a resume may meet a
 * manifest of a republished version. With `fillOnly` (a resume) the digests the manifest
 * already has win and only missing ones are added.
 */
async function recordDigests(
  env: PublishEnv,
  m: Manifest,
  computed: ReadonlyMap<string, StagedDigests>,
  fillOnly = false,
): Promise<Manifest> {
  if (computed.size === 0) return m;
  return updateJson<Manifest>(
    env,
    manifestKey(m.eco, m.name, m.version),
    (current) => {
      if (current === null) throw new ValidationError("not_found");
      const files = current.files.map((f) => {
        const staged = computed.get(f.name);
        if (staged === undefined || staged.sha256 !== f.sha256) return f;
        const digests = staged.digests;
        if (!fillOnly) return { ...f, digests };
        const missing = Object.keys(digests).some((a) => f.digests?.[a] === undefined);
        return missing ? { ...f, digests: { ...digests, ...f.digests } } : f;
      });
      return { ...current, files };
    },
    { isValid: isManifest },
  );
}

/** Runs a best-effort write: a failure is ignored; tells whether it succeeded. */
async function tryWrite(write: () => Promise<unknown>): Promise<boolean> {
  try {
    await write();
    return true;
  } catch {
    // Best effort: the caller has another way to finish the job.
    return false;
  }
}

/** Removes appended file names again after a failed append (best effort). */
async function revertAppend(env: PublishEnv, m: Manifest, files: readonly ManifestFile[]) {
  const names = new Set(files.map((f) => f.name));
  await updateJson<Manifest>(
    env,
    manifestKey(m.eco, m.name, m.version),
    (current) => {
      if (current === null) throw new ValidationError("not_found");
      return { ...current, files: current.files.filter((f) => !names.has(f.name)) };
    },
    { isValid: isManifest },
  );
}

/** What the retention of dev builds did before the rebuild of a commit. */
interface Expired {
  /** Whether versions were deleted, or may have been (a failure, an earlier attempt). */
  removed: boolean;
  /** The index file keys of the deleted versions. */
  indexKeys: string[];
  /** The repair marker that precedes the deletes, to drop once the rebuild succeeded. */
  markerKey?: string | undefined;
}

const NOTHING_EXPIRED: Expired = { removed: false, indexKeys: [] };

/**
 * The retention of dev builds (see "Dev builds" in docs/spec.md), run by the commit of a dev
 * build before its rebuild: deletes the dev builds of the package, of every dev channel, that
 * {@link expiredDevBuilds} names at `now`, never the version committed. Only the manifests of
 * the dev builds are read. It is a system action: no `delete` grant is consulted.
 *
 * Never throws, since the version is stored and its publication must not depend on old builds:
 * - a failure to list or read the builds deletes nothing and is dropped; the next commit of a
 *   dev build of the package selects again;
 * - a failure while deleting may have removed some builds. `removeVersions` wrote a repair
 *   marker before the first delete (and tries to leave a fresh one), and `removed` makes the
 *   rebuild of this commit cover whatever is gone. What is left expires at a later commit.
 * Nothing is logged: the builds are found again, and the marker records the package.
 *
 * `resumed` is a commit finished by a retry: the attempt before it may have deleted builds and
 * failed in its rebuild, so the result says `removed` even when nothing is left to delete, and
 * the retry clears their entries of the dependency graph without waiting for the repair.
 */
async function expireDevBuilds(
  env: PublishEnv,
  adapter: Adapter,
  manifest: Manifest,
  publicUrl: string,
  now: Date,
  resumed: boolean,
): Promise<Expired> {
  const days = devRetentionDays(env);
  if (days === 0 || parseDevVersion(manifest.version) === null) return NOTHING_EXPIRED;
  const nothing: Expired = resumed ? { removed: true, indexKeys: [] } : NOTHING_EXPIRED;
  const { eco, name } = manifest;
  let victims: Manifest[];
  try {
    const others = (await listVersionNames(env, eco, name)).filter(
      (version) => version !== manifest.version && parseDevVersion(version) !== null,
    );
    if (others.length === 0) return nothing;
    const read = await Promise.all(others.map((version) => readManifest(env, eco, name, version)));
    // The prefix may hold another package's versions (`@a/b__c`, `@a__b/c`): those are not ours.
    const builds = read.filter((m): m is Manifest => m !== null && ownsManifest(adapter, name, m));
    // The committed build takes part, so that an older build of its channel is not the newest.
    const expired = new Set(expiredDevBuilds([manifest, ...builds], now, days));
    victims = builds.filter((m) => expired.has(m.version));
  } catch {
    return nothing;
  }
  if (victims.length === 0) return nothing;
  try {
    const removed = await removeVersions(env, adapter, name, victims, publicUrl, now);
    return { removed: true, indexKeys: removed.indexKeys, markerKey: removed.markerKey };
  } catch {
    return {
      removed: true,
      indexKeys: victims.flatMap((m) => indexKeysOf(adapter, m, publicUrl)),
    };
  }
}

/**
 * The rebuild of a commit. With `expired.removed` it also covers the dev builds the retention
 * deleted: the whole package's entries of the dependency graph are replaced instead of the
 * committed version's alone, and the marker that preceded the deletes is dropped afterwards.
 */
async function settleCommitted(
  env: PublishEnv,
  adapter: Adapter,
  manifest: Manifest,
  publicUrl: string,
  now: Date,
  expired: Expired = NOTHING_EXPIRED,
): Promise<void> {
  await settlePackage(env, adapter, manifest.name, { publicUrl }, now, {
    target: { version: manifest.version },
    deps: expired.removed ? "all" : "target",
    touch: true,
    indexKeys: [...indexKeysOf(adapter, manifest, publicUrl), ...expired.indexKeys],
    // The manifest is written: a failed rebuild must always leave a marker, because a refused
    // retry (4xx) is not repeated by the CLI and the repair is then the only recovery.
    marker: "always",
  });
  const { markerKey } = expired;
  if (markerKey !== undefined) await tryWrite(() => deleteRepairMarker(env, markerKey));
}

function indexKeysOf(adapter: Adapter, manifest: Manifest, publicUrl: string): string[] {
  return adapter.buildIndex(manifest.name, [manifest], { publicUrl }).map((f) => f.key);
}

/**
 * Undoes the manifest write of a commit whose promotion failed, then rebuilds: a rebuild that
 * ran while the manifest existed (a delete, a reindex, a yank, another publish) may have
 * indexed it. When the rollback itself fails nothing is rebuilt, since that would index the
 * orphaned manifest; the original error is reported either way.
 */
async function rollbackAndSettle(
  env: PublishEnv,
  adapter: Adapter,
  manifest: Manifest,
  publicUrl: string,
  now: Date,
  rollback: () => Promise<unknown>,
  err: unknown,
): Promise<never> {
  try {
    await rollback();
  } catch {
    throw err;
  }
  try {
    await settlePackage(env, adapter, manifest.name, { publicUrl }, now, {
      target: { version: manifest.version },
      deps: "target",
      // A failed publication is not a change of the package.
      touch: false,
      indexKeys: indexKeysOf(adapter, manifest, publicUrl),
      marker: "always",
    });
  } catch {
    // A repair marker was left; the original error is the one to report.
  }
  throw err;
}

/** The final form of a pending result: the same record without the digests and the flag. */
function settledResult(pending: StagingResult): StagingResult {
  return {
    publishedBy: pending.publishedBy,
    committedAt: pending.committedAt,
    response: pending.response,
  };
}

/**
 * The tail of a commit whose files are promoted and whose pending result is `pending`: records
 * the digests in the manifest, rebuilds the derived state and marks the result settled
 * (best effort: a failure leaves a stored result pending, so a retry replays it); tells whether
 * the settled result was stored. `manifest` is `null` when the version is gone, which is also
 * what a delete racing the digest write amounts to: the settle then removes what is derived
 * from it. A failed digest write leaves a repair marker with `markOnDigestFailure`, so the
 * version is indexed (without the digests) even when no retry comes.
 */
async function finishCommit(
  env: PublishEnv,
  adapter: Adapter,
  uploadId: string,
  pending: StagingResult,
  manifest: Manifest | null,
  where: { name: string; version: string },
  computed: ReadonlyMap<string, StagedDigests>,
  mode: { fillOnly: boolean; markOnDigestFailure: boolean },
  now: Date,
  publicUrl: string,
): Promise<boolean> {
  if (manifest !== null) {
    const stored = manifest;
    try {
      manifest = await recordDigests(env, stored, computed, mode.fillOnly);
    } catch (err) {
      if (err instanceof ValidationError && err.code === "not_found") {
        // Deleted between the promotion (or the read) and the update: handled as deleted.
        manifest = null;
      } else {
        if (mode.markOnDigestFailure) {
          await tryWrite(() =>
            writeRepairMarker(
              env,
              stored.eco,
              stored.name,
              publicUrl,
              indexKeysOf(adapter, stored, publicUrl),
              now,
              { updated: rfc3339(now) },
            ),
          );
        }
        throw err;
      }
    }
  }
  if (manifest !== null) {
    // Before the rebuild, so that one rebuild covers the new version and the expired builds;
    // here rather than in `commit`, so that a resumed commit finishes an interrupted retention.
    const expired = await expireDevBuilds(env, adapter, manifest, publicUrl, now, mode.fillOnly);
    await settleCommitted(env, adapter, manifest, publicUrl, now, expired);
  } else {
    await settlePackage(env, adapter, where.name, { publicUrl }, now, {
      target: { version: where.version },
      deps: "target",
      // The delete advanced `updated`; removing what is left of it must not bump it again.
      touch: false,
      marker: "always",
    });
  }
  return tryWrite(() => writeStagingResult(env, uploadId, settledResult(pending)));
}

/**
 * Checks a stored, still pending result against the current state before its rebuild is
 * resumed: the same grant and login scopes the normal commit enforces, and an enabled
 * ecosystem. Nothing is written; the result stays pending on any error.
 */
function checkResume(
  env: PublishEnv,
  identity: Identity,
  done: StagingResult,
): { adapter: Adapter; name: string; version: string } {
  const { eco, name, version } = done.response;
  if (!isEco(eco) || typeof name !== "string" || typeof version !== "string") {
    throw new ValidationError("internal_error", "The stored result of this upload is damaged.");
  }
  const adapter = adapterFor(env, eco);
  requireGrant(identity, adapter, { eco, name, version });
  return { adapter, name, version };
}

/**
 * `POST /api/v1/publish/commit`: verifies the staged files against the `init` declaration,
 * writes the manifest (or appends the files to it), moves the files, rebuilds the index and
 * `_meta/packages.json`, and records the response so a retry returns it again.
 */
export async function commit(
  env: PublishEnv,
  identity: Identity,
  body: Record<string, unknown>,
  now: Date,
  publicUrl: string,
): Promise<CommitResponse> {
  requireRole(identity, "publish");
  const { uploadId } = body;
  if (typeof uploadId !== "string" || uploadId === "") invalid("`uploadId` must be a string.");
  const unknown = () => new ValidationError("not_found", "Unknown upload.");
  if (!UPLOAD_ID_RE.test(uploadId)) throw unknown();

  const done = await readStagingResult(env, uploadId);
  if (done !== null) {
    if (done.publishedBy !== identity.project) throw unknown();
    if (done.settled === false) {
      const { adapter, name, version } = checkResume(env, identity, done);
      // The digests only fill in what the manifest lacks: it may have been deleted and
      // republished, or had digests merged by `backfill-digests`, since.
      await finishCommit(
        env,
        adapter,
        uploadId,
        done,
        await readManifest(env, adapter.eco, name, version),
        { name, version },
        new Map(Object.entries(done.digests ?? {})),
        { fillOnly: true, markOnDigestFailure: false },
        now,
        publicUrl,
      );
    }
    return done.response as unknown as CommitResponse;
  }
  const meta = await readStagingMeta(env, uploadId);
  if (meta === null || meta.publishedBy !== identity.project) throw unknown();
  const adapter = getAdapter(env, meta.eco);
  if (adapter === null) throw unknown();

  const { parsed, devVersion } = parseWithAdapter(adapter, {
    eco: meta.eco,
    name: meta.name,
    version: meta.version,
    files: meta.files,
    manifest: meta.manifest,
    ...(meta.tag === undefined ? {} : { tag: meta.tag }),
    ...(meta.append ? { append: true } : {}),
    // Checked again as a body would be: the stored declaration is not trusted more than one.
    ...(meta.dev === undefined ? {} : { dev: parseDevField(meta.dev) }),
  });
  requireGrant(identity, adapter, parsed);
  // The caller of `commit` is held to the same channel rule as the caller of `init`. What goes
  // into the manifest is the provenance resolved at `init`, when the files were declared: a
  // `commit` by another secret of the credential neither gains nor loses `verified`.
  let build: ManifestBuild | undefined;
  if (meta.dev !== undefined && devVersion !== null) {
    await resolveBuild(identity, meta.dev, devVersion);
    build = meta.build;
    if (
      build === undefined ||
      build.channel !== meta.dev.channel ||
      build.sha !== meta.dev.sha ||
      build.number !== devVersion.number
    ) {
      throw new ValidationError(
        "internal_error",
        "The stored declaration of this upload is damaged.",
      );
    }
  }
  const existing = meta.append ? await checkAppend(env, parsed, now) : null;
  if (!meta.append && (await manifestExists(env, parsed.eco, parsed.name, parsed.version))) {
    throw new ValidationError("version_exists");
  }
  await verifyStaged(env, uploadId, parsed.files);

  const digests = meta.digests ?? [];
  let manifest: Manifest | null = null;
  let computed = new Map<string, StagedDigests>();
  if (existing === null) {
    const fresh: Manifest = {
      ...parsed,
      published: rfc3339(now),
      publishedBy: identity.project,
      yanked: false,
    };
    // The kernel owns `build`: whatever an adapter may have left there does not survive.
    delete fresh.build;
    if (build !== undefined) fresh.build = build;
    // `init` checked this too, but another package may have taken the shared keys since (or
    // the upload outlived the check). Like the check at `init`, it refuses the name as soon as
    // any manifest under the prefix belongs to another package.
    if (!meta.append) await checkKeysUnshared(env, parsed);
    try {
      await writeManifest(env, fresh);
      manifest = fresh;
    } catch (err) {
      // A parallel append (another job of the same CI matrix) published the version first.
      const raced = err instanceof ValidationError && err.code === "version_exists";
      if (!meta.append || !raced) throw err;
      if ((await checkAppend(env, parsed, now)) === null) throw err;
    }
    if (manifest !== null) {
      try {
        computed = await promoteFiles(env, adapter, uploadId, manifest, parsed.files, digests);
      } catch (err) {
        const failed = manifest;
        return rollbackAndSettle(
          env,
          adapter,
          failed,
          publicUrl,
          now,
          () => deleteVersion(env, failed.eco, failed.name, failed.version),
          err,
        );
      }
    }
  }
  if (manifest === null) {
    manifest = await appendFilesToManifest(
      env,
      parsed.eco,
      parsed.name,
      parsed.version,
      parsed.files,
    );
    try {
      computed = await promoteFiles(env, adapter, uploadId, manifest, parsed.files, digests);
    } catch (err) {
      const failed = manifest;
      return rollbackAndSettle(
        env,
        adapter,
        failed,
        publicUrl,
        now,
        () => revertAppend(env, failed, parsed.files),
        err,
      );
    }
  }
  // The files are promoted: the version is stored. From here on a failure must leave either a
  // result a retry can finish or a repair marker. The response does not depend on the digests.
  const promoted: Manifest = manifest;
  const response: CommitResponse = {
    eco: manifest.eco,
    name: manifest.name,
    version: manifest.version,
    url: adapter.versionUrl(promoted, publicUrl),
    files: parsed.files.map((f) => ({
      name: f.name,
      url: adapter.fileUrl(promoted, f, publicUrl),
    })),
  };
  // The result is stored before the derived state is rebuilt, marked unsettled and carrying the
  // digests not yet in the manifest: a retry finds the manifest stored and finishes the job
  // instead of answering `version_exists`.
  const pending: StagingResult = {
    publishedBy: identity.project,
    committedAt: rfc3339(now),
    response: { ...response },
    settled: false,
    ...(computed.size > 0 ? { digests: Object.fromEntries(computed) } : {}),
  };
  const recorded = await tryWrite(() => writeStagingResult(env, uploadId, pending));
  let settled: boolean;
  try {
    settled = await finishCommit(
      env,
      adapter,
      uploadId,
      pending,
      promoted,
      { name: promoted.name, version: promoted.version },
      computed,
      { fillOnly: false, markOnDigestFailure: true },
      now,
      publicUrl,
    );
  } catch (err) {
    // Nothing recorded yet: a retry would be refused (`version_exists`, `file_exists`,
    // `version_closed`) although the version is stored, so try once more, when a transient
    // error has usually passed.
    if (!recorded) await tryWrite(() => writeStagingResult(env, uploadId, pending));
    throw err;
  }
  // The rebuild succeeded but nothing was stored at all: record the settled result once more.
  if (!recorded && !settled) {
    await tryWrite(() => writeStagingResult(env, uploadId, settledResult(pending)));
  }
  return response;
}
