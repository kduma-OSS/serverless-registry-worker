import { env, exports } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSession } from "../../src/core/auth";
import { writeGroups, type PackageGroups } from "../../src/core/groups";
import { ORIGIN, call, credential, publishComposer, setPublicGrants } from "./helpers";

const SITE = "https://groups.example.com";
const GROUPS: PackageGroups = {
  groups: [
    { id: "acme", name: "Acme Corp", parent: null },
    { id: "sdks", name: "SDKs", parent: "acme" },
    { id: "deep", name: "Inner", parent: "sdks" },
    { id: "tool", name: "Tooling", parent: "acme" },
    { id: "priv", name: "Skunkworks", parent: null },
    { id: "hide", name: "Vault", parent: null, visibility: "hidden" },
  ],
  packages: {
    "composer:acme/one": "deep",
    "composer:acme/two": "tool",
    "composer:acme/private": "priv",
    "composer:acme/veiled": "hide",
  },
};
const NAMES = ["Acme Corp", "SDKs", "Inner", "Tooling", "Skunkworks", "Vault"];

let admin: string;

async function page(url: string, cookie?: string): Promise<string> {
  const headers: Record<string, string> = cookie === undefined ? {} : { cookie };
  const res = await exports.default.fetch(new Request(url, { headers, redirect: "manual" }));
  expect(res.status, url).toBe(200);
  return res.text();
}

const named = (html: string) => NAMES.filter((name) => html.includes(name));

function crumbs(html: string): string {
  const start = html.indexOf('<nav class="crumbs"');
  return html.slice(start, html.indexOf("</nav>", start));
}

async function setDisplay(where: "default" | "site", display: string): Promise<void> {
  const path = where === "default" ? "/public-access" : "/public-repositories/groups-site";
  const res = await call("PATCH", `/api/v2${path}`, {
    token: admin,
    body: { group_display: display },
  });
  expect(res.status).toBe(200);
}

const PUBLIC = ["acme/one", "acme/two", "acme/veiled"].map((name) => ({
  eco: "composer",
  package: name,
}));

beforeAll(async () => {
  admin = await credential("groups-admin", "admin");
  const ci = await credential("groups-ci", "publish", [
    { eco: "composer", package: "acme/*", versions: "*" },
  ]);
  for (const name of ["acme/one", "acme/two", "acme/private", "acme/veiled"]) {
    expect((await publishComposer(ci, name, "1.0.0")).status).toBe(201);
  }
  await writeGroups(env, GROUPS);
  await setPublicGrants(admin, PUBLIC);
  const res = await call("POST", "/api/v2/public-repositories", {
    token: admin,
    body: { id: "groups-site", hosts: ["groups.example.com"], grants: PUBLIC },
  });
  expect(res.status).toBe(201);
});

beforeEach(async () => {
  await setDisplay("default", "off");
  await setDisplay("site", "off");
});

describe.each([
  { where: "default" as const, list: `${ORIGIN}/packages`, base: ORIGIN, home: "/packages" },
  { where: "site" as const, list: `${SITE}/`, base: SITE, home: "/" },
])("package groups on the $where public registry", ({ where, list, base, home }) => {
  const one = `${base}/packages/composer/acme%2Fone`;

  it("name no group while off", async () => {
    for (const url of [list, one, `${one}/1.0.0`]) expect(named(await page(url)), url).toEqual([]);
    expect(await page(list)).not.toContain("acme/veiled");
  });

  it("show the whole tree of the public packages when full", async () => {
    await setDisplay(where, "full");
    const html = await page(list);
    expect(named(html)).toEqual(["Acme Corp", "SDKs", "Inner", "Tooling"]);
    expect(html).toContain('data-name="acme/one" data-groups="acme sdks deep"');
    expect(html).not.toContain("acme/veiled");
    for (const url of [one, `${one}/1.0.0`]) {
      const trail = crumbs(await page(url));
      expect(trail).toContain(`<a href="${home}#group-acme">Acme Corp</a>`);
      expect(trail).toContain(`<a href="${home}#group-deep">Inner</a>`);
    }
    expect(named(await page(`${base}/packages/composer/acme%2Fveiled`))).toEqual([]);
  });

  it("leave out what says nothing when simplified, in the list and the breadcrumbs", async () => {
    await setDisplay(where, "simplified");
    const html = await page(list);
    expect(named(html)).toEqual(["SDKs", "Inner", "Tooling"]);
    expect(html).toContain('<span class="pkg-group-name">SDKs › Inner</span>');
    expect(html).toContain('data-name="acme/one" data-groups="deep"');
    for (const url of [one, `${one}/1.0.0`]) {
      const text = await page(url);
      expect(text).not.toContain("Acme Corp");
      expect(crumbs(text)).toContain(`<a href="${home}#group-deep">SDKs › Inner</a>`);
    }
    expect(named(await page(`${base}/packages/composer/acme%2Fveiled`))).toEqual([]);
  });

  it("are set for one registry at a time", async () => {
    await setDisplay(where === "default" ? "site" : "default", "full");
    expect(named(await page(list))).toEqual([]);
  });
});

