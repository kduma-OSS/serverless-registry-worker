/**
 * Who may yank, unyank or delete (docs/api.md 2.4, 6.8–6.10): an `admin` anything, a credential
 * with the `yank` (also for unyank) or `delete` role only what its grants of that role cover.
 */

import { getAdapter } from "../adapters/index";
import type { Env } from "../env";
import { opRole, type AdminOp, type Identity, type Kind, type RoleGrants } from "./auth";
import { coversAllVersions, isAllowed } from "./grants";

/**
 * Whether roles and grants allow one yank, unyank or delete. `admin` may do all of them anywhere.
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
 * Whether the caller of a yank, unyank or delete route may perform it. A login token (`ops`) was
 * checked against the grants when it was approved and against its operations by the router, so
 * it passes.
 */
export function identityMayModify(
  env: Pick<Env, "ECOSYSTEMS">,
  identity: Pick<Identity, "roles" | "grants" | "ops">,
  op: Pick<AdminOp, "op" | "eco" | "package" | "version">,
): boolean {
  return identity.ops !== undefined || mayModify(env, identity.roles, identity.grants, op);
}
