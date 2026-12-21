/* global Buffer, URL, console, performance, process -- Node globals; the repo eslint config targets the Worker */
// Shared helpers of the OCI phase 0 spike scripts. Node 22, built-ins only.
import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** `spike/oci-phase0/` */
export const SPIKE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** A problem of the harness itself (bad config, unreachable Worker), not a finding. */
export class HarnessError extends Error {}

function parseEnvFile(path) {
  const out = {};
  if (!existsSync(path)) return out;
  for (const raw of readFileSync(path, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2];
    if (/^".*"$/.test(value) || /^'.*'$/.test(value)) value = value.slice(1, -1);
    out[m[1]] = value;
  }
  return out;
}

let cachedConfig;

/** Configuration from the environment, falling back to `spike/oci-phase0/.env`. */
export function config() {
  if (cachedConfig) return cachedConfig;
  const file = parseEnvFile(join(SPIKE_DIR, ".env"));
  const get = (name) => process.env[name] ?? file[name] ?? "";
  const url = get("SPIKE_URL").replace(/\/+$/, "");
  const user = get("SPIKE_USER");
  const password = get("SPIKE_PASSWORD");
  const missing = [
    ["SPIKE_URL", url],
    ["SPIKE_USER", user],
    ["SPIKE_PASSWORD", password],
  ]
    .filter(([, v]) => !v)
    .map(([k]) => k);
  if (missing.length) {
    throw new HarnessError(
      `missing ${missing.join(", ")}: export them or write them to ${join(SPIKE_DIR, ".env")}`,
    );
  }
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new HarnessError("SPIKE_URL is not a valid URL");
  }
  cachedConfig = {
    url,
    host: parsed.host,
    user,
    password,
    authorization: "Basic " + Buffer.from(`${user}:${password}`).toString("base64"),
    resultsDir: resolve(process.env.SPIKE_RESULTS_DIR || join(SPIKE_DIR, "results")),
  };
  return cachedConfig;
}

/** Removes the query string, the only secret part of a presigned URL. */
export function redactUrl(url) {
  const text = String(url);
  const i = text.indexOf("?");
  return i === -1 ? text : text.slice(0, i) + "?<redacted>";
}

