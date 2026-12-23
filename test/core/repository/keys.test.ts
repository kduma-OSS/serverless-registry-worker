import { describe, expect, it } from "vitest";
import { newUploadId } from "../../../src/core/publish";
import * as keys from "../../../src/core/repository/keys";

const NAME = "acme/tools/api";
const HEX = "ab".repeat(32);
const UPLOAD = "01KD3Q0V7M8N9P0QRSTVWXYZ12";
const GEN = `${UPLOAD}-abcd1234`;

describe("repository keys", () => {
  it.each([
    ["state", keys.stateKey("oci", NAME), "oci/state/acme__tools__api.json"],
    [
      "generation",
      keys.generationKey("oci", NAME, "1.0", GEN),
      `oci/pkg/acme__tools__api/1.0/${GEN}.json`,
    ],
    [
      "blob",
      keys.blobKey("oci", NAME, HEX, UPLOAD),
      `oci/blobs/acme__tools__api/sha256/${HEX}/${UPLOAD}`,
    ],
    [
      "digest entry",
      keys.digestEntryKey("oci", NAME, HEX, "1.0", GEN),
      `oci/index/acme__tools__api/digests/${HEX}/1.0/${GEN}`,
    ],
    [
      "referrer entry",
      keys.referrerEntryKey("oci", NAME, HEX, "1.0", GEN),
      `oci/index/acme__tools__api/referrers/${HEX}/1.0/${GEN}`,
    ],
    ["gc scratch", keys.gcScratchKey("oci", NAME), "oci/gc/acme__tools__api.json"],
    ["cron cursor", keys.REPOSITORY_CURSOR_KEY, "_meta/repository-cursor.json"],
    ["retention cursor", keys.RETENTION_CURSOR_KEY, "_meta/retention-cursor.json"],
    ["recovery cursor", keys.RECOVERY_CURSOR_KEY, "_meta/recovery-cursor.json"],
  ])("builds the %s key", (_, key, expected) => {
    expect(key).toBe(expected);
  });

  it("builds prefixes that end with a separator", () => {
    expect(keys.statePrefix("oci")).toBe("oci/state/");
    expect(keys.generationPrefix("oci", NAME, "1.0")).toBe("oci/pkg/acme__tools__api/1.0/");
    expect(keys.blobPrefix("oci", NAME)).toBe("oci/blobs/acme__tools__api/");
    expect(keys.repositoryIndexPrefix("oci", NAME)).toBe("oci/index/acme__tools__api/");
    expect(keys.digestPrefix("oci", NAME, HEX)).toBe(`oci/index/acme__tools__api/digests/${HEX}/`);
    expect(keys.referrerPrefix("oci", NAME, HEX)).toBe(
      `oci/index/acme__tools__api/referrers/${HEX}/`,
    );
  });

  it("refuses parts that would break a key", () => {
    expect(() => keys.generationKey("oci", NAME, "a/b", GEN)).toThrow(TypeError);
    expect(() => keys.generationKey("oci", NAME, "", GEN)).toThrow(TypeError);
    expect(() => keys.generationKey("oci", NAME, "1.0", UPLOAD)).toThrow(TypeError);
    expect(() => keys.blobKey("oci", NAME, HEX.toUpperCase(), UPLOAD)).toThrow(TypeError);
    expect(() => keys.blobKey("oci", NAME, HEX, "x")).toThrow(TypeError);
    expect(() => keys.digestPrefix("oci", NAME, "")).toThrow(TypeError);
  });

  it("finds the repository of a state key", () => {
    expect(keys.repositoryOfStateKey("oci", keys.stateKey("oci", NAME))).toBe(NAME);
    for (const key of ["oci/state/.json", "oci/state/a", "oci/gc/a.json", "oci/state/a/b.json"]) {
      expect(keys.repositoryOfStateKey("oci", key)).toBeNull();
    }
  });

  it("parses index entry keys", () => {
    const parsed = { version: "1.0", gen: GEN };
    expect(keys.parseEntryKey(keys.digestEntryKey("oci", NAME, HEX, "1.0", GEN))).toEqual(parsed);
    expect(keys.parseEntryKey(keys.referrerEntryKey("oci", NAME, HEX, "1.0", GEN))).toEqual(parsed);
    expect(keys.parseEntryKey(`oci/index/a/digests/${HEX}/1.0/x`)).toBeNull();
    expect(keys.parseEntryKey(GEN)).toBeNull();
  });
});

