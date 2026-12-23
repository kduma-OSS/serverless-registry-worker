import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { ociAdapter } from "../../../src/adapters/oci";
import {
  AmbiguousWriteError,
  emptyState,
  entryOf,
  hasPendingWork,
  type LiveVersion,
  MalformedStateError,
  MAX_CACHED_STATE_CHARS,
  MAX_STATE_ATTEMPTS,
  mutateState,
  nextRevision,
  parseState,
  type Plan,
  readState,
  type RepoContext,
  type RepositoryState,
  withEntry,
  withoutEntry,
} from "../../../src/core/repository/state";
import { explore, replay, type Scenario } from "../../support/explore";
import { MemoryBucket, r2Error, rateError } from "../../support/memoryBucket";

const NAME = "acme/api";
const KEY = "oci/state/acme__api.json";
const HEX = "ab".repeat(32);
const DIGEST = `sha256:${HEX}`;
const UPLOAD = "01KD3Q0V7M8N9P0QRSTVWXYZ12";
const GEN = `${UPLOAD}-abcd1234`;
const BLOB = `sha256/${HEX}/${UPLOAD}`;

const VERSION: LiveVersion = {
  gen: GEN,
  kind: "image",
  digest: DIGEST,
  mediaType: "application/vnd.oci.image.manifest.v1+json",
  size: 512,
  published: "2026-12-22T10:00:00Z",
};

interface TestContext extends RepoContext {
  sleeps: number[];
}

function context(bucket: R2Bucket, options: { name?: string } = {}): TestContext {
  const sleeps: number[] = [];
  let ids = 0;
  return {
    bucket,
    adapter: ociAdapter,
    name: options.name ?? NAME,
    now: new Date("2026-12-22T12:00:00Z"),
    newId: () => String(++ids).padStart(8, "0"),
    sleep: async (ms) => void sleeps.push(ms),
    concurrency: 1,
    sleeps,
  };
}

/** Adds a candidate named after `id`: the simplest change that is visible afterwards. */
function add(c: RepoContext, id: string) {
  return async (state: RepositoryState | null): Promise<Plan<number>> => {
    const base = state ?? emptyState(c.newId());
    const ref = `sha256/${HEX}/${id.padStart(26, "0")}`;
    const candidates = withEntry(base.candidates, ref, nextRevision(state));
    return { write: { ...base, candidates }, result: nextRevision(state) };
  };
}

const full = {
  format: 1,
  epoch: "e1",
  revision: 7,
  swept: 3,
  versions: {
    "1.0.0": VERSION,
    "untagged-x": { ...VERSION, kind: "untagged", released: "2026-12-22T12:00:00Z", yanked: true },
    sig: { ...VERSION, kind: "referrer", subject: DIGEST },
  },
  tags: { stable: { version: "1.0.0", digest: DIGEST } },
  candidates: { [BLOB]: 7 },
  condemned: [`pkg/0.9.0/${GEN}`],
  purge: { id: "p1" },
};

