import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";

import { CHROME_EXTENSION_ID } from "../browser-extension.js";
import type { CdpMessage, ExtensionFrame, RelayFrame } from "../browser-relay/protocol.js";
import { startWebServer, type WebServerHandle } from "../server.js";
import { prepareWebStatePaths } from "../state-paths.js";
import { fakeDiscoveredAgent, operatorFetch, temporaryRoot } from "./helpers.js";

/**
 * Opt-in smoke: UNCHANGED agent-browser drives real headless Chromium through
 * the console's relay, routed by environment alone (AGENT_BROWSER_CDP +
 * AGENT_BROWSER_SESSION, as PR C will inject them).
 *
 * The extension side is a scripted client that speaks the relay protocol and
 * behaves like `chrome.debugger` in mono-agent for Chrome: it owns the tabs it
 * created or was given, attaches to each with a flat session, and cannot run
 * browser-level commands. It is not the PR D extension.
 *
 *   BROWSER_RELAY_SMOKE=1 pnpm --dir packages/web exec vitest run src/__tests__/browser-relay-smoke.test.ts
 *
 * Needs `agent-browser` on PATH (or AGENT_BROWSER_BIN) and a Chromium: set
 * BROWSER_RELAY_SMOKE_CHROME, or have Playwright's Chromium installed.
 * BROWSER_RELAY_SMOKE_EVIDENCE=<dir> keeps the step log and screenshot.
 */
const enabled = process.env.BROWSER_RELAY_SMOKE === "1";

