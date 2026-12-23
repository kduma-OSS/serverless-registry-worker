/**
 * Native read protocols (`/<eco>/…`, see "Adapters and endpoints" in docs/spec.md). The
 * adapter routes the path; the kernel authenticates, applies the grants and answers: index
 * files filtered per credential, listings computed from `_meta/packages.json`, configuration
 * documents, credential checks (`ping`, `whoami`), and file downloads as `302` redirects to
 * method-specific presigned URLs (or, for small text files an adapter marks `inline`, the content
 * itself). Versions opened transitively by a
 * grant (docs/api.md 5.3) are served exactly like explicitly granted ones. Every response is
 * `Cache-Control: private, no-store`; JSON responses carry a strong `ETag` and answer a
 * matching `If-None-Match` with `304`.
 *
 * The same protocols are served anonymously under `/public/<eco>/…` (docs/api.md 13): without
 * authentication, to an identity whose `read` grants are the public grants, with every URL
 * moved under `<PUBLIC_URL>/public` and every `401`/`403` answered as `404`, without a
 * challenge.
 */

import { nativeAdapter } from "./adapters/index";
import type {
  Adapter,
  ArchiveRoute,
  Eco,
  FileSelection,
  IndexContext,
  IndexRoute,
  ListingRoute,
  Manifest,
  ManifestFile,
  RepositoryRoute,
  StaticRoute,
} from "./adapters/types";
import { archiveFileOf, isReadMethod, PUBLIC_PREFIX, RawIndexBody } from "./adapters/types";
import { authenticate, hasRole, type Identity } from "./core/auth";
import { accessFor, allowsVersion, type Access, type AccessIdentity } from "./core/closure";
import { presignConfig, publicUrl } from "./core/config";
import { ownsManifest } from "./core/identity";
import { ValidationError } from "./core/errors";
import type { Grant } from "./core/grants";
import { errorResponse } from "./core/http";
import { presignRead } from "./core/presign";
import { repositoryContext } from "./core/repository/context";
import { objectRefKey } from "./core/repository/keys";
import {
  findBlob,
  findManifest,
  findReferrers,
  pullNames,
  readServedState,
  viewOf,
} from "./core/repository/read";
import {
  publicIdentity,
  readPublicGrants,
  repositoryIdentity,
  withPublicGrants,
  type PublicRepository,
} from "./core/public";
import { readIndex, readManifest, readPackagesMeta, type PackageMetaEntry } from "./core/storage";
import type { Env } from "./env";

/** `Cache-Control` of every native response: indexes depend on the credential. */
export const NATIVE_CACHE_CONTROL = "private, no-store";

const NATIVE_HEADERS = { "cache-control": NATIVE_CACHE_CONTROL };

const JSON_CONTENT_TYPE = "application/json; charset=utf-8";

const BASIC_CHALLENGE = 'Basic realm="serverless-registry"';

/**
 * Challenges sent with a `401` in addition to the Bearer one, per ecosystem: NuGet, SwiftPM
 * and Maven only send their credentials after a Basic challenge (docs/api.md 9.1, 10.1, 11.1).
 */
const EXTRA_CHALLENGES: Partial<Record<Eco, string>> = {
  nuget: BASIC_CHALLENGE,
  swift: BASIC_CHALLENGE,
  maven: BASIC_CHALLENGE,
};

function notFound(): ValidationError {
  return new ValidationError("not_found");
}

export { PUBLIC_PREFIX };

/**
 * How a native request is served: on the private routes, authenticated, with URLs under
 * `PUBLIC_URL`; or under `/public`, as the anonymous identity, with URLs under
 * `<PUBLIC_URL>/public`.
 */
export interface NativeMode {
  /** The anonymous identity of a request under `/public`; `null` on the private routes. */
  anonymous: AccessIdentity | null;
  /** Base of the registry's URLs in responses (no trailing slash). */
  base: string;
}

/** Whether a path is the anonymous entry point or under it (`/public`, `/public/…`). */
export function isPublicPath(path: string): boolean {
  return path === PUBLIC_PREFIX || path.startsWith(`${PUBLIC_PREFIX}/`);
}

