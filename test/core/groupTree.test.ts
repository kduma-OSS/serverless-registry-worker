import { describe, expect, it } from "vitest";
import {
  displayTree,
  groupTree,
  simplifyTree,
  treePath,
  type GroupNode,
  type GroupTree,
} from "../../src/core/groupTree";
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
    ...tree.loose.map((p) => p.name),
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

describe("simplifyTree", () => {
  const simplified = (
    packages: Record<string, string>,
    visibility: Record<string, "collapsed" | "hidden"> = {},
  ) => {
    const { state, list } = setup(packages, visibility);
    return displayTree(state, list, "simplified");
  };

  it("is flat when one group, or a chain of single groups, holds everything", () => {
    expect(simplified({ a: "Acme", b: "Acme" })).toBeNull();
    expect(simplified({ a: "Acme/SDK", b: "Acme/SDK" })).toBeNull();
    expect(simplified({ a: "A/B/C/D/E" })).toBeNull();
  });

  it("takes away a single group around several others", () => {
    expect(lines(simplified({ a: "Acme/SDK", b: "Acme/Tools" }))).toEqual([
      "[SDK]",
      "  a",
      "[Tools]",
      "  b",
    ]);
  });

  it("lists the packages of a group it took away first, without a heading, and stops there", () => {
    const tree = simplified({ a: "Acme", b: "Acme/SDK", c: "Acme/SDK/Beta" });
    expect(lines(tree)).toEqual(["a", "[SDK]", "  b", "  [Beta]", "    c"]);
    expect(tree?.ungrouped).toEqual([]);
  });

  it("merges a group that holds only one other group with it, at any level", () => {
    const tree = simplified({ a: "Acme/SDK", b: "Infra", c: "Infra/X/Y", d: "Infra/Z" });
    expect(lines(tree)).toEqual([
      "[Acme › SDK]",
      "  a",
      "[Infra]",
      "  b",
      "  [X › Y]",
      "    c",
      "  [Z]",
      "    d",
    ]);
    expect(tree?.roots[0]).toMatchObject({ id: "Acme/SDK", chain: ["Acme/SDK"], total: 1 });
    expect(tree?.roots[1]?.children[0]?.chain).toEqual(["Infra", "Infra/X/Y"]);
  });

  it("collapses a merged group when any of its parts is collapsed", () => {
    const tree = simplified({ a: "Acme/SDK", b: "Infra" }, { Acme: "collapsed" });
    expect(lines(tree)).toEqual(["[Acme › SDK] collapsed", "  a", "[Infra]", "  b"]);
  });

  it("keeps a single group next to ungrouped packages", () => {
    expect(lines(simplified({ x: "", a: "Acme" }))).toEqual([
      "(ungrouped)",
      "  x",
      "[Acme]",
      "  a",
    ]);
  });

  it("goes by what the reader sees, and leaves its input alone", () => {
    const { state, list } = setup({ a: "Acme/SDK", b: "Infra" });
    const full = groupTree(state, list) as GroupTree<Pkg>;
    const before = JSON.stringify(full);
    simplifyTree(full);
    expect(JSON.stringify(full)).toBe(before);
    // Without the package of Infra, only one group is left.
    expect(displayTree(state, [list[0] as Pkg], "simplified")).toBeNull();
    // A hidden group next to the only one does not count either.
    const hidden = setup({ a: "Acme/SDK", b: "Secret" }, { Secret: "hidden" });
    expect(displayTree(hidden.state, [hidden.list[0] as Pkg], "simplified")).toBeNull();
  });
});

describe("displayTree", () => {
  it("is flat when off and the whole tree when full", () => {
    const { state, list } = setup({ a: "Acme/SDK" });
    expect(displayTree(state, list, "off")).toBeNull();
    expect(lines(displayTree(state, list, "full"))).toEqual(["[Acme]", "  [SDK]", "    a"]);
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
