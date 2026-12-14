/**
 * A small in-memory `chrome.*` for the worker's unit tests: tabs, tab groups,
 * windows, `chrome.debugger`, storage, alarms, runtime messaging. Events fire
 * the way Chrome fires them for the calls the worker makes and for the user
 * actions the tests script (dragging a tab into a group is `chrome.tabs.group`
 * either way).
 */

type Listener = (...args: never[]) => unknown;

export class FakeEvent<T extends Listener> {
  readonly listeners = new Set<T>();
  addListener(listener: T): void { this.listeners.add(listener); }
  removeListener(listener: T): void { this.listeners.delete(listener); }
  hasListener(listener: T): boolean { return this.listeners.has(listener); }
  emit(...args: Parameters<T>): void { for (const listener of this.listeners) (listener as (...values: Parameters<T>) => unknown)(...args); }
}

interface Tab {
  id: number; windowId: number; groupId: number; url: string; title: string; active: boolean; openerTabId?: number;
  pinned?: boolean; incognito?: boolean; pendingUrl?: string;
}
interface Group { id: number; windowId: number; title: string; color: string; collapsed: boolean }

/** The fictional build of the worker under test (64 hex), compiled in through `HostOptions.build`. */
export const TEST_BUILD = "fedcba9876543210".repeat(4);
/** The fake extension's own root (`chrome.runtime.getURL("")`). */
export const EXTENSION_ROOT = "chrome-extension://fake-extension-id/";

type ContentAnswer = { build?: string; active?: boolean } | null | ((options?: { frameId?: number }) => unknown);

export interface DebuggerCall { readonly tabId: number; readonly sessionId?: string; readonly method: string; readonly params?: Record<string, unknown> }

