import { describe, expect, it } from "vitest";
import {
  publicEntryPoint,
  publicRegistriesPage,
  publicRegistryPage,
  rowEcosystems,
  type RegistryPageData,
} from "../../src/pages/public";

const ctx = {
  host: "packages.example.com",
  version: "1.0.0",
  user: { project: "root", roles: ["admin"] as const },
};
const BASE = "https://packages.example.com/public";

function registry(extra: Partial<RegistryPageData> = {}): string {
  return publicRegistryPage(ctx, {
    grants: [],
    groupDisplay: "off",
    migrationIssues: [],
    dependencies: [],
    ecosystems: ["composer", "npm", "cargo"],
    bases: [BASE],
    dependenciesKnown: true,
    ...extra,
  });
}

describe("the list of public registries", () => {
  const page = publicRegistriesPage(ctx, {
    defaultRegistry: { grants: 2, base: BASE, migrationIssues: [] },
    repositories: [
      {
        id: "acme-sdk",
        name: "Acme SDK",
        hosts: ["sdk.example.com"],
        grants: [],
        group_display: "off" as const,
        migrationIssues: [],
      },
    ],
  });

  it("lists the default registry first, then the others, with their state", () => {
    expect(page).toContain("<h1>Public registries</h1>");
    expect(page.indexOf('href="/admin/public/default"')).toBeLessThan(
      page.indexOf('href="/admin/public/repositories/acme-sdk"'),
    );
    expect(page).toContain(`<code>${BASE}</code>`);
    expect(page).toContain("<code>https://sdk.example.com</code>");
    expect(page).toContain("<td>2 grants</td>");
    expect(page).toContain('<td><span class="badge">off</span></td>');
    expect(page).toContain('<a href="/admin/public" aria-current="page">Public</a>');
  });

  it("offers the form that adds a registry, closed until it is shown again after an error", () => {
    expect(page).toContain('<details class="add-secret" id="add-registry">');
    expect(page).toContain('name="hosts" type="text"');
    const again = publicRegistriesPage(ctx, {
      defaultRegistry: { grants: 0, base: BASE, migrationIssues: [] },
      repositories: [],
      adding: { id: "dup", name: "", hosts: "x.example.com" },
      error: "taken",
    });
    expect(again).toContain('<details class="add-secret" id="add-registry" open>');
    expect(again).toContain('value="x.example.com"');
    const escaped = publicRegistriesPage(ctx, {
      defaultRegistry: { grants: 0, base: BASE, migrationIssues: [] },
      repositories: [],
      adding: { id: "dup", name: "", hosts: '"><x' },
      error: "bad",
    });
    expect(escaped).toContain('value="&quot;&gt;&lt;x"');
    expect(escaped).toContain('value="dup"');
    expect(again).toContain("taken");
  });
});

