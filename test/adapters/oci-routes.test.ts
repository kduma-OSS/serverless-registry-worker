import { describe, expect, it } from "vitest";
import { ociAdapter } from "../../src/adapters/oci";
import { type ListingContext, RawIndexBody } from "../../src/adapters/types";
import { ValidationError } from "../../src/core/errors";

const DIGEST = `sha256:${"ab".repeat(32)}`;

function route(path: string, method = "GET") {
  const url = new URL(`https://r.test${path}`);
  return ociAdapter.route(new Request(url, { method }), url);
}

describe("routes, matched from the end of the path", () => {
  it.each([
    ["/v2/api/manifests/1.4.2", { name: "api", view: "manifest", reference: "1.4.2" }],
    [`/v2/a/b/c/d/e/f/manifests/${DIGEST}`, { name: "a/b/c/d/e/f", reference: DIGEST }],
    ["/v2/acme/api/manifests/sha256%3Aab", { name: "acme/api", reference: "sha256:ab" }],
    [`/v2/acme/api/blobs/${DIGEST}`, { name: "acme/api", view: "blob", digest: DIGEST }],
    ["/v2/acme/api/tags/list", { name: "acme/api", view: "tags", page: {} }],
    ["/v2/a/tags/list?n=5&last=1.0", { name: "a", view: "tags", page: { n: 5, last: "1.0" } }],
    ["/v2/a/tags/list?n=0&last=", { page: { n: 0, last: "" } }],
    [`/v2/a/referrers/${DIGEST}`, { name: "a", view: "referrers", digest: DIGEST }],
    [`/v2/a/referrers/sha512:00?artifactType=x%2Fy`, { digest: "sha512:00", artifactType: "x/y" }],
    // Segments and references named like parts of a route.
    ["/v2/manifests/manifests/manifests", { name: "manifests", reference: "manifests" }],
    ["/v2/tags/tags/list", { name: "tags", view: "tags" }],
    ["/v2/tags/list/tags/list", { name: "tags/list", view: "tags" }],
    ["/v2/acme/manifests/tags/list", { name: "acme/manifests", view: "tags" }],
    ["/v2/acme/tags/manifests/list", { name: "acme/tags", view: "manifest", reference: "list" }],
    [`/v2/blobs/blobs/${DIGEST}`, { name: "blobs", view: "blob" }],
    [`/v2/a/blobs/uploads/blobs/${DIGEST}`, { name: "a/blobs/uploads", view: "blob" }],
  ])("%s", (path, expected) => {
    expect(route(path)).toMatchObject({ kind: "repository", ...expected });
  });

  it.each([
    "/oci/acme/api/tags/list",
    "/v2/acme/api",
    "/v2/acme",
    "/v2/tags/list",
    "/v2/manifests/latest",
    "/v2/acme/api/tags/list/",
    "/v2/acme/api/tags/other",
    "/v2/acme/api/manifests/",
    "/v2/acme/api/manifests/%zz",
    "/v2/Acme/api/manifests/latest",
    "/v2/acme__x/manifests/latest",
    "/v2/acme%2Fapi/manifests/latest",
    "/v2//api/manifests/latest",
    "/v2/acme/api/referrers/latest",
    "/v2/acme/api/blobs/uploads/x/y",
    "/v2/_catalog/",
  ])("does not handle %s", (path) => {
    expect(route(path)).toBeNull();
  });

  it("answers writes on any path with 405 and knows no other method", () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      for (const path of ["/v2/", "/v2/acme/api/blobs/uploads/", "/v2/acme/api/manifests/1.0"]) {
        expect(route(path, method), `${method} ${path}`).toEqual({
          kind: "static",
          status: 405,
          body: {
            errors: [
              {
                code: "UNSUPPORTED",
                message: "This registry does not accept pushes; publish with `sreg oci publish`.",
              },
            ],
          },
        });
      }
    }
    expect(route("/v2/", "OPTIONS")).toBeNull();
  });

  it("refuses a page size that is not a number", () => {
    for (const n of ["", "x", "-1", "1.5", "1e3", "9".repeat(16)]) {
      expect(() => route(`/v2/a/tags/list?n=${n}`), n).toThrow(ValidationError);
      expect(() => route(`/v2/_catalog?n=${n}`), n).toThrow(ValidationError);
    }
  });
});

