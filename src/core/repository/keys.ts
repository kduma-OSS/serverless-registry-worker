/**
 * The R2 keys of a repository (an ecosystem whose versions share objects; docs/spec.md, "OCI
 * module"), all of them pure functions. `<repo>` is the encoded package name:
 *
 * ```
 * <eco>/state/<repo>.json                                  the state document
 * <eco>/pkg/<repo>/<version>/<gen>.json                    a manifest generation, write-once
 * <eco>/blobs/<repo>/sha256/<hex>/<uploadId>               a blob, write-once
 * <eco>/index/<repo>/digests/<hex>/<version>/<gen>         derived: who holds a digest
 * <eco>/index/<repo>/referrers/<hex>/<version>/<gen>       derived: who refers to a subject
 * <eco>/gc/<repo>.json                                     scratch of a collection run
 * ```
 *
 * No key is ever written with a second content except the state document and the scratch file, so
 * a delete that arrives late can only hit what nothing refers to any more.
 */

import type { Eco } from "../../adapters/types";
import { decodePackageName, encodePackageName, indexKey, packagePrefix } from "../storage";

/** Where the cron keeps the repository it continues with. */
export const REPOSITORY_CURSOR_KEY = "_meta/repository-cursor.json";
/** The same for retention. */
export const RETENTION_CURSOR_KEY = "_meta/retention-cursor.json";
/** The same for the recovery of stale uploads; it names an upload. */
export const RECOVERY_CURSOR_KEY = "_meta/recovery-cursor.json";

const JSON_SUFFIX = ".json";

/** The form of `UPLOAD_ID_RE` in upload.ts. */
const UPLOAD_ID = "[0-9A-HJKMNP-TV-Z]{26}";
const RANDOM_LENGTH = 8;

const UPLOAD_ID_RE = new RegExp(`^${UPLOAD_ID}$`);
const GENERATION_RE = new RegExp(`^${UPLOAD_ID}-[0-9A-Za-z]{${RANDOM_LENGTH}}$`);
const HEX_RE = /^[0-9a-f]{64}$/;

// ---------------------------------------------------------------------------------------------
// Parts of keys
// ---------------------------------------------------------------------------------------------

/** Whether a value can be the version part of a key; the adapter's own rules are stricter. */
export function isVersionPart(value: string): boolean {
  return value !== "" && !value.includes("/");
}

/** Whether a value has the form of a generation id, `<uploadId>-<8 random>`. */
export function isGeneration(value: string): boolean {
  return GENERATION_RE.test(value);
}

function part(value: string, valid: boolean, what: string): string {
  if (!valid) throw new TypeError(`Invalid ${what}.`);
  return value;
}

const versionPart = (value: string) => part(value, isVersionPart(value), "version");
const generationPart = (value: string) => part(value, isGeneration(value), "generation");
const uploadIdPart = (value: string) => part(value, UPLOAD_ID_RE.test(value), "upload id");
const hexPart = (value: string) => part(value, HEX_RE.test(value), "SHA-256");

/**
 * A new generation id for one commit attempt of an upload. The last 8 characters of `newId()`
 * tell the attempts apart, so they must be random (as in a ULID) and `[0-9A-Za-z]`.
 */
export function newGeneration(uploadId: string, newId: () => string): string {
  return generationPart(`${uploadIdPart(uploadId)}-${newId().slice(-RANDOM_LENGTH)}`);
}

/** Whether a generation was written by a commit attempt of this upload. */
export function isGenerationOf(gen: string, uploadId: string): boolean {
  return isGeneration(gen) && gen.slice(0, -RANDOM_LENGTH - 1) === uploadId;
}

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** When an upload began, in milliseconds: the time part of its id, a ULID. */
export function uploadTime(uploadId: string): number {
  return [...uploadIdPart(uploadId).slice(0, 10)].reduce(
    (time, char) => time * 32 + CROCKFORD.indexOf(char),
    0,
  );
}

/**
 * Whether the keys of a name stand for that name. A name from a path may only be spelled like
 * the encoding of another one: `acme__api` has the keys of `acme/api`.
 */
export function isOwnKeyName(eco: Eco, name: string): boolean {
  return decodePackageName(encodePackageName(name), eco) === name;
}

// ---------------------------------------------------------------------------------------------
// Keys
// ---------------------------------------------------------------------------------------------

/** `<eco>/state/`: the state documents of all repositories. */
export function statePrefix(eco: Eco): string {
  return `${eco}/state/`;
}

/** `<eco>/state/<repo>.json`. */
export function stateKey(eco: Eco, name: string): string {
  return statePrefix(eco) + encodePackageName(name) + JSON_SUFFIX;
}

/** The repository a state document belongs to; `null` for any other key. */
export function repositoryOfStateKey(eco: Eco, key: string): string | null {
  const prefix = statePrefix(eco);
  if (!key.startsWith(prefix) || !key.endsWith(JSON_SUFFIX)) return null;
  const encoded = key.slice(prefix.length, -JSON_SUFFIX.length);
  return encoded === "" || encoded.includes("/") ? null : decodePackageName(encoded, eco);
}

/** `<eco>/pkg/<repo>/<version>/`: every generation of a version, dead ones included. */
export function generationPrefix(eco: Eco, name: string, version: string): string {
  return `${packagePrefix(eco, name)}${versionPart(version)}/`;
}

/** `<eco>/pkg/<repo>/<version>/<gen>.json`. */
export function generationKey(eco: Eco, name: string, version: string, gen: string): string {
  return generationPrefix(eco, name, version) + generationPart(gen) + JSON_SUFFIX;
}

