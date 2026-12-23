/**
 * Contracts shared by the kernel and the ecosystem adapters (see "Adapters and endpoints" in
 * docs/spec.md). Adapters implement {@link Adapter}; they never touch R2, KV or auth.
 */

/** Supported ecosystems. */
export type Eco = "composer" | "npm" | "cargo" | "generic" | "nuget" | "swift" | "maven" | "oci";

/** All ecosystems, in a stable order. */
export const ECOS: readonly Eco[] = [
  "composer",
  "npm",
  "cargo",
  "generic",
  "nuget",
  "swift",
  "maven",
  "oci",
];

/**
 * The ecosystems an installation without an `ECOSYSTEMS` list serves: all but `oci`, which has
 * to be named.
 */
export const DEFAULT_ECOS: readonly Eco[] = ECOS.filter((eco) => eco !== "oci");

/** Narrows an arbitrary value to {@link Eco}. */
export function isEco(value: unknown): value is Eco {
  return typeof value === "string" && (ECOS as readonly string[]).includes(value);
}

/** What a prerelease version is a prerelease OF, and its identifiers (docs/api.md 5.1). */
export interface PrereleaseInfo {
  /** The release this prerelease leads to, as a valid version of the ecosystem (`1.2.0` for `1.2.0-beta.1`). */
  target: string;
  /** The prerelease identifiers, normalised the way the ecosystem compares them. Numbers as decimal strings. */
  identifiers: readonly string[];
}

/**
 * Result of translating a 0.5.0 grant constraint into the shared grant syntax (docs/spec.md,
 * "Grants"). `narrowed` never widens access; `unsupported` has no safe translation.
 */
export interface LegacyVersionsTranslation {
  status: "equivalent" | "narrowed" | "unsupported";
  /** Canonical new expression; `null` when unsupported. */
  versions: string | null;
  /** English explanation for `narrowed` and `unsupported` (shown to admins); `null` when equivalent. */
  reason: string | null;
}

/**
 * One file of a version. The kernel only requires a non-empty list with unique names; roles are
 * an adapter decision: composer, npm and cargo require exactly one file with role `archive` (a
 * single file without a role counts as the archive), generic ignores `role` and uses `labels`.
 */
export interface ManifestFile {
  /** File name, unique within the version. */
  name: string;
  /** Size in bytes. */
  size: number;
  /** SHA-256 of the file, 64 lower-case hex characters. */
  sha256: string;
  role?: string;
  labels?: Record<string, string>;
  /**
   * Extra digests besides `sha256` (lower-case hex by algorithm, e.g. `{ "sha1": "…" }`),
   * computed by the kernel at `commit` for the algorithms the adapter declares in
   * {@link Adapter.digests}. Never sent by clients.
   */
  digests?: Record<string, string>;
}

/** Extra digest algorithms an adapter may declare (docs/api.md 6.5). */
export type DigestAlgorithm = "sha1" | "md5" | "sha512";

/** Every {@link DigestAlgorithm}. */
export const DIGEST_ALGORITHMS: readonly DigestAlgorithm[] = ["sha1", "md5", "sha512"];

function isStringRecord(value: unknown): value is Record<string, string> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.values(value).every((v) => typeof v === "string")
  );
}

/** Narrows an arbitrary value to {@link ManifestFile} (shape only). */
export function isManifestFile(value: unknown): value is ManifestFile {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const f = value as Record<string, unknown>;
  return (
    typeof f.name === "string" &&
    typeof f.size === "number" &&
    typeof f.sha256 === "string" &&
    (f.role === undefined || typeof f.role === "string") &&
    (f.labels === undefined || isStringRecord(f.labels)) &&
    (f.digests === undefined || isStringRecord(f.digests))
  );
}

/**
 * Normalised version manifest stored at `<eco>/pkg/<name>/<version>/manifest.json`. It is the
 * only durable data contract: indexes are always rebuilt from manifests.
 */
