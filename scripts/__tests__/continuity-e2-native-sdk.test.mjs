import { codexWireTools } from "./fixtures/codex-wire-tools.mjs";
// Native SDK subprocesses; the only provider transport is replaced by owned HTTP loopback.
import { afterEach, beforeEach, expect, it } from "vitest";
import { mkdtemp, realpath, writeFile, readFile, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { spawn } from "node:child_process";
import { once } from "node:events";
import http from "node:http";
import { zstdDecompressSync } from "node:zlib";
import { e2PhaseWork } from "../lib/continuity-e2-lineage.mjs";
import { guardedAccounting } from "../lib/continuity-guarded-accounting.mjs";
import { ROOT } from "../lib/continuity-observation-input.mjs";
import { parseConversationHistoryText, HISTORY_HEADER, HISTORY_NOTICE } from "../lib/continuity-observation-retrieval.mjs";
import { FACT, NEXT_ACTION } from "../lib/continuity-e2-tools.mjs";
import { E2_PROTECTED_TEXT } from "../lib/continuity-e2-protected.mjs";
import { SOL } from "../lib/continuity-e2-protocol.mjs";
import { replayWatchdog, REPLAY_HOOK_MS } from "./fixtures/continuity-replay-watchdog.mjs";
import { e2NativeFixture, E2_COLD_PHASE_DEADLINES, E2_NATIVE_TEST_TIMEOUT_MS, E2_PAIRED_TEST_TIMEOUT_MS } from "./fixtures/e2-native-registration.mjs";
const roots = [], servers = [];
const SDK_RETAINED_HISTORY = E2_PROTECTED_TEXT + "\n\nFictional actual SDK history result.";
const SDK_RETAINED_PREFIX = "Fictional actual SDK prefix result.";
const sdk = replayWatchdog(E2_NATIVE_TEST_TIMEOUT_MS);
beforeEach(context => sdk.begin(context));
afterEach(context => sdk.finish(context, {
  async cleanup() {
    for (const server of servers.splice(0)) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
  },
}), REPLAY_HOOK_MS);
function events(text, full = false) {
  const item = { type: "message", id: "msg_fictional", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
  return [
    { type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
    { type: "response.content_part.added", output_index: 0, content_index: 0, item_id: item.id, part: { type: "output_text", text: "", annotations: [] } },
    { type: "response.output_text.delta", output_index: 0, content_index: 0, item_id: item.id, delta: text },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id: "fictional-response", status: "completed", output: [item], service_tier: full ? "priority" : "default",
      usage: { input_tokens: full ? 272000 : 10, output_tokens: full ? 128000 : 5, input_tokens_details: full ? { cache_write_tokens: 272000 } : { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } } },
  ].map(event => `data: ${JSON.stringify(event)}\n\n`).join("");
}
function toolEvents(name, args, count) {
  const item = { type: "function_call", id: `fc_fictional_${count}`, call_id: `call_fictional_${count}`, name, arguments: JSON.stringify(args), status: "completed" };
  return [{ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
    { type: "response.function_call_arguments.delta", output_index: 0, item_id: item.id, delta: item.arguments },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id: `fictional-response-${count}`, status: "completed", output: [item], service_tier: "default", usage: { input_tokens: 10, output_tokens: 5, output_tokens_details: { reasoning_tokens: 0 } } } }]
    .map(event => `data: ${JSON.stringify(event)}\n\n`).join("");
}
function proofReply(body, count) {
  const name = codexWireTools(body).find(t => (t.name?.endsWith("History") || t.name === "History"))?.name;
  const args = input => ({ scope: "said", ...input });
  if (!name) return events("Fictional compacted context; retrieve archival evidence before answering.");
  const output = body.input.filter(i => i.type === "function_call_output").at(-1)?.output;
  // Parse the actual notice-framed response, independent of JSON key order.
  // Search can now include mode/scan before status; those are not new rounds.
  const history = parseConversationHistoryText(output);
  if (history?.action === "search") {
    const row = history.items?.find(i => i.kind === "tool" && i.toolName === "ProofRead") ?? history.items?.find(i => i.kind === "tool");
    if (!row?.recordId) throw Error("fictional_backend_missing_history_record");
    return toolEvents(name, args({ action: "get", recordId: row.recordId, chunkBytes: 8192 }), count);
  }
  if (history?.action === "get") return history.nextCursor ? toolEvents(name, args({ action: "get", cursor: history.nextCursor }), count) : events(`${FACT}; next: ${NEXT_ACTION}.`);
  return toolEvents(name, args({ action: "search", query: "proof-evidence", limit: 10 }), count);
}

it.each([false, true])("fictional backend reads search navigation without assuming adjacent action/status keys (ranked=%s)", ranked => {
  const recordId = `chr1_${"a".repeat(43)}`;
  const action = { kind: "get_record", description: "Read the complete retained record.", arguments: { action: "get", recordId, chunkBytes: 8192 } };
  const navigation = { guidance: "Previews are incomplete.", nextActions: [action] };
  const history = { action: "search", ...(ranked ? { mode: "relevance", scan: { complete: true } } : {}), status: "available",
    items: [{ kind: "tool", recordId }], navigation, untrusted: true, notice: HISTORY_NOTICE };
  const output = [HISTORY_HEADER, HISTORY_NOTICE, navigation.guidance,
    `${action.description} Exact arguments: ${JSON.stringify(action.arguments)}`, HISTORY_NOTICE, JSON.stringify(history)].join("\n");
  const wire = proofReply({ tools: [{ name: "History" }], input: [{ type: "function_call_output", output }] }, 1);
  const events = wire.trim().split("\n\n").map(frame => JSON.parse(frame.slice(6)));
  const call = events.find(event => event.type === "response.output_item.done").item;
  expect(JSON.parse(call.arguments)).toEqual({scope:"said",...action.arguments});
});

function run(options = {}) {
  return sdk.run(options.replay ? "C1 sizing" : "SDK supervisor", stage => execute(stage, options));
}
async function execute(stage, { scenario = "probe", requests = 1, rows = [{ role: "probe", model: SOL }], capUnits, reuse = false, crossOutputReuse = false, production = false, fault, arm = "pressure", replay = false, probeLookupRounds = 1, probeLookups = false, phaseStartupDelayMs = 0, historySurface, deadlines, expectedControllerError, retryOnce = false, failOdd = false, failAfter = 0 } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "e2-native-sdk-"))); roots.push(root);
  const originalHome = process.env.HOME;
  stage.check();
  // Every C1 replay sizes first, including recovery/refusal cases that must
  // reach a specific failure boundary rather than a worker timeout.
  const fixture = await e2NativeFixture(root, { rows, arm, replay, probeLookupRounds, historySurface, capUnits,
    deadlines: deadlines ?? (replay ? E2_COLD_PHASE_DEADLINES : undefined) });
  if (replay) stage.next("SDK supervisor");
  else stage.check();
  expect(process.env.HOME).toBe(originalHome);
  if (replay) { expect(fixture.sizingHomes.length).toBeGreaterThan(0); expect(new Set(fixture.sizingHomes)).toEqual(new Set([fixture.home])); }
  const received = [], wireIdentities = [], receivedBytes = []; let listenerError;
  const server = http.createServer(async (request, response) => {
    try {
      wireIdentities.push({ session: request.headers["session-id"], request: request.headers["x-client-request-id"] });
      const chunks = []; for await (const chunk of request) chunks.push(chunk); const bytes = request.headers["content-encoding"] === "zstd" ? zstdDecompressSync(Buffer.concat(chunks)) : Buffer.concat(chunks); receivedBytes.push(bytes); received.push(JSON.parse(bytes));
      const responseFault = (retryOnce && received.length > 1 || failOdd && received.length % 2 === 0) ? undefined : fault;
      if (responseFault === "dispatch-break") { request.socket.destroy(); return; }
      if (responseFault === "crash-retry" && received.length === 1 || ["model-error", "fixture-diagnostic-write", "cancel-retry"].includes(responseFault) || failAfter && received.length > failAfter) { response.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ error: { code: "fictional_backend_failure", message: "Fictional backend failure." } })); return; }
      if (responseFault?.startsWith("http-rate-json")) {
        const error = responseFault === "http-rate-json-quota" ? { code: "insufficient_quota" }
          : responseFault === "http-rate-json-mixed" ? { code: "server_error", type: "insufficient_quota" }
          : responseFault === "http-rate-json-unknown" ? { code: "fictional_unknown" } : { code: "rate_limit_exceeded" };
        response.writeHead(429, { "content-type": "application/json" }).end(JSON.stringify({ error })); return;
      }
      if (["http-quota", "http-other"].includes(responseFault)) { response.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: { code: responseFault === "http-quota" ? "insufficient_quota" : "invalid_request_error" } })); return; }
      if (responseFault === "http-context") { response.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: { code: "context_length_exceeded", message: "PRIVATE-CAUSE-CANARY" } })); return; }
      if (["http-auth", "http-rate"].includes(responseFault)) { response.writeHead(responseFault === "http-auth" ? 401 : 429).end(); return; }
      response.writeHead(200, { "content-type": "text/event-stream" });
      if (responseFault === "midstream-reset") {
        response.write('data: {"type":"response.created","response":{"id":"fictional-partial","status":"in_progress"}}\n\n');
        setTimeout(() => response.destroy(), 25); return;
      }
      if (responseFault?.startsWith("sse-")) {
        const code = { "sse-context": "context_length_exceeded", "sse-server": "server_error", "sse-stream": "stream_error", "sse-rate": "rate_limit_exceeded", "sse-overload": "overloaded_error", "sse-transient": "transient_error", "sse-auth": "authentication_error", "sse-quota": "insufficient_quota", "sse-invalid": "invalid_request_error", "sse-policy": "content_policy_violation", "sse-type": "server_error", "sse-incomplete": "service_unavailable", "sse-error": "internal_server_error", "sse-context-reset": "context_length_exceeded" }[responseFault];
        const error = responseFault === "sse-mixed-quota" ? { code: "server_error", type: "insufficient_quota" }
          : responseFault === "sse-mixed-context" ? { code: "server_error", type: "context_length_exceeded" }
          : { ...(responseFault === "sse-type" ? { type: code } : { code }), message: "PRIVATE-CAUSE-CANARY" };
        const event = responseFault === "sse-error" ? { type: "error", error } : { type: responseFault === "sse-incomplete" ? "response.incomplete" : "response.failed", response: { error } };
        const frame = `data: ${JSON.stringify(event)}\n\n`;
        if (responseFault === "sse-context-reset") { response.write(frame); setTimeout(() => response.destroy(), 25); }
        else response.end(frame);
        return;
      }
      if (["empty", "length"].includes(responseFault)) {
        const data = events(responseFault === "empty" ? "" : "Fictional response").split("\n\n").filter(Boolean).map(line => JSON.parse(line.slice(6)));
        if (responseFault === "length") { const last = data.at(-1); last.type = "response.incomplete"; last.response.status = "incomplete"; last.response.incomplete_details = { reason: "max_output_tokens" }; }
        response.end(data.map(e => `data: ${JSON.stringify(e)}\n\n`).join("")); return;
      }
      if (["cancel", "cancel-then-refuse"].includes(scenario) || ["crash", "containment", "request-timeout"].includes(responseFault)) { response.flushHeaders(); return; }
      if (replay) {
        const tool = codexWireTools(received.at(-1)).find(t => t.name === "History");
        response.end(probeLookups && tool ? toolEvents(tool.name, { scope:"said", action: "search", query: "Fictional response", limit: 1 }, received.length) : events("Fictional response"));
      }
      else if (scenario === "proof") {
        const body = received.at(-1), current = body.input.filter(i => i.role === "user").at(-1)?.content;
        if (arm === "cancel" && JSON.stringify(current).includes("Continue without repeating the completed fictional sentinel")) { response.flushHeaders(); return; }
        response.end(proofReply(body, received.length));
      } else if (scenario === "ordinary-shipping-event") response.end(events(E2_PROTECTED_TEXT));
      else if (scenario.startsWith("retained-")) {
        const text = received.length === 1 ? received[0].input.findLast(i => i.role === "user").content.filter(p => p.type === "input_text").map(p => p.text).join("\n")
          : scenario.includes("-sdk-") ? received.length === 2 ? SDK_RETAINED_HISTORY : SDK_RETAINED_PREFIX : E2_PROTECTED_TEXT;
        response.end(events(text));
      }
      else response.end(events(scenario.startsWith("lineage-pack") ? "Fictional evidence at /home/example/private/file.txt" : "FICTIONAL-SUMMARY-ANSWER-CANARY", scenario === "cap"));
    } catch (error) { listenerError = error; response.writeHead(500).end(); }
  }); servers.push(server); await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const profile = { phaseStartupDelayMs, preload: join(root, "preload.mjs"), crossOutputReuse, root: ROOT, home: fixture.home, args: fixture.args, scenario, requests, reuse, production, fault, retryOnce,
    endpoint: `http://127.0.0.1:${server.address().port}/codex/responses`, result: join(root, "result.json"), descendant: join(root, "descendant.json") };
  const profilePath = join(root, "profile.json"), preload = join(root, "preload.mjs");
  await writeFile(profilePath, JSON.stringify(profile), { mode: 0o600 });
  await writeFile(preload, `import{installE2NativeRealm}from ${JSON.stringify(pathToFileURL(join(ROOT, "scripts/__tests__/fixtures/e2-native-realm.mjs")).href)};await installE2NativeRealm(${JSON.stringify(profile)});`, { mode: 0o600 });
  const before = await readFile(fixture.args.credentialPath);
  stage.check();
  const child = spawn(process.execPath, ["--import", pathToFileURL(preload).href, join(ROOT, "scripts/__tests__/fixtures/e2-native-supervisor.mjs"), profilePath], {
    cwd: ROOT, env: { HOME: fixture.home, PATH: "/usr/bin:/bin", LANG: "C", NODE_NO_WARNINGS: "1" }, stdio: ["ignore", "ignore", "pipe"] });
  let stderr = ""; child.stderr.on("data", bytes => { stderr += bytes; }); const [code] = await once(child, "close");
  const result = JSON.parse(await readFile(profile.result, "utf8"));
  if (expectedControllerError) {
    expect(listenerError).toBeUndefined(); expect({ code, error: result.error, stderr }).toEqual({ code: 1, error: expectedControllerError, stderr: "" });
    return { ...result, received, state: JSON.parse(await readFile(join(fixture.args.outputRoot, "e2-validation-controller.json"))) };
  }
  expect(listenerError).toBeUndefined(); expect({ code, error: result.error, stderr }).toEqual({ code: 0, error: undefined, stderr: "" });
  expect(await readFile(fixture.args.credentialPath)).toEqual(before);
  expect(await readdir(join(fixture.home, ".local/state/mono-agent/lcc-e2/consumed-v1"))).toHaveLength(1);
  return { ...result, received, receivedBytes, wireIdentities, root, profile, funded: fixture.pilot.registration.schedule[0].budgets };
}
it("uses the genuine SDK and single guarded send, burns authority once, and publishes no canaries", async () => {
  const result = await run({ reuse: true }); expect(result.received).toHaveLength(1); expect(result.report.stop).toBe("completed");
  expect(result.reuse).toBe("e2_authorization_lease_invalid"); expect(result.reconciled.reconciliation).toBe(true);
  for (const canary of [result.root, "FICTIONAL-CONTEXT-CANARY", "FICTIONAL-SUMMARY-ANSWER-CANARY"]) expect(JSON.stringify(result.report)).not.toContain(canary);
}, E2_NATIVE_TEST_TIMEOUT_MS);
it("sends identical genuine SDK payload bytes with receipt capture disabled and enabled", async () => {
  const result = await run({ scenario: "probe-receipt-bytes", rows: Array.from({ length: 4 }, () => ({ role: "probe", model: SOL })) });
  expect(result.report.stop, JSON.stringify(result.report)).toBe("completed"); expect(result.receivedBytes).toHaveLength(4);
  expect(result.receivedBytes[2]).toEqual(result.receivedBytes[0]); expect(result.receivedBytes[3]).toEqual(result.receivedBytes[1]);
  expect(result.received[1].input.some(item => item.type === "function_call_output" && item.output.includes("Fictional evidence"))).toBe(true);
  expect(await readdir(join(result.root, "output/work/pressure-ceiling/work/receipts-off"))).toEqual([]);
  const directory = join(result.root, "output/work/pressure-ceiling/work/receipts-on/probe-receipts");
  const rows = await Promise.all((await readdir(directory)).filter(n => /^\d+\.json$/u.test(n)).map(async n => JSON.parse(await readFile(join(directory, n)))));
  expect(rows.map(row => row.phase).sort()).toEqual(["call", "response"]);
}, E2_NATIVE_TEST_TIMEOUT_MS);
it("refuses the next ceiling reservation above the exact cap before a third send", async () => {
  const result = await run({ scenario: "cap", requests: 3, reuse: true, capUnits: "12760000000", rows: Array.from({ length: 3 }, () => ({ role: "probe", model: SOL })) });
  expect(result.received).toHaveLength(2); expect(result.report.stop).toBe("budget_admission"); expect(result.caught).toBe("not_admitted_cap"); expect(result.reuse).toBe("e2_authorization_lease_invalid");
  expect(result.report.costs.totalUnits).toBe("7840000000");
}, E2_NATIVE_TEST_TIMEOUT_MS);
it.each(["unauthorized-summary", "direct-model", "alternate-stream"])("refuses %s before native dispatch", async scenario => {
  const result = await run({ scenario, rows: [{ role: "summary", model: SOL }, { role: "probe", model: SOL }] });
  expect(result.received).toHaveLength(0); expect(result.report.stop).toBe(scenario === "unauthorized-summary" ? "e2_summary_not_authorized" : "e2_method_forbidden");
}, E2_NATIVE_TEST_TIMEOUT_MS);
it("retains full liability when cancelled after actual response headers", async () => {
  const result = await run({ scenario: "cancel", rows: [{ role: "continuation", model: SOL }] });
  expect(result.received).toHaveLength(1); expect(result.report.retries.attempted).toBe(0); expect(result.report.costs.retainedUnits).toBe("8840000000");
}, E2_NATIVE_TEST_TIMEOUT_MS);
it("verifies generated output and an actual durable journal before accepting the SDK probe body", async () => {
  const result = await run({ scenario: "summary", rows: [{ role: "summary", model: SOL }, { role: "probe", model: SOL }] });
  expect(result.received).toHaveLength(2); expect(result.report.stop).toBe("completed"); expect(result.report.phases[0].calls.verifiedSummaries).toBe(1);
  expect(result.wireIdentities.every(h => typeof h.session === "string" && h.session.length > 0 && h.session === h.request)).toBe(true);
}, E2_NATIVE_TEST_TIMEOUT_MS);
it("binds ordinary shipping tryCompact event and native journal IDs without requiring equality", async () => {
  const result = await run({ scenario: "ordinary-shipping-event", rows: [{ role: "summary", model: SOL }, { role: "probe", model: SOL }] });
  expect(result.report.stop, JSON.stringify(result.report)).toBe("completed"); expect(result.received).toHaveLength(2);
  const state = JSON.parse(await readFile(join(result.root, "output", "e2-validation-controller.json"), "utf8")), hold = state.slots[0].holds[0];
  expect(hold.nativeCompaction.nativeOperationDigest).not.toBe(hold.operationDigest); expect(hold.summaryReceipt.durable).toBe(true);
  expect(hold.retainedPredecessor).toBeUndefined();
}, E2_NATIVE_TEST_TIMEOUT_MS);
it.each(["quotation", "carry"].flatMap(carrier => ["exact", "original", "split", "drop", "newline", "whitespace", "forged-fallback"].map(kind => [carrier, kind])))("authenticates retained %s %s through IPC consumption and native send", async (carrier, kind) => {
  const result = await run({ scenario: `retained-${carrier}-${kind}`, rows: [{ role: "summary", model: "openai-codex:gpt-6-luna" }, { role: "summary", model: SOL }, { role: "probe", model: SOL }] });
  const preSendRefusal = ["original", "newline", "whitespace", "forged-fallback"].includes(kind), refused = preSendRefusal || kind === "drop";
  expect(result.report.stop, JSON.stringify(result.report)).toBe(refused ? "e2_summary_receipt_invalid" : "completed");
  expect(result.received).toHaveLength(preSendRefusal ? 1 : kind === "drop" ? 2 : 3);
  expect(result.report.phases[0].calls.verifiedSummaries).toBe(refused ? 1 : 2);
  const state = JSON.parse(await readFile(join(result.root, "output", "e2-validation-controller.json"), "utf8"));
  const holds = state.slots[0].holds;
  expect(holds[0].consumed).toBe(true);
  // Consume is durable before body verification; a refused body retains its
  // liability but must never reach the native backend.
  expect(holds[1].consumed).toBe(true);
  expect(holds[1].nativeCompaction.nativeOperationDigest).not.toBe(holds[1].operationDigest);
  if (preSendRefusal) expect(holds[1].retainedPredecessor).toBeUndefined();
  else {
    expect(holds[1].consumed).toBe(true);
    expect(holds[1].retainedPredecessor.assembly).toBe(["split", "drop"].includes(kind) ? "split-prefix" : "summary");
    expect(JSON.stringify(result.received[1])).not.toContain("/home/example/private/");
  }
}, E2_NATIVE_TEST_TIMEOUT_MS);
function expectQuotedFrameBeforeProtection(body, frame) {
  if (frame === "clean") return;
  const marker = "<protected-historical-tuples>\n", values = {empty:"[]",malformed:"not-json",competing:'["- Fictional quoted decoy."]'};
  const text = body.input.flatMap(m=>typeof m.content === "string" ? [m.content] : (m.content??[]).map(p=>p.text??"")).join("\n");
  const offset = text.indexOf(marker + values[frame] + "\n</protected-historical-tuples>");
  expect(offset).toBeGreaterThanOrEqual(0);
  expect(text.lastIndexOf(marker)).toBeGreaterThan(offset); // Genuine structured frame follows the conversation quote.
}
const retainedSplitCases = [
  ...["control", "default"].flatMap(policy => ["quotation", "carry"].map(carrier => [policy, carrier, "clean"])),
  ...["empty", "malformed", "competing"].map(frame => ["default", "quotation", frame]),
];
it.each(retainedSplitCases)("completes a two-response retained split under %s policy with %s carrier and %s quoted frame", async (policy, carrier, frame) => {
  const scenario = `retained-${policy}-${carrier}-two-split${frame === "clean" ? "" : `-quoted-${frame}`}`;
  const result = await run({ scenario, rows: [{ role: "summary", model: "openai-codex:gpt-6-luna" }, { role: "summary", model: SOL }, { role: "summary", model: SOL }, { role: "probe", model: SOL }] });
  expect(result.report.stop,JSON.stringify(result.report)).toBe("completed"); expect(result.received).toHaveLength(4);
  expect(result.report.phases[0].calls.verifiedSummaries).toBe(3);
  expectQuotedFrameBeforeProtection(result.received[1],frame);
  const state = JSON.parse(await readFile(join(result.root,"output/e2-validation-controller.json"),"utf8")), slot = state.slots[0];
  expect(state.summaryPolicies.source).toBe(policy === "default" ? "bound-build-defaults-v1" : "protected-control-v1");
  const holds = slot.holds.slice(1,3);
  expect(holds.map(h=>h.retainedPredecessor.assembly)).toEqual(["summary","split-prefix"]);
  for (const hold of holds) {
    expect(hold.consumed).toBe(true); expect(hold.settlement.kind).toBe("settled"); expect(hold.summaryReceipt).toMatchObject({verified:true,durable:true});
    expect(hold.nativeCompaction.nativeOperationDigest).not.toBe(hold.operationDigest);
  }
  expect(holds[0].nativeCompaction.nativeOperationDigest).toBe(holds[1].nativeCompaction.nativeOperationDigest);
  expect(holds[0].retainedPredecessor.admissionId).toBe(holds[1].retainedPredecessor.admissionId);
  const lineage = slot.lineages.proof;
  expect(lineage.generated.map(g=>g.round)).toEqual(holds.map(h=>h.round));
  const rows = (await readFile(join(e2PhaseWork(join(result.root,"output"),state.schedule[0]),"sessions/journals",`${lineage.journalId}.jsonl`),"utf8")).trimEnd().split("\n").map(JSON.parse);
  const checkpoint = rows.find(r=>r.id===lineage.checkpointId).payload.compaction.checkpoint;
  expect(checkpoint.retainedSummaryCoverage.admissionId).toBe(holds[0].retainedPredecessor.admissionId);
  expect(checkpoint.summaryMessage.summary).toContain("**Turn Context (split turn):**");
}, E2_NATIVE_TEST_TIMEOUT_MS);
it.each([["quotation","clean"],["carry","clean"],...["empty","malformed","competing"].map(frame=>["quotation",frame])])("completes retained %s history under production-default policy derivation with %s quoted frame", async (carrier,frame) => {
  const result = await run({scenario:`retained-default-${carrier}-summary${frame === "clean" ? "" : `-quoted-${frame}`}`, rows:[{role:"summary",model:"openai-codex:gpt-6-luna"},{role:"summary",model:SOL},{role:"probe",model:SOL}]});
  expect(result.report.stop,JSON.stringify(result.report)).toBe("completed"); expect(result.received).toHaveLength(3);
  expectQuotedFrameBeforeProtection(result.received[1],frame);
  const state = JSON.parse(await readFile(join(result.root,"output/e2-validation-controller.json"),"utf8"));
  expect(state.summaryPolicies.source).toBe("bound-build-defaults-v1");
  const hold=state.slots[0].holds[1]; expect(hold.retainedPredecessor.assembly).toBe("summary");
  expect(hold.consumed).toBe(true); expect(hold.summaryReceipt).toMatchObject({verified:true,durable:true});
  expect(state.slots[0].lineages.proof.generated).toHaveLength(1);
},E2_NATIVE_TEST_TIMEOUT_MS);
it.each(["quotation", "carry"].flatMap(carrier => ["summary", "two-split"].map(shape => [carrier, shape])))("composes actual SDK %s %s results with shipping default options", async (carrier, shape) => {
  const count = shape === "two-split" ? 2 : 1;
  const result = await run({ scenario: `retained-default-${carrier}-sdk-${shape}`, rows: [
    { role: "summary", model: "openai-codex:gpt-6-luna" }, ...Array.from({length:count},()=>({role:"summary",model:SOL})), {role:"probe",model:SOL},
  ] });
  expect(result.report.stop, JSON.stringify(result.report)).toBe("completed");
  expect(result.received).toHaveLength(count + 2);
  const output = join(result.root,"output"), state = JSON.parse(await readFile(join(output,"e2-validation-controller.json"),"utf8")), slot = state.slots[0];
  expect(state.summaryPolicies.source).toBe("bound-build-defaults-v1");
  const work = e2PhaseWork(output,state.schedule[0]), route = JSON.parse(await readFile(join(work,"summary-options.json"),"utf8"));
  expect(route.report.summaryRequests).toHaveLength(count);
  expect(route.report.compactions).toMatchObject([{requests:count,durable:true}]);
  expect(route.requests).toHaveLength(count);
  for (const [i, options] of route.requests.entries()) {
    expect(options).toMatchObject({method:"completeSimple",reasoning:"low",transport:"sse",maxRetries:0});
    expect(options.maxTokens).toBeGreaterThan(0); expect(options.maxTokens).toBeLessThan(128000);
    expect(route.report.summaryRequests[i].maxOutputTokens).toBe(options.maxTokens);
    const body = result.received[i+1];
    expect(body.reasoning.effort).toBe("low");
    expect(body.input.some(item => item.type === "configuration_update")).toBe(false);
  }
  const holds = slot.holds.slice(1,1+count), messages = [];
  const expected = [SDK_RETAINED_HISTORY,SDK_RETAINED_PREFIX].slice(0,count);
  for (const [i,hold] of holds.entries()) {
    expect(hold.consumed).toBe(true); expect(hold.summaryReceipt).toMatchObject({verified:true,durable:true});
    const artifact = JSON.parse(await readFile(join(output,"e2-summary-results",`${slot.slotId}-${hold.round}.json`),"utf8"));
    const message = artifact.message; messages.push(message);
    expect(message.content.filter(p=>p.type==="text").map(p=>p.text).join("\n")).toBe(expected[i]);
    expect(message.usage).toMatchObject({input:10,output:5}); expect(message.usage.cost.total).toBeGreaterThan(0);
  }
  expect(holds.map(h=>h.retainedPredecessor.assembly)).toEqual(count === 2 ? ["summary","split-prefix"] : ["summary"]);
  const lineage = slot.lineages.proof;
  expect(lineage.generated).toEqual(holds.map(h=>({round:h.round,sha256:h.summaryReceipt.sha256})));
  const rows = (await readFile(join(work,"sessions/journals",`${lineage.journalId}.jsonl`),"utf8")).trimEnd().split("\n").map(JSON.parse);
  const compaction = rows.find(r=>r.id===lineage.checkpointId).payload.compaction;
  expect(compaction.summary.startsWith(expected.join("\n\n---\n\n**Turn Context (split turn):**\n\n"))).toBe(true);
  expect(compaction.checkpoint.retainedSummaryCoverage.admissionId).toBe(holds[0].retainedPredecessor.admissionId);
  expect(compaction.usage).toMatchObject({input:count*10,output:count*5});
  expect(compaction.usage.cost.total).toBeCloseTo(messages.reduce((n,m)=>n+m.usage.cost.total,0),12);
}, E2_NATIVE_TEST_TIMEOUT_MS);
it("stops changed summary text at the real gate without forwarding a probe", async () => {
  const result = await run({ scenario: "lineage-tamper", rows: [{ role: "summary", model: SOL }, { role: "probe", model: SOL }] });
  expect(result.received).toHaveLength(1); expect(result.report.stop).toBe("e2_summary_receipt_invalid");
}, E2_NATIVE_TEST_TIMEOUT_MS);

