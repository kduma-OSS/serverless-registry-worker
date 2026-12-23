import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { clearBucketCache, INSTALLATION_ID_KEY } from "../../src/core/bucket";
import { createSession } from "../../src/core/auth";
import { PUBLIC_ACCESS_KEY, resetPublicCache } from "../../src/core/public";
import type { Env } from "../../src/env";
import { handlePanel, resetPublicHomeCache } from "../../src/panel";
import {
  ORIGIN,
  credential,
  expectHeadParity,
  expectReadRedirect,
  publishComposer,
  publishFiles,
  setPublicGrants,
} from "./helpers";

let admin: string;

const GRANTS = [
  { eco: "composer", package: "acme/open", versions: "1.*" },
  { eco: "composer", package: "acme/app", transitive: true },
  { eco: "generic", package: "tools/cli" },
];

/** A browser request, without a session unless a cookie is given. */
function visit(path: string, cookie?: string, method = "GET"): Promise<Response> {
  return exports.default.fetch(
    new Request(`${ORIGIN}${path}`, {
      method,
      redirect: "manual",
      headers: cookie === undefined ? {} : { cookie },
    }),
  );
}

async function expectSignIn(path: string): Promise<void> {
  const res = await visit(path);
  expect(res.status, path).toBe(303);
  expect(res.headers.get("location"), path).toBe("/");
}

beforeAll(async () => {
  admin = await credential("pages-admin", "admin");
  const ci = await credential("pages-ci", "publish", [
    { eco: "composer", package: "acme/*", versions: "*" },
    { eco: "generic", package: "tools/*", versions: "*" },
  ]);
  expect((await publishComposer(ci, "acme/core", "1.0.0")).status).toBe(201);
  expect((await publishComposer(ci, "acme/lone", "1.0.0")).status).toBe(201);
  const app = await publishComposer(ci, "acme/app", "1.0.0", "app", {
    require: { "acme/core": "^1.0" },
  });
  expect(app.status).toBe(201);
  const tool = await publishFiles(
    ci,
    { eco: "generic", name: "tools/cli", version: "1.0.0", manifest: {} },
    [{ name: "cli.bin", bytes: new TextEncoder().encode("cli"), labels: { platform: "any" } }],
  );
  expect(tool.status).toBe(201);
  for (const [name, version] of [
    ["acme/open", "1.0.0"],
    ["acme/open", "2.0.0"],
    ["acme/secret", "1.0.0"],
  ] as const) {
    expect((await publishComposer(ci, name, version)).status).toBe(201);
  }
  await setPublicGrants(admin, GRANTS);
});

