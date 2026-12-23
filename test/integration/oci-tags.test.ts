/** Manual tags, yank and unyank of a repository over the API and as `/v2/` shows them. */

import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCredential } from "../../src/core/admin";
import {
  createSession,
  getCredential,
  issueLoginToken,
  type Kind,
  putCredential,
} from "../../src/core/auth";
import type { Grant } from "../../src/core/grants";
import { setTag } from "../../src/core/repository/modify";
import { repairPackages } from "../../src/core/settle";
import { readPackagesMeta } from "../../src/core/storage";
import { buildx, type OciBlob, type OciImage, singleArch } from "../fixtures/oci/images";
import { rateError } from "../support/memoryBucket";
import {
  context,
  damage,
  HOUR,
  keysOf,
  NAME,
  NOW,
  patchState,
  recording,
  STATE_KEY,
  stateOf,
} from "../support/repository";
import { call, credential } from "./helpers";
import { type Answer, commit, init, post, publishImage, send, upload } from "./ociPublish";

const BASE = "packages/oci/acme%2Fapi";
const grants = (versions = "*", name = "acme/*"): Grant[] => [
  { eco: "oci", package: name, versions },
];

const V1 = await singleArch([1, 2]);
const V2 = await buildx();
const V3 = await singleArch([1, 3]);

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
  await publishImage(publisher, V1, "1.0.0", ["stable"]);
  await publishImage(publisher, V2, "1.1.0");
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const put = (
  tag: string,
  version: string,
  image: OciImage,
  token = publisher,
  bucket: R2Bucket = env.R2_BUCKET,
) =>
  send(
    "PUT",
    `${BASE}/tags/${tag}`,
    token,
    { version, digest: image.root.digest },
    {
      R2_BUCKET: bucket,
    },
  );
const untag = (tag: string, token = publisher, bucket: R2Bucket = env.R2_BUCKET) =>
  send("DELETE", `${BASE}/tags/${tag}`, token, undefined, { R2_BUCKET: bucket });
const yank = (version: string, token = admin) => post(`${BASE}/${version}/yank`, token, undefined);
const unyank = (version: string, token = admin) =>
  post(`${BASE}/${version}/unyank`, token, undefined);

const outcome = ({ status, body }: Answer) => `${status} ${String(body.error ?? "")}`.trim();

/** The digest a reference resolves to on `/v2/`, or the status. */
async function pull(reference: string, token = reader): Promise<string> {
  const response = await call("HEAD", `/v2/acme/api/manifests/${reference}`, { token });
  return response.headers.get("docker-content-digest") ?? String(response.status);
}

async function tagsList(token = reader): Promise<string[]> {
  const response = await call("GET", "/v2/acme/api/tags/list", { token });
  return (await response.json<{ tags: string[] }>()).tags;
}

const manualTags = async () =>
  Object.fromEntries(
    Object.entries((await stateOf(env.R2_BUCKET)).tags).map(([tag, t]) => [tag, t.version]),
  );

/** A bucket that runs `meanwhile` once, just before the first call `at`. */
function interrupted(at: string, meanwhile: () => Promise<unknown>): R2Bucket {
  let pending = true;
  return recording(env.R2_BUCKET, async (what) => {
    if (!pending || what !== at) return;
    pending = false;
    await meanwhile();
  }).bucket;
}

let logins = 0;

/** Tokens of a browser login, approved for the given versions. */
async function loginTokens(): Promise<
  ((...versions: string[]) => Promise<string>) & {
    for: (name: string, ...versions: string[]) => Promise<string>;
  }
> {
  const project = `browser-${++logins}`;
  const secret = { type: "login", password: "correct-horse-battery" };
  const { credential: created } = await createCredential(
    env,
    { project, kind: "publish", grants: grants(), secret },
    NOW,
  );
  const id = created.auth[0]?.id ?? "";
  const approve = (name: string, ...versions: string[]) =>
    issueLoginToken(
      env,
      project,
      id,
      NOW.getTime() + HOUR,
      versions.map((version) => ({ eco: "oci" as const, package: name, version })),
    );
  return Object.assign((...versions: string[]) => approve(NAME, ...versions), { for: approve });
}

