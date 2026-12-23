import { createExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getAdapter } from "../../src/adapters/index";
import { clearBucketCache } from "../../src/core/bucket";
import { ValidationError } from "../../src/core/errors";
import type { Grant } from "../../src/core/grants";
import { setYanked } from "../../src/core/repository/modify";
import type { Env } from "../../src/env";
import worker from "../../src/index";
import { nativeError } from "../../src/native";
import {
  artifact,
  buildx,
  descriptor,
  dockerList,
  emptyJson,
  helmChart,
  image,
  manifestBlob,
  OCI_MANIFEST,
  type OciBlob,
  type OciImage,
  singleArch,
} from "../fixtures/oci/images";
import { context, NOW, patchState, recording, STATE_KEY } from "../support/repository";
import {
  type CallOptions,
  credential,
  expectHeadParity,
  expectReadRedirect,
  ORIGIN,
} from "./helpers";
import { keyOf, publishImage } from "./ociPublish";

const BASIC = 'Basic realm="serverless-registry"';
const REPO = "/v2/acme/api";
const SITE = "https://images.example.com";

const oci = (pkg: string, versions = "*"): Grant => ({ eco: "oci", package: pkg, versions });

const V141 = await singleArch([1, 2]);
const V142 = await buildx();
const ALPINE = await singleArch([3]);
const V200 = await dockerList();
const PREFIXED = await singleArch([5]);
const HELM = await helmChart();
const UNTAGGED = await artifact();
const YANKED = await singleArch([1, 6]);
const UNTAGGED_NAME = `untagged-sha256-${UNTAGGED.root.hex}`;

const IMAGES: Record<string, OciImage> = {
  "1.4.1": V141,
  "1.4.2": V142,
  "1.4.2-alpine": ALPINE,
  "2.0.0": V200,
  "v1.4.0": PREFIXED,
  main: HELM,
  [UNTAGGED_NAME]: UNTAGGED,
  "3.0.0": YANKED,
};
const TAGS: Record<string, string[]> = {
  "1.4.2": ["stable"],
  "2.0.0": ["prod"],
  [UNTAGGED_NAME]: ["edge"],
  "3.0.0": ["next"],
};

let publisher: string;
let admin: string;
let reader: string;

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  publisher = await credential("publisher", "publish", [oci("*"), oci("acme/**"), oci("other/**")]);
  admin = await credential("root", "admin");
  reader = await credential("reader", "read", [oci("acme/**")]);
  for (const [version, image] of Object.entries(IMAGES)) {
    const { status } = await publishImage(publisher, image, version, TAGS[version]);
    expect(status, version).toBe(201);
  }
  await setYanked(context(env.R2_BUCKET), { version: "3.0.0", yanked: true, allows: () => true });
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
});

afterAll(() => {
  vi.useRealTimers();
});

interface OciErrors {
  errors: { code: string; message: string }[];
}

/** Status, and the code of an error. */
async function outcome(response: Response): Promise<string> {
  if (response.status < 400) {
    await response.body?.cancel();
    return String(response.status);
  }
  expect(response.headers.get("content-type")).toBe("application/json");
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  const { errors } = await response.json<OciErrors>();
  expect(errors).toHaveLength(1);
  expect(typeof errors[0]?.message).toBe("string");
  return `${response.status} ${errors[0]?.code}`;
}

/**
 * Like `call` of the helpers, without the pool's loopback, whose every request takes longer than
 * the one before: this file makes many hundreds.
 */
async function call(method: string, path: string, options: CallOptions = {}): Promise<Response> {
  const headers = new Headers(options.headers);
  if (options.token !== undefined) headers.set("authorization", `Bearer ${options.token}`);
  const body = options.body === undefined ? null : JSON.stringify(options.body);
  if (body !== null) headers.set("content-type", "application/json");
  return worker.fetch(
    new Request(`${ORIGIN}${path}`, { method, headers, body }) as Parameters<
      typeof worker.fetch
    >[0],
    env as unknown as Env,
    createExecutionContext(),
  );
}

const headParity = (path: string, options: CallOptions) => expectHeadParity(path, options, call);

const get = (path: string, token?: string) =>
  call("GET", path, token === undefined ? {} : { token });

