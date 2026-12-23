/**
 * Public access (docs/spec.md, "Public access"; docs/api.md 6.24–6.25 and 13): installation-wide
 * public grants in KV (`public-access`), in the shape of `read` grants but with `transitive`
 * off unless it is set, read through the isolate cache like the package groups. They are the
 * `read` grants of the anonymous identity that serves `/public/<eco>/…`, and the grants that
 * `include_public` adds to a credential's own. An empty list means public access is off.
 */

import { ADAPTERS, enabledAdapters } from "../adapters/index";
import { isEco, type Adapter, type Eco } from "../adapters/types";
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
import {
  compileGrants,
  foldCase,
  isValidPackagePattern,
  validateGrant,
  validateGrants,
  type CompiledGrants,
  type Grant,
} from "./grants";
import { isGroupDisplay, parseGroupDisplay, type GroupDisplay } from "./groups";
import { planIssueAction, type IssueAction } from "./grantIssues";
import type { MigrationIssue } from "./grantMigration";
import {
  describeGrantVersionsError,
  formatGrantVersions,
  hasDevClause,
  isAllVersions,
  matchesGrantVersions,
  parseGrantVersions,
} from "./grantVersions";
import {
  GRANT_SYNTAX,
  hasGrantSyntax,
  migrateStoredLists,
  readMigrationIssues,
  parseResolveMigrationIssues,
  reconcileMigrationIssues,
  storedIssues,
} from "./grantStorage";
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

/** `GET /api/v2/public-access`. */
export interface PublicAccessView {
  grants: Grant[];
  dependencies: PublicDependency[];
  migrationIssues: MigrationIssue[];
  group_display: GroupDisplay;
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
    return validateGrant({ ...value, transitive: false });
  }
  return validateGrant(value);
}

/** Validates a list of public grants; throws `400 invalid_request`. */
export function validatePublicGrants(value: unknown): Grant[] {
  if (!Array.isArray(value)) {
    throw new ValidationError("invalid_request", "`grants` must be an array.");
  }
  // Public grants are `read` grants: an invalid one is reported as `read` grant <n>, and an
  // absent `transitive` means `false`.
  return validateGrants(
    value.map((entry) =>
      isRecord(entry) && entry.transitive === undefined ? { ...entry, transitive: false } : entry,
    ),
    "read",
  );
}

/**
 * How much of the package groups a public registry shows, as stored: `off` unless it says
 * otherwise, so that no group's name becomes public by itself.
 */
function readGroupDisplay(value: unknown): GroupDisplay {
  return isGroupDisplay(value) ? value : "off";
}

/** The stored form of {@link readGroupDisplay}: only a display other than `off`. */
function storedGroupDisplay(display: GroupDisplay): { group_display?: GroupDisplay } {
  return display === "off" ? {} : { group_display: display };
}

/** The public grants of one container and what the admin has to look at. */
export interface GrantList {
  /** Active grants only. */
  grants: Grant[];
  /** 0.5.0 grants the migration narrowed or could not translate (docs/spec.md, "Grants"). */
  migrationIssues: MigrationIssue[];
}

/** The default public registry. */
export interface PublicAccess extends GrantList {
  /** How much of the package groups its list and pages show. */
  group_display: GroupDisplay;
}

/** `public-access` as stored (0.6.0): the grants, the syntax marker and the issues when any. */
export interface StoredPublicAccess {
  grants: Grant[];
  grantSyntax: typeof GRANT_SYNTAX;
  migrationIssues?: MigrationIssue[];
  /** Stored unless it is `off`. */
  group_display?: GroupDisplay;
}

/**
 * A 0.5.0 public grant as 0.5.0 read it (an absent `transitive` was `false`), `versions` still in
 * the ecosystem's native syntax; `null` when the entry is not a grant at all (it opened nothing).
 */
