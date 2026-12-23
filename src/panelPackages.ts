/**
 * Data of the panel's package routes (docs/spec.md "Home page and panel"): one package, one
 * version and a file download, each checked against the session identity the same way the
 * native routes check a token. `read` sees the packages of its explicit grants and those its
 * transitive grants open, `admin` sees everything; `publish` sees nothing (the callers answer
 * it before asking). Functions answer `null` for anything the identity may not see, so a
 * hidden package and a missing one look the same. Names of the ecosystems that compare them
 * case-insensitively (npm, Composer, NuGet, Swift) are found in any casing.
 */

import { getAdapter } from "./adapters/index";
import type { Adapter, Manifest, VersionPin } from "./adapters/types";
import { toPackageVersion } from "./core/admin";
import { hasRole } from "./core/auth";
import { accessFor, allowsVersion, type AccessIdentity } from "./core/closure";
import { presignConfig } from "./core/config";
import { ValidationError } from "./core/errors";
import { foldCase } from "./core/grants";
import { allDependencies, getPackage, type PackageView } from "./core/packages";
import { withPublicGrants } from "./core/public";
import { presignRead } from "./core/presign";
import { ownsManifest } from "./core/identity";
import { findReferrers, mayRead } from "./core/repository/read";
import { entryOf } from "./core/repository/state";
import { readManifest } from "./core/storage";
import { type LoadedVersion, loadVersion, loadVersions, objectKeyOf } from "./core/versions";
import type { Env } from "./env";
import type { PackageDetails } from "./pages/package";
import type { ImageData, VersionFile, VersionPageData } from "./pages/version";

/** A package the identity may see. */
export interface VisiblePackage {
  adapter: Adapter;
  view: PackageView;
  /** Visible only through the closure of a transitive grant, not an explicit one. */
  transitive: boolean;
  /** What the package page shows from the highest visible version's manifest. */
  details: PackageDetails;
}

function isNotFound(err: unknown): boolean {
  return err instanceof ValidationError && err.code === "not_found";
}

/**
 * The stored name of a package typed in any casing: the adapter's `storedName` (NuGet, Swift),
 * else the name folded as grants compare it (npm and Composer names are stored in lower case;
 * cargo, generic and Maven names are kept as typed).
 */
function storedName(adapter: Adapter, name: string): string {
  return adapter.storedName?.(name) ?? foldCase(adapter.eco, name);
}

/** The page details taken from the manifest of a package's highest visible version. */
function detailsOf(manifest: Manifest): PackageDetails {
  if (manifest.eco !== "generic") return {};
  const details: PackageDetails = {};
  const labelled = manifest.files.find((f) => Object.keys(f.labels ?? {}).length > 0);
  const [key, value] = Object.entries(labelled?.labels ?? {})[0] ?? [];
  if (key !== undefined && value !== undefined) details.label = { key, value };
  return details;
}

/**
 * The details of a package whose versions are listed highest first; only generic packages have
 * any, so other ecosystems skip reading the manifest.
 */
async function packageDetails(
  env: Env,
  adapter: Adapter,
  stored: string,
  view: PackageView,
): Promise<PackageDetails> {
  const top = view.versions[0];
  if (adapter.eco !== "generic" || top === undefined) return {};
  const manifest = await readManifest(env, adapter.eco, stored, top.version);
  // A manifest under a shared prefix that is another package's is as good as missing.
  return manifest === null || !ownsManifest(adapter, stored, manifest, top.version)
    ? {}
    : detailsOf(manifest);
}

/**
 * The package with the versions the identity may see, highest first: through an explicit grant
 * (with the dependencies the grant opens, as in the package listing; for `admin` what any
 * version depends on), or for `read` through the closure of a transitive grant (no
 * dependencies).
 */
export async function visiblePackage(
  env: Env,
  identity: AccessIdentity,
  eco: string,
  name: string,
): Promise<VisiblePackage | null> {
  const adapter = getAdapter(env, eco);
  if (adapter === null || !hasRole(identity, "read", "admin", "yank", "delete")) return null;
  const stored = storedName(adapter, name);
  try {
    const found = await getPackage(env, identity, eco, stored);
    // An admin has no grants: the page lists what any version depends on instead.
    const view = hasRole(identity, "admin")
      ? { ...found, dependencies: await allDependencies(env, adapter, stored) }
      : found;
    const details = await packageDetails(env, adapter, stored, view);
    return { adapter, view, transitive: false, details };
  } catch (err) {
    if (!isNotFound(err)) throw err;
  }
  if (!hasRole(identity, "read")) return null;
  const access = await accessFor(env, await withPublicGrants(env, identity), adapter.eco, adapter);
  if (!access.listable(stored)) return null;
  const visible = (await loadVersions(env, adapter, stored, access.allows)).filter(
    ({ manifest: m }) => access.allows(m.name, m.version),
  );
  const highest = visible.at(-1)?.manifest;
  if (highest === undefined) return null;
  const shown = adapter.displayName?.(highest) ?? stored;
  const versions = visible.map(({ manifest, oci }) => toPackageVersion(manifest, oci)).reverse();
  return {
    adapter,
    view: { eco: adapter.eco, name: shown, versions },
    transitive: true,
    details: detailsOf(highest),
  };
}

/**
 * The native download URL of a file: `null` when the adapter has no endpoint for this file,
 * `undefined` when it has none at all (it throws, like the placeholder adapters).
 */
function nativeUrl(
  adapter: Adapter,
  ...args: Parameters<Adapter["fileUrl"]>
): string | null | undefined {
  try {
    return adapter.fileUrl(...args);
  } catch {
    return undefined;
  }
}

