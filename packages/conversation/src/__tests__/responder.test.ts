import { attachOperatorThought, attachOperatorToolPreview } from "@mono-agent/turn/host";
import { UncommittedTurnCollector, cancelledTurnReason } from "../harness/turn-continuity.js";
import { persistSuccessfulMemory } from "../harness/memory-persistence.js";
import { describe, expect, it, vi } from "vitest";

import {
  createChannelUserCancelReason,
  isAgentResponseCancelledError,
  suppressesNotification,
  type AgentLiveInputRequest,
  type AgentMessageStream,
  type AgentStreamEvent,
} from "@mono-agent/contracts";

import { ConversationHarnessFailureError, assistantTextFromRuntimeEvent, bucketConversationId, createConversationResponder, streamEventFromRuntimeEvent } from "../responder.js";
import type { ConversationHarness, ConversationHarnessRequest, ConversationHarnessResponse } from "../harness/contracts.js";

function okResponse(conversationId: string): ConversationHarnessResponse {
  return {
    text: "ok",
    metadata: { runId: "r", conversationId, contextSources: [], contextSectionIds: [] },
  };
}

function noopStream(): AgentMessageStream {
  return { append: async () => {} };
}

function baseRequest(conversationId = "c1") {
  return { conversationId, text: "hi", abortSignal: new AbortController().signal };
}