describe("generation ids", () => {
  it("combine the upload with the random end of a new id", () => {
    const gen = keys.newGeneration(UPLOAD, () => "01KD3Q0V7M-only-the-end-ABCD5678");
    expect(gen).toBe(`${UPLOAD}-ABCD5678`);
    expect(keys.isGenerationOf(gen, UPLOAD)).toBe(true);
    expect(keys.isGenerationOf(gen, UPLOAD.slice(0, -1))).toBe(false);
    expect(keys.isGenerationOf(`${UPLOAD}-x`, UPLOAD)).toBe(false);
  });

  it("accept the ids of real uploads", () => {
    const now = new Date("2026-12-22T00:00:00Z");
    const upload = newUploadId(now);
    expect(
      keys.isGenerationOf(
        keys.newGeneration(upload, () => newUploadId(now)),
        upload,
      ),
    ).toBe(true);
  });

  it("refuse an unusable id source or upload id", () => {
    expect(() => keys.newGeneration(UPLOAD, () => "short")).toThrow(TypeError);
    expect(() => keys.newGeneration(UPLOAD, () => "with/slash")).toThrow(TypeError);
    expect(() => keys.newGeneration("nope", () => "abcd1234")).toThrow(TypeError);
  });
});

describe("times", () => {
  it("decodes the time of an upload and of its objects", () => {
    const now = new Date("2026-12-22T12:34:56.789Z");
    const id = newUploadId(now);
    expect(keys.uploadTime(id)).toBe(now.getTime());
    expect(keys.objectTime(keys.blobRef(HEX, id))).toBe(now.getTime());
    expect(keys.objectTime(keys.generationRef("1.0", `${id}-abcd1234`))).toBe(now.getTime());
    expect(() => keys.uploadTime("x")).toThrow(TypeError);
    expect(() => keys.objectTime("x")).toThrow(TypeError);
  });

  it("finds the generation of a key", () => {
    expect(keys.generationOfKey(keys.generationKey("oci", NAME, "1.0", GEN))).toBe(GEN);
    expect(keys.generationOfKey("npm/pkg/a/1.0/manifest.json")).toBeNull();
    expect(keys.generationOfKey(keys.digestEntryKey("oci", NAME, HEX, "1.0", GEN))).toBeNull();
  });
});

describe("object references", () => {
  const blob = keys.blobRef(HEX, UPLOAD);
  const generation = keys.generationRef("1.0", GEN);

  it("round-trip through parsing and keys", () => {
    expect(blob).toBe(`sha256/${HEX}/${UPLOAD}`);
    expect(generation).toBe(`pkg/1.0/${GEN}`);
    expect(keys.parseObjectRef(blob)).toEqual({ kind: "blob", hex: HEX, uploadId: UPLOAD });
    expect(keys.parseObjectRef(generation)).toEqual({
      kind: "generation",
      version: "1.0",
      gen: GEN,
    });
    expect(keys.objectRefKey("oci", NAME, blob)).toBe(keys.blobKey("oci", NAME, HEX, UPLOAD));
    expect(keys.objectRefKey("oci", NAME, generation)).toBe(
      keys.generationKey("oci", NAME, "1.0", GEN),
    );
    for (const ref of [blob, generation]) {
      expect(keys.objectRefOfKey("oci", NAME, keys.objectRefKey("oci", NAME, ref))).toBe(ref);
    }
  });

  it.each([
    "",
    "sha256",
    `sha256/${HEX}`,
    `sha256/${HEX}/${UPLOAD}/x`,
    `sha256/${HEX}/${GEN}`,
    `sha512/${HEX}/${UPLOAD}`,
    `pkg//${GEN}`,
    `pkg/1.0/${UPLOAD}`,
    `pkg/1.0/${GEN}.json`,
  ])("reject %j", (ref) => {
    expect(keys.parseObjectRef(ref)).toBeNull();
    expect(() => keys.objectRefKey("oci", NAME, ref)).toThrow(TypeError);
  });

  it("are not made of foreign keys", () => {
    for (const key of [
      keys.stateKey("oci", NAME),
      keys.blobKey("oci", "acme/other", HEX, UPLOAD),
      `${keys.blobPrefix("oci", NAME)}sha256/${HEX}/x`,
      `${keys.blobPrefix("oci", NAME)}pkg/1.0/${GEN}`,
      `${keys.generationPrefix("oci", NAME, "1.0")}manifest.json`,
    ]) {
      expect(keys.objectRefOfKey("oci", NAME, key)).toBeNull();
    }
  });
});