describe("the public package pages", () => {
  it("lists the public packages on the sign-in page", async () => {
    const res = await visit("/");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Sign in");
    expect(html).toMatch(
      /<a class="button secondary small" href="\/packages">\d+ public packages?<\/a>/,
    );
    const list = await visit("/packages");
    expect(list.status).toBe(200);
    const listed = await list.text();
    expect(listed).toContain("<h1>Public packages</h1>");
    expect(listed).toContain('href="/packages/composer/acme%2Fopen"');
    expect(listed).toContain("How to use this registry");
    expect(listed).toContain('data-page="site"');
    expect(listed).not.toContain("acme/secret");
    expect(listed).not.toContain("public: default");
    // No lead line until a filter is active.
    expect(listed).toContain('<p class="consumer-lead" data-pkg-lead aria-live="polite"></p>');
  });

  it("shows a public package to anyone, with configuration for /public and no token", async () => {
    const res = await visit("/packages/composer/acme%2Fopen");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("composer config repositories.sreg-public");
    expect(html).toContain(`${ORIGIN}/public/composer`);
    expect(html).toContain("canonical");
    expect(html).not.toContain("&lt;token&gt;");
    expect(html).not.toContain("2.0.0");
    expect(html).toContain('<a class="button small sign-in" href="/">Sign in</a>');
    expect(html).not.toContain("Yank");
  });

  it("shows public versions and downloads them", async () => {
    expect((await visit("/packages/composer/acme%2Fopen/1.0.0")).status).toBe(200);
    const file = await visit("/packages/composer/acme%2Fopen/1.0.0/files/acme-open-1.0.0.zip");
    await expectReadRedirect(file, "GET");
  });

  it("asks to sign in for everything else, whether it exists or not", async () => {
    await expectSignIn("/packages/composer/acme%2Fsecret");
    await expectSignIn("/packages/composer/acme%2Fnone");
    await expectSignIn("/packages/composer/acme%2Fopen/2.0.0");
    await expectSignIn("/packages/composer/acme%2Fopen/2.0.0/files/acme-open-2.0.0.zip");
    await expectSignIn("/packages/composer/acme%2Fsecret/1.0.0/files/acme-secret-1.0.0.zip");
    await expectSignIn("/admin/public");
  });

  it("is gone while public access is off", async () => {
    await env.AUTH.put(PUBLIC_ACCESS_KEY, JSON.stringify({ grants: [] }));
    resetPublicCache();
    try {
      const home = await (await visit("/")).text();
      expect(home).not.toContain("public-packages");
      await expectSignIn("/packages/composer/acme%2Fopen");
      await expectSignIn("/packages");
    } finally {
      await setPublicGrants(admin, GRANTS);
    }
  });

  it("offers only the sign-in while the bucket is not the installation's own", async () => {
    const previous = await env.AUTH.get(INSTALLATION_ID_KEY);
    await env.AUTH.put(INSTALLATION_ID_KEY, "another-bucket");
    clearBucketCache();
    try {
      const home = await (await visit("/")).text();
      expect(home).not.toContain("public-packages");
      await expectSignIn("/packages/composer/acme%2Fopen");
    } finally {
      if (previous === null) await env.AUTH.delete(INSTALLATION_ID_KEY);
      else await env.AUTH.put(INSTALLATION_ID_KEY, previous);
      clearBucketCache();
    }
  });

  it("opens the dependency of a transitive public grant, and says why", async () => {
    const res = await visit("/packages/composer/acme%2Fcore");
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Public as a dependency of a public package.");
    await expectSignIn("/packages/composer/acme%2Flone");
  });

  it("signs public and session-authorized downloads for HEAD with their attachment names", async () => {
    expect((await visit("/packages/composer/acme%2Fopen", undefined, "HEAD")).status).toBe(200);
    const cookie = `sreg_session=${await createSession(env, "pages-admin")}`;
    for (const name of ["open", "secret"]) {
      const file = `acme-${name}-1.0.0.zip`;
      const path = `/packages/composer/acme%2F${name}/1.0.0/files/${file}`;
      const head = await expectHeadParity(path, name === "secret" ? { headers: { cookie } } : {});
      expect(head.status).toBe(302);
      const location = new URL(head.headers.get("location") ?? "");
      expect(location.searchParams.get("response-content-disposition")).toBe(
        `attachment; filename="${file}"`,
      );
    }
    const hidden = await visit(
      "/packages/composer/acme%2Fsecret/1.0.0/files/acme-secret-1.0.0.zip",
      undefined,
      "HEAD",
    );
    expect(hidden.status).toBe(303);
    expect(hidden.headers.get("location")).toBe("/");
  });

  it("treats a stale or garbage cookie like no session", async () => {
    const cookie = "sreg_session=garbage.value";
    expect((await visit("/packages/composer/acme%2Fopen", cookie)).status).toBe(200);
    const res = await visit("/packages/composer/acme%2Fsecret", cookie);
    expect(res.status).toBe(303);
  });

  it("shows a public package to a signed-in account whose own grants do not", async () => {
    await credential("pages-publisher", "publish", [
      { eco: "composer", package: "acme/*", versions: "*" },
    ]);
    await credential("pages-reader", "read", [
      { eco: "composer", package: "acme/secret", versions: "*" },
    ]);
    for (const project of ["pages-publisher", "pages-reader"]) {
      const cookie = `sreg_session=${await createSession(env, project)}`;
      const res = await visit("/packages/composer/acme%2Fopen", cookie);
      expect(res.status, project).toBe(200);
      const html = await res.text();
      expect(html, project).toContain(`Signed in as <strong>${project}</strong>`);
      expect(html, project).toContain("/public/composer");
    }
    const publisher = `sreg_session=${await createSession(env, "pages-publisher")}`;
    expect((await visit("/packages/composer/acme%2Fsecret", publisher)).status).toBe(403);
  });

  it("gives a generic public version page that needs no token", async () => {
    const res = await visit("/packages/generic/tools%2Fcli/1.0.0");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain(`${ORIGIN}/public/generic/tools%2Fcli/1.0.0/&lt;file&gt;`);
    expect(html).not.toContain("REGISTRY_TOKEN");
  });

  it("keeps the sign-in card when the package list cannot be read", async () => {
    resetPublicHomeCache();
    const failing = {
      ...env,
      R2_BUCKET: {
        ...env.R2_BUCKET,
        get: () => Promise.reject(new Error("R2 down")),
        head: () => Promise.reject(new Error("R2 down")),
      },
    } as unknown as Env;
    const res = await handlePanel(new Request(`${ORIGIN}/`), failing, new URL(`${ORIGIN}/`));
    expect(res?.status).toBe(200);
    const html = (await res?.text()) ?? "";
    expect(html).toContain('action="/login"');
    expect(html).not.toContain("public-packages");
  });
});
