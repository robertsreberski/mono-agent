import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ExtensionHost as ExtensionHostType } from "../host.js";
import { createChromeFake, FakeSocket, TEST_BUILD, type FakePort } from "./chrome-fake.js";

type Fake = ReturnType<typeof createChromeFake>;

const THREAD = "thread-layout";
const OTHER = "thread-other";
const SITE = "http://127.0.0.1:4000";
const settle = async (rounds = 12): Promise<void> => {
  for (let round = 0; round < rounds; round += 1) await new Promise((resolve) => setTimeout(resolve, 2));
};

let fake: Fake;
let host: ExtensionHostType;
let socket: FakeSocket;
let nextId = 1;

async function boot(options: { relayFeatures?: string[] } = {}): Promise<void> {
  FakeSocket.instances.length = 0;
  fake = createChromeFake();
  vi.stubGlobal("chrome", fake.chrome);
  const { ExtensionHost } = await import("../host.js");
  const { registerListeners } = await import("../listeners.js");
  host = new ExtensionHost({ version: "0.0.0-test", WebSocketImpl: FakeSocket as never, ...fake.workerOptions() });
  registerListeners(host);
  await host.ready;
  await settle();
  socket = FakeSocket.last;
  socket.open();
  socket.receive({ type: "welcome", protocol: 1, heartbeatMs: 20_000, ...(options.relayFeatures === undefined ? { features: ["share"] } : { features: options.relayFeatures }) });
  await settle();
}

const context = (overrides: Record<string, unknown> = {}) => ({
  consoleOrigin: "http://localhost:5050", consoleGeneration: 1, sourceId: "agent-one", threadId: THREAD, title: "Fix the example layout", shareable: true, ...overrides,
});

async function panelFor(windowId: number, ctx: Record<string, unknown> | null = context()): Promise<FakePort> {
  const port = fake.connectPanel();
  fake.hello(port, windowId);
  // The panel speaks only after the worker's welcome.
  await settle();
  port.send({ type: "panel.context", context: ctx });
  await settle(40);
  return port;
}

async function openTab(url: string, windowId = 1): Promise<number> {
  const tab = await fake.chrome.tabs.create({ url, windowId, active: false });
  fake.activate(tab.id);
  await settle();
  return tab.id;
}

const targetTab = (port: FakePort) => (port.last("worker.target")?.target as { tab: { tabId: number; epoch: number; group: Record<string, unknown>; restricted: string | null } | null }).tab!;

/** Play the relay: open the conversation's session the way it does, then answer the share. */
async function relayAnswersShare(answer: { ok: boolean; code?: string } = { ok: true }, title = "mono · Fix the example layout"): Promise<void> {
  const prepare = socket.frames("share.prepare").at(-1)!;
  if (answer.ok) {
    socket.receive({ type: "session.open", session: prepare.session, group: { title } });
    await settle();
    const id = nextId++;
    socket.receive({ type: "cdp", session: prepare.session, message: { id, method: "Target.setAutoAttach", params: { autoAttach: true, waitForDebuggerOnStart: false, flatten: true } } });
    await settle();
  }
  socket.receive({ type: "share.ready", session: prepare.session, requestId: prepare.requestId, ok: answer.ok, ...(answer.code === undefined ? {} : { error: { code: answer.code } }) });
  await settle(40);
}

async function share(port: FakePort, tabId: number, overrides: { epoch?: number; context?: Record<string, unknown> } = {}): Promise<string> {
  const requestId = `request-${String(nextId++)}`;
  const tab = targetTab(port);
  port.send({ type: "panel.share", requestId, tabId, epoch: overrides.epoch ?? tab.epoch, context: overrides.context ?? context() });
  await settle(40);
  return requestId;
}

const resultFor = (port: FakePort, requestId: string) => port.messages("worker.share-result").find((message) => message.requestId === requestId);

