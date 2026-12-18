// Controlled transport, real built app/registry/job store, real Pi live-input path.
// Run after: pnpm --filter @mono-agent/app... run build
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { registerHooks } from "node:module";

const turnSourceRoot = new URL("../../turn/src/", import.meta.url).href;
const turnDistRoot = new URL("../../turn/dist/", import.meta.url).href;
registerHooks({ resolve(specifier, context, nextResolve) {
  const resolved = nextResolve(specifier, context);
  return resolved.url.startsWith(turnSourceRoot)
    ? { ...resolved, url: turnDistRoot + resolved.url.slice(turnSourceRoot.length) } : resolved;
} });
const { parseProcessJobProjection } = await import("@mono-agent/contracts");
const { resolveJsonMonoAgentConfig } = await import("@mono-agent/config");
const { createMonoRuntime, monoRuntimeSupportsLiveInput } = await import("@mono-agent/turn/host");
const { buildSubagentsOptions } = await import("../dist/composition/configured-subagents.js");
const { createSubagentInstanceRegistry } = await import("../dist/subagents/subagent-instances.js");
const { openProcessJobsService } = await import("../dist/process-jobs/process-jobs-service.js");
const { openProcessJobStore } = await import("../dist/process-jobs/process-jobs-store.js");
const { PROCESS_JOBS_DEFAULTS } = await import("../dist/process-jobs/process-jobs-config.js");
const { createAgentTool } = await import("../../turn/dist/tools/delegation/agent-tool.js");
const { createAgentManageTool } = await import("../../turn/dist/tools/delegation/agent-manage-tool.js");
const { createModels, fauxProvider, fauxAssistantMessage, fauxText, fauxToolCall } = await import("../../turn/node_modules/@earendil-works/pi-ai/dist/index.js");

