import { describe, expect, it } from "vitest";
import { ADAPTERS } from "../../src/adapters/index";
import type { Eco } from "../../src/adapters/types";
import { ValidationError } from "../../src/core/errors";
import {
  allowedPackages,
  compileGrants,
  coversAllVersions,
  isAllowed,
  isDependencyOnly,
  isPackageAllowed,
  isValidPackagePattern,
  matchesPackage,
  parseGrantShorthand,
  validateGrant,
  validateGrants,
  type Grant,
} from "../../src/core/grants";

/** The `ValidationError` a call throws. */
function failure(run: () => unknown): ValidationError {
  try {
    run();
  } catch (err) {
    expect(err).toBeInstanceOf(ValidationError);
    return err as ValidationError;
  }
  throw new Error("expected a ValidationError");
}

describe("validateGrant versions", () => {
  it("parses the shared grant syntax and stores the canonical text", () => {
    expect(
      validateGrant({ eco: "generic", package: "acme-tool", versions: "  1.*  ||   2.0.0-beta.*" }),
    ).toEqual({
      eco: "generic",
      package: "acme-tool",
      versions: "1.* || 2.0.0-beta.*",
      transitive: true,
    });
    expect(
      validateGrant({ eco: "npm", package: "x", versions: ">=1.2.0   <2.0.0 @pre" }).versions,
    ).toBe(">=1.2.0 <2.0.0 @pre");
  });

  it("reads a blank or missing `versions` as `*`", () => {
    expect(validateGrant({ eco: "npm", package: "x" }).versions).toBe("*");
    expect(validateGrant({ eco: "npm", package: "x", versions: "" }).versions).toBe("*");
    expect(validateGrant({ eco: "npm", package: "x", versions: "  " }).versions).toBe("*");
  });

  it("validates with the grant's own ecosystem, whether it is enabled or not", () => {
    // NuGet takes four-part versions, npm does not; Composer takes lower-case labels only.
    expect(validateGrant({ eco: "nuget", package: "x", versions: "=1.2.3.4" }).versions).toBe(
      "=1.2.3.4",
    );
    expect(() => validateGrant({ eco: "npm", package: "x", versions: "=1.2.3.4" })).toThrow(
      ValidationError,
    );
    expect(() => validateGrant({ eco: "composer", package: "x", versions: "=1.0.0-RC1" })).toThrow(
      ValidationError,
    );
    expect(validateGrant({ eco: "maven", package: "a:b", versions: ">=1.0 <2.0" }).versions).toBe(
      ">=1.0 <2.0",
    );
  });

  it.each([
    ["^1.2", 1, "native `^`/`~` ranges are not supported"],
    ["1.2.3", 1, "an exact version needs `=`"],
    ["1.2", 1, "a partial version needs `.*` or an operator"],
    ["1.2.* ||", 2, "empty clause"],
    ["1.* || 1.2", 2, "a partial version needs `.*` or an operator"],
    ["* || 1.*", 1, "`*` must stand alone"],
  ])("explains %j (clause %i)", (versions, clause, reason) => {
    const error = failure(() => validateGrant({ eco: "npm", package: "x", versions }));
    expect(error.code).toBe("invalid_request");
    expect(error.message).toMatch(/^Grant `versions` is invalid: /);
    expect(error.details).toMatchObject({ clause, reason });
    expect(error.details).toHaveProperty("example");
  });

  it("reports the clause number, the reason and an example in the message", () => {
    const error = failure(() =>
      validateGrant({ eco: "npm", package: "x", versions: "1.* || 1.2.3" }),
    );
    expect(error.message).toBe(
      "Grant `versions` is invalid: clause 2 `1.2.3`: an exact version needs `=`. Example: `=1.2.3`.",
    );
    expect(error.details).toEqual({
      clause: 2,
      reason: "an exact version needs `=`",
      example: "=1.2.3",
    });
  });

  it("rejects what is not a string", () => {
    expect(() => validateGrant({ eco: "npm", package: "x", versions: 1 })).toThrow(ValidationError);
  });
});

