import { describe, expect, it } from "vitest";
import { type ScanCursor, scanStep } from "../../../src/core/repository/scan";
import { deleteVersion } from "../../../src/core/repository/modify";
import { MAX_CANDIDATES, withoutEntry } from "../../../src/core/repository/state";
import { MemoryBucket } from "../../support/memoryBucket";
import {
  blob,
  type Blob,
  context,
  damage,
  keysOf,
  leftovers,
  NOW,
  patchState,
  publish,
  putBlob,
  stateOf,
  UNLIMITED,
  uploadId,
} from "../../support/repository";

const LAYER = await blob("layer");
const ROOT_0 = await blob("root 0");
const ROOT_1 = await blob("root 1");
const LOST = await blob("lost");
const A = uploadId("A", 48);
const B = uploadId("B", 48);
const EXHAUSTED = { exhausted: () => true };

async function repository(): Promise<MemoryBucket> {
  const bucket = new MemoryBucket();
  await publish(bucket, "1.0", A, [ROOT_0, LAYER], { tags: ["stable"] });
  await publish(bucket, "1.1", B, [ROOT_1, LAYER]);
  // The second copy of the layer is a candidate of the publish already; start without any.
  await patchState(bucket, () => ({ candidates: {} }));
  return bucket;
}

async function run(
  bucket: R2Bucket,
  options: { dryRun?: boolean; budget?: typeof UNLIMITED } = {},
) {
  const { dryRun = false, budget = UNLIMITED } = options;
  const c = context(bucket, "s", NOW);
  const total = { scanned: 0, candidates: 0, deleted: 0, steps: 0 };
  let next: ScanCursor | null = null;
  do {
    const step = await scanStep(c, next, { dryRun, budget });
    total.scanned += step.scanned;
    total.candidates += step.candidates;
    total.deleted += step.deleted;
    total.steps += 1;
    ({ next } = step);
  } while (next !== null && total.steps < 50);
  return total;
}

const ref = (of: Blob, id: string) => `sha256/${of.hex}/${id}`;

