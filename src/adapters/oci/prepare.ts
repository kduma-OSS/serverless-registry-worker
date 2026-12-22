/**
 * What `init` makes of the declaration of an OCI publish (docs/api.md 6.4): the validated
 * version with its kind and manual tags. Pure.
 */

import type { Manifest, PreparedPublish, PublishInit, VersionKind } from "../types";
import { type Graph, type GraphManifest, invalid, readGraph } from "./graph";
import { isRepositoryName } from "./name";
import { isReservedName, isSemverLike, isTagSyntax, isVersionName } from "./version";

/**
 * Whether referrers – a root manifest with a `subject`, and the artifacts of older cosign
 * versions – can be published. Everything about them that can be told from the declaration is
 * derived already; the rules on the owners of the subject are not implemented.
 */
const REFERRERS_SUPPORTED = false as boolean;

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

/** The kind of a version, and the digest a referrer refers to. */
function classify(version: string, root: GraphManifest): { kind: VersionKind; subject?: string } {
  const untagged = UNTAGGED_RE.exec(version)?.[1];
  if (untagged !== undefined && `sha256:${untagged}` !== root.digest) {
    invalid("An untagged version must be named after the digest of its root manifest.");
  }
  const cosign = COSIGN_VERSION_RE.exec(version)?.[1];
  const subject = cosign === undefined ? root.subject : `sha256:${cosign}`;
  if (subject !== undefined) return { kind: "referrer", subject };
  return { kind: untagged === undefined ? "image" : "untagged" };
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
 */
function nativeOf({ root, children }: Graph): Record<string, unknown> {
  return {
    ...describe(root),
    manifests: children.map(({ manifest, entry }) => ({
      ...describe(manifest),
      ...(entry.platform === undefined ? {} : { platform: entry.platform }),
      ...(entry.annotations === undefined
        ? {}
        : { annotations: { ...manifest.annotations, ...entry.annotations } }),
    })),
  };
}

/**
 * The platforms named by the index of a stored version, e.g. `linux/arm64/v8`, in its order.
 * Entries of attestations (`unknown/unknown`) are left out; an image without an index does not
 * tell its platform.
 */
export function platforms(m: Manifest): string[] {
  const children = Array.isArray(m.native.manifests) ? (m.native.manifests as unknown[]) : [];
  const names = children.flatMap((child) => {
    const { platform } = child as { platform?: Record<string, unknown> };
    if (platform === undefined || platform.os === "unknown") return [];
    const parts = [platform.os, platform.architecture, platform.variant];
    return [parts.filter((part) => typeof part === "string" && part !== "").join("/")];
  });
  return [...new Set(names)];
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
  const { kind, subject } = classify(version, root);
  if (kind === "referrer" && !REFERRERS_SUPPORTED) {
    invalid(
      "Referrers (a root manifest with a `subject`, or a cosign signature, attestation or SBOM) " +
        "are not supported by this registry yet.",
    );
  }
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
