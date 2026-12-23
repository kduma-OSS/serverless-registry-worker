import { describe, expect, it } from "vitest";
import { commitGeneration } from "../../../src/core/repository/commit";
import { recoverUpload } from "../../../src/core/repository/recover";
import { MAX_CANDIDATES } from "../../../src/core/repository/state";
import { MemoryBucket } from "../../support/memoryBucket";
import {
  blob,
  context,
  damage,
  input,
  keysOf,
  leftovers,
  patchState,
  publish,
  putBlob,
  putStaging,
  recording,
  stateOf,
  uploadId,
} from "../../support/repository";

const ROOT_0 = await blob("root 0");
const ROOT = await blob("root");
const LAYER = await blob("layer");
const ID = uploadId("P", 30);
const UPLOAD = { uploadId: ID, version: "1.1", blobs: [ROOT.hex, LAYER.hex] };
const REFS = [`sha256/${ROOT.hex}/${ID}`, `sha256/${LAYER.hex}/${ID}`];
const EARLY = new Date("2026-12-21T07:00:00Z");

async function repository(): Promise<MemoryBucket> {
  const bucket = new MemoryBucket();
  await publish(bucket, "1.0", uploadId("A", 48), [ROOT_0]);
  await putStaging(bucket, ID);
  await putBlob(bucket, ROOT, ID);
  await putBlob(bucket, LAYER, ID);
  return bucket;
}

/** Commits the upload up to its state write, and dies there; `id` tells attempts apart. */
async function crash(store: R2Bucket, id: string): Promise<string> {
  const { bucket } = recording(store, (call) => {
    if (call.startsWith("put oci/state/") || call.startsWith("delete")) throw new Error("dead");
  });
  const commit = commitGeneration(context(bucket, id, EARLY), input("1.1", ID, [ROOT, LAYER]));
  await expect(commit).rejects.toThrow();
  return `pkg/1.1/${ID}-${id}0000001`;
}

describe("recoverUpload", () => {
  it("makes the blobs of an upload that was never committed candidates", async () => {
    const bucket = await repository();
    expect(await recoverUpload(context(bucket), UPLOAD)).toBe("recorded");
    const state = await stateOf(bucket);
    expect(state.candidates).toEqual(Object.fromEntries(REFS.map((ref) => [ref, state.revision])));
    expect(state.condemned).toEqual([]);
    // Once is enough.
    const before = bucket.fingerprint();
    expect(await recoverUpload(context(bucket), UPLOAD)).toBe("recorded");
    expect(bucket.fingerprint()).toBe(before);
    expect(await leftovers(bucket, [UPLOAD])).toEqual([]);
  });

  it("records only blobs that were uploaded, and looks for none after a commit", async () => {
    const store = await repository();
    const absent = Array.from({ length: 200 }, (_, i) => i.toString(16).padStart(64, "0"));
    const upload = { ...UPLOAD, blobs: [...absent, ...UPLOAD.blobs] };
    expect(await recoverUpload(context(store), upload)).toBe("recorded");
    expect(Object.keys((await stateOf(store)).candidates)).toEqual(REFS);

    await commitGeneration(context(store, "R", EARLY), input("1.1", ID, [ROOT, LAYER]));
    const { bucket, calls } = recording(store);
    expect(await recoverUpload(context(bucket), upload)).toBe("recorded");
    expect(calls.filter((call) => call.startsWith("head"))).toEqual([]);
  });

  it("changes nothing while the list of candidates is full", async () => {
    const bucket = await repository();
    await crash(bucket, "P");
    const candidates = (count: number) =>
      Object.fromEntries(
        Array.from({ length: count }, (_, i): [string, number] => [
          `sha256/${i.toString(16).padStart(64, "0")}/${uploadId("C")}`,
          1,
        ]),
      );
    await patchState(bucket, () => ({ candidates: candidates(MAX_CANDIDATES - 1) }));
    const before = bucket.fingerprint();
    expect(await recoverUpload(context(bucket), UPLOAD)).toBe("full");
    expect(bucket.fingerprint()).toBe(before);
    await patchState(bucket, () => ({ candidates: candidates(MAX_CANDIDATES - 2) }));
    expect(await recoverUpload(context(bucket), UPLOAD)).toBe("recorded");
    expect(Object.keys((await stateOf(bucket)).candidates)).toHaveLength(MAX_CANDIDATES);
  });

  it("condemns the manifests of all crashed attempts, and of no other upload", async () => {
    const bucket = await repository();
    const dead = [await crash(bucket, "P"), await crash(bucket, "Q")];
    const other = `oci/pkg/acme__api/1.1/${uploadId("Z", 1)}-Z0000001.json`;
    await bucket.put(other, "{}");
    expect(await recoverUpload(context(bucket), UPLOAD)).toBe("recorded");
    const state = await stateOf(bucket);
    expect(state.condemned).toEqual(dead);
    expect(Object.keys(state.candidates).sort()).toEqual([...REFS].sort());
    await bucket.delete(other);
    expect(await leftovers(bucket, [UPLOAD])).toEqual([]);
  });

  it("leaves a committed version alone but condemns an earlier crashed attempt", async () => {
    const bucket = await repository();
    const dead = await crash(bucket, "P");
    await commitGeneration(context(bucket, "R", EARLY), input("1.1", ID, [ROOT, LAYER]));
    expect(await recoverUpload(context(bucket), UPLOAD)).toBe("recorded");
    const state = await stateOf(bucket);
    expect(state.condemned).toEqual([dead]);
    expect(state.candidates).toEqual({});
    expect(await damage(bucket)).toEqual([]);
    expect(await leftovers(bucket, [UPLOAD])).toEqual([]);
  });

  it("creates the state document of a repository that never had a version", async () => {
    const bucket = new MemoryBucket();
    await putBlob(bucket, ROOT, ID);
    expect(await recoverUpload(context(bucket), { ...UPLOAD, blobs: [ROOT.hex] })).toBe("recorded");
    expect(await stateOf(bucket)).toMatchObject({
      versions: {},
      candidates: { [`${REFS[0]}`]: 1 },
    });
    expect(await leftovers(bucket, [])).toEqual([]);
  });

  it("touches nothing while the state document of existing versions is missing", async () => {
    const bucket = await repository();
    await commitGeneration(context(bucket, "R", EARLY), input("1.1", ID, [ROOT, LAYER]));
    // E.g. a backup restored without it: the version was live and must not be condemned.
    await bucket.delete("oci/state/acme__api.json");
    const before = bucket.fingerprint();
    expect(await recoverUpload(context(bucket), UPLOAD)).toBe("unavailable");
    expect(bucket.fingerprint()).toBe(before);
  });

  it("waits for a package delete", async () => {
    const bucket = await repository();
    await patchState(bucket, () => ({ purge: { id: "p" } }));
    await expect(recoverUpload(context(bucket), UPLOAD)).rejects.toMatchObject({
      code: "rate_limited",
    });
    expect(await keysOf(bucket, "_staging/")).toHaveLength(1);
  });
});
