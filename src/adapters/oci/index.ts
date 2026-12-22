/**
 * OCI adapter (see "OCI module" in docs/spec.md): the names, versions and grant rules of the
 * ecosystem. Publishing and the `/v2/` read protocol are not implemented yet; those operations
 * come from the placeholder adapter, so `publish/init` answers `404 not_found` and no native
 * path is handled. The ecosystem is off unless `ECOSYSTEMS` names it.
 */

import { placeholderAdapter } from "../placeholder";
import type { Adapter } from "../types";
import { compileSubtreePattern } from "./name";
import {
  comparePrecedence,
  compareVersionNames,
  isUnstable,
  isVersionName,
  prereleaseInfo,
} from "./version";

export const ociAdapter: Adapter = {
  ...placeholderAdapter("oci"),
  repository: { limits: { files: 512, manifests: 64 } },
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
