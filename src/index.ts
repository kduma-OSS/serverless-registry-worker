import { getAdapter } from "./adapters/index";
import { API_HEADERS, apiRest, handleApi, isApiPath } from "./api";
import { bucketMismatchError, bucketProblem } from "./core/bucket";
import { cleanup } from "./core/cron";
import { ValidationError } from "./core/errors";
import { errorResponse } from "./core/http";
import { ensureMigrated, isSchemaCurrent, readSchemaVersion } from "./core/migrate";
import type { Env } from "./env";
import { publicUrl } from "./core/config";
import { readPublicRepositories, repositoryForHost, type PublicRepository } from "./core/public";
import {
  nativeError,
  handleNative,
  handlePublic,
  handlePublicSite,
  isPublicPath,
  publicEcoOf,
} from "./native";
import { handlePanel, handlePublicSitePanel } from "./panel";
import { SCHEMA_VERSION } from "./version";

/** Static assets for `GET`/`HEAD`, falling through to a JSON `404`. */
async function serveAsset(request: Request, env: Env): Promise<Response> {
  if (request.method === "GET" || request.method === "HEAD") {
    const response = await env.ASSETS.fetch(request);
    if (response.status !== 404) return response;
  }
  return errorResponse(new ValidationError("not_found"));
}

/**
 * Whose the request's host is (docs/spec.md, "Public repositories"): a public repository's
 * (`site`), the registry's own (`null`), or, when the list of repositories cannot be read for a
 * host that is not `PUBLIC_URL`'s, unknown (`undefined`): such a request is refused rather than
 * served as the registry's, which would offer a repository's host the sign-in and the API.
 * The host of `PUBLIC_URL` never reads the list; without `PUBLIC_URL` every host is looked up
 * and an unreadable list serves the request as the registry's.
 */
async function publicSiteFor(
  env: Env,
  request: Request,
  url: URL,
): Promise<PublicRepository | null | undefined> {
  const configured = env.PUBLIC_URL?.trim() ?? "";
  try {
    if (configured !== "" && url.host === new URL(publicUrl(env, request)).host) return null;
    return repositoryForHost(await readPublicRepositories(env), url.host);
  } catch {
    return configured === "" ? null : undefined;
  }
}

/**
 * A request on a public repository's host: its protocols, its landing and package pages and
 * the static files; nothing of the API, the sign-in or the administration.
 */
async function routePublicSite(
  request: Request,
  env: Env,
  url: URL,
  site: PublicRepository,
): Promise<Response> {
  if (isApiPath(url.pathname)) return errorResponse(new ValidationError("not_found"));
  const native = await handlePublicSite(request, env, url, site);
  if (native !== null) return native;
  return (await handlePublicSitePanel(request, env, url, site)) ?? serveAsset(request, env);
}

async function route(
  request: Request,
  env: Env,
  url: URL,
  waitUntil: (promise: Promise<unknown>) => void,
  site: PublicRepository | null,
): Promise<Response> {
  if (site !== null) return routePublicSite(request, env, url, site);
  if (isApiPath(url.pathname)) return handleApi(request, env, url);
  if (isPublicPath(url.pathname)) return handlePublic(request, env, url);
  const eco = url.pathname.split("/")[1] ?? "";
  const adapter = getAdapter(env, eco);
  if (adapter !== null) return handleNative(request, env, adapter, url);
  return (await handlePanel(request, env, url, { waitUntil })) ?? serveAsset(request, env);
}

/**
 * Whether a request reads or writes package data in R2: the native protocols (under `/public`
 * too), the package and publish endpoints and the grant check. The panel, the credentials and
 * the login endpoints do not, so an admin can still sign in and fix the bucket.
 */
function usesBucket(env: Env, url: URL, site: PublicRepository | null): boolean {
  // A public repository's host has no API: its `/api/v1/…` is a plain `404`. `/api/v2` has no
  // package, publish or grant check routes at all.
  if (isApiPath(url.pathname)) {
    if (site !== null || !url.pathname.startsWith("/api/v1/")) return false;
    const rest = apiRest(url.pathname) ?? "";
    return (
      rest === "/packages" ||
      rest.startsWith("/packages/") ||
      rest.startsWith("/publish/") ||
      rest === "/grants/check"
    );
  }
  const eco = publicEcoOf(url.pathname) ?? url.pathname.split("/")[1] ?? "";
  return getAdapter(env, eco) !== null;
}

