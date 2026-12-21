/**
 * `commit-gc`: every interleaving of one commit and one GC run over the same object.
 *
 * The scheduler is deterministic: a schedule is a string such as `CGGCC…`, each letter letting
 * the commit or the GC run take exactly one step (see protocol.ts). All schedules are enumerated
 * by depth-first search on the in-memory store, the invariant is checked after each, and then
 * schedules are replayed step by step on the real R2 binding, where the trace and the verdict
 * must equal the model's. R2 replays are paged (`from`, `limit`) because every R2 call counts
 * against the subrequest limit of one request.
 */
import { type Experiment, intParam } from "./index";
import {
  type CommitActor,
  type CommitMode,
  type GcActor,
  type GcMode,
  checkInvariant,
  newCommit,
  newGc,
  setup,
  stepCommit,
  stepGc,
} from "./protocol";
import { MemoryStore, R2Store, type Store } from "./store";

interface Variant {
  commit: CommitMode;
  gc: GcMode;
  /** Broken on purpose: the harness must find a violation, or a green result means nothing. */
  negativeControl: boolean;
  description: string;
}

const VARIANTS: Record<string, Variant> = {
  plan: {
    commit: "plan",
    gc: "plan",
    negativeControl: false,
    description:
      "The protocol as worded in the plan: on a state conflict the commit re-reads the state " +
      "and retries when nothing it references is in `condemned`.",
  },
  "plan+reverify": {
    commit: "reverify",
    gc: "plan",
    negativeControl: false,
    description:
      "The plan, and after each conflict the commit also checks again (head) that its objects " +
      "exist before it retries the state write.",
  },
  "broken:gc-unconditional-delete": {
    commit: "reverify",
    gc: "unconditional-delete",
    negativeControl: true,
    description: "GC deletes unreferenced candidates without the conditional condemn write.",
  },
  "broken:gc-manifests-before-state": {
    commit: "reverify",
    gc: "manifests-before-state",
    negativeControl: true,
    description: "GC reads the manifests first and the state document second.",
  },
};

interface Run {
  schedule: string;
  trace: string[];
  problems: string[];
  commit: string;
  gc: string;
}

/** No schedule of one commit and one GC run comes near this; it guards against a livelock. */
const MAX_STEPS = 60;

async function finish(
  store: Store,
  schedule: string,
  trace: string[],
  c: CommitActor,
  g: GcActor,
): Promise<Run> {
  return {
    schedule,
    trace,
    problems: await checkInvariant(store, c),
    commit: c.result ?? "unfinished",
    gc: g.result ?? "unfinished",
  };
}

/** Every schedule of a variant, on the in-memory store. */
async function enumerate(variant: Variant): Promise<Run[]> {
  const runs: Run[] = [];
  const root = new MemoryStore();
  await setup(root);

  async function explore(
    store: MemoryStore,
    c: CommitActor,
    g: GcActor,
    schedule: string,
    trace: string[],
  ): Promise<void> {
    if (c.pc === "done" && g.pc === "done") {
      runs.push(await finish(store, schedule, trace, c, g));
      return;
    }
    if (schedule.length >= MAX_STEPS) throw new Error(`schedule ${schedule} does not terminate`);
    if (c.pc !== "done") {
      const s = store.clone();
      const next = structuredClone(c);
      const label = await stepCommit(s, next);
      await explore(s, next, structuredClone(g), schedule + "C", [...trace, `C: ${label}`]);
    }
    if (g.pc !== "done") {
      const s = store.clone();
      const next = structuredClone(g);
      const label = await stepGc(s, next);
      await explore(s, structuredClone(c), next, schedule + "G", [...trace, `G: ${label}`]);
    }
  }

  await explore(root, newCommit(variant.commit), newGc(variant.gc), "", []);
  return runs;
}

/** Replays one schedule on any store. */
async function replay(store: Store, variant: Variant, schedule: string): Promise<Run> {
  await setup(store);
  const c = newCommit(variant.commit);
  const g = newGc(variant.gc);
  const trace: string[] = [];
  for (const actor of schedule) {
    trace.push(actor === "C" ? `C: ${await stepCommit(store, c)}` : `G: ${await stepGc(store, g)}`);
  }
  return finish(store, schedule, trace, c, g);
}

/** Was the GC run stalled between its condemn write and its delete while the commit moved? */
function stall(run: Run): { stalled: boolean; resumedAfterCommitFinished: boolean } {
  const condemn = run.trace.findIndex((t) => t.startsWith("G: condemn: ok"));
  const del = run.trace.findIndex((t, i) => i > condemn && t.startsWith("G: delete"));
  if (condemn < 0 || del < 0) return { stalled: false, resumedAfterCommitFinished: false };
  const between = run.trace.slice(condemn, del).some((t) => t.startsWith("C: "));
  const after = run.trace.slice(del).some((t) => t.startsWith("C: "));
  return { stalled: between, resumedAfterCommitFinished: between && !after };
}

function count<T>(items: T[], key: (item: T) => string): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const item of items) counts[key(item)] = (counts[key(item)] ?? 0) + 1;
  return counts;
}

