/**
 * Grant analysis for the people who edit a credential's grants (docs/api.md 5.1, 5.3): what
 * each grant matches in the registry, what the effective `read` access reaches (explicit grants
 * and the transitive closure), and cheap warnings that never block saving. The caller loads the
 * dependency graphs of the ecosystems involved and reads the yanked flags; this module touches
 * neither R2 nor KV, so everything but {@link GrantCheckInput.isYanked} is pure.
 */

import { validateRange } from "../adapters/index";
import type { Adapter, Eco } from "../adapters/types";
import { emptyGrants, GRANT_ROLES, type GrantRole } from "./auth";
import {
  closureOf,
  transitiveSources,
  walkDependencies,
  type AccessIdentity,
  type Closure,
  type DependencyGraph,
  type VersionRef,
} from "./closure";
import { ValidationError } from "./errors";
import {
  isAllowed,
  isDependencyOnly,
  isTransitive,
  matchesPackage,
  validateGrants,
  type Grant,
} from "./grants";

/** How many {@link GrantCheckInput.isYanked} calls one check may make by default. */
export const YANK_CHECK_BUDGET = 20;

/** Whether a stored version is yanked; the caller reads its manifest. */
export type IsYanked = (eco: Eco, name: string, version: string) => Promise<boolean>;

/** What {@link checkGrants} analyses. */
export interface GrantCheckInput {
  /** The role the grants belong to; the dependency analysis runs only for `read`. */
  role: GrantRole;
  /** The grants being edited, already validated. */
  grants: readonly Grant[];
  /**
   * Public grants that count as explicit `read` grants (`include_public`, docs/api.md 2.4);
   * default none. They are not checked themselves.
   */
  publicGrants?: readonly Grant[];
  /**
   * The dependency graphs of the enabled ecosystems that the grants (and the public grants)
   * name. A grant of an ecosystem without a graph is treated as naming a disabled ecosystem.
   */
  graphs: ReadonlyMap<Eco, DependencyGraph>;
  /** Reads the yanked flag of one version, for the `all_yanked` warning. */
  isYanked: IsYanked;
  /** At most this many {@link isYanked} calls; default {@link YANK_CHECK_BUDGET}. */
  yankBudget?: number;
}

/** What one grant covers explicitly in its ecosystem's graph. */
export interface GrantMatch {
  /** Packages of the registry whose name the grant's pattern matches. */
  packages: number;
  /** Stored versions (yanked included) of those packages that the grant covers. */
  versions: number;
}

/** A package the effective `read` access reaches. */
export interface EffectivePackage {
  eco: Eco;
  /** The name as stored in the dependency graph. */
  name: string;
  /** Every stored version of the package, yanked included. */
  versions: number;
  /** Versions an explicit grant (a public one included) covers. */
  explicit: number;
  /** Versions reached only through the closure of transitive grants (docs/api.md 5.3). */
  transitive: number;
  /**
   * The explicitly granted packages whose transitively granted versions lead, through their
   * dependencies, to the versions counted in {@link transitive}; sorted. `[]` when
   * {@link transitive} is `0`.
   */
  via: string[];
  /** Only dependency grants cover the package explicitly (docs/api.md 5.1). */
  dependency: boolean;
}

/** The warnings, in the order {@link checkGrants} sorts them. */
export const GRANT_WARNING_CODES = [
  "ecosystem_disabled",
  "no_match",
  "not_transitive",
  "unsatisfiable",
  "all_yanked",
] as const;

export type GrantWarningCode = (typeof GRANT_WARNING_CODES)[number];

/** A non-blocking remark about the grants. */
export interface GrantWarning {
  code: GrantWarningCode;
  /** The index of the input grant it is about, for the warnings about one grant. */
  grant?: number;
  eco: Eco;
  /** The grant's package pattern, or the dependency the warning is about. */
  package: string;
  /** The constraint at fault: the grant's `versions`, or a declared dependency constraint. */
  constraint?: string;
  /** The packages whose versions declare the dependency, sorted. */
  requiredBy?: string[];
  /** Short human text; names packages and constraints only. */
  message: string;
}

