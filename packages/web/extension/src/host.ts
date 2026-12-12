import { RelayConnection } from "./connection.js";
import { cropBox } from "./pick-dom.js";
import {
  AGENT_ACTIVE_MS, BROWSER_EXTENSION_FEATURES, DEBUGGER_IDLE_MS, DEFAULT_CONSOLE_URL, firstFreeColor, isGroupColor,
  normalizeConsoleUrl, STORAGE_CONSOLE_URL,
  type BrowserGroupColor, type CdpMessage, type ConnectionState, type ContentHello, type ContentToWorker,
  type OverlayState, type PanelPick, type PanelToWorker, type PickState, type RelayFrame, type WorkerToContent, type WorkerToPanel,
} from "./shared.js";
import { TakeoverTracker } from "./takeover.js";

/**
 * The service worker's state: one conversation ("session") per console thread,
 * each owning one Chrome tab group, and the tabs in those groups.
 *
 * - Group membership is ownership. A tab an agent opens is created in the
 *   group; a tab the user drags in is shared with that conversation; a tab
 *   dragged out (or closed) leaves it. Popups follow their opener.
 * - Each owned tab is exposed to the relay as a flat CDP session (`tab-<id>`)
 *   announced with `Target.attachedToTarget`. Its `chrome.debugger` attaches
 *   only when an agent command needs it and detaches after a minute without
 *   one (D8), so Chrome's "is debugging this browser" bar shows only while an
 *   agent works. A detach (idle, the user cancelling that bar, a crash) keeps
 *   the session: the next command attaches again and replays the agent's
 *   `*.enable` and auto-attach commands first (R2).
 * - State that must outlive the worker (Chrome stops idle MV3 workers) is in
 *   `chrome.storage.session`; the thread → group map is in
 *   `chrome.storage.local`, so a restarted browser re-associates its restored
 *   groups by title.
 */

const STORAGE_SESSIONS = "sessions";
const STORAGE_TABS = "tabs";
const STORAGE_HANDOFFS = "handoffs";
const CDP_ERROR = -32000;
const DEBUGGER_PROTOCOL = "1.3";
/** Commands whose effect a re-attached debugger must restore before the agent's next command. */
const STICKY_METHODS = new Set([
  "Page.enable", "Runtime.enable", "Network.enable", "DOM.enable", "CSS.enable", "Accessibility.enable", "Log.enable",
  "Inspector.enable", "Page.setLifecycleEventsEnabled", "Target.setAutoAttach", "Emulation.setDeviceMetricsOverride",
  "Emulation.setUserAgentOverride", "Network.setExtraHTTPHeaders", "Page.setBypassCSP",
]);
/** A tab Chrome groups this soon after it opened, from an agent's tab, is that agent's popup. */
const POPUP_GROUPING_MS = 1_000;
const NON_DEBUGGABLE = /^(?:chrome|chrome-extension|chrome-untrusted|devtools|edge|view-source):/u;

export type TabOrigin = "agent" | "user";

interface SessionRecord {
  readonly thread: string;
  title: string;
  /** The colour the console asked for (its project's), or null for "first free". */
  requestedColor: BrowserGroupColor | null;
  /** The colour the group shows while connected. */
  color: BrowserGroupColor | null;
  groupId: number | null;
  /** The relay asked for target announcements in this connection. */
  autoAttach: boolean;
}

interface TabRecord {
  readonly tabId: number;
  readonly thread: string;
  readonly origin: TabOrigin;
  readonly session: string;
  targetId: string | null;
  attached: boolean;
  attaching: Promise<void> | undefined;
  lastCommand: number;
  inFlight: number;
  idleTimer: ReturnType<typeof setTimeout> | undefined;
  readonly sticky: Map<string, Record<string, unknown> | undefined>;
  readonly children: Set<string>;
}

interface HandoffRecord {
  readonly handoffId: string;
  readonly thread: string;
  readonly reason: string;
  readonly expiresAt: string;
  readonly tabId: number | null;
}

export interface HostOptions {
  readonly version: string;
  readonly now?: () => number;
  readonly WebSocketImpl?: typeof WebSocket;
  readonly debuggerIdleMs?: number;
}

export class ExtensionHost {
  readonly connection: RelayConnection;
  readonly ready: Promise<void>;
  private readonly now: () => number;
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly tabs = new Map<number, TabRecord>();
  private readonly childSessions = new Map<string, number>();
  private readonly handoffs = new Map<string, HandoffRecord>();
  private readonly activity = new Map<number, { until: number; cursor: { x: number; y: number } | null }>();
  /** Tabs this worker is creating for an agent, before their group event arrives. */
  private readonly creating = new Set<number>();
  /** When recent tabs were created, to tell an agent's popup from a tab the user drags in. */
  private readonly opened = new Map<number, number>();
  private readonly takeover: TakeoverTracker;
  private readonly panels = new Set<chrome.runtime.Port>();
  private pickToggle = false;
  private groupQueue: Promise<unknown> = Promise.resolve();
  private readonly debuggerIdleMs: number;

