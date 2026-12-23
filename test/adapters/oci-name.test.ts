import { describe, expect, it } from "vitest";
import {
  compileSubtreePattern,
  isRepositoryName,
  MAX_REPOSITORY_NAME_LENGTH,
} from "../../src/adapters/oci/name";
import { decodePackageName, encodePackageName, mayShareKeys } from "../../src/core/storage";

const VALID = [
  "api",
  "acme/api",
  "acme/team/api",
  "a/b/c/d/e",
  "acme/charts/api",
  "my-org/my.app_v2",
  "a--b/c---d",
  "0/1",
  // Segments that look like parts of the /v2/ paths are ordinary names.
  "acme/manifests/tags",
  "a".repeat(MAX_REPOSITORY_NAME_LENGTH),
];

describe("isRepositoryName", () => {
  it.each(VALID)("accepts %s", (name) => {
    expect(isRepositoryName(name)).toBe(true);
  });

  it.each([
    "",
    "/",
    "Acme/api",
    "acme/API",
    "acme__api",
    "acme/my__app",
    "acme/a___b",
    "/acme",
    "acme/",
    "acme//api",
    "-acme",
    "acme-",
    "acme/_api",
    "acme/api_",
    "acme/.api",
    "acme/a..b",
    "acme/a._b",
    "acme/a-.b",
    "acme/..",
    "@acme/api",
    "acme/a b",
    "acme/api\n",
    "acme:api",
    "acme/żółw",
    "a".repeat(MAX_REPOSITORY_NAME_LENGTH + 1),
  ])("refuses %j", (name) => {
    expect(isRepositoryName(name)).toBe(false);
  });
});

describe("storage keys", () => {
  it.each(VALID)("%s round-trips and never shares its keys", (name) => {
    const encoded = encodePackageName(name);
    expect(encoded).not.toContain("/");
    expect(decodePackageName(encoded, "oci")).toBe(name);
    expect(mayShareKeys("oci", encoded)).toBe(false);
  });
});

describe("compileSubtreePattern", () => {
  it("covers every depth below the prefix, not the prefix", () => {
    const matches = compileSubtreePattern("acme/team/**");
    expect(matches?.("acme/team/api")).toBe(true);
    expect(matches?.("acme/team/a/b")).toBe(true);
    expect(matches?.("acme/team")).toBe(false);
    expect(matches?.("acme/teams/api")).toBe(false);
  });

  it.each(["**", "/**", "acme**", "acme/*", "acme/**/api", "a*/**", "Acme/**", "a__b/**"])(
    "refuses %j",
    (pattern) => {
      expect(compileSubtreePattern(pattern)).toBeNull();
    },
  );
});
