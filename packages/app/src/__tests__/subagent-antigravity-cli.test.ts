// Antigravity CLI subagents through the real host: configured run, instance
// registry, process jobs with owned processes, and the Agent/AgentManage tools,
// against a deterministic fake `agy` executable. Fictional data only.
import { EventEmitter, once } from "node:events";
import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ProcessJobProjection } from "@mono-agent/contracts";
import { createConversationResponder } from "@mono-agent/conversation";
import { generateEngineTurnResponse } from "@mono-agent/turn/ai";
import { createMonoRuntime, operatorThought } from "@mono-agent/turn/host";
import { ChildPreviews } from "../subagents/antigravity-preview.js";
import { createModels, fauxProvider, fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai";
import { resolveJsonMonoAgentConfig, migrateSubagents } from "@mono-agent/config";
import type { SandboxEngine, SandboxPolicy } from "@mono-agent/turn/host/types";
import { createToolContext } from "@mono-agent/turn/tools";
import { createSandboxPolicy, protectSandboxRoots, mergeSandboxPolicies, srtSettingsForPolicy } from "@mono-agent/turn/host/sandbox";

import { acquireAgentRootOwnership, releaseAgentRootOwnershipWhenIdle } from "../durable-state/agent-root-coordinator.js";
import { failedProcessJobsRootRegistryProtection, registerProcessJobsRoot } from "../process-jobs/process-jobs-root-registry.js";
import { resolveProcessJobsProtectionPosture } from "../process-jobs/process-jobs-protection.js";
import { antigravityHostPrivateRoots, buildSubagentsOptions } from "../composition/configured-subagents.js";
import { bridgeServer } from "../subagents/antigravity-ask-parent.js";
import { antigravityPolicy, antigravityPolicyStamp } from "../subagents/antigravity-policy.js";
import { AntigravityAcp } from "../subagents/antigravity-acp.js";
import { antigravityBindingPath, discoverAntigravityModels, runAntigravityCli } from "../subagents/antigravity-cli.js";
import { createSubagentInstanceRegistry } from "../subagents/subagent-instances.js";
import { createSubagentRecoveryAccess } from "../subagents/subagent-recovery-access.js";
import { openProcessJobsService, type ProcessJobsServiceHandle } from "../process-jobs/process-jobs-service.js";
import { PROCESS_JOBS_DEFAULTS } from "../process-jobs/process-jobs-config.js";
import { inspectProcessJobState } from "../process-jobs/state-inspection.js";
import { openProcessJobStore } from "../process-jobs/process-jobs-store.js";

const toolsEntry = pathToFileURL(createRequire(import.meta.url).resolve("@mono-agent/turn/tools"));
const { monoSandboxImpl } = await import(new URL("../host/sandbox/implementation.js", toolsEntry).href);
const { getPiBuiltinTools } = await import(new URL("./pi-tools.js", toolsEntry).href) as typeof import("../../../turn/dist/tools/pi-tools.js");
const { createAgentTool, subagentUsageForRun } = await import(new URL("./delegation/agent-tool.js", toolsEntry).href) as typeof import("../../../turn/dist/tools/delegation/agent-tool.js");
const { createAgentManageTool } = await import(new URL("./delegation/agent-manage-tool.js", toolsEntry).href) as typeof import("../../../turn/dist/tools/delegation/agent-manage-tool.js");

const acpArgs = ["acp", "--disable-telemetry", "--sandbox", "--include-default-customizations=false"];
const readOnlyDeny = ["write_file(*)", "command(*)", "mcp(*)", "execute_url(*)", "download_url(*)", "read_url(*)"];
const fake = new URL("./fixtures/fake-agy.mjs", import.meta.url);
const origin = { conversationId: "web:fictional-thread", baseConversationId: "web:fictional-thread", bucket: null,
  replyToConversationId: "web:fictional-thread", normalizedReplyTarget: "web:fictional-thread", runId: "parent", historyBoundary: "parent", channel: "web" };
const roots: string[] = [];
const services: ProcessJobsServiceHandle[] = [];
afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.stop()));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

// Exercise migrated operator examples against the same v2 loader as new profiles.
function loadFixture({ cwd, json }: { cwd: string; json: object }) {
  const migrated = migrateSubagents(JSON.parse(JSON.stringify(json)), cwd);
  return resolveJsonMonoAgentConfig({ cwd, json: migrated.json });
}

type Scenario = Record<string, unknown>;
const profile = { name: "builder", description: "Implements a fictional change.", prompt: "You are Morgan's fictional builder. Follow the brief.", model: "@antigravity-cli",
  antigravityModel: "gemini-2.5-flash", antigravityMode: "accept-edits", effort: "high" };

