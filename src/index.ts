import { getAdapter } from "./adapters/index";
import { API_HEADERS, API_PREFIX, handleApi } from "./api";
import { bucketMismatchError, bucketProblem } from "./core/bucket";
import { cleanup } from "./core/cron";
import { ValidationError } from "./core/errors";
import { errorResponse } from "./core/http";
import { ensureMigrated } from "./core/migrate";
import type { Env } from "./env";
import { publicUrl } from "./core/config";
import { readPublicRepositories, repositoryForHost, type PublicRepository } from "./core/public";
import { handleNative, handlePublic, handlePublicSite, isPublicPath, publicEcoOf } from "./native";
import { handlePanel, handlePublicSitePanel } from "./panel";

function isApiPath(path: string): boolean {
  return path === API_PREFIX || path.startsWith(`${API_PREFIX}/`);
}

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
  // A public repository's host has no API: its `/api/v1/…` is a plain `404`.
  if (isApiPath(url.pathname) && site === null) {
    const rest = url.pathname.slice(API_PREFIX.length);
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

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);
    const site = await publicSiteFor(env, request, url);
    if (site === undefined) {
      return errorResponse(
        new ValidationError(
          "provider_unavailable",
          "The registry cannot tell what this host serves right now; try again later.",
        ),
      );
    }
    const headers = isApiPath(url.pathname) && site === null ? API_HEADERS : {};
    // First, so that migrations never run in a bucket that is not the installation's own.
    let problem;
    try {
      problem = await bucketProblem(env);
    } catch {
      return errorResponse(new ValidationError("internal_error"), headers);
    }
    if (problem !== null) {
      if (usesBucket(env, url, site)) return errorResponse(bucketMismatchError(problem), headers);
    } else {
      try {
        await ensureMigrated(env);
      } catch {
        return errorResponse(
          new ValidationError("internal_error", "Data migration failed; try again later."),
          headers,
        );
      }
    }
    return route(request, env, url, (promise) => ctx.waitUntil(promise), site);
  },

  async scheduled(controller, env, ctx): Promise<void> {
    // Nothing is cleaned up in a bucket that is not the installation's own.
    if ((await bucketProblem(env)) !== null) return;
    ctx.waitUntil(cleanup(env, new Date(controller.scheduledTime)));
  },
} satisfies ExportedHandler<Env>;
