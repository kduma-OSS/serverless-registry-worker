import { describe, expect, it, vi } from "vitest";
import {
  deleteVersion,
  removeTag,
  setTag,
  setYanked,
  type VersionPredicate,
} from "../../../src/core/repository/modify";
import {
  AmbiguousWriteError,
  MAX_CANDIDATES,
  type RepoContext,
} from "../../../src/core/repository/state";
import { MemoryBucket, type MemoryFaults } from "../../support/memoryBucket";
import {
  blob,
  context,
  damage,
  keysOf,
  patchState,
  publish,
  recording,
  STATE_KEY,
  stateOf,
  untracked,
  uploadId,
} from "../../support/repository";

const LAYER = await blob("layer");
const ROOT_0 = await blob("root 0");
const ROOT_1 = await blob("root 1");
const A = uploadId("A", 48);
const B = uploadId("B", 48);
const DIGEST_0 = `sha256:${ROOT_0.hex}`;
const DIGEST_1 = `sha256:${ROOT_1.hex}`;
const REF_0 = `pkg/1.0/${A}-A0000001`;

const allows = () => true;
const refuse =
  (...versions: string[]): VersionPredicate =>
  (version) =>
    !versions.includes(version);

/** 1.0, tagged stable and prod, and 1.1. */
async function repository(faults?: MemoryFaults): Promise<MemoryBucket> {
  const bucket = new MemoryBucket({ faults });
  await publish(bucket, "1.0", A, [ROOT_0, LAYER], { tags: ["stable", "prod"] });
  await publish(bucket, "1.1", B, [ROOT_1, LAYER]);
  return bucket;
}

type Operation = (c: RepoContext, allows: VersionPredicate) => Promise<unknown>;

const yank: Operation = (c, a) => setYanked(c, { version: "1.0", yanked: true, allows: a });
const unyank: Operation = (c, a) => setYanked(c, { version: "1.0", yanked: false, allows: a });
const tag: Operation = (c, a) =>
  setTag(c, { tag: "stable", version: "1.1", digest: DIGEST_1, allows: a });
const untag: Operation = (c, a) => removeTag(c, { tag: "stable", allows: a });
const remove: Operation = (c, a) => deleteVersion(c, { version: "1.0", allows: a });
const operations: [string, Operation][] = [
  ["yank", yank],
  ["unyank", unyank],
  ["tag", tag],
  ["untag", untag],
  ["delete", remove],
];

describe.each(operations)("%s", (_, operation) => {
  it("needs a repository, and waits for a package delete", async () => {
    const empty = new MemoryBucket();
    await expect(operation(context(empty), allows)).rejects.toMatchObject({ code: "not_found" });
    expect(empty.keys()).toEqual([]);
    const bucket = await repository();
    await patchState(bucket, () => ({ purge: { id: "p" } }));
    const before = bucket.fingerprint();
    await expect(operation(context(bucket), allows)).rejects.toMatchObject({
      code: "rate_limited",
    });
    expect(bucket.fingerprint()).toBe(before);
  });

  it("asks for permission again on a fresh state", async () => {
    const store = await repository();
    if (operation === unyank) await yank(context(store), allows);
    let permitted = true;
    const { bucket } = recording(store, async (call) => {
      if (call !== `put ${STATE_KEY}` || !permitted) return;
      permitted = false;
      await patchState(store, () => ({}));
    });
    const before = (await stateOf(store)).versions;
    await expect(operation(context(bucket), () => permitted)).rejects.toMatchObject({
      // For an untag a tag that is not the caller's is as good as missing.
      code: operation === untag ? "not_found" : "forbidden",
    });
    expect((await stateOf(store)).versions).toEqual(before);
  });

  it("recognises its own write after an unclear answer, and repeats none", async () => {
    for (const applied of [true, false]) {
      let armed = false;
      let puts = 0;
      const bucket = await repository({
        failPut: (key) => {
          if (!armed || key !== STATE_KEY) return null;
          puts++;
          return { error: new Error("connection lost"), applied };
        },
      });
      if (operation === unyank) await yank(context(bucket), allows);
      armed = true;
      const result = operation(context(bucket), allows);
      if (applied) await result;
      else await expect(result).rejects.toThrow(AmbiguousWriteError);
      expect(puts).toBe(1);
      expect(await damage(bucket)).toEqual([]);
      expect(await untracked(bucket)).toEqual([]);
    }
  });
});

