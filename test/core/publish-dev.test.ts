import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { getAdapter } from "../../src/adapters/index";
import type { Adapter, DevPublish } from "../../src/adapters/types";
import type { GithubRun, Identity } from "../../src/core/auth";
import { parseDevVersion, type DevVersion } from "../../src/core/devbuild";
import { ValidationError } from "../../src/core/errors";
import {
  checkDevBuild,
  commit,
  init,
  parseDevField,
  parseInitBody,
  resolveBuild,
} from "../../src/core/publish";
import {
  readManifest,
  readStagingMeta,
  readStagingResult,
  stagingKey,
} from "../../src/core/storage";
import { identityOf } from "../records";

const NOW = new Date("2026-12-23T10:15:02Z");
const T1 = new Date("2026-12-23T10:20:00Z");
const BASE = "https://packages.example.com";
const SHA = "3f2a1bc".padEnd(40, "5");
const VERSION = "1.4.3-alpha.0.main.20261223101502.g3f2a1bc";
const DEV: DevPublish = { channel: "main", sha: SHA };

function adapter(eco: string): Adapter {
  const found = getAdapter({ ECOSYSTEMS: "composer,npm,cargo,generic,nuget,swift,maven" }, eco);
  if (found === null) throw new Error(`no ${eco} adapter`);
  return found;
}

function parts(version: string): DevVersion {
  const dev = parseDevVersion(version);
  if (dev === null) throw new Error("not a dev build");
  return dev;
}

function failureOf(run: () => unknown): ValidationError {
  try {
    run();
  } catch (err) {
    if (err instanceof ValidationError) return err;
    throw err;
  }
  throw new Error("expected a ValidationError");
}

async function failure(promise: Promise<unknown>): Promise<ValidationError> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof ValidationError) return err;
    throw err;
  }
  throw new Error("expected a ValidationError");
}

describe("parseDevField", () => {
  it("keeps the known fields", () => {
    const full = {
      channel: "pr-7",
      sha: SHA,
      ref: "refs/pull/7/merge",
      repository: "acme/sdk",
      runId: "1234567890",
      runAttempt: "2",
    };
    expect(parseDevField({ ...full, extra: 1 })).toEqual(full);
    expect(parseDevField(DEV)).toEqual(DEV);
  });

  it.each<[string, unknown]>([
    ["not an object", "main"],
    ["an array", [DEV]],
    ["no channel", { sha: SHA }],
    ["a reserved channel", { ...DEV, channel: "latest" }],
    ["an upper-case channel", { ...DEV, channel: "Main" }],
    ["a channel pattern", { ...DEV, channel: "pr-*" }],
    ["no sha", { channel: "main" }],
    ["a short sha", { ...DEV, sha: "3f2a1bc" }],
    ["an upper-case sha", { ...DEV, sha: SHA.toUpperCase() }],
    ["a 41 character sha", { ...DEV, sha: `${SHA}0` }],
    ["a ref outside refs/", { ...DEV, ref: "heads/main" }],
    ["a bare refs/", { ...DEV, ref: "refs/" }],
    ["a ref with a blank", { ...DEV, ref: "refs/heads/a b" }],
    ["a ref with a line break", { ...DEV, ref: "refs/heads/a\nb" }],
    ["a long ref", { ...DEV, ref: `refs/heads/${"a".repeat(245)}` }],
    ["a ref that is not a string", { ...DEV, ref: 1 }],
    ["a repository without an owner", { ...DEV, repository: "sdk" }],
    ["a repository with three segments", { ...DEV, repository: "a/b/c" }],
    ["a long repository", { ...DEV, repository: `acme/${"a".repeat(136)}` }],
    ["a run id that is not decimal", { ...DEV, runId: "12a" }],
    ["a long run id", { ...DEV, runId: "1".repeat(21) }],
    ["a numeric run id", { ...DEV, runId: 12 }],
    ["an empty run attempt", { ...DEV, runAttempt: "" }],
    ["a negative run attempt", { ...DEV, runAttempt: "-1" }],
  ])("refuses %s", (_, value) => {
    const err = failureOf(() => parseDevField(value));
    expect(err.code).toBe("invalid_request");
    expect(err.status).toBe(400);
  });

  it("accepts the longest fields", () => {
    const ref = `refs/heads/${"a".repeat(244)}`;
    const repository = `acme/${"a".repeat(135)}`;
    const runId = "1".repeat(20);
    expect(parseDevField({ ...DEV, ref, repository, runId })).toEqual({
      ...DEV,
      ref,
      repository,
      runId,
    });
  });

  it("is part of the init body", () => {
    const file = { name: "a.tgz", size: 10, sha256: "a".repeat(64) };
    const body = { eco: "npm", name: "@acme/x", version: VERSION, files: [file], manifest: {} };
    expect(parseInitBody(body, 100)).not.toHaveProperty("dev");
    expect(parseInitBody({ ...body, dev: { ...DEV, extra: true } }, 100).dev).toEqual(DEV);
    expect(failureOf(() => parseInitBody({ ...body, dev: null }, 100)).code).toBe(
      "invalid_request",
    );
  });
});

