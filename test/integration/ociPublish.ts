/** Publishing OCI images over `/api/v1` the way `sreg` does, on any bucket. */

import { createExecutionContext, env } from "cloudflare:test";
import type { Env } from "../../src/env";
import worker from "../../src/index";
import { initBody, type OciImage } from "../fixtures/oci/images";
import { ORIGIN } from "./helpers";

export interface OciInit {
  uploadId: string;
  expires: string;
  present: string[];
  uploads: { name: string; putUrl: string; headers: Record<string, string> }[];
}

export interface Answer<T = Record<string, unknown>> {
  status: number;
  body: T;
  headers: Headers;
}

/** An API request; `overrides` replaces bindings, e.g. the bucket by a gated one. */
export async function send<T = Record<string, unknown>>(
  method: string,
  path: string,
  token: string,
  body?: unknown,
  overrides: Partial<Env> = {},
): Promise<Answer<T>> {
  const request = new Request(`${ORIGIN}/api/v1/${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const response = await worker.fetch(
    request as Parameters<typeof worker.fetch>[0],
    { ...env, ...overrides } as unknown as Env,
    createExecutionContext(),
  );
  return { status: response.status, body: await response.json<T>(), headers: response.headers };
}

export function post<T = Record<string, unknown>>(
  path: string,
  token: string,
  body: unknown,
  overrides: Partial<Env> = {},
): Promise<Answer<T>> {
  return send<T>("POST", path, token, body, overrides);
}

export function commit(token: string, uploadId: string, overrides: Partial<Env> = {}) {
  return post("publish/commit", token, { uploadId }, overrides);
}

/** `init`, which has to succeed. */
export async function init(
  token: string,
  image: OciImage,
  version: string,
  tags?: string[],
  name = "acme/api",
): Promise<OciInit> {
  const { status, body } = await post<OciInit>("publish/init", token, {
    ...initBody(image, version, tags),
    name,
  });
  if (status !== 200) throw new Error(`init answered ${status}: ${JSON.stringify(body)}`);
  return body;
}

/** The R2 key a presigned URL points at. */
export function keyOf(putUrl: string): string {
  return decodeURIComponent(new URL(putUrl).pathname).slice(`/${env.R2_BUCKET_NAME}/`.length);
}

/** The presigned `PUT`s, for which R2 stores the SHA-256 it has checked. */
export async function upload(
  { uploads }: OciInit,
  image: OciImage,
  skip: readonly string[] = [],
): Promise<void> {
  for (const { name, putUrl } of uploads) {
    const blob = image.blobs.find(({ hex }) => name === `sha256-${hex}`);
    if (blob === undefined) throw new Error(`${name} is not a blob of the image.`);
    if (skip.includes(name)) continue;
    await env.R2_BUCKET.put(keyOf(putUrl), blob.bytes, { sha256: blob.hex });
  }
}

/** The whole publish; returns the upload and the answer to `commit`. */
export async function publishImage(
  token: string,
  image: OciImage,
  version: string,
  tags?: string[],
  name?: string,
): Promise<Answer & { uploadId: string; init: OciInit }> {
  const started = await init(token, image, version, tags, name);
  await upload(started, image);
  return {
    ...(await commit(token, started.uploadId)),
    uploadId: started.uploadId,
    init: started,
  };
}
