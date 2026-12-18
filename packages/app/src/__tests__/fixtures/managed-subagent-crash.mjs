// Physical owner crash/reopen proof: compiled app/adapter, shipped runtime JS,
// fake transport, real registry locks, gated process group and OS incarnation.
import { registerHooks } from "node:module";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ownerTimers } from "./managed-crash-owner-timers.mjs";

// Keep transitive public/private self imports on the same built graph too.
const turnSourceRoot = new URL("../../../../turn/src/", import.meta.url).href;
const turnDistRoot = new URL("../../../../turn/dist/", import.meta.url).href;
const agentToolUrl = new URL("tools/delegation/agent-tool.js", turnDistRoot).href;
const ownerTimerModule = new URL("./managed-crash-owner-timers.mjs", import.meta.url).href;
const mode = process.argv[2] ?? "running";
const simulatedOwnerDeadline = mode === "owner" && (process.argv[4] === "terminal" || process.argv[4]?.replace(/^choices-/u, "").startsWith("certificate-"));
registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    return resolved.url.startsWith(turnSourceRoot)
      ? { ...resolved, url: turnDistRoot + resolved.url.slice(turnSourceRoot.length) } : resolved;
  },
  load(url, context, nextLoad) {
    const loaded = nextLoad(url, context);
    if (!simulatedOwnerDeadline || url !== agentToolUrl) return loaded;
    assert.equal(loaded.format, "module");
    const source = typeof loaded.source === "string" ? loaded.source : Buffer.from(loaded.source).toString("utf8");
    // Only the Agent module's owner deadline/grace use the test clock. Its
    // imports (including Exec, process jobs and their cleanup) keep real time.
    return { ...loaded, source: `import { ownerTimers as proofOwnerTimers } from ${JSON.stringify(ownerTimerModule)};\nconst { setTimeout, clearTimeout } = proofOwnerTimers;\n${source}` };
  },
});
const { JournalReader } = await import("../../../../turn/dist/engine/journal-reader.js");
const { salvageDurableNativeSession } = await import("../../../../turn/dist/engine/sessions.js");
const { loadMonoAgentConfig } = await import("@mono-agent/config");
const { createMonoRuntime } = await import("../../../../turn/dist/host/index.js");
const { acquireAgentRootOwnership, releaseAgentRootOwnershipWhenIdle } = await import("../../../dist/durable-state/agent-root-coordinator.js");
const { registerProcessJobsRoot } = await import("../../../dist/process-jobs/process-jobs-root-registry.js");
const { openProcessJobsService } = await import("../../../dist/process-jobs/process-jobs-service.js");
const { PROCESS_JOBS_DEFAULTS } = await import("../../../dist/process-jobs/process-jobs-config.js");
const { createSubagentInstanceRegistry, subagentConversationRoot, subagentInstanceSessionId } = await import("../../../dist/subagents/subagent-instances.js");
const { buildSubagentsOptions } = await import("../../../dist/composition/configured-subagents.js");
const { openProcessJobStore } = await import("../../../dist/process-jobs/process-jobs-store.js");
const { readProcessIncarnation, processIncarnationsEqual } = await import("@mono-agent/conversation/process-incarnation");
const { createAgentTool } = await import(agentToolUrl);
const { createRuntime } = await import("../../../../turn/dist/runtime/create-runtime.js");
const { createModels, fauxProvider, fauxAssistantMessage, fauxText, fauxToolCall } = await import("../../../../turn/node_modules/@earendil-works/pi-ai/dist/index.js");

const ROOT = fileURLToPath(new URL("../../../../../", import.meta.url)).replace(/\/$/, "");
assert.equal(process.cwd(), ROOT);
const assignedScratch = process.env.MONO_AGENT_MANAGED_CRASH_SCRATCH;
assert(assignedScratch && isAbsolute(assignedScratch), "Managed crash driver needs a private scratch parent from its test.");
const verification = await realpath(assignedScratch);
const origin = { conversationId: "web:crash", baseConversationId: "web:crash", bucket: null,
  replyToConversationId: "web:crash", normalizedReplyTarget: "web:crash", runId: "crash", historyBoundary: "crash", channel: "web" };