  constructor(options: HostOptions) {
    this.now = options.now ?? Date.now;
    this.debuggerIdleMs = options.debuggerIdleMs ?? DEBUGGER_IDLE_MS;
    this.takeover = new TakeoverTracker({
      now: this.now,
      announce: (tabId, active) => {
        const tab = this.tabs.get(tabId);
        if (tab?.targetId != null) this.connection.send({ type: "takeover", session: tab.thread, targetId: tab.targetId, active });
      },
      changed: (tabId) => void this.pushOverlay(tabId),
    });
    this.connection = new RelayConnection({
      consoleUrl: () => this.consoleUrl(),
      version: options.version,
      platform: async () => typeof chrome.runtime.getPlatformInfo === "function" ? (await chrome.runtime.getPlatformInfo()).os : undefined,
      features: [...BROWSER_EXTENSION_FEATURES],
      onFrame: (frame) => void this.ready.then(() => this.onFrame(frame)),
      onWelcome: () => void this.ready.then(() => this.onWelcome()),
      onLost: () => void this.ready.then(() => this.onLost()),
      onState: (state) => this.broadcastPanels({ type: "worker.connection", connection: state }),
      ...(options.WebSocketImpl === undefined ? {} : { WebSocketImpl: options.WebSocketImpl }),
    });
    this.ready = this.restore();
  }

  async consoleUrl(): Promise<string> {
    const stored = await chrome.storage.local.get(STORAGE_CONSOLE_URL);
    return normalizeConsoleUrl(stored[STORAGE_CONSOLE_URL]) ?? DEFAULT_CONSOLE_URL;
  }

  connectionState(): ConnectionState {
    return this.connection.current;
  }

  // ---- startup and persistence ----------------------------------------------

  private async restore(): Promise<void> {
    const local = await chrome.storage.local.get(STORAGE_SESSIONS);
    const session = await chrome.storage.session.get([STORAGE_TABS, STORAGE_HANDOFFS]);
    const storedSessions = (local[STORAGE_SESSIONS] ?? {}) as Record<string, Partial<SessionRecord>>;
    const storedTabs = (session[STORAGE_TABS] ?? {}) as Record<string, { thread?: unknown; origin?: unknown }>;
    const storedHandoffs = (session[STORAGE_HANDOFFS] ?? {}) as Record<string, HandoffRecord>;
    // A previous worker's debuggers have no owner now.
    for (const target of await chrome.debugger.getTargets().catch(() => [])) {
      if (target.attached && target.tabId !== undefined) await chrome.debugger.detach({ tabId: target.tabId }).catch(() => undefined);
    }
    const groups = await chrome.tabGroups.query({}).catch(() => [] as chrome.tabGroups.TabGroup[]);
    const claimed = new Set<number>();
    for (const [thread, stored] of Object.entries(storedSessions)) {
      if (typeof stored.title !== "string") continue;
      const record: SessionRecord = {
        thread, title: stored.title,
        requestedColor: isGroupColor(stored.requestedColor) ? stored.requestedColor : null,
        color: isGroupColor(stored.color) ? stored.color : null,
        groupId: null, autoAttach: false,
      };
      let group = typeof stored.groupId === "number" ? groups.find((item) => item.id === stored.groupId) : undefined;
      let restoredAfterRestart = false;
      if (group === undefined) {
        // Group ids change when Chrome restarts and restores its groups: re-associate by exact title.
        const matches = groups.filter((item) => item.title === record.title && !claimed.has(item.id));
        if (matches.length === 1) {
          group = matches[0];
          restoredAfterRestart = true;
        }
      }
      if (group !== undefined && !claimed.has(group.id)) {
        record.groupId = group.id;
        claimed.add(group.id);
        for (const tab of await chrome.tabs.query({ groupId: group.id })) {
          if (tab.id === undefined) continue;
          const known = storedTabs[String(tab.id)];
          const origin: TabOrigin = known?.thread === thread && (known.origin === "agent" || known.origin === "user")
            ? known.origin : restoredAfterRestart ? "agent" : "user";
          this.registerTab(tab.id, thread, origin);
        }
      }
      this.sessions.set(thread, record);
    }
    for (const handoff of Object.values(storedHandoffs)) {
      if (this.sessions.has(handoff.thread)) this.handoffs.set(handoff.handoffId, handoff);
    }
    await this.save();
  }

  private async save(): Promise<void> {
    const sessions: Record<string, Omit<SessionRecord, "thread" | "autoAttach">> = {};
    // Only conversations with a group need to outlive the worker; the relay re-sends
    // `session.open` before it uses any other.
    for (const record of this.sessions.values()) {
      if (record.groupId === null) continue;
      sessions[record.thread] = { title: record.title, requestedColor: record.requestedColor, color: record.color, groupId: record.groupId };
    }
    const tabs: Record<string, { thread: string; origin: TabOrigin }> = {};
    for (const tab of this.tabs.values()) tabs[String(tab.tabId)] = { thread: tab.thread, origin: tab.origin };
    await chrome.storage.local.set({ [STORAGE_SESSIONS]: sessions });
    await chrome.storage.session.set({ [STORAGE_TABS]: tabs, [STORAGE_HANDOFFS]: Object.fromEntries(this.handoffs) });
  }

  // ---- relay frames -----------------------------------------------------------

  private onWelcome(): void {
    // Groups greyed while the console was away get their colour back.
    for (const record of this.sessions.values()) {
      record.autoAttach = false;
      if (record.groupId !== null && record.color !== null) void this.styleGroup(record.groupId, { color: record.color });
    }
  }

