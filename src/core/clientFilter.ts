/**
 * What older `sreg` releases get to see (docs/api.md section 3). A client reads `eco` as a closed
 * list and fails on a value that was added after its release. So a client older than the first
 * release that knows an ecosystem gets every list without the entries of that ecosystem, and
 * `426 client_too_old` where leaving entries out is not possible: on the endpoints of the
 * ecosystem, and on a write of a list that it was shown incomplete, which would delete the rest.
 */

import type { Eco } from "../adapters/types";
import { OCI_CLIENT_VERSION } from "../version";
import type { Credential } from "./auth";
import { ValidationError } from "./errors";
import type { MigrationIssue } from "./grantMigration";
import type { Grant } from "./grants";
import { compareVersions } from "./semver";

/** The first `sreg` release that knows an ecosystem, for those that not every release knows. */
const FIRST_RELEASES: Readonly<Partial<Record<Eco, string>>> = { oci: OCI_CLIENT_VERSION };

/** The ecosystems a client does not know. */
export type HiddenEcos = ReadonlySet<Eco>;

/** What a client of this version (valid semver) does not know; nothing when it names none. */
export function hiddenEcos(clientVersion: string | null): HiddenEcos {
  if (clientVersion === null) return new Set();
  const known = Object.entries(FIRST_RELEASES) as [Eco, string][];
  return new Set(
    known.filter(([, first]) => compareVersions(clientVersion, first) < 0).map(([eco]) => eco),
  );
}

function tooOld(eco: Eco, what: string): never {
  throw new ValidationError(
    "client_too_old",
    `${what} requires sreg ${FIRST_RELEASES[eco]} or newer.`,
  );
}

/** Refuses an operation on an ecosystem the client does not know; any other value passes. */
export function requireKnownEco(hidden: HiddenEcos, eco: unknown): void {
  for (const unknown of hidden) if (eco === unknown) tooOld(unknown, `The ecosystem ${unknown}`);
}

/** Refuses to replace a stored list of grants of which the client was not shown every entry. */
export function requireCompleteGrants(hidden: HiddenEcos, stored: readonly Grant[]): void {
  const left = stored.find(({ eco }) => hidden.has(eco));
  if (left !== undefined) tooOld(left.eco, `Changing grants that include ${left.eco}`);
}

/** The entries of the ecosystems the client knows. */
export function visible<T extends { eco: Eco }>(hidden: HiddenEcos, entries: readonly T[]): T[] {
  return entries.filter(({ eco }) => !hidden.has(eco));
}

/** A view of a list of grants – public access or a public repository – for the client. */
export function visibleGrants<T extends { grants: Grant[]; migrationIssues: MigrationIssue[] }>(
  hidden: HiddenEcos,
  view: T,
): T {
  return {
    ...view,
    grants: visible(hidden, view.grants),
    migrationIssues: view.migrationIssues.filter(({ original }) => !hidden.has(original.eco)),
  };
}

/** The view of a credential for the client. */
export function visibleCredential(hidden: HiddenEcos, credential: Credential): Credential {
  return {
    ...visibleGrants(hidden, credential),
    read_grants: visible(hidden, credential.read_grants),
    publish_grants: visible(hidden, credential.publish_grants),
    yank_grants: visible(hidden, credential.yank_grants),
    delete_grants: visible(hidden, credential.delete_grants),
  };
}
