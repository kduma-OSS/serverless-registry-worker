/**
 * The one way 0.5.0 read a Composer constraint that the current parser refuses. 0.5.0 turned a
 * prerelease label with a number above 2^53 - 1 (`beta9007199254740993`) into a plain text
 * identifier, so such a constraint parsed and compared as text; the current parser refuses the
 * number (an inexact comparison is never made).
 */

import { isUnsafeNumber } from "../../core/legacyRanges";
import { isValidRange } from "../../core/semver";

const LABEL_NUMBER_RE = /^([A-Za-z]+)(\d+)$/;

/** The token with the number of every `letters + digits` prerelease identifier made small. */
function shrinkToken(token: string): string {
  const m = /^([^-]*-)([0-9A-Za-z.-]*)(.*)$/.exec(token);
  if (m === null) return token;
  const [, head = "", pre = "", rest = ""] = m;
  const ids = pre.split(".").map((id) => {
    const parts = LABEL_NUMBER_RE.exec(id);
    return parts !== null && isUnsafeNumber(parts[2] ?? "") ? `${parts[1] ?? ""}1` : id;
  });
  return `${head}${ids.join(".")}${rest}`;
}

/**
 * Why 0.5.0 evaluated a stored Composer constraint differently from the current code, or
 * `null`: it has a prerelease label followed by a number above 2^53 - 1 and is valid otherwise
 * (a constraint that is broken some other way, or has a purely numeric identifier that large,
 * did not parse in 0.5.0 either).
 */
export function composerLegacyHazard(constraint: string): string | null {
  if (isValidRange(constraint, "composer")) return null;
  const shrunk = constraint.replace(/[^\s,|]+/g, shrinkToken);
  return shrunk !== constraint && isValidRange(shrunk, "composer")
    ? "a prerelease label has a number above 2^53 - 1, which 0.5.0 compared as text"
    : null;
}