describe("checkDevBuild", () => {
  const npm = adapter("npm");

  it("returns the parts of a dev build declared as one", () => {
    expect(checkDevBuild(npm, { version: VERSION, dev: DEV })).toEqual(parts(VERSION));
  });

  it("leaves other versions alone without `dev`", () => {
    expect(checkDevBuild(npm, { version: "1.4.3" })).toBeNull();
    expect(checkDevBuild(npm, { version: "1.4.3-alpha.0" })).toBeNull();
    // A reserved channel name does not make a dev build.
    expect(checkDevBuild(npm, { version: "1.4.3-alpha.0.latest.5.g3f2a1bc" })).toBeNull();
    expect(checkDevBuild(npm, { version: "1.4.3", append: true })).toBeNull();
  });

  it.each<[string, { version: string; dev?: DevPublish; append?: boolean }, RegExp]>([
    ["a dev build without `dev`", { version: VERSION }, /reserved for dev builds.*publish --dev/],
    ["an append to a dev build", { version: VERSION, append: true }, /reserved for dev builds/],
    ["`dev` with a release", { version: "1.4.3", dev: DEV }, /needs a dev build version/],
    ["`dev` with a prerelease", { version: "1.4.3-alpha.1", dev: DEV }, /needs a dev build/],
    ["another channel", { version: VERSION, dev: { ...DEV, channel: "pr-7" } }, /channel/],
    [
      "another commit",
      { version: VERSION, dev: { ...DEV, sha: "9c0ffee".padEnd(40, "0") } },
      /does not start with the commit/,
    ],
    ["`dev` with append", { version: VERSION, dev: DEV, append: true }, /cannot be appended/],
  ])("refuses %s", (_, input, message) => {
    const err = failureOf(() => checkDevBuild(npm, input));
    expect(err.code).toBe("invalid_request");
    expect(err.message).toMatch(message);
  });

  it("classifies a version by its stored form (nuget)", () => {
    const nuget = adapter("nuget");
    const spelled = "1.4.3-ALPHA.0.main.20261223101502.g3f2a1bc";
    expect(nuget.validateVersion(spelled)).toBe(true);
    expect(failureOf(() => checkDevBuild(nuget, { version: spelled })).message).toMatch(
      /reserved for dev builds/,
    );
    expect(failureOf(() => checkDevBuild(nuget, { version: `${VERSION}+meta` })).message).toMatch(
      /reserved for dev builds/,
    );
    // With `dev` the version is sent as it is stored.
    expect(failureOf(() => checkDevBuild(nuget, { version: spelled, dev: DEV })).message).toMatch(
      /needs a dev build version/,
    );
    expect(checkDevBuild(nuget, { version: VERSION, dev: DEV })).toEqual(parts(VERSION));
    expect(nuget.storedVersion?.(VERSION)).toBe(VERSION);
  });
});

