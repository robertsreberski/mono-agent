import { chmod, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, getCurrentTools, toToolDeclaration, type TranscriptContext } from "@earendil-works/pi-ai";
import { startTuiAdapter } from "@mono-agent/channel-operator";
import { resolveJsonMonoAgentConfig } from "@mono-agent/config";
import { createMonoRuntime } from "@mono-agent/turn/host";
import { confirmWebAgentEntry, confirmWebBrowserTurn, createWebSharedBrowserClient, startWebServer } from "@mono-agent/web";
import { WebSocket } from "ws";
import { afterEach, expect, it } from "vitest";

import { browserTurnOperator } from "../channels/browser-intent.js";
import { createConfiguredAgentResponderForApp } from "../composition/configured-agent.js";
import { createAgentEntryRuntimeExtension } from "../request-tools/agent-entry.js";
import { createComputerUseDispatchBinding, createComputerUseRuntimeExtension } from "../request-tools/computer-use.js";
import { createSharedBrowserRuntimeExtension } from "../request-tools/shared-browser.js";
import { trustedTestScratch } from "./trusted-test-scratch.js";

// Real console route → real operator → configured Pi responder with a scripted
// provider → a fake desktop driver (MCP over stdio) or a fake agent-browser.
// Nothing reaches a real desktop, browser, account or paid model. Fictional names only.
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

/** The driver reads the console's live projection itself when it starts and acts, proving the order. */
async function fakeDriver(root: string): Promise<{ command: string; log: string }> {
  const require = createRequire(import.meta.url);
  const sdk = (path: string) => pathToFileURL(require.resolve(`@modelcontextprotocol/sdk/${path}`)).href;
  const command = join(root, "cua-driver");
  const log = join(root, "driver.log");
  const target = join(root, "console.json");
  await writeFile(command, `#!${process.execPath}
import { appendFileSync, readFileSync } from "node:fs";
const log = ${JSON.stringify(log)};
const observe = async () => {
  try {
    const { base, threadId } = JSON.parse(readFileSync(${JSON.stringify(target)}, "utf8"));
    const detail = await (await fetch(base + "/api/v1/threads/" + threadId)).json();
    return detail.thread.agentAccess?.computer?.state ?? "none";
  } catch { return "unknown"; }
};
appendFileSync(log, "start:" + await observe() + "\\n");
const exit = () => { try { appendFileSync(log, "exit\\n"); } catch {} process.exit(0); };
process.once("SIGTERM", exit);
process.stdin.once("end", exit);
const { McpServer } = await import(${JSON.stringify(sdk("server/mcp.js"))});
const { StdioServerTransport } = await import(${JSON.stringify(sdk("server/stdio.js"))});
const server = new McpServer({ name: "fictional-driver", version: "1.0.0" });
server.registerTool("screenshot", { description: "Capture the fictional screen.", inputSchema: {} }, async () => {
  appendFileSync(log, "call:screenshot:" + await observe() + "\\n");
  return { content: [{ type: "text", text: "A fictional notes window is open." }] };
});
await server.connect(new StdioServerTransport());
`);
  await chmod(command, 0o755);
  return { command, log };
}

const toolNames = (context: TranscriptContext) => getCurrentTools(context.messages).map(tool => tool.name).sort();
const lastToolResult = (context: TranscriptContext) => {
  const last = context.messages.at(-1);
  return last?.role === "toolResult" ? { text: last.content.map(part => part.type === "text" ? part.text : "").join(""), isError: last.isError } : undefined;
};
const lastUserText = (context: TranscriptContext) => {
  const current = [...context.messages].reverse().find(message => message.role === "user");
  const content = current?.role === "user" ? current.content : "";
  return typeof content === "string" ? content : content.map(part => part.type === "text" ? part.text : "").join("");
};

