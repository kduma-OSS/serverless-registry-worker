import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCredential } from "../../src/core/admin";
import { issueLoginToken } from "../../src/core/auth";
import { cleanup } from "../../src/core/cron";
import type { Grant } from "../../src/core/grants";
import { collect } from "../../src/core/repository/gc";
import { deleteVersion } from "../../src/core/repository/modify";
import { repairPackages } from "../../src/core/settle";
import { readPackagesMeta, readStagingMeta, stagingResultKey } from "../../src/core/storage";
import { buildx, initBody, layerBlob, type OciBlob, singleArch } from "../fixtures/oci/images";
import { rateError } from "../support/memoryBucket";
import {
  context,
  damage,
  HOUR,
  keysOf,
  LATER,
  leftovers,
  NAME,
  NOW,
  patchState,
  recording,
  STATE_KEY,
  stateOf,
  untracked,
  UNLIMITED,
} from "../support/repository";
import { credential } from "./helpers";
import { commit, init, keyOf, type OciInit, post, publishImage, send, upload } from "./ociPublish";

const all: Grant[] = [{ eco: "oci", package: "acme/*", versions: "*" }];
const only = (versions: string): Grant[] => [{ eco: "oci", package: NAME, versions }];

/** Images that share the layer 1 and nothing else. */
const V1 = await singleArch([1, 2]);
const V2 = await singleArch([1, 3]);
const SHARED = await layerBlob(1);

let token: string;
let errors: string[];

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  const keys = (await keysOf(env.R2_BUCKET)).filter((key) => key !== "_meta/installation.json");
  if (keys.length > 0) await env.R2_BUCKET.delete(keys);
  token = await credential("publisher", "publish", all);
  errors = [];
  vi.spyOn(console, "error").mockImplementation((...args) => void errors.push(args.join(" ")));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const nameOf = ({ hex }: OciBlob) => `sha256-${hex}`;
const objectsOf = (blob: OciBlob) =>
  keysOf(env.R2_BUCKET, `oci/blobs/acme__api/sha256/${blob.hex}/`);

/** The stored manifest of a live version. */
async function stored(version: string): Promise<{ objects: Record<string, string> }> {
  const { gen } = (await stateOf(env.R2_BUCKET)).versions[version] ?? {};
  const object = await env.R2_BUCKET.get(`oci/pkg/acme__api/${version}/${gen}.json`);
  if (object === null) throw new Error(`${version} has no manifest.`);
  return object.json();
}

async function expectSound(...finished: string[]): Promise<void> {
  expect(await damage(env.R2_BUCKET)).toEqual([]);
  expect(await untracked(env.R2_BUCKET, finished)).toEqual([]);
}

/** What is still in the repository long after the cron ran, and should not be. */
async function garbage(): Promise<string[]> {
  const left = await leftovers(env.R2_BUCKET, []);
  return left.filter((problem) => !problem.startsWith("left over: _meta/"));
}

/** Expects that the upload published nothing, and that the cron will remove what it stored. */
async function expectNothingPublished(uploadId: string, versions: string[] = []): Promise<void> {
  expect(Object.keys((await stateOf(env.R2_BUCKET)).versions)).toEqual(versions);
  expect((await keysOf(env.R2_BUCKET)).filter((key) => key.includes(`${uploadId}-`))).toEqual([]);
  await expectSound();
}

