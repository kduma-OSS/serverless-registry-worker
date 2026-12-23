import { describe, expect, it } from "vitest";
import {
  COMPOSER_NAME_RE,
  compareComposerVersions,
  composerAdapter as adapter,
  expand,
  minify,
  normalizeComposerVersion,
  validateComposerVersion,
} from "../../src/adapters/composer/index";
import type { Manifest, PublishInit } from "../../src/adapters/types";
import { ValidationError } from "../../src/core/errors";
import fixture from "../fixtures/composer/composer.json";

const BASE = "https://packages.example.com";
const SHA = "a".repeat(64);

function init(overrides: Partial<PublishInit> = {}): PublishInit {
  return {
    eco: "composer",
    name: "acme/http-client",
    version: "2.1.0",
    files: [{ name: "http-client-2.1.0.zip", size: 18342, sha256: SHA }],
    manifest: structuredClone(fixture) as Record<string, unknown>,
    ...overrides,
  };
}

const PUBLISHED = "2026-10-28T10:00:00Z";
/** {@link PUBLISHED} as the p2 metadata writes it. */
const TIME = "2026-10-28T10:00:00+00:00";

function manifest(
  version: string,
  native: Record<string, unknown>,
  yanked = false,
  published = PUBLISHED,
): Manifest {
  return {
    eco: "composer",
    name: "acme/x",
    version,
    files: [
      {
        name: `x-${version}.zip`,
        size: 10,
        sha256: version[0]?.repeat(64) ?? SHA,
        role: "archive",
      },
    ],
    published,
    publishedBy: "ci-acme",
    yanked,
    native,
  };
}

function rejects(fn: () => unknown, code = "invalid_request"): void {
  let error: unknown;
  try {
    fn();
  } catch (err) {
    error = err;
  }
  expect(error).toBeInstanceOf(ValidationError);
  expect((error as ValidationError).code).toBe(code);
}

describe("composer versions", () => {
  it.each([
    "1.0.0",
    "0.0.1",
    "10.20.30",
    "1.0.0-alpha",
    "1.0.0-beta2",
    "1.0.0-beta.2",
    "2.0.0-rc1",
  ])("accepts %s", (v) => expect(adapter.validateVersion(v)).toBe(true));

  it.each([
    "1.0",
    "v1.0.0",
    "1.0.0-dev",
    "dev-main",
    "1.0.0-RC1",
    "1.0.0-beta.1.2",
    "1.0.0-preview",
    "1.0.0+build",
    "01.0.0",
    "1.0.0-beta01",
    "1.0.0.0",
  ])("rejects %s", (v) => expect(validateComposerVersion(v)).toBe(false));

  it.each([
    ["1.2.3", "1.2.3.0"],
    ["1.0.0-beta2", "1.0.0.0-beta2"],
    ["1.0.0-beta.2", "1.0.0.0-beta2"],
    ["1.0.0-alpha", "1.0.0.0-alpha"],
    ["1.0.0-rc1", "1.0.0.0-RC1"],
    ["1.0.0-rc", "1.0.0.0-RC"],
  ])("normalizes %s to %s", (v, expected) => expect(normalizeComposerVersion(v)).toBe(expected));

  it("orders versions the way Composer does", () => {
    const sorted = [
      "1.0.0",
      "1.0.0-rc10",
      "0.9.0",
      "1.0.0-alpha",
      "1.0.0-rc2",
      "1.0.0-beta",
      "1.0.0-beta.1",
      "1.10.0",
      "1.2.0",
    ].sort(compareComposerVersions);
    expect(sorted).toEqual([
      "0.9.0",
      "1.0.0-alpha",
      "1.0.0-beta",
      "1.0.0-beta.1",
      "1.0.0-rc2",
      "1.0.0-rc10",
      "1.0.0",
      "1.2.0",
      "1.10.0",
    ]);
    expect(adapter.compareVersions("1.0.0-rc2", "1.0.0-rc.2")).toBe(0);
  });

  it("evaluates Composer constraints", () => {
    expect(adapter.satisfies("2.1.0", "^2.0")).toBe(true);
    expect(adapter.satisfies("3.0.0", "^1.0 || ^2.0")).toBe(false);
    expect(adapter.satisfies("1.4.0", "~1.2")).toBe(true);
    expect(adapter.validateRange(">=1.0 <2.0")).toBe(true);
    expect(adapter.validateRange("dev-main")).toBe(false);
  });
});