it("starts desktop control only when the agent uses it in a neutral owner message, shows it first, and honours Stop and explicit Off", async () => {
  const root = await realpath(trustedTestScratch("agent-entry-computer-"));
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
    computer: createComputerUseDispatchBinding({ config }),
    agentEntry: createAgentEntryRuntimeExtension({ sourceId, config, policy: config.tools, workspace }) });
  const responder = await createConfiguredAgentResponderForApp({ config, cwd: root, runtime, runtimeOptions: { piResolvedModels: models } },
    { browserExtension, computerUseExtension: createComputerUseRuntimeExtension({ config }) });
  cleanup.push(() => (responder as typeof responder & { dispose(): Promise<void> }).dispose());
  const steps: string[] = [];
  const operator = await startTuiAdapter({ host: "127.0.0.1", port: 0, responder, info: { label: "Example Agent", model: config.runtime.model.reference },
    browserIntent: browserTurnOperator(sourceId, (scope, phase) => confirmWebBrowserTurn(scope, phase, { stateDir }), { configured: true }, {
      verify: async (scope, step) => { steps.push("capability" in step ? `${step.phase}:${step.capability}` : step.phase); await confirmWebAgentEntry(scope, step, { stateDir }); },
    }),
  });
  cleanup.push(() => operator.stop());
  const startedAt = new Date(performance.timeOrigin).toISOString();
  const web = await startWebServer({ host: "127.0.0.1", port: 0, name: "Example Console", stateDir, voice: false, env: {}, discoveryIntervalMs: 0, purgeIntervalMs: 0, staticDir,
    discoverImpl: async () => [{ baseUrl: operator.baseUrl, source: { schema: "agent-runtime.trace-source.v1", sourceId, label: "Example Agent",
      artifactDir: config.artifacts.dir, pid: process.pid, status: "running", health: "running", startedAt, updatedAt: startedAt, warnings: [] } }],
  });
  cleanup.push(() => web.stop());
  const base = `http://127.0.0.1:${web.port}`;
  const boot = await (await fetch(`${base}/api/v1/bootstrap`)).json() as { agents: Array<{ browserIntentInstance?: string; agentEntry?: unknown }>; browserExtension: { agentEntryVersion?: number } };
  expect(boot.agents[0]?.agentEntry).toEqual({ version: 1 });
  expect(boot.browserExtension.agentEntryVersion).toBe(1);
  const instance = boot.agents[0]!.browserIntentInstance!;
  const { thread } = await (await fetch(`${base}/api/v1/threads`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sourceId }) })).json() as { thread: { id: string } };
  await writeFile(join(root, "console.json"), JSON.stringify({ base, threadId: thread.id }));
  const detail = async () => await (await fetch(`${base}/api/v1/threads/${thread.id}`)).json() as { thread: { runState: { id: string; status: string }; agentAccess?: { turnId: string; computer?: { state: string; origin: string } } } };

  const seen: Array<{ tools: string[]; fact: string | undefined }> = [];
  const observe = (context: TranscriptContext) => {
    seen.push({ tools: toolNames(context).filter(name => name.includes("computer-use")), fact: /"computer-use":\{[^}]*\}/u.exec(lastUserText(context))?.[0] });
  };
  const reply = (text: string) => fauxAssistantMessage([fauxText(text)]);
  const results: Array<{ text: string; isError: boolean } | undefined> = [];
  let declarationBytes = 0;
  let stopped: unknown;
  faux.setResponses([
    // A: neutral, never used.
    (context) => {
      observe(context);
      declarationBytes = JSON.stringify(getCurrentTools(context.messages).filter(tool => tool.name.includes("computer-use")).map(toToolDeclaration)).length;
      return reply("Plain answer.");
    },
    // B: neutral, the agent decides to use the desktop.
    (context) => { observe(context); return fauxAssistantMessage([fauxToolCall("mcp__computer-use__describe", {}, { id: "list" })]); },
    async (context) => {
      results.push(lastToolResult(context));
      const now = await detail();
      expect(now.thread.agentAccess?.computer).toEqual({ state: "active", origin: "agent" });
      return fauxAssistantMessage([fauxToolCall("mcp__computer-use__call", { tool: "screenshot", arguments: {} }, { id: "shot" })]);
    },
    async (context) => {
      results.push(lastToolResult(context));
      const now = await detail();
      const response = await fetch(`${base}/api/v1/threads/${thread.id}/agent-access/stop`, { method: "POST",
        headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ turnId: now.thread.runState.id, capability: "computer" }) });
      stopped = await response.json();
      return fauxAssistantMessage([fauxToolCall("mcp__computer-use__call", { tool: "screenshot", arguments: {} }, { id: "again" })]);
    },
    (context) => { results.push(lastToolResult(context)); return reply("Stopped as asked."); },
    // C: explicit Off. D: an older client that sends nothing.
    (context) => { observe(context); return reply("Off answer."); },
    (context) => { observe(context); return reply("Old client answer."); },
  ]);
  const send = async (text: string, agentEntry?: Record<string, string>) => {
    const response = await fetch(`${base}/api/v1/threads/${thread.id}/composer-submissions`, {
      method: "POST", headers: { "content-type": "application/json", origin: base, "X-Mono-Browser-Instance": instance },
      body: JSON.stringify({ browserMode: "off", ...(agentEntry ? { agentEntry } : {}), text, submissionId: crypto.randomUUID() }),
    });
    expect(response.status).toBe(202);
  };
  const settled = async (count: number) => {
    const deadline = Date.now() + 30_000;
    for (;;) {
      const current = await (await fetch(`${base}/api/v1/threads/${thread.id}`)).text();
      const turns = (current.match(/"role":"assistant"/gu) ?? []).length;
      if (!current.includes('"status":"running"') && turns >= count) return current;
      if (Date.now() > deadline) throw new Error("Turn did not settle.");
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  };
  const driverLog = async () => (await readFile(driver.log, "utf8").catch(() => "")).trim().split("\n").filter(Boolean);

  await send("What can you do?", { computer: "auto" });
  expect(await settled(1)).toContain("Plain answer.");
  expect(await driverLog()).toEqual([]);
  expect(steps).toEqual(["claim"]);

  await send("Look at my notes window, then stop.", { computer: "auto" });
  const after = await settled(2);
  expect(after).toContain("Stopped as asked.");
  // The driver started only after the console showed "starting", and acted only once "active".
  expect((await driverLog()).filter(line => line !== "exit")).toEqual(["start:starting", "call:screenshot:active"]);
  expect(results[0]?.text).toContain("- screenshot: Capture the fictional screen.");
  expect(results[1]?.text).toContain("A fictional notes window is open.");
  expect(stopped).toMatchObject({ stopped: true });
  expect(results[2]).toMatchObject({ isError: true });
  expect(results[2]?.text).toMatch(/not available for the rest of this response/u);
  // Every action is gated, the first included; the refused one ends access and tells the console.
  expect(steps).toEqual(["claim", "claim", "activate:computer", "bind:computer", "use:computer", "use:computer", "use:computer", "abandon:computer"]);
  expect((await detail()).thread.agentAccess).toBeUndefined();

  await send("Only answer in text.", { computer: "off" });
  expect(await settled(3)).toContain("Off answer.");
  await send("Hello from an older client.");
  expect(await settled(4)).toContain("Old client answer.");
  expect((await driverLog()).filter(line => line !== "exit")).toHaveLength(2);
  expect(seen).toEqual([
    { tools: ["mcp__computer-use__call", "mcp__computer-use__describe"], fact: '"computer-use":{"available":true,"reason":"starts_on_first_use"}' },
    { tools: ["mcp__computer-use__call", "mcp__computer-use__describe"], fact: '"computer-use":{"available":true,"reason":"starts_on_first_use"}' },
    { tools: [], fact: '"computer-use":{"available":false,"reason":"not_selected_for_this_message"}' },
    { tools: [], fact: '"computer-use":{"available":false,"reason":"not_selected_for_this_message"}' },
  ]);
  // Roster overhead of the idle pair, recorded for the report.
  expect(declarationBytes).toBeGreaterThan(0);
  await writeFile(join(process.cwd(), "..", "..", "node_modules", "agent-entry-logs", "roster-computer-bytes.txt"), `${String(declarationBytes)}\n`).catch(() => undefined);
}, 120_000);