describe("createConversationResponder", () => {
  it("names the public factory in the exact invalid-harness diagnostic", () => {
    expect(() => createConversationResponder({ harness: {} as ConversationHarness })).toThrowError(
      new TypeError("createConversationResponder requires a harness with run()."),
    );
  });

  it("rejects manual compaction during an active or queued turn and fences concurrent clicks", async () => {
    let finishTurn!: () => void;
    let finishCompact!: () => void;
    const turnGate = new Promise<void>((resolve) => { finishTurn = resolve; });
    const compactGate = new Promise<void>((resolve) => { finishCompact = resolve; });
    const seen: string[] = [];
    const responder = createConversationResponder({
      rollover: "daily", rolloverTimezone: "UTC", now: () => new Date("2026-09-08T10:00:00.000Z"),
      harness: {
        run: async (request) => { await turnGate; return okResponse(request.conversationId); },
        compactConversation: async (id) => {
          seen.push(id);
          await compactGate;
          return { status: "skipped", trigger: "manual", operationId: "c1" };
        },
      },
    });
    const turn = responder.respond(baseRequest("web:one"), noopStream());
    const queued = responder.respond(baseRequest("web:one"), noopStream());
    await expect(responder.compactConversation!("web:one")).rejects.toMatchObject({ failureKind: "compaction_busy" });
    finishTurn();
    await Promise.all([turn, queued]);
    const pending = responder.compactConversation!("web:one");
    await expect(responder.compactConversation!("web:one")).rejects.toMatchObject({ failureKind: "compaction_busy" });
    finishCompact();
    await expect(pending).resolves.toMatchObject({ status: "skipped" });
    expect(seen).toEqual(["web:one#2026-09-08"]);
  });
  it("holds a turn that arrives during manual compaction until the compaction settles", async () => {
    let finishCompact!: () => void;
    const compactGate = new Promise<void>((resolve) => { finishCompact = resolve; });
    const order: string[] = [];
    const responder = createConversationResponder({
      harness: {
        run: async (request) => { order.push("turn"); return okResponse(request.conversationId); },
        compactConversation: async (_id, compactionOptions) => {
          order.push(`compact:start:${compactionOptions?.model ?? "default"}`);
          await compactGate;
          order.push("compact:end");
          return { status: "succeeded", trigger: "manual", operationId: "c1" };
        },
      },
    });
    const compaction = responder.compactConversation!("web:one", { model: "anthropic:claude-opus-4-8" });
    const turn = responder.respond(baseRequest("web:one"), noopStream());
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(order).toEqual(["compact:start:anthropic:claude-opus-4-8"]);
    finishCompact();
    await Promise.all([compaction, turn]);
    expect(order).toEqual(["compact:start:anthropic:claude-opus-4-8", "compact:end", "turn"]);
  });
  it.each(["resolved", "rejected"] as const)("passes a disconnect signal through the responder and queues the next turn until %s abort cleanup", async (settlement) => {
    let release!: () => void;
    const cleanup = new Promise<void>((resolve) => { release = resolve; });
    let seen: AbortSignal | undefined;
    const order: string[] = [];
    const responder = createConversationResponder({ harness: {
      run: async (request) => { order.push("turn"); return okResponse(request.conversationId); },
      compactConversation: async (_id, _options, signal) => {
        seen = signal;
        order.push("compact");
        await cleanup;
        if (settlement === "rejected") throw new Error("cancelled");
        return { status: "failed", trigger: "manual", operationId: "fictional-cancelled", reason: "cancelled" };
      },
    } });
    const controller = new AbortController();
    const compaction = responder.compactConversation!("web:one", undefined, controller.signal);
    const settled = settlement === "resolved"
      ? expect(compaction).resolves.toMatchObject({ status: "failed", reason: "cancelled" })
      : expect(compaction).rejects.toThrow("cancelled");
    await vi.waitFor(() => expect(seen).toBe(controller.signal));
    controller.abort();
    const turn = responder.respond(baseRequest("web:one"), noopStream());
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(order).toEqual(["compact"]);
    release();
    await Promise.all([settled, turn]);
    expect(order).toEqual(["compact", "turn"]);
  });

  it("positively exposes context import and serializes it onto the responder bucket", async () => {
    const calls: Array<[string, string, string]> = [];
    const responder = createConversationResponder({
      harness: {
        run: async (request) => okResponse(request.conversationId),
        importContext: async (conversationId, request) => {
          calls.push([conversationId, request.text, request.idempotencyKey]);
          return { status: "appended" };
        },
      },
      rollover: "daily",
      rolloverTimezone: "UTC",
      now: () => new Date("2026-09-08T10:00:00.000Z"),
    });
    await expect(responder.importContext?.("telegram:42", { text: "snapshot", idempotencyKey: "run:1" }))
      .resolves.toEqual({ status: "appended" });
    expect(calls).toEqual([["telegram:42#2026-09-08", "snapshot", "run:1"]]);

    const legacy = createConversationResponder({ harness: { run: async (request) => okResponse(request.conversationId) } });
    expect(legacy.importContext).toBeUndefined();
    expect(legacy.deliverVerbatim).toBeTypeOf("function");
  });

  it("advertises harness ownership and forwards the host-only observer", async () => {
    const seen: Array<{ status: string; runId?: string; reason?: string }> = [];
    const harness: ConversationHarness = {
      liveInputOwnership: { version: 1 },
      async run(request) {
        request.onLiveInputOwnership?.({ status: "ready", runId: "run-owned" });
        request.onLiveInputOwnership?.({ status: "closed", reason: "closed" });
        return okResponse(request.conversationId);
      },
    };
    const responder = createConversationResponder({ harness });

    expect(responder.liveInputOwnership).toEqual({ version: 1 });
    await responder.respond({
      ...baseRequest(),
      onLiveInputOwnership: (event) => seen.push(event),
    }, noopStream());
    expect(seen).toEqual([
      { status: "ready", runId: "run-owned" },
      { status: "closed", reason: "closed" },
    ]);
  });

  it("maps live input onto the exact active daily bucket and closes the mapping after the turn", async () => {
    let start!: () => void;
    const started = new Promise<void>((resolve) => { start = resolve; });
    let finish!: (response: ConversationHarnessResponse) => void;
    const finished = new Promise<ConversationHarnessResponse>((resolve) => { finish = resolve; });
    let offered: AgentLiveInputRequest | undefined;
    const harness: ConversationHarness = {
      async run() {
        start();
        return finished;
      },
      offerLiveInput(request) {
        offered = request;
        return { status: "unavailable", reason: "inactive" };
      },
    };
    const responder = createConversationResponder({
      harness,
      rollover: "daily",
      rolloverTimezone: "UTC",
      now: () => new Date("2026-07-21T23:59:59.000Z"),
    });
    const response = responder.respond(baseRequest("telegram:42"), noopStream());
    await started;

    expect(responder.offerLiveInput?.({
      conversationId: "telegram:42",
      id: "input-1",
      text: "Follow up",
      receivedAt: "2026-07-21T23:59:59.500Z",
    })).toEqual({ status: "unavailable", reason: "inactive" });
    expect(offered?.conversationId).toBe("telegram:42#2026-07-21");

    finish(okResponse("telegram:42#2026-07-21"));
    await response;
    offered = undefined;
    expect(responder.offerLiveInput?.({
      conversationId: "telegram:42",
      id: "input-2",
      text: "Too late",
      receivedAt: "2026-07-22T00:00:01.000Z",
    })).toEqual({ status: "unavailable", reason: "inactive" });
    expect(offered).toBeUndefined();
  });

  it("emits one completed synthetic Steered tool activity only after live input is applied", async () => {
    let activeRequest: ConversationHarnessRequest | undefined;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    let finishRun!: () => void;
    const finished = new Promise<void>((resolve) => { finishRun = resolve; });
    let settle!: (value: { status: "applied"; runId: string }) => void;
    const settled = new Promise<{ status: "applied"; runId: string }>((resolve) => { settle = resolve; });
    const harness: ConversationHarness = {
      async run(request) {
        activeRequest = request;
        markStarted();
        await finished;
        return okResponse(request.conversationId);
      },
      offerLiveInput() {
        return { status: "accepted", settled };
      },
    };
    const events: AgentStreamEvent[] = [];
    const responder = createConversationResponder({ harness });
    const response = responder.respond(baseRequest(), {
      append: async () => {},
      event: async (event) => { events.push(event); },
    });
    await started;

    const offer = responder.offerLiveInput?.({
      conversationId: "c1",
      id: "follow-up-1",
      text: "Use TOKEN=fixture then test the fallback",
      receivedAt: "2026-07-22T08:30:00.000Z",
    });
    expect(offer?.status).toBe("accepted");
    settle({ status: "applied", runId: "run-1" });
    await settled;
    await Promise.resolve();
    activeRequest?.onEvent?.({
      type: "live_input_applied",
      inputId: "follow-up-1",
      receivedAt: "2026-07-22T08:30:00.000Z",
    });
    activeRequest?.onEvent?.({
      type: "live_input_applied",
      inputId: "follow-up-1",
      receivedAt: "2026-07-22T08:30:00.000Z",
    });
    finishRun();
    await response;

    const metadata = {
      liveInput: true,
      synthetic: true,
      inputId: "follow-up-1",
      receivedAt: "2026-07-22T08:30:00.000Z",
    };
    expect(events).toEqual([
      {
        type: "tool_call_started",
        id: "live-input:follow-up-1",
        name: "↪️ Steered: “Use TOKEN=[redacted] then test the fall…”",
        metadata,
      },
      {
        type: "tool_call_completed",
        id: "live-input:follow-up-1",
        name: "↪️ Steered: “Use TOKEN=[redacted] then test the fall…”",
        content: "Consumed by current run",
        metadata,
      },
    ]);
  });

  it("does not emit steering activity for a requeued live-input offer", async () => {
    let activeRequest: ConversationHarnessRequest | undefined;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    let finishRun!: () => void;
    const finished = new Promise<void>((resolve) => { finishRun = resolve; });
    let settle!: (value: { status: "requeue"; reason: "closed" }) => void;
    const settled = new Promise<{ status: "requeue"; reason: "closed" }>((resolve) => { settle = resolve; });
    const harness: ConversationHarness = {
      async run(request) {
        activeRequest = request;
        markStarted();
        await finished;
        return okResponse(request.conversationId);
      },
      offerLiveInput() {
        return { status: "accepted", settled };
      },
    };
    const events: AgentStreamEvent[] = [];
    const responder = createConversationResponder({ harness });
    const response = responder.respond(baseRequest(), {
      append: async () => {},
      event: async (event) => { events.push(event); },
    });
    await started;

    responder.offerLiveInput?.({
      conversationId: "c1",
      id: "follow-up-2",
      text: "Run this next instead",
      receivedAt: "2026-07-22T08:31:00.000Z",
    });
    settle({ status: "requeue", reason: "closed" });
    await settled;
    finishRun();
    await response;

    expect(activeRequest).toBeDefined();
    expect(events).toEqual([]);
  });

  it("routes respond() through harness.submit when available (queue-after-turn)", async () => {
    const calls: string[] = [];
    const harness: ConversationHarness = {
      run: async (request: ConversationHarnessRequest) => {
        calls.push("run");
        return okResponse(request.conversationId);
      },
      submit: async (request: ConversationHarnessRequest) => {
        calls.push("submit");
        return okResponse(request.conversationId);
      },
    };
    const responder = createConversationResponder({ harness });

    await responder.respond(baseRequest(), noopStream());

    expect(calls).toEqual(["submit"]);
  });

  it("forwards host-only reply and continuation controls without changing the session bucket", async () => {
    let seen: ConversationHarnessRequest | undefined;
    const harness: ConversationHarness = {
      run: async (request) => {
        seen = request;
        return okResponse(request.conversationId);
      },
    };
    const responder = createConversationResponder({
      harness,
      rollover: "daily",
      rolloverTimezone: "UTC",
      now: () => new Date("2026-07-14T12:00:00Z"),
    });

    await responder.respond({
      ...baseRequest("slack:C1:thread"),
      replyTo: { conversationId: "slack:C1:thread" },
      continuation: {
        continuationId: "continuation-1",
        originRunId: "run-origin",
        originContextPolicy: "detached_latest",
        toolsDisabled: true,
        deferHistoryCommit: true,
      },
    }, noopStream());

    expect(seen?.conversationId).toBe("slack:C1:thread#2026-07-14");
    expect(seen?.replyTo).toEqual({ conversationId: "slack:C1:thread" });
    expect(seen?.continuation).toMatchObject({ continuationId: "continuation-1", originRunId: "run-origin" });
  });

  it("forwards speaker identity and collapses an empty preceding list to undefined", async () => {
    const seen: ConversationHarnessRequest[] = [];
    const responder = createConversationResponder({
      harness: {
        run: async (request) => {
          seen.push(request);
          return okResponse(request.conversationId);
        },
      },
    });

    await responder.respond({
      ...baseRequest("slack:C1:thread"),
      sender: { id: "U08ABC", displayName: "Alice Chen", handle: "alice" },
      precedingMessages: [{ sender: { id: "U2", displayName: "Bob" }, text: "earlier" }],
    }, noopStream());
    // An empty array must collapse so every downstream reader is a presence check.
    await responder.respond({
      ...baseRequest("slack:C1:thread"),
      precedingMessages: [],
    }, noopStream());
    await responder.respond(baseRequest("slack:C1:thread"), noopStream());

    expect(seen[0]?.sender).toEqual({ id: "U08ABC", displayName: "Alice Chen", handle: "alice" });
    expect(seen[0]?.precedingMessages).toHaveLength(1);
    expect(seen[1]).not.toHaveProperty("precedingMessages");
    expect(seen[2]).not.toHaveProperty("sender");
    expect(seen[2]).not.toHaveProperty("precedingMessages");
  });

  it("preserves an explicit prior-day origin bucket for continuation synthesis", async () => {
    let seen: ConversationHarnessRequest | undefined;
    const responder = createConversationResponder({
      harness: {
        run: async (request) => {
          seen = request;
          return okResponse(request.conversationId);
        },
      },
      rollover: "daily",
      rolloverTimezone: "UTC",
      now: () => new Date("2026-07-15T12:00:00Z"),
    });

    await responder.respond({
      ...baseRequest("slack:C1:thread#2026-07-14"),
      continuation: {
        continuationId: "continuation-prior-day",
        originRunId: "run-prior-day",
        originContextPolicy: "detached_latest",
        toolsDisabled: true,
        deferHistoryCommit: true,
      },
    }, noopStream());

    expect(seen?.conversationId).toBe("slack:C1:thread#2026-07-14");
    expect(seen?.sessionBoundary).toBeUndefined();
  });

  it("falls back to harness.run when submit is absent", async () => {
    const calls: string[] = [];
    const harness: ConversationHarness = {
      run: async (request: ConversationHarnessRequest) => {
        calls.push("run");
        return okResponse(request.conversationId);
      },
    };
    const responder = createConversationResponder({ harness });

    await responder.respond(baseRequest(), noopStream());

    expect(calls).toEqual(["run"]);
  });

  it("deliverVerbatim delegates to harness.appendVerbatimTurn under the same bucketed id as respond()", async () => {
    const verbatim: Array<[string, string, string | undefined]> = [];
    const harness: ConversationHarness = {
      run: async (request: ConversationHarnessRequest) => okResponse(request.conversationId),
      appendVerbatimTurn: async (conversationId: string, text: string, options) => {
        verbatim.push([conversationId, text, options?.idempotencyKey]);
      },
    };
    const responder = createConversationResponder({
      harness,
      rollover: "daily",
      rolloverTimezone: "UTC",
      now: () => new Date("2026-06-24T10:00:00Z"),
    });

    await responder.deliverVerbatim!("telegram:42", "Morning brief.", { idempotencyKey: "delivery:one" });

    // Bucketed identically to respond(), so a later reply resumes with it in context.
    expect(verbatim).toEqual([["telegram:42#2026-06-24", "Morning brief.", "delivery:one"]]);
  });

  it("streams each assistant text delta to stream.append in order (no batching)", async () => {
    const appended: string[] = [];
    const stream: AgentMessageStream = {
      append: async (delta: string) => {
        appended.push(delta);
      },
    };
    const harness: ConversationHarness = {
      run: async (request: ConversationHarnessRequest) => {
        request.onEvent?.({ type: "assistant", message: { content: [{ type: "text", text: "Hel" }] } });
        request.onEvent?.({ type: "assistant", message: { content: [{ type: "text", text: "lo" }] } });
        request.onEvent?.({ type: "assistant", message: { content: [{ type: "text", text: "!" }] } });
        return okResponse(request.conversationId);
      },
    };
    const responder = createConversationResponder({ harness });

    await responder.respond(baseRequest(), stream);

    expect(appended).toEqual(["Hel", "lo", "!"]);
  });

  it("returns response text without trimming trailing formatting", async () => {
    const harness: ConversationHarness = {
      run: async (request: ConversationHarnessRequest) => ({
        ...okResponse(request.conversationId),
        text: "ok\n\n",
      }),
    };
    const responder = createConversationResponder({ harness });

    const response = await responder.respond(baseRequest(), noopStream());

    expect(response.text).toBe("ok\n\n");
  });

  it("cancel(conversationId) delegates to the harness", async () => {
    const cancelled: string[] = [];
    const harness: ConversationHarness = {
      run: async (request: ConversationHarnessRequest) => okResponse(request.conversationId),
      cancel: (conversationId: string) => {
        cancelled.push(conversationId);
      },
    };
    const responder = createConversationResponder({ harness });

    responder.cancel?.("conv-7");

    expect(cancelled).toEqual(["conv-7"]);
  });

  it("starts a new session under the same rollover bucket after cancelling earlier work", async () => {
    const calls: string[] = [];
    const harness: ConversationHarness = {
      run: async (request) => okResponse(request.conversationId),
      cancel: (conversationId) => {
        calls.push(`cancel:${conversationId}`);
      },
      resetConversation: async (conversationId) => {
        calls.push(`reset:${conversationId}`);
      },
    };
    const responder = createConversationResponder({
      harness,
      rollover: "daily",
      rolloverTimezone: "UTC",
      now: () => new Date("2026-07-18T12:00:00Z"),
    });

    await responder.startNewSession("telegram:42");

    expect(calls).toEqual([
      "cancel:telegram:42#2026-07-18",
      "reset:telegram:42#2026-07-18",
    ]);
  });

  it("cancels responder-queued turns before they can reach the harness", async () => {
    let releaseFirst!: () => void;
    let firstStarted!: () => void;
    const firstRelease = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const started = new Promise<void>((resolve) => { firstStarted = resolve; });
    const submitted: string[] = [];
    const harness: ConversationHarness = {
      run: async (request: ConversationHarnessRequest) => okResponse(request.conversationId),
      submit: async (request: ConversationHarnessRequest) => {
        submitted.push(request.userMessage);
        if (submitted.length === 1) {
          firstStarted();
          await firstRelease;
        }
        return okResponse(request.conversationId);
      },
      cancel: () => undefined,
    };
    const responder = createConversationResponder({ harness });
    const first = responder.respond({ ...baseRequest(), text: "first" }, noopStream());
    await started;
    const queued = responder.respond({ ...baseRequest(), text: "queued" }, noopStream());
    const reason = createChannelUserCancelReason("Test");

    responder.cancel("c1", reason);
    releaseFirst();

    await expect(first).resolves.toMatchObject({ text: "ok" });
    await expect(queued).rejects.toSatisfy((error: unknown) =>
      isAgentResponseCancelledError(error) && error.reason === reason,
    );
    expect(submitted).toEqual(["first"]);

    await expect(responder.respond({ ...baseRequest(), text: "after" }, noopStream()))
      .resolves.toMatchObject({ text: "ok" });
    expect(submitted).toEqual(["first", "after"]);
  });

  it("applies a daily bucket to respond() and cancel() with the same key", async () => {
    const seen: { submitted?: string; cancelled?: string } = {};
    const harness: ConversationHarness = {
      run: async (request: ConversationHarnessRequest) => okResponse(request.conversationId),
      submit: async (request: ConversationHarnessRequest) => {
        seen.submitted = request.conversationId;
        return okResponse(request.conversationId);
      },
      cancel: (conversationId: string) => {
        seen.cancelled = conversationId;
      },
    };
    const responder = createConversationResponder({
      harness,
      rollover: "daily",
      rolloverTimezone: "UTC",
      now: () => new Date("2026-06-19T23:30:00Z"),
    });

    await responder.respond(baseRequest("telegram:42"), noopStream());
    responder.cancel?.("telegram:42");

    expect(seen.submitted).toBe("telegram:42#2026-06-19");
    // cancel buckets identically, so it targets the same queue/session key.
    expect(seen.cancelled).toBe("telegram:42#2026-06-19");
  });

  it("cancels the active daily bucket when midnight passes during the turn", async () => {
    let now = new Date("2026-06-19T23:59:00Z");
    let release!: () => void;
    let started!: () => void;
    const releaseTurn = new Promise<void>((resolve) => { release = resolve; });
    const turnStarted = new Promise<void>((resolve) => { started = resolve; });
    const submitted: string[] = [];
    const cancelled: string[] = [];
    const harness: ConversationHarness = {
      run: async (request: ConversationHarnessRequest) => okResponse(request.conversationId),
      submit: async (request: ConversationHarnessRequest) => {
        submitted.push(request.conversationId);
        started();
        await releaseTurn;
        return okResponse(request.conversationId);
      },
      cancel: (conversationId) => { cancelled.push(conversationId); },
    };
    const responder = createConversationResponder({
      harness,
      rollover: "daily",
      rolloverTimezone: "UTC",
      now: () => now,
    });

    const active = responder.respond(baseRequest("telegram:42"), noopStream());
    await turnStarted;
    now = new Date("2026-06-20T00:01:00Z");
    responder.cancel("telegram:42");
    release();
    await active;

    expect(submitted).toEqual(["telegram:42#2026-06-19"]);
    expect(cancelled).toEqual(["telegram:42#2026-06-19"]);
  });

  it("replaces an old daily bucket suffix instead of appending another one", async () => {
    expect(bucketConversationId(
      "telegram:42#2026-06-18",
      "daily",
      "UTC",
      () => new Date("2026-06-19T23:30:00Z"),
    )).toBe("telegram:42#2026-06-19");
  });

  it("passes a rollover session_boundary only on the first turn of a new bucket", async () => {
    let now = new Date("2026-06-19T23:30:00Z");
    const seen: ConversationHarnessRequest[] = [];
    const streamed: AgentStreamEvent[] = [];
    const harness: ConversationHarness = {
      submit: async (request: ConversationHarnessRequest) => {
        seen.push(request);
        if (request.sessionBoundary !== undefined) {
          request.onEvent?.({ ...request.sessionBoundary });
        }
        return okResponse(request.conversationId);
      },
      run: async (request: ConversationHarnessRequest) => okResponse(request.conversationId),
    };
    const responder = createConversationResponder({
      harness,
      rollover: "daily",
      rolloverTimezone: "UTC",
      now: () => now,
    });
    const stream: AgentMessageStream = {
      append: async () => {},
      event: async (event) => {
        streamed.push(event);
      },
    };

    await responder.respond(baseRequest("telegram:42"), stream);
    now = new Date("2026-06-20T00:05:00Z");
    await responder.respond(baseRequest("telegram:42"), stream);
    await responder.respond(baseRequest("telegram:42"), stream);

    expect(seen.map((request) => request.conversationId)).toEqual([
      "telegram:42#2026-06-19",
      "telegram:42#2026-06-20",
      "telegram:42#2026-06-20",
    ]);
    expect(seen[0]?.sessionBoundary).toBeUndefined();
    expect(seen[1]?.sessionBoundary).toMatchObject({
      type: "session_boundary",
      kind: "rollover",
      context: "reconstructed",
      conversationId: "telegram:42#2026-06-20",
      baseConversationId: "telegram:42",
      previousConversationId: "telegram:42#2026-06-19",
    });
    expect(seen[2]?.sessionBoundary).toBeUndefined();
    expect(streamed).toContainEqual({
      type: "runtime_telemetry",
      kind: "session_boundary",
      data: {
        kind: "rollover",
        context: "reconstructed",
        conversationId: "telegram:42#2026-06-20",
        baseConversationId: "telegram:42",
        previousConversationId: "telegram:42#2026-06-19",
        timestamp: "2026-06-20T00:05:00.000Z",
      },
    });
  });

  it("streams and returns an opt-in rollover notice without writing durable history", async () => {
    let now = new Date("2026-06-19T23:30:00Z");
    const verbatim: Array<[string, string]> = [];
    const appended: string[] = [];
    const harness: ConversationHarness = {
      submit: async (request: ConversationHarnessRequest) => okResponse(request.conversationId),
      run: async (request: ConversationHarnessRequest) => okResponse(request.conversationId),
      appendVerbatimTurn: async (conversationId, text) => {
        verbatim.push([conversationId, text]);
      },
    };
    const responder = createConversationResponder({
      harness,
      rollover: "daily",
      rolloverTimezone: "UTC",
      rolloverNotice: true,
      now: () => now,
    });

    await responder.respond(baseRequest("telegram:42"), noopStream());
    now = new Date("2026-06-20T00:05:00Z");
    const response = await responder.respond(baseRequest("telegram:42"), {
      append: async (delta) => {
        appended.push(delta);
      },
    });

    expect(verbatim).toEqual([]);
    expect(appended).toEqual(["New session bucket started: telegram:42#2026-06-20.\n\n"]);
    expect(response.text).toBe("New session bucket started: telegram:42#2026-06-20.\n\nok");
  });

  describe("failover attribution note", () => {
    /**
     * A harness that replays the exact events createRouterRuntime emits for one
     * routing outcome, then answers with `text`.
     */
    const routedHarness = (
      events: readonly Record<string, unknown>[],
      text: string | undefined = "the answer",
    ): ConversationHarness => ({
      run: async (request: ConversationHarnessRequest) => {
        for (const event of events) {
          request.onEvent?.(event);
        }
        return { ...okResponse(request.conversationId), ...(text === undefined ? {} : { text }) };
      },
    });

    const FAILED_OVER = [
      {
        type: "provider_failover_started",
        from: "pi:openai-codex:gpt-5.6-sol",
        to: "pi:opencode-go:kimi-k2.7-code",
        attemptIndex: 1,
        reason: "overloaded",
      },
      { type: "provider_failover_completed", attemptIndex: 1, model: "pi:opencode-go:kimi-k2.7-code" },
    ];

    it("names the answering route when the run left its configured primary", async () => {
      const responder = createConversationResponder({ harness: routedHarness(FAILED_OVER) });

      const response = await responder.respond(baseRequest(), noopStream());

      expect(response.text).toBe(
        "the answer\n\n⚠️ Answered by pi:opencode-go:kimi-k2.7-code, "
        + "not the configured pi:openai-codex:gpt-5.6-sol (overloaded).",
      );
    });

    it("reports the first configured route across a multi-hop chain", async () => {
      const responder = createConversationResponder({
        harness: routedHarness([
          { type: "provider_failover_started", from: "a", to: "b", attemptIndex: 1, reason: "overloaded" },
          { type: "provider_failover_started", from: "b", to: "c", attemptIndex: 2, reason: "provider_auth" },
          { type: "provider_failover_completed", attemptIndex: 2, model: "c" },
        ]),
      });

      const response = await responder.respond(baseRequest(), noopStream());

      // "a" is what the operator configured; "b" is an implementation detail of
      // the chain, and naming it would misattribute the run.
      expect(response.text).toBe("the answer\n\n⚠️ Answered by c, not the configured a (provider_auth).");
    });

    it("says nothing on a clean run", async () => {
      const responder = createConversationResponder({ harness: routedHarness([]) });

      expect((await responder.respond(baseRequest(), noopStream())).text).toBe("the answer");
    });

    it("says nothing when a same-model retry recovered on the configured primary", async () => {
      const responder = createConversationResponder({
        harness: routedHarness([
          {
            type: "provider_retry_started",
            model: "pi:openai-codex:gpt-5.6-sol",
            attemptIndex: 0,
            retryIndex: 1,
            reason: "overloaded",
          },
        ]),
      });

      // The router emits no failover_completed for a same-model retry, so the
      // run's identity is unchanged and there is nothing to attribute.
      expect((await responder.respond(baseRequest(), noopStream())).text).toBe("the answer");
    });

    it("omits the cause when the router could not classify it", async () => {
      const responder = createConversationResponder({
        harness: routedHarness([
          { type: "provider_failover_started", from: "a", to: "b", attemptIndex: 1, reason: null },
          { type: "provider_failover_completed", attemptIndex: 1, model: "b" },
        ]),
      });

      expect((await responder.respond(baseRequest(), noopStream())).text)
        .toBe("the answer\n\n⚠️ Answered by b, not the configured a.");
    });

    it("leaves a NOTHING_TO_REPORT turn suppressible", async () => {
      const responder = createConversationResponder({
        harness: routedHarness(FAILED_OVER, "NOTHING_TO_REPORT"),
      });

      const response = await responder.respond(baseRequest(), noopStream());

      // Appending after the sentinel would move it off the final line and turn a
      // silent cron run into a delivered one.
      expect(response.text).toBe("NOTHING_TO_REPORT");
      expect(suppressesNotification(response.text)).toBe(true);
    });

    it("composes with the rollover notice rather than replacing it", async () => {
      let now = new Date("2026-06-19T23:30:00Z");
      const responder = createConversationResponder({
        harness: routedHarness(FAILED_OVER),
        rollover: "daily",
        rolloverTimezone: "UTC",
        rolloverNotice: true,
        now: () => now,
      });

      await responder.respond(baseRequest("telegram:42"), noopStream());
      now = new Date("2026-06-20T00:05:00Z");
      const response = await responder.respond(baseRequest("telegram:42"), noopStream());

      expect(response.text).toBe(
        "New session bucket started: telegram:42#2026-06-20.\n\nthe answer\n\n"
        + "⚠️ Answered by pi:opencode-go:kimi-k2.7-code, "
        + "not the configured pi:openai-codex:gpt-5.6-sol (overloaded).",
      );
    });
  });

  it("serializes rollover boundary decisions per base conversation", async () => {
    let now = new Date("2026-06-19T23:30:00Z");
    let firstNewStarted!: () => void;
    let releaseFirstNew!: () => void;
    const firstNewSubmitted = new Promise<void>((resolve) => {
      firstNewStarted = resolve;
    });
    const firstNewRelease = new Promise<void>((resolve) => {
      releaseFirstNew = resolve;
    });
    const seen: ConversationHarnessRequest[] = [];
    const harness: ConversationHarness = {
      submit: async (request: ConversationHarnessRequest) => {
        seen.push(request);
        if (seen.length === 2) {
          firstNewStarted();
          await firstNewRelease;
        }
        return okResponse(request.conversationId);
      },
      run: async (request: ConversationHarnessRequest) => okResponse(request.conversationId),
    };
    const responder = createConversationResponder({
      harness,
      rollover: "daily",
      rolloverTimezone: "UTC",
      now: () => now,
    });

    await responder.respond(baseRequest("telegram:42"), noopStream());
    now = new Date("2026-06-20T00:05:00Z");
    const first = responder.respond(baseRequest("telegram:42"), noopStream());
    await firstNewSubmitted;
    const second = responder.respond(baseRequest("telegram:42"), noopStream());
    await Promise.resolve();
    await Promise.resolve();

    expect(seen).toHaveLength(2);
    releaseFirstNew();
    await Promise.all([first, second]);

    expect(seen).toHaveLength(3);
    expect(seen[1]?.sessionBoundary).toMatchObject({
      kind: "rollover",
      conversationId: "telegram:42#2026-06-20",
      previousConversationId: "telegram:42#2026-06-19",
    });
    expect(seen[2]?.sessionBoundary).toBeUndefined();
  });

  it("does not bucket the conversationId when rollover is off (default)", async () => {
    let submitted = "";
    const harness: ConversationHarness = {
      run: async (request: ConversationHarnessRequest) => okResponse(request.conversationId),
      submit: async (request: ConversationHarnessRequest) => {
        submitted = request.conversationId;
        return okResponse(request.conversationId);
      },
    };
    const responder = createConversationResponder({ harness });

    await responder.respond(baseRequest("cron:scan"), noopStream());

    expect(submitted).toBe("cron:scan");
  });

  it("does not serialize distinct non-rollover conversations that naturally end with daily bucket syntax", async () => {
    let releaseFirst!: () => void;
    const firstRelease = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const started: string[] = [];
    const harness: ConversationHarness = {
      submit: async (request: ConversationHarnessRequest) => {
        started.push(request.conversationId);
        if (started.length === 1) {
          await firstRelease;
        }
        return okResponse(request.conversationId);
      },
      run: async (request: ConversationHarnessRequest) => okResponse(request.conversationId),
    };
    const responder = createConversationResponder({ harness });

    const first = responder.respond(baseRequest("thread#2026-06-19"), noopStream());
    await Promise.resolve();
    const second = responder.respond(baseRequest("thread#2026-06-20"), noopStream());
    await Promise.resolve();
    await Promise.resolve();

    expect(started).toEqual(["thread#2026-06-19", "thread#2026-06-20"]);
    releaseFirst();
    await Promise.all([first, second]);
  });
});

