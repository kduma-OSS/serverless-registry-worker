/**
 * The `/api/v1` surface (docs/api.md). Requests are processed in the order of section 1.4:
 * client version check, routing, body parsing, authentication, kind check, then the endpoint.
 * Every response carries `X-Min-Client-Version`.
 */

import type { Eco } from "./adapters/types";
import { backfillDigests } from "./core/backfill";
import {
  addSecret,
  createCredential,
  deletePackage,
  updateSecret,
  deleteVersion,
  expireSecret,
  listCredentialViews,
  readCredentialView,
  reindex,
  removeCredential,
  requireAdapter,
  updateGrants,
  unyank,
  yank,
} from "./core/admin";
import {
  authenticate,
  emptyGrants,
  hasRole,
  includesPublicGrants,
  legacyGrants,
  opRole,
  primaryKind,
  sessionIdentity,
  type AdminOp,
  type Identity,
  type Kind,
  type KindHint,
} from "./core/auth";
import { acceptBucket, bucketProblem } from "./core/bucket";
import {
  hiddenEcos,
  type HiddenEcos,
  requireCompleteGrants,
  requireKnownEco,
  visible,
  visibleCredential,
  visibleGrants,
} from "./core/clientFilter";
import { identityMayModify } from "./core/modify";
import { publicUrl } from "./core/config";
import { createLoginSession, opsAllow, pollLoginSession } from "./core/login";
import { ValidationError } from "./core/errors";
import { parseResolveMigrationIssues } from "./core/grantStorage";
import { lookupRepository } from "./core/github";
import { errorResponse, jsonResponse } from "./core/http";
import { getPackage, listPackages } from "./core/packages";
import {
  createPublicRepository,
  parsePublicAccessBody,
  patchPublicAccess,
  parseRepositoryBody,
  publicDependencies,
  readPublicAccess,
  readPublicRepositories,
  replacePublicGrants,
  writePublicRepositories,
  type PublicAccess,
  type PublicAccessView,
  type PublicDependency,
  type PublicRepository,
} from "./core/public";
import { commit, init } from "./core/publish";
import {
  deleteTag,
  pruneRepository,
  putTag,
  scanRepository,
  type RepositoryTarget,
} from "./core/repository/operations";
import { compareVersions, parseVersion } from "./core/semver";
import type { Env } from "./env";
import { Router, type Params } from "./router";
import { MIN_CLIENT_VERSION, SCHEMA_VERSION, VERSION } from "./version";

/** Path prefix of the first API version (and of the operations that stayed in it). */
export const API_PREFIX = "/api/v1";

/** Path prefix of the second API version (Worker 0.6.0): the operations that manage grants. */
export const API_PREFIX_V2 = "/api/v2";

/** Whether a path is under one of the API prefixes (or is one). */
export function isApiPath(path: string): boolean {
  return [API_PREFIX, API_PREFIX_V2].some(
    (prefix) => path === prefix || path.startsWith(`${prefix}/`),
  );
}

/**
 * The part of an API path after its version prefix (`/packages/npm/x`), or `null` for a path
 * outside the API.
 */
export function apiRest(path: string): string | null {
  for (const prefix of [API_PREFIX, API_PREFIX_V2]) {
    if (path === prefix) return "";
    if (path.startsWith(`${prefix}/`)) return path.slice(prefix.length);
  }
  return null;
}

/** The one endpoint that names its ecosystem in the body. */
const INIT_PATH = `${API_PREFIX}/publish/init`;

/** Headers on every `/api/v1` response. */
export const API_HEADERS: Readonly<Record<string, string>> = {
  "x-min-client-version": MIN_CLIENT_VERSION,
};

/** Request bodies are limited to 4 MiB. */
export const MAX_BODY_BYTES = 4 * 1024 * 1024;

/** A semver version as the CLI sends it: no leading `v`. */
const CLIENT_VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** Everything an endpoint handler gets. */
export interface ApiContext {
  env: Env;
  request: Request;
  params: Params;
  body: Record<string, unknown>;
  /** The caller; a placeholder that is never read for endpoints without authentication. */
  identity: Identity;
  now: Date;
  /** `PUBLIC_URL`, or the request's origin when it is not set. */
  publicUrl: string;
  /** The ecosystems the client is too old to know (docs/api.md section 3). */
  hidden: HiddenEcos;
  /** Outgoing requests (GitHub); injectable for tests. */
  fetch: typeof fetch;
}