export function createChromeFake() {
  const tabs = new Map<number, Tab>();
  const groups = new Map<number, Group>();
  const attached = new Set<number>();
  const local: Record<string, unknown> = {};
  const session: Record<string, unknown> = {};
  const calls: DebuggerCall[] = [];
  const contentMessages: Array<{ tabId: number; message: unknown }> = [];
  let nextTab = 1;
  let nextGroup = 100;
  let commandHandler: (call: DebuggerCall) => unknown = () => ({});
  let nonces = 0;
  const focusedWindow = { id: 0 };
  /**
   * The extension's own folder as the worker reads it back (`build.json`),
   * and the worker's own script URL. Tests change both to play a ↻, a
   * replaced build or a removed one.
   */
  const folder = new Map<string, string>([[`${EXTENSION_ROOT}build.json`, JSON.stringify({ schema: 1, algorithm: "fixture", build: TEST_BUILD, stamps: {} })]]);
  const worker = {
    scriptUrl: `${EXTENSION_ROOT}background.js`,
    /** Undefined: Chrome finds no such file. A function: the read the test wants (a hang, a failure). */
    read: undefined as ((url: string) => Promise<string | undefined>) | undefined,
  };
  const workerOptions = () => ({
    build: TEST_BUILD,
    scriptUrl: worker.scriptUrl,
    // A page whose protection never answers is refused quickly in tests.
    protectionWaitMs: 200,
    readOwnFile: async (url: string) => worker.read !== undefined ? await worker.read(url) : folder.get(url),
  });
  const executed: Array<{ tabId: number; files: string[] }> = [];
  /** Every panel port a test opened, so its teardown can close them while this fake is still installed. */
  const panels: FakePort[] = [];
  /**
   * What a tab's content script answers to `worker.ping`. Unset: an http(s)
   * page answers as a live script of the worker's build, any other page has
   * none. `null`: no content script answers. A function: the answer the test
   * wants (late, rejected, another build).
   */
  const content = new Map<number, ContentAnswer>();
  const capture: { handler: (windowId: number) => Promise<string> } = { handler: async () => "data:image/png;base64," };

  const events = {
    tabsUpdated: new FakeEvent<(tabId: number, change: { groupId?: number; status?: string; url?: string; pinned?: boolean }, tab: Tab) => void>(),
    tabsActivated: new FakeEvent<(info: { tabId: number; windowId: number }) => void>(),
    tabsDetached: new FakeEvent<(tabId: number) => void>(),
    tabsReplaced: new FakeEvent<(added: number, removed: number) => void>(),
    tabsAttached: new FakeEvent<(tabId: number, info: { newWindowId: number; newPosition: number }) => void>(),
    tabsCreated: new FakeEvent<(tab: Tab) => void>(),
    tabsRemoved: new FakeEvent<(tabId: number) => void>(),
    groupsRemoved: new FakeEvent<(group: Group) => void>(),
    groupsUpdated: new FakeEvent<(group: Group) => void>(),
    debuggerEvent: new FakeEvent<(source: { tabId?: number; sessionId?: string }, method: string, params?: Record<string, unknown>) => void>(),
    debuggerDetach: new FakeEvent<(source: { tabId?: number }, reason: string) => void>(),
    storageChanged: new FakeEvent<(changes: Record<string, unknown>, area: string) => void>(),
    alarm: new FakeEvent<(alarm: { name: string }) => void>(),
    message: new FakeEvent<(message: unknown, sender: unknown, respond: (value: unknown) => void) => unknown>(),
    connect: new FakeEvent<(port: unknown) => void>(),
    installed: new FakeEvent<() => void>(),
    startup: new FakeEvent<() => void>(),
  };

  const copy = <T extends object>(value: T): T => ({ ...value });
  const storageArea = (store: Record<string, unknown>, name: string) => ({
    get: async (keys?: string | string[] | null) => {
      if (keys === undefined || keys === null) return { ...store };
      const wanted = typeof keys === "string" ? [keys] : keys;
      return Object.fromEntries(wanted.filter((key) => key in store).map((key) => [key, structuredClone(store[key])]));
    },
    set: async (items: Record<string, unknown>) => {
      const changes: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(items)) {
        changes[key] = { oldValue: store[key], newValue: value };
        store[key] = structuredClone(value);
      }
      events.storageChanged.emit(changes, name);
    },
  });

  const setGroup = (tab: Tab, groupId: number): void => {
    const before = tab.groupId;
    tab.groupId = groupId;
    events.tabsUpdated.emit(tab.id, { groupId }, copy(tab));
    if (before !== -1 && before !== groupId && ![...tabs.values()].some((item) => item.groupId === before)) {
      const group = groups.get(before);
      groups.delete(before);
      if (group !== undefined) events.groupsRemoved.emit(copy(group));
    }
  };

  /** What Chrome granted: the manifest's permissions and, unless the user limited site access, all sites. */
  const granted = { permissions: ["alarms", "debugger", "scripting", "sidePanel", "storage", "tabGroups", "tabs"], origins: ["<all_urls>"] };
  const chrome = {
    runtime: {
      id: "fake-extension-id",
      getManifest: () => ({ version: "0.0.0-test" }),
      getPlatformInfo: async () => ({ os: "mac", arch: "arm" }),
      getURL: (path: string) => `chrome-extension://fake-extension-id/${path}`,
      onMessage: events.message, onConnect: events.connect, onInstalled: events.installed, onStartup: events.startup,
      sendMessage: async () => undefined,
    },
    storage: { local: storageArea(local, "local"), session: storageArea(session, "session"), onChanged: events.storageChanged },
    permissions: {
      getAll: async () => ({ permissions: [...granted.permissions], origins: [...granted.origins] }),
      contains: async (query: { origins?: string[] }) => (query.origins ?? []).every((origin) => granted.origins.includes(origin)),
    },
    alarms: { create: async () => undefined, onAlarm: events.alarm },
    sidePanel: { setPanelBehavior: async () => undefined },
    scripting: {
      executeScript: async (injection: { target: { tabId: number }; files: string[] }) => {
        executed.push({ tabId: injection.target.tabId, files: [...injection.files] });
        return [];
      },
    },
    windows: {
      WINDOW_ID_CURRENT: -2,
      getLastFocused: async () => ({ id: 1 }),
      getCurrent: async () => ({ id: 1 }),
      update: async (id: number, change: { focused?: boolean } = {}) => {
        if (change.focused === true) focusedWindow.id = id;
        return { id };
      },
      get: async (id: number) => {
        if (id <= 0 || id > 99) throw new Error(`No window with id: ${String(id)}.`);
        return { id, focused: focusedWindow.id === id, type: "normal" };
      },
    },
    tabs: {
      onUpdated: events.tabsUpdated, onCreated: events.tabsCreated, onRemoved: events.tabsRemoved,
      onActivated: events.tabsActivated, onAttached: events.tabsAttached, onDetached: events.tabsDetached, onReplaced: events.tabsReplaced,
      create: async (options: { url?: string; active?: boolean; windowId?: number; openerTabId?: number }) => {
        const tab: Tab = { id: nextTab++, windowId: options.windowId ?? 1, groupId: -1, url: options.url ?? "about:blank", title: "", active: options.active !== false };
        if (options.openerTabId !== undefined) tab.openerTabId = options.openerTabId;
        tabs.set(tab.id, tab);
        events.tabsCreated.emit(copy(tab));
        return copy(tab);
      },
      get: async (tabId: number) => {
        const tab = tabs.get(tabId);
        if (tab === undefined) throw new Error(`No tab with id: ${String(tabId)}.`);
        return copy(tab);
      },
      query: async (filter: { groupId?: number; windowId?: number; active?: boolean; url?: string | string[] } = {}) =>
        [...tabs.values()].filter((tab) => (filter.groupId === undefined || tab.groupId === filter.groupId)
          && (filter.windowId === undefined || tab.windowId === filter.windowId)
          && (filter.active === undefined || tab.active === filter.active)).map(copy),
      remove: async (tabId: number) => {
        const tab = tabs.get(tabId);
        if (tab === undefined) throw new Error("No tab.");
        tabs.delete(tabId);
        attached.delete(tabId);
        events.tabsRemoved.emit(tabId);
        if (tab.groupId !== -1 && ![...tabs.values()].some((item) => item.groupId === tab.groupId)) {
          const group = groups.get(tab.groupId);
          groups.delete(tab.groupId);
          if (group !== undefined) events.groupsRemoved.emit(copy(group));
        }
      },
      update: async (tabId: number, change: { active?: boolean }) => {
        const tab = tabs.get(tabId)!;
        if (change.active === true) for (const other of tabs.values()) other.active = other.id === tabId;
        return copy(tab);
      },
      group: async (options: { groupId?: number; tabIds: number[]; createProperties?: { windowId?: number } }) => {
        let groupId = options.groupId;
        if (groupId === undefined) {
          groupId = nextGroup++;
          groups.set(groupId, { id: groupId, windowId: options.createProperties?.windowId ?? 1, title: "", color: "grey", collapsed: false });
        } else if (!groups.has(groupId)) throw new Error(`No group with id: ${String(groupId)}.`);
        for (const tabId of options.tabIds) setGroup(tabs.get(tabId)!, groupId);
        return groupId;
      },
      ungroup: async (tabIds: number[]) => { for (const tabId of tabIds) setGroup(tabs.get(tabId)!, -1); },
      sendMessage: async (tabId: number, message: unknown, options?: { documentId?: string; frameId?: number }): Promise<unknown> => {
        if ((message as { type?: string }).type === "worker.ping") {
          const set = content.get(tabId);
          const answer = set !== undefined ? set : /^https?:/u.test(tabs.get(tabId)?.url ?? "") ? { build: TEST_BUILD, active: true } : null;
          const reply = typeof answer === "function" ? await answer(options) : answer;
          if (reply === null) throw new Error("Could not establish connection. Receiving end does not exist.");
          return reply;
        }
        contentMessages.push({ tabId, message });
        return options?.documentId === `doc-${String(tabId)}` ? "safe" : undefined;
      },
      captureVisibleTab: async (windowId: number) => await capture.handler(windowId),
    },
    tabGroups: {
      onRemoved: events.groupsRemoved, onUpdated: events.groupsUpdated,
      get: async (groupId: number) => {
        const group = groups.get(groupId);
        if (group === undefined) throw new Error(`No group with id: ${String(groupId)}.`);
        return copy(group);
      },
      query: async (filter: { windowId?: number; title?: string } = {}) => [...groups.values()]
        .filter((group) => (filter.windowId === undefined || group.windowId === filter.windowId) && (filter.title === undefined || group.title === filter.title)).map(copy),
      update: async (groupId: number, change: Partial<Group>) => {
        const group = groups.get(groupId);
        if (group === undefined) throw new Error("No group.");
        Object.assign(group, change);
        events.groupsUpdated.emit(copy(group));
        return copy(group);
      },
    },
    debugger: {
      onEvent: events.debuggerEvent, onDetach: events.debuggerDetach,
      attach: async (target: { tabId: number }) => {
        if (attached.has(target.tabId)) throw new Error("Another debugger is already attached.");
        attached.add(target.tabId);
      },
      detach: async (target: { tabId: number }) => {
        if (!attached.delete(target.tabId)) throw new Error("Debugger is not attached.");
      },
      sendCommand: async (target: { tabId: number; sessionId?: string }, method: string, params?: Record<string, unknown>) => {
        if (!attached.has(target.tabId)) throw new Error("Debugger is not attached to the tab with id: " + String(target.tabId) + ".");
        const call: DebuggerCall = { tabId: target.tabId, method, ...(target.sessionId === undefined ? {} : { sessionId: target.sessionId }), ...(params === undefined ? {} : { params }) };
        calls.push(call);
        return commandHandler(call);
      },
      getTargets: async () => [...tabs.values()].map((tab) => ({ id: `target-${String(tab.id)}`, tabId: tab.id, type: "page", title: tab.title, url: tab.url, attached: attached.has(tab.id) })),
    },
  };

  return {
    chrome, events, tabs, groups, attached, calls, contentMessages, local, session, focusedWindow, capture, folder, worker, workerOptions, executed, panels, content,
    /** The user switches to a tab in its window. */
    activate(tabId: number): void {
      const tab = tabs.get(tabId)!;
      for (const other of tabs.values()) if (other.windowId === tab.windowId) other.active = other.id === tabId;
      events.tabsActivated.emit({ tabId, windowId: tab.windowId });
    },
    /** The tab loads a page (a link, a reload: `url` may be the same). */
    navigate(tabId: number, url: string): void {
      const tab = tabs.get(tabId)!;
      tab.url = url;
      events.tabsUpdated.emit(tabId, { status: "loading", url }, copy(tab));
      events.tabsUpdated.emit(tabId, { status: "complete" }, copy(tab));
    },
    /** A side panel (or the panel page open as a tab) connects to the worker. */
    connectPanel(sender: { tab?: { id: number; windowId: number }; url?: string } = {}): FakePort {
      const port = new FakePort("sidepanel", { id: "fake-extension-id", url: `${EXTENSION_ROOT}sidepanel.html`, ...sender });
      panels.push(port);
      events.connect.emit(port as never);
      return port;
    },
    /** That panel's handshake, as the panel of the worker's own build says it. */
    hello(port: FakePort, windowId: number, overrides: Record<string, unknown> = {}): void {
      port.send({ type: "panel.hello", windowId, build: TEST_BUILD, nonce: `nonce-${String(++nonces).padStart(4, "0")}`, ...overrides });
    },
    onCommand(handler: (call: DebuggerCall) => unknown) { commandHandler = handler; },
    /** The user opens a tab (Cmd/Ctrl+T, a bookmark). */
    async userOpens(url: string, title = ""): Promise<number> {
      const tab = await chrome.tabs.create({ url });
      tabs.get(tab.id)!.title = title;
      return tab.id;
    },
    granted,
    /** The user drags a tab into (or out of, with -1) a group. */
    drag(tabId: number, groupId: number): void { setGroup(tabs.get(tabId)!, groupId); },
    /** Chrome restarted: tab and group ids change; groups come back with their titles. */
    restart(): void {
      const oldGroups = [...groups.values()];
      const oldTabs = [...tabs.values()];
      groups.clear();
      tabs.clear();
      attached.clear();
      const renamed = new Map<number, number>();
      for (const group of oldGroups) {
        const id = nextGroup++;
        renamed.set(group.id, id);
        groups.set(id, { ...group, id });
      }
      for (const tab of oldTabs) {
        const id = nextTab++;
        tabs.set(id, { ...tab, id, groupId: tab.groupId === -1 ? -1 : renamed.get(tab.groupId)! });
      }
    },
  };
}

