import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, getCurrentTools, type TranscriptContext } from "@earendil-works/pi-ai";
import { startTuiAdapter } from "@mono-agent/channel-operator";
import { resolveJsonMonoAgentConfig } from "@mono-agent/config";
import { createMonoRuntime } from "@mono-agent/turn/host";
import { confirmWebAgentEntry, confirmWebBrowserTurn, createWebSharedBrowserClient, startWebServer } from "@mono-agent/web";
import { afterEach, expect, it } from "vitest";
import { browserTurnOperator } from "../channels/browser-intent.js";
import { createConfiguredAgentResponderForApp } from "../composition/configured-agent.js";
import { acquireAgentRootOwnership, releaseAgentRootOwnershipWhenIdle } from "../durable-state/agent-root-coordinator.js";
import { attestProcessJobsRootRegistrySnapshot, loadProcessJobsRootRegistryProtection } from "../process-jobs/process-jobs-root-registry.js";
import { createAgentEntryRuntimeExtension } from "../request-tools/agent-entry.js";
import { createBrowserReadiness } from "../request-tools/browser-readiness.js";
import { createSharedBrowserRuntimeExtension } from "../request-tools/shared-browser.js";

// Unlike shared-browser-smoke, use the protected operator path and a real Pi
// tool loop. Only the provider replies and agent discovery record are scripted.
// Playwright belongs to the standalone webapp install. Only load it on opt-in.
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

