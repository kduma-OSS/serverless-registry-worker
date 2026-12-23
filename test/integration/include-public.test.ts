import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { createSession, generateSecret, hashSecret, putCredential } from "../../src/core/auth";
import { call, credential, publishFiles, setPublicGrants } from "./helpers";

let admin: string;
let open: string;
let closed: string;
let ci: string;

const bytes = (text: string) => new TextEncoder().encode(text);

function dep(name: string, req: string): Record<string, unknown> {
  return {
    name,
    req,
    features: [],
    optional: false,
    default_features: true,
    target: null,
    kind: "normal",
    registry: null,
    package: null,
  };
}

async function publishCargo(
  name: string,
  version: string,
  deps: Record<string, unknown>[] = [],
): Promise<void> {
  const res = await publishFiles(
    ci,
    {
      eco: "cargo",
      name,
      version,
      manifest: { name, vers: version, deps, features: { default: [] } },
    },
    [{ name: `${name}-${version}.crate`, bytes: bytes(`${name}@${version}`) }],
  );
  expect(res.status).toBe(201);
}

/** A read credential created through the API, with or without include_public. */
async function reader(project: string, includePublic: boolean): Promise<string> {
  const res = await call("POST", "/api/v2/credentials", {
    token: admin,
    body: {
      project,
      roles: ["read"],
      read_grants: [{ eco: "cargo", package: "acme-own", versions: "*" }],
      include_public: includePublic,
    },
  });
  expect(res.status).toBe(201);
  return (await res.json<{ token: string }>()).token;
}

beforeAll(async () => {
  admin = await credential("incl-admin", "admin");
  ci = await credential("incl-ci", "publish", [{ eco: "cargo", package: "acme-*", versions: "*" }]);
  await publishCargo("acme-own", "1.0.0");
  await publishCargo("acme-open", "1.0.0");
  await publishCargo("acme-secret", "1.0.0");
  await publishCargo("acme-core", "1.0.0");
  await publishCargo("acme-app", "1.0.0", [dep("acme-core", "^1")]);
  await publishCargo("acme-lib", "1.0.0", [dep("acme-core", "^1")]);
  await setPublicGrants(admin, [
    { eco: "cargo", package: "acme-open" },
    { eco: "cargo", package: "acme-app", transitive: true },
    { eco: "cargo", package: "acme-lib" },
  ]);
  open = await reader("incl-open", true);
  closed = await reader("incl-closed", false);
});

