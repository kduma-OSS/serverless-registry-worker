import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { parseDevVersion } from "../../src/core/devbuild";
import { stagingKey } from "../../src/core/storage";
import {
  call,
  credential,
  setPublicGrants,
  sha256Hex,
  type ErrorBody,
  type InitResult,
} from "./helpers";

const SDK = "@devb/sdk";
const APP = "@devb/app";
const RELEASE = "1.4.2";
const PRERELEASE = "1.4.3-alpha.1";
const DEV_MAIN = "1.4.3-alpha.0.main.20261223101502.g3f2a1bc";
const DEV_PR = "1.4.3-alpha.0.pr-7.20261223101502.g9c0ffee";

interface Packument {
  "dist-tags": Record<string, string>;
  versions: Record<string, unknown>;
}

interface PackageList {
  packages: { eco: string; name: string; versions: { version: string }[] }[];
}

async function publishNpm(
  token: string,
  name: string,
  version: string,
  manifest: Record<string, unknown> = {},
): Promise<Response> {
  const bytes = new TextEncoder().encode(`${name}@${version}`);
  const sha = await sha256Hex(bytes);
  const file = `${name.slice(name.indexOf("/") + 1)}-${version}.tgz`;
  // A dev build is published as one (docs/api.md 6.4.2): the `dev` field of its channel and commit.
  const dev = parseDevVersion(version);
  const init = await call("POST", "/api/v1/publish/init", {
    token,
    body: {
      eco: "npm",
      name,
      version,
      files: [{ name: file, size: bytes.length, sha256: sha }],
      manifest: { name, version, main: "index.js", ...manifest },
      ...(dev === null ? {} : { dev: { channel: dev.channel, sha: dev.sha.padEnd(40, "0") } }),
    },
  });
  if (init.status !== 200) return init;
  const { uploadId } = await init.json<InitResult>();
  await env.R2_BUCKET.put(stagingKey(uploadId, file), bytes, { sha256: sha });
  return call("POST", "/api/v1/publish/commit", { token, body: { uploadId } });
}

/** The versions of a packument and everything its dist-tags point at; `null` for a 404. */
async function seen(
  name: string,
  token?: string,
  prefix = "/npm",
): Promise<{ versions: string[]; tagged: string[] } | null> {
  const res = await call("GET", `${prefix}/${name.replace("/", "%2f")}`, { token });
  if (res.status === 404) {
    await res.arrayBuffer();
    return null;
  }
  expect(res.status).toBe(200);
  const body = await res.json<Packument>();
  return {
    versions: Object.keys(body.versions).sort(),
    tagged: Object.values(body["dist-tags"]),
  };
}

async function tarball(
  name: string,
  version: string,
  token?: string,
  prefix = "/npm",
): Promise<number> {
  const file = `${name.slice(name.indexOf("/") + 1)}-${version}.tgz`;
  const res = await call("GET", `${prefix}/${name}/-/${file}`, { token });
  await res.arrayBuffer();
  return res.status;
}

async function listed(name: string, token: string): Promise<string[]> {
  const res = await call("GET", "/api/v1/packages", { token });
  expect(res.status).toBe(200);
  const body = await res.json<PackageList>();
  const found = body.packages.find((p) => p.eco === "npm" && p.name === name);
  return (found?.versions ?? []).map((v) => v.version).sort();
}

const grant = (pkg: string, versions: string, transitive = true) => ({
  eco: "npm" as const,
  package: pkg,
  versions,
  transitive,
});

let admin: string;
let releaseCi: string;
let devCi: string;

beforeAll(async () => {
  admin = await credential("devb-admin", "admin");
  releaseCi = await credential("devb-release-ci", "publish", [grant("@devb/*", "*")]);
  devCi = await credential("devb-dev-ci", "publish", [grant("@devb/*", "dev:*")]);
});

