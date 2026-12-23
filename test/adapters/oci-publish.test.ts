import { describe, expect, it } from "vitest";
import { ociAdapter } from "../../src/adapters/oci";
import { MAX_ANNOTATIONS_BYTES } from "../../src/adapters/oci/graph";
import { MAX_NATIVE_BYTES, checkTagName, referrerDetails } from "../../src/adapters/oci/prepare";
import type { PreparedPublish, PublishInit } from "../../src/adapters/types";
import { ValidationError } from "../../src/core/errors";
import {
  artifact,
  buildx,
  type DeclaredFile,
  type DeclaredManifest,
  declaredManifest,
  descriptor,
  DOCKER_LIST,
  DOCKER_MANIFEST,
  dockerList,
  emptyJson,
  helmChart,
  image,
  initBody,
  type Json,
  layerBlob,
  manifestBlob,
  OCI_INDEX,
  OCI_MANIFEST,
  type OciBlob,
  type OciImage,
  orasSbom,
  singleArch,
  untaggedName,
} from "../fixtures/oci/images";

const HEX = "0".repeat(64);
const DIGEST = `sha256:${HEX}`;

function prepare(input: PublishInit): Promise<PreparedPublish> {
  if (ociAdapter.repository === undefined) throw new Error("oci has repositories");
  return ociAdapter.repository.prepare(input);
}

async function refusal(input: PublishInit): Promise<string> {
  const error: unknown = await prepare(input).then(
    () => new Error("The publish was accepted."),
    (e: unknown) => e,
  );
  if (!(error instanceof ValidationError)) throw error;
  expect(error.code).toBe("invalid_request");
  return error.message;
}

/** The body for an image, changed by `edit`. */
function edited(
  of: OciImage,
  edit: (body: {
    files: DeclaredFile[];
    manifests: DeclaredManifest[];
    manifest: Json;
    input: PublishInit;
  }) => void,
  version = "1.4.2",
): PublishInit {
  const input: PublishInit = structuredClone(initBody(of, version));
  edit({
    files: input.files as DeclaredFile[],
    manifests: input.manifest.manifests as DeclaredManifest[],
    manifest: input.manifest,
    input,
  });
  return input;
}

const SINGLE = await singleArch();
const [ROOT, CONFIG, LAYER] = SINGLE.blobs as [OciBlob, OciBlob, OciBlob];

/** A single-platform image whose manifest has other fields than usual. */
async function variant(fields: Json, mediaType = OCI_MANIFEST): Promise<OciImage> {
  const root = await manifestBlob(mediaType, {
    schemaVersion: 2,
    mediaType,
    config: descriptor(CONFIG),
    layers: [descriptor(LAYER)],
    ...fields,
  });
  return image(root, [CONFIG, LAYER]);
}

/** An index over the given entries. */
async function index(
  entries: readonly Json[],
  parts: readonly OciBlob[],
  fields: Json = {},
): Promise<OciImage> {
  const value = { schemaVersion: 2, mediaType: OCI_INDEX, manifests: entries, ...fields };
  return image(await manifestBlob(OCI_INDEX, value), parts);
}

