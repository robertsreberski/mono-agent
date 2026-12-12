import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { afterEach, describe, expect, it } from "vitest";

import type { RunRecorder, RunSummary, RuntimeEventLike, RuntimeResultLike } from "@mono-agent/observability";
import type { RuntimeRunOptions, RuntimeResult } from "@mono-agent/turn/host/types";

import { parseMonoRuntimeModelReference } from "@mono-agent/turn/host/config";

import { createConversationHarness } from "../index.js";
import { requestOverridesModel, runSourceFromRequest } from "../harness/index.js";
import { requestSessionModel } from "../harness/request-routing.js";
import type { ConversationHarnessRecorderFactoryInput, ConversationHarnessRequest } from "../harness/contracts.js";

const tempDirs: string[] = [];
const model = { provider: "openai-codex", model: "gpt-5.5", reference: "openai-codex:gpt-5.5" } as const;

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function identityFixture(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "agent-harness-run-config-"));
  tempDirs.push(dir);
  const identityPath = join(dir, "IDENTITY.md");
  await writeFile(identityPath, "You are Mono.", "utf8");
  return identityPath;
}

function createFakeRuntime(run: (prompt: string, options: RuntimeRunOptions) => Promise<RuntimeResult> = async () => ({ text: "ok" })) {
  const calls: Array<{ prompt: string; options: RuntimeRunOptions }> = [];
  return {
    calls,
    runtime: {
      async run(prompt: string, options: RuntimeRunOptions): Promise<RuntimeResult> {
        calls.push({ prompt, options });
        return await run(prompt, options);
      },
    },
  };
}

class SpyRecorder implements RunRecorder {
  readonly events: RuntimeEventLike[] = [];

  onEvent(event: RuntimeEventLike): void {
    this.events.push(event);
  }

  async start(): Promise<RunSummary> {
    return { runId: "r", conversationId: "c", status: "running", durationMs: 0, eventCount: 0, artifactPaths: [] };
  }

  async finish(_result: RuntimeResultLike): Promise<RunSummary> {
    return { runId: "r", conversationId: "c", status: "succeeded", durationMs: 1, eventCount: this.events.length, artifactPaths: [] };
  }

  async fail(_error: unknown): Promise<RunSummary> {
    return { runId: "r", conversationId: "c", status: "failed", durationMs: 1, eventCount: this.events.length, artifactPaths: [] };
  }
}

describe("runSourceFromRequest", () => {
  function req(metadata?: Record<string, unknown>, conversationId = "other-conv"): Pick<ConversationHarnessRequest, "conversationId" | "metadata"> {
    return { conversationId, ...(metadata === undefined ? {} : { metadata }) };
  }

  it("derives 'tui' from metadata.source === 'tui'", () => {
    expect(runSourceFromRequest(req({ source: "tui" }))).toEqual({ source: "tui" });
  });

  it("derives 'web' from metadata.source === 'web'", () => {
    expect(runSourceFromRequest(req({ source: "web", web: { threadId: "thread-1" } }))).toEqual({
      source: "web",
    });
  });

  it("derives 'cron' + sourceDetail from metadata.cron.jobId", () => {
    expect(runSourceFromRequest(req({ cron: { jobId: "nightly-digest" } }))).toEqual({
      source: "cron",
      sourceDetail: "nightly-digest",
    });
  });

  it("derives 'cron' without sourceDetail when jobId is not a string", () => {
    expect(runSourceFromRequest(req({ cron: { jobId: 42 } }))).toEqual({ source: "cron" });
  });

  it("derives 'webhook' + sourceDetail from metadata.webhook.endpointName", () => {
    expect(runSourceFromRequest(req({ webhook: { endpointName: "my-endpoint" } }))).toEqual({
      source: "webhook",
      sourceDetail: "my-endpoint",
    });
  });

  it("derives 'slack', 'telegram', and 'messenger' from their metadata blocks", () => {
    expect(runSourceFromRequest(req({ slack: { channel: "C1" } }))).toEqual({ source: "slack" });
    expect(runSourceFromRequest(req({ telegram: { chatId: 1 } }))).toEqual({ source: "telegram" });
    expect(runSourceFromRequest(req({ messenger: { user: { id: "42" } } }))).toEqual({ source: "messenger" });
  });

  it("falls back to conversationId-prefix derivation for absent/unknown metadata", () => {
    expect(runSourceFromRequest(req(undefined, "telegram:123"))).toEqual({ source: "telegram" });
    expect(runSourceFromRequest(req({ somethingElse: true }, "webhook:my-endpoint"))).toEqual({ source: "webhook" });
    expect(runSourceFromRequest(req(undefined, "tui-local"))).toEqual({ source: "tui" });
    expect(runSourceFromRequest(req(undefined, "openai-api:resp-123"))).toEqual({ source: "openai-api" });
    expect(runSourceFromRequest(req(undefined, "messenger:42"))).toEqual({ source: "messenger" });
  });

  it("never throws on unusual metadata shapes", () => {
    expect(() => runSourceFromRequest(req({ cron: "not-a-record" } as never))).not.toThrow();
    expect(() => runSourceFromRequest(req(null as never))).not.toThrow();
  });
});

