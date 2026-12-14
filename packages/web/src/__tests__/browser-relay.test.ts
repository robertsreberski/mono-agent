import { afterEach, describe, expect, it } from "vitest";

import type { WebBrowserStatus } from "../contracts.js";
import {
  SHARED_CHROME_DISCONNECTED,
  SHARED_CHROME_TABS_CHANGED,
  SHARED_CHROME_USER_DRIVING,
} from "../browser-relay/conversation-session.js";
import { BrowserProtocolError, parseExtensionFrame } from "../browser-relay/protocol.js";
import { BROWSER_CLOSE_REVOKED, BrowserRelay, type BrowserTurnScope, type ExtensionHandle } from "../browser-relay/relay.js";
import { WebConsoleError } from "../errors.js";
import { agentBrowserConnect, CdpClient, FakeExtension, settle } from "./browser-relay-fixtures.js";

const relays: BrowserRelay[] = [];
afterEach(() => { for (const relay of relays.splice(0)) relay.stop(); });

interface Harness {
  readonly relay: BrowserRelay;
  readonly live: Set<string>;
  readonly statuses: WebBrowserStatus[];
  readonly shareable: Set<string>;
  clock: number;
  extension?: FakeExtension;
  handle?: ExtensionHandle;
  connectExtension(info?: { readonly platform?: "mac"; readonly features?: readonly ("focus" | "probe" | "share")[]; readonly build?: string; readonly layout?: "flat" | "versioned" }): FakeExtension;
  disconnectExtension(): void;
  agent(scope: BrowserTurnScope): Promise<CdpClient>;
}

function harness(): Harness {
  const live = new Set<string>();
  /** `threadId sourceId` pairs the console lets the side panel share with. */
  const shareable = new Set<string>(["thread-a agent-one", "thread-b agent-one"]);
  const statuses: WebBrowserStatus[] = [];
  const state: Partial<Harness> & { clock: number } = { clock: 1_000_000 };
  const relay = new BrowserRelay({
    assertTurn: (scope) => {
      if (!live.has(scope.turnId)) throw new WebConsoleError("console_tool_revoked", "The originating turn is no longer writable.", 403);
    },
    assertShare: (threadId, sourceId) => {
      if (!shareable.has(`${threadId} ${sourceId}`)) throw new WebConsoleError("browser_thread_unavailable", "No.", 404);
    },
    group: (threadId) => ({ title: `mono · ${threadId}` }),
    onStatus: (status) => statuses.push(status),
    now: () => state.clock,
  });
  relays.push(relay);
  const h = Object.assign(state, {
    relay, live, statuses, shareable,
    connectExtension(info?: { readonly platform?: "mac"; readonly features?: readonly ("focus" | "probe" | "share")[]; readonly build?: string; readonly layout?: "flat" | "versioned" }): FakeExtension {
      let handle: ExtensionHandle | undefined;
      const extension = new FakeExtension((frame) => queueMicrotask(() => handle?.receive(frame)));
      handle = relay.attachExtension({ send: (frame) => extension.receive(frame), close: () => undefined }, info === undefined ? "0.0.0-test" : { version: "0.0.0-test", ...info });
      h.extension = extension;
      h.handle = handle;
      return extension;
    },
    disconnectExtension(): void {
      h.handle?.closed();
    },
    async agent(scope: BrowserTurnScope): Promise<CdpClient> {
      const minted = relay.mint(scope);
      if (minted.status !== "connected") throw new Error("shared Chrome unavailable");
      const client = new CdpClient();
      return client.attach(relay.attachAgent(minted.capability, client.link));
    },
  }) as Harness;
  return h;
}

const scopeA = { sourceId: "agent-one", threadId: "thread-a", turnId: "turn-a" };
const scopeB = { sourceId: "agent-one", threadId: "thread-b", turnId: "turn-b" };

/** The 02a command sequences after connect, on the active page session. */
async function openFillClick(client: CdpClient, sessionId: string): Promise<Record<string, unknown>> {
  await client.ok("Browser.getVersion");
  await client.ok("Page.navigate", { url: "http://127.0.0.1:4000/conv-a-page" }, sessionId);
  await client.ok("Runtime.evaluate", { expression: "location.href", awaitPromise: true, returnByValue: true }, sessionId);
  await client.ok("Browser.getVersion");
  for (const method of ["DOM.enable", "Accessibility.enable"]) await client.ok(method, undefined, sessionId);
  await client.ok("Accessibility.getFullAXTree", {}, sessionId);
  await client.ok("Browser.getVersion");
  await client.ok("Runtime.evaluate", { expression: "document.querySelector(\"#name\")", returnByValue: false }, sessionId);
  await client.ok("Runtime.callFunctionOn", { functionDeclaration: "function() { this.focus(); }", objectId: "fixture-object" }, sessionId);
  await client.ok("Input.insertText", { text: "Morgan" }, sessionId);
  await client.ok("Browser.getVersion");
  await client.ok("Input.dispatchMouseEvent", { type: "mouseMoved", x: 220, y: 90 }, sessionId);
  await client.ok("Input.dispatchMouseEvent", { type: "mousePressed", x: 220, y: 90, button: "left", buttons: 1, clickCount: 1 }, sessionId);
  await client.ok("Input.dispatchMouseEvent", { type: "mouseReleased", x: 220, y: 90, button: "left", buttons: 0, clickCount: 1 }, sessionId);
  await client.ok("Browser.getVersion");
  return client.ok("Runtime.evaluate", { expression: "document.title", awaitPromise: true, returnByValue: true }, sessionId);
}

/** 02a `tab new`: create, attach, set up; agent-browser then treats it as active. */
async function tabNew(client: CdpClient, url: string): Promise<{ targetId: string; sessionId: string }> {
  await client.ok("Browser.getVersion");
  const { targetId } = await client.ok("Target.createTarget", { url }) as { targetId: string };
  const { sessionId } = await client.ok("Target.attachToTarget", { targetId, flatten: true }) as { sessionId: string };
  await client.ok("Runtime.runIfWaitingForDebugger", undefined, sessionId);
  for (const method of ["Page.enable", "Runtime.enable", "Network.enable"]) await client.ok(method, undefined, sessionId);
  return { targetId, sessionId };
}

