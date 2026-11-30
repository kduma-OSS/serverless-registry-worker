/**
 * Public access (docs/spec.md, "Public access"; docs/api.md 6.24–6.25 and 13): installation-wide
 * public grants in KV (`public-access`), in the shape of `read` grants but with `transitive`
 * off unless it is set, read through the isolate cache like the package groups. They are the
 * `read` grants of the anonymous identity that serves `/public/<eco>/…`, and the grants that
 * `include_public` adds to a credential's own. An empty list means public access is off.
 */

import { ADAPTERS, enabledAdapters, validateRange } from "../adapters/index";
import type { Adapter, Eco } from "../adapters/types";
import type { Env } from "../env";
import { emptyGrants, hasRole, includesPublicGrants, isSlug, type CredentialRecord } from "./auth";
import {
  closureOf,
  DependencyGraph,
  walkDependencies,
  type AccessIdentity,
  type VersionRef,
} from "./closure";
import { ValidationError } from "./errors";
import { channelFromVersion } from "./channels";
import { foldCase, isAllowed, validateGrant, type Grant } from "./grants";
import { IsolateCache } from "./isolatecache";

/** KV key of the public grants. */
export const PUBLIC_ACCESS_KEY = "public-access";

/**
 * The project of the anonymous identity: outside the slug syntax (`[a-z0-9][a-z0-9-]{1,62}`), so
 * its cached closure can never be shared with a credential's.
 */
export const PUBLIC_PROJECT = "~public";

/** What a public version depends on (docs/api.md 6.24). */
export interface PublicDependency {
  eco: Eco;
  /**
   * The stored name (lower case for NuGet and Swift) of a package of this registry that a
   * public version depends on, directly or not.
   */
  name: string;
  /** The distinct declared constraints that lead to it, as written. */
  constraints: string[];
  /** The versions those constraints admit, highest first; never empty. */
  versions: string[];
  /** The subset anonymous clients cannot reach, highest first; `[]` = all public. */
  missing: string[];
  /**
   * The public packages (as stored) whose public versions lead to it, directly or not, sorted:
   * what makes the dependency appear here.
   */
  requiredBy: string[];
}

/** `GET /api/v1/public-access`. */
export interface PublicAccessView {
  grants: Grant[];
  dependencies: PublicDependency[];
}

export type PublicEnv = Pick<Env, "AUTH">;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validates one public grant: as a credential grant (docs/api.md 5.1), except that an absent
 * `transitive` means `false`. Throws `400 invalid_request`.
 */
export function validatePublicGrant(value: unknown): Grant {
  if (isRecord(value) && value.transitive === undefined) {
    return validateGrant({ ...value, transitive: false }, validateRange);
  }
  return validateGrant(value, validateRange);
}

/** Validates a list of public grants; throws `400 invalid_request`. */
export function validatePublicGrants(value: unknown): Grant[] {
  if (!Array.isArray(value)) {
    throw new ValidationError("invalid_request", "`grants` must be an array.");
  }
  return value.map(validatePublicGrant);
}

/**
 * The public grants of a stored value: the valid entries, each with `transitive` explicit (an
 * absent one reads as `false`); anything unreadable is dropped rather than opened.
 */
export function normalizePublicGrants(value: unknown): Grant[] {
  if (!isRecord(value) || !Array.isArray(value.grants)) return [];
  const grants: Grant[] = [];
  for (const entry of value.grants) {
    try {
      grants.push(validatePublicGrant(entry));
    } catch {
      // A grant that no longer validates (an unknown ecosystem, say) opens nothing.
    }
  }
  return grants;
}

const publicCache = new IsolateCache<Grant[]>();

/** Forgets the isolate's copy of the public grants (tests). */
export function resetPublicCache(): void {
  publicCache.clear();
}

export interface ReadPublicOptions {
  /** Current time in ms since the epoch, for the cache's TTL. */
  now?: number;
  /** Skip the isolate cache (the admin's view); the result is cached again. */
  fresh?: boolean;
}

/**
 * The public grants; `[]` (public access off) when the value is missing or unreadable. Served
 * from the isolate cache for up to 60 seconds unless `fresh`; {@link writePublicGrants} updates
 * it.
 */