describe("parseState", () => {
  it("accepts a complete document and returns an equal, deeply frozen copy", () => {
    const state = parseState(full);
    expect(JSON.parse(JSON.stringify(state))).toEqual(full);
    for (const part of [
      state,
      state.versions,
      state.versions["1.0.0"],
      state.tags,
      state.tags.stable,
      state.candidates,
      state.condemned,
      state.purge,
    ]) {
      expect(Object.isFrozen(part)).toBe(true);
    }
    expect(state.versions["1.0.0"]).not.toBe(VERSION);
  });

  it("accepts an empty document as it is first written", () => {
    expect(parseState({ ...emptyState("e1"), revision: 1 })).toEqual({
      ...emptyState("e1"),
      revision: 1,
    });
  });

  const without = (key: string) =>
    Object.fromEntries(Object.entries(full).filter(([k]) => k !== key));
  const version = (change: object) => ({
    ...full,
    tags: {},
    versions: { "1.0.0": { ...VERSION, ...change } },
  });

  it.each<[string, unknown, string]>([
    ["null", null, "document is not an object"],
    ["a list", [], "document is not an object"],
    ["another format", { ...full, format: 2 }, "format is not supported"],
    ["no format", without("format"), "format is not supported"],
    ["a missing field", without("condemned"), "has no field condemned"],
    ["an unknown field", { ...full, extra: 1 }, 'unknown field "extra"'],
    ["an empty epoch", { ...full, epoch: "" }, "epoch"],
    ["revision 0", { ...full, revision: 0 }, "revision"],
    ["a fractional revision", { ...full, revision: 7.5 }, "revision"],
    ["swept after the revision", { ...full, swept: 8 }, "swept"],
    ["a list of versions", { ...full, versions: [] }, "versions is not an object"],
    ["a version named with /", { ...full, versions: { "a/b": VERSION } }, 'versions["a/b"]'],
    ["a version that is null", { ...full, versions: { a: null } }, 'versions["a"]'],
    ["a bad generation", version({ gen: UPLOAD }), ".gen"],
    ["an unknown kind", version({ kind: "chart" }), ".kind"],
    ["a digest without algorithm", version({ digest: HEX }), ".digest"],
    ["no media type", version({ mediaType: "" }), ".mediaType"],
    ["a negative size", version({ size: -1 }), ".size"],
    ["a bad timestamp", version({ published: "yesterday" }), ".published"],
    ["yanked: false", version({ yanked: false }), ".yanked"],
    ["a release that is no time", version({ released: "yesterday" }), ".released"],
    ["a bad subject", version({ subject: "x" }), ".subject"],
    ["an unknown version field", version({ note: "x" }), 'unknown field "note"'],
    [
      "a tag of a missing version",
      { ...full, tags: { a: { version: "2.0.0", digest: DIGEST } } },
      "not live",
    ],
    [
      "a tag with another digest",
      { ...full, tags: { a: { version: "1.0.0", digest: `sha256:${"0".repeat(64)}` } } },
      "another digest",
    ],
    ["a tag named like a version", { ...full, tags: { "1.0.0": full.tags.stable } }, "name of a"],
    ["a candidate that is no reference", { ...full, candidates: { x: 1 } }, 'candidates["x"]'],
    ["a candidate from the future", { ...full, candidates: { [BLOB]: 8 } }, "candidates"],
    ["condemned as a map", { ...full, condemned: {} }, "condemned is not a list"],
    ["a condemned key", { ...full, condemned: [`oci/blobs/${BLOB}`] }, "condemned[0]"],
    ["a condemned duplicate", { ...full, condemned: [BLOB, BLOB] }, "duplicates"],
    ["a purge without id", { ...full, purge: {} }, "purge has no field id"],
    ["purge: null", { ...full, purge: null }, "purge is not an object"],
  ])("rejects %s", (_, value, message) => {
    expect(() => parseState(value)).toThrow(MalformedStateError);
    expect(() => parseState(value)).toThrow(message);
  });

  it("is not confused by names that every object inherits", () => {
    const text = JSON.stringify({ ...full, tags: {} }).replace('"sig"', '"__proto__"');
    const state = parseState(JSON.parse(text));
    expect(entryOf(state.versions, "__proto__")?.kind).toBe("referrer");
    expect(entryOf(state.versions, "constructor")).toBeUndefined();
    expect(state.versions.constructor).toBeUndefined();
    expect(JSON.stringify(state)).toBe(text);

    const added = withEntry(withEntry({}, "__proto__", 1), "constructor", 2);
    expect(Object.keys(added)).toEqual(["__proto__", "constructor"]);
    expect(Object.keys(withoutEntry(added, "constructor", "missing"))).toEqual(["__proto__"]);
    expect(entryOf({}, "constructor")).toBeUndefined();
  });
});

/** A bucket that records its calls and what they returned. */
function recording(target: R2Bucket): { bucket: R2Bucket; calls: string[] } {
  const calls: string[] = [];
  const bucket = new Proxy(target, {
    get(t, method) {
      const value = Reflect.get(t, method, t) as unknown;
      if (typeof value !== "function") return value;
      return async (...args: unknown[]) => {
        const result: unknown = await (value as (...a: unknown[]) => unknown).apply(t, args);
        const kind =
          result === null ? "null" : "body" in (result as object) ? "body" : "metadata only";
        calls.push(`${String(method)}: ${kind}`);
        return result;
      };
    },
  });
  return { bucket, calls };
}

