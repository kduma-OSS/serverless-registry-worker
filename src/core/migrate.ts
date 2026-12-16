/**
 * Data migrations (see "Deployment, configuration and updates" in docs/spec.md). KV holds the
 * data schema version in `schema_version`; on the first request after a deploy the Worker runs
 * every migration above the stored version, in order. Migrations are small and idempotent, so
 * running one twice (two isolates racing past the best-effort lock) is harmless.
 */

import { ADAPTERS } from "../adapters/index";
import { ECOS } from "../adapters/types";
import type { Env } from "../env";
import { SCHEMA_VERSION } from "../version";
import { listCredentials, putCredential } from "./auth";
import { configuredPublicUrl } from "./config";
import { rebuildGhRepoIndex } from "./ghindex";
import { writeRepairMarker } from "./settle";
import {
  PACKAGES_META_KEY,
  readPackagesMeta,
  rebuildDepsGraph,
  rebuildPackagesMeta,
} from "./storage";

export type MigrateEnv = Pick<Env, "AUTH" | "R2_BUCKET" | "PUBLIC_URL">;

/** KV key of the data schema version (an integer; missing = 0). */
export const SCHEMA_VERSION_KEY = "schema_version";
/** KV key of the best-effort lock held while migrations run. */
export const MIGRATE_LOCK_KEY = "migrate:lock";
/** Lifetime of the lock in seconds, so a crashed run never blocks migrations for long. */
export const MIGRATE_LOCK_TTL = 300;

/** KV key of where migration 5 stopped: `<eco>/<name>` of the last package of a whole chunk. */
export const MIGRATE5_CURSOR_KEY = "migrate:5:cursor";
/** How many repair markers migration 5 writes between two stores of its cursor. */
export const MIGRATE5_CHUNK = 100;

/** One step that brings the data to schema version `to`; `now` is the time of the run. */
export interface Migration {
  to: number;
  run(env: MigrateEnv, now: Date): Promise<void>;
}

/** Every migration, in ascending `to` order. */
export const MIGRATIONS: readonly Migration[] = [
  {
    // 1: `_meta/packages.json` exists (rebuilt from the manifests when missing).
    to: 1,
    async run(env) {
      if ((await env.R2_BUCKET.head(PACKAGES_META_KEY)) === null) await rebuildPackagesMeta(env);
    },
  },
  {
    // 2: the `gh-repo:` index of `gh` entries (docs/api.md 2.5) covers every credential.
    to: 2,
    async run(env) {
      await rebuildGhRepoIndex(env, await listCredentials(env));
    },
  },
  {
    // 3: `_meta/deps/<eco>.json` holds the dependency graph of every ecosystem (transitive
    // grants, docs/api.md 5.3), built from the manifests with each adapter's `dependencies`.
    // Disabled ecosystems are included, so enabling one later finds its graph in place.
    to: 3,
    async run(env) {
      for (const eco of ECOS) {
        const adapter = ADAPTERS[eco];
        await rebuildDepsGraph(env, eco, (m) => adapter.dependencies(m));
      }
    },
  },
  {
    // 4: credential records hold `roles` and `grants: { read, publish }` (docs/spec.md
    // "Credentials"). Records are read in the current shape whatever is stored, so writing
    // each one back converts `kind` + a flat `grants` list; secrets keep no `scope` (all roles).
    to: 4,
    async run(env) {
      for (const record of await listCredentials(env)) await putCredential(env, record);
    },
  },
  {
    // 5: every composer and cargo package has a repair marker, so the hourly repair rebuilds
    // their indexes with the publication time (`published-time`/`time` in p2, `pubtime` in the
    // sparse index; docs/spec.md "Publishing"). Disabled ecosystems are included: the repair
    // keeps their markers until they are enabled. The repair rebuilds with the current
    // `PUBLIC_URL`, and the URL in the marker is only its fallback; without `PUBLIC_URL` there
    // is no URL to record (the indexes hold the origin of the request that built them), so no
    // markers are written and the indexes gain the fields on the next change of each package.
    // Packages are handled in a stable order and a cursor is stored after every chunk, so a run
    // cut short (the subrequest limit of a large registry) is continued by the retry instead of
    // starting over; the retry may write the markers of at most one chunk again, which is
    // harmless (the repair consumes a package's markers together).
    to: 5,
    async run(env, now) {
      const publicUrl = configuredPublicUrl(env);
      if (publicUrl === undefined) return;
      const meta = await readPackagesMeta(env);
      const after = (await env.AUTH.get(MIGRATE5_CURSOR_KEY)) ?? "";
      const pending = (["cargo", "composer"] as const)
        .flatMap((eco) =>
          Object.keys(meta[eco]).map((name) => ({ eco, name, id: `${eco}/${name}` })),
        )
        .filter((p) => p.id > after)
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      for (const [i, { eco, name, id }] of pending.entries()) {
        await writeRepairMarker(env, eco, name, publicUrl, [], now);
        if ((i + 1) % MIGRATE5_CHUNK === 0) await env.AUTH.put(MIGRATE5_CURSOR_KEY, id);
      }
      await env.AUTH.delete(MIGRATE5_CURSOR_KEY);
    },
  },
];