describe("parseManifest", () => {
  it("accepts a real composer.json", () => {
    const m = adapter.parseManifest(init());
    expect(m).toMatchObject({
      eco: "composer",
      name: "acme/http-client",
      version: "2.1.0",
      yanked: false,
      files: [{ name: "http-client-2.1.0.zip", size: 18342, sha256: SHA, role: "archive" }],
    });
    expect(m.native).toEqual(fixture);
  });

  it("accepts a matching manifest version and an explicit archive role", () => {
    const input = init({
      manifest: { ...fixture, version: "2.1.0" },
      files: [{ name: "a.zip", size: 1, sha256: SHA, role: "archive" }],
    });
    expect(adapter.parseManifest(input).files[0]?.name).toBe("a.zip");
  });

  it("checks the package name", () => {
    expect(COMPOSER_NAME_RE.test("acme/http--client")).toBe(true);
    expect(COMPOSER_NAME_RE.test("acme/http---client")).toBe(false);
    rejects(() => adapter.parseManifest(init({ name: "Acme/http-client" })));
    rejects(() => adapter.parseManifest(init({ name: "acme" })));
    rejects(() => adapter.parseManifest(init({ name: "acme/other" })));
  });

  it("checks the version", () => {
    rejects(() => adapter.parseManifest(init({ version: "2.1" })));
    rejects(() => adapter.parseManifest(init({ manifest: { ...fixture, version: "2.0.0" } })));
  });

  it("requires a composer.json object", () => {
    rejects(() =>
      adapter.parseManifest(init({ manifest: [] as unknown as Record<string, unknown> })),
    );
    rejects(() => adapter.parseManifest(init({ manifest: { description: "x" } })));
  });

  it("requires exactly one .zip archive", () => {
    const file = { name: "a.zip", size: 1, sha256: SHA };
    rejects(() => adapter.parseManifest(init({ files: [file, { ...file, name: "b.zip" }] })));
    rejects(() => adapter.parseManifest(init({ files: [{ ...file, name: "a.tar.gz" }] })));
    rejects(() => adapter.parseManifest(init({ files: [{ ...file, role: "signature" }] })));
  });

  it("rejects npm-only fields", () => {
    rejects(() => adapter.parseManifest(init({ tag: "latest" })));
  });
});

describe("fileKey and URLs", () => {
  it("stores files under the encoded package name", () => {
    const m = adapter.parseManifest(init());
    const file = m.files[0];
    if (file === undefined) throw new Error("no file");
    expect(adapter.fileKey(m, file)).toBe(
      "composer/pkg/acme__http-client/2.1.0/http-client-2.1.0.zip",
    );
    const url = `${BASE}/composer/dist/acme/http-client/2.1.0.zip`;
    expect(adapter.versionUrl(m, BASE)).toBe(url);
    expect(adapter.fileUrl(m, file, BASE)).toBe(url);
  });
});