interface ApiResult {
  status: number;
  body: unknown;
}

interface ApiRoute {
  /** `none`: no credential; `any`: every kind; otherwise the kinds allowed. */
  auth: "none" | "any" | readonly Kind[];
  /**
   * What an admin login token (`identity.ops`, docs/api.md 2.6) may do here. Absent: nothing, the
   * route answers `403`. `"any"`: the route is open to it. Otherwise the operation the token
   * must have approved for the `eco`, `name` (and, with `version`, `version`) of the path.
   */
  ops?: "any" | { op: AdminOp["op"]; version: boolean };
  /**
   * The operation moved to `/api/v2` (docs/api.md 1.1): the route keeps its authentication, so
   * `401` and `403` come first, and its handler answers `410 gone`. Its body is not parsed.
   */
  retired?: true;
  handler: (c: ApiContext) => Promise<ApiResult> | ApiResult;
}

const ok = (body: unknown): ApiResult => ({ status: 200, body });
const created = (body: unknown): ApiResult => ({ status: 201, body });

const ADMIN: readonly Kind[] = ["admin"];
const READERS: readonly Kind[] = ["read", "admin", "yank", "delete"];
const YANKERS: readonly Kind[] = ["admin", "yank"];
const DELETERS: readonly Kind[] = ["admin", "delete"];
const PUBLISHERS: readonly Kind[] = ["publish"];

const p = (c: ApiContext, name: string): string => c.params[name] ?? "";

/**
 * The public grants with what their versions depend on (docs/api.md 6.24); no dependencies
 * while the bucket is not the installation's own, so the page still works to turn access off.
 */
async function publicAccessView(env: Env, access: PublicAccess): Promise<PublicAccessView> {
  const dependencies =
    (await bucketProblem(env)) === null ? await publicDependencies(env, access.grants) : [];
  return { ...access, dependencies };
}

/**
 * The answer to a write that has already stored `access` (docs/api.md 6.25): a failing read of
 * the dependency graphs gives no dependencies rather than an error after a successful write.
 */
async function writtenPublicAccessView(env: Env, access: PublicAccess): Promise<PublicAccessView> {
  try {
    return await publicAccessView(env, access);
  } catch {
    return { ...access, dependencies: [] };
  }
}

/** What the public versions of one repository depend on; none while the bucket check fails. */
async function repositoryDependencies(
  env: Env,
  repository: PublicRepository,
): Promise<PublicDependency[]> {
  try {
    return (await bucketProblem(env)) === null
      ? await publicDependencies(env, repository.grants)
      : [];
  } catch {
    return [];
  }
}

/** One public repository read from KV, or `404 not_found`. */
async function requireRepository(env: Env, id: string): Promise<PublicRepository> {
  const found = (await readPublicRepositories(env, { fresh: true })).find((r) => r.id === id);
  if (found === undefined) throw new ValidationError("not_found", "Public repository not found.");
  return found;
}

/**
 * The kind a `_:gh.<jwt>` login must resolve to for a route (docs/api.md 2.5): `publish` for the
 * publishing endpoints, `admin` for routes that need the `admin` role alone, the roles of the
 * route for yank, unyank and delete (`admin` or `yank` / `delete`), otherwise `read`.
 */
function kindHintFor(auth: ApiRoute["auth"]): KindHint {
  if (auth === "none" || auth === "any") return "read";
  if (auth.includes("publish")) return "publish";
  if (auth === YANKERS || auth === DELETERS) return auth;
  return auth.length > 0 && auth.every((kind) => kind === "admin") ? "admin" : "read";
}

/**
 * Throws `403 forbidden` unless the caller's grants allow the yank, unyank or delete: an `admin`
 * may do all of them anywhere, a `yank` (also for unyank) or `delete` credential only what its
 * grants of that role cover now. A login token was approved against the grants of that moment and
 * is checked by the router against its operations, but its credential's current grants decide
 * here too, so narrowing a credential's grants after an approval takes effect.
 */
