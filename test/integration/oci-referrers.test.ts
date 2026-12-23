/** Referrers – signatures, SBOMs, attestations – over the API and `/v2/`. */

import { createExecutionContext, env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCredential } from "../../src/core/admin";
import { getCredential, issueLoginToken, putCredential } from "../../src/core/auth";
import { cleanup } from "../../src/core/cron";
import type { Grant } from "../../src/core/grants";
import { readPackagesMeta } from "../../src/core/storage";
import type { Env } from "../../src/env";
import worker from "../../src/index";
import {
  buildx,
  cosignBundle,
  descriptor,
  emptyJson,
  helmChart,
  image,
  initBody,
  layerBlob,
  manifestBlob,
  OCI_INDEX,
  OCI_MANIFEST,
  type OciBlob,
  type OciImage,
  orasFile,
  orasSbom,
  SIGSTORE_BUNDLE,
  singleArch,
  SPDX,
  untaggedName,
} from "../fixtures/oci/images";
import {
  damage,
  keysOf,
  LATER,
  leftovers,
  NAME,
  NOW,
  patchState,
  recording,
  stateOf,
} from "../support/repository";
import { type CallOptions, credential, expectHeadParity, ORIGIN } from "./helpers";
import { type Answer, commit, init, post, publishImage, send, upload } from "./ociPublish";

const BASE = "packages/oci/acme%2Fapi";
const REPO = "/v2/acme/api";
const grants = (versions = "*"): Grant[] => [{ eco: "oci", package: "acme/*", versions }];

const V1 = await buildx(10, true);
/** Another index with one of the platform manifests of V1. */
const PLATFORM = V1.blobs.find((b) => b.role === "manifest" && b !== V1.root) as OciBlob;
const PLATFORM_JSON = JSON.parse(new TextDecoder().decode(PLATFORM.bytes)) as {
  config: { digest: string };
  layers: { digest: string }[];
};
const V2 = await (async () => {
  const digests = [PLATFORM_JSON.config, ...PLATFORM_JSON.layers].map(({ digest }) => digest);
  const root = await manifestBlob(OCI_INDEX, {
    schemaVersion: 2,
    mediaType: OCI_INDEX,
    manifests: [descriptor(PLATFORM, { platform: { architecture: "amd64", os: "linux" } })],
  });
  return image(root, [PLATFORM, ...V1.blobs.filter(({ digest }) => digests.includes(digest))]);
})();
const OTHER = await singleArch([7]);
const SIGNATURE = await cosignBundle(V1.root);
const SBOM = await orasSbom(PLATFORM);

let publisher: string;
let reader: string;
let admin: string;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  const keys = (await keysOf(env.R2_BUCKET)).filter((key) => key !== "_meta/installation.json");
  if (keys.length > 0) await env.R2_BUCKET.delete(keys);
  publisher = await credential("publisher", "publish", grants());
  reader = await credential("reader", "read", grants());
  admin = await credential("root", "admin");
  await publishImage(publisher, V1, "1.0.0");
  await publishImage(publisher, V2, "2.0.0");
  await publishImage(publisher, OTHER, "3.0.0");
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const outcome = ({ status, body }: Answer) => `${status} ${String(body.error ?? "")}`.trim();
const refer = (of: OciImage, token = publisher) => publishImage(token, of, untaggedName(of));
const tryInit = (of: OciImage, token: string) =>
  post("publish/init", token, initBody(of, untaggedName(of)));
const remove = (version: string) => send("DELETE", `${BASE}/${version}`, admin);
const yank = (version: string, how = "yank") => send("POST", `${BASE}/${version}/${how}`, admin);
const versions = async () => Object.keys((await stateOf(env.R2_BUCKET)).versions).sort();

async function call(method: string, path: string, options: CallOptions = {}): Promise<Response> {
  return worker.fetch(
    new Request(`${ORIGIN}${path}`, {
      method,
      headers: { authorization: `Bearer ${options.token}` },
    }) as Parameters<typeof worker.fetch>[0],
    env as unknown as Env,
    createExecutionContext(),
  );
}

interface Descriptor {
  mediaType: string;
  digest: string;
  size: number;
  artifactType?: string;
  annotations?: Record<string, string>;
}

