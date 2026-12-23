import { describe, expect, it } from "vitest";
import { ensureState } from "../../../src/core/repository/availability";
import { commitGeneration } from "../../../src/core/repository/commit";
import { settleRepositoryMeta } from "../../../src/core/repository/meta";
import { deleteVersion } from "../../../src/core/repository/modify";
import { beginPurge, continuePurge } from "../../../src/core/repository/purge";
import { emptyState } from "../../../src/core/repository/state";
import { readPackagesMeta } from "../../../src/core/storage";
import { MemoryBucket } from "../../support/memoryBucket";
import {
  blob,
  context,
  damage,
  input,
  keysOf,
  NAME,
  publish,
  putBlob,
  recording,
  STATE_KEY,
  stateOf,
  UNLIMITED,
  uploadId,
} from "../../support/repository";

const LAYER = await blob("layer");
const ROOT_0 = await blob("root 0");
const ROOT_1 = await blob("root 1");
const A = uploadId("A", 48);
const B = uploadId("B", 48);
const EXHAUSTED = { exhausted: () => true };

async function repository(): Promise<MemoryBucket> {
  const bucket = new MemoryBucket();
  await publish(bucket, "1.0", A, [ROOT_0, LAYER], { tags: ["stable"] });
  await publish(bucket, "1.1", B, [ROOT_1, LAYER]);
  // A neighbour whose keys begin alike.
  await bucket.put("oci/blobs/acme__api2/sha256/x", "");
  await bucket.put("oci/gc/acme__api.json", "{}");
  return bucket;
}

const REST = ["oci/blobs/acme__api2/sha256/x", STATE_KEY];

