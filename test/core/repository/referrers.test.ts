import { beforeEach, describe, expect, it } from "vitest";
import { commitGeneration } from "../../../src/core/repository/commit";
import { entriesOf, readGeneration } from "../../../src/core/repository/entries";
import { type Budget, collect, ORPHAN_PAGE } from "../../../src/core/repository/gc";
import { generationRef } from "../../../src/core/repository/keys";
import { deleteVersion, setTag } from "../../../src/core/repository/modify";
import { hasOwner, referrersOf } from "../../../src/core/repository/referrers";
import { reindexStep } from "../../../src/core/repository/reindex";
import { type ScanCursor, scanStep } from "../../../src/core/repository/scan";
import type { LiveVersion } from "../../../src/core/repository/state";
import { MemoryBucket } from "../../support/memoryBucket";
import {
  blob,
  context,
  damage,
  input,
  type InputOptions,
  keysOf,
  LATER,
  leftovers,
  ownerless,
  patchState,
  publish,
  putBlob,
  recording,
  STATE_KEY,
  stateOf,
  UNLIMITED,
  uploadId,
} from "../../support/repository";

const allows = () => true;
const REFERRERS = "oci/index/acme__api/referrers/";

const [A, B, PLATFORM, SIG, SBOM, OTHER] = await Promise.all(
  ["root a", "root b", "platform", "signature", "sbom", "other"].map(blob),
);
if (!A || !B || !PLATFORM || !SIG || !SBOM || !OTHER) throw new Error("No blobs.");

const digest = ({ hex }: { hex: string }) => `sha256:${hex}`;
const of = (subject: { hex: string }): InputOptions => ({
  kind: "referrer",
  subject: digest(subject),
});
const INDEX: InputOptions = { manifests: 2 };

let bucket: R2Bucket;
let uploads = 0;
/** Every upload is past the grace period and has ids of its own. */
const nextUpload = () => uploadId(String.fromCharCode(65 + (uploads % 8)) + ++uploads, 60);

/** Two indexes that share a platform manifest, and a signature of that. */
beforeEach(async () => {
  bucket = new MemoryBucket();
  uploads = 0;
  await publish(bucket, "1.0", nextUpload(), [A, PLATFORM], INDEX);
  await publish(bucket, "1.1", nextUpload(), [B, PLATFORM], INDEX);
  await publish(bucket, "sig", nextUpload(), [SIG], of(PLATFORM));
});

const versions = async () => Object.keys((await stateOf(bucket)).versions).sort();
/** As the API deletes a version. */
async function remove(version: string): Promise<boolean> {
  const c = context(bucket, "d");
  const { cascade } = await deleteVersion(c, { version, allows });
  if (cascade) await collect(c, UNLIMITED);
  return cascade;
}

describe("the owners of a subject", () => {
  const owned = async (
    subject: { hex: string },
    accepts: (version: string, live: LiveVersion) => boolean = allows,
  ) => hasOwner(context(bucket), await stateOf(bucket), digest(subject), { accepts });

  it("are the versions that contain it as a manifest", async () => {
    expect(await owned(A)).toBe(true);
    expect(await owned(PLATFORM)).toBe(true);
    for (const only of ["1.0", "1.1"]) {
      expect(await owned(PLATFORM, (version) => version === only), only).toBe(true);
    }
    expect(await owned(PLATFORM, (version) => version === "sig")).toBe(false);
    expect(await owned(OTHER)).toBe(false);
  });

  it("are not those that contain it as a layer", async () => {
    await publish(bucket, "2.0", nextUpload(), [OTHER, SBOM]);
    expect(await owned(SBOM)).toBe(false);
  });

  it("are followed through referrers, which do not count themselves", async () => {
    await publish(bucket, "sbom", nextUpload(), [SBOM], of(SIG));
    const asked: string[] = [];
    const accepts = (version: string) => asked.push(version) < 0;
    expect(await owned(SBOM, accepts)).toBe(false);
    expect([...new Set(asked)].sort()).toEqual(["1.0", "1.1"]);
    expect(await owned(SBOM)).toBe(true);
    const blocked = { accepts: allows, passes: () => false };
    const state = await stateOf(bucket);
    expect(await hasOwner(context(bucket), state, digest(SBOM), blocked)).toBe(false);
  });
});

