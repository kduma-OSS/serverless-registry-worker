/**
 * OCI images shaped like the ones real tools produce. The manifests are complete and their
 * digests and sizes are right; the bytes of layers are made up, always the same ones for a seed.
 */

export const OCI_MANIFEST = "application/vnd.oci.image.manifest.v1+json";
export const OCI_INDEX = "application/vnd.oci.image.index.v1+json";
export const DOCKER_MANIFEST = "application/vnd.docker.distribution.manifest.v2+json";
export const DOCKER_LIST = "application/vnd.docker.distribution.manifest.list.v2+json";
const OCI_CONFIG = "application/vnd.oci.image.config.v1+json";
const OCI_LAYER = "application/vnd.oci.image.layer.v1.tar+gzip";

export type Json = Record<string, unknown>;

export interface OciBlob {
  bytes: Uint8Array;
  /** Without `sha256:`. */
  hex: string;
  digest: string;
  mediaType: string;
  role: "manifest" | "config" | "layer";
}

/** A version to publish: its blobs, the root manifest first, each digest once. */
export interface OciImage {
  root: OciBlob;
  blobs: OciBlob[];
}

export async function ociBlob(
  role: OciBlob["role"],
  mediaType: string,
  bytes: Uint8Array,
): Promise<OciBlob> {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const hex = Array.from(hash, (b) => b.toString(16).padStart(2, "0")).join("");
  return { bytes, hex, digest: `sha256:${hex}`, mediaType, role };
}

function json(role: OciBlob["role"], mediaType: string, value: unknown): Promise<OciBlob> {
  return ociBlob(role, mediaType, new TextEncoder().encode(JSON.stringify(value, null, 2)));
}

/** A manifest from its JSON value, whatever that is. */
export function manifestBlob(mediaType: string, value: unknown): Promise<OciBlob> {
  return json("manifest", mediaType, value);
}

/** Bytes that look like nothing in particular (xorshift). */
export function layerBlob(seed: number, size = 256, mediaType = OCI_LAYER): Promise<OciBlob> {
  let state = seed * 2654435761 + 1;
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i++) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    bytes[i] = state & 255;
  }
  return ociBlob("layer", mediaType, bytes);
}

export function descriptor({ mediaType, digest, bytes }: OciBlob, extra: Json = {}): Json {
  return { mediaType, digest, size: bytes.byteLength, ...extra };
}

/** The image of a root manifest and everything else it consists of. */
export function image(root: OciBlob, others: readonly OciBlob[]): OciImage {
  const blobs = new Map([root, ...others].map((b) => [b.digest, b]));
  return { root, blobs: [...blobs.values()] };
}

function configBlob(architecture: string, layers: readonly OciBlob[], type: string) {
  return json("config", type, {
    architecture,
    os: "linux",
    config: { Entrypoint: ["/app"], Env: ["PATH=/usr/local/bin:/usr/bin"] },
    rootfs: { type: "layers", diff_ids: layers.map((l) => l.digest) },
    history: layers.map((_, i) => ({ created: "2026-10-28T10:12:00Z", created_by: `RUN ${i}` })),
  });
}

async function platformImage(
  architecture: string,
  layers: readonly OciBlob[],
  docker = false,
): Promise<OciImage> {
  const type = docker ? "application/vnd.docker.container.image.v1+json" : OCI_CONFIG;
  const mediaType = docker ? DOCKER_MANIFEST : OCI_MANIFEST;
  const config = await configBlob(architecture, layers, type);
  const root = await manifestBlob(mediaType, {
    schemaVersion: 2,
    mediaType,
    config: descriptor(config),
    layers: layers.map((l) => descriptor(l)),
  });
  return image(root, [config, ...layers]);
}

/** A single-platform image; every `seed` stands for a layer. */
export async function singleArch(seeds: readonly number[] = [1, 2]): Promise<OciImage> {
  return platformImage("amd64", await Promise.all(seeds.map((seed) => layerBlob(seed))));
}