describe("readState", () => {
  it("answers null for a repository without a document", async () => {
    expect(await readState(context(new MemoryBucket()))).toEqual({ state: null, etag: null });
  });

  it.each<[string, () => R2Bucket]>([
    ["the memory bucket", () => new MemoryBucket()],
    ["Miniflare R2", () => env.R2_BUCKET],
  ])("does not download or parse an unchanged document again (%s)", async (_, create) => {
    const target = create();
    await target.put(KEY, JSON.stringify(full));
    const { bucket, calls } = recording(target);
    const c = context(bucket);
    const first = await readState(c);
    const second = await readState(c);
    expect(calls).toEqual(["get: body", "get: metadata only"]);
    expect(second.state).toBe(first.state);
    expect(second.etag).toBe(first.etag);

    await target.put(KEY, JSON.stringify({ ...full, revision: 8 }));
    expect((await readState(c)).state?.revision).toBe(8);
    expect(calls.at(-1)).toBe("get: body");
    await target.delete(KEY);
    expect(await readState(c)).toEqual({ state: null, etag: null });
  });

  it("does not let a caller change the cached document", async () => {
    const bucket = new MemoryBucket();
    await bucket.put(KEY, JSON.stringify(full));
    const c = context(bucket);
    const state = (await readState(c)).state as { versions: Record<string, unknown> };
    expect(() => {
      state.versions["1.0.0"] = null;
    }).toThrow(TypeError);
    expect(JSON.parse(JSON.stringify((await readState(c)).state))).toEqual(full);
  });

  it("keeps the documents of repositories apart", async () => {
    const bucket = new MemoryBucket();
    const a = context(bucket);
    const b = context(bucket, { name: "acme/web" });
    await mutateState(a, add(a, "1"));
    expect((await readState(b)).state).toBeNull();
    await mutateState(b, add(b, "2"));
    expect(Object.keys((await readState(a)).state?.candidates ?? {})).toHaveLength(1);
  });

  it("drops the least recently used documents beyond the size limit", async () => {
    const { bucket, calls } = recording(new MemoryBucket());
    const epoch = "e".repeat(Math.floor(MAX_CACHED_STATE_CHARS * 0.4));
    const contexts = ["a", "b", "c"].map((name) => context(bucket, { name }));
    const [a, b, last] = contexts as [TestContext, TestContext, TestContext];
    const create = async () => ({ write: emptyState(epoch), result: null });
    await mutateState(a, create);
    await mutateState(b, create);
    await readState(a);
    await mutateState(last, create);
    calls.length = 0;
    for (const c of [a, last, b]) await readState(c);
    expect(calls).toEqual(["get: metadata only", "get: metadata only", "get: body"]);
  });

  it.each([
    ["{", "is not JSON"],
    ["{}", "format"],
  ])("fails on the malformed document %j and leaves it alone", async (text, message) => {
    const bucket = new MemoryBucket();
    await bucket.put(KEY, text);
    const c = context(bucket);
    await expect(readState(c)).rejects.toThrow(message);
    await expect(mutateState(c, add(c, "1"))).rejects.toThrow(MalformedStateError);
    expect(await (await bucket.get(KEY))?.text()).toBe(text);
  });
});