describe("PUT tags/<tag>", () => {
  it("creates a tag and moves it, and /v2/ follows", async () => {
    expect(await put("prod", "1.1.0", V2)).toMatchObject({
      status: 200,
      body: {
        eco: "oci",
        name: NAME,
        tag: "prod",
        version: "1.1.0",
        digest: V2.root.digest,
      },
    });
    expect(await pull("prod")).toBe(V2.root.digest);
    expect((await put("prod", "1.0.0", V1)).status).toBe(200);
    expect(await pull("prod")).toBe(V1.root.digest);
    expect(await tagsList()).toContain("prod");
    const before = (await stateOf(env.R2_BUCKET)).revision;
    // A repetition changes nothing.
    expect((await put("prod", "1.0.0", V1)).status).toBe(200);
    expect((await stateOf(env.R2_BUCKET)).revision).toBe(before);
  });

  it("refuses with the documented errors and changes nothing", async () => {
    await publishImage(publisher, V1, "main");
    const narrow = await credential("narrow", "publish", grants("1.1.*"));
    const other = await credential("other", "publish", grants("*", "other/*"));
    const before = await stateOf(env.R2_BUCKET);
    const digest = V2.root.digest;
    const target = { version: "1.1.0", digest };
    const path = (tag: string, name = "acme%2Fapi") => `packages/oci/${name}/tags/${tag}`;
    const cases: [string, string, string, unknown, string][] = [
      ["a reader", path("prod"), reader, target, "403 forbidden"],
      ["an admin", path("prod"), admin, target, "403 forbidden"],
      ["no grant for the repository", path("prod"), other, target, "403 forbidden"],
      ["no grant for the holder", path("stable"), narrow, target, "403 forbidden"],
      [
        "no grant for the target",
        path("prod"),
        narrow,
        { ...target, version: "1.0.0" },
        "403 forbidden",
      ],
      [
        "an unknown one of those",
        path("prod"),
        narrow,
        { ...target, version: "9.0.0" },
        "403 forbidden",
      ],
      ["the automatic tag latest", path("latest"), publisher, target, "400 invalid_request"],
      ["an automatic tag", path("1.4"), publisher, target, "400 invalid_request"],
      ["a prefixed automatic tag", path("v1"), publisher, target, "400 invalid_request"],
      ["a semver-like name", path("1.4.2-rc.1"), publisher, target, "400 invalid_request"],
      [
        "a cosign name",
        path(`sha256-${"a".repeat(64)}.sig`),
        publisher,
        target,
        "400 invalid_request",
      ],
      ["an internal name", path("untagged-sha256-1"), publisher, target, "400 invalid_request"],
      ["a malformed tag", path("a%20b"), publisher, target, "400 invalid_request"],
      [
        "a malformed digest",
        path("prod"),
        publisher,
        { ...target, digest: "abc" },
        "400 invalid_request",
      ],
      ["no digest", path("prod"), publisher, { version: "1.1.0" }, "400 invalid_request"],
      ["no version", path("prod"), publisher, { digest }, "400 invalid_request"],
      [
        "an unknown version",
        path("prod"),
        publisher,
        { ...target, version: "2.0.0" },
        "404 not_found",
      ],
      [
        "a name no version has",
        path("prod"),
        publisher,
        { ...target, version: "a b" },
        "404 not_found",
      ],
      ["an unknown repository", path("prod", "acme%2Fnone"), publisher, target, "404 not_found"],
      ["the name of a version", path("main"), publisher, target, "409 tag_conflict"],
      [
        "another digest",
        path("prod"),
        publisher,
        { ...target, digest: V1.root.digest },
        "409 tag_conflict",
      ],
    ];
    for (const [what, url, token, body, expected] of cases) {
      expect(outcome(await send("PUT", url, token, body)), what).toBe(expected);
    }
    expect(await stateOf(env.R2_BUCKET)).toEqual(before);
  });

  it("does not name the version that a tag points at to who may not publish it", async () => {
    const narrow = await credential("narrow", "publish", grants("1.1.*"));
    const { status, body } = await put("stable", "1.1.0", V2, narrow);
    expect({ status, body }).toEqual({
      status: 403,
      body: { error: "forbidden", message: "This credential may not move the tag stable." },
    });
    const refused = await put("prod", "1.0.0", V1, narrow);
    const unknown = await put("prod", "9.0.0", V1, narrow);
    expect(refused.body.message).toBe("This credential may not change 1.0.0.");
    expect(unknown.body.message).toBe("This credential may not change 9.0.0.");
  });

  it("exists for repositories alone, under their own names", async () => {
    const wide = await credential("wide", "publish", [
      ...grants("*", "acme__*"),
      { eco: "npm", package: "@acme/*", versions: "*" },
    ]);
    const body = { version: "1.1.0", digest: V2.root.digest };
    const npm = await send("PUT", "packages/npm/%40acme%2Fx/tags/prod", wide, body);
    expect(outcome(npm)).toBe("404 not_found");
    // The grant does not cover acme/api, whose keys the name `acme__api` has.
    expect(outcome(await put("prod", "1.1.0", V2, wide))).toBe("403 forbidden");
    for (const method of ["PUT", "DELETE"]) {
      const alias = await send(method, "packages/oci/acme__api/tags/stable", wide, body);
      expect(outcome(alias)).toBe("404 not_found");
    }
    expect(await manualTags()).toEqual({ stable: "1.0.0" });
    const listed = await call("GET", "/api/v1/packages/oci/acme__api", { token: admin });
    expect(listed.status).toBe(404);
  });

  it("takes both versions of a login token's approval", async () => {
    const login = await loginTokens();
    const one = await login("1.1.0");
    expect(outcome(await put("stable", "1.1.0", V2, one))).toBe("403 forbidden");
    expect(outcome(await put("stable", "1.1.0", V2, await login("1.0.0")))).toBe("403 forbidden");
    expect(outcome(await untag("stable", one))).toBe("404 not_found");
    // A tag that points nowhere yet needs the new target alone.
    expect((await put("prod", "1.1.0", V2, one)).status).toBe(200);
    expect((await untag("prod", one)).status).toBe(200);
    expect((await put("stable", "1.1.0", V2, await login("1.0.0", "1.1.0"))).status).toBe(200);
    expect(await manualTags()).toEqual({ stable: "1.1.0" });
  });

  it("checks the holder of the moment it writes", async () => {
    const narrow = await credential("narrow", "publish", grants("1.1.*"));
    const bucket = interrupted(`put ${STATE_KEY}`, () => put("prod", "1.0.0", V1));
    expect(outcome(await put("prod", "1.1.0", V2, narrow, bucket))).toBe("403 forbidden");
    expect(await manualTags()).toEqual({ stable: "1.0.0", prod: "1.0.0" });
  });

  it("answers 429 with Retry-After while the state is written too often", async () => {
    const { bucket } = recording(env.R2_BUCKET, (what) => {
      if (what === `put ${STATE_KEY}`) throw rateError();
    });
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void) => {
      queueMicrotask(run);
      return 0;
    }) as unknown as typeof setTimeout);
    for (const answer of [
      await put("prod", "1.1.0", V2, publisher, bucket),
      await untag("stable", publisher, bucket),
    ]) {
      expect(outcome(answer)).toBe("429 rate_limited");
      expect(answer.headers.get("retry-after")).toBe("10");
    }
    expect(await manualTags()).toEqual({ stable: "1.0.0" });
  });

  it("answers 503 when the state document is lost, and 429 during a delete", async () => {
    const body = (await (await env.R2_BUCKET.get(STATE_KEY))?.text()) ?? "";
    await env.R2_BUCKET.delete(STATE_KEY);
    for (const answer of [
      await put("prod", "1.1.0", V2),
      await untag("stable"),
      await yank("1.0.0"),
      await unyank("1.0.0"),
    ]) {
      expect(outcome(answer)).toBe("503 repository_unavailable");
    }
    expect(await env.R2_BUCKET.head(STATE_KEY)).toBeNull();
    await env.R2_BUCKET.put(STATE_KEY, body);
    await patchState(env.R2_BUCKET, () => ({ purge: { id: "p" } }));
    for (const answer of [await put("prod", "1.1.0", V2), await yank("1.0.0")]) {
      expect(outcome(answer)).toBe("429 rate_limited");
    }
  });
});

