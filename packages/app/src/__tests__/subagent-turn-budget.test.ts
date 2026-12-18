import { accessFor, primaryFixture } from "./fixtures/native-child.js";
import { modelReferenceKey } from "@mono-agent/turn/host/config";
// What a delegated child is told about its own limits, end to end through the
// app's subagent runner: the host turn envelope carries the effective clock,
// turn and command limits as of the moment the child starts, and nothing of
// the parent's or an earlier child turn's budget.

import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { mkdtemp, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveJsonMonoAgentConfig } from "@mono-agent/config";
import { formatHostCapabilities } from "@mono-agent/conversation";
import { createSandboxPolicy } from "@mono-agent/turn/host/sandbox";
import { buildSubagentsOptions } from "../composition/configured-subagents.js";
import { createSubagentRecoveryAccess } from "../subagents/subagent-recovery-access.js";
import { createSubagentInstanceRegistry } from "../subagents/subagent-instances.js";
const toolsEntry = pathToFileURL(createRequire(import.meta.url).resolve("@mono-agent/turn/tools"));
const { createAgentTool } = await import(new URL("./delegation/agent-tool.js", toolsEntry).href) as typeof import("../../../turn/dist/tools/delegation/agent-tool.js");
const { createAgentManageTool } = await import(new URL("./delegation/agent-manage-tool.js", toolsEntry).href) as typeof import("../../../turn/dist/tools/delegation/agent-manage-tool.js");

const T = Date.UTC(2030, 4, 17, 9, 0, 0);
const iso = (at: number) => new Date(at).toISOString();
const roots: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

/** Real timers, deterministic wall clock: registry I/O still runs normally. */
function freezeClock(at: number) { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(at); }

async function setup() {
  const root = await mkdtemp(resolve(process.cwd(), "node_modules/.subagent-turn-budget-")); roots.push(root);
  const config = resolveJsonMonoAgentConfig({ cwd: root, json: {
    runtime: { model: "openai-codex:gpt-5.5" },
    context: { identityPath: resolve(root, "IDENTITY.md") },
    tools: { allowedTools: ["Agent", "AgentManage"] },
    subagents: { enabled: true, definitions: { version: 2, profiles: [] }, timeoutMs: 300_000, maxTurns: 40, inline: { enabled: false },
      instances: { root: resolve(root, "children"), maxTurns: 12 } },
  } });
  const calls: Record<string, any>[] = [];
  const respond: Array<(options: Record<string, any>) => Record<string, unknown>> = [];
  const runtime = { run: vi.fn(async (_prompt: string, options: Record<string, any>) => {
    calls.push(options);
    return { text: "done", ...(options.sessionId ? { providerSessionId: options.sessionId, providerSessionRecovery: { ...options.sessionRecovery, providerSessionId: options.sessionId,
      modelKey: modelReferenceKey(config.runtime.model), tipId: "synthetic-tip" } } : {}), ...respond.shift()?.(options) };
  }) };
  const access = { ...accessFor(root), sandboxPolicy: createSandboxPolicy({ root }) };
  const registry = createSubagentInstanceRegistry({ root: resolve(root, "children"), maxTurns: 12,
    ...createSubagentRecoveryAccess({ privateRoots: async () => [resolve(root, "children")], hostAccess: () => access }),
    retireSession: async () => undefined });
  const handle = await registry.open("budget-conversation");
  const built = buildSubagentsOptions(config, { runtime: runtime as never, baseModel: config.runtime.model,
    runtimeForModel: primaryFixture(runtime, async () => true) },
    { conversationId: "budget-conversation", runId: "parent", instances: handle })!;
  const options = built.subagents as Parameters<typeof createAgentTool>[0];
  const context = { model: config.runtime.model, recoveryAccess: access };
  return { built, options, calls, respond, context, agent: createAgentTool(options, context)!, send: createAgentManageTool(options as never, context)! };
}

function envelope(options: Record<string, any>) {
  const content = options.messages[0].content as string;
  const json = /Current tool admission \(observations, not authorization\):\n(\{.*\})\n/u.exec(content)![1]!;
  return { content, facts: JSON.parse(json) as Record<string, any> };
}

