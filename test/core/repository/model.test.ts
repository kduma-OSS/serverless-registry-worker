/**
 * Model checking of the repository protocol: the real kernel functions, in every order in which
 * their R2 calls can take effect (test/support/explore.ts).
 *
 * The counts are asserted exactly. They change with every change of the protocol, which is the
 * point: a scenario that no longer explores what it did must not pass unnoticed.
 */

import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { commitGeneration, type CommitInput } from "../../../src/core/repository/commit";
import { generationOfKey } from "../../../src/core/repository/keys";
import { deleteVersion, removeTag, setTag } from "../../../src/core/repository/modify";
import type { LiveVersion } from "../../../src/core/repository/state";
import { type Exploration, explore, replay, type Scenario } from "../../support/explore";
import type { Program } from "../../support/gate";
import type { MemoryFaults } from "../../support/memoryBucket";
import {
  blob,
  type Blob,
  context,
  damage,
  existing,
  input,
  invariant,
  publish,
  putBlob,
  putStaging,
  STATE_KEY,
  stateOf,
  uploadId,
} from "../../support/repository";

const LAYER = await blob("the shared layer");
const ROOT_0 = await blob("manifest 1.0");
const ROOT_1 = await blob("manifest 1.1");
const ROOT_2 = await blob("manifest 1.2");

/** Old enough for garbage collection. */
const OLD = uploadId("A", 48);
const P = uploadId("P", 1);
const Q = uploadId("Q", 1);

const allows = () => true;

/** The upload step of a publish: the blobs and the staging record. */
async function upload(bucket: R2Bucket, id: string, blobs: readonly Blob[]): Promise<void> {
  await putStaging(bucket, id);
  for (const of of blobs) await putBlob(bucket, of, id);
}

/** An actor's commit; `make` runs in the actor, but must not use the bucket. */
const commit =
  (actor: string, make: () => CommitInput): Program =>
  (bucket) =>
    commitGeneration(context(bucket, actor), make());

const remove =
  (actor: string, version: string): Program =>
  (bucket) =>
    deleteVersion(context(bucket, actor), { version, allows });

/** 1.0 as the setup publishes it: its generation is the same in every run. */
const LIVE_0 = {
  version: "1.0",
  gen: `${OLD}-A0000001`,
} as LiveVersion & { version: string };

/** The layer of 1.0, reused without an upload. */
const REUSED: [Blob, { existing: ReturnType<typeof existing>; uploaded: false }] = [
  LAYER,
  { existing: existing(LIVE_0, LAYER), uploaded: false },
];

async function publishFirst(bucket: R2Bucket): Promise<void> {
  const live = await publish(bucket, "1.0", OLD, [ROOT_0, LAYER]);
  expect(live.gen).toBe(LIVE_0.gen);
}

type Counts = Pick<Exploration, "schedules" | "pruned" | "states" | "longest">;

/** Explores a scenario without a violation, and repeats its shortest schedule on R2. */
async function holds(scenario: Scenario, counts: Counts): Promise<void> {
  const result = await explore(scenario);
  expect(result.first).toBeNull();
  const { schedules, pruned, states, longest } = result;
  expect({ schedules, pruned, states, longest }).toEqual(counts);
  await clear(env.R2_BUCKET);
  expect((await replay(scenario, result.shortest, env.R2_BUCKET)).problems).toEqual([]);
}

async function clear(bucket: R2Bucket): Promise<void> {
  const { objects } = await bucket.list();
  if (objects.length > 0) await bucket.delete(objects.map((o) => o.key));
}

/** A defect of the store must lead to a violation: otherwise the scenario proves nothing. */
async function catches(scenario: Scenario, faults: MemoryFaults, problem: RegExp): Promise<void> {
  const { first } = await explore(scenario, { faults, stopAtFirst: true });
  expect(first?.problems.join("\n")).toMatch(problem);
}

const isState = (key: string) => key === STATE_KEY;
/** Any two writers of the state overwrite each other. */
const UNCONDITIONAL: MemoryFaults = { ignoreOnlyIf: isState };
/** All attempts to commit a version share one manifest key, as without generations. */
const ONE_GENERATION: MemoryFaults = {
  mapKey: (key) => {
    const gen = generationOfKey(key);
    return gen === null ? key : key.replace(gen, `${OLD}-00000000`);
  },
};

const failure = (outcome: { status: string; error?: unknown } | undefined) =>
  (outcome?.error as { code?: string } | undefined)?.code ?? outcome?.status;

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
