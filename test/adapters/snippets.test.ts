import { describe, expect, it } from "vitest";
import { ADAPTERS } from "../../src/adapters/index";
import type { Eco, Snippet, VersionPin } from "../../src/adapters/types";
import { firstAlternatives } from "../../src/pages/handover";

const BASE = "https://packages.example.com";

const CLIENT_ADAPTERS = (Object.keys(ADAPTERS) as Eco[]).map(
  (eco) => [eco, ADAPTERS[eco]] as const,
);

/** One package name per ecosystem, in its own syntax. */
const NAMES: Readonly<Record<Eco, string>> = {
  composer: "acme/sdk",
  npm: "@acme/sdk",
  cargo: "acme-core",
  generic: "tools/cli",
  nuget: "Acme.Sdk",
  swift: "acme.networking",
  maven: "com.acme:sdk",
  oci: "acme/api",
};

/** The groups of alternatives and their variants, in order, per ecosystem. */
const GROUPS: Readonly<Record<Eco, Record<string, string[]>>> = {
  composer: {
    "Set up the registry": [
      "Command",
      "Bearer (auth.json)",
      "Bearer (auth.json)",
      "HTTP basic (auth.json)",
      "HTTP basic (auth.json)",
      "Token in the URL",
      "Environment variables",
      "Environment variables",
    ],
  },
  npm: {
    "Set up the registry": [
      "Command",
      "_authToken (Bearer)",
      "_auth (Basic)",
      "Environment variables",
      "Environment variables",
    ],
  },
  cargo: { "Set up the registry": ["Files", "Files", "Environment variables"] },
  generic: { Download: ["curl", "sreg", "Environment variables"] },
  nuget: {
    "Set up the registry": [
      "nuget.config",
      "Command",
      "Environment variables",
      "Environment variables",
    ],
  },
  swift: { "Set up the registry": ["Command", "Environment variables"] },
  maven: {
    "Build tool": ["Maven", "Maven", "Gradle", "Environment variables", "Environment variables"],
  },
  oci: { Client: ["Docker", "Podman", "Kubernetes", "Helm", "ORAS", "Environment variables"] },
};

function groupsOf(snippets: { group?: string; variant?: string }[]): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const s of snippets) {
    if (s.group !== undefined) (out[s.group] ??= []).push(s.variant ?? "");
  }
  return out;
}

describe("client configuration snippets", () => {
  for (const [eco, adapter] of CLIENT_ADAPTERS) {
    it(`${eco}: describe every snippet and group the alternatives`, () => {
      const snippets = adapter.clientConfig(BASE, "shop:secret", [NAMES[eco]]);
      expect(snippets.length).toBeGreaterThan(0);
      for (const s of snippets) {
        expect(s.description, s.title).toMatch(/^[A-Z].+\.$/);
        expect(s.group === undefined, s.title).toBe(s.variant === undefined);
      }
      expect(groupsOf(snippets)).toEqual(GROUPS[eco]);
    });

    it(`${eco}: take the token from REGISTRY_TOKEN in the environment variant`, () => {
      const env = adapter
        .clientConfig(BASE, "shop:secret", [NAMES[eco]])
        .filter((s) => s.variant === "Environment variables");
      const text = env.map((s) => s.body).join("\n");
      if (eco === "cargo") expect(text).toContain("CARGO_REGISTRIES_SREG_TOKEN=shop:secret");
      else if (eco === "composer") expect(text).toContain("export COMPOSER_AUTH='{");
      else if (eco === "oci") expect(text).toContain('"${REGISTRY_TOKEN#*:}" | docker login');
      else
        expect(text).toMatch(
          /\$REGISTRY_TOKEN|\$\{REGISTRY_TOKEN\}|%REGISTRY_TOKEN%|env\.REGISTRY_TOKEN|getenv\("REGISTRY_TOKEN"\)/,
        );
    });
  }
});

