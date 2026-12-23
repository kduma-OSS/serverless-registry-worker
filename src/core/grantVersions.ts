/**
 * The grant `versions` expression: one syntax for all ecosystems (docs/spec.md, "Grants"). This
 * module is the only implementation of the grammar: it parses and formats an expression and
 * decides whether a version matches. It knows no ecosystem format; everything version-specific
 * (validity, prerelease targets, precedence) comes from the {@link GrantVersionScheme} of the
 * adapter the grant belongs to.
 *
 * Grammar (`||` separates alternatives; whitespace around it is optional):
 *
 * - `*` (alone): every version, prereleases included, except dev builds;
 * - `=V`: exactly the stored version `V`;
 * - `N.*`, `N.M.*`: a major or minor line, stable versions only; `@pre` adds the prereleases
 *   leading to a version of the line;
 * - `>=A <B` (one lower and/or one upper comparator, any order), optionally `@pre`;
 * - a comparator interval with a prerelease bound admits stable versions inside the bounds and
 *   the prereleases of the bounds' own target versions that are inside the bounds;
 * - `R-*`, `R-channel.*`: the prereleases of release `R` (of one channel);
 * - `dev:<pattern>`: the dev builds (`./devbuild.ts`) whose dev channel matches the pattern
 *   (`dev:main`, `dev:pr-*`, `dev:*`).
 *
 * A dev build is matched by `dev:` clauses only: not by `*`, `@pre`, a prerelease pattern, an
 * interval or `=V`. A `dev:` clause matches nothing else. The version text alone (its stored
 * form) decides whether it is a dev build, whatever the ecosystem's validator says.
 *
 * Parsing is linear: the input is split by a hand-written scan and every token is matched by an
 * anchored regular expression over a simple character class.
 */

import type { Adapter } from "../adapters/types";
import {
  RESERVED_CHANNELS,
  isValidChannel,
  isValidChannelPattern,
  matchesChannelPattern,
  parseDevVersion,
  type DevVersion,
} from "./devbuild";

/** What the grammar needs from an adapter. */
export type GrantVersionScheme = Pick<
  Adapter,
  | "eco"
  | "validateVersion"
  | "storedVersion"
  | "isPrerelease"
  | "prereleaseInfo"
  | "compareGrantVersions"
>;

/** One end of an interval. */
export interface VersionBound {
  version: string;
  inclusive: boolean;
}

/** One alternative of an expression. */
export type GrantVersionClause =
  | { kind: "exact"; version: string }
  | {
      kind: "interval";
      lower?: VersionBound;
      upper?: VersionBound;
      /**
       * `stable`: prereleases never match; `includeByTarget` (`@pre`): a prerelease matches when
       * the version it leads to is inside the bounds; `explicitBounds`: a bound is itself a
       * prerelease, so the prereleases of the bounds' targets inside the bounds match.
       */
      prereleasePolicy: "stable" | "includeByTarget" | "explicitBounds";
      /** The wildcard as written (`1.*`, `1.2.*`) when the interval came from one. */
      shorthand?: string;
    }
  | {
      kind: "prerelease";
      /** The release the prereleases lead to, as written. */
      target: string;
      /** The channel as written (`beta`); absent for all prereleases of the target. */
      channel?: string;
    }
  | {
      kind: "dev";
      /** The dev channel pattern as written: a valid dev channel, or a glob with `*`. */
      pattern: string;
    };

/** A parsed expression. */
export type GrantVersions = { kind: "all" } | { kind: "anyOf"; clauses: GrantVersionClause[] };

/** Why an expression is invalid. */
export interface GrantVersionsError {
  /** 1-based number of the offending clause; `null` for errors about the whole expression. */
  clause: number | null;
  clauseText: string | null;
  /** Short reason, lower-case start, no trailing period. */
  reason: string;
  /** A valid expression close to the intent; `null` when none applies. */
  example: string | null;
}

/** Result of {@link parseGrantVersions}. */
export type ParseResult =
  { ok: true; value: GrantVersions } | { ok: false; error: GrantVersionsError };

/** Maximum length of an expression in characters. */
export const MAX_GRANT_VERSIONS_LENGTH = 1024;
/** Maximum number of `||`-separated clauses. */
export const MAX_GRANT_VERSIONS_CLAUSES = 64;

interface Failure {
  reason: string;
  example: string | null;
}

type ClauseResult = { ok: true; clause: GrantVersionClause | "all" } | ({ ok: false } & Failure);

