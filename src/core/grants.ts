import { ADAPTERS } from "../adapters/index";
import { isEco, type Eco } from "../adapters/types";
import type { GrantRole } from "./auth";
import { ValidationError } from "./errors";
import {
  compileGrantVersions,
  describeGrantVersionsError,
  formatGrantVersions,
  isAllVersions,
  matchesGrantVersions,
  parseGrantVersions,
  type GrantVersions,
  type GrantVersionScheme,
} from "./grantVersions";

/** What a credential may install (`read`) or release (`publish`); docs/api.md 5.1. */
export interface Grant {
  eco: Eco;
  /** Exact package name, a trailing wildcard or an adapter-specific pattern. */
  package: string;
  /**
   * Version expression in the shared grant syntax (docs/api.md 5.1), stored in its canonical
   * form; `*` = all versions, prereleases included, except dev builds (only a `dev:<pattern>`
   * clause covers those).
   */
  versions: string;
  /**
   * For `read`: whether the grant also opens the package's dependencies in this registry
   * (docs/api.md 5.3). Absent means `true`; {@link validateGrant} and {@link normalizeGrant}
   * always set it. Accepted for every kind, meaningful only for `read`.
   */
  transitive?: boolean;
  /**
   * For `read` and the public grants: the package is granted as a dependency of other packages
   * (docs/api.md 5.1). It opens exactly what it says, but the panel's package lists leave the
   * package out and show it under the dependencies of the packages that need it. Stored only
   * when `true`.
   */
  dependency?: boolean;
}

/** Whether a grant opens dependencies transitively (absent = `true`). */
export function isTransitive(grant: Grant): boolean {
  return grant.transitive !== false;
}

/** A stored grant with `transitive` made explicit (`true` when it was absent). */
export function normalizeGrant(grant: Grant): Grant {
  return { ...grant, transitive: isTransitive(grant) };
}

/**
 * npm and Composer package names, NuGet ids and Swift package identifiers are
 * case-insensitive; cargo, generic and Maven names are compared as written.
 */
export function foldCase(eco: Eco | undefined, value: string): string {
  return eco === "npm" || eco === "composer" || eco === "nuget" || eco === "swift"
    ? value.toLowerCase()
    : value;
}

/** Shared by validation and matching so that a malformed pattern always grants nothing. */
function packageMatcher(pattern: string, eco?: Eco): ((name: string) => boolean) | null {
  if (pattern === "" || pattern.length > 214 || /\s/.test(pattern)) return null;
  if (pattern === "*") return () => true;
  const p = foldCase(eco, pattern);
  const star = p.indexOf("*");
  if (star === -1) return (name) => p === foldCase(eco, name);
  if (star !== p.length - 1) {
    return eco === undefined ? null : (ADAPTERS[eco].compileGrantPattern?.(pattern) ?? null);
  }
  const prefix = p.slice(0, -1);
  return (name) => {
    const n = foldCase(eco, name);
    return n.startsWith(prefix) && !n.slice(prefix.length).includes("/");
  };
}

/**
 * Whether a grant pattern matches a package name. `*` alone matches every package; otherwise
 * a trailing `*` matches any sequence of characters without `/`. Pass `eco` to use the
 * ecosystem's case folding and additional patterns (Maven subgroups).
 */
export function matchesPackage(pattern: string, name: string, eco?: Eco): boolean {
  return packageMatcher(pattern, eco)?.(name) ?? false;
}

/** A grant ready to be matched against many packages and versions. */
interface CompiledGrant {
  grant: Grant;
  matches: (name: string) => boolean;
  versions: GrantVersions;
}

/**
 * The grants of one ecosystem with their version expressions parsed once, for loops over many
 * versions (a listing, an index, a dependency graph). A grant whose `versions` does not parse
 * (stored data is validated on write, so this means damage) opens nothing.
 */
export interface CompiledGrants {
  /** Whether a grant covers the package and version (`version` as stored or as requested). */
  allows(name: string, version: string): boolean;
  /**
   * Whether a grant covers every version of the package: its `versions` is exactly `*`. This is
   * what deleting a whole package needs; `*` itself does not open the package's dev builds.
   */
  coversAll(name: string): boolean;
  /** Whether a grant covers the package, whatever the version. */
  packageGranted(name: string): boolean;
  /**
   * Whether the package is granted only as a dependency (docs/api.md 5.1): at least one grant
   * covers one of `versions`, and every grant that does is a dependency grant.
   */
  dependencyOnly(name: string, versions: readonly string[]): boolean;
}