export async function readPublicGrants(
  env: PublicEnv,
  options: ReadPublicOptions = {},
): Promise<Grant[]> {
  const now = options.now ?? Date.now();
  const cached = options.fresh ? undefined : publicCache.get(PUBLIC_ACCESS_KEY, now);
  if (cached !== undefined) return cached;
  const text = await env.AUTH.get(PUBLIC_ACCESS_KEY, "text");
  let grants: Grant[] = [];
  if (text !== null) {
    try {
      grants = normalizePublicGrants(JSON.parse(text));
    } catch {
      grants = [];
    }
  }
  publicCache.set(PUBLIC_ACCESS_KEY, grants, now);
  return grants;
}

/** Writes the public grants (no TTL) and caches them in this isolate. */
export async function writePublicGrants(
  env: PublicEnv,
  grants: readonly Grant[],
  now: number = Date.now(),
): Promise<void> {
  const stored = grants.map((g) => ({ ...g, transitive: g.transitive === true }));
  await env.AUTH.put(PUBLIC_ACCESS_KEY, JSON.stringify({ grants: stored }));
  publicCache.set(PUBLIC_ACCESS_KEY, stored, now);
}

/** The anonymous identity whose `read` grants are the public grants. */
export function publicIdentity(
  grants: readonly Grant[],
  project: string = PUBLIC_PROJECT,
): AccessIdentity {
  return {
    project,
    roles: ["read"],
    grants: { ...emptyGrants(), read: [...grants] },
  };
}

/**
 * The identity a request reads with (docs/api.md 2.4): when its credential has
 * `include_public` and the request may use `read`, its `read` grants followed by the public
 * grants, as stored; otherwise the identity itself. An `admin` sees everything anyway. Only
 * reading uses the result: `whoami` and the credentials API show the credential's own grants.
 */
export async function withPublicGrants<
  T extends AccessIdentity & { record?: Pick<CredentialRecord, "roles" | "include_public"> },
>(env: PublicEnv, identity: T): Promise<T> {
  if (!hasRole(identity, "read") || hasRole(identity, "admin")) return identity;
  // The anonymous identity has no credential: its grants are the public ones already.
  if (identity.record === undefined || !includesPublicGrants(identity.record)) return identity;
  // Public anywhere: under `/public` and on every public repository's domains.
  const grants = await publicGrantsAnywhere(env);
  if (grants.length === 0) return identity;
  return {
    ...identity,
    grants: { ...identity.grants, read: [...identity.grants.read, ...grants] },
  };
}

// ---------------------------------------------------------------------------------------------
// Public repositories on domains of their own (docs/spec.md, "Public repositories")
// ---------------------------------------------------------------------------------------------

/** KV key of the public repositories. */
export const PUBLIC_REPOSITORIES_KEY = "public-repositories";

/** At most this many public repositories, each with at most this many hosts. */
export const MAX_PUBLIC_REPOSITORIES = 50;
export const MAX_REPOSITORY_HOSTS = 10;

/** A display name has 1 to this many characters. */
export const MAX_REPOSITORY_NAME_LENGTH = 60;

/**
 * A public repository: its own public grants, served without a token on its own hosts (a
 * custom domain of the Worker each, e.g. `public.example.com`), next to and independent of the
 * installation-wide `/public` entry point.
 */
export interface PublicRepository {
  /** A slug, `[a-z0-9][a-z0-9-]{1,62}`. */
  id: string;
  /** Shown on its landing page and in the panel. */
  name: string;
  /** Lower-case host names (with a port only for local development), unique across repositories. */
  hosts: string[];
  /** Grants in the shape of the public grants, `transitive` off unless set. */
  grants: Grant[];
}