/** A version that the reader may open, and which others of its repository it may. */
interface OpenedVersion {
  loaded: LoadedVersion;
  opens(version: string): Promise<boolean>;
}

/**
 * Loads a version if the reader, who has the public grants already, may read it. For a repository
 * the rule is that of the native protocol: a referrer is read through the owners of its subject,
 * whatever the grants say about its own name.
 */
async function openVersion(
  env: Env,
  reader: AccessIdentity,
  adapter: Adapter,
  stored: string,
  version: string,
): Promise<OpenedVersion | null> {
  if (adapter.repository === undefined) {
    if (!(await allowsVersion(env, reader, adapter.eco, adapter, stored, version))) return null;
    const loaded = await loadVersion(env, adapter, stored, version, () => false);
    return loaded && { loaded, opens: () => Promise.resolve(false) };
  }
  const access = await accessFor(env, reader, adapter.eco, adapter);
  // Asked first, so that nobody else learns in what condition the repository is.
  if (!access.listable(stored)) return null;
  const loaded = await loadVersion(env, adapter, stored, version, access.allows);
  const view = loaded?.view;
  if (loaded === null || view === undefined) return null;
  const isAdmin = hasRole(reader, "admin");
  const opens = async (other: string) => isAdmin || (await mayRead(view, other));
  return (await opens(version)) ? { loaded, opens } : null;
}

/**
 * What the page of a repository's version shows about it: its referrers as the native protocol
 * lists them for the same reader, and links only to versions that it may open.
 */
async function imageData(
  { repository: support }: Adapter,
  { loaded: { manifest, oci, view }, opens }: OpenedVersion,
): Promise<ImageData | undefined> {
  if (support === undefined || oci === undefined || view === undefined) return undefined;
  const { version } = manifest;
  const { tags, versions } = view.state;
  const subject = entryOf(versions, version)?.subject;
  let holder: string | undefined;
  for (const [other, live] of Object.entries(versions)) {
    if (live.digest !== subject || !(await opens(other))) continue;
    holder = other;
    break;
  }
  const referrers: ImageData["referrers"] = [];
  for (const { version: other, descriptor } of await findReferrers(view, oci.digest)) {
    const { digest, size, artifactType } = descriptor;
    referrers.push({
      digest: String(digest),
      size: Number(size),
      ...(typeof artifactType === "string" ? { artifactType } : {}),
      legacy: support.isReferrerName(other),
      ...((await opens(other)) ? { version: other } : {}),
    });
  }
  return {
    ...oci,
    manualTags: oci.tags.filter((tag) => entryOf(tags, tag) !== undefined),
    details: support.details(manifest),
    legacy: support.isReferrerName(version),
    ...(subject === undefined
      ? {}
      : { subject: { digest: subject, ...(holder === undefined ? {} : { version: holder }) } }),
    referrers,
  };
}

/** One version the identity may see, with its files; `null` otherwise. */
export async function visibleVersion(
  env: Env,
  identity: AccessIdentity,
  eco: string,
  name: string,
  version: string,
  publicUrl: string,
  anonymous = false,
  publicPrefix?: string,
): Promise<VersionPageData | null> {
  const adapter = getAdapter(env, eco);
  if (adapter === null || !hasRole(identity, "read", "admin") || version.includes("/")) return null;
  const stored = storedName(adapter, name);
  const reader = await withPublicGrants(env, identity);
  const opened = await openVersion(env, reader, adapter, stored, version);
  if (opened === null) return null;
  const { manifest } = opened.loaded;
  const image = await imageData(adapter, opened);
  const pin: VersionPin | undefined = image && {
    digest: image.digest,
    yanked: manifest.yanked,
    kind: image.kind,
    content: image.details.content,
  };
  const files: VersionFile[] = manifest.files.map((file) => {
    const url = nativeUrl(adapter, manifest, file, publicUrl);
    return url === undefined ? { ...file } : { ...file, nativeUrl: url };
  });
  const shown = adapter.displayName?.(manifest) ?? manifest.name;
  return {
    eco: adapter.eco,
    name: shown,
    version: manifest.version,
    published: manifest.published,
    yanked: manifest.yanked,
    files,
    ...(manifest.eco === "generic" ? { meta: manifest.native } : {}),
    ...(image === undefined ? {} : { oci: image }),
    snippets:
      adapter.versionSnippets?.(publicUrl, shown, manifest.version, anonymous, publicPrefix, pin) ??
      [],
  };
}

/** `attachment; filename="<name>"` with quotes and backslashes replaced. */
function attachment(file: string): string {
  return `attachment; filename="${file.replace(/["\\]/g, "_")}"`;
}

/**
 * A method-specific presigned URL (15 minutes) of one file of a version the identity may see; `null`
 * when the version or the file is not visible or does not exist. Works for every ecosystem:
 * the key comes from the kernel, not the adapter.
 */
export async function downloadUrl(
  env: Env,
  identity: AccessIdentity,
  eco: string,
  name: string,
  version: string,
  file: string,
  now: Date,
  method: "GET" | "HEAD",
): Promise<string | null> {
  const adapter = getAdapter(env, eco);
  if (adapter === null || !hasRole(identity, "read", "admin") || version.includes("/")) return null;
  const stored = storedName(adapter, name);
  const reader = await withPublicGrants(env, identity);
  const loaded = (await openVersion(env, reader, adapter, stored, version))?.loaded;
  const entry = loaded?.manifest.files.find((f) => f.name === file);
  if (loaded === undefined || entry === undefined) return null;
  const signed = await presignRead({
    method,
    ...presignConfig(env),
    key: objectKeyOf(loaded, entry),
    responseContentDisposition: attachment(entry.name),
    now,
  });
  return signed.url;
}