describe("streamEventFromRuntimeEvent telemetry mapping", () => {
  it("maps only validated content-free stages on the existing automatic turn stream", () => {
    const progress = { operationId: "abcdef01-2345-4678-89ab-cdef01234567", sequence: 3, stage: "summarize", part: "prefix", attempt: 2,
      stageStartedAt: 1, summaryIndex: 2, sample: { at: 15_000, characters: 400, targetCharacters: 1200, remainingSeconds: 30 } };
    for (const trigger of ["proactive", "overflow"]) {
      expect(streamEventFromRuntimeEvent({ type: "context_compaction_progress", trigger, progress: { ...progress, summary: "not telemetry" } }))
        .toEqual({ type: "runtime_telemetry", kind: "context_compaction", data: { status: "running", sdk: "pi", trigger, operationId: progress.operationId, progress } });
    }
    expect(streamEventFromRuntimeEvent({ type: "context_compaction_progress", trigger: "manual", progress })).toBeUndefined();
    expect(streamEventFromRuntimeEvent({ type: "context_compaction_progress", trigger: "proactive", progress: { ...progress, part: "other" } })).toBeUndefined();
  });

  it("maps tool_update to tool_call_progress", () => {
    expect(
      streamEventFromRuntimeEvent({
        type: "tool_update",
        tool_use_id: "t1",
        name: "bash",
        input: { command: "ls" },
        partial_result: "file-a\n",
      }),
    ).toEqual({ type: "tool_call_progress", id: "t1", name: "bash", partialResult: "file-a\n" });
  });

  it("maps cost_accumulated to usage_update with renamed cache token fields", () => {
    expect(
      streamEventFromRuntimeEvent({
        type: "cost_accumulated",
        sdk: "pi",
        model: "claude-fable-5",
        cumulativeUsd: 0.42,
        tokens: { input: 10, output: 5, cacheReadTokens: 300, cacheCreationTokens: 7 },
        contextTokens: 22,
      }),
    ).toEqual({
      type: "usage_update",
      model: "claude-fable-5",
      cumulativeUsd: 0.42,
      tokens: { input: 10, output: 5, cacheRead: 300, cacheCreation: 7 },
      contextTokens: 22,
    });
  });

  it("preserves unknown inclusive cost and separately known spend", () => {
    expect(streamEventFromRuntimeEvent({ type: "cost_accumulated", cumulativeUsd: null, knownCostUsd: 2 }))
      .toEqual({ type: "usage_update", cumulativeUsd: null, knownCostUsd: 2 });
    expect(streamEventFromRuntimeEvent({ type: "cost_accumulated", cumulativeUsd: 3, knownCostUsd: 2 }))
      .toEqual({ type: "usage_update", cumulativeUsd: 3 });
  });

  it("keeps a provisional receipt's billing counters off the live stream", () => {
    // A "so far" receipt bills summary requests too; its token sum is not
    // context occupancy, so only its cost crosses the wire.
    expect(streamEventFromRuntimeEvent({ type: "cost_accumulated", model: "faux:fictional", provisional: true, cumulativeUsd: null, knownCostUsd: 0.5,
      tokens: { input: 10, output: 5, cacheReadTokens: 300, cacheCreationTokens: 7 }, contextTokens: 22 }))
      .toEqual({ type: "usage_update", model: "faux:fictional", provisional: true, cumulativeUsd: null, knownCostUsd: 0.5 });
  });

  it("forwards a priced so-far receipt as a number marked provisional, and a final one unmarked", () => {
    expect(streamEventFromRuntimeEvent({ type: "cost_accumulated", model: "faux:fictional", provisional: true, cumulativeUsd: 0.4,
      tokens: { input: 10, output: 5, cacheReadTokens: 0, cacheCreationTokens: 0 } }))
      .toEqual({ type: "usage_update", model: "faux:fictional", provisional: true, cumulativeUsd: 0.4 });
    expect(streamEventFromRuntimeEvent({ type: "cost_accumulated", model: "faux:fictional", provisional: false, cumulativeUsd: 0.4 }))
      .toEqual({ type: "usage_update", model: "faux:fictional", cumulativeUsd: 0.4 });
  });

  it("maps provider request lifecycle to provider_status", () => {
    expect(
      streamEventFromRuntimeEvent({
        type: "provider_request_started",
        sdk: "pi",
        model: "claude-fable-5",
        runtime: "pi",
        timestamp: 1,
      }),
    ).toEqual({ type: "provider_status", kind: "request_started", model: "claude-fable-5" });

    expect(
      streamEventFromRuntimeEvent({
        type: "provider_request_completed",
        sdk: "pi",
        model: "claude-fable-5",
        runtime: "pi",
        timestamp: 2,
        durationMs: 1234,
        cancelled: false,
      }),
    ).toEqual({
      type: "provider_status",
      kind: "request_completed",
      model: "claude-fable-5",
      durationMs: 1234,
      cancelled: false,
    });
  });

  // Both payloads below are the exact shapes createRouterRuntime emits (see
  // router.js provider_failover_started / _completed) — including the model as a
  // modelKey string, which an earlier version of this test faked.
  it("maps provider failover to provider_status", () => {
    expect(
      streamEventFromRuntimeEvent({
        type: "provider_failover_started",
        from: "pi:openai-codex:gpt-5.5",
        to: "pi:opencode-go:kimi",
        attemptIndex: 1,
        reason: "overloaded",
      }),
    ).toEqual({
      type: "provider_status",
      kind: "failover_started",
      from: "pi:openai-codex:gpt-5.5",
      to: "pi:opencode-go:kimi",
      attemptIndex: 1,
      reason: "overloaded",
    });

    expect(
      streamEventFromRuntimeEvent({
        type: "provider_failover_completed",
        attemptIndex: 1,
        model: "pi:opencode-go:kimi",
      }),
    ).toEqual({
      type: "provider_status",
      kind: "failover_completed",
      model: "pi:opencode-go:kimi",
      attemptIndex: 1,
    });
  });

  it("drops a null failover reason rather than rendering it", () => {
    expect(
      streamEventFromRuntimeEvent({
        type: "provider_failover_started",
        from: "a",
        to: "b",
        attemptIndex: 1,
        reason: null,
      }),
    ).toEqual({ type: "provider_status", kind: "failover_started", from: "a", to: "b", attemptIndex: 1 });
  });

  it("maps a same-model retry to provider_status retry_started", () => {
    expect(
      streamEventFromRuntimeEvent({
        type: "provider_retry_started",
        model: "pi:openai-codex:gpt-5.5",
        attemptIndex: 0,
        retryIndex: 1,
        attempts: 2,
        delayMs: 1_000,
        reason: "overloaded",
      }),
    ).toEqual({
      type: "provider_status",
      kind: "retry_started",
      model: "pi:openai-codex:gpt-5.5",
      attemptIndex: 0,
      retryIndex: 1,
      reason: "overloaded",
    });
  });

  it("maps subagent activity by its canonical parent id and preserves a distinct provider-native id", () => {
    const subagent = {
      id: "toolu_parent",
      nativeId: "provider-task-42",
      name: "researcher",
      callIndex: 1,
      agentPath: "root/researcher",
    };
    expect(streamEventFromRuntimeEvent({
      type: "subagent_activity",
      phase: "started",
      id: "agent:toolu_parent:t1",
      name: "researcher▸Read",
      arguments: { file_path: "/a/b.ts" },
      subagent,
    })).toEqual({
      type: "tool_call_started",
      id: "agent:toolu_parent:t1",
      name: "researcher▸Read",
      arguments: { file_path: "/a/b.ts" },
      metadata: { subagent, synthetic: true },
    });

    expect(streamEventFromRuntimeEvent({
      type: "subagent_activity",
      phase: "completed",
      id: "agent:toolu_parent:t1",
      name: "researcher▸Read",
      isError: false,
      executionMs: 12,
      content: "file body",
      subagent,
    })).toEqual({
      type: "tool_call_completed",
      id: "agent:toolu_parent:t1",
      name: "researcher▸Read",
      content: "file body",
      isError: false,
      executionMs: 12,
      metadata: { subagent, synthetic: true },
    });
  });

  it("ignores subagent message phases without creating a phantom tool or parent text", () => {
    const message = {
      type: "subagent_activity",
      phase: "message",
      id: "agent:toolu_parent:provider-message-1",
      kind: "text",
      content: "private child narration",
      subagent: {
        id: "toolu_parent",
        nativeId: "provider-task-42",
        name: "researcher",
        callIndex: 1,
      },
    };

    expect(streamEventFromRuntimeEvent(message)).toBeUndefined();
    expect(assistantTextFromRuntimeEvent(message)).toBe("");
  });

  it("flags the lifecycle bookends so renderers need not parse the id format", () => {
    const subagent = { id: "call-1", name: "researcher", callIndex: 1,
      usage: { input: 12, output: 2, cacheRead: 3, cacheWrite: 1 } };
    const bookends = (["agent_started", "agent_completed"] as const).map((phase) =>
      streamEventFromRuntimeEvent({
        type: "subagent_activity",
        phase,
        id: "agent:call-1",
        name: "Agent(researcher)",
        subagent,
      }) as { metadata?: Record<string, unknown> });

    for (const bookend of bookends) {
      expect(bookend.metadata).toMatchObject({ subagent, synthetic: true, subagentLifecycle: true });
    }
    // A tool the subagent actually ran is not lifecycle, or every renderer would
    // hide its real activity.
    const toolCall = streamEventFromRuntimeEvent({
      type: "subagent_activity",
      phase: "started",
      id: "agent:call-1:t1",
      name: "researcher▸Read",
      subagent,
    }) as { metadata?: Record<string, unknown> };
    expect(toolCall.metadata).not.toHaveProperty("subagentLifecycle");
  });

  it("carries launch attribution on the started bookend through to renderers", () => {
    const attribution = {
      requested: { model: "anthropic:parent", effort: "xhigh" },
      disposition: "unknown",
      transitions: [],
      retries: [],
    };
    const started = streamEventFromRuntimeEvent({
      type: "subagent_activity",
      phase: "agent_started",
      id: "agent:call-1",
      name: "Agent(researcher)",
      subagent: { id: "call-1", name: "researcher", callIndex: 1, attribution },
    }) as { metadata?: Record<string, unknown> };

    expect(started.metadata).toMatchObject({
      subagent: { id: "call-1", attribution },
      synthetic: true,
      subagentLifecycle: true,
    });
  });

  it("keeps a background delegation open in stream order until agent_completed", () => {
    const subagent = { id: "call-1", nativeId: "native-1", name: "researcher", callIndex: 0 };
    const events = [
      {
        type: "assistant",
        message: {
          content: [{
            type: "tool_use",
            id: "call-1",
            name: "Agent",
            input: { subagent_type: "researcher", run_in_background: true },
          }],
        },
      },
      {
        type: "subagent_activity",
        phase: "agent_started",
        id: "agent:call-1",
        name: "Agent(researcher)",
        subagent,
      },
      {
        type: "subagent_activity",
        phase: "started",
        id: "agent:call-1:read-1",
        name: "researcher▸Read",
        subagent,
      },
      {
        type: "subagent_activity",
        phase: "completed",
        id: "agent:call-1:read-1",
        name: "researcher▸Read",
        subagent,
      },
      {
        type: "subagent_activity",
        phase: "agent_completed",
        id: "agent:call-1",
        name: "Agent(researcher)",
        subagent,
      },
    ].map((event) => streamEventFromRuntimeEvent(event)).filter((event) => event !== undefined);

    expect(events.map((event) => [event.type, "id" in event ? event.id : undefined])).toEqual([
      ["tool_call_started", "call-1"],
      ["tool_call_started", "agent:call-1"],
      ["tool_call_started", "agent:call-1:read-1"],
      ["tool_call_completed", "agent:call-1:read-1"],
      ["tool_call_completed", "agent:call-1"],
    ]);
    const groupTerminal = events.filter((event) => event.type === "tool_call_completed"
      && event.metadata?.subagentLifecycle === true);
    expect(groupTerminal).toEqual([events.at(-1)]);
  });

  it("drops malformed subagent activity instead of throwing", () => {
    expect(streamEventFromRuntimeEvent({ type: "subagent_activity", phase: "started" })).toBeUndefined();
    expect(streamEventFromRuntimeEvent({ type: "subagent_activity", id: "agent:c1:t1" })).toBeUndefined();
    expect(streamEventFromRuntimeEvent({
      type: "subagent_activity",
      phase: "started",
      id: "agent:c1:t1",
      subagent: { id: 42, name: "researcher" },
    })).toBeUndefined();
  });

  it("keeps two concurrent subagents' identical tools on distinct ids", () => {
    const read = (callId: string) => streamEventFromRuntimeEvent({
      type: "subagent_activity",
      phase: "started",
      id: `agent:${callId}:t1`,
      name: "researcher▸Read",
      subagent: { id: callId, name: "researcher", callIndex: 1 },
    }) as { id: string };
    // The TUI and web store both key tool state flatly on this id, so a
    // collision here would merge two subagents into one panel.
    expect(read("call-1").id).not.toBe(read("call-2").id);
  });

  it("never splices subagent activity into the parent's answer body", () => {
    expect(assistantTextFromRuntimeEvent({
      type: "subagent_activity",
      phase: "started",
      id: "agent:c1:t1",
      name: "researcher▸Read",
    })).toBe("");
  });

  it("maps memory_recalled through with source and bytes", () => {
    expect(streamEventFromRuntimeEvent({ type: "memory_recalled", source: "bujo", bytes: 512 }))
      .toEqual({ type: "memory_recalled", source: "bujo", bytes: 512 });
    expect(streamEventFromRuntimeEvent({ type: "memory_recalled", bytes: 16 }))
      .toEqual({ type: "memory_recalled", bytes: 16 });
  });

  it("wraps allowlisted telemetry kinds as runtime_telemetry with the payload minus type", () => {
    expect(
      streamEventFromRuntimeEvent({ type: "cache_hit", sdk: "pi", model: "m", tokens: 400, source: "prompt_cache" }),
    ).toEqual({
      type: "runtime_telemetry",
      kind: "cache_hit",
      data: { sdk: "pi", model: "m", tokens: 400, source: "prompt_cache" },
    });
    expect(streamEventFromRuntimeEvent({ type: "cache_miss", tokens: 12 }))
      .toEqual({ type: "runtime_telemetry", kind: "cache_miss", data: { tokens: 12 } });
    expect(streamEventFromRuntimeEvent({ type: "capabilities_resolved", capabilitiesUsed: ["vision"] }))
      .toEqual({ type: "runtime_telemetry", kind: "capabilities_resolved", data: { capabilitiesUsed: ["vision"] } });
    expect(streamEventFromRuntimeEvent({ type: "provider_bridge_latency", durationMs: 88, timestamp: "t" }))
      .toEqual({ type: "runtime_telemetry", kind: "provider_bridge_latency", data: { durationMs: 88, timestamp: "t" } });
    expect(streamEventFromRuntimeEvent({
      type: "provider_execution_config",
      model: "openai:gpt-5",
      effort: "max",
      effectiveEffort: "xhigh",
    })).toEqual({
      type: "runtime_telemetry",
      kind: "provider_execution_config",
      data: { model: "openai:gpt-5", effort: "max", effectiveEffort: "xhigh" },
    });
    expect(streamEventFromRuntimeEvent({ type: "assistant_message_boundary", messageId: "assistant-1" }))
      .toEqual({
        type: "runtime_telemetry",
        kind: "assistant_message_boundary",
        data: { messageId: "assistant-1" },
      });
    expect(streamEventFromRuntimeEvent({
      type: "context_usage",
      model: "pi:openai-codex:gpt-5.5",
      contextWindow: 372_000,
      tokens: { input: 100, output: 20, cacheRead: 800, cacheCreation: 5, total: 925 },
    })).toEqual({
      type: "runtime_telemetry",
      kind: "context_usage",
      data: {
        model: "pi:openai-codex:gpt-5.5",
        contextWindow: 372_000,
        tokens: { input: 100, output: 20, cacheRead: 800, cacheCreation: 5, total: 925 },
      },
    });
    expect(streamEventFromRuntimeEvent({
      type: "context_compaction",
      operationId: "compact-1",
      status: "running",
      sdk: "pi",
      trigger: "proactive",
      timestamp: 1_750_000_000_000,
    })).toEqual({
      type: "runtime_telemetry",
      kind: "context_compaction",
      data: {
        operationId: "compact-1",
        status: "running",
        sdk: "pi",
        trigger: "proactive",
        timestamp: 1_750_000_000_000,
      },
    });
  });

  it("wraps run_config as runtime_telemetry with effort/model intact", () => {
    expect(
      streamEventFromRuntimeEvent({
        type: "run_config",
        model: "pi:openai-codex:gpt-5.5",
        effort: "high",
        overridden: true,
        timestamp: "t",
      }),
    ).toEqual({
      type: "runtime_telemetry",
      kind: "run_config",
      data: {
        model: "pi:openai-codex:gpt-5.5",
        effort: "high",
        overridden: true,
        timestamp: "t",
      },
    });
  });

  it("still returns undefined for unknown event types (no accidental catch-all)", () => {
    expect(streamEventFromRuntimeEvent({ type: "system", subtype: "init" })).toBeUndefined();
    expect(streamEventFromRuntimeEvent({ type: "result", result: "big payload" })).toBeUndefined();
    expect(streamEventFromRuntimeEvent("not an object")).toBeUndefined();
  });

  it("maps thinking blocks to assistant_thought but NOT commentary-phase text (tool preambles are not reasoning)", () => {
    expect(
      streamEventFromRuntimeEvent({
        type: "assistant",
        message: { content: [{ type: "thinking", text: "reason about it" }] },
      }),
    ).toEqual({ type: "assistant_thought", text: "reason about it" });

    // A phase:"commentary" text block (tool-preamble narration) is status,
    // not model reasoning — it must not become an assistant_thought. This
    // also matches replay, where classifyAssistantContent counts only
    // thinking-typed blocks as the thinking category.
    expect(
      streamEventFromRuntimeEvent({
        type: "assistant",
        message: { content: [{ type: "text", text: "inspecting glob results", phase: "commentary" }] },
      }),
    ).toBeUndefined();
  });

  it("records tool_timing into the context map instead of emitting, then stamps executionMs onto tool_call_completed", () => {
    const toolTimings = new Map<string, number>();

    const timing = streamEventFromRuntimeEvent(
      { type: "tool_timing", tool_use_id: "t9", name: "bash", execution_ms: 777, is_error: false },
      { toolTimings },
    );
    expect(timing).toBeUndefined();
    expect(toolTimings.get("t9")).toBe(777);

    const completed = streamEventFromRuntimeEvent(
      {
        type: "user",
        message: { content: [{ type: "tool_result", tool_use_id: "t9", content: "ok", is_error: false }] },
      },
      { toolTimings },
    );
    expect(completed).toEqual({
      type: "tool_call_completed",
      id: "t9",
      content: "ok",
      isError: false,
      executionMs: 777,
    });
    // Consumed on use so the per-turn map stays bounded.
    expect(toolTimings.has("t9")).toBe(false);
  });

  // An MCP tool's structuredContent is the only durable record of its machine-readable
  // outcome. AskUser relies on it: the web console reads `interactionId`/`answered` from
  // the persisted tool result to re-render an answered card after a reload. The text
  // content is a human sentence and carries neither field, so dropping structuredContent
  // here degrades every answered ask card to "Question unavailable".
  it("forwards an MCP tool result's structuredContent onto tool_call_completed", () => {
    const structuredContent = {
      ok: true,
      answered: true,
      interactionId: "ask-1-NH9j2kc1WkMl",
      answers: [{ questionId: "q0", selectedOptionIds: ["o1"] }],
    };
    expect(
      streamEventFromRuntimeEvent(
        {
          type: "user",
          message: {
            content: [{
              type: "tool_result",
              tool_use_id: "t1",
              content: "The user answered:\n- Retry what: go",
              raw_result: {
                details: {
                  server: "mono-agent-adapter-send",
                  tool: "AskUser",
                  raw: { content: [{ type: "text", text: "The user answered:" }], structuredContent },
                },
              },
            }],
          },
        },
        { toolTimings: new Map() },
      ),
    ).toEqual({
      type: "tool_call_completed",
      id: "t1",
      content: "The user answered:\n- Retry what: go",
      structuredContent,
    });
  });

  it("omits structuredContent when the MCP raw result carries none", () => {
    expect(
      streamEventFromRuntimeEvent(
        {
          type: "user",
          message: {
            content: [{
              type: "tool_result",
              tool_use_id: "t1",
              content: "x",
              raw_result: { details: { server: "s", tool: "T", raw: { content: [] } } },
            }],
          },
        },
        { toolTimings: new Map() },
      ),
    ).toEqual({ type: "tool_call_completed", id: "t1", content: "x" });
  });

  // compactRawMcpResult replaces an oversized raw payload with a truncation marker, so
  // `raw.structuredContent` is simply absent. Nothing to forward, and no crash.
  it("omits structuredContent when the raw MCP result was truncated", () => {
    expect(
      streamEventFromRuntimeEvent(
        {
          type: "user",
          message: {
            content: [{
              type: "tool_result",
              tool_use_id: "t1",
              content: "x",
              raw_result: {
                details: { raw: { truncated: true, original_length: 99999, preview: "..." } },
              },
            }],
          },
        },
        { toolTimings: new Map() },
      ),
    ).toEqual({ type: "tool_call_completed", id: "t1", content: "x" });
  });

  it("keeps the existing structuredContent size ceiling", () => {
    expect(streamEventFromRuntimeEvent({
      type: "user",
      message: { content: [{
        type: "tool_result",
        tool_use_id: "t1",
        content: "x",
        raw_result: { details: { raw: { structuredContent: { value: "x".repeat(16_001) } } } },
      }] },
    })).toEqual({ type: "tool_call_completed", id: "t1", content: "x" });
  });

  const backgroundOutcome = (overrides: Record<string, unknown> = {}) => ({
    status: "ok",
    code: "background_started",
    retryable: false,
    attempts: 1,
    durationMs: 4,
    bytes: 0,
    truncated: false,
    exitCode: null,
    signal: null,
    timedOut: false,
    background: true,
    job_id: "job-1",
    state: "running",
    started_at: "2026-09-08T10:00:00.000Z",
    max_runtime_ms: 60_000,
    ...overrides,
  });

  const completedBackgroundTool = (
    name: string,
    outcome: unknown,
    detailsTool = name,
  ) => {
    const toolNames = new Map<string, string>();
    streamEventFromRuntimeEvent({
      type: "assistant",
      message: { content: [{ type: "tool_use", id: "background-1", name, input: {} }] },
    }, { toolNames });
    return streamEventFromRuntimeEvent({
      type: "user",
      message: { content: [{
        type: "tool_result",
        tool_use_id: "background-1",
        content: "Background process job started.",
        raw_result: { details: { tool: detailsTool, outcome } },
      }] },
    }, { toolNames });
  };

  it.each(["Exec", "Bash", "Agent", "AgentManage"])("lifts an exact %s background-start outcome into a canonical receipt", (name) => {
    expect(completedBackgroundTool(name, backgroundOutcome())).toEqual({
      type: "tool_call_completed",
      id: "background-1",
      name,
      content: "Background process job started.",
      structuredContent: {
        schema: "mono-agent.process-job-start-receipt.v1",
        jobId: "job-1",
        tool: name,
        state: "running",
        startedAt: "2026-09-08T10:00:00.000Z",
        maxRuntimeMs: 60_000,
      },
    });
  });

  it.each(["Exec", "Bash"])("links queued %s outcome metadata to the canonical start receipt", (name) => {
    const outcome = backgroundOutcome({ state: "queued", started_at: null,
      queue_position: 2, queue_deadline_at: "2026-09-08T10:05:00.000Z" });
    expect(completedBackgroundTool(name, outcome)).toEqual({
      type: "tool_call_completed", id: "background-1", name,
      content: "Background process job started.",
      structuredContent: { schema: "mono-agent.process-job-start-receipt.v1",
        jobId: "job-1", tool: name, state: "queued", startedAt: null, maxRuntimeMs: 60_000 },
    });
    for (const invalid of [
      { queue_position: 0 }, { queue_position: 1.5 }, { queue_deadline_at: "2026-09-08" },
      { state: "running" },
    ]) expect(completedBackgroundTool(name, { ...outcome, ...invalid })).not.toHaveProperty("structuredContent");
  });

  it("accepts only Bash's exact legacy-timeout extension and omits it from the receipt", () => {
    expect(completedBackgroundTool("Bash", backgroundOutcome({ legacyTimeoutUsed: true })))
      .toMatchObject({ structuredContent: { schema: "mono-agent.process-job-start-receipt.v1", tool: "Bash" } });
    expect(completedBackgroundTool("Bash", backgroundOutcome({ legacyTimeoutUsed: false })))
      .not.toHaveProperty("structuredContent");
    expect(completedBackgroundTool("Exec", backgroundOutcome({ legacyTimeoutUsed: true })))
      .not.toHaveProperty("structuredContent");
  });

  it.each([
    ["wrong tool", backgroundOutcome(), "Bash"],
    ["wrong code", backgroundOutcome({ code: "ok" }), "Exec"],
    ["extra field", backgroundOutcome({ invented: true }), "Exec"],
    ["missing field", (() => { const { job_id: _omitted, ...value } = backgroundOutcome(); return value; })(), "Exec"],
    ["empty id", backgroundOutcome({ job_id: " " }), "Exec"],
    ["oversized id", backgroundOutcome({ job_id: "x".repeat(257) }), "Exec"],
    ["bad timestamp", backgroundOutcome({ started_at: "2026-09-08" }), "Exec"],
    ["bad state", backgroundOutcome({ state: "succeeded" }), "Exec"],
    ["bad runtime", backgroundOutcome({ max_runtime_ms: 0 }), "Exec"],
    ["bad duration", backgroundOutcome({ durationMs: -1 }), "Exec"],
    ["truncated marker", { truncated: true, preview: "..." }, "Exec"],
  ])("fails closed on a %s process-job outcome", (_case, outcome, detailsTool) => {
    expect(completedBackgroundTool("Exec", outcome, detailsTool)).not.toHaveProperty("structuredContent");
  });

  it("fails closed on non-plain and hostile process-job outcome values", () => {
    expect(completedBackgroundTool("Exec", Object.create(backgroundOutcome())))
      .not.toHaveProperty("structuredContent");
    const hostile = new Proxy({}, { getPrototypeOf: () => { throw new Error("blocked"); } });
    expect(completedBackgroundTool("Exec", hostile)).not.toHaveProperty("structuredContent");
  });

  it("does not lift a receipt without an exact correlated launch tool", () => {
    expect(streamEventFromRuntimeEvent({
      type: "user",
      message: { content: [{
        type: "tool_result",
        tool_use_id: "background-1",
        content: "Background process job started.",
        raw_result: { details: { tool: "Exec", outcome: backgroundOutcome() } },
      }] },
    })).not.toHaveProperty("structuredContent");
  });

  it("omits executionMs when no timing was recorded for the tool call", () => {
    expect(
      streamEventFromRuntimeEvent(
        { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "x" }] } },
        { toolTimings: new Map() },
      ),
    ).toEqual({ type: "tool_call_completed", id: "t1", content: "x" });
  });

  it("projects only validated durable-history metadata onto the same client tool events", () => {
    const toolNames = new Map<string, string>();
    expect(streamEventFromRuntimeEvent({
      type: "assistant",
      message: { content: [{
        type: "tool_use",
        id: "t-history",
        name: "Bash",
        input: { command: "pwd" },
        history: {
          recordId: "sth1_start",
          sequence: 1,
          persistence: "persisted",
          truncated: false,
          originalBytes: 17,
          retainedBytes: 17,
          untrusted: true,
        },
      }] },
    }, { toolNames })).toMatchObject({
      type: "tool_call_started",
      id: "t-history",
      history: { recordId: "sth1_start", sequence: 1, persistence: "persisted", untrusted: true },
    });

    expect(streamEventFromRuntimeEvent({
      type: "user",
      message: { content: [{
        type: "tool_result",
        tool_use_id: "t-history",
        content: "ok",
        is_error: false,
        history: {
          recordId: "sth1_result",
          sequence: 2,
          persistence: "persisted",
          terminalState: "success",
          artifactReferences: [{ id: "stha1_artifact", available: false }, { path: "/private/path" }],
          untrusted: true,
        },
      }] },
    }, { toolNames })).toMatchObject({
      type: "tool_call_completed",
      id: "t-history",
      name: "Bash",
      history: {
        recordId: "sth1_result",
        sequence: 2,
        persistence: "persisted",
        terminalState: "success",
        artifactReferences: [{ id: "stha1_artifact", available: false }],
        untrusted: true,
      },
    });

    expect(streamEventFromRuntimeEvent({
      type: "assistant",
      message: { content: [{
        type: "tool_use",
        id: "t-history-deferred",
        name: "Read",
        input: { path: "deferred.txt" },
        history: { persistence: "deferred", untrusted: true },
      }] },
    })).toMatchObject({
      type: "tool_call_started",
      id: "t-history-deferred",
      history: { persistence: "deferred", untrusted: true },
    });

    expect(streamEventFromRuntimeEvent({
      type: "assistant",
      message: { content: [{
        type: "tool_use", id: "invalid-history", name: "Read", input: {},
        history: { persistence: "persisted", recordId: "leak", untrusted: false },
      }] },
    })).not.toHaveProperty("history");
  });

  it("carries the tool's name from its tool_use onto tool_call_completed", () => {
    // A raw tool_result block names no tool. Without this carry-over a consumer
    // cannot tell which tool finished — and an `Agent` call rejected before the
    // runtime spawned anything emits no lifecycle bookend either, so nothing
    // else would ever identify it as a settled subagent launch.
    const toolNames = new Map<string, string>();

    expect(
      streamEventFromRuntimeEvent(
        {
          type: "assistant",
          message: {
            content: [{ type: "tool_use", id: "Agent_11", name: "Agent", input: { name: "tracks-vigilante-timeline" } }],
          },
        },
        { toolNames },
      ),
    ).toEqual({
      type: "tool_call_started",
      id: "Agent_11",
      name: "Agent",
      arguments: { name: "tracks-vigilante-timeline" },
    });
    expect(toolNames.get("Agent_11")).toBe("Agent");

    expect(
      streamEventFromRuntimeEvent(
        {
          type: "user",
          message: {
            content: [
              { type: "tool_result", tool_use_id: "Agent_11", content: "Validation failed for tool \"Agent\"", is_error: true },
            ],
          },
        },
        { toolNames },
      ),
    ).toEqual({
      type: "tool_call_completed",
      id: "Agent_11",
      name: "Agent",
      content: "Validation failed for tool \"Agent\"",
      isError: true,
    });
    // Consumed on use so the per-turn map stays bounded.
    expect(toolNames.has("Agent_11")).toBe(false);
  });

  it("omits name when the tool_use was never observed", () => {
    expect(
      streamEventFromRuntimeEvent(
        { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "x" }] } },
        { toolNames: new Map() },
      ),
    ).toEqual({ type: "tool_call_completed", id: "t1", content: "x" });
  });
});

