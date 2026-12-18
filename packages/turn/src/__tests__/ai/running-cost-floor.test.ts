import { grant, parent as childParent, pin } from "../agent/fixtures.js";
import { nativeSubagentResult } from "../../runtime/subagent-result.js";
import { describe, expect, it } from "vitest";
import { createMetricsObserver } from "../../telemetry/observer.js";
import { createCompactionUsage, provisionalCompactionRelay, withProvisionalCompaction } from "../../telemetry/compaction-usage.js";
import { withLogicalTotal } from "../../telemetry/attempt-usage.js";
import { createAgentTool, subagentUsageForRun } from "../../tools/delegation/agent-tool.js";

/**
 * A run that is still working shows its fully priced spend as a numeric "so
 * far" receipt marked `provisional: true`. Every reader that settles a run
 * without a later final receipt turns that number into an explicit unknown
 * with the amount kept as known.
 */
const tokens = { input: 10, output: 2, cacheReadTokens: 0, cacheCreationTokens: 0 };
const soFar = (cumulativeUsd: number | null, extra: Record<string, unknown> = {}) =>
  ({ type: "cost_accumulated", sdk: "pi", model: "faux:fictional", provisional: true, cumulativeUsd, tokens, ...extra });
const summary = (id: string, costUsd: number | null) => ({ type: "context_compaction", status: "completed",
  accounting: { requests: [{ requestId: id, status: "succeeded", input: 100, output: 20, cacheRead: 0, cacheWrite: 0, costUsd }] } });