describe("accepted images", () => {
  it("prepares a single-platform image", async () => {
    const body = initBody(SINGLE, "1.4.2", ["stable", "edge", "stable"]);
    const labelled = body.files.map((file) => ({ ...file, labels: { a: "b" } }));
    expect(await prepare({ ...body, files: labelled })).toEqual({
      manifest: {
        eco: "oci",
        name: "acme/api",
        version: "1.4.2",
        files: body.files,
        published: "",
        publishedBy: "",
        yanked: false,
        native: {
          digest: ROOT.digest,
          mediaType: OCI_MANIFEST,
          artifactType: "application/vnd.oci.image.config.v1+json",
          manifests: [],
        },
      },
      kind: "image",
      tags: ["stable", "edge"],
      root: { digest: ROOT.digest, mediaType: OCI_MANIFEST, size: ROOT.bytes.byteLength },
      mediaTypes: Object.fromEntries(SINGLE.blobs.map((b) => [`sha256-${b.hex}`, b.mediaType])),
    });
  });

  it("describes every manifest of a Buildx index, attestations included", async () => {
    const of = await buildx();
    const { manifest, root, mediaTypes } = await prepare(initBody(of, "1.4.2"));
    expect(root.mediaType).toBe(OCI_INDEX);
    // The layer both platforms share is one file: 5 manifests, 4 configs, 3 + 2 layers.
    expect(manifest.files).toHaveLength(14);
    expect(Object.keys(mediaTypes)).toHaveLength(14);
    const children = manifest.native.manifests as Json[];
    expect(children.map((c) => c.platform)).toEqual([
      { architecture: "amd64", os: "linux" },
      { architecture: "arm64", os: "linux", variant: "v8" },
      { architecture: "unknown", os: "unknown" },
      { architecture: "unknown", os: "unknown" },
    ]);
    expect(children[2]?.annotations).toEqual({
      "vnd.docker.reference.digest": children[0]?.digest,
      "vnd.docker.reference.type": "attestation-manifest",
    });
    expect(manifest.native).not.toHaveProperty("artifactType");
  });

  it("accepts a Docker manifest list", async () => {
    const { manifest, root } = await prepare(initBody(await dockerList(), "1.4.2"));
    expect(root.mediaType).toBe(DOCKER_LIST);
    expect(manifest.native.manifests).toMatchObject([
      { mediaType: DOCKER_MANIFEST, platform: { architecture: "amd64" } },
      { mediaType: DOCKER_MANIFEST, platform: { architecture: "arm", variant: "v7" } },
    ]);
  });

  it("keeps the known fields of a platform alone", async () => {
    const platform = {
      os: "windows",
      architecture: "amd64",
      "os.version": "10.0.26100.1742",
      "os.features": ["win32k"],
    };
    const entry = descriptor(ROOT, { platform: { ...platform, note: "x".repeat(1000) } });
    const { manifest } = await prepare(initBody(await index([entry], SINGLE.blobs), "1.4.2"));
    expect(manifest.native.manifests).toMatchObject([{ platform }]);
    expect((manifest.native.manifests as Json[])[0]?.platform).toEqual(platform);
  });

  it("accepts media types of 255 characters", async () => {
    const mediaType = `${"a".repeat(127)}/${"b".repeat(127)}`;
    const of = await variant({ layers: [descriptor(LAYER, { mediaType })] });
    const { mediaTypes } = await prepare(initBody(of, "1.4.2"));
    expect(mediaTypes[`sha256-${LAYER.hex}`]).toBe(mediaType);
  });

  it("falls back to the media type of the config for a Helm chart", async () => {
    const { manifest, kind } = await prepare(initBody(await helmChart(), "0.1.0"));
    expect(kind).toBe("image");
    expect(manifest.native).toMatchObject({
      artifactType: "application/vnd.cncf.helm.config.v1+json",
      annotations: { "org.opencontainers.image.title": "api" },
    });
  });

  it("accepts an artifact whose config is its layer too, under either role", async () => {
    const of = await artifact();
    const { manifest } = await prepare(initBody(of, "policy-7"));
    expect(manifest.native.artifactType).toBe("application/vnd.acme.policy.v1");
    const asLayer = edited(of, ({ files }) => Object.assign(files[1] as object, { role: "layer" }));
    expect((await prepare(asLayer)).manifest.files[1]?.role).toBe("layer");
    // An empty `artifactType` is none.
    const empty = await prepare(initBody(await artifact({ artifactType: "" }), "policy-7"));
    expect(empty.manifest.native.artifactType).toBe("application/vnd.oci.empty.v1+json");
  });

  it("takes an untagged version named after its root digest", async () => {
    const prepared = await prepare(initBody(SINGLE, `untagged-sha256-${ROOT.hex}`, ["prod"]));
    expect(prepared).toMatchObject({ kind: "untagged", tags: ["prod"] });
  });

  it("counts repeated descriptors once and keeps every entry of an index", async () => {
    const twice = await variant({ layers: [descriptor(LAYER), descriptor(LAYER)] });
    expect((await prepare(initBody(twice, "1.4.2"))).manifest.files).toHaveLength(3);
    const entry = (variant: string) =>
      descriptor(ROOT, { platform: { architecture: "arm", os: "linux", variant } });
    const of = await index([entry("v6"), entry("v7")], SINGLE.blobs);
    const { manifest } = await prepare(initBody(of, "1.4.2"));
    expect(manifest.files).toHaveLength(SINGLE.blobs.length + 1);
    expect(manifest.native.manifests).toHaveLength(2);
  });

  it("merges the annotations of an entry over those of its manifest", async () => {
    const child = await variant({ annotations: { a: "manifest", b: "manifest" } });
    const of = await index([descriptor(child.root, { annotations: { b: "entry" } })], child.blobs);
    const { manifest } = await prepare(initBody(of, "1.4.2"));
    expect(manifest.native.manifests).toMatchObject([
      { annotations: { a: "manifest", b: "entry" } },
    ]);
  });

  it("does not need the subject of a platform manifest among the files", async () => {
    const child = await variant({
      subject: { mediaType: OCI_MANIFEST, digest: DIGEST, size: 7 },
    });
    const of = await index([descriptor(child.root)], child.blobs);
    const { manifest, kind } = await prepare(initBody(of, "1.4.2"));
    expect(kind).toBe("image");
    expect(manifest.native.manifests).toMatchObject([{ subject: DIGEST }]);
  });

  it("accepts an index of 64 manifests and 512 files, the limits", async () => {
    // 1 index + 63 manifests + 1 config + 447 layers.
    const layers = await Promise.all(Array.from({ length: 447 }, (_, i) => layerBlob(i, 16)));
    const children = await Promise.all(
      Array.from({ length: 63 }, (_, i) =>
        manifestBlob(OCI_MANIFEST, {
          schemaVersion: 2,
          config: descriptor(CONFIG),
          layers: (i === 0 ? layers : layers.slice(i, i + 1)).map((l) => descriptor(l)),
        }),
      ),
    );
    const parts = [...children, CONFIG, ...layers];
    const entries = children.map((c) => descriptor(c));
    const of = await index(entries, parts);
    expect((await prepare(initBody(of, "1.4.2"))).manifest.files).toHaveLength(512);

    const extra = await layerBlob(1000);
    expect(await refusal(initBody(image(of.root, [...parts, extra]), "1.4.2"))).toContain(
      "at most 512 files",
    );
    const more = await variant({ annotations: { n: "64" } });
    const over = await index([...entries, descriptor(more.root)], [...children, more.root, CONFIG]);
    expect(await refusal(initBody(over, "1.4.2"))).toContain("at most 64 manifests");
  });
});