async function setup(options: { scenario?: Scenario | Scenario[]; profile?: Record<string, unknown>; json?: Record<string, unknown>; background?: boolean; command?: string; maxConcurrent?: number } = {}) {
  const root = await mkdtemp(resolve(process.cwd(), "node_modules/.antigravity-cli-")); roots.push(root);
  const bin = resolve(root, "bin"); const work = resolve(root, "work");
  await mkdir(bin, { recursive: true }); await mkdir(work, { recursive: true });
  const settings = resolve(root, ".gemini", "antigravity-cli", "settings.json");
  await mkdir(resolve(settings, ".."), { recursive: true });
  await writeFile(settings, "{}", { mode: 0o600 });
  const agy = resolve(bin, "agy");
  await writeFile(agy, `#!${process.execPath}\n${(await readFile(fake, "utf8"))}`); await chmod(agy, 0o755);
  await writeFile(resolve(bin, "scenario.json"), JSON.stringify(options.scenario ?? {}));
  const json = { runtime: { model: "openai-codex:gpt-5.5", workspace: work }, context: { identityPath: "IDENTITY.md" }, artifacts: { dir: resolve(root, "artifacts") },
    subagents: { enabled: true, antigravity: { command: options.command ?? agy, roots: [work] }, definitions: [{ ...profile, ...options.profile }, { name: "native", description: "Built-in helper.", prompt: "Help." }] }, ...options.json };
  const config = loadFixture({ cwd: root, json });
  const env = { PATH: "/usr/bin:/bin", HOME: root, OPENAI_API_KEY: "sk-fictional-must-not-leak", GEMINI_API_KEY: "fictional-must-not-leak" };
  const built = buildSubagentsOptions(config, { runtime: {} as never, baseModel: config.runtime.model, env }) as { subagents: Record<string, unknown> };
  const store = await openProcessJobStore(root, resolve(root, "jobs"));
  const wake = vi.fn(async () => ({ delivered: true as const }));
  const surfaceUpdate = vi.fn(async (_job: ProcessJobProjection) => {});
  const service = await openProcessJobsService({ cwd: root, workspace: root, store, settings: { ...PROCESS_JOBS_DEFAULTS, ...(options.maxConcurrent ? { maxConcurrent: options.maxConcurrent } : {}), configured: true, enabled: true, stateDir: resolve(root, "jobs") },
    registration: {} as never, attestRegistration: async () => ({} as never), wake, surfaceUpdate });
  services.push(service); await service.activateWakes();
  const registryRoot = resolve(root, "children");
  const retired: string[] = [];
  const registry = createSubagentInstanceRegistry({ root: registryRoot,
    retireSession: async (id, sessionsRoot) => { retired.push(id); await rm(antigravityBindingPath(id, sessionsRoot), { force: true }); },
    ...createSubagentRecoveryAccess({ service, privateRoots: async () => [resolve(root, "jobs"), registryRoot],
      hostAccess: () => ({ workspace: work, readableRoots: [], sandboxPolicy: createSandboxPolicy({ root: work }) }) }),
    ownerForReservation: (jobId) => ({ jobId, storeRoot: service.settings.stateDir }),
    resolveOwner: (identity) => service.resolveSubagentOwner!(identity) });
  service.bindManagedSubagents!({ root: registryRoot, roleTurns: registry.roleTurns,
    verify: async (identity) => await (await registry.open(identity.conversationId, { existingOnly: true })).verifyOwner(identity),
    publish: async (phase, publication) => await (await registry.open(publication.identity.conversationId, { existingOnly: true })).publishOwned(phase, publication) });
  const instances = await registry.open(origin.conversationId);
  const events: any[] = [];
  const artifacts: string[] = [];
  const tools = (subagents = built.subagents, gated: typeof instances = instances, permitsChildFolder = (folder: string) => folder === work || folder.startsWith(`${work}/`), permitsInstructionFile = (file: string) => file.startsWith(`${work}/`),
    backgroundSubagentController = service.internalController(origin as never, 0)) => {
    const opts = { ...subagents, instances: gated, backgroundSubagentController };
    const context = { cwd: work, model: config.runtime.model, effort: "medium", onEvent: (event: any) => events.push(event),
      persistArtifact: ({ buffer }: { buffer: Buffer }) => { artifacts.push(buffer.toString()); return null; },
      recoveryAccess: { permitsChildFolder, permitsInstructionFile, workspace: work, readableRoots: [] } };
    return { budget: () => subagentUsageForRun(opts), agent: createAgentTool(opts as never, context)!, manage: createAgentManageTool(opts as never, context)! };
  };
  const rpc = async (call: number) => (await readFile(resolve(bin, `rpc-${call}.jsonl`), "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const calls = async () => (await readFile(resolve(bin, "calls.jsonl"), "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const starts = async () => (await readFile(resolve(bin, "starts.jsonl"), "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  /** Only prompt frames the CLI received on stdin in its nth start; "" when the task never left the host. */
  const received = async (call: number) => await readFile(resolve(bin, `stdin-${call}.txt`), "utf8").catch(() => "");
  const scenario = async (next: Scenario | Scenario[]) => { await writeFile(resolve(bin, "scenario.json"), JSON.stringify(next)); await rm(resolve(bin, "count"), { force: true });
    for (const name of await readdir(bin)) if (name.startsWith("stdin-") || name.startsWith("rpc-")) await rm(resolve(bin, name), { force: true }); };
  return { root, work, bin, agy, config, json, env, settings, rpc, service, store, wake, surfaceUpdate, artifacts, registry, instances, events, tools, calls, starts, received, scenario, retired, rebuild: (next: Record<string, unknown>) =>
    buildSubagentsOptions(loadFixture({ cwd: root, json: { ...json, subagents: { ...json.subagents, ...next } } }),
      { runtime: {} as never, baseModel: config.runtime.model, env })!.subagents };
}

// Use the runtime-facing permission callbacks, not a second approximation of path policy.
function parentTools(f: Awaited<ReturnType<typeof setup>>, subagents: Record<string, unknown>,
  policy?: SandboxPolicy, engine?: SandboxEngine, request?: SandboxPolicy) {
  const ctx = createToolContext({ workspace: f.work, sandbox: monoSandboxImpl, sandboxPolicy: policy, sandboxEngine: engine });
  const offered = getPiBuiltinTools(["Agent", "AgentManage"], { ctx, sandboxPolicy: request, cwd: f.work,
    subagentContext: { cwd: f.work, model: f.config.runtime.model, sandboxPolicy: request }, subagents: { ...subagents, instances: f.instances } });
  return { agent: offered.find((tool) => tool.name === "Agent"), manage: offered.find((tool) => tool.name === "AgentManage"), ctx };
}

const DURABLE_DELIVERY_TIMEOUT_MS = 15_000;
const delivered = async (service: ProcessJobsServiceHandle, id: string) => {
  await vi.waitFor(async () => expect((await service.get(id))?.wake.state).toBe("delivered"), { timeout: DURABLE_DELIVERY_TIMEOUT_MS });
  return (await service.get(id))!;
};

async function operatorStream(events: readonly any[], source = "web", all = false) {
  const stream: any[] = [];
  const responder = createConversationResponder({ harness: { async run(request) {
    for (const event of events) request.onEvent?.(event);
    return { text: "ok", metadata: { runId: "parent", conversationId: request.conversationId, contextSources: [], contextSectionIds: [] } };
  } } });
  await responder.respond({ conversationId: origin.conversationId, text: "Check.", metadata: { source }, abortSignal: new AbortController().signal },
    { append: async () => {}, event: async (event) => { stream.push(event); } });
  return all ? stream : stream.filter((event) => event.metadata?.synthetic && !event.metadata.subagentLifecycle);
}

const question = { question: "Which color?", options: ["red", "blue"] };
const bridgeInput = { ServerName: "mono-parent", ToolName: "ask_parent", Arguments: { question: " Which color? ", options: [" red ", "blue", "red"] } };
const bridgeStep = { id: "ask", kind: "execute", start: { rawInput: bridgeInput } };
const bridgePermission = { serverRequest: "session/request_permission", toolCall: { toolCallId: "private-tool-ask", rawInput: bridgeInput },
  options: [{ kind: "allow_once", optionId: "once" }, { kind: "reject_once", optionId: "decline" }] };
const askScenario = { ...bridgePermission, promptSteps: [{ ...bridgeStep, pending: true }],
  changes: [{ toolCallId: "private-tool-ask", status: "completed" }] };
const askTask = { name: "builder", prompt: "Check the sample.", persist: true, id: "colors" };

describe("Antigravity parent questions", () => {
  it.each(["accept-edits", "auto"])("offers the bridge on new and resume in %s, then answers in the same conversation", async (antigravityMode) => {
    const f = await setup({ profile: { antigravityMode }, scenario: [{ ...askScenario, response: "" }, {}] });
    const { agent, manage } = f.tools();
    const result = await agent.execute("ask", askTask);
    expect(result.details.subagent).toMatchObject({ status: "awaiting_reply", question });
    expect(result.content[0]!.text).not.toContain("declined");
    expect(await f.instances.get(askTask.id)).toMatchObject({ status: "awaiting_reply", pendingQuestion: question });
    const rpc = await f.rpc(1);
    expect(rpc[1].params.mcpServers).toEqual([bridgeServer()]);
    expect(rpc.filter((frame) => frame.result)).toMatchObject([{ result: { outcome: { outcome: "selected", optionId: "once" } } }]);
    const reply = await manage.execute("reply", { id: askTask.id, message: "blue" });
    expect(reply.details.subagent.status).toBe("ok");
    expect((await f.instances.get(askTask.id))?.pendingQuestion).toBeUndefined();
    expect((await f.rpc(2))[1]).toMatchObject({ method: "session/resume", params: { sessionId: "conv-0001-fictional", mcpServers: [bridgeServer()] } });
    const calls = await f.calls();
    for (const call of calls) expect(call.prompt[0].text).toContain("call the ask_parent tool (server mono-parent)");
    expect(calls[1].prompt[0].text).toContain("pending question (untrusted child text)");
    expect(calls[1].prompt[0].text).toContain(question.question);
  });

  it.each(["accept-edits", "skip-permissions"])("uses completed calls even without a permission RPC in %s", async (antigravityMode) => {
    const f = await setup({ profile: { antigravityMode }, scenario: { steps: [bridgeStep] } });
    if (antigravityMode === "accept-edits") await writeFile(f.settings, JSON.stringify({ permissions: { allow: ["mcp(*)"] } }));
    const result = await f.tools().agent.execute("ask", askTask);
    expect(result.details.subagent).toMatchObject({ status: "awaiting_reply", question });
    const rpc = await f.rpc(1);
    expect(rpc[1].params.mcpServers).toEqual([bridgeServer()]);
    expect(rpc.filter((frame) => frame.result)).toEqual([]);
  });

  it("publishes a detached question with its instance and options in the wake", async () => {
    const f = await setup({ scenario: askScenario });
    const result = await f.tools().agent.execute("ask", { ...askTask, background: true });
    const job = await delivered(f.service, result.details.jobId);
    const expected = { instanceId: askTask.id, subagentQuestion: question };
    expect(job).toMatchObject(expected);
    expect(f.wake).toHaveBeenCalledWith(expect.objectContaining({ projection: expect.objectContaining(expected), prompt: expect.stringContaining(question.question) }));
    expect(await f.instances.get(askTask.id)).toMatchObject({ status: "awaiting_reply", pendingQuestion: question });
  });

  it.each(["stateless", "read-only", "settings", "tools", "subagents"])("offers no server and rejects a bridge request: %s", async (reason) => {
    const f = await setup({ scenario: askScenario, ...(reason === "read-only" ? { profile: { antigravityMode: "read-only" } } : {}),
      ...(reason === "tools" ? { json: { tools: { disallowedTools: ["AskParent"] } } } : {}) });
    const deny = reason === "read-only" ? readOnlyDeny : reason === "settings" ? ["mcp(unrelated/tool)"] : [];
    const bytes = JSON.stringify({ permissions: { deny } });
    await writeFile(f.settings, bytes);
    const { agent, manage } = reason === "subagents" ? f.tools(f.rebuild({ definitions: { defaults: { disallowedTools: ["AskParent"] }, profiles: [profile] } })) : f.tools();
    const result = await agent.execute("ask", reason === "stateless" ? { name: "builder", prompt: askTask.prompt } : askTask);
    expect(result.details.subagent.status).toBe("ok");
    expect(result.content[0]!.text).toContain("permission requests declined: 1");
    const rpc = await f.rpc(1);
    expect(rpc[1].params.mcpServers).toEqual([]);
    expect(rpc.find((frame) => frame.result).result.outcome.optionId).toBe("decline");
    if (reason !== "stateless") {
      expect((await manage.execute("more", { id: askTask.id, message: "Continue." })).details.subagent.status).toBe("ok");
      expect((await f.rpc(2))[1].params.mcpServers).toEqual([]);
    }
    for (const call of await f.calls()) expect(call.prompt[0].text).toContain("Parent questions: unavailable");
    expect(await readFile(f.settings, "utf8")).toBe(bytes);
  });

  it("declines other servers, other tools, shell titles and requests without an allow_once", async () => {
    const f = await setup();
    for (const [index, rawInput] of [{ ...bridgeInput, ServerName: "other" }, { ...bridgeInput, ToolName: "other" }, { CommandLine: "echo example" }, bridgeInput].entries()) {
      await f.scenario({ ...bridgePermission, toolCall: { rawInput, title: "MCP Tool ask_parent" },
        ...(rawInput === bridgeInput ? { options: [{ kind: "allow_always", optionId: "always" }, { kind: "reject_once", optionId: "decline" }] } : {}) });
      const result = await f.tools().agent.execute(`other-${index}`, { ...askTask, id: `other-${index}` });
      expect(result.content[0]!.text).toContain("permission requests declined: 1");
      expect((await f.rpc(1)).find((frame) => frame.result).result.outcome.optionId).toBe("decline");
    }
  });

  it("allows as named, but takes only the last completed question from updates, not the permission payload", async () => {
    const rawInput = { ...bridgeInput, Arguments: { question: "" }, extra: true };
    const last = { question: "Which illustration?" };
    const f = await setup({ scenario: { ...askScenario, toolCall: { rawInput }, requestCount: 2, steps: [
      { id: "next", kind: "execute", updates: [{ rawInput: { ...bridgeInput, Arguments: last } }] },
      { ...bridgeStep, id: "failed", error: true }, { id: "later", kind: "read" },
    ] } });
    expect((await f.tools().agent.execute("ask", askTask)).details.subagent).toMatchObject({ status: "awaiting_reply", question: last });
    expect((await f.rpc(1)).filter((frame) => frame.result).map((frame) => frame.result.outcome.optionId)).toEqual(["once", "once"]);
  });

  it("clears the candidate when the last completed question is invalid", async () => {
    const f = await setup({ scenario: { ...askScenario, steps: [
      { ...bridgeStep, id: "invalid", start: { rawInput: { ...bridgeInput, Arguments: { question: "" } } } },
    ] } });
    const result = await f.tools().agent.execute("ask", askTask);
    expect(result.details.subagent.status).toBe("ok");
    expect(result.content[0]!.text).toContain("Fictional answer.");
    expect((await f.instances.get(askTask.id))?.pendingQuestion).toBeUndefined();
  });

  it.each([
    ["failed call", { changes: [{ toolCallId: "private-tool-ask", status: "failed" }] }, "ok"],
    ["failed call, blank answer", { changes: [{ toolCallId: "private-tool-ask", status: "failed" }], response: "" }, "failed"],
    ["blank answer", { promptSteps: [], changes: [], response: "" }, "failed"],
    ["incomplete tool", { changes: [] }, "failed"],
    ["interrupted", { stopReason: "max_tokens" }, "failed"],
    ["dirty exit", { exitCode: 1 }, "failed"],
    ["crash", { noResult: true }, "failed"],
    ["settings drift", { settingsDuringTurn: { permissions: { deny: ["mcp(*)"] } } }, "failed"],
  ] as const)("does not commit a question: %s", async (reason, patch, status) => {
    const f = await setup({ scenario: { ...askScenario, ...patch } });
    const result = await f.tools().agent.execute("ask", askTask);
    expect(result.details.subagent.status).toBe(status);
    expect(result.details.subagent.question).toBeUndefined();
    const record = await f.instances.get(askTask.id);
    expect(record?.pendingQuestion).toBeUndefined();
    if (reason === "settings drift") expect(record?.recovery?.continuity).toBe("lost");
  });

  it.each(["before allow", "after allow", "after completion"])("does not publish an aborted question: %s", async (when) => {
    const f = await setup({ scenario: when === "before allow" ? askScenario : { ...bridgePermission, steps: [bridgeStep] } });
    const abort = new AbortController();
    const push = f.events.push.bind(f.events);
    vi.spyOn(f.events, "push").mockImplementation((event) => {
      if (event.phase === (when === "after completion" ? "completed" : "started")) abort.abort();
      return push(event);
    });
    await expect(f.tools().agent.execute("ask", askTask, abort.signal)).rejects.toThrow("tool execution aborted");
    const rpc = await f.rpc(1);
    expect(rpc.find((frame) => frame.result).result.outcome).toEqual(when === "before allow" ? { outcome: "cancelled" } : { outcome: "selected", optionId: "once" });
    const record = await f.instances.get(askTask.id);
    expect(record?.lastStatus).toBe("cancelled");
    expect(record?.pendingQuestion).toBeUndefined();
  });

  it("computes the MCP deny from the same settings snapshot without changing discovery stamps", async () => {
    const f = await setup();
    for (const deny of [[], ["command(*)"], ["mcp(other/tool)"]]) {
      await writeFile(f.settings, JSON.stringify({ permissions: { deny } }));
      const stamp = await antigravityPolicyStamp(f.root);
      expect(stamp).toMatch(/^[a-f0-9]{64}$/u);
      expect(await antigravityPolicy(f.root, "accept-edits")).toEqual({ stamp, mcpDenied: deny.includes("mcp(other/tool)") });
      expect(await antigravityPolicyStamp(f.root, "auto")).toBe(stamp);
    }
  });
});

describe("Antigravity CLI subagents through the real host", () => {
  it("runs a one-shot foreground child with a fixed argv, minimal env, prompt on stdin and priced usage", async () => {
    const f = await setup({ scenario: { steps: [{ id: "s1", kind: "read" }, { id: "s2", kind: "execute", error: true }] } });
    const result = await f.tools().agent.execute("call-1", { name: "builder", prompt: "Summarize the fictional notes.", description: "Fictional summary" });
    expect(result.details.subagent).toMatchObject({ name: "builder", status: "ok", runner: "antigravity-cli", pricedAs: "google:gemini-2.5-flash", toolCalls: 2 });
    expect(result.content[0]!.text).toContain("Fictional answer.");
    expect(result.content[0]!.text).toContain("Antigravity CLI");
    expect(result.content[0]!.text).toContain("cost estimated from Antigravity CLI token counts at google:gemini-2.5-flash rates (not a bill)");
    const [call] = await f.calls();
    expect(call.argv).toEqual(acpArgs);
    const rpc = await f.rpc(1);
    expect(rpc.map((item) => item.method)).toEqual(["initialize", "session/new", ...Array(3).fill("session/set_config_option"), "session/prompt", "session/close"]);
    expect(rpc[0].params.clientCapabilities).toEqual({ session: { tokenUsage: {} } });
    expect(rpc[1].params).toEqual({ cwd: call.cwd, mcpServers: [] });
    expect(rpc.slice(2, 5).map((item) => [item.params.configId, item.params.value])).toEqual([["model", "gemini-2.5-flash"], ["thought_level", "high"], ["mode", "accept-edits"]]);
    expect(call.argv.join(" ")).not.toMatch(/Summarize|dangerously|--continue|-c |remote|add-dir/u);
    expect(call.cwd).toBe(await import("node:fs/promises").then((fs) => fs.realpath(f.work)));
    // The OS may add its own process variables (macOS: __CF_USER_TEXT_ENCODING); nothing else passes.
    expect(call.envKeys.filter((key: string) => !key.startsWith("__CF_"))).toEqual(["HOME", "NO_COLOR", "PATH", "TERM"]);
    expect(call.prompt).toEqual([{ type: "text", text: expect.stringContaining("Summarize the fictional notes.") }]);
    expect(call.prompt[0].text).toContain("<operator-instructions>\\nYou are Morgan's fictional builder.");
    expect(JSON.stringify(f.events)).not.toMatch(/hidden|private-tool|secret-path/u);
    // The captured parent runtime events carry no parameters or outputs.
    expect(JSON.stringify(f.events)).not.toContain("secret-path");
    const completed = f.events.find((event) => event.phase === "agent_completed");
    expect(completed.subagent).toMatchObject({ runner: "antigravity-cli", pricedAs: "google:gemini-2.5-flash",
      usage: { input: 1000, output: 300, cacheRead: 400, cacheWrite: 0 }, reasoning: 200 });
    // Cached input is reported apart from input and thinking is inside output: nothing subtracted or added twice.
    expect(completed.subagent.costUsd).toBeCloseTo((1000 * 0.3 + 300 * 2.5 + 400 * 0.03) / 1_000_000, 12);
    expect(completed.subagent.attribution).toMatchObject({ requested: { model: "gemini-2.5-flash", effort: "high" }, disposition: "unknown" });
    expect(completed.subagent.attribution).not.toHaveProperty("executed");
    expect(f.events.find((event) => event.phase === "agent_started").subagent).toMatchObject({ runner: "antigravity-cli" });
  });

  it("continues the exact bound conversation from the same folder and counts the per-prompt usage once", async () => {
    const f = await setup({ scenario: [{}, { usage: { inputTokens: 250, outputTokens: 70, thoughtTokens: 50, cachedReadTokens: 2_000, cachedWriteTokens: 0, totalTokens: 320 } }] });
    const { agent, manage } = f.tools();
    const first = await agent.execute("c1", { name: "builder", prompt: "Start.", persist: true, id: "builder-1" });
    expect(first.details.subagent.instance).toMatchObject({ id: "builder-1", turns: 1 });
    const second = await manage.execute("c2", { id: "builder-1", message: "Continue." });
    expect(second.details.subagent.status).toBe("ok");
    const calls = await f.calls();
    expect(calls[1].resumed).toBe("conv-0001-fictional");
    expect((await f.rpc(2))[1]).toMatchObject({ method: "session/resume", params: { sessionId: "conv-0001-fictional", cwd: calls[0].cwd, mcpServers: [bridgeServer()] } });
    expect(calls[1].cwd).toBe(calls[0].cwd);
    expect(calls[1].prompt[0].text).not.toContain("<operator-instructions>");
    // The smaller second turn is its own total, not a backwards cumulative reading.
    const completions = f.events.filter((event) => event.phase === "agent_completed");
    expect(completions[1].subagent.usage).toEqual({ input: 250, output: 70, cacheRead: 2_000, cacheWrite: 0 });
    expect(completions[1].subagent.reasoning).toBe(50);
    expect(completions[1].subagent.costUsd).toBeCloseTo((250 * 0.3 + 70 * 2.5 + 2_000 * 0.03) / 1_000_000, 12);
    const record = await f.instances.get("builder-1");
    expect(record?.usage).toMatchObject({ input: 1250, output: 370, cacheRead: 2_400 });
    expect(record?.usage.costUsd).toBeGreaterThan(0);
    expect(record?.definition.grant).toMatchObject({ access: "edit" });
    expect(record?.definition).not.toHaveProperty("model");
    // Close retires the binding; reusing the id starts a new conversation.
    await manage.execute("c3", { id: "builder-1", close: true });
    await f.scenario({});
    await agent.execute("c4", { name: "builder", prompt: "Again.", persist: true, id: "builder-1" });
    expect((await f.calls()).at(-1).resumed).toBeUndefined();
  });

  it("reports lost continuity and sends nothing when Antigravity resumes a different conversation", async () => {
    const f = await setup({ scenario: [{}, { initConversationId: "conv-9999-other" }] });
    const { agent, manage } = f.tools();
    await agent.execute("c1", { name: "builder", prompt: "Start.", persist: true, id: "lost-1" });
    const second = await manage.execute("c2", { id: "lost-1", message: "Continue." });
    expect(second.details.subagent.status).toBe("failed");
    // Seen at resume: stopped before the other conversation could do anything.
    expect(second.content[0]!.text).toContain("session_continuity_lost");
    expect(second.content[0]!.text).toContain("resumed a different conversation");
    expect(await f.received(2)).toBe("");
    expect((await f.instances.get("lost-1"))?.recovery).toMatchObject({ continuity: "lost" });
  });

  it("uses nothing from tool updates or a result in a different session", async () => {
    const f = await setup({ scenario: { conversationId: "conv-9999-other", steps: [{ id: "x", kind: "read" }] } });
    const result = await f.tools().agent.execute("f1", { name: "builder", prompt: "Go.", persist: true, id: "fence-1" });
    expect(result.details.subagent.status).toBe("failed");
    expect(result.content[0]!.text).toContain("different conversation than the one it started");
    expect(result.content[0]!.text).not.toContain("Fictional answer.");
    expect(f.events.filter((event) => event.phase === "agent_completed").at(-1).subagent).not.toHaveProperty("usage");
    expect(f.events.some((event) => event.type === "subagent_activity" && event.name === "builder▸Read")).toBe(false);
    expect((await f.instances.get("fence-1"))?.recovery).toMatchObject({ continuity: "unknown" });
    // A result naming another conversation keeps the fenced steps' spend as a floor but none of its prose.
    await f.scenario({ resultConversationId: "conv-9999-other" });
    const foreign = await f.tools().agent.execute("f2", { name: "builder", prompt: "Go." });
    expect(foreign.content[0]!.text).not.toContain("Fictional answer.");
    expect(f.events.filter((event) => event.phase === "agent_completed").at(-1).subagent).toMatchObject({ costUsd: null, knownCostUsd: expect.any(Number) });
  });

  it("certifies only a successful result with a clean exit, and keeps a follow-up's own conversation unproven otherwise", async () => {
    const f = await setup({ scenario: [{ exitCode: 1 }, {}, { stopReason: "max_tokens", response: "" }] });
    const { agent, manage } = f.tools();
    const dirty = await agent.execute("x1", { name: "builder", prompt: "Start.", persist: true, id: "exit-1" });
    expect(dirty.details.subagent.status).toBe("failed");
    expect(dirty.content[0]!.text).toContain("reported success but exited with code 1");
    expect((await f.instances.get("exit-1"))?.recovery).toMatchObject({ continuity: "unknown" });
    await agent.execute("x2", { name: "builder", prompt: "Start.", persist: true, id: "exit-2" });
    const interrupted = await manage.execute("x3", { id: "exit-2", message: "Continue." });
    expect(interrupted.details.subagent.status).toBe("failed");
    expect((await f.instances.get("exit-2"))?.recovery).toMatchObject({ continuity: "unknown" });
  });

  it("never claims retained continuity for an unbound first failure or interrupted work", async () => {
    const f = await setup({ scenario: { rpcError: -32000, response: "" } });
    const { agent, manage } = f.tools();
    const result = await agent.execute("c1", { name: "builder", prompt: "Start.", persist: true, id: "first-fail" });
    expect(result.details.subagent.status).toBe("failed");
    expect(result.content[0]!.text).toContain("authentication required");
    expect((await f.instances.get("first-fail"))?.recovery).toMatchObject({ continuity: "unknown" });
    await expect(manage.execute("c2", { id: "first-fail", message: "Try again." })).rejects.toThrow(/subagent_recovery_required/u);
    await f.scenario({ delayMs: 5_000, ignoreTerm: false });
    const timed = await f.tools(f.rebuild({ definitions: [{ ...profile, timeoutMs: 1_000 }] })).agent.execute("c3", { name: "builder", prompt: "Slow.", persist: true, id: "slow-1" });
    expect(timed.details.subagent.status).toBe("timeout");
    expect((await f.instances.get("slow-1"))?.recovery).toMatchObject({ continuity: "unknown" });
  }, 30_000);

  it("refuses a continuation after the profile changed or stopped running in Antigravity, and still closes", async () => {
    const f = await setup();
    await f.tools().agent.execute("c1", { name: "builder", prompt: "Start.", persist: true, id: "drift-1" });
    const native = f.rebuild({ definitions: [{ name: "builder", description: "Now built-in.", prompt: "Help." }] });
    await expect(f.tools(native).manage.execute("c2", { id: "drift-1", message: "Continue." })).rejects.toThrow(/grant changed/u);
    expect((await f.calls())).toHaveLength(1);
    // A changed mode is permission drift for a running conversation: refused, nothing runs.
    await f.tools().agent.execute("c1b", { name: "builder", prompt: "Start.", persist: true, id: "drift-2" });
    const widened = f.rebuild({ definitions: [{ ...profile, antigravityMode: "auto" }] });
    await expect(f.tools(widened).manage.execute("c2b", { id: "drift-2", message: "Continue." })).rejects.toThrow(/grant changed/u);
    expect((await f.calls())).toHaveLength(2);
    const closed = await f.tools(native).manage.execute("c3", { id: "drift-1", close: true });
    expect(closed.content[0]!.text).toContain("closed");
    // Instructions and the time per run are part of what the conversation was started with.
    for (const [id, next] of [["drift-3", { prompt: "You are a different fictional builder." }], ["drift-4", { timeoutMs: 120_000 }]] as const) {
      await f.tools().agent.execute(`${id}a`, { name: "builder", prompt: "Start.", persist: true, id });
      await expect(f.tools(f.rebuild({ definitions: [{ ...profile, ...next }] })).manage.execute(`${id}b`, { id, message: "Continue." })).rejects.toThrow();
    }
    // A replaced executable is not the CLI this conversation started with.
    await f.tools().agent.execute("c5", { name: "builder", prompt: "Start.", persist: true, id: "drift-5" });
    const runs = (await f.starts()).length;
    await writeFile(f.agy, `${await readFile(f.agy, "utf8")}\n// fictional update\n`);
    const replaced = await f.tools().manage.execute("c6", { id: "drift-5", message: "Continue." });
    expect(replaced.content[0]!.text).toContain("was updated or replaced since this instance started");
    expect(await f.starts()).toHaveLength(runs);
  });

  it("keeps the working folder inside the operator's roots and outside private state", async () => {
    const f = await setup();
    const { agent } = f.tools();
    const outside = await mkdtemp(resolve(process.cwd(), "node_modules/.antigravity-outside-")); roots.push(outside);
    const escape = resolve(f.work, "escape"); await symlink(outside, escape);
    for (const workdir of [outside, escape, "relative/folder"]) {
      await expect(agent.execute(`w-${workdir}`, { name: "builder", prompt: "Go.", workdir })).rejects.toThrow();
    }
    const inside = resolve(f.work, "project"); await mkdir(inside);
    const ok = await agent.execute("w-ok", { name: "builder", prompt: "Go.", workdir: inside });
    expect(ok.details.subagent.status).toBe("ok");
    expect((await f.calls()).map((call) => call.cwd)).toHaveLength(1);
    // The workspace remains eligible. Direct state targets do not.
    const state = resolve(f.work, ".mono-agent"); await mkdir(resolve(state, "sessions"), { recursive: true });
    for (const params of [{ workdir: f.work }, {}]) {
      const ok = await agent.execute("workspace", { name: "builder", prompt: "Go.", ...params });
      expect(ok.details.subagent.status).toBe("ok");
    }
    expect((await f.starts()).slice(-2).map((call) => call.cwd)).toEqual([f.work, f.work]);
    for (const workdir of [state, resolve(state, "sessions")]) {
      await expect(agent.execute(`p-${workdir}`, { name: "builder", prompt: "Go.", workdir })).rejects.toThrow("overlaps this agent's private state");
    }
    const sessions = resolve(inside, "history");
    const withSessions = buildSubagentsOptions(loadFixture({ cwd: f.root, json: { runtime: { model: "openai-codex:gpt-5.5", workspace: f.work, session: { root: sessions } },
      context: { identityPath: "IDENTITY.md" }, artifacts: { dir: resolve(f.root, "artifacts") },
      subagents: { enabled: true, antigravity: { command: f.agy, roots: [f.work] }, definitions: [profile] } } as never }),
    { runtime: {} as never, baseModel: f.config.runtime.model, env: f.env, privateRoots: async () => [resolve(inside, "jobs-state")] }) as { subagents: Record<string, unknown> };
    expect((await f.tools(withSessions.subagents).agent.execute("parent", { name: "builder", prompt: "Go.", workdir: inside })).details.subagent.status).toBe("ok");
    for (const workdir of [sessions, resolve(inside, "jobs-state")]) {
      await mkdir(workdir, { recursive: true });
      await expect(f.tools(withSessions.subagents).agent.execute(`s-${workdir}`, { name: "builder", prompt: "Go.", workdir })).rejects.toThrow("overlaps this agent's private state");
    }
    expect(await f.starts()).toHaveLength(4);
    await expect(agent.execute("w-native", { name: "native", prompt: "Go.", workdir: inside })).rejects.toThrow(/only available on a new Antigravity-capable profile/u);
  });

  it("refuses direct tool-history access but admits an authorized workspace containing .env", async () => {
    const f = await setup();
    // Custom artifacts: their history sibling is private, and nothing else private overlaps it.
    const state = resolve(f.root, "fictional-state");
    const history = resolve(state, "history", "project"); const clean = resolve(state, "project");
    await mkdir(history, { recursive: true }); await mkdir(clean, { recursive: true });
    const custom = (buildSubagentsOptions(loadFixture({ cwd: f.root, json: { runtime: { model: "openai-codex:gpt-5.5", workspace: f.work },
      context: { identityPath: "IDENTITY.md" }, artifacts: { dir: resolve(state, "artifacts") },
      subagents: { enabled: true, antigravity: { command: f.agy, roots: [f.work, state] }, definitions: [profile] } } as never }),
    { runtime: {} as never, baseModel: f.config.runtime.model, env: f.env }) as { subagents: Record<string, unknown> }).subagents;
    const { agent } = f.tools(custom, f.instances, (folder) => folder.startsWith(`${state}/`));
    for (const workdir of [resolve(state, "history"), history]) {
      await expect(agent.execute(`h-${workdir}`, { name: "builder", prompt: "Go.", workdir })).rejects.toThrow("overlaps this agent's private state");
    }
    expect(await f.starts()).toHaveLength(0);
    expect((await agent.execute("h-clean", { name: "builder", prompt: "Go.", workdir: clean })).details.subagent.status).toBe("ok");
    expect(await f.starts()).toHaveLength(1);
    // Both the alias and its target must be authorized.
    await writeFile(resolve(f.work, ".env"), "FICTIONAL_TOKEN=not-a-secret\n");
    const alias = resolve(f.root, "work-alias"); await symlink(f.work, alias);
    const project = resolve(f.work, "project"); await mkdir(project);
    const split = f.tools(f.rebuild({ antigravity: { command: f.agy, roots: [f.work, alias] } }), f.instances, (folder) => folder === alias || folder.startsWith(f.work)).agent;
    for (const workdir of [f.work, alias]) {
      const admitted = await split.execute(`e-${workdir}`, { name: "builder", prompt: "Go.", workdir });
      expect(admitted.details.subagent.status).toBe("ok");
    }
    expect((await f.starts()).slice(-2).map((call) => call.cwd)).toEqual([f.work, f.work]);
    expect((await split.execute("e-clean", { name: "builder", prompt: "Go.", workdir: project })).details.subagent.status).toBe("ok");
    expect(await f.starts()).toHaveLength(4);
  });

  it("uses the effective native read/write and denyWrite gates, not the policy base or CLI mode", async () => {
    const f = await setup();
    const restricted = resolve(f.work, "restricted"); await mkdir(restricted);
    const link = resolve(f.work, "alias"); await symlink(restricted, link);
    const defs = f.rebuild({ definitions: [{ ...profile, antigravityMode: "read-only" }] });
    const engine = { id: "srt", isAvailable: vi.fn(async () => true), prepareCommand: vi.fn() };
    const policy = createSandboxPolicy({ root: f.work, readableRoots: [f.root] });
    for (const [current, workdir, expected] of [
      [{ ...policy, writableRoots: [restricted] }, f.work, "read and write"],
      [{ ...policy, tempRoot: restricted, writableRoots: [] }, restricted, "read and write"],
      [{ ...policy, readableRoots: [restricted] }, f.work, "read and write"],
      [{ ...policy, denyWrite: ["restricted"] }, link, "read and write"],
      [{ ...policy, denyWrite: ["alias"] }, link, "read and write"],
      [protectSandboxRoots(policy, [restricted]), link, "private state"],
      [protectSandboxRoots({ ...policy, mode: "off" }, [restricted]), f.work, "unavailable"],
    ] as const) {
      const { agent } = parentTools(f, defs, current, engine);
      await expect(agent.execute("deny", { name: "builder", prompt: "Check.", workdir })).rejects.toThrow(expected);
    }
    expect(engine.isAvailable).not.toHaveBeenCalled();
    expect(await f.starts()).toEqual([]);
  });

  it("rechecks the original folder alias after preparation and the private targets before delivery", async () => {
    const f = await setup();
    const alias = resolve(f.work, "link"), other = resolve(f.work, "other");
    await mkdir(other); await symlink(other, alias);
    const engine: SandboxEngine = { id: "srt", isAvailable: async () => true, prepareCommand: async (spec) => {
      await rm(alias); await symlink(f.work, alias);
      return { ...spec, args: spec.args!, cwd: spec.cwd!, sandboxed: true };
    } };
    const policy = createSandboxPolicy({ root: f.work, readableRoots: [f.root] });
    const { agent } = parentTools(f, f.rebuild({}), policy, engine);
    expect((await agent.execute("drift", { name: "builder", prompt: "Check.", workdir: alias })).details.subagent.status).toBe("failed");
    expect(await f.starts()).toEqual([]);
    const opts = buildSubagentsOptions(f.config, { runtime: {} as never, baseModel: f.config.runtime.model, env: f.env,
      privateRoots: async () => (await f.starts()).length ? [f.work] : [] }) as { subagents: Record<string, unknown> };
    const original = parentTools(f, opts.subagents);
    expect((await original.agent.execute("late", { name: "builder", prompt: "Check." })).details.subagent.status).toBe("failed");
    expect(await f.starts()).toHaveLength(1);
    expect(await f.received(1)).toBe("");
  });

  it("passes merged protections to the exact engine on start and resume; drift never releases an unwrapped task", async () => {
    const f = await setup();
    const nested = resolve(f.work, ".mono-agent", "jobs"); await mkdir(nested, { recursive: true });
    const base = protectSandboxRoots(createSandboxPolicy({ root: f.work, readableRoots: [f.root] }), [nested]);
    const request = protectSandboxRoots({ ...createSandboxPolicy({ root: f.work, readableRoots: [f.root] }), denyWrite: ["extra"] }, [resolve(f.work, "other")]);
    const merged = mergeSandboxPolicies(base, request);
    const seen: SandboxPolicy[] = [];
    let wrapped = true;
    // Recording seam only. OS isolation is checked in the opt-in SRT smoke.
    const engine: SandboxEngine = { id: "srt", isAvailable: async () => true, prepareCommand: async (spec, policy) => {
      seen.push(policy);
      return { ...spec, args: spec.args!, cwd: spec.cwd!, sandboxed: wrapped };
    } };
    const defs = f.rebuild({});
    const { agent, manage, ctx } = parentTools(f, defs, base, engine, request);
    const id = "policy-bound";
    expect((await agent.execute("start", { name: "builder", persist: true, id, prompt: "Check." })).details.subagent.status).toBe("ok");
    expect((await manage.execute("next", { id, message: "Continue." })).details.subagent.status).toBe("ok");
    expect(seen).toEqual([merged, merged]);
    const { filesystem } = srtSettingsForPolicy(seen[0]!);
    expect(filesystem.allowWrite).toContain(f.work);
    expect(filesystem.denyRead).toContain(nested);
    expect(filesystem.denyWrite).toContain(nested);
    expect(filesystem.denyRead).not.toContain(resolve(f.work, ".mono-agent"));
    wrapped = false;
    expect((await agent.execute("unwrapped", { name: "builder", prompt: "Check." })).details.subagent.status).toBe("failed");
    ctx.sandboxPolicy = protectSandboxRoots(base, [resolve(f.work, "new")]);
    await expect(agent.execute("changed", { name: "builder", prompt: "Check." })).rejects.toThrow("unavailable or changed");
    expect(seen).toHaveLength(3);
    expect(await f.starts()).toHaveLength(2);
    const missing = parentTools(f, defs, base);
    await expect(missing.agent.execute("no-engine", { name: "builder", prompt: "Check." })).rejects.toThrow("engine is unavailable");
  });

  it("requires effective job coverage and current attestation even when an unsafe host was approved", async () => {
    const f = await setup({ json: { sandbox: { mode: "off" } } });
    const ownership = await acquireAgentRootOwnership(f.work, { homeDir: f.root });
    try {
      const registerJobRoot = (name: string) => registerProcessJobsRoot({ agentRoot: f.work, workspace: f.work,
        stateDir: resolve(f.work, name), coordinator: ownership.coordinator });
      const { snapshot } = await registerJobRoot("retained");
      const rootsFor = (unsafeAllowUnprotectedState: boolean) => antigravityHostPrivateRoots(f.config, snapshot,
        resolveProcessJobsProtectionPosture({ coreConfig: f.config, registry: snapshot, settings: { enabled: false, unsafeAllowUnprotectedState } }));
      const protectedOnly = rootsFor(false), trusted = rootsFor(true);
      const failed = failedProcessJobsRootRegistryProtection(f.work);
      const unverified = resolveProcessJobsProtectionPosture({ coreConfig: f.config, registry: failed,
        settings: { enabled: true, unsafeAllowUnprotectedState: true } });
      await expect(antigravityHostPrivateRoots(f.config, failed, unverified)()).rejects.toThrow();
      const policy = createSandboxPolicy({ root: f.work });
      await expect(protectedOnly()).rejects.toThrow(/not protected/);
      await expect(protectedOnly(protectSandboxRoots(policy, [resolve(f.work, ".mono-agent")]))).rejects.toThrow(/not protected/);
      await expect(protectedOnly(protectSandboxRoots(policy, snapshot.protectedRoots))).resolves.toContain(resolve(f.work, "retained"));
      await expect(trusted()).resolves.toContain(resolve(f.work, "retained"));
      await registerJobRoot("later");
      await expect(trusted()).rejects.toThrow();
      await expect(protectedOnly(protectSandboxRoots(policy, snapshot.protectedRoots))).rejects.toThrow();
    } finally { await releaseAgentRootOwnershipWhenIdle(ownership); }
  });

  it("never admits an account ancestor, a private alias, or an outside spelling pointing back into an operator root", async () => {
    const f = await setup();
    const state = resolve(f.work, ".mono-agent"); await mkdir(state);
    const inbound = resolve(f.root, "incoming"); await symlink(f.work, inbound);
    const alias = resolve(f.work, "state-link"); await symlink(state, alias);
    const { agent } = parentTools(f, f.rebuild({}));
    for (const workdir of [alias, inbound]) await expect(agent.execute("deny", { name: "builder", prompt: "Check.", workdir })).rejects.toThrow();
    const wide = parentTools(f, f.rebuild({ antigravity: { command: f.agy, roots: [f.root] } }));
    for (const workdir of [f.root, resolve(f.root, ".gemini")]) {
      await expect(wide.agent.execute("deny", { name: "builder", prompt: "Check.", workdir })).rejects.toThrow("Antigravity CLI private state");
    }
    expect(await f.starts()).toEqual([]);
  });

  it("bounds legacy instruction files and denies direct credential transfer from an eligible workspace", async () => {
    const f = await setup();
    const file = resolve(f.work, "role.md");
    const build = (promptPath: string) => parentTools(f, f.rebuild({ definitions: [{ ...profile, prompt: undefined, promptPath }] })).agent;
    for (const [path, text] of [[resolve(f.work, ".env"), "not instructions"], [file, "x".repeat(65537)]] as const) {
      await writeFile(path, text);
      await expect(build(path).execute("refuse", { name: "builder", prompt: "Check." })).rejects.toThrow();
      await expect(build(path).execute("refuse", { name: "builder", prompt: "Check.", persist: true, id: "file-check" })).rejects.toThrow(/instruction|instructions/);
      expect(await f.instances.get("file-check")).toBeFalsy();
    }
    await writeFile(file, "Approved instructions.");
    const changed = build(file);
    await rename(file, `${file}.old`); await writeFile(file, "Approved instructions.");
    await expect(changed.execute("refuse", { name: "builder", prompt: "Check." })).rejects.toThrow();
    expect(await f.starts()).toEqual([]);
    expect((await build(file).execute("allowed", { name: "builder", prompt: "Check." })).details.subagent.status).toBe("ok");
  });

  it("refuses a model a pinned profile doesn't offer and reports a missing CLI without running anything", async () => {
    const f = await setup({ command: "/nonexistent/fictional/agy" });
    const { agent } = f.tools();
    await expect(agent.execute("e1", { name: "builder", prompt: "Go.", effort: "ultra" })).rejects.toThrow(/effort is not approved/u);
    const missing = await agent.execute("e2", { name: "builder", prompt: "Go." });
    expect(missing.details.subagent.status).toBe("failed");
    expect(missing.content[0]!.text).toContain("was not found at subagents.antigravity.command");
  });

  it("accepts a large edit update after reads and continues the bound session without disclosing raw data", async () => {
    const oldText = "synthetic-private-row,blue,42\n".repeat(12_000);
    const newText = oldText.replaceAll("blue", "green");
    const edit = { content: [{ type: "diff", path: "sample.csv", oldText, newText }],
      rawInput: { TargetFile: "sample.csv", ReplacementContent: newText }, rawOutput: { text: newText } };
    expect(Buffer.byteLength(JSON.stringify(edit))).toBeGreaterThan(256 * 1024);
    const f = await setup({ scenario: [{ steps: [
      { id: "read", kind: "read", finish: { rawOutput: oldText.slice(0, 60_000) } },
      { id: "edit", kind: "edit", finish: edit },
      { id: "late", kind: "edit", updates: [{ rawInput: { TargetFile: "hidden-map.md" }, rawOutput: "hidden-preview" }],
        finish: { content: [...edit.content, { type: "diff", path: "fixtures/.env", annotations: { audience: ["assistant"] }, newText }] } },
    ] }, {}] });
    const { agent, manage } = f.tools();
    const start = await agent.execute("large", { name: "builder", prompt: "Check the sample.", persist: true, id: "large" });
    expect(start.content[0]!.text.slice(0, 500)).toContain("Fictional answer.");
    expect(start.details.subagent).toMatchObject({ status: "ok", toolCalls: 3 });
    const web = await operatorStream(f.events);
    expect(web.filter((event) => event.arguments || event.content)).toMatchObject([
      { content: expect.stringContaining("[truncated]") },
      { arguments: "sample.csv", content: expect.stringContaining("[truncated]"), diffExcerpt: expect.stringContaining("[truncated]") },
    ]);
    expect(JSON.stringify(web)).not.toMatch(/hidden-|private-tool|\.env/u);
    const next = await manage.execute("next", { id: "large", message: "Continue." });
    expect(next.details.subagent.status).toBe("ok");
    expect((await f.rpc(2))[1]).toMatchObject({ method: "session/resume", params: { sessionId: "conv-0001-fictional" } });
    expect(JSON.stringify([start, next, f.events, f.artifacts, await f.instances.get("large")])).not.toMatch(/sample\.csv|hidden-|synthetic-private|private-tool/u);
  });

  it("treats malformed, oversized or resultless streams as failures with unknown continuity", async () => {
    const f = await setup({ scenario: { raw: ["{not json"] } });
    const { agent } = f.tools();
    const malformed = await agent.execute("m1", { name: "builder", prompt: "Go.", persist: true, id: "bad-1" });
    expect(malformed.content[0]!.text).toContain("output stream was malformed");
    await f.scenario({ noResult: true });
    const none = await agent.execute("m2", { name: "builder", prompt: "Go." });
    expect(none.content[0]!.text).toContain("ended without a result");
    await f.scenario({ raw: [JSON.stringify({ jsonrpc: "2.0", result: "x".repeat(300 * 1024) })] });
    const big = await agent.execute("m3", { name: "builder", prompt: "Go." });
    // Above the old frame ceiling, but not a valid JSON-RPC response.
    expect(big.content[0]!.text).toContain("output stream was malformed");
    await f.scenario({ steps: [{ id: "private-overflow", kind: "edit", resultBytes: 16 * 1024 * 1024 }] });
    const oversized = await agent.execute("too-big", { name: "builder", prompt: "Check." });
    expect(oversized.details.subagent.status).toBe("failed");
    expect(oversized.content[0]!.text).toMatch(/ACP frame exceeded.*maximum 16777216 bytes.*Work may be partial/u);
    expect(JSON.stringify([oversized, f.events])).not.toMatch(/private-overflow|private-fixture|private-tool/u);
    await f.scenario({ stopReason: "refusal", response: "" });
    const waiting = await agent.execute("m4", { name: "builder", prompt: "Go." });
    expect(waiting.content[0]!.text).toContain("the ACP prompt did not finish normally");
  });

  it("keeps display and instance limits independent of a 4 MiB answer, then fails a one-byte overflow with usage once", async () => {
    const answerBytes = 4 * 1024 * 1024;
    const f = await setup({ scenario: [{ answerBytes }, { answerBytes: answerBytes + 1 }] });
    const { agent, manage } = f.tools();
    const id = "answer-limits";
    const first = await agent.execute("first", { name: "builder", prompt: "Check.", persist: true, id });
    expect(first.details.subagent.status).toBe("ok");
    expect(Buffer.byteLength(first.content[0]!.text)).toBeLessThanOrEqual(24_000);
    expect(f.artifacts).toHaveLength(1);
    expect(f.artifacts[0]!.length).toBeGreaterThan(answerBytes);
    expect((await f.instances.get(id))!.lastAnswerHead!.length).toBe(300);
    const overflow = await manage.execute("next", { id, message: "Continue." });
    expect(overflow.details.subagent.status).toBe("failed");
    expect(overflow.content[0]!.text).toMatch(/ACP final answer exceeded.*4194305 UTF-8 bytes observed, maximum 4194304 UTF-8 bytes.*inspect before retrying/u);
    expect(overflow.content[0]!.text).not.toContain("fictional-answer");
    expect((await f.instances.get(id))).toMatchObject({ recovery: { continuity: "unknown" }, usage: { input: 2000, output: 600 } });
    expect(await f.calls()).toHaveLength(2);
    expect((await f.rpc(1)).at(-1).method).toBe("session/close");
    expect((await f.rpc(2)).at(-1).method).toBe("session/prompt");
    expect((await manage.execute("close", { id, close: true })).content[0]!.text).toContain("closed");
  }, 20_000);

  it("reports detached overflow as failed without exposing partial output to the parent, progress or wake", async () => {
    const f = await setup({ scenario: { answerBytes: 4 * 1024 * 1024 + 1, stderr: "private-diagnostic",
      steps: [{ id: "private-edit", kind: "edit", resultBytes: 2 * 1024 * 1024 }] } });
    const id = "detached-overflow";
    const started = await f.tools().agent.execute("detached", { name: "builder", prompt: "Check.", persist: true, background: true, id });
    const job = await delivered(f.service, started.details.jobId);
    expect(job).toMatchObject({ state: "failed", subagentProgress: { toolCalls: 1, usage: { input: 1000, output: 300 } } });
    expect(f.artifacts).toHaveLength(1);
    expect(f.artifacts[0]).toMatch(/ACP final answer exceeded.*maximum 4194304 UTF-8 bytes.*Work may be partial/u);
    expect(job.output.preview).toMatch(/ACP final answer exceeded.*maximum 4194304 UTF-8 bytes.*Work may be partial/u);
    expect(JSON.stringify([started, f.events, f.artifacts, job, f.wake.mock.calls, await f.instances.get(id)]))
      .not.toMatch(/private-diagnostic|private-edit|private-fixture|fictional-answer|private-tool/u);
    expect(await f.calls()).toHaveLength(1);
    expect((await f.instances.get(id))?.recovery?.continuity).toBe("unknown");
  }, 20_000);

  it("keeps web-only evidence through real parent runtime dispatch but out of the next model input and captured trace", async () => {
    const f = await setup({ scenario: { thoughts: ["evening thought"], steps: [{ id: "sample", kind: "read", start: { rawInput: { path: "evening-map.md" } },
      finish: { rawOutput: { text: "evening excerpt" } } }] } });
    const faux = fauxProvider({ provider: "openai-codex", models: [{ id: "gpt-5.5" }], tokensPerSecond: undefined! });
    const models = createModels(); models.setProvider(faux.provider);
    let nextInput: string | undefined;
    faux.setResponses([fauxAssistantMessage([fauxToolCall("Agent", { name: "builder", prompt: "Check." }, { id: "parent-call" })]),
      (context) => { nextInput = JSON.stringify(context); return fauxAssistantMessage([fauxText("Done.")]); }]);
    const parent = await generateEngineTurnResponse("Coordinate the check.", { model: f.config.runtime.model, cwd: f.work,
      messages: [{ role: "user", content: "Check." }], allowedTools: ["Agent"], subagents: f.rebuild({}) as never,
      piResolvedModel: faux.getModel(), piResolvedModels: models, resolvePiApiKey: async () => "faux-key",
      onEvent: (event: unknown) => f.events.push(event) });
    expect(parent.error).toBeFalsy();
    expect(nextInput).toContain("Fictional answer.");
    expect(parent.events).not.toContainEqual(expect.objectContaining({ type: "subagent_activity", phase: "message" }));
    expect(JSON.stringify([nextInput, parent, f.events])).not.toContain("evening");
    expect(await operatorStream(f.events, "web", true)).toContainEqual(expect.objectContaining({ kind: "subagent_thought",
      data: expect.objectContaining({ thought: expect.objectContaining({ text: "evening thought" }) }) }));
    expect(await operatorStream(f.events)).toContainEqual(expect.objectContaining({ type: "tool_call_completed",
      id: "agent:parent-call:agy-1", arguments: "evening-map.md", content: "evening excerpt" }));
  });

  it("keeps ambiguous operations neutral and internal ACP chatter out of chat and detached steps", async () => {
    const steps = [
      { id: "mode", kind: "switch_mode" }, { id: "thought", kind: "think" },
      { id: "fetch", kind: "fetch", start: { rawInput: { url: "https://example.test/" } } },
      { id: "uncertain", kind: "execute", finish: { rawOutput: "complete" } },
      { id: "opaque", kind: "execute", start: { title: "mcp__fiction", rawInput: { command: "example" } } },
      { id: "change", kind: "move" }, { id: "remove", kind: "delete" },
      { id: "patch", kind: "edit", finish: { content: [{ type: "diff", path: "map.md", oldText: "north", newText: "west" }] } },
    ];
    const f = await setup({ scenario: { steps } });
    const { agent } = f.tools();
    const result = await agent.execute("mixed", { name: "builder", prompt: "Check." });
    expect(result.details.subagent.toolCalls).toBe(6);
    const names = ["WebFetch", "Activity", "Bash", "Activity", "Activity", "Edit"];
    const web = await operatorStream(f.events);
    expect(web.filter((e) => e.type === "tool_call_completed").map((e) => e.name)).toEqual(names.map((name) => `builder▸${name}`));
    const launched = await agent.execute("job", { name: "builder", prompt: "Check.", persist: true, background: true, id: "mixed" });
    const base = await delivered(f.service, launched.details.jobId);
    const job = (await f.service.get(launched.details.jobId, { subagentActivity: true }))!;
    if (job.kind !== "internal") throw new Error("Expected a detached subagent.");
    expect(job.subagentProgress?.recent.map((call) => call.toolName)).toEqual(names);
    expect(web.at(-1)).toMatchObject({ arguments: "map.md", diffExcerpt: "- north\n+ west" });
    expect(job.subagentProgress?.recent.at(-1)).toMatchObject({ argsSummary: "map.md" });
    expect(JSON.stringify([base, f.surfaceUpdate.mock.calls])).not.toMatch(/resultPreview|diffExcerpt|north|west/u);
    expect(JSON.stringify([result, launched, f.wake.mock.calls, await f.store.get(launched.details.jobId)])).not.toMatch(/map\.md|north|west|mcp__fiction/u);
  });

  it("keeps signed lines on the correct side of an Edit and ordinary MCP activity visible", async () => {
    const finish = { content: [{ type: "diff", path: "map.md", oldText: "map\n+ moon", newText: "map\n+ moons" }] };
    const f = await setup({ scenario: { steps: [
      { id: "local", kind: "edit", finish },
      { id: "external", kind: "edit", start: { title: "mcp__orbit" }, finish },
    ] } });
    await f.tools().agent.execute("lines", { name: "builder", prompt: "Check." });
    const completed = (await operatorStream(f.events)).filter((event) => event.type === "tool_call_completed");
    const excerpt = "- map\n- + moon\n+ map\n+ + moons";
    expect(completed).toMatchObject([
      { name: "builder▸Edit", arguments: "map.md", diffExcerpt: excerpt },
      { name: "builder▸Edit", arguments: "map.md", diffExcerpt: excerpt },
    ]);
    expect(completed[1]).not.toHaveProperty("content");
  });

  it("keeps successful Edit bullet prose as web output, not diff evidence", async () => {
    const text = "- Revised the lunar map";
    const f = await setup({ scenario: { steps: [
      { id: "edit", kind: "edit", finish: { rawInput: { path: "map.md" }, rawOutput: { text } } },
    ] } });
    await f.tools().agent.execute("bullet", { name: "builder", prompt: "Check." });
    const web = await operatorStream(f.events);
    expect(web.at(-1)).toMatchObject({ name: "builder▸Edit", arguments: "map.md", content: text });
    expect(web.at(-1)).not.toHaveProperty("diffExcerpt");
  });

  it("delivers late real input and output on one web completion without capturing previews in runtime events", async () => {
    const f = await setup({ scenario: { steps: [
      { id: "edit", kind: "edit", updates: [{ locations: [{ path: "map.md", line: 12 }] }],
        finish: { content: [{ type: "diff", path: "map.md", oldText: "north", newText: "west" }] } },
      { id: "run", kind: "execute", updates: [{ rawInput: { command: "echo comet" }, rawOutput: "comet" }], finish: { rawOutput: null } },
      { id: "quiet", kind: "read" },
      { id: "late", updates: [{ kind: "search", rawInput: { Query: "orbit" }, rawOutput: "early" }],
        finish: { rawInput: null, rawOutput: { text: "one result" } } },
    ] } });
    const result = await f.tools().agent.execute("f1", { name: "builder", prompt: "Check." });
    const web = await operatorStream(f.events);
    expect(web.filter((event) => event.type === "tool_call_completed")).toMatchObject([
      { id: "agent:f1:agy-1", name: "builder▸Edit", arguments: "map.md:12", diffExcerpt: "- north\n+ west" },
      { id: "agent:f1:agy-2", name: "builder▸Bash", arguments: "echo comet", content: "comet" },
      { id: "agent:f1:agy-3", name: "builder▸Read" },
      { id: "agent:f1:agy-4", name: "builder▸Grep", arguments: "orbit", content: "one result" },
    ]);
    expect(web).toHaveLength(8);
    expect(web[1]).not.toHaveProperty("content");
    expect(web[4]).not.toHaveProperty("arguments");
    expect(web[5]).not.toHaveProperty("content");
    expect(JSON.stringify([result, f.events, await operatorStream(f.events, "tui"), await operatorStream(structuredClone(f.events))]))
      .not.toMatch(/map\.md|north|west|comet/u);
  });

  it("shows ordinary ACP failures but withholds late vetoes, refusals and private detail", async () => {
    const echo = "Inspect the fictional orchard.";
    const blocked = ["BEGIN HANDOFF unverified parent summary never-transfer", "<think>never-private</think>",
      "note\0never-binary", "data:image/png;base64,never-data", echo, profile.prompt];
    const f = await setup({ scenario: { serverRequest: "session/request_permission",
      toolCall: { toolCallId: "private-tool-refused", rawInput: { command: "never-grant" } }, steps: [
        { id: "scrub", kind: "execute", start: { rawInput: { command: "echo --token never-value" } },
          finish: { rawOutput: { stdout: "sample fictional-must-not-leak password=never-password", headers: "never-header" } } },
        { id: "refused", kind: "execute", start: { rawInput: { command: "never-run" } }, finish: { rawOutput: "never-refused" } },
        { id: "failed", kind: "read", error: true, start: { rawInput: { path: "absent.md" } }, finish: { rawOutput: "not found token=never-error" } },
        { id: "think", kind: "think", start: { locations: [{ path: "never-path" }] }, finish: { rawOutput: "never-mind" } },
        { id: "other", kind: "other", start: { rawInput: { command: "lookup" } }, finish: { rawOutput: "returned" } },
        { id: "opaque", kind: "read", start: { rawInput: { prompt: "never-argument" } },
          finish: { rawOutput: { data: "never-field" }, content: [{ type: "terminal", terminalId: "never-terminal" },
            { type: "content", content: { type: "text", annotations: { audience: ["assistant"] }, text: "never-private" } },
            { type: "content", content: { type: "image", data: "never-image" } }] } },
        { id: "annotation", kind: "read", finish: { rawOutput: { type: "text", annotations: { audience: ["assistant"] }, text: "never-audience" } } },
        { id: "sensitive", kind: "read", start: { rawInput: { path: ".env" } }, finish: { rawOutput: "never-file" } },
        { id: "multi", kind: "edit", start: { rawInput: { path: "map.md" }, rawOutput: "never-aggregate" },
          updates: [{ content: [{ type: "content", content: { type: "text", text: "never-first" } },
            { type: "diff", path: "fixtures/.env", newText: "never-second" }] }], finish: { locations: [{ path: "map.md" }] } },
        { id: "changed", kind: "read", start: { rawInput: { path: "never-before" } }, finish: { kind: "think", rawOutput: "never-after" } },
        ...blocked.map((rawOutput, id) => ({ id, kind: "read", finish: { rawOutput } })),
      ] } });
    const result = await f.tools().agent.execute("f1", { name: "builder", prompt: echo });
    expect(result.details.subagent.status).toBe("ok");
    const web = await operatorStream(f.events);
    expect(web.filter((event) => event.arguments || event.content)).toMatchObject([
      { arguments: "echo --token [REDACTED]", content: "sample [REDACTED] password=[REDACTED]" },
      { arguments: "absent.md", content: "not found token=[REDACTED]", isError: true },
      { arguments: "lookup", content: "returned" },
    ]);
    expect(JSON.stringify([web, f.events, result])).not.toMatch(/never-|fictional-must-not-leak|secret-path|private-tool|orchard|hidden/u);
    expect((await f.rpc(1)).find((item) => item.result).result).toEqual({ outcome: { outcome: "selected", optionId: "decline" } });
  });

  it("bounds multibyte previews per field and per turn at the tool cap without contaminating the full activity artifact", async () => {
    const steps = Array.from({ length: 1024 }, (_, id) => ({ id, kind: "read",
      start: { rawInput: { file_path: "fictional-map/" + "🗺".repeat(300) } },
      finish: { rawOutput: "sunrise " + "✨".repeat(700) + " fictional-must-not-leak" } }));
    const f = await setup({ scenario: { steps } });
    const result = await f.tools().agent.execute("bound", { name: "builder", prompt: "Check." });
    expect(result.details.subagent).toMatchObject({ status: "ok", toolCalls: 1024 });
    expect(f.artifacts).toHaveLength(1);
    expect(JSON.stringify([result, f.events, f.artifacts])).not.toMatch(/fictional-map|sunrise|must-not-leak/u);
    const web = await operatorStream(f.events);
    expect(web).toHaveLength(2048);
    expect(web[1].arguments).toMatch(/^fictional-map.*… \[truncated\]$/u);
    expect(web[1].content).toMatch(/^sunrise .*… \[truncated\]$/u);
    expect(JSON.stringify(web)).not.toMatch(/�|fictional-must/u);
    const inputs = web.map((event) => Buffer.byteLength(event.arguments ?? ""));
    const outputs = web.map((event) => Buffer.byteLength(event.content ?? ""));
    expect(Math.max(...inputs)).toBeLessThanOrEqual(1024);
    expect(Math.max(...outputs)).toBeLessThanOrEqual(2000);
    expect([...inputs, ...outputs].reduce((total, bytes) => total + bytes, 0)).toBeLessThanOrEqual(1024 * 1024);
  }, 30_000);

  it("keeps correlated ACP results on the transcript and opt-in web job card only", async () => {
    const scenario = { thoughts: ["orbit thoughts"], promptSteps: [
      { id: "a", kind: "read", pending: true, start: { rawInput: { AbsolutePath: "docs/orbit.md", prompt: "never-prompt" } } },
      { id: "b", kind: "execute", pending: true, start: { rawInput: { CommandLine: "echo sunrise", headers: { private: "never-header" } } } },
      { id: "c", kind: "read", pending: true, start: { rawInput: { path: "docs/constellation.md" } } },
    ], changes: [
      { toolCallId: "private-tool-c", status: "completed", rawOutput: "X-Private: never-display" },
      { toolCallId: "private-tool-b", rawOutput: { stdout: "sunrise", token: "never-token" } },
      { toolCallId: "private-tool-a", rawInput: null, content: [{ type: "content", content: { type: "text", text: "orbit report" } }] },
      { toolCallId: "private-tool-b", status: "completed", rawOutput: null },
      { toolCallId: "private-tool-a", status: "completed" },
      { toolCallId: "private-tool-a", status: "completed", rawOutput: "never-duplicate" },
    ] };
    const f = await setup({ scenario });
    const { agent, manage } = f.tools();
    const started = await agent.execute("b1", { name: "builder", prompt: "Check.", persist: true, background: true, id: "preview-1" });
    const id = started.details.jobId;
    const base = await delivered(f.service, id);
    const job = (await f.service.get(id, { subagentActivity: true }))!;
    expect(job).toMatchObject({ state: "succeeded", subagentProgress: { thoughts: [{ text: "orbit thoughts" }], toolCalls: 3, failedCalls: 0, recent: [
      { toolName: "Read", status: "complete", argsSummary: "docs/orbit.md" },
      { toolName: "Bash", status: "complete", argsSummary: "echo sunrise" },
      { toolName: "Read", status: "complete", argsSummary: "docs/constellation.md" },
    ] } });
    expect(JSON.stringify([base, await f.service.list(), f.surfaceUpdate.mock.calls])).not.toMatch(/docs\/orbit|resultPreview|orbit report|orbit thoughts/u);
    expect(JSON.stringify(job)).not.toMatch(/never-|secret-path|private-tool/u);
    const resumed = await manage.execute("b2", { id: "preview-1", message: "Continue." });
    expect(resumed.details.subagent.status).toBe("ok");
    expect(f.events.filter((event) => event.phase === "completed")).toHaveLength(3);
    const web = await operatorStream(f.events);
    expect(JSON.stringify(web)).toContain("orbit report");
    const inputOnly = web.find((event) => event.arguments === "docs/constellation.md");
    expect(inputOnly).toMatchObject({ type: "tool_call_completed", isError: false });
    expect(inputOnly).not.toHaveProperty("content");
    expect(JSON.stringify([started, resumed, f.events, f.wake.mock.calls, await f.store.get(id), await f.instances.get("preview-1")]))
      .not.toMatch(/orbit|sunrise|constellation|never-|secret-path|private-tool/u);
    // The operator projection is intentionally not a valid durable v1 job.
    if (job.kind !== "internal" || !job.subagentProgress) throw new Error("missing progress");
    const projected = job.subagentProgress;
    expect(projected.recent[0]?.resultPreview).toBe("orbit report");
    await expect(f.store.mutate((records) => { records.get(id)!.subagentProgress = projected; })).rejects.toThrow();
  });

  it("runs detached in the same job lifecycle with an Antigravity CLI label, progress, usage and owned process", async () => {
    const f = await setup({ scenario: { steps: [{ id: "a", kind: "edit" }] } });
    const { agent } = f.tools();
    const started = await agent.execute("b1", { name: "builder", prompt: "Background work.", persist: true, background: true, id: "bg-1", description: "external · fresh session" });
    const job = await delivered(f.service, started.details.jobId);
    expect(job.state).toBe("succeeded");
    if (job.kind !== "internal") throw new Error("expected internal job");
    expect(job.subagentProgress?.roleTurn).toMatchObject({ alias: "gemini-2-5-flash", source: "antigravity-cli", fresh: true });
    expect(job.subagentProgress).toMatchObject({ profile: "builder", runner: "antigravity-cli", pricedAs: "google:gemini-2.5-flash", toolCalls: 1,
      usage: { input: 1000, output: 300, cacheRead: 400, cacheWrite: 0, reasoning: 200 }, route: { requested: { model: "gemini-2.5-flash", effort: "high" } } });
    expect(job.subagentProgress?.costUsd).toBeGreaterThan(0);
    expect(job.subagentProgress?.recent[0]).toEqual(expect.objectContaining({ toolName: "Edit", status: "complete" }));
    expect(job.subagentProgress?.recent[0]).not.toHaveProperty("argsSummary");
    expect((await f.calls())[0].envKeys).not.toContain("GEMINI_API_KEY");
  }, 30_000);

  it("counts each cancelled tool and the final prompt usage once without retaining a cancelled child", async () => {
    const f = await setup({ scenario: { delayMs: 20_000, promptSteps: [
      { id: "done", kind: "read" }, { id: "a", kind: "edit", pending: true, start: { rawInput: { path: "never-before.md" } } },
      { id: "b", kind: "execute", pending: true, start: { rawOutput: "never-output" } },
    ], changes: [{ toolCallId: "private-tool-a", status: "completed", rawOutput: "never-after" }] } });
    const abort = new AbortController();
    const pending = f.tools().agent.execute("cancel", { name: "builder", prompt: "Start.", persist: true, id: "stopped" }, abort.signal);
    await vi.waitFor(() => expect(f.events.filter((event) => event.phase === "started")).toHaveLength(3), { timeout: 5000 });
    abort.abort();
    await expect(pending).rejects.toThrow("tool execution aborted");
    expect(f.events.filter((event) => event.phase === "completed")).toMatchObject([
      { name: "builder▸Read", isError: false },
      { name: "builder▸Edit", isError: true, content: "Tool progress cancelled; effects unknown." },
      { name: "builder▸Activity", isError: true, content: "Tool progress cancelled; effects unknown." },
    ]);
    expect(f.events.filter((event) => event.phase === "agent_completed")).toMatchObject([
      { content: "cancelled · 3 tool calls", subagent: { usage: { input: 1000, output: 300, cacheRead: 400 } } },
    ]);
    expect(JSON.stringify(await operatorStream(f.events))).not.toMatch(/never-|effects unknown|"content"|"arguments"/u);
    expect(await f.instances.get("stopped")).toMatchObject({ recovery: { continuity: "unknown" }, usage: { input: 1000, output: 300, cacheRead: 400 } });
  });

  it("stops a detached Antigravity turn through the owned process group and keeps steering unsupported", async () => {
    const f = await setup({ scenario: { delayMs: 20_000 } });
    const { agent, manage } = f.tools();
    const started = await agent.execute("s1", { name: "builder", prompt: "Long.", persist: true, background: true, id: "stop-1" });
    await vi.waitFor(async () => expect(await f.calls()).toHaveLength(1), { timeout: 10_000 });
    const steer = await manage.execute("s2", { id: "stop-1", steer: "Fictional nudge." });
    expect(JSON.stringify(steer.details)).toMatch(/unsupported|not_applied/u);
    await manage.execute("s3", { id: "stop-1", stop: true });
    const job = await delivered(f.service, started.details.jobId);
    expect(["cancelled", "failed", "interrupted"]).toContain(job.state);
    expect((await f.instances.get("stop-1"))?.recovery?.continuity ?? "unknown").not.toBe("retained");
  }, 40_000);
});

describe("Antigravity usage evidence", () => {
  const completedOf = (f: Awaited<ReturnType<typeof setup>>) => f.events.filter((event) => event.phase === "agent_completed").at(-1);

  it("uses prompt totals once even with late duplicate updates, never charging context occupancy or adding thoughts twice", async () => {
    const turn = (input: number) => ({ inputTokens: input, outputTokens: 10, thoughtTokens: 7, cachedReadTokens: 0, cachedWriteTokens: 0, totalTokens: input + 10 });
    const f = await setup({ scenario: [{ usage: turn(200), turnUsage: turn(100) }, { usage: turn(50), resultUsage: null },
      { usage: turn(100) }, { resultUsage: null, noTurnUsage: true }] });
    const { agent, manage } = f.tools();
    await agent.execute("b1", { name: "builder", prompt: "Start.", persist: true, id: "base-1" });
    for (const [index, message] of ["B", "C", "D"].entries()) {
      const result = await manage.execute(`b${index + 2}`, { id: "base-1", message });
      expect(result.details.subagent.status).toBe("ok");
    }
    const children = f.events.filter((event) => event.phase === "agent_completed").map((event) => event.subagent);
    expect(children.map((child) => child.usage?.input)).toEqual([200, 50, 100, undefined]);
    expect(children[0].costUsd).toBeCloseTo((200 * 0.3 + 10 * 2.5) / 1_000_000, 12);
    expect(children[1]).toMatchObject({ costUsd: null, knownCostUsd: expect.any(Number) });
    expect(children[3].costUsd).toBeNull();
    const instance = (await f.instances.get("base-1"))!;
    expect(instance.usage).toMatchObject({ input: 350, output: 30, costUsd: null });
    const binding = JSON.parse(await readFile(antigravityBindingPath(instance.sessionId, instance.sessionsRoot), "utf8"));
    expect(binding.schema).toBe("mono-agent.antigravity-binding.acp.v3");
    expect(binding).not.toHaveProperty("lastUsage");
  });

  it("does not assert total cost when cached input could be included or usage is malformed", async () => {
    const f = await setup({ scenario: [{ usage: { inputTokens: 80, cachedReadTokens: 30, cachedWriteTokens: 5, outputTokens: 10, totalTokens: 90 } },
      { usage: { inputTokens: 80, outputTokens: 10, thoughtTokens: 20, totalTokens: 90 } }] });
    await f.tools().agent.execute("cache", { name: "builder", prompt: "Go." });
    expect(completedOf(f).subagent).toMatchObject({ costUsd: null, knownCostUsd: expect.any(Number), usage: { input: 45, cacheRead: 30, cacheWrite: 5, output: 10 } });
    await f.tools().agent.execute("invalid", { name: "builder", prompt: "Go." });
    expect(completedOf(f).subagent.costUsd).toBeNull();
  });

  it("prices verified Antigravity model IDs at their catalog model without operator rates", async () => {
    const f = await setup({ profile: { antigravityModel: "gemini-4-hydrogen-low", effort: undefined } });
    const result = await f.tools().agent.execute("h1", { name: "builder", prompt: "Go." });
    expect(result.details.subagent).toMatchObject({ status: "ok", pricedAs: "google:gemini-4-hydrogen" });
    expect(completedOf(f).subagent.costUsd).toBeCloseTo((1000 * 1.5 + 300 * 7.5 + 400 * 0.075) / 1_000_000, 12);
    // Only the exact verified IDs: a near miss stays unpriced.
    await f.scenario({});
    const near = await f.tools(f.rebuild({ definitions: [{ ...profile, antigravityModel: "gemini-4-hydrogen-lowest", effort: undefined }] })).agent.execute("h2", { name: "builder", prompt: "Go." });
    expect(near.details.subagent).not.toHaveProperty("pricedAs");
    expect(completedOf(f).subagent.costUsd).toBeNull();
  });

  it("refuses an unpinned CLI profile before the host can use a vendor default", async () => {
    await expect(setup({ profile: { antigravityModel: undefined, effort: undefined } })).rejects.toThrow(/pin the intended exact ID/u);
  });

  it("keeps the spend of a failed run that still reported usage", async () => {
    const f = await setup({ scenario: { stopReason: "refusal", response: "" } });
    const result = await f.tools().agent.execute("u3", { name: "builder", prompt: "Go." });
    expect(result.details.subagent.status).toBe("failed");
    expect(completedOf(f).subagent.usage).toEqual({ input: 1000, output: 300, cacheRead: 400, cacheWrite: 0 });
    expect(completedOf(f).subagent.costUsd).toBeGreaterThan(0);
  });

  it("counts reported turn usage of a run without a result as a known floor, never a total", async () => {
    const f = await setup({ scenario: { noResult: true } });
    await f.tools().agent.execute("u4", { name: "builder", prompt: "Go." });
    expect(completedOf(f).subagent.costUsd).toBeNull();
    expect(completedOf(f).subagent.knownCostUsd).toBeGreaterThan(0);
    expect(completedOf(f).subagent.usage).toEqual({ input: 1000, output: 300, cacheRead: 400, cacheWrite: 0 });
  });

  it("never prompts without successful negotiation, exact readback and a stable policy on a newer build", async () => {
    const f = await setup();
    for (const [index, scenario] of [
      { helpOnly: true }, { protocol: 2 }, { capabilities: { close: {} } }, { capabilities: { resume: {} } },
      { capabilities: { resume: true, close: {} } }, { reporting: false }, { wrong: "mode" }, { wrong: "model" }, { wrong: "thought_level" }, { lateMode: "plan" },
      { models: [{ modelId: "other" }] }, { replay: true }, { drift: { useG1Credits: false } }, { drift: { useG1Credits: true } },
    ].entries()) {
      await f.scenario({ version: "2.0.0", ...scenario });
      const result = await f.tools().agent.execute(`i${index}`, { name: "builder", prompt: "Fictional secret task." });
      expect(result.details.subagent.status, JSON.stringify(scenario)).toBe("failed");
      expect(result.content[0]!.text).toContain("before it received the task");
      expect(await f.received(1)).toBe("");
      if (index <= 5) expect((await f.rpc(1)).map((row) => row.method)).toEqual(["initialize"]);
    }
    expect(await f.calls()).toHaveLength(0);
  });
});

describe("Antigravity CLI handshake", () => {
  const request = (f: Awaited<ReturnType<typeof setup>>, abortSignal: AbortSignal) => ({
    definition: { name: "builder", description: profile.description, systemPrompt: profile.prompt, grant: f.config.subagents!.profiles[0]!.grant },
    route: { harness: "antigravity-cli", alias: "flash", model: "gemini-2.5-flash", exactId: "gemini-2.5-flash", effort: "high" } as const,
    verifyChoice: async () => {}, matchesChoicePrompt: () => true, callId: "test", callIndex: 1, depth: 1, maxTurns: 10,
    turnBudget: { phase: "main" as const, limitedBy: "turn_timeout" as const, deadlineAt: Date.now() + 30_000 }, deadlineAt: Date.now() + 30_000,
    prompt: "Fictional secret task.", cwd: f.work, abortSignal, onEvent: () => undefined,
    choiceAccess: { permitsChildFolder: (folder: string) => folder === f.work } });
  const deps = (f: Awaited<ReturnType<typeof setup>>, initTimeoutMs?: number) => ({ config: f.config, env: f.env, privateRoots: async () => [],
    ...(initTimeoutMs === undefined ? {} : { initTimeoutMs }) });

  it("requires a persistent controller and withholds a completed question if the new binding cannot be written", async () => {
    const f = await setup({ scenario: askScenario });
    const sessionsRoot = resolve(f.root, "sessions");
    const instance = { id: "sample", sessionId: "sample", sessionsRoot, incarnation: randomUUID(), turnToken: randomUUID(), turns: 0, fresh: true };
    const base = request(f, new AbortController().signal);
    const ordinary = await runAntigravityCli({ ...base, instance: { ...instance, sessionsRoot: resolve(f.root, "ordinary") } }, deps(f));
    expect(ordinary.text).toContain("permission requests declined: 1");
    expect((await f.rpc(1))[1].params.mcpServers).toEqual([]);
    await symlink(resolve(f.root, "ordinary"), sessionsRoot);
    const markAwaiting = vi.fn();
    const result = await runAntigravityCli({ ...base, instance: { ...instance, sessionId: "another" }, markAwaiting }, deps(f));
    expect((await f.rpc(2))[1].params.mcpServers).toEqual([bridgeServer()]);
    expect(result.failure?.kind).toBe("session_continuity_lost");
    expect(result.question).toBeUndefined();
    expect(markAwaiting).not.toHaveBeenCalled();
  });

  it("reports explicit ACP authentication refusal separately from absent CLI and malformed listings", async () => {
    const f = await setup({ scenario: { authenticationRequired: true } });
    expect(await discoverAntigravityModels(f.config, { blocked: false }, f.env)).toMatchObject({ status: "unavailable", reason: "not-signed-in", models: [] });
    expect(await f.calls()).toEqual([]);
  });

  it.each(["1.5.32", "1.5.33", "1.5.100", "1.10.0", "2.0.0"])("negotiates stable agy %s for discovery, prompt and exact resume", async (version) => {
    const f = await setup({ scenario: { version } });
    const { agent, manage } = f.tools();
    expect((await discoverAntigravityModels(f.config, { blocked: false }, f.env)).status).toBe("ok");
    expect((await f.rpc(1)).map((row) => row.method)).toEqual(["initialize", "session/new", "session/close"]);
    expect((await agent.execute("start", { name: "builder", prompt: "Start.", persist: true, id: "stable" })).details.subagent.status).toBe("ok");
    expect((await manage.execute("next", { id: "stable", message: "Continue." })).details.subagent.status).toBe("ok");
    expect((await f.rpc(3))[1]).toMatchObject({ method: "session/resume", params: { sessionId: "conv-0002-fictional" } });
    expect((await f.calls()).map((call) => call.resumed)).toEqual([undefined, "conv-0002-fictional"]);
    expect((await f.starts()).map((start) => start.argv)).toEqual([acpArgs, acpArgs, acpArgs]);
  });

  it("refuses older, missing, malformed, ambiguous and prerelease versions before opening a session", async () => {
    const f = await setup();
    for (const version of ["1.5.31", "1.5.9", "1.4.999", "0.99.99", undefined, null, 2, ["1.5.32"], "", " 1.5.32", "v1.5.32",
      "1.05.32", "1.5.032", "1.10", "1.5.32.0", "1.5.32 / 2.0.0", "1.5.32+build", "1.5.32-rc.1", "2.0.0-beta.2"]) {
      await f.scenario({ agentInfo: { name: "fictional", version } });
      const result = await runAntigravityCli(request(f, new AbortController().signal), deps(f));
      expect(result.failure?.message, String(version)).toContain("1.5.32 or newer");
      expect(result.delivery).toBe("not_delivered");
      expect((await f.rpc(1)).map((row) => row.method)).toEqual(["initialize"]);
    }
    expect(await f.calls()).toHaveLength(0);
  });

  it.each([{ version: "1.5.31" }, { version: "2.0.0-rc.1" }, { version: "2.0.0", reporting: false }])("rechecks compatibility on discovery and before resume: %j", async (scenario) => {
    const f = await setup({ scenario: [{}, scenario] });
    const { agent, manage } = f.tools();
    expect((await agent.execute("start", { name: "builder", prompt: "Start.", persist: true, id: "bound" })).details.subagent.status).toBe("ok");
    expect((await manage.execute("next", { id: "bound", message: "Continue." })).details.subagent.status).toBe("failed");
    expect(await discoverAntigravityModels(f.config, { blocked: false }, f.env)).toMatchObject({ status: "unavailable", reason: "invalid-output", models: [] });
    for (const call of [2, 3]) expect((await f.rpc(call)).map((row) => row.method)).toEqual(["initialize"]);
    expect(await f.calls()).toHaveLength(1);
  });

  it("stops a CLI that never completes initialization within the bound and sends it nothing", async () => {
    const f = await setup({ scenario: { noInit: true } });
    const started = Date.now();
    const result = await runAntigravityCli(request(f, new AbortController().signal), deps(f, 300));
    expect(result.failure?.message).toContain("before it received the task");
    expect(Date.now() - started).toBeLessThan(8_000);
    expect(await f.received(1)).toBe("");
  });

  it("never sends the task after a stop that arrives before init", async () => {
    const f = await setup({ scenario: { initDelayMs: 1_000 } });
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 100);
    const result = await runAntigravityCli(request(f, abort.signal), deps(f));
    expect(result.cancelled).toBe(true);
    expect(await f.received(1)).toBe("");
    // Already stopped: the gate never starts the CLI at all.
    const stopped = new AbortController(); stopped.abort();
    const before = (await f.starts()).length;
    expect((await runAntigravityCli(request(f, stopped.signal), deps(f))).cancelled).toBe(true);
    expect(await f.starts()).toHaveLength(before);
  });

  it("declines server permission requests by kind, never handling filesystem, terminal or authentication requests", async () => {
    const f = await setup();
    const run = async (scenario: Scenario) => {
      await f.scenario(scenario);
      return await runAntigravityCli(request(f, new AbortController().signal), deps(f));
    };
    const declined = await run({ serverRequest: "session/request_permission" });
    expect(declined.text).toContain("permission requests declined: 1");
    expect((await f.rpc(1)).find((item) => item.result)).toEqual({ jsonrpc: "2.0", id: 1, result: { outcome: { outcome: "selected", optionId: "decline" } } });
    for (const options of [[{ kind: "allow_always", optionId: "allow" }], [{ kind: "reject_once", optionId: "same" }, { kind: "allow_once", optionId: "same" }]]) {
      await run({ serverRequest: "session/request_permission", options });
      expect((await f.rpc(1)).find((item) => item.result).result).toEqual({ outcome: { outcome: "cancelled" } });
    }
    for (const serverRequest of ["fs/read_text_file", "terminal/create", "authenticate", "_secret_extension"]) {
      const denied = await run({ serverRequest });
      expect(denied.failure?.message).toContain("unsupported client capability");
      expect(denied.text).toBe("");
    }
  });

  it("counts declined client requests without retaining or exposing request data", async () => {
    const scenario = { serverRequest: "session/request_permission", toolCall: { toolCallId: "private-example" } };
    const f = await setup({ scenario: [{ ...scenario, requestCount: 256 }, { ...scenario, requestCount: 257 }] });
    const run = () => runAntigravityCli(request(f, new AbortController().signal), deps(f));
    expect((await run()).text).toContain("permission requests declined: 256");
    const overflow = await run();
    expect(overflow.failure?.message).toContain("257 requests observed, maximum 256 requests");
    expect(overflow.failure?.message).not.toContain("private-example");
    expect(overflow.delivery).not.toBe("not_delivered");
    expect(overflow.text).toBe("");
  });

  it("keeps listing limits strict and model overflow pre-delivery, without disclosing names", async () => {
    const models = Array.from({ length: 64 }, (_, i) => ({ modelId: `sample-${i}`, name: "  Blue  \u200B  sky " }));
    models[1]!.name = " ".repeat(1024) + "unscanned suffix";
    const f = await setup({ scenario: [{ models }, { models: [...models, { modelId: "hidden-model" }] },
      { agentInfo: { version: "1.5.32", name: "private-example".padEnd(64 * 1024, "x") } }] });
    const first = await discoverAntigravityModels(f.config, { blocked: false }, f.env);
    expect(first.models).toHaveLength(64);
    expect(first.models[0]?.label).toBe("Blue sky");
    expect(first.models[1]).toEqual({ id: "sample-1" });
    const result = await runAntigravityCli(request(f, new AbortController().signal), deps(f));
    expect(result.failure?.message).toContain("65 models observed, maximum 64 models");
    expect(result.failure?.message).not.toMatch(/hidden-model|partial/u);
    expect(result.delivery).toBe("not_delivered");
    expect(await discoverAntigravityModels(f.config, { blocked: false }, f.env)).toMatchObject({ status: "unavailable", reason: "invalid-output", models: [] });
    expect(await f.calls()).toEqual([]);
  });

  it("frames one non-command text block and refuses a slash command even before startup", async () => {
    const f = await setup();
    const base = request(f, new AbortController().signal);
    expect((await runAntigravityCli({ ...base, prompt: "  \n/quit" }, deps(f))).failure?.message).toMatch(/slash command/u);
    expect(await f.starts()).toHaveLength(0);
    const result = await runAntigravityCli({ ...base, prompt: "Examine this string:\n/quit\r\n/unknown\u2028/test" }, deps(f));
    expect(result.failure?.message).toBeUndefined();
    const [frame] = (await f.calls())[0].prompt;
    expect(frame.text).toMatch(/^Follow this delegated task/u);
    const [task, availability, ...extra] = frame.text.split("\n");
    expect(task).not.toMatch(/[\n\r\u2028]/u);
    expect(availability).toMatch(/^Parent questions: unavailable/u);
    expect(extra).toEqual([]);
    expect(frame.text).toContain("\\n/quit");
  });

  it("cancels the prompt on its own ID, drains reported usage, then closes and waits for exit", async () => {
    const f = await setup({ scenario: { delayMs: 20000 } });
    const abort = new AbortController();
    const pending = runAntigravityCli(request(f, abort.signal), deps(f));
    await vi.waitFor(async () => expect(await f.calls()).toHaveLength(1), { timeout: 5000 });
    abort.abort();
    expect(await pending).toMatchObject({ cancelled: true, metering: { tokens: { input: 1000, output: 300 } } });
    const frames = await f.rpc(1);
    expect(frames.slice(-2).map((frame) => frame.method)).toEqual(["session/cancel", "session/close"]);
    expect(frames.at(-2)).not.toHaveProperty("id");
    expect(frames.at(-2).params.sessionId).toBe(frames.at(-1).params.sessionId);
  });

  const active = { id: "live", kind: "execute", pending: true };
  const startedTool = (id: string, name: string) => ({ type: "assistant", message: { content: [{ type: "tool_use", id, name }] } });
  const cancelledTool = (id: string) => ({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id,
    is_error: true, content: "Tool progress cancelled; effects unknown." }] } });
  const interruptTool = async (scenario: Scenario) => {
    const f = await setup({ scenario: { promptSteps: [active], delayMs: 20_000, ...scenario } });
    const abort = new AbortController();
    const events: unknown[] = [];
    let atCancel: unknown[] = [];
    const result = await runAntigravityCli({ ...request(f, abort.signal), onEvent: (event) => {
      events.push(event);
      if (events.length === 1) {
        abort.abort(); // From the start event, before more updates or a reply can arrive.
        atCancel = [...events];
      }
    } }, deps(f));
    return { result, events, atCancel, frames: await f.rpc(1), bin: f.bin };
  };

  it("settles active tool progress at cancel and drains a confirmed stop without a terminal tool update", async () => {
    const { result, events, atCancel, frames, bin } = await interruptTool({ version: "1.10.0",
      turnUsage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } });
    expect(result.failure?.message).toContain("prompt was cancelled");
    expect(result).toMatchObject({ text: "", cancelled: true, delivery: "unknown",
      metering: { tokens: { input: 1000, output: 300, reasoning: 200, cacheRead: 400 } } });
    expect(result.metering?.cost.kind === "exact" ? result.metering.cost.usd : null).toBeCloseTo((1000 * 0.3 + 300 * 2.5 + 400 * 0.03) / 1_000_000, 12);
    expect(result.delivery).not.toBe("not_delivered");
    expect(atCancel).toEqual([startedTool("agy-1", "Activity"), cancelledTool("agy-1")]);
    expect(events).toEqual(atCancel);
    expect(frames.slice(-2).map((frame) => frame.method)).toEqual(["session/cancel", "session/close"]);
    expect(JSON.parse(await readFile(resolve(bin, "eof.jsonl"), "utf8"))).toEqual({ call: 1 });
  });

  it("keeps repeated cancellation, racing completions and new tool updates idempotent and answers permissions cancelled", async () => {
    const cancel = AntigravityAcp.prototype.cancel;
    const repeat = vi.spyOn(AntigravityAcp.prototype, "cancel").mockImplementationOnce(function (this: AntigravityAcp) {
      return cancel.call(this) && cancel.call(this);
    });
    try {
      const { result, events, frames } = await interruptTool({ serverRequest: "session/request_permission",
        steps: [{ ...active, pending: false }, { id: "later", kind: "edit" }, { id: "later", error: true }, { id: "last", pending: true }] });
      expect(frames.slice(-3)).toMatchObject([
        { method: "session/cancel" }, { id: 1, result: { outcome: { outcome: "cancelled" } } }, { method: "session/close" },
      ]);
      expect(frames.filter((frame) => frame.method === "session/cancel")).toHaveLength(1);
      expect(events).toEqual([
        startedTool("agy-1", "Activity"), cancelledTool("agy-1"),
        startedTool("agy-2", "Edit"), cancelledTool("agy-2"),
        startedTool("agy-3", "Activity"), cancelledTool("agy-3"),
      ]);
      expect(result.failure?.message).toContain("prompt was cancelled");
      expect(result).toMatchObject({ text: "", cancelled: true, delivery: "unknown" });
    } finally { repeat.mockRestore(); }
  });

  it.each(["end_turn", "cancelled"])("does not waive unresolved work for an unsolicited %s", async (stopReason) => {
    const f = await setup({ scenario: { promptSteps: [active], stopReason } });
    const result = await runAntigravityCli({ ...request(f, new AbortController().signal) }, deps(f));
    expect(result.failure?.message).toContain("tool work unresolved");
    expect(result).toMatchObject({ text: "", delivery: "unknown" });
    expect((await f.rpc(1)).at(-1).method).toBe("session/prompt");
  });

  it("does not mistake local cancellation for a terminal tool update or end_turn for cancellation confirmation", async () => {
    const unresolved = await interruptTool({ stopReason: "end_turn" });
    expect(unresolved.result.failure?.message).toContain("tool work unresolved");
    expect(unresolved.frames.at(-1).method).toBe("session/cancel");
    const raced = await interruptTool({ stopReason: "end_turn", steps: [{ ...active, pending: false }] });
    expect(raced.result.failure?.message).toContain("did not confirm cancellation");
    for (const { result, events } of [unresolved, raced]) {
      expect(result).toMatchObject({ text: "", cancelled: true, metering: { tokens: { input: 1000 } }, delivery: "unknown" });
      expect(events).toEqual([startedTool("agy-1", "Activity"), cancelledTool("agy-1")]);
    }
  });

  it("keeps the hard abort and unknown delivery when cancellation goes unanswered, and requires a confirmed close", async () => {
    const silent = await interruptTool({ ignoreCancel: true });
    expect(silent.frames.at(-1).method).toBe("session/cancel");
    expect(silent.result.metering?.cost.kind === "exact" ? silent.result.metering.cost.usd : null).toBeNull();
    const foreign = await interruptTool({ resultConversationId: "conv-9999-other" });
    expect(foreign.result.failure?.message).toContain("different conversation");
    expect(foreign.result.metering?.cost.kind === "exact" ? foreign.result.metering.cost.usd : null).toBeNull();
    expect(foreign.frames.at(-1).method).toBe("session/cancel");
    const unclosed = await interruptTool({ closeError: true });
    expect(unclosed.frames.at(-1).method).toBe("session/close");
    expect(unclosed.result.failure?.message).toContain("session/close request failed");
    expect(unclosed.result.metering?.tokens?.input).toBe(1000);
    for (const { result, events } of [silent, foreign, unclosed]) {
      expect(result).toMatchObject({ text: "", cancelled: true, delivery: "unknown" });
      expect(result.delivery).not.toBe("not_delivered");
      expect(events).toEqual([startedTool("agy-1", "Activity"), cancelledTool("agy-1")]);
    }
  });

  it("hard-stops the process if a progress callback throws inside the abort listener", async () => {
    const f = await setup({ scenario: { promptSteps: [active], delayMs: 20_000 } });
    const abort = new AbortController();
    const result = await runAntigravityCli({ ...request(f, abort.signal), onEvent: () => {
      if (abort.signal.aborted) throw new Error("fictional progress error");
      abort.abort();
    } }, deps(f));
    expect(result).toMatchObject({ text: "", cancelled: true, failure: { message: "Antigravity CLI: ACP cancellation failed." } });
    expect(result.delivery).not.toBe("not_delivered");
  });

  it("rejects unsafe settings and file aliases before task or discovery, without echoing content or changing the file", async () => {
    const f = await setup();
    const run = () => runAntigravityCli(request(f, new AbortController().signal), deps(f));
    for (const source of ["{", "[]", '{"useG1Credits":true,"useG1Cre\\u0064its":false}', '{"useg1credits":true}',
      '{"useG1Credits":true}', '{"useG1Credits":null}', '{"modelProvider":"gemini"}', '{"allowNonWorkspaceAccess":true}',
      '{"permissions":{"allow":["unsandboxed(*)"]}}', '{"permissions":{"deny":"fictional-private"}}',
      '{"toolPermission":"always-proceed"}', '{"toolPermission":"proceed-in-sandbox"}', '{"other":"fictional-private"}', " ".repeat(131073)]) {
      await writeFile(f.settings, source);
      const refused = await run();
      expect(refused.failure?.message).toContain("Antigravity CLI");
      expect(JSON.stringify(refused)).not.toMatch(/fictional-private|\.gemini/u);
      expect(await readFile(f.settings, "utf8")).toBe(source);
      expect((await discoverAntigravityModels(f.config, { blocked: false }, f.env)).status).toBe("unavailable");
    }
    await rm(f.settings);
    expect((await run()).failure?.message).toContain("settings.json");
    const target = resolve(f.root, "alias.json");
    await writeFile(target, "{}");
    await symlink(target, f.settings);
    expect((await run()).failure?.message).toContain("settings.json");
    expect(await f.starts()).toHaveLength(0);
  });

  it("does not mistake malformed frames, duplicate replies, mode drift, failed close or late activity for a certified answer", async () => {
    const f = await setup();
    for (const scenario of [{ duplicate: true }, { closeError: true }, { lateWork: true }, { driftDuringTurn: true }, { rpcError: -32603 },
      { raw: ['{"jsonrpc":"2.0","id":6,"id":6,"result":{}}'] }, { raw: ['{"jsonrpc":"2.0","id":900,"result":{}}'] },
      { raw: ['{"jsonrpc":"2.0","id":6,"result":{},"error":{}}'] }]) {
      await f.scenario({ ...scenario, stderr: "fictional hidden stderr" });
      const result = await runAntigravityCli(request(f, new AbortController().signal), deps(f));
      expect(result.failure?.message).toBeTruthy();
      expect(result.text).toBe("");
      expect(JSON.stringify(result)).not.toMatch(/fictional hidden|Fictional answer/u);
    }
  });

  it.each([-32000, -32603])("keeps failed resume %i unproven, without replacement or history replay, and refuses a legacy binding", async (resumeError) => {
    const f = await setup({ scenario: [{}, { resumeError }, {}] });
    const { agent, manage } = f.tools();
    await agent.execute("start", { name: "builder", prompt: "Start.", id: "stale", persist: true });
    const stale = await manage.execute("next", { id: "stale", message: "Continue." });
    expect(stale.content[0]!.text).not.toContain("session_continuity_lost");
    expect(stale.content[0]!.text).toContain(resumeError === -32000 ? "authentication required" : "session/resume request failed");
    expect(await f.instances.get("stale")).toMatchObject({ turns: 1, status: "idle" });
    expect((await f.instances.get("stale"))?.recovery).toBeUndefined(); // No arm, task or mutation.
    expect((await f.rpc(2)).map((row) => row.method)).toEqual(["initialize", "session/resume"]);
    await agent.execute("older", { name: "builder", prompt: "Start.", id: "older", persist: true });
    const record = (await f.instances.get("older"))!;
    const path = antigravityBindingPath(record.sessionId, record.sessionsRoot);
    await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, "utf8")), schema: "mono-agent.antigravity-binding.v1" }));
    const incompatible = await manage.execute("refuse", { id: "older", message: "Continue." });
    expect(incompatible.content[0]!.text).toMatch(/incompatible Antigravity CLI binding/u);
    expect(await f.starts()).toHaveLength(3);
    expect(await f.calls()).toHaveLength(2);
  });

  it("supports strict policy and multibyte response text split across chunks without leaking the wire", async () => {
    const f = await setup({ scenario: { fragment: true } });
    await writeFile(f.settings, JSON.stringify({ useG1Credits: false, toolPermission: "strict", allowNonWorkspaceAccess: false }));
    expect(await runAntigravityCli(request(f, new AbortController().signal), deps(f))).toMatchObject({ text: "☀", metering: { tokens: { output: 300 } } });
  });

  it("refuses sandbox-hidden saved rules and protected settings even with a readable parent", async () => {
    const f = await setup();
    const base = request(f, new AbortController().signal);
    const hidden = createSandboxPolicy({ root: f.work });
    for (const sandboxPolicy of [hidden, { ...hidden, readableRoots: [f.root], protectedRoots: [f.settings] }]) {
      expect((await runAntigravityCli({ ...base, sandboxPolicy, choiceAccess: { ...base.choiceAccess, sandboxPolicy } }, deps(f))).failure?.message).toContain("cannot verify access");
      expect((await discoverAntigravityModels(f.config, { blocked: false, policy: sandboxPolicy }, f.env)).status).toBe("unavailable");
    }
    expect(await f.starts()).toHaveLength(0);
  });

  it("bounds an unanswered close without losing measured prompt spend or certifying the answer", async () => {
    const f = await setup({ scenario: { noClose: true } });
    const result = await runAntigravityCli({ ...request(f, new AbortController().signal), deadlineAt: Date.now() + 10_000 }, deps(f, 1500));
    expect(result.failure?.message).toContain("session close timed out");
    expect(result.text).toBe("");
    expect(result.metering?.tokens?.input).toBe(1000);
    expect((await f.rpc(1)).at(-1).method).toBe("session/close");
  });

  it("distinguishes permission denial from a user stop and never returns an ambiguous option ID", async () => {
    const f = await setup({ scenario: { serverRequest: "session/request_permission", options: [{ kind: "reject_once", optionId: "\n" }], stopReason: "cancelled" } });
    const outcome = await runAntigravityCli(request(f, new AbortController().signal), deps(f));
    expect(outcome.cancelled).toBeUndefined();
    expect(outcome.failure?.message).toContain("denied permission");
    expect((await f.rpc(1)).find((item) => item.result).result).toEqual({ outcome: { outcome: "cancelled" } });
  });

  it("never releases a changed sandbox cwd, and needs positive quiescence to report no delivery", async () => {
    const f = await setup();
    const base = request(f, new AbortController().signal);
    const engine = { id: "srt", isAvailable: async () => true,
      prepareCommand: async (spec: { command: string; args?: readonly string[]; env?: Record<string, string> }) =>
        ({ ...spec, args: spec.args ?? [], cwd: f.root, sandboxed: true }) };
    const policy = createSandboxPolicy({ root: f.work, readableRoots: [f.root] });
    expect((await runAntigravityCli({ ...base, sandboxPolicy: policy, sandboxEngine: engine,
      choiceAccess: { ...base.choiceAccess, sandboxPolicy: policy, sandboxEngine: engine as never } }, deps(f))).failure?.message).toContain("approved folder");
    expect((await discoverAntigravityModels(f.config, { blocked: false, policy, engine: engine as never }, f.env)).status).toBe("unavailable");
    for (const proven of [true, false]) {
      const stop = new AbortController();
      const result = await runAntigravityCli({ ...base, abortSignal: stop.signal, ownedForegroundProcesses: { forAttempt: () => ({ run: async (input) => {
        stop.abort(); if (proven) input.onQuiesced?.(); throw new Error("revoked");
      } }) } }, deps(f));
      expect(result.cancelled).toBe(true);
      expect(result.delivery).toBe(proven ? "not_delivered" : "unknown");
      expect(result.failure?.message?.includes("ownership")).toBe(!proven);
    }
    expect(await f.starts()).toHaveLength(0);
  });

  it("refuses a sandbox runner that puts the CLI in a process group it cannot stop, before anything runs", async () => {
    const f = await setup();
    const cleanup = vi.fn(async () => undefined);
    const engine = { id: "srt", isAvailable: async () => true,
      prepareCommand: async (spec: { command: string; args?: readonly string[]; cwd?: string; env?: Record<string, string> }) =>
        ({ ...spec, args: spec.args ?? [], cwd: spec.cwd ?? f.work, sandboxed: true, separateProcessGroup: true as const, cleanup }) };
    const base = request(f, new AbortController().signal);
    const sandboxPolicy = createSandboxPolicy({ root: f.work, readableRoots: [f.root] });
    const result = await runAntigravityCli({ ...base, sandboxPolicy, sandboxEngine: engine,
      choiceAccess: { ...base.choiceAccess, sandboxPolicy, sandboxEngine: engine as never } }, deps(f));
    expect(result.failure?.message).toContain("same HOME and process group; nothing ran");
    expect(cleanup).toHaveBeenCalledOnce();
    expect(await f.starts()).toHaveLength(0);
  });
});

