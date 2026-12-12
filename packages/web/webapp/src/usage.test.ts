import { describe, expect, it } from "vitest";
import { thread } from "./test/fixtures";
import type { MessagePart, RunStatus, ThreadDetail, WebMessage } from "./types";
import { contextLevel, conversationCacheHitPercent, conversationConsoleUsage, windowUsage } from "./usage";

const message = (
  id: string,
  parts: readonly MessagePart[],
  status: WebMessage["status"] = "complete",
): WebMessage => ({
  id,
  threadId: "thread",
  role: "assistant",
  parts,
  attachments: [],
  createdAt: "2026-07-17T10:00:00.000Z",
  updatedAt: "2026-07-17T10:00:00.000Z",
  status,
});

const detail = (
  messages: readonly WebMessage[],
  runStatus: RunStatus = "complete",
): ThreadDetail => ({
  thread: thread("thread", "agent", { runState: { status: runStatus } }),
  messages,
});

const contextPart = (
  total: number,
  options: { readonly model?: string; readonly timestamp?: number; readonly contextWindow?: number; readonly context1M?: boolean } = {},
): MessagePart => ({
  type: "telemetry",
  event: "runtime_telemetry",
  data: {
    type: "runtime_telemetry",
    kind: "context_usage",
    data: {
      ...(options.model === undefined ? {} : { model: options.model }),
      ...(options.timestamp === undefined ? {} : { timestamp: options.timestamp }),
      ...(options.contextWindow === undefined ? {} : { contextWindow: options.contextWindow }),
      ...(options.context1M === undefined ? {} : { context1M: options.context1M }),
      tokens: { total },
    },
  },
});

const compactionPart = (
  status: "running" | "succeeded" | "skipped" | "failed",
  timestamp: number,
): MessagePart => ({
  type: "telemetry",
  event: "runtime_telemetry",
  data: {
    type: "runtime_telemetry",
    kind: "context_compaction",
    data: { operationId: "compact-1", status, timestamp },
  },
});

describe("conversation-wide cache hit", () => {
  const tokens = { input: 16_000, cacheWrite: 2_000, cacheRead: 82_000, output: 9_000 };
  it("uses the reported aggregate, weighted by prompt tokens rather than runs", () => {
    expect(conversationCacheHitPercent({ tokens })).toBe("82%");
    expect(conversationCacheHitPercent({ tokens, tokensPartial: true })).toBe("82%");
  });
  it("omits missing tokens and zero prompt denominators", () => {
    expect(conversationCacheHitPercent(undefined)).toBeUndefined();
    expect(conversationCacheHitPercent({})).toBeUndefined();
    expect(conversationCacheHitPercent({ tokens: { input: 0, cacheWrite: 0, cacheRead: 0, output: 9 } })).toBeUndefined();
  });
  it("retains a tiny positive hit instead of rounding it to zero", () => {
    expect(conversationCacheHitPercent({ tokens: { input: 999, cacheWrite: 0, cacheRead: 1, output: 0 } })).toBe("<1%");
    expect(conversationCacheHitPercent({ tokens: { input: 1_000, cacheWrite: 0, cacheRead: 0, output: 0 } })).toBe("0%");
  });
});

