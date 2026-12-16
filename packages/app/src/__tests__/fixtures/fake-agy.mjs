// Deterministic stand-in for the Antigravity CLI headless stream. Fictional data only.
// Event shapes follow the observed agy 1.5.x stream-json output:
//   {event:"init", conversation_id, init:{model, cwd, tools, permission_mode}}
//   {event:"step_update", step_update:{conversation_id, step_index, state:"ACTIVE"|"DONE", step_type, usage?, tool_name?, tool_info?, error_message?}}
//   {event:"result", result:{conversation_id, status, response, error?, duration_seconds, num_turns, usage, finished_reason}}
// Like agy 1.5.x, it reports `init` as soon as it starts, before reading any
// input, then reads one user event until end of input; end of input without
// one exits 0 with no further output.
// Result usage is cumulative for the conversation; a DONE agent_response step
// carries that request's own usage. Cached input is reported apart from input,
// and thinking is included in output.
// Behavior comes from scenario.json beside this file (the child environment is an
// allowlist, so no test control travels through it). Every start appends its argv,
// cwd and environment keys to starts.jsonl; stdin bytes are appended to
// stdin-<call>.txt as they arrive; a finished read appends to calls.jsonl.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const dir = dirname(process.argv[1]);
const counterPath = join(dir, "count");
const call = existsSync(counterPath) ? Number(readFileSync(counterPath, "utf8")) + 1 : 1;
writeFileSync(counterPath, String(call));
const scenarios = JSON.parse(readFileSync(join(dir, "scenario.json"), "utf8"));
const scenario = Array.isArray(scenarios) ? scenarios[Math.min(call, scenarios.length) - 1] : scenarios;
const totalsPath = join(dir, "totals.json");
const totals = existsSync(totalsPath) ? JSON.parse(readFileSync(totalsPath, "utf8")) : {};

const argv = process.argv.slice(2);
appendFileSync(join(dir, "starts.jsonl"), `${JSON.stringify({ call, argv, cwd: process.cwd(), envKeys: Object.keys(process.env).sort() })}\n`);
// `agy models`: tab-separated ID and display label rows, nothing read from stdin.
if (argv.length === 1 && argv[0] === "models") {
  if (scenario.modelsExit) process.exit(scenario.modelsExit);
  process.stdout.write(scenario.modelsOutput ?? ["low", "medium", "high", "xhigh"].map((effort) => `gemini-4-hydrogen-${effort}\tGemini 4 Hydrogen (${effort})\n`).join(""));
  process.exit(0);
}
if (scenario.ignoreTerm) process.on("SIGTERM", () => {});
const at = argv.indexOf("--conversation");
const model = argv.includes("--model") ? argv[argv.indexOf("--model") + 1] : "example-default";
const conversation = at >= 0 ? argv[at + 1] : `conv-${String(call).padStart(4, "0")}-fictional`;
// A misbehaving CLI may report another conversation at init or afterwards.
const initConversation = scenario.initConversationId ?? conversation;
const reported = scenario.conversationId ?? initConversation;
const write = (value) => process.stdout.write(`${typeof value === "string" ? value : JSON.stringify(value)}\n`);
const step = (fields) => write({ event: "step_update", step_update: { conversation_id: reported, ...fields } });

const init = () => {
  if (scenario.noInit) return;
  write({ event: "init", conversation_id: initConversation, init: { model: scenario.initModel === null ? undefined : scenario.initModel ?? model, cwd: process.cwd(), tools: ["view_file"],
    permission_mode: scenario.permissionMode ?? (argv.includes("--dangerously-skip-permissions") ? "always-proceed" : "request-review") } });
  if (scenario.earlyStep) step({ step_index: 0, state: "DONE", step_type: "agent_response", usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, total_tokens: 2 } });
};
if (scenario.initDelayMs) setTimeout(init, scenario.initDelayMs);
else init();

let stdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { stdin += chunk; appendFileSync(join(dir, `stdin-${call}.txt`), chunk); });
process.stdin.on("end", () => {
  appendFileSync(join(dir, "calls.jsonl"), `${JSON.stringify({ call, argv, cwd: process.cwd(), envKeys: Object.keys(process.env).sort(), stdin })}\n`);
  if (!stdin.trim()) return;
  const content = JSON.parse(stdin.trim()).message?.content ?? "";
  const memory = totals[`memory:${conversation}`] ?? [];
  // Recall from this conversation's earlier messages only, as a resumed agy conversation would.
  const recalled = /code word/iu.test(content) && /what was/iu.test(content) ? memory.map((text) => /code word (\w+)/iu.exec(text)?.[1]).find(Boolean) : undefined;
  const turn = scenario.usage ?? { input_tokens: 1000, output_tokens: 300, thinking_tokens: 200, cache_read_tokens: 400, total_tokens: 1300 };
  const previous = totals[reported] ?? { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0, turns: 0 };
  const cumulative = Object.fromEntries(["input_tokens", "output_tokens", "thinking_tokens", "cache_read_tokens", "total_tokens"].map((key) => [key, previous[key] + (turn[key] ?? 0)]));
  const finish = () => {
    if (scenario.stderr) process.stderr.write(`${scenario.stderr}\n`);
    if (scenario.raw) for (const line of scenario.raw) write(line);
    else {
      let index = 1;
      // Like the read-only probe: a write denied by the session's deny rules settles in ERROR.
      const denied = JSON.parse(argv[argv.indexOf("--settings") + 1] ?? "{}").permissions?.deny ?? [];
      for (const tool of scenario.steps ?? []) {
        const step_index = index++;
        const refused = tool.name === "write_file" && denied.includes("write_file(*)");
        step({ step_index, state: "ACTIVE", step_type: "tool", tool_name: tool.name, tool_info: { name: tool.name, parameters: { path: "/fictional/secret-path" } } });
        step({ step_index, state: refused || tool.state === "ERROR" ? "ERROR" : "DONE", step_type: "tool", tool_name: tool.name, tool_info: { name: tool.name, parameters: {}, output: "fictional output" },
          ...(tool.error ? { error_message: "fictional step error" } : {}) });
      }
      if (scenario.errorStep) step({ step_index: index++, state: "DONE", step_type: "error_message", error_message: "fictional transient error" });
      if (!scenario.noStepUsage) {
        const step_index = index++;
        step({ step_index, state: "ACTIVE", step_type: "agent_response" });
        const usage = scenario.stepUsage ?? turn;
        step({ step_index, state: "DONE", step_type: "agent_response", usage });
        // A repeated DONE for the same step must never be counted twice.
        if (scenario.repeatDone) step({ step_index, state: "DONE", step_type: "agent_response", usage });
      }
      if (!scenario.noResult) {
        totals[reported] = { ...cumulative, turns: previous.turns + 1 };
        totals[`memory:${conversation}`] = [...memory, content];
        writeFileSync(totalsPath, JSON.stringify(totals));
        write({ event: "result", result: { conversation_id: scenario.resultConversationId ?? reported, status: scenario.status ?? "SUCCESS",
          response: scenario.response ?? (recalled ?? "Fictional answer."),
          ...(scenario.error ? { error: scenario.error } : {}), duration_seconds: 1.5, num_turns: previous.turns + 1, finished_reason: "STOP",
          ...(scenario.resultUsage === null ? {} : { usage: scenario.resultUsage ?? cumulative }) } });
      }
    }
    process.exitCode = scenario.exitCode ?? 0;
  };
  if (scenario.delayMs) setTimeout(finish, scenario.delayMs);
  else finish();
  if (scenario.holdMs) setTimeout(() => {}, scenario.holdMs);
});
