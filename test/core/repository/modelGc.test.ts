/**
 * Model checking of commits, deletes and tags against garbage collection and the recovery of
 * uploads; see model.test.ts. Every scenario also ends with a cron run long afterwards, which
 * must leave nothing but the state document and what the live versions consist of.
 */

import { describe, it, vi } from "vitest";
import { commitGeneration } from "../../../src/core/repository/commit";
import { type Budget, collect } from "../../../src/core/repository/gc";
import { uploadTime } from "../../../src/core/repository/keys";
import { deleteVersion } from "../../../src/core/repository/modify";
import type { Scenario } from "../../support/explore";
import { GatedActor } from "../../support/gate";
import {
  LAYER,
  ROOT_0,
  ROOT_1,
  ROOT_2,
  OLD,
  P,
  Q,
  allows,
  upload,
  commit,
  remove,
  REUSED,
  publishFirst,
  holds,
  catches,
  UNCONDITIONAL,
  ONE_GENERATION,
  failure,
  gc,
  cron,
  UPLOAD_P,
  ref,
  clean,
  NO_SWEPT,
  NO_SINCE,
} from "../../support/model";
import {
  context,
  damage,
  existing,
  input,
  LATER,
  leftovers,
  patchState,
  publish,
  putStaging,
  UNLIMITED,
  untracked,
  uploadId,
} from "../../support/repository";

/** The largest scenarios take 20 s on a developer's machine. */
vi.setConfig({ testTimeout: 180_000 });

describe("a slow commit whose uploads are candidates already, and collection", () => {
  const setup = async (bucket: R2Bucket) => {
    await publishFirst(bucket);
    await upload(bucket, P, [ROOT_1, LAYER]);
    await bucket.delete(`_staging/${P}/meta.json`);
    await patchState(bucket, () => ({
      candidates: { [ref(ROOT_1, P)]: 1, [ref(LAYER, P)]: 1, [ref(LAYER, OLD)]: 1 },
    }));
  };
  const P_COMMITS = commit("P", () => input("1.1", P, [ROOT_1, LAYER]));
  const scenario: Scenario = {
    setup,
    actors: { P: P_COMMITS, G: gc("G") },
    check: (end) => clean(end, { P }),
  };

  it("one run: the version is complete or not published", () =>
    holds(scenario, { schedules: 12, pruned: 89, states: 172, longest: 24 }));

  it("two runs, either of which may stall before its deletes", () =>
    holds(
      { ...scenario, actors: { ...scenario.actors, H: gc("H") } },
      { schedules: 280, pruned: 5041, states: 5256, longest: 31 },
    ));

  it("control: without `swept` a layer is lost", () => catches(scenario, NO_SWEPT, /is lost/));

  it("control: unconditional state writes lose a layer", () =>
    catches(
      { ...scenario, check: ({ bucket }) => damage(bucket) },
      UNCONDITIONAL,
      /is lost|is condemned/,
    ));
});

describe("two commits that share a blob, and collection", () => {
  const scenario: Scenario = {
    setup: async (bucket) => {
      await publishFirst(bucket);
      await upload(bucket, P, [ROOT_1]);
      await upload(bucket, Q, [ROOT_2, LAYER]);
      await patchState(bucket, () => ({ candidates: { [ref(LAYER, OLD)]: 1 } }));
    },
    actors: {
      P: commit("P", () => input("1.1", P, [ROOT_1, REUSED])),
      Q: commit("Q", () => input("1.2", Q, [ROOT_2, [LAYER, { ...REUSED[1], uploaded: true }]])),
      G: gc("G"),
    },
    check: async (end) => {
      const problems = await clean(end, { P, Q }, [
        { uploadId: P, version: "1.1", blobs: [ROOT_1.hex] },
        { uploadId: Q, version: "1.2", blobs: [ROOT_2.hex, LAYER.hex] },
      ]);
      for (const actor of ["P", "Q"]) {
        const result = failure(end.outcomes[actor]);
        if (result !== "done") problems.push(`${actor}: ${result}`);
      }
      return problems;
    },
  };

  it("both succeed", () =>
    holds(scenario, { schedules: 174, pruned: 1659, states: 2612, longest: 36 }));
});

