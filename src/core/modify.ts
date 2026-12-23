/**
 * Who may yank, unyank, delete or deprecate (docs/api.md 2.4, 6.8–6.10): an `admin` anything, a
 * credential with the `yank` (also for unyank), `delete` or `deprecate` role only what its grants of
 * that role cover.
 */

import { ADAPTERS, getAdapter } from "../adapters/index";
import { isEco } from "../adapters/types";
import type { Env } from "../env";
import { opRole, type AdminOp, type Identity, type Kind, type RoleGrants } from "./auth";
import { compileGrants } from "./grants";

/**
 * Whether roles and grants allow one yank, unyank, delete or deprecate. `admin` may do all of them anywhere.
 * Otherwise the role of the operation (`opRole`: `yank` for an unyank) is needed and one of its
 * grants must cover the version; deleting a whole package (`version` absent) needs a grant for
 * all versions (`versions: *`).
 */
export function mayModify(
  env: Pick<Env, "ECOSYSTEMS">,
  roles: readonly Kind[],
  grants: RoleGrants,
  op: Pick<AdminOp, "op" | "eco" | "package" | "version">,
): boolean {
  if (roles.includes("admin")) return true;
  const role = opRole(op.op);
  if (!roles.includes(role)) return false;
  // Grant evaluation does not depend on the ecosystem being enabled, so a whole-package delete is
  // decided by the grants alone (the handler answers 404 for a disabled ecosystem, as before).
  // A version still needs an enabled ecosystem, as before.
  if (op.version === undefined) {
    return isEco(op.eco) && compileGrants(grants[role], ADAPTERS[op.eco]).coversAll(op.package);
  }
  const adapter = getAdapter(env, op.eco);
  if (adapter === null) return false;
  // `op.version` may be raw (a path segment): the exact `=` form compares stored identities.
  return compileGrants(grants[role], adapter).allows(op.package, op.version);
}

/**
 * Whether the caller of a yank, unyank, delete or deprecate route may perform it. Every caller, login tokens
 * included, is checked against the credential's current roles and grants on each request: a token
 * approved earlier stops working when an administrator narrows the grants afterwards. The router
 * separately limits a login token to its approved operations. A token carrying `admin` may do
 * anything.
 */
export function identityMayModify(
  env: Pick<Env, "ECOSYSTEMS">,
  identity: Pick<Identity, "roles" | "grants">,
  op: Pick<AdminOp, "op" | "eco" | "package" | "version">,
): boolean {
  return mayModify(env, identity.roles, identity.grants, op);
}
