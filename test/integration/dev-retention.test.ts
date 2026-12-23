import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { parseDevVersion } from "../../src/core/devbuild";
import { REPAIR_PREFIX } from "../../src/core/settle";
import {
  encodePackageName,
  packagePrefix,
  readDepsGraph,
  readManifest,
  readPackagesMeta,
  stagingKey,
} from "../../src/core/storage";
import worker from "../../src/index";
import { ORIGIN, credential, sha256Hex, type InitResult } from "./helpers";

// The retention of dev builds (docs/spec.md "Dev builds", docs/api.md 6.5): the commit of a dev
// build deletes the dev builds of the package older than `DEV_RETENTION_DAYS`, except the one
// each dev channel resolves to. The clock is a fake `Date`: the Worker stamps `published` and
// measures the age with it.

const T0 = new Date("2026-12-01T10:00:00Z");
const DAY = 24 * 60 * 60 * 1000;

type Eco = "npm" | "generic";
type TestEnv = typeof env & { DEV_RETENTION_DAYS?: string };

const dev = (channel: string, number: number, base = "1.0.1") =>
  `${base}-alpha.0.${channel}.${number}.g${"abc".padEnd(7, String(number % 10))}`;

function call(
  method: string,
  path: string,
  token: string,
  body?: unknown,
  bindings: TestEnv = env,
): Promise<Response> {
  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  if (body !== undefined) headers["content-type"] = "application/json";
  const request = new Request(`${ORIGIN}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "manual",
  });
  // A test request carries no `cf` properties; the handler does not read them.
  const incoming = request as Parameters<typeof worker.fetch>[0];
  return worker.fetch(incoming, { ...bindings, PUBLIC_URL: ORIGIN }, createExecutionContext());
}

const fileOf = (eco: Eco, name: string, version: string) =>
  eco === "npm" ? `${name.slice(name.indexOf("/") + 1)}-${version}.tgz` : "tool.bin";

async function publish(
  token: string,
  eco: Eco,
  name: string,
  version: string,
  bindings: TestEnv = env,
): Promise<number> {
  const file = fileOf(eco, name, version);
  const bytes = new TextEncoder().encode(`${name}@${version}`);
  const sha256 = await sha256Hex(bytes);
  const parts = parseDevVersion(version);
  const init = await call(
    "POST",
    "/api/v1/publish/init",
    token,
    {
      eco,
      name,
      version,
      files: [{ name: file, size: bytes.length, sha256 }],
      manifest: eco === "npm" ? { name, version, dependencies: { "@ret/dep": `^${version}` } } : {},
      ...(parts === null
        ? {}
        : { dev: { channel: parts.channel, sha: parts.sha.padEnd(40, "0") } }),
    },
    bindings,
  );
  if (init.status !== 200) {
    await init.arrayBuffer();
    return init.status;
  }
  const { uploadId } = await init.json<InitResult>();
  await env.R2_BUCKET.put(stagingKey(uploadId, file), bytes, { sha256 });
  const res = await call("POST", "/api/v1/publish/commit", token, { uploadId }, bindings);
  await res.arrayBuffer();
  return res.status;
}

interface Packument {
  "dist-tags": Record<string, string>;
  versions: Record<string, unknown>;
}

async function packument(name: string): Promise<Packument> {
  const res = await call("GET", `/npm/${name.replace("/", "%2f")}`, admin);
  expect(res.status).toBe(200);
  return res.json<Packument>();
}

async function tarball(name: string, version: string): Promise<number> {
  const res = await call("GET", `/npm/${name}/-/${fileOf("npm", name, version)}`, admin);
  await res.arrayBuffer();
  return res.status;
}

async function generic(path: string): Promise<{ status: number; version?: string }> {
  const res = await call("GET", `/generic/${path}`, admin);
  if (res.status !== 200) {
    await res.arrayBuffer();
    return { status: res.status };
  }
  const body = await res.json<{ version?: string }>();
  return { status: 200, ...(body.version === undefined ? {} : { version: body.version }) };
}

/** The versions that have a manifest, sorted as text. */
async function stored(eco: Eco, name: string, versions: string[]): Promise<string[]> {
  const found: string[] = [];
  for (const version of versions) {
    if ((await readManifest(env, eco, name, version)) !== null) found.push(version);
  }
  return found.sort();
}

async function markers(eco: Eco, name: string): Promise<number> {
  const prefix = `${REPAIR_PREFIX}${eco}/${encodePackageName(name)}/`;
  return (await env.R2_BUCKET.list({ prefix })).objects.length;
}

/** What is derived from the manifests agrees on these versions (given sorted as text). */
async function expectDerived(name: string, versions: string[]): Promise<void> {
  expect(Object.keys((await packument(name)).versions).sort()).toEqual(versions);
  expect(Object.keys((await readDepsGraph(env, "npm"))[name] ?? {}).sort()).toEqual(versions);
  const entry = (await readPackagesMeta(env)).npm[name];
  expect([...(entry?.names ?? [])].sort()).toEqual(versions);
  expect(entry?.names?.length).toBe(entry?.versions);
}

let admin = "";
let ci = "";

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
  admin = await credential("ret-admin", "admin");
  ci = await credential("ret-ci", "publish", [
    { eco: "npm", package: "@ret/*", versions: "*" },
    { eco: "npm", package: "@ret/*", versions: "dev:*" },
    { eco: "generic", package: "ret/*", versions: "*" },
    { eco: "generic", package: "ret/*", versions: "dev:*" },
  ]);
});

afterAll(() => {
  vi.useRealTimers();
});

describe("the retention of dev builds", () => {
  const SDK = "@ret/sdk";
  const MAIN_1 = dev("main", 1);
  const MAIN_2 = dev("main", 2);
  const MAIN_3 = dev("main", 3);
  const MAIN_4 = dev("main", 4);
  const PR_1 = dev("pr-7", 1, "0.0.0");
  const PR_2 = dev("pr-7", 2, "0.0.0");
  const PR8_1 = dev("pr-8", 1, "0.0.0");
  const PR8_2 = dev("pr-8", 2, "0.0.0");
  const OLD = [MAIN_1, MAIN_2, PR_1, PR_2, PR8_1, PR8_2];

  it("keeps every build while none is older than the retention", async () => {
    vi.setSystemTime(T0);
    expect(await publish(ci, "npm", SDK, "1.0.0")).toBe(201);
    for (const version of OLD) expect(await publish(ci, "npm", SDK, version)).toBe(201);
    // Every build of `pr-8` is yanked: the channel resolves to nothing, its newest build stays.
    for (const version of [PR8_1, PR8_2]) {
      const res = await call(
        "POST",
        `/api/v1/packages/npm/${encodeURIComponent(SDK)}/${version}/yank`,
        admin,
      );
      expect(res.status).toBe(200);
      await res.arrayBuffer();
    }
    // Exactly seven days later nothing has expired yet.
    vi.setSystemTime(new Date(T0.getTime() + 7 * DAY));
    expect(await publish(ci, "npm", SDK, MAIN_3)).toBe(201);
    expect(await stored("npm", SDK, OLD)).toEqual([...OLD].sort());
    expect((await packument(SDK))["dist-tags"]["dev-main"]).toBe(MAIN_3);
  });

  it("is not run by the publication of a release", async () => {
    vi.setSystemTime(new Date(T0.getTime() + 8 * DAY));
    expect(await publish(ci, "npm", SDK, "1.1.0")).toBe(201);
    expect(await stored("npm", SDK, OLD)).toEqual([...OLD].sort());
    expect(await tarball(SDK, MAIN_1)).toBe(302);
  });

  it("deletes the expired builds of every dev channel when a dev build is published", async () => {
    vi.setSystemTime(new Date(T0.getTime() + 8 * DAY + 60_000));
    expect(await publish(ci, "npm", SDK, MAIN_4)).toBe(201);

    // `main`: the old builds are gone, the one of the day before is not old yet. `pr-7` keeps
    // its newest build although it is as old, `pr-8` its newest yanked one.
    expect(await stored("npm", SDK, [...OLD, MAIN_3, MAIN_4])).toEqual(
      [MAIN_3, MAIN_4, PR_2, PR8_2].sort(),
    );
    const body = await packument(SDK);
    expect(Object.keys(body.versions).sort()).toEqual(
      ["1.0.0", "1.1.0", MAIN_3, MAIN_4, PR_2].sort(),
    );
    expect(body["dist-tags"]).toMatchObject({
      latest: "1.1.0",
      "dev-main": MAIN_4,
      "dev-pr-7": PR_2,
    });
    expect(body["dist-tags"]).not.toHaveProperty("dev-pr-8");
    for (const version of [MAIN_1, MAIN_2, PR_1, PR8_1]) {
      expect(await tarball(SDK, version)).toBe(404);
      expect(
        await env.R2_BUCKET.list({ prefix: `${packagePrefix("npm", SDK)}${version}/` }),
      ).toMatchObject({ objects: [] });
    }
    for (const version of ["1.0.0", "1.1.0", MAIN_3, MAIN_4, PR_2]) {
      expect(await tarball(SDK, version)).toBe(302);
    }

    // The yanked build that stays is in the graph and the meta entry, as any yanked version.
    const all = ["1.0.0", "1.1.0", MAIN_3, MAIN_4, PR_2, PR8_2].sort();
    expect(Object.keys((await readDepsGraph(env, "npm"))[SDK] ?? {}).sort()).toEqual(all);
    const entry = (await readPackagesMeta(env)).npm[SDK];
    expect([...(entry?.names ?? [])].sort()).toEqual(all);
    expect(entry?.names?.length).toBe(entry?.versions);
    expect(entry?.updated).toBe("2026-12-09T10:01:00Z");
    expect(await markers("npm", SDK)).toBe(0);
  });

  it("lets an expired build be published again", async () => {
    expect(await publish(ci, "npm", SDK, MAIN_1)).toBe(201);
    // It is new again, and the commit found nothing else to delete.
    expect(await stored("npm", SDK, [MAIN_1, MAIN_3, MAIN_4])).toEqual(
      [MAIN_1, MAIN_3, MAIN_4].sort(),
    );
    expect((await packument(SDK))["dist-tags"]["dev-main"]).toBe(MAIN_4);
  });

  it("works the same in the generic feed", async () => {
    const tool = "ret/tool";
    const path = encodeURIComponent(tool);
    vi.setSystemTime(T0);
    expect(await publish(ci, "generic", tool, "1.0.0")).toBe(201);
    for (const version of [MAIN_1, MAIN_2, PR_1]) {
      expect(await publish(ci, "generic", tool, version)).toBe(201);
    }
    expect(await generic(`${path}/latest?channel=main`)).toEqual({ status: 200, version: MAIN_2 });

    vi.setSystemTime(new Date(T0.getTime() + 30 * DAY));
    expect(await publish(ci, "generic", tool, MAIN_3)).toBe(201);
    expect(await stored("generic", tool, ["1.0.0", MAIN_1, MAIN_2, MAIN_3, PR_1])).toEqual(
      ["1.0.0", MAIN_3, PR_1].sort(),
    );
    for (const version of [MAIN_1, MAIN_2]) {
      expect((await generic(`${path}/${version}`)).status).toBe(404);
      const file = await call("GET", `/generic/${path}/${version}/tool.bin`, admin);
      await file.arrayBuffer();
      expect(file.status).toBe(404);
    }
    expect(await generic(`${path}/latest?channel=main`)).toEqual({ status: 200, version: MAIN_3 });
    expect(await generic(`${path}/latest?channel=pr-7`)).toEqual({ status: 200, version: PR_1 });
    expect(await generic(`${path}/latest`)).toEqual({ status: 200, version: "1.0.0" });
    const entry = (await readPackagesMeta(env)).generic[tool];
    expect([...(entry?.names ?? [])].sort()).toEqual(["1.0.0", MAIN_3, PR_1].sort());
    expect(entry?.versions).toBe(3);
  });

  it("deletes nothing with DEV_RETENTION_DAYS=0", async () => {
    const name = "@ret/kept";
    const off: TestEnv = { ...env, DEV_RETENTION_DAYS: "0" };
    vi.setSystemTime(T0);
    for (const version of [MAIN_1, MAIN_2, PR_1]) {
      expect(await publish(ci, "npm", name, version, off)).toBe(201);
    }
    vi.setSystemTime(new Date(T0.getTime() + 400 * DAY));
    expect(await publish(ci, "npm", name, MAIN_3, off)).toBe(201);
    await expectDerived(name, [MAIN_1, MAIN_2, MAIN_3, PR_1].sort());
    expect(await tarball(name, MAIN_1)).toBe(302);
  });

  it("takes the number of days from DEV_RETENTION_DAYS", async () => {
    const name = "@ret/short";
    const oneDay: TestEnv = { ...env, DEV_RETENTION_DAYS: "1" };
    vi.setSystemTime(T0);
    for (const version of [MAIN_1, PR_1]) {
      expect(await publish(ci, "npm", name, version, oneDay)).toBe(201);
    }
    vi.setSystemTime(new Date(T0.getTime() + DAY));
    expect(await publish(ci, "npm", name, MAIN_2, oneDay)).toBe(201);
    await expectDerived(name, [MAIN_1, MAIN_2, PR_1].sort());
    vi.setSystemTime(new Date(T0.getTime() + DAY + 1000));
    expect(await publish(ci, "npm", name, MAIN_3, oneDay)).toBe(201);
    await expectDerived(name, [MAIN_2, MAIN_3, PR_1].sort());
  });

  it("publishes although the expired builds cannot be deleted, and leaves a repair marker", async () => {
    const name = "@ret/flaky";
    vi.setSystemTime(T0);
    for (const version of [MAIN_1, MAIN_2, PR_1]) {
      expect(await publish(ci, "npm", name, version)).toBe(201);
    }
    expect(await markers("npm", name)).toBe(0);

    // Deleting the objects of a version of this package fails; everything else works.
    const prefix = packagePrefix("npm", name);
    let refused = 0;
    const bucket = new Proxy(env.R2_BUCKET, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target) as unknown;
        if (typeof value !== "function") return value;
        const forward = (value as (...a: unknown[]) => unknown).bind(target);
        if (prop !== "delete") return forward;
        return async (keys: string | string[]) => {
          if ([keys].flat().some((k) => k.startsWith(prefix))) {
            refused += 1;
            throw new Error("R2 down");
          }
          return forward(keys);
        };
      },
    });
    vi.setSystemTime(new Date(T0.getTime() + 8 * DAY));
    expect(await publish(ci, "npm", name, MAIN_3, { ...env, R2_BUCKET: bucket })).toBe(201);
    expect(refused).toBe(1);

    // The new build is published and indexed; the old ones are still there, with a marker.
    await expectDerived(name, [MAIN_1, MAIN_2, MAIN_3, PR_1].sort());
    expect((await packument(name))["dist-tags"]["dev-main"]).toBe(MAIN_3);
    expect(await markers("npm", name)).toBeGreaterThanOrEqual(1);

    // The next dev build of the package deletes them.
    expect(await publish(ci, "npm", name, MAIN_4)).toBe(201);
    await expectDerived(name, [MAIN_3, MAIN_4, PR_1].sort());
  });
});