  private onLost(): void {
    for (const record of this.sessions.values()) {
      record.autoAttach = false;
      if (record.groupId !== null) void this.styleGroup(record.groupId, { color: "grey" });
    }
    for (const tab of this.tabs.values()) void this.detach(tab, false);
    for (const tabId of [...this.activity.keys()]) this.activity.delete(tabId);
    for (const tabId of this.tabs.keys()) {
      this.takeover.forget(tabId);
      void this.pushOverlay(tabId);
    }
  }

  private onFrame(frame: RelayFrame): void {
    switch (frame.type) {
      case "session.open":
        void this.openSession(frame.session, frame.group.title, frame.group.color ?? null);
        return;
      case "cdp":
        void this.onCdp(frame.session, frame.message);
        return;
      case "activity":
        this.onActivity(frame.session, frame.targetId, frame.kind, frame.x, frame.y);
        return;
      case "handoff":
        void this.onHandoff(frame.session, frame.handoffId, frame.reason, frame.expiresAt, frame.targetId);
        return;
      case "handoff.ended":
        void this.endHandoff(frame.handoffId);
        return;
      case "session.ended":
        void this.endSession(frame.session);
        return;
      case "focus":
        void this.onFocus(frame.session, frame.requestId, frame.targetId);
        return;
      case "probe":
        void this.onProbe(frame.requestId);
        return;
      default:
    }
  }

  private async openSession(thread: string, title: string, color: BrowserGroupColor | null): Promise<void> {
    const existing = this.sessions.get(thread);
    const record: SessionRecord = existing ?? { thread, title, requestedColor: color, color: null, groupId: null, autoAttach: false };
    record.title = title;
    record.requestedColor = color;
    record.autoAttach = false;
    this.sessions.set(thread, record);
    if (record.groupId !== null) {
      const group = await chrome.tabGroups.get(record.groupId).catch(() => undefined);
      if (group === undefined) {
        record.groupId = null;
      } else {
        record.color = color ?? record.color ?? await this.freeColor(group.windowId, group.id);
        await this.styleGroup(record.groupId, { title, color: record.color });
      }
    }
    await this.save();
    this.connection.send({ type: "session.opened", session: thread });
  }

  /** D2: the conversation was archived or deleted; its group turns grey and keeps its tabs. */
  private async endSession(thread: string): Promise<void> {
    const record = this.sessions.get(thread);
    if (record === undefined) return;
    for (const tab of [...this.tabs.values()]) {
      if (tab.thread !== thread) continue;
      await this.detach(tab, false);
      this.forgetTab(tab.tabId);
    }
    for (const handoff of [...this.handoffs.values()]) if (handoff.thread === thread) this.handoffs.delete(handoff.handoffId);
    this.sessions.delete(thread);
    if (record.groupId !== null) await this.styleGroup(record.groupId, { color: "grey" });
    await this.save();
  }

  private onActivity(thread: string, targetId: string, _kind: string, x: number | undefined, y: number | undefined): void {
    const tab = this.tabByTarget(thread, targetId);
    if (tab === undefined) return;
    const previous = this.activity.get(tab.tabId);
    const cursor = x !== undefined && y !== undefined ? { x, y } : previous?.cursor ?? null;
    this.activity.set(tab.tabId, { until: this.now() + AGENT_ACTIVE_MS, cursor });
    void this.pushOverlay(tab.tabId);
  }

  // ---- CDP ------------------------------------------------------------------

  private reply(thread: string, id: number, sessionId: string | undefined, outcome: { result: Record<string, unknown> } | { error: { code: number; message: string } }): void {
    this.connection.send({ type: "cdp", session: thread, message: { id, ...outcome, ...(sessionId === undefined ? {} : { sessionId }) } });
  }

  private async onCdp(thread: string, message: CdpMessage): Promise<void> {
    if (message.id === undefined || message.method === undefined) return;
    const { id, method, sessionId } = message;
    const params = message.params ?? {};
    const fail = (text: string): void => this.reply(thread, id, sessionId, { error: { code: CDP_ERROR, message: text } });
    const record = this.sessions.get(thread);
    if (record === undefined) {
      fail("mono-agent for Chrome has no tab group for this conversation; reconnect.");
      return;
    }
    try {
      if (sessionId === undefined) {
        this.reply(thread, id, undefined, { result: await this.browserCommand(record, method, params) });
        return;
      }
      const tab = this.tabBySession(thread, sessionId);
      if (tab === undefined) {
        fail(`No tab found for sessionId: ${sessionId}`);
        return;
      }
      const child = sessionId === tab.session ? undefined : sessionId;
      if (child === undefined && method === "Target.getTargetInfo") {
        this.reply(thread, id, sessionId, { result: { targetInfo: await this.targetInfo(tab) } });
        return;
      }
      if (method === "Page.captureScreenshot") {
        // A picture of a tab leaves Chrome only while the tab is in this
        // conversation's group, checked with Chrome itself when the command
        // arrives and again before the image is sent: a tab dragged out of
        // the group is never captured on the strength of a late tab event.
        if (!await this.inOwnGroup(tab)) {
          fail("That tab is no longer in this conversation's group.");
          return;
        }
        const result = await this.tabCommand(tab, child, method, params);
        if (!await this.inOwnGroup(tab)) {
          fail("That tab is no longer in this conversation's group.");
          return;
        }
        this.reply(thread, id, sessionId, { result });
        return;
      }
      this.reply(thread, id, sessionId, { result: await this.tabCommand(tab, child, method, params) });
    } catch (error) {
      const cdp = cdpError(error);
      this.reply(thread, id, sessionId, { error: cdp });
    }
  }

