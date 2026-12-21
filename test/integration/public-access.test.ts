import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { createSession } from "../../src/core/auth";
import { clearBucketCache, INSTALLATION_ID_KEY } from "../../src/core/bucket";
import { PUBLIC_ACCESS_KEY } from "../../src/core/public";
import { call, credential, publishComposer, type ErrorBody } from "./helpers";

interface PublicAccess {
  grants: { eco: string; package: string; versions: string; transitive: boolean }[];
  dependencies: {
    eco: string;
    name: string;
    constraints: string[];
    versions: string[];
    missing: string[];
  }[];
}

let admin: string;
let reader: string;

async function put(grants: unknown): Promise<Response> {
  return call("PUT", "/api/v2/public-access", { token: admin, body: { grants } });
}

async function view(): Promise<PublicAccess> {
  const res = await call("GET", "/api/v2/public-access", { token: admin });
  expect(res.status).toBe(200);
  return res.json<PublicAccess>();
}

beforeAll(async () => {
  admin = await credential("public-admin", "admin");
  reader = await credential("public-reader", "read", [
    { eco: "composer", package: "acme/*", versions: "*" },
  ]);
  const ci = await credential("public-ci", "publish", [
    { eco: "composer", package: "acme/*", versions: "*" },
  ]);
  const versions: [string, string, Record<string, unknown>][] = [
    ["acme/a", "1.0.0", { require: { php: "^8.1", "acme/b": "^1.1" } }],
    ["acme/b", "1.0.0", {}],
    ["acme/b", "1.1.0", {}],
    ["acme/b", "1.4.0", { require: { "acme/c": "^0.1" } }],
    ["acme/c", "0.1.0", {}],
    ["acme/c", "0.2.0", {}],
  ];
  for (const [name, version, manifest] of versions) {
    const res = await publishComposer(ci, name, version, `${name}@${version}`, manifest);
    expect(res.status).toBe(201);
  }
});

describe("GET and PUT /api/v2/public-access", () => {
  it("starts with no public grants", async () => {
    await env.AUTH.delete(PUBLIC_ACCESS_KEY);
    expect(await view()).toEqual({
      grants: [],
      dependencies: [],
      migrationIssues: [],
      group_display: "off",
    });
  });

  it("is for admins only", async () => {
    expect((await call("GET", "/api/v2/public-access")).status).toBe(401);
    expect((await call("GET", "/api/v2/public-access", { token: reader })).status).toBe(403);
    const res = await call("PUT", "/api/v2/public-access", { token: reader, body: { grants: [] } });
    expect(res.status).toBe(403);
  });

  it("stores the grants with transitive off unless it is set", async () => {
    const res = await put([
      { eco: "composer", package: "acme/a" },
      { eco: "npm", package: "@acme/*", versions: "*", transitive: true },
    ]);
    expect(res.status).toBe(200);
    const body = await res.json<PublicAccess>();
    expect(body.grants).toEqual([
      { eco: "composer", package: "acme/a", versions: "*", transitive: false },
      { eco: "npm", package: "@acme/*", versions: "*", transitive: true },
    ]);
    expect((await view()).grants).toEqual(body.grants);
  });

  it("refuses invalid bodies with 400 and keeps the stored grants", async () => {
    await put([{ eco: "composer", package: "acme/a" }]);
    for (const body of [
      {},
      { grants: {} },
      { grants: [{ eco: "x", package: "y" }] },
      { grants: [], z: 1 },
    ]) {
      const res = await call("PUT", "/api/v2/public-access", { token: admin, body });
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect((await res.json<ErrorBody>()).error).toBe("invalid_request");
    }
    expect((await view()).grants).toHaveLength(1);
  });

  it("refuses a transitive that is not a boolean", async () => {
    for (const transitive of [null, "yes", "true"]) {
      const res = await put([{ eco: "composer", package: "acme/a", transitive }]);
      expect(res.status, String(transitive)).toBe(400);
    }
  });

  it("reads KV again for a GET, past this isolate's cached copy", async () => {
    await put([{ eco: "composer", package: "acme/a" }]);
    await env.AUTH.put(PUBLIC_ACCESS_KEY, JSON.stringify({ grants: [] }));
    expect((await view()).grants).toEqual([]);
  });

  it("accepts a GET response sent back", async () => {
    await put([{ eco: "composer", package: "acme/a" }]);
    const res = await call("PUT", "/api/v2/public-access", { token: admin, body: await view() });
    expect(res.status).toBe(200);
  });

  it("needs X-Requested-With for a PUT with a session cookie", async () => {
    const cookie = `sreg_session=${await createSession(env, "public-admin")}`;
    const body = { grants: [] };
    const bare = await call("PUT", "/api/v2/public-access", { headers: { cookie }, body });
    expect(bare.status).toBe(403);
    const ok = await call("PUT", "/api/v2/public-access", {
      headers: { cookie, "x-requested-with": "fetch" },
      body,
    });
    expect(ok.status).toBe(200);
  });
});

describe("the dependencies of the public versions", () => {
  it("lists what they reach, whatever transitive says, with what is not public yet", async () => {
    await put([{ eco: "composer", package: "acme/a" }]);
    expect((await view()).dependencies).toEqual([
      {
        eco: "composer",
        name: "acme/b",
        constraints: ["^1.1"],
        versions: ["1.4.0", "1.1.0"],
        missing: ["1.4.0", "1.1.0"],
        requiredBy: ["acme/a"],
      },
      {
        eco: "composer",
        name: "acme/c",
        constraints: ["^0.1"],
        versions: ["0.1.0"],
        missing: ["0.1.0"],
        requiredBy: ["acme/a"],
      },
    ]);
  });

  it("marks versions public grants already cover", async () => {
    await put([
      { eco: "composer", package: "acme/a" },
      { eco: "composer", package: "acme/b", versions: ">=1.4.0 <2.0.0" },
    ]);
    const deps = (await view()).dependencies;
    expect(deps.map((d) => [d.name, d.missing])).toEqual([
      ["acme/b", ["1.1.0"]],
      ["acme/c", ["0.1.0"]],
    ]);
  });

  it("counts the closure of a transitive public grant as reachable", async () => {
    await put([{ eco: "composer", package: "acme/a", transitive: true }]);
    const deps = (await view()).dependencies;
    expect(deps.map((d) => [d.name, d.missing])).toEqual([
      ["acme/b", []],
      ["acme/c", []],
    ]);
  });

  it("leaves out ecosystems without public grants and answers [] in a foreign bucket", async () => {
    await put([{ eco: "npm", package: "@acme/sdk" }]);
    expect((await view()).dependencies).toEqual([]);
    await put([{ eco: "composer", package: "acme/a" }]);
    const previous = await env.AUTH.get(INSTALLATION_ID_KEY);
    await env.AUTH.put(INSTALLATION_ID_KEY, "another-bucket");
    clearBucketCache();
    try {
      const body = await view();
      expect(body.grants).toHaveLength(1);
      expect(body.dependencies).toEqual([]);
      const res = await put([]);
      expect(res.status).toBe(200);
    } finally {
      if (previous === null) await env.AUTH.delete(INSTALLATION_ID_KEY);
      else await env.AUTH.put(INSTALLATION_ID_KEY, previous);
      clearBucketCache();
    }
  });
});
