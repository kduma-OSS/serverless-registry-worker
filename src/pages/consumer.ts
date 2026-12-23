/**
 * The consumer view (kind `read`): every package of the credential's explicit grants in one
 * list sorted by name, each row a link to its package page (`src/pages/package.ts`) with the
 * ecosystem badge, the number of versions and the latest version (marked when yanked; a dev
 * build only when the package shows nothing else). A
 * filter bar (name and ecosystem) is rendered hidden and enabled by `public/app.js`, which
 * only hides rows and, while a filter is active, says how many rows are shown in the lead line;
 * without JavaScript the full list stays usable. The admin package list (`src/pages/admin.ts`)
 * is the same list with actions at the end of each row. With package groups
 * (`src/core/groups.ts`) the list is split into collapsible sections, "Ungrouped" first, and the
 * filter bar gets a chip per group; the admin's "organize" mode adds a checkbox to every row.
 */

import type { Eco } from "../adapters/types";
import { headlineOf } from "../core/devbuild";
import { displayTree, type GroupNode, type GroupTree } from "../core/groupTree";
import {
  isPackageHidden,
  packageGroupKey,
  type GroupDisplay,
  type PackageGroups,
} from "../core/groups";
import type { PackageSummary } from "../core/packages";
import { sortPackages } from "../core/sort";
import { ECO_NAMES, ecoBadge, packageHref, plural } from "./catalog";
import { markup, type SafeHtml } from "./html";
import { layout, type PageContext } from "./layout";

// The admin view imports these from here.
export { day, ECO_NAMES } from "./catalog";

/** The message shown when the credential has no package. */
export const NO_PACKAGES = "No packages are granted to this credential yet.";

export { sortPackages };

/** The latest version of the row: never a dev build while another version is listed. */
function latest(view: PackageSummary): SafeHtml {
  const top = headlineOf(view.versions, (v) => v.version);
  if (top === undefined) return markup``;
  const yanked = top.yanked ? markup` <span class="badge warn">yanked</span>` : "";
  return markup`<span class="pkg-latest">latest <span class="version">${top.version}</span>${yanked}</span>`;
}

/** Actions shown at the end of a package's row (the admin list). */
export type RowActions = (view: PackageSummary) => SafeHtml;

/** One "public: <registry>" badge per public registry that serves the package. */
function publicBadges(view: PackageSummary): SafeHtml {
  if (view.public !== true) return markup``;
  const labels = view.publicIn ?? ["default"];
  return markup`${labels.map(
    (label) =>
      markup` <span class="badge public-badge" title="Anyone may install it without a token from the ${label} public registry">public: ${label}</span>`,
  )}`;
}

function row(
  view: PackageSummary,
  actions?: RowActions,
  groups: readonly string[] = [],
  select = false,
  badges = true,
): SafeHtml {
  const link = markup`<a class="pkg-link" href="${packageHref(view.eco, view.name)}">
${ecoBadge(view.eco)}
<span class="pkg-name">${view.name}</span>${badges ? publicBadges(view) : ""}
<span class="pkg-meta"><span>${plural(view.versions.length, "version")}</span>${latest(view)}</span>
</a>`;
  const end =
    actions === undefined ? "" : markup`\n<div class="pkg-actions">${actions(view)}</div>`;
  const start = select
    ? markup`<label class="pkg-select"><input type="checkbox" name="package" value="${packageGroupKey(view.eco, view.name)}" data-select-row aria-label="Select ${view.name}"></label>\n`
    : "";
  const boxed = actions !== undefined || select;
  const where = groups.length === 0 ? "" : markup` data-groups="${groups.join(" ")}"`;
  return markup`<li class="pkg-row${boxed ? " with-actions" : ""}${select ? " with-select" : ""}" data-pkg-row data-eco="${view.eco}" data-name="${view.name.toLowerCase()}"${where}>
${start}${link}${end}
</li>`;
}

/** An ecosystem present in the list and how many of the packages are in it. */
interface EcoCount {
  eco: Eco;
  count: number;
}

/**
 * The ecosystems present with their package counts, sorted by display name (ignoring case). A
 * plain comparison: `localeCompare` with a locale builds an `Intl.Collator` on every call,
 * which costs milliseconds of CPU in a Worker and the CPU time of a request is limited.
 */
