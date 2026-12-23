import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PackageVersion } from "../../src/core/admin";
import { createSession, getCredential, putCredential } from "../../src/core/auth";
import { upgradePackageEntries } from "../../src/core/cron";
import type { Grant } from "../../src/core/grants";
import { listPackageSummaries, type PackageView } from "../../src/core/packages";
import { rebuildPackagesMeta } from "../../src/core/packagesMeta";
import { setYanked } from "../../src/core/repository/modify";
import { PACKAGES_META_KEY, readPackagesMeta } from "../../src/core/storage";
import {
  artifact,
  buildx,
  cosignBundle,
  cosignLegacy,
  helmChart,
  type OciImage,
  orasSbom,
  singleArch,
  untaggedName,
} from "../fixtures/oci/images";
import { context, NOW, patchState, STATE_KEY } from "../support/repository";
import { call, credential, expectReadRedirect, ORIGIN, publishComposer } from "./helpers";
import { keyOf, publishImage } from "./ociPublish";

const SITE = "https://images.example.com";
const oci = (pkg: string, versions = "*"): Grant => ({ eco: "oci", package: pkg, versions });

const V141 = await singleArch([1, 2]);
const V142 = await buildx();
const V200 = await singleArch([7]);
const YANKED = await singleArch([8]);
const UNTAGGED = await artifact();
const UNTAGGED_NAME = `untagged-sha256-${UNTAGGED.root.hex}`;
const IMAGES: Record<string, OciImage> = {
  "1.4.1": V141,
  "1.4.2": V142,
  "2.0.0": V200,
  "3.0.0": YANKED,
  main: V141,
  [UNTAGGED_NAME]: UNTAGGED,
};

let publisher: string;
let admin: string;
let reader: string;
let narrow: string;
/** Reads 1.4.1 alone, but yanks everything. */
let mixed: string;
let yanker: string;

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  publisher = await credential("publisher", "publish", [
    oci("acme/**"),
    { eco: "composer", package: "acme/*", versions: "*" },
  ]);
  admin = await credential("root", "admin");
  reader = await credential("reader", "read", [oci("acme/*")]);
  narrow = await credential("narrow", "read", [oci("acme/api", "1.*")]);
  mixed = await credential("mixed", "read", [oci("acme/api", "=1.4.1")]);
  const record = await getCredential(env, "mixed");
  if (record === null) throw new Error("No credential.");
  await putCredential(env, {
    ...record,
    roles: ["read", "yank"],
    grants: { ...record.grants, yank: [oci("acme/api")] },
  });
  yanker = await credential("yanker", "yank", [oci("acme/api")]);
  for (const [version, image] of Object.entries(IMAGES)) {
    const tags = version === "1.4.2" ? ["stable"] : [];
    expect((await publishImage(publisher, image, version, tags)).status, version).toBe(201);
  }
  await setYanked(context(env.R2_BUCKET), { version: "3.0.0", yanked: true, allows: () => true });
  await rebuildPackagesMeta(env, "oci");
  expect((await publishComposer(publisher, "acme/sdk", "1.0.0")).status).toBe(201);
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
});

afterAll(() => {
  vi.useRealTimers();
});

async function packages(token: string): Promise<PackageView[]> {
  const response = await call("GET", "/api/v1/packages", { token });
  expect(response.status).toBe(200);
  return (await response.json<{ packages: PackageView[] }>()).packages;
}

async function apiPackage(token: string): Promise<PackageView> {
  const response = await call("GET", "/api/v1/packages/oci/acme%2Fapi", { token });
  expect(response.status).toBe(200);
  return response.json<PackageView>();
}

function listed(version: string, tags: string[], kind = "image"): PackageVersion {
  const { root } = IMAGES[version] as OciImage;
  return {
    version,
    published: "2026-12-22T12:00:00Z",
    yanked: version === "3.0.0",
    files: [
      {
        name: `sha256-${root.hex}`,
        size: root.bytes.byteLength,
        sha256: root.hex,
        role: "manifest",
      },
    ],
    oci: {
      digest: root.digest,
      mediaType: root.mediaType,
      kind: kind as "image",
      tags,
    },
  };
}

