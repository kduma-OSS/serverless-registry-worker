/** Builders and the invariant for tests of `src/core/repository/`. */

import { ociAdapter } from "../../src/adapters/oci";
import {
  type CommitInput,
  commitGeneration,
  type ExistingObject,
  type FileSource,
} from "../../src/core/repository/commit";
import type { EntryRole, StoredGeneration } from "../../src/core/repository/entries";
import { type Budget, collect } from "../../src/core/repository/gc";
import {
  blobKey,
  blobRef,
  generationRef,
  isGenerationOf,
  objectRefKey,
  objectRefOfKey,
  parseEntryKey,
  parseObjectRef,
  uploadTime,
} from "../../src/core/repository/keys";
import { recoverUpload, type StaleUpload } from "../../src/core/repository/recover";
import {
  hasPendingWork,
  type LiveVersion,
  parseState,
  type RepoContext,
  type RepositoryState,
} from "../../src/core/repository/state";
import type { Outcome } from "./gate";

export const NAME = "acme/api";
export const STATE_KEY = "oci/state/acme__api.json";
export const NOW = new Date("2026-12-22T12:00:00Z");
export const HOUR = 60 * 60 * 1000;

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** An upload id whose time part lies `hours` before {@link NOW}; `tag` tells ids apart. */
export function uploadId(tag: string, hours = 0): string {
  let time = NOW.getTime() - hours * HOUR;
  let id = "";
  for (let i = 0; i < 10; i++) {
    id = CROCKFORD[time % 32] + id;
    time = Math.floor(time / 32);
  }
  return id + tag.padStart(16, "0");
}

export interface TestContext extends RepoContext {
  sleeps: number[];
}

/** A context with deterministic ids `<id>0000001`, …; every actor needs an `id` of its own. */
export function context(bucket: R2Bucket, id = "x", now = NOW): TestContext {
  const sleeps: number[] = [];
  let ids = 0;
  return {
    bucket,
    adapter: ociAdapter,
    name: NAME,
    now,
    newId: () => id + String(++ids).padStart(7, "0"),
    sleep: async (ms) => void sleeps.push(ms),
    concurrency: 1,
    sleeps,
  };
}

export interface Blob {
  text: string;
  hex: string;
  size: number;
}

export async function blob(text: string): Promise<Blob> {
  const bytes = new TextEncoder().encode(text);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const hex = Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
  return { text, hex, size: bytes.byteLength };
}

/** Stores a blob as the presigned `PUT` of an upload does. */
export async function putBlob(bucket: R2Bucket, { text, hex }: Blob, id: string): Promise<void> {
  await bucket.put(blobKey("oci", NAME, hex, id), text, { sha256: hex });
}

/** The record that covers an upload until it is recovered. */
export async function putStaging(bucket: R2Bucket, id: string): Promise<void> {
  await bucket.put(`_staging/${id}/meta.json`, "{}");
}

/** A blob of `live`, as `init` remembers it. */
export function existing(live: LiveVersion & { version: string }, of: Blob): ExistingObject {
  return {
    object: blobRef(of.hex, live.gen.slice(0, 26)),
    via: { version: live.version, gen: live.gen },
  };
}

/** Fields of a commit; the first `manifests` blobs (by default 1, the root) are manifests. */
export type InputOptions = Partial<CommitInput> & { manifests?: number };

/** The files of an image: its root manifest first, then its layers; uploaded by default. */
export function input(
  version: string,
  id: string,
  blobs: readonly (Blob | [Blob, FileSource])[],
  { manifests = 1, ...options }: InputOptions = {},
): CommitInput {
  const files = blobs.map((b, i) => {
    const [of, source] = Array.isArray(b) ? b : [b, { uploaded: true }];
    const role: EntryRole = i < manifests ? "manifest" : "layer";
    return { of, source, role, name: `sha256-${of.hex}` };
  });
  const [root] = files;
  if (root === undefined) throw new Error("A version needs a file.");
  return {
    uploadId: id,
    manifest: {
      eco: "oci",
      name: NAME,
      version,
      files: files.map(({ name, role, of }) => ({ name, role, size: of.size, sha256: of.hex })),
      published: "2026-12-22T12:00:00Z",
      publishedBy: "ci",
      yanked: false,
      native: {},
    },
    kind: "image",
    root: { digest: `sha256:${root.of.hex}`, mediaType: "manifest/test", size: root.of.size },
    mediaTypes: Object.fromEntries(files.map(({ name, role }) => [name, `${role}/test`])),
    sources: new Map(files.map(({ name, source }) => [name, source])),
    tags: [],
    mayReference: () => true,
    mayMoveTag: () => true,
    ...options,
  };
}

