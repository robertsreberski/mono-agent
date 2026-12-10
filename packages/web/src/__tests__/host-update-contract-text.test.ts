import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

const schema = JSON.parse(readFileSync(new URL("../../schema/console-api.v1.schema.json", import.meta.url), "utf8")) as {
  readonly definitions: Record<string, { readonly properties?: Record<string, { readonly description?: string }> }>;
};

describe("host update contract wording", () => {
  it("describes the effective opt-out separately from Apply eligibility", () => {
    const description = schema.definitions.WebHostUpdateStatus?.properties?.allowConsoleApply?.description ?? "";
    expect(description).toContain("Settings → Console → Updates");
    expect(description).toContain("apply.available");
    expect(description).toContain('"allowConsoleApply": false');
    expect(description).not.toMatch(/console-apply|cannot start an update/u);
    // The effective value, including the fail-closed and legacy cases.
    expect(description).toMatch(/invalid policy/u);
    expect(description).toMatch(/legacy v1/u);
  });
});