describe("matchesPackage", () => {
  it.each([
    ["*", "acme/sdk", undefined, true],
    ["*", "@acme/sdk", undefined, true],
    ["*", "acme-core", undefined, true],
    ["acme/sdk", "acme/sdk", undefined, true],
    ["acme/sdk", "acme/sdk2", undefined, false],
    ["acme/*", "acme/sdk", undefined, true],
    ["acme/*", "acme/sdk/extra", undefined, false],
    ["acme/*", "other/sdk", undefined, false],
    ["acme/*", "acme", undefined, false],
    ["@acme/*", "@acme/sdk", undefined, true],
    ["@acme/*", "@other/sdk", undefined, false],
    ["acme-*", "acme-core", undefined, true],
    ["acme-*", "acme-core/x", undefined, false],
    ["acme-*", "acme", undefined, false],
    ["acme*", "acme/sdk", undefined, false],
    ["Acme/*", "acme/sdk", undefined, false],
    ["Acme/*", "acme/sdk", "composer", true],
    ["acme/SDK", "acme/sdk", "composer", true],
    ["@Acme/sdk", "@acme/sdk", "npm", true],
    ["Acme-core", "acme-core", "cargo", false],
    ["acme-*", "acme-Core", "cargo", true],
    ["com.acme:*", "com.acme:sdk", "maven", true],
    ["com.acme:*", "com.acme.tools:sdk", "maven", false],
    ["com.acme.*:*", "com.acme.tools:sdk", "maven", true],
    ["com.acme.*:*", "com.acme:sdk", "maven", false],
    ["com.acme.*:*", "com.acme.tools:sdk", "generic", false],
    ["com.acme:*", "com.acmex:sdk", "maven", false],
    ["com.acme:sdk", "comxacme:sdk", "maven", false],
    ["com.acme:Sdk", "com.acme:sdk", "maven", false],
    ["com.acme*", "com.acme.tools:sdk", "maven", true],
    ["acme.*", "acme.Networking", "swift", true],
    ["acme.networking", "Acme.Networking", "swift", true],
    ["acme.networking", "acmexnetworking", "swift", false],
    ["Acme.*", "acme.sdk", "nuget", true],
    ["acme.sdk", "Acme.Sdk", "nuget", true],
    ["Acme.*", "other.sdk", "nuget", false],
    ["acme-tool", "Acme-tool", "generic", false],
    ["*", "acme/team/api", "oci", true],
    ["acme/*", "acme/api", "oci", true],
    ["acme/*", "acme/team/api", "oci", false],
    ["acme/api", "acme/api", "oci", true],
    ["acme/api", "acme/api/web", "oci", false],
    ["Acme/api", "acme/api", "oci", false],
    ["acme/**", "acme/api", "oci", true],
    ["acme/**", "acme/team/api", "oci", true],
    ["acme/**", "acme/a/b/c/d", "oci", true],
    ["acme/**", "acme", "oci", false],
    ["acme/**", "acmex/api", "oci", false],
    ["acme/**", "other/acme/api", "oci", false],
    ["acme/team/**", "acme/team/api", "oci", true],
    ["acme/team/**", "acme/team", "oci", false],
    ["acme/team/**", "acme/api", "oci", false],
    ["acme/**", "acme/api", "generic", false],
  ] as [string, string, Eco | undefined, boolean][])(
    "%j matches %j (%s) → %s",
    (pattern, name, eco, expected) => {
      expect(matchesPackage(pattern, name, eco)).toBe(expected);
    },
  );
});