describe("minify / expand", () => {
  const v2 = {
    name: "acme/x",
    description: "B",
    version: "2.0.0",
    require: { php: "^8.1" },
    dist: { type: "zip", url: "u2" },
  };
  const v1 = {
    name: "acme/x",
    description: "A",
    version: "1.0.0",
    require: { php: "^8.1" },
    dist: { type: "zip", url: "u1" },
    license: "MIT",
  };
  const v0 = {
    name: "acme/x",
    description: "A",
    version: "0.9.0",
    dist: { type: "zip", url: "u0" },
  };

  it("lists only the changes from the previous entry", () => {
    const expected = [
      v2,
      { description: "A", version: "1.0.0", dist: { type: "zip", url: "u1" }, license: "MIT" },
      {
        version: "0.9.0",
        dist: { type: "zip", url: "u0" },
        require: "__unset",
        license: "__unset",
      },
    ];
    const minified = minify([v2, v1, v0]);
    expect(JSON.stringify(minified)).toBe(JSON.stringify(expected));
    expect(expand(minified)).toEqual([v2, v1, v0]);
  });

  it("treats null like an absent key, as PHP's isset does", () => {
    const minified = minify([
      { a: 1, b: null },
      { a: 1, b: null },
    ]);
    expect(minified).toEqual([{ a: 1, b: null }, { b: "__unset" }]);
    expect(expand(minified)).toEqual([{ a: 1, b: null }, { a: 1 }]);
  });

  it("handles empty lists and single entries", () => {
    expect(minify([])).toEqual([]);
    expect(minify([v1])).toEqual([v1]);
    expect(expand([v1])).toEqual([v1]);
  });

  it("compares nested values by content and key order", () => {
    const a = { name: "x", extra: { a: 1, b: 2 } };
    const b = { name: "x", extra: { b: 2, a: 1 } };
    expect(minify([a, { ...a }])).toEqual([a, {}]);
    expect(minify([a, b])).toEqual([a, { extra: { b: 2, a: 1 } }]);
  });
});

