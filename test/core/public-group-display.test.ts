import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { ValidationError } from "../../src/core/errors";
import {
  PUBLIC_ACCESS_KEY,
  addPublicGrant,
  parsePublicAccess,
  patchPublicAccess,
  readPublicAccess,
  replacePublicGrants,
  resetPublicCache,
  settlePublicIssue,
  writePublicAccess,
  writePublicGrants,
} from "../../src/core/public";
import type { Grant } from "../../src/core/grants";
import type { MigrationIssue } from "../../src/core/grantMigration";

const SDK: Grant = { eco: "npm", package: "@acme/sdk", versions: "*", transitive: false };
const ISSUE: MigrationIssue = {
  id: "read-1",
  role: "read",
  status: "unsupported",
  original: { eco: "npm", package: "@acme/old", versions: "x || y", transitive: false },
  result: null,
  reason: "not a version requirement",
};

const stored = async () =>
  JSON.parse((await env.AUTH.get(PUBLIC_ACCESS_KEY)) ?? "null") as Record<string, unknown>;
const display = async () => (await readPublicAccess(env, { fresh: true })).group_display;

describe("group_display of the default public registry", () => {
  beforeEach(async () => {
    resetPublicCache();
    await writePublicAccess(env, {
      grants: [SDK],
      migrationIssues: [ISSUE],
      group_display: "simplified",
    });
  });

  it("is off for a missing, older or unknown value, and stored only when it is not", async () => {
    expect(parsePublicAccess(null).group_display).toBe("off");
    expect(parsePublicAccess({ grants: [SDK], grantSyntax: 2 }).group_display).toBe("off");
    expect(parsePublicAccess({ grants: [], group_display: true }).group_display).toBe("off");
    expect((await stored()).group_display).toBe("simplified");
    await patchPublicAccess(env, { group_display: "off" });
    expect(await stored()).not.toHaveProperty("group_display");
  });

  it("is kept by every write of the grants", async () => {
    await writePublicGrants(env, [SDK]);
    expect(await display()).toBe("simplified");
    expect(await addPublicGrant(env, "npm", "@acme/http", "1.*")).toBe(true);
    expect(await display()).toBe("simplified");
    await settlePublicIssue(env, "read-1", "remove");
    expect(await display()).toBe("simplified");
    expect((await replacePublicGrants(env, [], [])).group_display).toBe("simplified");
    expect(await display()).toBe("simplified");
    // The isolate's copy says the same.
    expect((await readPublicAccess(env)).group_display).toBe("simplified");
  });

  it("is changed alone by a PATCH, which keeps the grants and issues", async () => {
    const access = await patchPublicAccess(env, { group_display: "full" });
    expect(access).toEqual({ grants: [SDK], migrationIssues: [ISSUE], group_display: "full" });
    expect(await display()).toBe("full");
    for (const body of [{}, { group_display: "on" }, { group_display: "off", grants: [] }]) {
      await expect(patchPublicAccess(env, body)).rejects.toBeInstanceOf(ValidationError);
    }
    expect(await display()).toBe("full");
  });
});