/** The result of {@link checkGrants}; JSON-serialisable. */
export interface GrantCheck {
  /** One entry per input grant, in order. */
  grants: GrantMatch[];
  /** For `read`: the packages the effective access reaches, by ecosystem and name. */
  packages: EffectivePackage[];
  warnings: GrantWarning[];
  /** The yank budget ran out before every dependency was checked for `all_yanked`. */
  yankCheckIncomplete: boolean;
}

function byteOrder(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** `*` (or an empty constraint) means every version, as grants read it. */
function allVersions(constraint: string): boolean {
  const c = constraint.trim();
  return c === "*" || c === "";
}

/** Whether the adapter can evaluate a declared constraint; one it cannot opens nothing (5.3). */
function evaluable(adapter: Adapter, constraint: string): boolean {
  return allVersions(constraint) || adapter.validateRange(constraint.trim());
}

/** The stored versions of a package that satisfy a declared constraint, as the closure reads it. */
function admitted(graph: DependencyGraph, name: string, constraint: string): string[] {
  return graph.versions(name).filter((v) => graph.adapter.satisfies(v, constraint));
}

/** A list of package names for a message. */
function names(list: readonly string[]): string {
  return list.join(", ");
}

/** What one grant covers explicitly in the graph of its ecosystem. */
export function grantMatch(graph: DependencyGraph, grant: Grant): GrantMatch {
  const { adapter } = graph;
  let packages = 0;
  let versions = 0;
  for (const name of Object.keys(graph.graph)) {
    if (!matchesPackage(grant.package, name, adapter.eco)) continue;
    packages += 1;
    versions += graph
      .versions(name)
      .filter((v) => isAllowed([grant], adapter.eco, name, v, adapter.satisfies)).length;
  }
  return { packages, versions };
}

/** The `ecosystem_disabled` or `no_match` warning of one grant, if any. */
function matchWarning(grant: Grant, index: number, match: GrantMatch | null): GrantWarning | null {
  const { eco, package: pkg } = grant;
  if (match === null) {
    return {
      code: "ecosystem_disabled",
      grant: index,
      eco,
      package: pkg,
      message: `The ${eco} ecosystem is not enabled; the grant takes effect once it is.`,
    };
  }
  if (match.packages === 0) {
    return {
      code: "no_match",
      grant: index,
      eco,
      package: pkg,
      message: `No ${eco} package matches ${pkg}.`,
    };
  }
  if (match.versions === 0) {
    return {
      code: "no_match",
      grant: index,
      eco,
      package: pkg,
      constraint: grant.versions,
      message: `The constraint ${grant.versions} matches no stored version of ${pkg}.`,
    };
  }
  return null;
}

/** What the effective `read` grants reach in one ecosystem. */
interface Reach {
  graph: DependencyGraph;
  /** The effective `read` grants of the ecosystem. */
  grants: Grant[];
  identity: AccessIdentity;
  closure: Closure;
  /** Whether an explicit grant covers the version. */
  explicit(name: string, version: string): boolean;
  /** Whether the version is reachable at all: explicitly or through the closure. */
  reachable(name: string, version: string): boolean;
}

function reachOf(graph: DependencyGraph, effective: readonly Grant[]): Reach {
  const { adapter } = graph;
  const grants = effective.filter((g) => g.eco === adapter.eco);
  const identity: AccessIdentity = {
    project: "",
    roles: ["read"],
    grants: { ...emptyGrants(), read: grants },
  };
  const closure = closureOf(graph, identity);
  const explicit = (name: string, version: string) =>
    isAllowed(grants, adapter.eco, name, version, adapter.satisfies);
  return {
    graph,
    grants,
    identity,
    closure,
    explicit,
    reachable: (name, version) =>
      explicit(name, version) || (closure.get(name)?.has(version) ?? false),
  };
}

/**
 * The packages of one ecosystem the effective grants reach, sorted by name. `via` takes one
 * walk per explicitly granted package whose versions open dependencies, as the public
 * dependencies of docs/api.md 6.24 do.
 */
function effectivePackages(reach: Reach): EffectivePackage[] {
  const { graph, closure } = reach;
  const eco = graph.adapter.eco;
  const all = Object.keys(graph.graph).sort(byteOrder);
  // The versions of each package that only the closure reaches.
  const transitiveOnly = new Map<string, Set<string>>();
  for (const [name, versions] of closure) {
    const only = [...versions].filter((v) => !reach.explicit(name, v));
    if (only.length > 0) transitiveOnly.set(name, new Set(only));
  }
  const via = new Map<string, Set<string>>();
  for (const source of all) {
    const sources = transitiveSources(graph, reach.identity, source);
    if (sources.length === 0) continue;
    for (const [name, entry] of walkDependencies(graph, sources)) {
      const only = transitiveOnly.get(name);
      if (name === source || only === undefined) continue;
      if (![...entry.versions].some((v) => only.has(v))) continue;
      let by = via.get(name);
      if (by === undefined) via.set(name, (by = new Set()));
      by.add(source);
    }
  }
  return all.flatMap((name) => {
    const versions = graph.versions(name);
    const explicit = versions.filter((v) => reach.explicit(name, v)).length;
    const transitive = transitiveOnly.get(name)?.size ?? 0;
    if (explicit === 0 && transitive === 0) return [];
    return [
      {
        eco,
        name,
        versions: versions.length,
        explicit,
        transitive,
        via: transitive > 0 ? [...(via.get(name) ?? [])].sort(byteOrder) : [],
        dependency: isDependencyOnly(reach.grants, eco, name, versions, graph.adapter.satisfies),
      },
    ];
  });
}

/** One declared dependency constraint, with the packages that declare it. */
interface Edge {
  eco: Eco;
  /** The dependency, as stored. */
  target: string;
  constraint: string;
  requiredBy: Set<string>;
  /** The stored versions of the dependency the constraint admits. */
  satisfying: string[];
}

/**
 * Collects the evaluable dependencies on packages of the registry that the given versions
 * declare, one edge per dependency and constraint. Each constraint is kept on its own (the
 * closure's walk only keeps their union).
 */
function collectEdges(
  graph: DependencyGraph,
  versions: readonly VersionRef[],
  keep: (target: string, constraint: string, satisfying: readonly string[]) => boolean = () => true,
): Edge[] {
  const edges = new Map<string, Edge>();
  const dropped = new Set<string>();
  for (const { name, version } of versions) {
    for (const dep of graph.dependencies(name, version)) {
      const target = graph.resolve(dep.name);
      if (target === null || !evaluable(graph.adapter, dep.constraint)) continue;
      const key = `${target}\u0000${dep.constraint}`;
      if (dropped.has(key)) continue;
      let edge = edges.get(key);
      if (edge === undefined) {
        const satisfying = admitted(graph, target, dep.constraint);
        if (!keep(target, dep.constraint, satisfying)) {
          dropped.add(key);
          continue;
        }
        edge = {
          eco: graph.adapter.eco,
          target,
          constraint: dep.constraint,
          requiredBy: new Set(),
          satisfying,
        };
        edges.set(key, edge);
      }
      edge.requiredBy.add(name);
    }
  }
  return [...edges.values()];
}

function sortedNames(set: ReadonlySet<string>): string[] {
  return [...set].sort(byteOrder);
}

/** Every version of the ecosystem that `include` selects. */
function versionsWhere(
  graph: DependencyGraph,
  include: (name: string, version: string) => boolean,
): VersionRef[] {
  return Object.keys(graph.graph).flatMap((name) =>
    graph
      .versions(name)
      .filter((version) => include(name, version))
      .map((version) => ({ name, version })),
  );
}

/**
 * `not_transitive` warnings of one non-transitive grant: direct dependencies of the versions it
 * covers that admit stored versions, none of which the effective access reaches.
 */
function notTransitiveWarnings(reach: Reach, grant: Grant, index: number): GrantWarning[] {
  const { graph } = reach;
  const { adapter } = graph;
  const covered = versionsWhere(
    graph,
    (name, version) =>
      matchesPackage(grant.package, name, adapter.eco) &&
      isAllowed([grant], adapter.eco, name, version, adapter.satisfies),
  );
  const edges = collectEdges(
    graph,
    covered,
    (target, _constraint, satisfying) =>
      satisfying.length > 0 && !satisfying.some((v) => reach.reachable(target, v)),
  );
  return edges.map((edge) => {
    const requiredBy = sortedNames(edge.requiredBy);
    return {
      code: "not_transitive",
      grant: index,
      eco: edge.eco,
      package: edge.target,
      constraint: edge.constraint,
      requiredBy,
      message:
        `${names(requiredBy)} depends on ${edge.target} ${edge.constraint}, which no grant ` +
        `opens: this grant is not transitive.`,
    };
  });
}

/** The edges of every version the effective access reaches in one ecosystem. */
function reachableEdges(reach: Reach): Edge[] {
  return collectEdges(reach.graph, versionsWhere(reach.graph, reach.reachable));
}

function unsatisfiableWarning(edge: Edge): GrantWarning {
  const requiredBy = sortedNames(edge.requiredBy);
  return {
    code: "unsatisfiable",
    eco: edge.eco,
    package: edge.target,
    constraint: edge.constraint,
    requiredBy,
    message: `No stored version of ${edge.target} satisfies ${edge.constraint}, required by ${names(requiredBy)}.`,
  };
}

function allYankedWarning(edge: Edge): GrantWarning {
  const requiredBy = sortedNames(edge.requiredBy);
  return {
    code: "all_yanked",
    eco: edge.eco,
    package: edge.target,
    constraint: edge.constraint,
    requiredBy,
    message: `Every version of ${edge.target} that satisfies ${edge.constraint} is yanked, required by ${names(requiredBy)}.`,
  };
}

function compareEdges(a: Edge, b: Edge): number {
  return (
    byteOrder(a.eco, b.eco) ||
    byteOrder(a.target, b.target) ||
    byteOrder(a.constraint, b.constraint)
  );
}

/**
 * `all_yanked` warnings: for each edge in order, its satisfying versions highest first until
 * one is not yanked. Stops, incomplete, when the budget runs out; a result is never guessed.
 */
async function yankWarnings(
  edges: readonly Edge[],
  graphs: ReadonlyMap<Eco, DependencyGraph>,
  isYanked: IsYanked,
  budget: number,
): Promise<{ warnings: GrantWarning[]; incomplete: boolean }> {
  const warnings: GrantWarning[] = [];
  const known = new Map<string, boolean>();
  let left = budget;
  for (const edge of [...edges].sort(compareEdges)) {
    const adapter = graphs.get(edge.eco)?.adapter;
    if (adapter === undefined) continue;
    const highestFirst = [...edge.satisfying].sort((a, b) => adapter.compareVersions(b, a));
    let allYanked = true;
    for (const version of highestFirst) {
      const key = `${edge.eco}\u0000${edge.target}\u0000${version}`;
      let yanked = known.get(key);
      if (yanked === undefined) {
        if (left <= 0) return { warnings, incomplete: true };
        left -= 1;
        yanked = await isYanked(edge.eco, edge.target, version);
        known.set(key, yanked);
      }
      if (!yanked) {
        allYanked = false;
        break;
      }
    }
    if (allYanked) warnings.push(allYankedWarning(edge));
  }
  return { warnings, incomplete: false };
}

function compareWarnings(a: GrantWarning, b: GrantWarning): number {
  return (
    GRANT_WARNING_CODES.indexOf(a.code) - GRANT_WARNING_CODES.indexOf(b.code) ||
    byteOrder(a.eco, b.eco) ||
    byteOrder(a.package, b.package) ||
    byteOrder(a.constraint ?? "", b.constraint ?? "") ||
    (a.grant ?? -1) - (b.grant ?? -1)
  );
}

/**
 * Analyses a list of grants of one role: what each grant matches, and for `read` what the
 * effective access (the grants and {@link GrantCheckInput.publicGrants}) reaches explicitly and
 * transitively (docs/api.md 5.3), with non-blocking warnings: `ecosystem_disabled`, `no_match`,
 * and for `read` `not_transitive`, `unsatisfiable` and `all_yanked`. Dependencies on packages
 * outside this registry are ignored, as are constraints the adapter cannot evaluate.
 */
export async function checkGrants(input: GrantCheckInput): Promise<GrantCheck> {
  const { role, grants, graphs } = input;
  const matches = grants.map((g) => {
    const graph = graphs.get(g.eco);
    return graph === undefined ? null : grantMatch(graph, g);
  });
  const warnings = grants.flatMap((g, i) => matchWarning(g, i, matches[i] ?? null) ?? []);
  const result: GrantCheck = {
    grants: matches.map((m) => m ?? { packages: 0, versions: 0 }),
    packages: [],
    warnings,
    yankCheckIncomplete: false,
  };
  if (role !== "read") {
    result.warnings.sort(compareWarnings);
    return result;
  }

  const effective = [...grants, ...(input.publicGrants ?? [])];
  const reaches = new Map(
    [...graphs.entries()]
      .sort(([a], [b]) => byteOrder(a, b))
      .map(([eco, graph]) => [eco, reachOf(graph, effective)]),
  );
  const pending: Edge[] = [];
  for (const reach of reaches.values()) {
    result.packages.push(...effectivePackages(reach));
    for (const edge of reachableEdges(reach)) {
      if (edge.satisfying.length === 0) warnings.push(unsatisfiableWarning(edge));
      else pending.push(edge);
    }
  }
  grants.forEach((g, i) => {
    const reach = reaches.get(g.eco);
    if (reach !== undefined && !isTransitive(g)) {
      warnings.push(...notTransitiveWarnings(reach, g, i));
    }
  });
  const yanks = await yankWarnings(
    pending,
    graphs,
    input.isYanked,
    input.yankBudget ?? YANK_CHECK_BUDGET,
  );
  warnings.push(...yanks.warnings);
  result.yankCheckIncomplete = yanks.incomplete;
  result.warnings.sort(compareWarnings);
  return result;
}

/** What `POST /api/v1/grants/check` asks for (docs/api.md 6.31). */
export interface GrantCheckRequest {
  role: GrantRole;
  grants: Grant[];
  /** Count the public grants as explicit `read` grants; meaningful only for `read`. */
  includePublic: boolean;
}

const CHECK_FIELDS = new Set(["grants", "role", "include_public"]);

/**
 * Validates the body of `POST /api/v1/grants/check`: `grants` (required, validated like a
 * credential's), `role` (default `read`) and `include_public` (default `false`). Throws
 * `400 invalid_request`, naming an unknown field.
 */
export function parseGrantCheckBody(body: Record<string, unknown>): GrantCheckRequest {
  for (const key of Object.keys(body)) {
    if (!CHECK_FIELDS.has(key)) {
      throw new ValidationError("invalid_request", `Unknown field \`${key}\`.`);
    }
  }
  if (body.grants === undefined) {
    throw new ValidationError("invalid_request", "`grants` is required.");
  }
  const grants = validateGrants(body.grants, validateRange);
  const role = body.role === undefined ? "read" : body.role;
  if (!GRANT_ROLES.includes(role as GrantRole)) {
    throw new ValidationError(
      "invalid_request",
      "`role` must be one of read, publish, yank and delete.",
    );
  }
  const includePublic = body.include_public === undefined ? false : body.include_public;
  if (typeof includePublic !== "boolean") {
    throw new ValidationError("invalid_request", "`include_public` must be a boolean.");
  }
  return { role: role as GrantRole, grants, includePublic };
}
