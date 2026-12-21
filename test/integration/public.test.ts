import { env, exports } from "cloudflare:workers";
import { createSession } from "../../src/core/auth";
import type { Env } from "../../src/env";
import { beforeAll, describe, expect, it } from "vitest";
import { clearBucketCache, INSTALLATION_ID_KEY } from "../../src/core/bucket";
import { PUBLIC_ACCESS_KEY, resetPublicCache } from "../../src/core/public";
import { handlePublic, publicEcoOf, publicError } from "../../src/native";
import { ValidationError } from "../../src/core/errors";
import { pomFor } from "../fixtures/maven/pom";
import { metadataFromNuspec, nuspecFor } from "../fixtures/nuget/nuspec";
import {
  ORIGIN,
  call,
  credential,
  expectHeadParity,
  expectReadRedirect,
  publishFiles,
  setPublicGrants,
  type ErrorBody,
} from "./helpers";

let admin: string;
let reader: string;
let publisher: string;

const GRANTS = [
  { eco: "cargo", package: "acme-open", versions: "1.*" },
  { eco: "maven", package: "com.acme:open" },
  { eco: "generic", package: "acme/tool", versions: "1.*" },
  { eco: "composer", package: "acme/*", versions: "1.*" },
  { eco: "npm", package: "@acme/open" },
  { eco: "swift", package: "acme.open" },
  { eco: "nuget", package: "Acme.Open" },
];

const bytes = (text: string) => new TextEncoder().encode(text);

function cargoLine(name: string, version: string): Record<string, unknown> {
  return { name, vers: version, deps: [], features: { default: [] } };
}

async function publishCargo(token: string, name: string, version: string): Promise<void> {
  const res = await publishFiles(
    token,
    { eco: "cargo", name, version, manifest: cargoLine(name, version) },
    [{ name: `${name}-${version}.crate`, bytes: bytes(`${name}@${version}`) }],
  );
  expect(res.status).toBe(201);
}

async function publishMaven(token: string, artifactId: string, version: string): Promise<void> {
  const res = await publishFiles(
    token,
    {
      eco: "maven",
      name: `com.acme:${artifactId}`,
      version,
      manifest: {
        groupId: "com.acme",
        artifactId,
        version,
        packaging: "jar",
        pom: pomFor("com.acme", artifactId, version),
        dependencies: [],
      },
    },
    [
      { name: `${artifactId}-${version}.pom`, bytes: bytes(`${artifactId}-${version}.pom`) },
      { name: `${artifactId}-${version}.jar`, bytes: bytes(`jar of ${artifactId}`) },
    ],
  );
  expect(res.status).toBe(201);
}

/** A request without credentials, or with the given `Authorization` header. */
function anonymous(path: string, authorization?: string, method = "GET"): Promise<Response> {
  const headers: Record<string, string> = {};
  if (authorization !== undefined) headers.authorization = authorization;
  return exports.default.fetch(
    new Request(`${ORIGIN}${path}`, { method, headers, redirect: "manual" }),
  );
}

async function expectNotFound(res: Response, what: string): Promise<void> {
  expect(res.status, what).toBe(404);
  expect(res.headers.get("www-authenticate"), what).toBeNull();
  expect(res.headers.get("cache-control"), what).toBe("private, no-store");
}

