import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { Credential } from "../../src/core/auth";
import type { Grant } from "../../src/core/grants";
import { createGroup, assignPackages, NO_GROUPS } from "../../src/core/groups";
import { credentialPage, grantHint, newCredentialPage } from "../../src/pages/credentials";
import type { PickerData } from "../../src/pages/grantPicker";
import { publicRegistryPage } from "../../src/pages/public";

interface Candidate {
  eco: string;
  name: string;
}

interface GrantPicker {
  parseKey(key: string): Candidate;
  missing(existing: Grant[], candidates: Candidate[], versions: string): Candidate[];
  shows(
    candidate: Candidate & { group: string },
    filters: { text: string; eco: string; group: string; covered: string[] },
  ): boolean;
  hintText(match: { packages: number; versions: number }, disabled: boolean): string;
  hintWarns(match: { packages: number; versions: number }, disabled: boolean): boolean;
  listWarnings(
    check: { warnings: Record<string, unknown>[] },
    grants: { eco: string; package: string; versions: string }[],
  ): { code: string; grant: number | null; label: string | null; message: string }[];
}

/** The pure part of `public/grants.js`, evaluated the way a browser reads the classic script. */
async function load(): Promise<GrantPicker> {
  const res = await exports.default.fetch(new Request("https://registry.example/grants.js"));
  expect(res.status).toBe(200);
  const source = await res.text();
  return new Function(`${source}\nreturn GrantPicker;`)() as GrantPicker;
}

const grant = (eco: string, pkg: string, versions = "*"): Grant =>
  ({ eco, package: pkg, versions, transitive: true }) as Grant;

describe("the pure part of the picker", async () => {
  const picker = await load();

  it("splits a key at the first colon only", () => {
    expect(picker.parseKey("npm:@acme/sdk")).toEqual({ eco: "npm", name: "@acme/sdk" });
    expect(picker.parseKey("maven:com.acme:sdk")).toEqual({ eco: "maven", name: "com.acme:sdk" });
  });

  it("keeps the candidates that have no grant for the same package and versions", () => {
    const candidates = [
      { eco: "npm", name: "@Acme/SDK" },
      { eco: "npm", name: "other" },
      { eco: "cargo", name: "Core" },
      { eco: "maven", name: "com.acme:Sdk" },
    ];
    const existing = [
      grant("npm", "@acme/sdk"),
      grant("cargo", "core"),
      grant("maven", "com.acme:sdk"),
    ];
    // npm folds case; cargo and maven compare as written.
    expect(picker.missing(existing, candidates, "*")).toEqual(candidates.slice(1));
    // Another versions value is another grant.
    expect(picker.missing(existing, [candidates[0] as Candidate], "1.*")).toEqual([candidates[0]]);
    expect(
      picker.missing([grant("npm", "@acme/sdk", "1.*")], [candidates[0] as Candidate], " 1.* "),
    ).toEqual([]);
    expect(picker.missing([grant("cargo", "Core")], [{ eco: "cargo", name: "Core" }], "")).toEqual(
      [],
    );
    // A grant of another ecosystem never counts.
    expect(
      picker.missing([grant("composer", "other")], [{ eco: "npm", name: "other" }], "*"),
    ).toEqual([{ eco: "npm", name: "other" }]);
  });

  it("filters by the package name, the ecosystem and the group with its subgroups", () => {
    const candidates = [
      { eco: "composer", name: "acme/app", group: "g2" },
      { eco: "npm", name: "Composer-Tools", group: "" },
      { eco: "maven", name: "com.acme:sdk", group: "g3" },
    ];
    const names = (filters: Partial<Parameters<GrantPicker["shows"]>[1]>) =>
      candidates
        .filter((c) => picker.shows(c, { text: "", eco: "", group: "", covered: [""], ...filters }))
        .map((c) => c.name);
    expect(names({})).toEqual(["acme/app", "Composer-Tools", "com.acme:sdk"]);
    // The name only: the ecosystem of `acme/app` is not part of it.
    expect(names({ text: "composer" })).toEqual(["Composer-Tools"]);
    expect(names({ text: "maven:" })).toEqual([]);
    expect(names({ text: " ACME " })).toEqual(["acme/app", "com.acme:sdk"]);
    expect(names({ text: "acme:sdk" })).toEqual(["com.acme:sdk"]);
    expect(names({ eco: "composer" })).toEqual(["acme/app"]);
    expect(names({ group: "g1", covered: ["g1", "g2"] })).toEqual(["acme/app"]);
    expect(names({ group: "g2", covered: ["g2"], eco: "npm" })).toEqual([]);
    expect(names({ group: "_" })).toEqual(["Composer-Tools"]);
    // A group never covers the ungrouped packages, whatever the page lists for it.
    expect(names({ group: "g4", covered: [""] })).toEqual([]);
  });

  it("writes the same hints as the server, with the same plurals", () => {
    const cases: [{ packages: number; versions: number }, boolean][] = [
      [{ packages: 3, versions: 12 }, false],
      [{ packages: 1, versions: 1 }, false],
      [{ packages: 1, versions: 0 }, false],
      [{ packages: 0, versions: 0 }, false],
      [{ packages: 0, versions: 0 }, true],
      [{ packages: 2, versions: 1 }, false],
    ];
    for (const [match, disabled] of cases) {
      const server = String(grantHint({ match, disabled }));
      const text = picker.hintText(match, disabled);
      expect(server).toContain(`>${text}</p>`);
      expect(server.includes(' warn"')).toBe(picker.hintWarns(match, disabled));
    }
    expect(picker.hintText({ packages: 3, versions: 12 }, false)).toBe(
      "Matches 3 packages, 12 versions.",
    );
  });

  it("lists only the warnings that are not about one row, one-based", () => {
    const check = {
      warnings: [
        { code: "no_match", grant: 0, message: "a" },
        { code: "not_transitive", grant: 1, message: "b" },
        { code: "unsatisfiable", message: "c" },
        { code: "all_yanked", grant: 7, message: "d" },
      ],
    };
    const grants = [grant("npm", "a"), grant("composer", "acme/*", "1.*")];
    expect(picker.listWarnings(check, grants)).toEqual([
      { code: "not_transitive", grant: 2, label: "composer:acme/*:1.*", message: "b" },
      { code: "unsatisfiable", grant: null, label: null, message: "c" },
      { code: "all_yanked", grant: null, label: null, message: "d" },
    ]);
  });
});