async function tagsOf(token: string, name = "acme/api"): Promise<string[]> {
  const response = await get(`/v2/${name}/tags/list`, token);
  expect(response.status).toBe(200);
  const body = await response.json<{ name: string; tags: string[] }>();
  expect(Object.keys(body)).toEqual(["name", "tags"]);
  expect(body.name).toBe(name);
  return body.tags;
}

/** The digest a reference resolves to, or the error. */
async function digestOf(token: string, reference: string): Promise<string> {
  const response = await call("HEAD", `${REPO}/manifests/${reference}`, { token });
  return response.headers.get("docker-content-digest") ?? String(response.status);
}

async function expectManifest(token: string, reference: string, blob: OciBlob): Promise<void> {
  const path = `${REPO}/manifests/${reference}`;
  const response = await get(path, token);
  expect(response.status, reference).toBe(200);
  expect(response.headers.get("content-type")).toBe(blob.mediaType);
  expect(response.headers.get("content-length")).toBe(String(blob.bytes.byteLength));
  expect(response.headers.get("docker-content-digest")).toBe(blob.digest);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(blob.bytes);
  await headParity(path, { token });
}

describe("GET /v2/", () => {
  it("answers {} to a valid credential of any role", async () => {
    const yank = await credential("yanker", "yank", [oci("acme/api")]);
    for (const token of [reader, publisher, admin, yank]) {
      for (const path of ["/v2/", "/v2"]) {
        const response = await get(path, token);
        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe("private, no-store");
        expect(await response.text()).toBe("{}");
      }
      await headParity("/v2/", { token });
    }
    // What `docker login` sends.
    const basic = { authorization: `Basic ${btoa(reader)}` };
    expect((await call("GET", "/v2/", { headers: basic })).status).toBe(200);
  });
});

describe("challenges", () => {
  const digest = V142.root.digest;
  const paths = [
    "/v2/",
    "/v2/_catalog",
    `${REPO}/tags/list`,
    `${REPO}/manifests/1.4.2`,
    `${REPO}/manifests/${digest}`,
    `${REPO}/blobs/${digest}`,
    `${REPO}/referrers/${digest}`,
    "/v2/no/such/tags/list",
  ];
  const credentials: Record<string, Record<string, string>> = {
    none: {},
    "a wrong secret": { authorization: `Basic ${btoa("reader:nope")}` },
    "an unknown project": { authorization: "Bearer nobody:k7Qx2mN9pLw4vR8sT1bYc3dF6hJ0aZ5e" },
    garbage: { authorization: "Digest x" },
  };

  it("ask for Basic alone on every 401", async () => {
    for (const [what, headers] of Object.entries(credentials)) {
      for (const path of paths) {
        for (const method of ["GET", "HEAD", "POST"]) {
          const response = await call(method, path, { headers });
          expect(response.status, `${what}: ${method} ${path}`).toBe(401);
          expect(response.headers.get("www-authenticate")).toBe(BASIC);
          if (method !== "HEAD") expect(await outcome(response)).toBe("401 UNAUTHORIZED");
        }
      }
    }
  });

  it("do so before the request reaches the adapter, too", async () => {
    const adapter = getAdapter(env, "oci");
    const request = new Request(`${ORIGIN}/v2/`);
    const response = await nativeError(request, adapter, new ValidationError("unauthorized"));
    expect(response.headers.get("www-authenticate")).toBe(BASIC);
    expect(await outcome(response)).toBe("401 UNAUTHORIZED");
  });

  it("are not sent with other errors, nor changed for other protocols", async () => {
    const denied = await get(`${REPO}/tags/list`, publisher);
    expect(denied.headers.has("www-authenticate")).toBe(false);
    expect(await outcome(denied)).toBe("403 DENIED");
    const npm = await call("GET", "/npm/-/ping");
    expect(npm.headers.get("www-authenticate")).toBe('Bearer realm="serverless-registry"');
    const nuget = await call("GET", "/nuget/index.json");
    expect(nuget.headers.get("www-authenticate")).toBe(
      `${BASIC}, Bearer realm="serverless-registry"`,
    );
  });
});

