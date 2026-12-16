import { browserTurnOperator } from "../channels/browser-intent.js";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { ConversationHarnessRuntimeOptionsInput } from "@mono-agent/conversation";
import { confirmWebBrowserTurn, createWebSharedBrowserClient, startWebServer, type WebServerHandle } from "@mono-agent/web";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";

import { createSharedBrowserRuntimeExtension, SHARED_BROWSER_MCP_SERVER_NAME } from "../request-tools/shared-browser.js";

/**
 * Opt-in smoke of the relay, CLI and app tools, NOT the admission protocol.
 * The fixture simulates owner admission around an existing live v1 turn.
 * The real shared-browser extension asks the
 * real ingress for the turn's capability; the real Bash tool then runs an
 * UNCHANGED `agent-browser` with no routing flags against headless Chromium
 * through the console's relay. BrowserStatus and BrowserHandoff run over MCP,
 * the handoff is answered through the console API, and cleanup revokes.
 *
 * The extension side is, by default, a scripted client that behaves like
 * `chrome.debugger` (the same stand-in as packages/web's relay smoke). With
 * BROWSER_RELAY_SMOKE_EXTENSION=built it is the real "mono-agent for Chrome"
 * build (packages/web/extension/dist) loaded unpacked into the same headless
 * Chromium, pointed at this console through its own storage.
 *
 *   (cd packages/app && BROWSER_RELAY_SMOKE=1 node ../../node_modules/vitest/vitest.mjs run src/__tests__/shared-browser-smoke.test.ts)
 *   (cd packages/app && BROWSER_RELAY_SMOKE=1 BROWSER_RELAY_SMOKE_EXTENSION=built node ../../node_modules/vitest/vitest.mjs run src/__tests__/shared-browser-smoke.test.ts)
 *
 * Needs a fresh `pnpm run build`, `agent-browser` on PATH (or AGENT_BROWSER_BIN)
 * and a Chromium (BROWSER_RELAY_SMOKE_CHROME, or Playwright's).
 * BROWSER_RELAY_SMOKE_EVIDENCE=<dir> keeps the step log.
 */
const instance = crypto.randomUUID();
const enabled = process.env.BROWSER_RELAY_SMOKE === "1";
const realExtension = process.env.BROWSER_RELAY_SMOKE_EXTENSION === "built"
  ? new URL("../../../web/extension/dist", import.meta.url).pathname
  : undefined;
const { bashToolImpl } = await import(new URL("../../../turn/dist/tools/commands/bash.js", import.meta.url).href) as {
  bashToolImpl: (params: { command: string; timeout_ms?: number }, options: { ctx: unknown }) => Promise<string | { content?: Array<{ text?: string }> }>;
};
const { createToolContext } = await import(new URL("../../../turn/dist/tools/shared/tool-context.js", import.meta.url).href) as {
  createToolContext: (input: Record<string, unknown>) => unknown;
};
const { subagentToolEnvironment } = await import(new URL("../../../turn/dist/tools/delegation/agent-tool.js", import.meta.url).href) as {
  subagentToolEnvironment: (environment: ToolEnvironment, callIndex: number) => ToolEnvironment;
};

interface ToolEnvironment { readonly schema: 1; readonly values: Readonly<Record<string, string>> }

