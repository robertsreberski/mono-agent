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
  clock: number;
  extension?: FakeExtension;
  handle?: ExtensionHandle;
  connectExtension(): FakeExtension;
  disconnectExtension(): void;
  agent(scope: BrowserTurnScope): Promise<CdpClient>;
}

function harness(): Harness {
  const live = new Set<string>();
  const statuses: WebBrowserStatus[] = [];
  const state: Partial<Harness> & { clock: number } = { clock: 1_000_000 };
  const relay = new BrowserRelay({
    assertTurn: (scope) => {
      if (!live.has(scope.turnId)) throw new WebConsoleError("console_tool_revoked", "The originating turn is no longer writable.", 403);
    },
    group: (threadId) => ({ title: `mono · ${threadId}` }),
    onStatus: (status) => statuses.push(status),
    now: () => state.clock,
  });
  relays.push(relay);
  const h = Object.assign(state, {
    relay, live, statuses,
    connectExtension(): FakeExtension {
      let handle: ExtensionHandle | undefined;
      const extension = new FakeExtension((frame) => queueMicrotask(() => handle?.receive(frame)));
      handle = relay.attachExtension({ send: (frame) => extension.receive(frame), close: () => undefined }, "0.0.0-test");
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
    expect(SHARED_CHROME_DISCONNECTED).toContain("env -u AGENT_BROWSER_CDP agent-browser");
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
    expect(h.statuses.at(-1)).toEqual({ connected: true, extension: { version: "0.0.0-test", protocol: 1, connectedAt: new Date(1_000_000).toISOString() }, groups: [] });
    const agent = await h.agent(scopeA);
    await agentBrowserConnect(agent);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(h.statuses.at(-1)?.groups).toEqual([{ threadId: "thread-a", tabCount: 1, sharedTabCount: 0, agentConnected: true, driver: "idle" }]);
    h.disconnectExtension();
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(h.statuses.at(-1)).toMatchObject({ connected: false, extension: null });
  });
});

describe("extension frame parsing", () => {
  it("accepts the v1 vocabulary strictly and ignores unknown frame types", () => {
    expect(parseExtensionFrame(JSON.stringify({ type: "hello", protocol: 1, extension: { version: "1.0.0" } })))
      .toEqual({ type: "hello", protocol: 1, extension: { version: "1.0.0" } });
    expect(parseExtensionFrame(JSON.stringify({ type: "takeover", session: "thread-a", targetId: "T", active: true })))
      .toEqual({ type: "takeover", session: "thread-a", targetId: "T", active: true });
    expect(parseExtensionFrame(JSON.stringify({ type: "future.feature", anything: 1 }))).toBeUndefined();
    for (const bad of [
      "not json",
      JSON.stringify({ type: "hello", protocol: "1", extension: { version: "1" } }),
      JSON.stringify({ type: "cdp", session: "has space", message: { id: 1 } }),
      JSON.stringify({ type: "cdp", session: "thread-a", message: { id: -1 } }),
      JSON.stringify({ type: "cdp", session: "thread-a", message: { params: {} } }),
      JSON.stringify({ type: "cdp", session: "thread-a", message: { method: "X", params: [] } }),
      JSON.stringify({ type: "takeover", session: "thread-a", targetId: "T", active: "yes" }),
      JSON.stringify(["hello"]),
    ]) {
      expect(() => parseExtensionFrame(bad), bad).toThrow(BrowserProtocolError);
    }
  });
});