/** A runtime Port as the worker sees it; the test plays the panel. */
export class FakePort {
  readonly received: Array<Record<string, unknown>> = [];
  readonly onMessage = new FakeEvent<(message: unknown) => void>();
  readonly onDisconnect = new FakeEvent<() => void>();
  disconnected = false;

  constructor(readonly name: string, readonly sender: Record<string, unknown>) {}

  postMessage(message: unknown): void {
    if (this.disconnected) throw new Error("Attempting to use a disconnected port object");
    this.received.push(structuredClone(message) as Record<string, unknown>);
  }

  /** The panel sends a message to the worker. */
  send(message: unknown): void { this.onMessage.emit(structuredClone(message)); }

  disconnect(): void {
    this.disconnected = true;
    this.onDisconnect.emit();
  }

  messages(type: string): Array<Record<string, unknown>> {
    return this.received.filter((message) => message.type === type);
  }

  last(type: string): Record<string, unknown> | undefined {
    return this.messages(type).at(-1);
  }
}

/** A WebSocket the test drives from the relay's side. */
export class FakeSocket {
  static readonly instances: FakeSocket[] = [];
  static get last(): FakeSocket { return FakeSocket.instances.at(-1)!; }
  readyState = 0;
  readonly sent: Array<Record<string, unknown>> = [];
  private readonly listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(readonly url: string) {
    FakeSocket.instances.push(this);
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }

  send(data: string): void { this.sent.push(JSON.parse(data) as Record<string, unknown>); }
  close(code = 1000): void { this.serverClose(code); }

  // ---- the relay's side ----
  open(): void {
    this.readyState = 1;
    this.fire("open", {});
  }

  receive(frame: Record<string, unknown>): void { this.fire("message", { data: JSON.stringify(frame) }); }

  serverClose(code = 1006): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.fire("close", { code });
  }

  frames(type?: string): Array<Record<string, unknown>> {
    return type === undefined ? this.sent : this.sent.filter((frame) => frame.type === type);
  }

  /** CDP messages the extension sent for a session. */
  cdp(): Array<{ id?: number; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown>; error?: { message: string }; sessionId?: string }> {
    return this.sent.filter((frame) => frame.type === "cdp").map((frame) => frame.message as never);
  }

  private fire(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}