describe.skipIf(!enabled)("browser relay smoke with unchanged agent-browser and headless Chromium", () => {
  let root: string;
  let socketDir: string;
  let chrome: ChildProcess | undefined;
  let browser: RealBrowser;
  let site: Server;
  let siteUrl: string;
  let handle: WebServerHandle;
  let extension: ScriptedExtension;
  const heldTurns: ReadableStreamDefaultController<Uint8Array>[] = [];
  const log: unknown[] = [];

  beforeAll(async () => {
    root = await temporaryRoot("mono-agent-relay-smoke-");
    // agent-browser's Unix socket path must stay under 104 bytes.
    socketDir = await mkdtemp(join(existsSync("/tmp") ? "/tmp" : tmpdir(), "abs-"));
    site = createServer((req, res) => {
      const name = (req.url ?? "/").replace(/\W/gu, "") || "root";
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<!doctype html><title>fixture ${name}</title><h1>Hello from ${name}</h1>
<label>Name <input id="name"></label><button id="go" onclick="document.title = 'clicked ' + document.getElementById('name').value">Go</button>`);
    });
    await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
    siteUrl = `http://127.0.0.1:${String((site.address() as { port: number }).port)}`;
    const profile = join(root, "chrome-profile");
    await mkdir(profile, { recursive: true });
    chrome = spawn(chromeExecutable(), [
      "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run",
      "--no-default-browser-check", "--disable-background-networking", "--window-size=1280,800",
      // Without these, macOS can block the cookie store (and every navigation) on an invisible Keychain prompt.
      "--use-mock-keychain", "--password-store=basic", "about:blank",
    ], { stdio: "ignore" });
    browser = await RealBrowser.connect(profile);
    const staticDir = join(root, "static");
    await mkdir(staticDir, { recursive: true });
    await writeFile(join(staticDir, "index.html"), "<!doctype html><title>web</title>");
    handle = await startWebServer({
      host: "127.0.0.1", port: 0, stateDir: join(root, "state"), staticDir, discoveryIntervalMs: 0, purgeIntervalMs: 0,
      discoverImpl: async () => [fakeDiscoveredAgent()],
      fetchImpl: operatorFetch({ turns: () => new ReadableStream<Uint8Array>({ start(controller) { heldTurns.push(controller); } }) }),
    });
    extension = await ScriptedExtension.connect(`ws://127.0.0.1:${String(handle.port)}`, browser);
  }, 60_000);

  afterAll(async () => {
    const evidence = process.env.BROWSER_RELAY_SMOKE_EVIDENCE;
    if (evidence !== undefined && evidence.length > 0) {
      await mkdir(evidence, { recursive: true });
      await writeFile(join(evidence, "browser-relay-smoke.log.json"), `${JSON.stringify(log, null, 2)}\n`);
      if (extension !== undefined && extension.trace.length > 0) await writeFile(join(evidence, "browser-relay-smoke.trace.txt"), `${extension.trace.join("\n")}\n`);
      if (existsSync(join(root, "relay-shot.png"))) await writeFile(join(evidence, "browser-relay-smoke-screenshot.png"), await readFile(join(root, "relay-shot.png")));
    }
    if (root !== undefined) await agentBrowser(root, socketDir, ["close", "--all"], {}).catch(() => undefined);
    // Daemons finish writing their socket state after `close --all` returns.
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    extension?.close();
    for (const stream of heldTurns.splice(0)) {
      try { stream.close(); } catch { /* finished */ }
    }
    await handle?.stop();
    browser?.close();
    chrome?.kill("SIGKILL");
    await new Promise<void>((resolve) => site === undefined ? resolve() : site.close(() => resolve()));
    if (root !== undefined) await rm(root, { recursive: true, force: true });
    if (socketDir !== undefined) await rm(socketDir, { recursive: true, force: true });
  }, 60_000);

  it("connects, opens, snapshots, fills, clicks, opens a tab and screenshots; two conversations stay isolated; shared tabs, take-over and disconnects behave", async () => {
    const a = await liveTurn(handle, "Conversation A for the smoke");
    const b = await liveTurn(handle, "Conversation B for the smoke");
    const envA = { AGENT_BROWSER_CDP: a.endpoint, AGENT_BROWSER_SESSION: "smoke-a" };
    const envB = { AGENT_BROWSER_CDP: b.endpoint, AGENT_BROWSER_SESSION: "smoke-b" };
    const run = async (label: string, env: Record<string, string>, args: string[]): Promise<AgentBrowserResult> => {
      const result = await agentBrowser(root, socketDir, args, env);
      log.push({ label, args: args.join(" "), success: result.json?.success ?? false, data: result.json?.data ?? null, error: result.json?.error ?? result.stderr });
      return result;
    };

    expect((await run("A open", envA, ["open", `${siteUrl}/conv-a-page`])).json).toMatchObject({ success: true, data: { title: "fixture convapage" } });
    const snapshot = await run("A snapshot", envA, ["snapshot", "-i"]);
    expect(snapshot.json).toMatchObject({ success: true });
    expect(JSON.stringify(snapshot.json?.data)).toContain("textbox");
    expect((await run("A fill", envA, ["fill", "#name", "Morgan"])).json?.success).toBe(true);
    expect((await run("A click", envA, ["click", "#go"])).json?.success).toBe(true);
    expect((await run("A title", envA, ["get", "title"])).json).toMatchObject({ data: { title: "clicked Morgan" } });
    const shot = join(root, "relay-shot.png");
    expect((await run("A screenshot", envA, ["screenshot", shot])).json?.success).toBe(true);
    expect((await readFile(shot)).subarray(1, 4).toString("latin1")).toBe("PNG");
    expect((await run("A tab new", envA, ["tab", "new", `${siteUrl}/conv-a-second`])).json).toMatchObject({ success: true, data: { total: 2 } });

    expect((await run("B open", envB, ["open", `${siteUrl}/conv-b-page`])).json).toMatchObject({ success: true, data: { title: "fixture convbpage" } });
    expect(tabs((await run("B tab list", envB, ["tab", "list"])).json)).toEqual([{ url: `${siteUrl}/conv-b-page`, active: true }]);
    expect(extension.tabsOf(a.threadId)).toHaveLength(2);
    expect(extension.tabsOf(b.threadId)).toHaveLength(1);

    // R6: the user shares a tab into A's group while A works on its second tab.
    const shared = await extension.shareUserTab(a.threadId, `${siteUrl}/user-shared`);
    const listed = tabs((await run("A tab list after share", envA, ["tab", "list"])).json);
    expect(listed).toEqual(expect.arrayContaining([
      { url: `${siteUrl}/conv-a-second`, active: true },
      { url: `${siteUrl}/conv-a-page`, active: false },
      { url: `${siteUrl}/user-shared`, active: false },
    ]));
    expect(listed).toHaveLength(3);
    expect((await run("A url after share", envA, ["get", "url"])).json).toMatchObject({ data: { url: `${siteUrl}/conv-a-second` } });
    expect(tabs((await run("B tab list after A's share", envB, ["tab", "list"])).json)).toHaveLength(1);
    // The agent selects the shared tab explicitly.
    const sharedTabId = tabIds((await run("A tab ids", envA, ["tab", "list"])).json).find((tab) => tab.url === `${siteUrl}/user-shared`)!.tabId;
    expect((await run("A select shared tab", envA, ["tab", sharedTabId])).json?.success).toBe(true);
    expect((await run("A title on shared tab", envA, ["get", "title"])).json).toMatchObject({ data: { title: "fixture usershared" } });

    // D4: the user takes over the shared tab; agent input pauses, reads continue.
    extension.takeover(a.threadId, shared, true);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const paused = await run("A click while user drives", envA, ["click", "#go"]);
    expect(paused.json?.success).toBe(false);
    expect(paused.json?.error).toContain("The user is driving this tab in shared Chrome");
    expect((await run("A snapshot while user drives", envA, ["snapshot"])).json?.success).toBe(true);
    expect((await run("A screenshot while user drives", envA, ["screenshot", join(root, "paused.png")])).json?.success).toBe(true);
    extension.takeover(a.threadId, shared, false);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect((await run("A click after hand-back", envA, ["click", "#go"])).json?.success).toBe(true);

    // The turn ends: B's capability is revoked and its next command fails.
    b.finish();
    await new Promise((resolve) => setTimeout(resolve, 300));
    const revoked = await run("B after its turn ended", envB, ["get", "title"]);
    expect(revoked.json?.success).toBe(false);

    // Chrome leaves mid-turn: A gets the explicit error, never a silent headless browser.
    extension.close();
    await new Promise((resolve) => setTimeout(resolve, 300));
    const gone = await run("A after the extension disconnected", envA, ["get", "title"]);
    expect(gone.json?.success).toBe(false);
    expect(gone.json?.error).toContain("Shared Chrome is not connected");
    expect(gone.json?.error).toContain("env -u AGENT_BROWSER_CDP");
  }, 180_000);

  async function liveTurn(server: WebServerHandle, text: string): Promise<{ threadId: string; endpoint: string; finish: () => void }> {
    const base = `http://127.0.0.1:${String(server.port)}`;
    const created = await fetch(`${base}/api/v1/threads`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sourceId: "agent-one" }) });
    const threadId = ((await created.json()) as { thread: { id: string } }).thread.id;
    const before = heldTurns.length;
    const submitted = await fetch(`${base}/api/v1/threads/${threadId}/submissions`, {
      method: "POST", headers: { "content-type": "application/json", origin: base },
      body: JSON.stringify({ submissionId: crypto.randomUUID(), text }),
    });
    const turnId = ((await submitted.json()) as { turn: { id: string } }).turn.id;
    for (let attempt = 0; heldTurns.length === before && attempt < 200; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    const stream = heldTurns[before]!;
    const paths = await prepareWebStatePaths({ stateDir: server.stateDir });
    const record = JSON.parse(await readFile(paths.notificationIngress, "utf8")) as { url: string; token: string };
    const minted = await (await fetch(new URL("/internal/v1/browser/turns", record.url), {
      method: "POST", headers: { authorization: `Bearer ${record.token}`, "content-type": "application/json" },
      body: JSON.stringify({ sourceId: "agent-one", threadId, turnId }),
    })).json() as { status: string; endpoint: string };
    expect(minted.status).toBe("connected");
    return {
      threadId,
      endpoint: minted.endpoint,
      finish: () => {
        stream.enqueue(new TextEncoder().encode(`${JSON.stringify({ kind: "finish", finalText: "Done" })}\n`));
        stream.close();
      },
    };
  }
});

