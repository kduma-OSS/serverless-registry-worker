import { describe, expect, it } from "vitest";
import type { Credential } from "../../src/core/auth";
import type { MigrationIssue } from "../../src/core/grantMigration";
import {
  credentialPage,
  credentialsPage,
  newCredentialPage,
  type CredentialPageData,
} from "../../src/pages/credentials";
import {
  publicRegistriesPage,
  publicRegistryPage,
  type RegistryPageData,
} from "../../src/pages/public";
import { SHORTHAND_EXAMPLES } from "../../src/pages/grantHelp";
import { grantSummary, grantShorthand, narrowedIssuesOf } from "../../src/core/grantIssues";

const ctx = {
  host: "packages.example.com",
  version: "1.0.0",
  user: { project: "root", roles: ["admin"] as const },
};
const NOW = new Date("2026-10-28T10:00:00Z");
const BASE = "https://packages.example.com/public";

const narrowed: MigrationIssue = {
  id: "read-0",
  role: "read",
  status: "narrowed",
  original: { eco: "composer", package: "acme/*", versions: "~1.2 || <b>x</b>", transitive: true },
  result: { eco: "composer", package: "acme/*", versions: "1.2.*", transitive: true },
  reason: 'a "tilde" range became 1.2.* <script>alert(1)</script>',
};
const inactive: MigrationIssue = {
  id: "read-1",
  role: "read",
  status: "unsupported",
  original: {
    eco: "npm",
    package: "@acme/sdk",
    versions: "!=1.0.0 & <i>",
    transitive: false,
    dependency: true,
  },
  result: null,
  reason: "it excludes a version <em>x</em>",
};
const publishInactive: MigrationIssue = {
  id: "publish-0",
  role: "publish",
  status: "unsupported",
  original: { eco: "cargo", package: "acme-core", versions: "~> 1", transitive: true },
  result: null,
  reason: "no translation",
};

const shop: Credential = {
  project: "shop",
  kind: "read",
  roles: ["read", "publish"],
  auth: [],
  grants: [],
  read_grants: [
    { eco: "composer", package: "acme/*", versions: "1.2.*", transitive: true },
    { eco: "npm", package: "@acme/ui", versions: "1.* || 2.0.0-beta.*", transitive: false },
  ],
  publish_grants: [{ eco: "composer", package: "acme/sdk", versions: "*", transitive: true }],
  yank_grants: [],
  delete_grants: [],
  include_public: false,
  group_display: "full",
  migrationIssues: [narrowed, inactive, publishInactive],
};

function grantsTab(credential: Credential, extra: Partial<CredentialPageData> = {}): string {
  return credentialPage(ctx, {
    credential,
    ecosystems: ["composer", "npm", "cargo"],
    now: NOW,
    login: credential.project,
    tab: "grants",
    ...extra,
  });
}

function registry(extra: Partial<RegistryPageData> = {}): string {
  return publicRegistryPage(ctx, {
    grants: [],
    groupDisplay: "off",
    migrationIssues: [],
    dependencies: [],
    ecosystems: ["composer", "npm"],
    bases: [BASE],
    dependenciesKnown: true,
    ...extra,
  });
}

const repository = (migrationIssues: MigrationIssue[] = []) => ({
  id: "acme-sdk",
  name: "Acme SDK",
  hosts: ["sdk.example.com"],
  grants: [{ eco: "npm" as const, package: "@acme/sdk", versions: "1.*", transitive: false }],
  group_display: "off" as const,
  migrationIssues,
});

