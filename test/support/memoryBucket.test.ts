import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { MemoryBucket, rateError } from "./memoryBucket";

/** What both backends must agree on, without `version` and `uploaded`. */
function facts(object: R2Object | null) {
  if (object === null) return null;
  const { key, size, etag, httpEtag, httpMetadata, customMetadata } = object;
  const sums = object.checksums.toJSON();
  return { key, size, etag, httpEtag, httpMetadata, customMetadata, sums, body: "body" in object };
}

async function keysOf(bucket: R2Bucket, options: R2ListOptions): Promise<string[][]> {
  const pages: string[][] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await bucket.list({ ...options, cursor });
    pages.push(page.objects.map((o) => o.key));
    if (!page.truncated) return pages;
    cursor = page.cursor;
  }
}

const MD5_X = "9dd4e461268c8034f5c8564e155c67a6";
const MD5_Y = "415290769594460e2e485922904f345d";
const SHA256_X = "2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881";

// Runs on the model and on the real binding: the model is only worth something while they agree.
const backends: [string, () => R2Bucket][] = [
  ["the memory bucket", () => new MemoryBucket()],
  ["Miniflare R2", () => env.R2_BUCKET],
];

let serial = 0;

describe.each(backends)("R2 semantics of %s", (_, create) => {
  let bucket: R2Bucket;
  let at: string;

  beforeEach(() => {
    bucket = create();
    at = `conformance/${serial++}/`;
  });

  it("round-trips an object through put, head and get", async () => {
    const key = `${at}a`;
    const customMetadata = { work: "1", empty: "", Mixed: "zażółć" };
    const httpMetadata = { contentType: "application/json" };
    const expected = {
      key,
      size: 1,
      etag: MD5_X,
      httpEtag: `"${MD5_X}"`,
      httpMetadata,
      customMetadata,
      sums: { md5: MD5_X },
      body: false,
    };
    expect(facts(await bucket.put(key, "x", { customMetadata, httpMetadata }))).toEqual(expected);
    expect(facts(await bucket.head(key))).toEqual(expected);
    const got = await bucket.get(key);
    expect(facts(got)).toEqual({ ...expected, body: true });
    expect(await got?.text()).toBe("x");
  });

  it("replaces the metadata with the object", async () => {
    await bucket.put(`${at}a`, "x", { customMetadata: { work: "1" } });
    await bucket.put(`${at}a`, "x");
    expect((await bucket.head(`${at}a`))?.customMetadata).toEqual({});
  });

  it("answers null for a missing key, also to a conditional get", async () => {
    expect(await bucket.get(`${at}a`)).toBeNull();
    expect(await bucket.head(`${at}a`)).toBeNull();
    expect(await bucket.get(`${at}a`, { onlyIf: { etagDoesNotMatch: MD5_X } })).toBeNull();
    expect(await bucket.get(`${at}a`, { onlyIf: { etagMatches: MD5_X } })).toBeNull();
  });

  it("reads bodies as bytes, once", async () => {
    await bucket.put(`${at}a`, new Uint8Array([1, 2, 3]));
    const got = await bucket.get(`${at}a`);
    expect([...new Uint8Array((await got?.arrayBuffer()) ?? new ArrayBuffer())]).toEqual([1, 2, 3]);
    expect(got?.bodyUsed).toBe(true);
    await expect(got?.text()).rejects.toThrow(TypeError);
  });

  it("gives identical content the same etag", async () => {
    expect((await bucket.put(`${at}a`, "x"))?.etag).toBe(MD5_X);
    expect((await bucket.put(`${at}a`, "x"))?.etag).toBe(MD5_X);
    expect((await bucket.put(`${at}b`, "x"))?.etag).toBe(MD5_X);
    expect((await bucket.put(`${at}a`, "y"))?.etag).toBe(MD5_Y);
  });

  it.each([
    ["etagMatches the etag", "x", { etagMatches: MD5_X }, true],
    ["etagMatches another", "x", { etagMatches: MD5_Y }, false],
    ["etagMatches *", "x", { etagMatches: "*" }, true],
    ["etagDoesNotMatch the etag", "x", { etagDoesNotMatch: MD5_X }, false],
    ["etagDoesNotMatch another", "x", { etagDoesNotMatch: MD5_Y }, true],
    ["etagDoesNotMatch *", "x", { etagDoesNotMatch: "*" }, false],
    ["both, one failing", "x", { etagMatches: MD5_X, etagDoesNotMatch: "*" }, false],
    ["etagMatches on a missing key", null, { etagMatches: MD5_X }, false],
    ["etagMatches * on a missing key", null, { etagMatches: "*" }, false],
    ["etagDoesNotMatch on a missing key", null, { etagDoesNotMatch: MD5_X }, true],
    ["etagDoesNotMatch * on a missing key", null, { etagDoesNotMatch: "*" }, true],
  ])("applies onlyIf: %s", async (_name, stored, onlyIf, passes) => {
    const key = `${at}a`;
    if (stored !== null) {
      await bucket.put(key, stored);
      const got = await bucket.get(key, { onlyIf });
      expect(got).not.toBeNull();
      expect(got !== null && "body" in got).toBe(passes);
      expect(got?.etag).toBe(MD5_X);
    }
    const written = await bucket.put(key, "new", { onlyIf });
    expect(written !== null).toBe(passes);
    const after = await bucket.get(key);
    expect((await after?.text()) ?? null).toBe(passes ? "new" : stored);
  });

  it("refuses a quoted etag in a condition", async () => {
    await expect(
      (async () => bucket.put(`${at}a`, "x", { onlyIf: { etagMatches: `"${MD5_X}"` } }))(),
    ).rejects.toThrow(TypeError);
  });

  it("lets exactly one of several parallel conditional puts win", async () => {
    const key = `${at}a`;
    const race = async (onlyIf: R2Conditional, round: string) => {
      const results = await Promise.all(
        [0, 1, 2, 3].map((i) => bucket.put(key, `${round} ${i}`, { onlyIf })),
      );
      const winners = results.filter((r) => r !== null);
      expect(winners).toHaveLength(1);
      const etag = winners[0]?.etag ?? "";
      expect((await bucket.head(key))?.etag).toBe(etag);
      return etag;
    };
    const created = await race({ etagDoesNotMatch: "*" }, "create");
    await race({ etagMatches: created }, "update");
  });

  it("stores and enforces a declared SHA-256", async () => {
    const key = `${at}a`;
    await bucket.put(key, "x", { sha256: SHA256_X });
    const head = await bucket.head(key);
    expect(head?.checksums.toJSON()).toEqual({ md5: MD5_X, sha256: SHA256_X });
    expect(head?.checksums.sha256?.byteLength).toBe(32);
    await expect(bucket.put(key, "y", { sha256: SHA256_X })).rejects.toThrow("(10037)");
    expect((await bucket.head(key))?.etag).toBe(MD5_X);
    await bucket.put(key, "x");
    expect((await bucket.head(key))?.checksums.toJSON()).toEqual({ md5: MD5_X });
  });

  it("limits custom metadata to 8192 bytes and keys to 1024", async () => {
    const put = (length: number) =>
      bucket.put(`${at}a`, "x", { customMetadata: { k: "v".repeat(length - 1) } });
    await put(8192);
    await expect(put(8193)).rejects.toThrow("(10012)");
    await bucket.put(at.padEnd(1024, "k"), "x");
    await expect(bucket.put(at.padEnd(1025, "k"), "x")).rejects.toThrow("(10020)");
  });

  it("deletes one or many keys, missing ones included", async () => {
    for (const name of ["a", "b", "c", "d"]) await bucket.put(at + name, "x");
    await bucket.delete(`${at}missing`);
    await bucket.delete([]);
    await bucket.delete(`${at}a`);
    await bucket.delete([`${at}b`, `${at}missing`, `${at}c`]);
    expect(await keysOf(bucket, { prefix: at })).toEqual([[`${at}d`]]);
  });

  it("lists a prefix in byte order, in pages", async () => {
    const names = ["a", "a/1", "a.x", "a-1", "B", "_", "b", "~"];
    for (const name of names) await bucket.put(`${at}p/${name}`, "x");
    await bucket.put(`${at}o`, "x");
    await bucket.put(`${at}q`, "x");
    const sorted = ["B", "_", "a", "a-1", "a.x", "a/1", "b", "~"].map((n) => `${at}p/${n}`);
    const prefix = `${at}p/`;
    expect(await keysOf(bucket, { prefix })).toEqual([sorted]);
    expect(await keysOf(bucket, { prefix, limit: 3 })).toEqual([
      sorted.slice(0, 3),
      sorted.slice(3, 6),
      sorted.slice(6),
    ]);
    // A full last page is not truncated.
    expect(await keysOf(bucket, { prefix, limit: 8 })).toEqual([sorted]);
    expect(await keysOf(bucket, { prefix: `${prefix}a` })).toEqual([sorted.slice(2, 6)]);
    expect(await keysOf(bucket, { prefix: `${at}none/` })).toEqual([[]]);
  });

  it("continues a listing after the last key, whatever changed in between", async () => {
    for (const name of ["b", "d", "f"]) await bucket.put(at + name, "x");
    const page = await bucket.list({ prefix: at, limit: 2 });
    expect(page.truncated).toBe(true);
    await bucket.delete([`${at}b`, `${at}d`]);
    for (const name of ["a", "e"]) await bucket.put(at + name, "x");
    const next = await bucket.list({
      prefix: at,
      cursor: page.truncated ? page.cursor : undefined,
    });
    expect(next.objects.map((o) => o.key)).toEqual([`${at}e`, `${at}f`]);
    // `startAfter` names a position likewise, whether or not the key exists.
    expect(await keysOf(bucket, { prefix: at, startAfter: `${at}c` })).toEqual([
      [`${at}e`, `${at}f`],
    ]);
  });

  it("lists metadata only when asked to", async () => {
    await bucket.put(`${at}a`, "x", {
      customMetadata: { work: "1" },
      httpMetadata: { contentType: "text/plain" },
    });
    const plain = await bucket.list({ prefix: at });
    expect(plain.objects.map(facts)).toMatchObject([
      { etag: MD5_X, size: 1, customMetadata: {}, httpMetadata: {} },
    ]);
    const custom = await bucket.list({ prefix: at, include: ["customMetadata"] });
    expect(custom.objects.map(facts)).toMatchObject([
      { customMetadata: { work: "1" }, httpMetadata: {} },
    ]);
  });

  it.each([0, 1001])("refuses a list limit of %i", async (limit) => {
    await expect(bucket.list({ prefix: at, limit })).rejects.toThrow("(10022)");
  });
});