describe("buildIndex", () => {
  const native = (description: string, extra: Record<string, unknown> = {}) => ({
    name: "acme/x",
    description,
    type: "library",
    ...extra,
  });
  const manifests = [
    manifest("1.0.0", native("first", { license: "MIT" })),
    manifest(
      "1.1.0",
      native("second", { license: "MIT", version: "1.1.0", source: { type: "git" } }),
      false,
      "2026-11-02T08:30:15Z",
    ),
    manifest("1.2.0-beta1", native("third"), true, "2026-11-20T12:00:00Z"),
    // Milliseconds are dropped: Composer's dates have second precision.
    manifest("2.0.0", native("third"), false, "2026-12-15T21:56:52.123Z"),
  ];

  it("writes minified Composer 2 metadata, newest first, without yanked versions", () => {
    const files = adapter.buildIndex("acme/x", manifests, { publicUrl: BASE });
    expect(files.map((f) => f.key)).toEqual([
      "composer/index/p2/acme/x.json",
      "composer/index/p2/acme/x~dev.json",
    ]);
    expect(files.every((f) => f.contentType === "application/json")).toBe(true);
    const dist = (v: string, c: string) => ({
      type: "zip",
      url: `${BASE}/composer/dist/acme/x/${v}.zip`,
      reference: c.repeat(64),
    });
    const expected = {
      packages: {
        "acme/x": [
          {
            name: "acme/x",
            description: "third",
            type: "library",
            version: "2.0.0",
            version_normalized: "2.0.0.0",
            time: "2026-12-15T21:56:52+00:00",
            "published-time": "2026-12-15T21:56:52+00:00",
            dist: dist("2.0.0", "2"),
          },
          {
            description: "second",
            version: "1.1.0",
            version_normalized: "1.1.0.0",
            time: "2026-11-02T08:30:15+00:00",
            "published-time": "2026-11-02T08:30:15+00:00",
            dist: dist("1.1.0", "1"),
            license: "MIT",
          },
          {
            description: "first",
            version: "1.0.0",
            version_normalized: "1.0.0.0",
            time: TIME,
            "published-time": TIME,
            dist: dist("1.0.0", "1"),
          },
        ],
      },
      minified: "composer/2.0",
    };
    expect(JSON.parse(files[0]?.body ?? "")).toEqual(expected);
    expect(JSON.parse(files[1]?.body ?? "")).toEqual({ packages: {}, minified: "composer/2.0" });
  });

  it("dates every version with its publication time, as Composer's cooldown expects", () => {
    const [p2] = adapter.buildIndex("acme/x", manifests, { publicUrl: BASE });
    const body = JSON.parse(p2?.body ?? "") as { packages: Record<string, unknown[]> };
    const entries = expand(body.packages["acme/x"] ?? []);
    expect(entries.map((e) => [e.version, e.time, e["published-time"]])).toEqual([
      ["2.0.0", "2026-12-15T21:56:52+00:00", "2026-12-15T21:56:52+00:00"],
      ["1.1.0", "2026-11-02T08:30:15+00:00", "2026-11-02T08:30:15+00:00"],
      ["1.0.0", TIME, TIME],
    ]);
    for (const e of entries) {
      expect(e["published-time"]).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\+00:00$/);
    }
  });

  it("restores the time of versions published in the same second when expanding", () => {
    const same = ["3.0.0", "2.0.0", "1.0.0"].map((v, i) =>
      manifest(v, native(v), false, i === 2 ? "2026-09-01T00:00:00Z" : PUBLISHED),
    );
    const [p2] = adapter.buildIndex("acme/x", same, { publicUrl: BASE });
    const body = JSON.parse(p2?.body ?? "") as { packages: Record<string, unknown[]> };
    const minified = body.packages["acme/x"] ?? [];
    // The minified second entry repeats nothing the first already has.
    expect(minified[1]).not.toHaveProperty("time");
    expect(minified[1]).not.toHaveProperty("published-time");
    expect(expand(minified).map((e) => [e.version, e.time, e["published-time"]])).toEqual([
      ["3.0.0", TIME, TIME],
      ["2.0.0", TIME, TIME],
      ["1.0.0", "2026-09-01T00:00:00+00:00", "2026-09-01T00:00:00+00:00"],
    ]);
  });

  it("replaces a time and published-time the publisher put into composer.json", () => {
    const forged = native("forged", { time: "2001-01-01 00:00:00", "published-time": "never" });
    const [p2] = adapter.buildIndex("acme/x", [manifest("1.0.0", forged)], { publicUrl: BASE });
    const body = JSON.parse(p2?.body ?? "") as { packages: Record<string, unknown[]> };
    expect(expand(body.packages["acme/x"] ?? [])[0]).toMatchObject({
      time: TIME,
      "published-time": TIME,
    });
    expect(p2?.body).not.toContain("2001-01-01");
    expect(p2?.body).not.toContain("never");
  });

  it.each(["", "yesterday", "2026-13-45T10:00:00Z"])(
    "omits both times when the publication time is %j",
    (published) => {
      const forged = native("x", { time: "2001-01-01 00:00:00", "published-time": "never" });
      const [p2] = adapter.buildIndex("acme/x", [manifest("1.0.0", forged, false, published)], {
        publicUrl: BASE,
      });
      const body = JSON.parse(p2?.body ?? "") as { packages: Record<string, unknown[]> };
      const [entry] = expand(body.packages["acme/x"] ?? []);
      expect(entry).toMatchObject({ version: "1.0.0", description: "x" });
      expect(entry).not.toHaveProperty("time");
      expect(entry).not.toHaveProperty("published-time");
    },
  );

  it("expands to the full composer.json of each version", () => {
    const [p2] = adapter.buildIndex("acme/x", [manifest("1.0.0", fixture)], { publicUrl: BASE });
    const body = JSON.parse(p2?.body ?? "") as { packages: Record<string, unknown[]> };
    const [entry] = expand(body.packages["acme/x"] ?? []);
    expect(entry).toEqual({
      ...fixture,
      name: "acme/x",
      version: "1.0.0",
      version_normalized: "1.0.0.0",
      time: TIME,
      "published-time": TIME,
      dist: {
        type: "zip",
        url: `${BASE}/composer/dist/acme/x/1.0.0.zip`,
        reference: "1".repeat(64),
      },
    });
    expect(entry).not.toHaveProperty("source");
    expect(entry).not.toHaveProperty("dist.shasum");
  });

  it("emits computed SHA-1 and preserves mixed legacy metadata through filtering", () => {
    expect(adapter.digests).toEqual(["sha1"]);
    const versions = ["3.0.0", "2.0.0", "1.0.0"].map((v) =>
      manifest(v, { ...fixture, dist: { shasum: "forged" } }),
    );
    const sha1 = "b".repeat(40);
    for (const i of [0, 2]) {
      const file = versions[i]?.files[0];
      if (file !== undefined) file.digests = { sha1 };
    }
    const [p2] = adapter.buildIndex("acme/x", versions, { publicUrl: BASE });
    const body = JSON.parse(p2?.body ?? "") as { packages: Record<string, unknown[]> };
    const entries = expand(body.packages["acme/x"] ?? []);
    expect(entries.map((e) => (e.dist as Record<string, unknown>).shasum)).toEqual([
      sha1,
      undefined,
      sha1,
    ]);
    const filtered = adapter.filterIndex(body, (_n, v) => v !== "3.0.0") as typeof body;
    expect(expand(filtered.packages["acme/x"] ?? [])).toEqual(entries.slice(1));
  });

  it("writes an empty list when every version is yanked", () => {
    const [p2] = adapter.buildIndex("acme/x", [manifest("1.0.0", native("a"), true)], {
      publicUrl: BASE,
    });
    expect(JSON.parse(p2?.body ?? "")).toEqual({
      packages: { "acme/x": [] },
      minified: "composer/2.0",
    });
  });
});