const ALL = [
  listed("3.0.0", []),
  listed("2.0.0", ["2", "2.0", "latest"]),
  listed("1.4.2", ["1", "1.4", "stable"]),
  listed("1.4.1", []),
  listed("main", []),
  listed(UNTAGGED_NAME, [], "untagged"),
];

const session = async (project: string) => ({
  cookie: `sreg_session=${await createSession(env, project)}`,
});

async function page(path: string, project: string, status = 200): Promise<string> {
  const response = await call("GET", path, { headers: await session(project) });
  expect(response.status, path).toBe(status);
  return response.text();
}

const PAGE = "/packages/oci/acme%2Fapi";

/** The badges in the row of a version on the package page. */
function badges(html: string, version: string): string[] {
  const row =
    html
      .split('<li class="version-row">')
      .slice(1)
      .find((r) => r.includes(`>${version}</`)) ?? "";
  return [...row.matchAll(/<span class="badge">([^<]*)<\/span>/g)].map(([, text = ""]) => text);
}

describe("GET /api/v1/packages", () => {
  it("lists a repository with the root manifest and the oci object of each version", async () => {
    const view = { eco: "oci", name: "acme/api", versions: ALL };
    expect((await packages(admin)).find(({ eco }) => eco === "oci")).toEqual(view);
    expect(await apiPackage(admin)).toEqual(view);
    expect(await apiPackage(reader)).toEqual({ ...view, dependencies: [] });
    expect(await packages(reader)).toEqual([{ ...view, dependencies: [] }]);
  });

  it("resolves the tags among what the caller may read", async () => {
    const versions = [listed("1.4.2", ["1", "1.4", "latest", "stable"]), listed("1.4.1", [])];
    expect((await apiPackage(narrow)).versions).toEqual(versions);
    // The yank grants show the versions but do not count for the tags.
    expect((await apiPackage(yanker)).versions).toEqual(
      ALL.map((v) => ({ ...v, oci: { ...v.oci, tags: [] } })),
    );
    const tags = (await apiPackage(mixed)).versions.map((v) => [v.version, v.oci?.tags]);
    expect(tags).toEqual([
      ["3.0.0", []],
      ["2.0.0", []],
      ["1.4.2", []],
      ["1.4.1", ["1", "1.4", "latest"]],
      ["main", []],
      [UNTAGGED_NAME, []],
    ]);
  });

  it("agrees with /v2/ and the panel for the same credential", async () => {
    for (const [project, token] of Object.entries({ reader, narrow, mixed, root: admin })) {
      const { versions } = await apiPackage(token);
      const html = await page(PAGE, project);
      const names: string[] = [];
      for (const { version, yanked, oci: image } of versions) {
        const tags = image?.tags ?? [];
        expect(badges(html, version), `${project}: ${version}`).toEqual(tags);
        names.push(...tags);
        for (const tag of tags) {
          const response = await call("HEAD", `/v2/acme/api/manifests/${tag}`, { token });
          expect(response.headers.get("docker-content-digest"), tag).toBe(image?.digest);
        }
        const own = await call("HEAD", `/v2/acme/api/manifests/${version}`, { token });
        if (own.status === 200 && !yanked && image?.kind === "image") names.push(version);
      }
      const list = await call("GET", "/v2/acme/api/tags/list", { token });
      expect((await list.json<{ tags: string[] }>()).tags, project).toEqual(names.sort());
    }
  });

  it("tells nothing about where the objects are", async () => {
    const state = await (
      await env.R2_BUCKET.get(STATE_KEY)
    )?.json<{
      versions: Record<string, { gen: string }>;
    }>();
    const gens = Object.values(state?.versions ?? {}).map(({ gen }) => gen);
    expect(gens).toHaveLength(6);
    const texts = [
      await (await call("GET", "/api/v1/packages", { token: admin })).text(),
      await (await call("GET", "/api/v1/packages/oci/acme%2Fapi", { token: admin })).text(),
      await page(PAGE, "root"),
      await page(`${PAGE}/1.4.2`, "root"),
    ];
    for (const text of texts) {
      for (const gen of gens) expect(text).not.toContain(gen.slice(0, 26));
      expect(text).not.toMatch(/oci\/(?:blobs|pkg|state|index)|"gen"|"objects"|"mediaTypes"/);
    }
  });

  it("leaves other ecosystems as they were", async () => {
    const [composer] = await packages(admin);
    expect(composer).toMatchObject({ eco: "composer", name: "acme/sdk" });
    expect(Object.keys(composer?.versions[0] ?? {})).toEqual([
      "version",
      "published",
      "yanked",
      "files",
    ]);
  });

  it("answers 404 for a repository that is hidden, unknown or being deleted", async () => {
    const other = await credential("other", "read", [oci("other/*"), oci("acme/api", "9.*")]);
    for (const [token, name] of [
      [other, "acme%2Fapi"],
      [admin, "acme%2Fnone"],
    ] as const) {
      const response = await call("GET", `/api/v1/packages/oci/${name}`, { token });
      expect(response.status).toBe(404);
    }
    const body = (await (await env.R2_BUCKET.get(STATE_KEY))?.text()) ?? "";
    await patchState(env.R2_BUCKET, () => ({ purge: { id: "p" } }));
    const response = await call("GET", "/api/v1/packages/oci/acme%2Fapi", { token: admin });
    expect(response.status).toBe(404);
    await env.R2_BUCKET.put(STATE_KEY, body);
  });
});

