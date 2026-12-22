/**
 * An in-memory model of the R2 binding: the subset `src/core/repository/` uses, with the
 * semantics `memoryBucket.test.ts` pins to Miniflare's R2. Anything outside the subset throws, so
 * that code cannot rely on behaviour nobody modelled. The state of a bucket is a function of the
 * calls made to it (no clock, no random ids), which is what the explorer needs.
 */

const MAX_KEYS = 1000;
const MAX_KEY_BYTES = 1024;
const MAX_METADATA_BYTES = 8192;

/**
 * Deliberate defects, for negative controls: a model test that still passes with one of them
 * proves nothing. Under the explorer they must be pure functions of their arguments.
 */
export interface MemoryFaults {
  /** `put` writes to these keys whatever its `onlyIf` says. */
  ignoreOnlyIf?: (key: string) => boolean;
  /** What `get` returns instead of the stored text (the etag stays that of the stored text). */
  rewriteRead?: (key: string, text: string) => string;
  /** The key that is really used by `get`, `head`, `put` and `delete`. */
  mapKey?: (key: string) => string;
  /** Makes a `put` throw, before or after it took effect. */
  failPut?: (key: string) => { error: Error; applied: boolean } | null;
}

export interface MemoryBucketOptions {
  faults?: MemoryFaults;
  /** The `uploaded` time of new objects; fixed by default. */
  now?: () => Date;
}

interface StoredObject {
  bytes: Uint8Array;
  etag: string;
  sha256: string | null;
  customMetadata: Record<string, string>;
  httpMetadata: R2HTTPMetadata;
  uploaded: Date;
}

/** The part of a fingerprint that describes an object, which is stored under one key only. */
const descriptions = new WeakMap<StoredObject, string>();

type PutValue = Parameters<R2Bucket["put"]>[1];

const encoder = new TextEncoder();
const byteLength = (text: string): number => encoder.encode(text).byteLength;

/** An error as the binding throws it: the code is part of the message only. */
export function r2Error(action: string, message: string, code: number): Error {
  return new Error(`${action}: ${message} (${code})`);
}

/** R2's answer to too many writes to one key. */
export function rateError(): Error {
  return r2Error("put", "Reduce your concurrent request rate for the same object.", 10058);
}

function unsupported(what: string): never {
  throw new Error(`The memory bucket does not support ${what}.`);
}

/** Fails on options the model would otherwise ignore silently. */
function checkOptions(action: string, options: object | undefined, known: readonly string[]): void {
  for (const [name, value] of Object.entries(options ?? {})) {
    if (value !== undefined && !known.includes(name)) unsupported(`the ${action} option ${name}`);
  }
}

function toHex(bytes: ArrayBuffer | ArrayBufferView): string {
  const view = ArrayBuffer.isView(bytes)
    ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : new Uint8Array(bytes);
  return Array.from(view, (b) => b.toString(16).padStart(2, "0")).join("");
}

function fromHex(hex: string): ArrayBuffer {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  return bytes.buffer;
}

async function hash(algorithm: "MD5" | "SHA-256", bytes: Uint8Array): Promise<string> {
  return toHex(await crypto.subtle.digest(algorithm, bytes));
}

function declaredSha256(value: R2PutOptions["sha256"]): string | null {
  if (value === undefined) return null;
  const hex = typeof value === "string" ? value.toLowerCase() : toHex(value);
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new TypeError("SHA-256 is 64 hex characters.");
  return hex;
}

/** Whether `onlyIf` holds for the stored object. */
function holds(onlyIf: R2PutOptions["onlyIf"], stored: StoredObject | undefined): boolean {
  if (onlyIf === undefined) return true;
  if (onlyIf instanceof Headers) return unsupported("conditional headers");
  checkOptions("onlyIf", onlyIf, ["etagMatches", "etagDoesNotMatch"]);
  const { etagMatches, etagDoesNotMatch } = onlyIf;
  for (const etag of [etagMatches, etagDoesNotMatch]) {
    if (etag?.startsWith('"')) throw new TypeError("Conditional ETag should not be quoted.");
  }
  const matches = (etag: string) => stored !== undefined && (etag === "*" || etag === stored.etag);
  return (
    (etagMatches === undefined || matches(etagMatches)) &&
    (etagDoesNotMatch === undefined || !matches(etagDoesNotMatch))
  );
}

