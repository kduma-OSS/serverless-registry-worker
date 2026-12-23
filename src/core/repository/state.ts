/**
 * The state document of a repository, `<eco>/state/<repo>.json`: which versions are live, their
 * manual tags, and the bookkeeping of garbage collection. It is the single commit point of a
 * repository – every change is one conditional write of this document – and durable data: the
 * membership of a version, its yank and the manual tags exist nowhere else.
 */

import type { Adapter, VersionKind } from "../../adapters/types";
import { ValidationError } from "../errors";
import { parseTimestamp, rfc3339 } from "../time";
import { isGeneration, isVersionPart, type ObjectRef, parseObjectRef, stateKey } from "./keys";

// ---------------------------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------------------------

/** What the functions of `core/repository/` work with; every effect is injected. */
export interface RepoContext {
  bucket: R2Bucket;
  adapter: Adapter;
  /** The repository's package name. */
  name: string;
  now: Date;
  /** A new id of at least 8 characters `[0-9A-Za-z]`, the last 8 of them random (a ULID). */
  newId(): string;
  sleep(ms: number): Promise<void>;
  /** How many R2 calls may run at once; 1 in the model tests. */
  concurrency: number;
}

export type { VersionKind };

export interface LiveVersion {
  /** The commit attempt whose manifest is the live one. */
  readonly gen: string;
  readonly kind: VersionKind;
  /** Digest (`sha256:<hex>`), media type and size of the root manifest. */
  readonly digest: string;
  readonly mediaType: string;
  readonly size: number;
  readonly published: string;
  /**
   * When the version lost its last manual tag, or a recovery could not tell whether it had one.
   * Missing while it has a tag, and for a version that never had one.
   */
  readonly released?: string;
  readonly yanked?: true;
  /** Digest of the manifest a referrer refers to. */
  readonly subject?: string;
}

export interface ManualTag {
  readonly version: string;
  readonly digest: string;
}

/**
 * A state document. Always immutable: the objects {@link readState} returns are frozen and shared
 * by the requests of an isolate. Their records have no prototype, because `constructor` and
 * `__proto__` are valid version and tag names; use {@link entryOf}, {@link withEntry} and
 * {@link withoutEntry} rather than indexing or spreading them.
 */
export interface RepositoryState {
  readonly format: 1;
  /** Random, set at creation and at every reset, so that no two histories share an etag. */
  readonly epoch: string;
  /** Counts the writes; {@link mutateState} sets it. */
  readonly revision: number;
  /** The revision of the last write that removed anything from `condemned`. */
  readonly swept: number;
  readonly versions: Readonly<Record<string, LiveVersion>>;
  readonly tags: Readonly<Record<string, ManualTag>>;
  /** Objects that may be unreferenced, with the revision that last added them. */
  readonly candidates: Readonly<Record<ObjectRef, number>>;
  /** Objects that are being deleted; nothing may refer to them again. */
  readonly condemned: readonly ObjectRef[];
  /** A package delete in progress; it blocks every other write. */
  readonly purge?: { readonly id: string };
}

/**
 * Candidates after which nothing adds more that can wait: a full scan, a prune and the recovery
 * of an upload pause until collection has caught up, since every request reads the document. The
 * few of a commit or a delete are always recorded, for otherwise they would be lost.
 */
export const MAX_CANDIDATES = 10_000;

/** What a plan decides: a new document, or to leave the stored one alone. */
export type Plan<T> = { write: RepositoryState; result: T } | { keep: T };

/** The stored document is not a valid state document. It is never repaired silently. */
export class MalformedStateError extends Error {
  constructor(path: string, reason: string) {
    super(`Malformed repository state: ${path === "" ? "document" : path} ${reason}.`);
    this.name = "MalformedStateError";
  }
}

/**
 * A state write failed without a definite answer: it may have been applied, or may still be.
 * `baseEtag` is the etag the write was conditional on (`null`: on there being no document). Once
 * the stored etag differs from it, the write can no longer be applied later, so what the document
 * then says about it is final. While it is unchanged nothing is known.
 */
