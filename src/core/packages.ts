/**
 * Package listing for the home page, the panel and the CLI (docs/api.md 6.6–6.7). `read`
 * credentials see only the versions their explicit grants cover, and under each package the
 * dependencies its grant opens transitively (5.3); `yank` and `delete` credentials see the
 * versions their own grants cover (no dependencies); `admin` sees everything; `publish`
 * credentials may not list packages.
 */

import { ADAPTERS, enabledAdapters, getAdapter } from "../adapters/index";
import type { Adapter, Eco, Manifest } from "../adapters/types";
import type { Env } from "../env";
import { toPackageVersion, type PackageVersion } from "./admin";
import { hasRole, requireRole } from "./auth";
import {
  DependencyGraph,
  type AccessIdentity,
  needsClosure,
  transitiveSources,
  walkDependencies,
  type VersionRef,
} from "./closure";
import { ValidationError } from "./errors";
import { compileGrants, type CompiledGrants, type Grant } from "./grants";
import { ownsManifest } from "./identity";
import { withPublicGrants } from "./public";
import {
  encodePackageName,
  listVersionNames,
  mayShareKeys,
  readManifest,
  readPackagesMeta,
  type DepsGraph,
} from "./storage";
import { isUnreadableRepository, type LoadedVersion, loadVersions, tagReader } from "./versions";

export type PackagesEnv = Pick<Env, "R2_BUCKET" | "ECOSYSTEMS" | "AUTH">;

/** A package that a grant opens transitively (docs/api.md 5.3 and 6.6). */
export interface PackageDependency {
  name: string;
  /** The distinct declared constraints that lead to the package, as written. */
  constraints: string[];
  /** The versions opened, highest first. */
  versions: string[];
}

/** One package with the versions the caller may see, highest first. */
export interface PackageView {
  eco: Eco;
  /**
   * Decoded name, e.g. `@acme/sdk`; for NuGet and Swift with the casing of the highest visible
   * version's manifest (docs/api.md 6.6).
   */
  name: string;
  versions: PackageVersion[];
  /**
   * `read` only: what the package's grant opens transitively, and the packages its versions
   * depend on that the caller's dependency grants open, sorted by name.
   */
  dependencies?: PackageDependency[];
  /** `read` only: the caller's grants open it only as a dependency (docs/api.md 5.1, 6.6). */
  dependency?: boolean;
}

/** A package as the admin's list shows it: the versions, highest first, and whether the top one is yanked. */
export interface PackageSummary {
  eco: Eco;
  name: string;
  versions: { version: string; yanked?: boolean }[];
  /** Whether a public grant covers one of the listed versions: the "public" badge of the lists. */
  public?: boolean;
  /** The public registries whose grants do: "default", or a repository's name. */
  publicIn?: string[];
  /**
   * The caller's grants open it only as a dependency (docs/api.md 5.1): the lists show it on
   * request, and it appears under the dependencies of the packages that need it.
   */
  dependency?: boolean;
  /**
   * A consumer sees it only through the public grants (`include_public`), not through a grant
   * of its own: the consumer's list shows it apart, under "Public packages".
   */
  publicOnly?: boolean;
}

/**
 * The summaries of a consumer's list with `publicOnly` set on each public package (`public`,
 * see `markPublic`) that none of the identity's own `read` grants covers in a listed version.
 */
export function markPublicOnly<T extends PackageSummary>(
  identity: AccessIdentity,
  packages: readonly T[],
): T[] {
  const own = hasRole(identity, "read") ? identity.grants.read : [];
  const compiled = new Map<Eco, CompiledGrants>();
  return packages.map((p) => {
    if (p.public !== true) return p;
    let grants = compiled.get(p.eco);
    if (grants === undefined) compiled.set(p.eco, (grants = compileGrants(own, ADAPTERS[p.eco])));
    const mine = p.versions.some((v) => grants.allows(p.name, v.version));
    return mine ? p : { ...p, publicOnly: true };
  });
}

