/**
 * The list of a public registry's packages for anyone (docs/spec.md, "Public access"): the
 * landing page of a public repository's host (`GET /` there) and the public packages of the
 * default registry on this registry's own host (`GET /packages` without a session). The same
 * filterable list as a consumer's, with a collapsed "How to use this registry" that names the
 * entry point of each ecosystem present; every package page has the exact configuration.
 */

import type { GroupDisplay, PackageGroups } from "../core/groups";
import type { PackageSummary } from "../core/packages";
import { ecosystemsOf, packageList } from "./consumer";
import { markup } from "./html";
import { layout, type PageContext } from "./layout";
import { entryPointsTable } from "./public";

export interface PublicSiteData {
  /** The registry's name: a repository's, or the default registry's heading. */
  name: string;
  /** Its packages (dependency-only ones are left out here), hidden groups already removed. */
  packages: readonly PackageSummary[];
  /** The base of its entry points: `https://<host>` or `<PUBLIC_URL>/public`. */
  base: string;
  /** The package groups and how much of them the registry shows; a plain list without. */
  groups?: { state: PackageGroups; display: GroupDisplay };
}

/** The packages its list names: those public only as dependencies of others are left out. */
export function sitePackages(packages: readonly PackageSummary[]): PackageSummary[] {
  return packages.filter((p) => p.dependency !== true);
}

/** `GET /` of a public repository's host, and `GET /packages` of the default registry. */
export function publicSitePage(ctx: PageContext, data: PublicSiteData): string {
  const packages = sitePackages(data.packages);
  const ecosystems = ecosystemsOf(packages).map((e) => e.eco);
  const content =
    packages.length === 0
      ? markup`<div class="pkg-empty"><p>No package is public here yet.</p></div>`
      : markup`<details class="box public-howto">
<summary>How to use this registry</summary>
<p class="hint">Point your package manager at the entry point of its ecosystem; no token is needed. Each package page has the exact configuration.</p>
${entryPointsTable(ecosystems, data.base)}
</details>
${packageList(packages, "", undefined, {
  noPublicBadges: true,
  noLead: true,
  ...(data.groups === undefined ? {} : { groups: data.groups.state, display: data.groups.display }),
})}`;
  return layout(
    ctx,
    data.name,
    markup`<div class="catalog">
<h1>${data.name}</h1>
${content}
</div>`,
    { page: "site" },
  );
}