function checksums(o: StoredObject): R2Checksums {
  // The etag of an object stored with one `put` is its MD5.
  return {
    md5: fromHex(o.etag),
    ...(o.sha256 === null ? {} : { sha256: fromHex(o.sha256) }),
    toJSON: () => ({ md5: o.etag, ...(o.sha256 === null ? {} : { sha256: o.sha256 }) }),
  };
}

type Included = readonly ("httpMetadata" | "customMetadata")[];

function describeObject(
  key: string,
  o: StoredObject,
  include: Included = ["httpMetadata", "customMetadata"],
): R2Object {
  return {
    key,
    // R2 has a new version id per write; a counter here would tell the explorer's states apart.
    version: `memory-${o.etag}`,
    size: o.bytes.byteLength,
    etag: o.etag,
    httpEtag: `"${o.etag}"`,
    checksums: checksums(o),
    uploaded: o.uploaded,
    httpMetadata: include.includes("httpMetadata") ? { ...o.httpMetadata } : {},
    customMetadata: include.includes("customMetadata") ? { ...o.customMetadata } : {},
    storageClass: "Standard",
    writeHttpMetadata: () => unsupported("writeHttpMetadata"),
  };
}

function withBody(object: R2Object, bytes: Uint8Array): R2ObjectBody {
  const response = new Response(bytes);
  return {
    ...object,
    writeHttpMetadata: () => unsupported("writeHttpMetadata"),
    get body() {
      return response.body as ReadableStream;
    },
    get bodyUsed() {
      return response.bodyUsed;
    },
    arrayBuffer: () => response.arrayBuffer(),
    bytes: async () => new Uint8Array(await response.arrayBuffer()),
    text: () => response.text(),
    json: <T>() => response.json<T>(),
    blob: () => response.blob(),
  };
}

export class MemoryBucket implements R2Bucket {
  private readonly objects = new Map<string, StoredObject>();
  private readonly faults: MemoryFaults;
  private readonly now: () => Date;

  constructor(private readonly options: MemoryBucketOptions = {}) {
    this.faults = options.faults ?? {};
    this.now = options.now ?? (() => new Date("2026-01-01T00:00:00Z"));
  }

  /** An independent bucket with the same contents and faults. */
  clone(): MemoryBucket {
    const copy = new MemoryBucket(this.options);
    // Stored objects are never modified, only replaced.
    for (const [key, object] of this.objects) copy.objects.set(key, object);
    return copy;
  }

  /** The stored keys in list order. */
  keys(): string[] {
    // R2 orders by UTF-8 bytes; that is the same for the ASCII keys of this code base.
    return [...this.objects.keys()].sort();
  }

  /** A string that is equal for two buckets exactly when their observable contents are. */
  fingerprint(): string {
    // A run changes one object at a time, so most descriptions are known already.
    return this.keys()
      .map((key) => {
        const o = this.objects.get(key) as StoredObject;
        let text = descriptions.get(o);
        if (text === undefined) {
          const custom = Object.entries(o.customMetadata).sort(([a], [b]) => (a < b ? -1 : 1));
          const http = Object.entries(o.httpMetadata).sort(([a], [b]) => (a < b ? -1 : 1));
          text = JSON.stringify([key, o.etag, o.sha256, custom, http, o.uploaded]);
          descriptions.set(o, text);
        }
        return text;
      })
      .join("\n");
  }

  private keyOf(key: string): string {
    return this.faults.mapKey?.(key) ?? key;
  }

  async head(key: string): Promise<R2Object | null> {
    const actual = this.keyOf(key);
    const stored = this.objects.get(actual);
    return stored === undefined ? null : describeObject(actual, stored);
  }

  get(
    key: string,
    options: R2GetOptions & { onlyIf: R2Conditional | Headers },
  ): Promise<R2ObjectBody | R2Object | null>;
  get(key: string, options?: R2GetOptions): Promise<R2ObjectBody | null>;
  async get(key: string, options?: R2GetOptions): Promise<R2ObjectBody | R2Object | null> {
    checkOptions("get", options, ["onlyIf"]);
    const actual = this.keyOf(key);
    const stored = this.objects.get(actual);
    if (stored === undefined) return null;
    const object = describeObject(actual, stored);
    if (!holds(options?.onlyIf, stored)) return object;
    const { rewriteRead } = this.faults;
    if (rewriteRead === undefined) return withBody(object, stored.bytes);
    const text = new TextDecoder().decode(stored.bytes);
    return withBody(object, encoder.encode(rewriteRead(actual, text)));
  }