describe.skipIf(!enabled)("shared Chrome through the app-side turn path (opt-in smoke)", () => {
  let root: string;
  let socketDir: string;
  let chrome: ChildProcess | undefined;
  let browser: RealBrowser;
  let site: Server;
  let siteUrl: string;
  let handle: WebServerHandle;
  let extension: ScriptedExtension | BuiltExtension;
  const held: ReadableStreamDefaultController<Uint8Array>[] = [];
  const turnBodies: Record<string, unknown>[] = [];
  const log: unknown[] = [];

  beforeAll(async () => {
    // The console refuses a state path with a symbolic-link hop (macOS /var/folders is one).
    root = await realpath(await mkdtemp(join(tmpdir(), "mono-agent-shared-browser-smoke-")));
    socketDir = await mkdtemp(join(existsSync("/tmp") ? "/tmp" : tmpdir(), "abs-"));
    site = createServer((req, res) => {
      const name = (req.url ?? "/").replace(/\W/gu, "") || "root";
      res.writeHead(200, { "content-type": "text/html" });
      if (name.startsWith("form")) {
        // A fictional checkout: a field, a password, a delivery choice and a button.
        res.end(`<!doctype html><title>Example Shop checkout</title><h1>Checkout</h1>
          <label>Email <input id="email" type="email"></label>
          <label>Password <input id="password" type="password"></label>
          <label>Delivery <select id="delivery"><option>Standard</option><option>Express</option></select></label>
          <button onclick="document.title='Example Shop delivery'">Continue</button>`);
        return;
      }
      res.end(`<!doctype html><title>fixture ${name}</title><h1>Hello from ${name}</h1>`);
    });
    await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
    siteUrl = `http://127.0.0.1:${String((site.address() as { port: number }).port)}`;
    const profile = join(root, "chrome-profile");
    await mkdir(profile, { recursive: true });
    chrome = spawn(chromeExecutable(), ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run",
      "--no-default-browser-check", "--use-mock-keychain", "--password-store=basic",
      ...(realExtension === undefined ? [] : [`--disable-extensions-except=${realExtension}`, `--load-extension=${realExtension}`]),
      "about:blank"], { stdio: "ignore" });
    browser = await RealBrowser.connect(profile);
    const staticDir = join(root, "static");
    await mkdir(staticDir, { recursive: true });
    await writeFile(join(staticDir, "index.html"), "<!doctype html><title>web</title>");
    handle = await startWebServer({
      host: "127.0.0.1", port: 0, stateDir: join(root, "state"), staticDir, discoveryIntervalMs: 0, purgeIntervalMs: 0,
      discoverImpl: async () => [{
        source: { schema: "agent-runtime.trace-source.v1", sourceId: "agent-one", label: "Agent One", artifactDir: join(root, "artifacts"), pid: 123,
          status: "running", health: "running", startedAt: "2030-01-02T12:00:00.000Z", updatedAt: "2030-01-02T12:00:00.000Z", warnings: [] },
        baseUrl: "http://127.0.0.1:45123/gui",
      }] as never,
      fetchImpl: operatorFetch(held, turnBodies),
    });
    extension = realExtension === undefined
      ? await ScriptedExtension.connect(`ws://127.0.0.1:${String(handle.port)}`, browser)
      : await BuiltExtension.connect(`http://127.0.0.1:${String(handle.port)}`, browser);
    log.push({ step: "extension", kind: realExtension === undefined ? "scripted" : "built" });
  }, 60_000);

  afterAll(async () => {
    const evidence = process.env.BROWSER_RELAY_SMOKE_EVIDENCE;
    if (evidence !== undefined && evidence.length > 0) {
      await mkdir(evidence, { recursive: true });
      await writeFile(join(evidence, "shared-browser-app-smoke.log.json"), `${JSON.stringify(log, null, 2)}\n`);
    }
    if (root !== undefined) await bash(["agent-browser --json close --all"], {}).catch(() => undefined);
    // Daemons finish writing their socket state after `close --all` returns.
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    await extension?.close();
    for (const stream of held.splice(0)) { try { stream.close(); } catch { /* finished */ } }
    await handle?.stop();
    browser?.close();
    chrome?.kill("SIGKILL");
    await new Promise<void>((resolve) => site === undefined ? resolve() : site.close(() => resolve()));
    if (root !== undefined) await rm(root, { recursive: true, force: true });
    if (socketDir !== undefined) await rm(socketDir, { recursive: true, force: true });
  }, 60_000);

  /** The real Bash tool with the turn's tool environment; isolation variables only, no agent-browser routing flags. */
  async function bash(commands: string[], values: Readonly<Record<string, string>>): Promise<{ success: boolean; data: unknown; error: unknown }> {
    const home = join(root, "agent-browser-home");
    await mkdir(home, { recursive: true });
    const isolation = `HOME='${home}' AGENT_BROWSER_SOCKET_DIR='${socketDir}' AGENT_BROWSER_NAMESPACE=appsmoke AGENT_BROWSER_AUTO_CONNECT=false AGENT_BROWSER_RESTORE_SAVE=never AGENT_BROWSER_IDLE_TIMEOUT_MS=120000`;
    const binary = process.env.AGENT_BROWSER_BIN ?? "agent-browser";
    const command = commands.map((line) => `${isolation} ${line.replace(/^agent-browser/u, binary)}`).join(" && ");
    const ctx = createToolContext({ workspace: root, toolEnvironment: { schema: 1, values } });
    const result = await bashToolImpl({ command, timeout_ms: 60_000 }, { ctx });
    const text = typeof result === "string" ? result : (result.content ?? []).map((part) => part.text ?? "").join("\n");
    const json = text.split("\n").reverse().find((line) => line.trim().startsWith("{\"success\""));
    const parsed = json === undefined ? { success: false, data: null, error: (text || JSON.stringify(result)).slice(0, 800) } : JSON.parse(json) as { success: boolean; data: unknown; error: unknown };
    log.push({ commands: commands.join(" && "), success: parsed.success, error: parsed.error });
    return parsed;
  }

  async function typedTurn(text: string, browserMode: "shared" | "isolated" = "shared"): Promise<ConversationHarnessRuntimeOptionsInput> {
    const base = `http://127.0.0.1:${String(handle.port)}`;
    const created = await fetch(`${base}/api/v1/threads`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sourceId: "agent-one" }) });
    const threadId = ((await created.json()) as { thread: { id: string } }).thread.id;
    const before = turnBodies.length;
    const submitted = await fetch(`${base}/api/v1/threads/${threadId}/composer-submissions`, {
      method: "POST", headers: { "content-type": "application/json", origin: base, "X-Mono-Browser-Instance": instance }, body: JSON.stringify({ submissionId: crypto.randomUUID(), text, browserMode }),
    });
    if (!submitted.ok) throw (await submitted.json() as { error: { code: string } }).error;
    for (let attempt = 0; turnBodies.length === before && attempt < 300; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    const body = turnBodies[before]!;
    // channel-operator's web request metadata: the console's metadata plus the source.
    return {
      request: { conversationId: String(body.conversationId), userMessage: text, abortSignal: new AbortController().signal,
        metadata: { ...(body.metadata as Record<string, unknown>), source: "web" } },
      runId: "smoke-run", context: {} as never,
    };
  }

  // Only the operator transport is synthetic. Use the console's actual owner
  // dispatch, both grants and the final admission callback.
  async function bind(input: ConversationHarnessRuntimeOptionsInput) {
    const metadata = input.request.metadata!;
    const web = metadata.web as { threadId: string; turnId: string; userMessageId: string };
    const sourceId = "agent-one";
    const intent = turnBodies.find(body => body.conversationId === input.request.conversationId)!.browserIntent as {
      version: 1; instance: string; mode: "shared" | "isolated"; dispatchId: string; sourceId: string;
    };
    const operator = browserTurnOperator(sourceId, (scope, phase) => confirmWebBrowserTurn(scope, phase, { stateDir: handle.stateDir }));
    const tools = createSharedBrowserRuntimeExtension({ sourceId, policy: { allowedTools: ["*"] }, workspace: root,
      createClient: scope => createWebSharedBrowserClient(scope, { stateDir: handle.stateDir }),
      ...(process.env.AGENT_BROWSER_BIN === undefined ? {} : { browserCommand: process.env.AGENT_BROWSER_BIN }),
    });
    return operator.run({ ...intent,
      threadId: web.threadId, turnId: web.turnId, userMessageId: web.userMessageId }, metadata, async () => tools(input));
  }

  it("drives shared Chrome and a separately authorized isolated turn, leaving the user's tabs at cleanup", async () => {
    const [turnA, turnB] = [await typedTurn("Check out at the example shop"), await typedTurn("Look at the example shop too")];
    const [boundA, boundB] = [await bind(turnA), await bind(turnB)];
    const isolatedTurn = await bind(await typedTurn("Check the public page", "isolated"));
    const connect = async (bound: typeof boundA): Promise<Client> => {
      const spec = (bound.runtimeOptions!.mcpServers as Record<string, { url: string }>)[SHARED_BROWSER_MCP_SERVER_NAME]!;
      const client = new Client({ name: "smoke", version: "1" });
      await client.connect(new StreamableHTTPClientTransport(new URL(spec.url)) as never);
      return client;
    };
    const [a, b, separate] = [await connect(boundA), await connect(boundB), await connect(isolatedTurn)];
    const browse = async (client: Client, args: Record<string, unknown>) => {
      const result = await client.callTool({ name: "Browser", arguments: args });
      const structured = result.structuredContent as Record<string, unknown>;
      log.push({ step: `Browser ${String(args.action)}${args.browser === "isolated" ? " (isolated)" : ""}`, ok: structured.ok, summary: structured.summary, error: structured.error });
      // A display-only description never comes back in the answer.
      if (typeof args.description === "string") expect(JSON.stringify(result)).not.toContain(args.description);
      return { result, structured, text: ((result.content as Array<{ type: string; text?: string }>).find((part) => part.type === "text")?.text ?? "") };
    };
    try {
      const tabsBefore = await extension.tabCount();
      const opened = await browse(a, { action: "open", url: `${siteUrl}/form`, description: "Opening the fictional purpose marker" });
      expect(opened.structured).toMatchObject({ schema: 1, browser: "shared", action: "open", ok: true, summary: "Opened “Example Shop checkout”",
        tab: { targetId: expect.any(String), title: "Example Shop checkout", host: "127.0.0.1" } });
      const snapshot = await browse(a, { action: "snapshot" });
      expect(snapshot.structured).toMatchObject({ ok: true, kind: "read" });
      let latest = snapshot.text;
      const ref = (name: string): string => `@${[...latest.matchAll(/(?:textbox|combobox|button) "([^"]*)"[^\n]*?ref=(e\d+)/gu)].find((match) => match[1]!.trim() === name)?.[2] ?? "missing"}`;
      // A flag-looking value is only ever text.
      expect((await browse(a, { action: "fill", ref: ref("Email"), text: "--session elsewhere", description: "Entering the fictional purpose marker" })).structured).toMatchObject({ ok: true, summary: "Filled “Email”" });
      expect((await browse(a, { action: "fill", ref: ref("Password"), text: "not-a-real-password" })).structured).toMatchObject({ ok: false, error: { code: "password_field_requires_user" } });
      expect((await browse(a, { action: "select", ref: ref("Delivery"), values: ["Express"] })).structured).toMatchObject({ ok: true, summary: "Selected an option in “Delivery”" });
      const after = await browse(a, { action: "snapshot" });
      latest = after.text;
      expect(after.text).toContain("--session elsewhere");
      expect(after.text).not.toContain("not-a-real-password");
      // The real page never received a description, only the typed value.
      expect(after.text).not.toContain("purpose marker");
      expect((await browse(a, { action: "click", ref: ref("Continue") })).structured).toMatchObject({ ok: true, summary: "Clicked “Continue”" });
      // The turn's commands open and drive another tab of the same group: the
      // Browser tool's own tab stays its own, and it keeps acting there.
      const formTab = (opened.structured.tab as { targetId: string }).targetId;
      const commandEnv = (boundA.runtimeOptions!.toolEnvironment as { values: Record<string, string> }).values;
      expect((await bash([`agent-browser --json tab new ${siteUrl}/commands-page`], commandEnv)).success).toBe(true);
      const mine = await browse(a, { action: "snapshot" });
      expect(mine.structured).toMatchObject({ ok: true, tab: { targetId: formTab } });
      latest = mine.text;
      expect((await browse(a, { action: "fill", ref: ref("Email"), text: "second value" })).structured).toMatchObject({ ok: true, tab: { targetId: formTab } });
      // A ref from before the page changed is refused, not guessed.
      expect((await browse(a, { action: "get_text", ref: "@e99" })).structured).toMatchObject({ ok: false, error: { code: "stale_ref" } });

      // Another conversation's turn at the same time: its own session, its own group.
      expect((await browse(b, { action: "open", url: `${siteUrl}/other-page` })).structured).toMatchObject({ ok: true, tab: { host: "127.0.0.1" } });
      const listedA = await browse(a, { action: "tabs" });
      const listedB = await browse(b, { action: "tabs" });
      expect(listedA.text).toContain("/form");
      expect(listedA.text).not.toContain("other-page");
      expect(listedB.text).not.toContain("/form");
      expect(await extension.tabCount()).toBe(tabsBefore + 3);

      // Isolated only when asked; never the user's Chrome.
      const isolated = await browse(separate, { action: "open", url: `${siteUrl}/form-isolated`, browser: "isolated", description: "Checking the fictional purpose marker" });
      expect(isolated.structured).toMatchObject({ browser: "isolated", ok: true, tab: { title: "Example Shop checkout", host: "127.0.0.1" } });
      expect(isolated.structured.tab).not.toHaveProperty("targetId");
      expect(await extension.tabCount()).toBe(tabsBefore + 3);
      const screenshot = await separate.callTool({ name: "Browser", arguments: { action: "screenshot", browser: "isolated" } });
      expect(screenshot.structuredContent).toMatchObject({ ok: true, browser: "isolated", action: "screenshot" });
      expect((screenshot.content as Array<{ type: string }>).some((part) => part.type === "image")).toBe(true);
      // And of shared Chrome, read back as a checked PNG from the private directory.
      const sharedShot = await a.callTool({ name: "Browser", arguments: { action: "screenshot" } });
      expect(sharedShot.structuredContent).toMatchObject({ ok: true, browser: "shared", action: "screenshot" });
      expect((sharedShot.content as Array<{ type: string; mimeType?: string }>).find((part) => part.type === "image")).toMatchObject({ mimeType: "image/png" });
    } finally {
      await a.close();
      await b.close();
      await separate.close();
    }
    const privateDirs = (): string[] => readdirSync(existsSync("/tmp") ? "/tmp" : tmpdir()).filter((name) => name.startsWith("mab-"));
    const dirsBefore = privateDirs().length;
    await boundA.cleanup?.();
    await boundB.cleanup?.();
    await isolatedTurn.cleanup?.();
    // Cleanup revoked first and closed the daemons; the user's tabs stay.
    expect(await extension.tabCount()).toBeGreaterThanOrEqual(2);
    expect(privateDirs().length).toBeLessThanOrEqual(dirsBefore - 3);
    log.push({ step: "Browser cleanup", tabsKept: await extension.tabCount() });
  }, 240_000);

  it("routes foreground agent-browser, serves BrowserStatus and BrowserHandoff, excludes children, and revokes", async () => {
    const bound = await bind(await typedTurn("Compare the two example pages for me"));
    const environment = bound.runtimeOptions!.toolEnvironment as ToolEnvironment;
    expect(environment.values.AGENT_BROWSER_CDP).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/internal\/v1\/browser\/[A-Za-z0-9_-]{43}\/cdp$/u);
    expect(environment.values.AGENT_BROWSER_SESSION).toMatch(/^mono-[0-9a-f]{16}$/u);
    expect(bound.decorateUserMessage).toBeUndefined();
    log.push({ step: "granted", session: environment.values.AGENT_BROWSER_SESSION });

    expect(await bash([`agent-browser --json open ${siteUrl}/conv-a-page`], environment.values)).toMatchObject({ success: true, data: { title: "fixture convapage" } });
    expect(await bash(["agent-browser --json get title"], environment.values)).toMatchObject({ success: true, data: { title: "fixture convapage" } });
    expect(await extension.tabCount()).toBeGreaterThanOrEqual(1);

    const child = subagentToolEnvironment(environment, 1);
    expect(child.values.AGENT_BROWSER_SESSION).toBeUndefined();
    expect(child.values.AGENT_BROWSER_CDP).toBeUndefined();

    const spec = (bound.runtimeOptions!.mcpServers as Record<string, { url: string }>)[SHARED_BROWSER_MCP_SERVER_NAME]!;
    const client = new Client({ name: "smoke", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(spec.url)) as never);
    try {
      const status = JSON.parse(((await client.callTool({ name: "BrowserStatus", arguments: {} })).content as Array<{ text: string }>)[0]!.text) as { connected: boolean; tabs: Array<{ url: string }> };
      expect(status.connected).toBe(true);
      expect(status.tabs.map((tab) => tab.url)).toEqual([`${siteUrl}/conv-a-page`]);
      const waiting = client.callTool({ name: "BrowserHandoff", arguments: { reason: "Sign in to the example site, then press Done." } });
      await extension.waitFor("handoff");
      const base = `http://127.0.0.1:${String(handle.port)}`;
      const statusNow = await (await fetch(`${base}/api/v1/browser/status`)).json() as { handoffs: Array<{ handoffId: string }> };
      const answered = await fetch(`${base}/api/v1/browser/handoffs/${statusNow.handoffs[0]!.handoffId}`, {
        method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ outcome: "done" }),
      });
      expect(answered.status).toBe(200);
      expect(JSON.parse(((await waiting).content as Array<{ text: string }>)[0]!.text)).toEqual({ outcome: "done" });
      log.push({ step: "handoff answered from the console", outcome: "done" });
    } finally { await client.close(); }

    await bound.cleanup?.();
    const revoked = await bash(["agent-browser --json get title"], environment.values);
    expect(revoked.success).toBe(false);
    expect(String(revoked.error)).toContain("401");

    // Chrome leaves: fail before the next browser turn, without fallback.
    await extension.close();
    await new Promise((resolve) => setTimeout(resolve, 300));
    await expect(typedTurn("Check the example page again")).rejects.toMatchObject({ code: "browser_binding_failed" });
    log.push({ step: "unavailable turn refused" });
  }, 180_000);
});

