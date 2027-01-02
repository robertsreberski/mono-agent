/**
 * Regression for the bug where the bujo memory LLM executed on the CHANNEL
 * runtime model instead of `config.memory.llm.model`.
 *
 * Root cause: createConfiguredMemory reused the channel runtime — which carries
 * the channel fallback chain (primary = config.runtime.model) — for the memory
 * LLM. The turn fallback router overrides each run's per-call `model`
 * with the chain's primary entry, so memory capture silently ran on
 * config.runtime.model. The fix gives the memory LLM its OWN fallback-free
 * runtime so the per-call memory model is the sole/effective primary.
 *
 * The turn host is mocked at module scope (mirrors agent-host-fallback /
 * agent-host-runtime-auth) so we can observe the OPTIONS createMonoRuntime is
 * built with AND capture the `model` reaching each `runtime.run`.
 */
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { MemoryCompletedTurn, MemoryCompletedTurnResult } from "@mono-agent/contracts";
import type { MonoAgentConfig } from "@mono-agent/config";
import { createSandboxPolicy } from "@mono-agent/turn/host/sandbox";
import { type RuntimeResult, type RuntimeRunOptions } from "@mono-agent/turn/host/types";

const runCalls: Array<{ systemPrompt: string; options: RuntimeRunOptions }> = [];
const fakeRuntime = {
  async run(systemPrompt: string, options: RuntimeRunOptions): Promise<RuntimeResult> {
    runCalls.push({ systemPrompt, options });
    if (options.model?.reference === "openai-codex:gpt-5.6-terra" && options.effort === "none") {
      return { text: '{"pick":[1]} Untrusted filter output.', durationMs: 10,
        runtimeWarnings: [{ message: "Untrusted filter output." }] };
    }
    // Empty JSON extraction so capture short-circuits without further work.
    return { text: '{"memories":[],"entities":[],"relations":[]}' };
  },
};
const createMonoRuntimeMock = vi.fn((_options: unknown) => fakeRuntime);
const createSrtSandboxEngineMock = vi.fn(() => ({
  id: "unexpected-srt",
  isAvailable: async () => true,
  prepareCommand: async (command: unknown) => command,
}));
const coordinatorHome = vi.hoisted(() => ({ path: "" }));

vi.mock("@mono-agent/turn/host", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@mono-agent/turn/host")>();
  return {
    ...actual,
    createMonoRuntime: (options: unknown) => createMonoRuntimeMock(options),
  };
});
vi.mock("../host/account-home.js", () => ({
  accountHomeDirectory: () => coordinatorHome.path,
}));
vi.mock("@mono-agent/conversation/process-incarnation", async (importOriginal) => ({
  ...await importOriginal<typeof import("@mono-agent/conversation/process-incarnation")>(),
  currentProcessIncarnation: async () => ({
    schema: "mono-agent.process-incarnation.v1" as const,
    bootSessionId: "test-boot",
    processStartId: "vitest-agent-host-memory-model",
  }),
  isSameProcessIncarnation: () => true,
  isProcessIncarnationLive: () => true,
}));

const { createConfiguredMemory } = await import("../index.js");
const { configuredMemoryForHarness, createConfiguredMemoryForApp, createConfiguredCurationLlm } = await import("../composition/configured-memory.js");
const {
  acquireAgentRootOwnership,
  releaseAgentRootOwnershipWhenIdle,
} = await import("../durable-state/agent-root-coordinator.js");
const {
  loadProcessJobsRootRegistryProtection,
  registerProcessJobsRoot,
  processJobsRootRegistryPaths,
} = await import("../process-jobs/process-jobs-root-registry.js");
const { ensureSharedMemoryRetrieval } = await import("../host/app-controller-memory.js");
const { isSharedRecallStore } = await import("../memory/memory-retrieval.js");
const { configRuntimeFlags } = await import("../composition/configured-runtime-options.js");
const { resolveProcessJobsProtectionPosture } = await import("../process-jobs/process-jobs-protection.js");

