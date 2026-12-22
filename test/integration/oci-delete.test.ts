/** Deleting versions of a repository, and whole repositories, over the API. */

import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup } from "../../src/core/cron";
import type { Grant } from "../../src/core/grants";
import { repairPackages } from "../../src/core/settle";
import { readPackagesMeta } from "../../src/core/storage";
import { layerBlob, type OciImage, singleArch } from "../fixtures/oci/images";
import {
  damage,
  keysOf,
  LATER,
  leftovers,
  NAME,
  NOW,
  patchState,
  recording,
  STATE_KEY,
  stateOf,
} from "../support/repository";
import { call, credential } from "./helpers";
import { type Answer, commit, init, publishImage, send, upload } from "./ociPublish";

const BASE = "packages/oci/acme%2Fapi";
const grants = (versions = "*"): Grant[] => [{ eco: "oci", package: "acme/*", versions }];

/** Images that share the layer 1 and nothing else. */
const V1 = await singleArch([1, 2]);
const V2 = await singleArch([1, 3]);
const SHARED = await layerBlob(1);

let publisher: string;
let reader: string;
let admin: string;
let errors: string[];

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  const keys = (await keysOf(env.R2_BUCKET)).filter((key) => key !== "_meta/installation.json");
  if (keys.length > 0) await env.R2_BUCKET.delete(keys);
  publisher = await credential("publisher", "publish", grants());
  reader = await credential("reader", "read", grants());
  admin = await credential("root", "admin");
  errors = [];
  vi.spyOn(console, "error").mockImplementation((...args) => void errors.push(args.join(" ")));
  await publishImage(publisher, V1, "1.0.0", ["stable"]);
  await publishImage(publisher, V2, "1.1.0", ["edge"]);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const remove = (version: string, token = admin, bucket: R2Bucket = env.R2_BUCKET) =>
  send("DELETE", `${BASE}/${version}`, token, undefined, { R2_BUCKET: bucket });
const removeAll = (token = admin, bucket: R2Bucket = env.R2_BUCKET) =>
  send("DELETE", BASE, token, undefined, { R2_BUCKET: bucket });

const outcome = ({ status, body }: Answer) => `${status} ${String(body.error ?? "")}`.trim();

async function pull(reference: string): Promise<string> {
  const response = await call("HEAD", `/v2/acme/api/manifests/${reference}`, { token: reader });
  return response.headers.get("docker-content-digest") ?? String(response.status);
}

const listed = async () => (await readPackagesMeta(env)).oci[NAME]?.names;
const versions = async () => Object.keys((await stateOf(env.R2_BUCKET)).versions);

/** Expects the images to be complete and nothing else to be left long after the cron ran. */
async function expectOnly(images: Record<string, OciImage>): Promise<void> {
  expect((await versions()).sort()).toEqual(Object.keys(images).sort());
  expect(await damage(env.R2_BUCKET)).toEqual([]);
  await cleanup(env, LATER);
  const left = await leftovers(env.R2_BUCKET, []);
  expect(left.filter((problem) => !problem.startsWith("left over: _meta/"))).toEqual([]);
  const blobs = new Set(Object.values(images).flatMap(({ blobs }) => blobs.map(({ hex }) => hex)));
  const stored = await keysOf(env.R2_BUCKET, "oci/blobs/");
  expect(new Set(stored.map((key) => key.split("/")[4]))).toEqual(blobs);
}

/** A bucket that runs `meanwhile` once, just before the first call that begins with `at`. */
function interrupted(at: string, meanwhile: () => Promise<unknown>) {
  const seen = { done: false };
  const { bucket } = recording(env.R2_BUCKET, async (what) => {
    if (seen.done || !what.startsWith(at)) return;
    seen.done = true;
    await meanwhile();
  });
  return { bucket, seen };
}

