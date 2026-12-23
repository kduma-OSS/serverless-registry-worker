/**
 * Dev builds: versions published by CI for every push or pull request, dependency-free and
 * ecosystem-agnostic. The `sreg` CLI implements the same rules and is tested on the same vectors
 * (`test/core/devbuild.fixtures.json`).
 *
 * A dev build version is `<base>-alpha.0.<channel>.<number>.g<sha>`, for example
 * `1.4.3-alpha.0.main.20261223101502.g3f2a1bc`: `base` is `MAJOR.MINOR.PATCH`, `number` is a
 * decimal build number of at most 15 digits and `sha` is seven hex characters of the commit.
 * The string alone decides whether a version is a dev build.
 */

/**
 * Names a channel cannot take. `true`, `false` and `dependency` are the flags of the grant
 * shorthand (`eco:package:versions[:true|:false][:dependency]`), which a `dev:<channel>` clause
 * at the end of the versions must not read as.
 */
export const RESERVED_CHANNELS: readonly string[] = [
  "latest",
  "next",
  "stable",
  "prerelease",
  "dev",
  "true",
  "false",
  "dependency",
];

export interface DevVersion {
  base: string;
  channel: string;
  number: string;
  /** Seven lower-case hex characters, without the `g`. */
  sha: string;
}

const CHANNEL_RE = /^[a-z][a-z0-9-]{0,39}$/;
const CHANNEL_PATTERN_RE = /^[a-z0-9*-]{1,40}$/;
const NUM = "(?:0|[1-9]\\d*)";
const DEV_VERSION_RE = new RegExp(
  `^(${NUM}\\.${NUM}\\.${NUM})-alpha\\.0\\.([a-z0-9-]+)\\.(0|[1-9]\\d{0,14})\\.g([0-9a-f]{7})$`,
);
const PULL_REF_RE = /^refs\/pull\/([1-9]\d*)\/(?:merge|head)$/;
const BRANCH_PREFIX = "refs/heads/";
/** Branch names that would pass for a generated channel: a pull request's or a hashed one. */
const GENERATED_CHANNEL_RE = /^(?:pr-\d+|b-.*)$/;
const SLUG_LENGTH = 28;

/**
 * Whether a string is a channel name. A channel is a single semver prerelease identifier, an
 * npm dist-tag suffix and an R2-key-safe string at once: `^[a-z][a-z0-9-]{0,39}$`, not ending
 * in `-` and not one of {@link RESERVED_CHANNELS}.
 */
export function isValidChannel(channel: string): boolean {
  return CHANNEL_RE.test(channel) && !channel.endsWith("-") && !RESERVED_CHANNELS.includes(channel);
}

/** The parts of a dev build version; `null` for any other string. */
export function parseDevVersion(version: string): DevVersion | null {
  const m = DEV_VERSION_RE.exec(version);
  if (!m) return null;
  const [, base = "", channel = "", number = "", sha = ""] = m;
  return isValidChannel(channel) ? { base, channel, number, sha } : null;
}

export function isDevVersion(version: string): boolean {
  return parseDevVersion(version) !== null;
}

/** The dev build version of the parts; `null` when any part is invalid. */
export function formatDevVersion(parts: DevVersion): string | null {
  const { base, channel, number, sha } = parts;
  const version = `${base}-alpha.0.${channel}.${number}.g${sha}`;
  const parsed = parseDevVersion(version);
  // Comparing the parts refuses a part that only reads as valid together with its neighbours.
  const same =
    parsed?.base === base &&
    parsed.channel === channel &&
    parsed.number === number &&
    parsed.sha === sha;
  return same ? version : null;
}

function slugify(branch: string): string {
  return branch
    .replace(/[A-Z]/g, (c) => c.toLowerCase())
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, SLUG_LENGTH)
    .replace(/-$/, "");
}

async function hash8(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest, 0, 4), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * The channel of the builds of a git ref: `pr-<N>` for a pull request ref; for a branch its name
 * when that is a channel not looking like a generated one (`pr-<N>`, `b-...`), otherwise
 * `b-<slug>-<hash8>`: the slug keeps ASCII letters (lower-cased) and digits, and the hash is of
 * the full ref. `null` for any other ref and for a pull request number too long for
 * a channel.
 */
export async function channelFromRef(ref: string): Promise<string | null> {
  const pull = PULL_REF_RE.exec(ref);
  if (pull) {
    const channel = `pr-${pull[1]}`;
    return isValidChannel(channel) ? channel : null;
  }
  if (!ref.startsWith(BRANCH_PREFIX)) return null;
  const branch = ref.slice(BRANCH_PREFIX.length);
  if (branch === "") return null;
  if (isValidChannel(branch) && !GENERATED_CHANNEL_RE.test(branch)) return branch;
  const slug = slugify(branch);
  const hash = await hash8(ref);
  return slug === "" ? `b-${hash}` : `b-${slug}-${hash}`;
}