const DECIMAL = "(?:0|[1-9][0-9]*)";
const MAJOR_WILDCARD = new RegExp(`^(${DECIMAL})\\.\\*$`);
const MINOR_WILDCARD = new RegExp(`^(${DECIMAL})\\.(${DECIMAL})\\.\\*$`);
const RELEASE = new RegExp(`^${DECIMAL}(?:\\.${DECIMAL})*$`);
const CHANNEL = /^[A-Za-z][0-9A-Za-z-]*$/;
const COMPARATOR = /^(>=|>|<=|<)(.*)$/;
const UNSUPPORTED_OPERATOR = /^(?:!=|==|<>)/;
const X_ALIAS = /^(?:[0-9]+\.){0,2}[xX]$/;
const PARTIAL = /^[0-9]+(?:\.[0-9]+)?$/;
const LOOSE_WILDCARD = /^[0-9]+(?:\.[0-9]+)?\.\*$/;
const WILDCARD_LIKE = /^[0-9]+(?:\.[0-9]+)*\.\*$/;
const COMBINE_REASON = "a wildcard or an exact version cannot be combined with other terms";
const BLANK = /^[ \t\r\n]*$/;
/** A token meant as a dev build clause, in any letter case. */
const DEV_TOKEN = /^dev:/i;
const DEV_PREFIX = "dev:";

function fail(reason: string, example: string | null): ClauseResult {
  return { ok: false, reason, example };
}

function isFailure(value: ClauseResult | Failure): value is { ok: false } & Failure {
  return "ok" in value && !value.ok;
}

/** Blanks: spaces, tabs, CR and LF (the same set as {@link BLANK}). */
function isBlankChar(c: string | undefined): boolean {
  return c === " " || c === "\t" || c === "\r" || c === "\n";
}

/** Trims blanks (spaces, tabs, CR, LF). */
function trimBlanks(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && isBlankChar(text[start])) start++;
  while (end > start && isBlankChar(text[end - 1])) end--;
  return text.slice(start, end);
}

/** Splits at runs of blanks (spaces, tabs, CR, LF). */
function tokenize(text: string): string[] {
  const tokens: string[] = [];
  let start = -1;
  for (let i = 0; i <= text.length; i++) {
    const c = i < text.length ? text[i] : " ";
    const blank = isBlankChar(c);
    if (blank) {
      if (start >= 0) {
        tokens.push(text.slice(start, i));
        start = -1;
      }
    } else if (start < 0) {
      start = i;
    }
  }
  return tokens;
}

/** Splits at every `||` (a linear scan). */
function splitAlternatives(text: string): string[] {
  const parts: string[] = [];
  let from = 0;
  for (;;) {
    const at = text.indexOf("||", from);
    if (at < 0) {
      parts.push(text.slice(from));
      return parts;
    }
    parts.push(text.slice(from, at));
    from = at + 2;
  }
}

/** True when only the letter case keeps `text` from being a valid Composer version. */
function needsLowerCase(text: string, scheme: GrantVersionScheme): boolean {
  const lower = text.toLowerCase();
  return scheme.eco === "composer" && lower !== text && scheme.validateVersion(lower);
}

function notValid(version: string, scheme: GrantVersionScheme): ClauseResult {
  if (needsLowerCase(version, scheme)) {
    return fail(
      `\`${version}\` is not a valid composer version (composer labels must be lower-case)`,
      `=${version.toLowerCase()}`,
    );
  }
  return fail(`\`${version}\` is not a valid ${scheme.eco} version`, "=1.2.3");
}

/** The failure for a prerelease channel the ecosystem does not accept. */
function notChannel(channel: string, scheme: GrantVersionScheme): ClauseResult {
  if (scheme.eco === "composer" && channel !== channel.toLowerCase()) {
    return fail(
      `\`${channel}\` is not a prerelease channel of composer (composer labels must be lower-case)`,
      `1.2.0-${channel.toLowerCase()}.*`,
    );
  }
  return fail(`\`${channel}\` is not a prerelease channel of ${scheme.eco}`, "1.2.0-beta.*");
}

/** Validates the version of a bound; returns a failure or `null`. */
function checkBoundVersion(version: string, scheme: GrantVersionScheme): ClauseResult | null {
  if (!scheme.validateVersion(version)) return notValid(version, scheme);
  if (scheme.isPrerelease(version) && scheme.prereleaseInfo(version) === null) {
    return fail(`the prerelease \`${version}\` has no recognizable target version`, `=${version}`);
  }
  return null;
}

