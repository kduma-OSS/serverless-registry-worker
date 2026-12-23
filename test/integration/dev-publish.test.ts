import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { putCredential, type GhAuthRecord } from "../../src/core/auth";
import { syncGhRepoIndex } from "../../src/core/ghindex";
import type { Grant } from "../../src/core/grants";
import { manifestKey, stagingKey } from "../../src/core/storage";
import { recordOf } from "../records";
import { ORIGIN, credential, sha256Hex, type ErrorBody, type InitResult } from "./helpers";
import { callWithPublicUrl, githubJwt, installGithubKey } from "./oidc";

// Publishing dev builds (docs/api.md 6.4.2): the `dev` field of `init`, the `build` of the
// manifest and the channel rule of GitHub Actions OIDC credentials.

const REPO = "devp-org/sdk";
/** The repository of the release credentials, so that the `_` login of `REPO` stays unambiguous. */
const REL_REPO = "devp-org/rel";
const SDK = "@devp/sdk";
const SHA_MAIN = "3f2a1bc".padEnd(40, "a");
const SHA_PR = "9c0ffee".padEnd(40, "b");
const dev = (channel: string, number: string, sha: string) =>
  `1.4.3-alpha.0.${channel}.${number}.g${sha.slice(0, 7)}`;

interface VersionView {
  version: string;
  yanked: boolean;
  build?: Record<string, unknown>;
}

