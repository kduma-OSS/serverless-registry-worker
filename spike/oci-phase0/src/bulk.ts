/**
 * `/x/bulk-init` and `/x/bulk-commit`: one publish of a whole image graph in two Worker
 * invocations, to measure the plan's limits (512 files, 64 manifests, 4 MiB per request).
 *
 * Both take `{ repo, tag?, root, manifests: [{ digest, mediaType, body }], files: [{ digest, size }] }`
 * (`body` is the base64 of the exact manifest bytes) and validate it the same way.
 */
import { presignPut, sha256HexToBase64 } from "../../../src/core/presign";
import { type Env, HttpError, errorMessage, fromHex, json, toHex } from "./http";

export const MAX_REQUEST_BYTES = 4 * 1024 * 1024;
const HEAD_BATCH = 16;
const PUT_BATCH = 16;
/** Never written: a `head` of it is the cheapest I/O that lets `Date.now()` advance. */
const CLOCK_KEY = "x/bulk/clock";
const CLOCK_NOTE =
  "Date.now() only advances across I/O in Workers: one BUCKET.head of a key that does not " +
  "exist runs after each CPU-only phase so the clock moves. Phase times are approximate and " +
  "include that head; use cpuTime/wallTime of `wrangler tail` for the real cost.";

const DIGEST = /^sha256:([0-9a-f]{64})$/;
const REPO = /^[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*$/;
const TAG = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

interface ManifestEntry {
  digest: string;
  hex: string;
  mediaType: string;
  bytes: Uint8Array<ArrayBuffer>;
  doc: Record<string, unknown>;
}

interface FileEntry {
  digest: string;
  hex: string;
  size: number;
}

interface Publish {
  repo: string;
  tag: string | undefined;
  root: string;
  manifests: Map<string, ManifestEntry>;
  files: Map<string, FileEntry>;
}

type Kind = "init" | "commit";

const bad = (message: string): HttpError => new HttpError(400, "bad_request", message);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function digestHex(value: unknown, where: string): string {
  const hex = typeof value === "string" ? DIGEST.exec(value)?.[1] : undefined;
  if (hex === undefined) throw bad(`${where}: "digest" must be sha256:<64 lower-case hex>.`);
  return hex;
}

function decodeBase64(value: unknown, where: string): Uint8Array<ArrayBuffer> {
  if (typeof value !== "string") throw bad(`${where}: "body" must be a base64 string.`);
  try {
    return Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
  } catch {
    throw bad(`${where}: "body" is not valid base64.`);
  }
}

/** Shape checks, base64 decoding, digest verification and JSON parsing of the manifests. */
async function parsePublish(body: unknown): Promise<Publish> {
  if (!isRecord(body)) throw bad("The body must be a JSON object.");
  const { repo, tag, root } = body;
  if (typeof repo !== "string" || repo.length > 255 || !REPO.test(repo)) {
    throw bad('"repo" must be a repository name (lower-case path segments).');
  }
  if (tag !== undefined && (typeof tag !== "string" || !TAG.test(tag))) {
    throw bad('"tag" must be a valid tag when given.');
  }
  if (typeof root !== "string" || !DIGEST.test(root)) {
    throw bad('"root" must be sha256:<64 lower-case hex>.');
  }
  if (!Array.isArray(body.manifests) || body.manifests.length === 0) {
    throw bad('"manifests" must be a non-empty array.');
  }
  if (!Array.isArray(body.files)) throw bad('"files" must be an array.');

  const manifests = new Map<string, ManifestEntry>();
  for (const [i, entry] of body.manifests.entries()) {
    const where = `manifests[${i}]`;
    if (!isRecord(entry)) throw bad(`${where} must be an object.`);
    const hex = digestHex(entry.digest, where);
    const digest = `sha256:${hex}`;
    if (typeof entry.mediaType !== "string" || entry.mediaType === "") {
      throw bad(`${where}: "mediaType" must be a non-empty string.`);
    }
    if (manifests.has(digest)) throw bad(`${where}: manifest ${digest} is declared twice.`);
    const bytes = decodeBase64(entry.body, where);
    const actual = toHex(await crypto.subtle.digest("SHA-256", bytes));
    if (actual !== hex) {
      throw bad(
        `${where}: manifest digest mismatch: declared ${digest}, body is sha256:${actual}.`,
      );
    }
    let doc: unknown;
    try {
      doc = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
    } catch {
      throw bad(`${where}: manifest ${digest} is not valid JSON.`);
    }
    if (!isRecord(doc)) throw bad(`${where}: manifest ${digest} is not a JSON object.`);
    manifests.set(digest, { digest, hex, mediaType: entry.mediaType, bytes, doc });
  }

  const files = new Map<string, FileEntry>();
  for (const [i, entry] of body.files.entries()) {
    const where = `files[${i}]`;
    if (!isRecord(entry)) throw bad(`${where} must be an object.`);
    const hex = digestHex(entry.digest, where);
    const digest = `sha256:${hex}`;
    const size = entry.size;
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) {
      throw bad(`${where}: "size" must be a non-negative integer.`);
    }
    if (files.has(digest)) throw bad(`${where}: file ${digest} is declared twice.`);
    if (manifests.has(digest)) throw bad(`${where}: ${digest} is declared as manifest and file.`);
    files.set(digest, { digest, hex, size });
  }
  return { repo, tag, root, manifests, files };
}

