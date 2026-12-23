/**
 * The version page (`GET /packages/<eco>/<name>/<version>`): the files of one version with
 * their size, role and labels, checksums (`sha256` and any extra `digests`), a download link
 * through the panel (`…/files/<file>`, a redirect to a presigned URL), for generic packages the
 * version's `meta` as a key/value table and, collapsed, how to get exactly this version: the
 * adapter's pinned install snippets.
 */

import type {
  Eco,
  ManifestFile,
  Snippet,
  VersionContent,
  VersionDetails,
  VersionPart,
} from "../adapters/types";
import {
  backLink,
  breadcrumbs,
  day,
  ecoBadge,
  fileHref,
  metadataSection,
  NO_ANONYMOUS_PULL,
  packageHref,
  plural,
  snippetList,
  TAGS_HINT,
  versionHref,
} from "./catalog";
import { formatBytes } from "./components";
import type { OciVersion } from "../core/admin";
import type { PackageGroups } from "../core/groups";
import { markup, type SafeHtml } from "./html";
import { homeHref, layout, type PageContext } from "./layout";
import { groupCrumbs, type GroupCrumb } from "./package";

/** One file of the version page. */
export interface VersionFile extends ManifestFile {
  /** Extra digests computed at commit (docs/api.md 6.5), lower-case hex by algorithm. */
  digests?: Record<string, string>;
  /**
   * The native download URL (`adapter.fileUrl`); `null` when the adapter serves this file
   * through no native endpoint (NuGet symbols), absent when the ecosystem has none at all.
   */
  nativeUrl?: string | null;
}

/** An artifact attached to an image, as the native protocol describes it. */
export interface ImageReferrer {
  digest: string;
  /** Of its manifest. */
  size: number;
  artifactType?: string;
  /** Stored under the name that older cosign versions look for. */
  legacy: boolean;
  /** Its version, if the viewer may open the page of that. */
  version?: string;
}

/** What the version page shows about a version of an `oci` package. */
export interface ImageData extends OciVersion {
  /** Those of `tags` that were set by hand; the others are automatic. */
  manualTags: string[];
  details: VersionDetails;
  /** Stored under the name that older cosign versions look for. */
  legacy: boolean;
  /** Of a referrer: the manifest it is attached to, and a version the viewer may open for it. */
  subject?: { digest: string; version?: string };
  /** The referrers of the root manifest that the viewer may see. */
  referrers: ImageReferrer[];
}

/** What the version page shows. */
export interface VersionPageData {
  eco: Eco;
  name: string;
  version: string;
  published: string;
  yanked: boolean;
  files: VersionFile[];
  /** Generic: the version's free-form `meta` (the manifest's `native`). */
  meta?: Record<string, unknown>;
  /** Only for a version of an `oci` package; `tags` are those of the viewer. */
  oci?: ImageData;
  /** `adapter.versionSnippets` for this version: how to get exactly it. */
  snippets?: Snippet[];
  /** No client can pull anonymously from this host: say why there are no snippets. */
  noAnonymousPull?: boolean;
  /** The package groups and the group the package is in: the breadcrumb shows its path. */
  groups?: { state: PackageGroups; current: string | null };
  /** The groups of the breadcrumb as the viewer's list shows them, instead of those of `groups`. */
  trail?: readonly GroupCrumb[];
}

