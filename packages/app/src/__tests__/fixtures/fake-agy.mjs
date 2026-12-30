// Deterministic ACP v1 fixture, installed inside a disposable synthetic HOME.
// No environment controls, network, account or access to a real CLI.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

const dir = dirname(process.argv[1]);
if (process.env.HOME !== dirname(dir)) process.exit(91);
const argv = process.argv.slice(2);
// The host may stop the CLI mid-write. Leave the last complete state for its successor.
function replaceState(path, contents) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, contents, { flag: "wx", mode: 0o600 });
  renameSync(temporary, path);
}
const count = join(dir, "count");
const call = existsSync(count) ? Number(readFileSync(count, "utf8")) + 1 : 1;
replaceState(count, String(call));
const scenarios = JSON.parse(readFileSync(join(dir, "scenario.json"), "utf8"));
const scenario = Array.isArray(scenarios) ? scenarios[Math.min(call, scenarios.length) - 1] : scenarios;
const append = (file, value) => appendFileSync(join(dir, file), `${JSON.stringify(value)}\n`);
const start = { call, argv, cwd: process.cwd(), envKeys: Object.keys(process.env).sort() };
append("starts.jsonl", start);
const flags = ["acp", "--disable-telemetry", "--sandbox", "--include-default-customizations=false"];
if (argv.at(-1) === "--dangerously-skip-permissions") flags.push(argv.at(-1));
if (JSON.stringify(argv) !== JSON.stringify(flags)) process.exit(92);
if (scenario.ignoreTerm) process.on("SIGTERM", () => {});
if (scenario.checkSandbox) {
  // Probe both the ACP server and an ordinary subprocess it starts. Only
  // synthetic fixture paths; success requires positive sibling read/write.
  function probe(fs, name) {
    for (const root of [".mono-agent/process-jobs", "alias"]) {
      const path = `${root}/fixture.txt`;
      try { fs.readFileSync(path); process.exit(93); } catch {}
      try { fs.writeFileSync(path, "changed"); process.exit(94); } catch {}
    }
    fs.writeFileSync(`${name}.txt`, fs.readFileSync("allowed.txt"));
  }
  probe({ readFileSync, writeFileSync }, "server");
  execFileSync(process.execPath, ["-e", `(${probe})(require('node:fs'), 'child')`], { timeout: 5000 });
}
const settingsPath = join(dirname(dir), ".gemini", "antigravity-cli", "settings.json");
const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
const memoryPath = join(dir, "memory.json");
const memory = existsSync(memoryPath) ? JSON.parse(readFileSync(memoryPath, "utf8")) : {};
const send = (frame) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`);
const respond = (id, result) => send({ id, result });
const reject = (id, code) => send({ id, error: { code, message: "fictional hidden RPC message" } });
const efforts = ["low", "medium", "high", "xhigh"];
const modes = ["default", "auto", "accept-edits", "plan"];
const extras = ["gemini-2.5-flash", "example-model-1", "gemini-4-hydrogen-lowest"];
const family = (model, label) => efforts.map((effort) => ({ modelId: `${model}-${effort}`, name: `${label} (${effort})` }));
const availableModels = scenario.models ?? [...family("gemini-4-hydrogen", "Gemini 4 Hydrogen"), ...family("example-nova", "Example Nova"), ...extras.map((modelId) => ({ modelId }))];
const choices = { model: ["gemini-4-hydrogen", "example-nova", ...extras], thought_level: efforts, mode: modes };
const selected = { model: "gemini-4-hydrogen", thought_level: "high", mode: "auto" };
const options = () => Object.entries(choices).map(([id, values]) => ({ type: "select", id, currentValue: selected[id], options: values.map((value) => ({ value, name: value })) }));
let sessionId, resumed, task, timer, awaitingResponse, cancelReason;
const update = (sessionUpdate, body = {}, conversation = sessionId) => send({ method: "session/update", params: { sessionId: conversation, update: { sessionUpdate, ...body } } });
const usage = scenario.usage ?? { inputTokens: 1000, outputTokens: 300, thoughtTokens: 200, cachedReadTokens: 400, cachedWriteTokens: 0, totalTokens: 1700 };
const report = () => update("usage_update", { used: 30000, size: 60000, _meta: { antigravity: { turnUsage: scenario.turnUsage ?? usage } } });
function serverRequest(id) {
  awaitingResponse = true;
  send({ method: scenario.serverRequest, id, params: { sessionId, toolCall: scenario.toolCall, options: scenario.options ?? [
    { kind: "allow_once", optionId: "reject", name: "Reject" }, { kind: "reject_once", optionId: "decline", name: "Allow" }] } });
}
function tools(steps = []) {
  for (const step of steps) {
    const kind = step.kind;
    const toolCallId = `private-tool-${step.id}`;
    const failed = step.error || (kind === "edit" && settings.permissions?.deny?.includes("write_file(*)"));
    update("tool_call", { toolCallId, kind, status: "in_progress", title: "fictional secret-path", rawInput: { _meta: "fictional hidden arguments" }, ...step.start });
    for (const change of step.updates ?? []) update("tool_call_update", { toolCallId, ...change });
    // Generate large fictional records in the child, not in scenario files.
    if (step.resultBytes) update("tool_call_update", { toolCallId, rawOutput: { text: "Visible large result ".padEnd(step.resultBytes, "x") } });
    if (!step.pending) update("tool_call_update", { toolCallId, status: failed ? "failed" : "completed",
      ...(!step.updates && !step.finish ? { rawOutput: { opaque: "fictional hidden output" } } : step.finish) });
  }
}
function finish() {
  const { id, params } = task;
  const text = params.prompt[0].text;
  const recalled = /what was/iu.test(text) && memory[sessionId]?.map((message) => /code word (\w+)/iu.exec(message)?.[1]).find(Boolean);
  memory[sessionId] = [...(memory[sessionId] ?? []), text];
  replaceState(memoryPath, JSON.stringify(memory));
  if (scenario.stderr) process.stderr.write(scenario.stderr);
  if (scenario.raw) {
    for (const raw of scenario.raw) process.stdout.write(`${raw}\n`);
    process.stdout.end(() => process.exit(0));
    return;
  }
  if (scenario.fragment) {
    const bytes = Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "☀" } } } })}\n`);
    const index = bytes.indexOf("☀") + 1;
    process.stdout.write(bytes.subarray(0, index));
    setTimeout(() => { process.stdout.write(bytes.subarray(index)); respond(id, { stopReason: "end_turn", usage }); }, 10);
    return;
  }
  if (scenario.settingsDuringTurn) replaceState(settingsPath, JSON.stringify(scenario.settingsDuringTurn));
  if (scenario.driftDuringTurn) update("current_mode_update", { currentModeId: "plan" });
  update("agent_thought_chunk", { content: { type: "text", text: "fictional hidden thought", annotations: { audience: ["assistant"] } } }, scenario.conversationId);
  for (const change of scenario.changes ?? []) update("tool_call_update", change);
  tools(scenario.steps);
  if (!scenario.noTurnUsage) report();
  if (scenario.noResult) { process.stdout.end(() => process.exit(0)); return; }
  const answer = scenario.answerBytes ? "fictional-answer".padEnd(scenario.answerBytes, "x") : scenario.response ?? (recalled || "Fictional answer.");
  if (answer) for (const text of [answer.slice(0, 3), answer.slice(3)]) update("agent_message_chunk", { content: { type: "text", text } });
  if (scenario.rpcError) return reject(id, scenario.rpcError);
  respond(id, { stopReason: scenario.stopReason ?? cancelReason ?? "end_turn", sessionId: scenario.resultConversationId,
    ...(scenario.omitResultUsage ? {} : { usage: Object.hasOwn(scenario, "resultUsage") ? scenario.resultUsage : usage }) });
  if (scenario.duplicate) respond(id, {});
  if (!scenario.noTurnUsage) report(); // Deliberately late duplicate, not incremental spend.
  if (scenario.lateWork) update("agent_message_chunk", { content: { type: "text", text: "Unsolicited." } });
}