describe("DELETE tags/<tag>", () => {
  it("removes the tag for good", async () => {
    expect((await put("stable", "1.1.0", V2)).status).toBe(200);
    expect(await untag("stable")).toMatchObject({
      status: 200,
      body: { eco: "oci", name: NAME, tag: "stable", deleted: true },
    });
    // Not back at the earlier holder, whatever happens to either version.
    for (const change of [() => yank("1.1.0"), () => unyank("1.1.0"), () => yank("1.0.0")]) {
      await change();
      expect(await pull("stable")).toBe("404");
    }
    expect(outcome(await untag("stable"))).toBe("404 not_found");
  });

  it("tells a credential without a grant for the repository nothing about it", async () => {
    const other = await credential("other", "publish", grants("*", "other/*"));
    const browser = await loginTokens();
    // Approved for a version of another repository, by a credential that covers this one.
    const elsewhere = await browser.for("acme/tools", "1.0.0");
    const states: [string, () => Promise<unknown>][] = [
      ["there", () => Promise.resolve()],
      ["being deleted", () => patchState(env.R2_BUCKET, () => ({ purge: { id: "p" } }))],
      ["lost", () => env.R2_BUCKET.delete(STATE_KEY)],
      ["missing", async () => env.R2_BUCKET.delete(await keysOf(env.R2_BUCKET, "oci/"))],
    ];
    for (const [what, arrange] of states) {
      await arrange();
      for (const token of [other, elsewhere]) {
        for (const tag of ["stable", "none"]) {
          const { status, body } = await untag(tag, token);
          expect({ status, body }, what).toEqual({
            status: 403,
            body: { error: "forbidden", message: "This credential may not publish to acme/api." },
          });
        }
      }
    }
  });

  it("answers the same for a tag that is missing and one of a version out of scope", async () => {
    const narrow = await credential("narrow", "publish", grants("1.1.*"));
    const login = await loginTokens();
    for (const token of [narrow, await login("1.1.0")]) {
      for (const tag of ["stable", "none"]) {
        const { status, body } = await untag(tag, token);
        expect({ status, body }).toEqual({
          status: 404,
          body: {
            error: "not_found",
            message: `The repository has no manual tag ${tag} that this credential may remove.`,
          },
        });
      }
    }
    expect(await manualTags()).toEqual({ stable: "1.0.0" });
  });

  it("refuses with the documented errors", async () => {
    expect(outcome(await untag("stable", reader))).toBe("403 forbidden");
    for (const tag of ["latest", "1.0", "1.0.0", "prod", "a%20b", "constructor"]) {
      expect(outcome(await untag(tag)), tag).toBe("404 not_found");
    }
    const none = await send("DELETE", "packages/oci/acme%2Fnone/tags/x", publisher);
    expect(outcome(none)).toBe("404 not_found");
    expect(await manualTags()).toEqual({ stable: "1.0.0" });
  });
});