describe("a read credential with include_public", () => {
  it("reads the public packages on the private routes too", async () => {
    expect((await call("GET", "/cargo/index/ac/me/acme-open", { token: open })).status).toBe(200);
    expect((await call("GET", "/cargo/dl/acme-open/1.0.0", { token: open })).status).toBe(302);
    expect((await call("GET", "/cargo/index/ac/me/acme-own", { token: open })).status).toBe(200);
    expect((await call("GET", "/cargo/index/ac/me/acme-secret", { token: open })).status).toBe(404);
  });

  it("lists them as its own packages in the API", async () => {
    const res = await call("GET", "/api/v1/packages", { token: open });
    const packages = (
      await res.json<{ packages: { name: string; dependencies?: { name: string }[] }[] }>()
    ).packages;
    expect(packages.map((p) => p.name)).toEqual(["acme-app", "acme-lib", "acme-open", "acme-own"]);
    // A transitive public grant opens its dependencies for the credential; the other does not.
    expect(packages.find((p) => p.name === "acme-app")?.dependencies?.map((d) => d.name)).toEqual([
      "acme-core",
    ]);
    expect(packages.find((p) => p.name === "acme-lib")?.dependencies).toEqual([]);
    const one = await call("GET", "/api/v1/packages/cargo/acme-open", { token: open });
    expect(one.status).toBe(200);
  });

  it("shows them in the panel: the home list, the package page and downloads", async () => {
    const cookie = `sreg_session=${await createSession(env, "incl-open")}`;
    const home = await call("GET", "/", { headers: { cookie } });
    expect(home.status).toBe(200);
    const html = await home.text();
    expect(html).toContain("acme-open");
    expect(html).not.toContain("acme-secret");
    // Public packages carry a badge in the list; the credential's own do not.
    expect(html).toMatch(/acme-open<\/span> <span class="badge public-badge"/);
    expect(html).not.toMatch(/acme-own<\/span> <span class="badge public-badge"/);
    // Packages it sees only because they are public are listed apart, after its own.
    const section = html.slice(html.indexOf('id="public-packages"'));
    expect(html).toContain('id="public-packages"');
    expect(section).toContain("acme-open");
    expect(section).not.toContain(">acme-own<");
    const page = await call("GET", "/packages/cargo/acme-open", { headers: { cookie } });
    expect(page.status).toBe(200);
    const file = await call("GET", "/packages/cargo/acme-open/1.0.0/files/acme-open-1.0.0.crate", {
      headers: { cookie },
    });
    expect(file.status).toBe(302);
    expect(
      (await call("GET", "/packages/cargo/acme-open/1.0.0", { headers: { cookie } })).status,
    ).toBe(200);
    // A dependency opened by a transitive public grant has its page too.
    expect((await call("GET", "/packages/cargo/acme-core", { headers: { cookie } })).status).toBe(
      200,
    );
  });

  it("reports the flag in whoami but only its own grants", async () => {
    const res = await call("GET", "/api/v1/whoami", { token: open });
    const body = await res.json<{ include_public: boolean; access: { read: unknown[] } }>();
    expect(body.include_public).toBe(true);
    expect(body.access.read).toEqual([
      { eco: "cargo", package: "acme-own", versions: "*", transitive: true },
    ]);
  });

  it("stops reading them once the flag is off", async () => {
    const res = await call("PATCH", "/api/v2/credentials/incl-open", {
      token: admin,
      body: { include_public: false },
    });
    expect(res.status).toBe(200);
    expect((await res.json<{ include_public: boolean }>()).include_public).toBe(false);
    expect((await call("GET", "/cargo/index/ac/me/acme-open", { token: open })).status).toBe(404);
    await call("PATCH", "/api/v2/credentials/incl-open", {
      token: admin,
      body: { include_public: true },
    });
  });
});

describe("the dependencies of public packages for a credential with include_public", () => {
  it("follow the transitive public grants only", async () => {
    expect((await call("GET", "/cargo/index/ac/me/acme-core", { token: open })).status).toBe(200);
    // Anonymous clients get the same: the transitive grant opens acme-core under /public too.
    expect((await call("GET", "/public/cargo/index/ac/me/acme-core")).status).toBe(200);
    expect((await call("GET", "/cargo/index/ac/me/acme-core", { token: closed })).status).toBe(404);
  });
});

describe("a secret scoped to another role of a credential with include_public", () => {
  it("does not read the public packages", async () => {
    const secret = generateSecret();
    await putCredential(env, {
      project: "incl-mixed",
      roles: ["read", "yank"],
      auth: [
        {
          type: "key",
          hash: await hashSecret(secret),
          scope: ["yank"],
          created: "2026-01-01T00:00:00Z",
          expires: null,
        },
      ],
      grants: {
        read: [{ eco: "cargo", package: "acme-own", versions: "*", transitive: true }],
        publish: [],
        yank: [{ eco: "cargo", package: "acme-own", versions: "*", transitive: true }],
        delete: [],
        deprecate: [],
      },
      migrationIssues: [],
      include_public: true,
    });
    const token = `incl-mixed:${secret}`;
    const res = await call("GET", "/api/v1/packages", { token });
    const names = (await res.json<{ packages: { name: string }[] }>()).packages.map((p) => p.name);
    expect(names).toEqual(["acme-own"]);
    const who = await call("GET", "/api/v1/whoami", { token });
    expect((await who.json<{ include_public: boolean }>()).include_public).toBe(false);
  });
});

describe("a read credential without include_public", () => {
  it("sees only its own grants", async () => {
    expect((await call("GET", "/cargo/index/ac/me/acme-open", { token: closed })).status).toBe(404);
    const res = await call("GET", "/api/v1/packages", { token: closed });
    const names = (await res.json<{ packages: { name: string }[] }>()).packages.map((p) => p.name);
    expect(names).toEqual(["acme-own"]);
    const who = await call("GET", "/api/v1/whoami", { token: closed });
    expect((await who.json<{ include_public: boolean }>()).include_public).toBe(false);
  });
});