describe("refused declarations", () => {
  const cases: [string, PublishInit, string][] = [
    ["an npm dist-tag", { ...initBody(SINGLE, "1.4.2"), tag: "next" }, "only accepted for npm"],
    ["a name in capitals", { ...initBody(SINGLE, "1.4.2"), name: "Acme/api" }, "repository name"],
    ["a name with `__`", { ...initBody(SINGLE, "1.4.2"), name: "acme/a__b" }, "repository name"],
    ["an automatic tag as version", initBody(SINGLE, "latest"), "reserved oci version"],
    ["a version outside the syntax", initBody(SINGLE, "1.4.2+b"), "oci version name"],
    ["a cosign name without suffix", initBody(SINGLE, `sha256-${HEX}`), "reserved oci version"],
    ["another digest as untagged", initBody(SINGLE, `untagged-sha256-${HEX}`), "root manifest"],
    ["tags that are no list", initBody(SINGLE, "1.4.2", "stable"), "array of tags"],
    ["tags that are no strings", initBody(SINGLE, "1.4.2", [1]), "array of tags"],
    ["a reserved tag", initBody(SINGLE, "1.4.2", ["stable", "latest"]), "latest is reserved"],
    ["no root", edited(SINGLE, (b) => delete b.manifest.root), "manifest.root"],
    [
      "a root that is not sent",
      edited(SINGLE, (b) => (b.manifest.root = DIGEST)),
      "one of `manifest.manifests`",
    ],
    [
      "a sha512 root",
      edited(SINGLE, (b) => (b.manifest.root = `sha512:${HEX}${HEX}`)),
      "sha256 digest",
    ],
    ["no manifests", edited(SINGLE, (b) => (b.manifest.manifests = [])), "non-empty array"],
    ["manifests as object", edited(SINGLE, (b) => (b.manifest.manifests = {})), "non-empty array"],
    ["a null manifest", edited(SINGLE, (b) => (b.manifest.manifests = [null])), "an object"],
    ["a manifest twice", edited(SINGLE, (b) => b.manifests.push(...b.manifests)), "occurs twice"],
    [
      "a manifest without digest",
      edited(SINGLE, (b) => Object.assign(b.manifests[0] as object, { digest: HEX })),
      "sha256 digest",
    ],
    [
      "bytes with another digest",
      edited(SINGLE, (b) => Object.assign(b.manifests[0] as object, { body: btoa("{}") })),
      "does not have the digest",
    ],
    [
      "an unknown manifest type",
      edited(SINGLE, (b) =>
        Object.assign(b.manifests[0] as object, {
          mediaType: "application/vnd.docker.distribution.manifest.v1+json",
        }),
      ),
      "mediaType must be one of",
    ],
    [
      "an inherited name as manifest type",
      edited(SINGLE, (b) => Object.assign(b.manifests[0] as object, { mediaType: "toString" })),
      "mediaType must be one of",
    ],
    ...["e30", "e30=\n", "e3-_", "=e30", "e=30"].map((body): [string, PublishInit, string] => [
      `the body ${JSON.stringify(body)}`,
      edited(SINGLE, (b) => Object.assign(b.manifests[0] as object, { body })),
      "base64",
    ]),
    [
      "a missing body",
      edited(SINGLE, (b) => delete (b.manifests[0] as Partial<DeclaredManifest>).body),
      "base64",
    ],
    [
      "a file with a free name",
      edited(SINGLE, (b) => Object.assign(b.files[1] as object, { name: "config.json" })),
      "named after its SHA-256",
    ],
    [
      "a file without role",
      edited(SINGLE, (b) => delete (b.files[1] as Partial<DeclaredFile>).role),
      "must have the role",
    ],
    [
      "a role that does not exist",
      edited(SINGLE, (b) => Object.assign(b.files[1] as object, { role: "archive" })),
      "must have the role",
    ],
    [
      "a role that disagrees with the graph",
      edited(SINGLE, (b) => Object.assign(b.files[1] as object, { role: "layer" })),
      "in the graph it is config",
    ],
    [
      "a manifest declared as layer",
      edited(SINGLE, (b) => Object.assign(b.files[0] as object, { role: "layer" })),
      "in the graph it is manifest",
    ],
    [
      "a blob declared as manifest",
      edited(SINGLE, (b) => Object.assign(b.files[2] as object, { role: "manifest" })),
      "in the graph it is layer",
    ],
    ["an undeclared layer", edited(SINGLE, (b) => b.files.pop()), "not declared"],
    ["an undeclared root", edited(SINGLE, (b) => b.files.shift()), "not declared"],
    [
      "another size than the descriptor's",
      edited(SINGLE, (b) => Object.assign(b.files[2] as object, { size: 1 })),
      "declared with 1 bytes",
    ],
    [
      "another size than the manifest's",
      edited(SINGLE, (b) => Object.assign(b.files[0] as object, { size: 1 })),
      "declared with 1 bytes",
    ],
  ];
  it.each(cases)("%s", async (_, input, message) => {
    expect(await refusal(input)).toContain(message);
  });

  it("a file nothing refers to", async () => {
    const extra = await layerBlob(99);
    const message = await refusal(initBody(image(ROOT, [...SINGLE.blobs, extra]), "1.4.2"));
    expect(message).toContain(`sha256-${extra.hex} cannot be reached`);
  });

  it("a manifest nothing refers to", async () => {
    const other = await helmChart();
    const of = image(ROOT, [...SINGLE.blobs, ...other.blobs]);
    expect(await refusal(initBody(of, "1.4.2"))).toContain(
      `${other.root.digest} cannot be reached`,
    );
  });
});

