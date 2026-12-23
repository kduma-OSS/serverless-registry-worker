import { describe, expect, it } from "vitest";
import { collect } from "../../../src/core/repository/gc";
import { type ReindexCursor, reindexStep } from "../../../src/core/repository/reindex";
import { rfc3339 } from "../../../src/core/time";
import { MemoryBucket } from "../../support/memoryBucket";
import {
  blob,
  context,
  damage,
  input,
  keysOf,
  LATER,
  NOW,
  patchState,
  publish,
  putBlob,
  STATE_KEY,
  stateOf,
  UNLIMITED,
  uploadId,
} from "../../support/repository";
import { commitGeneration } from "../../../src/core/repository/commit";

const LAYER = await blob("layer");
const ROOTS = await Promise.all(["root 0", "root 1", "root 2"].map(blob));
const EXHAUSTED = { exhausted: () => true };
const INDEX = "oci/index/acme__api/";
const SCRATCH = "oci/gc/acme__api.json";

/** 1.0, 1.1 and 1.2, which share a layer. */
async function repository(): Promise<MemoryBucket> {
  const bucket = new MemoryBucket();
  for (const [i, root] of ROOTS.entries()) {
    const tags = i === 0 ? ["stable"] : [];
    await publish(bucket, `1.${i}`, uploadId("ABC"[i] ?? "", 48), [root, LAYER], { tags });
  }
  return bucket;
}

async function run(bucket: R2Bucket, budget = UNLIMITED) {
  const c = context(bucket, "r");
  const steps = [];
  let next: ReindexCursor | null = null;
  do {
    const step = await reindexStep(c, next, budget);
    steps.push(step);
    ({ next } = step);
  } while (next !== null && steps.length < 20);
  return steps;
}

describe("a reindex", () => {
  it("writes all entries again, step by step, and leaves the state alone", async () => {
    const bucket = await repository();
    const before = await stateOf(bucket);
    const entries = await keysOf(bucket, INDEX);
    await bucket.delete(entries);
    const steps = await run(bucket, EXHAUSTED);
    expect(steps.map(({ manifests }) => manifests)).toEqual([1, 2, 3]);
    expect(steps[0]).toMatchObject({ damaged: [], recovered: false });
    expect(await keysOf(bucket, INDEX)).toEqual(entries);
    expect(await damage(bucket)).toEqual([]);
    expect(await stateOf(bucket)).toEqual(before);
  });

  it("names the versions whose manifest is damaged and goes on", async () => {
    const bucket = await repository();
    const { gen } = (await stateOf(bucket)).versions["1.0"] ?? {};
    await bucket.put(`oci/pkg/acme__api/1.0/${gen}.json`, "{");
    await bucket.delete(await keysOf(bucket, INDEX));
    expect(await run(bucket)).toEqual([
      { manifests: 2, damaged: ["1.0"], recovered: false, next: null },
    ]);
    expect(await keysOf(bucket, INDEX)).toHaveLength(4);
  });

  it("is refused while the repository is being deleted", async () => {
    const bucket = await repository();
    await patchState(bucket, () => ({ purge: { id: "p" } }));
    await expect(run(bucket)).rejects.toMatchObject({ code: "rate_limited" });
  });
});