function descriptor(value: unknown, where: string): { digest: string; size: number } {
  if (!isRecord(value)) throw bad(`${where} is not a descriptor.`);
  digestHex(value.digest, where);
  const size = value.size;
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) {
    throw bad(`${where}: descriptor without a valid "size".`);
  }
  return { digest: value.digest as string, size };
}

/**
 * Walks root → (index → manifests) → config + layers. Depth is at most 2: an index may not
 * contain another index. Everything referenced must be declared and everything declared must be
 * reachable.
 */
function walk(publish: Publish): void {
  const { root, manifests, files } = publish;
  const reachedManifests = new Set<string>();
  const reachedFiles = new Set<string>();

  const visitImage = (entry: ManifestEntry): void => {
    const { doc, digest } = entry;
    if (!Array.isArray(doc.layers) || doc.config === undefined) {
      throw bad(`manifest ${digest} is neither an index nor an image manifest.`);
    }
    const descriptors = [
      { where: `manifest ${digest}: config`, value: doc.config as unknown },
      ...doc.layers.map((value: unknown, i) => ({
        where: `manifest ${digest}: layers[${i}]`,
        value,
      })),
    ];
    for (const { where, value } of descriptors) {
      const d = descriptor(value, where);
      const file = files.get(d.digest);
      if (file === undefined) throw bad(`${where} ${d.digest} is not declared in "files".`);
      if (file.size !== d.size) {
        throw bad(
          `${where} ${d.digest}: size mismatch: the manifest says ${d.size}, "files" says ${file.size}.`,
        );
      }
      reachedFiles.add(d.digest);
    }
  };

  const rootEntry = manifests.get(root);
  if (rootEntry === undefined) throw bad(`root ${root} is not in "manifests".`);
  reachedManifests.add(root);
  if (Array.isArray(rootEntry.doc.manifests)) {
    for (const [i, value] of rootEntry.doc.manifests.entries()) {
      const where = `index ${root}: manifests[${i}]`;
      const d = descriptor(value, where);
      const child = manifests.get(d.digest);
      if (child === undefined) throw bad(`${where} ${d.digest} is not in "manifests".`);
      if (child.bytes.byteLength !== d.size) {
        throw bad(
          `${where} ${d.digest}: size mismatch: the index says ${d.size}, the body has ${child.bytes.byteLength} bytes.`,
        );
      }
      if (Array.isArray(child.doc.manifests)) {
        throw bad(`${where} ${d.digest} is a nested index (maximum depth is 2).`);
      }
      reachedManifests.add(d.digest);
      visitImage(child);
    }
  } else {
    visitImage(rootEntry);
  }

  for (const digest of manifests.keys()) {
    if (!reachedManifests.has(digest)) throw bad(`manifest ${digest} is not reachable from root.`);
  }
  for (const digest of files.keys()) {
    if (!reachedFiles.has(digest)) throw bad(`file ${digest} is not reachable from root.`);
  }
}

const blobKey = (repo: string, hex: string): string => `blobs/${repo}/sha256/${hex}`;

/** Lets the Worker clock advance (see CLOCK_NOTE) and returns the new time. */
async function tick(env: Env): Promise<number> {
  await env.BUCKET.head(CLOCK_KEY);
  return Date.now();
}

/** Runs `fn` over `items`, `size` at a time. */
async function inBatches<T>(items: T[], size: number, fn: (item: T) => Promise<void>) {
  for (let i = 0; i < items.length; i += size) {
    await Promise.all(items.slice(i, i + size).map(fn));
  }
}

async function init(env: Env, body: unknown, requestBytes: number, started: number) {
  const publish = await parsePublish(body);
  const verified = await tick(env);
  walk(publish);
  const walked = await tick(env);
  const uploads: { digest: string; url: string; headers: Record<string, string> }[] = [];
  try {
    for (const file of publish.files.values()) {
      const signed = await presignPut({
        endpoint: env.S3_ENDPOINT,
        bucket: env.R2_BUCKET_NAME,
        key: blobKey(publish.repo, file.hex),
        accessKeyId: env.S3_ACCESS_KEY_ID,
        secretAccessKey: env.S3_SECRET_ACCESS_KEY,
        contentLength: file.size,
        sha256Base64: sha256HexToBase64(file.hex),
      });
      uploads.push({ digest: file.digest, url: signed.url, headers: signed.headers });
    }
  } catch (e) {
    return {
      status: 500,
      body: {
        ok: false,
        error: errorMessage(e),
        stage: "presign",
        completedPresigns: uploads.length,
      },
    };
  }
  const presigned = await tick(env);
  return {
    status: 200,
    body: {
      uploads,
      counts: { manifests: publish.manifests.size, files: publish.files.size, requestBytes },
      timing: {
        verifyMs: verified - started,
        walkMs: walked - verified,
        presignMs: presigned - walked,
        totalMs: presigned - started,
      },
      note: CLOCK_NOTE,
    },
  };
}

