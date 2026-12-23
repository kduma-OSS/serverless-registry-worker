/**
 * Model checking of the delete of a whole repository against commits, deletes, garbage
 * collection and other calls that delete the same repository; see model.test.ts.
 */

import { describe, expect, it, vi } from "vitest";
import { ensureState } from "../../../src/core/repository/availability";
import { commitGeneration, type CommitInput } from "../../../src/core/repository/commit";
import { beginPurge, continuePurge } from "../../../src/core/repository/purge";
import type { RunEnd, Scenario } from "../../support/explore";
import {
  catches,
  commit,
  failure,
  gc,
  holds,
  LAYER,
  P,
  publishFirst,
  Q,
  remove,
  REUSED,
  ROOT_1,
  ROOT_2,
  UNCONDITIONAL,
  upload,
  UPLOAD_P,
} from "../../support/model";
import {
  context,
  damage,
  input,
  invariant,
  LATER,
  leftovers,
  patchState,
  putBlob,
  stateOf,
  UNLIMITED,
} from "../../support/repository";

vi.setConfig({ testTimeout: 180_000 });

/** That of the state document which the publish of 1.0 creates. */
const EPOCH = "A0000002";

async function setup(bucket: R2Bucket): Promise<void> {
  await publishFirst(bucket);
  expect((await stateOf(bucket)).epoch).toBe(EPOCH);
  await upload(bucket, P, [ROOT_1, LAYER]);
}

/** A complete delete of the repository by one request. */
const purge = (actor: string) => async (bucket: R2Bucket) => {
  const c = context(bucket, actor);
  await beginPurge(c);
  await continuePurge(c, UNLIMITED);
};

/** The cron, which goes on with whatever delete is in progress. */
const resume = (actor: string) => (bucket: R2Bucket) =>
  continuePurge(context(bucket, actor), UNLIMITED);

const refusals = ["upload_stale", "rate_limited", "upload_incomplete", "version_exists"];

/**
 * Nothing but `versions` is left of the repository, and they are complete; the commit P either
 * was deleted with it or was refused.
 */
async function gone(end: RunEnd, versions: string[], commits: Record<string, string>) {
  const problems = await invariant(end, commits);
  const state = await stateOf(end.bucket);
  if (state.purge !== undefined) problems.push("the delete has not ended");
  if (Object.keys(state.versions).join() !== versions.join()) {
    problems.push(`live: ${Object.keys(state.versions).join()}`);
  }
  const late = failure(end.outcomes.P);
  if (late !== undefined && late !== "done" && !refusals.includes(late))
    problems.push(`P: ${late}`);
  const uploads = [UPLOAD_P, { uploadId: Q, version: "1.1", blobs: [ROOT_2.hex, LAYER.hex] }];
  return [...problems, ...(await leftovers(end.bucket, uploads))];
}

describe("the delete of a repository and a commit", () => {
  const scenario = (make: () => CommitInput): Scenario => ({
    setup,
    actors: { P: commit("P", make), X: purge("X") },
    check: (end) => gone(end, [], { P }),
  });

  it("with uploads of its own: nothing is left", () =>
    holds(
      scenario(() => input("1.1", P, [ROOT_1, LAYER], { epoch: EPOCH })),
      { schedules: 45, pruned: 724, states: 1222, longest: 43 },
    ));

  it("that reuses a layer: nothing is left", () =>
    holds(
      scenario(() => input("1.1", P, [ROOT_1, REUSED], { epoch: EPOCH })),
      { schedules: 45, pruned: 724, states: 1222, longest: 43 },
    ));

  it("control: with unconditional state writes a deleted version is back", () =>
    catches(
      scenario(() => input("1.1", P, [ROOT_1, LAYER], { epoch: EPOCH })),
      UNCONDITIONAL,
      /live|not ended|left over|is lost|no manifest/,
    ));
});