export function ecosystemsOf(packages: readonly PackageSummary[]): EcoCount[] {
  const counts = new Map<Eco, number>();
  for (const p of packages) counts.set(p.eco, (counts.get(p.eco) ?? 0) + 1);
  const label = (eco: Eco) => ECO_NAMES[eco].toLowerCase();
  return [...counts.entries()]
    .map(([eco, count]) => ({ eco, count }))
    .sort((a, b) => {
      const x = label(a.eco);
      const y = label(b.eco);
      return x < y ? -1 : x > y ? 1 : 0;
    });
}

/** An entry of a filter selector: a value to narrow the list to, how it reads and how many match. */
interface FilterChoice {
  value: string;
  label: string;
  count: number;
  /** The level of a group: 1 at the top (indents the entry); 1 for everything else. */
  depth: number;
}

/**
 * A selector that takes several choices at once: a button that opens a panel of checkboxes
 * (`<details>`), with the choices made shown on the button. `public/app.js` filters by the
 * checked values and keeps the button's text; none checked means everything.
 */
function multiFilter(kind: string, label: string, choices: readonly FilterChoice[]): SafeHtml {
  return markup`<div class="pkg-multi">
<span class="multi-caption" id="multi-${kind}-caption">${label}</span>
<details class="multi" data-filter-multi="${kind}">
<summary aria-labelledby="multi-${kind}-caption multi-${kind}-value"><span class="multi-value" id="multi-${kind}-value" data-multi-value>All</span></summary>
<div class="multi-panel" role="group" aria-labelledby="multi-${kind}-caption">
${choices.map((c) => markup`<label class="multi-option depth-${c.depth}"><input type="checkbox" value="${c.value}" data-multi-option data-label="${c.label}"><span class="multi-name">${c.label}</span><span class="multi-count">${c.count}</span></label>`)}
<button type="button" class="link multi-clear" data-multi-clear>Clear</button>
</details>
</div>`;
}

/**
 * The filter bar (with two or more packages): a labelled name filter and, with two or more
 * choices, a multiple-choice selector of the groups and one of the ecosystems. Hidden until
 * `public/app.js` enables it.
 */
function filterBar(
  total: number,
  ecosystems: readonly EcoCount[],
  groupChoices: readonly FilterChoice[] = [],
): SafeHtml {
  if (total < 2) return markup``;
  const ecos: FilterChoice[] = ecosystems.map(({ eco, count }) => ({
    value: eco,
    label: ECO_NAMES[eco],
    count,
    depth: 1,
  }));
  const ecosystemFilter = ecos.length < 2 ? "" : multiFilter("eco", "Ecosystem", ecos);
  const groups = groupChoices.length < 2 ? "" : multiFilter("group", "Group", groupChoices);
  return markup`<div class="pkg-filter" data-pkg-filter hidden>
<div class="pkg-search">
<label for="pkg-filter-name">Filter by name</label>
<input type="search" id="pkg-filter-name" data-filter-name autocomplete="off" spellcheck="false">
</div>
${groups}
${ecosystemFilter}
</div>`;
}

/** The id of the pseudo group "Ungrouped" in `data-groups` and in the group selector. */
export const UNGROUPED = "_";

/** The group filter's id of the "Public packages" section (not a group id: groups are random). */
export const PUBLIC_SECTION = "~public";

/** The entries of the group selector: "Ungrouped", then every group with packages in tree order. */
function groupChoicesOf(split: GroupTree<PackageSummary>): FilterChoice[] {
  const choices: FilterChoice[] = [];
  if (split.ungrouped.length > 0) {
    choices.push({ value: UNGROUPED, label: "Ungrouped", count: split.ungrouped.length, depth: 1 });
  }
  const walk = (nodes: readonly GroupNode<PackageSummary>[]): void => {
    for (const node of nodes) {
      if (node.total > 0) {
        choices.push({
          value: node.id,
          label: node.hidden ? `${node.name} (hidden)` : node.name,
          count: node.total,
          depth: node.chain.length,
        });
      }
      walk(node.children);
    }
  };
  walk(split.roots);
  return choices;
}