describe("Antigravity CLI model choices, per-call route and modes", () => {
  const H = (effort: string) => ({ name: `hydrogen-${effort}`, model: "@antigravity-cli", antigravityModel: `gemini-4-hydrogen-${effort}` });
  const models = [{ name: "fable", model: "google:gemini-2.5-pro" }, { ...H("low"), label: "Gemini 4 Hydrogen (low)" }, H("medium"),
    { name: "example", model: "@antigravity-cli", antigravityModel: "gemini-2.5-flash" }];
  const chooser = { name: "builder", description: "Implements a fictional change.", prompt: "You are Morgan's fictional builder.", model: "@antigravity-cli", antigravityDefault: "hydrogen-low" };
  const narrow = { name: "narrow", description: "Fictional narrow helper.", prompt: "Help narrowly.", model: "@antigravity-cli", antigravityChoices: ["hydrogen-medium", "example"], antigravityDefault: "example" };
  const native = { name: "native", description: "Built-in helper.", prompt: "Help." };
  const hydrogen = (input: number, output: number, cacheRead: number) => (input * 1.5 + output * 7.5 + cacheRead * 0.075) / 1_000_000;

  it("picks the profile default, or an approved model and effort per call, and prices only the model that ran", async () => {
    const f = await setup();
    const { agent } = f.tools(f.rebuild({ models, definitions: [chooser, narrow, native] }));
    const omitted = await agent.execute("m1", { name: "builder", prompt: "Go." });
    expect(omitted.details.subagent).toMatchObject({ status: "ok", pricedAs: "google:gemini-4-hydrogen", requested: { model: "gemini-4-hydrogen", effort: "low" } });
    expect(f.events.filter((event) => event.phase === "agent_completed").at(-1).subagent.costUsd).toBeCloseTo(hydrogen(1000, 300, 400), 12);
    const picked = await agent.execute("m2", { name: "builder", prompt: "Go.", model: "example", effort: "high" });
    expect(picked.details.subagent).toMatchObject({ status: "ok", pricedAs: "google:gemini-2.5-flash", requested: { model: "gemini-2.5-flash", effort: "high" } });
    // Changing only the effort of a model whose ID names its effort selects its approved sibling.
    const effortOnly = await agent.execute("m3", { name: "builder", prompt: "Go.", effort: "medium" });
    expect(effortOnly.details.subagent.requested).toEqual({ model: "gemini-4-hydrogen", effort: "medium" });
    const narrowDefault = await agent.execute("m4", { name: "narrow", prompt: "Go." });
    expect(narrowDefault.details.subagent.requested).toEqual({ model: "gemini-2.5-flash" });
    const calls = await f.calls();
    expect(calls.map((call) => [call.model, call.effort])).toEqual([
      ["gemini-4-hydrogen-low", "low"], ["gemini-2.5-flash", "high"], ["gemini-4-hydrogen-medium", "medium"], ["gemini-2.5-flash", "medium"]]);
    // Nothing unapproved, conflicting or crossing over is sent, and nothing starts.
    const started = (await f.starts()).length;
    await expect(agent.execute("x1", { name: "builder", prompt: "Go.", effort: "high" })).rejects.toThrow(/effort is not approved/u);
    await expect(agent.execute("x2", { name: "builder", prompt: "Go.", model: "hydrogen-low", effort: "medium" })).rejects.toThrow(/effort is not approved/u);
    await expect(agent.execute("x3", { name: "narrow", prompt: "Go.", model: "hydrogen-low" })).rejects.toThrow(/does not approve/u);
    await expect(agent.execute("x4", { name: "builder", prompt: "Go.", model: "fable" })).rejects.toThrow(/does not approve/u);
    await expect(agent.execute("x5", { name: "native", prompt: "Go.", model: "example" })).rejects.toThrow(/does not approve/u);
    await expect(agent.execute("x6", { name: "builder", prompt: "Go.", model: "unknown-choice" })).rejects.toThrow(/unknown model/u);
    expect(await f.starts()).toHaveLength(started);
    // The tool tells the parent what it may choose.
    expect(agent.description).toContain("default hydrogen-low");
    expect(agent.parameters.properties.model!.enum).toEqual(["example", "fable", "hydrogen-low", "hydrogen-medium"]);
  });

  it("offers a model listed at several efforts as one choice, with each profile's own default effort and separate per-call effort", async () => {
    const f = await setup();
    const listed = { low: "gemini-4-hydrogen-low", medium: "gemini-4-hydrogen-medium", high: "gemini-4-hydrogen-high" };
    const family = { name: "hydrogen", model: "@antigravity-cli", antigravityModel: "gemini-4-hydrogen", antigravityEfforts: listed, label: "Gemini 4 Hydrogen" };
    const grouped = [{ name: "fable", model: "google:gemini-2.5-pro" }, family, { name: "example", model: "@antigravity-cli", antigravityModel: "gemini-2.5-flash" }];
    // Two profiles share the one saved model at different default efforts.
    const quick = { ...chooser, name: "quick", antigravityDefault: "hydrogen", effort: "low" };
    const deep = { ...chooser, name: "deep", antigravityDefault: "hydrogen", effort: "high" };
    const { agent, manage } = f.tools(f.rebuild({ models: grouped, definitions: [quick, deep] }));
    expect(agent.description).toContain("hydrogen [antigravity-cli] (efforts low/medium/high)");
    expect(agent.description).toContain("default hydrogen/high");
    expect(agent.parameters.properties.model!.enum).toEqual(["example", "fable", "hydrogen"]);
    const q = await agent.execute("g1", { name: "quick", prompt: "Go." });
    const d = await agent.execute("g2", { name: "deep", prompt: "Go." });
    expect([q.details.subagent.requested, d.details.subagent.requested]).toEqual([{ model: "gemini-4-hydrogen", effort: "low" }, { model: "gemini-4-hydrogen", effort: "high" }]);
    expect(q.details.subagent.pricedAs).toBe("google:gemini-4-hydrogen");
    // Per call: the effort alone, or the model with its effort; naming the model alone keeps the profile's own default.
    await agent.execute("g3", { name: "quick", prompt: "Go.", effort: "medium" });
    await agent.execute("g4", { name: "deep", prompt: "Go.", model: "hydrogen" });
    await agent.execute("g5", { name: "deep", prompt: "Go.", model: "hydrogen", effort: "low" });
    const started = (await f.starts()).length;
    await expect(agent.execute("x1", { name: "quick", prompt: "Go.", model: "hydrogen", effort: "xhigh" })).rejects.toThrow(/effort is not approved/u);
    await expect(agent.execute("x2", { name: "quick", prompt: "Go.", effort: "xhigh" })).rejects.toThrow(/effort is not approved/u);
    expect(await f.starts()).toHaveLength(started);
    // A persistent child: effort only, another model at the profile's default (never the previous effort), back at that default, then effort only again.
    await agent.execute("g6", { name: "deep", prompt: "Start.", persist: true, id: "family-1" });
    for (const [id, route] of [["g7", { effort: "low" }], ["g8", { model: "example" }], ["g9", { model: "hydrogen" }], ["g10", { effort: "medium" }]] as const) {
      await manage.execute(id, { id: "family-1", message: "Continue.", ...route });
    }
    const calls = (await f.calls()).map((call) => [call.model, call.effort, call.resumed]);
    expect(calls.slice(0, 5)).toEqual([["gemini-4-hydrogen-low", "low", undefined], ["gemini-4-hydrogen-high", "high", undefined], ["gemini-4-hydrogen-medium", "medium", undefined],
      ["gemini-4-hydrogen-high", "high", undefined], ["gemini-4-hydrogen-low", "low", undefined]]);
    const conversation = calls[6]![2];
    expect(calls.slice(5)).toEqual([["gemini-4-hydrogen-high", "high", undefined], ["gemini-4-hydrogen-low", "low", conversation], ["gemini-2.5-flash", "high", conversation],
      ["gemini-4-hydrogen-high", "high", conversation], ["gemini-4-hydrogen-medium", "medium", conversation]]);
    expect((await f.instances.get("family-1"))?.choiceRoute).toMatchObject({ effort: "medium", exactId: "gemini-4-hydrogen-medium" });
    // A changed active mapping cannot authorize reuse of earlier context.
    const { medium: _medium, ...narrower } = listed;
    const narrowed = f.tools(f.rebuild({ models: grouped.map((choice) => choice === family ? { ...family, antigravityEfforts: narrower } : choice), definitions: [quick, deep] }));
    const before = (await f.starts()).length;
    await expect(narrowed.manage.execute("g11", { id: "family-1", message: "Continue." })).rejects.toThrow(/grant changed/u);
    expect(await f.starts()).toHaveLength(before);
    await expect(narrowed.manage.execute("g12", { id: "family-1", message: "Continue lower.", effort: "low" })).rejects.toThrow(/grant changed/u);
    expect(await f.starts()).toHaveLength(before);
  }, 30_000);

  it("keeps a follow-up on its own model listed at several efforts: no fallback or effort-only export from a revoked mapping", async () => {
    const f = await setup();
    const hydrogenEfforts = { low: "gemini-4-hydrogen-low", medium: "gemini-4-hydrogen-medium", high: "gemini-4-hydrogen-high", xhigh: "gemini-4-hydrogen-xhigh" };
    // A fictional model whose IDs aren't a verified family: only its saved mapping says which ID runs which effort.
    const novaEfforts = { low: "example-nova-low", medium: "example-nova-medium", high: "example-nova-high" };
    const hydrogen = { name: "hydrogen", model: "@antigravity-cli", antigravityModel: "gemini-4-hydrogen", antigravityEfforts: hydrogenEfforts };
    const nova = { name: "nova", model: "@antigravity-cli", antigravityModel: "example-nova", antigravityEfforts: novaEfforts, label: "Example Nova" };
    const mapper = { ...chooser, name: "mapper", antigravityDefault: "hydrogen", effort: "xhigh" };
    const { agent, manage } = f.tools(f.rebuild({ models: [hydrogen, nova], definitions: [mapper] }));
    // Nova doesn't support the profile's xhigh, so it starts at its lowest.
    await agent.execute("n1", { name: "mapper", prompt: "Start.", persist: true, id: "nova-1", model: "nova" });
    await manage.execute("n2", { id: "nova-1", message: "Harder.", effort: "medium" });
    // A real model change takes the profile's default where supported, else the lowest; never the effort just used.
    await manage.execute("n3", { id: "nova-1", message: "Other model.", model: "hydrogen" });
    await manage.execute("n4", { id: "nova-1", message: "Back.", model: "nova" });
    // The same model named again keeps its effort.
    await manage.execute("n5", { id: "nova-1", message: "Harder again.", effort: "medium" });
    const same = await manage.execute("n6", { id: "nova-1", message: "Same model.", model: "nova" });
    expect(same.details.subagent.requested).toEqual({ model: "example-nova", effort: "medium" });
    expect((await f.calls()).map((call) => [call.model, call.effort])).toEqual([["example-nova-low", "low"], ["example-nova-medium", "medium"],
      ["gemini-4-hydrogen-xhigh", "xhigh"], ["example-nova-low", "low"], ["example-nova-medium", "medium"], ["example-nova-medium", "medium"]]);
    // Medium is no longer listed for nova. Naming the same model, or nothing, fails instead of falling back to another effort.
    const { medium: _medium, ...narrower } = novaEfforts;
    const narrowed = f.tools(f.rebuild({ models: [hydrogen, { ...nova, antigravityEfforts: narrower }], definitions: [mapper] }));
    const before = (await f.starts()).length;
    const kept = (await f.instances.get("nova-1"))?.definition;
    await expect(narrowed.manage.execute("n7", { id: "nova-1", message: "Same model.", model: "nova" })).rejects.toThrow(/grant changed/u);
    await expect(narrowed.manage.execute("n8", { id: "nova-1", message: "Continue." })).rejects.toThrow(/grant changed/u);
    expect(await f.starts()).toHaveLength(before);
    expect((await f.instances.get("nova-1"))?.definition).toEqual(kept);
    // A changed active approval cannot export earlier context, even to another effort on the same alias.
    await expect(narrowed.manage.execute("n9", { id: "nova-1", message: "Lower.", effort: "low" })).rejects.toThrow(/grant changed/u);
    expect(await f.starts()).toHaveLength(before);
  }, 30_000);

  it("keeps the exact conversation while a follow-up changes model or effort, persists the route and refuses a revoked one", async () => {
    const f = await setup();
    const subagents = f.rebuild({ models, definitions: [chooser, native] });
    const { agent, manage } = f.tools(subagents);
    await agent.execute("p1", { name: "builder", prompt: "Start.", persist: true, id: "route-1" });
    const raised = await manage.execute("p2", { id: "route-1", message: "Continue harder.", effort: "medium" });
    expect(raised.details.subagent.requested).toEqual({ model: "gemini-4-hydrogen", effort: "medium" });
    // Omitted on the next follow-up: the instance's last route, not the profile default.
    const kept = await manage.execute("p3", { id: "route-1", message: "And again." });
    expect(kept.details.subagent.requested).toEqual({ model: "gemini-4-hydrogen", effort: "medium" });
    const switched = await manage.execute("p4", { id: "route-1", message: "Other model.", model: "example" });
    expect(switched.details.subagent.requested).toEqual({ model: "gemini-2.5-flash" });
    // The medium effort stays with the medium model: neither the stored route nor the next turn carries it over.
    expect((await f.instances.get("route-1"))?.definition).not.toHaveProperty("effort");
    const after = await manage.execute("p4b", { id: "route-1", message: "Still the other model." });
    expect(after.details.subagent.requested).toEqual({ model: "gemini-2.5-flash" });
    const calls = await f.calls();
    expect(calls.map((call) => call.resumed)).toEqual([undefined, ...Array(4).fill("conv-0001-fictional")]);
    expect(calls.map((call) => [call.model, call.effort])).toEqual([["gemini-4-hydrogen-low", "low"], ["gemini-4-hydrogen-medium", "medium"],
      ["gemini-4-hydrogen-medium", "medium"], ["gemini-2.5-flash", "medium"], ["gemini-2.5-flash", "medium"]]);
    expect((await f.instances.get("route-1"))?.choiceRoute).toMatchObject({ exactId: "gemini-2.5-flash", harness: "antigravity-cli" });
    // Each turn is priced at its own model's rates; the earlier turns keep theirs.
    const costs = f.events.filter((event) => event.phase === "agent_completed").map((event) => event.subagent.costUsd);
    expect(costs[1]).toBeCloseTo(hydrogen(1000, 300, 400), 12);
    expect(costs[3]).toBeCloseTo((1000 * 0.3 + 300 * 2.5 + 400 * 0.03) / 1_000_000, 12);
    expect(costs[4]).toBeCloseTo(costs[3], 12);
    expect((await f.instances.get("route-1"))?.usage.costUsd).toBeCloseTo(costs.reduce((sum: number, cost: number) => sum + cost, 0), 12);
    await expect(manage.execute("p5", { id: "route-1", message: "Built-in?", model: "fable" })).rejects.toThrow(/does not approve/u);
    // Revoked by the operator: the selected model is no longer approved, so nothing runs.
    const revoked = f.tools(f.rebuild({ models: models.filter((choice) => choice.name !== "example"), definitions: [chooser, native] }));
    const started = (await f.starts()).length;
    await expect(revoked.manage.execute("p6", { id: "route-1", message: "Continue." })).rejects.toThrow(/grant changed/u);
    expect(await f.starts()).toHaveLength(started);
    expect((await f.instances.get("route-1"))?.choiceRoute?.model).toBe("gemini-2.5-flash");
  });

  it("refuses a follow-up whose choice names now map to other models, before anything is admitted, and prices automatically", async () => {
    const f = await setup();
    const { agent, manage } = f.tools(f.rebuild({ models, definitions: [chooser] }));
    await agent.execute("s1", { name: "builder", prompt: "Start.", persist: true, id: "swap-1", model: "example" });
    // Each turn is priced automatically from the exact model that ran.
    const next = await f.tools(f.rebuild({ models, definitions: [chooser] })).manage.execute("s2", { id: "swap-1", message: "Continue." });
    expect(next.details.subagent).toMatchObject({ status: "ok", pricedAs: "google:gemini-2.5-flash" });
    // Two approved names swap their IDs: neither the old name nor the bound model may run under the new mapping.
    const swapped = models.map((choice) => choice.name === "example" ? { ...choice, antigravityModel: "gemini-4-hydrogen-medium" }
      : choice.name === "hydrogen-medium" ? { ...choice, antigravityModel: "gemini-2.5-flash" } : choice);
    const later = f.tools(f.rebuild({ models: swapped, definitions: [chooser] }));
    const started = (await f.starts()).length;
    const before = (await f.instances.get("swap-1"))!;
    await expect(later.manage.execute("s3", { id: "swap-1", message: "Use it.", model: "example" })).rejects.toThrow(/grant changed/u);
    await expect(later.manage.execute("s4", { id: "swap-1", message: "Use the other.", model: "hydrogen-medium" })).rejects.toThrow(/grant changed/u);
    await expect(later.manage.execute("s5", { id: "swap-1", message: "Keep going." })).rejects.toThrow(/grant changed/u);
    expect(await f.starts()).toHaveLength(started);
    expect(await f.instances.get("swap-1")).toMatchObject({ status: "idle", turns: before.turns, definition: before.definition });
    void manage;
  });

  it("runs a detached follow-up on its newly chosen model and reports that route and price on the job", async () => {
    const f = await setup();
    const { agent, manage } = f.tools(f.rebuild({ models, definitions: [chooser] }));
    await agent.execute("d1", { name: "builder", prompt: "Start.", persist: true, id: "route-bg" });
    const started = await manage.execute("d2", { id: "route-bg", message: "Background.", background: true, effort: "medium" });
    const job = await delivered(f.service, started.details.jobId);
    expect(job.state).toBe("succeeded");
    if (job.kind !== "internal") throw new Error("expected internal job");
    expect(job.subagentProgress).toMatchObject({ runner: "antigravity-cli", pricedAs: "google:gemini-4-hydrogen",
      route: { requested: { model: "gemini-4-hydrogen", effort: "medium" } } });
    expect(job.subagentProgress?.costUsd).toBeCloseTo(hydrogen(1000, 300, 400), 12);
    expect((await f.instances.get("route-bg"))?.choiceRoute).toMatchObject({ exactId: "gemini-4-hydrogen-medium" });
  }, 30_000);

  it("gives back the previous model and effort when a detached switch is cancelled before Antigravity starts", async () => {
    const f = await setup();
    const subagents = f.rebuild({ models, definitions: [chooser] });
    await f.tools(subagents).agent.execute("r1", { name: "builder", prompt: "Start.", persist: true, id: "rollback-1" });
    const before = (await f.instances.get("rollback-1"))!;
    expect(before.choiceRoute).toMatchObject({ effort: "low", exactId: "gemini-4-hydrogen-low" });
    let release!: () => void; const gate = new Promise<void>((resolve) => { release = resolve; });
    let began!: () => void; const begun = new Promise<void>((resolve) => { began = resolve; });
    const gated = { ...f.instances, begin: async (...args: Parameters<typeof f.instances.begin>) => {
      const result = await f.instances.begin(...args); began(); await gate; return result;
    } };
    const started = (await f.starts()).length;
    const receipt = await f.tools(subagents, gated).manage.execute("r2", { id: "rollback-1", message: "Switch.", background: true, model: "example" });
    await begun;
    // Admitted on the new route, not yet started.
    expect(await f.instances.get("rollback-1")).toMatchObject({ choiceRoute: before.choiceRoute, pendingChoiceRoute: { exactId: "gemini-2.5-flash" } });
    await f.service.cancel(receipt.details.jobId);
    release();
    expect((await delivered(f.service, receipt.details.jobId)).state).toBe("cancelled");
    await vi.waitFor(async () => expect((await f.instances.get("rollback-1"))?.status).toBe("idle"), { timeout: 15_000 });
    expect(await f.starts()).toHaveLength(started);
    expect(await f.instances.get("rollback-1")).toMatchObject({ turns: before.turns, definition: before.definition });
    // The next follow-up runs on the restored route.
    await f.tools(subagents).manage.execute("r3", { id: "rollback-1", message: "Continue." });
    const last = (await f.calls()).at(-1);
    expect([last.model, last.effort]).toEqual(["gemini-4-hydrogen-low", "low"]);
  }, 40_000);

  it("requires saved deny coverage even with preapproval, and only the explicit eligible skip profile adds a flag", async () => {
    const f = await setup({ scenario: { steps: [{ id: "r", kind: "read" }, { id: "w", kind: "edit" }] } });
    const deny = ["read_file(/fictional/secrets)"];
    const run = async (id: string, mode: string, operatorDeny = deny) => {
      const tools = f.tools(f.rebuild({ antigravity: { command: f.agy, roots: [f.work], deny: operatorDeny }, definitions: [{ ...profile, antigravityMode: mode }] }));
      return await tools.agent.execute(id, { name: "builder", prompt: "Go." });
    };
    await expect(run("denied", "skip-permissions")).rejects.toThrow(/cannot honor/u);
    for (const mode of ["auto", "read-only", "accept-edits"]) {
      expect((await run(`missing-${mode}`, mode)).details.subagent.status).toBe("failed");
    }
    await writeFile(f.settings, JSON.stringify({ permissions: { allow: ["write_file(*)"], deny } }));
    expect((await run("missing-ro", "read-only")).content[0]!.text).toContain("permissions.deny");
    expect(await f.starts()).toHaveLength(0);
    await writeFile(f.settings, JSON.stringify({ permissions: { allow: ["write_file(*)"], deny: [...deny, ...readOnlyDeny] } }));
    for (const mode of ["read-only", "accept-edits", "auto"]) expect((await run(`mode-${mode}`, mode)).details.subagent.status).toBe("ok");
    expect((await run("restricted", "skip-permissions", [])).details.subagent.status).toBe("failed");
    await writeFile(f.settings, "{}");
    expect((await run("skip", "skip-permissions", [])).details.subagent.status).toBe("ok");
    const calls = await f.calls();
    expect(calls.map((item) => item.mode)).toEqual(["default", "accept-edits", "auto", "default"]);
    expect(calls.map((item) => item.argv)).toEqual([acpArgs, acpArgs, acpArgs, [...acpArgs, "--dangerously-skip-permissions"]]);
    const tools = f.events.filter((event) => event.type === "subagent_activity" && event.phase === "completed" && event.subagent.id === "mode-read-only");
    expect(tools.map((event) => [event.name, event.isError])).toEqual([["builder▸Read", false], ["builder▸Edit", true]]);
    expect(JSON.stringify(f.events)).not.toContain("secret-path");
  });
});

