import type { BrowserGroupColor, CdpMessage, ExtensionFrame, RelayFrame } from "./protocol.js";
import { asRecord, parseCdpMessage } from "./protocol.js";

/**
 * One console conversation's view of shared Chrome: the bridge between any
 * number of agent CDP connections and that conversation's extension session.
 *
 * `chrome.debugger` cannot discover or attach targets, so the extension's
 * session only reports its tabs (`Target.attachedToTarget`) and forwards tab
 * commands. This adapter owns the browser-level `Target.*` surface agents such
 * as agent-browser expect (discovery, `getTargets`, `attachToTarget`), remaps
 * command ids so several agent connections can share one session, and applies
 * the shared-browser rules: explicit errors when Chrome is absent, a refusal of
 * browser-state methods, the user-driving pause, and never letting a tab the
 * user shared become an agent's active tab implicitly.
 */

export interface AgentLink {
  send(message: CdpMessage): void;
  close(code: number, reason: string): void;
  /** This connection drove a tab (the relay tracks, per capability, which tab its own agent is on). */
  drove?(targetId: string): void;
}

export interface ExtensionPort {
  send(frame: RelayFrame): void;
}

export type TabOrigin = "agent" | "user";

interface TargetInfo {
  readonly targetId: string;
  readonly type: string;
  readonly title?: string;
  readonly url?: string;
  readonly openerId?: string;
  readonly [key: string]: unknown;
}

interface Target {
  readonly targetId: string;
  readonly sessionId: string;
  info: TargetInfo;
  origin: TabOrigin;
  /** The agent has explicitly worked on this tab, so it counts as one of its own. */
  selected: boolean;
  /** Order of the agent's last work here (a sequence, not a time: two commands can share a millisecond). */
  drivenAt: number;
}

interface PendingCommand {
  readonly agent: AgentConnection | undefined;
  readonly agentId: number;
  readonly method: string;
  readonly sessionId?: string;
  readonly own?: (message: CdpMessage) => void;
}

interface AgentConnection {
  readonly link: AgentLink;
  discover: boolean;
  readonly announced: Set<string>;
  /** A target this agent cannot see yet exists; the next liveness probe asks it to reconnect. */
  rediscover: boolean;
  lastTarget?: string;
  closed: boolean;
}

export interface AgentHandle {
  receive(message: unknown): void;
  close(): void;
  readonly closed: boolean;
}

/** One tab in a conversation's group, as the agent's BrowserStatus tool reports it. */
export interface SharedBrowserTab {
  readonly targetId: string;
  readonly title: string;
  readonly url: string;
  /** Shared by the user and not yet selected by the agent. */
  readonly shared: boolean;
  readonly userDriving: boolean;
  /** Who brought the tab into the group: an agent (opened it, or its popup) or the user (shared it). */
  readonly origin: TabOrigin;
  /** The tab an agent worked on most recently: where its next command lands. */
  readonly active: boolean;
}

export interface ConversationSessionStatus {
  readonly threadId: string;
  readonly tabCount: number;
  readonly sharedTabCount: number;
  readonly agentConnections: number;
  readonly driver: "agent" | "user" | "idle";
}

export interface ConversationSessionOptions {
  readonly threadId: string;
  readonly group: () => { readonly title: string; readonly color?: BrowserGroupColor };
  readonly onChange: () => void;
  readonly now?: () => number;
  readonly takeoverIdleMs?: number;
  readonly agentActivityMs?: number;
  readonly openTimeoutMs?: number;
}

export const SHARED_CHROME_DISCONNECTED = "Shared Chrome is not connected (mono-agent for Chrome is not running or lost its connection to the console). "
  + "Ask the user to reopen Chrome, or explicitly switch to an isolated browser without the user's logins: "
  + "env -u AGENT_BROWSER_CDP agent-browser --session \"$AGENT_BROWSER_SESSION-headless\" <command>";
export const SHARED_CHROME_USER_DRIVING = "The user is driving this tab in shared Chrome: agent input and navigation on it are paused "
  + "until the user hands it back or stops for 30 s. Reads such as snapshot and screenshot still work; wait, or ask the user.";
export const SHARED_CHROME_TABS_CHANGED = "Shared Chrome tabs changed (the user shared a tab with this conversation); reconnect to refresh the tab list.";

const ERROR_CODE = -32000;
const METHOD_NOT_FOUND = -32601;
const MAX_PENDING = 1_024;
const MAX_BUFFERED = 256;
const MAX_AGENTS = 8;
/** How long a tab listing waits for the extension before answering with what the relay knows. */
const DESCRIBE_TIMEOUT_MS = 3_000;

