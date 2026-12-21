/**
 * Cost of a settle that rebuilds a repository index from V version manifests: one list, V reads,
 * one index write. Shows where the subrequest limit of the plan stops it.
 */
import { errorMessage } from "../http";
import { type Experiment, intParam } from "./index";

const WRITE_BATCH = 25;

interface Row {
  v: number;
  written: number;
  ok: boolean;
  stoppedAt?: string;
  error?: string;
  settle?: { listCalls: number; reads: number; writes: number; ms: number; indexBytes: number };
  seedMs?: number;
}

export const settleCost: Experiment = async (env, prefix, params) => {
  const sizes = Array.isArray(params.sizes)
    ? params.sizes.filter((s): s is number => Number.isInteger(s) && s > 0)
    : typeof params.v === "number"
      ? [intParam(params, "v", 200)]
      : [50, 200, 1000];
  const bucket = env.BUCKET;
  const rows: Row[] = [];
  let operations = 0;

  for (const v of sizes) {
    const dir = `${prefix}${v}/`;
    const row: Row = { v, written: 0, ok: false };
    rows.push(row);
    let stage = "seed";
    try {
      // Seed: V manifest-like documents (not part of the settle cost).
      const seedStarted = Date.now();
      for (let i = 0; i < v; i += WRITE_BATCH) {
        const batch = Array.from({ length: Math.min(WRITE_BATCH, v - i) }, (_, j) => {
          const n = i + j;
          const doc = {
            version: `1.0.${n}`,
            kind: "image",
            digest: `sha256:${n.toString(16).padStart(64, "0")}`,
            mediaType: "application/vnd.oci.image.index.v1+json",
            files: Array.from({ length: 8 }, (_, f) => ({
              name: `sha256-${(n * 8 + f).toString(16).padStart(64, "0")}`,
              role: f === 0 ? "manifest" : f === 1 ? "config" : "layer",
              size: 1000 + f,
            })),
          };
          return bucket.put(
            `${dir}manifests/${String(n).padStart(6, "0")}.json`,
            JSON.stringify(doc),
          );
        });
        operations += batch.length;
        await Promise.all(batch);
        row.written += batch.length;
      }
      row.seedMs = Date.now() - seedStarted;

      // Settle: list, read every manifest, build and write one index.
      stage = "list";
      const started = Date.now();
      const keys: string[] = [];
      let listCalls = 0;
      let cursor: string | undefined;
      do {
        const page = await bucket.list({ prefix: `${dir}manifests/`, cursor });
        listCalls++;
        operations++;
        keys.push(...page.objects.map((o) => o.key));
        cursor = page.truncated ? page.cursor : undefined;
      } while (cursor !== undefined);

      stage = "read";
      const versions: Record<string, unknown> = {};
      const blobs: Record<string, string[]> = {};
      let reads = 0;
      for (let i = 0; i < keys.length; i += WRITE_BATCH) {
        const docs = await Promise.all(
          keys.slice(i, i + WRITE_BATCH).map(async (key) => {
            operations++;
            const object = await bucket.get(key);
            if (object === null) throw new Error(`manifest ${key} disappeared`);
            return object.json<{ version: string; digest: string; files: { name: string }[] }>();
          }),
        );
        reads += docs.length;
        for (const doc of docs) {
          versions[doc.version] = { digest: doc.digest };
          for (const file of doc.files) (blobs[file.name] ??= []).push(doc.version);
        }
      }

      stage = "write index";
      const index = JSON.stringify({ versions, blobs });
      operations++;
      await bucket.put(`${dir}index.json`, index);
      row.settle = {
        listCalls,
        reads,
        writes: 1,
        ms: Date.now() - started,
        indexBytes: index.length,
      };
      row.ok = reads === v;
    } catch (e) {
      row.stoppedAt = stage;
      row.error = errorMessage(e);
      break; // The request's budget is gone; larger sizes cannot do better.
    }
  }

  const ok = rows.length === sizes.length && rows.every((r) => r.ok);
  const done = rows
    .filter((r) => r.settle)
    .map((r) => `V=${r.v}: ${r.settle?.reads} reads, ${r.settle?.ms} ms`);
  const failed = rows.find((r) => !r.ok);
  return {
    ok,
    summary:
      (done.length > 0 ? done.join("; ") : "no size completed") +
      (failed ? `; stopped at V=${failed.v} during ${failed.stoppedAt}: ${failed.error}` : "") +
      (rows.length < sizes.length
        ? `; sizes not attempted: ${sizes.slice(rows.length).join(", ")}`
        : ""),
    details: {
      sizes,
      rows,
      r2OperationsInThisRequest: operations,
      note:
        "Every size runs in the same request, so the subrequest limit is shared: seeding V " +
        "objects costs V operations before the settle starts. Run one size per request " +
        '({"v": 1000}) to measure a settle alone; a settle of V versions needs V + 2 operations.',
    },
  };
};
