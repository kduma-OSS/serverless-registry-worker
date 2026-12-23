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
import { listCredentials } from "./auth";
import { configuredPublicUrl } from "./config";
import { rebuildGhRepoIndex } from "./ghindex";
import { writeRepairMarker } from "./settle";
import { rebuildPackagesMeta } from "./packagesMeta";
import { PACKAGES_META_KEY, readPackagesMeta, rebuildDepsGraph } from "./storage";

export type MigrateEnv = Pick<Env, "AUTH" | "R2_BUCKET" | "PUBLIC_URL">;

/** KV key of the data schema version (an integer; missing = 0). */
export const SCHEMA_VERSION_KEY = "schema_version";
/** KV key of the best-effort lock held while migrations run. */
export const MIGRATE_LOCK_KEY = "migrate:lock";
/** Lifetime in seconds. A crashed run stops renewing the lock. */
export const MIGRATE_LOCK_TTL = 300;

/** KV key of where migration 6 stopped: `<eco>/<name>` of the last package of a whole chunk. */
export const MIGRATE6_CURSOR_KEY = "migrate:6:cursor";
/** How many repair markers migration 6 writes between two stores of its cursor. */
export const MIGRATE6_CHUNK = 100;

/**
 * What a migration's `run` reports besides finishing: `"incomplete"` means it did a bounded part
 * of its work and must be called again; the schema version is then not stamped.
 */
// eslint-disable-next-line @typescript-eslint/no-invalid-void-type -- most migrations return nothing
export type MigrationOutcome = void | "incomplete";

