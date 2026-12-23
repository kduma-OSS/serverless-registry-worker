import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createCredential, updateGrants } from "../../src/core/admin";
import {
  getCredential,
  includesPublicGrants,
  putCredential,
  type Identity,
} from "../../src/core/auth";
import { ValidationError } from "../../src/core/errors";
import { withPublicGrants, writePublicGrants } from "../../src/core/public";

const NOW = new Date("2026-11-30T10:00:00Z");
let counter = 0;
const unique = (prefix: string) => `${prefix}${++counter}`;

async function code(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof ValidationError) return err.code;
    throw err;
  }
  return "ok";
}

const READ = [{ eco: "cargo" as const, package: "acme-own", versions: "*", transitive: true }];
const PUBLIC = [{ eco: "cargo" as const, package: "acme-open", versions: "*", transitive: false }];

function identity(roles: Identity["roles"], includePublic: boolean, grants = READ): Identity {
  return {
    project: "x",
    roles,
    grants: { read: grants, publish: [], yank: [], delete: [], deprecate: [] },
    record: {
      project: "x",
      roles,
      auth: [],
      grants: { read: grants, publish: [], yank: [], delete: [], deprecate: [] },
      migrationIssues: [],
      ...(includePublic ? { include_public: true } : {}),
    },
    entryId: "e",
  };
}

describe("include_public on credentials", () => {
  it("defaults to false and is stored only when true", async () => {
    const plain = unique("plain-");
    const res = await createCredential(env, { project: plain, kind: "read", secret: null }, NOW);
    expect(res.credential.include_public).toBe(false);
    expect((await getCredential(env, plain, { fresh: true }))?.include_public).toBeUndefined();
    const open = unique("open-");
    const created = await createCredential(
      env,
      { project: open, roles: ["read"], include_public: true, secret: null },
      NOW,
    );
    expect(created.credential.include_public).toBe(true);
    expect((await getCredential(env, open, { fresh: true }))?.include_public).toBe(true);
  });

  it("needs a boolean and the read role", async () => {
    const body = (extra: Record<string, unknown>) => ({
      project: unique("bad-"),
      secret: null,
      ...extra,
    });
    expect(
      await code(createCredential(env, body({ roles: ["read"], include_public: "yes" }), NOW)),
    ).toBe("invalid_request");
    expect(
      await code(createCredential(env, body({ roles: ["publish"], include_public: true }), NOW)),
    ).toBe("invalid_request");
    expect(
      await code(createCredential(env, body({ roles: ["publish"], include_public: false }), NOW)),
    ).toBe("ok");
  });

  it("is changed alone by PATCH and cleared when read is removed", async () => {
    const project = unique("patch-");
    await createCredential(env, { project, roles: ["read", "publish"], secret: null }, NOW);
    expect((await updateGrants(env, project, { include_public: true })).include_public).toBe(true);
    // Another change keeps it.
    const kept = await updateGrants(env, project, { read_grants: READ });
    expect(kept.include_public).toBe(true);
    const dropped = await updateGrants(env, project, { roles: ["publish"] });
    expect(dropped.include_public).toBe(false);
    expect((await getCredential(env, project, { fresh: true }))?.include_public).toBeUndefined();
    expect(await code(updateGrants(env, project, { include_public: true }))).toBe(
      "invalid_request",
    );
  });

  it("applies roles before the flag in one PATCH", async () => {
    const project = unique("roles-");
    await createCredential(env, { project, roles: ["publish"], secret: null }, NOW);
    expect(
      await code(updateGrants(env, project, { roles: ["publish"], include_public: true })),
    ).toBe("invalid_request");
    const both = await updateGrants(env, project, {
      roles: ["read", "publish"],
      include_public: true,
    });
    expect(both.include_public).toBe(true);
    // Removing read and adding it back leaves the flag off.
    await updateGrants(env, project, { roles: ["publish"] });
    const back = await updateGrants(env, project, { roles: ["read", "publish"] });
    expect(back.include_public).toBe(false);
  });

  it("answers 400 for a malformed value before looking at other credentials", async () => {
    const project = unique("admin-");
    await createCredential(env, { project, kind: "admin" }, NOW);
    expect(await code(updateGrants(env, project, { include_public: "no" }))).toBe(
      "invalid_request",
    );
    expect((await updateGrants(env, project, { include_public: false })).include_public).toBe(
      false,
    );
  });

  it("takes the flag with the legacy kind too", async () => {
    const project = unique("legacy-");
    const res = await createCredential(
      env,
      { project, kind: "read", include_public: true, secret: null },
      NOW,
    );
    expect(res.credential.include_public).toBe(true);
  });

  it("survives reading a stored record", async () => {
    const project = unique("stored-");
    await putCredential(env, {
      project,
      roles: ["read"],
      auth: [],
      grants: { read: READ, publish: [], yank: [], delete: [], deprecate: [] },
      include_public: true,
      migrationIssues: [],
    });
    const record = await getCredential(env, project, { fresh: true });
    expect(record === null ? false : includesPublicGrants(record)).toBe(true);
  });
});

describe("withPublicGrants", () => {
  it("adds the public grants for a read identity with the flag", async () => {
    await writePublicGrants(env, PUBLIC);
    const reading = await withPublicGrants(env, identity(["read"], true));
    expect(reading.grants.read).toEqual([...READ, ...PUBLIC]);
  });

  it("leaves every other identity alone", async () => {
    await writePublicGrants(env, PUBLIC);
    for (const id of [
      identity(["read"], false),
      identity(["admin", "read"], true),
      identity(["publish"], true),
      identity(["yank"], true),
    ]) {
      expect(await withPublicGrants(env, id)).toBe(id);
    }
    await writePublicGrants(env, []);
    const flagged = identity(["read"], true);
    expect(await withPublicGrants(env, flagged)).toBe(flagged);
  });
});