describe("a repository whose state document is lost or damaged", () => {
  it("does not hide the other packages", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const body = (await (await env.R2_BUCKET.get(STATE_KEY))?.text()) ?? "";
    const meta = (await (await env.R2_BUCKET.get(PACKAGES_META_KEY))?.text()) ?? "";
    try {
      for (const damage of [
        () => env.R2_BUCKET.delete(STATE_KEY),
        () => env.R2_BUCKET.put(STATE_KEY, '{"format":1}'),
      ]) {
        await damage();
        expect((await packages(admin)).map(({ eco }) => eco)).toEqual(["composer"]);
        expect(log).toHaveBeenCalled();
        const one = await call("GET", "/api/v1/packages/oci/acme%2Fapi", { token: admin });
        expect(one.status).toBeGreaterThanOrEqual(500);
        await one.body?.cancel();
        // The rebuild leaves it out, and keeps the rest.
        const rebuilt = await rebuildPackagesMeta(env);
        expect(rebuilt.oci).toEqual({});
        expect(Object.keys(rebuilt.composer)).toEqual(["acme/sdk"]);

        // An entry without version names, as an older release wrote them.
        const old = { oci: { "acme/api": { versions: 6, updated: "2026-01-01T00:00:00Z" } } };
        await env.R2_BUCKET.put(PACKAGES_META_KEY, JSON.stringify(old));
        expect(await upgradePackageEntries(env)).toBe(0);
        const root = { project: "root", roles: ["admin" as const], grants: EMPTY_GRANTS };
        expect(await listPackageSummaries(env, root)).toEqual([]);
        await env.R2_BUCKET.put(PACKAGES_META_KEY, meta);
      }
    } finally {
      await env.R2_BUCKET.put(STATE_KEY, body);
      await env.R2_BUCKET.put(PACKAGES_META_KEY, meta);
      log.mockRestore();
    }
  });
});

const EMPTY_GRANTS = { read: [], publish: [], yank: [], delete: [] };

