/**
 * Exhaustive exploration of the interleavings of a few actors that share a bucket. It runs the
 * real functions: depth-first over "whose R2 call is performed next", starting the scenario again
 * for every branch.
 *
 * A branch is not followed when the same state was reached before: equal bucket contents, and for
 * every actor an equal history of results. This loses nothing, because an actor's local state is
 * a function of the results it received. For that, actors must not share anything but the bucket
 * and must take ids, time and sleep from deterministic sources created inside the program. A
 * scenario that breaks this is reported when a repeated prefix leads to another state.
 *
 * Most of those repeated states need no run to be found: when two actors wait for calls that do
 * not affect each other, performing them in either order gives the same state. Such a branch is
 * counted as pruned without executing it, so the numbers are the same with and without this.
 */

import { GatedActor, type Outcome, type Program } from "./gate";
import { MemoryBucket, type MemoryFaults } from "./memoryBucket";

export interface RunEnd {
  /** The bucket itself, not gated. */
  bucket: R2Bucket;
  outcomes: Readonly<Record<string, Outcome>>;
}

export interface Scenario {
  /** Fills the bucket before the actors start. */
  setup?(bucket: R2Bucket): Promise<void>;
  /** By name; each program is started afresh for every run. */
  actors: Readonly<Record<string, Program>>;
  /** The actors that may crash: at any of their calls, the call then not happening. */
  crashable?: readonly string[];
  /** What is wrong at the end, when every actor has ended; empty when the invariant holds. */
  check(end: RunEnd): Promise<string[]> | string[];
}

/** One scheduling decision: an actor's name (perform its call), or `crash:<name>`. */
export type Choice = string;

export interface Violation {
  schedule: Choice[];
  trace: string[];
  problems: string[];
}

export interface Exploration {
  /** Schedules that ran to the end and were checked. */
  schedules: number;
  /** Branches that stopped at a state seen before. */
  pruned: number;
  /** Distinct states. */
  states: number;
  /** Choices in the longest checked schedule. */
  longest: number;
  /** The first of the checked schedules with the fewest choices, for a replay on R2. */
  shortest: Choice[];
  /** Checked schedules that violate the invariant. */
  violations: number;
  /** The first violating schedule in exploration order. */
  first: Violation | null;
}

export interface ExploreOptions {
  /** Defects of the bucket, for negative controls. */
  faults?: MemoryFaults;
  /** `false` follows every schedule, to check the pruning itself. */
  prune?: boolean;
  /** `false` runs every branch that is pruned, to check the shortcut for independent calls. */
  commute?: boolean;
  /** Ends the exploration at the first violation; the counts are then partial. */
  stopAtFirst?: boolean;
  /** Exceeding a limit is an error, never a silently incomplete result. */
  maxSteps?: number;
  maxRuns?: number;
}

export interface Run {
  schedule: Choice[];
  trace: string[];
  outcomes: Record<string, Outcome>;
  problems: string[];
}

const CRASH = "crash:";

/** Numbers for strings, so that long states are kept and compared only once. */
class Interner {
  private readonly ids = new Map<string, number>();

  id(text: string): number {
    const known = this.ids.get(text);
    if (known !== undefined) return known;
    this.ids.set(text, this.ids.size);
    return this.ids.size - 1;
  }
}

/** One execution of a scenario, advanced choice by choice. */
class Execution {
  readonly schedule: Choice[] = [];
  readonly trace: string[] = [];
  /** Per actor a number for the sequence of results it has received. */
  private readonly histories = new Map<string, number>();

  private constructor(
    private readonly scenario: Scenario,
    private readonly bucket: R2Bucket,
    private readonly actors: ReadonlyMap<string, GatedActor>,
    private readonly interner: Interner,
  ) {}