const realSetTimeout = globalThis.setTimeout;
async function until(description, operation, timeout = 20_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { const value = await operation(); if (value) return value; await new Promise((done) => realSetTimeout(done, 25)); }
  throw new Error(`Bounded physical proof condition timed out: ${description}.`);
}
async function open(root, options = {}) {
  assert.equal(dirname(root), verification);
  await mkdir(resolve(root, "lease-home"), { recursive: true, mode: 0o700 });
  const ownership = await acquireAgentRootOwnership(root, { homeDir: resolve(root, "lease-home") });
  const stateDir = resolve(root, "jobs");
  const registration = await registerProcessJobsRoot({ agentRoot: root, workspace: root, stateDir, coordinator: ownership.coordinator });
  let wakes = 0;
  const wakePrompts = [];
  const store = await openProcessJobStore(root, stateDir);
  const service = await openProcessJobsService({ cwd: root, workspace: root, registration, store,
    settings: { ...PROCESS_JOBS_DEFAULTS, configured: true, enabled: true, stateDir, maxConcurrent: 1, maxQueued: 0, maxRuntimeMs: 300_000,
      ...(options.expiredRetention ? { retention: { ...PROCESS_JOBS_DEFAULTS.retention, maxAgeMs: 1 } } : {}) },
    ...(options.expiredRetention ? { now: () => new Date(Date.now() + 60_000) } : {}),
    wake: async (input) => { wakes++; wakePrompts.push(input.prompt); return { delivered: true }; },
  });
  await options.beforeBind?.(store);
  let certificate;
  const registryRoot = resolve(root, "children");
  const registry = createSubagentInstanceRegistry({ root: registryRoot, retireSession: async () => {},
    ...(options.allowInspection ? { authorizeRecovery: async () => true } : {}),
    salvageSession: options.readerFailure ? async () => { throw new Error("reader unavailable"); } : salvageDurableNativeSession,
    ownerForReservation: (jobId) => ({ jobId, storeRoot: stateDir }), resolveOwner: (identity) => service.resolveSubagentOwner(identity),
    checkOwnerIndex: (conversationId, known) => service.checkSubagentOwnerIndex(conversationId, known),
  });
  service.bindManagedSubagents({ root: registryRoot, roleTurns: registry.roleTurns,
    salvage: async (identity) => (await registry.open(identity.conversationId, { existingOnly: true })).salvageReleased(identity),
    verify: async (identity) => (await registry.open(identity.conversationId, { existingOnly: true })).verifyOwner(identity),
    publish: async (phase, publication) => {
      const instances = await registry.open(publication.identity.conversationId, { existingOnly: true });
      const pauseBefore = phase === "finalize" && options.certificateBoundary === "certificate-before-write"
        || phase === "acknowledge" && options.certificateBoundary === "certificate-after-copy";
      const pauseAfter = phase === "finalize" && options.certificateBoundary === "certificate-lost-ack"
        || phase === "acknowledge" && options.certificateBoundary === "certificate-after-ack";
      if (pauseBefore) {
        certificate = publication;
        await new Promise(() => { setInterval(() => {}, 1_000); }); // Only the proof parent may SIGKILL this owner.
      }
      await instances.publishOwned(phase, publication);
      if (pauseAfter) {
        certificate = publication;
        await new Promise(() => { setInterval(() => {}, 1_000); }); // Only the proof parent may SIGKILL this owner.
      }
    },
  });
  await service.activateWakes();
  const instances = await registry.open(origin.conversationId, mode === "recover" ? { existingOnly: true } : {});
  return { service, instances, store, certificate: () => certificate, wakes: () => wakes, wakePrompts, close: async () => { await service.stop(); await releaseAgentRootOwnershipWhenIdle(ownership); } };
}
async function sessionFile(instances) {
  const instance = await instances.get("proof");
  const directory = resolve(instance.sessionsRoot, "journals");
  const paths = [];
  for (const file of await readdir(directory, { withFileTypes: true })) {
    if (!file.isFile() || !file.name.endsWith(".jsonl")) continue;
    const path = resolve(directory, file.name);
    const reader = await JournalReader.open(path, instance.sessionsRoot);
    try {
      const header = await reader.readHeader();
      if (header.format === "mono-harness" && header.version === 2 && header.id === instance.sessionId) paths.push(path);
    } finally { await reader.close(); }
  }
  assert.equal(paths.length, 1);
  return { path: paths[0], instance };
}
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
async function owner(root, scenario) {
  const legacy = scenario === "legacy-running";
  if (legacy) scenario = "running";
  const explicitRole = scenario.startsWith("choices-");
  if (explicitRole) scenario = scenario.slice("choices-".length);
  setInterval(() => {}, 1000); // Scoped to this deliberately SIGKILLed fixture owner.
  const phaseProgress = (phase) => process.send({ phase });
  phaseProgress("opening managed store and registry");
  const certificateScenario = scenario.startsWith("certificate-");
  const midOperation = scenario === "mid-operation" || scenario === "reader-failure";
  const f = await open(root, certificateScenario ? { certificateBoundary: scenario } : { allowInspection: midOperation });
  let releaseProvider;
  const providerGate = new Promise((done) => { releaseProvider = done; });
  const phase = { preparing: "preparing", attested: "attested", "release-fence": "running" }[scenario];
  if (phase) {
    const mutate = f.store.mutate.bind(f.store);
    f.store.mutate = async (...args) => {
      const result = await mutate(...args);
      if ((await f.store.list()).some((record) => record.subagentOwnership?.command?.state === phase)) await new Promise(() => { setInterval(() => {}, 1_000); });
      return result;
    };
  }
  const shortCommand = scenario === "terminal" || certificateScenario;
  const timeoutMs = shortCommand ? 6000 : 300_000;
  let providerResultHeld = false;
  // The child uses the same JSON-only loader as production hosts.
  const configPath = resolve(root, "mono-agent.config.json");
  await writeFile(configPath, JSON.stringify({
    runtime: { model: "openai-codex:gpt-5.5" },
    context: { identityPath: "./IDENTITY.md" },
    tools: { allowedTools: ["Agent", "AgentManage", "Exec"] },
    sandbox: { mode: "off" },
    subagents: { enabled: true, timeoutMs, commandTimeoutMs: 300_000, instances: { root: resolve(root, "children") },
      ...(explicitRole ? { models: [{ name: "local", harness: "native", model: "openai-codex:gpt-5.5" }] } : {}),
      definitions: { version: 2, profiles: [{ name: "verifier", description: "Bounded verification", prompt: "Run the supplied verification once.",
        access: "auto", native: { allowedTools: ["Exec"] },
        ...(explicitRole ? { models: ["local"], default: "local" } : {}),
      }] } },
  }));
  const config = await loadMonoAgentConfig({ cwd: root, jsonPath: configPath });
  const faux = fauxProvider({ provider: config.runtime.model.provider, models: [{ id: config.runtime.model.model }], tokensPerSecond: undefined });
  const models = createModels(); models.setProvider(faux.provider);
  // Dispatch through createRuntime; configureTools owns the per-instance workspace.
  const engine = createRuntime({ workspace: root });
  const driver = { configureTools: (next) => engine.configureTools({ ...next, workspace: root }),
    run: (prompt, options) => engine.run(prompt, { ...options, piResolvedModel: faux.getModel(), piResolvedModels: models, resolvePiApiKey: async () => "faux-key" }),
  };
  const runtime = createMonoRuntime({ fallbackChain: [{ model: config.runtime.model }], resolveAttempt: () => ({ runtime: driver }) });
  const selected = createMonoRuntime({ workspace: root });
  const runtimeForModel = () => ({ ...selected, prepareNativeDispatch: (prompt, input) => selected.prepareNativeDispatch(prompt, {
    ...input, piResolvedModel: faux.getModel(), piResolvedModels: models, resolvePiApiKey: async () => "faux-key",
  }) });
  const subagents = buildSubagentsOptions(config, { runtime, baseModel: config.runtime.model, runtimeForModel },
    { conversationId: origin.conversationId, runId: "crash", instances: f.instances }).subagents;
  subagents.backgroundSubagentController = f.service.internalController(origin, 0);
  if (shortCommand) {
    // Hold the actual provider settlement, never its already-settled reporting race.
    const run = subagents.run;
    subagents.run = async (request) => {
      const result = await run(request);
      providerResultHeld = true;
      await providerGate;
      return result;
    };
  }
  const marker = resolve(root, "executions.txt");
  const commandTimeoutMs = shortCommand ? 4_000 : 290_000;
  const command = (line, output) => fauxToolCall("Exec", {
    executable: process.execPath, workdir: root, timeout_ms: commandTimeoutMs,
    args: ["-e", [
      `require('node:fs').appendFileSync(${JSON.stringify(marker)}, ${JSON.stringify(line + "\n")});`,
      // Recovery must stop the command after the intended owner kill. Keep an
      // independent ceiling only for an unexpectedly lost proof driver.
      output === undefined ? `setTimeout(() => {}, ${commandTimeoutMs});`
        : `process.stdout.write(${JSON.stringify(output)});`,
    ].join("\n")],
  });
  faux.setResponses(midOperation
    ? [fauxAssistantMessage([command("first", "placed")]),
      fauxAssistantMessage([command("second")]),
      fauxAssistantMessage([fauxText("Verification returned.")])]
    : [fauxAssistantMessage([command("start", shortCommand ? "done" : undefined)]), fauxAssistantMessage([fauxText("Verification returned.")])]);
  phaseProgress("admitting managed child");
  const receipt = await createAgentTool(subagents, { model: config.runtime.model, cwd: root,
    recoveryAccess: { workspace: root, permitsChildFolder: (folder) => folder === root } })
    .execute("crash", { name: "verifier", persist: true, background: true, id: "proof", prompt: "Execute the supplied verification once." });
  if (shortCommand) {
    phaseProgress("waiting for native result and physical command exit");
    // The test needs a timeout disposition, not six seconds of real sleep or
    // a race between process startup and the timeout. The native run (and its
    // real Exec) must finish while settlement is held. Only then drive the
    // production timeout and its grace; the wake, certificate and reopen still
    // use real storage and OS ownership.
    await until("native result held", () => providerResultHeld);
    ownerTimers.fire(timeoutMs);
    ownerTimers.fire(5_000); // Agent's post-abort grace for a still-pending runner.
  }
  phaseProgress("waiting for durable crash boundary");
  const record = await until("owner durable crash boundary", async () => {
    const record = await f.store.get(receipt.details.jobId);
    const started = await readFile(marker, "utf8").catch(() => "");
    if (!record?.subagentOwnership?.command) return;
    if (phase) { if (record.subagentOwnership.command.state === phase) { assert.equal(started, ""); return record; } return; }
    if (!started) return;
    if (midOperation) {
      if (started !== "first\nsecond\n" || record.subagentOwnership.command.state !== "running") return;
      const { instance } = await sessionFile(f.instances);
      const snapshot = await salvageDurableNativeSession(instance.sessionId, instance.sessionsRoot);
      if (snapshot.completed.length !== 1 || snapshot.outcomeUnknown.length !== 1) return;
      return record;
    }
    if (certificateScenario) {
      if (record.state === "timed_out" && record.wake.state === "delivered") releaseProvider();
      if (f.certificate() && record.subagentOwnership.publication.receiptPending === true) return record;
      return;
    }
    if (scenario === "terminal" ? record.state === "timed_out" && record.wake.state === "delivered" : record.subagentOwnership.command.state === "running") return record;
  });
  assert.equal(record.subagentOwnership.owner.settlement, certificateScenario ? "settled" : "running");
  if (shortCommand) {
    assert.equal(record.subagentOwnership.command.state, "released");
    // The gate leader can exit zero even when its command watchdog fired.
    assert.equal(record.subagentCommandReceipts.commands[0].timedOut, false);
  }
  if (certificateScenario) {
    const records = JSON.parse(await readFile(resolve(subagentConversationRoot(resolve(root, "children"), origin.conversationId), "instances.json"), "utf8")).records;
    assert.deepEqual(records[0].recovery && {
      reason: records[0].recovery.reason, continuity: records[0].recovery.continuity,
      certifiedTimeout: records[0].recovery.certifiedTimeout,
    }, { reason: "timeout", continuity: "retained", certifiedTimeout: true });
    assert.equal(records[0].ownerReceipt.finalized, scenario !== "certificate-before-write");
    assert.equal(records[0].ownerReceipt.acknowledged, scenario === "certificate-after-ack");
    assert.equal(record.subagentOwnership.publication.receiptRecorded === record.subagentOwnership.publication.sequence,
      scenario === "certificate-after-copy" || scenario === "certificate-after-ack");
    assert.equal(record.wake.state, "delivered"); assert.equal(f.wakes(), 1);
  }
  const sessionHash = midOperation ? digest(await readFile((await sessionFile(f.instances)).path)) : undefined;
  if (explicitRole) {
    const [row] = JSON.parse(await readFile(resolve(subagentConversationRoot(resolve(root, "children"), origin.conversationId), "instances.json"), "utf8")).records;
    assert.equal(record.subagentProgress.roleTurn, undefined); // old durable job reader stays strict
    assert.deepEqual((await f.service.get(record.jobId)).subagentProgress.roleTurn, { alias: "local", source: "native", fresh: true });
    assert.equal(row.choice.generation.route.alias, "local");
    if (certificateScenario) assert.equal(row.choice.last.token, record.jobId);
    else assert.equal(row.choice.pending.phase, "armed");
  }
  const evidence = { legacy, explicitRole, jobId: record.jobId, command: record.subagentOwnership.command, targetStarted: !phase, wakes: f.wakes(), certificateScenario, scenario, sessionHash };
  await writeFile(resolve(root, "proof.json"), JSON.stringify(evidence));
  process.send({ ready: true });
  // Kept alive only until the foreground proof parent sends physical SIGKILL.
  await new Promise(() => { setInterval(() => {}, 1_000); });
}
async function recover(root, expectedWakes, attempt) {
  const proof = JSON.parse(await readFile(resolve(root, "proof.json"), "utf8"));
  // The real host has channel servers; this headless fixture needs one scoped
  // event-loop reference while the service's unref'ed recovery grace elapses.
  const keepAlive = setInterval(() => {}, 1000);
  let f;
  try {
    f = await open(root, proof.certificateScenario ? { expiredRetention: true, beforeBind: async (store) => {
      const retained = await store.get(proof.jobId);
      if (attempt === 0) {
        assert.equal(retained.subagentOwnership.publication.receiptPending, true);
        assert.equal(retained.wake.state, "delivered");
      } else assert.equal(retained, undefined); // Prior durable certificate/ack permitted actual retention.
    } } : { readerFailure: proof.scenario === "reader-failure", allowInspection: ["mid-operation", "reader-failure"].includes(proof.scenario) });
    if (proof.certificateScenario) {
      if (attempt === 0) {
        const record = await until("copied certificate receipt", async () => { const value = await f.store.get(proof.jobId); return value?.subagentOwnership.publication.receiptPending === false && value; });
        assert.equal(record.subagentOwnership.owner.settlement, "settled");
        assert.equal(record.state, "timed_out"); assert.equal(record.subagentOwnership.command.state, "released");
        assert.equal(record.subagentCommandReceipts.commands[0].completion, "observed");
        assert.equal(record.subagentCommandReceipts.commands[0].exitCode, 0);
        const registry = JSON.parse(await readFile(resolve(subagentConversationRoot(resolve(root, "children"), origin.conversationId), "instances.json"), "utf8")).records;
        assert.equal(registry[0].ownerReceipt.finalized, true);
        assert.deepEqual(registry[0].recovery && {
          reason: registry[0].recovery.reason, continuity: registry[0].recovery.continuity,
          certifiedTimeout: registry[0].recovery.certifiedTimeout,
        }, { reason: "timeout", continuity: "retained", certifiedTimeout: true });
        await assert.rejects(f.instances.begin("proof"), { code: "subagent_recovery_policy_unavailable" });
        await f.store.applyRetention(f.service.settings, new Date(Date.now() + 60_000));
        assert.equal(await f.store.get(proof.jobId), undefined);
      }
      const instance = await f.instances.get("proof");
      assert.equal(instance.activeTurn, undefined);
      if (proof.explicitRole) {
        assert.equal(instance.turns, 1);
        assert.equal(instance.choiceRoute.alias, "local");
        assert.equal(instance.pendingChoiceRoute, undefined);
      }
      assert.deepEqual(instance.recovery && {
        reason: instance.recovery.reason, continuity: instance.recovery.continuity,
        certifiedTimeout: instance.recovery.certifiedTimeout,
      }, { reason: "timeout", continuity: "retained", certifiedTimeout: true });
      // Positive native continuity is not a policy bypass: this fixture has no
      // recovery authorization, and attempt 0 has already pruned the job proof.
      await assert.rejects(f.instances.begin("proof"), { code: "subagent_recovery_policy_unavailable" });
      assert.equal((await readFile(resolve(root, "executions.txt"), "utf8")).trim(), "start");
      assert.equal(f.wakes(), 0);
      console.log(JSON.stringify({ kind: "managed-certificate-reopen", attempt, retainedBeforeBind: attempt === 0, wakes: 0, result: "passed" }));
      return;
    }
    const record = await until("confirmed recovery and wake", async () => { const record = await f.store.get(proof.jobId); return record?.subagentOwnership?.publication.state === "confirmed" && record.subagentOwnership.publication.receiptPending === false && record.wake.state === "delivered" && record; });
    assert.equal(record.subagentOwnership.owner.settlement, "dead");
    assert.equal(record.subagentOwnership.command.state, "released");
    assert.equal(record.subagentCommandReceipts.commands.length, ["mid-operation", "reader-failure"].includes(proof.scenario) ? 2 : 1);
    if (!["mid-operation", "reader-failure"].includes(proof.scenario)) {
      assert.equal(record.subagentCommandReceipts.commands[0].cleanup, "confirmed");
      assert.equal(record.subagentCommandReceipts.commands[0].completion, proof.wakes ? "observed" : "unobserved");
      assert.equal(record.subagentCommandReceipts.commands[0].exitCode, proof.wakes ? 0 : null);
    }
    assert.equal((await f.service.get(proof.jobId)).subagentCommandReceipts, undefined);
    assert.equal(record.state, proof.wakes ? "timed_out" : "interrupted");
    assert.equal(f.wakes(), expectedWakes);
    if (proof.command.pgid !== null) assert.throws(() => process.kill(-proof.command.pgid, 0), { code: "ESRCH" });
    if (proof.legacy) {
      await assert.rejects(f.instances.get("proof"), /closed on upgrade; start a new instance/);
      assert.equal(await f.service.checkSubagentOwnerIndex(origin.conversationId, []), "clear");
      assert.equal((await readFile(resolve(root, "executions.txt"), "utf8")).trim(), "start");
      console.log(JSON.stringify({ kind: "legacy-crash-reopen", state: record.state, wakes: f.wakes(), result: "passed" }));
      return;
    }
    const instance = await f.instances.get("proof");
    assert.equal(instance.activeTurn, undefined); assert.equal(instance.recovery.continuity, "unknown");
    if (proof.explicitRole) {
      assert.deepEqual((await f.service.get(proof.jobId)).subagentProgress.roleTurn, { alias: "local", source: "native", fresh: true });
      assert.equal(instance.turns, 1);
      assert.equal(instance.choiceRoute.alias, "local");
      assert.equal(instance.pendingChoiceRoute, undefined);
      assert.equal(instance.switchStamp, undefined);
    }
    await assert.rejects(f.instances.begin("proof"), { code: "subagent_recovery_required" });
    const executions = await readFile(resolve(root, "executions.txt"), "utf8").catch((error) => { if (error.code === "ENOENT") return ""; throw error; });
    assert.equal(executions.trim(), ["mid-operation", "reader-failure"].includes(proof.scenario) ? "first\nsecond" : proof.targetStarted ? "start" : "");
    if (["mid-operation", "reader-failure"].includes(proof.scenario)) {
      const { path } = await sessionFile(f.instances);
      assert.equal(digest(await readFile(path)), proof.sessionHash);
      const wake = f.wakePrompts[0] ?? "";
      if (attempt === 0 && proof.scenario === "reader-failure") {
        assert.match(wake, /"salvage":"unavailable"/);
        assert.equal((await f.instances.inspect("proof", {})).salvage, undefined);
      } else if (attempt === 0) {
        assert.match(wake, /"completed":\[/);
        assert.match(wake, /"outcomeUnknown":\[/);
        assert.match(wake, /do not assume done/);
        assert.equal((await f.instances.inspect("proof", {})).resumable, undefined);
        const inspected = await f.instances.inspect("proof", {});
        assert.equal(inspected.salvage?.completed.length, 1);
        assert.equal(inspected.salvage?.outcomeUnknown.length, 1);
        let unauthorizedReads = 0;
        const denied = await createSubagentInstanceRegistry({ root: resolve(root, "children"), retireSession: async () => {},
          authorizeRecovery: async () => false,
          salvageSession: async () => { unauthorizedReads++; throw new Error("must not read"); },
        }).open(origin.conversationId, { existingOnly: true });
        assert.equal((await denied.inspect("proof", {})).salvage, undefined);
        assert.equal(unauthorizedReads, 0);
      } else assert.equal(wake, "");
    }
    console.log(JSON.stringify({ kind: "managed-crash-reopen", state: record.state, wakes: f.wakes(), result: "passed" }));
  } finally { try { await f?.close(); } finally { clearInterval(keepAlive); } }
}
function child(args) {
  const process = fork(fileURLToPath(import.meta.url), args, { cwd: ROOT, silent: true });
  let output = "";
  for (const stream of [process.stdout, process.stderr]) stream.on("data", (chunk) => { output = (output + chunk.toString()).slice(-16_384); });
  const deadline = setTimeout(() => process.kill("SIGKILL"), 30_000);
  const exited = once(process, "exit").then(([code, signal]) => ({ code, signal, output })).finally(() => clearTimeout(deadline));
  return { process, exited, output: () => output };
}
function waitForOwnerReady(host) {
  let phase = "starting owner process";
  let timer;
  let message;
  return new Promise((resolve, reject) => {
    message = (value) => {
      if (typeof value?.phase === "string") phase = value.phase;
      if (value?.ready === true) resolve();
    };
    host.process.on("message", message);
    timer = setTimeout(() => reject(new Error(`Managed owner did not reach readiness: ${phase}. ${host.output()}`)), 25_000);
    void host.exited.then(({ code, signal, output }) => reject(new Error(`Managed owner exited (${code ?? signal}) while ${phase}. ${output}`)), reject);
  }).finally(() => { clearTimeout(timer); host.process.off("message", message); });
}
if (mode === "owner" || mode === "recover") {
  const root = resolve(process.argv[3]);
  assert.equal(dirname(root), verification);
  assert(process.connected, "Managed proof worker requires its driver IPC channel.");
  const driverLost = () => process.exit(1);
  process.once("disconnect", driverLost);
  try {
    if (mode === "owner") await owner(root, process.argv[4]);
    else await recover(root, Number(process.argv[4]), Number(process.argv[5]));
  } finally { process.off("disconnect", driverLost); }
} else {
  assert(["legacy-running", "choices-running", "choices-certificate-after-copy", "running", "mid-operation", "reader-failure", "terminal", "preparing", "attested",
    "release-fence", "certificate-before-write", "certificate-lost-ack", "certificate-after-copy", "certificate-after-ack"].includes(mode));
  // Scratch belongs to the caller. A peer driver never scans or removes it.
  const root = await mkdtemp(resolve(verification, "managed-crash-"));
  const host = child(["owner", root, mode]);
  let helper;
  let proof;
  try {
    await waitForOwnerReady(host);
    proof = JSON.parse(await readFile(resolve(root, "proof.json"), "utf8"));
    host.process.kill("SIGKILL");
    assert.equal((await host.exited).signal, "SIGKILL");
    if (mode === "running") process.kill(-proof.command.pgid, 0); // Survives the owner, really needs recovery.
    if (proof.legacy) {
      // Preserve the actual crash's owner, lease, job, process group and command. Only the private row uses the predecessor grammar.
      process.kill(-proof.command.pgid, 0);
      const file = resolve(subagentConversationRoot(resolve(root, "children"), origin.conversationId), "instances.json");
      const [row] = JSON.parse(await readFile(file, "utf8")).records;
      delete row.choice;
      delete row.preProvider;
      row.sessionId = subagentInstanceSessionId(origin.conversationId, row.id);
      row.definition = { name: row.name, description: "Check the example.", systemPrompt: row.systemPrompt, allowedTools: ["Exec"] };
      await writeFile(file, JSON.stringify([row]));
      const held = await createSubagentInstanceRegistry({ root: resolve(root, "children"), retireSession: assert.fail }).open(origin.conversationId);
      await assert.rejects(held.get("proof"), /fenced on upgrade/);
      assert.equal(JSON.parse(await readFile(file, "utf8")).retiring.instances[0].debt.owner.identity.jobId, proof.jobId);
    } else if (!["certificate-lost-ack", "certificate-after-ack"].includes(mode)) {
      const unavailable = await createSubagentInstanceRegistry({ root: resolve(root, "children"), retireSession: async () => {} }).open(origin.conversationId, { existingOnly: true });
      if (["mid-operation", "reader-failure"].includes(mode)) {
        const held = await unavailable.inspect("proof", {});
        assert.equal(held.status, "held");
        assert.equal(held.salvage, undefined);
      }
      await assert.rejects(unavailable.begin("proof"), { code: "subagent_owner_unavailable" });
      const { name, systemPrompt, definition, choicePin: pin, choiceRoute: selected } = await unavailable.get("proof");
      const spec = { name, systemPrompt, definition, claim: { choice: { pin, selected } } };
      await assert.rejects(unavailable.create({ ...spec, id: "bypass" }), { code: "subagent_owner_unavailable" });
    } // Acknowledged registry receipts are positive certificates; do not mutate them via an unrelated host.
    for (const [attempt, expectedWakes] of [proof.wakes ? 0 : 1, 0].entries()) {
      helper = child(["recover", root, String(expectedWakes), String(attempt)]);
      const result = await helper.exited;
      assert.equal(result.code, 0, result.output);
    }
    console.log(JSON.stringify({ kind: "managed-physical-crash-proof", root, scenario: mode, initialWakes: proof.wakes, reopens: 2, result: "passed" }));
  } finally {
    for (const process of [host.process, helper?.process]) if (process && process.exitCode === null && process.signalCode === null) process.kill("SIGKILL");
    await Promise.allSettled([host.exited, helper?.exited].filter(Boolean));
    const actual = proof?.command.pid && await readProcessIncarnation(proof.command.pid);
    if (actual && processIncarnationsEqual(actual, proof.command.incarnation)) {
      try { process.kill(-proof.command.pgid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; }
    }
    // On an incomplete proof, the caller retains this private scratch: there
    // is no proof that a command released just before failure has exited.
  }
}