describe("browser relay Target.* adapter", () => {
  it("replays agent-browser's 02a connect and command sequence, buffering frames sent before the session opens", async () => {
    const h = harness();
    h.live.add(scopeA.turnId);
    const extension = h.connectExtension();
    const agent = await h.agent(scopeA);
    // Sent synchronously, before the extension answered session.open.
    const discover = agent.command("Target.setDiscoverTargets", { discover: true });
    expect(extension.received.filter((frame) => frame.type === "session.open")).toEqual([
      { type: "session.open", session: "thread-a", group: { title: "mono · thread-a" } },
    ]);
    expect(extension.cdpCommands("thread-a")).toHaveLength(0);
    await expect(discover).resolves.toMatchObject({ result: {} });
    // The relay's own auto-attach is the first command the extension sees.
    expect(extension.cdpCommands("thread-a")[0]).toMatchObject({ method: "Target.setAutoAttach", params: { autoAttach: true, flatten: true } });

    const { targetInfos } = await agent.ok("Target.getTargets") as { targetInfos: unknown[] };
    expect(targetInfos).toEqual([]);
    const { targetId } = await agent.ok("Target.createTarget", { url: "about:blank" }) as { targetId: string };
    expect(agent.eventsNamed("Target.targetCreated").map((event) => (event.params!.targetInfo as { targetId: string }).targetId)).toEqual([targetId]);
    const { sessionId } = await agent.ok("Target.attachToTarget", { targetId, flatten: true }) as { sessionId: string };
    expect(sessionId).toBe("pw-tab-1");
    expect(agent.eventsNamed("Target.attachedToTarget").at(-1)).toMatchObject({ params: { sessionId, targetInfo: { targetId, attached: true }, waitingForDebugger: false } });
    for (const method of ["Page.enable", "Runtime.enable", "Network.enable"]) await agent.ok(method, undefined, sessionId);

    await expect(openFillClick(agent, sessionId)).resolves.toEqual({ result: { type: "string", value: "clicked Morgan" } });
    await expect(agent.ok("Page.captureScreenshot", { format: "png", fromSurface: true }, sessionId)).resolves.toHaveProperty("data");
    const second = await tabNew(agent, "http://127.0.0.1:4000/conv-a-second");
    expect(second.sessionId).toBe("pw-tab-2");
    expect(agent.eventsNamed("Target.targetCreated")).toHaveLength(2);

    // Never forwarded: the extension has no browser-level target to run them on.
    const methods = extension.cdpCommands("thread-a").map((message) => message.method);
    for (const method of ["Target.setDiscoverTargets", "Target.getTargets", "Target.attachToTarget", "Browser.getVersion"]) expect(methods).not.toContain(method);
    // Overlay activity for input and navigation, with the pointer for mouse input.
    const activity = extension.received.filter((frame) => frame.type === "activity");
    expect(activity.map((frame) => frame.type === "activity" && frame.method)).toEqual([
      "Page.navigate", "Input.insertText", "Input.dispatchMouseEvent", "Input.dispatchMouseEvent", "Input.dispatchMouseEvent",
    ]);
    expect(activity[2]).toEqual({ type: "activity", session: "thread-a", targetId, kind: "input", method: "Input.dispatchMouseEvent", x: 220, y: 90 });
  });

  it("refuses browser-level and browser-state methods explicitly and never forwards them", async () => {
    const h = harness();
    h.live.add(scopeA.turnId);
    const extension = h.connectExtension();
    const agent = await h.agent(scopeA);
    const { pages } = await agentBrowserConnect(agent);
    const tab = pages[0]!.sessionId;
    for (const method of ["Browser.close", "Target.createBrowserContext", "Browser.setDownloadBehavior", "Storage.getCookies", "SystemInfo.getInfo"]) {
      const response = await agent.command(method, {});
      expect(response.error?.message, method).toMatch(/not (supported|allowed) in shared Chrome/u);
    }
    for (const method of ["Storage.clearCookies", "Storage.setCookies", "Network.clearBrowserCookies", "Network.clearBrowserCache", "Browser.grantPermissions", "Target.attachToTarget"]) {
      const response = await agent.command(method, {}, tab);
      expect(response.error?.message, method).toBe(`${method} is not allowed in shared Chrome: it changes or reads the state of the user's browser, not of the tab.`);
    }
    const forwarded = extension.cdpCommands().map((message) => message.method);
    expect(forwarded).not.toEqual(expect.arrayContaining(["Browser.close", "Storage.clearCookies", "Network.clearBrowserCookies"]));
    await expect(agent.command("Target.attachToTarget", { targetId: pages[0]!.targetId, flatten: false })).resolves.toMatchObject({ error: { message: expect.stringMatching(/flatten/u) } });
    await expect(agent.command("Target.attachToTarget", { targetId: "missing", flatten: true })).resolves.toMatchObject({ error: { message: "No target with given id found" } });
  });

  it("reports a detached tab as detachedFromTarget and targetDestroyed, then refuses its session", async () => {
    const h = harness();
    h.live.add(scopeA.turnId);
    const extension = h.connectExtension();
    const agent = await h.agent(scopeA);
    const { pages } = await agentBrowserConnect(agent);
    const { targetId, sessionId } = pages[0]!;
    extension.closeTab("thread-a", targetId);
    await settle();
    expect(agent.eventsNamed("Target.detachedFromTarget").at(-1)).toEqual({ method: "Target.detachedFromTarget", params: { sessionId, targetId } });
    expect(agent.eventsNamed("Target.targetDestroyed").at(-1)).toEqual({ method: "Target.targetDestroyed", params: { targetId } });
    await expect(agent.command("Runtime.evaluate", { expression: "1" }, sessionId)).resolves.toMatchObject({
      error: { message: expect.stringContaining(`No tab session ${sessionId} in shared Chrome`) },
      sessionId,
    });
  });

  it("never makes a tab the user shares mid-turn the agent's active tab (R6, 02b replay)", async () => {
    const h = harness();
    h.live.add(scopeA.turnId);
    const extension = h.connectExtension();
    const agent = await h.agent(scopeA);
    const { pages } = await agentBrowserConnect(agent);
    await openFillClick(agent, pages[0]!.sessionId);
    const second = await tabNew(agent, "http://127.0.0.1:4000/conv-a-second");
    const before = agent.events.length;

    const shared = extension.shareUserTab("thread-a", "http://127.0.0.1:4000/user-shared");
    await settle();
    // Nothing agent-browser would adopt as its new active page.
    expect(agent.events.slice(before)).toEqual([]);
    await expect(agent.command("Browser.getVersion")).resolves.toMatchObject({ error: { message: SHARED_CHROME_TABS_CHANGED } });
    // A shared tab's page events do not reach an agent that has not listed it.
    extension.received.length = 0;

    // agent-browser reconnects to the same endpoint and lists targets again.
    agent.close();
    const reconnected = await h.agent(scopeA);
    const { pages: listed } = await agentBrowserConnect(reconnected);
    expect(listed.map((page) => page.targetId)).toEqual([second.targetId, pages[0]!.targetId, shared.targetId]);
    // Listed as they are now, not as they were when the extension attached them.
    expect(listed.map((page) => page.url)).toEqual(["http://127.0.0.1:4000/conv-a-second", "http://127.0.0.1:4000/conv-a-page", "http://127.0.0.1:4000/user-shared"]);
    expect(reconnected.eventsNamed("Target.targetCreated").map((event) => (event.params!.targetInfo as { targetId: string }).targetId))
      .toEqual([second.targetId, pages[0]!.targetId, shared.targetId]);
    await expect(reconnected.ok("Browser.getVersion")).resolves.toMatchObject({ protocolVersion: "1.3" });
    expect(h.relay.status().groups).toEqual([expect.objectContaining({ threadId: "thread-a", tabCount: 3, sharedTabCount: 1 })]);

    // The agent selects the shared tab explicitly (`tab 3` = Page.bringToFront);
    // from then on it is one of the agent's own and leads the next listing.
    await reconnected.ok("Page.bringToFront", undefined, shared.sessionId);
    reconnected.close();
    const third = await h.agent(scopeA);
    const { pages: again } = await agentBrowserConnect(third);
    expect(again.map((page) => page.targetId)).toEqual([shared.targetId, pages[0]!.targetId, second.targetId]);
  });

  it("follows a popup the agent's page opened, as Chrome would", async () => {
    const h = harness();
    h.live.add(scopeA.turnId);
    const extension = h.connectExtension();
    const agent = await h.agent(scopeA);
    const { pages } = await agentBrowserConnect(agent);
    const popup = extension.openPopup("thread-a", pages[0]!.targetId, "http://127.0.0.1:4000/popup");
    await settle();
    expect(agent.eventsNamed("Target.targetCreated").at(-1)).toMatchObject({ params: { targetInfo: { targetId: popup.targetId, openerId: pages[0]!.targetId } } });
    await expect(agent.ok("Browser.getVersion")).resolves.toMatchObject({ protocolVersion: "1.3" });
  });

  it("lists shared tabs only behind a tab of the agent's own", async () => {
    const h = harness();
    h.live.add(scopeA.turnId);
    const extension = h.connectExtension();
    const shared = extension.shareUserTab("thread-a", "http://127.0.0.1:4000/shared-before-turn");
    const agent = await h.agent(scopeA);
    const { pages } = await agentBrowserConnect(agent);
    // The agent opened a tab of its own instead of adopting the shared one.
    expect(pages).toHaveLength(1);
    expect(pages[0]!.targetId).not.toBe(shared.targetId);
    await expect(agent.command("Browser.getVersion")).resolves.toMatchObject({ error: { message: SHARED_CHROME_TABS_CHANGED } });
    agent.close();
    const reconnected = await h.agent(scopeA);
    const { pages: listed } = await agentBrowserConnect(reconnected);
    expect(listed.map((page) => page.targetId)).toEqual([pages[0]!.targetId, shared.targetId]);
  });

  it("pauses agent input and navigation on a tab the user drives, but not reads (D4)", async () => {
    const h = harness();
    h.live.add(scopeA.turnId);
    const extension = h.connectExtension();
    const agent = await h.agent(scopeA);
    const { pages } = await agentBrowserConnect(agent);
    const { targetId, sessionId } = pages[0]!;
    extension.takeover("thread-a", targetId, true);
    await settle();
    expect(h.relay.status().groups[0]!.driver).toBe("user");
    for (const [method, params] of [
      ["Input.dispatchMouseEvent", { type: "mousePressed", x: 1, y: 1 }],
      ["Input.insertText", { text: "x" }],
      ["Page.navigate", { url: "http://127.0.0.1:4000/elsewhere" }],
      ["Page.reload", {}],
    ] as const) {
      await expect(agent.command(method, params, sessionId)).resolves.toMatchObject({ error: { message: SHARED_CHROME_USER_DRIVING } });
    }
    await expect(agent.command("Target.closeTarget", { targetId })).resolves.toMatchObject({ error: { message: SHARED_CHROME_USER_DRIVING } });
    // Reads continue: snapshot and screenshot.
    await expect(agent.ok("Accessibility.getFullAXTree", {}, sessionId)).resolves.toHaveProperty("nodes");
    await expect(agent.ok("Page.captureScreenshot", {}, sessionId)).resolves.toHaveProperty("data");
    await expect(agent.ok("Runtime.evaluate", { expression: "document.title" }, sessionId)).resolves.toBeDefined();
    expect(extension.received.some((frame) => frame.type === "activity")).toBe(false);

    // Hand back.
    extension.takeover("thread-a", targetId, false);
    await settle();
    await expect(agent.ok("Input.insertText", { text: "ok" }, sessionId)).resolves.toEqual({});

    // Or 30 s without user input.
    extension.takeover("thread-a", targetId, true);
    await settle();
    await expect(agent.command("Input.insertText", { text: "x" }, sessionId)).resolves.toMatchObject({ error: { message: SHARED_CHROME_USER_DRIVING } });
    h.clock += 29_000;
    await expect(agent.command("Input.insertText", { text: "x" }, sessionId)).resolves.toMatchObject({ error: { message: SHARED_CHROME_USER_DRIVING } });
    h.clock += 1_001;
    await expect(agent.ok("Input.insertText", { text: "late" }, sessionId)).resolves.toEqual({});
  });

  it("answers explicitly when Chrome is absent and when it disconnects mid-turn", async () => {
    const h = harness();
    h.live.add(scopeA.turnId);
    expect(h.relay.mint(scopeA)).toEqual({ status: "unavailable", reason: "extension_not_connected" });

    const extension = h.connectExtension();
    const agent = await h.agent(scopeA);
    const { pages } = await agentBrowserConnect(agent);
    extension.holdCommands = true;
    const inFlight = agent.command("Runtime.evaluate", { expression: "document.title" }, pages[0]!.sessionId);
    await settle();
    h.disconnectExtension();
    await expect(inFlight).resolves.toMatchObject({ error: { message: SHARED_CHROME_DISCONNECTED }, sessionId: pages[0]!.sessionId });
    await expect(agent.command("Browser.getVersion")).resolves.toMatchObject({ error: { message: SHARED_CHROME_DISCONNECTED } });
    await expect(agent.command("Target.setDiscoverTargets", { discover: true })).resolves.toMatchObject({ error: { message: SHARED_CHROME_DISCONNECTED } });
    expect(SHARED_CHROME_DISCONNECTED).toContain("Do not switch browsers");
    expect(agent.closed).toBeUndefined();
    expect(h.relay.status()).toMatchObject({ connected: false, extension: null });

    // Chrome comes back: the session reopens and the agent is told to relist.
    const returned = h.connectExtension();
    await settle();
    expect(returned.received.filter((frame) => frame.type === "session.open")).toHaveLength(1);
    await expect(agent.command("Browser.getVersion")).resolves.toMatchObject({ error: { message: SHARED_CHROME_TABS_CHANGED } });
  });

  it("fails waiting commands when the extension cannot open the session", async () => {
    const h = harness();
    h.live.add(scopeA.turnId);
    const extension = h.connectExtension();
    extension.failOpen = "Tab groups are disabled.";
    const agent = await h.agent(scopeA);
    await expect(agent.command("Target.setDiscoverTargets", { discover: true })).resolves.toMatchObject({
      error: { message: "Shared Chrome could not open this conversation's tab group: Tab groups are disabled." },
    });
  });

  it("keeps two conversations isolated", async () => {
    const h = harness();
    h.live.add(scopeA.turnId);
    h.live.add(scopeB.turnId);
    const extension = h.connectExtension();
    const a = await h.agent(scopeA);
    const b = await h.agent(scopeB);
    const [{ pages: pagesA }, { pages: pagesB }] = await Promise.all([agentBrowserConnect(a), agentBrowserConnect(b)]);
    expect(pagesA[0]!.sessionId).not.toBe(pagesB[0]!.sessionId);
    expect([...extension.sessions.get("thread-a")!.tabs.keys()]).toEqual([pagesA[0]!.targetId]);
    expect([...extension.sessions.get("thread-b")!.tabs.keys()]).toEqual([pagesB[0]!.targetId]);
    // A's tab session means nothing in B's conversation.
    await expect(b.command("Runtime.evaluate", { expression: "1" }, pagesA[0]!.sessionId)).resolves.toMatchObject({ error: { message: expect.stringContaining("No tab session") } });
    await expect(b.command("Target.attachToTarget", { targetId: pagesA[0]!.targetId, flatten: true })).resolves.toMatchObject({ error: { message: "No target with given id found" } });
    extension.shareUserTab("thread-a", "http://127.0.0.1:4000/only-for-a");
    await settle();
    await expect(b.ok("Browser.getVersion")).resolves.toMatchObject({ protocolVersion: "1.3" });
    await expect(a.command("Browser.getVersion")).resolves.toMatchObject({ error: { message: SHARED_CHROME_TABS_CHANGED } });
    expect(h.relay.status().groups.map((group) => [group.threadId, group.tabCount])).toEqual([["thread-a", 2], ["thread-b", 1]]);
  });

  it("remaps colliding command ids from several connections on one conversation", async () => {
    const h = harness();
    h.live.add(scopeA.turnId);
    h.connectExtension();
    const first = await h.agent(scopeA);
    const { pages } = await agentBrowserConnect(first);
    const second = await h.agent(scopeA);
    await agentBrowserConnect(second);
    const [one, two] = await Promise.all([
      first.sendRaw({ id: 500, method: "Runtime.evaluate", params: { expression: "location.href" }, sessionId: pages[0]!.sessionId }),
      second.sendRaw({ id: 500, method: "Runtime.evaluate", params: { expression: "1" }, sessionId: pages[0]!.sessionId }),
    ]);
    expect(one).toMatchObject({ id: 500, result: { result: { value: "about:blank" } } });
    expect(two).toMatchObject({ id: 500, result: { result: { value: 1 } } });
  });

  it("binds capabilities to one live turn and revokes them with their sockets", async () => {
    const h = harness();
    h.live.add(scopeA.turnId);
    h.connectExtension();
    expect(() => h.relay.mint({ ...scopeA, turnId: "turn-ended" })).toThrow(WebConsoleError);
    const minted = h.relay.mint(scopeA);
    expect(minted).toMatchObject({ status: "connected", capability: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/u), group: { title: "mono · thread-a" } });
    expect(h.relay.mint(scopeA)).toEqual(minted);
    const capability = minted.status === "connected" ? minted.capability : "";
    const client = new CdpClient().attach(h.relay.attachAgent(capability, new CdpClient().link));
    const watched = new CdpClient();
    watched.attach(h.relay.attachAgent(capability, watched.link));
    void client;

    h.relay.revoke(capability);
    expect(watched.closed).toEqual({ code: BROWSER_CLOSE_REVOKED, reason: "The turn that opened shared Chrome has ended." });
    expect(h.relay.acceptsCapability(capability)).toBe(false);
    expect(h.relay.attachAgent(capability, new CdpClient().link)).toBeUndefined();

    // A turn that ends is revoked by revalidation, socket and all.
    const next = h.relay.mint(scopeA);
    const nextCapability = next.status === "connected" ? next.capability : "";
    expect(nextCapability).not.toBe(capability);
    const late = new CdpClient();
    late.attach(h.relay.attachAgent(nextCapability, late.link));
    h.live.delete(scopeA.turnId);
    h.relay.revalidate("thread-a");
    expect(late.closed?.code).toBe(BROWSER_CLOSE_REVOKED);
    expect(h.relay.acceptsCapability(nextCapability)).toBe(false);
  });

  it("coalesces status changes into browser.changed payloads", async () => {
    const h = harness();
    h.live.add(scopeA.turnId);
    h.connectExtension();
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(h.statuses.at(-1)).toEqual({ connected: true, extension: { version: "0.0.0-test", protocol: 1, connectedAt: new Date(1_000_000).toISOString(), features: [] }, groups: [], handoffs: [] });
    const agent = await h.agent(scopeA);
    await agentBrowserConnect(agent);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(h.statuses.at(-1)?.groups).toEqual([{ threadId: "thread-a", tabCount: 1, sharedTabCount: 0, agentConnected: true, driver: "idle" }]);
    h.disconnectExtension();
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(h.statuses.at(-1)).toMatchObject({ connected: false, extension: null });
  });
});