function parseWildcard(token: string, scheme: GrantVersionScheme): ClauseResult | null {
  const major = MAJOR_WILDCARD.exec(token);
  const minor = major === null ? MINOR_WILDCARD.exec(token) : null;
  if (major === null && minor === null) return null;
  let lowerText: string;
  let upperText: string;
  if (major !== null) {
    const n = BigInt(major[1] as string);
    lowerText = `${n}.0.0`;
    upperText = `${n + 1n}.0.0`;
  } else {
    const [, a, b] = minor as RegExpExecArray;
    lowerText = `${a as string}.${b as string}.0`;
    upperText = `${a as string}.${BigInt(b as string) + 1n}.0`;
  }
  for (const v of [lowerText, upperText]) {
    if (!scheme.validateVersion(v)) return notValid(v, scheme);
  }
  const top =
    major !== null
      ? BigInt(major[1] as string) + 1n
      : BigInt((minor as RegExpExecArray)[2] as string) + 1n;
  if (top > BigInt(Number.MAX_SAFE_INTEGER)) {
    return fail("wildcard numbers must be safe integers", "1.*");
  }
  return {
    ok: true,
    clause: {
      kind: "interval",
      lower: { version: lowerText, inclusive: true },
      upper: { version: upperText, inclusive: false },
      prereleasePolicy: "stable",
      shorthand: token,
    },
  };
}

function parsePrereleasePattern(token: string, scheme: GrantVersionScheme): ClauseResult {
  const dash = token.indexOf("-");
  const release = token.slice(0, dash);
  const rest = token.slice(dash + 1);
  if (release.includes("*")) {
    return fail("wildcards cannot be combined", "1.2.0-beta.*");
  }
  let channel: string | undefined;
  if (rest !== "*") {
    if (!rest.endsWith(".*")) {
      return fail("a channel wildcard needs a dot before `*`", "1.2.0-beta.*");
    }
    channel = rest.slice(0, -2);
    if (!CHANNEL.test(channel)) {
      return notChannel(channel, scheme);
    }
  }
  if (!RELEASE.test(release) || !scheme.validateVersion(release) || scheme.isPrerelease(release)) {
    return notValid(release, scheme);
  }
  if (channel === undefined) {
    return { ok: true, clause: { kind: "prerelease", target: release } };
  }
  if (probeChannel(release, channel, scheme) === null) {
    return notChannel(channel, scheme);
  }
  return { ok: true, clause: { kind: "prerelease", target: release, channel } };
}

/** The normalised channel of `release-channel.*`, or `null` when the ecosystem rejects it. */
function probeChannel(release: string, channel: string, scheme: GrantVersionScheme): string | null {
  const probe = `${release}-${channel}.1`;
  if (!scheme.validateVersion(probe)) return null;
  const info = scheme.prereleaseInfo(probe);
  if (info === null || info.identifiers.length !== 2 || info.identifiers[1] !== "1") return null;
  return info.identifiers[0] ?? null;
}

/**
 * Why a dev channel pattern is refused, or `null`. A pattern with `*` only needs the pattern's
 * characters (whether any dev channel can match it is not examined); one without `*` names a
 * single dev channel and must be one, so that it is never a grant that can match nothing.
 */
function devPatternProblem(pattern: string): string | null {
  if (!isValidChannelPattern(pattern)) {
    return `\`${pattern}\` is not a dev channel pattern (lower-case letters, digits, \`-\` and \`*\`, at most 40 characters)`;
  }
  if (pattern.includes("*") || isValidChannel(pattern)) return null;
  if (RESERVED_CHANNELS.includes(pattern)) {
    return `\`${pattern}\` is a reserved name, not a dev channel`;
  }
  if (!/^[a-z]/.test(pattern)) {
    return `\`${pattern}\` is not a dev channel: a dev channel starts with a letter`;
  }
  if (pattern.endsWith("-")) {
    return `\`${pattern}\` is not a dev channel: a dev channel cannot end with \`-\``;
  }
  return `\`${pattern}\` is not a dev channel`;
}

