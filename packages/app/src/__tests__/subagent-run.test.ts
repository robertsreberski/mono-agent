import { accessFor, nativeSpec, primaryFixture, settled } from "./fixtures/native-child.js";
import { resolveSubagentRoute } from "@mono-agent/contracts";
import type { ModelRow, ProfileRow } from "@mono-agent/config";
import type { RuntimeSubagentRunRequest, RuntimeSubagentsOptions } from "@mono-agent/turn/host/types";
import { modelReferenceKey } from "@mono-agent/turn/host/config";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { HOST_TURN_CONTEXT_GUIDANCE } from "@mono-agent/conversation";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { buildSubagentsOptions, createSubagentsRuntimeExtension } from "../composition/configured-subagents.js";
const toolsEntry = pathToFileURL(createRequire(import.meta.url).resolve("@mono-agent/turn/tools"));
const { createAgentManageTool } = await import(new URL("./delegation/agent-manage-tool.js", toolsEntry).href) as typeof import("../../../turn/dist/tools/delegation/agent-manage-tool.js");
import { createSubagentInstanceRegistry, subagentConversationRoot } from "../subagents/subagent-instances.js";
import { describe, expect, it, vi } from "vitest";

import type { MonoAgentConfig } from "@mono-agent/config";
import { resolveJsonMonoAgentConfig } from "../../../config/dist/config.js";
// Exercise the private tool-to-app seam without adding a public runtime export.
const { createAgentTool } = await import(new URL("./delegation/agent-tool.js", toolsEntry).href) as typeof import("../../../turn/dist/tools/delegation/agent-tool.js");
import { createMonoRuntime } from "@mono-agent/turn/host";

const harnessMock = vi.fn((options: Record<string, unknown>) => ({
  options,
  run: vi.fn(),
  dispose: vi.fn(async () => undefined),
}));
const availableOwnerFenceSandboxEngine = {
  id: "configured-owner-fence-test",
  async isAvailable() { return true; },
  async prepareCommand(command: unknown) { return command; },
} as never;

// The single-runtime app describes every parseable model as the Pi backend,
// which supports skills. The skills guard below still has to fail closed for a
// route that does not advertise them, so one canonical reference is described
// as such here; an unparseable reference no longer reaches the guard because
// the harness re-parses the pinned model when binding its session (#829).
const NO_SKILLS_MODEL_REFERENCE = "opencode:glm-5.2";
vi.mock("@mono-agent/turn/host", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@mono-agent/turn/host")>();
  return {
    ...actual,
    describeMonoRuntimeSupport: (model: Parameters<typeof actual.describeMonoRuntimeSupport>[0]) => {
      const support = actual.describeMonoRuntimeSupport(model);
      if (model.reference !== NO_SKILLS_MODEL_REFERENCE || support.backend === undefined) return support;
      return {
        ...support,
        backend: { ...support.backend, capabilities: { ...support.backend.capabilities, supports_skills: false } },
      };
    },
  };
});
vi.mock("@mono-agent/conversation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@mono-agent/conversation")>();
  return { ...actual, createConversationHarness: (options: unknown) => harnessMock(options as Record<string, unknown>) };
});

vi.mock("../durable-state/agent-root-coordinator.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../durable-state/agent-root-coordinator.js")>(),
  acquireAgentRootOwnership: async () => ({
    agentRoot: "/repo",
    coordinator: {
      synchronizeGeneration() {},
      acquireRequestLease: () => ({
        generation: { id: "mono-agent.process-jobs-roots.absent", rootKeys: [] },
        releaseAfterSettlement() {},
      }),
    },
    release() {},
  }),
  releaseAgentRootOwnershipWhenIdle: async (ownership: { release(): void }) => {
    ownership.release();
    return true;
  },
  assertAgentRootLeaseOutsideWorkspace() {},
}));

vi.mock("../process-jobs/process-jobs-root-registry.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../process-jobs/process-jobs-root-registry.js")>(),
  loadProcessJobsRootRegistryProtection: async () => ({
    kind: "empty",
    agentRoot: "/repo",
    registryDir: "/repo/.mono-agent/process-jobs-roots-v1",
    manifestPath: "/repo/.mono-agent/process-jobs-roots-v1/registry.json",
    mutationLockPath: "/repo/.mono-agent/.process-jobs-roots-v1.lock",
    generation: { id: "mono-agent.process-jobs-roots.absent", rootKeys: [] },
    roots: [],
    protectedRoots: [],
  }),
  attestProcessJobsRootRegistrySnapshot: async (snapshot: unknown) => snapshot,
}));

const { createConfiguredConversationHarness } = await import("../index.js");
const { createConfiguredAgentResponderForApp } = await import("../composition/configured-agent.js");

const PRIMARY = { provider: "openai-codex", model: "gpt-5.5", reference: "openai-codex:gpt-5.5" } as const;
const HAIKU = { provider: "anthropic", model: "claude-haiku-4-5", reference: "anthropic:claude-haiku-4-5" } as const;

function monoConfig(
  input?: Omit<NonNullable<MonoAgentConfig["subagents"]>, "profiles" | "models" | "denyTools"> & {
    profiles?: readonly ProfileRow[]; models?: readonly ModelRow[];
  },
  tools: MonoAgentConfig["tools"] = { allowedTools: ["Read", "Agent"], disallowedTools: [] },
): MonoAgentConfig {
  const rows = input && resolveJsonMonoAgentConfig({ cwd: process.cwd(), json: {
    runtime: { model: PRIMARY.reference }, context: { identityPath: "IDENTITY.md" },
    subagents: { enabled: true, models: input.models ?? [], definitions: { version: 2, profiles: input.profiles ?? [] } },
  } }).subagents;
  return {
    runtime: {
      model: PRIMARY,
      retry: { primaryAttempts: 2, backoffMs: 1_000, maxBackoffMs: 15_000 },
      workspace: "/repo",
      session: { mode: "continuous", idleTimeoutMs: 1_800_000 },
    },
    ...(input && rows ? { subagents: { ...input, models: rows.models, profiles: rows.profiles, denyTools: rows.denyTools } } : {}),
    context: { identityPath: "/repo/IDENTITY.md", selectedSkills: [] },
    tools,
    artifacts: {
      dir: "/repo/.mono-agent/artifacts",
      retention: { maxAgeDays: 365, maxCount: 50_000, dryRun: false },
      memoryRetention: { maxAgeDays: 7, maxCount: 5_000, dryRun: false },
    },
    traceability: { registryDir: "/repo/.mono-agent/trace" },
  } as MonoAgentConfig;
}