describe("browser relay handoffs and status for the agent's tools", () => {
  it("asks the user, re-announces on reconnect, and resolves from the page or the console", async () => {
    const h = harness();
    h.live.add(scopeA.turnId);
    const extension = h.connectExtension();
    const minted = h.relay.mint(scopeA);
    const capability = minted.status === "connected" ? minted.capability : "";
    const agent = new CdpClient().attach(h.relay.attachAgent(capability, new CdpClient().link));
    void agent;
    const client = new CdpClient();
    client.attach(h.relay.attachAgent(capability, client.link));
    const { pages } = await agentBrowserConnect(client);

    const fromPage = h.relay.handoff(capability, { reason: "Sign in to the example site, then press Done.", targetId: pages[0]!.targetId });
    const asked = extension.received.find((frame) => frame.type === "handoff");
    expect(asked).toEqual({ type: "handoff", session: "thread-a", handoffId: expect.any(String), reason: "Sign in to the example site, then press Done.",
      targetId: pages[0]!.targetId, expiresAt: new Date(1_000_000 + 600_000).toISOString() });
    const handoffId = asked?.type === "handoff" ? asked.handoffId : "";
    expect(h.relay.status().handoffs).toEqual([{ handoffId, threadId: "thread-a", reason: "Sign in to the example site, then press Done.", targetId: pages[0]!.targetId, expiresAt: expect.any(String) }]);
    expect(() => h.relay.handoff(capability, { reason: "Another one" })).toThrow(expect.objectContaining({ code: "browser_handoff_pending" }));
    await expect(h.relay.describe(capability)).resolves.toMatchObject({ connected: true, handoff: { handoffId } });

    // A restarted service worker gets the pending request again.
    h.disconnectExtension();
    const restarted = h.connectExtension();
    expect(restarted.received.filter((frame) => frame.type === "handoff")).toHaveLength(1);
    h.handle!.receive({ type: "handoff.resolve", session: "thread-b", handoffId, outcome: "done" });
    h.handle!.receive({ type: "handoff.resolve", session: "thread-a", handoffId, outcome: "done" });
    await expect(fromPage).resolves.toBe("done");
    expect(restarted.received.filter((frame) => frame.type === "handoff.ended")).toEqual([{ type: "handoff.ended", session: "thread-a", handoffId, outcome: "done" }]);
    expect(h.relay.status().handoffs).toEqual([]);

    const fromConsole = h.relay.handoff(capability, { reason: "Approve the second factor on the example site." });
    const second = restarted.received.filter((frame) => frame.type === "handoff").at(-1);
    expect(h.relay.resolveHandoff("not-a-request", "done")).toBe(false);
    expect(h.relay.resolveHandoff(second?.type === "handoff" ? second.handoffId : "", "cancelled")).toBe(true);
    await expect(fromConsole).resolves.toBe("cancelled");
  });

  it("times out after its limit, ends with its turn or its caller, and refuses what it cannot show", async () => {
    const h = harness();
    h.live.add(scopeA.turnId);
    expect(() => h.relay.handoff("unknown-capability", { reason: "x" })).toThrow(expect.objectContaining({ code: "shared_browser_revoked" }));
    h.connectExtension();
    const minted = h.relay.mint(scopeA);
    const capability = minted.status === "connected" ? minted.capability : "";
    await expect(h.relay.handoff(capability, { reason: "Wait briefly" }, { timeoutMs: 20 })).resolves.toBe("timeout");
    expect(() => h.relay.handoff(capability, { reason: " " })).toThrow(expect.objectContaining({ code: "invalid_browser_handoff" }));
    expect(() => h.relay.handoff(capability, { reason: "Look", targetId: "not-in-the-group" })).toThrow(expect.objectContaining({ code: "invalid_browser_handoff" }));
    const caller = new AbortController();
    const abandoned = h.relay.handoff(capability, { reason: "Caller goes away" }, { signal: caller.signal });
    caller.abort();
    await expect(abandoned).resolves.toBe("ended");
    const turnEnds = h.relay.handoff(capability, { reason: "Turn ends" });
    h.live.delete(scopeA.turnId);
    h.relay.revalidate("thread-a");
    await expect(turnEnds).resolves.toBe("ended");
    expect(() => h.relay.handoff(capability, { reason: "Too late" })).toThrow(expect.objectContaining({ code: "shared_browser_revoked" }));

    h.live.add(scopeB.turnId);
    const other = h.relay.mint(scopeB);
    h.disconnectExtension();
    expect(() => h.relay.handoff(other.status === "connected" ? other.capability : "", { reason: "Chrome is away" }))
      .toThrow(expect.objectContaining({ code: "shared_browser_unavailable" }));
  });

  it("describes the group's tabs as they are now, marking shared and user-driven ones", async () => {
    const h = harness();
    h.live.add(scopeA.turnId);
    const extension = h.connectExtension();
    const minted = h.relay.mint(scopeA);
    const capability = minted.status === "connected" ? minted.capability : "";
    await expect(h.relay.describe(capability)).resolves.toEqual({ connected: true, platform: null, group: { title: "mono · thread-a" }, tabs: [], driver: "idle", handoff: null });
    const client = new CdpClient();
    client.attach(h.relay.attachAgent(capability, client.link));
    const { pages } = await agentBrowserConnect(client);
    await client.ok("Page.navigate", { url: "http://127.0.0.1:4000/conv-a-page" }, pages[0]!.sessionId);
    const shared = extension.shareUserTab("thread-a", "http://127.0.0.1:4000/user-shared");
    extension.tab("thread-a", shared.targetId).title = "Shared page";
    await settle();
    extension.takeover("thread-a", shared.targetId, true);
    await settle();
    await expect(h.relay.describe(capability)).resolves.toEqual({
      connected: true, platform: null, group: { title: "mono · thread-a" }, driver: "user", handoff: null,
      tabs: [
        { targetId: pages[0]!.targetId, title: "fixture convapage", url: "http://127.0.0.1:4000/conv-a-page", shared: false, userDriving: false, origin: "agent", active: true },
        { targetId: shared.targetId, title: "Shared page", url: "http://127.0.0.1:4000/user-shared", shared: true, userDriving: true, origin: "user", active: false },
      ],
    });
  });
});

