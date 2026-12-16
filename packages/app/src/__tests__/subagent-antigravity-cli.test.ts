// Antigravity CLI subagents through the real host: configured run, instance
// registry, process jobs with owned processes, and the Agent/AgentManage tools,
// against a deterministic fake `agy` executable. Fictional data only.
import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resolveJsonMonoAgentConfig } from "@mono-agent/config";
import { createSandboxPolicy } from "@mono-agent/turn/host/sandbox";

import { buildSubagentsOptions } from "../composition/configured-subagents.js";
import { antigravityArgs, antigravityBindingPath, decomposeAntigravityUsage, runAntigravityCli } from "../subagents/antigravity-cli.js";
import { createSubagentInstanceRegistry } from "../subagents/subagent-instances.js";
import { createSubagentRecoveryAccess } from "../subagents/subagent-recovery-access.js";
import { openProcessJobsService, type ProcessJobsServiceHandle } from "../process-jobs/process-jobs-service.js";
import { PROCESS_JOBS_DEFAULTS } from "../process-jobs/process-jobs-config.js";
import { openProcessJobStore } from "../process-jobs/process-jobs-store.js";

const toolsEntry = pathToFileURL(createRequire(import.meta.url).resolve("@mono-agent/turn/tools"));
const { createAgentTool } = await import(new URL("./delegation/agent-tool.js", toolsEntry).href) as typeof import("../../../turn/dist/tools/delegation/agent-tool.js");
const { createAgentManageTool } = await import(new URL("./delegation/agent-manage-tool.js", toolsEntry).href) as typeof import("../../../turn/dist/tools/delegation/agent-manage-tool.js");

const fake = new URL("./fixtures/fake-agy.mjs", import.meta.url);
const origin = { conversationId: "web:fictional-thread", baseConversationId: "web:fictional-thread", bucket: null,
  replyToConversationId: "web:fictional-thread", normalizedReplyTarget: "web:fictional-thread", runId: "parent", historyBoundary: "parent", channel: "web" };
const roots: string[] = [];
const services: ProcessJobsServiceHandle[] = [];
afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.stop()));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

type Scenario = Record<string, unknown>;
const profile = { name: "builder", description: "Implements a fictional change.", prompt: "You are Morgan's fictional builder. Follow the brief.", model: "@antigravity-cli",
  antigravityModel: "gemini-2.5-flash", antigravityMode: "accept-edits", effort: "high" };