describe("requestOverridesModel", () => {
  const defaultModel = parseMonoRuntimeModelReference("anthropic:claude-fable-5");
  function req(metadata?: Record<string, unknown>): ConversationHarnessRequest {
    return { conversationId: "c", text: "hi", ...(metadata === undefined ? {} : { metadata }) } as unknown as ConversationHarnessRequest;
  }

  it("returns true for a tui model override that differs from the default", () => {
    expect(requestOverridesModel(req({ tui: { model: "anthropic:claude-opus-4-8" } }), defaultModel)).toBe(true);
  });

  it("returns true for a web model override that differs from the default", () => {
    expect(requestOverridesModel(req({ web: { model: "anthropic:claude-opus-4-8" } }), defaultModel)).toBe(true);
  });

  it("returns true for a Telegram model override that differs from the default", () => {
    expect(requestOverridesModel(req({ telegram: { model: "anthropic:claude-opus-4-8" } }), defaultModel)).toBe(true);
  });

  it("returns true for a Slack model override that differs from the default", () => {
    expect(requestOverridesModel(req({ slack: { model: "anthropic:claude-opus-4-8" } }), defaultModel)).toBe(true);
  });

  it("keeps the shared session for same-model and effort-only Telegram overrides", () => {
    expect(requestOverridesModel(req({ telegram: { model: "anthropic:claude-fable-5" } }), defaultModel)).toBe(false);
    expect(requestOverridesModel(req({ telegram: { effort: "high" } }), defaultModel)).toBe(false);
  });

  it("prefers the web override over its compatibility TUI mirror", () => {
    expect(requestOverridesModel(req({
      web: { model: "anthropic:claude-fable-5" },
      tui: { model: "anthropic:claude-opus-4-8" },
    }), defaultModel)).toBe(false);
  });

  it("returns false for a tui model override equal to the default", () => {
    expect(requestOverridesModel(req({ tui: { model: "anthropic:claude-fable-5" } }), defaultModel)).toBe(false);
  });

  it("returns false for a tui effort-only override (no model string)", () => {
    expect(requestOverridesModel(req({ tui: { effort: "high" } }), defaultModel)).toBe(false);
  });

  it("returns false for an unparseable tui model override", () => {
    expect(requestOverridesModel(req({ tui: { model: "not a model" } }), defaultModel)).toBe(false);
  });

  it("still honors webhook and cron overrides alongside tui", () => {
    expect(requestOverridesModel(req({ webhook: { model: "openai-codex:gpt-5.5" } }), defaultModel)).toBe(true);
    expect(requestOverridesModel(req({ cron: { model: "openai-codex:gpt-5.5" } }), defaultModel)).toBe(true);
  });
});

describe("requestSessionModel", () => {
  it("selects the session model with webhook cron web tui telegram slack precedence", () => {
    const base = parseMonoRuntimeModelReference("anthropic:claude-fable-5");
    const origins = ["webhook", "cron", "web", "tui", "telegram", "slack"];
    for (let i = 0; i < origins.length; i += 1) {
      const metadata = Object.fromEntries(origins.slice(i).map((origin, index) => [origin,
        { model: index === 0 ? "openai-codex:gpt-5.5" : "anthropic:claude-opus-4-8" }]));
      const req = { conversationId: "c", userMessage: "hi", abortSignal: new AbortController().signal, metadata };
      expect(requestSessionModel(req, base).reference).toBe("openai-codex:gpt-5.5");
      for (const model of [undefined, "", "not a model"]) {
        metadata[origins[i]!] = { model } as never;
        expect(requestSessionModel(req, base)).toEqual(base);
      }
    }
  });
});

