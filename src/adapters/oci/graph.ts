/**
 * The manifest graph of an OCI publish (docs/api.md 6.4): decoding the manifests a client sent,
 * and the walk from the root that checks them against the declared files. Pure; every violation
 * is a `400 invalid_request` that names the rule or the limit.
 */

import { ValidationError } from "../../core/errors";
import type { ManifestFile } from "../types";

export const MAX_FILES = 512;
export const MAX_MANIFESTS = 64;
/** Referrers of one subject, cosign artifacts included. */
export const MAX_REFERRERS = 16;
/**
 * Annotations of one manifest or descriptor, as JSON. The largest ones in use, the certificates
 * and transparency log entries that cosign adds, take some 10 KiB.
 */
export const MAX_ANNOTATIONS_BYTES = 256 * 1024;

/** The accepted manifest formats; `index` is a list of the other kind. */
const MANIFEST_TYPES: Readonly<Record<string, "image" | "index">> = {
  "application/vnd.oci.image.manifest.v1+json": "image",
  "application/vnd.oci.image.index.v1+json": "index",
  "application/vnd.docker.distribution.manifest.v2+json": "image",
  "application/vnd.docker.distribution.manifest.list.v2+json": "index",
};

/**
 * RFC 6838, 4.2, as the OCI image specification demands it of every media type: no parameters,
 * and at most 127 characters on either side of the slash, 255 in all.
 */
const MEDIA_TYPE_RE =
  /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}$/;
/** Characters of a platform's fields, and features it may name. */
const MAX_PLATFORM_TEXT = 255;
const MAX_FEATURES = 64;

const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;

export type FileRole = "manifest" | "config" | "layer";
type Fields = Record<string, unknown>;

/** A reference to content, as manifests contain them. */
export interface Descriptor {
  digest: string;
  mediaType: string;
  size: number;
  annotations?: Record<string, string>;
  platform?: Fields;
}

/** A decoded manifest of the graph. */
export interface GraphManifest {
  digest: string;
  mediaType: string;
  size: number;
  /** What it refers to, by role; an index has `manifests` only, any other manifest none. */
  manifests: Descriptor[];
  configs: Descriptor[];
  layers: Descriptor[];
  isIndex: boolean;
  /** Its `artifactType`, or the media type of its config. */
  artifactType?: string;
  annotations?: Record<string, string>;
  /** The digest it refers to; not a part of the graph. */
  subject?: string;
}

export interface Graph {
  root: GraphManifest;
  /** The manifests of a root index, one for each of its entries and in their order. */
  children: { manifest: GraphManifest; entry: Descriptor }[];
  /** The declared files as they are stored: name, size, digest and role. */
  files: ManifestFile[];
  /** By file name. */
  mediaTypes: Record<string, string>;
}

export function invalid(message: string): never {
  throw new ValidationError("invalid_request", message);
}

export function isDigest(value: unknown): value is string {
  return typeof value === "string" && DIGEST_RE.test(value);
}

/** The length of a value as it is stored: JSON in UTF-8. */
export function storedBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