describe("MemoryBucket", () => {
  it("throws on what it does not model", async () => {
    const bucket = new MemoryBucket();
    await expect(bucket.get("a", { range: { offset: 1 } })).rejects.toThrow("range");
    await expect(bucket.put("a", "x", { md5: MD5_X })).rejects.toThrow("md5");
    await expect(bucket.list({ delimiter: "/" })).rejects.toThrow("delimiter");
    await expect(bucket.put("a", "x", { onlyIf: new Headers() })).rejects.toThrow("headers");
    await expect(bucket.delete(Array.from({ length: 1001 }, String))).rejects.toThrow("1000");
    expect(() => bucket.createMultipartUpload()).toThrow("multipart");
  });

  it("clones into an independent bucket with an equal fingerprint", async () => {
    const bucket = new MemoryBucket();
    await bucket.put("b", "x");
    await bucket.put("a", "x", { customMetadata: { p: "1", q: "2" } });
    const copy = bucket.clone();
    expect(copy.fingerprint()).toBe(bucket.fingerprint());
    await copy.put("a", "x", { customMetadata: { q: "2", p: "1" } });
    expect(copy.fingerprint()).toBe(bucket.fingerprint());
    await copy.put("a", "x");
    expect(copy.fingerprint()).not.toBe(bucket.fingerprint());
    expect((await bucket.head("a"))?.customMetadata).toEqual({ p: "1", q: "2" });
  });

  it("has faults that apply to the keys they name", async () => {
    const ignoring = new MemoryBucket({ faults: { ignoreOnlyIf: (key) => key === "a" } });
    for (const key of ["a", "b"]) await ignoring.put(key, "x");
    expect(await ignoring.put("a", "y", { onlyIf: { etagDoesNotMatch: "*" } })).not.toBeNull();
    expect(await ignoring.put("b", "y", { onlyIf: { etagDoesNotMatch: "*" } })).toBeNull();

    const rewriting = new MemoryBucket({ faults: { rewriteRead: (key, t) => `${key} ${t}` } });
    await rewriting.put("a", "x");
    const read = await rewriting.get("a");
    expect([await read?.text(), read?.etag]).toEqual(["a x", MD5_X]);

    const mapping = new MemoryBucket({ faults: { mapKey: (key) => key.replace(/\d+$/, "0") } });
    await mapping.put("a1", "x");
    expect(await (await mapping.get("a2"))?.text()).toBe("x");
    expect(mapping.keys()).toEqual(["a0"]);
    await mapping.delete("a3");
    expect(await mapping.head("a1")).toBeNull();
  });

  it("fails a put before or after it took effect", async () => {
    const error = rateError();
    for (const applied of [false, true]) {
      const bucket = new MemoryBucket({ faults: { failPut: () => ({ error, applied }) } });
      await expect(bucket.put("a", "x")).rejects.toBe(error);
      expect(bucket.keys()).toEqual(applied ? ["a"] : []);
    }
  });
});
