import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { handleApi } from "../../src/api";
import { clearBucketCache, INSTALLATION_ID_KEY } from "../../src/core/bucket";
import type { GrantCheck } from "../../src/core/grantcheck";
import {
  call,
  credential,
  ORIGIN,
  publishComposer,
  setPublicGrants,
  type ErrorBody,
} from "./helpers";

let admin: string;

/**
 * The registry: `gcheck/app` 1.0.0 → `gcheck/lib` ^1.0 and `gcheck/old` ^1.0 (whose only
 * version is yanked); `gcheck/lib` 1.0.0 → `gcheck/core` ^1.0; `gcheck/broken` 1.0.0 →
 * `gcheck/core` ^9.0 (no such version); `gcheck/core` 1.0.0 and 1.1.0; `gcheck/pub` 1.0.0.
 */
beforeAll(async () => {
  admin = await credential("gcheck-admin", "admin");
  const ci = await credential("gcheck-ci", "publish", [
    { eco: "composer", package: "gcheck/*", versions: "*" },
  ]);
  const versions: [string, string, Record<string, string>][] = [
    ["gcheck/core", "1.0.0", {}],
    ["gcheck/core", "1.1.0", {}],
    ["gcheck/lib", "1.0.0", { "gcheck/core": "^1.0" }],
    ["gcheck/old", "1.0.0", {}],
    ["gcheck/app", "1.0.0", { "gcheck/lib": "^1.0", "gcheck/old": "^1.0" }],
    ["gcheck/broken", "1.0.0", { "gcheck/core": "^9.0" }],
    ["gcheck/pub", "1.0.0", {}],
  ];
  for (const [name, version, require] of versions) {
    const res = await publishComposer(ci, name, version, `${name}@${version}`, {
      require: { php: "^8.1", ...require },
    });
    expect(res.status).toBe(201);
  }
  const yank = await call("POST", "/api/v1/packages/composer/gcheck%2Fold/1.0.0/yank", {
    token: admin,
  });
  expect(yank.status).toBe(200);
});

function grant(pkg: string, options: Record<string, unknown> = {}) {
  return { eco: "composer" as const, package: pkg, versions: "*", ...options };
}

async function check(body: unknown, token = admin): Promise<Response> {
  return call("POST", "/api/v1/grants/check", { token, body });
}

async function result(body: unknown): Promise<GrantCheck> {
  const res = await check(body);
  expect(res.status).toBe(200);
  return res.json<GrantCheck>();
}

