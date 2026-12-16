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
    const g = grants({ yank: [grant("^1.0")], delete: [grant("*")] });
    expect(mayModify(env, ["yank"], g, op("unyank", "1.2.0"))).toBe(true);
    expect(mayModify(env, ["yank"], g, op("unyank", "2.0.0"))).toBe(false);
    expect(mayModify(env, ["yank"], g, op("unyank", "1.2.0", "other/x"))).toBe(false);
    // Only the delete role: no unyank, whatever its grants say.
    expect(mayModify(env, ["delete"], g, op("unyank", "1.2.0"))).toBe(false);
    expect(mayModify(env, ["read"], g, op("unyank", "1.2.0"))).toBe(false);
    expect(mayModify(env, ["admin"], emptyGrants(), op("unyank", "1.2.0"))).toBe(true);
  });

  it("lets only the deprecate role and its grants deprecate", () => {
    const g = grants({ deprecate: [grant("^1.0")], yank: [grant("*")] });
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
    const narrow = grants({ delete: [grant("^1.0")] });
    expect(mayModify(env, ["delete"], narrow, op("delete", "1.2.0"))).toBe(true);
    expect(mayModify(env, ["delete"], narrow, op("delete", "2.0.0"))).toBe(false);
    expect(mayModify(env, ["delete"], narrow, op("delete"))).toBe(false);
    expect(mayModify(env, ["delete"], grants({ delete: [grant("*")] }), op("delete"))).toBe(true);
  });
});

describe("identityMayModify", () => {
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
    expect(identityMayModify(env, identity("1.x"), unyank)).toBe(false);
    expect(identityMayModify(env, identity("2.x"), unyank)).toBe(true);
  });

  it("checks a whole-package delete token against grants for all versions", () => {
    const identity = (versions: string) => ({
      roles: ["delete"] as Kind[],
      grants: grants({ delete: [grant(versions)] }),
      ops: [{ op: "delete" as const, eco: "composer" as const, package: "acme/lib" }],
    });
    const target = { op: "delete" as const, eco: "composer" as const, package: "acme/lib" };
    expect(identityMayModify(env, identity("1.x"), target)).toBe(false);
    expect(identityMayModify(env, identity("*"), target)).toBe(true);
  });

  it("lets a token carrying admin do anything", () => {
    const identity = { roles: ["admin"] as Kind[], grants: emptyGrants(), ops: [unyank] };
    expect(identityMayModify(env, identity, unyank)).toBe(true);
  });
});
