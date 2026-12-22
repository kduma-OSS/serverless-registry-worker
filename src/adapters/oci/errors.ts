/** Errors in the format of the OCI distribution specification (docs/api.md 14.1). */

export function ociErrors(code: string, message: string) {
  return { errors: [{ code, message }] };
}

/**
 * Of a `404` only the route is told, not what is missing, so that nobody learns whether a
 * repository, version or blob exists.
 */
function unknown(path: string): [code: string, message: string] {
  const kind = path.split("/").at(-2);
  if (kind === "manifests") return ["MANIFEST_UNKNOWN", "manifest unknown"];
  if (kind === "blobs") return ["BLOB_UNKNOWN", "blob unknown to registry"];
  return ["NAME_UNKNOWN", "repository name not known to registry"];
}

/**
 * The code of an error of the kernel. The last four are not in docs/api.md 14.1 but are codes of
 * the reference registry, whose clients repeat a request for the first two.
 */
function codeOf(status: number): string {
  switch (status) {
    case 401:
      return "UNAUTHORIZED";
    case 403:
      return "DENIED";
    case 429:
      return "TOOMANYREQUESTS";
    case 503:
      return "UNAVAILABLE";
    case 400:
      // Only the page size is ever refused.
      return "PAGINATION_NUMBER_INVALID";
    default:
      return "UNKNOWN";
  }
}

/** Rewrites the error body of the kernel; every other response is left alone. */
export async function finalizeResponse(response: Response, request: Request): Promise<Response> {
  if (response.status < 400) return response;
  const headers = new Headers(response.headers);
  headers.set("content-type", "application/json");
  if (response.status === 405) headers.set("allow", "GET, HEAD");
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    // An unreadable body leaves the code.
  }
  if (typeof body !== "object" || body === null || !("errors" in body)) {
    const message =
      body !== null && typeof body === "object" && "message" in body ? String(body.message) : "";
    body =
      response.status === 404
        ? ociErrors(...unknown(new URL(request.url).pathname))
        : ociErrors(codeOf(response.status), message);
  }
  return new Response(JSON.stringify(body), { status: response.status, headers });
}
