/**
 * The help every grant editor shares (credentials, the default public registry, public
 * repositories): the collapsible syntax cheat sheet (static markup, no script needed) and the
 * hints under the version field. The syntax is the one of docs/api.md 5.1.1; nothing here parses
 * it, the Worker does when the grants are saved.
 */

import type { Eco } from "../adapters/types";
import { markup, type SafeHtml } from "./html";

/** The placeholder of the versions field. */
export const VERSIONS_PLACEHOLDER = "* or 1.* || 2.0.0-beta.*";

/** The placeholder of the package field. */
export const PACKAGE_PLACEHOLDER = "acme/* or a package name";

/** The placeholder of the text view: one line of the shorthand. */
export const TEXT_PLACEHOLDER = "npm:@acme/sdk:1.* || 2.0.0-beta.*";

/** The clause forms: what is written, an example and what it matches. */
const SYNTAX: readonly (readonly [string, string, string])[] = [
  ["everything", "*", "Every version, prereleases included; only as the whole expression."],
  ["exact version", "=1.2.3  =1.2.3-beta.1", "Exactly that version."],
  ["major or minor line", "1.*  1.2.*", "Stable releases of 1.x, or of 1.2.x."],
  [
    "line with prereleases",
    "1.* @pre  1.2.* @pre",
    "The line, plus the prereleases that lead to a version of it.",
  ],
  [
    "bound or interval",
    ">=1.2.0  <2.0.0  >=1.2.0 <2.0.0  >1.0.0 <=2.0.0",
    "Stable releases above, below or between the bounds.",
  ],
  [
    "interval with prereleases",
    ">=1.2.0 <2.0.0 @pre",
    "The interval, plus the prereleases that lead to a version of it.",
  ],
  ["all prereleases of a release", "1.2.0-*", "Every prerelease of 1.2.0, not 1.2.0 itself."],
  [
    "one prerelease channel",
    "1.2.0-beta.*  2.0.0-rc.*",
    "Prereleases of that release on that channel (beta.1, rc.2), not the bare channel.",
  ],
  [
    "prerelease bound",
    ">=2.0.0-rc.2 <3.0.0",
    "Versions between the bounds; prereleases only of the release the bound names (2.0.0).",
  ],
  ["alternatives", "1.2.* || 1.5.* @pre", "Either clause; each keeps its own prerelease rule."],
];

/** The example lines of the text view, in the shorthand of `sreg`. */
export const SHORTHAND_EXAMPLES: readonly string[] = [
  "npm:@acme/sdk:1.* || 2.0.0-beta.*:false",
  "composer:acme/sdk:1.2.* || 1.5.* @pre",
  "maven:com.acme:sdk:>=2.0.0-rc.2 <3.0.0",
  "nuget:Acme.SDK:1.2.0-* || =1.2.0",
  "cargo:acme-core:1.*:false:dependency",
];

/** What only `oci` grants have; shown while the ecosystem is enabled. */
const OCI_PACKAGES = markup` For OCI, <code>acme/*</code> covers <code>acme/api</code> and <code>acme/**</code> the repositories at any depth below <code>acme/</code>.`;
const OCI_VERSIONS = markup`<p>OCI images: ranges, lines and prerelease clauses apply to version names like <code>1.4.2</code>, <code>v1.4.2</code> or <code>1.4.2-alpine</code> (a prerelease of 1.4.2). Any other name, such as <code>main</code> or that of an untagged version, is covered only by <code>*</code> or by its exact name (<code>=main</code>), as in <code>oci:acme/**:1.* || =main</code>. A grant covers versions, not tags: a tag can be pulled when the version it names is covered, and the automatic tags (<code>latest</code>, <code>1</code>, <code>1.4</code>) name the highest version among those the credential may read. The same tag can therefore name different images for different credentials. Signatures and other referrers are read through the image they belong to.</p>`;

/**
 * The hint under a grant list. The `transitive` and `dependency` sentences are marked
 * `data-transitive` so that the stylesheet hides them outside the read lists; `opens` is the
 * default of `transitive` of the list.
 */