describe("browser relay: each agent client's own tab", () => {
  it("marks as active the tab each capability's own connections drove, never another client's", async () => {
    const h = harness();
    h.live.add(scopeA.turnId);
    const extension = h.connectExtension();
    const tool = h.relay.mint(scopeA, "tool");
    const commands = h.relay.mint(scopeA);
    if (tool.status !== "connected" || commands.status !== "connected") throw new Error("unavailable");
    expect(tool.capability).not.toBe(commands.capability);
    expect(h.relay.mint(scopeA, "tool")).toMatchObject({ capability: tool.capability });
    // Before it drives anything, a capability has no current tab.
    expect((await h.relay.describe(tool.capability)).tabs.filter((tab) => tab.active)).toEqual([]);
    const toolClient = new CdpClient();
    toolClient.attach(h.relay.attachAgent(tool.capability, toolClient.link));
    const { pages } = await agentBrowserConnect(toolClient);
    await toolClient.ok("Page.navigate", { url: "http://127.0.0.1:4000/tool-page" }, pages[0]!.sessionId);
    // The turn's commands open and drive a second tab afterwards.
    const commandClient = new CdpClient();
    commandClient.attach(h.relay.attachAgent(commands.capability, commandClient.link));
    await agentBrowserConnect(commandClient);
    const { targetId: second } = await commandClient.ok("Target.createTarget", { url: "http://127.0.0.1:4000/command-page" }) as { targetId: string };
    const { sessionId } = await commandClient.ok("Target.attachToTarget", { targetId: second, flatten: true }) as { sessionId: string };
    await commandClient.ok("Runtime.evaluate", { expression: "1" }, sessionId);
    await settle();
    const active = async (capability: string) => (await h.relay.describe(capability)).tabs.filter((tab) => tab.active).map((tab) => tab.targetId);
    expect(await active(tool.capability)).toEqual([pages[0]!.targetId]);
    expect(await active(commands.capability)).toEqual([second]);
    // The console's own view shows the tab any agent drove last.
    expect((await h.relay.threadDetail("thread-a")).tabs.filter((tab) => tab.active).map((tab) => tab.targetId)).toEqual([second]);
    // The tool's connection was not told about the commands' new tab (agent-browser
    // would adopt it as its active page); it sees it on its next connection, behind its own.
    expect(toolClient.eventsNamed("Target.targetCreated").map((event) => (event.params?.targetInfo as { targetId: string }).targetId)).not.toContain(second);
    expect((await toolClient.command("Browser.getVersion")).error?.message).toBe(SHARED_CHROME_TABS_CHANGED);
    const reconnected = new CdpClient();
    reconnected.attach(h.relay.attachAgent(tool.capability, reconnected.link));
    const { pages: relisted } = await agentBrowserConnect(reconnected);
    expect(relisted.map((page) => page.targetId)).toEqual([pages[0]!.targetId, second]);
    expect(await active(tool.capability)).toEqual([pages[0]!.targetId]);
    // Both clients must rediscover the newly shared tab. Interleave the probes
    // before either replacement connects: their preferred tabs must not cross.
    extension.shareUserTab("thread-a", "http://127.0.0.1:4000/user-shared");
    await settle();
    expect((await reconnected.command("Browser.getVersion")).error?.message).toBe(SHARED_CHROME_TABS_CHANGED);
    expect((await commandClient.command("Browser.getVersion")).error?.message).toBe(SHARED_CHROME_TABS_CHANGED);
    const reconnect = async (capability: string) => {
      const client = new CdpClient();
      client.attach(h.relay.attachAgent(capability, client.link));
      return (await agentBrowserConnect(client)).pages[0]!.targetId;
    };
    expect(await reconnect(tool.capability)).toBe(pages[0]!.targetId);
    expect(await reconnect(commands.capability)).toBe(second);
    // Revoking one client's capability leaves the other's.
    h.relay.revoke(commands.capability);
    expect(commandClient.closed).toMatchObject({ code: BROWSER_CLOSE_REVOKED });
    expect(toolClient.closed).toBeUndefined();
  });

  it("answers a tab listing within its bound when the extension stops answering", async () => {
    const h = harness();
    h.live.add(scopeA.turnId);
    const extension = h.connectExtension();
    const minted = h.relay.mint(scopeA, "tool");
    const capability = minted.status === "connected" ? minted.capability : "";
    const client = new CdpClient();
    client.attach(h.relay.attachAgent(capability, client.link));
    const { pages } = await agentBrowserConnect(client);
    await client.ok("Page.navigate", { url: "http://127.0.0.1:4000/conv-a-page" }, pages[0]!.sessionId);
    extension.holdCommands = true;
    const started = Date.now();
    const described = await h.relay.describe(capability);
    expect(Date.now() - started).toBeLessThan(4_500);
    expect(described.tabs.map((tab) => tab.targetId)).toEqual([pages[0]!.targetId]);
    const detail = await h.relay.threadDetail("thread-a");
    expect(detail.tabs.map((tab) => tab.targetId)).toEqual([pages[0]!.targetId]);
  }, 15_000);
});