describe("the cheat sheet", () => {
  it("distinguishes Maven groups and subgroups and shows their version fields", () => {
    for (const html of [
      newCredentialPage(ctx, { ecosystems: ["maven"] }),
      registry({ ecosystems: ["maven"] }),
    ]) {
      expect(html).toContain("<code>com.acme:*</code> covers only that group");
      expect(html).toContain("<code>com.acme.*:*</code> covers only its subgroups at any depth");
      expect(html).toContain("<code>maven:group:artifact:versions</code>");
      expect(html).toContain("<code>maven:*:*</code>");
      expect(html).toContain("<code>maven:com.acme.*:*:*</code>");
      expect(html).toContain("<code>maven:com.acme.*:*:1.*</code>");
    }
  });

  it("explains the repository patterns and version names of oci", () => {
    const html = newCredentialPage(ctx, { ecosystems: ["oci"] });
    expect(html).toContain("<code>acme/**</code> the repositories at any depth");
    expect(html).toContain("only by <code>*</code> or by its exact name (<code>=main</code>)");
    expect(html).toContain("<code>oci:acme/**:1.* || =main</code>");
    expect(html).toContain("The same tag can therefore name different images");
    // Nothing in the panel mentions images while the ecosystem is disabled.
    expect(newCredentialPage(ctx, { ecosystems: ["npm"] })).not.toMatch(/OCI|\boci\b/);
  });

  const pages: [string, string][] = [
    ["the new credential form", newCredentialPage(ctx, { ecosystems: ["composer", "npm"] })],
    ["the grants of a credential", grantsTab(shop)],
    ["the default registry", registry({ grants: shop.read_grants })],
    ["a repository", registry({ repository: repository(), grants: repository().grants })],
  ];

  it.each(pages)("is a collapsed <details> on %s, once", (_name, html) => {
    expect(html.match(/<details class="grant-help" data-grant-help>/g)).toHaveLength(1);
    expect(html).toContain("<summary>Version syntax cheat sheet</summary>");
    // The syntax table of docs/api.md 5.1.1.
    for (const form of [
      "everything",
      "exact version",
      "major or minor line",
      "line with prereleases",
      "bound or interval",
      "all prereleases of a release",
      "one prerelease channel",
      "prerelease bound",
      "alternatives",
    ]) {
      expect(html).toContain(`<th scope="row">${form}</th>`);
    }
    expect(html).toContain("<code>1.2.0-*</code>");
    expect(html).toContain("<code>&gt;=2.0.0-rc.2 &lt;3.0.0</code>");
    expect(html).toContain("<code>1.2.* || 1.5.* @pre</code>");
  });

  it.each(pages)("shows the five shorthand examples on %s", (_name, html) => {
    expect(SHORTHAND_EXAMPLES).toHaveLength(5);
    const lines = [
      "npm:@acme/sdk:1.* || 2.0.0-beta.*:false",
      "composer:acme/sdk:1.2.* || 1.5.* @pre",
      "maven:com.acme:sdk:&gt;=2.0.0-rc.2 &lt;3.0.0",
      "nuget:Acme.SDK:1.2.0-* || =1.2.0",
      "cargo:acme-core:1.*:false:dependency",
    ];
    expect(html).toContain(`<pre class="grant-examples"><code>${lines.join("\n")}</code></pre>`);
  });

  it.each(pages)("keeps the caveat about the default of transitive on %s", (_name, html) => {
    expect(html).toContain("is transitive in a credential and not transitive in the public lists");
  });

  it("is not offered for an admin credential without grants", () => {
    const admin = { ...shop, roles: ["admin" as const], migrationIssues: [] };
    expect(grantsTab(admin)).not.toContain("data-grant-help");
  });
});

