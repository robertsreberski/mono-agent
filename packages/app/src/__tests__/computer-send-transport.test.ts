import { chmod, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, getCurrentTools, type TranscriptContext } from "@earendil-works/pi-ai";
import { startTuiAdapter } from "@mono-agent/channel-operator";
import { resolveJsonMonoAgentConfig } from "@mono-agent/config";
import { createMonoRuntime } from "@mono-agent/turn/host";
import { confirmWebBrowserTurn, startWebServer } from "@mono-agent/web";
import { afterEach, expect, it } from "vitest";

import { browserTurnOperator } from "../channels/browser-intent.js";
import { createConfiguredAgentResponderForApp } from "../composition/configured-agent.js";
import { createComputerUseDispatchBinding, createComputerUseRuntimeExtension } from "../request-tools/computer-use.js";
import { createSharedBrowserRuntimeExtension } from "../request-tools/shared-browser.js";
import { trustedTestScratch } from "./trusted-test-scratch.js";

// Real console HTTP route → real operator → configured Pi responder with a
// scripted provider → a fake desktop driver speaking MCP over stdio. Nothing
// reaches a real desktop, browser or paid model. All names are fictional.
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

async function fakeDriver(root: string): Promise<{ command: string; log: string; fail: string }> {
  const require = createRequire(import.meta.url);
  const sdk = (path: string) => pathToFileURL(require.resolve(`@modelcontextprotocol/sdk/${path}`)).href;
  const command = join(root, "cua-driver");
  const log = join(root, "driver.log");
  const fail = join(root, "driver.fail");
  await writeFile(command, `#!${process.execPath}
import { appendFileSync, existsSync } from "node:fs";
const log = ${JSON.stringify(log)};
appendFileSync(log, "start\\n");
if (existsSync(${JSON.stringify(fail)})) process.exit(3);
const { McpServer } = await import(${JSON.stringify(sdk("server/mcp.js"))});
const { StdioServerTransport } = await import(${JSON.stringify(sdk("server/stdio.js"))});
const server = new McpServer({ name: "fictional-driver", version: "1.0.0" });
server.registerTool("screenshot", { description: "Capture the fictional screen.", inputSchema: {} }, async () => {
  appendFileSync(log, "call:screenshot\\n");
  return { content: [{ type: "text", text: "A fictional notes window is open." }] };
});
await server.connect(new StdioServerTransport());
`);
  await chmod(command, 0o755);
  return { command, log, fail };
}

