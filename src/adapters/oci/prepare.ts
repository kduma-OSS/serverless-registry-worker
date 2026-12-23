/**
 * What `init` makes of the declaration of an OCI publish (docs/api.md 6.4): the validated
 * version with its kind and manual tags. Pure.
 */

import type {
  Manifest,
  PreparedPublish,
  PublishInit,
  VersionDetails,
  VersionKind,
  VersionPart,
} from "../types";
import { type Graph, type GraphManifest, invalid, readGraph, storedBytes } from "./graph";
import { isRepositoryName } from "./name";
import { isReservedName, isSemverLike, isTagSyntax, isVersionName } from "./version";

/** The stored metadata of a version ({@link nativeOf}), as JSON. */
export const MAX_NATIVE_BYTES = 1024 * 1024;

const UNTAGGED_RE = /^untagged-sha256-([0-9a-f]{64})$/;
const COSIGN_VERSION_RE = /^sha256-([0-9a-f]{64})\.(?:sig|att|sbom)$/;

/** Refuses a name that cannot be a manual tag (docs/api.md 6.31). */
export function checkTagName(tag: string): void {
  if (!isTagSyntax(tag)) invalid(`Invalid tag ${JSON.stringify(tag)}.`);
  if (isSemverLike(tag) || isReservedName(tag)) {
    invalid(`The name ${tag} is reserved and cannot be a manual tag.`);
  }
}

function parseTags(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return invalid("`manifest.tags` must be an array of tags.");
  const tags = new Set<string>();
  for (const tag of value as unknown[]) {
    if (typeof tag !== "string") return invalid("`manifest.tags` must be an array of tags.");
    checkTagName(tag);
    tags.add(tag);
  }
  return [...tags];
}

/**
 * The kind of a version, and the digest a referrer refers to. Only the root counts: a platform
 * manifest with a `subject`, such as an attestation of Buildx, belongs to its index.
 */
function classify(
  version: string,
  { root, children }: Graph,
): { kind: VersionKind; subject?: string } {
  const untagged = UNTAGGED_RE.exec(version)?.[1];
  if (untagged !== undefined && `sha256:${untagged}` !== root.digest) {
    invalid("An untagged version must be named after the digest of its root manifest.");
  }
  const cosign = COSIGN_VERSION_RE.exec(version)?.[1];
  if (cosign !== undefined) {
    const subject = `sha256:${cosign}`;
    if (root.subject !== undefined && root.subject !== subject) {
      invalid(`The root manifest has another \`subject\` than its name ${version} says.`);
    }
    if ([root, ...children.map(({ manifest }) => manifest)].some((m) => m.digest === subject)) {
      invalid(`The artifact ${version} contains its own subject.`);
    }
    return { kind: "referrer", subject };
  }
  if (root.subject !== undefined) {
    if (untagged === undefined) {
      invalid(
        "A referrer (a root manifest with a `subject`) has no version name of its own; publish " +
          `it as untagged-${root.digest.replace(":", "-")}.`,
      );
    }
    return { kind: "referrer", subject: root.subject };
  }
  return { kind: untagged === undefined ? "image" : "untagged" };
}

/** Whether a referrer has a name that clients know: that of an artifact of older cosign versions. */
export function isReferrerName(version: string): boolean {
  return COSIGN_VERSION_RE.test(version);
}

/** `artifactType` and `annotations` of the root manifest of a stored version. */
export function referrerDetails({ native }: Manifest): Record<string, unknown> {
  const { artifactType, annotations } = native;
  return {
    ...(artifactType === undefined ? {} : { artifactType }),
    ...(annotations === undefined ? {} : { annotations }),
  };
}

function describe({ digest, mediaType, artifactType, annotations, subject }: GraphManifest) {
  return {
    digest,
    mediaType,
    ...(artifactType === undefined ? {} : { artifactType }),
    ...(annotations === undefined ? {} : { annotations }),
    ...(subject === undefined ? {} : { subject }),
  };
}

/**
 * The stored metadata: digest, media type, `artifactType`, `annotations` and `subject` of the
 * root manifest, and in `manifests` the same with the `platform` for every entry of an index.
 * An entry's own annotations are merged over those of the manifest it names.
 *
 * Every entry repeats what its manifest says, so a small request can describe a lot of metadata.
 * It is measured entry by entry, and the first one over the limit ends it.
 */