describe("the hints speak the shared syntax only", () => {
  const pages = [
    newCredentialPage(ctx, { ecosystems: ["composer", "npm"] }),
    grantsTab(shop),
    registry({ grants: shop.read_grants }),
    registry({ repository: repository(), grants: repository().grants }),
  ];

  it.each(pages.map((html, i) => [i, html] as const))(
    "page %i has no native syntax in its hints and placeholders",
    (_i, html) => {
      expect(html).not.toMatch(/ecosystem's syntax/);
      expect(html).not.toContain("constraint in the ecosystem");
      expect(html).not.toContain('placeholder="npm:@acme/sdk:^');
      expect(html).not.toContain(':^2.0"');
      // Placeholders and hints outside the code of the table of unsupported forms.
      const hints = [
        ...html.matchAll(/placeholder="([^"]*)"/g),
        ...html.matchAll(/<p class="hint">([^<]*(?:<code>[^<]*<\/code>[^<]*)*)<\/p>/g),
      ].map((m) => m[1] ?? "");
      for (const text of hints) {
        expect(text).not.toMatch(/\^\d|~\d|\[1\.0,|\d, ?</);
      }
      expect(html).toContain('placeholder="* or 1.* || 2.0.0-beta.*"');
      expect(html).toContain('placeholder="npm:@acme/sdk:1.* || 2.0.0-beta.*"');
      expect(html).toContain("<code>eco:package[:versions][:true|:false][:dependency]</code>");
    },
  );

  it("makes the versions field wide enough: it has its own input and a monospace class hook", () => {
    const html = grantsTab(shop);
    expect(html).toContain('data-field="versions"');
    expect(html).toContain('value="1.* || 2.0.0-beta.*"');
  });
});

describe("the summary under a stored grant", () => {
  it("describes every clause of each stored grant", () => {
    const html = grantsTab({ ...shop, migrationIssues: [] });
    expect(html).toContain(
      '<ul class="grant-summary" data-grant-summary><li>1.2.x releases, without prereleases</li></ul>',
    );
    expect(html).toContain(
      '<ul class="grant-summary" data-grant-summary><li>1.x releases, without prereleases</li><li>prereleases of 2.0.0 on the beta channel</li></ul>',
    );
    expect(html).toContain("<li>every version, prereleases included</li>");
  });

  it("puts the summary inside the row it belongs to", () => {
    const html = grantsTab({ ...shop, migrationIssues: [] });
    expect(html).toMatch(
      /<div class="grant-row" data-grant-row>[\s\S]*?<button type="button" class="danger small" data-remove-grant>Remove<\/button>\n<div class="grant-note" data-grant-note>/,
    );
  });

  it("gives rows added in the browser and the template none", () => {
    const html = grantsTab(shop);
    const template = html.slice(html.indexOf('<template id="grant-row">'));
    expect(template).not.toContain("grant-note");
    expect(
      newCredentialPage(ctx, {
        ecosystems: ["composer"],
        values: {
          project: "x",
          roles: ["read"],
          grants: {
            read: [{ eco: "composer", package: "acme/*", versions: "1.*", transitive: true }],
            publish: [],
            yank: [],
            delete: [],
          },
          scope: [],
          firstSecret: "none",
          totp: false,
          description: "",
          includePublic: true,
          groupDisplay: "full",
        },
      }),
    ).not.toContain("grant-note");
  });

  it("shows none for the blank row of an empty public list", () => {
    expect(registry({ grants: [] })).not.toContain("data-grant-note");
  });

  it("is rendered for a public registry and a repository too", () => {
    const html = registry({ grants: shop.read_grants });
    expect(html).toContain("<li>1.2.x releases, without prereleases</li>");
    expect(registry({ repository: repository(), grants: repository().grants })).toContain(
      "<li>1.x releases, without prereleases</li>",
    );
  });

  it("helpers: summary, shorthand and the narrowed issue of a grant", () => {
    expect(
      grantSummary({ eco: "npm", package: "a", versions: "nonsense", transitive: true }),
    ).toEqual([]);
    expect(grantShorthand(inactive.original, false)).toBe("npm:@acme/sdk:!=1.0.0 & <i>:dependency");
    expect(grantShorthand(inactive.original, true)).toBe(
      "npm:@acme/sdk:!=1.0.0 & <i>:false:dependency",
    );
    expect(grantShorthand({ eco: "npm", package: "a", versions: "", transitive: true })).toBe(
      "npm:a:*",
    );
    const [grant] = shop.read_grants;
    expect(narrowedIssuesOf(grant as never, shop.migrationIssues, "read")).toEqual([narrowed]);
    expect(narrowedIssuesOf(grant as never, shop.migrationIssues, "publish")).toEqual([]);
    // An edited grant is no longer the migration's result.
    expect(
      narrowedIssuesOf(
        { ...(grant as object), versions: "1.3.*" } as never,
        shop.migrationIssues,
        "read",
      ),
    ).toEqual([]);
  });
});

describe("a grant narrowed by the migration", () => {
  const html = grantsTab(shop);

  it("shows the badge, the reason and the original rule, escaped", () => {
    expect(html).toContain('<span class="badge warn">narrowed by migration</span>');
    expect(html).toContain(
      '<span class="grant-narrowed-reason">A &quot;tilde&quot; range became 1.2.* &lt;script&gt;alert(1)&lt;/script&gt;.</span>',
    );
    expect(html).toContain(
      '<span class="grant-narrowed-rule">Original rule: <code>composer:acme/*:~1.2 || &lt;b&gt;x&lt;/b&gt;</code></span>',
    );
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).not.toContain("<b>x</b>");
    // Only the grant that equals the issue's result carries it.
    expect(html.match(/<span class="badge warn">narrowed by migration<\/span>/g)).toHaveLength(1);
    expect(html.indexOf('badge warn">narrowed by migration')).toBeLessThan(
      html.indexOf("@acme/ui"),
    );
  });

  it("offers Mark as reviewed through a form outside the grants form", () => {
    expect(html).toContain(
      '<button type="submit" form="grant-issue-read-0" name="action" value="review" class="secondary small">Mark as reviewed</button>',
    );
    expect(html).toContain(
      '<form id="grant-issue-read-0" method="post" action="/admin/credentials/shop/grant-issues/read-0" data-issue-form></form>',
    );
    // Forms do not nest: the issue form follows the closing tag of the grants form.
    const grants = html.slice(html.indexOf('data-api-form="grants"'));
    expect(grants.indexOf("</form>")).toBeLessThan(grants.indexOf("data-issue-form"));
  });

  it("is not shown once the grant was edited", () => {
    const edited = grantsTab({
      ...shop,
      read_grants: [
        { eco: "composer", package: "acme/*", versions: "1.3.*", transitive: true },
        ...shop.read_grants.slice(1),
      ],
    });
    expect(edited).not.toContain('<span class="badge warn">narrowed by migration</span>');
    expect(edited).not.toContain('value="review"');
  });

  it("works on the public pages, with their transitive default", () => {
    const issue: MigrationIssue = {
      id: "read-2",
      role: "read",
      status: "narrowed",
      original: { eco: "npm", package: "@acme/sdk", versions: "^1.0", transitive: false },
      result: { eco: "npm", package: "@acme/sdk", versions: "1.*", transitive: false },
      reason: "caret",
    };
    const page = registry({
      repository: repository([issue]),
      grants: repository().grants,
      migrationIssues: [issue],
    });
    expect(page).toContain("Original rule: <code>npm:@acme/sdk:^1.0</code>");
    expect(page).toContain(
      'action="/admin/public/repositories/acme-sdk/grant-issues/read-2" data-issue-form',
    );
    const main = registry({ grants: repository().grants, migrationIssues: [issue] });
    expect(main).toContain('action="/admin/public/grant-issues/read-2" data-issue-form');
  });
});