describe("_meta/packages.json", () => {
  const entry = {
    versions: 6,
    updated: "2026-12-22T12:00:00Z",
    names: [UNTAGGED_NAME, "main", "1.4.1", "1.4.2", "2.0.0", "3.0.0"],
    latestYanked: true,
  };

  it("is rebuilt with the repositories, as a publish leaves it", async () => {
    const before = await readPackagesMeta(env);
    expect(before.oci).toEqual({ "acme/api": entry });
    await env.R2_BUCKET.delete(PACKAGES_META_KEY);
    expect(await rebuildPackagesMeta(env)).toEqual({
      ...before,
      composer: { "acme/sdk": { versions: 1, updated: expect.any(String) as string } },
    });
    await publishImage(publisher, V141, "1.0.0", [], "acme/deep/name");
    const published = (await readPackagesMeta(env)).oci;
    expect((await rebuildPackagesMeta(env, "oci")).oci).toEqual(published);
    expect(Object.keys(published)).toEqual(["acme/api", "acme/deep/name"]);
  });

  it("gets a complete entry for one without version names", async () => {
    const { names, latestYanked, ...old } = entry;
    expect([names.length, latestYanked]).toEqual([6, true]);
    const meta = await readPackagesMeta(env);
    const put = (value: unknown) => env.R2_BUCKET.put(PACKAGES_META_KEY, JSON.stringify(value));
    await put({ ...meta, oci: { "acme/api": old } });
    const root = { project: "root", roles: ["admin" as const], grants: EMPTY_GRANTS };
    const summary = { eco: "oci", name: "acme/api" };
    const found = (await listPackageSummaries(env, root)).find(({ eco }) => eco === "oci");
    expect(found).toMatchObject({
      ...summary,
      versions: [{ version: "3.0.0", yanked: true }, {}, {}, {}, {}, {}],
    });
    // The newest version it may see is not the newest one.
    const own = {
      ...root,
      roles: ["read" as const],
      grants: { ...EMPTY_GRANTS, read: [oci("acme/api", "2.*")] },
    };
    expect(await listPackageSummaries(env, own)).toEqual([
      { ...summary, versions: [{ version: "2.0.0", yanked: false }] },
    ]);
    await upgradePackageEntries(env);
    expect((await readPackagesMeta(env)).oci["acme/api"]).toEqual(entry);
    expect(await listPackageSummaries(env, own)).toEqual([
      { ...summary, versions: [{ version: "2.0.0", yanked: false }] },
    ]);
  });
});