describe("DELETE of a version", () => {
  it("removes the version and its tags, and keeps what others share", async () => {
    expect(await remove("1.0.0")).toMatchObject({
      status: 200,
      body: { eco: "oci", name: NAME, version: "1.0.0", deleted: true },
    });
    for (const name of ["1.0.0", "1.0", "stable", V1.root.digest]) {
      expect(await pull(name), name).toBe("404");
    }
    expect(await pull("latest")).toBe(V2.root.digest);
    expect(await listed()).toEqual(["1.1.0"]);
    const shared = await call("GET", `/v2/acme/api/blobs/${SHARED.digest}`, { token: reader });
    expect(shared.status).toBe(302);
    expect(outcome(await remove("1.0.0"))).toBe("404 not_found");
    // The blobs are only recorded: collection waits for the end of the grace period.
    expect(await keysOf(env.R2_BUCKET, `oci/blobs/acme__api/sha256/${V1.root.hex}/`)).toHaveLength(
      1,
    );
    await expectOnly({ "1.1.0": V2 });
  });

  it("lets the version be published again, with other content", async () => {
    await remove("1.0.0");
    expect((await publishImage(publisher, V2, "1.0.0")).status).toBe(201);
    expect(await pull("1.0.0")).toBe(V2.root.digest);
    // The tag of the old one is not back.
    expect(await pull("stable")).toBe("404");
    await expectOnly({ "1.0.0": V2, "1.1.0": V2 });
  });

  it("does not touch a version published again while it stalls", async () => {
    // After the state write, before the entries and the manifest go.
    const { bucket, seen } = interrupted("delete oci/", async () => {
      expect((await publishImage(publisher, V2, "1.0.0", ["stable"])).status).toBe(201);
    });
    expect((await remove("1.0.0", admin, bucket)).status).toBe(200);
    expect(seen.done).toBe(true);
    expect(await pull("stable")).toBe(V2.root.digest);
    expect(await listed()).toEqual(["1.0.0", "1.1.0"]);
    await expectOnly({ "1.0.0": V2, "1.1.0": V2 });
  });

  it("and a commit that reuses its layer: the layer stays or the commit is refused", async () => {
    await remove("1.1.0");
    for (const deleteFirst of [true, false]) {
      const started = await init(publisher, V2, "2.0.0");
      expect(started.present).toEqual([`sha256-${SHARED.hex}`]);
      await upload(started, V2);
      if (deleteFirst) {
        await remove("1.0.0");
        expect(outcome(await commit(publisher, started.uploadId))).toBe("409 upload_stale");
        expect((await publishImage(publisher, V1, "1.0.0")).status).toBe(201);
        continue;
      }
      const { bucket } = interrupted(`put ${STATE_KEY}`, () => remove("1.0.0"));
      const { status } = await commit(publisher, started.uploadId, { R2_BUCKET: bucket });
      expect(status).toBe(201);
    }
    await expectOnly({ "2.0.0": V2 });
  });

  it("needs the role and its grants", async () => {
    const narrow = await credential("narrow", "delete", grants("1.1.*"));
    expect(outcome(await remove("1.0.0", narrow))).toBe("403 forbidden");
    expect(outcome(await removeAll(narrow))).toBe("403 forbidden");
    expect(outcome(await remove("1.0.0", publisher))).toBe("403 forbidden");
    expect((await remove("1.1.0", narrow)).status).toBe(200);
    expect(outcome(await remove("9.0.0"))).toBe("404 not_found");
    expect(outcome(await remove("latest"))).toBe("404 not_found");
    expect(outcome(await send("DELETE", "packages/oci/acme__api/1.0.0", admin))).toBe(
      "404 not_found",
    );
    expect(await versions()).toEqual(["1.0.0"]);
  });

  it("succeeds although the package list or the objects cannot be written", async () => {
    const { bucket } = recording(env.R2_BUCKET, (what) => {
      if (what === "put _meta/packages.json" || what.startsWith("delete oci/")) {
        throw new Error("R2 is down");
      }
    });
    expect((await remove("1.0.0", admin, bucket)).status).toBe(200);
    expect(await pull("1.0.0")).toBe("404");
    expect(await listed()).toEqual(["1.0.0", "1.1.0"]);
    await repairPackages(env, NOW);
    expect(await listed()).toEqual(["1.1.0"]);
    await expectOnly({ "1.1.0": V2 });
  });
});

