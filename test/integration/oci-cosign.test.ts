/** Artifacts of older cosign versions, stored under names derived from their subject. */

import { env } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Grant } from "../../src/core/grants";
import {
  cosignBundle,
  cosignLegacy,
  initBody,
  OCI_MANIFEST,
  type OciImage,
  singleArch,
} from "../fixtures/oci/images";
import { keysOf, NOW, stateOf } from "../support/repository";
import { call, credential, expectHeadParity } from "./helpers";
import { type Answer, post, publishImage, send } from "./ociPublish";

const BASE = "packages/oci/acme%2Fapi";
const REPO = "/v2/acme/api";
const grants = (versions = "*"): Grant[] => [{ eco: "oci", package: "acme/*", versions }];

const IMAGE = await singleArch([1, 2]);
const OTHER = await singleArch([3]);
const SIGNATURE = await cosignLegacy(IMAGE.root);
const SIG = `sha256-${IMAGE.root.hex}.sig`;

let publisher: string;
let reader: string;
let admin: string;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  const keys = (await keysOf(env.R2_BUCKET)).filter((key) => key !== "_meta/installation.json");
  if (keys.length > 0) await env.R2_BUCKET.delete(keys);
  publisher = await credential("publisher", "publish", grants("1.*"));
  reader = await credential("reader", "read", grants("1.*"));
  admin = await credential("root", "admin");
  await publishImage(publisher, IMAGE, "1.0.0");
  await publishImage(await credential("all", "publish", grants()), OTHER, "2.0.0");
});

afterEach(() => {
  vi.useRealTimers();
});

const outcome = ({ status, body }: Answer) => `${status} ${String(body.error ?? "")}`.trim();
const tryInit = (of: OciImage, version: string, tags?: string[]) =>
  post("publish/init", publisher, initBody(of, version, tags));
const pull = (reference: string, token = reader) =>
  call("GET", `${REPO}/manifests/${reference}`, { token });
const status = async (reference: string, token?: string) => (await pull(reference, token)).status;
async function listed(token = reader): Promise<Record<string, unknown>[]> {
  const response = await call("GET", `${REPO}/referrers/${IMAGE.root.digest}`, { token });
  expect(response.status).toBe(200);
  return (await response.json<{ manifests: Record<string, unknown>[] }>()).manifests;
}

it("are stored under their name as referrers, bytes untouched", async () => {
  expect((await publishImage(publisher, SIGNATURE, SIG)).status).toBe(201);
  const state = await stateOf(env.R2_BUCKET);
  expect(state.versions[SIG]).toMatchObject({ kind: "referrer", subject: IMAGE.root.digest });
  const response = await pull(SIG);
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe(OCI_MANIFEST);
  expect(response.headers.get("docker-content-digest")).toBe(SIGNATURE.root.digest);
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(SIGNATURE.root.bytes);
  await expectHeadParity(`${REPO}/manifests/${SIG}`, { token: reader });
  for (const { digest, role } of SIGNATURE.blobs) {
    if (role === "manifest") continue;
    const blob = await call("GET", `${REPO}/blobs/${digest}`, { token: reader });
    expect(blob.status).toBe(302);
  }
});

it("are in the Referrers API, and not in tags/list", async () => {
  await publishImage(publisher, SIGNATURE, SIG);
  const { root } = SIGNATURE;
  expect(await listed()).toEqual([
    {
      mediaType: OCI_MANIFEST,
      digest: root.digest,
      size: root.bytes.byteLength,
      // It has no type of its own.
      artifactType: "application/vnd.oci.image.config.v1+json",
    },
  ]);
  const tags = await call("GET", `${REPO}/tags/list`, { token: reader });
  expect((await tags.json<{ tags: string[] }>()).tags).toEqual(["1", "1.0", "1.0.0", "latest"]);
});

it("have a name for each kind, and one artifact under two names is listed once", async () => {
  for (const suffix of ["sig", "att", "sbom"]) {
    const name = `sha256-${IMAGE.root.hex}.${suffix}`;
    expect((await publishImage(publisher, SIGNATURE, name)).status).toBe(201);
    expect(await status(name)).toBe(200);
  }
  expect(await listed()).toHaveLength(1);
  // As with every version, the name is taken.
  expect(outcome(await tryInit(OTHER, SIG))).toBe("409 version_exists");
});

it("belong to the owners of the digest in their name", async () => {
  await publishImage(publisher, SIGNATURE, SIG);
  const foreign = await credential("foreign", "read", grants("2.*"));
  expect(await status(SIG, foreign)).toBe(404);
  expect(await status(SIGNATURE.root.digest, foreign)).toBe(404);
  expect(await listed(foreign)).toEqual([]);
  // The publisher may publish 1.* only.
  expect(outcome(await tryInit(SIGNATURE, `sha256-${OTHER.root.hex}.sig`))).toBe("403 forbidden");
  expect(outcome(await tryInit(SIGNATURE, `sha256-${"0".repeat(64)}.sig`))).toBe("403 forbidden");

  await send("POST", `${BASE}/1.0.0/yank`, admin);
  expect(await status(SIG)).toBe(404);
  expect(await status(SIGNATURE.root.digest)).toBe(200);
  await send("POST", `${BASE}/1.0.0/unyank`, admin);
  expect(await status(SIG)).toBe(200);

  expect((await send("DELETE", `${BASE}/1.0.0`, admin)).status).toBe(200);
  expect(Object.keys((await stateOf(env.R2_BUCKET)).versions)).toEqual(["2.0.0"]);
  expect(await status(SIG, admin)).toBe(404);
});

it("may name their subject, but no other one", async () => {
  const bundle = await cosignBundle(IMAGE.root);
  expect((await publishImage(publisher, bundle, SIG)).status).toBe(201);
  const other = await cosignBundle(OTHER.root);
  const name = `sha256-${IMAGE.root.hex}.att`;
  expect((await tryInit(other, name)).body.message).toContain("another `subject`");
  const itself = await tryInit(SIGNATURE, `sha256-${SIGNATURE.root.hex}.sig`);
  expect(itself.body.message).toContain("its own subject");
});

it("leave the tag of the fallback scheme and tags on them refused", async () => {
  for (const refused of [
    await tryInit(SIGNATURE, `sha256-${IMAGE.root.hex}`),
    await tryInit(SIGNATURE, SIG, ["signed"]),
  ]) {
    expect(outcome(refused)).toBe("400 invalid_request");
  }
  expect(await status(`sha256-${IMAGE.root.hex}`)).toBe(404);
});