/** Parses `dev:<pattern>`: the dev builds of the dev channels the pattern matches. */
function parseDevClause(token: string): ClauseResult {
  const pattern = token.slice(DEV_PREFIX.length);
  if (pattern === "") {
    return fail("a dev build clause needs a dev channel or a pattern after `dev:`", "dev:main");
  }
  const lower = token.toLowerCase();
  if (lower !== token && devPatternProblem(lower.slice(DEV_PREFIX.length)) === null) {
    return fail("a dev build clause is written in lower case", lower);
  }
  const problem = devPatternProblem(pattern);
  if (problem !== null) return fail(problem, "dev:main");
  return { ok: true, clause: { kind: "dev", pattern } };
}

/** Parses one token that is not a comparator and not `=V` (wildcards, patterns, garbage). */
function parseBareToken(token: string, scheme: GrantVersionScheme): ClauseResult {
  if (token === "*") return { ok: true, clause: "all" };
  if (token === "dev") {
    return fail("a dev build clause needs a dev channel or a pattern after `dev:`", "dev:main");
  }
  if (token[0] === "^" || token[0] === "~") {
    return fail("native `^`/`~` ranges are not supported", ">=1.2.0 <2.0.0");
  }
  if (UNSUPPORTED_OPERATOR.test(token)) return fail("unsupported operator", "=1.0.0");
  if (X_ALIAS.test(token)) {
    return fail("`x` is not a wildcard; use `*`", `${token.slice(0, -1)}*`);
  }
  if (token.includes("*")) {
    const wildcard = parseWildcard(token, scheme);
    if (wildcard !== null) return wildcard;
    const dash = token.indexOf("-");
    if (dash > 0) return parsePrereleasePattern(token, scheme);
    if (LOOSE_WILDCARD.test(token)) {
      return fail("wildcard numbers must be decimal without leading zeros", "1.*");
    }
    if (WILDCARD_LIKE.test(token) || token.includes(".*") || token.includes("*.")) {
      return fail("wildcards cover a major or a minor line only", "1.2.*");
    }
    return notValid(token, scheme);
  }
  if (PARTIAL.test(token)) {
    return fail("a partial version needs `.*` or an operator", `${token}.*`);
  }
  if (scheme.validateVersion(token)) {
    return fail("an exact version needs `=`", `=${token}`);
  }
  return notValid(token, scheme);
}

function parseExact(token: string, scheme: GrantVersionScheme): ClauseResult {
  const version = token.slice(1);
  if (!scheme.validateVersion(version)) return notValid(version, scheme);
  return { ok: true, clause: { kind: "exact", version } };
}

function parseInterval(tokens: readonly string[], scheme: GrantVersionScheme): ClauseResult {
  const lowers: VersionBound[] = [];
  const uppers: VersionBound[] = [];
  for (const token of tokens) {
    const m = COMPARATOR.exec(token);
    if (m === null) {
      if (token[0] === "=" && !UNSUPPORTED_OPERATOR.test(token)) {
        const exact = parseExact(token, scheme);
        if (isFailure(exact)) return exact;
        return fail(COMBINE_REASON, "=1.2.0");
      }
      // Not a comparator: report what is wrong with it, or that it cannot be combined.
      const own = parseBareToken(token, scheme);
      if (isFailure(own)) return own;
      return fail(COMBINE_REASON, "1.2.* @pre");
    }
    const op = m[1] as string;
    const version = m[2] as string;
    if (version === "") {
      return fail("write the operator next to the version", ">=1.2.0");
    }
    const bound: VersionBound = { version, inclusive: op === ">=" || op === "<=" };
    (op[0] === ">" ? lowers : uppers).push(bound);
  }
  if (lowers.length > 1) return fail("more than one lower bound", ">=1.0.0 <2.0.0");
  if (uppers.length > 1) return fail("more than one upper bound", ">=1.0.0 <2.0.0");
  const lower = lowers[0];
  const upper = uppers[0];
  for (const bound of [lower, upper]) {
    if (bound === undefined) continue;
    const bad = checkBoundVersion(bound.version, scheme);
    if (bad !== null) return bad;
  }
  if (lower !== undefined && upper !== undefined) {
    const c = scheme.compareGrantVersions(lower.version, upper.version);
    if (c > 0) return fail("the lower bound is above the upper bound", ">=1.0.0 <2.0.0");
    if (c === 0 && !(lower.inclusive && upper.inclusive)) {
      return fail("the bounds leave no version", ">=1.0.0 <2.0.0");
    }
  }
  const explicit = [lower, upper].some((b) => b !== undefined && scheme.isPrerelease(b.version));
  const clause: GrantVersionClause = {
    kind: "interval",
    ...(lower === undefined ? {} : { lower }),
    ...(upper === undefined ? {} : { upper }),
    prereleasePolicy: explicit ? "explicitBounds" : "stable",
  };
  return { ok: true, clause };
}