  static async start(
    scenario: Scenario,
    bucket: R2Bucket,
    interner = new Interner(),
  ): Promise<Execution> {
    const actors = new Map<string, GatedActor>();
    for (const [name, program] of Object.entries(scenario.actors)) {
      if (name.startsWith(CRASH)) throw new Error(`Invalid actor name ${name}.`);
      actors.set(name, await GatedActor.start(bucket, program));
    }
    for (const name of scenario.crashable ?? []) {
      if (!actors.has(name)) throw new Error(`There is no actor ${name} to crash.`);
    }
    return new Execution(scenario, bucket, actors, interner);
  }

  /** What can happen next: first every step, then every crash. */
  choices(): Choice[] {
    const waiting = [...this.actors].filter(([, a]) => a.outcome === null).map(([name]) => name);
    const crashable = new Set(this.scenario.crashable);
    return [...waiting, ...waiting.filter((n) => crashable.has(n)).map((n) => CRASH + n)];
  }

  /** The call a choice performs; `null` for a crash, which performs none. */
  callOf(choice: Choice): string | null {
    return choice.startsWith(CRASH) ? null : (this.actors.get(choice)?.waitingFor ?? null);
  }

  async apply(choice: Choice): Promise<void> {
    if (!this.choices().includes(choice)) {
      throw new Error(`${choice} is not possible after [${this.schedule.join(" ")}].`);
    }
    this.schedule.push(choice);
    if (choice.startsWith(CRASH)) {
      const name = choice.slice(CRASH.length);
      const actor = this.actors.get(name) as GatedActor;
      this.trace.push(`${name}: crashed before ${actor.waitingFor}`);
      actor.crash();
      return;
    }
    const { history, trace } = await (this.actors.get(choice) as GatedActor).release();
    const before = this.histories.get(choice) ?? "start";
    this.histories.set(choice, this.interner.id(`${before} ${history}`));
    this.trace.push(`${choice}: ${trace}`);
  }

  /** Per actor what it has learned, and whether it can still act. */
  actorStates(): string {
    return [...this.actors]
      .map(([name, a]) => {
        const history = this.histories.get(name) ?? "start";
        return a.outcome?.status === "crashed" ? `${history}!` : `${history}`;
      })
      .join(" ");
  }

  async end(): Promise<Run> {
    const outcomes: Record<string, Outcome> = {};
    for (const [name, actor] of this.actors) {
      if (actor.outcome === null) {
        throw new Error(`${name} has not ended after [${this.schedule.join(" ")}].`);
      }
      outcomes[name] = actor.outcome;
    }
    const problems = await this.scenario.check({ bucket: this.bucket, outcomes });
    return { schedule: this.schedule, trace: this.trace, outcomes, problems };
  }
}

const actorOf = (choice: Choice) =>
  choice.startsWith(CRASH) ? choice.slice(CRASH.length) : choice;

/**
 * Whether two calls, as `describeCall` words them, have the same results and the same effect in
 * either order: both only read, or no key of one is within the reach of the other.
 */
export function areIndependent(a: string | null, b: string | null): boolean {
  if (a === null || b === null) return true;
  const [methodA = "", ...keysA] = a.split(" ");
  const [methodB = "", ...keysB] = b.split(" ");
  const writes = (method: string) => method === "put" || method === "delete";
  if (!writes(methodA) && !writes(methodB)) return true;
  const reaches = (method: string, x: string, y: string) =>
    method === "list" ? y.startsWith(x) : x === y;
  return !keysA.some((x) => keysB.some((y) => reaches(methodA, x, y) || reaches(methodB, y, x)));
}

/** What is known about a state: the call behind each choice, and the state it leads to. */
interface Node {
  calls: Map<Choice, string | null>;
  next: Map<Choice, string>;
}

/** Runs one complete schedule on any bucket, e.g. Miniflare's R2, including setup and check. */
export async function replay(
  scenario: Scenario,
  schedule: readonly Choice[],
  bucket: R2Bucket,
): Promise<Run> {
  await scenario.setup?.(bucket);
  const execution = await Execution.start(scenario, bucket);
  for (const choice of schedule) await execution.apply(choice);
  return execution.end();
}

