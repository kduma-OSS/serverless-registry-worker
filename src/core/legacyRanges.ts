/**
 * Translation of 0.5.0 grant constraints in the semver dialects (npm, composer, cargo) into the
 * shared grant syntax (docs/spec.md, "Grants"), plus the helpers every ecosystem's translator
 * shares. A 0.5.0 grant used the ecosystem's native range syntax; the translation never widens
 * what the grant allowed, so a result is `equivalent` only when it admits exactly the same
 * versions, `narrowed` when it admits fewer, and `unsupported` when no safe translation exists.
 *
 * The old text is never read with the new grammar: it is parsed by the dialect's own parser
 * ({@link parseRange}) and the resulting comparators are translated.
 */

import type { Adapter, LegacyVersionsTranslation } from "../adapters/types";
import { compareSemVer, parseRange, type Comparator, type Dialect, type SemVer } from "./semver";

/** What the semver translator needs from an adapter. */
export type LegacyRangeScheme = Pick<Adapter, "eco" | "validateVersion">;

/** Status of a translation. */
export type LegacyStatus = LegacyVersionsTranslation["status"];

/** The translation of one alternative of an old constraint. */
export interface LegacyAlternative {
  status: LegacyStatus;
  /** New-syntax clauses; empty when the alternative can match no version. */
  clauses: string[];
  /** Why the alternative is `narrowed` or `unsupported`. */
  reason: string | null;
}

/** An alternative that is translated exactly. */
export function equivalentAlternative(...clauses: string[]): LegacyAlternative {
  return { status: "equivalent", clauses, reason: null };
}

/** An alternative that is translated to a subset. */
export function narrowedAlternative(reason: string, ...clauses: string[]): LegacyAlternative {
  return { status: "narrowed", clauses, reason };
}

/** An alternative with no safe translation. */
export function unsupportedAlternative(reason: string): LegacyAlternative {
  return { status: "unsupported", clauses: [], reason };
}

/** An alternative that can match no version (it is dropped). */
export function emptyAlternative(): LegacyAlternative {
  return equivalentAlternative();
}

/** `Number.MAX_SAFE_INTEGER` (2^53 - 1) as digits: the largest number 0.5.0 compared exactly. */
const MAX_SAFE_DIGITS = "9007199254740991";

/** Whether digits are a number above 2^53 - 1 (decided on the digits, never with `Number`). */
export function isUnsafeNumber(digits: string): boolean {
  const d = digits.replace(/^0+(?=\d)/, "");
  return (
    d.length > MAX_SAFE_DIGITS.length ||
    (d.length === MAX_SAFE_DIGITS.length && d > MAX_SAFE_DIGITS)
  );
}

/** Whether a prerelease identifier is a number above 2^53 - 1. */
export function isUnsafeNumericId(id: string): boolean {
  return /^\d+$/.test(id) && isUnsafeNumber(id);
}

/** A whole constraint with no safe translation. */
export function unsupportedTranslation(reason: string): LegacyVersionsTranslation {
  return { status: "unsupported", versions: null, reason };
}

const SEVERITY: Readonly<Record<LegacyStatus, number>> = {
  equivalent: 0,
  narrowed: 1,
  unsupported: 2,
};

/**
 * Joins the translated alternatives of one constraint with ` || `: identical clauses are kept
 * once (first wins), alternatives that match nothing are dropped, and the status is the worst of
 * the alternatives (one `unsupported` alternative makes the whole constraint unsupported).
 */
export function combineAlternatives(
  alternatives: readonly LegacyAlternative[],
): LegacyVersionsTranslation {
  const failed = alternatives.find((a) => a.status === "unsupported");
  if (failed !== undefined) {
    return unsupportedTranslation(failed.reason ?? "it cannot be expressed in the grant syntax");
  }
  const clauses = [...new Set(alternatives.flatMap((a) => a.clauses))];
  if (clauses.length === 0) return unsupportedTranslation("it matches no version");
  const worst = alternatives.reduce<LegacyStatus>(
    (acc, a) => (SEVERITY[a.status] > SEVERITY[acc] ? a.status : acc),
    "equivalent",
  );
  const reasons = [
    ...new Set(
      alternatives.flatMap((a) => (a.status === "narrowed" && a.reason ? [a.reason] : [])),
    ),
  ];
  return {
    status: worst,
    versions: clauses.join(" || "),
    reason: worst === "narrowed" ? reasons.join("; ") : null,
  };
}

