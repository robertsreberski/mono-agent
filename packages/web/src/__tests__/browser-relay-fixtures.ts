import type { AgentHandle, AgentLink } from "../browser-relay/conversation-session.js";
import type { CdpMessage, ExtensionFrame, RelayFrame } from "../browser-relay/protocol.js";

/**
 * An in-memory "mono-agent for Chrome" for relay tests. Each session behaves
 * like Playwright's extension protocol v3 on top of `chrome.debugger`: it
 * announces its tabs after `Target.setAutoAttach`, announces a created tab
 * before answering `Target.createTarget`, and cannot run any other
 * browser-level command (the 02b probe: "Not allowed").
 */
export interface FakeTab {
  readonly targetId: string;
  readonly sessionId: string;
  url: string;
  title: string;
  typed: string;
  readonly origin: "agent" | "user";
  readonly openerId?: string;
}

interface FakeSession {
  readonly tabs: Map<string, FakeTab>;
  group: { readonly title: string; readonly color?: string };
  autoAttach: boolean;
}

export class FakeExtension {
  readonly received: RelayFrame[] = [];
  readonly sessions = new Map<string, FakeSession>();
  /** Commands the fake leaves unanswered while set (to test mid-command disconnects). */
  holdCommands = false;
  failOpen: string | undefined;
  private nextTab = 1;

  constructor(private readonly toRelay: (frame: ExtensionFrame) => void) {}

  hello(protocol = 1, features?: readonly ("focus" | "probe" | "share")[]): void {
    this.toRelay({ type: "hello", protocol, extension: { version: "0.0.0-test", ...(features === undefined ? {} : { platform: "mac" as const, features }) } });
  }

  /** Called with every frame the relay sends; answers asynchronously like a real socket. */
  receive(frame: RelayFrame): void {
    this.received.push(frame);
    queueMicrotask(() => this.handle(frame));
  }

  cdpCommands(session?: string): CdpMessage[] {
    return this.received.flatMap((frame) => frame.type === "cdp" && (session === undefined || frame.session === session) ? [frame.message] : []);
  }

  /** The user pressed Share in the side panel (relay feature `share`). */
  prepareShare(session: string, sourceId: string, requestId: string): void {
    this.toRelay({ type: "share.prepare", session, sourceId, requestId });
  }

  /** The relay's answers to `share.prepare`. */
  shareAnswers(): Array<Extract<RelayFrame, { type: "share.ready" }>> {
    return this.received.flatMap((frame) => frame.type === "share.ready" ? [frame] : []);
  }

  /** The user drags a tab into the conversation's group. */
  shareUserTab(session: string, url: string): FakeTab {
    const state = this.sessionState(session);
    const tab = this.addTab(state, url, "user");
    if (state.autoAttach) this.attached(session, tab);
    return tab;
  }

  /** A page in `openerId` opens a popup; it joins the opener's group. */
  openPopup(session: string, openerId: string, url: string): FakeTab {
    const state = this.sessionState(session);
    const tab = this.addTab(state, url, "agent", openerId);
    if (state.autoAttach) this.attached(session, tab, false);
    return tab;
  }

  closeTab(session: string, targetId: string): void {
    const state = this.sessionState(session);
    const tab = state.tabs.get(targetId);
    if (tab === undefined) return;
    state.tabs.delete(targetId);
    this.send(session, { method: "Target.detachedFromTarget", params: { sessionId: tab.sessionId, targetId } });
  }

  takeover(session: string, targetId: string, active: boolean): void {
    this.toRelay({ type: "takeover", session, targetId, active });
  }

  tab(session: string, targetId: string): FakeTab {
    const tab = this.sessions.get(session)?.tabs.get(targetId);
    if (tab === undefined) throw new Error(`no tab ${targetId}`);
    return tab;
  }

  private sessionState(session: string): FakeSession {
    let state = this.sessions.get(session);
    if (state === undefined) {
      state = { tabs: new Map(), group: { title: "" }, autoAttach: false };
      this.sessions.set(session, state);
    }
    return state;
  }