describe("manifests", () => {
  it("are served as stored by version, tag and digest", async () => {
    for (const [version, image] of Object.entries(IMAGES)) {
      if (version !== "3.0.0") await expectManifest(reader, version, image.root);
      await expectManifest(reader, image.root.digest, image.root);
    }
    for (const [tag, image] of Object.entries({
      latest: V200,
      "1": V142,
      "1.4": V142,
      v1: PREFIXED,
      stable: V142,
      edge: UNTAGGED,
    })) {
      await expectManifest(reader, tag, image.root);
    }
  });

  it("ignore the Accept header", async () => {
    for (const accept of ["application/json", V200.root.mediaType, "text/plain"]) {
      const headers = { accept, authorization: `Bearer ${reader}` };
      const response = await call("GET", `${REPO}/manifests/1.4.2`, { headers });
      expect(response.headers.get("content-type")).toBe(V142.root.mediaType);
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(V142.root.bytes);
    }
  });

  it("are unknown under any other reference", async () => {
    const layer = V141.blobs.find((b) => b.role === "layer") as OciBlob;
    for (const reference of [
      "9.9.9",
      "3",
      "nightly",
      "constructor",
      "__proto__",
      layer.digest,
      `sha256:${"0".repeat(64)}`,
      `sha512:${"0".repeat(128)}`,
      V142.root.digest.toUpperCase(),
    ]) {
      const response = await get(`${REPO}/manifests/${reference}`, reader);
      expect(await outcome(response), reference).toBe("404 MANIFEST_UNKNOWN");
      await headParity(`${REPO}/manifests/${reference}`, { token: reader });
    }
    const other = await get("/v2/acme/other/manifests/latest", reader);
    expect(await outcome(other)).toBe("404 MANIFEST_UNKNOWN");
  });

  it("are unknown when their object is lost", async () => {
    const { init } = await publishImage(publisher, V141, "1.0.0", [], "acme/damaged");
    const root = init.uploads.find(({ name }) => name === `sha256-${V141.root.hex}`);
    await env.R2_BUCKET.delete(keyOf(root?.putUrl ?? ""));
    const path = "/v2/acme/damaged/manifests/1.0.0";
    expect(await outcome(await get(path, reader))).toBe("404 MANIFEST_UNKNOWN");
    await headParity(path, { token: reader });
  });
});

describe("blobs", () => {
  it("redirect a GET to storage and answer a HEAD directly", async () => {
    for (const blob of V142.blobs) {
      const path = `${REPO}/blobs/${blob.digest}`;
      const response = await get(path, reader);
      await expectReadRedirect(response, "GET");
      expect(response.headers.get("docker-content-digest")).toBe(blob.digest);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(await response.text()).toBe("");
      const stored = await env.R2_BUCKET.get(keyOf(response.headers.get("location") ?? ""));
      expect(new Uint8Array((await stored?.arrayBuffer()) ?? [])).toEqual(blob.bytes);

      const head = await call("HEAD", path, { token: reader });
      expect(head.status).toBe(200);
      expect(head.headers.get("content-length")).toBe(String(blob.bytes.byteLength));
      expect(head.headers.get("docker-content-digest")).toBe(blob.digest);
      expect(head.headers.get("cache-control")).toBe("private, no-store");
      expect(head.headers.has("location")).toBe(false);
    }
  });

  it("are unknown under any other digest", async () => {
    for (const digest of [`sha256:${"0".repeat(64)}`, "sha512:00", "latest", "1.4.2"]) {
      const path = `${REPO}/blobs/${digest}`;
      expect(await outcome(await get(path, reader)), digest).toBe("404 BLOB_UNKNOWN");
      await headParity(path, { token: reader });
    }
  });

  it("belong to their repository alone", async () => {
    const path = `/v2/acme/elsewhere/blobs/${V141.root.digest}`;
    await publishImage(publisher, ALPINE, "1.0.0", [], "acme/elsewhere");
    expect(await outcome(await get(path, reader))).toBe("404 BLOB_UNKNOWN");
  });
});

describe("a pull of a multi-platform image", () => {
  it("finds every object from the tag on", async () => {
    interface Descriptor {
      digest: string;
      size: number;
    }
    interface Fetched {
      manifests?: Descriptor[];
      config?: Descriptor;
      layers?: Descriptor[];
    }
    const fetched = new Set<string>();
    const manifest = async (reference: string) => {
      const response = await get(`${REPO}/manifests/${reference}`, reader);
      fetched.add(response.headers.get("docker-content-digest") ?? "");
      return response.json<Fetched>();
    };
    for (const child of (await manifest("stable")).manifests ?? []) {
      const { config, layers = [] } = await manifest(child.digest);
      for (const { digest, size } of config === undefined ? layers : [config, ...layers]) {
        const head = await call("HEAD", `${REPO}/blobs/${digest}`, { token: reader });
        expect(head.headers.get("content-length")).toBe(String(size));
        await expectReadRedirect(await get(`${REPO}/blobs/${digest}`, reader), "GET");
        fetched.add(digest);
      }
    }
    expect([...fetched].sort()).toEqual(V142.blobs.map(({ digest }) => digest).sort());
  });
});