/** Uploads all blobs of a version and commits it at the time of the upload. */
export async function publish(
  bucket: R2Bucket,
  version: string,
  id: string,
  blobs: readonly Blob[],
  options: InputOptions = {},
): Promise<LiveVersion & { version: string }> {
  for (const of of blobs) await putBlob(bucket, of, id);
  const live = await commitGeneration(
    // The ids differ from those of every actor and every other seeded version.
    context(bucket, id.at(-1), new Date(uploadTime(id))),
    input(version, id, blobs, options),
  );
  return { ...live, version };
}

export async function stateOf(bucket: R2Bucket): Promise<RepositoryState> {
  const object = await bucket.get(STATE_KEY);
  if (object === null) throw new Error("There is no state document.");
  return parseState(JSON.parse(await object.text()));
}

/** Changes the stored state document, for a starting point no kernel function produces. */
export async function patchState(
  bucket: R2Bucket,
  patch: (state: RepositoryState) => Partial<RepositoryState>,
): Promise<void> {
  const state = await stateOf(bucket);
  const next = { ...state, ...patch(state), revision: state.revision + 1 };
  parseState(JSON.parse(JSON.stringify(next)));
  await bucket.put(STATE_KEY, JSON.stringify(next), { customMetadata: { work: "1" } });
}

export async function keysOf(bucket: R2Bucket, prefix = ""): Promise<string[]> {
  return (await bucket.list({ prefix })).objects.map((o) => o.key);
}

const referrerKey = (subject: string, version: string, gen: string) =>
  `oci/index/acme__api/referrers/${subject.slice("sha256:".length)}/${version}/${gen}`;

/** Live referrers whose subject no live version contains, by the stored manifests. */
export async function ownerless(bucket: R2Bucket): Promise<string[]> {
  const { versions } = await stateOf(bucket);
  const owned = new Set<string>();
  const referrers = new Map<string, { digests: string[]; subject: string }>();
  for (const [version, { gen, subject }] of Object.entries(versions)) {
    const stored = await bucket.get(`oci/pkg/acme__api/${version}/${gen}.json`);
    const files = (await stored?.json<StoredGeneration>())?.files ?? [];
    const digests = files.filter((f) => f.role === "manifest").map((f) => `sha256:${f.sha256}`);
    if (subject === undefined) for (const digest of digests) owned.add(digest);
    else referrers.set(version, { digests, subject });
  }
  for (let size = -1; size !== owned.size;) {
    size = owned.size;
    for (const { digests, subject } of referrers.values()) {
      if (owned.has(subject)) for (const digest of digests) owned.add(digest);
    }
  }
  return [...referrers].filter(([, { subject }]) => !owned.has(subject)).map(([v]) => v);
}

/**
 * What a live version lacks: its manifest generation, an index entry or an object, or that one
 * of them is condemned; also a tag without its version. Any of these is damage to a published
 * version. The expected index keys are spelled out, not taken from the code under test.
 */