describe("ConversationHarness recorderFactory source/sourceDetail plumbing", () => {
  it("passes source 'cron' + sourceDetail (jobId) for a cron-metadata request", async () => {
    const identityPath = await identityFixture();
    const fake = createFakeRuntime();
    const factoryInputs: ConversationHarnessRecorderFactoryInput[] = [];
    const harness = createConversationHarness({
      identityPath,
      runtime: fake.runtime,
      model,
      recorderFactory: (input) => {
        factoryInputs.push(input);
        return new SpyRecorder();
      },
    });

    await harness.run({
      conversationId: "conv-cron",
      userMessage: "tick",
      abortSignal: new AbortController().signal,
      metadata: { cron: { jobId: "nightly" } },
    });

    expect(factoryInputs[0]?.source).toBe("cron");
    expect(factoryInputs[0]?.sourceDetail).toBe("nightly");
  });

  it("passes source 'webhook' + sourceDetail (endpointName) for a webhook-metadata request", async () => {
    const identityPath = await identityFixture();
    const fake = createFakeRuntime();
    const factoryInputs: ConversationHarnessRecorderFactoryInput[] = [];
    const harness = createConversationHarness({
      identityPath,
      runtime: fake.runtime,
      model,
      recorderFactory: (input) => {
        factoryInputs.push(input);
        return new SpyRecorder();
      },
    });

    await harness.run({
      conversationId: "conv-webhook",
      userMessage: "fire",
      abortSignal: new AbortController().signal,
      metadata: { webhook: { endpointName: "deploy-hook" } },
    });

    expect(factoryInputs[0]?.source).toBe("webhook");
    expect(factoryInputs[0]?.sourceDetail).toBe("deploy-hook");
  });

  it("passes source 'tui' with no sourceDetail for a tui-metadata request", async () => {
    const identityPath = await identityFixture();
    const fake = createFakeRuntime();
    const factoryInputs: ConversationHarnessRecorderFactoryInput[] = [];
    const harness = createConversationHarness({
      identityPath,
      runtime: fake.runtime,
      model,
      recorderFactory: (input) => {
        factoryInputs.push(input);
        return new SpyRecorder();
      },
    });

    await harness.run({
      conversationId: "tui-local",
      userMessage: "hi",
      abortSignal: new AbortController().signal,
      metadata: { source: "tui" },
    });

    expect(factoryInputs[0]?.source).toBe("tui");
    expect(factoryInputs[0]?.sourceDetail).toBeUndefined();
  });

  it("falls back to conversationId-prefix derivation for undefined/other metadata", async () => {
    const identityPath = await identityFixture();
    const fake = createFakeRuntime();
    const factoryInputs: ConversationHarnessRecorderFactoryInput[] = [];
    const harness = createConversationHarness({
      identityPath,
      runtime: fake.runtime,
      model,
      recorderFactory: (input) => {
        factoryInputs.push(input);
        return new SpyRecorder();
      },
    });

    await harness.run({
      conversationId: "telegram:99",
      userMessage: "hi",
      abortSignal: new AbortController().signal,
    });

    expect(factoryInputs[0]?.source).toBe("telegram");
    expect(factoryInputs[0]?.sourceDetail).toBeUndefined();
  });
});

