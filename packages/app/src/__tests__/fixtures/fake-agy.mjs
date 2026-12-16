// Deterministic stand-in for the Antigravity CLI headless stream. Fictional data only.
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

let stdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { stdin += chunk; });
process.stdin.on("end", () => {
  const argv = process.argv.slice(2);
  appendFileSync(join(dir, "calls.jsonl"), `${JSON.stringify({ call, argv, cwd: process.cwd(), envKeys: Object.keys(process.env).sort(), stdin })}\n`);
  if (scenario.ignoreTerm) process.on("SIGTERM", () => {});
  const at = argv.indexOf("--conversation");
  const conversation = scenario.conversationId ?? (at >= 0 ? argv[at + 1] : `conv-${String(call).padStart(4, "0")}-fictional`);
  const write = (value) => process.stdout.write(`${typeof value === "string" ? value : JSON.stringify(value)}\n`);
  const finish = () => {
    if (scenario.stderr) process.stderr.write(`${scenario.stderr}\n`);
    if (scenario.raw) for (const line of scenario.raw) write(line);
    else {
      write({ event: "init", cwd: process.cwd() });
      for (const step of scenario.steps ?? []) {
        write({ event: "step_update", step_type: "tool", step_id: step.id, tool_info: { name: step.name, parameters: { path: "/fictional/secret-path" } } });
        write({ event: "step_update", step_type: "tool", step_id: step.id, tool_info: { name: step.name, parameters: {}, ...(step.error ? { error: { type: "denied", message: "fictional" } } : { output: "fictional output" }) } });
      }
      if (!scenario.noResult) write({ event: "result", conversation_id: conversation, status: scenario.status ?? "SUCCESS", response: scenario.response ?? "Fictional answer.",
        ...(scenario.error ? { error: scenario.error } : {}), num_turns: scenario.numTurns ?? 1,
        ...(scenario.usage === null ? {} : { usage: scenario.usage ?? { input_tokens: 1000, output_tokens: 300, thinking_tokens: 200, cache_read_tokens: 400, total_tokens: 1300 } }) });
    }
    process.exitCode = scenario.exitCode ?? 0;
  };
  if (scenario.delayMs) setTimeout(finish, scenario.delayMs);
  else finish();
  if (scenario.holdMs) setTimeout(() => {}, scenario.holdMs);
});
