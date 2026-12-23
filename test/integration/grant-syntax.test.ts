/**
 * Authorization with grants in the shared version syntax (docs/spec.md, "Grants"), end to end:
 * the npm index and tarballs, the package listing and its dependency-only flag, the transitive
 * closure, publishing (init and commit), yank and delete, public access and public repositories
 * on a custom host. Prerelease patterns, `@pre` and prerelease bounds are exercised throughout.
 */

import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { updateGrants } from "../../src/core/admin";
import { stagingKey } from "../../src/core/storage";
import { metadataFromNuspec, nuspecFor } from "../fixtures/nuget/nuspec";
import { ORIGIN, call, credential, sha256Hex, setPublicGrants, type InitResult } from "./helpers";
import { exports } from "cloudflare:workers";

interface Packument {
  versions: Record<string, unknown>;
}

interface Listed {
  eco: string;
  name: string;
  versions: { version: string; yanked: boolean }[];
  dependency?: boolean;
  dependencies?: { name: string; versions: string[] }[];
}

const PRE = "@acme/pre";
const ALL = [
  "1.0.0",
  "1.2.0-beta.1",
  "1.2.0",
  "1.5.0-rc.1",
  "1.5.0",
  "2.0.0-rc.1",
  "2.0.0",
  "2.1.0-beta.2",
];

let admin: string;
let ci: string;
let counter = 0;
const unique = (prefix: string) => `${prefix}-${++counter}`;

/** init, the simulated presigned PUT and commit, like `sreg npm publish`. */
async function publishNpm(
  token: string,
  name: string,
  version: string,
  manifest: Record<string, unknown> = {},
  until: "init" | "commit" = "commit",
): Promise<Response> {
  const bytes = new TextEncoder().encode(`${name}@${version}`);
  const sha = await sha256Hex(bytes);
  const file = `${name.slice(name.indexOf("/") + 1)}-${version}.tgz`;
  const init = await call("POST", "/api/v1/publish/init", {
    token,
    body: {
      eco: "npm",
      name,
      version,
      files: [{ name: file, size: bytes.length, sha256: sha }],
      manifest: { name, version, main: "index.js", ...manifest },
    },
  });
  if (init.status !== 200 || until === "init") return init;
  const { uploadId } = await init.json<InitResult>();
  await env.R2_BUCKET.put(stagingKey(uploadId, file), bytes, { sha256: sha });
  return call("POST", "/api/v1/publish/commit", { token, body: { uploadId } });
}

const encoded = (name: string) => name.replace("/", "%2f");

async function packumentVersions(name: string, token?: string, host = ORIGIN): Promise<string[]> {
  const headers: Record<string, string> =
    token === undefined ? {} : { authorization: `Bearer ${token}` };
  const res = await exports.default.fetch(
    new Request(`${host}/npm/${encoded(name)}`, { headers, redirect: "manual" }),
  );
  if (res.status !== 200) return [];
  return Object.keys((await res.json<Packument>()).versions).sort();
}

async function tarballStatus(name: string, version: string, token: string): Promise<number> {
  const file = `${name.slice(name.indexOf("/") + 1)}-${version}.tgz`;
  return (await call("GET", `/npm/${name}/-/${file}`, { token })).status;
}

async function listed(name: string, token: string): Promise<Listed | null> {
  const res = await call("GET", `/api/v1/packages/npm/${encoded(name)}`, { token });
  return res.status === 200 ? res.json<Listed>() : null;
}

const sorted = (versions: string[]) => [...versions].sort();

beforeAll(async () => {
  admin = await credential("gs-admin", "admin");
  ci = await credential("gs-ci", "publish", [{ eco: "npm", package: "@acme/*", versions: "*" }]);
  for (const version of ALL) expect((await publishNpm(ci, PRE, version)).status).toBe(201);
  // `@acme/app` depends on `@acme/pre` through a native npm constraint (it stays native).
  expect(
    (await publishNpm(ci, "@acme/app", "1.0.0", { dependencies: { [PRE]: "^1.2.0" } })).status,
  ).toBe(201);
  expect(
    (await publishNpm(ci, "@acme/app", "2.0.0", { dependencies: { [PRE]: "2.x" } })).status,
  ).toBe(201);
});

