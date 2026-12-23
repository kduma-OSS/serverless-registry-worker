import { describe, expect, it } from "vitest";
import { ADAPTERS } from "../../src/adapters/index";
import type { Eco } from "../../src/adapters/types";
import {
  MAX_GRANT_VERSIONS_CLAUSES,
  MAX_GRANT_VERSIONS_LENGTH,
  compileGrantVersions,
  describeGrantVersionsError,
  formatGrantVersions,
  isAllVersions,
  matchesGrantVersions,
  parseGrantVersions,
  type GrantVersions,
  type GrantVersionsError,
} from "../../src/core/grantVersions";

const ECOS = Object.keys(ADAPTERS) as Eco[];
const SEMVER_ECOS: Eco[] = ["npm", "cargo", "generic", "swift"];

function parse(eco: Eco, text: string): GrantVersions {
  const result = parseGrantVersions(text, ADAPTERS[eco]);
  if (!result.ok)
    throw new Error(`${eco} ${JSON.stringify(text)}: ${describeGrantVersionsError(result.error)}`);
  return result.value;
}

function parseError(eco: Eco, text: string): GrantVersionsError {
  const result = parseGrantVersions(text, ADAPTERS[eco]);
  if (result.ok) throw new Error(`${eco} ${JSON.stringify(text)} unexpectedly parsed`);
  return result.error;
}

function matches(eco: Eco, expression: string, version: string): boolean {
  return matchesGrantVersions(parse(eco, expression), version, ADAPTERS[eco]);
}

function format(eco: Eco, text: string): string {
  return formatGrantVersions(parse(eco, text));
}