const tempDirs: string[] = [];
beforeAll(async () => {
  coordinatorHome.path = await mkdtemp(join(tmpdir(), "agent-host-memory-model-coordinator-home-"));
});
afterAll(async () => {
  await vi.waitFor(async () => {
    // Only the permanent mutation gate may remain once every lease is released.
    expect((await readdir(join(coordinatorHome.path, ".mono-agent", "agent-root-leases")))
      .filter((name) => name !== ".mutation-gate.sqlite")).toEqual([]);
  }, { timeout: 2_000, interval: 10 });
  await rm(coordinatorHome.path, { recursive: true, force: true });
});
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "agent-host-memory-model-"));
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  runCalls.length = 0;
  createMonoRuntimeMock.mockClear();
  createSrtSandboxEngineMock.mockReset();
  createSrtSandboxEngineMock.mockImplementation(() => ({ id: "unexpected-srt",
    isAvailable: async () => true, prepareCommand: async (command: unknown) => command }));
});

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const RUNTIME_MODEL = { provider: "openai-codex", model: "gpt-5.5", reference: "openai-codex:gpt-5.5" } as const;
const FALLBACK_MODEL = { provider: "opencode-go", model: "kimi-k2.6", reference: "opencode-go:kimi-k2.6" } as const;
const MEMORY_MODEL_REF = "opencode-go:deepseek-v4-pro";

describe("automatic recall filter uses the configured memory runtime path", () => {
  it.each([undefined, false])("routes only recall and gates content-free artifacts with trace=%s", async (trace) => {
    const dir = await tempDir();
    const base = memoryModelConfig(dir);
    const reference = "openai-codex:gpt-5.6-terra";
    const config: MonoAgentConfig = { ...base, memory: {
      ...base.memory!, llm: { provider: "agent-host", model: MEMORY_MODEL_REF, ...(trace === undefined ? {} : { trace }) },
      recall: { filter: { model: reference, effort: "none", timeoutMs: 3000 } },
    } };
    const store = await createConfiguredMemory(config, { cwd: dir, observability: { observabilityContext: {} } });
    if (!isSharedRecallStore(store)) throw new Error("Missing test BuJo store");
    store.recallWithOutcome = async () => ({ retrievalMode: "hybrid", hits: [{ score: 0.6,
      record: { id: "test-glaze", text: "Fictional celadon recipe sent for selection." },
    }] });
    const controller = { sharedMemoryRetrieval: undefined } as import("../host/app-controller-memory.js").MemoryControllerPort;
    const retrieval = ensureSharedMemoryRetrieval(controller, config, store);
    const leaseDir = join(coordinatorHome.path, ".mono-agent", "agent-root-leases");
    try {
      expect(retrieval?.recallFilterEnabled()).toBe(true);
      expect(ensureSharedMemoryRetrieval(controller, config, store)).toBe(retrieval);
      expect(configuredMemoryForHarness(config, retrieval)).toBe(retrieval);
      const existingLeases = await readdir(leaseDir).catch(() => []);
      const block = await retrieval?.load("fictional-workshop", "How is the celadon glaze mixed?", { ownerTurn: true });
      expect(block?.content).toContain("Fictional celadon recipe");
      expect(block?.content).not.toContain("Untrusted filter output.");
      expect(runCalls).toHaveLength(1);
      expect(runCalls[0]?.systemPrompt).toContain("private memory maintenance LLM");
      expect(runCalls[0]?.options).toMatchObject({ model: { reference }, effort: "none", maxTurns: 1,
        allowedTools: [], disallowedTools: [], mcpServers: {}, piMaxRetries: 0 });
      expect(runCalls[0]?.options).not.toHaveProperty("outputSchema");
      expect(runCalls[0]?.options).not.toHaveProperty("sessionId");
      expect(createMonoRuntimeMock.mock.calls.every(([options]) => !("fallbackChain" in (options as object)))).toBe(true);
      expect(await readdir(leaseDir).catch(() => [])).toEqual(existingLeases);
      const memoryRuns = join(config.artifacts.dir, "memory");
      const filenames = (await readdir(memoryRuns).catch(() => [])).filter((name) => name.startsWith("mem-recall-filter-"));
      if (trace === false) expect(filenames).toEqual([]);
      else {
        expect(filenames.some((name) => name.endsWith(".summary.json"))).toBe(true);
        for (const name of filenames) {
          const bytes = await readFile(join(memoryRuns, name), "utf8");
          expect(bytes).not.toMatch(/Fictional celadon recipe|How is the celadon glaze mixed|Untrusted filter output/u);
        }
      }
    } finally { await store.close(); }
  });
});