describe("reading with prerelease-aware expressions", () => {
  const CASES: [string, string, string[]][] = [
    ["stable wildcard", "1.*", ["1.0.0", "1.2.0", "1.5.0"]],
    ["wildcard shorthand with @pre", "1.2.* @pre || 2.*", ["1.2.0-beta.1", "1.2.0", "2.0.0"]],
    [
      "an interval with @pre",
      ">=1.2.0 <2.0.0 @pre",
      ["1.2.0-beta.1", "1.2.0", "1.5.0-rc.1", "1.5.0"],
    ],
    [
      "a prerelease channel and an exact prerelease",
      "2.0.0-rc.* || =2.1.0-beta.2",
      ["2.0.0-rc.1", "2.1.0-beta.2"],
    ],
    ["a prerelease lower bound", ">=1.5.0-rc.1 <2.0.0", ["1.5.0-rc.1", "1.5.0"]],
    ["every prerelease of one release", "1.2.0-*", ["1.2.0-beta.1"]],
    ["everything", "*", ALL],
    ["stable only with >=0.0.0", ">=0.0.0", ["1.0.0", "1.2.0", "1.5.0", "2.0.0"]],
  ];

  for (const [label, versions, visible] of CASES) {
    it(`filters the packument, tarballs and listing for ${label} (${versions})`, async () => {
      const token = await credential(unique("gs-read"), "read", [
        { eco: "npm", package: PRE, versions, transitive: false },
      ]);
      expect(await packumentVersions(PRE, token)).toEqual(sorted(visible));
      for (const version of ALL) {
        expect([version, await tarballStatus(PRE, version, token)]).toEqual([
          version,
          visible.includes(version) ? 302 : 404,
        ]);
      }
      const view = await listed(PRE, token);
      expect(sorted(view?.versions.map((v) => v.version) ?? [])).toEqual(sorted(visible));
    });
  }

  it("never lets a grant that no longer parses open anything", async () => {
    const project = unique("gs-damaged");
    const token = await credential(project, "read", [
      { eco: "npm", package: PRE, versions: "^1.2" },
    ]);
    expect(await packumentVersions(PRE, token)).toEqual([]);
    expect((await call("GET", "/api/v1/packages", { token })).status).toBe(200);
    expect(await listed(PRE, token)).toBeNull();
  });
});

describe("dependency-only packages", () => {
  it("flags a package whose covering grants are all dependency grants", async () => {
    const only = await credential(unique("gs-dep"), "read", [
      { eco: "npm", package: PRE, versions: "1.*", dependency: true, transitive: false },
    ]);
    expect((await listed(PRE, only))?.dependency).toBe(true);
    const mixed = await credential(unique("gs-dep"), "read", [
      { eco: "npm", package: PRE, versions: "1.*", dependency: true, transitive: false },
      { eco: "npm", package: PRE, versions: "=1.0.0", transitive: false },
    ]);
    expect((await listed(PRE, mixed))?.dependency).toBeUndefined();
    // A normal grant for versions the caller cannot see anyway does not change the flag.
    const apart = await credential(unique("gs-dep"), "read", [
      { eco: "npm", package: PRE, versions: "1.*", dependency: true, transitive: false },
      { eco: "npm", package: PRE, versions: "2.0.0-rc.*", transitive: false },
    ]);
    const view = await listed(PRE, apart);
    expect(sorted(view?.versions.map((v) => v.version) ?? [])).toEqual(
      sorted(["1.0.0", "1.2.0", "1.5.0", "2.0.0-rc.1"]),
    );
    expect(view?.dependency).toBeUndefined();
  });
});