/** Seconds a client is told to wait before retrying while the data migrates. */
const MIGRATION_RETRY_AFTER = "5";

/** A static file at the root (`/app.css`, `/favicon.svg`, …), which needs no data. */
const STATIC_FILE = /^\/[^/]+\.[A-Za-z0-9]+$/;

/**
 * Requests answered while the data migrates (docs/api.md, `migration_in_progress`): the version
 * endpoint, what an admin needs to confirm the bucket (the API call and the panel form; sign-in
 * and the pages that show the bucket banner only while the bucket has a problem), sign-out and
 * static files. Nothing of a public repository's host except its static files.
 */
function servedWhileMigrating(
  request: Request,
  url: URL,
  site: PublicRepository | null,
  bucketProblemFound: boolean,
): boolean {
  const method = request.method === "HEAD" ? "GET" : request.method;
  const path = url.pathname;
  if (method === "GET" && !isApiPath(path) && STATIC_FILE.test(path)) return true;
  if (site !== null) return false;
  if (method === "GET" && path === "/api/v1/version") return true;
  if (method === "POST" && (path === "/api/v1/bucket/accept" || path === "/admin/bucket/accept")) {
    return true;
  }
  // Sign-out only clears the cookie; it writes no `cred:` record.
  if (method === "POST" && path === "/logout") return true;
  if (!bucketProblemFound) return false;
  // Sign-in is for the bucket repair only: a one-time-code step read-modify-writes the `cred:`
  // record (`totp.last_step`), and no migration runs while the bucket has a problem.
  if (method === "POST" && (path === "/login" || path === "/login/code")) return true;
  if (method === "GET" && path === "/login/code") return true;
  return method === "GET" && (path === "/" || path === "/admin/packages");
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);
    const site = await publicSiteFor(env, request, url);
    // Errors before routing still need the native cache policy and HEAD handling.
    function fail(error: ValidationError, extra: Record<string, string> = {}) {
      const adapter = getAdapter(
        env,
        publicEcoOf(url.pathname) ?? url.pathname.split("/")[1] ?? "",
      );
      if (adapter !== null || isPublicPath(url.pathname)) {
        return nativeError(request, adapter, error, extra);
      }
      const headers = isApiPath(url.pathname) && site === null ? API_HEADERS : {};
      return errorResponse(error, { ...headers, ...extra });
    }
    if (site === undefined) {
      return fail(
        new ValidationError(
          "provider_unavailable",
          "The registry cannot tell what this host serves right now; try again later.",
        ),
      );
    }
    // First, so that migrations never run in a bucket that is not the installation's own.
    let problem;
    try {
      problem = await bucketProblem(env);
    } catch {
      return fail(new ValidationError("internal_error"));
    }
    let migrated: boolean;
    if (problem !== null) {
      if (usesBucket(env, url, site)) return fail(bucketMismatchError(problem));
      // No migration runs in a bucket that is not the installation's own.
      try {
        migrated = await isSchemaCurrent(env);
      } catch {
        return fail(new ValidationError("internal_error"));
      }
    } else {
      try {
        migrated = await ensureMigrated(env);
      } catch (err) {
        // Only the message: no request data, no secrets.
        console.error(
          "Data migration failed:",
          err instanceof Error ? err.message : "unknown error",
        );
        // A failed migration is an unfinished one for the routes served meanwhile.
        if (!servedWhileMigrating(request, url, site, false)) {
          return fail(
            new ValidationError("internal_error", "Data migration failed; try again later."),
          );
        }
        migrated = false;
      }
    }
    if (!migrated && !servedWhileMigrating(request, url, site, problem !== null)) {
      return fail(new ValidationError("migration_in_progress"), {
        "retry-after": MIGRATION_RETRY_AFTER,
      });
    }
    return route(request, env, url, (promise) => ctx.waitUntil(promise), site);
  },

  async scheduled(controller, env, ctx): Promise<void> {
    // Nothing is cleaned up in a bucket that is not the installation's own.
    if ((await bucketProblem(env)) !== null) return;
    // Nor while the data is below this Worker's schema: the cleanup would write records in a
    // shape the migration has not reached yet.
    if ((await readSchemaVersion(env)) < SCHEMA_VERSION) return;
    ctx.waitUntil(cleanup(env, new Date(controller.scheduledTime)));
  },
} satisfies ExportedHandler<Env>;
