/**
 * Model checking of the repository protocol: the real kernel functions, in every order in which
 * their R2 calls can take effect (test/support/explore.ts).
 *
 * The counts are asserted exactly. They change with every change of the protocol, which is the
 * point: a scenario that no longer explores what it did must not pass unnoticed.
 */

import { describe, it } from "vitest";
import { removeTag, setTag } from "../../../src/core/repository/modify";
import type { Scenario } from "../../support/explore";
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
} from "../../support/model";
import {
  context,
  damage,
  input,
  invariant,
  publish,
  stateOf,
  uploadId,
} from "../../support/repository";

describe("two commits that share a blob", () => {
  const scenario: Scenario = {
    setup: async (bucket) => {
      await publishFirst(bucket);
      await upload(bucket, P, [ROOT_1]);
      await upload(bucket, Q, [ROOT_2, LAYER]);
    },
    actors: {
      P: commit("P", () => input("1.1", P, [ROOT_1, REUSED])),
      // Q proved with an upload of its own that it has the layer, which it then does not need.
      Q: commit("Q", () =>
        input("1.2", Q, [ROOT_2, [LAYER, { ...REUSED[1], uploaded: true }]], { tags: ["edge"] }),
      ),
    },
    check: async (end) => {
      const problems = await invariant(end, { P, Q });
      const { versions } = await stateOf(end.bucket);
      if (Object.keys(versions).length !== 3) problems.push("a commit is missing");
      return problems;
    },
  };

  it("both succeed", () => holds(scenario, { schedules: 6, pruned: 59, states: 106, longest: 18 }));

  it("control: unconditional state writes lose one of them", () =>
    catches(scenario, UNCONDITIONAL, /a commit is missing/));
});

describe("a commit that reuses a layer while its last holder is deleted", () => {
  const scenario: Scenario = {
    setup: async (bucket) => {
      await publishFirst(bucket);
      await upload(bucket, P, [ROOT_1]);
    },
    actors: {
      P: commit("P", () => input("1.1", P, [ROOT_1, REUSED])),
      D: remove("D", "1.0"),
    },
    check: (end) => invariant(end, { P }),
  };

  it("keeps the layer or refuses the commit", () =>
    holds(scenario, { schedules: 5, pruned: 44, states: 82, longest: 15 }));
});

describe("a commit that crashes", () => {
  const scenario: Scenario = {
    setup: async (bucket) => {
      await publishFirst(bucket);
      await upload(bucket, P, [ROOT_1, LAYER]);
    },
    actors: {
      P: commit("P", () => input("1.1", P, [ROOT_1, LAYER])),
      // The client repeats the request.
      R: commit("R", () => input("1.1", P, [ROOT_1, LAYER])),
    },
    crashable: ["P"],
    check: async (end) => {
      const problems = await invariant(end, { P, R: P });
      if (end.outcomes.R?.status !== "done") problems.push(`R: ${failure(end.outcomes.R)}`);
      return problems;
    },
  };

  it("at any point, or races its own repetition: the repetition succeeds", () =>
    holds(scenario, { schedules: 19, pruned: 123, states: 173, longest: 19 }));
});

describe("tag, delete and untag", () => {
  const scenario: Scenario = {
    setup: async (bucket) => {
      await publish(bucket, "1.0", OLD, [ROOT_0], { tags: ["stable"] });
      await publish(bucket, "1.1", uploadId("B", 48), [ROOT_1]);
    },
    actors: {
      T: (bucket) =>
        setTag(context(bucket, "T"), {
          tag: "stable",
          version: "1.1",
          digest: `sha256:${ROOT_1.hex}`,
          allows,
        }),
      D: remove("D", "1.1"),
      U: (bucket) => removeTag(context(bucket, "U"), { tag: "stable", allows }),
    },
    check: async (end) => {
      const { T, D, U } = end.outcomes;
      const problems = await invariant(end, {});
      const { tags, versions } = await stateOf(end.bucket);
      const holder = tags.stable?.version;
      // Whoever takes the last tag away says since when the version has none.
      const isTagged = Object.values(tags).some(({ version }) => version === "1.0");
      if ((versions["1.0"]?.released === undefined) !== isTagged) {
        problems.push(`1.0 is ${isTagged ? "" : "not "}tagged but says otherwise`);
      }
      if (D?.status !== "done" || versions["1.1"] !== undefined) problems.push("1.1 is live");
      if (U?.status === "done" && holder === "1.0") problems.push("the removed tag is back");
      if (U?.status !== "done" && failure(U) !== "not_found") problems.push("untag failed");
      if (T?.status !== "done" && failure(T) !== "not_found") problems.push("tag failed");
      // Tag and delete never refuse each other's result: only a delete removes the moved tag.
      if (T?.status === "done" && holder !== undefined) problems.push(`stable is ${holder}`);
      return problems;
    },
  };

  it("leave no tag without its version, and a removed tag stays removed", () =>
    holds(scenario, { schedules: 40, pruned: 218, states: 435, longest: 15 }));

  it("control: unconditional state writes bring something back", () =>
    catches(scenario, UNCONDITIONAL, /live|back|stable is/));
});

describe("delete 1.0 and publish 1.0 again", () => {
  const scenario: Scenario = {
    setup: async (bucket) => {
      await publishFirst(bucket);
      await upload(bucket, P, [ROOT_1, LAYER]);
    },
    actors: {
      D: remove("D", "1.0"),
      P: commit("P", () => input("1.0", P, [ROOT_1, LAYER])),
    },
    check: async (end) => {
      const problems = await invariant(end, { P });
      const { D, P: again } = end.outcomes;
      if (D?.status !== "done") problems.push("the delete failed");
      if (again?.status !== "done" && failure(again) !== "version_exists") {
        problems.push(`the publish failed: ${failure(again)}`);
      }
      return problems;
    },
  };

  it("a stalled delete never touches the new version", () =>
    holds(scenario, { schedules: 2, pruned: 18, states: 36, longest: 13 }));

  it("control: with one key per version it does", () =>
    catches(
      { ...scenario, check: ({ bucket }) => damage(bucket) },
      ONE_GENERATION,
      /1\.0: no manifest/,
    ));
});

describe("two commits of one version", () => {
  const scenario: Scenario = {
    setup: async (bucket) => {
      await publishFirst(bucket);
      await upload(bucket, P, [ROOT_1, LAYER]);
      await upload(bucket, Q, [ROOT_2, LAYER]);
    },
    actors: {
      P: commit("P", () => input("1.1", P, [ROOT_1, LAYER], { tags: ["edge"] })),
      Q: commit("Q", () => input("1.1", Q, [ROOT_2, LAYER], { tags: ["edge"] })),
    },
    check: async (end) => {
      const problems = await invariant(end, { P, Q });
      const results = [failure(end.outcomes.P), failure(end.outcomes.Q)].sort();
      if (results.join() !== "done,version_exists") problems.push(`results ${results.join()}`);
      return problems;
    },
  };

  it("publish exactly one, complete", () =>
    holds(scenario, { schedules: 6, pruned: 59, states: 96, longest: 19 }));

  it("control: unconditional state writes let both succeed", () =>
    catches(scenario, UNCONDITIONAL, /results done,done/));

  it("control: with one key per version the loser removes the winner's manifest", () =>
    catches(
      { ...scenario, check: ({ bucket }) => damage(bucket) },
      ONE_GENERATION,
      /1\.1: (no manifest|the manifest of another attempt)/,
    ));
});