/** Whether a string is a channel pattern: a channel name or a glob with `*`. */
export function isValidChannelPattern(pattern: string): boolean {
  return CHANNEL_PATTERN_RE.test(pattern);
}

/**
 * Whether a channel matches a pattern, `*` standing for any run of characters (also none);
 * `false` when either is invalid. Each literal piece is searched for once, left to right.
 */
export function matchesChannelPattern(pattern: string, channel: string): boolean {
  if (!isValidChannelPattern(pattern) || !isValidChannel(channel)) return false;
  const [first = "", ...rest] = pattern.split("*");
  const last = rest.pop();
  if (last === undefined) return channel === first;
  if (!channel.startsWith(first)) return false;
  let at = first.length;
  for (const piece of rest) {
    const found = channel.indexOf(piece, at);
    if (found === -1) return false;
    at = found + piece.length;
  }
  return channel.length - last.length >= at && channel.endsWith(last);
}

function compareText(a: string, b: string): number {
  return a === b ? 0 : a < b ? -1 : 1;
}

/** Compares decimal numbers without leading zeros, of any length. */
function compareDecimal(a: string, b: string): number {
  return Math.sign(a.length - b.length) || compareText(a, b);
}

/**
 * Orders two dev builds of the same channel, newest last: by base (major, minor, patch), then by
 * build number, then by the sha text.
 */
export function compareDevBuilds(a: DevVersion, b: DevVersion): number {
  const x = a.base.split(".");
  const y = b.base.split(".");
  return (
    compareDecimal(x[0] ?? "", y[0] ?? "") ||
    compareDecimal(x[1] ?? "", y[1] ?? "") ||
    compareDecimal(x[2] ?? "", y[2] ?? "") ||
    compareDecimal(a.number, b.number) ||
    compareText(a.sha, b.sha)
  );
}

/** The versions that are not dev builds, in the order given. */
export function withoutDevBuilds(versions: readonly string[]): string[] {
  return versions.filter((version) => !isDevVersion(version));
}

/**
 * The newest dev build of every channel among the versions (by {@link compareDevBuilds}, never
 * by an ecosystem's order, which compares builds of different channels by the channel name):
 * channel → version. Versions that are not dev builds are skipped. The caller passes only the
 * versions a channel may resolve to (visible, not yanked).
 */
export function newestDevBuilds(versions: Iterable<string>): Map<string, string> {
  const newest = new Map<string, { version: string; parts: DevVersion }>();
  for (const version of versions) {
    const parts = parseDevVersion(version);
    if (parts === null) continue;
    const current = newest.get(parts.channel);
    if (current === undefined || compareDevBuilds(parts, current.parts) > 0) {
      newest.set(parts.channel, { version, parts });
    }
  }
  return new Map([...newest].map(([channel, { version }]) => [channel, version]));
}

/** What the retention needs to know of a version: its manifest has these fields. */
export interface DevBuildAge {
  version: string;
  /** `manifest.published`: RFC 3339, set by the Worker at commit. */
  published: string;
  yanked: boolean;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const PUBLISHED_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i;

/**
 * The dev builds the retention removes at `now`, in the order given: those published more than
 * `days` days ago (exactly `days` days is still kept), except the build each dev channel
 * resolves to, which never expires: the newest build of the channel that is not yanked (by
 * {@link compareDevBuilds}), or the newest yanked one when every build of the channel is
 * yanked. A yanked build that is not the kept one expires like any other. Versions that are
 * not dev builds are never returned, nor is a build whose `published` is not a timestamp (its
 * age is unknown). `days` of `0` (or anything that is not a positive number) turns the
 * retention off.
 */
export function expiredDevBuilds(
  versions: Iterable<DevBuildAge>,
  now: Date,
  days: number,
): string[] {
  if (!(days > 0) || !Number.isFinite(days)) return [];
  const builds = [...versions].filter((v) => isDevVersion(v.version));
  const live = newestDevBuilds(builds.filter((v) => !v.yanked).map((v) => v.version));
  const any = newestDevBuilds(builds.map((v) => v.version));
  const kept = new Set([...any].map(([channel, version]) => live.get(channel) ?? version));
  const limit = now.getTime() - days * DAY_MS;
  return builds
    .filter((v) => {
      if (kept.has(v.version) || !PUBLISHED_RE.test(v.published)) return false;
      const published = Date.parse(v.published);
      return !Number.isNaN(published) && published < limit;
    })
    .map((v) => v.version);
}

/**
 * The item a "latest" or a headline names in a list sorted highest first: the first one that is
 * not a dev build, and the first dev build only when the list has nothing else, so that a dev
 * build is never shown as the latest version of a package that has any other.
 */
export function headlineOf<T>(
  highestFirst: readonly T[],
  versionOf: (item: T) => string,
): T | undefined {
  return highestFirst.find((item) => !isDevVersion(versionOf(item))) ?? highestFirst[0];
}