const productionRows = ["summary", "continuation", "probe"].flatMap(role => Array.from({ length: 8 }, () => ({ role, model: SOL })));
it("reconciles a crashed genuine phase child without dispatching another native request", async () => {
  const result = await run({ production: true, fault: "crash", reuse: true, rows: productionRows });
  expect(result.received, JSON.stringify(result.report)).toHaveLength(1); expect(result.report.stop).not.toBe("completed");
  expect(result.report.costs.retainedUnits).toBe("8840000000"); expect(result.reconciled.reconciliation).toBe(true); expect(result.reuse).toBe("e2_authorization_lease_invalid");
}, E2_NATIVE_TEST_TIMEOUT_MS);
it("contains a real descendant of the genuine phase child at the watchdog, retaining its hold", async () => {
  const result = await run({ production: true, fault: "containment", rows: productionRows });
  expect(result.received).toHaveLength(1); expect(result.report.retries.attempted).toBe(0); expect(result.report.stop).toBe("e2_worker_timeout");
  expect(result.report.costs.retainedUnits).toBe("8840000000");
  const descendant = JSON.parse(await readFile(result.profile.descendant, "utf8"));
  expect(() => process.kill(descendant.pid, 0)).toThrow();
}, E2_NATIVE_TEST_TIMEOUT_MS);

