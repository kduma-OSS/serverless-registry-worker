/**
 * How grants sit in KV (docs/spec.md, "Grants"): every container written by 0.6.0 (`cred:*`,
 * `public-access`, `public-repositories`) carries `"grantSyntax": 2` and, when something needs
 * the admin's attention, `migrationIssues`. A container without the marker is a 0.5.0 value whose
 * `versions` are in the ecosystem's native syntax: the read funnels translate it in memory with
 * `migrateLegacyGrants`, and the next normal write of the container stores that translation (no
 * migration rewrites stored values). Nothing here ever
 * hands legacy text to the shared parser.
 */

import { ADAPTERS } from "../adapters/index";
import { isEco } from "../adapters/types";
import type { GrantRole } from "./auth";
import { ValidationError } from "./errors";
import { foldCase, isTransitive, normalizeGrant, type Grant } from "./grants";
import { formatGrantVersions, parseGrantVersions } from "./grantVersions";
import {
  migrateLegacyGrants,
  type LegacyGrantLists,
  type MigratedGrants,
  type MigrationIssue,
} from "./grantMigration";

/** The value of `grantSyntax` in a container whose grants are in the shared syntax. */
export const GRANT_SYNTAX = 2;

const ROLES: readonly unknown[] = ["read", "publish", "yank", "delete", "deprecate"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether a stored container is marked as holding grants in the shared syntax. */
export function hasGrantSyntax(value: unknown): boolean {
  return isRecord(value) && value.grantSyntax === GRANT_SYNTAX;
}

function isGrantLike(value: unknown): value is Grant {
  return (
    isRecord(value) &&
    isEco(value.eco) &&
    typeof value.package === "string" &&
    typeof value.versions === "string"
  );
}

/** The migration issues of a marked container; unreadable entries are left out. */
export function readMigrationIssues(value: unknown): MigrationIssue[] {
  if (!Array.isArray(value)) return [];
  const issues: MigrationIssue[] = [];
  for (const entry of value) {
    if (
      isRecord(entry) &&
      typeof entry.id === "string" &&
      ROLES.includes(entry.role) &&
      (entry.status === "narrowed" || entry.status === "unsupported") &&
      typeof entry.reason === "string" &&
      isGrantLike(entry.original) &&
      (entry.result === null || isGrantLike(entry.result))
    ) {
      issues.push(entry as unknown as MigrationIssue);
    }
  }
  return issues;
}

/** `{ migrationIssues }` when there are any, else nothing: how a container stores them. */
export function storedIssues(issues: readonly MigrationIssue[]): {
  migrationIssues?: MigrationIssue[];
} {
  return issues.length === 0 ? {} : { migrationIssues: [...issues] };
}

/**
 * Translates the role lists of a 0.5.0 container; the active grants and the `result` of every
 * issue read with `transitive` explicit like every stored grant (`original` stays as stored).
 */
export function migrateStoredLists(lists: LegacyGrantLists): MigratedGrants {
  const migrated = migrateLegacyGrants(lists);
  const normalize = (list: Grant[]) => list.map(normalizeGrant);
  return {
    grants: {
      read: normalize(migrated.grants.read),
      publish: normalize(migrated.grants.publish),
      yank: normalize(migrated.grants.yank),
      delete: normalize(migrated.grants.delete),
      deprecate: normalize(migrated.grants.deprecate),
    },
    issues: migrated.issues.map((issue) =>
      issue.result === null ? issue : { ...issue, result: normalizeGrant(issue.result) },
    ),
  };
}

/** The canonical text of `versions` for an ecosystem; the trimmed text when it does not parse. */
function canonicalVersions(grant: Grant): string {
  const parsed = parseGrantVersions(grant.versions, ADAPTERS[grant.eco]);
  return parsed.ok ? formatGrantVersions(parsed.value) : grant.versions.trim();
}

/**
 * Whether two grants are the same rule: ecosystem, package (with the ecosystem's case folding),
 * canonical `versions`, `transitive` (absent = `true`) and `dependency`.
 */
export function sameGrant(a: Grant, b: Grant): boolean {
  return (
    a.eco === b.eco &&
    foldCase(a.eco, a.package) === foldCase(b.eco, b.package) &&
    canonicalVersions(a) === canonicalVersions(b) &&
    isTransitive(a) === isTransitive(b) &&
    (a.dependency === true) === (b.dependency === true)
  );
}

/**
 * The migration issues that survive a write (docs/api.md 5.4), the one place this is decided for
 * credentials, public access and public repositories. `active` holds the role lists after the
 * write, for the roles the holder has; `resolved` the ids the request named (unknown ids are
 * ignored). A role missing from `active` is not held: its grants are cleared by the write, so
 * all its issues, `narrowed` and `unsupported`, are dropped with them. For a held role an issue
 * the request did not name stays, except a `narrowed` one whose `result` grant is no longer in
 * the role's list (the admin changed or removed it); an `unsupported` issue leaves only through
 * `resolved`.
 */
export function reconcileMigrationIssues(
  issues: readonly MigrationIssue[],
  active: Readonly<Partial<Record<GrantRole, readonly Grant[]>>>,
  resolved: readonly string[] = [],
): MigrationIssue[] {
  return issues.filter((issue) => {
    const list = active[issue.role];
    if (list === undefined || resolved.includes(issue.id)) return false;
    if (issue.status === "unsupported" || issue.result === null) return true;
    const result = issue.result;
    return list.some((grant) => sameGrant(grant, result));
  });
}

/** `resolveMigrationIssues` of a request body: absent is `[]`; anything but strings is `400`. */
export function parseResolveMigrationIssues(body: Record<string, unknown>): string[] {
  const value = body.resolveMigrationIssues;
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((id) => typeof id === "string")) {
    throw new ValidationError(
      "invalid_request",
      "`resolveMigrationIssues` must be an array of strings.",
    );
  }
  return value as string[];
}