describe("grants", () => {
  const [child, config, layer] = (["manifest", "config", "layer"] as const).map((role) =>
    V142.blobs.find((b) => b.role === role && b !== V142.root),
  ) as [OciBlob, OciBlob, OciBlob];
  /** Every way to something of 1.4.2, which shares nothing with another version. */
  const paths: Record<string, string> = {
    version: "manifests/1.4.2",
    "automatic tag": "manifests/1.4",
    "manual tag": "manifests/stable",
    "root digest": `manifests/${V142.root.digest}`,
    "platform manifest": `manifests/${child.digest}`,
    "root as a blob": `blobs/${V142.root.digest}`,
    config: `blobs/${config.digest}`,
    layer: `blobs/${layer.digest}`,
  };

  it.each<[string, Grant[], boolean]>([
    ["everything", [oci("*"), oci("acme/**")], true],
    ["a range", [oci("acme/api", "1.*")], true],
    ["the version", [oci("acme/*", "=1.4.2")], true],
    ["the version, transitively", [{ ...oci("acme/api", "=1.4.2"), transitive: true }], true],
    ["other versions", [oci("acme/api", "2.*")], false],
    ["an opaque version", [oci("acme/api", "=main")], false],
    ["other repositories", [oci("acme/other"), oci("acme/api/**")], false],
    ["another ecosystem", [{ eco: "npm", package: "*", versions: "*" }], false],
    ["nothing", [], false],
  ])("for %s decide alike about every way in", async (what, grants, allowed) => {
    const token = await credential("matrix", "read", grants);
    for (const [way, path] of Object.entries(paths)) {
      const isBlob = path.startsWith("blobs/");
      const missing = isBlob ? "404 BLOB_UNKNOWN" : "404 MANIFEST_UNKNOWN";
      const response = await get(`${REPO}/${path}`, token);
      expect(await outcome(response), `${what}: ${way}`).toBe(
        allowed ? (isBlob ? "302" : "200") : missing,
      );
      const head = await call("HEAD", `${REPO}/${path}`, { token });
      expect(head.status, `${what}: HEAD ${way}`).toBe(allowed ? 200 : 404);
    }
  });

  it("do not count for a credential without the read role; admin needs none", async () => {
    for (const [way, path] of Object.entries(paths)) {
      expect(await outcome(await get(`${REPO}/${path}`, publisher)), way).toBe("403 DENIED");
      expect((await call("HEAD", `${REPO}/${path}`, { token: admin })).status, way).toBe(200);
    }
    for (const path of ["/v2/_catalog", `${REPO}/tags/list`, `${REPO}/referrers/sha256:0`]) {
      expect(await outcome(await get(path, publisher)), path).toBe("403 DENIED");
    }
  });

  it("open a shared blob through any version that has it", async () => {
    const shared = V141.blobs.find((b) => YANKED.blobs.includes(b) || b.role === "layer");
    const path = `${REPO}/blobs/${shared?.digest}`;
    for (const versions of ["=1.4.1", "=3.0.0"]) {
      const token = await credential("shared", "read", [oci("acme/api", versions)]);
      expect((await get(path, token)).status, versions).toBe(302);
    }
    const token = await credential("shared", "read", [oci("acme/api", "=2.0.0")]);
    expect((await get(path, token)).status).toBe(404);
  });

  it("find a manifest that another version has as a layer", async () => {
    const empty = await emptyJson();
    const inner: OciBlob = { ...V141.root, role: "layer", mediaType: "application/x-inner" };
    const root = await manifestBlob(OCI_MANIFEST, {
      schemaVersion: 2,
      config: descriptor(empty),
      layers: [descriptor(inner)],
    });
    const layered = image(root, [empty, inner]);
    // The first index entry of the digest is the one that calls it a layer.
    expect((await publishImage(publisher, layered, "1.0.0", [], "acme/nested")).status).toBe(201);
    const path = `/v2/acme/nested/manifests/${V141.root.digest}`;
    expect(await outcome(await get(path, reader))).toBe("404 MANIFEST_UNKNOWN");
    expect((await publishImage(publisher, V141, "2.0.0", [], "acme/nested")).status).toBe(201);
    const response = await get(path, reader);
    expect(response.headers.get("content-type")).toBe(V141.root.mediaType);
    await response.body?.cancel();
  });

  it("include the public ones when the credential does", async () => {
    const put = (grants: Grant[]) =>
      call("PUT", "/api/v2/public-access", { token: admin, body: { grants } });
    const created = await call("POST", "/api/v2/credentials", {
      token: admin,
      body: {
        project: "with-public",
        roles: ["read"],
        read_grants: [],
        include_public: true,
        secret: { type: "key" },
      },
    });
    const { token } = await created.json<{ token: string }>();
    expect(await outcome(await get(`${REPO}/manifests/latest`, token))).toBe(
      "404 MANIFEST_UNKNOWN",
    );
    expect((await put([oci("acme/api", "1.*")])).status).toBe(200);
    expect(await digestOf(token, "latest")).toBe(V142.root.digest);
    expect((await put([])).status).toBe(200);
  });
});