describe("a commit that is stalled while the repository is deleted and created again", () => {
  const scenario: Scenario = {
    setup,
    actors: {
      P: commit("P", () => input("1.1", P, [ROOT_1, LAYER], { epoch: EPOCH })),
      X: async (bucket) => {
        await purge("X")(bucket);
        const c = context(bucket, "Y");
        const epoch = await ensureState(c);
        await upload(bucket, Q, [ROOT_2, LAYER]);
        await commitGeneration(c, input("1.1", Q, [ROOT_2, LAYER], { epoch }));
      },
    },
    check: async (end) => {
      const problems = await gone(end, ["1.1"], { P, X: Q });
      if (failure(end.outcomes.X) !== "done") problems.push(`X: ${failure(end.outcomes.X)}`);
      const { digest } = (await stateOf(end.bucket)).versions["1.1"] ?? {};
      if (digest !== `sha256:${ROOT_2.hex}`) problems.push("the old upload was published");
      return problems;
    },
  };

  it("never appears in the new one", () =>
    holds(scenario, { schedules: 62, pruned: 1859, states: 2963, longest: 55 }));
});

describe("two calls that delete one repository, and an upload that comes late", () => {
  const scenario = (epoch: string | undefined): Scenario => ({
    // The delete has begun, and an earlier call has removed everything.
    setup: async (bucket) => {
      await ensureState(context(bucket, "E"));
      await patchState(bucket, () => ({ purge: { id: "p" } }));
      await upload(bucket, P, []);
    },
    actors: {
      X: resume("X"),
      C: resume("C"),
      // Its presigned URL still works, so the blob arrives at any time.
      P: async (bucket) => {
        await putBlob(bucket, ROOT_1, P);
        const late = input("1.1", P, [ROOT_1], epoch === undefined ? {} : { epoch });
        return commitGeneration(context(bucket, "P"), late);
      },
    },
    check: async ({ bucket, outcomes }) => {
      const problems = await damage(bucket);
      for (const actor of ["X", "C"]) {
        if (outcomes[actor]?.status !== "done") {
          problems.push(`${actor}: ${failure(outcomes[actor])}`);
        }
      }
      if (outcomes.P?.status === "done") problems.push("P was published");
      const uploads = [{ ...UPLOAD_P, blobs: [ROOT_1.hex] }];
      return [...problems, ...(await leftovers(bucket, uploads))];
    },
  });

  it("nothing is published that the slower call then damages", () =>
    holds(scenario("E0000001"), { schedules: 48, pruned: 907, states: 871, longest: 27 }));

  it("control: without the epoch of the upload it is", () =>
    catches({ ...scenario(undefined), check: ({ bucket }) => damage(bucket) }, {}, /is lost/));
});

describe("the delete of a repository, of one of its versions, and collection", () => {
  const scenario: Scenario = {
    setup: publishFirst,
    actors: { X: purge("X"), D: remove("D", "1.0"), G: gc("G") },
    check: async (end) => {
      const problems = await gone(end, [], {});
      const removed = failure(end.outcomes.D);
      if (!["done", "not_found", "rate_limited"].includes(removed ?? "")) {
        problems.push(`D: ${removed}`);
      }
      for (const actor of ["X", "G"]) {
        if (end.outcomes[actor]?.status !== "done") {
          problems.push(`${actor}: ${failure(end.outcomes[actor])}`);
        }
      }
      return problems;
    },
  };

  it("leave nothing", () =>
    holds(scenario, { schedules: 814, pruned: 26121, states: 26114, longest: 40 }));
});

describe("the delete of a repository that crashes", () => {
  const scenario: Scenario = {
    setup,
    actors: {
      X: purge("X"),
      P: commit("P", () => input("1.1", P, [ROOT_1, LAYER], { epoch: EPOCH })),
    },
    crashable: ["X"],
    check: async ({ bucket, outcomes }) => {
      // Before the mark nothing has happened; after it the cron finishes.
      if ((await stateOf(bucket)).purge === undefined && outcomes.X?.status === "crashed") {
        const problems = await damage(bucket);
        return [...problems, ...(await leftovers(bucket, [UPLOAD_P]))];
      }
      await continuePurge(context(bucket, "C", LATER), UNLIMITED);
      return gone({ bucket, outcomes }, [], { P });
    },
  };

  it("at any point: it has not begun, or the cron completes it", () =>
    holds(scenario, { schedules: 358, pruned: 1492, states: 2303, longest: 43 }));
});
