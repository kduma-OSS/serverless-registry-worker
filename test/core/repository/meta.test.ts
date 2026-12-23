import { describe, expect, it } from "vitest";
import { ensureState, readAvailableState } from "../../../src/core/repository/availability";
import { commitGeneration } from "../../../src/core/repository/commit";
import { findDigest } from "../../../src/core/repository/entries";
import { settleRepositoryMeta } from "../../../src/core/repository/meta";
import { deleteVersion, setYanked } from "../../../src/core/repository/modify";
import { emptyState } from "../../../src/core/repository/state";
import { PACKAGES_META_KEY, readPackagesMeta } from "../../../src/core/storage";
import { MemoryBucket } from "../../support/memoryBucket";
import {
  blob,
  context,
  existing,
  input,
  keysOf,
  NAME,
  patchState,
  publish,
  recording,
  STATE_KEY,
  stateOf,
  uploadId,
} from "../../support/repository";

const ROOT = await blob("root");
const LAYER = await blob("layer");
const T1 = "2026-12-22T12:00:00Z";
const T2 = "2026-12-22T13:00:00Z";
const allows = () => true;

const entryIn = async (bucket: R2Bucket) =>
  (await readPackagesMeta({ R2_BUCKET: bucket })).oci[NAME];

describe("settleRepositoryMeta", () => {
  it("describes the versions, lowest first, whether the newest is yanked, and the time", async () => {
    const bucket = new MemoryBucket();
    const c = context(bucket);
    await publish(bucket, "1.10.0", uploadId("A"), [ROOT]);
    await publish(bucket, "1.9.0", uploadId("B"), [ROOT]);
    await publish(bucket, "main", uploadId("C"), [ROOT]);
    await setYanked(c, { version: "1.10.0", yanked: true, allows });
    await settleRepositoryMeta(c, { updated: T1, touch: true });
    const names = ["main", "1.9.0", "1.10.0"];
    expect(await entryIn(bucket)).toEqual({ versions: 3, updated: T1, names, latestYanked: true });

    // A repair moves the time only if something else changed, or up to its floor.
    await settleRepositoryMeta(c, { updated: T2, touch: false });
    expect((await entryIn(bucket))?.updated).toBe(T1);
    await settleRepositoryMeta(c, { updated: T2, touch: false, notBefore: "2026-12-22T12:30:00Z" });
    expect((await entryIn(bucket))?.updated).toBe("2026-12-22T12:30:00Z");
    await settleRepositoryMeta(c, { updated: T2, touch: true });
    expect((await entryIn(bucket))?.updated).toBe(T2);
    // Never backwards.
    await settleRepositoryMeta(c, { updated: T1, touch: true });
    expect((await entryIn(bucket))?.updated).toBe(T2);

    for (const version of names) await deleteVersion(c, { version, allows });
    await settleRepositoryMeta(c, { updated: T2, touch: true });
    expect(await entryIn(bucket)).toBeUndefined();
  });

  it("starts over when the versions change under it", async () => {
    const store = new MemoryBucket();
    await publish(store, "1.0.0", uploadId("A"), [ROOT]);
    let writes = 0;
    const { bucket } = recording(store, async (call) => {
      if (call !== `put ${PACKAGES_META_KEY}` || ++writes > 1) return;
      await publish(store, "1.1.0", uploadId("B"), [ROOT]);
    });
    await settleRepositoryMeta(context(bucket), { updated: T1, touch: true });
    expect((await entryIn(store))?.names).toEqual(["1.0.0", "1.1.0"]);
    expect(writes).toBe(2);
  });

  it("is not disturbed by changes that are not about versions", async () => {
    const store = new MemoryBucket();
    await publish(store, "1.0.0", uploadId("A"), [ROOT]);
    let writes = 0;
    const { bucket } = recording(store, async (call) => {
      if (call !== `put ${PACKAGES_META_KEY}`) return;
      writes += 1;
      await patchState(store, () => ({}));
    });
    await settleRepositoryMeta(context(bucket), { updated: T1, touch: true });
    expect(writes).toBe(1);
  });

  it("gives up when they never stop changing", async () => {
    const store = new MemoryBucket();
    let yanked = false;
    await publish(store, "1.0.0", uploadId("A"), [ROOT]);
    const { bucket } = recording(store, async (call) => {
      if (call !== `put ${PACKAGES_META_KEY}`) return;
      yanked = !yanked;
      await setYanked(context(store), { version: "1.0.0", yanked, allows });
    });
    await expect(
      settleRepositoryMeta(context(bucket), { updated: T1, touch: true }),
    ).rejects.toMatchObject({ code: "internal_error" });
  });

  it("keeps the entry of a repository whose state document is lost", async () => {
    const bucket = new MemoryBucket();
    await publish(bucket, "1.0.0", uploadId("A"), [ROOT]);
    await settleRepositoryMeta(context(bucket), { updated: T1, touch: true });
    await bucket.delete(STATE_KEY);
    await expect(
      settleRepositoryMeta(context(bucket), { updated: T2, touch: false }),
    ).rejects.toMatchObject({ code: "repository_unavailable" });
    expect((await entryIn(bucket))?.names).toEqual(["1.0.0"]);
  });
});