const RESEARCHER = {
  name: "researcher",
  description: "Reads code.",
  prompt: "You research.",
  native: { allowedTools: ["Read", "Grep"] },
};

async function buildSubagents(config: MonoAgentConfig, extra: Record<string, unknown> = {}) {
  harnessMock.mockClear();
  const runtime = { run: vi.fn(async (_prompt: string, _options: Record<string, unknown>) => ({ text: "child answer", events: [] })) };
  await createConfiguredConversationHarness({ config, runtime: runtime as never, runtimeForModel: primaryFixture(runtime, async () => true), ...extra } as never);
  const options = harnessMock.mock.calls[0]?.[0] as { runtimeOptions?: Record<string, unknown> };
  return { runtime, subagents: options.runtimeOptions?.subagents as RuntimeSubagentsOptions | undefined };
}

const workspace = process.cwd();
const childContext = { model: PRIMARY, cwd: workspace, recoveryAccess: accessFor(workspace) };
const persistent = { id: "instance-1", sessionId: "sub-example", sessionsRoot: "/sessions", incarnation: randomUUID(),
  turnToken: randomUUID(), fresh: true, turns: 0 };
function sessionReceipt(options: Record<string, unknown>) {
  return { providerSessionId: options.sessionId, providerSessionRecovery: { ...(options.sessionRecovery as object),
    modelKey: modelReferenceKey(PRIMARY), providerSessionId: options.sessionId, tipId: "fictional-tip" } };
}
async function dispatch(options: RuntimeSubagentsOptions, overrides: Partial<RuntimeSubagentRunRequest> = {}) {
  const definition = options.definitions![0]!;
  const route = resolveSubagentRoute(definition.grant, { parent: { model: PRIMARY, context1M: false } });
  const choiceAccess = childContext.recoveryAccess;
  const choicePin = await options.pinChoice!({ definition, selected: route, access: choiceAccess, cwd: workspace });
  const deadlineAt = Date.now() + 60_000;
  return options.run!({ definition, route, choiceAccess, choicePin, prompt: "find X", matchesChoicePrompt: (text) => text === "find X",
    cwd: workspace, callId: "test", callIndex: 1, depth: 1, maxTurns: 12, abortSignal: new AbortController().signal,
    deadlineAt, turnBudget: { deadlineAt, phase: "main", limitedBy: "turn_timeout" }, onEvent: () => {}, armChoice: async () => {}, ...overrides });
}
const inventory: ModelRow[] = [
  { name: "haiku", harness: "native", model: HAIKU.reference }, { name: "main", harness: "native", model: PRIMARY.reference },
];