describe("pages", () => {
  const names = ["1", "1.4", "1.4.2", "latest", "stable"];

  function tags(n?: number, last?: string) {
    const page = { ...(n === undefined ? {} : { n }), ...(last === undefined ? {} : { last }) };
    const body = ociAdapter.repository?.renderTags(
      { kind: "repository", name: "acme/api", view: "tags", page },
      names,
    );
    if (!(body instanceof RawIndexBody)) return { body, link: null };
    expect(body).toMatchObject({ status: 200, contentType: "application/json; charset=utf-8" });
    return { body: JSON.parse(body.body) as unknown, link: body.headers.link };
  }
  const next = (n: number, last: string) =>
    `</v2/acme/api/tags/list?n=${n}&last=${last}>; rel="next"`;

  it.each([
    [undefined, undefined, names, null],
    [2, undefined, ["1", "1.4"], next(2, "1.4")],
    [2, "1.4", ["1.4.2", "latest"], next(2, "latest")],
    [2, "latest", ["stable"], null],
    [5, undefined, names, null],
    [4, undefined, names.slice(0, 4), next(4, "latest")],
    [9, undefined, names, null],
    [0, undefined, [], null],
    [2, "stable", [], null],
    // `last` need not exist.
    [1, "1.4.1", ["1.4.2"], next(1, "1.4.2")],
    [undefined, "1.5", ["latest", "stable"], null],
    [undefined, "", names, null],
  ])("n=%s, last=%s", (n, last, expected, link) => {
    expect(tags(n, last)).toEqual({ body: { name: "acme/api", tags: expected }, link });
  });

  it("encodes the names of the catalog in the link", () => {
    const listing = { kind: "listing" as const, options: { n: 1 } };
    const body = ociAdapter.buildListing?.(["acme/api", "b"], {
      route: listing,
    } as unknown as ListingContext);
    expect(body).toMatchObject({
      body: '{"repositories":["acme/api"]}',
      headers: { link: '</v2/_catalog?n=1&last=acme%2Fapi>; rel="next"' },
    });
  });
});

describe("errors", () => {
  async function finalized(status: number, body: string, path = "/v2/a/manifests/x") {
    const response = await ociAdapter.finalizeResponse?.(
      new Response(body, { status, headers: { "cache-control": "x", "retry-after": "5" } }),
      new Request(`https://r.test${path}`),
    );
    if (response === undefined) throw new Error("No response.");
    expect(response.status).toBe(status);
    expect(response.headers.get("cache-control")).toBe("x");
    expect(response.headers.get("retry-after")).toBe("5");
    expect(response.headers.get("content-type")).toBe("application/json");
    return { errors: (await response.json<{ errors: unknown[] }>()).errors, response };
  }

  it.each([
    [400, "PAGINATION_NUMBER_INVALID"],
    [401, "UNAUTHORIZED"],
    [403, "DENIED"],
    [429, "TOOMANYREQUESTS"],
    [500, "UNKNOWN"],
    [503, "UNAVAILABLE"],
  ])("translates %s", async (status, code) => {
    const body = JSON.stringify({ error: "x", message: "Told." });
    expect((await finalized(status, body)).errors).toEqual([{ code, message: "Told." }]);
    expect((await finalized(status, "not json")).errors).toEqual([{ code, message: "" }]);
  });

  it.each([
    ["/v2/a/manifests/x", "MANIFEST_UNKNOWN"],
    [`/v2/a/blobs/${DIGEST}`, "BLOB_UNKNOWN"],
    ["/v2/a/tags/list", "NAME_UNKNOWN"],
    ["/v2/manifests/tags/list", "NAME_UNKNOWN"],
    ["/v2/what", "NAME_UNKNOWN"],
  ])("tells of a 404 of %s only the route", async (path, code) => {
    const { errors } = await finalized(404, '{"message":"Secret."}', path);
    expect(errors).toMatchObject([{ code }]);
    expect(JSON.stringify(errors)).not.toContain("Secret");
  });

  it("keeps an error in the format, and every success", async () => {
    const { errors, response } = await finalized(405, '{"errors":[{"code":"UNSUPPORTED"}]}');
    expect(errors).toEqual([{ code: "UNSUPPORTED" }]);
    expect(response.headers.get("allow")).toBe("GET, HEAD");
    const ok = new Response("{}");
    expect(await ociAdapter.finalizeResponse?.(ok, new Request("https://r.test/v2/"))).toBe(ok);
  });
});