describe("isAllowed", () => {
  const grants: Grant[] = [
    { eco: "composer", package: "acme/*", versions: "*" },
    { eco: "npm", package: "@acme/sdk", versions: "2.* || =3.0.0-beta.2 || 4.0.0-rc.*" },
    { eco: "cargo", package: "acme-core", versions: ">=1.4.0 <2.0.0 @pre" },
    { eco: "nuget", package: "Acme.Core", versions: "=1.0.0" },
  ];

  it.each([
    ["composer", "acme/sdk", "1.0.0", true],
    ["composer", "acme/sdk", "3.0.0-beta.1", true],
    ["composer", "ACME/sdk", "1.0.0", true],
    ["composer", "other/sdk", "1.0.0", false],
    ["npm", "@acme/sdk", "2.3.1", true],
    ["npm", "@acme/sdk", "3.0.0", false],
    ["npm", "@acme/sdk", "2.4.0-rc.1", false],
    ["npm", "@acme/sdk", "3.0.0-beta.2", true],
    ["npm", "@acme/sdk", "3.0.0-beta.3", false],
    ["npm", "@acme/sdk", "4.0.0-rc.1", true],
    ["npm", "@acme/sdk", "4.0.0-beta.1", false],
    ["npm", "@acme/sdk", "4.0.0", false],
    ["npm", "@acme/other", "2.3.1", false],
    ["npm", "acme/sdk", "1.0.0", false],
    ["cargo", "acme-core", "1.4.2", true],
    ["cargo", "acme-core", "1.9.0-beta.1", true],
    ["cargo", "acme-core", "2.0.0-rc.1", false],
    ["cargo", "acme-core", "2.0.0", false],
    ["cargo", "acme-core", "1.3.0", false],
    ["cargo", "acme/sdk", "1.0.0", false],
    // An exact grant compares stored identities: a raw `1.0` is NuGet's stored `1.0.0`.
    ["nuget", "acme.core", "1.0", true],
    ["nuget", "acme.core", "1.0.0.0", true],
    ["nuget", "acme.core", "1.0.1", false],
  ] as [Eco, string, string, boolean][])("%s %s@%s → %s", (eco, name, version, expected) => {
    expect(isAllowed(grants, eco, name, version, ADAPTERS[eco])).toBe(expected);
  });

  it("grants nothing without grants, for an invalid version or a grant that does not parse", () => {
    expect(isAllowed([], "npm", "@acme/sdk", "1.0.0", ADAPTERS.npm)).toBe(false);
    expect(
      isAllowed(
        [{ eco: "npm", package: "*", versions: ">=0.0.0" }],
        "npm",
        "x",
        "not a version",
        ADAPTERS.npm,
      ),
    ).toBe(false);
    // `*` covers every version text, as in 0.5.0, even one the validator refuses today
    // (Composer accepts lower-case labels only).
    expect(
      isAllowed(
        [{ eco: "composer", package: "*", versions: "*" }],
        "composer",
        "acme/x",
        "1.2.0-RC3",
        ADAPTERS.composer,
      ),
    ).toBe(true);
    expect(
      isAllowed(
        [{ eco: "composer", package: "*", versions: ">=1.0.0 @pre" }],
        "composer",
        "acme/x",
        "1.2.0-RC3",
        ADAPTERS.composer,
      ),
    ).toBe(false);
    // A stored value that does not parse (damaged data) opens nothing.
    const damaged: Grant[] = [{ eco: "npm", package: "*", versions: "^1.2" }];
    expect(isAllowed(damaged, "npm", "x", "1.2.3", ADAPTERS.npm)).toBe(false);
    expect(isPackageAllowed(damaged, "npm", "x")).toBe(true);
    expect(compileGrants(damaged, ADAPTERS.npm).packageGranted("x")).toBe(false);
  });

  it("treats `*` as every version, prereleases included, and `>=0.0.0` as the stable ones", () => {
    const all: Grant[] = [{ eco: "npm", package: "*", versions: " * " }];
    const stable: Grant[] = [{ eco: "npm", package: "*", versions: ">=0.0.0" }];
    expect(isAllowed(all, "npm", "x", "1.0.0-beta.1", ADAPTERS.npm)).toBe(true);
    expect(isAllowed(stable, "npm", "x", "1.0.0-beta.1", ADAPTERS.npm)).toBe(false);
    expect(isAllowed(stable, "npm", "x", "1.0.0", ADAPTERS.npm)).toBe(true);
  });

  it("succeeds when any one grant matches and ignores other ecosystems", () => {
    const two: Grant[] = [
      { eco: "npm", package: "@acme/*", versions: "1.*" },
      { eco: "npm", package: "@acme/sdk", versions: "2.*" },
    ];
    expect(isAllowed(two, "npm", "@acme/sdk", "2.0.0", ADAPTERS.npm)).toBe(true);
    expect(isAllowed(two, "npm", "@acme/web", "2.0.0", ADAPTERS.npm)).toBe(false);
    expect(isAllowed(two, "cargo", "@acme/sdk", "2.0.0", ADAPTERS.cargo)).toBe(false);
    // The scheme must be the ecosystem's own.
    expect(isAllowed(two, "npm", "@acme/sdk", "2.0.0", ADAPTERS.cargo)).toBe(false);
  });
});

