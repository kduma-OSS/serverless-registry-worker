// Emulates KV's limit on consecutive writes to schema_version only (a 429 within 1000 ms).
// Emulate KV's limit on consecutive writes to schema_version only.
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { resetMigrationState, SCHEMA_VERSION_KEY, MIGRATE_LOCK_KEY } from "../../src/core/migrate";
import type { Env } from "../../src/env";
import worker from "../../src/index";
import { call, ORIGIN } from "./helpers";

it.each(["4", "3", null])(
  "upgrades schema %s to 5 within the same-key write limit",
  async (from) => {
    await call("GET", "/api/v1/version");
    await env.AUTH.delete(MIGRATE_LOCK_KEY);
    if (from === null) await env.AUTH.delete(SCHEMA_VERSION_KEY);
    else await env.AUTH.put(SCHEMA_VERSION_KEY, from);
    resetMigrationState();
    const writes: unknown[] = [];
    let last = -Infinity;
    const AUTH = new Proxy(env.AUTH, {
      get(target, prop) {
        const member = Reflect.get(target, prop, target) as unknown;
        if (typeof member !== "function") return member;
        if (prop !== "put") return member.bind(target);
        return async (...args: unknown[]) => {
          if (args[0] === SCHEMA_VERSION_KEY) {
            writes.push(args[1]);
            const now = Date.now();
            if (now - last < 1000) throw new Error("KV PUT failed: 429 (simulated)");
            last = now;
          }
          return (member as (...a: unknown[]) => Promise<void>).apply(target, args);
        };
      },
    });
    const request = new Request(ORIGIN + "/api/v1/whoami");
    const res = await worker.fetch(
      request as Parameters<typeof worker.fetch>[0],
      { ...env, AUTH } as unknown as Env,
      {
        waitUntil: () => undefined,
        passThroughOnException: () => undefined,
      } as unknown as ExecutionContext,
    );
    const schema = await env.AUTH.get(SCHEMA_VERSION_KEY);
    const context = JSON.stringify({ writes, schema, status: res.status, body: await res.text() });
    expect(res.status, context).toBe(401);
    expect(schema, context).toBe("5");
    expect(writes, context).toEqual(["5"]);
  },
);