export async function damage(bucket: R2Bucket): Promise<string[]> {
  const problems: string[] = [];
  const state = await stateOf(bucket);
  const condemned = new Set(state.condemned);
  for (const [version, live] of Object.entries(state.versions)) {
    if (condemned.has(generationRef(version, live.gen))) {
      problems.push(`${version}: its manifest is condemned`);
    }
    const stored = await bucket.get(`oci/pkg/acme__api/${version}/${live.gen}.json`);
    if (stored === null) {
      problems.push(`${version}: no manifest`);
      continue;
    }
    const generation = await stored.json<StoredGeneration>();
    if (generation.gen !== live.gen) problems.push(`${version}: the manifest of another attempt`);
    for (const { name, sha256, role, size } of generation.files) {
      const object = generation.objects[name] ?? "";
      if (parseObjectRef(object)?.kind !== "blob") {
        problems.push(`${version}: no object for ${name}`);
        continue;
      }
      if (condemned.has(object)) problems.push(`${version}: ${role} is condemned`);
      const head = await bucket.head(objectRefKey("oci", NAME, object));
      if (head?.size !== size) problems.push(`${version}: ${role} is lost`);
      const key = `oci/index/acme__api/digests/${sha256}/${version}/${live.gen}`;
      const entry = await bucket.head(key);
      if (entry?.customMetadata?.object !== object) problems.push(`${version}: no ${role} entry`);
    }
    if (live.subject !== undefined) {
      const key = referrerKey(live.subject, version, live.gen);
      const entry = await (await bucket.get(key))?.json<{ digest: string }>();
      if (entry?.digest !== live.digest) problems.push(`${version}: no referrer entry`);
    }
  }
  for (const [tag, { version }] of Object.entries(state.tags)) {
    if (!Object.hasOwn(state.versions, version)) problems.push(`${tag} points at no version`);
  }
  return problems;
}

/**
 * Stored objects nothing will ever remove: not referenced by a live version, neither candidate
 * nor condemned, and not covered by a staging record; and index entries whose generation is
 * neither live nor stored. `finished` are the uploads whose commit succeeded: their staging
 * record is no excuse for a blob, since the commit has recorded those it did not need. It still
 * covers the manifest of another attempt that crashed.
 */
export async function untracked(
  bucket: R2Bucket,
  finished: readonly string[] = [],
): Promise<string[]> {
  const state = await stateOf(bucket);
  const tracked = new Set([...state.condemned, ...Object.keys(state.candidates)]);
  for (const [version, { gen }] of Object.entries(state.versions)) {
    tracked.add(generationRef(version, gen));
    const stored = await bucket.get(`oci/pkg/acme__api/${version}/${gen}.json`);
    const generation = await stored?.json<StoredGeneration>();
    for (const object of Object.values(generation?.objects ?? {})) tracked.add(object);
  }
  const staged = (await keysOf(bucket, "_staging/")).map((key) => key.split("/")[1] ?? "");
  const covered = (id: string) =>
    staged.some((s) => (s === id && !finished.includes(id)) || isGenerationOf(id, s));

  const problems: string[] = [];
  for (const version of await ownerless(bucket)) {
    const nominated = generationRef(version, state.versions[version]?.gen ?? "");
    if (!Object.hasOwn(state.candidates, nominated)) problems.push(`untracked referrer ${version}`);
  }
  const stored = [
    ...(await keysOf(bucket, "oci/pkg/acme__api/")),
    ...(await keysOf(bucket, "oci/blobs/acme__api/")),
  ];
  const generations = new Set<string>();
  for (const key of stored) {
    const ref = objectRefOfKey("oci", NAME, key);
    const parsed = ref === null ? null : parseObjectRef(ref);
    if (ref === null || parsed === null) {
      problems.push(`unknown object ${key}`);
      continue;
    }
    if (parsed.kind === "generation") generations.add(ref);
    const id = parsed.kind === "blob" ? parsed.uploadId : parsed.gen;
    if (!tracked.has(ref) && !covered(id)) problems.push(`untracked ${parsed.kind} ${ref}`);
  }
  for (const key of await keysOf(bucket, "oci/index/acme__api/")) {
    const entry = parseEntryKey(key);
    if (entry === null || !generations.has(generationRef(entry.version, entry.gen))) {
      problems.push(`orphan entry ${key}`);
    }
  }
  return problems;
}

