import { describe, expect, it } from "vitest";
import { type Budget, collect, GRACE_MS } from "../../../src/core/repository/gc";
import { deleteVersion } from "../../../src/core/repository/modify";
import type { RepositoryState } from "../../../src/core/repository/state";
import { MemoryBucket } from "../../support/memoryBucket";
import {
  blob,
  context,
  damage,
  HOUR,
  keysOf,
  LATER,
  leftovers,
  NOW,
  patchState,
  publish,
  putBlob,
  recording,
  STATE_KEY,
  stateOf,
  UNLIMITED,
  untracked,
  uploadId,
} from "../../support/repository";

const LAYER = await blob("layer");
const ORPHAN = await blob("orphan");
const ROOTS = await Promise.all(["root 0", "root 1", "root 2", "root 3"].map(blob));
const A = uploadId("A", 48);
const B = uploadId("B", 48);
const LOST = uploadId("X", 48);
const SCRATCH = "oci/gc/acme__api.json";
const LAYER_A = `sha256/${LAYER.hex}/${A}`;
const ORPHAN_REF = `sha256/${ORPHAN.hex}/${LOST}`;
const ORPHAN_KEY = `oci/blobs/acme__api/${ORPHAN_REF}`;

const allows = () => true;
/** One piece of work per call. */
const EXHAUSTED: Budget = { exhausted: () => true };

const root = (i: number) => {
  const found = ROOTS[i];
  if (found === undefined) throw new Error("There is no such root.");
  return found;
};

/** Versions v0, v1, … of one shared layer, and an unreferenced blob that is a candidate. */
async function repository(versions = 1): Promise<MemoryBucket> {
  const bucket = new MemoryBucket();
  for (let i = 0; i < versions; i++) {
    await publish(bucket, `v${i}`, uploadId("ABCD".charAt(i), 48), [root(i), LAYER]);
  }
  await putBlob(bucket, ORPHAN, LOST);
  await patchState(bucket, () => ({ candidates: { [ORPHAN_REF]: 1 } }));
  return bucket;
}

const run = (bucket: R2Bucket, budget = UNLIMITED, page?: number) =>
  collect(context(bucket), budget, page);

