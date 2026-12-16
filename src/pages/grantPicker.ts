/**
 * The package picker of the credential pages (the Grants tab and the create form), rendered
 * once per page and driven by `public/grants.js`: a datalist of package names per ecosystem
 * (suggestions while typing) and a dialog that lists every package with filters by name,
 * ecosystem and package group. A group only helps to choose: the script turns the checked
 * packages into ordinary grant rows, and nothing about groups is ever stored in a grant.
 */

import type { Eco } from "../adapters/types";
import {
  descendantIds,
  flattenGroups,
  groupOf,
  isGroupHidden,
  type PackageGroups,
} from "../core/groups";
import { ECO_NAMES, ecoBadge } from "./catalog";
import { markup, type SafeHtml } from "./html";

/** What the picker lists: the packages an admin sees and the groups they are organised in. */
export interface PickerData {
  packages: readonly { eco: Eco; name: string }[];
  groups: PackageGroups;
}

/** The id of the datalist that suggests the package names of an ecosystem. */
export function packageListId(eco: Eco): string {
  return `grant-packages-${eco}`;
}

/** The ecosystems that have packages, in the order the list has them. */
function ecosystemsOf(data: PickerData): Eco[] {
  return [...new Set(data.packages.map((p) => p.eco))];
}

/** Whether there is anything to pick: without packages the page renders no picker. */
export function hasPicker(data: PickerData | undefined): data is PickerData {
  return data !== undefined && data.packages.length > 0;
}

/** One datalist per ecosystem that has packages, with the names as listed. */
function datalists(data: PickerData): SafeHtml[] {
  return ecosystemsOf(data).map((eco) => {
    const options = data.packages
      .filter((p) => p.eco === eco)
      .map((p) => markup`<option value="${p.name}"></option>`);
    return markup`<datalist id="${packageListId(eco)}">${options}</datalist>`;
  });
}

/**
 * The group choices: "Any group", "Ungrouped" and every group in tree order, indented by its
 * depth. Each group carries the ids it covers (itself and its subgroups) in `data-groups`, so
 * the script filters without knowing the tree.
 */
function groupOptions(groups: PackageGroups): SafeHtml[] {
  const options = flattenGroups(groups).map(({ group, depth }) => {
    const covers = [group.id, ...descendantIds(groups, group.id)].join(" ");
    const indent = "  ".repeat(depth - 1);
    const hidden = isGroupHidden(groups, group.id) ? " (hidden)" : "";
    return markup`<option value="${group.id}" data-groups="${covers}">${indent}${group.name}${hidden}</option>`;
  });
  return [
    markup`<option value="" data-groups="">Any group</option>`,
    markup`<option value="_" data-groups="">Ungrouped</option>`,
    ...options,
  ];
}

/** The dialog. Its controls are plain buttons: it is outside every form and needs scripts. */
function dialog(data: PickerData): SafeHtml {
  const ecosystems = ecosystemsOf(data).map(
    (eco) => markup`<option value="${eco}">${ECO_NAMES[eco]}</option>`,
  );
  const items = data.packages.map((p) => {
    const group = groupOf(data.groups, p.eco, p.name) ?? "";
    return markup`<label class="picker-item" data-picker-item><input type="checkbox" value="${`${p.eco}:${p.name}`}" data-eco="${p.eco}" data-group="${group}"> ${ecoBadge(p.eco)} <span>${p.name}</span></label>`;
  });
  return markup`<dialog id="grant-picker" class="grant-picker" aria-labelledby="grant-picker-title">
<h2 id="grant-picker-title">Add packages</h2>
<p class="hint">Check packages (or a whole group) to add one grant for each. A group is expanded into its packages now; the grants do not follow later changes to the group, and groups give no access.</p>
<div class="picker-filters">
<input type="text" aria-label="Filter by name" placeholder="Filter by name" spellcheck="false" autocomplete="off" data-picker-filter>
<select aria-label="Ecosystem" data-picker-eco><option value="">All ecosystems</option>${ecosystems}</select>
<select aria-label="Group" data-picker-group>${groupOptions(data.groups)}</select>
</div>
<p class="organize-count"><span data-picker-count>0</span> selected <button type="button" class="secondary small" data-picker-all>Select all shown</button> <button type="button" class="secondary small" data-picker-clear>Clear</button></p>
<div class="picker-list" data-picker-list>${items}</div>
<p class="hint" data-picker-empty hidden>No package matches the filters.</p>
<label for="grant-picker-versions">Versions</label>
<input id="grant-picker-versions" type="text" value="*" spellcheck="false" autocomplete="off" data-picker-versions>
<p class="hint" data-picker-note role="status" hidden></p>
<div class="form-actions"><button type="button" data-picker-add>Add selected</button> <button type="button" class="secondary" data-picker-cancel>Cancel</button></div>
</dialog>`;
}

/** The datalists and the dialog, once per page; empty when there are no packages to offer. */
export function grantPicker(data: PickerData | undefined): SafeHtml {
  if (!hasPicker(data)) return markup``;
  return markup`${datalists(data)}
${dialog(data)}`;
}
