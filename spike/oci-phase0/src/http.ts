/** Bindings, variables and secrets of the spike Worker (see wrangler.jsonc, .dev.vars.example). */
export interface Env {
  BUCKET: R2Bucket;
  R2_BUCKET_NAME: string;
  CHALLENGE_MODE?: string;
  BLOB_HEAD_MODE?: string;
  S3_ENDPOINT: string;
  S3_ACCESS_KEY_ID: string;
  S3_SECRET_ACCESS_KEY: string;
  SPIKE_USER: string;
  SPIKE_PASSWORD: string;
}

/** An error that becomes a JSON answer of the admin API. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

/** An error body in the format of the OCI distribution specification. */
export function ociError(
  status: number,
  code: string,
  message: string,
  headers: Record<string, string> = {},
): Response {
  return json({ errors: [{ code, message }] }, status, headers);
}

export function toHex(buffer: ArrayBuffer): string {
  return [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function fromHex(hex: string): ArrayBuffer {
  if (!/^([0-9a-fA-F]{2})*$/.test(hex)) throw new HttpError(400, "bad_request", "Invalid hex.");
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes.buffer;
}

export async function sha256Hex(data: ArrayBuffer | string): Promise<string> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  return toHex(await crypto.subtle.digest("SHA-256", bytes));
}

/**
 * Constant-time string equality: both sides are hashed first, so neither the length nor the
 * position of the first difference shows in the timing.
 */
export async function safeEqual(a: string, b: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(a)),
    crypto.subtle.digest("SHA-256", encoder.encode(b)),
  ]);
  return crypto.subtle.timingSafeEqual(ha, hb);
}

export function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? 0;
}

/** p50/p90/p99/max of a list of durations. */
export function timings(ms: number[]): { p50: number; p90: number; p99: number; max: number } {
  const sorted = [...ms].sort((a, b) => a - b);
  return {
    p50: percentile(sorted, 50),
    p90: percentile(sorted, 90),
    p99: percentile(sorted, 99),
    max: sorted[sorted.length - 1] ?? 0,
  };
}

export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** An unconditional `put`; the binding's types allow `null` only for conditional writes. */
export async function putObject(bucket: R2Bucket, key: string, value: string): Promise<R2Object> {
  const object = await bucket.put(key, value);
  if (object === null) throw new Error("unconditional put returned null");
  return object;
}
