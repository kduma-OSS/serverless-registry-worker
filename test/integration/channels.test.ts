import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import {
  channelsKey,
  readChannelOverrides,
  readManifest,
  stagingKey,
} from "../../src/core/storage";
import { call, credential, sha256Hex, type ErrorBody, type InitResult } from "./helpers";

interface PackageDoc {
  latest: string | null;
  versions: Record<string, { files: { name: string }[] }>;
}

const NAME = "acme/chan";
const PATH = "/generic/acme%2Fchan";

let admin: string;
let ci: string;
let stable: string;
let beta: string;
let everything: string;

async function publish(version: string, channel?: string, token = ci): Promise<Response> {
  const bytes = new TextEncoder().encode(`content ${version}`);
  const sha256 = await sha256Hex(bytes);
  const init = await call("POST", "/api/v1/publish/init", {
    token,
    body: {
      eco: "generic",
      name: NAME,
      version,
      files: [{ name: "a.bin", size: bytes.length, sha256 }],
      manifest: {},
      ...(channel === undefined ? {} : { channel }),
    },
  });
  if (init.status !== 200) return init;
  const { uploadId } = await init.json<InitResult>();
  await env.R2_BUCKET.put(stagingKey(uploadId, "a.bin"), bytes, { sha256 });
  return call("POST", "/api/v1/publish/commit", { token, body: { uploadId } });
}

async function versionsSeenBy(token: string): Promise<string[]> {
  const res = await call("GET", PATH, { token });
  expect(res.status).toBe(200);
  return Object.keys((await res.json<PackageDoc>()).versions).sort();
}

beforeAll(async () => {
  admin = await credential("chan-admin", "admin");
  ci = await credential("chan-ci", "publish", [
    { eco: "generic", package: "acme/*", versions: "*" },
  ]);
  stable = await credential("chan-stable", "read", [
    { eco: "generic", package: "acme/*", versions: "*" },
  ]);
  beta = await credential("chan-beta", "read", [
    { eco: "generic", package: "acme/*", versions: "*", channels: ["stable", "beta"] },
  ]);
  everything = await credential("chan-all", "read", [
    { eco: "generic", package: "acme/*", versions: "*", channels: ["*"] },
  ]);
  expect((await publish("1.0.0")).status).toBe(201);
  expect((await publish("2.0.0-beta.3")).status).toBe(201);
  expect((await publish("2.0.0-rc.1")).status).toBe(201);
  expect((await publish("1.1.0", "lts")).status).toBe(201);
});

describe("release channels", () => {
  it("store the derived channel in the manifest and only the differing ones as overrides", async () => {
    expect((await readManifest(env, "generic", NAME, "1.0.0"))?.channel).toBe("stable");
    expect((await readManifest(env, "generic", NAME, "2.0.0-beta.3"))?.channel).toBe("beta");
    expect((await readManifest(env, "generic", NAME, "1.1.0"))?.channel).toBe("lts");
    expect((await readChannelOverrides(env, "generic"))[NAME]).toEqual({ "1.1.0": "lts" });
    expect(await env.R2_BUCKET.head(channelsKey("generic"))).not.toBeNull();
  });

  it("refuse a malformed channel", async () => {
    const res = await publish("3.0.0", "Not A Slug");
    expect(res.status).toBe(400);
    expect((await res.json<ErrorBody>()).error).toBe("invalid_request");
  });

  it("list only the granted channels in the feed", async () => {
    expect(await versionsSeenBy(stable)).toEqual(["1.0.0"]);
    expect(await versionsSeenBy(beta)).toEqual(["1.0.0", "2.0.0-beta.3"]);
    expect(await versionsSeenBy(everything)).toEqual([
      "1.0.0",
      "1.1.0",
      "2.0.0-beta.3",
      "2.0.0-rc.1",
    ]);
    expect(await versionsSeenBy(admin)).toHaveLength(4);
  });

  it("answer 404 for the files and metadata of a version outside the channels", async () => {
    expect((await call("GET", `${PATH}/1.0.0/a.bin`, { token: stable })).status).toBe(302);
    expect((await call("GET", `${PATH}/2.0.0-beta.3/a.bin`, { token: stable })).status).toBe(404);
    expect((await call("GET", `${PATH}/2.0.0-beta.3`, { token: stable })).status).toBe(404);
    expect((await call("GET", `${PATH}/2.0.0-beta.3/a.bin`, { token: beta })).status).toBe(302);
    expect((await call("GET", `${PATH}/1.1.0/a.bin`, { token: beta })).status).toBe(404);
    expect((await call("GET", `${PATH}/1.1.0/a.bin`, { token: everything })).status).toBe(302);
  });

  it("show every version to the publisher's own yank view but not to a stable reader in the API", async () => {
    const res = await call("GET", `/api/v1/packages/generic/${encodeURIComponent(NAME)}`, {
      token: stable,
    });
    const view = await res.json<{ versions: { version: string; channel: string }[] }>();
    expect(view.versions.map((v) => [v.version, v.channel])).toEqual([["1.0.0", "stable"]]);
    const all = await call("GET", `/api/v1/packages/generic/${encodeURIComponent(NAME)}`, {
      token: admin,
    });
    const full = await all.json<{ versions: { version: string; channel: string }[] }>();
    expect(full.versions.map((v) => v.channel).sort()).toEqual(["beta", "lts", "rc", "stable"]);
  });

  it("forget the override when the version is deleted", async () => {
    await publish("9.0.0", "canary");
    expect((await readChannelOverrides(env, "generic"))[NAME]?.["9.0.0"]).toBe("canary");
    const res = await call("DELETE", `/api/v1/packages/generic/${encodeURIComponent(NAME)}/9.0.0`, {
      token: admin,
    });
    expect(res.status).toBe(200);
    expect((await readChannelOverrides(env, "generic"))[NAME]?.["9.0.0"]).toBeUndefined();
  });
});
