/**
 * An actor whose every R2 call waits until a scheduler releases it. Between two calls an actor
 * depends on nothing but the results it has received, so the order in which the calls of several
 * actors are released is all the concurrency there is, and no timers are needed.
 */

/** A program that uses a bucket, e.g. one commit or one collection run. */
export type Program = (bucket: R2Bucket) => Promise<unknown>;

export type Outcome =
  | { status: "done"; value: unknown }
  | { status: "failed"; error: unknown }
  /** Never released again; what it was waiting for did not happen. */
  | { status: "crashed" };

interface ParkedCall {
  label: string;
  run(): Promise<unknown>;
  resolve(value: unknown): void;
  reject(error: unknown): void;
}

const GATED: ReadonlySet<string | symbol> = new Set(["get", "head", "put", "delete", "list"]);

function describeCall(method: string, args: readonly unknown[]): string {
  const target = args[0];
  if (method === "list") return `list ${(target as R2ListOptions | undefined)?.prefix ?? ""}`;
  return `${method} ${Array.isArray(target) ? target.join(" ") : String(target)}`;
}

function describeObject(object: R2Object): string {
  return JSON.stringify([
    object.key,
    object.etag,
    // Whether a conditional `get` found its condition fulfilled.
    "body" in object,
    object.checksums.toJSON().sha256 ?? null,
    object.customMetadata ?? {},
    object.httpMetadata ?? {},
    object.uploaded,
  ]);
}

/** Everything an actor can learn from a result; the etag stands for the content. */
export function describeResult(value: unknown): string {
  if (value === null || value === undefined) return String(value);
  if (typeof value === "object" && "objects" in value) {
    const page = value as R2Objects;
    const next = page.truncated ? page.cursor : "end";
    return `[${page.objects.map(describeObject).join(",")}] ${next}`;
  }
  return describeObject(value as R2Object);
}

/** The part of a result worth reading in a trace. */
function summarize(value: unknown): string {
  if (value === null || value === undefined) return value === null ? "null" : "ok";
  if (typeof value === "object" && "objects" in value) {
    return `${(value as R2Objects).objects.length} keys`;
  }
  return (value as R2Object).etag.slice(0, 8);
}

export class GatedActor {
  private pending: ParkedCall | null = null;
  private busy = false;
  private result: Outcome | null = null;
  private misuse: Error | null = null;
  /** Resolved when the actor has parked its next call or finished. */
  private idle = Promise.withResolvers<undefined>();

  private constructor(private readonly target: R2Bucket) {}

  /** Starts a program and runs it up to its first R2 call. */
  static async start(target: R2Bucket, program: Program): Promise<GatedActor> {
    const actor = new GatedActor(target);
    const bucket = actor.gatedBucket();
    void (async () => program(bucket))().then(
      (value) => actor.finish({ status: "done", value }),
      (error: unknown) => actor.finish({ status: "failed", error }),
    );
    await actor.settle();
    return actor;
  }

  /** How the program ended; `null` while it waits for a call. Throws if it broke the rules. */
  get outcome(): Outcome | null {
    if (this.misuse !== null) throw this.misuse;
    return this.result;
  }

  /** The call the actor waits for, e.g. `put oci/state/acme.json`; `null` when it has ended. */
  get waitingFor(): string | null {
    return this.result === null ? (this.pending?.label ?? null) : null;
  }

  /**
   * Performs the parked call and runs the actor up to its next one. Returns what the actor
   * learned (`history`) and a readable line (`trace`).
   */
  async release(): Promise<{ history: string; trace: string }> {
    if (this.misuse !== null) throw this.misuse;
    const call = this.pending;
    if (call === null || this.result !== null) throw new Error("The actor waits for nothing.");
    this.pending = null;
    this.busy = true;
    this.idle = Promise.withResolvers<undefined>();
    let step: { history: string; trace: string };
    try {
      const value = await call.run();
      step = { history: describeResult(value), trace: `${call.label} -> ${summarize(value)}` };
      this.busy = false;
      call.resolve(value);
    } catch (e) {
      const history = `threw ${String(e)}`;
      step = { history, trace: `${call.label} -> ${history}` };
      this.busy = false;
      call.reject(e);
    }
    await this.settle();
    return step;
  }

  /** Never releases the actor again: its Worker died, or stays stalled until after the end. */
  crash(): void {
    if (this.result !== null) throw new Error("The actor has already ended.");
    this.pending = null;
    this.result = { status: "crashed" };
  }

  private async settle(): Promise<void> {
    await this.idle.promise;
    if (this.misuse !== null) throw this.misuse;
  }

  private finish(outcome: Outcome): void {
    if (this.pending !== null || this.busy) {
      this.misuse ??= new Error(`The actor ended without awaiting: ${this.pending?.label ?? "?"}.`);
    }
    this.result = outcome;
    this.idle.resolve(undefined);
  }

  private park(label: string, run: () => Promise<unknown>): Promise<unknown> {
    if (this.pending !== null || this.busy) {
      this.misuse ??= new Error(
        `Two calls at once: ${this.pending?.label ?? "?"} and ${label}; use concurrency 1.`,
      );
      this.idle.resolve(undefined);
      return Promise.reject(this.misuse);
    }
    return new Promise((resolve, reject) => {
      this.pending = { label, run, resolve, reject };
      this.idle.resolve(undefined);
    });
  }

  private gatedBucket(): R2Bucket {
    return new Proxy(this.target, {
      get: (target, method) => {
        const value = Reflect.get(target, method, target) as unknown;
        if (typeof value !== "function") return value;
        if (!GATED.has(method)) throw new Error(`${String(method)} is not gated.`);
        const call = value as (...args: unknown[]) => Promise<unknown>;
        return (...args: unknown[]) =>
          this.park(describeCall(String(method), args), async () => call.apply(target, args));
      },
    });
  }
}