describe("abandoned", () => {
  const dep = { message: "Moved", at: "2026-10-29T10:00:00Z" };
  const deprecated = (m: Manifest): Manifest => ({ ...m, deprecated: dep });
  /** `abandoned` of every entry `p2` serves, newest first. */
  const marks = (manifests: Manifest[]) => {
    const [file] = adapter.buildIndex("acme/x", manifests, { publicUrl: BASE });
    const body = JSON.parse(file?.body ?? "{}") as { packages: Record<string, unknown[]> };
    return expand((body.packages["acme/x"] ?? []) as Record<string, unknown>[]).map(
      (e) => e.abandoned,
    );
  };

  it("marks the package when every live version is deprecated, like p2", () => {
    const all = [deprecated(manifest("1.0.0", {})), deprecated(manifest("1.1.0", {}))];
    expect(adapter.abandoned?.("acme/x", all)).toBe(true);
    expect(marks(all)).toEqual([true, true]);
    const some = [manifest("1.0.0", {}), deprecated(manifest("1.1.0", {}))];
    expect(adapter.abandoned?.("acme/x", some)).toBe(false);
    expect(marks(some)).toEqual([undefined, undefined]);
    expect(adapter.abandoned?.("acme/x", [])).toBe(false);
  });

  it("ignores yanked versions", () => {
    const manifests = [manifest("1.0.0", {}, true), deprecated(manifest("1.1.0", {}))];
    expect(adapter.abandoned?.("acme/x", manifests)).toBe(true);
    expect(marks(manifests)).toEqual([true]);
  });

  it("does not mark the package when the newest version says `abandoned: false`", () => {
    const manifests = [
      deprecated(manifest("1.0.0", {})),
      deprecated(manifest("1.1.0", { abandoned: false })),
    ];
    expect(adapter.abandoned?.("acme/x", manifests)).toBe(false);
    expect(marks(manifests)).toEqual([false, undefined]);
  });

  it("keeps a version's own `abandoned` and still marks the others", () => {
    // Composer reads the entry of the installed version, so a project locked to 1.0.0 is warned
    // only when that entry is marked, whatever the newest one names as the replacement.
    for (const own of ["acme/new", true]) {
      const manifests = [
        deprecated(manifest("1.0.0", {})),
        deprecated(manifest("1.1.0", { abandoned: own })),
      ];
      expect(adapter.abandoned?.("acme/x", manifests)).toBe(true);
      expect(marks(manifests)).toEqual([own, true]);
    }
    // An older version's own value does not stop the derived mark of the others.
    const older = [
      deprecated(manifest("1.0.0", { abandoned: false })),
      deprecated(manifest("1.1.0", {})),
    ];
    expect(adapter.abandoned?.("acme/x", older)).toBe(true);
    expect(marks(older)).toEqual([true, false]);
  });
});