describe("publishing dev builds", () => {
  it("lets a `*` publish grant publish releases and prereleases, but no dev build", async () => {
    expect((await publishNpm(releaseCi, SDK, RELEASE)).status).toBe(201);
    expect((await publishNpm(releaseCi, SDK, PRERELEASE)).status).toBe(201);
    const refused = await publishNpm(releaseCi, SDK, DEV_MAIN);
    expect(refused.status).toBe(403);
    expect((await refused.json<ErrorBody>()).error).toBe("forbidden");
  });

  it("lets a `dev:*` publish grant publish dev builds, but no release", async () => {
    expect((await publishNpm(devCi, SDK, DEV_MAIN)).status).toBe(201);
    expect((await publishNpm(devCi, SDK, DEV_PR)).status).toBe(201);
    expect((await publishNpm(devCi, SDK, "1.4.3")).status).toBe(403);
    expect((await publishNpm(devCi, SDK, "1.4.3-alpha.2")).status).toBe(403);
  });

  it("narrows a publish grant to one dev channel", async () => {
    const mainCi = await credential("devb-main-ci", "publish", [grant(SDK, "1.* || dev:main")]);
    const other = "1.4.3-alpha.0.pr-8.20261223101502.g9c0ffee";
    expect((await publishNpm(mainCi, SDK, other)).status).toBe(403);
    expect(
      (await publishNpm(mainCi, SDK, "1.4.3-alpha.0.main.20261223101503.g3f2a1bd")).status,
    ).toBe(201);
  });
});

describe("reading dev builds", () => {
  const MAIN_2 = "1.4.3-alpha.0.main.20261223101503.g3f2a1bd";

  it("hides them from a `*` read grant: index, download and package list", async () => {
    const reader = await credential("devb-reader", "read", [grant(SDK, "*")]);
    const index = await seen(SDK, reader);
    expect(index?.versions).toEqual([RELEASE, PRERELEASE].sort());
    expect(index?.tagged.every((v) => v === RELEASE || v === PRERELEASE)).toBe(true);
    expect(await tarball(SDK, RELEASE, reader)).toBe(302);
    expect(await tarball(SDK, PRERELEASE, reader)).toBe(302);
    expect(await tarball(SDK, DEV_MAIN, reader)).toBe(404);
    expect(await tarball(SDK, DEV_PR, reader)).toBe(404);
    expect(await listed(SDK, reader)).toEqual([RELEASE, PRERELEASE].sort());
  });

  it("hides them from ranges, `@pre`, prerelease patterns and exact clauses", async () => {
    const reader = await credential("devb-ranges", "read", [
      grant(SDK, `1.* @pre || 1.4.3-* || 1.4.3-alpha.* || >=1.0.0 <2.0.0 @pre || =${DEV_MAIN}`),
    ]);
    expect((await seen(SDK, reader))?.versions).toEqual([RELEASE, PRERELEASE].sort());
    expect(await tarball(SDK, DEV_MAIN, reader)).toBe(404);
  });

  it("shows the dev builds of the granted dev channel next to a `*` grant", async () => {
    const reader = await credential("devb-main-reader", "read", [
      grant(SDK, "*"),
      grant(SDK, "dev:main"),
    ]);
    expect((await seen(SDK, reader))?.versions).toEqual(
      [RELEASE, PRERELEASE, DEV_MAIN, MAIN_2].sort(),
    );
    expect(await tarball(SDK, DEV_MAIN, reader)).toBe(302);
    expect(await tarball(SDK, DEV_PR, reader)).toBe(404);
    expect(await listed(SDK, reader)).toEqual([RELEASE, PRERELEASE, DEV_MAIN, MAIN_2].sort());
  });

  it("shows only dev builds to a grant that is only `dev:`", async () => {
    const reader = await credential("devb-pr-reader", "read", [grant(SDK, "dev:pr-*")]);
    expect((await seen(SDK, reader))?.versions).toEqual([DEV_PR]);
    expect(await tarball(SDK, DEV_PR, reader)).toBe(302);
    expect(await tarball(SDK, RELEASE, reader)).toBe(404);
    expect(await tarball(SDK, DEV_MAIN, reader)).toBe(404);
  });

  it("shows everything to an admin", async () => {
    expect((await seen(SDK, admin))?.versions).toEqual(
      [RELEASE, PRERELEASE, DEV_MAIN, DEV_PR, MAIN_2].sort(),
    );
    expect(await tarball(SDK, DEV_MAIN, admin)).toBe(302);
  });

  it("never opens a dev build as a dependency, even pinned exactly", async () => {
    const pinned = await publishNpm(releaseCi, APP, "1.0.0", {
      dependencies: { [SDK]: DEV_MAIN },
    });
    expect(pinned.status).toBe(201);
    const ranged = await publishNpm(releaseCi, APP, "1.1.0", {
      dependencies: { [SDK]: ">=1.4.3-alpha.0 <1.4.3" },
    });
    expect(ranged.status).toBe(201);
    const reader = await credential("devb-app-reader", "read", [grant(APP, "*")]);
    // The ordinary prerelease is opened through the range; the dev builds are not.
    expect((await seen(SDK, reader))?.versions).toEqual([PRERELEASE]);
    expect(await tarball(SDK, PRERELEASE, reader)).toBe(302);
    expect(await tarball(SDK, DEV_MAIN, reader)).toBe(404);
    expect(await tarball(SDK, DEV_PR, reader)).toBe(404);
  });

  it("opens the ordinary dependencies of a granted dev build", async () => {
    const built = "2.0.0-alpha.0.main.20261223101502.g3f2a1bc";
    const res = await publishNpm(devCi, APP, built, { dependencies: { [SDK]: "^1.4.0" } });
    expect(res.status).toBe(201);
    const reader = await credential("devb-app-dev-reader", "read", [grant(APP, "dev:main")]);
    expect((await seen(APP, reader))?.versions).toEqual([built]);
    expect((await seen(SDK, reader))?.versions).toEqual([RELEASE]);
    expect(await tarball(SDK, RELEASE, reader)).toBe(302);
    expect(await tarball(SDK, DEV_MAIN, reader)).toBe(404);
  });
});