it.skipIf(process.env.BROWSER_SEND_SMOKE !== "1")("sends from a verified Chrome panel through Pi, selects a shared tab, then opts out", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "browser-send-")));
  cleanup.push(() => rm(root, { force: true, recursive: true }));
  const workspace = join(root, "workspace"), stateDir = join(root, "console");
  await mkdir(workspace);
  const identityPath = join(root, "IDENTITY.md");
  await writeFile(identityPath, "You are a fictional testing agent.");
  const site = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<!doctype html><title>Example Shop</title><h1>Apricot delivery</h1><button>Track parcel</button>");
  });
  await new Promise<void>(resolve => site.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => new Promise<void>(resolve => site.close(() => resolve())));
  const page = `http://127.0.0.1:${(site.address() as { port: number }).port}/order`;
  const model = "claude-haiku-5-5";
  const config = resolveJsonMonoAgentConfig({ cwd: root, json: {
    runtime: { model: `anthropic:${model}`, workspace, session: { mode: "continuous", rollover: "none" } },
    context: { identityPath },
  } });
  const faux = fauxProvider({ provider: "anthropic", models: [{ id: model }] });
  const models = createModels(); models.setProvider(faux.provider);
  const runtime = createMonoRuntime({ workspace });
  cleanup.push(() => runtime.disposeAllSessions!());
  const sourceId = "example";
  const ownership = await acquireAgentRootOwnership(root);
  cleanup.push(() => releaseAgentRootOwnershipWhenIdle(ownership));
  const registry = await loadProcessJobsRootRegistryProtection(root, workspace);
  // Redirect private state, not the command lookup, probe or sandbox policy.
  const hostEnv = { ...process.env, HOME: root };
  const options = { sourceId, workspace, policy: config.tools, ...(config.sandbox ? { sandboxPolicy: config.sandbox } : {}) };
  const command = process.env.AGENT_BROWSER_BIN ?? "agent-browser";
  const browserExtension = createSharedBrowserRuntimeExtension({ ...options, browserCommand: command, browserCli: { hostEnv },
    createClient: scope => createWebSharedBrowserClient(scope, { stateDir }),
    agentEntry: createAgentEntryRuntimeExtension({ ...options, config, browserCommand: command, browserCli: { hostEnv },
      createClient: scope => createWebSharedBrowserClient(scope, { stateDir }) }),
  });
  const responder = await createConfiguredAgentResponderForApp({ config, cwd: root, runtime,
    runtimeOptions: { piResolvedModels: models },
  }, { browserExtension });
  cleanup.push(() => (responder as typeof responder & { dispose(): Promise<void> }).dispose());
  const operator = await startTuiAdapter({ host: "127.0.0.1", port: 0, responder, info: { label: "Example Agent", model: config.runtime.model.reference },
    browserReadiness: createBrowserReadiness({ ...options, command, hostEnv, async acquire() {
      const snapshot = await attestProcessJobsRootRegistrySnapshot(registry, workspace);
      const lease = ownership.coordinator.acquireRequestLease(snapshot.generation);
      try { await attestProcessJobsRootRegistrySnapshot(snapshot, workspace); return lease; }
      catch (error) { lease.releaseAfterSettlement(); throw error; }
    } }),
    browserIntent: browserTurnOperator(sourceId, (scope, phase) => confirmWebBrowserTurn(scope, phase, { stateDir }), undefined, {
      verify: (scope, step) => confirmWebAgentEntry(scope, step, { stateDir }),
    }),
  });
  cleanup.push(() => operator.stop());
  const startedAt = new Date(performance.timeOrigin).toISOString();
  const web = await startWebServer({ host: "127.0.0.1", port: 0, name: "Example Console", stateDir, voice: false, env: {}, discoveryIntervalMs: 0, purgeIntervalMs: 0,
    staticDir: fileURLToPath(new URL("../../../web/webapp/dist/", import.meta.url)),
    discoverImpl: async () => [{ baseUrl: operator.baseUrl, source: { schema: "agent-runtime.trace-source.v1", sourceId, label: "Example Agent",
      artifactDir: config.artifacts.dir, pid: process.pid, status: "running", health: "running", startedAt, updatedAt: startedAt, warnings: [] } }],
  });
  cleanup.push(() => web.stop());
  const base = `http://127.0.0.1:${web.port}`;
  const created = await fetch(`${base}/api/v1/threads`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sourceId }) });
  expect(created.status).toBe(201);
  const { thread } = await created.json() as { thread: { id: string } };

  const turns: Array<{ tools: string[]; disclosed: boolean; previousReply: boolean }> = [];
  const sessions: Array<string | undefined> = [];
  const observe = ({ messages }: TranscriptContext, session?: string) => {
    sessions.push(session);
    // Historical tool results are expected. Check the current envelope and
    // declarations, not every reference to a browser in the conversation.
    const current = messages.at(-1);
    const content = current?.role === "user" ? current.content : "";
    const text = typeof content === "string" ? content : content.map(part => part.type === "text" ? part.text : "").join("");
    turns.push({
      tools: getCurrentTools(messages).map(tool => tool.name).filter(name => name.includes("Browser")).sort(),
      disclosed: text.includes('"Browser":{"available":true,"reason":"starts_on_first_use"}'),
      previousReply: messages.some(message => message.role === "assistant" && JSON.stringify(message.content).includes("Checked the example page.")),
    });
  };
  const result = ({ messages }: TranscriptContext, id: string) => {
    const last = messages.at(-1);
    if (last?.role !== "toolResult" || last.isError || last.toolCallId !== id || last.toolName !== "Browser") return "";
    return last.content.map(part => part.type === "text" ? part.text : "").join("");
  };
  const action = (name: string, extra = {}) => fauxAssistantMessage([fauxToolCall("Browser", { action: name, browser: "shared", ...extra }, { id: name })]);
  const reply = (text: string) => fauxAssistantMessage([fauxText(text)]);
  let listing = "", selection = "", snapshot = "";
  faux.setResponses([
    (context, options) => {
      observe(context, options?.sessionId);
      return action("tabs");
    },
    context => {
      listing = result(context, "tabs");
      const tab = JSON.parse(listing).tabs.find((item: { url: string }) => item.url === page);
      return action("tab_select", { tab: tab.tab });
    },
    context => {
      selection = result(context, "tab_select");
      return action("snapshot");
    },
    context => {
      snapshot = result(context, "snapshot");
      return reply("Checked the example page.");
    },
    (context, options) => {
      observe(context, options?.sessionId);
      return reply("Ordinary chat confirmed.");
    },
  ]);
  const driver = new URL("../../../web/webapp/scripts/browser-send-smoke.ts", import.meta.url);
  const { sendFromPanel } = await import(driver.href);
  await sendFromPanel(base, thread.id, page, join(root, "profile"));
  expect(Boolean(sessions[0]) && sessions[0] === sessions[1], "same Pi session").toBe(true);
  expect(JSON.parse(listing)).toMatchObject({ ok: true, tabs: [
    { tab: "t1", url: "about:blank", active: true },
    { tab: "t2", url: page, title: "Example Shop", active: false },
  ] });
  expect(JSON.parse(selection)).toMatchObject({ ok: true, url: page, title: "Example Shop" });
  expect(snapshot).toContain("Track parcel");
  expect(turns).toEqual([
    { tools: ["Browser", "BrowserHandoff", "BrowserStatus"], disclosed: true, previousReply: false },
    { tools: [], disclosed: false, previousReply: true },
  ]);
}, 120_000);