const FAKE_BROWSER = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const home = path.dirname(process.argv[1]);
if (args[0] === "--version") { console.log("agent-browser 0.33.1"); process.exit(0); }
fs.appendFileSync(path.join(home, "calls.log"), JSON.stringify({ args: args.filter(arg => !arg.startsWith("/")), cdp: Boolean(process.env.AGENT_BROWSER_CDP) }) + "\n");
if (args.includes("close")) { console.log(JSON.stringify({ success: true, data: { closed: true }, error: null })); process.exit(0); }
let input = "";
process.stdin.on("data", chunk => { input += chunk; });
process.stdin.on("end", () => {
  const steps = [];
  for (const command of JSON.parse(input)) {
    const [name, ...rest] = command;
    let result = { ok: true };
    if (name === "open") result = { url: rest[0], title: "Example Shop" };
    else if (name === "get" && rest[0] === "url") result = { url: "https://shop.example/" };
    else if (name === "get" && rest[0] === "title") result = { title: "Example Shop" };
    else if (name === "snapshot") result = { refs: { e1: { role: "button", name: "Track parcel" } }, snapshot: "- button \"Track parcel\" [ref=e1]" };
    steps.push({ command, success: true, result, error: null });
  }
  console.log(JSON.stringify(steps));
});
`;

async function browserFixture() {
  const root = await realpath(trustedTestScratch("agent-entry-browser-"));
  cleanup.push(() => rm(root, { force: true, recursive: true }));
  const workspace = join(root, "workspace");
  await mkdir(workspace);
  const identityPath = join(root, "IDENTITY.md");
  await writeFile(identityPath, "You are a fictional testing agent.");
  const browserCommand = join(root, "agent-browser");
  await writeFile(browserCommand, FAKE_BROWSER, { mode: 0o700 });
  const model = "claude-haiku-5-5";
  const config = resolveJsonMonoAgentConfig({ cwd: root, json: {
    runtime: { model: `anthropic:${model}`, workspace, session: { mode: "continuous", rollover: "none" } },
    context: { identityPath }, tools: { allowedTools: ["*"] },
  } });
  const faux = fauxProvider({ provider: "anthropic", models: [{ id: model }] });
  const models = createModels(); models.setProvider(faux.provider);
  const runtime = createMonoRuntime({ workspace });
  cleanup.push(() => runtime.disposeAllSessions!());
  const sourceId = "example";
  const stateDir = join(root, "console");
  const grants: string[] = [];
  const browserExtension = createSharedBrowserRuntimeExtension({ sourceId, workspace, policy: config.tools, browserCommand,
    agentEntry: createAgentEntryRuntimeExtension({ sourceId, config, policy: config.tools, workspace, browserCommand,
      createClient: async request => {
        grants.push(request.client ?? "unknown");
        return await createWebSharedBrowserClient(request, { stateDir });
      }, browserCli: { hostEnv: { PATH: process.env.PATH, HOME: root } } }) });
  const responder = await createConfiguredAgentResponderForApp({ config, cwd: root, runtime, runtimeOptions: { piResolvedModels: models } },
    { browserExtension, computerUseExtension: createComputerUseRuntimeExtension({ config }) });
  cleanup.push(() => (responder as typeof responder & { dispose(): Promise<void> }).dispose());
  return { root, stateDir, sourceId, config, responder, faux, grants };
}

it("runs a lazy Chrome tool loop through the real owner, operator and responder, without a shell grant or mode switch", async () => {
  const { root, stateDir, sourceId, config, responder, faux, grants } = await browserFixture();
  const steps: string[] = [];
  const operator = await startTuiAdapter({ host: "127.0.0.1", port: 0, responder, info: { label: "Example Agent", model: config.runtime.model.reference },
    browserIntent: browserTurnOperator(sourceId, async () => {}, { configured: false }, {
      verify: async (scope, step) => {
        steps.push(step.phase === "claim" ? "claim" : `${step.phase}:${step.mode}`);
        await confirmWebAgentEntry(scope, step, { stateDir });
      },
    }),
  });
  cleanup.push(() => operator.stop());
  const staticDir = join(root, "static");
  await mkdir(staticDir);
  await writeFile(join(staticDir, "index.html"), "<!doctype html><title>console</title>");
  const startedAt = new Date(performance.timeOrigin).toISOString();
  const web = await startWebServer({ host: "127.0.0.1", port: 0, name: "Example Console", stateDir, voice: false, env: {}, discoveryIntervalMs: 0, purgeIntervalMs: 0, staticDir,
    discoverImpl: async () => [{ baseUrl: operator.baseUrl, source: { schema: "agent-runtime.trace-source.v1", sourceId, label: "Example Agent",
      artifactDir: config.artifacts.dir, pid: process.pid, status: "running", health: "running", startedAt, updatedAt: startedAt, warnings: [] } }],
  });
  cleanup.push(() => web.stop());
  const base = `http://127.0.0.1:${web.port}`;
  const boot = await (await fetch(`${base}/api/v1/bootstrap`)).json() as { agents: Array<{ browserIntentInstance: string; chromeEntry?: unknown }>; browserExtension: { ids: string[] } };
  expect(boot.agents[0]?.chromeEntry).toEqual({ version: 1 });
  const socket = new WebSocket(`${base.replace("http", "ws")}/api/v1/browser/extension`, { origin: `chrome-extension://${boot.browserExtension.ids[0]}` });
  cleanup.push(async () => socket.terminate());
  await new Promise<void>((resolve, reject) => {
    socket.once("error", reject);
    socket.once("open", () => socket.send(JSON.stringify({ type: "hello", protocol: 1, extension: { version: "0.0.0-test" } })));
    socket.on("message", data => {
      const frame = JSON.parse(String(data));
      if (frame.type === "welcome") resolve();
      if (frame.type === "session.open") socket.send(JSON.stringify({ type: "session.opened", session: frame.session }));
      if (frame.type === "handoff") socket.send(JSON.stringify({ type: "handoff.resolve", session: frame.session, handoffId: frame.handoffId, outcome: "done" }));
    });
  });
  const headers = { "content-type": "application/json", origin: base, "X-Mono-Browser-Instance": boot.agents[0]!.browserIntentInstance };
  const { thread } = await (await fetch(`${base}/api/v1/threads`, { method: "POST", headers, body: JSON.stringify({ sourceId }) })).json() as { thread: { id: string } };
  const path = `${base}/api/v1/threads/${thread.id}`;
  const results: ReturnType<typeof lastToolResult>[] = [];
  const call = (name: string, args: Record<string, string>) => fauxAssistantMessage([fauxToolCall(name, args, { id: `step${results.length}` })]);
  faux.setResponses([
    context => {
      expect(toolNames(context).filter(name => name.startsWith("Browser"))).toEqual(["Browser", "BrowserHandoff", "BrowserStatus"]);
      expect(grants).toEqual([]);
      return call("Browser", { action: "open", browser: "isolated" }); // missing URL must not lock or start
    },
    context => { results.push(lastToolResult(context)); return call("BrowserStatus", {}); },
    context => { results.push(lastToolResult(context)); return call("Browser", { action: "snapshot", browser: "isolated" }); },
    context => { results.push(lastToolResult(context)); return call("Browser", { action: "snapshot", browser: "shared" }); },
    context => { results.push(lastToolResult(context)); return call("BrowserHandoff", { reason: "Please finish signing in." }); },
    async context => {
      results.push(lastToolResult(context));
      const now = await (await fetch(path)).json() as { thread: { agentAccess: { turnId: string } } };
      await fetch(`${path}/agent-access/stop`, { method: "POST", headers, body: JSON.stringify({ turnId: now.thread.agentAccess.turnId, capability: "browser" }) });
      return call("BrowserStatus", {});
    },
    context => { results.push(lastToolResult(context)); return fauxAssistantMessage([fauxText("Example finished.")]); },
  ]);
  expect((await fetch(`${path}/composer-submissions`, { method: "POST", headers,
    body: JSON.stringify({ browserMode: "off", agentEntry: { browser: "auto-with-chrome" }, text: "Review the example.", submissionId: crypto.randomUUID() }),
  })).status).toBe(202);
  let detail = await (await fetch(path)).text();
  const deadline = Date.now() + 20_000;
  while (detail.includes('"status":"running"') && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 25));
    detail = await (await fetch(path)).text();
  }
  expect(grants).toEqual(["tool"]);
  expect(results.map(result => result?.isError)).toEqual([true, false, true, false, false, true]);
  expect(results[4]?.text).toContain("done");
  expect(results[5]?.text).toContain("browser_access_ended");
  expect(steps).toEqual(["claim", "activate:shared", "bind:shared", "use:shared", "use:shared", "use:shared", "use:shared", "abandon:shared"]);
  expect(detail).toContain("Example finished.");
  expect(detail).not.toContain("ws://");
  const log = await readFile(join(root, "calls.log"), "utf8");
  expect(log).toContain('"cdp":true');
  expect(log).not.toContain("/internal/v1/browser/");
  faux.setResponses([context => {
    expect(toolNames(context).filter(name => name.startsWith("Browser"))).toEqual([]);
    return fauxAssistantMessage([fauxText("Text only.")]);
  }]);
  expect((await fetch(`${path}/composer-submissions`, { method: "POST", headers,
    body: JSON.stringify({ browserMode: "off", agentEntry: { browser: "off" }, text: "Summarize.", submissionId: crypto.randomUUID() }),
  })).status).toBe(202);
  while (!detail.includes("Text only.") && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 25));
    detail = await (await fetch(path)).text();
  }
  expect(detail).toContain("Text only.");
  expect(grants).toEqual(["tool"]);
}, 60_000);