function isRecord(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ---------------------------------------------------------------------------------------------
// Decoding
// ---------------------------------------------------------------------------------------------

/** Standard base64 with padding; `null` for anything else. */
function decodeBase64(text: string): Uint8Array | null {
  if (text.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(text)) return null;
  let binary: string;
  try {
    binary = atob(text);
  } catch {
    return null;
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function digestOf(bytes: Uint8Array): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return `sha256:${Array.from(hash, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

function parseJson(bytes: Uint8Array, where: string): Fields {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch {
    return invalid(`${where} is not JSON.`);
  }
  return isRecord(value) ? value : invalid(`${where} is not a JSON object.`);
}

function parseAnnotations(value: unknown, where: string): Record<string, string> | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value) || !Object.values(value).every((v) => typeof v === "string")) {
    return invalid(`${where}.annotations must be an object of strings.`);
  }
  if (storedBytes(value) > MAX_ANNOTATIONS_BYTES) {
    invalid(`${where}.annotations is limited to ${MAX_ANNOTATIONS_BYTES} bytes.`);
  }
  return value as Record<string, string>;
}

function parseMediaType(value: unknown, where: string): string {
  return typeof value === "string" && MEDIA_TYPE_RE.test(value)
    ? value
    : invalid(`${where} must be a media type (RFC 6838) of at most 255 characters.`);
}

/** The fields the image specification defines; others are not kept. */
function parsePlatform(value: unknown, where: string): Fields | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value) || typeof value.os !== "string" || typeof value.architecture !== "string") {
    return invalid(`${where}.platform must have an \`os\` and an \`architecture\`.`);
  }
  const platform: Fields = {};
  const isText = (v: unknown) => typeof v === "string" && v.length <= MAX_PLATFORM_TEXT;
  for (const field of ["architecture", "os", "os.version", "variant"]) {
    const text = value[field];
    if (text === undefined || text === null) continue;
    if (!isText(text)) {
      invalid(`${where}.platform.${field} must be at most ${MAX_PLATFORM_TEXT} characters.`);
    }
    platform[field] = text;
  }
  for (const field of ["os.features", "features"]) {
    const list = value[field];
    if (list === undefined || list === null) continue;
    if (!Array.isArray(list) || list.length > MAX_FEATURES || !list.every(isText)) {
      invalid(
        `${where}.platform.${field} must be at most ${MAX_FEATURES} strings of at most ` +
          `${MAX_PLATFORM_TEXT} characters.`,
      );
    }
    platform[field] = list;
  }
  return platform;
}

function parseDescriptor(value: unknown, where: string): Descriptor {
  if (!isRecord(value)) return invalid(`${where} must be a descriptor.`);
  const { digest, size } = value;
  if (!isDigest(digest)) return invalid(`${where}.digest must be a sha256 digest.`);
  const mediaType = parseMediaType(value.mediaType, `${where}.mediaType`);
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) {
    return invalid(`${where}.size must be a size in bytes.`);
  }
  const annotations = parseAnnotations(value.annotations, where);
  const platform = parsePlatform(value.platform, where);
  return {
    digest,
    mediaType,
    size,
    ...(annotations === undefined ? {} : { annotations }),
    ...(platform === undefined ? {} : { platform }),
  };
}

function parseDescriptors(value: unknown, where: string): Descriptor[] {
  if (!Array.isArray(value)) return invalid(`${where} must be an array.`);
  return value.map((item, i) => parseDescriptor(item, `${where}[${i}]`));
}

/** One entry of `manifest.manifests`: its digest is verified, then its body is read. */
async function parseManifest(value: unknown, where: string): Promise<GraphManifest> {
  if (!isRecord(value)) return invalid(`${where} must be an object.`);
  const { digest, mediaType, body } = value;
  if (!isDigest(digest)) return invalid(`${where}.digest must be a sha256 digest.`);
  const format =
    typeof mediaType === "string" && Object.hasOwn(MANIFEST_TYPES, mediaType)
      ? MANIFEST_TYPES[mediaType]
      : undefined;
  if (typeof mediaType !== "string" || format === undefined) {
    return invalid(`${where}.mediaType must be one of ${Object.keys(MANIFEST_TYPES).join(", ")}.`);
  }
  const bytes = typeof body === "string" ? decodeBase64(body) : null;
  if (bytes === null) return invalid(`${where}.body must be padded standard base64.`);
  if ((await digestOf(bytes)) !== digest) {
    return invalid(`${where}.body does not have the digest ${digest}.`);
  }

  const name = `Manifest ${digest}`;
  const json = parseJson(bytes, name);
  if (json.schemaVersion !== 2) invalid(`${name} must have \`schemaVersion\` 2.`);
  // Optional in OCI manifests. Readers that go by the header and readers that go by the body
  // have to agree on what the manifest is, hence also the check for fields of the other format.
  if (json.mediaType !== undefined && json.mediaType !== mediaType) {
    invalid(`${name} has another \`mediaType\` than its entry in \`manifests\`.`);
  }
  const isIndex = format === "index";
  const foreign = (isIndex ? ["config", "layers", "fsLayers"] : ["manifests", "fsLayers"]).find(
    (field) => json[field] !== undefined,
  );
  if (foreign !== undefined) invalid(`${name} is ${mediaType} and must not have \`${foreign}\`.`);
  const { artifactType } = json;
  if (artifactType !== undefined && typeof artifactType !== "string") {
    invalid(`${name}: \`artifactType\` must be a string.`);
  }
  const config = isIndex ? null : parseDescriptor(json.config, `${name}: config`);
  const annotations = parseAnnotations(json.annotations, name);
  const subject =
    json.subject === undefined || json.subject === null
      ? undefined
      : parseDescriptor(json.subject, `${name}: subject`).digest;
  // Some tools write an empty one for none.
  const type =
    artifactType === undefined || artifactType === ""
      ? undefined
      : parseMediaType(artifactType, `${name}: artifactType`);
  const effectiveType = type ?? config?.mediaType;
  return {
    digest,
    mediaType,
    size: bytes.byteLength,
    manifests: isIndex ? parseDescriptors(json.manifests, `${name}: manifests`) : [],
    configs: config === null ? [] : [config],
    layers: isIndex ? [] : parseDescriptors(json.layers, `${name}: layers`),
    isIndex,
    ...(effectiveType === undefined ? {} : { artifactType: effectiveType }),
    ...(annotations === undefined ? {} : { annotations }),
    ...(subject === undefined ? {} : { subject }),
  };
}