describe("delegated turn budget envelope", () => {
  it("shows a foreground child its own deadline, turns and command ceiling as of its start", async () => {
    freezeClock(T);
    const { agent, calls } = await setup();
    await agent.execute("call", { prompt: "Review the fictional draft" });
    const { content, facts } = envelope(calls[0]!);
    expect(facts.budget).toEqual({ asOf: iso(T), turnDeadline: iso(T + 300_000), turnRemainingMs: 300_000,
      turnLimitedBy: "turn_timeout", maxTurns: 40 });
    // The command ceiling is unchanged: the timer less its settlement reserve.
    expect(facts.command.foregroundTimeoutMs).toBe(285_000);
    expect(calls[0]!.toolLimits).toEqual({ bashTimeoutMs: 285_000 });
    expect(calls[0]!.turnBudget).toEqual({ deadlineAt: T + 300_000, limitedBy: "turn_timeout", phase: "main" });
    expect(content).toContain("Budget: this turn stops at budget.turnDeadline or after budget.maxTurns model responses");
  });

  it("keeps the original clock and only three turns in the wrap-up envelope", async () => {
    freezeClock(T);
    const { agent, calls, respond } = await setup();
    respond.push(() => {
      vi.setSystemTime(T + 120_000);
      return { text: null, error: "Pi agent stopped before final output: max turns reached", failureKind: "usage_limit",
        numTurns: 40, diagnostics: { max_turns_hit: true, max_turns: 40, turn_count: 40 } };
    });
    respond.push(() => ({ text: "checkpoint", numTurns: 1 }));
    await agent.execute("call", { prompt: "Review the fictional draft" });
    expect(calls).toHaveLength(2);
    expect(envelope(calls[0]!).facts.budget).toMatchObject({ maxTurns: 40, turnRemainingMs: 300_000 });
    expect(envelope(calls[0]!).facts.budget).not.toHaveProperty("phase");
    expect(calls[1]!.maxTurns).toBe(3);
    expect(envelope(calls[1]!).facts.budget).toEqual({ asOf: iso(T + 120_000), turnDeadline: iso(T + 300_000),
      turnRemainingMs: 180_000, turnLimitedBy: "turn_timeout", maxTurns: 3, phase: "wrap_up" });
  });

  it("gives a continuation a fresh budget with no stale parent or earlier-turn deadline", async () => {
    freezeClock(T);
    const { built, agent, send, calls } = await setup();
    await agent.execute("create", { id: "critic", persist: true, prompt: "Review the fictional draft" });
    vi.setSystemTime(T + 600_000);
    await send.execute("resume", { id: "critic", message: "Review the second fictional draft" });
    expect(calls).toHaveLength(2);
    expect(envelope(calls[0]!).facts.budget).toMatchObject({ asOf: iso(T), instanceTurn: 1, instanceMaxTurns: 12 });
    const second = envelope(calls[1]!);
    expect(second.facts.budget).toEqual({ asOf: iso(T + 600_000), turnDeadline: iso(T + 900_000), turnRemainingMs: 300_000,
      turnLimitedBy: "turn_timeout", maxTurns: 40, instanceTurn: 2, instanceMaxTurns: 12 });
    expect(second.content).not.toContain(iso(T + 300_000));
    expect(calls[1]!.turnBudget).toMatchObject({ deadlineAt: T + 900_000, instanceTurn: { number: 2, max: 12 } });
    // The parent's own options and envelope carry no child budget.
    expect(built).not.toHaveProperty("turnBudget");
    expect(formatHostCapabilities({})).not.toMatch(/budget/iu);
  });

  it("omits unrepresentable budget times instead of throwing", () => {
    for (const bad of [8.64e15 + 1, Number.MAX_VALUE, Infinity, NaN]) {
      expect(formatHostCapabilities({ turnBudget: { deadlineAt: bad, limitedBy: "turn_timeout" }, maxTurns: 4 }, T)).not.toMatch(/budget/iu);
      const text = formatHostCapabilities({ turnBudget: { deadlineAt: T + 60_000, limitedBy: "job_runtime", jobDeadlineAt: bad }, maxTurns: 4 }, T);
      expect(text).toContain(`"turnDeadline":"${iso(T + 60_000)}"`);
      expect(text).not.toContain("jobDeadline");
      expect(formatHostCapabilities({ turnBudget: { deadlineAt: T + 60_000, limitedBy: "turn_timeout" } }, bad)).not.toMatch(/budget/iu);
    }
  });

  it("separates a job-clamped clock, the job deadline and the job-based command ceiling after setup delay", async () => {
    freezeClock(T);
    const { options, calls, agent } = await setup();
    // Capture a real admission. Setup delay advances the clock before the child starts.
    const run = options!.run!;
    options!.run = (request) => {
      vi.setSystemTime(T + 5_000);
      return run({ ...request, detached: true, deadlineAt: T + 66_000,
        turnBudget: { deadlineAt: T + 60_000, limitedBy: "job_runtime", jobDeadlineAt: T + 66_000, instanceTurn: { number: 2 }, phase: "main" } });
    };
    await agent.execute("call", { prompt: "Review the fictional draft" });
    const { facts } = envelope(calls[0]!);
    expect(facts.budget).toEqual({ asOf: iso(T + 5_000), turnDeadline: iso(T + 60_000), turnRemainingMs: 55_000,
      turnLimitedBy: "job_runtime", jobDeadline: iso(T + 66_000), jobRemainingMs: 61_000, maxTurns: 40, instanceTurn: 2, instanceMaxTurns: 12 });
    // Detached commands still read the job deadline, exactly as before.
    expect(facts.command.foregroundTimeoutMs).toBe(61_000);
  });
});