describe("browser relay views for the owner's console", () => {
  async function driven(h: Harness, extension: FakeExtension): Promise<{ readonly targetId: string; readonly capability: string }> {
    h.live.add(scopeA.turnId);
    const minted = h.relay.mint(scopeA);
    const capability = minted.status === "connected" ? minted.capability : "";
    const client = new CdpClient();
    client.attach(h.relay.attachAgent(capability, client.link));
    const { pages } = await agentBrowserConnect(client);
    await client.ok("Page.navigate", { url: "https://shop.example/checkout?session=secret-token#step" }, pages[0]!.sessionId);
    await settle();
    void extension;
    return { targetId: pages[0]!.targetId, capability };
  }

  it("reports one conversation's tabs by host only, and never opens a session or attaches anything to read them", async () => {
    const h = harness();
    const extension = h.connectExtension({ platform: "mac", features: ["focus"] });
    const before = await h.relay.threadDetail("thread-a");
    expect(before).toMatchObject({ connected: true, sessionOpen: false, platform: "mac", features: ["focus"], tabs: [], driver: "idle", handoff: null });
    expect(extension.received.filter((frame) => frame.type === "session.open")).toEqual([]);
    const { targetId } = await driven(h, extension);
    const shared = extension.shareUserTab("thread-a", "https://mail.example/inbox/42");
    extension.tab("thread-a", shared.targetId).title = "Inbox";
    await settle();
    const detail = await h.relay.threadDetail("thread-a");
    expect(detail.sessionOpen).toBe(true);
    expect(detail.tabs).toEqual([
      { targetId, title: "fixture checkout", host: "shop.example", origin: "agent", active: true, userDriving: false },
      { targetId: shared.targetId, title: "Inbox", host: "mail.example", origin: "user", active: false, userDriving: false },
    ]);
    expect(JSON.stringify(detail)).not.toContain("secret-token");
    // Another conversation sees nothing of it.
    expect((await h.relay.threadDetail("thread-b")).tabs).toEqual([]);
    // The coarse status carries no titles or addresses.
    expect(JSON.stringify(h.relay.status())).not.toMatch(/checkout|shop\.example|Inbox/u);
    expect(h.relay.status().extension).toMatchObject({ platform: "mac", features: ["focus"] });
  });

  it("brings exactly one tab of the group to the front, and refuses other conversations, unknown tabs and old extensions", async () => {
    const h = harness();
    const extension = h.connectExtension({ platform: "mac", features: ["focus"] });
    const { targetId } = await driven(h, extension);
    await expect(h.relay.focus("thread-a", targetId)).resolves.toEqual({ active: true, windowFocused: true });
    expect(extension.received.filter((frame) => frame.type === "focus")).toEqual([expect.objectContaining({ session: "thread-a", targetId })]);
    extension.windowFocused = false;
    await expect(h.relay.focus("thread-a", targetId)).resolves.toEqual({ active: true, windowFocused: false });
    await expect(h.relay.focus("thread-b", targetId)).rejects.toMatchObject({ code: "browser_session_closed" });
    await expect(h.relay.focus("thread-a", "TARGET-unknown")).rejects.toMatchObject({ code: "browser_tab_gone", status: 404 });
    extension.closeTab("thread-a", targetId);
    await settle();
    await expect(h.relay.focus("thread-a", targetId)).rejects.toMatchObject({ code: "browser_tab_gone" });

    const old = harness();
    const oldExtension = old.connectExtension();
    const oldTab = await driven(old, oldExtension);
    await expect(old.relay.focus("thread-a", oldTab.targetId)).rejects.toMatchObject({ code: "browser_extension_outdated", status: 409 });
  });

  it("captures exactly the requested tab on its own session, paced, and keeps nothing", async () => {
    const h = harness();
    const extension = h.connectExtension({ platform: "mac", features: ["focus"] });
    await expect(h.relay.capture("thread-a", "TARGET-1")).rejects.toMatchObject({ code: "browser_session_closed" });
    const { targetId } = await driven(h, extension);
    const statusesBefore = h.statuses.length;
    const image = await h.relay.capture("thread-a", targetId);
    expect([image[0], image[1]]).toEqual([0xff, 0xd8]);
    const sent = extension.cdpCommands("thread-a").filter((message) => message.method === "Page.captureScreenshot");
    expect(sent).toEqual([expect.objectContaining({ params: { format: "jpeg", quality: 70, captureBeyondViewport: false }, sessionId: extension.tab("thread-a", targetId).sessionId })]);
    // No focus or activation was asked for, and nothing was announced.
    expect(extension.cdpCommands("thread-a").some((message) => message.method === "Target.activateTarget")).toBe(false);
    expect(extension.received.some((frame) => frame.type === "focus")).toBe(false);
    await settle();
    expect(h.statuses.slice(statusesBefore).every((status) => !JSON.stringify(status).includes("synthetic"))).toBe(true);
    await expect(h.relay.capture("thread-a", targetId)).rejects.toMatchObject({ code: "browser_capture_busy", status: 429 });
    h.clock += 2_500;
    await expect(h.relay.capture("thread-a", "TARGET-unknown")).rejects.toMatchObject({ code: "browser_tab_gone" });
    h.clock += 2_500;
    // The tab leaves the group while Chrome is capturing: the answer is discarded.
    extension.holdCommands = true;
    const pending = h.relay.capture("thread-a", targetId);
    await settle();
    extension.closeTab("thread-a", targetId);
    await settle();
    extension.holdCommands = false;
    h.disconnectExtension();
    await expect(pending).rejects.toMatchObject({ code: "browser_tab_gone" });
  });
});