describe("init", () => {
  it("asks for every file of a new repository, at keys of this upload alone", async () => {
    const { status, body, headers } = await post<OciInit>(
      "publish/init",
      token,
      initBody(V1, "1.4.2", ["stable"]),
    );
    expect(status).toBe(200);
    expect(headers.get("cache-control")).toBe("no-store");
    expect(Object.keys(body)).toEqual(["uploadId", "expires", "present", "uploads"]);
    expect(body).toMatchObject({ expires: "2026-12-23T00:00:00Z", present: [] });
    expect(body.uploads.map(({ name }) => name)).toEqual(V1.blobs.map(nameOf));
    for (const [i, { putUrl, headers: signed }] of body.uploads.entries()) {
      const blob = V1.blobs[i] as OciBlob;
      expect(keyOf(putUrl)).toBe(`oci/blobs/acme__api/sha256/${blob.hex}/${body.uploadId}`);
      expect(new URL(putUrl).searchParams.get("X-Amz-SignedHeaders")).toBe(
        "content-length;host;x-amz-checksum-sha256",
      );
      expect(signed).toEqual({
        "content-length": String(blob.bytes.byteLength),
        "x-amz-checksum-sha256": btoa(
          String.fromCharCode(...(blob.hex.match(/../g) ?? []).map((h) => parseInt(h, 16))),
        ),
      });
    }
    expect(
      new Set(body.uploads.map(({ putUrl }) => putUrl.split("X-Amz-Signature=")[1])).size,
    ).toBe(V1.blobs.length);
    // The state document exists before any manifest does.
    expect((await stateOf(env.R2_BUCKET)).versions).toEqual({});
    expect(await readStagingMeta(env, body.uploadId)).toMatchObject({
      eco: "oci",
      name: NAME,
      version: "1.4.2",
      publishedBy: "publisher",
      repository: { kind: "image", tags: ["stable"], present: [], existing: {} },
    });
  });

  it("does not ask for what a version in the publish scope has", async () => {
    await publishImage(token, V1, "1.0.0");
    const started = await init(token, V2, "1.1.0");
    expect(started.present).toEqual([nameOf(SHARED)]);
    expect(started.uploads.map(({ name }) => name)).toEqual(
      V2.blobs.map(nameOf).filter((name) => name !== nameOf(SHARED)),
    );
    // The same image under another name needs no upload at all.
    expect(await init(token, V1, "1.2.0")).toMatchObject({
      present: V1.blobs.map(nameOf),
      uploads: [],
    });
    expect((await publishImage(token, V1, "1.2.0")).status).toBe(201);
    await expectSound();
  });

  it("asks for it when only versions outside the scope have it", async () => {
    await publishImage(token, V1, "1.0.0");
    const narrow = await credential("narrow", "publish", only("2.*"));
    const started = await init(narrow, V2, "2.0.0");
    expect(started.present).toEqual([]);
    expect(started.uploads).toHaveLength(V2.blobs.length);
  });

  it("asks again for a file whose object in a live version is damaged", async () => {
    await publishImage(token, V1, "1.0.0");
    const [key = ""] = await objectsOf(SHARED);
    const size = SHARED.bytes.byteLength;
    const zeros = new Uint8Array(size);
    const damages: [string, () => Promise<unknown>][] = [
      ["missing", () => env.R2_BUCKET.delete(key)],
      ["of another size", () => env.R2_BUCKET.put(key, "short")],
      ["of another content", () => env.R2_BUCKET.put(key, zeros, { sha256: zerosHex })],
      ["of another content, without a checksum", () => env.R2_BUCKET.put(key, zeros)],
    ];
    const digest = await crypto.subtle.digest("SHA-256", zeros);
    const zerosHex = Array.from(new Uint8Array(digest), (b) =>
      b.toString(16).padStart(2, "0"),
    ).join("");
    for (const [i, [what, damageIt]] of damages.entries()) {
      await damageIt();
      const { status, init: started } = await publishImage(token, V2, `1.1.${i}`);
      expect({ status, present: started.present.includes(nameOf(SHARED)) }, what).toEqual({
        status: 201,
        present: false,
      });
      // Only the version whose object it was is damaged.
      expect(await damage(env.R2_BUCKET), what).toEqual(i < 2 ? ["1.0.0: layer is lost"] : []);
      await deleteVersion(context(env.R2_BUCKET, "d"), {
        version: `1.1.${i}`,
        allows: () => true,
      });
    }
  });

  it("has a file whose object lost its checksum uploaded once more, and never hashes it", async () => {
    await publishImage(token, V1, "1.0.0");
    const [key = ""] = await objectsOf(SHARED);
    // As a tool restores it that does not know of checksums.
    await env.R2_BUCKET.put(key, SHARED.bytes);
    const { bucket, calls } = recording(env.R2_BUCKET);
    const publish = async (version: string, by = token) => {
      const started = await post<OciInit>("publish/init", by, initBody(V2, version), {
        R2_BUCKET: bucket,
      });
      await upload(started.body, V2);
      const { status } = await commit(by, started.body.uploadId, { R2_BUCKET: bucket });
      return { status, present: started.body.present, uploadId: started.body.uploadId };
    };
    const first = await publish("1.1.0");
    expect(first).toMatchObject({ status: 201, present: [] });
    const own = `sha256/${SHARED.hex}/${first.uploadId}`;
    expect((await stored("1.1.0")).objects[nameOf(SHARED)]).toBe(own);
    // 1.0.0 comes first in the index and still has the old object.
    expect(await publish("1.2.0")).toMatchObject({
      status: 201,
      present: V2.blobs.map(nameOf),
    });
    expect((await stored("1.2.0")).objects[nameOf(SHARED)]).toBe(own);
    // Nor does the upload of somebody who had to prove that he has the file.
    await deleteVersion(context(env.R2_BUCKET, "d"), { version: "1.1.0", allows: () => true });
    await deleteVersion(context(env.R2_BUCKET, "e"), { version: "1.2.0", allows: () => true });
    const narrow = await credential("narrow", "publish", only("2.*"));
    const proof = await publish("2.0.0", narrow);
    expect(proof).toMatchObject({ status: 201, present: [] });
    expect((await stored("2.0.0")).objects[nameOf(SHARED)]).toBe(
      `sha256/${SHARED.hex}/${proof.uploadId}`,
    );
    expect(calls.filter((call) => call.startsWith("get oci/blobs/"))).toEqual([]);
    await expectSound();
  });

  it("hashes an object that lost its checksum after init had called it present", async () => {
    await publishImage(token, V1, "1.0.0");
    const started = await init(token, V2, "1.1.0");
    expect(started.present).toEqual([nameOf(SHARED)]);
    await upload(started, V2);
    const [key = ""] = await objectsOf(SHARED);
    await env.R2_BUCKET.put(key, new Uint8Array(SHARED.bytes.byteLength));
    expect((await commit(token, started.uploadId)).body.error).toBe("upload_stale");
    await env.R2_BUCKET.put(key, SHARED.bytes);
    expect((await commit(token, started.uploadId)).status).toBe(201);
  });

  it("ignores index entries of versions that are not live", async () => {
    const { uploadId } = await publishImage(token, V1, "1.0.0");
    const dead = `oci/index/acme__api/digests/${SHARED.hex}/1.0.0/${uploadId}-00000000`;
    const entry = (await keysOf(env.R2_BUCKET, `oci/index/acme__api/digests/${SHARED.hex}/`))[0];
    const { customMetadata } = (await env.R2_BUCKET.head(entry ?? "")) ?? {};
    await env.R2_BUCKET.delete(entry ?? "");
    await env.R2_BUCKET.put(dead, "", { customMetadata });
    expect((await init(token, V2, "1.1.0")).present).toEqual([]);
  });

  it("refuses with the documented errors and stages nothing", async () => {
    await publishImage(token, V1, "1.0.0", ["stable"]);
    await publishImage(token, V1, "main", ["edge"]);
    const narrow = await credential("narrow", "publish", only("2.*"));
    const before = await keysOf(env.R2_BUCKET);
    const body = (version: string, tags?: string[]) => initBody(V2, version, tags);
    const large = initBody(V2, "2.0.0");
    Object.assign(large.files[0] as object, { size: 536870913 });
    const many = initBody(V2, "2.0.0");
    many.files = Array.from({ length: 513 }, (_, i) => {
      const sha256 = i.toString(16).padStart(64, "0");
      return { name: `sha256-${sha256}`, size: 1, sha256, role: "layer" };
    });
    const cases: [string, string, unknown, number, string][] = [
      ["a live version", token, body("1.0.0"), 409, "version_exists"],
      ["a version named like a tag", token, body("stable"), 409, "tag_conflict"],
      ["a tag named like a version", token, body("2.0.0", ["main"]), 409, "tag_conflict"],
      ["a tag named like itself", token, body("nightly", ["nightly"]), 409, "tag_conflict"],
      ["a version without grant", narrow, body("1.1.0"), 403, "forbidden"],
      ["a tag of another's version", narrow, body("2.0.0", ["stable"]), 403, "forbidden"],
      ["append", token, { ...body("2.0.0"), append: true }, 400, "invalid_request"],
      ["a dist-tag", token, { ...body("2.0.0"), tag: "next" }, 400, "invalid_request"],
      ["a reserved version", token, body("latest"), 400, "invalid_request"],
      ["a reserved tag", token, body("2.0.0", ["1.4"]), 400, "invalid_request"],
      ["too many files", token, many, 400, "invalid_request"],
      ["a file that is too large", token, large, 413, "payload_too_large"],
      ["a large body", token, { ...large, x: "x".repeat(4 << 20) }, 413, "payload_too_large"],
    ];
    for (const [what, by, request, status, error] of cases) {
      const answer = await post("publish/init", by, request);
      expect({ status: answer.status, error: answer.body.error }, what).toEqual({ status, error });
    }
    expect(await keysOf(env.R2_BUCKET)).toEqual(before);

    await patchState(env.R2_BUCKET, () => ({ purge: { id: "p" } }));
    const purging = await post("publish/init", token, body("2.0.0"));
    expect(purging).toMatchObject({ status: 429, body: { error: "rate_limited" } });
    expect(purging.headers.get("retry-after")).toBe("10");
  });
});