describe("mutateState", () => {
  it("creates the document with revision 1 and then counts", async () => {
    const c = context(new MemoryBucket());
    expect(await mutateState(c, add(c, "1"))).toBe(1);
    expect(await mutateState(c, add(c, "2"))).toBe(2);
    const { state } = await readState(c);
    expect(state).toMatchObject({ epoch: "00000001", revision: 2, swept: 0 });
    expect(Object.values(state?.candidates ?? {})).toEqual([1, 2]);
    expect(c.sleeps).toEqual([]);
  });

  it("caches what it wrote", async () => {
    const { bucket, calls } = recording(new MemoryBucket());
    const c = context(bucket);
    await mutateState(c, add(c, "1"));
    await readState(c);
    expect(calls).toEqual(["get: null", "put: metadata only", "get: metadata only"]);
  });

  it("writes nothing when the plan keeps the state or throws", async () => {
    const { bucket, calls } = recording(new MemoryBucket());
    const c = context(bucket);
    expect(await mutateState(c, async () => ({ keep: "kept" }))).toBe("kept");
    const error = new Error("no");
    await expect(mutateState(c, () => Promise.reject(error))).rejects.toBe(error);
    expect(calls).toEqual(["get: null", "get: null"]);
  });

  it("refuses to store a document it could not read again", async () => {
    const bucket = new MemoryBucket();
    const c = context(bucket);
    const write = { ...emptyState("e1"), condemned: ["nonsense"] };
    await expect(mutateState(c, async () => ({ write, result: null }))).rejects.toThrow(
      MalformedStateError,
    );
    expect(bucket.keys()).toEqual([]);
  });

  it("plans again on the fresh state after a conflict", async () => {
    const c = context(new MemoryBucket());
    await mutateState(c, add(c, "1"));
    const seen: (number | undefined)[] = [];
    const result = await mutateState(c, async (state) => {
      seen.push(state?.revision);
      const planned = await add(c, "2")(state);
      if (seen.length <= 2) await mutateState(c, add(c, `9${seen.length}`));
      return planned;
    });
    expect(seen).toEqual([1, 2, 3]);
    expect(result).toBe(4);
    const { state } = await readState(c);
    expect(state?.revision).toBe(4);
    expect(Object.values(state?.candidates ?? {})).toEqual([1, 2, 3, 4]);
    expect(c.sleeps).toEqual([100, 200]);
  });

  it("lets one of two creators win and the other plan again", async () => {
    const c = context(new MemoryBucket());
    const seen: (string | null)[] = [];
    await mutateState(c, async (state) => {
      seen.push(state?.epoch ?? null);
      const planned = await add(c, "1")(state);
      if (state === null) await mutateState(c, add(c, "2"));
      return planned;
    });
    const { state } = await readState(c);
    // The epoch of the winner stays.
    expect(seen).toEqual([null, state?.epoch]);
    expect(state?.revision).toBe(2);
    expect(Object.keys(state?.candidates ?? {})).toHaveLength(2);
  });

  it("gives up with rate_limited when it loses every time", async () => {
    const c = context(new MemoryBucket());
    let plans = 0;
    const losing = mutateState(c, async (state) => {
      const planned = await add(c, "1")(state);
      await mutateState(c, add(c, `9${plans++}`));
      return planned;
    });
    await expect(losing).rejects.toMatchObject({ code: "rate_limited", status: 429 });
    expect(plans).toBe(MAX_STATE_ATTEMPTS);
    expect((await readState(c)).state?.revision).toBe(MAX_STATE_ATTEMPTS);
    expect(c.sleeps).toEqual([100, 200, 400, 800, 1600, 2000, 2000]);
  });

  it("waits and retries on R2's rate error", async () => {
    let failures = 2;
    const failPut = () => (failures-- > 0 ? { error: rateError(), applied: false } : null);
    const c = context(new MemoryBucket({ faults: { failPut } }));
    expect(await mutateState(c, add(c, "1"))).toBe(1);
    expect(c.sleeps).toEqual([1000, 2000]);
  });

  it("answers rate_limited when the rate error persists", async () => {
    const failPut = () => ({ error: rateError(), applied: false });
    const bucket = new MemoryBucket({ faults: { failPut } });
    const c = context(bucket);
    await expect(mutateState(c, add(c, "1"))).rejects.toMatchObject({
      code: "rate_limited",
      status: 429,
    });
    expect(c.sleeps).toEqual([1000, 2000, 2000, 2000, 2000, 2000, 2000]);
    expect(bucket.keys()).toEqual([]);
  });

  it.each([true, false])(
    "reports a put without a definite answer at once (applied: %s)",
    async (applied) => {
      const error = r2Error("put", "We encountered an internal error. Please try again.", 10001);
      let failing = false;
      const failPut = () => (failing ? { error, applied } : null);
      const c = context(new MemoryBucket({ faults: { failPut } }));
      await mutateState(c, add(c, "1"));
      const { etag } = await readState(c);
      failing = true;
      const failure: unknown = await mutateState(c, add(c, "2")).catch((e: unknown) => e);
      expect(failure).toBeInstanceOf(AmbiguousWriteError);
      expect(failure).toMatchObject({ baseEtag: etag, cause: error });
      expect(c.sleeps).toEqual([]);
      const after = await readState(c);
      expect(after.state?.revision).toBe(applied ? 2 : 1);
      expect(after.etag !== etag).toBe(applied);
    },
  );

  it("marks the object while there is work", async () => {
    const bucket = new MemoryBucket();
    const c = context(bucket);
    const set = async (change: Partial<RepositoryState>) => {
      await mutateState(c, async (state) => ({
        write: { ...(state ?? emptyState("e1")), ...change },
        result: null,
      }));
      return (await bucket.head(KEY))?.customMetadata;
    };
    expect(await set({})).toEqual({});
    expect(await set({ candidates: { [BLOB]: 1 } })).toEqual({ work: "1" });
    expect(await set({ candidates: {} })).toEqual({});
    expect(await set({ condemned: [BLOB] })).toEqual({ work: "1" });
    expect(await set({ condemned: [], purge: { id: "p1" } })).toEqual({ work: "1" });
    expect(await set({ purge: undefined })).toEqual({});
    expect(hasPendingWork(emptyState("e1"))).toBe(false);
  });
});