describe("tags", () => {
  it("list what the credential can pull by, in byte order", async () => {
    const all = [
      "1",
      "1.4",
      "1.4.1",
      "1.4.2",
      "1.4.2-alpine",
      "2",
      "2.0",
      "2.0.0",
      "edge",
      "latest",
      "main",
      "prod",
      "stable",
      "v1",
      "v1.4",
      "v1.4.0",
    ];
    expect(await tagsOf(reader)).toEqual(all);
    expect(await tagsOf(admin)).toEqual(all);
    for (const tag of all) expect(await digestOf(reader, tag), tag).toMatch(/^sha256:/);
    await headParity(`${REPO}/tags/list`, { token: reader });
  });

  it("are computed for each credential from what it may read", async () => {
    const expected: Record<string, { latest: string; tags: string[] }> = {
      "1.*": {
        latest: V142.root.digest,
        tags: ["1", "1.4", "1.4.1", "1.4.2", "latest", "stable", "v1", "v1.4", "v1.4.0"],
      },
      "=1.4.1": { latest: V141.root.digest, tags: ["1", "1.4", "1.4.1", "latest"] },
      "=v1.4.0": { latest: PREFIXED.root.digest, tags: ["latest", "v1", "v1.4", "v1.4.0"] },
      // Neither a variant, nor an opaque version, nor an untagged one is ever `latest`.
      "=1.4.2-alpine": { latest: "404", tags: ["1.4.2-alpine"] },
      "=main": { latest: "404", tags: ["main"] },
      [`=${UNTAGGED_NAME}`]: { latest: "404", tags: ["edge"] },
      // All it may read is yanked.
      "=3.0.0": { latest: "404", tags: [] },
    };
    for (const [versions, { latest, tags }] of Object.entries(expected)) {
      const token = await credential("narrow", "read", [oci("acme/api", versions)]);
      expect(await digestOf(token, "latest"), versions).toBe(latest);
      expect(await tagsOf(token), versions).toEqual(tags);
      // A manual tag is resolved first and then filtered: no other version stands in.
      expect(await digestOf(token, "prod"), versions).toBe("404");
    }
  });

  it("are paged with n, last and Link", async () => {
    const seen: string[] = [];
    let path: string | undefined = `${REPO}/tags/list?n=5`;
    let pages = 0;
    while (path !== undefined) {
      const response = await get(path, reader);
      const { tags } = await response.json<{ tags: string[] }>();
      seen.push(...tags);
      pages += 1;
      await headParity(path, { token: reader });
      path = /^<([^>]+)>; rel="next"$/.exec(response.headers.get("link") ?? "")?.[1];
    }
    expect(pages).toBe(4);
    expect(seen).toEqual(await tagsOf(reader));
    const none = await get(`${REPO}/tags/list?n=0`, reader);
    expect(none.headers.has("link")).toBe(false);
    expect(await none.json()).toEqual({ name: "acme/api", tags: [] });
    const invalid = await get(`${REPO}/tags/list?n=x`, reader);
    expect(await outcome(invalid)).toBe("400 PAGINATION_NUMBER_INVALID");
  });

  it("are those of no repository when the credential may read none of its versions", async () => {
    const token = await credential("narrow", "read", [oci("acme/api", "7.*"), oci("acme/none")]);
    for (const name of ["acme/api", "acme/none", "acme/unknown", "unknown"]) {
      const response = await get(`/v2/${name}/tags/list`, token);
      expect(await outcome(response), name).toBe("404 NAME_UNKNOWN");
    }
    expect(await outcome(await get("/v2/acme/none/tags/list", admin))).toBe("404 NAME_UNKNOWN");
  });
});