/** The descriptors of the Referrers API, after checking everything that is always the same. */
async function list(subject: string, token = reader, query = ""): Promise<Descriptor[]> {
  const path = `${REPO}/referrers/${subject}${query}`;
  const response = await call("GET", path, { token });
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe(OCI_INDEX);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(response.headers.get("oci-filters-applied")).toBe(query === "" ? null : "artifactType");
  const { manifests, ...rest } = await response.json<{ manifests: Descriptor[] }>();
  expect(rest).toEqual({ schemaVersion: 2, mediaType: OCI_INDEX });
  await expectHeadParity(path, { token }, call);
  return manifests;
}
const digests = async (subject: string, token?: string) =>
  (await list(subject, token)).map(({ digest }) => digest);

/** What a credential gets for every manifest and blob of an artifact, by digest. */
async function access(of: OciImage, token: string): Promise<string> {
  const statuses = new Set<number>();
  for (const { digest, role } of of.blobs) {
    const path = `${REPO}/${role === "manifest" ? "manifests" : "blobs"}/${digest}`;
    statuses.add((await call("HEAD", path, { token })).status);
  }
  return [...statuses].join();
}

describe("a publish of a referrer without a grant for the repository", () => {
  it("is refused alike whatever is there, at init and at commit", async () => {
    const other = await credential("other", "publish", [
      { eco: "oci", package: "other/*", versions: "*" },
    ]);
    const message = `This credential may not publish a version that contains the subject ${V1.root.digest}.`;
    const refused = { status: 403, body: { error: "forbidden", message } };
    // Its grants were taken away after the upload had begun.
    const mover = await credential("mover", "publish", grants());
    const started = await init(mover, SIGNATURE, untaggedName(SIGNATURE));
    await upload(started, SIGNATURE);
    const stored = await getCredential(env, "mover");
    if (stored === null) throw new Error("No credential.");
    await putCredential(env, {
      ...stored,
      grants: { ...stored.grants, publish: [{ eco: "oci", package: "other/*", versions: "*" }] },
    });
    const states: [string, () => Promise<unknown>][] = [
      ["there", () => Promise.resolve()],
      ["being deleted", () => patchState(env.R2_BUCKET, () => ({ purge: { id: "p" } }))],
      ["lost", () => env.R2_BUCKET.delete("oci/state/acme__api.json")],
      ["missing", async () => env.R2_BUCKET.delete(await keysOf(env.R2_BUCKET, "oci/"))],
    ];
    for (const [what, arrange] of states) {
      await arrange();
      expect(await tryInit(SIGNATURE, other), what).toMatchObject(refused);
      expect(await commit(mover, started.uploadId), what).toMatchObject(refused);
    }
    // Nothing was created on the way.
    expect(await keysOf(env.R2_BUCKET, "oci/")).toEqual([]);
  });
});

describe("the Referrers API", () => {
  it("describes the referrers of a root and of a platform manifest", async () => {
    expect((await refer(SIGNATURE)).status).toBe(201);
    expect((await refer(SBOM)).status).toBe(201);
    expect(await list(V1.root.digest)).toEqual([
      {
        mediaType: OCI_MANIFEST,
        digest: SIGNATURE.root.digest,
        size: SIGNATURE.root.bytes.byteLength,
        artifactType: SIGSTORE_BUNDLE,
        annotations: {
          "dev.sigstore.bundle.content": "dsse-envelope",
          "dev.sigstore.bundle.predicateType": "https://sigstore.dev/cosign/sign/v1",
          "org.opencontainers.image.created": "2026-12-20T10:12:00Z",
        },
      },
    ]);
    expect(await list(PLATFORM.digest)).toMatchObject([
      { digest: SBOM.root.digest, artifactType: SPDX },
    ]);
  });

  it("filters by type", async () => {
    const sbom = await orasSbom(V1.root);
    await refer(SIGNATURE);
    await refer(sbom);
    expect(await digests(V1.root.digest)).toHaveLength(2);
    const query = (type: string) => `?artifactType=${encodeURIComponent(type)}`;
    expect(await list(V1.root.digest, reader, query(SPDX))).toMatchObject([
      { digest: sbom.root.digest },
    ]);
    expect(await list(V1.root.digest, reader, query("a/b"))).toEqual([]);
  });

  it("does not list attestations inside an index, which have a subject, too", async () => {
    expect(await list(PLATFORM.digest)).toEqual([]);
    const { kind } = (await stateOf(env.R2_BUCKET)).versions["1.0.0"] ?? {};
    expect(kind).toBe("image");
  });

  it("is empty for what the caller may not read, as for what does not exist", async () => {
    await refer(SIGNATURE);
    const narrow = await credential("narrow", "read", grants("2.*"));
    const foreign = await credential("foreign", "read", [
      { ...grants()[0], package: "x" } as Grant,
    ]);
    for (const token of [narrow, foreign]) expect(await list(V1.root.digest, token)).toEqual([]);
    for (const digest of [`sha256:${"0".repeat(64)}`, "sha512:00", SIGNATURE.root.digest]) {
      expect(await list(digest)).toEqual([]);
    }
  });
});

