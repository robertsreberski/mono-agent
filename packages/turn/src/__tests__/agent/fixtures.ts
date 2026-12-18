import { SUBAGENT_HARD_DENY, type SubagentGrant } from "@mono-agent/contracts";
import { nativeSubagentResult } from "../../runtime/subagent-result.js";
import type { RuntimeSubagentRunRequest } from "../../contracts/runtime.js";

export const parent = { provider: "anthropic", model: "parent", reference: "anthropic:parent" };
export const pin = { folder: "/fiction/work", device: "1", inode: "2", grant: "a".repeat(64) };
export const grant: SubagentGrant = {
  access: "read-only", models: [], default: { origin: "parent" },
  native: { allowedTools: ["Read", "Grep"], disallowedTools: SUBAGENT_HARD_DENY, mcpServers: [] },
};

// Model an engine response at the host boundary, including the native delivery fence.
export function nativeHost(run: (request: RuntimeSubagentRunRequest) => Promise<unknown>) {
  return async (request: RuntimeSubagentRunRequest) => {
    await request.armChoice?.();
    const result = await run(request);
    const projected = nativeSubagentResult(result);
    if (!result || typeof result !== "object") return projected;
    return { ...projected,
      ...("subagentQuestion" in result ? { question: result.subagentQuestion } : {}),
      ...("subagentContinuity" in result ? { continuity: result.subagentContinuity } : {}),
    };
  };
}
