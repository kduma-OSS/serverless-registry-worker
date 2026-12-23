/** Pruning untagged versions over the API, and what that leaves of signatures and SBOMs. */

import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCredential } from "../../src/core/admin";
import { issueLoginToken } from "../../src/core/auth";
import { cleanup } from "../../src/core/cron";
import type { Grant } from "../../src/core/grants";
import { pruneRepository } from "../../src/core/repository/operations";
import { MAX_CANDIDATES } from "../../src/core/repository/state";
import { record } from "../../src/core/repository/state";
import { readPackagesMeta } from "../../src/core/storage";
import { ociAdapter } from "../../src/adapters/oci";
import {
  buildx,
  cosignBundle,
  cosignLegacy,
  type OciImage,
  orasSbom,
  singleArch,
  untaggedName,
} from "../fixtures/oci/images";
import {
  damage,
  keysOf,
  LATER,
  leftovers,
  NAME,
  NOW,
  patchState,
  stateOf,
  uploadId,
} from "../support/repository";
import { call, credential, ORIGIN } from "./helpers";
import { type Answer, publishImage, send } from "./ociPublish";

const BASE = "packages/oci/acme%2Fapi";
const PRUNE = `${BASE}/prune`;
const DAY = 24 * 60 * 60 * 1000;
const grants = (versions = "*", pattern = "acme/*"): Grant[] => [
  { eco: "oci", package: pattern, versions },
];

const NAMED = await buildx(10);
const TAGGED = await singleArch([20]);
const OLD = await singleArch([21, 22]);
const OLD_2 = await singleArch([21, 23]);
const YOUNG = await singleArch([24]);

let publisher: string;
let reader: string;
let admin: string;
let deleter: string;

const at = (daysAgo: number) => vi.setSystemTime(new Date(NOW.getTime() - daysAgo * DAY));

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  const keys = (await keysOf(env.R2_BUCKET)).filter((key) => key !== "_meta/installation.json");
  if (keys.length > 0) await env.R2_BUCKET.delete(keys);
  at(40);
  publisher = await credential("publisher", "publish", grants());
  reader = await credential("reader", "read", grants());
  admin = await credential("root", "admin");
  deleter = await credential("deleter", "delete", grants());
  await publishImage(publisher, NAMED, "1.0.0");
  await publishImage(publisher, TAGGED, untaggedName(TAGGED), ["stable"]);
  // The tag left the old ones on the same day.
  await publishImage(publisher, OLD, untaggedName(OLD), ["edge"]);
  await publishImage(publisher, OLD_2, untaggedName(OLD_2), ["edge"]);
  expect((await send("DELETE", `${BASE}/tags/edge`, publisher)).status).toBeLessThan(300);
  at(5);
  await publishImage(publisher, YOUNG, untaggedName(YOUNG), ["edge"]);
  await publishImage(publisher, await singleArch([25]), "2.0.0", ["edge"]);
  at(0);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const prune = (body: unknown = { olderThanDays: 30 }, token = deleter, overrides = {}) =>
  send("POST", PRUNE, token, body, overrides);
const outcome = ({ status, body }: Answer) => `${status} ${String(body.error ?? "")}`.trim();
const versions = async () => Object.keys((await stateOf(env.R2_BUCKET)).versions).sort();
const OLD_NAMES = [untaggedName(OLD), untaggedName(OLD_2)].sort();

const refer = (of: OciImage, version = untaggedName(of)) => publishImage(publisher, of, version);
async function referrers(subject: string): Promise<string[]> {
  const path = `/v2/acme/api/referrers/${subject}`;
  const response = await call("GET", path, { token: reader });
  const { manifests } = await response.json<{ manifests: { digest: string }[] }>();
  return manifests.map(({ digest }) => digest).sort();
}

