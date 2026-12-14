import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ExtensionHost as ExtensionHostType } from "../host.js";
import { NOT_A_WEB_PAGE, PAGE_CHANGED, RELOAD_REQUIRED, TAB_GENERATION, UNPROTECTED_PAGE, USER_TOOK_OVER } from "../host.js";
import { DISARMED, NEUTRAL_OVERLAY } from "../shared.js";
import { createChromeFake, EXTENSION_ROOT, FakeSocket, TEST_BUILD, type FakePort } from "./chrome-fake.js";

/**
 * The worker across builds: its own directory from its own script URL and
 * compiled build, the panel handshake, pages of another build, and its own
 * build leaving the folder (a dist rebuilt in place, a removed or replaced
 * `b/<build>/`). Every fixture is fictional.
 */
type Fake = ReturnType<typeof createChromeFake>;

const THREAD = "thread-generation";
const OTHER = "0123456789abcdef".repeat(4);
const VERSIONED = `b/${TEST_BUILD}/`;
const SITE = "https://shop.example/cart";
const record = (build: string) => JSON.stringify({ schema: 1, algorithm: "fixture", build, stamps: {} });
const settle = async (rounds = 12): Promise<void> => {
  for (let round = 0; round < rounds; round += 1) await new Promise((resolve) => setTimeout(resolve, 2));
};

let fake: Fake;
let host: ExtensionHostType;
let socket: FakeSocket;
let nextId = 1;

async function boot(prepare?: (fake: Fake) => void): Promise<void> {
  FakeSocket.instances.length = 0;
  fake = createChromeFake();
  prepare?.(fake);
  vi.stubGlobal("chrome", fake.chrome);
  const { ExtensionHost } = await import("../host.js");
  const { registerListeners } = await import("../listeners.js");
  host = new ExtensionHost({ version: "0.0.0-test", WebSocketImpl: FakeSocket as never, ...fake.workerOptions() });
  registerListeners(host);
  await host.ready;
  await settle();
  socket = FakeSocket.last;
  socket.open();
  socket.receive({ type: "welcome", protocol: 1, heartbeatMs: 20_000, features: ["share"] });
  await settle();
}

/** A layout where the worker runs from `b/<build>/` and the folder holds that build. */
function versioned(fake: Fake): void {
  fake.worker.scriptUrl = `${EXTENSION_ROOT}${VERSIONED}background.js`;
  fake.folder.clear();
  fake.folder.set(`${EXTENSION_ROOT}${VERSIONED}build.json`, record(TEST_BUILD));
}

async function cdp(method: string, params: Record<string, unknown> = {}, sessionId?: string) {
  const id = nextId++;
  socket.receive({ type: "cdp", session: THREAD, message: { id, method, params, ...(sessionId === undefined ? {} : { sessionId }) } });
  return await answer(id);
}