describe("reading a referrer", () => {
  it("takes one readable owner, for its manifest and its blobs", async () => {
    await refer(SIGNATURE);
    await refer(SBOM);
    const cases: [string, string, string][] = [
      // Only 1.0.0 owns the subject of the signature; both own that of the SBOM.
      ["=1.0.0", "200", "200"],
      ["2.*", "404", "200"],
      ["=3.0.0", "404", "404"],
      ["*", "200", "200"],
      // Its own name opens nothing.
      [`=${untaggedName(SIGNATURE)}`, "404", "404"],
    ];
    const unique = ({ root, blobs }: OciImage): OciImage => ({
      root,
      blobs: blobs.filter(({ role }) => role !== "config"),
    });
    for (const [range, signature, sbom] of cases) {
      const token = await credential("narrow", "read", grants(range));
      expect(await access(unique(SIGNATURE), token), range).toBe(signature);
      expect(await access(unique(SBOM), token), range).toBe(sbom);
      expect(await digests(V1.root.digest, token), range).toHaveLength(signature === "200" ? 1 : 0);
      expect(await digests(PLATFORM.digest, token), range).toHaveLength(sbom === "200" ? 1 : 0);
      // The empty config is shared by both.
      const empty = await call("HEAD", `${REPO}/blobs/${(await emptyJson()).digest}`, { token });
      expect(empty.status, range).toBe(sbom === "200" ? 200 : 404);
    }
  });

  it("works by digest only", async () => {
    await refer(SIGNATURE);
    const byName = await call("GET", `${REPO}/manifests/${untaggedName(SIGNATURE)}`, {
      token: admin,
    });
    expect(byName.status).toBe(404);
    const tags = await call("GET", `${REPO}/tags/list`, { token: admin });
    expect(await tags.text()).not.toContain("sha256");
    const response = await call("GET", `${REPO}/manifests/${SIGNATURE.root.digest}`, {
      token: reader,
    });
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(SIGNATURE.root.bytes);
  });

  it("goes on by digest, but not in the list, while all its owners are yanked", async () => {
    await refer(SBOM);
    await yank("1.0.0");
    expect(await digests(PLATFORM.digest)).toHaveLength(1);
    // For this one the owner that is not yanked does not exist.
    const narrow = await credential("narrow", "read", grants("=1.0.0"));
    expect(await digests(PLATFORM.digest, narrow)).toEqual([]);
    await yank("2.0.0");
    expect(await digests(PLATFORM.digest)).toEqual([]);
    expect(await access(SBOM, reader)).toBe("200");
    await yank("2.0.0", "unyank");
    expect(await digests(PLATFORM.digest)).toHaveLength(1);
    // Yanked itself.
    expect((await yank(untaggedName(SBOM))).status).toBe(200);
    expect(await digests(PLATFORM.digest)).toEqual([]);
    expect(await access(SBOM, reader)).toBe("200");
  });

  it("follows referrers of referrers", async () => {
    const signed = await cosignBundle(SBOM.root);
    await refer(SBOM);
    expect((await refer(signed)).status).toBe(201);
    const narrow = await credential("narrow", "read", grants("2.*"));
    expect(await digests(SBOM.root.digest, narrow)).toEqual([signed.root.digest]);
    expect(await access(signed, narrow)).toBe("200");
    const other = await credential("other", "read", grants("=3.0.0"));
    expect(await access(signed, other)).toBe("404");
  });
});

