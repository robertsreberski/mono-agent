import { grant } from "./agent/fixtures.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

const executeMock = vi.fn();
const adapterLoadMock = vi.fn();
const assertEngineTurnModelRefMock = vi.fn();

vi.mock("../execution/pi/model-ref.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../execution/pi/model-ref.js")>();
  return { assertEngineTurnModelRef: (ref: unknown) => { assertEngineTurnModelRefMock(ref); actual.assertEngineTurnModelRef(ref as Parameters<typeof actual.assertEngineTurnModelRef>[0]); } };
});

vi.mock("../execution/pi/run.js", async (importOriginal) => {
  adapterLoadMock();
  const actual = await importOriginal<typeof import("../execution/pi/run.js")>();
  return {
    ...actual,
    engineTurnAdapter: { id: "stub", execute: (...args: unknown[]) => executeMock(...args) },
  };
});

const resolverMock = vi.fn(() => { throw new Error("Runtime must not dispatch through a resolver"); });
vi.mock("../runtime/bridges.js", () => ({
  resolveEngineTurnAdapter: (...args: []) => resolverMock(...args),
}));

type FixtureRuntime = Omit<ReturnType<typeof import("../runtime/create-runtime.js").createRuntime>, "run" | "configureTools"> & {
  run(system: string, options: Record<string, unknown>): ReturnType<ReturnType<typeof import("../runtime/create-runtime.js").createRuntime>["run"]>;
  configureTools(options: Record<string, unknown>): void;
};
const { createRuntime } = await import("../runtime/create-runtime.js") as unknown as {
  createRuntime(host?: Record<string, unknown>): FixtureRuntime;
};
const adapterLoadsAtRuntimeImport = adapterLoadMock.mock.calls.length;

function modelRef(provider: string, model: string) {
  return { provider, model, reference: `${provider}:${model}` };
}

beforeEach(() => {
  executeMock.mockReset();
  resolverMock.mockClear();
  assertEngineTurnModelRefMock.mockReset();
});


