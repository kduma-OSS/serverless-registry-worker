import { describe, expect, it } from "vitest";
import { publicationTime, rfc3339, rfc3339Offset } from "../../src/core/time";

describe("publication time helpers", () => {
  it("formats UTC with second precision and a Z or +00:00 suffix", () => {
    const date = new Date("2026-10-28T10:12:00.123Z");
    expect(rfc3339(date)).toBe("2026-10-28T10:12:00Z");
    expect(rfc3339Offset(date)).toBe("2026-10-28T10:12:00+00:00");
  });

  it("parses a stored publication time", () => {
    expect(publicationTime("2026-10-28T10:12:00Z")?.toISOString()).toBe("2026-10-28T10:12:00.000Z");
    expect(publicationTime("2026-10-28T12:12:00+02:00")?.toISOString()).toBe(
      "2026-10-28T10:12:00.000Z",
    );
  });

  it("answers null for an empty or invalid value", () => {
    expect(publicationTime("")).toBeNull();
    expect(publicationTime("x")).toBeNull();
    expect(publicationTime("2026-13-01T00:00:00Z")).toBeNull();
    expect(publicationTime("2026")).toBeNull();
  });
});