function parseClause(text: string, scheme: GrantVersionScheme): ClauseResult {
  if (/[[\]()]/.test(text)) {
    return fail("native interval notation is not supported", ">=1.0 <2.0");
  }
  if (text.includes(",")) {
    return fail("separate comparators with a space, not a comma", ">=1.0.0 <2.0.0");
  }
  const tokens = tokenize(text);
  const body: string[] = [];
  const mods: string[] = [];
  let modBeforeBody = false;
  for (const token of tokens) {
    if (token[0] === "@") {
      if (token !== "@pre") return fail(`unknown modifier \`${token}\``, "1.2.* @pre");
      mods.push(token);
    } else {
      if (mods.length > 0) modBeforeBody = true;
      body.push(token);
    }
  }
  if (body.length === 0 || modBeforeBody) {
    return fail("`@pre` must follow a wildcard or a range", "1.2.* @pre");
  }
  if (mods.length > 1) return fail("`@pre` given twice", "1.2.* @pre");
  const pre = mods.length === 1;

  const first = body[0] as string;
  if (body.some((token) => DEV_TOKEN.test(token))) {
    if (body.length > 1) {
      return fail("a dev build clause cannot be combined with other terms", "1.* || dev:main");
    }
    if (pre) return fail("`@pre` cannot follow a dev build clause", "dev:main");
    return parseDevClause(first);
  }
  let result: ClauseResult;
  if (body.length === 1 && first[0] === "=" && !UNSUPPORTED_OPERATOR.test(first)) {
    result = parseExact(first, scheme);
  } else if (body.length === 1 && !/^[<>]/.test(first)) {
    result = parseBareToken(first, scheme);
  } else if (/^[<>]/.test(first) && !UNSUPPORTED_OPERATOR.test(first)) {
    result = parseInterval(body, scheme);
  } else if (UNSUPPORTED_OPERATOR.test(first)) {
    result = fail("unsupported operator", "=1.0.0");
  } else {
    // Several tokens that do not start with a comparator.
    const exact = first[0] === "=" && !UNSUPPORTED_OPERATOR.test(first);
    const own = exact ? parseExact(first, scheme) : parseBareToken(first, scheme);
    result = isFailure(own) ? own : fail(COMBINE_REASON, exact ? "=1.2.0" : "1.2.* @pre");
  }
  if (!result.ok || !pre) return result;
  return applyPre(result);
}

/** Applies `@pre` to a parsed clause, or explains why it cannot be applied. */
function applyPre(result: { ok: true; clause: GrantVersionClause | "all" }): ClauseResult {
  const clause = result.clause;
  if (clause === "all") return fail("`@pre` must follow a wildcard or a range", "1.2.* @pre");
  if (clause.kind === "exact") return fail("`@pre` cannot follow an exact version", "=1.2.0");
  if (clause.kind === "prerelease") {
    return fail("`@pre` cannot follow a prerelease pattern", "1.2.0-*");
  }
  if (clause.kind === "dev") return fail("`@pre` cannot follow a dev build clause", "dev:main");
  if (clause.prereleasePolicy === "explicitBounds") {
    return fail(
      "`@pre` cannot be combined with a prerelease bound",
      `${formatInterval({ ...clause, prereleasePolicy: "stable" })}`,
    );
  }
  return { ok: true, clause: { ...clause, prereleasePolicy: "includeByTarget" } };
}

/** Pre-computed matching data of a parsed clause, kept out of the public model. */
interface CompiledClause {
  /** Identity of an exact version. */
  identity?: string;
  /** Normalised channel of a prerelease pattern. */
  channel?: string;
  /** Targets of the prerelease bounds of an `explicitBounds` interval. */
  targets?: readonly string[];
}

const compiledClauses = new WeakMap<GrantVersionClause, CompiledClause>();

function identityOf(version: string, scheme: GrantVersionScheme): string {
  return scheme.storedVersion?.(version) ?? version;
}

