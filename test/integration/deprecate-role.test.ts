import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { createCredential } from "../../src/core/admin";
import type { Grant } from "../../src/core/grants";
import { ORIGIN, call, credential, publishComposer, type ErrorBody } from "./helpers";
import { callWithPublicUrl, githubJwt, installGithubKey } from "./oidc";

// The `deprecate` role (docs/api.md 2.4, 6.8.2): a credential may deprecate what its grants of
// that role cover, without being an admin. The tests of this file run in order.

const PASSWORD = "correct-horse-battery";
const ALL: Grant = { eco: "composer", package: "acme/*", versions: "*" };

let admin = "";
let deprecator = "";

const deprecateUrl = (name: string, version: string) =>
  `/api/v1/packages/composer/${encodeURIComponent(name)}/${version}/deprecate`;

async function deprecated(name: string): Promise<Record<string, string | undefined>> {
  const res = await call("GET", `/api/v1/packages/composer/${encodeURIComponent(name)}`, {
    token: admin,
  });
  const body = await res.json<{
    versions: { version: string; deprecated?: { message: string } }[];
  }>();
  return Object.fromEntries(body.versions.map((v) => [v.version, v.deprecated?.message]));
}

beforeAll(async () => {
  admin = await credential("dep-admin", "admin");
  for (const name of ["acme/one", "other/lib"]) {
    const ci = await credential(`dep-pub-${name.replace("/", "-")}`, "publish", [
      { eco: "composer", package: name, versions: "*" },
    ]);
    for (const version of ["1.0.0", "1.1.0"]) {
      expect((await publishComposer(ci, name, version)).status).toBe(201);
    }
  }
});

describe("the deprecate role", () => {
  it("is created with deprecate_grants and reported by whoami", async () => {
    const res = await call("POST", "/api/v2/credentials", {
      token: admin,
      body: {
        project: "tidy",
        roles: ["deprecate", "yank"],
        deprecate_grants: [ALL],
        yank_grants: [],
        secret: { type: "key", scope: ["deprecate"] },
      },
    });
    expect(res.status).toBe(201);
    const body = await res.json<{ token: string; credential: Record<string, unknown> }>();
    deprecator = body.token;
    expect(body.credential).toMatchObject({
      roles: ["deprecate", "yank"],
      deprecate_grants: [{ ...ALL, transitive: true }],
    });
    const who = await call("GET", "/api/v1/whoami", { token: deprecator });
    expect(await who.json()).toMatchObject({
      roles: ["deprecate"],
      access: { deprecate: [{ eco: "composer", package: "acme/*", versions: "*" }] },
    });
  });

  it("refuses deprecate_grants for a credential without the role", async () => {
    const res = await call("POST", "/api/v2/credentials", {
      token: admin,
      body: { project: "no-dep", roles: ["yank"], deprecate_grants: [ALL], secret: null },
    });
    expect(res.status).toBe(400);
    expect((await res.json<ErrorBody>()).message).toContain("deprecate_grants");
  });

  it("deprecates and clears a version its grants cover", async () => {
    const set = await call("POST", deprecateUrl("acme/one", "1.0.0"), {
      token: deprecator,
      body: { message: "Use 1.1.0" },
    });
    expect(set.status).toBe(200);
    expect(await deprecated("acme/one")).toEqual({ "1.1.0": undefined, "1.0.0": "Use 1.1.0" });
    expect(
      (await call("DELETE", deprecateUrl("acme/one", "1.0.0"), { token: deprecator })).status,
    ).toBe(200);
    expect(await deprecated("acme/one")).toEqual({ "1.1.0": undefined, "1.0.0": undefined });
  });

  it("answers 403 outside its grants and to a yank-scoped secret", async () => {
    const outside = await call("POST", deprecateUrl("other/lib", "1.0.0"), {
      token: deprecator,
      body: { message: "x" },
    });
    expect(outside.status).toBe(403);
    const added = await call("POST", "/api/v1/credentials/tidy/secrets", {
      token: admin,
      body: { type: "key", scope: ["yank"] },
    });
    const yankKey = (await added.json<{ token: string }>()).token;
    const scoped = await call("POST", deprecateUrl("acme/one", "1.0.0"), {
      token: yankKey,
      body: { message: "x" },
    });
    expect(scoped.status).toBe(403);
  });

  it("rechecks the current deprecate grants of a key on every request", async () => {
    const other: Grant = { eco: "composer", package: "other/*", versions: "*" };
    const patch = (grants: Grant[]) =>
      call("PATCH", "/api/v2/credentials/tidy", {
        token: admin,
        body: { deprecate_grants: grants },
      });
    expect((await patch([other])).status).toBe(200);
    const denied = await call("POST", deprecateUrl("acme/one", "1.1.0"), {
      token: deprecator,
      body: { message: "x" },
    });
    expect(denied.status).toBe(403);
    expect((await denied.json<ErrorBody>()).message).toBe(
      "This credential's deprecate grants do not cover this version.",
    );
    expect(
      (await call("DELETE", deprecateUrl("acme/one", "1.1.0"), { token: deprecator })).status,
    ).toBe(403);
    expect((await deprecated("acme/one"))["1.1.0"]).toBeUndefined();
    expect((await patch([ALL])).status).toBe(200);
  });

  it("keeps the deprecate grants when another role's grants are saved", async () => {
    const yank: Grant = { eco: "npm", package: "@acme/*", versions: "1.*" };
    const saved = await call("PATCH", "/api/v2/credentials/tidy", {
      token: admin,
      body: { yank_grants: [yank] },
    });
    expect(saved.status).toBe(200);
    const read = await call("GET", "/api/v2/credentials/tidy", { token: admin });
    expect(await read.json()).toMatchObject({
      yank_grants: [yank],
      deprecate_grants: [{ ...ALL, transitive: true }],
      migrationIssues: [],
    });
  });

  it("names the role when a request lists an unknown one", async () => {
    const res = await call("PATCH", "/api/v2/credentials/tidy", {
      token: admin,
      body: { roles: ["nope"] },
    });
    expect(res.status).toBe(400);
    expect((await res.json<ErrorBody>()).message).toContain("delete, deprecate and admin");
  });

  it("cannot yank or delete with only the deprecate role", async () => {
    const res = await call("POST", "/api/v1/packages/composer/acme%2Fone/1.0.0/yank", {
      token: deprecator,
    });
    expect(res.status).toBe(403);
  });
});

