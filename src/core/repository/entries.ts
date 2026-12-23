/**
 * The stored form of a version of a repository: its manifest generation
 * (`<eco>/pkg/<repo>/<version>/<gen>.json`) and the index entries derived from it. Both are
 * written once, under keys of their own generation, and mean nothing until the state document
 * names the generation as the live one.
 *
 * The manifest is written before its entries and deleted after them. A generation whose manifest
 * is gone therefore has no entries, and one that has a manifest says which entries to remove.
 */

import type { Manifest } from "../../adapters/types";
import { isManifest } from "../storage";
import { parseTimestamp } from "../time";
import {
  digestEntryKey,
  digestPrefix,
  generationKey,
  isGeneration,
  type ObjectRef,
  parseEntryKey,
  parseObjectRef,
  referrerEntryKey,
} from "./keys";
import {
  entryOf,
  isDigest,
  isVersionKind,
  type LiveVersion,
  type RepoContext,
  type RepositoryState,
  type VersionKind,
} from "./state";

/** What a file is within the version; decides how a digest may be read. */
export type EntryRole = "manifest" | "config" | "layer";

const ROLES: ReadonlySet<unknown> = new Set<EntryRole>(["manifest", "config", "layer"]);

export function isEntryRole(value: unknown): value is EntryRole {
  return ROLES.has(value);
}

/**
 * The body of a manifest generation. `objects` and `mediaTypes` have one entry per file, by file
 * name; both stay out of `files`, which clients see. `yanked` is always `false` here: the state
 * document says whether a version is yanked. Everything else the state document says about a
 * version is here too, so that a lost document can be rebuilt ({@link liveOf}).
 */
export interface StoredGeneration extends Manifest {
  readonly gen: string;
  readonly objects: Readonly<Record<string, ObjectRef>>;
  /** Needed to write the index entries again. */
  readonly mediaTypes: Readonly<Record<string, string>>;
  readonly kind: VersionKind;
  /** The manifest the version stands for. */
  readonly root: { readonly digest: string; readonly mediaType: string; readonly size: number };
  /** Digest of the manifest a referrer refers to. */
  readonly subject?: string;
}

/** What the state document says about a version whose live generation this is. */
export function liveOf(generation: StoredGeneration): LiveVersion {
  const { gen, kind, root, published, subject } = generation;
  return {
    gen,
    kind,
    digest: root.digest,
    mediaType: root.mediaType,
    size: root.size,
    published,
    ...(subject === undefined ? {} : { subject }),
  };
}

/** The custom metadata of an entry `digests/<hex>/<version>/<gen>`, whose body is empty. */
export interface DigestEntry extends Record<string, string> {
  object: ObjectRef;
  role: EntryRole;
  mediaType: string;
  /** Decimal. */
  size: string;
}

/** An entry of either kind: `digests/…` has only metadata, `referrers/…` only a body. */
export interface IndexEntry {
  key: string;
  metadata?: DigestEntry;
  body?: string;
}

/** How the list of referrers describes one of them. The kernel only stores and returns it. */
export type ReferrerDescriptor = Readonly<Record<string, unknown>>;

function descriptorOf(c: RepoContext, generation: StoredGeneration): ReferrerDescriptor {
  const { digest, mediaType, size } = generation.root;
  const details = c.adapter.repository?.referrerDetails(generation) ?? {};
  return { mediaType, digest, size, ...details };
}

/** R2 deletes at most this many keys with one call. */
export const DELETE_LIMIT = 1000;

/** The consecutive slices of a list. */
export function chunks<T>(items: readonly T[], size: number): T[][] {
  const result: T[][] = [];
  for (let i = 0; i < items.length; i += size) result.push(items.slice(i, i + size));
  return result;
}

/**
 * Runs `work` for every item, at most `limit` at once, and returns the results in order. After a
 * failure nothing new is started, and the first error is thrown once everything that was running
 * has ended, so that a clean-up cannot be overtaken by a write that was still under way.
 */