describe("a yanked version", () => {
  const setTo = (version: string, yanked: boolean) =>
    setYanked(context(env.R2_BUCKET), { version, yanked, allows: () => true });

  it("is hidden by name and tag and readable by digest, until it is unyanked", async () => {
    expect(await digestOf(reader, "3.0.0")).toBe("404");
    expect(await digestOf(reader, "next")).toBe("404");
    expect(await digestOf(admin, "3.0.0")).toBe("404");
    expect(await digestOf(reader, YANKED.root.digest)).toBe(YANKED.root.digest);
    const layer = YANKED.blobs.at(-1) as OciBlob;
    expect((await get(`${REPO}/blobs/${layer.digest}`, reader)).status).toBe(302);

    await setTo("3.0.0", false);
    for (const tag of ["3.0.0", "3", "3.0", "latest", "next"]) {
      expect(await digestOf(reader, tag), tag).toBe(YANKED.root.digest);
    }
    await setTo("3.0.0", true);
    expect(await digestOf(reader, "latest")).toBe(V200.root.digest);
    // A rollback: `latest` falls back to the next lower version, a manual tag does not.
    await setTo("2.0.0", true);
    expect(await digestOf(reader, "latest")).toBe(V142.root.digest);
    expect(await digestOf(reader, "prod")).toBe("404");
    await setTo("2.0.0", false);
    expect(await digestOf(reader, "prod")).toBe(V200.root.digest);
  });
});

describe("referrers", () => {
  const empty = {
    schemaVersion: 2,
    mediaType: "application/vnd.oci.image.index.v1+json",
    manifests: [],
  };

  it("are an empty index for any digest, readable or not", async () => {
    const narrow = await credential("narrow", "read", [oci("acme/api", "2.*")]);
    for (const digest of [V142.root.digest, `sha256:${"0".repeat(64)}`, "sha512:00"]) {
      for (const [token, name] of [
        [reader, "acme/api"],
        [narrow, "acme/api"],
        [narrow, "acme/unknown"],
      ] as const) {
        const path = `/v2/${name}/referrers/${digest}`;
        const response = await get(path, token);
        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toBe(empty.mediaType);
        expect(response.headers.has("oci-filters-applied")).toBe(false);
        expect(await response.json()).toEqual(empty);
        await headParity(path, { token });
      }
    }
    const filtered = await get(
      `${REPO}/referrers/${V142.root.digest}?artifactType=application%2Fspdx`,
      reader,
    );
    expect(filtered.headers.get("oci-filters-applied")).toBe("artifactType");
    expect(await filtered.json()).toEqual(empty);
  });
});

describe("names", () => {
  it.each([
    "one",
    "acme/manifests",
    "acme/tags",
    "acme/tags/list",
    "acme/blobs/manifests",
    "acme/a/b/c/d",
    "acme/a.b/c-d/e_f",
  ])("may have any number of segments, whatever they are called: %s", async (name) => {
    const token = await credential("names", "read", [oci("one"), oci("acme/**")]);
    const { status } = await publishImage(publisher, V141, "1.0.0", ["stable"], name);
    expect(status).toBe(201);
    expect(await tagsOf(token, name)).toEqual(["1", "1.0", "1.0.0", "latest", "stable"]);
    const manifest = await get(`/v2/${name}/manifests/stable`, token);
    expect(manifest.headers.get("docker-content-digest")).toBe(V141.root.digest);
    await manifest.body?.cancel();
    for (const { digest } of V141.blobs) {
      expect((await get(`/v2/${name}/blobs/${digest}`, token)).status).toBe(302);
    }
    const referrers = await get(`/v2/${name}/referrers/${V141.root.digest}`, token);
    expect(referrers.status).toBe(200);
  });
});