interface AgentBrowserResult {
  readonly json: { success: boolean; data: unknown; error: string | null } | undefined;
  readonly stderr: string;
}

function agentBrowser(root: string, socketDir: string, args: string[], env: Record<string, string>): Promise<AgentBrowserResult> {
  const home = join(root, "agent-browser-home");
  return new Promise((resolve) => {
    void mkdir(home, { recursive: true }).then(() => {
      execFile(process.env.AGENT_BROWSER_BIN ?? "agent-browser", ["--namespace", "relaysmoke", "--json", ...args], {
        timeout: Number(process.env.BROWSER_RELAY_SMOKE_COMMAND_TIMEOUT_MS ?? 60_000),
        env: {
          PATH: process.env.PATH ?? "",
          HOME: home,
          AGENT_BROWSER_SOCKET_DIR: socketDir,
          AGENT_BROWSER_AUTO_CONNECT: "false",
          AGENT_BROWSER_RESTORE_SAVE: "never",
          AGENT_BROWSER_AUTOSAVE_INTERVAL_MS: "0",
          AGENT_BROWSER_IDLE_TIMEOUT_MS: "120000",
          NO_COLOR: "1",
          ...env,
        },
      }, (_error, stdout, stderr) => {
        let json: AgentBrowserResult["json"];
        try { json = JSON.parse(String(stdout).trim().split("\n").at(-1) ?? "") as AgentBrowserResult["json"]; } catch { json = undefined; }
        resolve({ json, stderr: String(stderr).slice(0, 2_000) });
      });
    });
  });
}