export function grantsHint(ecosystems: readonly Eco[], opens: boolean): SafeHtml {
  return markup`<p class="hint">Package: an exact name or a pattern ending in <code>*</code>. For Maven, <code>com.acme:*</code> covers only that group and <code>com.acme.*:*</code> covers only its subgroups at any depth.${ecosystems.includes("oci") ? OCI_PACKAGES : ""} Versions: <code>*</code> for every version, or clauses such as <code>1.*</code>, <code>1.2.* || 1.5.* @pre</code>, <code>&gt;=2.0.0-rc.2 &lt;3.0.0</code> or <code>=1.2.3</code> (see the cheat sheet).<span data-transitive> Transitive: also open the package's dependencies in this registry${opens ? "" : " (off by default)"}. Dependency: the package is granted for the packages that need it, so the lists leave it out and show it under their dependencies.</span></p>`;
}

/**
 * The hint of the text view. The `transitive` flag of a line that does not say is `opens`: lines
 * of the public lists default to `false`, so a line copied between a credential and a public list
 * changes meaning unless it says so.
 */
export function textHint(opens: boolean): SafeHtml {
  const flag = opens
    ? markup`<span data-transitive> Add <code>:false</code> to leave the dependencies closed.</span>`
    : markup`<span data-transitive> Add <code>:true</code> to open the dependencies too.</span>`;
  return markup`<p class="hint">One grant per line: <code>eco:package[:versions][:true|:false][:dependency]</code>, as in <code>sreg</code>. Versions default to <code>*</code> and may contain spaces, <code>||</code> and <code>@pre</code>.${flag} Empty lines and lines starting with <code>#</code> are ignored.</p>
<p class="hint">Use <code>maven:group:artifact:versions</code> for a Maven package or <code>maven:*:*</code> for all packages and versions. Always include the version field for subgroups, as in <code>maven:com.acme.*:*:*</code> or <code>maven:com.acme.*:*:1.*</code>.</p>`;
}

/**
 * The collapsible cheat sheet: the syntax table, the examples of the text view and the caveat
 * about the default of `transitive`. Static markup, shared by every grant editor.
 */
export function grantSyntaxHelp(ecosystems: readonly Eco[]): SafeHtml {
  return markup`<details class="grant-help" data-grant-help>
<summary>Version syntax cheat sheet</summary>
<div class="grant-help-body">
<p>The versions of a grant are written the same way in every ecosystem: <code>*</code>, or one or more clauses separated by <code>||</code>. A version is covered when any clause covers it; clauses never influence each other. Operators are written next to their version (<code>&gt;=1.2.0</code>), tokens of a clause are separated by spaces.</p>
<table class="grant-syntax">
<thead><tr><th>Clause</th><th>Written as</th><th>Covers</th></tr></thead>
<tbody>
${SYNTAX.map(([name, example, covers]) => markup`<tr><th scope="row">${name}</th><td><code>${example}</code></td><td>${covers}</td></tr>`)}
</tbody>
</table>
<p>Not supported: a bare version (<code>1.2</code>, <code>1.2.3</code>; write <code>=1.2.3</code>), <code>x</code> wildcards (<code>1.x</code>), caret and tilde ranges, commas between comparators, bracketed intervals, and <code>@pre</code> after an exact version, a prerelease pattern or a prerelease bound.</p>
<p>In the text view a line is <code>eco:package:versions</code>, followed by <code>:true</code> or <code>:false</code> (transitive) and <code>:dependency</code> when needed:</p>
<pre class="grant-examples"><code>${SHORTHAND_EXAMPLES.join("\n")}</code></pre>
${ecosystems.includes("oci") ? OCI_VERSIONS : ""}
<p class="hint">A grant without <code>:true</code> or <code>:false</code> is transitive in a credential and not transitive in the public lists, so a line copied from one to the other may change meaning: write the flag when it matters.</p>
</div>
</details>`;
}