describe("setYanked", () => {
  it("sets and clears the mark in the state only, and keeps the tags", async () => {
    const bucket = await repository();
    const manifests = await keysOf(bucket, "oci/pkg/");
    const { tags } = await stateOf(bucket);
    expect(await yank(context(bucket), allows)).toMatchObject({ yanked: true });
    let state = await stateOf(bucket);
    expect(state.versions["1.0"]?.yanked).toBe(true);
    expect(state.versions["1.1"]).not.toHaveProperty("yanked");
    expect(state.tags).toEqual(tags);
    expect(await unyank(context(bucket), allows)).not.toHaveProperty("yanked");
    state = await stateOf(bucket);
    expect(state.versions["1.0"]).not.toHaveProperty("yanked");
    expect(state.tags).toEqual(tags);
    expect(await keysOf(bucket, "oci/pkg/")).toEqual(manifests);
  });

  it("writes nothing when nothing changes", async () => {
    const bucket = await repository();
    const before = bucket.fingerprint();
    await unyank(context(bucket), allows);
    expect(bucket.fingerprint()).toBe(before);
  });
});

describe("setTag", () => {
  it("creates and moves a tag", async () => {
    const bucket = await repository();
    const target = { version: "1.1", digest: DIGEST_1 };
    expect(await setTag(context(bucket), { ...target, tag: "edge", allows })).toEqual(target);
    expect(await tag(context(bucket), allows)).toEqual(target);
    expect((await stateOf(bucket)).tags).toEqual({
      edge: target,
      stable: target,
      prod: { version: "1.0", digest: DIGEST_0 },
    });
  });

  it("writes nothing when the tag is there already", async () => {
    const bucket = await repository();
    const before = bucket.fingerprint();
    await setTag(context(bucket), { tag: "stable", version: "1.0", digest: DIGEST_0, allows });
    expect(bucket.fingerprint()).toBe(before);
  });

  it.each<[string, Partial<Parameters<typeof setTag>[1]>, string]>([
    ["a missing version", { version: "2.0" }, "not_found"],
    ["another digest", { digest: DIGEST_0 }, "tag_conflict"],
    ["the name of a version", { tag: "1.0" }, "tag_conflict"],
    ["a target out of scope", { allows: refuse("1.1") }, "forbidden"],
    ["a holder out of scope", { allows: refuse("1.0") }, "forbidden"],
  ])("refuses %s", async (_, change, code) => {
    const bucket = await repository();
    const before = bucket.fingerprint();
    const wanted = { tag: "stable", version: "1.1", digest: DIGEST_1, allows, ...change };
    await expect(setTag(context(bucket), wanted)).rejects.toMatchObject({ code });
    expect(bucket.fingerprint()).toBe(before);
  });
});

describe("removeTag", () => {
  it("removes the tag alone, for good", async () => {
    const bucket = await repository();
    await untag(context(bucket), allows);
    expect(Object.keys((await stateOf(bucket)).tags)).toEqual(["prod"]);
    await expect(untag(context(bucket), allows)).rejects.toMatchObject({ code: "not_found" });
  });

  it("answers for a holder out of scope as for a missing tag", async () => {
    const bucket = await repository();
    const answer = (tag: string, a: VersionPredicate) =>
      removeTag(context(bucket), { tag, allows: a }).then(
        () => "removed",
        (e: Error & { code: string }) => `${e.code} ${e.message.replace(tag, "<tag>")}`,
      );
    const foreign = await answer("stable", refuse("1.0"));
    expect(foreign).toBe(await answer("none", allows));
    expect(foreign).toMatch(/^not_found /);
    expect(foreign).not.toContain("1.0");
  });
});

