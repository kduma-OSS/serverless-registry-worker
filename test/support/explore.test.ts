import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { areIndependent, type Exploration, explore, replay, type Scenario } from "./explore";
import { GatedActor, type Program } from "./gate";
import { MemoryBucket } from "./memoryBucket";

/** Adds 1 to a stored number; with `conditional`, retries when the number changed meanwhile. */
function increment(key: string, conditional: boolean): Program {
  return async (bucket) => {
    for (;;) {
      const stored = await bucket.get(key);
      if (stored === null) throw new Error("There is no counter.");
      const next = String(Number(await stored.text()) + 1);
      const written = conditional
        ? await bucket.put(key, next, { onlyIf: { etagMatches: stored.etag } })
        : await bucket.put(key, next);
      if (written !== null) return next;
    }
  };
}

function counter(options: { actors: number; conditional: boolean; key?: string }): Scenario {
  const { actors, conditional, key = "counter" } = options;
  const names = ["A", "B", "C"].slice(0, actors);
  return {
    setup: async (bucket) => void (await bucket.put(key, "0")),
    actors: Object.fromEntries(names.map((name) => [name, increment(key, conditional)])),
    check: async ({ bucket, outcomes }) => {
      const value = Number(await (await bucket.get(key))?.text());
      const done = Object.values(outcomes).filter((o) => o.status === "done").length;
      return value === done ? [] : [`${done} increments, but the counter is ${value}`];
    },
  };
}

/** An actor that makes `calls` calls whose results never differ. */
const reads =
  (calls: number): Program =>
  async (bucket) => {
    for (let i = 0; i < calls; i++) await bucket.head("missing");
  };

function counts({ schedules, pruned, states, longest, violations }: Exploration) {
  return { schedules, pruned, states, longest, violations };
}