describe("POST …/prune", () => {
  it("deletes the old untagged versions, and says what a dry run would delete", async () => {
    const before = await stateOf(env.R2_BUCKET);
    const answer = {
      eco: "oci",
      name: NAME,
      olderThanDays: 30,
      deletedVersions: OLD_NAMES,
      cursor: null,
    };
    const dry = await prune({ olderThanDays: 30, dryRun: true });
    expect(dry).toMatchObject({ status: 200, body: { ...answer, dryRun: true } });
    expect(await stateOf(env.R2_BUCKET)).toEqual(before);

    const { status, body } = await prune();
    expect({ status, body }).toEqual({ status: 200, body: { ...answer, dryRun: false } });
    const left = ["1.0.0", "2.0.0", untaggedName(TAGGED), untaggedName(YOUNG)].sort();
    expect(await versions()).toEqual(left);
    expect([...((await readPackagesMeta(env)).oci[NAME]?.names ?? [])].sort()).toEqual(left);
    expect((await prune()).body.deletedVersions).toEqual([]);
    expect(await damage(env.R2_BUCKET)).toEqual([]);
    await cleanup(env, LATER);
    const garbage = await leftovers(env.R2_BUCKET, []);
    expect(garbage.filter((problem) => !problem.startsWith("left over: _meta/"))).toEqual([]);
  });

  it("keeps an old version for the whole period after its tag moved away", async () => {
    const target = { version: untaggedName(OLD), digest: OLD.root.digest };
    expect((await send("PUT", `${BASE}/tags/current`, publisher, target)).status).toBe(200);
    at(-1);
    const other = { version: "1.0.0", digest: NAMED.root.digest };
    expect((await send("PUT", `${BASE}/tags/current`, publisher, other)).status).toBe(200);
    expect((await prune()).body.deletedVersions).toEqual([untaggedName(OLD_2)]);
    at(-31);
    expect((await prune({ olderThanDays: 30, dryRun: true })).body.deletedVersions).toContain(
      untaggedName(OLD),
    );
  });

  it("takes every age with 0 days", async () => {
    const { body } = await prune({ olderThanDays: 0 });
    expect(body.deletedVersions).toEqual([...OLD_NAMES, untaggedName(YOUNG)].sort());
  });

  it("takes the period from the setting, which the request overrides", async () => {
    expect(outcome(await prune({}))).toBe("400 invalid_request");
    const set = { OCI_UNTAGGED_RETENTION_DAYS: "3" };
    expect((await prune({ dryRun: true }, deleter, set)).body).toMatchObject({
      olderThanDays: 3,
      deletedVersions: [...OLD_NAMES, untaggedName(YOUNG)].sort(),
    });
    const both = await prune({ dryRun: true, olderThanDays: 41 }, deleter, set);
    expect(both.body).toMatchObject({ olderThanDays: 41, deletedVersions: [] });
  });

  it("works in steps, which the cursor continues", async () => {
    const target = { adapter: ociAdapter, name: NAME, now: NOW, publicUrl: ORIGIN };
    for (const dryRun of [true, false]) {
      const found: string[] = [];
      let steps = 0;
      let cursor: string | null = null;
      do {
        const body = { olderThanDays: 0, dryRun, cursor };
        const step = await pruneRepository(env, target, body, { versions: 2, preview: 2 });
        found.push(...step.deletedVersions);
        ({ cursor } = step);
        steps++;
      } while (cursor !== null && steps < 9);
      expect(found).toEqual([...OLD_NAMES, untaggedName(YOUNG)].sort());
      expect(steps).toBe(2);
    }
    expect(await versions()).toHaveLength(3);
  });

  it("refuses to run in circles when there are too many candidates", async () => {
    const candidates = record(
      Array.from({ length: MAX_CANDIDATES }, (_, i): [string, number] => [
        `sha256/${i.toString(16).padStart(64, "0")}/${uploadId("C")}`,
        1,
      ]),
    );
    await patchState(env.R2_BUCKET, () => ({ candidates }));
    const refused = await prune();
    expect(outcome(refused)).toBe("429 rate_limited");
    expect(refused.headers.get("retry-after")).not.toBeNull();
    expect(await versions()).toHaveLength(6);
    // Once they are past their grace period the prune itself makes room.
    vi.setSystemTime(LATER);
    const first = await prune();
    expect(first).toMatchObject({ status: 200, body: { deletedVersions: [] } });
    expect(first.body.cursor).toEqual(expect.any(String));
    const second = await prune({ olderThanDays: 30, cursor: first.body.cursor });
    expect(second.body.deletedVersions).toEqual(OLD_NAMES);
  });

  it("checks the request", async () => {
    for (const body of [
      { olderThanDays: -1 },
      { olderThanDays: 1.5 },
      { olderThanDays: "30" },
      { olderThanDays: null },
      { olderThanDays: 30, dryRun: "yes" },
      { olderThanDays: 30, cursor: "x" },
      { olderThanDays: 30, cursor: encodeURIComponent('{"after":1}') },
    ]) {
      expect(outcome(await prune(body)), JSON.stringify(body)).toBe("400 invalid_request");
    }
    const elsewhere = (path: string) =>
      send("POST", `packages/${path}/prune`, admin, { olderThanDays: 1 });
    expect(outcome(await elsewhere("oci/acme%2Fnone"))).toBe("404 not_found");
    expect(outcome(await elsewhere("npm/x"))).toBe("404 not_found");
    expect(await versions()).toHaveLength(6);
  });

  it("answers 429 while the repository is being deleted, also for a dry run", async () => {
    await patchState(env.R2_BUCKET, () => ({ purge: { id: "p" } }));
    expect(outcome(await prune())).toBe("429 rate_limited");
    expect(outcome(await prune({ olderThanDays: 1, dryRun: true }))).toBe("429 rate_limited");
  });

  it("needs the delete role with a grant for all versions, or admin", async () => {
    const refused: [string, string][] = [
      ["no delete role", publisher],
      ["read only", reader],
      ["some versions", await credential("some", "delete", grants("1.*"))],
      ["another repository", await credential("other", "delete", grants("*", "acme/web"))],
    ];
    for (const [who, token] of refused) {
      expect(outcome(await prune(undefined, token)), who).toBe("403 forbidden");
    }
    expect(outcome(await prune(undefined, "nobody:key.x"))).toBe("401 unauthorized");
    expect(await versions()).toHaveLength(6);
    expect((await prune(undefined, admin)).status).toBe(200);
  });

  it("cannot be done with a login token, not even one that may delete the repository", async () => {
    const { credential: person } = await createCredential(
      env,
      {
        project: "person",
        kind: "admin",
        secret: { type: "login", password: "correct-horse-battery" },
      },
      NOW,
    );
    const token = await issueLoginToken(
      env,
      "person",
      person.auth[0]?.id ?? "",
      NOW.getTime() + 900_000,
      undefined,
      [{ op: "delete", eco: "oci", package: NAME }],
    );
    expect(outcome(await prune(undefined, token))).toBe("403 forbidden");
    expect((await send("DELETE", BASE, token)).status).toBe(200);
  });
});

