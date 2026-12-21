// Pins the documented procedure: keeping the 0.5.0 transitive set needs both steps.
import { env } from "cloudflare:test";
import { expect, it } from "vitest";
import { ADAPTERS } from "../../src/adapters/index";
import { accessFor } from "../../src/core/closure";
import { publicIdentity } from "../../src/core/public";
import { depsGraphKey } from "../../src/core/storage";
import { satisfiesNuGetRange } from "../fixtures/v050/nuget-version";

it("preserves the previous dependency set only when both steps are taken", async () => {
  const a = "1.0.0-9007199254740992";
  const b = "1.0.0-9007199254740993";
  const graph = { sdk: { "1.0.0": { dep: "(" + a + ",)" } }, dep: { [b]: {}, "1.0.0": {} } };
  await env.R2_BUCKET.put(depsGraphKey("nuget"), JSON.stringify(graph));
  const visible = async (transitive: boolean, pin: boolean, legacy = false) => {
    const base = { eco: "nuget" as const, package: "sdk", versions: "*", transitive };
    const explicit = { ...base, package: "dep", versions: "=1.0.0", transitive: false };
    const identity = publicIdentity(pin ? [base, explicit] : [base]);
    const adapter = legacy ? { ...ADAPTERS.nuget, satisfies: satisfiesNuGetRange } : ADAPTERS.nuget;
    const access = await accessFor(env, identity, "nuget", adapter, { fresh: true });
    return Object.keys(graph.dep)
      .filter((v) => access.allows("dep", v))
      .sort();
  };
  const before = await visible(true, false, true);
  expect(before).toEqual(["1.0.0"]);
  expect(await visible(true, false)).toEqual(["1.0.0", b]);
  expect(await visible(false, false)).toEqual([]);
  expect(await visible(true, true)).toEqual(["1.0.0", b]);
  expect(await visible(false, true)).toEqual(before);
});
