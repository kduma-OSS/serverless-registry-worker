/**
 * Release channels (docs/api.md 5.1, docs/spec.md "Release channels"): a version belongs to
 * one channel, a `read` grant lists the channels it opens. `stable` is the default; any other
 * channel is a free-form slug (`beta`, `rc`, `preview`, ...).
 */

import type { Manifest } from "../adapters/types";

/** The channel of every version that is not a prerelease, and the default of a read grant. */
export const STABLE_CHANNEL = "stable";

/** The channel of a prerelease whose version names no label (`1.0.0-1`). */
export const FALLBACK_CHANNEL = "preview";

/** In a grant's `channels`: every channel. */
export const ANY_CHANNEL = "*";

/** Most channels one grant may list. */
export const MAX_GRANT_CHANNELS = 20;

const CHANNEL_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;

/** Whether a value is a well-formed channel slug (lower case, at most 32 characters). */
export function isValidChannel(value: unknown): value is string {
  return typeof value === "string" && CHANNEL_RE.test(value);
}

/** Labels whose "prerelease" part is a final or post release in some ecosystems. */
const RELEASE_LABELS = new Set(["final", "release", "ga", "stable", "patch", "pl", "p", "sp"]);

/**
 * The channel a version belongs to when none was set: `stable` for a version without a
 * prerelease part, otherwise the first alphabetic label of the part after the first `-`,
 * lower-cased (`2.0.0-beta.3` -> `beta`, `1.0.0-RC1` -> `rc`, `1.0-SNAPSHOT` -> `snapshot`),
 * or `preview` when the part has none (`1.0.0-1`). Works for the semver-like forms of every
 * ecosystem; labels that mark final or post releases (`final`, `ga`, `patch`) stay `stable`.
 */
export function channelFromVersion(version: string): string {
  const start = /^v?\d+(?:\.\d+)*/.exec(version.trim());
  const rest = start === null ? "" : version.trim().slice(start[0].length);
  if (!rest.startsWith("-")) return STABLE_CHANNEL;
  const label = /[a-z]+/i.exec(rest.slice(1).split("+")[0] ?? "")?.[0]?.toLowerCase();
  if (label === undefined)
    return rest.slice(1).split("+")[0] === "" ? STABLE_CHANNEL : FALLBACK_CHANNEL;
  return RELEASE_LABELS.has(label) ? STABLE_CHANNEL : label.slice(0, 32);
}

/** The channel of a stored version: the manifest's own, else the one derived from the version. */
export function channelOf(manifest: Pick<Manifest, "version" | "channel">): string {
  return manifest.channel ?? channelFromVersion(manifest.version);
}
