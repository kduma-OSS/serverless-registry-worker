/**
 * The home page and the admin panel (docs/spec.md "Home page and panel"): `GET /` shows the
 * first-run form, the login page or the view of the session's credential kind (an admin is sent
 * on to `/admin/packages`); `POST /login`, `POST /logout` and `POST /first-run` handle the
 * forms; `GET /packages/<eco>/<name>[/<version>]` show a package and a version, and
 * `…/<version>/files/<file>` downloads a file. The admin pages live under `/admin/`: packages,
 * credentials (list, `new`, one credential) and settings. HTML is rendered here
 * (`src/pages/`); styles and scripts are static assets. Mutations go through `/api/v1` with the
 * session cookie, except the two admin forms whose answer is a one-time token ("new
 * credential", "add a secret") and the package groups (`src/core/groups.ts`: Organize mode,
 * the groups page), which are form posts checked like the login form.
 */

import { getAdapter } from "./adapters/index";
import { ECOS, isReadMethod, type Eco } from "./adapters/types";
import {
  addSecret,
  updateSecret,
  createCredential,
  createFirstAdmin,
  hasAnyCredential,
  listCredentialViews,
  readCredentialView,
  settleCredentialIssue,
} from "./core/admin";
import {
  activeLogins,
  authenticate,
  clearPendingCookie,
  clearSessionCookie,
  createPending,
  createSession,
  effectiveRoles,
  getCredential,
  GRANT_ROLES,
  groupDisplayOf,
  hasRole,
  KINDS,
  pendingCookie,
  readPending,
  sessionCookie,
  sessionIdentity,
  sessionValueFrom,
  type AdminOp,
  type Authentication,
  type Kind,
  type CredentialRecord,
  type Identity,
} from "./core/auth";
import {
  DEFAULT_APPEND_WINDOW_HOURS,
  DEFAULT_BUCKET_NAME,
  DEFAULT_CHECK_UPDATES,
  DEFAULT_LOGIN_TOKEN_EXTENDED_TTL_HOURS,
  DEFAULT_MAX_PUBLISH_SCOPES,
  DEFAULT_MAX_UPLOAD_BYTES,
  DEFAULT_SHOW_VERSION,
  DEFAULT_TOKEN_PREFIX,
  enabledEcosystems,
  loginTokenExtendedTtlHours,
  missingRequired,
  publicUrl,
  setupStatus,
  showVersion,
  tokenPrefix,
} from "./core/config";
import { ValidationError } from "./core/errors";
import { WWW_AUTHENTICATE } from "./core/http";
import {
  approvalProblem,
  checkPassword,
  checkScopes,
  decideLoginSession,
  findLogin,
  isAdminPurpose,
  needsFreshTotp,
  readDecision,
  readLoginSession,
  verifyEntryTotp,
  type LoginSession,
} from "./core/login";
import {
  assignPackages,
  cleanVisibility,
  createGroup,
  deleteGroup,
  findGroup,
  groupOf,
  newGroupId,
  packageGroupKey,
  pruneAssignments,
  readGroups,
  updateGroup,
  writeGroups,
  type GroupDisplay,
  type PackageGroups,
  isPackageHidden,
} from "./core/groups";
import { mayModify } from "./core/modify";
import {
  listPackageSummaries,
  markPublicOnly,
  type PackageSummary,
  type PackageView,
} from "./core/packages";
import { isIssueAction, type IssueAction } from "./core/grantIssues";
import {
  addPublicProposals,
  addRepositoryProposals,
  dependencyProposals,
  markPublic,
  publicDependencies,
  createPublicRepository,
  publicIdentity,
  readPublicAccess,
  readPublicGrants,
  readPublicRepositories,
  repositoryIdentity,
  settlePublicIssue,
  settleRepositoryIssue,
  type PublicRepository,
} from "./core/public";
import type { AccessIdentity } from "./core/closure";
import { displayTree, treePath } from "./core/groupTree";
import { IsolateCache } from "./core/isolatecache";
import { checkLatestRelease, releaseForHeader, updateStatus, updatesEnabled } from "./core/updates";
import type { Env } from "./env";
import { adminPackagesPage, credentialHref } from "./pages/admin";
import { groupsPage } from "./pages/groups";
import {
  authorizeApprovePage,
  authorizeCodePage,
  authorizeDonePage,
  authorizeSignInPage,
} from "./pages/authorize";
import { consumerPage, managePage, ownPackages } from "./pages/consumer";
import { MIN_PASSWORD_LENGTH } from "./pages/components";
import {
  credentialPage,
  credentialsPage,
  credentialTab,
  GRANT_ISSUE_NOTICES,
  newCredentialPage,
  type CredentialPageData,
  type NewCredentialData,
  type ScopeEdit,
  type SecretFormValues,
} from "./pages/credentials";
import { firstRunPage } from "./pages/firstRun";
import { markup } from "./pages/html";
import {
  ADMIN_SECTIONS,
  HANDOVER_CONTENT_SECURITY_POLICY,
  htmlResponse,
  type PageContext,
} from "./pages/layout";
import type { HandoverInput } from "./pages/handover";
import { loginCodePage, loginPage, type LoginMode } from "./pages/login";
import { messagePage } from "./pages/message";
import { packageHref } from "./pages/catalog";
import { groupCrumbs, packagePage, type GroupCrumb, type PackageActions } from "./pages/package";
import { publishPage } from "./pages/publish";
import {
  DEFAULT_REGISTRY_HREF,
  publicRegistriesPage,
  publicRegistryPage,
  registryTab,
  repositoryHref,
  type RegistriesPageData,
  type RegistryPageData,
} from "./pages/public";
import { publicSitePage, sitePackages, type PublicSiteData } from "./pages/site";
import { settingsPage, type AdminSettings, type Setting } from "./pages/settings";
import { setupPage } from "./pages/setup";
import { placeholderSnippets } from "./pages/snippets";
import { loginSecretPage, tokenPage } from "./pages/token";
import { versionPage } from "./pages/version";
import { credentialForm, formScope, secretForm } from "./panelForms";
import type { Credential as CredentialView } from "./core/auth";
import { runGrantChecks } from "./core/grantcheckload";
import { acceptBucket, bucketProblem } from "./core/bucket";
import { downloadUrl, visiblePackage, visibleVersion } from "./panelPackages";
import { Router, type Params } from "./router";
import { MIN_CLIENT_VERSION, SCHEMA_VERSION, VERSION } from "./version";

/** Form bodies are small: a token, or a login and a password (a `gh` JWT fits easily). */
const MAX_FORM_BYTES = 64 * 1024;

/** Injectable clock and network for tests. */
export interface PanelDeps {
  now?: () => Date;
  fetch?: typeof fetch;
  /** Keeps a background task alive after the response (`ExecutionContext.waitUntil`). */
  waitUntil?: (promise: Promise<unknown>) => void;
}

interface PanelRequest {
  request: Request;
  env: Env;
  url: URL;
  now: Date;
  fetch: typeof fetch;
  waitUntil?: (promise: Promise<unknown>) => void;
  ctx: PageContext;
  /** Decoded path parameters of the route. */
  params: Params;
  /**
   * On a public repository's host (docs/spec.md, "Public repositories"): the host's origin,
   * the base of the snippets of its pages instead of `PUBLIC_URL`.
   */
  siteBase?: string;
  /** On such a host: how much of the package groups its pages show. */
  siteGroupDisplay?: GroupDisplay;
}

/** The base URL of the snippets of the public pages: the repository's host, or `PUBLIC_URL`. */
function snippetBase(r: PanelRequest): string {
  return r.siteBase ?? publicUrl(r.env, r.request);
}

/** The path of the anonymous entry point in those snippets: none on a repository's host. */
function snippetPrefix(r: PanelRequest): string | undefined {
  return r.siteBase === undefined ? undefined : "";
}

type PanelHandler = (r: PanelRequest) => Promise<Response>;

const LOGIN_FAILED = "The token, or the login and password, are not valid.";

function redirect(location: string, headers: Record<string, string> = {}): Response {
  return new Response(null, {
    status: 303,
    headers: { location, "cache-control": "private, no-store", ...headers },
  });
}

/** A `303` that sets several cookies (a `Headers` object keeps each `Set-Cookie` line). */
function redirectWithCookies(location: string, cookies: string[]): Response {
  const headers = new Headers({ location, "cache-control": "private, no-store" });
  for (const cookie of cookies) headers.append("set-cookie", cookie);
  return new Response(null, { status: 303, headers });
}

/**
 * Cross-site form posts are refused. A post is accepted when its `Origin` is the registry's own
 * origin (the request's, or that of `PUBLIC_URL`), or when `Origin` is `null` or missing and
 * the browser vouches for it with `Sec-Fetch-Site: same-origin` (or `none`, a navigation the
 * user started). Browsers send `Origin: null` when the page was served with a referrer policy
 * that hides it; anything else, including a post with neither header, is refused.
 */
function sameOrigin(request: Request, env: Env): boolean {
  const origin = request.headers.get("origin");
  if (origin !== null && origin !== "null") {
    return (
      origin === new URL(request.url).origin || origin === new URL(publicUrl(env, request)).origin
    );
  }
  const site = request.headers.get("sec-fetch-site");
  return site === "same-origin" || site === "none";
}

/** The `application/x-www-form-urlencoded` body, or `null` when it is missing or too large. */
async function readForm(request: Request): Promise<URLSearchParams | null> {
  const type = request.headers.get("content-type") ?? "";
  if (!/^application\/x-www-form-urlencoded\s*(;|$)/i.test(type)) return null;
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_FORM_BYTES) return null;
  const bytes = await request.arrayBuffer();
  if (bytes.byteLength > MAX_FORM_BYTES) return null;
  return new URLSearchParams(new TextDecoder().decode(bytes));
}