function tabs(json: AgentBrowserResult["json"]): Array<{ url: string; active: boolean }> {
  const data = json?.data as { tabs?: Array<{ url: string; active: boolean }> } | undefined;
  return (data?.tabs ?? []).map((tab) => ({ url: tab.url, active: tab.active }));
}

function tabIds(json: AgentBrowserResult["json"]): Array<{ url: string; tabId: string }> {
  const data = json?.data as { tabs?: Array<{ url: string; tabId: string }> } | undefined;
  return (data?.tabs ?? []).map((tab) => ({ url: tab.url, tabId: tab.tabId }));
}

function chromeExecutable(): string {
  const configured = process.env.BROWSER_RELAY_SMOKE_CHROME;
  if (configured !== undefined && configured.length > 0) return configured;
  const caches = [process.env.PLAYWRIGHT_BROWSERS_PATH, join(homedir(), "Library", "Caches", "ms-playwright"), join(homedir(), ".cache", "ms-playwright")]
    .filter((path): path is string => path !== undefined && existsSync(path));
  for (const cache of caches) {
    const builds = readdirSync(cache).filter((name) => /^chromium-\d+$/u.test(name)).sort((left, right) => Number(right.slice(9)) - Number(left.slice(9)));
    for (const build of builds) {
      for (const relative of [
        "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
        "chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
        "chrome-mac/Chromium.app/Contents/MacOS/Chromium",
        "chrome-linux64/chrome",
        "chrome-linux/chrome",
      ]) {
        const candidate = join(cache, build, relative);
        if (existsSync(candidate)) return candidate;
      }
    }
  }
  throw new Error("No Chromium found: set BROWSER_RELAY_SMOKE_CHROME or install Playwright's Chromium.");
}