describe("conversationConsoleUsage", () => {
  it("returns null only while no conversation detail is selected", () => {
    expect(conversationConsoleUsage(null)).toBeNull();
    expect(conversationConsoleUsage(detail([message("one", [
      { type: "telemetry", event: "provider_status", data: { kind: "request_completed" } },
    ])]))).toEqual({
      context: {
        status: "unavailable",
        reason: "Exact context usage has not been reported for this conversation.",
      },
    });
  });

  it("keeps exact current context separate from aggregate last-turn work", () => {
    expect(conversationConsoleUsage(detail([message("one", [
      {
        type: "telemetry",
        event: "usage_update",
        data: {
          model: "pi:openai-codex:gpt-5.5",
          cumulativeUsd: 0.0123,
          tokens: { input: 1200, output: 345, cacheRead: 800, cacheCreation: 12, reasoning: 90 },
        },
      },
      {
        type: "telemetry",
        event: "runtime_telemetry",
        data: {
          kind: "context_usage",
          data: {
            model: "pi:openai-codex:gpt-5.5",
            contextWindow: 372_000,
            tokens: { input: 100, output: 20, cacheRead: 900, cacheCreation: 5, total: 1_025 },
          },
        },
      },
    ])]), { selectedModel: "pi:openai-codex:gpt-5.5" })).toEqual({
      context: {
        status: "current",
        usage: {
          input: 100,
          cachedInput: 900,
          cacheCreation: 5,
          cacheHitRatio: 900 / 1005,
          output: 20,
          total: 1_025,
          contextWindow: 372_000,
          model: "pi:openai-codex:gpt-5.5",
        },
        measuredModel: "pi:openai-codex:gpt-5.5",
      },
    });
  });

  it("accepts ACP's exact used/window snapshot without treating it as aggregate token work", () => {
    expect(conversationConsoleUsage(detail([message("acp", [{
      type: "telemetry",
      event: "runtime_telemetry",
      data: {
        type: "runtime_telemetry",
        kind: "context_usage",
        data: {
          model: "acp:trusted:assistant",
          source: "acp",
          context: { used: 48_000, window: 128_000 },
          cost: { amount: 0.02, currency: "USD" },
        },
      },
    }])]), { selectedModel: "acp:trusted:assistant" })).toEqual({
      context: {
        status: "current",
        usage: {
          total: 48_000,
          contextWindow: 128_000,
          model: "acp:trusted:assistant",
        },
        measuredModel: "acp:trusted:assistant",
      },
    });
  });

  it("never adds durable-history size or aggregate billing usage to an exact snapshot", () => {
    expect(conversationConsoleUsage(detail([message("history", [
      {
        type: "telemetry",
        event: "usage_update",
        data: { tokens: { input: 900_000, output: 20_000 } },
      },
      {
        type: "telemetry",
        event: "runtime_telemetry",
        data: {
          type: "runtime_telemetry",
          kind: "context_usage",
          data: {
            contextWindow: 128_000,
            tokens: { total: 12_500 },
            durableToolHistory: { retainedBytes: 256 * 1024 * 1024 },
          },
        },
      },
    ])]))).toEqual({
      context: {
        status: "current",
        usage: { total: 12_500, contextWindow: 128_000 },
      },
    });
  });

  it("lets a post-compaction provider snapshot become current and decrease", () => {
    expect(conversationConsoleUsage(detail([
      message("first", [contextPart(90_000, { timestamp: 100, contextWindow: 100_000 })]),
      message("second", [
        compactionPart("succeeded", 200),
        contextPart(20_000, { timestamp: 300, contextWindow: 100_000 }),
      ]),
    ]))).toEqual({
      context: {
        status: "current",
        usage: { total: 20_000, contextWindow: 100_000 },
      },
    });
  });

  it("suppresses a pre-compaction number until a newer exact measurement arrives", () => {
    expect(conversationConsoleUsage(detail([
      message("first", [contextPart(90_000, { timestamp: 100, contextWindow: 100_000 })]),
      // The store updates the compaction row in its original position. Its
      // terminal timestamp must still invalidate a snapshot appended while the
      // operation was running, even though that snapshot follows it in parts.
      message("second", [
        compactionPart("succeeded", 200),
        contextPart(70_000, { timestamp: 150, contextWindow: 100_000 }),
      ]),
    ]))).toEqual({
      context: {
        status: "awaiting_measurement",
        compaction: { running: false },
        reason: "Compaction changed the context. It's measured again on the next turn.",
      },
    });
  });

  it("keeps the prior exact measurement when compaction is skipped or fails", () => {
    for (const status of ["skipped", "failed"] as const) {
      expect(conversationConsoleUsage(detail([
        message("first", [contextPart(90_000, { timestamp: 100 })]),
        message("second", [compactionPart(status, 200)]),
      ]))?.context).toEqual({ status: "current", usage: { total: 90_000 } });
    }
  });

  it("labels a running turn's latest exact snapshot as updating", () => {
    expect(conversationConsoleUsage(detail([
      message("running", [contextPart(42_000, { model: "pi:p:m", timestamp: 100 })], "running"),
    ], "running"), { selectedModel: "pi:p:m" })?.context).toEqual({
      status: "updating",
      usage: { total: 42_000, model: "pi:p:m" },
      measuredModel: "pi:p:m",
      reason: "The provider measurement is exact, but the current turn is still updating context.",
    });
  });

  it("shows updating without inventing a number before the first running-turn snapshot", () => {
    expect(conversationConsoleUsage(detail([
      message("running", [{ type: "reasoning", text: "Working" }], "running"),
    ], "running"))?.context).toEqual({
      status: "updating",
      reason: "The current turn has not reported an exact provider measurement yet.",
    });
  });

  it("ignores a failed turn's snapshots and falls back to the last committed measurement", () => {
    expect(conversationConsoleUsage(detail([
      message("complete", [contextPart(30_000, { model: "pi:p:m", timestamp: 100 })]),
      message("failed", [contextPart(99_000, { model: "pi:p:m", timestamp: 200 })], "failed"),
    ], "failed"), { selectedModel: "pi:p:m" })?.context).toEqual({
      status: "last_measured",
      usage: { total: 30_000, model: "pi:p:m" },
      measuredModel: "pi:p:m",
      lastTurnFailed: true,
      reason: "The latest turn did not complete, so this is the last successful provider measurement.",
    });
  });

  it("labels an exact snapshot for a different next model as last measured", () => {
    expect(conversationConsoleUsage(detail([
      message("complete", [contextPart(30_000, { model: "pi:p:old", timestamp: 100 })]),
    ]), { selectedModel: "pi:p:new" })?.context).toEqual({
      status: "last_measured",
      usage: { total: 30_000, model: "pi:p:old" },
      measuredModel: "pi:p:old",
      nextModel: "pi:p:new",
      reason: "This measurement belongs to pi:p:old; the next turn is set to pi:p:new.",
    });
  });

  describe("same-model context window switches", () => {
    const gpt = "openai-codex:gpt-6.1-sol";
    const standard = () => detail([message("complete", [contextPart(200_000, { model: gpt, timestamp: 100, contextWindow: 272_000 })])]);
    const extended = () => detail([message("complete", [contextPart(200_000, { model: gpt, timestamp: 100, contextWindow: 1_000_000, context1M: true })])]);

    it("does not present a standard measurement as current after switching to 1M", () => {
      expect(conversationConsoleUsage(standard(), { selectedModel: gpt, selectedContext1M: true })?.context).toEqual({
        status: "last_measured",
        usage: { total: 200_000, model: gpt, contextWindow: 272_000 },
        measuredModel: gpt,
        nextContext1M: true,
        reason: "This measurement used the standard context window; the next turn requests 1M.",
      });
      expect(conversationConsoleUsage(standard(), { selectedModel: gpt, selectedContext1M: false })?.context.status).toBe("current");
    });

    it("does not present a 1M measurement as current after switching back to standard", () => {
      expect(conversationConsoleUsage(extended(), { selectedModel: gpt, selectedContext1M: false })?.context).toMatchObject({
        status: "last_measured",
        usage: { total: 200_000, contextWindow: 1_000_000, context1M: true },
        nextContext1M: false,
        reason: "This measurement used the 1M context window; the next turn uses the standard window.",
      });
      expect(conversationConsoleUsage(extended(), { selectedModel: gpt, selectedContext1M: true })?.context.status).toBe("current");
    });

    it("keeps a capped 1M run current with its truthful window", () => {
      const capped = detail([message("complete", [contextPart(150_000, { model: gpt, timestamp: 100, contextWindow: 200_000, context1M: true })])]);
      expect(conversationConsoleUsage(capped, { selectedModel: gpt, selectedContext1M: true })?.context).toEqual({
        status: "current",
        usage: { total: 150_000, model: gpt, contextWindow: 200_000, context1M: true },
        measuredModel: gpt,
      });
    });

    it("reads an unlabeled uncapped 1M window from older agents as 1M", () => {
      const unlabeled = detail([message("complete", [contextPart(90_000, { model: gpt, timestamp: 100, contextWindow: 1_000_000 })])]);
      expect(conversationConsoleUsage(unlabeled, { selectedModel: gpt, selectedContext1M: true })?.context.status).toBe("current");
    });

    it("compares windows only when the next model offers the choice and reports a model change first", () => {
      expect(conversationConsoleUsage(extended(), { selectedModel: gpt })?.context.status).toBe("current");
      expect(conversationConsoleUsage(standard(), { selectedModel: "openai:gpt-6-sol", selectedContext1M: true })?.context).toMatchObject({
        status: "last_measured", nextModel: "openai:gpt-6-sol",
      });
      expect(conversationConsoleUsage(standard(), { selectedModel: "openai:gpt-6-sol", selectedContext1M: true })?.context).not.toHaveProperty("nextContext1M");
    });

    it("drops a stale denominator from a compaction estimate after a switch", () => {
      const compacted = detail([
        message("first", [contextPart(200_000, { model: gpt, timestamp: 100, contextWindow: 272_000 })]),
        message("second", [{ type: "telemetry", event: "runtime_telemetry", data: {
          kind: "context_compaction", data: { status: "succeeded", timestamp: 200, tokensBefore: 200_000, tokensAfter: 40_000 },
        } }]),
      ]);
      expect(conversationConsoleUsage(compacted, { selectedModel: gpt, selectedContext1M: true })?.context).toMatchObject({
        status: "awaiting_measurement", usage: { total: 40_000 }, nextContext1M: true,
      });
      expect(conversationConsoleUsage(compacted, { selectedModel: gpt, selectedContext1M: true })?.context.usage).not.toHaveProperty("contextWindow");
      expect(conversationConsoleUsage(compacted, { selectedModel: gpt, selectedContext1M: false })?.context.usage).toEqual({ total: 40_000, contextWindow: 272_000 });
    });

    it("keeps the running turn's own measurement while it updates", () => {
      const running = detail([message("running", [contextPart(200_000, { model: gpt, timestamp: 100, contextWindow: 272_000 })], "running")], "running");
      expect(conversationConsoleUsage(running, { selectedModel: gpt, selectedContext1M: true })?.context.status).toBe("updating");
    });
  });

  it("states explicitly when direct Claude cannot provide a measurement", () => {
    expect(conversationConsoleUsage(detail([]), { selectedModel: "claude:sonnet" })?.context).toEqual({
      status: "unavailable",
      noContextRuntime: "claude",
      reason: "This Claude runtime does not expose exact context measurements.",
    });
  });


});

