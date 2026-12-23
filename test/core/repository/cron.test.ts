import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  collectRepositories,
  RECOVERY_BUDGET,
  cleanupStaging as recoverUploads,
  STAGING_MAX_AGE_MS,
} from "../../../src/core/cron";
import { rebuildPackagesMeta } from "../../../src/core/packagesMeta";
import { COMMIT_WINDOW_MS } from "../../../src/core/repository/commit";
import { GRACE_MS } from "../../../src/core/repository/gc";
import { RECOVERY_CURSOR_KEY, REPOSITORY_CURSOR_KEY } from "../../../src/core/repository/keys";
import { deleteVersion } from "../../../src/core/repository/modify";
import { beginPurge } from "../../../src/core/repository/purge";
import { recoverUpload } from "../../../src/core/repository/recover";
import { MAX_CANDIDATES } from "../../../src/core/repository/state";
import { readPackagesMeta, stagingMetaKey, writeStagingMeta } from "../../../src/core/storage";
import { REPOSITORY_UPLOAD_TTL_SECONDS } from "../../../src/core/upload";
import {
  blob,
  type Blob,
  context,
  damage,
  HOUR,
  keysOf,
  leftovers,
  NAME,
  NOW,
  patchState,
  publish,
  putBlob,
  recording,
  STATE_KEY,
  stateOf,
  uploadId,
} from "../../support/repository";

const ROOT_0 = await blob("root 0");
const ROOT = await blob("root");
const STALE = uploadId("P", 25);
const REF = `sha256/${ROOT.hex}/${STALE}`;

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

async function stage(id: string, hours: number, of: Blob, name = NAME): Promise<void> {
  const created = NOW.getTime() - hours * HOUR;
  await writeStagingMeta(env, id, {
    eco: "oci",
    name,
    version: "1.1",
    files: [{ name: `sha256-${of.hex}`, size: of.size, sha256: of.hex, role: "manifest" }],
    manifest: {},
    publishedBy: "ci",
    createdAt: new Date(created).toISOString(),
    expires: new Date(created + 10 * 60 * 1000).toISOString(),
  });
}

/** A repository of any name whose state has `work` for the cron: one condemned blob. */
async function withWork(name: string): Promise<string> {
  const ref = `sha256/${ROOT.hex}/${uploadId("W", 48)}`;
  const key = `oci/blobs/${name.replaceAll("/", "__")}/${ref}`;
  await env.R2_BUCKET.put(key, ROOT.text);
  await recoverUpload(
    { ...context(env.R2_BUCKET), name },
    {
      uploadId: uploadId("W", 48),
      version: "1.0",
      blobs: [ROOT.hex],
    },
  );
  return key;
}

it("the times of an upload follow each other in the only order that is safe", () => {
  const urls = REPOSITORY_UPLOAD_TTL_SECONDS * 1000;
  // What SigV4 allows a presigned URL.
  expect(urls).toBeLessThan(7 * 24 * HOUR);
  expect(urls).toBeLessThan(COMMIT_WINDOW_MS);
  expect(COMMIT_WINDOW_MS).toBeLessThan(STAGING_MAX_AGE_MS);
  expect(STAGING_MAX_AGE_MS).toBeLessThanOrEqual(GRACE_MS);
});

