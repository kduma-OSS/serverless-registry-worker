/**
 * Entry point of the phase 0 spike: a read-only OCI registry over R2 (`/v2/*`) and an admin API
 * with the experiments (`/x/*`). Everything is behind one HTTP Basic credential.
 */
import { handleAdmin } from "./admin";
import { type Env, HttpError, errorMessage, json, ociError, safeEqual } from "./http";
import { handleRegistry } from "./registry";

const BASIC_CHALLENGE = 'Basic realm="sreg-oci-spike"';
const BEARER_CHALLENGE = 'Bearer realm="serverless-registry"';

async function authorized(request: Request, env: Env): Promise<boolean> {
  const header = request.headers.get("Authorization") ?? "";
  const match = /^Basic\s+(\S+)$/i.exec(header);
  let user = "";
  let password = "";
  let parsed = false;
  if (match?.[1] !== undefined) {
    try {
      const decoded = new TextDecoder().decode(
        Uint8Array.from(atob(match[1]), (c) => c.charCodeAt(0)),
      );
      const colon = decoded.indexOf(":");
      if (colon >= 0) {
        user = decoded.slice(0, colon);
        password = decoded.slice(colon + 1);
        parsed = true;
      }
    } catch {
      // Not base64: falls through as a wrong credential.
    }
  }
  // Both comparisons always run; an unset secret never matches.
  const userOk = await safeEqual(user, env.SPIKE_USER ?? "");
  const passwordOk = await safeEqual(password, env.SPIKE_PASSWORD ?? "");
  return parsed && userOk && passwordOk && !!env.SPIKE_USER && !!env.SPIKE_PASSWORD;
}

function unauthorized(env: Env): Response {
  const res = ociError(401, "UNAUTHORIZED", "authentication required");
  const challenges =
    env.CHALLENGE_MODE === "basic+bearer"
      ? [BASIC_CHALLENGE, BEARER_CHALLENGE]
      : env.CHALLENGE_MODE === "bearer+basic"
        ? [BEARER_CHALLENGE, BASIC_CHALLENGE]
        : [BASIC_CHALLENGE];
  for (const challenge of challenges) res.headers.append("WWW-Authenticate", challenge);
  return res;
}

async function route(request: Request, env: Env, path: string): Promise<Response> {
  const isRegistry = path === "/v2" || path.startsWith("/v2/");
  const isAdmin = path.startsWith("/x/");
  if (!isRegistry && !isAdmin) return json({ error: "not_found", message: "Not found." }, 404);
  if (!(await authorized(request, env))) return unauthorized(env);
  try {
    return isRegistry
      ? await handleRegistry(request, env, path)
      : await handleAdmin(request, env, path);
  } catch (e) {
    if (e instanceof HttpError) return json({ error: e.code, message: e.message }, e.status);
    return json({ error: "internal", message: errorMessage(e) }, 500);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    let path = url.pathname;
    try {
      path = decodeURIComponent(url.pathname);
    } catch {
      // Keep the raw path; it will not match anything.
    }
    const routed = await route(request, env, path);
    const headers = new Headers(routed.headers);
    headers.set("Cache-Control", "private, no-store");
    const response = new Response(routed.body, { status: routed.status, headers });

    if (path === "/v2" || path.startsWith("/v2/")) {
      // What each client sends, for `wrangler tail`. Never the credential itself.
      console.log(
        JSON.stringify({
          method: request.method,
          path: path + url.search,
          status: response.status,
          "user-agent": request.headers.get("User-Agent"),
          hasAuthorization: request.headers.has("Authorization"),
          range: request.headers.get("Range"),
          accept: request.headers.get("Accept"),
        }),
      );
    }
    return response;
  },
} satisfies ExportedHandler<Env>;
