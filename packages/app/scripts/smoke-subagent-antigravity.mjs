// Antigravity CLI subagents through the real built host: configured run,
// instance registry, process jobs with owned processes, Agent/AgentManage.
// Run after: pnpm --filter '@mono-agent/app...' run build
//
//   node packages/app/scripts/smoke-subagent-antigravity.mjs            # --fake (default): scripted agy, no network
//   node packages/app/scripts/smoke-subagent-antigravity.mjs --real \
//     --command /absolute/path/to/agy --model <exact Antigravity model ID> --workdir /absolute/empty/scratch [--rates provider:model] --yes
//
// --real is operator-only: it runs the separately installed, signed-in official
// agy, spends that account's Antigravity quota, and sends only synthetic prompts.
// It pins --model exactly (there is no default model) and first proves that an
// unknown model ID fails instead of falling back. It never runs in CI.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { registerHooks } from "node:module";

const turnSourceRoot = new URL("../../turn/src/", import.meta.url).href;
const turnDistRoot = new URL("../../turn/dist/", import.meta.url).href;
registerHooks({ resolve(specifier, context, nextResolve) {
  const resolved = nextResolve(specifier, context);
  return resolved.url.startsWith(turnSourceRoot) ? { ...resolved, url: turnDistRoot + resolved.url.slice(turnSourceRoot.length) } : resolved;
} });

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const value = (name) => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined; };
const real = flag("--real");
if (real) {
  for (const [name, check] of [["--command", isAbsolute], ["--model", (v) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(v)], ["--workdir", isAbsolute]]) {
    if (!value(name) || !check(value(name))) { console.error(`--real requires ${name} (absolute path or exact model ID).`); process.exit(2); }
  }
  if (!flag("--yes")) {
    console.error(`--real will run ${value("--command")} with model ${value("--model")} in ${value("--workdir")} using your Antigravity sign-in and quota, with synthetic prompts only. Re-run with --yes.`);
    process.exit(2);
  }
}

const { resolveJsonMonoAgentConfig } = await import("@mono-agent/config");
const { createSandboxPolicy } = await import("@mono-agent/turn/host/sandbox");
const { buildSubagentsOptions } = await import("../dist/composition/configured-subagents.js");
const { createSubagentInstanceRegistry } = await import("../dist/subagents/subagent-instances.js");
const { createSubagentRecoveryAccess } = await import("../dist/subagents/subagent-recovery-access.js");
const { antigravityArgs, antigravityBindingPath, retireAntigravityBinding } = await import("../dist/subagents/antigravity-cli.js");
const { openProcessJobsService } = await import("../dist/process-jobs/process-jobs-service.js");
const { openProcessJobStore } = await import("../dist/process-jobs/process-jobs-store.js");
const { PROCESS_JOBS_DEFAULTS } = await import("../dist/process-jobs/process-jobs-config.js");
const { createAgentTool } = await import("../../turn/dist/tools/delegation/agent-tool.js");
const { createAgentManageTool } = await import("../../turn/dist/tools/delegation/agent-manage-tool.js");

const origin = { conversationId: "web:antigravity-smoke", baseConversationId: "web:antigravity-smoke", bucket: null, replyToConversationId: "web:antigravity-smoke",
  normalizedReplyTarget: "web:antigravity-smoke", runId: "parent", historyBoundary: "parent", channel: "web" };
async function until(check, ms = 120_000) {
  const deadline = Date.now() + ms;
  while (!await check()) { assert.ok(Date.now() < deadline, "bounded smoke deadline"); await new Promise((r) => setTimeout(r, 50)); }
}