describe("parseGrantVersions: valid syntax", () => {
  it.each(["", " ", "\t \n", "*", "  *  "])("%j is `*`", (text) => {
    for (const eco of ECOS) expect(parse(eco, text)).toEqual({ kind: "all" });
  });

  it("parses every clause form into its model", () => {
    expect(parse("npm", "=1.2.3")).toEqual({
      kind: "anyOf",
      clauses: [{ kind: "exact", version: "1.2.3" }],
    });
    expect(parse("npm", "1.*")).toEqual({
      kind: "anyOf",
      clauses: [
        {
          kind: "interval",
          lower: { version: "1.0.0", inclusive: true },
          upper: { version: "2.0.0", inclusive: false },
          prereleasePolicy: "stable",
          shorthand: "1.*",
        },
      ],
    });
    expect(parse("npm", "1.2.* @pre")).toEqual({
      kind: "anyOf",
      clauses: [
        {
          kind: "interval",
          lower: { version: "1.2.0", inclusive: true },
          upper: { version: "1.3.0", inclusive: false },
          prereleasePolicy: "includeByTarget",
          shorthand: "1.2.*",
        },
      ],
    });
    expect(parse("npm", ">1.0.0 <=2.0.0")).toEqual({
      kind: "anyOf",
      clauses: [
        {
          kind: "interval",
          lower: { version: "1.0.0", inclusive: false },
          upper: { version: "2.0.0", inclusive: true },
          prereleasePolicy: "stable",
        },
      ],
    });
    expect(parse("npm", ">=2.0.0-rc.2 <3.0.0")).toEqual({
      kind: "anyOf",
      clauses: [
        {
          kind: "interval",
          lower: { version: "2.0.0-rc.2", inclusive: true },
          upper: { version: "3.0.0", inclusive: false },
          prereleasePolicy: "explicitBounds",
        },
      ],
    });
    expect(parse("npm", "<2.0.0")).toEqual({
      kind: "anyOf",
      clauses: [
        {
          kind: "interval",
          upper: { version: "2.0.0", inclusive: false },
          prereleasePolicy: "stable",
        },
      ],
    });
    expect(parse("npm", "1.2.0-*")).toEqual({
      kind: "anyOf",
      clauses: [{ kind: "prerelease", target: "1.2.0" }],
    });
    expect(parse("npm", "1.2.0-beta.*")).toEqual({
      kind: "anyOf",
      clauses: [{ kind: "prerelease", target: "1.2.0", channel: "beta" }],
    });
  });

  it("accepts `0.*` and `0.2.*`", () => {
    expect(format("npm", "0.* || 0.2.*")).toBe("0.* || 0.2.*");
  });

  it("accepts a prerelease interval ending at its own target", () => {
    expect(parse("npm", ">=2.0.0-rc.2 <=2.0.0")).toMatchObject({ kind: "anyOf" });
    expect(parse("npm", ">=1.0.0 <=1.0.0")).toMatchObject({ kind: "anyOf" });
  });

  it.each([
    ["1.2.* || 1.5.*", "1.2.* || 1.5.*"],
    ["1.2.*||1.5.*", "1.2.* || 1.5.*"],
    ["1.2.*   ||   1.5.*", "1.2.* || 1.5.*"],
    ["1.2.*\t||\t1.5.*", "1.2.* || 1.5.*"],
    ["  1.2.* ||1.5.*  ", "1.2.* || 1.5.*"],
    [">=1.0.0\t<2.0.0", ">=1.0.0 <2.0.0"],
    [">=1.0.0   <2.0.0  @pre", ">=1.0.0 <2.0.0 @pre"],
    ["\t1.2.*\t@pre\t", "1.2.* @pre"],
  ])("whitespace variant %j", (text, canonical) => {
    expect(format("npm", text)).toBe(canonical);
  });

  it("is independent of the order of the bounds and prints the lower bound first", () => {
    expect(format("npm", "<2.0.0 >=1.0.0")).toBe(">=1.0.0 <2.0.0");
    expect(parse("npm", "<2.0.0 >=1.0.0")).toEqual(parse("npm", ">=1.0.0 <2.0.0"));
    expect(format("npm", "<=2.0.0 >1.0.0 @pre")).toBe(">1.0.0 <=2.0.0 @pre");
  });

  it("keeps clause order and the version text as written", () => {
    expect(format("npm", "=1.2.3 || 1.* || =1.0.0-Beta.1")).toBe("=1.2.3 || 1.* || =1.0.0-Beta.1");
    expect(format("nuget", "=1.2.3.0")).toBe("=1.2.3.0");
    expect(format("npm", "1.2.0-Beta.*")).toBe("1.2.0-Beta.*");
  });

  it("format is idempotent and parse(format(x)) equals parse(x)", () => {
    const texts = [
      "*",
      "=1.2.3",
      "1.*",
      "1.2.* @pre",
      "<2.0.0 >=1.0.0",
      ">1.0.0 <=2.0.0 @pre",
      ">=2.0.0-rc.2 <3.0.0",
      "1.2.0-*",
      "1.2.0-beta.*",
      "1.2.* || 1.5.* @pre || 2.0.0-rc.* || =3.0.0-beta.2",
      " 1.*  ||\t>=2.0.0   <3.0.0 ",
    ];
    for (const eco of SEMVER_ECOS) {
      for (const text of texts) {
        const once = parse(eco, text);
        const canonical = formatGrantVersions(once);
        const again = parse(eco, canonical);
        expect(again).toEqual(once);
        expect(formatGrantVersions(again)).toBe(canonical);
      }
    }
  });

  it("format is idempotent on composer, nuget and maven too", () => {
    const texts: Partial<Record<Eco, string[]>> = {
      composer: [
        "1.2.* || 1.5.* @pre || 2.0.0-rc.* || >=1.0.0-beta.1 <1.0.0",
        "1.2.0-beta.* || =3.0.0",
      ],
      nuget: [
        "1.2.* || 1.5.* @pre || 2.0.0-RC.* || >=1.2.3.4 <2.0.0",
        "=1.2.3.4-Beta.2 || 1.2.0-beta.*",
      ],
      maven: [
        "1.2.* || 1.5.* @pre || 2.0.0-CR.* || >=1.0-alpha-2 <2.0",
        "=1.0-SP1-beta || 1.0.0-milestone.* || 1.2.0-alpha.*",
      ],
    };
    for (const eco of ["composer", "nuget", "maven"] as Eco[]) {
      for (const text of texts[eco] ?? []) {
        const once = parse(eco, text);
        const canonical = formatGrantVersions(once);
        const again = parse(eco, canonical);
        expect(again).toEqual(once);
        expect(formatGrantVersions(again)).toBe(canonical);
      }
    }
  });

  it("wildcard numbers must be safe integers on every ecosystem", () => {
    for (const eco of ECOS) {
      for (const text of ["99999999999999999999.*", "9007199254740991.*", "1.9007199254740991.*"]) {
        expect(parseGrantVersions(text, ADAPTERS[eco]).ok).toBe(false);
      }
    }
    expect(parseError("maven", "9007199254740991.*").reason).toBe(
      "wildcard numbers must be safe integers",
    );
    expect(parseError("maven", "1.9007199254740991.*").reason).toBe(
      "wildcard numbers must be safe integers",
    );
    expect(parse("maven", "9007199254740990.*")).toMatchObject({ kind: "anyOf" });
  });

  it("composer errors say labels must be lower-case", () => {
    const bound = parseError("composer", "=1.0.0-RC1");
    expect(bound.reason).toContain("composer labels must be lower-case");
    expect(bound.example).toBe("=1.0.0-rc1");
    const channel = parseError("composer", "1.2.0-RC.*");
    expect(channel.reason).toContain("composer labels must be lower-case");
    expect(channel.example).toBe("1.2.0-rc.*");
  });

  it("whitespace-only input over the length limit is too long, not `*`", () => {
    expect(parse("npm", " ".repeat(MAX_GRANT_VERSIONS_LENGTH))).toEqual({ kind: "all" });
    const error = parseError("npm", " ".repeat(MAX_GRANT_VERSIONS_LENGTH + 1));
    expect(error.reason).toContain("expression too long");
    expect(error.clause).toBeNull();
  });

  it("accepts the maximum length and clause count", () => {
    const clauses = Array.from({ length: MAX_GRANT_VERSIONS_CLAUSES }, (_, i) => `=1.0.${i}`);
    expect(parse("npm", clauses.join(" || "))).toMatchObject({ kind: "anyOf" });
    const padded = "1.*" + " ".repeat(MAX_GRANT_VERSIONS_LENGTH - 3);
    expect(padded).toHaveLength(MAX_GRANT_VERSIONS_LENGTH);
    expect(parse("npm", padded)).toMatchObject({ kind: "anyOf" });
  });
});

