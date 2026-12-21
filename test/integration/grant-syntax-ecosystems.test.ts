/**
 * Authorization consistency with prerelease-sensitive grants in the shared syntax, end to end,
 * for the ecosystems whose native index is not the npm packument (docs/api.md 5.1, 5.1.5): for
 * every credential the versions in the native index, in `GET /api/v1/packages/<eco>/<name>` and
 * the versions whose main artifact downloads are the same set, and it is the set the grant
 * grants. Adding an ecosystem is one entry of {@link ECOSYSTEMS}.
 */

import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import type { Eco } from "../../src/adapters/types";
import { stagingKey } from "../../src/core/storage";
import { metadataFromNuspec, nuspecFor } from "../fixtures/nuget/nuspec";
import { pomFor } from "../fixtures/maven/pom";
import { call, credential, sha256Hex, type InitResult } from "./helpers";

interface Listed {
  versions: { version: string }[];
}

interface Ecosystem {
  eco: Eco;
  /** The package name as published and listed. */
  name: string;
  /** The versions to publish, in the ecosystem's own prerelease spelling. */
  versions: string[];
  /** Grant `versions` expressions and the versions each one must open. */
  cases: { versions: string; visible: string[] }[];
  publish(token: string, version: string): Promise<Response>;
  /** The versions the native index shows (maven-metadata.xml, flat container, registration). */
  indexes(token: string): Promise<Record<string, string[]>>;
  /** The status of the main artifact of one version. */
  artifactStatus(token: string, version: string): Promise<number>;
}

const basic = (token: string) => ({ authorization: `Basic ${btoa(token)}` });

async function initAndCommit(
  token: string,
  body: Record<string, unknown>,
  files: { name: string; bytes: Uint8Array; role?: string }[],
): Promise<Response> {
  const declared = await Promise.all(
    files.map(async (f) => ({ ...f, sha256: await sha256Hex(f.bytes) })),
  );
  const init = await call("POST", "/api/v1/publish/init", {
    token,
    body: {
      ...body,
      files: declared.map((f) => ({
        name: f.name,
        size: f.bytes.length,
        sha256: f.sha256,
        ...(f.role === undefined ? {} : { role: f.role }),
      })),
    },
  });
  if (init.status !== 200) return init;
  const { uploadId } = await init.json<InitResult>();
  for (const f of declared) {
    await env.R2_BUCKET.put(stagingKey(uploadId, f.name), f.bytes, { sha256: f.sha256 });
  }
  return call("POST", "/api/v1/publish/commit", { token, body: { uploadId } });
}

const bytesOf = (text: string) => new TextEncoder().encode(text);

const MAVEN_PATH = "/maven/com/acme/grantpre";

const MAVEN: Ecosystem = {
  eco: "maven",
  name: "com.acme:grantpre",
  versions: ["1.1.0", "1.2.0-beta-1", "1.2.0-RC1", "1.2.0", "1.3.0-alpha-1"],
  cases: [
    { versions: "1.2.0-beta.* || =1.2.0", visible: ["1.2.0-beta-1", "1.2.0"] },
    {
      versions: ">=1.0.0 <2.0.0 @pre",
      visible: ["1.1.0", "1.2.0-beta-1", "1.2.0-RC1", "1.2.0", "1.3.0-alpha-1"],
    },
    { versions: ">=1.0.0", visible: ["1.1.0", "1.2.0"] },
  ],
  publish: (token, version) =>
    initAndCommit(
      token,
      {
        eco: "maven",
        name: "com.acme:grantpre",
        version,
        manifest: {
          groupId: "com.acme",
          artifactId: "grantpre",
          version,
          packaging: "jar",
          pom: pomFor("com.acme", "grantpre", version),
          dependencies: [],
        },
      },
      [
        { name: `grantpre-${version}.pom`, bytes: bytesOf(`pom ${version}`) },
        { name: `grantpre-${version}.jar`, bytes: bytesOf(`jar ${version}`) },
      ],
    ),
  indexes: async (token) => {
    const res = await call("GET", `${MAVEN_PATH}/maven-metadata.xml`, { headers: basic(token) });
    if (res.status !== 200) return { metadata: [] };
    const xml = await res.text();
    return { metadata: [...xml.matchAll(/<version>([^<]+)<\/version>/g)].map((m) => m[1] ?? "") };
  },
  artifactStatus: async (token, version) =>
    (
      await call("GET", `${MAVEN_PATH}/${version}/grantpre-${version}.jar`, {
        headers: basic(token),
      })
    ).status,
};