  private async browserCommand(record: SessionRecord, method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    switch (method) {
      case "Target.setAutoAttach": {
        record.autoAttach = params.autoAttach === true;
        if (record.autoAttach) {
          for (const tab of [...this.tabs.values()]) if (tab.thread === record.thread) await this.announce(tab);
        }
        return {};
      }
      case "Target.createTarget": {
        if (typeof params.url !== "string") throw cdpFailure("Target.createTarget needs a url.");
        const tab = await this.createTab(record, params.url, params.background === true);
        await this.announce(tab);
        return { targetId: tab.targetId };
      }
      case "Target.closeTarget": {
        const tab = typeof params.targetId === "string" ? this.tabByTarget(record.thread, params.targetId) : undefined;
        if (tab === undefined) throw cdpFailure("No such tab in this conversation's group.");
        await chrome.tabs.remove(tab.tabId);
        return { success: true };
      }
      case "Target.activateTarget": {
        const tab = typeof params.targetId === "string" ? this.tabByTarget(record.thread, params.targetId) : undefined;
        if (tab === undefined) throw cdpFailure("No such tab in this conversation's group.");
        await this.reveal(tab.tabId);
        return {};
      }
      default:
        throw cdpFailure(`${method} is not available from mono-agent for Chrome: chrome.debugger controls tabs, not the browser.`);
    }
  }

  private async tabCommand(tab: TabRecord, child: string | undefined, method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    tab.inFlight += 1;
    tab.lastCommand = this.now();
    const input = method.startsWith("Input.");
    if (input) this.takeover.agentInputStarted(tab.tabId);
    try {
      await this.ensureAttached(tab);
      const target: chrome.debugger.DebuggerSession = child === undefined ? { tabId: tab.tabId } : { tabId: tab.tabId, sessionId: child };
      const result = (await chrome.debugger.sendCommand(target, method, params)) as Record<string, unknown> | undefined;
      if (child === undefined && STICKY_METHODS.has(method)) tab.sticky.set(method, params);
      return result ?? {};
    } finally {
      if (input) this.takeover.agentInputFinished(tab.tabId);
      tab.inFlight -= 1;
      tab.lastCommand = this.now();
      this.scheduleIdleDetach(tab);
    }
  }

  private async ensureAttached(tab: TabRecord): Promise<void> {
    if (tab.attached) return;
    tab.attaching ??= (async () => {
      const current = await chrome.tabs.get(tab.tabId);
      if (NON_DEBUGGABLE.test(current.url ?? "")) throw cdpFailure(`Chrome does not allow debugging ${current.url ?? "this page"}.`);
      await chrome.debugger.attach({ tabId: tab.tabId }, DEBUGGER_PROTOCOL);
      tab.attached = true;
      // A re-attached tab: restore what the agent enabled before the detach.
      for (const [method, params] of tab.sticky) {
        await chrome.debugger.sendCommand({ tabId: tab.tabId }, method, params).catch(() => undefined);
      }
    })().finally(() => { tab.attaching = undefined; });
    await tab.attaching;
  }

  private scheduleIdleDetach(tab: TabRecord): void {
    if (tab.idleTimer !== undefined) clearTimeout(tab.idleTimer);
    tab.idleTimer = setTimeout(() => {
      tab.idleTimer = undefined;
      if (tab.inFlight === 0 && this.now() - tab.lastCommand >= this.debuggerIdleMs - 5) void this.detach(tab, true);
    }, this.debuggerIdleMs);
  }

  /** Detach the debugger (idle, disconnect, archive) without ending the tab's session. */
  async detach(tab: TabRecord, notifyChildren: boolean): Promise<void> {
    if (tab.idleTimer !== undefined) clearTimeout(tab.idleTimer);
    tab.idleTimer = undefined;
    if (!tab.attached) return;
    tab.attached = false;
    this.dropChildren(tab, notifyChildren);
    await chrome.debugger.detach({ tabId: tab.tabId }).catch(() => undefined);
  }

  /** Detach every idle debugger now (diagnostics and the end-to-end test). */
  async detachIdleTabs(): Promise<number> {
    let count = 0;
    for (const tab of this.tabs.values()) {
      if (tab.attached && tab.inFlight === 0) {
        await this.detach(tab, true);
        count += 1;
      }
    }
    return count;
  }

  private dropChildren(tab: TabRecord, notify: boolean): void {
    for (const child of tab.children) {
      this.childSessions.delete(child);
      if (notify) {
        this.connection.send({ type: "cdp", session: tab.thread, message: { method: "Target.detachedFromTarget", params: { sessionId: child }, sessionId: tab.session } });
      }
    }
    tab.children.clear();
  }

  onDebuggerEvent(source: chrome.debugger.DebuggerSession, method: string, params: Record<string, unknown> | undefined): void {
    const tab = source.tabId === undefined ? undefined : this.tabs.get(source.tabId);
    if (tab === undefined || !tab.attached) return;
    const payload = params ?? {};
    if (source.sessionId === undefined) {
      if (method === "Target.attachedToTarget" && typeof payload.sessionId === "string") {
        tab.children.add(payload.sessionId);
        this.childSessions.set(payload.sessionId, tab.tabId);
      } else if (method === "Target.detachedFromTarget" && typeof payload.sessionId === "string") {
        tab.children.delete(payload.sessionId);
        this.childSessions.delete(payload.sessionId);
      }
    }
    this.connection.send({ type: "cdp", session: tab.thread, message: { method, params: payload, sessionId: source.sessionId ?? tab.session } });
  }