function contentPick(tabId: number, windowId: number, element: Record<string, unknown> = {}, sender: Record<string, unknown> = {}): void {
  const tab = fake.tabs.get(tabId)!;
  fake.events.message.emit({
    type: "content.pick", build: TEST_BUILD,
    page: { url: tab.url, title: "Example layout" },
    element: {
      selector: "#save", html: "<button id=\"save\">Save</button>", text: "Save", rect: { x: 10, y: 10, width: 80, height: 30 },
      crop: { x: 0, y: 0, width: 128, height: 78 }, devicePixelRatio: 1, viewport: { width: 800, height: 600 }, screenshotRefusal: null, redactions: 0,
      ...element,
    },
  } as never, { id: "fake-extension-id", tab: { id: tabId, windowId }, frameId: 0, documentId: `doc-${String(tabId)}`, ...sender } as never, () => undefined);
}

beforeEach(() => { nextId = 1; });
/**
 * Close every panel the test opened while its fake Chrome is still installed.
 * Chrome disconnecting a panel's port is what cancels its coalesced target
 * refresh (50 ms), so nothing the test scheduled reads Chrome after teardown;
 * "fixture lifecycle" checks that without waiting for the timer.
 */
function closePanels(): void {
  for (const port of fake?.panels ?? []) if (!port.disconnected) port.disconnect();
}
afterEach(async () => {
  host?.connection.stop();
  closePanels();
  await settle(10);
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("fixture lifecycle", () => {
  it("cancels a panel's pending target refresh the moment teardown disconnects it, without waiting for it", async () => {
    await boot();
    const panel = await panelFor(1);
    vi.useFakeTimers();
    try {
      const { id: tabId } = await fake.chrome.tabs.create({ url: `${SITE}/lifecycle`, windowId: 1, active: false });
      fake.activate(tabId);
      host.connection.stop();
      // Quiet first: the refresh these caused runs now, with Chrome installed.
      await vi.runAllTimersAsync();
      expect(vi.getTimerCount()).toBe(0);
      const refreshes = panel.messages("worker.target").length;
      // A tab event schedules the open panel's refresh 50 ms out; it is the only timer now.
      fake.events.tabsUpdated.emit(tabId, { status: "complete" }, { ...fake.tabs.get(tabId)! });
      await vi.advanceTimersByTimeAsync(1);
      expect(vi.getTimerCount()).toBe(1);
      // Teardown's own step: Chrome disconnecting the port cancels it at once.
      closePanels();
      expect(panel.disconnected).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      vi.runAllTimers();
      expect(panel.messages("worker.target").length).toBe(refreshes);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("sharing this tab from the side panel", () => {
  it("shares the window's active tab with the panel's conversation before any agent used it", async () => {
    await boot();
    const tabId = await openTab(`${SITE}/layout`);
    const panel = await panelFor(1);
    expect(targetTab(panel)).toMatchObject({ tabId, group: { kind: "none" }, restricted: null });
    const requestId = await share(panel, tabId);
    expect(socket.frames("share.prepare")).toEqual([expect.objectContaining({ session: THREAD, sourceId: "agent-one" })]);
    // Nothing is grouped on the strength of a request alone.
    expect(fake.tabs.get(tabId)!.groupId).toBe(-1);
    expect(resultFor(panel, requestId)).toBeUndefined();
    await relayAnswersShare();
    expect(resultFor(panel, requestId)).toEqual({ type: "worker.share-result", requestId, action: "share", ok: true, title: "mono · Fix the example layout" });
    const groupId = fake.tabs.get(tabId)!.groupId;
    expect(fake.groups.get(groupId)).toMatchObject({ title: "mono · Fix the example layout", windowId: 1 });
    expect(host.snapshot().tabs).toEqual([expect.objectContaining({ tabId, thread: THREAD, origin: "user", attached: false })]);
    // Announced to the relay as a tab the user shared, never the agent's own.
    expect(socket.cdp().find((message) => message.method === "Target.attachedToTarget")).toMatchObject({ params: { tabOrigin: "user" } });
    await settle(40);
    expect(targetTab(panel).group).toMatchObject({ kind: "conversation", thread: THREAD, origin: "user", groupId });
  });

  it("refuses protected pages, pinned tabs, other groups and stale requests without touching any group", async () => {
    await boot();
    // Another conversation's group, with an agent's tab in it.
    socket.receive({ type: "session.open", session: OTHER, group: { title: "mono · Compare plans" } });
    await settle();
    const created = nextId++;
    socket.receive({ type: "cdp", session: OTHER, message: { id: created, method: "Target.createTarget", params: { url: `${SITE}/other` } } });
    await settle(30);
    const otherTab = [...fake.tabs.values()].find((tab) => tab.url === `${SITE}/other`)!;
    const otherGroup = otherTab.groupId;
    fake.activate(otherTab.id);
    const panel = await panelFor(1);
    expect(targetTab(panel).group).toMatchObject({ kind: "conversation", thread: OTHER });
    expect(resultFor(panel, await share(panel, otherTab.id))).toMatchObject({ ok: false, error: { code: "in_other_conversation" } });
    expect(fake.tabs.get(otherTab.id)!.groupId).toBe(otherGroup);

    const userTab = await openTab(`${SITE}/mine`);
    await fake.chrome.tabs.group({ tabIds: [userTab] });
    await settle(30);
    expect(resultFor(panel, await share(panel, userTab))).toMatchObject({ ok: false, error: { code: "in_user_group" } });

    const pinned = await openTab(`${SITE}/pinned`);
    fake.tabs.get(pinned)!.pinned = true;
    expect(resultFor(panel, await share(panel, pinned))).toMatchObject({ ok: false, error: { code: "restricted_page" } });
    for (const url of ["chrome://settings", "http://localhost:5050/", "file:///tmp/example.html"]) {
      const tabId = await openTab(url);
      await settle(30);
      expect(targetTab(panel).restricted, url).not.toBeNull();
      expect(resultFor(panel, await share(panel, tabId)), url).toMatchObject({ ok: false, error: { code: "restricted_page" } });
    }

    const plain = await openTab(`${SITE}/plain`);
    await settle(30);
    const shown = targetTab(panel);
    // The page reloaded after the panel showed it, or another tab came to the front.
    fake.navigate(plain, `${SITE}/plain`);
    expect(resultFor(panel, await share(panel, plain, { epoch: shown.epoch }))).toMatchObject({ ok: false, error: { code: "target_changed" } });
    const background = await openTab(`${SITE}/background`);
    fake.activate(plain);
    await settle(30);
    expect(resultFor(panel, await share(panel, background))).toMatchObject({ ok: false, error: { code: "target_changed" } });
    // The console switched conversations after the panel's last context.
    expect(resultFor(panel, await share(panel, plain, { context: context({ threadId: "thread-elsewhere" }) }))).toMatchObject({ ok: false, error: { code: "context_changed" } });
    expect(socket.frames("share.prepare")).toEqual([]);
    expect(fake.tabs.get(plain)!.groupId).toBe(-1);
  });

  it("re-checks the tab after the console answers, and fails closed on a refusal or a newer panel", async () => {
    await boot();
    const tabId = await openTab(`${SITE}/layout`);
    const panel = await panelFor(1);
    // The console refuses the conversation (archived meanwhile).
    const refused = await share(panel, tabId);
    await relayAnswersShare({ ok: false, code: "thread_unavailable" });
    expect(resultFor(panel, refused)).toMatchObject({ ok: false, error: { code: "thread_unavailable" } });
    expect(fake.tabs.get(tabId)!.groupId).toBe(-1);
    // The tab navigates while the console opens the session: nothing is grouped.
    const moved = await share(panel, tabId);
    fake.navigate(tabId, `${SITE}/elsewhere`);
    await relayAnswersShare();
    expect(resultFor(panel, moved)).toMatchObject({ ok: false, error: { code: "target_changed" } });
    expect(fake.tabs.get(tabId)!.groupId).toBe(-1);
    await settle(30);
    // A newer panel takes the window over while the share waits.
    const waiting = await share(panel, tabId);
    const newer = await panelFor(1);
    await relayAnswersShare();
    expect(panel.last("worker.superseded")).toBeDefined();
    expect(resultFor(panel, waiting)).toMatchObject({ ok: false, error: { code: "panel_replaced" } });
    expect(fake.tabs.get(tabId)!.groupId).toBe(-1);
    expect(newer.messages("worker.share-result")).toEqual([]);
  });

  it("fails closed when the conversation is archived or the console goes away while the share waits", async () => {
    await boot();
    const tabId = await openTab(`${SITE}/layout`);
    const panel = await panelFor(1);
    const archived = await share(panel, tabId);
    const prepare = socket.frames("share.prepare").at(-1)!;
    socket.receive({ type: "session.open", session: THREAD, group: { title: "mono · Fix the example layout" } });
    await settle();
    socket.receive({ type: "session.ended", session: THREAD, reason: "archived" });
    await settle();
    socket.receive({ type: "share.ready", session: THREAD, requestId: prepare.requestId, ok: true });
    await settle(40);
    expect(resultFor(panel, archived)).toMatchObject({ ok: false, error: { code: "open_failed" } });
    expect(fake.tabs.get(tabId)!.groupId).toBe(-1);
    const away = await share(panel, tabId);
    socket.serverClose();
    await settle(40);
    expect(resultFor(panel, away)).toMatchObject({ ok: false, error: { code: "not_connected" } });
    expect(fake.tabs.get(tabId)!.groupId).toBe(-1);
  });

  it("does not retry a refused group edit after the user drags the tab elsewhere", async () => {
    await boot();
    const tabId = await openTab(`${SITE}/layout`);
    const panel = await panelFor(1);
    const request = await share(panel, tabId);
    const group = fake.chrome.tabs.group;
    const edit = vi.spyOn(fake.chrome.tabs, "group").mockImplementationOnce(async () => {
      await group({ tabIds: [tabId] }); // a concurrent user edit
      throw new Error("Tabs cannot be edited while dragging.");
    });
    await relayAnswersShare();
    await settle(55);
    expect(edit).toHaveBeenCalledTimes(1);
    expect(resultFor(panel, request)).toMatchObject({ ok: false });
    expect(fake.tabs.get(tabId)!.groupId).not.toBe(-1);
    expect(host.snapshot().tabs).toEqual([]);
  });

  it("rolls back a newly created group if styling fails without publishing the tab", async () => {
    await boot();
    const tabId = await openTab(`${SITE}/layout`);
    const panel = await panelFor(1);
    const request = await share(panel, tabId);
    vi.spyOn(fake.chrome.tabGroups, "update").mockRejectedValueOnce(new Error("Group edit failed."));
    await relayAnswersShare();
    expect(resultFor(panel, request)).toMatchObject({ ok: false });
    expect(fake.tabs.get(tabId)!.groupId).toBe(-1);
    expect(host.snapshot().sessions[0]?.groupId).toBeNull();
    expect(host.snapshot().tabs).toEqual([]);
    expect(socket.cdp().some((message) => message.method === "Target.attachedToTarget")).toBe(false);
  });

  it("quarantines an unconfirmed share even when rollback fails and the worker restarts", async () => {
    await boot();
    const kept = await openTab(`${SITE}/keep`);
    const panel = await panelFor(1);
    await share(panel, kept);
    await relayAnswersShare();
    const groupId = fake.tabs.get(kept)!.groupId;
    const tabId = await openTab(`${SITE}/layout`);
    await settle(30);
    const request = await share(panel, tabId);
    const group = fake.chrome.tabs.group;
    vi.spyOn(fake.chrome.tabs, "group").mockImplementationOnce(async (args) => {
      const id = await group(args);
      fake.navigate(tabId, `${SITE}/other`);
      return id;
    });
    vi.spyOn(fake.chrome.tabs, "ungroup").mockRejectedValueOnce(new Error("Dragging"));
    await relayAnswersShare();
    expect(resultFor(panel, request)).toMatchObject({ ok: false, error: { message: expect.stringContaining("drag") } });
    expect(fake.tabs.get(tabId)!.groupId).toBe(groupId);
    expect(host.snapshot().tabs.map((item) => item.tabId)).toEqual([kept]);
    expect((await host.targetFor(1)).tab?.group.kind).toBe("unconfirmed");
    host.connection.stop();
    const { ExtensionHost } = await import("../host.js");
    host = new ExtensionHost({ version: "0.0.0-test", WebSocketImpl: FakeSocket as never, ...fake.workerOptions() });
    await host.ready;
    expect(host.snapshot().tabs.map((item) => item.tabId)).toEqual([kept]);
    expect((await host.targetFor(1)).tab?.group.kind).toBe("unconfirmed");
    fake.restart();
    for (const key of Object.keys(fake.session)) delete fake.session[key];
    host = new ExtensionHost({ version: "0.0.0-test", WebSocketImpl: FakeSocket as never, ...fake.workerOptions() });
    await host.ready;
    expect(host.snapshot().tabs).toEqual([]);
  });

  it("discards a target snapshot if a navigation overtakes the console URL read", async () => {
    await boot();
    const id = await openTab("https://one.example/");
    vi.spyOn(host, "consoleUrl").mockImplementationOnce(async () => {
      fake.navigate(id, "https://two.example/");
      await settle(1);
      return "http://localhost:5050";
    });
    expect((await host.targetFor(1)).tab).toBeNull();
    expect((await host.targetFor(1)).tab).toMatchObject({ tabId: id, host: "two.example" });
  });

  it("does not retry Stop sharing when Chrome refuses during a drag into another group", async () => {
    await boot();
    const tabId = await openTab(`${SITE}/layout`);
    const panel = await panelFor(1);
    await share(panel, tabId);
    await relayAnswersShare();
    const groupId = fake.tabs.get(tabId)!.groupId;
    const edit = vi.spyOn(fake.chrome.tabs, "ungroup").mockImplementationOnce(async () => {
      await fake.chrome.tabs.group({ tabIds: [tabId] });
      throw new Error("Tabs cannot be edited while dragging.");
    });
    panel.send({ type: "panel.unshare", requestId: "stop", tabId, epoch: targetTab(panel).epoch, groupId });
    await settle(80);
    expect(edit).toHaveBeenCalledTimes(1);
    expect(resultFor(panel, "stop")).toMatchObject({ ok: false });
    expect(fake.tabs.get(tabId)!.groupId).not.toBe(-1);
    expect(host.snapshot().tabs).toEqual([]);
  });

  it("requires the panel and relay to agree on the console and refuses a switch back during preparation", async () => {
    await boot();
    const tabId = await openTab(`${SITE}/layout`);
    const otherOrigin = context({ consoleOrigin: "http://localhost:5051" });
    const panel = await panelFor(1, otherOrigin);
    const wrong = await share(panel, tabId, { context: otherOrigin });
    expect(resultFor(panel, wrong)).toMatchObject({ ok: false, error: { code: "context_changed" } });
    panel.send({ type: "panel.context", context: context() });
    const waiting = await share(panel, tabId);
    panel.send({ type: "panel.context", context: context({ threadId: OTHER }) });
    panel.send({ type: "panel.context", context: context() });
    await relayAnswersShare();
    expect(resultFor(panel, waiting)).toMatchObject({ ok: false, error: { code: "context_changed" } });
    expect(fake.tabs.get(tabId)!.groupId).toBe(-1);
  });

  it("says when the console cannot share yet, and when Chrome is not connected", async () => {
    await boot({ relayFeatures: [] });
    const tabId = await openTab(`${SITE}/layout`);
    const panel = await panelFor(1);
    expect(panel.last("worker.target")).toMatchObject({ target: { relay: { connected: true, share: false } } });
    expect(resultFor(panel, await share(panel, tabId))).toMatchObject({ ok: false, error: { code: "console_outdated" } });
    host.connection.stop();
    await settle(30);
    expect(resultFor(panel, await share(panel, tabId))).toMatchObject({ ok: false, error: { code: "not_connected" } });
    expect(socket.frames("share.prepare")).toEqual([]);
  });

  it("stops sharing exactly that tab from exactly that group, also while the console is away", async () => {
    await boot();
    const tabId = await openTab(`${SITE}/layout`);
    const keep = await openTab(`${SITE}/keep`);
    const panel = await panelFor(1);
    fake.activate(keep);
    await settle(30);
    await share(panel, keep);
    await relayAnswersShare();
    fake.activate(tabId);
    await settle(30);
    await share(panel, tabId);
    await relayAnswersShare();
    const groupId = fake.tabs.get(tabId)!.groupId;
    expect(groupId).not.toBe(-1);
    expect(fake.tabs.get(keep)!.groupId).toBe(groupId);
    host.connection.stop();
    await settle(30);
    const shown = targetTab(panel);
    // A request naming another group is refused, never applied to this one.
    const wrong = `request-${String(nextId++)}`;
    panel.send({ type: "panel.unshare", requestId: wrong, tabId, epoch: shown.epoch, groupId: groupId + 1 });
    await settle(40);
    expect(resultFor(panel, wrong)).toMatchObject({ ok: false, error: { code: "not_shared" } });
    const stop = `request-${String(nextId++)}`;
    panel.send({ type: "panel.unshare", requestId: stop, tabId, epoch: shown.epoch, groupId });
    await settle(40);
    expect(resultFor(panel, stop)).toMatchObject({ ok: true, action: "unshare", title: "mono · Fix the example layout" });
    expect(fake.tabs.get(tabId)!.groupId).toBe(-1);
    expect(fake.tabs.get(keep)!.groupId).toBe(groupId);
    expect(host.snapshot().tabs.map((tab) => tab.tabId)).toEqual([keep]);
  });
});

describe("picks belong to one window's panel and one conversation", () => {
  it("delivers a pick only to the panel of the picked tab's window, bound to the conversation shown at the click", async () => {
    await boot();
    const first = await openTab(`${SITE}/one`, 1);
    const second = await openTab(`${SITE}/two`, 2);
    const panelOne = await panelFor(1, context({ threadId: "thread-one", title: "One" }));
    const panelTwo = await panelFor(2, context({ threadId: "thread-two", title: "Two" }));
    let release: () => void = () => undefined;
    fake.capture.handler = async () => {
      // The console in window 2 switches conversation while the screenshot is taken.
      panelTwo.send({ type: "panel.context", context: context({ threadId: "thread-three", title: "Three" }) });
      await new Promise<void>((resolve) => { release = resolve; });
      return "data:image/png;base64,";
    };
    contentPick(second, 2);
    await settle(20);
    release();
    await settle(40);
    expect(panelOne.messages("worker.pick")).toEqual([]);
    const pick = panelTwo.last("worker.pick")!.pick as Record<string, unknown>;
    expect(pick).toMatchObject({ target: { threadId: "thread-two", sourceId: "agent-one", title: "Two", consoleGeneration: 1 }, page: { documentId: `doc-${String(second)}` } });
    expect(first).toBeGreaterThan(0);
  });

  it("freezes the destination before the highlight paint wait and rejects a stale document at the same URL", async () => {
    await boot();
    const tabId = await openTab(`${SITE}/layout`);
    const panel = await panelFor(1);
    const send = fake.chrome.tabs.sendMessage;
    vi.spyOn(fake.chrome.tabs, "sendMessage").mockImplementation(async (id, message, options) => {
      if ((message as { paint?: boolean }).paint) {
        panel.send({ type: "panel.context", context: context({ threadId: OTHER }) });
        await settle(2);
      }
      return send(id, message, options);
    });
    contentPick(tabId, 1, { screenshotRefusal: "Note only" });
    await settle(30);
    expect(panel.last("worker.pick")?.pick).toMatchObject({ target: { threadId: THREAD } });
    const capture = vi.spyOn(fake.chrome.tabs, "captureVisibleTab");
    contentPick(tabId, 1, {}, { documentId: "previous-document" });
    await settle(30);
    expect(capture).not.toHaveBeenCalled();
    expect(panel.messages("worker.pick")).toHaveLength(1);
    expect(panel.last("worker.pick-failed")).toMatchObject({ message: expect.stringContaining("page changed") });
  });

  it("refuses a pick from a subframe, a window without a panel, or a panel whose console has not said its conversation", async () => {
    await boot();
    const tabId = await openTab(`${SITE}/one`, 1);
    const other = await openTab(`${SITE}/two`, 3);
    const panel = await panelFor(1, null);
    contentPick(tabId, 1, {}, { frameId: 2 });
    contentPick(other, 3);
    await settle(30);
    expect(panel.messages("worker.pick")).toEqual([]);
    expect(panel.messages("worker.pick-failed")).toEqual([]);
    contentPick(tabId, 1);
    await settle(30);
    expect(panel.messages("worker.pick")).toEqual([]);
    expect(panel.last("worker.pick-failed")).toMatchObject({ message: expect.stringContaining("Wait for the console") });
  });

  it("omits the screenshot when the tab switches or reloads during the capture, or a sensitive field is in view", async () => {
    await boot();
    const tabId = await openTab(`${SITE}/layout`, 1);
    const neighbour = await openTab(`${SITE}/neighbour`, 1);
    fake.activate(tabId);
    const panel = await panelFor(1);
    fake.capture.handler = async () => {
      // Away and back again: the samples before and after agree, the capture may show the other tab.
      fake.activate(neighbour);
      fake.activate(tabId);
      return "data:image/png;base64,";
    };
    contentPick(tabId, 1);
    await settle(60);
    expect(panel.last("worker.pick")!.pick).toMatchObject({ screenshot: null, screenshotError: "The tab changed while the screenshot was taken." });
    fake.capture.handler = async () => {
      fake.navigate(tabId, `${SITE}/layout`);
      return "data:image/png;base64,";
    };
    contentPick(tabId, 1);
    await settle(60);
    expect(panel.last("worker.pick")!.pick).toMatchObject({ screenshot: null, screenshotError: "The tab changed while the screenshot was taken." });
    let captured = false;
    fake.capture.handler = async () => { captured = true; return "data:image/png;base64,"; };
    contentPick(tabId, 1, { screenshotRefusal: "A password, payment or one-time-code field is next to the element." });
    await settle(60);
    expect(captured).toBe(false);
    expect(panel.last("worker.pick")!.pick).toMatchObject({ screenshot: null, screenshotError: expect.stringContaining("password") });
  });

  it("redacts the page address and drops invalid details before the pick leaves the worker", async () => {
    await boot();
    const tabId = await openTab(`${SITE}/layout?token=example-token-value&page=2`, 1);
    const panel = await panelFor(1);
    contentPick(tabId, 1, { screenshotRefusal: "none here", details: { schema: 1, element: "not a record" } });
    await settle(60);
    expect(panel.last("worker.pick")!.pick).toMatchObject({
      page: { url: `${SITE}/layout?token=[redacted]&page=2` }, element: { details: null }, redactions: 1,
    });
  });

  it("arms picking only in windows with a panel, and the Pick button only in its own window; a newer panel takes over", async () => {
    await boot();
    const one = await openTab(`${SITE}/one`, 1);
    const two = await openTab(`${SITE}/two`, 2);
    const panel = await panelFor(1);
    fake.contentMessages.length = 0;
    panel.send({ type: "panel.pick-toggle", on: true });
    await settle(40);
    const stateFor = (tabId: number) => (fake.contentMessages.filter((item) => item.tabId === tabId).at(-1)?.message as { pick?: unknown } | undefined)?.pick;
    expect(stateFor(one)).toEqual({ armed: true, toggle: true });
    expect(stateFor(two)).toBeUndefined();
    const newer = await panelFor(1);
    expect(panel.last("worker.superseded")).toBeDefined();
    expect(stateFor(one)).toEqual({ armed: true, toggle: false });
    // The replaced panel can no longer arm the window.
    panel.send({ type: "panel.pick-toggle", on: true });
    await settle(40);
    expect(stateFor(one)).toEqual({ armed: true, toggle: false });
    contentPick(one, 1);
    await settle(60);
    expect(panel.messages("worker.pick")).toEqual([]);
    expect(newer.messages("worker.pick")).toHaveLength(1);
    newer.disconnect();
    await settle(40);
    expect(stateFor(one)).toEqual({ armed: false, toggle: false });
    expect(host.snapshot().panels).toEqual([expect.objectContaining({ windowId: 1, current: false })]);
  });
});


describe("panel document supersession", () => {
  it("ignores a delayed older hello even after the winning port disconnects", async () => {
    await boot();
    const read = fake.chrome.windows.get;
    let release!: () => void;
    const paused = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(fake.chrome.windows, "get").mockImplementationOnce(async id => { await paused; return read(id); });
    const older = fake.connectPanel();
    fake.hello(older, 1);
    await settle(2);
    const current = await panelFor(1);
    current.disconnect();
    release();
    await settle(3);
    expect(older.messages("worker.superseded")).toHaveLength(1);
    fake.hello(older, 1);
    older.send({ type: "panel.pick-toggle", on: true });
    await settle(2);
    expect(host.pickState(1)).toEqual({ armed: false, toggle: false });
    expect(older.messages("worker.target")).toEqual([]);
  });

  it("keeps Share and Pick on a move to a vacated window without lowering its late-hello fence", async () => {
    await boot();
    const id = await openTab(fake.chrome.runtime.getURL("sidepanel.html"));
    const moving = fake.connectPanel({ tab: { id, windowId: 1 } });
    fake.hello(moving, 1);
    await settle(2);
    moving.send({ type: "panel.context", context: context() });
    const delayed = fake.connectPanel();
    const winner = await panelFor(2);
    winner.disconnect();
    fake.tabs.get(id)!.windowId = 2;
    fake.events.tabsAttached.emit(id, { newWindowId: 2, newPosition: 0 });
    fake.hello(delayed, 2);
    moving.send({ type: "panel.pick-toggle", on: true });
    const tabId = await openTab(SITE, 2);
    await settle(40);
    expect(host.pickState(1).armed).toBe(false);
    expect(host.pickState(2)).toEqual({ armed: true, toggle: true });
    expect(delayed.messages("worker.superseded")).toHaveLength(1);
    expect(targetTab(moving).tabId).toBe(tabId);
    const requestId = await share(moving, tabId);
    await relayAnswersShare();
    expect(resultFor(moving, requestId)).toMatchObject({ ok: true });
    const newer = await panelFor(1);
    fake.tabs.get(id)!.windowId = 1;
    fake.events.tabsAttached.emit(id, { newWindowId: 1, newPosition: 0 });
    await settle(2);
    expect(moving.messages("worker.superseded")).toHaveLength(1);
    expect(newer.messages("worker.superseded")).toHaveLength(0);
  });

  it("never reattaches a retired panel tab after moving windows", async () => {
    await boot();
    const id = await openTab(fake.chrome.runtime.getURL("sidepanel.html"));
    const older = fake.connectPanel({ tab: { id, windowId: 1 } });
    fake.hello(older, 2);
    await settle(2);
    expect(host.pickState(1).armed).toBe(true);
    await panelFor(1);
    fake.events.tabsAttached.emit(id, { newWindowId: 2, newPosition: 0 });
    await settle(2);
    expect(older.last("worker.superseded")).toBeDefined();
    expect(host.pickState(2).armed).toBe(false);
  });
});
