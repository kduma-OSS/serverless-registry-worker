/**
 * Who may yank, unyank, delete or deprecate (docs/api.md 2.4, 6.8–6.10): an `admin` anything, a
 * credential with the `yank` (also for unyank), `delete` or `deprecate` role only what its grants of
 * that role cover.
 */

import { getAdapter } from "../adapters/index";
import type { Env } from "../env";
import { opRole, type AdminOp, type Identity, type Kind, type RoleGrants } from "./auth";
import { coversAllVersions, isAllowed } from "./grants";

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
  const list = grants[role];
  if (op.version === undefined) return coversAllVersions(list, op.eco, op.package);
  const adapter = getAdapter(env, op.eco);
  return adapter !== null && isAllowed(list, op.eco, op.package, op.version, adapter.satisfies);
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
