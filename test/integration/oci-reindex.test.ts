/** Reindex, the full scan (`gc`) and the recovery of a lost state document over the API. */

import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { collectRepositories } from "../../src/core/cron";
import type { Grant } from "../../src/core/grants";
import { readPackagesMeta } from "../../src/core/storage";
import { layerBlob, singleArch } from "../fixtures/oci/images";
import {
  blob,
  damage,
  keysOf,
  LATER,
  NAME,
  NOW,
  patchState,
  putBlob,
  recording,
  STATE_KEY,
  stateOf,
  uploadId,
} from "../support/repository";
import { call, credential } from "./helpers";
import { type Answer, commit, init, publishImage, send, upload } from "./ociPublish";

const BASE = "packages/oci/acme%2Fapi";
const INDEX = "oci/index/acme__api/";
const GRANTS: Grant[] = [{ eco: "oci", package: "acme/*", versions: "*" }];

const V1 = await singleArch([1, 2]);
const V2 = await singleArch([1, 3]);
const SHARED = await layerBlob(1);

let publisher: string;
let reader: string;
let admin: string;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  const keys = (await keysOf(env.R2_BUCKET)).filter((key) => key !== "_meta/installation.json");
  if (keys.length > 0) await env.R2_BUCKET.delete(keys);
  publisher = await credential("publisher", "publish", GRANTS);
  reader = await credential("reader", "read", GRANTS);
  admin = await credential("root", "admin");
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  await publishImage(publisher, V1, "1.0.0", ["stable"]);
  await publishImage(publisher, V2, "1.1.0", ["edge"]);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const outcome = ({ status, body }: Answer) => `${status} ${String(body.error ?? "")}`.trim();

async function pull(reference: string): Promise<string> {
  const response = await call("HEAD", `/v2/acme/api/manifests/${reference}`, { token: reader });
  return response.headers.get("docker-content-digest") ?? String(response.status);
}

const reindex = (body?: unknown, bucket: R2Bucket = env.R2_BUCKET, token = admin) =>
  send("POST", `${BASE}/reindex`, token, body, { R2_BUCKET: bucket });
const gc = (body?: unknown, token = admin) => send("POST", `${BASE}/gc`, token, body);

/** Repeats a step until there is no cursor. */
async function all(step: (body?: unknown) => Promise<Answer>, body = {}): Promise<Answer[]> {
  const answers = [await step(body)];
  for (let cursor = answers[0]?.body.cursor; typeof cursor === "string";) {
    const answer = await step({ ...body, cursor });
    answers.push(answer);
    ({ cursor } = answer.body);
  }
  return answers;
}

/** A bucket that runs `meanwhile` once, just before the first call that begins with `at`. */
function interrupted(at: string, meanwhile: () => Promise<unknown>): R2Bucket {
  let done = false;
  return recording(env.R2_BUCKET, async (what) => {
    if (done || !what.startsWith(at)) return;
    done = true;
    await meanwhile();
  }).bucket;
}