beforeAll(async () => {
  admin = await credential("public-mode-admin", "admin");
  reader = await credential("public-mode-reader", "read", [
    { eco: "cargo", package: "acme-*", versions: "*" },
    { eco: "composer", package: "acme/*", versions: "1.*" },
  ]);
  const ci = await credential("public-mode-ci", "publish", [
    { eco: "cargo", package: "acme-*", versions: "*" },
    { eco: "maven", package: "com.acme:*", versions: "*" },
    { eco: "generic", package: "acme/*", versions: "*" },
    { eco: "composer", package: "acme/*", versions: "*" },
    { eco: "npm", package: "@acme/*", versions: "*" },
    { eco: "swift", package: "acme.*", versions: "*" },
    { eco: "nuget", package: "Acme.*", versions: "*" },
  ]);
  publisher = ci;
  for (const id of ["Acme.Open", "Acme.Secret"]) {
    const res = await publishFiles(
      ci,
      {
        eco: "nuget",
        name: id,
        version: "1.0.0",
        manifest: metadataFromNuspec(nuspecFor(id, "1.0.0", [])),
      },
      [{ name: `${id.toLowerCase()}.1.0.0.nupkg`, role: "archive", bytes: bytes(`${id}@1.0.0`) }],
    );
    expect(res.status, id).toBe(201);
  }
  await publishCargo(ci, "acme-open", "1.0.0");
  await publishCargo(ci, "acme-open", "2.0.0");
  await publishCargo(ci, "acme-secret", "1.0.0");
  await publishMaven(ci, "open", "1.0.0");
  await publishMaven(ci, "secret", "1.0.0");
  for (const version of ["1.0.0", "2.0.0"]) {
    const res = await publishFiles(
      ci,
      { eco: "generic", name: "acme/tool", version, manifest: {} },
      [{ name: "tool.bin", bytes: bytes(`tool ${version}`), labels: { platform: "any" } }],
    );
    expect(res.status).toBe(201);
  }
  for (const [name, version] of [
    ["acme/lib", "1.0.0"],
    ["acme/hidden", "2.0.0"],
  ] as const) {
    const res = await publishFiles(
      ci,
      { eco: "composer", name, version, manifest: { name, require: { php: "^8.1" } } },
      [{ name: `${name.replace("/", "-")}-${version}.zip`, bytes: bytes(`${name}@${version}`) }],
    );
    expect(res.status).toBe(201);
  }
  const npm = await publishFiles(
    ci,
    {
      eco: "npm",
      name: "@acme/open",
      version: "1.0.0",
      manifest: { name: "@acme/open", version: "1.0.0" },
    },
    [{ name: "open-1.0.0.tgz", bytes: bytes("@acme/open@1.0.0") }],
  );
  expect(npm.status).toBe(201);
  for (const [id, version] of [
    ["acme.open", "1.0.0"],
    ["acme.open", "1.1.0"],
    ["acme.secret", "1.0.0"],
  ] as const) {
    const name = id.split(".")[1] ?? id;
    const res = await publishFiles(
      ci,
      {
        eco: "swift",
        name: id,
        version,
        manifest: {
          toolsVersion: "5.9",
          repositoryURL: `https://github.com/acme/${name}.git`,
          dumpPackage: { name, dependencies: [], toolsVersion: { _version: "5.9" } },
        },
      },
      [
        { name: `${name}-${version}.zip`, role: "archive", bytes: bytes(`zip of ${id}`) },
        {
          name: "Package.swift",
          role: "manifest",
          bytes: bytes(`// swift-tools-version:5.9\nimport PackageDescription\n`),
        },
        {
          name: "Package@swift-5.8.swift",
          role: "manifest",
          bytes: bytes(`// swift-tools-version:5.8\nimport PackageDescription\n`),
        },
      ],
    );
    expect(res.status, `${id}@${version}`).toBe(201);
  }
  await setPublicGrants(admin, GRANTS);
});

describe("publicEcoOf", () => {
  it("names the ecosystem segment of a path under /public", () => {
    expect(publicEcoOf("/public/npm/@a%2fb")).toBe("npm");
    expect(publicEcoOf("/public/cargo")).toBe("cargo");
    expect(publicEcoOf("/public/")).toBe("");
    expect(publicEcoOf("/public")).toBeNull();
    expect(publicEcoOf("/publicity/npm")).toBeNull();
    expect(publicEcoOf("/npm/public")).toBeNull();
  });
});

describe("the /public entry point while public access is off", () => {
  it("answers 404 everywhere, whatever the credential", async () => {
    await env.AUTH.put(PUBLIC_ACCESS_KEY, JSON.stringify({ grants: [] }));
    resetPublicCache();
    try {
      await expectNotFound(await anonymous("/public/cargo/index/config.json"), "config");
      await expectNotFound(
        await anonymous("/public/cargo/index/config.json", `Bearer ${admin}`),
        "admin token",
      );
      const swift = await expectHeadParity("/public/swift/acme/open");
      await expectNotFound(swift, "swift");
      expect(swift.headers.get("content-type")).toContain("application/problem+json");
    } finally {
      await setPublicGrants(admin, GRANTS);
    }
  });

  it("answers the bucket check first", async () => {
    await env.AUTH.put(PUBLIC_ACCESS_KEY, JSON.stringify({ grants: [] }));
    resetPublicCache();
    const previous = await env.AUTH.get(INSTALLATION_ID_KEY);
    await env.AUTH.put(INSTALLATION_ID_KEY, "another-bucket");
    clearBucketCache();
    try {
      expect((await anonymous("/public/cargo/index/config.json")).status).toBe(503);
    } finally {
      if (previous === null) await env.AUTH.delete(INSTALLATION_ID_KEY);
      else await env.AUTH.put(INSTALLATION_ID_KEY, previous);
      clearBucketCache();
      await setPublicGrants(admin, GRANTS);
    }
  });
});