/** `<details>` of one group: its name and number of packages, its rows, then its subgroups. */
function groupSection(
  node: GroupNode<PackageSummary>,
  rowOf: (view: PackageSummary, chain: string[]) => SafeHtml,
): SafeHtml {
  const rows =
    node.packages.length === 0
      ? ""
      : markup`<ul class="pkg-list">
${node.packages.map((view) => rowOf(view, node.chain))}
</ul>`;
  const nested: SafeHtml | "" =
    node.children.length === 0
      ? ""
      : markup`<div class="pkg-subgroups">
${node.children.map((child) => groupSection(child, rowOf))}
</div>`;
  const empty =
    node.total === 0
      ? markup`<p class="pkg-group-empty hint">No packages in this group yet.</p>`
      : "";
  const flag = node.hidden ? markup` <span class="badge pkg-group-flag">hidden</span>` : "";
  return markup`<details class="pkg-group" id="group-${node.id}"${node.collapsed ? "" : " open"} data-group-section>
<summary><span class="pkg-group-name">${node.name}</span> <span class="pkg-group-count">${node.total}</span>${flag}</summary>
${rows}${nested}${empty}
</details>`;
}

/** Organize mode of the admin list: the form around the list and its toolbar. */
export interface Organize {
  /** Where the form posts. */
  action: string;
  /** The controls that act on the checked rows (inside the form, after the list). */
  toolbar: SafeHtml;
}

/** What {@link packageList} can add to the plain list. */
export interface ListOptions {
  /** Split the list by these groups. */
  groups?: PackageGroups;
  /** How much of the groups to show; default `full`. Hidden packages are left out in any case. */
  display?: GroupDisplay;
  /** Keep groups without packages (the admin sees them to fill them). */
  keepEmptyGroups?: boolean;
  /** Show the hidden groups (and the packages in them) too; the admin asks for it. */
  showHidden?: boolean;
  /** A checkbox on every row and a form around the list; the row `actions` are left out. */
  organize?: Organize;
  /** Packages seen only through the public grants: a section of their own, after the rest. */
  publicOnly?: readonly PackageSummary[];
  /** Leave out the "public: …" badges (a public registry's own list, where all are public). */
  noPublicBadges?: boolean;
  /** No lead line until a filter is active (then it says how many rows are shown). */
  noLead?: boolean;
}

/**
 * The sorted, filterable package list after a lead line (`N packages in M ecosystems.` and
 * `hint`), with `actions` at the end of each row when given.
 */
