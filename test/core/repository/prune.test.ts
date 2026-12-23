import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, pruneRepositories } from "../../../src/core/cron";
import { rebuildPackagesMeta } from "../../../src/core/packagesMeta";
import { RETENTION_CURSOR_KEY } from "../../../src/core/repository/keys";
import { removeTag, setTag, setYanked } from "../../../src/core/repository/modify";
import {
  DAY_MS,
  previewPrune,
  prunable,
  type PruneOptions,
  pruneStep,
} from "../../../src/core/repository/prune";
import { reindexStep } from "../../../src/core/repository/reindex";
import {
  emptyState,
  type LiveVersion,
  MAX_CANDIDATES,
  record,
} from "../../../src/core/repository/state";
import { readPackagesMeta } from "../../../src/core/storage";
import {
  blob,
  type Blob,
  context,
  damage,
  type InputOptions,
  keysOf,
  leftovers,
  NOW,
  patchState,
  publish,
  recording,
  STATE_KEY,
  stateOf,
  UNLIMITED,
  uploadId,
} from "../../support/repository";

const ROOTS = await Promise.all(["a", "b", "c", "d"].map((name) => blob(`root ${name}`)));
const [A, B, C, D] = ROOTS as [Blob, Blob, Blob, Blob];
const SIGNATURE = await blob("a signature");
const LAYER = await blob("a layer");

const days = (n: number) => NOW.getTime() - n * DAY_MS;
const day = (n: number) => iso(days(n));
const iso = (time: number) => new Date(time).toISOString().replace(".000Z", "Z");

let errors: string[];

beforeEach(async () => {
  const keys = await keysOf(env.R2_BUCKET);
  if (keys.length > 0) await env.R2_BUCKET.delete(keys);
  errors = [];
  vi.spyOn(console, "error").mockImplementation((...args) => void errors.push(args.join(" ")));
});

afterEach(() => {
  vi.restoreAllMocks();
});

let uploads = 0;
/** Publishes a version, untagged unless `options` say otherwise, `age` days before now. */
function store(version: string, age: number, root: Blob, options: InputOptions = {}) {
  const id = uploadId(String(++uploads), 24 * age);
  const base = { kind: "untagged" as const, ...options };
  const commit = publish(env.R2_BUCKET, version, id, [root, LAYER], base);
  return commit.then(async (live) => {
    await patchState(env.R2_BUCKET, (state) => ({
      versions: record(
        Object.entries(state.versions).map(([v, l]) => [
          v,
          v === version ? { ...l, published: iso(days(age)) } : l,
        ]),
      ),
    }));
    return live;
  });
}

const versions = async () => Object.keys((await stateOf(env.R2_BUCKET)).versions).sort();
const step = (options: Partial<PruneOptions> = {}, bucket: R2Bucket = env.R2_BUCKET) =>
  pruneStep(context(bucket), {
    before: days(30),
    after: null,
    limit: 100,
    budget: UNLIMITED,
    ...options,
  });

describe("prunable", () => {
  const live = (kind: LiveVersion["kind"], age: number): LiveVersion => ({
    gen: `${uploadId("A")}-A0000001`,
    kind,
    digest: `sha256:${A.hex}`,
    mediaType: "manifest/test",
    size: 1,
    published: iso(days(age)),
    ...(kind === "referrer" ? { subject: `sha256:${B.hex}` } : {}),
  });
  const selected = (version: LiveVersion, tagged = false) =>
    prunable(
      {
        ...emptyState("e"),
        versions: record([["v", version]]),
        tags: record(tagged ? [["stable", { version: "v", digest: version.digest }]] : []),
      },
      days(30),
    ).length === 1;

  it.each([
    ["untagged, old", live("untagged", 31), false, true],
    ["untagged, exactly as old as the period", live("untagged", 30), false, true],
    ["untagged, young", live("untagged", 29), false, false],
    ["untagged, old, yanked", { ...live("untagged", 31), yanked: true as const }, false, true],
    ["untagged, old, with a manual tag", live("untagged", 31), true, false],
    ["untagged, old, just released", { ...live("untagged", 400), released: day(1) }, false, false],
    ["untagged, released long ago", { ...live("untagged", 400), released: day(30) }, false, true],
    ["named, old", live("image", 400), false, false],
    ["a referrer, old, whether it has an owner or not", live("referrer", 400), false, false],
  ])("%s", (_, version, tagged, expected) => {
    expect(selected(version, tagged)).toBe(expected);
  });
});