export interface Manifest {
  eco: Eco;
  /** Decoded package name, e.g. `@acme/sdk`. */
  name: string;
  version: string;
  /** The files of the version: non-empty, unique names. */
  files: ManifestFile[];
  /** RFC 3339 timestamp of the commit. */
  published: string;
  /** `[<source>.]<project>` of the credential that published the version. */
  publishedBy: string;
  yanked: boolean;
  /** Whatever the adapter needs to reproduce the version's entry in the index. */
  native: Record<string, unknown>;
  /**
   * Publish options the adapter keeps next to `native` because they are not part of the
   * ecosystem's own metadata (npm: the requested dist-tag, `{ tag }`). Optional; absent for
   * most ecosystems.
   */
  meta?: Record<string, unknown>;
}

/** One generated index file written to R2. */
export interface IndexFile {
  /** R2 key, under `<eco>/index/`. */
  key: string;
  body: string;
  contentType: string;
}

/** Body of `POST /api/v1/publish/init` (docs/api.md 6.4). */
export interface PublishInit {
  eco: Eco;
  name: string;
  version: string;
  /** The files to upload: non-empty, unique names. */
  files: ManifestFile[];
  /** Ecosystem-native metadata (`composer.json`, `package.json`, cargo index line). */
  manifest: Record<string, unknown>;
  /** npm only: dist-tag to point at this version. */
  tag?: string;
  /** Add files to an existing version instead of publishing a new one (adapters with
   * `supportsAppend` only). */
  append?: boolean;
}

/**
 * A view of an index file that the adapter's route asks for and gets back in
 * {@link Adapter.filterIndex}: one version, the latest one, query filters. The kernel does not
 * interpret it.
 */
export interface IndexSelector {
  /** Only the highest qualifying version (e.g. generic `latest`). */
  latest?: boolean;
  /** Only this exact version. */
  version?: string;
  /** Also return yanked versions. */
  includeYanked?: boolean;
  /** Also consider prerelease versions. */
  prerelease?: boolean;
  /** `[key, value]` pairs every returned file must carry. */
  labels?: [string, string][];
  /**
   * Only versions satisfying this constraint in the ecosystem's syntax (generic
   * `?version=<range>`); already validated by the route.
   */
  range?: string;
  /** Only this file of the selected version (e.g. a Maven checksum of one file). */
  file?: string;
}

/** A read of an index file, which the kernel filters by the caller's grants. */
export interface IndexRoute {
  kind: "index";
  /** R2 key of the index file. */
  key: string;
  /** Decoded package name the index belongs to. */
  name: string;
  /**
   * Selects one entry of the index instead of the whole file (npm: a version or a dist-tag,
   * `GET /npm/<name>/<version>`). Passed to {@link Adapter.filterIndex} with the route.
   */
  version?: string;
  /**
   * An alternative rendering of the same index file (cargo: `api` for
   * `GET /cargo/api/v1/crates/<name>`). Passed to {@link Adapter.filterIndex} with the route.
   */
  view?: string;
  /**
   * What the request selects within the index (generic, NuGet: one version, the latest one,
   * query filters). Passed to {@link Adapter.filterIndex} with the route.
   */
  selector?: IndexSelector;
}

/**
 * A filtered index served verbatim with its own content type instead of as JSON (e.g. the
 * NuGet `.nuspec` taken out of a JSON index file), optionally with another status than `200`
 * and extra headers (e.g. a Swift `410` for a yanked release, `Link` headers).
 */
export class RawIndexBody {
  constructor(
    readonly body: string,
    readonly contentType: string,
    readonly status = 200,
    readonly headers: Readonly<Record<string, string>> = {},
  ) {}
}

/**
 * A file of a version. The kernel reads the version's manifest to find the file and asks
 * {@link Adapter.fileKey} for its key. Unless the file is inline, the kernel redirects to
 * a URL signed for the request's method (`GET` or `HEAD`).
 */