/** The common invariant of the model scenarios; `uploads` names the upload of each commit. */
export async function invariant(
  end: { bucket: R2Bucket; outcomes: Readonly<Record<string, Outcome>> },
  uploads: Readonly<Record<string, string>>,
): Promise<string[]> {
  const { bucket, outcomes } = end;
  const problems = await damage(bucket);
  const finished: string[] = [];
  const live = Object.values((await stateOf(bucket)).versions).map(({ gen }) => gen);
  for (const [actor, id] of Object.entries(uploads)) {
    const { status } = outcomes[actor] ?? {};
    if (status === "done") finished.push(id);
    if (status === "failed" && live.some((gen) => isGenerationOf(gen, id))) {
      problems.push(`${actor} failed, but its version is live`);
    }
  }
  return [...problems, ...(await untracked(bucket, finished))];
}

/** The cron's treatment of a stale upload: its record goes once the state knows its objects. */
export async function recoverStaged(c: RepoContext, upload: StaleUpload): Promise<void> {
  if ((await recoverUpload(c, upload)) !== "recorded") return;
  await c.bucket.delete(`_staging/${upload.uploadId}/meta.json`);
}

export const UNLIMITED: Budget = { exhausted: () => false };

/** Long after everything: past every grace period. */
export const LATER = new Date(NOW.getTime() + 100 * HOUR);

const SCRATCH_KEY = "oci/gc/acme__api.json";

/**
 * What remains after the cron has recovered the given uploads and collected, long afterwards,
 * and should not: nothing may be stored but the state and what the live versions consist of.
 */
export async function leftovers(
  bucket: R2Bucket,
  uploads: readonly StaleUpload[],
): Promise<string[]> {
  const c = context(bucket, "z", LATER);
  for (const upload of uploads) await recoverStaged(c, upload);
  let { outcome } = await collect(c, UNLIMITED);
  // The first run may finish the scan of an earlier one, which could not decide everything, and
  // the one that deletes a referrer leaves its blobs to the next.
  for (let runs = 1; outcome === "more" && runs < 4; runs++) {
    ({ outcome } = await collect(c, UNLIMITED));
  }
  const problems = outcome === "done" ? await damage(bucket) : [`collection ended: ${outcome}`];
  const state = await stateOf(bucket);
  if (hasPendingWork(state)) problems.push("there is work left");
  problems.push(...(await ownerless(bucket)).map((version) => `${version} has no owner`));
  // One scratch file may stay behind: it is valid for ever, and the next scan removes it.
  const wanted = new Set([STATE_KEY, SCRATCH_KEY]);
  for (const [version, { gen, subject }] of Object.entries(state.versions)) {
    const key = `oci/pkg/acme__api/${version}/${gen}.json`;
    wanted.add(key);
    if (subject !== undefined) wanted.add(referrerKey(subject, version, gen));
    const generation = await (await bucket.get(key))?.json<StoredGeneration>();
    for (const { name, sha256 } of generation?.files ?? []) {
      wanted.add(`oci/blobs/acme__api/${generation?.objects[name]}`);
      wanted.add(`oci/index/acme__api/digests/${sha256}/${version}/${gen}`);
    }
  }
  for (const key of await keysOf(bucket)) {
    if (!wanted.has(key)) problems.push(`left over: ${key}`);
  }
  return problems;
}

/** A bucket that logs its calls as `method key`; `before` runs ahead of each and may throw. */
export function recording(
  target: R2Bucket,
  before: (call: string, nth: number) => Promise<void> | void = () => undefined,
): { bucket: R2Bucket; calls: string[] } {
  const calls: string[] = [];
  const bucket = new Proxy(target, {
    get(_, method) {
      const value: unknown = Reflect.get(target, method, target);
      if (typeof value !== "function") return value;
      return async (...args: unknown[]) => {
        const [first] = args;
        const key = method === "list" ? (first as R2ListOptions).prefix : String(first);
        const call = `${String(method)} ${key}`;
        calls.push(call);
        await before(call, calls.length);
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  return { bucket, calls };
}
