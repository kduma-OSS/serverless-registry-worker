import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  MIGRATE_LOCK_KEY,
  MIGRATE_LOCK_TTL,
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

/** Records every write of the lock key (value and TTL) with the injected clock's time. */
function recorder(onLockWrite?: (count: number) => void) {
  const clock = { t: 1_000_000 };
  const lockPuts: { at: number; value: string; ttl: number | undefined }[] = [];
  const AUTH = new Proxy(env.AUTH, {
    get(target, prop) {
      const member = Reflect.get(target, prop, target) as unknown;
      if (typeof member !== "function") return member;
      const fn = member as (...a: unknown[]) => Promise<unknown>;
      if (prop === "put") {
        return (key: string, value: string, opts?: { expirationTtl?: number }) => {
          if (key === MIGRATE_LOCK_KEY) {
            lockPuts.push({ at: clock.t, value, ttl: opts?.expirationTtl });
            onLockWrite?.(lockPuts.length);
          }
          return fn.call(target, key, value, opts);
        };
      }
      return fn.bind(target);
    },
  });
  return {
    clock,
    lockPuts,
    env: { AUTH, R2_BUCKET: env.R2_BUCKET },
    options: {
      now: () => clock.t,
      sleep: (ms: number) => {
        clock.t += ms;
        return Promise.resolve();
      },
    },
  };
}

/** A migration that takes `ms` of the injected clock. */
const slow = (to: number, ms: number, clock: { t: number }, seen?: string[]): Migration => ({
  to,
  async run(e) {
    seen?.push((await e.AUTH.get(MIGRATE_LOCK_KEY)) ?? "");
    clock.t += ms;
  },
});

describe("migration lock lifetime", () => {
  it("covers one step", () => {
    expect(MIGRATE_LOCK_TTL).toBe(300);
  });

  it("is refreshed before each later step, so a long run keeps the lock", async () => {
    const r = recorder();
    const seen: string[] = [];
    const migrations = [
      slow(1, 200_000, r.clock, seen),
      slow(2, 200_000, r.clock, seen),
      slow(3, 200_000, r.clock, seen),
    ];
    await runMigrations(r.env, { migrations, target: 3, ...r.options });
    // acquisition + a refresh before step 2 and step 3
    expect(r.lockPuts).toHaveLength(3);
    expect(new Set(r.lockPuts.map((p) => p.value)).size).toBe(1);
    expect(r.lockPuts.every((p) => p.ttl === MIGRATE_LOCK_TTL)).toBe(true);
    expect(r.lockPuts.map((p) => p.at)).toEqual([1_000_000, 1_200_000, 1_400_000]);
    expect(await env.AUTH.get(MIGRATE_LOCK_KEY)).toBeNull();
  });

  it("does not write the lock more than once per second", async () => {
    const r = recorder();
    const migrations = [
      slow(1, 10, r.clock),
      slow(2, 10, r.clock),
      slow(3, 1000, r.clock),
      slow(4, 0, r.clock),
    ];
    await runMigrations(r.env, { migrations, target: 4, ...r.options });
    const times = r.lockPuts.map((p) => p.at);
    for (const [i, at] of times.entries()) {
      if (i > 0) expect(at - (times[i - 1] ?? 0)).toBeGreaterThanOrEqual(1000);
    }
    // quick steps: no refresh before step 2 or 3 (under a second), one before step 4
    expect(r.lockPuts).toHaveLength(2);
  });

  it("stops without writing when another run owns the lock by then", async () => {
    const r = recorder();
    let ran = 0;
    const migrations: Migration[] = [
      {
        to: 1,
        async run(e) {
          r.clock.t += 5000;
          await e.AUTH.put(MIGRATE_LOCK_KEY, "someone-else", { expirationTtl: 300 });
          ran++;
        },
      },
      {
        to: 2,
        run() {
          ran++;
          return Promise.resolve();
        },
      },
    ];
    await expect(runMigrations(r.env, { migrations, target: 2, ...r.options })).rejects.toThrow(
      /lock/i,
    );
    expect(ran).toBe(1);
    expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBeNull();
    expect(await env.AUTH.get(MIGRATE_LOCK_KEY)).toBe("someone-else");
  });
});

