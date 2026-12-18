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

describe("Antigravity CLI model choices", () => {
  it("supports a listed model at its mapped efforts, and an exact ID only as itself", async () => {
    const { antigravityChoiceAllows, antigravityChoiceEfforts, antigravityChoiceModel, antigravityDisplayModel, antigravityEffortOf } = await import("../antigravity.js");
    const hydrogen = { model: "gemini-4-hydrogen", efforts: { medium: "gemini-4-hydrogen-medium", low: "gemini-4-hydrogen-low" } };
    expect(antigravityChoiceAllows(hydrogen, "gemini-4-hydrogen-low")).toBe(true);
    expect(antigravityChoiceAllows(hydrogen, "gemini-4-hydrogen-high")).toBe(false);
    expect(antigravityChoiceAllows(hydrogen, "gemini-4-hydrogen")).toBe(false);
    expect(antigravityChoiceEfforts(hydrogen)).toEqual(["low", "medium"]);
    expect(antigravityChoiceModel(hydrogen)).toBe("gemini-4-hydrogen-low");
    expect(antigravityChoiceModel(hydrogen, "medium")).toBe("gemini-4-hydrogen-medium");
    expect(antigravityChoiceModel(hydrogen, "xhigh")).toBeUndefined();
    expect(antigravityEffortOf([hydrogen], "gemini-4-hydrogen-medium")).toBe("medium");
    expect(antigravityDisplayModel("gemini-4-hydrogen-medium", [hydrogen])).toBe("gemini-4-hydrogen");
    // A family learned from the listing, not hardcoded.
    const nova = { model: "example-nova", efforts: { low: "example-nova-fast", high: "example-nova-deep" } };
    expect(antigravityEffortOf([nova], "example-nova-deep")).toBe("high");
    expect(antigravityDisplayModel("example-nova-deep", [nova])).toBe("example-nova");
    // An exact ID, even a family's base or variant, stays exactly itself.
    const exact = { model: "gemini-4-hydrogen-low" };
    expect(antigravityChoiceAllows(exact, "gemini-4-hydrogen-medium")).toBe(false);
    expect(antigravityChoiceEfforts(exact)).toEqual(["low"]);
    expect(antigravityChoiceEfforts({ model: "example-model-1" })).toBeUndefined();
    expect(antigravityChoiceModel({ model: "example-model-1" }, "high")).toBe("example-model-1");
    expect(antigravityDisplayModel("gemini-4-hydrogen-xhigh")).toBe("gemini-4-hydrogen");
    expect(antigravityDisplayModel("example-model-1")).toBe("example-model-1");
  });

  it("lists each model once, grouping efforts only on unambiguous evidence", async () => {
    const { groupAntigravityModels } = await import("../antigravity.js");
    const hydrogen = ["low", "medium", "high", "xhigh"].map((effort) => ({ id: `gemini-4-hydrogen-${effort}` }));
    expect(groupAntigravityModels([...hydrogen, { id: "example-model-1", label: "Example" }])).toEqual([
      { model: "gemini-4-hydrogen", efforts: { low: "gemini-4-hydrogen-low", medium: "gemini-4-hydrogen-medium", high: "gemini-4-hydrogen-high", xhigh: "gemini-4-hydrogen-xhigh" } },
      { model: "example-model-1", label: "Example" }]);
    // Another family, from its exact IDs and labels naming the same model at the same efforts.
    expect(groupAntigravityModels([{ id: "example-nova-low", label: "Example Nova (low)" }, { id: "example-nova-high", label: "Example Nova (High)" }]))
      .toEqual([{ model: "example-nova", label: "Example Nova", efforts: { low: "example-nova-low", high: "example-nova-high" } }]);
    // Ambiguous: no label evidence, a label for another effort or model, a lone row, a listed base or a repeated effort.
    const exact = (rows: { id: string; label?: string }[]) => expect(groupAntigravityModels(rows)).toEqual(rows.map(({ id, label }) => ({ model: id, ...(label === undefined ? {} : { label }) })));
    exact([{ id: "example-nova-low" }, { id: "example-nova-high" }]);
    exact([{ id: "example-nova-low", label: "Example Nova (high)" }, { id: "example-nova-high", label: "Example Nova (high)" }]);
    exact([{ id: "example-nova-low", label: "Example Nova (low)" }, { id: "example-nova-high", label: "Other Nova (high)" }]);
    exact([{ id: "example-nova-low", label: "Example Nova (low)" }]);
    exact([{ id: "example-nova", label: "Example Nova" }, { id: "example-nova-low", label: "Example Nova (low)" }, { id: "example-nova-high", label: "Example Nova (high)" }]);
    exact([{ id: "gemini-4-hydrogen" }, ...hydrogen]);
  });
});

