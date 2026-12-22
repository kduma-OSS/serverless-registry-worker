/**
 * OCI version names (docs/api.md 5.1.5, 5.2 and 6.4; docs/spec.md, "OCI module"). A version is a
 * name in OCI tag syntax. Semver-like names, `v?MAJOR.MINOR.PATCH(-pre)?(_build)?`, are ordered;
 * every other name is opaque. Some names are reserved: those of the automatic tags, which the
 * registry computes, and the internal ones of untagged versions and cosign artifacts.
 */

import type { PrereleaseInfo } from "../types";

const TAG_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

const NUMBER = "(?:0|[1-9][0-9]*)";
const PRERELEASE_ID = `(?:${NUMBER}|[0-9]*[A-Za-z-][0-9A-Za-z-]*)`;
const BUILD_ID = "[0-9A-Za-z-]+";
const SEMVER_LIKE_RE = new RegExp(
  `^(v?)(${NUMBER})\\.(${NUMBER})\\.(${NUMBER})` +
    `(?:-(${PRERELEASE_ID}(?:\\.${PRERELEASE_ID})*))?(?:_(${BUILD_ID}(?:\\.${BUILD_ID})*))?$`,
);

const AUTOMATIC_TAG_RE = new RegExp(`^(?:latest|v?${NUMBER}(?:\\.${NUMBER})?)$`);

const UNTAGGED_PREFIX = "untagged-sha256-";
const COSIGN_RE = /^sha256-[0-9a-f]+(?:\.(?:sig|att|sbom))?$/;
/** The internal names a publish may carry (docs/api.md 6.4): untagged versions, cosign artifacts. */
const INTERNAL_VERSION_RE =
  /^(?:untagged-sha256-[0-9a-f]{64}|sha256-[0-9a-f]{64}\.(?:sig|att|sbom))$/;

/** The parts of a semver-like name; numbers stay decimal strings, so any size is exact. */
interface SemverLike {
  prefixed: boolean;
  release: readonly [string, string, string];
  prerelease: readonly string[];
  build: string | null;
}

function parseSemverLike(name: string): SemverLike | null {
  const m = TAG_RE.test(name) ? SEMVER_LIKE_RE.exec(name) : null;
  if (m === null) return null;
  const [, prefix, major = "", minor = "", patch = "", prerelease, build] = m;
  return {
    prefixed: prefix === "v",
    release: [major, minor, patch],
    prerelease: prerelease?.split(".") ?? [],
    build: build ?? null,
  };
}

/** Whether a name is in OCI tag syntax (versions and tags alike). */
export function isTagSyntax(name: string): boolean {
  return TAG_RE.test(name);
}

/** Whether a name has the form `v?MAJOR.MINOR.PATCH(-pre)?(_build)?`, with semver's rules. */
export function isSemverLike(name: string): boolean {
  return parseSemverLike(name) !== null;
}

/** Whether a name is one the registry computes: `latest`, `N`, `N.M`, `vN`, `vN.M`. */
export function isAutomaticTagName(name: string): boolean {
  return AUTOMATIC_TAG_RE.test(name);
}

/**
 * Whether a name is reserved, so that a publisher cannot choose it as a version or a tag: an
 * automatic tag, anything starting with `untagged-sha256-`, and `sha256-<hex>` with or without
 * cosign's `.sig`, `.att` or `.sbom`. Semver-like names are not reserved: they are versions.
 */
export function isReservedName(name: string): boolean {
  return isAutomaticTagName(name) || name.startsWith(UNTAGGED_PREFIX) || COSIGN_RE.test(name);
}

/**
 * Whether a name can be the version of a stored manifest: any name in tag syntax that is not
 * reserved, or an internal name in the exact form a publish uses it (`untagged-sha256-<64 hex>`,
 * `sha256-<64 hex>.sig`, `.att`, `.sbom`). Whether an internal name fits the content of the
 * publish is not decided here.
 */