describe("Antigravity CLI model discovery", () => {
  it("lists the agent's own models only through a no-prompt ACP session, as untrusted rows, and reports failures as unavailable", async () => {
    const f = await setup();
    const open = { blocked: false };
    // Without a known, available boundary nothing runs.
    for (const sandbox of [undefined, { blocked: true }]) expect(await discoverAntigravityModels(f.config, sandbox, f.env)).toMatchObject({ status: "unavailable", reason: "sandbox", models: [] });
    expect(await f.starts()).toHaveLength(0);
    // The running agent's effective boundary and engine wrap the command, never the raw configured sandbox.
    const policy = { ...createSandboxPolicy({ root: f.work, readableRoots: [f.root] }), protectedRoots: [resolve(f.root, "jobs")] };
    const seen: unknown[] = [];
    const engine = { id: "fictional", isAvailable: async () => true,
      prepareCommand: async (command: { command: string; args?: readonly string[]; cwd?: string; env?: Record<string, string> }, used: unknown) => { seen.push(used); return { ...command, args: [...(command.args ?? [])], cwd: command.cwd!, sandboxed: true }; } };
    expect(await discoverAntigravityModels(f.config, { blocked: false, policy, engine: engine as never }, f.env)).toMatchObject({ status: "ok" });
    expect(seen).toEqual([policy]);
    const unwrapped = { ...engine, prepareCommand: async (command: { command: string; args?: readonly string[]; cwd?: string }) => ({ ...command, args: [...(command.args ?? [])], cwd: command.cwd!, sandboxed: false }) };
    expect(await discoverAntigravityModels(f.config, { blocked: false, policy, engine: unwrapped as never }, f.env)).toMatchObject({ status: "unavailable", reason: "sandbox" });
    await f.scenario({});
    const found = await discoverAntigravityModels(f.config, open, f.env);
    expect(found.status).toBe("ok");
    expect(found.models.slice(0, 4)).toMatchObject([{ id: "gemini-4-hydrogen-low", label: "Gemini 4 Hydrogen (low)" }, { id: "gemini-4-hydrogen-medium" }, { id: "gemini-4-hydrogen-high" }, { id: "gemini-4-hydrogen-xhigh" }]);
    const [start] = await f.starts();
    expect(start.argv).toEqual(acpArgs);
    expect((await f.rpc(1)).map((row) => row.method)).toEqual(["initialize", "session/new", "session/close"]);
    expect(await f.calls()).toEqual([]);
    expect(start.envKeys.filter((key: string) => !key.startsWith("__CF_"))).toEqual(["HOME", "NO_COLOR", "PATH", "TERM"]);
    // An empty private folder, removed afterwards; never the workspace.
    expect(start.cwd).toMatch(/mono-agent-agy-models-/u);
    await expect(readFile(resolve(start.cwd, "x")).catch((error) => error.code)).resolves.toBe("ENOENT");
    await f.scenario({ models: [{ modelId: "--model evil" }] });
    expect(await discoverAntigravityModels(f.config, open, f.env)).toMatchObject({ status: "unavailable", reason: "invalid-output", models: [] });
    await f.scenario({ exitCode: 3 });
    expect(await discoverAntigravityModels(f.config, open, f.env)).toMatchObject({ status: "unavailable", reason: "failed" });
    const missing = loadFixture({ cwd: f.root, json: { runtime: { model: "openai-codex:gpt-5.5", workspace: f.work }, context: { identityPath: "IDENTITY.md" },
      subagents: { enabled: true, antigravity: { command: "/nonexistent/fictional/agy" } } } as never });
    expect(await discoverAntigravityModels(missing, open, f.env)).toMatchObject({ status: "unavailable", reason: "not-found" });
    for (const scenario of [{ models: [{ modelId: "dup" }, { modelId: "dup" }] }, { closeError: true }, { version: "1.5.20" }]) {
      await f.scenario(scenario);
      expect((await discoverAntigravityModels(f.config, open, f.env)).status).toBe("unavailable");
    }
    expect(await f.calls()).toHaveLength(0);
  });
});