describe("provisional so-far receipts", () => {
  it("folds a priced summary into a priced so-far receipt as a number", () => {
    const usage = createCompactionUsage();
    usage.observe(summary("fictional-summary:1", 1.25));
    expect(withProvisionalCompaction(soFar(0.5), usage)).toMatchObject({ provisional: true, cumulativeUsd: 1.75 });
    expect(withProvisionalCompaction(soFar(0.5), usage)).not.toHaveProperty("knownCostUsd");
    // An unpriced summary makes the so-far amount unknown with the priced part kept.
    usage.observe(summary("fictional-summary:2", null));
    expect(withProvisionalCompaction(soFar(0.5), usage)).toMatchObject({ provisional: true, cumulativeUsd: null, knownCostUsd: 1.75 });
  });

  it("publishes a priced summary-only so-far receipt as a number", () => {
    const sink: Array<Record<string, unknown>> = [];
    const relay = provisionalCompactionRelay(createCompactionUsage(), (event) => sink.push(event), "faux:fictional");
    relay(summary("fictional-summary:1", 0.2));
    relay(soFar(0.4));
    const receipts = sink.filter((event) => event.type === "cost_accumulated");
    expect(receipts[0]).toMatchObject({ provisional: true, cumulativeUsd: 0.2 });
    expect(receipts[1]).toMatchObject({ provisional: true, cumulativeUsd: expect.closeTo(0.6, 12) });
    expect(receipts.every((event) => !Object.hasOwn(event, "knownCostUsd"))).toBe(true);
  });

  it("publishes a routed so-far total as a number and keeps the marker", () => {
    const total = { cost: 0.5, input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
    const event = withLogicalTotal(soFar(0.2), total);
    expect(event).toMatchObject({ provisional: true, cumulativeUsd: 0.5, tokens: { input: 1, output: 1 } });
    expect(event).not.toHaveProperty("knownCostUsd");
    expect(event).not.toHaveProperty("contextTokens");
    expect(withLogicalTotal(soFar(null), { ...total, cost: null, knownCostUsd: 0.5 }))
      .toMatchObject({ provisional: true, cumulativeUsd: null, knownCostUsd: 0.5 });
  });

  it("keeps the metrics observer's latest receipt an unknown floor while it is only so far", () => {
    const observer = createMetricsObserver();
    observer.recordEvent(soFar(0.4));
    expect(observer.snapshot().cost).toEqual({ cumulativeUsd: null, knownCostUsd: 0.4 });
    observer.recordEvent({ type: "cost_accumulated", cumulativeUsd: 0.6 });
    expect(observer.snapshot().cost).toEqual({ cumulativeUsd: 0.6 });
  });
});

describe("child receipts settled from a so-far receipt", () => {
  const definitions = [{ name: "helper", description: "Synthetic helper", systemPrompt: "Synthetic work", grant }];
  const childTokens = { input: 7, output: 1, cacheReadTokens: 0, cacheCreationTokens: 0 };

  it("never certifies a child's so-far amount when it ends without a final receipt", async () => {
    const activity: any[] = [];
    const options: any = { definitions, run: async ({ onEvent }: any) => {
      onEvent?.({ type: "cost_accumulated", provisional: true, cumulativeUsd: 0.4, tokens: childTokens });
      throw new Error("Synthetic child failure");
    } };
    const tool = createAgentTool(options, { model: childParent, parentRunId: "fictional-thrown-child", onEvent: (event: any) => activity.push(event) });
    await tool!.execute("fictional-call", { name: "helper", prompt: "Synthetic task" });
    expect(subagentUsageForRun(options, "fictional-thrown-child")).toMatchObject({ costUsd: null, knownCostUsd: 0.4, input: 7 });
    expect(activity.find((event) => event.phase === "agent_completed")?.subagent).toMatchObject({ costUsd: null, knownCostUsd: 0.4 });
  });

  it("keeps a child's priced total when a final receipt or result follows the so-far one", async () => {
    const finalEvent: any = { definitions, run: async ({ onEvent }: any) => {
      onEvent?.({ type: "cost_accumulated", provisional: true, cumulativeUsd: 0.4, tokens: childTokens });
      onEvent?.({ type: "cost_accumulated", cumulativeUsd: 0.5, tokens: childTokens });
      return { text: "Synthetic answer", events: [] };
    } };
    await createAgentTool(finalEvent, { model: childParent, parentRunId: "fictional-final-event" })!.execute("fictional-call", { name: "helper", prompt: "Synthetic task" });
    expect(subagentUsageForRun(finalEvent, "fictional-final-event")).toEqual({ costUsd: 0.5, input: 7, output: 1, cacheRead: 0, cacheWrite: 0 });

    const finalResult: any = { definitions, run: async ({ onEvent }: any) => {
      onEvent?.({ type: "cost_accumulated", provisional: true, cumulativeUsd: 0.4, tokens: childTokens });
      return nativeSubagentResult({ text: "Synthetic answer", usage: { input_tokens: 7, output_tokens: 1, cost_usd: 0.5 } });
    } };
    await createAgentTool(finalResult, { model: childParent, parentRunId: "fictional-final-result" })!.execute("fictional-call", { name: "helper", prompt: "Synthetic task" });
    expect(subagentUsageForRun(finalResult, "fictional-final-result")).toMatchObject({ costUsd: 0.5 });
  });

  it("settles a detached child that failed after a so-far receipt as an unknown floor", async () => {
    const settled: any[] = [];
    const instances = {
      armChoice: async () => {}, noteChoice: async () => {},
      create: async (spec: any) => ({ id: "fictional-instance", turns: 0, status: "idle", sessionId: "fictional-session", sessionsRoot: "/tmp/fictional", ...spec }),
      reserve: async (id: any) => ({ id, incarnation: "", activeTurn: { token: "fictional-token" }, sessionId: "fictional-session", sessionsRoot: "/tmp/fictional" }),
      begin: async (id: any) => ({ id, incarnation: "", activeTurn: { token: "fictional-token" }, sessionId: "fictional-session", sessionsRoot: "/tmp/fictional" }),
      get: async (id: any) => ({ id, turns: 1, status: "idle" }),
      releaseReservation: async () => {},
    };
    const execution = { deadlineAt: Date.now() + 60_000, managed: { withRegistry: <T>(work: () => Promise<T>) => work(), started: async () => {},
      settled: async (report: any) => settled.push(report), report: async () => {}, ownedForegroundProcesses: undefined } };
    const background = { startInternal: async (options: any) => {
      await options.run(new AbortController().signal, () => {}, () => {}, execution);
      return { jobId: "fictional-job", instanceId: "fictional-instance", state: "failed", startedAt: new Date().toISOString() };
    } };
    const options: any = { definitions, pinChoice: async () => pin, instances, backgroundSubagentController: background, run: async ({ onEvent }: any) => {
      onEvent?.({ type: "cost_accumulated", provisional: true, cumulativeUsd: 0.4, tokens: childTokens });
      return { text: null, error: "Synthetic provider failure", failureKind: "provider_unavailable", events: [] };
    } };
    await createAgentTool(options, { model: childParent, parentRunId: "fictional-detached" })!
      .execute("fictional-call", { name: "helper", prompt: "Synthetic task", persist: true, background: true });
    expect(settled).toHaveLength(1);
    expect(settled[0].usage).toMatchObject({ costUsd: null, knownCostUsd: 0.4, input: 7 });
  });
});