describe("publishing a referrer", () => {
  it("takes a grant for one owner, and none for its own name", async () => {
    const narrow = await credential("narrow", "publish", grants("1.*"));
    expect((await refer(SIGNATURE, narrow)).status).toBe(201);
    expect((await refer(SBOM, narrow)).status).toBe(201);
    const none = await credential("none", "publish", grants("=3.0.0"));
    expect(outcome(await tryInit(await cosignBundle(V1.root, 41), none))).toBe("403 forbidden");
    const own = await cosignBundle(V1.root, 42);
    const named = await credential("named", "publish", grants(`=${untaggedName(own)}`));
    expect(outcome(await tryInit(own, named))).toBe("403 forbidden");
    // Neither does it tell that the referrer is there already.
    expect(outcome(await tryInit(SIGNATURE, none))).toBe("403 forbidden");
    expect(outcome(await tryInit(SIGNATURE, narrow))).toBe("409 version_exists");
  });

  it("works with a login token that was approved for the image", async () => {
    const secret = { type: "login", password: "correct-horse-battery" };
    const { credential: signer } = await createCredential(
      env,
      { project: "signer", kind: "publish", grants: grants(), secret },
      NOW,
    );
    const login = (version: string) =>
      issueLoginToken(env, "signer", signer.auth[0]?.id ?? "", NOW.getTime() + 900_000, [
        { eco: "oci", package: NAME, version },
      ]);
    const image4 = await singleArch([8]);
    const signature = await cosignBundle(image4.root);
    const token = await login("4.0.0");
    // The image and then its signature, with one approval.
    expect((await publishImage(token, image4, "4.0.0")).status).toBe(201);
    expect((await refer(signature, token)).status).toBe(201);
    expect(await digests(image4.root.digest)).toEqual([signature.root.digest]);
    expect(outcome(await tryInit(SIGNATURE, token))).toBe("403 forbidden");
    expect(outcome(await tryInit(SIGNATURE, await login(untaggedName(SIGNATURE))))).toBe(
      "403 forbidden",
    );
  });

  it("is refused without a live owner, also when it goes away before the commit", async () => {
    const lost = await cosignBundle((await singleArch([9])).root);
    expect(outcome(await tryInit(lost, publisher))).toBe("403 forbidden");
    expect(outcome(await tryInit(lost, admin))).toBe("403 forbidden");
    const started = await init(publisher, SIGNATURE, untaggedName(SIGNATURE));
    await upload(started, SIGNATURE);
    await remove("1.0.0");
    expect(outcome(await commit(publisher, started.uploadId))).toBe("403 forbidden");
    expect(await versions()).toEqual(["2.0.0", "3.0.0"]);
  });

  it("is refused when the owner goes away while the commit writes", async () => {
    const started = await init(publisher, SIGNATURE, untaggedName(SIGNATURE));
    await upload(started, SIGNATURE);
    let done = false;
    const { bucket } = recording(env.R2_BUCKET, async (what) => {
      if (done || !what.startsWith("put oci/state/")) return;
      done = true;
      await remove("1.0.0");
    });
    const answer = await commit(publisher, started.uploadId, { R2_BUCKET: bucket });
    expect(done).toBe(true);
    expect(outcome(answer)).toBe("403 forbidden");
    expect(await keysOf(env.R2_BUCKET, "oci/index/acme__api/referrers/")).toEqual([]);
  });

  it("stops at 16 for one subject, also when two commits race", async () => {
    await refer(SIGNATURE);
    const { gen } = (await stateOf(env.R2_BUCKET)).versions[untaggedName(SIGNATURE)] ?? {};
    expect(gen).toBeDefined();
    await patchState(env.R2_BUCKET, ({ versions: live }) => {
      const one = live[untaggedName(SIGNATURE)];
      if (one === undefined) throw new Error("The signature is not live.");
      const more = Array.from({ length: 14 }, (_, i) => [`filler-${i}`, one] as const);
      return { versions: { ...live, ...Object.fromEntries(more) } };
    });
    const [a, b] = [await cosignBundle(V1.root, 50), await cosignBundle(V1.root, 51)];
    const first = await init(publisher, a, untaggedName(a));
    const second = await init(publisher, b, untaggedName(b));
    await upload(first, a);
    await upload(second, b);
    let done = false;
    const { bucket } = recording(env.R2_BUCKET, async (what) => {
      if (done || !what.startsWith("put oci/state/")) return;
      done = true;
      expect((await commit(publisher, second.uploadId)).status).toBe(201);
    });
    const late = await commit(publisher, first.uploadId, { R2_BUCKET: bucket });
    expect(outcome(late)).toBe("409 referrer_limit");
    expect(late.body.message).toContain("16");
    expect(outcome(await tryInit(a, publisher))).toBe("409 referrer_limit");
    // The limit is that of one subject.
    expect((await refer(SBOM)).status).toBe(201);
  });

  it("cannot be combined with tags, nor can a tag be set later", async () => {
    const tagged = initBody(SIGNATURE, untaggedName(SIGNATURE), ["signed"]);
    expect(outcome(await post("publish/init", publisher, tagged))).toBe("400 invalid_request");
    await refer(SIGNATURE);
    const target = { version: untaggedName(SIGNATURE), digest: SIGNATURE.root.digest };
    expect(outcome(await send("PUT", `${BASE}/tags/signed`, publisher, target))).toBe(
      "400 invalid_request",
    );
  });
});