/** One step that brings the data to schema version `to`; `now` is the time the step starts. */
export interface Migration {
  to: number;
  run(env: MigrateEnv, now: Date): Promise<MigrationOutcome>;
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
  // Data versions 4 (credential roles, docs/spec.md "Credentials") and 5 (grants in the shared
  // version syntax, docs/spec.md "Grants") have no step. Every stored shape is read in the current
  // form (`toCredentialRecord`, the `public-access` / `public-repositories` readers, including
  // the reported `migrationIssues`) and persisted by the record's next normal write. Nothing is
  // rewritten in bulk: KV has no lock and no compare-and-swap, so a run that lost the lock could
  // put a stale copy over newer data (a revoked grant, a one-time-code step). `runMigrations`
  // stamps the target after the last step.
  {
    // 6: every composer and cargo package has a repair marker, so the hourly repair rebuilds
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
    to: 6,
    async run(env, now) {
      const publicUrl = configuredPublicUrl(env);
      if (publicUrl === undefined) return;
      const meta = await readPackagesMeta(env);
      const after = (await env.AUTH.get(MIGRATE6_CURSOR_KEY)) ?? "";
      const pending = (["cargo", "composer"] as const)
        .flatMap((eco) =>
          Object.keys(meta[eco]).map((name) => ({ eco, name, id: `${eco}/${name}` })),
        )
        .filter((p) => p.id > after)
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      for (const [i, { eco, name, id }] of pending.entries()) {
        await writeRepairMarker(env, eco, name, publicUrl, [], now);
        if ((i + 1) % MIGRATE6_CHUNK === 0) await env.AUTH.put(MIGRATE6_CURSOR_KEY, id);
      }
      await env.AUTH.delete(MIGRATE6_CURSOR_KEY);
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
  /**
   * `current`: nothing to do; `migrated`: migrations ran; `locked`: another run holds the lock;
   * `incomplete`: a migration did part of its work and the next call continues (`to` is the last
   * version stamped).
   */
  status: "current" | "migrated" | "locked" | "incomplete";
  from: number;
  to: number;
  /** The `to` of every migration that ran. */
  ran: number[];
}

/**
 * Minimum time between two writes of `schema_version` within one run. Cloudflare KV allows one
 * write per second to the same key; a faster write may fail with `429`.
 */
export const SCHEMA_STAMP_INTERVAL_MS = 1000;

export interface RunMigrationsOptions {
  migrations?: readonly Migration[];
  target?: number;
  /** The clock in milliseconds (default `Date.now`; tests inject one). */
  now?: () => number;
  /** Waits for the given milliseconds (default `setTimeout`; tests inject one). */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Keep a single slow rebuild covered. Drain any in-flight renewal before checking progress
 * or releasing the lock, even when the step throws. A failed renewal stops the timer and
 * invalidates the step's result.
 */
async function runStep(
  migration: Migration,
  env: MigrateEnv,
  renew: () => Promise<void>,
  now: Date,
): Promise<MigrationOutcome> {
  let pending: Promise<void> | undefined;
  let failure: { error: unknown } | undefined;
  const timer = setInterval(
    () => {
      if (pending) return;
      pending = renew().then(
        () => {
          pending = undefined;
        },
        (error: unknown) => {
          clearInterval(timer);
          failure = { error };
        },
      );
    },
    (MIGRATE_LOCK_TTL * 1000) / 2,
  );
  let result: MigrationOutcome;
  try {
    result = await migration.run(env, now);
  } finally {
    clearInterval(timer);
    await pending;
  }
  if (failure) throw failure.error;
  return result;
}

/**
 * Runs the migrations above the stored schema version up to `target` (default
 * {@link SCHEMA_VERSION}). A stored version above the target (an older Worker deployed over
 * newer data) is left alone. The version is read again once the lock is held: if another isolate
 * finished in between, nothing runs and the result is `current`.
 * Check the lease and the last known schema before starting a step or writing progress.
 * KV has no compare-and-swap, so these checks detect observed changes only.
 *
 * `schema_version` is written sparingly because of the KV same-key limit
 * ({@link SCHEMA_STAMP_INTERVAL_MS}): an intermediate stamp (after a step that is not the last
 * due one, so that a later failure resumes from there) only when the interval has passed since
 * the run started or since the previous write, and the final stamp (the target, or the last
 * completed step when a migration reports `incomplete`) once, after waiting out the remainder of
 * the interval when this run wrote the key a moment earlier. A failed final write counts as
 * success when the key already holds the value.
 */
export async function runMigrations(
  env: MigrateEnv,
  options: RunMigrationsOptions = {},
): Promise<MigrationResult> {
  const now = options.now ?? Date.now;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const migrations = [...(options.migrations ?? MIGRATIONS)].sort((a, b) => a.to - b.to);
  const target = options.target ?? SCHEMA_VERSION;
  const first = await readSchemaVersion(env);
  if (first >= target) return { status: "current", from: first, to: first, ran: [] };

  if ((await env.AUTH.get(MIGRATE_LOCK_KEY)) !== null) {
    return { status: "locked", from: first, to: first, ran: [] };
  }
  const token = crypto.randomUUID();
  await env.AUTH.put(MIGRATE_LOCK_KEY, token, { expirationTtl: MIGRATE_LOCK_TTL });
  let lockWritten = now();

  const ran: number[] = [];
  let incomplete = false;
  let from: number;
  try {
    // Time of the run's last `schema_version` write, or of the start while it wrote none.
    let lastStamp = now();
    let wrote = false;
    from = await readSchemaVersion(env);
    let stamped = from;
    if (from >= target) return { status: "current", from, to: from, ran: [] };
    async function checkProgress(): Promise<void> {
      const [holder, version] = await Promise.all([
        env.AUTH.get(MIGRATE_LOCK_KEY),
        readSchemaVersion(env),
      ]);
      if (holder !== token || now() - lockWritten >= MIGRATE_LOCK_TTL * 1000) {
        throw new Error("Migration lock lost or expired");
      }
      if (version > stamped) throw new Error("Migration schema advanced in another run");
    }

    async function renew(): Promise<void> {
      await checkProgress();
      if (now() - lockWritten < SCHEMA_STAMP_INTERVAL_MS) return;
      await env.AUTH.put(MIGRATE_LOCK_KEY, token, { expirationTtl: MIGRATE_LOCK_TTL });
      lockWritten = now();
    }

    const due = migrations.filter((m) => m.to > from && m.to <= target);
    for (const [i, migration] of due.entries()) {
      await renew();
      if ((await runStep(migration, env, renew, new Date(now()))) === "incomplete") {
        incomplete = true;
        break;
      }
      ran.push(migration.to);
      if (i < due.length - 1 && now() - lastStamp >= SCHEMA_STAMP_INTERVAL_MS) {
        await checkProgress();
        await env.AUTH.put(SCHEMA_VERSION_KEY, String(migration.to));
        stamped = migration.to;
        wrote = true;
        lastStamp = now();
      }
    }
    const finalVersion = incomplete ? (ran.at(-1) ?? from) : target;
    if (finalVersion > stamped) {
      const remaining = SCHEMA_STAMP_INTERVAL_MS - (now() - lastStamp);
      if (wrote && remaining > 0) await sleep(remaining);
      await checkProgress();
      try {
        await env.AUTH.put(SCHEMA_VERSION_KEY, String(finalVersion));
      } catch (err) {
        // The write may have gone through (or another isolate finished): trust the stored value.
        if ((await readSchemaVersion(env)) < finalVersion) throw err;
      }
    }
  } finally {
    try {
      if ((await env.AUTH.get(MIGRATE_LOCK_KEY)) === token) await env.AUTH.delete(MIGRATE_LOCK_KEY);
    } catch {
      // Best effort: the lock expires by itself (TTL) and must not fail a finished migration.
    }
  }
  if (incomplete) return { status: "incomplete", from, to: ran.at(-1) ?? from, ran };
  return { status: "migrated", from, to: target, ran };
}

let migrated = false;
let pending: Promise<void> | null = null;

/**
 * Runs the migrations once per isolate, blocking the first request(s) until they finish;
 * concurrent requests share one run. A failed run is retried on the next request, and so is one
 * skipped because another isolate holds the lock or one that stopped `incomplete` (each call
 * continues where the last stopped). Resolves to whether this isolate is migrated; while it is
 * not, the Worker answers `503 migration_in_progress`.
 */
export async function ensureMigrated(env: MigrateEnv): Promise<boolean> {
  if (migrated) return true;
  pending ??= runMigrations(env).then(
    (result) => {
      migrated = result.status === "current" || result.status === "migrated";
      pending = null;
    },
    (err: unknown) => {
      pending = null;
      throw err;
    },
  );
  await pending;
  return migrated;
}

/**
 * Whether the data is at this Worker's schema, without running anything (the bucket is not the
 * installation's own, so no migration may run): this isolate migrated, or KV says so.
 */
export async function isSchemaCurrent(env: Pick<Env, "AUTH">): Promise<boolean> {
  return migrated || (await readSchemaVersion(env)) >= SCHEMA_VERSION;
}

/** Forgets that this isolate has migrated (for tests). */
export function resetMigrationState(): void {
  migrated = false;
  pending = null;
}