describe("refused manifests", () => {
  const layer = descriptor(LAYER);
  const cases: [string, Json, string][] = [
    ["schema version 1", { schemaVersion: 1 }, "schemaVersion"],
    ["another media type inside", { mediaType: DOCKER_MANIFEST }, "another `mediaType`"],
    ["no config", { config: undefined }, "config must be a descriptor"],
    ["no layers", { layers: undefined }, "layers must be an array"],
    ["the entries of an index", { manifests: [] }, "must not have `manifests`"],
    ["the layers of schema 1", { fsLayers: [] }, "must not have `fsLayers`"],
    ["a sha512 layer", { layers: [{ ...layer, digest: `sha512:${HEX}${HEX}` }] }, "sha256 digest"],
    ["a layer without media type", { layers: [{ ...layer, mediaType: "" }] }, "mediaType"],
    [
      "a layer whose type is no media type",
      { layers: [{ ...layer, mediaType: "tar" }] },
      "RFC 6838",
    ],
    [
      "a layer type with parameters",
      { layers: [{ ...layer, mediaType: "text/plain; charset=utf-8" }] },
      "RFC 6838",
    ],
    [
      "a layer type with a control character",
      { layers: [{ ...layer, mediaType: "text/plain\n" }] },
      "RFC 6838",
    ],
    [
      "a layer type that is too long",
      { layers: [{ ...layer, mediaType: `text/${"x".repeat(128)}` }] },
      "RFC 6838",
    ],
    [
      "a config whose type is no media type",
      { config: { ...descriptor(CONFIG), mediaType: "/json" } },
      "RFC 6838",
    ],
    ["an artifact type that is no media type", { artifactType: "sbom" }, "RFC 6838"],
    [
      "an artifact type that is too long",
      { artifactType: `application/${"x".repeat(300)}` },
      "RFC 6838",
    ],
    ["a layer without size", { layers: [{ ...layer, size: "7" }] }, "size in bytes"],
    ["a negative size", { layers: [{ ...layer, size: -1 }] }, "size in bytes"],
    ["a null layer", { layers: [null] }, "layers[0] must be a descriptor"],
    ["annotations that are no strings", { annotations: { a: 1 } }, "object of strings"],
    ["an artifact type that is no string", { artifactType: 1 }, "must be a string"],
    ["a malformed subject", { subject: { digest: "x" } }, "subject.digest"],
  ];
  it.each(cases)("%s", async (_, fields, message) => {
    expect(await refusal(initBody(await variant(fields), "1.4.2"))).toContain(message);
  });

  it.each([
    ["no JSON", "{"],
    ["no object", "[]"],
    ["a byte order mark", '\uFEFF{"schemaVersion":2}'],
  ])("%s", async (_, text) => {
    const { root } = await variant({});
    const bytes = new TextEncoder().encode(text);
    const hash = await crypto.subtle.digest("SHA-256", bytes);
    const hex = Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("");
    const broken = { ...root, bytes, hex, digest: `sha256:${hex}` };
    expect(await refusal(initBody(image(broken, []), "1.4.2"))).toContain("is not");
  });

  it("an index with the fields of an image", async () => {
    const of = await index([], [], { layers: [] });
    expect(await refusal(initBody(of, "1.4.2"))).toContain("must not have `layers`");
  });

  it("a malformed platform", async () => {
    const of = await index([descriptor(ROOT, { platform: { os: "linux" } })], SINGLE.blobs);
    expect(await refusal(initBody(of, "1.4.2"))).toContain("platform");
  });

  it.each<[string, Json]>([
    ["a long architecture", { architecture: "x".repeat(256) }],
    ["a long variant", { variant: "x".repeat(256) }],
    ["a variant that is no string", { variant: 7 }],
    ["a long os.version", { "os.version": "x".repeat(256) }],
    ["a long feature", { "os.features": ["win32k", "x".repeat(256)] }],
    ["too many features", { "os.features": Array.from({ length: 65 }, (_, i) => `f${i}`) }],
    ["features that are no list", { "os.features": "win32k" }],
  ])("a platform with %s", async (_, fields) => {
    const platform = { os: "windows", architecture: "amd64", ...fields };
    const of = await index([descriptor(ROOT, { platform })], SINGLE.blobs);
    expect(await refusal(initBody(of, "1.4.2"))).toContain("platform");
  });

  it("an index inside an index, whatever its descriptor says", async () => {
    const inner = await index([descriptor(ROOT)], SINGLE.blobs);
    const honest = await index([descriptor(inner.root)], inner.blobs);
    expect(await refusal(initBody(honest, "1.4.2"))).toContain("at most two levels");
    const entry = descriptor(inner.root, { mediaType: OCI_MANIFEST });
    const disguised = await index([entry], inner.blobs);
    expect(await refusal(initBody(disguised, "1.4.2"))).toContain("at most two levels");
  });

  it("an entry whose manifest is not sent, or has another media type", async () => {
    const of = await index([descriptor(ROOT)], SINGLE.blobs);
    const missing = edited(of, (b) => (b.manifest.manifests = [declaredManifest(of.root)]));
    expect(await refusal(missing)).toContain("not in `manifest.manifests`");
    const other = await index([descriptor(ROOT, { mediaType: DOCKER_MANIFEST })], SINGLE.blobs);
    expect(await refusal(initBody(other, "1.4.2"))).toContain("another media type");
    const size = await index([descriptor(ROOT, { size: 1 })], SINGLE.blobs);
    expect(await refusal(initBody(size, "1.4.2"))).toContain("the graph has 1");
  });

  it("a declared file that only a subject refers to", async () => {
    const other = await emptyJson();
    const child = await variant({ subject: descriptor(other) });
    const of = await index([descriptor(child.root)], [...child.blobs, other]);
    expect(await refusal(initBody(of, "1.4.2"))).toContain("cannot be reached");
  });
});