/** What `docker buildx build --platform linux/amd64,linux/arm64/v8` with provenance pushes. */
export async function buildx(seed = 10): Promise<OciImage> {
  const shared = await layerBlob(seed);
  const platforms = [
    { architecture: "amd64", os: "linux" },
    { architecture: "arm64", os: "linux", variant: "v8" },
  ];
  const entries: Json[] = [];
  const attestations: Json[] = [];
  const parts: OciBlob[] = [];
  for (const [i, platform] of platforms.entries()) {
    const layers = [shared, await layerBlob(seed + 1 + i)];
    const child = await platformImage(platform.architecture, layers);
    entries.push(descriptor(child.root, { platform }));

    const statement = await json("layer", "application/vnd.in-toto+json", {
      _type: "https://in-toto.io/Statement/v0.1",
      predicateType: "https://slsa.dev/provenance/v0.2",
      subject: [{ name: "pkg:docker/acme/api", digest: { sha256: child.root.hex } }],
    });
    const config = await configBlob("unknown", [statement], OCI_CONFIG);
    const attestation = await manifestBlob(OCI_MANIFEST, {
      schemaVersion: 2,
      mediaType: OCI_MANIFEST,
      config: descriptor(config),
      layers: [
        descriptor(statement, {
          annotations: { "in-toto.io/predicate-type": "https://slsa.dev/provenance/v0.2" },
        }),
      ],
    });
    attestations.push(
      descriptor(attestation, {
        annotations: {
          "vnd.docker.reference.digest": child.root.digest,
          "vnd.docker.reference.type": "attestation-manifest",
        },
        platform: { architecture: "unknown", os: "unknown" },
      }),
    );
    parts.push(...child.blobs, attestation, config, statement);
  }
  const root = await manifestBlob(OCI_INDEX, {
    schemaVersion: 2,
    mediaType: OCI_INDEX,
    manifests: [...entries, ...attestations],
  });
  return image(root, parts);
}

/** A Docker manifest list, as `docker manifest push` makes it. */
export async function dockerList(seed = 20): Promise<OciImage> {
  const layerType = "application/vnd.docker.image.rootfs.diff.tar.gzip";
  const amd64 = await platformImage("amd64", [await layerBlob(seed, 256, layerType)], true);
  const arm = await platformImage("arm", [await layerBlob(seed + 1, 256, layerType)], true);
  const root = await manifestBlob(DOCKER_LIST, {
    schemaVersion: 2,
    mediaType: DOCKER_LIST,
    manifests: [
      descriptor(amd64.root, { platform: { architecture: "amd64", os: "linux" } }),
      descriptor(arm.root, { platform: { architecture: "arm", os: "linux", variant: "v7" } }),
    ],
  });
  return image(root, [...amd64.blobs, ...arm.blobs]);
}

/** What `helm push` makes of a chart: no `mediaType`, and a config type of its own. */
export async function helmChart(): Promise<OciImage> {
  const config = await json("config", "application/vnd.cncf.helm.config.v1+json", {
    name: "api",
    version: "0.1.0",
    apiVersion: "v2",
  });
  const chart = await layerBlob(30, 512, "application/vnd.cncf.helm.chart.content.v1.tar+gzip");
  const root = await manifestBlob(OCI_MANIFEST, {
    schemaVersion: 2,
    config: descriptor(config),
    layers: [descriptor(chart)],
    annotations: { "org.opencontainers.image.title": "api" },
  });
  return image(root, [config, chart]);
}

/** The empty JSON object that stands for a config, or a layer, that an artifact lacks. */
export function emptyJson(): Promise<OciBlob> {
  const bytes = new TextEncoder().encode("{}");
  return ociBlob("config", "application/vnd.oci.empty.v1+json", bytes);
}

/** What `oras push --artifact-type` makes without any file: one blob is both config and layer. */
export async function artifact(extra: Json = {}): Promise<OciImage> {
  const empty = await emptyJson();
  const root = await manifestBlob(OCI_MANIFEST, {
    schemaVersion: 2,
    mediaType: OCI_MANIFEST,
    artifactType: "application/vnd.acme.policy.v1",
    config: descriptor(empty, { data: "e30=" }),
    layers: [descriptor(empty, { data: "e30=" })],
    annotations: { "org.opencontainers.image.created": "2026-10-28T10:12:00Z" },
    ...extra,
  });
  return image(root, [empty]);
}

export interface DeclaredFile {
  name: string;
  size: number;
  sha256: string;
  role: string;
}

export interface DeclaredManifest {
  digest: string;
  mediaType: string;
  body: string;
}

export function declaredFile({ hex, bytes, role }: OciBlob): DeclaredFile {
  return { name: `sha256-${hex}`, size: bytes.byteLength, sha256: hex, role };
}

export function declaredManifest({ digest, mediaType, bytes }: OciBlob): DeclaredManifest {
  return { digest, mediaType, body: btoa(String.fromCharCode(...bytes)) };
}

/** The body of `publish/init` for an image. */
export function initBody({ root, blobs }: OciImage, version: string, tags?: unknown) {
  return {
    eco: "oci" as const,
    name: "acme/api",
    version,
    files: blobs.map(declaredFile),
    manifest: {
      root: root.digest as unknown,
      manifests: blobs.filter((b) => b.role === "manifest").map(declaredManifest) as unknown,
      ...(tags === undefined ? {} : { tags }),
    },
  };
}
