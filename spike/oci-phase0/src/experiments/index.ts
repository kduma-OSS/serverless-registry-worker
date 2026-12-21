/** Registry of the experiments behind `POST /x/experiments/<name>`. */
import { deleteKeys, listKeys } from "../admin";
import { type Env, errorMessage } from "../http";
import { commitGc } from "./commitGc";
import { conditional } from "./conditional";
import { presignCpu } from "./presignCpu";
import { rate } from "./rate";
import { settleCost } from "./settleCost";
import { twoPublishers } from "./twoPublishers";

export type Params = Record<string, unknown>;

/** What an experiment returns; the runner adds `name` and `ms`. */
export interface Outcome {
  /** True when the expected invariant held. */
  ok: boolean;
  summary: string;
  details: unknown;
}

/** An experiment works under its own scratch prefix `x/<name>/<random>/`. */
export type Experiment = (env: Env, prefix: string, params: Params) => Promise<Outcome>;

export function intParam(params: Params, name: string, fallback: number): number {
  const value = params[name];
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : fallback;
}

const experiments: Record<string, Experiment> = {
  conditional,
  rate,
  "commit-gc": commitGc,
  "two-publishers": twoPublishers,
  "presign-cpu": presignCpu,
  "settle-cost": settleCost,
};

export async function runExperiment(name: string, env: Env, params: Params): Promise<unknown> {
  const experiment = Object.hasOwn(experiments, name) ? experiments[name] : undefined;
  if (experiment === undefined) return null;
  const prefix = `x/${name}/${crypto.randomUUID()}/`;
  const started = Date.now();
  let outcome: Outcome;
  try {
    outcome = await experiment(env, prefix, params);
  } catch (e) {
    outcome = { ok: false, summary: `experiment threw: ${errorMessage(e)}`, details: null };
  }
  let cleanup: string | undefined;
  try {
    await deleteKeys(
      env.BUCKET,
      (await listKeys(env.BUCKET, prefix)).keys.map((k) => k.key),
    );
  } catch (e) {
    // Typically the subrequest limit; the scratch prefix can be removed with /x/delete.
    cleanup = `cleanup of ${prefix} failed: ${errorMessage(e)}`;
  }
  return { name, ...outcome, ms: Date.now() - started, ...(cleanup ? { cleanup } : {}) };
}