describe("filterIndex", () => {
  const manifests = ["1.0.0", "1.1.0", "2.0.0"].map((v, i) =>
    manifest(
      v,
      { name: "acme/x", description: v === "2.0.0" ? "new" : "old" },
      false,
      `2026-10-2${i}T10:00:00Z`,
    ),
  );
  const ctx = { publicUrl: BASE };
  const full = JSON.parse(adapter.buildIndex("acme/x", manifests, ctx)[0]?.body ?? "") as unknown;

  it("keeps the allowed versions and minifies them again", () => {
    const filtered = adapter.filterIndex(full, (_name, version) => version !== "1.1.0");
    const subset = [manifests[0], manifests[2]].filter((m) => m !== undefined);
    const expected = JSON.parse(
      adapter.buildIndex("acme/x", subset, ctx)[0]?.body ?? "",
    ) as unknown;
    expect(filtered).toEqual(expected);
  });

  it("keeps the publication times of the kept versions", () => {
    for (const dropped of ["2.0.0", "1.1.0"]) {
      const filtered = adapter.filterIndex(full, (_name, version) => version !== dropped) as {
        packages: Record<string, unknown[]>;
      };
      const kept = expand(filtered.packages["acme/x"] ?? []).map((e) => [
        e.version,
        e.time,
        e["published-time"],
      ]);
      const times: Record<string, string> = {
        "2.0.0": "2026-10-22T10:00:00+00:00",
        "1.1.0": "2026-10-21T10:00:00+00:00",
        "1.0.0": "2026-10-20T10:00:00+00:00",
      };
      expect(kept).toEqual(
        ["2.0.0", "1.1.0", "1.0.0"]
          .filter((v) => v !== dropped)
          .map((v) => [v, times[v], times[v]]),
      );
    }
  });

  it("passes the package name and version to the predicate", () => {
    const seen: string[] = [];
    adapter.filterIndex(full, (name, version) => {
      seen.push(`${name}@${version}`);
      return true;
    });
    expect(seen).toEqual(["acme/x@2.0.0", "acme/x@1.1.0", "acme/x@1.0.0"]);
  });

  it("returns an empty list when nothing is allowed", () => {
    expect(adapter.filterIndex(full, () => false)).toEqual({
      packages: { "acme/x": [] },
      minified: "composer/2.0",
    });
  });

  it("leaves other bodies alone", () => {
    expect(adapter.filterIndex({ packages: {}, minified: "composer/2.0" }, () => false)).toEqual({
      packages: {},
      minified: "composer/2.0",
    });
    expect(adapter.filterIndex("text", () => false)).toBe("text");
  });
});

describe("route", () => {
  const route = (path: string, method = "GET") => {
    const url = new URL(`${BASE}${path}`);
    return adapter.route(new Request(url, { method }), url);
  };

  it("routes the native Composer paths", () => {
    expect(route("/composer/packages.json")).toEqual({ kind: "listing" });
    expect(route("/composer/p2/acme/http-client.json")).toEqual({
      kind: "index",
      key: "composer/index/p2/acme/http-client.json",
      name: "acme/http-client",
    });
    expect(route("/composer/p2/acme/http-client~dev.json")).toEqual({
      kind: "index",
      key: "composer/index/p2/acme/http-client~dev.json",
      name: "acme/http-client",
    });
    expect(route("/composer/dist/acme/http-client/1.0.0-rc1.zip")).toEqual({
      kind: "archive",
      name: "acme/http-client",
      version: "1.0.0-rc1",
      file: null,
    });
    expect(route("/composer/packages.json", "HEAD")).toEqual({ kind: "listing" });
  });

  it.each([
    "/composer",
    "/composer/",
    "/composer/p2/Acme/x.json",
    "/composer/p2/acme.json",
    "/composer/p2/acme/x/y.json",
    "/composer/dist/acme/x/dev-main.zip",
    "/composer/dist/acme/x/1.0.0.tar",
    "/composer/packages.json/x",
  ])("does not route %s", (path) => expect(route(path)).toBeNull());

  it("routes reads only", () => {
    expect(route("/composer/packages.json", "POST")).toBeNull();
  });
});

describe("buildListing", () => {
  it("lists the visible packages with the metadata URL", () => {
    const ctx = {
      publicUrl: BASE,
      route: { kind: "listing" as const },
      allowed: () => true,
      readIndex: () => Promise.resolve(null),
    };
    expect(adapter.buildListing?.(["acme/b", "acme/a"], ctx)).toEqual({
      "metadata-url": "/composer/p2/%package%.json",
      "available-packages": ["acme/a", "acme/b"],
      packages: [],
    });
  });
});