describe("ensureState", () => {
  it("creates the document of a new repository once", async () => {
    const bucket = new MemoryBucket();
    expect(await readAvailableState(context(bucket))).toBeNull();
    await ensureState(context(bucket));
    await ensureState(context(bucket, "y"));
    expect(await stateOf(bucket)).toEqual({ ...emptyState("x0000001"), revision: 1 });
  });

  it("does not take a publish that is under way for a lost document", async () => {
    const store = new MemoryBucket();
    const { bucket } = recording(store, async (call) => {
      if (call === "list oci/pkg/acme__api/") await publish(store, "1.0.0", uploadId("A"), [ROOT]);
    });
    await ensureState(context(bucket));
    expect(Object.keys((await stateOf(store)).versions)).toEqual(["1.0.0"]);
  });

  it("keeps the document that another request created first", async () => {
    const store = new MemoryBucket();
    let raced = false;
    const { bucket } = recording(store, async (call) => {
      if (call !== `put ${STATE_KEY}` || raced) return;
      raced = true;
      await publish(store, "1.0.0", uploadId("A"), [ROOT]);
    });
    await ensureState(context(bucket));
    expect(Object.keys((await stateOf(store)).versions)).toEqual(["1.0.0"]);
  });

  it("creates nothing when there are manifests", async () => {
    const bucket = new MemoryBucket();
    await publish(bucket, "1.0.0", uploadId("A"), [ROOT]);
    await bucket.delete(STATE_KEY);
    await expect(ensureState(context(bucket))).rejects.toMatchObject({
      code: "repository_unavailable",
      status: 503,
    });
    expect(await keysOf(bucket, "oci/state/")).toEqual([]);
  });
});

describe("findDigest", () => {
  it("prefers a readable version, across pages, and stops there", async () => {
    const store = new MemoryBucket();
    const live = await publish(store, "1.0.0", uploadId("A"), [ROOT, LAYER]);
    await publish(store, "2.0.0", uploadId("B"), [ROOT, LAYER]);
    const prefix = `oci/index/acme__api/digests/${LAYER.hex}/`;
    // More than a page of entries of dead generations in between.
    for (let i = 0; i < 1000; i++) await store.put(`${prefix}1.5.${i}/${live.gen}`, "");
    const { bucket, calls } = recording(store);
    const state = await stateOf(store);
    const find = (readable: (version: string) => boolean) =>
      findDigest(context(bucket), state, LAYER.hex, readable);

    const both = await find((version) => version === "2.0.0");
    expect(both.other).toMatchObject({ via: { version: "1.0.0", gen: live.gen } });
    expect(both.readable).toEqual({
      digest: `sha256:${LAYER.hex}`,
      object: `sha256/${LAYER.hex}/${uploadId("B")}`,
      via: { version: "2.0.0", gen: state.versions["2.0.0"]?.gen },
      role: "layer",
      mediaType: "layer/test",
      size: LAYER.size,
    });
    expect(calls).toHaveLength(2);
    expect((await find(() => true)).readable?.via.version).toBe("1.0.0");
    expect(calls).toHaveLength(3);
    expect((await find(() => false)).readable).toBeNull();
    const nothing = await findDigest(context(bucket), state, "0".repeat(64), () => true);
    expect(nothing).toEqual({ readable: null, other: null });
  });

  it("passes over objects that are not intact, asking once for each", async () => {
    const bucket = new MemoryBucket();
    const first = await publish(bucket, "1.0.0", uploadId("A"), [ROOT, LAYER]);
    const existingLayer = existing(first, LAYER);
    await publish(bucket, "1.1.0", uploadId("B"), [ROOT]);
    await commitGeneration(
      context(bucket, "C"),
      input("1.2.0", uploadId("C"), [
        [ROOT, { existing: existing(first, ROOT), uploaded: false }],
        [LAYER, { existing: existingLayer, uploaded: false }],
      ]),
    );
    await publish(bucket, "2.0.0", uploadId("D"), [ROOT, LAYER]);
    const asked: string[] = [];
    const find = (good: string) =>
      findDigest(
        context(bucket),
        state,
        LAYER.hex,
        () => true,
        (object) => Promise.resolve(asked.push(object) > 0 && object.endsWith(good)),
      );
    const state = await stateOf(bucket);
    expect((await find(uploadId("D"))).readable?.via.version).toBe("2.0.0");
    expect(asked).toEqual([existingLayer.object, `sha256/${LAYER.hex}/${uploadId("D")}`]);
    expect(await find("none")).toEqual({ readable: null, other: null });
  });

  it("skips malformed entries", async () => {
    const bucket = new MemoryBucket();
    const { gen } = await publish(bucket, "1.0.0", uploadId("A"), [ROOT, LAYER]);
    const key = `oci/index/acme__api/digests/${LAYER.hex}/1.0.0/${gen}`;
    const good = (await bucket.head(key))?.customMetadata ?? {};
    const state = await stateOf(bucket);
    for (const bad of [
      {},
      { ...good, object: "x" },
      { ...good, object: `sha256/${ROOT.hex}/${uploadId("A")}` },
      { ...good, role: "archive" },
      { ...good, mediaType: "" },
      { ...good, size: "1e3" },
    ]) {
      await bucket.put(key, "", { customMetadata: bad });
      const found = await findDigest(context(bucket), state, LAYER.hex, () => true);
      expect(found, JSON.stringify(bad)).toEqual({ readable: null, other: null });
    }
  });
});