function operatorFetch(held: ReadableStreamDefaultController<Uint8Array>[], bodies: Record<string, unknown>[]): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith("/v1/info")) {
      return Response.json({ schema: 1, pid: 123, startedAt: "2030-01-02T12:00:00.000Z", label: "Agent One", model: "provider/default", effort: "medium", models: ["provider/default"],
        modelOptions: { "provider/default": { effortLevels: ["medium"], reasoning: true } }, capabilities: { browserIntent: { version: 1, instance, sourceId: "agent-one" }, attachments: true, askUser: false, liveInput: false } });
    }
    if (url.endsWith("/v1/browser/turns")) {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(new ReadableStream<Uint8Array>({ start(controller) { held.push(controller); } }), { status: 200, headers: { "content-type": "application/x-ndjson" } });
    }
    if (url.includes("/v1/conversations/") && url.endsWith("/cancel")) return Response.json({ cancelled: true }, { status: 202 });
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}

function chromeExecutable(): string {
  const configured = process.env.BROWSER_RELAY_SMOKE_CHROME;
  if (configured !== undefined && configured.length > 0) return configured;
  for (const cache of [process.env.PLAYWRIGHT_BROWSERS_PATH, join(homedir(), "Library", "Caches", "ms-playwright"), join(homedir(), ".cache", "ms-playwright")]) {
    if (cache === undefined || !existsSync(cache)) continue;
    const builds = readdirSync(cache).filter((name) => /^chromium-\d+$/u.test(name)).sort((left, right) => Number(right.slice(9)) - Number(left.slice(9)));
    for (const build of builds) {
      for (const relative of ["chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
        "chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing", "chrome-mac/Chromium.app/Contents/MacOS/Chromium",
        "chrome-linux64/chrome", "chrome-linux/chrome"]) {
        if (existsSync(join(cache, build, relative))) return join(cache, build, relative);
      }
    }
  }
  throw new Error("No Chromium found: set BROWSER_RELAY_SMOKE_CHROME or install Playwright's Chromium.");
}