function legacyPublicGrant(entry: unknown): Grant | null {
  if (!isRecord(entry)) return null;
  const { eco, package: pkg, versions = "*", transitive, dependency } = entry;
  if (
    !isEco(eco) ||
    typeof pkg !== "string" ||
    !isValidPackagePattern(pkg) ||
    typeof versions !== "string" ||
    (transitive !== undefined && typeof transitive !== "boolean") ||
    (dependency !== undefined && typeof dependency !== "boolean")
  ) {
    return null;
  }
  return {
    eco,
    package: pkg,
    versions,
    transitive: transitive === true,
    ...(dependency === true ? { dependency: true } : {}),
  };
}

/**
 * The public grants of one stored list. A marked list holds grants in the shared syntax: the
 * valid entries are used (each with `transitive` explicit, absent reads as `false`), anything
 * that no longer validates opens nothing. An unmarked list is a 0.5.0 one: every entry, valid in
 * 0.5.0 or not, is translated from its raw native `versions` (never validated with the new
 * grammar first), and what cannot be carried over becomes an issue; the issue id is
 * `read-<index in the stored list>`.
 */
function readGrantList(list: unknown, marked: boolean, stored: unknown): GrantList {
  if (!Array.isArray(list)) return { grants: [], migrationIssues: [] };
  if (marked) {
    const grants: Grant[] = [];
    for (const entry of list) {
      try {
        grants.push(validatePublicGrant(entry));
      } catch {
        // A grant that no longer validates (an unknown ecosystem, say) opens nothing.
      }
    }
    return { grants, migrationIssues: readMigrationIssues(stored) };
  }
  // Entries that are no grants stay as `null` so that the issue ids keep the stored indexes.
  const raw = list.map(legacyPublicGrant) as unknown as Grant[];
  const migrated = migrateStoredLists({ read: raw });
  return { grants: migrated.grants.read, migrationIssues: migrated.issues };
}

/** Public access that is off and shows no groups. */
function noPublicAccess(): PublicAccess {
  return { grants: [], migrationIssues: [], group_display: "off" };
}

/** What a stored `public-access` value holds: marked values as stored, 0.5.0 ones translated. */
export function parsePublicAccess(value: unknown): PublicAccess {
  if (!isRecord(value)) return noPublicAccess();
  return {
    ...readGrantList(value.grants, hasGrantSyntax(value), value.migrationIssues),
    group_display: readGroupDisplay(value.group_display),
  };
}

/**
 * The public grants of a stored value (marked values as stored, 0.5.0 ones translated); `[]`
 * when it is unreadable.
 */
export function normalizePublicGrants(value: unknown): Grant[] {
  return parsePublicAccess(value).grants;
}

/** The stored form of the public grants (always marked; issues only when there are any). */
export function storedPublicAccess(access: PublicAccess): StoredPublicAccess {
  return {
    grants: access.grants.map((g) => ({ ...g, transitive: g.transitive === true })),
    grantSyntax: GRANT_SYNTAX,
    ...storedIssues(access.migrationIssues),
    ...storedGroupDisplay(access.group_display),
  };
}

const publicCache = new IsolateCache<PublicAccess>();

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
 * The public grants with their migration issues; empty (public access off) when the value is
 * missing or unreadable. Served from the isolate cache for up to 60 seconds unless `fresh`;
 * {@link writePublicGrants} updates it.
 */
export async function readPublicAccess(
  env: PublicEnv,
  options: ReadPublicOptions = {},
): Promise<PublicAccess> {
  const now = options.now ?? Date.now();
  const cached = options.fresh ? undefined : publicCache.get(PUBLIC_ACCESS_KEY, now);
  if (cached !== undefined) return cached;
  const text = await env.AUTH.get(PUBLIC_ACCESS_KEY, "text");
  let access = noPublicAccess();
  if (text !== null) {
    try {
      access = parsePublicAccess(JSON.parse(text));
    } catch {
      access = noPublicAccess();
    }
  }
  publicCache.set(PUBLIC_ACCESS_KEY, access, now);
  return access;
}

