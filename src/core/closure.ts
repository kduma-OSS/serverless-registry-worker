/**
 * Transitive access (docs/api.md 5.3, `grants.transitive` in docs/spec.md): a `read` grant
 * also opens the versions of the packages its versions depend on, as declared in their
 * manifests, as long as those packages are in this registry. The closure is computed from the
 * ecosystem's dependency graph `_meta/deps/<eco>.json` (one R2 read; the adapter's `satisfies`
 * evaluates the dependency constraints of the manifests, while the grants themselves are
 * evaluated in the shared grant syntax) and cached per credential in the Cache API under
 * {@link closureCacheUrl} for 60 seconds. Nothing is written to KV and nothing is invalidated;
 * the key holds a digest of the grants it was computed from, so a changed grant starts a new
 * entry, and publications show in transitive access once the cached entry expires.
 */

import type { Adapter, Dependency, Eco } from "../adapters/types";
import type { Env } from "../env";
import { hasRole, type Identity } from "./auth";
import {
  compileGrants,
  foldCase,
  isAllowed,
  isTransitive,
  type CompiledGrants,
  type Grant,
} from "./grants";
import { SCHEMA_VERSION } from "../version";
import { constraintList, readDepsGraph, type DepsGraph } from "./storage";

export type ClosureEnv = Pick<Env, "R2_BUCKET">;

/**
 * What access is computed from: the project (the closure cache key), the roles and the grants.
 * A credential's {@link Identity} is one; so is the anonymous identity of public access, which
 * has no credential record (docs/spec.md, Public access).
 */
export type AccessIdentity = Pick<Identity, "project" | "roles" | "grants">;

/** Versions reachable transitively, by package name (as keyed in the dependency graph). */
export type Closure = Map<string, Set<string>>;

/** Lifetime of a cached closure in the Cache API, in seconds (`Cache-Control: max-age`). */
export const CLOSURE_TTL_SECONDS = 60;

/**
 * Synthetic URL under which the closure of one credential in one ecosystem is kept in the Cache
 * API (`caches.default`); it is never fetched. The cache is per data centre and needs no KV
 * write. The key carries the schema version (a closure computed from grants of another syntax
 * is never served) and `grantsHash`, the digest of the transitive grants it was computed from
 * ({@link closureGrantsHash}), so an edited grant never serves a stale closure.
 */
export function closureCacheUrl(eco: Eco, project: string, grantsHash: string): string {
  return `https://cache.internal/closure/v${SCHEMA_VERSION}/${eco}/${encodeURIComponent(project)}/${grantsHash}`;
}

/**
 * The first 32 hex characters of the SHA-256 of the canonical JSON of the transitive `read`
 * grants of `eco` the closure is computed from (the identity's grants as they reach
 * {@link computeClosure}, `include_public` merging included): package and `versions` of each,
 * sorted and without repeats.
 */