  /** Chrome ended the debugger: the user cancelled the "debugging" bar, the page crashed, or the tab closed (R2). */
  async onDebuggerDetach(source: chrome.debugger.Debuggee, reason: string): Promise<void> {
    const tab = source.tabId === undefined ? undefined : this.tabs.get(source.tabId);
    if (tab === undefined) return;
    tab.attached = false;
    this.dropChildren(tab, true);
    if (reason === "target_closed" && await chrome.tabs.get(tab.tabId).then(() => false, () => true)) this.removeTab(tab.tabId);
  }

  private async targetInfo(tab: TabRecord): Promise<Record<string, unknown>> {
    const current = await chrome.tabs.get(tab.tabId);
    tab.targetId ??= await this.resolveTargetId(tab.tabId);
    // Only an agent's popup names its opener: the relay lets an opener's origin win over `tabOrigin`.
    const opener = tab.origin !== "agent" || current.openerTabId === undefined ? undefined : this.tabs.get(current.openerTabId);
    return {
      targetId: tab.targetId, type: "page", title: current.title ?? "", url: current.url ?? current.pendingUrl ?? "",
      attached: true, canAccessOpener: false,
      ...(opener?.thread === tab.thread && opener.targetId !== null ? { openerId: opener.targetId } : {}),
    };
  }

  private async resolveTargetId(tabId: number): Promise<string> {
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const found = (await chrome.debugger.getTargets()).find((target) => target.tabId === tabId && target.type === "page");
      if (found !== undefined) return found.id;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw cdpFailure("Chrome has no debugging target for this tab.");
  }

  private async announce(tab: TabRecord): Promise<void> {
    const record = this.sessions.get(tab.thread);
    if (record === undefined || !record.autoAttach) return;
    let targetInfo: Record<string, unknown>;
    try {
      targetInfo = await this.targetInfo(tab);
    } catch {
      return;
    }
    if (this.tabs.get(tab.tabId) !== tab) return;
    this.connection.send({
      type: "cdp", session: tab.thread,
      message: { method: "Target.attachedToTarget", params: { sessionId: tab.session, targetInfo, waitingForDebugger: false, tabOrigin: tab.origin } },
    });
  }

  // ---- tabs and groups -------------------------------------------------------

  private registerTab(tabId: number, thread: string, origin: TabOrigin): TabRecord {
    const tab: TabRecord = {
      tabId, thread, origin, session: `tab-${String(tabId)}`, targetId: null, attached: false, attaching: undefined,
      lastCommand: 0, inFlight: 0, idleTimer: undefined, sticky: new Map(), children: new Set(),
    };
    this.tabs.set(tabId, tab);
    return tab;
  }

  private forgetTab(tabId: number): TabRecord | undefined {
    const tab = this.tabs.get(tabId);
    if (tab === undefined) return undefined;
    this.tabs.delete(tabId);
    if (tab.idleTimer !== undefined) clearTimeout(tab.idleTimer);
    for (const child of tab.children) this.childSessions.delete(child);
    this.takeover.forget(tabId);
    this.activity.delete(tabId);
    return tab;
  }

  /** The tab closed or left the group: tell the relay, release the debugger. */
  private removeTab(tabId: number): void {
    const tab = this.forgetTab(tabId);
    if (tab === undefined) return;
    if (tab.attached) {
      tab.attached = false;
      void chrome.debugger.detach({ tabId }).catch(() => undefined);
    }
    if (tab.targetId !== null && this.sessions.get(tab.thread)?.autoAttach === true) {
      this.connection.send({ type: "cdp", session: tab.thread, message: { method: "Target.detachedFromTarget", params: { sessionId: tab.session, targetId: tab.targetId } } });
    }
    void this.save();
    void this.pushOverlay(tabId);
  }

  private async createTab(record: SessionRecord, url: string, background: boolean): Promise<TabRecord> {
    const group = record.groupId === null ? undefined : await chrome.tabGroups.get(record.groupId).catch(() => undefined);
    if (group === undefined) record.groupId = null;
    const windowId = group?.windowId ?? (await chrome.windows.getLastFocused({ windowTypes: ["normal"] }).catch(() => undefined))?.id;
    const created = await chrome.tabs.create({ url, active: !background, ...(windowId === undefined ? {} : { windowId }) });
    if (created.id === undefined) throw cdpFailure("Chrome did not open a tab.");
    this.creating.add(created.id);
    const tab = this.registerTab(created.id, record.thread, "agent");
    try {
      await this.addToGroup(record, created.id, created.windowId);
    } finally {
      this.creating.delete(created.id);
    }
    tab.targetId = await this.resolveTargetId(created.id);
    await this.save();
    return tab;
  }

  /** Put a tab in the conversation's group, creating and styling the group on first use. */
  private async addToGroup(record: SessionRecord, tabId: number, windowId: number): Promise<void> {
    await this.serialized(async () => {
      const exists = record.groupId !== null && await chrome.tabGroups.get(record.groupId).then(() => true, () => false);
      if (exists) {
        await retryEdit(() => chrome.tabs.group({ groupId: record.groupId!, tabIds: [tabId] }));
        return;
      }
      record.groupId = await retryEdit(() => chrome.tabs.group({ tabIds: [tabId], createProperties: { windowId } }));
      record.color = record.requestedColor ?? await this.freeColor(windowId, record.groupId);
      const connected = this.connection.connected;
      await retryEdit(() => chrome.tabGroups.update(record.groupId!, { title: record.title, color: connected ? record.color! : "grey", collapsed: false }));
    });
  }