describe("the end of a referrer", () => {
  it("comes with its last owner, not with the first", async () => {
    await refer(SIGNATURE);
    await refer(SBOM);
    expect((await remove("1.0.0")).status).toBe(200);
    // The SBOM belongs to a manifest that 2.0.0 has, too.
    expect(await versions()).toEqual(["2.0.0", "3.0.0", untaggedName(SBOM)]);
    expect(await digests(PLATFORM.digest)).toEqual([SBOM.root.digest]);
    expect(await access(SBOM, reader)).toBe("200");
    expect(await digests(V1.root.digest)).toEqual([]);
    expect(await access(SIGNATURE, admin)).toContain("404");
    await remove("2.0.0");
    expect(await versions()).toEqual(["3.0.0"]);
    expect((await readPackagesMeta(env)).oci[NAME]?.names).toEqual(["3.0.0"]);
    await cleanup(env, LATER);
    const left = await leftovers(env.R2_BUCKET, []);
    expect(left.filter((problem) => !problem.startsWith("left over: _meta/"))).toEqual([]);
    expect(await damage(env.R2_BUCKET)).toEqual([]);
  });

  it("is finished by the cron when the request dies after the delete", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await refer(SIGNATURE);
    let deleted = false;
    const { bucket } = recording(env.R2_BUCKET, (what) => {
      if (deleted && what.startsWith("get oci/pkg/")) throw new Error("R2 is down");
      if (what.startsWith("put oci/state/")) deleted = true;
    });
    const answer = await send("DELETE", `${BASE}/1.0.0`, admin, undefined, { R2_BUCKET: bucket });
    expect(answer.status).toBe(200);
    expect(await versions()).toContain(untaggedName(SIGNATURE));
    // Nobody gets it any more.
    expect(await digests(V1.root.digest, admin)).toEqual([]);
    expect(
      (await call("GET", `${REPO}/manifests/${SIGNATURE.root.digest}`, { token: admin })).status,
    ).toBe(404);
    await cleanup(env, NOW);
    expect(await versions()).toEqual(["2.0.0", "3.0.0"]);
    expect((await readPackagesMeta(env)).oci[NAME]?.names).toEqual(["2.0.0", "3.0.0"]);
  });

  it("can be a delete of its own, or of the package", async () => {
    await refer(SIGNATURE);
    await refer(SBOM);
    expect((await remove(untaggedName(SIGNATURE))).status).toBe(200);
    expect(await digests(V1.root.digest)).toEqual([]);
    expect((await refer(SIGNATURE)).status).toBe(201);
    expect((await send("DELETE", BASE, admin)).status).toBe(200);
    expect(await keysOf(env.R2_BUCKET, "oci/index/")).toEqual([]);
    expect(await versions()).toEqual([]);
  });
});

it("a reindex restores tags, referrers and their metadata", async () => {
  await refer(SIGNATURE);
  await refer(SBOM);
  await publishImage(publisher, await singleArch([11]), "3.1.0", ["stable"]);
  const answers = async () => ({
    root: await list(V1.root.digest),
    platform: await list(PLATFORM.digest),
    tags: await (await call("GET", `${REPO}/tags/list`, { token: reader })).json(),
    access: [await access(SIGNATURE, reader), await access(SBOM, reader)],
  });
  const before = await answers();
  expect(before.root).toHaveLength(1);
  const entries = await keysOf(env.R2_BUCKET, "oci/index/");
  await env.R2_BUCKET.delete(entries);
  expect(await list(V1.root.digest)).toEqual([]);
  expect((await send("POST", `${BASE}/reindex`, admin)).status).toBe(200);
  expect(await keysOf(env.R2_BUCKET, "oci/index/")).toEqual(entries);
  expect(await answers()).toEqual(before);
});

describe("artifacts without a subject", () => {
  it.each([
    ["a Helm chart", helmChart, "0.1.0"],
    ["an ORAS artifact", orasFile, "data-1"],
  ])("%s is published and pulled like an image", async (_, make, version) => {
    const of = await make();
    expect((await publishImage(publisher, of, version)).status).toBe(201);
    const response = await call("GET", `${REPO}/manifests/${version}`, { token: reader });
    expect(response.headers.get("content-type")).toBe(OCI_MANIFEST);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(of.root.bytes);
    expect(await access(of, reader)).toBe("200");
    const layer = of.blobs.find(({ role }) => role === "layer") ?? (await layerBlob(0));
    const pulled = await call("GET", `${REPO}/blobs/${layer.digest}`, { token: reader });
    expect(pulled.status).toBe(302);
    expect((await stateOf(env.R2_BUCKET)).versions[version]?.kind).toBe("image");
  });
});
