import { createExecutionContext, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Env } from "../../src/env";
import worker from "../../src/index";
import type { Grant } from "../../src/core/grants";
import { call, credential, ORIGIN } from "./helpers";

const GRANTS: Grant[] = [{ eco: "oci", package: "acme/**", versions: "*" }];
const SHA256 = "0".repeat(64);

function upload(version: string) {
  return {
    eco: "oci",
    name: "acme/team/api",
    version,
    files: [{ name: `sha256-${SHA256}`, size: 1, sha256: SHA256, role: "manifest" }],
    manifest: {},
  };
}

/** `publish/init` on an installation with the given `ECOSYSTEMS`. */
async function init(ecosystems: string | undefined, version: string, token: string) {
  const request = new Request(`${ORIGIN}/api/v1/publish/init`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(upload(version)),
  });
  const response = await worker.fetch(
    request as Parameters<typeof worker.fetch>[0],
    { ...env, ECOSYSTEMS: ecosystems } as unknown as Env,
    createExecutionContext(),
  );
  return { status: response.status, body: await response.json<Record<string, unknown>>() };
}

describe("the oci ecosystem", () => {
  it("refuses an invalid publish, enabled or not, and leaves nothing behind", async () => {
    const token = await credential("oci-publisher", "publish", GRANTS);
    const invalid = { status: 400, body: { error: "invalid_request" } };
    expect(await init("oci", "latest", token)).toMatchObject(invalid);
    // Without a graph.
    expect(await init("oci", "1.4.2", token)).toMatchObject(invalid);
    expect(await init(undefined, "1.4.2", token)).toMatchObject(invalid);
    expect(await init("", "1.4.2", token)).toMatchObject(invalid);
    expect((await env.R2_BUCKET.list({ prefix: "_staging/" })).objects).toEqual([]);
    expect((await env.R2_BUCKET.list({ prefix: "oci/" })).objects).toEqual([]);
  });

  it("is not served under its own name, nor at all while it is disabled", async () => {
    const token = await credential("oci-reader", "read", GRANTS);
    for (const path of ["/oci/", "/oci/acme/api", "/oci/v2/", "/oci/acme/api/tags/list"]) {
      expect((await call("GET", path, { token })).status, path).toBe(404);
    }
    for (const ecosystems of [undefined, "", "npm"]) {
      const response = await worker.fetch(
        new Request(`${ORIGIN}/v2/`, {
          headers: { authorization: `Bearer ${token}` },
        }) as Parameters<typeof worker.fetch>[0],
        { ...env, ECOSYSTEMS: ecosystems } as unknown as Env,
        createExecutionContext(),
      );
      expect(response.status, ecosystems).toBe(404);
    }
    const packages = await call("GET", "/api/v1/packages", { token });
    expect(packages.status).toBe(200);
    expect(await packages.json()).toEqual({ packages: [] });
  });
});