describe("the commit of a referrer", () => {
  const refer = async (subject: { hex: string }, scope: (version: string) => boolean = allows) => {
    const id = nextUpload();
    await putBlob(bucket, SBOM, id);
    const c = { ...context(bucket, "r"), now: new Date(LATER.getTime() - 160 * 3_600_000) };
    return commitGeneration(c, input("sbom", id, [SBOM], { ...of(subject), mayReference: scope }));
  };

  it("needs one owner in the publish scope", async () => {
    for (const [subject, scope] of [
      [OTHER, allows],
      [PLATFORM, () => false],
      [PLATFORM, (version: string) => version === "sig"],
    ] as const) {
      await expect(refer(subject, scope)).rejects.toMatchObject({ code: "forbidden" });
    }
    expect(await versions()).toEqual(["1.0", "1.1", "sig"]);
    await refer(PLATFORM, (version) => version === "1.1");
    expect(await versions()).toContain("sbom");
  });

  it("is refused beyond 16 for one subject, and other subjects are free", async () => {
    await patchState(bucket, ({ versions: live }) => ({
      versions: {
        ...live,
        ...Object.fromEntries(
          Array.from({ length: 15 }, (_, i) => [`s${i}`, live.sig as LiveVersion]),
        ),
      },
    }));
    await expect(refer(PLATFORM)).rejects.toMatchObject({
      code: "referrer_limit",
      message: expect.stringContaining("16") as unknown,
    });
    await refer(A);
    expect(referrersOf(await stateOf(bucket), digest(A))).toEqual(["sbom"]);
  });
});

it("a referrer cannot be tagged", async () => {
  const tag = { tag: "stable", version: "sig", digest: digest(SIG), allows };
  await expect(setTag(context(bucket), tag)).rejects.toMatchObject({ code: "invalid_request" });
});

