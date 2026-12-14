import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ExtensionHost as ExtensionHostType } from "../host.js";
import { createChromeFake, FakeSocket, TEST_BUILD } from "./chrome-fake.js";

type Fake = ReturnType<typeof createChromeFake>;

const THREAD = "thread-example";
const settle = async (rounds = 6): Promise<void> => {
  for (let round = 0; round < rounds; round += 1) await new Promise((resolve) => setTimeout(resolve, 2));
};

let fake: Fake;
let host: ExtensionHostType;
let socket: FakeSocket;
let nextId = 1;

async function boot(options: { debuggerIdleMs?: number; build?: string; prepare?: (fake: Fake) => void | Promise<void>; keep?: Fake } = {}): Promise<void> {
  FakeSocket.instances.length = 0;
  fake = options.keep ?? createChromeFake();
  await options.prepare?.(fake);
  vi.stubGlobal("chrome", fake.chrome);
  const { ExtensionHost } = await import("../host.js");
  const { registerListeners } = await import("../listeners.js");
  host = new ExtensionHost({
    version: "0.0.0-test", WebSocketImpl: FakeSocket as never, ...fake.workerOptions(), ...(options.debuggerIdleMs === undefined ? {} : { debuggerIdleMs: options.debuggerIdleMs }),
    ...(options.build === undefined ? {} : { build: options.build }),
  });
  registerListeners(host);
  await host.ready;
  await settle();
  socket = FakeSocket.last;
  socket.open();
  socket.receive({ type: "welcome", protocol: 1, heartbeatMs: 20_000 });
  await settle();
}

/** Send one CDP command from the relay and return the extension's answer. */
async function cdp(method: string, params: Record<string, unknown> = {}, sessionId?: string) {
  const id = nextId++;
  socket.receive({ type: "cdp", session: THREAD, message: { id, method, params, ...(sessionId === undefined ? {} : { sessionId }) } });
  await settle(10);
  return socket.cdp().find((message) => message.id === id);
}

