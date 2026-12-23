/**
 * What the panel shows and does about 0.5.0 grants the migration changed (docs/api.md 5.4): the
 * summary of an active grant, the narrowed issue its grant belongs to, the shorthand of an
 * original rule, and the three actions on an issue. The actions are only planned here; each
 * container (credential, public access, public repository) applies the plan through the same
 * write as `PATCH`/`PUT` with `resolveMigrationIssues`, so the rules for which issues survive a
 * write stay in `reconcileMigrationIssues`.
 */

import { ADAPTERS } from "../adapters/index";
import { ValidationError } from "./errors";
import { isTransitive, type Grant } from "./grants";
import { sameGrant } from "./grantStorage";
import type { MigrationIssue } from "./grantMigration";
import { describeGrantVersions, parseGrantVersions } from "./grantVersions";

/** One sentence per clause of the grant's `versions`; `[]` when it does not parse. */
export function grantSummary(grant: Grant): string[] {
  const adapter = ADAPTERS[grant.eco];
  const parsed = parseGrantVersions(grant.versions, adapter);
  return parsed.ok ? describeGrantVersions(parsed.value, adapter) : [];
}

/** The narrowed issues whose result is `grant`: the grant the migration wrote for them. */
export function narrowedIssuesOf(
  grant: Grant,
  issues: readonly MigrationIssue[],
  role: MigrationIssue["role"],
): MigrationIssue[] {
  return issues.filter(
    (issue) =>
      issue.status === "narrowed" &&
      issue.role === role &&
      issue.result !== null &&
      sameGrant(issue.result, grant),
  );
}

/**
 * A grant as one line of the shorthand (`eco:package:versions[:true|:false][:dependency]`), the
 * way the panel's text view writes it. `opens` is the `transitive` of a line that does not say:
 * `true` for credentials, `false` for the public grants. The `versions` of an original rule are
 * in the ecosystem's native syntax.
 */
export function grantShorthand(grant: Grant, opens = true): string {
  const flag = isTransitive(grant) === opens ? "" : isTransitive(grant) ? ":true" : ":false";
  return `${grant.eco}:${grant.package}:${grant.versions.trim() === "" ? "*" : grant.versions}${flag}${
    grant.dependency === true ? ":dependency" : ""
  }`;
}

/** What the admin may do with an issue. */
export type IssueAction = "review" | "remove" | "replace";

/** The actions as the panel's forms name them. */
export function isIssueAction(value: unknown): value is IssueAction {
  return value === "review" || value === "remove" || value === "replace";
}

/** What an action on an issue changes. */
export interface IssuePlan {
  issue: MigrationIssue;
  /** The grant to add to the issue's role list (`replace` only). */
  replacement: Grant | null;
}

/**
 * Checks an action against the issue it names. `review` acknowledges a `narrowed` grant;
 * `remove` discards an inactive (`unsupported`) one; `replace` does that and adds the original
 * grant (ecosystem, package, `transitive`, `dependency`) with the new `versions`, which must be
 * given: a blank value is refused here, never read as `*`. Throws `400`/`404` otherwise; the
 * caller validates the replacement together with the rest of the list before it writes.
 */
export function planIssueAction(
  issues: readonly MigrationIssue[],
  id: string,
  action: IssueAction,
  versions = "",
): IssuePlan {
  const issue = issues.find((i) => i.id === id);
  if (issue === undefined) {
    throw new ValidationError("not_found", "That grant issue does not exist (any more).");
  }
  if (action === "review") {
    if (issue.status !== "narrowed") {
      throw new ValidationError("invalid_request", "Only a narrowed grant can be marked reviewed.");
    }
    return { issue, replacement: null };
  }
  if (issue.status !== "unsupported") {
    throw new ValidationError("invalid_request", "That grant is active; mark it reviewed instead.");
  }
  if (action === "remove") return { issue, replacement: null };
  const text = versions.trim();
  if (text === "") {
    throw new ValidationError(
      "invalid_request",
      "Give the versions to replace the inactive grant with (`*` for every version).",
    );
  }
  const { eco, package: pkg, dependency } = issue.original;
  return {
    issue,
    replacement: {
      eco,
      package: pkg,
      versions: text,
      transitive: isTransitive(issue.original),
      ...(dependency === true ? { dependency: true } : {}),
    },
  };
}