/** A DNS host name, optionally with a port: lower case, labels of letters, digits and dashes. */
const HOST_RE =
  /^(?=.{1,253}(?::|$))[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*(?::\d{1,5})?$/;

/**
 * A host as stored, the way it appears in a request's URL: trimmed, lower case, international
 * names in punycode, without a trailing dot and without the default port (`:443`); `null` for
 * anything that is not a bare host name with an optional port (a scheme, path or credentials).
 */
export function normalizeHost(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const raw = value.trim().replace(/\.(?=:\d+$|$)/, "");
  if (raw === "" || /[/?#@\\\s]/.test(raw)) return null;
  let host: string;
  try {
    host = new URL(`https://${raw}`).host;
  } catch {
    return null;
  }
  return HOST_RE.test(host) ? host : null;
}

/** The project of a repository's anonymous identity: outside the slug syntax, one per repository. */
export function repositoryProject(id: string): string {
  return `${PUBLIC_PROJECT}:${id}`;
}

/** The anonymous identity of one public repository. */
export function repositoryIdentity(repository: PublicRepository): AccessIdentity {
  return publicIdentity(repository.grants, repositoryProject(repository.id));
}

/** One stored repository, or `null` when it does not validate (it is then left out). */
function readRepository(value: unknown): PublicRepository | null {
  if (!isRecord(value) || typeof value.id !== "string" || !isSlug(value.id)) return null;
  const hosts = Array.isArray(value.hosts)
    ? value.hosts.map(normalizeHost).filter((h): h is string => h !== null)
    : [];
  const name =
    typeof value.name === "string" && value.name.trim() !== "" ? value.name.trim() : value.id;
  return {
    id: value.id,
    name,
    hosts,
    grants: normalizePublicGrants({ grants: value.grants }),
  };
}

const repositoriesCache = new IsolateCache<PublicRepository[]>();

/** Forgets the isolate's copy of the public repositories (tests). */
export function resetPublicRepositoriesCache(): void {
  repositoriesCache.clear();
}

/**
 * The public repositories, sorted by id; none when the value is missing or unreadable. Served
 * from the isolate cache for up to 60 seconds unless `fresh`. A host claimed twice by a damaged
 * value is served by the first repository only.
 */
export async function readPublicRepositories(
  env: PublicEnv,
  options: ReadPublicOptions = {},
): Promise<PublicRepository[]> {
  const now = options.now ?? Date.now();
  const cached = options.fresh ? undefined : repositoriesCache.get(PUBLIC_REPOSITORIES_KEY, now);
  if (cached !== undefined) return cached;
  const text = await env.AUTH.get(PUBLIC_REPOSITORIES_KEY, "text");
  let repositories: PublicRepository[] = [];
  if (text !== null) {
    try {
      const value: unknown = JSON.parse(text);
      const list = isRecord(value) && Array.isArray(value.repositories) ? value.repositories : [];
      const seen = new Set<string>();
      for (const entry of list) {
        const repository = readRepository(entry);
        if (repository === null || repositories.some((r) => r.id === repository.id)) continue;
        repository.hosts = repository.hosts.filter((h) => !seen.has(h));
        for (const h of repository.hosts) seen.add(h);
        repositories.push(repository);
      }
    } catch {
      repositories = [];
    }
  }
  repositories.sort((a, b) => byteOrder(a.id, b.id));
  repositoriesCache.set(PUBLIC_REPOSITORIES_KEY, repositories, now);
  return repositories;
}

/** Writes the public repositories (no TTL) and caches them in this isolate. */
export async function writePublicRepositories(
  env: PublicEnv,
  repositories: readonly PublicRepository[],
  now: number = Date.now(),
): Promise<void> {
  const sorted = [...repositories].sort((a, b) => byteOrder(a.id, b.id));
  await env.AUTH.put(PUBLIC_REPOSITORIES_KEY, JSON.stringify({ repositories: sorted }));
  repositoriesCache.set(PUBLIC_REPOSITORIES_KEY, sorted, now);
}

/** The repository served on `host` (lower case, with its port), or `null`. */
export function repositoryForHost(
  repositories: readonly PublicRepository[],
  host: string,
): PublicRepository | null {
  const wanted = host.toLowerCase();
  return repositories.find((r) => r.hosts.includes(wanted)) ?? null;
}

/**
 * Adds a new public repository described by a `POST` body (docs/api.md 6.27) and returns it.
 * Throws `400 invalid_request` for an invalid body, an id that exists or one too many.
 */
export async function createPublicRepository(
  env: PublicEnv,
  body: Record<string, unknown>,
  mainHost: string,
): Promise<PublicRepository> {
  const repositories = await readPublicRepositories(env, { fresh: true });
  const repository = parseRepositoryBody(body, repositories, mainHost);
  if (repositories.some((r) => r.id === repository.id)) {
    throw new ValidationError(
      "invalid_request",
      `The public repository ${repository.id} exists already.`,
    );
  }
  if (repositories.length >= MAX_PUBLIC_REPOSITORIES) {
    throw new ValidationError(
      "invalid_request",
      `An installation has at most ${MAX_PUBLIC_REPOSITORIES} public repositories.`,
    );
  }
  await writePublicRepositories(env, [...repositories, repository]);
  return repository;
}

/**
 * "Add to public" for one public repository, like {@link addPublicGrant}: `null` when the
 * repository does not exist, otherwise whether the grant was added.
 */
export async function addRepositoryGrant(
  env: PublicEnv,
  id: string,
  eco: string,
  name: string,
  versions: string,
): Promise<boolean | null> {
  const grant = validatePublicGrant({
    eco,
    package: name,
    versions,
    transitive: false,
    dependency: true,
  });
  const repositories = await readPublicRepositories(env, { fresh: true });
  const repository = repositories.find((r) => r.id === id);
  if (repository === undefined) return null;
  if (hasGrant(repository.grants, grant.eco, grant.package, grant.versions)) return false;
  await writePublicRepositories(
    env,
    repositories.map((r) => (r.id === id ? { ...r, grants: [...r.grants, grant] } : r)),
  );
  return true;
}

/** Fields of a repository in a request body (docs/api.md 6.26–6.29). */
const REPOSITORY_FIELDS = new Set(["id", "name", "hosts", "grants", "dependencies"]);

/**
 * The repository a `POST` (`current` absent) or `PATCH` body describes, validated against the
 * other repositories and the registry's own host (`mainHost`, which no repository may claim).
 * Throws `400 invalid_request`.
 */
export function parseRepositoryBody(
  body: Record<string, unknown>,
  others: readonly PublicRepository[],
  mainHost: string,
  current?: PublicRepository,
): PublicRepository {
  for (const key of Object.keys(body)) {
    if (!REPOSITORY_FIELDS.has(key)) {
      throw new ValidationError("invalid_request", `Unknown field \`${key}\`.`);
    }
  }
  let id: string;
  if (current === undefined) {
    if (typeof body.id !== "string" || !isSlug(body.id)) {
      throw new ValidationError("invalid_request", "`id` must match [a-z0-9][a-z0-9-]{1,62}.");
    }
    id = body.id;
  } else {
    if (body.id !== undefined && body.id !== current.id) {
      throw new ValidationError("invalid_request", "`id` cannot be changed.");
    }
    id = current.id;
  }
  let name = current?.name ?? id;
  if (body.name !== undefined) {
    if (
      typeof body.name !== "string" ||
      body.name.trim() === "" ||
      body.name.trim().length > MAX_REPOSITORY_NAME_LENGTH
    ) {
      throw new ValidationError(
        "invalid_request",
        `\`name\` must have 1 to ${MAX_REPOSITORY_NAME_LENGTH} characters.`,
      );
    }
    name = body.name.trim();
  }
  let hosts = current?.hosts ?? [];
  if (body.hosts !== undefined || current === undefined) {
    if (!Array.isArray(body.hosts) || body.hosts.length === 0) {
      throw new ValidationError("invalid_request", "`hosts` must be a non-empty array.");
    }
    if (body.hosts.length > MAX_REPOSITORY_HOSTS) {
      throw new ValidationError(
        "invalid_request",
        `A public repository has at most ${MAX_REPOSITORY_HOSTS} hosts.`,
      );
    }
    hosts = [];
    for (const raw of body.hosts) {
      const host = normalizeHost(raw);
      if (host === null) {
        throw new ValidationError("invalid_request", `\`${String(raw)}\` is not a host name.`);
      }
      if (host === mainHost.toLowerCase()) {
        throw new ValidationError(
          "invalid_request",
          `${host} is the registry's own host; a public repository needs a domain of its own.`,
        );
      }
      const owner = others.find((r) => r.id !== id && r.hosts.includes(host));
      if (owner !== undefined) {
        throw new ValidationError(
          "invalid_request",
          `${host} is a host of the public repository ${owner.id} already.`,
        );
      }
      if (!hosts.includes(host)) hosts.push(host);
    }
  }
  const grants =
    body.grants === undefined ? (current?.grants ?? []) : validatePublicGrants(body.grants);
  return { id, name, hosts, grants };
}

/**
 * The package summaries with `public` set on each package a public grant covers in one of its
 * listed versions, and `publicIn` naming the registries that do ("default" for the default
 * one, a repository's name otherwise), for the "public" badges of the panel's lists (a package opened only through
 * the dependencies of a transitive public grant is not marked). The list unchanged when the
 * public grants cannot be read.
 */
export async function markPublic<
  T extends {
    eco: Eco;
    name: string;
    versions: readonly { version: string; channel?: string }[];
  },
>(
  env: PublicEnv,
  packages: readonly T[],
): Promise<(T & { public?: boolean; publicIn?: string[] })[]> {
  let registries: { label: string; grants: Grant[] }[];
  try {
    const [main, repositories] = await Promise.all([
      readPublicGrants(env),
      readPublicRepositories(env),
    ]);
    registries = [
      { label: "default", grants: main },
      ...repositories.map((r) => ({ label: r.name, grants: r.grants })),
    ].filter((r) => r.grants.length > 0);
  } catch {
    return [...packages];
  }
  if (registries.length === 0) return [...packages];
  return packages.map((p) => {
    const { satisfies } = ADAPTERS[p.eco];
    const publicIn = registries
      .filter((r) =>
        p.versions.some((v) =>
          isAllowed(
            r.grants,
            p.eco,
            p.name,
            v.version,
            satisfies,
            v.channel ?? channelFromVersion(v.version),
          ),
        ),
      )
      .map((r) => r.label);
    return publicIn.length === 0 ? p : { ...p, public: true, publicIn };
  });
}

/** Every public grant: those of `/public` and of every public repository. */
async function publicGrantsAnywhere(env: PublicEnv): Promise<Grant[]> {
  const [main, repositories] = await Promise.all([
    readPublicGrants(env),
    readPublicRepositories(env),
  ]);
  return [...main, ...repositories.flatMap((r) => r.grants)];
}

function byteOrder(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** {@link PublicDependency} entries of one ecosystem, sorted by name. */
function ecosystemDependencies(
  graph: DependencyGraph,
  grants: readonly Grant[],
): PublicDependency[] {
  const { adapter } = graph;
  const eco = adapter.eco;
  const own = grants.filter((g) => g.eco === eco);
  const covered = (name: string, version: string) =>
    isAllowed(own, eco, name, version, adapter.satisfies, graph.channelOf(name, version));
  const sources: VersionRef[] = Object.keys(graph.graph).flatMap((name) =>
    graph
      .versions(name)
      .filter((version) => covered(name, version))
      .map((version) => ({ name, version })),
  );
  if (sources.length === 0) return [];
  const closure = closureOf(graph, publicIdentity(own));
  const reachable = (name: string, version: string) =>
    covered(name, version) || (closure.get(name)?.has(version) ?? false);
  const highestFirst = (a: string, b: string) => adapter.compareVersions(b, a);
  // Which public package leads to which dependency: one walk per package of the sources.
  const requiredBy = new Map<string, Set<string>>();
  for (const source of new Set(sources.map((s) => s.name))) {
    const own = sources.filter((s) => s.name === source);
    for (const [name, entry] of walkDependencies(graph, own)) {
      if (name === source || entry.versions.size === 0) continue;
      let by = requiredBy.get(name);
      if (by === undefined) requiredBy.set(name, (by = new Set()));
      by.add(source);
    }
  }
  return [...walkDependencies(graph, sources).entries()]
    .filter(([, entry]) => entry.versions.size > 0)
    .sort(([a], [b]) => byteOrder(a, b))
    .map(([name, entry]) => {
      const versions = [...entry.versions].sort(highestFirst);
      return {
        eco,
        name,
        constraints: entry.constraints,
        versions,
        missing: versions.filter((version) => !reachable(name, version)),
        requiredBy: [...(requiredBy.get(name) ?? [])].sort(byteOrder),
      };
    });
}

/**
 * What the versions the public grants cover explicitly depend on, in every enabled ecosystem,
 * whatever the grants' `transitive` says (docs/api.md 6.24): sorted by ecosystem and name.
 */
export async function publicDependencies(
  env: Pick<Env, "R2_BUCKET" | "ECOSYSTEMS">,
  grants: readonly Grant[],
): Promise<PublicDependency[]> {
  const adapters: Adapter[] = enabledAdapters(env)
    .filter((adapter) => grants.some((g) => g.eco === adapter.eco))
    .sort((a, b) => byteOrder(a.eco, b.eco));
  const lists = await Promise.all(
    adapters.map(async (adapter) =>
      ecosystemDependencies(await DependencyGraph.load(env, adapter), grants),
    ),
  );
  return lists.flat();
}

/** Whether a constraint means every version (`*` or empty), as grants read it. */
function allVersions(constraint: string): boolean {
  const c = constraint.trim();
  return c === "*" || c === "";
}

/** Whether the list holds a grant for exactly this package and constraint. */
export function hasGrant(
  grants: readonly Grant[],
  eco: Eco,
  name: string,
  versions: string,
): boolean {
  return grants.some(
    (g) =>
      g.eco === eco &&
      foldCase(eco, g.package) === foldCase(eco, name) &&
      g.versions.trim() === versions.trim(),
  );
}

/**
 * The constraints of a dependency that "Add to public" offers (docs/spec.md, `/admin/public`):
 * those that are valid grant constraints of the ecosystem, admit a version anonymous clients
 * cannot reach yet and are not a public grant of the package already.
 */
export function addableConstraints(dep: PublicDependency, grants: readonly Grant[]): string[] {
  const adapter = ADAPTERS[dep.eco];
  // A constraint for every version becomes the grant `*`, offered once.
  const candidates = [...new Set(dep.constraints.map((c) => (allVersions(c) ? "*" : c.trim())))];
  return candidates.filter((constraint) => {
    const every = constraint === "*";
    if (!every && !adapter.validateRange(constraint)) return false;
    if (!dep.missing.some((v) => every || adapter.satisfies(v, constraint))) return false;
    return !hasGrant(grants, dep.eco, dep.name, constraint);
  });
}

/**
 * Adds one public grant (`transitive: false`) unless the same package and constraint is a
 * public grant already; returns whether it was added. Throws `400 invalid_request` for a grant
 * that does not validate. The list is read from KV, not the isolate cache, so that two quick
 * additions do not undo each other here.
 */
export async function addPublicGrant(
  env: PublicEnv,
  eco: string,
  name: string,
  versions: string,
): Promise<boolean> {
  // Added for a public package that needs it: listed under that package's dependencies.
  const grant = validatePublicGrant({
    eco,
    package: name,
    versions,
    transitive: false,
    dependency: true,
  });
  const grants = await readPublicGrants(env, { fresh: true });
  if (hasGrant(grants, grant.eco, grant.package, grant.versions)) return false;
  await writePublicGrants(env, [...grants, grant]);
  return true;
}

/** Fields `PUT /api/v1/public-access` accepts; `dependencies` is ignored (docs/api.md 6.25). */
const PUT_FIELDS = new Set(["grants", "dependencies"]);

/** Validates the body of `PUT /api/v1/public-access` and returns the new grants. */
export function parsePublicAccessBody(body: Record<string, unknown>): Grant[] {
  for (const key of Object.keys(body)) {
    if (!PUT_FIELDS.has(key)) {
      throw new ValidationError("invalid_request", `Unknown field \`${key}\`.`);
    }
  }
  if (body.grants === undefined) {
    throw new ValidationError("invalid_request", "`grants` is required.");
  }
  return validatePublicGrants(body.grants);
}