describe("a commit that reuses a layer, the delete of its last holder, and collection", () => {
  const scenario: Scenario = {
    setup: async (bucket) => {
      await publishFirst(bucket);
      await upload(bucket, P, [ROOT_1]);
      // Another holder was deleted earlier.
      await patchState(bucket, () => ({ candidates: { [ref(LAYER, OLD)]: 1 } }));
    },
    actors: {
      P: commit("P", () => input("1.1", P, [ROOT_1, REUSED])),
      D: remove("D", "1.0"),
      G: gc("G"),
    },
    check: async (end) => {
      const problems = await clean(end, { P }, [
        { uploadId: P, version: "1.1", blobs: [ROOT_1.hex] },
      ]);
      const result = failure(end.outcomes.P);
      if (result !== "done" && result !== "upload_stale") problems.push(`P: ${result}`);
      return problems;
    },
  };

  it("keep the layer or refuse the commit", () =>
    holds(scenario, { schedules: 191, pruned: 5628, states: 5937, longest: 40 }));

  it("control: without `since` the layer is forgotten", () =>
    catches(scenario, NO_SINCE, /untracked blob|left over|is lost/));

  it("control: without `swept` the layer is lost", () => catches(scenario, NO_SWEPT, /is lost/));
});

describe("publish, share the layer, delete the first holder, during one collection", () => {
  const scenario: Scenario = {
    setup: async (bucket) => {
      await publish(bucket, "1.0", OLD, [ROOT_0]);
      await upload(bucket, P, [ROOT_1, LAYER]);
      await upload(bucket, Q, [ROOT_2]);
      // P is slow: its layer is a candidate that nothing refers to yet.
      await patchState(bucket, () => ({ candidates: { [ref(LAYER, P)]: 1 } }));
    },
    actors: {
      S: async (bucket) => {
        const c = context(bucket, "S");
        const live = await commitGeneration(c, input("1.1", P, [ROOT_1, LAYER]));
        const reused = { existing: existing({ ...live, version: "1.1" }, LAYER), uploaded: false };
        await commitGeneration(c, input("1.2", Q, [ROOT_2, [LAYER, reused]]));
        await deleteVersion(c, { version: "1.1", allows });
      },
      G: gc("G"),
    },
    check: async (end) => [
      ...(await damage(end.bucket)),
      ...(await untracked(end.bucket)),
      ...(await leftovers(end.bucket, [
        { uploadId: P, version: "1.1", blobs: [ROOT_1.hex, LAYER.hex] },
        { uploadId: Q, version: "1.2", blobs: [ROOT_2.hex] },
      ])),
    ],
  };

  it("keep the layer of the second", () =>
    holds(scenario, { schedules: 26, pruned: 290, states: 552, longest: 37 }));

  it("control: without `since` the second version loses its layer", () =>
    catches({ ...scenario, check: ({ bucket }) => damage(bucket) }, NO_SINCE, /1\.2: layer is/));
});