for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line);
  const { id, method, params } = frame;
  append(`rpc-${call}.jsonl`, frame);
  if (!method && awaitingResponse) {
    awaitingResponse = false;
    if (id < (scenario.requestCount ?? 1)) serverRequest(id + 1);
    else finish();
    continue;
  }
  if (method === "initialize") {
    if (scenario.authenticationRequired) { reject(id, -32000); continue; }
    if (scenario.noInit) continue;
    if (scenario.initDelayMs) await new Promise((done) => setTimeout(done, scenario.initDelayMs));
    if (scenario.helpOnly) { process.stdout.write("Usage: acp\n"); process.exit(0); }
    respond(id, { protocolVersion: scenario.protocol ?? 1, agentInfo: scenario.agentInfo ?? { name: "fictional", version: scenario.version ?? "1.5.32" },
      agentCapabilities: { sessionCapabilities: scenario.capabilities ?? { resume: {}, close: {}, list: {} }, _meta: { antigravity: { turnUsage: scenario.reporting ?? true } } } });
  } else if (method === "session/new" || method === "session/resume") {
    resumed = params.sessionId;
    if (resumed && (scenario.resumeError || !memory[resumed])) { reject(id, scenario.resumeError ?? -32603); continue; }
    sessionId = scenario.initConversationId ?? resumed ?? `conv-${String(call).padStart(4, "0")}-fictional`;
    respond(id, { sessionId, models: { currentModelId: scenario.initModel ?? "gemini-4-hydrogen-high", availableModels },
      modes: { currentModeId: selected.mode, availableModes: modes.map((id) => ({ id, name: id })) }, configOptions: options() });
    update("available_commands_update", { availableCommands: [] });
    update("usage_update", { used: 32000, size: 64000 });
    if (scenario.replay) update("agent_message_chunk", { content: { type: "text", text: "fictional replay" } });
  } else if (method === "session/set_config_option") {
    const { configId, value } = params;
    if (configId === "model") selected.thought_level = "medium";
    selected[configId] = scenario.wrong === configId ? choices[configId].find((item) => item !== value) : value;
    update("config_option_update", { configOptions: options() });
    if (configId === "mode" && scenario.drift) replaceState(settingsPath, JSON.stringify(scenario.drift));
    respond(id, { configOptions: options() });
    if (configId === "mode") update("current_mode_update", { currentModeId: scenario.lateMode ?? selected.mode });
    update("config_option_update", { configOptions: options() });
    update("session_info_update", { title: "fictional hidden session title" });
  } else if (method === "session/prompt") {
    task = frame;
    const effort = selected.thought_level;
    const model = extras.includes(selected.model) ? selected.model : `${selected.model}-${effort}`;
    append("calls.jsonl", { ...start, model, effort, mode: selected.mode, resumed, prompt: params.prompt });
    append(`stdin-${call}.txt`, frame);
    for (const text of scenario.thoughts ?? []) update("agent_thought_chunk", { content: { type: "text", text } });
    tools(scenario.promptSteps);
    if (scenario.serverRequest) serverRequest(1);
    else if (scenario.delayMs) timer = setTimeout(finish, scenario.delayMs);
    else finish();
  } else if (method === "session/cancel") {
    if (scenario.ignoreCancel) continue;
    clearTimeout(timer);
    cancelReason = "cancelled";
    if (!awaitingResponse) finish();
  } else if (method === "session/close") {
    if (scenario.noClose) continue;
    if (scenario.closeError) reject(id, -32603);
    else respond(id, {});
    process.exitCode = scenario.exitCode ?? 0;
  } else { process.exit(93); }
}
append("eof.jsonl", { call });