describe("a purge", () => {
  it("removes everything but the state document, which starts over", async () => {
    const store = await repository();
    const before = await stateOf(store);
    const { bucket, calls } = recording(store);
    const c = context(bucket, "p");
    expect(await beginPurge(c)).toEqual(["1.0", "1.1"]);
    expect(await stateOf(store)).toEqual({
      ...before,
      revision: before.revision + 1,
      purge: { id: "p0000001" },
    });
    expect((await store.head(STATE_KEY))?.customMetadata).toEqual({ work: "1" });
    calls.length = 0;
    expect(await continuePurge(c, UNLIMITED)).toEqual({ done: true, deleted: 4 + 4 + 2 });
    expect(await keysOf(store)).toEqual(REST);
    expect(await stateOf(store)).toEqual({
      ...emptyState("p0000002"),
      revision: before.revision + 2,
      swept: before.revision + 2,
    });
    expect((await store.head(STATE_KEY))?.customMetadata).toEqual({});
    // Every delete of a page is preceded by a look at the state.
    for (const [i, call] of calls.entries()) {
      if (call.startsWith("delete") && !call.includes("oci/gc/")) {
        expect(calls[i - 1]).toBe(`get ${STATE_KEY}`);
      }
    }
    // Nothing is left to continue.
    expect(await continuePurge(c, UNLIMITED)).toEqual({ done: true, deleted: 0 });
  });

  it("changes nothing when a manifest cannot be read, and says which", async () => {
    const bucket = await repository();
    const [key = ""] = await keysOf(bucket, "oci/pkg/acme__api/1.1/");
    for (const damaged of [() => bucket.put(key, "{"), () => bucket.delete(key)]) {
      await damaged();
      const before = bucket.fingerprint();
      await expect(beginPurge(context(bucket))).rejects.toMatchObject({
        code: "internal_error",
        message: expect.stringContaining("The manifest of 1.1 is missing or damaged") as string,
      });
      expect(bucket.fingerprint()).toBe(before);
    }
    // The way out.
    await deleteVersion(context(bucket), { version: "1.1", allows: () => true });
    expect(await beginPurge(context(bucket))).toEqual(["1.0"]);
    await continuePurge(context(bucket, "q"), UNLIMITED);
    expect(await keysOf(bucket)).toEqual(REST);
  });

  it("reads a limited number of manifests, and of the others only looks whether they exist", async () => {
    const store = await repository();
    await publish(store, "1.2", uploadId("C", 48), [ROOT_1]);
    const { bucket, calls } = recording(store);
    const begin = (limit: number) => beginPurge(context(bucket), limit);
    const [last = ""] = await keysOf(store, "oci/pkg/acme__api/1.2/");
    const text = await ((await store.get(last)) as R2ObjectBody).text();
    await store.delete(last);
    await expect(begin(1)).rejects.toMatchObject({
      message: expect.stringContaining("The manifest of 1.2 is missing or damaged") as string,
    });
    await store.put(last, text);
    calls.length = 0;
    expect(await begin(1)).toEqual(["1.0", "1.1", "1.2"]);
    expect(calls.filter((call) => call.startsWith("get oci/pkg/"))).toHaveLength(1);
    expect(calls.filter((call) => call.startsWith("list "))).toEqual(["list oci/pkg/acme__api/"]);
  });

  it("validates a version published meanwhile, and only that", async () => {
    const store = await repository();
    let raced = false;
    const { bucket, calls } = recording(store, async (call) => {
      if (call !== `put ${STATE_KEY}` || raced) return;
      raced = true;
      await publish(store, "1.2", uploadId("C", 1), [ROOT_1]);
    });
    expect((await beginPurge(context(bucket))).sort()).toEqual(["1.0", "1.1", "1.2"]);
    expect(calls.filter((call) => call.startsWith("get oci/pkg/"))).toHaveLength(3);
  });

  it("is joined by a second request", async () => {
    const bucket = await repository();
    await beginPurge(context(bucket, "p"));
    const { revision } = await stateOf(bucket);
    expect(await beginPurge(context(bucket, "q"))).toEqual(["1.0", "1.1"]);
    expect((await stateOf(bucket)).revision).toBe(revision);
  });

  it("recognises its own mark after an unclear answer", async () => {
    let armed = false;
    const bucket = new MemoryBucket({
      faults: {
        failPut: (key) =>
          armed && key === STATE_KEY ? { error: new Error("lost"), applied: true } : null,
      },
    });
    await publish(bucket, "1.0", A, [ROOT_0]);
    armed = true;
    expect(await beginPurge(context(bucket))).toEqual(["1.0"]);
  });

  it("stops when its budget is used up, after at least one page, and is continued", async () => {
    const bucket = await repository();
    await beginPurge(context(bucket));
    const steps = [];
    for (let done = false; !done;) {
      const step = await continuePurge(context(bucket, `r${steps.length}`), EXHAUSTED);
      steps.push(step.deleted);
      ({ done } = step);
      if (!done) expect((await stateOf(bucket)).purge).toBeDefined();
    }
    expect(steps).toEqual([4, 4, 2, 0]);
    expect(await keysOf(bucket)).toEqual(REST);
  });

  it("deletes page by page", async () => {
    const store = await repository();
    for (let i = 0; i < 1500; i++) await store.put(`oci/index/acme__api/x/${i}`, "");
    await beginPurge(context(store));
    const { bucket, calls } = recording(store);
    const { deleted } = await continuePurge(context(bucket), UNLIMITED);
    expect(deleted).toBe(1510);
    expect(calls.filter((call) => call.startsWith("delete oci/index/"))).toHaveLength(2);
  });

  it("does not touch a repository that was created since", async () => {
    const store = await repository();
    await beginPurge(context(store));
    let raced = false;
    // Another call finishes and somebody publishes while this one stalls after its listing.
    const { bucket } = recording(store, async (call) => {
      if (call !== `get ${STATE_KEY}` || raced) return;
      if ((await keysOf(store, "oci/index/acme__api/")).length === 0) return;
      if (!stalled) {
        stalled = true;
        return;
      }
      raced = true;
      await continuePurge(context(store, "q"), UNLIMITED);
      await publish(store, "1.0", uploadId("C", 1), [ROOT_0]);
    });
    let stalled = false;
    expect(await continuePurge(context(bucket, "p"), UNLIMITED)).toEqual({
      done: true,
      deleted: 0,
    });
    expect(raced).toBe(true);
    expect(await damage(store)).toEqual([]);
    expect(Object.keys((await stateOf(store)).versions)).toEqual(["1.0"]);
  });

  it("refuses a repository that does not exist", async () => {
    await expect(beginPurge(context(new MemoryBucket()))).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("takes the repository off the package list as soon as it is marked", async () => {
    const bucket = await repository();
    const c = context(bucket);
    const entry = async () => (await readPackagesMeta({ R2_BUCKET: bucket })).oci[NAME];
    await settleRepositoryMeta(c, { updated: "2026-12-22T12:00:00Z", touch: true });
    expect(await entry()).toBeDefined();
    await beginPurge(c);
    await settleRepositoryMeta(c, { updated: "2026-12-22T12:00:00Z", touch: true });
    expect(await entry()).toBeUndefined();
  });
});

describe("the epoch of an upload", () => {
  it("must be the one of the commit", async () => {
    const bucket = new MemoryBucket();
    const epoch = await ensureState(context(bucket));
    expect(await ensureState(context(bucket, "y"))).toBe(epoch);
    const id = uploadId("P", 1);
    await putBlob(bucket, ROOT_0, id);
    await publish(bucket, "0.1", A, [ROOT_1]);
    await beginPurge(context(bucket, "p"));
    await continuePurge(context(bucket, "p"), UNLIMITED);
    // The client repeats its upload; the object is there, and still it must not be used.
    await putBlob(bucket, ROOT_0, id);
    const late = input("1.0", id, [ROOT_0], { epoch });
    await expect(commitGeneration(context(bucket, "c"), late)).rejects.toMatchObject({
      code: "upload_stale",
    });
    const now = { ...late, epoch: (await stateOf(bucket)).epoch };
    await commitGeneration(context(bucket, "d"), now);
    expect(await damage(bucket)).toEqual([]);
  });
});