// ---------------------------------------------------------------------------------------------

const ctx = {
  host: "packages.example.com",
  version: "1.0.0",
  user: { project: "root", roles: ["admin"] as const },
};

function credential(): Credential {
  const read: Grant[] = [grant("composer", "acme/*")];
  return {
    project: "shop",
    kind: "read",
    roles: ["read"],
    auth: [],
    grants: read,
    read_grants: read,
    publish_grants: [],
    yank_grants: [],
    delete_grants: [],
    include_public: false,
    group_display: "full",
    migrationIssues: [],
  };
}

let groups = createGroup(NO_GROUPS, "Shop", null, "g1");
groups = createGroup(groups, "Web & <co>", "g1", "g2");
groups = createGroup(groups, "Secret", null, "g3", "hidden");
groups = assignPackages(groups, ["composer:acme/app"], "g2");
groups = assignPackages(groups, ["maven:com.acme:sdk"], "g3");

const PICKER: PickerData = {
  groups,
  packages: [
    { eco: "composer", name: "acme/app" },
    { eco: "composer", name: "acme/<b>&co" },
    { eco: "maven", name: "com.acme:sdk" },
  ],
};

function grantsTab(extra: Record<string, unknown> = {}): string {
  return credentialPage(ctx, {
    credential: credential(),
    ecosystems: ["composer", "maven"],
    now: new Date("2026-10-28T10:00:00Z"),
    login: "shop",
    tab: "grants",
    ...extra,
  });
}

function creationForm(extra: Record<string, unknown> = {}): string {
  return newCredentialPage(ctx, { ecosystems: ["composer", "maven"], ...extra });
}