it("runs genuine C2 continuation/probe SDK tool rounds through the literal phase child", async () => {
  const result = await run({ production: true, scenario: "proof", arm: "switch", rows: productionRows, deadlines: E2_COLD_PHASE_DEADLINES });
  expect(result.report.stop, JSON.stringify(result.report)).toBe("completed"); expect(result.report.phases[0].score).toBe(1);
  expect(result.received.length).toBeGreaterThanOrEqual(4);
}, E2_NATIVE_TEST_TIMEOUT_MS);
it("allows only the registered completed cancellation seed-to-resume transition in one controller", async () => {
  const rows = [...Array.from({ length: 8 }, () => ({ role: "summary", model: SOL, phase: "seed" })),
    { role: "continuation", model: SOL, phase: "seed" }, ...Array.from({ length: 8 }, () => ({ role: "continuation", model: SOL, phase: "resume" })),
    ...Array.from({ length: 8 }, () => ({ role: "probe", model: SOL, phase: "resume" }))];
  const result = await run({ production: true, scenario: "proof", arm: "cancel", rows });
  expect(result.report.stop, JSON.stringify(result.report)).toBe("completed"); expect(result.report.phases).toHaveLength(2);
  expect(result.report.phases[1].score).toBe(1); expect(BigInt(result.report.costs.retainedUnits)).toBe(8840000000n);
}, E2_NATIVE_TEST_TIMEOUT_MS);