/** The extension's answer to one command, waiting for it (a command may wait for its page, bounded). */
async function answer(id: number) {
  for (let round = 0; round < 1_000; round += 1) {
    const found = socket.cdp().find((message) => message.id === id);
    if (found !== undefined) return found;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  return undefined;
}

/** An agent's tab in the conversation's group, with its debugger session. */
async function agentTab(url = SITE): Promise<{ tabId: number; session: string; targetId: string }> {
  socket.receive({ type: "session.open", session: THREAD, group: { title: "mono · Example generation" } });
  await settle();
  await cdp("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
  const created = await cdp("Target.createTarget", { url });
  const tabId = [...fake.tabs.values()].find((tab) => tab.url === url)!.id;
  return { tabId, session: `tab-${String(tabId)}`, targetId: String(created?.result?.targetId) };
}

async function panel(windowId = 1, url?: string, hello: Record<string, unknown> = {}): Promise<FakePort> {
  const port = fake.connectPanel(url === undefined ? {} : { url });
  fake.hello(port, windowId, hello);
  await settle();
  return port;
}

const sender = (tabId: number, extra: Record<string, unknown> = {}) =>
  ({ id: "fake-extension-id", tab: { id: tabId, windowId: 1 }, frameId: 0, documentId: `doc-${String(tabId)}`, ...extra }) as unknown as chrome.runtime.MessageSender;

/** Let the worker's cached check of its own folder lapse. */
function later(): void {
  const now = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(now + 6_000);
}

beforeEach(() => { nextId = 1; });
afterEach(async () => {
  host?.connection.stop();
  await settle(10);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("the panel handshake", () => {
  it("answers a panel of its own build from its exact URL with the nonce first, then everything else", async () => {
    await boot();
    const port = await panel();
    expect(port.received[0]).toEqual({ type: "worker.welcome", nonce: "nonce-0001", build: TEST_BUILD });
    expect(port.received[1]).toMatchObject({ type: "worker.connection" });
    expect(host.pickState(1).armed).toBe(true);
  });

  it.each([
    ["another build", { build: OTHER }, "panel_mismatch", "nonce-0001"],
    ["a panel without a build (older than the handshake)", { build: undefined, nonce: undefined }, "panel_mismatch", null],
    ["a malformed nonce", { nonce: "short" }, "panel_mismatch", null],
  ])("refuses %s, tells it why and serves it nothing", async (_label, hello, reason, nonce) => {
    await boot();
    const port = await panel(1, undefined, hello);
    expect(port.received).toEqual([{ type: "worker.refused", nonce, reason, build: TEST_BUILD }]);
    expect(host.pickState(1)).toEqual(DISARMED);
    const tabId = await fake.userOpens(SITE);
    fake.activate(tabId);
    port.send({ type: "panel.context", context: { consoleOrigin: "http://localhost:5050", consoleGeneration: 1, sourceId: "agent", threadId: THREAD, title: "Example", shareable: true } });
    port.send({ type: "panel.pick-toggle", on: true });
    port.send({ type: "panel.share", requestId: "share-1", tabId, epoch: 0, context: { consoleOrigin: "http://localhost:5050", consoleGeneration: 1, sourceId: "agent", threadId: THREAD, title: "Example", shareable: true } });
    port.send({ type: "panel.notes", requestId: "notes-1", op: "start", tabId, epoch: 0, activation: 0, context: {} });
    // A second hello on the same connection does not count either.
    fake.hello(port, 1);
    await settle(20);
    expect(port.received).toHaveLength(1);
    expect(socket.frames("share.prepare")).toEqual([]);
    expect(host.pickState(1)).toEqual(DISARMED);
  });

  it("refuses its own build at another panel URL, and ignores pages that are not panel pages at all", async () => {
    await boot();
    const elsewhere = await panel(1, `${EXTENSION_ROOT}${VERSIONED}sidepanel.html`);
    expect(elsewhere.received).toEqual([{ type: "worker.refused", nonce: "nonce-0001", reason: "panel_location", build: TEST_BUILD }]);
    for (const url of [`${EXTENSION_ROOT}options.html`, `${EXTENSION_ROOT}sidepanel.html?build=${TEST_BUILD}`, "https://shop.example/sidepanel.html"]) {
      const stranger = await panel(1, url);
      expect(stranger.received, url).toEqual([]);
    }
    expect(host.pickState(1)).toEqual(DISARMED);
  });
});

describe("a versioned build directory", () => {
  it("binds only its own directory's panel and injects only its own content script", async () => {
    await boot(versioned);
    const flat = await panel(1);
    expect(flat.received).toEqual([{ type: "worker.refused", nonce: "nonce-0001", reason: "panel_location", build: TEST_BUILD }]);
    const own = await panel(1, `${EXTENSION_ROOT}${VERSIONED}sidepanel.html`);
    expect(own.received[0]).toEqual({ type: "worker.welcome", nonce: "nonce-0002", build: TEST_BUILD });

    // ↻ re-injects into the tabs that were open before, from this build's directory.
    const before = await fake.userOpens(SITE);
    fake.events.installed.emit();
    await settle();
    expect(fake.executed).toContainEqual({ tabId: before, files: [`${VERSIONED}content.js`] });

    // A page without a content script gets this build's before its overlay.
    const { tabId } = await agentTab("https://shop.example/checkout");
    vi.spyOn(fake.chrome.tabs, "sendMessage").mockRejectedValueOnce(new Error("Could not establish connection. Receiving end does not exist."));
    socket.receive({ type: "activity", session: THREAD, targetId: `target-${String(tabId)}`, kind: "input", method: "Input.dispatchMouseEvent", x: 4, y: 4 });
    await settle();
    expect(fake.executed.at(-1)).toEqual({ tabId, files: [`${VERSIONED}content.js`] });
    expect(fake.executed.flatMap((item) => item.files).every((file) => file === `${VERSIONED}content.js`)).toBe(true);
  });

  it.each([
    ["another build's directory", `${EXTENSION_ROOT}b/${OTHER}/background.js`],
    ["a query", `${EXTENSION_ROOT}background.js?x=1`],
    ["another extension", "chrome-extension://another-extension-id/background.js"],
  ])("does nothing from %s", async (_label, scriptUrl) => {
    await boot((fake) => { fake.worker.scriptUrl = scriptUrl; });
    expect(await host.integrity()).toEqual({ state: "invalid_location" });
    socket.receive({ type: "session.open", session: THREAD, group: { title: "mono · Example generation" } });
    await settle();
    expect((await cdp("Target.createTarget", { url: SITE }))?.error?.message).toBe(RELOAD_REQUIRED);
    expect(fake.tabs.size).toBe(0);
    expect((await panel()).received).toEqual([{ type: "worker.refused", nonce: "nonce-0001", reason: "worker_stale", build: TEST_BUILD }]);
    await fake.userOpens(SITE);
    fake.events.installed.emit();
    await settle();
    expect(fake.executed).toEqual([]);
    expect(await host.optionsStatus()).toMatchObject({ build: TEST_BUILD, intact: false });
  });
});

describe("its own build leaving the folder", () => {
  it.each([
    ["removed", (fake: Fake) => { fake.folder.clear(); }, "missing"],
    ["replaced by another build", (fake: Fake) => { fake.folder.set(`${EXTENSION_ROOT}build.json`, record(OTHER)); }, "replaced"],
  ])("stops what it started when its build is %s, keeps restraint working, and serves again once it is back", async (_label, change, state) => {
    await boot();
    const port = await panel();
    port.send({ type: "panel.pick-toggle", on: true });
    const { tabId, session, targetId } = await agentTab();
    expect((await cdp("Runtime.evaluate", { expression: "1" }, session))?.error).toBeUndefined();
    expect(fake.attached.has(tabId)).toBe(true);
    expect(host.pickState(1)).toEqual({ armed: true, toggle: true });

    change(fake);
    later();
    expect(await host.integrity()).toEqual({ state });
    await settle();
    expect(port.last("worker.refused")).toEqual({ type: "worker.refused", nonce: "nonce-0001", reason: "worker_stale", build: TEST_BUILD });
    expect(host.pickState(1)).toEqual(DISARMED);
    expect(fake.attached.size).toBe(0);
    const calls = fake.calls.length;
    expect((await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: 1, y: 1 }, session))?.error?.message).toBe(RELOAD_REQUIRED);
    expect((await cdp("Target.createTarget", { url: "https://shop.example/other" }))?.error?.message).toBe(RELOAD_REQUIRED);
    expect(fake.calls.length).toBe(calls);
    expect(fake.attached.size).toBe(0);
    // A refused panel's requests and a page's pick reach nothing.
    const received = port.received.length;
    port.send({ type: "panel.pick-toggle", on: true });
    fake.events.message.emit({ type: "content.pick", build: TEST_BUILD, page: { url: SITE, title: "Cart" }, element: {} } as never, sender(tabId) as never, () => undefined);
    await settle();
    expect(port.received.length).toBe(received);
    expect((await panel()).received).toEqual([{ type: "worker.refused", nonce: "nonce-0002", reason: "worker_stale", build: TEST_BUILD }]);

    // Restraint needs no intact build: the user's input still stops the agent, and a drag out of the group still revokes the tab.
    await new Promise((resolve) => setTimeout(resolve, 450));
    await host.onContentMessage({ type: "content.user-input", kind: "pointerdown", build: TEST_BUILD }, sender(tabId));
    expect(socket.frames("takeover")).toEqual([{ type: "takeover", session: THREAD, targetId, active: true }]);
    fake.drag(tabId, -1);
    await settle();
    expect(host.snapshot().tabs).toEqual([]);

    // The build is back (the dist rebuilt to the running build): new work is served again; the old panel reconnects itself.
    fake.folder.set(`${EXTENSION_ROOT}build.json`, record(TEST_BUILD));
    vi.mocked(Date.now).mockReturnValue(Date.now() + 12_000);
    expect(await host.integrity()).toEqual({ state: "intact", base: "" });
    expect((await panel()).received[0]).toEqual({ type: "worker.welcome", nonce: "nonce-0003", build: TEST_BUILD });
    expect((await cdp("Target.createTarget", { url: "https://shop.example/again" }))?.error).toBeUndefined();
  });

  it("waits a bounded time for an unreadable folder, refuses meanwhile, never caches it and retires nothing", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      FakeSocket.instances.length = 0;
      fake = createChromeFake();
      vi.stubGlobal("chrome", fake.chrome);
      const { ExtensionHost } = await import("../host.js");
      host = new ExtensionHost({ version: "0.0.0-test", WebSocketImpl: FakeSocket as never, ...fake.workerOptions() });
      await host.ready;
      await vi.advanceTimersByTimeAsync(0);
      expect(await host.integrity()).toEqual({ state: "intact", base: "" });
      const reads = vi.fn(() => new Promise<string | undefined>(() => undefined));
      fake.worker.read = reads;
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 6_000);
      const pending = host.integrity();
      await vi.advanceTimersByTimeAsync(1_999);
      let settled = false;
      void pending.then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await pending).toEqual({ state: "unknown" });
      // Not cached: the next question reads again, and a readable folder counts at once.
      fake.worker.read = undefined;
      expect(await host.integrity()).toEqual({ state: "intact", base: "" });
      expect(reads).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("pages of another build", () => {
  it("drives no tab whose page runs another build, not even setup, while that page's restraint still counts", async () => {
    await boot();
    const { tabId, session, targetId } = await agentTab();
    fake.content.set(tabId, { build: OTHER, active: true });
    const hello = await host.onContentMessage({ type: "content.hello", build: OTHER }, sender(tabId));
    expect(hello).toEqual({ build: TEST_BUILD, overlay: NEUTRAL_OVERLAY, pick: DISARMED });
    expect((await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: 1, y: 1 }, session))?.error?.message).toBe(TAB_GENERATION);
    expect((await cdp("Runtime.evaluate", { expression: "1" }, session))?.error?.message).toBe(TAB_GENERATION);
    expect((await cdp("Page.enable", {}, session))?.error?.message).toBe(TAB_GENERATION);
    expect(fake.attached.has(tabId)).toBe(false);

    // Input and a take-over from it still stop the agent; ending one, a handoff answer or a pick do not count.
    await host.onContentMessage({ type: "content.takeover", active: true, build: OTHER }, sender(tabId));
    expect(socket.frames("takeover")).toEqual([{ type: "takeover", session: THREAD, targetId, active: true }]);
    await host.onContentMessage({ type: "content.takeover", active: false, build: OTHER }, sender(tabId));
    await host.onContentMessage({ type: "content.takeover", active: false }, sender(tabId));
    expect(socket.frames("takeover")).toHaveLength(1);
    socket.receive({ type: "handoff", session: THREAD, handoffId: "handoff-1", reason: "Sign in to the example shop.", targetId, expiresAt: "2030-01-02T12:10:00.000Z" });
    await settle();
    await host.onContentMessage({ type: "content.handoff", handoffId: "handoff-1", outcome: "done", build: OTHER }, sender(tabId));
    expect(socket.frames("handoff.resolve")).toEqual([]);
    expect(host.overlayFor(tabId).handoff?.handoffId).toBe("handoff-1");

    // The page loads again with this build's live content script. The user's
    // take-over still stands (only setup and reads run) until they hand back
    // from this build's page: then it is driven again.
    fake.navigate(tabId, `${SITE}?step=2`);
    fake.content.delete(tabId);
    expect((await cdp("Page.enable", {}, session))?.error).toBeUndefined();
    expect((await cdp("Runtime.evaluate", { expression: "1" }, session))?.error?.message).toContain("The user is interacting with this tab");
    await host.onContentMessage({ type: "content.takeover", active: false, build: TEST_BUILD }, sender(tabId));
    expect((await cdp("Runtime.evaluate", { expression: "1" }, session))?.error).toBeUndefined();
  });
});

describe("positive protection for commands that act on a page", () => {
  const evaluated = () => fake.calls.filter((call) => call.method === "Runtime.evaluate" || call.method.startsWith("Input."));

  it("asks the page's current main document for every such command; a hello or an earlier answer authorizes nothing", async () => {
    await boot();
    const { tabId, session } = await agentTab();
    const pings: unknown[] = [];
    fake.content.set(tabId, (options) => { pings.push(options); return { build: TEST_BUILD, active: true }; });
    await host.onContentMessage({ type: "content.hello", build: TEST_BUILD }, sender(tabId));
    for (const expression of ["1", "2"]) expect((await cdp("Runtime.evaluate", { expression }, session))?.error).toBeUndefined();
    expect((await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "a" }, session))?.error).toBeUndefined();
    expect(pings).toEqual([{ frameId: 0 }, { frameId: 0 }, { frameId: 0 }]);
    // Setup and reads need no answer.
    for (const [method, params] of [["Page.enable", {}], ["Page.getFrameTree", {}], ["Accessibility.getFullAXTree", {}], ["Page.addScriptToEvaluateOnNewDocument", { source: "", worldName: "utility" }]] as const) {
      expect((await cdp(method, params, session))?.error, method).toBeUndefined();
    }
    expect(pings).toHaveLength(3);
  });

  it.each([
    ["no content script answers", null],
    ["the answer never comes", () => new Promise(() => undefined)],
    ["a stopped script answers", { build: TEST_BUILD, active: false }],
  ] as const)("refuses page commands when %s, dispatches nothing and remembers no silence", async (_label, answer) => {
    await boot();
    const { tabId, session } = await agentTab();
    fake.content.set(tabId, answer as never);
    const started = Date.now();
    const refusal = (await cdp("Runtime.evaluate", { expression: "document.title" }, session))?.error?.message;
    expect([UNPROTECTED_PAGE, TAB_GENERATION]).toContain(refusal);
    expect((await cdp("Input.insertText", { text: "fictional" }, session))?.error?.message).toBe(refusal);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(evaluated()).toEqual([]);
    // As soon as this build's live script answers, the same page is driven; nothing was cached.
    fake.content.delete(tabId);
    if (refusal === TAB_GENERATION) fake.navigate(tabId, `${SITE}?again`);
    expect((await cdp("Runtime.evaluate", { expression: "document.title" }, session))?.error).toBeUndefined();
  });

  it("waits for a page that is still loading, and drives it once its script answers", async () => {
    await boot();
    const { tabId, session } = await agentTab();
    let ready = false;
    fake.content.set(tabId, () => ready ? { build: TEST_BUILD, active: true } : null);
    setTimeout(() => { ready = true; }, 80);
    expect((await cdp("Runtime.evaluate", { expression: "document.title" }, session))?.error).toBeUndefined();
    expect(evaluated()).toHaveLength(1);
  });

  it("refuses a command whose tab loaded another page while it waited, even when the new page answers, and drives the new page only on a new command", async () => {
    await boot();
    const { tabId, session } = await agentTab();
    const pings: string[] = [];
    fake.content.set(tabId, () => {
      pings.push(fake.tabs.get(tabId)!.url);
      // The tab loads another page while the first page answers; the new page is protected too.
      if (pings.length === 1) fake.navigate(tabId, `${SITE}?next`);
      return { build: TEST_BUILD, active: true };
    });
    expect((await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: 1, y: 1 }, session))?.error?.message).toBe(PAGE_CHANGED);
    // The press meant for the first page was neither sent nor asked about again on the next one.
    expect(pings).toEqual([SITE]);
    expect(evaluated()).toEqual([]);
    // A command sent for the new page drives it.
    expect((await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: 1, y: 1 }, session))?.error).toBeUndefined();
    expect(pings).toEqual([SITE, `${SITE}?next`]);
    expect(evaluated()).toHaveLength(1);
  });

  it("refuses a command whose tab started loading another page before its first question, and a late hello authorizes nothing", async () => {
    await boot();
    const { tabId, session } = await agentTab();
    const get = fake.chrome.tabs.get;
    vi.spyOn(fake.chrome.tabs, "get").mockImplementationOnce(async (id: number) => {
      fake.navigate(tabId, `${SITE}?next`);
      return await get(id);
    });
    expect((await cdp("Runtime.evaluate", { expression: "document.title" }, session))?.error?.message).toBe(PAGE_CHANGED);
    fake.content.set(tabId, null);
    await host.onContentMessage({ type: "content.hello", build: TEST_BUILD }, sender(tabId));
    expect((await cdp("Runtime.evaluate", { expression: "document.title" }, session))?.error?.message).toBe(UNPROTECTED_PAGE);
    expect(evaluated()).toEqual([]);
  });

  it("navigates only the blank tab a navigation was sent for: never a page that replaced it, web or blank", async () => {
    await boot();
    const { tabId, session } = await agentTab("about:blank");
    const navigations = () => fake.calls.filter((call) => call.method === "Page.navigate");
    // A new blank tab: its first navigation needs no protection.
    expect((await cdp("Page.navigate", { url: SITE }, session))?.error).toBeUndefined();
    expect(navigations()).toHaveLength(1);
    const get = fake.chrome.tabs.get;
    for (const replacement of ["https://bank.example/", "about:blank"]) {
      // The tab loaded another page while the navigation waited: it is not carried over to that page.
      fake.navigate(tabId, "about:blank");
      vi.spyOn(fake.chrome.tabs, "get").mockImplementationOnce(async (id: number) => {
        fake.navigate(tabId, replacement);
        return await get(id);
      });
      expect((await cdp("Page.navigate", { url: SITE }, session))?.error?.message, replacement).toBe(PAGE_CHANGED);
      expect(navigations()).toHaveLength(1);
    }
    // Sent again for the tab as it is now, it runs.
    expect((await cdp("Page.navigate", { url: SITE }, session))?.error).toBeUndefined();
    expect(navigations()).toHaveLength(2);
  });

  it.each(["data:text/html,<p>notes</p>", "file:///fixtures/notes.html", "chrome-error://chromewebdata/"])(
    "neither navigates nor drives a page that may hold the user's content without being a web page (%s)", async (url) => {
      await boot();
      const { tabId, session } = await agentTab(url);
      fake.tabs.get(tabId)!.url = url;
      for (const [method, params] of [["Page.navigate", { url: SITE }], ["Page.reload", {}], ["Runtime.evaluate", { expression: "1" }]] as const) {
        expect((await cdp(method, params, session))?.error?.message, method).toBe(NOT_A_WEB_PAGE);
      }
      expect(fake.calls.filter((call) => call.method !== "Target.setAutoAttach")).toEqual([]);
    });

  it("navigates a blank tab without protection, but never runs page script, input or dialogs there", async () => {
    await boot();
    const { tabId, session } = await agentTab("about:blank");
    for (const [method, params] of [["Page.enable", {}], ["Runtime.enable", {}], ["Page.addScriptToEvaluateOnNewDocument", { source: "", worldName: "utility" }], ["Page.navigate", { url: SITE }]] as const) {
      expect((await cdp(method, params, session))?.error, method).toBeUndefined();
    }
    fake.tabs.get(tabId)!.url = "about:blank";
    for (const [method, params] of [
      ["Runtime.evaluate", { expression: "location.href = 'https://shop.example/'" }],
      ["Runtime.callFunctionOn", { functionDeclaration: "function () {}" }],
      ["Input.dispatchMouseEvent", { type: "mousePressed", x: 1, y: 1 }],
      ["Page.addScriptToEvaluateOnNewDocument", { source: "document.title = 'x'" }],
      ["DOM.setAttributeValue", { nodeId: 1, name: "value", value: "x" }],
      ["Page.handleJavaScriptDialog", { accept: true }],
    ] as const) {
      expect((await cdp(method, params, session))?.error?.message, method).toBe(NOT_A_WEB_PAGE);
    }
    expect(evaluated()).toEqual([]);
  });

  it("asks a web page's protection before navigating it", async () => {
    await boot();
    const { tabId, session } = await agentTab();
    fake.content.set(tabId, null);
    expect((await cdp("Page.navigate", { url: `${SITE}?elsewhere` }, session))?.error?.message).toBe(UNPROTECTED_PAGE);
    expect(fake.calls.some((call) => call.method === "Page.navigate")).toBe(false);
    fake.content.delete(tabId);
    expect((await cdp("Page.navigate", { url: `${SITE}?elsewhere` }, session))?.error).toBeUndefined();
  });

  it("refuses a command whose page changed while it waited to attach", async () => {
    await boot();
    const { tabId, session } = await agentTab();
    await cdp("Page.enable", {}, session);
    fake.attached.delete(tabId);
    fake.events.debuggerDetach.emit({ tabId }, "canceled_by_user");
    await settle();
    const attach = fake.chrome.debugger.attach;
    vi.spyOn(fake.chrome.debugger, "attach").mockImplementationOnce(async (target) => {
      fake.navigate(tabId, `${SITE}?during-attach`);
      await attach(target);
    });
    expect((await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: 1, y: 1 }, session))?.error?.message).toBe(PAGE_CHANGED);
    expect(evaluated()).toEqual([]);
  });
});