export async function mapLimit<T, R>(
  limit: number,
  items: readonly T[],
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  const errors: unknown[] = [];
  let next = 0;
  const worker = async () => {
    while (next < items.length && errors.length === 0) {
      const i = next++;
      try {
        results[i] = await work(items[i] as T);
      } catch (e) {
        errors.push(e);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  if (errors.length > 0) throw errors[0];
  return results;
}

/** The distinct objects a generation refers to. */
export function objectsOf(generation: StoredGeneration): ObjectRef[] {
  return [...new Set(Object.values(generation.objects))];
}

/** The digests of its manifests, the root included: what a referrer can have as its subject. */
export function manifestDigests({ files }: Pick<StoredGeneration, "files">): string[] {
  return files.filter(({ role }) => role === "manifest").map(({ sha256 }) => `sha256:${sha256}`);
}

/**
 * What a decision about the live versions needs of a manifest. The rest of it, up to a few
 * megabytes, need not stay in memory for that.
 */
export interface Contents {
  /** {@link objectsOf} */
  readonly objects: readonly ObjectRef[];
  /** {@link manifestDigests} */
  readonly manifests: readonly string[];
}

export function contentsOf(generation: StoredGeneration): Contents {
  return { objects: objectsOf(generation), manifests: manifestDigests(generation) };
}

/** Every index entry of a generation: one per digest, and for a referrer that of its subject. */
export function entriesOf(c: RepoContext, generation: StoredGeneration): IndexEntry[] {
  const { gen, version, files, objects, mediaTypes, kind, subject } = generation;
  const entries = new Map<string, IndexEntry>();
  for (const { name, sha256, role, size } of files) {
    const key = digestEntryKey(c.adapter.eco, c.name, sha256, version, gen);
    const object = entryOf(objects, name);
    const mediaType = entryOf(mediaTypes, name);
    if (object === undefined || mediaType === undefined || !isEntryRole(role)) {
      throw new TypeError(`File ${name} is not described completely.`);
    }
    if (entries.has(key)) continue;
    entries.set(key, { key, metadata: { object, role, mediaType, size: String(size) } });
  }
  if (kind === "referrer" && subject !== undefined) {
    const hex = subject.slice("sha256:".length);
    const key = referrerEntryKey(c.adapter.eco, c.name, hex, version, gen);
    entries.set(key, { key, body: JSON.stringify(descriptorOf(c, generation)) });
  }
  return [...entries.values()];
}

function isRecordOf(value: unknown, valid: (v: unknown) => boolean): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.values(value).every(valid)
  );
}

function isRoot(value: unknown): value is StoredGeneration["root"] {
  if (typeof value !== "object" || value === null) return false;
  const { digest, mediaType, size } = value as Record<string, unknown>;
  return (
    isDigest(digest) &&
    typeof mediaType === "string" &&
    mediaType !== "" &&
    Number.isSafeInteger(size) &&
    (size as number) >= 0
  );
}

function isStoredGeneration(value: unknown): value is StoredGeneration {
  if (!isManifest(value)) return false;
  const { gen, objects, mediaTypes, kind, root, subject } = value as Partial<StoredGeneration>;
  if (!isVersionKind(kind) || !isRoot(root) || parseTimestamp(value.published) === null) {
    return false;
  }
  if (subject !== undefined && !isDigest(subject)) return false;
  if (typeof gen !== "string" || !isGeneration(gen)) return false;
  if (objects === undefined || !isRecordOf(objects, (v) => typeof v === "string")) return false;
  const isText = (v: unknown) => typeof v === "string" && v !== "";
  if (mediaTypes === undefined || !isRecordOf(mediaTypes, isText)) return false;
  // Exactly one object per file, holding that file's digest.
  if (Object.keys(objects).length !== value.files.length) return false;
  return value.files.every(({ name, sha256, role }) => {
    const ref = parseObjectRef(entryOf(objects, name) ?? "");
    return (
      ref?.kind === "blob" &&
      ref.hex === sha256 &&
      isEntryRole(role) &&
      entryOf(mediaTypes, name) !== undefined
    );
  });
}

/**
 * Reads a manifest generation. `missing` and `damaged` are facts about the stored object; a read
 * that fails is thrown, so that a passing R2 error is never taken for either.
 */
export async function readGeneration(
  c: RepoContext,
  version: string,
  gen: string,
): Promise<StoredGeneration | "missing" | "damaged"> {
  const object = await c.bucket.get(generationKey(c.adapter.eco, c.name, version, gen));
  if (object === null) return "missing";
  const text = await object.text();
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return "damaged";
  }
  return isStoredGeneration(value) &&
    value.eco === c.adapter.eco &&
    value.name === c.name &&
    value.version === version &&
    value.gen === gen
    ? value
    : "damaged";
}

/**
 * Writes the index entries of a generation whose manifest is stored. Writing one again changes
 * nothing, unless it was damaged.
 */
export async function writeEntries(c: RepoContext, generation: StoredGeneration): Promise<void> {
  await mapLimit(c.concurrency, entriesOf(c, generation), ({ key, metadata, body }) =>
    c.bucket.put(
      key,
      body ?? "",
      metadata === undefined
        ? { httpMetadata: { contentType: "application/json" } }
        : { customMetadata: metadata },
    ),
  );
}

/** Writes a manifest generation, then its index entries. */
export async function writeGeneration(c: RepoContext, generation: StoredGeneration): Promise<void> {
  const { version, gen } = generation;
  // First, so that an incomplete description fails before anything is stored.
  entriesOf(c, generation);
  await c.bucket.put(
    generationKey(c.adapter.eco, c.name, version, gen),
    JSON.stringify(generation),
    { httpMetadata: { contentType: "application/json" } },
  );
  await writeEntries(c, generation);
}