describe("browser relay: connection test and set-up status", () => {
  it("runs one bounded round trip to the connected extension, and never reports a replaced connection's answer", async () => {
    const h = harness();
    await expect(h.relay.probe()).rejects.toMatchObject({ code: "shared_browser_unavailable", status: 409 });
    // An extension from before the test existed: told to reload, nothing sent.
    const old = h.connectExtension({ platform: "mac", features: ["focus"] });
    await expect(h.relay.probe()).rejects.toMatchObject({ code: "browser_extension_outdated", status: 409 });
    expect(old.received.some((frame) => frame.type === "probe")).toBe(false);

    const extension = h.connectExtension({ platform: "mac", features: ["focus", "probe"] });
    const connectedAt = h.relay.status().extension!.connectedAt;
    await expect(h.relay.probe()).resolves.toEqual({
      extension: { version: "0.0.0-test", protocol: 1, connectedAt, platform: "mac", features: ["focus", "probe"] },
      roundTripMs: expect.any(Number), permissions: ["debugger", "tabs"], hostAccess: "all",
    });
    // Nothing a conversation could see: no session, tab or debugger command.
    expect(extension.received.filter((frame) => frame.type !== "welcome" && frame.type !== "probe")).toEqual([]);
    // Chrome's permissions API failed: passed on as unknown, never as missing grants.
    extension.probeAnswer = { permissions: null, hostAccess: "unknown" };
    await expect(h.relay.probe()).resolves.toMatchObject({ permissions: null, hostAccess: "unknown" });

    extension.probeAnswer = undefined;
    const first = h.relay.probe(200);
    await expect(h.relay.probe()).rejects.toMatchObject({ code: "browser_test_busy", status: 429 });
    await expect(first).rejects.toMatchObject({ code: "browser_test_timeout", status: 504 });

    // Chrome reconnects while the test waits: the old connection's late answer is not this one's.
    const pending = h.relay.probe();
    await settle();
    const requestId = (extension.received.filter((frame) => frame.type === "probe").at(-1) as { requestId: string }).requestId;
    h.clock += 1_000;
    h.connectExtension({ platform: "mac", features: ["focus", "probe"] });
    extension.receive({ type: "probe", requestId });
    await expect(pending).rejects.toMatchObject({ code: "browser_extension_reconnected", status: 409 });
  });

  it("reports the connected worker's build only when it sent a well-formed one, and never a replaced connection's", async () => {
    const h = harness();
    const build = "0123456789abcdef".repeat(4);
    h.connectExtension({ platform: "mac", features: ["focus", "probe"], build });
    expect(h.relay.status().extension).toEqual({ version: "0.0.0-test", protocol: 1, connectedAt: new Date(h.clock).toISOString(), platform: "mac", features: ["focus", "probe"], build });
    await expect(h.relay.probe()).resolves.toMatchObject({ extension: { version: "0.0.0-test", build } });
    // An older worker replaces it: no fingerprint lingers from the previous connection.
    h.clock += 1_000;
    h.connectExtension({ platform: "mac", features: ["focus", "probe"] });
    expect(h.relay.status().extension).not.toHaveProperty("build");
    await expect(h.relay.probe()).resolves.toEqual(expect.objectContaining({ extension: expect.not.objectContaining({ build: expect.anything() }) }));
    // A malformed value handed straight to the relay is dropped, not echoed.
    h.connectExtension({ platform: "mac", features: ["focus", "probe"], build: "not-a-fingerprint" });
    expect(h.relay.status().extension).not.toHaveProperty("build");
    h.disconnectExtension();
    expect(h.relay.status().extension).toBeNull();
  });

  it("reports the worker's layout only beside its build, and only a known one", async () => {
    const h = harness();
    const build = "0123456789abcdef".repeat(4);
    h.connectExtension({ platform: "mac", features: ["focus", "probe"], build, layout: "versioned" });
    expect(h.relay.status().extension).toMatchObject({ build, layout: "versioned" });
    await expect(h.relay.probe()).resolves.toMatchObject({ extension: { build, layout: "versioned" } });
    h.clock += 1_000;
    h.connectExtension({ platform: "mac", features: ["focus", "probe"], build, layout: "flat" });
    expect(h.relay.status().extension).toMatchObject({ build, layout: "flat" });
    // An older worker without one: nothing lingers from the connection it replaced.
    h.clock += 1_000;
    h.connectExtension({ platform: "mac", features: ["focus", "probe"], build });
    expect(h.relay.status().extension).not.toHaveProperty("layout");
    // Never without a well-formed build, and never an unknown value.
    h.connectExtension({ platform: "mac", features: ["focus", "probe"], build: "not-a-fingerprint", layout: "versioned" });
    expect(h.relay.status().extension).not.toHaveProperty("layout");
    h.connectExtension({ platform: "mac", features: ["focus", "probe"], build, layout: "/Users/example/folder" as never });
    expect(h.relay.status().extension).not.toHaveProperty("layout");
    expect(JSON.stringify(h.statuses)).not.toContain("/Users/");
  });

  it("remembers an extension refused for its protocol until a compatible one connects, and recent replacements", () => {
    const h = harness();
    h.relay.noteRefusedHello({ version: "0.40.0" }, 2);
    expect(h.relay.status()).toMatchObject({ connected: false, refused: { version: "0.40.0", protocol: 2, at: new Date(h.clock).toISOString() } });
    h.connectExtension({ platform: "mac", features: ["focus", "probe"] });
    expect(h.relay.status()).not.toHaveProperty("refused");
    expect(h.relay.status()).not.toHaveProperty("replacedAt");
    for (let index = 0; index < 7; index += 1) {
      h.clock += 1_000;
      h.connectExtension({ platform: "mac", features: ["focus", "probe"] });
    }
    const replaced = h.relay.status().replacedAt!;
    expect(replaced).toHaveLength(5);
    expect(replaced.at(-1)).toBe(new Date(h.clock).toISOString());
  });
});