describe("Antigravity CLI instance routes in the registry", () => {
  it("persists only an approved model and its own effort, never a built-in route, and survives a reopen", async () => {
    const root = await mkdtemp(resolve(process.cwd(), "node_modules/.antigravity-routes-")); roots.push(root);
    const open = () => createSubagentInstanceRegistry({ root, retireSession: async () => {} }).open("web:fictional-thread");
    const handle = await open();
    const pin = { folder: root, device: "1", inode: "2", grant: "a".repeat(64) };
    const family = { name: "hydrogen", harness: "antigravity-cli" as const, model: "gemini-4-hydrogen",
      efforts: { low: "gemini-4-hydrogen-low", medium: "gemini-4-hydrogen-medium" } };
    const selected = { alias: family.name, harness: family.harness, model: family.model, effort: "medium" as const, exactId: family.efforts.medium };
    const start = (id: string, count: number) => {
      const grant = { default: { origin: "alias" as const, alias: family.name }, access: "auto" as const, models: [family,
        ...Array.from({ length: count - 1 }, (_, i) => ({ name: `cli-${i}`, harness: family.harness, model: `example-model-${i}` }))] };
      const definition = { name: "builder", description: "Fictional.", systemPrompt: "Build.", grant };
      return handle.create({ id, name: definition.name, systemPrompt: definition.systemPrompt, definition,
        claim: { choice: { pin, selected, requestedEffort: "medium" } } });
    };
    const record = await start("routed", 32);
    await handle.armChoice(record.id, record.activeTurn!.token, record.sessionId, "main", "remote");
    await handle.finish(record.id, { status: "ok" }, record.activeTurn!.token);
    const reopened = await open();
    const saved = (await reopened.get(record.id))!;
    expect(saved.choiceRoute).toEqual(selected);
    const expected = { incarnation: saved.incarnation!, sessionId: saved.sessionId, turns: saved.turns };
    for (const invalid of [{ ...selected, alias: "native" }, { ...selected, effort: "high" as const }, { ...selected, exactId: "gemini-4-hydrogen-high" }]) {
      await expect(reopened.begin(record.id, undefined, undefined, undefined, { choice: { selected: invalid, expected, pin } })).rejects.toThrow();
    }
    expect((await reopened.get(record.id))!.choiceRoute).toEqual(selected);
    await expect(start("wider", 33)).rejects.toThrow();
  });
});