describe("deleteVersion", () => {
  it("is not refused by a full list of candidates, but says so", async () => {
    const warnings: unknown[] = [];
    vi.spyOn(console, "warn").mockImplementation((line) => void warnings.push(JSON.parse(line)));
    const bucket = await repository();
    const refs = Array.from({ length: MAX_CANDIDATES }, (_, i): [string, number] => [
      `sha256/${i.toString(16).padStart(64, "0")}/${uploadId("C")}`,
      1,
    ]);
    await patchState(bucket, () => ({ candidates: Object.fromEntries(refs) }));
    await remove(context(bucket), allows);
    expect(Object.keys((await stateOf(bucket)).candidates)).toHaveLength(MAX_CANDIDATES + 2);
    expect(warnings).toEqual([
      {
        event: "repository_candidates_over_limit",
        repository: "oci/acme/api",
        candidates: MAX_CANDIDATES + 2,
        limit: MAX_CANDIDATES,
      },
    ]);
    // Only a write that adds some does.
    await setYanked(context(bucket), { version: "1.1", yanked: true, allows });
    expect(warnings).toHaveLength(1);
    vi.restoreAllMocks();
  });

  it("records the blobs and the manifest, then removes the manifest and its entries", async () => {
    const store = await repository();
    const { bucket, calls } = recording(store);
    expect(await remove(context(bucket), allows)).toMatchObject({
      live: { digest: DIGEST_0 },
      damaged: false,
    });
    expect(calls.map((call) => call.replace(/ .*\//, " "))).toEqual([
      "get acme__api.json",
      `get ${A}-A0000001.json`,
      "put acme__api.json",
      // Two entries in one call.
      `delete ${A}-A0000001`,
      `delete ${A}-A0000001.json`,
    ]);
    const state = await stateOf(store);
    expect(Object.keys(state.versions)).toEqual(["1.1"]);
    expect(state.tags).toEqual({});
    expect(state.condemned).toEqual([REF_0]);
    expect(state.candidates).toEqual({
      [`sha256/${ROOT_0.hex}/${A}`]: state.revision,
      [`sha256/${LAYER.hex}/${A}`]: state.revision,
    });
    // The blobs stay: only garbage collection knows whether another version needs them.
    expect(await keysOf(store, "oci/blobs/")).toHaveLength(4);
    expect(await damage(store)).toEqual([]);
    expect(await untracked(store, [A, B])).toEqual([]);
    await expect(remove(context(store), allows)).rejects.toMatchObject({ code: "not_found" });
  });

  it("refreshes the revision of a blob that already is a candidate", async () => {
    const bucket = await repository();
    const layer = `sha256/${LAYER.hex}/${A}`;
    await patchState(bucket, () => ({ candidates: { [layer]: 1 } }));
    await remove(context(bucket), allows);
    const state = await stateOf(bucket);
    expect(state.candidates[layer]).toBe(state.revision);
  });

  it("succeeds although the manifest cannot be removed yet", async () => {
    const store = await repository();
    const { bucket } = recording(store, (call) => {
      if (call.startsWith("delete")) throw new Error("R2 is down");
    });
    await remove(context(bucket), allows);
    expect((await stateOf(store)).condemned).toEqual([REF_0]);
    expect(await untracked(store, [A, B])).toEqual([]);
  });

  it("changes nothing when the manifest cannot be read", async () => {
    const store = await repository();
    const before = store.fingerprint();
    const { bucket } = recording(store, (call) => {
      if (call.startsWith("get oci/pkg/")) throw new Error("R2 is down");
    });
    await expect(remove(context(bucket), allows)).rejects.toThrow("R2 is down");
    expect(store.fingerprint()).toBe(before);
  });

  it("deletes a version whose manifest is damaged, leaving its blobs to a full scan", async () => {
    const bucket = await repository();
    await bucket.put(`oci/${REF_0.replace("pkg/", "pkg/acme__api/")}.json`, "{");
    expect(await remove(context(bucket), allows)).toMatchObject({ damaged: true });
    const state = await stateOf(bucket);
    expect(Object.keys(state.versions)).toEqual(["1.1"]);
    expect(state.candidates).toEqual({});
    expect(state.condemned).toEqual([REF_0]);
  });

  it("reads the manifest of the version that is live at the end", async () => {
    const store = await repository();
    const again = uploadId("C", 1);
    let replaced = false;
    const { bucket } = recording(store, async (call) => {
      if (call !== `put ${STATE_KEY}` || replaced) return;
      replaced = true;
      await remove(context(store, "d"), allows);
      await publish(store, "1.0", again, [ROOT_1]);
    });
    await remove(context(bucket), allows);
    const state = await stateOf(store);
    expect(state.versions["1.0"]).toBeUndefined();
    expect(state.condemned).toEqual([REF_0, `pkg/1.0/${again}-C0000001`]);
    expect(Object.keys(state.candidates)).toContain(`sha256/${ROOT_1.hex}/${again}`);
    expect(await untracked(store, [A, B, again])).toEqual([]);
  });
});