describe("compileGrants", () => {
  const grants: Grant[] = [
    { eco: "npm", package: "@acme/*", versions: "1.*", dependency: true },
    { eco: "npm", package: "@acme/sdk", versions: "=2.0.0" },
    { eco: "cargo", package: "acme-core", versions: "*" },
  ];

  it("answers allows, packageGranted and coversAll for the grants of its ecosystem", () => {
    const npm = compileGrants(grants, ADAPTERS.npm);
    expect(npm.allows("@acme/sdk", "1.5.0")).toBe(true);
    expect(npm.allows("@acme/sdk", "2.0.0")).toBe(true);
    expect(npm.allows("@acme/sdk", "2.0.1")).toBe(false);
    expect(npm.packageGranted("@acme/web")).toBe(true);
    expect(npm.packageGranted("acme-core")).toBe(false);
    expect(npm.coversAll("@acme/sdk")).toBe(false);
    expect(compileGrants(grants, ADAPTERS.cargo).coversAll("acme-core")).toBe(true);
  });

  it("applies version limits separately to a Maven group and its subgroups", () => {
    const maven = compileGrants(
      [
        validateGrant({ eco: "maven", package: "com.acme:*" }),
        validateGrant({ eco: "maven", package: "com.acme.*:*", versions: "1.*" }),
      ],
      ADAPTERS.maven,
    );
    expect(maven.coversAll("com.acme:sdk")).toBe(true);
    expect(maven.coversAll("com.acme.mobile:sdk")).toBe(false);
    expect(maven.allows("com.acme.mobile:sdk", "1.2.3")).toBe(true);
    expect(maven.allows("com.acme.mobile:sdk", "2.0.0")).toBe(false);
    expect(maven.packageGranted("com.acmex.mobile:sdk")).toBe(false);
  });
});

describe("coversAllVersions", () => {
  it("needs a grant that is exactly `*` (blank counts as `*`); no union covers every version", () => {
    const cargo = ADAPTERS.cargo;
    const covers = (versions: string) =>
      coversAllVersions(
        [{ eco: "cargo", package: "acme-*", versions }],
        "cargo",
        "acme-core",
        cargo,
      );
    expect(covers("*")).toBe(true);
    expect(covers(" ")).toBe(true);
    expect(covers("")).toBe(true);
    expect(covers(">=0.0.0")).toBe(false);
    expect(covers(">=0.0.0 @pre")).toBe(false);
    expect(covers("0.* || 1.* || >=2.0.0")).toBe(false);
    expect(
      coversAllVersions([{ eco: "npm", package: "*", versions: "*" }], "cargo", "acme-core", cargo),
    ).toBe(false);
    expect(
      coversAllVersions(
        [{ eco: "cargo", package: "other", versions: "*" }],
        "cargo",
        "acme-core",
        cargo,
      ),
    ).toBe(false);
  });
});

describe("isPackageAllowed / allowedPackages", () => {
  const grants: Grant[] = [
    { eco: "npm", package: "@acme/*", versions: "1.*" },
    { eco: "npm", package: "@acme/sdk", versions: "2.*" },
    { eco: "npm", package: "@acme/*", versions: "3.*" },
    { eco: "cargo", package: "acme-core", versions: "*" },
  ];

  it("checks the package regardless of version", () => {
    expect(isPackageAllowed(grants, "npm", "@acme/web")).toBe(true);
    expect(isPackageAllowed(grants, "npm", "@other/web")).toBe(false);
    expect(isPackageAllowed(grants, "composer", "acme/web")).toBe(false);
  });

  it("lists distinct patterns per ecosystem", () => {
    expect(allowedPackages(grants, "npm")).toEqual(["@acme/*", "@acme/sdk"]);
    expect(allowedPackages(grants, "cargo")).toEqual(["acme-core"]);
    expect(allowedPackages(grants, "composer")).toEqual([]);
  });
});