describe("the size of the stored metadata", () => {
  const platform = (variant: string) => ({ architecture: "arm", os: "linux", variant });
  const entry = (extra: Json) => descriptor(ROOT, { platform: platform("v7"), ...extra });

  it.each([
    ["the same entry", [entry({}), entry({})]],
    ["entries that differ in their annotations", [entry({}), entry({ annotations: { a: "b" } })]],
    ["entries without a platform", [descriptor(ROOT), descriptor(ROOT)]],
    [
      "platforms that differ in the order of their fields and features",
      [
        entry({ platform: { os: "linux", architecture: "arm", "os.features": ["a", "b"] } }),
        entry({ platform: { "os.features": ["b", "a"], architecture: "arm", os: "linux" } }),
      ],
    ],
  ])("refuses an index with %s twice for one digest", async (_, entries) => {
    const of = await index(entries, SINGLE.blobs);
    expect(await refusal(initBody(of, "1.4.2"))).toContain(
      `contains ${ROOT.digest} more than once for the same platform`,
    );
  });

  it("refuses annotations over their limit, wherever they are", async () => {
    const annotations = (bytes: number) => ({ a: "x".repeat(bytes - '{"a":""}'.length) });
    const fits = await variant({ annotations: annotations(MAX_ANNOTATIONS_BYTES) });
    await prepare(initBody(fits, "1.4.2"));
    // Bytes count, not characters.
    const wide = { a: "\u00e9".repeat(MAX_ANNOTATIONS_BYTES / 2) };
    const over = annotations(MAX_ANNOTATIONS_BYTES + 1);
    for (const of of [
      await variant({ annotations: over }),
      await variant({ annotations: wide }),
      await variant({ layers: [descriptor(LAYER, { annotations: over })] }),
      await index([entry({ annotations: over })], SINGLE.blobs),
    ]) {
      expect(await refusal(initBody(of, "1.4.2"))).toContain(
        "annotations is limited to 262144 bytes",
      );
    }
  });

  it("refuses to copy the annotations of one manifest into many entries", async () => {
    // A request of some 100 KiB that would be stored as 60 MiB.
    const child = await variant({ annotations: { a: "x".repeat(60_000) } });
    const entries = Array.from({ length: 1000 }, (_, i) =>
      descriptor(child.root, { platform: platform(`v${i}`) }),
    );
    const of = await index(entries, child.blobs);
    expect(await refusal(initBody(of, "1.4.2"))).toContain("limited to 1048576 bytes");
    const few = await index(entries.slice(0, 16), child.blobs);
    const { manifest } = await prepare(initBody(few, "1.4.2"));
    const stored = new TextEncoder().encode(JSON.stringify(manifest.native)).byteLength;
    expect(stored).toBeLessThanOrEqual(MAX_NATIVE_BYTES);
  });
});