describe("pruneStep", () => {
  it("deletes what is prunable and nothing else", async () => {
    await store("1.0", 90, A, { kind: "image" });
    await store("u-old", 40, B);
    await store("u-tagged", 40, C, { tags: ["edge"] });
    await store("u-new", 3, D);
    expect(await step()).toMatchObject({ deleted: ["u-old"], more: false, cascade: false });
    expect(await versions()).toEqual(["1.0", "u-new", "u-tagged"]);
    expect(await damage(env.R2_BUCKET)).toEqual([]);
    expect(await leftovers(env.R2_BUCKET, [])).toEqual([]);
  });

  it("goes on by name after the last version, within the limit and the budget", async () => {
    for (const [i, root] of ROOTS.entries()) await store(`u${i}`, 40, root);
    const first = await step({ limit: 2 });
    expect(first).toMatchObject({ deleted: ["u0", "u1"], more: true, after: "u1" });
    const second = await step({ after: first.after, budget: { exhausted: () => true } });
    expect(second).toMatchObject({ deleted: ["u2"], more: true, after: "u2" });
    expect(await step({ after: second.after })).toMatchObject({ deleted: ["u3"], more: false });
    expect(await versions()).toEqual([]);
  });

  it("keeps a version that is tagged just before its delete", async () => {
    const { digest } = await store("u0", 40, A);
    await store("u1", 40, B);
    let tagged = false;
    const { bucket } = recording(env.R2_BUCKET, async (call) => {
      if (tagged || call !== `put ${STATE_KEY}`) return;
      tagged = true;
      const target = { tag: "edge", version: "u0", digest, allows: () => true };
      await setTag(context(env.R2_BUCKET, "t"), target);
    });
    expect(await step({}, bucket)).toMatchObject({ deleted: ["u1"], more: false });
    expect(await versions()).toEqual(["u0"]);
    expect((await stateOf(env.R2_BUCKET)).tags).toMatchObject({ edge: { version: "u0" } });
    expect(await damage(env.R2_BUCKET)).toEqual([]);
  });

  describe("counts the age from when the last manual tag left the version", () => {
    const target = (version: string, root: Blob, tag = "edge") => ({
      tag,
      version,
      digest: `sha256:${root.hex}`,
      allows: () => true,
    });
    const c = () => context(env.R2_BUCKET, "t");
    const released = async (version: string) =>
      (await stateOf(env.R2_BUCKET)).versions[version]?.released;

    it("when a publish or a retag moves it", async () => {
      await store("u0", 90, A, { tags: ["edge"] });
      await store("u1", 40, B, { tags: ["edge"] });
      expect(await released("u0")).toBe(day(40));
      expect(await released("u1")).toBeUndefined();
      await setTag(c(), target("u0", A));
      expect(await released("u0")).toBeUndefined();
      expect(await released("u1")).toBe(iso(NOW.getTime()));
      expect(await step()).toMatchObject({ deleted: [] });
      const later = { before: NOW.getTime() };
      expect(await step(later)).toMatchObject({ deleted: ["u1"] });
    });

    it("when it is removed, and only when it is the last one", async () => {
      await store("u0", 90, A, { tags: ["edge", "beta"] });
      await store("u1", 90, B);
      await removeTag(c(), { tag: "beta", allows: () => true });
      expect(await released("u0")).toBeUndefined();
      await removeTag(c(), { tag: "edge", allows: () => true });
      expect(await released("u0")).toBe(iso(NOW.getTime()));
      // One that never had a tag counts from its publication.
      expect(await step()).toMatchObject({ deleted: ["u1"] });
      await setYanked(c(), { version: "u0", yanked: true, allows: () => true });
      expect(await released("u0")).toBe(iso(NOW.getTime()));
    });

    it("or the recovery that lost the tags", async () => {
      await store("u0", 90, A, { tags: ["edge"] });
      await store("u1", 90, B);
      // A recovery takes the publication time from the manifests.
      for (const key of await keysOf(env.R2_BUCKET, "oci/pkg/")) {
        const manifest = await (await env.R2_BUCKET.get(key))?.json<object>();
        await env.R2_BUCKET.put(key, JSON.stringify({ ...manifest, published: day(90) }));
      }
      await env.R2_BUCKET.delete(STATE_KEY);
      await reindexStep(c(), null, UNLIMITED);
      expect(await versions()).toEqual(["u0", "u1"]);
      expect(await step()).toMatchObject({ deleted: [] });
      expect(await step({ before: NOW.getTime() })).toMatchObject({ deleted: ["u0", "u1"] });
    });
  });

  it("reports what it has deleted when a later delete fails; the next step fails", async () => {
    await store("u0", 40, A);
    await store("u1", 40, B);
    let writes = 0;
    const { bucket } = recording(env.R2_BUCKET, (call) => {
      if (call === `put ${STATE_KEY}` && ++writes > 1) throw new Error("R2 is down");
    });
    const first = await step({}, bucket);
    expect(first).toMatchObject({ deleted: ["u0"], more: true, after: "u0" });
    await expect(step({ after: first.after }, bucket)).rejects.toThrow("unknown");
    expect(await versions()).toEqual(["u1"]);
  });

  it("pauses while the state document has too many candidates", async () => {
    await store("u0", 40, A);
    const candidates = record(
      Array.from({ length: MAX_CANDIDATES }, (_, i): [string, number] => [
        `sha256/${i.toString(16).padStart(64, "0")}/${uploadId("C")}`,
        1,
      ]),
    );
    await patchState(env.R2_BUCKET, () => ({ candidates }));
    expect(await step()).toMatchObject({ deleted: [], more: true, full: true, after: null });
    expect(await versions()).toEqual(["u0"]);
  });

  it("deletes a version whose manifest is damaged, and says so", async () => {
    const { gen } = await store("u0", 40, A);
    await env.R2_BUCKET.put(`oci/pkg/acme__api/u0/${gen}.json`, "{");
    expect(await step()).toMatchObject({ deleted: ["u0"], damaged: ["u0"] });
  });

  it("does nothing while the repository is being deleted", async () => {
    await store("u0", 40, A);
    await patchState(env.R2_BUCKET, () => ({ purge: { id: "p" } }));
    await expect(step()).rejects.toMatchObject({ code: "rate_limited" });
  });
});