describe("commit", () => {
  it("publishes a multi-platform image end to end", async () => {
    const image = await buildx();
    const answer = await publishImage(token, image, "1.4.2", ["stable"]);
    const base = "https://registry.test/v2/acme/api";
    expect(answer).toMatchObject({
      status: 201,
      body: { eco: "oci", name: NAME, version: "1.4.2" },
    });
    expect(answer.body.url).toBe(`${base}/manifests/${image.root.digest}`);
    expect(answer.body.files).toEqual(
      image.blobs.map((blob) => ({
        name: nameOf(blob),
        url: `${base}/${blob.role === "manifest" ? "manifests" : "blobs"}/${blob.digest}`,
      })),
    );
    const state = await stateOf(env.R2_BUCKET);
    expect(state.versions["1.4.2"]).toMatchObject({
      kind: "image",
      digest: image.root.digest,
      mediaType: image.root.mediaType,
      size: image.root.bytes.byteLength,
      published: "2026-12-22T12:00:00Z",
    });
    expect(state.tags).toEqual({ stable: { version: "1.4.2", digest: image.root.digest } });
    expect(await stored("1.4.2")).toMatchObject({
      publishedBy: "publisher",
      native: { digest: image.root.digest, manifests: [{ platform: { os: "linux" } }, {}, {}, {}] },
    });
    expect((await readPackagesMeta(env)).oci).toEqual({
      [NAME]: {
        versions: 1,
        updated: "2026-12-22T12:00:00Z",
        names: ["1.4.2"],
        latestYanked: false,
      },
    });
    await expectSound(answer.uploadId);
  });

  it("reuses the object of a present file", async () => {
    await publishImage(token, V1, "1.0.0");
    const { status, body, uploadId } = await publishImage(token, V2, "1.1.0");
    expect(status).toBe(201);
    // Files that were not uploaded are listed as well.
    expect(body.files).toHaveLength(V2.blobs.length);
    expect(await objectsOf(SHARED)).toHaveLength(1);
    const name = nameOf(SHARED);
    expect((await stored("1.1.0")).objects[name]).toBe((await stored("1.0.0")).objects[name]);
    expect((await readPackagesMeta(env)).oci[NAME]?.names).toEqual(["1.0.0", "1.1.0"]);
    await expectSound(uploadId);
  });

  it("takes the upload as proof for a blob outside the scope, and only the upload", async () => {
    await publishImage(token, V1, "1.0.0");
    const narrow = await credential("narrow", "publish", only("2.*"));
    const started = await init(narrow, V2, "2.0.0");
    await upload(started, V2, [nameOf(SHARED)]);
    const refused = await commit(narrow, started.uploadId);
    expect(refused).toMatchObject({ status: 400, body: { error: "upload_incomplete" } });
    expect(refused.body.message).toContain(nameOf(SHARED));
    await expectNothingPublished(started.uploadId, ["1.0.0"]);

    // The missing upload may still be done.
    await upload(started, V2);
    expect((await commit(narrow, started.uploadId)).status).toBe(201);
    const name = nameOf(SHARED);
    expect((await stored("2.0.0")).objects[name]).toBe((await stored("1.0.0")).objects[name]);
    const proof = `sha256/${SHARED.hex}/${started.uploadId}`;
    expect((await stateOf(env.R2_BUCKET)).candidates).toHaveProperty([proof]);
    await expectSound(started.uploadId);
  });

  it("goes by the approved versions of a login token", async () => {
    await publishImage(token, V1, "1.0.0", ["stable"]);
    const project = "browser";
    const secret = { type: "login", password: "correct-horse-battery" };
    const created = await createCredential(
      env,
      { project, kind: "publish", grants: all, secret },
      NOW,
    );
    const id = created.credential.auth[0]?.id ?? "";
    const login = (...versions: string[]) =>
      issueLoginToken(
        env,
        project,
        id,
        NOW.getTime() + HOUR,
        versions.map((version) => ({ eco: "oci" as const, package: NAME, version })),
      );
    const one = await login("1.1.0");
    // Its grants cover 1.0.0, but the approval does not.
    expect((await init(one, V2, "1.1.0")).present).toEqual([]);
    const tag = await post("publish/init", one, initBody(V2, "1.1.0", ["stable"]));
    expect(tag).toMatchObject({ status: 403, body: { error: "forbidden" } });
    const other = await post("publish/init", one, initBody(V2, "1.2.0"));
    expect(other).toMatchObject({ status: 403, body: { error: "forbidden" } });

    const both = await login("1.1.0", "1.0.0");
    const { status, init: started } = await publishImage(both, V2, "1.1.0", ["stable"]);
    expect({ status, present: started.present }).toEqual({
      status: 201,
      present: [nameOf(SHARED)],
    });
    expect((await stateOf(env.R2_BUCKET)).tags.stable?.version).toBe("1.1.0");
  });

  it("keeps the uploads of two publishers of one blob apart", async () => {
    const other = await credential("other", "publish", all);
    const a = await init(token, V1, "1.0.0");
    const b = await init(other, V1, "1.1.0");
    await upload(a, V1);
    expect((await commit(token, a.uploadId)).status).toBe(201);
    expect(await commit(other, b.uploadId)).toMatchObject({
      status: 400,
      body: { error: "upload_incomplete" },
    });
    // Nor can one commit the upload of the other.
    expect((await commit(other, a.uploadId)).status).toBe(404);
    await upload(b, V1);
    expect((await commit(other, b.uploadId)).status).toBe(201);
    expect(await objectsOf(SHARED)).toHaveLength(2);
    const name = nameOf(SHARED);
    expect((await stored("1.1.0")).objects[name]).toBe(`sha256/${SHARED.hex}/${b.uploadId}`);
    await expectSound(a.uploadId, b.uploadId);
  });

  it("hashes an object without a stored SHA-256, and refuses other content", async () => {
    const started = await init(token, V1, "1.0.0");
    await upload(started, V1);
    const key = `oci/blobs/acme__api/sha256/${SHARED.hex}/${started.uploadId}`;
    await env.R2_BUCKET.put(key, new Uint8Array(SHARED.bytes.byteLength));
    expect(await commit(token, started.uploadId)).toMatchObject({
      status: 409,
      body: { error: "upload_mismatch" },
    });
    await expectNothingPublished(started.uploadId);
    await env.R2_BUCKET.put(key, "short");
    expect((await commit(token, started.uploadId)).body.error).toBe("upload_mismatch");
    await env.R2_BUCKET.put(key, SHARED.bytes);
    expect((await env.R2_BUCKET.head(key))?.checksums.sha256).toBeUndefined();
    expect((await commit(token, started.uploadId)).status).toBe(201);
  });

  it("checks again what init checked", async () => {
    const start = async (version: string, tags?: string[]) => {
      const started = await init(token, V1, version, tags);
      await upload(started, V1);
      return started.uploadId;
    };
    await publishImage(token, V2, "0.1.0");
    const version = await start("1.0.0");
    const taken = await start("stable");
    const clash = await start("1.2.0", ["main"]);
    const moved = await start("1.3.0", ["prod"]);
    const revoked = await start("1.4.0");
    await publishImage(token, V2, "1.0.0", ["stable", "prod"]);
    await publishImage(token, V2, "main");

    const outcome = async (uploadId: string) => {
      const { status, body } = await commit(token, uploadId);
      return { status, error: body.error };
    };
    expect(await outcome(version)).toEqual({ status: 409, error: "version_exists" });
    expect(await outcome(taken)).toEqual({ status: 409, error: "tag_conflict" });
    expect(await outcome(clash)).toEqual({ status: 409, error: "tag_conflict" });
    // The credential has lost the version behind `prod`, and 1.4.0.
    token = await credential("publisher", "publish", only("1.3.0"));
    expect(await outcome(moved)).toEqual({ status: 403, error: "forbidden" });
    expect(await outcome(revoked)).toEqual({ status: 403, error: "forbidden" });
    expect(Object.keys((await stateOf(env.R2_BUCKET)).versions).sort()).toEqual([
      "0.1.0",
      "1.0.0",
      "main",
    ]);
    await expectSound();
  });

  it("answers 404 for an unknown upload and while the ecosystem is disabled", async () => {
    expect((await commit(token, "01JBX9T6Q4ZK3M8N2P5R7S9V0W")).status).toBe(404);
    const { uploadId } = await init(token, V1, "1.0.0");
    expect((await commit(token, uploadId, { ECOSYSTEMS: "npm" })).status).toBe(404);
  });

  it("refuses an upload whose time is over; the cron then removes it", async () => {
    const started = await init(token, V1, "1.0.0");
    await upload(started, V1);
    vi.setSystemTime(NOW.getTime() + 23 * HOUR);
    expect(await commit(token, started.uploadId)).toMatchObject({
      status: 409,
      body: { error: "upload_stale" },
    });
    await cleanup(env, LATER);
    expect(await keysOf(env.R2_BUCKET, "_staging/")).toEqual([]);
    expect(await garbage()).toEqual([]);
    expect(await keysOf(env.R2_BUCKET, "oci/blobs/")).toEqual([]);
  });

  it("answers 429 while the state document is written too often", async () => {
    const started = await init(token, V1, "1.0.0");
    await upload(started, V1);
    const { bucket } = recording(env.R2_BUCKET, (call) => {
      if (call === `put ${STATE_KEY}`) throw rateError();
    });
    // The back-off is real time.
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void) => {
      queueMicrotask(run);
      return 0;
    }) as unknown as typeof setTimeout);
    const answer = await commit(token, started.uploadId, { R2_BUCKET: bucket });
    expect(answer).toMatchObject({ status: 429, body: { error: "rate_limited" } });
    expect(answer.headers.get("retry-after")).toBe("10");
    await expectNothingPublished(started.uploadId);
    expect((await commit(token, started.uploadId)).status).toBe(201);
    await expectSound(started.uploadId);
  });

  it("leaves everything in place when the outcome of the state write is unknown", async () => {
    const started = await init(token, V1, "1.0.0");
    await upload(started, V1);
    const { bucket } = recording(env.R2_BUCKET, (call) => {
      if (call === `put ${STATE_KEY}`) throw new Error("R2 is down");
    });
    expect(await commit(token, started.uploadId, { R2_BUCKET: bucket })).toMatchObject({
      status: 500,
      body: { error: "internal_error", message: "Internal error." },
    });
    expect(await keysOf(env.R2_BUCKET, "oci/pkg/")).toHaveLength(1);
    await cleanup(env, LATER);
    expect(await garbage()).toEqual([]);
    expect(await keysOf(env.R2_BUCKET, "oci/pkg/")).toEqual([]);
  });
});