describe("public access", () => {
  const PUBLIC = "https://registry.example/public";

  it("names the anonymous p2 files in the metadata URL under /public", () => {
    const ctx = {
      publicUrl: PUBLIC,
      public: true,
      route: { kind: "listing" as const },
      allowed: () => true,
      readIndex: () => Promise.resolve(null),
    };
    expect(adapter.buildListing?.(["acme/a"], ctx)).toMatchObject({
      "metadata-url": "/public/composer/p2/%package%.json",
    });
  });

  it("moves every dist URL of a stored p2 file under the base, whatever its origin", () => {
    const versions = ["2.0.0", "1.0.0"].map((v) => manifest(v, fixture));
    const [p2] = adapter.buildIndex("acme/x", versions, { publicUrl: "https://old.example" });
    const body: unknown = JSON.parse(p2?.body ?? "");
    const rebased = adapter.rebaseIndex?.(body, PUBLIC, p2?.key ?? "") as {
      packages: Record<string, Record<string, unknown>[]>;
    };
    const urls = expand(rebased.packages["acme/x"] ?? []).map(
      (e) => (e.dist as Record<string, unknown>).url,
    );
    expect(urls).toEqual([
      `${PUBLIC}/composer/dist/acme/x/2.0.0.zip`,
      `${PUBLIC}/composer/dist/acme/x/1.0.0.zip`,
    ]);
    // The stored body is not changed in place.
    expect(JSON.stringify(body)).toContain("https://old.example/composer/dist/");
  });

  it("keeps /public dist URLs once a partial view is filtered and minified again", () => {
    const versions = ["3.0.0", "2.0.0", "1.0.0"].map((v) => manifest(v, fixture));
    const [p2] = adapter.buildIndex("acme/x", versions, { publicUrl: BASE });
    const rebased = adapter.rebaseIndex?.(JSON.parse(p2?.body ?? ""), PUBLIC, "k");
    const filtered = adapter.filterIndex(rebased, (_n, v) => v !== "2.0.0") as {
      packages: Record<string, Record<string, unknown>[]>;
    };
    const urls = expand(filtered.packages["acme/x"] ?? []).map(
      (e) => (e.dist as Record<string, unknown>).url,
    );
    expect(urls).toEqual([
      `${PUBLIC}/composer/dist/acme/x/3.0.0.zip`,
      `${PUBLIC}/composer/dist/acme/x/1.0.0.zip`,
    ]);
  });

  it("keeps the private metadata URL root-relative whatever the base", () => {
    const ctx = {
      publicUrl: "https://registry.example/some/path",
      route: { kind: "listing" as const },
      allowed: () => true,
      readIndex: () => Promise.resolve(null),
    };
    expect(adapter.buildListing?.([], ctx)).toMatchObject({
      "metadata-url": "/composer/p2/%package%.json",
    });
  });

  it("leaves bodies it does not know alone", () => {
    expect(adapter.rebaseIndex?.("text", PUBLIC, "k")).toBe("text");
    expect(adapter.rebaseIndex?.({ packages: { "acme/x": "?" } }, PUBLIC, "k")).toEqual({
      packages: { "acme/x": "?" },
    });
  });
});

