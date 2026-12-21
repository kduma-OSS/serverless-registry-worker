import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { createSession } from "../../src/core/auth";
import { clearBucketCache, INSTALLATION_ID_KEY } from "../../src/core/bucket";
import {
  addPublicProposals,
  addRepositoryProposals,
  readPublicGrants,
  readPublicRepositories,
  writePublicGrants,
  writePublicRepositories,
} from "../../src/core/public";
import { ORIGIN, call, credential, publishComposer } from "./helpers";

/**
 * "Add to public" end to end: the proposals the panel shows, the verification of what is posted
 * and what an anonymous client can then download, on /public and on a repository's own host.
 *
 * `zeta/app` requires `zeta/core ^1.0` and `zeta/other` requires `zeta/core >=2.0`, so the
 * dependency has two proposals: `1.*` (1.0.0, 1.5.0) and `>=2.0.0` (2.0.0, 3.0.0); 0.9.0 is
 * required by nobody.
 */
const SITE = "https://zeta.example.com";
const APP = { eco: "composer" as const, package: "zeta/app", versions: "*", transitive: false };
const OTHER = { eco: "composer" as const, package: "zeta/other", versions: "*", transitive: false };

let cookie: string;

function post(path: string, body: string, origin = ORIGIN): Promise<Response> {
  return exports.default.fetch(
    new Request(`${ORIGIN}${path}`, {
      method: "POST",
      headers: { cookie, origin, "content-type": "application/x-www-form-urlencoded" },
      body,
      redirect: "manual",
    }),
  );
}

/** A form post with `versions` once per expression. */
function add(path: string, pkg: string, versions: string[], eco = "composer"): Promise<Response> {
  const form = new URLSearchParams({ eco, package: pkg });
  for (const v of versions) form.append("versions", v);
  return post(path, form.toString());
}

const page = async (path: string) => (await call("GET", path, { headers: { cookie } })).text();

/** Anonymous GET of a dist file, on /public or on the repository's host. */
function anonymous(base: "public" | "site", version: string): Promise<Response> {
  const path = `/composer/dist/zeta/core/${version}.zip`;
  return base === "public"
    ? call("GET", `/public${path}`)
    : exports.default.fetch(new Request(`${SITE}${path}`, { redirect: "manual" }));
}

beforeAll(async () => {
  await credential("zeta-root", "admin");
  cookie = `sreg_session=${await createSession(env, "zeta-root")}`;
  const ci = await credential("zeta-ci", "publish", [
    { eco: "composer", package: "zeta/*", versions: "*" },
  ]);
  const publish = async (name: string, version: string, require: Record<string, string> = {}) =>
    expect(
      (await publishComposer(ci, name, version, `${name}@${version}`, { require })).status,
    ).toBe(201);
  await publish("zeta/app", "1.0.0", { "zeta/core": "^1.0" });
  await publish("zeta/other", "1.0.0", { "zeta/core": ">=2.0" });
  for (const version of ["0.9.0", "1.0.0", "1.5.0", "2.0.0", "3.0.0"]) {
    await publish("zeta/core", version);
  }
  await publish("zeta/needs-one", "1.0.0", { "zeta/lib": "^1.0" });
  await publish("zeta/needs-two", "1.0.0", { "zeta/lib": "^2.0" });
  for (const version of ["1.0.0", "2.0.0"]) await publish("zeta/lib", version);
  const made = await call("POST", "/api/v2/public-repositories", {
    token: await credential("zeta-api", "admin"),
    body: { id: "zeta-repo", name: "Zeta", hosts: ["zeta.example.com"], grants: [APP, OTHER] },
  });
  expect(made.status).toBe(201);
});

async function reset(): Promise<void> {
  await writePublicGrants(env, [APP, OTHER]);
  const repositories = await readPublicRepositories(env, { fresh: true });
  await writePublicRepositories(
    env,
    repositories.map((r) => (r.id === "zeta-repo" ? { ...r, grants: [APP, OTHER] } : r)),
  );
}