describe("one explicit role through native Pi and official ACP", () => {
  const models = [{ name: "local", model: "openai-codex:gpt-5.5" }, { name: "alternate", model: "openai-codex:gpt-5.4" },
    { name: "external", model: "@antigravity-cli", antigravityModel: "gemini-4-hydrogen", antigravityEfforts: { low: "gemini-4-hydrogen-low", medium: "gemini-4-hydrogen-medium" } }];
  const role = { name: "reviewer", description: "Reviews work", prompt: "Check the change, then report.", model: "@choices", modelChoices: ["local", "alternate", "external"], defaultModel: "local",
    shareWithAntigravity: true, antigravityMode: "read-only", allowedTools: ["Read"], maxTurns: 4 };
  const handoff = (from: string) => ({ from, decisions: ["Keep the fictional example."], completed: [], remaining: ["Check the result."] });
  const contexts: Array<ReturnType<typeof createMonoRuntime>> = [];
  afterEach(async () => { for (const runtime of contexts.splice(0)) await runtime.disposeAllSessions?.(); });
  async function mixed() {
    const f = await setup({ maxConcurrent: 1 });
    await writeFile(f.settings, JSON.stringify({ permissions: { deny: readOnlyDeny } }));
    const faux = fauxProvider({ provider: "openai-codex", models: [{ id: "gpt-5.5", reasoning: true }, { id: "gpt-5.4", reasoning: true }], tokensPerSecond: undefined! });
    const catalogue = createModels(); catalogue.setProvider(faux.provider);
    const messages: string[] = [];
    faux.setResponses(Array.from({ length: 10 }, (_, index) => (input: unknown) => {
      messages.push(JSON.stringify(input));
      return fauxAssistantMessage([fauxText(`Fictional native receipt ${index}.`)]);
    }));
    const native = createMonoRuntime({ workspace: f.work }); contexts.push(native);
    const prepare = native.prepareNativeDispatch!.bind(native);
    const ordinary = vi.fn(async () => { throw new Error("must not run the shared router"); });
    native.run = ordinary;
    const runtimeForModel = vi.fn((target: typeof f.config.runtime.model) => ({ ...native, prepareNativeDispatch: (prompt: string, input: Parameters<typeof prepare>[1]) =>
      prepare(prompt, { ...input, piResolvedModel: faux.getModel(target.model as "gpt-5.5" | "gpt-5.4"), piResolvedModels: catalogue }) }));
    const build = (patch: Record<string, unknown> = {}, named: readonly Record<string, unknown>[] = models, peers: typeof role[] = []) => {
      const changed = Object.fromEntries(Object.entries({ ...role, ...patch }).filter(([, value]) => value !== undefined));
      const config = loadFixture({ cwd: f.root, json: { ...f.json, subagents: { ...f.json.subagents, models: named, definitions: [changed, ...peers] } } });
      return (buildSubagentsOptions(config, { baseModel: config.runtime.model, runtime: native, runtimeForModel, env: f.env },
        { conversationId: origin.conversationId, runId: "parent", instances: f.instances }) as { subagents: Record<string, unknown> }).subagents;
    };
    return { ...f, build, native, ordinary, runtimeForModel, messages, faux, ...f.tools(build()) };
  }
  it("shows native running input and failed Read detail on both web paths", async () => {
    const f = await mixed();
    const responses = () => [
      fauxAssistantMessage([fauxToolCall("Read", { file_path: "absent-orbit.txt" }, { id: "missing" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxText("Not available.")]),
    ];
    f.faux.setResponses(responses());
    await f.agent.execute("foreground", { name: role.name, model: "local", prompt: "Check the file." });
    const frames = await operatorStream(f.events);
    expect(frames).toMatchObject([
      { type: "tool_call_started", arguments: expect.stringContaining("absent-orbit.txt") },
      { type: "tool_call_completed", arguments: expect.stringContaining("absent-orbit.txt"), isError: true, content: expect.any(String) },
    ]);
    f.faux.setResponses(responses());
    const started = await f.agent.execute("background", { name: role.name, model: "local", id: "reader", prompt: "Check the file.", persist: true, background: true });
    const id = started.details.jobId;
    await delivered(f.service, id);
    const job = await f.service.get(id, { subagentActivity: true });
    expect(job).toMatchObject({ subagentProgress: { recent: [{ status: "failed", argsSummary: expect.stringContaining("absent-orbit.txt"), resultPreview: expect.any(String) }] } });
    const ledger = await f.store.get(id);
    expect(ledger?.subagentProgress?.recent[0]?.argsSummary).toBeTruthy();
    expect(ledger?.subagentProgress?.recent[0]).not.toHaveProperty("resultPreview");
  }, 30_000);

  it("projects the same thoughts and Read result for native and Antigravity web jobs", async () => {
    const f = await mixed();
    const output = "Fictional tool result";
    await writeFile(resolve(f.work, "notes.txt"), output);
    f.faux.setResponses([
      fauxAssistantMessage([fauxThinking("reviewing notes"), fauxToolCall("Read", { file_path: "notes.txt" }, { id: "read-sample" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxText("Done.")]),
    ]);
    await f.scenario({ thoughts: ["reviewing notes"], steps: [{ id: "read", kind: "read", start: { rawInput: { path: "notes.txt" } }, finish: { rawOutput: output } }] });
    for (const model of ["local", "external"]) {
      const started = await f.agent.execute(model, { id: model, name: role.name, model, prompt: "Check the note.", persist: true, background: true });
      const base = await delivered(f.service, started.details.jobId);
      const job = (await f.service.get(started.details.jobId, { subagentActivity: true }))!;
      if (job.kind !== "internal") throw new Error("Expected a detached subagent.");
      expect(job.state).toBe("succeeded");
      expect(job.subagentProgress?.thoughts).toMatchObject([{ text: "reviewing notes", status: "complete", afterTools: 0 }]);
      expect(job.subagentProgress?.recent).toMatchObject([
        { id: expect.any(String), toolName: "Read", status: "complete", resultPreview: expect.stringContaining(output), argsSummary: expect.stringMatching(/(?:^|\/)notes\.txt$/u), executionMs: expect.any(Number) },
      ]);
      expect(JSON.stringify([base, f.surfaceUpdate.mock.calls, f.wake.mock.calls, await f.store.get(job.jobId)])).not.toMatch(/reviewing notes|Fictional tool result/u);
    }
  }, 30_000);

  it.each(["local", "external"].flatMap((model) => [false, true].map((background) => ({ model, background }))))(
    "preflight_refusal_preserves_route_and_turn $model background=$background", async ({ model, background }) => {
      const f = await mixed(); const id = "refusal";
      await f.agent.execute("seed", { name: role.name, model: model === "local" ? "external" : "local", persist: true, id, prompt: "First turn." });
      const before = (await f.instances.get(id))!;
      const attempts = [f.messages.length, (await f.calls()).length];
      if (model === "local") f.runtimeForModel.mockImplementationOnce(() => { throw new Error("Unavailable primary"); });
      else await writeFile(f.settings, "{}"); // Required saved denies absent; never send a prompt.
      const result = await f.manage.execute("deny", { id, model, message: "Try once.", handoff: handoff(before.switchStamp!), background });
      if (background) {
        const job = await delivered(f.service, result.details.jobId);
        expect(job.state).toBe("failed");
      } else expect(result.details.subagent.status).toBe("failed");
      expect([f.messages.length, (await f.calls()).length]).toEqual(attempts);
      await vi.waitFor(async () => expect(await f.instances.get(id)).toMatchObject({ status: "idle", sessionId: before.sessionId,
        choiceRoute: before.choiceRoute, usage: before.usage, turns: 1, switchStamp: before.switchStamp }));
      expect((await f.instances.get(id))!.activeTurn).toBeUndefined();
    }, 30_000);

  it("waiting_continue_cannot_target_reused_id", async () => {
    const f = await mixed(); const id = "replaceable";
    await f.agent.execute("seed", { name: role.name, persist: true, id, prompt: "First turn." });
    const incarnation = (await f.instances.get(id))!.incarnation;
    let release!: () => void;
    let enter!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    const options = f.build();
    const host = options.run as import("@mono-agent/turn/host/types").RuntimeSubagentRun;
    const calls: string[] = [];
    const limited = f.tools({ ...options, maxConcurrent: 1, run: async (request: Parameters<typeof host>[0]) => {
      calls.push(request.callId); enter(); await held; return await host(request);
    } });
    const blocker = limited.agent.execute("hold", { name: role.name, prompt: "Hold the slot." });
    await entered;
    const pending = limited.manage.execute("old", { id, message: "Never export this." });
    try {
      await vi.waitFor(() => expect(f.events.some((event) => event.warning_kind === "subagent_queued")).toBe(true));
      await f.manage.execute("close", { id, close: true });
      await f.agent.execute("replace", { name: role.name, persist: true, id, prompt: "Replacement." });
      expect((await f.instances.get(id))!.incarnation).not.toBe(incarnation);
    } finally { release(); }
    await Promise.all([blocker, expect(pending).rejects.toThrow(/stale/u)]);
    expect(calls).toEqual(["hold"]);
    expect((await f.instances.get(id))!.turns).toBe(1);
  }, 30_000);

  it.each(["local", "external", "parent"])("replacement_or_revocation_cannot_run_old_grant %s", async (model) => {
    const f = await mixed(); const id = "old";
    const replacement = model === "external" ? "local" : "external";
    const single = (alias: string) => ({ name: role.name, description: role.description, prompt: role.prompt,
      ...(alias === "parent" ? {} : { models: [alias], default: alias }) });
    const tools = (profiles: object[]) => f.tools(f.rebuild({ models: [
      { name: "local", harness: "native", model: "openai-codex:gpt-5.5" },
      { name: "external", harness: "antigravity-cli", model: "gemini-2.5-flash" },
    ], definitions: { version: 2, profiles } }));
    const initial = model === "parent" ? {} : { model: model === "external" ? "@antigravity-cli" : "local",
      ...(model === "external" ? { antigravityModel: "gemini-2.5-flash", antigravityMode: "read-only" } : {}) };
    const config = loadFixture({ cwd: f.root, json: { ...f.json, subagents: { ...f.json.subagents, models: [models[0]],
      definitions: [{ name: role.name, description: role.description, prompt: role.prompt, ...initial }] } } });
    const opts = buildSubagentsOptions(config, { baseModel: config.runtime.model, runtime: f.native, runtimeForModel: f.runtimeForModel, env: f.env });
    const start = f.tools(opts!.subagents as Record<string, unknown>);
    const seeded = await start.agent.execute("seed", { name: role.name, persist: true, id, prompt: "Seed context." });
    expect(seeded.content[0]!.text).toContain(" · ok ·");
    expect((await f.instances.get(id))!.turns).toBe(1);
    const before = [f.messages.length, (await f.starts()).length];
    for (const profiles of [[single(replacement)], [], ...(model === "parent" ? [[single("local")]] : [])]) {
      await expect(tools(profiles).manage.execute("old", { id, message: "Never export this." })).rejects.toThrow();
    }
    expect([f.messages.length, (await f.starts()).length]).toEqual(before);
    expect((await f.instances.get(id))!.turns).toBe(1);
  }, 30_000);

  it.each([{}, { totalTokens: 321 }])("retains conservative token counts without pricing an inconsistent total: %j", async (total) => {
    const usage = { inputTokens: 100, outputTokens: 20, cachedReadTokens: 30, cachedWriteTokens: 5, ...total };
    const f = await setup({ scenario: { usage } });
    const { agent, budget } = f.tools();
    const tokens = { input: 65, output: 20, cacheRead: 30, cacheWrite: 5 };
    await agent.execute("foreground", { name: "builder", persist: true, id: "fg", prompt: "Report." });
    expect(budget()).toMatchObject({ ...tokens, costUsd: null });
    expect((await f.instances.get("fg"))!.usage).toMatchObject({ ...tokens, costUsd: null });
    const detached = await agent.execute("detached", { name: "builder", persist: true, background: true, id: "bg", prompt: "Report." });
    expect(await delivered(f.service, detached.details.jobId)).toMatchObject({ subagentProgress: { costUsd: null, usage: tokens } });
  }, 30_000);

  it.each([{ resultUsage: null }, { omitResultUsage: true }, { resultUsage: { inputTokens: -1 } }])(
    "null_final_usage_is_lower_bound_not_exact %j", async (scenario) => {
      const f = await setup({ scenario }); const { agent, budget } = f.tools();
      await agent.execute("foreground", { name: "builder", persist: true, id: "fg", prompt: "Report." });
      const knownCostUsd = (1000 * 0.3 + 300 * 2.5 + 400 * 0.03) / 1_000_000;
      const measured = { costUsd: null, knownCostUsd: expect.closeTo(knownCostUsd, 12) };
      expect(f.events.find((event) => event.phase === "agent_completed").subagent).toMatchObject(measured);
      expect(budget()).toMatchObject({ input: 1000, ...measured });
      expect((await f.instances.get("fg"))!.usage).toMatchObject({ input: 1000, ...measured });
      const detached = await agent.execute("detached", { name: "builder", persist: true, background: true, id: "bg", prompt: "Report." });
      const job = await delivered(f.service, detached.details.jobId);
      expect(job).toMatchObject({ state: "succeeded", subagentProgress: { ...measured, usage: { input: 1000 } } });
      expect((await f.instances.get("bg"))!.usage).toMatchObject({ input: 1000, ...measured });
      expect(budget()).toMatchObject({ input: 1000, ...measured });
    }, 30_000);

  it.each([0, 100])("null_final_usage_is_lower_bound_not_exact: valid final replaces the provisional, input=%i", async (input) => {
    const resultUsage = { inputTokens: input, outputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: input };
    const f = await setup({ scenario: { resultUsage } });
    const { agent, budget } = f.tools();
    const expected = { costUsd: expect.closeTo(input * 0.3 / 1_000_000, 12) };
    const totals = { ...expected, input, output: 0, cacheRead: 0, cacheWrite: 0 };
    await agent.execute("foreground", { name: "builder", persist: true, id: "fg", prompt: "Report." });
    expect(f.events.find((event) => event.phase === "agent_completed").subagent).toMatchObject(expected);
    expect(budget()).toMatchObject(totals);
    expect((await f.instances.get("fg"))!.usage).toMatchObject(totals);
    const detached = await agent.execute("detached", { name: "builder", persist: true, background: true, id: "bg", prompt: "Report." });
    const job = await delivered(f.service, detached.details.jobId);
    expect(job).toMatchObject({ state: "succeeded", subagentProgress: expected });
    expect((await f.instances.get("bg"))!.usage).toMatchObject(totals);
    expect(budget()).toMatchObject(totals);
  }, 30_000);

  it("switch_stamp_fits_utf8_result_budgets", async () => {
    const f = await mixed(); const options = f.build();
    const run = options.run as import("@mono-agent/turn/host/types").RuntimeSubagentRun;
    const { agent } = f.tools({ ...options, maxConcurrent: 6, run: async (request: Parameters<typeof run>[0]) => {
      const result = await run(request);
      expect(result.delivery).toBe("delivered");
      return { ...result, text: "☀️🌍".repeat(8000) };
    } });
    const results = await Promise.all(Array.from({ length: 6 }, (_, index) => agent.execute(`big-${index}`,
      { id: `big-${index}`, name: role.name, persist: true, prompt: "Summarize." })));
    const texts = results.map((result) => result.content[0]!.text);
    expect(texts.filter((text) => text.startsWith("switchStamp: "))).toHaveLength(6);
    for (const text of texts) {
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(24_000);
      expect(text).not.toContain("�");
    }
    expect(Buffer.byteLength(texts.join(""))).toBeLessThanOrEqual(120_000);
  }, 30_000);

  it("does not fall back or transfer from a revoked ACP effort in an all-model role", async () => {
    const f = await mixed(); const id = "all-revoked";
    const dynamic = { modelChoices: "@all", shareWithAntigravity: undefined };
    const first = await f.tools(f.build(dynamic)).agent.execute("start", { name: role.name, model: "external", effort: "low", id, persist: true, prompt: "Start the example." });
    expect(first.details.subagent.status).toBe("ok");
    const before = await f.instances.get(id);
    const withoutLow = models.map((row) => row.name === "external" ? { ...row, antigravityEfforts: { medium: "gemini-4-hydrogen-medium" } } : row);
    const { manage } = f.tools(f.build(dynamic, withoutLow));
    await expect(manage.execute("revoked", { id, message: "Continue the example." })).rejects.toThrow(/grant changed/u);
    await expect(manage.execute("crossing", { id, model: "local", message: "Continue the example.", handoff: handoff(before!.switchStamp!) })).rejects.toThrow(/grant changed/u);
    expect(await f.starts()).toHaveLength(1);
    expect(f.messages).toHaveLength(0);
    expect((await f.instances.get(id))!.turns).toBe(1);
  });
  it("isolates unavailable instructions from the parent and other roles, without disclosing or falling back", async () => {
    const f = await mixed(); const promptPath = resolve(f.work, "private-fictional.txt");
    const link = resolve(f.work, "link"); await symlink(f.work, link);
    for (const kind of ["missing", "oversized", "invalid", "ancestor"]) {
      if (kind !== "missing") await writeFile(promptPath, kind === "oversized" ? "x".repeat(65537) : kind === "invalid" ? Buffer.from([255]) : "private example");
      const opts = f.build({ prompt: undefined, promptPath: kind === "ancestor" ? resolve(link, "private-fictional.txt") : promptPath }, models, [{ ...role, name: "other" }]);
      const { agent } = f.tools(opts);
      for (const model of ["local", "external"]) {
        await expect(agent.execute(kind, { name: role.name, model, prompt: "Check." })).rejects.toThrow(/^Subagent "reviewer" instructions are unavailable\. Check the prompt, file access, size and links before trying again\.$/u);
      }
      expect((await agent.execute("peer", { name: "other", effort: "none", prompt: "Check." })).details.subagent.status).toBe("ok");
    }
    expect(f.messages).toHaveLength(4); expect(await f.starts()).toEqual([]); expect(JSON.stringify(f.messages)).not.toContain("private example");
  });
  it("binds merged native permissions on native-first entry and rechecks them before switching to ACP", async () => {
    const f = await mixed();
    const jobs = resolve(f.work, ".mono-agent", "jobs"); await mkdir(jobs, { recursive: true });
    const base = protectSandboxRoots(createSandboxPolicy({ root: f.work, readableRoots: [f.root] }), [jobs]);
    const request = createSandboxPolicy({ root: f.work, readableRoots: [f.root], denyWrite: ["restricted"] });
    const engine: SandboxEngine = { id: "srt", isAvailable: async () => true,
      prepareCommand: async (spec) => ({ ...spec, args: spec.args!, cwd: spec.cwd!, sandboxed: true }) };
    const opts = f.build();
    const run = vi.spyOn(opts as { run: (input: { sandboxEngine: unknown; sandboxPolicy: unknown }) => unknown }, "run");
    const allowed = parentTools(f, opts, base, engine, request);
    const id = "merged";
    await expect(parentTools(f, opts, base).agent.execute("missing-engine", { name: role.name, prompt: "Check." })).rejects.toThrow(/engine is unavailable/);
    expect(f.messages).toEqual([]);
    const start = await allowed.agent.execute("native", { name: role.name, prompt: "Check.", persist: true, id });
    expect(start.details.subagent.status).toBe("ok");
    const input = { id, model: "external", message: "Continue.", handoff: handoff(start.details.subagent.switchStamp) };
    const reduced = parentTools(f, opts, { ...base, writableRoots: [] }, engine, request);
    await expect(reduced.manage.execute("denied", input)).rejects.toThrow(/read and write/);
    expect(await f.starts()).toEqual([]);
    expect((await allowed.manage.execute("switch", input)).details.subagent.status).toBe("ok");
    expect(run).toHaveBeenCalledTimes(2);
    for (const [dispatch] of run.mock.calls) {
      expect(dispatch.sandboxEngine).toBe(engine);
      expect(dispatch.sandboxPolicy).toEqual(mergeSandboxPolicies(base, request));
    }
  });
  it("checks the shared file itself, including native-first all-mode, without refusing its parent", async () => {
    const f = await mixed();
    const file = resolve(f.work, ".env"); await writeFile(file, "Not instructions.");
    await mkdir(resolve(f.work, ".mono-agent"));
    const shared = { prompt: undefined, promptPath: file, modelChoices: "@all", shareWithAntigravity: undefined };
    const { agent } = parentTools(f, f.build(shared));
    for (const model of ["local", "external"]) {
      await expect(agent.execute("deny", { name: role.name, model, prompt: "Check." })).rejects.toThrow(/instruction|instructions/);
    }
    expect(f.messages).toEqual([]); expect(await f.starts()).toEqual([]);
    const promptPath = resolve(f.work, "role.md"); await writeFile(promptPath, "Check the example.");
    const allowed = parentTools(f, f.build({ ...shared, promptPath }));
    const start = await allowed.agent.execute("approved", { name: role.name, workdir: f.work, prompt: "Check.", persist: true, id: "transfer" });
    expect(start.details.subagent.status).toBe("ok");
    const next = await allowed.manage.execute("switch", { id: "transfer", model: "external", message: "Continue.", handoff: handoff(start.details.subagent.switchStamp) });
    expect(next.details.subagent.status).toBe("ok");
    expect((await f.starts()).map((entry) => entry.cwd)).toEqual([f.work]);
  });
  it("binds exact readable instruction files through admission and delivery, even on a same-text replacement", async () => {
    const f = await mixed(); const promptPath = resolve(f.work, "role.txt"); await writeFile(promptPath, "Example instructions.");
    const opts = f.build({ prompt: undefined, promptPath });
    const task = { name: role.name, model: "external", prompt: "Check." };
    await expect(f.tools(opts, f.instances, undefined, () => false).agent.execute("denied", task)).rejects.toThrow(/instruction|instructions/);
    await rename(promptPath, `${promptPath}.old`); await writeFile(promptPath, "Example instructions.");
    await expect(f.tools(opts).agent.execute("changed", task)).rejects.toThrow(/instructions, model/);
    expect(await f.starts()).toEqual([]);
    const restarted = f.tools(f.build({ prompt: undefined, promptPath }));
    expect((await restarted.agent.execute("allowed", task)).details.subagent.status).toBe("ok");
    expect(await f.received(1)).toContain("Example instructions.");
  });
  it.each(["external", "local"])("rechecks the admitted handoff at the %s boundary, before either destination receives input", async (destination) => {
    const f = await mixed(); const id = "bound-transfer";
    await f.agent.execute("start", { name: role.name, model: destination === "external" ? "local" : "external", id, persist: true, prompt: "Start." });
    const initial = (await f.instances.get(id))!;
    const input = { id, model: destination, message: "Check the change.", handoff: handoff(initial.switchStamp!) };
    const options = f.build();
    type Host = import("@mono-agent/turn/host/types").RuntimeSubagentRun;
    const run = options.run as Host;
    for (const change of ["task", "proof", "previous", "instructions"]) {
      const intercept = vi.fn(async (request: Parameters<Host>[0]) => {
        expect(request.matchesChoicePrompt).toBeTypeOf("function");
        if (change === "task") return run({ ...request, prompt: "Unapproved task." });
        if (change === "proof") return run({ ...request, matchesChoicePrompt: () => false });
        if (change === "instructions") return run({ ...request, definition: { ...request.definition, systemPrompt: "Different role." } });
        const { previousRoute, ...instance } = request.instance!;
        expect(previousRoute).toBeDefined();
        return run({ ...request, instance });
      });
      const refused = await f.tools({ ...options, run: intercept }).manage.execute("changed", input);
      expect(intercept).toHaveBeenCalledOnce();
      expect(refused.details.subagent.status).toBe("failed");
      expect(refused.content[0]!.text).toContain("nothing ran");
      expect(await f.instances.get(id)).toMatchObject({ turns: 1, sessionId: initial.sessionId, usage: initial.usage, switchStamp: initial.switchStamp });
      expect(f.messages).toHaveLength(destination === "external" ? 1 : 0);
      expect(await f.starts()).toHaveLength(destination === "local" ? 1 : 0);
    }
  });
  it("retains within each source, reopens on another host handle, crosses back fresh without transcript or side-channel transfer", async () => {
    const f = await mixed(); const id = "mixed";
    const first = await f.agent.execute("native", { name: "reviewer", persist: true, id, prompt: "native-canary", effort: "none", workdir: f.work });
    expect(first.details.subagent.status, first.content[0]!.text).toBe("ok");
    const initial = (await f.instances.get(id))!;
    expect(initial.choiceRoute).toMatchObject({ alias: "local", effort: "none" });
    const same = await f.manage.execute("n2", { id, model: "alternate", message: "Continue native." });
    expect(same.details.subagent.status, same.content[0]!.text).toBe("ok");
    expect(f.messages[1]).toContain("native-canary");
    expect((await f.instances.get(id))!.sessionId).toBe(initial.sessionId);
    const stale = handoff(initial.switchStamp!);
    await expect(f.manage.execute("stale", { id, model: "external", message: "Change.", handoff: stale })).rejects.toThrow();
    const change = await f.manage.execute("c1", { id, model: "external", message: "external-canary", handoff: handoff(same.details.subagent.switchStamp) });
    expect(change.details.subagent.status, change.content[0]!.text).toBe("ok");
    const outside = (await f.instances.get(id))!;
    expect(outside.sessionId).not.toBe(initial.sessionId);
    expect(outside.choiceRoute).toMatchObject({ alias: "external", effort: "low" });
    expect(await f.received(1)).toContain("external-canary");
    for (const value of ["native-canary", "Fictional native receipt", initial.switchStamp!, same.details.subagent.switchStamp, "host_turn_context"]) expect(await f.received(1)).not.toContain(value);
    const resumed = await f.registry.open(origin.conversationId);
    const { manage } = f.tools(f.build(), resumed);
    const sameCli = await manage.execute("c2", { id, message: "Continue outside.", effort: "medium" });
    expect(sameCli.details.subagent.status, sameCli.content[0]!.text).toBe("ok");
    expect((await f.rpc(2)).some((call) => call.method === "session/resume")).toBe(true);
    expect((await resumed.get(id))!.sessionId).toBe(outside.sessionId);
    const back = await manage.execute("n3", { id, model: "local", message: "Return native.", handoff: handoff(sameCli.details.subagent.switchStamp) });
    expect(back.details.subagent.status, back.content[0]!.text).toBe("ok");
    expect(f.messages[2]).toContain("Return native.");
    for (const value of ["native-canary", "external-canary", "Fictional native receipt", "Fictional answer."]) expect(f.messages[2]).not.toContain(value);
    const final = (await resumed.get(id))!;
    expect(final).toMatchObject({ id, incarnation: initial.incarnation, turns: 5, status: "idle", choiceRoute: { alias: "local" } });
    expect(final.usage.input).toBeGreaterThanOrEqual(2000);
    expect(new Set([initial.sessionId, outside.sessionId, final.sessionId]).size).toBe(3);
    expect(f.retired).toEqual(expect.arrayContaining([initial.sessionId, outside.sessionId]));
    expect(f.ordinary).not.toHaveBeenCalled();
    expect(f.runtimeForModel).toHaveBeenCalledTimes(3);
    for (const phase of ["agent_started", "agent_completed"]) {
      expect(f.events.filter((event) => event.phase === phase).map(({ subagent }) => subagent.roleTurn)).toEqual([
        { alias: "local", source: "native", fresh: true }, { alias: "alternate", source: "native", fresh: false },
        { alias: "external", source: "antigravity-cli", fresh: true }, { alias: "external", source: "antigravity-cli", fresh: false },
        { alias: "local", source: "native", fresh: true },
      ]);
    }
  }, 30_000);
  it("preserves the original folder, grant and route when permission, id or selector validation refuses before delivery", async () => {
    const f = await mixed(); const id = "guarded";
    const denied = f.tools(f.build(), f.instances, () => false);
    await expect(denied.agent.execute("forbidden", { name: "reviewer", prompt: "No grant.", workdir: f.work })).rejects.toThrow(/working folder/u);
    await f.agent.execute("native", { name: "reviewer", persist: true, id, prompt: "Start." });
    const initial = (await f.instances.get(id))!;
    const input = { id, model: "external", message: "Do not forward.", handoff: handoff(initial.switchStamp!) };
    await expect(denied.manage.execute("denied", input)).rejects.toThrow();
    await expect(f.tools(f.build({ allowedTools: ["Read", "Grep"] })).manage.execute("changed", input)).rejects.toThrow();
    await expect(f.tools(f.build({ prompt: "Different instructions." })).manage.execute("changed", input)).rejects.toThrow();
    expect(await f.starts()).toHaveLength(0);
    await f.scenario({ wrong: "model" });
    const declined = await f.manage.execute("declined", input);
    expect(declined.details.subagent.status, declined.content[0]!.text).toBe("failed");
    expect(await f.starts()).toHaveLength(1);
    expect(await f.received(1)).toBe("");
    expect(await f.instances.get(id)).toMatchObject({ turns: 1, sessionId: initial.sessionId, choiceRoute: initial.choiceRoute, switchStamp: initial.switchStamp });
  }, 30_000);
  // Each handoff needs the preceding durable receipt. Budget four serial deliveries
  // plus setup, admissions, inspection and close under concurrent filesystem load.
  const managedCrossingJobs = 4;
  it("switches ACP to native to fresh ACP in managed jobs without double publication or inherited context", async () => {
    const f = await mixed(); const id = "detached-role";
    // The web surface receives a fresh projection after durable wake settlement.
    // Observe it by job id instead of polling the serialized store through every fsync.
    const deliveries = new EventEmitter();
    f.surfaceUpdate.mockImplementation(async (job) => {
      if (job.wake.state === "delivered") deliveries.emit(job.jobId);
    });
    const published = async (jobId: string) => {
      // A quick job can settle before the caller receives its admission receipt.
      if (!f.surfaceUpdate.mock.calls.some(([job]) => job.jobId === jobId && job.wake.state === "delivered")) {
        await once(deliveries, jobId, { signal: AbortSignal.timeout(DURABLE_DELIVERY_TIMEOUT_MS) });
      }
      const job = await f.service.get(jobId);
      expect(job?.wake.state).toBe("delivered");
      return job!;
    };
    const started = await f.agent.execute("detached-first", { name: "reviewer", model: "external", id, persist: true, background: true, prompt: "outside-first-canary" });
    const first = await published(started.details.jobId);
    expect(first).toMatchObject({ state: "succeeded", subagentProgress: { roleTurn: { alias: "external", source: "antigravity-cli", fresh: true }, runner: "antigravity-cli", pricedAs: "google:gemini-4-hydrogen", usage: { input: 1000 } } });
    const before = (await f.instances.get(id))!;
    expect(before).toMatchObject({ turns: 1, choiceRoute: { alias: "external", effort: "low" }, usage: { input: 1000 } });
    expect(before.switchStamp).toBeDefined();
    const switchBack = await f.manage.execute("detach-native", { id, model: "local", message: "private-native-canary", handoff: handoff(before.switchStamp!), background: true });
    const second = await published(switchBack.details.jobId);
    expect(second).toMatchObject({ state: "succeeded", subagentProgress: { roleTurn: { alias: "local", source: "native", fresh: true }, route: { requested: { model: "openai-codex:gpt-5.5" } } } });
    expect(JSON.stringify(second)).not.toContain("private-native-canary");
    expect(f.messages[0]).not.toContain("outside-first-canary");
    const middle = (await f.instances.get(id))!;
    expect(middle).toMatchObject({ turns: 2, choiceRoute: { alias: "local" } });
    expect((await f.instances.inspect(id, { workspace: f.work, readableRoots: [], sandboxPolicy: createSandboxPolicy({ root: f.work }) })).switchStamp).toBe(middle.switchStamp);
    const finalStart = await f.manage.execute("detach-outside", { id, model: "external", effort: "medium", message: "Review again.", handoff: handoff(middle.switchStamp!), background: true });
    const third = await published(finalStart.details.jobId);
    expect(third).toMatchObject({ state: "succeeded", subagentProgress: { roleTurn: { alias: "external", source: "antigravity-cli", fresh: true }, runner: "antigravity-cli", route: { requested: { model: "gemini-4-hydrogen", effort: "medium" } }, usage: { input: 1000 } } });
    expect((await f.rpc(2)).filter((call) => call.method === "session/new")).toHaveLength(1);
    for (const text of ["outside-first-canary", "private-native-canary", "Fictional native receipt", middle.switchStamp!]) expect(await f.received(2)).not.toContain(text);
    const after = (await f.instances.get(id))!;
    expect(after).toMatchObject({ turns: 3, choiceRoute: { alias: "external", effort: "medium" }, usage: { input: middle.usage.input + 1000 } });
    expect(new Set([before.sessionId, middle.sessionId, after.sessionId]).size).toBe(3);
    expect(JSON.stringify(first)).not.toContain(before.switchStamp!);
    expect(await inspectProcessJobState(f.root, f.service.settings.stateDir)).toMatchObject({ status: "ok", details: expect.arrayContaining(["Local records: 3."]) });
    const inspection = await f.instances.inspect(id, { workspace: f.work, readableRoots: [], sandboxPolicy: createSandboxPolicy({ root: f.work }) });
    expect(inspection).toMatchObject({ turns: 3, choiceRoute: { alias: "external" }, usage: after.usage, lastTurnUsage: { input: 1000, output: 300 } });
    expect((await f.service.get(started.details.jobId))).toMatchObject({ subagentProgress: { runner: "antigravity-cli", route: { requested: { effort: "low" } } } });
    const again = await f.manage.execute("again", { id, message: "Continue.", background: true });
    expect(await published(again.details.jobId)).toMatchObject({ subagentProgress: { roleTurn: { alias: "external", source: "antigravity-cli", fresh: false } } });
    expect(f.wake).toHaveBeenCalledTimes(managedCrossingJobs);
    const identities = [started, switchBack, finalStart, again].map(({ details: { jobId } }) => ({ jobId, turnToken: jobId, instanceId: id,
      instanceIncarnation: before.incarnation!, storeRoot: f.service.settings.stateDir, conversationId: origin.conversationId }));
    const proofs = await f.registry.roleTurns(identities);
    expect([...proofs.values()].map(({ alias, fresh }) => [alias, fresh])).toEqual([["external", true], ["local", true], ["external", true], ["external", false]]);
    expect((await f.registry.roleTurns(identities.map((identity) => ({ ...identity, instanceIncarnation: "other" })))).size).toBe(0);
    await f.manage.execute("close", { id, close: true });
    expect((await f.instances.get(id))!.status).toBe("closed");
  }, managedCrossingJobs * DURABLE_DELIVERY_TIMEOUT_MS + 15_000);
  it("restores a managed crossing refused before provider admission for insufficient job runtime", async () => {
    const f = await mixed(); const id = "short-role";
    await f.agent.execute("native", { name: role.name, persist: true, id, prompt: "Start." });
    const before = (await f.instances.get(id))!;
    const controller = f.service.internalController(origin as never, 0);
    const admit = controller.startInternal.bind(controller);
    const limited: typeof controller = { ...controller, startInternal: (request) => admit({ ...request,
      run: (signal, output, progress, execution) => request.run(signal, output, progress, { ...execution, deadlineAt: 0 }) }) };
    const started = await f.tools(f.build(), f.instances, undefined, undefined, limited).manage.execute("short", { id, model: "external", message: "Check.", handoff: handoff(before.switchStamp!), background: true });
    expect((await delivered(f.service, started.details.jobId)).state).toBe("failed");
    expect(await f.starts()).toEqual([]);
    expect(await f.instances.get(id)).toMatchObject({ turns: 1, sessionId: before.sessionId, usage: before.usage, switchStamp: before.switchStamp });
  });
  it("does not consume an admitted detached crossing when ACP refuses the mode before input", async () => {
    const f = await mixed(); const id = "declined-role";
    await f.agent.execute("native", { name: "reviewer", persist: true, id, prompt: "Start." });
    const before = (await f.instances.get(id))!;
    await f.scenario({ wrong: "mode" });
    const started = await f.manage.execute("refuse", { id, model: "external", message: "Not delivered.", handoff: handoff(before.switchStamp!), background: true });
    expect((await delivered(f.service, started.details.jobId)).state).toBe("failed");
    expect(await f.received(1)).toBe("");
    const restored = await f.instances.get(id);
    expect(restored).toMatchObject({ turns: 1, sessionId: before.sessionId, choiceRoute: before.choiceRoute, usage: before.usage, switchStamp: before.switchStamp });
    expect(restored?.recovery).toBeUndefined();
  }, 30_000);

  it("queued_agy_steer_is_unsupported: verified intent, ACP steering and pre-start rollback", async () => {
    const f = await mixed(); const id = "queued-role";
    await f.agent.execute("native", { name: "reviewer", persist: true, id, prompt: "Start native." });
    const before = (await f.instances.get(id))!;
    await f.scenario({ delayMs: 2000 });
    const options = f.build();
    const run = options.run as import("@mono-agent/turn/host/types").RuntimeSubagentRun;
    const hold = f.tools({ ...options, run: (request: Parameters<typeof run>[0]) => {
      expect(request.liveInput).toBeUndefined();
      return run(request);
    } });
    const holding = await hold.agent.execute("hold", { name: "reviewer", model: "external", persist: true, background: true, id: "holder", prompt: "Brief pause." });
    const started = await f.manage.execute("queued", { id, model: "external", message: "Do not forward.", handoff: handoff(before.switchStamp!), background: true, description: "Native spoof" });
    expect(started.details).toMatchObject({ state: "queued", selected: { harness: "antigravity-cli", alias: "external" } });
    expect(await f.service.get(started.details.jobId)).toMatchObject({ state: "queued", subagentProgress: { runner: "antigravity-cli", roleTurn: { alias: "external", source: "antigravity-cli", fresh: true },
      route: { requested: { model: "gemini-4-hydrogen", effort: "low" } } } });
    expect((await f.manage.execute("steer", { id, steer: "unreachable" })).content[0]!.text).toContain("unsupported");
    // Exercise the private host path independently of AgentManage's own capability check.
    const controller = f.service.internalController(origin as never, 0);
    const onOffered = vi.fn();
    const identity = { instanceId: id, instanceIncarnation: before.incarnation!, turnToken: started.details.jobId };
    expect(await controller.steer!(identity, "No offer.", { offerId: randomUUID(), deadlineAt: Date.now() + 6_000, onOffered }))
      .toMatchObject({ delivery: "unsupported", reason: "unsupported" });
    expect(onOffered).not.toHaveBeenCalled();
    await f.manage.execute("stop", { id, stop: true });
    expect((await delivered(f.service, holding.details.jobId)).state).toBe("succeeded");
    await vi.waitFor(async () => expect(await f.instances.get(id)).toMatchObject({ turns: 1, sessionId: before.sessionId, status: "idle", switchStamp: before.switchStamp }), { timeout: 10_000 });
    expect(await f.starts()).toHaveLength(1);
    expect(await f.service.get(started.details.jobId)).toMatchObject({ state: "cancelled", subagentProgress: { roleTurn: { alias: "external", source: "antigravity-cli", fresh: true } } });
  }, 30_000);

  it.each([false, true])("blocks lost ACP continuity before delivery without spending a turn or authorizing a handoff, detached: %s", async (background) => {
    const f = await mixed(); const id = "stale-session";
    await f.scenario([{}, { initConversationId: "conv-9999-fictional-other" }]);
    await f.agent.execute("start", { name: "reviewer", model: "external", id, persist: true, prompt: "Check the example." });
    const prior = (await f.instances.get(id))!;
    const result = await f.manage.execute("lost", { id, message: "Continue.", background });
    if (background) await delivered(f.service, result.details.jobId);
    else expect(result.content[0]!.text).toContain("different conversation");
    const after = (await f.instances.get(id))!;
    expect(after).toMatchObject({ turns: 1, sessionId: prior.sessionId, usage: prior.usage, lastStatus: "failed", recovery: { continuity: "lost" } });
    expect(after.switchStamp).toBeUndefined();
    expect((await f.rpc(2)).map((row) => row.method)).toEqual(["initialize", "session/resume"]);
    await expect(f.manage.execute("cross", { id, model: "local", message: "Switch.", handoff: handoff(prior.switchStamp!) })).rejects.toThrow();
    expect(f.messages).toHaveLength(0);
  }, 30_000);

  it("refuses an unexpected prepared native primary without running it or abandoning the prior ACP session", async () => {
    const f = await mixed(); const id = "exact-primary";
    await f.agent.execute("start", { name: "reviewer", model: "external", id, persist: true, prompt: "Check the example." });
    const prior = (await f.instances.get(id))!;
    const create = f.runtimeForModel.getMockImplementation()!;
    f.runtimeForModel.mockImplementationOnce((target) => {
      const runtime = create(target);
      return { ...runtime, prepareNativeDispatch: async (system, options) => {
        const lease = await runtime.prepareNativeDispatch(system, options);
        return { ...lease, snapshot: { ...lease.snapshot, model: { ...lease.snapshot.model, id: "gpt-5.4" } } };
      } };
    });
    const result = await f.manage.execute("mismatch", { id, model: "local", message: "Check the boundary.", handoff: handoff(prior.switchStamp!) });
    expect(result.details.subagent.status).toBe("failed");
    expect(result.content[0]!.text).toContain("prepared native model");
    expect(f.messages).toHaveLength(0);
    expect(f.ordinary).not.toHaveBeenCalled();
    expect(await f.instances.get(id)).toMatchObject({ turns: 1, sessionId: prior.sessionId, switchStamp: prior.switchStamp, usage: prior.usage });
    expect((await f.manage.execute("again", { id, message: "Check another case." })).details.subagent.status).toBe("ok");
    expect((await f.calls())[1].resumed).toBe("conv-0001-fictional");
  });

  it("does not delegate from a replaced worktree, even at the same path or behind a symlink", async () => {
    const f = await mixed(); const id = "same-path";
    await f.agent.execute("start", { name: "reviewer", id, persist: true, prompt: "Start native." });
    const prior = (await f.instances.get(id))!;
    const input = { id, model: "external", message: "Check.", handoff: handoff(prior.switchStamp!) };
    const original = resolve(f.root, "previous");
    await rename(f.work, original);
    await mkdir(f.work);
    await expect(f.manage.execute("replaced", input)).rejects.toThrow(/working folder/u);
    await rm(f.work, { recursive: true });
    await symlink(original, f.work);
    await expect(f.manage.execute("link", input)).rejects.toThrow(/working folder/u);
    expect(await f.starts()).toHaveLength(0);
    expect(await f.instances.get(id)).toMatchObject({ turns: 1, sessionId: prior.sessionId, switchStamp: prior.switchStamp });
  });

  it.each([true, false])("never replays a handoff or creates a replacement for a max-turns checkpoint, fresh generation: %s", async (fresh) => {
    const f = await mixed(); const id = "wrap-up";
    const { agent, manage } = f.tools(f.build({ maxTurns: 1 }));
    const calls: string[] = [];
    await writeFile(resolve(f.work, "notes.txt"), "Example text.");
    await agent.execute("start", { name: "reviewer", ...(fresh ? { model: "external" } : {}), id, persist: true, prompt: "Check the example." });
    const prior = (await f.instances.get(id))!;
    f.faux.setResponses([(input) => { calls.push(JSON.stringify(input)); return fauxAssistantMessage([fauxToolCall("Read", { file_path: "notes.txt" }, { id: "read-sample" })], { stopReason: "toolUse" }); },
      (input) => { calls.push(JSON.stringify(input)); return fauxAssistantMessage([fauxText("Example checkpoint.")]); }]);
    const result = await manage.execute("checkpoint", { id, model: "local", message: "Read the note.", ...(fresh ? { handoff: handoff(prior.switchStamp!) } : {}) });
    expect(result.details.subagent, result.content[0]!.text).toMatchObject({ status: "failed", wrapUp: { budget: "maxTurns", turnsAllowed: 1 } });
    if (fresh) {
      // A stopped first native turn has no committed predecessor to resume.
      // Refuse the checkpoint rather than creating a replacement generation.
      expect(result.details.subagent.wrapUp, result.content[0]!.text).toMatchObject({ status: "failed" });
      expect(calls).toHaveLength(1);
      expect(calls[0]).toContain("BEGIN HANDOFF");
    } else {
      expect(result.details.subagent.wrapUp, result.content[0]!.text).toMatchObject({ status: "ok" });
      expect(calls).toHaveLength(2);
      expect(calls[1]).toContain("MAX-TURNS CHECKPOINT");
    }
    expect(await f.instances.get(id)).toMatchObject({ turns: 2, choiceRoute: { alias: "local" } });
    expect(await f.calls()).toHaveLength(fresh ? 1 : 0);
  });

  it("respects a mixed profile's native AskParent deny on its Antigravity route", async () => {
    const f = await mixed();
    await writeFile(f.settings, "{}");
    await f.scenario(askScenario);
    const { agent } = f.tools(f.build({ antigravityMode: "accept-edits", disallowedTools: ["AskParent"] }));
    const result = await agent.execute("ask", { ...askTask, name: "reviewer", model: "external" });
    expect(result.details.subagent.status).toBe("ok");
    expect(result.content[0]!.text).toContain("permission requests declined: 1");
    expect((await f.rpc(1))[1].params.mcpServers).toEqual([]);
  });

  it("keeps an Antigravity question and reply out of a fresh native handoff", async () => {
    const f = await mixed(); const id = "question";
    await writeFile(f.settings, "{}");
    await f.scenario([askScenario, {}]);
    const { agent, manage } = f.tools(f.build({ antigravityMode: "accept-edits" }));
    const first = await agent.execute("ask", { ...askTask, name: "reviewer", id, model: "external" });
    expect(first.details.subagent).toMatchObject({ status: "awaiting_reply", question });
    expect((await f.instances.get(id))!.switchStamp).toBeUndefined();
    await expect(manage.execute("transfer", { id, model: "local", handoff: handoff("a".repeat(64)), message: "Check." })).rejects.toThrow(/source change/u);
    expect(f.messages).toHaveLength(0);
    const second = await manage.execute("reply", { id, message: "Use the fictional-reply-canary." });
    expect(second.details.subagent.status).toBe("ok");
    expect((await f.calls())[1].resumed).toBe("conv-0001-fictional");
    const third = await manage.execute("transfer", { id, model: "local", handoff: handoff(second.details.subagent.switchStamp), message: "Check." });
    expect(third.details.subagent.status).toBe("ok");
    expect(f.messages).toHaveLength(1);
    expect(f.messages[0]).not.toMatch(/Which color|fictional-reply-canary/u);
  });

  it("keeps a native question on its generation and transfers neither the question nor its reply", async () => {
    const f = await mixed(); const id = "question";
    f.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("AskParent", { question: "Which fictional-scope-canary?" })]),
      fauxAssistantMessage([fauxText("The scope is clear.")]),
    ]);
    const first = await f.agent.execute("ask", { name: "reviewer", id, persist: true, prompt: "Check the scope." });
    expect(first.details.subagent, first.content[0]!.text).toMatchObject({ status: "awaiting_reply" });
    expect((await f.instances.get(id))!.switchStamp).toBeUndefined();
    await expect(f.manage.execute("transfer", { id, model: "external", handoff: handoff("a".repeat(64)), message: "Check." })).rejects.toThrow();
    expect(await f.starts()).toHaveLength(0);
    const second = await f.manage.execute("reply", { id, message: "Use the fictional-reply-canary." });
    expect(second.details.subagent.status).toBe("ok");
    const third = await f.manage.execute("transfer", { id, model: "external", handoff: handoff(second.details.subagent.switchStamp), message: "Check.", background: true });
    expect((await delivered(f.service, third.details.jobId)).state).toBe("succeeded");
    expect(await f.received(1)).not.toMatch(/fictional-scope-canary|fictional-reply-canary/u);
    expect(await f.instances.get(id)).toMatchObject({ turns: 3, choiceRoute: { alias: "external" } });
  }, 30_000);

  it("keeps a single-source explicit subset closed even with both kinds in saved models", async () => {
    const f = await mixed(); const id = "closed-subset";
    const { agent, manage } = f.tools(f.build({ modelChoices: ["external"], defaultModel: "external", allowedTools: undefined, maxTurns: undefined }));
    expect(manage.parameters.properties.handoff).toBeUndefined();
    const first = await agent.execute("start", { name: "reviewer", id, persist: true, prompt: "Check the example." });
    expect(first.details.subagent.status).toBe("ok");
    expect(first.details.subagent.switchStamp).toBeUndefined();
    expect((await f.instances.get(id))!.switchStamp).toBeUndefined();
    await expect(manage.execute("widen", { id, model: "local", message: "Continue." })).rejects.toThrow();
    expect(f.messages).toHaveLength(0);
  });

});