describe("DELETE of a repository", () => {
  it("removes every object and frees the name", async () => {
    const before = await stateOf(env.R2_BUCKET);
    expect(await removeAll()).toMatchObject({
      status: 200,
      body: { eco: "oci", name: NAME, deletedVersions: ["1.1.0", "1.0.0"] },
    });
    expect(await keysOf(env.R2_BUCKET, "oci/")).toEqual([STATE_KEY]);
    const after = await stateOf(env.R2_BUCKET);
    expect(after).toMatchObject({ versions: {}, tags: {}, candidates: {}, condemned: [] });
    expect(after.epoch).not.toBe(before.epoch);
    expect(after.revision).toBeGreaterThan(before.revision);
    expect(await listed()).toBeUndefined();
    for (const name of ["1.0.0", "stable", V1.root.digest]) expect(await pull(name)).toBe("404");
    expect(outcome(await removeAll())).toBe("404 not_found");
    expect(outcome(await send("GET", BASE, admin))).toBe("404 not_found");

    const again = await publishImage(publisher, V1, "1.0.0");
    // Nothing of the old repository counts as present.
    expect(again).toMatchObject({ status: 201, init: { present: [] } });
    expect(await pull("latest")).toBe(V1.root.digest);
    await expectOnly({ "1.0.0": V1 });
  });

  it("is stopped by a manifest that cannot be read; deleting that version is not", async () => {
    const { gen } = (await stateOf(env.R2_BUCKET)).versions["1.0.0"] ?? {};
    await env.R2_BUCKET.put(`oci/pkg/acme__api/1.0.0/${gen}.json`, "{");
    const keys = await keysOf(env.R2_BUCKET);
    const before = await stateOf(env.R2_BUCKET);
    expect(await removeAll()).toMatchObject({
      status: 500,
      body: {
        error: "internal_error",
        message: expect.stringContaining("The manifest of 1.0.0") as string,
      },
    });
    expect(await keysOf(env.R2_BUCKET)).toEqual(keys);
    expect(await stateOf(env.R2_BUCKET)).toEqual(before);
    expect(await pull("1.1.0")).toBe(V2.root.digest);

    expect((await remove("1.0.0")).status).toBe(200);
    expect(errors.join()).toContain("only a full scan (gc) finds the objects of the version");
    expect(await pull("1.0.0")).toBe("404");
    expect((await removeAll()).status).toBe(200);
    expect(await keysOf(env.R2_BUCKET, "oci/")).toEqual([STATE_KEY]);
  });

  it("is finished by the cron when it is interrupted", async () => {
    for (const at of ["delete oci/index/", "delete oci/blobs/", "delete oci/pkg/", "list oci/"]) {
      const { bucket } = recording(env.R2_BUCKET, (what) => {
        if (what.startsWith(at)) throw new Error("R2 is down");
      });
      // It is deleted for everybody already.
      expect((await removeAll(admin, bucket)).status, at).toBe(200);
      expect((await stateOf(env.R2_BUCKET)).purge).toBeDefined();
      expect(await listed()).toBeUndefined();
      expect(await pull("1.1.0")).toBe("404");
      expect(outcome(await send("GET", BASE, admin))).toBe("404 not_found");
      await expect(init(publisher, V1, "2.0.0")).rejects.toThrow("init answered 429");
      expect(outcome(await remove("1.0.0"))).toBe("429 rate_limited");

      await cleanup(env, NOW);
      expect(await keysOf(env.R2_BUCKET, "oci/")).toEqual([STATE_KEY]);
      expect((await stateOf(env.R2_BUCKET)).purge).toBeUndefined();
      expect((await publishImage(publisher, V1, "1.0.0")).status).toBe(201);
      expect((await publishImage(publisher, V2, "1.1.0")).status).toBe(201);
    }
  });

  it("can be repeated until it is complete", async () => {
    const { bucket } = recording(env.R2_BUCKET, (what) => {
      if (what.startsWith("delete oci/pkg/")) throw new Error("R2 is down");
    });
    await removeAll(admin, bucket);
    expect((await removeAll()).body.deletedVersions).toEqual(["1.1.0", "1.0.0"]);
    expect(await keysOf(env.R2_BUCKET, "oci/")).toEqual([STATE_KEY]);
  });

  it("refuses the commit of an upload that began before it", async () => {
    const started = await init(publisher, V1, "2.0.0");
    await upload(started, V1);
    const { bucket, seen } = interrupted(`put ${STATE_KEY}`, async () => {
      await removeAll();
      expect((await publishImage(publisher, V2, "2.0.0")).status).toBe(201);
    });
    const late = await commit(publisher, started.uploadId, { R2_BUCKET: bucket });
    expect(seen.done).toBe(true);
    expect(outcome(late)).toBe("409 version_exists");
    expect(await pull("2.0.0")).toBe(V2.root.digest);

    // And when the version is still free, although its blobs could be uploaded again.
    const other = await init(publisher, V1, "3.0.0");
    await removeAll();
    await upload(other, V1);
    expect(outcome(await commit(publisher, other.uploadId))).toBe("409 upload_stale");
    vi.setSystemTime(LATER);
    await expectOnly({});
  });

  it("removes a leftover entry of the package list, and nothing of an aliased name", async () => {
    await remove("1.0.0");
    const { bucket } = recording(env.R2_BUCKET, (what) => {
      if (what === "put _meta/packages.json") throw new Error("R2 is down");
    });
    await remove("1.1.0", admin, bucket);
    expect(await listed()).toEqual(["1.1.0"]);
    expect(outcome(await send("DELETE", "packages/oci/acme__api", admin))).toBe("404 not_found");
    expect(await removeAll()).toMatchObject({ status: 200, body: { deletedVersions: [] } });
    expect(await listed()).toBeUndefined();
    expect(outcome(await removeAll())).toBe("404 not_found");
  });

  it("answers 503 while the state document is lost", async () => {
    await env.R2_BUCKET.delete(STATE_KEY);
    const keys = await keysOf(env.R2_BUCKET);
    expect(outcome(await removeAll())).toBe("503 repository_unavailable");
    expect(outcome(await remove("1.0.0"))).toBe("503 repository_unavailable");
    expect(await keysOf(env.R2_BUCKET)).toEqual(keys);
  });

  it("includes a version published while it begins", async () => {
    const { bucket } = interrupted(`put ${STATE_KEY}`, () => publishImage(publisher, V1, "2.0.0"));
    expect((await removeAll(admin, bucket)).body.deletedVersions).toEqual([
      "2.0.0",
      "1.1.0",
      "1.0.0",
    ]);
    await patchState(env.R2_BUCKET, () => ({}));
    await expectOnly({});
  });
});
