/** The `/x/` admin API: raw bucket operations for the scripts, and the experiments. */
import { presignPut, presignRead, sha256HexToBase64 } from "../../../src/core/presign";
import { handleBulk } from "./bulk";
import { runExperiment } from "./experiments/index";
import { type Env, HttpError, fromHex, json, toHex } from "./http";

type Body = Record<string, unknown>;

function str(body: Body, field: string): string {
  const value = body[field];
  if (typeof value !== "string" || value === "") {
    throw new HttpError(400, "bad_request", `"${field}" must be a non-empty string.`);
  }
  return value;
}

function target(env: Env, key: string) {
  return {
    endpoint: env.S3_ENDPOINT,
    bucket: env.R2_BUCKET_NAME,
    key,
    accessKeyId: env.S3_ACCESS_KEY_ID,
    secretAccessKey: env.S3_SECRET_ACCESS_KEY,
  };
}

function checksumsHex(checksums: R2Checksums): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of ["md5", "sha1", "sha256", "sha384", "sha512"] as const) {
    const value = checksums[name];
    if (value !== undefined) out[name] = toHex(value);
  }
  return out;
}

/** Lists every key under a prefix (all pages), up to `limit`. */
export async function listKeys(
  bucket: R2Bucket,
  prefix: string,
  limit = Infinity,
): Promise<{ keys: { key: string; size: number }[]; truncated: boolean }> {
  const keys: { key: string; size: number }[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix, cursor, limit: Math.min(1000, limit - keys.length) });
    keys.push(...page.objects.map((o) => ({ key: o.key, size: o.size })));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor !== undefined && keys.length < limit);
  return { keys, truncated: cursor !== undefined };
}

/** Deletes keys in batches of 1000 (the binding's limit per call). */
export async function deleteKeys(bucket: R2Bucket, keys: string[]): Promise<void> {
  for (let i = 0; i < keys.length; i += 1000) await bucket.delete(keys.slice(i, i + 1000));
}

const operations: Record<string, (env: Env, body: Body) => Promise<unknown>> = {
  async "presign-put"(env, body) {
    const size = body.size;
    if (typeof size !== "number") throw new HttpError(400, "bad_request", '"size" is required.');
    const signed = await presignPut({
      ...target(env, str(body, "key")),
      contentLength: size,
      sha256Base64: sha256HexToBase64(str(body, "sha256")),
    });
    return { url: signed.url, headers: signed.headers, expires: signed.expires.toISOString() };
  },

  async "presign-read"(env, body) {
    const method = body.method ?? "GET";
    if (method !== "GET" && method !== "HEAD") {
      throw new HttpError(400, "bad_request", '"method" must be GET or HEAD.');
    }
    const { url } = await presignRead({ ...target(env, str(body, "key")), method });
    return { url };
  },

  async head(env, body) {
    const object = await env.BUCKET.head(str(body, "key"));
    if (object === null) return { exists: false };
    return {
      exists: true,
      size: object.size,
      etag: object.etag,
      uploaded: object.uploaded.toISOString(),
      checksums: checksumsHex(object.checksums),
      httpMetadata: object.httpMetadata ?? {},
      customMetadata: object.customMetadata ?? {},
    };
  },

  async put(env, body) {
    let value: string | ArrayBuffer;
    if (typeof body.base64 === "string") {
      value = Uint8Array.from(atob(body.base64), (c) => c.charCodeAt(0)).buffer;
    } else if (typeof body.text === "string") {
      value = body.text;
    } else {
      throw new HttpError(400, "bad_request", 'One of "text" and "base64" is required.');
    }
    const options: R2PutOptions = {};
    if (typeof body.contentType === "string") {
      options.httpMetadata = { contentType: body.contentType };
    }
    // Optional on purpose: without it the object has no SHA-256 stored ("no checksum" case).
    if (typeof body.sha256 === "string") options.sha256 = fromHex(body.sha256);
    const object = await env.BUCKET.put(str(body, "key"), value, options);
    return { etag: object.etag };
  },

  /** Simulates a backup restore: the binding reads one object and writes it under another key. */
  async copy(env, body) {
    const source = await env.BUCKET.get(str(body, "from"));
    if (source === null) throw new HttpError(404, "not_found", "Source object not found.");
    const options: R2PutOptions = { httpMetadata: source.httpMetadata };
    let value: ReadableStream | ArrayBuffer = source.body;
    if (body.withChecksum === true) {
      if (source.checksums.sha256 !== undefined) {
        options.sha256 = source.checksums.sha256;
      } else {
        // The source has none stored: hash the bytes in memory (fine for the spike's sizes).
        value = await source.arrayBuffer();
        options.sha256 = await crypto.subtle.digest("SHA-256", value);
      }
    }
    const object = await env.BUCKET.put(str(body, "to"), value, options);
    return { etag: object.etag, size: object.size };
  },

  async delete(env, body) {
    let keys: string[];
    if (Array.isArray(body.keys)) {
      keys = body.keys.filter((k): k is string => typeof k === "string");
    } else {
      keys = (await listKeys(env.BUCKET, str(body, "prefix"))).keys.map((k) => k.key);
    }
    await deleteKeys(env.BUCKET, keys);
    return { deleted: keys.length };
  },

  async list(env, body) {
    const limit = typeof body.limit === "number" && body.limit > 0 ? body.limit : 1000;
    const prefix = typeof body.prefix === "string" ? body.prefix : "";
    return listKeys(env.BUCKET, prefix, limit);
  },

  /** The cost of the fallback path: the Worker hashes the object itself. */
  async hash(env, body) {
    const started = Date.now();
    const object = await env.BUCKET.get(str(body, "key"));
    if (object === null) throw new HttpError(404, "not_found", "Object not found.");
    const digest = new crypto.DigestStream("SHA-256");
    await object.body.pipeTo(digest);
    return { sha256: toHex(await digest.digest), size: object.size, ms: Date.now() - started };
  },
};

export async function handleAdmin(request: Request, env: Env, path: string): Promise<Response> {
  if (request.method !== "POST") {
    return json({ error: "method_not_allowed", message: "Use POST." }, 405, { Allow: "POST" });
  }
  // The bulk endpoints read the body themselves: they measure and limit its size in bytes.
  if (path === "/x/bulk-init") return handleBulk(request, env, "init");
  if (path === "/x/bulk-commit") return handleBulk(request, env, "commit");
  let body: Body = {};
  const text = await request.text();
  if (text.trim() !== "") {
    try {
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error();
      body = parsed as Body;
    } catch {
      throw new HttpError(400, "bad_request", "The body must be a JSON object.");
    }
  }
  const name = path.slice("/x/".length);
  if (name.startsWith("experiments/")) {
    const report = await runExperiment(name.slice("experiments/".length), env, body);
    if (report === null) throw new HttpError(404, "not_found", "Unknown experiment.");
    return json(report);
  }
  const operation = Object.hasOwn(operations, name) ? operations[name] : undefined;
  if (operation === undefined) throw new HttpError(404, "not_found", "Unknown endpoint.");
  return json(await operation(env, body));
}