describe("the /public entry point", () => {
  it("answers 404 outside the enabled ecosystems", async () => {
    for (const path of [
      "/public",
      "/public/",
      "/public/pip/x",
      "/public/cargo",
      "/public/api/v1/version",
    ]) {
      await expectNotFound(await anonymous(path), path);
    }
  });

  it("tells cargo that no token is needed, with URLs under /public", async () => {
    const res = await anonymous("/public/cargo/index/config.json");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      dl: `${ORIGIN}/public/cargo/dl/{crate}/{version}`,
      api: `${ORIGIN}/public/cargo`,
      "auth-required": false,
    });
    // The private index is unchanged.
    expect((await anonymous("/cargo/index/config.json")).status).toBe(401);
    const priv = await call("GET", "/cargo/index/config.json", { token: reader });
    expect(((await priv.json()) as Record<string, unknown>)["auth-required"]).toBe(true);
  });

  it("serves the public versions of a public crate only", async () => {
    const res = await anonymous("/public/cargo/index/ac/me/acme-open");
    expect(res.status).toBe(200);
    const lines = (await res.text())
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { vers: string });
    expect(lines.map((l) => l.vers)).toEqual(["1.0.0"]);
    await expectNotFound(await anonymous("/public/cargo/index/ac/me/acme-secret"), "secret");
    await expectNotFound(await anonymous("/public/cargo/index/ac/me/acme-none"), "missing");
  });

  it("redirects downloads of public versions and hides the rest", async () => {
    const ok = await expectHeadParity("/public/cargo/dl/acme-open/1.0.0");
    expect(ok.status).toBe(302);
    expect(new URL(ok.headers.get("location") ?? "").pathname).toContain("acme-open-1.0.0.crate");
    await expectNotFound(await anonymous("/public/cargo/dl/acme-open/2.0.0"), "not public");
    await expectNotFound(await anonymous("/public/cargo/dl/acme-secret/1.0.0"), "secret");
  });

  it("never authenticates: a valid, invalid or publish token changes nothing", async () => {
    for (const authorization of [`Bearer ${admin}`, "Bearer nope:nope", "Basic Zm9vOmJhcg=="]) {
      const open = await anonymous("/public/cargo/index/ac/me/acme-open", authorization);
      expect(open.status, authorization).toBe(200);
      await expectNotFound(
        await anonymous("/public/cargo/index/ac/me/acme-secret", authorization),
        authorization,
      );
    }
  });

  it("serves Maven metadata and files of public artifacts", async () => {
    const meta = await anonymous("/public/maven/com/acme/open/maven-metadata.xml");
    expect(meta.status).toBe(200);
    expect(await meta.text()).toContain("<version>1.0.0</version>");
    const jar = await expectHeadParity("/public/maven/com/acme/open/1.0.0/open-1.0.0.jar");
    expect(jar.status).toBe(302);
    await expectNotFound(
      await anonymous("/public/maven/com/acme/secret/maven-metadata.xml"),
      "secret metadata",
    );
    await expectNotFound(
      await anonymous("/public/maven/com/acme/secret/1.0.0/secret-1.0.0.jar"),
      "secret jar",
    );
    // The private repository still challenges.
    const challenged = await anonymous("/maven/com/acme/open/maven-metadata.xml");
    expect(challenged.status).toBe(401);
    expect(challenged.headers.get("www-authenticate")).toContain("Basic");
  });

  it("answers npm whoami with 404 and ping as usual", async () => {
    await expectNotFound(await expectHeadParity("/public/npm/-/whoami"), "whoami");
    expect((await expectHeadParity("/public/npm/-/ping")).status).toBe(200);
  });

  it("points the NuGet service index under /public", async () => {
    const res = await anonymous("/public/nuget/index.json");
    expect(res.status).toBe(200);
    const body = await res.json<{ resources: { "@id": string }[] }>();
    for (const resource of body.resources) {
      expect(resource["@id"].startsWith(`${ORIGIN}/public/nuget/`)).toBe(true);
    }
  });

  it("formats a Swift 404 as problem details without a challenge", async () => {
    const res = await anonymous("/public/swift/acme/secret");
    await expectNotFound(res, "swift");
    expect(res.headers.get("content-type")).toContain("application/problem+json");
    expect(res.headers.get("content-version")).toBe("1");
  });

  it("answers the bucket check like the native routes", async () => {
    const previous = await env.AUTH.get(INSTALLATION_ID_KEY);
    await env.AUTH.put(INSTALLATION_ID_KEY, "another-bucket");
    clearBucketCache();
    try {
      const res = await anonymous("/public/cargo/index/config.json");
      expect(res.status).toBe(503);
      expect((await res.json<ErrorBody>()).error).toBe("bucket_mismatch");
      expect((await expectHeadParity("/public/cargo/index/config.json")).status).toBe(503);
    } finally {
      if (previous === null) await env.AUTH.delete(INSTALLATION_ID_KEY);
      else await env.AUTH.put(INSTALLATION_ID_KEY, previous);
      clearBucketCache();
    }
  });

  it.each([
    "/public/cargo/index/ac/me/acme-open",
    "/public/composer/p2/acme/lib.json",
    "/public/generic/acme%2Ftool/latest",
    "/public/maven/com/acme/open/maven-metadata.xml",
    "/public/maven/com/acme/open/1.0.0/open-1.0.0.jar.sha256",
    "/public/npm/@acme%2fopen",
    "/public/nuget/index.json",
    "/public/swift/acme/open/1.0.0/Package.swift",
  ])("matches GET for anonymous HEAD %s", async (path) => {
    expect((await expectHeadParity(path)).status).toBe(200);
  });

  it("ignores admin credentials on HEAD and hides private and missing files alike", async () => {
    for (const path of [
      "/public/cargo/index/ac/me/acme-secret",
      "/public/maven/com/acme/secret/1.0.0/secret-1.0.0.jar",
      "/public/maven/com/acme/missing/1.0.0/missing-1.0.0.jar",
      "/public/swift/acme/secret/1.0.0/Package.swift",
    ]) {
      const head = await expectHeadParity(path, { token: admin });
      await expectNotFound(head, path);
      expect(head.headers.has("location")).toBe(false);
    }
  });

  it("answers If-None-Match with 304 only for what is public", async () => {
    const first = await anonymous("/public/maven/com/acme/open/maven-metadata.xml");
    const generic = await anonymous("/public/generic/acme%2Ftool");
    const etag = generic.headers.get("etag") ?? "";
    expect(first.status).toBe(200);
    const again = await exports.default.fetch(
      new Request(`${ORIGIN}/public/generic/acme%2Ftool`, { headers: { "if-none-match": etag } }),
    );
    expect(again.status).toBe(304);
    const secret = await exports.default.fetch(
      new Request(`${ORIGIN}/public/generic/acme%2Fsecret`, { headers: { "if-none-match": "*" } }),
    );
    await expectNotFound(secret, "If-None-Match *");
  });

  it("resolves the generic latest among public versions only", async () => {
    const res = await expectHeadParity("/public/generic/acme%2Ftool/latest/-/download");
    expect(res.status).toBe(302);
    expect(res.headers.get("x-resolved-version")).toBe("1.0.0");
    await expectNotFound(await anonymous("/public/generic/acme%2Ftool/2.0.0"), "2.0.0");
    await expectNotFound(
      await anonymous("/public/generic/acme%2Ftool/latest?version=%5E2"),
      "latest ^2",
    );
    for (const path of ["/public/generic", "/public/generic/"]) {
      const list = await anonymous(path);
      expect(list.status, path).toBe(200);
      expect(JSON.stringify(await list.json())).toContain("acme/tool");
    }
  });

  it("lists in Composer only the packages with a public version", async () => {
    const res = await anonymous("/public/composer/packages.json");
    expect(res.status).toBe(200);
    expect((await res.json<{ "available-packages": string[] }>())["available-packages"]).toEqual([
      "acme/lib",
    ]);
    // The private listing still names every package the grant's pattern covers.
    const priv = await call("GET", "/composer/packages.json", { token: reader });
    expect((await priv.json<{ "available-packages": string[] }>())["available-packages"]).toEqual([
      "acme/hidden",
      "acme/lib",
    ]);
  });

  it("serves an encoded npm name with a query string", async () => {
    expect((await anonymous("/public/npm/@acme%2fopen?write=true")).status).toBe(200);
    await expectNotFound(await anonymous("/public/npm"), "/public/npm");
  });

  it("keeps Swift's own answers: 415, login and identifiers", async () => {
    const unsupported = await exports.default.fetch(
      new Request(`${ORIGIN}/public/swift/acme/open`, {
        headers: { accept: "application/vnd.swift.registry.v2+json" },
      }),
    );
    expect(unsupported.status).toBe(415);
    expect((await anonymous("/public/swift/login", "Basic bm86bm8=", "POST")).status).toBe(200);
    const open = await anonymous(
      `/public/swift/identifiers?url=${encodeURIComponent("https://github.com/acme/open")}`,
    );
    expect(open.status).toBe(200);
    await expectNotFound(
      await anonymous(
        `/public/swift/identifiers?url=${encodeURIComponent("https://github.com/acme/secret")}`,
      ),
      "secret identifiers",
    );
  });

  it("ignores a panel session cookie", async () => {
    const cookie = `sreg_session=${await createSession(env, "public-mode-admin")}`;
    const res = await exports.default.fetch(
      new Request(`${ORIGIN}/public/cargo/index/ac/me/acme-secret`, { headers: { cookie } }),
    );
    await expectNotFound(res, "cookie");
  });

  it("answers 404 for an ecosystem disabled in ECOSYSTEMS", async () => {
    const limited = { ...env, ECOSYSTEMS: "cargo" } as Env;
    const res = await handlePublic(
      new Request(`${ORIGIN}/public/maven/com/acme/open/maven-metadata.xml`),
      limited,
      new URL(`${ORIGIN}/public/maven/com/acme/open/maven-metadata.xml`),
    );
    expect(res.status).toBe(404);
  });

  it("answers 500 in the ecosystem's format when the public grants cannot be read", async () => {
    resetPublicCache();
    const failing = {
      ...env,
      AUTH: {
        ...env.AUTH,
        get: () => Promise.reject(new Error("KV down")),
      },
    } as unknown as Env;
    const url = `${ORIGIN}/public/swift/acme/open`;
    const res = await handlePublic(new Request(url), failing, new URL(url));
    expect(res.status).toBe(500);
    expect(res.headers.get("content-type")).toContain("application/problem+json");
    expect(res.headers.get("cache-control")).toBe("private, no-store");
  });
});

