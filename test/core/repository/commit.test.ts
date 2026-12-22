import { describe, expect, it } from "vitest";
import {
  COMMIT_WINDOW_MS,
  commitGeneration,
  type CommitInput,
} from "../../../src/core/repository/commit";
import { deleteVersion } from "../../../src/core/repository/modify";
import { AmbiguousWriteError, type RepositoryState } from "../../../src/core/repository/state";
import { MemoryBucket, type MemoryFaults, rateError } from "../../support/memoryBucket";
import {
  blob,
  context,
  damage,
  existing,
  input,
  keysOf,
  NOW,
  patchState,
  publish,
  putBlob,
  putStaging,
  recording,
  STATE_KEY,
  stateOf,
  untracked,
  uploadId,
} from "../../support/repository";

const LAYER = await blob("layer");
const ROOT_0 = await blob("root 0");
const ROOT = await blob("root");
const OLD = uploadId("A", 48);
const ID = uploadId("P", 1);
const GEN = `${ID}-x0000001`;
const OWN_LAYER = `sha256/${LAYER.hex}/${ID}`;
const OLD_LAYER = `sha256/${LAYER.hex}/${OLD}`;
const MANIFEST = `oci/pkg/acme__api/1.1/${GEN}.json`;

/** 1.0 is live with the layer; the upload of 1.1 is complete. */
async function repository(faults?: MemoryFaults) {
  const bucket = new MemoryBucket({ faults });
  const live = await publish(bucket, "1.0", OLD, [ROOT_0, LAYER], { tags: ["stable"] });
  await putStaging(bucket, ID);
  await putBlob(bucket, ROOT, ID);
  await putBlob(bucket, LAYER, ID);
  return { bucket, live };
}

/** What the failed commit of {@link ID} must leave: nothing but its uploads. */
async function expectWithdrawn(bucket: R2Bucket, before: RepositoryState): Promise<void> {
  expect((await keysOf(bucket)).filter((key) => key.includes(`${ID}-`))).toEqual([]);
  expect(await bucket.head(`oci/blobs/acme__api/sha256/${ROOT.hex}/${ID}`)).not.toBeNull();
  expect((await stateOf(bucket)).versions).toEqual(before.versions);
  expect(await damage(bucket)).toEqual([]);
  expect(await untracked(bucket)).toEqual([]);
}

