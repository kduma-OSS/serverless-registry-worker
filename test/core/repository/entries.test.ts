import { describe, expect, it } from "vitest";
import {
  chunks,
  deleteGeneration,
  entriesOf,
  mapLimit,
  objectsOf,
  readGeneration,
  type StoredGeneration,
  writeGeneration,
} from "../../../src/core/repository/entries";
import { withoutEntry } from "../../../src/core/repository/state";
import { MemoryBucket } from "../../support/memoryBucket";
import { blob, context, input, keysOf, NAME, recording, uploadId } from "../../support/repository";

const LAYER = await blob("layer");
const ROOT = await blob("root");
const ID = uploadId("P");
const GEN = `${ID}-x0000001`;
const KEY = `oci/pkg/acme__api/1.0/${GEN}.json`;

function generation(): StoredGeneration {
  const { manifest, mediaTypes, kind, root } = input("1.0", ID, [ROOT, LAYER]);
  const objects = Object.fromEntries(
    manifest.files.map(({ name, sha256 }) => [name, `sha256/${sha256}/${ID}`]),
  );
  return { ...manifest, gen: GEN, objects, mediaTypes, kind, root };
}

describe("a generation", () => {
  it("is written manifest first and deleted manifest last", async () => {
    const { bucket, calls } = recording(new MemoryBucket());
    const c = context(bucket);
    await writeGeneration(c, generation());
    expect(calls[0]).toBe(`put ${KEY}`);
    expect(await readGeneration(c, "1.0", GEN)).toEqual(generation());
    await deleteGeneration(c, generation());
    expect(calls.at(-1)).toBe(`delete ${KEY}`);
    expect(await keysOf(bucket)).toEqual([]);
    expect(await readGeneration(c, "1.0", GEN)).toBe("missing");
  });

  it("has one entry per digest", () => {
    const g = generation();
    const [, layer] = g.files;
    if (layer === undefined) throw new Error("There is no layer.");
    const twice = {
      ...g,
      files: [...g.files, { ...layer, name: "again" }],
      objects: { ...g.objects, again: g.objects[layer.name] ?? "" },
      mediaTypes: { ...g.mediaTypes, again: "layer/test" },
    };
    const c = context(new MemoryBucket());
    expect(entriesOf(c, twice)).toEqual(entriesOf(c, g));
    expect(objectsOf(twice)).toEqual(objectsOf(g));
  });

  it("is damaged when its body does not describe it completely", async () => {
    const good = generation();
    const [root] = good.files;
    if (root === undefined) throw new Error("There is no root.");
    const others = withoutEntry(good.objects, root.name);
    const damaged: Record<string, unknown> = {
      "not a manifest": {},
      "another generation": { ...good, gen: `${ID}-x0000002` },
      "another version": { ...good, version: "1.1" },
      "another repository": { ...good, name: "acme/other" },
      "a malformed generation": { ...good, gen: "x" },
      "no objects": { ...good, objects: undefined },
      "an object missing": { ...good, objects: others },
      "an object too many": {
        ...good,
        objects: { ...good.objects, x: `sha256/${ROOT.hex}/${ID}` },
      },
      "the object of another file": {
        ...good,
        objects: { ...good.objects, [root.name]: `sha256/${LAYER.hex}/${ID}` },
      },
      "a manifest as object": {
        ...good,
        objects: { ...good.objects, [root.name]: `pkg/1.0/${GEN}` },
      },
      "no media types": { ...good, mediaTypes: undefined },
      "an empty media type": { ...good, mediaTypes: { ...good.mediaTypes, [root.name]: "" } },
      "no kind": { ...good, kind: undefined },
      "an unknown kind": { ...good, kind: "x" },
      "no root": { ...good, root: undefined },
      "a malformed root": { ...good, root: { ...good.root, digest: ROOT.hex } },
      "a malformed subject": { ...good, subject: "x" },
      "a malformed time": { ...good, published: "yesterday" },
      "a file without role": { ...good, files: good.files.map((f) => ({ ...f, role: undefined })) },
    };
    const bucket = new MemoryBucket();
    const c = context(bucket);
    for (const [what, body] of Object.entries(damaged)) {
      await bucket.put(KEY, JSON.stringify(body));
      expect(await readGeneration(c, "1.0", GEN), what).toBe("damaged");
    }
    await bucket.put(KEY, "{");
    expect(await readGeneration(c, "1.0", GEN)).toBe("damaged");
    expect(c.name).toBe(NAME);
  });

  it("is not damaged because R2 fails", async () => {
    const { bucket } = recording(new MemoryBucket(), () => {
      throw new Error("R2 is down");
    });
    await expect(readGeneration(context(bucket), "1.0", GEN)).rejects.toThrow("R2 is down");
  });

  it("supports every file name, also __proto__", async () => {
    const good = generation();
    const [root] = good.files;
    if (root === undefined) throw new Error("There is no root.");
    const named = (value: string) => Object.fromEntries([["__proto__", value]]);
    const odd: StoredGeneration = {
      ...good,
      files: [{ ...root, name: "__proto__" }],
      objects: named(`sha256/${ROOT.hex}/${ID}`),
      mediaTypes: named("manifest/test"),
    };
    const c = context(new MemoryBucket());
    await writeGeneration(c, odd);
    expect(objectsOf((await readGeneration(c, "1.0", GEN)) as StoredGeneration)).toEqual([
      `sha256/${ROOT.hex}/${ID}`,
    ]);
  });
});

describe("mapLimit", () => {
  it("keeps the order and the limit", async () => {
    let running = 0;
    let most = 0;
    const result = await mapLimit(3, [5, 4, 3, 2, 1], async (n) => {
      most = Math.max(most, ++running);
      for (let i = 0; i < n; i++) await Promise.resolve();
      running--;
      return n * 10;
    });
    expect(result).toEqual([50, 40, 30, 20, 10]);
    expect(most).toBe(3);
    expect(await mapLimit(3, [], () => Promise.reject(new Error("never")))).toEqual([]);
  });

  it("throws only when nothing is running any more, and starts nothing after an error", async () => {
    const slow = Promise.withResolvers<undefined>();
    const events: string[] = [];
    const all = mapLimit(2, ["bad", "slow", "never"], async (name) => {
      events.push(name);
      if (name === "bad") throw new Error("failed");
      await slow.promise;
      events.push("slow ended");
    });
    const caught = all.catch((e: unknown) => events.push(String(e)));
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(events).toEqual(["bad", "slow"]);
    slow.resolve(undefined);
    await caught;
    expect(events).toEqual(["bad", "slow", "slow ended", "Error: failed"]);
  });
});

it("chunks", () => {
  expect(chunks([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
  expect(chunks([], 2)).toEqual([]);
});