describe("inactive grants", () => {
  const html = grantsTab(shop);

  it("have their own section per role, with the original rule and the reason, escaped", () => {
    expect(html.match(/Inactive grants \(need attention\)/g)).toHaveLength(2);
    expect(html).toContain('<section class="grant-issues" data-inactive-grants="read"');
    expect(html).toContain('<section class="grant-issues" data-inactive-grants="publish"');
    expect(html).toContain(
      "Original rule: <code>npm:@acme/sdk:!=1.0.0 &amp; &lt;i&gt;:false:dependency</code>",
    );
    expect(html).toContain("It excludes a version &lt;em&gt;x&lt;/em&gt;.");
    expect(html).not.toContain("<em>x</em>");
    expect(html).not.toContain("<i>");
  });

  it("offers Replace (beside a Replace with versions field) and Remove", () => {
    expect(html).toContain(
      '<form class="inline-form grant-issue-actions" method="post" action="/admin/credentials/shop/grant-issues/read-1">',
    );
    expect(html).toContain('name="versions" required placeholder="* or 1.* || 2.0.0-beta.*"');
    expect(html).toContain('name="action" value="replace" class="small">Replace</button>');
    expect(html).toContain("<label>Replace with <input");
    expect(html).not.toContain("Replace with…");
    expect(html).toContain('name="action" value="remove" class="danger small" formnovalidate>');
    expect(html).toContain("/admin/credentials/shop/grant-issues/publish-0");
  });

  it("are never rows of the editor", () => {
    expect(html).not.toContain('value="!=1.0.0');
    expect(html).not.toContain('value="~&gt; 1"');
    // Two read rows and one publish row, whatever the issues.
    expect(html.match(/data-grant-row>/g)).toHaveLength(4 + 0);
  });

  it("are not shown for a role the credential does not hold", () => {
    const page = grantsTab({
      ...shop,
      roles: ["read"],
      publish_grants: [],
      migrationIssues: [publishInactive],
    });
    expect(page).not.toContain('data-inactive-grants="publish"');
    expect(page).not.toContain('data-grants-field="publish_grants"');
  });

  it("are listed on the public pages as well, with the public default for transitive", () => {
    const page = registry({ grants: [], migrationIssues: [{ ...inactive, id: "read-4" }] });
    expect(page).toContain('data-inactive-grants="read"');
    expect(page).toContain(
      "Original rule: <code>npm:@acme/sdk:!=1.0.0 &amp; &lt;i&gt;:dependency</code>",
    );
    expect(page).toContain('action="/admin/public/grant-issues/read-4"');
    const repo = registry({
      repository: repository(),
      grants: repository().grants,
      migrationIssues: [{ ...inactive, id: "read-4" }],
    });
    expect(repo).toContain('action="/admin/public/repositories/acme-sdk/grant-issues/read-4"');
  });

  it("show the notice and the error of an action", () => {
    expect(grantsTab(shop, { grants: { notice: "Marked as reviewed." } })).toContain(
      '<p class="notice" role="status">Marked as reviewed.</p>',
    );
    expect(grantsTab(shop, { grants: { error: "Nope <b>" } })).toContain(
      '<p class="error" role="alert">Nope &lt;b&gt;</p>',
    );
  });
});