describe("signatures and SBOMs", () => {
  /** Signs an image, its SBOM and one of its platforms, the old way, too. */
  async function sign(of: OciImage) {
    const signature = await cosignBundle(of.root);
    const sbom = await orasSbom(of.root);
    const legacy = await cosignLegacy(of.root);
    expect((await refer(signature)).status).toBe(201);
    expect((await refer(sbom)).status).toBe(201);
    expect((await refer(legacy, `sha256-${of.root.hex}.sig`)).status).toBe(201);
    const attached = [signature, sbom, legacy].map(({ root }) => root.digest).sort();
    // Of the SBOM, not of the image.
    const nested = await cosignBundle(sbom.root, 41);
    expect((await refer(nested)).status).toBe(201);
    return { attached, sbom: sbom.root.digest, nested: nested.root.digest };
  }

  it.each(["prune", "retention"])("%s keeps those of live images only", async (how) => {
    at(35);
    const live = new Map<string, Awaited<ReturnType<typeof sign>>>();
    for (const of of [NAMED, TAGGED, YOUNG]) live.set(of.root.digest, await sign(of));
    // A platform manifest is a subject like any other.
    const platform = NAMED.blobs.find((b) => b.role === "manifest" && b !== NAMED.root);
    if (platform === undefined) throw new Error("The index has no platforms.");
    const sbom = await orasSbom(platform);
    await refer(sbom);
    const gone = await sign(OLD);
    at(0);

    if (how === "prune") expect((await prune()).body.deletedVersions).toEqual(OLD_NAMES);
    else {
      const set = { ...env, OCI_UNTAGGED_RETENTION_DAYS: "30" };
      expect((await cleanup(set, NOW)).prunedVersions).toBe(2);
    }

    for (const [subject, { attached, sbom: nestedIn, nested }] of live) {
      expect(await referrers(subject)).toEqual(attached);
      expect(await referrers(nestedIn)).toEqual([nested]);
    }
    expect(await referrers(platform.digest)).toEqual([sbom.root.digest]);
    expect(await referrers(OLD.root.digest)).toEqual([]);
    expect(await referrers(gone.sbom)).toEqual([]);
    const digests = Object.values((await stateOf(env.R2_BUCKET)).versions).map((v) => v.digest);
    for (const digest of [...gone.attached, gone.nested]) expect(digests).not.toContain(digest);
    expect(await damage(env.R2_BUCKET)).toEqual([]);
  });
});