describe("a commit that crashed, its repetition, the cron", () => {
  const make = () => input("1.1", P, [ROOT_1, LAYER], { tags: ["edge"] });
  const setup = async (bucket: R2Bucket) => {
    await publishFirst(bucket);
    await upload(bucket, P, [ROOT_1, LAYER]);
  };

  /**
   * The commit got through `calls` calls before it crashed; the others start afterwards.
   * The first 3 calls only read, so a crash before them leaves the same bucket.
   */
  const crashedAfter = (calls: number): Scenario => ({
    setup: async (bucket) => {
      await setup(bucket);
      const actor = await GatedActor.start(bucket, commit("P", make));
      for (let i = 0; i < calls; i++) await actor.release();
      actor.crash();
    },
    actors: { C: cron("C", UPLOAD_P), R: commit("R", make) },
    check: (end) => clean(end, { R: P }),
  });

  it.each([
    [3, { schedules: 48, pruned: 705, states: 1120, longest: 35 }],
    [4, { schedules: 96, pruned: 1235, states: 2039, longest: 42 }],
    [5, { schedules: 96, pruned: 1235, states: 2039, longest: 42 }],
    [6, { schedules: 96, pruned: 1235, states: 2039, longest: 42 }],
    [7, { schedules: 96, pruned: 1235, states: 2039, longest: 42 }],
  ])("after %i of its 8 calls: nothing is lost and nothing is left", (calls, counts) =>
    holds(crashedAfter(calls), counts),
  );

  const slow: Scenario = {
    setup,
    actors: { P: commit("P", make), C: cron("C", UPLOAD_P) },
    check: (end) => clean(end, { P }),
  };

  it("or that is merely slow: it is published completely or withdrawn", () =>
    holds(slow, { schedules: 48, pruned: 705, states: 1120, longest: 35 }));

  // Two complete cron runs next to the commit hold as well, but take 192,258 states. Here the
  // second run finds no candidate past its grace period, so it only deletes what is condemned,
  // and every version has one file.
  it("or that is slow, with a second run that only sweeps, versions of one file", () =>
    holds(
      {
        setup: async (bucket) => {
          await publish(bucket, "1.0", OLD, [ROOT_0]);
          await upload(bucket, P, [ROOT_1]);
        },
        actors: {
          P: commit("P", () => input("1.1", P, [ROOT_1])),
          C: cron("C", { ...UPLOAD_P, blobs: [ROOT_1.hex] }),
          G: (bucket) => collect(context(bucket, "G", new Date(uploadTime(OLD))), UNLIMITED),
        },
        check: (end) => clean(end, { P }),
      },
      { schedules: 1072, pruned: 33025, states: 32101, longest: 39 },
    ));

  it("control: without `swept` the slow commit publishes a version without layers", () =>
    catches(slow, NO_SWEPT, /is lost|no manifest/));

  // The one thing the protocol cannot track: what a commit writes after its upload was recovered
  // and does not live to remove. COMMIT_WINDOW_MS keeps a commit from getting there.
  const outlived: Scenario = { ...slow, crashable: ["P"] };

  it("or that outlives its recovery and then crashes: only its manifest or entries are left", () =>
    holds(
      {
        ...outlived,
        check: async ({ bucket }) => [
          ...(await damage(bucket)),
          ...(await leftovers(bucket, [UPLOAD_P])).filter((p) => !p.includes(`${P}-P0000001`)),
        ],
      },
      { schedules: 192, pruned: 1457, states: 2016, longest: 35 },
    ));

  it("control: outliving the recovery does leave them", () =>
    catches(outlived, {}, /untracked generation|orphan entry/));
});

describe("delete 1.0, publish 1.0 again, and collection", () => {
  const scenario: Scenario = {
    setup: async (bucket) => {
      await publishFirst(bucket);
      await upload(bucket, P, [ROOT_1, LAYER]);
    },
    actors: {
      D: remove("D", "1.0"),
      P: commit("P", () => input("1.0", P, [ROOT_1, LAYER])),
      G: gc("G"),
    },
    // The delete's Worker may die, or stall for good, at any point.
    crashable: ["D"],
    check: (end) => clean(end, { P }, [{ ...UPLOAD_P, version: "1.0" }]),
  };

  it("leave exactly one complete generation", () =>
    holds(scenario, { schedules: 285, pruned: 6479, states: 5946, longest: 39 }));

  it("control: with one key per version collection removes the new manifest", () =>
    catches(
      { ...scenario, check: ({ bucket }) => damage(bucket) },
      ONE_GENERATION,
      /1\.0: no manifest/,
    ));
});

describe("a scan of one version per invocation, a publish and a delete", () => {
  /** Exhausted at every question: one page per call of `collect`. */
  const PAGE: Budget = { exhausted: () => true };
  const scenario: Scenario = {
    setup: async (bucket) => {
      await publish(bucket, "1.0", OLD, [LAYER]);
      await publish(bucket, "1.2", uploadId("B", 48), [ROOT_2]);
      await putStaging(bucket, P);
      await patchState(bucket, () => ({ candidates: { [ref(LAYER, OLD)]: 1 } }));
    },
    actors: {
      G: async (bucket) => {
        const c = context(bucket, "G", LATER);
        const outcomes: string[] = [];
        for (let i = 0; i < 4 && outcomes.at(-1) !== "done"; i++) {
          outcomes.push((await collect(c, PAGE, 1)).outcome);
        }
        return outcomes;
      },
      // 1.1 sorts between the versions: it appears before or behind the scan.
      P: commit("P", () => input("1.1", P, [REUSED])),
      D: remove("D", "1.0"),
    },
    check: (end) => clean(end, { P }, [{ uploadId: P, version: "1.1", blobs: [] }]),
  };

  it("never condemn a layer in use", () =>
    holds(scenario, { schedules: 675, pruned: 19899, states: 19857, longest: 51 }));

  it("control: without `since` the layer is forgotten or lost", () =>
    catches(scenario, NO_SINCE, /untracked blob|left over|is lost/));
});