describe("the picker on the credential pages", () => {
  for (const [name, render] of [
    ["the grants tab", () => grantsTab({ live: true, picker: PICKER })],
    ["the creation form", () => creationForm({ live: true, picker: PICKER })],
  ] as const) {
    describe(name, () => {
      const html = render();

      it("renders the dialog and the datalists once", () => {
        expect(html.match(/<dialog id="grant-picker"/g)).toHaveLength(1);
        expect(html).toContain('aria-labelledby="grant-picker-title"');
        expect(html.match(/<datalist id="grant-packages-composer">/g)).toHaveLength(1);
        expect(html.match(/<datalist id="grant-packages-maven">/g)).toHaveLength(1);
        expect(html).not.toContain("grant-packages-npm");
        expect(html).toContain('<option value="com.acme:sdk"></option>');
        expect(html).toContain("data-picker-all");
        expect(html).toContain("data-picker-clear");
        expect(html).toContain("data-picker-versions");
        expect(html).toContain('<option value="">All ecosystems</option><option value="composer">');
      });

      it("escapes the names and keeps the key in the value", () => {
        expect(html).toContain('value="composer:acme/&lt;b&gt;&amp;co"');
        expect(html).toContain("<span>acme/&lt;b&gt;&amp;co</span>");
        expect(html).toContain('<option value="acme/&lt;b&gt;&amp;co"></option>');
        expect(html).toContain('value="maven:com.acme:sdk" data-eco="maven" data-group="g3"');
        expect(html).not.toContain("<b>&co");
      });

      it("offers the groups in tree order with the ids they cover", () => {
        const options = [
          ...html.matchAll(/<option value="([^"]*)" data-groups="([^"]*)">([^<]*)</g),
        ];
        expect(options.map((m) => [m[1], m[2]])).toEqual([
          ["", ""],
          ["_", ""],
          ["g3", "g3"],
          ["g1", "g1 g2"],
          ["g2", "g2"],
        ]);
        expect(options.map((m) => m[3])).toEqual([
          "Any group",
          "Ungrouped",
          "Secret (hidden)",
          "Shop",
          "  Web &amp; &lt;co&gt;",
        ]);
        expect(html).toContain('data-eco="composer" data-group="g2"');
        expect(html).toContain('data-eco="composer" data-group=""');
      });

      it("has the hidden button and the preview address on every grants fieldset", () => {
        expect(html).toContain(
          '<button type="button" class="secondary small" data-grants-picker hidden>Add packages…</button>',
        );
        expect(html).toContain('data-grants-check="/api/v1/grants/check"');
        expect(html).toContain("data-grants-check-status hidden");
        expect(html).toContain("data-grant-warnings");
        expect(html).toContain("data-grant-yank-incomplete hidden");
      });

      it("gives the template row and the rows a hint slot", () => {
        const template = html.slice(html.indexOf('<template id="grant-row">'));
        expect(template).toContain('data-grant-hint aria-live="polite"></p>');
        expect(html.slice(0, html.indexOf("<template"))).toContain("data-grant-hint");
      });
    });
  }

  it("has the preview slots on the creation form for every role", () => {
    const html = creationForm({ live: true });
    expect(html.match(/data-grants-check="/g)).toHaveLength(4);
    expect(
      html.match(/<ul class="grant-warnings" data-grant-warnings role="status" hidden>/g),
    ).toHaveLength(4);
    // Preview without a picker: no dialog, no button.
    expect(html).not.toContain("grant-picker");
    expect(html).not.toContain("data-grants-picker");
  });

  it("has no picker without package data", () => {
    for (const html of [
      grantsTab({ live: true }),
      creationForm({ live: true }),
      grantsTab({ live: true, picker: { groups: NO_GROUPS, packages: [] } }),
      grantsTab(),
      creationForm(),
    ]) {
      expect(html).not.toContain('id="grant-picker"');
      expect(html).not.toContain("<datalist");
      expect(html).not.toContain("data-grants-picker");
    }
    expect(grantsTab()).not.toContain("data-grants-check");
    expect(creationForm()).not.toContain("data-grants-check");
  });

  it("leaves the public registry pages without any of it", () => {
    const html = publicRegistryPage(ctx, {
      grants: [grant("composer", "acme/*")],
      dependencies: [],
      ecosystems: ["composer", "npm"],
      bases: ["https://packages.example.com/public"],
      dependenciesKnown: true,
      migrationIssues: [],
      groupDisplay: "off",
    });
    expect(html).toContain("data-grants");
    for (const absent of [
      "data-grants-check",
      "data-grants-picker",
      "grant-picker",
      "<datalist",
      "data-grant-hint",
      "data-grant-warnings",
      "data-grants-check-status",
    ]) {
      expect(html).not.toContain(absent);
    }
  });
});