describe("resolveBuild", () => {
  const run = (overrides: Partial<GithubRun> = {}): GithubRun => ({
    repository: "acme/sdk",
    ref: "refs/heads/main",
    sha: SHA,
    runId: "42",
    runAttempt: "1",
    event: "push",
    workflowRef: "acme/sdk/.github/workflows/ci.yml@refs/heads/main",
    ...overrides,
  });
  const sent: DevPublish = {
    ...DEV,
    ref: "refs/heads/elsewhere",
    repository: "evil/fork",
    runId: "7",
    runAttempt: "9",
  };

  it("takes what the client sent for a credential without claims, unverified", async () => {
    expect(await resolveBuild({}, sent, parts(VERSION))).toEqual({
      channel: "main",
      sha: SHA,
      number: "20261223101502",
      ref: "refs/heads/elsewhere",
      repository: "evil/fork",
      runId: "7",
      runAttempt: "9",
      verified: false,
    });
    expect(await resolveBuild({}, DEV, parts(VERSION))).toEqual({
      channel: "main",
      sha: SHA,
      number: "20261223101502",
      verified: false,
    });
  });

  it("takes the claims of a GitHub token and ignores what the client sent", async () => {
    expect(await resolveBuild({ github: run() }, sent, parts(VERSION))).toEqual({
      channel: "main",
      sha: SHA,
      number: "20261223101502",
      ref: "refs/heads/main",
      repository: "acme/sdk",
      runId: "42",
      runAttempt: "1",
      event: "push",
      verified: true,
    });
    const bare = { github: run({ runId: undefined, runAttempt: undefined, event: undefined }) };
    expect(await resolveBuild(bare, sent, parts(VERSION))).toEqual({
      channel: "main",
      sha: SHA,
      number: "20261223101502",
      ref: "refs/heads/main",
      repository: "acme/sdk",
      verified: true,
    });
  });

  it("derives the channel of a pull request and of a branch that is no channel", async () => {
    const pr = "1.4.3-alpha.0.pr-7.5.g3f2a1bc";
    const pull = { github: run({ ref: "refs/pull/7/merge" }) };
    expect((await resolveBuild(pull, { channel: "pr-7", sha: SHA }, parts(pr))).channel).toBe(
      "pr-7",
    );
    // A branch named like a pull request's channel gets a hashed one, never `pr-7`.
    const branch = { github: run({ ref: "refs/heads/pr-7" }) };
    const err = await failure(resolveBuild(branch, { channel: "pr-7", sha: SHA }, parts(pr)));
    expect(err.code).toBe("forbidden");
  });

  it.each<[string, Partial<GithubRun>, DevPublish]>([
    ["a pull request publishing into main", { ref: "refs/pull/7/merge" }, DEV],
    ["another branch", { ref: "refs/heads/release" }, DEV],
    ["a tag", { ref: "refs/tags/v1.4.3" }, DEV],
    ["no ref claim", { ref: undefined }, DEV],
    ["no sha claim", { sha: undefined }, DEV],
    ["another commit", { sha: "3f2a1bc".padEnd(40, "6") }, DEV],
  ])("refuses %s with 403", async (_, overrides, dev) => {
    const err = await failure(resolveBuild({ github: run(overrides) }, dev, parts(VERSION)));
    expect(err.code).toBe("forbidden");
    expect(err.status).toBe(403);
    expect(err.message).not.toContain(SHA);
  });
});