describe("the user's own input while an agent command waits", () => {
  /** Hold the page's answer until the test releases it. */
  function holdAnswer(tabId: number): () => void {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    fake.content.set(tabId, async () => { await held; return { build: TEST_BUILD, active: true }; });
    return release;
  }
  const inputs = () => fake.calls.filter((call) => call.method.startsWith("Input."));

  it("counts as the user's take-over until the command is dispatched, and the command is then refused", async () => {
    await boot();
    const { tabId, session, targetId } = await agentTab();
    await new Promise((resolve) => setTimeout(resolve, 450));
    const release = holdAnswer(tabId);
    const id = nextId++;
    socket.receive({ type: "cdp", session: THREAD, message: { id, method: "Input.dispatchMouseEvent", params: { type: "mousePressed", x: 1, y: 1 }, sessionId: session } });
    await settle();
    await host.onContentMessage({ type: "content.user-input", kind: "pointerdown", build: TEST_BUILD }, sender(tabId));
    expect(socket.frames("takeover")).toEqual([{ type: "takeover", session: THREAD, targetId, active: true }]);
    release();
    expect((await answer(id))?.error?.message).toContain("The user is interacting with this tab");
    expect(inputs()).toEqual([]);

    // Handed back: the agent drives again.
    fake.content.delete(tabId);
    await host.onContentMessage({ type: "content.takeover", active: false, build: TEST_BUILD }, sender(tabId));
    expect((await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: 1, y: 1 }, session))?.error).toBeUndefined();
    expect(inputs()).toHaveLength(1);
  });

  it("refuses navigation the user took over from while it waited", async () => {
    await boot();
    const { tabId, session } = await agentTab();
    const release = holdAnswer(tabId);
    const id = nextId++;
    socket.receive({ type: "cdp", session: THREAD, message: { id, method: "Page.reload", params: {}, sessionId: session } });
    await settle();
    await host.onContentMessage({ type: "content.takeover", active: true, build: TEST_BUILD }, sender(tabId));
    release();
    expect((await answer(id))?.error?.message).toContain("The user is interacting with this tab");
    expect(fake.calls.some((call) => call.method === "Page.reload")).toBe(false);
  });

  /** Send a command and let it reach its held question to the page. */
  async function held(method: string, params: Record<string, unknown>, session: string): Promise<number> {
    const id = nextId++;
    socket.receive({ type: "cdp", session: THREAD, message: { id, method, params, sessionId: session } });
    await settle();
    return id;
  }
  const takeOver = (tabId: number, active: boolean) => host.onContentMessage({ type: "content.takeover", active, build: TEST_BUILD }, sender(tabId));
  const sent = (method: string) => fake.calls.filter((call) => call.method === method);

  it.each([
    ["Input.dispatchMouseEvent", { type: "mousePressed", x: 1, y: 1, button: "left", clickCount: 1 }],
    ["Input.insertText", { text: "fictional" }],
    ["DOM.setFileInputFiles", { files: ["/fixtures/example.txt"], nodeId: 1 }],
    ["Page.handleJavaScriptDialog", { accept: true }],
    ["Page.navigate", { url: `${SITE}?elsewhere` }],
    ["DOM.setAttributeValue", { nodeId: 1, name: "value", value: "fictional" }],
    ["Runtime.evaluate", { expression: "document.forms[0].submit()" }],
  ] as const)("refuses %s accepted before a take-over the user already handed back, and runs it when sent again", async (method, params) => {
    await boot();
    const { tabId, session } = await agentTab();
    const release = holdAnswer(tabId);
    const id = await held(method, params, session);
    await takeOver(tabId, true);
    await takeOver(tabId, false);
    release();
    expect((await answer(id))?.error?.message).toBe(USER_TOOK_OVER);
    expect(sent(method)).toEqual([]);
    // Decided again after the hand-back, it runs.
    fake.content.delete(tabId);
    expect((await cdp(method, params, session))?.error).toBeUndefined();
    expect(sent(method)).toHaveLength(1);
  });

  it.each([
    ["DOM.setFileInputFiles", { files: ["/fixtures/example.txt"], nodeId: 1 }],
    ["Page.handleJavaScriptDialog", { accept: false }],
    ["Input.dispatchKeyEvent", { type: "keyDown", key: "Enter" }],
    ["Runtime.evaluate", { expression: "document.title" }],
  ] as const)("refuses %s while the user drives the tab, whether they took over before or after it arrived", async (method, params) => {
    await boot();
    const { tabId, session } = await agentTab();
    const release = holdAnswer(tabId);
    const id = await held(method, params, session);
    await takeOver(tabId, true);
    release();
    expect((await answer(id))?.error?.message).toContain("The user is interacting with this tab");
    fake.content.delete(tabId);
    expect((await cdp(method, params, session))?.error?.message).toContain("The user is interacting with this tab");
    expect(sent(method)).toEqual([]);
  });

  it("only sets up and reads a page the user drives: page script waits like input, and runs again after the hand-back", async () => {
    await boot();
    const { tabId, session } = await agentTab();
    await takeOver(tabId, true);
    for (const [method, params] of [["Page.enable", {}], ["DOM.getDocument", {}], ["Accessibility.getFullAXTree", {}], ["Page.captureScreenshot", {}]] as const) {
      expect((await cdp(method, params, session))?.error, method).toBeUndefined();
    }
    const refused = [
      ["Runtime.evaluate", { expression: "document.title" }],
      ["Runtime.callFunctionOn", { functionDeclaration: "function () { return this.value; }", objectId: "1" }],
      ["DOM.setAttributeValue", { nodeId: 1, name: "value", value: "x" }],
      ["DOM.focus", { nodeId: 1 }],
      ["Emulation.setScriptExecutionDisabled", { value: true }],
    ] as const;
    for (const [method, params] of refused) {
      expect((await cdp(method, params, session))?.error?.message, method).toContain("The user is interacting with this tab");
      expect(sent(method)).toEqual([]);
    }
    await takeOver(tabId, false);
    for (const [method, params] of refused) expect((await cdp(method, params, session))?.error, method).toBeUndefined();
  });

  it("never answers a dialog that blocks the page: its script cannot answer, so the user does", async () => {
    await boot();
    const { tabId, session } = await agentTab();
    // While alert() or confirm() blocks the page, its content script cannot answer either.
    fake.content.set(tabId, () => new Promise(() => undefined));
    expect((await cdp("Page.handleJavaScriptDialog", { accept: true }, session))?.error?.message).toBe(UNPROTECTED_PAGE);
    expect(sent("Page.handleJavaScriptDialog")).toEqual([]);
  });

  it.each([
    ["dragged out of its group", async (tabId: number) => { fake.drag(tabId, -1); }],
    ["dragged out and back again", async (tabId: number) => {
      const group = fake.tabs.get(tabId)!.groupId;
      fake.drag(tabId, -1);
      await settle();
      fake.drag(tabId, group);
    }],
  ])("refuses input for a tab %s while the command waited", async (_label, revoke) => {
    await boot();
    const { tabId, session } = await agentTab();
    const second = await fake.userOpens("https://shop.example/other");
    await fake.chrome.tabs.group({ groupId: fake.tabs.get(tabId)!.groupId, tabIds: [second] });
    await settle();
    const release = holdAnswer(tabId);
    const id = nextId++;
    socket.receive({ type: "cdp", session: THREAD, message: { id, method: "Input.insertText", params: { text: "fictional" }, sessionId: session } });
    await settle();
    await revoke(tabId);
    await settle();
    // Given back, the tab is a new grant: the command accepted under the old one does not run.
    if (fake.tabs.get(tabId)!.groupId !== -1) expect(host.snapshot().tabs.find((tab) => tab.tabId === tabId)?.origin).toBe("user");
    release();
    const error = (await answer(id))?.error?.message;
    expect([`No tab found for sessionId: ${session}`, "That tab is no longer in this conversation's group."]).toContain(error);
    expect(inputs()).toEqual([]);
  });
});