async function parseManifests(value: unknown): Promise<Map<string, GraphManifest>> {
  if (!Array.isArray(value) || value.length === 0) {
    return invalid("`manifest.manifests` must be a non-empty array.");
  }
  if (value.length > MAX_MANIFESTS) {
    invalid(`An oci version has at most ${MAX_MANIFESTS} manifests; this one has ${value.length}.`);
  }
  const manifests = new Map<string, GraphManifest>();
  for (const [i, item] of value.entries()) {
    const manifest = await parseManifest(item, `manifest.manifests[${i}]`);
    if (manifests.has(manifest.digest)) {
      invalid(`Manifest ${manifest.digest} occurs twice in \`manifest.manifests\`.`);
    }
    manifests.set(manifest.digest, manifest);
  }
  return manifests;
}

// ---------------------------------------------------------------------------------------------
// Declared files
// ---------------------------------------------------------------------------------------------

function isRole(value: unknown): value is FileRole {
  return value === "manifest" || value === "config" || value === "layer";
}

/** The declared files by digest, without fields that are not stored. */
function parseFiles(files: readonly ManifestFile[]): Map<string, ManifestFile> {
  if (files.length > MAX_FILES) {
    invalid(`An oci version has at most ${MAX_FILES} files; this one has ${files.length}.`);
  }
  const byDigest = new Map<string, ManifestFile>();
  for (const { name, size, sha256, role } of files) {
    if (name !== `sha256-${sha256}`) {
      invalid(`File ${name} must be named after its SHA-256, sha256-${sha256}.`);
    }
    if (!isRole(role)) invalid(`File ${name} must have the role manifest, config or layer.`);
    byDigest.set(`sha256:${sha256}`, { name, size, sha256, role });
  }
  return byDigest;
}

// ---------------------------------------------------------------------------------------------
// The walk
// ---------------------------------------------------------------------------------------------

/** What tells two platforms apart; fields and features have no order. */
function platformKey(platform: Fields | undefined): string {
  const fields = Object.entries(platform ?? {})
    .map(([key, value]) => [key, Array.isArray(value) ? [...(value as unknown[])].sort() : value])
    .sort(([a], [b]) => (String(a) < String(b) ? -1 : 1));
  return JSON.stringify(fields);
}

/**
 * One manifest may serve several platforms (arm/v6 and arm/v7), with an entry for each. A second
 * entry for the same platform means nothing to a client, and no tool writes one.
 */