export async function closureGrantsHash(identity: AccessIdentity, eco: Eco): Promise<string> {
  const entries = new Set(
    transitiveGrants(identity, eco).map((g) => JSON.stringify([g.package, g.versions])),
  );
  const canonical = `[${[...entries].sort().join(",")}]`;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  return [...new Uint8Array(digest)]
    .slice(0, 16)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** The part of the Cache API the closure cache uses. */
export type ClosureCache = Pick<Cache, "match" | "put">;

/** Injectable cache for tests. */
export interface ClosureOptions {
  /** Where closures are cached; `caches.default` when omitted. */
  cache?: ClosureCache;
  /** Skip the cached closure (the fresh one is cached again). */
  fresh?: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The grants of an ecosystem that open dependencies. */
function transitiveGrants(identity: AccessIdentity, eco: Eco): Grant[] {
  return identity.grants.read.filter((g) => g.eco === eco && isTransitive(g));
}

/** Whether a closure is ever computed for the identity in the ecosystem. */
export function needsClosure(identity: AccessIdentity, eco: Eco): boolean {
  return hasRole(identity, "read") && transitiveGrants(identity, eco).length > 0;
}

/** The dependency graph of one ecosystem (`_meta/deps/<eco>.json`) with name resolution. */
export class DependencyGraph {
  private readonly byFolded: Map<string, string>;
  /** The answers of {@link admitted}, by package and constraint; the graph never changes. */
  private readonly admittedBy = new Map<string, Map<string, readonly string[]>>();

  constructor(
    readonly adapter: Adapter,
    readonly graph: DepsGraph,
  ) {
    this.byFolded = new Map(Object.keys(graph).map((name) => [foldCase(adapter.eco, name), name]));
  }

  /** Reads `_meta/deps/<eco>.json` and returns the graph of one ecosystem. */
  static async load(env: ClosureEnv, adapter: Adapter): Promise<DependencyGraph> {
    return new DependencyGraph(adapter, await readDepsGraph(env, adapter.eco));
  }

  /** The registry's name of a dependency, or `null` when the package is not in the registry. */
  resolve(name: string): string | null {
    return this.byFolded.get(foldCase(this.adapter.eco, name)) ?? null;
  }

  /** Every stored version of a package (yanked included); `[]` for an unknown package. */
  versions(name: string): string[] {
    return Object.keys(this.graph[name] ?? {});
  }

  /**
   * The stored versions of a package that satisfy a declared constraint; none when the adapter
   * cannot evaluate it. Remembered, because many versions declare the same few constraints and
   * a walk (or one walk per package) asks for them again and again.
   */
  admitted(name: string, constraint: string): readonly string[] {
    let byConstraint = this.admittedBy.get(name);
    if (byConstraint === undefined) this.admittedBy.set(name, (byConstraint = new Map()));
    let versions = byConstraint.get(constraint);
    if (versions === undefined) {
      versions = this.versions(name).filter((v) => this.adapter.satisfies(v, constraint));
      byConstraint.set(constraint, versions);
    }
    return versions;
  }

  /** The dependencies one version declares, one entry per declared constraint. */
  dependencies(name: string, version: string): Dependency[] {
    const deps = this.graph[name]?.[version] ?? {};
    return Object.entries(deps).flatMap(([dep, constraint]) =>
      constraintList(constraint).map((c) => ({ name: dep, constraint: c })),
    );
  }
}

/** One version of a package. */
export interface VersionRef {
  name: string;
  version: string;
}

/** What a walk reached in one package. */
export interface Reached {
  /** The distinct constraints, as written, of the dependencies that point at the package. */
  constraints: string[];
  /** The versions of the package the constraints admit. */
  versions: Set<string>;
}

function versionKey(v: VersionRef): string {
  return `${v.name}\u0000${v.version}`;
}

/**
 * Follows the dependencies of `sources` depth-first: every dependency on a package of the
 * registry admits the versions that satisfy its constraint (an unparsable constraint admits
 * none), and the admitted versions are followed in turn. Yanked versions take part like any
 * other; each version is visited once, so cycles end. The sources themselves are only part of
 * the result when a dependency leads back to them.
 */
export function walkDependencies(
  graph: DependencyGraph,
  sources: readonly VersionRef[],
): Map<string, Reached> {
  const reached = new Map<string, Reached>();
  const visited = new Set(sources.map(versionKey));
  const stack = [...sources];
  for (let v = stack.pop(); v !== undefined; v = stack.pop()) {
    for (const dep of graph.dependencies(v.name, v.version)) {
      const target = graph.resolve(dep.name);
      if (target === null) continue;
      let entry = reached.get(target);
      if (entry === undefined) {
        entry = { constraints: [], versions: new Set() };
        reached.set(target, entry);
      }
      // The same constraint again admits the same versions, which are already on their way.
      if (entry.constraints.includes(dep.constraint)) continue;
      entry.constraints.push(dep.constraint);
      for (const version of graph.admitted(target, dep.constraint)) {
        entry.versions.add(version);
        const candidate = { name: target, version };
        const key = versionKey(candidate);
        if (!visited.has(key)) {
          visited.add(key);
          stack.push(candidate);
        }
      }
    }
  }
  return reached;
}

/**
 * The versions of a package that open dependencies: those covered by the identity's
 * transitive grants of the ecosystem.
 */
export function transitiveSources(
  graph: DependencyGraph,
  identity: AccessIdentity,
  name: string,
  compiled: CompiledGrants = compileTransitive(graph, identity),
): VersionRef[] {
  if (!compiled.packageGranted(name)) return [];
  return graph
    .versions(name)
    .filter((version) => compiled.allows(name, version))
    .map((version) => ({ name, version }));
}

/** The identity's transitive grants of the graph's ecosystem, parsed once for a loop over packages. */
export function compileTransitive(
  graph: DependencyGraph,
  identity: AccessIdentity,
): CompiledGrants {
  return compileGrants(transitiveGrants(identity, graph.adapter.eco), graph.adapter);
}

/** The closure of the identity's transitive grants over a loaded graph, without any cache. */
export function closureOf(graph: DependencyGraph, identity: AccessIdentity): Closure {
  const compiled = compileTransitive(graph, identity);
  const sources = Object.keys(graph.graph).flatMap((name) =>
    transitiveSources(graph, identity, name, compiled),
  );
  const closure: Closure = new Map();
  for (const [name, entry] of walkDependencies(graph, sources)) {
    if (entry.versions.size > 0) closure.set(name, entry.versions);
  }
  return closure;
}

/** The cached closure, or `null` when it is missing or malformed (or the cache fails). */
async function readCached(cache: ClosureCache, url: string): Promise<Closure | null> {
  try {
    const response = await cache.match(url);
    if (response === undefined) return null;
    const value: unknown = await response.json();
    if (!isRecord(value) || !isRecord(value.packages)) return null;
    const closure: Closure = new Map();
    for (const [name, versions] of Object.entries(value.packages)) {
      if (!Array.isArray(versions) || !versions.every((v) => typeof v === "string")) return null;
      closure.set(name, new Set(versions));
    }
    return closure;
  } catch {
    return null;
  }
}

async function writeCached(cache: ClosureCache, url: string, closure: Closure): Promise<void> {
  const packages = Object.fromEntries(
    [...closure.entries()].map(([name, versions]) => [name, [...versions].sort()]),
  );
  try {
    await cache.put(
      url,
      new Response(JSON.stringify({ packages }), {
        headers: {
          "content-type": "application/json",
          "cache-control": `max-age=${CLOSURE_TTL_SECONDS}`,
        },
      }),
    );
  } catch {
    // Caching is best-effort; the next request computes the closure again.
  }
}

/**
 * The versions reachable transitively from the versions the identity's transitive grants of
 * `eco` cover, restricted to packages of the dependency graph. Empty (and not cached) when the
 * identity has no transitive grant in the ecosystem or is not a `read` credential; otherwise
 * read from, or written to, the Cache API.
 */
export async function computeClosure(
  env: ClosureEnv,
  identity: AccessIdentity,
  eco: Eco,
  adapter: Adapter,
  options: ClosureOptions = {},
): Promise<Closure> {
  if (!needsClosure(identity, eco)) return new Map();
  const cache = options.cache ?? caches.default;
  const url = closureCacheUrl(eco, identity.project, await closureGrantsHash(identity, eco));
  if (!options.fresh) {
    const cached = await readCached(cache, url);
    if (cached !== null) return cached;
  }
  const closure = closureOf(await DependencyGraph.load(env, adapter), identity);
  await writeCached(cache, url, closure);
  return closure;
}

/** What a caller may see in one ecosystem: explicit grants first, the closure second. */
export interface Access {
  /** Whether the caller may see a version. */
  allows(name: string, version: string): boolean;
  /** Whether the caller may see the package at all (any version). */
  listable(name: string): boolean;
}

/** {@link Access} of an identity in an ecosystem; `admin` sees everything. */
export async function accessFor(
  env: ClosureEnv,
  identity: AccessIdentity,
  eco: Eco,
  adapter: Adapter,
  options: ClosureOptions = {},
): Promise<Access> {
  if (hasRole(identity, "admin")) return { allows: () => true, listable: () => true };
  const closure = await computeClosure(env, identity, eco, adapter, options);
  // The grants are parsed once, not once per version of every package the adapter filters.
  const granted = compileGrants(identity.grants.read, adapter);
  return {
    allows: (name, version) =>
      granted.allows(name, version) || (closure.get(name)?.has(version) ?? false),
    listable: (name) => granted.packageGranted(name) || closure.has(name),
  };
}

/**
 * Whether the identity may see one version: explicit grants first, and only when they do not
 * cover it, the closure (so a download covered by a grant never computes one).
 */
export async function allowsVersion(
  env: ClosureEnv,
  identity: AccessIdentity,
  eco: Eco,
  adapter: Adapter,
  name: string,
  version: string,
  options: ClosureOptions = {},
): Promise<boolean> {
  if (hasRole(identity, "admin")) return true;
  if (isAllowed(identity.grants.read, eco, name, version, adapter)) return true;
  const closure = await computeClosure(env, identity, eco, adapter, options);
  return closure.get(name)?.has(version) ?? false;
}

/** Whether the identity may see a version of `eco`: explicit grants first, the closure second. */
export async function allowedFor(
  env: ClosureEnv,
  identity: AccessIdentity,
  eco: Eco,
  adapter: Adapter,
  options: ClosureOptions = {},
): Promise<(name: string, version: string) => boolean> {
  return (await accessFor(env, identity, eco, adapter, options)).allows;
}