describe("the full scan", () => {
  it("finds nothing in a repository without garbage", async () => {
    const bucket = await repository();
    const before = await bucket.list();
    // Two manifests, four blobs and four entries.
    expect(await run(bucket)).toEqual({ scanned: 10, candidates: 0, deleted: 0, steps: 1 });
    expect((await bucket.list()).objects.map((o) => o.etag)).toEqual(
      before.objects.map((o) => o.etag),
    );
  });

  it("finds an orphan blob and deletes it once its grace period is over", async () => {
    for (const budget of [UNLIMITED, EXHAUSTED]) {
      const bucket = await repository();
      const young = uploadId("Y", 1);
      await putBlob(bucket, LOST, uploadId("K", 48));
      await putBlob(bucket, LOST, young);
      const keys = await keysOf(bucket);
      const state = await stateOf(bucket);
      const dry = await run(bucket, { dryRun: true, budget });
      expect(dry).toMatchObject({ scanned: 12, candidates: 2, deleted: 1 });
      expect(await keysOf(bucket)).toEqual(keys);
      expect(await stateOf(bucket)).toEqual(state);

      expect(await run(bucket, { budget })).toMatchObject({ candidates: 2, deleted: 1 });
      expect(Object.keys((await stateOf(bucket)).candidates)).toEqual([ref(LOST, young)]);
      expect(await damage(bucket)).toEqual([]);
      expect(await leftovers(bucket, [])).toEqual([]);
    }
  });

  describe("a dry run reports what the run after it deletes", () => {
    /** An object that nothing knows of, and an index entry whose manifest is gone. */
    const litter = async (bucket: R2Bucket) => {
      await putBlob(bucket, LOST, uploadId("K", 48));
      const gone = `${uploadId("G", 48)}-G0000001`;
      await bucket.put(`oci/index/acme__api/digests/${LOST.hex}/0.9/${gone}`, "");
      await bucket.put(`oci/index/acme__api/referrers/${LOST.hex}/0.9/${gone}`, "");
    };
    it.each<[string, (bucket: MemoryBucket) => Promise<unknown>, number]>([
      ["nothing else", () => Promise.resolve(), 3],
      [
        "a generation that nothing knows of",
        (bucket) =>
          patchState(bucket, ({ versions }) => ({
            versions: withoutEntry(versions, "1.0"),
            tags: {},
          })),
        // Its manifest and its two blobs; its entries go with the manifest and are not counted.
        6,
      ],
      [
        "a deleted version",
        (bucket) => deleteVersion(context(bucket, "d"), { version: "1.0", allows: () => true }),
        6,
      ],
    ])("with %s", async (_, change, expected) => {
      for (const budget of [UNLIMITED, EXHAUSTED]) {
        const bucket = await repository();
        await litter(bucket);
        await change(bucket);
        const dry = await run(bucket, { dryRun: true, budget });
        const wet = await run(bucket, { budget });
        expect({ dry: dry.deleted, wet: wet.deleted }).toEqual({ dry: expected, wet: expected });
        expect(dry.candidates).toBe(wet.candidates);
        expect(await leftovers(bucket, [])).toEqual([]);
        expect((await run(bucket, { dryRun: true, budget })).deleted).toBe(0);
      }
    });
  });

  it("finds the objects of a version that was deleted with a damaged manifest", async () => {
    const bucket = await repository();
    const { gen } = (await stateOf(bucket)).versions["1.0"] ?? {};
    await bucket.put(`oci/pkg/acme__api/1.0/${gen}.json`, "{");
    const deleted = await deleteVersion(context(bucket, "d"), {
      version: "1.0",
      allows: () => true,
    });
    expect(deleted.damaged).toBe(true);
    // Two blobs and two entries, whose manifest goes with the first collection.
    const first = await run(bucket);
    const second = await run(bucket);
    expect(first.deleted + second.deleted).toBe(5);
    expect(await damage(bucket)).toEqual([]);
    expect(await leftovers(bucket, [])).toEqual([]);
  });

  it("finds a manifest that is not live, with its entries", async () => {
    const bucket = await repository();
    // As after a recovery: nothing tells about the generation that was not adopted.
    await patchState(bucket, ({ versions }) => ({
      versions: withoutEntry(versions, "1.0"),
      tags: {},
    }));
    expect(await run(bucket)).toMatchObject({ candidates: 3, deleted: 3 });
    expect(await leftovers(bucket, [])).toEqual([]);
  });

  it("marks nothing when a live manifest cannot be read, not even in a dry run", async () => {
    const bucket = await repository();
    await putBlob(bucket, LOST, uploadId("K", 48));
    const { gen } = (await stateOf(bucket)).versions["1.1"] ?? {};
    await bucket.delete(`oci/pkg/acme__api/1.1/${gen}.json`);
    const state = await stateOf(bucket);
    for (const dryRun of [true, false]) {
      await expect(run(bucket, { dryRun })).rejects.toMatchObject({ code: "internal_error" });
    }
    expect(await stateOf(bucket)).toEqual(state);
  });

  it("does no harm without an index: collection decides from the manifests", async () => {
    const bucket = await repository();
    await bucket.delete(await keysOf(bucket, "oci/index/"));
    const blobs = await keysOf(bucket, "oci/blobs/");
    // All but the second copy of the layer are referenced.
    expect(await run(bucket)).toMatchObject({ candidates: 4, deleted: 0 });
    expect(await keysOf(bucket, "oci/blobs/")).toEqual(blobs);
    expect((await stateOf(bucket)).candidates).toEqual({});
  });

  it("does not let the state document grow without bounds", async () => {
    const bucket = await repository();
    const known = Array.from({ length: MAX_CANDIDATES - 1 }, (_, i) => [
      `sha256/${String(i).padStart(64, "0")}/${uploadId("Z", 0)}`,
      1,
    ]);
    await patchState(bucket, () => ({
      candidates: Object.fromEntries(known) as Record<string, number>,
    }));
    await putBlob(bucket, LOST, uploadId("K", 0));
    await putBlob(bucket, LOST, uploadId("H", 0));
    expect(await run(bucket)).toMatchObject({ candidates: 1 });
    expect(Object.keys((await stateOf(bucket)).candidates)).toHaveLength(MAX_CANDIDATES);
  });

  it("is refused while the repository is being deleted", async () => {
    const bucket = await repository();
    await patchState(bucket, () => ({ purge: { id: "p" } }));
    await expect(run(bucket)).rejects.toMatchObject({ code: "rate_limited" });
  });
});