describe("the proposals on the page", () => {
  it("shows the declared constraints, a proposal each, what it covers and a box to tick", async () => {
    await reset();
    const html = await page("/admin/public/default");
    expect(html).toContain("<code>^1.0</code>");
    expect(html).toContain("<code>&gt;=2.0</code>");
    expect(html).toContain(
      '<input type="checkbox" name="versions" value="1.*" data-covers="1.5.0 1.0.0" checked>',
    );
    expect(html).toContain(
      '<input type="checkbox" name="versions" value="&gt;=2.0.0" data-covers="3.0.0 2.0.0" checked>',
    );
    expect(html).toContain("covers <code>1.5.0</code>, <code>1.0.0</code>");
    expect(html).toContain('data-missing="3.0.0 2.0.0 1.5.0 1.0.0"');
    expect(html).toContain(">Add selected</button>");
    // Every version some proposal covers: nothing is left over, so no warning.
    expect(html).not.toContain("data-uncovered");
  });

  it("is the same on a repository's page, posting to its own address", async () => {
    await reset();
    const html = await page("/admin/public/repositories/zeta-repo");
    expect(html).toContain('action="/admin/public/repositories/zeta-repo/add"');
    expect(html).toContain('name="versions" value="1.*"');
  });
});

describe("Add to public: verification", () => {
  it("adds the ticked proposals in one go, as dependency grants that open nothing else", async () => {
    await reset();
    const res = await add("/admin/public/add", "zeta/core", ["1.*", ">=2.0.0"]);
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/admin/public/default?notice=added");
    expect(await readPublicGrants(env, { fresh: true })).toEqual([
      APP,
      OTHER,
      {
        eco: "composer",
        package: "zeta/core",
        versions: "1.*",
        transitive: false,
        dependency: true,
      },
      {
        eco: "composer",
        package: "zeta/core",
        versions: ">=2.0.0",
        transitive: false,
        dependency: true,
      },
    ]);
    const done = await page("/admin/public/default?notice=added");
    expect(done).toContain("Public grant added.");
    expect(done).not.toContain('name="versions" value="1.*"');
  });

  it("adds only the selection, and what was not selected stays unavailable", async () => {
    await reset();
    expect((await add("/admin/public/add", "zeta/core", ["1.*"])).status).toBe(303);
    expect((await anonymous("public", "1.5.0")).status).toBe(302);
    expect((await anonymous("public", "2.0.0")).status).toBe(404);
    // The page still offers the proposal that was left out.
    const html = await page("/admin/public/default");
    expect(html).not.toContain('name="versions" value="1.*"');
    expect(html).toContain('name="versions" value="&gt;=2.0.0"');
    expect(html).toContain('<span class="badge">already granted</span> <code>1.*</code>');
  });

  it("skips a proposal that is granted already and says so", async () => {
    await reset();
    await add("/admin/public/add", "zeta/core", ["1.*"]);
    const again = await add("/admin/public/add", "zeta/core", ["1.*"]);
    expect(again.headers.get("location")).toBe("/admin/public/default?notice=present");
    // Written differently, it is the same grant.
    const spaced = await add("/admin/public/add", "zeta/core", ["1.*  "]);
    expect(spaced.headers.get("location")).toBe("/admin/public/default?notice=present");
    expect(await readPublicGrants(env, { fresh: true })).toHaveLength(3);
    // A granted one next to a new one: the new one is added.
    const mixed = await add("/admin/public/add", "zeta/core", ["1.*", ">=2.0.0"]);
    expect(mixed.headers.get("location")).toBe("/admin/public/default?notice=added");
    expect(await readPublicGrants(env, { fresh: true })).toHaveLength(4);
  });

  it("refuses an expression that is not a current proposal, writing nothing", async () => {
    await reset();
    for (const versions of ["*", "1.0.0", ">=1.0.0 <1.2.0", "=1.5.0", "2.*", "^1.0"]) {
      const res = await add("/admin/public/add", "zeta/core", [versions]);
      expect(res.status, versions).toBe(400);
    }
    const star = await (await add("/admin/public/add", "zeta/core", ["*"])).text();
    expect(star).toContain("is not a current proposal for");
    expect(star).toContain("reload the page");
    // The page is shown again with the error and the proposals.
    expect(star).toContain('name="versions" value="1.*"');
    expect(await readPublicGrants(env, { fresh: true })).toEqual([APP, OTHER]);
  });

  it("refuses a proposal that covers none of the missing versions, which the page offers unticked", async () => {
    await reset();
    const ci = await credential("zeta-narrow-ci", "publish", [
      { eco: "composer", package: "zeta/*", versions: "*" },
    ]);
    // zeta/narrow needs 1.0.0 only, which a grant of zeta/core opens already: that proposal
    // covers nothing that is still missing.
    expect(
      (
        await publishComposer(ci, "zeta/narrow", "1.0.0", "narrow", {
          require: { "zeta/core": ">=1.0 <1.1" },
        })
      ).status,
    ).toBe(201);
    const NARROW = { ...APP, package: "zeta/narrow" };
    const CORE = { ...APP, package: "zeta/core", versions: "=1.0.0", dependency: true };
    await writePublicGrants(env, [APP, OTHER, NARROW, CORE]);
    const shown = await page("/admin/public/default");
    expect(shown).toContain("covers none of the missing versions");
    const res = await add("/admin/public/add", "zeta/core", [">=1.0.0 <1.1.0"]);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("is not a current proposal for");
    expect(await readPublicGrants(env, { fresh: true })).toEqual([APP, OTHER, NARROW, CORE]);
    // The proposals that do cover something are still accepted.
    expect((await add("/admin/public/add", "zeta/core", ["1.*"])).status).toBe(303);
  });

  it("verifies every selected proposal before it writes any", async () => {
    await reset();
    const res = await add("/admin/public/add", "zeta/core", ["1.*", ">=1.0.0 <1.2.0"]);
    expect(res.status).toBe(400);
    expect(await readPublicGrants(env, { fresh: true })).toEqual([APP, OTHER]);
    const invalid = await add("/admin/public/add", "zeta/core", ["1.*", "not an expression"]);
    expect(invalid.status).toBe(400);
    expect(await (await add("/admin/public/add", "zeta/core", ["1.x"])).text()).toContain(
      "Grant <code>versions</code> is invalid",
    );
    expect(await readPublicGrants(env, { fresh: true })).toEqual([APP, OTHER]);
  });

  it("refuses an empty selection and never writes the grant *", async () => {
    await reset();
    const none = await add("/admin/public/add", "zeta/core", []);
    expect(none.status).toBe(400);
    expect(await none.text()).toContain("Select at least one proposal to add.");
    const blank = await add("/admin/public/add", "zeta/core", ["", "  "]);
    expect(blank.status).toBe(400);
    const missing = await post("/admin/public/add", "eco=composer&package=zeta%2Fcore");
    expect(missing.status).toBe(400);
    expect(await readPublicGrants(env, { fresh: true })).toEqual([APP, OTHER]);
    const repo = await add("/admin/public/repositories/zeta-repo/add", "zeta/core", []);
    expect(repo.status).toBe(400);
    const stored = (await readPublicRepositories(env, { fresh: true })).find(
      (r) => r.id === "zeta-repo",
    );
    expect(stored?.grants).toEqual([APP, OTHER]);
  });

  it("refuses a package that is no dependency of the public packages", async () => {
    await reset();
    for (const pkg of ["zeta/app", "zeta/missing"]) {
      const res = await add("/admin/public/add", pkg, ["1.*"]);
      expect(res.status, pkg).toBe(400);
    }
    expect(await (await add("/admin/public/add", "zeta/missing", ["1.*"])).text()).toContain(
      "is not a dependency of the public packages",
    );
    const eco = await add("/admin/public/add", "zeta/core", ["1.*"], "pip");
    expect(eco.status).toBe(400);
    expect(await readPublicGrants(env, { fresh: true })).toEqual([APP, OTHER]);
  });

  it("recomputes against the current grants: a proposal that no longer applies is refused", async () => {
    await reset();
    const shown = await page("/admin/public/default");
    expect(shown).toContain('name="versions" value="&gt;=2.0.0"');
    // Meanwhile `zeta/other`, which needs `>=2.0`, leaves the public grants.
    await writePublicGrants(env, [APP]);
    const stale = await add("/admin/public/add", "zeta/core", ["1.*", ">=2.0.0"]);
    expect(stale.status).toBe(400);
    expect(await stale.text()).toContain(
      "<code>&gt;=2.0.0</code> is not a current proposal for <code>zeta/core</code>",
    );
    expect(await readPublicGrants(env, { fresh: true })).toEqual([APP]);
    // The proposal that still applies goes through.
    expect((await add("/admin/public/add", "zeta/core", ["1.*"])).status).toBe(303);
    // And with no public package left, there is no dependency at all.
    await writePublicGrants(env, []);
    const gone = await add("/admin/public/add", "zeta/core", ["1.*"]);
    expect(gone.status).toBe(400);
    expect(await readPublicGrants(env, { fresh: true })).toEqual([]);
  });

  it("recomputes for a repository too, and does not look at the default registry's grants", async () => {
    await reset();
    await writePublicGrants(env, []);
    const ok = await add("/admin/public/repositories/zeta-repo/add", "zeta/core", ["1.*"]);
    expect(ok.status).toBe(303);
    const repositories = await readPublicRepositories(env, { fresh: true });
    await writePublicRepositories(
      env,
      repositories.map((r) => (r.id === "zeta-repo" ? { ...r, grants: [APP] } : r)),
    );
    const stale = await add("/admin/public/repositories/zeta-repo/add", "zeta/core", [">=2.0.0"]);
    expect(stale.status).toBe(400);
    expect(await stale.text()).toContain("is not a current proposal");
  });

  it("offers no form and refuses a post while the bucket is not the installation's own", async () => {
    await reset();
    const previous = await env.AUTH.get(INSTALLATION_ID_KEY);
    await env.AUTH.put(INSTALLATION_ID_KEY, "another-bucket");
    clearBucketCache();
    try {
      const html = await page("/admin/public/default");
      expect(html).toContain("cannot be read");
      expect(html).not.toContain("data-add-proposals");
      for (const path of ["/admin/public/add", "/admin/public/repositories/zeta-repo/add"]) {
        const res = await add(path, "zeta/core", ["1.*"]);
        expect(res.status, path).toBe(400);
        expect(await res.text()).toContain("cannot be read while the R2 bucket");
      }
    } finally {
      if (previous === null) await env.AUTH.delete(INSTALLATION_ID_KEY);
      else await env.AUTH.put(INSTALLATION_ID_KEY, previous);
      clearBucketCache();
    }
    expect(await readPublicGrants(env, { fresh: true })).toEqual([APP, OTHER]);
  });

  it("refuses cross-site posts", async () => {
    await reset();
    const cross = await post(
      "/admin/public/add",
      new URLSearchParams({ eco: "composer", package: "zeta/core", versions: "1.*" }).toString(),
      "https://evil.example",
    );
    expect(cross.status).toBe(403);
    expect(await readPublicGrants(env, { fresh: true })).toEqual([APP, OTHER]);
  });

  it("answers 404 for a repository that does not exist", async () => {
    const res = await add("/admin/public/repositories/nope/add", "zeta/core", ["1.*"]);
    expect(res.status).toBe(404);
  });

  it("core functions: an empty selection throws, a repository that is missing answers null", async () => {
    await reset();
    await expect(addPublicProposals(env, "composer", "zeta/core", [])).rejects.toThrow(
      "Select at least one",
    );
    expect(await addRepositoryProposals(env, "nope", "composer", "zeta/core", ["1.*"])).toBeNull();
    expect(await addPublicProposals(env, "composer", "zeta/core", ["1.*"])).toBe(true);
    expect(await addPublicProposals(env, "composer", "zeta/core", ["1.*"])).toBe(false);
  });
});