export interface ArchiveRoute {
  kind: "archive";
  name: string;
  version: string;
  /**
   * File name within the version, or `null` for the version's archive: the file with role
   * `archive`, or the only file when it has no role. An adapter with
   * {@link Adapter.selectFile} interprets it itself.
   */
  file: string | null;
  /**
   * Serve small text files directly so the final response carries adapter headers
   * (SwiftPM discovers other `Package.swift` variants via `Link`). Stream on `GET` and
   * read only object metadata on `HEAD`, using {@link ArchiveRoute.contentType} for both.
   */
  inline?: true;
  /** Content type of an {@link ArchiveRoute.inline} response. */
  contentType?: string;
  /**
   * The request's query as parsed by the adapter's route (e.g. generic labels), for
   * {@link Adapter.selectFile}. The kernel does not interpret it.
   */
  selector?: IndexSelector;
  /**
   * The version is not known from the path (generic `latest`): the kernel first filters this
   * index route with {@link Adapter.filterIndex} and the caller's grants, exactly as when
   * serving it, and downloads from the version named by the `version` field of the result
   * instead of {@link ArchiveRoute.version}. The grant check of that version still applies.
   */
  resolve?: IndexRoute;
}

/** The file an {@link ArchiveRoute} serves, with extra response headers. */
export interface FileSelection {
  file: ManifestFile;
  /** Added to the response (e.g. Swift `Digest`, `Link`). */
  headers?: Record<string, string>;
}

/**
 * The list of packages of the ecosystem (e.g. Composer's `packages.json`). It depends on the
 * credential, so the kernel computes the visible package names and asks
 * {@link Adapter.buildListing} for the body.
 */
export interface ListingRoute {
  kind: "listing";
  /** Which listing of the adapter, when it has several (e.g. NuGet `service`, `search`). */
  listing?: string;
  /** The request's options as parsed by the adapter's route (e.g. a search query). */
  options?: Readonly<Record<string, string | number | boolean>>;
}

/**
 * A fixed body answered to any authenticated caller (e.g. `npm ping`): JSON with `200` by
 * default; with `contentType`, the `body` string is sent verbatim.
 */
export interface StaticRoute {
  kind: "static";
  body: unknown;
  /** Status of the response; default `200`. */
  status?: number;
  /** Content type of a verbatim string `body` (e.g. Swift problem details). */
  contentType?: string;
}

/**
 * The caller's identity in the ecosystem's format (`npm whoami`): the kernel answers
 * `{ "username": "<project>" }` to any authenticated caller.
 */
export interface WhoamiRoute {
  kind: "whoami";
}

/**
 * A configuration document that depends on `PUBLIC_URL` (cargo's `config.json`). The kernel
 * asks {@link Adapter.buildConfig} for the JSON body.
 */
export interface ConfigRoute {
  kind: "config";
}

/** Which part of a sorted list a request asks for: at most `n` entries, those after `last`. */
export interface PageQuery {
  n?: number;
  last?: string;
}

/**
 * A read of a repository ({@link RepositorySupport}), which the kernel resolves with the caller's
 * grants. `reference` is a version, a tag or a digest; digests are `sha256:<hex>`, and any other
 * value is one that nothing has.
 */
export type RepositoryRoute = { kind: "repository"; name: string } & (
  | { view: "manifest"; reference: string }
  | { view: "blob"; digest: string }
  | { view: "tags"; page: PageQuery }
  | { view: "referrers"; digest: string; artifactType?: string }
);

/** Every native read route accepts both methods and selects the same resource for each. */
export function isReadMethod(method: string): method is "GET" | "HEAD" {
  return method === "GET" || method === "HEAD";
}

/** Any route of a native read protocol. */
export type NativeRoute =
  | IndexRoute
  | ArchiveRoute
  | ListingRoute
  | StaticRoute
  | WhoamiRoute
  | ConfigRoute
  | RepositoryRoute;

/** A ready-to-paste client configuration snippet for the home page. */
export interface Snippet {
  title: string;
  filename: string;
  /** Language hint for display, e.g. `json`, `ini`, `toml`. */
  language: string;
  body: string;
  /** One sentence on what the snippet does and where it goes. */
  description?: string;
  /**
   * Snippets that share a group are alternative ways to do the same thing: the panel shows
   * them in one chooser labelled with the group name, one {@link variant} at a time.
   */
  group?: string;
  /** The label of the snippet's alternative in its group; snippets with the same one go together. */
  variant?: string;
}

