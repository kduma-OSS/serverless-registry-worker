/**
 * The Worker for `run.sh --lab`: the real one, plus a stand-in for R2's S3 API under /__s3 that
 * serves presigned URLs from the same local bucket. It looks for a signature but does not verify
 * it, and it accepts an Authorization header, which R2 refuses next to a presigned query: clients
 * keep the header on a redirect to the same host, and here the storage is on the same host.
 *
 * A request signed in its Authorization header is one of the restore section, which works on the
 * bucket itself: it may also list and delete, and upload without a checksum. The object then has
 * no SHA-256, as in R2.
 */
import app from "../../../../src/index";
import type { Env } from "../../../../src/env";

const PREFIX = "/__s3/serverless-registry/";

function failure(status: number, code: string): Response {
  return new Response(`<Error><Code>${code}</Code></Error>`, { status });
}

const isDirect = (request: Request): boolean =>
  request.headers.get("authorization")?.startsWith("AWS4-HMAC-SHA256 ") === true;

async function list(url: URL, bucket: R2Bucket): Promise<Response> {
  const page = await bucket.list({
    prefix: url.searchParams.get("prefix") ?? "",
    cursor: url.searchParams.get("continuation-token") ?? undefined,
  });
  const next = page.truncated
    ? `<NextContinuationToken>${page.cursor}</NextContinuationToken>`
    : "";
  const keys = page.objects.map(({ key }) => `<Contents><Key>${key}</Key></Contents>`).join("");
  return new Response(
    `<ListBucketResult><IsTruncated>${page.truncated}</IsTruncated>${next}${keys}</ListBucketResult>`,
  );
}

async function put(request: Request, bucket: R2Bucket, key: string): Promise<Response> {
  const checksum = request.headers.get("x-amz-checksum-sha256");
  if (checksum === null && isDirect(request)) {
    await bucket.put(key, request.body);
    return new Response(null);
  }
  if (checksum === null) return failure(400, "MissingChecksum");
  const sha256 = Uint8Array.from(atob(checksum), (c) => c.charCodeAt(0));
  try {
    await bucket.put(key, request.body, { sha256 });
  } catch {
    return failure(400, "BadDigest");
  }
  return new Response(null);
}

async function get(request: Request, bucket: R2Bucket, key: string): Promise<Response> {
  const head = await bucket.head(key);
  if (head === null) return failure(404, "NoSuchKey");
  const headers = new Headers({ "content-length": String(head.size), "accept-ranges": "bytes" });
  if (head.checksums.sha256 && request.headers.get("x-amz-checksum-mode") === "ENABLED") {
    const digest = String.fromCharCode(...new Uint8Array(head.checksums.sha256));
    headers.set("x-amz-checksum-sha256", btoa(digest));
  }
  if (request.method === "HEAD") return new Response(null, { headers });
  const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.get("range") ?? "");
  if (range === null) {
    const object = await bucket.get(key);
    return object === null ? failure(404, "NoSuchKey") : new Response(object.body, { headers });
  }
  const from = Number(range[1]);
  const to = range[2] ? Math.min(Number(range[2]), head.size - 1) : head.size - 1;
  if (from > to) return failure(416, "InvalidRange");
  const object = await bucket.get(key, { range: { offset: from, length: to - from + 1 } });
  if (object === null) return failure(404, "NoSuchKey");
  headers.set("content-length", String(to - from + 1));
  headers.set("content-range", `bytes ${from}-${to}/${head.size}`);
  return new Response(object.body, { status: 206, headers });
}

export default {
  ...app,
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === "GET" && `${url.pathname}/` === PREFIX && isDirect(request)) {
      return list(url, env.R2_BUCKET);
    }
    if (!url.pathname.startsWith(PREFIX)) return app.fetch(request, env, ctx);
    if (!url.searchParams.has("X-Amz-Signature") && !isDirect(request)) {
      return failure(403, "AccessDenied");
    }
    const key = decodeURIComponent(url.pathname.slice(PREFIX.length));
    if (request.method === "PUT") return put(request, env.R2_BUCKET, key);
    if (request.method === "GET" || request.method === "HEAD")
      return get(request, env.R2_BUCKET, key);
    if (request.method === "DELETE" && isDirect(request)) {
      await env.R2_BUCKET.delete(key);
      return new Response(null, { status: 204 });
    }
    return failure(405, "MethodNotAllowed");
  },
} satisfies ExportedHandler<Env>;
