import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExtensionHost } from "../host.js";
import { registerListeners } from "../listeners.js";
import { cropRect } from "../pick-dom.js";
import { DEFAULT_CONSOLE_URL, NOTES_LIMITS, NOTES_PORT, type NotesCommand } from "../shared.js";
import { createChromeFake, FakePort, FakeSocket } from "./chrome-fake.js";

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
  fake = createChromeFake();
  vi.stubGlobal("chrome", fake.chrome);
  host = new ExtensionHost({ version: "0.0.0-test", WebSocketImpl: FakeSocket as never });
  registerListeners(host);
  await host.ready;
  tabId = await fake.userOpens(site);
  panel = fake.connectPanel();
  panel.send({ type: "panel.hello", windowId: 1 });
  panel.send({ type: "panel.context", context });
  await flush();
  commands = [];
  sender = { id: fake.chrome.runtime.id, tab: fake.tabs.get(tabId), frameId: 0, documentId: "document", documentLifecycle: "active" };
  session = grant = action = "";
  capture = vi.fn<(windowId: number) => Promise<string>>(async () => { throw new Error("Unavailable"); });
  fake.capture.handler = capture;
  vi.spyOn(fake.chrome.tabs, "sendMessage").mockImplementation(async (id, value, options) => {
    const command = value as NotesCommand;
    if (command.type !== "worker.notes") return;
    commands.push(command);
    if (id !== tabId) return;
    if (command.op === "open" && options?.frameId === 0) {
      page = new FakePort(NOTES_PORT + command.session, sender);
      fake.events.connect.emit(page);
      return !page.disconnected;
    }
    if (options?.documentId !== "document" || page.disconnected) return;
    if (command.op === "arm") action = command.action;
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

  it("only consumes an armed action once, keeps numbering stable and never captures without consent", async () => {
    const other = fake.connectPanel();
    other.send({ type: "panel.hello", windowId: 2 });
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
    expect(await request("arm", { screenshot: true })).toMatchObject({ state: "failed", reason: "limit" });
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
    expect((await request("resume", { context, activation: 0 }))?.state).toBe("failed");
    const resume = await request("resume", { context, activation: 2 });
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
        case "panel": next = fake.connectPanel(); next.send({ type: "panel.hello", windowId: 1 }); break;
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