describe("a publish and a tag of the same name", () => {
  async function started(version: string, tags?: string[], token = publisher): Promise<string> {
    const upstart = await init(token, V3, version, tags);
    await upload(upstart, V3);
    return upstart.uploadId;
  }

  it("the tag first: the version is refused", async () => {
    const uploadId = await started("nightly");
    const bucket = interrupted(`put ${STATE_KEY}`, () => put("nightly", "1.1.0", V2));
    expect(outcome(await commit(publisher, uploadId, { R2_BUCKET: bucket }))).toBe(
      "409 tag_conflict",
    );
    expect(await manualTags()).toEqual({ stable: "1.0.0", nightly: "1.1.0" });
    expect(outcome(await post("publish/init", publisher, {}))).toBe("400 invalid_request");
  });

  it("the version first: the tag is refused", async () => {
    const uploadId = await started("nightly");
    const bucket = interrupted(`put ${STATE_KEY}`, () => commit(publisher, uploadId));
    expect(outcome(await put("nightly", "1.1.0", V2, publisher, bucket))).toBe("409 tag_conflict");
    expect(await pull("nightly")).toBe(V3.root.digest);
    expect(await damage(env.R2_BUCKET)).toEqual([]);
  });

  it("a version whose tag became a version meanwhile is not published", async () => {
    const uploadId = await started("2.0.0", ["nightly"]);
    const other = await started("nightly");
    const bucket = interrupted(`put ${STATE_KEY}`, () => commit(publisher, other));
    expect(outcome(await commit(publisher, uploadId, { R2_BUCKET: bucket }))).toBe(
      "409 tag_conflict",
    );
    expect(await pull("2.0.0")).toBe("404");
  });

  it("the tags of a publish need the version they point at, at init and at commit", async () => {
    const login = await loginTokens();
    const narrow = await credential("narrow", "publish", grants("2.*"));
    for (const [version, token] of [
      ["2.0.0", await login("2.0.0")],
      ["2.1.0", narrow],
    ] as const) {
      await expect(init(token, V3, version, ["stable"])).rejects.toThrow("init answered 403");
      const uploadId = await started(version, ["prod"], token);
      // `prod` pointed nowhere at init; now it does, at a version out of scope.
      const bucket = interrupted(`put ${STATE_KEY}`, () => put("prod", "1.0.0", V1));
      const refused = await commit(token, uploadId, { R2_BUCKET: bucket });
      expect(outcome(refused)).toBe("403 forbidden");
      expect(await pull(version)).toBe("404");
      await untag("prod");
      expect((await commit(token, uploadId)).status).toBe(201);
      expect(await manualTags()).toEqual({ stable: "1.0.0", prod: version });
      await untag("prod");
    }
    const both = await login("1.0.0", "2.2.0");
    const uploadId = await started("2.2.0", ["stable"], both);
    expect((await commit(both, uploadId)).status).toBe(201);
    expect(await manualTags()).toEqual({ stable: "2.2.0" });
  });

  it("concurrent changes of one tag give one result", async () => {
    const bucket = interrupted(`put ${STATE_KEY}`, () => put("prod", "1.0.0", V1));
    expect((await put("prod", "1.1.0", V2, publisher, bucket)).status).toBe(200);
    expect(await manualTags()).toEqual({ stable: "1.0.0", prod: "1.1.0" });
  });
});