const STEER_TEXT = "steered mid-turn: prefer the smaller diff";
function deferred() { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; }
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
async function until(check, label = "bounded local proof deadline") {
  const deadline = Date.now() + 20_000;
  while (!await check()) {
    assert.ok(Date.now() < deadline, label);
    await sleep(20);
  }
}
const root = await mkdtemp(resolve(process.cwd(), "node_modules/.subagent-steer-smoke-"));
const owner = createMonoRuntime({ workspace: root });
const origin = { conversationId: "web:steer-smoke", baseConversationId: "web:steer-smoke", bucket: null, replyToConversationId: "web:steer-smoke", normalizedReplyTarget: "web:steer-smoke", runId: "parent", historyBoundary: "parent", channel: "web" };
let service;
let releaseStep;
try {
  const stateDir = resolve(root, "jobs");
  const store = await openProcessJobStore(root, stateDir);
  service = await openProcessJobsService({ cwd: root, workspace: root, store,
    settings: { ...PROCESS_JOBS_DEFAULTS, configured: true, enabled: true, stateDir, maxConcurrent: 1, maxQueued: 0 },
    registration: {}, attestRegistration: async () => ({}), wake: async () => ({ delivered: true }),
  });
  await service.activateWakes();
  const registryRoot = resolve(root, "children");
  const registry = createSubagentInstanceRegistry({ root: registryRoot,
    retireSession: (id, sessionRoot) => owner.retireDurableSession(id, sessionRoot),
    ownerForReservation: (jobId) => ({ jobId, storeRoot: stateDir }),
    resolveOwner: (identity) => service.resolveSubagentOwner(identity),
    checkOwnerIndex: (conversationId, known) => service.checkSubagentOwnerIndex(conversationId, known),
  });
  service.bindManagedSubagents({ root: registryRoot,
    verify: async (identity) => (await registry.open(identity.conversationId, { existingOnly: true })).verifyOwner(identity),
    publish: async (phase, publication) => (await registry.open(publication.identity.conversationId, { existingOnly: true })).publishOwned(phase, publication),
  });
  const instances = await registry.open(origin.conversationId);
  await writeFile(resolve(root, "evidence.txt"), "smoke retained tool evidence");
  const config = resolveJsonMonoAgentConfig({ cwd: root, json: {
    runtime: { model: "openai-codex:gpt-5.5" },
    context: { identityPath: resolve(root, "IDENTITY.md") },
    tools: { allowedTools: ["Agent", "AgentManage"] },
    subagents: { enabled: true, definitions: { version: 2, profiles: [] }, instances: { root: registryRoot } },
  } });
  const faux = fauxProvider({ provider: config.runtime.model.provider, models: [{ id: config.runtime.model.model }], tokensPerSecond: undefined });
  const models = createModels(); models.setProvider(faux.provider);
  let childLiveInput = "absent";
  const runtimeForModel = () => ({ ...owner, prepareNativeDispatch: async (prompt, options) => {
    const lease = await owner.prepareNativeDispatch(prompt, { ...options, piResolvedModel: faux.getModel(), piResolvedModels: models,
      resolvePiApiKey: async () => "controlled-faux-key" });
    return { ...lease, run: (session) => {
      childLiveInput = options.liveInput === undefined ? "absent" : "supplied";
      return lease.run(session);
    } };
  } });
  const subagents = buildSubagentsOptions(config, { runtime: owner, runtimeForModel, baseModel: config.runtime.model },
    { conversationId: origin.conversationId, runId: "parent", instances }).subagents;
  subagents.backgroundSubagentController = service.internalController(origin, 0);
  const context = { cwd: root, model: config.runtime.model, recoveryAccess: { workspace: root, permitsChildFolder: (folder) => folder === root } };
  const agent = createAgentTool(subagents, context); const send = createAgentManageTool(subagents, context);

  const midTurn = deferred(); const resumeTurn = deferred(); releaseStep = resumeTurn.resolve;
  let finalContext;
  faux.setResponses([
    async () => {
      midTurn.resolve();
      // Hold the provider step past the parent's bounded receipt wait, then
      // let the real loop reach its next step and consume the late input.
      await resumeTurn.promise;
      return fauxAssistantMessage([fauxToolCall("Read", { file_path: "evidence.txt" }, { id: "smoke-read" })]);
    },
    (stepContext) => { finalContext = stepContext; return fauxAssistantMessage([fauxText(`acted on: ${STEER_TEXT}`)]); },
  ]);

  const started = await agent.execute("start", { id: "helper", persist: true, background: true, prompt: "work on the original brief" });
  await midTurn.promise;
  const steered = await send.execute("steer", { id: "helper", steer: STEER_TEXT });
  assert.equal(steered.isError, undefined, "a real steer must not be an error receipt");
  assert.equal(steered.details.steer.status, "pending");
  assert.equal(steered.details.steer.jobId, started.details.jobId);
  assert.equal(steered.details.steer.applied, false);
  const { offerId } = steered.details.steer;
  assert.ok(offerId, "the receipt must carry an offer id");

  const rejected = await send.execute("multi", { id: "helper", steer: "x", description: "label" });
  assert.equal(rejected.details.steer.code, "subagent_steer_unexpected_parameters");
  await assert.rejects(() => send.execute("busy", { id: "helper", message: "next" }), /busy/);

  resumeTurn.resolve();
  await until(async () => (await service.get(started.details.jobId))?.wake.state === "delivered", "detached turn settlement");
  const transcript = JSON.stringify(finalContext?.messages ?? []);
  const steeredInTranscript = transcript.includes(STEER_TEXT);
  assert.equal(childLiveInput, "supplied", "the child run must receive the steering mailbox");
  assert.equal(steeredInTranscript, true, "the steered text must appear in the child's own turn");
  assert.equal(monoRuntimeSupportsLiveInput(), true);
  const settled = parseProcessJobProjection(await service.get(started.details.jobId));
  assert.equal(settled.kind, "internal");
  const settlement = settled.steerSettlements?.find((entry) => entry.offerId === offerId);
  assert.equal(settlement?.status, "applied", "the pending receipt must join to the real settled projection");
  assert.match(settled.output.preview, /acted on: steered mid-turn/);

  // The mailbox is removed at settlement: a later steer is refused, never queued.
  const late = await send.execute("late", { id: "helper", steer: "too late" });
  assert.equal(late.details.steer.code, "subagent_steer_not_running");
  assert.equal(late.details.steer.applied, false);
  await send.execute("close", { id: "helper", close: true });
  assert.equal((await instances.get("helper")).status, "closed");

  console.log(JSON.stringify({ scenario: "built-native-steer-running-detached-child", receipt: steered.details.steer, settlement,
    jobId: started.details.jobId, childReceivedMailbox: childLiveInput, steeredTextInChildTranscript: steeredInTranscript,
    childAnswerPreview: settled.output.preview.slice(0, 120), multiModeRejected: rejected.details.steer.code,
    afterSettlement: late.details.steer.code, finalStatus: "closed" }, null, 2));
} finally {
  releaseStep?.();
  await service?.stop();
  await owner.disposeAllSessions?.();
  await rm(root, { recursive: true, force: true });
}