/**
 * Parses the grants of `scheme.eco` once (grants of other ecosystems are ignored). The
 * expressions are evaluated by `matchesGrantVersions`; the ecosystem's native `satisfies` plays
 * no part in grants.
 */
export function compileGrants(
  grants: readonly Grant[],
  scheme: GrantVersionScheme,
): CompiledGrants {
  const eco = scheme.eco;
  const compiled: CompiledGrant[] = [];
  for (const grant of grants) {
    if (grant.eco !== eco) continue;
    const matches = packageMatcher(grant.package, eco);
    if (matches === null) continue;
    const versions = compileGrantVersions(grant.versions, scheme);
    if (versions !== null) compiled.push({ grant, matches, versions });
  }
  const byName = new Map<string, CompiledGrant[]>();
  const forPackage = (name: string): CompiledGrant[] => {
    let hit = byName.get(name);
    if (hit === undefined) {
      hit = compiled.filter((c) => c.matches(name));
      byName.set(name, hit);
    }
    return hit;
  };
  const covers = (c: CompiledGrant, version: string) =>
    matchesGrantVersions(c.versions, version, scheme);
  return {
    allows: (name, version) => forPackage(name).some((c) => covers(c, version)),
    coversAll: (name) => forPackage(name).some((c) => isAllVersions(c.versions)),
    packageGranted: (name) => forPackage(name).length > 0,
    dependencyOnly: (name, versions) => {
      const covering = forPackage(name).filter((c) => versions.some((v) => covers(c, v)));
      return covering.length > 0 && covering.every((c) => c.grant.dependency === true);
    },
  };
}

/**
 * Whether any grant of the ecosystem covers the package and version. A grant whose `versions`
 * is `*` covers every version, including prereleases, but no dev build: those are covered by a
 * `dev:<pattern>` clause only. For loops over many versions use
 * {@link compileGrants}.
 */
export function isAllowed(
  grants: readonly Grant[],
  eco: Eco,
  name: string,
  version: string,
  scheme: GrantVersionScheme,
): boolean {
  return eco === scheme.eco && compileGrants(grants, scheme).allows(name, version);
}

/**
 * Whether a grant of the ecosystem covers every version of the package (its `versions` is
 * exactly `*`, or blank). A narrower expression, a union of intervals included, is not enough:
 * it would not cover versions published later.
 */
export function coversAllVersions(
  grants: readonly Grant[],
  eco: Eco,
  name: string,
  scheme: GrantVersionScheme,
): boolean {
  return eco === scheme.eco && compileGrants(grants, scheme).coversAll(name);
}

/** Whether any grant of the ecosystem covers the package, whatever the version. */
export function isPackageAllowed(grants: readonly Grant[], eco: Eco, name: string): boolean {
  return grants.some((g) => g.eco === eco && matchesPackage(g.package, name, eco));
}

/** The distinct package patterns granted for an ecosystem, in grant order. */
export function allowedPackages(grants: readonly Grant[], eco: Eco): string[] {
  return [...new Set(grants.filter((g) => g.eco === eco).map((g) => g.package))];
}

/** Without an ecosystem, only the original 0.5.0 pattern grammar applies. */
export function isValidPackagePattern(pattern: string, eco?: Eco): boolean {
  return packageMatcher(pattern, eco) !== null;
}

/**
 * Validates one grant from a request body; throws `400 invalid_request`. `versions` (default
 * `*`; blank means `*`) is parsed in the shared grant syntax for the grant's ecosystem, enabled
 * or not, and returned in its canonical text. An invalid expression is reported with the clause
 * number, the reason and an example (`details`: `clause`, `reason`, `example`).
 */
