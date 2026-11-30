import { describe, expect, it } from "vitest";
import { grantRow } from "../../src/pages/credentials";

describe("grantRow channels", () => {
  it("shows the channels of the grant, empty for the default", () => {
    const row = String(
      grantRow(["npm"], { eco: "npm", package: "a", versions: "*", channels: ["stable", "beta"] }),
    );
    expect(row).toContain('name="grant_channels"');
    expect(row).toContain('data-field="channels"');
    expect(row).toContain('value="stable, beta"');
    const empty = String(grantRow(["npm"], { eco: "npm", package: "a", versions: "*" }));
    expect(empty).toContain('placeholder="stable" spellcheck="false" value=""');
  });
});
