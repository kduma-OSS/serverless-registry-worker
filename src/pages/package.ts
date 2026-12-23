/**
 * The package page (`GET /packages/<eco>/<name>`): the ecosystem badge and name, the versions
 * the credential may see (each a link to its version page, with the publication date, the
 * yanked marker and the number of files), the dependencies its grant opens transitively (for
 * an admin those of every version; collapsed, omitted when there are none) and the ready-to-paste configuration for this package
 * with copy buttons (collapsed; alternatives such as two ways to authenticate in a chooser). For an admin the same page also manages the
 * package: "Yank" (or "Unyank" on a yanked version) and "Delete" on every version, "Reindex" in
 * the header and "Delete package" (typing its name) in the danger zone, all `fetch` calls to `/api/v1` made by `public/app.js`.
 */

import type { Snippet, VersionKind } from "../adapters/types";
import { groupPath, isGroupHidden, type PackageGroups } from "../core/groups";
import type { PackageDependency, PackageView } from "../core/packages";
import {
  backLink,
  breadcrumbs,
  day,
  ecoBadge,
  NO_ANONYMOUS_PULL,
  packageHref,
  placeholderNote,
  plural,
  snippetList,
  TAGS_HINT,
  versionHref,
} from "./catalog";
import { apiButton, apiPath, dangerZone } from "./admin";
import { markup, type SafeHtml } from "./html";
import { groupListHref, packageGroupSwitcher } from "./groups";
import { homeHref, layout, type PageContext } from "./layout";

/** What the package page shows from the manifest of the highest visible version. */
export interface PackageDetails {
  /** Generic: the first label of the highest visible version's files, for the sreg example. */
  label?: { key: string; value: string };
}

/** What the package page shows. */
export interface PackagePageData extends PackageDetails {
  /** The package with the versions the credential may see, highest first. */
  view: PackageView;
  /** `adapter.clientConfig` for this package, with placeholders instead of the token. */
  snippets: Snippet[];
  /** No client can pull anonymously from this host: say why there are no snippets. */
  noAnonymousPull?: boolean;
  /** `adapter.confusionWarning` for this package, shown above the snippets. */
  warning?: string;
  /** The package is visible only through the dependencies of another package's grant. */
  transitive?: boolean;
  /** Shown as a public package (docs/spec.md, Public access): through the public grants. */
  anonymous?: boolean;
  /** Show the admin actions. */
  admin?: boolean;
  /**
   * Which versions the viewer may yank, unyank and delete, and whether the whole package: an admin
   * everything, a `yank` or `delete` credential what its grants cover. Absent: derived from
   * `admin`.
   */
  actions?: PackageActions;
  /**
   * The viewer may read: versions link to their pages and the configuration and dependencies
   * are shown. Default `true`; a `yank` or `delete` credential without `read` has none of it.
   */
  canRead?: boolean;
  /**
   * The package groups, the package's key in them and the group it is in: the breadcrumb shows
   * the groups above the package, and an admin can move the package.
   */
  groups?: { state: PackageGroups; key: string; current: string | null };
  /** The groups of the breadcrumb as the viewer's list shows them, instead of those of `groups`. */
  trail?: readonly GroupCrumb[];
}

/** A group in the breadcrumb of a package or version page. */
export interface GroupCrumb {
  label: string;
  href: string;
}

type Version = PackageView["versions"][number];

/** Whether a version has a name that clients know; every version outside `oci` packages does. */
function isNamed({ oci }: Version): boolean {
  return oci === undefined || oci.kind === "image";
}

/** What the viewer may yank, unyank and delete on a package page. */
export interface PackageActions {
  /** The versions that may be yanked. */
  yank: readonly string[];
  /** The versions that may be unyanked (the same rule as `yank`: the `yank` role). */
  unyank: readonly string[];
  /** The versions that may be deleted. */
  delete: readonly string[];
  /** Whether the whole package may be deleted. */
  deletePackage: boolean;
}

/** An admin may do everything with every version. */
export function allActions(view: PackageView): PackageActions {
  const versions = view.versions.map((v) => v.version);
  return { yank: versions, unyank: versions, delete: versions, deletePackage: true };
}

/** What yanking, unyanking and deleting a version does, for the confirmation dialogs. */
const EFFECTS = {
  index: {
    yank: "It disappears from the indexes; lockfiles keep working.",
    unyank: "It is offered for new installs again.",
    delete: "Lockfiles that use it stop working.",
  },
  image: {
    yank: "Its name and tags stop working; it can still be pulled by digest.",
    unyank: "It can be pulled by its name and tags again.",
    delete:
      "Whatever pulls it stops working, and its signatures and other referrers go with it unless another version contains what they refer to.",
  },
};