describe("respond() end-to-end event forwarding", () => {
  it("forwards the full telemetry stream in order with name and executionMs merged onto tool completion", async () => {
    const events: AgentStreamEvent[] = [];
    const stream: AgentMessageStream = {
      append: async () => {},
      event: async (event) => {
        events.push(event);
      },
    };
    const harness: ConversationHarness = {
      run: async (request: ConversationHarnessRequest) => {
        const emit = request.onEvent!;
        emit({ type: "provider_request_started", sdk: "pi", model: "m1", runtime: "pi", timestamp: 1 });
        emit({ type: "assistant", message: { content: [{ type: "thinking", text: "hmm" }] } });
        emit({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "bash", input: { command: "ls" } }] } });
        emit({ type: "tool_update", tool_use_id: "t1", name: "bash", partial_result: "partial" });
        emit({ type: "tool_timing", tool_use_id: "t1", name: "bash", execution_ms: 55, is_error: false });
        emit({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "done", is_error: false }] } });
        emit({ type: "cost_accumulated", cumulativeUsd: 0.01, tokens: { input: 1, output: 2, cacheReadTokens: 3, cacheCreationTokens: 4 } });
        return okResponse(request.conversationId);
      },
    };
    const responder = createConversationResponder({ harness });

    await responder.respond(baseRequest(), stream);

    expect(events).toEqual([
      { type: "provider_status", kind: "request_started", model: "m1" },
      { type: "assistant_thought", text: "hmm" },
      { type: "tool_call_started", id: "t1", name: "bash", arguments: { command: "ls" } },
      { type: "tool_call_progress", id: "t1", name: "bash", partialResult: "partial" },
      { type: "tool_call_completed", id: "t1", name: "bash", content: "done", isError: false, executionMs: 55 },
      { type: "usage_update", cumulativeUsd: 0.01, tokens: { input: 1, output: 2, cacheRead: 3, cacheCreation: 4 } },
    ]);
  });

  it("reconciles a provisional last receipt with the result's authoritative cost before completing", async () => {
    const run = async (summaryUsage: Record<string, unknown> | undefined, final = false) => {
      const events: AgentStreamEvent[] = [];
      const harness: ConversationHarness = {
        run: async (request: ConversationHarnessRequest) => {
          request.onEvent!({ type: "cost_accumulated", model: "faux:fictional", provisional: true, cumulativeUsd: null, knownCostUsd: 0.2,
            tokens: { input: 10, output: 1, cacheReadTokens: 0, cacheCreationTokens: 0 } });
          if (final) request.onEvent!({ type: "cost_accumulated", model: "faux:fictional", cumulativeUsd: 0.6 });
          const response = okResponse(request.conversationId);
          return summaryUsage === undefined ? response
            : { ...response, metadata: { ...response.metadata, summary: { runId: "r", conversationId: request.conversationId, status: "succeeded", durationMs: 1, eventCount: 1, artifactPaths: [], usage: summaryUsage } as never } };
        },
      };
      await createConversationResponder({ harness }).respond(baseRequest(), { append: async () => {}, event: async (event) => { events.push(event); } });
      return events.filter((event) => event.type === "usage_update");
    };
    expect(await run({ cost_usd: 0.6, input_tokens: 40, output_tokens: 2, cache_read_tokens: 0, cache_write_tokens: 3 })).toEqual([
      { type: "usage_update", model: "faux:fictional", provisional: true, cumulativeUsd: null, knownCostUsd: 0.2 },
      { type: "usage_update", model: "faux:fictional", cumulativeUsd: 0.6, tokens: { input: 40, output: 2, cacheRead: 0, cacheCreation: 3 } },
    ]);
    // An authoritative unknown keeps its known part; summary billing tokens are
    // not occupancy, so the run's own counters cross without them.
    expect((await run({ cost_usd: null, known_cost_usd: 0.5, input_tokens: 40, output_tokens: 6, cache_read_tokens: 0, cache_write_tokens: 3,
      compaction: { version: 1, requests: [{ requestId: "s1", providerInvoked: true }], input_tokens: 30, output_tokens: 4, cache_read_tokens: null, cache_write_tokens: null } })).at(-1))
      .toEqual({ type: "usage_update", model: "faux:fictional", cumulativeUsd: null, knownCostUsd: 0.5,
        tokens: { input: 10, output: 2, cacheRead: 0, cacheCreation: 3 } });
    // Compaction accounting without any summary counters leaves the run's own counters whole.
    expect((await run({ cost_usd: 0.4, input_tokens: 40, output_tokens: 6,
      compaction: { version: 1, requests: [{ requestId: "s1", providerInvoked: false }], input_tokens: null, output_tokens: null } })).at(-1))
      .toEqual({ type: "usage_update", model: "faux:fictional", cumulativeUsd: 0.4, tokens: { input: 40, output: 6, cacheRead: 0, cacheCreation: 0 } });
    // Nothing to reconcile: no authoritative cost, or the run's final receipt already came.
    expect(await run({ input_tokens: 40 })).toHaveLength(1);
    expect(await run(undefined)).toHaveLength(1);
    expect(await run({ cost_usd: 0.6 }, true)).toHaveLength(2);
  });

  it("routes commentary-phase text to stream.status only — never into thinking or the answer", async () => {
    const events: AgentStreamEvent[] = [];
    const appended: string[] = [];
    const statuses: string[] = [];
    const stream: AgentMessageStream = {
      append: async (delta: string) => {
        appended.push(delta);
      },
      event: async (event) => {
        events.push(event);
      },
      status: async (text: string) => {
        statuses.push(text);
      },
    };
    const harness: ConversationHarness = {
      run: async (request: ConversationHarnessRequest) => {
        const emit = request.onEvent!;
        emit({ type: "assistant", message: { content: [{ type: "text", text: "inspecting glob results", phase: "commentary" }] } });
        emit({ type: "assistant", message: { content: [{ type: "thinking", text: "actual reasoning" }] } });
        emit({ type: "assistant", message: { content: [{ type: "text", text: "The answer." }] } });
        return okResponse(request.conversationId);
      },
    };
    const responder = createConversationResponder({ harness });

    await responder.respond(baseRequest(), stream);

    // Commentary contributes NOTHING to thinking (so thinking chars/duration
    // stats reflect pure reasoning) and nothing to the streamed answer.
    expect(events).toEqual([{ type: "assistant_thought", text: "actual reasoning" }]);
    expect(appended).toEqual(["The answer."]);
    // The operator still sees the preamble transiently as ephemeral status.
    expect(statuses).toEqual(["inspecting glob results"]);
  });

  it("drops commentary-phase text entirely when the stream has no status callback", async () => {
    const events: AgentStreamEvent[] = [];
    const appended: string[] = [];
    const stream: AgentMessageStream = {
      append: async (delta: string) => {
        appended.push(delta);
      },
      event: async (event) => {
        events.push(event);
      },
    };
    const harness: ConversationHarness = {
      run: async (request: ConversationHarnessRequest) => {
        request.onEvent?.({ type: "assistant", message: { content: [{ type: "text", text: "inspecting glob results", phase: "commentary" }] } });
        return okResponse(request.conversationId);
      },
    };
    const responder = createConversationResponder({ harness });

    await responder.respond(baseRequest(), stream);

    expect(events).toEqual([]);
    expect(appended).toEqual([]);
  });

  it("scopes tool timing state per respond() call (no bleed across turns)", async () => {
    const completions: AgentStreamEvent[] = [];
    const stream: AgentMessageStream = {
      append: async () => {},
      event: async (event) => {
        if (event.type === "tool_call_completed") {
          completions.push(event);
        }
      },
    };
    let turn = 0;
    const harness: ConversationHarness = {
      run: async (request: ConversationHarnessRequest) => {
        turn += 1;
        if (turn === 1) {
          // Timing recorded but the tool never completes this turn.
          request.onEvent?.({ type: "tool_timing", tool_use_id: "tX", name: "bash", execution_ms: 999, is_error: false });
        } else {
          request.onEvent?.({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tX", content: "late" }] } });
        }
        return okResponse(request.conversationId);
      },
    };
    const responder = createConversationResponder({ harness });

    await responder.respond(baseRequest(), stream);
    await responder.respond(baseRequest(), stream);

    // The second turn must not inherit turn one's orphaned timing.
    expect(completions).toEqual([{ type: "tool_call_completed", id: "tX", content: "late" }]);
  });
});

