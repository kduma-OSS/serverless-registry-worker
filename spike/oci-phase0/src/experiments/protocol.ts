/**
 * Prototype of the plan's repository state document protocol ("Storage, concurrency and garbage
 * collection"): a commit and a GC run, each written as a state machine whose every step performs
 * at most one logical R2 interaction, so a scheduler can interleave them in any order.
 *
 * The scenario: object O was uploaded by the committing publisher under its own unique key, is
 * referenced by no manifest and sits in `candidates` past its `notBefore` (a stale staging
 * record the cron turned into a candidate). The commit wants to reference O; the GC wants to
 * remove it.
 */
import type { Store } from "./store";

export const STATE_KEY = "state.json";
export const INDEX_KEY = "index.json";
export const MANIFEST_PREFIX = "manifests/";
export const OBJECT_KEY = `blobs/repo/sha256/${"ab".repeat(32)}/upload-1`;
export const VERSION = "1.0.0";
export const MANIFEST_KEY = `${MANIFEST_PREFIX}${VERSION}.json`;

export interface StateDoc {
  revision: number;
  tags: Record<string, { version: string }>;
  candidates: { key: string; notBefore: number }[];
  condemned: string[];
}

interface Manifest {
  version: string;
  files: { key: string }[];
}

/**
 * `plan`: the protocol as the plan words it. On a state conflict the commit re-reads the state
 * and retries when nothing it references is in `condemned`.
 * `reverify`: the same, and before each retry the commit also checks again that its objects exist.
 */
export type CommitMode = "plan" | "reverify";

/**
 * `plan`: read state, then manifests, condemn conditionally, delete, drop from the list.
 * `unconditional-delete` (broken on purpose): deletes unreferenced candidates straight after
 * reading, without the conditional condemn write.
 * `manifests-before-state` (broken on purpose): reads the manifests first and the state second.
 */
export type GcMode = "plan" | "unconditional-delete" | "manifests-before-state";

export interface CommitActor {
  pc:
    | "readState"
    | "verify"
    | "writeManifest"
    | "writeState"
    | "reread"
    | "reverify"
    | "withdraw"
    | "settle"
    | "done";
  mode: CommitMode;
  state?: StateDoc;
  etag?: string;
  conflicts: number;
  result?: "committed" | "retryable";
  reason?: string;
}

export interface GcActor {
  pc: "readState" | "readManifests" | "condemn" | "delete" | "drop" | "dropReread" | "done";
  mode: GcMode;
  state?: StateDoc;
  etag?: string;
  referenced?: string[];
  /** Keys this run decided to remove (condemned in the state, except in the broken variant). */
  doomed: string[];
  restarts: number;
  result?: string;
}

/** A conflict budget: with one commit and one GC run neither can lose more than a few times. */
const MAX_CONFLICTS = 6;
/** "Now" of the scenario; the candidate's `notBefore` is in the past. */
const NOW = 1000;

export async function setup(store: Store): Promise<void> {
  const state: StateDoc = {
    revision: 0,
    tags: {},
    candidates: [{ key: OBJECT_KEY, notBefore: 0 }],
    condemned: [],
  };
  await store.put(OBJECT_KEY, "layer bytes");
  await store.put(STATE_KEY, JSON.stringify(state));
}

export const newCommit = (mode: CommitMode): CommitActor => ({
  pc: "readState",
  mode,
  conflicts: 0,
});
export const newGc = (mode: GcMode): GcActor => ({
  pc: mode === "manifests-before-state" ? "readManifests" : "readState",
  mode,
  doomed: [],
  restarts: 0,
});

async function readState(store: Store): Promise<{ state: StateDoc; etag: string }> {
  const stored = await store.get(STATE_KEY);
  if (stored === null) throw new Error("the state document is missing");
  return { state: JSON.parse(stored.text) as StateDoc, etag: stored.etag };
}

