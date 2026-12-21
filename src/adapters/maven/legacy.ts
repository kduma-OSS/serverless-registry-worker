/**
 * Translation of 0.5.0 Maven grant constraints into the shared grant syntax (docs/spec.md,
 * "Grants"). A 0.5.0 range admitted every version inside its bounds, prereleases included, and
 * a plain version was a minimum. Maven prereleases can have an unrecognizable target, so `@pre`
 * can never be proven to reproduce the old set: it is never added, and every range is at best
 * `narrowed` (stable versions inside the bounds). A range that is unbounded on both sides
 * matches every version, but is never written as the literal `*`, which alone may delete a
 * whole package.
 */

import {
  combineAlternatives,
  equivalentAlternative,
  narrowedAlternative,
  unparsableTranslation,
  unsupportedAlternative,
  type LegacyAlternative,
} from "../../core/legacyRanges";
import type { LegacyVersionsTranslation } from "../types";
import {
  compareMavenVersions,
  isMavenPrerelease,
  isValidMavenVersion,
  mavenPrereleaseInfo,
  parseMavenRange,
  type MavenRange,
} from "./version";

type Restriction = Extract<MavenRange, { kind: "restrictions" }>["restrictions"][number];

const NARROWED = "prereleases inside the range are no longer included";

/** Why a bound cannot be a grant bound; `null` when it can. */
function badBound(version: string): string | null {
  if (!isValidMavenVersion(version)) return `the bound \`${version}\` is not a valid Maven version`;
  if (isMavenPrerelease(version) && mavenPrereleaseInfo(version) === null) {
    return `the prerelease bound \`${version}\` has no recognizable target version`;
  }
  return null;
}

function translateRestriction(r: Restriction): LegacyAlternative {
  if (r.lower === null && r.upper === null) {
    return unsupportedAlternative(
      "it matches every version; use the grant `*` if that is intended",
    );
  }
  const bad = [r.lower, r.upper]
    .flatMap((b) => (b === null ? [] : [badBound(b)]))
    .find((reason) => reason !== null);
  if (bad !== undefined && bad !== null) return unsupportedAlternative(bad);
  if (r.lower !== null && r.upper !== null) {
    const cmp = compareMavenVersions(r.lower, r.upper);
    // Equal bounds that are not both inclusive (`[1.0,1.0.0)`) contain no version.
    if (cmp === 0 && !(r.lowerInclusive && r.upperInclusive)) return equivalentAlternative();
    if (cmp === 0 && !isMavenPrerelease(r.lower)) {
      return equivalentAlternative(`>=${r.lower} <=${r.upper}`);
    }
  }
  const parts = [
    r.lower === null ? null : `${r.lowerInclusive ? ">=" : ">"}${r.lower}`,
    r.upper === null ? null : `${r.upperInclusive ? "<=" : "<"}${r.upper}`,
  ];
  return narrowedAlternative(NARROWED, parts.filter((p) => p !== null).join(" "));
}

/**
 * Translates a 0.5.0 Maven constraint: a plain version (a minimum) or a union of
 * restrictions (`[1.0,2.0)`, `(,1.0]`, `[1.0]`). Every restriction is translated on its own.
 */
export function translateMavenLegacy(constraint: string): LegacyVersionsTranslation {
  const range = parseMavenRange(constraint);
  if (range === null) return unparsableTranslation();
  if (range.kind === "minimum") {
    const bad = badBound(range.version);
    return combineAlternatives([
      bad === null
        ? narrowedAlternative(NARROWED, `>=${range.version}`)
        : unsupportedAlternative(bad),
    ]);
  }
  return combineAlternatives(range.restrictions.map(translateRestriction));
}