/** Removes secrets from any text that is printed or stored. */
export function scrub(text) {
  let out = String(text)
    .replace(/(https?:\/\/[^\s"'<>?\\]+)\?[^\s"'<>\\]+/g, "$1?<redacted>")
    .replace(
      /[Xx]-[Aa]mz-(Signature|Credential|Security-Token)=[^&\s"'<>\\]+/g,
      "X-Amz-$1=<redacted>",
    )
    .replace(
      /<(AWSAccessKeyId|SignatureProvided|StringToSign|StringToSignBytes|CanonicalRequest|CanonicalRequestBytes)>[\s\S]*?<\/\1>/g,
      "<$1>redacted</$1>",
    )
    .replace(/\b(Basic|Bearer)\s+[A-Za-z0-9+/=._-]{8,}/g, "$1 <redacted>");
  const password = cachedConfig?.password;
  if (password && password.length >= 4) out = out.split(password).join("<redacted>");
  return out;
}

/**
 * One HTTP request over `node:http(s)`. Unlike `fetch`, a streamed body is sent with the fixed
 * `Content-Length` given in `headers` (never chunked), which a presigned PUT requires.
 *
 * opts: method, headers, body (string | Buffer), bodyFile (path, streamed), timeoutMs,
 *       maxBody (bytes of the response kept), hashBody (sha256 of the whole response).
 * Resolves for every HTTP status; rejects on network errors.
 */
export function request(url, opts = {}) {
  const { method = "GET", body, bodyFile, timeoutMs = 300_000, maxBody = 1 << 20 } = opts;
  const target = new URL(url);
  const mod = target.protocol === "http:" ? http : https;
  const headers = { ...(opts.headers ?? {}) };
  const hasLength = Object.keys(headers).some((k) => k.toLowerCase() === "content-length");
  if (body !== undefined && !hasLength) headers["content-length"] = String(Buffer.byteLength(body));
  const started = performance.now();
  return new Promise((resolvePromise, reject) => {
    let gotResponse = false;
    let done = false;
    const req = mod.request(target, { method, headers, agent: false }, (res) => {
      gotResponse = true;
      const chunks = [];
      let kept = 0;
      let bytes = 0;
      const hash = opts.hashBody ? createHash("sha256") : null;
      const finish = (complete) => {
        if (done) return;
        done = true;
        resolvePromise({
          status: res.statusCode,
          headers: res.headers,
          buffer: Buffer.concat(chunks),
          get text() {
            return this.buffer.toString("utf8");
          },
          bytes,
          complete,
          sha256: hash ? hash.digest("hex") : undefined,
          ms: Math.round(performance.now() - started),
        });
      };
      res.on("data", (chunk) => {
        bytes += chunk.length;
        hash?.update(chunk);
        if (kept < maxBody) {
          const part = chunk.subarray(0, maxBody - kept);
          chunks.push(part);
          kept += part.length;
        }
      });
      res.on("end", () => finish(true));
      res.on("close", () => finish(false));
      res.on("error", () => finish(false));
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`timeout after ${timeoutMs} ms`)));
    req.on("error", (error) => {
      // A server may answer and close while the body is still being written (EPIPE): keep the answer.
      if (!gotResponse && !done) {
        done = true;
        reject(new Error(`${method} ${redactUrl(url)}: ${scrub(error.message || error.code)}`));
      }
    });
    if (bodyFile) {
      const stream = createReadStream(bodyFile);
      stream.on("error", (error) => req.destroy(error));
      stream.pipe(req);
    } else {
      req.end(body);
    }
  });
}

/** `POST /x/...` without throwing on HTTP errors: `{ status, json, text, ms }`. */
export async function apiRaw(path, body = {}, opts = {}) {
  const c = config();
  const res = await request(c.url + path, {
    method: "POST",
    headers: { authorization: c.authorization, "content-type": "application/json" },
    body: JSON.stringify(body),
    timeoutMs: opts.timeoutMs ?? 300_000,
    maxBody: 32 << 20,
  });
  let json;
  try {
    json = JSON.parse(res.text);
  } catch {
    json = undefined;
  }
  return { status: res.status, json, text: res.text, ms: res.ms };
}

/** `POST /x/...`; returns the parsed JSON and throws a HarnessError unless the status is 2xx. */
export async function api(path, body = {}, opts = {}) {
  const res = await apiRaw(path, body, opts);
  if (res.status < 200 || res.status > 299 || res.json === undefined) {
    throw new HarnessError(`POST ${path} -> ${res.status}: ${scrub(res.text).slice(0, 500)}`);
  }
  return res.json;
}

/** Fails fast with a readable message when the deployment or the credentials are wrong. */
export async function preflight() {
  const c = config();
  let res;
  try {
    res = await request(c.url + "/v2/", {
      headers: { authorization: c.authorization },
      timeoutMs: 30_000,
    });
  } catch (error) {
    throw new HarnessError(`cannot reach ${c.url}: ${error.message}`);
  }
  if (res.status !== 200) {
    throw new HarnessError(
      `GET ${c.url}/v2/ answered ${res.status}; check SPIKE_URL, SPIKE_USER, SPIKE_PASSWORD`,
    );
  }
}

export function sha256Hex(data) {
  return createHash("sha256").update(data).digest("hex");
}

/** SHA-256 of a file, streamed. */
export function sha256File(path) {
  return new Promise((resolvePromise, reject) => {
    const hash = createHash("sha256");
    createReadStream(path)
      .on("data", (chunk) => hash.update(chunk))
      .on("error", reject)
      .on("end", () => resolvePromise(hash.digest("hex")));
  });
}

export function hexToBase64(hex) {
  return Buffer.from(hex, "hex").toString("base64");
}

/** Normalises a checksum reported by `/x/head` (hex expected, base64 tolerated) to lower-case hex. */
export function checksumToHex(value) {
  if (typeof value !== "string" || !value) return undefined;
  if (/^[0-9a-fA-F]{64}$/.test(value)) return value.toLowerCase();
  const bytes = Buffer.from(value, "base64");
  return bytes.length === 32 ? bytes.toString("hex") : value;
}

/** Writes `results/<name>.json` (scrubbed) and returns its path. */
export function writeResult(name, data) {
  const dir = config().resultsDir;
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${name}.json`);
  writeFileSync(path, scrub(JSON.stringify(data, null, 2)) + "\n");
  return path;
}

export function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  const units = ["KiB", "MiB", "GiB"];
  let v = n;
  let i = -1;
  do {
    v /= 1024;
    i++;
  } while (v >= 1024 && i < units.length - 1);
  return `${v.toFixed(v >= 100 ? 0 : 1)} ${units[i]}`;
}

/** Runs `fn(item)` over `items` with at most `limit` in flight. */
export async function pool(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** Entry-point wrapper: exit 2 on harness errors, with a message free of secrets. */
export function main(fn) {
  fn().then(
    (code) => process.exit(typeof code === "number" ? code : 0),
    (error) => {
      // SPIKE_DEBUG=1 prints the stack of unexpected errors.
      const text =
        error instanceof HarnessError || !process.env.SPIKE_DEBUG
          ? error?.message || String(error)
          : error.stack;
      console.error(`harness error: ${scrub(text)}`);
      process.exit(2);
    },
  );
}