/** The active public grants; `[]` (public access off) when the value is missing or unreadable. */
export async function readPublicGrants(
  env: PublicEnv,
  options: ReadPublicOptions = {},
): Promise<Grant[]> {
  return (await readPublicAccess(env, options)).grants;
}

/**
 * Writes the default public registry (no TTL, marked as grants in the shared syntax) and caches
 * it in this isolate. The value is replaced as a whole: a caller that changes one part of it
 * passes the others as it read them.
 */
export async function writePublicAccess(
  env: PublicEnv,
  access: PublicAccess,
  now: number = Date.now(),
): Promise<void> {
  const stored = storedPublicAccess(access);
  await env.AUTH.put(PUBLIC_ACCESS_KEY, JSON.stringify(stored));
  publicCache.set(
    PUBLIC_ACCESS_KEY,
    {
      grants: stored.grants,
      migrationIssues: stored.migrationIssues ?? [],
      group_display: access.group_display,
    },
    now,
  );
}

/**
 * Writes the public grants alone: the rest of the stored value is kept, the migration issues
 * unless `migrationIssues` replaces them.
 */
export async function writePublicGrants(
  env: PublicEnv,
  grants: readonly Grant[],
  now: number = Date.now(),
  migrationIssues?: readonly MigrationIssue[],
): Promise<void> {
  const access = await readPublicAccess(env, { fresh: true });
  await writePublicAccess(
    env,
    {
      ...access,
      grants: [...grants],
      migrationIssues: [...(migrationIssues ?? access.migrationIssues)],
    },
    now,
  );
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
  /** How much of the package groups its landing page and package pages show. */
  group_display: GroupDisplay;
  /** 0.5.0 grants of this repository the migration narrowed or could not translate. */
  migrationIssues: MigrationIssue[];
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

/**
 * One stored repository, or `null` when it does not validate (it is then left out). `marked`:
 * the container holds grants in the shared syntax.
 */
function readRepository(value: unknown, marked: boolean): PublicRepository | null {
  if (!isRecord(value) || typeof value.id !== "string" || !isSlug(value.id)) return null;
  const hosts = Array.isArray(value.hosts)
    ? value.hosts.map(normalizeHost).filter((h): h is string => h !== null)
    : [];
  const name =
    typeof value.name === "string" && value.name.trim() !== "" ? value.name.trim() : value.id;
  const { grants, migrationIssues } = readGrantList(value.grants, marked, value.migrationIssues);
  const group_display = readGroupDisplay(value.group_display);
  return { id: value.id, name, hosts, grants, group_display, migrationIssues };
}

/** `public-repositories` as stored (0.6.0): the marker sits on the container. */
export interface StoredPublicRepositories {
  repositories: (Omit<PublicRepository, "migrationIssues" | "group_display"> & {
    migrationIssues?: MigrationIssue[];
    group_display?: GroupDisplay;
  })[];
  grantSyntax: typeof GRANT_SYNTAX;
}

/**
 * The repositories of a stored value, sorted by id: valid ones only, a host claimed twice
 * served by the first repository; marked values as stored, 0.5.0 ones translated.
 */
export function parsePublicRepositories(value: unknown): PublicRepository[] {
  const repositories: PublicRepository[] = [];
  const list = isRecord(value) && Array.isArray(value.repositories) ? value.repositories : [];
  const marked = hasGrantSyntax(value);
  const seen = new Set<string>();
  for (const entry of list) {
    const repository = readRepository(entry, marked);
    if (repository === null || repositories.some((r) => r.id === repository.id)) continue;
    repository.hosts = repository.hosts.filter((h) => !seen.has(h));
    for (const h of repository.hosts) seen.add(h);
    repositories.push(repository);
  }
  return repositories.sort((a, b) => byteOrder(a.id, b.id));
}

/** The stored form of the repositories (marked; issues per repository, only when any). */
export function storedPublicRepositories(
  repositories: readonly PublicRepository[],
): StoredPublicRepositories {
  const sorted = [...repositories].sort((a, b) => byteOrder(a.id, b.id));
  return {
    repositories: sorted.map(({ migrationIssues, group_display, ...rest }) => ({
      ...rest,
      grants: rest.grants.map((g) => ({ ...g, transitive: g.transitive === true })),
      ...storedIssues(migrationIssues),
      ...storedGroupDisplay(group_display),
    })),
    grantSyntax: GRANT_SYNTAX,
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
      repositories = parsePublicRepositories(JSON.parse(text));
    } catch {
      repositories = [];
    }
  }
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
  await env.AUTH.put(PUBLIC_REPOSITORIES_KEY, JSON.stringify(storedPublicRepositories(sorted)));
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
 * Validates "Add to public" proposals (`transitive: false`, a dependency grant each) and drops
 * the repeats within them; every proposal is checked before anything is written.
 */
function proposalGrants(eco: string, name: string, versions: string | readonly string[]): Grant[] {
  const texts = typeof versions === "string" ? [versions] : versions;
  if (texts.length === 0) {
    throw new ValidationError("invalid_request", "Give at least one version expression to add.");
  }
  const grants: Grant[] = [];
  for (const text of texts) {
    const grant = validatePublicGrant({
      eco,
      package: name,
      versions: text,
      transitive: false,
      dependency: true,
    });
    if (!hasGrant(grants, grant.eco, grant.package, grant.versions)) grants.push(grant);
  }
  return grants;
}

/** The proposals that are not in `existing` yet. */
function newGrants(existing: readonly Grant[], proposals: readonly Grant[]): Grant[] {
  return proposals.filter((g) => !hasGrant(existing, g.eco, g.package, g.versions));
}

/**
 * "Add to public" for one public repository, like {@link addPublicGrant}: `null` when the
 * repository does not exist, otherwise whether a grant was added.
 */
export async function addRepositoryGrant(
  env: PublicEnv,
  id: string,
  eco: string,
  name: string,
  versions: string | readonly string[],
): Promise<boolean | null> {
  const proposals = proposalGrants(eco, name, versions);
  const repositories = await readPublicRepositories(env, { fresh: true });
  const repository = repositories.find((r) => r.id === id);
  if (repository === undefined) return null;
  const added = newGrants(repository.grants, proposals);
  if (added.length === 0) return false;
  await writePublicRepositories(
    env,
    repositories.map((r) => (r.id === id ? { ...r, grants: [...r.grants, ...added] } : r)),
  );
  return true;
}

/** Fields of a repository in a request body (docs/api.md 6.26–6.29). */
const REPOSITORY_FIELDS = new Set([
  "id",
  "name",
  "hosts",
  "grants",
  "group_display",
  "dependencies",
  "migrationIssues",
  "resolveMigrationIssues",
]);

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
  // A new repository has no issues (the ids are only checked for their type); an existing one
  // keeps those the request does not settle, and drops the narrowed ones whose grant went.
  const resolved = parseResolveMigrationIssues(body);
  const migrationIssues =
    current === undefined
      ? []
      : reconcileMigrationIssues(current.migrationIssues, { read: grants }, resolved);
  const group_display = parseGroupDisplay(body, current?.group_display ?? "off");
  return { id, name, hosts, grants, group_display, migrationIssues };
}