describe("the cascade", () => {
  it("spares a referrer whose subject another version has, and then deletes it", async () => {
    expect(await remove("1.0")).toBe(true);
    expect(await versions()).toEqual(["1.1", "sig"]);
    expect((await stateOf(bucket)).candidates).not.toHaveProperty(
      generationRef("sig", (await stateOf(bucket)).versions.sig?.gen ?? ""),
    );
    await remove("1.1");
    expect(await versions()).toEqual([]);
    expect(await leftovers(bucket, [])).toEqual([]);
    expect(await keysOf(bucket, "oci/index/")).toEqual([]);
  });

  it("has nothing to do when another version has the same root, or nothing refers to it", async () => {
    await publish(bucket, "again", nextUpload(), [A, PLATFORM], INDEX);
    await publish(bucket, "sbom", nextUpload(), [SBOM], of(A));
    await patchState(bucket, () => ({ candidates: {} }));
    await publish(bucket, "2.0", nextUpload(), [OTHER]);
    expect((await deleteVersion(context(bucket), { version: "2.0", allows })).cascade).toBe(false);
    const { candidates } = await stateOf(bucket);
    expect(Object.keys(candidates).filter((ref) => ref.startsWith("pkg/"))).toEqual([]);
  });

  it("does not trust the index: a missing one costs no referrer", async () => {
    await bucket.delete(await keysOf(bucket, "oci/index/"));
    await remove("1.0");
    expect(await versions()).toEqual(["1.1", "sig"]);
  });

  it("deletes referrers of referrers with them", async () => {
    await publish(bucket, "sbom", nextUpload(), [SBOM], of(SIG));
    await remove("1.0");
    expect(await versions()).toEqual(["1.1", "sbom", "sig"]);
    await remove("1.1");
    expect(await versions()).toEqual([]);
  });

  it("deletes referrers that only have each other", async () => {
    // Only names chosen by the publisher, as those of cosign, can make a circle.
    await publish(bucket, "2.0", nextUpload(), [SBOM]);
    await publish(bucket, "x", nextUpload(), [OTHER], of(SBOM));
    await publish(bucket, "y", nextUpload(), [SBOM], of(OTHER));
    await remove("2.0");
    expect(await versions()).toEqual(["1.0", "1.1", "sig"]);
  });

  it("keeps a referrer that another version contains", async () => {
    await publish(bucket, "2.0", nextUpload(), [OTHER, SIG], INDEX);
    await publish(bucket, "sbom", nextUpload(), [SBOM], of(SIG));
    await remove("1.0");
    await remove("1.1");
    expect(await versions()).toEqual(["2.0", "sbom"]);
  });

  it("finds the referrers of a version whose manifest is damaged", async () => {
    await remove("1.0");
    const { gen } = (await stateOf(bucket)).versions["1.1"] as LiveVersion;
    await bucket.put(`oci/pkg/acme__api/1.1/${gen}.json`, "{");
    expect(await remove("1.1")).toBe(true);
    expect(await versions()).toEqual([]);
  });

  it("goes on over several runs, and stops at an unreadable manifest", async () => {
    await publish(bucket, "2.0", nextUpload(), [OTHER]);
    for (const version of ["1.0", "1.1"]) {
      await deleteVersion(context(bucket), { version, allows });
    }
    const PAGE: Budget = { exhausted: () => true };
    const { gen } = (await stateOf(bucket)).versions["2.0"] as LiveVersion;
    const key = `oci/pkg/acme__api/2.0/${gen}.json`;
    const manifest = (await (await bucket.get(key))?.text()) ?? "";
    await bucket.put(key, "{");
    expect((await collect(context(bucket), UNLIMITED)).outcome).toBe("unreadable");
    expect(await versions()).toEqual(["2.0", "sig"]);
    await bucket.put(key, manifest);
    let runs = 0;
    for (; (await versions()).includes("sig") && runs < 9; runs++) {
      await collect(context(bucket), PAGE, 1);
    }
    expect(runs).toBeGreaterThan(1);
    expect(await versions()).toEqual(["2.0"]);
    expect(await damage(bucket)).toEqual([]);
  });

  it("deletes many referrers in pages, by the verdict of one scan", async () => {
    // At most 16 for each subject.
    const subjects = await Promise.all(Array.from({ length: 7 }, (_, i) => blob(`subject ${i}`)));
    for (const [i, subject] of subjects.entries()) {
      await publish(bucket, `2.${i}`, nextUpload(), [subject]);
      for (let n = 0; n < 16; n++) {
        const referrer = await blob(`referrer ${i} ${n}`);
        await publish(bucket, `r${i}-${n}`, nextUpload(), [referrer], of(subject));
      }
    }
    const c = context(bucket, "d");
    for (const i of subjects.keys()) await deleteVersion(c, { version: `2.${i}`, allows });
    const left = async () => (await versions()).filter((version) => version.startsWith("r"));
    expect(await left()).toHaveLength(112);

    // Together with the blobs of the deleted images.
    const condemned = subjects.length + ORPHAN_PAGE;
    expect(await collect(c, UNLIMITED)).toMatchObject({ outcome: "more", condemned });
    const rest = await left();
    expect(rest).toHaveLength(112 - ORPHAN_PAGE);

    // One of them gets an owner before the next page.
    const [kept = ""] = rest;
    const subject = subjects[Number(kept[1])] ?? OTHER;
    await publish(bucket, "3.0", nextUpload(), [subject]);
    const saved = rest.filter((version) => version[1] === kept[1]);
    const { bucket: recorded, calls } = recording(bucket);
    await collect({ ...c, bucket: recorded }, UNLIMITED);
    expect(await left()).toEqual(saved);
    // The versions that stay were not read again.
    expect(calls.filter((call) => call.startsWith("get oci/pkg/acme__api/1.0/"))).toEqual([]);
    expect(await leftovers(bucket, [])).toEqual([]);
  });

  it("is taken back by the commit of a new owner", async () => {
    for (const version of ["1.0", "1.1"]) {
      await deleteVersion(context(bucket), { version, allows });
    }
    expect(await ownerless(bucket)).toEqual(["sig"]);
    await publish(bucket, "1.2", nextUpload(), [OTHER, PLATFORM], INDEX);
    expect(await leftovers(bucket, [])).toEqual([]);
    expect(await versions()).toEqual(["1.2", "sig"]);
  });
});

