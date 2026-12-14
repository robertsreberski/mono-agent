import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExtensionHost } from "../host.js";
import { registerListeners } from "../listeners.js";
import { cropRect } from "../pick-dom.js";
import { AGENT_INPUT_GRACE_MS, DEFAULT_CONSOLE_URL, NOTES_LIMITS, notesPortName, type NotesCommand } from "../shared.js";
import { createChromeFake, FakePort, FakeSocket, TEST_BUILD } from "./chrome-fake.js";

const context = { consoleOrigin: DEFAULT_CONSOLE_URL, consoleGeneration: 1, sourceId: "example", threadId: "layout",
  title: "Layout", shareable: true, notes: { peer: "console", token: "first" } };
const site = "https://example.test/shop?token=example-receipt-token";
const rect = { x: 120, y: 120, width: 120, height: 40 };
const element = { selector: "#save", text: "Save", html: "", rect, crop: cropRect(rect), devicePixelRatio: 1,
  viewport: { width: 800, height: 600 }, redactions: 0, screenshotRefusal: null };
const flush = () => vi.advanceTimersByTimeAsync(0);
let fake: ReturnType<typeof createChromeFake>;
let host: ExtensionHost;
let page: FakePort;
let panel: FakePort;
let tabId: number;
let session: string;
let grant: string;
let action: string;
let capture: ReturnType<typeof vi.fn<(windowId: number) => Promise<string>>>;
let commands: NotesCommand[];
let sender: Record<string, unknown>;
let serial = 0;
/** The build the page's content script was compiled from. */
let pageBuild = TEST_BUILD;
const replies = new Map<NotesCommand["op"], () => unknown>();
function stall(op: NotesCommand["op"]) {
  let release!: (value: unknown) => void;
  const pending = new Promise(resolve => { release = resolve; });
  replies.set(op, () => pending);
  return release;
}

async function request(op: string, extra: Record<string, unknown> = {}) {
  const requestId = `operation-${++serial}`;
  panel.send({ type: "panel.notes", session, grant, op, requestId, ...extra });
  await flush();
  return panel.messages("worker.notes").find(message => message.requestId === requestId);
}
async function start() {
  const result = await request("start", { tabId, activation: 0, epoch: 0, context });
  expect(result?.state).toBe("open");
  session = String(result!.session);
  grant = String(result!.grant);
}
function mark(extra: Record<string, unknown> = {}, id = action) {
  page.send({ op: "mark", action: id, page: { url: site, title: "Checkout" }, element: { ...element, ...extra } });
}
const marked = () => panel.messages("worker.notes").filter(item => item.state === "marked");

