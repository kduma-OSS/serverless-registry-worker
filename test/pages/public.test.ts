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
    dependencies: [],
    ecosystems: ["composer", "npm", "cargo"],
    bases: [BASE],
    dependenciesKnown: true,
    ...extra,
  });
}

describe("the list of public registries", () => {
  const page = publicRegistriesPage(ctx, {
    defaultRegistry: { grants: 2, base: BASE },
    repositories: [{ id: "acme-sdk", name: "Acme SDK", hosts: ["sdk.example.com"], grants: [] }],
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
      defaultRegistry: { grants: 0, base: BASE },
      repositories: [],
      adding: { id: "dup", name: "", hosts: "x.example.com" },
      error: "taken",
    });
    expect(again).toContain('<details class="add-secret" id="add-registry" open>');
    expect(again).toContain('value="x.example.com"');
    const escaped = publicRegistriesPage(ctx, {
      defaultRegistry: { grants: 0, base: BASE },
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
    expect(html).toContain('data-api-method="PUT" data-api-url="/api/v1/public-access"');
    expect(html).toContain('data-api-next="/admin/public/default"');
    expect(html).toContain('data-transitive-default="false"');
    expect(html).toMatch(/<template id="grant-row">[\s\S]*data-field="transitive"> transitive/);
    expect(html).toContain('<script src="/grants.js" defer></script>');
    expect(html).toContain('href="/admin/public/default?tab=entry"');
    expect(html).not.toContain("?tab=settings");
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
    expect(html).toContain('data-api-method="DELETE" data-api-url="/api/v1/public-access"');
    expect(html).toContain('data-api-next="/admin/public?notice=off"');
  });

  it("shows a repository's settings, its entry points once and its delete", () => {
    const repository = {
      id: "acme-sdk",
      name: "Acme SDK",
      hosts: ["sdk.example.com", "sdk.example.org"],
      grants: [{ eco: "npm" as const, package: "@acme/sdk", versions: "*", transitive: false }],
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
      'data-api-method="PATCH" data-api-url="/api/v1/public-repositories/acme-sdk"',
    );
    const entry = registry({ ...common, tab: "entry" });
    expect(entry).toContain("<code>https://sdk.example.com/npm/</code>");
    expect(entry).not.toContain("<code>https://sdk.example.org/npm/</code>");
    expect(entry).toContain("Also served on <code>https://sdk.example.org</code>.");
    const danger = registry({ ...common, tab: "danger" });
    expect(danger).toContain("Delete this public registry");
    expect(danger).toContain('<a href="/admin/public">Public registries</a>');
  });

  it("lists the dependencies that are not public with Make public, the others collapsed", () => {
    const html = registry({
      dependencies: [
        {
          eco: "npm",
          name: "@acme/http",
          constraints: ['>=1 <2 "x"', "^1.4"],
          versions: ["1.4.0"],
          missing: ["1.4.0"],
          addable: ['>=1 <2 "x"', "^1.4"],
          requiredBy: ["@acme/sdk"],
        },
        {
          eco: "npm",
          name: "@acme/log",
          constraints: ["^0.3"],
          versions: ["0.3.1"],
          missing: [],
          addable: [],
          requiredBy: ["@acme/sdk"],
        },
      ],
    });
    expect(html).toContain('<span class="badge warn">1 not public</span>');
    expect(html).toContain('<a href="/packages/npm/%40acme%2Fsdk">@acme/sdk</a>');
    expect(html).toContain('action="/admin/public/add"');
    // One "Make public" posts every required constraint; "Choose versions…" offers each alone.
    expect(html).toContain(
      '<input type="hidden" name="versions" value="&gt;=1 &lt;2 &quot;x&quot;"><input type="hidden" name="versions" value="^1.4">',
    );
    expect(html).toContain(">Make public</button>");
    expect(html).toContain("Choose versions…");
    expect(html).toContain("Only <code>^1.4</code>");
    expect(html).toMatch(
      /<summary><span class="pkg-group-name">Already public<\/span> <span class="pkg-group-count">1<\/span>/,
    );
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
  });
});
