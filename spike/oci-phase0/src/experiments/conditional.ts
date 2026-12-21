/**
 * Conditional-write semantics of the R2 binding, reported raw.
 *
 * Per the Workers API reference, `put()` with a failed `onlyIf` precondition resolves to `null`
 * and stores nothing. The reference documents `etagMatches` / `etagDoesNotMatch` as plain
 * strings and does not mention a `*` wildcard, so create-if-absent is tried in two forms
 * (`R2Conditional` and conditional `Headers`) and each is reported as observed.
 */
import { errorMessage, putObject } from "../http";
import { type Experiment, intParam } from "./index";

type Raw = "object" | "null" | string;

async function attempt(put: () => Promise<R2Object | null>): Promise<Raw> {
  try {
    return (await put()) === null ? "null" : "object";
  } catch (e) {
    return `threw: ${errorMessage(e)}`;
  }
}

function tally(results: Raw[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const r of results) counts[r] = (counts[r] ?? 0) + 1;
  return counts;
}

export const conditional: Experiment = async (env, prefix, params) => {
  const n = intParam(params, "n", 8);
  const rounds = intParam(params, "rounds", 5);
  const bucket = env.BUCKET;

  // 1. N parallel updates conditional on the same etag: exactly one may win.
  const update: Record<string, number>[] = [];
  const key = `${prefix}doc`;
  let current = await putObject(bucket, key, JSON.stringify({ revision: 0 }));
  for (let round = 1; round <= rounds; round++) {
    const etag = current.etag;
    const results = await Promise.all(
      Array.from({ length: n }, (_, i) =>
        attempt(() =>
          bucket.put(key, JSON.stringify({ revision: round, writer: i }), {
            onlyIf: { etagMatches: etag },
          }),
        ),
      ),
    );
    update.push(tally(results));
    const after = await bucket.head(key);
    if (after === null) throw new Error("the document disappeared");
    current = after;
  }
  const updateOk = update.every((t) => t.object === 1 && t.null === n - 1);

  // 2. Create-if-absent, in each form the binding accepts.
  const forms: Record<string, () => R2PutOptions["onlyIf"]> = {
    'R2Conditional { etagDoesNotMatch: "*" }': () => ({ etagDoesNotMatch: "*" }),
    'Headers { "If-None-Match": "*" }': () => new Headers({ "If-None-Match": "*" }),
  };
  const create: Record<string, unknown> = {};
  const createWorks: string[] = [];
  let i = 0;
  for (const [form, onlyIf] of Object.entries(forms)) {
    const absent = `${prefix}create-${i++}`;
    const parallel = tally(
      await Promise.all(
        Array.from({ length: n }, (_, w) =>
          attempt(() => bucket.put(absent, `writer ${w}`, { onlyIf: onlyIf() })),
        ),
      ),
    );
    // A form that treats "*" as a literal etag would let this overwrite through.
    const onExisting = await attempt(() => bucket.put(absent, "late", { onlyIf: onlyIf() }));
    const works = parallel.object === 1 && parallel.null === n - 1 && onExisting === "null";
    if (works) createWorks.push(form);
    create[form] = { parallelOnAbsentKey: parallel, thenOnExistingKey: onExisting, works };
  }

  // 3. Edge cases that matter for a state document.
  const sameContent = await putObject(bucket, `${prefix}same`, "identical");
  const sameContentAgain = await putObject(bucket, `${prefix}same`, "identical");
  const edge = {
    etagMatchesOnMissingKey: await attempt(() =>
      bucket.put(`${prefix}missing`, "x", { onlyIf: { etagMatches: current.etag } }),
    ),
    staleEtagAfterUpdate: await attempt(() =>
      bucket.put(key, "stale", { onlyIf: { etagMatches: "0".repeat(32) } }),
    ),
    // True means the etag is a content hash: a state document must change on every write
    // (the `revision` counter) or two different histories are indistinguishable.
    rewritingIdenticalBytesKeepsEtag: sameContent.etag === sameContentAgain.etag,
  };

  const ok = updateOk && createWorks.length > 0;
  return {
    ok,
    summary:
      `etagMatches: ${updateOk ? "exactly one winner" : "NOT exactly one winner"} in ${rounds} rounds of ` +
      `${n} parallel puts (losers resolve to null); create-if-absent works with: ` +
      (createWorks.length > 0 ? createWorks.join(", ") : "NO tested form"),
    details: { n, rounds, updateRounds: update, createIfAbsent: create, edge },
  };
};
