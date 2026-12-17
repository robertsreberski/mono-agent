// Antigravity CLI subagents through the real built host: configured run,
// instance registry, process jobs with owned processes, Agent/AgentManage.
// Run after: pnpm --filter '@mono-agent/app...' run build
//
//   node packages/app/scripts/smoke-subagent-antigravity.mjs            # --fake (default): scripted agy, no network
//   node packages/app/scripts/smoke-subagent-antigravity.mjs --real \
//     --command /absolute/path/to/agy --model <exact Antigravity model ID> --workdir /absolute/empty/scratch --yes
//
// Every check is an assertion: the script exits non-zero unless each run
// succeeded, the follow-up recalled the first turn's synthetic code word over
// the bound conversation, a detached follow-up settled with the Antigravity
// CLI label (and a positive estimated cost whenever the model's catalog rates
// are known automatically), and closing retired the binding.
//
// It also lists models once with a protected ACP session (no prompt) and, when
// --model is a verified effort variant (gemini-4-hydrogen-low, ...) whose
// sibling agy lists, approves that family as one model at just those two
// efforts and switches the persistent follow-up's effort (a separate field) in
// the same conversation; the detached follow-up must keep it. Profiles run read-only; skip-permissions never runs.
//
// --real is operator-only: it runs the separately installed, signed-in official
// agy on the pinned --model and at most that one listed sibling (no other model
// ID is ever sent), spends that account's Antigravity quota on four short
// synthetic turns, and never runs in CI. The negative checks (a different model
// or mode at setup, policy drift, another session) run only in --fake.
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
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
if (real && (flag("--fake") || flag("--srt"))) throw new Error("Choose only one smoke mode.");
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
const { createSandboxPolicy, createSrtSandboxEngine } = await import("@mono-agent/turn/host/sandbox");
const { buildSubagentsOptions, antigravityHostPrivateRoots } = await import("../dist/composition/configured-subagents.js");
const { createSubagentInstanceRegistry } = await import("../dist/subagents/subagent-instances.js");
const { createSubagentRecoveryAccess } = await import("../dist/subagents/subagent-recovery-access.js");
const { antigravityBindingPath, antigravityRatesReference, discoverAntigravityModels, retireAntigravityBinding } = await import("../dist/subagents/antigravity-cli.js");
const { antigravityModelVariant, antigravityVariantId, SUBAGENT_AGENT_DEFAULT } = await import("@mono-agent/contracts");
const { openProcessJobsService } = await import("../dist/process-jobs/process-jobs-service.js");
const { openProcessJobStore } = await import("../dist/process-jobs/process-jobs-store.js");
const { PROCESS_JOBS_DEFAULTS } = await import("../dist/process-jobs/process-jobs-config.js");
const { getPiBuiltinTools } = await import("../../turn/dist/tools/pi-tools.js");
const { createToolContext } = await import("@mono-agent/turn/tools");
const { monoSandboxImpl } = await import("../../turn/dist/host/sandbox/implementation.js");
const { acquireAgentRootOwnership, releaseAgentRootOwnershipWhenIdle } = await import("../dist/durable-state/agent-root-coordinator.js");
const { registerProcessJobsRoot } = await import("../dist/process-jobs/process-jobs-root-registry.js");
const { resolveProcessJobsProtectionPosture } = await import("../dist/process-jobs/process-jobs-protection.js");
const { effectiveSandboxBoundary } = await import("../dist/service/sandbox/effective-sandbox.js");

const origin = { conversationId: "web:antigravity-smoke", baseConversationId: "web:antigravity-smoke", bucket: null, replyToConversationId: "web:antigravity-smoke",
  normalizedReplyTarget: "web:antigravity-smoke", runId: "parent", historyBoundary: "parent", channel: "web" };
async function until(check, ms = 300_000) {
  const deadline = Date.now() + ms;
  while (!await check()) { assert.ok(Date.now() < deadline, "bounded smoke deadline"); await new Promise((r) => setTimeout(r, 50)); }
}

