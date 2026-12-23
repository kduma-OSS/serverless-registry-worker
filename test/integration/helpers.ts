import { env, exports } from "cloudflare:workers";
import { expect } from "vitest";
import { generateSecret, hashSecret, putCredential, type Kind } from "../../src/core/auth";
import type { Grant } from "../../src/core/grants";
import { stagingKey } from "../../src/core/storage";
import { roleGrants } from "../records";
import { referenceSignature, sha256 } from "../sigv4";

export const ORIGIN = "https://registry.test";

export interface CallOptions {
  token?: string;
  body?: unknown;
  headers?: Record<string, string>;
}

/** Sends a request through the Worker's `fetch` handler. */
export function call(method: string, path: string, options: CallOptions = {}): Promise<Response> {
  const headers: Record<string, string> = { ...options.headers };
  if (options.token !== undefined) headers.authorization = `Bearer ${options.token}`;
  let body: string | undefined;
  if (options.body !== undefined) {
    body = JSON.stringify(options.body);
    headers["content-type"] ??= "application/json";
  }
  return exports.default.fetch(
    new Request(`${ORIGIN}${path}`, { method, headers, body, redirect: "manual" }),
  );
}

/** Check the second hop independently without sending a signed URL over the network. */
export async function expectReadRedirect(
  response: Response,
  method: "GET" | "HEAD",
): Promise<void> {
  expect(response.status).toBe(302);
  const url = new URL(response.headers.get("location") ?? "");
  expect(url.origin).toBe(env.S3_ENDPOINT);
  const prefix = `/${env.R2_BUCKET_NAME}/`;
  expect(url.pathname.startsWith(prefix)).toBe(true);
  const key = decodeURIComponent(url.pathname.slice(prefix.length));
  expect(await env.R2_BUCKET.head(key)).not.toBeNull();

  const params = url.searchParams;
  expect(params.get("X-Amz-SignedHeaders")).toBe("host");
  expect(params.get("X-Amz-Expires")).toBe("900");
  const time = params.get("X-Amz-Date") ?? "";
  const date = time.slice(0, 8);
  const scope = `${date}/auto/s3/aws4_request`;
  expect(params.get("X-Amz-Credential") === `${env.S3_ACCESS_KEY_ID}/${scope}`).toBe(true);
  const query = url.search.slice(1).replace(/&X-Amz-Signature=.*$/, "");
  const canonical = [
    method,
    url.pathname,
    query,
    `host:${url.host}`,
    "",
    "host",
    "UNSIGNED-PAYLOAD",
  ].join("\n");
  const input = ["AWS4-HMAC-SHA256", time, scope, await sha256(canonical)].join("\n");
  const expected = await referenceSignature(env.S3_SECRET_ACCESS_KEY ?? "", date, "auto", input);
  expect(params.get("X-Amz-Signature") === expected).toBe(true);
}

/** Compare the same resource and identity, including protocol-specific headers and errors. */
export async function expectHeadParity(
  path: string,
  options: CallOptions = {},
  send: typeof call = call,
): Promise<Response> {
  const get = await send("GET", path, options);
  const head = await send("HEAD", path, options);
  expect(head.status, path).toBe(get.status);
  expect(await head.text(), path).toBe("");
  expect(head.headers.get("cache-control")).toBe("private, no-store");
  for (const name of [
    "cache-control",
    "content-type",
    "etag",
    "last-modified",
    "www-authenticate",
    "content-version",
    "link",
    "digest",
    "x-resolved-version",
    "x-resolved-file",
    "docker-content-digest",
    "oci-filters-applied",
    "retry-after",
  ]) {
    expect(head.headers.get(name), `${path} ${name}`).toBe(get.headers.get(name));
  }
  if (get.status === 302) {
    await expectReadRedirect(get, "GET");
    await expectReadRedirect(head, "HEAD");
    const target = (response: Response) => new URL(response.headers.get("location") ?? "");
    expect(target(head).pathname).toBe(target(get).pathname);
  } else {
    expect(head.headers.has("location")).toBe(false);
  }
  // Drain the small inline response so workerd can finish streaming the GET.
  const bytes = await get.arrayBuffer();
  const length = head.headers.get("content-length");
  if (length !== null && head.status === 200) expect(length, path).toBe(String(bytes.byteLength));
  return head;
}