const root = await mkdtemp(resolve(process.cwd(), "node_modules/.antigravity-smoke-"));
let service;
const evidence = { scenario: real ? "real-agy" : "fake-agy" };
try {
  const work = real ? resolve(value("--workdir")) : resolve(root, "work");
  await mkdir(work, { recursive: true });
  if (real && (await readdir(work)).length > 0) throw new Error("--workdir must be an empty scratch folder.");
  let command = value("--command");
  if (!real) {
    const bin = resolve(root, "bin"); await mkdir(bin);
    command = resolve(bin, "agy");
    await writeFile(command, `#!${process.execPath}\n${await readFile(new URL("../src/__tests__/fixtures/fake-agy.mjs", import.meta.url), "utf8")}`);
    await chmod(command, 0o755);
    await writeFile(resolve(bin, "scenario.json"), JSON.stringify([{ steps: [{ id: "1", name: "view_file" }] }, {}, { numTurns: 2 }, { delayMs: 300 }]));
  } else {
    // Signed-in check only; no prompt, no quota. Exit 0 means signed in.
    const status = spawnSync(command, ["login", "--status"], { stdio: "ignore", env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" } });
    if (status.status !== 0) throw new Error("agy is not signed in (agy login --status). Sign in interactively first.");
    // No fallback: an unknown model ID must fail rather than run on another model.
    const bogus = spawnSync(command, antigravityArgs({ model: "fictional-unknown-model-id", mode: "plan" }, undefined, undefined), {
      cwd: work, input: `${JSON.stringify({ event: "user", message: { content: "Reply with the word READY." } })}\n`, encoding: "utf8", timeout: 120_000,
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", NO_COLOR: "1", TERM: "dumb" } });
    const result = bogus.stdout.split("\n").filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return undefined; } }).find((e) => e?.event === "result" || e?.type === "result");
    evidence.unknownModel = { exitCode: bogus.status, status: (result?.result ?? result)?.status ?? null };
    assert.ok(bogus.status !== 0 || (result?.result ?? result)?.status !== "SUCCESS", "An unknown model ID must not succeed on a fallback model.");
    // Event shapes (key names and types only, never values) to confirm the parser's assumptions.
    const shape = spawnSync(command, antigravityArgs({ model: value("--model"), mode: "plan" }, undefined, undefined), {
      cwd: work, input: `${JSON.stringify({ event: "user", message: { content: "Reply with the word READY and nothing else." } })}\n`, encoding: "utf8", timeout: 300_000,
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", NO_COLOR: "1", TERM: "dumb" } });
    const keys = (v) => v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, x && typeof x === "object" && !Array.isArray(x) ? keys(x) : Array.isArray(x) ? "array" : typeof x])) : typeof v;
    const initEvent = shape.stdout.split("\n").map((line) => { try { return JSON.parse(line); } catch { return undefined; } }).find((e) => e?.event === "init");
    evidence.initModelMatchesPinned = initEvent?.init?.model === undefined ? "not reported" : initEvent.init.model === value("--model");
    evidence.initPermissionMode = initEvent?.init?.permission_mode ?? "not reported";
    evidence.eventShapes = [...new Map(shape.stdout.split("\n").filter(Boolean).map((line) => { try { const e = JSON.parse(line); const step = e.step_update ?? {}; return [String(e.event) + (step.step_type ? `:${step.step_type}:${step.state}` : ""), keys(e)]; } catch { return ["unparsed", "string"]; } })).entries()];
  }

  const stateDir = resolve(root, "jobs");
  const store = await openProcessJobStore(root, stateDir);
  service = await openProcessJobsService({ cwd: root, workspace: root, store, settings: { ...PROCESS_JOBS_DEFAULTS, configured: true, enabled: true, stateDir },
    registration: {}, attestRegistration: async () => ({}), wake: async () => ({ delivered: true }) });
  await service.activateWakes();
  const registryRoot = resolve(root, "children");
  const registry = createSubagentInstanceRegistry({ root: registryRoot, retireSession: (id, sessionsRoot) => retireAntigravityBinding(id, sessionsRoot),
    ...createSubagentRecoveryAccess({ service, privateRoots: async () => [stateDir, registryRoot], hostAccess: () => ({ workspace: work, readableRoots: [], sandboxPolicy: createSandboxPolicy({ root: work }) }) }),
    ownerForReservation: (jobId) => ({ jobId, storeRoot: stateDir }), resolveOwner: (identity) => service.resolveSubagentOwner(identity) });
  service.bindManagedSubagents({ root: registryRoot,
    verify: async (identity) => (await registry.open(identity.conversationId, { existingOnly: true })).verifyOwner(identity),
    publish: async (phase, publication) => (await registry.open(publication.identity.conversationId, { existingOnly: true })).publishOwned(phase, publication) });
  const instances = await registry.open(origin.conversationId);
  const config = resolveJsonMonoAgentConfig({ cwd: root, json: {
    runtime: { model: "openai-codex:gpt-5.5", workspace: work }, context: { identityPath: "IDENTITY.md" }, artifacts: { dir: resolve(root, "artifacts") },
    subagents: { enabled: true, antigravity: { command, roots: [work] }, definitions: [{ name: "antigravity-smoke", description: "Synthetic smoke helper.",
      prompt: "You are a synthetic smoke-test helper. Follow the task exactly.", model: "@antigravity-cli", antigravityMode: "plan", antigravityModel: value("--model") ?? "example-model-1",
      ...(value("--rates") === undefined ? {} : { antigravityRates: value("--rates") }) }] },
  } });
  const env = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" };
  const subagents = { ...buildSubagentsOptions(config, { runtime: {}, baseModel: config.runtime.model, env }).subagents, instances,
    backgroundSubagentController: service.internalController(origin, 0) };
  const context = { cwd: work, model: config.runtime.model, recoveryAccess: { workspace: work, readableRoots: [], sandboxPolicy: createSandboxPolicy({ root: work }) } };
  const agent = createAgentTool(subagents, context); const manage = createAgentManageTool(subagents, context);

  const oneShot = await agent.execute("one-shot", { name: "antigravity-smoke", prompt: "Reply with the single word READY." });
  evidence.oneShot = { status: oneShot.details.subagent.status, runner: oneShot.details.subagent.runner, pricedAs: oneShot.details.subagent.pricedAs ?? null };
  assert.equal(oneShot.details.subagent.runner, "antigravity-cli");
  const first = await agent.execute("persist-1", { name: "antigravity-smoke", persist: true, id: "smoke", prompt: "Remember the fictional code word kestrel. Reply OK." });
  const record = await instances.get("smoke");
  const binding = JSON.parse(await readFile(antigravityBindingPath(record.sessionId, record.sessionsRoot), "utf8"));
  const second = await manage.execute("persist-2", { id: "smoke", message: "What was the fictional code word? Reply with it only." });
  evidence.persistent = { first: first.details.subagent.status, second: second.details.subagent.status, conversationBound: typeof binding.conversationId === "string",
    secondAnswerMentionsCodeWord: /kestrel/iu.test(second.content[0].text), followUpUsage: (await instances.get("smoke")).usage };
  const bg = await manage.execute("persist-3", { id: "smoke", message: "Reply with DONE.", background: true });
  await until(async () => (await service.get(bg.details.jobId))?.wake.state === "delivered");
  const job = await service.get(bg.details.jobId);
  evidence.background = { state: job.state, runner: job.subagentProgress?.runner, usage: job.subagentProgress?.usage ?? null, costUsd: job.subagentProgress?.costUsd ?? null };
  await manage.execute("close", { id: "smoke", close: true });
  evidence.closedBindingRetired = !(await readFile(antigravityBindingPath(record.sessionId, record.sessionsRoot)).then(() => true, () => false));
  console.log(JSON.stringify(evidence, null, 2));
} finally {
  await service?.stop().catch(() => undefined);
  if (process.env.MONO_AGENT_KEEP_VERIFICATION_SCRATCH !== "1") await rm(root, { recursive: true, force: true });
}