describe("migration ownership", () => {
  it("renews during one long step and drains the renewal before releasing", async () => {
    const refreshed = Promise.withResolvers<undefined>();
    const r = recorder((count) => {
      if (count === 2) refreshed.resolve(undefined);
    });
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const step: Migration = {
        to: 1,
        async run() {
          const halfLease = (MIGRATE_LOCK_TTL * 1000) / 2;
          r.clock.t += halfLease;
          await vi.advanceTimersByTimeAsync(halfLease);
          await refreshed.promise;
          r.clock.t += halfLease + 1;
        },
      };
      await runMigrations(r.env, { migrations: [step], target: 1, ...r.options });
      expect(r.lockPuts).toHaveLength(2);
      expect(r.lockPuts[1]?.value).toBe(r.lockPuts[0]?.value);
      expect(await env.AUTH.get(MIGRATE_LOCK_KEY)).toBeNull();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not stamp a step when its renewal fails", async () => {
    const attempted = Promise.withResolvers<undefined>();
    const r = recorder((count) => {
      if (count === 2) {
        attempted.resolve(undefined);
        throw new Error("renewal failed");
      }
    });
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const step: Migration = {
        to: 1,
        async run() {
          const halfLease = (MIGRATE_LOCK_TTL * 1000) / 2;
          r.clock.t += halfLease;
          await vi.advanceTimersByTimeAsync(halfLease);
          await attempted.promise;
        },
      };
      await expect(
        runMigrations(r.env, { migrations: [step], target: 1, ...r.options }),
      ).rejects.toThrow("renewal failed");
      expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBeNull();
      expect(await env.AUTH.get(MIGRATE_LOCK_KEY)).toBeNull();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not regress a newer schema written while a step was pending", async () => {
    const r = recorder();
    const step: Migration = {
      to: 1,
      async run(e) {
        r.clock.t += 2000;
        await e.AUTH.put(SCHEMA_VERSION_KEY, "5");
      },
    };
    await expect(
      runMigrations(r.env, { migrations: [step, slow(2, 0, r.clock)], target: 3, ...r.options }),
    ).rejects.toThrow(/schema/i);
    expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBe("5");
  });

  it("never reacquires a vanished lock after another run has finished", async () => {
    const r = recorder();
    const seen: string[] = [];
    const step3 = slow(3, 0, r.clock, seen);
    const step2: Migration = {
      to: 2,
      async run(e) {
        r.clock.t += MIGRATE_LOCK_TTL * 1000 + 1;
        await e.AUTH.delete(MIGRATE_LOCK_KEY);
        const other = await runMigrations(e, {
          migrations: [slow(2, 0, r.clock), step3],
          target: 5,
          ...r.options,
        });
        expect(other.status).toBe("migrated");
        r.clock.t += 2000;
      },
    };
    await expect(
      runMigrations(r.env, { migrations: [step2, step3], target: 5, ...r.options }),
    ).rejects.toThrow(/lock/i);
    expect(seen).toHaveLength(1);
    expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBe("5");
  });

  it("checks ownership again after the final stamp delay", async () => {
    const r = recorder();
    await expect(
      runMigrations(r.env, {
        ...r.options,
        migrations: [slow(1, 1000, r.clock), slow(2, 0, r.clock)],
        target: 5,
        sleep: async () => {
          await env.AUTH.delete(MIGRATE_LOCK_KEY);
        },
      }),
    ).rejects.toThrow(/lock/i);
    expect(await env.AUTH.get(SCHEMA_VERSION_KEY)).toBe("1");
  });
});