/** A browser-level CDP connection to the headless Chromium (what `chrome.debugger` sits on). */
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

  send(method: string, params?: Record<string, unknown>, sessionId?: string, id?: number): Promise<CdpMessage> {
    const commandId = id ?? 1_000_000 + this.nextId++;
    return new Promise((resolve) => {
      this.pending.set(commandId, resolve);
      this.socket.send(JSON.stringify({ id: commandId, method, ...(params === undefined ? {} : { params }), ...(sessionId === undefined ? {} : { sessionId }) }));
    });
  }

  close(): void { this.socket.terminate(); }
}

interface ScriptedTab { readonly targetId: string; readonly realSession: string; readonly session: string; readonly thread: string }

/**
 * The extension side: one relay socket, one group of tabs per conversation,
 * each tab driven through its own flat debugger session, browser-level
 * commands refused the way `chrome.debugger` refuses them.
 */
class ScriptedExtension {
  private readonly tabs = new Map<string, ScriptedTab>();
  private readonly byRealSession = new Map<string, ScriptedTab>();
  /** Child target sessions (iframes, workers) an agent's page-level auto-attach created. */
  private readonly childOwner = new Map<string, ScriptedTab>();
  private nextTab = 1;

  private constructor(private readonly socket: WebSocket, private readonly browser: RealBrowser) {
    browser.onEvent = (message) => {
      if (message.sessionId === undefined) return;
      const tab = this.byRealSession.get(message.sessionId);
      const owner = tab ?? this.childOwner.get(message.sessionId);
      if (owner === undefined) return;
      const child = typeof message.params?.sessionId === "string" ? message.params.sessionId : undefined;
      if (message.method === "Target.attachedToTarget" && child !== undefined) this.childOwner.set(child, owner);
      if (message.method === "Target.detachedFromTarget" && child !== undefined) this.childOwner.delete(child);
      // A child target's session keeps its own id; the relay maps it through the tab's attach event.
      this.send({ type: "cdp", session: owner.thread, message: { ...message, sessionId: tab?.session ?? message.sessionId } });
    };
    socket.on("message", (data) => void this.handle(JSON.parse(String(data)) as RelayFrame));
  }

  static async connect(baseUrl: string, browser: RealBrowser): Promise<ScriptedExtension> {
    const socket = new WebSocket(`${baseUrl}/api/v1/browser/extension`, { origin: `chrome-extension://${CHROME_EXTENSION_ID}`, maxPayload: 256 * 1024 * 1024 });
    await new Promise<void>((resolve, reject) => { socket.once("open", () => resolve()); socket.once("error", reject); });
    const extension = new ScriptedExtension(socket, browser);
    extension.send({ type: "hello", protocol: 1, extension: { version: "0.0.0-smoke" } });
    return extension;
  }

  tabsOf(thread: string): ScriptedTab[] { return [...this.tabs.values()].filter((tab) => tab.thread === thread); }

  async shareUserTab(thread: string, url: string): Promise<string> {
    const { result } = await this.browser.send("Target.createTarget", { url });
    const tab = await this.adopt(thread, String(result!.targetId));
    await new Promise((resolve) => setTimeout(resolve, 300));
    await this.attached(tab, "user");
    return tab.targetId;
  }

  takeover(thread: string, targetId: string, active: boolean): void {
    this.send({ type: "takeover", session: thread, targetId, active });
  }

  close(): void { this.socket.close(); }