describe("needs attention", () => {
  it("marks the credentials with issues in the list and the overview", () => {
    const list = credentialsPage(
      ctx,
      [shop, { ...shop, project: "calm", migrationIssues: [] }],
      NOW,
    );
    expect(list.match(/data-needs-attention/g)).toHaveLength(1);
    expect(list).toContain(
      'title="2 inactive grants, 1 narrowed by migration" data-needs-attention>needs attention</span>',
    );
    const overview = credentialPage(ctx, {
      credential: shop,
      ecosystems: ["composer"],
      now: NOW,
      login: "shop",
    });
    expect(overview).toContain("data-needs-attention");
    const calm = credentialPage(ctx, {
      credential: { ...shop, migrationIssues: [] },
      ecosystems: ["composer"],
      now: NOW,
      login: "shop",
    });
    expect(calm).not.toContain("data-needs-attention");
  });

  it("says a narrowed grant only when nothing is inactive", () => {
    const list = credentialsPage(ctx, [{ ...shop, migrationIssues: [narrowed] }], NOW);
    expect(list).toContain('title="1 grant narrowed by migration"');
  });

  it("marks the public registries with issues", () => {
    const list = publicRegistriesPage(ctx, {
      defaultRegistry: { grants: 1, base: BASE, migrationIssues: [inactive] },
      repositories: [{ ...repository([narrowed]) }, { ...repository(), id: "calm", name: "Calm" }],
    });
    expect(list.match(/data-needs-attention/g)).toHaveLength(2);
    expect(registry({ migrationIssues: [inactive] })).toContain("data-needs-attention");
    expect(registry()).not.toContain("data-needs-attention");
  });
});

describe("hints and badges around the grants", () => {
  it("renders backtick fragments of a reason as code in the inactive section", () => {
    const issues = shop.migrationIssues.map((i) => ({
      ...i,
      reason: "it uses `!=`, which <b>x</b>",
    }));
    const page = grantsTab({ ...shop, migrationIssues: issues });
    expect(page).toContain("It uses <code>!=</code>, which &lt;b&gt;x&lt;/b&gt;.");
  });

  it("shows the text-mode hint only when the fieldset has migration notes or summaries", () => {
    expect(grantsTab(shop)).toContain(
      "data-grants-text-note>Switch back to rows to see the summaries and migration notes.</p>",
    );
  });

  it("shows needs attention beside the Grants tab label and with a space in the list", () => {
    expect(grantsTab(shop)).toMatch(
      /Grants <span class="tab-count">\d+<\/span> <span class="badge warn"[^>]*data-needs-attention>/,
    );
  });
});
