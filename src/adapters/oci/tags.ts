/**
 * Automatic tags (docs/api.md 14.2): `N`, `N.M`, `vN`, `vN.M` and `latest`, computed from the
 * versions on every request and stored nowhere.
 */

import { compareVersionNames, isAutomaticTagName, stableLine } from "./version";

/** The automatic tags a version can hold; none unless it is stable. */
function tagsFor(version: string): string[] {
  const line = stableLine(version);
  if (line === null) return [];
  const major = line.prefix + line.major;
  return [major, `${major}.${line.minor}`, "latest"];
}

/** Every automatic tag that exists for these versions, with the highest version of its line. */
export function automaticTags(versions: readonly string[]): Record<string, string> {
  const tags = new Map<string, string>();
  for (const version of versions) {
    for (const tag of tagsFor(version)) {
      const highest = tags.get(tag);
      if (highest === undefined || compareVersionNames(version, highest) > 0) {
        tags.set(tag, version);
      }
    }
  }
  return Object.fromEntries(tags);
}

/** The version one automatic tag stands for; `null` when it does not exist. */
export function resolveAutomatic(tag: string, versions: readonly string[]): string | null {
  if (!isAutomaticTagName(tag)) return null;
  return automaticTags(versions.filter((version) => tagsFor(version).includes(tag)))[tag] ?? null;
}