/** Context passed to {@link Adapter.buildIndex}. */
export interface IndexContext {
  /**
   * `PUBLIC_URL` without a trailing slash; for a request under `/public` (docs/api.md 13), the
   * base of the anonymous entry point, `<PUBLIC_URL>/public`.
   */
  publicUrl: string;
  /**
   * The request is served under `/public`, to the anonymous identity: documents that tell the
   * client whether to authenticate (cargo's `auth-required`) say that it need not.
   */
  public?: boolean;
  /** Ecosystem-specific package metadata kept outside the manifests (e.g. npm dist-tags). */
  meta?: Record<string, unknown>;
}

/** Context passed to {@link Adapter.buildListing}. */
export interface ListingContext extends IndexContext {
  /** The route that asked for the listing. */
  route: ListingRoute;
  /** Whether the caller may see a version (grants and transitive access). */
  allowed(name: string, version: string): boolean;
  /**
   * Reads one of the adapter's index files (unfiltered, JSON-decoded); `null` when it is
   * missing or not JSON. For listings that need more than the package names.
   */
  readIndex(key: string): Promise<unknown>;
}

/**
 * A dependency declared by a version manifest (docs/api.md 5.3): the package name as written
 * and its version constraint in the ecosystem's syntax, as written.
 */
export interface Dependency {
  name: string;
  constraint: string;
}

/**
 * What a version of a repository is (docs/spec.md, "OCI module"): one with a name of its own, one
 * without, or an artifact attached to another manifest.
 */
export type VersionKind = "image" | "untagged" | "referrer";

/** What {@link RepositorySupport.prepare} makes of a declaration. */
export interface PreparedPublish {
  /** Every file has one of the roles `manifest`, `config` and `layer`; `published` is empty. */
  manifest: Manifest;
  kind: VersionKind;
  /** Manual tags to point at the version. */
  tags: string[];
  /** Digest of the manifest a referrer refers to. */
  subject?: string;
  root: { digest: string; mediaType: string; size: number };
  /** By file name. */
  mediaTypes: Record<string, string>;
}

/** What a version of a repository holds, by the type its publisher gave it. */
export type VersionContent = "image" | "chart" | "artifact";

/** What the stored metadata says about a version of a repository, for the panel. */
export interface VersionDetails {
  content: VersionContent;
  /** The type of an artifact or chart; absent for an image. */
  artifactType?: string;
  /** Those of the root manifest, as the publisher wrote them: untrusted text. */
  annotations: Record<string, string>;
  /** The manifests an index names, in its order; `[]` for a version of one manifest. */
  manifests: VersionPart[];
}

/** One manifest of an index. */
export interface VersionPart {
  digest: string;
  /** The platform it is the image of, e.g. `linux/arm64/v8`. */
  platform?: string;
  /**
   * It is no image but an attestation (provenance, SBOM); `of` is the digest of the manifest it is
   * about, if it says so.
   */
  attestation?: { of?: string };
}

/**
 * What an ecosystem whose versions share objects provides (docs/spec.md, "OCI module"). Its
 * packages are repositories: the kernel stores them through `src/core/repository/`, and
 * publishes them with `prepare` instead of {@link Adapter.parseManifest}.
 */