it("offers agent-started browsing only as the isolated browser, confirms each step, and never shares Chrome or a CDP endpoint", async () => {
  const { root, sourceId, config, responder, faux } = await browserFixture();
  const steps: string[] = [];
  let refuse: string | undefined;
  const operator = await startTuiAdapter({ host: "127.0.0.1", port: 0, responder, info: { label: "Example Agent", model: config.runtime.model.reference },
    browserIntent: browserTurnOperator(sourceId, async () => {}, { configured: false }, {
      verify: async (_scope, step) => {
        const name = "capability" in step ? `${step.phase}:${step.capability}` : step.phase;
        steps.push(name);
        if (name === refuse) throw new Error("fictional console refusal");
      },
    }),
  });
  cleanup.push(() => operator.stop());
  const info = await (await fetch(operator.infoUrl)).json() as { capabilities: { browserIntent: { instance: string }; agentEntry?: unknown } };
  expect(info.capabilities.agentEntry).toEqual({ version: 1 });
  const { instance } = info.capabilities.browserIntent;
  let turn = 0;
  const dispatch = async (entry: boolean) => {
    turn += 1;
    const web = { threadId: "thread-browser", turnId: `turn-${String(turn)}`, userMessageId: `message-${String(turn)}`, ownerText: "Check the example parcel page.",
      ...(entry ? { agentEntry: { schema: 1, browser: "isolated" } } : {}) };
    const response = await fetch(`${operator.baseUrl}/v1/${entry ? "browser/turns" : "turns"}`, {
      method: "POST", headers: { "content-type": "application/json", ...(entry ? { "X-Mono-Browser-Instance": instance } : {}) },
      body: JSON.stringify({ client: "web", conversationId: `web:${web.threadId}`, text: web.ownerText, metadata: { web },
        ...(entry ? { agentEntry: { version: 1, sourceId, instance, entryId: String(turn).repeat(43).slice(0, 43), browser: "isolated" } } : {}) }),
    });
    return await response.text();
  };
  const browserCalls = async () => (await readFile(join(root, "calls.log"), "utf8").catch(() => "")).trim().split("\n").filter(Boolean)
    .map(line => JSON.parse(line) as { args: string[]; cdp: boolean });
  const results: Array<{ text: string; isError: boolean } | undefined> = [];
  const rosters: string[][] = [];
  let facts = "";
  let browserDeclaration = "";
  faux.setResponses([
    (context) => {
      rosters.push(toolNames(context));
      facts = /"Browser":\{[^}]*\}/u.exec(lastUserText(context))?.[0] ?? "";
      browserDeclaration = JSON.stringify(getCurrentTools(context.messages).filter(tool => tool.name === "Browser").map(toToolDeclaration));
      return fauxAssistantMessage([fauxToolCall("Browser", { action: "open", url: "https://shop.example/", browser: "shared" }, { id: "shared" })]);
    },
    (context) => {
      results.push(lastToolResult(context));
      return fauxAssistantMessage([fauxToolCall("Browser", { action: "open", url: "https://shop.example/", browser: "isolated" }, { id: "open" })]);
    },
    (context) => {
      results.push(lastToolResult(context));
      return fauxAssistantMessage([fauxToolCall("Browser", { action: "snapshot", browser: "isolated" }, { id: "snap" })]);
    },
    (context) => { results.push(lastToolResult(context)); return fauxAssistantMessage([fauxText("Isolated answer.")]); },
    // A plain (unarmed) request: no Browser at all.
    (context) => { rosters.push(toolNames(context)); return fauxAssistantMessage([fauxText("Plain answer.")]); },
    // The console refuses the start: a tool error, the CLI never runs.
    (context) => {
      rosters.push(toolNames(context));
      return fauxAssistantMessage([fauxToolCall("Browser", { action: "open", url: "https://shop.example/", browser: "isolated" }, { id: "refused" })]);
    },
    (context) => { results.push(lastToolResult(context)); return fauxAssistantMessage([fauxText("Refused answer.")]); },
  ]);

  const firstBody = await dispatch(true);
  expect(firstBody).toContain("Isolated answer.");
  expect(rosters[0]!.filter(name => name.includes("Browser"))).toEqual(["Browser"]);
  expect(facts).toBe('"Browser":{"available":true,"reason":"starts_on_first_use"}');
  expect(browserDeclaration).toContain("isolated");
  expect(browserDeclaration).not.toContain("Shared Chrome is the default");
  // A shared call fails validation before anything starts.
  expect(results[0]?.isError).toBe(true);
  expect(results[1]?.isError).toBe(false);
  expect(results[2]?.text).toContain("Track parcel");
  expect(steps).toEqual(["claim", "activate:browser", "bind:browser", "use:browser", "use:browser"]);
  const calls = await browserCalls();
  expect(calls.length).toBeGreaterThan(0);
  expect(calls.every(call => call.cdp === false)).toBe(true);

  expect(await dispatch(false)).toContain("Plain answer.");
  expect(rosters[1]!.some(name => name.includes("Browser"))).toBe(false);

  refuse = "activate:browser";
  const before = calls.length;
  expect(await dispatch(true)).toContain("Refused answer.");
  expect(results[3]).toMatchObject({ isError: true });
  expect(results[3]?.text).toContain("browser_access_ended");
  expect((await browserCalls()).length).toBe(before);
  await writeFile(join(process.cwd(), "..", "..", "node_modules", "agent-entry-logs", "roster-browser-bytes.txt"), `${String(browserDeclaration.length)}\n`).catch(() => undefined);
}, 120_000);