describe("browser relay archive notices (D2)", () => {
  it("retires an offline archive before reopening and lets the restored session end again", async () => {
    const h = harness();
    const first = h.connectExtension();
    first.prepareShare("thread-a", "agent-one", "first");
    await settle();
    first.shareUserTab("thread-a", "https://example.org");
    h.disconnectExtension();
    h.relay.threadEnded("thread-a", "archived");
    h.relay.threadResumed("thread-a");
    const next = h.connectExtension();
    next.prepareShare("thread-a", "agent-one", "next");
    await settle();
    expect(next.received.slice(0, 3).map((frame) => frame.type)).toEqual(["welcome", "session.ended", "session.open"]);
    expect(next.shareAnswers()).toEqual([expect.objectContaining({ ok: true })]);
    h.relay.threadEnded("thread-a", "archived");
    expect(next.received.filter((frame) => frame.type === "session.ended")).toHaveLength(2);
  });

  it("tells the extension once that a conversation ended, and queues the notice while Chrome is away", async () => {
    const h = harness();
    const extension = h.connectExtension();
    h.relay.threadEnded("thread-archived", "archived");
    h.relay.threadEnded("thread-archived", "archived");
    expect(extension.received.filter((frame) => frame.type === "session.ended")).toEqual([{ type: "session.ended", session: "thread-archived", reason: "archived" }]);
    h.disconnectExtension();
    h.relay.threadEnded("thread-deleted", "deleted");
    // Restored and archived again: reported again.
    h.relay.threadResumed("thread-archived");
    h.relay.threadEnded("thread-archived", "archived");
    const next = h.connectExtension();
    expect(next.received.filter((frame) => frame.type === "session.ended")).toEqual([
      { type: "session.ended", session: "thread-deleted", reason: "deleted" },
      { type: "session.ended", session: "thread-archived", reason: "archived" },
    ]);
  });

  it("revokes the ended conversation's capabilities", async () => {
    const h = harness();
    h.connectExtension();
    const scope = { sourceId: "agent-one", threadId: "thread-a", turnId: "turn-a" };
    h.live.add("turn-a");
    const minted = h.relay.mint(scope);
    expect(minted.status).toBe("connected");
    h.live.delete("turn-a");
    h.relay.threadEnded("thread-a", "archived");
    expect(h.relay.acceptsCapability((minted as { capability: string }).capability)).toBe(false);
  });
});

describe("extension frame parsing", () => {
  it("accepts the v1 vocabulary strictly and ignores unknown frame types", () => {
    expect(parseExtensionFrame(JSON.stringify({ type: "hello", protocol: 1, extension: { version: "1.0.0" } })))
      .toEqual({ type: "hello", protocol: 1, extension: { version: "1.0.0" } });
    expect(parseExtensionFrame(JSON.stringify({ type: "hello", protocol: 1, extension: { version: "1.1.0", platform: "mac", features: ["focus", "teleport"] } })))
      .toEqual({ type: "hello", protocol: 1, extension: { version: "1.1.0", platform: "mac", features: ["focus"] } });
    expect(parseExtensionFrame(JSON.stringify({ type: "hello", protocol: 1, extension: { version: "1.1.0", platform: "beos" } })))
      .toEqual({ type: "hello", protocol: 1, extension: { version: "1.1.0" } });
    // A build fingerprint is kept only when it is one; anything else is ignored, never fatal.
    const build = "0123456789abcdef".repeat(4);
    expect(parseExtensionFrame(JSON.stringify({ type: "hello", protocol: 1, extension: { version: "1.3.0", features: ["focus"], build } })))
      .toEqual({ type: "hello", protocol: 1, extension: { version: "1.3.0", features: ["focus"], build } });
    for (const odd of [build.toUpperCase(), build.slice(1), `${build}0`, 42, null, { build }, ["x"], ""]) {
      expect(parseExtensionFrame(JSON.stringify({ type: "hello", protocol: 1, extension: { version: "1.3.0", build: odd } })))
        .toEqual({ type: "hello", protocol: 1, extension: { version: "1.3.0" } });
    }
    // A layout is kept only beside a well-formed build, and only a known one.
    for (const layout of ["flat", "versioned"] as const) {
      expect(parseExtensionFrame(JSON.stringify({ type: "hello", protocol: 1, extension: { version: "1.4.0", build, layout } })))
        .toEqual({ type: "hello", protocol: 1, extension: { version: "1.4.0", build, layout } });
      expect(parseExtensionFrame(JSON.stringify({ type: "hello", protocol: 1, extension: { version: "1.4.0", layout } })))
        .toEqual({ type: "hello", protocol: 1, extension: { version: "1.4.0" } });
    }
    for (const odd of ["Versioned", "b/", "/Users/example/chrome", 1, null, ["flat"], {}]) {
      expect(parseExtensionFrame(JSON.stringify({ type: "hello", protocol: 1, extension: { version: "1.4.0", build, layout: odd } })))
        .toEqual({ type: "hello", protocol: 1, extension: { version: "1.4.0", build } });
    }
    expect(parseExtensionFrame(JSON.stringify({ type: "focus.result", session: "thread-a", requestId: "R", ok: true, active: true, windowFocused: false })))
      .toEqual({ type: "focus.result", session: "thread-a", requestId: "R", ok: true, active: true, windowFocused: false });
    expect(parseExtensionFrame(JSON.stringify({ type: "takeover", session: "thread-a", targetId: "T", active: true })))
      .toEqual({ type: "takeover", session: "thread-a", targetId: "T", active: true });
    expect(parseExtensionFrame(JSON.stringify({ type: "handoff.resolve", session: "thread-a", handoffId: "H", outcome: "cancelled" })))
      .toEqual({ type: "handoff.resolve", session: "thread-a", handoffId: "H", outcome: "cancelled" });
    expect(() => parseExtensionFrame(JSON.stringify({ type: "handoff.resolve", session: "thread-a", handoffId: "H", outcome: "timeout" }))).toThrow(BrowserProtocolError);
    expect(parseExtensionFrame(JSON.stringify({ type: "hello", protocol: 1, extension: { version: "1.2.0", features: ["focus", "share"] } })))
      .toEqual({ type: "hello", protocol: 1, extension: { version: "1.2.0", features: ["focus", "share"] } });
    expect(parseExtensionFrame(JSON.stringify({ type: "share.prepare", session: "thread-a", sourceId: "agent-one", requestId: "share-1" })))
      .toEqual({ type: "share.prepare", session: "thread-a", sourceId: "agent-one", requestId: "share-1" });
    expect(parseExtensionFrame(JSON.stringify({ type: "future.feature", anything: 1 }))).toBeUndefined();
    expect(parseExtensionFrame(JSON.stringify({ type: "probe.result", requestId: "P", permissions: null, hostAccess: "unknown" })))
      .toEqual({ type: "probe.result", requestId: "P", permissions: null, hostAccess: "unknown" });
    for (const bad of [
      "not json",
      JSON.stringify({ type: "hello", protocol: "1", extension: { version: "1" } }),
      JSON.stringify({ type: "cdp", session: "has space", message: { id: 1 } }),
      JSON.stringify({ type: "cdp", session: "thread-a", message: { id: -1 } }),
      JSON.stringify({ type: "cdp", session: "thread-a", message: { params: {} } }),
      JSON.stringify({ type: "cdp", session: "thread-a", message: { method: "X", params: [] } }),
      JSON.stringify({ type: "takeover", session: "thread-a", targetId: "T", active: "yes" }),
      JSON.stringify({ type: "focus.result", session: "thread-a", requestId: "R", ok: "yes" }),
      JSON.stringify({ type: "focus.result", session: "thread-a", requestId: "R", ok: false, error: { code: "Not a code!" } }),
      JSON.stringify(["hello"]),
      JSON.stringify({ type: "probe.result", requestId: "P", hostAccess: "all" }),
      JSON.stringify({ type: "probe.result", requestId: "P", permissions: ["tabs"], hostAccess: "maybe" }),
      JSON.stringify({ type: "probe.result", requestId: "P", permissions: ["not a permission!"], hostAccess: "all" }),
      JSON.stringify({ type: "share.prepare", session: "thread-a", sourceId: "agent-one", requestId: "has space" }),
      JSON.stringify({ type: "share.prepare", session: "thread-a", requestId: "share-1" }),
    ]) {
      expect(() => parseExtensionFrame(bad), bad).toThrow(BrowserProtocolError);
    }
  });
});