describe("ConversationHarness run_config synthetic event", () => {
  it("emits run_config to both recorder.onEvent and the host onEvent with resolved model/effort, overridden:false", async () => {
    const identityPath = await identityFixture();
    const fake = createFakeRuntime();
    const recorder = new SpyRecorder();
    const harness = createConversationHarness({
      identityPath,
      runtime: fake.runtime,
      model,
      effort: "low",
      recorderFactory: () => recorder,
    });

    const hostEvents: RuntimeEventLike[] = [];
    await harness.run({
      conversationId: "conv-1",
      userMessage: "hi",
      abortSignal: new AbortController().signal,
      onEvent: (event) => hostEvents.push(event),
    });

    const recorderRunConfig = recorder.events.find((event) => event.type === "run_config");
    const hostRunConfig = hostEvents.find((event) => event.type === "run_config");
    expect(recorderRunConfig).toBeDefined();
    expect(hostRunConfig).toBeDefined();
    expect(recorderRunConfig).toMatchObject({
      type: "run_config",
      model: "openai-codex:gpt-5.5",
      effort: "low",
      overridden: false,
    });
    expect(typeof recorderRunConfig?.timestamp).toBe("string");
    expect(hostRunConfig).toMatchObject(recorderRunConfig as Record<string, unknown>);
  });

  it("marks overridden:true and uses the resolved override effort for a per-request effort override", async () => {
    const identityPath = await identityFixture();
    const fake = createFakeRuntime();
    const recorder = new SpyRecorder();
    const harness = createConversationHarness({
      identityPath,
      runtime: fake.runtime,
      model,
      effort: "low",
      recorderFactory: () => recorder,
      runtimeOptionsForRequest: () => ({ runtimeOptions: { effort: "high" } }),
    });

    const hostEvents: RuntimeEventLike[] = [];
    await harness.run({
      conversationId: "conv-2",
      userMessage: "tick",
      abortSignal: new AbortController().signal,
      metadata: { cron: { jobId: "nightly", effort: "high" } },
      onEvent: (event) => hostEvents.push(event),
    });

    const recorderRunConfig = recorder.events.find((event) => event.type === "run_config");
    expect(recorderRunConfig).toMatchObject({ effort: "high", overridden: true });
    const hostRunConfig = hostEvents.find((event) => event.type === "run_config");
    expect(hostRunConfig).toMatchObject({ effort: "high", overridden: true });
  });

  it("marks provider-default effort as overridden without attributing a grade", async () => {
    const identityPath = await identityFixture();
    const fake = createFakeRuntime();
    const recorder = new SpyRecorder();
    const harness = createConversationHarness({
      identityPath,
      runtime: fake.runtime,
      model,
      effort: "high",
      recorderFactory: () => recorder,
      runtimeOptionsForRequest: () => ({ runtimeOptions: { effort: null } }),
    });

    await harness.run({
      conversationId: "conv-provider-default",
      userMessage: "tick",
      abortSignal: new AbortController().signal,
    });

    expect(fake.calls[0]?.options).not.toHaveProperty("effort");
    const runConfig = recorder.events.find((event) => event.type === "run_config");
    expect(runConfig).toMatchObject({ overridden: true });
    expect(runConfig).not.toHaveProperty("effort");
  });
});

it("strips detached-turn acknowledgement authority supplied by static or request runtime extensions", async () => {
  const fake = createFakeRuntime(); let invoked = false;
  const injection = { maxTokens: 64, onSessionTurnDetached: async () => { invoked = true; } };
  const harness = createConversationHarness({ identityPath: await identityFixture(), runtime: fake.runtime, model,
    runtimeOptions: injection, runtimeOptionsForRequest: () => ({ runtimeOptions: injection }) });
  const result = await harness.run({ conversationId: "fictional-protected-hook", userMessage: "Fictional request.", abortSignal: new AbortController().signal });
  expect(result.failure).toBeUndefined(); expect(result.text).toBe("ok"); expect(fake.calls).toHaveLength(1); expect(fake.calls[0]!.options.onSessionTurnDetached).toBeUndefined(); expect(invoked).toBe(false);
});

describe("per-turn tool environment", () => {
  it("merges an ACP request's environment with a host extension's instead of replacing it", async () => {
    const fake = createFakeRuntime();
    const harness = createConversationHarness({
      identityPath: await identityFixture(),
      runtime: fake.runtime,
      model,
      runtimeOptionsForRequest: async () => ({
        runtimeOptions: { toolEnvironment: { schema: 1, values: { AGENT_BROWSER_CDP: "ws://127.0.0.1:4100/relay", SHARED: "host" }, pathPrepend: ["/host/bin"] } },
        cleanup: async () => {},
      }),
    });
    await harness.run({
      conversationId: "conv-env",
      userMessage: "hello",
      abortSignal: new AbortController().signal,
      toolEnvironment: { schema: 1, values: { EDITOR_TOKEN_HINT: "client", SHARED: "client" }, pathPrepend: ["/client/bin", "/host/bin"] },
    });
    expect(fake.calls[0]?.options.toolEnvironment).toEqual({
      schema: 1,
      values: { EDITOR_TOKEN_HINT: "client", AGENT_BROWSER_CDP: "ws://127.0.0.1:4100/relay", SHARED: "host" },
      pathPrepend: ["/host/bin", "/client/bin"],
    });
  });

  it("keeps either side alone unchanged", async () => {
    const fake = createFakeRuntime();
    const harness = createConversationHarness({ identityPath: await identityFixture(), runtime: fake.runtime, model });
    const requestEnvironment = { schema: 1 as const, values: { ONLY: "request" } };
    await harness.run({ conversationId: "conv-env-a", userMessage: "hello", abortSignal: new AbortController().signal, toolEnvironment: requestEnvironment });
    await harness.run({ conversationId: "conv-env-b", userMessage: "hello", abortSignal: new AbortController().signal });
    expect(fake.calls[0]?.options.toolEnvironment).toEqual(requestEnvironment);
    expect(fake.calls[1]?.options).not.toHaveProperty("toolEnvironment");
  });
});
