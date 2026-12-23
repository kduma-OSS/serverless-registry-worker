/** What a credential may publish: its `publish` grants and a login token's scopes. */

import type { Adapter, Manifest } from "../adapters/types";
import type { Identity } from "./auth";
import { ValidationError } from "./errors";
import { compileGrants, foldCase, isAllowed } from "./grants";

type Version = Pick<Manifest, "eco" | "name" | "version">;

/** Why the version may not be published; `null` when it may. */
function refusal(identity: Identity, adapter: Adapter, m: Version): string | null {
  if (!isAllowed(identity.grants.publish, adapter.eco, m.name, m.version, adapter)) {
    return `This credential may not publish ${m.name} ${m.version}.`;
  }
  // A login token approved for particular versions allows nothing else (docs/api.md 2.6).
  const allowed =
    identity.scopes === undefined ||
    identity.scopes.some(
      (s) =>
        s.eco === m.eco &&
        foldCase(m.eco, s.package) === foldCase(m.eco, m.name) &&
        s.version === m.version,
    );
  return allowed ? null : `This login token was not approved for ${m.name} ${m.version}.`;
}

/** Throws `403 forbidden` unless the credential may publish the version. */
export function requireGrant(identity: Identity, adapter: Adapter, m: Version): void {
  const message = refusal(identity, adapter, m);
  if (message !== null) throw new ValidationError("forbidden", message);
}

/**
 * Whether the credential may publish any version of the package at all. Who may not is refused
 * before the package is looked at, so that the answer tells nothing about it.
 */
export function mayPublishTo(identity: Identity, adapter: Adapter, name: string): boolean {
  const { eco } = adapter;
  if (identity.scopes === undefined) {
    return compileGrants(identity.grants.publish, adapter).packageGranted(name);
  }
  return identity.scopes.some(
    (s) =>
      s.eco === eco &&
      foldCase(eco, s.package) === foldCase(eco, name) &&
      refusal(identity, adapter, { eco, name, version: s.version }) === null,
  );
}

/**
 * The versions of one package that the credential may publish, as a predicate that remembers its
 * answers: `init` asks it for the same few versions once per file.
 */
export function publishScope(
  identity: Identity,
  adapter: Adapter,
  name: string,
): (version: string) => boolean {
  const known = new Map<string, boolean>();
  return (version) => {
    let allowed = known.get(version);
    if (allowed === undefined) {
      allowed = refusal(identity, adapter, { eco: adapter.eco, name, version }) === null;
      known.set(version, allowed);
    }
    return allowed;
  };
}