export class AmbiguousWriteError extends Error {
  constructor(
    readonly baseEtag: string | null,
    cause: unknown,
  ) {
    super("The outcome of a repository state write is unknown.", { cause });
    this.name = "AmbiguousWriteError";
  }
}

// ---------------------------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------------------------

/** The document of a repository without versions; `epoch` is a new random id. */
export function emptyState(epoch: string): RepositoryState {
  return {
    format: 1,
    epoch,
    revision: 0,
    swept: 0,
    versions: record([]),
    tags: record([]),
    candidates: record([]),
    condemned: [],
  };
}

/**
 * The revision that a write planned on this state will have: the value for new `candidates` and
 * for `swept`.
 */
export function nextRevision(state: RepositoryState | null): number {
  return (state?.revision ?? 0) + 1;
}

/** Whether the document has work left for garbage collection or an interrupted delete. */
export function hasPendingWork(state: RepositoryState): boolean {
  return (
    state.purge !== undefined ||
    state.condemned.length > 0 ||
    Object.keys(state.candidates).length > 0
  );
}

/** Tells the operator that a write has put more candidates than {@link MAX_CANDIDATES}. */
function warnOfCandidates(
  c: RepoContext,
  before: RepositoryState | null,
  after: RepositoryState,
): void {
  const candidates = Object.keys(after.candidates).length;
  if (candidates <= MAX_CANDIDATES) return;
  if (candidates <= Object.keys(before?.candidates ?? {}).length) return;
  warn(c, "repository_candidates_over_limit", { candidates, limit: MAX_CANDIDATES });
}

/** A structured line in the log of the Worker, about a repository that needs attention. */
export function warn(c: RepoContext, event: string, details: Record<string, unknown>): void {
  console.warn(JSON.stringify({ event, repository: `${c.adapter.eco}/${c.name}`, ...details }));
}

/** Refuses a change while the whole repository is being deleted. */
export function checkNotPurging(state: RepositoryState | null): void {
  if (state?.purge !== undefined) {
    throw new ValidationError("rate_limited", "The repository is being deleted; try again later.");
  }
}

/** A record without a prototype, so that no key is ever inherited. */
export function record<T>(entries: Iterable<readonly [string, T]>): Record<string, T> {
  const result = Object.create(null) as Record<string, T>;
  for (const [key, value] of entries) result[key] = value;
  return result;
}

/** The own entry of a record, e.g. a version of `state.versions`. */
export function entryOf<T>(from: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(from, key) ? from[key] : undefined;
}

/** A copy of a record with one entry added or replaced. */
export function withEntry<T>(
  from: Readonly<Record<string, T>>,
  key: string,
  value: T,
): Record<string, T> {
  return withEntries(from, [key], value);
}

/** A copy of a record in which all of the keys have the same value. */
export function withEntries<T>(
  from: Readonly<Record<string, T>>,
  keys: readonly string[],
  value: T,
): Record<string, T> {
  const result = record(Object.entries(from));
  for (const key of keys) result[key] = value;
  return result;
}

/** A copy of a record without some keys. */
export function withoutEntry<T>(
  from: Readonly<Record<string, T>>,
  ...keys: string[]
): Record<string, T> {
  const removed = new Set(keys);
  return record(Object.entries(from).filter(([key]) => !removed.has(key)));
}

/**
 * The document with other manual tags. A version that loses its last tag by that is `released`
 * now, and one that gets a tag no longer is. Every change of `tags` goes through here, except
 * that of a delete, which removes the version as well.
 */
export function withTags(
  state: RepositoryState,
  tags: RepositoryState["tags"],
  now: Date,
): RepositoryState {
  const holders = (of: RepositoryState["tags"]) =>
    new Set(Object.values(of).map(({ version }) => version));
  const after = holders(tags);
  const versions = record(Object.entries(state.versions));
  for (const version of holders(state.tags)) {
    const live = versions[version];
    if (live !== undefined && !after.has(version)) {
      versions[version] = { ...live, released: rfc3339(now) };
    }
  }
  for (const version of after) {
    const live = versions[version];
    if (live?.released === undefined) continue;
    const tagged: Omit<LiveVersion, "released"> & { released?: string } = { ...live };
    delete tagged.released;
    versions[version] = tagged;
  }
  return { ...state, tags, versions };
}