describe("the panel", () => {
  it("lists the repository", async () => {
    expect(await page("/", "reader")).toContain(`href="${PAGE}"`);
    expect(await page("/admin/packages", "root")).toContain(`href="${PAGE}"`);
  });

  it("shows the tags next to the versions and how to pull", async () => {
    const html = await page(PAGE, "narrow");
    expect(html).toContain("they can differ for another credential");
    expect(html).toContain("docker pull registry.test/acme/api:&lt;tag&gt;");
    expect(html).toContain("--username narrow --password-stdin");
    expect(html).not.toContain("2.0.0");
    expect(html).not.toContain("1 file");
    // Not "latest", which is a tag here.
    expect(html).toContain('· highest <span class="version">1.4.2</span>');
    const all = await page(PAGE, "reader");
    expect(all).toContain("· untagged</span>");
    const apart = all.indexOf("<summary>Untagged versions (1)</summary>");
    expect(apart).toBeGreaterThan(all.indexOf(">main</a>"));
    expect(all.indexOf(`>${UNTAGGED_NAME}</a>`)).toBeGreaterThan(apart);
    // Whoever only yanks sees the versions, but neither tags nor configuration.
    const yank = await page(PAGE, "yanker");
    expect(yank).toContain("1.4.2");
    expect(badges(yank, "1.4.2")).toEqual([]);
    expect(yank).not.toContain("docker pull");
  });

  it("shows a version of a multi-platform image with all its files", async () => {
    const html = await page(`${PAGE}/1.4.2`, "narrow");
    expect(html).toContain(V142.root.digest);
    expect(html).toContain(V142.root.mediaType);
    expect(html).toContain("linux/amd64");
    expect(html).toContain("linux/arm64");
    expect(html).not.toContain("unknown/unknown");
    for (const tag of ["1", "1.4", "latest", "stable"]) {
      expect(html).toContain(`<span class="badge">${tag}</span>`);
    }
    expect(html).toContain("Automatic tags</th>");
    expect(html).toContain("Manual tags</th>");
    expect(html).toContain("attestation of linux/arm64/v8</span>");
    for (const { hex } of V142.blobs) expect(html).toContain(`/files/sha256-${hex}"`);
    expect(html).toContain("docker pull registry.test/acme/api:1.4.2");
    expect(html).toContain(`docker pull registry.test/acme/api@${V142.root.digest}`);
  });

  it("shows a version of a single-platform image and an untagged one", async () => {
    const html = await page(`${PAGE}/1.4.1`, "reader");
    expect(html).toContain(V141.root.digest);
    expect(html).not.toContain("Platforms");
    expect(html).not.toContain(" tags</th>");
    expect(await page(`${PAGE}/${UNTAGGED_NAME}`, "reader")).toContain("<td>untagged</td>");
  });

  it("offers a yanked version by its digest only", async () => {
    const html = await page(`${PAGE}/3.0.0`, "reader");
    expect(html).toContain("it can still be pulled by digest");
    expect(html).toContain(`docker pull registry.test/acme/api@${YANKED.root.digest}`);
    expect(html).not.toContain("acme/api:3.0.0");
  });

  it("downloads every file from the object that holds it", async () => {
    for (const { hex, bytes } of V142.blobs) {
      const path = `${PAGE}/1.4.2/files/sha256-${hex}`;
      for (const method of ["GET", "HEAD"] as const) {
        const response = await call(method, path, { headers: await session("narrow") });
        await expectReadRedirect(response, method);
        const object = await env.R2_BUCKET.get(keyOf(response.headers.get("location") ?? ""));
        expect(new Uint8Array((await object?.arrayBuffer()) ?? [])).toEqual(bytes);
      }
    }
    await page(`${PAGE}/1.4.2/files/sha256-${"0".repeat(64)}`, "narrow", 404);
    await page(`${PAGE}/1.4.2/files/constructor`, "narrow", 404);
    // The file exists, but only in a version it may not read.
    await page(`${PAGE}/2.0.0/files/sha256-${V200.root.hex}`, "narrow", 404);
  });

  it("shows nothing of versions that do not exist, are hidden or lost their manifest", async () => {
    await page(`${PAGE}/9.9.9`, "reader", 404);
    await page(`${PAGE}/constructor`, "reader", 404);
    await page(`${PAGE}/2.0.0`, "narrow", 404);
    const list = await env.R2_BUCKET.list({ prefix: "oci/pkg/acme__api/main/" });
    const key = list.objects[0]?.key ?? "";
    const body = (await (await env.R2_BUCKET.get(key))?.text()) ?? "";
    await env.R2_BUCKET.put(key, "{}");
    await page(`${PAGE}/main`, "reader", 404);
    await env.R2_BUCKET.put(key, body);
    await page(`${PAGE}/main`, "reader");
  });
});

describe("the pages of a public repository", () => {
  it("show the tags among the public versions and pull from its host", async () => {
    const created = await call("POST", "/api/v2/public-repositories", {
      token: admin,
      body: { id: "images", hosts: ["images.example.com"], grants: [oci("acme/api", "1.*")] },
    });
    expect(created.status).toBe(201);
    const site = async (path: string) => {
      const response = await exports.default.fetch(new Request(`${SITE}${path}`));
      expect(response.status, path).toBe(200);
      return response.text();
    };
    const html = await site(PAGE);
    expect(badges(html, "1.4.2")).toEqual(["1", "1.4", "latest", "stable"]);
    expect(html).toContain("docker pull images.example.com/acme/api:&lt;tag&gt;");
    expect(html).not.toContain("docker login");
    expect(html).not.toContain("2.0.0");
    const version = await site(`${PAGE}/1.4.2`);
    expect(version).toContain("docker pull images.example.com/acme/api:1.4.2");
    expect(await site("/")).toContain("acme/api");
  });

  it("offer no pull where no client can: under /public of the registry's host", async () => {
    const access = (grants: Grant[]) =>
      call("PUT", "/api/v2/public-access", { token: admin, body: { grants } });
    expect((await access([oci("acme/api", "1.*")])).status).toBe(200);
    const response = await exports.default.fetch(new Request(`${ORIGIN}${PAGE}`));
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("1.4.2");
    expect(html).not.toContain("docker pull");
    const version = await (
      await exports.default.fetch(new Request(`${ORIGIN}${PAGE}/1.4.2`))
    ).text();
    expect(version).not.toContain("docker pull");
    for (const text of [html, version]) expect(text).toContain("public repository on a host of");
    // Signed in, the same page has the commands instead.
    expect(await page(PAGE, "reader")).not.toContain("public repository on a host of");
    await access([]);
  });
});