describe("publishing a dev build through init and commit", () => {
  let counter = 0;
  const unique = () => `@devpub/lib${(counter += 1)}`;
  const publisher = (github?: GithubRun): Identity => ({
    ...identityOf("ci-devpub", "publish", [
      { eco: "npm", package: "@devpub/*", versions: "*" },
      { eco: "npm", package: "@devpub/*", versions: "dev:*" },
      { eco: "composer", package: "devpub/*", versions: "*" },
      { eco: "composer", package: "devpub/*", versions: "dev:*" },
    ]),
    ...(github === undefined ? {} : { github }),
  });
  const bytes = new TextEncoder().encode("tarball");

  async function declaration(name: string, version: string, extra: Record<string, unknown> = {}) {
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    const sha256 = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
    return {
      body: {
        eco: "npm",
        name,
        version,
        files: [{ name: "lib.tgz", size: bytes.length, sha256 }],
        manifest: { name, version },
        ...extra,
      },
      sha256,
    };
  }

  async function start(identity: Identity, name: string, extra: Record<string, unknown>) {
    const { body, sha256 } = await declaration(name, VERSION, extra);
    const started = await init(env, identity, body, NOW);
    await env.R2_BUCKET.put(stagingKey(started.uploadId, "lib.tgz"), bytes, { sha256 });
    return started.uploadId;
  }

  it("stores the declaration and the provenance in staging and writes `build`", async () => {
    const name = unique();
    const dev = { ...DEV, ref: "refs/heads/main", repository: "acme/sdk", runId: "5" };
    const uploadId = await start(publisher(), name, { dev });
    const meta = await readStagingMeta(env, uploadId);
    expect(meta?.dev).toEqual(dev);
    expect(meta?.build).toEqual({ ...dev, number: "20261223101502", verified: false });
    await commit(env, publisher(), { uploadId }, NOW, BASE);
    const manifest = await readManifest(env, "npm", name, VERSION);
    expect(manifest?.build).toEqual(meta?.build);
    expect(manifest?.publishedBy).toBe("ci-devpub");
  });

  it("writes no `build` for a release", async () => {
    const name = unique();
    const { body, sha256 } = await declaration(name, "1.4.3");
    const started = await init(env, publisher(), body, NOW);
    expect(await readStagingMeta(env, started.uploadId)).not.toHaveProperty("build");
    await env.R2_BUCKET.put(stagingKey(started.uploadId, "lib.tgz"), bytes, { sha256 });
    await commit(env, publisher(), { uploadId: started.uploadId }, NOW, BASE);
    expect(await readManifest(env, "npm", name, "1.4.3")).not.toHaveProperty("build");
  });

  it("refuses a dev build without `dev`, and `dev` for another version", async () => {
    const name = unique();
    const plain = await declaration(name, VERSION);
    expect((await failure(init(env, publisher(), plain.body, NOW))).code).toBe("invalid_request");
    const wrong = await declaration(name, "1.4.3", { dev: DEV });
    expect((await failure(init(env, publisher(), wrong.body, NOW))).code).toBe("invalid_request");
  });

  it("answers composer's own invalid version, with or without `dev`", async () => {
    const body = (extra: Record<string, unknown>) => ({
      eco: "composer",
      name: "devpub/lib",
      version: VERSION,
      files: [{ name: "lib.zip", size: 4, sha256: "a".repeat(64) }],
      manifest: { name: "devpub/lib", type: "library" },
      ...extra,
    });
    for (const extra of [{}, { dev: DEV }]) {
      const err = await failure(init(env, publisher(), body(extra), NOW));
      expect(err.code).toBe("invalid_request");
      expect(err.message).toBe("Invalid composer version.");
    }
  });

  it("holds the caller of commit to the channel rule and keeps the provenance of init", async () => {
    const claims: GithubRun = {
      repository: "acme/sdk",
      ref: "refs/heads/main",
      sha: SHA,
      runId: "42",
      event: "push",
    };
    const name = unique();
    const uploadId = await start(publisher(claims), name, { dev: DEV });
    const meta = await readStagingMeta(env, uploadId);
    expect(meta?.build?.verified).toBe(true);

    const pull = publisher({ ...claims, ref: "refs/pull/7/merge" });
    expect((await failure(commit(env, pull, { uploadId }, NOW, BASE))).code).toBe("forbidden");
    const other = publisher({ ...claims, sha: "3f2a1bc".padEnd(40, "6") });
    expect((await failure(commit(env, other, { uploadId }, NOW, BASE))).code).toBe("forbidden");
    expect(await readManifest(env, "npm", name, VERSION)).toBeNull();

    // A later token of the same run (another run id here) commits; the manifest says what
    // `init` verified.
    await commit(env, publisher({ ...claims, runId: "43" }), { uploadId }, NOW, BASE);
    expect((await readManifest(env, "npm", name, VERSION))?.build).toEqual({
      channel: "main",
      sha: SHA,
      number: "20261223101502",
      ref: "refs/heads/main",
      repository: "acme/sdk",
      runId: "42",
      event: "push",
      verified: true,
    });
  });

  it("does not turn an unverified declaration into a verified build at commit", async () => {
    const name = unique();
    const uploadId = await start(publisher(), name, { dev: { ...DEV, repository: "evil/fork" } });
    const claims: GithubRun = { repository: "acme/sdk", ref: "refs/heads/main", sha: SHA };
    await commit(env, publisher(claims), { uploadId }, NOW, BASE);
    expect((await readManifest(env, "npm", name, VERSION))?.build).toEqual({
      channel: "main",
      sha: SHA,
      number: "20261223101502",
      repository: "evil/fork",
      verified: false,
    });
  });

  it("refuses a staged dev build whose declaration lost its `dev` field", async () => {
    const name = unique();
    const uploadId = await start(publisher(), name, { dev: DEV });
    const key = stagingKey(uploadId, "meta.json");
    const stored = (await (await env.R2_BUCKET.get(key))?.json()) as Record<string, unknown>;
    delete stored.dev;
    delete stored.build;
    await env.R2_BUCKET.put(key, JSON.stringify(stored));
    const err = await failure(commit(env, publisher(), { uploadId }, NOW, BASE));
    expect(err.code).toBe("invalid_request");
    // Half of the pair is a damaged declaration: the upload is unknown.
    await env.R2_BUCKET.put(key, JSON.stringify({ ...stored, dev: DEV }));
    expect((await failure(commit(env, publisher(), { uploadId }, NOW, BASE))).code).toBe(
      "not_found",
    );
  });

  it("a resumed commit leaves the same `build`", async () => {
    const name = unique();
    const claims: GithubRun = { repository: "acme/sdk", ref: "refs/heads/main", sha: SHA };
    const uploadId = await start(publisher(claims), name, { dev: DEV });
    // The manifest and the files are stored; the rebuild of the index fails.
    let failed = false;
    const bucket = new Proxy(env.R2_BUCKET, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target) as unknown;
        if (typeof value !== "function") return value;
        const call = (value as (...a: unknown[]) => unknown).bind(target);
        if (prop !== "put") return call;
        return async (key: string, ...rest: unknown[]) => {
          if (key.startsWith("npm/index/") && !failed) {
            failed = true;
            throw new Error("R2 down");
          }
          return call(key, ...rest);
        };
      },
    });
    const flaky = { ...env, R2_BUCKET: bucket };
    await expect(commit(flaky, publisher(claims), { uploadId }, NOW, BASE)).rejects.toThrow(
      "R2 down",
    );
    expect((await readStagingResult(env, uploadId))?.settled).toBe(false);
    const before = await readManifest(env, "npm", name, VERSION);
    expect(before?.build).toMatchObject({ verified: true, ref: "refs/heads/main" });

    // The retry comes with a key of the same credential: nothing about the build changes.
    const retry = await commit(env, publisher(), { uploadId }, T1, BASE);
    expect(retry.version).toBe(VERSION);
    expect((await readStagingResult(env, uploadId))?.settled).toBeUndefined();
    const after = await readManifest(env, "npm", name, VERSION);
    expect(after?.build).toEqual(before?.build);
    expect(after?.published).toBe(before?.published);
  });
});