describe("reindex of a repository", () => {
  it("restores a deleted index and keeps the tags", async () => {
    const entries = await keysOf(env.R2_BUCKET, INDEX);
    await env.R2_BUCKET.delete([...entries, "_meta/packages.json"]);
    expect(await pull(V1.root.digest)).toBe("404");
    expect(await reindex()).toMatchObject({
      status: 200,
      body: { eco: "oci", name: NAME, manifests: 2, damaged: [], cursor: null },
    });
    expect(await keysOf(env.R2_BUCKET, INDEX)).toEqual(entries);
    for (const name of ["1.0.0", "stable", V1.root.digest]) {
      expect(await pull(name)).toBe(V1.root.digest);
    }
    const layer = await call("GET", `/v2/acme/api/blobs/${SHARED.digest}`, { token: reader });
    expect(layer.status).toBe(302);
    expect((await readPackagesMeta(env)).oci[NAME]?.names).toEqual(["1.0.0", "1.1.0"]);
  });

  it("works in steps", async () => {
    // Entries by the hundred, so that one version uses up the budget of a request.
    const { gen } = (await stateOf(env.R2_BUCKET)).versions["1.0.0"] ?? {};
    const key = `oci/pkg/acme__api/1.0.0/${gen}.json`;
    interface Stored {
      files: { name: string; role: string; size: number; sha256: string }[];
      objects: Record<string, string>;
      mediaTypes: Record<string, string>;
    }
    const stored = await ((await env.R2_BUCKET.get(key)) as R2ObjectBody).json<Stored>();
    for (let i = 0; i < 300; i++) {
      const sha256 = String(i).padStart(64, "0");
      const name = `sha256-${sha256}`;
      stored.files.push({ name, role: "layer", size: 1, sha256 });
      stored.objects[name] = `sha256/${sha256}/${uploadId("A", 1)}`;
      stored.mediaTypes[name] = "layer";
    }
    await env.R2_BUCKET.put(key, JSON.stringify(stored));
    await env.R2_BUCKET.delete(await keysOf(env.R2_BUCKET, INDEX));
    const answers = await all(reindex);
    expect(answers.map(({ body }) => body.manifests)).toEqual([1, 2]);
    expect(answers[0]?.body.cursor).toEqual(expect.any(String));
    expect(await pull(V2.root.digest)).toBe(V2.root.digest);
  });

  it("does not bring back a version that is deleted meanwhile", async () => {
    const remove = () => send("DELETE", `${BASE}/1.0.0`, admin);
    expect((await reindex({}, interrupted(`put ${INDEX}`, remove))).status).toBe(200);
    expect(await pull(V1.root.digest)).toBe("404");
    const versions = (await keysOf(env.R2_BUCKET, INDEX)).map((key) => key.split("/").at(-2));
    expect(new Set(versions)).toEqual(new Set(["1.1.0"]));
    expect((await readPackagesMeta(env)).oci[NAME]?.names).toEqual(["1.1.0"]);
  });

  it("does not disturb a commit, nor the commit it", async () => {
    const started = await init(publisher, V1, "2.0.0");
    await upload(started, V1);
    const bucket = interrupted(`put ${INDEX}`, () => reindex());
    expect((await commit(publisher, started.uploadId, { R2_BUCKET: bucket })).status).toBe(201);
    const other = await init(publisher, V2, "2.1.0");
    await upload(other, V2);
    await reindex(
      {},
      interrupted(`put ${INDEX}`, () => commit(publisher, other.uploadId)),
    );
    expect(await damage(env.R2_BUCKET)).toEqual([]);
    expect((await readPackagesMeta(env)).oci[NAME]?.names).toHaveLength(4);
  });

  it("checks the caller, the name and the cursor", async () => {
    expect(outcome(await reindex({}, env.R2_BUCKET, publisher))).toBe("403 forbidden");
    for (const name of ["acme%2Fother", "acme__api"]) {
      const answer = await send("POST", `packages/oci/${name}/reindex`, admin);
      expect(outcome(answer), name).toBe("404 not_found");
    }
    for (const cursor of ["x", "%", 7, "%7B%7D", "null", "%7B%22after%22%3A1%7D"]) {
      expect(outcome(await reindex({ cursor })), String(cursor)).toBe("400 invalid_request");
    }
    expect((await send("DELETE", BASE, admin)).status).toBe(200);
    expect(outcome(await reindex())).toBe("404 not_found");
  });
});

describe("a repository restored from a backup of the bytes only", () => {
  it("is collected by the cron again after a reindex, by a new scan", async () => {
    await send("DELETE", `${BASE}/1.0.0`, admin);
    // The backup: 1.1.0 is live, and it needs one of the candidates.
    const shared = (await keysOf(env.R2_BUCKET, `oci/blobs/acme__api/sha256/${SHARED.hex}/`))[0];
    const ref = shared?.slice("oci/blobs/acme__api/".length) ?? "";
    const state = await stateOf(env.R2_BUCKET);
    expect(state.candidates).toHaveProperty([ref]);
    await env.R2_BUCKET.put(STATE_KEY, JSON.stringify(state));
    const scan = {
      epoch: state.epoch,
      start: state.revision,
      after: "1.1.0",
      unreferenced: Object.keys(state.candidates),
      unowned: [],
      links: [],
    };
    await env.R2_BUCKET.put("oci/gc/acme__api.json", JSON.stringify(scan));

    expect(await collectRepositories(env, LATER)).toBe(0);
    expect((await reindex()).status).toBe(200);
    // The manifest of 1.0.0, its root, config and layer; not the layer that 1.1.0 shares.
    expect(await collectRepositories(env, LATER)).toBe(4);
    expect(await damage(env.R2_BUCKET)).toEqual([]);
    expect(await stateOf(env.R2_BUCKET)).toMatchObject({ candidates: {}, condemned: [] });
  });
});

describe("a repository whose state document is lost", () => {
  it("is available again after a reindex, without tags and yanks", async () => {
    await send("POST", `${BASE}/1.0.0/yank`, admin);
    const pending = await init(publisher, V1, "2.0.0");
    await upload(pending, V1);
    await env.R2_BUCKET.delete(STATE_KEY);
    expect(await pull("1.0.0")).toBe("503");
    expect(outcome(await gc())).toBe("503 repository_unavailable");
    expect(outcome(await commit(publisher, pending.uploadId))).toBe("503 repository_unavailable");
    await expect(init(publisher, V1, "3.0.0")).rejects.toThrow("init answered 503");

    expect(await reindex()).toMatchObject({
      status: 200,
      body: {
        manifests: 2,
        damaged: [],
        cursor: null,
        recovered: true,
        message: expect.stringContaining("yanks and manual tags are lost") as string,
      },
    });
    for (const [name, digest] of [
      ["1.0.0", V1.root.digest],
      ["1.0", V1.root.digest],
      ["latest", V2.root.digest],
      [V1.root.digest, V1.root.digest],
      ["stable", "404"],
      ["edge", "404"],
    ] as const) {
      expect(await pull(name), name).toBe(digest);
    }
    expect(outcome(await commit(publisher, pending.uploadId))).toBe("409 upload_stale");
    expect((await publishImage(publisher, V1, "2.0.0", ["stable"])).status).toBe(201);
    expect(await damage(env.R2_BUCKET)).toEqual([]);
    expect((await reindex()).body).not.toHaveProperty("recovered");
  });
});