export function validateGrant(value: unknown): Grant {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ValidationError("invalid_request", "A grant must be an object.");
  }
  const {
    eco,
    package: pkg,
    versions = "*",
    transitive = true,
    dependency = false,
  } = value as Record<string, unknown>;
  if (!isEco(eco)) {
    throw new ValidationError(
      "invalid_request",
      "Grant `eco` must be composer, npm, cargo, generic, nuget, swift or maven.",
    );
  }
  if (typeof pkg !== "string" || !isValidPackagePattern(pkg, eco)) {
    throw new ValidationError(
      "invalid_request",
      "Grant `package` must be a package name or a valid wildcard pattern for the ecosystem.",
    );
  }
  if (typeof versions !== "string") {
    throw new ValidationError("invalid_request", "Grant `versions` must be a string.");
  }
  const parsed = parseGrantVersions(versions, ADAPTERS[eco]);
  if (!parsed.ok) {
    const { clause, reason, example } = parsed.error;
    throw new ValidationError("invalid_request", describeGrantVersionsError(parsed.error), {
      clause,
      reason,
      example,
    });
  }
  if (typeof transitive !== "boolean") {
    throw new ValidationError("invalid_request", "Grant `transitive` must be a boolean.");
  }
  if (typeof dependency !== "boolean") {
    throw new ValidationError("invalid_request", "Grant `dependency` must be a boolean.");
  }
  return {
    eco,
    package: pkg,
    versions: formatGrantVersions(parsed.value),
    transitive,
    ...(dependency ? { dependency: true } : {}),
  };
}

/**
 * Whether the package is granted only as a dependency (docs/api.md 5.1): at least one grant
 * covers one of `versions`, and every grant that does is a dependency grant.
 */
export function isDependencyOnly(
  grants: readonly Grant[],
  eco: Eco,
  name: string,
  versions: readonly string[],
  scheme: GrantVersionScheme,
): boolean {
  return eco === scheme.eco && compileGrants(grants, scheme).dependencyOnly(name, versions);
}

/**
 * Validates a list of grants from a request body; throws `400 invalid_request`. A grant with an
 * invalid `versions` is named by its 1-based position, ecosystem and package (and the `role`
 * list it belongs to, when given): "`publish` grant 2 (npm:@acme/sdk): Grant `versions` is
 * invalid: …", with `details` `role`, `grant`, `clause`, `reason` and `example`.
 */
export function validateGrants(value: unknown, role?: GrantRole): Grant[] {
  if (!Array.isArray(value)) {
    throw new ValidationError("invalid_request", "`grants` must be an array.");
  }
  return value.map((grant, index) => {
    try {
      return validateGrant(grant);
    } catch (error) {
      if (!(error instanceof ValidationError) || error.details?.reason === undefined) throw error;
      const { eco, package: pkg } = grant as Record<string, unknown>;
      const label = role === undefined ? "Grant" : `\`${role}\` grant`;
      throw new ValidationError(
        "invalid_request",
        `${label} ${index + 1} (\`${String(eco)}:${String(pkg)}\`): ${error.message}`,
        { ...(role === undefined ? {} : { role }), grant: index + 1, ...error.details },
      );
    }
  });
}

/**
 * Parses the CLI shorthand `eco:package[:versions[:transitive]][:dependency]`. The adapter
 * locates the end of a package that can itself contain a colon. The versions may contain colons
 * (`dev:main`); the flags are read from the end, and no valid expression ends like one: `true`,
 * `false` and `dependency` are reserved names, not dev channels. Throws `400 invalid_request`
 * when invalid.
 */
export function parseGrantShorthand(shorthand: string): Grant {
  const first = shorthand.indexOf(":");
  if (first === -1) {
    throw new ValidationError(
      "invalid_request",
      "A grant must look like eco:package[:versions[:transitive]].",
    );
  }
  const eco = shorthand.slice(0, first);
  const rest = shorthand.slice(first + 1);
  const packageEnd = isEco(eco) ? ADAPTERS[eco].grantPackageEnd : undefined;
  const end = packageEnd?.(rest) ?? rest.indexOf(":");
  const pkg = end === -1 ? rest : rest.slice(0, end);
  let versions = end === -1 ? "*" : rest.slice(end + 1);
  let transitive = true;
  let dependency = false;
  const marker = /(?:^|:)dependency$/.exec(versions);
  if (marker !== null) {
    dependency = true;
    versions = versions.slice(0, marker.index);
  }
  const suffix = /:(true|false)$/.exec(versions);
  if (suffix !== null) {
    transitive = suffix[1] === "true";
    versions = versions.slice(0, suffix.index);
  }
  return validateGrant({ eco, package: pkg, versions, transitive, dependency });
}
