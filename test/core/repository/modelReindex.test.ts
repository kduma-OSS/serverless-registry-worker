/**
 * Model checking of reindex, recovery and the full scan against commits, deletes and garbage
 * collection; see model.test.ts.
 */

import { describe, expect, it, vi } from "vitest";
import { type ReindexCursor, reindexStep } from "../../../src/core/repository/reindex";
import { collect } from "../../../src/core/repository/gc";
import { type ScanCursor, scanStep } from "../../../src/core/repository/scan";
import type { Scenario } from "../../support/explore";
import type { Program } from "../../support/gate";
import { MemoryBucket } from "../../support/memoryBucket";
import {
  catches,
  clean,
  commit,
  failure,
  gc,
  holds,
  LAYER,
  LIVE_0,
  NO_SINCE,
  OLD,
  P,
  publishFirst,
  ref,
  remove,
  REUSED,
  ROOT_0,
  ROOT_1,
  ROOT_2,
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
  patchState,
  publish,
  STATE_KEY,
  stateOf,
  UNLIMITED,
  uploadId,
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
      { schedules: 356, pruned: 12513, states: 11738, longest: 31 },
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
      { schedules: 85, pruned: 2988, states: 2946, longest: 28 },
    ));
});

describe("a reindex after a restore that left a scan from after the backup", () => {
  const LAYER_REF = ref(LAYER, OLD);
  const scenario: Scenario = {
    setup: async (bucket) => {
      await publishFirst(bucket);
      await publish(bucket, "1.1", uploadId("B", 48), [ROOT_1]);
      await publish(bucket, "1.2", uploadId("C", 48), [ROOT_2]);
      await patchState(bucket, () => ({ candidates: { [LAYER_REF]: 1 } }));
      // 1.0, which needs the layer, was deleted after the backup, before the scan came by.
      const { epoch, revision: start } = await stateOf(bucket);
      const unreferenced = [LAYER_REF];
      const stale = { epoch, start, after: "1.0", unreferenced, unowned: [], links: [] };
      await bucket.put("oci/gc/acme__api.json", JSON.stringify(stale));
    },
    actors: {
      R: reindex("R"),
      // One page, so it goes on with the scan and stores it, before or after the reindex.
      G: (bucket) => collect(context(bucket, "G", LATER), { exhausted: () => true }, 1),
    },
    // Collects to the end, with the scan that is stored then.
    check: (end) => clean(end, {}),
  };

  it("and a collection that stores the scan again: the layer is kept", () =>
    holds(scenario, { schedules: 9, pruned: 199, states: 330, longest: 19 }));

  it("control: without `since` deleting the scan is not enough", () =>
    catches(scenario, NO_SINCE, /layer is lost/));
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
      { schedules: 708, pruned: 9379, states: 19490, longest: 52 },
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
      { schedules: 58, pruned: 648, states: 1441, longest: 43 },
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