/** Browser-wide state an agent must never change through a tab (Playwright's `cdpPolicy` plus the clear-data family). */
const BROWSER_STATE_METHODS = new Set([
  "Storage.setCookies", "Storage.clearCookies", "Storage.clearDataForOrigin", "Storage.clearDataForStorageKey",
  "Network.clearBrowserCookies", "Network.clearBrowserCache",
  "Browser.grantPermissions", "Browser.resetPermissions", "Browser.setPermission",
  "Target.attachToTarget", "Target.activateTarget", "Target.getTargets", "Target.setDiscoverTargets",
  "Target.createBrowserContext", "Target.disposeBrowserContext", "Target.exposeDevToolsProtocol",
]);
/** Agent commands that act on a tab the user may be driving. */
const NAVIGATION_METHODS = new Set([
  "Page.navigate", "Page.reload", "Page.navigateToHistoryEntry", "Page.resetNavigationHistory", "Page.stopLoading",
  "Page.close", "Page.handleJavaScriptDialog", "DOM.setFileInputFiles",
]);
/** Session setup an agent sends to every tab it attaches; not a sign it is working there. */
const SETUP_METHODS = new Set([
  "Page.enable", "Runtime.enable", "Network.enable", "DOM.enable", "CSS.enable", "Accessibility.enable", "Log.enable",
  "Inspector.enable", "Page.setLifecycleEventsEnabled", "Target.setAutoAttach", "Runtime.runIfWaitingForDebugger",
]);

export class ConversationSession {
  readonly threadId: string;
  private readonly options: ConversationSessionOptions;
  private readonly now: () => number;
  private readonly agents = new Set<AgentConnection>();
  private readonly targets = new Map<string, Target>();
  /** Tab session or child target session → owning top-level target. */
  private readonly sessionTargets = new Map<string, string>();
  private readonly pending = new Map<number, PendingCommand>();
  private readonly buffered: Array<{ agent: AgentConnection; message: CdpMessage }> = [];
  private readonly takeovers = new Map<string, number>();
  private readonly heldAttachments: Array<Record<string, unknown>> = [];
  /** Tabs an agent opened (`Target.createTarget`), with the connection that opened them. */
  private readonly createdTargets = new Map<string, AgentConnection | undefined>();
  private pendingCreates = 0;
  private nextId = 1;
  private driveSequence = 0;
  private extension: ExtensionPort | undefined;
  private state: "closed" | "opening" | "open" = "closed";
  private openTimer: ReturnType<typeof setTimeout> | undefined;
  private lastAgentActivity = -Infinity;
  private activityTimer: ReturnType<typeof setTimeout> | undefined;
  private takeoverTimer: ReturnType<typeof setTimeout> | undefined;
  /** Bumped whenever the extension side is reset, so a late answer can be recognised as stale. */
  private epochCounter = 0;
  /** Callers of {@link ensureOpen} waiting for the session to open (or fail). */
  private readonly openWaiters = new Set<{ readonly resolve: () => void; readonly reject: (error: Error) => void }>();

  constructor(options: ConversationSessionOptions) {
    this.options = options;
    this.threadId = options.threadId;
    this.now = options.now ?? Date.now;
  }

  get agentCount(): number { return this.agents.size; }
  get isOpen(): boolean { return this.state === "open"; }
  /** Changes when the extension connection or this session's tabs are reset. */
  get epoch(): number { return this.epochCounter; }

  /** Extension available: open the session now when agents are waiting, otherwise on first use. */
  attachExtension(port: ExtensionPort): void {
    this.extension = port;
    this.epochCounter += 1;
    this.state = "closed";
    if (this.agents.size > 0) this.open();
  }

  /** The extension socket closed: every waiting and future command gets the explicit disconnected error. */
  extensionLost(): void {
    this.extension = undefined;
    this.resetExtensionState(SHARED_CHROME_DISCONNECTED);
    this.options.onChange();
  }

  /** Archive removes the extension's record, but not the socket. A restore must reopen. */
  threadEnded(): void {
    this.resetExtensionState("Shared Chrome ended this conversation's session.");
    this.options.onChange();
  }

