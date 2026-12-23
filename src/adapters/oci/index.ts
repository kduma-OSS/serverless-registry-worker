/**
 * OCI adapter (see "OCI module" in docs/spec.md): the names, versions and grant rules of the
 * ecosystem, the validation of a publish and the `/v2/` read protocol. What the kernel does not
 * use for repositories comes from the placeholder adapter. The ecosystem is off unless
 * `ECOSYSTEMS` names it.
 */

import { placeholderAdapter } from "../placeholder";
import type { Adapter } from "../types";
import { finalizeResponse } from "./errors";
import { MAX_FILES, MAX_MANIFESTS, MAX_REFERRERS, rootFile } from "./graph";
import { compileSubtreePattern } from "./name";
import {
  checkTagName,
  isReferrerName,
  preparePublish,
  referrerDetails,
  versionDetails,
} from "./prepare";
import { buildListing, NATIVE_PREFIX, renderReferrers, renderTags, route } from "./routes";
import { clientConfig, versionSnippets } from "./snippets";
import { automaticTags, resolveAutomatic } from "./tags";
import {
  comparePrecedence,
  compareVersionNames,
  isUnstable,
  isVersionName,
  prereleaseInfo,
} from "./version";

export const ociAdapter: Adapter = {
  ...placeholderAdapter("oci"),
  repository: {
    limits: { files: MAX_FILES, manifests: MAX_MANIFESTS, referrers: MAX_REFERRERS },
    prepare: preparePublish,
    checkTagName,
    resolveAutomatic,
    automaticTags,
    rootFile,
    details: versionDetails,
    contentHeaders: (digest) => ({ "docker-content-digest": digest }),
    renderTags,
    isReferrerName,
    referrerDetails,
    renderReferrers,
  },
  nativePrefix: NATIVE_PREFIX,
  challenge: "basic",
  route,
  buildListing,
  finalizeResponse,
  fileUrl: (m, file, publicUrl) =>
    `${publicUrl}/v2/${m.name}/${file.role === "manifest" ? "manifests" : "blobs"}/sha256:${file.sha256}`,
  versionUrl: (m, publicUrl) => `${publicUrl}/v2/${m.name}/manifests/${String(m.native.digest)}`,
  clientConfig,
  versionSnippets,
  compileGrantPattern: compileSubtreePattern,
  validateVersion: isVersionName,
  compareVersions: compareVersionNames,
  isPrerelease: isUnstable,
  prereleaseInfo,
  compareGrantVersions: comparePrecedence,
  // Repositories declare no dependencies, so there is no constraint syntax to evaluate.
  satisfies: () => false,
  validateRange: () => false,
  translateLegacyVersions: () => ({
    status: "unsupported",
    versions: null,
    reason: "Worker 0.5.0 had no oci ecosystem, so this grant opened nothing",
  }),
};
