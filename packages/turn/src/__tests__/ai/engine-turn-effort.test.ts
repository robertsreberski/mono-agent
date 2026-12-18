import type { RuntimeSubagentRunRequest } from "../../contracts/runtime.js";
import { describe, expect, it, vi } from "vitest";

import { createToolContext } from "../../tools/shared/tool-context.js";
import { buildTurnTools, observedToolNames, thinkingLevelForEffort } from "../../execution/pi/turn-runner.js";

describe("thinkingLevelForEffort", () => {
  it("keeps the documented ultra mapping specific to reasoning-capable Pi models", () => {
    expect(thinkingLevelForEffort("ultra", { reasoning: true })).toBe("low");
    expect(thinkingLevelForEffort("ultra", { reasoning: false })).toBe("off");
    expect(thinkingLevelForEffort("ultra", { reasoning: true, reasoning_mode: "none" })).toBe("off");
  });
});


it("forwards the effective turn model and effort through the real Agent tool builder", async () => {
  const requests: RuntimeSubagentRunRequest[] = [];
  const model = { provider: "anthropic", model: "parent", reference: "anthropic:parent" };
  const observeToolRoster = vi.fn();
  const built = await buildTurnTools({}, {
    // The Pi provider always hands buildTurnTools an explicit per-run context.
    options: { model, effort: "xhigh", allowedTools: ["Agent"], observeToolRoster, toolContext: createToolContext(),
      subagents: { run: async (request: RuntimeSubagentRunRequest) => { requests.push(request); return { text: "ok", delivery: "delivered" as const }; } },
    },
    capabilities: {}, toolLimits: {}, runtime: {}, resolved: model,
    onEvent: () => {}, runtimeWarnings: [],
  });
  try {
    await built.tools.find((tool) => tool.name === "Agent").execute("inherit", { prompt: "x" });
    expect(requests[0]).toMatchObject({ route: { model, effort: "xhigh", harness: "native", origin: "parent" } });
    expect(observeToolRoster).toHaveBeenCalledExactlyOnceWith(["Agent"]);
  } finally {
    await built.closeRunTools();
  }
});


it("validates and deduplicates before capping the observed roster", () => {
  const invalid = Array.from({ length: 129 }, (_, n) => ({ name: `invalid tool ${n}` }));
  const good = Array.from({ length: 130 }, (_, n) => ({ name: `mcp_grove.tool_${n}` }));
  expect(observedToolNames([...invalid, { name: "x".repeat(129) }, { name: "Read" }, { name: "Read" }, ...good]))
    .toEqual(["Read", ...good.slice(0, 127).map(({ name }) => name)]);
});