describe("a signed-in user on a public page", () => {
  it("gets no groups: the public list is not where its links would lead", async () => {
    await setDisplay("default", "full");
    await credential("groups-pub", "publish", [
      { eco: "composer", package: "acme/none", versions: "*" },
    ]);
    const cookie = `sreg_session=${await createSession(env, "groups-pub")}`;
    expect(named(await page(`${ORIGIN}/packages/composer/acme%2Fone`, cookie))).toEqual([]);
  });
});

describe("package groups in a credential's own list", () => {
  /** A session of a `read` credential on these packages, with this display when given. */
  async function reader(project: string, names: string[], display?: string): Promise<string> {
    await credential(
      project,
      "read",
      names.map((name) => ({ eco: "composer", package: name, versions: "*" })),
    );
    if (display !== undefined) {
      const res = await call("PATCH", `/api/v2/credentials/${project}`, {
        token: admin,
        body: { group_display: display },
      });
      expect((await res.json<{ group_display: string }>()).group_display).toBe(display);
    }
    return `sreg_session=${await createSession(env, project)}`;
  }
  const one = `${ORIGIN}/packages/composer/acme%2Fone`;
  const both = ["acme/one", "acme/two", "acme/veiled"];

  it("show the whole tree by default", async () => {
    const cookie = await reader("groups-full", both);
    expect(named(await page(`${ORIGIN}/`, cookie))).toEqual([
      "Acme Corp",
      "SDKs",
      "Inner",
      "Tooling",
    ]);
    expect(crumbs(await page(one, cookie))).toContain('<a href="/#group-acme">Acme Corp</a>');
  });

  it("name no group when off, and still leave out hidden groups", async () => {
    const cookie = await reader("groups-off", both, "off");
    const html = await page(`${ORIGIN}/`, cookie);
    expect(html).toContain('data-name="acme/one"');
    expect(html).not.toContain("acme/veiled");
    for (const url of [`${ORIGIN}/`, one, `${one}/1.0.0`]) {
      expect(named(await page(url, cookie)), url).toEqual([]);
    }
  });

  it("are simplified by what each credential sees", async () => {
    const wide = await reader("groups-wide", both, "simplified");
    expect(named(await page(`${ORIGIN}/`, wide))).toEqual(["SDKs", "Inner", "Tooling"]);
    for (const url of [one, `${one}/1.0.0`]) {
      expect(crumbs(await page(url, wide))).toContain('<a href="/#group-deep">SDKs › Inner</a>');
    }
    const narrow = await reader("groups-narrow", ["acme/one"], "simplified");
    for (const url of [`${ORIGIN}/`, one, `${one}/1.0.0`]) {
      expect(named(await page(url, narrow)), url).toEqual([]);
    }
  });

  it("always show an admin the whole tree", async () => {
    const cookie = `sreg_session=${await createSession(env, "groups-admin")}`;
    expect(named(await page(`${ORIGIN}/admin/packages`, cookie))).toContain("Acme Corp");
    expect(crumbs(await page(one, cookie))).toContain("Acme Corp");
  });
});

describe("the group_display of public access over the API", () => {
  it("is in every view, kept by a PUT without it and set by one with it", async () => {
    await setDisplay("default", "simplified");
    await setPublicGrants(admin, PUBLIC);
    const get = await call("GET", "/api/v2/public-access", { token: admin });
    const view = await get.json<Record<string, unknown>>();
    expect(view.group_display).toBe("simplified");
    const put = await call("PUT", "/api/v2/public-access", {
      token: admin,
      body: { ...view, group_display: "full" },
    });
    expect((await put.json<{ group_display: string }>()).group_display).toBe("full");
    const bad = await call("PUT", "/api/v2/public-access", {
      token: admin,
      body: { grants: [], group_display: "some" },
    });
    expect(bad.status).toBe(400);
  });

  it("is PATCHed by admins only, under /api/v2 only", async () => {
    const body = { group_display: "full" };
    expect((await call("PATCH", "/api/v2/public-access", { body })).status).toBe(401);
    const old = await call("PATCH", "/api/v1/public-access", { token: admin, body });
    expect(old.status).toBe(404);
  });

  it("is saved from the Settings tab of the default registry", async () => {
    await setDisplay("default", "full");
    const cookie = `sreg_session=${await createSession(env, "groups-admin")}`;
    const html = await page(`${ORIGIN}/admin/public/default?tab=settings`, cookie);
    expect(html).toMatch(/name="group_display"[^>]* value="full" checked>/);
  });
});