function summarize(variant: Variant, runs: Run[]) {
  const violations = runs.filter((r) => r.problems.length > 0);
  // The shortest violating schedule is the easiest one to read.
  const shortest = [...violations].sort((a, b) => a.schedule.length - b.schedule.length);
  const stalls = runs.map(stall);
  return {
    description: variant.description,
    commit: variant.commit,
    gc: variant.gc,
    schedules: runs.length,
    longestSchedule: Math.max(...runs.map((r) => r.schedule.length)),
    gcStalledBetweenCondemnAndDelete: stalls.filter((s) => s.stalled).length,
    gcResumedDeleteAfterCommitFinished: stalls.filter((s) => s.resumedAfterCommitFinished).length,
    outcomes: count(runs, (r) => `commit ${r.commit}`),
    violations: violations.length,
    violationKinds: count(
      violations.flatMap((r) => r.problems),
      (p) => p,
    ),
    examples: shortest.slice(0, 2),
    violatingSchedules: shortest.slice(0, 50).map((r) => r.schedule),
  };
}

export const commitGc: Experiment = async (env, prefix, params) => {
  const from = intParam(params, "from", 0);
  const limit = intParam(params, "limit", 25);
  const pageVariant =
    typeof params.variant === "string" && Object.hasOwn(VARIANTS, params.variant)
      ? params.variant
      : "plan";
  const useR2 = params.r2 !== false;

  // 1. Exhaustive enumeration on the model.
  const model: Record<string, Run[]> = {};
  for (const [name, variant] of Object.entries(VARIANTS)) model[name] = await enumerate(variant);
  const variants = Object.fromEntries(
    Object.entries(VARIANTS).map(([name, variant]) => [
      name,
      summarize(variant, model[name] ?? []),
    ]),
  );

  // 2. Replay on the R2 binding: the first violation of every variant, then one page.
  const r2 = {
    enabled: useR2,
    variant: pageVariant,
    total: model[pageVariant]?.length ?? 0,
    from,
    limit,
    replayed: 0,
    next: null as number | null,
    operations: 0,
    violations: [] as Run[],
    witnesses: [] as {
      variant: string;
      schedule: string;
      reproducedOnR2: boolean;
      problems: string[];
    }[],
    mismatches: [] as { variant: string; schedule: string; model: Run; r2: Run }[],
  };
  let serial = 0;
  async function onR2(name: string, expected: Run): Promise<Run> {
    const store = new R2Store(env.BUCKET, `${prefix}${serial++}/`);
    const actual = await replay(store, VARIANTS[name] as Variant, expected.schedule);
    await store.delete(await store.list(""));
    r2.operations += store.operations;
    const same =
      actual.trace.join("|") === expected.trace.join("|") &&
      actual.problems.join("|") === expected.problems.join("|");
    if (!same)
      r2.mismatches.push({
        variant: name,
        schedule: expected.schedule,
        model: expected,
        r2: actual,
      });
    return actual;
  }
  if (useR2) {
    for (const [name, summary] of Object.entries(variants)) {
      const witness = summary.examples[0];
      if (witness === undefined) continue;
      const actual = await onR2(name, witness);
      r2.witnesses.push({
        variant: name,
        schedule: witness.schedule,
        reproducedOnR2: actual.problems.length > 0,
        problems: actual.problems,
      });
    }
    const page = (model[pageVariant] ?? []).slice(from, from + limit);
    for (const expected of page) {
      const actual = await onR2(pageVariant, expected);
      if (actual.problems.length > 0) r2.violations.push(actual);
      r2.replayed++;
    }
    if (from + page.length < r2.total) r2.next = from + page.length;
  }

  // 3. Verdict.
  const plan = variants.plan;
  const controls = Object.entries(variants).filter(([name]) => VARIANTS[name]?.negativeControl);
  const caught = controls.every(([, v]) => v.violations > 0);
  const planHolds = plan !== undefined && plan.violations === 0;
  const ok = planHolds && caught && r2.mismatches.length === 0;
  const fixed = variants["plan+reverify"];
  return {
    ok,
    summary:
      (planHolds
        ? `plan protocol: invariant held in all ${plan?.schedules} schedules`
        : `plan protocol: INVARIANT VIOLATED in ${plan?.violations} of ${plan?.schedules} schedules ` +
          `(see details.variants.plan.examples)`) +
      `; plan+reverify: ${fixed?.violations} violations in ${fixed?.schedules} schedules` +
      `; negative controls ${caught ? "caught" : "NOT CAUGHT"}` +
      (useR2
        ? `; R2: ${r2.replayed} of ${r2.total} "${pageVariant}" schedules replayed (from ${from}), ` +
          `${r2.mismatches.length} mismatches with the model, ${r2.operations} operations` +
          (r2.next === null ? "" : `, next page from ${r2.next}`)
        : "; R2 replay disabled"),
    details: {
      scenario:
        "Object O: uploaded by the committing publisher under its own unique key, referenced by " +
        "no manifest, listed in `candidates` past `notBefore`. One commit referencing O and one " +
        "GC run, every interleaving of their steps; both always run to completion.",
      invariant:
        "Every object referenced by an existing manifest exists and is not condemned, or the " +
        "commit reported a retryable failure and left no manifest (and no index entry).",
      variants: Object.fromEntries(
        Object.entries(variants).filter(([name]) => !VARIANTS[name]?.negativeControl),
      ),
      negativeControl: {
        caught,
        note:
          "Variants broken on purpose, each combined with the re-verifying commit so that a " +
          "violation can only come from the broken GC.",
        variants: Object.fromEntries(controls),
      },
      r2,
    },
  };
};
