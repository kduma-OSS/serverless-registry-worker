/**
 * Model checking of reindex, recovery and the full scan against commits, deletes and garbage
 * collection; see model.test.ts.
 */

import { describe, expect, it, vi } from "vitest";
import { type ReindexCursor, reindexStep } from "../../../src/core/repository/reindex";
import { type ScanCursor, scanStep } from "../../../src/core/repository/scan";
import type { Scenario } from "../../support/explore";
import type { Program } from "../../support/gate";
import { MemoryBucket } from "../../support/memoryBucket";
import {
  clean,
  commit,
  failure,
  gc,
  holds,
  LIVE_0,
  P,
  publishFirst,
  remove,
  REUSED,
  ROOT_0,
  ROOT_1,
  upload,
  UPLOAD_P,
} from "../../support/model";
import {
  context,
  damage,
  input,
  keysOf,
  LATER,
  leftovers,
  STATE_KEY,
  stateOf,
  UNLIMITED,
} from "../../support/repository";

vi.setConfig({ testTimeout: 180_000 });

const EPOCH = "A0000002";

const reindex =
  (actor: string): Program =>
  async (bucket) => {
    const c = context(bucket, actor);
    let next: ReindexCursor | null = null;
    do ({ next } = await reindexStep(c, next, UNLIMITED));
    while (next !== null);
  };

const scan =
  (actor: string): Program =>
  async (bucket) => {
    const c = context(bucket, actor, LATER);
    let next: ScanCursor | null = null;
    do ({ next } = await scanStep(c, next, { dryRun: false, budget: UNLIMITED }));
    while (next !== null);
  };

async function setup(bucket: R2Bucket): Promise<void> {
  await publishFirst(bucket);
  await upload(bucket, P, [ROOT_1]);
}

describe("a reindex", () => {
  it("and a delete and collection: no entry of the deleted version is left", () =>
    holds(
      {
        setup: publishFirst,
        actors: { R: reindex("R"), D: remove("D", "1.0"), G: gc("G") },
        check: (end) => clean(end, {}),
      },
      { schedules: 49, pruned: 2188, states: 2037, longest: 25 },
    ));

  it("and a commit that shares a layer, and a delete", () =>
    holds(
      {
        setup,
        actors: {
          R: reindex("R"),
          P: commit("P", () => input("1.1", P, [ROOT_1, REUSED])),
          D: remove("D", "1.0"),
        },
        check: (end) => clean(end, { P }, [UPLOAD_P]),
      },
      { schedules: 36, pruned: 1131, states: 1129, longest: 25 },
    ));
});

describe("the full scan", () => {
  it("and a slow commit, then a delete of the version it shares a layer with", () =>
    holds(
      {
        setup,
        actors: {
          S: scan("S"),
          P: async (bucket) => {
            await commit("P", () => input("1.1", P, [ROOT_1, REUSED]))(bucket);
            await remove("D", "1.0")(bucket);
          },
        },
        check: (end) => clean(end, { P }, [UPLOAD_P]),
      },
      { schedules: 708, pruned: 9316, states: 19410, longest: 51 },
    ));

  it("and a delete, with an entry and a blob whose manifest is lost", () =>
    holds(
      {
        setup: async (bucket) => {
          await publishFirst(bucket);
          // As left by the delete of a version whose manifest was damaged.
          const { gen } = LIVE_0;
          await bucket.put(`oci/index/acme__api/digests/${ROOT_1.hex}/0.9/${gen}`, "");
          await bucket.put(`oci/blobs/acme__api/sha256/${ROOT_1.hex}/${gen.slice(0, 26)}`, "x");
        },
        actors: { S: scan("S"), D: remove("D", "1.0") },
        check: (end) => clean(end, {}),
      },
      { schedules: 58, pruned: 639, states: 1425, longest: 42 },
    ));
});

describe("the recovery of a lost state document and a commit that was running", () => {
  const scenario: Scenario = {
    setup,
    actors: {
      P: commit("P", () => input("1.1", P, [ROOT_1, REUSED], { epoch: EPOCH })),
      R: async (bucket) => {
        await bucket.delete(STATE_KEY);
        await reindex("R")(bucket);
      },
    },
    check: async ({ bucket, outcomes }) => {
      const problems = await damage(bucket);
      const { versions } = await stateOf(bucket);
      if (versions["1.0"]?.digest !== `sha256:${ROOT_0.hex}`) problems.push("1.0 is gone");
      const late = failure(outcomes.P) ?? "";
      if (!["done", "repository_unavailable", "upload_stale"].includes(late)) {
        problems.push(`P: ${late}`);
      }
      if (late === "done" && (await keysOf(bucket, "oci/pkg/acme__api/1.1/")).length === 0) {
        problems.push("P has no manifest");
      }
      if (outcomes.R?.status !== "done") problems.push(`R: ${failure(outcomes.R)}`);
      return [...problems, ...(await leftovers(bucket, [UPLOAD_P]))];
    },
  };

  it("adopts what is complete, and that stays complete", () =>
    holds(scenario, { schedules: 9, pruned: 122, states: 209, longest: 23 }));

  it("begins in the epoch of the first publish", async () => {
    const bucket = new MemoryBucket();
    await publishFirst(bucket);
    expect((await stateOf(bucket)).epoch).toBe(EPOCH);
  });
});