describe("POST /api/v1/grants/check: access and validation", () => {
  it("is for admins only", async () => {
    const body = { grants: [grant("gcheck/lib")] };
    expect((await call("POST", "/api/v1/grants/check", { body })).status).toBe(401);
    const reader = await credential("gcheck-reader", "read", [grant("gcheck/*")]);
    const publisher = await credential("gcheck-publisher", "publish", [grant("gcheck/*")]);
    for (const token of [reader, publisher]) {
      const res = await check(body, token);
      expect(res.status).toBe(403);
      expect((await res.json<ErrorBody>()).error).toBe("forbidden");
    }
  });

  it("rejects a missing or malformed grant list, an unknown role and an unknown field", async () => {
    const cases: [unknown, string][] = [
      [{}, "`grants` is required."],
      [{ grants: "composer:gcheck/lib" }, "`grants` must be an array."],
      [{ grants: [{ eco: "composer", package: "gcheck/lib", versions: "not a range" }] }, ""],
      [{ grants: [{ eco: "nope", package: "gcheck/lib", versions: "*" }] }, ""],
      [{ grants: [], role: "admin" }, "`role` must be one of read, publish, yank and delete."],
      [{ grants: [], include_public: "yes" }, "`include_public` must be a boolean."],
      [{ grants: [], roles: ["read"] }, "Unknown field `roles`."],
    ];
    for (const [body, message] of cases) {
      const res = await check(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      const error = await res.json<ErrorBody>();
      expect(error.error).toBe("invalid_request");
      if (message !== "") expect(error.message).toBe(message);
    }
  });

  it("answers 503 bucket_mismatch while the bucket check fails", async () => {
    const previous = await env.AUTH.get(INSTALLATION_ID_KEY);
    await env.AUTH.put(INSTALLATION_ID_KEY, "another-bucket");
    clearBucketCache();
    try {
      const res = await check({ grants: [grant("gcheck/lib")] });
      expect(res.status).toBe(503);
      expect((await res.json<ErrorBody>()).error).toBe("bucket_mismatch");
    } finally {
      if (previous === null) await env.AUTH.delete(INSTALLATION_ID_KEY);
      else await env.AUTH.put(INSTALLATION_ID_KEY, previous);
      clearBucketCache();
    }
  });
});

describe("POST /api/v1/grants/check: the analysis", () => {
  it("counts what each grant matches and what the access reaches", async () => {
    expect(
      await result({
        grants: [grant("gcheck/lib"), grant("gcheck/core", { versions: ">=1.1.0 <2.0.0" })],
      }),
    ).toEqual({
      grants: [
        { packages: 1, versions: 1 },
        { packages: 1, versions: 1 },
      ],
      packages: [
        {
          eco: "composer",
          name: "gcheck/core",
          versions: 2,
          explicit: 1,
          transitive: 1,
          via: ["gcheck/lib"],
          dependency: false,
        },
        {
          eco: "composer",
          name: "gcheck/lib",
          versions: 1,
          explicit: 1,
          transitive: 0,
          via: [],
          dependency: false,
        },
      ],
      warnings: [],
      yankCheckIncomplete: false,
    });
  });

  it("warns about a wildcard that matches nothing", async () => {
    const check = await result({ grants: [grant("gcheck/nothing-*")] });
    expect(check.grants).toEqual([{ packages: 0, versions: 0 }]);
    expect(check.packages).toEqual([]);
    expect(check.warnings).toEqual([
      {
        code: "no_match",
        grant: 0,
        eco: "composer",
        package: "gcheck/nothing-*",
        message: "No composer package matches gcheck/nothing-*.",
      },
    ]);
  });

  it("warns about a grant that is not transitive while its dependencies are closed", async () => {
    const check = await result({ grants: [grant("gcheck/lib", { transitive: false })] });
    expect(check.warnings).toEqual([
      {
        code: "not_transitive",
        grant: 0,
        eco: "composer",
        package: "gcheck/core",
        constraint: "^1.0",
        requiredBy: ["gcheck/lib"],
        message:
          "gcheck/lib depends on gcheck/core ^1.0, which no grant opens: this grant is not transitive.",
      },
    ]);
    expect(check.packages.map((p) => p.name)).toEqual(["gcheck/lib"]);
  });

  it("warns about a dependency no stored version satisfies", async () => {
    const check = await result({ grants: [grant("gcheck/broken")] });
    expect(check.warnings).toEqual([
      {
        code: "unsatisfiable",
        eco: "composer",
        package: "gcheck/core",
        constraint: "^9.0",
        requiredBy: ["gcheck/broken"],
        message: "No stored version of gcheck/core satisfies ^9.0, required by gcheck/broken.",
      },
    ]);
  });

  it("warns about a dependency whose satisfying versions are all yanked", async () => {
    const check = await result({ grants: [grant("gcheck/app")] });
    expect(check.warnings).toEqual([
      {
        code: "all_yanked",
        eco: "composer",
        package: "gcheck/old",
        constraint: "^1.0",
        requiredBy: ["gcheck/app"],
        message:
          "Every version of gcheck/old that satisfies ^1.0 is yanked, required by gcheck/app.",
      },
    ]);
    expect(check.yankCheckIncomplete).toBe(false);
    expect(check.packages.map((p) => [p.name, p.explicit, p.transitive])).toEqual([
      ["gcheck/app", 1, 0],
      ["gcheck/core", 0, 2],
      ["gcheck/lib", 0, 1],
      ["gcheck/old", 0, 1],
    ]);
  });

  it("counts the public grants as explicit ones with include_public", async () => {
    await setPublicGrants(admin, [grant("gcheck/pub")]);
    const repository = await call("POST", "/api/v2/public-repositories", {
      token: admin,
      body: {
        id: "gcheck",
        hosts: ["gcheck.example.com"],
        grants: [grant("gcheck/core", { versions: "=1.0.0" })],
      },
    });
    expect(repository.status).toBe(201);
    const grants = [grant("gcheck/lib")];
    const without = await result({ grants });
    expect(without.packages.map((p) => p.name)).toEqual(["gcheck/core", "gcheck/lib"]);
    const withPublic = await result({ grants, include_public: true });
    expect(withPublic.grants).toEqual([{ packages: 1, versions: 1 }]);
    expect(withPublic.packages.map((p) => [p.name, p.explicit, p.transitive])).toEqual([
      ["gcheck/core", 1, 1],
      ["gcheck/lib", 1, 0],
      ["gcheck/pub", 1, 0],
    ]);
    // Only `read` reads the public grants.
    const publish = await result({ grants, include_public: true, role: "publish" });
    expect(publish.packages).toEqual([]);
  });

  it("only matches the grants of the other roles", async () => {
    const grants = [grant("gcheck/broken"), grant("gcheck/lib", { transitive: false })];
    expect(await result({ grants, role: "publish" })).toEqual({
      grants: [
        { packages: 1, versions: 1 },
        { packages: 1, versions: 1 },
      ],
      packages: [],
      warnings: [],
      yankCheckIncomplete: false,
    });
    const nothing = await result({ grants: [grant("gcheck/nothing-*")], role: "delete" });
    expect(nothing.warnings.map((w) => w.code)).toEqual(["no_match"]);
  });

  it("reports a grant of a disabled ecosystem without analysing it", async () => {
    const url = new URL(`${ORIGIN}/api/v1/grants/check`);
    const request = new Request(url, {
      method: "POST",
      headers: { authorization: `Bearer ${admin}`, "content-type": "application/json" },
      body: JSON.stringify({
        grants: [{ eco: "npm", package: "@acme/*", versions: "*" }, grant("gcheck/lib")],
      }),
    });
    const res = await handleApi(request, { ...env, ECOSYSTEMS: "composer" }, url);
    expect(res.status).toBe(200);
    const check = await res.json<GrantCheck>();
    expect(check.grants).toEqual([
      { packages: 0, versions: 0 },
      { packages: 1, versions: 1 },
    ]);
    expect(check.warnings).toEqual([
      {
        code: "ecosystem_disabled",
        grant: 0,
        eco: "npm",
        package: "@acme/*",
        message: "The npm ecosystem is not enabled; the grant takes effect once it is.",
      },
    ]);
  });

  it("writes nothing to KV or R2", async () => {
    await setPublicGrants(admin, [grant("gcheck/pub")]);
    const snapshot = async () => {
      const keys = (await env.AUTH.list()).keys.map((k) => k.name);
      const objects = (await env.R2_BUCKET.list()).objects.map((o) => `${o.key} ${o.etag}`);
      return { keys, objects };
    };
    // Warm up the bucket check and the migrations of a first request.
    await result({ grants: [] });
    const before = await snapshot();
    await result({ grants: [grant("gcheck/app"), grant("gcheck/broken")], include_public: true });
    expect(await snapshot()).toEqual(before);
  });
});
