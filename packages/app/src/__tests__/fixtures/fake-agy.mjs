// Deterministic stand-in for the Antigravity CLI headless stream. Fictional data only.
// Event shapes follow the observed agy 1.5.x stream-json output:
//   {event:"init", conversation_id, init:{model, cwd, tools, permission_mode}}
//   {event:"step_update", step_update:{conversation_id, step_index, state:"ACTIVE"|"DONE", step_type, usage?, tool_name?, tool_info?, error_message?}}
//   {event:"result", result:{conversation_id, status, response, error?, duration_seconds, num_turns, usage, finished_reason}}
// Result usage is cumulative for the conversation; a DONE agent_response step
// carries that request's own usage. Cached input is reported apart from input,
// and thinking is included in output.
// Behavior comes from scenario.json beside this file (the child environment is an
// allowlist, so no test control travels through it). Each call appends its argv,
// cwd, environment keys and stdin to calls.jsonl for assertions.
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

let stdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { stdin += chunk; });
process.stdin.on("end", () => {
  const argv = process.argv.slice(2);
  appendFileSync(join(dir, "calls.jsonl"), `${JSON.stringify({ call, argv, cwd: process.cwd(), envKeys: Object.keys(process.env).sort(), stdin })}\n`);
  if (scenario.ignoreTerm) process.on("SIGTERM", () => {});
  const at = argv.indexOf("--conversation");
  const model = argv.includes("--model") ? argv[argv.indexOf("--model") + 1] : "example-default";
  const conversation = scenario.conversationId ?? (at >= 0 ? argv[at + 1] : `conv-${String(call).padStart(4, "0")}-fictional`);
  const write = (value) => process.stdout.write(`${typeof value === "string" ? value : JSON.stringify(value)}\n`);
  const step = (fields) => write({ event: "step_update", step_update: { conversation_id: conversation, ...fields } });
  const turn = scenario.usage ?? { input_tokens: 1000, output_tokens: 300, thinking_tokens: 200, cache_read_tokens: 400, total_tokens: 1300 };
  const previous = totals[conversation] ?? { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0, turns: 0 };
  const cumulative = Object.fromEntries(["input_tokens", "output_tokens", "thinking_tokens", "cache_read_tokens", "total_tokens"].map((key) => [key, previous[key] + (turn[key] ?? 0)]));
  const finish = () => {
    if (scenario.stderr) process.stderr.write(`${scenario.stderr}\n`);
    if (scenario.raw) for (const line of scenario.raw) write(line);
    else {
      write({ event: "init", conversation_id: conversation, init: { model: scenario.initModel ?? model, cwd: process.cwd(), tools: ["view_file"], permission_mode: scenario.permissionMode ?? "request-review" } });
      let index = 0;
      for (const tool of scenario.steps ?? []) {
        const step_index = index++;
        step({ step_index, state: "ACTIVE", step_type: "tool", tool_name: tool.name, tool_info: { name: tool.name, parameters: { path: "/fictional/secret-path" } } });
        step({ step_index, state: "DONE", step_type: "tool", tool_name: tool.name, tool_info: { name: tool.name, parameters: {}, output: "fictional output" },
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
        totals[conversation] = { ...cumulative, turns: previous.turns + 1 };
        writeFileSync(totalsPath, JSON.stringify(totals));
        write({ event: "result", result: { conversation_id: conversation, status: scenario.status ?? "SUCCESS", response: scenario.response ?? "Fictional answer.",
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