describe("Maven on a public repository's own domain", () => {
  it("signs HEAD for Gradle at the host root and under /public", async () => {
    const host = "maven.example.com";
    const created = await call("POST", "/api/v2/public-repositories", {
      token: admin,
      body: {
        id: "public-maven",
        hosts: [host],
        grants: [{ eco: "maven", package: "com.acme:open" }],
      },
    });
    expect(created.status).toBe(201);
    for (const prefix of ["", "/public"]) {
      const base = `https://${host}${prefix}/maven/com/acme/open`;
      for (const ext of ["pom", "jar"]) {
        const url = `${base}/1.0.0/open-1.0.0.${ext}`;
        for (const method of ["GET", "HEAD"] as const) {
          const res = await exports.default.fetch(new Request(url, { method, redirect: "manual" }));
          await expectReadRedirect(res, method);
          expect(await res.text()).toBe("");
        }
      }
      const xml = await exports.default.fetch(
        new Request(`${base}/maven-metadata.xml`, { method: "HEAD" }),
      );
      expect(xml.status).toBe(200);
      expect(xml.headers.get("content-type")).toBe("application/xml");
      expect(await xml.text()).toBe("");
    }
  });
});

describe("the private routes", () => {
  it("still challenge for npm whoami and answer it to a publish token", async () => {
    const res = await anonymous("/npm/-/whoami");
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("Bearer");
    const ci = await call("GET", "/npm/-/whoami", { token: publisher });
    expect(ci.status).toBe(200);
    expect((await call("GET", "/npm/@acme%2fopen", { token: publisher })).status).toBe(403);
  });
});

