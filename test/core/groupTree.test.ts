import { describe, expect, it } from "vitest";
import { groupTree, treePath, type GroupNode, type GroupTree } from "../../src/core/groupTree";
import type { Group, PackageGroups } from "../../src/core/groups";

interface Pkg {
  eco: "npm";
  name: string;
}

/** `a/b` puts a package in the group `b` inside `a`; `""` leaves it ungrouped. */
function setup(
  packages: Record<string, string>,
  visibility: Record<string, "collapsed" | "hidden"> = {},
): { state: PackageGroups; list: Pkg[] } {
  const groups = new Map<string, Group>();
  const assigned: Record<string, string> = {};
  const add = (path: string): void => {
    const parts = path.split("/");
    parts.forEach((name, i) => {
      const id = parts.slice(0, i + 1).join("/");
      const parent = i === 0 ? null : parts.slice(0, i).join("/");
      const shown = visibility[id];
      groups.set(id, { id, name, parent, ...(shown === undefined ? {} : { visibility: shown }) });
    });
  };
  for (const [name, path] of Object.entries(packages)) {
    if (path === "") continue;
    add(path);
    assigned[`npm:${name}`] = path;
  }
  return {
    state: { groups: [...groups.values()], packages: assigned },
    list: Object.keys(packages).map((name) => ({ eco: "npm", name })),
  };
}

/** The tree as indented lines: groups as `[name]`, packages by name. */
function lines(tree: GroupTree<Pkg> | null): string[] {
  if (tree === null) return ["flat"];
  const walk = (node: GroupNode<Pkg>, indent: string): string[] => [
    `${indent}[${node.name}]${node.collapsed ? " collapsed" : ""}`,
    ...node.packages.map((p) => `${indent}  ${p.name}`),
    ...node.children.flatMap((c) => walk(c, `${indent}  `)),
  ];
  return [
    ...(tree.ungrouped.length === 0 ? [] : ["(ungrouped)"]),
    ...tree.ungrouped.map((p) => `  ${p.name}`),
    ...tree.roots.flatMap((n) => walk(n, "")),
  ];
}

describe("groupTree", () => {
  it("splits the packages by group and leaves out groups without any", () => {
    const { state, list } = setup({ x: "", a: "Acme", b: "Acme/SDK", c: "Infra" });
    const seen = list.filter((p) => p.name !== "c");
    const tree = groupTree(state, seen);
    expect(lines(tree)).toEqual(["(ungrouped)", "  x", "[Acme]", "  a", "  [SDK]", "    b"]);
    expect(tree?.roots[0]?.total).toBe(2);
    expect(tree?.roots[0]?.children[0]?.chain).toEqual(["Acme", "Acme/SDK"]);
  });

  it("is null without groups, or when no package is in one", () => {
    const { state, list } = setup({ x: "", a: "Acme" });
    expect(groupTree({ groups: [], packages: {} }, list)).toBeNull();
    expect(groupTree(state, [list[0] as Pkg])).toBeNull();
    expect(lines(groupTree(state, [], { keepEmpty: true }))).toEqual(["[Acme]"]);
  });

  it("keeps hidden groups only on request", () => {
    const { state, list } = setup({ a: "Acme", b: "Secret" }, { Secret: "hidden" });
    expect(lines(groupTree(state, [list[0] as Pkg]))).toEqual(["[Acme]", "  a"]);
    expect(groupTree(state, list, { showHidden: true })?.roots[1]?.hidden).toBe(true);
  });
});

describe("treePath", () => {
  it("names the groups above a package, from the top down", () => {
    const { state, list } = setup({ x: "", a: "Acme", b: "Acme/SDK" });
    const tree = groupTree(state, list) as GroupTree<Pkg>;
    const names = (name: string) => treePath(tree, "npm", name).map((n) => n.name);
    expect(names("b")).toEqual(["Acme", "SDK"]);
    expect(names("a")).toEqual(["Acme"]);
    expect(names("x")).toEqual([]);
    expect(names("missing")).toEqual([]);
  });
});