function compileClause(clause: GrantVersionClause, scheme: GrantVersionScheme): CompiledClause {
  if (clause.kind === "exact") return { identity: identityOf(clause.version, scheme) };
  if (clause.kind === "prerelease") {
    if (clause.channel === undefined) return {};
    const channel = probeChannel(clause.target, clause.channel, scheme);
    return channel === null ? {} : { channel };
  }
  if (clause.kind === "dev") return {};
  const targets: string[] = [];
  for (const bound of [clause.lower, clause.upper]) {
    if (bound === undefined || !scheme.isPrerelease(bound.version)) continue;
    const info = scheme.prereleaseInfo(bound.version);
    if (info !== null) targets.push(info.target);
  }
  return { targets };
}

/**
 * Parses a grant `versions` expression for the ecosystem of `scheme`. Blank input means `*`.
 * Returns the model or the first error. The limits apply to the input and to its canonical text
 * (`formatGrantVersions` of the result), so an accepted expression is stored and read back as is.
 */
export function parseGrantVersions(text: string, scheme: GrantVersionScheme): ParseResult {
  const wholeError = (reason: string): ParseResult => ({
    ok: false,
    error: { clause: null, clauseText: null, reason, example: null },
  });
  if (text.length > MAX_GRANT_VERSIONS_LENGTH) {
    return wholeError(`expression too long (more than ${MAX_GRANT_VERSIONS_LENGTH} characters)`);
  }
  if (BLANK.test(text)) return { ok: true, value: { kind: "all" } };
  const parts = splitAlternatives(text);
  if (parts.length > MAX_GRANT_VERSIONS_CLAUSES) {
    return wholeError(`too many clauses (more than ${MAX_GRANT_VERSIONS_CLAUSES})`);
  }
  const clauses: GrantVersionClause[] = [];
  for (let i = 0; i < parts.length; i++) {
    const clauseText = trimBlanks(parts[i] as string);
    const at = (reason: string, example: string | null): ParseResult => ({
      ok: false,
      error: { clause: i + 1, clauseText, reason, example },
    });
    if (clauseText === "") return at("empty clause", "1.2.* || 1.5.*");
    if (clauseText.includes("|")) {
      return at("use `||` between alternatives", "1.* || 2.*");
    }
    const parsed = parseClause(clauseText, scheme);
    if (!parsed.ok) return at(parsed.reason, parsed.example);
    if (parsed.clause === "all") {
      if (parts.length > 1) return at("`*` must stand alone", "*");
      return { ok: true, value: { kind: "all" } };
    }
    compiledClauses.set(parsed.clause, compileClause(parsed.clause, scheme));
    clauses.push(parsed.clause);
  }
  const value: GrantVersions = { kind: "anyOf", clauses };
  // The canonical text is what is stored and read back, so it must pass the limits too.
  const canonical = formatGrantVersions(value).length;
  if (canonical > MAX_GRANT_VERSIONS_LENGTH) {
    return {
      ok: false,
      error: {
        clause: null,
        clauseText: null,
        reason: `the expression is longer than ${MAX_GRANT_VERSIONS_LENGTH} characters once written canonically (${canonical})`,
        example: "1.2.* || 1.5.*",
      },
    };
  }
  return { ok: true, value };
}

function formatInterval(clause: Extract<GrantVersionClause, { kind: "interval" }>): string {
  if (clause.shorthand !== undefined) return clause.shorthand;
  const parts: string[] = [];
  if (clause.lower !== undefined) {
    parts.push(`${clause.lower.inclusive ? ">=" : ">"}${clause.lower.version}`);
  }
  if (clause.upper !== undefined) {
    parts.push(`${clause.upper.inclusive ? "<=" : "<"}${clause.upper.version}`);
  }
  return parts.join(" ");
}

function formatClause(clause: GrantVersionClause): string {
  switch (clause.kind) {
    case "exact":
      return `=${clause.version}`;
    case "prerelease":
      return `${clause.target}-${clause.channel === undefined ? "*" : `${clause.channel}.*`}`;
    case "interval": {
      const text = formatInterval(clause);
      return clause.prereleasePolicy === "includeByTarget" ? `${text} @pre` : text;
    }
    case "dev":
      return `${DEV_PREFIX}${clause.pattern}`;
  }
}

/** The canonical text of an expression (stored and returned by the Worker). */
export function formatGrantVersions(value: GrantVersions): string {
  if (value.kind === "all") return "*";
  return value.clauses.map(formatClause).join(" || ");
}

/**
 * `true` when the expression is exactly `*`: every version that is not a dev build, published
 * or yet to be. `* ` never comes with a `dev:` clause (`*` stands alone).
 */
export function isAllVersions(value: GrantVersions): boolean {
  return value.kind === "all";
}