  private async freeColor(windowId: number, except: number): Promise<BrowserGroupColor> {
    const groups = await chrome.tabGroups.query({ windowId }).catch(() => [] as chrome.tabGroups.TabGroup[]);
    const used = groups.filter((group) => group.id !== except).map((group) => group.color);
    for (const record of this.sessions.values()) if (record.color !== null && record.groupId !== except) used.push(record.color);
    return firstFreeColor(used);
  }

  private async styleGroup(groupId: number, style: chrome.tabGroups.UpdateProperties): Promise<void> {
    await this.serialized(() => retryEdit(() => chrome.tabGroups.update(groupId, style))).catch(() => undefined);
  }

  /** Group edits run one at a time, and tab events wait for them, so our own edits are not read as the user's. */
  private serialized<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.groupQueue.then(operation, operation);
    this.groupQueue = run.catch(() => undefined);
    return run;
  }

  /**
   * A tab joined or left a group. Joining a conversation's group shares the
   * tab with it (origin "user": the agent sees it only when it lists tabs and
   * picks it, R6), unless Chrome put it there itself because the agent's page
   * opened it a moment ago (a popup or a target=_blank link: origin "agent").
   */
  onTabGroupChanged(tabId: number, groupId: number): void {
    void this.serialized(async () => undefined).then(async () => {
      if (this.creating.has(tabId)) return;
      const current = this.tabs.get(tabId);
      const owner = groupId === -1 ? undefined : [...this.sessions.values()].find((record) => record.groupId === groupId);
      if (current?.thread === owner?.thread) return;
      if (current !== undefined) this.removeTab(tabId);
      if (owner === undefined) return;
      const tab = await chrome.tabs.get(tabId).catch(() => undefined);
      if (tab === undefined) return;
      const opened = this.opened.get(tabId);
      const opener = tab.openerTabId === undefined ? undefined : this.tabs.get(tab.openerTabId);
      const popup = opened !== undefined && this.now() - opened <= POPUP_GROUPING_MS && opener?.thread === owner.thread && opener.origin === "agent";
      const record = this.registerTab(tabId, owner.thread, popup ? "agent" : "user");
      await this.save();
      await this.announce(record);
      void this.pushOverlay(tabId);
    });
  }

  /**
   * Chrome adds a tab that a grouped tab opens to the same group; when the
   * opener is an agent's tab, that new tab is the agent's popup. (A new tab
   * the user opens with Cmd/Ctrl+T is not grouped, and a tab the user drags
   * in later is shared.)
   */
  onTabCreated(tab: chrome.tabs.Tab): void {
    if (tab.id === undefined || this.creating.has(tab.id)) return;
    this.opened.set(tab.id, this.now());
    if (this.opened.size > 256) this.opened.delete(this.opened.keys().next().value!);
    if (tab.groupId !== undefined && tab.groupId !== -1) this.onTabGroupChanged(tab.id, tab.groupId);
  }

  onTabRemoved(tabId: number): void {
    this.opened.delete(tabId);
    this.removeTab(tabId);
  }

  /** The user closed or ungrouped the whole group: its conversation's session ends. */
  onGroupRemoved(groupId: number): void {
    const record = [...this.sessions.values()].find((item) => item.groupId === groupId);
    if (record === undefined) return;
    record.groupId = null;
    for (const tab of [...this.tabs.values()]) if (tab.thread === record.thread) this.removeTab(tab.tabId);
    record.autoAttach = false;
    this.connection.send({ type: "session.closed", session: record.thread, reason: "The user closed the conversation's tab group." });
    void this.save();
  }

  private tabByTarget(thread: string, targetId: string): TabRecord | undefined {
    for (const tab of this.tabs.values()) if (tab.thread === thread && tab.targetId === targetId) return tab;
    return undefined;
  }

  private tabBySession(thread: string, sessionId: string): TabRecord | undefined {
    for (const tab of this.tabs.values()) if (tab.thread === thread && tab.session === sessionId) return tab;
    const owner = this.childSessions.get(sessionId);
    const tab = owner === undefined ? undefined : this.tabs.get(owner);
    return tab?.thread === thread ? tab : undefined;
  }

  /** Whether Chrome says, now, that the tab is in its conversation's group. */
  private async inOwnGroup(tab: TabRecord): Promise<boolean> {
    const record = this.sessions.get(tab.thread);
    if (record?.groupId == null || this.tabs.get(tab.tabId) !== tab) return false;
    return await chrome.tabs.get(tab.tabId).then((current) => current.groupId === record.groupId, () => false);
  }

  private async reveal(tabId: number): Promise<void> {
    const tab = await chrome.tabs.update(tabId, { active: true });
    if (tab?.windowId !== undefined) await chrome.windows.update(tab.windowId, { focused: true }).catch(() => undefined);
  }

  /**
   * The user asked the console to show exactly this tab. Only a tab that is
   * in this conversation's group now; the answer reports what Chrome says
   * afterwards rather than assuming the tab came to the front.
   */
  private async onFocus(thread: string, requestId: string, targetId: string): Promise<void> {
    const answer = (result: { ok: boolean; active?: boolean; windowFocused?: boolean; error?: { code: string } }): void => {
      this.connection.send({ type: "focus.result", session: thread, requestId, ...result });
    };
    const record = this.sessions.get(thread);
    const tab = this.tabByTarget(thread, targetId);
    const inGroup = tab === undefined || record?.groupId == null ? undefined
      : await chrome.tabs.get(tab.tabId).then((current) => current.groupId === record.groupId ? current : undefined, () => undefined);
    if (tab === undefined || inGroup === undefined) {
      answer({ ok: false, error: { code: "tab_not_found" } });
      return;
    }
    try {
      await this.reveal(tab.tabId);
      const current = await chrome.tabs.get(tab.tabId);
      const window = await chrome.windows.get(current.windowId);
      answer({ ok: true, active: current.active === true && current.groupId === record?.groupId, windowFocused: window.focused === true });
    } catch {
      answer({ ok: false, error: { code: "focus_failed" } });
    }
  }

  /**
   * The console's connection test: what Chrome has granted this extension,
   * read from `chrome.permissions`. Opens no tab and attaches no debugger.
   * When Chrome's API fails, the answer says it does not know (`null`,
   * `unknown`) rather than reporting permissions or site access as missing.
   */
  private async onProbe(requestId: string): Promise<void> {
    const granted = await chrome.permissions.getAll().then((value) => value, () => undefined);
    const all = await chrome.permissions.contains({ origins: ["<all_urls>"] }).then((value) => value, () => undefined);
    const permissions = granted === undefined ? null
      : (granted.permissions ?? []).filter((item) => /^[A-Za-z][A-Za-z0-9._-]{0,63}$/u.test(item)).slice(0, 32);
    const hostAccess = all === true ? "all" : all === undefined || granted === undefined ? "unknown"
      : (granted.origins ?? []).length > 0 ? "some" : "none";
    this.connection.send({ type: "probe.result", requestId, permissions, hostAccess });
  }

  // ---- overlay, take-over, handoff -------------------------------------------

  overlayFor(tabId: number): OverlayState {
    const tab = this.tabs.get(tabId);
    const record = tab === undefined ? undefined : this.sessions.get(tab.thread);
    const activity = this.activity.get(tabId);
    const handoff = [...this.handoffs.values()].find((item) => item.tabId === tabId);
    const driver = tab === undefined ? null : this.takeover.isUserDriving(tabId) ? "user"
      : activity !== undefined && activity.until > this.now() && this.connection.connected ? "agent" : null;
    return {
      owned: tab !== undefined && record !== undefined,
      color: this.connection.connected ? record?.color ?? "grey" : "grey",
      groupTitle: record?.title ?? "",
      driver,
      cursor: driver === "agent" ? activity?.cursor ?? null : null,
      handoff: handoff === undefined ? null : { handoffId: handoff.handoffId, reason: handoff.reason, expiresAt: handoff.expiresAt },
    };
  }

  pickState(): PickState {
    return { armed: this.panels.size > 0, toggle: this.panels.size > 0 && this.pickToggle };
  }

  private async pushOverlay(tabId: number): Promise<void> {
    await sendToTab(tabId, { type: "worker.state", overlay: this.overlayFor(tabId), pick: this.pickState() });
  }

  private async onHandoff(thread: string, handoffId: string, reason: string, expiresAt: string, targetId: string | undefined): Promise<void> {
    const record = this.sessions.get(thread);
    let tabId: number | null = targetId === undefined ? null : this.tabByTarget(thread, targetId)?.tabId ?? null;
    if (tabId === null && record?.groupId != null) {
      const inGroup = await chrome.tabs.query({ groupId: record.groupId });
      tabId = (inGroup.find((tab) => tab.active) ?? inGroup[0])?.id ?? null;
    }
    this.handoffs.set(handoffId, { handoffId, thread, reason, expiresAt, tabId });
    await this.save();
    if (tabId !== null) {
      await this.reveal(tabId).catch(() => undefined);
      await this.pushOverlay(tabId);
    }
  }

  private async endHandoff(handoffId: string): Promise<void> {
    const handoff = this.handoffs.get(handoffId);
    if (handoff === undefined) return;
    this.handoffs.delete(handoffId);
    await this.save();
    if (handoff.tabId !== null) await this.pushOverlay(handoff.tabId);
  }

  // ---- messages from pages ----------------------------------------------------

  async onContentMessage(message: ContentToWorker, sender: chrome.runtime.MessageSender): Promise<ContentHello | undefined> {
    const tabId = sender.tab?.id;
    if (tabId === undefined) return undefined;
    switch (message.type) {
      case "content.hello":
        return { overlay: this.overlayFor(tabId), pick: this.pickState() };
      case "content.user-input":
        if (this.tabs.has(tabId) && this.connection.connected) this.takeover.userInput(tabId);
        return undefined;
      case "content.takeover":
        if (this.tabs.has(tabId)) this.takeover.explicit(tabId, message.active);
        return undefined;
      case "content.handoff": {
        const handoff = this.handoffs.get(message.handoffId);
        if (handoff === undefined || handoff.tabId !== tabId) return undefined;
        this.connection.send({ type: "handoff.resolve", session: handoff.thread, handoffId: handoff.handoffId, outcome: message.outcome });
        await this.endHandoff(handoff.handoffId);
        return undefined;
      }
      case "content.pick":
        await this.onPick(tabId, sender.tab?.windowId, message);
        return undefined;
      case "content.pick-cancel":
        this.setPickToggle(false);
        return undefined;
    }
  }

  private async onPick(tabId: number, windowId: number | undefined, message: Extract<ContentToWorker, { type: "content.pick" }>): Promise<void> {
    if (this.panels.size === 0) return;
    this.setPickToggle(false);
    let screenshot: string | null = null;
    try {
      const capture = await chrome.tabs.captureVisibleTab(windowId ?? chrome.windows.WINDOW_ID_CURRENT, { format: "png" });
      screenshot = await cropPng(capture, message.element.rect, message.element.devicePixelRatio);
    } catch (error) {
      this.broadcastPanels({ type: "worker.pick-failed", message: `The element was picked without a screenshot: ${String(error)}` });
    }
    const pick: PanelPick = {
      id: `pick-${String(this.now())}-${String(tabId)}`,
      page: message.page,
      element: { selector: message.element.selector, html: message.element.html, text: message.element.text, rect: message.element.rect },
      screenshot,
    };
    this.broadcastPanels({ type: "worker.pick", pick });
  }

  onPanelConnected(port: chrome.runtime.Port): void {
    this.panels.add(port);
    port.onMessage.addListener((message: PanelToWorker) => {
      if (message.type === "panel.pick-toggle") this.setPickToggle(message.on === true);
    });
    port.onDisconnect.addListener(() => {
      this.panels.delete(port);
      if (this.panels.size === 0) this.pickToggle = false;
      void this.broadcastPickState();
    });
    port.postMessage({ type: "worker.connection", connection: this.connection.current } satisfies WorkerToPanel);
    port.postMessage({ type: "worker.pick-state", pick: this.pickState() } satisfies WorkerToPanel);
    void this.broadcastPickState();
  }

  private setPickToggle(on: boolean): void {
    if (this.pickToggle === on) return;
    this.pickToggle = on;
    void this.broadcastPickState();
  }

  private async broadcastPickState(): Promise<void> {
    this.broadcastPanels({ type: "worker.pick-state", pick: this.pickState() });
    for (const tab of await chrome.tabs.query({})) {
      if (tab.id !== undefined && /^https?:/u.test(tab.url ?? "")) void this.pushOverlay(tab.id);
    }
  }

  private broadcastPanels(message: WorkerToPanel): void {
    for (const port of this.panels) {
      try { port.postMessage(message); } catch { /* the panel closed */ }
    }
  }

  /** Test and diagnostics view of the registry. */
  snapshot(): { sessions: Array<{ thread: string; groupId: number | null; color: string | null; title: string }>; tabs: Array<{ tabId: number; thread: string; origin: TabOrigin; attached: boolean; targetId: string | null }> } {
    return {
      sessions: [...this.sessions.values()].map((record) => ({ thread: record.thread, groupId: record.groupId, color: record.color, title: record.title })),
      tabs: [...this.tabs.values()].map((tab) => ({ tabId: tab.tabId, thread: tab.thread, origin: tab.origin, attached: tab.attached, targetId: tab.targetId })),
    };
  }
}