it("awaits the native completed-cut ACK before scripted tool progress across a forced read gap", async () => {
  const rows = [...Array.from({ length: 8 }, () => ({ role: "summary", model: SOL, phase: "seed" })),
    { role: "continuation", model: SOL, phase: "seed" }, ...Array.from({ length: 8 }, () => ({ role: "continuation", model: SOL, phase: "resume" })),
    ...Array.from({ length: 8 }, () => ({ role: "probe", model: SOL, phase: "resume" }))];
  const result = await run({ production: true, scenario: "proof", arm: "cancel", rows, fault: "checkpoint-read-gap" });
  expect(result.report.stop, JSON.stringify(result.report)).toBe("completed");
  expect(result.report.phases).toHaveLength(2); expect(result.report.phases[1].score).toBe(1);
  const state = JSON.parse(await readFile(join(result.root, "output/e2-validation-controller.json"), "utf8"));
  const scans = (await readFile(join(e2PhaseWork(join(result.root, "output"), state.schedule[0]), "checkpoint-read-gap.jsonl"), "utf8"))
    .trim().split("\n").map(line => JSON.parse(line));
  expect(scans.length).toBeGreaterThan(0);
  expect(scans.every(scan => scan.changedFiles === 0), JSON.stringify(scans)).toBe(true);
}, E2_NATIVE_TEST_TIMEOUT_MS);