  private handle(frame: RelayFrame): void {
    if (frame.type === "session.ended") this.sessions.delete(frame.session);
    if (frame.type === "session.open") {
      if (this.failOpen !== undefined) {
        this.toRelay({ type: "session.error", session: frame.session, error: { message: this.failOpen } });
        return;
      }
      const state = this.sessionState(frame.session);
      state.group = frame.group;
      state.autoAttach = false;
      this.toRelay({ type: "session.opened", session: frame.session });
      return;
    }
    if (frame.type === "cdp" && !this.holdCommands) this.command(frame.session, frame.message);
    if (frame.type === "probe" && this.probeAnswer !== undefined) {
      this.toRelay({ type: "probe.result", requestId: frame.requestId, ...this.probeAnswer });
    }
    if (frame.type === "focus") {
      const tab = this.sessions.get(frame.session)?.tabs.get(frame.targetId);
      this.toRelay(tab === undefined
        ? { type: "focus.result", session: frame.session, requestId: frame.requestId, ok: false, error: { code: "tab_not_found" } }
        : { type: "focus.result", session: frame.session, requestId: frame.requestId, ok: true, active: true, windowFocused: this.windowFocused });
    }
  }

  /** What the fake reports for the window after a focus request. */
  windowFocused = true;
  /** The fake's answer to the connection test; `undefined` leaves it unanswered. */
  probeAnswer: { permissions: string[] | null; hostAccess: "all" | "some" | "none" | "unknown" } | undefined = { permissions: ["tabs", "debugger"], hostAccess: "all" };

  private command(session: string, message: CdpMessage): void {
    const state = this.sessionState(session);
    const id = message.id!;
    const reply = (result: Record<string, unknown>): void => this.send(session, { id, result, ...(message.sessionId === undefined ? {} : { sessionId: message.sessionId }) });
    const fail = (text: string): void => this.send(session, { id, error: { code: -32000, message: text }, ...(message.sessionId === undefined ? {} : { sessionId: message.sessionId }) });
    const params = message.params ?? {};
    if (message.sessionId === undefined) {
      switch (message.method) {
        case "Target.setAutoAttach":
          state.autoAttach = true;
          for (const tab of state.tabs.values()) this.attached(session, tab);
          reply({});
          return;
        case "Target.createTarget": {
          const tab = this.addTab(state, String(params.url), "agent");
          this.attached(session, tab);
          reply({ targetId: tab.targetId });
          return;
        }
        case "Target.closeTarget":
          this.closeTab(session, String(params.targetId));
          reply({ success: true });
          return;
        case "Target.activateTarget":
          reply({});
          return;
        default:
          fail(`No attached tab to forward browser-level command: ${String(message.method)}`);
          return;
      }
    }
    const tab = [...state.tabs.values()].find((candidate) => candidate.sessionId === message.sessionId);
    if (tab === undefined) {
      fail(`No tab found for sessionId: ${message.sessionId}`);
      return;
    }
    switch (message.method) {
      case "Page.navigate":
        tab.url = String(params.url);
        tab.title = `fixture ${new URL(tab.url).pathname.replace(/\W/gu, "")}`;
        tab.typed = "";
        reply({ frameId: tab.targetId, loaderId: "loader" });
        return;
      case "Runtime.evaluate": {
        const expression = String(params.expression);
        if (expression === "document.title") reply({ result: { type: "string", value: tab.title } });
        else if (expression === "location.href") reply({ result: { type: "string", value: tab.url } });
        else if (expression === "1") reply({ result: { type: "number", value: 1 } });
        else reply({ result: { type: "undefined" } });
        return;
      }
      case "Input.insertText":
        tab.typed += String(params.text);
        reply({});
        return;
      case "Input.dispatchMouseEvent":
        if (params.type === "mouseReleased") tab.title = `clicked ${tab.typed}`;
        reply({});
        return;
      case "Target.getTargetInfo":
        reply({ targetInfo: { targetId: tab.targetId, type: "page", title: tab.title, url: tab.url, attached: true } });
        return;
      case "Page.captureScreenshot":
        // A synthetic JPEG: its SOI marker and nothing that came from a real page.
        reply({ data: Buffer.from([0xff, 0xd8, 0xff, 0xe0, ...Buffer.from(`synthetic ${tab.targetId}`), 0xff, 0xd9]).toString("base64") });
        return;
      case "Accessibility.getFullAXTree":
        reply({ nodes: [{ nodeId: "1", role: { type: "role", value: "heading" }, name: { type: "computedString", value: tab.title } }] });
        return;
      default:
        reply({});
    }
  }

  private addTab(state: FakeSession, url: string, origin: "agent" | "user", openerId?: string): FakeTab {
    const index = this.nextTab++;
    const tab: FakeTab = { targetId: `TARGET-${String(index)}`, sessionId: `pw-tab-${String(index)}`, url, title: "", typed: "", origin, ...(openerId === undefined ? {} : { openerId }) };
    state.tabs.set(tab.targetId, tab);
    return tab;
  }

