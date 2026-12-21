import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { createSession } from "../../src/core/auth";
import { handlePublicSitePanel } from "../../src/panel";
import { VERSION } from "../../src/version";
import { clearBucketCache, INSTALLATION_ID_KEY } from "../../src/core/bucket";
import { readPublicRepositories, resetPublicRepositoriesCache } from "../../src/core/public";
import type { Env } from "../../src/env";
import worker from "../../src/index";
import {
  ORIGIN,
  call,
  credential,
  expectReadRedirect,
  publishComposer,
  publishFiles,
  type ErrorBody,
} from "./helpers";

const SITE = "https://sdk.example.com";

let admin: string;
let adminCookie: string;

/** A request to the public repository's host, optionally with a token it must ignore. */
function site(path: string, init: RequestInit = {}): Promise<Response> {
  return exports.default.fetch(new Request(`${SITE}${path}`, { redirect: "manual", ...init }));
}

/** A form post of the panel on the registry's own host. */
function form(path: string, fields: Record<string, string>): Promise<Response> {
  return exports.default.fetch(
    new Request(`${ORIGIN}${path}`, {
      method: "POST",
      headers: {
        cookie: adminCookie,
        origin: ORIGIN,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams(fields).toString(),
      redirect: "manual",
    }),
  );
}

beforeAll(async () => {
  admin = await credential("repos-admin", "admin");
  adminCookie = `sreg_session=${await createSession(env, "repos-admin")}`;
  const ci = await credential("repos-ci", "publish", [
    { eco: "composer", package: "acme/*", versions: "*" },
    { eco: "cargo", package: "acme-*", versions: "*" },
  ]);
  for (const name of ["acme/sdk", "acme/secret", "acme/dep-core"]) {
    expect((await publishComposer(ci, name, "1.0.0")).status).toBe(201);
  }
  // A public package with a dependency, for "Add to public".
  const app = await publishComposer(ci, "acme/dep-app", "1.0.0", "app", {
    require: { "acme/dep-core": "^1.0" },
  });
  expect(app.status).toBe(201);
  const crate = await publishFiles(
    ci,
    {
      eco: "cargo",
      name: "acme-sdk",
      version: "1.0.0",
      manifest: { name: "acme-sdk", vers: "1.0.0", deps: [], features: { default: [] } },
    },
    [{ name: "acme-sdk-1.0.0.crate", bytes: new TextEncoder().encode("crate") }],
  );
  expect(crate.status).toBe(201);
});

describe("the public repositories API", () => {
  it("creates, reads, changes and deletes a repository, for admins only", async () => {
    expect((await call("GET", "/api/v2/public-repositories")).status).toBe(401);
    const created = await call("POST", "/api/v2/public-repositories", {
      token: admin,
      body: { id: "scratch", name: "Scratch", hosts: ["scratch.example.com"] },
    });
    expect(created.status).toBe(201);
    expect((await created.json<{ repository: unknown }>()).repository).toEqual({
      id: "scratch",
      name: "Scratch",
      hosts: ["scratch.example.com"],
      grants: [],
      group_display: "off",
      migrationIssues: [],
    });
    const again = await call("POST", "/api/v2/public-repositories", {
      token: admin,
      body: { id: "scratch", hosts: ["other.example.com"] },
    });
    expect(again.status).toBe(400);
    const own = await call("POST", "/api/v2/public-repositories", {
      token: admin,
      body: { id: "own", hosts: [new URL(ORIGIN).host] },
    });
    expect((await own.json<ErrorBody>()).message).toContain("registry's own host");
    const patched = await call("PATCH", "/api/v2/public-repositories/scratch", {
      token: admin,
      body: { grants: [{ eco: "composer", package: "acme/sdk" }] },
    });
    expect(patched.status).toBe(200);
    const one = await call("GET", "/api/v2/public-repositories/scratch", { token: admin });
    expect((await one.json<{ repository: { grants: unknown[] } }>()).repository.grants).toEqual([
      { eco: "composer", package: "acme/sdk", versions: "*", transitive: false },
    ]);
    const deleted = await call("DELETE", "/api/v2/public-repositories/scratch", { token: admin });
    expect(await deleted.json()).toEqual({ id: "scratch", deleted: true });
    expect(
      (await call("GET", "/api/v2/public-repositories/scratch", { token: admin })).status,
    ).toBe(404);
  });
});

describe("a public repository on its own host", () => {
  beforeAll(async () => {
    const res = await call("POST", "/api/v2/public-repositories", {
      token: admin,
      body: {
        id: "acme-sdk",
        name: "Acme SDK",
        hosts: ["sdk.example.com"],
        grants: [
          { eco: "composer", package: "acme/sdk" },
          { eco: "cargo", package: "acme-sdk" },
        ],
      },
    });
    expect(res.status).toBe(201);
  });

  it("serves its protocols at the root and under /public, with URLs on its host", async () => {
    const list = await site("/composer/packages.json");
    expect(list.status).toBe(200);
    const body = await list.json<{ "available-packages": string[]; "metadata-url": string }>();
    expect(body["available-packages"]).toEqual(["acme/sdk"]);
    const p2 = await site("/composer/p2/acme/sdk.json");
    const dist = (await p2.json<{ packages: Record<string, { dist: { url: string } }[]> }>())
      .packages["acme/sdk"]?.[0]?.dist.url;
    expect(dist).toBe(`${SITE}/composer/dist/acme/sdk/1.0.0.zip`);
    expect((await site("/composer/dist/acme/sdk/1.0.0.zip")).status).toBe(302);
    const config = await site("/public/cargo/index/config.json");
    expect(await config.json()).toEqual({
      dl: `${SITE}/cargo/dl/{crate}/{version}`,
      api: `${SITE}/cargo`,
      "auth-required": false,
    });
    expect((await site("/cargo/index/ac/me/acme-sdk")).status).toBe(200);
  });

  it.each([
    "/composer/dist/acme/sdk/1.0.0.zip",
    "/public/cargo/dl/acme-sdk/1.0.0",
    "/packages/composer/acme%2Fsdk/1.0.0/files/acme-sdk-1.0.0.zip",
  ])("signs the redirect for HEAD %s on the repository host", async (path) => {
    const head = await site(path, { method: "HEAD" });
    expect(head.status).toBe(302);
    expect(head.headers.get("cache-control")).toBe("private, no-store");
    expect(await head.text()).toBe("");
    await expectReadRedirect(head, "HEAD");
  });

  it("hides everything else, whatever token comes along", async () => {
    for (const authorization of [undefined, `Bearer ${admin}`]) {
      const headers: Record<string, string> = authorization === undefined ? {} : { authorization };
      const res = await site("/composer/p2/acme/secret.json", { headers });
      expect(res.status).toBe(404);
      expect(res.headers.get("www-authenticate")).toBeNull();
      const head = await site("/composer/dist/acme/secret/1.0.0.zip", { method: "HEAD", headers });
      expect(head.status).toBe(404);
      expect(head.headers.has("www-authenticate")).toBe(false);
      expect(head.headers.has("location")).toBe(false);
      expect(await head.text()).toBe("");
    }
    expect((await site("/api/v1/version")).status).toBe(404);
    expect(
      (await site("/api/v1/whoami", { headers: { authorization: `Bearer ${admin}` } })).status,
    ).toBe(404);
    expect((await site("/admin/public", { headers: { cookie: adminCookie } })).status).toBe(404);
  });

  it("lists its packages on its landing page, with pages that configure its host", async () => {
    const home = await site("/");
    expect(home.status).toBe(200);
    const html = await home.text();
    expect(html).toContain("<h1>Acme SDK</h1>");
    expect(html).toContain('<a class="pkg-link" href="/packages/composer/acme%2Fsdk">');
    expect(html).toContain('<span class="pkg-name">acme/sdk</span>');
    expect(html).not.toContain("acme/secret");
    expect(html).not.toContain("Sign in");
    const page = await (await site("/packages/composer/acme%2Fsdk")).text();
    expect(page).toContain("composer config repositories.sreg-public");
    expect(page).toContain(`${SITE}/composer`);
    expect(page).toContain("canonical");
    expect((await site("/packages/composer/acme%2Fsecret")).status).toBe(404);
    const file = await site("/packages/composer/acme%2Fsdk/1.0.0/files/acme-sdk-1.0.0.zip");
    expect(file.status).toBe(302);
    // Static files of the pages are there too.
    expect((await site("/app.css")).status).toBe(200);
  });

  it("hides the version on its pages with SHOW_VERSION=false", async () => {
    const hidden: Env = { ...env, SHOW_VERSION: "false" };
    const repo = (await readPublicRepositories(env, { fresh: true })).find(
      (r) => r.id === "acme-sdk",
    );
    if (repo === undefined) throw new Error("repository not found");
    for (const path of ["/", "/packages/composer/acme%2Fsecret"]) {
      const res = await handlePublicSitePanel(
        new Request(`${SITE}${path}`),
        hidden,
        new URL(SITE + path),
        repo,
      );
      const html = await res?.text();
      expect(html, path).toContain("Serverless Registry · ");
      expect(html, path).not.toContain(`Serverless Registry ${VERSION} ·`);
    }
    const shown = await handlePublicSitePanel(
      new Request(`${SITE}/`),
      env,
      new URL(`${SITE}/`),
      repo,
    );
    expect(await shown?.text()).toContain(`Serverless Registry ${VERSION} ·`);
  });

  it("leaves the registry's own host and other hosts as they are", async () => {
    expect((await call("GET", "/composer/packages.json")).status).toBe(401);
    const other = await exports.default.fetch(
      new Request("https://unknown.example.com/composer/packages.json"),
    );
    expect(other.status).toBe(401);
  });

  it("is managed on the Public page of the panel", async () => {
    const page = await call("GET", "/admin/public", { headers: { cookie: adminCookie } });
    const html = await page.text();
    expect(html).toContain('<a href="/admin/public/repositories/acme-sdk">Acme SDK</a>');
    const repo = await call("GET", "/admin/public/repositories/acme-sdk", {
      headers: { cookie: adminCookie },
    });
    expect(repo.status).toBe(200);
    const text = await repo.text();
    expect(text).toContain('data-api-url="/api/v2/public-repositories/acme-sdk"');
    const entry = await call("GET", "/admin/public/repositories/acme-sdk?tab=entry", {
      headers: { cookie: adminCookie },
    });
    expect(await entry.text()).toContain("<code>https://sdk.example.com/composer</code>");
    expect(
      (await call("GET", "/admin/public/repositories/none", { headers: { cookie: adminCookie } }))
        .status,
    ).toBe(404);
  });

  it("is created and given grants with the panel's form posts", async () => {
    const created = await form("/admin/public/repositories", {
      id: "docs",
      name: "Docs",
      hosts: "docs.example.com\nwww.docs.example.com",
    });
    expect(created.status).toBe(303);
    expect(created.headers.get("location")).toBe("/admin/public/repositories/docs?notice=created");
    const bad = await form("/admin/public/repositories", { id: "dup", hosts: "docs.example.com" });
    expect(bad.status).toBe(400);
    expect(await bad.text()).toContain("public repository docs");
    // Add to public needs a public package that depends on the package.
    const patched = await call("PATCH", "/api/v2/public-repositories/docs", {
      token: admin,
      body: { grants: [{ eco: "composer", package: "acme/dep-app" }] },
    });
    expect(patched.status).toBe(200);
    const stray = await form("/admin/public/repositories/docs/add", {
      eco: "composer",
      package: "acme/dep-core",
      versions: "*",
    });
    expect(stray.status).toBe(400);
    const added = await form("/admin/public/repositories/docs/add", {
      eco: "composer",
      package: "acme/dep-core",
      versions: "1.*",
    });
    expect(added.headers.get("location")).toBe("/admin/public/repositories/docs?notice=added");
    const docs = (await readPublicRepositories(env, { fresh: true })).find((r) => r.id === "docs");
    expect(docs?.hosts).toEqual(["docs.example.com", "www.docs.example.com"]);
    expect(docs?.grants).toEqual([
      { eco: "composer", package: "acme/dep-app", versions: "*", transitive: false },
      {
        eco: "composer",
        package: "acme/dep-core",
        versions: "1.*",
        transitive: false,
        dependency: true,
      },
    ]);
  });

  it("keeps the public pages and nothing else under the site, HEAD included", async () => {
    expect((await site("/", { method: "HEAD" })).status).toBe(200);
    for (const path of ["/login", "/first-run", "/authorize/x", "/logout"]) {
      const res = await site(path, { method: "POST" });
      expect(res.status, path).toBe(404);
    }
    expect((await site("/authorize/x")).status).toBe(404);
    expect((await site("/app.js")).status).toBe(200);
    expect(
      (await site("/packages/composer/acme%2Fsecret/1.0.0/files/acme-secret-1.0.0.zip")).status,
    ).toBe(404);
    // The /public alias of the protocols keeps URLs on the host's root.
    const npm = await site("/public/cargo/dl/acme-sdk/1.0.0");
    expect(npm.status).toBe(302);
  });

  it("answers the API with 404 even while the bucket check fails", async () => {
    const previous = await env.AUTH.get(INSTALLATION_ID_KEY);
    await env.AUTH.put(INSTALLATION_ID_KEY, "another-bucket");
    clearBucketCache();
    try {
      expect((await site("/api/v1/packages")).status).toBe(404);
      expect((await site("/composer/packages.json")).status).toBe(503);
      const home = await site("/");
      expect(home.status).toBe(200);
      expect(await home.text()).toContain("No package is public here yet.");
    } finally {
      if (previous === null) await env.AUTH.delete(INSTALLATION_ID_KEY);
      else await env.AUTH.put(INSTALLATION_ID_KEY, previous);
      clearBucketCache();
    }
  });

  it("refuses a host when the list cannot be read and PUBLIC_URL names another", async () => {
    resetPublicRepositoriesCache();
    const failing = {
      ...env,
      PUBLIC_URL: ORIGIN,
      AUTH: { ...env.AUTH, get: () => Promise.reject(new Error("KV down")) },
    } as unknown as Env;
    const res = await worker.fetch(new Request(`${SITE}/login`), failing, {
      waitUntil: () => undefined,
      passThroughOnException: () => undefined,
    } as unknown as ExecutionContext);
    expect(res.status).toBe(503);
  });

  it("answers 404 for a repository without grants", async () => {
    const res = await call("POST", "/api/v2/public-repositories", {
      token: admin,
      body: { id: "empty", hosts: ["empty.example.com"] },
    });
    expect(res.status).toBe(201);
    const empty = (path: string) =>
      exports.default.fetch(new Request(`https://empty.example.com${path}`));
    expect((await empty("/composer/packages.json")).status).toBe(404);
    expect(await (await empty("/")).text()).toContain("No package is public here yet.");
  });

  it("refuses a host of another repository on PATCH and cross-site form posts", async () => {
    const res = await call("PATCH", "/api/v2/public-repositories/docs", {
      token: admin,
      body: { hosts: ["sdk.example.com"] },
    });
    expect(res.status).toBe(400);
    for (const path of ["/admin/public/repositories", "/admin/public/repositories/docs/add"]) {
      const cross = await exports.default.fetch(
        new Request(`${ORIGIN}${path}`, {
          method: "POST",
          headers: {
            cookie: adminCookie,
            origin: "https://evil.example",
            "content-type": "application/x-www-form-urlencoded",
          },
          body: "id=x&hosts=x.example",
          redirect: "manual",
        }),
      );
      expect(cross.status, path).toBe(403);
    }
  });

  it("treats a package's case like Add to public does", async () => {
    await call("POST", "/api/v2/public-repositories", {
      token: admin,
      body: {
        id: "casey",
        hosts: ["casey.example.com"],
        grants: [
          { eco: "composer", package: "acme/dep-app" },
          { eco: "composer", package: "ACME/Dep-Core", versions: "1.*", dependency: true },
        ],
      },
    });
    const again = await form("/admin/public/repositories/casey/add", {
      eco: "composer",
      package: "acme/dep-core",
      versions: "1.*",
    });
    expect(again.headers.get("location")).toBe("/admin/public/repositories/casey?notice=present");
  });

  it("opens its packages to a credential with include_public on the private routes", async () => {
    const res = await call("POST", "/api/v2/credentials", {
      token: admin,
      body: {
        project: "repos-reader",
        roles: ["read"],
        include_public: true,
        secret: { type: "key" },
      },
    });
    const { token } = await res.json<{ token: string }>();
    expect((await call("GET", "/composer/p2/acme/sdk.json", { token })).status).toBe(200);
  });

  it("never serves the packages of the default registry", async () => {
    const put = await call("PUT", "/api/v2/public-access", {
      token: admin,
      body: { grants: [{ eco: "composer", package: "acme/secret" }] },
    });
    expect(put.status).toBe(200);
    try {
      // Public on this host's /public, but not on the repository's host.
      expect((await call("GET", "/public/composer/p2/acme/secret.json")).status).toBe(200);
      expect((await site("/composer/p2/acme/secret.json")).status).toBe(404);
      const list = await site("/composer/packages.json");
      expect((await list.json<{ "available-packages": string[] }>())["available-packages"]).toEqual(
        ["acme/sdk"],
      );
      expect(await (await site("/")).text()).not.toContain("acme/secret");
      expect((await site("/packages/composer/acme%2Fsecret")).status).toBe(404);
    } finally {
      await call("DELETE", "/api/v2/public-access", { token: admin });
    }
  });
});