describe("dependencies", () => {
  it("takes require and require-dev entries of the real composer.json", () => {
    const m = manifest("2.1.0", structuredClone(fixture) as Record<string, unknown>);
    expect(adapter.dependencies(m)).toEqual([
      { name: "psr/http-client", constraint: "^1.0" },
      { name: "psr/http-factory", constraint: "^1.0" },
      { name: "psr/http-message", constraint: "^1.1 || ^2.0" },
      { name: "psr/log", constraint: "^2.0 || ^3.0" },
      { name: "phpunit/phpunit", constraint: "^10.5" },
      { name: "phpstan/phpstan", constraint: "^1.10" },
      { name: "nyholm/psr7", constraint: "^1.8" },
    ]);
  });

  it("skips platform packages, malformed keys and non-string constraints", () => {
    const m = manifest("1.0.0", {
      name: "acme/x",
      require: {
        php: "^8.1",
        "php-64bit": "*",
        "ext-json": "*",
        "lib-curl": ">=7",
        "composer-plugin-api": "^2.0",
        "composer-runtime-api": "^2.2",
        "acme/core": "dev-main as 1.0.0",
        "not-a-package": "1.0",
        "a/b/c": "1.0",
        "acme/odd": 1,
      },
      "require-dev": { "Acme/Tools": "~1.2" },
      replace: { "acme/old": "*" },
      provide: { "psr/log-implementation": "1.0" },
      conflict: { "acme/bad": "<1" },
    });
    expect(adapter.dependencies(m)).toEqual([
      { name: "acme/core", constraint: "dev-main as 1.0.0" },
      { name: "Acme/Tools", constraint: "~1.2" },
    ]);
  });

  it("returns nothing when the sections are missing or malformed", () => {
    expect(adapter.dependencies(manifest("1.0.0", { name: "acme/x" }))).toEqual([]);
    expect(adapter.dependencies(manifest("1.0.0", { require: ["acme/core"] }))).toEqual([]);
  });
});

describe("clientConfig", () => {
  const token = "shop-frontend:k7Qx2mN9pLw4vR8sT1bYc3dF6hJ0aZ5e";
  const snippets = adapter.clientConfig(`${BASE}/`, token, ["acme/sdk", "acme/http-client"]);
  const body = (i: number) => JSON.parse(snippets[i]?.body ?? "") as unknown;

  it("renders the config commands, the repository and both auth.json variants", () => {
    expect(snippets.map((s) => s.filename)).toEqual([
      "terminal",
      "composer.json",
      "auth.json",
      "composer.json",
      "auth.json",
      "composer.json",
      "composer.json",
      "terminal",
      "terminal",
    ]);
    expect(snippets[7]?.body).toBe(
      `export COMPOSER_AUTH='{"http-basic":{"packages.example.com":{"username":"shop-frontend","password":"k7Qx2mN9pLw4vR8sT1bYc3dF6hJ0aZ5e"}}}'\n`,
    );
    expect(snippets[0]?.body).toBe(
      `composer config repositories.sreg '{"type":"composer","url":"${BASE}/composer","canonical":true}'\n` +
        "composer config http-basic.packages.example.com shop-frontend k7Qx2mN9pLw4vR8sT1bYc3dF6hJ0aZ5e\n",
    );
    for (const i of [1, 3]) {
      expect(body(i)).toEqual({
        repositories: [{ type: "composer", url: `${BASE}/composer`, canonical: true }],
      });
    }
    expect(body(2)).toEqual({ bearer: { "packages.example.com": token } });
    expect(body(4)).toEqual({
      "http-basic": {
        "packages.example.com": {
          username: "shop-frontend",
          password: "k7Qx2mN9pLw4vR8sT1bYc3dF6hJ0aZ5e",
        },
      },
    });
  });

  it("renders the token-in-URL variant that needs no auth.json", () => {
    expect(snippets[5]?.title).toContain("no auth.json");
    expect(body(5)).toEqual({
      repositories: [
        {
          type: "composer",
          url: "https://shop-frontend:k7Qx2mN9pLw4vR8sT1bYc3dF6hJ0aZ5e@packages.example.com/composer",
          canonical: true,
        },
      ],
    });
  });

  it("renders the require command for the packages", () => {
    expect(snippets[8]?.body).toBe("composer require acme/http-client acme/sdk\n");
    expect(adapter.clientConfig(BASE, token, [])).toHaveLength(8);
  });

  it("keeps the port in the host and the token prefix in the login", () => {
    const [, , bearer, , basic] = adapter.clientConfig("http://localhost:8787", `srg_${token}`, []);
    expect(JSON.parse(bearer?.body ?? "")).toEqual({
      bearer: { "localhost:8787": `srg_${token}` },
    });
    expect(JSON.parse(basic?.body ?? "")).toMatchObject({
      "http-basic": { "localhost:8787": { username: "srg_shop-frontend" } },
    });
  });
});
