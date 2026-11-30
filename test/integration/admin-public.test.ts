import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { createSession } from "../../src/core/auth";
import { clearBucketCache, INSTALLATION_ID_KEY } from "../../src/core/bucket";
import { readPublicGrants, writePublicGrants } from "../../src/core/public";
import { ORIGIN, call, credential, publishComposer } from "./helpers";

let adminCookie: string;
let readerCookie: string;

/** A form post of the panel, as a browser sends it from `origin`. */
function fetchForm(cookie: string, fields: Record<string, string>, origin: string) {
  return exports.default.fetch(
    new Request(`${ORIGIN}/admin/public/add`, {
      method: "POST",
      headers: { cookie, origin, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(fields).toString(),
      redirect: "manual",
    }),
  );
}

beforeAll(async () => {
  await credential("adm-public-root", "admin");
  await credential("adm-public-reader", "read", [
    { eco: "composer", package: "acme/*", versions: "*" },
  ]);
  const ci = await credential("adm-public-ci", "publish", [
    { eco: "composer", package: "acme/*", versions: "*" },
  ]);
  for (const [name, version, require] of [
    ["acme/app", "1.0.0", { "acme/core": "^1.0" }],
    ["acme/core", "1.0.0", {}],
  ] as const) {
    const res = await publishComposer(ci, name, version, `${name}@${version}`, { require });
    expect(res.status).toBe(201);
  }
  adminCookie = `sreg_session=${await createSession(env, "adm-public-root")}`;
  readerCookie = `sreg_session=${await createSession(env, "adm-public-reader")}`;
});

describe("/admin/public", () => {
  it("is for admins only", async () => {
    expect((await call("GET", "/admin/public")).status).toBe(303);
    expect((await call("GET", "/admin/public", { headers: { cookie: readerCookie } })).status).toBe(
      403,
    );
  });

  it("shows the grants, the entry points and what the public versions depend on", async () => {
    await writePublicGrants(env, [
      { eco: "composer", package: "acme/app", versions: "*", transitive: false },
    ]);
    const res = await call("GET", "/admin/public/default", { headers: { cookie: adminCookie } });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('<h1>Default <span class="badge public-badge">on</span></h1>');
    expect(html).toContain('<input type="hidden" name="package" value="acme/core">');
    const entry = await (
      await call("GET", "/admin/public/default?tab=entry", { headers: { cookie: adminCookie } })
    ).text();
    expect(entry).toContain(`<code>${ORIGIN}/public/composer</code>`);
    expect(html).toContain('<input type="hidden" name="versions" value="^1.0">');
  });

  it("adds a dependency with Add to public, once", async () => {
    await writePublicGrants(env, [
      { eco: "composer", package: "acme/app", versions: "*", transitive: false },
    ]);
    const fields = { eco: "composer", package: "acme/core", versions: "^1.0" };
    const first = await fetchForm(adminCookie, fields, ORIGIN);
    expect(first.status).toBe(303);
    expect(first.headers.get("location")).toBe("/admin/public/default?notice=added");
    const again = await fetchForm(adminCookie, fields, ORIGIN);
    expect(again.headers.get("location")).toBe("/admin/public/default?notice=present");
    expect(await readPublicGrants(env, { fresh: true })).toEqual([
      { eco: "composer", package: "acme/app", versions: "*", transitive: false },
      {
        eco: "composer",
        package: "acme/core",
        versions: "^1.0",
        transitive: false,
        dependency: true,
      },
    ]);
    const page = await call("GET", "/admin/public/default?notice=added", {
      headers: { cookie: adminCookie },
    });
    const html = await page.text();
    expect(html).toContain("Public grant added.");
    expect(html).not.toContain('<input type="hidden" name="package" value="acme/core">');
  });

  it("refuses an invalid grant with the reason and cross-site posts", async () => {
    const bad = await fetchForm(
      adminCookie,
      { eco: "composer", package: "acme/core", versions: "not a range" },
      ORIGIN,
    );
    expect(bad.status).toBe(400);
    expect(await bad.text()).toContain("not a valid composer version constraint");
    const cross = await fetchForm(
      adminCookie,
      { eco: "composer", package: "acme/core", versions: "*" },
      "https://evil.example",
    );
    expect(cross.status).toBe(403);
  });

  it("shows what a PUT saved, and ignores an unknown notice", async () => {
    const put = await call("PUT", "/api/v1/public-access", {
      headers: { cookie: adminCookie, "x-requested-with": "fetch" },
      body: { grants: [{ eco: "composer", package: "acme/saved" }] },
    });
    expect(put.status).toBe(200);
    const res = await call("GET", "/admin/public/default?notice=nope", {
      headers: { cookie: adminCookie },
    });
    const html = await res.text();
    expect(html).toContain('value="acme/saved"');
    expect(html).not.toContain('class="notice"');
  });

  it("still edits the grants while the bucket is not the installation's own", async () => {
    const previous = await env.AUTH.get(INSTALLATION_ID_KEY);
    await env.AUTH.put(INSTALLATION_ID_KEY, "another-bucket");
    clearBucketCache();
    try {
      const res = await call("GET", "/admin/public/default", { headers: { cookie: adminCookie } });
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain("cannot be read");
      expect(html).toContain('data-api-url="/api/v1/public-access"');
    } finally {
      if (previous === null) await env.AUTH.delete(INSTALLATION_ID_KEY);
      else await env.AUTH.put(INSTALLATION_ID_KEY, previous);
      clearBucketCache();
    }
  });
});

describe("the list of public registries", () => {
  it("shows the default registry first and turns it off with DELETE", async () => {
    await writePublicGrants(env, [
      { eco: "composer", package: "acme/app", versions: "*", transitive: false },
    ]);
    const list = await (
      await call("GET", "/admin/public", { headers: { cookie: adminCookie } })
    ).text();
    expect(list).toContain('<a href="/admin/public/default">Default</a>');
    expect(list).toContain("<td>1 grant</td>");
    const off = await call("DELETE", "/api/v1/public-access", {
      headers: { cookie: adminCookie, "x-requested-with": "fetch" },
    });
    expect(off.status).toBe(200);
    expect(await readPublicGrants(env, { fresh: true })).toEqual([]);
    const after = await (
      await call("GET", "/admin/public", { headers: { cookie: adminCookie } })
    ).text();
    expect(after).toContain('<span class="badge">off</span>');
  });
});

describe("Make public", () => {
  it("adds one dependency grant per constraint posted", async () => {
    await writePublicGrants(env, [
      { eco: "composer", package: "acme/app", versions: "*", transitive: false },
    ]);
    const res = await exports.default.fetch(
      new Request(`${ORIGIN}/admin/public/add`, {
        method: "POST",
        headers: {
          cookie: adminCookie,
          origin: ORIGIN,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: "eco=composer&package=acme%2Fcore&versions=%5E1.0&versions=%5E1.2",
        redirect: "manual",
      }),
    );
    expect(res.status).toBe(303);
    const grants = await readPublicGrants(env, { fresh: true });
    expect(grants.map((g) => g.versions)).toEqual(["*", "^1.0", "^1.2"]);
    expect(grants.slice(1).every((g) => g.dependency === true)).toBe(true);
  });
});