function nativeOf({ root, children }: Graph): Record<string, unknown> {
  const manifests: Record<string, unknown>[] = [];
  const native = { ...describe(root), manifests };
  let size = storedBytes(native);
  const check = () => {
    if (size > MAX_NATIVE_BYTES) {
      invalid(
        "The metadata of an oci version (the annotations, types and platforms of its manifests) " +
          `is limited to ${MAX_NATIVE_BYTES} bytes.`,
      );
    }
  };
  check();
  for (const { manifest, entry } of children) {
    const child = {
      ...describe(manifest),
      ...(entry.platform === undefined ? {} : { platform: entry.platform }),
      ...(entry.annotations === undefined
        ? {}
        : { annotations: { ...manifest.annotations, ...entry.annotations } }),
    };
    // With the comma in front of it.
    size += storedBytes(child) + 1;
    check();
    manifests.push(child);
  }
  return native;
}

/** The config of a Helm chart; its media type is what tells a chart from an image. */
const HELM_CONFIG = "application/vnd.cncf.helm.config.v1+json";
/** The configs of images, which the metadata names where a manifest has no `artifactType`. */
const IMAGE_CONFIGS: ReadonlySet<unknown> = new Set([
  "application/vnd.oci.image.config.v1+json",
  "application/vnd.docker.container.image.v1+json",
]);

function strings(value: unknown): Record<string, string> {
  if (typeof value !== "object" || value === null) return {};
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
}

/** `os/architecture[/variant]`; `null` for the `unknown/unknown` of what is no image. */
function platformName(value: unknown): string | null {
  const { os, architecture, variant } = strings(value);
  if (os === undefined || os === "unknown") return null;
  return [os, architecture, variant].filter((part) => part !== undefined && part !== "").join("/");
}

function partOf(child: Record<string, unknown>): VersionPart {
  const digest = String(child.digest);
  const annotations = strings(child.annotations);
  if (annotations["vnd.docker.reference.type"] === "attestation-manifest") {
    const of = annotations["vnd.docker.reference.digest"];
    return { digest, attestation: of === undefined ? {} : { of } };
  }
  const platform = platformName(child.platform);
  return { digest, ...(platform === null ? {} : { platform }) };
}

/**
 * What a stored version consists of, from the metadata of {@link nativeOf}. An image without an
 * index does not tell its platform, which is only in its config.
 */
export function versionDetails({ native }: Manifest): VersionDetails {
  const { artifactType, annotations, manifests } = native;
  const type = typeof artifactType === "string" ? artifactType : undefined;
  const isImage = type === undefined || IMAGE_CONFIGS.has(type);
  return {
    content: isImage ? "image" : type === HELM_CONFIG ? "chart" : "artifact",
    ...(isImage ? {} : { artifactType: type }),
    annotations: strings(annotations),
    manifests: Array.isArray(manifests) ? (manifests as Record<string, unknown>[]).map(partOf) : [],
  };
}

/** Validates the declaration of a publish; `400 invalid_request` for every violation. */
export async function preparePublish(input: PublishInit): Promise<PreparedPublish> {
  const { name, version, manifest } = input;
  if (input.tag !== undefined) {
    invalid("`tag` is only accepted for npm; use `manifest.tags` for the tags of an image.");
  }
  if (!isRepositoryName(name)) invalid("Invalid oci repository name.");
  if (!isVersionName(version)) invalid("Invalid or reserved oci version name.");
  const tags = parseTags(manifest.tags);
  const graph = await readGraph(manifest.root, manifest.manifests, input.files);
  const { root, files, mediaTypes } = graph;
  const { kind, subject } = classify(version, graph);
  if (kind === "referrer" && tags.length > 0) invalid("A referrer cannot have manual tags.");
  return {
    manifest: {
      eco: "oci",
      name,
      version,
      files,
      published: "",
      publishedBy: "",
      yanked: false,
      native: nativeOf(graph),
    },
    kind,
    tags,
    ...(subject === undefined ? {} : { subject }),
    root: { digest: root.digest, mediaType: root.mediaType, size: root.size },
    mediaTypes,
  };
}