  addAgent(link: AgentLink, previousTarget?: string): AgentHandle {
    if (this.agents.size >= MAX_AGENTS) {
      link.close(1013, "Too many shared Chrome connections for this conversation.");
      return { receive: () => undefined, close: () => undefined, closed: true };
    }
    const agent: AgentConnection = { link, discover: false, announced: new Set(), rediscover: false, closed: false };
    // A replacement may connect before the old socket closes. Restore only
    // this capability's tab, even if several clients rediscover at once.
    if (previousTarget !== undefined && this.targets.has(previousTarget)) agent.lastTarget = previousTarget;
    this.agents.add(agent);
    if (this.extension !== undefined && this.state === "closed") this.open();
    this.options.onChange();
    const close = (): void => {
      if (agent.closed) return;
      agent.closed = true;
      this.agents.delete(agent);
      for (let index = this.buffered.length - 1; index >= 0; index -= 1) {
        if (this.buffered[index]!.agent === agent) this.buffered.splice(index, 1);
      }
      this.options.onChange();
    };
    return {
      receive: (raw) => {
        if (agent.closed) return;
        let message: CdpMessage;
        try {
          message = parseCdpMessage(raw);
        } catch {
          agent.link.close(1007, "Invalid CDP message.");
          close();
          return;
        }
        if (message.id === undefined || message.method === undefined) {
          agent.link.close(1007, "Agents send CDP commands only.");
          close();
          return;
        }
        this.fromAgent(agent, message);
      },
      close,
      get closed() { return agent.closed; },
    };
  }

  /** Close every agent connection (capability revoked, turn ended, relay stopping). */
  closeAgents(code: number, reason: string, links?: ReadonlySet<AgentLink>): void {
    for (const agent of [...this.agents]) {
      if (links !== undefined && !links.has(agent.link)) continue;
      agent.closed = true;
      this.agents.delete(agent);
      agent.link.close(code, reason);
    }
    this.options.onChange();
  }