/** `<eco>/blobs/<repo>/`. */
export function blobPrefix(eco: Eco, name: string): string {
  return `${eco}/blobs/${encodePackageName(name)}/`;
}

/** `<eco>/blobs/<repo>/sha256/<hex>/<uploadId>`. */
export function blobKey(eco: Eco, name: string, hex: string, uploadId: string): string {
  return `${blobPrefix(eco, name)}sha256/${hexPart(hex)}/${uploadIdPart(uploadId)}`;
}

/** `<eco>/index/<repo>/`: everything derived. */
export function repositoryIndexPrefix(eco: Eco, name: string): string {
  return indexKey(eco, encodePackageName(name), "");
}

/** `<eco>/index/<repo>/digests/<hex>/`: the entries of one digest. */
export function digestPrefix(eco: Eco, name: string, hex: string): string {
  return `${repositoryIndexPrefix(eco, name)}digests/${hexPart(hex)}/`;
}

/** `<eco>/index/<repo>/digests/<hex>/<version>/<gen>`. */
export function digestEntryKey(
  eco: Eco,
  name: string,
  hex: string,
  version: string,
  gen: string,
): string {
  return `${digestPrefix(eco, name, hex)}${versionPart(version)}/${generationPart(gen)}`;
}

/** `<eco>/index/<repo>/referrers/<subjectHex>/`: the entries of one subject. */
export function referrerPrefix(eco: Eco, name: string, subjectHex: string): string {
  return `${repositoryIndexPrefix(eco, name)}referrers/${hexPart(subjectHex)}/`;
}

/** `<eco>/index/<repo>/referrers/<subjectHex>/<version>/<gen>`. */
export function referrerEntryKey(
  eco: Eco,
  name: string,
  subjectHex: string,
  version: string,
  gen: string,
): string {
  return `${referrerPrefix(eco, name, subjectHex)}${versionPart(version)}/${generationPart(gen)}`;
}

/** The generation id of a key `<eco>/pkg/<repo>/<version>/<gen>.json`; `null` for other keys. */
export function generationOfKey(key: string): string | null {
  if (!key.endsWith(JSON_SUFFIX)) return null;
  const gen = key.slice(key.lastIndexOf("/") + 1, -JSON_SUFFIX.length);
  return isGeneration(gen) ? gen : null;
}

/** The version and generation an index entry of either kind belongs to; `null` if malformed. */
export function parseEntryKey(key: string): { version: string; gen: string } | null {
  const [gen = "", version = ""] = key.split("/").reverse();
  return isVersionPart(version) && isGeneration(gen) ? { version, gen } : null;
}

/** `<eco>/gc/<repo>.json`: the progress of a collection run; may be lost at any time. */
export function gcScratchKey(eco: Eco, name: string): string {
  return `${eco}/gc/${encodePackageName(name)}${JSON_SUFFIX}`;
}

// ---------------------------------------------------------------------------------------------
// Object references
// ---------------------------------------------------------------------------------------------

/**
 * An object garbage collection can remove, as the state document names it:
 * `sha256/<hex>/<uploadId>` (a blob) or `pkg/<version>/<gen>` (a manifest generation).
 */
export type ObjectRef = string;

export type ParsedObjectRef =
  | { kind: "blob"; hex: string; uploadId: string }
  | { kind: "generation"; version: string; gen: string };

/** The reference to a blob. */
export function blobRef(hex: string, uploadId: string): ObjectRef {
  return `sha256/${hexPart(hex)}/${uploadIdPart(uploadId)}`;
}

/** The reference to a manifest generation. */
export function generationRef(version: string, gen: string): ObjectRef {
  return `pkg/${versionPart(version)}/${generationPart(gen)}`;
}

/** The parts of a reference; `null` when it is not one. */
export function parseObjectRef(ref: string): ParsedObjectRef | null {
  const [space, first = "", second = "", ...rest] = ref.split("/");
  if (rest.length > 0) return null;
  if (space === "sha256" && HEX_RE.test(first) && UPLOAD_ID_RE.test(second)) {
    return { kind: "blob", hex: first, uploadId: second };
  }
  if (space === "pkg" && isVersionPart(first) && isGeneration(second)) {
    return { kind: "generation", version: first, gen: second };
  }
  return null;
}

/** When the upload an object belongs to began, in milliseconds. */
export function objectTime(ref: ObjectRef): number {
  const parsed = parseObjectRef(ref);
  if (parsed === null) throw new TypeError("Invalid object reference.");
  return uploadTime(
    parsed.kind === "blob" ? parsed.uploadId : parsed.gen.slice(0, -RANDOM_LENGTH - 1),
  );
}

/** The key of the object a reference names. */
export function objectRefKey(eco: Eco, name: string, ref: ObjectRef): string {
  const parsed = parseObjectRef(ref);
  if (parsed === null) throw new TypeError("Invalid object reference.");
  return parsed.kind === "blob"
    ? blobKey(eco, name, parsed.hex, parsed.uploadId)
    : generationKey(eco, name, parsed.version, parsed.gen);
}

/** The reverse of {@link objectRefKey}: what a listed key is; `null` when it is neither kind. */
export function objectRefOfKey(eco: Eco, name: string, key: string): ObjectRef | null {
  const blobs = blobPrefix(eco, name);
  if (key.startsWith(blobs)) {
    const ref = key.slice(blobs.length);
    return parseObjectRef(ref)?.kind === "blob" ? ref : null;
  }
  const generations = packagePrefix(eco, name);
  if (!key.startsWith(generations) || !key.endsWith(JSON_SUFFIX)) return null;
  const ref = `pkg/${key.slice(generations.length, -JSON_SUFFIX.length)}`;
  return parseObjectRef(ref)?.kind === "generation" ? ref : null;
}