describe("isValidPackagePattern", () => {
  it("allows `<prefix>/**` for oci only, within the shared length limit", () => {
    for (const eco of Object.keys(ADAPTERS) as Eco[]) {
      expect(isValidPackagePattern("acme/**", eco), eco).toBe(eco === "oci");
    }
    expect(isValidPackagePattern("acme/**")).toBe(false);
    expect(isValidPackagePattern("a".repeat(211) + "/**", "oci")).toBe(true);
    expect(isValidPackagePattern("a".repeat(212) + "/**", "oci")).toBe(false);
  });

  it.each(["**", "/**", "acme**", "acme/**/api", "acme/*/**", "ac*/**", "acme/***", "Acme/**"])(
    "rejects %j for oci",
    (pattern) => {
      expect(isValidPackagePattern(pattern, "oci")).toBe(false);
    },
  );

  it("only allows a subgroup wildcard in Maven grants, within the shared length limit", () => {
    const pattern = "com.acme.*:*";
    expect(isValidPackagePattern(pattern)).toBe(false);
    for (const eco of Object.keys(ADAPTERS) as Eco[]) {
      expect(isValidPackagePattern(pattern, eco), eco).toBe(eco === "maven");
    }
    expect(isValidPackagePattern("a".repeat(210) + ".*:*", "maven")).toBe(true);
    expect(isValidPackagePattern("a".repeat(211) + ".*:*", "maven")).toBe(false);
  });

  it.each(["*", "acme/*", "@acme/*", "acme-*", "acme/sdk", "acme-core"])("accepts %j", (p) => {
    expect(isValidPackagePattern(p)).toBe(true);
  });

  it.each(["", "*/sdk", "acme/*/x", "a*b", "**", "acme sdk", "x".repeat(215)])(
    "rejects %j",
    (p) => {
      expect(isValidPackagePattern(p)).toBe(false);
    },
  );
});