// ---------------------------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------------------------

type Fields = Record<string, unknown>;

const KINDS: ReadonlySet<unknown> = new Set<VersionKind>(["image", "untagged", "referrer"]);
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;

export function isVersionKind(value: unknown): value is VersionKind {
  return KINDS.has(value);
}

/** Whether a value has the form `sha256:<64 hex>`. */
export function isDigest(value: unknown): value is string {
  return typeof value === "string" && DIGEST_RE.test(value);
}

function malformed(path: string, reason: string): never {
  throw new MalformedStateError(path, reason);
}

/** An object with all of the `required` fields and none outside `required` and `optional`. */
function fields(
  value: unknown,
  path: string,
  required: readonly string[],
  optional: readonly string[] = [],
): Fields {
  const object = anyRecord(value, path);
  for (const key of required) {
    if (!Object.hasOwn(object, key)) malformed(path, `has no field ${key}`);
  }
  // Unknown fields would be lost by the next write, so they are not ignored.
  for (const key of Object.keys(object)) {
    if (!required.includes(key) && !optional.includes(key)) {
      malformed(path, `has the unknown field ${JSON.stringify(key)}`);
    }
  }
  return object;
}

function anyRecord(value: unknown, path: string): Fields {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return malformed(path, "is not an object");
  }
  return value as Fields;
}

function text(value: unknown, path: string): string {
  return typeof value === "string" && value !== "" ? value : malformed(path, "is not a string");
}

function digest(value: unknown, path: string): string {
  return isDigest(value) ? value : malformed(path, "is not a SHA-256 digest");
}

function integer(value: unknown, path: string, min: number, max: number): number {
  return Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= max
    ? (value as number)
    : malformed(path, "is not an integer in range");
}

function objectRef(value: unknown, path: string): ObjectRef {
  return typeof value === "string" && parseObjectRef(value) !== null
    ? value
    : malformed(path, "is not an object reference");
}

function parseRecord<T>(
  value: unknown,
  path: string,
  parse: (key: string, value: unknown, path: string) => T,
): Readonly<Record<string, T>> {
  const entries = Object.entries(anyRecord(value, path));
  return Object.freeze(
    record(entries.map(([key, v]) => [key, parse(key, v, `${path}[${JSON.stringify(key)}]`)])),
  );
}

function isTimestamp(value: unknown): value is string {
  return typeof value === "string" && parseTimestamp(value) !== null;
}

function parseVersion(version: string, value: unknown, path: string): LiveVersion {
  if (!isVersionPart(version)) malformed(path, "is not named like a version");
  const v = fields(
    value,
    path,
    ["gen", "kind", "digest", "mediaType", "size", "published"],
    ["released", "yanked", "subject"],
  );
  if (typeof v.gen !== "string" || !isGeneration(v.gen)) {
    return malformed(`${path}.gen`, "is not a generation");
  }
  if (!KINDS.has(v.kind)) malformed(`${path}.kind`, "is not a known kind");
  if (!isTimestamp(v.published)) {
    return malformed(`${path}.published`, "is not a timestamp");
  }
  if (Object.hasOwn(v, "released") && !isTimestamp(v.released)) {
    return malformed(`${path}.released`, "is not a timestamp");
  }
  if (Object.hasOwn(v, "yanked") && v.yanked !== true) malformed(`${path}.yanked`, "is not true");
  return Object.freeze({
    gen: v.gen,
    kind: v.kind as VersionKind,
    digest: digest(v.digest, `${path}.digest`),
    mediaType: text(v.mediaType, `${path}.mediaType`),
    size: integer(v.size, `${path}.size`, 0, Number.MAX_SAFE_INTEGER),
    published: v.published,
    ...(isTimestamp(v.released) ? { released: v.released } : {}),
    ...(v.yanked === true ? { yanked: true as const } : {}),
    ...(Object.hasOwn(v, "subject") ? { subject: digest(v.subject, `${path}.subject`) } : {}),
  });
}

