import { describe, expect, it } from "vitest";
import { emptyGrants, type Kind, type RoleGrants } from "../../src/core/auth";
import type { Grant } from "../../src/core/grants";
import { identityMayModify, mayModify } from "../../src/core/modify";

const env = { ECOSYSTEMS: undefined };
const grant = (versions: string, name = "acme/*"): Grant => ({
  eco: "composer",
  package: name,
  versions,
});
const op = (
  kind: "yank" | "unyank" | "delete" | "deprecate",
  version?: string,
  name = "acme/sdk",
) => ({
  op: kind,
  eco: "composer" as const,
  package: name,
  ...(version === undefined ? {} : { version }),
});
const grants = (extra: Partial<RoleGrants>): RoleGrants => ({ ...emptyGrants(), ...extra });

describe("mayModify", () => {
  it("lets an admin yank and delete anything, grants or not", () => {
    for (const kind of ["yank", "delete"] as const) {
      expect(mayModify(env, ["admin"], emptyGrants(), op(kind, "1.0.0"))).toBe(true);
    }
    expect(mayModify(env, ["admin"], emptyGrants(), op("delete"))).toBe(true);
  });

  it("needs the role of the operation and a grant of that role", () => {
    const g = grants({ yank: [grant("*")], delete: [grant("*", "other/*")] });
    expect(mayModify(env, ["yank"], g, op("yank", "1.0.0"))).toBe(true);
    expect(mayModify(env, ["yank"], g, op("delete", "1.0.0"))).toBe(false);
    expect(mayModify(env, ["delete"], g, op("yank", "1.0.0"))).toBe(false);
    expect(mayModify(env, ["delete"], g, op("delete", "1.0.0", "acme/sdk"))).toBe(false);
    expect(mayModify(env, ["delete"], g, op("delete", "1.0.0", "other/x"))).toBe(true);
  });

  it("lets the yank role and its grants unyank, and nothing else", () => {
    const g = grants({ yank: [grant("1.*")], delete: [grant("*")] });
    expect(mayModify(env, ["yank"], g, op("unyank", "1.2.0"))).toBe(true);
    expect(mayModify(env, ["yank"], g, op("unyank", "2.0.0"))).toBe(false);
    expect(mayModify(env, ["yank"], g, op("unyank", "1.2.0", "other/x"))).toBe(false);
    // Only the delete role: no unyank, whatever its grants say.
    expect(mayModify(env, ["delete"], g, op("unyank", "1.2.0"))).toBe(false);
    expect(mayModify(env, ["read"], g, op("unyank", "1.2.0"))).toBe(false);
    expect(mayModify(env, ["admin"], emptyGrants(), op("unyank", "1.2.0"))).toBe(true);
  });

  it("lets only the deprecate role and its grants deprecate", () => {
    const g = grants({ deprecate: [grant("1.*")], yank: [grant("*")] });
    expect(mayModify(env, ["deprecate"], g, op("deprecate", "1.2.0"))).toBe(true);
    expect(mayModify(env, ["deprecate"], g, op("deprecate", "2.0.0"))).toBe(false);
    expect(mayModify(env, ["deprecate"], g, op("yank", "1.2.0"))).toBe(false);
    expect(mayModify(env, ["deprecate"], g, op("unyank", "1.2.0"))).toBe(false);
    expect(mayModify(env, ["yank"], g, op("deprecate", "1.2.0"))).toBe(false);
    expect(mayModify(env, ["admin"], emptyGrants(), op("deprecate", "1.2.0"))).toBe(true);
  });

  it("ignores the grants of a role the secret may not use", () => {
    const roles: Kind[] = ["read"];
    const g = grants({ yank: [grant("*")] });
    expect(mayModify(env, roles, g, op("yank", "1.0.0"))).toBe(false);
  });

  it("honours version constraints, but deletes a whole package only with all versions", () => {
    const narrow = grants({ delete: [grant("1.*")] });
    expect(mayModify(env, ["delete"], narrow, op("delete", "1.2.0"))).toBe(true);
    expect(mayModify(env, ["delete"], narrow, op("delete", "2.0.0"))).toBe(false);
    expect(mayModify(env, ["delete"], narrow, op("delete"))).toBe(false);
    expect(mayModify(env, ["delete"], grants({ delete: [grant("*")] }), op("delete"))).toBe(true);
  });
});