function requireMayModify(
  c: ApiContext,
  op: AdminOp["op"],
  eco: string,
  name: string,
  version?: string,
): void {
  const target = {
    op,
    eco: eco as Eco,
    package: name,
    ...(version === undefined ? {} : { version }),
  };
  if (!identityMayModify(c.env, c.identity, target)) {
    throw new ValidationError(
      "forbidden",
      `This credential's ${opRole(op)} grants do not cover ${version === undefined ? "this package" : "this version"}.`,
    );
  }
}

/** The package of the path, for the endpoints that only repositories have. */
function repositoryTarget(c: ApiContext): RepositoryTarget {
  const adapter = requireAdapter(c.env, p(c, "eco"));
  const name = adapter.storedName?.(p(c, "name")) ?? p(c, "name");
  return { adapter, name, now: c.now, publicUrl: c.publicUrl };
}

/**
 * The operations that moved to `/api/v2` in Worker 0.6.0 (docs/api.md 1.1): method, path after
 * the prefix, and the route. They are registered under `/api/v2` as they are and under `/api/v1`
 * as retired routes with the same authentication.
 */
const MOVED: readonly (readonly [string, string, ApiRoute])[] = [
  [
    "GET",
    "/public-access",
    {
      auth: ADMIN,
      handler: async (c) =>
        ok(
          visibleGrants(
            c.hidden,
            await publicAccessView(c.env, await readPublicAccess(c.env, { fresh: true })),
          ),
        ),
    },
  ],
  [
    "PUT",
    "/public-access",
    {
      auth: ADMIN,
      handler: async (c) => {
        if (c.hidden.size > 0) {
          requireCompleteGrants(c.hidden, (await readPublicAccess(c.env, { fresh: true })).grants);
        }
        const { grants, group_display } = parsePublicAccessBody(c.body);
        const access = await replacePublicGrants(
          c.env,
          grants,
          parseResolveMigrationIssues(c.body),
          group_display,
        );
        return ok(visibleGrants(c.hidden, await writtenPublicAccessView(c.env, access)));
      },
    },
  ],
  [
    "DELETE",
    "/public-access",
    {
      auth: ADMIN,
      handler: async (c) => {
        if (c.hidden.size > 0) {
          requireCompleteGrants(c.hidden, (await readPublicAccess(c.env, { fresh: true })).grants);
        }
        const access = await replacePublicGrants(c.env, [], []);
        return ok(visibleGrants(c.hidden, { ...access, dependencies: [] }));
      },
    },
  ],
  [
    "GET",
    "/public-repositories",
    {
      auth: ADMIN,
      handler: async (c) => {
        const repositories = await readPublicRepositories(c.env, { fresh: true });
        return ok({ repositories: repositories.map((r) => visibleGrants(c.hidden, r)) });
      },
    },
  ],
  [
    "POST",
    "/public-repositories",
    {
      auth: ADMIN,
      handler: async (c) => {
        const repository = await createPublicRepository(c.env, c.body, new URL(c.publicUrl).host);
        return created({
          repository: visibleGrants(c.hidden, repository),
          dependencies: await repositoryDependencies(c.env, repository),
        });
      },
    },
  ],
  [
    "GET",
    "/public-repositories/:id",
    {
      auth: ADMIN,
      handler: async (c) => {
        const repository = await requireRepository(c.env, p(c, "id"));
        return ok({
          repository: visibleGrants(c.hidden, repository),
          dependencies: await repositoryDependencies(c.env, repository),
        });
      },
    },
  ],
  [
    "PATCH",
    "/public-repositories/:id",
    {
      auth: ADMIN,
      handler: async (c) => {
        const repositories = await readPublicRepositories(c.env, { fresh: true });
        const current = repositories.find((r) => r.id === p(c, "id"));
        if (current === undefined) {
          throw new ValidationError("not_found", "Public repository not found.");
        }
        requireCompleteGrants(c.hidden, current.grants);
        const repository = parseRepositoryBody(
          c.body,
          repositories,
          new URL(c.publicUrl).host,
          current,
        );
        await writePublicRepositories(
          c.env,
          repositories.map((r) => (r.id === repository.id ? repository : r)),
        );
        return ok({
          repository: visibleGrants(c.hidden, repository),
          dependencies: await repositoryDependencies(c.env, repository),
        });
      },
    },
  ],
  [
    "DELETE",
    "/public-repositories/:id",
    {
      auth: ADMIN,
      handler: async (c) => {
        const repositories = await readPublicRepositories(c.env, { fresh: true });
        const id = p(c, "id");
        if (!repositories.some((r) => r.id === id)) {
          throw new ValidationError("not_found", "Public repository not found.");
        }
        await writePublicRepositories(
          c.env,
          repositories.filter((r) => r.id !== id),
        );
        return ok({ id, deleted: true });
      },
    },
  ],
  [
    "GET",
    "/credentials",
    {
      auth: ADMIN,
      handler: async (c) => {
        const { credentials } = await listCredentialViews(c.env);
        return ok({ credentials: credentials.map((view) => visibleCredential(c.hidden, view)) });
      },
    },
  ],
  [
    "POST",
    "/credentials",
    {
      auth: ADMIN,
      handler: async (c) => {
        const { credential, ...secret } = await createCredential(c.env, c.body, c.now);
        return created({ credential: visibleCredential(c.hidden, credential), ...secret });
      },
    },
  ],
  [
    "GET",
    "/credentials/:project",
    {
      auth: ADMIN,
      handler: async (c) =>
        ok(visibleCredential(c.hidden, await readCredentialView(c.env, p(c, "project")))),
    },
  ],
  [
    "PATCH",
    "/credentials/:project",
    {
      auth: ADMIN,
      handler: async (c) => {
        const project = p(c, "project");
        if (c.hidden.size > 0) {
          const { read_grants, publish_grants, yank_grants, delete_grants } =
            await readCredentialView(c.env, project);
          requireCompleteGrants(c.hidden, [
            ...read_grants,
            ...publish_grants,
            ...yank_grants,
            ...delete_grants,
          ]);
        }
        return ok(visibleCredential(c.hidden, await updateGrants(c.env, project, c.body)));
      },
    },
  ],
  [
    "DELETE",
    "/credentials/:project",
    { auth: ADMIN, handler: async (c) => ok(await removeCredential(c.env, p(c, "project"))) },
  ],
];