function base64Utf8(value: string): string {
  let binary = "";
  for (const byte of new TextEncoder().encode(value)) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/**
 * The `Authorization` value for a login form: `Bearer <token>`, or `Basic` with the login and
 * password, which accepts both the password half of a token and a whole pasted token.
 */
export function loginAuthorization(form: URLSearchParams): string | null {
  if (form.get("mode") === "password") {
    const login = (form.get("login") ?? "").trim();
    const password = (form.get("password") ?? "").trim();
    if (login === "" || password === "") return null;
    return `Basic ${base64Utf8(`${login}:${password}`)}`;
  }
  const token = (form.get("token") ?? "").trim();
  if (token === "") return null;
  // A header value must be bytes: a token with other characters (a non-ASCII admin password)
  // travels as Basic with its UTF-8 encoded in base64.
  return /^[\x21-\x7e]+$/.test(token) ? `Bearer ${token}` : `Basic ${base64Utf8(token)}`;
}

/**
 * The variables shown (read-only) on the settings page, with the value the Worker uses while
 * one is unset (`PUBLIC_URL`: the origin of the request).
 */
function settingsVars(r: PanelRequest): Setting[] {
  const defaults = {
    ECOSYSTEMS: ECOS.join(","),
    MAX_UPLOAD_BYTES: String(DEFAULT_MAX_UPLOAD_BYTES),
    TOKEN_PREFIX: DEFAULT_TOKEN_PREFIX,
    LOGIN_TOKEN_EXTENDED_TTL_HOURS: String(DEFAULT_LOGIN_TOKEN_EXTENDED_TTL_HOURS),
    MAX_PUBLISH_SCOPES: String(DEFAULT_MAX_PUBLISH_SCOPES),
    CHECK_UPDATES: String(DEFAULT_CHECK_UPDATES),
    SHOW_VERSION: String(DEFAULT_SHOW_VERSION),
    APPEND_WINDOW_HOURS: String(DEFAULT_APPEND_WINDOW_HOURS),
    R2_BUCKET_NAME: DEFAULT_BUCKET_NAME,
    PUBLIC_URL: new URL(r.request.url).origin,
  } as const;
  return Object.entries(defaults).map(([name, fallback]) => ({
    name,
    value: r.env[name as keyof typeof defaults] ?? "",
    default: fallback,
  }));
}

async function adminSettings(r: PanelRequest): Promise<AdminSettings> {
  const settings: AdminSettings = {
    version: VERSION,
    minClientVersion: MIN_CLIENT_VERSION,
    schemaVersion: SCHEMA_VERSION,
    setup: setupStatus(r.env),
    vars: settingsVars(r),
  };
  if (updatesEnabled(r.env)) {
    settings.update = await checkLatestRelease(
      r.env,
      r.fetch,
      r.now,
      caches.default,
      r.url.searchParams.get("check-updates") === "1",
    );
  }
  return settings;
}

/** The page context with the signed-in user, so the footer shows the version. */
function withUser(ctx: PageContext, identity: Identity): PageContext {
  return { ...ctx, user: { project: identity.project, roles: identity.roles } };
}

/** The page context of a signed-in identity; an admin also learns whether a newer release exists. */
async function signedInContext(r: PanelRequest, identity: Identity): Promise<PageContext> {
  const ctx = withUser(r.ctx, identity);
  if (hasRole(identity, "admin")) {
    const release = await releaseForHeader(r.env, r.fetch, r.now, r.waitUntil);
    if (release !== null && updateStatus(release.tag) === "available") {
      ctx.update = { tag: release.tag };
    }
  }
  return ctx;
}

/** The packages of a `read` credential's list, the public ones marked. */
async function consumerPackages(env: Env, identity: Identity): Promise<PackageSummary[]> {
  const packages = await markPublic(env, await listPackageSummaries(env, identity));
  return markPublicOnly(identity, packages);
}

async function renderHome(r: PanelRequest, identity: Identity): Promise<Response> {
  const ctx = await signedInContext(r, identity);
  if (hasRole(identity, "admin")) {
    // `/?tab=<section>` was the admin view before it had pages of its own.
    const tab = r.url.searchParams.get("tab");
    const section = ADMIN_SECTIONS.find((s) => s.id === tab) ?? ADMIN_SECTIONS[0];
    return redirect(section?.href ?? "/admin/packages");
  }
  if (hasRole(identity, "read")) {
    const [packages, groups] = await Promise.all([
      consumerPackages(r.env, identity),
      readGroups(r.env),
    ]);
    return htmlResponse(consumerPage(ctx, packages, groups, groupDisplayOf(identity.record)));
  }
  if (hasRole(identity, "yank", "delete")) {
    return htmlResponse(managePage(ctx, await listPackageSummaries(r.env, identity)));
  }
  return htmlResponse(publishPage(ctx));
}

/**
 * The first-run page: the setup checklist above the "create admin" form, or only the
 * checklist while `SESSION_SECRET` is missing, because nobody could sign in afterwards.
 */
function firstRunView(
  r: PanelRequest,
  options: { error?: string; project?: string; totp?: boolean } = {},
): string {
  const setup = setupStatus(r.env);
  if (sessionsMissing(setup)) return setupPage(r.ctx, setup);
  return firstRunPage(r.ctx, { ...options, setup });
}

function sessionsMissing(setup: ReturnType<typeof setupStatus>): boolean {
  return missingRequired(setup).some((item) => item.name === "SESSION_SECRET");
}

const home: PanelHandler = async (r) => {
  const session = await sessionIdentity(r.request, r.env, { now: () => r.now.getTime() });
  if (session !== null) return renderHome(r, session.identity);
  // A stale cookie (session ended, expired or credential gone) is cleared.
  const stale = sessionValueFrom(r.request) !== null;
  const headers: Record<string, string> = stale ? { "set-cookie": clearSessionCookie() } : {};
  if (!(await hasAnyCredential(r.env))) return htmlResponse(firstRunView(r), 200, headers);
  const publicPackages = await publicPackagesFor(r);
  return htmlResponse(
    loginPage(r.ctx, publicPackages === undefined ? {} : { publicPackages }),
    200,
    headers,
  );
};

/** The identity of the request's panel session, or `null` without a valid one. */
async function sessionOf(r: PanelRequest): Promise<Identity | null> {
  const session = await sessionIdentity(r.request, r.env, { now: () => r.now.getTime() });
  return session?.identity ?? null;
}

function notFoundPage(ctx: PageContext): Response {
  return htmlResponse(
    messagePage(ctx, "Not found", "This package or version does not exist, or you may not see it."),
    404,
  );
}

/**
 * The anonymous identity of the public package pages (docs/spec.md, Public access), or `null`
 * while public access is off, the bucket is not the installation's own or the public grants
 * cannot be read: the visitor is then sent to the sign-in as before.
 */
async function publicVisitor(r: PanelRequest): Promise<AccessIdentity | null> {
  if (r.ctx.bucketProblem !== undefined) return null;
  try {
    const grants = await readPublicGrants(r.env);
    return grants.length === 0 ? null : publicIdentity(grants);
  } catch {
    return null;
  }
}

/**
 * The public packages of the sign-in page, by the public grants they were listed for: every
 * visit to `/` would otherwise read `_meta/packages.json` (and some manifests) again. Kept for
 * the isolate cache's 60 seconds, like the public grants themselves.
 */
const publicHomeCache = new IsolateCache<PackageSummary[]>();

/** Forgets the isolate's list of public packages (tests). */
export function resetPublicHomeCache(): void {
  publicHomeCache.clear();
}

/**
 * The public packages for the sign-in page; `undefined` while there are none to show or they
 * cannot be read, so that the sign-in card is always shown.
 */
async function publicPackagesFor(r: PanelRequest): Promise<PackageSummary[] | undefined> {
  const visitor = await publicVisitor(r);
  if (visitor === null) return undefined;
  const key = JSON.stringify(visitor.grants.read);
  let packages = publicHomeCache.get(key);
  if (packages === undefined) {
    try {
      packages = await listPackageSummaries(r.env, visitor);
    } catch (err) {
      console.error(
        "Public packages unreadable:",
        err instanceof Error ? err.message : String(err),
      );
      return undefined;
    }
    publicHomeCache.set(key, packages);
  }
  return packages.length === 0 ? undefined : packages;
}

/** A page of a public package for anyone: `null` when it is not public. */
type PublicPage = (
  r: PanelRequest,
  visitor: AccessIdentity,
  ctx: PageContext,
) => Promise<Response | null>;

/**
 * Runs a package route for a signed-in identity with one of the `allowed` roles. With an
 * `anonymous` variant, a public package is shown to anyone: to a visitor without a session, and
 * to a signed-in one whose own roles or grants do not show it (a publish credential, say), with
 * the signed-in header. Without a session and without a public page the browser goes to the
 * sign-in, so nothing tells whether a private package exists; a signed-in identity without the
 * role gets its notice with `403`.
 */
function packageRoute(
  handler: (r: PanelRequest, identity: Identity, ctx: PageContext) => Promise<Response>,
  allowed: readonly Kind[] = ["read", "admin"],
  anonymous?: PublicPage,
): PanelHandler {
  const asPublic = async (r: PanelRequest, ctx: PageContext): Promise<Response | null> => {
    if (anonymous === undefined) return null;
    const visitor = await publicVisitor(r);
    return visitor === null ? null : anonymous(r, visitor, ctx);
  };
  return async (r) => {
    const identity = await sessionOf(r);
    if (identity === null) return (await asPublic(r, r.ctx)) ?? redirect("/");
    const ctx = await signedInContext(r, identity);
    if (!hasRole(identity, ...allowed)) {
      const shown = await asPublic(r, ctx);
      if (shown !== null) return shown;
      // A credential that only yanks or deletes sees its packages but cannot read their files.
      if (hasRole(identity, "yank", "delete")) {
        const text = "This page is only for credentials that can read packages.";
        return htmlResponse(messagePage(ctx, "Forbidden", text), 403);
      }
      return htmlResponse(publishPage(ctx), 403);
    }
    const response = await handler(r, identity, ctx);
    return response.status === 404 ? ((await asPublic(r, ctx)) ?? response) : response;
  };
}

/**
 * The versions of a package the identity may yank, unyank and delete, and whether it may delete
 * the whole package: the same rule as the API (`mayModify`), so a button is shown only where the
 * request would be allowed.
 */
function packageActions(env: Env, identity: Identity, view: PackageView): PackageActions {
  const allowed = (op: AdminOp["op"], version?: string) =>
    mayModify(env, identity.roles, identity.grants, {
      op,
      eco: view.eco,
      package: view.name,
      ...(version === undefined ? {} : { version }),
    });
  const versions = view.versions.map((v) => v.version);
  return {
    yank: versions.filter((version) => allowed("yank", version)),
    unyank: versions.filter((version) => allowed("unyank", version)),
    delete: versions.filter((version) => allowed("delete", version)),
    deletePackage: allowed("delete"),
  };
}

/**
 * The groups above a package in the breadcrumb of its pages, as the viewer's list at `home`
 * shows them. The simplified tree depends on everything in that list (`listed`); a package that
 * is not in it, or a list that cannot be read, leaves the breadcrumb without groups.
 */
async function groupTrail(
  state: PackageGroups,
  display: GroupDisplay,
  view: { eco: Eco; name: string },
  home: string,
  listed: () => Promise<readonly PackageSummary[]>,
): Promise<GroupCrumb[]> {
  const current = groupOf(state, view.eco, view.name);
  if (display === "off" || current === null) return [];
  if (display === "full") return groupCrumbs({ state, current }, false, home);
  let packages: readonly PackageSummary[];
  try {
    packages = await listed();
  } catch {
    return [];
  }
  const shown = packages.filter((p) => !isPackageHidden(state, p.eco, p.name));
  const tree = displayTree(state, shown, display);
  if (tree === null) return [];
  return treePath(tree, view.eco, view.name).map((node) => ({
    label: node.name,
    href: `${home}#group-${node.id}`,
  }));
}

/** {@link groupTrail} on the package pages of a signed-in reader, as its own list shows them. */
function readerGroupTrail(
  r: PanelRequest,
  identity: Identity,
  state: PackageGroups,
  view: { eco: Eco; name: string },
): Promise<GroupCrumb[]> {
  return groupTrail(state, groupDisplayOf(identity.record), view, "/", async () =>
    ownPackages(await consumerPackages(r.env, identity)),
  );
}

/** How much of the package groups the public registry of this request's host shows. */
async function publicGroupDisplay(r: PanelRequest): Promise<GroupDisplay> {
  return r.siteGroupDisplay ?? (await readPublicAccess(r.env)).group_display;
}

/**
 * {@link groupTrail} on the public pages. A signed-in user who sees one gets no groups: the
 * public list they would link to sends it to its own.
 */
async function publicGroupTrail(
  r: PanelRequest,
  visitor: AccessIdentity,
  ctx: PageContext,
  view: { eco: Eco; name: string },
): Promise<GroupCrumb[]> {
  if (ctx.user !== undefined) return [];
  const [state, display] = await Promise.all([readGroups(r.env), publicGroupDisplay(r)]);
  const own = r.siteBase === undefined;
  return groupTrail(state, display, view, own ? "/packages" : "/", async () =>
    sitePackages(
      own ? ((await publicPackagesFor(r)) ?? []) : await listPackageSummaries(r.env, visitor),
    ),
  );
}

/** A public package page for anyone, or `null` when it is not public. */
async function publicPackageView(
  r: PanelRequest,
  visitor: AccessIdentity,
  ctx: PageContext,
): Promise<Response | null> {
  const { eco = "", name = "" } = r.params;
  const visible = await visiblePackage(r.env, visitor, eco, name);
  if (visible === null) return null;
  const snippets = visible.adapter.clientConfig(
    snippetBase(r),
    null,
    [visible.view.name],
    snippetPrefix(r),
  );
  return htmlResponse(
    packagePage(ctx, {
      view: visible.view,
      snippets,
      warning: visible.adapter.confusionWarning?.([visible.view.name]),
      transitive: visible.transitive,
      anonymous: true,
      ...visible.details,
      admin: false,
      canRead: true,
      actions: { yank: [], unyank: [], delete: [], deletePackage: false },
      trail: await publicGroupTrail(r, visitor, ctx, visible.view),
    }),
  );
}

const packageView = packageRoute(
  async (r, identity, ctx) => {
    const { eco = "", name = "" } = r.params;
    const visible = await visiblePackage(r.env, identity, eco, name);
    if (visible === null) return notFoundPage(ctx);
    const login = `${tokenPrefix(r.env)}${identity.project}`;
    const base = publicUrl(r.env, r.request);
    const snippets = placeholderSnippets(visible.adapter, base, login, [visible.view.name]);
    const admin = hasRole(identity, "admin");
    const canRead = hasRole(identity, "read", "admin");
    const groups = await readGroups(r.env);
    const { eco: viewEco, name: viewName } = visible.view;
    return htmlResponse(
      packagePage(ctx, {
        view: visible.view,
        snippets: canRead ? snippets : [],
        warning: canRead ? visible.adapter.confusionWarning?.([visible.view.name]) : undefined,
        transitive: visible.transitive,
        ...visible.details,
        admin,
        canRead,
        actions: packageActions(r.env, identity, visible.view),
        // Without `read` the home page has no groups to link to.
        ...(admin
          ? {
              groups: {
                state: groups,
                key: packageGroupKey(viewEco, viewName),
                current: groupOf(groups, viewEco, viewName),
              },
            }
          : canRead
            ? { trail: await readerGroupTrail(r, identity, groups, visible.view) }
            : {}),
      }),
    );
  },
  ["read", "admin", "yank", "delete"],
  publicPackageView,
);

const versionView = packageRoute(
  async (r, identity, ctx) => {
    const { eco = "", name = "", version = "" } = r.params;
    const base = publicUrl(r.env, r.request);
    const data = await visibleVersion(r.env, identity, eco, name, version, base);
    if (data === null) return notFoundPage(ctx);
    const groups = await readGroups(r.env);
    return htmlResponse(
      versionPage(ctx, {
        ...data,
        ...(hasRole(identity, "admin")
          ? { groups: { state: groups, current: groupOf(groups, data.eco, data.name) } }
          : { trail: await readerGroupTrail(r, identity, groups, data) }),
      }),
    );
  },
  undefined,
  publicVersionView,
);

/** A public version page for anyone, or `null` when the version is not public. */
async function publicVersionView(
  r: PanelRequest,
  visitor: AccessIdentity,
  ctx: PageContext,
): Promise<Response | null> {
  const { eco = "", name = "", version = "" } = r.params;
  const data = await visibleVersion(
    r.env,
    visitor,
    eco,
    name,
    version,
    snippetBase(r),
    true,
    snippetPrefix(r),
  );
  if (data === null) return null;
  const trail = await publicGroupTrail(r, visitor, ctx, data);
  return htmlResponse(versionPage(ctx, { ...data, trail }));
}

/** The `302` to a presigned download, or `null` when the file is not visible. */
async function downloadResponse(
  r: PanelRequest,
  identity: AccessIdentity,
): Promise<Response | null> {
  const { eco = "", name = "", version = "", file = "" } = r.params;
  if (!isReadMethod(r.request.method)) return null;
  const url = await downloadUrl(r.env, identity, eco, name, version, file, r.now, r.request.method);
  if (url === null) return null;
  return new Response(null, {
    status: 302,
    headers: { location: url, "cache-control": "private, no-store" },
  });
}

const download = packageRoute(
  async (r, identity, ctx) => (await downloadResponse(r, identity)) ?? notFoundPage(ctx),
  undefined,
  downloadResponse,
);

// ---------------------------------------------------------------------------------------------
// Admin pages
// ---------------------------------------------------------------------------------------------

/**
 * Runs an admin route: without a session the browser goes to the login page, a `publish`
 * credential gets its notice and a `read` credential a notice, both with `403`.
 */
function adminRoute(
  handler: (r: PanelRequest, identity: Identity, ctx: PageContext) => Promise<Response>,
): PanelHandler {
  return async (r) => {
    const identity = await sessionOf(r);
    if (identity === null) return redirect("/");
    const ctx = await signedInContext(r, identity);
    if (identity.record.roles.every((role) => role === "publish")) {
      return htmlResponse(publishPage(ctx), 403);
    }
    if (!hasRole(identity, "admin")) {
      const text = "This page is only for admin credentials.";
      return htmlResponse(messagePage(ctx, "Forbidden", text), 403);
    }
    return handler(r, identity, ctx);
  };
}

/** The text of the notice `key` in `notices`; own keys only (`constructor` is no notice). */
function noticeText(
  notices: Readonly<Record<string, string>>,
  key: string | null,
): string | undefined {
  return key !== null && Object.hasOwn(notices, key) ? notices[key] : undefined;
}

/** The notice after a change to the groups, from the `moved` and `to` parameters of the redirect. */
function movedNotice(params: URLSearchParams, groups: PackageGroups): string | undefined {
  const moved = params.get("moved") ?? "";
  if (!/^\d{1,6}$/.test(moved)) return undefined;
  const count = Number(moved);
  const group = findGroup(groups, params.get("to") ?? "");
  const where = group === undefined ? "Ungrouped" : group.name;
  return `Moved ${count} ${count === 1 ? "package" : "packages"} to ${where}.`;
}

/** `GET /admin/packages`; `?organize` adds a checkbox to every row. */
const adminPackages = adminRoute(async (r, identity, ctx) => {
  const [packages, groups] = await Promise.all([
    listPackageSummaries(r.env, identity).then((list) => markPublic(r.env, list)),
    readGroups(r.env),
  ]);
  const notice = movedNotice(r.url.searchParams, groups);
  return htmlResponse(
    adminPackagesPage(ctx, packages, {
      groups,
      organize: r.url.searchParams.has("organize"),
      showHidden: r.url.searchParams.has("hidden"),
      ...(notice === undefined ? {} : { notice }),
    }),
  );
});

/** `POST /admin/packages/move`: the checked packages go to a group, to none or to a new group. */
const movePackagesPost = adminRoute(async (r, identity, ctx) => {
  const form = (await readForm(r.request)) ?? new URLSearchParams();
  const packages = await listPackageSummaries(r.env, identity);
  const byKey = new Map(packages.map((p) => [packageGroupKey(p.eco, p.name), p]));
  const keys = [...new Set(form.getAll("package"))].filter((key) => byKey.has(key));
  const single =
    form.get("return") === "package" && keys.length === 1 ? byKey.get(keys[0] ?? "") : undefined;
  const again = async (error: string, status: number) =>
    htmlResponse(
      adminPackagesPage(ctx, packages, {
        groups: await readGroups(r.env),
        organize: true,
        showHidden: form.get("show_hidden") === "1",
        error,
      }),
      status,
    );
  if (keys.length === 0) return again("Check at least one package to move.", 400);
  let state = await readGroups(r.env, { fresh: true });
  let target: string | null;
  try {
    const name = (form.get("new_name") ?? "").trim();
    if (name !== "") {
      const parent = form.get("new_parent") ?? "";
      target = newGroupId();
      state = createGroup(state, name, parent === "" ? null : parent, target);
    } else {
      const chosen = form.get("target") ?? "";
      target = chosen === "" ? null : chosen;
    }
    state = pruneAssignments(assignPackages(state, keys, target), new Set(byKey.keys()));
  } catch (err) {
    if (!(err instanceof ValidationError)) throw err;
    return again(err.message, err.status);
  }
  await writeGroups(r.env, state);
  if (single !== undefined) return redirect(packageHref(single.eco, single.name));
  const to = target === null ? "" : `&to=${encodeURIComponent(target)}`;
  const hidden = form.get("show_hidden") === "1" ? "&hidden=1" : "";
  return redirect(`/admin/packages?organize=1&moved=${keys.length}${to}${hidden}`);
});

const GROUP_NOTICES: Readonly<Record<string, string>> = {
  created: "Group created.",
  saved: "Group saved.",
  deleted: "Group deleted. Its packages and subgroups moved up one level.",
};

/** The groups page, with the number of packages directly in each group. */
async function groupsView(
  r: PanelRequest,
  identity: Identity,
  ctx: PageContext,
  extra: { notice?: string; error?: string } = {},
  status = 200,
): Promise<Response> {
  const [packages, state] = await Promise.all([
    listPackageSummaries(r.env, identity),
    readGroups(r.env),
  ]);
  const counts = new Map<string, number>();
  for (const p of packages as readonly PackageSummary[]) {
    const id = groupOf(state, p.eco, p.name);
    if (id !== null) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return htmlResponse(groupsPage(ctx, { state, counts, ...extra }), status);
}

const adminGroups = adminRoute(async (r, identity, ctx) => {
  const notice = noticeText(GROUP_NOTICES, r.url.searchParams.get("notice"));
  return groupsView(r, identity, ctx, notice === undefined ? {} : { notice });
});

/**
 * Applies a change to the groups: the redirect to the groups page with `notice`, or the page
 * again with the reason the change was refused.
 */
async function changeGroups(
  r: PanelRequest,
  identity: Identity,
  ctx: PageContext,
  notice: string,
  change: (state: PackageGroups, form: URLSearchParams) => PackageGroups,
): Promise<Response> {
  const form = (await readForm(r.request)) ?? new URLSearchParams();
  const state = await readGroups(r.env, { fresh: true });
  try {
    await writeGroups(r.env, change(state, form));
  } catch (err) {
    if (!(err instanceof ValidationError)) throw err;
    return groupsView(r, identity, ctx, { error: err.message }, err.status);
  }
  return redirect(`/admin/packages/groups?notice=${notice}`);
}

const createGroupPost = adminRoute((r, identity, ctx) =>
  changeGroups(r, identity, ctx, "created", (state, form) => {
    const parent = form.get("parent") ?? "";
    return createGroup(
      state,
      form.get("name") ?? "",
      parent === "" ? null : parent,
      newGroupId(),
      cleanVisibility(form.get("visibility")),
    );
  }),
);

const updateGroupPost = adminRoute((r, identity, ctx) =>
  changeGroups(r, identity, ctx, "saved", (state, form) => {
    const parent = form.get("parent") ?? "";
    return updateGroup(state, r.params.id ?? "", {
      name: form.get("name") ?? "",
      parent: parent === "" ? null : parent,
      ...(form.has("visibility") ? { visibility: cleanVisibility(form.get("visibility")) } : {}),
    });
  }),
);

const deleteGroupPost = adminRoute((r, identity, ctx) =>
  changeGroups(r, identity, ctx, "deleted", (state) => deleteGroup(state, r.params.id ?? "")),
);

const acceptBucketPost = adminRoute(async (r) => {
  await acceptBucket(r.env);
  return redirect("/admin/packages");
});

const adminCredentials = adminRoute(async (r, _identity, ctx) =>
  htmlResponse(credentialsPage(ctx, (await listCredentialViews(r.env)).credentials, r.now)),
);

/**
 * What the grant pickers of the credential pages offer: every package an admin sees and the
 * groups (docs/spec.md, the panel). Nothing is loaded while the bucket check fails (the lists
 * would be those of the wrong bucket), and a failing load only leaves the picker out: the live
 * preview and the rest of the page do not depend on it.
 */
async function pickerData(
  env: Env,
  identity: Identity,
  ctx: PageContext,
): Promise<Pick<NewCredentialData, "picker" | "live">> {
  if (ctx.bucketProblem !== undefined) return {};
  try {
    const [packages, groups] = await Promise.all([
      listPackageSummaries(env, identity),
      readGroups(env),
    ]);
    return { live: true, picker: { packages, groups } };
  } catch {
    return { live: true };
  }
}

const newCredential = adminRoute(async (r, identity, ctx) =>
  htmlResponse(
    newCredentialPage(ctx, {
      ecosystems: enabledEcosystems(r.env),
      ...(await pickerData(r.env, identity, ctx)),
    }),
  ),
);

/** The login of a project's tokens. */
function loginOf(env: Env, project: string): string {
  return `${tokenPrefix(env)}${project}`;
}

/** The roles a secret may use: its scope within the roles of its credential (no scope: all). */
function secretRoles(roles: readonly Kind[], scope: readonly Kind[] | undefined): Kind[] {
  return roles.filter((role) => scope === undefined || scope.includes(role));
}

/** What the message for the person a new secret is for is made from. */
function handoverFor(
  r: PanelRequest,
  credential: CredentialView,
  entry: { scope?: readonly Kind[]; expires?: string | null } | undefined,
  secret: HandoverInput["secret"],
): HandoverInput {
  return {
    server: publicUrl(r.env, r.request),
    login: loginOf(r.env, credential.project),
    secret,
    roles: secretRoles(credential.roles, entry?.scope),
    grants: {
      read: credential.read_grants,
      publish: credential.publish_grants,
      yank: credential.yank_grants,
      delete: credential.delete_grants,
    },
    expires: entry?.expires ?? null,
    adapterOf: (eco) => getAdapter(r.env, eco),
  };
}

/** A one-time page that holds the message: it may load the PDF library from cdnjs. */
function handoverResponse(page: string): Response {
  return htmlResponse(page, 200, { "content-security-policy": HANDOVER_CONTENT_SECURITY_POLICY });
}

/** `POST /admin/credentials/new`: the page with the first secret, or the form again. */
const createCredentialPost = adminRoute(async (r, identity, ctx) => {
  const form = (await readForm(r.request)) ?? new URLSearchParams();
  const { body, values, password, repeat } = credentialForm(form);
  const ecosystems = enabledEcosystems(r.env);
  const again = async (error: string, status: number) =>
    htmlResponse(
      newCredentialPage(ctx, {
        ecosystems,
        error,
        values,
        ...(await pickerData(r.env, identity, ctx)),
      }),
      status,
    );
  const problem = passwordProblem(password, repeat);
  if (problem !== null) return await again(problem, 400);
  let created: Awaited<ReturnType<typeof createCredential>>;
  try {
    created = await createCredential(r.env, body, r.now);
  } catch (err) {
    if (!(err instanceof ValidationError)) throw err;
    return await again(err.message, err.status);
  }
  const { project, roles } = created.credential;
  const kind = roles.join(" + ");
  const next = { href: credentialHref(project), label: "Continue to the credential" };
  const first = created.credential.auth[0];
  if (created.login !== undefined) {
    const { password } = created.login;
    return handoverResponse(
      loginSecretPage(ctx, {
        title: "Credential created",
        text: markup`The ${kind} credential <strong>${project}</strong> has been created. Sign in as <code>${project}</code> with this password.`,
        project,
        password,
        ...totpOf(created.login),
        next,
        handover: handoverFor(r, created.credential, first, {
          kind: "login",
          password,
          ...totpOf(created.login),
        }),
      }),
    );
  }
  if (created.token === undefined) return redirect(`${credentialHref(project)}?tab=secrets`);
  return handoverResponse(
    tokenPage(ctx, {
      title: "Credential created",
      text: markup`The ${kind} credential <strong>${project}</strong> has been created.`,
      token: created.token,
      next,
      handover: handoverFor(r, created.credential, first, { kind: "key", token: created.token }),
    }),
  );
});

/** The `totp` field of {@link loginSecretPage} for a created `login` secret, if it has one. */
function totpOf(login: { totp?: { secret: string; otpauth_uri: string } }) {
  return login.totp === undefined
    ? {}
    : { totp: { secret: login.totp.secret, otpauthUri: login.totp.otpauth_uri } };
}

/** The values of the "add a secret" form that edit the `gh` entry `entry`. */
function editValues(entry: CredentialView["auth"][number]): SecretFormValues | null {
  if (entry.type !== "gh") return null;
  return {
    type: "gh",
    // The copy keeps the roles of the secret it replaces.
    scope: KINDS.filter((role) => entry.scope.includes(role)),
    totp: false,
    description: entry.description ?? "",
    replaces: entry.id,
    expire_old: true,
    repository: entry.repository,
    repository_id: entry.repository_id ?? "",
    repository_owner_id: entry.repository_owner_id ?? "",
    ref: entry.ref ?? "",
    workflow: entry.workflow ?? "",
    environment: entry.environment ?? "",
    pin_on_first_use: entry.pin_on_first_use !== false,
    expires: entry.expires === null ? "" : entry.expires.slice(0, 10),
  };
}

/**
 * What the saved grants of a credential match and reach (`POST /api/v1/grants/check`, docs/api.md
 * 6.31), one check per grant role it holds; the read check counts the public grants when the
 * credential includes them. Nothing is analysed while the bucket check fails (the graphs would
 * be those of the wrong bucket), and a failing analysis only leaves the page without it.
 */
async function analyseGrants(
  env: Env,
  ctx: PageContext,
  credential: CredentialView,
): Promise<Pick<CredentialPageData, "checks" | "checksFailed">> {
  const roles = GRANT_ROLES.filter((role) => credential.roles.includes(role));
  if (roles.length === 0) return {};
  if (ctx.bucketProblem !== undefined) return { checksFailed: true };
  try {
    const results = await runGrantChecks(
      env,
      roles.map((role) => ({
        role,
        grants: credential[`${role}_grants`],
        includePublic: credential.include_public,
      })),
    );
    return { checks: Object.fromEntries(roles.map((role, i) => [role, results[i]])) };
  } catch {
    return { checksFailed: true };
  }
}

/**
 * The page of one credential: the tab named by `?tab=` (`?add=1` opens the "add a secret"
 * form), or the secrets tab with a refused "add a secret" form.
 */
async function renderCredential(
  r: PanelRequest,
  identity: Identity,
  ctx: PageContext,
  project: string,
  refused?: { error: string; values: SecretFormValues; status: number },
  scopeRefused?: { id: string; scope: Kind[]; error: string; status: number },
  grantsRefused?: { error: string; status: number },
): Promise<Response> {
  let credential;
  try {
    credential = await readCredentialView(r.env, project);
  } catch (err) {
    if (err instanceof ValidationError && err.code === "not_found") {
      return htmlResponse(messagePage(ctx, "Not found", "This credential does not exist."), 404);
    }
    throw err;
  }
  // `?edit=<id>` fills the "add a secret" form with that `gh` secret (docs/api.md 6.17).
  const editId = r.url.searchParams.get("edit") ?? "";
  const editing =
    refused !== undefined || editId === ""
      ? null
      : credential.auth.find((e) => e.id === editId || e.id.startsWith(editId));
  const edit = editing === null || editing === undefined ? null : editValues(editing);
  // Any other secret of a credential with both roles has its roles changed in place.
  let editScope: ScopeEdit | undefined;
  if (scopeRefused !== undefined) {
    editScope = { id: scopeRefused.id, scope: scopeRefused.scope, error: scopeRefused.error };
  } else if (
    editing !== null &&
    editing !== undefined &&
    edit === null &&
    credential.roles.length > 1
  ) {
    editScope = {
      id: editing.id,
      scope: KINDS.filter((role) => editing.scope.includes(role)),
    };
  }
  const tab =
    grantsRefused !== undefined
      ? "grants"
      : edit === null && editScope === undefined
        ? credentialTab(r.url.searchParams.get("tab"))
        : "secrets";
  const picker = tab === "grants" ? await pickerData(r.env, identity, ctx) : {};
  // Only when asked for: a broad grant in a large registry may cost more CPU than a request has,
  // and that must not take the page that edits the grants with it.
  const asked = tab === "grants" && r.url.searchParams.get("check") === "1";
  const analysis = asked ? await analyseGrants(r.env, ctx, credential) : {};
  const page = credentialPage(ctx, {
    credential,
    ecosystems: enabledEcosystems(r.env),
    now: r.now,
    login: loginOf(r.env, project),
    tab,
    ...analysis,
    ...picker,
    addSecret: r.url.searchParams.get("add") === "1" || edit !== null,
    secretError: refused?.error,
    secretValues: refused?.values ?? edit ?? undefined,
    editScope,
    grants: {
      ...(grantsRefused === undefined ? {} : { error: grantsRefused.error }),
      ...grantsNotice(r),
    },
  });
  return htmlResponse(
    page,
    refused?.status ?? scopeRefused?.status ?? grantsRefused?.status ?? 200,
  );
}

/** The notice after an action on a grant issue, from `?notice=` (anything else is ignored). */
function grantsNotice(r: PanelRequest): { notice?: string } {
  return publicNotice(r, GRANT_ISSUE_NOTICES);
}

const credentialView = adminRoute(async (r, identity, ctx) =>
  renderCredential(r, identity, ctx, r.params.project ?? ""),
);

/**
 * `POST /admin/credentials/<project>/secrets`: a `key` secret answers with the token page, a
 * `login` secret with the password page, a `gh` secret goes back to the credential; an error
 * shows the credential with the form again.
 */
const addSecretPost = adminRoute(async (r, identity, ctx) => {
  const project = r.params.project ?? "";
  const form = (await readForm(r.request)) ?? new URLSearchParams();
  const { body, values, password, repeat } = secretForm(form);
  const problem = passwordProblem(password, repeat);
  if (problem !== null) {
    return renderCredential(r, identity, ctx, project, { error: problem, values, status: 400 });
  }
  let added: Awaited<ReturnType<typeof addSecret>>;
  try {
    added = await addSecret(r.env, project, body, r.now);
  } catch (err) {
    if (!(err instanceof ValidationError)) throw err;
    // A credential that is gone is answered with its `404` page.
    if (err.code === "not_found" && err.message === "Credential not found.") {
      return renderCredential(r, identity, ctx, project);
    }
    return renderCredential(r, identity, ctx, project, {
      error: err.message,
      values,
      status: err.status,
    });
  }
  const next = { href: `${credentialHref(project)}?tab=secrets`, label: "Back to the credential" };
  if (added.login !== undefined) {
    const { password } = added.login;
    return handoverResponse(
      loginSecretPage(ctx, {
        title: "Login added",
        text: markup`A new login (<code>${added.secret.id}</code>) has been added to <strong>${project}</strong>. Sign in as <code>${project}</code> with this password.`,
        project,
        password,
        ...totpOf(added.login),
        next,
        handover: handoverFor(r, await readCredentialView(r.env, project), added.secret, {
          kind: "login",
          password,
          ...totpOf(added.login),
        }),
      }),
    );
  }
  if (added.token === undefined) return redirect(`${credentialHref(project)}?tab=secrets`);
  return handoverResponse(
    tokenPage(ctx, {
      title: "Secret added",
      text: markup`A new key secret (<code>${added.secret.id}</code>) has been added to <strong>${project}</strong>.`,
      token: added.token,
      next,
      handover: handoverFor(r, await readCredentialView(r.env, project), added.secret, {
        kind: "key",
        token: added.token,
      }),
    }),
  );
});

/**
 * `POST /admin/credentials/<project>/secrets/<id>`: changes the roles of a secret in place and
 * goes back to the secrets tab; an error shows the form again.
 */
const updateSecretPost = adminRoute(async (r, identity, ctx) => {
  const project = r.params.project ?? "";
  const id = r.params.id ?? "";
  const form = (await readForm(r.request)) ?? new URLSearchParams();
  const scope = formScope(form);
  try {
    await updateSecret(r.env, project, id, { scope }, r.now);
  } catch (err) {
    if (!(err instanceof ValidationError)) throw err;
    if (err.code === "not_found" && err.message === "Credential not found.") {
      return renderCredential(r, identity, ctx, project);
    }
    return renderCredential(r, identity, ctx, project, undefined, {
      id,
      scope,
      error: err.message,
      status: err.status,
    });
  }
  return redirect(`${credentialHref(project)}?tab=secrets`);
});

const PUBLIC_NOTICES: Readonly<Record<string, string>> = {
  created: "Public registry created. Add its grants below.",
  added: "Public grant added.",
  present: "That public grant exists already.",
  ...GRANT_ISSUE_NOTICES,
};

/** The notices of the list of public registries, after a registry is turned off or deleted. */
const REGISTRIES_NOTICES: Readonly<Record<string, string>> = {
  off: "The default registry is off.",
  deleted: "Public registry deleted.",
};

/** The notice named by a page's `notice` parameter in `notices`, if any. */
function publicNotice(
  r: PanelRequest,
  notices: Readonly<Record<string, string>> = PUBLIC_NOTICES,
): { notice?: string } {
  const notice = noticeText(notices, r.url.searchParams.get("notice"));
  return notice === undefined ? {} : { notice };
}

/** `GET /admin/public`: the public registries, the default one first (docs/spec.md). */
async function registriesView(
  r: PanelRequest,
  ctx: PageContext,
  extra: Pick<RegistriesPageData, "notice" | "error" | "adding"> = {},
  status = 200,
): Promise<Response> {
  const [access, repositories] = await Promise.all([
    readPublicAccess(r.env, { fresh: true }),
    readPublicRepositories(r.env, { fresh: true }),
  ]);
  return htmlResponse(
    publicRegistriesPage(ctx, {
      defaultRegistry: {
        grants: access.grants.length,
        base: `${publicUrl(r.env, r.request)}/public`,
        migrationIssues: access.migrationIssues,
      },
      repositories,
      ...extra,
    }),
    status,
  );
}

/**
 * One public registry's page: the default one (`repository` undefined) or a repository. The
 * grants come from KV (not the isolate cache); the dependencies unless the bucket is not the
 * installation's own.
 */
async function registryView(
  r: PanelRequest,
  ctx: PageContext,
  repository: PublicRepository | undefined,
  extra: Pick<RegistryPageData, "notice" | "error"> = {},
  status = 200,
): Promise<Response> {
  const access =
    repository === undefined ? await readPublicAccess(r.env, { fresh: true }) : repository;
  const { grants } = access;
  const known = ctx.bucketProblem === undefined;
  const dependencies = known ? await publicDependencies(r.env, grants) : [];
  return htmlResponse(
    publicRegistryPage(ctx, {
      ...(repository === undefined ? {} : { repository }),
      tab: registryTab(r.url.searchParams.get("tab")),
      grants,
      groupDisplay: access.group_display,
      migrationIssues: access.migrationIssues,
      dependencies: dependencies.map((dep) => ({
        ...dep,
        plan: dependencyProposals(dep, grants),
      })),
      ecosystems: enabledEcosystems(r.env),
      bases:
        repository === undefined
          ? [`${publicUrl(r.env, r.request)}/public`]
          : repository.hosts.map((host) => `https://${host}`),
      dependenciesKnown: known,
      ...extra,
    }),
    status,
  );
}

/** The repository named by the route's `id`, read from KV. */
async function routeRepository(r: PanelRequest): Promise<PublicRepository | undefined> {
  return (await readPublicRepositories(r.env, { fresh: true })).find((x) => x.id === r.params.id);
}

const adminPublic = adminRoute(async (r, _identity, ctx) =>
  registriesView(r, ctx, publicNotice(r, REGISTRIES_NOTICES)),
);

const adminDefaultRegistry = adminRoute(async (r, _identity, ctx) =>
  registryView(r, ctx, undefined, publicNotice(r)),
);

/** Why "Add to public" cannot verify anything while the bucket is not the installation's own. */
const BUCKET_UNKNOWN =
  "The dependencies cannot be read while the R2 bucket is not the installation's own, so nothing can be added.";

/**
 * The `versions` of an "Add to public" form: the proposals ticked. An empty selection is an
 * error, never the grant `*`: nothing is written. The server checks each against the
 * dependency's current proposals before it writes anything.
 */
function formVersions(form: URLSearchParams): string[] {
  const all = form
    .getAll("versions")
    .map((v) => v.trim())
    .filter((v) => v !== "");
  if (all.length === 0) {
    throw new ValidationError("invalid_request", "Select at least one proposal to add.");
  }
  return [...new Set(all)];
}

/** `POST /admin/public/add`: "Add to public" for the default registry. */
const addPublicPost = adminRoute(async (r, _identity, ctx) => {
  const form = (await readForm(r.request)) ?? new URLSearchParams();
  try {
    if (ctx.bucketProblem !== undefined)
      throw new ValidationError("invalid_request", BUCKET_UNKNOWN);
    // The ticked proposals are recomputed and verified together, then written once.
    const added = await addPublicProposals(
      r.env,
      (form.get("eco") ?? "").trim(),
      (form.get("package") ?? "").trim(),
      formVersions(form),
    );
    return redirect(`${DEFAULT_REGISTRY_HREF}?notice=${added ? "added" : "present"}`);
  } catch (err) {
    if (!(err instanceof ValidationError)) throw err;
    return registryView(r, ctx, undefined, { error: err.message }, err.status);
  }
});

/** The hosts of a form field, separated by spaces, commas or lines. */
function formHosts(form: URLSearchParams): string[] {
  return (form.get("hosts") ?? "").split(/[\s,]+/).filter((h) => h !== "");
}

/** `POST /admin/public/repositories`: a new public registry from the form of /admin/public. */
const createRepositoryPost = adminRoute(async (r, _identity, ctx) => {
  const form = (await readForm(r.request)) ?? new URLSearchParams();
  const id = (form.get("id") ?? "").trim();
  const name = (form.get("name") ?? "").trim();
  try {
    const repository = await createPublicRepository(
      r.env,
      { id, ...(name === "" ? {} : { name }), hosts: formHosts(form) },
      new URL(publicUrl(r.env, r.request)).host,
    );
    return redirect(`${repositoryHref(repository.id)}?notice=created`);
  } catch (err) {
    if (!(err instanceof ValidationError)) throw err;
    return registriesView(
      r,
      ctx,
      { error: err.message, adding: { id, name, hosts: form.get("hosts") ?? "" } },
      err.status,
    );
  }
});

const adminRepository = adminRoute(async (r, _identity, ctx) => {
  const repository = await routeRepository(r);
  return repository === undefined
    ? notFoundPage(ctx)
    : registryView(r, ctx, repository, publicNotice(r));
});

/** `POST /admin/public/repositories/<id>/add`: "Add to public" for one public repository. */
const addRepositoryGrantPost = adminRoute(async (r, _identity, ctx) => {
  const form = (await readForm(r.request)) ?? new URLSearchParams();
  const id = r.params.id ?? "";
  try {
    if (ctx.bucketProblem !== undefined)
      throw new ValidationError("invalid_request", BUCKET_UNKNOWN);
    const added = await addRepositoryProposals(
      r.env,
      id,
      (form.get("eco") ?? "").trim(),
      (form.get("package") ?? "").trim(),
      formVersions(form),
    );
    if (added === null) return notFoundPage(ctx);
    return redirect(`${repositoryHref(id)}?notice=${added ? "added" : "present"}`);
  } catch (err) {
    if (!(err instanceof ValidationError)) throw err;
    const repository = await routeRepository(r);
    return repository === undefined
      ? notFoundPage(ctx)
      : registryView(r, ctx, repository, { error: err.message }, err.status);
  }
});

/** The action and new versions of a form that settles a grant issue. */
function issueForm(form: URLSearchParams): { action: IssueAction; versions: string } {
  const action = form.get("action");
  if (!isIssueAction(action)) {
    throw new ValidationError("invalid_request", "Choose what to do with the grant.");
  }
  return { action, versions: form.get("versions") ?? "" };
}

/** `?notice=` after an action on an issue. */
const ISSUE_DONE: Readonly<Record<IssueAction, string>> = {
  review: "reviewed",
  replace: "replaced",
  remove: "removed",
};

/**
 * `POST /admin/credentials/<project>/grant-issues/<id>`: "Mark as reviewed", "Replace with…" or
 * "Remove" on a migration issue of a credential, written as the `PATCH` of `/api/v2` is.
 */
const credentialIssuePost = adminRoute(async (r, identity, ctx) => {
  const form = (await readForm(r.request)) ?? new URLSearchParams();
  const project = r.params.project ?? "";
  try {
    const { action, versions } = issueForm(form);
    await settleCredentialIssue(r.env, project, r.params.id ?? "", action, versions, r.now);
    return redirect(`${credentialHref(project)}?tab=grants&notice=${ISSUE_DONE[action]}`);
  } catch (err) {
    if (!(err instanceof ValidationError)) throw err;
    if (err.code === "not_found" && (await getCredential(r.env, project)) === null) {
      return htmlResponse(messagePage(ctx, "Not found", "This credential does not exist."), 404);
    }
    return renderCredential(r, identity, ctx, project, undefined, undefined, {
      error: err.message,
      status: err.status,
    });
  }
});

/** `POST /admin/public/grant-issues/<id>`: the same for the default public registry. */
const publicIssuePost = adminRoute(async (r, _identity, ctx) => {
  const form = (await readForm(r.request)) ?? new URLSearchParams();
  try {
    const { action, versions } = issueForm(form);
    await settlePublicIssue(r.env, r.params.id ?? "", action, versions);
    return redirect(`${DEFAULT_REGISTRY_HREF}?notice=${ISSUE_DONE[action]}`);
  } catch (err) {
    if (!(err instanceof ValidationError)) throw err;
    return registryView(r, ctx, undefined, { error: err.message }, err.status);
  }
});

/** `POST /admin/public/repositories/<id>/grant-issues/<issue>`: the same for a repository. */
const repositoryIssuePost = adminRoute(async (r, _identity, ctx) => {
  const form = (await readForm(r.request)) ?? new URLSearchParams();
  const id = r.params.id ?? "";
  try {
    const { action, versions } = issueForm(form);
    const settled = await settleRepositoryIssue(
      r.env,
      id,
      r.params.issue ?? "",
      action,
      versions,
      new URL(publicUrl(r.env, r.request)).host,
    );
    if (settled === null) return notFoundPage(ctx);
    return redirect(`${repositoryHref(id)}?notice=${ISSUE_DONE[action]}`);
  } catch (err) {
    if (!(err instanceof ValidationError)) throw err;
    const repository = await routeRepository(r);
    return repository === undefined
      ? notFoundPage(ctx)
      : registryView(r, ctx, repository, { error: err.message }, err.status);
  }
});

const adminSettingsView = adminRoute(async (r, _identity, ctx) =>
  htmlResponse(settingsPage(ctx, await adminSettings(r))),
);

/** The login page again after a failed sign-in. */
function loginFailed(
  r: PanelRequest,
  mode: LoginMode,
  form: URLSearchParams,
  error: string,
): Response {
  const page = loginPage(r.ctx, {
    error,
    mode,
    login: mode === "password" ? (form.get("login") ?? "").trim() : undefined,
  });
  return htmlResponse(page, 401, { "www-authenticate": WWW_AUTHENTICATE });
}

/** A session cookie for `project`, or the page that says sessions are not configured. */
async function startSession(
  r: PanelRequest,
  project: string,
  login?: { entry: string; totpAt?: number },
  extra: string[] = [],
): Promise<Response> {
  let value: string;
  try {
    value = await createSession(r.env, project, { now: () => r.now.getTime() }, login);
  } catch (err) {
    // SESSION_SECRET is missing: the message names the setting, never a secret.
    if (!(err instanceof ValidationError)) throw err;
    return htmlResponse(messagePage(r.ctx, "Sessions are not configured", err.message), 500);
  }
  return redirectWithCookies("/", [sessionCookie(value), ...extra]);
}

/**
 * Whether a secret with these roles opens the panel of its credential: it needs a role other
 * than `publish` (`read`, `yank`, `delete` or `admin`). A secret limited to `publish` does not
 * open the panel of a credential that has others (a credential that only publishes gets the
 * publish notice).
 */
function opensPanel(record: CredentialRecord, roles: readonly Kind[]): boolean {
  if (roles.some((role) => role !== "publish")) return true;
  return record.roles.every((role) => role === "publish");
}

/**
 * The login and password of a `login` secret (docs/api.md 2.6): a session straight away, or
 * a pending sign-in and the one-time code page. `null` when the project has no `login`
 * secret, so that an admin password stored as a `key` (older installations) still works.
 */
async function loginSecretSignIn(r: PanelRequest, form: URLSearchParams): Promise<Response | null> {
  const project = (form.get("login") ?? "").trim();
  const password = (form.get("password") ?? "").trim();
  const now = r.now.getTime();
  const record = project === "" ? null : await getCredential(r.env, project, { now });
  if (record !== null && activeLogins(record, now).length === 0) return null;
  const result =
    password === ""
      ? ({ ok: false } as const)
      : await checkPassword(r.env, { project, password }, now, { allowAdmin: true });
  if (!result.ok || !opensPanel(result.record, effectiveRoles(result.record, result.entry))) {
    return loginFailed(r, "password", form, LOGIN_PASSWORD_FAILED);
  }
  if (!result.needsCode) {
    return startSession(r, result.record.project, { entry: result.entryId });
  }
  const value = await createPending(
    r.env,
    { project: result.record.project, entry: result.entryId, context: PANEL_CONTEXT },
    { now: () => now },
  );
  return redirect("/login/code", { "set-cookie": pendingCookie(value, "/login") });
}

const LOGIN_PASSWORD_FAILED = "The login or the password is not valid.";
const CODE_FAILED = "The one-time code is not valid.";
/** The context of a pending sign-in that belongs to the panel login (not to `/authorize`). */
const PANEL_CONTEXT = "panel";

const login: PanelHandler = async (r) => {
  const form = (await readForm(r.request)) ?? new URLSearchParams();
  const mode: LoginMode = form.get("mode") === "token" ? "token" : "password";
  if (mode === "password") {
    const handled = await loginSecretSignIn(r, form);
    if (handled !== null) return handled;
  }
  const authorization = loginAuthorization(form);
  let auth: Authentication | null = null;
  // The same words for an unknown login, a wrong password and a login without a login secret.
  let error = mode === "password" ? LOGIN_PASSWORD_FAILED : LOGIN_FAILED;
  try {
    auth =
      authorization === null
        ? null
        : await authenticate(new Request(r.url, { headers: { authorization } }), r.env, {
            now: () => r.now.getTime(),
            fetch: r.fetch,
            kindHint: "read",
          });
  } catch (err) {
    // A `_` login that matches several credentials says how to name the project.
    if (!(err instanceof ValidationError) || err.code !== "unauthorized") throw err;
    error = err.message;
  }
  // A yank, unyank or delete login token is not a panel login.
  if (auth !== null && auth.identity.ops !== undefined) auth = null;
  // A secret limited to `publish` does not open the panel of a credential that can also read.
  if (auth !== null && !opensPanel(auth.identity.record, auth.identity.roles)) auth = null;
  if (auth === null) return loginFailed(r, mode, form, error);
  return startSession(r, auth.identity.record.project);
};

/** The pending sign-in of the panel login, with its credential and `login` entry. */
async function panelPending(r: PanelRequest) {
  const pending = await readPending(r.request, r.env, { now: () => r.now.getTime() });
  if (pending === null || pending.context !== PANEL_CONTEXT) return null;
  const record = await getCredential(r.env, pending.project, { now: r.now.getTime() });
  if (record === null) return null;
  const entry = await findLogin(record, pending.entry, r.now.getTime());
  return entry === null ? null : { pending, record, entry };
}

const loginCodeGet: PanelHandler = async (r) => {
  const found = await panelPending(r);
  if (found === null) return redirect("/", { "set-cookie": clearPendingCookie("/login") });
  return htmlResponse(loginCodePage(r.ctx, { project: found.pending.project }));
};

const loginCodePost: PanelHandler = async (r) => {
  const found = await panelPending(r);
  if (found === null) return redirect("/", { "set-cookie": clearPendingCookie("/login") });
  const form = (await readForm(r.request)) ?? new URLSearchParams();
  const now = r.now.getTime();
  const ok = await verifyEntryTotp(r.env, found.record, found.entry, form.get("code") ?? "", now);
  if (!ok) {
    const page = loginCodePage(r.ctx, { project: found.pending.project, error: CODE_FAILED });
    return htmlResponse(page, 401);
  }
  return startSession(r, found.pending.project, { entry: found.pending.entry, totpAt: now }, [
    clearPendingCookie("/login"),
  ]);
};

/** Sessions live only in the signed cookie, so logging out just clears it. */
const logout: PanelHandler = async () => redirect("/", { "set-cookie": clearSessionCookie() });

/** Why the optional password of the first-run form is refused, or `null` when it is fine. */
export function passwordProblem(password: string, repeat: string): string | null {
  if (password === "" && repeat === "") return null;
  if (password.length < MIN_PASSWORD_LENGTH) {
    return `The password must have at least ${MIN_PASSWORD_LENGTH} characters.`;
  }
  return password === repeat ? null : "The passwords do not match.";
}

const firstRun: PanelHandler = async (r) => {
  const done = () =>
    htmlResponse(
      messagePage(r.ctx, "Already set up", "The registry has already been set up."),
      403,
    );
  if (await hasAnyCredential(r.env)) return done();
  // An admin created now could not sign in: the page shows what is missing instead.
  if (sessionsMissing(setupStatus(r.env)))
    return htmlResponse(setupPage(r.ctx, setupStatus(r.env)), 409);
  const form = (await readForm(r.request)) ?? new URLSearchParams();
  const project = (form.get("project") ?? "").trim();
  const password = form.get("password") ?? "";
  const totp = form.has("totp");
  const problem = passwordProblem(password, form.get("password_repeat") ?? "");
  if (problem !== null) {
    return htmlResponse(firstRunView(r, { error: problem, project, totp }), 400);
  }
  try {
    const { login } = await createFirstAdmin(r.env, project, r.now, {
      ...(password === "" ? {} : { password }),
      totp,
    });
    return htmlResponse(
      loginSecretPage(r.ctx, {
        title: "Admin created",
        text: markup`The admin credential <strong>${project}</strong> has been created. Sign in as <code>${project}</code> with this password.`,
        project,
        password: login.password,
        ...totpOf(login),
        next: { href: "/", label: "Continue to sign in" },
      }),
    );
  } catch (err) {
    if (!(err instanceof ValidationError)) throw err;
    if (err.code === "invalid_request") {
      return htmlResponse(firstRunView(r, { error: err.message, project, totp }), 400);
    }
    return done();
  }
};

// ---------------------------------------------------------------------------------------------
// Browser login (docs/api.md 2.6)
// ---------------------------------------------------------------------------------------------

/** A page for a login request that is gone, expired or already decided. */
function authorizeGone(r: PanelRequest): Response {
  return htmlResponse(
    messagePage(
      r.ctx,
      "Login request not valid",
      "This login request has expired or was already handled. Run the command again.",
    ),
    410,
  );
}

/** The login request of the route and the browser's login session, if any. */
interface AuthorizeState {
  id: string;
  session: LoginSession;
  /** Set when the browser has a session started with a `login` secret that is still active. */
  web?: {
    identity: Identity;
    entryId: string;
    entry: NonNullable<Awaited<ReturnType<typeof findLogin>>>;
    totpAt: number | undefined;
  };
}

async function authorizeState(r: PanelRequest): Promise<AuthorizeState | Response> {
  const id = r.params.id ?? "";
  const session = await readLoginSession(r.env, id, r.now);
  if (session === null || (await readDecision(r.env, session.nonce)) !== null) {
    return authorizeGone(r);
  }
  const state: AuthorizeState = { id, session };
  const web = await sessionIdentity(r.request, r.env, { now: () => r.now.getTime() });
  if (web !== null && web.session.entry !== undefined) {
    const entry = await findLogin(web.identity.record, web.session.entry, r.now.getTime());
    if (entry !== null) {
      state.web = {
        identity: web.identity,
        entryId: web.session.entry,
        entry,
        totpAt: web.session.totpAt,
      };
    }
  }
  return state;
}

/** The pending sign-in (password right, one-time code to come) of this login request. */
async function authorizePending(r: PanelRequest, state: AuthorizeState) {
  const pending = await readPending(r.request, r.env, { now: () => r.now.getTime() });
  if (pending === null || pending.context !== state.session.nonce) return null;
  const record = await getCredential(r.env, pending.project, { now: r.now.getTime() });
  if (record === null) return null;
  const entry = await findLogin(record, pending.entry, r.now.getTime());
  // A pull or publish login token carries `read` or `publish`, so a login with neither signs in
  // on those pages no more than it issues such a token; a yank, unyank or delete is for any login.
  if (
    entry === null ||
    (!isAdminPurpose(state.session.purpose) &&
      !effectiveRoles(record, entry).some((role) => role === "read" || role === "publish"))
  ) {
    return null;
  }
  return { pending, record, entry };
}

const authorizePendingPath = "/authorize/";

async function authorizeView(
  r: PanelRequest,
  state: AuthorizeState,
  error?: string,
  status = 200,
): Promise<Response> {
  const { id, session, web } = state;
  if (web === undefined) {
    const checks = (session.scopes ?? []).map((scope) => ({ scope, allowed: true }));
    const pending = await authorizePending(r, state);
    if (pending !== null) {
      const page = authorizeCodePage(r.ctx, id, session, checks, {
        error,
        project: pending.pending.project,
      });
      return htmlResponse(page, status);
    }
    return htmlResponse(authorizeSignInPage(r.ctx, id, session, checks, { error }), status);
  }
  const record = web.identity.record;
  const checks = checkScopes(r.env, record, session.scopes ?? []);
  const problem = approvalProblem(r.env, session, record, web.entry) ?? undefined;
  const needsCode = needsFreshTotp(session, web.entry, web.totpAt, r.now.getTime());
  const extended = session.purpose === "pull" && session.eco !== "generic";
  return htmlResponse(
    authorizeApprovePage(withUser(r.ctx, web.identity), {
      id,
      session,
      checks,
      project: record.project,
      problem,
      needsCode,
      extendedHours: extended ? loginTokenExtendedTtlHours(r.env) : undefined,
      error,
    }),
    status,
  );
}

const authorizeGet: PanelHandler = async (r) => {
  const state = await authorizeState(r);
  return state instanceof Response ? state : authorizeView(r, state);
};

/** Step 1 of signing in on the approval page: the project and its password. */
const authorizeLogin: PanelHandler = async (r) => {
  const state = await authorizeState(r);
  if (state instanceof Response) return state;
  const form = (await readForm(r.request)) ?? new URLSearchParams();
  const project = (form.get("project") ?? "").trim();
  const password = form.get("password") ?? "";
  const now = r.now.getTime();
  const result = await checkPassword(r.env, { project, password }, now, {
    allowAdmin: isAdminPurpose(state.session.purpose),
  });
  if (!result.ok) {
    const checks = (state.session.scopes ?? []).map((scope) => ({ scope, allowed: true }));
    return htmlResponse(
      authorizeSignInPage(r.ctx, state.id, state.session, checks, {
        error: LOGIN_PASSWORD_FAILED,
        project,
      }),
      401,
    );
  }
  const back = `/authorize/${state.id}`;
  if (result.needsCode) {
    const value = await createPending(
      r.env,
      {
        project: result.record.project,
        entry: result.entryId,
        context: state.session.nonce,
      },
      { now: () => now },
    );
    return redirect(back, { "set-cookie": pendingCookie(value, authorizePendingPath) });
  }
  let value: string;
  try {
    value = await createSession(
      r.env,
      result.record.project,
      { now: () => now },
      {
        entry: result.entryId,
      },
    );
  } catch (err) {
    if (!(err instanceof ValidationError)) throw err;
    return htmlResponse(messagePage(r.ctx, "Sessions are not configured", err.message), 500);
  }
  return redirect(back, { "set-cookie": sessionCookie(value) });
};

/** Step 2 of signing in on the approval page: the one-time code. */
const authorizeCode: PanelHandler = async (r) => {
  const state = await authorizeState(r);
  if (state instanceof Response) return state;
  const back = `/authorize/${state.id}`;
  const found = await authorizePending(r, state);
  if (found === null)
    return redirect(back, { "set-cookie": clearPendingCookie(authorizePendingPath) });
  const form = (await readForm(r.request)) ?? new URLSearchParams();
  const now = r.now.getTime();
  const ok = await verifyEntryTotp(r.env, found.record, found.entry, form.get("code") ?? "", now);
  if (!ok) return authorizeView(r, state, CODE_FAILED, 401);
  const value = await createSession(
    r.env,
    found.pending.project,
    { now: () => now },
    {
      entry: found.pending.entry,
      totpAt: now,
    },
  );
  return redirectWithCookies(back, [
    sessionCookie(value),
    clearPendingCookie(authorizePendingPath),
  ]);
};

const authorizeSwitch: PanelHandler = async (r) =>
  redirectWithCookies(`/authorize/${r.params.id ?? ""}`, [
    clearSessionCookie(),
    clearPendingCookie(authorizePendingPath),
  ]);

const authorizeTotp: PanelHandler = async (r) => {
  const state = await authorizeState(r);
  if (state instanceof Response) return state;
  if (state.web === undefined) return redirect(`/authorize/${state.id}`);
  const form = (await readForm(r.request)) ?? new URLSearchParams();
  const now = r.now.getTime();
  const ok = await verifyEntryTotp(
    r.env,
    state.web.identity.record,
    state.web.entry,
    form.get("code") ?? "",
    now,
  );
  if (!ok) return authorizeView(r, state, CODE_FAILED, 401);
  const value = await createSession(
    r.env,
    state.web.identity.record.project,
    { now: () => now },
    {
      entry: state.web.entryId,
      totpAt: now,
    },
  );
  return redirect(`/authorize/${state.id}`, { "set-cookie": sessionCookie(value) });
};

function authorizeDecision(approve: boolean): PanelHandler {
  return async (r) => {
    const state = await authorizeState(r);
    if (state instanceof Response) return state;
    const { web } = state;
    if (web === undefined) return redirect(`/authorize/${state.id}`);
    const now = r.now.getTime();
    if (approve && needsFreshTotp(state.session, web.entry, web.totpAt, now)) {
      return authorizeView(r, state, "Verify a one-time code first.", 403);
    }
    const form = (await readForm(r.request)) ?? new URLSearchParams();
    const extended =
      state.session.purpose === "pull" &&
      state.session.eco !== "generic" &&
      form.get("extended") === "1";
    const done = await decideLoginSession(
      r.env,
      state.session,
      web.identity.record,
      web.entryId,
      approve,
      r.now,
      { extended },
    );
    if (!done) {
      const problem = approvalProblem(r.env, state.session, web.identity.record, web.entry);
      return authorizeView(r, state, problem ?? "This request was already handled.", 403);
    }
    return htmlResponse(authorizeDonePage(withUser(r.ctx, web.identity), approve));
  };
}

const authorizeApprove = authorizeDecision(true);
const authorizeDeny = authorizeDecision(false);

/** Form posts checked by `sameOrigin`. */
const POSTS = new Set<PanelHandler>([
  acceptBucketPost,
  login,
  logout,
  firstRun,
  createCredentialPost,
  addSecretPost,
  updateSecretPost,
  movePackagesPost,
  addPublicPost,
  createRepositoryPost,
  addRepositoryGrantPost,
  credentialIssuePost,
  publicIssuePost,
  repositoryIssuePost,
  createGroupPost,
  updateGroupPost,
  deleteGroupPost,
  loginCodePost,
  authorizeLogin,
  authorizeCode,
  authorizeSwitch,
  authorizeTotp,
  authorizeApprove,
  authorizeDeny,
]);

const routes = new Router<PanelHandler>()
  .add("GET", "/", home)
  .add("POST", "/login", login)
  .add("GET", "/login/code", loginCodeGet)
  .add("POST", "/login/code", loginCodePost)
  .add("POST", "/admin/bucket/accept", acceptBucketPost)
  .add("POST", "/logout", logout)
  .add("POST", "/first-run", firstRun)
  .add("GET", "/packages", publicPackagesView)
  .add("GET", "/packages/:eco/:name", packageView)
  .add("GET", "/packages/:eco/:name/:version", versionView)
  .add("GET", "/packages/:eco/:name/:version/files/:file", download)
  .add("GET", "/admin/packages", adminPackages)
  .add("POST", "/admin/packages/move", movePackagesPost)
  .add("GET", "/admin/packages/groups", adminGroups)
  .add("POST", "/admin/packages/groups", createGroupPost)
  .add("POST", "/admin/packages/groups/:id", updateGroupPost)
  .add("POST", "/admin/packages/groups/:id/delete", deleteGroupPost)
  .add("GET", "/admin/credentials", adminCredentials)
  // Before `:project`, which would match `new` too (see `credentialHref`).
  .add("GET", "/admin/credentials/new", newCredential)
  .add("POST", "/admin/credentials/new", createCredentialPost)
  .add("GET", "/admin/credentials/:project", credentialView)
  .add("POST", "/admin/credentials/:project/grant-issues/:id", credentialIssuePost)
  .add("POST", "/admin/credentials/:project/secrets", addSecretPost)
  .add("POST", "/admin/credentials/:project/secrets/:id", updateSecretPost)
  .add("GET", "/admin/public", adminPublic)
  .add("GET", "/admin/public/default", adminDefaultRegistry)
  .add("POST", "/admin/public/add", addPublicPost)
  .add("POST", "/admin/public/grant-issues/:id", publicIssuePost)
  .add("POST", "/admin/public/repositories", createRepositoryPost)
  .add("GET", "/admin/public/repositories/:id", adminRepository)
  .add("POST", "/admin/public/repositories/:id/add", addRepositoryGrantPost)
  .add("POST", "/admin/public/repositories/:id/grant-issues/:issue", repositoryIssuePost)
  .add("GET", "/admin/settings", adminSettingsView)
  .add("GET", "/authorize/:id", authorizeGet)
  .add("POST", "/authorize/:id/login", authorizeLogin)
  .add("POST", "/authorize/:id/code", authorizeCode)
  .add("POST", "/authorize/:id/switch", authorizeSwitch)
  .add("POST", "/authorize/:id/totp", authorizeTotp)
  .add("POST", "/authorize/:id/approve", authorizeApprove)
  .add("POST", "/authorize/:id/deny", authorizeDeny);

/**
 * Answers a panel route, or returns `null` when the path is not one (static assets and the
 * JSON `404` take over). `HEAD` is answered like `GET` without a body.
 */
export async function handlePanel(
  request: Request,
  env: Env,
  url: URL,
  deps: PanelDeps = {},
): Promise<Response | null> {
  const head = request.method === "HEAD";
  const match = routes.match(head ? "GET" : request.method, url.pathname);
  if (match === null) return null;
  const ctx: PageContext = {
    host: new URL(publicUrl(env, request)).host,
    version: VERSION,
    showVersion: showVersion(env),
  };
  try {
    const problem = await bucketProblem(env);
    if (problem !== null) ctx.bucketProblem = problem;
  } catch {
    // The banner is a courtesy; the page itself decides what a failing bucket means for it.
  }
  if (POSTS.has(match.value) && !sameOrigin(request, env)) {
    return htmlResponse(messagePage(ctx, "Forbidden", "Cross-site form posts are refused."), 403);
  }
  let response: Response;
  try {
    response = await match.value({
      request,
      env,
      url,
      now: deps.now?.() ?? new Date(),
      // The global `fetch` must not be called as a method of another object.
      fetch: deps.fetch ?? ((input, init) => fetch(input, init)),
      waitUntil: deps.waitUntil,
      ctx,
      params: match.params,
    });
  } catch (err) {
    console.error("Unhandled panel error:", err instanceof Error ? err.message : String(err));
    response = htmlResponse(
      messagePage(ctx, "Something went wrong", "The page could not be shown; try again later."),
      500,
    );
  }
  return head
    ? new Response(null, { status: response.status, headers: response.headers })
    : response;
}

// ---------------------------------------------------------------------------------------------
// Public repositories on domains of their own
// ---------------------------------------------------------------------------------------------

/**
 * What the list of a public registry shows: its packages without those in hidden groups and,
 * where the registry shows the package groups, the groups (otherwise their names stay internal).
 */
async function publicList(
  r: PanelRequest,
  packages: readonly PackageSummary[],
): Promise<Pick<PublicSiteData, "packages" | "groups">> {
  const [state, display] = await Promise.all([readGroups(r.env), publicGroupDisplay(r)]);
  return {
    packages: packages.filter((p) => !isPackageHidden(state, p.eco, p.name)),
    ...(display === "off" ? {} : { groups: { state, display } }),
  };
}

/**
 * `GET /packages` on this registry's own host: the default public registry's packages for a
 * visitor without a session; a signed-in user goes to its own list, `/`, and so does anyone
 * while the default registry is off.
 */
async function publicPackagesView(r: PanelRequest): Promise<Response> {
  if ((await sessionOf(r)) !== null) return redirect("/");
  const packages = await publicPackagesFor(r);
  if (packages === undefined) return redirect("/");
  return htmlResponse(
    publicSitePage(r.ctx, {
      name: "Public packages",
      ...(await publicList(r, packages)),
      base: `${publicUrl(r.env, r.request)}/public`,
    }),
  );
}

/** What a public repository's host serves besides its protocols: its pages, for anyone. */
const siteRoutes = new Router<
  (r: PanelRequest, visitor: AccessIdentity) => Promise<Response | null>
>()
  .add("GET", "/", async (r, visitor) => {
    const list = await publicList(r, await listPackageSummaries(r.env, visitor));
    return htmlResponse(
      publicSitePage(r.ctx, { name: r.ctx.site ?? r.ctx.host, ...list, base: r.url.origin }),
    );
  })
  .add("GET", "/packages/:eco/:name", (r, visitor) => publicPackageView(r, visitor, r.ctx))
  .add("GET", "/packages/:eco/:name/:version", (r, visitor) => publicVersionView(r, visitor, r.ctx))
  .add("GET", "/packages/:eco/:name/:version/files/:file", (r, visitor) =>
    downloadResponse(r, visitor),
  );

/**
 * Answers a page of a public repository's host (docs/spec.md, "Public repositories"): the
 * landing page with its packages, their package and version pages and downloads, all for
 * anyone and with configuration for the host itself; `null` for any other path (static files
 * and the JSON `404` take over). There is no sign-in and no administration on such a host.
 */
export async function handlePublicSitePanel(
  request: Request,
  env: Env,
  url: URL,
  site: PublicRepository,
  deps: PanelDeps = {},
): Promise<Response | null> {
  const head = request.method === "HEAD";
  const match = siteRoutes.match(head ? "GET" : request.method, url.pathname);
  if (match === null) return null;
  const ctx: PageContext = {
    host: url.host,
    version: VERSION,
    showVersion: showVersion(env),
    site: site.name,
  };
  try {
    const problem = await bucketProblem(env);
    if (problem !== null) ctx.bucketProblem = problem;
  } catch {
    // The page itself decides what a failing bucket means for it.
  }
  const notFound = () =>
    htmlResponse(messagePage(ctx, "Not found", "This package or version is not public here."), 404);
  let response: Response;
  if (ctx.bucketProblem !== undefined || site.grants.length === 0) {
    response =
      url.pathname === "/"
        ? htmlResponse(publicSitePage(ctx, { name: site.name, packages: [], base: url.origin }))
        : notFound();
  } else {
    const r: PanelRequest = {
      request,
      env,
      url,
      now: deps.now?.() ?? new Date(),
      fetch: deps.fetch ?? ((input, init) => fetch(input, init)),
      waitUntil: deps.waitUntil,
      ctx,
      params: match.params,
      siteBase: url.origin,
      siteGroupDisplay: site.group_display,
    };
    try {
      response = (await match.value(r, repositoryIdentity(site))) ?? notFound();
    } catch (err) {
      console.error(
        "Unhandled public page error:",
        err instanceof Error ? err.message : String(err),
      );
      response = htmlResponse(
        messagePage(ctx, "Something went wrong", "The page could not be shown; try again later."),
        500,
      );
    }
  }
  return head
    ? new Response(null, { status: response.status, headers: response.headers })
    : response;
}
