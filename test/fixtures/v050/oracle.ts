/**
 * The 0.5.0 evaluation of a grant's `versions` constraint, built only from the frozen copies of
 * the v0.5.0 code in this directory (the ecosystem adapters' `satisfies` and `validateRange` of
 * 0.5.0 were these calls, and `isAllowed` of 0.5.0 bypassed them for `*` and a blank value).
 * Stored versions are validated with the current adapters: their validators did not change.
 */

import type { Eco } from "../../../src/adapters/types";
import { isValidMavenRange, satisfiesMavenRange } from "./maven-version";
import { isValidNuGetRange, satisfiesNuGetRange } from "./nuget-version";
import { isValidRange, satisfies, type Dialect } from "./semver";

const DIALECTS: Readonly<Record<Exclude<Eco, "nuget" | "maven">, Dialect>> = {
  npm: "npm",
  generic: "npm",
  swift: "npm",
  cargo: "cargo",
  composer: "composer",
};

/** Whether 0.5.0 accepted the constraint as a grant's `versions`. */
export function v050ValidRange(eco: Eco, constraint: string): boolean {
  if (eco === "nuget") return isValidNuGetRange(constraint);
  if (eco === "maven") return isValidMavenRange(constraint);
  return isValidRange(constraint, DIALECTS[eco]);
}

/** Whether 0.5.0 allowed `version` under the grant constraint (`*` and blank allow every). */
export function v050Allows(eco: Eco, version: string, constraint: string): boolean {
  const trimmed = constraint.trim();
  if (trimmed === "" || trimmed === "*") return true;
  if (eco === "nuget") return satisfiesNuGetRange(version, constraint);
  if (eco === "maven") return satisfiesMavenRange(version, constraint);
  return satisfies(version, constraint, DIALECTS[eco]);
}