/**
 * The package summaries with `public` set on each package a public grant covers in one of its
 * listed versions, and `publicIn` naming the registries that do ("default" for the default
 * one, a repository's name otherwise), for the "public" badges of the panel's lists (a package opened only through
 * the dependencies of a transitive public grant is not marked). The list unchanged when the
 * public grants cannot be read.
 */
export async function markPublic<
  T extends { eco: Eco; name: string; versions: readonly { version: string }[] },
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
  // Each registry's grants are parsed once per ecosystem, not once per package.
  const compiled = registries.map((r) => {
    const byEco = new Map<Eco, CompiledGrants>();
    return (eco: Eco): CompiledGrants => {
      let hit = byEco.get(eco);
      if (hit === undefined) byEco.set(eco, (hit = compileGrants(r.grants, ADAPTERS[eco])));
      return hit;
    };
  });
  return packages.map((p) => {
    const publicIn = registries
      .filter((_, i) =>
        p.versions.some((v) =>
          (compiled[i] as (eco: Eco) => CompiledGrants)(p.eco).allows(p.name, v.version),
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
  const compiled = compileGrants(own, adapter);
  const covered = (name: string, version: string) => compiled.allows(name, version);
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

/**
 * The canonical text of a grant `versions` expression of an ecosystem (what grants store); the
 * trimmed text itself when it does not parse, so that it is never equal to a stored one.
 */
function canonicalVersions(eco: Eco, versions: string): string {
  const parsed = parseGrantVersions(versions, ADAPTERS[eco]);
  return parsed.ok ? formatGrantVersions(parsed.value) : versions.trim();
}

/**
 * Whether the list holds a grant for exactly this package and expression (compared in canonical
 * form, so `1.*  ||  2.*` and `1.* || 2.*` are the same). Only active grants are in a list;
 * inactive ones (migration issues) never take part.
 */
export function hasGrant(
  grants: readonly Grant[],
  eco: Eco,
  name: string,
  versions: string,
): boolean {
  const wanted = canonicalVersions(eco, versions);
  return grants.some(
    (g) =>
      g.eco === eco &&
      foldCase(eco, g.package) === foldCase(eco, name) &&
      canonicalVersions(eco, g.versions) === wanted,
  );
}

/** What a declared constraint becomes as a grant, or why it cannot. */
export type ConstraintTranslation = { versions: string } | { reason: string };

/**
 * The grant expression a dependency constraint of a manifest becomes, translated by the
 * ecosystem's adapter (a native `*` or empty constraint is `>=0.0.0`, never the literal `*`,
 * which would also open prereleases and future breaking releases), or the reason it cannot be
 * expressed in the grant syntax.
 */
export function translateConstraint(eco: Eco, constraint: string): ConstraintTranslation {
  const adapter = ADAPTERS[eco];
  const native = constraint.trim() === "" ? "*" : constraint.trim();
  const translated = adapter.translateLegacyVersions(native);
  if (translated.status === "unsupported" || translated.versions === null) {
    // The translator words its reasons for stored grants ("did not parse in 0.5.0"); a manifest
    // constraint has no Worker version to speak of.
    const reason = (translated.reason ?? "it cannot be expressed in the grant syntax").replace(
      "it did not parse in 0.5.0 and matched no version",
      "it is not a version requirement the grant syntax can express",
    );
    return { reason };
  }
  const parsed = parseGrantVersions(translated.versions, adapter);
  if (!parsed.ok) return { reason: describeGrantVersionsError(parsed.error) };
  if (isAllVersions(parsed.value)) {
    return { reason: "it would open every version, prereleases included" };
  }
  // A dependency never opens dev builds (see `walkDependencies`), so no proposal does either.
  if (hasDevClause(parsed.value)) return { reason: "it would open dev builds" };
  return { versions: formatGrantVersions(parsed.value) };
}

/** The grant expression of a constraint, `null` when it cannot be expressed. */
export function constraintToGrantVersions(eco: Eco, constraint: string): string | null {
  const translation = translateConstraint(eco, constraint);
  return "versions" in translation ? translation.versions : null;
}

/** One grant "Add to public" proposes for a dependency. */
export interface DependencyProposal {
  /** The grant expression, canonical. */
  versions: string;
  /** The declared constraints (as written) that translate to it. */
  constraints: string[];
  /** The versions anonymous clients cannot reach yet that it covers, highest first. */
  covers: string[];
  /** Whether the package has this grant already (nothing to add). */
  granted: boolean;
}

/** A declared constraint that is not proposed, and why. */
export interface UntranslatableConstraint {
  constraint: string;
  reason: string;
}

/** What "Add to public" offers for one dependency. */
export interface DependencyProposals {
  /** One per distinct expression, in the order of the constraints. */
  proposals: DependencyProposal[];
  untranslatable: UntranslatableConstraint[];
  /** The missing versions no proposal covers: they stay unavailable whatever is added. */
  uncovered: string[];
}

/**
 * The proposals of a dependency (docs/spec.md, `/admin/public`): every declared constraint
 * translated into the grant syntax (a constraint that cannot be is listed, never proposed), with
 * the missing versions each covers (`matchesGrantVersions`) and the missing versions that stay
 * unreachable when every proposal is added.
 */
export function dependencyProposals(
  dep: PublicDependency,
  grants: readonly Grant[],
): DependencyProposals {
  const adapter = ADAPTERS[dep.eco];
  const proposals: DependencyProposal[] = [];
  const untranslatable: UntranslatableConstraint[] = [];
  const seen = new Set<string>();
  for (const constraint of dep.constraints) {
    if (seen.has(constraint)) continue;
    seen.add(constraint);
    const translation = translateConstraint(dep.eco, constraint);
    if ("reason" in translation) {
      untranslatable.push({ constraint, reason: translation.reason });
      continue;
    }
    const existing = proposals.find((p) => p.versions === translation.versions);
    if (existing !== undefined) {
      existing.constraints.push(constraint);
      continue;
    }
    const parsed = parseGrantVersions(translation.versions, adapter);
    const covers = parsed.ok
      ? dep.missing.filter((v) => matchesGrantVersions(parsed.value, v, adapter))
      : [];
    proposals.push({
      versions: translation.versions,
      constraints: [constraint],
      covers,
      granted: hasGrant(grants, dep.eco, dep.name, translation.versions),
    });
  }
  const uncovered = dep.missing.filter((v) => !proposals.some((p) => p.covers.includes(v)));
  return { proposals, untranslatable, uncovered };
}

/** Whether the server accepts a proposal: not granted yet and covering a missing version. */
export function isAddableProposal(p: Pick<DependencyProposal, "granted" | "covers">): boolean {
  return !p.granted && p.covers.length > 0;
}

/**
 * The proposals the server accepts for a dependency right now: those not granted yet that cover
 * a version anonymous clients cannot reach.
 */
export function addableProposals(
  dep: PublicDependency,
  grants: readonly Grant[],
): DependencyProposal[] {
  return dependencyProposals(dep, grants).proposals.filter(isAddableProposal);
}

/**
 * Adds public grants (`transitive: false`, dependency grants) for one package unless the same
 * package and expression is a public grant already; returns whether any was added. Every
 * proposal is validated first (`400 invalid_request` for one that does not validate) and the
 * grants are written once. The list is read from KV, not the isolate cache, so that two quick
 * additions do not undo each other here; the migration issues are kept.
 */
export async function addPublicGrant(
  env: PublicEnv,
  eco: string,
  name: string,
  versions: string | readonly string[],
): Promise<boolean> {
  // Added for a public package that needs it: listed under that package's dependencies.
  const proposals = proposalGrants(eco, name, versions);
  const access = await readPublicAccess(env, { fresh: true });
  const added = newGrants(access.grants, proposals);
  if (added.length === 0) return false;
  await writePublicAccess(env, { ...access, grants: [...access.grants, ...added] });
  return true;
}

/** What the server needs to recompute the proposals of a dependency. */
export type ProposalEnv = Pick<Env, "AUTH" | "R2_BUCKET" | "ECOSYSTEMS">;

/**
 * The proposals of a form post that may be written now ("Add to public", docs/spec.md): the
 * dependency's proposals are recomputed from the current grants and dependency graph, and every
 * selected expression must be one of them (compared in canonical form) or a grant of the package
 * already (then skipped). Anything else is `400 invalid_request` and nothing is written; so is an
 * empty selection, which never means `*`. Returns the stored name of the dependency and the
 * canonical expressions still to add, without repeats.
 */
async function verifiedProposals(
  env: ProposalEnv,
  grants: readonly Grant[],
  eco: string,
  name: string,
  selected: readonly string[],
): Promise<{ name: string; versions: string[] }> {
  if (selected.length === 0) {
    throw new ValidationError("invalid_request", "Select at least one proposal to add.");
  }
  // Each expression is validated as the dependency grant it would become.
  const requested = selected.map((versions) =>
    validatePublicGrant({ eco, package: name, versions, transitive: false, dependency: true }),
  );
  const first = requested[0] as Grant;
  const dependency = (await publicDependencies(env, grants)).find(
    (dep) => dep.eco === first.eco && foldCase(dep.eco, dep.name) === foldCase(first.eco, name),
  );
  if (dependency === undefined) {
    throw new ValidationError(
      "invalid_request",
      `\`${name}\` is not a dependency of the public packages of this registry; reload the page.`,
    );
  }
  // Only what the page offers: not granted yet and covering a version still unreachable.
  const proposals = addableProposals(dependency, grants);
  const versions: string[] = [];
  for (const grant of requested) {
    if (hasGrant(grants, dependency.eco, dependency.name, grant.versions)) continue;
    if (!proposals.some((p) => p.versions === grant.versions)) {
      throw new ValidationError(
        "invalid_request",
        `\`${grant.versions}\` is not a current proposal for \`${dependency.name}\`; reload the page and select again.`,
      );
    }
    if (!versions.includes(grant.versions)) versions.push(grant.versions);
  }
  return { name: dependency.name, versions };
}

/**
 * "Add to public" for the default registry: adds the selected proposals of a dependency after
 * verifying them (see {@link verifiedProposals}), `transitive: false`, dependency grants, in one
 * write. Returns whether anything was added (`false`: all were granted already).
 */
export async function addPublicProposals(
  env: ProposalEnv,
  eco: string,
  name: string,
  selected: readonly string[],
): Promise<boolean> {
  const grants = await readPublicGrants(env, { fresh: true });
  const accepted = await verifiedProposals(env, grants, eco, name, selected);
  if (accepted.versions.length === 0) return false;
  return addPublicGrant(env, eco, accepted.name, accepted.versions);
}

/**
 * "Add to public" for one public repository, like {@link addPublicProposals}: `null` when the
 * repository does not exist.
 */
export async function addRepositoryProposals(
  env: ProposalEnv,
  id: string,
  eco: string,
  name: string,
  selected: readonly string[],
): Promise<boolean | null> {
  const repository = (await readPublicRepositories(env, { fresh: true })).find((r) => r.id === id);
  if (repository === undefined) return null;
  const accepted = await verifiedProposals(env, repository.grants, eco, name, selected);
  if (accepted.versions.length === 0) return false;
  return addRepositoryGrant(env, id, eco, accepted.name, accepted.versions);
}

/**
 * Fields `PUT /api/v2/public-access` accepts; `dependencies` and an echoed `migrationIssues` are
 * ignored, `resolveMigrationIssues` is read by the caller (docs/api.md 6.25).
 */
const PUT_FIELDS = new Set([
  "grants",
  "group_display",
  "dependencies",
  "migrationIssues",
  "resolveMigrationIssues",
]);

/**
 * Validates the body of `PUT /api/v2/public-access` and returns the new grants and, when given,
 * the display of the groups (`400` for an invalid grant, naming it as a `read` grant, for an
 * unknown display and for a malformed `resolveMigrationIssues`).
 */
export function parsePublicAccessBody(body: Record<string, unknown>): {
  grants: Grant[];
  group_display: GroupDisplay | undefined;
} {
  for (const key of Object.keys(body)) {
    if (!PUT_FIELDS.has(key)) {
      throw new ValidationError("invalid_request", `Unknown field \`${key}\`.`);
    }
  }
  if (body.grants === undefined) {
    throw new ValidationError("invalid_request", "`grants` is required.");
  }
  parseResolveMigrationIssues(body);
  const group_display = parseGroupDisplay(body, undefined);
  return { grants: validatePublicGrants(body.grants), group_display };
}

/**
 * `PATCH /api/v2/public-access` (docs/api.md 6.25.2): sets how much of the package groups the
 * default registry shows and leaves its grants alone.
 */
export async function patchPublicAccess(
  env: PublicEnv,
  body: Record<string, unknown>,
): Promise<PublicAccess> {
  const unknown = Object.keys(body).find((key) => key !== "group_display");
  if (unknown !== undefined) {
    throw new ValidationError("invalid_request", `Unknown field \`${unknown}\`.`);
  }
  const group_display = parseGroupDisplay(body, undefined);
  if (group_display === undefined) {
    throw new ValidationError("invalid_request", "`group_display` is required.");
  }
  const access = { ...(await readPublicAccess(env, { fresh: true })), group_display };
  await writePublicAccess(env, access);
  return access;
}

/**
 * Replaces the public grants and settles the migration issues (docs/api.md 5.4): the ids in
 * `resolved` go, narrowed issues whose result grant left the list go, the rest stay. The
 * display of the groups is kept unless `display` changes it. Returns what is stored now.
 */
export async function replacePublicGrants(
  env: PublicEnv,
  grants: readonly Grant[],
  resolved: readonly string[],
  display?: GroupDisplay,
): Promise<PublicAccess> {
  const access = await readPublicAccess(env, { fresh: true });
  const next: PublicAccess = {
    grants: [...grants],
    migrationIssues: reconcileMigrationIssues(access.migrationIssues, { read: grants }, resolved),
    group_display: display ?? access.group_display,
  };
  await writePublicAccess(env, next);
  return next;
}

/**
 * The panel's actions on a migration issue of the default registry (docs/api.md 5.4), written
 * like `PUT /api/v2/public-access` with `resolveMigrationIssues`: "Replace with…" adds the
 * corrected grant (validated with the list, nothing written when it is invalid) and drops the
 * issue in one write.
 */
export async function settlePublicIssue(
  env: PublicEnv,
  id: string,
  action: IssueAction,
  versions = "",
): Promise<void> {
  const access = await readPublicAccess(env, { fresh: true });
  const { replacement } = planIssueAction(access.migrationIssues, id, action, versions);
  const grants =
    replacement === null ? access.grants : validatePublicGrants([...access.grants, replacement]);
  await replacePublicGrants(env, grants, [id]);
}

/**
 * {@link settlePublicIssue} for one public repository, written like `PATCH
 * /api/v2/public-repositories/<id>`; `null` when the repository does not exist.
 */
export async function settleRepositoryIssue(
  env: PublicEnv,
  repositoryId: string,
  id: string,
  action: IssueAction,
  versions: string,
  mainHost: string,
): Promise<PublicRepository | null> {
  const repositories = await readPublicRepositories(env, { fresh: true });
  const current = repositories.find((r) => r.id === repositoryId);
  if (current === undefined) return null;
  const { replacement } = planIssueAction(current.migrationIssues, id, action, versions);
  const body: Record<string, unknown> = { resolveMigrationIssues: [id] };
  if (replacement !== null) body.grants = [...current.grants, replacement];
  const repository = parseRepositoryBody(body, repositories, mainHost, current);
  await writePublicRepositories(
    env,
    repositories.map((r) => (r.id === repository.id ? repository : r)),
  );
  return repository;
}