export interface RepositorySupport {
  /**
   * How many files a version may have, how many of them may be manifests, and how many referrers
   * one manifest may have.
   */
  limits: { files: number; manifests: number; referrers: number };
  /** Validates what the CLI sent in `init`; rejects with a `ValidationError`. */
  prepare(input: PublishInit): Promise<PreparedPublish>;
  /** Refuses a name that cannot be a manual tag with `invalid_request`. */
  checkTagName(tag: string): void;
  /**
   * The version an automatic tag stands for among `versions`, or `null` when the name is not one
   * or no version qualifies. The kernel passes the versions of kind `image` that the caller may
   * read and that are not yanked, in any order.
   */
  resolveAutomatic(tag: string, versions: readonly string[]): string | null;
  /** Every automatic tag that {@link resolveAutomatic} resolves, with its version. */
  automaticTags(versions: readonly string[]): Record<string, string>;
  /** The file entry of a root manifest, as `prepare` names it. */
  rootFile(root: { readonly digest: string; readonly size: number }): ManifestFile;
  /** What a stored version consists of. */
  details(m: Manifest): VersionDetails;
  /** Headers of a manifest or blob response that name its digest. */
  contentHeaders(digest: string): Record<string, string>;
  /**
   * Body of a `tags` route: `names` are the versions and tags the caller can pull by, in byte
   * order. JSON, or a {@link RawIndexBody} for more headers.
   */
  renderTags(route: RepositoryRoute & { view: "tags" }, names: readonly string[]): unknown;
  /** Whether clients ask for a referrer by this version name; all others only have a digest. */
  isReferrerName(version: string): boolean;
  /** What the list of referrers says about one besides its digest, media type and size. */
  referrerDetails(m: Manifest): Record<string, unknown>;
  /** Body of a `referrers` route, from the descriptors of the referrers the caller may see. */
  renderReferrers(
    route: RepositoryRoute & { view: "referrers" },
    descriptors: readonly Readonly<Record<string, unknown>>[],
  ): unknown;
}

/** What a version of a repository stands for, and whether its name still finds it. */
export interface VersionPin {
  digest: string;
  yanked: boolean;
  kind: VersionKind;
  content: VersionContent;
}