/** The `410 gone` of a retired `/api/v1` route (docs/api.md 1.1): the concrete path, no query. */
function gone(c: ApiContext): never {
  const path = new URL(c.request.url).pathname;
  const replacement = `${API_PREFIX_V2}${apiRest(path) ?? ""}`;
  throw new ValidationError(
    "gone",
    `\`${c.request.method} ${path}\` moved to \`${replacement}\` in Worker 0.6.0.`,
    { replacement },
  );
}

const routes = new Router<ApiRoute>()
  .add("GET", "/api/v1/version", {
    auth: "none",
    handler: () =>
      ok({
        version: VERSION,
        minClientVersion: MIN_CLIENT_VERSION,
        schemaVersion: SCHEMA_VERSION,
        apiVersions: ["v1", "v2"],
      }),
  })
  .add("GET", "/api/v1/whoami", {
    auth: "any",
    ops: "any",
    handler: (c) => {
      const { roles, scopes, ops } = c.identity;
      const grants = {
        read: visible(c.hidden, c.identity.grants.read),
        publish: visible(c.hidden, c.identity.grants.publish),
        yank: visible(c.hidden, c.identity.grants.yank),
        delete: visible(c.hidden, c.identity.grants.delete),
      };
      return ok({
        project: c.identity.project,
        kind: primaryKind(roles),
        grants: legacyGrants(roles, grants),
        roles,
        access: {
          ...(roles.includes("read") ? { read: grants.read } : {}),
          ...(roles.includes("publish") ? { publish: grants.publish } : {}),
          ...(roles.includes("yank") ? { yank: grants.yank } : {}),
          ...(roles.includes("delete") ? { delete: grants.delete } : {}),
        },
        include_public: roles.includes("read") && includesPublicGrants(c.identity.record),
        ...(scopes === undefined ? {} : { scopes: visible(c.hidden, scopes) }),
        ...(ops === undefined ? {} : { ops: visible(c.hidden, ops) }),
      });
    },
  })
  .add("POST", "/api/v1/bucket/accept", {
    auth: ADMIN,
    handler: async (c) => {
      await acceptBucket(c.env);
      return ok({ accepted: true });
    },
  })
  .add("POST", "/api/v1/auth/sessions", {
    auth: "none",
    handler: async (c) => created(await createLoginSession(c.env, c.body, c.publicUrl, c.now)),
  })
  .add("POST", "/api/v1/auth/sessions/poll", {
    auth: "none",
    handler: async (c) => {
      const result = await pollLoginSession(c.env, c.body, c.now);
      return result.status === "pending"
        ? { status: 202, body: { status: "pending" } }
        : ok({ status: "approved", ...result.issued });
    },
  })
  .add("POST", INIT_PATH, {
    auth: PUBLISHERS,
    handler: async (c) => ok(await init(c.env, c.identity, c.body, c.now)),
  })
  .add("POST", "/api/v1/publish/commit", {
    auth: PUBLISHERS,
    handler: async (c) =>
      created(
        await commit(c.env, c.identity, c.body, c.now, c.publicUrl, (eco) =>
          requireKnownEco(c.hidden, eco),
        ),
      ),
  })
  .add("GET", "/api/v1/packages", {
    auth: READERS,
    handler: async (c) => {
      const { packages } = await listPackages(c.env, c.identity);
      return ok({ packages: visible(c.hidden, packages) });
    },
  })
  .add("GET", "/api/v1/packages/:eco/:name", {
    auth: READERS,
    handler: async (c) => ok(await getPackage(c.env, c.identity, p(c, "eco"), p(c, "name"))),
  })
  .add("POST", "/api/v1/packages/:eco/:name/:version/yank", {
    auth: YANKERS,
    ops: { op: "yank", version: true },
    handler: async (c) => {
      requireMayModify(c, "yank", p(c, "eco"), p(c, "name"), p(c, "version"));
      const { env, now, publicUrl, identity } = c;
      return ok(
        await yank(env, p(c, "eco"), p(c, "name"), p(c, "version"), now, publicUrl, identity),
      );
    },
  })
  .add("POST", "/api/v1/packages/:eco/:name/:version/unyank", {
    auth: YANKERS,
    ops: { op: "unyank", version: true },
    handler: async (c) => {
      requireMayModify(c, "unyank", p(c, "eco"), p(c, "name"), p(c, "version"));
      const { env, now, publicUrl, identity } = c;
      return ok(
        await unyank(env, p(c, "eco"), p(c, "name"), p(c, "version"), now, publicUrl, identity),
      );
    },
  })
  .add("DELETE", "/api/v1/packages/:eco/:name/:version", {
    auth: DELETERS,
    ops: { op: "delete", version: true },
    handler: async (c) => {
      requireMayModify(c, "delete", p(c, "eco"), p(c, "name"), p(c, "version"));
      return ok(
        await deleteVersion(c.env, p(c, "eco"), p(c, "name"), p(c, "version"), c.now, c.publicUrl),
      );
    },
  })
  .add("DELETE", "/api/v1/packages/:eco/:name", {
    auth: DELETERS,
    ops: { op: "delete", version: false },
    handler: async (c) => {
      requireMayModify(c, "delete", p(c, "eco"), p(c, "name"));
      return ok(await deletePackage(c.env, p(c, "eco"), p(c, "name"), c.publicUrl, c.now));
    },
  })
  .add("POST", "/api/v1/packages/:eco/:name/reindex", {
    auth: ADMIN,
    handler: async (c) =>
      ok(await reindex(c.env, p(c, "eco"), p(c, "name"), c.now, c.publicUrl, c.body)),
  })
  .add("POST", "/api/v1/packages/:eco/:name/gc", {
    auth: ADMIN,
    handler: async (c) => ok(await scanRepository(c.env, repositoryTarget(c), c.body)),
  })
  .add("POST", "/api/v1/packages/:eco/:name/prune", {
    auth: DELETERS,
    // No login is approved for this, so a login token may not do it (`ops`).
    handler: async (c) => {
      requireMayModify(c, "delete", p(c, "eco"), p(c, "name"));
      return ok(await pruneRepository(c.env, repositoryTarget(c), c.body));
    },
  })
  .add("POST", "/api/v1/packages/:eco/:name/:version/backfill-digests", {
    auth: ADMIN,
    handler: async (c) =>
      ok(await backfillDigests(c.env, p(c, "eco"), p(c, "name"), p(c, "version"))),
  })
  .add("PUT", "/api/v1/packages/:eco/:name/tags/:tag", {
    auth: PUBLISHERS,
    handler: async (c) =>
      ok(await putTag(c.env, repositoryTarget(c), c.identity, p(c, "tag"), c.body)),
  })
  .add("DELETE", "/api/v1/packages/:eco/:name/tags/:tag", {
    auth: PUBLISHERS,
    handler: async (c) => ok(await deleteTag(c.env, repositoryTarget(c), c.identity, p(c, "tag"))),
  })
  .add("POST", "/api/v1/credentials/:project/secrets", {
    auth: ADMIN,
    handler: async (c) => created(await addSecret(c.env, p(c, "project"), c.body, c.now)),
  })
  .add("GET", "/api/v1/github/repository", {
    auth: ADMIN,
    handler: async (c) =>
      ok(await lookupRepository(new URL(c.request.url).searchParams.get("name") ?? "", c.fetch)),
  })
  .add("PATCH", "/api/v1/credentials/:project/secrets/:id", {
    auth: ADMIN,
    handler: async (c) => ok(await updateSecret(c.env, p(c, "project"), p(c, "id"), c.body, c.now)),
  })
  .add("DELETE", "/api/v1/credentials/:project/secrets/:id", {
    auth: ADMIN,
    handler: async (c) => ok(await expireSecret(c.env, p(c, "project"), p(c, "id"), c.body, c.now)),
  });