describe("version snippets", () => {
  const VERSION = "1.2.3";
  /** A line each ecosystem's snippets for version 1.2.3 must contain. */
  const PINNED: Readonly<Record<Eco, string[]>> = {
    composer: ["composer require acme/sdk:1.2.3\n"],
    npm: ["npm install --save-exact @acme/sdk@1.2.3\n"],
    cargo: ["cargo add acme-core@=1.2.3 --registry sreg\n"],
    generic: [
      `REGISTRY_URL=${BASE} sreg generic get tools/cli 1.2.3 --out .\n`,
      'curl -fsSL -H "Authorization: Bearer $REGISTRY_TOKEN" -o <file>',
      `"${BASE}/generic/tools%2Fcli/1.2.3/<file>"`,
    ],
    nuget: ["dotnet add package Acme.Sdk --version 1.2.3 --source sreg\n"],
    swift: ['.package(id: "acme.networking", exact: "1.2.3"),\n'],
    maven: [
      "<groupId>com.acme</groupId>\n  <artifactId>sdk</artifactId>\n  <version>1.2.3</version>",
      'implementation("com.acme:sdk:1.2.3")\n',
    ],
    oci: ["docker pull packages.example.com/acme/api:1.2.3\n"],
  };

  for (const [eco, adapter] of CLIENT_ADAPTERS) {
    it(`${eco}: pin the version, with a description`, () => {
      const snippets = adapter.versionSnippets?.(`${BASE}/`, NAMES[eco], VERSION) ?? [];
      expect(snippets.length).toBeGreaterThan(0);
      for (const s of snippets) expect(s.description, s.title).toMatch(/^[A-Z].+\.$/);
      const text = snippets.map((s) => s.body).join("\n");
      for (const line of PINNED[eco]) expect(text).toContain(line);
      expect(text).not.toContain("secret");
    });
  }

  it("oci: fit the snippets to what the version is and how it can be found", () => {
    const digest = `sha256:${"ab".repeat(32)}`;
    const repository = "packages.example.com/acme/api";
    const bodies = (pin: Partial<VersionPin>, version = VERSION) =>
      ADAPTERS.oci
        .versionSnippets?.(BASE, "acme/api", version, false, undefined, {
          digest,
          yanked: false,
          kind: "image",
          content: "image",
          ...pin,
        })
        .map((s) => s.body);
    const byName = `docker pull ${repository}:1.2.3\n`;
    const byDigest = `docker pull ${repository}@${digest}\n`;
    const verify = `cosign verify --key cosign.pub ${repository}@${digest}\n`;
    expect(bodies({})).toEqual([byName, byDigest, verify]);
    expect(bodies({ yanked: true })).toEqual([byDigest, verify]);
    expect(bodies({ kind: "untagged" })).toEqual([byDigest, verify]);
    expect(bodies({ content: "artifact" })).toEqual([
      `oras pull ${repository}:1.2.3\n`,
      `oras pull ${repository}@${digest}\n`,
      verify,
    ]);
    // Helm writes the "+" of a chart version as "_" in a tag.
    expect(bodies({ content: "chart" }, "0.1.0_build.5")).toEqual([
      `helm pull oci://${repository} --version 0.1.0+build.5\n`,
      `helm pull oci://${repository}@${digest}\n`,
    ]);
    expect(bodies({ kind: "referrer" })).toEqual([
      `oras manifest fetch --pretty ${repository}@${digest}\n`,
    ]);
  });

  it("oci: sign in with the parts of the token, never on the command line of docker", () => {
    const [docker] = ADAPTERS.oci.clientConfig(BASE, "acme.shop:s3cret", []);
    expect(docker?.body).toBe(
      "printf '%s' 's3cret' | docker login packages.example.com --username acme.shop --password-stdin\n" +
        "docker pull packages.example.com/acme/api:<tag>\n",
    );
  });

  it("maven: offers Maven and Gradle as alternatives", () => {
    const snippets = ADAPTERS.maven.versionSnippets?.(BASE, "com.acme:sdk", VERSION) ?? [];
    expect(snippets.map((s) => [s.group, s.variant])).toEqual([
      ["Build tool", "Maven"],
      ["Build tool", "Gradle"],
    ]);
  });
});