import { resolveSubagentRoute, type SubagentGrant } from "../index.js";

describe("role selection is not a harness or permission override", () => {
  const local = { name: "local", context1M: false, harness: "native", model: { provider: "example", model: "main", reference: "example:main" } } as const;
  const remote = { name: "external", harness: "antigravity-cli", model: "example", efforts: { low: "sample-low", high: "sample-high" } } as const;
  const policy: SubagentGrant = { models: [local, remote], default: { origin: "alias", alias: "local" }, effort: "ultra",
    access: "read-only", native: { allowedTools: [], disallowedTools: [], mcpServers: [] } };
  it("selects defaults by name, resets effort on alias change and preserves effort on continuation", () => {
    const active = resolveSubagentRoute(policy);
    expect(active).toEqual({ alias: "local", harness: "native", origin: "alias", model: local.model, context1M: false, effort: "ultra" });
    const ext = resolveSubagentRoute(policy, { active, model: "external" });
    expect(ext).toEqual({ alias: "external", harness: "antigravity-cli", model: remote.model, exactId: "sample-low", effort: "low" });
    const high = resolveSubagentRoute(policy, { active: ext, effort: "high" });
    expect(high).toMatchObject({ exactId: "sample-high" });
    expect(resolveSubagentRoute(policy, { active: high, model: "external" })).toEqual(high);
    expect(resolveSubagentRoute(policy, { active: high, model: "local" })).toEqual(active);
    expect(() => resolveSubagentRoute(policy, { active: high, effort: "xhigh" })).toThrow();
    expect(() => resolveSubagentRoute(policy, { model: local.model.reference })).toThrow();
  });
  it("requires original and current mappings including effort pairs, context and consent", () => {
    for (const choices of [[local], [local, { ...remote, efforts: { low: "retargeted" } }], [local, { ...remote, name: "renamed" }]]) {
      expect(() => resolveSubagentRoute(policy, { current: { ...policy, models: choices }, model: "external" })).toThrow();
    }
    expect(() => resolveSubagentRoute(policy, { current: { ...policy, models: [{ ...local, context1M: true }] } })).toThrow();
    expect(() => resolveSubagentRoute(policy, { current: { ...policy, access: "auto" } })).toThrow();
    const active = resolveSubagentRoute(policy, { model: "external", effort: "high" });
    const narrowed = { ...policy, models: [local, { ...remote, efforts: { low: "sample-low" } }] };
    expect(() => resolveSubagentRoute(policy, { active, current: narrowed, model: "local" })).toThrow();
    expect(() => resolveSubagentRoute(policy, { active, current: { ...policy, models: [local] }, model: "local" })).toThrow();
    expect(() => resolveSubagentRoute(policy, { active, current: narrowed, effort: "low" })).toThrow();
    const siblings: SubagentGrant = { ...policy, default: { origin: "alias", alias: "quick" }, effort: "low", models: [
      { name: "quick", harness: "antigravity-cli", model: "gemini-4-hydrogen-low" }, { name: "deep", harness: "antigravity-cli", model: "gemini-4-hydrogen-high" }] };
    expect(resolveSubagentRoute(siblings, { effort: "high" }).alias).toBe("deep");
    expect(() => resolveSubagentRoute(siblings, { effort: "high", model: "quick" })).toThrow();
  });
});