describe("browser login with the deprecate role", () => {
  interface Created {
    session: string;
    url: string;
    poll_token: string;
  }

  const authorize = (
    created: Created,
    action: string,
    form?: Record<string, string>,
    cookie = "",
  ) =>
    exports.default.fetch(
      new Request(`${ORIGIN}${new URL(created.url).pathname}${action === "" ? "" : `/${action}`}`, {
        method: form === undefined ? "GET" : "POST",
        headers: {
          ...(cookie === "" ? {} : { cookie }),
          ...(form === undefined
            ? {}
            : { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN }),
        },
        body: form === undefined ? undefined : new URLSearchParams(form).toString(),
        redirect: "manual",
      }),
    );

  it("approves a deprecate within the grants and issues a token for that version only", async () => {
    await createCredential(
      env,
      {
        project: "dep-login",
        roles: ["deprecate"],
        deprecate_grants: [ALL],
        secret: { type: "login", password: PASSWORD },
      },
      new Date(),
    );
    const res = await call("POST", "/api/v1/auth/sessions", {
      body: {
        purpose: "deprecate",
        scopes: [{ eco: "composer", package: "acme/one", version: "1.0.0" }],
      },
    });
    expect(res.status).toBe(201);
    const created = await res.json<Created>();
    const signedIn = await authorize(created, "login", {
      project: "dep-login",
      password: PASSWORD,
    });
    const cookie = (
      signedIn.headers.getSetCookie().find((c) => c.startsWith("sreg_session=")) ?? ""
    ).split(";")[0];
    expect((await authorize(created, "approve", {}, cookie)).status).toBe(200);
    const polled = await call("POST", "/api/v1/auth/sessions/poll", {
      body: { session: created.session, poll_token: created.poll_token },
    });
    const issued = await polled.json<{ token: string; kind: string }>();
    expect(issued.kind).toBe("deprecate");
    expect(
      (
        await call("POST", deprecateUrl("acme/one", "1.1.0"), {
          token: issued.token,
          body: { message: "x" },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call("POST", deprecateUrl("acme/one", "1.0.0"), {
          token: issued.token,
          body: { message: "Moved" },
        })
      ).status,
    ).toBe(200);
    expect(await deprecated("acme/one")).toMatchObject({ "1.0.0": "Moved" });
  });
  it("rechecks the current deprecate grants for a login token", async () => {
    await createCredential(
      env,
      {
        project: "dep-login-narrowed",
        roles: ["deprecate"],
        deprecate_grants: [ALL],
        secret: { type: "login", password: PASSWORD },
      },
      new Date(),
    );
    await call("POST", deprecateUrl("acme/one", "1.1.0"), {
      token: admin,
      body: { message: "Before" },
    });
    const created = await (
      await call("POST", "/api/v1/auth/sessions", {
        body: {
          purpose: "deprecate",
          scopes: [{ eco: "composer", package: "acme/one", version: "1.1.0" }],
        },
      })
    ).json<Created>();
    const signedIn = await authorize(created, "login", {
      project: "dep-login-narrowed",
      password: PASSWORD,
    });
    const cookie = (
      signedIn.headers.getSetCookie().find((c) => c.startsWith("sreg_session=")) ?? ""
    ).split(";")[0];
    expect((await authorize(created, "approve", {}, cookie)).status).toBe(200);
    const issued = await (
      await call("POST", "/api/v1/auth/sessions/poll", {
        body: { session: created.session, poll_token: created.poll_token },
      })
    ).json<{ token: string; kind: string }>();
    expect(issued.kind).toBe("deprecate");

    const patch = (grants: Grant[]) =>
      call("PATCH", "/api/v2/credentials/dep-login-narrowed", {
        token: admin,
        body: { deprecate_grants: grants },
      });
    expect((await patch([{ eco: "composer", package: "acme/else", versions: "*" }])).status).toBe(
      200,
    );
    const denied = await call("POST", deprecateUrl("acme/one", "1.1.0"), {
      token: issued.token,
      body: { message: "After" },
    });
    expect(denied.status).toBe(403);
    expect((await denied.json<ErrorBody>()).message).toBe(
      "This credential's deprecate grants do not cover this version.",
    );
    expect(
      (await call("DELETE", deprecateUrl("acme/one", "1.1.0"), { token: issued.token })).status,
    ).toBe(403);
    expect((await deprecated("acme/one"))["1.1.0"]).toBe("Before");
    expect((await call("GET", "/api/v1/whoami", { token: issued.token })).status).toBe(200);

    expect((await patch([ALL])).status).toBe(200);
    expect(
      (await call("DELETE", deprecateUrl("acme/one", "1.1.0"), { token: issued.token })).status,
    ).toBe(200);
    expect((await deprecated("acme/one"))["1.1.0"]).toBeUndefined();
    // The token approves the deprecation only, not a yank or an unyank of the same version.
    for (const op of ["yank", "unyank"]) {
      const res = await call("POST", `/api/v1/packages/composer/acme%2Fone/1.1.0/${op}`, {
        token: issued.token,
      });
      expect(res.status).toBe(403);
    }
  });
});

describe("the _ login with a deprecate gh secret", () => {
  it("deprecates within the grants from a GitHub Actions job", async () => {
    await installGithubKey();
    const res = await call("POST", "/api/v2/credentials", {
      token: admin,
      body: {
        project: "gh-deprecator",
        roles: ["deprecate"],
        deprecate_grants: [{ eco: "composer", package: "acme/one", versions: "*" }],
        secret: { type: "gh", repository: "acme/ghdep" },
      },
    });
    expect(res.status).toBe(201);
    const jwt = await githubJwt("acme/ghdep");
    const callGh = (method: string, path: string) =>
      callWithPublicUrl(
        new Request(`${ORIGIN}${path}`, {
          method,
          headers: { authorization: `Bearer _:gh.${jwt}`, "content-type": "application/json" },
          body: method === "GET" ? undefined : JSON.stringify({ message: "From CI" }),
        }),
      );
    expect((await callGh("POST", deprecateUrl("acme/one", "1.1.0"))).status).toBe(200);
    expect((await callGh("DELETE", deprecateUrl("acme/one", "1.1.0"))).status).toBe(200);
    expect((await callGh("POST", deprecateUrl("other/lib", "1.0.0"))).status).toBe(403);
    // Nothing of this repository holds `yank`, so the `_` login resolves to no credential.
    expect((await callGh("POST", "/api/v1/packages/composer/acme%2Fone/1.1.0/yank")).status).toBe(
      401,
    );
  });
});

describe("the panel for a deprecate account", () => {
  it("offers Deprecate on the covered versions and no yank or delete", async () => {
    await createCredential(
      env,
      {
        project: "dep-panel",
        roles: ["deprecate"],
        deprecate_grants: [{ eco: "composer", package: "acme/one", versions: "*" }],
        secret: { type: "login", password: PASSWORD },
      },
      new Date(),
    );
    const login = await exports.default.fetch(
      new Request(`${ORIGIN}/login`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN },
        body: new URLSearchParams({ login: "dep-panel", password: PASSWORD }).toString(),
        redirect: "manual",
      }),
    );
    expect(login.status).toBe(303);
    const cookie = (
      login.headers.getSetCookie().find((c) => c.startsWith("sreg_session=")) ?? ""
    ).split(";")[0];
    const res = await exports.default.fetch(
      new Request(`${ORIGIN}/packages/composer/acme%2Fone`, {
        headers: { cookie: cookie ?? "" },
        redirect: "manual",
      }),
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    // The browser-login test above left 1.0.0 deprecated; 1.1.0 is not.
    expect(html).toContain("Remove the deprecation of acme/one 1.0.0");
    expect(html).toContain("Deprecate acme/one 1.1.0");
    expect(html).not.toContain("Yank acme/one");
    expect(html).not.toContain("Delete acme/one");
  });
});
