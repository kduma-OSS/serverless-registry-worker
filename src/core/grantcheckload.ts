/**
 * The I/O edge of the grant analysis (`src/core/grantcheck.ts`, which stays pure): loads the
 * public grants, the dependency graphs and the yanked flags that {@link checkGrants} needs, for
 * `POST /api/v1/grants/check` (docs/api.md 6.31) and the Grants tab of a credential. It lives
 * next to the analysis, not in it, so the analysis keeps no R2 or KV import.
 */

import { enabledAdapters } from "../adapters/index";
import type { Eco } from "../adapters/types";
import type { Env } from "../env";
import { DependencyGraph } from "./closure";
import { checkGrants, type GrantCheck, type GrantCheckRequest } from "./grantcheck";
import { ownsManifest } from "./identity";
import { publicGrantsAnywhere } from "./public";
import { readManifest } from "./storage";

/**
 * Analyses one request per entry, in order. Reads the public grants once, and only when a
 * `read` request asks for `include_public` (at most two KV reads); loads one dependency graph
 * per enabled ecosystem that any request (or those public grants) names, once for all of them;
 * and reads at most `YANK_CHECK_BUDGET` manifests per request for the yanked flags.
 */
export async function runGrantChecks(
  env: Env,
  requests: readonly GrantCheckRequest[],
): Promise<GrantCheck[]> {
  const wantsPublic = requests.some((r) => r.role === "read" && r.includePublic);
  const publicGrants = wantsPublic ? await publicGrantsAnywhere(env) : [];
  const named = new Set<Eco>(publicGrants.map((g) => g.eco));
  for (const request of requests) for (const g of request.grants) named.add(g.eco);
  const adapters = enabledAdapters(env).filter((adapter) => named.has(adapter.eco));
  const graphs = new Map(
    await Promise.all(
      adapters.map(
        async (adapter) => [adapter.eco, await DependencyGraph.load(env, adapter)] as const,
      ),
    ),
  );
  // Graph keys are stored names; a manifest under a key another name shares is not its own.
  const isYanked = async (eco: Eco, name: string, version: string): Promise<boolean> => {
    const adapter = graphs.get(eco)?.adapter;
    const manifest = await readManifest(env, eco, name, version);
    return (
      adapter !== undefined &&
      manifest !== null &&
      ownsManifest(adapter, name, manifest, version) &&
      manifest.yanked
    );
  };
  return Promise.all(
    requests.map((request) =>
      checkGrants({
        role: request.role,
        grants: request.grants,
        publicGrants: request.role === "read" && request.includePublic ? publicGrants : [],
        graphs,
        isYanked,
      }),
    ),
  );
}