interface Registration {
  items: { items: { catalogEntry: { version: string } }[] }[];
}

const NUGET: Ecosystem = {
  eco: "nuget",
  name: "Acme.GrantPre",
  versions: ["1.1.0", "1.2.0-beta.1", "1.2.0-rc.1", "1.2.0", "1.3.0-alpha.1"],
  cases: [
    { versions: "1.2.0-beta.* || =1.2.0", visible: ["1.2.0-beta.1", "1.2.0"] },
    {
      versions: ">=1.0.0 <2.0.0 @pre",
      visible: ["1.1.0", "1.2.0-beta.1", "1.2.0-rc.1", "1.2.0", "1.3.0-alpha.1"],
    },
    { versions: ">=1.0.0", visible: ["1.1.0", "1.2.0"] },
  ],
  publish: (token, version) =>
    initAndCommit(
      token,
      {
        eco: "nuget",
        name: "Acme.GrantPre",
        version,
        manifest: metadataFromNuspec(nuspecFor("Acme.GrantPre", version, [])),
      },
      [
        {
          name: `acme.grantpre.${version}.nupkg`,
          bytes: bytesOf(`nupkg ${version}`),
          role: "archive",
        },
      ],
    ),
  indexes: async (token) => {
    const flat = await call("GET", "/nuget/flat/acme.grantpre/index.json", {
      headers: basic(token),
    });
    const reg = await call("GET", "/nuget/registration/acme.grantpre/index.json", {
      headers: basic(token),
    });
    return {
      flat: flat.status === 200 ? (await flat.json<{ versions: string[] }>()).versions : [],
      registration:
        reg.status === 200
          ? (await reg.json<Registration>()).items.flatMap((page) =>
              page.items.map((leaf) => leaf.catalogEntry.version),
            )
          : [],
    };
  },
  artifactStatus: async (token, version) =>
    (
      await call("GET", `/nuget/flat/acme.grantpre/${version}/acme.grantpre.${version}.nupkg`, {
        headers: basic(token),
      })
    ).status,
};

const ECOSYSTEMS = [MAVEN, NUGET];

const sorted = (values: string[]) => [...values].sort();

/** Every set the registry shows for one credential, by view. */
async function views(e: Ecosystem, token: string): Promise<Record<string, string[]>> {
  const out = await e.indexes(token);
  const listing = await call("GET", `/api/v1/packages/${e.eco}/${encodeURIComponent(e.name)}`, {
    token,
  });
  out.listing =
    listing.status === 200 ? (await listing.json<Listed>()).versions.map((v) => v.version) : [];
  const downloadable: string[] = [];
  for (const version of e.versions) {
    const status = await e.artifactStatus(token, version);
    expect([e.eco, version, [200, 302, 404, 403].includes(status)]).toEqual([e.eco, version, true]);
    if (status === 200 || status === 302) downloadable.push(version);
  }
  out.downloadable = downloadable;
  return out;
}

let admin: string;
let ci: string;
let counter = 0;

beforeAll(async () => {
  admin = await credential("gse-admin", "admin");
  // An admin manages credentials; publishing needs a `publish` grant.
  ci = await credential(
    "gse-ci",
    "publish",
    ECOSYSTEMS.map((e) => ({ eco: e.eco, package: "*", versions: "*" })),
  );
  for (const e of ECOSYSTEMS) {
    for (const version of e.versions) {
      const res = await e.publish(ci, version);
      expect([e.eco, version, res.status]).toEqual([e.eco, version, 201]);
    }
  }
});

describe.each(ECOSYSTEMS)("$eco prerelease grants", (e) => {
  it("shows an admin every version in every view", async () => {
    for (const [view, seen] of Object.entries(await views(e, admin))) {
      expect([view, sorted(seen)]).toEqual([view, sorted(e.versions)]);
    }
  });

  it.each(e.cases)(
    "opens the same versions in the index, the listing and the downloads for $versions",
    async ({ versions, visible }) => {
      const token = await credential(`gse-${e.eco}-${++counter}`, "read", [
        { eco: e.eco, package: e.name, versions, transitive: false },
      ]);
      for (const [view, seen] of Object.entries(await views(e, token))) {
        expect([view, sorted(seen)]).toEqual([view, sorted(visible)]);
      }
    },
  );
});