interface CdpMessage { id?: number; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown>; error?: { code: number; message: string }; sessionId?: string }

class RealBrowser {
  private readonly pending = new Map<number, (message: CdpMessage) => void>();
  private nextId = 1;
  onEvent: (message: CdpMessage) => void = () => undefined;
  private constructor(private readonly socket: WebSocket) {
    socket.on("message", (data) => {
      const message = JSON.parse(String(data)) as CdpMessage;
      const resolve = message.id === undefined ? undefined : this.pending.get(message.id);
      if (resolve !== undefined) { this.pending.delete(message.id!); resolve(message); } else this.onEvent(message);
    });
  }
  static async connect(profile: string): Promise<RealBrowser> {
    const file = join(profile, "DevToolsActivePort");
    for (let attempt = 0; !existsSync(file) && attempt < 300; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 50));
    const [port, path] = (await readFile(file, "utf8")).trim().split("\n");
    const socket = new WebSocket(`ws://127.0.0.1:${port!}${path!}`, { perMessageDeflate: false, maxPayload: 256 * 1024 * 1024 });
    await new Promise<void>((resolve, reject) => { socket.once("open", () => resolve()); socket.once("error", reject); });
    return new RealBrowser(socket);
  }
  send(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<CdpMessage> {
    const id = this.nextId++;
    return new Promise((resolve) => {
      this.pending.set(id, resolve);
      this.socket.send(JSON.stringify({ id, method, ...(params === undefined ? {} : { params }), ...(sessionId === undefined ? {} : { sessionId }) }));
    });
  }
  close(): void { this.socket.terminate(); }
}