/** `true` when a clause of the expression is a dev build clause (`dev:<pattern>`). */
export function hasDevClause(value: GrantVersions): boolean {
  return value.kind === "anyOf" && value.clauses.some((clause) => clause.kind === "dev");
}

/** `1.2.*` read as "1.2.x releases", `1.*` as "1.x releases". */
function lineOf(shorthand: string): string {
  return `${shorthand.slice(0, -1)}x`;
}

/** The sentence for one bound of an interval, e.g. "from 1.2.0" or "above 1.0.0". */
function describeBounds(clause: Extract<GrantVersionClause, { kind: "interval" }>): string {
  const { lower, upper } = clause;
  const from =
    lower === undefined ? "" : lower.inclusive ? `from ${lower.version}` : `above ${lower.version}`;
  if (upper === undefined) return lower?.inclusive === true ? `${from} on` : from;
  const up = upper.inclusive
    ? `up to and including ${upper.version}`
    : `up to, not including, ${upper.version}`;
  return from === "" ? up : `${from} ${up}`;
}

function describeClause(clause: GrantVersionClause, scheme?: GrantVersionScheme): string {
  switch (clause.kind) {
    case "exact":
      return `exactly ${clause.version}`;
    case "prerelease": {
      if (clause.channel === undefined) {
        return `every prerelease of ${clause.target}, not ${clause.target} itself`;
      }
      // The channel the ecosystem matches (Maven `CR` is `rc`, NuGet identifiers are lower-case).
      const normal =
        scheme === undefined ? null : probeChannel(clause.target, clause.channel, scheme);
      const written = normal !== null && normal !== clause.channel ? ` (${clause.channel})` : "";
      return `prereleases of ${clause.target} on the ${normal ?? clause.channel} channel${written}`;
    }
    case "interval": {
      if (clause.shorthand !== undefined) {
        const line = lineOf(clause.shorthand);
        return clause.prereleasePolicy === "includeByTarget"
          ? `${line} releases and their prereleases`
          : `${line} releases, without prereleases`;
      }
      const bounds = describeBounds(clause);
      if (clause.prereleasePolicy === "includeByTarget") {
        return `releases ${bounds}, and their prereleases`;
      }
      if (clause.prereleasePolicy === "stable") return `releases ${bounds}, without prereleases`;
      // A prerelease bound: only the prereleases of the bounds' own releases are inside.
      const targets: string[] = [];
      for (const bound of [clause.lower, clause.upper]) {
        if (bound === undefined || scheme === undefined || !scheme.isPrerelease(bound.version)) {
          continue;
        }
        const target = scheme.prereleaseInfo(bound.version)?.target;
        if (target !== undefined && !targets.includes(target)) targets.push(target);
      }
      const only =
        targets.length === 0
          ? "prereleases only of the bounds' own releases"
          : `prereleases only of ${targets.join(" and ")}`;
      return `versions ${bounds}; ${only}`;
    }
    case "dev": {
      if (clause.pattern === "*") return "dev builds of every channel";
      return clause.pattern.includes("*")
        ? `dev builds of channels matching \`${clause.pattern}\``
        : `dev builds of channel \`${clause.pattern}\``;
    }
  }
}

/**
 * One plain-English sentence per clause of an expression (the panel shows them under a grant):
 * "1.2.x releases, without prereleases", "prereleases of 2.0.0 on the rc channel", "every version,
 * prereleases included, except dev builds" for `*`. The scheme names the releases a prerelease bound leads to; the
 * sentence is a little less specific without it.
 */
export function describeGrantVersions(value: GrantVersions, scheme?: GrantVersionScheme): string[] {
  if (value.kind === "all") return ["every version, prereleases included, except dev builds"];
  return value.clauses.map((clause) => describeClause(clause, scheme));
}

/** The message of a `versions` error: ``Grant `versions` is invalid: clause 2 `x`: reason. Example: `y`.`` */
export function describeGrantVersionsError(error: GrantVersionsError): string {
  const where =
    error.clause === null ? "" : `clause ${error.clause} \`${error.clauseText ?? ""}\`: `;
  const example = error.example === null ? "" : ` Example: \`${error.example}\`.`;
  return `Grant \`versions\` is invalid: ${where}${error.reason}.${example}`;
}

