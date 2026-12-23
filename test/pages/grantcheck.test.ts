import { describe, expect, it } from "vitest";
import type { Credential } from "../../src/core/auth";
import type { GrantCheck } from "../../src/core/grantcheck";
import type { Grant } from "../../src/core/grants";
import { credentialPage, type CredentialPageData } from "../../src/pages/credentials";

const ctx = {
  host: "packages.example.com",
  version: "1.0.0",
  user: { project: "root", roles: ["admin"] as const },
};

const READ: Grant[] = [
  { eco: "composer", package: "acme/*", versions: "*", transitive: true },
  { eco: "composer", package: "acme/none", versions: "9.*", transitive: false },
  { eco: "npm", package: "@acme/sdk", versions: "*", transitive: true },
];

function credential(read: Grant[] = READ): Credential {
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

const EMPTY_CHECK: GrantCheck = {
  grants: [],
  packages: [],
  warnings: [],
  yankCheckIncomplete: false,
};

const CHECK: GrantCheck = {
  grants: [
    { packages: 3, versions: 12 },
    { packages: 1, versions: 0 },
    { packages: 1, versions: 1 },
  ],
  packages: [
    {
      eco: "composer",
      name: "acme/app",
      versions: 4,
      explicit: 4,
      transitive: 0,
      via: [],
      dependency: false,
    },
    {
      eco: "composer",
      name: "acme/<core>&co",
      versions: 5,
      explicit: 0,
      transitive: 2,
      via: ["acme/app"],
      dependency: true,
    },
  ],
  warnings: [
    {
      code: "no_match",
      grant: 1,
      eco: "composer",
      package: "acme/none",
      message: "The constraint 9.* matches no stored version of acme/none.",
    },
    {
      code: "not_transitive",
      grant: 1,
      eco: "composer",
      package: "acme/<core>&co",
      message: "acme/app depends on acme/<core>&co ^1.0, which no grant opens.",
    },
    {
      code: "unsatisfiable",
      eco: "composer",
      package: "x/y",
      message: "No stored version of x/y satisfies ^2.0.",
    },
  ],
  yankCheckIncomplete: true,
};

function page(extra: Partial<CredentialPageData> = {}, read?: Grant[]): string {
  return credentialPage(ctx, {
    credential: credential(read),
    ecosystems: ["composer", "npm"],
    now: new Date("2026-10-28T10:00:00Z"),
    login: "shop",
    tab: "grants",
    ...extra,
  });
}

describe("the grants tab with an analysis", () => {
  const html = page({ checks: { read: CHECK } });

  it("shows what each saved grant matches, with plurals", () => {
    const hints = [
      ...html.matchAll(
        /<p class="hint grant-hint([^"]*)" data-grant-hint aria-live="polite">([^<]*)<\/p>/g,
      ),
    ];
    expect(hints.map((m) => m[2])).toEqual([
      "Matches 3 packages, 12 versions.",
      "Matches no version of this package.",
      "Matches 1 package, 1 version.",
      "",
    ]);
    expect(hints.map((m) => m[1])).toEqual(["", " warn", "", ""]);
  });

  it("says when a grant matches no package or names a disabled ecosystem", () => {
    const check: GrantCheck = {
      ...EMPTY_CHECK,
      grants: [
        { packages: 0, versions: 0 },
        { packages: 0, versions: 0 },
      ],
      warnings: [
        { code: "no_match", grant: 0, eco: "composer", package: "a/b", message: "m" },
        { code: "ecosystem_disabled", grant: 1, eco: "npm", package: "c", message: "m" },
      ],
    };
    const out = page({ checks: { read: check } }, READ.slice(0, 2));
    expect(out).toContain(
      'grant-hint warn" data-grant-hint aria-live="polite">Matches no package.<',
    );
    expect(out).toContain(">This ecosystem is not enabled.<");
  });

  it("lists the warnings that are not about a row, escaped, and names the grant", () => {
    expect(html).toContain('<ul class="grant-warnings" data-grant-warnings role="status">');
    expect(html).toContain(
      '<li data-warning="not_transitive"><strong>Grant 2</strong> (<code>composer:acme/none:9.*</code>): acme/app depends on acme/&lt;core&gt;&amp;co ^1.0, which no grant opens.</li>',
    );
    expect(html).toContain(
      '<li data-warning="unsatisfiable">No stored version of x/y satisfies ^2.0.</li>',
    );
    expect(html).not.toContain('data-warning="no_match"');
    expect(html).not.toContain("<core>");
    expect(html).toMatch(/data-grant-yank-incomplete>Not every dependency was checked/);
  });

  it("renders the effective access with badges and the package links", () => {
    expect(html).toContain('<details class="effective-access" data-effective-access>');
    expect(html).toContain("<summary>Effective access (2 packages)</summary>");
    expect(html).toContain('<a href="/packages/composer/acme%2Fapp">acme/app</a>');
    expect(html).toContain(
      'href="/packages/composer/acme%2F%3Ccore%3E%26co">acme/&lt;core&gt;&amp;co</a>',
    );
    expect(html).toContain("<td>4 of 4</td>");
    expect(html).toContain("<td>0 of 5 + 2 through dependencies</td>");
    expect(html).toContain('<span class="badge">dependency</span>');
    expect(html).toContain('<span class="badge">through dependencies</span>');
    expect(html).toContain('<td><a href="/packages/composer/acme%2Fapp">acme/app</a></td>');
    expect(html).toContain("<td>—</td>");
  });

  it("gives the template row an empty hint slot", () => {
    const template = html.slice(html.indexOf('<template id="grant-row">'));
    expect(template).toContain('data-grant-hint aria-live="polite"></p>');
  });

  it("renders an empty hidden warnings list and the empty effective access", () => {
    const out = page({ checks: { read: EMPTY_CHECK } }, []);
    expect(out).toContain(
      '<ul class="grant-warnings" data-grant-warnings role="status" hidden></ul>',
    );
    expect(out).toContain("data-grant-yank-incomplete hidden>");
    expect(out).toContain("<summary>Effective access (0 packages)</summary>");
    expect(out).toContain("These grants reach no package of this registry yet.");
  });

  it("shows the effective access only for the read grants", () => {
    const both: Credential = {
      ...credential(),
      roles: ["read", "publish"],
      publish_grants: [READ[0] as Grant],
    };
    const out = credentialPage(ctx, {
      credential: both,
      ecosystems: ["composer", "npm"],
      now: new Date("2026-10-28T10:00:00Z"),
      login: "shop",
      tab: "grants",
      checks: { read: CHECK, publish: { ...EMPTY_CHECK, grants: [{ packages: 2, versions: 2 }] } },
    });
    expect(out.match(/data-effective-access/g)).toHaveLength(1);
    expect(out).toContain("Matches 2 packages, 2 versions.");
  });
});

describe("the grants tab without an analysis", () => {
  it("has no hint, no warnings and no effective access", () => {
    const out = page();
    // Only the template row, for rows added later, has a slot.
    expect(out.slice(0, out.indexOf("<template"))).not.toContain("data-grant-hint");
    expect(out).not.toContain("data-grant-warnings");
    expect(out).not.toContain("data-effective-access");
    expect(out).not.toContain("could not be computed");
  });

  it("links to the analysis until it is shown or has failed", () => {
    const link = 'href="/admin/credentials/shop?tab=grants&amp;check=1"';
    expect(page()).toContain(link);
    expect(page({ checks: { read: CHECK } })).not.toContain("data-grants-analyse");
    expect(page({ checksFailed: true })).not.toContain("data-grants-analyse");
  });

  it("notes a skipped analysis and leaves the hint slots empty", () => {
    const out = page({ checksFailed: true });
    expect(out).toContain("data-grants-analysis-failed");
    expect(out).toContain("could not be computed");
    expect(out).toContain('data-grant-hint aria-live="polite"></p>');
    expect(out).not.toContain("data-effective-access");
  });
});
