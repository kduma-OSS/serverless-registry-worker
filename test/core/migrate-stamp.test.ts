import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import {
  MIGRATE_LOCK_KEY,
  SCHEMA_STAMP_INTERVAL_MS,
  SCHEMA_VERSION_KEY,
  resetMigrationState,
  runMigrations,
  type Migration,
} from "../../src/core/migrate";

beforeEach(async () => {
  resetMigrationState();
  await env.AUTH.delete(SCHEMA_VERSION_KEY);
  await env.AUTH.delete(MIGRATE_LOCK_KEY);
});

interface Hooks {
  /** Values written to `schema_version`, in order. */
  writes: string[];
  clock: { t: number };
  sleeps: number[];
  options: { now: () => number; sleep: (ms: number) => Promise<void> };
  env: { AUTH: KVNamespace; R2_BUCKET: R2Bucket };
}

/** An env whose `schema_version` writes and lock deletes can be made to fail. */
function hooks(fail: { put?: () => Promise<boolean> | boolean; deleteLock?: boolean } = {}): Hooks {
  const writes: string[] = [];
  const clock = { t: 1_000_000 };
  const sleeps: number[] = [];
  const AUTH = new Proxy(env.AUTH, {
    get(target, prop) {
      const member = Reflect.get(target, prop, target) as unknown;
      if (typeof member !== "function") return member;
      const fn = member as (...a: unknown[]) => Promise<unknown>;
      if (prop === "put") {
        return async (key: string, ...rest: unknown[]) => {
          if (key === SCHEMA_VERSION_KEY) {
            writes.push(String(rest[0]));
            if (await fail.put?.()) throw new Error("KV PUT failed: 429");
          }
          return fn.call(target, key, ...rest);
        };
      }
      if (prop === "delete" && fail.deleteLock) {
        return () => Promise.reject(new Error("KV DELETE failed"));
      }
      return fn.bind(target);
    },
  });
  return {
    writes,
    clock,
    sleeps,
    options: {
      now: () => clock.t,
      sleep: (ms) => {
        sleeps.push(ms);
        clock.t += ms;
        return Promise.resolve();
      },
    },
    env: { AUTH, R2_BUCKET: env.R2_BUCKET },
  };
}

function steps(h: Hooks, slow: number[] = []): Migration[] {
  return [1, 2, 3].map((to) => ({
    to,
    run() {
      if (slow.includes(to)) h.clock.t += SCHEMA_STAMP_INTERVAL_MS;
      return Promise.resolve();
    },
  }));
}

describe("schema_version writes", () => {
  it("writes once when every step is fast", async () => {
    const h = hooks();
    const result = await runMigrations(h.env, { ...h.options, migrations: steps(h), target: 5 });
    expect(result).toEqual({ status: "migrated", from: 0, to: 5, ran: [1, 2, 3] });
    expect(h.writes).toEqual(["5"]);
    expect(h.sleeps).toEqual([]);
    expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBe("5");
  });

  it("writes once for an upgrade without a step (4 to 5)", async () => {
    await env.AUTH.put(SCHEMA_VERSION_KEY, "4");
    const h = hooks();
    await runMigrations(h.env, { ...h.options, migrations: steps(h), target: 5 });
    expect(h.writes).toEqual(["5"]);
  });

  it("stamps after a slow step and waits out the rest of the interval before the final stamp", async () => {
    const h = hooks();
    const migrations = steps(h, [1]);
    // Step 1 takes the whole interval: stamped at once; step 2 and 3 are instant.
    const result = await runMigrations(h.env, { ...h.options, migrations, target: 5 });
    expect(result.ran).toEqual([1, 2, 3]);
    expect(h.writes).toEqual(["1", "5"]);
    expect(h.sleeps).toEqual([SCHEMA_STAMP_INTERVAL_MS]);
  });

  it("waits only the remainder of the interval", async () => {
    const h = hooks();
    const migrations: Migration[] = [
      {
        to: 1,
        run() {
          h.clock.t += SCHEMA_STAMP_INTERVAL_MS;
          return Promise.resolve();
        },
      },
      {
        to: 2,
        run() {
          h.clock.t += 300;
          return Promise.resolve();
        },
      },
    ];
    await runMigrations(h.env, { ...h.options, migrations, target: 2 });
    expect(h.writes).toEqual(["1", "2"]);
    expect(h.sleeps).toEqual([SCHEMA_STAMP_INTERVAL_MS - 300]);
  });

  it("does not write an intermediate stamp before the interval has passed", async () => {
    const h = hooks();
    const migrations = steps(h);
    migrations[0] = {
      to: 1,
      run() {
        h.clock.t += SCHEMA_STAMP_INTERVAL_MS - 1;
        return Promise.resolve();
      },
    };
    await runMigrations(h.env, { ...h.options, migrations, target: 3 });
    expect(h.writes).toEqual(["3"]);
    expect(h.sleeps).toEqual([]);
  });

  it("stamps the last completed step once when a migration is incomplete", async () => {
    const h = hooks();
    const migrations = steps(h);
    migrations[2] = { to: 3, run: () => Promise.resolve("incomplete") };
    const result = await runMigrations(h.env, { ...h.options, migrations, target: 5 });
    expect(result).toEqual({ status: "incomplete", from: 0, to: 2, ran: [1, 2] });
    expect(h.writes).toEqual(["2"]);
    expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBe("2");
  });

  it("writes nothing when the first migration is incomplete", async () => {
    const h = hooks();
    const migrations: Migration[] = [{ to: 1, run: () => Promise.resolve("incomplete") }];
    const result = await runMigrations(h.env, { ...h.options, migrations, target: 1 });
    expect(result.status).toBe("incomplete");
    expect(h.writes).toEqual([]);
  });

  it("treats a failed final write as finished when the key already holds the value", async () => {
    const h = hooks({
      put: async () => {
        // The write reached KV although it reported a failure.
        await env.AUTH.put(SCHEMA_VERSION_KEY, "5");
        return true;
      },
    });
    const result = await runMigrations(h.env, { ...h.options, migrations: steps(h), target: 5 });
    expect(result.status).toBe("migrated");
    expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBe("5");
  });

  it("throws a failed final write when the stored version is lower", async () => {
    const h = hooks({ put: () => true });
    await expect(
      runMigrations(h.env, { ...h.options, migrations: steps(h), target: 5 }),
    ).rejects.toThrow("429");
    expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBeNull();
    expect(await env.AUTH.get(MIGRATE_LOCK_KEY)).toBeNull();
  });

  it("does not fail a finished migration when the lock cannot be released", async () => {
    const h = hooks({ deleteLock: true });
    const result = await runMigrations(h.env, { ...h.options, migrations: steps(h), target: 5 });
    expect(result.status).toBe("migrated");
    expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBe("5");
    expect(await env.AUTH.get(MIGRATE_LOCK_KEY)).not.toBeNull();
  });
});