describe("redesigned usage projections", () => {
  it("projects the compaction estimate until a newer exact measurement", () => {
    const estimate = { type: "telemetry", event: "runtime_telemetry", data: {
      kind: "context_compaction", data: { status: "succeeded", timestamp: 200,
        tokensBefore: 90_000, tokensAfter: 20_000, tokenCountsExact: false },
    } } as MessagePart;
    expect(conversationConsoleUsage(detail([
      message("first", [contextPart(90_000, { timestamp: 100, contextWindow: 100_000 })]),
      message("second", [estimate]),
    ]))?.context).toMatchObject({ status: "awaiting_measurement",
      usage: { total: 20_000, contextWindow: 100_000 },
      compaction: { tokensBefore: 90_000, tokensAfter: 20_000, tokenCountsExact: false, running: false },
    });
    expect(conversationConsoleUsage(detail([
      message("first", [contextPart(90_000, { timestamp: 100, contextWindow: 100_000 })]),
      message("second", [{ type: "telemetry", event: "runtime_telemetry", data: {
        kind: "context_compaction", data: { status: "running", timestamp: 200 },
      } }]),
    ]))?.context).toMatchObject({ status: "awaiting_measurement", usage: { total: 90_000, contextWindow: 100_000 }, compaction: { running: true } });
  });
  it("keeps unrounded thresholds and marks loaded-window fallbacks partial", () => {
    expect([79.9, 80, 94.9, 95].map(contextLevel)).toEqual(["normal", "warning", "warning", "danger"]);
    const sample = { ...detail([message("first", [{ type: "telemetry", event: "usage_update",
      data: { cumulativeUsd: 0, tokens: { input: 1, output: 2 } } }])]), messagesNextCursor: "older" };
    expect(windowUsage(sample).total).toMatchObject({ tokensPartial: true, costPartial: true, costUsd: null, knownCostUsd: 0 });
    expect(windowUsage(sample)).not.toHaveProperty("settledAssistantTurns");
    expect(windowUsage({ ...sample, messagesNextCursor: undefined })).toHaveProperty("settledAssistantTurns");
    const child = { type: "subagent", toolCallId: "delegate", name: "helper", status: "complete", calls: [],
      usage: { input: 7, output: 2, cacheRead: 0, cacheWrite: 0 } } as MessagePart;
    const partial = windowUsage({ ...detail([message("child", [child])]), messagesNextCursor: "older" });
    expect(partial.subagents).toMatchObject({ runs: 1, tokensPartial: true });
    expect(partial.subagents).not.toHaveProperty("runsWithTokens");
  });
});
