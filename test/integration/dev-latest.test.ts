import { beforeAll, describe, expect, it } from "vitest";
import { parseDevVersion } from "../../src/core/devbuild";
import type { Grant } from "../../src/core/grants";
import { call, credential, expectReadRedirect, publishFiles, type ErrorBody } from "./helpers";

// A dev build is never what a client gets without asking for one (docs/spec.md, "Dev builds").
// The tests of this file run in order: each one publishes on top of the previous ones.

const SDK = "@devl/sdk";
const SDK_PATH = "/npm/@devl%2fsdk";
const TOOL = "devl/tool";
const TOOL_PATH = "/generic/devl%2Ftool";
const MAIN_1 = "1.4.3-alpha.0.main.20261223101502.g3f2a1bc";
const MAIN_2 = "1.4.3-alpha.0.main.20261223111502.g0a1b2c3";
const PR_7 = "1.4.3-alpha.0.pr-7.20261223121502.g9c0ffee";

interface Packument {
  "dist-tags": Record<string, string>;
  versions: Record<string, unknown>;
  time: Record<string, string>;
}

interface VersionDoc {
  version: string;
  build?: { channel: string; sha: string; number: string; verified: boolean };
}

const grant = (eco: Grant["eco"], pkg: string, versions: string): Grant => ({
  eco,
  package: pkg,
  versions,
});

function publish(
  eco: "npm" | "generic",
  version: string,
  extra: Record<string, unknown> = {},
): Promise<Response> {
  const dev = parseDevVersion(version);
  const npm = eco === "npm";
  return publishFiles(
    ci,
    {
      eco,
      name: npm ? SDK : TOOL,
      version,
      manifest: npm ? { name: SDK, version, main: "index.js" } : { notes: version },
      ...(dev === null ? {} : { dev: { channel: dev.channel, sha: dev.sha.padEnd(40, "0") } }),
      ...extra,
    },
    [
      {
        name: npm ? `sdk-${version}.tgz` : "tool.bin",
        bytes: new TextEncoder().encode(`${eco} ${version}`),
      },
    ],
  );
}

async function text(path: string, token: string): Promise<string> {
  const res = await call("GET", path, { token });
  expect(res.status).toBe(200);
  return res.text();
}

async function statusOf(path: string, token: string): Promise<number> {
  const res = await call("GET", path, { token });
  await res.arrayBuffer();
  return res.status;
}

const tags = async (token: string): Promise<Record<string, string>> =>
  (JSON.parse(await text(SDK_PATH, token)) as Packument)["dist-tags"];

let admin: string;
let ci: string;
let star: string;
let both: string;
let mainOnly: string;

beforeAll(async () => {
  admin = await credential("devl-admin", "admin");
  ci = await credential("devl-ci", "publish", [
    grant("npm", "@devl/*", "*"),
    grant("npm", "@devl/*", "dev:*"),
    grant("generic", "devl/*", "*"),
    grant("generic", "devl/*", "dev:*"),
  ]);
  const read = (versions: string[]) =>
    versions.flatMap((v) => [grant("npm", SDK, v), grant("generic", TOOL, v)]);
  star = await credential("devl-star", "read", read(["*"]));
  both = await credential("devl-both", "read", read(["*", "dev:*"]));
  mainOnly = await credential("devl-main", "read", read(["dev:main"]));
});

describe("npm dist-tags", () => {
  let before: string;

  it("refuses a tag for a dev build and a dev-<channel> tag for anything else", async () => {
    expect((await publish("npm", "1.4.2")).status).toBe(201);
    expect((await publish("npm", "1.4.3-alpha.1")).status).toBe(201);
    before = await text(SDK_PATH, star);

    const tagged = await publish("npm", MAIN_1, { tag: "latest" });
    expect(tagged.status).toBe(400);
    expect((await tagged.json<ErrorBody>()).message).toContain("dev-<channel>");
    const squatted = await publish("npm", "1.4.3", { tag: "dev-main" });
    expect(squatted.status).toBe(400);
    expect((await squatted.json<ErrorBody>()).error).toBe("invalid_request");
  });

  it("points dev-<channel> at the build and leaves latest and next alone", async () => {
    expect((await publish("npm", MAIN_1)).status).toBe(201);
    expect((await publish("npm", PR_7)).status).toBe(201);
    expect(await tags(both)).toEqual({
      "dev-main": MAIN_1,
      "dev-pr-7": PR_7,
      latest: "1.4.2",
      next: "1.4.3-alpha.1",
    });
    const entry = await call("GET", `${SDK_PATH}/dev-main`, { token: both });
    expect(entry.status).toBe(200);
    expect((await entry.json<{ version: string }>()).version).toBe(MAIN_1);
  });

  it("moves the tag with the next build of the channel and back when it is yanked", async () => {
    expect((await publish("npm", MAIN_2)).status).toBe(201);
    expect((await tags(both))["dev-main"]).toBe(MAIN_2);
    expect((await tags(both))["dev-pr-7"]).toBe(PR_7);
    const path = `/api/v1/packages/npm/${encodeURIComponent(SDK)}/${MAIN_2}`;
    expect(await statusOf(`${SDK_PATH}/dev-main`, both)).toBe(200);
    const yank = await call("POST", `${path}/yank`, { token: admin });
    expect(yank.status).toBe(200);
    await yank.arrayBuffer();
    expect((await tags(both))["dev-main"]).toBe(MAIN_1);
    const unyank = await call("POST", `${path}/unyank`, { token: admin });
    expect(unyank.status).toBe(200);
    await unyank.arrayBuffer();
    expect((await tags(both))["dev-main"]).toBe(MAIN_2);
  });

  it("does not change the packument of a `*` reader", async () => {
    expect(await text(SDK_PATH, star)).toBe(before);
    expect(await statusOf(`${SDK_PATH}/dev-main`, star)).toBe(404);
  });

  it("gives a reader of one dev channel that channel's tag and nothing else", async () => {
    const body = JSON.parse(await text(SDK_PATH, mainOnly)) as Packument;
    expect(body["dist-tags"]).toEqual({ "dev-main": MAIN_2 });
    expect(Object.keys(body.versions)).toEqual([MAIN_1, MAIN_2]);
    expect(await statusOf(`${SDK_PATH}/latest`, mainOnly)).toBe(404);
    expect(await statusOf(`${SDK_PATH}/dev-pr-7`, mainOnly)).toBe(404);
  });
});