const root = await mkdtemp(resolve(process.cwd(), "node_modules/.antigravity-smoke-"));
let service, ownership;
const evidence = { scenario: real ? "real-agy" : "fake-agy" };
let failed = false;
try {
  const work = real ? resolve(value("--workdir")) : resolve(root, "work");
  await mkdir(work, { recursive: true });
  if (real && (await readdir(work)).length > 0) throw new Error("--workdir must be an empty scratch folder.");
  const env = { PATH: process.env.PATH ?? "", HOME: real ? process.env.HOME ?? "" : root };
  let command = value("--command");
  const bin = resolve(root, "bin");
  const scenario = async (next) => { await writeFile(resolve(bin, "scenario.json"), JSON.stringify(next)); await rm(resolve(bin, "count"), { force: true }); };
  // Exercise an unpinned stable version across discovery and every persistent turn.
  const compatible = { version: "2.0.0" };
  // Exactly one record per session/prompt received by the scripted server.
  const received = async () => (await readFile(resolve(bin, "calls.jsonl"), "utf8").catch(() => "")).split("\n").filter(Boolean)
    .filter((line) => JSON.parse(line).prompt?.length === 1).length;
  if (!real) {
    const folder = resolve(root, ".gemini", "antigravity-cli");
    await mkdir(folder, { recursive: true });
    await writeFile(resolve(folder, "settings.json"), JSON.stringify({ permissions: {
      deny: ["write_file(*)", "command(*)", "mcp(*)", "execute_url(*)", "download_url(*)", "read_url(*)"],
    } }), { mode: 0o600 });
    await mkdir(bin);
    command = resolve(bin, "agy");
    await writeFile(command, `#!${process.execPath}\n${await readFile(new URL("../src/__tests__/fixtures/fake-agy.mjs", import.meta.url), "utf8")}`);
    await chmod(command, 0o755);
    await scenario(compatible);
  }

  const stateDir = real ? resolve(root, "jobs") : resolve(work, ".mono-agent", "process-jobs");
  if (!real) ownership = await acquireAgentRootOwnership(work, { homeDir: root });
  const registration = real ? undefined : await registerProcessJobsRoot({ agentRoot: work, workspace: work, stateDir, coordinator: ownership.coordinator });
  const store = await openProcessJobStore(root, stateDir);
  const settings = { ...PROCESS_JOBS_DEFAULTS, configured: true, enabled: true, stateDir, unsafeAllowUnprotectedState: !real };
  service = await openProcessJobsService({ cwd: real ? root : work, workspace: real ? root : work, store, settings,
    ...(real ? { registration: {}, attestRegistration: async () => ({}) } : { registration }), wake: async () => ({ delivered: true }) });
  await service.activateWakes();
  const registryRoot = resolve(root, "children");
  const registry = createSubagentInstanceRegistry({ root: registryRoot, retireSession: (id, sessionsRoot) => retireAntigravityBinding(id, sessionsRoot),
    ...createSubagentRecoveryAccess({ service, privateRoots: async () => [stateDir, registryRoot], hostAccess: () => ({ workspace: work, readableRoots: [], sandboxPolicy: createSandboxPolicy({ root: work }) }) }),
    ownerForReservation: (jobId) => ({ jobId, storeRoot: stateDir }), resolveOwner: (identity) => service.resolveSubagentOwner(identity) });
  service.bindManagedSubagents({ root: registryRoot,
    verify: async (identity) => (await registry.open(identity.conversationId, { existingOnly: true })).verifyOwner(identity),
    publish: async (phase, publication) => (await registry.open(publication.identity.conversationId, { existingOnly: true })).publishOwned(phase, publication) });
  const instances = await registry.open(origin.conversationId);
  const model = real ? value("--model") : "gemini-4-hydrogen-low";
  if (flag("--rates")) throw new Error("--rates was removed: Antigravity CLI usage is priced automatically from the model that ran.");
  // The fake path exercises the validated explicit off exception with actual
  // retained roots. Never create a job store under an operator's workspace.
  const base = { sandbox: { mode: "off" }, runtime: { model: "openai-codex:gpt-5.5", workspace: work }, context: { identityPath: "IDENTITY.md" }, artifacts: { dir: resolve(root, "artifacts") } };
  // Discovery: one ACP new/close exchange, no prompt and no model use.
  const discovery = await discoverAntigravityModels(resolveJsonMonoAgentConfig({ cwd: root, json: { ...base, subagents: { enabled: true, antigravity: { command, roots: [work] } } } }),
    // Like this smoke's own runs: no agent sandbox. The host passes its running boundary instead.
    { blocked: false }, env);
  evidence.discovery = { status: discovery.status, count: discovery.models.length, listsPinned: discovery.models.some((entry) => entry.id === model) };
  assert.equal(discovery.status, "ok", "ACP listed the installed models");
  assert.ok(evidence.discovery.listsPinned, "ACP lists the pinned model");
  // A verified variant family switches effort by choosing its approved sibling; only IDs agy itself listed are approved here.
  const variant = antigravityModelVariant(model);
  const siblingId = variant === undefined ? undefined : antigravityVariantId(variant.family, variant.effort === "low" ? "medium" : "low");
  const sibling = siblingId !== undefined && discovery.models.some((entry) => entry.id === siblingId) ? siblingId : undefined;
  const switchEffort = sibling === undefined ? undefined : antigravityModelVariant(sibling).effort;
  if (!real) {
    const steps = [{ id: "1", kind: "read", start: { rawInput: { AbsolutePath: "orbit.md", systemPrompt: "private-fixture" } },
      updates: [{ rawOutput: { text: "sunrise", opaque: "private-fixture" } }], finish: { rawOutput: null } }];
    const bigRead = { id: "large", kind: "read", resultBytes: 9 * 1024 * 1024 };
    await scenario([{ ...compatible, steps: [...steps, bigRead] }, compatible, compatible, { ...compatible, steps, delayMs: 300 }]);
  }
  function delegate(config, runtime, onEvent, runtimeForModel, sandboxEngine, parent = { model: config.runtime.model }) {
    const registry = registration?.snapshot;
    const posture = registry && resolveProcessJobsProtectionPosture({ settings: { ...settings, unsafeAllowUnprotectedState: !sandboxEngine }, registry, coreConfig: config });
    const policy = registry ? effectiveSandboxBoundary({ config, posture, protectedRoots: registry.protectedRoots }).policy : config.sandbox;
    if (registry) assert.equal(posture.kind, sandboxEngine ? "srt-protected" : "unsafe-unprotected");
    const subagents = { ...buildSubagentsOptions(config, { runtime, runtimeForModel, baseModel: parent.model, env,
      ...(registry ? { privateRoots: antigravityHostPrivateRoots(config, registry, posture) } : {}) }).subagents,
      instances, backgroundSubagentController: service.internalController(origin, 0) };
    const ctx = createToolContext({ workspace: work, sandbox: monoSandboxImpl, sandboxPolicy: policy, sandboxEngine });
    const offered = getPiBuiltinTools(["Agent", "AgentManage"], { subagents, ctx, onEvent, cwd: work,
      subagentContext: { cwd: work, ...parent } });
    return { agent: offered.find((tool) => tool.name === "Agent"), manage: offered.find((tool) => tool.name === "AgentManage") };
  }
  const tools = (definition = {}, onEvent, sandbox, engine) => {
    // One model approved with just the pinned effort and its listed sibling (each its exact listed ID); the profile defaults to the pinned effort.
    const choices = sibling === undefined ? undefined : [{ name: "smoke-family", model: "@antigravity-cli", antigravityModel: variant.family,
      antigravityEfforts: { [variant.effort]: model, [switchEffort]: sibling } }];
    const config = resolveJsonMonoAgentConfig({ cwd: root, json: { ...base, ...(sandbox ? { sandbox } : {}),
      subagents: { enabled: true, antigravity: { command, roots: [work] }, ...(choices === undefined ? {} : { models: choices }), definitions: [{ name: "antigravity-smoke", description: "Synthetic smoke helper.",
        prompt: "You are a synthetic smoke-test helper. Follow the task exactly.", model: "@antigravity-cli", antigravityMode: "read-only",
        ...(choices === undefined ? { antigravityModel: model } : { effort: variant.effort }), ...definition }] },
    } });
    return { ...delegate(config, {}, onEvent, undefined, engine),
      priced: antigravityRatesReference(sibling ?? model) !== undefined };
  };
  const activity = [];
  const { agent, manage, priced } = tools({}, real ? undefined : (event) => activity.push(event));

  const oneShot = await agent.execute("one-shot", { name: "antigravity-smoke", prompt: "Reply with the single word READY." });
  evidence.oneShot = { status: oneShot.details.subagent.status, runner: oneShot.details.subagent.runner, pricedAs: oneShot.details.subagent.pricedAs ?? null };
  assert.equal(oneShot.details.subagent.status, "ok", "one-shot run failed: verify the supported CLI, saved settings and read-only deny coverage; no other mode is substituted");
  assert.equal(oneShot.details.subagent.runner, "antigravity-cli");
  const first = await agent.execute("persist-1", { workdir: work, name: "antigravity-smoke", persist: true, id: "smoke", prompt: "Remember the fictional code word kestrel. Reply OK." });
  assert.equal(first.details.subagent.status, "ok", "first persistent turn succeeded");
  const record = await instances.get("smoke");
  const binding = JSON.parse(await readFile(antigravityBindingPath(record.sessionId, record.sessionsRoot), "utf8"));
  assert.equal(binding.schema, "mono-agent.antigravity-binding.acp.v2");
  assert.ok(!("lastUsage" in binding), "per-prompt usage requires no baseline");
  // The follow-up also switches effort when a verified sibling was approved: same conversation, other model ID.
  const second = await manage.execute("persist-2", { id: "smoke", message: "What was the fictional code word? Reply with it only.", ...(switchEffort === undefined ? {} : { effort: switchEffort }) });
  evidence.routeSwitch = switchEffort === undefined ? "not offered (no verified sibling listed)" : { requested: second.details.subagent.requested ?? null };
  if (switchEffort !== undefined) assert.deepEqual(second.details.subagent.requested, { model: variant.family, effort: switchEffort }, "the follow-up ran on the same model at the switched effort");
  evidence.persistent = { first: first.details.subagent.status, second: second.details.subagent.status, conversationBound: typeof binding.conversationId === "string",
    secondAnswerMentionsCodeWord: /kestrel/iu.test(second.content[0].text), instanceUsage: (await instances.get("smoke")).usage };
  assert.equal(second.details.subagent.status, "ok", "follow-up succeeded");
  assert.ok(evidence.persistent.conversationBound, "the first turn bound its conversation");
  assert.ok(evidence.persistent.secondAnswerMentionsCodeWord, "the follow-up recalled the first turn's code word over the bound conversation");
  const bg = await manage.execute("persist-3", { id: "smoke", message: "Reply with DONE.", background: true });
  await until(async () => (await service.get(bg.details.jobId))?.wake.state === "delivered");
  const job = await service.get(bg.details.jobId);
  evidence.background = { state: job.state, runner: job.subagentProgress?.runner, requested: job.subagentProgress?.route?.requested ?? null, usage: job.subagentProgress?.usage ?? null, costUsd: job.subagentProgress?.costUsd ?? null, priced };
  // Omitted on the next follow-up: the instance keeps its last route.
  if (sibling !== undefined) assert.deepEqual(job.subagentProgress?.route?.requested, { model: variant.family, effort: switchEffort }, "the detached follow-up kept the switched effort");
  assert.equal(job.state, "succeeded", "detached follow-up succeeded");
  assert.equal(job.subagentProgress?.runner, "antigravity-cli");
  assert.ok(job.subagentProgress?.usage?.input > 0, "detached follow-up reported usage");
  if (priced) assert.ok(job.subagentProgress?.costUsd > 0, "catalog rates are known, so the detached follow-up has a positive estimated cost");
  else assert.equal(job.subagentProgress?.costUsd ?? null, null, "without known rates the cost is unknown, never zero");
  const closed = await manage.execute("close", { id: "smoke", close: true });
  evidence.closedBindingRetired = !(await readFile(antigravityBindingPath(record.sessionId, record.sessionsRoot)).then(() => true, () => false));
  assert.match(closed.content[0].text, /closed/u);
  assert.ok(evidence.closedBindingRetired, "closing retired the conversation binding");

  if (!real) {
    const { createConversationResponder } = await import("@mono-agent/conversation");
    const stream = [];
    await createConversationResponder({ harness: { async run(request) {
      for (const event of activity) request.onEvent(event);
      return { text: "ok", metadata: { runId: "parent", conversationId: request.conversationId, contextSources: [], contextSectionIds: [] } };
    } } }).respond({ conversationId: origin.conversationId, text: "Check.", metadata: { source: "web" }, abortSignal: new AbortController().signal },
      { append: async () => {}, event: async (event) => { stream.push(event); } });
    const completed = stream.find((event) => event.type === "tool_call_completed" && event.id === "agent:one-shot:agy-1");
    assert.equal(completed.arguments, "orbit.md");
    assert.equal(completed.content, "sunrise");
    assert.equal(job.subagentProgress.recent[0].argsSummary, "orbit.md");
    assert.equal(job.subagentProgress.recent[0].resultPreview, "sunrise");
    assert.doesNotMatch(JSON.stringify([activity, oneShot, first, second, bg]), /orbit\.md|sunrise|private-fixture/u);
    assert.doesNotMatch(JSON.stringify([stream, job]), /private-fixture/u);
    assert.equal(oneShot.details.subagent.toolCalls, 2);
    evidence.operatorPreviews = { foreground: true, detached: true, absentFromParent: true, largeResultMiB: 9 };
    const expected = (1000 * 1.5 + 300 * 7.5 + 400 * 0.075) / 1_000_000;
    assert.equal(await received(), 4, "discovery must not prompt");
    assert.equal(evidence.persistent.instanceUsage.input, 2000);
    assert.ok(Math.abs(evidence.persistent.instanceUsage.costUsd - 2 * expected) < 1e-12);
    assert.ok(Math.abs(evidence.background.costUsd - expected) < 1e-12);
    // Exercise both crossings only on synthetic transports. Never choose a
    // native provider or create an additional real prompt in --real mode.
    const { createMonoRuntime } = await import("@mono-agent/turn/host");
    const { createModels, fauxProvider, fauxText, fauxAssistantMessage } = await import("@earendil-works/pi-ai");
    const faux = fauxProvider({ provider: "openai-codex", models: [{ id: "gpt-5.5" }, { id: "gpt-5.4" }, { id: "gpt-5.3-codex" }], tokensPerSecond: undefined });
    const catalogue = createModels(); catalogue.setProvider(faux.provider);
    const native = createMonoRuntime({ workspace: work });
    const nativeInputs = [];
    try {
      faux.setResponses([0, 1, 2, 3, 4].map((turn) => (input) => {
        nativeInputs.push(JSON.stringify(input));
        return fauxAssistantMessage([fauxText(`Fictional checkpoint ${turn}.`)]);
      }));
      const prepare = native.prepareNativeDispatch.bind(native);
      const runtimeForModel = (target) => {
        assert.ok([base.runtime.model, "openai-codex:gpt-5.4"].includes(target.reference));
        return { ...native, run: () => { throw new Error("Unprepared native dispatch"); }, prepareNativeDispatch: (prompt, input) =>
          prepare(prompt, { ...input, piResolvedModel: faux.getModel(target.model), piResolvedModels: catalogue }) };
      };
      const initialModels = [{ name: "local", model: base.runtime.model }, { name: "external", model: "@antigravity-cli", antigravityModel: model }];
      const configFor = (models, mode = "read-only") => resolveJsonMonoAgentConfig({ cwd: root, json: { ...base, subagents: { enabled: true, antigravity: { command, roots: [work] }, models,
        definitions: [{ name: "reviewer", description: "Synthetic role.", prompt: "Check the example.", model: "@choices",
          modelChoices: "@all", defaultModel: "local", ...(mode === null ? {} : { antigravityMode: mode }) }] } } });
      const toolsFor = (models, mode) => {
        const { agent, manage } = delegate(configFor(models, mode), native, undefined, runtimeForModel);
        return { start: agent, follow: manage };
      };
      const { start, follow } = toolsFor(initialModels);
      const handoff = (result) => ({ from: result.details.subagent.switchStamp, completed: [], decisions: [], remaining: ["Check the example."] });
      const id = "mixed-smoke";
      const n = await start.execute("first", { name: "reviewer", persist: true, id, prompt: "native-canary" });
      assert.equal(n.details.subagent.status, "ok");
      const a = await follow.execute("outside", { id, message: "external-canary", model: "external", handoff: handoff(n) });
      assert.equal(a.details.subagent.status, "ok");
      const b = await follow.execute("return", { id, message: "Return to the first model.", model: "local", handoff: handoff(a) });
      assert.equal(b.details.subagent.status, "ok");
      const state = await instances.get(id);
      assert.equal(state.turns, 3);
      assert.equal(nativeInputs.length, 2);
      assert.doesNotMatch(nativeInputs[1], /native-canary|external-canary|Fictional checkpoint 0/u);
      assert.equal(await received(), 5);
      assert.doesNotMatch(await readFile(resolve(bin, "calls.jsonl"), "utf8"), /native-canary|Fictional checkpoint 0/u);
      evidence.explicitRole = { sources: [n, a, b].map((result) => result.details.subagent.selected.source), turns: state.turns, freshOnReturn: true };
      const laterModel = { name: "later", model: "openai-codex:gpt-5.4" };
      const updated = toolsFor([...initialModels, laterModel]);
      await assert.rejects(updated.follow.execute("old-later", { id, message: "Check the example.", model: "later" }), /does not approve/u);
      assert.equal(nativeInputs.length, 2);
      assert.equal((await updated.follow.execute("old-still-local", { id, message: "Keep the current route." })).details.subagent.status, "ok");
      const freshId = "all-models-fresh";
      const fresh = await updated.start.execute("fresh-later", { name: "reviewer", id: freshId, persist: true, model: "later", prompt: "Check the example." });
      assert.equal(fresh.details.subagent.selected.alias, "later");
      assert.equal(fresh.details.subagent.status, "ok");
      await assert.rejects(follow.execute("removed", { id: freshId, message: "Keep the current route." }), /grant or role defaults changed/u);
      const remapped = toolsFor([...initialModels, { ...laterModel, model: "openai-codex:gpt-5.3-codex" }]);
      await assert.rejects(remapped.follow.execute("remapped", { id: freshId, message: "Keep the current route." }), /grant or role defaults changed/u);
      assert.equal(nativeInputs.length, 4);
      assert.equal(await received(), 5);
      evidence.allModelSnapshots = { oldDeniedLater: true, oldKeptOriginal: true, freshUsedLater: true, removalAndRemapDenied: true };
      await updated.follow.execute("close-fresh", { id: freshId, close: true });
      await follow.execute("done", { id, close: true });

      // Same authored role: only the operator-approved inventory changes.
      const beforeExternal = toolsFor(initialModels.slice(0, 1), null);
      const originalId = "before-first-external";
      const original = await beforeExternal.start.execute("native-only", { name: "reviewer", id: originalId, persist: true, prompt: "Check the example." });
      assert.equal(original.details.subagent.status, "ok");
      const afterExternal = toolsFor(initialModels, null);
      await assert.rejects(afterExternal.follow.execute("old-external", { id: originalId, model: "external", message: "Check the example." }), /does not approve/u);
      assert.equal(await received(), 5);
      const next = await afterExternal.start.execute("new-external", { name: "reviewer", model: "external", prompt: "Check the example." });
      assert.equal(next.details.subagent.status, "ok");
      assert.equal(next.details.subagent.selected.source, "antigravity-cli");
      assert.equal(await received(), 6);
      await beforeExternal.follow.execute("close-original", { id: originalId, close: true });
      evidence.firstExternalApproval = { oldDeniedBeforePrompt: true, newStartUsedApproval: true };

      const { parseMonoRuntimeModelReference } = await import("@mono-agent/turn/host/config");
      const { createRouterRuntime } = await import("../../turn/dist/runtime/router.js");
      const configured = "openai-codex:gpt-5.5", shared = "openai-codex:gpt-5.4";
      const parent = "openai-codex:gpt-5.3-codex", backup = "openai-codex:gpt-5.3-codex-spark";
      const defaultRoutes = [], attempted = [], events = [];
      let failedDispatches = 0;
      const modelRef = parseMonoRuntimeModelReference;
      const defaultsFor = (primary, fail = false) => {
        const models = [{ name: "shared", model: shared }, initialModels[1]];
        const config = resolveJsonMonoAgentConfig({ cwd: root, json: { ...base,
          runtime: { ...base.runtime, model: primary, fallbacks: [{ model: backup }], retry: { primaryAttempts: 2 } },
          subagents: { enabled: true, antigravity: { command, roots: [work] }, models, definitions: { defaults: { model: shared }, profiles: [
            { name: "reviewer", description: "Synthetic default role.", prompt: "Check the example.", model: "@choices",
              modelChoices: "@all", defaultModel: SUBAGENT_AGENT_DEFAULT, antigravityMode: "read-only", allowedTools: ["Read"] },
          ] } },
        } });
        const factory = (target) => {
          defaultRoutes.push(target.reference);
          const route = createRouterRuntime({ chain: [{ model: target, attempts: 2 }, ...config.runtime.fallbacks], sessionTurnReconciliation: "v1",
            resolveAttempt: ({ model: attempt, attemptIndex }) => {
              attempted.push(attempt.reference);
              assert.equal(attemptIndex, 0, "explicit profiles never prepare a backup");
              assert.equal(attempt.reference, target.reference);
              return { runtime: { ...native, configureTools() {}, prepareNativeDispatch: async (prompt, input) => {
                const lease = await prepare(prompt, { ...input, piResolvedModel: faux.getModel(target.model), piResolvedModels: catalogue });
                return !fail ? lease : { ...lease, run: () => {
                  failedDispatches += 1;
                  return { text: null, error: "Synthetic primary unavailable", failureKind: "provider_unavailable", events: [] };
                } };
              } } };
            } });
          return { ...route, recoverSession: native.recoverSession?.bind(native), run: () => { throw new Error("Ordinary routing is not allowed here"); } };
        };
        const baseRuntime = { ...native, run: () => { throw new Error("Shared runtime route is not allowed here"); } };
        const { agent, manage } = delegate(config, baseRuntime, (event) => events.push(event), factory, undefined, { model: modelRef(parent), effort: "high" });
        return { start: agent, follow: manage };
      };
      faux.setResponses(Array.from({ length: 6 }, (_, turn) => fauxAssistantMessage([fauxText(`Fictional default check ${turn}.`)])));
      const defaults = defaultsFor(configured);
      const firstDefault = await defaults.start.execute("default-first", { name: "reviewer", id: "default-role", persist: true, prompt: "Check the first example." });
      assert.equal(firstDefault.details.subagent.status, "ok");
      assert.equal(firstDefault.details.subagent.selected.target, configured);
      assert.equal(firstDefault.details.subagent.selected.effort, undefined, "do not borrow the parent’s effort");
      assert.equal((await instances.get("default-role")).choiceRoute.target, configured);
      const resumedDefault = await defaults.follow.execute("default-again", { id: "default-role", message: "Check another example." });
      assert.equal(resumedDefault.details.subagent.selected.target, configured);
      assert.equal(resumedDefault.details.subagent.status, "ok");
      const update = defaultsFor(parent);
      await assert.rejects(update.follow.execute("default-drift", { id: "default-role", message: "Should not run." }), /grant or role defaults changed/u);
      await assert.rejects(update.follow.execute("default-drift-handoff", { id: "default-role", model: "external", message: "Should not export.", handoff: handoff(resumedDefault) }), /grant or role defaults changed/u);
      await assert.rejects(defaults.start.execute("explicit-marker", { name: "reviewer", model: SUBAGENT_AGENT_DEFAULT, prompt: "Should not run." }), /unknown model/u);
      await assert.rejects(defaults.start.execute("raw-reference", { name: "reviewer", model: configured, prompt: "Should not run." }), /unknown model/u);
      const named = await defaults.start.execute("default-named", { name: "reviewer", model: "shared", id: "default-named", persist: true, prompt: "Check using an alias." });
      assert.equal(named.details.subagent.selected.target, shared);
      const retainedNamed = await update.follow.execute("default-named-retained", { id: "default-named", message: "Keep the named route." });
      assert.equal(retainedNamed.details.subagent.selected.target, shared);
      assert.equal(retainedNamed.details.subagent.status, "ok");
      const freshDefault = await update.start.execute("new-default", { name: "reviewer", prompt: "Check on the updated default." });
      assert.equal(freshDefault.details.subagent.selected.target, parent);
      assert.equal(freshDefault.details.subagent.status, "ok");
      const handoffDefault = await defaults.follow.execute("default-to-cli", { id: "default-role", model: "external", message: "Hand off the example.", handoff: handoff(resumedDefault) });
      assert.equal(handoffDefault.details.subagent.status, "ok");
      assert.equal(handoffDefault.details.subagent.selected.source, "antigravity-cli");
      const failing = await defaultsFor(configured, true).start.execute("failed-default", { name: "reviewer", prompt: "Report the synthetic primary failure." });
      assert.equal(failing.details.subagent.status, "failed");
      assert.match(failing.content[0].text, /Synthetic primary unavailable/u);
      assert.equal(failedDispatches, 1);
      const detachedDefault = await defaults.start.execute("detached-default", { name: "reviewer", id: "detached-default", persist: true, background: true, prompt: "Check the detached example." });
      const detachedJob = () => service.get(detachedDefault.details.jobId);
      await until(async () => (await detachedJob())?.wake.state === "delivered", 10_000);
      assert.equal((await detachedJob()).state, "succeeded");
      assert.equal((await instances.get("detached-default")).choiceRoute.target, configured);
      assert.equal((await detachedJob()).subagentProgress.roleTurn, undefined, "the reserved default is not a named job badge");
      await defaults.follow.execute("close-detached-default", { id: "detached-default", close: true });
      assert.deepEqual(defaultRoutes, [configured, configured, shared, shared, parent, configured, configured]);
      assert.deepEqual(attempted, defaultRoutes, "no backup, retries or implicit reroutes");
      assert.ok(events.some((event) => event.subagent?.attribution?.requested?.model === configured));
      assert.ok(!events.some((event) => event.subagent?.roleTurn?.alias === SUBAGENT_AGENT_DEFAULT));
      await defaults.follow.execute("close-default", { id: "default-role", close: true });
      await defaults.follow.execute("close-named", { id: "default-named", close: true });
      evidence.agentDefault = { distinctRoutes: true, retainedAndFresh: true, detached: true, staleRefused: true, namedAndCliAvailable: true, failedDispatches, backupDispatches: 0 };

    } finally { await native.disposeAllSessions?.(); }
    const beforePrivate = await received();
    assert.equal(beforePrivate, 7, "the configured default handoff reached the CLI once");
    const refused = await agent.execute("private", { name: "antigravity-smoke", workdir: stateDir, prompt: "Check the example." });
    assert.match(refused.content[0].text, /private state/u);
    assert.equal(await received(), beforePrivate);
    assert.ok((await readFile(resolve(bin, "starts.jsonl"), "utf8")).trim().split("\n").slice(1).every((line) => JSON.parse(line).cwd === work));
    evidence.workspace = { explicit: true, inherited: true, unsafeOff: true, directStoreRefused: true };
    if (flag("--srt")) {
      const engine = createSrtSandboxEngine({ cacheRoot: resolve(process.cwd(), ".mono-agent/verification/srt-local/cache"), homeDir: root });
      assert.ok(await engine.isAvailable(), "Real SRT unavailable; no host fallback");
      const canary = resolve(stateDir, "fixture.txt");
      await writeFile(canary, "protected");
      await symlink(stateDir, resolve(work, "alias"));
      await writeFile(resolve(work, "allowed.txt"), "allowed");
      await scenario({ checkSandbox: true });
      const sandbox = { mode: "native", network: { mode: "none" },
        readableRoots: [work, bin, process.execPath, resolve(root, ".gemini")], writableRoots: [work, bin] };
      const confined = tools({}, undefined, sandbox, engine);
      const result = await confined.agent.execute("native", { name: "antigravity-smoke", workdir: work, prompt: "Check the example." });
      assert.equal(result.details.subagent.status, "ok", "Real SRT workspace probe failed");
      assert.equal(await readFile(canary, "utf8"), "protected");
      for (const name of ["server", "child"]) assert.equal(await readFile(resolve(work, `${name}.txt`), "utf8"), "allowed");
      evidence.nativeSandbox = { nested: true, alias: true, child: true };
    }
    // The scripted server confirms cancellation without a terminal update for the read.
    await scenario({ ...compatible, promptSteps: [{ id: "live", kind: "read", pending: true }], delayMs: 20_000 });
    const stop = new AbortController();
    const results = [];
    const stopping = tools({}, (event) => {
      if (event.phase === "started") stop.abort();
      if (event.phase === "completed") results.push(event.isError);
    });
    await assert.rejects(stopping.agent.execute("cancel", { name: "antigravity-smoke", persist: true, id: "stopped", prompt: "Check the example." }, stop.signal), /tool execution aborted/u);
    const methods = (await readFile(resolve(bin, "rpc-1.jsonl"), "utf8")).trim().split("\n").slice(-2).map((line) => JSON.parse(line).method);
    assert.deepEqual(methods, ["session/cancel", "session/close"]);
    assert.deepEqual(results, [true], "exactly one unsuccessful tool result");
    const stopped = await instances.get("stopped");
    assert.equal(stopped.recovery.continuity, "unknown");
    assert.equal(stopped.usage.input, 1000);
    evidence.activeToolStop = { methods, continuity: stopped.recovery.continuity, input: stopped.usage.input };
    // Negative checks, scripted only: each must fail in setup before the task leaves the host.
    evidence.refusedBeforePrompt = {};
    for (const [name, next, expected] of [
      ["differentModel", { wrong: "model" }, /selected model/u],
      ["mode", { wrong: "mode" }, /mode/u],
      ["version", { version: "1.5.31" }, /1\.5\.32 or newer/u],
      ["capabilities", { ...compatible, reporting: false }, /turnUsage/u],
      ["other-conversation", { initConversationId: "conv-9999-fictional-other" }, /different conversation/u],
      ["drift", { drift: { useG1Credits: true } }, /credit overages/u],
    ]) {
      await scenario(next);
      const before = await received();
      const run = name === "other-conversation"
        ? await (async () => { await scenario([{}, next]); await agent.execute(`${name}-1`, { name: "antigravity-smoke", persist: true, id: name, prompt: "Start." });
          return await manage.execute(`${name}-2`, { id: name, message: "Continue." }); })()
        : await agent.execute(name, { name: "antigravity-smoke", prompt: "Fictional task that must not be sent." });
      evidence.refusedBeforePrompt[name] = run.details.subagent.status;
      assert.equal(run.details.subagent.status, "failed", `${name} was refused`);
      assert.match(run.content[0].text, expected);
      assert.match(run.content[0].text, /before it received the task/u);
      assert.equal(await received(), before + (name === "other-conversation" ? 1 : 0), `${name}: the task never reached the CLI`);
    }
    for (const line of (await readFile(resolve(bin, "starts.jsonl"), "utf8")).trim().split("\n")) {
      assert.deepEqual(JSON.parse(line).argv, ["acp", "--disable-telemetry", "--sandbox", "--include-default-customizations=false"]);
    }
  }
  console.log(JSON.stringify(evidence, null, 2));
} catch (error) {
  failed = true;
  console.error(JSON.stringify(evidence, null, 2));
  console.error(error instanceof Error ? error.message : String(error));
} finally {
  await service?.stop().catch(() => undefined);
  if (ownership) await releaseAgentRootOwnershipWhenIdle(ownership);
  if (process.env.MONO_AGENT_KEEP_VERIFICATION_SCRATCH !== "1") await rm(root, { recursive: true, force: true });
}
process.exitCode = failed ? 1 : 0;