/** Why a constraint that 0.5.0 rejected has no active translation. */
export const UNPARSABLE_REASON = "it did not parse in 0.5.0 and matched no version";

/** The translation of a constraint that does not parse in the old syntax. */
export function unparsableTranslation(): LegacyVersionsTranslation {
  return unsupportedTranslation(UNPARSABLE_REASON);
}

/** `M.m.p` with a prerelease as written in a comparator (`1.2.3-rc.2`). */
function versionText(v: SemVer): string {
  const base = `${v.major}.${v.minor}.${v.patch}`;
  return v.prerelease.length === 0 ? base : `${base}-${v.prerelease.map(String).join(".")}`;
}

const ZERO: SemVer = { major: 0, minor: 0, patch: 0, prerelease: [], build: [] };
/** The lowest version there is; `< 0.0.0-0` is the parser's "matches nothing" comparator. */
const LOWEST: SemVer = { ...ZERO, prerelease: [0] };

function holds(c: Comparator, v: SemVer): boolean {
  const cmp = compareSemVer(v, c.version);
  switch (c.op) {
    case "<":
      return cmp < 0;
    case "<=":
      return cmp <= 0;
    case ">":
      return cmp > 0;
    case ">=":
      return cmp >= 0;
    case "=":
      return cmp === 0;
    case "!=":
      return cmp !== 0;
  }
}

interface EdgeBound {
  version: SemVer;
  inclusive: boolean;
}

/** The tightest lower bound (`>` beats `>=` on the same version). */
function tighterLower(a: EdgeBound | undefined, b: EdgeBound): EdgeBound {
  if (a === undefined) return b;
  const cmp = compareSemVer(b.version, a.version);
  return cmp > 0 || (cmp === 0 && !b.inclusive) ? b : a;
}

/** The tightest upper bound (`<` beats `<=` on the same version). */
function tighterUpper(a: EdgeBound | undefined, b: EdgeBound): EdgeBound {
  if (a === undefined) return b;
  const cmp = compareSemVer(b.version, a.version);
  return cmp < 0 || (cmp === 0 && !b.inclusive) ? b : a;
}

function isEmptyInterval(lower: EdgeBound | undefined, upper: EdgeBound | undefined): boolean {
  if (upper !== undefined && !upper.inclusive && compareSemVer(upper.version, LOWEST) === 0) {
    return true;
  }
  if (lower === undefined || upper === undefined) return false;
  const cmp = compareSemVer(lower.version, upper.version);
  return cmp > 0 || (cmp === 0 && !(lower.inclusive && upper.inclusive));
}

/** `M.*` / `M.m.*` when the stable bounds are exactly such a line, else `null`. */
function shorthand(lower: EdgeBound | undefined, upper: EdgeBound | undefined): string | null {
  if (lower === undefined || upper === undefined) return null;
  if (!lower.inclusive || upper.inclusive) return null;
  const l = lower.version;
  const u = upper.version;
  if (l.prerelease.length > 0 || u.prerelease.length > 0 || l.patch !== 0 || u.patch !== 0) {
    return null;
  }
  if (l.minor === 0 && u.minor === 0 && u.major === l.major + 1) return `${l.major}.*`;
  if (u.major === l.major && u.minor === l.minor + 1) return `${l.major}.${l.minor}.*`;
  return null;
}

/** The text of the first version that is not valid for the ecosystem, if any. */
function firstInvalid(versions: readonly SemVer[], scheme: LegacyRangeScheme): string | null {
  return versions.map(versionText).find((t) => !scheme.validateVersion(t)) ?? null;
}

function invalidVersion(text: string, scheme: LegacyRangeScheme): LegacyAlternative {
  return unsupportedAlternative(`\`${text}\` is not a valid ${scheme.eco} version`);
}

/** The clause of an interval; the bounds are written as full `M.m.p[-pre]` versions. */
function intervalAlternative(
  lower: EdgeBound | undefined,
  upper: EdgeBound | undefined,
  scheme: LegacyRangeScheme,
  allowShorthand: boolean,
): LegacyAlternative {
  const invalid = firstInvalid(
    [lower, upper].flatMap((b) => (b === undefined ? [] : [b.version])),
    scheme,
  );
  if (invalid !== null) return invalidVersion(invalid, scheme);
  const line = allowShorthand ? shorthand(lower, upper) : null;
  if (line !== null) return equivalentAlternative(line);
  const parts = [
    lower === undefined ? null : `${lower.inclusive ? ">=" : ">"}${versionText(lower.version)}`,
    upper === undefined ? null : `${upper.inclusive ? "<=" : "<"}${versionText(upper.version)}`,
  ];
  return equivalentAlternative(parts.filter((p) => p !== null).join(" "));
}