export function packageList(
  packages: readonly PackageSummary[],
  hint: string,
  actions?: RowActions,
  options: ListOptions = {},
): SafeHtml {
  const { groups: state } = options;
  const showHidden = options.showHidden === true;
  const sorted = sortPackages(
    state === undefined || showHidden
      ? packages
      : packages.filter((p) => !isPackageHidden(state, p.eco, p.name)),
  );
  if (sorted.length === 0 && packages.length > 0) {
    return markup`<div class="pkg-empty"><p>There is nothing to show: the packages are in hidden groups.</p></div>`;
  }
  const everything = [...sorted, ...(options.publicOnly ?? [])];
  const ecosystems = ecosystemsOf(everything);
  const ecos = ecosystems.length;
  const lead =
    options.noLead === true
      ? ""
      : `${plural(everything.length, "package")}${ecos > 1 ? ` in ${ecos} ecosystems` : ""}. ${hint}`;
  const { organize } = options;
  const badges = options.noPublicBadges !== true;
  const rowActions = organize === undefined ? actions : undefined;
  const select = organize !== undefined;
  const split =
    state === undefined
      ? null
      : displayTree(state, sorted, options.display ?? "full", {
          keepEmpty: options.keepEmptyGroups === true,
          showHidden,
        });
  let list: SafeHtml;
  let choices: FilterChoice[] = [];
  // Packages a consumer sees only because they are public: apart, after its own.
  const publicOnly = sortPackages(options.publicOnly ?? []);
  const publicSection =
    publicOnly.length === 0
      ? ""
      : markup`<details class="pkg-group pkg-public" open data-group-section id="public-packages">
<summary><span class="pkg-group-name">Public packages</span> <span class="pkg-group-count">${publicOnly.length}</span></summary>
<p class="hint pkg-public-hint">Open to anyone; your credential includes the public packages, so its token installs them too.</p>
<ul class="pkg-list">
${publicOnly.map((view) => row(view, rowActions, [PUBLIC_SECTION], select, badges))}
</ul>
</details>`;
  if (split === null) {
    list =
      publicSection === ""
        ? markup`<ul class="pkg-list" data-pkg-list>
${sorted.map((view) => row(view, rowActions, [], select, badges))}
</ul>`
        : markup`<div class="pkg-grouped" data-pkg-list>
${
  sorted.length === 0
    ? ""
    : markup`<ul class="pkg-list">
${sorted.map((view) => row(view, rowActions, [], select, badges))}
</ul>`
}
${publicSection}
</div>`;
  } else {
    choices = groupChoicesOf(split);
    const rowOf = (view: PackageSummary, chain: string[]) =>
      row(view, rowActions, chain, select, badges);
    const ungrouped =
      split.ungrouped.length === 0
        ? ""
        : markup`<details class="pkg-group pkg-ungrouped" open data-group-section>
<summary><span class="pkg-group-name">Ungrouped</span> <span class="pkg-group-count">${split.ungrouped.length}</span></summary>
<ul class="pkg-list">
${split.ungrouped.map((view) => row(view, rowActions, [UNGROUPED], select, badges))}
</ul>
</details>`;
    // The packages of a group the simplified tree left out: rows without a heading, first.
    const loose =
      split.loose.length === 0
        ? ""
        : markup`<ul class="pkg-list">
${split.loose.map((view) => rowOf(view, []))}
</ul>`;
    list = markup`<div class="pkg-grouped" data-pkg-list>
${ungrouped}${loose}
${split.roots.map((node) => groupSection(node, rowOf))}
${publicSection}
</div>`;
  }
  const body = markup`${list}
<p class="pkg-none-match" data-pkg-empty role="status" hidden>No packages match the filter.</p>`;
  const content =
    organize === undefined
      ? body
      : markup`<form method="post" action="${organize.action}" class="organize" data-organize>
${body}
${organize.toolbar}
</form>`;
  return markup`<p class="consumer-lead" data-pkg-lead aria-live="polite">${lead}</p>
${filterBar(everything.length, ecosystems, choices)}
${content}`;
}

/**
 * The packages of a consumer's list that the groups split. A package granted only as a dependency
 * is not listed (it appears under the dependencies of the packages that need it), and one seen
 * only through the public grants is listed apart, under "Public packages".
 */
export function ownPackages(all: readonly PackageSummary[]): PackageSummary[] {
  return all.filter((p) => p.dependency !== true && p.publicOnly !== true);
}

/** The consumer view, with as much of the package groups as its credential shows. */
export function consumerPage(
  ctx: PageContext,
  all: readonly PackageSummary[],
  groups?: PackageGroups,
  display: GroupDisplay = "full",
): string {
  const packages = all.filter((p) => p.dependency !== true);
  const own = ownPackages(all);
  const publicOnly = packages.filter((p) => p.publicOnly === true);
  const content =
    packages.length === 0
      ? markup`<div class="pkg-empty">
<p>${NO_PACKAGES}</p>
<p class="hint">Ask an administrator for access.</p>
</div>`
      : packageList(
          own,
          "Open a package for its versions and the configuration to install it.",
          undefined,
          { ...(groups === undefined ? {} : { groups, display }), publicOnly },
        );
  return layout(
    ctx,
    "Packages",
    markup`<div class="catalog">
<h1>Your packages</h1>
${content}
</div>`,
    { page: "packages" },
  );
}

/**
 * The home of a `yank` or `delete` credential without `read`: the packages its grants cover,
 * each linking to the package page where its versions can be yanked, unyanked or deleted.
 */
export function managePage(ctx: PageContext, packages: readonly PackageSummary[]): string {
  const content =
    packages.length === 0
      ? markup`<div class="pkg-empty">
<p>${NO_PACKAGES}</p>
<p class="hint">Ask an administrator for access.</p>
</div>`
      : packageList(packages, "Open a package to yank, unyank or delete its versions.");
  return layout(
    ctx,
    "Packages",
    markup`<div class="catalog">
<h1>Packages you can manage</h1>
${content}
</div>`,
    { page: "packages" },
  );
}