describe("parseGrantShorthand", () => {
  it.each([
    ["*", "*", "*", true, false],
    ["*:*", "*", "*", true, false],
    ["*:1.*", "*", "1.*", true, false],
    ["com.acme*:1.*:false", "com.acme*", "1.*", false, false],
    ["com.acme:*", "com.acme:*", "*", true, false],
    ["com.acme:sdk*:1.*", "com.acme:sdk*", "1.*", true, false],
    ["com.acme.*:*", "com.acme.*", "*", true, false],
    ["com.acme.*:*:false", "com.acme.*", "*", false, false],
    ["com.acme.*:*:dependency", "com.acme.*", "*", true, true],
    ["com.acme.*:*:false:dependency", "com.acme.*", "*", false, true],
    ["com.acme.*:*:*", "com.acme.*:*", "*", true, false],
    ["com.acme.*:*:1.*:false:dependency", "com.acme.*:*", "1.*", false, true],
  ])("keeps the Maven package and flags in %s", (text, pkg, versions, transitive, dependency) => {
    expect(parseGrantShorthand("maven:" + text)).toEqual({
      eco: "maven",
      package: pkg,
      versions,
      transitive,
      ...(dependency ? { dependency: true } : {}),
    });
  });

  it.each([
    ["composer:acme/*:*", { eco: "composer", package: "acme/*", versions: "*", transitive: true }],
    ["composer:acme/*", { eco: "composer", package: "acme/*", versions: "*", transitive: true }],
    ["npm:@acme/sdk:1.*", { eco: "npm", package: "@acme/sdk", versions: "1.*", transitive: true }],
    [
      "cargo:acme-core:>=1.4.0 <2.0.0",
      { eco: "cargo", package: "acme-core", versions: ">=1.4.0 <2.0.0", transitive: true },
    ],
    ["npm:@acme/sdk:", { eco: "npm", package: "@acme/sdk", versions: "*", transitive: true }],
    [
      "composer:acme/sdk:1.2.* || 1.5.* @pre",
      { eco: "composer", package: "acme/sdk", versions: "1.2.* || 1.5.* @pre", transitive: true },
    ],
    [
      "npm:@acme/sdk:1.* || 2.0.0-beta.*:false",
      { eco: "npm", package: "@acme/sdk", versions: "1.* || 2.0.0-beta.*", transitive: false },
    ],
    [
      "npm:@acme/sdk:=2.0.0:true",
      { eco: "npm", package: "@acme/sdk", versions: "=2.0.0", transitive: true },
    ],
    [
      "composer:acme/*::false",
      { eco: "composer", package: "acme/*", versions: "*", transitive: false },
    ],
    [
      "cargo:acme-core:1.*:false:dependency",
      { eco: "cargo", package: "acme-core", versions: "1.*", transitive: false, dependency: true },
    ],
    [
      "maven:com.acme:sdk",
      { eco: "maven", package: "com.acme:sdk", versions: "*", transitive: true },
    ],
    [
      "oci:acme/**:1.* || =main",
      { eco: "oci", package: "acme/**", versions: "1.* || =main", transitive: true },
    ],
    [
      "maven:com.acme:*:*:false",
      { eco: "maven", package: "com.acme:*", versions: "*", transitive: false },
    ],
    [
      "maven:com.acme:sdk:>=2.0.0-rc.2 <3.0.0",
      {
        eco: "maven",
        package: "com.acme:sdk",
        versions: ">=2.0.0-rc.2 <3.0.0",
        transitive: true,
      },
    ],
    [
      "nuget:Acme.SDK:1.2.0-* || =1.2.0",
      { eco: "nuget", package: "Acme.SDK", versions: "1.2.0-* || =1.2.0", transitive: true },
    ],
    [
      "swift:acme.Networking:>=1.2.0",
      { eco: "swift", package: "acme.Networking", versions: ">=1.2.0", transitive: true },
    ],
  ])("parses %j", (input, expected) => {
    expect(parseGrantShorthand(input)).toEqual(expected);
  });

  it.each([
    "composer",
    "pypi:acme:*",
    ":acme:*",
    "npm::*",
    "npm:@acme/*/x:*",
    "npm:@acme/sdk:latest",
    "npm:@acme/sdk:^2.0",
    "cargo:acme-core:>=1.4, <2",
    "composer:acme/sdk:dev-main",
    "composer:acme/sdk:false",
    "composer:acme/sdk:1.*:maybe",
    "maven:com.acme.*:sdk",
    "maven:com.acme.*:*::false",
    "maven:com.acme.*:*:1.*:extra",
    "maven:com.acme.*:*:false:true",
    "maven:com.acme.*:*:*:*",
  ])("rejects %j", (input) => {
    expect(failure(() => parseGrantShorthand(input)).code).toBe("invalid_request");
  });
});

describe("validateGrant / validateGrants", () => {
  it("defaults versions to `*` and transitive to true", () => {
    expect(validateGrant({ eco: "npm", package: "@acme/*" })).toEqual({
      eco: "npm",
      package: "@acme/*",
      versions: "*",
      transitive: true,
    });
  });

  it("keeps an explicit transitive flag for every ecosystem", () => {
    expect(
      validateGrant({ eco: "cargo", package: "x", versions: "1.*", transitive: false }),
    ).toMatchObject({ transitive: false });
    expect(validateGrant({ eco: "generic", package: "x", transitive: true })).toMatchObject({
      transitive: true,
    });
  });

  it("drops unknown fields", () => {
    expect(validateGrant({ eco: "cargo", package: "x", versions: "1.*", extra: true })).toEqual({
      eco: "cargo",
      package: "x",
      versions: "1.*",
      transitive: true,
    });
  });

  it.each([
    null,
    [],
    "npm:x",
    { eco: "npm" },
    { eco: "npm", package: "x", versions: 1 },
    { eco: "npm", package: "x", transitive: "false" },
    { eco: "npm", package: "x", transitive: null },
  ])("rejects %j", (value) => {
    expect(() => validateGrant(value)).toThrow(ValidationError);
  });

  it("validates arrays", () => {
    expect(validateGrants([{ eco: "npm", package: "@a/b", versions: "1.*" }])).toHaveLength(1);
    expect(() => validateGrants({})).toThrow(ValidationError);
    expect(() => validateGrants([{ eco: "npm", package: "" }])).toThrow(ValidationError);
  });

  it("names the grant, its role and the clause when a list holds an invalid one", () => {
    const error = failure(() =>
      validateGrants(
        [
          { eco: "npm", package: "@a/b", versions: "1.*" },
          { eco: "npm", package: "@acme/sdk", versions: "1.* || ^2.0" },
        ],
        "publish",
      ),
    );
    expect(error.code).toBe("invalid_request");
    expect(error.message).toBe(
      "`publish` grant 2 (`npm:@acme/sdk`): Grant `versions` is invalid: clause 2 `^2.0`: " +
        "native `^`/`~` ranges are not supported. Example: `>=1.2.0 <2.0.0`.",
    );
    expect(error.details).toEqual({
      role: "publish",
      grant: 2,
      clause: 2,
      reason: "native `^`/`~` ranges are not supported",
      example: ">=1.2.0 <2.0.0",
    });
  });

  it("omits the role when none is given and leaves other errors as they are", () => {
    const named = failure(() => validateGrants([{ eco: "cargo", package: "x", versions: "1" }]));
    expect(named.message).toMatch(/^Grant 1 \(`cargo:x`\): Grant `versions` is invalid: /);
    expect(named.details).not.toHaveProperty("role");
    expect(named.details).toMatchObject({ grant: 1, clause: 1 });
    const other = failure(() => validateGrants([{ eco: "npm", package: "" }], "read"));
    expect(other.message).toMatch(/^Grant `package` must be/);
    expect(other.details).toBeUndefined();
  });
});