describe("sharing a tab from the side panel", () => {
  it("announces the share feature and opens an eligible conversation's session without any agent", async () => {
    const h = harness();
    const extension = h.connectExtension({ features: ["focus"] });
    expect(extension.received[0]).toEqual({ type: "welcome", protocol: 1, heartbeatMs: 20_000, features: ["share"] });
    extension.prepareShare("thread-a", "agent-one", "share-1");
    await settle();
    // The conversation's group is opened the same way an agent opens it: session.open, then auto-attach.
    expect(extension.received.map((frame) => frame.type)).toContain("session.open");
    expect(extension.cdpCommands("thread-a").map((message) => message.method)).toEqual(["Target.setAutoAttach"]);
    expect(extension.shareAnswers()).toEqual([{ type: "share.ready", session: "thread-a", requestId: "share-1", ok: true }]);
    // The tab the extension then groups is a shared tab of the conversation: counted, never anyone's active tab.
    const shared = extension.shareUserTab("thread-a", "http://127.0.0.1:4000/layout");
    await settle();
    expect(h.relay.status().groups).toEqual([expect.objectContaining({ threadId: "thread-a", tabCount: 1, sharedTabCount: 1, agentConnected: false })]);
    expect((await h.relay.threadDetail("thread-a")).tabs).toEqual([expect.objectContaining({ targetId: shared.targetId, origin: "user", active: false })]);
    // A second share for an open session answers at once and opens nothing new.
    extension.prepareShare("thread-a", "agent-one", "share-2");
    await settle();
    expect(extension.received.filter((frame) => frame.type === "session.open")).toHaveLength(1);
    expect(extension.shareAnswers().at(-1)).toEqual({ type: "share.ready", session: "thread-a", requestId: "share-2", ok: true });
  });

  it("lets an agent discover a tab shared before its first browse, and use it only after selecting it", async () => {
    const h = harness();
    h.live.add(scopeA.turnId);
    const extension = h.connectExtension();
    extension.prepareShare("thread-a", "agent-one", "share-1");
    await settle();
    const shared = extension.shareUserTab("thread-a", "http://127.0.0.1:4000/layout");
    await settle();
    const minted = h.relay.mint(scopeA);
    const described = await h.relay.describe((minted as { capability: string }).capability);
    expect(described.tabs).toEqual([expect.objectContaining({ targetId: shared.targetId, shared: true, origin: "user", active: false })]);
    const agent = await h.agent(scopeA);
    const { pages } = await agentBrowserConnect(agent);
    // The agent's first page is its own, never the shared one (R6).
    expect(pages).toHaveLength(1);
    expect(pages[0]!.targetId).not.toBe(shared.targetId);
    await expect(agent.command("Browser.getVersion")).resolves.toMatchObject({ error: { message: SHARED_CHROME_TABS_CHANGED } });
    agent.close();
    const reconnected = await h.agent(scopeA);
    const { pages: listed } = await agentBrowserConnect(reconnected);
    expect(listed.map((page) => page.targetId)).toEqual([pages[0]!.targetId, shared.targetId]);
    await reconnected.ok("Page.bringToFront", undefined, shared.sessionId);
    expect((await h.relay.describe((minted as { capability: string }).capability)).tabs.find((tab) => tab.targetId === shared.targetId))
      .toMatchObject({ shared: false, active: true });
  });

  it("refuses a conversation the console does not let the panel share, and reports a session that cannot open", async () => {
    const h = harness();
    const extension = h.connectExtension();
    extension.prepareShare("thread-a", "source-b", "wrong-source");
    extension.prepareShare("thread-archived", "agent-one", "archived");
    await settle();
    expect(extension.shareAnswers()).toEqual([
      { type: "share.ready", session: "thread-a", requestId: "wrong-source", ok: false, error: { code: "thread_unavailable" } },
      { type: "share.ready", session: "thread-archived", requestId: "archived", ok: false, error: { code: "thread_unavailable" } },
    ]);
    expect(extension.received.some((frame) => frame.type === "session.open")).toBe(false);
    extension.failOpen = "No window to open the group in.";
    extension.prepareShare("thread-b", "agent-one", "fails");
    await settle();
    expect(extension.shareAnswers().at(-1)).toEqual({ type: "share.ready", session: "thread-b", requestId: "fails", ok: false, error: { code: "open_failed" } });
  });

  it("reopens a restored thread on the same connection without resurrecting its old tabs", async () => {
    const h = harness();
    const extension = h.connectExtension();
    extension.prepareShare("thread-a", "agent-one", "first");
    await settle();
    extension.shareUserTab("thread-a", "https://example.org");
    await settle();
    h.relay.threadEnded("thread-a", "archived");
    h.relay.threadResumed("thread-a");
    extension.prepareShare("thread-a", "agent-one", "restored");
    await settle();
    expect(extension.received.filter((frame) => frame.type === "session.open")).toHaveLength(2);
    expect(extension.shareAnswers().at(-1)).toMatchObject({ ok: true, requestId: "restored" });
    expect((await h.relay.threadDetail("thread-a")).tabs).toEqual([]);
  });

  it("cancels a pending open on archive and rechecks eligibility immediately before ready", async () => {
    const h = harness();
    const extension = h.connectExtension();
    extension.holdCommands = true;
    extension.prepareShare("thread-a", "agent-one", "pending");
    await settle();
    h.relay.threadEnded("thread-a", "archived");
    h.relay.threadResumed("thread-a");
    await settle();
    expect(extension.shareAnswers()).toEqual([expect.objectContaining({ ok: false, requestId: "pending" })]);
    extension.holdCommands = false;
    extension.prepareShare("thread-a", "agent-one", "check-again");
    await Promise.resolve(); // prepare accepted; still waiting for the extension
    h.shareable.clear();
    await settle();
    expect(extension.shareAnswers().at(-1)).toMatchObject({ ok: false, error: { code: "thread_unavailable" } });
  });

  it("never answers a share on a newer extension connection", async () => {
    const h = harness();
    const first = h.connectExtension();
    first.holdCommands = true;
    first.prepareShare("thread-a", "agent-one", "share-1");
    await settle();
    const second = h.connectExtension();
    await settle();
    expect(first.shareAnswers()).toEqual([]);
    expect(second.shareAnswers()).toEqual([]);
  });
});