describe("a tag whose version cannot be read by name", () => {
  it("does not exist for the credential, and never falls back", async () => {
    await publishImage(publisher, V3, "2.0.0");
    await put("prod", "2.0.0", V3);
    const narrow = await credential("narrow-reader", "read", grants("1.*"));
    expect(await pull("prod")).toBe(V3.root.digest);
    expect(await pull("prod", narrow)).toBe("404");
    expect(await tagsList(narrow)).not.toContain("prod");
    await yank("2.0.0");
    expect(await pull("prod")).toBe("404");
    // A tag may be pointed at a yanked version; it works once that is unyanked.
    await put("edge", "2.0.0", V3);
    expect(await pull("edge")).toBe("404");
    await unyank("2.0.0");
    expect(await pull("edge")).toBe(V3.root.digest);
  });
});

describe("yank and unyank", () => {
  const files = (image: OciImage) =>
    image.blobs.map(({ hex, bytes, role }: OciBlob) => ({
      name: `sha256-${hex}`,
      size: bytes.byteLength,
      sha256: hex,
      role,
    }));

  it("hide a version by name and tag, not by digest, and bring it back", async () => {
    await put("prod", "1.1.0", V2);
    const yanked = await yank("1.1.0");
    expect(yanked).toMatchObject({ status: 200 });
    expect(yanked.body).toEqual({
      eco: "oci",
      name: NAME,
      version: "1.1.0",
      published: "2026-12-22T12:00:00Z",
      yanked: true,
      files: files(V2),
      oci: { digest: V2.root.digest, mediaType: V2.root.mediaType, kind: "image", tags: [] },
    });
    for (const name of ["1.1.0", "1.1", "prod"]) expect(await pull(name), name).toBe("404");
    expect(await pull("latest")).toBe(V1.root.digest);
    expect(await tagsList()).toEqual(["1", "1.0", "1.0.0", "latest", "stable"]);
    // Every manifest and blob of it can still be pulled by digest.
    for (const { digest, role } of V2.blobs) {
      const kind = role === "manifest" ? "manifests" : "blobs";
      const response = await call("GET", `/v2/acme/api/${kind}/${digest}`, { token: reader });
      expect(response.status, digest).toBe(role === "manifest" ? 200 : 302);
      await response.body?.cancel();
    }
    expect((await readPackagesMeta(env)).oci[NAME]).toMatchObject({ latestYanked: true });

    const back = await unyank("1.1.0");
    expect(back.body).toMatchObject({
      yanked: false,
      oci: { tags: ["1", "1.1", "latest", "prod"] },
    });
    for (const name of ["1.1.0", "1.1", "1", "latest", "prod"]) {
      expect(await pull(name), name).toBe(V2.root.digest);
    }
    expect((await readPackagesMeta(env)).oci[NAME]).toMatchObject({ latestYanked: false });
  });

  it("do not bring back a tag that was removed or moved meanwhile", async () => {
    await put("prod", "1.1.0", V2);
    await put("edge", "1.1.0", V2);
    await yank("1.1.0");
    await untag("prod");
    await put("edge", "1.0.0", V1);
    await unyank("1.1.0");
    expect(await pull("prod")).toBe("404");
    expect(await pull("edge")).toBe(V1.root.digest);
  });

  it("are idempotent, and need the role and its grants", async () => {
    vi.setSystemTime(NOW.getTime() + HOUR);
    expect((await unyank("1.1.0")).status).toBe(200);
    const { updated } = (await readPackagesMeta(env)).oci[NAME] ?? {};
    expect(updated).toBe("2026-12-22T12:00:00Z");
    // Not the newest version, but the entry tells of the change.
    expect((await yank("1.0.0")).status).toBe(200);
    expect((await yank("1.0.0")).status).toBe(200);
    expect((await readPackagesMeta(env)).oci[NAME]?.updated).toBe("2026-12-22T13:00:00Z");

    const yanker = await credential("yanker", "yank", grants("1.1.*"));
    // It reads nothing, so no tag resolves for it.
    expect((await yank("1.1.0", yanker)).body).toMatchObject({ oci: { tags: [] } });
    expect((await unyank("1.1.0", yanker)).body).toMatchObject({ oci: { tags: [] } });
    expect(outcome(await yank("1.0.0", yanker))).toBe("403 forbidden");
    expect(outcome(await yank("1.0.0", publisher))).toBe("403 forbidden");
    expect(outcome(await yank("9.0.0"))).toBe("404 not_found");
    expect(outcome(await yank("latest"))).toBe("404 not_found");
    for (const name of ["acme%2Fnone", "acme__api"]) {
      const answer = await post(`packages/oci/${name}/1.1.0/yank`, admin, undefined);
      expect(outcome(answer), name).toBe("404 not_found");
    }
  });

  it("name the tags among what the caller may read, public versions included", async () => {
    const record = await credential("both", "yank", grants());
    const stored = await getCredential(env, "both");
    if (stored === null) throw new Error("No credential.");
    await putCredential(env, {
      ...stored,
      roles: ["read", "yank"] as Kind[],
      grants: { ...stored.grants, read: grants("=1.0.0") },
    });
    await yank("1.0.0");
    expect((await unyank("1.0.0", record)).body).toMatchObject({
      oci: { tags: ["1", "1.0", "latest", "stable"] },
    });
  });

  it("work although the manifest is damaged", async () => {
    const { gen } = (await stateOf(env.R2_BUCKET)).versions["1.1.0"] ?? {};
    await env.R2_BUCKET.put(`oci/pkg/acme__api/1.1.0/${gen}.json`, "{");
    expect((await yank("1.1.0")).body).toMatchObject({ yanked: true, files: [files(V2)[0]] });
    expect(await pull("1.1.0")).toBe("404");
  });

  it("have happened although the package list cannot be written", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { bucket } = recording(env.R2_BUCKET, (what) => {
      if (what === "put _meta/packages.json") throw new Error("R2 is down");
    });
    const answer = await post(`${BASE}/1.1.0/yank`, admin, undefined, { R2_BUCKET: bucket });
    expect(answer.status).toBe(200);
    expect((await readPackagesMeta(env)).oci[NAME]).toMatchObject({ latestYanked: false });
    await repairPackages(env, NOW);
    expect((await readPackagesMeta(env)).oci[NAME]).toMatchObject({ latestYanked: true });
  });

  it("are done from the panel with its session", async () => {
    const response = await call("POST", `/api/v1/${BASE}/1.1.0/yank`, {
      headers: {
        cookie: `sreg_session=${await createSession(env, "root")}`,
        "x-requested-with": "fetch",
      },
    });
    expect(response.status).toBe(200);
    expect(await pull("1.1.0")).toBe("404");
  });
});

describe("tags set by the kernel for a version published twice under one digest", () => {
  it("point at the version named, not at another with the same image", async () => {
    await publishImage(publisher, V1, "1.2.0");
    const digest = V1.root.digest;
    await setTag(context(env.R2_BUCKET), {
      tag: "prod",
      version: "1.2.0",
      digest,
      allows: () => true,
    });
    await yank("1.0.0");
    expect(await pull("stable")).toBe("404");
    expect(await pull("prod")).toBe(digest);
  });
});