describe("a relay connection that ends while a command waits", () => {
  function holdAnswer(tabId: number): () => void {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    fake.content.set(tabId, async () => { await held; return { build: TEST_BUILD, active: true }; });
    return release;
  }
  const inputs = () => fake.calls.filter((call) => call.method.startsWith("Input."));
  /** The console comes back: a new connection, welcomed. */
  async function reconnect(): Promise<FakeSocket> {
    await host.connection.ensure();
    const next = FakeSocket.last;
    next.open();
    next.receive({ type: "welcome", protocol: 1, heartbeatMs: 20_000, features: ["share"] });
    await settle();
    return next;
  }
  const answers = (target: FakeSocket, id: number) => target.cdp().filter((message) => message.id === id);

  it.each([
    ["while it is away", false],
    ["after it came back", true],
  ])("neither attaches, runs nor answers a command of the old connection %s, and runs the new connection's commands", async (_label, back) => {
    await boot();
    const { tabId, session } = await agentTab();
    const first = socket;
    const release = holdAnswer(tabId);
    const id = nextId++;
    first.receive({ type: "cdp", session: THREAD, message: { id, method: "Input.dispatchMouseEvent", params: { type: "mousePressed", x: 1, y: 1 }, sessionId: session }  });
    await settle();
    first.serverClose(1006);
    await settle();
    expect(host.connection.connected).toBe(false);
    const next = back ? await reconnect() : undefined;
    release();
    await settle(30);
    expect(inputs()).toEqual([]);
    expect(fake.attached.has(tabId)).toBe(false);
    expect(answers(first, id)).toEqual([]);
    if (next === undefined) return;
    expect(answers(next, id)).toEqual([]);
    // The new connection's own command runs and is answered there.
    fake.content.delete(tabId);
    socket = next;
    expect((await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: 1, y: 1 }, session))?.error).toBeUndefined();
    expect(inputs()).toHaveLength(1);
  });

  it("lets go of a debugger that attached for a connection that ended meanwhile, and replays nothing", async () => {
    await boot();
    const { tabId, session } = await agentTab();
    await cdp("Emulation.setDeviceMetricsOverride", { width: 800, height: 600, deviceScaleFactor: 1, mobile: false }, session);
    fake.attached.delete(tabId);
    fake.events.debuggerDetach.emit({ tabId }, "canceled_by_user");
    await settle();
    const before = fake.calls.length;
    const attach = fake.chrome.debugger.attach;
    vi.spyOn(fake.chrome.debugger, "attach").mockImplementationOnce(async (target) => {
      socket.serverClose(1006);
      await attach(target);
    });
    const id = nextId++;
    socket.receive({ type: "cdp", session: THREAD, message: { id, method: "Page.enable", params: {}, sessionId: session } });
    await settle(30);
    expect(fake.attached.has(tabId)).toBe(false);
    expect(fake.calls.slice(before)).toEqual([]);
    expect(answers(socket, id)).toEqual([]);
  });

  it("does not answer a later connection with what an earlier one asked for", async () => {
    await boot();
    const { session } = await agentTab();
    await cdp("Page.enable", {}, session);
    let finish!: (value: unknown) => void;
    fake.onCommand((call) => call.method === "Page.getLayoutMetrics" ? new Promise((resolve) => { finish = resolve; }) : {});
    const first = socket;
    const id = nextId++;
    first.receive({ type: "cdp", session: THREAD, message: { id, method: "Page.getLayoutMetrics", params: {}, sessionId: session } });
    await settle();
    first.serverClose(1006);
    await settle();
    const next = await reconnect();
    // The relay that came back may reuse the same id for its own command.
    finish({ cssLayoutViewport: { clientWidth: 1, clientHeight: 1 } });
    await settle();
    expect(answers(first, id)).toEqual([]);
    expect(answers(next, id)).toEqual([]);
  });

  it("tells a later connection neither that an earlier one's conversation opened nor what Chrome granted", async () => {
    await boot();
    const first = socket;
    let granted!: () => void;
    const getAll = fake.chrome.permissions.getAll;
    vi.spyOn(fake.chrome.permissions, "getAll").mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => { granted = resolve; });
      return await getAll();
    });
    let saved!: () => void;
    const set = fake.chrome.storage.local.set;
    vi.spyOn(fake.chrome.storage.local, "set").mockImplementationOnce(async (items) => {
      await new Promise<void>((resolve) => { saved = resolve; });
      await set(items);
    });
    first.receive({ type: "probe", requestId: "probe-1" });
    first.receive({ type: "session.open", session: THREAD, group: { title: "mono · Example generation" } });
    await settle();
    first.serverClose(1006);
    await settle();
    const next = await reconnect();
    granted();
    saved();
    await settle(20);
    for (const target of [first, next]) {
      expect(target.frames("probe.result")).toEqual([]);
      expect(target.frames("session.opened")).toEqual([]);
    }
    // Asked again over the new connection, both are answered there.
    next.receive({ type: "probe", requestId: "probe-2" });
    next.receive({ type: "session.open", session: THREAD, group: { title: "mono · Example generation" } });
    await settle(20);
    expect(next.frames("probe.result")).toMatchObject([{ requestId: "probe-2" }]);
    expect(next.frames("session.opened")).toEqual([{ type: "session.opened", session: THREAD }]);
  });

  it("opens no tab for a connection that ended while the worker checked its files", async () => {
    await boot();
    socket.receive({ type: "session.open", session: THREAD, group: { title: "mono · Example generation" } });
    await settle();
    let readBack!: () => void;
    fake.worker.read = async (url) => { await new Promise<void>((resolve) => { readBack = resolve; }); return fake.folder.get(url); };
    later();
    const first = socket;
    const id = nextId++;
    const tabs = fake.tabs.size;
    first.receive({ type: "cdp", session: THREAD, message: { id, method: "Target.createTarget", params: { url: SITE } } });
    await settle();
    first.serverClose(1006);
    await settle();
    readBack();
    await settle(20);
    expect(fake.tabs.size).toBe(tabs);
    expect(answers(first, id)).toEqual([]);
  });
});

describe("the options page", () => {
  it("hears this build and whether its files are in place", async () => {
    await boot();
    const reply = await new Promise((resolve) => {
      fake.events.message.emit({ type: "options.status", build: TEST_BUILD }, { id: "fake-extension-id", url: `${EXTENSION_ROOT}options.html` }, resolve);
    });
    expect(reply).toMatchObject({ build: TEST_BUILD, intact: true, status: "connected" });
    fake.folder.clear();
    later();
    const stale = await new Promise((resolve) => {
      fake.events.message.emit({ type: "options.status", build: TEST_BUILD }, { id: "fake-extension-id", url: `${EXTENSION_ROOT}options.html` }, resolve);
    });
    expect(stale).toMatchObject({ build: TEST_BUILD, intact: false });
  });
});