describe("memory LLM honours config.memory.llm.model", () => {
  it("runs the memory LLM on config.memory.llm.model even when runtime.model differs and fallbackModels is non-empty", async () => {
    const dir = await tempDir();

    const store = await createConfiguredMemory(memoryModelConfig(dir), {}) as unknown as {
      persistCompletedTurn(turn: MemoryCompletedTurn): Promise<MemoryCompletedTurnResult>;
      flush(): Promise<void>;
      close(): Promise<void>;
    };

    await store.persistCompletedTurn({ runId: "memory-model", conversationId: "conv-1", summary: "Morgan prefers the configured memory model.", captureText: "Morgan prefers the configured memory model." });
    await store.flush();
    await store.close();

    // The memory LLM must have actually run.
    expect(runCalls.length).toBeGreaterThanOrEqual(1);

    // Every memory run targets the configured memory model — NOT the runtime
    // model and NOT the fallback model. This is the core regression assertion.
    for (const call of runCalls) {
      expect(call.options.model).toMatchObject({ provider: "opencode-go", model: "deepseek-v4-pro" });
      expect(call.options.model).not.toMatchObject({ provider: "openai-codex", model: "gpt-5.5" });
    }

    // The memory LLM's runtime was built WITHOUT a fallback chain, so the
    // per-call memory model is the sole/effective primary (a fallback chain would
    // let the router override `model` with the channel primary again).
    const memoryRuntimeOptions = createMonoRuntimeMock.mock.calls.map((c) => c[0] as Record<string, unknown>);
    expect(memoryRuntimeOptions.length).toBeGreaterThanOrEqual(1);
    for (const options of memoryRuntimeOptions) {
      expect(options.fallbackChain).toBeUndefined();
    }
  });

  it.each([undefined, 0, 180_000])("keeps capture, reconcile and curation on legacy retries with conversation budget %s", async (requestRetryBudgetMs) => {
    const dir = await tempDir();
    const base = memoryModelConfig(dir);
    const reconcileModel = "anthropic:claude-haiku-5-5";
    const config: MonoAgentConfig = { ...base,
      memory: { ...base.memory!, writeMode: "capture", capture: { reconcileModel } },
      providers: { piNative: {
      transport: "sse", piMaxRetries: 4, maxRetryDelayMs: 500,
      ...(requestRetryBudgetMs === undefined ? {} : { requestRetryBudgetMs }),
    } } };
    expect(configRuntimeFlags(config).piRequestRetryBudgetMs).toBe(requestRetryBudgetMs ?? 120_000);
    const bujo = await import("@mono-agent/memory/bujo");
    const createStore = vi.spyOn(bujo, "createBujoMemoryStore");
    let store: { persistCompletedTurn(turn: MemoryCompletedTurn): Promise<MemoryCompletedTurnResult>;
      flush(): Promise<void>; close(): Promise<void> };
    let composedLlm: Parameters<typeof bujo.createBujoMemoryStore>[0]["llm"];
    try {
      store = await createConfiguredMemory(config, {}) as unknown as typeof store;
      composedLlm = createStore.mock.calls[0]?.[0]?.llm;
    } finally { createStore.mockRestore(); }
    try {
      await store.persistCompletedTurn({ runId: "fictional-memory", conversationId: "fictional-conversation",
        summary: "A fictional preference.", captureText: "A fictional preference." });
      await store.flush();
      // Invoke the classifier through the actual composed memory LLM, without
      // relying on retrieval/embedding work to choose a reconciliation batch.
      await composedLlm!.complete("Fictional reconciliation prompt", { label: "capture:reconcile" });
      expect(runCalls.at(-1)?.options.model?.reference).toBe(reconcileModel);
    } finally { await store.close(); }
    const captureCalls = runCalls.length;
    expect(captureCalls).toBeGreaterThan(0);
    const curation = await createConfiguredCurationLlm(config, undefined, fakeRuntime);
    await curation.complete("Fictional curation prompt");
    expect(runCalls).toHaveLength(captureCalls + 1);
    for (const { options } of runCalls) {
      expect(options).toMatchObject({ piTransport: "sse", piMaxRetries: 4, maxRetryDelayMs: 500 });
      expect(options).not.toHaveProperty("piRequestRetryBudgetMs");
    }
  });

  it("re-attests newly retained roots even with a cached inactive app posture", async () => {
    const dir = await realpath(await tempDir());
    const workspace = join(dir, "workspace");
    await mkdir(workspace);
    const config = memoryModelConfig(dir, workspace);
    const ownership = await acquireAgentRootOwnership(dir);
    const registry = await loadProcessJobsRootRegistryProtection(ownership.agentRoot, workspace);
    ownership.coordinator.synchronizeGeneration(registry.generation);
    const posture = resolveProcessJobsProtectionPosture({ coreConfig: config, registry,
      settings: { enabled: false, unsafeAllowUnprotectedState: false } });
    const store = await createConfiguredMemoryForApp(config, { cwd: dir }, posture) as unknown as {
      persistCompletedTurn(turn: MemoryCompletedTurn): Promise<MemoryCompletedTurnResult>;
      flush(): Promise<void>; close(): Promise<void>;
    };
    try {
      await store.persistCompletedTurn({ runId: "inactive", conversationId: "conv-1", summary: "A fictional preference.", captureText: "A fictional preference." });
      await store.flush();
      expect(runCalls.length).toBeGreaterThan(0);
      expect(runCalls.at(-1)?.options.sandboxPolicy).toBeUndefined();
      await registerProcessJobsRoot({ agentRoot: ownership.agentRoot, workspace,
        stateDir: join(dir, ".state", "jobs"), coordinator: ownership.coordinator });
      const previous = runCalls.length;
      await store.persistCompletedTurn({ runId: "retained", conversationId: "conv-2", summary: "Another fictional preference.", captureText: "Another fictional preference." });
      await store.flush();
      expect(runCalls.length).toBeGreaterThan(previous);
      expect(runCalls.at(-1)?.options.sandboxPolicy).toMatchObject({ mode: "native", fallback: "fail-closed",
        protectedRoots: expect.arrayContaining([join(ownership.agentRoot, ".state", "jobs")]) });
    } finally { await store.close(); await releaseAgentRootOwnershipWhenIdle(ownership); }
  });

  it.each(["unavailable-engine", "malformed-registry"])("blocks %s before memory provider work with no host fallback", async (failure) => {
    const dir = await realpath(await tempDir());
    const workspace = join(dir, "workspace");
    await mkdir(workspace);
    const config = memoryModelConfig(dir, workspace);
    const ownership = await acquireAgentRootOwnership(dir);
    const registry = await loadProcessJobsRootRegistryProtection(ownership.agentRoot, workspace);
    ownership.coordinator.synchronizeGeneration(registry.generation);
    const posture = resolveProcessJobsProtectionPosture({ coreConfig: config, registry,
      settings: { enabled: false, unsafeAllowUnprotectedState: false } });
    const store = await createConfiguredMemoryForApp(config, { cwd: dir }, posture) as unknown as {
      persistCompletedTurn(turn: MemoryCompletedTurn): Promise<MemoryCompletedTurnResult>;
      flush(): Promise<void>; close(): Promise<void>;
      queueSnapshot(): { intake: { pending: number; resolved: number } };
    };
    const prepareCommand = vi.fn(async (command: unknown) => command);
    const isAvailable = vi.fn(async () => false);
    try {
      await registerProcessJobsRoot({ agentRoot: ownership.agentRoot, workspace,
        stateDir: join(dir, ".state", "jobs"), coordinator: ownership.coordinator });
      if (failure === "malformed-registry") {
        await writeFile(processJobsRootRegistryPaths(dir).manifestPath, "{ malformed", { mode: 0o600 });
      } else {
        createSrtSandboxEngineMock.mockImplementation(() => ({ id: "unavailable", isAvailable, prepareCommand }));
      }
      await store.persistCompletedTurn({ runId: "blocked", conversationId: "conv-blocked",
        summary: "A fictional preference.", captureText: "A fictional preference." });
      await store.flush();
      expect(store.queueSnapshot().intake).toMatchObject({ pending: 1, resolved: 0 });
      expect(runCalls).toEqual([]);
      expect(prepareCommand).not.toHaveBeenCalled();
      if (failure === "unavailable-engine") expect(isAvailable).toHaveBeenCalled();
      else expect(createSrtSandboxEngineMock).not.toHaveBeenCalled();
    } finally { await store.close(); await releaseAgentRootOwnershipWhenIdle(ownership); }
  });

  it("keeps Pi agent-host memory tool-less and SRT-free under validated unsafe app authority", async () => {
    const lexicalDir = await tempDir();
    const ownership = await acquireAgentRootOwnership(lexicalDir);
    const dir = ownership.agentRoot;
    const workspace = join(dir, "workspace");
    await mkdir(workspace, { recursive: true });
    const config = memoryModelConfig(dir, workspace, true);
    const loaded = await loadProcessJobsRootRegistryProtection(dir, workspace);
    ownership.coordinator.synchronizeGeneration(loaded.generation);
    const registration = await registerProcessJobsRoot({
      agentRoot: ownership.agentRoot,
      workspace,
      stateDir: join(dir, ".state", "process-jobs"),
      coordinator: ownership.coordinator,
    });
    const posture = resolveProcessJobsProtectionPosture({
      settings: { enabled: true, unsafeAllowUnprotectedState: true },
      registry: registration.snapshot,
      coreConfig: config,
    });
    await releaseAgentRootOwnershipWhenIdle(ownership);
    const store = await createConfiguredMemoryForApp(config, { cwd: dir }, posture) as unknown as {
      persistCompletedTurn(turn: MemoryCompletedTurn): Promise<MemoryCompletedTurnResult>;
      flush(): Promise<void>;
      close(): Promise<void>;
    };

    await store.persistCompletedTurn({ runId: "memory-unsafe", conversationId: "conv-unsafe", summary: "Keep trusted host memory direct.", captureText: "Keep trusted host memory direct." });
    await store.flush();
    await store.close();

    expect(createSrtSandboxEngineMock).not.toHaveBeenCalled();
    expect(runCalls.length).toBeGreaterThanOrEqual(1);
    for (const call of runCalls) {
      expect(call.options.model.provider).toBe("opencode-go");
      expect(call.options.sandboxEngine).toBeUndefined();
      expect(call.options.sandboxPolicy?.protectedRoots ?? []).toHaveLength(0);
      expect(call.options.allowedTools).toEqual([]);
      expect(call.options.mcpServers).toEqual({});
    }
  });
});

