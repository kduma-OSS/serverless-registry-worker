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
import {
  digestEntryKey,
  generationKey,
  isGeneration,
  type ObjectRef,
  parseObjectRef,
} from "./keys";
import { entryOf, type RepoContext } from "./state";

/** What a file is within the version; decides how a digest may be read. */
export type EntryRole = "manifest" | "config" | "layer";

const ROLES: ReadonlySet<unknown> = new Set<EntryRole>(["manifest", "config", "layer"]);

export function isEntryRole(value: unknown): value is EntryRole {
  return ROLES.has(value);
}

/**
 * The body of a manifest generation. `objects` and `mediaTypes` have one entry per file, by file
 * name; both stay out of `files`, which clients see. `yanked` is always `false` here: the state
 * document says whether a version is yanked.
 */
export interface StoredGeneration extends Manifest {
  readonly gen: string;
  readonly objects: Readonly<Record<string, ObjectRef>>;
  /** Needed to write the index entries again. */
  readonly mediaTypes: Readonly<Record<string, string>>;
}

/** The custom metadata of an entry `digests/<hex>/<version>/<gen>`, whose body is empty. */
export interface DigestEntry extends Record<string, string> {
  object: ObjectRef;
  role: EntryRole;
  mediaType: string;
  /** Decimal. */
  size: string;
}

export interface IndexEntry {
  key: string;
  metadata: DigestEntry;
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

/** Every index entry of a generation, one per digest. */
export function entriesOf(c: RepoContext, generation: StoredGeneration): IndexEntry[] {
  const { gen, version, files, objects, mediaTypes } = generation;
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

function isStoredGeneration(value: unknown): value is StoredGeneration {
  if (!isManifest(value)) return false;
  const { gen, objects, mediaTypes } = value as Partial<StoredGeneration>;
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

/** Writes a manifest generation, then its index entries. */
export async function writeGeneration(c: RepoContext, generation: StoredGeneration): Promise<void> {
  const { version, gen } = generation;
  // First, so that an incomplete description fails before anything is stored.
  const entries = entriesOf(c, generation);
  await c.bucket.put(
    generationKey(c.adapter.eco, c.name, version, gen),
    JSON.stringify(generation),
    { httpMetadata: { contentType: "application/json" } },
  );
  await mapLimit(c.concurrency, entries, ({ key, metadata }) =>
    c.bucket.put(key, "", { customMetadata: metadata }),
  );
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