describe("createRuntime", () => {
  it("rejects malformed references without importing the engine adapter", async () => {
    await expect(createRuntime().run("Fictional rules", { model: {} })).rejects.toThrow("unsupported model reference: expected <provider>:<model>");
    expect(adapterLoadMock).not.toHaveBeenCalled();
  });

  it("does not eagerly import the engine adapter", () => {
    expect(adapterLoadsAtRuntimeImport).toBe(0);
  });
  it("exposes run() and configureTools() and threads a per-instance tool context to bridge.execute", async () => {
    executeMock.mockResolvedValue({ text: "ok" });
    const runtime = createRuntime({
      workspace: "/tmp/work",
      repoRoot: "/tmp/repo",
      additionalReadRoots: ["/tmp/read"],
      additionalWriteRoots: ["/tmp/write"],
      ripgrepPath: "/usr/bin/rg",
      qaOutputDir: "/tmp/qa",
    });
    expect(typeof runtime.run).toBe("function");
    expect(typeof runtime.configureTools).toBe("function");
    await runtime.run("sys", { model: modelRef("anthropic", "x") });
    // The host tool config lives on the per-instance context threaded to the
    // bridge — NOT published to the process-global default context.
    expect(executeMock.mock.calls[0]![1].toolContext).toMatchObject({
      workspace: "/tmp/work",
      repoRoot: "/tmp/repo",
      additionalReadRoots: ["/tmp/read"],
      additionalWriteRoots: ["/tmp/write"],
      ripgrepPath: "/usr/bin/rg",
      qaOutputDir: "/tmp/qa",
    });
  });

  it("observes only the scoped ordinary parent run on a shared native runtime", async () => {
    const { observeMonoToolRosterDuring } = await import("../runtime/create-runtime.js");
    const observe = vi.fn();
    const foreign = vi.fn();
    executeMock.mockImplementation(async (_prompt, options) => {
      options.observeToolRoster?.(["Read"]);
      return { text: "ok" };
    });
    const runtime = createRuntime();
    const model = modelRef("anthropic", "x");
    await Promise.all([
      observeMonoToolRosterDuring(observe, async () => {
        await runtime.run("ordinary", { model });
        await runtime.run("no tools", { model, allowedTools: [] });
        await runtime.run("child", { model, subagents: { depth: 1 } });
      }),
      runtime.run("other channel", { model, observeToolRoster: foreign }),
    ]);
    expect(observe).toHaveBeenCalledExactlyOnceWith(["Read"]);
    expect(foreign).not.toHaveBeenCalled();
  });

  it("ignores host keys it does not recognize when building the tool context", async () => {
    executeMock.mockResolvedValue({ text: "ok" });
    const runtime = createRuntime({ workspace: "/tmp/work", unrelated: "ignored" });
    await runtime.run("sys", { model: modelRef("anthropic", "x") });
    const { toolContext } = executeMock.mock.calls[0]![1];
    expect(toolContext.workspace).toBe("/tmp/work");
    expect(toolContext.unrelated).toBeUndefined();
  });

  it("clones request tool environment into one run without contaminating the shared context", async () => {
    executeMock.mockResolvedValue({ text: "ok" });
    const runtime = createRuntime({ workspace: "/tmp/work" });
    const toolEnvironment = { schema: 1, values: { MULTICA_TASK_ID: "task-1" } };

    await runtime.run("first", { model: modelRef("faux", "x"), toolEnvironment });
    await runtime.run("second", { model: modelRef("faux", "x") });

    expect(executeMock.mock.calls[0]![1].toolContext).toMatchObject({ toolEnvironment });
    expect(executeMock.mock.calls[1]![1].toolContext).not.toHaveProperty("toolEnvironment");
    expect(executeMock.mock.calls[0]![1].toolContext).not.toBe(executeMock.mock.calls[1]![1].toolContext);
  });

  it("rejects removed flat settings before resolving a provider", async () => {
    const runtime = createRuntime();
    await expect(runtime.run("sys", { model: modelRef("faux", "x"), settings: {} }))
      .rejects.toThrow("runOptions.settings was removed");
    expect(assertEngineTurnModelRefMock).not.toHaveBeenCalled();
  });

  it("run() throws without a model", async () => {
    const runtime = createRuntime();
    await expect(runtime.run("sys", {})).rejects.toThrow(/requires options.model/);
  });

  it("run() dispatches directly with the supplied model, bypassing both resolvers", async () => {
    executeMock.mockResolvedValue({ text: "ok" });
    const runtime = createRuntime();
    const model = modelRef("anthropic", "claude-sonnet-4-6");
    await runtime.run("sys", { model, liveInput: false });
    expect(assertEngineTurnModelRefMock).toHaveBeenCalledWith(model);
    expect(executeMock).toHaveBeenCalledOnce();
    expect(resolverMock).not.toHaveBeenCalled();
  });

  it("run() defaults liveInput to false when omitted", async () => {
    executeMock.mockResolvedValue({ text: "ok" });
    const runtime = createRuntime();
    await runtime.run("sys", { model: modelRef("anthropic", "x") });
    expect(assertEngineTurnModelRefMock).toHaveBeenCalledWith(
      modelRef("anthropic", "x"),
    );
  });

  it("emits one metadata-only live_input_applied event after a bridge acknowledges guidance", async () => {
    const acknowledge = vi.fn(() => "recorded");
    const events: Array<{ type: string; [key: string]: unknown }> = [];
    executeMock.mockImplementationOnce(async (_systemPrompt, options) => {
      const next = await options.liveInput[Symbol.asyncIterator]().next();
      next.value.acknowledge({ providerEntryId: "entry-1", providerRunId: "run-1" });
      next.value.acknowledge({ providerEntryId: "entry-1", providerRunId: "run-1" });
      return { text: "ok", events: [] };
    });
    const runtime = createRuntime();
    const liveInput = {
      async *[Symbol.asyncIterator]() {
        yield {
          body: "Do not expose this full guidance",
          id: "follow-up-1",
          receivedAt: "2026-07-22T08:30:00.000Z",
          acknowledge,
        };
      },
    };

    await runtime.run("sys", {
      model: modelRef("anthropic", "x"),
      liveInput,
      onEvent: (event: { type: string; [key: string]: unknown }) => events.push(event),
    });

    expect(acknowledge).toHaveBeenCalledTimes(1);
    expect(events).toEqual([
      {
        type: "live_input_consumed",
        inputId: "follow-up-1",
        receivedAt: "2026-07-22T08:30:00.000Z",
        providerEntryId: "entry-1",
        providerRunId: "run-1",
      },
      {
        type: "live_input_applied",
        inputId: "follow-up-1",
        receivedAt: "2026-07-22T08:30:00.000Z",
        providerEntryId: "entry-1",
        providerRunId: "run-1",
      },
      {
        type: "live_input_consumed",
        inputId: "follow-up-1",
        receivedAt: "2026-07-22T08:30:00.000Z",
        providerEntryId: "entry-1",
        providerRunId: "run-1",
        late: true,
      },
    ]);
    for (const event of events) {
      expect(event).not.toHaveProperty("body");
      expect(event).not.toHaveProperty("text");
    }
  });

  it("keeps direct-runtime callback failures and uncertainty terminal without false applied events", async () => {
    const uncertain = vi.fn(() => "recorded");
    const events: Array<{ type: string; [key: string]: unknown }> = [];
    executeMock.mockImplementationOnce(async (_systemPrompt, options) => {
      const iterator = options.liveInput[Symbol.asyncIterator]();
      const consumed = await iterator.next();
      consumed.value.acknowledge({ providerEntryId: "entry-consumed", providerRunId: "run-1" });
      const ambiguous = await iterator.next();
      ambiguous.value.accepted({ providerEntryId: "entry-uncertain", providerRunId: "run-1" });
      ambiguous.value.uncertain({
        reason: "delivery_uncertain",
        providerEntryId: "entry-uncertain",
        providerRunId: "run-1",
      });
      return { text: "ok", events: [] };
    });
    const runtime = createRuntime();
    const liveInput = {
      async *[Symbol.asyncIterator]() {
        yield { body: "private consumed guidance", id: "consumed", acknowledge: () => undefined };
        yield { body: "private uncertain guidance", id: "uncertain", uncertain };
      },
    };

    await runtime.run("sys", {
      model: modelRef("anthropic", "x"),
      liveInput,
      onEvent: (event: { type: string; [key: string]: unknown }) => events.push(event),
    });

    expect(uncertain).toHaveBeenCalledTimes(1);
    expect(events.map((event) => event.type)).toEqual([
      "live_input_consumed",
      "live_input_settlement_unconfirmed",
      "live_input_native_accepted",
      "live_input_uncertain",
    ]);
    expect(events).not.toContainEqual(expect.objectContaining({ type: "live_input_applied" }));
    for (const event of events) {
      expect(event).not.toHaveProperty("body");
      expect(event).not.toHaveProperty("text");
    }
  });

  it("run() forwards host defaults under per-call options to bridge.execute", async () => {
    executeMock.mockResolvedValue({ text: "ok" });
    const resolveCustomPricing = () => null;
    const persistArtifact = () => null;
    const onCompactionRecorded = () => undefined;
    const resolvePiApiKey = async () => "key";
    const runtime = createRuntime({
      resolveCustomPricing,
      persistArtifact,
      onCompactionRecorded,
      resolvePiApiKey,
    });
    await runtime.run("sys", {
      model: modelRef("anthropic", "x"),
      cwd: "/work",
    });
    expect(executeMock).toHaveBeenCalledTimes(1);
    const [systemPrompt, options] = executeMock.mock.calls[0]!;
    expect(systemPrompt).toBe("sys");
    expect(options).toMatchObject({
      cwd: "/work",
      resolveCustomPricing,
      persistArtifact,
      onCompactionRecorded,
      resolvePiApiKey,
    });
  });

  it("composes and awaits owned plus host compaction recording without accepting a forged recording flag", async () => {
    const order: string[] = [];
    executeMock.mockImplementation(async (_system, request) => {
      expect(request.continuityRecording).toBe(true);
      await request.onCompactionRecorded({ summary: "Fictional durable summary." });
      return { text: "ok" };
    });
    const runtime = createRuntime({ onCompactionRecorded: async () => { await Promise.resolve(); order.push("host"); } });
    await runtime.run("sys", { model: modelRef("faux", "m"), onCompactionPreparing: async () => {},
      onCompactionRecorded: async () => { await Promise.resolve(); order.push("owned"); } });
    expect(order).toEqual(["owned", "host"]);
    executeMock.mockResolvedValue({ text: "ok" });
    await runtime.run("sys", { model: modelRef("faux", "m"), continuityRecording: true });
    expect(executeMock.mock.calls.at(-1)![1]).not.toHaveProperty("continuityRecording");
  });

  it("run() lets a run-bound artifact sink replace the host default", async () => {
    executeMock.mockResolvedValue({ text: "ok" });
    const hostSink = () => null;
    const runSink = () => "/tmp/run/tool-output.txt";
    const runtime = createRuntime({ persistArtifact: hostSink });

    await runtime.run("sys", {
      model: modelRef("anthropic", "x"),
      persistArtifact: runSink,
    });

    expect(executeMock.mock.calls[0]![1].persistArtifact).toBe(runSink);
  });

  it("run() does not bind host keys the RuntimeRequest shape no longer declares", async () => {
    executeMock.mockResolvedValue({ text: "ok" });
    // These three belonged to the deleted ACP *client* backend (the ACP server
    // bridge never used them). HOST_KEYS must stay identical to the
    // `Pick<TurnHostOptions, ...>` clause of RuntimeRequest, so a host
    // that still passes them gets them dropped rather than smuggled onto a
    // request shape that does not admit them.
    const runtime = createRuntime({
      resolveAcpProfile: () => ({}),
      onAcpInteractionRequest: () => undefined,
      acpSessionTokenKey: "legacy-acp-token",
      resolveCustomPricing: () => null,
    });
    await runtime.run("sys", { model: modelRef("anthropic", "x") });

    const [, options] = executeMock.mock.calls[0]!;
    expect(options).not.toHaveProperty("resolveAcpProfile");
    expect(options).not.toHaveProperty("onAcpInteractionRequest");
    expect(options).not.toHaveProperty("acpSessionTokenKey");
    expect(options.resolveCustomPricing).toBeTypeOf("function");
  });

  it("run() lets per-call options override host defaults", async () => {
    executeMock.mockResolvedValue({ text: "ok" });
    const hostResolver = () => "host";
    const callResolver = () => "call";
    const runtime = createRuntime({ resolveCustomPricing: hostResolver });
    await runtime.run("sys", {
      model: modelRef("anthropic", "x"),
      resolveCustomPricing: callResolver,
    });
    expect(executeMock.mock.calls[0]![1].resolveCustomPricing).toBe(callResolver);
  });

  it("configureTools() updates the instance context observed by the next run", async () => {
    executeMock.mockResolvedValue({ text: "ok" });
    const runtime = createRuntime({ workspace: "/tmp/initial" });
    runtime.configureTools({ workspace: "/tmp/updated", ripgrepPath: "/opt/rg" });
    await runtime.run("sys", { model: modelRef("anthropic", "x") });
    expect(executeMock.mock.calls[0]![1].toolContext).toMatchObject({
      workspace: "/tmp/updated",
      ripgrepPath: "/opt/rg",
    });
  });

  it("configureTools() can explicitly clear previously configured tool state", async () => {
    executeMock.mockResolvedValue({ text: "ok" });
    const sandboxPolicy = { mode: "native", marker: "configured" };
    const sandboxEngine = { name: "srt" };
    const runtime = createRuntime({ sandboxPolicy, sandboxEngine });
    runtime.configureTools({ sandboxPolicy: undefined, sandboxEngine: undefined });

    await runtime.run("sys", { model: modelRef("anthropic", "x"), messages: [] });

    const options = executeMock.mock.calls.at(-1)![1];
    expect(options.toolContext.sandboxPolicy).toBeUndefined();
    expect(options.toolContext.sandboxEngine).toBeUndefined();
  });

  it("configureTools() ignores unknown keys", async () => {
    executeMock.mockResolvedValue({ text: "ok" });
    const runtime = createRuntime();
    runtime.configureTools({ workspace: "/w", bogus: "nope" });
    await runtime.run("sys", { model: modelRef("anthropic", "x") });
    const { toolContext } = executeMock.mock.calls[0]![1];
    expect(toolContext.workspace).toBe("/w");
    expect(toolContext.bogus).toBeUndefined();
  });

  it("merges prompt overrides with run-over-host per-field precedence", async () => {
    executeMock.mockResolvedValue({ text: "ok" });
    const hostInstruction = () => "host-instruction";
    const hostFinalization = () => "host-finalization";
    const hostEmpty = () => "host-empty";
    const runEmpty = () => "run-empty";
    const runInstruction = () => "run-instruction";
    const runtime = createRuntime({
      prompts: { structuredOutputInstruction: hostInstruction, structuredOutputFinalization: hostFinalization, emptyReplyFinalization: hostEmpty },
    });
    await runtime.run("sys", {
      model: modelRef("faux", "x"),
      // Run overrides selected fields; the host's other prompt default survives.
      prompts: { structuredOutputInstruction: runInstruction, emptyReplyFinalization: runEmpty },
    });
    const { prompts } = executeMock.mock.calls[0]![1];
    expect(prompts.emptyReplyFinalization).toBe(runEmpty);
    expect(prompts.structuredOutputInstruction).toBe(runInstruction); // run wins
    expect(prompts.structuredOutputFinalization).toBe(hostFinalization); // host fills the rest
  });

  it("passes host-only prompt overrides through when the run supplies none", async () => {
    executeMock.mockResolvedValue({ text: "ok" });
    const hostGuidance = () => "g";
    const runtime = createRuntime({ prompts: { liveInputGuidance: hostGuidance } });
    await runtime.run("sys", { model: modelRef("faux", "x") });
    expect(executeMock.mock.calls[0]![1].prompts).toEqual({ liveInputGuidance: hostGuidance });
  });

  it("omits prompts entirely when neither host nor run supply any", async () => {
    executeMock.mockResolvedValue({ text: "ok" });
    const runtime = createRuntime();
    await runtime.run("sys", { model: modelRef("faux", "x") });
    expect(executeMock.mock.calls[0]![1].prompts).toBeUndefined();
  });

  it("two runtime instances keep independent tool contexts (no cross-instance clobber)", async () => {
    executeMock.mockResolvedValue({ text: "ok" });
    const a = createRuntime({ workspace: "/tmp/a", runtimeBrand: { schemaPrefix: "aa" } });
    const b = createRuntime({ workspace: "/tmp/b", runtimeBrand: { schemaPrefix: "bb" } });
    // Mutate a AFTER b exists — the old global singleton would have leaked this
    // across both instances.
    a.configureTools({ workspace: "/tmp/a-updated" });
    await a.run("sys", { model: modelRef("anthropic", "x") });
    await b.run("sys", { model: modelRef("anthropic", "x") });
    const ctxA = executeMock.mock.calls[0]![1].toolContext;
    const ctxB = executeMock.mock.calls[1]![1].toolContext;
    expect(ctxA).not.toBe(ctxB);
    expect(ctxA.workspace).toBe("/tmp/a-updated");
    expect(ctxB.workspace).toBe("/tmp/b");
    expect(ctxA.runtimeBrand.schemaPrefix).toBe("aa");
    expect(ctxB.runtimeBrand.schemaPrefix).toBe("bb");
  });

describe("createRuntime subagent seam", () => {
  const model = modelRef("faux", "m");
  const definition = { name: "researcher", description: "d", systemPrompt: "child system prompt",
    grant: { ...grant, native: { ...grant.native!, allowedTools: ["Read"] } } };
  const subagents = { definitions: [definition] };
  const route = { harness: "native", origin: "parent", context1M: false, model };

  it("supplies a kernel self-run so the Agent tool works without host wiring", async () => {
    executeMock.mockResolvedValue({ text: "ok", events: [] });
    const runtime = createRuntime();
    await runtime.run("parent", { model, subagents });

    const forwarded = executeMock.mock.calls[0]![1];
    expect(typeof forwarded.subagents.run).toBe("function");
    expect(forwarded.subagents.definitions).toBe(subagents.definitions);
  });

  it.each([
    [{}, "parent", "xhigh"],
    [{ model: modelRef("faux", "pinned"), effort: "low" }, "pinned", "low"],
    [{ model: modelRef("faux", "override"), effort: "high" }, "override", "high"],
  ])("applies child definition over parent route: %j", async (_override, expectedModel, expectedEffort) => {
    executeMock.mockResolvedValue({ text: "ok", events: [] });
    const runtime = createRuntime();
    await runtime.run("parent", { model, subagents });
    const childRun = executeMock.mock.calls[0]![1].subagents.run;
    executeMock.mockClear();
    await childRun({ prompt: "x", definition, route: { ...route, model: modelRef("faux", expectedModel), effort: expectedEffort } });
    expect(executeMock.mock.calls[0]![1]).toMatchObject({ model: modelRef("faux", expectedModel), effort: expectedEffort });
  });

  it("refuses named MCP grants rather than silently dropping the servers in kernel self-run", async () => {
    executeMock.mockResolvedValue({ text: "ok", events: [] });
    const runtime = createRuntime();
    await runtime.run("parent", { model, subagents });
    const childRun = executeMock.mock.calls[0]![1].subagents.run;
    await expect(childRun({ route, definition: { ...definition, grant: { ...grant, native: { ...grant.native!, mcpServers: ["example"] } } } }))
      .rejects.toThrow("Resolving subagent MCP servers");
    expect(executeMock).toHaveBeenCalledTimes(1);
  });

  it("does not overwrite a host-supplied run callback", async () => {
    executeMock.mockResolvedValue({ text: "ok", events: [] });
    const hostRun = vi.fn();
    const runtime = createRuntime();
    await runtime.run("parent", { model, subagents: { ...subagents, run: hostRun } });

    expect(executeMock.mock.calls[0]![1].subagents.run).toBe(hostRun);
  });

  it("runs a child turn one level deeper, with no session or steering state", async () => {
    executeMock.mockResolvedValue({ text: "child answer", events: [] });
    const runtime = createRuntime();
    await runtime.run("parent", { model, subagents });

    const childRun = executeMock.mock.calls[0]![1].subagents.run;
    executeMock.mockClear();
    const result = await childRun({
      systemPrompt: "child system prompt",
      prompt: "do the thing",
      definition, route,
      model,
      maxTurns: 7,
      depth: 1,
      abortSignal: new AbortController().signal,
      onEvent: () => {},
    });

    expect(result.text).toBe("child answer");
    const childOptions = executeMock.mock.calls[0]![1];
    expect(executeMock.mock.calls[0]![0]).toBe("child system prompt");
    expect(childOptions.messages).toEqual([{ role: "user", content: "do the thing" }]);
    expect(childOptions.maxTurns).toBe(7);
    expect(childOptions.allowedTools).toEqual(["Read"]);
    // Depth 1 is what makes getPiBuiltinTools refuse to register Agent for the
    // child, so a subagent can never spawn subagents even via a custom run.
    expect(childOptions.subagents).toEqual({ depth: 1, run: expect.any(Function) });
    expect(childOptions.sessionId).toBeUndefined();
    expect(childOptions.liveInput).toBeUndefined();
  });

  it("gives a default-runner child one factual start snapshot of its budget", async () => {
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(Date.UTC(2030, 0, 1, 9, 0, 0));
    try {
      executeMock.mockResolvedValue({ text: "ok", events: [] });
      const runtime = createRuntime();
      await runtime.run("parent", { model, subagents });
      const childRun = executeMock.mock.calls[0]![1].subagents.run;
      executeMock.mockClear();
      const turnBudget = { deadlineAt: Date.now() + 600_000, limitedBy: "turn_timeout", phase: "main" };
      await childRun({ systemPrompt: "s", prompt: "Review the fictional draft", definition, route,
        maxTurns: 3, depth: 1, turnBudget, abortSignal: new AbortController().signal, onEvent: () => {} });
      const childOptions = executeMock.mock.calls[0]![1];
      expect(childOptions.turnBudget).toEqual(turnBudget);
      expect(childOptions.messages).toEqual([{ role: "user", content: "[Host budget as of 2030-01-01T09:00:00.000Z: 10m 0s of turn time left "
        + "(deadline 2030-01-01T09:10:00.000Z, set by the turn timeout); at most 3 model responses; tools called in the last one run without "
        + "their results returning.]\n\nReview the fictional draft" }]);
      // An unrepresentable deadline adds only the valid turn fact, never a throw.
      executeMock.mockClear();
      await childRun({ systemPrompt: "s", prompt: "p", definition, route, maxTurns: 3, depth: 1,
        turnBudget: { deadlineAt: 9e15, limitedBy: "turn_timeout" }, abortSignal: new AbortController().signal, onEvent: () => {} });
      expect(executeMock.mock.calls[0]![1].messages[0].content).toMatch(/^\[Host budget as of [^\]]*: at most 3 model responses;[^\]]*\]\n\np$/u);
    } finally { vi.useRealTimers(); }
  });

  it("gives a child its own WebSearch budget while inheriting web configuration", async () => {
    executeMock.mockResolvedValue({ text: "ok", events: [] });
    const runtime = createRuntime();
    const webSearchConfig = { backend: "keyless", maxRequestsPerRun: 2 };
    const webFetchConfig = { render: "never", browserCommand: "agent-browser" };
    const webRequestCoordinator = { scope: "test", acquire: vi.fn() };
    const webBrowserCommandResolver = async () => ({ command: "agent-browser" });
    await runtime.run("parent", {
      model, subagents, webSearchConfig, webFetchConfig, webRequestCoordinator, webBrowserCommandResolver,
    });

    const parentOptions = executeMock.mock.calls[0]![1];
    const childRun = parentOptions.subagents.run;
    executeMock.mockClear();
    await childRun({
      systemPrompt: "s",
      prompt: "p",
      definition: { ...definition, grant: { ...grant, native: { ...grant.native!, allowedTools: ["WebSearch", "WebFetch"] } } }, route,
      model,
      maxTurns: 3,
      depth: 1,
      abortSignal: new AbortController().signal,
      onEvent: () => {},
    });

    const childOptions = executeMock.mock.calls[0]![1];
    expect(childOptions).toMatchObject({ webSearchConfig, webFetchConfig, webRequestCoordinator });
    expect(parentOptions.webBrowserCommandResolver).toBe(webBrowserCommandResolver);
    expect(childOptions.webBrowserCommandResolver).toBe(webBrowserCommandResolver);
    expect(childOptions.webSearchState).not.toBe(parentOptions.webSearchState);
    expect(childOptions.webSearchState).toMatchObject({ maxRequests: 2, requestsUsed: 0 });
  });

  it("confines a child with the parent's sandbox policy", async () => {
    executeMock.mockResolvedValue({ text: "ok", events: [] });
    const runtime = createRuntime();
    await runtime.run("parent", { model, subagents });
    const childRun = executeMock.mock.calls[0]![1].subagents.run;

    executeMock.mockClear();
    const sandboxPolicy = { mode: "read-only", network: { mode: "deny" } };
    await childRun({
      systemPrompt: "s",
      prompt: "p",
      definition, route,
      model,
      maxTurns: 3,
      depth: 1,
      sandboxPolicy,
      sandboxEngine: { id: "srt" },
      abortSignal: new AbortController().signal,
      onEvent: () => {},
    });

    expect(executeMock.mock.calls[0]![1]).toMatchObject({ sandboxPolicy, sandboxEngine: { id: "srt" } });
  });

  it("forwards the parent's skill context to a bare-kernel child", async () => {
    // Same reasoning as the sandbox policy: these are per-run options, so a child
    // that does not receive them gets no index and — since ReadSkill is only built
    // when `skills` is non-empty — no way to read one either. Without this the bug
    // is merely relocated from the host path down to the kernel default.
    executeMock.mockResolvedValue({ text: "ok", events: [] });
    const runtime = createRuntime();
    await runtime.run("parent", { model, subagents });
    const childRun = executeMock.mock.calls[0]![1].subagents.run;

    executeMock.mockClear();
    const skills = [{ name: "research", description: "Reads the web." }];
    await childRun({
      systemPrompt: "s",
      prompt: "p",
      definition, route,
      model,
      maxTurns: 3,
      depth: 1,
      skills,
      skillsRoot: "/repo/skills",
      abortSignal: new AbortController().signal,
      onEvent: () => {},
    });

    expect(executeMock.mock.calls[0]![1]).toMatchObject({ skills, skillsRoot: "/repo/skills" });
  });
});
});

it.each([
  {}, { provider: "", model: "x", reference: ":x" },
  { provider: "faux", model: "", reference: "faux:" },
  { provider: 1, model: "x", reference: "1:x" },
  { provider: "faux", model: 1, reference: "faux:1" },
  { provider: "faux", model: "x", reference: "different:x" },
])("direct dispatch retains malformed-reference rejection (%j)", async (model) => {
  await expect(createRuntime().run("Fictional rules", { model }))
    .rejects.toThrow("unsupported model reference: expected <provider>:<model>");
  expect(executeMock).not.toHaveBeenCalled();
  expect(resolverMock).not.toHaveBeenCalled();
});
