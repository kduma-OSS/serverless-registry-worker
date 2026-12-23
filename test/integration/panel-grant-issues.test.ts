import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  createSession,
  getCredential,
  putCredential,
  type CredentialRecord,
} from "../../src/core/auth";
import type { Grant } from "../../src/core/grants";
import type { MigrationIssue } from "../../src/core/grantMigration";
import {
  readPublicAccess,
  readPublicRepositories,
  writePublicGrants,
  writePublicRepositories,
} from "../../src/core/public";
import { ORIGIN, call, credential } from "./helpers";

/**
 * The actions on migration issues in the panel (docs/api.md 5.4): "Mark as reviewed",
 * "Replace with…" and "Remove", for a credential, the default public registry and a public
 * repository. Each is a form post that goes through the same write as `/api/v2` with
 * `resolveMigrationIssues`.
 */
let cookie: string;
let readerCookie: string;

const grant = (
  eco: Grant["eco"],
  pkg: string,
  versions: string,
  rest: Partial<Grant> = {},
): Grant => ({
  eco,
  package: pkg,
  versions,
  transitive: true,
  ...rest,
});

const NARROWED_RESULT = grant("composer", "acme/*", "1.2.*");
const UI = grant("npm", "@acme/ui", "1.*", { transitive: false });

const narrowed = (id: string, role: MigrationIssue["role"], result: Grant): MigrationIssue => ({
  id,
  role,
  status: "narrowed",
  original: { ...result, versions: "~1.2" },
  result,
  reason: "a tilde range became <b>1.2.*</b>",
});
const inactive = (id: string, role: MigrationIssue["role"], original: Grant): MigrationIssue => ({
  id,
  role,
  status: "unsupported",
  original,
  result: null,
  reason: "it excludes a version",
});