function checkRepeatedEntries(entries: readonly Descriptor[]): void {
  const seen = new Set<string>();
  for (const { digest, platform } of entries) {
    const key = `${digest} ${platformKey(platform)}`;
    if (seen.has(key)) {
      invalid(`The index contains ${digest} more than once for the same platform.`);
    }
    seen.add(key);
  }
}

/**
 * Decodes and checks the graph of a publish: `root` and `manifests` are the fields of the `init`
 * body's `manifest`, `declared` its files.
 */
export async function readGraph(
  root: unknown,
  manifests: unknown,
  declared: readonly ManifestFile[],
): Promise<Graph> {
  // The limit comes first, so that a request over it costs no hashing.
  const files = parseFiles(declared);
  if (!isDigest(root)) return invalid("`manifest.root` must be a sha256 digest.");
  const byDigest = await parseManifests(manifests);
  const rootManifest = byDigest.get(root);
  if (rootManifest === undefined) {
    return invalid("`manifest.root` must be the digest of one of `manifest.manifests`.");
  }

  /** What the graph uses a digest as. A blob can be both, e.g. the empty JSON of an artifact. */
  const uses = new Map<string, Map<FileRole, string>>();
  const use = (role: FileRole, { digest, mediaType, size }: Descriptor) => {
    const file = files.get(digest);
    if (file === undefined) {
      return invalid(`The graph contains ${digest} (${role}), which is not declared in \`files\`.`);
    }
    if (file.size !== size) {
      invalid(`File ${file.name} is declared with ${file.size} bytes; the graph has ${size}.`);
    }
    const roles = uses.get(digest) ?? new Map<FileRole, string>();
    if (!roles.has(role)) roles.set(role, mediaType);
    uses.set(digest, roles);
  };
  const visit = (manifest: GraphManifest) => {
    use("manifest", manifest);
    for (const config of manifest.configs) use("config", config);
    for (const layer of manifest.layers) use("layer", layer);
  };

  visit(rootManifest);
  checkRepeatedEntries(rootManifest.manifests);
  const children = rootManifest.manifests.map((entry) => {
    const { digest } = entry;
    if (
      Object.hasOwn(MANIFEST_TYPES, entry.mediaType) &&
      MANIFEST_TYPES[entry.mediaType] === "index"
    ) {
      invalid(`The index contains the index ${digest}; a graph has at most two levels.`);
    }
    const manifest = byDigest.get(digest);
    if (manifest === undefined) {
      return invalid(`The index contains ${digest}, which is not in \`manifest.manifests\`.`);
    }
    if (manifest.isIndex) {
      invalid(`The index contains the index ${digest}; a graph has at most two levels.`);
    }
    if (manifest.mediaType !== entry.mediaType) {
      invalid(`Manifest ${digest} has another media type than its descriptor in the index.`);
    }
    use("manifest", entry);
    visit(manifest);
    return { manifest, entry };
  });

  for (const digest of byDigest.keys()) {
    if (uses.get(digest)?.has("manifest") !== true) {
      invalid(`Manifest ${digest} cannot be reached from the root.`);
    }
  }
  const mediaTypes: Record<string, string> = {};
  for (const [digest, { name, role }] of files) {
    const roles = uses.get(digest);
    if (roles === undefined) return invalid(`File ${name} cannot be reached from the root.`);
    // A manifest is always one of `manifest.manifests`, whatever else refers to it.
    const possible: FileRole[] = roles.has("manifest") ? ["manifest"] : [...roles.keys()];
    const mediaType = isRole(role) && possible.includes(role) ? roles.get(role) : undefined;
    if (mediaType === undefined) {
      return invalid(
        `File ${name} has the role ${role}; in the graph it is ${possible.join(" or ")}.`,
      );
    }
    mediaTypes[name] = mediaType;
  }
  return { root: rootManifest, children, files: [...files.values()], mediaTypes };
}

/** The file entry of a root manifest, in the form {@link readGraph} requires of a publish. */
export function rootFile(root: { readonly digest: string; readonly size: number }): ManifestFile {
  const sha256 = root.digest.slice("sha256:".length);
  return { name: `sha256-${sha256}`, size: root.size, sha256, role: "manifest" };
}