/**
 * The ecosystem segment of a path under `/public` (`/public/npm/x` → `npm`, `/public/` → `""`),
 * else `null`.
 */
export function publicEcoOf(path: string): string | null {
  if (!path.startsWith(`${PUBLIC_PREFIX}/`)) return null;
  // `split` always yields a first element; `?? ""` only satisfies indexed-access typing.
  return path.slice(PUBLIC_PREFIX.length + 1).split("/")[0] ?? "";
}

/**
 * The enabled adapter that serves a path, under `/public` or not; `null` when it is no path of a
 * native protocol. A protocol with a prefix of its own has clients that ask for it at the root of
 * a host only, so it is not served under `/public` (docs/api.md 13.1).
 */
export function adapterOfPath(env: Pick<Env, "ECOSYSTEMS">, path: string): Adapter | null {
  const publicEco = publicEcoOf(path);
  const adapter = nativeAdapter(env, publicEco ?? path.split("/")[1] ?? "");
  return publicEco !== null && adapter?.nativePrefix !== undefined ? null : adapter;
}

/** The {@link IndexContext} of per-request documents: the mode's base, and `public` under `/public`. */
function contextOf(mode: NativeMode): IndexContext {
  return mode.anonymous === null
    ? { publicUrl: mode.base }
    : { publicUrl: mode.base, public: true };
}

/**
 * Whether a listing names a package: one the caller may see at all, and under `/public` only
 * one with at least one version the anonymous identity may see, so that a public pattern
 * (`acme/*` with `^1`) does not reveal the names of packages outside its versions. An entry
 * written before `_meta/packages.json` described the versions (no `names`) is judged by name.
 * For a repository it takes a version the caller may see on the private routes, too.
 */
function listedIn(
  access: Access,
  adapter: Adapter,
  mode: NativeMode,
  name: string,
  entry: PackageMetaEntry | undefined,
): boolean {
  if (!access.listable(name)) return false;
  if (adapter.repository !== undefined) {
    return entry?.names?.some((version) => access.allows(name, version)) === true;
  }
  if (mode.anonymous === null || entry?.names === undefined) return true;
  return entry.names.some((version) => access.allows(name, version));
}

/** A stored index body as served in the mode: its URLs moved under `/public` when anonymous. */
function rebased(adapter: Adapter, mode: NativeMode, body: unknown, key: string): unknown {
  if (mode.anonymous === null || adapter.rebaseIndex === undefined) return body;
  return adapter.rebaseIndex(body, mode.base, key);
}

function isJsonType(contentType: string | undefined): boolean {
  return contentType === undefined || /^application\/(?:[\w.+-]+\+)?json\b/i.test(contentType);
}

/** Strong `ETag` of a body: the quoted first 32 hex characters of its SHA-256. */
export async function etagOf(body: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body));
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `"${hex.slice(0, 32)}"`;
}