function parseTag(
  tag: string,
  value: unknown,
  path: string,
  versions: RepositoryState["versions"],
): ManualTag {
  if (!isVersionPart(tag)) malformed(path, "is not named like a tag");
  if (Object.hasOwn(versions, tag)) malformed(path, "has the name of a version");
  const t = fields(value, path, ["version", "digest"]);
  const version = text(t.version, `${path}.version`);
  const target = entryOf(versions, version);
  if (target === undefined) return malformed(path, "points at a version that is not live");
  if (t.digest !== target.digest) malformed(path, "has another digest than its version");
  return Object.freeze({ version, digest: target.digest });
}

function parseCondemned(value: unknown): readonly ObjectRef[] {
  if (!Array.isArray(value)) return malformed("condemned", "is not a list");
  const refs = value.map((ref: unknown, i) => objectRef(ref, `condemned[${i}]`));
  if (new Set(refs).size !== refs.length) malformed("condemned", "has duplicates");
  return Object.freeze(refs);
}

/**
 * Validates a decoded state document completely and returns a frozen copy that shares nothing
 * with the input. Throws {@link MalformedStateError}.
 */
export function parseState(value: unknown): RepositoryState {
  const required = [
    "format",
    "epoch",
    "revision",
    "swept",
    "versions",
    "tags",
    "candidates",
    "condemned",
  ];
  // The format decides which other fields are known, so it is checked first.
  if (anyRecord(value, "").format !== 1) malformed("format", "is not supported");
  const s = fields(value, "", required, ["purge"]);
  const revision = integer(s.revision, "revision", 1, Number.MAX_SAFE_INTEGER);
  const versions = parseRecord(s.versions, "versions", parseVersion);
  const state: RepositoryState = {
    format: 1,
    epoch: text(s.epoch, "epoch"),
    revision,
    swept: integer(s.swept, "swept", 0, revision),
    versions,
    tags: parseRecord(s.tags, "tags", (tag, v, path) => parseTag(tag, v, path, versions)),
    candidates: parseRecord(s.candidates, "candidates", (ref, since, path) => {
      objectRef(ref, path);
      return integer(since, path, 0, revision);
    }),
    condemned: parseCondemned(s.condemned),
    ...(Object.hasOwn(s, "purge")
      ? { purge: Object.freeze({ id: text(fields(s.purge, "purge", ["id"]).id, "purge.id") }) }
      : {}),
  };
  return Object.freeze(state);
}

function parseStateText(body: string): RepositoryState {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return malformed("", "is not JSON");
  }
  return parseState(value);
}

// ---------------------------------------------------------------------------------------------
// Isolate cache
// ---------------------------------------------------------------------------------------------

interface CachedState {
  etag: string;
  state: RepositoryState;
  /** Length of the document's text. */
  size: number;
}

/** How much document text the cached states of a bucket may come from. */
export const MAX_CACHED_STATE_CHARS = 8 * 1024 * 1024;

/**
 * Parsed documents by key, least recently used first. An entry is served only after R2 confirmed
 * its etag, a hash of the content, so it is never stale. The cache belongs to the bucket object:
 * a Worker isolate has one, and in the model tests every actor has its own.
 */
const caches = new WeakMap<R2Bucket, Map<string, CachedState>>();

function cacheOf(bucket: R2Bucket): Map<string, CachedState> {
  let cache = caches.get(bucket);
  if (cache === undefined) caches.set(bucket, (cache = new Map<string, CachedState>()));
  return cache;
}

function remember(bucket: R2Bucket, key: string, entry: CachedState): void {
  const cache = cacheOf(bucket);
  cache.delete(key);
  cache.set(key, entry);
  let total = 0;
  for (const { size } of cache.values()) total += size;
  for (const [oldest, { size }] of cache) {
    if (total <= MAX_CACHED_STATE_CHARS) break;
    cache.delete(oldest);
    total -= size;
  }
}

// ---------------------------------------------------------------------------------------------
// Reading and writing
// ---------------------------------------------------------------------------------------------

/**
 * The current document with its etag, both `null` when there is none. The state is frozen. An
 * unchanged document is neither downloaded nor parsed again. Throws {@link MalformedStateError}.
 */