  /**
   * Open the session now, without an agent: the user shares a tab from the
   * side panel before any agent used this conversation. Resolves once the
   * extension answered `session.opened` and `Target.setAutoAttach`; rejects
   * when the extension is away, cannot open it, or `timeoutMs` passes.
   */
  ensureOpen(timeoutMs: number): Promise<void> {
    if (this.extension === undefined) return Promise.reject(new Error(SHARED_CHROME_DISCONNECTED));
    if (this.state === "open") return Promise.resolve();
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve: () => { clearTimeout(timer); this.openWaiters.delete(waiter); resolve(); },
        reject: (error: Error) => { clearTimeout(timer); this.openWaiters.delete(waiter); reject(error); },
      };
      const timer = setTimeout(() => waiter.reject(new Error("Shared Chrome did not open this conversation's tab group in time.")), timeoutMs);
      timer.unref?.();
      this.openWaiters.add(waiter);
      if (this.state === "closed") this.open();
    });
  }

  hasTarget(targetId: string): boolean {
    return this.targets.has(targetId);
  }

  /** The tab an agent drove most recently, if any tab was driven since the session opened. */
  activeTargetId(): string | undefined {
    let latest: Target | undefined;
    for (const target of this.targets.values()) {
      if (target.drivenAt > 0 && (latest === undefined || target.drivenAt > latest.drivenAt)) latest = target;
    }
    return latest?.targetId;
  }

  /** The group's tabs as the relay knows them now, without asking the extension anything. */
  tabSnapshot(): SharedBrowserTab[] {
    const active = this.activeTargetId();
    return [...this.targets.values()].map((target) => ({
      targetId: target.targetId,
      title: typeof target.info.title === "string" ? target.info.title : "",
      url: typeof target.info.url === "string" ? target.info.url : "",
      shared: target.origin === "user" && !target.selected,
      userDriving: this.userDriving(target.targetId),
      origin: target.origin,
      active: target.targetId === active,
    }));
  }

  /**
   * The group's tabs as they are now: refreshed from the extension when the
   * session is open (`Target.getTargetInfo` is answered from `chrome.tabs`,
   * without attaching a debugger). A closed session is never opened for this.
   */
  describeTabs(timeoutMs = DESCRIBE_TIMEOUT_MS): Promise<SharedBrowserTab[]> {
    if (this.state !== "open" || this.extension === undefined) return Promise.resolve(this.tabSnapshot());
    // An extension that stops answering never holds a reader: after the
    // bound, the tabs are reported as the relay last knew them.
    return new Promise((resolve) => {
      let finished = false;
      let ids: readonly number[] = [];
      const finish = (): void => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        for (const id of ids) this.pending.delete(id);
        resolve(this.tabSnapshot());
      };
      const timer = setTimeout(finish, timeoutMs);
      timer.unref?.();
      ids = this.refreshTargets(finish);
    });
  }

  /**
   * A JPEG of exactly one tab, taken on that tab's own debugger session
   * (`Page.captureScreenshot`): never another tab, and never by activating or
   * focusing anything. Fails rather than opening a closed session.
   */
  captureScreenshot(targetId: string, timeoutMs: number): Promise<{ readonly data: string; readonly epoch: number }> {
    const target = this.targets.get(targetId);
    if (this.state !== "open" || this.extension === undefined || target === undefined) {
      return Promise.reject(Object.assign(new Error("That tab is no longer in this conversation's group."), { code: "browser_tab_gone" }));
    }
    const epoch = this.epochCounter;
    return new Promise((resolve, reject) => {
      let settled = false;
      const id = this.ownCommand("Page.captureScreenshot", { format: "jpeg", quality: 70, captureBeyondViewport: false }, (message) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const data = message.result?.data;
        if (message.error !== undefined || typeof data !== "string") {
          reject(Object.assign(new Error("Chrome could not capture that tab."), { code: this.epochCounter === epoch ? "capture_failed" : "browser_tab_gone" }));
          return;
        }
        resolve({ data, epoch });
      }, target.sessionId);
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.pending.delete(id);
        reject(Object.assign(new Error("Chrome did not render the tab in time."), { code: "capture_timeout" }));
      }, timeoutMs);
      timer.unref?.();
    });
  }

  fromExtension(frame: Exclude<ExtensionFrame, { type: "hello" } | { type: "ping" } | { type: "handoff.resolve" } | { type: "focus.result" } | { type: "share.prepare" }>): void {
    switch (frame.type) {
      case "session.opened":
        if (this.state !== "opening") return;
        this.ownCommand("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, (message) => {
          if (message.error !== undefined) {
            this.failOpen(`Shared Chrome could not open this conversation's tab group: ${message.error.message}`);
            return;
          }
          this.clearOpenTimer();
          this.state = "open";
          for (const { agent, message: buffered } of this.buffered.splice(0)) {
            if (!agent.closed) this.fromAgent(agent, buffered);
          }
          for (const waiter of [...this.openWaiters]) waiter.resolve();
          this.options.onChange();
        });
        return;
      case "session.error":
        if (this.state === "opening") this.failOpen(`Shared Chrome could not open this conversation's tab group: ${frame.error.message}`);
        return;
      case "session.closed":
        // The user closed the group. A later command opens a fresh one; agents
        // must reconnect because every tab session they hold is gone.
        this.resetExtensionState("Shared Chrome closed this conversation's tab group.");
        for (const agent of this.agents) agent.rediscover = true;
        this.options.onChange();
        return;
      case "takeover":
        this.takeover(frame.targetId, frame.active);
        return;
      case "cdp":
        this.fromExtensionCdp(frame.message);
        return;
    }
  }

  status(): ConversationSessionStatus {
    const now = this.now();
    let shared = 0;
    for (const target of this.targets.values()) if (target.origin === "user") shared += 1;
    const userDriving = [...this.takeovers.values()].some((until) => until > now);
    return {
      threadId: this.threadId,
      tabCount: this.targets.size,
      sharedTabCount: shared,
      agentConnections: this.agents.size,
      driver: userDriving ? "user" : now - this.lastAgentActivity < (this.options.agentActivityMs ?? 10_000) ? "agent" : "idle",
    };
  }

  dispose(): void {
    this.clearOpenTimer();
    for (const waiter of [...this.openWaiters]) waiter.reject(new Error("Shared Chrome closed this conversation's session."));
    if (this.activityTimer !== undefined) clearTimeout(this.activityTimer);
    if (this.takeoverTimer !== undefined) clearTimeout(this.takeoverTimer);
  }

  // ---- extension side ------------------------------------------------------

  private open(): void {
    if (this.extension === undefined) return;
    this.state = "opening";
    const group = this.options.group();
    this.extension.send({ type: "session.open", session: this.threadId, group });
    this.clearOpenTimer();
    this.openTimer = setTimeout(() => this.failOpen("Shared Chrome did not open this conversation's tab group in time."), this.options.openTimeoutMs ?? 10_000);
    this.openTimer.unref?.();
  }

  private failOpen(message: string): void {
    this.clearOpenTimer();
    this.resetExtensionState(message);
    this.options.onChange();
  }

  private clearOpenTimer(): void {
    if (this.openTimer !== undefined) clearTimeout(this.openTimer);
    this.openTimer = undefined;
  }

  /** Forget everything the extension told this session and fail what waits on it. */
  private resetExtensionState(reason: string): void {
    this.clearOpenTimer();
    this.state = "closed";
    this.epochCounter += 1;
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const command of pending) {
      if (command.agent !== undefined && !command.agent.closed) {
        command.agent.link.send({ id: command.agentId, error: { code: ERROR_CODE, message: reason }, ...sessionOf(command.sessionId) });
      }
    }
    for (const { agent, message } of this.buffered.splice(0)) {
      if (!agent.closed) agent.link.send({ id: message.id!, error: { code: ERROR_CODE, message: reason }, ...sessionOf(message.sessionId) });
    }
    this.targets.clear();
    this.sessionTargets.clear();
    this.heldAttachments.length = 0;
    this.createdTargets.clear();
    this.pendingCreates = 0;
    this.takeovers.clear();
    for (const agent of this.agents) {
      agent.announced.clear();
      agent.rediscover = true;
    }
    // Own commands learn of the reset last, once the session state is consistent.
    for (const command of pending) command.own?.({ error: { code: ERROR_CODE, message: reason } });
    for (const waiter of [...this.openWaiters]) waiter.reject(new Error(reason));
  }

  private ownCommand(method: string, params: Record<string, unknown>, done: (message: CdpMessage) => void, sessionId?: string): number {
    const id = this.nextId++;
    this.pending.set(id, { agent: undefined, agentId: id, method, own: done, ...sessionOf(sessionId) });
    this.extension?.send({ type: "cdp", session: this.threadId, message: { id, method, params, ...sessionOf(sessionId) } });
    return id;
  }

  /**
   * `chrome.debugger` sends no `Target.targetInfoChanged`, so a listing would
   * show each tab as it was when attached. Ask every tab for its current info
   * (allowed on a tab session) before answering.
   */
  private refreshTargets(done: () => void): number[] {
    const targets = [...this.targets.values()];
    let remaining = targets.length;
    if (remaining === 0) {
      done();
      return [];
    }
    return targets.map((target) => this.ownCommand("Target.getTargetInfo", {}, (message) => {
      const info = targetInfoOf(message.result?.targetInfo);
      if (info !== undefined && info.targetId === target.targetId) target.info = { ...target.info, ...info };
      remaining -= 1;
      if (remaining === 0) done();
    }, target.sessionId));
  }

  private fromExtensionCdp(message: CdpMessage): void {
    if (message.id !== undefined) {
      const command = this.pending.get(message.id);
      if (command === undefined) return;
      this.pending.delete(message.id);
      if (command.own !== undefined) {
        command.own(message);
        return;
      }
      if (command.method === "Target.createTarget") this.settleCreate(message, command.agent);
      if (command.agent === undefined || command.agent.closed) return;
      command.agent.link.send({
        id: command.agentId,
        ...(message.error === undefined ? { result: message.result ?? {} } : { error: message.error }),
        ...sessionOf(command.sessionId),
      });
      return;
    }
    if (message.method === undefined) return;
    if (message.sessionId === undefined) {
      this.browserEvent(message.method, message.params ?? {});
      return;
    }
    // A tab's own event, or a child target's. Child attach/detach keeps routing current.
    const owner = this.sessionTargets.get(message.sessionId);
    if (owner === undefined) return;
    const params = message.params ?? {};
    if (message.method === "Target.attachedToTarget" && typeof params.sessionId === "string") this.sessionTargets.set(params.sessionId, owner);
    if (message.method === "Target.detachedFromTarget" && typeof params.sessionId === "string") this.sessionTargets.delete(params.sessionId);
    for (const agent of this.agents) {
      if (agent.announced.has(owner)) agent.link.send(message);
    }
  }

  private browserEvent(method: string, params: Record<string, unknown>): void {
    if (method === "Target.attachedToTarget") {
      const info = targetInfoOf(params.targetInfo);
      if (info === undefined || typeof params.sessionId !== "string" || (info.type !== "page" && info.type !== "webview")) return;
      // Playwright-style sessions announce a created tab before answering
      // `Target.createTarget`; hold it until that answer says whose it is.
      if (this.pendingCreates > 0) {
        this.heldAttachments.push(params);
        return;
      }
      this.addTarget(params, info);
      return;
    }
    if (method === "Target.detachedFromTarget") {
      const targetId = typeof params.targetId === "string" ? params.targetId
        : typeof params.sessionId === "string" ? this.sessionTargets.get(params.sessionId) : undefined;
      const target = targetId === undefined ? undefined : this.targets.get(targetId);
      if (target === undefined) return;
      this.targets.delete(target.targetId);
      this.takeovers.delete(target.targetId);
      for (const [session, owner] of [...this.sessionTargets]) if (owner === target.targetId) this.sessionTargets.delete(session);
      for (const agent of this.agents) {
        if (!agent.announced.delete(target.targetId)) continue;
        agent.link.send({ method: "Target.detachedFromTarget", params: { sessionId: target.sessionId, targetId: target.targetId } });
        if (agent.discover) agent.link.send({ method: "Target.targetDestroyed", params: { targetId: target.targetId } });
      }
      this.options.onChange();
      return;
    }
    if (method === "Target.targetInfoChanged") {
      const info = targetInfoOf(params.targetInfo);
      const target = info === undefined ? undefined : this.targets.get(info.targetId);
      if (target === undefined || info === undefined) return;
      target.info = { ...target.info, ...info };
      // Only to agents that already know the tab: for an unknown tab this
      // event would be adopted as a new, active tab.
      for (const agent of this.agents) {
        if (agent.discover && agent.announced.has(target.targetId)) {
          agent.link.send({ method: "Target.targetInfoChanged", params: { targetInfo: { ...target.info, attached: true } } });
        }
      }
    }
  }

  private settleCreate(message: CdpMessage, creator: AgentConnection | undefined): void {
    this.pendingCreates = Math.max(0, this.pendingCreates - 1);
    const created = message.result?.targetId;
    if (typeof created === "string") this.createdTargets.set(created, creator);
    if (this.pendingCreates === 0) {
      for (const params of this.heldAttachments.splice(0)) {
        const info = targetInfoOf(params.targetInfo);
        if (info !== undefined) this.addTarget(params, info);
      }
    }
    // The creator switches to the tab it opened (agent-browser's `tab new`).
    if (typeof created === "string" && creator !== undefined && this.targets.has(created)) this.drove(creator, created, true);
  }

  private addTarget(params: Record<string, unknown>, info: TargetInfo): void {
    const sessionId = params.sessionId as string;
    const existing = this.targets.get(info.targetId);
    const opener = info.openerId === undefined ? undefined : this.targets.get(info.openerId);
    const created = this.createdTargets.has(info.targetId);
    const creator = this.createdTargets.get(info.targetId);
    this.createdTargets.delete(info.targetId);
    const origin: TabOrigin = existing?.origin
      ?? (created ? "agent"
        : opener !== undefined ? (opener.origin === "agent" || opener.selected ? "agent" : "user")
          : params.tabOrigin === "agent" ? "agent" : "user");
    const target: Target = { targetId: info.targetId, sessionId, info, origin, selected: existing?.selected ?? false, drivenAt: existing?.drivenAt ?? 0 };
    this.targets.set(info.targetId, target);
    this.sessionTargets.set(sessionId, info.targetId);
    for (const agent of this.agents) {
      if (!agent.discover || agent.announced.has(info.targetId)) continue;
      // agent-browser adopts every announced page as its active tab. So a tab
      // is announced at once only to the connection it belongs to: the one
      // that opened it, or for a popup the one on the page that opened it.
      // Another client of the conversation (the turn's commands beside the
      // Browser tool) must not be moved onto it; like a tab the user shared,
      // it waits for that client's next connection, listed after its own tabs
      // (see targetsFor).
      const belongs = origin === "agent" && (created ? creator === undefined || creator === agent
        : opener === undefined || agent.lastTarget === undefined || agent.lastTarget === opener.targetId);
      if (belongs) {
        agent.announced.add(info.targetId);
        agent.link.send({ method: "Target.targetCreated", params: { targetInfo: { ...info, attached: false } } });
        // agent-browser adopts an announced page (a popup) as its active tab.
        if (opener !== undefined) this.drove(agent, info.targetId, false);
      } else {
        agent.rediscover = true;
      }
    }
    this.options.onChange();
  }

  private takeover(targetId: string, active: boolean): void {
    if (!this.targets.has(targetId)) return;
    if (active) this.takeovers.set(targetId, this.now() + (this.options.takeoverIdleMs ?? 30_000));
    else this.takeovers.delete(targetId);
    if (this.takeoverTimer !== undefined) clearTimeout(this.takeoverTimer);
    const next = Math.min(...this.takeovers.values());
    if (Number.isFinite(next)) {
      this.takeoverTimer = setTimeout(() => {
        const now = this.now();
        for (const [id, until] of [...this.takeovers]) if (until <= now) this.takeovers.delete(id);
        this.options.onChange();
      }, Math.max(0, next - this.now()) + 1);
      this.takeoverTimer.unref?.();
    }
    this.options.onChange();
  }

  private userDriving(targetId: string | undefined): boolean {
    if (targetId === undefined) return false;
    const until = this.takeovers.get(targetId);
    if (until === undefined) return false;
    if (until > this.now()) return true;
    this.takeovers.delete(targetId);
    return false;
  }

  // ---- agent side ----------------------------------------------------------

  private fromAgent(agent: AgentConnection, message: CdpMessage): void {
    const id = message.id!;
    const method = message.method!;
    const reply = (result: Record<string, unknown>): void => agent.link.send({ id, result, ...sessionOf(message.sessionId) });
    const fail = (text: string, code = ERROR_CODE): void => agent.link.send({ id, error: { code, message: text }, ...sessionOf(message.sessionId) });
    if (this.extension === undefined) {
      fail(SHARED_CHROME_DISCONNECTED);
      return;
    }
    if (this.state !== "open") {
      if (this.buffered.length >= MAX_BUFFERED) {
        fail("Shared Chrome is still opening this conversation's tab group; too many commands are waiting.");
        return;
      }
      this.buffered.push({ agent, message });
      if (this.state === "closed") this.open();
      return;
    }
    if (message.sessionId === undefined) {
      this.browserCommand(agent, id, method, message.params ?? {}, reply, fail);
      return;
    }
    const targetId = this.sessionTargets.get(message.sessionId);
    if (targetId === undefined) {
      fail(`No tab session ${message.sessionId} in shared Chrome: the tab was closed, left the conversation's group, or shared Chrome reconnected.`);
      return;
    }
    if (BROWSER_STATE_METHODS.has(method) || method.startsWith("Browser.") || method.startsWith("SystemInfo.")) {
      fail(`${method} is not allowed in shared Chrome: it changes or reads the state of the user's browser, not of the tab.`);
      return;
    }
    const kind = method.startsWith("Input.") ? "input" as const : NAVIGATION_METHODS.has(method) ? "navigation" as const : undefined;
    if (kind !== undefined && this.userDriving(targetId)) {
      fail(SHARED_CHROME_USER_DRIVING);
      return;
    }
    if (!SETUP_METHODS.has(method)) this.drove(agent, targetId, method === "Page.bringToFront" || kind !== undefined);
    if (kind !== undefined) this.activity(targetId, kind, method, message.params);
    this.forward(agent, message);
  }

  private browserCommand(
    agent: AgentConnection, id: number, method: string, params: Record<string, unknown>,
    reply: (result: Record<string, unknown>) => void, fail: (text: string, code?: number) => void,
  ): void {
    switch (method) {
      case "Browser.getVersion":
        // agent-browser probes liveness with this before every command; a
        // refusal makes it reconnect and list targets again, at a point where
        // no command is half done.
        if (agent.rediscover) {
          fail(SHARED_CHROME_TABS_CHANGED);
          return;
        }
        reply({ protocolVersion: "1.3", product: "Chrome/mono-agent-shared-chrome", revision: "", userAgent: "mono-agent shared Chrome relay", jsVersion: "" });
        return;
      case "Target.setDiscoverTargets": {
        agent.discover = params.discover === true;
        reply({});
        if (agent.discover) {
          for (const target of this.targetsFor(agent)) {
            agent.announced.add(target.targetId);
            agent.link.send({ method: "Target.targetCreated", params: { targetInfo: { ...target.info, attached: false } } });
          }
        }
        return;
      }
      case "Target.getTargets": {
        this.refreshTargets(() => {
          if (agent.closed) return;
          if (this.state !== "open") {
            fail(this.extension === undefined ? SHARED_CHROME_DISCONNECTED : "Shared Chrome closed this conversation's tab group.");
            return;
          }
          const visible = this.targetsFor(agent);
          for (const target of visible) agent.announced.add(target.targetId);
          reply({ targetInfos: visible.map((target) => ({ ...target.info, attached: false })) });
        });
        return;
      }
      case "Target.attachToTarget": {
        const target = typeof params.targetId === "string" ? this.targets.get(params.targetId) : undefined;
        if (target === undefined) {
          fail("No target with given id found");
          return;
        }
        if (params.flatten !== true) {
          fail("Shared Chrome supports only flat CDP sessions (attachToTarget with flatten: true).");
          return;
        }
        agent.announced.add(target.targetId);
        agent.link.send({ method: "Target.attachedToTarget", params: { sessionId: target.sessionId, targetInfo: { ...target.info, attached: true }, waitingForDebugger: false } });
        reply({ sessionId: target.sessionId });
        return;
      }
      case "Target.setAutoAttach":
      case "Target.detachFromTarget":
        // Tabs are attached by the extension for the session's lifetime.
        reply({});
        return;
      case "Target.getTargetInfo": {
        if (typeof params.targetId !== "string") {
          reply({ targetInfo: { targetId: "shared-chrome", type: "browser", title: "", url: "", attached: true, canAccessOpener: false } });
          return;
        }
        const target = this.targets.get(params.targetId);
        if (target === undefined) fail("No target with given id found");
        else reply({ targetInfo: { ...target.info, attached: agent.announced.has(target.targetId) } });
        return;
      }
      case "Target.createTarget": {
        if (typeof params.url !== "string") {
          fail("Target.createTarget needs a url.");
          return;
        }
        this.pendingCreates += 1;
        this.forward(agent, { id, method, params: { url: params.url, ...(params.background === true ? { background: true } : {}) } });
        return;
      }
      case "Target.closeTarget":
      case "Target.activateTarget": {
        const targetId = typeof params.targetId === "string" ? params.targetId : undefined;
        if (targetId === undefined || !this.targets.has(targetId)) {
          fail("No target with given id found");
          return;
        }
        if (method === "Target.closeTarget" && this.userDriving(targetId)) {
          fail(SHARED_CHROME_USER_DRIVING);
          return;
        }
        if (method === "Target.activateTarget") this.drove(agent, targetId, true);
        this.forward(agent, { id, method, params: { targetId } });
        return;
      }
      default:
        break;
    }
    fail(BROWSER_STATE_METHODS.has(method)
      ? `${method} is not allowed in shared Chrome: it changes the state of the user's browser, not of a tab.`
      : `${method} is not supported in shared Chrome: agents control the tabs in their conversation's group, not the browser.`, METHOD_NOT_FOUND);
  }

  /**
   * What an agent may list: its own tabs first (the one it last worked on at
   * the front, which agent-browser makes active on connect), then tabs the
   * user shared. With no tab of its own, nothing is listed: the agent opens
   * one, and a later reconnect lists the shared tabs behind it.
   */
  private targetsFor(agent: AgentConnection): Target[] {
    const all = [...this.targets.values()];
    const own = all.filter((target) => target.origin === "agent" || target.selected);
    const shared = all.filter((target) => !own.includes(target));
    agent.rediscover = false;
    if (own.length === 0) {
      if (shared.length > 0) agent.rediscover = true;
      return [];
    }
    const hinted = own.find((target) => target.targetId === agent.lastTarget);
    const first = hinted ?? own.reduce((latest, target) => target.drivenAt > latest.drivenAt ? target : latest, own[0]!);
    return [first, ...own.filter((target) => target !== first), ...shared];
  }

  private drove(agent: AgentConnection, targetId: string, explicit: boolean): void {
    const target = this.targets.get(targetId);
    if (target === undefined) return;
    agent.lastTarget = targetId;
    agent.link.drove?.(targetId);
    target.drivenAt = ++this.driveSequence;
    if (explicit) target.selected = true;
  }

  private activity(targetId: string, kind: "input" | "navigation", method: string, params: Record<string, unknown> | undefined): void {
    const point = method === "Input.dispatchMouseEvent" ? params
      : method === "Input.dispatchTouchEvent" && Array.isArray(params?.touchPoints) ? asRecord(params.touchPoints[0]) : undefined;
    const x = typeof point?.x === "number" && Number.isFinite(point.x) ? point.x : undefined;
    const y = typeof point?.y === "number" && Number.isFinite(point.y) ? point.y : undefined;
    this.extension?.send({ type: "activity", session: this.threadId, targetId, kind, method, ...(x === undefined ? {} : { x }), ...(y === undefined ? {} : { y }) });
    const wasIdle = this.now() - this.lastAgentActivity >= (this.options.agentActivityMs ?? 10_000);
    this.lastAgentActivity = this.now();
    if (this.activityTimer !== undefined) clearTimeout(this.activityTimer);
    this.activityTimer = setTimeout(() => this.options.onChange(), (this.options.agentActivityMs ?? 10_000) + 1);
    this.activityTimer.unref?.();
    if (wasIdle) this.options.onChange();
  }

  private forward(agent: AgentConnection, message: CdpMessage): void {
    if (this.pending.size >= MAX_PENDING) {
      agent.link.send({ id: message.id!, error: { code: ERROR_CODE, message: "Too many shared Chrome commands are in flight." }, ...sessionOf(message.sessionId) });
      if (message.method === "Target.createTarget") this.pendingCreates = Math.max(0, this.pendingCreates - 1);
      return;
    }
    const id = this.nextId++;
    this.pending.set(id, { agent, agentId: message.id!, method: message.method!, ...sessionOf(message.sessionId) });
    this.extension!.send({
      type: "cdp",
      session: this.threadId,
      message: { id, method: message.method!, ...(message.params === undefined ? {} : { params: message.params }), ...sessionOf(message.sessionId) },
    });
  }
}

function sessionOf(sessionId: string | undefined): { sessionId?: string } {
  return sessionId === undefined ? {} : { sessionId };
}

function targetInfoOf(value: unknown): TargetInfo | undefined {
  const info = asRecord(value);
  if (info === undefined || typeof info.targetId !== "string" || info.targetId.length === 0 || info.targetId.length > 128
    || typeof info.type !== "string") return undefined;
  return info as TargetInfo;
}
