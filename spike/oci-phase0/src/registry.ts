/** The read-only `/v2/` protocol of the spike: manifests inline, blobs by presigned redirect. */
import { presignRead } from "../../../src/core/presign";
import { type Env, json, ociError } from "./http";

const DIGEST = /^sha256:([0-9a-f]{64})$/;
const INDEX_MEDIA_TYPE = "application/vnd.oci.image.index.v1+json";

type Route =
  | { kind: "base" }
  | { kind: "tags"; name: string }
  | { kind: "manifests" | "blobs" | "referrers"; name: string; reference: string };

/**
 * Matches a `/v2/` path from the right, so a repository may itself contain a segment named
 * `manifests`, `blobs`, `tags` or `referrers` (`a/manifests/b`).
 */
export function parsePath(path: string): Route | null {
  if (path === "/v2" || path === "/v2/") return { kind: "base" };
  const segments = path.slice("/v2/".length).split("/");
  if (segments.length < 3 || segments.some((s) => s === "")) return null;
  const reference = segments[segments.length - 1] ?? "";
  const kind = segments[segments.length - 2];
  const name = segments.slice(0, -2).join("/");
  if (kind === "tags" && reference === "list") return { kind: "tags", name };
  if (kind === "manifests" || kind === "blobs" || kind === "referrers") {
    return { kind, name, reference };
  }
  return null;
}

const blobKey = (name: string, hex: string): string => `blobs/${name}/sha256/${hex}`;

async function listAll(bucket: R2Bucket, prefix: string): Promise<R2Object[]> {
  const objects: R2Object[] = [];
  let cursor: string | undefined;
  do {
    // The delimiter keeps `tags/a/b/<tag>` (repository `a/b`) out of the tags of `a`.
    const page = await bucket.list({ prefix, delimiter: "/", cursor });
    objects.push(...page.objects);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor !== undefined);
  return objects;
}

async function manifest(request: Request, env: Env, name: string, ref: string): Promise<Response> {
  const unknown = ociError(404, "MANIFEST_UNKNOWN", "manifest unknown");
  let hex = DIGEST.exec(ref)?.[1];
  let mediaType: string | undefined;
  if (hex === undefined) {
    const tag = await env.BUCKET.get(`tags/${name}/${ref}`);
    if (tag === null) return unknown;
    const doc = await tag.json<{ digest?: string; mediaType?: string }>();
    hex = DIGEST.exec(doc.digest ?? "")?.[1];
    mediaType = doc.mediaType;
    if (hex === undefined) return unknown;
  }
  const head = request.method === "HEAD";
  const object = head
    ? await env.BUCKET.head(blobKey(name, hex))
    : await env.BUCKET.get(blobKey(name, hex));
  if (object === null) return unknown;
  const headers = {
    "Content-Type": object.httpMetadata?.contentType ?? mediaType ?? "application/octet-stream",
    "Content-Length": String(object.size),
    "Docker-Content-Digest": `sha256:${hex}`,
  };
  // Buffered so the answer has a Content-Length instead of chunked encoding (manifests are small).
  const body = "body" in object ? await (object as R2ObjectBody).arrayBuffer() : null;
  return new Response(body, { status: 200, headers });
}

async function blob(request: Request, env: Env, name: string, ref: string): Promise<Response> {
  const hex = DIGEST.exec(ref)?.[1];
  const key = hex === undefined ? undefined : blobKey(name, hex);
  const object = key === undefined ? null : await env.BUCKET.head(key);
  if (object === null || key === undefined) return ociError(404, "BLOB_UNKNOWN", "blob unknown");
  const digest = { "Docker-Content-Digest": `sha256:${hex}` };
  const head = request.method === "HEAD";
  if (head && env.BLOB_HEAD_MODE !== "redirect") {
    return new Response(null, {
      status: 200,
      headers: {
        ...digest,
        "Content-Length": String(object.size),
        "Content-Type": "application/octet-stream",
      },
    });
  }
  const { url } = await presignRead({
    method: head ? "HEAD" : "GET",
    endpoint: env.S3_ENDPOINT,
    bucket: env.R2_BUCKET_NAME,
    key,
    accessKeyId: env.S3_ACCESS_KEY_ID,
    secretAccessKey: env.S3_SECRET_ACCESS_KEY,
    expiresSeconds: 900,
  });
  return new Response(null, { status: 302, headers: { ...digest, Location: url } });
}

async function tags(env: Env, name: string, query: URLSearchParams): Promise<Response> {
  const prefix = `tags/${name}/`;
  let all = (await listAll(env.BUCKET, prefix)).map((o) => o.key.slice(prefix.length)).sort();
  const last = query.get("last");
  if (last !== null) all = all.filter((t) => t > last);
  const n = query.get("n") === null ? undefined : Number(query.get("n"));
  if (n !== undefined && (!Number.isInteger(n) || n < 0)) {
    return ociError(400, "PAGINATION_NUMBER_INVALID", "invalid n");
  }
  const page = n === undefined ? all : all.slice(0, n);
  const headers: Record<string, string> = {};
  const lastOfPage = page[page.length - 1];
  if (n !== undefined && lastOfPage !== undefined && page.length < all.length) {
    const next = `/v2/${name}/tags/list?n=${n}&last=${encodeURIComponent(lastOfPage)}`;
    headers.Link = `<${next}>; rel="next"`;
  }
  return json({ name, tags: page }, 200, headers);
}

async function referrers(
  env: Env,
  name: string,
  ref: string,
  query: URLSearchParams,
): Promise<Response> {
  const hex = DIGEST.exec(ref)?.[1];
  if (hex === undefined) return ociError(400, "DIGEST_INVALID", "invalid digest");
  const objects = await listAll(env.BUCKET, `referrers/${name}/${hex}/`);
  let manifests: { artifactType?: string }[] = [];
  for (const o of objects) {
    const stored = await env.BUCKET.get(o.key);
    if (stored !== null) manifests.push(await stored.json());
  }
  const headers: Record<string, string> = { "Content-Type": INDEX_MEDIA_TYPE };
  const artifactType = query.get("artifactType");
  if (artifactType !== null) {
    manifests = manifests.filter((m) => m.artifactType === artifactType);
    headers["OCI-Filters-Applied"] = "artifactType";
  }
  return json({ schemaVersion: 2, mediaType: INDEX_MEDIA_TYPE, manifests }, 200, headers);
}

export async function handleRegistry(request: Request, env: Env, path: string): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return ociError(405, "UNSUPPORTED", "this registry is read-only; publish with sreg", {
      Allow: "GET, HEAD",
    });
  }
  const route = parsePath(path);
  const query = new URL(request.url).searchParams;
  if (route === null) return ociError(404, "NAME_UNKNOWN", "unknown path");
  switch (route.kind) {
    case "base":
      return json({});
    case "manifests":
      return manifest(request, env, route.name, route.reference);
    case "blobs":
      return blob(request, env, route.name, route.reference);
    case "tags":
      return tags(env, route.name, query);
    case "referrers":
      return referrers(env, route.name, route.reference, query);
  }
}