it("orders a real timed thought, partial-secret close, tool and wrap-up without replaying the prompt", async () => {
  const { createActivityCollector } = await import(new URL("./delegation/activity.js", toolsEntry).href) as typeof import("../../../turn/dist/tools/delegation/activity.js");
  const observations: unknown[] = [];
  const collector = createActivityCollector({ callId: "helper", callIndex: 1, profileName: "reader", harness: "native",
    previews: new ChildPreviews(["hidden value one"]),
    emit(event) { if (event.type === "subagent_activity") observations.push(operatorThought(event) ?? event.phase); },
  });
  const think = (text: string) => ({ type: "assistant", message: { content: [{ type: "thinking", text }] } });
  const main = collector.observer("Original task.", "Instructions");
  main(think("Inspecting the orbit "));
  main(think("hidden value"));
  await vi.waitFor(() => expect(observations).toHaveLength(1));
  main({ type: "assistant", message: { content: [{ type: "tool_use", id: "one", name: "Read", input: { path: "map.md" } }] } });
  collector.endPhase(); collector.nextRun();
  const wrap = collector.observer("Summarize.", "Instructions");
  wrap(think("Original task."));
  collector.drain("interrupted");
  expect(observations).toMatchObject([{ status: "running", revision: 1, afterTools: 0 },
    { status: "complete", revision: 2, afterTools: 0 }, "started", "completed"]);
  expect(JSON.stringify(observations)).not.toMatch(/hidden|Original/u);
});