function inBounds(
  version: string,
  lower: VersionBound | undefined,
  upper: VersionBound | undefined,
  scheme: GrantVersionScheme,
): boolean {
  if (lower !== undefined) {
    const c = scheme.compareGrantVersions(version, lower.version);
    if (c < 0 || (c === 0 && !lower.inclusive)) return false;
  }
  if (upper !== undefined) {
    const c = scheme.compareGrantVersions(version, upper.version);
    if (c > 0 || (c === 0 && !upper.inclusive)) return false;
  }
  return true;
}

function matchesClause(
  clause: GrantVersionClause,
  version: string,
  scheme: GrantVersionScheme,
): boolean {
  const compiled = compiledClauses.get(clause) ?? compileClause(clause, scheme);
  const pre = scheme.isPrerelease(version);
  const info = pre ? scheme.prereleaseInfo(version) : null;
  switch (clause.kind) {
    case "exact":
      return identityOf(version, scheme) === (compiled.identity ?? clause.version);
    case "interval": {
      if (!pre) return inBounds(version, clause.lower, clause.upper, scheme);
      if (info === null) return false;
      if (clause.prereleasePolicy === "stable") return false;
      if (clause.prereleasePolicy === "includeByTarget") {
        return inBounds(info.target, clause.lower, clause.upper, scheme);
      }
      return (
        inBounds(version, clause.lower, clause.upper, scheme) &&
        (compiled.targets ?? []).some((t) => scheme.compareGrantVersions(info.target, t) === 0)
      );
    }
    case "prerelease": {
      if (!pre || info === null) return false;
      if (scheme.compareGrantVersions(info.target, clause.target) !== 0) return false;
      if (clause.channel === undefined) return true;
      return (
        compiled.channel !== undefined &&
        info.identifiers.length >= 2 &&
        info.identifiers[0] === compiled.channel
      );
    }
    case "dev":
      // Dev builds are matched in `matchesGrantVersions`; nothing else matches a dev clause.
      return false;
  }
}

/**
 * The dev build a version text names, `null` for any other version: the one implementation of
 * "is this a dev build in this ecosystem" (grants and publishing). The text is classified as
 * given and in its stored form (NuGet: normalised), so a spelling of a stored dev build that a
 * route accepts (`1.4.3-ALPHA.0.main...`, a leading zero, build metadata) is a dev build too.
 */
export function devBuildOf(
  version: string,
  scheme: Pick<GrantVersionScheme, "validateVersion" | "storedVersion">,
): DevVersion | null {
  const dev = parseDevVersion(version);
  if (dev !== null || scheme.storedVersion === undefined) return dev;
  if (!scheme.validateVersion(version)) return null;
  return parseDevVersion(scheme.storedVersion(version));
}

/**
 * Whether a version (as stored, or being published) is covered by the expression. Invalid
 * versions never match and never throw. A dev build (`./devbuild.ts`) is covered only by a
 * `dev:` clause whose pattern matches its dev channel: `*` and every other clause leave it out,
 * and the ecosystem's validator is not asked (the version text alone makes a dev build).
 */
export function matchesGrantVersions(
  value: GrantVersions,
  version: string,
  scheme: GrantVersionScheme,
): boolean {
  // Dev builds first: only `dev:` clauses open them. Otherwise
  // `*` matches every version text, as it did in 0.5.0 (where it never reached `satisfies`): a
  // stored version that today's validator would refuse stays covered. Every other clause needs a
  // version that is valid in the ecosystem.
  const dev = devBuildOf(version, scheme);
  if (dev !== null) {
    return (
      value.kind === "anyOf" &&
      value.clauses.some(
        (clause) => clause.kind === "dev" && matchesChannelPattern(clause.pattern, dev.channel),
      )
    );
  }
  if (value.kind === "all") return true;
  if (!scheme.validateVersion(version)) return false;
  return value.clauses.some((clause) => matchesClause(clause, version, scheme));
}

const CACHE_LIMIT = 2048;
const cache = new Map<string, GrantVersions | null>();

/**
 * Parses with a bounded module-level cache keyed by ecosystem and text, so a grant is parsed once
 * rather than once per version. Returns `null` for invalid text.
 */
export function compileGrantVersions(
  text: string,
  scheme: GrantVersionScheme,
): GrantVersions | null {
  const key = `${scheme.eco}\u0000${text}`;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  const parsed = parseGrantVersions(text, scheme);
  const value = parsed.ok ? parsed.value : null;
  if (cache.size >= CACHE_LIMIT) cache.clear();
  cache.set(key, value);
  return value;
}