describe("transitive access", () => {
  it("evaluates the grant in the shared syntax and the dependency constraint natively", async () => {
    const v1 = await credential(unique("gs-trans"), "read", [
      { eco: "npm", package: "@acme/app", versions: "=1.0.0" },
    ]);
    // `^1.2.0` (npm syntax, from the manifest) admits 1.2.0, 1.5.0 and no prerelease.
    expect(await packumentVersions(PRE, v1)).toEqual(["1.2.0", "1.5.0"]);
    expect(await packumentVersions("@acme/app", v1)).toEqual(["1.0.0"]);
    const v2 = await credential(unique("gs-trans"), "read", [
      { eco: "npm", package: "@acme/app", versions: "2.*" },
    ]);
    expect(await packumentVersions(PRE, v2)).toEqual(["2.0.0"]);
    const none = await credential(unique("gs-trans"), "read", [
      { eco: "npm", package: "@acme/app", versions: "3.*" },
    ]);
    expect(await packumentVersions(PRE, none)).toEqual([]);
    const view = await listed("@acme/app", v1);
    expect(view?.dependencies?.map((d) => [d.name, sorted(d.versions)])).toEqual([
      [PRE, ["1.2.0", "1.5.0"]],
    ]);
  });

  it("serves the dependencies of a changed grant at once, not after the cached closure expires", async () => {
    const project = unique("gs-regrant");
    const token = await credential(project, "read", [
      { eco: "npm", package: "@acme/app", versions: "1.*" },
    ]);
    expect(await packumentVersions(PRE, token)).toEqual(["1.2.0", "1.5.0"]);
    await updateGrants(env, project, {
      read_grants: [{ eco: "npm", package: "@acme/app", versions: "2.*" }],
    });
    // The 60 s isolate cache of the record is bypassed by the write in this isolate.
    expect(await packumentVersions(PRE, token)).toEqual(["2.0.0"]);
  });
});

describe("publishing", () => {
  it("checks the version against the publish grants, prereleases included", async () => {
    const stable = await credential(unique("gs-pub"), "publish", [
      { eco: "npm", package: "@acme/new", versions: "1.*" },
    ]);
    const status = async (token: string, version: string) =>
      (await publishNpm(token, "@acme/new", version, {}, "init")).status;
    expect(await status(stable, "1.3.0")).toBe(200);
    expect(await status(stable, "1.3.0-beta.1")).toBe(403);
    expect(await status(stable, "2.0.0")).toBe(403);

    const pre = await credential(unique("gs-pub"), "publish", [
      { eco: "npm", package: "@acme/new", versions: ">=1.2.0 <2.0.0 @pre" },
    ]);
    expect(await status(pre, "1.4.0-beta.1")).toBe(200);
    expect(await status(pre, "1.1.0-beta.1")).toBe(403);
    expect(await status(pre, "2.0.0-beta.1")).toBe(403);

    const channel = await credential(unique("gs-pub"), "publish", [
      { eco: "npm", package: "@acme/new", versions: "2.0.0-rc.* || =3.0.0-beta.2" },
    ]);
    expect(await status(channel, "2.0.0-rc.5")).toBe(200);
    expect(await status(channel, "2.0.0-beta.1")).toBe(403);
    expect(await status(channel, "2.0.0")).toBe(403);
    expect(await status(channel, "3.0.0-beta.2")).toBe(200);
    expect(await status(channel, "3.0.0-beta.3")).toBe(403);
  });

  it("checks the grant again at commit, so a narrowed grant stops the publication", async () => {
    const project = unique("gs-commit");
    const token = await credential(project, "publish", [
      { eco: "npm", package: "@acme/late", versions: "1.*" },
    ]);
    const bytes = new TextEncoder().encode("late");
    const sha = await sha256Hex(bytes);
    const init = await call("POST", "/api/v1/publish/init", {
      token,
      body: {
        eco: "npm",
        name: "@acme/late",
        version: "1.0.0",
        files: [{ name: "late-1.0.0.tgz", size: bytes.length, sha256: sha }],
        manifest: { name: "@acme/late", version: "1.0.0", main: "index.js" },
      },
    });
    expect(init.status).toBe(200);
    const { uploadId } = await init.json<InitResult>();
    await env.R2_BUCKET.put(stagingKey(uploadId, "late-1.0.0.tgz"), bytes, { sha256: sha });
    await updateGrants(env, project, {
      publish_grants: [{ eco: "npm", package: "@acme/late", versions: "2.*" }],
    });
    const commit = await call("POST", "/api/v1/publish/commit", { token, body: { uploadId } });
    expect(commit.status).toBe(403);
  });
});

