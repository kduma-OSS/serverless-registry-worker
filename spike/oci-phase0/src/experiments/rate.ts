/** How fast one key takes conditional updates, alone and under contention. */
import { errorMessage, putObject, timings } from "../http";
import { type Experiment, intParam } from "./index";

export const rate: Experiment = async (env, prefix, params) => {
  const k = intParam(params, "k", 20);
  const p = Math.max(2, intParam(params, "p", 4));
  const bucket = env.BUCKET;
  const key = `${prefix}state.json`;
  const errors: { phase: string; update: number; message: string }[] = [];
  let etag = (await putObject(bucket, key, JSON.stringify({ revision: 0 }))).etag;
  let revision = 0;

  async function update(phase: string, writer: number): Promise<R2Object | null | "error"> {
    try {
      return await bucket.put(key, JSON.stringify({ revision: revision + 1, writer }), {
        onlyIf: { etagMatches: etag },
      });
    } catch (e) {
      errors.push({ phase, update: revision + 1, message: errorMessage(e) });
      return "error";
    }
  }

  // Phase 1: one writer, as fast as possible.
  const sequentialMs: number[] = [];
  let sequentialOk = 0;
  const sequentialStarted = Date.now();
  for (let i = 0; i < k; i++) {
    const started = Date.now();
    const result = await update("sequential", 0);
    sequentialMs.push(Date.now() - started);
    if (result !== null && result !== "error") {
      sequentialOk++;
      etag = result.etag;
      revision++;
    }
  }
  const sequentialTotal = Date.now() - sequentialStarted;

  // Phase 2: P contenders per update, all holding the current etag.
  const contendedMs: number[] = [];
  const winnersPerRound: number[] = [];
  const contendedStarted = Date.now();
  for (let i = 0; i < k; i++) {
    const started = Date.now();
    const results = await Promise.all(Array.from({ length: p }, (_, w) => update("contended", w)));
    contendedMs.push(Date.now() - started);
    const winners = results.filter((r): r is R2Object => r !== null && r !== "error");
    winnersPerRound.push(winners.length);
    const winner = winners[0];
    if (winner !== undefined) {
      etag = winner.etag;
      revision++;
    } else {
      // Nobody won (errors): re-read so the next round starts from the stored etag.
      etag = (await bucket.head(key))?.etag ?? etag;
    }
  }
  const contendedTotal = Date.now() - contendedStarted;
  const contendedOk = winnersPerRound.reduce((a, b) => a + b, 0);

  const perSecond = (count: number, ms: number): number | null =>
    ms > 0 ? Math.round((count / ms) * 10000) / 10 : null;
  const exactlyOne = winnersPerRound.every((w) => w === 1);
  const ok = errors.length === 0 && sequentialOk === k && exactlyOne;
  return {
    ok,
    summary:
      `sequential: ${sequentialOk}/${k} updates in ${sequentialTotal} ms; contended (${p} writers): ` +
      `${contendedOk}/${k} rounds won in ${contendedTotal} ms, ` +
      `${exactlyOne ? "one winner per round" : "NOT one winner per round"}; ${errors.length} errors`,
    details: {
      k,
      p,
      sequential: {
        successes: sequentialOk,
        totalMs: sequentialTotal,
        updatesPerSecond: perSecond(sequentialOk, sequentialTotal),
        ms: timings(sequentialMs),
      },
      contended: {
        successes: contendedOk,
        winnersPerRound,
        totalMs: contendedTotal,
        updatesPerSecond: perSecond(contendedOk, contendedTotal),
        ms: timings(contendedMs),
      },
      // Messages as thrown by the binding (a rate limit shows here, e.g. a 429 / code 10058).
      errors,
      note: "Date.now() only advances across I/O in Workers; every sample here spans an R2 call.",
    },
  };
};