/** `1234567` → `1,234,567`. */
function groupDigits(value: number): string {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function labels(file: VersionFile): SafeHtml {
  const role = file.role === undefined ? "" : markup`<span class="badge">${file.role}</span>`;
  const pairs = Object.entries(file.labels ?? {}).map(
    ([key, value]) => markup`<span class="badge">${key}: ${value}</span>`,
  );
  if (role === "" && pairs.length === 0) return markup``;
  return markup`<span class="file-labels">${role}${pairs}</span>`;
}

function checksums(file: VersionFile): SafeHtml {
  const all: [string, string][] = [["sha256", file.sha256], ...Object.entries(file.digests ?? {})];
  return markup`<dl class="checksums">${all.map(
    ([algorithm, hex]) => markup`<div><dt>${algorithm}</dt><dd><code>${hex}</code></dd></div>`,
  )}</dl>`;
}

function fileRow(data: VersionPageData, file: VersionFile): SafeHtml {
  return markup`<tr>
<td data-label="File"><span class="file-name">${file.name}</span>${labels(file)}</td>
<td data-label="Size"><span title="${groupDigits(file.size)} bytes">${formatBytes(file.size)}</span></td>
<td data-label="Checksums">${checksums(file)}</td>
<td data-label="Download"><a class="button small" href="${fileHref(data.eco, data.name, data.version, file.name)}">Download</a></td>
</tr>`;
}

/** The collapsed "Get exactly this version"; nothing without snippets. */
function getThisVersion(data: VersionPageData): SafeHtml {
  const snippets = data.snippets ?? [];
  if (snippets.length === 0) {
    return data.noAnonymousPull === true
      ? markup`<p class="hint">${NO_ANONYMOUS_PULL}</p>`
      : markup``;
  }
  return markup`<details class="collapsible" id="get-version">
<summary>Get exactly this version</summary>
${snippetList(snippets, "pin")}
</details>`;
}

/** Headings of the section that says what an `oci` version is. */
const CONTENT_NAMES: Readonly<Record<VersionContent, string>> = {
  image: "Image",
  chart: "Helm chart",
  artifact: "Artifact",
};

function badges(values: readonly string[]): SafeHtml {
  return markup`<span class="file-labels">${values.map((v) => markup`<span class="badge">${v}</span>`)}</span>`;
}

/** A digest, linked to the version that stands for it when the viewer may open that. */
function digestLink(
  { eco, name }: VersionPageData,
  digest: string,
  version: string | undefined,
): SafeHtml {
  const code = markup`<code>${digest}</code>`;
  return version === undefined
    ? code
    : markup`<a href="${versionHref(eco, name, version)}">${code}</a>`;
}

/** The manifests of an index: platforms, attestations (which are no platform) and any others. */
function partRows(parts: readonly VersionPart[]): [string, SafeHtml][] {
  const platformOf = new Map(parts.map(({ digest, platform }) => [digest, platform]));
  const line = ({ digest, platform, attestation }: VersionPart) => {
    const about = attestation?.of;
    const label =
      attestation === undefined
        ? platform
        : about === undefined
          ? "attestation"
          : `attestation of ${platformOf.get(about) ?? about}`;
    return markup`<div class="image-part">${label === undefined ? "" : markup`<span class="badge">${label}</span> `}<code>${digest}</code></div>`;
  };
  const groups: [string, VersionPart[]][] = [
    ["Platforms", parts.filter((p) => p.platform !== undefined && p.attestation === undefined)],
    ["Attestations", parts.filter((p) => p.attestation !== undefined)],
    ["Other manifests", parts.filter((p) => p.platform === undefined && !p.attestation)],
  ];
  return groups
    .filter(([, of]) => of.length > 0)
    .map(([name, of]) => [name, markup`${of.map(line)}`]);
}

const LEGACY = markup` <span class="badge">legacy cosign</span>`;

/** What an `oci` version is; nothing for other ecosystems. */
function imageSection(data: VersionPageData): SafeHtml {
  const { oci } = data;
  if (oci === undefined) return markup``;
  const { details, subject, manualTags } = oci;
  const automatic = oci.tags.filter((tag) => !manualTags.includes(tag));
  const rows: [string, SafeHtml][] = [
    ["Digest", markup`<code>${oci.digest}</code>`],
    ["Media type", markup`<code>${oci.mediaType}</code>`],
  ];
  if (details.artifactType !== undefined) {
    rows.push(["Artifact type", markup`<code>${details.artifactType}</code>`]);
  }
  if (oci.kind !== "image") rows.push(["Kind", markup`${oci.kind}${oci.legacy ? LEGACY : ""}`]);
  if (subject !== undefined) {
    rows.push(["Refers to", digestLink(data, subject.digest, subject.version)]);
  }
  rows.push(...partRows(details.manifests));
  if (automatic.length > 0) rows.push(["Automatic tags", badges(automatic)]);
  if (manualTags.length > 0) rows.push(["Manual tags", badges(manualTags)]);
  return markup`<section class="pkg-section" aria-labelledby="image">
<h2 id="image">${oci.kind === "referrer" ? "Referrer" : CONTENT_NAMES[details.content]}</h2>
<div class="files-wrap"><table class="meta-table">
<tbody>
${rows.map(([name, value]) => markup`<tr><th scope="row">${name}</th><td>${value}</td></tr>`)}
</tbody>
</table></div>
${oci.tags.length > 0 ? markup`<p class="hint">${TAGS_HINT}</p>` : ""}
</section>
${referrerSection(data, oci.referrers)}
${metadataSection(details.annotations, "Annotations")}`;
}

/** The signatures, SBOMs and other artifacts attached to an image; nothing without any. */
function referrerSection(data: VersionPageData, referrers: readonly ImageReferrer[]): SafeHtml {
  if (referrers.length === 0) return markup``;
  const rows = referrers.map(
    ({ digest, size, artifactType, legacy, version }) => markup`<tr>
<td data-label="Artifact type"><code>${artifactType ?? "unknown"}</code>${legacy ? LEGACY : ""}</td>
<td data-label="Size"><span title="${groupDigits(size)} bytes">${formatBytes(size)}</span></td>
<td data-label="Digest">${digestLink(data, digest, version)}</td>
</tr>`,
  );
  return markup`<section class="pkg-section" aria-labelledby="referrers">
<h2 id="referrers">Referrers</h2>
<div class="files-wrap"><table class="files referrers">
<thead><tr><th>Artifact type</th><th>Size</th><th>Digest</th></tr></thead>
<tbody>
${rows}
</tbody>
</table></div>
<p class="hint">Signatures, SBOMs and other artifacts attached to this version. They are deleted with the last version that contains what they refer to.</p>
</section>`;
}

/** The version page. */
export function versionPage(ctx: PageContext, data: VersionPageData): string {
  const pkg = packageHref(data.eco, data.name);
  const admin = ctx.user?.roles.includes("admin") === true;
  const yanked = data.yanked
    ? markup`<p class="hint"><span class="badge warn">yanked</span> ${
        data.oci === undefined
          ? "This version is no longer offered to dependency resolution; existing lockfiles can still download it."
          : "This version is no longer found by its name or a tag; it can still be pulled by digest."
      }</p>`
    : "";
  return layout(
    ctx,
    `${data.name} ${data.version}`,
    markup`<div class="catalog">
${breadcrumbs([
  { label: "Packages", href: homeHref(ctx) },
  ...(data.trail ?? groupCrumbs(data.groups, admin, homeHref(ctx))),
  { label: data.name, href: pkg },
  { label: data.version },
])}
<header class="pkg-header">
${ecoBadge(data.eco)}
<h1>${data.name} <span class="version">${data.version}</span></h1>
<p class="pkg-meta">Published <time datetime="${data.published}">${day(data.published)}</time> · ${plural(data.files.length, "file")}</p>
${yanked}
</header>
${imageSection(data)}
<section class="pkg-section" aria-labelledby="files">
<h2 id="files">Files</h2>
<div class="files-wrap"><table class="files">
<thead><tr><th>File</th><th>Size</th><th>Checksums</th><th><span class="visually-hidden">Download</span></th></tr></thead>
<tbody>
${data.files.map((file) => fileRow(data, file))}
</tbody>
</table></div>
</section>
${metadataSection(data.meta)}
${getThisVersion(data)}
${backLink(pkg, data.name)}
</div>`,
    { page: "version", section: "packages" },
  );
}
