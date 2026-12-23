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