describe("publicError", () => {
  it("turns credential errors into 404 and leaves the others", () => {
    for (const code of ["unauthorized", "forbidden"] as const) {
      const mapped = publicError(new ValidationError(code));
      expect((mapped as ValidationError).code).toBe("not_found");
    }
    const conflict = new ValidationError("ambiguous");
    expect(publicError(conflict)).toBe(conflict);
    const plain = new Error("x");
    expect(publicError(plain)).toBe(plain);
  });
});

describe("URLs of the anonymous entry point", () => {
  /** The path of an absolute URL of the registry, asserting that it stays under /public. */
  function underPublic(url: unknown): string {
    expect(typeof url).toBe("string");
    const parsed = new URL(String(url));
    expect(parsed.origin).toBe(ORIGIN);
    expect(parsed.pathname.startsWith("/public/")).toBe(true);
    return `${parsed.pathname}${parsed.search}`;
  }

  it("keeps Composer on /public: metadata-url and dist URLs", async () => {
    const list = await (
      await anonymous("/public/composer/packages.json")
    ).json<Record<string, string>>();
    expect(list["metadata-url"]).toBe("/public/composer/p2/%package%.json");
    const p2 = await anonymous("/public/composer/p2/acme/lib.json");
    expect(p2.status).toBe(200);
    const body = await p2.json<{ packages: Record<string, { dist: { url: string } }[]> }>();
    const dist = underPublic(body.packages["acme/lib"]?.[0]?.dist.url);
    expect((await expectHeadParity(dist)).status).toBe(302);
  });

  it("keeps npm on /public: tarball URLs of the packument and of one version", async () => {
    const res = await anonymous("/public/npm/@acme%2fopen");
    expect(res.status).toBe(200);
    const body = await res.json<{ versions: Record<string, { dist: { tarball: string } }> }>();
    const tarball = underPublic(body.versions["1.0.0"]?.dist.tarball);
    expect((await expectHeadParity(tarball)).status).toBe(302);
    const one = await anonymous("/public/npm/@acme%2fopen/latest");
    underPublic((await one.json<{ dist: { tarball: string } }>()).dist.tarball);
  });

  it("keeps the generic feed on /public: file URLs", async () => {
    const res = await anonymous("/public/generic/acme%2Ftool");
    const body = await res.json<{ versions: Record<string, { files: { url: string }[] }> }>();
    expect(Object.keys(body.versions)).toEqual(["1.0.0"]);
    const url = underPublic(body.versions["1.0.0"]?.files[0]?.url);
    expect((await expectHeadParity(url)).status).toBe(302);
    const latest = await anonymous("/public/generic/acme%2Ftool/latest");
    underPublic((await latest.json<{ files: { url: string }[] }>()).files[0]?.url);
  });

  it("keeps NuGet on /public: registrations and search results", async () => {
    const reg = await anonymous("/public/nuget/registration/acme.open/index.json");
    expect(reg.status).toBe(200);
    const text = await reg.text();
    expect(text).not.toContain(`${ORIGIN}/nuget/`);
    const body = JSON.parse(text) as {
      items: { "@id": string; items: { "@id": string; packageContent: string }[] }[];
    };
    underPublic(body.items[0]?.["@id"]);
    const leaf = body.items[0]?.items[0];
    underPublic(leaf?.["@id"]);
    expect((await expectHeadParity(underPublic(leaf?.packageContent))).status).toBe(302);
    await expectNotFound(
      await anonymous("/public/nuget/registration/acme.secret/index.json"),
      "secret registration",
    );
    const search = await anonymous("/public/nuget/search?q=acme");
    const found = await search.json<{
      data: { id: string; "@id": string; registration: string; versions: { "@id": string }[] }[];
    }>();
    expect(found.data.map((d) => d.id)).toEqual(["Acme.Open"]);
    underPublic(found.data[0]?.["@id"]);
    underPublic(found.data[0]?.registration);
    underPublic(found.data[0]?.versions[0]?.["@id"]);
  });

  it("keeps Swift on /public: release URLs and Link headers", async () => {
    const list = await anonymous("/public/swift/acme/open");
    expect(list.status).toBe(200);
    const body = await list.json<{ releases: Record<string, { url: string }> }>();
    const release = underPublic(body.releases["1.0.0"]?.url);
    const meta = await anonymous(release);
    expect(meta.status).toBe(200);
    const links = (meta.headers.get("link") ?? "").split(",").filter((l) => l.trim() !== "");
    expect(links.length).toBeGreaterThan(0);
    for (const link of links) underPublic(/<([^>]+)>/.exec(link)?.[1]);
    expect((await expectHeadParity(`${release}.zip`)).status).toBe(302);
    const manifest = await anonymous(`${release}/Package.swift`);
    expect(manifest.status).toBe(200);
    const alternates = (manifest.headers.get("link") ?? "").split(",").filter((l) => l.trim());
    expect(alternates.length).toBeGreaterThan(0);
    for (const link of alternates) underPublic(/<([^>]+)>/.exec(link)?.[1]);
  });
});