describe("the panel pages of other artifacts", () => {
  const OTHER = "/packages/oci/acme%2Fsigned";

  it("show the referrers of a signed image, with links to what the viewer may open", async () => {
    const signed = await singleArch([50]);
    const bundle = await cosignBundle(signed.root);
    const sbom = await orasSbom(signed.root);
    const legacy = await cosignLegacy(signed.root);
    const legacyName = `sha256-${signed.root.hex}.sig`;
    const parts: [OciImage, string][] = [
      [signed, "1.0.0"],
      [bundle, untaggedName(bundle)],
      [sbom, untaggedName(sbom)],
      [legacy, legacyName],
    ];
    for (const [image, version] of parts) {
      const { status } = await publishImage(publisher, image, version, undefined, "acme/signed");
      expect(status, version).toBe(201);
    }
    const signedOnly = await credential("signed", "read", [oci("acme/signed", "1.*")]);
    const named = parts.slice(1).map(([, version]) => oci("acme/signed", `=${version}`));
    const referrersOnly = await credential("referrers", "read", named);

    const html = await page(`${OTHER}/1.0.0`, "reader");
    const section = html.slice(html.indexOf('id="referrers"'), html.indexOf('id="files"'));
    expect(section).toContain("application/vnd.dev.sigstore.bundle.v0.3+json");
    expect(section).toContain("application/spdx+json");
    expect(section.match(/legacy cosign/g)).toHaveLength(1);
    for (const [image, version] of parts.slice(1)) {
      expect(section).toContain(`href="${OTHER}/${version}"><code>${image.root.digest}</code>`);
      const own = await page(`${OTHER}/${version}`, "reader");
      expect(own).toContain('<h2 id="image">Referrer</h2>');
      expect(own).toContain(`href="${OTHER}/1.0.0"><code>${signed.root.digest}</code>`);
      expect(own).toContain(`oras manifest fetch --pretty registry.test/acme/signed@`);
      expect(own).not.toContain("docker pull");
    }

    // The referrers are read through the image, as in the native protocol: whoever may read the
    // image opens them, although no grant names them.
    const native = (token: string, image: OciImage) =>
      call("GET", `/v2/acme/signed/manifests/${image.root.digest}`, { token });
    const narrowed = await page(`${OTHER}/1.0.0`, "signed");
    for (const [image, version] of parts.slice(1)) {
      const path = `${OTHER}/${version}`;
      const file = `${path}/files/sha256-${image.root.hex}`;
      expect((await native(signedOnly, image)).status, version).toBe(200);
      expect(narrowed).toContain(`href="${path}"><code>${image.root.digest}</code>`);
      expect(await page(path, "signed")).toContain(`href="${OTHER}/1.0.0"><code>`);
      await page(file, "signed", 302);
      // A grant that names only the referrer opens nothing.
      expect((await native(referrersOnly, image)).status, version).toBe(404);
      await page(path, "referrers", 404);
      await page(file, "referrers", 404);
      await page(path, "root");
      await page(file, "root", 302);
    }

    const list = await page(OTHER, "reader");
    expect(list).toContain("<summary>Signatures and other referrers (3)</summary>");
    expect(list).toContain('· highest <span class="version">1.0.0</span>');
  });

  it("show a Helm chart as one", async () => {
    const chart = await helmChart();
    const { status } = await publishImage(publisher, chart, "0.1.0", undefined, "acme/chart");
    expect(status).toBe(201);
    const html = await page("/packages/oci/acme%2Fchart/0.1.0", "reader");
    expect(html).toContain('<h2 id="image">Helm chart</h2>');
    expect(html).toContain("application/vnd.cncf.helm.config.v1+json");
    expect(html).toContain("helm pull oci://registry.test/acme/chart --version 0.1.0");
    expect(html).toContain("org.opencontainers.image.title");
    expect(html).not.toContain("docker pull");
  });
});