  private send(frame: ExtensionFrame): void {
    if (process.env.BROWSER_RELAY_SMOKE_TRACE === "1") {
      this.trace.push(frame.type === "cdp" ? `-> ${frame.message.method ?? `#${String(frame.message.id)}`} ${frame.message.sessionId ?? ""}${frame.message.error === undefined ? "" : ` ERROR ${frame.message.error.message}`}` : `-> ${frame.type}`);
    }
    if (this.socket.readyState === this.socket.OPEN) this.socket.send(JSON.stringify(frame));
  }

  private async adopt(thread: string, targetId: string): Promise<ScriptedTab> {
    const attached = await this.browser.send("Target.attachToTarget", { targetId, flatten: true });
    const tab = { targetId, realSession: String(attached.result!.sessionId), session: `pw-tab-${String(this.nextTab++)}`, thread };
    this.tabs.set(targetId, tab);
    this.byRealSession.set(tab.realSession, tab);
    return tab;
  }

  private async attached(tab: ScriptedTab, origin: "agent" | "user"): Promise<void> {
    const { result } = await this.browser.send("Target.getTargetInfo", { targetId: tab.targetId });
    this.send({ type: "cdp", session: tab.thread, message: { method: "Target.attachedToTarget", params: { sessionId: tab.session, targetInfo: { ...(result!.targetInfo as Record<string, unknown>), attached: true }, waitingForDebugger: false, tabOrigin: origin } } });
  }

  /** BROWSER_RELAY_SMOKE_TRACE=1: what crossed the extension socket, for diagnosing a hang. */
  readonly trace: string[] = [];

  private async handle(frame: RelayFrame): Promise<void> {
    if (process.env.BROWSER_RELAY_SMOKE_TRACE === "1") {
      this.trace.push(frame.type === "cdp" ? `<- ${String(frame.message.method)} ${frame.message.sessionId ?? ""} #${String(frame.message.id)}` : `<- ${frame.type}`);
    }
    if (frame.type === "session.open") {
      this.send({ type: "session.opened", session: frame.session });
      return;
    }
    if (frame.type !== "cdp") return;
    const { id, method, params, sessionId } = frame.message;
    const answer = (message: Omit<CdpMessage, "id">): void => this.send({ type: "cdp", session: frame.session, message: { id: id!, ...message, ...(sessionId === undefined ? {} : { sessionId }) } });
    if (sessionId === undefined) {
      if (method === "Target.setAutoAttach") {
        for (const tab of this.tabsOf(frame.session)) await this.attached(tab, "agent");
        answer({ result: {} });
      } else if (method === "Target.createTarget") {
        const created = await this.browser.send("Target.createTarget", { url: params?.url });
        const tab = await this.adopt(frame.session, String(created.result!.targetId));
        await this.attached(tab, "agent");
        answer({ result: { targetId: tab.targetId } });
      } else if (method === "Target.closeTarget" || method === "Target.activateTarget") {
        const tab = this.tabs.get(String(params?.targetId));
        if (tab === undefined || tab.thread !== frame.session) { answer({ error: { code: -32000, message: "No such tab in this group" } }); return; }
        const result = await this.browser.send(method, { targetId: tab.targetId });
        if (method === "Target.closeTarget") {
          this.tabs.delete(tab.targetId);
          this.byRealSession.delete(tab.realSession);
          this.send({ type: "cdp", session: frame.session, message: { method: "Target.detachedFromTarget", params: { sessionId: tab.session, targetId: tab.targetId } } });
        }
        answer({ result: result.result ?? {} });
      } else {
        answer({ error: { code: -32000, message: `No attached tab to forward browser-level command: ${String(method)}` } });
      }
      return;
    }
    if (["Target.getTargets", "Target.setDiscoverTargets", "Target.attachToTarget"].includes(String(method))) {
      answer({ error: { code: -32000, message: "Not allowed" } });
      return;
    }
    const tab = [...this.tabs.values()].find((candidate) => candidate.session === sessionId && candidate.thread === frame.session);
    const child = tab === undefined ? this.childOwner.get(sessionId) : undefined;
    if (tab === undefined && child?.thread !== frame.session) {
      answer({ error: { code: -32000, message: `No tab found for sessionId: ${sessionId}` } });
      return;
    }
    const response = await this.browser.send(String(method), params, tab?.realSession ?? sessionId);
    answer(response.error === undefined ? { result: response.result ?? {} } : { error: response.error });
  }
}