/** Explores every schedule of a scenario on a memory bucket. Deterministic. */
export async function explore(
  scenario: Scenario,
  options: ExploreOptions = {},
): Promise<Exploration> {
  const {
    faults,
    prune = true,
    commute = true,
    stopAtFirst = false,
    maxSteps = 500,
    maxRuns = 200_000,
  } = options;
  const base = new MemoryBucket({ faults });
  await scenario.setup?.(base);

  const result: Exploration = {
    schedules: 0,
    pruned: 0,
    states: 0,
    longest: 0,
    shortest: [],
    violations: 0,
    first: null,
  };
  const interner = new Interner();
  const seen = new Map<string, Node>();
  // With aliased keys the names of two calls do not tell whether they touch the same object.
  const shortcuts = prune && commute && faults?.mapKey === undefined;
  /** Where `choice` leads from the state after `via`, if the two were tried the other way round. */
  const commuted = (from: Node | undefined, via: Choice, choice: Choice): string | undefined => {
    const other = from?.next.get(choice);
    if (from === undefined || other === undefined || actorOf(via) === actorOf(choice)) return;
    const independent = areIndependent(from.calls.get(choice) ?? null, from.calls.get(via) ?? null);
    return independent ? seen.get(other)?.next.get(via) : undefined;
  };
  /** Branches still to run; `parent` is the state in which the last choice is made. */
  const branches: { schedule: Choice[]; parent: string | null }[] = [
    { schedule: [], parent: null },
  ];

  for (let runs = 1; ; runs++) {
    const branch = branches.pop();
    if (branch === undefined) break;
    if (runs > maxRuns) throw new Error(`More than ${maxRuns} runs.`);
    const bucket = base.clone();
    const execution = await Execution.start(scenario, bucket, interner);
    const state = () => `${interner.id(bucket.fingerprint())} ${execution.actorStates()}`;

    for (const choice of branch.schedule.slice(0, -1)) await execution.apply(choice);
    if (branch.parent !== null && state() !== branch.parent) {
      throw new Error(
        `The scenario is not deterministic: [${execution.schedule.join(" ")}] led to two states.`,
      );
    }
    const last = branch.schedule.at(-1);
    if (last !== undefined) await execution.apply(last);

    let from = branch.parent === null ? undefined : seen.get(branch.parent);
    let via = last;
    for (;;) {
      const current = state();
      if (via !== undefined) from?.next.set(via, current);
      if (prune && seen.has(current)) {
        result.pruned++;
        break;
      }
      const possible = execution.choices();
      const node: Node = {
        calls: new Map(possible.map((choice) => [choice, execution.callOf(choice)])),
        next: new Map(),
      };
      seen.set(current, node);
      const open = possible.filter((choice) => {
        const known = shortcuts && via !== undefined ? commuted(from, via, choice) : undefined;
        if (known === undefined) return true;
        node.next.set(choice, known);
        result.pruned++;
        return false;
      });
      const [next, ...others] = open;
      if (next === undefined && possible.length > 0) break;
      if (next === undefined) {
        const run = await execution.end();
        const { length } = run.schedule;
        if (result.schedules === 0 || length < result.shortest.length) {
          result.shortest = run.schedule;
        }
        result.schedules++;
        result.longest = Math.max(result.longest, length);
        if (run.problems.length > 0) {
          result.violations++;
          result.first ??= { schedule: run.schedule, trace: run.trace, problems: run.problems };
        }
        break;
      }
      if (execution.schedule.length >= maxSteps) {
        throw new Error(`A schedule has more than ${maxSteps} steps.`);
      }
      // Popped in reverse, so that the choices are explored in order.
      for (const choice of others.reverse()) {
        branches.push({ schedule: [...execution.schedule, choice], parent: current });
      }
      await execution.apply(next);
      from = node;
      via = next;
    }
    if (stopAtFirst && result.first !== null) break;
  }
  result.states = seen.size;
  return result;
}