describe("mayModify with the shared syntax", () => {
  it("covers a prerelease only when the expression names it", () => {
    const stable = grants({ yank: [grant("1.*")] });
    const pre = grants({ yank: [grant("1.* @pre")] });
    const channel = grants({ yank: [grant("1.2.0-beta.*")] });
    expect(mayModify(env, ["yank"], stable, op("yank", "1.2.0-beta.1"))).toBe(false);
    expect(mayModify(env, ["yank"], pre, op("yank", "1.2.0-beta.1"))).toBe(true);
    expect(mayModify(env, ["yank"], channel, op("yank", "1.2.0-beta.1"))).toBe(true);
    expect(mayModify(env, ["yank"], channel, op("yank", "1.2.0"))).toBe(false);
  });

  it("deletes a whole package only with a grant that is exactly `*`", () => {
    for (const versions of [">=0.0.0", ">=0.0.0 @pre", "0.* || 1.* || >=2.0.0", "1.* @pre"]) {
      expect([
        versions,
        mayModify(env, ["delete"], grants({ delete: [grant(versions)] }), op("delete")),
      ]).toEqual([versions, false]);
    }
    expect(mayModify(env, ["delete"], grants({ delete: [grant("*")] }), op("delete"))).toBe(true);
    expect(mayModify(env, ["delete"], grants({ delete: [grant(" ")] }), op("delete"))).toBe(true);
  });

  it("compares a raw NuGet version through its stored form, and Maven versions exactly", () => {
    const nuget = (versions: string) =>
      grants({ delete: [{ eco: "nuget", package: "Acme.*", versions }] });
    const nugetOp = (version: string) => ({
      op: "delete" as const,
      eco: "nuget" as const,
      package: "acme.core",
      version,
    });
    expect(mayModify(env, ["delete"], nuget("=1.0.0"), nugetOp("1.0"))).toBe(true);
    expect(mayModify(env, ["delete"], nuget("=1.0.0"), nugetOp("1.0.0.0"))).toBe(true);
    expect(mayModify(env, ["delete"], nuget("=1.0.0"), nugetOp("1.0.1"))).toBe(false);
    const maven = grants({ yank: [{ eco: "maven", package: "com.acme:sdk", versions: "=2.3.1" }] });
    const mavenOp = (version: string) => ({
      op: "yank" as const,
      eco: "maven" as const,
      package: "com.acme:sdk",
      version,
    });
    expect(mayModify(env, ["yank"], maven, mavenOp("2.3.1"))).toBe(true);
    expect(mayModify(env, ["yank"], maven, mavenOp("2.3.1.Final"))).toBe(false);
  });

  it("refuses an ecosystem that is not enabled", () => {
    const g = grants({ yank: [grant("*")] });
    expect(mayModify({ ECOSYSTEMS: "npm" }, ["yank"], g, op("yank", "1.0.0"))).toBe(false);
  });

  it("evaluates a whole-package delete without the ecosystem being enabled", () => {
    // As before 0.6.0: the handler answers 404 for a disabled ecosystem, not a 403 here.
    const npmOnly = { ECOSYSTEMS: "npm" };
    const star = grants({ delete: [grant("*")] });
    expect(mayModify(npmOnly, ["delete"], star, op("delete"))).toBe(true);
    expect(mayModify(npmOnly, ["delete"], grants({ delete: [grant("1.*")] }), op("delete"))).toBe(
      false,
    );
    expect(mayModify(npmOnly, ["delete"], star, op("delete", "1.0.0"))).toBe(false);
    expect(mayModify(npmOnly, ["delete"], star, { ...op("delete"), eco: "bogus" as never })).toBe(
      false,
    );
  });
});

describe("identityMayModify", () => {
  it("checks the current grants of a login token too (no `ops` short-circuit)", () => {
    const identity = {
      roles: ["yank"] as Kind[],
      grants: grants({ yank: [grant("2.*")] }),
      ops: [
        { op: "yank" as const, eco: "composer" as const, package: "acme/sdk", version: "1.0.0" },
      ],
    };
    expect(identityMayModify(env, identity, op("yank", "1.0.0"))).toBe(false);
    expect(identityMayModify(env, identity, op("yank", "2.0.0"))).toBe(true);
    // An admin token passes, whatever the grants say.
    expect(
      identityMayModify(
        env,
        { ...identity, roles: ["admin"], grants: emptyGrants() },
        op("yank", "1.0.0"),
      ),
    ).toBe(true);
  });

  const unyank = {
    op: "unyank" as const,
    eco: "composer" as const,
    package: "acme/lib",
    version: "2.0.0",
  };

  it("checks the current grants of an unyank login token, not only its approved operation", () => {
    const identity = (versions: string) => ({
      roles: ["yank"] as Kind[],
      grants: grants({ yank: [grant(versions)] }),
      ops: [unyank],
    });
    expect(identityMayModify(env, identity("1.*"), unyank)).toBe(false);
    expect(identityMayModify(env, identity("2.*"), unyank)).toBe(true);
  });

  it("checks a whole-package delete token against grants for all versions", () => {
    const identity = (versions: string) => ({
      roles: ["delete"] as Kind[],
      grants: grants({ delete: [grant(versions)] }),
      ops: [{ op: "delete" as const, eco: "composer" as const, package: "acme/lib" }],
    });
    const target = { op: "delete" as const, eco: "composer" as const, package: "acme/lib" };
    expect(identityMayModify(env, identity("1.*"), target)).toBe(false);
    expect(identityMayModify(env, identity("*"), target)).toBe(true);
  });

  it("lets a token carrying admin do anything", () => {
    const identity = { roles: ["admin"] as Kind[], grants: emptyGrants(), ops: [unyank] };
    expect(identityMayModify(env, identity, unyank)).toBe(true);
  });
});
