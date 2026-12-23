import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Identity } from "../../src/core/auth";
import { ValidationError } from "../../src/core/errors";
import {
  MAX_REPOSITORY_HOSTS,
  PUBLIC_REPOSITORIES_KEY,
  markPublic,
  normalizeHost,
  parseRepositoryBody,
  readPublicRepositories,
  repositoryForHost,
  repositoryIdentity,
  withPublicGrants,
  writePublicGrants,
  writePublicRepositories,
  type PublicRepository,
} from "../../src/core/public";
import { SLUG_RE } from "../../src/core/auth";

function refused(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(ValidationError);
    return (err as ValidationError).message;
  }
  throw new Error("expected a ValidationError");
}

const SDK: PublicRepository = {
  id: "acme-sdk",
  name: "Acme SDK",
  hosts: ["sdk.example.com"],
  grants: [{ eco: "npm", package: "@acme/sdk", versions: "*", transitive: false }],
  group_display: "off",
  migrationIssues: [],
};

describe("hosts", () => {
  it("are lower case, without a trailing dot, with a port only when given", () => {
    expect(normalizeHost(" Public.Example.COM. ")).toBe("public.example.com");
    expect(normalizeHost("localhost:8787")).toBe("localhost:8787");
    expect(normalizeHost("public.example.com:443")).toBe("public.example.com");
    expect(normalizeHost("bücher.example")).toBe("xn--bcher-kva.example");
    expect(normalizeHost("public.example.com:70000")).toBeNull();
    expect(normalizeHost("public.example.com/path")).toBeNull();
    expect(normalizeHost("user@public.example.com")).toBeNull();
    for (const bad of ["", "https://x.example", "a_b.example", "-a.example", "a..b", 5, "x/y"]) {
      expect(normalizeHost(bad), String(bad)).toBeNull();
    }
  });
});

describe("parseRepositoryBody", () => {
  const main = "registry.example.com";

  it("creates a repository with its id as the default name and no grants", () => {
    expect(parseRepositoryBody({ id: "docs", hosts: ["Docs.Example.com"] }, [], main)).toEqual({
      id: "docs",
      name: "docs",
      hosts: ["docs.example.com"],
      grants: [],
      group_display: "off",
      migrationIssues: [],
    });
  });

  it("sets how much of the package groups it shows, and keeps it when absent", () => {
    const body = { id: "docs", hosts: ["docs.example.com"] };
    expect(parseRepositoryBody({ ...body, group_display: "full" }, [], main).group_display).toBe(
      "full",
    );
    const current: PublicRepository = { ...SDK, group_display: "simplified" };
    expect(parseRepositoryBody({ name: "New" }, [current], main, current).group_display).toBe(
      "simplified",
    );
    for (const bad of ["on", true, null]) {
      expect(refused(() => parseRepositoryBody({ group_display: bad }, [SDK], main, SDK))).toBe(
        "`group_display` must be `off`, `full` or `simplified`.",
      );
    }
  });

  it("stores the display unless it is off, and reads an unknown one as off", async () => {
    await writePublicRepositories(env, [
      SDK,
      { ...SDK, id: "docs", hosts: ["docs.example.com"], group_display: "simplified" },
    ]);
    const text = (await env.AUTH.get(PUBLIC_REPOSITORIES_KEY)) ?? "";
    expect(text.match(/group_display/g)).toHaveLength(1);
    const read = await readPublicRepositories(env, { fresh: true });
    expect(read.map((r) => [r.id, r.group_display])).toEqual([
      ["acme-sdk", "off"],
      ["docs", "simplified"],
    ]);
    await env.AUTH.put(PUBLIC_REPOSITORIES_KEY, text.replace('"simplified"', '"everything"'));
    const odd = await readPublicRepositories(env, { fresh: true });
    expect(odd.map((r) => r.group_display)).toEqual(["off", "off"]);
    await writePublicRepositories(env, []);
  });

  it("validates the id, name, hosts and grants", () => {
    expect(
      refused(() => parseRepositoryBody({ id: "A", hosts: ["x.example"] }, [], main)),
    ).toContain("`id`");
    expect(refused(() => parseRepositoryBody({ id: "ab", hosts: [] }, [], main))).toContain(
      "hosts",
    );
    expect(
      refused(() => parseRepositoryBody({ id: "ab", hosts: ["no host"] }, [], main)),
    ).toContain("not a host");
    expect(refused(() => parseRepositoryBody({ id: "ab", hosts: [main] }, [], main))).toContain(
      "registry's own host",
    );
    expect(
      refused(() => parseRepositoryBody({ id: "ab", hosts: ["sdk.example.com"] }, [SDK], main)),
    ).toContain("acme-sdk");
    const many = Array.from({ length: MAX_REPOSITORY_HOSTS + 1 }, (_, i) => `h${i}.example`);
    expect(refused(() => parseRepositoryBody({ id: "ab", hosts: many }, [], main))).toContain(
      "at most",
    );
    expect(
      refused(() => parseRepositoryBody({ id: "ab", hosts: ["x.example"], name: "" }, [], main)),
    ).toContain("name");
    expect(
      refused(() => parseRepositoryBody({ id: "ab", hosts: ["x.example"], extra: 1 }, [], main)),
    ).toContain("extra");
    expect(() =>
      parseRepositoryBody({ id: "ab", hosts: ["x.example"], grants: [{ eco: "x" }] }, [], main),
    ).toThrow(ValidationError);
  });

  it("changes only what a PATCH names, keeps the id and lets a repository keep its hosts", () => {
    const patched = parseRepositoryBody({ name: "SDK" }, [SDK], main, SDK);
    expect(patched).toEqual({ ...SDK, name: "SDK" });
    expect(parseRepositoryBody({ hosts: ["sdk.example.com"] }, [SDK], main, SDK).hosts).toEqual([
      "sdk.example.com",
    ]);
    expect(refused(() => parseRepositoryBody({ id: "other" }, [SDK], main, SDK))).toContain(
      "cannot be changed",
    );
    const grants = parseRepositoryBody(
      { grants: [{ eco: "npm", package: "@acme/x" }] },
      [],
      main,
      SDK,
    );
    expect(grants.grants).toEqual([
      { eco: "npm", package: "@acme/x", versions: "*", transitive: false },
    ]);
  });
});