/** `chrome.debugger` rejects with the CDP error serialized as JSON in the message. */
function cdpError(error: unknown): { code: number; message: string } {
  const text = error instanceof Error ? error.message : String(error);
  try {
    const parsed = JSON.parse(text) as { code?: unknown; message?: unknown };
    if (typeof parsed.message === "string") return { code: typeof parsed.code === "number" ? parsed.code : CDP_ERROR, message: parsed.message };
  } catch { /* plain text */ }
  return { code: CDP_ERROR, message: text };
}

function cdpFailure(message: string): Error {
  return new Error(message);
}

/** Chrome refuses group edits while the user drags a tab; try again shortly. */
async function retryEdit<T>(edit: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await edit();
    } catch (error) {
      if (attempt >= 20 || !/dragging|cannot be edited/iu.test(String(error))) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

/** Message a tab's content script, injecting it first into a tab that predates the extension. */
export async function sendToTab(tabId: number, message: WorkerToContent): Promise<void> {
  try {
    await chrome.tabs.sendMessage(tabId, message);
  } catch {
    const tab = await chrome.tabs.get(tabId).catch(() => undefined);
    if (tab === undefined || !/^https?:/u.test(tab.url ?? "")) return;
    try {
      await chrome.scripting.executeScript({ target: { tabId }, files: ["content.js"] });
      await chrome.tabs.sendMessage(tabId, message);
    } catch { /* a page that refuses scripts */ }
  }
}

/** Crop a visible-tab PNG to the element and return it as a PNG data URL. */
async function cropPng(capture: string, rect: { x: number; y: number; width: number; height: number }, devicePixelRatio: number): Promise<string | null> {
  const blob = await (await fetch(capture)).blob();
  const bitmap = await createImageBitmap(blob);
  const box = cropBox(rect, devicePixelRatio, bitmap);
  if (box === undefined) return null;
  const canvas = new OffscreenCanvas(box.width, box.height);
  const context = canvas.getContext("2d");
  if (context === null) return null;
  context.drawImage(bitmap, box.x, box.y, box.width, box.height, 0, 0, box.width, box.height);
  const png = await canvas.convertToBlob({ type: "image/png" });
  const bytes = new Uint8Array(await png.arrayBuffer());
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  return `data:image/png;base64,${btoa(binary)}`;
}