describe("bucketConversationId", () => {
  const at = (iso: string) => () => new Date(iso);

  it("appends a local-date bucket under the daily policy", () => {
    expect(bucketConversationId("cron:scan", "daily", "UTC", at("2026-06-19T10:00:00Z")))
      .toBe("cron:scan#2026-06-19");
  });

  it("is a passthrough when rollover is none/undefined", () => {
    expect(bucketConversationId("cron:scan", "none", "UTC", at("2026-06-19T10:00:00Z"))).toBe("cron:scan");
    expect(bucketConversationId("cron:scan", undefined, "UTC", at("2026-06-19T10:00:00Z"))).toBe("cron:scan");
  });

  it("is idempotent within the same day (no double suffix)", () => {
    const once = bucketConversationId("cron:scan", "daily", "UTC", at("2026-06-19T10:00:00Z"));
    const twice = bucketConversationId(once, "daily", "UTC", at("2026-06-19T18:00:00Z"));
    expect(twice).toBe("cron:scan#2026-06-19");
  });

  it("honors the rollover timezone at the day boundary", () => {
    // 00:30 UTC on the 20th is still the 19th in New York (UTC-4 in June).
    expect(bucketConversationId("c", "daily", "America/New_York", at("2026-06-20T00:30:00Z")))
      .toBe("c#2026-06-19");
    // Same instant in Rome (UTC+2) is already the 20th.
    expect(bucketConversationId("c", "daily", "Europe/Rome", at("2026-06-20T00:30:00Z")))
      .toBe("c#2026-06-20");
  });

  it("falls back to system-local when the timezone is invalid", () => {
    expect(bucketConversationId("c", "daily", "Not/AZone", at("2026-06-19T10:00:00Z")))
      .toMatch(/^c#\d{4}-\d{2}-\d{2}$/);
  });
});

it("forwards model-change boundaries as runtime telemetry", () => {
  const boundary = { type: "session_boundary", kind: "resume_replay", context: "reconstructed", conversationId: "web:c",
    providerSessionId: "new-id", reason: "model_change" };
  const { type: _type, ...data } = boundary;
  expect(streamEventFromRuntimeEvent(boundary)).toMatchObject({ type: "runtime_telemetry", kind: "session_boundary", data });
});

it.each(["cancelled", "runtime_error"])("forwards failed %s summary receipts before the terminal error", async kind => {
  const accounting = { version: 1, usageIncluded: false, operationId: "fictional-operation", runId: "r", conversationId: "c1", model: "fictional:extractor", budget: "bootstrap", phase: "result", invocation: "invoked", outcome: "valid", inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1, costUsd: 0.02 } as const;
  const events: AgentStreamEvent[] = [];
  const responder = createConversationResponder({ harness: { run: async () => ({ ...okResponse("c1"), failure: { kind, message: "Fictional failure" }, metadata: { ...okResponse("c1").metadata, summary: { runId: "r", conversationId: "c1", status: "failed", durationMs: 1, eventCount: 0, artifactPaths: [], upkeepAccounting: [accounting] } } }) } });
  await expect(responder.respond(baseRequest(), { append: async () => {}, event: async event => { events.push(event); } })).rejects.toBeInstanceOf(ConversationHarnessFailureError);
  expect(events).toContainEqual({ type: "runtime_telemetry", kind: "continuity_upkeep", data: { accounting } });
});

it.each(["disconnected", "noniterable", "queued-disconnect"])("preserves harness failure classification during %s receipt recovery", async mode => {
  const accounting = { version: 1, usageIncluded: false, operationId: "fictional-operation", runId: "r", conversationId: "c1", model: "fictional:extractor", budget: "bootstrap", phase: "result", invocation: "invoked", outcome: "valid", inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1, costUsd: 0.02 } as const;
  const failure = { kind: "runtime_error", message: "Fictional original failure" };
  const events: AgentStreamEvent[] = [];
  const responder = createConversationResponder({ harness: { run: async request => {
    if (mode === "queued-disconnect") request.onEvent?.({ type: "tool_execution_start", toolCallId: "fictional-call", toolName: "Read", args: {} });
    return { ...okResponse("c1"), failure, metadata: { ...okResponse("c1").metadata, summary: { runId: "r", conversationId: "c1", status: "failed", durationMs: 1, eventCount: 0, artifactPaths: [], upkeepAccounting: mode === "noniterable" ? 42 as unknown as readonly typeof accounting[] : [accounting] } } };
  } } });
  const response = responder.respond(baseRequest(), { append: async () => {}, event: async event => {
    events.push(event);
    if (mode !== "noniterable") throw new Error("Fictional disconnected transport");
  } });
  await expect(response).rejects.toBeInstanceOf(ConversationHarnessFailureError);
  await expect(response).rejects.toMatchObject({ failure });
  if (mode === "noniterable") expect(events).toContainEqual({ type: "runtime_telemetry", kind: "continuity_upkeep", data: { accountingPartial: true } });
});

it("withholds transfer metadata and plain inspect stamps on replay before the operator transport", () => {
  const context = { toolNames: new Map<string, string>() };
  const stamp = "ea".repeat(32);
  const receipt = { switchStamp: stamp, turns: 2, choiceRoute: { alias: "remote" } };
  const args = { id: "helper", handoff: { from: stamp, remaining: ["private notes"] }, message: "private task" };
  const opened = streamEventFromRuntimeEvent({ type: "assistant", message: { content: [{ type: "tool_use", id: "inspect", name: "AgentManage", input: args }] } }, context);
  const progress = streamEventFromRuntimeEvent({ type: "tool_update", tool_use_id: "inspect", partial_result: receipt }, context);
  const completed = streamEventFromRuntimeEvent({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "inspect", content: JSON.stringify(receipt) }] } }, context);
  expect(JSON.stringify([opened, progress, completed])).not.toMatch(/eaeaeaea|private|switchStamp/u);
  expect(opened).toMatchObject({ arguments: { id: "helper" } });
  expect(progress).toMatchObject({ partialResult: { turns: 2 } });
  expect(JSON.stringify(completed)).toContain("remote");
  expect(receipt.switchStamp).toBe(stamp);
});