describe("the recovery of a lost state document", () => {
  it("adopts every version, without yanks and manual tags", async () => {
    for (const budget of [UNLIMITED, EXHAUSTED]) {
      const bucket = await repository();
      await patchState(bucket, ({ versions }) => ({
        versions: { ...versions, "1.1": { ...versions["1.1"], yanked: true } as never },
      }));
      const before = await stateOf(bucket);
      await bucket.delete([STATE_KEY, ...(await keysOf(bucket, INDEX))]);
      const steps = await run(bucket, budget);
      expect(steps.at(-1)).toEqual({ manifests: 3, damaged: [], recovered: true, next: null });
      expect(steps).toHaveLength(budget === UNLIMITED ? 1 : 3);
      const { versions, tags, epoch } = await stateOf(bucket);
      const { yanked, ...unyanked } = before.versions["1.1"] ?? {};
      expect(yanked).toBe(true);
      // Which of them had a tag is not known, so retention counts from now for all.
      const released = rfc3339(NOW);
      expect(versions).toEqual(
        Object.fromEntries(
          Object.entries({ ...before.versions, "1.1": unyanked }).map(([v, live]) => [
            v,
            { ...live, released },
          ]),
        ),
      );
      expect(tags).toEqual({});
      expect(epoch).not.toBe(before.epoch);
      expect(await damage(bucket)).toEqual([]);
      expect(await keysOf(bucket, SCRATCH)).toEqual([]);
    }
  });

  it("chooses the newest generation of a version that is complete", async () => {
    const bucket = await repository();
    const live = (await stateOf(bucket)).versions["1.0"]?.gen ?? "";
    // A newer one, whose layer is missing, and one that is not readable at all.
    const [, root = LAYER] = ROOTS;
    const other = new MemoryBucket();
    const newer = uploadId("N", 1);
    const { gen } = await publish(other, "1.0", newer, [root, LAYER]);
    const key = `oci/pkg/acme__api/1.0/${gen}.json`;
    await bucket.put(key, await ((await other.get(key)) as R2ObjectBody).text());
    await putBlob(bucket, root, newer);
    const newest = `oci/pkg/acme__api/1.0/${uploadId("M", 0)}-x0000001.json`;
    await bucket.put(newest, "{");
    await bucket.delete(STATE_KEY);
    await run(bucket);
    expect((await stateOf(bucket)).versions["1.0"]?.gen).toBe(live);
    // What is not adopted stays, also after a collection: only a full scan nominates it.
    await collect(context(bucket, "g", LATER), UNLIMITED);
    expect(await keysOf(bucket, "oci/pkg/acme__api/1.0/")).toHaveLength(3);

    await putBlob(bucket, LAYER, newer);
    await bucket.delete(STATE_KEY);
    await run(bucket);
    expect((await stateOf(bucket)).versions["1.0"]?.gen).toBe(gen);
    expect(await damage(bucket)).toEqual([]);
  });

  it("names the versions it cannot adopt", async () => {
    const bucket = await repository();
    const id = uploadId("A", 48);
    await bucket.delete([STATE_KEY, `oci/blobs/acme__api/sha256/${ROOTS[0]?.hex}/${id}`]);
    expect(await run(bucket)).toMatchObject([{ damaged: ["1.0"], recovered: true }]);
    expect(Object.keys((await stateOf(bucket)).versions)).toEqual(["1.1", "1.2"]);
  });

  it("cannot be continued with a foreign cursor, or without its progress", async () => {
    const bucket = await repository();
    await bucket.delete(STATE_KEY);
    const c = context(bucket, "r");
    const { next } = await reindexStep(c, null, EXHAUSTED);
    for (const cursor of [{ recovery: "other" }, { after: "1.0", manifests: 1 }]) {
      await expect(reindexStep(c, cursor, UNLIMITED)).rejects.toMatchObject({
        code: "invalid_request",
      });
    }
    await bucket.delete(SCRATCH);
    await expect(reindexStep(c, next, UNLIMITED)).rejects.toMatchObject({
      code: "invalid_request",
    });
  });

  it("continues as a reindex when another one was faster", async () => {
    const bucket = await repository();
    await bucket.delete(STATE_KEY);
    const c = context(bucket, "r");
    const { next } = await reindexStep(c, null, EXHAUSTED);
    await reindexStep(context(bucket, "s"), null, UNLIMITED);
    const state = await stateOf(bucket);
    expect(await reindexStep(c, next, UNLIMITED)).toEqual({
      manifests: 3,
      damaged: [],
      recovered: false,
      next: null,
    });
    expect(await stateOf(bucket)).toEqual(state);
  });

  it("leaves an upload that began before it unusable", async () => {
    const bucket = await repository();
    const { epoch } = await stateOf(bucket);
    const id = uploadId("P", 1);
    await putBlob(bucket, LAYER, id);
    const late = input("2.0", id, [LAYER], { epoch });
    await bucket.delete(STATE_KEY);
    const lost = commitGeneration(context(bucket, "p"), late);
    await expect(lost).rejects.toMatchObject({ code: "repository_unavailable" });
    await run(bucket);
    const stale = commitGeneration(context(bucket, "p"), late);
    await expect(stale).rejects.toMatchObject({ code: "upload_stale" });
  });
});