function byteOrder(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * The grants that make a version visible in a listing: the `read` grants, and for the `yank` and
 * `delete` roles their own grants, so that they see what they may clean up (no dependencies).
 * Only roles the caller may use count: a secret scoped to `yank` does not see by `read` grants.
 */
function listingGrants(identity: AccessIdentity): Grant[] {
  return (["read", "yank", "delete"] as const).flatMap((role) =>
    hasRole(identity, role) ? identity.grants[role] : [],
  );
}

/** The listing grants of an ecosystem, parsed once for the loops over its packages and versions. */
function compileListing(identity: AccessIdentity, adapter: Adapter): CompiledGrants {
  return compileGrants(listingGrants(identity), adapter);
}

/** Whether the caller may see the package at all (any version). */
function mayList(identity: AccessIdentity, listing: CompiledGrants, name: string): boolean {
  return hasRole(identity, "admin") || listing.packageGranted(name);
}

/** The versions of a package the caller may see, lowest first; yanked ones included. */
function visibleVersions(
  identity: AccessIdentity,
  listing: CompiledGrants,
  versions: readonly LoadedVersion[],
): LoadedVersion[] {
  return versions.filter(
    ({ manifest: m }) => hasRole(identity, "admin") || listing.allows(m.name, m.version),
  );
}

/**
 * The name a listing shows: the adapter's display name from the manifest of the highest
 * visible version (NuGet and Swift: the casing it was published with), else the stored name.
 */
function listedName(adapter: Adapter, name: string, visible: readonly LoadedVersion[]): string {
  const highest = visible.at(-1)?.manifest;
  if (highest === undefined || adapter.displayName === undefined) return name;
  return adapter.displayName(highest);
}

/**
 * What a walk from `sources` (versions of `name`) reaches, direct and indirect, flattened and
 * sorted by name (byte order); the package itself and packages without an admitted version are
 * left out.
 */
function reachedFrom(
  graph: DependencyGraph,
  name: string,
  sources: readonly VersionRef[],
): PackageDependency[] {
  if (sources.length === 0) return [];
  const reached = walkDependencies(graph, sources);
  const compare = graph.adapter.compareVersions;
  return [...reached.entries()]
    .filter(([dep, entry]) => dep !== name && entry.versions.size > 0)
    .sort(([a], [b]) => byteOrder(a, b))
    .map(([dep, entry]) => ({
      name: dep,
      constraints: entry.constraints,
      versions: [...entry.versions].sort((a, b) => compare(b, a)),
    }));
}

/**
 * The dependency graph restricted to the versions `readable` admits: a walk over it never
 * passes through, nor reports the constraints of, a version the caller cannot read.
 */
function readableGraph(
  graph: DependencyGraph,
  readable: (name: string, version: string) => boolean,
): DependencyGraph {
  const kept: DepsGraph = {};
  for (const [name, versions] of Object.entries(graph.graph)) {
    const entries = Object.entries(versions).filter(([version]) => readable(name, version));
    if (entries.length > 0) kept[name] = Object.fromEntries(entries);
  }
  return new DependencyGraph(graph.adapter, kept);
}

/** The caller's `read` grants that are dependency grants (docs/api.md 5.1) of the ecosystem. */
function dependencyGrants(identity: AccessIdentity, eco: Eco): Grant[] {
  if (!hasRole(identity, "read")) return [];
  return identity.grants.read.filter((g) => g.eco === eco && g.dependency === true);
}

/**
 * What a package's dependencies list shows (docs/api.md 6.6): the packages and versions that
 * the transitive grants covering the package open from it, and the packages its visible
 * versions depend on, directly or not, in the versions the caller's dependency grants open.
 */
function dependenciesOf(
  graph: DependencyGraph,
  identity: AccessIdentity,
  name: string,
  visible: readonly string[],
): PackageDependency[] {
  const sources = transitiveSources(graph, identity, name);
  const opened = reachedFrom(graph, name, sources);
  const grants = dependencyGrants(identity, graph.adapter.eco);
  if (grants.length === 0) return opened;
  // The transitive grants already followed every visible version: nothing more to add.
  if (visible.every((v) => sources.some((s) => s.version === v))) return opened;
  const stored = graph.resolve(name) ?? name;
  const readGrants = compileGrants(identity.grants.read, graph.adapter);
  const opening = compileGrants(grants, graph.adapter);
  // Follow only versions the caller may read, so that nothing is learnt through a package it
  // cannot see; keep the versions its dependency grants open.
  const readable = (pkg: string, version: string) => readGrants.allows(pkg, version);
  const reached = reachedFrom(
    readableGraph(graph, readable),
    stored,
    visible.map((version) => ({ name: stored, version })),
  ).flatMap((dep) => {
    const versions = dep.versions.filter((v) => opening.allows(dep.name, v));
    return versions.length === 0 ? [] : [{ ...dep, versions }];
  });
  const byName = new Map(opened.map((dep) => [dep.name, dep]));
  for (const dep of reached) {
    const known = byName.get(dep.name);
    if (known === undefined) {
      byName.set(dep.name, dep);
      continue;
    }
    const compare = graph.adapter.compareVersions;
    byName.set(dep.name, {
      name: dep.name,
      constraints: [...new Set([...known.constraints, ...dep.constraints])],
      versions: [...new Set([...known.versions, ...dep.versions])].sort((a, b) => compare(b, a)),
    });
  }
  return [...byName.values()].sort((a, b) => byteOrder(a.name, b.name));
}

/**
 * Every package of this registry that any version of a package (yanked included) depends on,
 * directly or through other packages, with the constraints that lead to it and the versions
 * they admit: what the admin's package page shows. `name` is the stored name.
 */
export async function allDependencies(
  env: PackagesEnv,
  adapter: Adapter,
  name: string,
): Promise<PackageDependency[]> {
  const graph = await DependencyGraph.load(env, adapter);
  const stored = graph.resolve(name) ?? name;
  const sources = graph.versions(stored).map((version) => ({ name: stored, version }));
  return reachedFrom(graph, stored, sources);
}

/** The dependency graph when the identity has transitive grants in the ecosystem, else `null`. */
async function graphFor(
  env: PackagesEnv,
  identity: AccessIdentity,
  adapter: Adapter,
): Promise<DependencyGraph | null> {
  return needsClosure(identity, adapter.eco) || dependencyGrants(identity, adapter.eco).length > 0
    ? DependencyGraph.load(env, adapter)
    : null;
}

async function packageView(
  env: PackagesEnv,
  adapter: Adapter,
  graph: DependencyGraph | null,
  identity: AccessIdentity,
  name: string,
  reads: (name: string, version: string) => boolean,
): Promise<PackageView> {
  const versions = await loadVersions(env, adapter, name, reads);
  const listing = compileListing(identity, adapter);
  const visible = visibleVersions(identity, listing, versions);
  const view: PackageView = {
    eco: adapter.eco,
    name: listedName(adapter, name, visible),
    versions: visible.map(({ manifest, oci }) => toPackageVersion(manifest, oci)).reverse(),
  };
  if (hasRole(identity, "read") && view.versions.length > 0) {
    const names = view.versions.map((v) => v.version);
    view.dependencies = graph === null ? [] : dependenciesOf(graph, identity, name, names);
    if (!hasRole(identity, "admin") && listing.dependencyOnly(name, names)) {
      view.dependency = true;
    }
  }
  return view;
}

/**
 * `GET /api/v1/packages`: every package of the enabled ecosystems with at least one visible
 * version, sorted by ecosystem and name (byte order).
 */
export async function listPackages(
  env: PackagesEnv,
  caller: AccessIdentity,
): Promise<{ packages: PackageView[] }> {
  requireRole(caller, "read", "admin", "yank", "delete");
  const identity = await withPublicGrants(env, caller);
  const meta = await readPackagesMeta(env);
  const adapters = enabledAdapters(env).sort((a, b) => byteOrder(a.eco, b.eco));
  const packages: PackageView[] = [];
  for (const adapter of adapters) {
    const listing = compileListing(identity, adapter);
    const names = Object.keys(meta[adapter.eco])
      .filter((name) => mayList(identity, listing, name))
      .sort(byteOrder);
    if (names.length === 0) continue;
    const graph = await graphFor(env, identity, adapter);
    const reads = await tagReader(env, identity, adapter);
    const views = await Promise.all(
      names.map(async (name) => {
        try {
          return await packageView(env, adapter, graph, identity, name, reads);
        } catch (err) {
          // A repository that has to be reindexed must not hide all other packages.
          if (!isUnreadableRepository(err)) throw err;
          console.error(`Left ${adapter.eco} ${name} out of a list:`, (err as Error).message);
          return null;
        }
      }),
    );
    packages.push(
      ...views.filter((view) => view !== null).filter((view) => view.versions.length > 0),
    );
  }
  return { packages };
}

/**
 * `GET /api/v1/packages/<eco>/<name>`: one package; `404` when it does not exist or, for
 * `read`, when no version of it is covered by an explicit grant (a package reachable only
 * transitively is listed under the `dependencies` of its source package instead).
 */
export async function getPackage(
  env: PackagesEnv,
  caller: AccessIdentity,
  eco: string,
  name: string,
): Promise<PackageView> {
  requireRole(caller, "read", "admin", "yank", "delete");
  const identity = await withPublicGrants(env, caller);
  const notFound = new ValidationError("not_found", "Package not found.");
  const adapter = getAdapter(env, eco);
  if (adapter === null) throw notFound;
  const stored = adapter.storedName?.(name) ?? name;
  if (!mayList(identity, compileListing(identity, adapter), stored)) throw notFound;
  const graph = await graphFor(env, identity, adapter);
  const reads = await tagReader(env, identity, adapter);
  const view = await packageView(env, adapter, graph, identity, stored, reads);
  if (view.versions.length === 0) throw notFound;
  return view;
}

/** Whether another package's keys may be this package's (see `mayShareKeys`). */
function mayShare(adapter: Adapter, name: string): boolean {
  return mayShareKeys(adapter.eco, encodePackageName(name));
}

/**
 * The packages of the home page and the admin's list, without their manifests: `admin` sees
 * every package, `read` those with a version its explicit grants cover. A package whose entry in
 * `_meta/packages.json` carries its version numbers costs nothing beyond that one file: the
 * summary is made from the entry (a `read` credential whose newest visible version is not the
 * newest one costs a read of that version's manifest, for its `yanked` flag). A package with an
 * older entry costs one listing and one read (the highest visible version's manifest, for its
 * display name and `yanked` flag) however many versions it has, so the page stays within the
 * limit on the calls to R2 that a single request may make. Only the highest version is
 * described; the others carry just their number.
 */
export async function listPackageSummaries(
  env: PackagesEnv,
  caller: AccessIdentity,
): Promise<PackageSummary[]> {
  requireRole(caller, "read", "admin", "yank", "delete");
  const identity = await withPublicGrants(env, caller);
  const meta = await readPackagesMeta(env);
  const admin = hasRole(identity, "admin");
  const summaries: PackageSummary[] = [];
  for (const adapter of enabledAdapters(env).sort((a, b) => byteOrder(a.eco, b.eco))) {
    const listing = compileListing(identity, adapter);
    const names = Object.keys(meta[adapter.eco])
      .filter((name) => mayList(identity, listing, name))
      .sort(byteOrder);
    const found = await Promise.all(
      names.map(async (name): Promise<PackageSummary | null> => {
        const entry = meta[adapter.eco][name];
        const stored = entry?.names;
        // An entry from an older release has no version numbers: read them from the bucket.
        // Keys encode `/` as `__`, so in a slash-named ecosystem a name with `_` can share its
        // prefix with another package: only the manifests that name this package count, which
        // costs reading them. Any other prefix belongs to one package, and listing it is enough.
        // The versions of a repository are in its state document, which is a single read.
        const repository = adapter.repository !== undefined;
        let owned: Manifest[] | undefined;
        let all = stored;
        if (all === undefined && (repository || mayShare(adapter, name))) {
          try {
            owned = (await loadVersions(env, adapter, name, () => false)).map((v) => v.manifest);
            all = owned.map((m) => m.version);
          } catch (err) {
            // Without its state document nobody knows which versions a repository has.
            if (repository && isUnreadableRepository(err)) return null;
            if (repository) throw err;
            // A display path: a manifest whose body cannot be read must not fail the whole
            // list. Fall back to the version names and the guarded read of the top manifest.
            owned = undefined;
          }
        }
        all ??= await listVersionNames(env, adapter.eco, name, adapter.compareVersions);
        const versions = admin ? [...all] : all.filter((version) => listing.allows(name, version));
        const top = versions[versions.length - 1];
        if (top === undefined) return null;
        let listed = name;
        let yanked: boolean;
        if (stored !== undefined && entry !== undefined && top === stored[stored.length - 1]) {
          listed = entry.display ?? name;
          yanked = entry.latestYanked ?? false;
        } else {
          let manifest = owned?.find((m) => m.version === top) ?? null;
          if (owned === undefined) {
            try {
              manifest = repository
                ? ((await loadVersions(env, adapter, name, () => false))
                    .map((v) => v.manifest)
                    .find((m) => m.version === top) ?? null)
                : await readManifest(env, adapter.eco, name, top);
            } catch {
              // A display path: a body that cannot be read leaves the package listed with its
              // fallback data, as a missing manifest does, instead of failing the whole list.
              manifest = null;
            }
            // A manifest of another package under a shared prefix is as good as missing.
            if (manifest !== null && !ownsManifest(adapter, name, manifest, top)) manifest = null;
          }
          if (manifest !== null) listed = listedName(adapter, name, [{ manifest }]);
          yanked = manifest?.yanked ?? false;
        }
        const dependency =
          !admin && hasRole(identity, "read") && listing.dependencyOnly(name, versions);
        return {
          eco: adapter.eco,
          name: listed,
          versions: versions
            .reverse()
            .map((version, i) => (i === 0 ? { version, yanked } : { version })),
          ...(dependency ? { dependency: true } : {}),
        };
      }),
    );
    summaries.push(...found.filter((p) => p !== null));
  }
  return summaries;
}
