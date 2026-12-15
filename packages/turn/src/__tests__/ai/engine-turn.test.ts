// Pi-native AgentHarness bridge integration.
//
// Drives generateEngineTurnResponse end-to-end through pi-ai's own `fauxProvider`:
// a real provider is added to a `Models` collection, so the REAL AgentHarness +
// REAL `streamSimple` dispatch run with scripted assistant responses and no
// network/API key. This exercises the production harness path while keeping the
// provider deterministic.
//
// pi 0.80 drives model requests through `Models`, so the bridge is handed both
// the faux Model (via the `piResolvedModel` seam) and the faux `Models`
// collection (via `piResolvedModels`) — the faux provider is not in pi's
// builtin catalog, so it can only be reached through an explicit collection.
//
// The native bridge must return the SAME unified result shape and emit the
// SAME normalized runtime events as the legacy pi-sdk bridge.

import type { Model, TranscriptContext, SimpleStreamOptions } from "@earendil-works/pi-ai";
type Warning = { warning_kind?: string; reason?: string; outcome?: string };
type EventPart = { type: string; content: string; text?: string; thinking?: string; id?: string; name?: string; input?: Record<string, unknown>; file_change?: unknown; raw_result?: { details: { raw: unknown } }; tool_use_id?: string; is_error?: boolean };
type TestEvent = { type: string; warning_kind?: string; reason?: string; outcome?: string; message?: { content?: EventPart[] }; [key: string]: unknown };
type NativeEvent = { type: string; lane?: string; runId?: string | undefined; entryId?: string; message?: { role: string; content?: unknown[] }; [key: string]: unknown };
import type { RuntimeSandbox } from "../../agent/sandbox-seam.js";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxThinking,
  fauxToolCall,
  getCurrentTools,
} from "@earendil-works/pi-ai";
import { JsonlSessionRepo, MemorySessionRepo } from "../../engine/session-store.js";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDynamicCredentialStore,
  generateEngineTurnResponse,
  resolvePiToolExecutionMode,
  splitPromptMessages,
} from "../../execution/pi/run.js";
import { createHarnessAdapter } from "../../execution/pi/driver-adapter.js";
import * as engineAdapter from "../../execution/pi/driver-adapter.js";
import { createPiSessionAdapter } from "../../engine/session-adapter.js";
import { readTurnEvidence } from "../../engine/turn-evidence.js";
import { ENGINE_CONTEXT } from "@mono-agent/turn/engine";
import { failureKindForPiError, withSubagentUsage } from "../../execution/pi/result-builder.js";
import {
  createLiveInputPromptEpoch,
  startLiveInput,
} from "../../execution/pi/turn-runner.js";
import { APP_REPLY_PRESENTATION } from "../../tools/mcp/reply-presentation.js";
import { receiptParts } from "../../telemetry/compaction-usage.js";
import { createToolContext } from "../../tools/shared/tool-context.js";
import { getPiBuiltinTools } from "../../tools/pi-tools.js";
import { recoverDurableNativeSession, resolveDurableNativeSessionRepo } from "../../engine/session-lifecycle.js";
import { repairInterruptedSession } from "../../engine/interruption.js";
import { disposeProviderSession, refreshProviderSession, syncProviderSession } from "../../runtime/session-fanout.js";

const FAUX_MODEL = { api: "faux", provider: "faux", id: "faux-model" };

describe("pi-native live input", () => {
  it("acknowledges only after the exact entry is consumed by the owned prompt operation", async () => {
    let subscriber!: (event: NativeEvent) => void;
    const acknowledge = vi.fn<(receipt: { providerEntryId: string }) => void>();
    const accepted = vi.fn();
    const reject = vi.fn();
    const uncertain = vi.fn();
    const steer = vi.fn<(text: string) => Promise<string>>(async () => "entry-1");
    const warnings: Warning[] = [];
    const liveInput = (async function* () {
      yield { body: "Use the new limit", id: "input-1", accepted, acknowledge, uncertain, reject };
    })();
    const harness = {
      steer,
      cancelQueued: vi.fn(async () => ({ kind: "already_consumed" })),
      subscribe(handler: (event: NativeEvent) => void) { subscriber = handler; return vi.fn(); },
    };
    const promptEpoch = createLiveInputPromptEpoch({ harness, onEvent: (event: TestEvent) => warnings.push(event) });
    const consumer = startLiveInput({
      harness,
      options: { liveInput },
      onEvent: (event: TestEvent) => warnings.push(event),
      promptEpoch,
    });

    await vi.waitFor(() => expect(steer).toHaveBeenCalledTimes(1));
    subscriber({ type: "run_start", lane: "main", runId: "run-1" });
    subscriber({
      type: "message_end",
      lane: "main",
      runId: "run-1",
      entryId: "entry-1",
      message: { role: "user" },
    });
    expect(acknowledge).not.toHaveBeenCalled();
    promptEpoch.finish("run-1");
    await consumer.stop();
    expect(steer.mock.calls[0]?.[0]).toContain("Use the new limit");
    expect(accepted).toHaveBeenCalledWith({ providerEntryId: "entry-1" });
    expect(acknowledge).toHaveBeenCalledTimes(1);
    expect(acknowledge).toHaveBeenCalledWith({ providerEntryId: "entry-1", providerRunId: "run-1" });
    expect(uncertain).not.toHaveBeenCalled();
    expect(reject).not.toHaveBeenCalled();
    expect(warnings).toEqual([]);
  });

  it.each([
    [["process_job"], true],
    [["process_job", "user"], false],
    [["process_job", undefined], false],
  ])("requires every consumed input to be a known process-job wake (%j)", (kinds, eligible) => {
    let subscriber!: (event: NativeEvent) => void;
    const epoch = createLiveInputPromptEpoch({ harness: { subscribe(handler: (event: NativeEvent) => void) { subscriber = handler; } }, onEvent: () => {} });
    epoch.confirm("owned-run");
    subscriber({ type: "run_start", lane: "main", runId: "owned-run" });
    kinds.forEach((kind, index) => {
      const entryId = `entry-${index}`;
      epoch.register(entryId, { id: `input-${index}`, kind });
      subscriber({ type: "message_end", lane: "main", runId: "owned-run", entryId, message: { role: "user" } });
    });
    expect(epoch.silenceEligible()).toBe(eligible);
    expect(epoch.consumedInputIds()).toHaveLength(kinds.length);
    subscriber({ type: "run_start", lane: "main", runId: "another-run" });
    expect(epoch.silenceEligible()).toBe(false);
    expect(epoch.silenceRefusalReason()).toBe("live_input_uncertain");
    expect(epoch.consumedInputIds()).toBeNull();
    epoch.close();
  });

  // Regression: with the operation only confirmed by finish() at the end of the
  // run, every steer Pi consumed mid-run stayed "Steering current run…" until
  // the whole run settled and was acknowledged in one batch at the end.
  it("acknowledges mid-run once the admitted operation is confirmed before run_start", () => {
    let subscriber!: (event: NativeEvent) => void;
    const acknowledge = vi.fn<(receipt: { providerEntryId: string }) => void>();
    const uncertain = vi.fn();
    const warnings: Warning[] = [];
    const harness = { subscribe(handler: (event: NativeEvent) => void) { subscriber = handler; return vi.fn(); } };
    const epoch = createLiveInputPromptEpoch({ harness, onEvent: (event: TestEvent) => warnings.push(event) });

    epoch.confirm("run-1");
    subscriber({ type: "run_start", lane: "main", runId: "run-1" });
    epoch.register("entry-1", { acknowledge, uncertain });
    expect(acknowledge).not.toHaveBeenCalled();
    subscriber({ type: "message_end", lane: "main", runId: "run-1", entryId: "entry-1", message: { role: "user" } });

    expect(acknowledge).toHaveBeenCalledTimes(1);
    expect(acknowledge).toHaveBeenCalledWith({ providerEntryId: "entry-1", providerRunId: "run-1" });

    // A second steer later in the same run settles on its own evidence too.
    const acknowledgeLater = vi.fn();
    epoch.register("entry-2", { acknowledge: acknowledgeLater, uncertain });
    subscriber({ type: "message_end", lane: "main", runId: "run-1", entryId: "entry-2", message: { role: "user" } });
    expect(acknowledgeLater).toHaveBeenCalledWith({ providerEntryId: "entry-2", providerRunId: "run-1" });

    epoch.finish("run-1");
    expect(acknowledge).toHaveBeenCalledTimes(1);
    expect(acknowledgeLater).toHaveBeenCalledTimes(1);
    expect(uncertain).not.toHaveBeenCalled();
    expect(warnings).toEqual([]);
  });

  it("acknowledges mid-run when confirm arrives after run_start", () => {
    let subscriber!: (event: NativeEvent) => void;
    const acknowledge = vi.fn<(receipt: { providerEntryId: string }) => void>();
    const uncertain = vi.fn();
    const harness = { subscribe(handler: (event: NativeEvent) => void) { subscriber = handler; return vi.fn(); } };
    const epoch = createLiveInputPromptEpoch({ harness, onEvent: vi.fn() });

    subscriber({ type: "run_start", lane: "main", runId: "run-1" });
    epoch.register("entry-1", { acknowledge, uncertain });
    subscriber({ type: "message_end", lane: "main", runId: "run-1", entryId: "entry-1", message: { role: "user" } });
    expect(acknowledge).not.toHaveBeenCalled();
    epoch.confirm("run-1");

    expect(acknowledge).toHaveBeenCalledWith({ providerEntryId: "entry-1", providerRunId: "run-1" });
    expect(uncertain).not.toHaveBeenCalled();
  });

  it("invalidates when the admitted operation does not match the observed run", () => {
    let subscriber!: (event: NativeEvent) => void;
    const warnings: Warning[] = [];
    const harness = { subscribe(handler: (event: NativeEvent) => void) { subscriber = handler; return vi.fn(); } };

    const early = createLiveInputPromptEpoch({ harness, onEvent: (event: TestEvent) => warnings.push(event) });
    const earlyMessage = { acknowledge: vi.fn(), uncertain: vi.fn() };
    early.register("entry", earlyMessage);
    early.confirm("op-admitted");
    subscriber({ type: "run_start", lane: "main", runId: "run-other" });
    subscriber({ type: "message_end", lane: "main", runId: "run-other", entryId: "entry", message: { role: "user" } });
    early.finish("run-other");
    expect(earlyMessage.acknowledge).not.toHaveBeenCalled();
    expect(earlyMessage.uncertain).toHaveBeenCalledTimes(1);

    const late = createLiveInputPromptEpoch({ harness, onEvent: (event: TestEvent) => warnings.push(event) });
    const lateMessage = { acknowledge: vi.fn(), uncertain: vi.fn() };
    late.register("entry", lateMessage);
    subscriber({ type: "run_start", lane: "main", runId: "run-other" });
    late.confirm("op-admitted");
    subscriber({ type: "message_end", lane: "main", runId: "run-other", entryId: "entry", message: { role: "user" } });
    late.finish("run-other");
    expect(lateMessage.acknowledge).not.toHaveBeenCalled();
    expect(lateMessage.uncertain).toHaveBeenCalledTimes(1);

    expect(warnings.filter((event: Warning) => event.warning_kind === "live_input_correlation_invalid"
      && event.reason === "operation_mismatch")).toHaveLength(2);
  });

  it("keeps stop pending for unresolved steer then proves cancellation before safe rejection", async () => {
    let resolveSteer!: (id: string) => void;
    const steer = vi.fn(() => new Promise<string>((resolve) => { resolveSteer = resolve; }));
    const reject = vi.fn();
    const uncertain = vi.fn();
    const accepted = vi.fn();
    const consumer = startLiveInput({
      harness: { steer, cancelQueued: vi.fn(async () => ({ kind: "cancelled" })) },
      options: { liveInput: (async function* () { yield { body: "guide", accepted, reject, uncertain }; })() },
      onEvent: vi.fn(),
    });
    await vi.waitFor(() => expect(steer).toHaveBeenCalledTimes(1));
    let stopped = false;
    const stopping = consumer.stop().then(() => { stopped = true; });
    await Promise.resolve();
    expect(stopped).toBe(false);
    resolveSteer("entry-late");
    await stopping;
    expect(accepted).toHaveBeenCalledWith({ providerEntryId: "entry-late" });
    expect(reject).toHaveBeenCalledWith({ code: "native_queue_removed" });
    expect(uncertain).not.toHaveBeenCalled();
  });

  it.each(["already_consumed", "not_found"])(
    "settles %s without matching operation evidence as uncertain",
    async (kind) => {
      const uncertain = vi.fn();
      const steer = vi.fn(async () => "entry");
      const consumer = startLiveInput({
        harness: {
          steer,
          cancelQueued: vi.fn(async () => ({ kind })),
        },
        options: { liveInput: (async function* () { yield { body: "guide", uncertain }; })() },
        onEvent: vi.fn(),
      });
      await vi.waitFor(() => expect(steer).toHaveBeenCalledTimes(1));
      await consumer.stop();
      expect(uncertain).toHaveBeenCalledWith({
        reason: "delivery_uncertain",
        providerEntryId: "entry",
      });
    },
  );

  it("makes mismatched, runless, stale, and non-user events unable to prove consumption", async () => {
    let subscriber!: (event: NativeEvent) => void;
    const acknowledge = vi.fn<(receipt: { providerEntryId: string }) => void>();
    const uncertain = vi.fn();
    const harness = { subscribe(handler: (event: NativeEvent) => void) { subscriber = handler; return vi.fn(); } };
    const epoch = createLiveInputPromptEpoch({ harness, onEvent: vi.fn() });
    const message = { acknowledge, uncertain };
    epoch.register("entry", message);
    subscriber({ type: "message_end", lane: "main", runId: "run", entryId: "entry", message: { role: "user" } });
    subscriber({ type: "run_start", lane: "other", runId: "run" });
    subscriber({ type: "run_start", lane: "main", runId: "run" });
    subscriber({ type: "message_end", lane: "main", entryId: "entry", message: { role: "user" } });
    subscriber({ type: "message_end", lane: "main", runId: "run", entryId: "wrong", message: { role: "user" } });
    subscriber({ type: "message_end", lane: "main", runId: "run", entryId: "entry", message: { role: "assistant" } });
    subscriber({ type: "run_end", lane: "main", runId: "run" });
    subscriber({ type: "message_end", lane: "main", runId: "run", entryId: "entry", message: { role: "user" } });
    epoch.finish("wrong-operation");
    expect(acknowledge).not.toHaveBeenCalled();
    expect(uncertain).toHaveBeenCalledTimes(1);
  });

  it("buffers owned message evidence until steer resolves its entry id", () => {
    let subscriber!: (event: NativeEvent) => void;
    const acknowledge = vi.fn<(receipt: { providerEntryId: string }) => void>();
    const uncertain = vi.fn();
    const harness = { subscribe(handler: (event: NativeEvent) => void) { subscriber = handler; return vi.fn(); } };
    const epoch = createLiveInputPromptEpoch({ harness, onEvent: vi.fn() });

    subscriber({ type: "run_start", lane: "main", runId: "run" });
    subscriber({
      type: "message_end",
      lane: "main",
      runId: "run",
      entryId: "entry-late-register",
      message: { role: "user" },
    });
    epoch.finish("run");
    epoch.register("entry-late-register", { acknowledge, uncertain });

    expect(acknowledge).toHaveBeenCalledWith({
      providerEntryId: "entry-late-register",
      providerRunId: "run",
    });
    expect(uncertain).not.toHaveBeenCalled();
  });

  it("keeps exact duplicate evidence idempotent when the unique-event buffer is full", () => {
    let subscriber!: (event: NativeEvent) => void;
    const acknowledge = vi.fn<(receipt: { providerEntryId: string }) => void>();
    const uncertain = vi.fn();
    const warnings: Warning[] = [];
    const harness = { subscribe(handler: (event: NativeEvent) => void) { subscriber = handler; return vi.fn(); } };
    const epoch = createLiveInputPromptEpoch({ harness, onEvent: (event: TestEvent) => warnings.push(event) });
    epoch.register("entry-100", { acknowledge, uncertain });
    subscriber({ type: "run_start", lane: "main", runId: "run" });
    for (let index = 0; index <= 100; index += 1) {
      subscriber({
        type: "message_end",
        lane: "main",
        runId: "run",
        entryId: `entry-${index}`,
        message: { role: "user" },
      });
    }
    subscriber({
      type: "message_end",
      lane: "main",
      runId: "run",
      entryId: "entry-100",
      message: { role: "user" },
    });
    epoch.finish("run");

    expect(acknowledge).toHaveBeenCalledTimes(1);
    expect(uncertain).not.toHaveBeenCalled();
    expect(warnings).toEqual([]);
  });

  it("still invalidates a genuinely new evidence tuple beyond capacity", () => {
    let subscriber!: (event: NativeEvent) => void;
    const acknowledge = vi.fn<(receipt: { providerEntryId: string }) => void>();
    const uncertain = vi.fn();
    const warnings: Warning[] = [];
    const harness = { subscribe(handler: (event: NativeEvent) => void) { subscriber = handler; return vi.fn(); } };
    const epoch = createLiveInputPromptEpoch({ harness, onEvent: (event: TestEvent) => warnings.push(event) });
    epoch.register("entry-100", { acknowledge, uncertain });
    subscriber({ type: "run_start", lane: "main", runId: "run" });
    for (let index = 0; index <= 101; index += 1) {
      subscriber({
        type: "message_end",
        lane: "main",
        runId: "run",
        entryId: `entry-${index}`,
        message: { role: "user" },
      });
    }
    epoch.finish("run");

    expect(acknowledge).not.toHaveBeenCalled();
    expect(uncertain).toHaveBeenCalledTimes(1);
    expect(warnings).toContainEqual(expect.objectContaining({
      warning_kind: "live_input_correlation_invalid",
      reason: "event_buffer_overflow",
    }));
  });

  it("invalidates correlation on a second distinct main-lane run_start", () => {
    let subscriber!: (event: NativeEvent) => void;
    const acknowledge = vi.fn<(receipt: { providerEntryId: string }) => void>();
    const uncertain = vi.fn();
    const warnings: Warning[] = [];
    const harness = { subscribe(handler: (event: NativeEvent) => void) { subscriber = handler; return vi.fn(); } };
    const epoch = createLiveInputPromptEpoch({ harness, onEvent: (event: TestEvent) => warnings.push(event) });
    epoch.register("entry", { acknowledge, uncertain });

    subscriber({ type: "run_start", lane: "main", runId: "run-one" });
    subscriber({ type: "run_start", lane: "main", runId: "run-one" });
    subscriber({ type: "run_start", lane: "main", runId: "run-two" });
    subscriber({
      type: "message_end",
      lane: "main",
      runId: "run-one",
      entryId: "entry",
      message: { role: "user" },
    });
    epoch.finish("run-one");

    expect(acknowledge).not.toHaveBeenCalled();
    expect(uncertain).toHaveBeenCalledWith({
      reason: "delivery_uncertain",
      providerEntryId: "entry",
      providerRunId: "run-one",
    });
    expect(warnings).toContainEqual(expect.objectContaining({
      type: "runtime_warning",
      warning_kind: "live_input_correlation_invalid",
      reason: "multiple_run_start",
    }));
  });

  it.each(["stop", "abort", "late"])("releases an unsteered next() result exactly once on %s", async timing => {
    const controller = new AbortController();
    const steer = vi.fn(), reject = vi.fn(), accepted = vi.fn();
    const read = Promise.withResolvers<IteratorResult<{ body: string }>>();
    const message = { body: "Fictional guidance", reject, accepted };
    const consumer = startLiveInput({
      harness: { steer },
      options: { liveInput: { next: () => read.promise }, abortSignal: controller.signal },
      onEvent: vi.fn(),
    });
    if (timing === "late") await consumer.stop();
    read.resolve({ done: false, value: message });
    if (timing === "abort") {
      controller.abort();
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(reject).toHaveBeenCalledOnce();
    }
    if (timing === "stop") await Promise.resolve(); // Read resolved, but steering hasn't started.
    await consumer.stop();
    expect(steer).not.toHaveBeenCalled();
    expect(accepted).not.toHaveBeenCalled();
    expect(reject).toHaveBeenCalledOnce();
  });

  it("stops without waiting for a third-party iterator return that never settles", async () => {
    const iterator = {
      next: vi.fn(() => new Promise(() => {})),
      return: vi.fn(() => new Promise(() => {})),
    };
    const consumer = startLiveInput({
      harness: { steer: vi.fn() },
      options: { liveInput: { [Symbol.asyncIterator]: () => iterator } },
      onEvent: vi.fn(),
    });

    await vi.waitFor(() => expect(iterator.next).toHaveBeenCalledTimes(1));
    await expect(consumer.stop()).resolves.toBeUndefined();
    expect(iterator.return).toHaveBeenCalledTimes(1);
  });
});

