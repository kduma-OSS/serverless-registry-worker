/**
 * The tree of package groups (`src/core/groups.ts`) as one reader sees it: built from the
 * packages of that reader's list, so groups without any of them do not appear. The package
 * lists and the breadcrumbs of the package pages are both made from it.
 */

import type { Eco } from "../adapters/types";
import {
  childrenOf,
  groupOf,
  packageGroupKey,
  type GroupDisplay,
  type PackageGroups,
} from "./groups";

/** What the tree needs to know about a package. */
export interface GroupedPackage {
  eco: Eco;
  name: string;
}

/** A group with the packages in it and its subgroups. */
export interface GroupNode<T extends GroupedPackage> {
  id: string;
  name: string;
  /** Closed in the list until opened. */
  collapsed: boolean;
  /** Hidden by itself; only in a tree built with `showHidden`. */
  hidden: boolean;
  /** The ids from the top group down to this one. */
  chain: string[];
  /** The packages directly in the group, in the order given. */
  packages: T[];
  children: GroupNode<T>[];
  /** The packages in the group and below. */
  total: number;
}

/** A list of packages split by group. */
export interface GroupTree<T extends GroupedPackage> {
  /** The packages in no group. */
  ungrouped: T[];
  /**
   * The packages of a group that {@link simplifyTree} took away: listed first, without a
   * heading. Never set together with `ungrouped`.
   */
  loose: T[];
  roots: GroupNode<T>[];
}

export interface GroupTreeOptions {
  /** Keep the groups without packages (the admin sees them to fill them). */
  keepEmpty?: boolean;
  /** Keep the hidden groups. */
  showHidden?: boolean;
}

/**
 * The packages split by group, siblings by name; `null` when the list should not be grouped (no
 * group exists or, unless `keepEmpty`, none holds a package). The packages of hidden groups are
 * left out by the caller unless `showHidden`.
 */
export function groupTree<T extends GroupedPackage>(
  state: PackageGroups,
  packages: readonly T[],
  options: GroupTreeOptions = {},
): GroupTree<T> | null {
  if (state.groups.length === 0) return null;
  const direct = new Map<string, T[]>();
  const ungrouped: T[] = [];
  for (const view of packages) {
    const id = groupOf(state, view.eco, view.name);
    if (id === null) {
      ungrouped.push(view);
      continue;
    }
    const list = direct.get(id) ?? [];
    list.push(view);
    direct.set(id, list);
  }
  const build = (parent: string | null, above: string[]): GroupNode<T>[] =>
    childrenOf(state, parent).flatMap((group) => {
      const hidden = group.visibility === "hidden";
      // A hidden group is left out with everything in it (its packages were left out of the list).
      if (hidden && options.showHidden !== true) return [];
      const chain = [...above, group.id];
      const children = build(group.id, chain);
      const own = direct.get(group.id) ?? [];
      const total = own.length + children.reduce((sum, c) => sum + c.total, 0);
      if (total === 0 && options.keepEmpty !== true) return [];
      const { id, name } = group;
      const collapsed = group.visibility === "collapsed";
      return [{ id, name, collapsed, hidden, chain, packages: own, children, total }];
    });
  const roots = build(null, []);
  if (options.keepEmpty !== true && roots.length === 0) return null;
  return { ungrouped, loose: [], roots };
}

/** Joins the names of merged groups. */
const PATH_SEPARATOR = " › ";

/** Merges a group that holds nothing but one subgroup with it; `above` is the new chain. */
function mergeChains<T extends GroupedPackage>(node: GroupNode<T>, above: string[]): GroupNode<T> {
  let at = node;
  let only = at.children[0];
  while (at.packages.length === 0 && at.children.length === 1 && only !== undefined) {
    at = {
      ...only,
      name: `${at.name}${PATH_SEPARATOR}${only.name}`,
      collapsed: at.collapsed || only.collapsed,
    };
    only = at.children[0];
  }
  const chain = [...above, at.id];
  return { ...at, chain, children: at.children.map((child) => mergeChains(child, chain)) };
}

/**
 * The tree without the levels that tell its reader nothing; `null` when no group is left.
 *
 * 1. While everything is in one top group, that group goes and what is in it moves up; its own
 *    packages become `loose`.
 * 2. Of the groups that stay, one that holds nothing but a single subgroup is merged with it
 *    into "A › B", with the id of the innermost one (collapsed when any of them is).
 */
export function simplifyTree<T extends GroupedPackage>(tree: GroupTree<T>): GroupTree<T> | null {
  let { loose, roots } = tree;
  let [only] = roots;
  while (
    tree.ungrouped.length === 0 &&
    loose.length === 0 &&
    roots.length === 1 &&
    only !== undefined
  ) {
    loose = only.packages;
    roots = only.children;
    [only] = roots;
  }
  if (roots.length === 0) return null;
  return { ungrouped: tree.ungrouped, loose, roots: roots.map((node) => mergeChains(node, [])) };
}

/** The tree a reader's list shows with this display; `null` for a plain list. */
export function displayTree<T extends GroupedPackage>(
  state: PackageGroups,
  packages: readonly T[],
  display: GroupDisplay,
  options: GroupTreeOptions = {},
): GroupTree<T> | null {
  if (display === "off") return null;
  const tree = groupTree(state, packages, options);
  return tree === null || display === "full" ? tree : simplifyTree(tree);
}

/** The groups above a package in a tree, from the top down; empty when it is in none of them. */
export function treePath<T extends GroupedPackage>(
  tree: GroupTree<T>,
  eco: Eco,
  name: string,
): GroupNode<T>[] {
  const key = packageGroupKey(eco, name);
  const find = (nodes: readonly GroupNode<T>[]): GroupNode<T>[] => {
    for (const node of nodes) {
      if (node.packages.some((p) => packageGroupKey(p.eco, p.name) === key)) return [node];
      const below = find(node.children);
      if (below.length > 0) return [node, ...below];
    }
    return [];
  };
  return find(tree.roots);
}
