/**
 * The version page (`GET /packages/<eco>/<name>/<version>`): the files of one version with
 * their size, role and labels, checksums (`sha256` and any extra `digests`), a download link
 * through the panel (`…/files/<file>`, a redirect to a presigned URL), for generic packages the
 * version's `meta` as a key/value table and, collapsed, how to get exactly this version: the
 * adapter's pinned install snippets.
 */

import type { Eco, ManifestFile, Snippet } from "../adapters/types";
import {
  backLink,
  breadcrumbs,
  day,
  ecoBadge,
  fileHref,
  metadataSection,
  packageHref,
  plural,
  snippetList,
  TAGS_HINT,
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
  oci?: OciVersion & { platforms: string[] };
  /** `adapter.versionSnippets` for this version: how to get exactly it. */
  snippets?: Snippet[];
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
  if (snippets.length === 0) return markup``;
  return markup`<details class="collapsible" id="get-version">
<summary>Get exactly this version</summary>
${snippetList(snippets, "pin")}
</details>`;
}

/** What an `oci` version is; nothing for other ecosystems. */
function imageSection({ oci }: VersionPageData): SafeHtml {
  if (oci === undefined) return markup``;
  const badges = (values: readonly string[]) =>
    markup`<span class="file-labels">${values.map((v) => markup`<span class="badge">${v}</span>`)}</span>`;
  const rows: [string, SafeHtml][] = [
    ["Digest", markup`<code>${oci.digest}</code>`],
    ["Media type", markup`<code>${oci.mediaType}</code>`],
  ];
  if (oci.kind !== "image") rows.push(["Kind", markup`${oci.kind}`]);
  if (oci.platforms.length > 0) rows.push(["Platforms", badges(oci.platforms)]);
  if (oci.tags.length > 0) rows.push(["Tags", badges(oci.tags)]);
  return markup`<section class="pkg-section" aria-labelledby="image">
<h2 id="image">Image</h2>
<div class="files-wrap"><table class="meta-table">
<tbody>
${rows.map(([name, value]) => markup`<tr><th scope="row">${name}</th><td>${value}</td></tr>`)}
</tbody>
</table></div>
${oci.tags.length > 0 ? markup`<p class="hint">${TAGS_HINT}</p>` : ""}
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