async function commit(env: Env, body: unknown, requestBytes: number, started: number) {
  const publish = await parsePublish(body);
  walk(publish);
  const validated = await tick(env);

  const failures = {
    missing: [] as string[],
    sizeMismatch: [] as { digest: string; expected: number; actual: number }[],
    noChecksum: [] as string[],
    checksumMismatch: [] as { digest: string; stored: string }[],
  };
  const counts = { heads: 0, manifestPuts: 0, tagPuts: 0, r2Operations: 1, requestBytes };
  let stage = "head";
  try {
    await inBatches([...publish.files.values()], HEAD_BATCH, async (file) => {
      const object = await env.BUCKET.head(blobKey(publish.repo, file.hex));
      counts.heads++;
      if (object === null) {
        failures.missing.push(file.digest);
      } else if (object.size !== file.size) {
        failures.sizeMismatch.push({
          digest: file.digest,
          expected: file.size,
          actual: object.size,
        });
      } else if (object.checksums.sha256 === undefined) {
        failures.noChecksum.push(file.digest);
      } else if (toHex(object.checksums.sha256) !== file.hex) {
        failures.checksumMismatch.push({
          digest: file.digest,
          stored: `sha256:${toHex(object.checksums.sha256)}`,
        });
      }
    });
    const headed = Date.now();
    const ok =
      failures.missing.length === 0 &&
      failures.sizeMismatch.length === 0 &&
      failures.noChecksum.length === 0 &&
      failures.checksumMismatch.length === 0;

    if (ok) {
      stage = "put";
      const putManifest = async (m: ManifestEntry): Promise<void> => {
        await env.BUCKET.put(blobKey(publish.repo, m.hex), m.bytes, {
          httpMetadata: { contentType: m.mediaType },
          sha256: fromHex(m.hex),
        });
        counts.manifestPuts++;
      };
      const children = [...publish.manifests.values()].filter((m) => m.digest !== publish.root);
      await inBatches(children, PUT_BATCH, putManifest);
      // The root goes last: nothing is reachable from a tag or by digest before it is complete.
      const root = publish.manifests.get(publish.root);
      if (root !== undefined) {
        await putManifest(root);
        if (publish.tag !== undefined) {
          stage = "tag";
          await env.BUCKET.put(
            `tags/${publish.repo}/${publish.tag}`,
            JSON.stringify({ digest: root.digest, mediaType: root.mediaType }),
          );
          counts.tagPuts++;
        }
      }
    }
    const done = Date.now();
    counts.r2Operations = 1 + counts.heads + counts.manifestPuts + counts.tagPuts;
    return {
      // 409: the request is well-formed, the bucket is not in the state it describes.
      status: ok ? 200 : 409,
      body: {
        ok,
        failures,
        counts,
        timing: {
          validateMs: validated - started,
          headMs: headed - validated,
          putMs: done - headed,
          totalMs: done - started,
        },
        note: CLOCK_NOTE,
      },
    };
  } catch (e) {
    // Where R2 stops (for example at the subrequest limit) is a result of the measurement.
    return {
      status: 500,
      body: {
        ok: false,
        error: errorMessage(e),
        stage,
        completedHeads: counts.heads,
        completedManifestPuts: counts.manifestPuts,
        completedTagPuts: counts.tagPuts,
      },
    };
  }
}

/** Handles `POST /x/bulk-init` and `POST /x/bulk-commit`; logs one line per request. */
export async function handleBulk(request: Request, env: Env, kind: Kind): Promise<Response> {
  const raw = await request.arrayBuffer();
  const started = Date.now();
  const requestBytes = raw.byteLength;
  let files: number | null = null;
  let manifests: number | null = null;
  let status: number;
  let answer: unknown;
  try {
    if (requestBytes > MAX_REQUEST_BYTES) {
      throw new HttpError(
        413,
        "too_large",
        `The request has ${requestBytes} bytes; the limit is ${MAX_REQUEST_BYTES}.`,
      );
    }
    let body: unknown;
    try {
      body = JSON.parse(new TextDecoder().decode(raw));
    } catch {
      throw bad("The body must be a JSON object.");
    }
    if (isRecord(body)) {
      if (Array.isArray(body.files)) files = body.files.length;
      if (Array.isArray(body.manifests)) manifests = body.manifests.length;
    }
    const result =
      kind === "init"
        ? await init(env, body, requestBytes, started)
        : await commit(env, body, requestBytes, started);
    status = result.status;
    answer = result.body;
  } catch (e) {
    if (e instanceof HttpError) {
      status = e.status;
      answer = { error: e.code, message: e.message };
    } else {
      status = 500;
      answer = { ok: false, error: errorMessage(e), stage: "validate" };
    }
  }
  // For `wrangler tail`: matches the event (cpuTime, wallTime) to the request. No URLs, no secrets.
  console.log(JSON.stringify({ bulk: kind, files, manifests, requestBytes, status }));
  return json(answer, status);
}
