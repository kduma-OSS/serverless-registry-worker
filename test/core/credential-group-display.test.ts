import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createCredential, readCredentialView, updateGrants } from "../../src/core/admin";
import { getCredential } from "../../src/core/auth";
import { ValidationError } from "../../src/core/errors";

const NOW = new Date("2026-12-22T10:00:00Z");
let count = 0;

async function create(extra: Record<string, unknown>) {
  const project = `display-${++count}`;
  const { credential } = await createCredential(env, { project, secret: null, ...extra }, NOW);
  return { project, credential };
}
const stored = async (project: string) =>
  JSON.parse((await env.AUTH.get(`cred:${project}`)) ?? "null") as Record<string, unknown>;

describe("group_display of a credential", () => {
  it("is full by default, stored only when it is not", async () => {
    const plain = await create({ roles: ["read"] });
    expect(plain.credential.group_display).toBe("full");
    expect(await stored(plain.project)).not.toHaveProperty("group_display");
    const chosen = await create({ roles: ["read"], group_display: "simplified" });
    expect(chosen.credential.group_display).toBe("simplified");
    expect((await stored(chosen.project)).group_display).toBe("simplified");
    expect((await getCredential(env, chosen.project, { fresh: true }))?.group_display).toBe(
      "simplified",
    );
  });

  it("reads an unknown stored value as full", async () => {
    const { project } = await create({ roles: ["read"], group_display: "off" });
    const record = { ...(await stored(project)), group_display: "some" };
    await env.AUTH.put(`cred:${project}`, JSON.stringify(record));
    await getCredential(env, project, { fresh: true });
    expect((await readCredentialView(env, project)).group_display).toBe("full");
  });

  it("is changed alone, kept by other changes and forgotten with the read role", async () => {
    const { project } = await create({ roles: ["read", "publish"] });
    expect((await updateGrants(env, project, { group_display: "off" })).group_display).toBe("off");
    const kept = await updateGrants(env, project, {
      read_grants: [{ eco: "npm", package: "@acme/sdk" }],
      include_public: true,
    });
    expect(kept).toMatchObject({ group_display: "off", include_public: true });
    const dropped = await updateGrants(env, project, { roles: ["publish"] });
    expect(dropped.group_display).toBe("off");
    expect(await stored(project)).not.toHaveProperty("group_display");
    const back = await updateGrants(env, project, { roles: ["read", "publish"] });
    expect(back.group_display).toBe("full");
  });

  it("refuses an unknown value, and anything but off without the read role", async () => {
    await expect(create({ roles: ["read"], group_display: true })).rejects.toBeInstanceOf(
      ValidationError,
    );
    await expect(create({ roles: ["publish"], group_display: "full" })).rejects.toThrow(
      "needs the read role",
    );
    // What the view of such a credential says can be sent back.
    const { project, credential } = await create({ roles: ["publish"], group_display: "off" });
    expect(credential.group_display).toBe("off");
    await expect(updateGrants(env, project, { group_display: "some" })).rejects.toThrow(
      "`group_display` must be",
    );
  });
});