/** One step of the commit. Returns a label for the trace. */
export async function stepCommit(store: Store, c: CommitActor): Promise<string> {
  const fail = (reason: string): string => {
    c.result = "retryable";
    c.reason = reason;
    c.pc = "done";
    return `retryable (${reason})`;
  };
  switch (c.pc) {
    // Step 1: read the state, pick the object (the caller's own upload, verified by head).
    case "readState": {
      Object.assign(c, await readState(store));
      if (c.state?.condemned.includes(OBJECT_KEY)) return fail("object condemned at step 1");
      c.pc = "verify";
      return "read state";
    }
    case "verify": {
      if (!(await store.exists(OBJECT_KEY))) return fail("own upload missing at step 1");
      c.pc = "writeManifest";
      return "head object: exists";
    }
    // Step 2: write the version manifest (not indexed, so not served yet).
    case "writeManifest": {
      const manifest: Manifest = { version: VERSION, files: [{ key: OBJECT_KEY }] };
      await store.put(MANIFEST_KEY, JSON.stringify(manifest));
      c.pc = "writeState";
      return "write manifest";
    }
    // Step 3: conditionally write the state (revision + 1, the tag changes of this publish).
    case "writeState": {
      if (c.state === undefined) throw new Error("commit has no state");
      const next: StateDoc = {
        ...c.state,
        revision: c.state.revision + 1,
        tags: { ...c.state.tags, stable: { version: VERSION } },
      };
      const written = await store.put(STATE_KEY, JSON.stringify(next), c.etag);
      if (written === null) {
        c.conflicts++;
        c.pc = c.conflicts > MAX_CONFLICTS ? "withdraw" : "reread";
        return "write state: CONFLICT";
      }
      c.pc = "settle";
      return `write state: ok (revision ${next.revision})`;
    }
    // On conflict re-read: nothing referenced is condemned -> retry; otherwise withdraw.
    case "reread": {
      Object.assign(c, await readState(store));
      if (c.state?.condemned.includes(OBJECT_KEY)) {
        c.reason = "object condemned";
        c.pc = "withdraw";
        return "re-read state: object condemned";
      }
      c.pc = c.mode === "reverify" ? "reverify" : "writeState";
      return "re-read state: nothing condemned";
    }
    case "reverify": {
      if (!(await store.exists(OBJECT_KEY))) {
        c.reason = "object gone";
        c.pc = "withdraw";
        return "head object again: MISSING";
      }
      c.pc = "writeState";
      return "head object again: exists";
    }
    case "withdraw": {
      await store.delete([MANIFEST_KEY]);
      return fail(c.reason ?? "too many conflicts") + ", manifest deleted";
    }
    // Step 4: settle, the version appears in the index.
    case "settle": {
      await store.put(INDEX_KEY, JSON.stringify({ versions: [VERSION] }));
      c.result = "committed";
      c.pc = "done";
      return "settle: committed";
    }
    case "done":
      throw new Error("commit already finished");
  }
}