for (const [method, rest, route] of MOVED) {
  routes.add(method, `${API_PREFIX_V2}${rest}`, route);
  routes.add(method, `${API_PREFIX}${rest}`, { auth: route.auth, retired: true, handler: gone });
}

// New in `/api/v2`, so there is no retired `/api/v1` route to answer for it.
routes.add("PATCH", `${API_PREFIX_V2}/public-access`, {
  auth: ADMIN,
  // It leaves the grants alone, so a client that does not see all of them may do it, too.
  handler: async (c) =>
    ok(
      visibleGrants(
        c.hidden,
        await writtenPublicAccessView(c.env, await patchPublicAccess(c.env, c.body)),
      ),
    ),
});

/**
 * Section 3: `400` for a malformed `X-Client-Version`, `426` below the minimum. Returns the
 * version, `null` for a client that names none.
 */
function checkClientVersion(request: Request): string | null {
  const header = request.headers.get("x-client-version");
  if (header === null) return null;
  const value = header.trim();
  if (!CLIENT_VERSION_RE.test(value) || parseVersion(value) === null) {
    throw new ValidationError("invalid_request", "X-Client-Version must be a semver version.");
  }
  if (compareVersions(value, MIN_CLIENT_VERSION) < 0) {
    throw new ValidationError(
      "client_too_old",
      `This registry requires sreg ${MIN_CLIENT_VERSION} or newer.`,
    );
  }
  return value;
}