describe("the index of referrers", () => {
  it("has one entry with a descriptor for each", async () => {
    const { gen } = (await stateOf(bucket)).versions.sig as LiveVersion;
    const key = `${REFERRERS}${PLATFORM.hex}/sig/${gen}`;
    expect(await keysOf(bucket, REFERRERS)).toEqual([key]);
    expect(await (await bucket.get(key))?.json()).toEqual({
      mediaType: "manifest/test",
      digest: digest(SIG),
      size: SIG.size,
    });
    const c = context(bucket);
    const generation = await readGeneration(c, "sig", gen);
    if (typeof generation === "string") throw new Error(generation);
    const native = { artifactType: "a/b", annotations: { x: "y" }, manifests: [] };
    const entry = entriesOf(c, { ...generation, native }).find((e) => e.key === key);
    expect(JSON.parse(entry?.body ?? "")).toMatchObject({
      artifactType: "a/b",
      annotations: { x: "y" },
    });
  });

  it("is restored by a reindex", async () => {
    const before = await keysOf(bucket, "oci/index/");
    await bucket.delete(before);
    await reindexStep(context(bucket), null, UNLIMITED);
    expect(await keysOf(bucket, "oci/index/")).toEqual(before);
    expect(await damage(bucket)).toEqual([]);
  });

  it("is cleaned by the full scan, in steps", async () => {
    const dead = `${REFERRERS}${OTHER.hex}/gone/${uploadId("G", 60)}-00000000`;
    await bucket.put(dead, "{}");
    const run = async (dryRun: boolean, budget: Budget) => {
      let deleted = 0;
      let next: ScanCursor | null = null;
      do {
        const step = await scanStep(context(bucket, "s"), next, { dryRun, budget });
        deleted += step.deleted;
        ({ next } = step);
      } while (next !== null);
      return deleted;
    };
    expect(await run(true, UNLIMITED)).toBe(1);
    expect(await keysOf(bucket, REFERRERS)).toHaveLength(2);
    expect(await run(false, { exhausted: () => true })).toBe(1);
    expect(await keysOf(bucket, REFERRERS)).toHaveLength(1);
    expect(await damage(bucket)).toEqual([]);
  });
});

it("a recovered state keeps referrers with an owner and drops the others", async () => {
  await publish(bucket, "2.0", nextUpload(), [OTHER]);
  await publish(bucket, "sbom", nextUpload(), [SBOM], of(OTHER));
  // The delete of 2.0 got as far as its manifest when the state was lost.
  const { gen } = (await stateOf(bucket)).versions["2.0"] as LiveVersion;
  await bucket.delete([`oci/pkg/acme__api/2.0/${gen}.json`, STATE_KEY]);
  await reindexStep(context(bucket), null, UNLIMITED);
  expect(await versions()).toEqual(["1.0", "1.1", "sbom", "sig"]);
  await collect(context(bucket), UNLIMITED);
  expect(await versions()).toEqual(["1.0", "1.1", "sig"]);
});