/** The stored schema version; 0 when missing or not a non-negative integer. */
export async function readSchemaVersion(env: Pick<Env, "AUTH">): Promise<number> {
  const raw = (await env.AUTH.get(SCHEMA_VERSION_KEY, "text"))?.trim() ?? "";
  const value = Number(raw);
  return /^\d+$/.test(raw) && Number.isSafeInteger(value) ? value : 0;
}

export interface MigrationResult {
  /** `current`: nothing to do; `migrated`: migrations ran; `locked`: another run holds the lock. */
  status: "current" | "migrated" | "locked";
  from: number;
  to: number;
  /** The `to` of every migration that ran. */
  ran: number[];
}

/**
 * Runs the migrations above the stored schema version up to `target` (default
 * {@link SCHEMA_VERSION}), storing the version after each step. A stored version above the
 * target (an older Worker deployed over newer data) is left alone. `now` (default: the clock)
 * is passed to every migration.
 */
export async function runMigrations(
  env: MigrateEnv,
  options: { migrations?: readonly Migration[]; target?: number; now?: Date } = {},
): Promise<MigrationResult> {
  const migrations = [...(options.migrations ?? MIGRATIONS)].sort((a, b) => a.to - b.to);
  const target = options.target ?? SCHEMA_VERSION;
  const from = await readSchemaVersion(env);
  if (from >= target) return { status: "current", from, to: from, ran: [] };

  if ((await env.AUTH.get(MIGRATE_LOCK_KEY)) !== null) {
    return { status: "locked", from, to: from, ran: [] };
  }
  const token = crypto.randomUUID();
  await env.AUTH.put(MIGRATE_LOCK_KEY, token, { expirationTtl: MIGRATE_LOCK_TTL });

  const now = options.now ?? new Date();
  const ran: number[] = [];
  try {
    for (const migration of migrations) {
      if (migration.to <= from || migration.to > target) continue;
      await migration.run(env, now);
      await env.AUTH.put(SCHEMA_VERSION_KEY, String(migration.to));
      ran.push(migration.to);
    }
    if ((ran.at(-1) ?? from) < target) await env.AUTH.put(SCHEMA_VERSION_KEY, String(target));
  } finally {
    if ((await env.AUTH.get(MIGRATE_LOCK_KEY)) === token) await env.AUTH.delete(MIGRATE_LOCK_KEY);
  }
  return { status: "migrated", from, to: target, ran };
}

let migrated = false;
let pending: Promise<void> | null = null;

/**
 * Runs the migrations once per isolate, blocking the first request(s) until they finish;
 * concurrent requests share one run. A failed run, or one skipped because another isolate
 * holds the lock, is retried on the next request.
 */
export async function ensureMigrated(env: MigrateEnv): Promise<void> {
  if (migrated) return;
  pending ??= runMigrations(env).then(
    (result) => {
      migrated = result.status !== "locked";
      pending = null;
    },
    (err: unknown) => {
      pending = null;
      throw err;
    },
  );
  await pending;
}

/** Forgets that this isolate has migrated (for tests). */
export function resetMigrationState(): void {
  migrated = false;
  pending = null;
}
