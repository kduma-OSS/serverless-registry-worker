import { describe, expect, it } from "vitest";
import { ValidationError } from "../../src/core/errors";
import type { Grant } from "../../src/core/grants";
import type { MigrationIssue } from "../../src/core/grantMigration";
import {
  grantShorthand,
  grantSummary,
  isIssueAction,
  narrowedIssuesOf,
  planIssueAction,
} from "../../src/core/grantIssues";

const result: Grant = { eco: "composer", package: "Acme/*", versions: "1.2.*", transitive: true };
const narrowed: MigrationIssue = {
  id: "read-0",
  role: "read",
  status: "narrowed",
  original: { ...result, versions: "~1.2" },
  result,
  reason: "r",
};
const inactive: MigrationIssue = {
  id: "read-1",
  role: "read",
  status: "unsupported",
  original: { eco: "npm", package: "foo", versions: "!=1", dependency: true } as Grant,
  result: null,
  reason: "r",
};
const issues = [narrowed, inactive];

function refusal(fn: () => unknown): ValidationError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ValidationError);
    return error as ValidationError;
  }
  throw new Error("expected a ValidationError");
}

describe("planIssueAction", () => {
  it("lets a narrowed grant be reviewed and an inactive one removed, changing no list", () => {
    expect(planIssueAction(issues, "read-0", "review")).toEqual({
      issue: narrowed,
      replacement: null,
    });
    expect(planIssueAction(issues, "read-1", "remove")).toEqual({
      issue: inactive,
      replacement: null,
    });
  });

  it("builds the replacement from the original grant with the new versions", () => {
    const plan = planIssueAction(issues, "read-1", "replace", "  1.* || 2.0.0-beta.*  ");
    expect(plan.replacement).toEqual({
      eco: "npm",
      package: "foo",
      versions: "1.* || 2.0.0-beta.*",
      // The 0.5.0 grant did not say: credentials open dependencies by default.
      transitive: true,
      dependency: true,
    });
    const publicOriginal = { ...inactive, original: { ...inactive.original, transitive: false } };
    expect(planIssueAction([publicOriginal], "read-1", "replace", "*").replacement).toEqual({
      eco: "npm",
      package: "foo",
      versions: "*",
      transitive: false,
      dependency: true,
    });
  });

  it("never reads a blank replacement as *", () => {
    for (const versions of [undefined, "", "  \t"]) {
      expect(refusal(() => planIssueAction(issues, "read-1", "replace", versions)).code).toBe(
        "invalid_request",
      );
    }
  });

  it("refuses an action that does not fit the issue, or an issue that is not there", () => {
    expect(refusal(() => planIssueAction(issues, "read-0", "remove")).code).toBe("invalid_request");
    expect(refusal(() => planIssueAction(issues, "read-0", "replace", "1.*")).message).toContain(
      "active",
    );
    expect(refusal(() => planIssueAction(issues, "read-1", "review")).code).toBe("invalid_request");
    expect(refusal(() => planIssueAction(issues, "read-9", "review")).code).toBe("not_found");
    expect(refusal(() => planIssueAction([], "read-0", "review")).code).toBe("not_found");
  });

  it("knows the actions by name", () => {
    expect(["review", "remove", "replace"].every(isIssueAction)).toBe(true);
    for (const value of ["", "delete", null, undefined, 1])
      expect(isIssueAction(value)).toBe(false);
  });
});

describe("what the panel shows of a grant", () => {
  it("finds the narrowed issue of a grant by the rule, not the spelling", () => {
    expect(narrowedIssuesOf({ ...result, package: "acme/*" }, issues, "read")).toEqual([narrowed]);
    expect(narrowedIssuesOf(result, issues, "publish")).toEqual([]);
    expect(narrowedIssuesOf({ ...result, transitive: false }, issues, "read")).toEqual([]);
    expect(narrowedIssuesOf(inactive.original, issues, "read")).toEqual([]);
  });

  it("writes an original rule as the shorthand, with the flags that differ from the default", () => {
    expect(grantShorthand({ eco: "npm", package: "a", versions: "~1", transitive: true })).toBe(
      "npm:a:~1",
    );
    expect(grantShorthand({ eco: "npm", package: "a", versions: "~1", transitive: false })).toBe(
      "npm:a:~1:false",
    );
    expect(
      grantShorthand({ eco: "npm", package: "a", versions: "~1", transitive: true }, false),
    ).toBe("npm:a:~1:true");
    expect(
      grantShorthand({
        eco: "cargo",
        package: "a",
        versions: " ",
        transitive: true,
        dependency: true,
      }),
    ).toBe("cargo:a:*:dependency");
  });

  it("summarises a grant's clauses, and nothing for versions that do not parse", () => {
    expect(grantSummary(result)).toEqual(["1.2.x releases, without prereleases"]);
    expect(grantSummary({ ...result, versions: "*" })).toEqual([
      "every version, prereleases included, except dev builds",
    ]);
    expect(grantSummary({ ...result, versions: "^1.2" })).toEqual([]);
    expect(
      grantSummary({
        eco: "maven",
        package: "a:b",
        versions: ">=2.0.0-rc2 <3.0.0",
        transitive: true,
      }),
    ).toEqual(["versions from 2.0.0-rc2 up to, not including, 3.0.0; prereleases only of 2.0.0"]);
  });
});