async function openSession(group: { title: string; color?: string } = { title: "mono · Example plans" }): Promise<void> {
  socket.receive({ type: "session.open", session: THREAD, group });
  await settle();
  await cdp("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
}

const attachedEvents = () => socket.cdp().filter((message) => message.method === "Target.attachedToTarget" && message.sessionId === undefined);

beforeEach(() => { nextId = 1; });
afterEach(async () => {
  host?.connection.stop();
  await settle(10);
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("relay connection", () => {
  it("says hello with protocol 1 and the extension version, then answers session.open", async () => {
    await boot();
    expect(socket.url).toBe("ws://localhost:5050/api/v1/browser/extension");
    expect(socket.frames("hello")).toEqual([{ type: "hello", protocol: 1, extension: { version: "0.0.0-test", platform: "mac", features: ["focus", "probe", "share"], build: TEST_BUILD, layout: "flat" } }]);
    socket.receive({ type: "session.open", session: THREAD, group: { title: "mono · Example plans" } });
    await settle();
    expect(socket.frames("session.opened")).toEqual([{ type: "session.opened", session: THREAD }]);
  });

  it("reports the compiled build fingerprint in hello, and only a well-formed one", async () => {
    const build = "89abcdef01234567".repeat(4);
    await boot({ build });
    expect(socket.frames("hello")).toEqual([{ type: "hello", protocol: 1, extension: { version: "0.0.0-test", platform: "mac", features: ["focus", "probe", "share"], build, layout: "flat" } }]);
    host.connection.stop();
    vi.unstubAllGlobals();
    vi.resetModules();
    // Without a fingerprint, no layout either: a layout never stands alone.
    await boot({ build: "unbuilt" });
    expect(socket.frames("hello")).toEqual([{ type: "hello", protocol: 1, extension: { version: "0.0.0-test", platform: "mac", features: ["focus", "probe", "share"] } }]);
  });

  it.each([
    ["its build's own directory in a stable folder", `b/${TEST_BUILD}/background.js`, { layout: "versioned" }],
    ["the top of a build folder", "background.js", { layout: "flat" }],
    ["another build's directory (its own URL is not its own exact one)", `b/${"0123456789abcdef".repeat(4)}/background.js`, {}],
    ["a URL with a query", "background.js?x=1", {}],
  ])("names its layout in hello from its own script URL only: %s", async (_label, script, expected) => {
    await boot({ prepare: (fake) => { fake.worker.scriptUrl = `chrome-extension://fake-extension-id/${script}`; } });
    const [hello] = socket.frames("hello") as Array<{ extension: Record<string, unknown> }>;
    expect(hello!.extension).toEqual({ version: "0.0.0-test", platform: "mac", features: ["focus", "probe", "share"], build: TEST_BUILD, ...expected });
    // Never a path or a URL.
    expect(JSON.stringify(hello)).not.toContain("chrome-extension://");
  });

  it("answers the console's connection test from chrome.permissions alone, opening no tab and attaching nothing", async () => {
    await boot();
    socket.receive({ type: "probe", requestId: "probe-1" });
    await settle();
    expect(socket.frames("probe.result")).toEqual([{
      type: "probe.result", requestId: "probe-1",
      permissions: ["alarms", "debugger", "scripting", "sidePanel", "storage", "tabGroups", "tabs"], hostAccess: "all",
    }]);
    // The user limited the extension's site access in Chrome.
    fake.granted.origins.splice(0, 1, "https://shop.example/*");
    socket.receive({ type: "probe", requestId: "probe-2" });
    await settle();
    expect(socket.frames("probe.result").at(-1)).toMatchObject({ requestId: "probe-2", hostAccess: "some" });
    fake.granted.origins.length = 0;
    socket.receive({ type: "probe", requestId: "probe-3" });
    await settle();
    expect(socket.frames("probe.result").at(-1)).toMatchObject({ requestId: "probe-3", hostAccess: "none" });
    expect(fake.tabs.size).toBe(0);
    expect(fake.attached.size).toBe(0);
    expect(fake.calls).toEqual([]);
  });

  it("says it does not know, rather than reporting grants missing, when Chrome's permissions API fails", async () => {
    await boot();
    const permissions = fake.chrome.permissions as { getAll: () => Promise<unknown>; contains: (query: unknown) => Promise<boolean> };
    const { getAll, contains } = permissions;
    permissions.getAll = async () => { throw new Error("permissions unavailable"); };
    socket.receive({ type: "probe", requestId: "probe-fail-1" });
    await settle();
    // Site access is still read from contains(); the permission list is unknown.
    expect(socket.frames("probe.result").at(-1)).toEqual({ type: "probe.result", requestId: "probe-fail-1", permissions: null, hostAccess: "all" });
    permissions.contains = async () => { throw new Error("permissions unavailable"); };
    socket.receive({ type: "probe", requestId: "probe-fail-2" });
    await settle();
    expect(socket.frames("probe.result").at(-1)).toEqual({ type: "probe.result", requestId: "probe-fail-2", permissions: null, hostAccess: "unknown" });
    permissions.getAll = getAll;
    socket.receive({ type: "probe", requestId: "probe-fail-3" });
    await settle();
    expect(socket.frames("probe.result").at(-1)).toMatchObject({ requestId: "probe-fail-3", hostAccess: "unknown" });
    expect((socket.frames("probe.result").at(-1) as { permissions: string[] }).permissions).toContain("tabs");
    permissions.contains = contains;
  });

  it("connects to the console URL from the options page and reconnects when it changes", async () => {
    await boot({ prepare: (fake) => { fake.local.consoleUrl = "http://127.0.0.1:6060"; } });
    expect(socket.url).toBe("ws://127.0.0.1:6060/api/v1/browser/extension");
    await fake.chrome.storage.local.set({ consoleUrl: "http://localhost:7070" });
    await settle();
    expect(FakeSocket.last.url).toBe("ws://localhost:7070/api/v1/browser/extension");
  });

  it("pings while connected and reconnects with backoff after the console goes away (R9)", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "clearTimeout", "clearInterval"] });
    try {
      FakeSocket.instances.length = 0;
      fake = createChromeFake();
      vi.stubGlobal("chrome", fake.chrome);
      const { RelayConnection } = await import("../connection.js");
      const lost = vi.fn();
      const connection = new RelayConnection({
        consoleUrl: async () => "http://localhost:5050", version: "0.0.0-test", onFrame: () => undefined,
        onWelcome: () => undefined, onLost: lost, onState: () => undefined, WebSocketImpl: FakeSocket as never,
      });
      await connection.ensure();
      const first = FakeSocket.last;
      first.open();
      first.receive({ type: "welcome", protocol: 1, heartbeatMs: 20_000 });
      await vi.advanceTimersByTimeAsync(45_000);
      expect(first.frames("ping")).toHaveLength(3);
      first.serverClose(1006);
      expect(lost).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(FakeSocket.instances).toHaveLength(2);
      // A protocol mismatch stops retrying until something changes.
      FakeSocket.last.open();
      FakeSocket.last.serverClose(4426);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(FakeSocket.instances).toHaveLength(2);
      expect(connection.current.detail).toContain("different protocol versions");
      connection.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("tab groups and ownership", () => {
  it("opens an agent's tab in the conversation's group, announcing it before answering createTarget", async () => {
    await boot();
    await openSession();
    const answer = await cdp("Target.createTarget", { url: "http://localhost:5173/plans" });
    const [group] = [...fake.groups.values()];
    expect(group).toMatchObject({ title: "mono · Example plans", color: "blue" });
    const tab = [...fake.tabs.values()].find((item) => item.groupId === group!.id)!;
    expect(answer?.result).toEqual({ targetId: `target-${String(tab.id)}` });
    const announce = attachedEvents().at(-1)!;
    expect(socket.cdp().indexOf(announce)).toBeLessThan(socket.cdp().indexOf(answer!));
    expect(announce.params).toMatchObject({ sessionId: `tab-${String(tab.id)}`, tabOrigin: "agent", waitingForDebugger: false, targetInfo: { targetId: `target-${String(tab.id)}`, type: "page" } });
    // D8: announcing a tab does not attach the debugger.
    expect(fake.attached.size).toBe(0);
  });

  it("uses the project colour the console names, else the first colour no other group uses (D3)", async () => {
    await boot({ prepare: async (fake) => {
      const other = await fake.userOpens("https://example.com/");
      await fake.chrome.tabs.group({ tabIds: [other] });
      await fake.chrome.tabGroups.update([...fake.groups.keys()][0]!, { color: "blue", title: "Reading" });
    } });
    await openSession();
    await cdp("Target.createTarget", { url: "about:blank" });
    expect([...fake.groups.values()].find((group) => group.title === "mono · Example plans")?.color).toBe("green");

    socket.receive({ type: "session.open", session: "thread-purple", group: { title: "mono · Purple project", color: "purple" } });
    await settle();
    socket.receive({ type: "cdp", session: "thread-purple", message: { id: 900, method: "Target.createTarget", params: { url: "about:blank" } } });
    await settle(10);
    expect([...fake.groups.values()].find((group) => group.title === "mono · Purple project")?.color).toBe("purple");
  });

  it("shares a tab the user drags in (tabOrigin user, no debugger), and releases it when dragged out", async () => {
    await boot();
    await openSession();
    await cdp("Target.createTarget", { url: "http://localhost:5173/plans" });
    const groupId = [...fake.groups.keys()][0]!;
    const shared = await fake.userOpens("http://localhost:5173/settings", "Settings");
    await new Promise((resolve) => setTimeout(resolve, 1_050));
    fake.drag(shared, groupId);
    await settle();
    expect(attachedEvents().at(-1)?.params).toMatchObject({ sessionId: `tab-${String(shared)}`, tabOrigin: "user" });
    expect((attachedEvents().at(-1)?.params?.targetInfo as Record<string, unknown>).openerId).toBeUndefined();
    expect(fake.attached.has(shared)).toBe(false);
    fake.drag(shared, -1);
    await settle();
    expect(socket.cdp().at(-1)).toEqual({ method: "Target.detachedFromTarget", params: { sessionId: `tab-${String(shared)}`, targetId: `target-${String(shared)}` } });
    expect(host.snapshot().tabs.map((tab) => tab.tabId)).not.toContain(shared);
  });

  it("treats a tab Chrome groups as the agent page opens it as the agent's popup", async () => {
    await boot();
    await openSession();
    await cdp("Target.createTarget", { url: "http://localhost:5173/plans" });
    const [opener] = [...fake.tabs.values()];
    const popup = await fake.chrome.tabs.create({ url: "http://localhost:5173/help", openerTabId: opener!.id });
    fake.drag(popup.id, opener!.groupId);
    await settle();
    expect(attachedEvents().at(-1)?.params).toMatchObject({ sessionId: `tab-${String(popup.id)}`, tabOrigin: "agent", targetInfo: { openerId: `target-${String(opener!.id)}` } });
  });

  it("ends the session when the user closes the group", async () => {
    await boot();
    await openSession();
    await cdp("Target.createTarget", { url: "about:blank" });
    const [tab] = [...fake.tabs.values()];
    await fake.chrome.tabs.remove(tab!.id);
    await settle();
    expect(socket.frames("session.closed")).toEqual([{ type: "session.closed", session: THREAD, reason: "The user closed the conversation's tab group." }]);
  });

  it("greys an archived conversation's group and keeps its tabs (D2)", async () => {
    await boot();
    await openSession();
    await cdp("Target.createTarget", { url: "http://localhost:5173/plans" });
    await cdp("Runtime.evaluate", { expression: "1" }, `tab-${String([...fake.tabs.keys()][0]!)}`);
    socket.receive({ type: "session.ended", session: THREAD, reason: "archived" });
    await settle();
    const [group] = [...fake.groups.values()];
    expect(group?.color).toBe("grey");
    expect(fake.tabs.size).toBe(1);
    expect(fake.attached.size).toBe(0);
    expect(host.snapshot()).toEqual({ sessions: [], tabs: [], panels: [] });
  });

  it("greys groups while the console is away and restores their colour on reconnect", async () => {
    await boot();
    await openSession();
    await cdp("Target.createTarget", { url: "about:blank" });
    socket.serverClose(1006);
    await settle();
    expect([...fake.groups.values()][0]?.color).toBe("grey");
    await host.connection.ensure();
    FakeSocket.last.open();
    FakeSocket.last.receive({ type: "welcome", protocol: 1, heartbeatMs: 20_000 });
    await settle();
    expect([...fake.groups.values()][0]?.color).toBe("blue");
  });

  it("preserves known origin on worker restart, but never guesses between two owners with the same title", async () => {
    await boot();
    await openSession();
    await cdp("Target.createTarget", { url: "https://example.org/" });
    host.connection.stop();
    await boot({ keep: fake });
    expect(host.snapshot().tabs).toMatchObject([{ origin: "agent" }]);
    host.connection.stop();
    const sessions = fake.local.sessions as Record<string, unknown>;
    sessions["thread-other"] = sessions[THREAD];
    fake.restart();
    for (const key of Object.keys(fake.session)) delete fake.session[key];
    await boot({ keep: fake });
    expect(host.snapshot().tabs).toEqual([]);
    expect(host.snapshot().sessions.every((item) => item.groupId === null)).toBe(true);
  });

  it("re-associates a conversation with its group after Chrome restarts, by title", async () => {
    await boot();
    await openSession();
    await cdp("Target.createTarget", { url: "http://localhost:5173/plans" });
    host.connection.stop();
    fake.restart();
    vi.resetModules();
    for (const key of Object.keys(fake.session)) delete fake.session[key];
    await boot({ keep: fake });
    const [group] = [...fake.groups.values()];
    expect(host.snapshot().sessions).toEqual([{ thread: THREAD, groupId: group!.id, color: "blue", title: "mono · Example plans" }]);
    expect(host.snapshot().tabs).toEqual([expect.objectContaining({ thread: THREAD, origin: "user" })]);
  });
});

describe("CDP on tab sessions", () => {
  it("answers Target.getTargetInfo itself, attaches on the first real command, forwards child sessions", async () => {
    await boot();
    await openSession();
    await cdp("Target.createTarget", { url: "http://localhost:5173/plans" });
    const tabId = [...fake.tabs.keys()][0]!;
    const session = `tab-${String(tabId)}`;
    const info = await cdp("Target.getTargetInfo", {}, session);
    expect(info?.result?.targetInfo).toMatchObject({ targetId: `target-${String(tabId)}`, type: "page", url: "http://localhost:5173/plans" });
    expect(fake.attached.size).toBe(0);
    fake.onCommand((call) => call.method === "Runtime.evaluate" ? { result: { type: "number", value: 1 } } : {});
    const evaluated = await cdp("Runtime.evaluate", { expression: "1" }, session);
    expect(evaluated).toEqual({ id: evaluated?.id, result: { result: { type: "number", value: 1 } }, sessionId: session });
    expect(fake.attached.has(tabId)).toBe(true);
    // A child target (an iframe) keeps its own session id.
    fake.events.debuggerEvent.emit({ tabId }, "Target.attachedToTarget", { sessionId: "child-1", targetInfo: { targetId: "frame-1", type: "iframe" } });
    await settle();
    expect(socket.cdp().at(-1)).toMatchObject({ method: "Target.attachedToTarget", sessionId: session, params: { sessionId: "child-1" } });
    await cdp("Runtime.enable", {}, "child-1");
    expect(fake.calls.at(-1)).toEqual({ tabId, sessionId: "child-1", method: "Runtime.enable", params: {} });
  });

  it("passes chrome.debugger's CDP errors through and refuses browser-level methods", async () => {
    await boot();
    await openSession();
    await cdp("Target.createTarget", { url: "http://localhost:5173/plans" });
    const session = `tab-${String([...fake.tabs.keys()][0]!)}`;
    fake.onCommand(() => { throw new Error(JSON.stringify({ code: -32000, message: "Cannot find context with specified id" })); });
    expect((await cdp("Runtime.evaluate", { expression: "1", contextId: 9 }, session))?.error).toEqual({ code: -32000, message: "Cannot find context with specified id" });
    expect((await cdp("Target.getTargets"))?.error?.message).toContain("not available from mono-agent for Chrome");
    expect((await cdp("Runtime.evaluate", {}, "tab-404"))?.error?.message).toBe("No tab found for sessionId: tab-404");
  });

  it("detaches an idle debugger (D8) and re-attaches on the next command, replaying the agent's enables first (R2)", async () => {
    await boot({ debuggerIdleMs: 80 });
    await openSession();
    await cdp("Target.createTarget", { url: "http://localhost:5173/plans" });
    const tabId = [...fake.tabs.keys()][0]!;
    const session = `tab-${String(tabId)}`;
    await cdp("Page.enable", {}, session);
    await cdp("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, session);
    expect(fake.attached.has(tabId)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(fake.attached.has(tabId)).toBe(false);
    fake.calls.length = 0;
    await cdp("Runtime.evaluate", { expression: "document.title" }, session);
    expect(fake.calls.map((call) => call.method)).toEqual(["Page.enable", "Target.setAutoAttach", "Runtime.evaluate"]);
  });

  describe("viewport overrides across re-attachment", () => {
    const SET = "Emulation.setDeviceMetricsOverride";
    const CLEAR = "Emulation.clearDeviceMetricsOverride";
    const phone = { width: 390, height: 844, deviceScaleFactor: 0, mobile: false };
    const tablet = { width: 768, height: 1024, deviceScaleFactor: 0, mobile: false };

    async function tabSession(): Promise<{ tabId: number; session: string }> {
      await boot();
      await openSession();
      await cdp("Target.createTarget", { url: "http://localhost:5173/plans" });
      const tabId = [...fake.tabs.keys()][0]!;
      return { tabId, session: `tab-${String(tabId)}` };
    }

    /** The relay goes away (every debugger detaches) and comes back; the next command re-attaches. */
    async function reconnect(): Promise<void> {
      socket.serverClose(1006);
      await settle();
      await host.connection.ensure();
      socket = FakeSocket.last;
      socket.open();
      socket.receive({ type: "welcome", protocol: 1, heartbeatMs: 20_000 });
      await settle();
      await openSession();
      fake.calls.length = 0;
    }

    const replayed = (tabId: number, before: string) => {
      const index = fake.calls.findIndex((call) => call.tabId === tabId && call.method === before);
      expect(index, `${before} was sent to tab ${String(tabId)}`).toBeGreaterThanOrEqual(0);
      return fake.calls.slice(0, index).filter((call) => call.tabId === tabId && call.sessionId === undefined);
    };

    it("does not replay a viewport the agent cleared before the relay reconnected", async () => {
      const { tabId, session } = await tabSession();
      await cdp("Page.enable", {}, session);
      expect((await cdp(SET, phone, session))?.error).toBeUndefined();
      expect((await cdp(CLEAR, {}, session))?.error).toBeUndefined();
      await reconnect();
      expect(fake.attached.has(tabId)).toBe(false);
      await cdp("Page.getLayoutMetrics", {}, session);
      expect(replayed(tabId, "Page.getLayoutMetrics").map((call) => call.method)).toEqual(["Page.enable"]);
    });

    it("still replays an uncleared viewport, and the latest one set after a clear", async () => {
      const { tabId, session } = await tabSession();
      await cdp(SET, phone, session);
      await reconnect();
      await cdp("Page.getLayoutMetrics", {}, session);
      expect(replayed(tabId, "Page.getLayoutMetrics")).toEqual([{ tabId, method: SET, params: phone }]);

      await cdp(CLEAR, {}, session);
      await cdp(SET, tablet, session);
      await reconnect();
      await cdp("Page.getLayoutMetrics", {}, session);
      expect(replayed(tabId, "Page.getLayoutMetrics")).toEqual([{ tabId, method: SET, params: tablet }]);
    });

    // Chromium still accepts the deprecated Page domain aliases, which act on the same override.
    it.each([
      ["Page.clearDeviceMetricsOverride", {}],
      ["Page.setDeviceMetricsOverride", tablet],
    ] as const)("forgets a viewport %s replaced, without replaying the alias itself", async (alias, params) => {
      const { tabId, session } = await tabSession();
      await cdp("Page.enable", {}, session);
      await cdp(SET, phone, session);
      expect((await cdp(alias, params, session))?.error).toBeUndefined();
      await reconnect();
      await cdp("Page.getLayoutMetrics", {}, session);
      expect(replayed(tabId, "Page.getLayoutMetrics")).toEqual([{ tabId, method: "Page.enable", params: {} }]);
    });

    it.each([
      ["Page.clearDeviceMetricsOverride", {}],
      ["Page.setDeviceMetricsOverride", tablet],
    ] as const)("keeps the viewport when %s fails or targets a child session", async (alias, params) => {
      const { tabId, session } = await tabSession();
      await cdp(SET, phone, session);
      fake.events.debuggerEvent.emit({ tabId }, "Target.attachedToTarget", { sessionId: "child-4", targetInfo: { targetId: "frame-4", type: "iframe" } });
      await settle();
      expect((await cdp(alias, params, "child-4"))?.error).toBeUndefined();
      fake.onCommand((call) => {
        if (call.method === alias) throw new Error(JSON.stringify({ code: -32601, message: "Example unsupported" }));
        return {};
      });
      expect((await cdp(alias, params, session))?.error).toEqual({ code: -32601, message: "Example unsupported" });
      fake.onCommand(() => ({}));
      await reconnect();
      await cdp("Page.getLayoutMetrics", {}, session);
      expect(replayed(tabId, "Page.getLayoutMetrics")).toEqual([{ tabId, method: SET, params: phone }]);
    });

    it("keeps the viewport when the clear fails, and ignores clears on child sessions", async () => {
      const { tabId, session } = await tabSession();
      await cdp("Page.enable", {}, session);
      await cdp(SET, phone, session);
      fake.events.debuggerEvent.emit({ tabId }, "Target.attachedToTarget", { sessionId: "child-3", targetInfo: { targetId: "frame-3", type: "iframe" } });
      await settle();
      expect((await cdp(CLEAR, {}, "child-3"))?.error).toBeUndefined();
      fake.onCommand((call) => {
        if (call.method === CLEAR) throw new Error(JSON.stringify({ code: -32000, message: "Example failure" }));
        return {};
      });
      expect((await cdp(CLEAR, {}, session))?.error).toEqual({ code: -32000, message: "Example failure" });
      fake.onCommand(() => ({}));
      await reconnect();
      await cdp("Page.getLayoutMetrics", {}, session);
      expect(replayed(tabId, "Page.getLayoutMetrics")).toEqual([
        { tabId, method: "Page.enable", params: {} },
        { tabId, method: SET, params: phone },
      ]);
    });

    it("forgets only the cleared tab's viewport", async () => {
      const { tabId, session } = await tabSession();
      await cdp("Target.createTarget", { url: "http://localhost:5173/settings" });
      const otherId = [...fake.tabs.keys()].find((id) => id !== tabId)!;
      const other = `tab-${String(otherId)}`;
      await cdp(SET, phone, session);
      await cdp(SET, tablet, other);
      await cdp(CLEAR, {}, session);
      await reconnect();
      await cdp("Page.getLayoutMetrics", {}, session);
      await cdp("Page.getLayoutMetrics", {}, other);
      expect(fake.calls.filter((call) => call.tabId === tabId).map((call) => call.method)).toEqual(["Page.getLayoutMetrics"]);
      expect(fake.calls.filter((call) => call.tabId === otherId)).toEqual([
        { tabId: otherId, method: SET, params: tablet },
        { tabId: otherId, method: "Page.getLayoutMetrics", params: {} },
      ]);
    });

    it("sends a clear that arrives during re-attachment after the replay, not between it", async () => {
      const { tabId, session } = await tabSession();
      await cdp("Page.enable", {}, session);
      await cdp(SET, phone, session);
      await reconnect();
      // Chrome answers in order, but the first replayed command is slow and a clear arrives meanwhile.
      const pending = new Map<string, () => void>();
      fake.onCommand((call) => call.method === "Page.enable" || call.method === CLEAR
        ? new Promise((resolve) => { pending.set(call.method, () => resolve({})); })
        : {});
      socket.receive({ type: "cdp", session: THREAD, message: { id: 700, method: "Page.getLayoutMetrics", params: {}, sessionId: session } });
      await settle();
      socket.receive({ type: "cdp", session: THREAD, message: { id: 701, method: CLEAR, params: {}, sessionId: session } });
      await settle();
      pending.get("Page.enable")!();
      await settle();
      pending.get(CLEAR)?.();
      await settle(10);
      expect(fake.calls.filter((call) => call.tabId === tabId).map((call) => call.method)).toEqual(["Page.enable", SET, "Page.getLayoutMetrics", CLEAR]);
      expect(socket.cdp().find((message) => message.id === 701)?.error).toBeUndefined();
      fake.onCommand(() => ({}));
      await reconnect();
      await cdp("Page.getLayoutMetrics", {}, session);
      expect(replayed(tabId, "Page.getLayoutMetrics").map((call) => call.method)).toEqual(["Page.enable"]);
    });
  });

  it("survives the user cancelling Chrome's debugging bar: child sessions end, the tab stays, the next command attaches again", async () => {
    await boot();
    await openSession();
    await cdp("Target.createTarget", { url: "http://localhost:5173/plans" });
    const tabId = [...fake.tabs.keys()][0]!;
    const session = `tab-${String(tabId)}`;
    await cdp("Page.enable", {}, session);
    fake.events.debuggerEvent.emit({ tabId }, "Target.attachedToTarget", { sessionId: "child-2", targetInfo: { targetId: "worker-1", type: "worker" } });
    await settle();
    fake.attached.delete(tabId);
    fake.events.debuggerDetach.emit({ tabId }, "canceled_by_user");
    await settle();
    expect(socket.cdp().at(-1)).toEqual({ method: "Target.detachedFromTarget", params: { sessionId: "child-2" }, sessionId: session });
    expect(host.snapshot().tabs).toEqual([expect.objectContaining({ tabId, attached: false })]);
    const again = await cdp("Runtime.evaluate", { expression: "1" }, session);
    expect(again?.error).toBeUndefined();
    expect(fake.attached.has(tabId)).toBe(true);
  });
});

describe("overlay, take-over and handoff", () => {
  const tabSender = (tabId: number) => ({ id: "fake-extension-id", tab: { id: tabId, windowId: 1 } }) as unknown as chrome.runtime.MessageSender;

  it("drives the overlay from activity, and tells the relay when the user (not the agent) takes over (D4)", async () => {
    await boot();
    await openSession();
    const created = await cdp("Target.createTarget", { url: "http://localhost:5173/plans" });
    const targetId = String(created?.result?.targetId);
    const tabId = [...fake.tabs.keys()][0]!;
    socket.receive({ type: "activity", session: THREAD, targetId, kind: "input", method: "Input.dispatchMouseEvent", x: 120, y: 48 });
    await settle();
    expect(host.overlayFor(tabId)).toMatchObject({ owned: true, color: "blue", driver: "agent", cursor: { x: 120, y: 48 } });
    expect(fake.contentMessages.at(-1)).toMatchObject({ tabId, message: { type: "worker.state", overlay: { driver: "agent" } } });

    // The agent's own synthesized click is not the user.
    let release!: () => void;
    fake.onCommand((call) => call.method === "Input.dispatchMouseEvent" ? new Promise((resolve) => { release = () => resolve({}); }) : {});
    socket.receive({ type: "cdp", session: THREAD, message: { id: 500, method: "Input.dispatchMouseEvent", params: { type: "mousePressed", x: 1, y: 1 }, sessionId: `tab-${String(tabId)}` } });
    await settle();
    await host.onContentMessage({ type: "content.user-input", kind: "pointerdown", build: TEST_BUILD }, tabSender(tabId));
    release();
    await settle();
    expect(socket.frames("takeover")).toEqual([]);

    await new Promise((resolve) => setTimeout(resolve, 450));
    await host.onContentMessage({ type: "content.user-input", kind: "pointerdown", build: TEST_BUILD }, tabSender(tabId));
    expect(socket.frames("takeover")).toEqual([{ type: "takeover", session: THREAD, targetId, active: true }]);
    expect(host.overlayFor(tabId).driver).toBe("user");
    await host.onContentMessage({ type: "content.takeover", active: false, build: TEST_BUILD }, tabSender(tabId));
    expect(socket.frames("takeover").at(-1)).toEqual({ type: "takeover", session: THREAD, targetId, active: false });
    expect(host.overlayFor(tabId).driver).not.toBe("user");
  });

  it("shows a handoff on its tab, activates it, and answers handoff.resolve from the banner (D5)", async () => {
    await boot();
    await openSession();
    const created = await cdp("Target.createTarget", { url: "http://localhost:5173/plans", background: true });
    const tabId = [...fake.tabs.keys()][0]!;
    socket.receive({ type: "handoff", session: THREAD, handoffId: "handoff-1", reason: "Sign in to the example shop.", targetId: created?.result?.targetId, expiresAt: "2030-01-02T12:10:00.000Z" });
    await settle();
    expect(fake.tabs.get(tabId)?.active).toBe(true);
    expect(host.overlayFor(tabId).handoff).toEqual({ handoffId: "handoff-1", reason: "Sign in to the example shop.", expiresAt: "2030-01-02T12:10:00.000Z" });
    await host.onContentMessage({ type: "content.handoff", handoffId: "handoff-1", outcome: "done", build: TEST_BUILD }, tabSender(tabId));
    expect(socket.frames("handoff.resolve")).toEqual([{ type: "handoff.resolve", session: THREAD, handoffId: "handoff-1", outcome: "done" }]);
    expect(host.overlayFor(tabId).handoff).toBeNull();
    // Answered in the console instead: the relay ends it and the banner goes.
    socket.receive({ type: "handoff", session: THREAD, handoffId: "handoff-2", reason: "Approve the example payment.", expiresAt: "2030-01-02T12:20:00.000Z" });
    await settle();
    expect(host.overlayFor(tabId).handoff?.handoffId).toBe("handoff-2");
    socket.receive({ type: "handoff.ended", session: THREAD, handoffId: "handoff-2", outcome: "done" });
    await settle();
    expect(host.overlayFor(tabId).handoff).toBeNull();
  });

  it("captures a tab only while Chrome says it is in the conversation's group, at dispatch and at delivery", async () => {
    await boot();
    await openSession();
    const created = await cdp("Target.createTarget", { url: "http://localhost:5173/plans", background: true });
    const tabId = [...fake.tabs.keys()][0]!;
    const session = `tab-${String(tabId)}`;
    expect(String(created?.result?.targetId)).toBe(`target-${String(tabId)}`);
    fake.onCommand((call) => call.method === "Page.captureScreenshot" ? { data: "/9j/AA==" } : {});
    expect((await cdp("Page.captureScreenshot", { format: "jpeg" }, session))?.result).toEqual({ data: "/9j/AA==" });
    // The tab left the group, and Chrome has not delivered the tab event yet.
    fake.tabs.get(tabId)!.groupId = -1;
    const before = fake.calls.length;
    expect((await cdp("Page.captureScreenshot", { format: "jpeg" }, session))?.error?.message).toBe("That tab is no longer in this conversation's group.");
    expect(fake.calls.slice(before).some((call) => call.method === "Page.captureScreenshot")).toBe(false);
    // Back in the group, but dragged out while Chrome renders: the image is not sent.
    fake.tabs.get(tabId)!.groupId = [...fake.groups.keys()][0]!;
    fake.onCommand((call) => {
      if (call.method !== "Page.captureScreenshot") return {};
      fake.tabs.get(tabId)!.groupId = -1;
      return { data: "/9j/BB==" };
    });
    const late = await cdp("Page.captureScreenshot", { format: "jpeg" }, session);
    expect(late?.error?.message).toBe("That tab is no longer in this conversation's group.");
    expect(JSON.stringify(late)).not.toContain("/9j/BB==");
  });

  it("brings exactly the conversation's tab to the front on request and reports what Chrome says", async () => {
    await boot();
    await openSession();
    const created = await cdp("Target.createTarget", { url: "http://localhost:5173/plans", background: true });
    const targetId = String(created?.result?.targetId);
    const tabId = [...fake.tabs.keys()][0]!;
    const other = await fake.userOpens("https://elsewhere.example/", "Elsewhere");
    await fake.chrome.tabs.update(other, { active: true });
    expect(fake.tabs.get(tabId)?.active).toBe(false);
    socket.receive({ type: "focus", session: THREAD, requestId: "focus-1", targetId });
    await settle();
    expect(fake.tabs.get(tabId)?.active).toBe(true);
    expect(socket.frames("focus.result")).toEqual([{ type: "focus.result", session: THREAD, requestId: "focus-1", ok: true, active: true, windowFocused: true }]);
    // Another conversation's session, an unknown target, a tab dragged out: never focused.
    socket.receive({ type: "focus", session: "thread-other", requestId: "focus-2", targetId });
    socket.receive({ type: "focus", session: THREAD, requestId: "focus-3", targetId: "target-unknown" });
    await settle();
    fake.drag(tabId, -1);
    await settle();
    await fake.chrome.tabs.update(other, { active: true });
    socket.receive({ type: "focus", session: THREAD, requestId: "focus-4", targetId });
    await settle();
    expect(socket.frames("focus.result").slice(1)).toEqual([
      { type: "focus.result", session: "thread-other", requestId: "focus-2", ok: false, error: { code: "tab_not_found" } },
      { type: "focus.result", session: THREAD, requestId: "focus-3", ok: false, error: { code: "tab_not_found" } },
      { type: "focus.result", session: THREAD, requestId: "focus-4", ok: false, error: { code: "tab_not_found" } },
    ]);
    expect(fake.tabs.get(other)?.active).toBe(true);
  });
});