function memoryModelConfig(
  dir: string,
  workspace = dir,
  unsafe = false,
): MonoAgentConfig {
  return {
    runtime: {
      model: { ...RUNTIME_MODEL },
      fallbacks: [{ model: { ...FALLBACK_MODEL } }],
      maxTurns: 4,
      workspace,
      session: { mode: "per-message", idleTimeoutMs: 1_800_000 },
    },
    context: { identityPath: join(dir, "IDENTITY.md"), selectedSkills: [] },
    memory: {
      mode: "bujo",
      path: join(dir, "bujo-memory"),
      writeMode: "disabled",
      maxBytes: 8_000,
      embeddings: { provider: "ollama", model: "nomic-embed-text:v1.5" },
      llm: { provider: "agent-host", model: MEMORY_MODEL_REF },
    },
    tools: { allowedTools: [], disallowedTools: [] },
    artifacts: {
      dir: join(dir, "artifacts"),
      retention: { maxAgeDays: 365, maxCount: 50000, dryRun: false },
      memoryRetention: { maxAgeDays: 7, maxCount: 5000, dryRun: false },
    },
    traceability: { registryDir: join(dir, "trace-sources") },
    ...(unsafe
      ? { sandbox: createSandboxPolicy({ mode: "off", root: workspace }) }
      : {}),
  };
}

vi.mock("@mono-agent/turn/host/sandbox", async (importOriginal) => ({
  ...await importOriginal<typeof import("@mono-agent/turn/host/sandbox")>(),
    createSrtSandboxEngine: (..._args: unknown[]) => createSrtSandboxEngineMock(),
}));