describe("Add to public: what anonymous clients can download afterwards", () => {
  it("on /public: a covered version is served, one outside the range is refused", async () => {
    await reset();
    expect((await anonymous("public", "1.5.0")).status).toBe(404);
    expect((await add("/admin/public/add", "zeta/core", ["1.*"])).status).toBe(303);
    expect((await anonymous("public", "1.0.0")).status).toBe(302);
    expect((await anonymous("public", "1.5.0")).status).toBe(302);
    // Outside the proposal's range, and never a version nobody requires.
    expect((await anonymous("public", "2.0.0")).status).toBe(404);
    expect((await anonymous("public", "3.0.0")).status).toBe(404);
    expect((await anonymous("public", "0.9.0")).status).toBe(404);
  });

  it("on a public repository's own host: the same", async () => {
    await reset();
    expect((await anonymous("site", "1.5.0")).status).toBe(404);
    const res = await add("/admin/public/repositories/zeta-repo/add", "zeta/core", ["1.*"]);
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/admin/public/repositories/zeta-repo?notice=added");
    expect((await anonymous("site", "1.0.0")).status).toBe(302);
    expect((await anonymous("site", "1.5.0")).status).toBe(302);
    expect((await anonymous("site", "2.0.0")).status).toBe(404);
    expect((await anonymous("site", "0.9.0")).status).toBe(404);
    // The default registry is untouched by the repository's grant.
    expect((await anonymous("public", "1.5.0")).status).toBe(404);
    const stored = (await readPublicRepositories(env, { fresh: true })).find(
      (r) => r.id === "zeta-repo",
    );
    expect(stored?.grants.at(-1)).toEqual({
      eco: "composer",
      package: "zeta/core",
      versions: "1.*",
      transitive: false,
      dependency: true,
    });
  });

  it("serves the second proposal once it is added too", async () => {
    await reset();
    await add("/admin/public/add", "zeta/core", ["1.*", ">=2.0.0"]);
    expect((await anonymous("public", "3.0.0")).status).toBe(302);
    expect((await anonymous("public", "0.9.0")).status).toBe(404);
  });
});