describe("anonymous snippets of the public package pages", () => {
  const TOKEN = "shop:k7Qx2mN9pLw4vR8sT1bYc3dF6hJ0aZ5e";

  it.each((Object.keys(NAMES) as Eco[]).filter((eco) => eco !== "oci"))(
    "%s points at /public and carries no credential",
    (eco) => {
      const snippets = ADAPTERS[eco].clientConfig(BASE, null, [NAMES[eco]]);
      expect(snippets.length).toBeGreaterThan(0);
      const text = snippets.map((s) => s.body).join("\n");
      expect(text).toContain(`${BASE}/public`);
      // Every registry URL of a client configuration is the public entry point.
      for (const match of text.matchAll(/https:\/\/packages\.example\.com(\/[^\s"'<)]*)?/g)) {
        const path = match[1] ?? "";
        if (path === "") continue; // sreg's REGISTRY_URL is the registry itself.
        expect(path.startsWith("/public/"), `${eco}: ${match[0]}`).toBe(true);
      }
      expect(text).not.toMatch(
        /token|_auth|password|credentials|Authorization|http-basic|bearer|login/i,
      );
      const withToken = ADAPTERS[eco].clientConfig(BASE, TOKEN, [NAMES[eco]]);
      expect(withToken.map((s) => s.body).join("\n")).not.toContain(`${BASE}/public`);
    },
  );

  it("oci: has none under /public, and needs only the host on a host of its own", () => {
    const { clientConfig, versionSnippets } = ADAPTERS.oci;
    expect(clientConfig(BASE, null, ["acme/api"])).toEqual([]);
    expect(versionSnippets?.(BASE, "acme/api", "1.0.0", true)).toEqual([]);
    const text = clientConfig(BASE, null, ["acme/api"], "")
      .map((s) => s.body)
      .join("");
    expect(text).toContain("docker pull packages.example.com/acme/api:<tag>\n");
    expect(text).toContain("helm pull oci://packages.example.com/acme/api --version <version>\n");
    expect(text).not.toMatch(/login|password|token|\/public/i);
    expect(versionSnippets?.(BASE, "acme/api", "1.0.0", true, "")[0]?.body).toBe(
      "docker pull packages.example.com/acme/api:1.0.0\n",
    );
  });

  it("gives generic version snippets for the public feed without a token", () => {
    const [snippet] = ADAPTERS.generic.versionSnippets?.(BASE, "tools/cli", "1.0.0", true) ?? [];
    expect(snippet?.body).toContain(`REGISTRY_URL=${BASE} sreg generic get tools/cli 1.0.0`);
    expect(snippet?.body).toContain(`${BASE}/public/generic/tools%2Fcli/1.0.0/<file>`);
    expect(snippet?.body).not.toContain("REGISTRY_TOKEN");
  });
});

describe("confusion warnings", () => {
  const NAMED: Record<Exclude<Eco, "generic" | "oci">, string> = {
    composer: "acme",
    npm: "@acme",
    cargo: "acme-core",
    nuget: "Acme",
    swift: "acme",
    maven: "com.acme",
  };

  it.each(Object.keys(NAMED) as Exclude<Eco, "generic" | "oci">[])(
    "%s: names what to reserve, with and without packages",
    (eco) => {
      const warning = ADAPTERS[eco].confusionWarning?.([NAMES[eco], NAMES[eco]]);
      expect(warning).toMatch(/^[A-Z].+\.$/s);
      expect(warning).toContain(NAMED[eco]);
      expect(warning).not.toMatch(/[<>]/);
      expect(ADAPTERS[eco].confusionWarning?.([])).toMatch(/^[A-Z].+\.$/s);
    },
  );

  it("lists several names sorted and once", () => {
    expect(ADAPTERS.npm.confusionWarning?.(["@zed/a", "@acme/b", "@acme/c"])).toContain(
      "@acme and @zed",
    );
    expect(ADAPTERS.composer.confusionWarning?.(["b/x", "a/y", "a/z"])).toContain("a and b");
  });

  it("generic has none", () => {
    expect(ADAPTERS.generic.confusionWarning).toBeUndefined();
  });
});

describe("dependency confusion pinning", () => {
  /** The snippet sets a client sees: private, public and the first alternatives of each. */
  function views(eco: Eco): [string, Snippet[], string][] {
    const adapter = ADAPTERS[eco];
    const privateSnippets = adapter.clientConfig(BASE, "shop:secret", [NAMES[eco]]);
    const publicSnippets = adapter.clientConfig(BASE, null, [NAMES[eco]]);
    return [
      ["private", privateSnippets, "sreg"],
      ["public", publicSnippets, "sreg-public"],
      ["private first alternatives", firstAlternatives(privateSnippets), "sreg"],
      ["public first alternatives", firstAlternatives(publicSnippets), "sreg-public"],
    ];
  }

  const bodies = (snippets: Snippet[], filename: string): string[] =>
    snippets.filter((s) => s.filename === filename).map((s) => s.body);

  it("composer: every repository is canonical", () => {
    for (const [view, snippets] of views("composer")) {
      const files = bodies(snippets, "composer.json");
      if (!view.endsWith("alternatives")) expect(files.length, view).toBeGreaterThan(0);
      for (const body of files) {
        const repositories = (JSON.parse(body) as { repositories: { canonical?: boolean }[] })
          .repositories;
        expect(repositories.length, view).toBeGreaterThan(0);
        for (const repository of repositories) expect(repository.canonical, view).toBe(true);
      }
      for (const command of snippets.filter((s) => s.variant === "Command")) {
        expect(command.body, view).toContain('"canonical":true');
      }
    }
  });

  it("npm: only the scope is routed to the registry", () => {
    for (const [view, snippets] of views("npm")) {
      const text = snippets.map((s) => s.body).join("\n");
      expect(text, view).toMatch(/@acme:registry=|npm config set @acme:registry /);
      expect(text, view).not.toMatch(/^registry[ =]/m);
      expect(text, view).not.toContain("npm config set registry");
    }
  });

  it("cargo: dependencies and installs name the registry", () => {
    for (const [view, snippets, name] of views("cargo")) {
      const cargoToml = bodies(snippets, "Cargo.toml").join("\n");
      expect(cargoToml, view).toContain(`registry = "${name}"`);
      const install = bodies(snippets, "terminal").filter((b) => b.startsWith("cargo add"));
      for (const body of install) expect(body, view).toContain(`--registry ${name}`);
    }
  });

  it("nuget: nuget.config maps the id to the registry and comes first", () => {
    for (const [view, snippets, name] of views("nuget")) {
      const configs = bodies(snippets, "nuget.config");
      expect(configs.length, view).toBeGreaterThan(0);
      for (const body of configs) {
        expect(body, view).toContain("<packageSourceMapping>");
        expect(body, view).toContain(`<packageSource key="${name}">`);
        expect(body, view).toContain('<package pattern="Acme.Sdk" />');
        expect(body, view).toContain('<packageSource key="nuget.org">');
      }
    }
    for (const [view, snippets] of views("nuget").filter(([v]) => v.endsWith("alternatives"))) {
      expect(snippets[0]?.filename, view).toBe("nuget.config");
      expect(
        snippets.filter((s) => s.group !== undefined),
        view,
      ).toHaveLength(1);
    }
  });

  it("maven: Gradle takes the group exclusively from the registry", () => {
    for (const [view, snippets] of views("maven")) {
      const files = bodies(snippets, "build.gradle.kts");
      if (!view.endsWith("alternatives")) expect(files.length, view).toBeGreaterThan(0);
      for (const body of files) {
        expect(body, view).toContain("exclusiveContent");
        expect(body, view).toContain('includeGroup("com.acme")');
      }
    }
  });

  it("swift: the registry is only set for the scope", () => {
    for (const [view, snippets] of views("swift")) {
      const lines = snippets
        .flatMap((s) => s.body.split("\n"))
        .filter((l) => l.startsWith("swift package-registry set"));
      expect(lines.length, view).toBeGreaterThan(0);
      for (const line of lines) expect(line, view).toContain("--scope acme");
    }
  });
});