/**
 * The "Actions" cell of one version: "Yank" or "Unyank", and "Delete", right-aligned. A version
 * that is not yanked offers "Yank", a yanked one "Unyank", both in the same slot. Where the
 * viewer may do neither, an invisible placeholder fills the slot, so the dates and "Delete" of
 * every row line up (the slot has a minimum width in `app.css`, as "Unyank" is the wider label).
 * Deleting the last version opens the package list.
 */
function versionActions(
  view: PackageView,
  v: Version,
  actions: PackageActions,
  home: string,
): SafeHtml {
  const url = apiPath("packages", view.eco, view.name, v.version);
  const label = `${view.name} ${v.version}`;
  const effect = v.oci === undefined ? EFFECTS.index : EFFECTS.image;
  const placeholder = markup`<span class="button secondary small action-placeholder" aria-hidden="true">Yank</span>`;
  const yank = v.yanked
    ? actions.unyank.includes(v.version)
      ? apiButton(
          "Unyank",
          "POST",
          `${url}/unyank`,
          { message: `Unyank ${label}? ${effect.unyank}` },
          { ariaLabel: `Unyank ${label}` },
        )
      : placeholder
    : actions.yank.includes(v.version)
      ? apiButton(
          "Yank",
          "POST",
          `${url}/yank`,
          { message: `Yank ${label}? ${effect.yank}` },
          { ariaLabel: `Yank ${label}` },
        )
      : placeholder;
  const last = view.versions.length === 1 ? { next: home } : {};
  const remove = actions.delete.includes(v.version)
    ? apiButton(
        "Delete",
        "DELETE",
        url,
        { message: `Delete ${label} and its files? ${effect.delete}` },
        { style: "danger small", ariaLabel: `Delete ${label}`, ...last },
      )
    : markup`<span class="button danger small action-placeholder" aria-hidden="true">Delete</span>`;
  return markup`\n<span class="row-actions version-actions" role="group" aria-label="Actions">${yank}${remove}</span>`;
}

/** The versions apart from the others of an `oci` package: those without a name to pull by. */
const APART: readonly (readonly [kind: VersionKind, title: string, hint: string])[] = [
  [
    "untagged",
    "Untagged versions",
    "Published without a version name; they can be pulled by digest only.",
  ],
  [
    "referrer",
    "Signatures and other referrers",
    "Artifacts attached to an image, such as signatures and SBOMs. They are deleted with the last version that contains what they refer to.",
  ],
];

function versionList(
  view: PackageView,
  actions: PackageActions,
  canRead: boolean,
  home: string,
): SafeHtml {
  const manage = actions.yank.length > 0 || actions.unyank.length > 0 || actions.delete.length > 0;
  const row = (v: Version) => markup`<li class="version-row">
${canRead ? markup`<a class="version" href="${versionHref(view.eco, view.name, v.version)}">${v.version}</a>` : markup`<span class="version">${v.version}</span>`}
${v.yanked ? markup`<span class="badge warn">yanked</span>` : ""}${(v.oci?.tags ?? []).map((tag) => markup`<span class="badge">${tag}</span>`)}
<span class="version-meta"><time datetime="${v.published}">${day(v.published)}</time>${v.oci === undefined ? markup` · ${plural(v.files.length, "file")}` : v.oci.kind === "image" ? "" : ` · ${v.oci.kind}`}</span>${manage ? versionActions(view, v, actions, home) : ""}
</li>`;
  const list = (versions: readonly Version[]) => markup`<ul class="version-list">
${versions.map(row)}
</ul>`;
  const named = view.versions.filter(isNamed);
  const apart = APART.flatMap(([kind, title, hint]) => {
    const versions = view.versions.filter((v) => v.oci?.kind === kind);
    if (versions.length === 0) return [];
    return [
      markup`<details class="collapsible" data-kind="${kind}">
<summary>${title} (${versions.length})</summary>
<p class="hint">${hint}</p>
${list(versions)}
</details>`,
    ];
  });
  return markup`<section class="pkg-section" aria-labelledby="versions">
<h2 id="versions">Versions</h2>
${named.length > 0 || apart.length === 0 ? list(named) : markup`<p class="hint">No version has a name of its own.</p>`}
${view.versions.some((v) => (v.oci?.tags.length ?? 0) > 0) ? markup`<p class="hint">${TAGS_HINT}</p>` : ""}
${apart}
</section>`;
}

/** The collapsed dependencies of a package; nothing when it has none in this registry. */
function dependencies(view: PackageView): SafeHtml {
  const deps: readonly PackageDependency[] = view.dependencies ?? [];
  if (deps.length === 0) return markup``;
  const items = deps.map(
    (d) => markup`<li>
<a href="${packageHref(view.eco, d.name)}">${d.name}</a>
<span class="dep-meta">${d.constraints.join(", ")} → ${d.versions.join(", ")}</span>
</li>`,
  );
  return markup`<details class="dependencies">
<summary>Dependencies (${deps.length})</summary>
<ul class="dep-list">
${items}
</ul>
</details>`;
}

