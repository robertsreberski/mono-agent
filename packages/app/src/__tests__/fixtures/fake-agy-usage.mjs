// Deterministic `agy usage --json` fixture, installed inside a disposable
// synthetic HOME. Fictional values only; no network, account or real CLI.
import { appendFileSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";

const dir = dirname(process.argv[1]);
if (process.env.HOME !== dirname(dir)) process.exit(91);
const argv = process.argv.slice(2);
appendFileSync(join(dir, "starts.jsonl"), `${JSON.stringify({ argv, pid: process.pid, cwd: process.cwd(), cwdEntries: readdirSync(process.cwd()), envKeys: Object.keys(process.env).sort() })}\n`);
if (JSON.stringify(argv) !== JSON.stringify(["usage", "--json"])) process.exit(92);
const scenario = JSON.parse(readFileSync(join(dir, "scenario.json"), "utf8"));
if (scenario.delayMs) await new Promise((done) => setTimeout(done, scenario.delayMs));
process.stderr.write("fictional diagnostics that must stay private\n");
const body = scenario.bytes ? "x".repeat(scenario.bytes) : typeof scenario.stdout === "string" ? scenario.stdout : JSON.stringify(scenario.stdout);
process.stdout.write(body, () => { process.exitCode = scenario.exitCode ?? 0; });
