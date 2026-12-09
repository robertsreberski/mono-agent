import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

const schema = JSON.parse(readFileSync(new URL("../../schema/console-api.v1.schema.json", import.meta.url), "utf8")) as {
  readonly definitions: Record<string, { readonly properties?: Record<string, { readonly description?: string }> }>;
};

describe("host update contract wording (this release ships CLI-started updates only)", () => {
  it("describes allowConsoleApply as a stored preference, never a console action or the removed CLI verb", () => {
    const description = schema.definitions.WebHostUpdateStatus?.properties?.allowConsoleApply?.description ?? "";
    expect(description).toContain("cannot start an update");
    expect(description).toContain("mono-agent update");
    expect(description).not.toMatch(/console-apply|on by default|lets the console start/u);
    // The effective value, including the fail-closed and legacy cases.
    expect(description).toMatch(/invalid policy/u);
    expect(description).toMatch(/legacy v1/u);
  });
});