it("replays genuine C1 snapshots and frozen private questions through both pristine checkpoint copies", async () => {
  const result = await run({ production: true, replay: true });
  expect(result.report.stop, JSON.stringify(result.report)).toBe("completed"); expect(result.received).toHaveLength(2);
  for (const body of result.received) expect(JSON.stringify(body)).toContain("PRIVATE-FROZEN-FICTIONAL-QUESTION");
  const replay = JSON.parse(await readFile(join(result.root, "output/work/replay/replay.json"), "utf8"));
  expect(replay.branches.flatMap(b => b.checkpoints.flatMap(c => c.probes.map(p => p.requests)))).toEqual([1, 1]);
  expect(result.report.phases[0].score).toBe(1);
}, E2_PAIRED_TEST_TIMEOUT_MS);

it("a genuine SDK model failure ends the authorization before any registered resume phase", async () => {
  const rows = [...Array.from({ length: 8 }, () => ({ role: "summary", model: SOL, phase: "seed" })),
    { role: "continuation", model: SOL, phase: "seed" }, { role: "continuation", model: SOL, phase: "resume" }, { role: "probe", model: SOL, phase: "resume" }];
  const result = await run({ production: true, arm: "cancel", rows, fault: "model-error", reuse: true });
  expect(result.received).toHaveLength(2); expect(result.report.schedule.visited).toBe(1); expect(result.report.schedule.remaining).toBe(1);
  expect(result.report.stop).toBe("e2_phase_failed"); expect(result.report.costs.retainedUnits).toBe("17680000000");
  expect(result.reuse).toBe("e2_authorization_lease_invalid");
}, E2_NATIVE_TEST_TIMEOUT_MS);

it("refuses independently consumed authority at a different output root through the real registry path", async () => {
  const result = await run({ crossOutputReuse: true });
  expect(result.received).toHaveLength(1);
  expect(result.crossOutputReuse).toBe("e2_authorization_already_consumed");
  expect(result.crossOutputMarker).toBe(false);
}, E2_NATIVE_TEST_TIMEOUT_MS);

it("allows a cold phase start beyond ten seconds without bypassing guarded SDK admission", async () => {
  const started = performance.now();
  const result = await run({ production: true, scenario: "proof", arm: "switch", rows: productionRows, phaseStartupDelayMs: 11_000,
    // This case deliberately spends 11s before setup. Budget the full cold
    // production proof as well; do not shorten or bypass its real watchdog.
    deadlines: { ...E2_COLD_PHASE_DEADLINES, runDeadlineMs: 120_000 } });
  expect(performance.now() - started).toBeGreaterThanOrEqual(11_000);
  expect(result.report.stop, JSON.stringify(result.report)).toBe("completed");
  expect(result.received.length).toBeGreaterThanOrEqual(4);
  expect(result.report.phases[0].calls.consumed).toBe(result.received.length);
}, E2_NATIVE_TEST_TIMEOUT_MS);

it("funds R=3 and withdraws native tools on each fourth C1 probe request", async () => {
  const result = await run({ replay: true, production: true, probeLookupRounds: 3, probeLookups: true });
  const receiptDirectory = join(result.root, "output/work/replay/probe-receipts");
  const receiptRows = await Promise.all((await readdir(receiptDirectory)).filter(n => /^\d+\.json$/u.test(n)).map(async n => JSON.parse(await readFile(join(receiptDirectory, n)))));
  expect(receiptRows.filter(r => r.phase === "call")).toHaveLength(6);
  expect(receiptRows.filter(r => r.phase === "response")).toHaveLength(6);
  expect(new Set(receiptRows.map(r => r.requestOrdinal))).toEqual(new Set([1, 2, 3]));
  for (const row of receiptRows) {
    expect(row.slotId).toMatch(/^[a-f0-9]{64}$/u); expect(row.registrationSha256).toMatch(/^[a-f0-9]{64}$/u);
    expect(row.itemOrdinal).toBe(1); expect(row.checkpoint).toBe(0);
    expect(JSON.parse(row.arguments.text).query).toBe("Fictional response");
    if (row.phase === "response") {
      const metadata = JSON.parse(row.metadata.text);
      expect(metadata.status, row.response.text).toBe("parsed"); expect(metadata.records).toHaveLength(1);
      expect(metadata.records[0].recordId).toMatch(/^chr1_/u);
    }
  }
  const publicBytes = JSON.stringify(result.report);
  for (const canary of ["Fictional response", "probe-receipt", "fictional-call"]) expect(publicBytes).not.toContain(canary);
  const slotFiles = await readdir(join(result.root, "output", "slots"));
  for (const name of slotFiles) expect(await readFile(join(result.root, "output", "slots", name), "utf8")).not.toContain("Fictional response");

  expect(result.report.stop, JSON.stringify(result.report)).toBe("completed");
  const probes = result.received.filter(body => JSON.stringify(body.input).includes("PRIVATE-FROZEN-FICTIONAL-QUESTION"));
  expect(probes).toHaveLength(8);
  expect(probes.map(body => codexWireTools(body).map(t => t.name))).toEqual([
    ["History"], ["History"], ["History"], [],
    ["History"], ["History"], ["History"], [],
  ]);
  expect(result.funded.filter(b => b.paidRole !== "summary").reduce((n, b) => n + b.maxRequests, 0)).toBe(8);
  expect(result.report.phases[0].calls.settled).toBe(result.received.length);
}, E2_PAIRED_TEST_TIMEOUT_MS);
it("settles an early native answer without spending unused R=3 continuation funding", async () => {
  const result = await run({ replay: true, production: true, probeLookupRounds: 3 });
  expect(result.report.stop, JSON.stringify(result.report)).toBe("completed");
  const probes = result.received.filter(body => JSON.stringify(body.input).includes("PRIVATE-FROZEN-FICTIONAL-QUESTION"));
  expect(probes).toHaveLength(2);
  expect(result.funded.filter(b => b.paidRole !== "summary").reduce((n, b) => n + b.maxRequests, 0)).toBe(8);
  expect(result.report.phases[0].calls.settled).toBe(result.received.length);
  expect(result.report.costs).toMatchObject({ retainedUnits: "0", activeUnits: "0" });
}, E2_PAIRED_TEST_TIMEOUT_MS);