describe("GET /v2/_catalog", () => {
  const catalog = async (token: string, query = "") => {
    const response = await get(`/v2/_catalog${query}`, token);
    expect(response.status).toBe(200);
    const body = await response.json<{ repositories: string[] }>();
    expect(Object.keys(body)).toEqual(["repositories"]);
    return { names: body.repositories, link: response.headers.get("link") };
  };

  it("names the repositories with a version the credential may read", async () => {
    await publishImage(publisher, V141, "1.0.0", [], "other/x");
    await publishImage(publisher, V141, "2.0.0", [], "other/y");
    const { names } = await catalog(admin);
    expect(names).toEqual([...names].sort());
    expect(names).toEqual(expect.arrayContaining(["acme/api", "other/x", "other/y"]));
    const token = async (versions: string) =>
      credential("narrow", "read", [oci("other/*", versions), oci("acme/api", "=3.0.0")]);
    expect((await catalog(await token("1.*"))).names).toEqual(["acme/api", "other/x"]);
    expect((await catalog(await token("7.*"))).names).toEqual(["acme/api"]);
    expect((await catalog(await credential("none", "read", []))).names).toEqual([]);

    const both = await token("*");
    expect(await catalog(both, "?n=1")).toEqual({
      names: ["acme/api"],
      link: '</v2/_catalog?n=1&last=acme%2Fapi>; rel="next"',
    });
    expect(await catalog(both, "?n=2&last=acme%2Fapi")).toEqual({
      names: ["other/x", "other/y"],
      link: null,
    });
    await headParity("/v2/_catalog?n=1", { token: both });
  });
});

describe("writes", () => {
  it("are refused with the reason", async () => {
    for (const [method, path] of [
      ["POST", `${REPO}/blobs/uploads/`],
      ["PATCH", `${REPO}/blobs/uploads/x`],
      ["PUT", `${REPO}/manifests/1.0.0`],
      ["DELETE", `${REPO}/manifests/${V141.root.digest}`],
      ["POST", "/v2/"],
    ] as const) {
      for (const token of [reader, publisher, admin]) {
        const response = await call(method, path, { token });
        expect(response.status, `${method} ${path}`).toBe(405);
        expect(response.headers.get("allow")).toBe("GET, HEAD");
        expect(response.headers.get("content-type")).toBe("application/json");
        expect(response.headers.get("cache-control")).toBe("private, no-store");
        expect(await response.json()).toEqual({
          errors: [
            {
              code: "UNSUPPORTED",
              message: "This registry does not accept pushes; publish with `sreg oci publish`.",
            },
          ],
        });
      }
    }
  });
});

describe("a repository that cannot be served", () => {
  const fetchWith = (path: string, bucket: R2Bucket) =>
    worker.fetch(
      new Request(`${ORIGIN}${path}`, {
        headers: { authorization: `Bearer ${reader}` },
      }) as Parameters<typeof worker.fetch>[0],
      { ...env, R2_BUCKET: bucket } as unknown as Env,
      createExecutionContext(),
    );

  it("answers 503 when its state document is lost, to those who may see its name", async () => {
    const state = await env.R2_BUCKET.get(STATE_KEY);
    const body = (await state?.text()) ?? "";
    await env.R2_BUCKET.delete(STATE_KEY);
    try {
      for (const path of ["tags/list", "manifests/latest", `blobs/${V141.root.digest}`]) {
        const response = await get(`${REPO}/${path}`, reader);
        expect(await outcome(response), path).toBe("503 UNAVAILABLE");
        await headParity(`${REPO}/${path}`, { token: reader });
      }
      const other = await credential("narrow", "read", [oci("other/*")]);
      expect(await outcome(await get(`${REPO}/tags/list`, other))).toBe("404 NAME_UNKNOWN");
      expect((await get("/v2/", reader)).status).toBe(200);
    } finally {
      await env.R2_BUCKET.put(STATE_KEY, body);
    }
  });

  it("does not exist while it is being deleted", async () => {
    const before = await (await env.R2_BUCKET.get(STATE_KEY))?.text();
    await patchState(env.R2_BUCKET, () => ({ purge: { id: "p" } }));
    expect(await outcome(await get(`${REPO}/tags/list`, reader))).toBe("404 NAME_UNKNOWN");
    expect(await digestOf(reader, V141.root.digest)).toBe("404");
    await env.R2_BUCKET.put(STATE_KEY, before ?? "");
  });

  it("answers 500 without details when storage fails, and 503 for another bucket", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { bucket } = recording(env.R2_BUCKET, (operation) => {
      if (operation.includes("oci/")) throw new Error("secret detail");
    });
    const response = await fetchWith(`${REPO}/manifests/latest`, bucket);
    expect(await response.clone().text()).not.toContain("secret detail");
    expect(await outcome(response)).toBe("500 UNKNOWN");
    error.mockRestore();

    const marker = "_meta/installation.json";
    const own = (await (await env.R2_BUCKET.get(marker))?.text()) ?? "";
    await env.R2_BUCKET.put(marker, JSON.stringify({ id: "another" }));
    clearBucketCache();
    const mismatch = await get("/v2/", reader);
    expect(await outcome(mismatch)).toBe("503 UNAVAILABLE");
    await env.R2_BUCKET.put(marker, own);
    clearBucketCache();
  });
});