describe("mutateState under every interleaving", () => {
  function adders(count: number, options: { name?: string; crashable?: string[] } = {}): Scenario {
    const names = ["A", "B", "C"].slice(0, count);
    return {
      actors: Object.fromEntries(
        names.map((id) => [
          id,
          (bucket: R2Bucket) => {
            const c = context(bucket, options);
            return mutateState(c, add(c, id));
          },
        ]),
      ),
      crashable: options.crashable,
      check: async ({ bucket, outcomes }) => {
        const { state } = await readState(context(bucket, options));
        const done = names.filter((id) => outcomes[id]?.status === "done");
        const present = Object.keys(state?.candidates ?? {}).map((ref) => ref.slice(-1));
        const problems = done.filter((id) => !present.includes(id)).map((id) => `${id} is lost`);
        // An actor that has not finished has written nothing: its write is its last call.
        if ((state?.revision ?? 0) !== done.length) problems.push("wrong revision");
        if (present.length !== done.length) problems.push("wrong number of keys");
        if (names.some((id) => outcomes[id]?.status === "failed")) problems.push("an actor failed");
        return problems;
      },
    };
  }

  it("keeps the change of each of two actors", async () => {
    const result = await explore(adders(2), { prune: false });
    // 6 orders of two reads and two writes; the loser of the interleaved ones runs again.
    expect(result).toMatchObject({ schedules: 6, longest: 6, violations: 0 });
  });

  it("keeps the change of each of three actors, one of which may crash", async () => {
    const scenario = adders(3, { crashable: ["A"] });
    const result = await explore(scenario);
    expect(result.first).toBeNull();
    // Longest: 3 reads and 3 writes, then 2 and 2, then 1 and 1.
    expect(result).toMatchObject({ schedules: 92, pruned: 110, states: 365, longest: 12 });
    // Pruning skips repeated work, not states.
    const full = await explore(scenario, { prune: false });
    expect(full).toMatchObject({ schedules: 1302, states: 365, violations: 0 });
  });

  it("loses a change when the bucket ignores the condition (negative control)", async () => {
    const result = await explore(adders(2), { faults: { ignoreOnlyIf: (key) => key === KEY } });
    expect(result.violations).toBeGreaterThan(0);
    expect(result.first?.schedule).toEqual(["A", "B", "A", "B"]);
  });

  it("behaves the same on Miniflare R2", async () => {
    const scenario = adders(2, { name: "acme/replayed" });
    const schedule = ["A", "B", "A", "B", "B", "B"];
    const memory = await replay(scenario, schedule, new MemoryBucket());
    const r2 = await replay(scenario, schedule, env.R2_BUCKET);
    expect(memory.problems).toEqual([]);
    expect(r2.trace).toEqual(memory.trace);
    expect(r2.outcomes).toEqual(memory.outcomes);
  });
});
