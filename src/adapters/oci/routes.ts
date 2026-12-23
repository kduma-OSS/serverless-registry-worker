/**
 * The read routes of the OCI distribution API (docs/api.md 14) and the documents it generates.
 * A repository name has any number of segments, which may be called `manifests`, `blobs` or
 * `tags`, so paths are matched from their end.
 */

import { ValidationError } from "../../core/errors";
import {
  isReadMethod,
  type ListingContext,
  type NativeRoute,
  type PageQuery,
  RawIndexBody,
  type RepositoryRoute,
} from "../types";
import { ociErrors } from "./errors";
import { isRepositoryName } from "./name";

/** The first path segment; clients accept no other. */
export const NATIVE_PREFIX = "v2";

const WRITE_METHODS: ReadonlySet<string> = new Set(["POST", "PUT", "PATCH", "DELETE"]);
/** Of any algorithm: a digest nothing has is no invalid request. */
const DIGEST_RE = /^[a-z0-9]+(?:[+._-][a-z0-9]+)*:[0-9a-zA-Z=_-]+$/;

const INDEX_TYPE = "application/vnd.oci.image.index.v1+json";
const JSON_TYPE = "application/json; charset=utf-8";

function parsePage(query: URLSearchParams): PageQuery {
  const n = query.get("n");
  const last = query.get("last");
  if (n !== null && !/^[0-9]{1,15}$/.test(n)) {
    throw new ValidationError("invalid_request", "`n` must be a number of entries.");
  }
  return { ...(n === null ? {} : { n: Number(n) }), ...(last === null ? {} : { last }) };
}

/** The last segment of a path; some clients encode the `:` of a digest. */
function decode(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

export function route(request: Request, url: URL): NativeRoute | null {
  const [, prefix, ...segments] = url.pathname.split("/");
  if (prefix !== NATIVE_PREFIX) return null;
  if (WRITE_METHODS.has(request.method)) {
    const message = "This registry does not accept pushes; publish with `sreg oci publish`.";
    return { kind: "static", status: 405, body: ociErrors("UNSUPPORTED", message) };
  }
  if (!isReadMethod(request.method)) return null;
  const path = segments.join("/");
  if (path === "") return { kind: "static", body: {} };
  if (path === "_catalog") {
    return { kind: "listing", options: { ...parsePage(url.searchParams) } };
  }

  const last = decode(segments.pop() ?? "");
  const kind = segments.pop();
  const name = segments.join("/");
  if (last === null || last === "" || !isRepositoryName(name)) return null;
  const target = { kind: "repository", name } as const;
  switch (kind) {
    case "manifests":
      return { ...target, view: "manifest", reference: last };
    case "blobs":
      return { ...target, view: "blob", digest: last };
    case "tags":
      if (last !== "list") return null;
      return { ...target, view: "tags", page: parsePage(url.searchParams) };
    case "referrers": {
      if (!DIGEST_RE.test(last)) return null;
      const artifactType = url.searchParams.get("artifactType") ?? "";
      return {
        ...target,
        view: "referrers",
        digest: last,
        ...(artifactType === "" ? {} : { artifactType }),
      };
    }
    default:
      return null;
  }
}

/** One page of a sorted list, with the link to the next one when more entries follow. */
function paged(
  path: string,
  names: readonly string[],
  { n, last }: PageQuery,
  body: (page: string[]) => unknown,
): unknown {
  const rest = last === undefined ? [...names] : names.filter((name) => name > last);
  const page = n === undefined ? rest : rest.slice(0, n);
  const end = page.at(-1);
  if (end === undefined || page.length === rest.length) return body(page);
  const next = `<${path}?n=${n}&last=${encodeURIComponent(end)}>; rel="next"`;
  return new RawIndexBody(JSON.stringify(body(page)), JSON_TYPE, 200, { link: next });
}

export function renderTags(
  { name, page }: RepositoryRoute & { view: "tags" },
  names: readonly string[],
): unknown {
  return paged(`/${NATIVE_PREFIX}/${name}/tags/list`, names, page, (tags) => ({ name, tags }));
}

/** `_catalog`, the only listing. */
export function buildListing(names: string[], { route: { options } }: ListingContext): unknown {
  const page: PageQuery = {
    ...(typeof options?.n === "number" ? { n: options.n } : {}),
    ...(typeof options?.last === "string" ? { last: options.last } : {}),
  };
  return paged(`/${NATIVE_PREFIX}/_catalog`, names, page, (repositories) => ({ repositories }));
}

export function renderReferrers(
  { artifactType }: RepositoryRoute & { view: "referrers" },
  descriptors: readonly Readonly<Record<string, unknown>>[],
): RawIndexBody {
  const manifests = descriptors.filter(
    (d) => artifactType === undefined || d.artifactType === artifactType,
  );
  const body = JSON.stringify({ schemaVersion: 2, mediaType: INDEX_TYPE, manifests });
  const filtered: Record<string, string> =
    artifactType === undefined ? {} : { "oci-filters-applied": "artifactType" };
  return new RawIndexBody(body, INDEX_TYPE, 200, filtered);
}