export async function readState(
  c: RepoContext,
): Promise<{ state: RepositoryState | null; etag: string | null }> {
  const key = stateKey(c.adapter.eco, c.name);
  const cached = cacheOf(c.bucket).get(key);
  const object =
    cached === undefined
      ? await c.bucket.get(key)
      : await c.bucket.get(key, { onlyIf: { etagDoesNotMatch: cached.etag } });
  if (object === null) return { state: null, etag: null };
  if (!("body" in object)) {
    // Only a conditional get answers without a body, and only for the cached etag.
    if (cached === undefined) throw new Error("R2 returned an object without a body.");
    remember(c.bucket, key, cached);
    return { state: cached.state, etag: cached.etag };
  }
  const body = await (object as R2ObjectBody).text();
  const state = parseStateText(body);
  remember(c.bucket, key, { etag: object.etag, state, size: body.length });
  return { state, etag: object.etag };
}

/** How often {@link mutateState} plans and writes before it gives up. */
export const MAX_STATE_ATTEMPTS = 8;

const CONFLICT_DELAY_MS = 100;
/** R2 accepts about one write per second to a key. */
const RATE_DELAY_MS = 1000;
const MAX_DELAY_MS = 2000;

/** R2's error for too many writes to one key; the binding puts the code into the message. */
const RATE_ERROR_CODE = 10058;

function isRateError(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  return (
    (e as Partial<R2Error>).code === RATE_ERROR_CODE || e.message.includes(`(${RATE_ERROR_CODE})`)
  );
}

type WriteOutcome = "written" | "conflict" | "rate";

/** One conditional write of the document; throws {@link AmbiguousWriteError}. */
async function writeState(
  c: RepoContext,
  next: RepositoryState,
  baseEtag: string | null,
): Promise<WriteOutcome> {
  const key = stateKey(c.adapter.eco, c.name);
  const body = JSON.stringify(next);
  // Validated as it will be read, so that no plan can store a document nobody can read.
  const state = parseStateText(body);
  let written: R2Object | null;
  try {
    written = await c.bucket.put(key, body, {
      httpMetadata: { contentType: "application/json" },
      // Lets the cron find repositories with work by listing the state documents.
      ...(hasPendingWork(state) ? { customMetadata: { work: "1" } } : {}),
      onlyIf: baseEtag === null ? { etagDoesNotMatch: "*" } : { etagMatches: baseEtag },
    });
  } catch (e) {
    if (isRateError(e)) return "rate";
    throw new AmbiguousWriteError(baseEtag, e);
  }
  if (written === null) return "conflict";
  remember(c.bucket, key, { etag: written.etag, state, size: body.length });
  return "written";
}

function backoff(base: number, retry: number): number {
  return Math.min(base * 2 ** retry, MAX_DELAY_MS);
}

/**
 * Changes the state document with one conditional write. `plan` gets the current state (`null`
 * when there is no document) and is run again, on the fresh state, whenever the write was refused;
 * it must therefore check everything it relies on each time and must not modify the state. The
 * revision of the document it returns is ignored: the write always gets {@link nextRevision}.
 *
 * Only an {@link AmbiguousWriteError} leaves open whether the document was written. After any
 * other error – one that `plan` threw, a failed read, an invalid document, or `rate_limited`
 * after {@link MAX_STATE_ATTEMPTS} refusals – this call has written nothing.
 */
export async function mutateState<T>(
  c: RepoContext,
  plan: (state: RepositoryState | null) => Promise<Plan<T>>,
): Promise<T> {
  const refusals = { conflict: 0, rate: 0 };
  for (let attempt = 1; ; attempt++) {
    const { state, etag } = await readState(c);
    const planned = await plan(state);
    if (!("write" in planned)) return planned.keep;
    const next = { ...planned.write, revision: nextRevision(state) };
    const outcome = await writeState(c, next, etag);
    if (outcome === "written") {
      warnOfCandidates(c, state, next);
      return planned.result;
    }
    if (attempt === MAX_STATE_ATTEMPTS) {
      throw new ValidationError(
        "rate_limited",
        "The repository is being changed too often; wait and repeat the request.",
      );
    }
    const base = outcome === "rate" ? RATE_DELAY_MS : CONFLICT_DELAY_MS;
    await c.sleep(backoff(base, refusals[outcome]++));
  }
}