describe("commitGeneration", () => {
  it("publishes: verifies, writes the manifest, then the entries, then the state", async () => {
    const { bucket: store } = await repository();
    const { bucket, calls } = recording(store);
    const live = await commitGeneration(
      context(bucket),
      input("1.1", ID, [ROOT, LAYER], { tags: ["edge"] }),
    );
    expect(live).toEqual({
      gen: GEN,
      kind: "image",
      digest: `sha256:${ROOT.hex}`,
      mediaType: "manifest/test",
      size: ROOT.size,
      published: "2026-12-22T12:00:00Z",
    });
    const entry = (hex: string) => `oci/index/acme__api/digests/${hex}/1.1/${GEN}`;
    expect(calls).toEqual([
      `get ${STATE_KEY}`,
      `head oci/blobs/acme__api/sha256/${ROOT.hex}/${ID}`,
      `head oci/blobs/acme__api/sha256/${LAYER.hex}/${ID}`,
      `put ${MANIFEST}`,
      `put ${entry(ROOT.hex)}`,
      `put ${entry(LAYER.hex)}`,
      `get ${STATE_KEY}`,
      `put ${STATE_KEY}`,
    ]);
    expect((await store.head(entry(LAYER.hex)))?.customMetadata).toEqual({
      object: OWN_LAYER,
      role: "layer",
      mediaType: "layer/test",
      size: String(LAYER.size),
    });
    const stored = await (await store.get(MANIFEST))?.json();
    expect(stored).toMatchObject({
      version: "1.1",
      gen: GEN,
      yanked: false,
      objects: { [`sha256-${LAYER.hex}`]: OWN_LAYER },
      mediaTypes: { [`sha256-${LAYER.hex}`]: "layer/test" },
    });
    const state = await stateOf(store);
    expect(state.tags.edge).toEqual({ version: "1.1", digest: `sha256:${ROOT.hex}` });
    expect(state.candidates).toEqual({});
    expect(await damage(store)).toEqual([]);
    expect(await untracked(store, [ID])).toEqual([]);
  });

  it("creates the state document of a new repository", async () => {
    const bucket = new MemoryBucket();
    await putBlob(bucket, ROOT, ID);
    await commitGeneration(
      context(bucket),
      input("1.1", ID, [ROOT], { kind: "referrer", subject: `sha256:${LAYER.hex}` }),
    );
    expect(await stateOf(bucket)).toMatchObject({
      revision: 1,
      swept: 0,
      versions: { "1.1": { kind: "referrer", subject: `sha256:${LAYER.hex}` } },
    });
  });

  it("writes in parallel within the limit of the context", async () => {
    const { bucket } = await repository();
    await commitGeneration({ ...context(bucket), concurrency: 8 }, input("1.1", ID, [ROOT, LAYER]));
    expect(await damage(bucket)).toEqual([]);
  });

  describe("choice of objects", () => {
    it.each([
      ["missing", null, "upload_incomplete"],
      ["wrong", "other", "upload_mismatch"],
    ])("needs the upload for an object outside the scope: %s", async (_, text, code) => {
      const { bucket, live } = await repository();
      await bucket.delete(`oci/blobs/acme__api/${OWN_LAYER}`);
      if (text !== null) await bucket.put(`oci/blobs/acme__api/${OWN_LAYER}`, text);
      const source = { existing: existing(live, LAYER), uploaded: true };
      const attempt = (mayReference: () => boolean) =>
        commitGeneration(
          context(bucket),
          input("1.1", ID, [ROOT, [LAYER, source]], { mayReference }),
        );
      await expect(attempt(() => false)).rejects.toMatchObject({ code });
      // Inside the scope nothing has to be proved.
      expect((await attempt(() => true)).gen).toBe(GEN);
    });

    it("uses an existing object and leaves the caller's own to garbage collection", async () => {
      const { bucket, live } = await repository();
      const source = { existing: existing(live, LAYER), uploaded: true };
      await patchState(bucket, () => ({ candidates: { [OLD_LAYER]: 1 } }));
      await commitGeneration(
        context(bucket),
        // Possession is proved, so the scope of the version does not matter.
        input("1.1", ID, [ROOT, [LAYER, source]], { mayReference: () => false }),
      );
      const state = await stateOf(bucket);
      // The object it refers to is no candidate any more; its own unused upload is one.
      expect(state.candidates).toEqual({ [OWN_LAYER]: state.revision });
      expect(await (await bucket.get(MANIFEST))?.json()).toMatchObject({
        objects: { [`sha256-${LAYER.hex}`]: OLD_LAYER },
      });
      expect(await untracked(bucket, [ID])).toEqual([]);
    });

    it("does not make an own upload a candidate that is being deleted", async () => {
      const { bucket, live } = await repository();
      await patchState(bucket, () => ({ condemned: [OWN_LAYER] }));
      const source = { existing: existing(live, LAYER), uploaded: true };
      await commitGeneration(context(bucket), input("1.1", ID, [ROOT, [LAYER, source]]));
      expect((await stateOf(bucket)).candidates).toEqual({});
    });

    const cases: [string, (bucket: R2Bucket) => Promise<unknown>][] = [
      [
        "its version was deleted",
        (bucket) => deleteVersion(context(bucket, "d"), { version: "1.0", allows: () => true }),
      ],
      ["it is gone", (bucket) => bucket.delete(`oci/blobs/acme__api/${OLD_LAYER}`)],
      ["it is condemned", (bucket) => patchState(bucket, () => ({ condemned: [OLD_LAYER] }))],
    ];
    it.each(cases)("falls back to the own upload when %s", async (_, change) => {
      const { bucket, live } = await repository();
      const source = { existing: existing(live, LAYER), uploaded: true };
      await change(bucket);
      await commitGeneration(context(bucket), input("1.1", ID, [ROOT, [LAYER, source]]));
      expect(await (await bucket.get(MANIFEST))?.json()).toMatchObject({
        objects: { [`sha256-${LAYER.hex}`]: OWN_LAYER },
      });
    });
    it.each(cases)("is stale without an own upload when %s", async (_, change) => {
      const { bucket, live } = await repository();
      const source = { existing: existing(live, LAYER), uploaded: false };
      await change(bucket);
      const commit = commitGeneration(context(bucket), input("1.1", ID, [ROOT, [LAYER, source]]));
      await expect(commit).rejects.toMatchObject({ code: "upload_stale" });
      expect(await keysOf(bucket, "oci/pkg/acme__api/1.1/")).toEqual([]);
    });

    it("does not reuse through a version outside the caller's scope", async () => {
      const { bucket, live } = await repository();
      const source = { existing: existing(live, LAYER), uploaded: false };
      const asked: string[] = [];
      const mayReference = (version: string) => {
        asked.push(version);
        return false;
      };
      const commit = commitGeneration(
        context(bucket),
        input("1.1", ID, [ROOT, [LAYER, source]], { mayReference }),
      );
      await expect(commit).rejects.toMatchObject({ code: "upload_stale" });
      expect(asked).toEqual(["1.0"]);
    });

    it("does not reuse an object of another digest", async () => {
      const { bucket, live } = await repository();
      const source = { existing: existing(live, ROOT_0), uploaded: false };
      const commit = commitGeneration(context(bucket), input("1.1", ID, [ROOT, [LAYER, source]]));
      await expect(commit).rejects.toMatchObject({ code: "upload_stale" });
    });

    it("refuses a missing, a condemned and a wrong own upload", async () => {
      const { bucket } = await repository();
      const key = `oci/blobs/acme__api/${OWN_LAYER}`;
      const commit = () => commitGeneration(context(bucket), input("1.1", ID, [ROOT, LAYER]));
      await bucket.delete(key);
      await expect(commit()).rejects.toMatchObject({ code: "upload_incomplete" });
      await bucket.put(key, "a longer layer");
      await expect(commit()).rejects.toMatchObject({ code: "upload_mismatch" });
      const other = await blob("LAYER");
      await bucket.put(key, other.text, { sha256: other.hex });
      await expect(commit()).rejects.toMatchObject({ code: "upload_mismatch" });
      await putBlob(bucket, LAYER, ID);
      await patchState(bucket, () => ({ condemned: [OWN_LAYER] }));
      await expect(commit()).rejects.toMatchObject({ code: "upload_stale" });
    });

    it("hashes an object without a stored SHA-256", async () => {
      const { bucket } = await repository();
      const key = `oci/blobs/acme__api/${OWN_LAYER}`;
      const commit = (options?: Partial<CommitInput>) =>
        commitGeneration(context(bucket), input("1.1", ID, [ROOT, LAYER], options));
      await bucket.put(key, "LAYER");
      await expect(commit()).rejects.toMatchObject({ code: "upload_mismatch" });
      await bucket.put(key, LAYER.text);
      const hash = async (body: ReadableStream) => {
        expect(await new Response(body).text()).toBe(LAYER.text);
        return "0".repeat(64);
      };
      await expect(commit({ hash })).rejects.toMatchObject({ code: "upload_mismatch" });
      expect((await commit()).gen).toBe(GEN);
    });
  });

  describe("refusals that depend on the state", () => {
    const refusals: [string, string, Partial<RepositoryState>, Partial<CommitInput>, string?][] = [
      ["a package delete", "rate_limited", { purge: { id: "p" } }, {}],
      ["a live version", "version_exists", {}, {}, "1.0"],
      ["a version named like a tag", "tag_conflict", {}, {}, "stable"],
      ["a tag named like another version", "tag_conflict", {}, { tags: ["1.0"] }],
      ["a tag named like the version", "tag_conflict", {}, { tags: ["1.1"] }],
      [
        "a tag of a foreign version",
        "forbidden",
        {},
        { tags: ["stable"], mayMoveTag: () => false },
      ],
    ];

    it.each(refusals)(
      "%s: before anything is written",
      async (_, code, patch, options, version) => {
        const { bucket: store } = await repository();
        await patchState(store, () => patch);
        const { bucket, calls } = recording(store);
        const commit = commitGeneration(
          context(bucket),
          input(version ?? "1.1", ID, [ROOT, LAYER], options),
        );
        await expect(commit).rejects.toMatchObject({ code });
        expect(calls).toEqual([`get ${STATE_KEY}`]);
      },
    );

    const during: [string, string, (b: R2Bucket) => Promise<unknown>, Partial<CommitInput>][] = [
      [
        "a package delete",
        "rate_limited",
        (b) => patchState(b, () => ({ purge: { id: "p" } })),
        {},
      ],
      [
        "the same version",
        "version_exists",
        (b) => publish(b, "1.1", uploadId("Q", 1), [ROOT]),
        {},
      ],
      [
        "a version named like a wanted tag",
        "tag_conflict",
        (b) => publish(b, "edge", uploadId("Q", 1), [ROOT]),
        { tags: ["edge"] },
      ],
      [
        "a tag named like the version",
        "tag_conflict",
        (b) => publish(b, "2.0", uploadId("Q", 1), [ROOT], { tags: ["1.1"] }),
        {},
      ],
      [
        "the wanted tag on a foreign version",
        "forbidden",
        (b) => publish(b, "2.0", uploadId("Q", 1), [ROOT], { tags: ["edge"] }),
        { tags: ["edge"], mayMoveTag: (_, holder) => holder !== "2.0" },
      ],
      [
        "a condemned object",
        "upload_stale",
        (b) => patchState(b, () => ({ condemned: [OWN_LAYER] })),
        {},
      ],
      [
        "its own condemned manifest",
        "upload_stale",
        (b) => patchState(b, () => ({ condemned: [`pkg/1.1/${GEN}`] })),
        {},
      ],
    ];

    it.each(during)("%s appearing meanwhile: withdrawn", async (_, code, change, options) => {
      const { bucket: store } = await repository();
      // Right before the write: the commit has planned on the state without the change.
      let changed = false;
      const { bucket } = recording(store, async (call) => {
        if (call !== `put ${STATE_KEY}` || changed) return;
        changed = true;
        await change(store);
      });
      const commit = commitGeneration(context(bucket), input("1.1", ID, [ROOT, LAYER], options));
      await expect(commit).rejects.toMatchObject({ code });
      await expectWithdrawn(store, await stateOf(store));
    });
  });

  describe("verifying again", () => {
    /** Runs `change` right before the first state write and returns the calls after it. */
    async function commitDuring(change: (bucket: R2Bucket) => Promise<unknown>) {
      const { bucket: store } = await repository();
      let from = 0;
      const { bucket, calls } = recording(store, async (call, nth) => {
        if (call !== `put ${STATE_KEY}` || from > 0) return;
        from = nth;
        await change(store);
      });
      const result = commitGeneration(context(bucket), input("1.1", ID, [ROOT, LAYER]));
      return { store, result, after: () => calls.slice(from) };
    }

    it("is not needed after a conflict that swept nothing", async () => {
      const { result, after } = await commitDuring((b) => patchState(b, () => ({})));
      await result;
      expect(after()).toEqual([`get ${STATE_KEY}`, `put ${STATE_KEY}`]);
    });

    it("heads the objects and the own manifest once something was swept", async () => {
      const { result, after, store } = await commitDuring((b) =>
        patchState(b, (s) => ({ swept: s.revision + 1 })),
      );
      await result;
      expect(after()).toEqual([
        `get ${STATE_KEY}`,
        `head oci/blobs/acme__api/sha256/${ROOT.hex}/${ID}`,
        `head oci/blobs/acme__api/sha256/${LAYER.hex}/${ID}`,
        `head ${MANIFEST}`,
        `put ${STATE_KEY}`,
      ]);
      expect(await damage(store)).toEqual([]);
    });

    it.each([
      ["an object", `oci/blobs/acme__api/${OWN_LAYER}`],
      ["the own manifest", MANIFEST],
    ])("withdraws when %s was swept", async (_, key) => {
      const { result, store } = await commitDuring(async (b) => {
        await b.delete(key);
        await patchState(b, (s) => ({ swept: s.revision + 1 }));
      });
      await expect(result).rejects.toMatchObject({ code: "upload_stale" });
      await expectWithdrawn(store, await stateOf(store));
    });
  });

  describe("repetition", () => {
    it("returns the live version without writing", async () => {
      const { bucket: store } = await repository();
      const make = () => input("1.1", ID, [ROOT, LAYER]);
      const live = await commitGeneration(context(store), make());
      const { bucket, calls } = recording(store);
      expect(await commitGeneration(context(bucket, "y"), make())).toEqual(live);
      expect(calls).toEqual([`get ${STATE_KEY}`]);
      // Also when the window has passed since.
      const late = new Date(NOW.getTime() + 2 * COMMIT_WINDOW_MS);
      expect(await commitGeneration(context(bucket, "y", late), make())).toEqual(live);
    });

    it("withdraws the attempt that another one of the same upload overtook", async () => {
      const { bucket: store } = await repository();
      const make = () => input("1.1", ID, [ROOT, LAYER]);
      let faster: unknown;
      const { bucket } = recording(store, async (call) => {
        if (call !== `put ${STATE_KEY}` || faster !== undefined) return;
        faster = await commitGeneration(context(store, "y"), make());
      });
      expect(await commitGeneration(context(bucket), make())).toEqual(faster);
      expect(await keysOf(store, "oci/pkg/acme__api/1.1/")).toEqual([
        `oci/pkg/acme__api/1.1/${ID}-y0000001.json`,
      ]);
      expect(await untracked(store, [ID])).toEqual([]);
    });
  });

  it("refuses an upload that the cron may be about to recover", async () => {
    const { bucket: store } = await repository();
    const { bucket, calls } = recording(store);
    const began = NOW.getTime() - 60 * 60 * 1000;
    const commit = (time: number) =>
      commitGeneration(context(bucket, "x", new Date(time)), input("1.1", ID, [ROOT, LAYER]));
    await expect(commit(began + COMMIT_WINDOW_MS)).rejects.toMatchObject({ code: "upload_stale" });
    expect(calls).toEqual([`get ${STATE_KEY}`]);
    await commit(began + COMMIT_WINDOW_MS - 1);
  });

  it("rejects input that contradicts itself", async () => {
    const { bucket } = await repository();
    const good = input("1.1", ID, [ROOT]);
    const foreign = { ...good, manifest: { ...good.manifest, name: "acme/other" } };
    await expect(commitGeneration(context(bucket), foreign)).rejects.toThrow("another repository");
    const untyped = { ...good, mediaTypes: {} };
    await expect(commitGeneration(context(bucket), untyped)).rejects.toThrow("media type");
    expect(await keysOf(bucket, "oci/pkg/acme__api/1.1/")).toEqual([]);
  });

  describe("errors of R2", () => {
    it("withdraws when any write before the state fails", async () => {
      for (let nth = 4; nth <= 6; nth++) {
        const { bucket: store } = await repository();
        const before = await stateOf(store);
        const { bucket } = recording(store, (_, n) => {
          if (n === nth) throw new Error("R2 is down");
        });
        const commit = commitGeneration(context(bucket), input("1.1", ID, [ROOT, LAYER]));
        await expect(commit).rejects.toThrow("R2 is down");
        await expectWithdrawn(store, before);
      }
    });

    it("reports the original error, and keeps the manifest, when withdrawing fails", async () => {
      const { bucket: store } = await repository();
      const { bucket } = recording(store, async (call) => {
        if (call.startsWith("delete")) throw new Error("R2 is down");
        if (call === `put ${STATE_KEY}`) await patchState(store, () => ({ purge: { id: "p" } }));
      });
      const commit = commitGeneration(context(bucket), input("1.1", ID, [ROOT, LAYER]));
      await expect(commit).rejects.toMatchObject({ code: "rate_limited" });
      // Its staging record covers it, and the manifest names the entries.
      expect(await store.head(MANIFEST)).not.toBeNull();
      expect(await untracked(store)).toEqual([]);
    });

    it("withdraws after too many rate errors, which are definite", async () => {
      let armed = false;
      const { bucket } = await repository({
        failPut: (key) =>
          armed && key === STATE_KEY ? { error: rateError(), applied: false } : null,
      });
      const before = await stateOf(bucket);
      armed = true;
      const commit = commitGeneration(context(bucket), input("1.1", ID, [ROOT, LAYER]));
      await expect(commit).rejects.toMatchObject({ code: "rate_limited" });
      await expectWithdrawn(bucket, before);
    });

    /** The next state write throws; `applied` says whether it took effect. */
    async function ambiguous(applied: boolean) {
      let armed = false;
      const { bucket: store } = await repository({
        failPut: (key) => {
          if (!armed || key !== STATE_KEY) return null;
          armed = false;
          return { error: new Error("connection lost"), applied };
        },
      });
      return { store, arm: () => (armed = true) };
    }

    it("succeeds when the unclear state write was applied", async () => {
      const { store, arm } = await ambiguous(true);
      arm();
      const live = await commitGeneration(context(store), input("1.1", ID, [ROOT, LAYER]));
      expect(live.gen).toBe(GEN);
      expect(await damage(store)).toEqual([]);
    });

    it("leaves everything in place while the outcome is unknown; a repetition succeeds", async () => {
      const { store, arm } = await ambiguous(false);
      arm();
      const make = () => input("1.1", ID, [ROOT, LAYER]);
      await expect(commitGeneration(context(store), make())).rejects.toThrow(AmbiguousWriteError);
      // The write could still arrive, so the manifest must stay.
      expect(await store.head(MANIFEST)).not.toBeNull();
      expect(await untracked(store)).toEqual([]);
      const live = await commitGeneration(context(store, "y"), make());
      expect(live.gen).toBe(`${ID}-y0000001`);
      expect(await damage(store)).toEqual([]);
    });

    it("leaves everything in place when the state cannot be read either", async () => {
      const { store, arm } = await ambiguous(true);
      let written = false;
      const { bucket } = recording(store, (call) => {
        if (written && call === `get ${STATE_KEY}`) throw new Error("R2 is down");
        if (call === `put ${STATE_KEY}`) written = true;
      });
      arm();
      const commit = commitGeneration(context(bucket), input("1.1", ID, [ROOT, LAYER]));
      await expect(commit).rejects.toThrow(AmbiguousWriteError);
      expect((await stateOf(store)).versions["1.1"]?.gen).toBe(GEN);
      expect(await damage(store)).toEqual([]);
    });

    it("withdraws when a later write shows that the unclear one was not applied", async () => {
      const { store, arm } = await ambiguous(false);
      let written = false;
      const { bucket } = recording(store, async (call) => {
        if (written && call === `get ${STATE_KEY}`) await patchState(store, () => ({}));
        if (call === `put ${STATE_KEY}`) written = true;
      });
      const before = await stateOf(store);
      arm();
      const commit = commitGeneration(context(bucket), input("1.1", ID, [ROOT, LAYER]));
      await expect(commit).rejects.toThrow(AmbiguousWriteError);
      await expectWithdrawn(store, before);
    });
  });
});
