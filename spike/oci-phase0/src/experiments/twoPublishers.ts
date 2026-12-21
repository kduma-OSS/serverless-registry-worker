/**
 * Two publishers, two `init` for the same missing blob, one real upload. Each init gets its own
 * object key; a commit can only prove possession with its own object, or reuse an object that a
 * version inside its own publish scope already references.
 */
import { sha256Hex, toHex } from "../http";
import { type Experiment } from "./index";

interface Publisher {
  name: string;
  /** Version names this publisher may publish and therefore reuse objects from. */
  scope: string[];
}

interface Manifest {
  version: string;
  files: { digest: string; key: string }[];
}

export const twoPublishers: Experiment = async (env, prefix) => {
  const bucket = env.BUCKET;
  const bytes = new TextEncoder().encode("layer bytes of the two-publishers experiment");
  const hex = await sha256Hex(bytes.buffer as ArrayBuffer);
  const digest = `sha256:${hex}`;

  /** `init`: the blob is missing for this publisher, so it gets a fresh, unique object key. */
  const init = (): string => `${prefix}blobs/repo/sha256/${hex}/${crypto.randomUUID()}`;

  async function readManifests(): Promise<Manifest[]> {
    const list = await bucket.list({ prefix: `${prefix}manifests/` });
    const manifests: Manifest[] = [];
    for (const o of list.objects) {
      const object = await bucket.get(o.key);
      if (object !== null) manifests.push(await object.json<Manifest>());
    }
    return manifests;
  }

  /** Commit step 1 and 2 of the plan for one file (the state document is out of scope here). */
  async function commit(
    publisher: Publisher,
    version: string,
    ownKey: string,
  ): Promise<{ ok: boolean; via?: "existing" | "own upload"; reason?: string }> {
    let key: string | undefined;
    let via: "existing" | "own upload" | undefined;
    for (const manifest of await readManifests()) {
      const file = manifest.files.find((f) => f.digest === digest);
      if (file !== undefined && publisher.scope.includes(manifest.version)) {
        key = file.key;
        via = "existing";
      }
    }
    if (key === undefined) {
      const head = await bucket.head(ownKey);
      if (head === null) return { ok: false, reason: "own upload missing" };
      const stored = head.checksums.sha256;
      if (head.size !== bytes.length || stored === undefined) {
        return { ok: false, reason: "own upload has the wrong size or no SHA-256" };
      }
      if (toHex(stored) !== hex) return { ok: false, reason: "own upload has the wrong SHA-256" };
      key = ownKey;
      via = "own upload";
    }
    const manifest: Manifest = { version, files: [{ digest, key }] };
    await bucket.put(`${prefix}manifests/${version}.json`, JSON.stringify(manifest));
    return { ok: true, via };
  }

  const a: Publisher = { name: "A", scope: ["a-1.0.0", "a-1.0.1"] };
  const b: Publisher = { name: "B", scope: ["b-1.0.0"] };
  const keyA = init();
  const keyB = init();
  const distinctKeys = keyA !== keyB;

  // Only A uploads (the binding stands in for the presigned PUT; the checksum is stored).
  await bucket.put(keyA, bytes, { sha256: hex });

  const bBeforeA = await commit(b, "b-1.0.0", keyB);
  const aCommit = await commit(a, "a-1.0.0", keyA);
  // A's object is now referenced, but by a version outside B's scope: still no proof for B.
  const bAfterA = await commit(b, "b-1.0.0", keyB);
  // Inside the same scope, reuse without upload is the designed deduplication.
  const aReuse = await commit(a, "a-1.0.1", init());

  const ok =
    distinctKeys &&
    !bBeforeA.ok &&
    aCommit.ok &&
    aCommit.via === "own upload" &&
    !bAfterA.ok &&
    aReuse.ok &&
    aReuse.via === "existing";
  return {
    ok,
    summary: ok
      ? "distinct object keys per init; B cannot commit on A's upload before or after A commits; A reuses its own object"
      : "UNEXPECTED: see details",
    details: {
      distinctKeys,
      bCommitsWithoutUploadBeforeA: bBeforeA,
      aCommitsWithUpload: aCommit,
      bCommitsWithoutUploadAfterA: bAfterA,
      aSecondVersionWithoutUpload: aReuse,
      note:
        "The R2 half of this (a presigned URL is bound to one key, size and checksum) is " +
        "checked by scripts/r2-checks.mjs; here the upload goes through the binding.",
    },
  };
};