/** Deletes the index entries of a generation. */
export async function deleteEntries(c: RepoContext, generation: StoredGeneration): Promise<void> {
  const keys = entriesOf(c, generation).map(({ key }) => key);
  for (const chunk of chunks(keys, DELETE_LIMIT)) await c.bucket.delete(chunk);
}

/**
 * Deletes a generation that is not live and never will be: its entries, then its manifest. When
 * the entries cannot be deleted the manifest is kept, because it is what names them.
 */
export async function deleteGeneration(
  c: RepoContext,
  generation: StoredGeneration,
): Promise<void> {
  await deleteEntries(c, generation);
  await c.bucket.delete(generationKey(c.adapter.eco, c.name, generation.version, generation.gen));
}

/** A live version that contains a digest, and how it does. */
export interface DigestHolder {
  /** `sha256:<hex>`. */
  readonly digest: string;
  /** The blob that holds the content. */
  readonly object: ObjectRef;
  readonly via: { readonly version: string; readonly gen: string };
  readonly role: EntryRole;
  readonly mediaType: string;
  readonly size: number;
}

/** The holder an index entry describes; `null` when it is not live or the entry is malformed. */
function holderOf(state: RepositoryState, hex: string, entry: R2Object): DigestHolder | null {
  const via = parseEntryKey(entry.key);
  if (via === null || entryOf(state.versions, via.version)?.gen !== via.gen) return null;
  const { object = "", role, mediaType = "", size = "" } = entry.customMetadata ?? {};
  const ref = parseObjectRef(object);
  if (ref?.kind !== "blob" || ref.hex !== hex) return null;
  if (!isEntryRole(role) || mediaType === "" || !/^[0-9]+$/.test(size)) return null;
  return { digest: `sha256:${hex}`, object, via, role, mediaType, size: Number(size) };
}

/** How one live version contains a digest; `null` when it does not. */
export async function findInVersion(
  c: RepoContext,
  state: RepositoryState,
  hex: string,
  version: string,
): Promise<DigestHolder | null> {
  const live = entryOf(state.versions, version);
  if (live === undefined) return null;
  const key = digestEntryKey(c.adapter.eco, c.name, hex, version, live.gen);
  const entry = await c.bucket.head(key);
  return entry === null ? null : holderOf(state, hex, entry);
}

/** The live versions that contain a digest, read page by page as far as the caller goes. */
export async function* holdersOf(
  c: RepoContext,
  state: RepositoryState,
  hex: string,
): AsyncGenerator<DigestHolder> {
  let cursor: string | undefined;
  do {
    const page: R2Objects = await c.bucket.list({
      prefix: digestPrefix(c.adapter.eco, c.name, hex),
      include: ["customMetadata"],
      ...(cursor === undefined ? {} : { cursor }),
    });
    for (const entry of page.objects) {
      const holder = holderOf(state, hex, entry);
      if (holder !== null) yield holder;
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor !== undefined);
}

/** The descriptor of a live referrer; `null` when its index entry is missing or damaged. */
export async function readDescriptor(
  c: RepoContext,
  version: string,
  { gen, subject = "" }: LiveVersion,
): Promise<ReferrerDescriptor | null> {
  const hex = subject.slice("sha256:".length);
  const object = await c.bucket.get(referrerEntryKey(c.adapter.eco, c.name, hex, version, gen));
  if (object === null) return null;
  const text = await object.text();
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null ? (value as ReferrerDescriptor) : null;
  } catch {
    return null;
  }
}

/**
 * Looks a digest up in the index: a holder among the live versions for which `readable` holds,
 * at which the search ends, and a holder among the others. Nothing may be told about `other` to
 * a caller who may not read its version, not even that it exists. A readable holder whose object
 * is not `intact`, which is asked once for each, is passed over.
 */
export async function findDigest(
  c: RepoContext,
  state: RepositoryState,
  hex: string,
  readable: (version: string, role: EntryRole) => boolean,
  intact: (object: ObjectRef) => Promise<boolean> = () => Promise.resolve(true),
): Promise<{ readable: DigestHolder | null; other: DigestHolder | null }> {
  let other: DigestHolder | null = null;
  const damaged = new Set<ObjectRef>();
  for await (const holder of holdersOf(c, state, hex)) {
    if (!readable(holder.via.version, holder.role)) other ??= holder;
    else if (!damaged.has(holder.object)) {
      if (await intact(holder.object)) return { readable: holder, other };
      damaged.add(holder.object);
    }
  }
  return { readable: null, other };
}