/** The ecosystem of a path below `/api/v1/packages/<eco>/`, whether a route has it or not. */
function ecoOfPath(path: string): string | null {
  const prefix = `${API_PREFIX}/packages/`;
  if (!path.startsWith(prefix)) return null;
  const [eco = "", ...below] = path.slice(prefix.length).split("/");
  if (below.length === 0) return null;
  try {
    return decodeURIComponent(eco);
  } catch {
    return null;
  }
}

/** Section 1.2: a JSON object body of at most 4 MiB; an empty body is `{}`. */
async function readBody(request: Request): Promise<Record<string, unknown>> {
  if (request.method === "GET" || request.method === "HEAD") return {};
  const tooLarge = () =>
    new ValidationError("payload_too_large", "Request bodies are limited to 4 MiB.");
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) throw tooLarge();
  const bytes = await request.arrayBuffer();
  if (bytes.byteLength > MAX_BODY_BYTES) throw tooLarge();
  if (bytes.byteLength === 0) return {};
  const type = request.headers.get("content-type") ?? "";
  if (!/^application\/json\s*(;|$)/i.test(type)) {
    throw new ValidationError("invalid_request", "Request bodies must be application/json.");
  }
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
  } catch {
    throw new ValidationError("invalid_request", "The request body is not valid JSON.");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ValidationError("invalid_request", "The request body must be a JSON object.");
  }
  return value as Record<string, unknown>;
}

