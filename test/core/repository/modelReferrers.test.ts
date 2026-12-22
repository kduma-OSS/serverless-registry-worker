/**
 * Model checking of referrers: the limit per subject, and that a referrer is deleted with its
 * last owner and never before; see model.test.ts.
 */

import { describe, it, vi } from "vitest";
import { commitGeneration } from "../../../src/core/repository/commit";
import { collect } from "../../../src/core/repository/gc";
import { generationRef } from "../../../src/core/repository/keys";
import { deleteVersion } from "../../../src/core/repository/modify";
import type { RepoContext } from "../../../src/core/repository/state";
import type { Scenario } from "../../support/explore";
import type { Program } from "../../support/gate";
import {
  allows,
  catches,
  clean,
  commit,
  failure,
  gc,
  holds,
  NO_SINCE,
  OLD,
  P,
  Q,
  remove,
  ROOT_0,
  ROOT_1,
  ROOT_2,
  UNCONDITIONAL,
  upload,
} from "../../support/model";
import {
  blob,
  context,
  input,
  type InputOptions,
  invariant,
  patchState,
  publish,
  stateOf,
  UNLIMITED,
  uploadId,
} from "../../support/repository";

vi.setConfig({ testTimeout: 180_000 });

const PLATFORM = await blob("a platform manifest");
const SIGNATURE = await blob("a signature");
const SBOM = await blob("an sbom");
const S = uploadId("S", 47);

const of = (subject: { hex: string }): InputOptions => ({
  kind: "referrer",
  subject: `sha256:${subject.hex}`,
});
/** An index with one platform, which signatures refer to: the state does not know its digest. */
const INDEX: InputOptions = { manifests: 2 };

/** A delete as the API runs it: the version, then a collection for the referrers. */
const cascade =
  (actor: string, version: string): Program =>
  async (bucket) => {
    const c = context(bucket, actor);
    const { cascade: orphans } = await deleteVersion(c, { version, allows });
    if (orphans) await collect(c, UNLIMITED);
  };

describe("a referrer that is published while its only owner is deleted", () => {
  const scenario: Scenario = {
    setup: async (bucket) => {
      await publish(bucket, "1.0", OLD, [ROOT_0, PLATFORM], INDEX);
      await upload(bucket, P, [SIGNATURE]);
    },
    actors: {
      P: commit("P", () => input("sig", P, [SIGNATURE], of(PLATFORM))),
      D: cascade("D", "1.0"),
    },
    check: async (end) => {
      const result = failure(end.outcomes.P);
      const problems = await clean(end, { P }, [
        { uploadId: P, version: "sig", blobs: [SIGNATURE.hex] },
      ]);
      if (result !== "done" && result !== "forbidden") problems.push(`P: ${result}`);
      const { versions } = await stateOf(end.bucket);
      if (Object.keys(versions).length > 0) problems.push("a version is left");
      return problems;
    },
  };

  it("is refused, or deleted with it", () =>
    holds(scenario, { schedules: 10, pruned: 58, states: 158, longest: 34 }));

  it("control: unconditional state writes leave it behind", () =>
    catches(
      { ...scenario, check: (end) => invariant(end, { P }) },
      UNCONDITIONAL,
      /untracked|no manifest|is lost|no .* entry/,
    ));
});

describe("two referrers for the last free place of a subject", () => {
  /** The real limit is 16; this one is reached by the referrer of the setup and one more. */
  const limited = (c: RepoContext): RepoContext => {
    const { repository } = c.adapter;
    if (repository === undefined) throw new Error("The adapter has no repositories.");
    const limits = { ...repository.limits, referrers: 2 };
    return { ...c, adapter: { ...c.adapter, repository: { ...repository, limits } } };
  };
  const refer =
    (actor: string, version: string, id: string, root: typeof SBOM): Program =>
    (bucket) =>
      commitGeneration(limited(context(bucket, actor)), input(version, id, [root], of(ROOT_0)));
  const scenario: Scenario = {
    setup: async (bucket) => {
      await publish(bucket, "1.0", OLD, [ROOT_0]);
      await publish(bucket, "sig", S, [SIGNATURE], of(ROOT_0));
      await upload(bucket, P, [ROOT_1]);
      await upload(bucket, Q, [SBOM]);
    },
    actors: { P: refer("P", "a", P, ROOT_1), Q: refer("Q", "b", Q, SBOM) },
    check: async (end) => {
      const problems = await invariant(end, { P, Q });
      const results = [failure(end.outcomes.P), failure(end.outcomes.Q)].sort();
      if (results.join() !== "done,referrer_limit") problems.push(`results ${results.join()}`);
      return problems;
    },
  };

  it("one gets it", () => holds(scenario, { schedules: 6, pruned: 44, states: 79, longest: 17 }));

  it("control: unconditional state writes let both in", () =>
    catches(scenario, UNCONDITIONAL, /results done,done/));
});

describe("the delete of the last owner, which crashes, and the cron", () => {
  const scenario: Scenario = {
    setup: async (bucket) => {
      await publish(bucket, "1.0", OLD, [ROOT_0]);
      await publish(bucket, "sig", S, [SIGNATURE], of(ROOT_0));
    },
    actors: { D: cascade("D", "1.0"), G: gc("G") },
    crashable: ["D"],
    check: async (end) => {
      const { versions } = await stateOf(end.bucket);
      const deleted = versions["1.0"] === undefined;
      const problems = await clean(end, {});
      const left = Object.keys((await stateOf(end.bucket)).versions).length;
      if (left !== (deleted ? 0 : 2)) problems.push(`${left} versions are left`);
      return problems;
    },
  };

  it("deletes the referrer whenever the owner is deleted", () =>
    holds(scenario, { schedules: 5085, pruned: 17120, states: 29843, longest: 44 }));
});

describe("a new owner is published and the old one deleted, during a collection", () => {
  const scenario: Scenario = {
    setup: async (bucket) => {
      await publish(bucket, "1.1", OLD, [ROOT_1, PLATFORM], INDEX);
      const { gen } = await publish(bucket, "sig", S, [SIGNATURE], of(PLATFORM));
      // Nominated by the delete of another owner, earlier.
      await patchState(bucket, () => ({ candidates: { [generationRef("sig", gen)]: 1 } }));
      await upload(bucket, P, [ROOT_2, PLATFORM]);
    },
    actors: {
      // 1.0 sorts before 1.1, so a scan may have passed its place already.
      P: async (bucket) => {
        await commit("P", () => input("1.0", P, [ROOT_2, PLATFORM], INDEX))(bucket);
        await remove("D", "1.1")(bucket);
      },
      G: gc("G"),
    },
    check: async (end) => {
      const problems = await clean(end, { P }, [
        { uploadId: P, version: "1.0", blobs: [ROOT_2.hex, PLATFORM.hex] },
      ]);
      const { versions } = await stateOf(end.bucket);
      if (Object.keys(versions).sort().join() !== "1.0,sig") problems.push("a version is gone");
      return problems;
    },
  };

  it("keep the referrer", () =>
    holds(scenario, { schedules: 16, pruned: 164, states: 328, longest: 29 }));

  it("control: without `since` it is deleted", () =>
    catches(scenario, NO_SINCE, /a version is gone/));
});