describe("collect", () => {
  it("deletes an unreferenced candidate, condemning it first", async () => {
    const store = await repository();
    const seen: Partial<RepositoryState>[] = [];
    const { bucket } = recording(store, async (call) => {
      if (call.startsWith("delete oci/blobs/")) seen.push(await stateOf(store));
    });
    expect(await run(bucket)).toEqual({ outcome: "done", deleted: 1, condemned: 1 });
    expect(seen).toMatchObject([{ condemned: [ORPHAN_REF], candidates: {} }]);
    const state = await stateOf(store);
    expect(state).toMatchObject({ condemned: [], candidates: {}, swept: state.revision });
    expect(await store.head(ORPHAN_KEY)).toBeNull();
    expect(await leftovers(store, [])).toEqual([]);
  });

  it("drops a candidate that a live version refers to and keeps the object", async () => {
    const bucket = await repository();
    await patchState(bucket, () => ({ candidates: { [LAYER_A]: 1 } }));
    expect(await run(bucket)).toEqual({ outcome: "done", deleted: 0, condemned: 0 });
    const state = await stateOf(bucket);
    expect(state.candidates).toEqual({});
    // Nothing left `condemned`, so commits need not verify again.
    expect(state.swept).toBe(0);
    expect(await damage(bucket)).toEqual([]);
  });

  it("does nothing without a state document, without work and during a package delete", async () => {
    const nothing = { deleted: 0, condemned: 0 };
    const empty = new MemoryBucket();
    expect(await run(empty)).toEqual({ outcome: "done", ...nothing });
    expect(empty.keys()).toEqual([]);

    const idle = new MemoryBucket();
    await publish(idle, "v0", A, [root(0)]);
    const { bucket, calls } = recording(idle);
    expect(await run(bucket)).toEqual({ outcome: "done", ...nothing });
    expect(calls).toEqual([`get ${STATE_KEY}`, `get ${STATE_KEY}`]);

    const purged = await repository();
    await patchState(purged, () => ({ purge: { id: "p" }, condemned: [LAYER_A] }));
    const before = purged.fingerprint();
    expect(await run(purged)).toEqual({ outcome: "purge", ...nothing });
    expect(purged.fingerprint()).toBe(before);
  });

  it("waits until 24 hours after the start of the upload", async () => {
    const bucket = await repository();
    const young = uploadId("Y", 1);
    const ref = `sha256/${ORPHAN.hex}/${young}`;
    await putBlob(bucket, ORPHAN, young);
    await patchState(bucket, () => ({ candidates: { [ORPHAN_REF]: 1, [ref]: 1 } }));
    // The old one is collected; the young one stays, and stays recorded.
    expect(await run(bucket)).toEqual({ outcome: "done", deleted: 1, condemned: 1 });
    expect((await stateOf(bucket)).candidates).toEqual({ [ref]: 1 });
    const end = NOW.getTime() - HOUR + GRACE_MS;
    const at = (time: number) => collect(context(bucket, "x", new Date(time)), UNLIMITED);
    expect(await at(end - 1)).toMatchObject({ condemned: 0 });
    expect(await at(end)).toMatchObject({ condemned: 1, deleted: 1 });
    expect(await leftovers(bucket, [])).toEqual([]);
  });

  it("does not take a young candidate for a referenced one when a later run ends the scan", async () => {
    const bucket = await repository(2);
    const young = uploadId("Y", 1);
    const ref = `sha256/${ORPHAN.hex}/${young}`;
    await putBlob(bucket, ORPHAN, young);
    await patchState(bucket, () => ({ candidates: { [ORPHAN_REF]: 1, [ref]: 1 } }));
    expect((await run(bucket, EXHAUSTED, 1)).outcome).toBe("more");
    // Its grace period ends between the two invocations.
    expect(await collect(context(bucket, "x", LATER), UNLIMITED)).toMatchObject({ deleted: 2 });
    expect(await leftovers(bucket, [])).toEqual([]);
  });

  describe("condemned generations", () => {
    it("deletes the entries, then the manifest, and repeats after an error", async () => {
      const store = await repository(2);
      const broken = recording(store, (call) => {
        if (call.startsWith("delete")) throw new Error("R2 is down");
      });
      await deleteVersion(context(broken.bucket), { version: "v0", allows });
      expect(await keysOf(store, "oci/pkg/acme__api/v0/")).toHaveLength(1);
      await expect(run(broken.bucket)).rejects.toThrow("R2 is down");
      expect((await stateOf(store)).condemned).toHaveLength(1);

      const { bucket, calls } = recording(store);
      await run(bucket);
      const deletes = calls.filter((call) => call.startsWith("delete"));
      expect(deletes[0]).toMatch(/^delete oci\/index\//);
      expect(deletes[1]).toMatch(/^delete oci\/pkg\/acme__api\/v0\//);
      expect(await damage(store)).toEqual([]);
      expect(await leftovers(store, [])).toEqual([]);
    });

    it("deletes a damaged manifest, but not when reading it fails", async () => {
      const store = await repository(2);
      const key = `oci/pkg/acme__api/v0/${A}-A0000001.json`;
      await store.put(key, "{");
      await deleteVersion(context(store), { version: "v0", allows });
      const failing = recording(store, (call) => {
        if (call === `get ${key}`) throw new Error("R2 is down");
      });
      await expect(run(failing.bucket)).rejects.toThrow("R2 is down");
      expect(await store.head(key)).not.toBeNull();
      await run(store);
      expect(await store.head(key)).toBeNull();
      expect((await stateOf(store)).condemned).toEqual([]);
    });
  });

  describe("a manifest that cannot be read", () => {
    const key = `oci/pkg/acme__api/v1/${B}-B0000001.json`;

    it.each<[string, (bucket: R2Bucket) => Promise<unknown>]>([
      ["damaged", (bucket) => bucket.put(key, "{")],
      ["missing", (bucket) => bucket.delete(key)],
    ])("%s: condemns nothing while the version is live", async (_, damageIt) => {
      const bucket = await repository(3);
      await damageIt(bucket);
      const before = await stateOf(bucket);
      expect(await run(bucket)).toEqual({
        outcome: "unreadable",
        deleted: 0,
        condemned: 0,
        unreadable: "v1",
      });
      expect(await stateOf(bucket)).toEqual(before);
      expect(await bucket.head(ORPHAN_KEY)).not.toBeNull();
      // Deleting the version is the way out.
      await deleteVersion(context(bucket), { version: "v1", allows });
      expect((await run(bucket)).outcome).toBe("done");
      expect(await bucket.head(ORPHAN_KEY)).toBeNull();
      expect(await damage(bucket)).toEqual([]);
    });

    it("still deletes what was condemned before", async () => {
      const bucket = await repository(2);
      await bucket.put(key, "{");
      await patchState(bucket, () => ({ condemned: [ORPHAN_REF], candidates: { [LAYER_A]: 1 } }));
      expect(await run(bucket)).toEqual({
        outcome: "unreadable",
        deleted: 1,
        condemned: 0,
        unreadable: "v1",
      });
    });

    it("does not stop the scan when the version has just been deleted", async () => {
      const store = await repository(3);
      let deleted = false;
      const { bucket } = recording(store, async (call) => {
        if (call !== `get ${key}` || deleted) return;
        deleted = true;
        await deleteVersion(context(store, "d"), { version: "v1", allows });
      });
      // The objects of v1 became candidates after the scan had started.
      expect(await run(bucket)).toMatchObject({ outcome: "more", condemned: 1 });
      expect(await damage(store)).toEqual([]);
      expect(await leftovers(store, [])).toEqual([]);
    });
  });

  describe("across invocations", () => {
    it("stops when the budget is used up and continues where it was", async () => {
      const store = await repository(4);
      const { bucket, calls } = recording(store);
      const outcomes: string[] = [];
      do outcomes.push((await run(bucket, EXHAUSTED, 1)).outcome);
      while (outcomes.at(-1) === "more" && outcomes.length < 10);
      expect(outcomes).toEqual(["more", "more", "more", "done"]);
      // Every manifest was read once.
      expect(calls.filter((call) => call.startsWith("get oci/pkg/"))).toHaveLength(4);
      expect(await store.head(SCRATCH)).toBeNull();
      expect(await leftovers(store, [])).toEqual([]);
    });

    it("sees commits and deletes in between, before and behind the scan", async () => {
      const bucket = await repository(3);
      await patchState(bucket, () => ({ candidates: { [ORPHAN_REF]: 1, [LAYER_A]: 1 } }));
      expect((await run(bucket, EXHAUSTED, 1)).outcome).toBe("more");
      // The scan has passed `a0`; the new version takes the orphan for its own.
      const live = await stateOf(bucket).then((state) => state.versions.v0);
      expect(live).toBeDefined();
      await publish(bucket, "a0", LOST, [ORPHAN]);
      expect((await run(bucket, EXHAUSTED, 1)).outcome).toBe("more");
      await deleteVersion(context(bucket, "d"), { version: "v0", allows });
      await deleteVersion(context(bucket, "e"), { version: "v2", allows });
      for (let i = 0; i < 10; i++) {
        const { outcome } = await run(bucket, EXHAUSTED, 1);
        expect(await damage(bucket)).toEqual([]);
        expect(await untracked(bucket)).toEqual([]);
        if (outcome === "done") break;
      }
      expect(Object.keys((await stateOf(bucket)).versions).sort()).toEqual(["a0", "v1"]);
      expect(await bucket.head(ORPHAN_KEY)).not.toBeNull();
      expect(await leftovers(bucket, [])).toEqual([]);
    });

    it("continues after an R2 error in the middle", async () => {
      const store = await repository(3);
      let failing = true;
      const { bucket } = recording(store, (call) => {
        if (failing && call.startsWith("get oci/pkg/acme__api/v2/")) throw new Error("R2 is down");
      });
      await expect(run(bucket, UNLIMITED, 1)).rejects.toThrow("R2 is down");
      expect((await stateOf(store)).candidates).toEqual({ [ORPHAN_REF]: 1 });
      expect(await store.head(ORPHAN_KEY)).not.toBeNull();
      failing = false;
      expect(await run(bucket, UNLIMITED, 1)).toMatchObject({ outcome: "done", deleted: 1 });
    });

    it.each<[string, (scan: Record<string, unknown>) => unknown]>([
      ["of another epoch", (scan) => ({ ...scan, epoch: "other" })],
      ["from a later revision", (scan) => ({ ...scan, start: 1000 })],
      ["that is malformed", (scan) => ({ ...scan, unreferenced: null })],
      ["that is not an object", () => null],
    ])("ignores a stored scan %s", async (_, change) => {
      const bucket = await repository(2);
      await run(bucket, EXHAUSTED, 1);
      const scan = await (await bucket.get(SCRATCH))?.json<Record<string, unknown>>();
      // Believed, it would skip every version and find the layer unreferenced.
      const lie = { ...scan, after: "zzz", unreferenced: [LAYER_A] };
      await bucket.put(SCRATCH, JSON.stringify(change(lie)));
      await patchState(bucket, () => ({ candidates: { [ORPHAN_REF]: 1, [LAYER_A]: 1 } }));
      expect(await run(bucket)).toMatchObject({ outcome: "done", deleted: 1 });
      expect(await damage(bucket)).toEqual([]);
    });

    it("ignores a stored scan that is not JSON", async () => {
      const bucket = await repository();
      await bucket.put(SCRATCH, "{");
      expect(await run(bucket)).toMatchObject({ outcome: "done", deleted: 1 });
    });

    it("deletes many condemned objects in several runs", async () => {
      const bucket = await repository();
      const dead = Array.from(
        { length: 45 },
        (_, i) => `pkg/v9/${LOST}-${String(i).padStart(8, "0")}`,
      );
      await patchState(bucket, () => ({ condemned: [ORPHAN_REF, ...dead], candidates: {} }));
      const deleted: number[] = [];
      for (;;) {
        const result = await run(bucket, EXHAUSTED);
        deleted.push(result.deleted);
        if (result.deleted === 0) break;
      }
      expect(deleted).toEqual([1, 20, 20, 5, 0]);
      expect((await stateOf(bucket)).condemned).toEqual([]);
    });
  });
});