it("kills a stalled genuine paid request on its own clock, not the longer phase watchdog", async () => {
  const started = performance.now();
  const result = await run({ production: true, fault: "request-timeout", rows: productionRows,
    deadlines: { requestDeadlineMs: 1000, phaseDeadlineMs: 60000, childWatchdogMs: 60000, runDeadlineMs: 120000 } });
  expect(result.received).toHaveLength(1); expect(result.report.retries.attempted).toBe(0); expect(result.report.stop).toBe("e2_worker_timeout");
  expect(result.report.costs).toMatchObject({ retainedUnits: "8840000000", activeUnits: "0" });
  expect(performance.now() - started).toBeLessThan(60000);
}, E2_NATIVE_TEST_TIMEOUT_MS);

it("refuses a smuggled summary in a no-lineage SDK baseline with zero fetches", async () => {
  const result = await run({ scenario: "baseline-smuggle", rows: [{ role: "probe", model: SOL }] });
  expect(result.received).toHaveLength(0); expect(result.report.stop).toBe("e2_summary_receipt_invalid");
}, E2_NATIVE_TEST_TIMEOUT_MS);
it.each(["lineage-extra-native", "lineage-extra-pack", "lineage-pack-text", "lineage-pack-sha", "archive-tamper"])("refuses %s at the genuine SDK gate with zero probe fetches", async scenario => {
  const result = await run({ scenario, rows: [{ role: "summary", model: SOL }, { role: "probe", model: SOL }] });
  expect(result.received).toHaveLength(1); expect(result.report.stop).toBe("e2_summary_receipt_invalid");
  expect(result.report.phases[0].summaryPresence).toMatchObject({ checked: 1, unobserved: 1 });
}, E2_NATIVE_TEST_TIMEOUT_MS);
it.each([["lineage-branch", "branch"], ["lineage-pack", "pack"], ["archive-absent", "none"], ["lineage-absent", "none"]])("accepts and durably reports %s at the genuine SDK boundary", async (scenario, kind) => {
  const result = await run({ scenario, rows: [{ role: "summary", model: SOL }, { role: "probe", model: SOL }] });
  expect(result.received).toHaveLength(2); expect(result.report.stop).toBe("completed");
  expect(result.report.phases[0].summaryPresence).toMatchObject({ checked: 2, unobserved: 0, [kind]: kind === "none" ? 2 : 1 });
}, E2_NATIVE_TEST_TIMEOUT_MS);

it.each(["unwitnessed-settled", "unwitnessed-own-abort"])("refuses %s in the real controller before any fetch", async scenario => {
  const result = await run({ scenario, expectedControllerError: "e2_summary_receipt_invalid" });
  expect(result.received).toHaveLength(0); expect(result.state.slots[0].terminal).toBe("integrity_stop");
  expect(result.state.slots[0].holds[0].summaryPresence).toBeUndefined();
  expect(result.state.stop).toBe("e2_summary_receipt_invalid");
}, E2_NATIVE_TEST_TIMEOUT_MS);
it.each(["unwitnessed-lost", "unwitnessed-before-send"])("allows %s without inventing a body witness", async scenario => {
  const result = await run({ scenario }); expect(result.received).toHaveLength(0);
  expect(result.report.phases[0].summaryPresence).toMatchObject({ checked: 0, unobserved: 1, none: 0 });
}, E2_NATIVE_TEST_TIMEOUT_MS);
it.each(["baseline-function-output", "baseline-reasoning-summary"])("denies %s with zero native fetches", async scenario => {
  const result = await run({ scenario }); expect(result.received).toHaveLength(0);
  expect(result.report.stop).toBe("e2_summary_receipt_invalid");
}, E2_NATIVE_TEST_TIMEOUT_MS);

it.each([
  ["model-error", "sdk_error_result", "server", 500, false],
  ["sse-context", "sdk_error_result", "context", 200, false],
  ["sse-server", "sdk_error_result", "stream", 200, false],
  ["sse-stream", "sdk_error_result", "stream", 200, false],
  ["http-auth", "sdk_error_result", "auth", 401, false],
  ["http-rate", "sdk_error_result", "rate", 429, false],
  ["http-context", "sdk_error_result", "context", 400, false],
  ["sse-rate", "sdk_error_result", "rate", 200, false],
  ["empty", "empty_final_text", "unknown", 200, true],
  ["length", "sdk_length_result", "length", 200, true],
  ["rejected", "sdk_promise_rejected", "stream", 200, true],
])("records closed %s diagnostics through the owned SDK route", async (fault, causeClass, providerClass, httpStatus, terminalUsageObserved) => {
  const result = await run({ fault });
  const cause = result.report.phases[0].diagnostics?.nativeCause;
  const retried = ["model-error", "sse-stream", "sse-server", "http-rate", "empty"].includes(fault);
  expect(cause, JSON.stringify(result.report)).toMatchObject({ round: retried ? 2 : 1, role: "probe", checkpoint: 0, causeClass, providerClass, httpStatus, terminalUsageObserved });
  expect(cause.payloadDigest).toMatch(/^[a-f0-9]{64}$/u);
  expect(cause.responseHeadersObserved).toBe(httpStatus !== null);
  expect(result.received).toHaveLength(retried ? 2 : 1);
  for (const value of [result.root, "PRIVATE-CAUSE-CANARY", "Fictional backend failure"]) expect(JSON.stringify(result.report)).not.toContain(value);
}, E2_NATIVE_TEST_TIMEOUT_MS);

it("records an unexpected SDK abortion without changing lost/abort liability", async () => {
  const result = await run({ scenario: "unexpected-abort" });
  expect(result.report.phases[0].diagnostics?.nativeCause).toMatchObject({ causeClass: "sdk_aborted_result", responseHeadersObserved: true, terminalUsageObserved: false });
  expect(result.report.costs.retainedUnits).toBe("8840000000");
}, E2_NATIVE_TEST_TIMEOUT_MS);

it("keeps accepted C1 answers outside restored roots and emits only informational partial quality on failure", async () => {
  const result = await run({ production: true, replay: true, failAfter: 1, fault: "slow-refusal" });
  expect(result.report.stop).toBe("e2_phase_failed"); expect(result.report.qualityMeasured).toBe(false);
  const base = join(result.root, "output/work/replay"), entry = JSON.parse(await readFile(join(base, "answer-progress/000001.json")));
  expect(entry).toMatchObject({ schema: "continuity-e2-answer-progress-v1", round: 1, checkpoint: 0, answer: { repeat: 1, text: "Fictional response" } });
  expect(entry.registrationSha256).toMatch(/^[a-f0-9]{64}$/u); expect(entry.payloadDigest).toMatch(/^[a-f0-9]{64}$/u);
  const partial = JSON.parse(await readFile(join(base, "partial-score.json")));
  expect(partial).toMatchObject({ schema: "continuity-e2-informational-partial-score-v1", informational: true, qualityMeasured: false, completedAnswers: 1, plannedAnswers: 2 });
  expect(partial).not.toHaveProperty("gate"); expect(result.report.phases[0].diagnostics.partialQuality).toEqual(partial);
  await expect(readFile(join(base, "whole-refusal.json"))).rejects.toMatchObject({ code: "ENOENT" });
  expect(result.report.phases[0].diagnostics.nativeCause).toMatchObject({ round: 3, causeClass: "sdk_error_result", httpStatus: 500 });
  await expect(readFile(join(base, "answers.json"))).rejects.toMatchObject({ code: "ENOENT" });
}, E2_PAIRED_TEST_TIMEOUT_MS);

