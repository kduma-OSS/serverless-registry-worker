import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { call, credential, ORIGIN, publishComposer } from "./helpers";

let cookie = "";

async function page(path: string): Promise<string> {
  const res = await exports.default.fetch(
    new Request(`${ORIGIN}${path}`, { headers: { cookie }, redirect: "manual" }),
  );
  expect(res.status).toBe(200);
  return res.text();
}

/** `gpanel/app` 1.0.0 requires `gpanel/lib` ^1.0; the reader holds a non-transitive grant. */
beforeAll(async () => {
  const admin = await credential("gpanel-admin", "admin");
  const ci = await credential("gpanel-ci", "publish", [
    { eco: "composer", package: "gpanel/*", versions: "*" },
  ]);
  for (const [name, require] of [
    ["gpanel/lib", {}],
    ["gpanel/app", { "gpanel/lib": "^1.0" }],
  ] as const) {
    const res = await publishComposer(ci, name, "1.0.0", name, {
      require: { php: "^8.1", ...require },
    });
    expect(res.status).toBe(201);
  }
  const created = await call("POST", "/api/v2/credentials", {
    token: admin,
    body: {
      project: "gpanel-reader",
      roles: ["read"],
      grants: [{ eco: "composer", package: "gpanel/app", versions: "*", transitive: false }],
    },
  });
  expect(created.status).toBe(201);
  const login = await exports.default.fetch(
    new Request(`${ORIGIN}/login`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: ORIGIN,
        "sec-fetch-site": "same-origin",
      },
      body: new URLSearchParams({ mode: "token", token: admin }),
      redirect: "manual",
    }),
  );
  expect(login.status).toBe(303);
  cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
});

describe("the grants tab of a credential", () => {
  it("shows what the saved grants match and reach", async () => {
    const html = await page("/admin/credentials/gpanel-reader?tab=grants&check=1");
    expect(html).toContain("Matches 1 package, 1 version.");
    expect(html).toContain('data-warning="not_transitive"');
    expect(html).toContain("gpanel/app depends on gpanel/lib ^1.0");
    expect(html).toContain("<summary>Effective access (1 package)</summary>");
    expect(html).toContain('<a href="/packages/composer/gpanel%2Fapp">gpanel/app</a>');
  });

  it("renders the grants without the analysis until it is asked for", async () => {
    const html = await page("/admin/credentials/gpanel-reader?tab=grants");
    expect(html).toContain('value="gpanel/app"');
    expect(html).toContain("Save read grants");
    expect(html).toContain('href="/admin/credentials/gpanel-reader?tab=grants&amp;check=1"');
    expect(html).not.toContain("data-effective-access");
    expect(html).not.toContain("Matches 1 package");
  });

  it("does the analysis on the grants tab only", async () => {
    const html = await page("/admin/credentials/gpanel-reader?check=1");
    expect(html).not.toContain("data-effective-access");
    expect(html).not.toContain("data-grant-hint");
  });
});

describe("the package picker of the credential pages", () => {
  it("lists the packages with their group on the grants tab and the creation form", async () => {
    // Put gpanel/lib in a new group, as the Organize mode of the package list does.
    const moved = await exports.default.fetch(
      new Request(`${ORIGIN}/admin/packages/move`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          origin: ORIGIN,
          "sec-fetch-site": "same-origin",
          cookie,
        },
        body: new URLSearchParams([
          ["package", "composer:gpanel/lib"],
          ["target", ""],
          ["new_name", "Picker group"],
          ["new_parent", ""],
        ]),
        redirect: "manual",
      }),
    );
    expect(moved.status).toBe(303);
    const id = /to=([^&]+)/.exec(moved.headers.get("location") ?? "")?.[1] ?? "";
    expect(id).not.toBe("");

    for (const path of ["/admin/credentials/gpanel-reader?tab=grants", "/admin/credentials/new"]) {
      const html = await page(path);
      expect(html).toContain('<dialog id="grant-picker"');
      expect(html).toContain('<datalist id="grant-packages-composer">');
      expect(html).toContain('<option value="gpanel/lib"></option>');
      expect(html).toContain(`value="composer:gpanel/lib" data-eco="composer" data-group="${id}"`);
      expect(html).toContain('value="composer:gpanel/app" data-eco="composer" data-group=""');
      expect(html).toContain(`<option value="${id}" data-groups="${id}">Picker group</option>`);
      expect(html).toContain('data-grants-check="/api/v1/grants/check"');
      expect(html).toContain("data-grants-picker hidden");
    }
  });

  it("loads the picker on the grants tab only", async () => {
    const html = await page("/admin/credentials/gpanel-reader");
    expect(html).not.toContain("grant-picker");
    expect(html).not.toContain("<datalist");
  });
});