async function setup(options: { scenario?: Scenario | Scenario[]; profile?: Record<string, unknown>; json?: Record<string, unknown>; background?: boolean; command?: string } = {}) {
  const root = await mkdtemp(resolve(process.cwd(), "node_modules/.antigravity-cli-")); roots.push(root);
  const bin = resolve(root, "bin"); const work = resolve(root, "work");
  await mkdir(bin, { recursive: true }); await mkdir(work, { recursive: true });
  const agy = resolve(bin, "agy");
  await writeFile(agy, `#!${process.execPath}\n${(await readFile(fake, "utf8"))}`); await chmod(agy, 0o755);
  await writeFile(resolve(bin, "scenario.json"), JSON.stringify(options.scenario ?? {}));
  const json = { runtime: { model: "openai-codex:gpt-5.5", workspace: work }, context: { identityPath: "IDENTITY.md" }, artifacts: { dir: resolve(root, "artifacts") },
    subagents: { enabled: true, antigravity: { command: options.command ?? agy, roots: [work] }, definitions: [{ ...profile, ...options.profile }, { name: "native", description: "Built-in helper.", prompt: "Help." }] }, ...options.json };
  const config = resolveJsonMonoAgentConfig({ cwd: root, json: json as never });
  const env = { PATH: "/usr/bin:/bin", HOME: root, OPENAI_API_KEY: "sk-fictional-must-not-leak", GEMINI_API_KEY: "fictional-must-not-leak" };
  const built = buildSubagentsOptions(config, { runtime: {} as never, baseModel: config.runtime.model, env }) as { subagents: Record<string, unknown> };
  const store = await openProcessJobStore(root, resolve(root, "jobs"));
  const service = await openProcessJobsService({ cwd: root, workspace: root, store, settings: { ...PROCESS_JOBS_DEFAULTS, configured: true, enabled: true, stateDir: resolve(root, "jobs") },
    registration: {} as never, attestRegistration: async () => ({} as never), wake: vi.fn(async () => ({ delivered: true as const })) });
  services.push(service); await service.activateWakes();
  const registryRoot = resolve(root, "children");
  const retired: string[] = [];
  const registry = createSubagentInstanceRegistry({ root: registryRoot,
    retireSession: async (id, sessionsRoot) => { retired.push(id); await rm(antigravityBindingPath(id, sessionsRoot), { force: true }); },
    ...createSubagentRecoveryAccess({ service, privateRoots: async () => [resolve(root, "jobs"), registryRoot],
      hostAccess: () => ({ workspace: work, readableRoots: [], sandboxPolicy: createSandboxPolicy({ root: work }) }) }),
    ownerForReservation: (jobId) => ({ jobId, storeRoot: service.settings.stateDir }),
    resolveOwner: (identity) => service.resolveSubagentOwner!(identity) });
  service.bindManagedSubagents!({ root: registryRoot,
    verify: async (identity) => await (await registry.open(identity.conversationId, { existingOnly: true })).verifyOwner(identity),
    publish: async (phase, publication) => await (await registry.open(publication.identity.conversationId, { existingOnly: true })).publishOwned(phase, publication) });
  const instances = await registry.open(origin.conversationId);
  const events: any[] = [];
  const tools = (subagents = built.subagents, gated: typeof instances = instances) => {
    const opts = { ...subagents, instances: gated, backgroundSubagentController: service.internalController(origin as never, 0) };
    const context = { cwd: work, model: config.runtime.model, effort: "medium", onEvent: (event: any) => events.push(event),
      recoveryAccess: { workspace: work, readableRoots: [], sandboxPolicy: createSandboxPolicy({ root: work }) } };
    return { agent: createAgentTool(opts as never, context)!, manage: createAgentManageTool(opts as never, context)! };
  };
  const calls = async () => (await readFile(resolve(bin, "calls.jsonl"), "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const starts = async () => (await readFile(resolve(bin, "starts.jsonl"), "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  /** What the CLI received on stdin in its nth start; "" when the task never left the host. */
  const received = async (call: number) => await readFile(resolve(bin, `stdin-${call}.txt`), "utf8").catch(() => "");
  const scenario = async (next: Scenario | Scenario[]) => { await writeFile(resolve(bin, "scenario.json"), JSON.stringify(next)); await rm(resolve(bin, "count"), { force: true }); await rm(resolve(bin, "totals.json"), { force: true });
    for (const name of await readdir(bin)) if (name.startsWith("stdin-")) await rm(resolve(bin, name), { force: true }); };
  return { root, work, bin, agy, config, env, service, instances, events, tools, calls, starts, received, scenario, retired, rebuild: (next: Record<string, unknown>) =>
    (buildSubagentsOptions(resolveJsonMonoAgentConfig({ cwd: root, json: { ...json, subagents: { ...json.subagents, ...next } } as never }), { runtime: {} as never, baseModel: config.runtime.model, env }) as { subagents: Record<string, unknown> }).subagents };
}

const delivered = async (service: ProcessJobsServiceHandle, id: string) => {
  await vi.waitFor(async () => expect((await service.get(id))?.wake.state).toBe("delivered"), { timeout: 15_000 });
  return (await service.get(id))!;
};

describe("Antigravity CLI subagents through the real host", () => {
  it("runs a one-shot foreground child with a fixed argv, minimal env, prompt on stdin and priced usage", async () => {
    const f = await setup({ scenario: { steps: [{ id: "s1", name: "view_file" }, { id: "s2", name: "run_command", error: true }] } });
    const result = await f.tools().agent.execute("call-1", { name: "builder", prompt: "Summarize the fictional notes.", description: "Fictional summary" });
    expect(result.details.subagent).toMatchObject({ name: "builder", status: "ok", runner: "antigravity-cli", pricedAs: "google:gemini-2.5-flash", toolCalls: 2 });
    expect(result.content[0].text).toContain("Fictional answer.");
    expect(result.content[0].text).toContain("Antigravity CLI");
    expect(result.content[0].text).toContain("cost estimated from Antigravity CLI token counts at google:gemini-2.5-flash rates (not a bill)");
    const [call] = await f.calls();
    const seconds = (argv: readonly string[]) => argv.map((arg) => /^\d+s$/u.test(arg) ? "<limit>" : arg);
    expect(seconds(call.argv)).toEqual(seconds(antigravityArgs({ model: "gemini-2.5-flash", mode: "accept-edits" }, "high", undefined, 60_000)));
    expect(Number(call.argv[call.argv.indexOf("--print-timeout") + 1].slice(0, -1))).toBeGreaterThan(0);
    expect(call.argv.join(" ")).not.toMatch(/Summarize|dangerously|--continue|-c |remote|add-dir/u);
    expect(call.cwd).toBe(await import("node:fs/promises").then((fs) => fs.realpath(f.work)));
    // The OS may add its own process variables (macOS: __CF_USER_TEXT_ENCODING); nothing else passes.
    expect(call.envKeys.filter((key: string) => !key.startsWith("__CF_"))).toEqual(["HOME", "NO_COLOR", "PATH", "TERM"]);
    const message = JSON.parse(call.stdin.trim());
    expect(message).toMatchObject({ event: "user", message: { content: expect.stringContaining("Summarize the fictional notes.") } });
    expect(message.message.content).toContain("<operator-instructions>\nYou are Morgan's fictional builder.");
    // Tool names only: parameters and outputs never reach the parent's stream.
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

  it("continues the exact bound conversation from the same folder and counts each turn's share of cumulative usage once", async () => {
    const f = await setup({ scenario: [{}, { usage: { input_tokens: 250, output_tokens: 70, thinking_tokens: 50, cache_read_tokens: 2_000, total_tokens: 320 } }] });
    const { agent, manage } = f.tools();
    const first = await agent.execute("c1", { name: "builder", prompt: "Start.", persist: true, id: "builder-1" });
    expect(first.details.subagent.instance).toMatchObject({ id: "builder-1", turns: 1 });
    const second = await manage.execute("c2", { id: "builder-1", message: "Continue." });
    expect(second.details.subagent.status).toBe("ok");
    const calls = await f.calls();
    expect(calls[1].argv.slice(-2)).toEqual(["--conversation", "conv-0001-fictional"]);
    expect(calls[1].cwd).toBe(calls[0].cwd);
    expect(JSON.parse(calls[1].stdin).message.content).not.toContain("<operator-instructions>");
    // The result is cumulative; the follow-up counts only its own share, which matches its step usage.
    const completions = f.events.filter((event) => event.phase === "agent_completed");
    expect(completions[1].subagent.usage).toEqual({ input: 250, output: 70, cacheRead: 2_000, cacheWrite: 0 });
    expect(completions[1].subagent.reasoning).toBe(50);
    expect(completions[1].subagent.costUsd).toBeCloseTo((250 * 0.3 + 70 * 2.5 + 2_000 * 0.03) / 1_000_000, 12);
    const record = await f.instances.get("builder-1");
    expect(record?.usage).toMatchObject({ input: 1250, output: 370, cacheRead: 2_400 });
    expect(record?.usage.costUsd).toBeGreaterThan(0);
    expect(record?.definition).toEqual(expect.objectContaining({ antigravity: expect.objectContaining({ mode: "accept-edits" }) }));
    expect(record?.definition).not.toHaveProperty("model");
    // Close retires the binding; reusing the id starts a new conversation.
    await manage.execute("c3", { id: "builder-1", close: true });
    await f.scenario({});
    await agent.execute("c4", { name: "builder", prompt: "Again.", persist: true, id: "builder-1" });
    expect((await f.calls()).at(-1).argv).not.toContain("--conversation");
  });

  it("reports lost continuity and sends nothing when Antigravity resumes a different conversation", async () => {
    const f = await setup({ scenario: [{}, { initConversationId: "conv-9999-other" }] });
    const { agent, manage } = f.tools();
    await agent.execute("c1", { name: "builder", prompt: "Start.", persist: true, id: "lost-1" });
    const second = await manage.execute("c2", { id: "lost-1", message: "Continue." });
    expect(second.details.subagent.status).toBe("failed");
    // Seen at init: stopped before the other conversation could do anything.
    expect(second.content[0].text).toContain("session_continuity_lost");
    expect(second.content[0].text).toContain("resumed a different conversation");
    expect(await f.received(2)).toBe("");
    expect((await f.instances.get("lost-1"))?.recovery).toMatchObject({ continuity: "lost" });
  });

  it("uses nothing from steps or a result in another conversation than the one init proved", async () => {
    const f = await setup({ scenario: { conversationId: "conv-9999-other", steps: [{ id: "x", name: "view_file" }] } });
    const result = await f.tools().agent.execute("f1", { name: "builder", prompt: "Go.", persist: true, id: "fence-1" });
    expect(result.details.subagent.status).toBe("failed");
    expect(result.content[0].text).toContain("different conversation than the one it started");
    expect(result.content[0].text).not.toContain("Fictional answer.");
    expect(f.events.filter((event) => event.phase === "agent_completed").at(-1).subagent).not.toHaveProperty("usage");
    expect(f.events.some((event) => JSON.stringify(event).includes("view_file"))).toBe(false);
    expect((await f.instances.get("fence-1"))?.recovery).toMatchObject({ continuity: "unknown" });
    // A result naming another conversation keeps the fenced steps' spend as a floor but none of its prose.
    await f.scenario({ resultConversationId: "conv-9999-other" });
    const foreign = await f.tools().agent.execute("f2", { name: "builder", prompt: "Go." });
    expect(foreign.content[0].text).not.toContain("Fictional answer.");
    expect(f.events.filter((event) => event.phase === "agent_completed").at(-1).subagent).toMatchObject({ costUsd: null, knownCostUsd: expect.any(Number) });
  });

  it("certifies only a successful result with a clean exit, and keeps a follow-up's own conversation unproven otherwise", async () => {
    const f = await setup({ scenario: [{ exitCode: 1 }, {}, { status: "INTERRUPTED", response: "" }] });
    const { agent, manage } = f.tools();
    const dirty = await agent.execute("x1", { name: "builder", prompt: "Start.", persist: true, id: "exit-1" });
    expect(dirty.details.subagent.status).toBe("failed");
    expect(dirty.content[0].text).toContain("reported success but exited with code 1");
    expect((await f.instances.get("exit-1"))?.recovery).toMatchObject({ continuity: "unknown" });
    await agent.execute("x2", { name: "builder", prompt: "Start.", persist: true, id: "exit-2" });
    const interrupted = await manage.execute("x3", { id: "exit-2", message: "Continue." });
    expect(interrupted.details.subagent.status).toBe("failed");
    expect((await f.instances.get("exit-2"))?.recovery).toMatchObject({ continuity: "unknown" });
  });

  it("never claims retained continuity for an unbound first failure or interrupted work", async () => {
    const f = await setup({ scenario: { status: "ERROR", error: "authentication required for /Users/example/.gemini", exitCode: 1, response: "" } });
    const { agent, manage } = f.tools();
    const result = await agent.execute("c1", { name: "builder", prompt: "Start.", persist: true, id: "first-fail" });
    expect(result.details.subagent.status).toBe("failed");
    expect(result.content[0].text).toContain("Antigravity CLI error: authentication required");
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
    const refused = await f.tools(native).manage.execute("c2", { id: "drift-1", message: "Continue." });
    expect(refused.details.subagent.status).toBe("failed");
    expect(refused.content[0].text).toContain("no longer runs in Antigravity CLI");
    expect((await f.calls())).toHaveLength(1);
    // A changed mode is permission drift for a running conversation: refused, nothing runs.
    await f.tools().agent.execute("c1b", { name: "builder", prompt: "Start.", persist: true, id: "drift-2" });
    const widened = f.rebuild({ definitions: [{ ...profile, antigravityMode: "auto" }] });
    const drifted = await f.tools(widened).manage.execute("c2b", { id: "drift-2", message: "Continue." });
    expect(drifted.content[0].text).toContain("changed since this subagent started");
    expect((await f.calls())).toHaveLength(2);
    const closed = await f.tools(native).manage.execute("c3", { id: "drift-1", close: true });
    expect(closed.content[0].text).toContain("closed");
    // Instructions and the time per run are part of what the conversation was started with.
    for (const [id, next] of [["drift-3", { prompt: "You are a different fictional builder." }], ["drift-4", { timeoutMs: 120_000 }]] as const) {
      await f.tools().agent.execute(`${id}a`, { name: "builder", prompt: "Start.", persist: true, id });
      const changed = await f.tools(f.rebuild({ definitions: [{ ...profile, ...next }] })).manage.execute(`${id}b`, { id, message: "Continue." });
      expect(changed.content[0].text).toContain("changed since this subagent started");
    }
    // A replaced executable is not the CLI this conversation started with.
    await f.tools().agent.execute("c5", { name: "builder", prompt: "Start.", persist: true, id: "drift-5" });
    const runs = (await f.starts()).length;
    await writeFile(f.agy, `${await readFile(f.agy, "utf8")}\n// fictional update\n`);
    const replaced = await f.tools().manage.execute("c6", { id: "drift-5", message: "Continue." });
    expect(replaced.content[0].text).toContain("was updated or replaced since this instance started");
    expect(await f.starts()).toHaveLength(runs);
  });

  it("keeps the working folder inside the operator's roots and outside private state", async () => {
    const f = await setup();
    const { agent } = f.tools();
    const outside = await mkdtemp(resolve(process.cwd(), "node_modules/.antigravity-outside-")); roots.push(outside);
    const escape = resolve(f.work, "escape"); await symlink(outside, escape);
    for (const workdir of [outside, escape, "relative/folder"]) {
      const result = await agent.execute(`w-${workdir}`, { name: "builder", prompt: "Go.", workdir });
      expect(result.details.subagent.status).toBe("failed");
    }
    const inside = resolve(f.work, "project"); await mkdir(inside);
    const ok = await agent.execute("w-ok", { name: "builder", prompt: "Go.", workdir: inside });
    expect(ok.details.subagent.status).toBe("ok");
    expect((await f.calls()).map((call) => call.cwd)).toHaveLength(1);
    // Private state inside or around the folder refuses it, with or without a sandbox.
    const state = resolve(f.work, ".mono-agent"); await mkdir(resolve(state, "sessions"), { recursive: true });
    for (const workdir of [f.work, state, resolve(state, "sessions")]) {
      const refused = await agent.execute(`p-${workdir}`, { name: "builder", prompt: "Go.", workdir });
      expect(refused.content[0].text).toContain("overlaps this agent's private state");
    }
    const sessions = resolve(inside, "history");
    const withSessions = buildSubagentsOptions(resolveJsonMonoAgentConfig({ cwd: f.root, json: { runtime: { model: "openai-codex:gpt-5.5", workspace: f.work, session: { root: sessions } },
      context: { identityPath: "IDENTITY.md" }, artifacts: { dir: resolve(f.root, "artifacts") },
      subagents: { enabled: true, antigravity: { command: f.agy, roots: [f.work] }, definitions: [profile] } } as never }),
    { runtime: {} as never, baseModel: f.config.runtime.model, env: f.env, privateRoots: async () => [resolve(inside, "jobs-state")] }) as { subagents: Record<string, unknown> };
    for (const workdir of [inside, resolve(inside, "jobs-state")]) {
      await mkdir(workdir, { recursive: true });
      const refused = await f.tools(withSessions.subagents).agent.execute(`s-${workdir}`, { name: "builder", prompt: "Go.", workdir });
      expect(refused.content[0].text).toContain("overlaps this agent's private state");
    }
    expect((await f.starts())).toHaveLength(1);
    await expect(agent.execute("w-native", { name: "native", prompt: "Go.", workdir: inside })).rejects.toThrow(/only applies to an Antigravity CLI profile/u);
  });

  it("refuses the tool-history folder beside custom artifacts and a split workspace's .env, before the CLI starts", async () => {
    const f = await setup();
    // Custom artifacts: their history sibling is private, and nothing else private overlaps it.
    const state = resolve(f.root, "fictional-state");
    const history = resolve(state, "history", "project"); const clean = resolve(state, "project");
    await mkdir(history, { recursive: true }); await mkdir(clean, { recursive: true });
    const custom = (buildSubagentsOptions(resolveJsonMonoAgentConfig({ cwd: f.root, json: { runtime: { model: "openai-codex:gpt-5.5", workspace: f.work },
      context: { identityPath: "IDENTITY.md" }, artifacts: { dir: resolve(state, "artifacts") },
      subagents: { enabled: true, antigravity: { command: f.agy, roots: [f.work, state] }, definitions: [profile] } } as never }),
    { runtime: {} as never, baseModel: f.config.runtime.model, env: f.env }) as { subagents: Record<string, unknown> }).subagents;
    const { agent } = f.tools(custom);
    for (const workdir of [resolve(state, "history"), history]) {
      const refused = await agent.execute(`h-${workdir}`, { name: "builder", prompt: "Go.", workdir });
      expect(refused.content[0].text).toContain("overlaps this agent's private state");
    }
    expect(await f.starts()).toHaveLength(0);
    expect((await agent.execute("h-clean", { name: "builder", prompt: "Go.", workdir: clean })).details.subagent.status).toBe("ok");
    expect(await f.starts()).toHaveLength(1);
    // A workspace apart from the agent folder: its existing .env refuses any folder containing it, by any spelling.
    await writeFile(resolve(f.work, ".env"), "FICTIONAL_TOKEN=not-a-secret\n");
    const alias = resolve(f.root, "work-alias"); await symlink(f.work, alias);
    const project = resolve(f.work, "project"); await mkdir(project);
    const split = f.tools(f.rebuild({ antigravity: { command: f.agy, roots: [f.work, alias] } })).agent;
    for (const workdir of [f.work, alias]) {
      const refused = await split.execute(`e-${workdir}`, { name: "builder", prompt: "Go.", workdir });
      expect(refused.content[0].text).toContain("overlaps this agent's private state");
    }
    expect(await f.starts()).toHaveLength(1);
    expect((await split.execute("e-clean", { name: "builder", prompt: "Go.", workdir: project })).details.subagent.status).toBe("ok");
    expect(await f.starts()).toHaveLength(2);
  });

  it("refuses a model a pinned profile doesn't offer and reports a missing CLI without running anything", async () => {
    const f = await setup({ command: "/nonexistent/fictional/agy" });
    const { agent } = f.tools();
    await expect(agent.execute("e1", { name: "builder", prompt: "Go.", effort: "ultra" })).rejects.toThrow(/effort must be one of/u);
    const missing = await agent.execute("e2", { name: "builder", prompt: "Go." });
    expect(missing.details.subagent.status).toBe("failed");
    expect(missing.content[0].text).toContain("was not found at subagents.antigravity.command");
  });

  it("treats malformed, oversized or resultless streams as failures with unknown continuity", async () => {
    const f = await setup({ scenario: { raw: ["{not json"] } });
    const { agent } = f.tools();
    const malformed = await agent.execute("m1", { name: "builder", prompt: "Go.", persist: true, id: "bad-1" });
    expect(malformed.content[0].text).toContain("output stream was malformed");
    await f.scenario({ noResult: true });
    const none = await agent.execute("m2", { name: "builder", prompt: "Go." });
    expect(none.content[0].text).toContain("ended without a result");
    await f.scenario({ raw: [JSON.stringify({ event: "result", conversation_id: "conv-big-fictional", status: "SUCCESS", response: "x".repeat(300 * 1024) })] });
    const big = await agent.execute("m3", { name: "builder", prompt: "Go." });
    expect(big.content[0].text.slice(0, 2000)).toContain("exceeded the limit");
    await f.scenario({ status: "WAITING", response: "" });
    const waiting = await agent.execute("m4", { name: "builder", prompt: "Go." });
    expect(waiting.content[0].text).toContain("approval or input that a headless run cannot give");
  });

  it("runs detached in the same job lifecycle with an Antigravity CLI label, progress, usage and owned process", async () => {
    const f = await setup({ scenario: { steps: [{ id: "a", name: "write_to_file" }] } });
    const { agent } = f.tools();
    const started = await agent.execute("b1", { name: "builder", prompt: "Background work.", persist: true, background: true, id: "bg-1", description: "Fictional background" });
    const job = await delivered(f.service, started.details.jobId);
    expect(job.state).toBe("succeeded");
    if (job.kind !== "internal") throw new Error("expected internal job");
    expect(job.subagentProgress).toMatchObject({ profile: "builder", runner: "antigravity-cli", pricedAs: "google:gemini-2.5-flash", toolCalls: 1,
      usage: { input: 1000, output: 300, cacheRead: 400, cacheWrite: 0, reasoning: 200 }, route: { requested: { model: "gemini-2.5-flash", effort: "high" } } });
    expect(job.subagentProgress?.costUsd).toBeGreaterThan(0);
    expect(job.subagentProgress?.recent[0]).toEqual(expect.objectContaining({ toolName: "write_to_file", status: "complete" }));
    expect(job.subagentProgress?.recent[0]).not.toHaveProperty("argsSummary");
    expect((await f.calls())[0].envKeys).not.toContain("GEMINI_API_KEY");
  }, 30_000);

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

  it("counts a repeated DONE step once and still settles an intermediate error step as success", async () => {
    const f = await setup({ scenario: { repeatDone: true, errorStep: true } });
    const result = await f.tools().agent.execute("u1", { name: "builder", prompt: "Go." });
    expect(result.details.subagent.status).toBe("ok");
    expect(result.content[0].text).toContain("1 intermediate error step");
    expect(completedOf(f).subagent.usage).toEqual({ input: 1000, output: 300, cacheRead: 400, cacheWrite: 0 });
  });

  it("counts step usage that disagrees with the result as a known floor, and prices a lone result as a whole run", async () => {
    const f = await setup({ scenario: { stepUsage: { input_tokens: 10, output_tokens: 5, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 15 } } });
    const disagreed = await f.tools().agent.execute("u2", { name: "builder", prompt: "Go." });
    expect(disagreed.content[0].text).toContain("known minimum");
    expect(completedOf(f).subagent).toMatchObject({ usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 }, costUsd: null, knownCostUsd: expect.any(Number) });
    await f.scenario({ noStepUsage: true });
    await f.tools().agent.execute("u2b", { name: "builder", prompt: "Go." });
    expect(completedOf(f).subagent.usage).toEqual({ input: 1000, output: 300, cacheRead: 400, cacheWrite: 0 });
    expect(completedOf(f).subagent.costUsd).toBeGreaterThan(0);
  });

  it("never drops settled requests or reuses a stale baseline across follow-ups", async () => {
    const turn = (input: number) => ({ input_tokens: input, output_tokens: 10, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: input + 10 });
    // A: result without usage. B: steps only. C: a normal turn. D: a total that contradicts its own positive steps.
    const f = await setup({ scenario: [{ usage: turn(100), resultUsage: null }, { usage: turn(200), resultUsage: null }, { usage: turn(300) }, { usage: turn(400), resultUsage: turn(0) }, { usage: turn(500) }] });
    const { agent, manage } = f.tools();
    await agent.execute("b1", { name: "builder", prompt: "Start.", persist: true, id: "base-1" });
    for (const [index, message] of ["B", "C", "D", "E"].entries()) {
      const result = await manage.execute(`b${index + 2}`, { id: "base-1", message });
      expect(result.details.subagent.status).toBe("ok");
    }
    const inputs = f.events.filter((event) => event.phase === "agent_completed").map((event) => event.subagent.usage?.input);
    // Each turn counts exactly its own requests: no baseline existed for C or E, and D's zero total never wins.
    expect(inputs).toEqual([100, 200, 300, 400, 500]);
    expect((await f.instances.get("base-1"))?.usage.input).toBe(1_500);
    const binding = JSON.parse(await readFile(antigravityBindingPath((await f.instances.get("base-1"))!.sessionId, (await f.instances.get("base-1"))!.sessionsRoot), "utf8"));
    // D's backwards total was not kept as a baseline; E's own total is the next one.
    expect(binding.lastUsage).toMatchObject({ input: 1_500 });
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

  it("prices an unpinned profile at the model its init reported, or unknown when that model has no known rates", async () => {
    const f = await setup({ profile: { antigravityModel: undefined, effort: undefined }, scenario: { initModel: "gemini-2.5-flash" } });
    const priced = await f.tools().agent.execute("d1", { name: "builder", prompt: "Go." });
    expect((await f.calls()).at(-1).argv).not.toContain("--model");
    expect(priced.details.subagent).toMatchObject({ status: "ok", pricedAs: "google:gemini-2.5-flash" });
    expect(completedOf(f).subagent.costUsd).toBeCloseTo((1000 * 0.3 + 300 * 2.5 + 400 * 0.03) / 1_000_000, 12);
    await f.scenario({ initModel: "example-model-1" });
    const unknown = await f.tools().agent.execute("d2", { name: "builder", prompt: "Go." });
    expect(unknown.details.subagent.status).toBe("ok");
    expect(unknown.details.subagent).not.toHaveProperty("pricedAs");
    expect(completedOf(f).subagent.costUsd).toBeNull();
  });

  it("keeps the spend of a failed run that still reported usage", async () => {
    const f = await setup({ scenario: { status: "ERROR", error: "fictional model unavailable", response: "" } });
    const result = await f.tools().agent.execute("u3", { name: "builder", prompt: "Go." });
    expect(result.details.subagent.status).toBe("failed");
    expect(completedOf(f).subagent.usage).toEqual({ input: 1000, output: 300, cacheRead: 400, cacheWrite: 0 });
    expect(completedOf(f).subagent.costUsd).toBeGreaterThan(0);
  });

  it("counts settled requests of a run without a result as a known floor, never a total", async () => {
    const f = await setup({ scenario: { noResult: true } });
    await f.tools().agent.execute("u4", { name: "builder", prompt: "Go." });
    expect(completedOf(f).subagent.costUsd).toBeNull();
    expect(completedOf(f).subagent.knownCostUsd).toBeGreaterThan(0);
    expect(completedOf(f).subagent.usage).toEqual({ input: 1000, output: 300, cacheRead: 400, cacheWrite: 0 });
  });

  it("stops at init, before sending the task, unless the CLI proves the selected model and the mode's permission level", async () => {
    const f = await setup();
    const cases = [
      [{ permissionMode: "always-proceed" }, "auto", "request-review permission mode"],
      [{ permissionMode: "always-proceed" }, "read-only", "request-review permission mode"],
      [{ permissionMode: "always-proceed" }, "accept-edits", "request-review permission mode"],
      // Skipped permissions must be visible as such; request-review there is a mismatch too.
      [{ permissionMode: "request-review" }, "skip-permissions", "always-proceed (skipped permissions)"],
      [{}, "accept-edits", undefined],
      [{}, "skip-permissions", undefined],
      [{ initModel: "example-other-model" }, "accept-edits", "selected model"],
      [{ initModel: null }, "accept-edits", "selected model"],
    ] as const;
    for (const [index, [scenario, mode, refusal]] of cases.entries()) {
      await f.scenario(scenario);
      const result = await f.tools(f.rebuild({ definitions: [{ ...profile, antigravityMode: mode }] })).agent.execute(`i${index}`, { name: "builder", prompt: "Fictional secret task." });
      const sent = await f.received(1);
      if (refusal === undefined) { expect(result.details.subagent.status).toBe("ok"); expect(sent).toContain("Fictional secret task."); continue; }
      expect(result.content[0].text).toContain(refusal);
      expect(result.content[0].text).toContain("before it received the task");
      expect(sent).toBe("");
    }
  });
});

describe("Antigravity CLI handshake", () => {
  const request = (f: Awaited<ReturnType<typeof setup>>, abortSignal: AbortSignal) => ({
    definition: { name: "builder", effort: "high", antigravity: { model: "gemini-2.5-flash", mode: "accept-edits" as const } },
    systemPrompt: profile.prompt, prompt: "Fictional secret task.", cwd: f.work, abortSignal, onEvent: () => undefined });
  const deps = (f: Awaited<ReturnType<typeof setup>>, initTimeoutMs?: number) => ({ config: f.config, env: f.env, privateRoots: async () => [],
    current: { systemPrompt: profile.prompt, effort: "high", antigravity: { model: "gemini-2.5-flash", mode: "accept-edits" as const } },
    ...(initTimeoutMs === undefined ? {} : { initTimeoutMs }) });

  it("stops a CLI that never reports init within the bound and sends it nothing", async () => {
    const f = await setup({ scenario: { noInit: true } });
    const started = Date.now();
    const result = await runAntigravityCli(request(f, new AbortController().signal), deps(f, 300));
    expect(result.error).toContain("before it received the task");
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

  it("refuses a sandbox runner that puts the CLI in a process group it cannot stop, before anything runs", async () => {
    const f = await setup();
    const cleanup = vi.fn(async () => undefined);
    const engine = { id: "srt", isAvailable: async () => true,
      prepareCommand: async (spec: { command: string; args?: readonly string[]; cwd?: string; env?: Record<string, string> }) =>
        ({ ...spec, args: spec.args ?? [], cwd: spec.cwd ?? f.work, sandboxed: true, separateProcessGroup: true as const, cleanup }) };
    const result = await runAntigravityCli({ ...request(f, new AbortController().signal), sandboxPolicy: createSandboxPolicy({ root: f.work }), sandboxEngine: engine }, deps(f));
    expect(result.error).toContain("could not be reliably stopped; nothing ran");
    expect(cleanup).toHaveBeenCalledOnce();
    expect(await f.starts()).toHaveLength(0);
  });
});

describe("Antigravity usage decomposition", () => {
  it("keeps cached input apart from input and thinking inside output when the total proves it", () => {
    // Synthetic: cached input larger than input, total = input + output.
    expect(decomposeAntigravityUsage({ input: 2_000, output: 60, thinking: 40, cacheRead: 9_000, total: 2_060 }))
      .toEqual({ input: 2_000, output: 60, cacheRead: 9_000, reasoning: 40, certain: true });
    expect(decomposeAntigravityUsage({ input: 100, output: 50, thinking: 30, cacheRead: 40, total: 180 }))
      .toEqual({ input: 100, output: 80, cacheRead: 40, reasoning: 30, certain: true });
    expect(decomposeAntigravityUsage({ input: 100, output: 50, cacheRead: 40, total: 190 }))
      .toEqual({ input: 100, output: 50, cacheRead: 40, certain: true });
  });
  it("keeps tokens but refuses certainty when categories cannot be proven", () => {
    expect(decomposeAntigravityUsage({ input: 100, output: 50 }).certain).toBe(false);
    expect(decomposeAntigravityUsage({ input: 100, output: 50, cacheRead: 40, total: 999 }).certain).toBe(false);
  });
});

describe("Antigravity CLI model choices, per-call route and modes", () => {
  const H = (effort: string) => ({ name: `hydrogen-${effort}`, model: "@antigravity-cli", antigravityModel: `gemini-4-hydrogen-${effort}` });
  const models = [{ name: "fable", model: "google:gemini-2.5-pro" }, { ...H("low"), label: "Gemini 4 Hydrogen (low)" }, H("medium"),
    { name: "example", model: "@antigravity-cli", antigravityModel: "gemini-2.5-flash" }];
  const chooser = { name: "builder", description: "Implements a fictional change.", prompt: "You are Morgan's fictional builder.", model: "@antigravity-cli", antigravityDefault: "hydrogen-low" };
  const narrow = { name: "narrow", description: "Fictional narrow helper.", prompt: "Help narrowly.", model: "@antigravity-cli", antigravityChoices: ["hydrogen-medium", "example"], antigravityDefault: "example" };
  const native = { name: "native", description: "Built-in helper.", prompt: "Help." };
  const argOf = (argv: readonly string[], flag: string) => argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined;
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
    expect(calls.map((call) => [argOf(call.argv, "--model"), argOf(call.argv, "--effort")])).toEqual([
      ["gemini-4-hydrogen-low", "low"], ["gemini-2.5-flash", "high"], ["gemini-4-hydrogen-medium", "medium"], ["gemini-2.5-flash", undefined]]);
    // Nothing unapproved, conflicting or crossing over is sent, and nothing starts.
    const started = (await f.starts()).length;
    await expect(agent.execute("x1", { name: "builder", prompt: "Go.", effort: "high" })).rejects.toThrow(/gemini-4-hydrogen-high, which is not an approved Antigravity CLI model/u);
    await expect(agent.execute("x2", { name: "builder", prompt: "Go.", model: "hydrogen-low", effort: "medium" })).rejects.toThrow(/conflicts/u);
    await expect(agent.execute("x3", { name: "narrow", prompt: "Go.", model: "hydrogen-low" })).rejects.toThrow(/not an approved Antigravity CLI model for "narrow"/u);
    await expect(agent.execute("x4", { name: "builder", prompt: "Go.", model: "fable" })).rejects.toThrow(/built-in model "fable" doesn't apply/u);
    await expect(agent.execute("x5", { name: "native", prompt: "Go.", model: "example" })).rejects.toThrow(/is an Antigravity CLI model; "native" runs on the built-in runtime/u);
    await expect(agent.execute("x6", { name: "builder", prompt: "Go.", model: "unknown-choice" })).rejects.toThrow(/unknown model/u);
    expect(await f.starts()).toHaveLength(started);
    // The tool tells the parent what it may choose.
    expect(agent.description).toContain("model: one of hydrogen-low (default), hydrogen-medium, example; effort within that model");
    expect(agent.parameters.properties.model.enum).toEqual(["fable", "example", "hydrogen-low", "hydrogen-medium"]);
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
    expect(agent.description).toContain("model: one of hydrogen (efforts low/medium/high; default, at low), example; effort within that model");
    expect(agent.description).toContain("model: one of hydrogen (efforts low/medium/high; default, at high), example; effort within that model");
    expect(agent.parameters.properties.model.enum).toEqual(["fable", "example", "hydrogen"]);
    const q = await agent.execute("g1", { name: "quick", prompt: "Go." });
    const d = await agent.execute("g2", { name: "deep", prompt: "Go." });
    expect([q.details.subagent.requested, d.details.subagent.requested]).toEqual([{ model: "gemini-4-hydrogen", effort: "low" }, { model: "gemini-4-hydrogen", effort: "high" }]);
    expect(q.details.subagent.pricedAs).toBe("google:gemini-4-hydrogen");
    // Per call: the effort alone, or the model with its effort; naming the model alone keeps the profile's own default.
    await agent.execute("g3", { name: "quick", prompt: "Go.", effort: "medium" });
    await agent.execute("g4", { name: "deep", prompt: "Go.", model: "hydrogen" });
    await agent.execute("g5", { name: "deep", prompt: "Go.", model: "hydrogen", effort: "low" });
    const started = (await f.starts()).length;
    await expect(agent.execute("x1", { name: "quick", prompt: "Go.", model: "hydrogen", effort: "xhigh" })).rejects.toThrow(/model "hydrogen" supports effort low, medium, high, not "xhigh"/u);
    await expect(agent.execute("x2", { name: "quick", prompt: "Go.", effort: "xhigh" })).rejects.toThrow(/supports effort low, medium, high, not "xhigh"/u);
    expect(await f.starts()).toHaveLength(started);
    // A persistent child: effort only, another model at the profile's default (never the previous effort), back at that default, then effort only again.
    await agent.execute("g6", { name: "deep", prompt: "Start.", persist: true, id: "family-1" });
    for (const [id, route] of [["g7", { effort: "low" }], ["g8", { model: "example" }], ["g9", { model: "hydrogen" }], ["g10", { effort: "medium" }]] as const) {
      await manage.execute(id, { id: "family-1", message: "Continue.", ...route });
    }
    const calls = (await f.calls()).map((call) => [argOf(call.argv, "--model"), argOf(call.argv, "--effort"), argOf(call.argv, "--conversation")]);
    expect(calls.slice(0, 5)).toEqual([["gemini-4-hydrogen-low", "low", undefined], ["gemini-4-hydrogen-high", "high", undefined], ["gemini-4-hydrogen-medium", "medium", undefined],
      ["gemini-4-hydrogen-high", "high", undefined], ["gemini-4-hydrogen-low", "low", undefined]]);
    const conversation = calls[6]![2];
    expect(calls.slice(5)).toEqual([["gemini-4-hydrogen-high", "high", undefined], ["gemini-4-hydrogen-low", "low", conversation], ["gemini-2.5-flash", "high", conversation],
      ["gemini-4-hydrogen-high", "high", conversation], ["gemini-4-hydrogen-medium", "medium", conversation]]);
    expect((await f.instances.get("family-1"))?.definition).toMatchObject({ effort: "medium", antigravity: { model: "gemini-4-hydrogen-medium" } });
    // The listing no longer offers medium: that effort stops running, a still-listed one runs.
    const { medium: _medium, ...narrower } = listed;
    const narrowed = f.tools(f.rebuild({ models: grouped.map((choice) => choice === family ? { ...family, antigravityEfforts: narrower } : choice), definitions: [quick, deep] }));
    const before = (await f.starts()).length;
    await expect(narrowed.manage.execute("g11", { id: "family-1", message: "Continue." })).rejects.toThrow(/no longer an approved Antigravity CLI model/u);
    expect(await f.starts()).toHaveLength(before);
    const lowered = await narrowed.manage.execute("g12", { id: "family-1", message: "Continue lower.", effort: "low" });
    expect(lowered.details.subagent.requested).toEqual({ model: "gemini-4-hydrogen", effort: "low" });
    expect(argOf((await f.calls()).at(-1).argv, "--model")).toBe("gemini-4-hydrogen-low");
  }, 30_000);

  it("keeps a follow-up on its own model listed at several efforts: no fallback from a revoked effort, effort-only to a still-approved one, profile default on a model change", async () => {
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
    expect((await f.calls()).map((call) => [argOf(call.argv, "--model"), argOf(call.argv, "--effort")])).toEqual([["example-nova-low", "low"], ["example-nova-medium", "medium"],
      ["gemini-4-hydrogen-xhigh", "xhigh"], ["example-nova-low", "low"], ["example-nova-medium", "medium"], ["example-nova-medium", "medium"]]);
    // Medium is no longer listed for nova. Naming the same model, or nothing, fails instead of falling back to another effort.
    const { medium: _medium, ...narrower } = novaEfforts;
    const narrowed = f.tools(f.rebuild({ models: [hydrogen, { ...nova, antigravityEfforts: narrower }], definitions: [mapper] }));
    const before = (await f.starts()).length;
    const kept = (await f.instances.get("nova-1"))?.definition;
    await expect(narrowed.manage.execute("n7", { id: "nova-1", message: "Same model.", model: "nova" })).rejects.toThrow(/model "nova" supports effort low, high, not "medium"; nothing ran/u);
    await expect(narrowed.manage.execute("n8", { id: "nova-1", message: "Continue." })).rejects.toThrow(/no longer an approved Antigravity CLI model/u);
    expect(await f.starts()).toHaveLength(before);
    expect((await f.instances.get("nova-1"))?.definition).toEqual(kept);
    // Changing only the effort to one still approved runs its exact ID, in the same conversation.
    const lowered = await narrowed.manage.execute("n9", { id: "nova-1", message: "Lower.", effort: "low" });
    expect(lowered.details.subagent.requested).toEqual({ model: "example-nova", effort: "low" });
    const last = (await f.calls()).at(-1);
    expect([argOf(last.argv, "--model"), argOf(last.argv, "--effort"), argOf(last.argv, "--conversation")]).toEqual(["example-nova-low", "low", argOf((await f.calls())[1].argv, "--conversation")]);
    expect((await f.instances.get("nova-1"))?.definition).toMatchObject({ effort: "low", antigravity: { model: "example-nova-low" } });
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
    expect(calls.map((call) => argOf(call.argv, "--conversation"))).toEqual([undefined, ...Array(4).fill("conv-0001-fictional")]);
    expect(calls.map((call) => [argOf(call.argv, "--model"), argOf(call.argv, "--effort")])).toEqual([["gemini-4-hydrogen-low", "low"], ["gemini-4-hydrogen-medium", "medium"],
      ["gemini-4-hydrogen-medium", "medium"], ["gemini-2.5-flash", undefined], ["gemini-2.5-flash", undefined]]);
    expect((await f.instances.get("route-1"))?.definition.antigravity).toMatchObject({ model: "gemini-2.5-flash", mode: "auto" });
    // Each turn is priced at its own model's rates; the earlier turns keep theirs.
    const costs = f.events.filter((event) => event.phase === "agent_completed").map((event) => event.subagent.costUsd);
    expect(costs[1]).toBeCloseTo(hydrogen(1000, 300, 400), 12);
    expect(costs[3]).toBeCloseTo((1000 * 0.3 + 300 * 2.5 + 400 * 0.03) / 1_000_000, 12);
    expect(costs[4]).toBeCloseTo(costs[3], 12);
    expect((await f.instances.get("route-1"))?.usage.costUsd).toBeCloseTo(costs.reduce((sum: number, cost: number) => sum + cost, 0), 12);
    await expect(manage.execute("p5", { id: "route-1", message: "Built-in?", model: "fable" })).rejects.toThrow(/doesn't apply/u);
    // Revoked by the operator: the selected model is no longer approved, so nothing runs.
    const revoked = f.tools(f.rebuild({ models: models.filter((choice) => choice.name !== "example"), definitions: [chooser, native] }));
    const started = (await f.starts()).length;
    await expect(revoked.manage.execute("p6", { id: "route-1", message: "Continue." })).rejects.toThrow(/is no longer an approved Antigravity CLI model/u);
    expect(await f.starts()).toHaveLength(started);
    expect((await f.instances.get("route-1"))?.definition.antigravity?.model).toBe("gemini-2.5-flash");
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
    await expect(later.manage.execute("s3", { id: "swap-1", message: "Use it.", model: "example" })).rejects.toThrow(/no longer names the same approved Antigravity CLI model/u);
    await expect(later.manage.execute("s4", { id: "swap-1", message: "Use the other.", model: "hydrogen-medium" })).rejects.toThrow(/no longer names the same/u);
    await expect(later.manage.execute("s5", { id: "swap-1", message: "Keep going." })).rejects.toThrow(/no longer an approved Antigravity CLI model/u);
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
    expect((await f.instances.get("route-bg"))?.definition.antigravity?.model).toBe("gemini-4-hydrogen-medium");
  }, 30_000);

  it("gives back the previous model and effort when a detached switch is cancelled before Antigravity starts", async () => {
    const f = await setup();
    const subagents = f.rebuild({ models, definitions: [chooser] });
    await f.tools(subagents).agent.execute("r1", { name: "builder", prompt: "Start.", persist: true, id: "rollback-1" });
    const before = (await f.instances.get("rollback-1"))!;
    expect(before.definition).toMatchObject({ effort: "low", antigravity: { model: "gemini-4-hydrogen-low" } });
    let release!: () => void; const gate = new Promise<void>((resolve) => { release = resolve; });
    let began!: () => void; const begun = new Promise<void>((resolve) => { began = resolve; });
    const gated = { ...f.instances, begin: async (...args: Parameters<typeof f.instances.begin>) => {
      const result = await f.instances.begin(...args); began(); await gate; return result;
    } };
    const started = (await f.starts()).length;
    const receipt = await f.tools(subagents, gated).manage.execute("r2", { id: "rollback-1", message: "Switch.", background: true, model: "example" });
    await begun;
    // Admitted on the new route, not yet started.
    expect((await f.instances.get("rollback-1"))?.definition.antigravity?.model).toBe("gemini-2.5-flash");
    await f.service.cancel(receipt.details.jobId);
    release();
    expect((await delivered(f.service, receipt.details.jobId)).state).toBe("cancelled");
    await vi.waitFor(async () => expect((await f.instances.get("rollback-1"))?.status).toBe("idle"), { timeout: 15_000 });
    expect(await f.starts()).toHaveLength(started);
    expect(await f.instances.get("rollback-1")).toMatchObject({ turns: before.turns, definition: before.definition });
    // The next follow-up runs on the restored route.
    await f.tools(subagents).manage.execute("r3", { id: "rollback-1", message: "Continue." });
    const last = (await f.calls()).at(-1);
    expect([argOf(last.argv, "--model"), argOf(last.argv, "--effort")]).toEqual(["gemini-4-hydrogen-low", "low"]);
  }, 40_000);

  it("sends each mode's own flags and deny rules, keeps the operator's denies and shows denied tools as failed", async () => {
    const f = await setup({ scenario: { steps: [{ id: "r", name: "view_file" }, { id: "w", name: "write_file" }] } });
    const json = { antigravity: { command: f.agy, roots: [f.work], deny: ["read_file(/fictional/secrets)"] } };
    const settings = (argv: readonly string[]) => JSON.parse(argOf(argv, "--settings")!);
    for (const mode of ["read-only", "accept-edits", "auto", "skip-permissions"]) {
      const result = await f.tools(f.rebuild({ ...json, definitions: [{ ...profile, antigravityMode: mode }] })).agent.execute(`mode-${mode}`, { name: "builder", prompt: "Go." });
      expect(result.details.subagent.status).toBe("ok");
    }
    const [readOnly, acceptEdits, auto, skip] = await f.calls();
    expect(settings(readOnly.argv)).toEqual({ agentMode: "", toolPermission: "request-review", allowNonWorkspaceAccess: false, enableTerminalSandbox: true,
      permissions: { deny: ["write_file(*)", "command(*)", "mcp(*)", "execute_url(*)", "download_url(*)", "read_url(*)", "read_file(/fictional/secrets)"] } });
    expect(readOnly.argv).not.toContain("--mode");
    expect(argOf(acceptEdits.argv, "--mode")).toBe("accept-edits");
    expect(settings(acceptEdits.argv)).toMatchObject({ agentMode: "accept-edits", toolPermission: "request-review", permissions: { deny: ["read_file(/fictional/secrets)"] } });
    expect(argOf(auto.argv, "--mode")).toBe("auto");
    expect(settings(auto.argv).agentMode).toBe("auto");
    expect(skip.argv).toContain("--dangerously-skip-permissions");
    expect(skip.argv).not.toContain("--mode");
    for (const call of [acceptEdits, auto]) expect(call.argv).not.toContain("--dangerously-skip-permissions");
    // Without operator denies, no permission list is sent outside read-only: your own lists stay as written.
    await f.scenario({});
    await f.tools(f.rebuild({ definitions: [{ ...profile, antigravityMode: "auto" }] })).agent.execute("plain-auto", { name: "builder", prompt: "Go." });
    expect(settings((await f.calls()).at(-1).argv)).not.toHaveProperty("permissions");
    // The denied write settled in ERROR: it is a failed tool, never a success.
    const readOnlyTools = f.events.filter((event) => event.type === "subagent_activity" && event.phase === "completed" && event.subagent.id === "mode-read-only");
    expect(readOnlyTools.map((event) => [event.name, event.isError])).toEqual([["builder▸view_file", false], ["builder▸write_file", true]]);
    expect(JSON.stringify(f.events)).not.toContain("secret-path");
  });
});

describe("Antigravity CLI model discovery", () => {
  it("lists the agent's own agy models only through the fixed command, as untrusted rows, and reports failures as unavailable", async () => {
    const { discoverAntigravityModels, parseAntigravityModelList } = await import("../subagents/antigravity-cli.js");
    const f = await setup();
    const open = { blocked: false };
    // Without a known, available boundary nothing runs.
    for (const sandbox of [undefined, { blocked: true }]) expect(await discoverAntigravityModels(f.config, sandbox, f.env)).toMatchObject({ status: "unavailable", reason: "sandbox", models: [] });
    expect(await f.starts()).toHaveLength(0);
    // The running agent's effective boundary and engine wrap the command, never the raw configured sandbox.
    const policy = { ...createSandboxPolicy({ root: f.work }), protectedRoots: [resolve(f.root, "jobs")] };
    const seen: unknown[] = [];
    const engine = { id: "fictional", isAvailable: async () => true,
      prepareCommand: async (command: { command: string; args?: readonly string[]; cwd?: string; env?: Record<string, string> }, used: unknown) => { seen.push(used); return { ...command, args: [...(command.args ?? [])], cwd: command.cwd!, sandboxed: true }; } };
    expect(await discoverAntigravityModels(f.config, { blocked: false, policy, engine: engine as never }, f.env)).toMatchObject({ status: "ok" });
    expect(seen).toEqual([policy]);
    const unwrapped = { ...engine, prepareCommand: async (command: { command: string; args?: readonly string[]; cwd?: string }) => ({ ...command, args: [...(command.args ?? [])], cwd: command.cwd!, sandboxed: false }) };
    expect(await discoverAntigravityModels(f.config, { blocked: false, policy, engine: unwrapped as never }, f.env)).toMatchObject({ status: "unavailable", reason: "sandbox" });
    await f.scenario({});
    const found = await discoverAntigravityModels(f.config, open, f.env);
    expect(found).toMatchObject({ status: "ok", models: [{ id: "gemini-4-hydrogen-low", label: "Gemini 4 Hydrogen (low)" }, { id: "gemini-4-hydrogen-medium" }, { id: "gemini-4-hydrogen-high" }, { id: "gemini-4-hydrogen-xhigh" }] });
    const [start] = await f.starts();
    expect(start.argv).toEqual(["models"]);
    expect(start.envKeys.filter((key: string) => !key.startsWith("__CF_"))).toEqual(["HOME", "NO_COLOR", "PATH", "TERM"]);
    // An empty private folder, removed afterwards; never the workspace.
    expect(start.cwd).toMatch(/mono-agent-agy-models-/u);
    await expect(readFile(resolve(start.cwd, "x")).catch((error) => error.code)).resolves.toBe("ENOENT");
    await f.scenario({ modelsOutput: "--model evil\tInjected\n" });
    expect(await discoverAntigravityModels(f.config, open, f.env)).toMatchObject({ status: "unavailable", reason: "invalid-output", models: [] });
    await f.scenario({ modelsExit: 3 });
    expect(await discoverAntigravityModels(f.config, open, f.env)).toMatchObject({ status: "unavailable", reason: "failed" });
    const missing = resolveJsonMonoAgentConfig({ cwd: f.root, json: { runtime: { model: "openai-codex:gpt-5.5", workspace: f.work }, context: { identityPath: "IDENTITY.md" },
      subagents: { enabled: true, antigravity: { command: "/nonexistent/fictional/agy" } } } as never });
    expect(await discoverAntigravityModels(missing, open, f.env)).toMatchObject({ status: "unavailable", reason: "not-found" });
    expect(parseAntigravityModelList("a-model\tLabel \u0007 with  space\n\nb.model\n")).toEqual([{ id: "a-model", label: "Label with space" }, { id: "b.model" }]);
    expect(parseAntigravityModelList("dup\nx\ndup\n")).toBeUndefined();
  });
});

describe("Antigravity CLI instance routes in the registry", () => {
  it("persists only an approved model and its own effort, never a built-in route, and survives a reopen", async () => {
    const root = await mkdtemp(resolve(process.cwd(), "node_modules/.antigravity-routes-")); roots.push(root);
    const choices = [{ name: "hydrogen-low", model: "gemini-4-hydrogen-low" }, { name: "hydrogen-medium", model: "gemini-4-hydrogen-medium" }, { name: "example", model: "gemini-2.5-flash" }];
    const definition = { name: "builder", description: "Fictional.", systemPrompt: "Build.", effort: "low", antigravity: { mode: "auto", model: "gemini-4-hydrogen-low", choices } };
    const open = () => createSubagentInstanceRegistry({ root, retireSession: async () => {} }).open("web:fictional-thread");
    const handle = await open();
    await handle.create({ id: "routed", name: "builder", systemPrompt: "Build.", definition } as never);
    await handle.begin("routed", undefined, undefined, undefined, { antigravityModel: "gemini-4-hydrogen-medium", effort: "medium" });
    await handle.finish("routed", { status: "ok" } as never);
    const reopened = await open();
    expect((await reopened.get("routed"))?.definition).toMatchObject({ effort: "medium", antigravity: { model: "gemini-4-hydrogen-medium", mode: "auto", choices } });
    for (const route of [{ antigravityModel: "gemini-4-hydrogen-high" }, { antigravityModel: "gemini-2.5-flash", effort: "ultra" },
      { antigravityModel: "gemini-4-hydrogen-low", effort: "high" }, { model: { provider: "google", model: "gemini-2.5-pro", reference: "google:gemini-2.5-pro" } }]) {
      await expect(reopened.begin("routed", undefined, undefined, undefined, route as never)).rejects.toThrow();
    }
    expect((await reopened.get("routed"))?.definition.antigravity?.model).toBe("gemini-4-hydrogen-medium");
    // A family choice approves just its listed efforts, persisted as each turn's exact ID.
    const family = { ...definition, effort: undefined, antigravity: { mode: "auto", model: "gemini-4-hydrogen-low", choices: [{ name: "hydrogen", model: "gemini-4-hydrogen", efforts: { low: "gemini-4-hydrogen-low", medium: "gemini-4-hydrogen-medium" } }] } };
    await reopened.create({ id: "family", name: "builder", systemPrompt: "Build.", definition: family } as never);
    await reopened.begin("family", undefined, undefined, undefined, { antigravityModel: "gemini-4-hydrogen-medium", effort: "medium" });
    await reopened.finish("family", { status: "ok" } as never);
    await expect((await open()).get("family").then((record) => record?.definition)).resolves.toMatchObject({ effort: "medium", antigravity: { model: "gemini-4-hydrogen-medium" } });
    await expect(reopened.begin("family", undefined, undefined, undefined, { antigravityModel: "gemini-4-hydrogen-high", effort: "high" })).rejects.toThrow();
    await expect(reopened.create({ id: "bad-family", name: "builder", systemPrompt: "Build.", definition: { ...family, antigravity: { ...family.antigravity, choices: [{ name: "x", model: "example-model", efforts: { ultra: "example-model-u" } }] } } } as never)).rejects.toThrow();
    // The same 32-choice limit as the configuration: a profile inheriting every approved model always fits.
    const many = (count: number) => Array.from({ length: count }, (_, i) => ({ name: `cli-${i}`, model: `example-model-${i}` }));
    const sized = (count: number) => ({ ...definition, effort: undefined, antigravity: { mode: "auto", model: "example-model-0", choices: many(count) } });
    await expect(reopened.create({ id: "wide", name: "builder", systemPrompt: "Build.", definition: sized(32) } as never)).resolves.toMatchObject({ id: "wide" });
    await expect(reopened.create({ id: "wider", name: "builder", systemPrompt: "Build.", definition: sized(33) } as never)).rejects.toThrow();
  });
});