describe("yanking and deleting dev builds", () => {
  const path = (version: string) => `/api/v1/packages/npm/${encodeURIComponent(SDK)}/${version}`;

  it("needs a `dev:` grant of the role", async () => {
    const yanker = await credential("devb-yank", "yank", [grant(SDK, "*")]);
    const devYanker = await credential("devb-dev-yank", "yank", [grant(SDK, "dev:pr-*")]);
    const refused = await call("POST", `${path(DEV_PR)}/yank`, { token: yanker });
    expect(refused.status).toBe(403);
    await refused.arrayBuffer();
    const other = await call("POST", `${path(DEV_MAIN)}/yank`, { token: devYanker });
    expect(other.status).toBe(403);
    await other.arrayBuffer();
    const done = await call("POST", `${path(DEV_PR)}/yank`, { token: devYanker });
    expect(done.status).toBe(200);
    await done.arrayBuffer();

    const deleter = await credential("devb-delete", "delete", [grant(SDK, "*")]);
    const kept = await call("DELETE", path(DEV_PR), { token: deleter });
    expect(kept.status).toBe(403);
    await kept.arrayBuffer();
    expect(await tarball(SDK, DEV_PR, admin)).toBe(302);
  });
});

describe("public access to dev builds", () => {
  it("does not expose them through a public `*` grant, and does through `dev:`", async () => {
    await setPublicGrants(admin, [grant(SDK, "*", false)]);
    try {
      const index = await seen(SDK, undefined, "/public/npm");
      expect(index?.versions).toEqual([RELEASE, PRERELEASE].sort());
      expect(await tarball(SDK, RELEASE, undefined, "/public/npm")).toBe(302);
      expect(await tarball(SDK, DEV_MAIN, undefined, "/public/npm")).toBe(404);

      await setPublicGrants(admin, [grant(SDK, "*", false), grant(SDK, "dev:main", false)]);
      const opened = await seen(SDK, undefined, "/public/npm");
      expect(opened?.versions).toContain(DEV_MAIN);
      expect(opened?.versions).not.toContain(DEV_PR);
      expect(await tarball(SDK, DEV_MAIN, undefined, "/public/npm")).toBe(302);
      expect(await tarball(SDK, DEV_PR, undefined, "/public/npm")).toBe(404);
    } finally {
      await setPublicGrants(admin, []);
    }
  });
});