describe("cleanup of stale uploads to a repository", () => {
  it("records the blobs, removes the staging record and collects, in this order", async () => {
    await publish(env.R2_BUCKET, "1.0", uploadId("A", 48), [ROOT_0]);
    await stage(STALE, 25, ROOT);
    await putBlob(env.R2_BUCKET, ROOT, STALE);
    const fresh = uploadId("F", 1);
    await stage(fresh, 1, ROOT);
    await putBlob(env.R2_BUCKET, ROOT, fresh);

    const { bucket, calls } = recording(env.R2_BUCKET);
    // The ecosystem is disabled: its uploads are recovered all the same.
    const result = await cleanup({ ...env, R2_BUCKET: bucket, ECOSYSTEMS: "npm" }, NOW);
    expect(result).toMatchObject({ staleUploads: 1, stagingObjects: 1, collectedObjects: 1 });
    const recorded = calls.indexOf(`put ${STATE_KEY}`);
    const removed = calls.indexOf(`delete ${stagingMetaKey(STALE)}`);
    const collected = calls.indexOf(`delete oci/blobs/acme__api/${REF}`);
    expect(recorded).toBeGreaterThan(-1);
    expect(removed).toBeGreaterThan(recorded);
    expect(collected).toBeGreaterThan(removed);

    expect(await keysOf(env.R2_BUCKET, "_staging/")).toEqual([stagingMetaKey(fresh)]);
    expect(await damage(env.R2_BUCKET)).toEqual([]);
    expect(await keysOf(env.R2_BUCKET, `oci/blobs/acme__api/sha256/${ROOT.hex}/`)).toEqual([
      `oci/blobs/acme__api/sha256/${ROOT.hex}/${fresh}`,
    ]);
    expect(errors).toEqual([]);
  });

  it("keeps the staging record when the blobs cannot be recorded, and goes on", async () => {
    await publish(env.R2_BUCKET, "1.0", uploadId("A", 48), [ROOT_0]);
    await patchState(env.R2_BUCKET, () => ({ purge: { id: "p" } }));
    const other = uploadId("Q", 25);
    await stage(STALE, 25, ROOT);
    await stage(other, 25, ROOT, "acme/other");
    const result = await cleanup(env, NOW);
    expect(result.staleUploads).toBe(1);
    expect(await keysOf(env.R2_BUCKET, "_staging/")).toEqual([stagingMetaKey(STALE)]);
    expect(errors).toEqual([
      `Recovery of upload ${STALE} to oci/acme/api: The repository is being deleted; try again later.`,
    ]);
  });

  it("keeps the staging record while the list of candidates is full", async () => {
    await publish(env.R2_BUCKET, "1.0", uploadId("A", 48), [ROOT_0]);
    // Young ones, which this run cannot collect.
    const refs = Array.from({ length: MAX_CANDIDATES }, (_, i): [string, number] => [
      `sha256/${i.toString(16).padStart(64, "0")}/${uploadId("C")}`,
      1,
    ]);
    await patchState(env.R2_BUCKET, () => ({ candidates: Object.fromEntries(refs) }));
    await stage(STALE, 25, ROOT);
    await putBlob(env.R2_BUCKET, ROOT, STALE);
    expect((await cleanup(env, NOW)).staleUploads).toBe(0);
    expect(await keysOf(env.R2_BUCKET, "_staging/")).toHaveLength(1);
    expect(errors.join()).toContain("too many objects wait for garbage collection");
  });

  it("keeps the staging record while the state document is missing", async () => {
    await publish(env.R2_BUCKET, "1.0", uploadId("A", 48), [ROOT_0]);
    await env.R2_BUCKET.delete(STATE_KEY);
    await stage(STALE, 25, ROOT);
    expect((await cleanup(env, NOW)).staleUploads).toBe(0);
    expect(await keysOf(env.R2_BUCKET, "_staging/")).toHaveLength(1);
    expect(errors.join()).toContain("state document of the repository is missing");
  });

  it("leaves the rest to the next run when the budget is used up", async () => {
    // Every recovery of a new repository takes four operations.
    const uploads = Math.ceil(RECOVERY_BUDGET / 4) + 2;
    for (let i = 0; i < uploads; i++) {
      await stage(uploadId(String(i), 25), 25, ROOT, `acme/r${i}`);
    }
    // Uploads of other ecosystems are not limited.
    await env.R2_BUCKET.put("_staging/ZZZ/file", "x");
    const first = await cleanup(env, new Date(Date.now() + 2 * STAGING_MAX_AGE_MS));
    expect(first.staleUploads).toBe(uploads - 2 + 1);
    expect((await cleanup(env, NOW)).staleUploads).toBe(2);
    expect(await keysOf(env.R2_BUCKET, "_staging/")).toEqual([]);
    // Hundreds of R2 operations: a loaded machine needs more than the default of 5 seconds.
  }, 30_000);

  /** A repository that is being deleted, whose uploads therefore cannot be recovered. */
  async function stuck(): Promise<void> {
    await publish(env.R2_BUCKET, "1.0", uploadId("A", 48), [ROOT_0]);
    await patchState(env.R2_BUCKET, () => ({ purge: { id: "p" } }));
  }

  it("tries a repository whose recovery failed only once in a run", async () => {
    await stuck();
    // More than the budget allows, and all before the upload to the other repository.
    for (let i = 0; i < 5; i++) await stage(uploadId(`S${i}`, 30), 30, ROOT);
    await stage(STALE, 25, ROOT, "acme/other");
    const { bucket, calls } = recording(env.R2_BUCKET);
    expect((await cleanup({ ...env, R2_BUCKET: bucket }, NOW)).staleUploads).toBe(1);
    expect(calls.filter((call) => call.startsWith("list oci/pkg/acme__api/1.1/"))).toHaveLength(1);
    expect(errors).toHaveLength(1);
    expect(await keysOf(env.R2_BUCKET, "_staging/")).toHaveLength(5);
    expect(await env.R2_BUCKET.head(RECOVERY_CURSOR_KEY)).toBeNull();
  });

  it("goes on after the last upload when the budget was used up", async () => {
    const names = ["a", "b", "c"];
    for (const [i, name] of names.entries()) {
      await stage(uploadId(name.toUpperCase(), 30 - i), 30 - i, ROOT, name);
      // Manifests without a state document: the recovery fails every time.
      const manifest = `oci/pkg/${name}/1.0/${uploadId("X", 48)}-P0000001.json`;
      await env.R2_BUCKET.put(manifest, "{}");
    }
    const tried: string[] = [];
    for (let run = 0; run < 4; run++) {
      await recoverUploads(env, NOW, 1);
      tried.push(...errors.splice(0).map((line) => line.replace(/.* to oci\/(.):.*/, "$1")));
    }
    expect(tried).toEqual(["a", "b", "c", "a"]);
  });

  it("reads no record of an upload that is younger, by its id", async () => {
    const fresh = uploadId("F", 23);
    await stage(fresh, 23, ROOT);
    await stage(STALE, 25, ROOT);
    const { bucket, calls } = recording(env.R2_BUCKET);
    expect(await recoverUploads({ R2_BUCKET: bucket }, NOW)).toMatchObject({ uploads: 1 });
    expect(calls).toContain(`get ${stagingMetaKey(STALE)}`);
    expect(calls).not.toContain(`get ${stagingMetaKey(fresh)}`);
    expect(await keysOf(env.R2_BUCKET, "_staging/")).toEqual([stagingMetaKey(fresh)]);
  });

  it("reads a limited number of records in a run, and gets to all of them", async () => {
    await stuck();
    // More uploads that cannot be recovered than a run looks at, and all before the other one.
    for (let i = 0; i < 5; i++) await stage(uploadId(`S${i}`, 30), 30, ROOT);
    await stage(STALE, 25, ROOT, "acme/other");
    const { bucket, calls } = recording(env.R2_BUCKET);
    const removed: number[] = [];
    for (let run = 0; run < 3; run++) {
      const { uploads } = await recoverUploads({ R2_BUCKET: bucket }, NOW, RECOVERY_BUDGET, 2);
      removed.push(uploads);
    }
    expect(removed).toEqual([0, 0, 1]);
    expect(calls.filter((call) => call.startsWith("get _staging/"))).toHaveLength(6);
  });

  it("collects from what a crashed first publish left once the repository exists", async () => {
    await publish(env.R2_BUCKET, "1.0", uploadId("A", 48), [ROOT_0]);
    await env.R2_BUCKET.put(`oci/pkg/acme__api/1.1/${STALE}-P0000001.json`, "{}");
    await stage(STALE, 25, ROOT);
    await cleanup(env, NOW);
    // The run also settled the package list, which the publish of the helper leaves alone.
    expect(await leftovers(env.R2_BUCKET, [])).toEqual(["left over: _meta/packages.json"]);
  });
});