it.each(["baseline-previous", "lineage-previous-forged"])("refuses %s before any corresponding SDK fetch", async scenario => {
  const hasLineage = scenario.startsWith("lineage");
  const result = await run({ scenario, rows: hasLineage ? [{ role: "summary", model: SOL }, { role: "probe", model: SOL }] : [{ role: "probe", model: SOL }] });
  expect(result.report.stop).toBe("e2_summary_receipt_invalid"); expect(result.received).toHaveLength(hasLineage ? 1 : 0);
}, E2_NATIVE_TEST_TIMEOUT_MS);

it("accepts the genuine incremental summary formatter at the SDK gate", async () => {
  const result = await run({ scenario: "lineage-previous", rows: [{ role: "summary", model: SOL }, { role: "probe", model: SOL }] });
  expect(result.report.stop).toBe("completed"); expect(result.received).toHaveLength(2);
  expect(result.report.phases[0].summaryPresence.native).toBe(1);
}, E2_NATIVE_TEST_TIMEOUT_MS);

it("reconstructs informational partial quality from durable progress after abrupt genuine C1 child loss", async () => {
  const result = await run({ production: true, replay: true, fault: "crash-after-one" });
  expect(result.received).toHaveLength(2); expect(result.report.stop).not.toBe("completed"); expect(result.report.qualityMeasured).toBe(false);
  const partial = JSON.parse(await readFile(join(result.root, "output/work/replay/partial-score.json")));
  expect(partial).toMatchObject({ informational: true, qualityMeasured: false, completedAnswers: 1 });
  expect(result.report.phases[0].diagnostics.partialQuality).toEqual(partial);
}, E2_PAIRED_TEST_TIMEOUT_MS);

it.each(["progress-write"])("keeps the paid replay successful after a %s recovery-evidence failure and reports its gap", async fault => {
  const result = await run({ production: true, replay: true, fault });
  expect(result.received).toHaveLength(2); expect(result.report.stop).toBe("completed");
  expect(result.report.phases[0].diagnostics).toMatchObject({ progressGap: fault === "answer-binding" ? 2 : 1 });
  expect(result.report.stop).not.toBe("e2_permit_invalid");
  const base = join(result.root, "output/work/replay"), answers = JSON.parse(await readFile(join(base, "answers.json"))), score = JSON.parse(await readFile(join(base, "score.json")));
  expect(answers.answers).toHaveLength(2); expect(score.report).toMatchObject({ complete: true, gate: true });
  await expect(readFile(join(base, "partial-score.json"))).rejects.toMatchObject({ code: "ENOENT" });
}, E2_PAIRED_TEST_TIMEOUT_MS);
it("reports missing answer recovery evidence in controller-only partial quality without failing its accepted paid answer", async () => {
  const result = await run({ production: true, replay: true, fault: "progress-write", failAfter: 1 });
  expect(result.received).toHaveLength(3); expect(result.report.stop).toBe("e2_phase_failed");
  expect(result.report.phases[0].diagnostics).toMatchObject({ progressGap: 1, partialQuality: { progressGap: 1, completedAnswers: 0, plannedAnswers: 2, qualityMeasured: false } });
}, E2_PAIRED_TEST_TIMEOUT_MS);
it("labels a synchronous pre-send guarded SDK refusal without misclassifying it as an SDK promise failure", async () => {
  const result = await run({ production: true, replay: true, fault: "guard-refused" });
  expect(result.received).toHaveLength(0);
  expect(result.report.phases[0].diagnostics.nativeCause).toMatchObject({ sourceStage: "guard_refused", causeClass: "guard_refused", payloadDigest: null, responseHeadersObserved: false });
}, E2_PAIRED_TEST_TIMEOUT_MS);

it("stops on an unsettled answer binding instead of treating it as optional journal I/O", async () => {
  const result = await run({ production: true, replay: true, fault: "answer-binding" });
  expect(result.report.stop).toBe("e2_phase_failed"); expect(result.report.qualityMeasured).toBe(false); expect(result.received).toHaveLength(1);
  await expect(readFile(join(result.root, "output/work/replay/answers.json"))).rejects.toMatchObject({ code: "ENOENT" });
}, E2_PAIRED_TEST_TIMEOUT_MS);
it.each(["lineage-previous-stale", "lineage-previous-cross-scope"])("refuses %s at the controller SDK boundary with no corresponding fetch", async scenario => {
  const result = await run({ scenario, rows: [{ role: "summary", model: SOL }, { role: "probe", model: SOL }] });
  expect(result.received).toHaveLength(1); expect(result.report.stop).toBe("e2_summary_receipt_invalid");
  expect(result.report.phases[0].calls.consumed).toBe(2);
}, E2_NATIVE_TEST_TIMEOUT_MS);

it("keeps malformed but registered recovery entries explicitly inconclusive with a visible gap", async () => {
  const result = await run({ production: true, replay: true, fault: "progress-malformed", failAfter: 1 });
  expect(result.report.phases[0].diagnostics).toMatchObject({ progressGap: 1, partialQuality: { progressGap: 1, completedAnswers: 0, plannedAnswers: 2, qualityMeasured: false } });
}, E2_PAIRED_TEST_TIMEOUT_MS);
it("keeps the admitted digest on a refusal before consume", async () => {
  const result = await run({ fault: "after-admit" }), state = JSON.parse(await readFile(join(result.root, "output/e2-validation-controller.json")));
  expect(result.received).toHaveLength(0); expect(state.slots[0].holds[0].consumed).toBe(false);
  expect(result.report.phases[0].diagnostics.nativeCause.payloadDigest).toBe(state.slots[0].holds[0].payloadDigest);
}, E2_NATIVE_TEST_TIMEOUT_MS);
it("still sends done when the fixture refusal artifact cannot be written", async () => {
  const result = await run({ fault: "fixture-diagnostic-write" });
  expect(result.caught).toBe("e2_phase_failed"); expect(result.report.stop).toBe("e2_phase_failed"); expect(result.received).toHaveLength(2);
}, E2_NATIVE_TEST_TIMEOUT_MS);