describe("dependency grants", () => {
  it("store dependency only when true and refuse anything but a boolean", () => {
    expect(validateGrant({ eco: "npm", package: "x", dependency: true })).toEqual({
      eco: "npm",
      package: "x",
      versions: "*",
      transitive: true,
      dependency: true,
    });
    expect(validateGrant({ eco: "npm", package: "x", dependency: false })).not.toHaveProperty(
      "dependency",
    );
    expect(() => validateGrant({ eco: "npm", package: "x", dependency: "yes" })).toThrow(
      ValidationError,
    );
  });

  it("read the :dependency suffix of the shorthand, after transitive", () => {
    expect(parseGrantShorthand("npm:@a/b:1.*:false:dependency")).toEqual({
      eco: "npm",
      package: "@a/b",
      versions: "1.*",
      transitive: false,
      dependency: true,
    });
    expect(parseGrantShorthand("npm:@a/b:*:dependency").dependency).toBe(true);
    expect(parseGrantShorthand("npm:@a/b")).not.toHaveProperty("dependency");
    expect(parseGrantShorthand("npm:@a/b:dependency")).toMatchObject({
      versions: "*",
      dependency: true,
    });
    expect(parseGrantShorthand("maven:com.acme:sdk:dependency")).toMatchObject({
      package: "com.acme:sdk",
      versions: "*",
      dependency: true,
    });
  });

  it("call a package dependency-only when every grant covering it says so", () => {
    const npm = ADAPTERS.npm;
    const dep = { eco: "npm" as const, package: "@a/*", versions: "*", dependency: true };
    const own = { eco: "npm" as const, package: "@a/b", versions: "*" };
    expect(isDependencyOnly([dep], "npm", "@a/b", ["1.0.0"], npm)).toBe(true);
    expect(isDependencyOnly([dep, own], "npm", "@a/b", ["1.0.0"], npm)).toBe(false);
    expect(isDependencyOnly([own], "npm", "@a/c", ["1.0.0"], npm)).toBe(false);
    // A normal grant for other versions does not make the listed ones normal.
    const old = { eco: "npm" as const, package: "@a/b", versions: "1.*" };
    expect(isDependencyOnly([dep, old], "npm", "@a/b", ["2.0.0"], npm)).toBe(true);
    expect(isDependencyOnly([dep, old], "npm", "@a/b", ["1.0.0", "2.0.0"], npm)).toBe(false);
    // A prerelease is only covered by what names it.
    const stable = { eco: "npm" as const, package: "@a/b", versions: "1.*" };
    const pre = { eco: "npm" as const, package: "@a/b", versions: "1.*  @pre", dependency: true };
    expect(isDependencyOnly([stable, pre], "npm", "@a/b", ["1.1.0-beta.1"], npm)).toBe(true);
  });
});