describe("the gc endpoint", () => {
  it("finds an orphan object and an orphan entry; a dry run only reports them", async () => {
    const orphan = `oci/blobs/acme__api/sha256/${"0".repeat(64)}/${uploadId("A", 48)}`;
    await env.R2_BUCKET.put(orphan, "lost");
    const entry = `${INDEX}digests/${"0".repeat(64)}/0.9.0/${uploadId("A", 48)}-x0000001`;
    await env.R2_BUCKET.put(entry, "", { customMetadata: { role: "layer" } });
    const keys = await keysOf(env.R2_BUCKET);
    const state = await stateOf(env.R2_BUCKET);

    const [dry, ...none] = await all(gc, { dryRun: true });
    expect(none).toEqual([]);
    expect(dry).toMatchObject({
      status: 200,
      body: { eco: "oci", name: NAME, dryRun: true, candidates: 1, deleted: 2, cursor: null },
    });
    expect(await keysOf(env.R2_BUCKET)).toEqual(keys);
    expect(await stateOf(env.R2_BUCKET)).toEqual(state);

    const [done] = await all(gc);
    expect(done?.body).toEqual({ ...dry?.body, dryRun: false });
    const left = await keysOf(env.R2_BUCKET);
    expect(keys.filter((key) => !left.includes(key))).toEqual([orphan, entry].sort());
    expect(await damage(env.R2_BUCKET)).toEqual([]);
    expect(await pull("stable")).toBe(V1.root.digest);
  });

  it("collects what a deleted version alone referred to, after the grace period", async () => {
    await send("DELETE", `${BASE}/1.0.0`, admin);
    // Its manifest, which the delete has condemned; the blobs are too young.
    expect((await gc()).body).toMatchObject({ deleted: 1, cursor: null });
    expect(await keysOf(env.R2_BUCKET, "oci/blobs/")).toHaveLength(7);
    vi.setSystemTime(LATER);
    admin = await credential("later", "admin");
    // The root, the config and the layer; the shared one stays.
    expect((await gc()).body).toMatchObject({ candidates: 0, deleted: 3, cursor: null });
    expect(await damage(env.R2_BUCKET)).toEqual([]);
  });

  it("answers 500 and marks nothing when a manifest cannot be read", async () => {
    await putBlob(env.R2_BUCKET, await blob("orphan"), uploadId("A", 48));
    const { gen } = (await stateOf(env.R2_BUCKET)).versions["1.0.0"] ?? {};
    await env.R2_BUCKET.put(`oci/pkg/acme__api/1.0.0/${gen}.json`, "{");
    const before = await stateOf(env.R2_BUCKET);
    const answer = await gc();
    expect(outcome(answer)).toBe("500 internal_error");
    expect(answer.body.message).toContain("The manifest of 1.0.0");
    expect(await stateOf(env.R2_BUCKET)).toEqual(before);
  });

  it("checks the caller, the package and the body", async () => {
    expect(outcome(await gc({}, publisher))).toBe("403 forbidden");
    expect(outcome(await send("POST", "packages/oci/acme%2Fother/gc", admin))).toBe(
      "404 not_found",
    );
    expect(outcome(await send("POST", "packages/npm/left-pad/gc", admin))).toBe("404 not_found");
    expect(outcome(await gc({ dryRun: "yes" }))).toBe("400 invalid_request");
    expect(outcome(await gc({ cursor: "%7B%22phase%22%3A%22x%22%7D" }))).toBe(
      "400 invalid_request",
    );
    await patchState(env.R2_BUCKET, () => ({ purge: { id: "p" } }));
    expect(outcome(await gc())).toBe("429 rate_limited");
    expect(outcome(await reindex())).toBe("429 rate_limited");
  });
});

describe("the other maintenance operations", () => {
  it("backfill-digests has nothing to do", async () => {
    const state = await stateOf(env.R2_BUCKET);
    expect(await send("POST", `${BASE}/1.0.0/backfill-digests`, admin)).toMatchObject({
      status: 200,
      body: { eco: "oci", name: NAME, version: "1.0.0", updated: false },
    });
    expect(await stateOf(env.R2_BUCKET)).toEqual(state);
    expect(outcome(await send("POST", `${BASE}/9.0.0/backfill-digests`, admin))).toBe(
      "404 not_found",
    );
  });
});