/** The bucket, whose `nth` call fails before or after it took effect. */
function failing(nth: number, applied: boolean): { bucket: R2Bucket; failed: () => string | null } {
  let count = 0;
  let failed: string | null = null;
  const bucket = new Proxy(env.R2_BUCKET, {
    get(target, method) {
      const value: unknown = Reflect.get(target, method, target);
      if (typeof value !== "function") return value;
      return async (...args: unknown[]) => {
        const run = () => (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
        if (++count !== nth) return run();
        failed = `${String(method)} ${JSON.stringify(args[0])}`;
        if (applied) await run();
        throw new Error("R2 is down");
      };
    },
  });
  return { bucket, failed: () => failed };
}

describe("a repeated commit", () => {
  it("answers the same, without looking again, once the result is recorded", async () => {
    const first = await publishImage(token, V1, "1.0.0");
    await publishImage(token, V2, "1.1.0");
    vi.setSystemTime(NOW.getTime() + HOUR);
    const { bucket, calls } = recording(env.R2_BUCKET);
    const again = await commit(token, first.uploadId, { R2_BUCKET: bucket });
    expect(again).toMatchObject({ status: 201, body: first.body });
    expect(calls.filter((call) => call.includes("oci/"))).toEqual([]);

    await env.R2_BUCKET.delete(stagingResultKey(first.uploadId));
    const { revision } = await stateOf(env.R2_BUCKET);
    expect(await commit(token, first.uploadId)).toMatchObject({ status: 201, body: first.body });
    expect((await stateOf(env.R2_BUCKET)).revision).toBe(revision);
    // It is no new change of the package.
    expect((await readPackagesMeta(env)).oci[NAME]?.updated).toBe("2026-12-22T12:00:00Z");
  });

  it.each([false, true])(
    "finishes a commit in which any one R2 call failed (applied: %s)",
    async (applied) => {
      const expected = (await publishImage(token, V1, "1.0.0")).body;
      let steps = 0;
      for (let nth = 1; ; nth++) {
        await env.R2_BUCKET.delete(
          (await keysOf(env.R2_BUCKET)).filter((key) => key !== "_meta/installation.json"),
        );
        await publishImage(token, V2, "0.9.0");
        const started = await init(token, V1, "1.0.0");
        await upload(started, V1);
        const { bucket, failed } = failing(nth, applied);
        const { status } = await commit(token, started.uploadId, { R2_BUCKET: bucket });
        const call = failed();
        if (call === null) break;
        steps += 1;
        expect([201, 500], call).toContain(status);
        expect(await commit(token, started.uploadId), call).toMatchObject({
          status: 201,
          body: expected,
        });
        expect(await damage(env.R2_BUCKET), call).toEqual([]);
        const names = (await readPackagesMeta(env)).oci[NAME]?.names;
        if (!errors.join().includes("package list"))
          expect(names, call).toEqual(["0.9.0", "1.0.0"]);
        // The cron finds whatever the failed attempt left.
        await cleanup(env, LATER);
        expect(await garbage(), call).toEqual([]);
        expect((await readPackagesMeta(env)).oci[NAME]?.names, call).toEqual(["0.9.0", "1.0.0"]);
        errors = [];
      }
      // Reads of the staging record, objects, entries, state, package list and result.
      expect(steps).toBeGreaterThan(15);
    },
    60_000,
  );
});

describe("a slow upload", () => {
  const hour = (hours: number) => vi.setSystemTime(new Date(NOW.getTime() + hours * HOUR));
  const expiresIn = (putUrl: string) =>
    Number(new URL(putUrl).searchParams.get("X-Amz-Expires")) / 3600;

  it("is not touched by the cron, a full scan or deletes until it is committed", async () => {
    await publishImage(token, V1, "1.0.0");
    const admin = await credential("root", "admin");
    const image = await buildx(50);
    const started = await init(token, image, "2.0.0");
    const names = started.uploads.map(({ name }) => name);
    expect(started.uploads.map(({ putUrl }) => expiresIn(putUrl))).toEqual(names.map(() => 12));

    // One file after the other: each `PUT` starts while the URLs are valid.
    for (const [i, name] of names.entries()) {
      hour((11 * (i + 1)) / names.length);
      await upload(
        started,
        image,
        names.filter((other) => other !== name),
      );
      expect((await cleanup(env, new Date())).staleUploads).toBe(0);
    }
    // The scan does not know the uploads, so it nominates them, and the cron looks at them.
    const scan = await post("packages/oci/acme%2Fapi/gc", admin, {});
    expect(scan).toMatchObject({ status: 200, body: { candidates: names.length, deleted: 0 } });
    await deleteVersion(context(env.R2_BUCKET, "d", new Date()), {
      version: "1.0.0",
      allows: () => true,
    });
    for (let at = 12; at < 23; at++) {
      hour(at);
      expect((await cleanup(env, new Date())).staleUploads).toBe(0);
    }
    vi.setSystemTime(new Date(NOW.getTime() + 23 * HOUR - 1000));
    expect((await commit(token, started.uploadId)).status).toBe(201);
    await expectSound(started.uploadId);
    // The staging record goes an hour later, and the blobs stay.
    for (const at of [24, 25, 26, 48]) {
      hour(at);
      await cleanup(env, new Date());
    }
    expect(await keysOf(env.R2_BUCKET, "_staging/")).toEqual([]);
    await expectSound();
    expect(await garbage()).toEqual([]);
  });

  it("whose URL is used again after the repository was deleted leaves no garbage", async () => {
    const admin = await credential("root", "admin");
    const { init: started } = await publishImage(token, V1, "1.0.0");
    hour(6);
    expect((await send("DELETE", "packages/oci/acme%2Fapi", admin)).status).toBe(200);
    expect(await keysOf(env.R2_BUCKET, "oci/blobs/")).toEqual([]);
    await upload(started, V1);
    hour(25);
    expect((await cleanup(env, new Date())).staleUploads).toBe(1);
    expect(await keysOf(env.R2_BUCKET, "oci/blobs/")).toEqual([]);
    expect(await garbage()).toEqual([]);
  });
});

describe("commit against garbage collection", () => {
  const gc = () => collect(context(env.R2_BUCKET, "g", LATER), UNLIMITED);
  const remove = (version: string) =>
    deleteVersion(context(env.R2_BUCKET, "d"), { version, allows: () => true });

  /** Commits `uploadId` and runs `meanwhile` just before the first call `at`. */
  async function interrupted(uploadId: string, at: string, meanwhile: () => Promise<unknown>) {
    let pending = true;
    const { bucket } = recording(env.R2_BUCKET, async (call) => {
      if (!pending || call !== at) return;
      pending = false;
      await meanwhile();
    });
    const answer = await commit(token, uploadId, { R2_BUCKET: bucket });
    expect(pending).toBe(false);
    return answer;
  }

  async function reusing(): Promise<string> {
    await publishImage(token, V1, "1.0.0");
    const started = await init(token, V2, "1.1.0");
    expect(started.present).toEqual([nameOf(SHARED)]);
    await upload(started, V2);
    return started.uploadId;
  }

  it("withdraws when the reused layer was collected before the state write", async () => {
    const uploadId = await reusing();
    const answer = await interrupted(uploadId, `put ${STATE_KEY}`, async () => {
      await remove("1.0.0");
      await gc();
      expect(await objectsOf(SHARED)).toEqual([]);
    });
    expect(answer).toMatchObject({ status: 409, body: { error: "upload_stale" } });
    await expectNothingPublished(uploadId);
    // From `init` again: now the layer has to be uploaded.
    const again = await publishImage(token, V2, "1.1.0");
    expect(again.init.present).toEqual([]);
    expect(again.status).toBe(201);
    await expectSound(again.uploadId);
  });

  it("answers the same when it was collected before the commit began", async () => {
    const uploadId = await reusing();
    await remove("1.0.0");
    expect(await commit(token, uploadId)).toMatchObject({
      status: 409,
      body: { error: "upload_stale" },
    });
  });

  it("keeps the layer when the version is deleted but the commit is first", async () => {
    const uploadId = await reusing();
    const answer = await interrupted(uploadId, `put ${STATE_KEY}`, () => remove("1.0.0"));
    expect(answer.status).toBe(201);
    await gc();
    expect(await objectsOf(SHARED)).toHaveLength(1);
    await expectSound(uploadId);
  });

  it("makes a collection that has scanned already keep the layer", async () => {
    const uploadId = await reusing();
    // The layer is a candidate, although a live version has it.
    const ref = Object.values((await stored("1.0.0")).objects).find((o) => o.includes(SHARED.hex));
    await patchState(env.R2_BUCKET, () => ({ candidates: { [ref ?? ""]: 1 } }));
    let pending = true;
    let status = 0;
    const { bucket } = recording(env.R2_BUCKET, async (call) => {
      if (!pending || call !== `put ${STATE_KEY}`) return;
      pending = false;
      ({ status } = await commit(token, uploadId));
      await remove("1.0.0");
    });
    await collect(context(bucket, "g", LATER), UNLIMITED);
    expect({ pending, status }).toEqual({ pending: false, status: 201 });
    await gc();
    expect(await objectsOf(SHARED)).toHaveLength(1);
    expect(await damage(env.R2_BUCKET)).toEqual([]);
  });

  it("lets one of two concurrent commits of a version win", async () => {
    const a = await init(token, V1, "1.0.0");
    const b = await init(token, V2, "1.0.0");
    await upload(a, V1);
    await upload(b, V2);
    let status = 0;
    const answer = await interrupted(b.uploadId, `put ${STATE_KEY}`, async () => {
      ({ status } = await commit(token, a.uploadId));
    });
    expect(status).toBe(201);
    expect(answer).toMatchObject({ status: 409, body: { error: "version_exists" } });
    await expectSound(a.uploadId);
  });
});

describe("the package list", () => {
  const META = "_meta/packages.json";

  it("is repaired later when it cannot be written; the publish has succeeded", async () => {
    await publishImage(token, V1, "1.0.0");
    const started = await init(token, V2, "1.1.0");
    await upload(started, V2);
    const { bucket } = recording(env.R2_BUCKET, (call) => {
      if (call === `put ${META}`) throw new Error("R2 is down");
    });
    expect((await commit(token, started.uploadId, { R2_BUCKET: bucket })).status).toBe(201);
    expect(errors).toEqual(["The package list entry of oci/acme/api was not updated: R2 is down"]);
    expect((await readPackagesMeta(env)).oci[NAME]?.names).toEqual(["1.0.0"]);
    const markers = await keysOf(env.R2_BUCKET, "_meta/repair/");
    expect(markers).toHaveLength(1);
    expect(markers[0]).toMatch(/^_meta\/repair\/oci\/acme__api\//);

    // A repair that fails keeps the marker, and so does one while the ecosystem is disabled.
    const later = new Date(NOW.getTime() + HOUR);
    expect(await repairPackages({ ...env, R2_BUCKET: bucket }, later)).toBe(0);
    expect(await repairPackages({ ...env, ECOSYSTEMS: "npm" }, later)).toBe(0);
    expect(await keysOf(env.R2_BUCKET, "_meta/repair/")).toEqual(markers);
    expect(await repairPackages(env, later)).toBe(1);
    expect(await keysOf(env.R2_BUCKET, "_meta/repair/")).toEqual([]);
    expect((await readPackagesMeta(env)).oci[NAME]?.names).toEqual(["1.0.0", "1.1.0"]);
  });

  it("makes the commit fail when not even the marker can be stored; a repeat settles", async () => {
    const started = await init(token, V1, "1.0.0");
    await upload(started, V1);
    const { bucket } = recording(env.R2_BUCKET, (call) => {
      if (call.startsWith("put _meta/")) throw new Error("R2 is down");
    });
    expect((await commit(token, started.uploadId, { R2_BUCKET: bucket })).status).toBe(500);
    expect((await commit(token, started.uploadId)).status).toBe(201);
    expect((await readPackagesMeta(env)).oci[NAME]?.names).toEqual(["1.0.0"]);
  });
});

describe("a repository whose state document is lost", () => {
  it("is unavailable to init and commit, which change nothing", async () => {
    await publishImage(token, V1, "1.0.0");
    const started = await init(token, V2, "1.1.0");
    await upload(started, V2);
    await env.R2_BUCKET.delete(STATE_KEY);
    const before = await keysOf(env.R2_BUCKET);
    const unavailable = { status: 503, body: { error: "repository_unavailable" } };
    const answer = await post("publish/init", token, initBody(V2, "1.2.0"));
    expect(answer).toMatchObject(unavailable);
    expect(answer.body.message).toContain("reindex");
    expect(await commit(token, started.uploadId)).toMatchObject(unavailable);
    expect(await keysOf(env.R2_BUCKET)).toEqual(before);
    // Other repositories work.
    const other = { ...initBody(V2, "1.2.0"), name: "acme/other" };
    expect((await post("publish/init", token, other)).status).toBe(200);
  });

  it("is not confused with one whose first publish crashed", async () => {
    const started = await init(token, V1, "1.0.0");
    await upload(started, V1);
    // The manifest is written, the state is not.
    const { bucket } = recording(env.R2_BUCKET, (call) => {
      if (call === `put ${STATE_KEY}`) throw new Error("the isolate died");
    });
    await commit(token, started.uploadId, { R2_BUCKET: bucket });
    expect(await keysOf(env.R2_BUCKET, "oci/pkg/")).toHaveLength(1);
    expect((await publishImage(token, V2, "1.1.0")).status).toBe(201);
  });
});