describe("a proposal that covers none of the missing versions", () => {
  const NEEDS_ONE = {
    eco: "composer" as const,
    package: "zeta/needs-one",
    versions: "*",
    transitive: false,
  };
  const NEEDS_TWO = {
    eco: "composer" as const,
    package: "zeta/needs-two",
    versions: "*",
    transitive: false,
  };
  const LIB_1_0_0 = {
    eco: "composer" as const,
    package: "zeta/lib",
    versions: "=1.0.0",
    transitive: false,
    dependency: true,
  };

  // `^1.0` is proposed as `1.*`, which is not granted but covers nothing: 1.0.0 is public already.
  async function arrange(): Promise<void> {
    await writePublicGrants(env, [NEEDS_ONE, NEEDS_TWO, LIB_1_0_0]);
  }

  it("is text on the page, not a box, and the other proposal stays tickable", async () => {
    await arrange();
    const html = await page("/admin/public/default");
    expect(html).not.toContain('name="versions" value="1.*"');
    expect(html).toContain("covers none of the missing versions");
    expect(html).toContain('name="versions" value="2.*"');
  });

  it("is refused by the server, which is why the page must not offer it", async () => {
    await arrange();
    const res = await add("/admin/public/add", "zeta/lib", ["1.*", "2.*"]);
    expect(res.status).toBe(400);
    expect(await readPublicGrants(env, { fresh: true })).toEqual([NEEDS_ONE, NEEDS_TWO, LIB_1_0_0]);
    const ok = await add("/admin/public/add", "zeta/lib", ["2.*"]);
    expect(ok.status).toBe(303);
  });
});