  put(
    key: string,
    value: PutValue,
    options?: R2PutOptions & { onlyIf: R2Conditional | Headers },
  ): Promise<R2Object | null>;
  put(key: string, value: PutValue, options?: R2PutOptions): Promise<R2Object>;
  async put(key: string, value: PutValue, options?: R2PutOptions): Promise<R2Object | null> {
    checkOptions("put", options, ["onlyIf", "httpMetadata", "customMetadata", "sha256"]);
    if (options?.httpMetadata instanceof Headers) unsupported("metadata headers");
    const actual = this.keyOf(key);
    if (byteLength(actual) > MAX_KEY_BYTES) {
      throw r2Error("put", "The specified object name is not valid.", 10020);
    }
    const customMetadata = { ...options?.customMetadata };
    const metadataBytes = Object.entries(customMetadata)
      .map(([name, v]) => byteLength(name) + byteLength(v))
      .reduce((a, b) => a + b, 0);
    if (metadataBytes > MAX_METADATA_BYTES) {
      const message = "Your metadata headers exceed the maximum allowed metadata size.";
      throw r2Error("put", message, 10012);
    }
    const declared = declaredSha256(options?.sha256);
    const bytes = new Uint8Array(await new Response(value).arrayBuffer());
    const etag = await hash("MD5", bytes);
    if (declared !== null && declared !== (await hash("SHA-256", bytes))) {
      const message = "The SHA-256 checksum you specified did not match what we received.";
      throw r2Error("put", message, 10037);
    }

    // No `await` from here on: the check and the write are one step, as in R2.
    const failure = this.faults.failPut?.(actual) ?? null;
    if (failure !== null && !failure.applied) throw failure.error;
    const conditional = this.faults.ignoreOnlyIf?.(actual) !== true;
    if (conditional && !holds(options?.onlyIf, this.objects.get(actual))) {
      if (failure !== null) throw failure.error;
      return null;
    }
    const stored: StoredObject = {
      bytes,
      etag,
      sha256: declared,
      customMetadata,
      httpMetadata: { ...(options?.httpMetadata as R2HTTPMetadata | undefined) },
      uploaded: this.now(),
    };
    this.objects.set(actual, stored);
    if (failure !== null) throw failure.error;
    return describeObject(actual, stored);
  }

  async delete(keys: string | string[]): Promise<void> {
    const list = typeof keys === "string" ? [keys] : keys;
    // R2's documented limit; Miniflare does not enforce it.
    if (list.length > MAX_KEYS) throw new Error(`delete: more than ${MAX_KEYS} keys.`);
    for (const key of list) this.objects.delete(this.keyOf(key));
  }

  async list(options?: R2ListOptions): Promise<R2Objects> {
    checkOptions("list", options, ["prefix", "cursor", "startAfter", "limit", "include"]);
    const { prefix = "", cursor, startAfter, limit = MAX_KEYS, include = [] } = options ?? {};
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_KEYS) {
      throw r2Error("list", `MaxKeys params must be positive integer <= ${MAX_KEYS}.`, 10022);
    }
    // The cursor is a position, not a snapshot: later pages show writes made in between.
    const after = cursor === undefined ? (startAfter ?? null) : decodeURIComponent(cursor);
    const rest = this.keys().filter((k) => k.startsWith(prefix) && (after === null || k > after));
    const page = rest.slice(0, limit);
    const objects = page.map((k) =>
      describeObject(k, this.objects.get(k) as StoredObject, include),
    );
    const last = page.at(-1);
    return rest.length > page.length && last !== undefined
      ? { objects, delimitedPrefixes: [], truncated: true, cursor: encodeURIComponent(last) }
      : { objects, delimitedPrefixes: [], truncated: false };
  }

  createMultipartUpload(): Promise<R2MultipartUpload> {
    return unsupported("multipart uploads");
  }

  resumeMultipartUpload(): R2MultipartUpload {
    return unsupported("multipart uploads");
  }
}