describe("public access", () => {
  const site = (path: string, init: RequestInit = {}) =>
    exports.default.fetch(new Request(`${SITE}${path}`, { redirect: "manual", ...init }));

  beforeAll(async () => {
    const created = await call("POST", "/api/v2/public-repositories", {
      token: admin,
      body: {
        id: "images",
        hosts: [new URL(SITE).host],
        grants: [oci("acme/api", "1.*")],
      },
    });
    expect(created.status).toBe(201);
    const off = await call("POST", "/api/v2/public-repositories", {
      token: admin,
      body: { id: "off", hosts: ["off.example.com"] },
    });
    expect(off.status).toBe(201);
  });

  it("serves /v2/ at the root of the repository's host, without credentials", async () => {
    for (const headers of [{}, { authorization: "Basic bm86cGU=" }] as Record<string, string>[]) {
      const base = await site("/v2/", { headers });
      expect(base.status).toBe(200);
      expect(await base.text()).toBe("{}");
      const latest = await site(`${REPO}/manifests/latest`, { headers });
      // Computed among the public versions.
      expect(latest.headers.get("docker-content-digest")).toBe(V142.root.digest);
      expect(new Uint8Array(await latest.arrayBuffer())).toEqual(V142.root.bytes);
    }
    const blob = await site(`${REPO}/blobs/${V142.blobs.at(-1)?.digest}`);
    await expectReadRedirect(blob, "GET");
    const list = await site(`${REPO}/tags/list?n=1`);
    expect(await list.json()).toEqual({ name: "acme/api", tags: ["1"] });
    expect(list.headers.get("link")).toBe(`<${REPO}/tags/list?n=1&last=1>; rel="next"`);
    expect(await (await site("/v2/_catalog")).json()).toEqual({ repositories: ["acme/api"] });
  });

  it("answers what is not public with 404 and never a challenge", async () => {
    for (const [path, code] of [
      [`${REPO}/manifests/2.0.0`, "MANIFEST_UNKNOWN"],
      [`${REPO}/manifests/prod`, "MANIFEST_UNKNOWN"],
      [`${REPO}/manifests/${V200.root.digest}`, "MANIFEST_UNKNOWN"],
      [`${REPO}/blobs/${V200.root.digest}`, "BLOB_UNKNOWN"],
      ["/v2/other/x/tags/list", "NAME_UNKNOWN"],
    ] as const) {
      const response = await site(path);
      expect(response.headers.has("www-authenticate")).toBe(false);
      expect(await outcome(response), path).toBe(`404 ${code}`);
    }
    const push = await site(`${REPO}/blobs/uploads/`, { method: "POST" });
    expect(await outcome(push)).toBe("405 UNSUPPORTED");
  });

  it("has nothing under /public, on either host, nor for a repository without grants", async () => {
    await call("PUT", "/api/v2/public-access", { token: admin, body: { grants: [oci("acme/*")] } });
    for (const path of ["/public/v2/", `/public${REPO}/tags/list`, "/public/oci/", "/oci/"]) {
      expect((await site(path)).status, path).toBe(404);
      const own = await call("GET", path);
      expect(own.status, path).toBe(404);
      expect(own.headers.has("www-authenticate")).toBe(false);
    }
    // The registry's own host asks for a credential whatever is public.
    expect((await call("GET", "/v2/")).status).toBe(401);
    await call("PUT", "/api/v2/public-access", { token: admin, body: { grants: [] } });
    const off = await exports.default.fetch(new Request("https://off.example.com/v2/"));
    expect(await outcome(off)).toBe("404 NAME_UNKNOWN");
  });
});