describe("the page of one public registry", () => {
  it("shows the default registry's grants first and no danger zone while it is off", () => {
    const html = registry();
    expect(html).toContain('<h1>Default <span class="badge">off</span></h1>');
    expect(html).toContain("Off until a grant is added.");
    expect(html).toContain('data-api-method="PUT" data-api-url="/api/v2/public-access"');
    expect(html).toContain('data-api-next="/admin/public/default"');
    expect(html).toContain('data-transitive-default="false"');
    expect(html).toMatch(/<template id="grant-row">[\s\S]*data-field="transitive"> transitive/);
    expect(html).toContain('<script src="/grants.js" defer></script>');
    expect(html).toContain('href="/admin/public/default?tab=entry"');
    expect(html).toContain('href="/admin/public/default?tab=settings"');
    expect(html).not.toContain("?tab=danger");
    // The danger zone of an off default registry is not offered even when asked for.
    expect(registry({ tab: "danger" })).not.toContain("Remove all grants");
  });

  it("offers to turn the default registry off once it has grants", () => {
    const html = registry({
      tab: "danger",
      grants: [{ eco: "npm", package: "@acme/sdk", versions: "*", transitive: false }],
    });
    expect(html).toContain('<h1>Default <span class="badge public-badge">on</span></h1>');
    expect(html).toContain("Remove all grants");
    expect(html).toContain('data-api-method="DELETE" data-api-url="/api/v2/public-access"');
    expect(html).toContain('data-api-next="/admin/public?notice=off"');
  });

  it("sets the default registry's package groups without sending its grants", () => {
    const html = registry({ tab: "settings", groupDisplay: "simplified" });
    expect(html).toContain(
      'data-api-form="display" data-api-method="PATCH" data-api-url="/api/v2/public-access"',
    );
    expect(html).toMatch(/name="group_display"[^>]* value="simplified" checked>/);
    expect(html.match(/ checked>/g)).toHaveLength(1);
    expect(html).toContain("Anyone can then read the names of the groups");
    expect(html).not.toContain('id="registry-name"');
  });

  it("shows a repository's settings, its entry points once and its delete", () => {
    const repository = {
      id: "acme-sdk",
      name: "Acme SDK",
      hosts: ["sdk.example.com", "sdk.example.org"],
      grants: [{ eco: "npm" as const, package: "@acme/sdk", versions: "*", transitive: false }],
      group_display: "off" as const,
      migrationIssues: [],
    };
    const common = {
      repository,
      grants: repository.grants,
      bases: ["https://sdk.example.com", "https://sdk.example.org"],
    };
    const settings = registry({ ...common, tab: "settings" });
    expect(settings).toContain('<h1>Acme SDK <span class="badge public-badge">on</span></h1>');
    expect(settings).toContain('value="sdk.example.com sdk.example.org"');
    expect(settings).toContain(
      'data-api-method="PATCH" data-api-url="/api/v2/public-repositories/acme-sdk"',
    );
    expect(settings).toMatch(/name="group_display"[^>]* value="off" checked>/);
    const entry = registry({ ...common, tab: "entry" });
    expect(entry).toContain("<code>https://sdk.example.com/npm/</code>");
    expect(entry).not.toContain("<code>https://sdk.example.org/npm/</code>");
    expect(entry).toContain("Also served on <code>https://sdk.example.org</code>.");
    const danger = registry({ ...common, tab: "danger" });
    expect(danger).toContain("Delete this public registry");
    expect(danger).toContain('<a href="/admin/public">Public registries</a>');
  });

  const http = {
    eco: "npm" as const,
    name: "@acme/http",
    constraints: ["^1.1", "~1.1", "file:../http", '>=1 <2 "x"'],
    versions: ["1.4.0", "1.2.0", "1.1.0", "0.9.0"],
    missing: ["1.4.0", "1.2.0", "1.1.0", "0.9.0"],
    requiredBy: ["@acme/sdk"],
    plan: {
      proposals: [
        {
          versions: ">=1.1.0 <2.0.0",
          constraints: ["^1.1", '>=1 <2 "x"'],
          covers: ["1.4.0", "1.2.0", "1.1.0"],
          granted: false,
        },
        { versions: ">=0.5.0 <0.6.0", constraints: ["~0.5"], covers: [], granted: false },
        { versions: "=1.2.0", constraints: ["1.2.0"], covers: [], granted: true },
      ],
      untranslatable: [{ constraint: "file:../http", reason: "it is not a version requirement" }],
      uncovered: ["0.9.0"],
    },
  };

  it("proposes grants for the dependencies that are not public, the others collapsed", () => {
    const html = registry({
      dependencies: [
        http,
        {
          eco: "npm",
          name: "@acme/log",
          constraints: ["^0.3"],
          versions: ["0.3.1"],
          missing: [],
          requiredBy: ["@acme/sdk"],
          plan: { proposals: [], untranslatable: [], uncovered: [] },
        },
      ],
    });
    expect(html).toContain('<span class="badge warn">1 not public</span>');
    expect(html).toContain('<a href="/packages/npm/%40acme%2Fsdk">@acme/sdk</a>');
    expect(html).toContain('action="/admin/public/add"');
    // The original constraints stay as declared, escaped.
    expect(html).toContain("requires <code>^1.1</code>, <code>~1.1</code>");
    expect(html).toContain("<code>&gt;=1 &lt;2 &quot;x&quot;</code>");
    // One checkbox per proposal, ticked when it covers a missing version, with what it covers.
    expect(html).toContain(
      '<input type="checkbox" name="versions" value="&gt;=1.1.0 &lt;2.0.0" data-covers="1.4.0 1.2.0 1.1.0" checked>',
    );
    expect(html).toContain("covers <code>1.4.0</code>, <code>1.2.0</code>, <code>1.1.0</code>");
    // A proposal that covers nothing is text: the server would refuse it.
    expect(html).not.toContain('value="&gt;=0.5.0 &lt;0.6.0"');
    expect(html).toContain("<code>&gt;=0.5.0 &lt;0.6.0</code>");
    expect(html).toContain("covers none of the missing versions");
    // A grant that exists already has no box; an untranslatable constraint is not proposed.
    expect(html).toContain('<span class="badge">already granted</span> <code>=1.2.0</code>');
    expect(html).not.toContain('value="=1.2.0"');
    expect(html).toContain("<code>file:../http</code> <span");
    expect(html).toContain("is not proposed: it is not a version requirement");
    expect(html).not.toContain('value="file:../http"');
    expect(html).toContain('<input type="hidden" name="package" value="@acme/http">');
    expect(html).toContain('<input type="hidden" name="eco" value="npm">');
    expect(html).toContain(">Add selected</button>");
    // The proposal form is inside its dependency card, which is a full-width list item.
    expect(html).toMatch(
      /<li class="dep-row" data-dependency-row>[\s\S]*?<form class="dep-plan"[\s\S]*?<\/form><\/li>/,
    );
    expect(html).not.toContain('class="pkg-link dep-main"');
    expect(html).toContain("is not proposed: it is not a version requirement");
    expect(html).toMatch(
      /<summary><span class="pkg-group-name">Already public<\/span> <span class="pkg-group-count">1<\/span>/,
    );
  });

  it("offers no form when every open proposal covers nothing", () => {
    const html = registry({
      dependencies: [
        {
          ...http,
          plan: {
            proposals: [{ versions: "1.*", constraints: ["^1"], covers: [], granted: false }],
            untranslatable: [],
            uncovered: http.missing,
          },
        },
      ],
    });
    expect(html).not.toContain("data-add-proposals");
    expect(html).not.toContain('type="checkbox" name="versions"');
    expect(html).toContain("covers none of the missing versions");
    expect(html).toContain("Nothing can be added automatically");
  });

  it("warns about the versions no proposal covers", () => {
    const html = registry({ dependencies: [http] });
    expect(html).toContain(
      "data-uncovered>Even with every proposal added, <code>0.9.0</code> stay unavailable to anonymous clients.",
    );
    expect(html).toContain('data-missing="1.4.0 1.2.0 1.1.0 0.9.0"');
    // The warning about the ticked boxes is there for the script, hidden while nothing changes.
    expect(html).toContain("data-selection-warning hidden");
    const covered = registry({
      dependencies: [
        {
          ...http,
          missing: ["1.4.0"],
          plan: { ...http.plan, uncovered: [] },
        },
      ],
    });
    expect(covered).not.toContain("data-uncovered");
  });

  it("lists only the missing versions of a long list and counts the rest", () => {
    const many = Array.from({ length: 9 }, (_, i) => `1.${i}.0`);
    const html = registry({
      dependencies: [
        {
          ...http,
          missing: many,
          plan: {
            proposals: [{ versions: "1.*", constraints: ["^1"], covers: many, granted: false }],
            untranslatable: [],
            uncovered: [],
          },
        },
      ],
    });
    expect(html).toContain("and 3 more");
  });

  it("offers no form when nothing can be added, and none while the bucket check fails", () => {
    const html = registry({
      dependencies: [
        {
          ...http,
          plan: {
            proposals: [{ versions: "=1.2.0", constraints: ["1.2.0"], covers: [], granted: true }],
            untranslatable: [{ constraint: "x", reason: "no" }],
            uncovered: http.missing,
          },
        },
      ],
    });
    expect(html).not.toContain("data-add-proposals");
    expect(html).toContain("Nothing can be added automatically");
    const unknown = registry({ dependencies: [http], dependenciesKnown: false });
    expect(unknown).not.toContain("data-add-proposals");
    expect(unknown).not.toContain("Add selected");
  });

  it("posts a repository's proposals to its own address", () => {
    const html = registry({
      repository: {
        id: "acme-sdk",
        name: "Acme SDK",
        hosts: ["sdk.example.com"],
        grants: [],
        group_display: "off" as const,
        migrationIssues: [],
      },
      dependencies: [http],
    });
    expect(html).toContain('action="/admin/public/repositories/acme-sdk/add"');
  });

  it("keeps the ecosystem of a grant for an ecosystem disabled since", () => {
    const grants = [
      { eco: "maven" as const, package: "com.acme:sdk", versions: "*", transitive: false },
    ];
    expect(rowEcosystems({ ecosystems: ["npm"], grants })).toEqual(["npm", "maven"]);
    expect(registry({ ecosystems: ["npm"], grants })).toContain('<option value="maven" selected>');
  });

  it("explains missing dependencies while the bucket check fails", () => {
    expect(registry({ dependenciesKnown: false })).toContain("cannot be read");
  });
});

describe("publicEntryPoint", () => {
  it("names what each client is configured with", () => {
    expect(publicEntryPoint("composer", BASE)).toBe(`${BASE}/composer`);
    expect(publicEntryPoint("nuget", BASE)).toBe(`${BASE}/nuget/index.json`);
    expect(publicEntryPoint("swift", BASE)).toBe(`${BASE}/swift`);
    expect(publicEntryPoint("maven", BASE)).toBe(`${BASE}/maven`);
    expect(publicEntryPoint("generic", BASE)).toBe(`${BASE}/generic/`);
    // OCI clients know only a host, so there is nothing for them under a path.
    expect(publicEntryPoint("oci", BASE)).toBeNull();
    expect(publicEntryPoint("oci", "https://sdk.example.com")).toBe("sdk.example.com");
  });
});