/** A shell word: as it is when it only has safe characters, single-quoted otherwise. */
export function shellWord(value: string): string {
  return /^[A-Za-z0-9._\-/:=+@,%]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * The `sreg generic get` example built from a label the package really has; nothing for other
 * ecosystems or a package whose highest version has no labelled file (the adapter's snippet
 * with placeholders is then the example).
 */
export function exampleSnippet(data: PackagePageData): Snippet[] {
  const { view, label } = data;
  if (view.eco !== "generic" || label === undefined) return [];
  const filter = shellWord(`${label.key}=${label.value}`);
  return [
    {
      title: "Example for this package",
      description: `Download the files of the latest version labelled ${label.key}=${label.value}.`,
      filename: "terminal",
      language: "shell",
      body: `sreg generic get ${shellWord(view.name)} latest --label ${filter} --out ./downloads\n`,
    },
  ];
}

/** The client configuration, collapsed; nothing without snippets. */
function configuration(snippets: readonly Snippet[], warning?: string): SafeHtml {
  if (snippets.length === 0) return markup``;
  return markup`<details class="collapsible" id="configuration">
<summary>Configuration and installation</summary>
${placeholderNote(snippets)}
${warning === undefined ? markup`` : markup`<p class="snippet-warning">${warning}</p>`}
${snippetList(snippets, "config")}
</details>`;
}

/** "Delete package" in the danger zone of a package page; `next` is where to go afterwards. */
function deletePackage(view: PackageView, next: string): SafeHtml {
  return dangerZone({
    title: "Delete this package",
    text:
      view.eco === "oci"
        ? "Deletes every version with its files, tags and referrers. Whatever pulls from it stops working."
        : "Deletes every version with its files and the package's indexes. Lockfiles that use it stop working.",
    method: "DELETE",
    url: apiPath("packages", view.eco, view.name),
    name: view.name,
    button: "Delete package",
    next,
  });
}

/**
 * The groups above the package, from the top down, as breadcrumbs linking to them in the
 * list. Whoever is not an admin does not see a hidden group (the lists leave it out), so
 * nothing of its path is shown to them.
 */
export function groupCrumbs(
  groups: { state: PackageGroups; current: string | null } | undefined,
  admin: boolean,
  home: string,
): GroupCrumb[] {
  if (groups === undefined || groups.current === null) return [];
  const { state, current } = groups;
  if (!admin && isGroupHidden(state, current)) return [];
  return groupPath(state, current).map((g) => ({
    label: g.name,
    href: admin ? groupListHref(state, g.id) : `${home}#group-${g.id}`,
  }));
}

/** The package page. */
export function packagePage(ctx: PageContext, data: PackagePageData): string {
  const { view } = data;
  const admin = data.admin === true;
  const canRead = data.canRead !== false;
  const actions =
    data.actions ??
    (admin ? allActions(view) : { yank: [], unyank: [], delete: [], deletePackage: false });
  const home = homeHref(ctx);
  const reindex = admin
    ? markup`<div class="pkg-header-actions">${apiButton(
        "Reindex",
        "POST",
        `${apiPath("packages", view.eco, view.name)}/reindex`,
        { message: `Rebuild the index of ${view.name} from its manifests?` },
      )}</div>`
    : "";
  const top = view.versions.find(isNamed);
  const latest =
    top === undefined
      ? ""
      : markup` · ${top.oci === undefined ? "latest" : "highest"} <span class="version">${top.version}</span>${top.yanked ? markup` <span class="badge warn">yanked</span>` : ""}`;
  const group =
    admin && data.groups !== undefined
      ? packageGroupSwitcher(data.groups.state, data.groups.key, data.groups.current)
      : "";
  const via = data.transitive
    ? data.anonymous === true
      ? markup`<p class="hint">Public as a dependency of a public package.</p>`
      : markup`<p class="hint">Available as a dependency of a package granted to this credential.</p>`
    : "";
  return layout(
    ctx,
    view.name,
    markup`<div class="catalog">
${breadcrumbs([
  { label: "Packages", href: home },
  ...(data.trail ?? groupCrumbs(data.groups, admin, home)),
  { label: view.name },
])}
<header class="pkg-header">
${ecoBadge(view.eco)}
<h1>${view.name}</h1>
<p class="pkg-meta">${plural(view.versions.length, "version")}${latest}</p>
${via}
${group}
${reindex}
</header>
${versionList(view, actions, canRead, home)}
${canRead ? dependencies(view) : ""}
${canRead ? configuration(data.snippets.length === 0 ? [] : [...data.snippets, ...exampleSnippet(data)], data.warning) : ""}
${canRead && data.snippets.length === 0 && data.noAnonymousPull === true ? markup`<p class="hint">${NO_ANONYMOUS_PULL}</p>` : ""}
${actions.deletePackage ? deletePackage(view, admin ? "/admin/packages" : home) : ""}
${backLink(home, "All packages")}
</div>`,
    { page: "package", section: "packages" },
  );
}
