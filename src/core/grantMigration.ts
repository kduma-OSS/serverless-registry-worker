/**
 * Migration of 0.5.0 grants (ecosystem-native `versions`) to the shared grant syntax (docs/spec.md,
 * "Grants"). Pure: it asks the adapter of each grant for the translation of its constraint and
 * applies the kernel's rules on top. The migration never widens access: a grant is either
 * translated exactly (`equivalent`), translated to a subset (`narrowed`, reported to the admin)
 * or dropped from the active grants (`unsupported`, reported and kept only as an issue).
 */

import { ADAPTERS } from "../adapters/index";
import { isEco, type Adapter } from "../adapters/types";
import type { GrantRole } from "./auth";
import { isValidPackagePattern, type Grant } from "./grants";
import {
  describeGrantVersionsError,
  formatGrantVersions,
  hasDevClause,
  isAllVersions,
  parseGrantVersions,
  type GrantVersionScheme,
} from "./grantVersions";

/** The parts of an adapter the migration needs. */
export type LegacyGrantAdapter = Pick<
  Adapter,
  keyof GrantVersionScheme | "translateLegacyVersions" | "legacyHazard"
>;

/** A 0.5.0 grant that was narrowed or could not be migrated (stored as `migrationIssues`). */
export interface MigrationIssue {
  /**
   * Stable id within its container: `<role>-<index>` with the grant's index in the 0.5.0 list
   * of that role (after the existing legacy-shape upgrade), e.g. `read-3`. Public containers
   * use the role `read`.
   */
  id: string;
  role: GrantRole;
  status: "narrowed" | "unsupported";
  /** The 0.5.0 grant exactly as stored (native `versions`). */
  original: Grant;
  /** The active grant that replaced it (`narrowed`); `null` for `unsupported` (inactive). */
  result: Grant | null;
  /** English, from the translator. */
  reason: string;
}

/** The outcome of translating one grant. */
export interface GrantTranslation {
  status: "equivalent" | "narrowed" | "unsupported";
  /** The grant in the shared syntax; `null` when unsupported. */
  grant: Grant | null;
  /** Why the grant is `narrowed` or `unsupported`; `null` when equivalent. */
  reason: string | null;
}

/** The longest quoted translation in a reason (the text can be 1 KB or more). */
const MAX_QUOTED = 80;

function quote(text: string): string {
  return text.length <= MAX_QUOTED ? text : `${text.slice(0, MAX_QUOTED)}...`;
}

function unsupported(reason: string): GrantTranslation {
  return { status: "unsupported", grant: null, reason };
}

/**
 * Translates one 0.5.0 grant. The literal `*` (or a blank value) always meant every version,
 * prereleases included, and stays `*`. Anything else is a native constraint: the adapter's
 * translation is checked by the new grammar (and replaced by its canonical form), so a text the
 * grammar rejects, or a native match-all that came out as `*`, makes the grant unsupported, and
 * so does a hazard the adapter names (a constraint 0.5.0 compared in a way the translation
 * cannot reproduce).
 * Package, `transitive` and `dependency` are kept as they are.
 */
export function translateLegacyGrant(grant: Grant, adapter: LegacyGrantAdapter): GrantTranslation {
  const constraint = grant.versions.trim();
  if (constraint === "" || constraint === "*") {
    return { status: "equivalent", grant: { ...grant, versions: "*" }, reason: null };
  }
  const hazard = adapter.legacyHazard?.(constraint) ?? null;
  if (hazard !== null) return unsupported(hazard);
  const translated = adapter.translateLegacyVersions(constraint);
  if (translated.status === "unsupported" || translated.versions === null) {
    return unsupported(translated.reason ?? "it cannot be expressed in the grant syntax");
  }
  const parsed = parseGrantVersions(translated.versions, adapter);
  if (!parsed.ok) {
    return unsupported(
      `the translation \`${quote(translated.versions)}\` is not valid: ${describeGrantVersionsError(parsed.error)}`,
    );
  }
  if (isAllVersions(parsed.value)) {
    return unsupported("a native range is never translated to `*`; grant `*` if that is intended");
  }
  // No 0.5.0 constraint meant dev builds: a translation never opens them.
  if (hasDevClause(parsed.value)) {
    return unsupported("a native range is never translated to a dev build clause");
  }
  return {
    status: translated.status,
    grant: { ...grant, versions: formatGrantVersions(parsed.value) },
    reason: translated.status === "narrowed" ? translated.reason : null,
  };
}

/** The grants of a container, per role (a missing role is empty). */
export interface LegacyGrantLists {
  read?: readonly Grant[];
  publish?: readonly Grant[];
  yank?: readonly Grant[];
  delete?: readonly Grant[];
}

/** The migrated grants of a container and what the admin has to look at. */
export interface MigratedGrants {
  /** Active grants only (equivalent and narrowed translations). */
  grants: { read: Grant[]; publish: Grant[]; yank: Grant[]; delete: Grant[] };
  issues: MigrationIssue[];
}

/** Whether a stored value has the fields the translation reads. */
function isGrantShaped(value: unknown): value is Grant {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const { eco, package: pkg, versions } = value as Record<string, unknown>;
  // Keep the original grammar here: a pattern introduced later must not open a legacy grant.
  return (
    isEco(eco) &&
    typeof pkg === "string" &&
    isValidPackagePattern(pkg) &&
    typeof versions === "string"
  );
}

const ROLES: readonly GrantRole[] = ["read", "publish", "yank", "delete"];

/**
 * Translates every grant of the four role lists with the adapter of its ecosystem (enabled or
 * not). Equivalent grants become active; narrowed ones become active and are reported;
 * unsupported ones are only reported. Issue ids are `<role>-<index>` with the index in the
 * given list. Deterministic: roles in the order read, publish, yank, delete, grants in order.
 */
export function migrateLegacyGrants(lists: LegacyGrantLists): MigratedGrants {
  const grants: MigratedGrants["grants"] = { read: [], publish: [], yank: [], delete: [] };
  const issues: MigrationIssue[] = [];
  for (const role of ROLES) {
    (lists[role] ?? []).forEach((original, index) => {
      // A stored entry that is no grant at all (not an object, unknown ecosystem, `versions`
      // missing) matched nothing in 0.5.0 either: it is left out, the indexes stay put.
      if (!isGrantShaped(original)) return;
      const result = translateLegacyGrant(original, ADAPTERS[original.eco]);
      if (result.grant !== null) grants[role].push(result.grant);
      if (result.status === "equivalent") return;
      issues.push({
        id: `${role}-${index}`,
        role,
        status: result.status,
        original,
        result: result.grant,
        reason: result.reason ?? "",
      });
    });
  }
  return { grants, issues };
}