describe("generic feed", () => {
  let before: string;
  let beforeLatest: string;

  it("keeps latest on the release and selects a dev channel on request", async () => {
    expect((await publish("generic", "1.0.0")).status).toBe(201);
    before = await text(TOOL_PATH, star);
    beforeLatest = await text(`${TOOL_PATH}/latest?channel=prerelease`, star);
    for (const version of [MAIN_1, PR_7, MAIN_2]) {
      expect((await publish("generic", version)).status).toBe(201);
    }
    const latest = JSON.parse(await text(`${TOOL_PATH}/latest`, both)) as VersionDoc;
    expect(latest.version).toBe("1.0.0");
    expect(latest).not.toHaveProperty("build");
    const pre = JSON.parse(
      await text(`${TOOL_PATH}/latest?channel=prerelease`, both),
    ) as VersionDoc;
    expect(pre.version).toBe("1.0.0");
    const main = JSON.parse(await text(`${TOOL_PATH}/latest?channel=main`, both)) as VersionDoc;
    expect(main.version).toBe(MAIN_2);
    expect(main.build).toEqual({
      channel: "main",
      sha: "0a1b2c3".padEnd(40, "0"),
      number: "20261223111502",
      verified: false,
    });
    const feed = JSON.parse(await text(TOOL_PATH, both)) as {
      latest: string;
      versions: Record<string, VersionDoc>;
    };
    expect(feed.latest).toBe("1.0.0");
    expect(feed.versions[PR_7]?.build?.channel).toBe("pr-7");
    expect(await statusOf(`${TOOL_PATH}/latest?channel=nightly`, both)).toBe(404);
    expect(await statusOf(`${TOOL_PATH}/latest?channel=Main`, both)).toBe(400);
    expect(await statusOf(`${TOOL_PATH}/latest?channel=main&version=%5E1`, both)).toBe(400);
  });

  it("redirects the download of a dev channel's newest build", async () => {
    const res = await call("GET", `${TOOL_PATH}/latest/-/download?channel=main`, { token: both });
    expect(res.headers.get("x-resolved-version")).toBe(MAIN_2);
    expect(res.headers.get("location")).toContain(encodeURIComponent(MAIN_2));
    await expectReadRedirect(res, "GET");
    const release = await call("GET", `${TOOL_PATH}/latest/-/download`, { token: both });
    expect(release.status).toBe(302);
    expect(release.headers.get("x-resolved-version")).toBe("1.0.0");
    expect(await statusOf(`${TOOL_PATH}/latest/-/download?channel=main`, star)).toBe(404);
    expect(await statusOf(`${TOOL_PATH}/latest/-/download?channel=pr-7`, mainOnly)).toBe(404);
  });

  it("does not change the feed of a `*` reader", async () => {
    expect(await text(TOOL_PATH, star)).toBe(before);
    expect(await text(`${TOOL_PATH}/latest?channel=prerelease`, star)).toBe(beforeLatest);
    expect(await statusOf(`${TOOL_PATH}/latest?channel=main`, star)).toBe(404);
  });

  it("gives a reader of one dev channel no latest but the channel", async () => {
    expect(await statusOf(`${TOOL_PATH}/latest`, mainOnly)).toBe(404);
    expect(await statusOf(`${TOOL_PATH}/latest?channel=prerelease`, mainOnly)).toBe(404);
    const main = JSON.parse(await text(`${TOOL_PATH}/latest?channel=main`, mainOnly)) as VersionDoc;
    expect(main.version).toBe(MAIN_2);
    const listing = JSON.parse(await text("/generic/", mainOnly)) as {
      packages: { name: string; latest: string | null }[];
    };
    expect(listing.packages).toEqual([{ name: TOOL, latest: null }]);
  });
});