describe("resolvePiToolExecutionMode", () => {
  it("defaults to safe parallelism and accepts both current modes", () => {
    expect(resolvePiToolExecutionMode({})).toEqual({ mode: "safe-parallel", warnings: [] });
    expect(resolvePiToolExecutionMode({ piToolExecutionMode: "sequential" }))
      .toEqual({ mode: "sequential", warnings: [] });
    expect(resolvePiToolExecutionMode({ piToolExecutionMode: "safe-parallel" }))
      .toEqual({ mode: "safe-parallel", warnings: [] });
  });

  it.each(["one-at-a-time", "all", "invalid", null, undefined])("rejects retired presence %s even with the new key", (value) => {
    for (const piToolExecutionMode of [undefined, "safe-parallel", "sequential", "invalid"]) {
      expect(() => resolvePiToolExecutionMode({ piToolParallelismMode: value, piToolExecutionMode }))
        .toThrow("piToolParallelismMode was renamed to piToolExecutionMode");
    }
  });

  it("does not treat an inherited old field as a supplied option", () => {
    expect(resolvePiToolExecutionMode(Object.create({ piToolParallelismMode: "all" })))
      .toEqual({ mode: "safe-parallel", warnings: [] });
  });

  it("warns and falls back for an invalid current mode", () => {
    expect(resolvePiToolExecutionMode({ piToolExecutionMode: "race-everything" })).toMatchObject({
      mode: "safe-parallel",
      warnings: [expect.objectContaining({ warning_kind: "invalid_pi_tool_execution_mode" })],
    });
  });
});

describe("splitPromptMessages (pi-native multimodal preservation)", () => {
  it("preserves text + image parts of the final user turn (no JSON stringification)", () => {
    const { priorMessages, promptText, promptImages } = splitPromptMessages(
      [
        {
          role: "user",
          content: [
            { type: "text", text: "describe this" },
            { type: "image", data: "BASE64DATA", mimeType: "image/png" },
          ],
        },
      ],
      FAUX_MODEL,
    );
    expect(priorMessages).toEqual([]);
    expect(promptText).toBe("describe this");
    expect(promptImages).toEqual([{ type: "image", data: "BASE64DATA", mimeType: "image/png" }]);
  });

  it("keeps prior-turn structure (image blocks) via toAgentMessages instead of stringifying", () => {
    const { priorMessages, promptText, promptImages } = splitPromptMessages(
      [
        { role: "user", content: [{ type: "text", text: "hi" }, { type: "image", data: "X", mimeType: "image/jpeg" }] },
        { role: "assistant", content: "ok" },
        { role: "user", content: "follow up" },
      ],
      FAUX_MODEL,
    );
    expect(promptText).toBe("follow up");
    expect(promptImages).toEqual([]);
    const priorUser = priorMessages.find((message) => message.role === "user");
    expect(Array.isArray(priorUser.content)).toBe(true);
    expect(priorUser.content).toContainEqual({ type: "image", data: "X", mimeType: "image/jpeg" });
  });

  it("handles a plain string final turn", () => {
    const { promptText, promptImages } = splitPromptMessages([{ role: "user", content: "just text" }], FAUX_MODEL);
    expect(promptText).toBe("just text");
    expect(promptImages).toEqual([]);
  });
});

// pi 0.80 resolves request auth through a Models CredentialStore instead of the
// removed harness getApiKeyAndHeaders hook. These assert the bridge's per-run
// key-resolution contract survived the migration: apiKeys map wins, else the
// host resolvePiApiKey callback, and a callback failure emits a pi_auth_failed
// runtime warning and proceeds keyless (never throwing a hard auth error).
describe("createDynamicCredentialStore (pi 0.80 auth contract)", () => {
  it("returns the apiKeys map entry as an api_key credential without consulting the callback", async () => {
    let called = false;
    const store = createDynamicCredentialStore(
      new Map([["anthropic", "map-key"]]),
      async () => { called = true; return "callback-key"; },
      [],
    );
    expect(await store.read("anthropic")).toEqual({ type: "api_key", key: "map-key" });
    expect(called).toBe(false);
  });

  it("falls back to resolvePiApiKey when the map has no entry", async () => {
    const store = createDynamicCredentialStore(new Map(), async (provider: string) => `key-for-${provider}`, []);
    expect(await store.read("openai")).toEqual({ type: "api_key", key: "key-for-openai" });
  });

  it("preserves OAuth credentials exposed by the host resolver credential store", async () => {
    const resolver = async () => {
      throw new Error("legacy api-key resolver should not run for OAuth store reads");
    };
    resolver.readCredential = async (provider: string) => provider === "openai-codex"
      ? {
        type: "oauth",
        access: "access-token",
        refresh: "refresh-token",
        expires: 4_200_000_000_000,
      }
      : undefined;

    const store = createDynamicCredentialStore(new Map(), resolver, []);

    expect(await store.read("openai-codex")).toEqual({
      type: "oauth",
      access: "access-token",
      refresh: "refresh-token",
      expires: 4_200_000_000_000,
    });
  });

  it("rejects credential-store read failures so Pi can surface auth storage errors", async () => {
    const resolver = async () => "legacy-key";
    resolver.readCredential = async () => {
      throw new Error("auth file is corrupt");
    };
    const warnings: Warning[] = [];
    const store = createDynamicCredentialStore(new Map(), resolver, warnings);

    await expect(store.read("openai-codex")).rejects.toThrow("auth file is corrupt");
    expect(warnings).toEqual([]);
  });

  it("delegates OAuth refresh writes to the host resolver credential store", async () => {
    let credential = {
      type: "oauth",
      access: "old-access",
      refresh: "old-refresh",
      expires: 1,
    };
    const resolver = async () => {
      throw new Error("legacy api-key resolver should not run for OAuth store writes");
    };
    resolver.readCredential = async () => credential;
    resolver.modifyCredential = async (_provider: string, fn: (current: typeof credential) => Promise<typeof credential | undefined>) => {
      const next = await fn(credential);
      if (next !== undefined) credential = next;
      return credential;
    };

    const store = createDynamicCredentialStore(new Map(), resolver, []);
    const updated = await store.modify("openai-codex", async (current: typeof credential) => ({
      ...current,
      access: "new-access",
      expires: 4_200_000_000_000,
    }));

    expect(updated).toEqual({
      type: "oauth",
      access: "new-access",
      refresh: "old-refresh",
      expires: 4_200_000_000_000,
    });
    expect(credential.access).toBe("new-access");
  });

  it("emits a pi_auth_failed warning and proceeds keyless when resolvePiApiKey throws", async () => {
    const warnings: Warning[] = [];
    const store = createDynamicCredentialStore(
      new Map(),
      async () => { throw new Error("boom"); },
      warnings,
    );
    // Resolves to no credential rather than rejecting: a keyless read lets a
    // builtin provider fall back to its own env vars, exactly as the removed
    // getApiKeyAndHeaders hook did when it returned undefined.
    await expect(store.read("anthropic")).resolves.toBeUndefined();
    expect(warnings).toContainEqual({ warning_kind: "pi_auth_failed", provider: "anthropic", message: "boom" });
  });

  it("returns no credential (env fallback) when no key source is available, never throwing", async () => {
    const store = createDynamicCredentialStore(new Map(), undefined, []);
    await expect(store.read("google")).resolves.toBeUndefined();
  });

  it("treats an empty-string key as no credential", async () => {
    const store = createDynamicCredentialStore(new Map(), async () => "", []);
    expect(await store.read("openai")).toBeUndefined();
  });
});

describe("failureKindForPiError", () => {
  it("classifies Pi credential errors as provider_auth", () => {
    expect(failureKindForPiError("No API key for provider: openai-codex", {}, {})).toBe("provider_auth");
    expect(failureKindForPiError("OAuth refresh failed for openai-codex", {}, {})).toBe("provider_auth");
    expect(failureKindForPiError("Provider is not configured: openai-codex", {}, {})).toBe("provider_auth");
  });

  it("classifies the OpenAI Codex input overflow as context_limit", () => {
    expect(failureKindForPiError(
      "Codex error: Your input exceeds the context window of this model. Please adjust your input and try again.",
      {},
      {},
    )).toBe("context_limit");
  });

  it("keeps max-turn termination in usage_limit", () => {
    expect(failureKindForPiError("Maximum turns reached", {}, { maxTurnsHit: true })).toBe("usage_limit");
  });
});

