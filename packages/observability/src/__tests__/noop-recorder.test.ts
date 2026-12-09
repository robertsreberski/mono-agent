import { describe, expect, it } from "vitest";
import { NoopRunRecorder } from "../index.js";

describe("NoopRunRecorder", () => {
  it("records bounded lifecycle metadata without artifacts and seals once", async () => {
    const recorder = new NoopRunRecorder({ runId: "run-demo", conversationId: "conversation-demo", isolated: true });
    expect(await recorder.start()).toMatchObject({ status: "running", eventCount: 0, artifactPaths: [] });
    recorder.onEvent({ type: "assistant", text: "Example answer" });
    const summary = await recorder.finish({ providerSessionId: "session-demo" });
    expect(summary).toMatchObject({
      runId: "run-demo", conversationId: "conversation-demo", isolated: true,
      providerSessionId: "session-demo", status: "succeeded", eventCount: 1, artifactPaths: [],
    });
    recorder.onEvent({ type: "assistant", text: "Late event" });
    expect(await recorder.fail(new Error("late failure"))).toBe(summary);
    expect(await recorder.finish({ cancelled: true })).toBe(summary);
  });

  it.each([
    [{ cancelled: true, cancellationReason: { failureKind: "cancelled", code: "operator_cancelled", notice: "Example cancellation" } }, "cancelled"],
    [{ failureKind: "runtime_failed" }, "failed"],
    [{ error: "Example failure" }, "failed"],
  ] as const)("preserves terminal result disposition %j", async (result, status) => {
    const recorder = new NoopRunRecorder({ runId: "run-demo", conversationId: "conversation-demo" });
    expect(await recorder.finish(result)).toMatchObject({ status, artifactPaths: [] });
  });

  it("settles a cancellation without usage from the latest recorded cost receipt, like the JSONL recorder", async () => {
    const recorder = new NoopRunRecorder({ runId: "run-demo", conversationId: "conversation-demo" });
    recorder.onEvent({ type: "cost_accumulated", provisional: true, cumulativeUsd: null, knownCostUsd: 0.2, tokens: { input: 4 } });
    recorder.onEvent({ type: "cost_accumulated", provisional: true, cumulativeUsd: null, knownCostUsd: 0.5, tokens: { input: 9 } });
    expect((await recorder.finish({ cancelled: true })).usage).toMatchObject({ cost_usd: null, known_cost_usd: 0.5, input_tokens: 9 });
    const priced = new NoopRunRecorder({ runId: "run-demo", conversationId: "conversation-demo" });
    priced.onEvent({ type: "cost_accumulated", provisional: true, cumulativeUsd: null, knownCostUsd: 0.5 });
    expect((await priced.finish({ usage: { cost_usd: 0.6 } })).usage).toEqual({ cost_usd: 0.6 });
    const floor = new NoopRunRecorder({ runId: "run-demo", conversationId: "conversation-demo" });
    floor.onEvent({ type: "cost_accumulated", cumulativeUsd: 0.4 });
    floor.onEvent({ type: "cost_accumulated", tokens: { input: 3 } });
    floor.onEvent({ type: "cost_accumulated", tokens: { input: 4 } });
    expect((await floor.finish({ cancelled: true, cost: {} })).usage).toEqual({ cost_usd: null, known_cost_usd: 0.4 });
    const none = new NoopRunRecorder({ runId: "run-demo", conversationId: "conversation-demo" });
    expect(await none.fail(new Error("Example failure"))).not.toHaveProperty("usage");
  });
});