describe("referrers", () => {
  it("have a root manifest with a subject, and no version name or tag", async () => {
    const of = await artifact({ subject: descriptor(ROOT) });
    const list = await index([descriptor(ROOT)], SINGLE.blobs, { subject: descriptor(LAYER) });
    for (const [referrer, subject] of [
      [of, ROOT],
      [list, LAYER],
    ] as const) {
      const prepared = await prepare(initBody(referrer, untaggedName(referrer)));
      expect(prepared).toMatchObject({ kind: "referrer", subject: subject.digest, tags: [] });
      expect(await refusal(initBody(referrer, "1.4.2"))).toContain(untaggedName(referrer));
      const tagged = initBody(referrer, untaggedName(referrer), ["stable"]);
      expect(await refusal(tagged)).toContain("cannot have manual tags");
    }
  });

  it("have the subject that a name of cosign encodes", async () => {
    for (const suffix of ["sig", "att", "sbom"]) {
      const prepared = await prepare(initBody(SINGLE, `sha256-${HEX}.${suffix}`));
      expect(prepared).toMatchObject({ kind: "referrer", subject: DIGEST });
      // The manifest itself has none.
      expect(prepared.manifest.native).not.toHaveProperty("subject");
    }
  });

  it("must not contradict that name, nor contain what it names", async () => {
    const of = await artifact({ subject: descriptor(ROOT) });
    expect(await refusal(initBody(of, `sha256-${HEX}.sig`))).toContain("another `subject`");
    const list = await index([descriptor(ROOT)], SINGLE.blobs);
    for (const { root } of [list, SINGLE]) {
      expect(await refusal(initBody(list, `sha256-${root.hex}.sig`))).toContain("its own subject");
    }
  });

  it("are not made by a platform manifest with a subject, like an attestation", async () => {
    const prepared = await prepare(initBody(await buildx(10, true), "1.4.2"));
    expect(prepared.kind).toBe("image");
    expect(prepared.subject).toBeUndefined();
  });

  it("are described by their type, or that of the config, and their annotations", async () => {
    const described = async (of: OciImage) =>
      referrerDetails((await prepare(initBody(of, untaggedName(of)))).manifest);
    expect(await described(await orasSbom(ROOT))).toEqual({
      artifactType: "application/spdx+json",
      annotations: { "org.opencontainers.image.created": "2026-12-20T10:13:00Z" },
    });
    const plain = await variant({ subject: descriptor(LAYER) });
    expect(await described(plain)).toEqual({
      artifactType: "application/vnd.oci.image.config.v1+json",
    });
    const list = await index([descriptor(ROOT)], SINGLE.blobs, { subject: descriptor(LAYER) });
    expect(await described(list)).toEqual({});
  });
});

describe("checkTagName", () => {
  it.each(["stable", "prod", "2026-12-20", "main-abc123", "1.4-alpine", "_x", "v"])(
    "accepts %s",
    (tag) => {
      expect(() => checkTagName(tag)).not.toThrow();
    },
  );

  it.each([
    "",
    "-x",
    "a/b",
    "a+b",
    "x".repeat(129),
    "1.4.2",
    "v1.4.2-rc.1",
    "1.4.2_5",
    "latest",
    "1",
    "v1.4",
    `untagged-sha256-${HEX}`,
    `sha256-${HEX}`,
    `sha256-${HEX}.sig`,
  ])("refuses %j", (tag) => {
    expect(() => checkTagName(tag)).toThrow(ValidationError);
  });
});