describe("configured subagents", () => {
  it.each([true, false])("redacts a thrown runtime error after dispatch and preserves cancellation (%s)", async (cancelled) => {
    const { runtime, subagents } = await buildSubagents(monoConfig({ enabled: true, profiles: [RESEARCHER] }));
    const controller = new AbortController();
    runtime.run.mockImplementationOnce(async () => {
      if (cancelled) controller.abort();
      throw new TypeError("fictional-private-diagnostic");
    });
    const result = await dispatch(subagents!, { abortSignal: controller.signal });
    expect(result).toMatchObject({ delivery: "unknown", failure: { message: expect.stringContaining(cancelled ? "cancelled" : "runtime type error") } });
    expect(result.cancelled === true).toBe(cancelled);
    expect(JSON.stringify(result)).not.toContain("fictional-private");
  });

  it.each([0, 4])("forwards only provider retry/transport policy to child runs (retries %s)", async (piMaxRetries) => {
    const config: MonoAgentConfig = { ...monoConfig({ enabled: true }),
      providers: { piNative: { piMaxRetries, maxRetryDelayMs: 0, transport: "sse" } } };
    const { runtime, subagents } = await buildSubagents(config);
    await createAgentTool(subagents, { ...childContext, model: HAIKU })!.execute("call", { prompt: "test" });
    expect(runtime.run.mock.calls[0]?.[1]).toMatchObject({ piMaxRetries, maxRetryDelayMs: 0, piTransport: "sse", piRequestRetryBudgetMs: 120_000, model: HAIKU });
    expect(runtime.run.mock.calls[0]?.[1]).not.toHaveProperty("sessionId");
    expect(runtime.run.mock.calls[0]?.[1]).not.toHaveProperty("backgroundSubagentController");
  });

  it.each([0, 180_000])("forwards the explicit child outage budget %s only to children", async (providerRetryBudgetMs) => {
    const { runtime, subagents } = await buildSubagents(monoConfig({ enabled: true, providerRetryBudgetMs }));
    await createAgentTool(subagents, { ...childContext, model: HAIKU })!.execute("call", { prompt: "test" });
    expect(runtime.run.mock.calls[0]?.[1]).toHaveProperty("piRequestRetryBudgetMs", providerRetryBudgetMs);
    const options = harnessMock.mock.calls[0]?.[0] as { runtimeOptions?: Record<string, unknown> };
    expect(options.runtimeOptions).toHaveProperty("piRequestRetryBudgetMs", 120_000);
  });

  it("keeps child context policy on config rather than the parent's turn overlay", async () => {
    const config = monoConfig({ enabled: true });
    const configured = { ...config, runtime: { ...config.runtime, context1MModels: { [PRIMARY.reference]: false } } };
    const { runtime, subagents } = await buildSubagents(configured);
    await createAgentTool(subagents, { ...childContext, context1M: true })!.execute("call", { prompt: "test" });
    expect(runtime.run.mock.calls[0]?.[1].context1MModels).toEqual({ [PRIMARY.reference]: false });
  });

  it("is absent unless subagents.enabled is true", async () => {
    expect((await buildSubagents(monoConfig())).subagents).toBeUndefined();
    expect((await buildSubagents(monoConfig({ profiles: [RESEARCHER] }))).subagents).toBeUndefined();
    expect((await buildSubagents(monoConfig({ enabled: false, profiles: [RESEARCHER] }))).subagents).toBeUndefined();
  });

  it("projects profiles with their prompt, tools, and caps", async () => {
    const { subagents } = await buildSubagents(monoConfig({
      enabled: true,
      maxConcurrent: 3,
      maxPerTurn: 9,
      profiles: [RESEARCHER],
    }));

    expect(subagents).toMatchObject({ maxConcurrent: 3, maxPerTurn: 9 });
    const definitions = subagents!.definitions!;
    expect(definitions[0]).toMatchObject({
      name: "researcher",
      description: "Reads code.",
      systemPrompt: "You research.",
      grant: { native: { allowedTools: ["Read", "Grep"] } },
    });
  });

  it("hard-denies the recursion and channel tools on every profile", async () => {
    const { subagents } = await buildSubagents(monoConfig({
      enabled: true,
      profiles: [{ ...RESEARCHER, native: { disallowedTools: ["Bash"] } }],
    }));

    const definitions = subagents!.definitions!;
    expect(definitions[0]?.grant.native!.disallowedTools).toEqual(expect.arrayContaining([
      "Bash",
      "Agent",
      "AgentManage",
      "AskUser",
      "SlackSendMessage",
      "TelegramSendMessage",
      "TelegramSendFile",
    ]));
  });

  it("defaults an unspecified profile to the read-only tool set", async () => {
    const { subagents } = await buildSubagents(monoConfig({
      enabled: true,
      profiles: [{ name: "helper", description: "d", prompt: "p" }],
    }));
    const definitions = subagents!.definitions!;
    expect(definitions[0]?.grant.native!.allowedTools).toEqual(["Read", "Glob", "Grep", "WebFetch", "WebSearch"]);
  });

  it("runs a child on the shared router so it inherits the fallback chain and retries", async () => {
    const { runtime, subagents } = await buildSubagents(monoConfig({ enabled: true, profiles: [RESEARCHER] }));
    const result = await dispatch(subagents!);
    expect(result).toMatchObject({ text: "child answer" });
    expect(runtime.run).toHaveBeenCalledOnce();
    const [prompt, options] = runtime.run.mock.calls[0]!;
    expect(prompt).toBe(`You research.\n\n${HOST_TURN_CONTEXT_GUIDANCE}`);
    expect(options).toMatchObject({
      model: PRIMARY,
      maxTurns: 12,
      messages: [{ role: "user", content: expect.stringMatching(/<host_turn_context>[\s\S]*<\/host_turn_context>\n\nfind X$/u) }],
      allowedTools: ["Read", "Grep"],
      mcpServers: {},
      subagents: { depth: 1 },
    });
    expect(options.disallowedTools).toContain("Agent");
  });

  it("requires a durable recovery receipt; an echoed id alone cannot certify continuity", async () => {
    const { runtime, subagents } = await buildSubagents(monoConfig({ enabled: true, profiles: [RESEARCHER] }));
    for (const result of [{ text: "answer" }, { text: "answer", providerSessionId: persistent.sessionId }]) {
      runtime.run.mockResolvedValueOnce({ ...result, events: [] });
      expect(await dispatch(subagents!, { instance: persistent })).toMatchObject({ text: "", failure: { kind: "session_continuity_lost" } });
    }
    expect(runtime.run.mock.calls[1]![1]).toMatchObject({ sessionKeepAlive: true, sessionId: persistent.sessionId,
      sessionsRoot: "/sessions", sessionIdleTimeoutMs: 86_400_000 });
  });

  it("projects named shared native models but not explicit pins", async () => {
    const { subagents } = await buildSubagents(monoConfig({ enabled: true, models: [
      ...inventory, { name: "private", harness: "native", model: "anthropic:claude-sonnet-4-6", visibility: "explicit" },
    ] }));
    expect(subagents?.models).toEqual([
      { name: "haiku", model: HAIKU, context1M: false, key: HAIKU.reference },
      { name: "main", model: PRIMARY, context1M: false, key: PRIMARY.reference },
    ]);
  });

  it.each([
    ["parent", undefined, HAIKU, "xhigh"],
    ["main", "low", PRIMARY, "low"],
    ["main", undefined, PRIMARY, undefined],
  ] as const)("resolves the profile over the effective parent: %j/%s", async (intent, effort, expectedModel, expectedEffort) => {
    const childRuntime = { run: vi.fn(async (_prompt: string, _options: Record<string, unknown>) => ({ text: "child" })) };
    const runtimeForModel = vi.fn(primaryFixture(childRuntime, async () => true));
    const { runtime, subagents } = await buildSubagents(monoConfig({ enabled: true, models: inventory,
      profiles: [{ ...RESEARCHER, models: "all", default: intent, ...(effort ? { effort } : {}) }] }), { runtimeForModel });
    await createAgentTool(subagents, { ...childContext, model: HAIKU, effort: "xhigh" })!.execute("call", { name: "researcher", prompt: "test" });
    expect(runtimeForModel).toHaveBeenCalledWith(expectedModel);
    expect(childRuntime.run.mock.calls[0]![1].model).toEqual(expectedModel);
    expect(childRuntime.run.mock.calls[0]![1].effort).toEqual(expectedEffort);
    expect(runtime.run).not.toHaveBeenCalled();
  });

  it.each([{ name: "researcher" }, {}, { name: "authored", systemPrompt: "s" }])("routes an actual Agent override through runtimeForModel: %j", async (shape) => {
    const childRuntime = { run: vi.fn(async (_prompt: string, _options: Record<string, unknown>) => ({ text: "child" })) };
    const runtimeForModel = vi.fn(primaryFixture(childRuntime, async () => true));
    const { runtime, subagents } = await buildSubagents(monoConfig({ enabled: true, models: inventory,
      profiles: [{ ...RESEARCHER, models: "all", default: "main", effort: "low" }],
    }), { runtimeForModel });
    const tool = createAgentTool(subagents, { ...childContext, effort: "xhigh" })!;
    await tool.execute("call", { ...shape, prompt: "x", model: "haiku", effort: "high" });
    expect(runtimeForModel).toHaveBeenCalledWith(HAIKU);
    expect(childRuntime.run.mock.calls[0]?.[1]).toMatchObject({ model: HAIKU, effort: "high" });
    expect(runtime.run).not.toHaveBeenCalled();
  });

  it.each([HAIKU, PRIMARY])("uses primary-only dispatch even for a pin matching the parent: $reference", async (model) => {
    const overrideRuntime = { run: vi.fn(async () => ({ text: "answer" })) };
    const runtimeForModel = vi.fn(primaryFixture(overrideRuntime, async () => true));
    const { runtime, subagents } = await buildSubagents(monoConfig({ enabled: true,
      profiles: [{ ...RESEARCHER, models: ["pin"], default: "pin" }], models: [{ name: "pin", model: model.reference, harness: "native" }],
    }), { runtimeForModel });
    expect(await dispatch(subagents!)).toMatchObject({ text: "answer", delivery: "delivered" });
    expect(runtimeForModel).toHaveBeenCalledWith(model);
    expect(overrideRuntime.run).toHaveBeenCalledOnce();
    expect(runtime.run).not.toHaveBeenCalled();
  });

  it("gives a profile only the MCP servers it names, and none by default", async () => {
    const { subagents } = await buildSubagents(monoConfig({
      enabled: true,
      profiles: [RESEARCHER],
    }));
    const definitions = subagents!.definitions!;
    // No named servers means AskUser and the channel-send tools stay
    // structurally unreachable rather than merely denied by name.
    expect(definitions[0]?.grant.native!.mcpServers).toEqual([]);
  });
});

