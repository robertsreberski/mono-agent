import { describe, expect, it } from "vitest";

import { antigravityModelVariant, antigravityVariantId } from "../antigravity.js";

describe("Antigravity CLI model variants", () => {
  it("knows only the exact verified effort IDs", () => {
    expect(antigravityModelVariant("gemini-4-hydrogen-medium")).toEqual({ family: "gemini-4-hydrogen", effort: "medium" });
    for (const id of ["gemini-4-hydrogen", "gemini-4-hydrogen-max", "gemini-4-hydrogen-low-preview", "example-model-low"]) expect(antigravityModelVariant(id)).toBeUndefined();
    expect(antigravityVariantId("gemini-4-hydrogen", "xhigh")).toBe("gemini-4-hydrogen-xhigh");
    expect(antigravityVariantId("gemini-4-hydrogen", "max")).toBeUndefined();
    expect(antigravityVariantId("example", "low")).toBeUndefined();
  });
});