it("exposes the built-in desktop tools only to the selected web message, on one reused session, and fails visibly when the driver cannot start", async () => {
  const root = await realpath(trustedTestScratch("computer-send-"));
  cleanup.push(() => rm(root, { force: true, recursive: true }));
  const workspace = join(root, "workspace"), stateDir = join(root, "console"), staticDir = join(root, "static");
  await mkdir(workspace); await mkdir(staticDir);
  await writeFile(join(staticDir, "index.html"), "<!doctype html><title>console</title>");
  const identityPath = join(root, "IDENTITY.md");
  await writeFile(identityPath, "You are a fictional testing agent.");
  const driver = await fakeDriver(root);
  const model = "claude-haiku-5-5";
  const config = resolveJsonMonoAgentConfig({ cwd: root, json: {
    runtime: { model: `anthropic:${model}`, workspace, session: { mode: "continuous", rollover: "none" } },
    context: { identityPath },
    tools: { computerUse: { backend: "cua-driver", command: driver.command } },
  } });
  const faux = fauxProvider({ provider: "anthropic", models: [{ id: model }] });
  const models = createModels(); models.setProvider(faux.provider);
  const runtime = createMonoRuntime({ workspace });
  cleanup.push(() => runtime.disposeAllSessions!());
  const sourceId = "example";
  const browserExtension = createSharedBrowserRuntimeExtension({ sourceId, workspace, policy: config.tools,
    computer: createComputerUseDispatchBinding({ config }) });
  const responder = await createConfiguredAgentResponderForApp({ config, cwd: root, runtime, runtimeOptions: { piResolvedModels: models } },
    { browserExtension, computerUseExtension: createComputerUseRuntimeExtension({ config }) });
  cleanup.push(() => (responder as typeof responder & { dispose(): Promise<void> }).dispose());
  const operator = await startTuiAdapter({ host: "127.0.0.1", port: 0, responder, info: { label: "Example Agent", model: config.runtime.model.reference },
    browserIntent: browserTurnOperator(sourceId, (scope, phase) => confirmWebBrowserTurn(scope, phase, { stateDir }), { configured: true }),
  });
  cleanup.push(() => operator.stop());
  const startedAt = new Date(performance.timeOrigin).toISOString();
  const web = await startWebServer({ host: "127.0.0.1", port: 0, name: "Example Console", stateDir, voice: false, env: {}, discoveryIntervalMs: 0, purgeIntervalMs: 0, staticDir,
    discoverImpl: async () => [{ baseUrl: operator.baseUrl, source: { schema: "agent-runtime.trace-source.v1", sourceId, label: "Example Agent",
      artifactDir: config.artifacts.dir, pid: process.pid, status: "running", health: "running", startedAt, updatedAt: startedAt, warnings: [] } }],
  });
  cleanup.push(() => web.stop());
  const base = `http://127.0.0.1:${web.port}`;
  const boot = await (await fetch(`${base}/api/v1/bootstrap`)).json() as { agents: Array<{ browserIntentInstance?: string; computerUse?: unknown }> };
  expect(boot.agents[0]?.computerUse).toEqual({ configured: true });
  const instance = boot.agents[0]!.browserIntentInstance!;
  const { thread } = await (await fetch(`${base}/api/v1/threads`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sourceId }) })).json() as { thread: { id: string } };

  const seen: Array<{ tools: string[]; fact: string | undefined; session?: string }> = [];
  const observe = ({ messages }: TranscriptContext, session?: string) => {
    const current = messages.at(-1);
    const content = current?.role === "user" ? current.content : "";
    const text = typeof content === "string" ? content : content.map(part => part.type === "text" ? part.text : "").join("");
    seen.push({ tools: getCurrentTools(messages).map(tool => tool.name).filter(name => name.includes("computer-use")).sort(),
      fact: /"computer-use":\{[^}]*\}/u.exec(text)?.[0], ...(session === undefined ? {} : { session }) });
  };
  const reply = (text: string) => fauxAssistantMessage([fauxText(text)]);
  let toolResult = "";
  faux.setResponses([
    (context, options) => { observe(context, options?.sessionId); return reply("Plain answer one."); },
    (context, options) => { observe(context, options?.sessionId); return fauxAssistantMessage([fauxToolCall("mcp__computer-use__call", { tool: "screenshot", arguments: {} }, { id: "shot" })]); },
    ({ messages }) => {
      const last = messages.at(-1);
      toolResult = last?.role === "toolResult" ? last.content.map(part => part.type === "text" ? part.text : "").join("") : "";
      return reply("Desktop answer.");
    },
    (context, options) => { observe(context, options?.sessionId); return reply("Plain answer two."); },
    (context, options) => { observe(context, options?.sessionId); return reply("Terminal client answer."); },
  ]);
  const send = async (text: string, computerUse: boolean) => {
    const response = await fetch(`${base}/api/v1/threads/${thread.id}/composer-submissions`, {
      method: "POST", headers: { "content-type": "application/json", origin: base, "X-Mono-Browser-Instance": instance },
      body: JSON.stringify({ browserMode: "off", ...(computerUse ? { computerUse: true } : {}), text, submissionId: crypto.randomUUID() }),
    });
    expect(response.status).toBe(202);
  };
  const settled = async (count: number) => {
    const deadline = Date.now() + 30_000;
    for (;;) {
      const detail = await (await fetch(`${base}/api/v1/threads/${thread.id}`)).json() as { thread: { runState: { status: string } }; messages?: unknown[] };
      const turns = (JSON.stringify(detail).match(/"role":"assistant"/gu) ?? []).length;
      if (detail.thread.runState.status !== "running" && turns >= count) return JSON.stringify(detail);
      if (Date.now() > deadline) throw new Error("Turn did not settle.");
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  };
  const driverLog = async () => (await readFile(driver.log, "utf8").catch(() => "")).trim().split("\n").filter(Boolean);

  await send("What can you do?", false);
  expect(await settled(1)).toContain("Plain answer one.");
  expect(await driverLog()).toEqual([]);
  await send("Look at my notes window.", true);
  expect(await settled(2)).toContain("Desktop answer.");
  expect(toolResult).toContain("A fictional notes window is open.");
  expect(await driverLog()).toEqual(["start", "call:screenshot"]);
  await send("Thanks, that is all.", false);
  expect(await settled(3)).toContain("Plain answer two.");
  expect(await driverLog()).toEqual(["start", "call:screenshot"]);
  expect(seen.slice(0, 3).map(({ tools, fact }) => ({ tools, fact }))).toEqual([
    { tools: [], fact: '"computer-use":{"available":false,"reason":"not_selected_for_this_message"}' },
    { tools: ["mcp__computer-use__call", "mcp__computer-use__describe"], fact: '"computer-use":{"available":true}' },
    { tools: [], fact: '"computer-use":{"available":false,"reason":"not_selected_for_this_message"}' },
  ]);
  expect(seen[0]!.session && seen[0]!.session === seen[1]!.session && seen[1]!.session === seen[2]!.session, "one reused session").toBeTruthy();

  // A selected message whose driver cannot start fails before inference; no fallback.
  await writeFile(driver.fail, "");
  await send("Look again.", true);
  const failed = await settled(4);
  expect(failed).toContain("Required MCP server unavailable: computer-use");
  expect(seen).toHaveLength(3);
  await rm(driver.fail);

  // A non-web operator client keeps the configured server, as before.
  const terminal = await fetch(operator.turnsUrl, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ client: "tui", conversationId: "tui:example", text: "Hello from the terminal." }) });
  expect(await terminal.text()).toContain("Terminal client answer.");
  expect(seen.at(-1)?.tools).toEqual(["mcp__computer-use__call", "mcp__computer-use__describe"]);
  expect(seen.at(-1)?.fact).toBeUndefined();
}, 120_000);