/** Whether `If-None-Match` names the entity tag (weak comparison) or is `*`. */
function matchesIfNoneMatch(header: string | null, etag: string): boolean {
  if (header === null) return false;
  return header
    .split(",")
    .map((tag) => tag.trim().replace(/^W\//, ""))
    .some((tag) => tag === "*" || tag === etag);
}

/** A `200` JSON response with an `ETag`, or `304` when the client already has it. */
async function jsonResponse(request: Request, value: unknown): Promise<Response> {
  const body = JSON.stringify(value);
  const etag = await etagOf(body);
  if (matchesIfNoneMatch(request.headers.get("if-none-match"), etag)) {
    return new Response(null, { status: 304, headers: { etag, ...NATIVE_HEADERS } });
  }
  return new Response(body, {
    status: 200,
    headers: { "content-type": JSON_CONTENT_TYPE, etag, ...NATIVE_HEADERS },
  });
}

function rawResponse({ body, status, headers, contentType }: RawIndexBody): Response {
  return new Response(body, {
    status,
    headers: { ...headers, "content-type": contentType, ...NATIVE_HEADERS },
  });
}

/** A generated document: verbatim, or as JSON with an `ETag`. */
function documentResponse(request: Request, body: unknown): Response | Promise<Response> {
  return body instanceof RawIndexBody ? rawResponse(body) : jsonResponse(request, body);
}

/** The index file of a route filtered by {@link Adapter.filterIndex}, with its content type. */
async function filteredIndex(
  env: Env,
  access: Access,
  adapter: Adapter,
  route: IndexRoute,
  mode: NativeMode,
): Promise<{ filtered: unknown; contentType: string | undefined }> {
  if (!access.listable(route.name)) throw notFound();
  const stored = await readIndex(env, route.key);
  if (stored === null) throw notFound();
  const json = isJsonType(stored.contentType);
  let body: unknown = stored.body;
  if (json) {
    try {
      body = JSON.parse(stored.body);
    } catch {
      throw new ValidationError("internal_error", "A stored index file is not valid JSON.");
    }
  }
  body = rebased(adapter, mode, body, route.key);
  const filtered: unknown = await adapter.filterIndex(body, access.allows, route);
  if (filtered === null) throw notFound();
  return { filtered, contentType: stored.contentType };
}

async function serveIndex(
  env: Env,
  request: Request,
  access: Access,
  adapter: Adapter,
  route: IndexRoute,
  mode: NativeMode,
): Promise<Response> {
  const { filtered, contentType } = await filteredIndex(env, access, adapter, route, mode);
  if (filtered instanceof RawIndexBody) return rawResponse(filtered);
  if (typeof filtered === "string") {
    return new Response(filtered, {
      status: 200,
      headers: {
        "content-type": contentType ?? "text/plain; charset=utf-8",
        ...NATIVE_HEADERS,
      },
    });
  }
  return jsonResponse(request, filtered);
}

/**
 * Reads and decodes one of the adapter's index files for a listing, rebased for the mode;
 * `null` when unusable.
 */
async function readIndexJson(
  env: Env,
  adapter: Adapter,
  mode: NativeMode,
  key: string,
): Promise<unknown> {
  const stored = await readIndex(env, key);
  if (stored === null || !isJsonType(stored.contentType)) return null;
  let body: unknown;
  try {
    body = JSON.parse(stored.body) as unknown;
  } catch {
    return null;
  }
  return rebased(adapter, mode, body, key);
}

async function serveListing(
  env: Env,
  request: Request,
  access: Access,
  adapter: Adapter,
  route: ListingRoute,
  mode: NativeMode,
): Promise<Response> {
  if (adapter.buildListing === undefined) throw notFound();
  const meta = await readPackagesMeta(env);
  const entries = meta[adapter.eco];
  const names = Object.keys(entries)
    .filter((name) => listedIn(access, adapter, mode, name, entries[name]))
    .sort();
  const body: unknown = await adapter.buildListing(names, {
    ...contextOf(mode),
    route,
    allowed: access.allows,
    readIndex: (key) => readIndexJson(env, adapter, mode, key),
  });
  return documentResponse(request, body);
}

function selectFile(
  adapter: Adapter,
  manifest: Manifest,
  route: ArchiveRoute,
  publicUrl: string,
): FileSelection | null {
  if (adapter.selectFile !== undefined) return adapter.selectFile(manifest, route, publicUrl);
  const file: ManifestFile | null =
    route.file === null
      ? archiveFileOf(manifest.files)
      : (manifest.files.find((f) => f.name === route.file) ?? null);
  return file === null ? null : { file };
}

/**
 * The route with its version resolved through {@link ArchiveRoute.resolve} (generic `latest`):
 * the `version` of the filtered index; `404` when there is none.
 */
async function resolveArchive(
  env: Env,
  identity: AccessIdentity,
  adapter: Adapter,
  route: ArchiveRoute,
  mode: NativeMode,
): Promise<ArchiveRoute> {
  if (route.resolve === undefined) return route;
  const access = await accessFor(env, identity, adapter.eco, adapter);
  const { filtered } = await filteredIndex(env, access, adapter, route.resolve, mode);
  const version: unknown =
    typeof filtered === "object" && filtered !== null && "version" in filtered
      ? filtered.version
      : undefined;
  if (typeof version !== "string" || !adapter.validateVersion(version)) throw notFound();
  return { ...route, version };
}

async function serveFile(
  env: Env,
  method: "GET" | "HEAD",
  identity: AccessIdentity,
  adapter: Adapter,
  route: ArchiveRoute,
  now: Date,
  mode: NativeMode,
): Promise<Response> {
  if (!(await allowsVersion(env, identity, adapter.eco, adapter, route.name, route.version))) {
    throw notFound();
  }
  const manifest = await readManifest(env, adapter.eco, route.name, route.version);
  if (manifest === null || !ownsManifest(adapter, route.name, manifest, route.version)) {
    throw notFound();
  }
  const selected = selectFile(adapter, manifest, route, mode.base);
  if (selected === null) throw notFound();
  const key = adapter.fileKey(manifest, selected.file);
  const headers = { ...selected.headers, ...NATIVE_HEADERS };
  if (route.inline) {
    const file = method === "GET" ? await env.R2_BUCKET.get(key) : null;
    const object = method === "HEAD" ? await env.R2_BUCKET.head(key) : file;
    if (object === null) throw notFound();
    return new Response(file?.body ?? null, {
      headers: {
        ...headers,
        "content-type": route.contentType ?? "application/octet-stream",
        etag: object.httpEtag,
        "last-modified": object.uploaded.toUTCString(),
        "content-length": String(object.size),
      },
    });
  }
  const signed = await presignRead({ ...presignConfig(env), method, key, now });
  return new Response(null, { status: 302, headers: { ...headers, location: signed.url } });
}

/**
 * Answers a {@link RepositoryRoute}. A manifest is served inline with the media type it was
 * published with; of a blob only its size and digest are told here, its bytes come from R2.
 */
async function serveRepository(
  env: Env,
  request: Request,
  access: Access,
  adapter: Adapter,
  route: RepositoryRoute,
  now: Date,
): Promise<Response> {
  const { repository: support } = adapter;
  if (support === undefined) throw notFound();
  const { name } = route;
  const c = repositoryContext(env.R2_BUCKET, adapter, name, now);
  const state = access.listable(name) ? await readServedState(c) : null;
  const allows = (version: string) => access.allows(name, version);
  const view = state === null ? null : viewOf(c, support, state, allows);
  if (route.view === "referrers") {
    // The answer does not tell whether the subject exists or the caller may not read it.
    const found = view === null ? [] : await findReferrers(view, route.digest);
    const descriptors = found.map(({ descriptor }) => descriptor);
    return documentResponse(request, support.renderReferrers(route, descriptors));
  }
  if (view === null) throw notFound();
  if (route.view === "tags") {
    const names = pullNames(view);
    if (names === null) throw notFound();
    return documentResponse(request, support.renderTags(route, names));
  }

  const holder =
    route.view === "manifest"
      ? await findManifest(view, route.reference)
      : await findBlob(view, route.digest);
  if (holder === null) throw notFound();
  const key = objectRefKey(adapter.eco, name, holder.object);
  const headers = { ...support.contentHeaders(holder.digest), ...NATIVE_HEADERS };
  const head = request.method === "HEAD";
  if (route.view === "manifest") {
    const file = head ? null : await env.R2_BUCKET.get(key);
    const object = head ? await env.R2_BUCKET.head(key) : file;
    if (object === null) throw notFound();
    return new Response(file?.body ?? null, {
      headers: {
        ...headers,
        "content-type": holder.mediaType,
        "content-length": String(object.size),
      },
    });
  }
  if (head) {
    return new Response(null, {
      headers: {
        ...headers,
        "content-type": "application/octet-stream",
        "content-length": String(holder.size),
      },
    });
  }
  const signed = await presignRead({ ...presignConfig(env), method: "GET", key, now });
  return new Response(null, { status: 302, headers: { ...headers, location: signed.url } });
}

/** A {@link StaticRoute}: JSON, or its string body verbatim when it names a content type. */
function serveStatic(request: Request, route: StaticRoute): Promise<Response> | Response {
  if (route.contentType === undefined && route.status === undefined) {
    return jsonResponse(request, route.body);
  }
  const body = route.contentType === undefined ? JSON.stringify(route.body) : String(route.body);
  return new Response(body, {
    status: route.status ?? 200,
    headers: { "content-type": route.contentType ?? JSON_CONTENT_TYPE, ...NATIVE_HEADERS },
  });
}

/**
 * Who makes a request: the anonymous identity under `/public`, otherwise the verified
 * credential (`401` without one), which is also returned as `credential`.
 */
async function identityFor(
  request: Request,
  env: Env,
  mode: NativeMode,
): Promise<{ identity: AccessIdentity; credential: Identity | null }> {
  if (mode.anonymous !== null) return { identity: mode.anonymous, credential: null };
  const auth = await authenticate(request, env, { kindHint: "read" });
  if (auth === null) throw new ValidationError("unauthorized");
  return { identity: auth.identity, credential: auth.identity };
}

async function dispatch(
  request: Request,
  env: Env,
  adapter: Adapter,
  url: URL,
  now: Date,
  mode: NativeMode,
): Promise<Response> {
  const route = adapter.route(request, url);
  if (route === null) throw notFound();
  const { identity: caller, credential } = await identityFor(request, env, mode);
  // A yank, unyank or delete login token carries the `admin` role but only for those operations.
  if (credential?.ops !== undefined) {
    throw new ValidationError("forbidden", "This login token may not read packages.");
  }
  // Checking the credential itself (`npm ping`, `npm whoami`) is open to every kind; there is
  // no credential to check under `/public`.
  if (route.kind === "static") return serveStatic(request, route);
  if (route.kind === "whoami") {
    if (mode.anonymous !== null) throw notFound();
    return jsonResponse(request, { username: caller.project });
  }
  if (!hasRole(caller, "read", "admin")) {
    throw new ValidationError("forbidden", "Publish credentials cannot read packages.");
  }
  // What it reads with: a credential's grants, with the public ones when it includes them.
  const identity = credential === null ? caller : await withPublicGrants(env, credential);
  switch (route.kind) {
    case "index":
      return serveIndex(
        env,
        request,
        await accessFor(env, identity, adapter.eco, adapter),
        adapter,
        route,
        mode,
      );
    case "listing":
      return serveListing(
        env,
        request,
        await accessFor(env, identity, adapter.eco, adapter),
        adapter,
        route,
        mode,
      );
    case "repository":
      return serveRepository(
        env,
        request,
        await accessFor(env, identity, adapter.eco, adapter),
        adapter,
        route,
        now,
      );
    case "archive":
      if (!isReadMethod(request.method)) throw notFound();
      return serveFile(
        env,
        request.method,
        identity,
        adapter,
        await resolveArchive(env, identity, adapter, route, mode),
        now,
        mode,
      );
    case "config":
      if (adapter.buildConfig === undefined) throw notFound();
      return jsonResponse(request, adapter.buildConfig(contextOf(mode)));
  }
}

/**
 * Under `/public`, an error about credentials is a `404` like any missing package: nothing
 * there asks for credentials (docs/api.md 13.1).
 */
export function publicError(err: unknown): unknown {
  return err instanceof ValidationError && (err.status === 401 || err.status === 403)
    ? notFound()
    : err;
}

/**
 * Answers a request under the prefix of an enabled adapter; with a `mode`, a request of the
 * anonymous entry point whose path has had `/public` removed ({@link handlePublic}).
 */
export async function handleNative(
  request: Request,
  env: Env,
  adapter: Adapter,
  url: URL,
  now: Date = new Date(),
  mode: NativeMode = { anonymous: null, base: publicUrl(env, request) },
): Promise<Response> {
  let response: Response;
  try {
    response = await dispatch(request, env, adapter, url, now, mode);
  } catch (err) {
    if (!(err instanceof ValidationError)) {
      console.error("Unhandled native error:", err instanceof Error ? err.message : String(err));
    }
    response = errorResponse(mode.anonymous === null ? err : publicError(err), NATIVE_HEADERS);
  }
  return finalizeNative(request, adapter, response);
}

/** The challenges of a `401`, which leaves the kernel with the Bearer one. */
function setChallenges(adapter: Adapter, response: Response): void {
  if (response.status !== 401) return;
  if (adapter.challenge === "basic") {
    response.headers.set("www-authenticate", BASIC_CHALLENGE);
    return;
  }
  const extra = EXTRA_CHALLENGES[adapter.eco];
  if (extra === undefined) return;
  const bearer = response.headers.get("www-authenticate");
  response.headers.set("www-authenticate", extra);
  if (bearer !== null) response.headers.append("www-authenticate", bearer);
}

/** Swift needs the error body to produce its problem details before HEAD drops the body. */
async function finalizeNative(
  request: Request,
  adapter: Adapter | null,
  response: Response,
): Promise<Response> {
  if (adapter !== null) setChallenges(adapter, response);
  const result = (await adapter?.finalizeResponse?.(response, request)) ?? response;
  return request.method === "HEAD" && result.body !== null
    ? new Response(null, { status: result.status, headers: result.headers })
    : result;
}

/** Errors before dispatch still carry the native headers and use the adapter's error format. */
export function nativeError(
  request: Request,
  adapter: Adapter | null,
  error: ValidationError,
  headers: Record<string, string> = {},
): Promise<Response> {
  return finalizeNative(request, adapter, errorResponse(error, { ...NATIVE_HEADERS, ...headers }));
}

/**
 * Answers a request under `/public/` (docs/api.md 13): the native request without the prefix,
 * served to the anonymous identity whose `read` grants are the public grants. `404` for an
 * ecosystem that is not enabled and while there is no public grant. The `Authorization` header
 * and the panel cookie are never read.
 */
export async function handlePublic(
  request: Request,
  env: Env,
  url: URL,
  now: Date = new Date(),
): Promise<Response> {
  const adapter = adapterOfPath(env, url.pathname);
  if (adapter === null) return nativeError(request, null, notFound());
  let grants: Grant[];
  try {
    grants = await readPublicGrants(env);
  } catch (err) {
    console.error("Public grants unreadable:", err instanceof Error ? err.message : String(err));
    return nativeError(request, adapter, new ValidationError("internal_error"));
  }
  if (grants.length === 0) return nativeError(request, adapter, notFound());
  const inner = new URL(url);
  inner.pathname = url.pathname.slice(PUBLIC_PREFIX.length);
  return handleNative(request, env, adapter, inner, now, {
    anonymous: publicIdentity(grants),
    base: `${publicUrl(env, request)}${PUBLIC_PREFIX}`,
  });
}

/**
 * Answers a native request on a host of a public repository (docs/spec.md, "Public
 * repositories"): the protocols are served at the root of the host (`/composer/…`) and, for
 * clients that add the prefix themselves (`sreg generic get` without a token, the snippets of
 * the public pages), under `/public/…` too, to the repository's anonymous identity, with every
 * URL on the host itself. `null` when the path is not a native one of an enabled ecosystem, so
 * that the caller serves the repository's pages or a static file instead.
 */
export async function handlePublicSite(
  request: Request,
  env: Env,
  url: URL,
  repository: PublicRepository,
  now: Date = new Date(),
): Promise<Response | null> {
  const path = isPublicPath(url.pathname) ? url.pathname.slice(PUBLIC_PREFIX.length) : url.pathname;
  const adapter = adapterOfPath(env, url.pathname);
  if (adapter === null) {
    return isPublicPath(url.pathname) ? nativeError(request, null, notFound()) : null;
  }
  if (repository.grants.length === 0) {
    return nativeError(request, adapter, notFound());
  }
  const inner = new URL(url);
  inner.pathname = path;
  return handleNative(request, env, adapter, inner, now, {
    anonymous: repositoryIdentity(repository),
    base: url.origin,
  });
}