export function isVersionName(name: string): boolean {
  return isTagSyntax(name) && (!isReservedName(name) || INTERNAL_VERSION_RE.test(name));
}

/**
 * The release line of a stable semver-like name, with or without a build part; `null` for a
 * prerelease, a variant (`1.4.2-alpine`) and an opaque name.
 */
export function stableLine(name: string): { prefix: string; major: string; minor: string } | null {
  const parsed = parseSemverLike(name);
  if (parsed === null || parsed.prerelease.length > 0) return null;
  const [major, minor] = parsed.release;
  return { prefix: parsed.prefixed ? "v" : "", major, minor };
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Compares two decimal numbers without leading zeros, of any size. */
function compareNumbers(a: string, b: string): number {
  return a.length - b.length || compareText(a, b);
}

function comparePrereleaseIds(a: string, b: string): number {
  const numericA = /^[0-9]+$/.test(a);
  const numericB = /^[0-9]+$/.test(b);
  if (numericA && numericB) return compareNumbers(a, b);
  if (numericA !== numericB) return numericA ? -1 : 1;
  return compareText(a, b);
}

function comparePrereleases(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0 || b.length === 0) return b.length - a.length;
  for (const [i, id] of a.entries()) {
    const other = b[i];
    if (other === undefined) return 1;
    const c = comparePrereleaseIds(id, other);
    if (c !== 0) return c;
  }
  return a.length - b.length;
}

function precedence(a: SemverLike, b: SemverLike): number {
  return (
    compareNumbers(a.release[0], b.release[0]) ||
    compareNumbers(a.release[1], b.release[1]) ||
    compareNumbers(a.release[2], b.release[2]) ||
    comparePrereleases(a.prerelease, b.prerelease)
  );
}

function compareBuilds(a: string | null, b: string | null): number {
  if (a === null || b === null) return Number(a !== null) - Number(b !== null);
  return compareText(a, b);
}

/**
 * The total order of version names. Semver-like names: semver precedence, then no build part
 * below any (build parts in byte order), then the `v`-prefixed name below the unprefixed one.
 * Opaque names have no order of their own; they sort below every semver-like name and among
 * themselves in reverse byte order, so that a list sorted highest first is the one of docs/api.md
 * 6.6: the semver-like names, then the others in byte order.
 */
export function compareVersionNames(a: string, b: string): number {
  const x = parseSemverLike(a);
  const y = parseSemverLike(b);
  if (x === null || y === null) {
    return Number(x !== null) - Number(y !== null) || compareText(b, a);
  }
  return (
    precedence(x, y) || compareBuilds(x.build, y.build) || Number(y.prefixed) - Number(x.prefixed)
  );
}

/**
 * Semver precedence of two semver-like names, which ignores the `v` prefix and the build part
 * (grants compare by it). Throws a `TypeError` for an opaque name.
 */
export function comparePrecedence(a: string, b: string): number {
  const x = parseSemverLike(a);
  const y = parseSemverLike(b);
  if (x === null || y === null) throw new TypeError("Not a semver-like version name.");
  return precedence(x, y);
}

/**
 * Whether a name does not count as a stable version: a semver-like name with a `-` suffix, and
 * every opaque name. Together with {@link prereleaseInfo} being `null` for the latter, an opaque
 * name matches only `*` and `=V` in a grant and never is a bound of an interval.
 */
export function isUnstable(name: string): boolean {
  const parsed = parseSemverLike(name);
  return parsed === null || parsed.prerelease.length > 0;
}

/**
 * The release a semver-like prerelease leads to (`1.4.2` for `v1.4.2-rc.1_5`) and the parts of
 * its `-` suffix; `null` for a stable or an opaque name.
 */
export function prereleaseInfo(name: string): PrereleaseInfo | null {
  const parsed = parseSemverLike(name);
  if (parsed === null || parsed.prerelease.length === 0) return null;
  return { target: parsed.release.join("."), identifiers: parsed.prerelease };
}