describe("collectRepositories", () => {
  it("visits the repositories with work only", async () => {
    await publish(env.R2_BUCKET, "1.0", uploadId("A", 48), [ROOT_0]);
    const garbage = await withWork("acme/tools/x");
    const { bucket, calls } = recording(env.R2_BUCKET);
    expect(await collectRepositories({ R2_BUCKET: bucket }, NOW)).toBe(1);
    expect(await env.R2_BUCKET.head(garbage)).toBeNull();
    expect(calls).not.toContain(`get ${STATE_KEY}`);
    // The cursor is gone after a complete run, and the next one finds nothing.
    expect(await env.R2_BUCKET.head(REPOSITORY_CURSOR_KEY)).toBeNull();
    expect(await collectRepositories(env, NOW)).toBe(0);
  });

  it("costs two operations when there is no repository", async () => {
    const { bucket, calls } = recording(env.R2_BUCKET);
    await collectRepositories({ R2_BUCKET: bucket }, NOW);
    expect(calls).toEqual([`get ${REPOSITORY_CURSOR_KEY}`, "list oci/state/"]);
  });

  it("continues after the last repository when the budget is used up", async () => {
    const garbage: string[] = [];
    for (const name of ["a", "b", "c"]) garbage.push(await withWork(name));
    const left = async () => {
      const heads = await Promise.all(garbage.map((key) => env.R2_BUCKET.head(key)));
      return heads.map((head) => head !== null);
    };
    expect(await collectRepositories(env, NOW, 1)).toBe(1);
    expect(await left()).toEqual([false, true, true]);
    // There is work again in front of the cursor; it has to wait.
    garbage[0] = await withWork("a");
    expect(await collectRepositories(env, NOW, 1)).toBe(1);
    expect(await left()).toEqual([true, false, true]);
    expect(await collectRepositories(env, NOW, 1)).toBe(1);
    expect(await left()).toEqual([true, false, false]);
    expect(await collectRepositories(env, NOW, 1)).toBe(1);
    expect(await left()).toEqual([false, false, false]);
  });

  it("finishes the delete of a repository, over several runs if need be", async () => {
    await publish(env.R2_BUCKET, "1.0", uploadId("A", 48), [ROOT_0]);
    await rebuildPackagesMeta(env, "oci");
    await beginPurge(context(env.R2_BUCKET));
    let deleted = 0;
    let runs = 0;
    while ((await stateOf(env.R2_BUCKET)).purge !== undefined) {
      deleted += await collectRepositories(env, NOW, 1);
      if (++runs > 9) break;
    }
    // An index entry, a blob and a manifest; the last run finds nothing and ends it.
    expect({ deleted, runs }).toEqual({ deleted: 3, runs: 4 });
    expect((await readPackagesMeta(env)).oci).toEqual({});
    expect(await keysOf(env.R2_BUCKET, "oci/")).toEqual([STATE_KEY]);
    expect(errors).toEqual([]);
  });

  it("corrects the package list after a delete that ended too early", async () => {
    await publish(env.R2_BUCKET, "1.0", uploadId("A", 48), [ROOT_0]);
    await publish(env.R2_BUCKET, "1.1", uploadId("B", 48), [ROOT]);
    await rebuildPackagesMeta(env, "oci");
    await deleteVersion(context(env.R2_BUCKET), { version: "1.0", allows: () => true });
    await collectRepositories(env, NOW);
    expect((await readPackagesMeta(env)).oci[NAME]?.names).toEqual(["1.1"]);
  });

  it("goes on after a repository that fails, and says so", async () => {
    await withWork("a");
    const garbage = await withWork("b");
    await env.R2_BUCKET.put("oci/state/a.json", "{", { customMetadata: { work: "1" } });
    expect(await collectRepositories(env, NOW)).toBe(1);
    expect(await env.R2_BUCKET.head(garbage)).toBeNull();
    expect(errors).toEqual([
      "Garbage collection of oci/a: Malformed repository state: document is not JSON.",
    ]);
  });

  it("reports a live version whose manifest is damaged", async () => {
    const live = await publish(env.R2_BUCKET, "1.0", uploadId("A", 48), [ROOT_0]);
    await withWork(NAME);
    await env.R2_BUCKET.put(`oci/pkg/acme__api/1.0/${live.gen}.json`, "{");
    const warnings: unknown[] = [];
    vi.spyOn(console, "warn").mockImplementation((line) => void warnings.push(JSON.parse(line)));
    expect(await collectRepositories(env, NOW)).toBe(0);
    expect(warnings).toEqual([
      {
        event: "repository_collection_stopped",
        repository: "oci/acme/api",
        version: "1.0",
        reason: "The manifest of this version is missing or damaged; delete the version.",
      },
    ]);
  });

  it("starts at the beginning without a readable cursor", async () => {
    await withWork("a");
    await env.R2_BUCKET.put(REPOSITORY_CURSOR_KEY, "{");
    expect(await collectRepositories(env, NOW)).toBe(1);
  });

  it("does not need to store the cursor", async () => {
    await withWork("a");
    const { bucket } = recording(env.R2_BUCKET, (call) => {
      if (call === `put ${REPOSITORY_CURSOR_KEY}`) throw new Error("R2 is down");
    });
    expect(await collectRepositories({ R2_BUCKET: bucket }, NOW)).toBe(1);
  });
});

it("cleans up a stale upload whose record is malformed as before", async () => {
  await env.R2_BUCKET.put(stagingMetaKey(STALE), "{");
  const later = new Date(Date.now() + 2 * STAGING_MAX_AGE_MS);
  expect(await cleanup(env, later)).toMatchObject({ staleUploads: 1, stagingObjects: 1 });
  expect(await keysOf(env.R2_BUCKET)).toEqual([]);
});