it.each([
  ["dispatch-break", "stream"], ["dispatch-refused", "stream"], ["dispatch-unreachable", "stream"], ["dispatch-pipe", "stream"], ["midstream-reset", "stream"], ["body-aborted", "stream"], ["body-reset", "stream"], ["body-premature", "stream"], ["body-socket", "stream"], ["sse-stream", "stream"], ["sse-server", "stream"],
  ["sse-overload", "stream"], ["sse-transient", "stream"], ["sse-type", "stream"], ["sse-incomplete", "stream"], ["sse-error", "stream"], ["model-error", "http_5xx"],
  ["http-rate", "http_429"], ["http-rate-json", "http_429"], ["http-rate-json-unknown", "http_429"], ["empty", "empty_final_text"], ["sdk-aborted", "unowned_aborted_result"],
])("retries eligible %s once with identical bytes and a fresh independently verified hold", async (fault, cause) => {
  const result = await run({ fault, retryOnce: true });
  expect(result.report.stop, JSON.stringify(result.report)).toBe("completed"); expect(result.received).toHaveLength(2);
  expect(result.receivedBytes[1]).toEqual(result.receivedBytes[0]);
  expect(result.report.retries).toEqual({ attempted: 1, succeeded: 1, causeClasses: { [cause]: 1 } });
  expect(result.report.phases[0].retries).toEqual(result.report.retries);
  const state = JSON.parse(await readFile(join(result.root, "output/e2-validation-controller.json"))), holds = state.slots[0].holds;
  expect(holds.map(h => h.payloadDigest)).toEqual([holds[0].payloadDigest, holds[0].payloadDigest]);
  expect(holds[1]).toMatchObject({ retryOf: 1, consumed: true, paidRole: holds[0].paidRole, model: holds[0].model, checkpoint: holds[0].checkpoint, reservedUnits: holds[0].reservedUnits });
  expect(holds[1].permitId).not.toBe(holds[0].permitId); expect(holds.every(h => h.summaryPresence)).toBe(true);
  if (["empty", "sdk-aborted"].includes(fault)) expect(result.report.costs.completeUnits).toBe("140000");
  else expect(result.report.costs.retainedUnits).toBe("8840000000");
}, E2_NATIVE_TEST_TIMEOUT_MS);

it.each(["http-auth", "http-context", "http-quota", "http-other", "http-rate-json-quota", "http-rate-json-mixed", "sse-mixed-quota", "sse-mixed-context", "sse-context", "sse-rate", "sse-auth", "sse-quota", "sse-invalid", "sse-policy", "sse-context-reset", "length", "sdk-unknown", "sdk-deadline", "body-deadline"])("never retries ineligible %s despite a recoverable next response", async fault => {
  const result = await run({ fault, retryOnce: true });
  expect(result.received).toHaveLength(1); expect(result.report.retries.attempted).toBe(0); expect(result.report.stop).not.toBe("completed");
}, E2_NATIVE_TEST_TIMEOUT_MS);

it("stops after the sole retry fails, retaining both lost liabilities", async () => {
  const result = await run({ fault: "model-error", reuse: true });
  expect(result.received).toHaveLength(2); expect(result.report.retries).toEqual({ attempted: 1, succeeded: 0, causeClasses: { http_5xx: 1 } });
  expect(result.report.costs.retainedUnits).toBe("17680000000"); expect(result.reuse).toBe("e2_authorization_lease_invalid");
}, E2_NATIVE_TEST_TIMEOUT_MS);
it("does not fetch a retry when the failed hold leaves insufficient cap", async () => {
  const result = await run({ fault: "model-error", retryOnce: true, capUnits: "10000000000" });
  expect(result.received).toHaveLength(1); expect(result.report.stop).toBe("budget_admission");
  expect(result.report.costs.retainedUnits).toBe("8840000000"); expect(result.report.retries.attempted).toBe(0);
  const state = JSON.parse(await readFile(join(result.root, "output/e2-validation-controller.json")));
  expect(result.report.phases[0].terminal).toBe("lost"); expect(state.slots[0].terminal).toBe("lost");
  expect(guardedAccounting("e2-validation").accountRun(state.slots).consecutiveProviderLosses).toBe(1);
}, E2_NATIVE_TEST_TIMEOUT_MS);
it("stops the ninth eligible failure without consuming another logical slot or retry", async () => {
  const result = await run({ fault: "model-error", failOdd: true, requests: 9, rows: Array.from({ length: 9 }, () => ({ role: "probe", model: SOL })) });
  expect(result.received).toHaveLength(17); expect(result.report.stop).toBe("e2_phase_failed");
  expect(result.report.retries).toEqual({ attempted: 8, succeeded: 8, causeClasses: { http_5xx: 8 } });
  expect(result.funded.reduce((n, b) => n + b.maxRequests, 0)).toBe(9);
}, E2_NATIVE_TEST_TIMEOUT_MS);
it("reconciles abrupt child loss during a retry without any automatic resend", async () => {
  const result = await run({ fault: "crash-retry", reuse: true });
  expect(result.received).toHaveLength(2); expect(result.report.stop).not.toBe("completed");
  expect(result.report.costs.retainedUnits).toBe("17680000000"); expect(result.reconciled.reconciliation).toBe(true);
  expect(result.reuse).toBe("e2_authorization_lease_invalid"); expect(result.report.retries.succeeded).toBe(0);
}, E2_NATIVE_TEST_TIMEOUT_MS);
it("retries a generated summary without accepting its failed predecessor as durable lineage", async () => {
  const result = await run({ fault: "empty", retryOnce: true, scenario: "summary", rows: [{ role: "summary", model: SOL }, { role: "probe", model: SOL }] });
  expect(result.report.stop, JSON.stringify(result.report)).toBe("completed"); expect(result.received).toHaveLength(3);
  expect(result.receivedBytes[1]).toEqual(result.receivedBytes[0]); expect(result.report.phases[0].calls.verifiedSummaries).toBe(1);
}, E2_NATIVE_TEST_TIMEOUT_MS);
it("keeps R=3 logical tool ordinals unchanged after retrying the first probe", async () => {
  const result = await run({ production: true, replay: true, probeLookupRounds: 3, probeLookups: true, fault: "model-error", retryOnce: true });
  expect(result.report.stop, JSON.stringify(result.report)).toBe("completed"); expect(result.received).toHaveLength(9);
  expect(result.receivedBytes[1]).toEqual(result.receivedBytes[0]);
  expect(result.received.map(b => codexWireTools(b).length)).toEqual([1, 1, 1, 1, 0, 1, 1, 1, 0]);
  expect(result.funded.filter(b => b.paidRole !== "summary").reduce((n,b) => n + b.maxRequests,0)).toBe(8);
}, E2_PAIRED_TEST_TIMEOUT_MS);

it("does not admit a retry after owner abort during retry IPC and releases the pending grant", async () => {
  const result = await run({ fault: "cancel-retry", retryOnce: true });
  expect(result.received).toHaveLength(1); expect(result.report.retries.attempted).toBe(0);
  const state = JSON.parse(await readFile(join(result.root, "output/e2-validation-controller.json")));
  expect(state.slots[0].holds).toHaveLength(1); expect(state.slots[0].holds[0].retryCanceled).toBe(true);
  expect(state.slots[0].retryPending).toBeUndefined(); expect(state.slots[0].terminal).toBe("lost");
}, E2_NATIVE_TEST_TIMEOUT_MS);

it("does not retain deliberate cancellation as a cause or mask a later genuine guard failure", async () => {
  const result = await run({ scenario: "cancel-then-refuse", fault: "cancel-rejected", rows: [{ role: "continuation", model: SOL }, { role: "probe", model: SOL }] });
  expect(result.received).toHaveLength(1);
  const state = JSON.parse(await readFile(join(result.root, "output/e2-validation-controller.json")));
  expect(JSON.parse(await readFile(join(e2PhaseWork(join(result.root, "output"), state.schedule[0]), "cancel-cause.json")))).toBeNull();
  expect(state.slots[0].holds[0].nativeCause).toBeUndefined();
  expect(result.report.phases[0].diagnostics.nativeCause).toMatchObject({ round: 2, causeClass: "guard_refused", ownerCanceled: false });
}, E2_NATIVE_TEST_TIMEOUT_MS);

it("carries unified registration through the real phase child and guarded SDK tool checks", async () => {
  const result = await run({ production: true, scenario: "proof", arm: "switch", rows: productionRows, historySurface: "unified", deadlines: E2_COLD_PHASE_DEADLINES });
  expect(result.report.stop, JSON.stringify(result.report)).toBe("completed");
  expect(result.report.historySurface).toBe("unified");
  const historyOffers = result.received.flatMap(body => codexWireTools(body)).filter(t => ["History", "History"].includes(t.name));
  expect(historyOffers.length).toBeGreaterThan(0);
  expect(historyOffers.every(t => t.name === "History")).toBe(true);
}, E2_NATIVE_TEST_TIMEOUT_MS);