describe("parseGrantVersions: error catalogue", () => {
  // [input, clause number, distinctive reason substring, example]
  const rows: [string, number, string, string | null][] = [
    ["1.2", 1, "a partial version needs `.*` or an operator", "1.2.*"],
    ["1", 1, "a partial version needs `.*` or an operator", "1.*"],
    ["1.2.3", 1, "an exact version needs `=`", "=1.2.3"],
    ["1.x", 1, "`x` is not a wildcard; use `*`", "1.*"],
    ["1.2.x", 1, "`x` is not a wildcard; use `*`", "1.2.*"],
    ["1.X", 1, "`x` is not a wildcard; use `*`", "1.*"],
    ["x", 1, "`x` is not a wildcard; use `*`", "*"],
    ["1.2.3.*", 1, "wildcards cover a major or a minor line only", "1.2.*"],
    ["*.*", 1, "wildcards cover a major or a minor line only", "1.2.*"],
    ["1.*.*", 1, "wildcards cover a major or a minor line only", "1.2.*"],
    ["^1.2", 1, "native `^`/`~` ranges are not supported", ">=1.2.0 <2.0.0"],
    ["~1.2", 1, "native `^`/`~` ranges are not supported", ">=1.2.0 <2.0.0"],
    ["~>1.2", 1, "native `^`/`~` ranges are not supported", ">=1.2.0 <2.0.0"],
    [">=1.0.0, <2.0.0", 1, "separate comparators with a space, not a comma", ">=1.0.0 <2.0.0"],
    ["[1.0,2.0)", 1, "native interval notation is not supported", ">=1.0 <2.0"],
    ["(1.0,2.0]", 1, "native interval notation is not supported", ">=1.0 <2.0"],
    [">=2.0.0 <1.0.0", 1, "the lower bound is above the upper bound", ">=1.0.0 <2.0.0"],
    [">1.0.0 <1.0.0", 1, "the bounds leave no version", ">=1.0.0 <2.0.0"],
    [">=1.0.0 <1.0.0", 1, "the bounds leave no version", ">=1.0.0 <2.0.0"],
    [">1.0.0 <=1.0.0", 1, "the bounds leave no version", ">=1.0.0 <2.0.0"],
    [">=1.0.0 >=2.0.0", 1, "more than one lower bound", ">=1.0.0 <2.0.0"],
    ["<1 <2", 1, "more than one upper bound", ">=1.0.0 <2.0.0"],
    ["1.2.* ||", 2, "empty clause", "1.2.* || 1.5.*"],
    ["|| 1.2.*", 1, "empty clause", "1.2.* || 1.5.*"],
    ["1.* ||  \t || 2.*", 2, "empty clause", "1.2.* || 1.5.*"],
    ["* || 1.2.*", 1, "`*` must stand alone", "*"],
    ["1.2.* || *", 2, "`*` must stand alone", "*"],
    ["=1.2.0 @pre", 1, "`@pre` cannot follow an exact version", "=1.2.0"],
    ["1.2.* @pre @pre", 1, "`@pre` given twice", "1.2.* @pre"],
    ["1.2.0-beta*", 1, "a channel wildcard needs a dot before `*`", "1.2.0-beta.*"],
    ["1.2.0-beta.1.*", 1, "is not a prerelease channel of npm", "1.2.0-beta.*"],
    ["1.2.*-beta.*", 1, "wildcards cannot be combined", "1.2.0-beta.*"],
    ["1.2.0-* @pre", 1, "`@pre` cannot follow a prerelease pattern", "1.2.0-*"],
    [
      ">=1.2.0-beta.1 <2.0.0 @pre",
      1,
      "`@pre` cannot be combined with a prerelease bound",
      ">=1.2.0-beta.1 <2.0.0",
    ],
    [">= 1.2.0", 1, "write the operator next to the version", ">=1.2.0"],
    ["@pre", 1, "`@pre` must follow a wildcard or a range", "1.2.* @pre"],
    ["@pre 1.2.*", 1, "`@pre` must follow a wildcard or a range", "1.2.* @pre"],
    ["* @pre", 1, "`@pre` must follow a wildcard or a range", "1.2.* @pre"],
    ["@stable", 1, "unknown modifier `@stable`", "1.2.* @pre"],
    ["1.2.* @foo", 1, "unknown modifier `@foo`", "1.2.* @pre"],
    ["1.2.* @only-pre", 1, "unknown modifier `@only-pre`", "1.2.* @pre"],
    ["!=1.0.0", 1, "unsupported operator", "=1.0.0"],
    ["==1.0.0", 1, "unsupported operator", "=1.0.0"],
    ["<>1.0.0", 1, "unsupported operator", "=1.0.0"],
    ["1 | 2", 1, "use `||` between alternatives", "1.* || 2.*"],
    ["1.* || 2 | 3", 2, "use `||` between alternatives", "1.* || 2.*"],
    ["1.* || 2.* | 3.*", 2, "use `||` between alternatives", "1.* || 2.*"],
    ["=1.0.0.0.0", 1, "is not a valid npm version", null],
    ["1.* || =abc", 2, "`abc` is not a valid npm version", null],
    [">=1.2", 1, "`1.2` is not a valid npm version", null],
    [">=1.*", 1, "`1.*` is not a valid npm version", null],
    ["=1.*", 1, "`1.*` is not a valid npm version", null],
    ["01.*", 1, "wildcard numbers must be decimal without leading zeros", "1.*"],
    ["1.02.*", 1, "wildcard numbers must be decimal without leading zeros", "1.*"],
    ["1.2.0-1.*", 1, "`1` is not a prerelease channel of npm", "1.2.0-beta.*"],
    ["1.2-beta.*", 1, "`1.2` is not a valid npm version", null],
    ["1.2.0-beta.* 1.3.*", 1, "cannot be combined with other terms", "1.2.* @pre"],
    ["1.* 2.*", 1, "cannot be combined with other terms", "1.2.* @pre"],
    ["1.2.* >=1.0.0", 1, "cannot be combined with other terms", "1.2.* @pre"],
    ["&& 1", 1, "is not a valid npm version", null],
    ["=1.0.0 <2.0.0", 1, "cannot be combined with other terms", "=1.2.0"],
    ["<2.0.0 =1.0.0", 1, "cannot be combined with other terms", "=1.2.0"],
    ["=1.0.0 1.2.*", 1, "cannot be combined with other terms", "=1.2.0"],
    ["=1.0 <2.0.0", 1, "`1.0` is not a valid npm version", null],
  ];

  it.each(rows)("%j", (input, clause, reason, example) => {
    const error = parseError("npm", input);
    expect(error.clause).toBe(clause);
    expect(error.reason).toContain(reason);
    if (example !== null) expect(error.example).toBe(example);
    expect(error.reason).toMatch(/^[a-z`]/);
    expect(error.reason).not.toMatch(/\.$/);
  });

  it("reports an exact version combined with a comparator in every ecosystem", () => {
    for (const eco of ECOS) {
      for (const text of ["=1.0.0 <2.0.0", ">=1.0.0 =2.0.0"]) {
        const error = parseError(eco, text);
        expect(error.reason).toContain("cannot be combined with other terms");
      }
    }
  });

  it("treats CR and LF as blanks, never in the canonical text", () => {
    for (const eco of ECOS) {
      expect(format(eco, "1.*\r\n")).toBe("1.*");
      expect(format(eco, "\r\n1.* \r\n||\n2.*\r\n")).toBe("1.* || 2.*");
      expect(format(eco, ">=1.0.0\r\n<2.0.0 \n@pre")).not.toMatch(/[\r\n]/);
      expect(format(eco, ">=1.0.0\r\n<2.0.0")).toBe(">=1.0.0 <2.0.0");
    }
  });

  it("applies the length limit to the raw input including CR and LF", () => {
    const error = parseError("npm", "1.*" + "\r\n".repeat(MAX_GRANT_VERSIONS_LENGTH));
    expect(error.reason).toContain("expression too long");
  });

  it("reports the offending clause text", () => {
    const error = parseError("npm", "1.* ||   >= 2.0.0  || 3.*");
    expect(error.clause).toBe(2);
    expect(error.clauseText).toBe(">= 2.0.0");
  });

  it("reports the first error only", () => {
    expect(parseError("npm", "1.2 || 1.x").clause).toBe(1);
  });

  it("rejects an expression over 1024 characters (no clause)", () => {
    const error = parseError("npm", "1.*" + " ".repeat(MAX_GRANT_VERSIONS_LENGTH - 2));
    expect(error).toMatchObject({ clause: null, clauseText: null, example: null });
    expect(error.reason).toContain("expression too long");
  });

  it("rejects more than 64 clauses (no clause)", () => {
    const clauses = Array.from({ length: MAX_GRANT_VERSIONS_CLAUSES + 1 }, (_, i) => `=1.0.${i}`);
    const error = parseError("npm", clauses.join("||"));
    expect(error).toMatchObject({ clause: null, clauseText: null, example: null });
    expect(error.reason).toContain("too many clauses");
  });

  it("is linear on adversarial input", () => {
    const started = Date.now();
    for (const text of [
      ">=".repeat(500),
      "1." + "0.".repeat(400) + "*",
      "|".repeat(1024),
      " ".repeat(500) + "x" + " ".repeat(500),
      "1.2.0-" + "a-".repeat(500) + "*",
    ]) {
      expect(() => parseGrantVersions(text, ADAPTERS.npm)).not.toThrow();
    }
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("invalid versions per ecosystem", () => {
    expect(parseError("composer", "=1.0.0-RC1").reason).toContain("not a valid composer version");
    expect(parseError("composer", ">=1.2").reason).toContain(
      "`1.2` is not a valid composer version",
    );
    expect(parse("nuget", ">=1.2")).toMatchObject({ kind: "anyOf" });
    expect(parse("maven", ">=1.2")).toMatchObject({ kind: "anyOf" });
    expect(parseError("npm", "=1.2.3.4").reason).toContain("not a valid npm version");
    expect(parseError("maven", "=1.0-SNAPSHOT").reason).toContain("not a valid maven version");
  });

  it("rejects a generated wildcard bound the ecosystem cannot hold", () => {
    expect(parseError("nuget", "2147483647.*").reason).toContain(
      "`2147483648.0.0` is not a valid nuget version",
    );
    expect(parse("nuget", "2147483646.*")).toMatchObject({ kind: "anyOf" });
    expect(parseError("npm", "9007199254740991.*").reason).toContain("is not a valid npm version");
  });

  it("rejects an unrecognizable maven prerelease bound", () => {
    for (const text of [">=1.0-SP1-beta", "<1.0-SP1-beta", ">=1.0.0-rc.1+build.5"]) {
      const error = parseError("maven", text);
      expect(error.reason).toContain("has no recognizable target version");
      expect(error.example).toMatch(/^=/);
    }
    // An exact version needs no target.
    expect(parse("maven", "=1.0-SP1-beta")).toMatchObject({ kind: "anyOf" });
  });

  describe("prerelease channel probe", () => {
    it("composer accepts lower-case labels only", () => {
      expect(parse("composer", "1.2.0-beta.*")).toMatchObject({ kind: "anyOf" });
      expect(parse("composer", "1.2.0-rc.*")).toMatchObject({ kind: "anyOf" });
      expect(parseError("composer", "1.2.0-RC.*").reason).toContain(
        "`RC` is not a prerelease channel of composer",
      );
      expect(parseError("composer", "1.2.0-nightly.*").reason).toContain(
        "`nightly` is not a prerelease channel of composer",
      );
    });

    it("maven normalises aliases", () => {
      const cr = parse("maven", "1.0.0-CR.*");
      expect(cr).toMatchObject({ kind: "anyOf" });
      expect(formatGrantVersions(cr)).toBe("1.0.0-CR.*");
      expect(matchesGrantVersions(cr, "1.0.0-rc1", ADAPTERS.maven)).toBe(true);
      expect(matchesGrantVersions(cr, "1.0.0-CR2", ADAPTERS.maven)).toBe(true);
      expect(matchesGrantVersions(parse("maven", "1.0.0-rc.*"), "1.0.0-CR2", ADAPTERS.maven)).toBe(
        true,
      );
      expect(parseError("maven", "1.0.0-nightly.*").reason).toContain(
        "is not a prerelease channel",
      );
    });

    it("nuget is case-insensitive, semver is case-sensitive", () => {
      expect(matches("nuget", "1.2.0-Beta.*", "1.2.0-beta.1")).toBe(true);
      expect(matches("nuget", "1.2.0-beta.*", "1.2.0-BETA.1")).toBe(true);
      for (const eco of SEMVER_ECOS) {
        expect(matches(eco, "1.2.0-Beta.*", "1.2.0-beta.1")).toBe(false);
        expect(matches(eco, "1.2.0-Beta.*", "1.2.0-Beta.1")).toBe(true);
      }
    });

    it("the release part must be a valid non-prerelease version of the ecosystem", () => {
      expect(parseError("npm", "1.2-beta.*").reason).toContain("not a valid npm version");
      expect(parseError("composer", "1.2.0.0-*").reason).toContain("not a valid composer version");
      expect(parse("nuget", "1.2-*")).toMatchObject({ kind: "anyOf" });
      expect(parse("nuget", "1.2.3.4-*")).toMatchObject({ kind: "anyOf" });
      expect(parse("maven", "1-*")).toMatchObject({ kind: "anyOf" });
    });
  });

  it("describeGrantVersionsError builds the message", () => {
    expect(
      describeGrantVersionsError({
        clause: 2,
        clauseText: "1.2",
        reason: "a partial version needs `.*` or an operator",
        example: "1.2.*",
      }),
    ).toBe(
      "Grant `versions` is invalid: clause 2 `1.2`: a partial version needs `.*` or an operator. Example: `1.2.*`.",
    );
    expect(
      describeGrantVersionsError({
        clause: null,
        clauseText: null,
        reason: "expression too long (more than 1024 characters)",
        example: null,
      }),
    ).toBe("Grant `versions` is invalid: expression too long (more than 1024 characters).");
    expect(
      describeGrantVersionsError({ clause: 1, clauseText: "x", reason: "bad", example: null }),
    ).toBe("Grant `versions` is invalid: clause 1 `x`: bad.");
  });
});

type Row = [version: string, expected: boolean];

/**
 * Shared matching table: [expression, rows]. A row is skipped for an ecosystem when the version
 * is invalid there, or when the ecosystem classes it differently (stable vs prerelease) or cannot
 * name its target (Maven `1.2.0-betamax.1`, `1.2.0-beta.2.1`); those get their own tests below.
 */
const TABLE: [string, Row[]][] = [
  [
    "1.*",
    [
      ["1.0.0", true],
      ["1.9.9", true],
      ["1.0.0-alpha.1", false],
      ["2.0.0", false],
      ["0.9.9", false],
    ],
  ],
  [
    "0.2.* @pre",
    [
      ["0.2.0", true],
      ["0.2.5-beta.1", true],
      ["0.3.0-beta.1", false],
      ["0.1.9", false],
    ],
  ],
  [
    ">=1.2.0 <2.0.0 @pre",
    [
      ["1.1.9", false],
      ["1.2.0-alpha.1", true],
      ["1.2.0", true],
      ["1.5.0-beta.2", true],
      ["1.9.9", true],
      ["2.0.0-rc.1", false],
      ["2.0.0", false],
    ],
  ],
  [
    ">=1.2.0 <2.0.0",
    [
      ["1.2.0", true],
      ["1.5.0-beta.2", false],
      ["2.0.0", false],
    ],
  ],
  [
    "1.2.0-*",
    [
      ["1.2.0-alpha.1", true],
      ["1.2.0-beta", true],
      ["1.2.0-beta.1", true],
      ["1.2.0-beta.2.1", true],
      ["1.2.0-betamax.1", true],
      ["1.2.0-rc", true],
      ["1.2.0-rc.1", true],
      ["1.2.0", false],
      ["1.2.1-beta.1", false],
    ],
  ],
  [
    "1.2.0-beta.*",
    [
      ["1.2.0-alpha.1", false],
      ["1.2.0-beta", false],
      ["1.2.0-beta.1", true],
      ["1.2.0-beta.2.1", true],
      ["1.2.0-betamax.1", false],
      ["1.2.0-rc", false],
      ["1.2.0-rc.1", false],
      ["1.2.0", false],
      ["1.2.1-beta.1", false],
    ],
  ],
  [
    "1.2.0-rc.*",
    [
      ["1.2.0-alpha.1", false],
      ["1.2.0-beta.1", false],
      ["1.2.0-rc", false],
      ["1.2.0-rc.1", true],
      ["1.2.0", false],
      ["1.2.1-rc.1", false],
    ],
  ],
  [
    ">=2.0.0-rc.2 <3.0.0",
    [
      ["2.0.0-alpha.1", false],
      ["2.0.0-beta.5", false],
      ["2.0.0-rc.1", false],
      ["2.0.0-rc.2", true],
      ["2.0.0-rc.3", true],
      ["2.0.0", true],
      ["2.1.0-beta.1", false],
      ["2.1.0", true],
      ["2.9.9", true],
      ["3.0.0-rc.1", false],
      ["3.0.0", false],
    ],
  ],
  [
    ">=2.0.0-beta.3 <2.0.0-rc.1",
    [
      ["2.0.0-beta.2", false],
      ["2.0.0-beta.3", true],
      ["2.0.0-beta.9", true],
      ["2.0.0-rc.1", false],
      ["2.0.0", false],
      ["1.9.9", false],
    ],
  ],
  [
    ">=2.0.0-rc.2 <2.0.0",
    [
      ["2.0.0-rc.1", false],
      ["2.0.0-rc.2", true],
      ["2.0.0-rc.9", true],
      ["2.0.0", false],
    ],
  ],
  [
    ">=2.0.0-rc.2 <=2.0.0",
    [
      ["2.0.0-rc.1", false],
      ["2.0.0-rc.2", true],
      ["2.0.0", true],
      ["2.0.1", false],
    ],
  ],
  [
    ">=2.0.0-beta.1 <3.0.0-rc.1",
    [
      ["1.9.9", false],
      ["2.0.0-alpha.1", false],
      ["2.0.0-beta.1", true],
      ["2.0.0-rc.1", true],
      ["2.0.0", true],
      ["2.5.0", true],
      ["2.5.0-beta.1", false],
      ["3.0.0-beta.1", true],
      ["3.0.0-rc.1", false],
      ["3.0.0", false],
    ],
  ],
  [
    "1.2.* || 1.5.* @pre || 2.0.0-rc.* || =3.0.0-beta.2",
    [
      ["1.2.5", true],
      ["1.2.6-beta.1", false],
      ["1.3.0", false],
      ["1.5.0-alpha.1", true],
      ["1.5.8", true],
      ["1.6.0-beta.1", false],
      ["2.0.0-beta.1", false],
      ["2.0.0-rc.1", true],
      ["2.0.0-rc.2", true],
      ["2.0.0", false],
      ["3.0.0-beta.1", false],
      ["3.0.0-beta.2", true],
    ],
  ],
  [
    "<2.0.0",
    [
      ["0.0.1", true],
      ["1.9.9", true],
      ["1.9.9-beta.1", false],
      ["2.0.0", false],
    ],
  ],
  [
    ">1.0.0 @pre",
    [
      ["1.0.0", false],
      ["1.0.1", true],
      ["1.0.0-beta.1", false],
      ["1.0.1-beta.1", true],
      ["9.0.0-rc.1", true],
    ],
  ],
  [
    "=1.2.3",
    [
      ["1.2.3", true],
      ["1.2.4", false],
      ["1.2.3-beta.1", false],
    ],
  ],
  [
    "*",
    [
      ["1.2.3", true],
      ["1.2.3-beta.1", true],
      ["0.0.1-x", true],
    ],
  ],
];

function sameClass(eco: Eco, version: string): boolean {
  const adapter = ADAPTERS[eco];
  if (!adapter.validateVersion(version)) return false;
  const pre = adapter.isPrerelease(version);
  if (pre !== version.includes("-")) return false;
  return !pre || adapter.prereleaseInfo(version) !== null;
}

describe("matchesGrantVersions: worked examples on every ecosystem", () => {
  for (const [expression, rows] of TABLE) {
    describe(expression, () => {
      for (const eco of ECOS) {
        it(eco, () => {
          const value = parse(eco, expression);
          let checked = 0;
          for (const [version, expected] of rows) {
            if (!sameClass(eco, version)) continue;
            checked++;
            expect(
              matchesGrantVersions(value, version, ADAPTERS[eco]),
              `${eco} ${expression} vs ${version}`,
            ).toBe(expected);
          }
          expect(checked).toBeGreaterThan(0);
        });
      }
    });
  }

  it("the table covers all eight ecosystems with real versions", () => {
    expect(ECOS).toHaveLength(8);
    for (const eco of ECOS) {
      const stable = TABLE.flatMap(([, rows]) => rows).filter(([v]) => sameClass(eco, v));
      expect(stable.length).toBeGreaterThan(20);
    }
  });

  it.each([
    ["1.*", ">=1.0.0 <2.0.0"],
    ["1.2.*", ">=1.2.0 <1.3.0"],
    ["0.*", ">=0.0.0 <1.0.0"],
    ["0.2.*", ">=0.2.0 <0.3.0"],
    ["1.* @pre", ">=1.0.0 <2.0.0 @pre"],
    ["1.2.* @pre", ">=1.2.0 <1.3.0 @pre"],
    ["0.* @pre", ">=0.0.0 <1.0.0 @pre"],
    ["0.2.* @pre", ">=0.2.0 <0.3.0 @pre"],
  ])("wildcard %s matches like %s", (wildcard, interval) => {
    const versions = [
      "0.0.0",
      "0.1.9",
      "0.2.0",
      "0.2.9",
      "0.3.0",
      "0.2.5-beta.1",
      "0.3.0-beta.1",
      "1.0.0-alpha.1",
      "1.0.0",
      "1.2.0",
      "1.2.9-rc.1",
      "1.3.0-rc.1",
      "1.3.0",
      "1.9.9",
      "2.0.0-rc.1",
      "2.0.0",
    ];
    for (const eco of ECOS) {
      const a = parse(eco, wildcard);
      const b = parse(eco, interval);
      for (const v of versions) {
        if (!ADAPTERS[eco].validateVersion(v)) continue;
        expect(matchesGrantVersions(a, v, ADAPTERS[eco])).toBe(
          matchesGrantVersions(b, v, ADAPTERS[eco]),
        );
      }
    }
  });

  it("`*` matches every valid version, prereleases included", () => {
    for (const eco of ECOS) {
      const all = parse(eco, "*");
      expect(isAllVersions(all)).toBe(true);
      expect(matchesGrantVersions(all, "1.2.3", ADAPTERS[eco])).toBe(true);
      expect(matchesGrantVersions(all, "1.2.3-rc1", ADAPTERS[eco])).toBe(
        ADAPTERS[eco].validateVersion("1.2.3-rc1"),
      );
    }
    expect(isAllVersions(parse("npm", "1.*"))).toBe(false);
  });

  it("clauses never influence each other", () => {
    const value = parse("npm", ">=1.0.0-beta.1 <2.0.0 || 3.* @pre");
    expect(matchesGrantVersions(value, "3.1.0-beta.1", ADAPTERS.npm)).toBe(true);
    expect(matchesGrantVersions(value, "3.1.0", ADAPTERS.npm)).toBe(true);
    expect(matchesGrantVersions(value, "1.5.0-beta.1", ADAPTERS.npm)).toBe(false);
    expect(matchesGrantVersions(value, "1.0.0-beta.2", ADAPTERS.npm)).toBe(true);
  });

  it("prerelease patterns select by target, not by textual prefix", () => {
    expect(matches("npm", "1.2.0-*", "1.2.0-0")).toBe(true);
    expect(matches("npm", "1.2.0-*", "1.20.0-beta.1")).toBe(false);
    expect(matches("npm", "1.2.0-*", "11.2.0-beta.1")).toBe(false);
  });
});

describe("matchesGrantVersions: oci", () => {
  // The columns follow docs/api.md 5.1.5; every version name is matched against every expression.
  const NAMES = [
    "1.4.2",
    "v1.4.2",
    "1.4.2_20261220",
    "1.4.2-alpine",
    "1.4.2-rc.1",
    "v1.4.2-rc.1_5",
    "1.5.0",
    "2.0.0",
    "2026-12-20",
    "main-abc123",
    "main",
    `untagged-sha256-${"a".repeat(64)}`,
    `sha256-${"b".repeat(64)}.sig`,
  ];
  const STABLE_142 = ["1.4.2", "v1.4.2", "1.4.2_20261220"];
  const RC = ["1.4.2-rc.1", "v1.4.2-rc.1_5"];
  const PRE_142 = ["1.4.2-alpine", ...RC];

  it.each<[string, string[]]>([
    ["*", NAMES],
    ["1.*", [...STABLE_142, "1.5.0"]],
    ["1.4.*", STABLE_142],
    ["1.* @pre", [...STABLE_142, ...PRE_142, "1.5.0"]],
    ["1.4.2-*", PRE_142],
    ["1.4.2-rc.*", RC],
    ["1.4.2-alpine.*", []],
    [">=1.4.2", [...STABLE_142, "1.5.0", "2.0.0"]],
    [">=v1.4.2_7 <=1.4.2", STABLE_142],
    [">1.4.2", ["1.5.0", "2.0.0"]],
    ["<1.4.2", []],
    [">=1.4.2-b <1.5.0", [...STABLE_142, ...RC]],
    [">=0.0.0 @pre", [...STABLE_142, ...PRE_142, "1.5.0", "2.0.0"]],
    ["=1.4.2", ["1.4.2"]],
    ["=v1.4.2", ["v1.4.2"]],
    ["=1.4.2_20261220", ["1.4.2_20261220"]],
    ["=1.4.2-alpine", ["1.4.2-alpine"]],
    ["=main", ["main"]],
    ["=2026-12-20", ["2026-12-20"]],
    [`=untagged-sha256-${"a".repeat(64)}`, [`untagged-sha256-${"a".repeat(64)}`]],
    ["2.* || =main", ["2.0.0", "main"]],
  ])("%s", (expression, expected) => {
    const found = NAMES.filter((name) => matches("oci", expression, name));
    expect(found.sort()).toEqual([...expected].sort());
    expect(format("oci", expression)).toBe(expression);
  });

  it.each([
    ">=main",
    "<2026-12-20",
    ">=1.0.0 <main",
    "=1.4",
    "=latest",
    "=v1",
    "=1.4.2+5",
    "main-*",
    "v1.*",
    "v1.4.2-*",
    "main",
  ])("rejects %s", (expression) => {
    expect(parseGrantVersions(expression, ADAPTERS.oci).ok).toBe(false);
  });
});

describe("matchesGrantVersions: ecosystem special cases", () => {
  it("maven: exact is textual identity, ranges compare without a textual tie-break", () => {
    expect(matches("maven", "=2.3.1", "2.3.1")).toBe(true);
    expect(matches("maven", "=2.3.1", "2.3.1.Final")).toBe(false);
    expect(matches("maven", ">=2.3.1", "2.3.1")).toBe(true);
    expect(matches("maven", ">=2.3.1", "2.3.1.Final")).toBe(true);
    expect(matches("maven", ">2.3.1", "2.3.1")).toBe(false);
    expect(matches("maven", ">2.3.1", "2.3.1.Final")).toBe(false);
    expect(matches("maven", ">2.3.1", "2.3.2")).toBe(true);
  });

  it("maven: wildcards", () => {
    for (const v of ["1.2", "1.2.Final", "1.2-SP1", "1.2.3"]) {
      expect(matches("maven", "1.2.*", v), v).toBe(true);
    }
    expect(matches("maven", "1.2.*", "1.3")).toBe(false);
    expect(matches("maven", "1.2.*", "1.1.9")).toBe(false);
    expect(matches("maven", "1.*", "1.2-SP1")).toBe(true);
  });

  it("maven: prerelease patterns", () => {
    for (const v of ["2.0.0-RC1", "2.0.0-CR2", "2.0-rc-3", "2.0.0.RC1", "2.0.0-rc.4"]) {
      expect(matches("maven", "2.0.0-rc.*", v), v).toBe(true);
    }
    expect(matches("maven", "2.0.0-rc.*", "2.0.0-beta1")).toBe(false);
    expect(matches("maven", "1.0-beta.*", "1.0-beta-2")).toBe(true);
    expect(matches("maven", "1.0-beta.*", "1.0-beta")).toBe(false);
    expect(matches("maven", "1.0.0-*", "1.0-alpha-1")).toBe(true);
  });

  it("maven: prereleases with an unknown target match only `*` and exact clauses", () => {
    const odd = "1.0-SP1-beta";
    expect(ADAPTERS.maven.isPrerelease(odd)).toBe(true);
    expect(ADAPTERS.maven.prereleaseInfo(odd)).toBeNull();
    expect(matches("maven", "*", odd)).toBe(true);
    expect(matches("maven", `=${odd}`, odd)).toBe(true);
    expect(matches("maven", "1.* @pre", odd)).toBe(false);
    expect(matches("maven", ">=0.1 @pre", odd)).toBe(false);
    expect(matches("maven", "1.0-*", odd)).toBe(false);
    expect(matches("maven", ">=1.0-rc.1", odd)).toBe(false);
  });

  it("nuget: exact uses the stored identity", () => {
    expect(matches("nuget", "=1.2.3", "1.2.3")).toBe(true);
    expect(matches("nuget", "=1.2.3", "1.2.3.0")).toBe(true);
    expect(matches("nuget", "=1.2.3.0", "1.2.3")).toBe(true);
    expect(matches("nuget", "=1.2.3.0", "1.2.3.0")).toBe(true);
    expect(matches("nuget", "=1.2.3", "1.2.3.4")).toBe(false);
    expect(matches("nuget", "=1.2.3-Beta.1", "1.2.3-beta.1")).toBe(true);
  });

  it("nuget: four-part targets", () => {
    expect(matches("nuget", "1.2.3-*", "1.2.3.4-beta.1")).toBe(false);
    expect(matches("nuget", "1.2.3.4-*", "1.2.3.4-beta.1")).toBe(true);
    expect(matches("nuget", "1.2.3.4-beta.*", "1.2.3.4-beta.1")).toBe(true);
    expect(matches("nuget", "1.2.3.4-*", "1.2.3-beta.1")).toBe(false);
    expect(matches("nuget", "1.2.* @pre", "1.2.3.4-beta.1")).toBe(true);
    expect(matches("nuget", "1.2.*", "1.2.3.4")).toBe(true);
  });

  it("nuget: channels are case-insensitive", () => {
    expect(matches("nuget", "1.2.0-Beta.*", "1.2.0-beta.1")).toBe(true);
    expect(matches("nuget", "1.2.0-beta.*", "1.2.0-Beta.1")).toBe(true);
  });

  it("composer: beta1 and beta.1 are the same channel, bare beta is not", () => {
    expect(matches("composer", "1.2.0-beta.*", "1.2.0-beta1")).toBe(true);
    expect(matches("composer", "1.2.0-beta.*", "1.2.0-beta.1")).toBe(true);
    expect(matches("composer", "1.2.0-beta.*", "1.2.0-beta")).toBe(false);
    expect(matches("composer", "1.2.0-beta.*", "1.2.0-rc1")).toBe(false);
    expect(matches("composer", "1.2.0-*", "1.2.0-beta")).toBe(true);
    expect(matches("composer", "1.2.0-*", "1.2.0-alpha2")).toBe(true);
    expect(matches("composer", "1.2.0-*", "1.2.0")).toBe(false);
  });

  it("composer: ranges and exact", () => {
    expect(matches("composer", ">=1.2.0-beta1 <2.0.0", "1.2.0-beta2")).toBe(true);
    expect(matches("composer", ">=1.2.0-beta1 <2.0.0", "1.2.0-alpha1")).toBe(false);
    expect(matches("composer", "1.2.* @pre", "1.2.0-RC1")).toBe(false);
    expect(matches("composer", "1.2.* @pre", "1.2.0-rc1")).toBe(true);
    // `rc2` and `rc.2` are distinct stored versions: exact tells them apart.
    expect(matches("composer", "=1.0.0-rc2", "1.0.0-rc2")).toBe(true);
    expect(matches("composer", "=1.0.0-rc2", "1.0.0-rc.2")).toBe(false);
    expect(matches("composer", "1.* @pre", "1.0.0-beta1")).toBe(true);
    expect(matches("composer", "1.*", "1.0.0-beta1")).toBe(false);
  });

  it("semver: bare prerelease identifiers", () => {
    for (const eco of SEMVER_ECOS) {
      expect(matches(eco, "1.2.0-beta.*", "1.2.0-beta1")).toBe(false);
      expect(matches(eco, "1.2.0-*", "1.2.0-beta1")).toBe(true);
      expect(matches(eco, "1.2.0-beta.*", "1.2.0-beta.2.1")).toBe(true);
    }
  });

  it("an exact version is plain string equality outside NuGet", () => {
    for (const eco of ["npm", "cargo", "generic", "swift", "maven"] as const) {
      expect(matches(eco, "=1.2.3", "1.2.3")).toBe(true);
      expect(matches(eco, "=1.2.3-beta.1", "1.2.3-beta.1")).toBe(true);
      expect(matches(eco, "=1.2.3", "1.2.4")).toBe(false);
    }
  });
});

describe("matchesGrantVersions: invalid candidates", () => {
  const expressions = ["*", "=1.2.3", "1.*", "1.* @pre", ">=1.0.0", "1.2.0-*", "1.2.0-beta.*"];
  const candidates = [
    "",
    " ",
    "x",
    "1",
    "1.2",
    "1.2.3.4.5",
    "v1.2.3",
    "1.2.3 ",
    "1.*",
    "=1.2.3",
    "01.2.3",
    "1.2.3-",
    "\u0000",
  ];

  it("never match and never throw, except `*`, which covers every version text as in 0.5.0", () => {
    for (const eco of ECOS) {
      for (const expression of expressions) {
        const value = parseGrantVersions(expression, ADAPTERS[eco]);
        if (!value.ok) continue;
        for (const candidate of candidates) {
          if (ADAPTERS[eco].validateVersion(candidate)) continue;
          expect(() => matchesGrantVersions(value.value, candidate, ADAPTERS[eco])).not.toThrow();
          expect(matchesGrantVersions(value.value, candidate, ADAPTERS[eco])).toBe(
            expression === "*",
          );
        }
      }
    }
  });
});

describe("compileGrantVersions", () => {
  it("returns the same object for the same eco and text", () => {
    const a = compileGrantVersions("1.2.* || 2.*", ADAPTERS.npm);
    expect(a).not.toBeNull();
    expect(compileGrantVersions("1.2.* || 2.*", ADAPTERS.npm)).toBe(a);
    expect(compileGrantVersions("*", ADAPTERS.npm)).toBe(compileGrantVersions("*", ADAPTERS.npm));
  });

  it("keys by ecosystem", () => {
    const npm = compileGrantVersions(">=1.2", ADAPTERS.npm);
    const nuget = compileGrantVersions(">=1.2", ADAPTERS.nuget);
    expect(npm).toBeNull();
    expect(nuget).not.toBeNull();
    expect(compileGrantVersions(">=1.2", ADAPTERS.npm)).toBeNull();
    expect(compileGrantVersions(">=1.2", ADAPTERS.nuget)).toBe(nuget);
  });

  it("returns null for invalid text", () => {
    expect(compileGrantVersions("1.2", ADAPTERS.npm)).toBeNull();
    expect(compileGrantVersions("1.2", ADAPTERS.npm)).toBeNull();
    expect(compileGrantVersions("x".repeat(2000), ADAPTERS.npm)).toBeNull();
  });

  it("is bounded and still correct after the cache is cleared", () => {
    const first = compileGrantVersions("=0.0.1", ADAPTERS.npm);
    for (let i = 0; i < 2100; i++) compileGrantVersions(`=1.0.${i}`, ADAPTERS.npm);
    const again = compileGrantVersions("=0.0.1", ADAPTERS.npm);
    expect(again).toEqual(first);
    expect(compileGrantVersions("=0.0.1", ADAPTERS.npm)).toBe(again);
  });

  it("parses to the same value as parseGrantVersions", () => {
    const text = ">=1.0.0 <2.0.0 @pre || =3.0.0";
    expect(compileGrantVersions(text, ADAPTERS.cargo)).toEqual(parse("cargo", text));
  });
});