describe("built-in computer-use across parent and child runs", () => {
  // An absolute executable that exists, so the reserved server is injected;
  // no runtime here starts it.
  const builtin: MonoAgentConfig["tools"] = { allowedTools: ["Read", "Agent"], disallowedTools: [],
    computerUse: { backend: "cua-driver", command: process.execPath } };
  const server = { "computer-use": { command: process.execPath, args: ["mcp"] } };

  async function runBoth(tools: MonoAgentConfig["tools"]) {
    const config = monoConfig({ enabled: true, profiles: [{ ...RESEARCHER, native: { mcpServers: ["computer-use"] } }] }, tools);
    const { runtime, subagents } = await buildSubagents(config);
    const parent = harnessMock.mock.calls[0]![0] as { runtimeOptions: Record<string, any>; toolPolicy: { mcpServers?: unknown } };
    await dispatch(subagents!);
    await dispatch(subagents!, { instance: persistent });
    expect(runtime.run).toHaveBeenCalledTimes(2);
    return { parent, children: (runtime.run.mock.calls as unknown as Array<[string, Record<string, any>]>).map(([, options]) => options) };
  }

  it("marks the built-in on the parent, an ephemeral child and a persistent child", async () => {
    const { parent, children } = await runBoth(builtin);
    expect(parent.toolPolicy.mcpServers).toEqual(server);
    expect(parent.runtimeOptions.toolExposure).toEqual({ persistentSubagents: false, builtinComputerUse: true });
    for (const options of children) {
      expect(options.mcpServers).toEqual(server);
      expect(options.toolExposure.builtinComputerUse).toBe(true);
    }
  });

  it("keeps the built-in marker and the child's turn budget together", async () => {
    const config = monoConfig({ enabled: true, profiles: [{ ...RESEARCHER, native: { mcpServers: ["computer-use"] } }] }, builtin);
    const { runtime, subagents } = await buildSubagents(config);
    const deadlineAt = Date.now() + 600_000;
    await dispatch(subagents!, { deadlineAt, maxTurns: 3, turnBudget: { deadlineAt, limitedBy: "turn_timeout", phase: "main" } });
    const options = runtime.run.mock.calls[0]![1] as Record<string, any>;
    expect(options.mcpServers).toEqual(server);
    expect(options.toolExposure).toMatchObject({ builtinComputerUse: true, persistentSubagents: false });
    expect(options.turnBudget).toEqual({ deadlineAt, limitedBy: "turn_timeout", phase: "main" });
    const envelope = options.messages[0].content as string;
    expect(envelope).toContain(`"turnDeadline":"${new Date(deadlineAt).toISOString()}"`);
    expect(envelope).toContain('"maxTurns":3');
  });

  it("leaves a custom same-named server ordinary when the built-in is not configured", async () => {
    const root = await mkdtemp(resolve(tmpdir(), "custom-computer-use-"));
    try {
      const mcpConfigPath = resolve(root, "mcp.json");
      await writeFile(mcpConfigPath, JSON.stringify({ mcpServers: { "computer-use": { command: "fictional-custom" } } }));
      const { parent, children } = await runBoth({ allowedTools: ["Read", "Agent"], disallowedTools: [], mcpConfigPath });
      expect(parent.runtimeOptions.toolExposure).toEqual({ persistentSubagents: false });
      for (const options of children) {
        expect(options.mcpServers).toEqual({ "computer-use": { command: "fictional-custom" } });
        expect(options.toolExposure).not.toHaveProperty("builtinComputerUse");
      }
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("adds no server for a child that does not select computer-use", async () => {
    const { runtime, subagents } = await buildSubagents(monoConfig({ enabled: true, profiles: [RESEARCHER] }, builtin));
    await dispatch(subagents!);
    expect(runtime.run.mock.calls[0]![1].mcpServers).toEqual({});
  });
});

describe("subagent confinement and context inheritance", () => {
  const SKILLS = [
    { name: "ops-context", description: "Read Example Corp work context." },
    { name: "pr-review", description: "Review a pull request." },
  ] as const;

  /** Runs one child and returns the (prompt, options) the runtime was called with. */
  async function runChild(
    request: Record<string, unknown> = {},
    config: MonoAgentConfig = monoConfig({ enabled: true, profiles: [RESEARCHER] }),
  ): Promise<{ prompt: string; options: Record<string, unknown> }> {
    const { runtime, subagents } = await buildSubagents(config);
    await dispatch(subagents!, request);
    const [prompt, options] = runtime.run.mock.calls[0]!;
    return { prompt, options };
  }

  it("forwards the parent's cwd, sandbox policy, and sandbox engine to the child", async () => {
    // This path runs OUTSIDE the harness, which is where the sandbox policy is
    // normally attached. Dropping any of these leaves the child unconfined, and
    // its default tools include WebFetch and WebSearch — so an unsandboxed child
    // is a network egress path, not merely a permissive one.
    const sandboxPolicy = { mode: "native", readableRoots: ["/repo"] };
    const sandboxEngine = { id: "srt" };
    const { options } = await runChild({ cwd: workspace, sandboxPolicy, sandboxEngine });

    expect(options.cwd).toBe(workspace);
    expect(options.sandboxPolicy).toBe(sandboxPolicy);
    expect(options.sandboxEngine).toBe(sandboxEngine);
  });

  it("inherits the parent's skill index and skills root, and renders the index into the child prompt", async () => {
    const { prompt, options } = await runChild({ skills: SKILLS, skillsRoot: "/repo/skills" });

    expect(options.skills).toEqual(SKILLS);
    expect(options.skillsRoot).toBe("/repo/skills");
    // Appended after the profile prompt: the profile prompt is the child's
    // identity, and the parent's own context puts the index after identity too.
    expect(prompt.startsWith("You research.")).toBe(true);
    expect(prompt).toContain("## Skill Index");
    expect(prompt).toContain("- **ops-context** — Read Example Corp work context.");
    expect(prompt).toContain("call `ReadSkill` with its exact name");
  });

  it("stays inert when the parent disclosed no skills", async () => {
    const { prompt, options } = await runChild();

    expect(prompt).toBe(`You research.\n\n${HOST_TURN_CONTEXT_GUIDANCE}`);
    expect(options).not.toHaveProperty("skills");
    expect(options).not.toHaveProperty("skillsRoot");
  });

  it("needs both the entries and the root, never half the pair", async () => {
    // pi-bridge builds ReadSkill only when it has both; a half-set pair fails by
    // silently omitting the tool rather than erroring, so never send one alone.
    const noRoot = await runChild({ skills: SKILLS });
    expect(noRoot.options).not.toHaveProperty("skills");
    expect(noRoot.prompt).toBe(`You research.\n\n${HOST_TURN_CONTEXT_GUIDANCE}`);

    const noSkills = await runChild({ skillsRoot: "/repo/skills" });
    expect(noSkills.options).not.toHaveProperty("skills");
    expect(noSkills.prompt).toBe(`You research.\n\n${HOST_TURN_CONTEXT_GUIDANCE}`);
  });

  it("withholds skills from a profile that denies ReadSkill, under either spelling", async () => {
    for (const denied of ["ReadSkill", "read_skill"]) {
      const { prompt, options } = await runChild({
        skills: SKILLS,
        skillsRoot: "/repo/skills",
      }, monoConfig({ enabled: true, profiles: [{ ...RESEARCHER, native: { disallowedTools: [denied] } }] }));
      expect(options, denied).not.toHaveProperty("skills");
      expect(prompt, denied).toBe(`You research.\n\n${HOST_TURN_CONTEXT_GUIDANCE}`);
    }
  });

  it("withholds skills when the parent agent denies ReadSkill outright", async () => {
    const { prompt, options } = await runChild(
      { skills: SKILLS, skillsRoot: "/repo/skills" },
      monoConfig(
        { enabled: true, profiles: [RESEARCHER] },
        { allowedTools: ["*"], disallowedTools: ["ReadSkill"] },
      ),
    );

    expect(options).not.toHaveProperty("skills");
    expect(prompt).toBe(`You research.\n\n${HOST_TURN_CONTEXT_GUIDANCE}`);
  });

  it("withholds skills from a profile pinned to a runtime that cannot use them", async () => {
    // Non-empty `skills` makes supports_skills a ROUTING REQUIREMENT, and a chain
    // entry that lacks it is skipped — so threading skills onto a direct-OpenCode
    // child turns a working subagent into skipped_capability_mismatch. Do not
    // "simplify" this guard away.
    const OPENCODE = { provider: "opencode", model: "glm-5.2", reference: NO_SKILLS_MODEL_REFERENCE } as const;
    const overrideRuntime = { run: vi.fn(async (_prompt: string, _options: Record<string, unknown>) => ({ text: "answer" })) };
    const { subagents } = await buildSubagents(
      monoConfig({ enabled: true, profiles: [{ ...RESEARCHER, models: ["pin"], default: "pin" }],
        models: [{ name: "pin", harness: "native", model: OPENCODE.reference }] }),
      { runtimeForModel: primaryFixture(overrideRuntime, async () => true) },
    );
    await dispatch(subagents!, { skills: SKILLS, skillsRoot: "/repo/skills" });
    const [prompt, options] = overrideRuntime.run.mock.calls[0]!;
    expect(options).not.toHaveProperty("skills");
    expect(prompt).toBe(`You research.\n\n${HOST_TURN_CONTEXT_GUIDANCE}`);
  });
});

describe("in-flight subagent ceiling", () => {
  async function ceilingFor(
    inline: NonNullable<MonoAgentConfig["subagents"]>["inline"],
    tools?: MonoAgentConfig["tools"],
  ): Promise<readonly string[] | undefined> {
    const { subagents } = await buildSubagents(monoConfig(
      { enabled: true, profiles: [RESEARCHER], ...(inline === undefined ? {} : { inline }) },
      tools,
    ));
    return (subagents?.inline as { allowedTools?: readonly string[] } | undefined)?.allowedTools;
  }

  it("bounds an authored subagent by the parent agent's own built-ins", async () => {
    // The model must not be able to hand a helper a tool it was itself denied.
    expect(await ceilingFor(undefined, { allowedTools: ["Read", "Grep", "Agent"], disallowedTools: [] }))
      .toEqual(["Read", "Grep"]);
  });

  it("expands the allow-all wildcard to the built-in set, minus the hard-denied tools", async () => {
    const ceiling = await ceilingFor(undefined, { allowedTools: ["*"], disallowedTools: [] });
    expect(ceiling).toEqual(expect.arrayContaining(["Read", "Write", "Edit", "Bash", "Exec"]));
    expect(ceiling).not.toContain("Agent");
  });

  it("honours the parent's deny list", async () => {
    expect(await ceilingFor(undefined, { allowedTools: ["*"], disallowedTools: ["Bash", "Exec"] }))
      .not.toEqual(expect.arrayContaining(["Bash"]));
  });

  it("lets an operator clamp below the parent's own tools", async () => {
    expect(await ceilingFor({ allowedTools: ["Read", "Edit"] }, { allowedTools: ["*"], disallowedTools: [] }))
      .toEqual(["Read", "Edit"]);
  });

  it("withholds the authoring policy entirely when disabled", async () => {
    const { subagents } = await buildSubagents(monoConfig({
      enabled: true,
      profiles: [RESEARCHER],
      inline: { enabled: false },
    }));
    expect(subagents?.inline).toBeUndefined();
  });
});


it("G11: configured registry callback through actual harness Session context excludes private canaries from runtime input", async () => {
  const root = await mkdtemp(resolve(process.cwd(), "node_modules/.session-privacy-"));
  let harness: ReturnType<typeof import("@mono-agent/conversation")["createConversationHarness"]> | undefined;
  try {
    const registryRoot = resolve(root, "PRIVATE-REGISTRY-CANARY"); const key = "beef".repeat(16);
    const observationPath = resolve(root, "PRIVATE-OBSERVATION-CANARY"); const reportBody = "PRIVATE-REPORT-BODY-CANARY";
    const config = monoConfig({ enabled: true, instances: { root: registryRoot } }, { allowedTools: ["Agent", "AgentManage"], disallowedTools: [] });
    const local = { ...config, runtime: { ...config.runtime, workspace: root }, context: { ...config.context, identityPath: resolve(root, "IDENTITY.md") },
      artifacts: { ...config.artifacts, dir: resolve(root, "artifacts") }, traceability: { ...config.traceability, registryDir: resolve(root, "trace") } };
    await writeFile(local.context.identityPath, "Handle the current request safely."); await writeFile(resolve(root, "report.txt"), reportBody);
    const { runtime } = await buildSubagents(local);
    const registry = createSubagentInstanceRegistry({ root: registryRoot, retireSession: async () => {} }); const handle = await registry.open("one");
    const created = await settled(handle, nativeSpec("critic", "critic"));
    const file = resolve(subagentConversationRoot(registryRoot, "one"), "instances.json");
    const disk = JSON.parse(await readFile(file, "utf8"));
    // Valid synthetic persisted private fields; no owner release is inferred.
    disk.records[0].recoveryBinding.key = key; disk.records[0].recovery = { turnToken: randomUUID(), sequence: 1, reason: "timeout", continuity: "unknown" };
    disk.records[0].verificationTarget = { workdir: observationPath, reportPath: "report.txt", device: "1", inode: "2", gitEntry: null };
    await writeFile(file, JSON.stringify(disk));
    const options = harnessMock.mock.calls[0]![0];
    const actual = await vi.importActual<typeof import("@mono-agent/conversation")>("@mono-agent/conversation");
    harness = actual.createConversationHarness(options as never);
    await harness.run({ conversationId: "one", userMessage: "Describe available recovery without replaying.", abortSignal: new AbortController().signal });
    expect(runtime.run).toHaveBeenCalledOnce();
    const [prompt, runtimeOptions] = runtime.run.mock.calls[0]!;
    const visible = JSON.stringify([prompt, runtimeOptions.messages]);
    expect(visible).toContain(created.id); expect(visible).toContain("recovery blocked: inspect with AgentManage");
    expect(JSON.stringify(runtimeOptions.messages)).toContain("<host_turn_context>");
    for (const canary of [key, registryRoot, observationPath, reportBody]) expect(visible).not.toContain(canary);
    expect(JSON.stringify(runtimeOptions)).not.toContain(key);
    expect(JSON.stringify(runtimeOptions)).not.toContain(observationPath);
    expect(JSON.stringify(runtimeOptions)).not.toContain("recoveryBinding");
  } finally { await harness?.dispose?.(); await rm(root, { recursive: true, force: true }); }
});

it.each(["disabled", "failed-start", "undefined-standalone", "retained-history"])("G02/G03: configured %s ProcessJobs composition keeps an abandoned child fenced", async (mode) => {
  const root = await mkdtemp(resolve(process.cwd(), "node_modules/.configured-owner-fence-"));
  let responder: Awaited<ReturnType<typeof createConfiguredAgentResponderForApp>> | undefined;
  try {
    const instancesRoot = resolve(root, "children"); const jobsRoot = resolve(root, "jobs"); const jobId = randomUUID();
    const base = monoConfig({ enabled: true, profiles: [{ name: "child", description: "Review", prompt: "Review" }],
      instances: { root: instancesRoot } }, { allowedTools: ["Agent", "AgentManage"], disallowedTools: [] });
    const config = { ...base, runtime: { ...base.runtime, workspace: root }, context: { ...base.context, identityPath: resolve(root, "IDENTITY.md") },
      artifacts: { ...base.artifacts, dir: resolve(root, "artifacts") }, traceability: { ...base.traceability, registryDir: resolve(root, "trace") },
      processJobs: { enabled: mode !== "disabled" && mode !== "undefined-standalone" } } as MonoAgentConfig;
    await writeFile(config.context.identityPath, "Keep abandoned ownership fenced.");
    harnessMock.mockClear();
    const runtime = { run: vi.fn(async (_prompt: string, options: Record<string, unknown>) => ({ text: "must not run", providerSessionId: options.sessionId })) };
    const optionsForSeed = buildSubagentsOptions(config, { runtime: runtime as never, baseModel: PRIMARY })!.subagents!;
    const definition = optionsForSeed.definitions![0]!;
    const selected = resolveSubagentRoute(definition.grant, { parent: { model: PRIMARY, context1M: false } });
    const context = { model: PRIMARY, cwd: root, recoveryAccess: accessFor(root) };
    const pin = await optionsForSeed.pinChoice!({ definition, selected, access: context.recoveryAccess });
    const seed = { ...nativeSpec("child", "child"), definition, claim: { choice: { selected, pin } } };
    const moduleUrl = new URL("../../dist/subagents/subagent-instances.js", import.meta.url).href;
    execFileSync(process.execPath, ["--input-type=module", "-e", `
      import { createSubagentInstanceRegistry } from ${JSON.stringify(moduleUrl)};
      const handle = await createSubagentInstanceRegistry({ root: ${JSON.stringify(instancesRoot)}, retireSession: async () => {},
        ownerForReservation: (token) => ({ jobId: token, storeRoot: ${JSON.stringify(jobsRoot)} }) }).open("conversation");
      const spec = ${JSON.stringify(seed)};
      const token = ${JSON.stringify(jobId)};
      const created = await handle.create({ ...spec, claim: { ...spec.claim, reservation: token } });
      await handle.begin("child", token, undefined, undefined, spec.claim);
      await handle.armChoice("child", token, created.sessionId, "main");
      if (${JSON.stringify(mode === "retained-history")}) {
        const publication = { identity: { storeRoot: ${JSON.stringify(jobsRoot)}, jobId: ${JSON.stringify(jobId)}, conversationId: "conversation",
          instanceId: "child", instanceIncarnation: created.incarnation, turnToken: ${JSON.stringify(jobId)} }, sequence: 1,
          disposition: { status: "ok", continuity: "retained" }, released: true, outcome: { status: "ok" } };
        await handle.publishOwned("intent", publication);
        await handle.publishOwned("confirm", publication);
      }
      process.exit(0);
    `], { cwd: root, timeout: 10_000 });
    const registry = { kind: "ready", agentRoot: root, registryDir: resolve(root, "roots"), manifestPath: resolve(root, "roots/registry.json"),
      mutationLockPath: resolve(root, "roots.lock"), generation: { id: "generation", rootKeys: ["root"] },
      roots: [{ canonicalPath: jobsRoot }], protectedRoots: [jobsRoot] } as never;
    const hooks = mode === "undefined-standalone" ? undefined : { processJobs: { registry, service: undefined, channelId: "slack",
      protectionPosture: { kind: mode === "disabled" ? "inactive" : "unavailable", retainedRoots: true, requiresPiNative: true,
        suppressSyntheticSandbox: false, unsafeAllowUnprotectedState: false } } };
    // This matrix proves retained owner fencing, not host SRT discovery. Supply
    // the explicit available engine that production composition requires; the
    // missing/unavailable-engine provider-zero contract has unconditional tests.
    const responderOptions = { config, runtime: runtime as never, sandboxEngine: availableOwnerFenceSandboxEngine } as never;
    responder = hooks
      ? await createConfiguredAgentResponderForApp(responderOptions, hooks as never)
      : await createConfiguredAgentResponderForApp(responderOptions, {});
    const options = harnessMock.mock.calls[0]![0] as { runtimeOptionsForRequest(input: unknown): Promise<{ runtimeOptions?: { subagents?: unknown } }> };
    const extension = await options.runtimeOptionsForRequest({ request: { conversationId: "conversation", metadata: { channel: "slack" } }, runId: "run", context: { sections: [] } });
    const scoped = extension.runtimeOptions!.subagents as never;
    await expect(presentTool(createAgentManageTool(scoped, context)).execute("send", { id: "child", message: "must not run" }))
      .rejects.toThrow(/busy|subagent_owner_unavailable/u);
    await expect(createAgentTool(scoped, { model: PRIMARY, cwd: root, recoveryAccess: accessFor(root) })!.execute("replacement", { persist: true, id: "replacement", prompt: "must not run" }))
      .rejects.toMatchObject({ code: "subagent_owner_unavailable" });
    expect(runtime.run).not.toHaveBeenCalled();
  } finally { await (responder as { dispose?: () => Promise<void> } | undefined)?.dispose?.(); await rm(root, { recursive: true, force: true }); }
});

it("G02: configured no-service composition preserves a clean foreground continuation", async () => {
  const root = await mkdtemp(resolve(process.cwd(), "node_modules/.configured-clean-continuation-"));
  let responder: Awaited<ReturnType<typeof createConfiguredAgentResponderForApp>> | undefined;
  try {
    const instancesRoot = resolve(root, "children");
    const registry = createSubagentInstanceRegistry({ root: instancesRoot, retireSession: async () => {} });
    const base = monoConfig({ enabled: true, instances: { root: instancesRoot } }, { allowedTools: ["Agent", "AgentManage"], disallowedTools: [] });
    const config = { ...base, runtime: { ...base.runtime, workspace: root }, context: { ...base.context, identityPath: resolve(root, "IDENTITY.md") },
      artifacts: { ...base.artifacts, dir: resolve(root, "artifacts") }, traceability: { ...base.traceability, registryDir: resolve(root, "trace") },
      processJobs: { enabled: false } } as MonoAgentConfig;
    await writeFile(config.context.identityPath, "Continue clean children without ProcessJobs.");
    harnessMock.mockClear();
    const runtime = { run: vi.fn(async (_prompt: string, options: Record<string, unknown>) => ({ text: "continued once", ...sessionReceipt(options) })) };
    responder = await createConfiguredAgentResponderForApp({ config, runtime: runtime as never, runtimeForModel: primaryFixture(runtime, async () => true) } as never, {});
    expect(harnessMock.mock.calls[0]?.[0]).toMatchObject({ cwd: root });
    const options = harnessMock.mock.calls[0]![0] as { runtimeOptionsForRequest(input: unknown): Promise<{ runtimeOptions?: { subagents?: unknown } }> };
    const extension = await options.runtimeOptionsForRequest({ request: { conversationId: "conversation" }, runId: "run", context: { sections: [] } });
    const scoped = extension.runtimeOptions!.subagents as RuntimeSubagentsOptions;
    const context = { model: PRIMARY, cwd: root, recoveryAccess: accessFor(root) };
    const first = await createAgentTool(scoped, context)!.execute("start", { id: "child", persist: true, prompt: "first" });
    expect(first.details.subagent.status).toBe("ok");
    const result = await presentTool(createAgentManageTool(scoped, context)).execute("send", { id: "child", message: "continue" });
    expect(result.details).toMatchObject({ subagent: { status: "ok" } }); expect(runtime.run).toHaveBeenCalledTimes(2);

  } finally { await (responder as { dispose?: () => Promise<void> } | undefined)?.dispose?.(); await rm(root, { recursive: true, force: true }); }
});

it("wires the Session envelope to the current conversation's live registry", async () => {
  const root = await mkdtemp(resolve(process.cwd(), ".subagent-envelope-"));
  try {
    await buildSubagents(monoConfig({ enabled: true, instances: { root } }, { allowedTools: ["Agent", "AgentManage"], disallowedTools: [] }));
    const options = harnessMock.mock.calls[0]![0] as { subagentInstancesFor: (input: unknown) => Promise<unknown[]> };
    expect(await options.subagentInstancesFor({ request: { conversationId: "one" }, runId: "a" })).toEqual([]);
    const registry = createSubagentInstanceRegistry({ root, retireSession: async () => {} });
    const handle = await registry.open("one");
    const record = await settled(handle, nativeSpec("critic"));
    expect(await options.subagentInstancesFor({ request: { conversationId: "one" }, runId: "b" })).toMatchObject([{ id: record.id, name: "critic", status: "idle", turns: 1 }]);
    expect(await options.subagentInstancesFor({ request: { conversationId: "two" }, runId: "c" })).toEqual([]);
    await handle.close(record.id);
    expect(await options.subagentInstancesFor({ request: { conversationId: "one" }, runId: "d" })).toEqual([]);
  } finally { await rm(root, { recursive: true, force: true }); }
});


it.each([
  [["Agent"], [], false], [["*"], [], true], [["*"], ["AgentManage"], false],
  [["*"], ["Agent"], false], [["Agent", "AgentManage"], [], true],
])("gates persistent configured-harness surfaces on both effective tools: %j/%j", async (allowedTools, disallowedTools, enabled) => {
  const root = await mkdtemp(resolve(process.cwd(), ".subagent-policy-"));
  try {
    const config = monoConfig({ enabled: true, instances: { root } }, { allowedTools: allowedTools as string[], disallowedTools: disallowedTools as string[] });
    const { runtime, subagents } = await buildSubagents(config);
    const opts = harnessMock.mock.calls[0]![0];
    expect(typeof opts.subagentInstancesFor === "function").toBe(enabled);
    const registry = createSubagentInstanceRegistry({ root, retireSession: async () => {} });
    const extension = createSubagentsRuntimeExtension(config, { runtime: runtime as never, baseModel: PRIMARY }, registry);
    const result = await extension({ request: { conversationId: "c" }, runId: "r" } as never);
    const scoped = result.runtimeOptions!.subagents;
    expect(createAgentTool(scoped as Parameters<typeof createAgentTool>[0])!.parameters.properties.persist !== undefined).toBe(enabled);
    expect(createAgentManageTool(scoped as Parameters<typeof createAgentManageTool>[0]) !== null).toBe(enabled);
    expect(createAgentTool(subagents)!.parameters.properties.persist).toBeUndefined();
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("refuses changed permissions or an MCP catalog after registry/config restart", async () => {
  const root = await mkdtemp(resolve(process.cwd(), ".subagent-revocation-"));
  try {
    const mcpConfigPath = resolve(root, "mcp.json");
    await writeFile(mcpConfigPath, JSON.stringify({ mcpServers: { selected: { command: "old-server" } } }));
    const config = monoConfig({ enabled: true, profiles: [{ ...RESEARCHER, native: { mcpServers: ["selected"] } }], instances: { root: resolve(root, "instances") } },
      { allowedTools: ["Agent", "AgentManage"], disallowedTools: [], mcpConfigPath });
    const registry = () => createSubagentInstanceRegistry({ root: config.subagents!.instances!.root!, retireSession: async () => {} });
    const runtime = { run: vi.fn(async (_prompt: string, options: Record<string, unknown>) => ({ text: "answer", ...sessionReceipt(options) })) };
    const initial = buildSubagentsOptions(config, { runtime: runtime as never, baseModel: PRIMARY,
      runtimeForModel: primaryFixture(runtime, async () => true) }, { conversationId: "c", runId: "r", instances: await registry().open("c") })!;
    await createAgentTool(initial.subagents as Parameters<typeof createAgentTool>[0], { ...childContext, effort: "high" })!
      .execute("a", { name: "researcher", prompt: "first", persist: true, id: "research" });
    expect(runtime.run.mock.calls[0]![1].mcpServers).toEqual({ selected: { command: "old-server" } });
    const retained = (await (await registry().open("c")).get("research"))!;
    expect(retained.definition.grant.native!.mcpServers).toEqual(["selected"]);
    expect(JSON.stringify(retained)).not.toContain("old-server");
    await writeFile(mcpConfigPath, JSON.stringify({ mcpServers: { selected: { command: "new-server" } } }));
    const changed = { ...config, tools: { ...config.tools, disallowedTools: ["Read", "mcp__selected__danger"] } };
    for (const current of [config, changed]) {
      const extension = createSubagentsRuntimeExtension(current, { runtime: runtime as never, baseModel: PRIMARY,
        runtimeForModel: primaryFixture(runtime, async () => true) }, registry());
      const resumed = await extension({ request: { conversationId: "c" }, runId: "r2" } as never);
      const tool = presentTool(createAgentManageTool(resumed.runtimeOptions!.subagents as RuntimeSubagentsOptions, childContext));
      await expect(tool.execute("b", { id: "research", message: "next" })).rejects.toThrow(/changed/u);
      expect(runtime.run).toHaveBeenCalledOnce();
      expect(await (await registry().open("c")).get("research")).toMatchObject({ status: "idle", turns: 1 });
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});


it("reports an unavailable retained model rather than executing the current primary", async () => {
  const { runtime, subagents } = await buildSubagents(monoConfig({ enabled: true, models: inventory,
    profiles: [{ ...RESEARCHER, models: ["haiku"], default: "haiku" }] }), { runtimeForModel: undefined });
  expect(await dispatch(subagents!, { instance: persistent })).toMatchObject({ delivery: "not_delivered", failure: { kind: "refused" } });
  expect(runtime.run).not.toHaveBeenCalled();
});

describe("AskParent child policy and durable controller", () => {
  it.each(["allowed", "retry", "global-deny", "profile-deny", "stateless"])("applies %s policy", async (policy) => {
    const root = await mkdtemp(resolve(process.cwd(), ".ask-parent-policy-"));
    try {
      const config = monoConfig({ enabled: true, profiles: [{ name: "helper", description: "help", prompt: "Help", native: { allowedTools: ["Read"],
        ...(policy === "profile-deny" ? { disallowedTools: ["AskParent"] } : {}) } }] },
      { allowedTools: ["Agent", "AgentManage"], disallowedTools: policy === "global-deny" ? ["AskParent"] : [] });
      const handle = await createSubagentInstanceRegistry({ root, retireSession: async () => {} }).open("conversation");
      if (policy === "retry") vi.spyOn(handle, "markAwaiting").mockRejectedValueOnce(new Error("transient publication failure"));
      const calls: any[] = [];
      const runtime = { run: async (_prompt: string, options: any) => {
        calls.push(options);
        if (options.askParentController) {
          if (policy === "retry") {
            await expect(options.askParentController.submit({ question: "Scope?" })).rejects.toThrow("transient publication failure");
            expect((await handle.get("helper"))?.pendingQuestion).toBeUndefined();
          }
          await options.askParentController.submit({ question: "Scope?" });
          expect((await handle.get("helper"))?.pendingQuestion).toEqual({ question: "Scope?" });
          await expect(options.askParentController.submit({ question: "Again?" })).rejects.toThrow(/already submitted/);
        }
        return { text: "done", ...sessionReceipt(options) };
      } };
      const options = buildSubagentsOptions(config, { runtime: runtime as never, baseModel: PRIMARY,
      runtimeForModel: primaryFixture(runtime, async () => true) }, { conversationId: "conversation", runId: "p", instances: handle })!;
      const result = await createAgentTool(options.subagents as Parameters<typeof createAgentTool>[0], childContext)!
        .execute("call", { name: "helper", prompt: "work", ...(policy === "stateless" ? {} : { persist: true, id: "helper" }) });
      expect(Boolean(calls[0].askParentController)).toBe(["allowed", "retry"].includes(policy));
      expect(calls[0].allowedTools.includes("AskParent")).toBe(["allowed", "retry"].includes(policy));
      expect(calls[0].disallowedTools).toEqual(expect.arrayContaining(["AskUser", "SlackSendMessage", "TelegramSendMessage", "TelegramSendFile"]));
      expect(result.details.subagent.status).toBe(["allowed", "retry"].includes(policy) ? "awaiting_reply" : "ok");
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});


it.each([undefined, "short", "long"] as const)("forwards resolved %s retention to parent and child routes", async (cacheRetention) => {
  const providers = resolveJsonMonoAgentConfig({ cwd: "/repo", json: { runtime: { model: "anthropic:claude-sonnet-4-6" }, context: { identityPath: "IDENTITY.md" }, providers: { piNative: { ...(cacheRetention === undefined ? {} : { cacheRetention }), promptCacheDiagnostics: true } } } }).providers;
  const config = { ...monoConfig({ enabled: true, profiles: [RESEARCHER] }), providers } as MonoAgentConfig;
  const expectedRetention = cacheRetention ?? "long";
  const { runtime, subagents } = await buildSubagents(config);
  expect(harnessMock.mock.calls[0]?.[0].runtimeOptions).toMatchObject({ cacheRetention: expectedRetention });
  await dispatch(subagents!);
  expect(runtime.run.mock.calls[0]?.[1]).toMatchObject({ cacheRetention: expectedRetention, promptCacheDiagnostics: true });
});

function presentTool(value: ReturnType<typeof createAgentManageTool>) {
  assert.ok(value);
  return value;
}