/**
 * Section 2: the `Authorization` header wins; without it the panel's session cookie is used.
 * Returns `null` when no valid credential is found.
 */
async function identify(
  request: Request,
  env: Env,
  kindHint: KindHint,
): Promise<{ identity: Identity; viaCookie: boolean } | null> {
  if (request.headers.has("authorization")) {
    const auth = await authenticate(request, env, { kindHint });
    return auth === null ? null : { identity: auth.identity, viaCookie: false };
  }
  const session = await sessionIdentity(request, env);
  return session === null ? null : { identity: session.identity, viaCookie: true };
}

/**
 * An admin login token (docs/api.md 2.6) carries the `admin` role but may only perform the yank,
 * unyank and delete operations it was approved for, and `whoami`: every other route answers `403`.
 */
function checkOps(
  env: Env,
  ops: NonNullable<Identity["ops"]>,
  route: ApiRoute,
  params: Params,
): void {
  if (route.ops === undefined) {
    throw new ValidationError("forbidden", "This login token may not perform this operation.");
  }
  if (route.ops === "any") return;
  const allowed = opsAllow(
    env,
    ops,
    route.ops.op,
    params.eco ?? "",
    params.name ?? "",
    route.ops.version ? (params.version ?? "") : undefined,
  );
  if (!allowed) {
    throw new ValidationError("forbidden", "This login token was not approved for this operation.");
  }
}

/** A stand-in identity for endpoints without authentication; never used by them. */
const ANONYMOUS: Identity = {
  project: "",
  roles: ["read"],
  grants: emptyGrants(),
  record: { project: "", roles: ["read"], auth: [], grants: emptyGrants(), migrationIssues: [] },
  entryId: "",
};

async function dispatch(
  request: Request,
  env: Env,
  url: URL,
  now: Date,
  fetcher: typeof fetch,
): Promise<Response> {
  const exempt = url.pathname === `${API_PREFIX}/version`;
  const hidden = hiddenEcos(exempt ? null : checkClientVersion(request));
  requireKnownEco(hidden, ecoOfPath(url.pathname));

  const match = routes.match(request.method, url.pathname);
  if (match === null) throw new ValidationError("not_found");
  const route = match.value;

  // A retired route answers `410` whatever the body is.
  const body = route.retired === true ? {} : await readBody(request);
  if (url.pathname === INIT_PATH) requireKnownEco(hidden, body.eco);

  let identity = ANONYMOUS;
  if (route.auth !== "none") {
    // A `_:gh.<jwt>` login resolves to the kind the route needs: `publish` on the publishing
    // endpoints, `admin` on the administrative ones, `read` everywhere else.
    const kindHint = kindHintFor(route.auth);
    const found = await identify(request, env, kindHint);
    if (found === null) throw new ValidationError("unauthorized");
    if (
      found.viaCookie &&
      MUTATING.has(request.method) &&
      (request.headers.get("x-requested-with") ?? "").trim() === ""
    ) {
      throw new ValidationError("forbidden", "Requests with a session need X-Requested-With.");
    }
    if (route.auth !== "any" && !hasRole(found.identity, ...route.auth)) {
      throw new ValidationError("forbidden", "This credential may not perform this operation.");
    }
    identity = found.identity;
    if (identity.ops !== undefined) checkOps(env, identity.ops, route, match.params);
  }

  const result = await route.handler({
    env,
    request,
    params: match.params,
    body,
    identity,
    now,
    publicUrl: publicUrl(env, request),
    hidden,
    fetch: fetcher,
  });
  return jsonResponse(result.body, result.status, API_HEADERS);
}

/** Answers an `/api/v1` request; errors become `{ error, message }` bodies. */
export async function handleApi(
  request: Request,
  env: Env,
  url: URL,
  now: Date = new Date(),
  // The global `fetch` must not be called as a method of another object.
  fetcher: typeof fetch = (input, init) => fetch(input, init),
): Promise<Response> {
  try {
    return await dispatch(request, env, url, now, fetcher);
  } catch (err) {
    if (!(err instanceof ValidationError)) {
      console.error("Unhandled API error:", err instanceof Error ? err.message : String(err));
    }
    return errorResponse(err, API_HEADERS);
  }
}