function post(path: string, fields: Record<string, string>, origin = ORIGIN, as = cookie) {
  return exports.default.fetch(
    new Request(`${ORIGIN}${path}`, {
      method: "POST",
      headers: { cookie: as, origin, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(fields).toString(),
      redirect: "manual",
    }),
  );
}

const html = async (path: string) => (await call("GET", path, { headers: { cookie } })).text();

async function stored(project: string): Promise<CredentialRecord> {
  const record = await getCredential(env, project, { fresh: true });
  if (record === null) throw new Error(`no credential ${project}`);
  return record;
}

/** Counts the KV writes `fn` makes. */
async function writes(fn: () => Promise<unknown>): Promise<number> {
  const put = vi.spyOn(env.AUTH, "put");
  try {
    await fn();
    return put.mock.calls.length;
  } finally {
    put.mockRestore();
  }
}

beforeAll(async () => {
  await credential("gi-root", "admin");
  cookie = `sreg_session=${await createSession(env, "gi-root")}`;
  await credential("gi-reader", "read");
  readerCookie = `sreg_session=${await createSession(env, "gi-reader")}`;
});

// ---------------------------------------------------------------------------------------------
// Credentials
// ---------------------------------------------------------------------------------------------

const FOO = grant("npm", "foo", "!=1.0.0", { transitive: false, dependency: true });
const BAR = grant("cargo", "bar", "~> 1");

async function seed(project = "gi-shop"): Promise<void> {
  await putCredential(env, {
    project,
    roles: ["read", "publish"],
    auth: [
      {
        type: "key",
        hash: "x".repeat(8),
        created: "2026-01-01T00:00:00Z",
        expires: null,
      },
    ],
    grants: {
      read: [NARROWED_RESULT, UI],
      publish: [grant("composer", "acme/sdk", "*")],
      yank: [],
      delete: [],
      deprecate: [],
    },
    migrationIssues: [
      narrowed("read-0", "read", NARROWED_RESULT),
      inactive("read-1", "read", FOO),
      inactive("publish-1", "publish", BAR),
    ],
  });
}

describe("a credential with migration issues", () => {
  it("shows the badge, the inactive grants and the needs-attention flag", async () => {
    await seed();
    const grants = await html("/admin/credentials/gi-shop?tab=grants");
    expect(grants).toContain('<span class="badge warn">narrowed by migration</span>');
    expect(grants).toContain("A tilde range became &lt;b&gt;1.2.*&lt;/b&gt;.");
    expect(grants).not.toContain("<b>1.2.*</b>");
    expect(grants).toContain("Original rule: <code>composer:acme/*:~1.2</code>");
    expect(grants).toContain("Inactive grants (need attention)");
    expect(grants).toContain("Original rule: <code>npm:foo:!=1.0.0:false:dependency</code>");
    expect(grants).toContain('action="/admin/credentials/gi-shop/grant-issues/read-1"');
    expect(grants).toContain('action="/admin/credentials/gi-shop/grant-issues/publish-1"');
    // Inactive grants are not rows of the editor.
    expect(grants).not.toContain('value="foo"');
    expect(grants).not.toContain('value="bar"');
    expect(await html("/admin/credentials")).toContain("data-needs-attention");
    expect(await html("/admin/credentials/gi-shop")).toContain("data-needs-attention");
  });

  it("marks a narrowed grant as reviewed: the id goes, nothing else changes", async () => {
    await seed();
    const res = await post("/admin/credentials/gi-shop/grant-issues/read-0", { action: "review" });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(
      "/admin/credentials/gi-shop?tab=grants&notice=reviewed",
    );
    const record = await stored("gi-shop");
    expect(record.migrationIssues.map((i) => i.id)).toEqual(["read-1", "publish-1"]);
    expect(record.grants.read).toEqual([NARROWED_RESULT, UI]);
    const page = await html("/admin/credentials/gi-shop?tab=grants&notice=reviewed");
    expect(page).toContain('<p class="notice" role="status">Marked as reviewed.</p>');
    expect(page).not.toContain("narrowed by migration");
    expect(page).toContain("Inactive grants (need attention)");
    // A notice named like an Object.prototype key is ignored, too.
    for (const key of ["constructor", "toString"]) {
      const page = await html(`/admin/credentials/gi-shop?tab=grants&notice=${key}`);
      expect(page).not.toContain('class="notice"');
      expect(page).not.toContain("native code");
    }
    // An unknown notice is ignored.
    expect(await html("/admin/credentials/gi-shop?tab=grants&notice=nope")).not.toContain(
      'class="notice"',
    );
  });

  it("replaces an inactive grant in ONE write: the new grant in its role list, the id gone", async () => {
    await seed();
    let res: Response | undefined;
    const count = await writes(async () => {
      res = await post("/admin/credentials/gi-shop/grant-issues/read-1", {
        action: "replace",
        versions: "1.* || 2.0.0-beta.*",
      });
    });
    expect(res?.status).toBe(303);
    expect(res?.headers.get("location")).toBe(
      "/admin/credentials/gi-shop?tab=grants&notice=replaced",
    );
    expect(count).toBe(1);
    const record = await stored("gi-shop");
    // The original grant's ecosystem, package, transitive and dependency, with the new versions.
    expect(record.grants.read).toEqual([
      NARROWED_RESULT,
      UI,
      {
        eco: "npm",
        package: "foo",
        versions: "1.* || 2.0.0-beta.*",
        transitive: false,
        dependency: true,
      },
    ]);
    expect(record.migrationIssues.map((i) => i.id)).toEqual(["read-0", "publish-1"]);
    // The other roles are untouched.
    expect(record.grants.publish).toEqual([grant("composer", "acme/sdk", "*")]);
  });

  it("stores the replacement in canonical form", async () => {
    await seed();
    await post("/admin/credentials/gi-shop/grant-issues/publish-1", {
      action: "replace",
      versions: "  1.*   ||   2.*  ",
    });
    const record = await stored("gi-shop");
    expect(record.grants.publish.at(-1)).toEqual(grant("cargo", "bar", "1.* || 2.*"));
    expect(record.migrationIssues.map((i) => i.id)).toEqual(["read-0", "read-1"]);
  });

  it("refuses an invalid replacement with the server's message and writes nothing", async () => {
    await seed();
    const before = await stored("gi-shop");
    let res: Response | undefined;
    const count = await writes(async () => {
      res = await post("/admin/credentials/gi-shop/grant-issues/read-1", {
        action: "replace",
        versions: "^1.2",
      });
    });
    expect(res?.status).toBe(400);
    expect(count).toBe(0);
    const text = (await res?.text()) ?? "";
    expect(text).toContain("<code>read</code> grant 3 (<code>npm:foo</code>)");
    expect(text).toContain("Grant <code>versions</code> is invalid: clause 1 <code>^1.2</code>");
    expect(text).toContain("Example:");
    // The page shows the grants tab again with the issue still there.
    expect(text).toContain("Inactive grants (need attention)");
    expect(text).toContain('<p class="error" role="alert">');
    expect(await stored("gi-shop")).toEqual(before);
  });

  it("refuses a blank replacement instead of reading it as *", async () => {
    await seed();
    const before = await stored("gi-shop");
    for (const versions of ["", "   "]) {
      const res = await post("/admin/credentials/gi-shop/grant-issues/read-1", {
        action: "replace",
        versions,
      });
      expect(res.status).toBe(400);
      expect(await res.text()).toContain("Give the versions to replace the inactive grant with");
    }
    const missing = await post("/admin/credentials/gi-shop/grant-issues/read-1", {
      action: "replace",
    });
    expect(missing.status).toBe(400);
    expect(await stored("gi-shop")).toEqual(before);
  });

  it("removes an inactive grant: only the id goes", async () => {
    await seed();
    const res = await post("/admin/credentials/gi-shop/grant-issues/read-1", {
      action: "remove",
      versions: "ignored",
    });
    expect(res.headers.get("location")).toBe(
      "/admin/credentials/gi-shop?tab=grants&notice=removed",
    );
    const record = await stored("gi-shop");
    expect(record.migrationIssues.map((i) => i.id)).toEqual(["read-0", "publish-1"]);
    expect(record.grants.read).toEqual([NARROWED_RESULT, UI]);
  });

  it("refuses an action that does not fit the issue, an unknown issue and an unknown action", async () => {
    await seed();
    const before = await stored("gi-shop");
    const cases: [string, Record<string, string>, number][] = [
      ["read-0", { action: "remove" }, 400],
      ["read-0", { action: "replace", versions: "1.*" }, 400],
      ["read-1", { action: "review" }, 400],
      ["read-99", { action: "review" }, 404],
      ["read-1", { action: "delete" }, 400],
      ["read-1", {}, 400],
    ];
    for (const [id, fields, status] of cases) {
      const res = await post(`/admin/credentials/gi-shop/grant-issues/${id}`, fields);
      expect(res.status, `${id} ${JSON.stringify(fields)}`).toBe(status);
    }
    expect(await stored("gi-shop")).toEqual(before);
    const none = await post("/admin/credentials/nobody/grant-issues/read-0", { action: "review" });
    expect(none.status).toBe(404);
  });

  it("refuses cross-site posts and non-admins", async () => {
    await seed();
    const before = await stored("gi-shop");
    const cross = await post(
      "/admin/credentials/gi-shop/grant-issues/read-0",
      { action: "review" },
      "https://evil.example",
    );
    expect(cross.status).toBe(403);
    const reader = await post(
      "/admin/credentials/gi-shop/grant-issues/read-0",
      { action: "review" },
      ORIGIN,
      readerCookie,
    );
    expect(reader.status).toBe(403);
    const anonymous = await post(
      "/admin/credentials/gi-shop/grant-issues/read-0",
      { action: "review" },
      ORIGIN,
      "",
    );
    expect(anonymous.status).toBe(303);
    expect(await stored("gi-shop")).toEqual(before);
  });

  it("keeps the unrelated issues when the grants are saved, and drops a narrowed one that was edited", async () => {
    await seed();
    const patch = (read_grants: unknown[]) =>
      call("PATCH", "/api/v2/credentials/gi-shop", {
        headers: { cookie, "x-requested-with": "fetch" },
        body: { read_grants },
      });
    // The page sends back the rows it shows: the active grants, unchanged.
    expect((await patch([NARROWED_RESULT, UI])).status).toBe(200);
    expect((await stored("gi-shop")).migrationIssues.map((i) => i.id)).toEqual([
      "read-0",
      "read-1",
      "publish-1",
    ]);
    // Editing the narrowed grant ends its issue; the inactive ones stay.
    expect((await patch([{ ...NARROWED_RESULT, versions: "1.3.*" }, UI])).status).toBe(200);
    expect((await stored("gi-shop")).migrationIssues.map((i) => i.id)).toEqual([
      "read-1",
      "publish-1",
    ]);
    // Removing a grant does too; saving the other role's list leaves the issue of this one.
    await seed();
    expect((await patch([UI])).status).toBe(200);
    expect((await stored("gi-shop")).migrationIssues.map((i) => i.id)).toEqual([
      "read-1",
      "publish-1",
    ]);
    // Never an inactive grant as a row: the saved list holds active grants only.
    expect((await stored("gi-shop")).grants.read).toEqual([UI]);
  });

  it("drops the issues of a role removed from the credential", async () => {
    await seed();
    const patched = await call("PATCH", "/api/v2/credentials/gi-shop", {
      headers: { cookie, "x-requested-with": "fetch" },
      body: { roles: ["read"] },
    });
    expect(patched.status).toBe(200);
    expect((await stored("gi-shop")).migrationIssues.map((i) => i.id)).toEqual([
      "read-0",
      "read-1",
    ]);
    const page = await html("/admin/credentials/gi-shop?tab=grants");
    expect(page).not.toContain('data-inactive-grants="publish"');
  });
});

// ---------------------------------------------------------------------------------------------
// The default public registry and a public repository
// ---------------------------------------------------------------------------------------------

const PUBLIC_RESULT = grant("npm", "@acme/sdk", "1.*", { transitive: false });
const PUBLIC_INACTIVE = grant("composer", "acme/old", "~> 1", {
  transitive: false,
  dependency: true,
});

async function seedPublic(): Promise<void> {
  await writePublicGrants(env, [PUBLIC_RESULT], Date.now(), [
    narrowed("read-0", "read", PUBLIC_RESULT),
    inactive("read-1", "read", PUBLIC_INACTIVE),
  ]);
}

async function seedRepository(id = "gi-repo"): Promise<void> {
  const repositories = await readPublicRepositories(env, { fresh: true });
  const without = repositories.filter((r) => r.id !== id);
  await writePublicRepositories(env, [
    ...without,
    {
      id,
      name: "Issues",
      hosts: [`${id}.example.com`],
      grants: [PUBLIC_RESULT],
      group_display: "off",
      migrationIssues: [
        narrowed("read-0", "read", PUBLIC_RESULT),
        inactive("read-1", "read", PUBLIC_INACTIVE),
      ],
    },
  ]);
}

const repository = async (id = "gi-repo") =>
  (await readPublicRepositories(env, { fresh: true })).find((r) => r.id === id);

describe("the default public registry with migration issues", () => {
  it("shows the badge, the inactive grants and the flag on the list", async () => {
    await seedPublic();
    const page = await html("/admin/public/default");
    expect(page).toContain("narrowed by migration");
    expect(page).toContain("Original rule: <code>composer:acme/old:~&gt; 1:dependency</code>");
    expect(page).toContain('action="/admin/public/grant-issues/read-1"');
    expect(page).toContain("data-needs-attention");
    expect(await html("/admin/public")).toContain("data-needs-attention");
  });

  it("marks reviewed, removes and replaces, each in one write", async () => {
    await seedPublic();
    let res: Response | undefined;
    expect(
      await writes(async () => {
        res = await post("/admin/public/grant-issues/read-0", { action: "review" });
      }),
    ).toBe(1);
    expect(res?.headers.get("location")).toBe("/admin/public/default?notice=reviewed");
    expect((await readPublicAccess(env, { fresh: true })).migrationIssues.map((i) => i.id)).toEqual(
      ["read-1"],
    );

    await seedPublic();
    expect(
      await writes(async () => {
        res = await post("/admin/public/grant-issues/read-1", { action: "remove" });
      }),
    ).toBe(1);
    expect(res?.headers.get("location")).toBe("/admin/public/default?notice=removed");
    const afterRemove = await readPublicAccess(env, { fresh: true });
    expect(afterRemove.grants).toEqual([PUBLIC_RESULT]);
    expect(afterRemove.migrationIssues.map((i) => i.id)).toEqual(["read-0"]);

    await seedPublic();
    expect(
      await writes(async () => {
        res = await post("/admin/public/grant-issues/read-1", {
          action: "replace",
          versions: ">=1.0.0 <2.0.0 @pre",
        });
      }),
    ).toBe(1);
    expect(res?.headers.get("location")).toBe("/admin/public/default?notice=replaced");
    const access = await readPublicAccess(env, { fresh: true });
    expect(access.grants).toEqual([
      PUBLIC_RESULT,
      {
        eco: "composer",
        package: "acme/old",
        versions: ">=1.0.0 <2.0.0 @pre",
        transitive: false,
        dependency: true,
      },
    ]);
    expect(access.migrationIssues.map((i) => i.id)).toEqual(["read-0"]);
    expect(await html("/admin/public/default?notice=replaced")).toContain(
      "The inactive grant is replaced.",
    );
  });

  it("refuses an invalid replacement and writes nothing", async () => {
    await seedPublic();
    const before = await readPublicAccess(env, { fresh: true });
    let res: Response | undefined;
    const count = await writes(async () => {
      res = await post("/admin/public/grant-issues/read-1", {
        action: "replace",
        versions: "~1.2",
      });
    });
    expect(res?.status).toBe(400);
    expect(count).toBe(0);
    expect(await res?.text()).toContain("Grant <code>versions</code> is invalid");
    expect(await readPublicAccess(env, { fresh: true })).toEqual(before);
    const blank = await post("/admin/public/grant-issues/read-1", {
      action: "replace",
      versions: " ",
    });
    expect(blank.status).toBe(400);
    expect((await post("/admin/public/grant-issues/read-7", { action: "remove" })).status).toBe(
      404,
    );
    expect(await readPublicAccess(env, { fresh: true })).toEqual(before);
  });

  it("refuses cross-site posts", async () => {
    await seedPublic();
    const before = await readPublicAccess(env, { fresh: true });
    const cross = await post(
      "/admin/public/grant-issues/read-0",
      { action: "review" },
      "https://evil.example",
    );
    expect(cross.status).toBe(403);
    expect(await readPublicAccess(env, { fresh: true })).toEqual(before);
  });

  it("keeps the issues when the grants are saved with PUT, like the panel's form does", async () => {
    await seedPublic();
    const put = await call("PUT", "/api/v2/public-access", {
      headers: { cookie, "x-requested-with": "fetch" },
      body: { grants: [PUBLIC_RESULT] },
    });
    expect(put.status).toBe(200);
    expect((await readPublicAccess(env, { fresh: true })).migrationIssues.map((i) => i.id)).toEqual(
      ["read-0", "read-1"],
    );
  });
});

describe("a public repository with migration issues", () => {
  it("shows the badge, the inactive grants and the flag", async () => {
    await seedRepository();
    const page = await html("/admin/public/repositories/gi-repo");
    expect(page).toContain("narrowed by migration");
    expect(page).toContain('action="/admin/public/repositories/gi-repo/grant-issues/read-1"');
    expect(page).toContain("Original rule: <code>composer:acme/old:~&gt; 1:dependency</code>");
    expect(await html("/admin/public")).toContain("data-needs-attention");
  });

  it("marks reviewed, removes and replaces, each in one write", async () => {
    await seedRepository();
    let res: Response | undefined;
    expect(
      await writes(async () => {
        res = await post("/admin/public/repositories/gi-repo/grant-issues/read-0", {
          action: "review",
        });
      }),
    ).toBe(1);
    expect(res?.headers.get("location")).toBe("/admin/public/repositories/gi-repo?notice=reviewed");
    expect((await repository())?.migrationIssues.map((i) => i.id)).toEqual(["read-1"]);

    await seedRepository();
    await post("/admin/public/repositories/gi-repo/grant-issues/read-1", { action: "remove" });
    expect((await repository())?.migrationIssues.map((i) => i.id)).toEqual(["read-0"]);
    expect((await repository())?.grants).toEqual([PUBLIC_RESULT]);

    await seedRepository();
    expect(
      await writes(async () => {
        res = await post("/admin/public/repositories/gi-repo/grant-issues/read-1", {
          action: "replace",
          versions: "1.2.0-* || =1.2.0",
        });
      }),
    ).toBe(1);
    expect(res?.headers.get("location")).toBe("/admin/public/repositories/gi-repo?notice=replaced");
    const settled = await repository();
    expect(settled?.grants).toEqual([
      PUBLIC_RESULT,
      {
        eco: "composer",
        package: "acme/old",
        versions: "1.2.0-* || =1.2.0",
        transitive: false,
        dependency: true,
      },
    ]);
    expect(settled?.migrationIssues.map((i) => i.id)).toEqual(["read-0"]);
    // The hosts and the name are not touched.
    expect(settled?.hosts).toEqual(["gi-repo.example.com"]);
    expect(settled?.name).toBe("Issues");
  });

  it("refuses an invalid replacement, an unknown issue and an unknown repository", async () => {
    await seedRepository();
    const before = await repository();
    let res: Response | undefined;
    const count = await writes(async () => {
      res = await post("/admin/public/repositories/gi-repo/grant-issues/read-1", {
        action: "replace",
        versions: "x.*",
      });
    });
    expect(res?.status).toBe(400);
    expect(count).toBe(0);
    expect(await res?.text()).toContain("Grant <code>versions</code> is invalid");
    expect(
      (await post("/admin/public/repositories/gi-repo/grant-issues/read-9", { action: "remove" }))
        .status,
    ).toBe(404);
    expect(
      (await post("/admin/public/repositories/nope/grant-issues/read-1", { action: "remove" }))
        .status,
    ).toBe(404);
    expect(await repository()).toEqual(before);
  });

  it("refuses cross-site posts", async () => {
    await seedRepository();
    const before = await repository();
    const cross = await post(
      "/admin/public/repositories/gi-repo/grant-issues/read-0",
      { action: "review" },
      "https://evil.example",
    );
    expect(cross.status).toBe(403);
    expect(await repository()).toEqual(before);
  });

  it("keeps the issues of a repository when its grants are saved with PATCH", async () => {
    await seedRepository();
    const patch = await call("PATCH", "/api/v2/public-repositories/gi-repo", {
      headers: { cookie, "x-requested-with": "fetch" },
      body: { grants: [PUBLIC_RESULT] },
    });
    expect(patch.status).toBe(200);
    expect((await repository())?.migrationIssues.map((i) => i.id)).toEqual(["read-0", "read-1"]);
  });
});
