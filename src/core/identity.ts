import type { Adapter, Manifest } from "../adapters/types";

/**
 * Whether a stored manifest is the version of the package requested by `storedName` (and of
 * `version`, when given). R2 keys encode a name lossily (`/` becomes `__`), so a name taken
 * from a path can reach another package's manifests; the manifest's own name settles it.
 */
export function ownsManifest(
  adapter: Adapter,
  storedName: string,
  m: Manifest,
  version?: string,
): boolean {
  return (
    (adapter.storedName?.(m.name) ?? m.name) === storedName &&
    (version === undefined || m.version === version)
  );
}