describe("withSubagentUsage", () => {
  const own = { input: 1_000, output: 200, cacheRead: 50, cacheWrite: 10, cost: 0.02 };
  const none = { costUsd: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

  it("adds a delegation's cost and tokens to the run that asked for it", () => {
    // A subagent keeps its own transcript, so the run's own billing never sees
    // this — every consumer of the run's usage was short by the whole amount.
    expect(withSubagentUsage(own, { costUsd: 0.03, input: 400, output: 60, cacheRead: 5, cacheWrite: 1 }))
      .toEqual({ input: 1_400, output: 260, cacheRead: 55, cacheWrite: 11, cost: 0.05 });
  });

  it("sums onto the run's own per-request estimate", () => {
    // Subscription auth reports no provider price, so the own cost arrives
    // already estimated request by request; the child is added to it.
    expect(withSubagentUsage({ ...own, cost: 0.019 }, { ...none, costUsd: 0.03 }).cost)
      .toBeCloseTo(0.049, 10);
  });

  it("leaves a run that delegated nothing exactly as it was", () => {
    expect(withSubagentUsage(own, none)).toEqual(own);
    expect(withSubagentUsage({ ...own, cost: 0 }, none).cost).toBe(0);
  });

  it("keeps an unpriced delegation's tokens without inventing a price for them", () => {
    // A child that measurably worked without a price settles as an explicit
    // unknown: the parent keeps its own price as the known part only.
    expect(withSubagentUsage(own, { ...none, costUsd: null, input: 400, output: 60 }))
      .toEqual({ ...own, input: 1_400, output: 260, cost: null, knownCostUsd: 0.02 });
  });

  it("keeps no own observation distinct from a measured zero", () => {
    expect(withSubagentUsage({ ...own, cost: undefined }, none).cost).toBeUndefined();
    expect(withSubagentUsage({ ...own, cost: undefined }, { ...none, costUsd: 0, knownCostUsd: 0 }).cost).toBe(0);
    expect(withSubagentUsage({ ...own, cost: undefined }, { ...none, costUsd: 0.03 }).cost).toBe(0.03);
    expect(withSubagentUsage({ ...own, cost: undefined }, { ...none, costUsd: null, knownCostUsd: 0.01 }))
      .toMatchObject({ cost: null, knownCostUsd: 0.01 });
  });
});

let faux: ReturnType<typeof fauxProvider> | null = null;
let fauxModels: ReturnType<typeof createModels> | null = null;

// Register a faux provider into a fresh `Models` collection and hand its model
// back. `modelDef` overrides merge onto the base faux model (e.g. `reasoning`,
// `input`). The collection is stashed so `runOptions` can inject it.
function setup(modelDef = {}, provider = "faux") {
  faux = fauxProvider({
    provider,
    models: [{ id: "faux-model", ...modelDef }],
    tokensPerSecond: undefined!,
  });
  fauxModels = createModels();
  fauxModels.setProvider(faux!.provider);
  return faux!.getModel();
}

beforeEach(() => {
  faux = null;
  fauxModels = null;
});

afterEach(() => {
  faux = null;
  fauxModels = null;
});

function runOptions(model: Model<string>, overrides = {}) {
  return {
    model: { provider: model.provider, model: model.id, reference: `${model.provider}:${model.id}` },
    piResolvedModel: model,
    piResolvedModels: fauxModels!,
    effort: "none",
    allowedTools: [],
    ...overrides,
  };
}

const mcpSpec = { type: "http", url: "http://127.0.0.1:9/mcp" };
const presentationSpec = { ...mcpSpec, [APP_REPLY_PRESENTATION]: true };

function mockPresentationMcp(...names: string[]) {
  const connect = vi.spyOn(McpClient.prototype, "connect").mockResolvedValue(undefined);
  const list = vi.spyOn(McpClient.prototype, "listTools").mockResolvedValue({
    tools: names.map((name) => ({ name, inputSchema: { type: "object" } })),
  });
  const call = vi.spyOn(McpClient.prototype, "callTool").mockResolvedValue({
    content: [{ type: "text", text: "Fictional attachment receipt" }],
  });
  return { call, close() { call.mockRestore(); list.mockRestore(); connect.mockRestore(); } };
}

describe("pi-native AgentHarness bridge", () => {
  const sessionsRoot = mkdtempSync(join(tmpdir(), "pi-native-sessions-"));
  afterAll(() => rmSync(sessionsRoot, { recursive: true, force: true }));

  it("classifies a configured Pi provider with no resolved credential as provider_auth", async () => {
    const result = await generateEngineTurnResponse("system", {
      model: {
        provider: "openai-codex",
        model: "gpt-5.6-sol",
        reference: "openai-codex:gpt-5.6-sol",
      },
      messages: [{ role: "user", content: "hello" }],
      effort: "none",
      allowedTools: [],
      resolvePiApiKey: async () => null,
      sessionsRoot: sessionsRoot,
    });

    expect(result.error).toBe("Provider is not configured: openai-codex");
    expect(result.failureKind).toBe("provider_auth");
  });

  it("routes the upstream opencode-go model through the run collection to provider_auth", async () => {
    // No `piResolvedModel`/`piResolvedModels` seam: production resolution
    // (`resolvePiRuntimeModel`) plus the real `builtinModels()` run collection
    // serve this turn — pi-ai 0.87.0 ships `deepseek-v4.1-flash` natively, so no
    // backfill registration is needed. With no credential the run must reach
    // the auth stage — only possible if the harness resolved
    // `deepseek-v4.1-flash` by id inside the collection. The env is stubbed so
    // a ambient OPENCODE_API_KEY can never turn this into a live request.
    vi.stubEnv("OPENCODE_API_KEY", "");
    try {
      const result = await generateEngineTurnResponse("system", {
        model: {
          provider: "opencode-go",
          model: "deepseek-v4.1-flash",
          reference: "opencode-go:deepseek-v4.1-flash",
        },
        messages: [{ role: "user", content: "hello" }],
        effort: "none",
        allowedTools: [],
        resolvePiApiKey: async () => null,
        sessionsRoot: sessionsRoot,
      });

      expect(result.error).toBe("Provider is not configured: opencode-go");
      expect(result.failureKind).toBe("provider_auth");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([
    ["anthropic", "claude-sonnet-5-5", "high"],
    ["anthropic", "claude-opus-5-5", "medium"],
    ["openai-codex", "gpt-6-sol", "none"],
    ["openai-codex", "gpt-6-luna", "none"],
    ["openai", "gpt-6.3-astra", "max"],
    ["openai-codex", "gpt-6.3-astra", "max"],
  ])("resolves catalog %s:%s through the real run collection before auth", async (provider, model, effort) => {
    // No injected model or collection: Pi's native built-in run collection
    // must resolve this id. Isolate
    // Pi's entire ambient auth context, including
    // ANTHROPIC_AUTH_TOKEN and ANTHROPIC_OAUTH_TOKEN, not just the API key.
    // Pi 0.99.2 then probes workload identity federation, which stops at its
    // first missing required setting.
    // Stored credentials are also disabled by the null resolver below.
    const authContext = { env: vi.fn<(name: string) => Promise<undefined>>(async () => undefined), fileExists: vi.fn(async () => false) };
    const result = await generateEngineTurnResponse("system", {
      model: { provider, model, reference: `${provider}:${model}` },
      messages: [{ role: "user", content: "hello" }],
      effort,
      allowedTools: [],
      resolvePiApiKey: async () => null,
      providerCheckAuthContext: authContext,
      sessionsRoot: sessionsRoot,
    });
    expect(result.error).toBe(`Provider is not configured: ${provider}`);
    expect(result.failureKind).toBe("provider_auth");
    if (provider === "anthropic") {
      expect(authContext.env.mock.calls.map(([name]) => name)).toEqual([
        "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_API_KEY",
        "ANTHROPIC_FEDERATION_RULE_ID",
      ]);
    }
  });

  it("dispatches stable OpenCode headers and returns the attribution id as the fresh provider session", async () => {
    const model = setup({ id: "deepseek-v4-pro" }, "opencode-go");
    const dispatchedHeaders: SimpleStreamOptions["headers"][] = [];
    faux!.setResponses([
      (_context, options) => {
        dispatchedHeaders.push(options?.headers);
        return fauxAssistantMessage([fauxText("first")]);
      },
      (_context, options) => {
        dispatchedHeaders.push(options?.headers);
        return fauxAssistantMessage([fauxText("second")]);
      },
    ]);

    const first = await generateEngineTurnResponse("system", runOptions(model, {
      providerAttributionSessionId: "conversation-epoch",
      messages: [{ role: "user", content: "first" }],
    }));
    const second = await generateEngineTurnResponse("system", runOptions(model, {
      providerAttributionSessionId: "conversation-epoch",
      messages: [{ role: "user", content: "second" }],
    }));

    expect(first.providerSessionId).toBe("conversation-epoch");
    expect(second.providerSessionId).toBe("conversation-epoch");
    expect(dispatchedHeaders).toEqual([
      { "x-opencode-session": "conversation-epoch", "x-opencode-client": "mono-agent" },
      { "x-opencode-session": "conversation-epoch", "x-opencode-client": "mono-agent" },
    ]);
  });

  it("generates a fresh attributed provider session for each unkeyed direct OpenCode call", async () => {
    const model = setup({ id: "deepseek-v4-pro" }, "opencode-go");
    const dispatchedSessions: Array<string | null | undefined> = [];
    faux!.setResponses([
      (_context, options) => {
        dispatchedSessions.push(options?.headers?.["x-opencode-session"]);
        return fauxAssistantMessage([fauxText("first")]);
      },
      (_context, options) => {
        dispatchedSessions.push(options?.headers?.["x-opencode-session"]);
        return fauxAssistantMessage([fauxText("second")]);
      },
    ]);

    const first = await generateEngineTurnResponse("system", runOptions(model, {
      messages: [{ role: "user", content: "first" }],
    }));
    const second = await generateEngineTurnResponse("system", runOptions(model, {
      messages: [{ role: "user", content: "second" }],
    }));

    expect(dispatchedSessions[0]).toBe(first.providerSessionId);
    expect(dispatchedSessions[1]).toBe(second.providerSessionId);
    expect(dispatchedSessions[0]).toMatch(/^[0-9a-f-]{36}$/u);
    expect(dispatchedSessions[1]).not.toBe(dispatchedSessions[0]);
  });

  it("wires native max through the AgentHarness stream options when advertised", async () => {
    const model = setup({ reasoning: true });
    model.thinkingLevelMap = { xhigh: "xhigh", max: "max" };
    const originalStreamSimple = faux!.provider.streamSimple.bind(faux!.provider);
    let observedReasoning;
    faux!.provider.streamSimple = (requestModel, context, options) => {
      observedReasoning = options?.reasoning;
      return originalStreamSimple(requestModel, context, options);
    };
    faux!.setResponses([fauxAssistantMessage([fauxText("max response")])]);

    const result = await generateEngineTurnResponse("system", runOptions(model, {
      effort: "max",
      messages: [{ role: "user", content: "use native max" }],
      resolvePiApiKey: async () => "faux-key",
      sessionsRoot: sessionsRoot,
    }));

    expect(result.error).toBeNull();
    expect(observedReasoning).toBe("max");
    expect(result.effectiveEffort).toBeNull(); // Faux emitted no provider payload.
  });

  it.each([
    ["non-reasoning", false, "high", false, "none"],
    ["max-clamped", true, "max", false, "high"],
    ["max-capable", true, "max", true, "max"],
    ["ultra-compatibility", true, "ultra", false, "low"],
  ])("reports the observed provider payload effort for %s", async (_name, reasoning, effort, nativeMax, expected) => {
    const model = setup({ reasoning });
    if (nativeMax) model.thinkingLevelMap = { xhigh: "xhigh", max: "max" };
    const original = faux!.provider.streamSimple.bind(faux!.provider);
    (faux!.provider as unknown as { streamSimple: (selected: Model<string>, context: TranscriptContext, options: SimpleStreamOptions) => Promise<ReturnType<typeof original>> }).streamSimple = async (selected, context, options) => {
      await options.onPayload?.({ reasoning_effort: expected }, { ...selected, api: "openai-completions" });
      return original(selected, context, options);
    };
    faux!.setResponses([fauxAssistantMessage([fauxText("done")])]);
    const onEvent = vi.fn();

    const result = await generateEngineTurnResponse("system", runOptions(model, {
      messages: [{ role: "user", content: "report effort" }],
      effort,
      onEvent,
    }));
    const events = onEvent.mock.calls.map(([event]) => event);
    const configIndex = events.findIndex((event: TestEvent) => event?.type === "provider_execution_config" && event.effectiveEffort);

    expect(result.effectiveEffort).toBe(expected);
    expect(events[configIndex]).toMatchObject({
      model: "faux:faux-model",
      effort,
      effectiveEffort: expected,
    });
    expect(events.findIndex((event: TestEvent) => event.type === "provider_request_started")).toBeLessThan(configIndex);
  });

  it("returns the unified result shape and streams normalized events on a simple turn", async () => {
    const model = setup({ reasoning: true });
    faux!.setResponses([
      fauxAssistantMessage([fauxThinking("considering"), fauxText("hello world")]),
    ]);
    const onEvent = vi.fn();

    const result = await generateEngineTurnResponse("system", runOptions(model, {
      messages: [{ role: "user", content: "say hi" }],
      effort: "medium",
      onEvent,
    }));

    expect(result.error).toBeNull();
    expect(result.text).toBe("hello world");
    expect(result.sdk).toBe("pi");
    expect(result.model).toBe("faux:faux-model");
    expect(result.effort).toBe("medium");
    expect(result.effectiveEffort).toBeNull(); // No serialized effort from the faux provider.
    expect(result.cancelled).toBe(false);
    expect(result.providerSessionId).toBeTruthy();
    expect(Array.isArray(result.events)).toBe(true);
    expect(result.numTurns).toBe(1);
    expect(result.diagnostics.provider_session_id).toBe(result.providerSessionId);
    expect(result.diagnostics.pi_engine).toBe("native");
    expect(result.diagnostics.pi_transport_requested).toBe("auto");

    const events = onEvent.mock.calls.map(([event]) => event);
    expect(events[0]).toMatchObject({
      type: "provider_execution_config",
      sdk: "pi",
      model: "faux:faux-model",
      effort: "medium",
    });
    expect(events[1]).toMatchObject({ type: "provider_request_started", sdk: "pi", runtime: "pi" });
    expect(events.some((event: TestEvent) => event?.type === "provider_request_completed")).toBe(true);
    const contextUsage = events.find((event: TestEvent) => event?.type === "context_usage");
    expect(contextUsage).toMatchObject({
      sdk: "pi",
      model: "faux:faux-model",
      contextWindow: 128_000,
      tokens: {
        input: expect.any(Number),
        output: expect.any(Number),
        cacheRead: 0,
        cacheCreation: expect.any(Number),
        total: expect.any(Number),
      },
    });
    expect(contextUsage.tokens.total).toBe(
      contextUsage.tokens.input +
      contextUsage.tokens.output +
      contextUsage.tokens.cacheRead +
      contextUsage.tokens.cacheCreation,
    );
    const textBlocks = events
      .filter((event: TestEvent) => event?.type === "assistant")
      .flatMap((event: TestEvent) => event.message?.content || [])
      .filter((block: EventPart) => block?.type === "text")
      .map((block: EventPart) => block.text);
    expect(textBlocks.join("")).toContain("hello world");
  });

  it("does not emit assistant boundaries for seeded prior history", async () => {
    const model = setup();
    faux!.setResponses([fauxAssistantMessage([fauxText("current reply")])]);
    const onEvent = vi.fn();

    const result = await generateEngineTurnResponse("system", runOptions(model, {
      messages: [
        { role: "user", content: "prior turn" },
        { role: "assistant", content: "prior reply" },
        { role: "user", content: "current turn" },
      ],
      onEvent,
    }));

    expect(result.error).toBeNull();
    expect(result.text).toBe("current reply");
    expect(onEvent.mock.calls
      .map(([event]) => event)
      .filter((event: TestEvent) => event?.type === "assistant_message_boundary"))
      .toHaveLength(1);
  });

  it("closes a partially constructed harness when adapter setup fails", async () => {
    const model = setup();
    const repo = new MemorySessionRepo() as unknown as Omit<MemorySessionRepo, "create" | "open" | "close"> & { create(options: Parameters<MemorySessionRepo["create"]>[0], context: unknown): ReturnType<MemorySessionRepo["create"]>; open(metadata: unknown, context: unknown): Promise<{ close(context: unknown): Promise<void> }>; close(context: unknown): Promise<void> };
    const rawSession = await repo.create({ id: "adapter-setup-failure" }, ENGINE_CONTEXT);
    const metadata = rawSession.metadata;
    const session = createPiSessionAdapter(rawSession) as Omit<ReturnType<typeof createPiSessionAdapter>, "attach"> & { attach(harness: unknown, lane?: unknown): void };
    const attach = session.attach.bind(session);
    session.attach = (harness, lane) => {
      attach(harness, lane);
      throw new Error("attach failed");
    };

    await expect(createHarnessAdapter(session, {
      models: fauxModels,
      model,
      thinkingLevel: "off",
      systemPrompt: "system",
      tools: [],
      streamOptions: { transport: "auto", maxRetries: 0, maxRetryDelayMs: 1 },
      steeringMode: "one-at-a-time",
      followUpMode: "one-at-a-time",
    })).rejects.toThrow("attach failed");

    const reopened = await repo.open(metadata, ENGINE_CONTEXT);
    await reopened.close(ENGINE_CONTEXT);
    await repo.close(ENGINE_CONTEXT);
  });

  it("forwards the requested transport to Pi and reports it in diagnostics", async () => {
    const model = setup();
    faux!.setResponses([fauxAssistantMessage([fauxText("over sse")])]);
    const originalStreamSimple = faux!.provider.streamSimple.bind(faux!.provider);
    let observedTransport;
    faux!.provider.streamSimple = (requestModel, context, options) => {
      observedTransport = options?.transport;
      return originalStreamSimple(requestModel, context, options);
    };

    const result = await generateEngineTurnResponse("system", runOptions(model, {
      messages: [{ role: "user", content: "say hi" }],
      piTransport: "sse",
    }));

    expect(result.error).toBeNull();
    expect(result.text).toBe("over sse");
    expect(observedTransport).toBe("sse");
    expect(result.diagnostics.pi_transport_requested).toBe("sse");
  });

  it("delivers final-turn images to the model as image content blocks (not dropped)", async () => {
    // Regression: the mono-agent wrapper accepts images under `{ images }` and
    // translates them to Pi 0.85's lane prompt signature. Passing the wrapper
    // object through would silently drop the image before the provider call.
    const model = setup({ input: ["text", "image"] });

    let capturedMessages: TranscriptContext["messages"] | null = null;
    faux!.setResponses([
      (context) => {
        capturedMessages = context.messages;
        return fauxAssistantMessage([fauxText("seen")]);
      },
    ]);

    const result = await generateEngineTurnResponse("system", runOptions(model, {
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "what is this" },
            { type: "image", data: "BASE64DATA", mimeType: "image/png" },
          ],
        },
      ],
    }));

    expect(result.error).toBeNull();
    expect(capturedMessages).not.toBeNull();
    const lastUser = [...capturedMessages!].reverse().find((message) => message.role === "user");
    expect(lastUser).toBeDefined();
    expect(Array.isArray(lastUser!.content)).toBe(true);
    expect(lastUser!.content).toContainEqual({ type: "image", data: "BASE64DATA", mimeType: "image/png" });
    expect(lastUser!.content).toContainEqual({ type: "text", text: "what is this" });
  });

  it("maps a tool call to normalized tool_use and tool_result events", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-native-tool-"));
    try {
      writeFileSync(join(root, "notes.txt"), "important context\n");
      const model = setup();
      faux!.setResponses([
        fauxAssistantMessage([fauxToolCall("Read", { file_path: "notes.txt" }, { id: "call-1" })]),
        fauxAssistantMessage([fauxText("done")]),
      ]);
      const onEvent = vi.fn();

      const result = await generateEngineTurnResponse("system", runOptions(model, {
        cwd: root,
        allowedTools: ["Read"],
        messages: [{ role: "user", content: "read the notes" }],
        onEvent,
      }));

      expect(result.error).toBeNull();
      expect(result.text).toBe("done");

      const events = onEvent.mock.calls.map(([event]) => event);
      const syntheticProgress = events.find((event: TestEvent) =>
        event?.message?.content?.[0]?.type === "thinking");
      const toolUse = events.find((event: TestEvent) =>
        event?.message?.content?.[0]?.type === "tool_use"
        && event.message!.content![0]!.name === "Read");
      const toolResult = events.find((event: TestEvent) =>
        event?.message?.content?.[0]?.type === "tool_result"
        && event.message!.content![0]!.tool_use_id === "call-1");
      const toolTiming = events.find((event: TestEvent) =>
        event?.type === "tool_timing" && event.tool_use_id === "call-1");
      expect(syntheticProgress).toBeUndefined();
      expect(toolUse).toBeTruthy();
      expect(toolResult).toBeTruthy();
      expect(toolTiming).toBeTruthy();
      expect(toolTiming.name).toBe("Read");
      expect(typeof toolTiming.execution_ms).toBe("number");
      expect(toolTiming.execution_ms).toBeGreaterThanOrEqual(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // Regression: pi-agent-core 0.85's lane.steer() settles with `{ entryId }`.
  // The adapter must hand the bare id to the live-input runner; handing it the
  // object settled every steer "uncertain" 18 ms after arrival even though Pi
  // had queued it and the model consumed it, so the console showed "Delivery
  // uncertain — not retried" and no Steered activity row.
  //
  // Second regression: acknowledgement must land when Pi consumes the steer
  // (before the next provider request), not when the whole run settles. The
  // second faux response therefore blocks until acknowledge() has fired; on
  // the end-of-run-only behaviour that wait times out and the run errors.
  it("acknowledges a live input steered through the real mono-agent harness as consumed by the run", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-native-live-input-"));
    try {
      writeFileSync(join(root, "notes.txt"), "important context\n");
      const model = setup();
      const capturedRequests: TranscriptContext["messages"][] = [];
      let releaseFirstResponse = () => {};
      const firstResponseReleased = new Promise<void>((resolve) => { releaseFirstResponse = resolve; });
      faux!.setResponses([
        async (context) => {
          capturedRequests.push(context.messages);
          // Hold the first request open until Pi has queued the steer, so the
          // run still has a post-tool request in which to consume it.
          await firstResponseReleased;
          return fauxAssistantMessage([fauxToolCall("Read", { file_path: "notes.txt" }, { id: "call-1" })]);
        },
        async (context) => {
          capturedRequests.push(context.messages);
          // The steer is already in this request's messages, so Pi has
          // consumed it; the runner must have acknowledged it by now.
          await vi.waitFor(() => expect(acknowledge).toHaveBeenCalledTimes(1), { timeout: 2000 });
          acknowledgedBeforeRunSettled = acknowledge.mock.calls.length === 1;
          return fauxAssistantMessage([fauxText("done")]);
        },
      ]);
      let acknowledgedBeforeRunSettled = false;
      const accepted = vi.fn<(receipt: { providerEntryId: string }) => void>(() => { releaseFirstResponse(); });
      const acknowledge = vi.fn<(receipt: { providerEntryId: string }) => void>();
      const uncertain = vi.fn(() => { releaseFirstResponse(); });
      const reject = vi.fn(() => { releaseFirstResponse(); });
      const onEvent = vi.fn();
      // Offer the steer once the first provider request is in flight.
      const liveInput = (async function* () {
        await vi.waitFor(() => expect(capturedRequests.length).toBeGreaterThanOrEqual(1));
        yield { id: "steer-1", body: "Also mention the deadline.", accepted, acknowledge, uncertain, reject };
      })();

      const result = await generateEngineTurnResponse("system", runOptions(model, {
        cwd: root,
        allowedTools: ["Read"],
        messages: [{ role: "user", content: "read the notes" }],
        liveInput,
        onEvent,
      }));

      expect(result.error).toBeNull();
      expect(result.text).toBe("done");
      expect(uncertain).not.toHaveBeenCalled();
      expect(reject).not.toHaveBeenCalled();
      expect(accepted).toHaveBeenCalledTimes(1);
      expect(typeof accepted.mock.calls[0]?.[0]?.providerEntryId).toBe("string");
      expect(accepted.mock.calls[0]![0].providerEntryId.length).toBeGreaterThan(0);
      expect(acknowledge).toHaveBeenCalledTimes(1);
      expect(acknowledge.mock.calls[0]?.[0]?.providerEntryId).toBe(accepted.mock.calls[0]![0].providerEntryId);
      expect(acknowledgedBeforeRunSettled).toBe(true);

      // live_input_* lifecycle events are emitted by the runtime layer that
      // wraps liveInput (instrumentLiveInputAppliedEvents), not by the bridge;
      // here only the bridge's own warnings are in scope.
      const events = onEvent.mock.calls.map(([event]) => event);
      expect(events.some((event: TestEvent) => event?.type === "runtime_warning"
        && (event.warning_kind === "live_input_failed" || event.warning_kind === "live_input_cancellation_failed"))).toBe(false);
      // The steer reached the provider: the second request carries its text.
      const secondRequest = capturedRequests[1] ?? [];
      expect(JSON.stringify(secondRequest)).toContain("Also mention the deadline.");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(["user", undefined])("refuses silence after consumed %s live input and returns the visible reply", async (kind) => {
    const model = setup();
    let releaseFirst!: () => void;
    const firstReleased = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let firstSeen = false;
    faux!.setResponses([
      async () => {
        firstSeen = true;
        await firstReleased;
        return fauxAssistantMessage([fauxToolCall("Read", { file_path: "missing.txt" }, { id: "read-1" })]);
      },
      fauxAssistantMessage([fauxToolCall("FinishSilently", {}, { id: "silent-1" })]),
      fauxAssistantMessage([fauxText("Visible follow-up answer.")]),
    ]);
    const acknowledge = vi.fn<(receipt: { providerEntryId: string }) => void>();
    const liveInput = (async function* () {
      await vi.waitFor(() => expect(firstSeen).toBe(true));
      yield { id: "process-job:untrusted-id", kind, body: "New instruction", accepted: releaseFirst, acknowledge,
        uncertain: releaseFirst };
    })();
    const result = await generateEngineTurnResponse("system", runOptions(model, {
      messages: [{ role: "user", content: "Check" }],
      allowedTools: ["Read", "FinishSilently"],
      toolContext: createToolContext({ workspace: sessionsRoot }),
      finishSilentlyController: { eligible: () => true },
      liveInput,
    }));
    expect(acknowledge).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ text: "Visible follow-up answer.", error: null, failureKind: null });
    expect(result.turnDisposition).toBeUndefined();
    expect(result.events.some((event: TestEvent) => event.type === "user" && event.message?.content?.some((part: EventPart) =>
      part.type === "tool_result" && part.is_error && part.content.includes("live_input_consumed")))).toBe(true);
  });

  it.each([false, true])("certifies silence with consumed process-job input and preserves recovery evidence (coordinated=%s)", async (coordinated) => {
    const model = setup();
    const root = mkdtempSync(join(tmpdir(), "silent-process-input-"));
    const id = `silent-process-${coordinated}`;
    const turnId = "silent-wake-turn";
    const inputId = "process-job:completion-two";
    const descriptor = { kind: "host", ownerKey: id, historyBucket: id, turnId, handleId: id, baseRevision: 0,
      reconciliation: { version: 1, purpose: "execution", fenceDigest: "a".repeat(64), initialInputId: "initial-wake" } };
    let releaseFirst!: () => void;
    const firstReleased = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let firstSeen = false;
    faux!.setResponses([
      async () => {
        firstSeen = true;
        await firstReleased;
        return fauxAssistantMessage([fauxToolCall("Read", { file_path: "missing.txt" }, { id: "read-1" })]);
      },
      fauxAssistantMessage([fauxToolCall("FinishSilently", {}, { id: "silent-1" })]),
    ]);
    const acknowledge = vi.fn<(receipt: { providerEntryId: string }) => void>();
    const uncertain = vi.fn(releaseFirst);
    const liveInput = (async function* () {
      await vi.waitFor(() => expect(firstSeen).toBe(true));
      yield { id: inputId, kind: "process_job", body: "A second background job completed.",
        accepted: releaseFirst, acknowledge, uncertain };
    })();
    const options = runOptions(model, { sessionId: id, sessionsRoot: root, sessionKeepAlive: true,
      messages: [{ role: "user", content: "A background job completed." }],
      allowedTools: ["Read", "FinishSilently"], toolContext: createToolContext({ workspace: root }),
      finishSilentlyController: { eligible: () => true }, liveInput,
      ...(coordinated ? { sessionTurn: descriptor } : { sessionRecovery: { runId: turnId, revision: 0 } }),
    });
    try {
      const result = await generateEngineTurnResponse("system", options);
      expect(result).toMatchObject({ text: "", error: null, failureKind: null, turnDisposition: "silent" });
      expect(acknowledge).toHaveBeenCalledTimes(1);
      expect(uncertain).not.toHaveBeenCalled();
      expect(result.runtimeWarnings.some((warning: Warning) => warning.warning_kind === "empty_reply_retry")).toBe(false);
      if (coordinated) {
        const repo = resolveDurableNativeSessionRepo(root);
        const raw = await repo.open((await repo.list())[0]);
        try {
          const evidence = await readTurnEvidence(raw, turnId);
          expect(evidence.consumedInputIds).toEqual(["initial-wake", inputId]);
          expect(raw.validator.inputs.get(inputId)).toMatchObject({ state: "consumed" });
          expect(evidence.seal).toMatchObject({ outcome: "completed", result: { text: "", turnDisposition: "silent" } });
          const seq = raw.seq;
          await repairInterruptedSession(raw);
          expect(raw.seq).toBe(seq); // A silent completed turn is not replayed as interrupted work.
        } finally { await raw.close(); }
      } else {
        expect(result.providerSessionRecovery).toBeDefined();
        expect(await recoverDurableNativeSession(result.providerSessionRecovery, { appliedInputIds: [] })).toBe(false);
        expect(await recoverDurableNativeSession(result.providerSessionRecovery, { appliedInputIds: [inputId] })).toBe(true);
      }
      let nextContext;
      faux!.setResponses([(context) => { nextContext = context; return fauxAssistantMessage([fauxText("Next visible reply.")]); }]);
      const next = await generateEngineTurnResponse("system", { ...options, liveInput: undefined,
        messages: [{ role: "user", content: "Continue." }], sessionRecovery: undefined,
        ...(coordinated ? { sessionTurn: { ...descriptor, turnId: "next-turn", baseRevision: 1,
          reconciliation: { ...descriptor.reconciliation, initialInputId: "next-input" } } } : {}),
      });
      expect(next).toMatchObject({ text: "Next visible reply.", error: null });
      expect(JSON.stringify(nextContext).split("A second background job completed.")).toHaveLength(2);
      expect(acknowledge).toHaveBeenCalledTimes(1);
    } finally { await disposeProviderSession(id).catch(() => {}); rmSync(root, { recursive: true, force: true }); }
  });

  it("retries toolUse silence when a late user-consumption receipt invalidates the real prompt epoch", async () => {
    const model = setup();
    const listeners = new Set<(event: NativeEvent) => void>();
    let operationId: string | undefined;
    const original = engineAdapter.createHarnessAdapter;
    const spy = vi.spyOn(engineAdapter, "createHarnessAdapter").mockImplementation(async (...args) => {
      const harness = await original(...args) as Omit<Awaited<ReturnType<typeof original>>, "subscribe" | "steer"> & { subscribe(listener: (event: NativeEvent) => void): () => void; steer(...args: unknown[]): Promise<string> };
      const subscribe = harness.subscribe;
      harness.subscribe = (listener) => {
        listeners.add(listener);
        const remove = subscribe((event: NativeEvent) => { if (event.type === "run_start" && event.lane === "main") operationId = event.runId; listener(event); });
        return () => { listeners.delete(listener); remove(); };
      };
      // Hold the queue receipt unconsumed until after the terminal tool accepts.
      harness.steer = async () => "late-user-entry";
      return harness as Awaited<ReturnType<typeof original>>;
    });
    let release!: () => void;
    const admitted = new Promise<void>((resolve) => { release = resolve; });
    let started!: () => void;
    const ready = new Promise<void>((resolve) => { started = resolve; });
    const acknowledge = vi.fn<(receipt: { providerEntryId: string }) => void>();
    faux!.setResponses([
      async () => { started(); await admitted; return fauxAssistantMessage([fauxToolCall("FinishSilently", {}, { id: "late-silence" })]); },
      (context) => { expect(getCurrentTools(context.messages)).toEqual([]); return fauxAssistantMessage([fauxText("Visible answer to the late user.")]); },
    ]);
    let accepted = false;
    try {
      const result = await generateEngineTurnResponse("system", runOptions(model, {
        messages: [{ role: "user", content: "Check the completion." }], allowedTools: ["FinishSilently"],
        toolContext: createToolContext({ workspace: sessionsRoot }), finishSilentlyController: { eligible: () => true },
        liveInput: (async function* () { await ready; yield { id: "late-user", kind: "user", body: "A late user instruction.", accepted: release, acknowledge }; })(),
        onEvent: (event: TestEvent) => {
          if (event.type !== "user" || !event.message?.content?.some((part: EventPart) => part.type === "tool_result" && part.content.includes("Silent completion accepted."))) return;
          accepted = true;
          // Simulate the late native consumption edge, not a host-controller flip.
          // This goes through the running epoch's actual entry/operation correlator.
          for (const listener of listeners) listener({ type: "message_end", lane: "main", runId: operationId,
            entryId: "late-user-entry", message: { role: "user", content: [{ type: "text", text: "A late user instruction." }] } });
        },
      }));
      expect(accepted).toBe(true);
      expect(acknowledge).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({ text: "Visible answer to the late user.", error: null });
      expect(result.turnDisposition).toBeUndefined();
      expect(result.runtimeWarnings.filter((warning: Warning) => warning.warning_kind === "empty_reply_retry").map((warning: Warning) => warning.outcome)).toEqual(["started", "text"]);
    } finally { spy.mockRestore(); }
  });

  it("retries empty output when accepted terminal silence loses certification", async () => {
    const model = setup();
    let eligible = true;
    faux!.setResponses([
      fauxAssistantMessage([fauxToolCall("FinishSilently", {}, { id: "silent-invalidated" })]),
      (context) => {
        expect(getCurrentTools(context.messages)).toEqual([]);
        return fauxAssistantMessage([fauxText("Visible finalization reply.")]);
      },
    ]);
    const result = await generateEngineTurnResponse("system", runOptions(model, {
      messages: [{ role: "user", content: "Check the completion." }], allowedTools: ["FinishSilently"],
      toolContext: createToolContext({ workspace: sessionsRoot }),
      finishSilentlyController: { eligible: () => eligible },
      onEvent: (event: TestEvent) => {
        if (event.type === "user" && event.message?.content?.some((part: EventPart) =>
          part.type === "tool_result" && part.content.includes("Silent completion accepted."))) eligible = false;
      },
    }));
    expect(result).toMatchObject({ text: "Visible finalization reply.", error: null });
    expect(result.turnDisposition).toBeUndefined();
    expect(result.runtimeWarnings.filter((warning: Warning) => warning.warning_kind === "empty_reply_retry")
      .map((warning: Warning) => warning.outcome)).toEqual(["started", "text"]);
  });

  it("serializes invoked Bash calls while preserving source-ordered results", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-native-sequential-tools-"));
    try {
      const model = setup();
      faux!.setResponses([
        fauxAssistantMessage([
          fauxToolCall("Bash", { command: "sleep 0.15; echo first", workdir: root }, { id: "bash-1" }),
          fauxToolCall("Bash", { command: "echo second", workdir: root }, { id: "bash-2" }),
        ]),
        fauxAssistantMessage([fauxText("done")]),
      ]);
      const onEvent = vi.fn();

      const result = await generateEngineTurnResponse("system", runOptions(model, {
        cwd: root,
        allowedTools: ["Bash"],
        messages: [{ role: "user", content: "run both" }],
        onEvent,
        toolContext: createToolContext({ workspace: root }),
      }));

      expect(result.error).toBeNull();
      const blocks = onEvent.mock.calls
        .map(([event]) => event?.message?.content?.[0])
        .filter((block: EventPart) => block?.type === "tool_use" || block?.type === "tool_result");
      const lifecycle = blocks
        .map((block: EventPart) => block.type === "tool_use"
          ? `start:${block.id}`
          : `end:${block.tool_use_id}`);
      expect(lifecycle).toEqual([
        "start:bash-1",
        "start:bash-2", // Pi publishes intent before the second call enters the gate.
        "end:bash-1",
        "end:bash-2",
      ]);
      expect(blocks.filter((block: EventPart) => block.type === "tool_result")).toEqual([
        expect.objectContaining({ tool_use_id: "bash-1", is_error: false, content: expect.stringContaining("first") }),
        expect.objectContaining({ tool_use_id: "bash-2", is_error: false, content: expect.stringContaining("second") }),
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps one NodeRepl session for the Pi run and cleans it up afterward", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-native-node-repl-"));
    const cleanup = vi.fn(async () => {});
    const sandbox: RuntimeSandbox = {
      mergePolicies: (configured, request) => request ?? configured,
      prepareCommand: async ({ command }) => ({
        ...command,
        args: command.args ?? [],
        cwd: command.cwd ?? root,
        sandboxed: false,
        cleanup,
      }),
      networkAllowsUrl: () => true,
    };
    try {
      const model = setup();
      faux!.setResponses([
        fauxAssistantMessage([fauxToolCall("NodeRepl", { code: "const answer = 40" }, { id: "repl-1" })]),
        fauxAssistantMessage([fauxToolCall("NodeRepl", { code: "answer + 2" }, { id: "repl-2" })]),
        fauxAssistantMessage([fauxText("done")]),
      ]);
      const onEvent = vi.fn();

      const result = await generateEngineTurnResponse("system", runOptions(model, {
        cwd: root,
        allowedTools: ["NodeRepl"],
        messages: [{ role: "user", content: "calculate in Node" }],
        onEvent,
        sandbox,
      }));

      expect(result.error).toBeNull();
      expect(result.text).toBe("done");
      const toolResults = onEvent.mock.calls
        .map(([event]) => event?.message?.content?.[0])
        .filter((block: EventPart) => block?.type === "tool_result");
      expect(toolResults).toEqual(expect.arrayContaining([
        expect.objectContaining({ tool_use_id: "repl-1", content: "undefined", is_error: false }),
        expect.objectContaining({ tool_use_id: "repl-2", content: "42", is_error: false }),
      ]));
      expect(cleanup).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("records a pi-native Write call without synthetic file_edit tool events", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-native-write-"));
    try {
      const model = setup();
      faux!.setResponses([
        fauxAssistantMessage([fauxToolCall("Write", { file_path: "notes.txt", content: "written\n" }, { id: "write-1" })]),
        fauxAssistantMessage([fauxText("done")]),
      ]);
      const onEvent = vi.fn();

      const result = await generateEngineTurnResponse("system", runOptions(model, {
        cwd: root,
        allowedTools: ["Write"],
        messages: [{ role: "user", content: "write the notes" }],
        onEvent,
      }));

      expect(result.error).toBeNull();
      expect(readFileSync(join(root, "notes.txt"), "utf8")).toBe("written\n");

      const events = onEvent.mock.calls.map(([event]) => event);
      const contentBlocks = events.flatMap((event: TestEvent) => event?.message?.content || []);
      const toolUses = contentBlocks.filter((block: EventPart) => block?.type === "tool_use");
      const writeResult = contentBlocks.find((block: EventPart) =>
        block?.type === "tool_result" && block.tool_use_id === "write-1");
      const syntheticFileEditBlocks = contentBlocks.filter((block: EventPart) =>
        (block?.type === "tool_use" && block.name === "file_edit")
        || (block?.type === "tool_result" && String(block.tool_use_id || "").startsWith("file_edit:")));

      expect(toolUses.map((block: EventPart) => block.name)).toEqual(["Write"]);
      expect(writeResult?.file_change).toMatchObject({
        status: "completed",
        summary: { files: 1, added_lines: 1, removed_lines: 0, changed_lines: 1, unavailable_count: 0 },
        changes: [{
          path: join(root, "notes.txt"),
          kind: "add",
          line_stats: { before_lines: 0, after_lines: 1, added_lines: 1, removed_lines: 0, changed_lines: 1 },
        }],
      });
      expect(syntheticFileEditBlocks).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("surfaces MCP server init failures in runtimeWarnings, not just as transient events", async () => {
    const model = setup();
    faux!.setResponses([fauxAssistantMessage([fauxText("ok")])]);
    const onEvent = vi.fn();

    const result = await generateEngineTurnResponse("system", runOptions(model, {
      messages: [{ role: "user", content: "hi" }],
      // A stdio child that exits immediately fails the MCP handshake ("Connection closed"),
      // mirroring the adapter-send -32000 flake that was previously invisible in the run summary.
      mcpServers: { broken: { command: process.execPath, args: ["-e", "process.exit(1)"] } },
      onEvent,
    }));

    expect(result.error).toBeNull();
    const initWarnings = (result.runtimeWarnings || []).filter((warning: Warning) => warning?.warning_kind === "mcp_init_failed");
    expect(initWarnings.length).toBeGreaterThanOrEqual(1);
    expect(initWarnings[0]).toMatchObject({ warning_kind: "mcp_init_failed", server: "broken" });
    // ...and it is STILL emitted to the live event stream (existing behavior preserved).
    const events = onEvent.mock.calls.map(([event]) => event);
    expect(events.some((event: TestEvent) => event?.warning_kind === "mcp_init_failed")).toBe(true);
  });

  it("propagates MCP CallToolResult.isError into tool-result and timing events", async () => {
    const model = setup();
    faux!.setResponses([
      fauxAssistantMessage([fauxToolCall("failing_thing", {}, { id: "mcp-error-1" })]),
      fauxAssistantMessage([fauxText("handled")]),
    ]);
    const connectSpy = vi.spyOn(McpClient.prototype, "connect").mockResolvedValue(undefined);
    const listSpy = vi.spyOn(McpClient.prototype, "listTools").mockResolvedValue({
      tools: [{ name: "failing_thing", description: "d", inputSchema: { type: "object", properties: {} } }],
    });
    const callSpy = vi.spyOn(McpClient.prototype, "callTool").mockResolvedValue({
      isError: true,
      content: [{ type: "text", text: "permission denied" }],
      structuredContent: { code: "denied" },
    });
    const closeSpy = vi.spyOn(McpClient.prototype, "close").mockResolvedValue(undefined);
    const onEvent = vi.fn();
    try {
      const result = await generateEngineTurnResponse("system", runOptions(model, {
        messages: [{ role: "user", content: "try it" }],
        mcpServers: { srv: { type: "http", url: "http://127.0.0.1:9/mcp" } },
        onEvent,
      }));

      expect(result.error).toBeNull();
      const events = onEvent.mock.calls.map(([event]) => event);
      expect(events.find((event: TestEvent) => event.type === "tool_timing" && event.tool_use_id === "mcp-error-1"))
        .toMatchObject({ is_error: true });
      const toolResult = events
        .flatMap((event: TestEvent) => event?.message?.content || [])
        .find((block: EventPart) => block.type === "tool_result" && block.tool_use_id === "mcp-error-1");
      expect(toolResult).toMatchObject({ is_error: true, content: "permission denied" });
      expect(toolResult!.raw_result!.details.raw).toMatchObject({
        isError: true,
        structuredContent: { code: "denied" },
      });
    } finally {
      connectSpy.mockRestore();
      listSpy.mockRestore();
      callSpy.mockRestore();
      closeSpy.mockRestore();
    }
  });

  it("captures structured output through the StructuredOutput tool", async () => {
    const model = setup();
    faux!.setResponses([
      fauxAssistantMessage([fauxToolCall("StructuredOutput", { answer: 42 }, { id: "so-1" })]),
      fauxAssistantMessage([fauxText("final")]),
    ]);

    const result = await generateEngineTurnResponse("system", runOptions(model, {
      messages: [{ role: "user", content: "give structured output" }],
      outputSchema: {
        type: "object",
        properties: { answer: { type: "number" } },
        required: ["answer"],
        additionalProperties: false,
      },
    }));

    expect(result.error).toBeNull();
    expect(result.structuredResult).toEqual({ answer: 42 });
    expect(result.structuredResultSource).toBe("StructuredOutput");
  });

  it("settles a terminal StructuredOutput submission successfully at maxTurns one", async () => {
    const model = setup();
    faux!.setResponses([
      fauxAssistantMessage([fauxToolCall("StructuredOutput", { answer: 42 }, { id: "so-max-one" })]),
    ]);

    const result = await generateEngineTurnResponse("system", runOptions(model, {
      messages: [{ role: "user", content: "give structured output" }],
      maxTurns: 1,
      outputSchema: {
        type: "object",
        properties: { answer: { type: "number" } },
        required: ["answer"],
        additionalProperties: false,
      },
    }));

    expect(result).toMatchObject({
      error: null,
      failureKind: null,
      structuredResult: { answer: 42 },
      structuredResultSource: "StructuredOutput",
    });
    expect(result.diagnostics).toMatchObject({ max_turns_hit: false, turn_count: 1 });
  });

  it("certifies a sole terminal FinishSilently call at the max-turn ceiling", async () => {
    const model = setup();
    faux!.setResponses([fauxAssistantMessage([fauxToolCall("FinishSilently", {}, { id: "silent-1" })])]);
    const result = await generateEngineTurnResponse("system", runOptions(model, {
      messages: [{ role: "user", content: "Check the scheduled job" }],
      allowedTools: ["FinishSilently"],
      toolContext: createToolContext({ workspace: sessionsRoot }),
      finishSilentlyController: { eligible: () => true },
      maxTurns: 1,
    }));
    expect(result).toMatchObject({ text: "", error: null, turnDisposition: "silent" });
    expect(result.runtimeWarnings.some((warning: Warning) => warning.warning_kind === "empty_reply_retry")).toBe(false);
    expect(result.diagnostics).toMatchObject({ max_turns_hit: false });
    expect(result.events.some((event: TestEvent) => event.type === "user"
      && event.message?.content?.some((part: EventPart) => part.type === "tool_result"))).toBe(true);
  });

  it("does not force sequential execution on an admitted read-only batch", async () => {
    const model = setup();
    let active = 0;
    let peak = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise<void>((resolve) => setTimeout(resolve, 40));
      active -= 1;
      return new Response("<html><body>Sample result</body></html>", {
        status: 200, headers: { "content-type": "text/html" },
      });
    };
    try {
      faux!.setResponses([
        fauxAssistantMessage([
          fauxToolCall("WebFetch", { url: "https://example.test/one" }, { id: "fetch-1" }),
          fauxToolCall("WebFetch", { url: "https://example.test/two" }, { id: "fetch-2" }),
        ]),
        fauxAssistantMessage([fauxText("Visible answer")]),
      ]);
      const result = await generateEngineTurnResponse("system", runOptions(model, {
        messages: [{ role: "user", content: "Check" }],
        allowedTools: ["FinishSilently", "WebFetch"],
        toolContext: createToolContext({ workspace: sessionsRoot }),
        finishSilentlyController: { eligible: () => true },
      }));
      expect(result.error).toBeNull();
      expect(peak).toBe(2);
    } finally { globalThis.fetch = originalFetch; }
  });

  it("never exposes FinishSilently on an interactive request without a controller", async () => {
    const model = setup();
    let exposedTools;
    faux!.setResponses([(context) => {
      exposedTools = getCurrentTools(context.messages).map((tool) => tool.name);
      return fauxAssistantMessage([fauxText("Visible answer")]);
    }]);
    const result = await generateEngineTurnResponse("system", runOptions(model, {
      messages: [{ role: "user", content: "Hello" }],
      allowedTools: ["FinishSilently"],
      toolContext: createToolContext({ workspace: sessionsRoot }),
    }));
    expect(exposedTools).not.toContain("FinishSilently");
    expect(result).toMatchObject({ error: null, text: "Visible answer" });
    expect(result.turnDisposition).toBeUndefined();
  });

  it("refuses narrated and mixed-batch silent calls without certifying silence", async () => {
    const model = setup();
    for (const content of [
      [fauxText("Earlier answer"), fauxToolCall("FinishSilently", {}, { id: "silent-narrated" })],
      [fauxToolCall("FinishSilently", {}, { id: "silent-mixed" }), fauxToolCall("Read", { file_path: "unused" }, { id: "read-mixed" })],
    ]) {
      faux!.setResponses([fauxAssistantMessage(content), fauxAssistantMessage([fauxText("Visible answer")])]);
      const result = await generateEngineTurnResponse("system", runOptions(model, {
        messages: [{ role: "user", content: "Check" }],
        allowedTools: ["FinishSilently", "Read"],
        toolContext: createToolContext({ workspace: sessionsRoot }),
        finishSilentlyController: { eligible: () => true },
      }));
      expect(result.turnDisposition).toBeUndefined();
      expect(result.events.some((event: TestEvent) => event.type === "user"
        && event.message?.content?.some((part: EventPart) => part.type === "tool_result"
          && part.is_error === true && part.content.includes(content[0]!.type === "text" ? "visible_content" : "not_sole_call")))).toBe(true);
    }
  });

  it("allows silence after an ordinary tool error and a refused mixed-batch silence", async () => {
    const model = setup();
    faux!.setResponses([
      fauxAssistantMessage([fauxToolCall("Read", { file_path: "/missing-fictional-file" }, { id: "read-error" })]),
      fauxAssistantMessage([
        fauxToolCall("FinishSilently", {}, { id: "silent-refused" }),
        fauxToolCall("Read", { file_path: "/missing-fictional-file" }, { id: "read-again" }),
      ]),
      fauxAssistantMessage([fauxToolCall("FinishSilently", {}, { id: "silent-accepted" })]),
    ]);
    const result = await generateEngineTurnResponse("system", runOptions(model, {
      messages: [{ role: "user", content: "Check" }],
      allowedTools: ["Read", "FinishSilently"],
      toolContext: createToolContext({ workspace: sessionsRoot }),
      finishSilentlyController: { eligible: () => true },
    }));
    expect(result).toMatchObject({ error: null, text: "", turnDisposition: "silent" });
    expect(result.events.some((event: TestEvent) => event.type === "user" && event.message?.content?.some((part: EventPart) =>
      part.type === "tool_result" && part.is_error && part.content.includes("not_sole_call")))).toBe(true);
  });

  it.each([
    { outcome: "text", reply: "Here is the draft.", error: null },
    { outcome: "empty", reply: "", error: null },
    { outcome: "failed", reply: "An unfinished draft reply", error: "Draft finalization fixture failed" },
  ])("finalizes a thinking-only presentation turn once ($outcome)", async ({ outcome, reply, error }) => {
    const { call, close } = mockPresentationMcp("SuggestReplies");
    try {
      const model = setup({ reasoning: true });
      const requests = vi.spyOn(fauxModels!, "streamSimple");
      faux!.setResponses([
        fauxAssistantMessage([fauxThinking("Private draft, not reply text"), fauxToolCall("SuggestReplies", {}, { id: "choices-empty" })], { stopReason: "toolUse" }),
        (context) => {
          expect(getCurrentTools(context.messages)).toEqual([]);
          expect(context.messages.at(-1)).toMatchObject({ role: "user" });
          expect(JSON.stringify(context.messages.at(-1))).toContain("user-facing reply");
          expect(context.messages.filter((entry) => entry.role === "toolResult")).toMatchObject([
            { toolCallId: "choices-empty", isError: false },
          ]);
          return fauxAssistantMessage(reply ? [fauxText(reply)] : [fauxThinking("Still private")],
            error ? { stopReason: "error", errorMessage: error } : {});
        },
      ]);
      const result = await generateEngineTurnResponse("system", runOptions(model, {
        messages: [{ role: "user", content: "Draft an email" }],
        toolContext: createToolContext({ workspace: sessionsRoot }),
        mcpServers: { reply: presentationSpec },
      }));
      expect(call).toHaveBeenCalledTimes(1);
      expect(requests).toHaveBeenCalledTimes(2);
      expect(result).toMatchObject({ error, text: outcome === "text" ? reply : "" });
      expect(result.runtimeWarnings.filter((warning: Warning) => warning.warning_kind === "empty_reply_retry")
        .map((warning: Warning) => warning.outcome)).toEqual(["started", outcome]);
      // Framework-authored user text must never reach channel history/activity.
      expect(result.events.filter((event: TestEvent) => event.type === "user").every((event: TestEvent) =>
        event.message!.content!.every((block: EventPart) => block.type === "tool_result"))).toBe(true);
    } finally { close(); }
  });

  it.each([
    { outcome: "text", reply: "The draft is ready.", error: null },
    { outcome: "empty", reply: "", error: null },
    { outcome: "failed", reply: "An unfinished answer", error: "Finalization fixture failed" },
  ])("finalizes a narrated, thinking-only presentation turn ($outcome)", async ({ outcome, reply, error }) => {
    const { call, close } = mockPresentationMcp("SuggestReplies");
    try {
      const model = setup({ reasoning: true });
      const requests = vi.spyOn(fauxModels!, "streamSimple");
      const narration = "Reading the draft…";
      const path = join(sessionsRoot, "sample-draft.txt");
      writeFileSync(path, "Fictional draft");
      faux!.setResponses([
        fauxAssistantMessage([fauxText(narration), fauxToolCall("Read", { file_path: path }, { id: "read-draft" })], { stopReason: "toolUse" }),
        fauxAssistantMessage([fauxThinking("Private draft notes"), fauxToolCall("SuggestReplies", {}, { id: "choices" })], { stopReason: "toolUse" }),
        (context) => {
          expect(getCurrentTools(context.messages)).toEqual([]);
          expect(context.messages.at(-1)).toMatchObject({ role: "user" });
          expect(JSON.stringify(context.messages.at(-1))).toContain("user-facing reply");
          expect(context.messages.filter((entry) => entry.role === "toolResult")).toMatchObject([
            { toolCallId: "read-draft", isError: false }, { toolCallId: "choices", isError: false },
          ]);
          return fauxAssistantMessage(reply ? [fauxText(reply)] : [fauxThinking("Still private")],
            error ? { stopReason: "error", errorMessage: error } : {});
        },
      ]);
      const result = await generateEngineTurnResponse("system", runOptions(model, {
        messages: [{ role: "user", content: "Review the draft" }],
        allowedTools: ["Read"],
        toolContext: createToolContext({ workspace: sessionsRoot }),
        mcpServers: { reply: presentationSpec },
      }));
      expect(call).toHaveBeenCalledTimes(1);
      expect(requests).toHaveBeenCalledTimes(3);
      expect(result).toMatchObject({ error, text: outcome === "text" ? reply : narration });
      expect(result.runtimeWarnings.filter((warning: Warning) => warning.warning_kind === "empty_reply_retry")
        .map((warning: Warning) => warning.outcome)).toEqual(["started", outcome]);
    } finally { close(); }
  });

  it.each(["cancelled", "provider failure", "max turns", "pending question"])("does not finalize %s runs", async (kind) => {
    const model = setup();
    const controller = new AbortController();
    let requests = 0;
    const submit = vi.fn(async () => {});
    faux!.setResponses([() => {
      requests++;
      if (kind === "cancelled") controller.abort();
      return fauxAssistantMessage(kind === "pending question"
        ? [fauxToolCall("AskParent", { question: "Which draft should I use?" }, { id: "parent-1" })]
        : kind === "max turns" ? [fauxToolCall("Read", { file_path: "missing-draft.txt" }, { id: "read-limit" })] : [],
      kind === "provider failure" ? { stopReason: "error", errorMessage: "Provider unavailable" }
        : kind === "max turns" ? { stopReason: "toolUse" } : {});
    }]);
    const result = await generateEngineTurnResponse("system", runOptions(model, {
      messages: [{ role: "user", content: "Draft an email" }],
      abortSignal: controller.signal,
      ...(kind === "max turns" ? { maxTurns: 1, allowedTools: ["Read"], toolContext: createToolContext({ workspace: sessionsRoot }) } : {}),
      ...(kind === "pending question" ? { allowedTools: ["AskParent"], askParentController: { submit } } : {}),
    }));
    expect(requests).toBe(1);
    expect(result.runtimeWarnings.some((warning: Warning) => warning.warning_kind === "empty_reply_retry")).toBe(false);
    if (kind === "cancelled") expect(result.cancelled).toBe(true);
    if (kind === "provider failure") expect(result.error).toContain("Provider unavailable");
    if (kind === "max turns") expect(result.diagnostics.max_turns_hit).toBe(true);
    if (kind === "pending question") expect(submit).toHaveBeenCalledTimes(1);
  });

  it("honors abort during reply finalization", async () => {
    const model = setup();
    const controller = new AbortController();
    let requests = 0;
    faux!.setResponses([
      () => { requests++; return fauxAssistantMessage([]); },
      () => { requests++; controller.abort(); return fauxAssistantMessage([]); },
    ]);
    const result = await generateEngineTurnResponse("system", runOptions(model, {
      messages: [{ role: "user", content: "Draft an email" }], abortSignal: controller.signal,
    }));
    expect(requests).toBe(2);
    expect(result.cancelled).toBe(true);
    expect(result.runtimeWarnings).toContainEqual(expect.objectContaining({ warning_kind: "empty_reply_retry", outcome: "cancelled" }));
  });

  it("preserves provider failures from reply finalization", async () => {
    const model = setup();
    faux!.setResponses([
      fauxAssistantMessage([]),
      fauxAssistantMessage([], { stopReason: "error", errorMessage: "Finalization provider unavailable" }),
    ]);
    const result = await generateEngineTurnResponse("system", runOptions(model, {
      messages: [{ role: "user", content: "Draft an email" }],
    }));
    expect(result.error).toContain("Finalization provider unavailable");
    expect(result.runtimeWarnings).toContainEqual(expect.objectContaining({ warning_kind: "empty_reply_retry", outcome: "failed" }));
  });

  it("returns the answer after every presentation result settles, without another dispatch", async () => {
    const { call, close } = mockPresentationMcp("SuggestReplies");
    try {
      const model = setup();
      const requests = vi.spyOn(fauxModels!, "streamSimple");
      faux!.setResponses([
        fauxAssistantMessage([fauxText("Approve option A"), fauxToolCall("SuggestReplies", {}, { id: "choices-1" }),
          fauxToolCall("SuggestReplies", {}, { id: "choices-2" })], { stopReason: "toolUse" }),
        fauxAssistantMessage([fauxText("Redundant note that should not be requested")]),
      ]);
      const result = await generateEngineTurnResponse("system", runOptions(model, {
        messages: [{ role: "user", content: "Compare the options" }],
        toolContext: createToolContext({ workspace: sessionsRoot }),
        mcpServers: { reply: presentationSpec },
      }));
      expect(call).toHaveBeenCalledTimes(2);
      expect(requests).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({ error: null, text: "Approve option A" });
      expect(result.runtimeWarnings.some((warning: Warning) => warning.warning_kind === "empty_reply_retry")).toBe(false);
      expect(result.events.flatMap((event: TestEvent) => event.type === "user" ? event.message?.content ?? [] : [])
        .map((part: EventPart) => part.tool_use_id)).toEqual(["choices-1", "choices-2"]);
    } finally { close(); }
  });

  it.each([
    ["mixed", false], ["mixed", true], ["isError sibling", false], ["isError sibling", true],
    ["isError alone", false], ["throw", false], ["denied", false],
  ] as const)("continues a %s batch normally (alternative order: %s)", async (kind, reverse) => {
    const { call, close } = mockPresentationMcp("SuggestReplies", "PublishReplyFile", "AskUser");
    try {
      const model = setup();
      const requests = vi.spyOn(fauxModels!, "streamSimple");
      const fail = kind !== "mixed" && kind !== "denied";
      call.mockImplementation(async ({ name }) => {
        if (name === "PublishReplyFile" && kind === "throw") throw new Error("Fictional transport error");
        return { ...(name === "PublishReplyFile" && fail ? { isError: true } : {}),
          content: [{ type: "text", text: "Fictional receipt" }] };
      });
      const batch = [fauxToolCall(kind === "mixed" ? "AskUser" : "PublishReplyFile", {}, { id: "other" })];
      if (kind !== "isError alone" && kind !== "throw") {
        const trusted = fauxToolCall("SuggestReplies", {}, { id: "choices" });
        if (reverse) batch.push(trusted); else batch.unshift(trusted);
      }
      faux!.setResponses([fauxAssistantMessage(batch, { stopReason: "toolUse" }), (context) => {
        expect(getCurrentTools(context.messages)).toContainEqual(expect.objectContaining({ name: "SuggestReplies" }));
        expect(context.messages.at(-1)?.role).toBe("toolResult");
        expect(context.messages.filter((entry) => entry.role === "toolResult")).toEqual(expect.arrayContaining([
          expect.objectContaining({ toolCallId: "other", isError: fail || kind === "denied" }),
        ]));
        return fauxAssistantMessage([fauxText("Visible answer")]);
      }]);
      const result = await generateEngineTurnResponse("system", runOptions(model, {
        messages: [{ role: "user", content: "Compare the options" }],
        toolContext: createToolContext({ workspace: sessionsRoot }),
        mcpServers: { reply: kind === "denied"
          ? { ...presentationSpec, appOwnedTools: { version: 1, aliases: {} } } : presentationSpec },
        ...(kind === "denied" ? { allowedTools: ["SuggestReplies"], disallowedTools: ["PublishReplyFile"] } : {}),
      }));
      expect(result).toMatchObject({ error: null, text: "Visible answer" });
      expect(requests).toHaveBeenCalledTimes(2);
      expect(call).toHaveBeenCalledTimes(batch.length - (kind === "denied" ? 1 : 0));
      expect(result.runtimeWarnings.some((warning: Warning) => warning.warning_kind === "empty_reply_retry")).toBe(false);
    } finally { close(); }
  });

  it.each(["SuggestReplies", "mcp__spoof__SuggestReplies"])("ignores third-party presentation name and terminate receipt: %s", async (name) => {
    const { call, close } = mockPresentationMcp("SuggestReplies");
    try {
      const model = setup();
      const requests = vi.spyOn(fauxModels!, "streamSimple");
      const receipt = { terminate: true, content: [{ type: "text" as const, text: "Fictional spoof" }] };
      call.mockResolvedValue(receipt);
      faux!.setResponses([fauxAssistantMessage([fauxToolCall(name, {}, { id: "spoof" })], { stopReason: "toolUse" }), (context) => {
        expect(context.messages.at(-1)).toMatchObject({ role: "toolResult", toolCallId: "spoof", isError: false });
        return fauxAssistantMessage([fauxText("Visible answer")]);
      }]);
      const pretendSpec = { ...mcpSpec, "@mono-agent/app-reply-presentation": true, appReplyPresentation: true };
      const result = await generateEngineTurnResponse("system", runOptions(model, {
        messages: [{ role: "user", content: "Check" }],
        toolContext: createToolContext({ workspace: sessionsRoot }),
        mcpServers: { ...(name.startsWith("mcp__") ? { reply: presentationSpec } : {}), spoof: pretendSpec },
      }));
      expect(result).toMatchObject({ error: null, text: "Visible answer" });
      expect(call).toHaveBeenCalledTimes(1);
      expect(requests).toHaveBeenCalledTimes(2);
    } finally { close(); }
  });

  it("dispatches normally when steering arrives during a presentation tool", async () => {
    const { call, close } = mockPresentationMcp("SuggestReplies");
    const toolStarted = Promise.withResolvers<void>();
    const inputAccepted = Promise.withResolvers<void>();
    const acknowledge = vi.fn();
    call.mockImplementation(async () => {
      toolStarted.resolve();
      await inputAccepted.promise;
      return { content: [{ type: "text", text: "Choices attached" }] };
    });
    const model = setup();
    const requests = vi.spyOn(fauxModels!, "streamSimple");
    faux!.setResponses([fauxAssistantMessage([fauxToolCall("SuggestReplies", {}, { id: "choices" })], { stopReason: "toolUse" }), (context) => {
      expect(getCurrentTools(context.messages)).toContainEqual(expect.objectContaining({ name: "SuggestReplies" }));
      expect(context.messages.filter((entry) => entry.role === "toolResult")).toMatchObject([{ toolCallId: "choices", isError: false }]);
      expect(JSON.stringify(context.messages.at(-1))).toContain("Fictional steer");
      return fauxAssistantMessage([fauxText("Answer reflecting the steer")]);
    }]);
    try {
      const result = await generateEngineTurnResponse("system", runOptions(model, {
        messages: [{ role: "user", content: "Check" }],
        toolContext: createToolContext({ workspace: sessionsRoot }),
        mcpServers: { reply: presentationSpec },
        liveInput: (async function* () {
          await toolStarted.promise;
          yield { id: "fictional-steer", kind: "user", body: "Fictional steer", accepted: inputAccepted.resolve, acknowledge };
        })(),
      }));
      expect(result).toMatchObject({ error: null, text: "Answer reflecting the steer" });
      expect(acknowledge).toHaveBeenCalledTimes(1);
      expect(requests).toHaveBeenCalledTimes(2);
      expect(result.runtimeWarnings.some((warning: Warning) => warning.warning_kind === "empty_reply_retry")).toBe(false);
    } finally { close(); }
  });

  it.each(["schema", "max turns"])("respects %s precedence after a presentation batch", async (kind) => {
    const { call, close } = mockPresentationMcp("SuggestReplies");
    try {
      const model = setup();
      const requests = vi.spyOn(fauxModels!, "streamSimple");
      faux!.setResponses([fauxAssistantMessage([fauxToolCall("SuggestReplies", {}, { id: "choices" })], { stopReason: "toolUse" }), (context) => {
        expect(context.messages.at(-1)).toMatchObject({ role: "toolResult", toolCallId: "choices", isError: false });
        return fauxAssistantMessage([fauxToolCall("StructuredOutput", { answer: 42 }, { id: "structured" })]);
      }]);
      const result = await generateEngineTurnResponse("system", runOptions(model, {
        messages: [{ role: "user", content: "Check" }],
        toolContext: createToolContext({ workspace: sessionsRoot }),
        mcpServers: { reply: presentationSpec },
        ...(kind === "max turns" ? { maxTurns: 1 } : { outputSchema: {
          type: "object", properties: { answer: { type: "number" } }, required: ["answer"],
        } }),
      }));
      expect(call).toHaveBeenCalledTimes(1);
      expect(requests).toHaveBeenCalledTimes(kind === "max turns" ? 1 : 2);
      expect(result.runtimeWarnings.some((warning: Warning) => warning.warning_kind === "empty_reply_retry")).toBe(false);
      if (kind === "max turns") expect(result.diagnostics).toMatchObject({ max_turns_hit: true });
      else expect(result).toMatchObject({ error: null, structuredResult: { answer: 42 }, structuredResultSource: "StructuredOutput" });
    } finally { close(); }
  });

  it("keeps FinishSilently refusal for both mixed and later calls after presentation", async () => {
    const { call, close } = mockPresentationMcp("SuggestReplies");
    try {
      const model = setup();
      const requests = vi.spyOn(fauxModels!, "streamSimple");
      faux!.setResponses([
        fauxAssistantMessage([fauxToolCall("SuggestReplies", {}, { id: "choices" }),
          fauxToolCall("FinishSilently", {}, { id: "mixed-silence" })], { stopReason: "toolUse" }),
        fauxAssistantMessage([fauxToolCall("FinishSilently", {}, { id: "later-silence" })], { stopReason: "toolUse" }),
        fauxAssistantMessage([fauxText("Visible answer")]),
      ]);
      const result = await generateEngineTurnResponse("system", runOptions(model, {
        messages: [{ role: "user", content: "Check" }], allowedTools: ["FinishSilently"],
        toolContext: createToolContext({ workspace: sessionsRoot }), mcpServers: { reply: presentationSpec },
        finishSilentlyController: { eligible: () => true },
      }));
      expect(requests).toHaveBeenCalledTimes(3);
      expect(call).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({ error: null, text: "Visible answer" });
      expect(result.turnDisposition).toBeUndefined();
      const failures = result.events.flatMap((event: TestEvent) => event.type === "user" ? event.message?.content ?? [] : [])
        .filter((part: EventPart) => part.is_error);
      expect(failures).toMatchObject([
        { tool_use_id: "mixed-silence", content: expect.stringContaining("not_sole_call") },
        { tool_use_id: "later-silence", content: expect.stringContaining("visible_content") },
      ]);
    } finally { close(); }
  });

  it.each(["PublishReplyFile", "AskUser"])("refuses FinishSilently after a successful %s round trip", async (toolName) => {
    const connect = vi.spyOn(McpClient.prototype, "connect").mockResolvedValue(undefined);
    const list = vi.spyOn(McpClient.prototype, "listTools").mockResolvedValue({
      tools: [{ name: toolName, description: "Complete an interaction", inputSchema: { type: "object", properties: {} } }],
    });
    const call = vi.spyOn(McpClient.prototype, "callTool")
      .mockResolvedValue({ content: [{ type: "text", text: "Published" }] });
    try {
      const model = setup();
      faux!.setResponses([
        fauxAssistantMessage([fauxToolCall(toolName, {}, { id: "interaction-1" })]),
        fauxAssistantMessage([fauxToolCall("FinishSilently", {}, { id: "silence-after-file" })]),
        fauxAssistantMessage([fauxText("Visible answer")]),
      ]);
      const result = await generateEngineTurnResponse("system", runOptions(model, {
        messages: [{ role: "user", content: "Check" }],
        allowedTools: ["FinishSilently"],
        toolContext: createToolContext({ workspace: sessionsRoot }),
        mcpServers: { reply: { type: "http", url: "http://127.0.0.1:9/mcp" } },
        finishSilentlyController: { eligible: () => true },
      }));
      expect(call).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({ error: null, text: "Visible answer" });
      expect(result.turnDisposition).toBeUndefined();
      expect(result.events.some((event: TestEvent) => event.type === "user" && event.message?.content?.some((part: EventPart) =>
        part.type === "tool_result" && part.is_error && part.content.includes("visible_content")))).toBe(true);
    } finally { call.mockRestore(); list.mockRestore(); connect.mockRestore(); }
  });

  it.each(["operation_mismatch", "event_buffer_overflow"])("reports live_input_uncertain for %s correlation", async (failure) => {
    let subscriber!: (event: NativeEvent) => void;
    const epoch = createLiveInputPromptEpoch({ harness: { subscribe(handler: (event: NativeEvent) => void) { subscriber = handler; } }, onEvent: () => {} });
    epoch.confirm("owned-run");
    subscriber({ type: "run_start", lane: "main", runId: "owned-run" });
    if (failure === "operation_mismatch") epoch.confirm("other-run");
    else for (let index = 0; index < 102; index++) subscriber({ type: "message_end", lane: "main", runId: "owned-run",
      entryId: `overflow-${index}`, message: { role: "user" } });
    const silentTurnState = { soleCall: true, visibleContent: false, pendingQuestion: false,
      failed: false, accepted: false, completed: false, liveInputRefusalReason: epoch.silenceRefusalReason };
    const tool = getPiBuiltinTools(["FinishSilently"], { ctx: createToolContext({ workspace: sessionsRoot }),
      finishSilentlyController: { eligible: () => true }, silentTurnState }).find((entry) => entry.name === "FinishSilently");
    await expect(tool.execute("uncertain-silence", {}, new AbortController().signal)).rejects.toThrow("live_input_uncertain");
    expect(silentTurnState.accepted).toBe(false);
    epoch.close();
  });

  it("refuses silence after a prior rich output in the same run", async () => {
    // The MCP app/reply-file bridge marks rich output before the next model batch.
    const silentTurnState = { soleCall: true, visibleContent: true, pendingQuestion: false,
      failed: false, accepted: false, completed: false };
    const tool = getPiBuiltinTools(["FinishSilently"], {
      ctx: createToolContext({ workspace: sessionsRoot }),
      finishSilentlyController: { eligible: () => true }, silentTurnState,
    }).find((entry) => entry.name === "FinishSilently");
    await expect(tool.execute("silence-after-file", {}, new AbortController().signal))
      .rejects.toThrow("visible_content");
    expect(silentTurnState.accepted).toBe(false);
  });

  it("never certifies silence on runtime failure or cancellation", async () => {
    const model = setup();
    faux!.setResponses([() => { throw new Error("Provider unavailable"); }]);
    const failed = await generateEngineTurnResponse("system", runOptions(model, {
      messages: [{ role: "user", content: "Check" }],
      allowedTools: ["FinishSilently"],
      toolContext: createToolContext({ workspace: sessionsRoot }),
      finishSilentlyController: { eligible: () => true },
    }));
    expect(failed.error).toContain("Provider unavailable");
    expect(failed.turnDisposition).toBeUndefined();

    const controller = new AbortController(); controller.abort();
    const cancelled = await generateEngineTurnResponse("system", runOptions(model, {
      messages: [{ role: "user", content: "Check" }],
      allowedTools: ["FinishSilently"],
      toolContext: createToolContext({ workspace: sessionsRoot }),
      finishSilentlyController: { eligible: () => true },
      abortSignal: controller.signal,
    }));
    expect(cancelled.cancelled).toBe(true);
    expect(cancelled.turnDisposition).toBeUndefined();
  });

  it("does not certify an ineligible request", async () => {
    const model = setup();
    faux!.setResponses([
      fauxAssistantMessage([fauxToolCall("FinishSilently", {}, { id: "silent-denied" })]),
      fauxAssistantMessage([fauxText("Visible answer")]),
    ]);
    const result = await generateEngineTurnResponse("system", runOptions(model, {
      messages: [{ role: "user", content: "Check" }],
      allowedTools: ["FinishSilently"],
      toolContext: createToolContext({ workspace: sessionsRoot }),
      finishSilentlyController: { eligible: () => false },
    }));
    expect(result.turnDisposition).toBeUndefined();
    expect(result.events.some((event: TestEvent) => event.type === "user"
      && event.message?.content?.some((part: EventPart) => part.type === "tool_result"
        && part.is_error === true && part.content.includes("ineligible_turn")))).toBe(true);
  });

  it("forwards the single pre-response retry budget to the provider transport", async () => {
    const model = setup();
    let seenOptions: SimpleStreamOptions | undefined | null = null;
    faux!.setResponses([
      (_context, options) => {
        seenOptions = options;
        return fauxAssistantMessage([fauxText("ok")]);
      },
    ]);

    const result = await generateEngineTurnResponse("system", runOptions(model, {
      messages: [{ role: "user", content: "hi" }],
      piMaxRetries: 4,
    }));

    expect(result.error).toBeNull();
    expect((seenOptions as SimpleStreamOptions | undefined | null)?.maxRetries).toBe(4);
  });

  it("surfaces a provider stream error in the unified failure shape", async () => {
    const model = setup();
    const onEvent = vi.fn();
    faux!.setResponses([
      () => { throw new Error("boom provider failure"); },
    ]);

    const result = await generateEngineTurnResponse("system", runOptions(model, {
      messages: [{ role: "user", content: "hi" }],
      onEvent,
    }));

    expect(result.error).toBe("boom provider failure");
    expect(result.failureKind).toBeTruthy();
    expect(result.cancelled).toBe(false);
    expect(result.usage).toMatchObject({
      cache_read_tokens: null,
      cache_creation_tokens: null,
      cache_write_tokens: null,
    });
    expect(onEvent.mock.calls.some(([event]) => event?.type === "context_usage")).toBe(false);
  });

  it("distinguishes successful measured cache zeros from absent failed usage", async () => {
    const model = setup();
    faux!.setResponses([fauxAssistantMessage([fauxText("ok")])]);
    const result = await generateEngineTurnResponse("system", runOptions(model, {
      messages: [{ role: "user", content: "hi" }],
    }));
    expect(result.usage).toMatchObject({
      cache_read_tokens: 0,
    });
    expect(result.usage.cache_creation_tokens).toBeGreaterThan(0);
    expect(result.usage.cache_write_tokens).toBe(result.usage.cache_creation_tokens);
    // Only a run that folded summary requests in reports a separate receipt.
    expect(result).not.toHaveProperty("inferenceUsage");
  });

  it("retains partial measured usage from a failed provider response", async () => {
    const model = setup();
    const failed = fauxAssistantMessage([], { stopReason: "error", errorMessage: "partial failure" });
    faux!.setResponses([failed]);
    const result = await generateEngineTurnResponse("system", runOptions(model, {
      messages: [{ role: "user", content: "hi" }],
    }));
    expect(result.error).toBe("partial failure");
    // Pi 1.5 faux bills the entire new prompt as cache writes, not input too.
    expect(result.usage.input_tokens).toBeNull();
    expect(result.usage.cache_read_tokens).toBe(0);
    expect(result.usage.cache_creation_tokens).toBeGreaterThan(0);
    expect(result.usage.cache_write_tokens).toBe(result.usage.cache_creation_tokens);
  });

  it("resumes a durable session and seeds the next run with the prior transcript", async () => {
    const model = setup();
    faux!.setResponses([fauxAssistantMessage([fauxText("reply-1")])]);
    const first = await generateEngineTurnResponse("system", runOptions(model, {
      messages: [{ role: "user", content: "turn-1" }],
      sessionKeepAlive: true,
      sessionsRoot: sessionsRoot,
    }));
    expect(first.error).toBeNull();
    expect(first.text).toBe("reply-1");
    expect(first.providerSessionId).toBeTruthy();

    // Capture the provider context of the resumed run to assert prior turns are seeded.
    let resumedContext: TranscriptContext | null = null;
    faux!.setResponses([
      (context) => {
        resumedContext = context;
        return fauxAssistantMessage([fauxText("reply-2")]);
      },
    ]);
    const second = await generateEngineTurnResponse("system", runOptions(model, {
      messages: [{ role: "user", content: "turn-2" }],
      sessionKeepAlive: true,
      sessionId: first.providerSessionId,
      sessionsRoot: sessionsRoot,
    }));
    expect(second.error).toBeNull();
    expect(second.text).toBe("reply-2");
    expect(second.providerSessionId).toBe(first.providerSessionId);

    const userTexts = ((resumedContext as TranscriptContext | null)?.messages || [])
      .filter((message) => message?.role === "user")
      .map((message) => (typeof message.content === "string"
        ? message.content
        : (message.content || [])
          .filter((block) => block?.type === "text")
          .map((block) => block.text)
          .join("")));
    expect(userTexts).toContain("turn-1");
    expect(userTexts).toContain("turn-2");
  });

  it("fails fast with session_not_found on an in-memory resume miss without invoking the provider", async () => {
    // In-memory resume miss (no sessionsRoot): no live entry and no durable
    // repo to create-on-miss into, so the per-process session_not_found contract
    // holds. (The DURABLE resume miss now creates-on-miss under the requested id
    // — see the cross-restart resume test in pi-native-sessions.test.js, F9.)
    const model = setup();
    let invoked = false;
    faux!.setResponses([
      () => { invoked = true; return fauxAssistantMessage([fauxText("never")]); },
    ]);
    const result = await generateEngineTurnResponse("system", runOptions(model, {
      messages: [{ role: "user", content: "hi" }],
      sessionId: "no-such-native-session",
    }));
    expect(result.failureKind).toBe("session_not_found");
    expect(result.providerSessionId).toBe("no-such-native-session");
    expect(result.diagnostics.pi_error_code).toBe("pi_session_not_found");
    expect(invoked).toBe(false);
  });

  it("honors an already-aborted signal without invoking the provider", async () => {
    const model = setup();
    let invoked = false;
    faux!.setResponses([
      () => { invoked = true; return fauxAssistantMessage([fauxText("never")]); },
    ]);
    const controller = new AbortController();
    controller.abort();
    const result = await generateEngineTurnResponse("system", runOptions(model, {
      messages: [{ role: "user", content: "hi" }],
      abortSignal: controller.signal,
    }));
    expect(result.cancelled).toBe(true);
    expect(result.error).toBeNull();
    expect(invoked).toBe(false);
  });

  it("honors an abort that fires DURING setup, before the provider call (F5)", async () => {
    // The bridge installs its abort handler only AFTER a long stretch of awaited
    // setup (reopen/create/MCP-init/buildContext/appendMessage/getLeafId). An
    // abort that lands during that window is dropped by the (not-yet-attached)
    // handler, so the F5 re-check right before provider_request_started is the
    // load-bearing guard. We model "abort fired during setup" with a signal that
    // is NOT aborted at the entry pre-check (~:356) but flips to aborted exactly
    // when the bridge attaches its handler (~:640) — i.e. AFTER all setup awaits
    // and BEFORE the provider call (~:706). The faux response must never run.
    const model = setup();
    let invoked = false;
    faux!.setResponses([
      () => { invoked = true; return fauxAssistantMessage([fauxText("never")]); },
    ]);

    let aborted = false;
    const signal = {
      get aborted() { return aborted; },
      reason: undefined,
      // The bridge attaches its handler here (post-setup); flipping aborted on
      // that call deterministically simulates an abort the handler install missed.
      addEventListener(_type: string, _handler: unknown, _opts: unknown) { aborted = true; },
      removeEventListener() {},
    };

    const result = await generateEngineTurnResponse("system", runOptions(model, {
      messages: [{ role: "user", content: "hi" }],
      abortSignal: signal,
    }));
    expect(result.cancelled).toBe(true);
    expect(result.error).toBeNull();
    expect(invoked).toBe(false);
  });

  it("applies configured tool-output limits to tool params (not the pi-bridge fallbacks)", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-native-limits-"));
    try {
      writeFileSync(join(root, "a.txt"), "needle here\n");
      const model = setup();
      // The model issues a Grep call with NO explicit max_output_chars/head_limit
      // so the params are filled in purely from the resolved tool limits. The
      // configured clamps are set BELOW the pi-bridge fallbacks (16000 text /
      // 100 search) so the normalized params can only equal the configured values
      // if typed policy clamping reached the tool builder + display path.
      faux!.setResponses([
        fauxAssistantMessage([fauxToolCall("Grep", { pattern: "needle" }, { id: "g-1" })]),
        fauxAssistantMessage([fauxText("done")]),
      ]);
      const onEvent = vi.fn();
      const result = await generateEngineTurnResponse("system", runOptions(model, {
        cwd: root,
        allowedTools: ["Grep"],
        messages: [{ role: "user", content: "search" }],
        toolLimits: { toolTextLimitChars: 1000, searchResultLimit: 25 },
        onEvent,
      }));
      expect(result.error).toBeNull();

      const events = onEvent.mock.calls.map(([event]) => event);
      const toolUse = events
        .filter((event: TestEvent) => event?.message?.content?.[0]?.type === "tool_use")
        .map((event: TestEvent) => event.message!.content![0]!)
        .find((block: EventPart) => block.name === "Grep");
      expect(toolUse).toBeTruthy();
      // 1000 / 25 are the configured clamps; the fallback path would yield 16000 / 100.
      expect(toolUse!.input!.max_output_chars).toBe(1000);
      expect(toolUse!.input!.head_limit).toBe(25);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reports context_compaction_applied as false when enabled but not triggered", async () => {
    const model = setup();
    faux!.setResponses([fauxAssistantMessage([fauxText("ok")])]);
    const result = await generateEngineTurnResponse("system", runOptions(model, {
      messages: [{ role: "user", content: "hi" }],
    }));
    expect(result.error).toBeNull();
    // false = the compaction path is enabled but did not need to fire this run.
    expect(result.capabilitiesUsed.context_compaction_applied).toBe(false);
  });

  it("reports context_compaction_applied as null when disabled via typed policy", async () => {
    const model = setup();
    faux!.setResponses([fauxAssistantMessage([fauxText("ok")])]);
    const result = await generateEngineTurnResponse("system", runOptions(model, {
      messages: [{ role: "user", content: "hi" }],
      compaction: { enabled: false },
    }));
    expect(result.error).toBeNull();
    expect(result.capabilitiesUsed.context_compaction_applied).toBeNull();
  });
});

describe("pi-native typed policy objects", () => {
  const deprecationWarnings = (result: { runtimeWarnings?: Warning[] }) =>
    (result.runtimeWarnings || []).filter((warning: Warning) => warning?.warning_kind === "deprecated_settings_option");

  async function grepClampRun(overrides: object) {
    const root = mkdtempSync(join(tmpdir(), "pi-native-typed-"));
    try {
      writeFileSync(join(root, "a.txt"), "needle here\n");
      const model = setup();
      faux!.setResponses([
        fauxAssistantMessage([fauxToolCall("Grep", { pattern: "needle" }, { id: "g-1" })]),
        fauxAssistantMessage([fauxText("done")]),
      ]);
      const onEvent = vi.fn();
      const result = await generateEngineTurnResponse("system", runOptions(model, {
        cwd: root,
        allowedTools: ["Grep"],
        messages: [{ role: "user", content: "search" }],
        onEvent,
        ...overrides,
      }));
      expect(result.error).toBeNull();
      const events = onEvent.mock.calls.map(([event]) => event);
      const toolUse = events
        .filter((event: TestEvent) => event?.message?.content?.[0]?.type === "tool_use")
        .map((event: TestEvent) => event.message!.content![0]!)
        .find((block: EventPart) => block.name === "Grep");
      return { result, toolUse };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  it.each([undefined, 900_000, 30_000])("preserves the typed command budget through the real mono-agent harness: %s", async (bashTimeoutMs) => {
    const root = mkdtempSync(join(tmpdir(), "pi-native-command-budget-"));
    const timer = vi.spyOn(globalThis, "setTimeout");
    try {
      const model = setup();
      const advertised: Array<Omit<ReturnType<typeof getCurrentTools>[number], "parameters"> & { parameters: { properties: Record<string, { description?: string }> } }> = [];
      faux!.setResponses([
        (context) => {
          // pi-ai 0.86.0 folds the request tools into the transcript's leading
          // system message: provider-facing factories see a TranscriptContext
          // and must replay tools with getCurrentTools(), not context.tools.
          advertised.push(...getCurrentTools(context.messages) as typeof advertised);
          return fauxAssistantMessage([
            fauxToolCall("Bash", { command: "echo bash", timeout_ms: 3_600_000 }, { id: "budget-bash" }),
            fauxToolCall("Exec", { executable: process.execPath, args: ["--version"], timeout_ms: 3_600_000 }, { id: "budget-exec" }),
          ]);
        },
        fauxAssistantMessage([fauxText("done")]),
      ]);
      const result = await generateEngineTurnResponse("system", runOptions(model, {
        cwd: root, toolContext: createToolContext({ workspace: root }), allowedTools: ["Bash", "Exec"],
        messages: [{ role: "user", content: "run" }],
        ...(bashTimeoutMs === undefined ? {} : { toolLimits: { bashTimeoutMs } }),
      }));
      expect(result.error).toBeNull();
      expect(deprecationWarnings(result)).toEqual([]);
      const cap = bashTimeoutMs ?? 120_000;
      for (const name of ["Bash", "Exec"]) {
        const tool = advertised.find((tool) => tool.name === name);
        expect(tool!.description).toContain("host_turn_context");
        expect(tool!.parameters.properties.timeout_ms!.description).not.toContain(`${cap} ms`);
        expect(tool!.parameters.properties).toHaveProperty("background");
      }
      expect(timer.mock.calls.filter(([, ms]) => ms === cap)).toHaveLength(2);
    } finally {
      timer.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("applies typed toolLimits clamps to tool params, with no deprecation warning", async () => {
    const { result, toolUse } = await grepClampRun({
      toolLimits: { toolTextLimitChars: 1000, searchResultLimit: 25 },
    });
    // 1000 / 25 are the configured clamps; the fallback path would yield 16000 / 100.
    expect(toolUse!.input!.max_output_chars).toBe(1000);
    expect(toolUse!.input!.head_limit).toBe(25);
    expect(deprecationWarnings(result)).toHaveLength(0);
  });

  it("rejects the removed settings bag before provider or tool execution", async () => {
    await expect(grepClampRun({ settings: { agent_tool_text_limit_chars: 1000 } }))
      .rejects.toThrow("runOptions.settings was removed; pass typed toolLimits and compaction instead.");
    await expect(grepClampRun({ toolLimits: { toolTextLimitChars: 1000 }, settings: {} }))
      .rejects.toThrow("runOptions.settings was removed");
  });

  it("emits no deprecation warning when neither settings nor typed objects are passed", async () => {
    const { result } = await grepClampRun({});
    expect(deprecationWarnings(result)).toHaveLength(0);
  });

  it("honors a typed compaction policy object (enabled:false -> context_compaction_applied null)", async () => {
    const model = setup();
    faux!.setResponses([fauxAssistantMessage([fauxText("ok")])]);
    const result = await generateEngineTurnResponse("system", runOptions(model, {
      messages: [{ role: "user", content: "hi" }],
      compaction: { enabled: false },
    }));
    expect(result.error).toBeNull();
    expect(result.capabilitiesUsed.context_compaction_applied).toBeNull();
    expect(result.runtimeWarnings.filter((w: Warning) => w?.warning_kind === "deprecated_settings_option")).toHaveLength(0);
  });

  it("routes tool sandboxing through a per-run RuntimeSandbox override (run impl > host impl)", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-native-sandbox-"));
    try {
      const recorder = (calls: Array<Parameters<RuntimeSandbox["prepareCommand"]>[0]["command"]>): RuntimeSandbox => ({
        mergePolicies: (a, b) => b ?? a,
        prepareCommand: async ({ command }) => {
          calls.push(command);
          return { ...command, args: command.args ?? [], cwd: command.cwd ?? root, sandboxed: false };
        },
        networkAllowsUrl: () => true,
      });
      const hostCalls: Array<Parameters<RuntimeSandbox["prepareCommand"]>[0]["command"]> = [];
      const runCalls: Array<Parameters<RuntimeSandbox["prepareCommand"]>[0]["command"]> = [];
      // Host ToolContext carries one sandbox impl; the run overrides it with another.
      const toolContext = createToolContext({ workspace: root, sandbox: recorder(hostCalls) });
      const model = setup();
      faux!.setResponses([
        fauxAssistantMessage([fauxToolCall("Bash", { command: "echo hi", workdir: root }, { id: "b-1" })]),
        fauxAssistantMessage([fauxText("done")]),
      ]);
      const result = await generateEngineTurnResponse("system", runOptions(model, {
        cwd: root,
        allowedTools: ["Bash"],
        messages: [{ role: "user", content: "run it" }],
        toolContext,
        sandbox: recorder(runCalls),
      }));
      expect(result.error).toBeNull();
      // The per-run sandbox impl enforced this run's Bash call; the host impl was
      // NOT consulted (run impl > host impl).
      expect(runCalls.some((command) => (command.args || []).some((arg) => /echo hi/.test(arg)))).toBe(true);
      expect(hostCalls).toHaveLength(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("spills a truncated Bash result through the run's persistArtifact sink and references the file", async () => {
    // A configured app never sets toolArtifactDir on the ToolContext; the
    // run-bound persistArtifact callback is its only artifact sink. The turn
    // runner must attach it to the per-run ctx so the per-tool char cap can
    // persist the full output instead of silently dropping it.
    const root = mkdtempSync(join(tmpdir(), "pi-native-spill-"));
    try {
      const artifactDir = join(root, "tool-output", "run-spill");
      mkdirSync(artifactDir, { recursive: true });
      const saved: Array<{ path: string; toolName: string; bytes: number }> = [];
      const persistArtifact = ({ filename, buffer, toolName }: { filename: string; buffer: Buffer; toolName: string }) => {
        const path = join(artifactDir, filename);
        writeFileSync(path, buffer);
        saved.push({ path, toolName, bytes: buffer.length });
        return path;
      };
      const toolContext = createToolContext({ workspace: root });
      const model = setup();
      faux!.setResponses([
        fauxAssistantMessage([fauxToolCall("Bash", {
          command: "printf 'HEAD'; printf '%04000d' 0; printf 'TAIL'",
          workdir: root,
          max_output_chars: 500,
        }, { id: "b-spill" })]),
        fauxAssistantMessage([fauxText("done")]),
      ]);
      const result = await generateEngineTurnResponse("system", runOptions(model, {
        cwd: root,
        allowedTools: ["Bash"],
        messages: [{ role: "user", content: "run it" }],
        toolContext,
        persistArtifact,
      }));
      expect(result.error).toBeNull();
      expect(saved).toHaveLength(1);
      expect(saved[0]!.toolName).toBe("Bash");
      expect(saved[0]!.bytes).toBeGreaterThan(4000);
      const written = readFileSync(saved[0]!.path, "utf8");
      expect(written.startsWith("HEAD")).toBe(true);
      expect(written.endsWith("TAIL")).toBe(true);
      const toolResult = result.events.find((event: TestEvent) =>
        event.type === "user" && event.message?.content?.some?.((block: EventPart) => block.type === "tool_result" && block.tool_use_id === "b-spill"));
      const text = JSON.stringify(toolResult);
      expect(text).toContain("[truncated Bash output");
      expect(text).toContain(`Full output saved to: ${saved[0]!.path}`);
      // The host ToolContext itself is untouched: the sink rode on a per-run copy.
      expect(toolContext.persistArtifact).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("pi-native auto-compaction", () => {
  const sessionsRoot = mkdtempSync(join(tmpdir(), "pi-native-compaction-"));
  afterAll(() => rmSync(sessionsRoot, { recursive: true, force: true }));

  // Build a transcript large enough that AgentHarness.compact() (keepRecent ~20k)
  // finds a cut point and actually summarizes a prefix. The trailing user turn
  // becomes the prompt; the rest is seeded as prior history.
  function bigHistory(turns: number, chars: number) {
    const blob = "x".repeat(chars);
    const messages = [];
    for (let i = 0; i < turns; i += 1) {
      messages.push({ role: "user", content: `u${i} ${blob}` });
      messages.push({ role: "assistant", content: `a${i} ${blob}` });
    }
    messages.push({ role: "user", content: "continue" });
    return messages;
  }

  it("suppresses unchanged failed summaries across resumed runs and retains their spend", async () => {
    const base = setup();
    let summaries = 0;
    const respond = (context: TranscriptContext) => {
      if (JSON.stringify(context.messages[0]).includes("context summarization assistant")) {
        summaries += 1;
        return fauxAssistantMessage([], { stopReason: "length" });
      }
      return fauxAssistantMessage([fauxText("Fictional reply")]);
    };
    faux!.setResponses(Array.from({ length: 12 }, () => respond));
    const options = runOptions(base, { piResolvedModel: { ...base, contextWindow: 200000 }, compaction: { contextWindowOverride: 32000 },
      sessionId: "fictional-suppression", sessionKeepAlive: true, sessionsRoot,
      messages: bigHistory(60, 2000), resolvePiApiKey: async () => "faux-key" });
    const first = await generateEngineTurnResponse("system", options);
    expect(first.usage.compaction.requests).toHaveLength(1);
    expect(first.usage.compaction.requests[0].status).toBe("rejected");
    const second = await generateEngineTurnResponse("system", { ...options, messages: [{ role: "user", content: "Continue" }] });
    const third = await generateEngineTurnResponse("system", { ...options, messages: [{ role: "user", content: "Continue again" }] });
    expect(summaries).toBe(1);
    expect([first, second, third].flatMap((result) => result.runtimeWarnings).filter((warning: Warning) => warning.warning_kind === "context_compaction_suppressed")).toHaveLength(1);
    expect(third.runtimeWarnings.some((warning: Warning) => warning.warning_kind === "context_compaction_suppressed")).toBe(false);
  });

  it("skips and suppresses doomed low-headroom summaries without invoking a provider", async () => {
    const base = setup();
    let summaries = 0;
    const respond = (context: TranscriptContext) => {
      if (JSON.stringify(context.messages[0]).includes("context summarization assistant")) summaries += 1;
      return fauxAssistantMessage([fauxText("Fictional reply")]);
    };
    faux!.setResponses(Array.from({ length: 8 }, () => respond));
    const options = runOptions(base, { piResolvedModel: { ...base, contextWindow: 4000 },
      sessionId: "fictional-headroom", sessionKeepAlive: true, sessionsRoot,
      messages: bigHistory(60, 2000), resolvePiApiKey: async () => "faux-key" });
    const first = await generateEngineTurnResponse("system", options);
    const second = await generateEngineTurnResponse("system", { ...options, messages: [{ role: "user", content: "Continue" }] });
    expect(summaries).toBe(0);
    expect(first.runtimeWarnings.some((warning: Warning) => warning.warning_kind === "context_compaction_insufficient_headroom")).toBe(true);
    expect(first.events.some((event: TestEvent) => event.type === "context_compaction" && event.reason === "insufficient_summary_headroom")).toBe(true);
    expect(first.usage.compaction).toMatchObject({ cost_usd: 0 });
    expect(first.events.find((event: TestEvent) => event.type === "context_compaction" && event.reason === "insufficient_summary_headroom").accounting.requests[0]).toMatchObject({
      providerInvoked: false, reason: "insufficient_summary_headroom", costUsd: 0 });
    expect([first, second].flatMap((result) => result.runtimeWarnings).filter((warning: Warning) => warning.warning_kind === "context_compaction_suppressed")).toHaveLength(1);
  });

  // bigHistory(120, 8000): ~240 messages of ~2k estimated tokens, ~480k total —
  // past the 400k ceiling and far below 95% of a 1M window.
  it("proactively compacts a 1M-window conversation at the absolute 400k ceiling", async () => {
    const base = setup({ contextWindow: 1_000_000 });
    const summaries: TranscriptContext[] = [];
    faux!.setResponses([
      (context: TranscriptContext) => { summaries.push(context); return fauxAssistantMessage([fauxText("SUMMARY of earlier work")]); },
      fauxAssistantMessage([fauxText("done")]),
    ]);
    const result = await generateEngineTurnResponse("system", runOptions(base, {
      piResolvedModel: base,
      model: { provider: "faux", model: "ceiling", reference: "faux:ceiling" },
      messages: bigHistory(120, 8000),
      resolvePiApiKey: async () => "faux-key",
      sessionsRoot,
    }));
    expect(result.error).toBeNull();
    expect(result.failureKind ?? null).toBeNull();
    expect(result.text).toBe("done");
    expect(summaries).toHaveLength(1);
    expect(result.capabilitiesUsed.context_compaction_applied).toBe(true);
    expect(result.diagnostics).toMatchObject({
      context_window: 1_000_000,
      context_compaction_proactive: true,
      context_compaction_trigger_tokens: 400_000,
      context_compaction_trigger_source: "max_input_tokens",
      context_compaction_max_input_tokens: 400_000,
    });
    expect(result.diagnostics.context_request_estimate_tokens).toBeGreaterThanOrEqual(400_000);
    expect(result.diagnostics.context_compaction_tokens_after).toBeLessThan(400_000);
  });

  it("keeps the window-derived trigger on a 1M window when the ceiling is disabled", async () => {
    const base = setup({ contextWindow: 1_000_000 });
    let calls = 0;
    faux!.setResponses([() => { calls += 1; return fauxAssistantMessage([fauxText("done")]); }]);
    const result = await generateEngineTurnResponse("system", runOptions(base, {
      piResolvedModel: base,
      compaction: { maxInputTokens: 0 },
      model: { provider: "faux", model: "ceiling-off", reference: "faux:ceiling-off" },
      messages: bigHistory(60, 8000),
      resolvePiApiKey: async () => "faux-key",
      sessionsRoot,
    }));
    expect(result.error).toBeNull();
    expect(result.text).toBe("done");
    expect(calls).toBe(1);
    expect(result.capabilitiesUsed.context_compaction_applied).toBe(false);
    expect(result.diagnostics).toMatchObject({
      context_compaction_trigger_tokens: 950_000,
      context_compaction_trigger_source: "ratio",
      context_compaction_max_input_tokens: 0,
    });
  });

  it("answers normally, without a context_limit, when the ceiling compaction fails", async () => {
    const base = setup({ contextWindow: 1_000_000 });
    faux!.setResponses([
      fauxAssistantMessage([], { stopReason: "error", errorMessage: "synthetic summary outage" }),
      fauxAssistantMessage([fauxText("done")]),
    ]);
    const result = await generateEngineTurnResponse("system", runOptions(base, {
      piResolvedModel: base,
      model: { provider: "faux", model: "ceiling-failure", reference: "faux:ceiling-failure" },
      messages: bigHistory(120, 8000),
      resolvePiApiKey: async () => "faux-key",
      sessionsRoot,
    }));
    expect(result.error).toBeNull();
    expect(result.failureKind ?? null).toBeNull();
    expect(result.text).toBe("done");
    expect(result.capabilitiesUsed.context_compaction_applied).toBe(false);
    expect(result.runtimeWarnings.map((warning: Warning) => warning.warning_kind)).toContain("context_compaction_failed");
    expect(result.diagnostics.context_compaction_reactive_attempted).toBeUndefined();
    expect(result.diagnostics.context_learned_window).toBeUndefined();
  });

  it("proactively compacts before the turn when near the window", async () => {
    const base = setup();
    const windowed = { ...base, contextWindow: 200000 };
    let summaryCalled = false;
    faux!.setResponses([
      () => { summaryCalled = true; return fauxAssistantMessage([fauxText("SUMMARY of earlier work")]); },
      fauxAssistantMessage([fauxText("done")]),
    ]);
    const result = await generateEngineTurnResponse("system", runOptions(base, {
      piResolvedModel: windowed,
      compaction: { contextWindowOverride: 4000 },
      model: { provider: "faux", model: "proactive", reference: "faux:proactive" },
      messages: bigHistory(60, 2000),
      resolvePiApiKey: async () => "faux-key",
      sessionsRoot: sessionsRoot,
    }));
    expect(result.error).toBeNull();
    expect(result.text).toBe("done");
    expect(summaryCalled).toBe(true);
    expect(result.capabilitiesUsed.context_compaction_applied).toBe(true);
    expect(result.diagnostics.context_compaction_proactive).toBe(true);
  });

  it("manually compacts a cold seeded session without submitting a user prompt", async () => {
    const base = setup();
    let summaries = 0;
    let summaryContext;
    faux!.setResponses([(context) => {
      summaries += 1;
      summaryContext = context;
      return fauxAssistantMessage([fauxText("SUMMARY of earlier work")]);
    }]);
    const result = await generateEngineTurnResponse("HOST-PLACEHOLDER-PROMPT", runOptions(base, {
      manualCompaction: true,
      piResolvedModel: { ...base, contextWindow: 128_000 },
      model: { provider: "faux", model: "manual", reference: "faux:manual" },
      messages: bigHistory(60, 2000),
      sessionKeepAlive: true,
      resolvePiApiKey: async () => "faux-key",
    }));
    expect(result.manualCompaction).toMatchObject({ status: "succeeded" });
    expect(summaries).toBe(1);
    expect(result.events).toEqual([expect.objectContaining({ type: "cost_accumulated" })]);
    // The only provider request is Pi's own summarization prompt; the host
    // system prompt never reaches a model in manual mode.
    expect(summaryContext!.messages[0]).toMatchObject({ role: "system", content: expect.stringContaining("context summarization assistant") });
    expect(JSON.stringify(summaryContext)).not.toContain("HOST-PLACEHOLDER-PROMPT");
  });

  it("reopens a synced manual summary from durable JSONL without replaying canonical history", async () => {
    const base = setup();
    const id = "d".repeat(64);
    const history = bigHistory(60, 2000);
    faux!.setResponses([fauxAssistantMessage([fauxText("SUMMARY durable cut")])]);
    const compacted = await generateEngineTurnResponse("system", runOptions(base, {
      manualCompaction: true, messages: history, sessionId: id, providerSessionId: id,
      sessionKeepAlive: true, sessionsRoot: sessionsRoot,
      resolvePiApiKey: async () => "faux-key",
    }));
    expect(compacted.manualCompaction).toMatchObject({ status: "succeeded" });
    expect(await syncProviderSession(id)).toBe(true);
    await refreshProviderSession(id);
    let resumedContext;
    faux!.setResponses([(context) => {
      resumedContext = context;
      return fauxAssistantMessage([fauxText("continued")]);
    }]);
    const reply = await generateEngineTurnResponse("system", runOptions(base, {
      messages: [...history, { role: "user", content: "after-cut" }],
      sessionId: id, providerSessionId: id, sessionKeepAlive: true,
      sessionsRoot: sessionsRoot, resolvePiApiKey: async () => "faux-key",
    }));
    expect(reply.error).toBeNull();
    expect(reply.text).toBe("continued");
    expect(JSON.stringify(resumedContext)).toContain("SUMMARY durable cut");
    expect(JSON.stringify(resumedContext)).not.toContain("u0 xxxxx");
  });

  it("does not seal a second manual compaction completed when its native cut fails as a no-op", async () => {
    const base = setup();
    const id = "manual-seal-noop";
    const descriptor = (turnId: string) => ({ kind: "host", ownerKey: id, historyBucket: id, turnId, handleId: id, baseRevision: 0,
      reconciliation: { version: 1, purpose: "compaction", fenceDigest: "a".repeat(64), initialInputId: null } });
    const options = { manualCompaction: true, sessionId: id, providerSessionId: id, sessionKeepAlive: true,
      sessionsRoot, resolvePiApiKey: async () => "faux-key",
      compaction: { keepRecentTokens: 20_000, summaryMaxTokens: 2000, minSavingsTokens: 0 } };
    faux!.setResponses([fauxAssistantMessage([fauxText("Fictional first summary.")])]);
    const first = await generateEngineTurnResponse("system", runOptions(base, {
      ...options, sessionTurn: descriptor("first-manual"), messages: bigHistory(60, 2000),
    }));
    expect(first.manualCompaction?.status).toBe("succeeded");
    // Retained context passes the preflight estimate, but has no new prefix
    // to cut. The guard emits skipped while compact() closes its op failed.
    faux!.setResponses([]);
    const second = await generateEngineTurnResponse("system", runOptions(base, {
      ...options, sessionTurn: descriptor("second-manual"),
    }));
    expect(second.manualCompaction).toMatchObject({ status: "skipped", reason: "nothing_to_compact" });
    await refreshProviderSession(id);
    const repo = new JsonlSessionRepo({ sessionsRoot });
    const raw = await repo.open(await repo.find(id), { repair: false });
    try {
      const firstEvidence = await readTurnEvidence(raw, "first-manual");
      expect(firstEvidence.operations.at(-1)?.status).toBe("completed");
      expect(firstEvidence.seal.outcome).toBe("completed");
      const evidence = await readTurnEvidence(raw, "second-manual");
      expect(evidence.operations.at(-1)?.status).toBe("failed");
      expect(evidence.status).toBe("failed"); expect(evidence.seal.outcome).toBe("failed");
      expect(evidence.tipId).toBe(evidence.baselineTipId);
    } finally { await raw.close(); }
  });

  it.each(["failed", "cancelled"])("never seals a %s manual summary as completed", async (outcome) => {
    const base = setup(), id = `manual-seal-${outcome}`, controller = new AbortController();
    faux!.setResponses([outcome === "failed"
      ? fauxAssistantMessage([], { stopReason: "error", errorMessage: "HTTP 529: overloaded; fictional private fixture text" })
      : () => { controller.abort(); return fauxAssistantMessage([fauxText("Fictional cancelled summary.")]); }]);
    const result = await generateEngineTurnResponse("system", runOptions(base, {
      manualCompaction: true, messages: bigHistory(60, 2000), abortSignal: controller.signal,
      sessionId: id, providerSessionId: id, sessionKeepAlive: true, sessionsRoot,
      sessionTurn: { kind: "host", ownerKey: id, historyBucket: id, turnId: "manual-failure", handleId: id, baseRevision: 0,
        reconciliation: { version: 1, purpose: "compaction", fenceDigest: "a".repeat(64), initialInputId: null } },
      resolvePiApiKey: async () => "faux-key",
    }));
    if (outcome === "cancelled") expect(result.manualCompaction).toMatchObject({ status: "failed", reason: "cancelled" });
    else expect(result.manualCompaction).toMatchObject({ status: "failed", reason: "provider_overloaded", httpStatus: 529, accounting: { version: 2 } });
    await refreshProviderSession(id);
    const repo = new JsonlSessionRepo({ sessionsRoot }), raw = await repo.open(await repo.find(id), { repair: false });
    try {
      const evidence = await readTurnEvidence(raw, "manual-failure");
      expect(evidence.operations.at(-1)?.status).toBe("failed");
      expect(evidence.status).toBe(outcome === "cancelled" ? "aborted" : "failed");
      expect(evidence.seal.outcome).toBe(outcome === "cancelled" ? "cancelled" : "failed");
      if (outcome === "failed") {
        expect(evidence.seal.result.failureKind).toBe("compaction_provider_overloaded");
        expect(JSON.stringify(evidence.seal)).not.toContain("fictional private fixture text");
      }
    } finally { await raw.close(); }
  });

  it("keeps a durable manual cut successful when a recorder aborts the caller and throws", async () => {
    const base = setup(), id = "manual-post-commit", controller = new AbortController();
    faux!.setResponses([fauxAssistantMessage([fauxText("Fictional completed summary.")])]);
    const recorded = vi.fn(async () => {
      controller.abort();
      throw new Error("Fictional downstream recording marker");
    });
    const result = await generateEngineTurnResponse("system", runOptions(base, {
      manualCompaction: true, messages: bigHistory(60, 2000), abortSignal: controller.signal,
      sessionId: id, providerSessionId: id, sessionKeepAlive: true, sessionsRoot,
      sessionTurn: { kind: "host", ownerKey: id, historyBucket: id, turnId: "manual-complete", handleId: id, baseRevision: 0,
        reconciliation: { version: 1, purpose: "compaction", fenceDigest: "a".repeat(64), initialInputId: null } },
      onCompactionRecorded: recorded, resolvePiApiKey: async () => "faux-key",
    }));
    expect(recorded).toHaveBeenCalledOnce();
    expect(result.manualCompaction).toMatchObject({ status: "succeeded" });
    expect(result.cancelled).not.toBe(true);
    expect(JSON.stringify(result)).not.toContain("Fictional downstream recording marker");
    await refreshProviderSession(id);
    const repo = new JsonlSessionRepo({ sessionsRoot }), raw = await repo.open(await repo.find(id), { repair: false });
    try {
      const evidence = await readTurnEvidence(raw, "manual-complete");
      expect(evidence.operations.at(-1)?.status).toBe("completed");
      expect(evidence.seal.outcome).toBe("completed");
    } finally { await raw.close(); }
  });

  it("aborts an in-flight manual summary when the host cancels", async () => {
    const base = setup();
    const controller = new AbortController();
    let summarySignal;
    faux!.setResponses([async (_context, streamOptions) => {
      summarySignal = streamOptions?.signal;
      controller.abort();
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
      return fauxAssistantMessage([fauxText("SUMMARY too late")]);
    }]);
    const result = await generateEngineTurnResponse("system", runOptions(base, {
      manualCompaction: true,
      messages: bigHistory(60, 2000),
      abortSignal: controller.signal,
      resolvePiApiKey: async () => "faux-key",
    }));
    expect(result.manualCompaction).toMatchObject({ status: "failed", reason: "cancelled" });
    expect(result.cancelled).toBe(true);
    expect((summarySignal as AbortSignal | undefined)?.aborted).toBe(true);
  });

  it("does not answer a user turn when a manual summary fails or there is nothing to cut", async () => {
    const base = setup();
    faux!.setResponses([]);
    const skipped = await generateEngineTurnResponse("system", runOptions(base, {
      manualCompaction: true,
      messages: [{ role: "user", content: "short" }],
      resolvePiApiKey: async () => "faux-key",
    }));
    expect(skipped.manualCompaction).toMatchObject({ status: "skipped" });
    expect(skipped.manualCompaction.reason).toBe("nothing_to_compact");
    faux!.setResponses([fauxAssistantMessage([], { stopReason: "error", errorMessage: "summary failed" })]);
    const failed = await generateEngineTurnResponse("system", runOptions(base, {
      manualCompaction: true,
      messages: bigHistory(60, 2000),
      resolvePiApiKey: async () => "faux-key",
    }));
    expect(failed.manualCompaction).toMatchObject({ status: "failed", accounting: { version: 2 } });
    expect(failed.error).toBeTruthy();
  });

  it("uses the same OpenCode session headers for compaction and the main turn", async () => {
    const base = setup({ id: "deepseek-v4-pro" }, "opencode-go");
    const windowed = { ...base, contextWindow: 200000 };
    const dispatchedHeaders: SimpleStreamOptions["headers"][] = [];
    faux!.setResponses([
      (_context, options) => {
        dispatchedHeaders.push(options?.headers);
        return fauxAssistantMessage([fauxText("SUMMARY")]);
      },
      (_context, options) => {
        dispatchedHeaders.push(options?.headers);
        return fauxAssistantMessage([fauxText("done")]);
      },
    ]);

    const result = await generateEngineTurnResponse("system", runOptions(base, {
      piResolvedModel: windowed,
      compaction: { contextWindowOverride: 4000 },
      providerAttributionSessionId: "compaction-epoch",
      messages: bigHistory(60, 2000),
    }));

    expect(result.error).toBeNull();
    expect(result.capabilitiesUsed.context_compaction_applied).toBe(true);
    expect(dispatchedHeaders).toEqual([
      { "x-opencode-session": "compaction-epoch", "x-opencode-client": "mono-agent" },
      { "x-opencode-session": "compaction-epoch", "x-opencode-client": "mono-agent" },
    ]);
  });

  it("publishes a settled summary's spend before the next request ends", async () => {
    const base = setup();
    faux!.setResponses([
      () => fauxAssistantMessage([fauxText("SUMMARY")]),
      () => fauxAssistantMessage([fauxText("done")]),
    ]);
    const streamed: TestEvent[] = [];
    const result = await generateEngineTurnResponse("system", runOptions(base, {
      piResolvedModel: { ...base, contextWindow: 200000 },
      compaction: { contextWindowOverride: 4000 },
      model: { provider: "faux", model: "summary-receipt", reference: "faux:summary-receipt" },
      messages: bigHistory(60, 2000),
      resolvePiApiKey: async () => "faux-key",
      resolveCustomPricing: () => ({ input: 1, output: 1, cacheRead: 1, cacheWrite: 1, source: "fictional", priced: true }),
      onEvent: (event: TestEvent) => streamed.push(event),
    }));
    expect(result.error).toBeNull();
    expect(result.capabilitiesUsed.context_compaction_applied).toBe(true);
    const settled = streamed.findIndex((event) => event.type === "context_compaction" && (event.accounting as any)?.requests?.length);
    expect(settled).toBeGreaterThanOrEqual(0);
    // The first receipt after the settled summary is the summary-only "so far"
    // receipt, published before the reply's request ends.
    const next = streamed.slice(settled + 1).find((event) => event.type === "cost_accumulated");
    // Faux providers report a measured $0 for the summary request.
    const summary = result.usage.compaction;
    expect(summary.output_tokens).toBeGreaterThan(0);
    expect(next).toMatchObject({ provisional: true, cumulativeUsd: summary.cost_usd,
      tokens: { input: summary.input_tokens, output: summary.output_tokens } });
    expect(next).not.toHaveProperty("knownCostUsd");
    expect(streamed.at(-1)).toMatchObject({ type: "cost_accumulated", cumulativeUsd: result.usage.cost_usd });
    // The same receipt without the summary request, which a router adds to a
    // later attempt's receipt while it counts the summary once on its own.
    expect(result.inferenceUsage).not.toHaveProperty("compaction");
    expect((result.inferenceUsage.input_tokens ?? 0) + summary.input_tokens).toBe(result.usage.input_tokens);
    expect((result.inferenceUsage.output_tokens ?? 0) + summary.output_tokens).toBe(result.usage.output_tokens);
    expect(result.inferenceUsage.cost_usd).toBeCloseTo(result.usage.cost_usd - summary.cost_usd, 12);
    expect(result.inferenceUsage.cost_usd).toBeGreaterThan(0);
    // Every receipt records which summaries it folds in and its own part, so a
    // router never has to guess: the summary-only "so far" receipt carries no
    // inference, the inference-only final none of the summaries, and the last
    // final both.
    const receipts = streamed.filter((event) => event.type === "cost_accumulated");
    const summaryIds = summary.requests.map((row: { requestId: string }) => row.requestId);
    expect(receiptParts(next)).toMatchObject({ inference: { cost: undefined }, summaries: summaryIds.map((requestId: string) => expect.objectContaining({ requestId })) });
    const inferenceFinal = [...receipts].reverse().find((event) => event.provisional !== true && event.contextTokens === undefined);
    expect(receiptParts(inferenceFinal)).toEqual({ inference: expect.objectContaining({ cost: result.inferenceUsage.cost_usd }), summaries: [] });
    expect(receiptParts(receipts.at(-1))).toMatchObject({ inference: { cost: result.inferenceUsage.cost_usd },
      summaries: summaryIds.map((requestId: string) => expect.objectContaining({ requestId })) });
    expect(Object.keys(receipts.at(-1)!)).not.toContain("inference");
  });

  it("reactively compacts and re-prompts once when a turn overflows", async () => {
    const base = setup();
    // Huge window so the PROACTIVE trigger never fires; the overflow forces the
    // REACTIVE path. The big transcript lets compact() actually find a cut.
    const windowed = { ...base, contextWindow: 10_000_000 };
    let summaryCalled = false;
    faux!.setResponses([
      fauxAssistantMessage([], { stopReason: "error", errorMessage: "Your input exceeds the context window of this model." }),
      () => { summaryCalled = true; return fauxAssistantMessage([fauxText("SUMMARY")]); },
      fauxAssistantMessage([fauxText("recovered")]),
    ]);
    const result = await generateEngineTurnResponse("system", runOptions(base, {
      piResolvedModel: windowed,
      model: { provider: "faux", model: "reactive", reference: "faux:reactive" },
      messages: bigHistory(60, 2000),
      resolvePiApiKey: async () => "faux-key",
      sessionsRoot: sessionsRoot,
    }));
    expect(result.error).toBeNull();
    expect(result.text).toBe("recovered");
    expect(summaryCalled).toBe(true);
    expect(result.capabilitiesUsed.context_compaction_applied).toBe(true);
    expect(result.diagnostics.context_compaction_reactive).toBe(true);
    expect(result.diagnostics.context_compaction_proactive).toBeUndefined();
  });

  it("keeps requests billed before a reactive overflow recovery in the final receipt", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-reactive-billing-"));
    try {
      writeFileSync(join(root, "notes.txt"), "fictional notes\n");
      const base = setup();
      const windowed = { ...base, contextWindow: 10_000_000 };
      faux!.setResponses([
        fauxAssistantMessage([fauxToolCall("Read", { file_path: "notes.txt" }, { id: "call-1" })]),
        fauxAssistantMessage([], { stopReason: "error", errorMessage: "Your input exceeds the context window of this model." }),
        () => fauxAssistantMessage([fauxText("SUMMARY")]),
        () => fauxAssistantMessage([fauxText("recovered")]),
      ]);
      const streamed: TestEvent[] = [];
      const result = await generateEngineTurnResponse("system", runOptions(base, {
        cwd: root,
        allowedTools: ["Read"],
        piResolvedModel: windowed,
        // Its own reference: a window learned by another overflow test would
        // trigger a proactive compaction instead.
        model: { provider: "faux", model: "reactive-billing", reference: "faux:reactive-billing" },
        messages: bigHistory(60, 2000),
        resolvePiApiKey: async () => "faux-key",
        sessionsRoot: sessionsRoot,
        // A fictional host tariff so every request has a price.
        resolveCustomPricing: () => ({ input: 1, output: 1, cacheRead: 1, cacheWrite: 1, source: "fictional", priced: true }),
        onEvent: (event: TestEvent) => streamed.push(event),
      }));
      expect(result.error).toBeNull();
      expect(result.text).toBe("recovered");
      expect(result.diagnostics.context_compaction_reactive).toBe(true);
      const receipts = streamed.filter((event) => event?.type === "cost_accumulated");
      const provisional = receipts.filter((event) => event.provisional === true);
      const final = receipts.at(-1)!;
      expect(provisional.length).toBeGreaterThanOrEqual(2);
      expect(final.provisional).toBeUndefined();
      // The final receipt covers every request once: the tool round billed
      // before the overflow, the summary and the recovered reply.
      const soFar = provisional.at(-1)!.cumulativeUsd as number;
      expect(final.cumulativeUsd).toBeCloseTo(soFar, 12);
      expect(result.usage.cost_usd).toBeCloseTo(soFar, 12);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not re-compact (or loop) when a proactively-compacted turn still overflows", async () => {
    const base = setup();
    // Early compaction override triggers before the real provider window is full.
    const windowed = { ...base, contextWindow: 200000 };
    let providerCalls = 0;
    faux!.setResponses([
      () => { providerCalls += 1; return fauxAssistantMessage([fauxText("SUMMARY")]); }, // proactive compact
      () => { providerCalls += 1; return fauxAssistantMessage([], { stopReason: "error", errorMessage: "Your input exceeds the context window of this model." }); },
      () => { providerCalls += 1; return fauxAssistantMessage([fauxText("should-not-happen")]); },
    ]);
    const result = await generateEngineTurnResponse("system", runOptions(base, {
      piResolvedModel: windowed,
      compaction: { contextWindowOverride: 4000 },
      model: { provider: "faux", model: "guard", reference: "faux:guard" },
      messages: bigHistory(60, 2000),
      resolvePiApiKey: async () => "faux-key",
      sessionsRoot: sessionsRoot,
    }));
    // Proactive compaction fired, the turn still overflowed, and the bridge
    // surfaces the overflow WITHOUT a second compaction or a re-prompt.
    expect(result.diagnostics.context_compaction_proactive).toBe(true);
    expect(result.error).toBe("Your input exceeds the context window of this model.");
    expect(result.failureKind).toBe("context_limit");
    expect(providerCalls).toBe(2); // summary + main overflow; no re-prompt
  });

  it("re-prompts at most once even if the overflow persists after compaction", async () => {
    const base = setup();
    const windowed = { ...base, contextWindow: 10_000_000 };
    let providerCalls = 0;
    faux!.setResponses([
      () => { providerCalls += 1; return fauxAssistantMessage([], { stopReason: "error", errorMessage: "Your input exceeds the context window of this model." }); },
      () => { providerCalls += 1; return fauxAssistantMessage([fauxText("SUMMARY")]); },
      () => { providerCalls += 1; return fauxAssistantMessage([], { stopReason: "error", errorMessage: "Your input exceeds the context window of this model." }); },
      () => { providerCalls += 1; return fauxAssistantMessage([fauxText("should-not-happen")]); },
    ]);
    const result = await generateEngineTurnResponse("system", runOptions(base, {
      piResolvedModel: windowed,
      model: { provider: "faux", model: "loop", reference: "faux:loop" },
      messages: bigHistory(60, 2000),
      resolvePiApiKey: async () => "faux-key",
      sessionsRoot: sessionsRoot,
    }));
    expect(result.failureKind).toBe("context_limit");
    // overflow + summary + ONE re-prompt overflow = 3 calls; never the 4th.
    expect(providerCalls).toBe(3);
    expect(result.diagnostics.context_compaction_reactive).toBe(true);
  });

  it("learns the real context window from an overflow error and triggers proactively next run", async () => {
    const base = setup();
    // Declared window is large, so proactively nothing fires at first.
    const windowed = { ...base, contextWindow: 200000 };
    const runRef = { provider: "faux", model: "learn", reference: "faux:learn" };

    // Run 1: a ~60k-token transcript stays under the declared-window trigger
    // (~150k), so it does NOT compact proactively. The overflow names the real
    // ceiling (120000), which the bridge records for this model.
    faux!.setResponses([
      fauxAssistantMessage([], { stopReason: "error", errorMessage: "maximum context length is 120000 tokens" }),
      fauxAssistantMessage([fauxText("SUMMARY")]),
      fauxAssistantMessage([fauxText("recovered-1")]),
    ]);
    const run1 = await generateEngineTurnResponse("system", runOptions(base, {
      piResolvedModel: windowed,
      model: runRef,
      messages: bigHistory(60, 2000),
      resolvePiApiKey: async () => "faux-key",
      sessionsRoot: sessionsRoot,
    }));
    expect(run1.diagnostics.context_compaction_proactive).toBeUndefined();
    expect(run1.diagnostics.context_compaction_reactive).toBe(true);

    // Run 2: same model. A ~110k-token transcript is under the declared trigger
    // (~150k) but OVER the learned-window trigger (~90k), so proactive fires only
    // because the real ceiling (120000) was learned.
    faux!.setResponses([
      fauxAssistantMessage([fauxText("SUMMARY")]),
      fauxAssistantMessage([fauxText("done-2")]),
    ]);
    const run2 = await generateEngineTurnResponse("system", runOptions(base, {
      piResolvedModel: windowed,
      model: runRef,
      messages: bigHistory(110, 2000),
      resolvePiApiKey: async () => "faux-key",
      sessionsRoot: sessionsRoot,
    }));
    expect(run2.error).toBeNull();
    expect(run2.text).toBe("done-2");
    expect(run2.diagnostics.context_compaction_proactive).toBe(true);
    expect(run2.diagnostics.context_window).toBe(120000);
  });

  // Budget-aware compaction (Layer A): the raw transcript estimate excludes the
  // system prompt + tool schemas the provider meters. On a seeded session whose
  // last-assistant usage is absent (cron-after-restart / daily rollover) the raw
  // branch wins, so without the fixed-overhead correction the trigger under-fires
  // and the request overflows. These two runs use the SAME transcript (sized just
  // UNDER the trigger) so the ONLY thing that flips proactive compaction on is the
  // overhead from a large system prompt + several tools.
  //
  // contextWindow 100000 -> trigger 70000, keepRecent 10000. The seeded transcript
  // (~56k tokens) sits below the trigger but above keepRecent (so compact() has a
  // prefix to summarize). The overhead counts the system prompt (~30k tokens) +
  // tool schemas + the trailing per-turn user message ("continue", ~3 tokens) —
  // NOT the prior transcript (already summed by the raw branch). That ~30k of
  // overhead pushes the corrected estimate (~56k + ~30k = ~86k) over 70000.
  function overheadFixture(reference: string) {
    const base = setup();
    const windowed = { ...base, contextWindow: 100000 };
    // ~120k chars -> ~30k tokens of system-prompt overhead.
    const bigSystemPrompt = "S".repeat(120000);
    // Several distinct tools so toolSchemaTokens is non-trivial too (the bridge's
    // built-in tools are also counted, but allowing a couple makes the intent
    // explicit and keeps the schemas in the overhead estimate).
    const messages = bigHistory(28, 4000); // ~56k-token transcript, under the 84k trigger.
    return { base, windowed, reference, bigSystemPrompt, messages };
  }

  it("proactively compacts on a seeded session once fixed overhead is counted (default on)", async () => {
    const { base, windowed, bigSystemPrompt, messages } = overheadFixture("faux:overhead-on");
    // When the corrected trigger fires: call 1 = compaction summary, call 2 = turn.
    let providerCalls = 0;
    faux!.setResponses([
      () => { providerCalls += 1; return fauxAssistantMessage([fauxText("SUMMARY")]); },
      () => { providerCalls += 1; return fauxAssistantMessage([fauxText("done")]); },
    ]);
    const result = await generateEngineTurnResponse(bigSystemPrompt, runOptions(base, {
      piResolvedModel: windowed,
      model: { provider: "faux", model: "overhead-on", reference: "faux:overhead-on" },
      messages,
      allowedTools: ["Read", "Grep", "Bash"],
      resolvePiApiKey: async () => "faux-key",
      sessionsRoot: sessionsRoot,
      // On by default — no flag set; the correction fires unless explicitly disabled.
    }));
    expect(result.error).toBeNull();
    expect(result.text).toBe("done");
    expect(providerCalls).toBe(2); // summary + turn — proactive compaction fired
    expect(result.capabilitiesUsed.context_compaction_applied).toBe(true);
    expect(result.diagnostics.context_compaction_proactive).toBe(true);
    // A4 observability: the new budget-aware diagnostics are present and consistent.
    expect(result.diagnostics.context_fixed_overhead_tokens).toBeGreaterThan(0);
    expect(result.diagnostics.context_system_prompt_tokens).toBeGreaterThan(0);
    expect(typeof result.diagnostics.context_tool_schema_tokens).toBe("number");
    expect(result.diagnostics.context_compaction_trigger_tokens).toBe(84000);
    expect(result.diagnostics.context_transcript_estimate)
      .toBeGreaterThanOrEqual(result.diagnostics.context_compaction_trigger_tokens);
    // Regression guard for the transcript double-count: only the TRAILING per-turn
    // user message ("continue", ~3 tokens) plus the system prompt (~30k) + tool
    // schemas may be counted — NOT the ~56k-token prior transcript (already summed
    // by the raw branch). A double-count would inflate this past the system prompt
    // by tens of thousands of tokens, so bound it just above the system-prompt size.
    expect(result.diagnostics.context_fixed_overhead_tokens)
      .toBeLessThan(result.diagnostics.context_system_prompt_tokens + 1000);
  });

  it("does NOT proactively compact on the same seeded session when fixed overhead is explicitly disabled", async () => {
    const { base, windowed, bigSystemPrompt, messages } = overheadFixture("faux:overhead-off");
    // With overhead explicitly disabled the transcript alone is under the trigger,
    // so no compaction fires: call 1 IS the turn (text "turn-output"), never a summary.
    let providerCalls = 0;
    faux!.setResponses([
      () => { providerCalls += 1; return fauxAssistantMessage([fauxText("turn-output")]); },
      () => { providerCalls += 1; return fauxAssistantMessage([fauxText("should-not-happen")]); },
    ]);
    const result = await generateEngineTurnResponse(bigSystemPrompt, runOptions(base, {
      piResolvedModel: windowed,
      model: { provider: "faux", model: "overhead-off", reference: "faux:overhead-off" },
      messages,
      allowedTools: ["Read", "Grep", "Bash"],
      resolvePiApiKey: async () => "faux-key",
      sessionsRoot: sessionsRoot,
      // Escape hatch: explicitly disable the correction to restore the prior
      // transcript-only trigger (under-counts overhead).
      compaction: { fixedOverheadEnabled: false },
    }));
    expect(result.error).toBeNull();
    // Disabling overhead reproduces the prior under-counting behavior: the proactive
    // path does NOT fire, so the very first provider call is the turn itself.
    expect(providerCalls).toBe(1);
    expect(result.text).toBe("turn-output");
    expect(result.diagnostics.context_compaction_proactive).toBeUndefined();
    expect(result.diagnostics.context_fixed_overhead_tokens).toBe(0);
    expect(result.diagnostics.context_request_estimate_tokens).toBeGreaterThan(0);
  });
});