describe("yank and delete", () => {
  async function publishMod(name: string, versions: string[]): Promise<void> {
    for (const version of versions) expect((await publishNpm(ci, name, version)).status).toBe(201);
  }
  const modUrl = (name: string, version?: string) =>
    `/api/v1/packages/npm/${encoded(name)}${version === undefined ? "" : `/${version}`}`;

  it("yanks only what the yank grants cover, a prerelease only when named", async () => {
    const name = "@acme/yank";
    await publishMod(name, ["1.0.0", "1.1.0-beta.1", "1.2.0", "2.0.0"]);
    const stable = await credential(unique("gs-yank"), "yank", [
      { eco: "npm", package: name, versions: "1.*" },
    ]);
    const yank = async (token: string, version: string) =>
      (await call("POST", `${modUrl(name, version)}/yank`, { token })).status;
    expect(await yank(stable, "2.0.0")).toBe(403);
    expect(await yank(stable, "1.1.0-beta.1")).toBe(403);
    expect(await yank(stable, "1.0.0")).toBe(200);
    const pre = await credential(unique("gs-yank"), "yank", [
      { eco: "npm", package: name, versions: ">=1.1.0 <2.0.0 @pre" },
    ]);
    expect(await yank(pre, "1.1.0-beta.1")).toBe(200);
    expect(await yank(pre, "2.0.0")).toBe(403);
  });

  it("deletes a version within the grants and a whole package only with a literal `*`", async () => {
    const name = "@acme/purge";
    await publishMod(name, ["1.0.0", "1.1.0", "2.0.0"]);
    const range = await credential(unique("gs-del"), "delete", [
      { eco: "npm", package: name, versions: "1.*" },
    ]);
    expect((await call("DELETE", modUrl(name, "2.0.0"), { token: range })).status).toBe(403);
    expect((await call("DELETE", modUrl(name, "1.1.0"), { token: range })).status).toBe(200);
    // No union of intervals, however wide, stands for every version.
    for (const versions of ["1.* || 2.*", ">=0.0.0", ">=0.0.0 @pre", "0.* || >=1.0.0"]) {
      const wide = await credential(unique("gs-del"), "delete", [
        { eco: "npm", package: name, versions },
      ]);
      expect([versions, (await call("DELETE", modUrl(name), { token: wide })).status]).toEqual([
        versions,
        403,
      ]);
    }
    const everything = await credential(unique("gs-del"), "delete", [
      { eco: "npm", package: name, versions: "*" },
    ]);
    expect((await call("DELETE", modUrl(name), { token: everything })).status).toBe(200);
  });

  it("matches a raw NuGet version in the path against an exact grant through its stored form", async () => {
    const id = "Acme.Raw";
    const bytes = new TextEncoder().encode("raw");
    const sha = await sha256Hex(bytes);
    const publisher = await credential(unique("gs-nuget-ci"), "publish", [
      { eco: "nuget", package: "acme.*", versions: "*" },
    ]);
    const init = await call("POST", "/api/v1/publish/init", {
      token: publisher,
      body: {
        eco: "nuget",
        name: id,
        version: "1.0.0",
        files: [{ name: "acme.raw.1.0.0.nupkg", size: bytes.length, sha256: sha, role: "archive" }],
        manifest: metadataFromNuspec(nuspecFor(id, "1.0.0", [])),
      },
    });
    expect(init.status).toBe(200);
    const { uploadId } = await init.json<InitResult>();
    await env.R2_BUCKET.put(stagingKey(uploadId, "acme.raw.1.0.0.nupkg"), bytes, { sha256: sha });
    expect(
      (await call("POST", "/api/v1/publish/commit", { token: publisher, body: { uploadId } }))
        .status,
    ).toBe(201);
    const deleter = await credential(unique("gs-nuget-del"), "delete", [
      { eco: "nuget", package: "Acme.Raw", versions: "=1.0.0" },
    ]);
    const other = await credential(unique("gs-nuget-del"), "delete", [
      { eco: "nuget", package: "Acme.Raw", versions: "=1.0.1" },
    ]);
    const url = "/api/v1/packages/nuget/acme.raw";
    expect((await call("DELETE", `${url}/1.0`, { token: other })).status).toBe(403);
    expect((await call("DELETE", `${url}/1.0`, { token: deleter })).status).toBe(200);
  });
});