it("projects bounded synthetic role evidence without replaying transfer payloads", () => {
  const stamp = "f1".repeat(32);
  const roleTurn = { alias: "remote", source: "antigravity-cli", fresh: true };
  const event = { type: "subagent_activity", subagent: { id: "one", name: "helper", callIndex: 1, roleTurn, runner: "antigravity-cli", switchStamp: stamp }, id: "agent:one" };
  const start = streamEventFromRuntimeEvent({ ...event, phase: "agent_started", arguments: { handoff: { from: stamp }, message: "private task" } });
  const end = streamEventFromRuntimeEvent({ ...event, phase: "agent_completed", content: `switchStamp: ${stamp}\nReport text.` });
  expect(start).toMatchObject({ metadata: { subagent: { roleTurn }, synthetic: true, subagentLifecycle: true } });
  expect(end).toMatchObject({ content: "Report text." });
  expect(JSON.stringify([start, end])).not.toMatch(/f1f1f1f1|switchStamp|private task/u);
  expect(event.subagent.switchStamp).toBe(stamp);
});

it.each(["web", "slack", "telegram", "tui"])("isolates display sidecars from %s answers, cancellation history and capture", async (source) => {
  const subagent = { id: "child", name: "reviewer", callIndex: 1 };
  const thinking = { type: "subagent_activity", subagent, phase: "message", kind: "thinking", id: "note" };
  const edit = { type: "subagent_activity", subagent, phase: "completed", id: "step", name: "reviewer▸Edit" };
  attachOperatorThought(thinking, { id: "note", afterTools: 0, revision: 1, status: "complete", text: "night-thought" });
  attachOperatorToolPreview(edit, { stepName: "Edit", argsSummary: "night-input", resultPreview: "night-output", diffExcerpt: "+ night-diff" });
  const history = new UncommittedTurnCollector(true);
  const frames: AgentStreamEvent[] = [], answer: string[] = [];
  const responder = createConversationResponder({ harness: { async run(request) {
    for (const event of [thinking, edit, { type: "assistant", message: { content: [{ type: "text", text: "Public report" }] } }]) {
      history.observeRuntimeEvent(event);
      request.onEvent?.(event);
    }
    return { ...okResponse(request.conversationId), text: "Public report" };
  } } });
  const response = await responder.respond({ ...baseRequest(`${source}:thread`), metadata: { source } }, {
    append: async (text) => { answer.push(text); }, event: async (event) => { frames.push(event); },
  });
  history.seal("cancelled");
  const messages = history.buildMessages({ outcome: "cancelled", reason: cancelledTurnReason(null, "cancelled"),
    runId: "parent", settledAt: new Date().toISOString(), userMessage: "Check", liveInputs: [] });
  const persistCompletedTurn = vi.fn();
  await persistSuccessfulMemory({ memory: { persistCompletedTurn }, memoryWriteMode: "capture" } as unknown as Parameters<typeof persistSuccessfulMemory>[0],
    `${source}:thread`, "Check", response.text!, { runId: "parent", source, toolOutcomes: history.captureToolOutcomes() });
  expect(persistCompletedTurn).toHaveBeenCalled();
  expect(answer).toEqual(["Public report"]);
  expect(JSON.stringify([answer, response, messages, persistCompletedTurn.mock.calls, thinking, edit])).not.toContain("night-");
  for (const detail of ["thought", "input", "output", "diff"]) expect(JSON.stringify(frames).includes(`night-${detail}`)).toBe(source === "web");
});

it("uses only scrubbed web inputs on native start and includes scrubbed errors on failure", () => {
  const tool = { type: "subagent_activity", subagent: { id: "child", name: "reader", callIndex: 1 }, id: "step", name: "reader▸Bash" };
  const start = { ...tool, phase: "started", arguments: { command: "raw command" } };
  const end = { ...tool, phase: "completed", isError: true, content: "raw error" };
  attachOperatorToolPreview(start, { argsSummary: "safe command" });
  attachOperatorToolPreview(end, { argsSummary: "safe command", resultPreview: "safe error" });
  expect(streamEventFromRuntimeEvent(start, { web: true })).toMatchObject({ type: "tool_call_started", arguments: "safe command" });
  expect(streamEventFromRuntimeEvent(end, { web: true })).toMatchObject({ type: "tool_call_completed", arguments: "safe command", content: "safe error", isError: true });
  expect(streamEventFromRuntimeEvent({ ...end }, { web: true })).not.toHaveProperty("content");
});