/** One step of the GC run. Returns a label for the trace. */
export async function stepGc(store: Store, g: GcActor): Promise<string> {
  const finish = (result: string): string => {
    g.result = result;
    g.pc = "done";
    return result;
  };
  /** After both reads: which candidates are unreferenced and past `notBefore`? */
  const decide = (): string => {
    if (g.state === undefined || g.referenced === undefined) throw new Error("gc has not read");
    const referenced = g.referenced;
    g.doomed = g.state.candidates
      .filter((c) => c.notBefore <= NOW && !referenced.includes(c.key))
      .map((c) => c.key);
    if (g.doomed.length === 0 && g.state.condemned.length === 0) return finish("nothing to do");
    if (g.mode === "unconditional-delete") g.pc = "delete";
    else g.pc = g.doomed.length > 0 ? "condemn" : "delete";
    return `${g.doomed.length} unreferenced`;
  };
  switch (g.pc) {
    // Step 1: read the state and every manifest (indexed or not).
    case "readState": {
      Object.assign(g, await readState(store));
      if (g.mode === "manifests-before-state") return `read state; ${decide()}`;
      g.pc = "readManifests";
      return "read state";
    }
    case "readManifests": {
      const referenced: string[] = [];
      for (const key of await store.list(MANIFEST_PREFIX)) {
        const stored = await store.get(key);
        // Listed but unreadable: the plan says stop, never guess.
        if (stored === null) return finish("stopped: a manifest could not be read");
        referenced.push(...(JSON.parse(stored.text) as Manifest).files.map((f) => f.key));
      }
      g.referenced = referenced;
      if (g.mode === "manifests-before-state") {
        g.pc = "readState";
        return `read manifests (${referenced.length} references)`;
      }
      return `read manifests (${referenced.length} references); ${decide()}`;
    }
    // Step 2: conditionally move the unreferenced candidates to `condemned`.
    case "condemn": {
      if (g.state === undefined) throw new Error("gc has no state");
      const next: StateDoc = {
        ...g.state,
        revision: g.state.revision + 1,
        candidates: g.state.candidates.filter((c) => !g.doomed.includes(c.key)),
        condemned: [...g.state.condemned, ...g.doomed],
      };
      const written = await store.put(STATE_KEY, JSON.stringify(next), g.etag);
      if (written === null) {
        g.restarts++;
        if (g.restarts > MAX_CONFLICTS) return finish("gave up: too many conflicts");
        g.pc = g.mode === "manifests-before-state" ? "readManifests" : "readState";
        return "condemn: CONFLICT, start again";
      }
      g.state = next;
      g.etag = written.etag;
      g.pc = "delete";
      return `condemn: ok (revision ${next.revision})`;
    }
    // Step 3: delete the condemned objects (any time later, idempotent)...
    case "delete": {
      if (g.state === undefined) throw new Error("gc has no state");
      if (g.mode !== "unconditional-delete") g.doomed = [...g.state.condemned];
      await store.delete(g.doomed);
      g.pc = "drop";
      return `delete ${g.doomed.length} object(s)`;
    }
    // ...then drop them from the list.
    case "drop": {
      if (g.state === undefined) throw new Error("gc has no state");
      const next: StateDoc = {
        ...g.state,
        revision: g.state.revision + 1,
        candidates: g.state.candidates.filter((c) => !g.doomed.includes(c.key)),
        condemned: g.state.condemned.filter((k) => !g.doomed.includes(k)),
      };
      const written = await store.put(STATE_KEY, JSON.stringify(next), g.etag);
      if (written === null) {
        g.restarts++;
        if (g.restarts > MAX_CONFLICTS) return finish("gave up: too many conflicts");
        g.pc = "dropReread";
        return "drop from list: CONFLICT";
      }
      return finish(`drop from list: ok (revision ${next.revision})`);
    }
    case "dropReread": {
      Object.assign(g, await readState(store));
      g.pc = "drop";
      return "re-read state";
    }
    case "done":
      throw new Error("gc already finished");
  }
}

/**
 * The invariant after a schedule: every object referenced by an existing manifest exists (and
 * is not condemned, which would only postpone the loss), or the commit reported a retryable
 * failure and left no manifest.
 */
export async function checkInvariant(store: Store, c: CommitActor): Promise<string[]> {
  const problems: string[] = [];
  const { state } = await readState(store);
  const manifests = await store.list(MANIFEST_PREFIX);
  for (const key of manifests) {
    const stored = await store.get(key);
    if (stored === null) continue;
    for (const file of (JSON.parse(stored.text) as Manifest).files) {
      if (!(await store.exists(file.key))) {
        problems.push(`${key} references a deleted object (commit result: ${c.result})`);
      } else if (state.condemned.includes(file.key)) {
        problems.push(`${key} references a condemned object (commit result: ${c.result})`);
      }
    }
  }
  const hasManifest = manifests.includes(MANIFEST_KEY);
  if (c.result === "committed" && !hasManifest)
    problems.push("commit succeeded but left no manifest");
  if (c.result === "retryable" && hasManifest) problems.push("commit failed but left its manifest");
  if (c.result === "retryable" && (await store.exists(INDEX_KEY))) {
    problems.push("commit failed but the version is indexed");
  }
  if (c.result === undefined) problems.push("commit did not finish");
  return problems;
}