describe("explore", () => {
  it("finds the lost update of an unconditional read-modify-write", async () => {
    const result = await explore(counter({ actors: 2, conditional: false }), { prune: false });
    // Two actors with two calls each: 4! / (2! 2!) = 6 orders, 2 of them serial.
    expect(counts(result)).toMatchObject({ schedules: 6, pruned: 0, longest: 4, violations: 4 });
    expect(result.first).toEqual({
      schedule: ["A", "B", "A", "B"],
      trace: [
        "A: get counter -> cfcd2084",
        "B: get counter -> cfcd2084",
        "A: put counter -> c4ca4238",
        "B: put counter -> c4ca4238",
      ],
      problems: ["2 increments, but the counter is 1"],
    });
  });

  it("finds no lost update with onlyIf", async () => {
    const scenario = counter({ actors: 2, conditional: true });
    // The 4 interleaved orders end with the loser reading and writing once more.
    expect(counts(await explore(scenario, { prune: false }))).toMatchObject({
      schedules: 6,
      longest: 6,
      violations: 0,
    });
    const faults = { ignoreOnlyIf: () => true };
    expect((await explore(scenario, { prune: false, faults })).violations).toBe(4);
  });

  it("prunes without losing a verdict", async () => {
    // 6! / (2! 2! 2!) = 90 orders, of which only the 3! serial ones count to 3.
    const scenario = counter({ actors: 3, conditional: false });
    const full = await explore(scenario, { prune: false });
    const pruned = await explore(scenario);
    expect(counts(full)).toMatchObject({ schedules: 90, pruned: 0, violations: 84 });
    expect(pruned.states).toBe(full.states);
    expect(counts(pruned)).toEqual({
      schedules: 16,
      pruned: 28,
      states: 84,
      longest: 6,
      violations: 10,
    });
    expect(counts(await explore(counter({ actors: 3, conditional: true })))).toEqual({
      schedules: 48,
      pruned: 44,
      states: 263,
      longest: 12,
      violations: 0,
    });
  });

  it("knows the result of independent calls in the other order without running it", async () => {
    // Each actor also uses a key of its own and lists what the others write.
    const mixed =
      (name: string): Program =>
      async (bucket) => {
        await bucket.put(`own/${name}`, name);
        await increment("counter", true)(bucket);
        const { objects } = await bucket.list({ prefix: "own/" });
        await bucket.delete(objects.map((o) => o.key));
      };
    const scenario: Scenario = {
      setup: async (bucket) => void (await bucket.put("counter", "0")),
      actors: { A: mixed("A"), B: mixed("B") },
      crashable: ["B"],
      check: async ({ bucket }) => ((await bucket.head("own/B")) === null ? [] : ["B is left"]),
    };
    const result = await explore(scenario);
    expect(result.violations).toBeGreaterThan(0);
    expect(result.pruned).toBeGreaterThan(50);
    expect(await explore(scenario, { commute: false })).toEqual(result);
  });

  it.each<[string | null, string | null, boolean]>([
    ["get a", "head a", true],
    ["get a", "list a", true],
    ["put a", "get b", true],
    ["put a", "put a", false],
    ["get a", "put a", false],
    ["delete a b", "head b", false],
    ["delete a b", "delete c d", true],
    ["list x/", "put x/1", false],
    ["delete y x/1", "list x/", false],
    ["list x/", "put y", true],
    [null, "put a", true],
  ])("%s and %s: independent is %s", (a, b, expected) => {
    expect(areIndependent(a, b)).toBe(expected);
    expect(areIndependent(b, a)).toBe(expected);
  });

  it("merges the orders of independent calls", async () => {
    const scenario: Scenario = { actors: { A: reads(3), B: reads(2) }, check: () => [] };
    expect((await explore(scenario, { prune: false })).schedules).toBe(10);
    // The states are the grid of (calls of A, calls of B).
    expect(counts(await explore(scenario))).toEqual({
      schedules: 1,
      pruned: 6,
      states: 12,
      longest: 5,
      violations: 0,
    });
  });

  it("crashes an actor before each of its calls", async () => {
    const crashes: string[] = [];
    const result = await explore(
      {
        actors: {
          A: async (bucket) => {
            await bucket.put("begin", "x");
            await bucket.put("end", "x");
          },
        },
        crashable: ["A"],
        check: async ({ bucket, outcomes }) => {
          const { objects } = await bucket.list();
          crashes.push(`${outcomes.A?.status}: ${objects.map((o) => o.key).join(" ")}`);
          return objects.length === 1 ? ["half written"] : [];
        },
      },
      { prune: false },
    );
    expect(crashes).toEqual(["done: begin end", "crashed: begin", "crashed: "]);
    expect(counts(result)).toMatchObject({ schedules: 3, violations: 1 });
    expect(result.shortest).toEqual(["crash:A"]);
    expect(result.first).toEqual({
      schedule: ["A", "crash:A"],
      trace: ["A: put begin -> 9dd4e461", "A: crashed before put end"],
      problems: ["half written"],
    });
  });

  it("lets the others go on after a crash", async () => {
    const scenario = { ...counter({ actors: 2, conditional: true }), crashable: ["A"] };
    const result = await explore(scenario);
    expect(counts(result)).toEqual({
      schedules: 9,
      pruned: 5,
      states: 27,
      longest: 6,
      violations: 0,
    });
    const run = await replay(scenario, ["A", "crash:A", "B", "B"], new MemoryBucket());
    expect(run.outcomes).toEqual({ A: { status: "crashed" }, B: { status: "done", value: "1" } });
  });

  it("is deterministic", async () => {
    const scenario = { ...counter({ actors: 3, conditional: true }), crashable: ["B"] };
    expect(await explore(scenario)).toEqual(await explore(scenario));
  });

  it("can stop at the first violation", async () => {
    const scenario = counter({ actors: 2, conditional: false });
    const result = await explore(scenario, { stopAtFirst: true });
    expect(result.violations).toBe(1);
    expect(result.first?.schedule).toEqual(["A", "B", "A", "B"]);
  });

  it("reports the failure of an actor as its outcome", async () => {
    const run = await replay(
      { actors: { A: increment("none", true) }, check: () => [] },
      ["A"],
      new MemoryBucket(),
    );
    expect(run.outcomes.A).toMatchObject({ status: "failed" });
  });

  it("fails rather than exploring incompletely", async () => {
    const endless: Scenario = { actors: { A: reads(Infinity) }, check: () => [] };
    await expect(explore(endless, { maxSteps: 20 })).rejects.toThrow("more than 20 steps");
    const scenario = counter({ actors: 2, conditional: false });
    await expect(explore(scenario, { maxRuns: 2 })).rejects.toThrow("More than 2 runs");
  });

  it("detects actors that share state outside the bucket", async () => {
    let shared = 0;
    const program: Program = async (bucket) => {
      await bucket.put("a", String(shared++));
      await bucket.head("a");
    };
    const scenario: Scenario = { actors: { A: program, B: program }, check: () => [] };
    await expect(explore(scenario)).rejects.toThrow("not deterministic");
  });

  it("replays a violating schedule on Miniflare R2", async () => {
    const scenario = counter({ actors: 2, conditional: false, key: "explore/replay" });
    const { first } = await explore(scenario);
    const run = await replay(scenario, first?.schedule ?? [], env.R2_BUCKET);
    expect(run.trace).toEqual(first?.trace);
    expect(run.problems).toEqual(first?.problems);
  });

  it("refuses an impossible or incomplete schedule", async () => {
    const scenario = counter({ actors: 2, conditional: false });
    await expect(replay(scenario, ["A", "A", "A"], new MemoryBucket())).rejects.toThrow(
      "A is not possible",
    );
    await expect(replay(scenario, ["A"], new MemoryBucket())).rejects.toThrow("has not ended");
  });
});

describe("GatedActor", () => {
  it("performs a call only when released", async () => {
    const bucket = new MemoryBucket();
    const actor = await GatedActor.start(bucket, async (b) => (await b.put("a", "x"))?.etag);
    expect(actor.waitingFor).toBe("put a");
    expect(bucket.keys()).toEqual([]);
    await actor.release();
    expect(bucket.keys()).toEqual(["a"]);
    expect(actor.outcome).toMatchObject({ status: "done" });
    await expect(actor.release()).rejects.toThrow("waits for nothing");
  });

  it("refuses two calls at once and calls nobody awaits", async () => {
    const both: Program = (b) => Promise.all([b.head("a"), b.head("b")]);
    await expect(GatedActor.start(new MemoryBucket(), both)).rejects.toThrow("Two calls at once");
    const forgotten: Program = async (b) => void b.head("a");
    const actor = await GatedActor.start(new MemoryBucket(), forgotten);
    expect(() => actor.outcome).toThrow("without awaiting: head a");
  });
});
