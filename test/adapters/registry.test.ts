import { describe, expect, it } from "vitest";
import {
  ADAPTERS,
  enabledAdapters,
  getAdapter,
  nativeAdapter,
  validateRange,
} from "../../src/adapters/index";
import { placeholderAdapter } from "../../src/adapters/placeholder";
import { DEFAULT_ECOS, ECOS, type Eco, type PublishInit } from "../../src/adapters/types";
import { ValidationError } from "../../src/core/errors";

describe("ADAPTERS", () => {
  it("has one adapter per ecosystem, created once", () => {
    for (const eco of ECOS) {
      expect(ADAPTERS[eco].eco).toBe(eco);
      expect(ADAPTERS[eco]).toBe(ADAPTERS[eco]);
    }
    expect(Object.keys(ADAPTERS)).toEqual([...ECOS]);
  });
});

describe("native read methods", () => {
  const mavenFiles = [
    "/maven-metadata.xml",
    "/1.0.0/sdk-1.0.0.aar",
    "/1.0.0/sdk-1.0.0.jar",
    "/1.0.0/sdk-1.0.0.pom",
    "/1.0.0/sdk-1.0.0.module",
    "/1.0.0/sdk-1.0.0-sources.jar",
  ];
  const paths: Record<Eco, string[]> = {
    composer: [
      "/packages.json",
      "/p2/acme/sdk.json",
      "/p2/acme/sdk~dev.json",
      "/dist/acme/sdk/1.0.0.zip",
    ],
    npm: [
      "/-/ping",
      "/-/whoami",
      "/@acme%2fsdk",
      "/@acme/sdk/1.0.0",
      "/@acme/sdk/latest",
      "/@acme/sdk/-/sdk-1.0.0.tgz",
    ],
    cargo: ["/index/config.json", "/index/ac/me/acme", "/api/v1/crates/acme", "/dl/acme/1.0.0"],
    generic: [
      "/",
      "/sdk",
      "/sdk/latest",
      "/sdk/1.0.0",
      "/sdk/1.0.0/sdk.zip",
      "/sdk/1.0.0/-/download",
      "/sdk/latest/-/download?label=os:linux",
    ],
    nuget: [
      "/index.json",
      "/search?q=sdk",
      "/registration/sdk/index.json",
      "/flat/sdk/index.json",
      "/flat/sdk/1.0.0/sdk.nuspec",
      "/flat/sdk/1.0.0/sdk.1.0.0.nupkg",
      "/flat/sdk/1.0.0/sdk.1.0.0.nupkg.sha512",
    ],
    swift: [
      "/identifiers?url=https://github.com/acme/sdk",
      "/acme/sdk",
      "/acme/sdk/1.0.0",
      "/acme/sdk/1.0.0.zip",
      "/acme/sdk/1.0.0/Package.swift",
      "/acme/sdk/1.0.0/Package.swift?swift-version=5.9",
    ],
    maven: mavenFiles.flatMap((file) =>
      ["", ".sha1", ".md5", ".sha256", ".sha512"].map((ext) => `/com/acme/sdk${file}${ext}`),
    ),
    oci: [
      "/",
      "/_catalog",
      "/acme/api/tags/list",
      "/acme/api/manifests/1.4.2",
      `/acme/api/blobs/sha256:${"0".repeat(64)}`,
      `/acme/api/referrers/sha256:${"0".repeat(64)}`,
    ],
  };

  it.each(ECOS)("%s routes HEAD exactly like GET and rejects writes", (eco) => {
    for (const path of paths[eco]) {
      const url = new URL(`https://r.test/${ADAPTERS[eco].nativePrefix ?? eco}${path}`);
      const route = (method: string) => ADAPTERS[eco].route(new Request(url, { method }), url);
      const get = route("GET");
      expect(get, path).not.toBeNull();
      expect(route("HEAD"), path).toEqual(get);
      // The OCI registry answers a push with an error of its own (docs/api.md 14.9).
      const refused = eco === "oci" ? expect.objectContaining({ status: 405 }) : null;
      expect(route("POST"), path).toEqual(refused);
      expect(route("PUT"), path).toEqual(refused);
    }
  });
});