it("runs a manual Use Computer and an agent-started isolated browser together, ends both on cancel, and never runs auto-only when the manual half fails", async () => {
  const root = await realpath(trustedTestScratch("agent-entry-mixed-"));
  cleanup.push(() => rm(root, { force: true, recursive: true }));
  const workspace = join(root, "workspace");
  await mkdir(workspace);
  const identityPath = join(root, "IDENTITY.md");
  await writeFile(identityPath, "You are a fictional testing agent.");
  const browserCommand = join(root, "agent-browser");
  await writeFile(browserCommand, FAKE_BROWSER, { mode: 0o700 });
  const driver = await fakeDriver(root);
  const model = "claude-haiku-5-5";
  const config = resolveJsonMonoAgentConfig({ cwd: root, json: {
    runtime: { model: `anthropic:${model}`, workspace, session: { mode: "continuous", rollover: "none" } },
    context: { identityPath }, tools: { allowedTools: ["*"], computerUse: { backend: "cua-driver", command: driver.command } },
  } });
  const faux = fauxProvider({ provider: "anthropic", models: [{ id: model }] });
  const models = createModels(); models.setProvider(faux.provider);
  const runtime = createMonoRuntime({ workspace });
  cleanup.push(() => runtime.disposeAllSessions!());
  const sourceId = "example";
  const browserExtension = createSharedBrowserRuntimeExtension({ sourceId, workspace, policy: config.tools, browserCommand,
    computer: createComputerUseDispatchBinding({ config }),
    agentEntry: createAgentEntryRuntimeExtension({ sourceId, config, policy: config.tools, workspace, browserCommand,
      browserCli: { hostEnv: { PATH: process.env.PATH, HOME: root } } }) });
  const responder = await createConfiguredAgentResponderForApp({ config, cwd: root, runtime, runtimeOptions: { piResolvedModels: models } },
    { browserExtension, computerUseExtension: createComputerUseRuntimeExtension({ config }) });
  cleanup.push(() => (responder as typeof responder & { dispose(): Promise<void> }).dispose());
  const manual: string[] = [];
  const steps: string[] = [];
  let refuseManual: string | undefined;
  const operator = await startTuiAdapter({ host: "127.0.0.1", port: 0, responder, info: { label: "Example Agent", model: config.runtime.model.reference },
    browserIntent: browserTurnOperator(sourceId, async (_scope, phase) => {
      manual.push(phase);
      if (phase === refuseManual) throw new Error("fictional manual refusal");
    }, { configured: true }, {
      verify: async (_scope, step) => { steps.push("capability" in step ? `${step.phase}:${step.capability}` : step.phase); },
    }),
  });
  cleanup.push(() => operator.stop());
  const info = await (await fetch(operator.infoUrl)).json() as { capabilities: { browserIntent: { instance: string } } };
  const { instance } = info.capabilities.browserIntent;
  const threadId = "thread-mixed";
  let turn = 0;
  const body = (tamper?: "overlap" | "hint") => {
    turn += 1;
    const web = { threadId, turnId: `turn-${String(turn)}`, userMessageId: `message-${String(turn)}`, ownerText: "Compare the example parcel page with my notes.",
      computerUse: { schema: 1 }, agentEntry: tamper === "hint" ? { schema: 1, browser: "isolated", computer: true } : { schema: 1, browser: "isolated" } };
    return JSON.stringify({ client: "web", conversationId: `web:${threadId}`, text: web.ownerText, metadata: { web },
      browserIntent: { version: 2, sourceId, instance, computer: true, dispatchId: String.fromCharCode(64 + turn).repeat(43) },
      agentEntry: { version: 1, sourceId, instance, entryId: String.fromCharCode(96 + turn).repeat(43), browser: "isolated", ...(tamper === "overlap" ? { computer: true } : {}) } });
  };
  const dispatch = async (payload: string, signal?: AbortSignal) => {
    const response = await fetch(`${operator.baseUrl}/v1/browser/turns`, {
      method: "POST", headers: { "content-type": "application/json", "X-Mono-Browser-Instance": instance }, body: payload, ...(signal ? { signal } : {}),
    });
    return { status: response.status, text: await response.text().catch(() => "") };
  };
  const browserCalls = async () => (await readFile(join(root, "calls.log"), "utf8").catch(() => "")).trim().split("\n").filter(Boolean)
    .map(line => JSON.parse(line) as { args: string[]; cdp: boolean });
  const driverLog = async () => (await readFile(driver.log, "utf8").catch(() => "")).trim().split("\n").filter(Boolean);
  const rosters: string[][] = [];
  const results: Array<{ text: string; isError: boolean } | undefined> = [];
  let cancelled = 0;
  faux.setResponses([
    (context) => {
      rosters.push(toolNames(context));
      return fauxAssistantMessage([fauxToolCall("Browser", { action: "open", url: "https://shop.example/", browser: "isolated" }, { id: "open" })]);
    },
    (context) => {
      results.push(lastToolResult(context));
      return fauxAssistantMessage([fauxToolCall("mcp__computer-use__call", { tool: "screenshot", arguments: {} }, { id: "shot" })]);
    },
    async (context) => {
      results.push(lastToolResult(context));
      // The owner cancels the response (the console does the same when the manual grant is invalidated).
      cancelled = (await fetch(`${operator.baseUrl}/v1/conversations/${encodeURIComponent(`web:${threadId}`)}/cancel`, { method: "POST" })).status;
      return fauxAssistantMessage([
        fauxToolCall("Browser", { action: "snapshot", browser: "isolated" }, { id: "late-browser" }),
        fauxToolCall("mcp__computer-use__call", { tool: "screenshot", arguments: {} }, { id: "late-shot" }),
      ]);
    },
    () => fauxAssistantMessage([fauxText("Should not run after cancel.")]),
  ]);

  await dispatch(body());
  expect(cancelled).toBe(202);
  expect(manual).toEqual(["claim", "bind"]);
  // Both halves were offered: the manual desktop pair and the agent-started isolated Browser.
  expect(rosters[0]).toEqual(expect.arrayContaining(["Browser", "mcp__computer-use__call", "mcp__computer-use__describe"]));
  expect(results[0]?.isError).toBe(false);
  expect(results[1]?.text).toContain("A fictional notes window is open.");
  // The agent-started half confirmed with its own one-use entry; the manual desktop never asked it.
  expect(steps).toEqual(["claim", "activate:browser", "bind:browser", "use:browser"]);
  await new Promise(resolve => setTimeout(resolve, 200));
  // Nothing acted after cancel, and cleanup closed both halves.
  expect((await driverLog()).filter(line => line.startsWith("call:"))).toHaveLength(1);
  expect(await driverLog()).toContain("exit");
  const calls = await browserCalls();
  expect(calls.some(call => call.args.includes("snapshot"))).toBe(false);
  expect(calls.some(call => call.args.includes("close"))).toBe(true);
  expect(calls.every(call => call.cdp === false)).toBe(true);

  // The manual half failing never leaves an auto-only turn: nothing is claimed, started or answered.
  for (const phase of ["claim", "bind"]) {
    refuseManual = phase;
    const beforeSteps = steps.length, beforeCalls = (await browserCalls()).length, beforeStarts = (await driverLog()).filter(line => line.startsWith("start:")).length;
    const refused = await dispatch(body());
    expect(refused.text).toContain("browser_binding_failed");
    expect(steps.slice(beforeSteps).filter(step => step !== "claim")).toEqual([]);
    expect((await browserCalls()).length).toBe(beforeCalls);
    if (phase === "claim") expect((await driverLog()).filter(line => line.startsWith("start:")).length).toBe(beforeStarts);
  }
  refuseManual = undefined;
  // A tampered body (overlapping halves, or a hint that does not match) is refused before dispatch.
  for (const tamper of ["overlap", "hint"] as const) {
    const beforeManual = manual.length, beforeSteps = steps.length;
    const refused = await dispatch(body(tamper));
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(manual.length).toBe(beforeManual);
    expect(steps.length).toBe(beforeSteps);
  }
}, 120_000);