describe("public access and public repositories", () => {
  const SITE = "https://pre.example.com";

  it("serves the public grants in the shared syntax, anonymously", async () => {
    await setPublicGrants(admin, [{ eco: "npm", package: PRE, versions: "1.* || 2.0.0-rc.*" }]);
    expect(await packumentVersions(PRE, undefined, `${ORIGIN}/public`)).toEqual(
      sorted(["1.0.0", "1.2.0", "1.5.0", "2.0.0-rc.1"]),
    );
    const direct = await call("GET", `/public/npm/${PRE}/-/pre-2.0.0-rc.1.tgz`);
    expect(direct.status).toBe(302);
    expect((await call("GET", `/public/npm/${PRE}/-/pre-2.0.0.tgz`)).status).toBe(404);
    expect((await call("GET", `/public/npm/${PRE}/-/pre-1.2.0-beta.1.tgz`)).status).toBe(404);
  });

  it("refuses native syntax and explains the clause", async () => {
    const res = await call("PUT", "/api/v2/public-access", {
      token: admin,
      body: { grants: [{ eco: "npm", package: PRE, versions: "1.* || ^2.0" }] },
    });
    expect(res.status).toBe(400);
    const body = await res.json<{ error: string; message: string; clause?: number }>();
    expect(body.error).toBe("invalid_request");
    expect(body.message).toContain("clause 2 `^2.0`");
  });

  it("serves a public repository on its own host with its own expression", async () => {
    const created = await call("POST", "/api/v2/public-repositories", {
      token: admin,
      body: {
        id: "pre-site",
        hosts: ["pre.example.com"],
        grants: [{ eco: "npm", package: PRE, versions: ">=1.2.0 <2.0.0 @pre" }],
      },
    });
    expect(created.status).toBe(201);
    expect(await packumentVersions(PRE, undefined, SITE)).toEqual(
      sorted(["1.2.0-beta.1", "1.2.0", "1.5.0-rc.1", "1.5.0"]),
    );
    const file = (version: string) =>
      exports.default.fetch(
        new Request(`${SITE}/npm/${PRE}/-/pre-${version}.tgz`, { redirect: "manual" }),
      );
    expect((await file("1.5.0-rc.1")).status).toBe(302);
    expect((await file("2.0.0")).status).toBe(404);
    expect((await file("1.0.0")).status).toBe(404);
  });

  it("opens the same packages to a credential with include_public, by the public expressions", async () => {
    const token = await credential(unique("gs-incl"), "read", [
      { eco: "npm", package: "@acme/none", versions: "*" },
    ]);
    expect(await packumentVersions(PRE, token)).toEqual([]);
    const project = unique("gs-incl2");
    const withPublic = await credential(project, "read", [
      { eco: "npm", package: "@acme/none", versions: "*" },
    ]);
    await updateGrants(env, project, { include_public: true });
    expect(await packumentVersions(PRE, withPublic)).toEqual(
      sorted(["1.0.0", "1.2.0", "1.2.0-beta.1", "1.5.0", "1.5.0-rc.1", "2.0.0-rc.1"]),
    );
  });
});