  private attached(session: string, tab: FakeTab, withOrigin = true): void {
    this.send(session, {
      method: "Target.attachedToTarget",
      params: {
        sessionId: tab.sessionId,
        targetInfo: { targetId: tab.targetId, type: "page", title: tab.title, url: tab.url, attached: true, ...(tab.openerId === undefined ? {} : { openerId: tab.openerId }) },
        waitingForDebugger: false,
        ...(withOrigin ? { tabOrigin: tab.origin } : {}),
      },
    });
  }

  private send(session: string, message: CdpMessage): void {
    this.toRelay({ type: "cdp", session, message });
  }
}

/** A scripted CDP client: what agent-browser does on the wire, one command at a time. */
export class CdpClient {
  readonly events: CdpMessage[] = [];
  closed: { code: number; reason: string } | undefined;
  private readonly pending = new Map<number, (message: CdpMessage) => void>();
  private nextId = 1;
  private handle: AgentHandle | undefined;

  readonly link: AgentLink = {
    send: (message) => {
      if (message.id !== undefined && this.pending.has(message.id)) {
        const resolve = this.pending.get(message.id)!;
        this.pending.delete(message.id);
        resolve(message);
        return;
      }
      this.events.push(message);
    },
    close: (code, reason) => { this.closed = { code, reason }; },
  };

  attach(handle: AgentHandle | undefined): this {
    if (handle === undefined) throw new Error("relay refused the agent");
    this.handle = handle;
    return this;
  }

  /** Send a raw message with a chosen id (for id-collision tests). */
  sendRaw(message: Record<string, unknown>): Promise<CdpMessage> {
    return new Promise((resolve) => {
      this.pending.set(message.id as number, resolve);
      this.handle!.receive(message);
    });
  }

  command(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<CdpMessage> {
    const id = this.nextId++;
    return this.sendRaw({ id, method, ...(params === undefined ? {} : { params }), ...(sessionId === undefined ? {} : { sessionId }) });
  }

  /** Like `command`, but a CDP error rejects. */
  async ok(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<Record<string, unknown>> {
    const response = await this.command(method, params, sessionId);
    if (response.error !== undefined) throw new Error(`${method}: ${response.error.message}`);
    return response.result ?? {};
  }

  eventsNamed(method: string): CdpMessage[] {
    return this.events.filter((event) => event.method === method);
  }

  close(): void {
    this.handle?.close();
  }
}

/**
 * agent-browser 0.33.1's connect sequence, as recorded by spike 02a/02b:
 * discover, list, attach every page (or create one), then set up the first.
 */
export async function agentBrowserConnect(client: CdpClient): Promise<{ readonly pages: Array<{ targetId: string; sessionId: string; url: string }> }> {
  await client.ok("Target.setDiscoverTargets", { discover: true });
  const { targetInfos } = await client.ok("Target.getTargets") as { targetInfos: Array<{ targetId: string; type: string; url: string }> };
  const pages: Array<{ targetId: string; sessionId: string; url: string }> = [];
  if (targetInfos.length === 0) {
    const { targetId } = await client.ok("Target.createTarget", { url: "about:blank" }) as { targetId: string };
    const { sessionId } = await client.ok("Target.attachToTarget", { targetId, flatten: true }) as { sessionId: string };
    pages.push({ targetId, sessionId, url: "about:blank" });
  } else {
    for (const info of targetInfos) {
      const { sessionId } = await client.ok("Target.attachToTarget", { targetId: info.targetId, flatten: true }) as { sessionId: string };
      pages.push({ targetId: info.targetId, sessionId, url: info.url });
    }
  }
  const active = pages[0]!.sessionId;
  await client.ok("Runtime.evaluate", { expression: "1", returnByValue: true }, active);
  for (const method of ["Page.enable", "Runtime.enable", "Network.enable"]) await client.ok(method, undefined, active);
  await client.ok("Target.setAutoAttach", { autoAttach: true, flatten: true, waitForDebuggerOnStart: true }, active);
  await client.ok("Runtime.runIfWaitingForDebugger", undefined, active);
  return { pages };
}

export async function settle(): Promise<void> {
  for (let index = 0; index < 5; index += 1) await new Promise((resolve) => setImmediate(resolve));
}