describe("getAdapter", () => {
  it("returns enabled adapters only", () => {
    const env = { ECOSYSTEMS: "composer, npm" };
    expect(getAdapter(env, "composer")?.eco).toBe("composer");
    expect(getAdapter(env, "npm")?.eco).toBe("npm");
    expect(getAdapter(env, "cargo")).toBeNull();
    expect(getAdapter(env, "pypi")).toBeNull();
    expect(getAdapter(env, "")).toBeNull();
  });

  it("enables every ecosystem but oci when ECOSYSTEMS is blank", () => {
    for (const eco of DEFAULT_ECOS) expect(getAdapter({ ECOSYSTEMS: "" }, eco)?.eco).toBe(eco);
    expect(getAdapter({ ECOSYSTEMS: "" }, "oci")).toBeNull();
    expect(getAdapter({}, "oci")).toBeNull();
    expect(getAdapter({ ECOSYSTEMS: "oci" }, "oci")?.eco).toBe("oci");
  });
});

describe("nativeAdapter", () => {
  it("goes by the prefix of the native protocol, for enabled ecosystems", () => {
    const env = { ECOSYSTEMS: "npm,oci" };
    expect(nativeAdapter(env, "npm")?.eco).toBe("npm");
    expect(nativeAdapter(env, "v2")?.eco).toBe("oci");
    expect(nativeAdapter(env, "oci")).toBeNull();
    expect(nativeAdapter(env, "cargo")).toBeNull();
    expect(nativeAdapter({ ECOSYSTEMS: "" }, "v2")).toBeNull();
  });
});

describe("enabledAdapters", () => {
  it("lists the enabled adapters in canonical order", () => {
    expect(enabledAdapters({ ECOSYSTEMS: "nuget,composer" }).map((a) => a.eco)).toEqual([
      "composer",
      "nuget",
    ]);
  });
});

describe("validateRange", () => {
  it("uses each adapter's range syntax", () => {
    expect(validateRange("composer", "^1.0 || ^2.0")).toBe(true);
    expect(validateRange("cargo", ">=1.4, <2")).toBe(true);
    expect(validateRange("cargo", "^1.0 || ^2.0")).toBe(false);
    expect(validateRange("npm", "latest")).toBe(false);
  });
});

describe("placeholderAdapter", () => {
  const adapter = placeholderAdapter("npm");

  it("declares no dependencies", () => {
    expect(
      adapter.dependencies({
        eco: "npm",
        name: "@acme/sdk",
        version: "1.0.0",
        files: [],
        published: "",
        publishedBy: "",
        yanked: false,
        native: { dependencies: { "@acme/http": "^1.0" } },
      }),
    ).toEqual([]);
  });

  it("answers 404 for format-specific operations", () => {
    const input: PublishInit = {
      eco: "npm",
      name: "@acme/sdk",
      version: "1.0.0",
      files: [{ name: "sdk-1.0.0.tgz", size: 1, sha256: "0".repeat(64) }],
      manifest: {},
    };
    let error: unknown;
    try {
      adapter.parseManifest(input);
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(ValidationError);
    expect((error as ValidationError).status).toBe(404);
    expect(() => adapter.buildIndex("@acme/sdk", [], { publicUrl: "https://r.test" })).toThrow(
      ValidationError,
    );
  });

  it("routes nothing and has no snippets", () => {
    const url = new URL("https://r.test/npm/@acme%2fsdk");
    expect(adapter.route(new Request(url), url)).toBeNull();
    expect(adapter.clientConfig("https://r.test", "p:x", [])).toEqual([]);
  });

  it("evaluates semver versions", () => {
    expect(adapter.validateVersion("1.2.3-beta.1")).toBe(true);
    expect(adapter.validateVersion("v1.2.3")).toBe(false);
    expect(adapter.validateVersion("1.2.3+build")).toBe(false);
    expect(adapter.compareVersions("1.10.0", "1.9.0")).toBeGreaterThan(0);
    expect(adapter.satisfies("2.1.0", "^2.0")).toBe(true);
  });
});