beforeEach(async () => {
  vi.useFakeTimers();
  pageBuild = TEST_BUILD;
  fake = createChromeFake();
  vi.stubGlobal("chrome", fake.chrome);
  host = new ExtensionHost({ version: "0.0.0-test", WebSocketImpl: FakeSocket as never, ...fake.workerOptions() });
  registerListeners(host);
  await host.ready;
  tabId = await fake.userOpens(site);
  panel = fake.connectPanel();
  fake.hello(panel, 1);
  // The panel speaks only after the worker's welcome.
  await flush();
  panel.send({ type: "panel.context", context });
  await flush();
  commands = [];
  replies.clear();
  sender = { id: fake.chrome.runtime.id, tab: fake.tabs.get(tabId), frameId: 0, documentId: "document", documentLifecycle: "active" };
  session = grant = action = "";
  capture = vi.fn<(windowId: number) => Promise<string>>(async () => { throw new Error("Unavailable"); });
  fake.capture.handler = capture;
  vi.spyOn(fake.chrome.tabs, "sendMessage").mockImplementation(async (id, value, options) => {
    // The page's content script is this worker's build and live.
    if ((value as { type?: string }).type === "worker.ping") return { build: TEST_BUILD, active: true };
    const command = value as NotesCommand;
    if (command.type !== "worker.notes") return;
    commands.push(command);
    if (id !== tabId) return;
    if (command.op === "open" && options?.frameId === 0) {
      // The page's content script names its own build (here the worker's).
      page = new FakePort(notesPortName(command.session, pageBuild), sender);
      fake.events.connect.emit(page);
      return !page.disconnected;
    }
    if (options?.documentId !== "document" || page.disconnected) return;
    if (command.op === "arm") action = command.action;
    if (replies.has(command.op)) return replies.get(command.op)!();
    if (command.op === "resume") return { url: site, numbers: command.numbers };
    if (command.op === "pause" || command.op === "cancel") return true;
    if (command.op === "probe") return "safe";
    return { url: site };
  });
});
afterEach(async () => {
  if (!panel.disconnected) panel.disconnect();
  host.connection.stop();
  await flush();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("document-bound marks", () => {
  it("requires a fresh eligible tab and an explicit compatible context, never injecting to get a handshake", async () => {
    const inject = vi.spyOn(fake.chrome.scripting, "executeScript");
    const args = { tabId, activation: 0, epoch: 0, context };
    for (const change of [{ threadId: null }, { notes: undefined }, { shareable: false }, { sourceId: "other" }]) {
      expect((await request("start", { ...args, context: { ...context, ...change } }))?.state).toBe("failed");
    }
    for (const change of [{ epoch: 7 }, { tabId: 999 }, { activation: 3 }]) {
      expect((await request("start", { ...args, ...change }))?.state).not.toBe("open");
    }
    fake.tabs.get(tabId)!.pinned = true;
    expect((await request("start", args))?.state).toBe("closed");
    expect(commands).toHaveLength(0);
    fake.tabs.get(tabId)!.pinned = false;
    vi.mocked(fake.chrome.tabs.sendMessage).mockResolvedValueOnce(undefined);
    expect((await request("start", args))?.state).toBe("closed");
    expect(inject).not.toHaveBeenCalled();
  });

  it.each([{ frameId: 2 }, { documentId: undefined }, { documentLifecycle: "cached" }, { tab: { id: 1, windowId: 2 } }])(
    "refuses a response from the wrong frame/document: %j", async change => {
      Object.assign(sender, change);
      expect((await request("start", { tabId, activation: 0, epoch: 0, context }))?.state).toBe("closed");
      expect(page.disconnected).toBe(true);
    });

  it("refuses a page channel naming another build; every command names the worker's", async () => {
    pageBuild = "0123456789abcdef".repeat(4);
    expect((await request("start", { tabId, activation: 0, epoch: 0, context }))?.state).toBe("closed");
    expect(page.disconnected).toBe(true);
    expect(commands).toEqual([expect.objectContaining({ op: "open", build: TEST_BUILD })]);
    pageBuild = TEST_BUILD;
    await start();
    expect(commands.length).toBeGreaterThan(1);
    expect(commands.every((command) => (command as { build?: string }).build === TEST_BUILD)).toBe(true);
  });

  it("only consumes an armed action once, keeps numbering stable and never captures without consent", async () => {
    const other = fake.connectPanel();
    fake.hello(other, 2);
    await start();
    expect((await request("arm", { screenshot: false }))?.state).toBe("armed");
    const used = action;
    mark({}, "forged");
    mark(); mark();
    await flush();
    expect(marked()).toHaveLength(1);
    expect(marked()[0]).toMatchObject({ number: 1, pick: { page: { url: "https://example.test/shop?token=[redacted]" }, screenshot: null } });
    await request("remove", { number: 1 });
    await request("arm", { screenshot: true });
    mark({}, used); mark({ screenshotRefusal: "Private field" });
    await flush();
    expect(marked()[1]).toMatchObject({ number: 2, pick: { screenshot: null, screenshotError: "Private field" } });
    expect(capture).not.toHaveBeenCalled();
    expect(commands.some(command => command.op === "probe")).toBe(false);
    expect(other.messages("worker.notes")).toEqual([]);
    expect(fake.local).toEqual({ sessions: {} });
    expect(JSON.stringify([fake.session, host.snapshot(), commands])).not.toContain("#save");
    expect(fake.groups.size).toBe(0);
    expect(fake.attached.size).toBe(0);
  });

  it("rejects expanded crops and limits simultaneous anchors without evicting earlier marks", async () => {
    await start();
    await request("arm", { screenshot: true });
    mark({ crop: { x: 0, y: 0, width: 800, height: 600 } });
    await flush();
    expect(capture).not.toHaveBeenCalled();
    for (let n = 0; n < NOTES_LIMITS.count; n++) {
      await request("arm", { screenshot: false }); mark(); await flush();
    }
    panel.send({ type: "panel.pick-toggle", on: true });
    expect(await request("arm", { screenshot: true })).toMatchObject({ state: "failed", reason: "limit" });
    expect(host.pickState(1).toggle).toBe(true);
    expect(marked()).toHaveLength(NOTES_LIMITS.count);
  });

  it("cancels work on away and back, resuming only explicitly with new authority and the original expiry", async () => {
    await start();
    const old = grant;
    const other = await fake.userOpens("https://example.test/other");
    fake.capture.handler = async () => {
      fake.activate(other); fake.activate(tabId);
      return "";
    };
    await request("arm", { screenshot: true });
    mark(); await vi.advanceTimersByTimeAsync(60);
    expect(marked()).toEqual([]);
    expect((await request("validate"))?.state).toBe("failed");
    expect((await request("resume", { context, retained: [], activation: 0 }))?.state).toBe("failed");
    const resume = await request("resume", { context, retained: [], activation: 2 });
    expect(resume?.state).toBe("open");
    grant = String(resume?.grant);
    expect((await request("validate", { grant: old }))?.state).toBe("failed");
    expect((await request("validate"))?.state).toBe("validated");
    panel.send({ type: "panel.context", context: { ...context, threadId: "other" } });
    panel.send({ type: "panel.context", context });
    await flush();
    expect((await request("validate"))?.state).toBe("failed");
    await vi.advanceTimersByTimeAsync(NOTES_LIMITS.lifetime - 60);
    expect(page.disconnected).toBe(true);
    expect(panel.last("worker.notes")).toMatchObject({ state: "closed", reason: "expired" });
  });

  it.each(["reload", "replacement", "moved", "detached", "origin", "peer", "disconnect", "panel"])("retires the channel during capture on %s", async event => {
    await start();
    let next: FakePort | undefined;
    fake.capture.handler = async () => {
      switch (event) {
        case "reload": fake.navigate(tabId, site); break;
        case "replacement": fake.events.tabsReplaced.emit(7, tabId); break;
        case "moved": fake.events.tabsAttached.emit(tabId, { newWindowId: 2, newPosition: 0 }); break;
        case "detached": fake.events.tabsDetached.emit(tabId); break;
        case "origin": await fake.chrome.storage.local.set({ consoleUrl: "https://example.test" }); break;
        case "peer": panel.send({ type: "panel.context", context: { ...context, consoleGeneration: 2 } }); break;
        case "disconnect": panel.disconnect(); break;
        case "panel": next = fake.connectPanel(); fake.hello(next, 1); break;
      }
      return "";
    };
    await request("arm", { screenshot: true }); mark();
    await vi.advanceTimersByTimeAsync(100);
    expect(page.disconnected).toBe(true);
    expect(marked()).toEqual([]);
    expect(next?.messages("worker.notes") ?? []).toEqual([]);
    expect(commands.some(command => command.op === "pin")).toBe(false);
  });
});

describe("lease reset barriers", () => {
  it("never starts an early click before admission, or after its arm was cancelled", async () => {
    await start();
    const release = stall("arm");
    await request("arm", { screenshot: true });
    mark(); await flush();
    expect(capture).not.toHaveBeenCalled();
    expect(marked()).toHaveLength(0);
    page.send({ op: "cancel", action }); await flush();
    release({ url: site }); await flush();
    expect(panel.last("worker.notes")?.state).toBe("cancelled");
    expect(capture).not.toHaveBeenCalled();
    const second = stall("arm");
    await request("arm", { screenshot: false });
    mark(); mark(); await flush();
    expect(marked()).toHaveLength(0);
    second({ url: site }); await flush();
    expect(panel.messages("worker.notes").slice(-2)).toMatchObject([{ state: "armed" }, { state: "marked" }]);
  });

  it.each(["cancel", "pause"] as const)("revokes the document if %s is rejected", async op => {
    await start();
    const arm = await request("arm", { screenshot: true });
    replies.set(op, () => Promise.reject(new Error("document unavailable")));
    await request(op, { armRequestId: arm!.requestId });
    expect(page.disconnected).toBe(true);
    expect(panel.last("worker.notes")).toMatchObject({ state: "closed", reason: "page" });
    expect(panel.messages("worker.notes").map(item => item.state)).not.toContain(op === "pause" ? "paused" : "cancelled");
  });

  it.each(["cancel", "pause"] as const)("blocks new actions until %s ACK and ignores a late reply after timeout", async op => {
    await start();
    const arm = await request("arm", { screenshot: true });
    const release = stall(op);
    await request(op, { armRequestId: arm!.requestId });
    expect(page.disconnected).toBe(false);
    mark();
    expect((await request("arm"))?.state).toBe("failed");
    expect((await request("resume", { context, retained: [], activation: 0 }))?.state).toBe("failed");
    await vi.advanceTimersByTimeAsync(1_501);
    expect(page.disconnected).toBe(true);
    release(true);
    await flush();
    expect(panel.last("worker.notes")).toMatchObject({ state: "closed", reason: "page" });
    expect(marked()).toEqual([]);
    expect(capture).not.toHaveBeenCalled();
  });

  it("Quick Pick and panel cancellation wait for the same document reset", async () => {
    await start();
    const arm = await request("arm");
    const release = stall("cancel");
    panel.send({ type: "panel.pick-toggle", on: true });
    await request("cancel", { armRequestId: arm!.requestId });
    expect(panel.last("worker.notes")?.state).toBe("armed");
    expect(commands.filter(command => command.op === "cancel")).toHaveLength(1);
    release(true); await flush();
    expect(panel.last("worker.notes")).toMatchObject({ state: "cancelled", requestId: arm!.requestId });
    expect(host.pickState(1).toggle).toBe(true);
  });

  it("a confirmed pause can supersede an unacknowledged cancel without affecting a new grant", async () => {
    await start();
    const old = grant;
    const first = await request("arm", { screenshot: true });
    const release = stall("cancel");
    await request("cancel", { armRequestId: first!.requestId });
    await request("pause");
    expect(panel.last("worker.notes")?.state).toBe("paused");
    grant = String((await request("resume", { context, retained: [], activation: 0 }))?.grant);
    expect(grant).not.toBe(old);
    panel.send({ type: "panel.pick-toggle", on: true });
    expect(await request("arm", { grant: old })).toMatchObject({ state: "failed", reason: "stale" });
    expect(host.pickState(1).toggle).toBe(true);
    const admitted = stall("arm");
    await request("arm", { screenshot: false });
    expect(await request("arm")).toMatchObject({ state: "failed", reason: "busy" });
    expect(host.pickState(1).toggle).toBe(true);
    admitted({ url: site });
    release(false);
    await flush();
    expect(panel.last("worker.notes")?.state).toBe("armed");
    expect(host.pickState(1).toggle).toBe(false);
    expect((await request("pause", { grant: old }))?.state).toBe("failed");
    expect((await request("cancel", { armRequestId: first!.requestId }))?.state).toBe("failed");
    mark();
    await flush();
    expect(marked()).toHaveLength(1);
  });

  it("drops a late successful pin absent from the paused tray and never creates anchors on resume", async () => {
    await start();
    for (let i = 0; i < NOTES_LIMITS.count; i++) {
      await request("arm"); mark(); await flush();
    }
    await request("pause");
    expect((await request("resume", { context, activation: 0, retained: [99] }))?.state).toBe("failed");
    const retained = [1, 2, 3, 4, 5, 6, 7];
    grant = String((await request("resume", { context, activation: 0, retained }))?.grant);
    expect(commands.at(-1)).toMatchObject({ op: "resume", numbers: retained });
    expect((await request("arm"))?.state).toBe("armed");
    mark(); await flush();
    expect(marked().at(-1)?.number).toBe(9);
  });

  it("orders a disappearance before pin acknowledgement after the mark, and reconciles missing pins on resume", async () => {
    await start();
    await request("arm");
    const release = stall("pin");
    mark(); await flush();
    page.send({ op: "missing", number: 1 });
    expect(panel.last("worker.notes")?.state).toBe("armed");
    release({ url: site });
    await flush();
    expect(panel.messages("worker.notes").slice(-2)).toMatchObject([{ state: "marked", number: 1 }, { state: "missing", number: 1 }]);
    await request("remove", { number: 1 });
    for (let i = 0; i < 3; i++) {
      await request("arm"); mark(); await flush();
    }
    panel.send({ type: "panel.context", context: { ...context, threadId: "another" } });
    await flush();
    page.send({ op: "missing", number: 2 });
    expect(panel.last("worker.notes")?.state).toBe("paused");
    panel.send({ type: "panel.context", context });
    replies.set("resume", () => ({ url: site, numbers: [4] })); // lost notification for 3
    await request("resume", { context, retained: [2, 3, 4], activation: 0 });
    expect(panel.messages("worker.notes").slice(-3)).toMatchObject([
      { state: "open" }, { state: "missing", number: 2 }, { state: "missing", number: 3 },
    ]);
  });
});

function cdp(method = "Input.dispatchMouseEvent", id: number | null = tabId) {
  const socket = FakeSocket.last;
  const call = ++serial;
  socket.receive({ type: "cdp", session: context.threadId, message: { id: call, method,
    ...(id === null ? { params: { url: "https://example.test/other", background: true } } : { sessionId: `tab-${id}` }) } });
  return () => socket.cdp().find(item => item.id === call);
}
async function share() {
  const socket = FakeSocket.last;
  socket.open();
  socket.receive({ type: "welcome", protocol: 1, heartbeatMs: 20_000 });
  socket.receive({ type: "session.open", session: context.threadId, group: { title: "Layout" } });
  await flush();
  const created = cdp("Target.createTarget", null);
  await flush();
  expect(created()?.error).toBeUndefined();
  const other = [...fake.tabs.values()].find(tab => tab.id !== tabId)!;
  fake.drag(tabId, other.groupId);
  await flush();
  await start();
  return other.id;
}

describe("agent and mark input exclusion", () => {
  it("refuses an arm while Input is pending and through trailing events even after disconnect", async () => {
    await share();
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    fake.onCommand(() => pending);
    const reply = cdp();
    panel.send({ type: "panel.pick-toggle", on: true });
    expect(await request("arm", { screenshot: true })).toMatchObject({ state: "failed", reason: "agent" });
    expect(host.pickState(1).toggle).toBe(true);
    expect(reply()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(800);
    expect((await request("arm"))?.reason).toBe("agent");
    release(); await flush();
    expect(reply()?.result).toEqual({});
    FakeSocket.last.serverClose();
    await vi.advanceTimersByTimeAsync(AGENT_INPUT_GRACE_MS - 1);
    expect((await request("arm"))?.reason).toBe("agent");
    expect(commands.filter(command => command.op === "arm")).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect((await request("arm"))?.state).toBe("armed");
  });

  it("blocks Input on this tab from admission through capture and cancel ACK, not other tabs or methods", async () => {
    const other = await share();
    const admitted = stall("arm");
    await request("arm", { screenshot: true });
    const input = cdp();
    const otherInput = cdp("Input.dispatchKeyEvent", other);
    const layout = cdp("Page.getLayoutMetrics");
    await flush();
    expect(input()?.error?.message).toContain("Retry");
    expect(otherInput()?.result).toEqual({});
    expect(layout()?.result).toEqual({});
    admitted({ url: site }); await flush();
    const pending = stall("probe");
    mark(); await flush();
    const capturing = cdp(); await flush();
    expect(capturing()?.error?.message).toContain("Retry");
    const reset = stall("cancel");
    await request("cancel", { armRequestId: panel.last("worker.notes")?.requestId });
    pending("safe");
    const cancelling = cdp(); await flush();
    expect(cancelling()?.error?.message).toContain("Retry");
    expect(fake.calls.some(call => call.tabId === tabId && call.method.startsWith("Input."))).toBe(false);
    reset(true); await flush();
    const retried = cdp(); await flush();
    expect(retried()?.result).toEqual({});
    expect(marked()).toEqual([]);
    expect(capture).not.toHaveBeenCalled();
  });

  it("guards the last possible page renewal if a reset is unconfirmed", async () => {
    await share();
    const arm = await request("arm");
    replies.set("cancel", () => false);
    await request("cancel", { armRequestId: arm?.requestId });
    expect(page.disconnected).toBe(true);
    const first = cdp(); await flush();
    expect(first()?.error?.message).toContain("Retry");
    await vi.advanceTimersByTimeAsync(NOTES_LIMITS.lease);
    const next = cdp(); await flush();
    expect(next()?.result).toEqual({});
  });
});