/**
 * The clause of an exact version. Composer treats `rc2` and `rc.2` as equal but they are
 * different stored versions, so a Composer prerelease is written as the interval of one point.
 */
function exactAlternative(
  version: SemVer,
  dialect: Dialect,
  scheme: LegacyRangeScheme,
): LegacyAlternative {
  if (dialect === "composer" && version.prerelease.length > 0) {
    const point: EdgeBound = { version, inclusive: true };
    return intervalAlternative(point, point, scheme, false);
  }
  const text = versionText(version);
  return scheme.validateVersion(text)
    ? equivalentAlternative(`=${text}`)
    : invalidVersion(text, scheme);
}

const WRITTEN_LOWER_RE = /(?:^|[\s,])>=?/;
const WRITTEN_UPPER_RE = /(?:^|[\s,])<=?/;

/**
 * Whether the old text of an alternative spells out both ends with comparators (`>=1.0 <2.0`):
 * the interval then keeps that form instead of the `M.*` shorthand that `^1.0` or `1.*` get.
 */
function isSpelledOut(text: string | undefined): boolean {
  const t = text?.trim().replace(/(<=|>=|<|>)\s+/g, "$1") ?? "";
  return WRITTEN_LOWER_RE.test(t) && WRITTEN_UPPER_RE.test(t);
}

/** Translates one AND-set of comparators (one `||` alternative of the old constraint). */
function translateSet(
  set: readonly Comparator[],
  dialect: Dialect,
  scheme: LegacyRangeScheme,
  spelledOut: boolean,
): LegacyAlternative {
  if (set.some((c) => c.op === "!=")) {
    return unsupportedAlternative(
      "it uses `!=`, which the grant syntax cannot express (list the allowed ranges instead)",
    );
  }
  if (set.length === 0) return equivalentAlternative(">=0.0.0");

  const first = set.find((c) => c.op === "=");
  if (first !== undefined) {
    const same = set
      .filter((c) => c.op === "=")
      .every((c) => compareSemVer(c.version, first.version) === 0);
    if (!same || !set.every((c) => holds(c, first.version))) return emptyAlternative();
    return exactAlternative(first.version, dialect, scheme);
  }

  let lower: EdgeBound | undefined;
  let upper: EdgeBound | undefined;
  for (const c of set) {
    if (c.op === ">" || c.op === ">=") {
      lower = tighterLower(lower, { version: c.version, inclusive: c.op === ">=" });
    } else {
      upper = tighterUpper(upper, { version: c.version, inclusive: c.op === "<=" });
    }
  }
  if (isEmptyInterval(lower, upper)) return emptyAlternative();
  return intervalAlternative(lower, upper, scheme, !spelledOut);
}

/**
 * Translates a 0.5.0 constraint of a semver dialect (`npm` for npm, generic and swift;
 * `composer`; `cargo`). Every `||` alternative is parsed by the dialect, reduced to one
 * interval (or one exact version) and translated; `!=` and versions the ecosystem cannot hold
 * make the whole constraint unsupported; alternatives that match nothing are dropped. The
 * translation is always `equivalent`: the old prerelease rule (a prerelease is admitted only if
 * a comparator of the set names its `major.minor.patch` with a prerelease) is exactly the grant
 * syntax's `explicitBounds` policy, and a bound dropped by the intersection can never admit a
 * version inside the kept bounds.
 */
export function translateSemverRange(
  constraint: string,
  dialect: Dialect,
  scheme: LegacyRangeScheme,
): LegacyVersionsTranslation {
  const range = parseRange(constraint, dialect);
  if (range === null) return unparsableTranslation();
  const texts = constraint.trim().split(dialect === "composer" ? /\|\|?/ : "||");
  return combineAlternatives(
    range.map((set, i) =>
      translateSet(set, dialect, scheme, texts.length === range.length && isSpelledOut(texts[i])),
    ),
  );
}