function call(method: string, path: string, token: string, body?: unknown): Promise<Response> {
  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  if (body !== undefined) headers["content-type"] = "application/json";
  return callWithPublicUrl(
    new Request(`${ORIGIN}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "manual",
    }),
  );
}

interface Declaration {
  eco?: "npm" | "generic";
  name?: string;
  version: string;
  dev?: unknown;
  append?: boolean;
  file?: string;
}

async function initOf(token: string, d: Declaration) {
  const eco = d.eco ?? "npm";
  const name = d.name ?? SDK;
  const file = d.file ?? `pkg-${d.version}.tgz`;
  const bytes = new TextEncoder().encode(`${name}@${d.version}/${file}`);
  const sha256 = await sha256Hex(bytes);
  const res = await call("POST", "/api/v1/publish/init", token, {
    eco,
    name,
    version: d.version,
    files: [{ name: file, size: bytes.length, sha256 }],
    manifest: eco === "npm" ? { name, version: d.version, main: "index.js" } : {},
    ...(d.dev === undefined ? {} : { dev: d.dev }),
    ...(d.append === undefined ? {} : { append: d.append }),
  });
  return { res, file, bytes, sha256 };
}

async function publish(token: string, d: Declaration, commitToken = token): Promise<Response> {
  const { res, file, bytes, sha256 } = await initOf(token, d);
  if (res.status !== 200) return res;
  const { uploadId } = await res.json<InitResult>();
  await env.R2_BUCKET.put(stagingKey(uploadId, file), bytes, { sha256 });
  return call("POST", "/api/v1/publish/commit", commitToken, { uploadId });
}

async function refused(res: Response, status: number, error: string): Promise<string> {
  expect(res.status).toBe(status);
  const body = await res.json<ErrorBody>();
  expect(body.error).toBe(error);
  return body.message;
}

async function versionOf(version: string, name = SDK, eco = "npm"): Promise<VersionView> {
  const res = await call("GET", `/api/v1/packages/${eco}/${encodeURIComponent(name)}`, admin);
  expect(res.status).toBe(200);
  const body = await res.json<{ versions: VersionView[] }>();
  const found = body.versions.find((v) => v.version === version);
  if (found === undefined) throw new Error(`${version} is not listed`);
  return found;
}

async function storedBuild(version: string): Promise<unknown> {
  const object = await env.R2_BUCKET.get(manifestKey("npm", SDK, version));
  return ((await object?.json()) as { build?: unknown } | undefined)?.build;
}

const grant = (eco: "npm" | "generic", pkg: string, versions: string): Grant => ({
  eco,
  package: pkg,
  versions,
});

const gh = (ref: string, repository = REPO): GhAuthRecord => ({
  type: "gh",
  repository,
  ref,
  workflow: null,
  created: "2026-01-01T00:00:00Z",
  expires: null,
});

async function ghCredential(project: string, grants: Grant[], repository = REPO): Promise<void> {
  const record = recordOf(
    project,
    "publish",
    [gh("refs/heads/*", repository), gh("refs/pull/*/merge", repository)],
    grants,
  );
  await putCredential(env, record);
  await syncGhRepoIndex(env, null, record);
}

/** A token of a workflow run of `REPO`: the claims GitHub sends, overridden by `claims`. */
function token(ref: string, sha: string | null, claims: Record<string, unknown> = {}) {
  return githubJwt(REPO, {
    ref,
    workflow_ref: `${REPO}/.github/workflows/ci.yml@${ref}`,
    ...(sha === null ? {} : { sha }),
    run_id: "1001",
    run_attempt: "1",
    event_name: ref.startsWith("refs/pull/") ? "pull_request" : "push",
    ...claims,
  });
}

let admin = "";
let key = "";

beforeAll(async () => {
  await installGithubKey();
  admin = await credential("devp-admin", "admin");
  key = await credential("devp-key", "publish", [
    grant("npm", "@devp/*", "dev:*"),
    grant("generic", "devp/*", "dev:*"),
    grant("generic", "devp/*", "*"),
  ]);
  await ghCredential("devp-ci", [grant("npm", "@devp/*", "dev:*")]);
  await ghCredential("devp-release-ci", [grant("npm", "@devp/rel", "*")], REL_REPO);
});

describe("a key credential", () => {
  const version = dev("main", "1", SHA_MAIN);

  it("publishes a dev build with `dev`; `build` is what the client sent, unverified", async () => {
    const sent = {
      channel: "main",
      sha: SHA_MAIN,
      ref: "refs/heads/main",
      repository: "devp-org/sdk",
      runId: "55",
      runAttempt: "2",
    };
    const res = await publish(key, {
      version,
      dev: sent,
    });
    expect(res.status).toBe(201);
    await res.arrayBuffer();
    const build = { ...sent, number: "1", verified: false };
    expect(await storedBuild(version)).toEqual(build);
    expect((await versionOf(version)).build).toEqual(build);

    const list = await call("GET", "/api/v1/packages", admin);
    const all = await list.json<{ packages: { name: string; versions: VersionView[] }[] }>();
    const listed = all.packages.find((p) => p.name === SDK)?.versions[0];
    expect(listed?.build).toEqual(build);
  });

  it("is refused a dev build without `dev`", async () => {
    const message = await refused(
      await publish(key, { version: dev("main", "2", SHA_MAIN) }),
      400,
      "invalid_request",
    );
    expect(message).toContain("reserved for dev builds");
    expect(message).toContain("sreg npm publish --dev");
  });

  it.each<[string, string, unknown]>([
    ["another channel", dev("main", "3", SHA_MAIN), { channel: "pr-7", sha: SHA_MAIN }],
    ["another commit", dev("main", "3", SHA_MAIN), { channel: "main", sha: SHA_PR }],
    ["a short sha", dev("main", "3", SHA_MAIN), { channel: "main", sha: SHA_MAIN.slice(0, 7) }],
    [
      "an upper-case sha",
      dev("main", "3", SHA_MAIN),
      { channel: "main", sha: "3F2A1BC".padEnd(40, "A") },
    ],
    [
      "a ref outside refs/",
      dev("main", "3", SHA_MAIN),
      { channel: "main", sha: SHA_MAIN, ref: "main" },
    ],
    [
      "a bad repository",
      dev("main", "3", SHA_MAIN),
      { channel: "main", sha: SHA_MAIN, repository: "sdk" },
    ],
    ["a bad run id", dev("main", "3", SHA_MAIN), { channel: "main", sha: SHA_MAIN, runId: "x" }],
    ["a release version", "1.4.3", { channel: "main", sha: SHA_MAIN }],
    ["no object", dev("main", "3", SHA_MAIN), true],
  ])("is refused `dev` with %s", async (_, v, d) => {
    await refused(await publish(key, { version: v, dev: d }), 400, "invalid_request");
  });

  it("cannot append: not with `dev`, and not to an existing dev build", async () => {
    const tool = { eco: "generic" as const, name: "devp/tool" };
    const d = { channel: "main", sha: SHA_MAIN };
    const message = await refused(
      await publish(key, { ...tool, version, dev: d, append: true, file: "a.bin" }),
      400,
      "invalid_request",
    );
    expect(message).toContain("appended");

    const first = await publish(key, { ...tool, version, dev: d, file: "a.bin" });
    expect(first.status).toBe(201);
    await first.arrayBuffer();
    await refused(
      await publish(key, { ...tool, version, append: true, file: "b.bin" }),
      400,
      "invalid_request",
    );
    const listed = await versionOf(version, tool.name, "generic");
    expect(listed.build).toMatchObject({ channel: "main", verified: false });

    // Appending to an ordinary version still works.
    const plain = await publish(key, { ...tool, version: "1.0.0", append: true, file: "a.bin" });
    expect(plain.status).toBe(201);
    await plain.arrayBuffer();
    const more = await publish(key, { ...tool, version: "1.0.0", append: true, file: "b.bin" });
    expect(more.status).toBe(201);
    await more.arrayBuffer();
    expect(await versionOf("1.0.0", tool.name, "generic")).not.toHaveProperty("build");
  });

  it("keeps `build` through yank and unyank", async () => {
    const before = await versionOf(version);
    const path = `/api/v1/packages/npm/${encodeURIComponent(SDK)}/${version}`;
    const yanked = await call("POST", `${path}/yank`, admin);
    expect(yanked.status).toBe(200);
    expect(await yanked.json<VersionView>()).toMatchObject({ yanked: true, build: before.build });
    expect(await storedBuild(version)).toEqual(before.build);
    const back = await call("POST", `${path}/unyank`, admin);
    expect(back.status).toBe(200);
    expect(await back.json<VersionView>()).toMatchObject({ yanked: false, build: before.build });
    expect(await storedBuild(version)).toEqual(before.build);
    expect(await versionOf(version)).toEqual(before);
  });
});

describe("a GitHub Actions OIDC credential", () => {
  it("publishes the build of its branch; `build` comes from the claims, verified", async () => {
    const jwt = await token("refs/heads/main", SHA_MAIN);
    const version = dev("main", "10", SHA_MAIN);
    const res = await publish(`devp-ci:gh.${jwt}`, {
      version,
      dev: {
        channel: "main",
        sha: SHA_MAIN,
        ref: "refs/heads/elsewhere",
        repository: "evil/fork",
        runId: "7",
        runAttempt: "9",
      },
    });
    expect(res.status).toBe(201);
    await res.arrayBuffer();
    const build = {
      channel: "main",
      sha: SHA_MAIN,
      number: "10",
      ref: "refs/heads/main",
      repository: REPO,
      runId: "1001",
      runAttempt: "1",
      event: "push",
      verified: true,
    };
    expect(await storedBuild(version)).toEqual(build);
    expect((await versionOf(version)).build).toEqual(build);
  });

  it("cannot publish into `main` from a pull request, and can into its own channel", async () => {
    const jwt = await token("refs/pull/7/merge", SHA_PR);
    const stolen = dev("main", "11", SHA_PR);
    const message = await refused(
      await publish(`devp-ci:gh.${jwt}`, {
        version: stolen,
        dev: { channel: "main", sha: SHA_PR },
      }),
      403,
      "forbidden",
    );
    expect(message).toContain("pr-7");
    expect(message).not.toContain(SHA_PR);
    expect(await storedBuild(stolen)).toBeUndefined();

    const own = dev("pr-7", "11", SHA_PR);
    const res = await publish(`devp-ci:gh.${jwt}`, {
      version: own,
      dev: { channel: "pr-7", sha: SHA_PR },
    });
    expect(res.status).toBe(201);
    await res.arrayBuffer();
    expect(await storedBuild(own)).toMatchObject({
      channel: "pr-7",
      ref: "refs/pull/7/merge",
      event: "pull_request",
      verified: true,
    });
  });

  it("works the same through the `_` login", async () => {
    const jwt = await token("refs/heads/main", SHA_MAIN, { run_id: "1002" });
    await refused(
      await publish(`_:gh.${jwt}`, {
        version: dev("pr-7", "12", SHA_MAIN),
        dev: { channel: "pr-7", sha: SHA_MAIN },
      }),
      403,
      "forbidden",
    );
    const version = dev("main", "12", SHA_MAIN);
    const res = await publish(`_:gh.${jwt}`, { version, dev: { channel: "main", sha: SHA_MAIN } });
    expect(res.status).toBe(201);
    await res.arrayBuffer();
    expect(await storedBuild(version)).toMatchObject({ runId: "1002", verified: true });
  });

  it("is refused a commit other than the token's", async () => {
    const other = "3f2a1bc".padEnd(40, "c");
    const jwt = await token("refs/heads/main", other);
    const version = dev("main", "13", SHA_MAIN);
    const message = await refused(
      await publish(`devp-ci:gh.${jwt}`, { version, dev: { channel: "main", sha: SHA_MAIN } }),
      403,
      "forbidden",
    );
    expect(message).not.toContain(other);
    expect(await storedBuild(version)).toBeUndefined();
  });

  it("is refused without a `sha` claim, and without `dev`", async () => {
    const bare = await token("refs/heads/main", null);
    const version = dev("main", "14", SHA_MAIN);
    await refused(
      await publish(`devp-ci:gh.${bare}`, { version, dev: { channel: "main", sha: SHA_MAIN } }),
      403,
      "forbidden",
    );
    const jwt = await token("refs/heads/main", SHA_MAIN);
    await refused(await publish(`devp-ci:gh.${jwt}`, { version }), 400, "invalid_request");
  });

  it("checks the token that commits too", async () => {
    const main = await token("refs/heads/main", SHA_MAIN);
    const pull = await token("refs/pull/7/merge", SHA_MAIN);
    const version = dev("main", "15", SHA_MAIN);
    await refused(
      await publish(
        `devp-ci:gh.${main}`,
        { version, dev: { channel: "main", sha: SHA_MAIN } },
        `devp-ci:gh.${pull}`,
      ),
      403,
      "forbidden",
    );
    expect(await storedBuild(version)).toBeUndefined();
  });

  it("publishes releases as before, whatever its ref and claims", async () => {
    // A tag is no dev channel and the token has no `sha`: neither matters for a release.
    const record = recordOf(
      "devp-tag-ci",
      "publish",
      [gh("refs/tags/v*", REL_REPO)],
      [grant("npm", "@devp/rel", "*")],
    );
    await putCredential(env, record);
    const tag = await token("refs/tags/v2.0.0", null, { repository: REL_REPO });
    const res = await publish(`devp-tag-ci:gh.${tag}`, { name: "@devp/rel", version: "2.0.0" });
    expect(res.status).toBe(201);
    await res.arrayBuffer();
    expect(await versionOf("2.0.0", "@devp/rel")).not.toHaveProperty("build");

    const main = await token("refs/heads/main", SHA_MAIN);
    const rel = await token("refs/heads/main", SHA_MAIN, { repository: REL_REPO });
    const next = await publish(`devp-release-ci:gh.${rel}`, {
      name: "@devp/rel",
      version: "2.1.0-beta.1",
    });
    expect(next.status).toBe(201);
    await next.arrayBuffer();

    // A `dev:*`-only grant still covers no release, and a `*` grant no dev build.
    await refused(await publish(`devp-ci:gh.${main}`, { version: "1.4.3" }), 403, "forbidden");
    await refused(
      await publish(`devp-release-ci:gh.${rel}`, {
        name: "@devp/rel",
        version: dev("main", "16", SHA_MAIN),
        dev: { channel: "main", sha: SHA_MAIN },
      }),
      403,
      "forbidden",
    );
  });
});