/** One ecosystem module (`src/adapters/<eco>/index.ts`). */
export interface Adapter {
  eco: Eco;
  /**
   * First path segment of the native protocol where it is not `eco`: clients that know only the
   * host of a registry ask for a fixed path. Such a protocol is not served under `/public`.
   */
  nativePrefix?: string;
  /** `basic`: a `401` asks for Basic credentials only, without the Bearer challenge. */
  challenge?: "basic";
  /** Validates and normalises what the CLI sent in `init`; throws `ValidationError`. */
  parseManifest(input: PublishInit): Manifest;
  /** R2 key of one file of a version. */
  fileKey(m: Manifest, file: ManifestFile): string;
  /**
   * The stored form of a package name taken from an `/api/v1` path (NuGet and Swift: lower
   * case, because their names are matched case-insensitively). The name as given when absent.
   */
  storedName?(name: string): string;
  /** A matcher for a grant pattern beyond the shared trailing wildcard, or `null` if invalid. */
  compileGrantPattern?(pattern: string): ((name: string) => boolean) | null;
  /**
   * Index of the colon after the package in `package[:versions[:transitive]][:dependency]`,
   * or -1 when there is none. Defaults to the first colon.
   */
  grantPackageEnd?(text: string): number;
  /**
   * The stored form of a valid version taken from an `/api/v1` path (NuGet: normalised). The
   * version as given when absent.
   */
  storedVersion?(version: string): string;
  /**
   * The name of a package as listings show it, from the manifest of its highest version
   * (NuGet and Swift: the casing it was published with). `m.name` when absent.
   */
  displayName?(m: Manifest): string;
  /** Whether `init` may add files to an existing version (`append`); only generic. */
  supportsAppend?: boolean;
  /**
   * Extra digests of every file that the ecosystem's clients verify (Maven: `sha1`, `md5`,
   * `sha512`). The kernel computes them at `commit` and stores them as `files[].digests`.
   */
  digests?: readonly DigestAlgorithm[];
  /** Present when the packages of the ecosystem are repositories. */
  repository?: RepositorySupport;
  /** Rebuilds the index of one package from all its manifests (including yanked ones). */
  buildIndex(name: string, manifests: Manifest[], ctx: IndexContext): IndexFile[];
  /** Read routing of the native protocol; `null` when the path is not handled. */
  route(req: Request, url: URL): NativeRoute | null;
  /**
   * Body of a {@link ListingRoute} for the packages the caller may see (sorted names). Only
   * adapters that answer listing routes implement it. May throw `ValidationError` (e.g.
   * `not_found`). A {@link RawIndexBody} is sent verbatim, anything else as JSON.
   */
  buildListing?(packages: string[], ctx: ListingContext): unknown;
  /** Body of a {@link ConfigRoute}. Only adapters that answer config routes implement it. */
  buildConfig?(ctx: IndexContext): unknown;
  /**
   * The file an {@link ArchiveRoute} serves from the version's manifest, with extra headers;
   * `null` answers `404`. Without it the kernel takes the file named by `route.file`, or the
   * archive when it is `null`.
   */
  selectFile?(m: Manifest, route: ArchiveRoute, publicUrl: string): FileSelection | null;
  /**
   * Adjusts every native response of the ecosystem, errors included, before it is sent (e.g.
   * Swift's `Content-Version` header and problem details instead of the error body).
   */
  finalizeResponse?(response: Response, request: Request): Response | Promise<Response>;
  /**
   * Native download URL of one file of a version (e.g. in the `commit` response); `null` for a
   * file without a download endpoint (NuGet symbols).
   */
  fileUrl(m: Manifest, file: ManifestFile, publicUrl: string): string | null;
  /** Native download URL of the version's archive, the `url` of the `commit` response. */
  versionUrl(m: Manifest, publicUrl: string): string;
  /**
   * Removes from an index body every version the credential may not see. The body is the
   * parsed JSON of a JSON index file, otherwise its text. `route` is the {@link IndexRoute}
   * being served, for adapters that select an entry (`version`, `selector`) or render a
   * `view`. The result is served as JSON with an `ETag`, verbatim with its own content type
   * when it is a {@link RawIndexBody}, or with the stored content type when it is a string;
   * `null` answers `404`. It may be returned as a promise (e.g. when it hashes the body). May
   * also throw `ValidationError` (e.g. `not_found` when nothing qualifies).
   */
  filterIndex(
    body: unknown,
    allowed: (name: string, version: string) => boolean,
    route?: IndexRoute,
  ): unknown;
  /**
   * Points the URLs of the registry in a stored index file (the parsed JSON, otherwise its
   * text; `key` is its R2 key) at `base`, the anonymous entry point `<PUBLIC_URL>/public`,
   * before it is filtered or read for a listing of a request under `/public` (docs/api.md
   * 13). Stored indexes keep the private URLs, built from whatever `PUBLIC_URL` was at publish
   * time; {@link rebaseUrl} keeps the path and replaces the origin. Adapters whose indexes hold
   * no URLs (cargo, maven) need not implement it.
   */
  rebaseIndex?(body: unknown, base: string, key: string): unknown;
  /**
   * Configuration snippets for the panel. `baseUrl` is `PUBLIC_URL`; with a `token` they set up
   * the private routes with it, with `null` they set up the anonymous entry point
   * `<baseUrl><publicPrefix>` (default `/public`, docs/api.md 13) without any credential, for
   * the public package pages; on a public repository's host `baseUrl` is the host and
   * `publicPrefix` is `""` (docs/api.md 13.3).
   */
  clientConfig(
    baseUrl: string,
    token: string | null,
    packages: string[],
    publicPrefix?: string,
  ): Snippet[];
  /**
   * One plain-text warning (sentences ending with a period, no HTML) about the dependency
   * confusion risk the snippets cannot remove: what a machine without the configuration resolves
   * on the public registry, and which name to reserve there. It names the vendor, scope, prefix
   * or group derived from `packages` (sorted, deduplicated; placeholders when there are none).
   * Shown next to the snippets always, since the registry cannot know whether a name is reserved
   * publicly. Optional; generic has none.
   */
  confusionWarning?(packages: string[]): string | undefined;
  /**
   * Snippets that get exactly one version of a package (`name` as published), for the panel's
   * version page: an install command or a pinned dependency. They need no token; `anonymous`
   * asks for the variant of the public entry point; `pin` is there for a repository. Optional.
   */
  versionSnippets?(
    baseUrl: string,
    name: string,
    version: string,
    anonymous?: boolean,
    publicPrefix?: string,
    pin?: VersionPin,
  ): Snippet[];
  /** Whether a version satisfies a constraint in the ecosystem's syntax. */
  satisfies(version: string, constraint: string): boolean;
  /**
   * Whether a grant's version constraint parses in the ecosystem's syntax (`*` is always
   * valid; the kernel checks it before asking the adapter).
   */
  validateRange(constraint: string): boolean;
  /**
   * Whether a version string is valid in the ecosystem. The kernel never assumes semver: NuGet,
   * for example, allows four-part versions.
   */
  validateVersion(version: string): boolean;
  /** Precedence of two valid versions: negative when `a < b`, `0` when equal, else positive. */
  compareVersions(a: string, b: string): number;
  /** Whether a valid version is a prerelease in the ecosystem's own terms; never throws. */
  isPrerelease(version: string): boolean;
  /**
   * Target and identifiers of a prerelease; `null` for a stable or invalid version, or when the
   * target cannot be determined safely (some Maven qualifiers). Never throws.
   */
  prereleaseInfo(version: string): PrereleaseInfo | null;
  /**
   * Precedence for grant evaluation: negative, `0` or positive. Unlike {@link compareVersions}
   * it never breaks ties textually (Maven: `2.3.1` and `2.3.1.Final` compare equal). May throw
   * on an invalid version, so callers validate first.
   */
  compareGrantVersions(a: string, b: string): number;
  /**
   * Translates a 0.5.0 grant `versions` constraint (the ecosystem's native syntax; never `*`
   * or blank, the kernel handles those) into the shared grant syntax without ever widening
   * access. Pure; never throws.
   */
  translateLegacyVersions(constraint: string): LegacyVersionsTranslation;
  /**
   * Optional: why 0.5.0 evaluated this stored grant constraint (native syntax, never `*` or
   * blank) differently from the current code, so that translating it could widen or change
   * the old set, or `null`. A reason makes the stored grant `unsupported`. It concerns 0.5.0
   * grants only: a manifest constraint ("Add to public") has no 0.5.0 meaning. Pure; never throws.
   */
  legacyHazard?(constraint: string): string | null;
  /**
   * The dependencies a version declares in its manifest (`native`), every kind (optional,
   * dev, peer) included, for transitive access (docs/api.md 5.3). The kernel keeps only the
   * names that exist in this registry; `[]` when the ecosystem has no dependencies.
   */
  dependencies(m: Manifest): Dependency[];
}