/** Stores a credential with one `key` secret directly in KV and returns its token. */
export async function credential(
  project: string,
  kind: Kind,
  grants: Grant[] = [],
): Promise<string> {
  const secret = generateSecret();
  await putCredential(env, {
    project,
    roles: [kind],
    auth: [
      {
        type: "key",
        hash: await hashSecret(secret),
        created: "2026-01-01T00:00:00Z",
        expires: null,
      },
    ],
    grants: roleGrants(kind, kind === "admin" ? [] : grants),
    migrationIssues: [],
  });
  return `${project}:${secret}`;
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export interface InitResult {
  uploadId: string;
  expires: string;
  uploads: { name: string; putUrl: string; headers: Record<string, string> }[];
}

/**
 * Publishes a composer version the way the CLI does: init, the presigned PUT (simulated by
 * writing the declared bytes to the staging key, as R2 would), then commit. `manifest` is
 * merged into the generated `composer.json`.
 */
export async function publishComposer(
  token: string,
  name: string,
  version: string,
  content = `${name}@${version}`,
  manifest: Record<string, unknown> = {},
): Promise<Response> {
  const bytes = new TextEncoder().encode(content);
  const sha = await sha256Hex(bytes);
  const file = `${name.replace("/", "-")}-${version}.zip`;
  const init = await call("POST", "/api/v1/publish/init", {
    token,
    body: {
      eco: "composer",
      name,
      version,
      files: [{ name: file, size: bytes.length, sha256: sha }],
      manifest: {
        name,
        description: `The ${name} library`,
        require: { php: "^8.1" },
        ...manifest,
      },
    },
  });
  if (init.status !== 200) return init;
  const { uploadId } = await init.json<InitResult>();
  await env.R2_BUCKET.put(stagingKey(uploadId, file), bytes, { sha256: sha });
  return call("POST", "/api/v1/publish/commit", { token, body: { uploadId } });
}

export interface ErrorBody {
  error: string;
  message: string;
}

/** A file of a version to publish with {@link publishFiles}. */
export interface PublishedFile {
  name: string;
  bytes: Uint8Array;
  role?: string;
  labels?: Record<string, string>;
}

/**
 * Publishes a version of any ecosystem the way the CLI does: init with `body` (`eco`, `name`,
 * `version`, `manifest`, …) and the files, the simulated presigned PUTs, then commit.
 */
export async function publishFiles(
  token: string,
  body: Record<string, unknown>,
  files: PublishedFile[],
): Promise<Response> {
  const declared = await Promise.all(
    files.map(async (f) => ({ ...f, sha256: await sha256Hex(f.bytes) })),
  );
  const init = await call("POST", "/api/v1/publish/init", {
    token,
    body: {
      ...body,
      files: declared.map((f) => ({
        name: f.name,
        size: f.bytes.length,
        sha256: f.sha256,
        ...(f.role === undefined ? {} : { role: f.role }),
        ...(f.labels === undefined ? {} : { labels: f.labels }),
      })),
    },
  });
  if (init.status !== 200) return init;
  const { uploadId } = await init.json<InitResult>();
  for (const f of declared) {
    await env.R2_BUCKET.put(stagingKey(uploadId, f.name), f.bytes, { sha256: f.sha256 });
  }
  return call("POST", "/api/v1/publish/commit", { token, body: { uploadId } });
}

/** Replaces the public grants through the API (docs/api.md 6.25) with an admin token. */
export async function setPublicGrants(admin: string, grants: unknown[]): Promise<void> {
  const res = await call("PUT", "/api/v2/public-access", { token: admin, body: { grants } });
  if (res.status !== 200) throw new Error(`PUT /api/v2/public-access answered ${res.status}`);
}