/**
 * The built extension in that Chromium, configured the way a user does it:
 * through its own options page (an extension page with the extension's APIs).
 */
class BuiltExtension {
  private constructor(private readonly browser: RealBrowser, private readonly page: string, private readonly consoleUrl: string) {}

  static async connect(consoleUrl: string, browser: RealBrowser): Promise<BuiltExtension> {
    const { CHROME_EXTENSION_ID } = await import(new URL("../../../web/dist/browser-extension.js", import.meta.url).href) as { CHROME_EXTENSION_ID: string };
    const created = await browser.send("Target.createTarget", { url: `chrome-extension://${CHROME_EXTENSION_ID}/options.html` });
    const attached = await browser.send("Target.attachToTarget", { targetId: String(created.result!.targetId), flatten: true });
    const extension = new BuiltExtension(browser, String(attached.result!.sessionId), consoleUrl);
    await extension.setConsoleUrl(consoleUrl);
    for (let attempt = 0; attempt < 300; attempt += 1) {
      if (((await (await fetch(`${consoleUrl}/api/v1/browser/status`)).json()) as { connected: boolean }).connected) return extension;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error("mono-agent for Chrome did not connect to the console.");
  }

  /** Tabs in tab groups: the conversation groups' tabs (no other groups exist in this browser). */
  async tabCount(): Promise<number> {
    return Number(await this.evaluate("chrome.tabs.query({}).then((tabs) => tabs.filter((tab) => tab.groupId !== -1).length)"));
  }

  async waitFor(type: "handoff"): Promise<void> {
    for (let attempt = 0; attempt < 300; attempt += 1) {
      const status = await (await fetch(`${this.consoleUrl}/api/v1/browser/status`)).json() as { handoffs: unknown[] };
      if (type === "handoff" && status.handoffs.length > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  /** Chrome leaves the console: point the extension at an address nothing listens on. */
  async close(): Promise<void> {
    await this.setConsoleUrl("http://127.0.0.1:9").catch(() => undefined);
  }

  private async setConsoleUrl(url: string): Promise<void> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await this.evaluate(`chrome.storage.local.set({ consoleUrl: ${JSON.stringify(url)} })`);
        return;
      } catch (error) {
        if (attempt >= 100) throw error;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
  }

  private async evaluate(expression: string): Promise<unknown> {
    const response = await this.browser.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, this.page);
    if (response.error !== undefined) throw new Error(response.error.message);
    const details = response.result?.exceptionDetails as { exception?: { description?: string }; text?: string } | undefined;
    if (details !== undefined) throw new Error(details.exception?.description ?? details.text ?? "evaluation failed");
    return (response.result?.result as { value?: unknown } | undefined)?.value;
  }
}

/** `chrome.debugger`-like extension side over real Chromium (as in packages/web's relay smoke). */
class ScriptedExtension {
  private readonly tabs = new Map<string, { targetId: string; realSession: string; session: string; thread: string }>();
  private readonly frames: string[] = [];
  private nextTab = 1;
  private constructor(private readonly socket: WebSocket, private readonly browser: RealBrowser) {
    browser.onEvent = (message) => {
      const tab = [...this.tabs.values()].find((candidate) => candidate.realSession === message.sessionId);
      if (tab !== undefined) this.send({ type: "cdp", session: tab.thread, message: { ...message, sessionId: tab.session } });
    };
    socket.on("message", (data) => void this.handle(JSON.parse(String(data)) as { type: string; session: string; message?: CdpMessage }));
  }
  static async connect(baseUrl: string, browser: RealBrowser): Promise<ScriptedExtension> {
    const { CHROME_EXTENSION_ID } = await import(new URL("../../../web/dist/browser-extension.js", import.meta.url).href) as { CHROME_EXTENSION_ID: string };
    const socket = new WebSocket(`${baseUrl}/api/v1/browser/extension`, { origin: `chrome-extension://${CHROME_EXTENSION_ID}`, maxPayload: 256 * 1024 * 1024 });
    await new Promise<void>((resolve, reject) => { socket.once("open", () => resolve()); socket.once("error", reject); });
    const extension = new ScriptedExtension(socket, browser);
    extension.send({ type: "hello", protocol: 1, extension: { version: "0.0.0-smoke" } });
    return extension;
  }
  async tabCount(): Promise<number> { return this.tabs.size; }
  async waitFor(type: string): Promise<void> {
    for (let attempt = 0; !this.frames.includes(type) && attempt < 300; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  }
  async close(): Promise<void> { this.socket.close(); }
  private send(frame: unknown): void { if (this.socket.readyState === this.socket.OPEN) this.socket.send(JSON.stringify(frame)); }
  private async attached(tab: { targetId: string; session: string; thread: string }): Promise<void> {
    const { result } = await this.browser.send("Target.getTargetInfo", { targetId: tab.targetId });
    this.send({ type: "cdp", session: tab.thread, message: { method: "Target.attachedToTarget", params: { sessionId: tab.session, targetInfo: { ...(result!.targetInfo as Record<string, unknown>), attached: true }, waitingForDebugger: false, tabOrigin: "agent" } } });
  }
  private async handle(frame: { type: string; session: string; message?: CdpMessage }): Promise<void> {
    this.frames.push(frame.type);
    if (frame.type === "session.open") { this.send({ type: "session.opened", session: frame.session }); return; }
    if (frame.type !== "cdp" || frame.message === undefined) return;
    const { id, method, params, sessionId } = frame.message;
    const answer = (message: Omit<CdpMessage, "id">): void => this.send({ type: "cdp", session: frame.session, message: { id, ...message, ...(sessionId === undefined ? {} : { sessionId }) } });
    if (sessionId === undefined) {
      if (method === "Target.setAutoAttach") {
        for (const tab of this.tabs.values()) if (tab.thread === frame.session) await this.attached(tab);
        answer({ result: {} });
      } else if (method === "Target.createTarget") {
        const created = await this.browser.send("Target.createTarget", { url: params?.url });
        const targetId = String(created.result!.targetId);
        const attached = await this.browser.send("Target.attachToTarget", { targetId, flatten: true });
        const tab = { targetId, realSession: String(attached.result!.sessionId), session: `pw-tab-${String(this.nextTab++)}`, thread: frame.session };
        this.tabs.set(targetId, tab);
        await this.attached(tab);
        answer({ result: { targetId } });
      } else if (method === "Target.activateTarget") {
        answer({ result: {} });
      } else {
        answer({ error: { code: -32000, message: `No attached tab to forward browser-level command: ${String(method)}` } });
      }
      return;
    }
    const tab = [...this.tabs.values()].find((candidate) => candidate.session === sessionId && candidate.thread === frame.session);
    if (tab === undefined) { answer({ error: { code: -32000, message: `No tab found for sessionId: ${sessionId}` } }); return; }
    const response = await this.browser.send(String(method), params, tab.realSession);
    answer(response.error === undefined ? { result: response.result ?? {} } : { error: response.error });
  }
}
