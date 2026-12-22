/** Actors, checks and defects shared by the model tests of `src/core/repository/`. */

import { env } from "cloudflare:workers";
import { expect } from "vitest";
import { commitGeneration, type CommitInput } from "../../src/core/repository/commit";
import { collect } from "../../src/core/repository/gc";
import { generationOfKey } from "../../src/core/repository/keys";
import { deleteVersion } from "../../src/core/repository/modify";
import type { StaleUpload } from "../../src/core/repository/recover";
import type { LiveVersion } from "../../src/core/repository/state";
import { type Exploration, explore, replay, type RunEnd, type Scenario } from "./explore";
import type { Program } from "./gate";
import type { MemoryFaults } from "./memoryBucket";
import {
  blob,
  type Blob,
  context,
  existing,
  invariant,
  LATER,
  leftovers,
  publish,
  putBlob,
  putStaging,
  recoverStaged,
  STATE_KEY,
  UNLIMITED,
  uploadId,
} from "./repository";

export const LAYER = await blob("the shared layer");
export const ROOT_0 = await blob("manifest 1.0");
export const ROOT_1 = await blob("manifest 1.1");
export const ROOT_2 = await blob("manifest 1.2");

/** Old enough for garbage collection. */
export const OLD = uploadId("A", 48);
export const P = uploadId("P", 1);
export const Q = uploadId("Q", 1);

export const allows = () => true;

/** The upload step of a publish: the blobs and the staging record. */
export async function upload(bucket: R2Bucket, id: string, blobs: readonly Blob[]): Promise<void> {
  await putStaging(bucket, id);
  for (const of of blobs) await putBlob(bucket, of, id);
}

/** An actor's commit; `make` runs in the actor, but must not use the bucket. */
export const commit =
  (actor: string, make: () => CommitInput): Program =>
  (bucket) =>
    commitGeneration(context(bucket, actor), make());

export const remove =
  (actor: string, version: string): Program =>
  (bucket) =>
    deleteVersion(context(bucket, actor), { version, allows });

/** 1.0 as the setup publishes it: its generation is the same in every run. */
export const LIVE_0 = {
  version: "1.0",
  gen: `${OLD}-A0000001`,
} as LiveVersion & { version: string };

/** The layer of 1.0, reused without an upload. */
export const REUSED: [Blob, { existing: ReturnType<typeof existing>; uploaded: false }] = [
  LAYER,
  { existing: existing(LIVE_0, LAYER), uploaded: false },
];

export async function publishFirst(bucket: R2Bucket): Promise<void> {
  const live = await publish(bucket, "1.0", OLD, [ROOT_0, LAYER]);
  expect(live.gen).toBe(LIVE_0.gen);
}

export type Counts = Pick<Exploration, "schedules" | "pruned" | "states" | "longest">;

/** Explores a scenario without a violation, and repeats its shortest schedule on R2. */
export async function holds(scenario: Scenario, counts: Counts): Promise<void> {
  const result = await explore(scenario);
  expect(result.first).toBeNull();
  const { schedules, pruned, states, longest } = result;
  expect({ schedules, pruned, states, longest }).toEqual(counts);
  await clear(env.R2_BUCKET);
  expect((await replay(scenario, result.shortest, env.R2_BUCKET)).problems).toEqual([]);
}

export async function clear(bucket: R2Bucket): Promise<void> {
  const { objects } = await bucket.list();
  if (objects.length > 0) await bucket.delete(objects.map((o) => o.key));
}

/** A defect of the store must lead to a violation: otherwise the scenario proves nothing. */
export async function catches(
  scenario: Scenario,
  faults: MemoryFaults,
  problem: RegExp,
): Promise<void> {
  const { first } = await explore(scenario, { faults, stopAtFirst: true });
  expect(first?.problems.join("\n")).toMatch(problem);
}

export const isState = (key: string) => key === STATE_KEY;
/** Any two writers of the state overwrite each other. */
export const UNCONDITIONAL: MemoryFaults = { ignoreOnlyIf: isState };
/** All attempts to commit a version share one manifest key, as without generations. */
export const ONE_GENERATION: MemoryFaults = {
  mapKey: (key) => {
    const gen = generationOfKey(key);
    return gen === null ? key : key.replace(gen, `${OLD}-00000000`);
  },
};

export const failure = (outcome: { status: string; error?: unknown } | undefined) =>
  (outcome?.error as { code?: string } | undefined)?.code ?? outcome?.status;

/** One collection run, at a time when every upload here is past its grace period. */
export const gc =
  (actor: string): Program =>
  (bucket) =>
    collect(context(bucket, actor, LATER), UNLIMITED);

/** One cron run: recovers the upload, removes its staging record, collects. */
export const cron =
  (actor: string, upload: StaleUpload): Program =>
  async (bucket) => {
    const c = context(bucket, actor, LATER);
    await recoverStaged(c, upload);
    return collect(c, UNLIMITED);
  };

export const UPLOAD_P: StaleUpload = {
  uploadId: P,
  version: "1.1",
  blobs: [ROOT_1.hex, LAYER.hex],
};

export const ref = (of: Blob, id: string) => `sha256/${of.hex}/${id}`;

/** Common invariant, and nothing is left over once the cron has run long afterwards. */
export async function clean(
  end: RunEnd,
  commits: Readonly<Record<string, string>>,
  uploads: readonly StaleUpload[] = [],
): Promise<string[]> {
  const problems = await invariant(end, commits);
  for (const [actor, outcome] of Object.entries(end.outcomes)) {
    // Collection and deletes never fail, whatever happens at the same time.
    if (!Object.hasOwn(commits, actor) && outcome.status === "failed") {
      problems.push(`${actor}: ${String(outcome.error)}`);
    }
  }
  return [...problems, ...(await leftovers(end.bucket, uploads))];
}

/** `swept` never moves: a commit cannot tell that something was collected meanwhile. */
export const NO_SWEPT: MemoryFaults = {
  rewriteRead: (key, text) => (isState(key) ? text.replace(/"swept":\d+/, '"swept":0') : text),
};
/** Candidates look as if they had always been candidates. */
export const NO_SINCE: MemoryFaults = {
  rewriteRead: (key, text) => {
    if (!isState(key)) return text;
    const state = JSON.parse(text) as { candidates: Record<string, number> };
    for (const candidate of Object.keys(state.candidates)) state.candidates[candidate] = 0;
    return JSON.stringify(state);
  },
};