describe("stored repositories", () => {
  it("round-trip sorted by id and find a repository by host", async () => {
    const docs = { ...SDK, id: "docs", hosts: ["docs.example.com"] };
    await writePublicRepositories(env, [SDK, docs]);
    const read = await readPublicRepositories(env, { fresh: true });
    expect(read.map((r) => r.id)).toEqual(["acme-sdk", "docs"]);
    expect(repositoryForHost(read, "DOCS.example.com")?.id).toBe("docs");
    expect(repositoryForHost(read, "other.example.com")).toBeNull();
  });

  it("drops what does not validate and serves a host claimed twice by the first one stored only", async () => {
    await env.AUTH.put(
      PUBLIC_REPOSITORIES_KEY,
      JSON.stringify({
        repositories: [
          { id: "bb", hosts: ["same.example"], grants: [] },
          { id: "aa", hosts: ["same.example", "a.example"], grants: [{ eco: "nope" }] },
          { id: "Not A Slug", hosts: ["x.example"] },
        ],
      }),
    );
    const read = await readPublicRepositories(env, { fresh: true });
    expect(read).toEqual([
      { ...SDK, id: "aa", name: "aa", hosts: ["a.example"], grants: [] },
      { ...SDK, id: "bb", name: "bb", hosts: ["same.example"], grants: [] },
    ]);
  });

  it("each read with an identity of their own", () => {
    const identity = repositoryIdentity(SDK);
    expect(identity.grants.read).toEqual(SDK.grants);
    expect(SLUG_RE.test(identity.project)).toBe(false);
    expect(identity.project).not.toBe(repositoryIdentity({ ...SDK, id: "docs" }).project);
  });
});

describe("include_public", () => {
  it("adds the grants of every public repository too", async () => {
    await writePublicGrants(env, [{ eco: "cargo", package: "acme-open", versions: "*" }]);
    await writePublicRepositories(env, [SDK]);
    const own = [{ eco: "cargo" as const, package: "acme-own", versions: "*", transitive: true }];
    const identity: Identity = {
      project: "x",
      roles: ["read"],
      grants: { read: own, publish: [], yank: [], delete: [], deprecate: [] },
      record: {
        project: "x",
        roles: ["read"],
        auth: [],
        grants: { read: own, publish: [], yank: [], delete: [], deprecate: [] },
        migrationIssues: [],
        include_public: true,
      },
      entryId: "e",
    };
    const reading = await withPublicGrants(env, identity);
    expect(reading.grants.read.map((g) => g.package)).toEqual([
      "acme-own",
      "acme-open",
      "@acme/sdk",
    ]);
  });
});

describe("the public badge", () => {
  it("marks the packages of a public repository too", async () => {
    await writePublicGrants(env, []);
    await writePublicRepositories(env, [SDK]);
    const [marked] = await markPublic(env, [
      { eco: "npm" as const, name: "@acme/sdk", versions: [{ version: "1.0.0" }] },
    ]);
    expect(marked?.public).toBe(true);
    expect(marked?.publicIn).toEqual(["Acme SDK"]);
  });
});