it("previewPrune names the same versions, in pages, from one read", async () => {
  for (const [i, root] of ROOTS.entries()) await store(`u${i}`, 40, root);
  const { bucket, calls } = recording(env.R2_BUCKET);
  const page = (after: string | null) =>
    previewPrune(context(bucket), { before: days(30), after, limit: 3 });
  expect(await page(null)).toEqual({ deleted: ["u0", "u1", "u2"], more: true, after: "u2" });
  expect(await page("u2")).toEqual({ deleted: ["u3"], more: false, after: "u3" });
  expect(calls).toEqual([`get ${STATE_KEY}`, `get ${STATE_KEY}`]);
  expect(await versions()).toHaveLength(4);
});

describe("retention in the cron", () => {
  const ON = { ...env, ECOSYSTEMS: "npm,oci", OCI_UNTAGGED_RETENTION_DAYS: "30" };

  /** An old signed untagged version, a tagged one with its signature, a named one. */
  async function seed() {
    const refer = (subject: Blob): InputOptions => ({
      kind: "referrer",
      subject: `sha256:${subject.hex}`,
    });
    await store("1.0", 90, A, { kind: "image" });
    await store("sig-1.0", 90, SIGNATURE, refer(A));
    await store("u-old", 40, B);
    await store("sig-old", 40, D, refer(B));
    await store("u-new", 3, C);
    await rebuildPackagesMeta(env, "oci");
  }

  it("prunes, takes the referrers along and brings the package list up to date", async () => {
    await seed();
    expect((await cleanup(ON, NOW)).prunedVersions).toBe(1);
    expect(await versions()).toEqual(["1.0", "sig-1.0", "u-new"]);
    expect((await readPackagesMeta(env)).oci["acme/api"]?.names).not.toContain("u-old");
    expect(await damage(env.R2_BUCKET)).toEqual([]);
    expect(await env.R2_BUCKET.head(RETENTION_CURSOR_KEY)).toBeNull();
    expect((await cleanup(ON, NOW)).prunedVersions).toBe(0);
    expect(errors).toEqual([]);
  });

  it.each([
    ["unset", { OCI_UNTAGGED_RETENTION_DAYS: "" }],
    ["not a number of days", { OCI_UNTAGGED_RETENTION_DAYS: "0" }],
    ["set, but the ecosystem is disabled", { ECOSYSTEMS: "npm" }],
  ])("does nothing when it is %s", async (_, settings) => {
    await seed();
    const { bucket, calls } = recording(env.R2_BUCKET);
    expect(await pruneRepositories({ ...ON, ...settings, R2_BUCKET: bucket }, NOW)).toBe(0);
    expect(calls).toEqual([]);
    expect(await versions()).toHaveLength(5);
  });

  /** Copies the repository, so that there are several with an old version. */
  async function several(names: readonly string[]) {
    await store("u0", 40, A);
    await store("u1", 40, B);
    const state = await env.R2_BUCKET.get(STATE_KEY);
    const text = (await state?.text()) ?? "";
    for (const name of names) await env.R2_BUCKET.put(`oci/state/${name}.json`, text);
    await env.R2_BUCKET.delete(STATE_KEY);
  }
  const left = async (name: string) => {
    const object = await env.R2_BUCKET.get(`oci/state/${name}.json`);
    const state = await object?.json<{ versions: Record<string, unknown> }>();
    return Object.keys(state?.versions ?? {}).length;
  };

  it("stops at the budget, and the next run begins with another repository", async () => {
    await several(["a", "b", "c"]);
    const counts = async () => [await left("a"), await left("b"), await left("c")];
    expect(await pruneRepositories(ON, NOW, 1)).toBe(1);
    expect(await counts()).toEqual([1, 2, 2]);
    expect(await pruneRepositories(ON, NOW, 1)).toBe(1);
    expect(await counts()).toEqual([1, 1, 2]);
    expect(await pruneRepositories(ON, NOW, 1)).toBe(1);
    // The end of the list was reached, so it starts over.
    expect(await pruneRepositories(ON, NOW, 1)).toBe(1);
    expect(await counts()).toEqual([0, 1, 1]);
  });

  it("goes on after a repository that fails, and says so", async () => {
    await several(["b"]);
    await env.R2_BUCKET.put("oci/state/a.json", "{");
    expect(await pruneRepositories(ON, NOW)).toBe(2);
    expect(errors[0]).toMatch(/^Retention of oci\/a: Malformed repository state/);
  });

  it("does not keep collection from running when it fails", async () => {
    await seed();
    const { bucket } = recording(env.R2_BUCKET, (call) => {
      if (call === `get ${RETENTION_CURSOR_KEY}`) throw new Error("R2 is down");
    });
    expect((await cleanup({ ...ON, R2_BUCKET: bucket }, NOW)).prunedVersions).toBe(0);
    expect(errors).toEqual(["Retention of untagged versions: R2 is down"]);
  });
});