/** Path prefix of the anonymous entry point of the read protocols (docs/api.md 13). */
export const PUBLIC_PREFIX = "/public";

/**
 * A URL of the registry moved under `base` (docs/api.md 13): `https://old.example/npm/x` with
 * the base `https://registry.example/public` becomes `https://registry.example/public/npm/x`.
 * The path, query and fragment are kept; a value that is not an absolute URL is returned as it
 * is. The registry is served from the root of its origin, so the stored path is the route
 * itself (a `PUBLIC_URL` with a path is not supported: its path would be kept twice).
 */
export function rebaseUrl(url: string, base: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  return `${base}${parsed.pathname}${parsed.search}${parsed.hash}`;
}

/**
 * A shallow copy of `value` with each named field that is a string moved under `base` by
 * {@link rebaseUrl}; `value` itself is never changed. Anything that is not a JSON object is
 * returned as it is. For the adapters' {@link Adapter.rebaseIndex}.
 */
export function rebaseFields(value: unknown, fields: readonly string[], base: string): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
  const record = value as Record<string, unknown>;
  const out: Record<string, unknown> = { ...record };
  for (const field of fields) {
    const url = record[field];
    if (typeof url === "string") out[field] = rebaseUrl(url, base);
  }
  return out;
}

/**
 * The path of a base URL without a trailing slash, for root-relative URLs: `""` for
 * `https://registry.example`, `/public` for `https://registry.example/public`.
 */
export function basePath(base: string): string {
  let parsed: URL;
  try {
    parsed = new URL(base);
  } catch {
    return "";
  }
  return parsed.pathname.replace(/\/+$/, "");
}

/**
 * The archive of a version: the file with role `archive`, or the only file when it has no
 * role; `null` when there is none (or more than one with role `archive`).
 */
export function archiveFileOf(files: readonly ManifestFile[]): ManifestFile | null {
  const archives = files.filter((f) => f.role === "archive");
  if (archives.length === 1) return archives[0] ?? null;
  if (archives.length === 0 && files.length === 1 && files[0]?.role === undefined) {
    return files[0] ?? null;
  }
  return null;
}
