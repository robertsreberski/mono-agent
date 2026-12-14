import { parsePickDetails, redactText, redactUrl } from "../../src/browser-pick.js";
import { BROWSER_EXTENSION_BUILD_PATTERN } from "../../src/browser-relay/protocol.js";
import { NotesLease } from "./notes-lease.js";
import { RelayConnection } from "./connection.js";
import { captureElement, CaptureRefused } from "./capture.js";
import { assetBase, recordedBuild } from "./generation.js";
import {
  AGENT_ACTIVE_MS, BROWSER_EXTENSION_FEATURES, DEBUGGER_IDLE_MS, DEFAULT_CONSOLE_URL, DISARMED, EXTENSION_BUILD, firstFreeColor, isGroupColor,
  NEUTRAL_OVERLAY, normalizeConsoleUrl, NOTES_LIMITS, restrictedPage, STORAGE_CONSOLE_URL,
  type BrowserGroupColor, type CdpMessage, type ConnectionState, type ContentHello, type ContentPing, type ContentToWorker,
  type ExtensionFrame, type OptionsStatus, type OverlayState, type PanelContext, type PanelNotesRequest, type PanelPick, type PanelRefusal, type PanelTab,
  type PanelTabGroup, type PanelTarget, type PanelToWorker, type PickState, type PickTarget, type RelayFrame, type ShareErrorCode,
  type WorkerToContent, type WorkerToPanel,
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
 * - Generations (see generation.ts): the worker finds its own build directory
 *   from its own script URL and compiled fingerprint, and checks that the
 *   folder still holds it (`build.json`, re-read at most every few seconds).
 *   While it does not, the worker drives, shares, picks and marks nothing;
 *   only a ↻ on the card (or the files coming back) restores it. A panel is
 *   served only after a handshake naming the worker's build from its exact
 *   URL. A command that acts on a page (anything but setup and reads) runs
 *   only after that page's own live content script of this build answered for
 *   it. Every command is fixed on arrival to its relay connection, its page
 *   and the user's latest take-over, and checked again after every wait and
 *   right before dispatch: nothing is carried over to another page, past a
 *   take-over or to another connection. Restraint (the user's input, a
 *   take-over, a cancelled pick, ending a mark, dragging a tab out of its
 *   group) works in every state.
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
/**
 * Commands that undo or replace a sticky command: once Chrome accepts one,
 * re-attaching must not restore what it undid. Chromium still accepts the
 * deprecated `Page.*DeviceMetricsOverride` aliases for the same override; they
 * only invalidate the remembered one and are never replayed themselves.
 */
const STICKY_RESETS: ReadonlyMap<string, string> = new Map([
  ["Emulation.clearDeviceMetricsOverride", "Emulation.setDeviceMetricsOverride"],
  ["Page.clearDeviceMetricsOverride", "Emulation.setDeviceMetricsOverride"],
  ["Page.setDeviceMetricsOverride", "Emulation.setDeviceMetricsOverride"],
]);
/** How long a check of the worker's own build directory counts, and the most it may take. */
const INTEGRITY_TTL_MS = 5_000;
const INTEGRITY_TIMEOUT_MS = 2_000;
/** The most one question to a page's content script may take. */
const CONTENT_PING_TIMEOUT_MS = 1_000;
/** How long a command that acts on a page waits for that page's protection to answer (a page still loading), by default. */
const PROTECTION_WAIT_MS = 10_000;
const PROTECTION_POLL_MS = 250;
const NONCE = /^[A-Za-z0-9-]{8,64}$/u;
/**
 * Commands that set up an agent's session or read a page. They act on
 * nothing the user does, so they need no protection from the page: domain
 * enables, lifecycle and auto-attach setup, the emulation and network setup
 * agents send to every tab (Playwright's included), and reads of the frame
 * tree, layout, DOM, accessibility tree and pixels. Page script, input, DOM
 * or CSS changes, request interception, dialogs and anything not named here
 * need the page's protection.
 */
const BOOTSTRAP_METHODS = new Set([
  "Page.enable", "Page.disable", "Runtime.enable", "Runtime.disable", "Network.enable", "Network.disable", "DOM.enable", "DOM.disable",
  "CSS.enable", "CSS.disable", "Accessibility.enable", "Accessibility.disable", "Log.enable", "Log.disable", "Inspector.enable",
  "Inspector.disable", "Performance.enable", "Performance.disable", "Security.enable", "Security.disable",
  "Page.setLifecycleEventsEnabled", "Target.setAutoAttach", "Runtime.runIfWaitingForDebugger", "Page.createIsolatedWorld",
  "Runtime.addBinding", "Runtime.removeBinding", "Page.removeScriptToEvaluateOnNewDocument", "Page.setInterceptFileChooserDialog",
  "Emulation.setFocusEmulationEnabled", "Emulation.setEmulatedMedia", "Emulation.setDeviceMetricsOverride", "Emulation.clearDeviceMetricsOverride",
  "Emulation.setUserAgentOverride", "Emulation.setLocaleOverride", "Emulation.setTimezoneOverride", "Page.setFontFamilies",
  "Network.setCacheDisabled", "Network.setExtraHTTPHeaders", "Network.setUserAgentOverride", "Network.setBypassServiceWorker",
  "Page.getFrameTree", "Page.getNavigationHistory", "Page.getLayoutMetrics", "Page.getResourceTree", "Page.captureScreenshot", "Page.bringToFront",
  "DOM.getDocument", "DOM.querySelector", "DOM.querySelectorAll", "DOM.describeNode", "DOM.getBoxModel", "DOM.getContentQuads", "DOM.getOuterHTML",
  "DOM.requestChildNodes", "Accessibility.getFullAXTree", "Accessibility.getPartialAXTree", "Accessibility.queryAXTree",
  "DOMSnapshot.captureSnapshot", "Runtime.getProperties", "Runtime.releaseObject", "Runtime.releaseObjectGroup", "Network.getResponseBody",
]);
/** Navigation needs the page's protection on a web page; a blank or error page has nothing of the user's to protect. */
const NAVIGATION_METHODS = new Set(["Page.navigate", "Page.reload", "Page.navigateToHistoryEntry", "Page.resetNavigationHistory", "Page.stopLoading", "Page.close"]);
type CommandNeed = "bootstrap" | "navigation" | "protected";
function commandNeed(method: string, params: Record<string, unknown>): CommandNeed {
  if (BOOTSTRAP_METHODS.has(method)) return "bootstrap";
  // Playwright's utility world on new documents: a name, no code. Any source is page script.
  if (method === "Page.addScriptToEvaluateOnNewDocument" && params.source === "") return "bootstrap";
  return NAVIGATION_METHODS.has(method) ? "navigation" : "protected";
}
const isWebUrl = (url: string | undefined): boolean => /^https?:/u.test(url ?? "");
/** Told to the agent while the worker's own generation is not on disk. */
export const RELOAD_REQUIRED = "mono-agent for Chrome must be reloaded before it can use Chrome: its files changed since Chrome loaded it. "
  + "Ask the user to press ↻ (Reload) on the mono-agent for Chrome card in chrome://extensions.";
/** Told to the agent for a tab whose content script is another build (no overlay, no take-over detection). */
export const TAB_GENERATION = "This tab runs another build of mono-agent for Chrome than its service worker, so its take-over protection is off. "
  + "Ask the user to press ↻ (Reload) on the mono-agent for Chrome card in chrome://extensions, then reload the tab.";
/** Told to the agent when a web page's protection did not answer in time. */
export const UNPROTECTED_PAGE = "mono-agent for Chrome could not confirm its take-over protection in this tab: the page's script did not answer. "
  + "Retry once the page has loaded. If a dialog is open in the tab, ask the user to answer it. "
  + "If it keeps failing, open the page in a new tab or ask the user to reload this one (Chrome may not let extensions run on this page).";
/** Told to the agent for a command that acts on a page with no web page to protect (blank, error, file). */
export const NOT_A_WEB_PAGE = "This tab shows no web page that mono-agent for Chrome can protect. "
  + "Navigate a new blank tab instead, or ask the user to open an http or https page in this one.";
/** Told to the agent when the tab loaded another page while its command waited. */
export const PAGE_CHANGED = "The page in this tab changed while the command waited. Retry it on the new page.";
const USER_INTERACTING = "The user is interacting with this tab. Retry after they finish.";
/** Told to the agent when the user took a tab over, and handed it back, while its command waited. */
export const USER_TOOK_OVER = "The user took over this tab while the command waited. Look at the tab again before you act on it.";
/** Why a command of a relay connection that has ended does not run (its answer is not sent anywhere). */
export const RELAY_CHANGED = "mono-agent for Chrome's connection to the console ended while the command waited.";
const NOT_IN_GROUP = "That tab is no longer in this conversation's group.";
/**
 * A tab that shows nothing yet: the empty document of a new tab, with no
 * page on the way. Only this may be navigated without protection; a data:,
 * file:, error or other non-web page may hold the user's content.
 */
const isBlankTab = (tab: chrome.tabs.Tab): boolean =>
  (tab.url === "about:blank" || tab.url === "" || tab.url === undefined)
  && (tab.pendingUrl === undefined || tab.pendingUrl === "" || tab.pendingUrl === "about:blank");

/**
 * What an agent command was accepted under, frozen before anything
 * asynchronous. It runs only while all of it still holds; nothing is carried
 * over to another page, a take-over or another relay connection.
 */
interface Admission {
  readonly tab: TabRecord;
  readonly method: string;
  readonly need: CommandNeed;
  /** The relay connection the command came over. */
  readonly relay: number;
  /** The page it was meant for (the tab's navigation epoch when it arrived). */
  epoch: number;
  /** The user's latest take-over of the tab when it arrived. */
  readonly user: number;
}

/**
 * The worker's own generation: `intact` while the folder still holds the
 * build directory its script was loaded from. Anything else refuses every
 * capability; only definite answers retire what the worker started.
 */
export type WorkerIntegrity =
  | { readonly state: "intact"; readonly base: string }
  | { readonly state: "invalid_location" | "missing" | "replaced" | "unknown" };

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

/** One side panel connection, bound to the Chrome window it shows (D3 of the share/pick plan). */
interface PanelBinding {
  readonly id: number;
  readonly port: chrome.runtime.Port;
  /** The window the panel belongs to, once `panel.hello` was checked. */
  windowId: number | null;
  /** The panel document's own tab, when the panel page is open as a tab (diagnostics and tests). */
  ownTabId: number | null;
  /** The conversation the panel's console shows now. */
  context: PanelContext | null;
  toggle: boolean;
  closed: boolean;
  superseded: boolean;
  hello: boolean;
  /** The port comes from exactly this worker's own panel URL. */
  readonly exact: boolean;
  /** The handshake passed and nothing refused the panel since: only now may it see or ask anything. */
  verified: boolean;
  /** This connection's handshake nonce. */
  nonce: string | null;
  notes?: NotesLease;
  targetTimer: ReturnType<typeof setTimeout> | undefined;
}

/** How long a side-panel share waits for the console to open the conversation's session. */
const SHARE_PREPARE_TIMEOUT_MS = 12_000;
const SHARE_MESSAGES: Readonly<Record<ShareErrorCode, string>> = {
  not_connected: "Not connected to the console.",
  console_outdated: "This console cannot share tabs from the side panel yet. Update it, or drag the tab into the conversation's group.",
  context_changed: "The conversation in the panel changed. Check it and try again.",
  no_conversation: "Open a conversation in the panel first.",
  target_changed: "The tab changed. Check it and try again.",
  restricted_page: "Chrome does not let mono-agent use this page.",
  in_other_conversation: "This tab is shared with another conversation. Stop sharing it there first.",
  in_user_group: "This tab is in one of your tab groups. Drag it out of the group first.",
  group_in_other_window: "This conversation's tabs are in another window. Drag the tab into that group instead.",
  thread_unavailable: "This conversation cannot use Chrome.",
  open_failed: "The console could not open this conversation's tab group.",
  busy: "The console is busy. Try again in a moment.",
  timeout: "The console did not answer in time.",
  group_edit_failed: "Check the tab group. If needed, drag the tab out and try again.",
  not_shared: "This tab is no longer shared with that conversation.",
  panel_replaced: "Another mono-agent panel took over this window.",
  reload_required: "Reload mono-agent for Chrome: press ↻ on its card in chrome://extensions.",
};

interface HandoffRecord {
  readonly handoffId: string;
  readonly thread: string;
  readonly reason: string;
  readonly expiresAt: string;
  readonly tabId: number | null;
}

export interface HostOptions {
  readonly version: string;
  /** The compiled build fingerprint; defaults to this bundle's own (tests pass a fictional one). */
  readonly build?: string;
  /** The worker's own script URL (`self.location.href`): its build directory comes from here and nowhere else. */
  readonly scriptUrl: string;
  /** Read one of the extension's own files as it is on disk now; `undefined` when it is missing (tests pass a fake). */
  readonly readOwnFile?: (url: string) => Promise<string | undefined>;
  /** How long a command that acts on a web page waits for its protection to answer (tests shorten it). */
  readonly protectionWaitMs?: number;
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
  /** A panel edit is not consent until confirmed. A failed rollback is not a user drag. */
  private readonly unconfirmed = new Map<number, number>();
  /** When recent tabs were created, to tell an agent's popup from a tab the user drags in. */
  private readonly opened = new Map<number, number>();
  private readonly takeover: TakeoverTracker;
  private readonly revoking = new Map<number, ReturnType<typeof setTimeout>>();
  /** Every connected panel, and the one panel each window delivers to. */
  private readonly panels = new Set<PanelBinding>();
  private readonly windowPanels = new Map<number, PanelBinding>();
  private nextPanelId = 1;
  /** Keep a winner's rank even after it closes: an older hello may still be awaiting Chrome. */
  private readonly panelRank = new Map<number, number>();
  /** The relay answers `share.prepare` (its `welcome` named the feature). */
  private relayShare = false;
  private relayGeneration = 0;
  private readonly shareWaits = new Map<string, (outcome: "ok" | ShareErrorCode) => void>();
  private shareSequence = 0;
  /** Bumped on every load or navigation of a tab, and on every tab switch in a window: a request or capture across one is refused. */
  private readonly navEpochs = new Map<number, number>();
  private readonly activeEpochs = new Map<number, number>();
  private epochCounter = 0;
  private groupQueue: Promise<unknown> = Promise.resolve();
  private readonly debuggerIdleMs: number;
  /** This worker's compiled build. */
  readonly build: string;
  /** Its asset base from its own script URL (`""` flat, `b/<build>/`), or undefined when that URL is not its own exact one. */
  private readonly base: string | undefined;
  private readonly readOwnFile: (url: string) => Promise<string | undefined>;
  private integrityCheck: { readonly at: number; pending: boolean; result: Promise<WorkerIntegrity> } | undefined;
  /** The last definite answer; undefined before the first. */
  private intact: boolean | undefined;
  /** Tabs whose page runs another build or a stopped content script, with the navigation epoch that was learned in. */
  private readonly mismatches = new Map<number, number>();
  /** Agent input commands accepted for a tab and not yet answered: marks may not arm meanwhile. */
  private readonly inputReservations = new Map<number, number>();
  private readonly protectionWaitMs: number;

  constructor(options: HostOptions) {
    this.now = options.now ?? Date.now;
    this.build = options.build ?? EXTENSION_BUILD;
    this.base = assetBase(options.scriptUrl, chrome.runtime.getURL(""), this.build, "background.js");
    this.readOwnFile = options.readOwnFile ?? readExtensionFile;
    this.protectionWaitMs = options.protectionWaitMs ?? PROTECTION_WAIT_MS;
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
      build: this.build,
      // From this worker's own script URL only: flat, b/<build>/, or nothing when that URL is not its own exact one.
      ...(this.base === undefined ? {} : { layout: this.base === "" ? "flat" as const : "versioned" as const }),
      platform: async () => typeof chrome.runtime.getPlatformInfo === "function" ? (await chrome.runtime.getPlatformInfo()).os : undefined,
      features: [...BROWSER_EXTENSION_FEATURES],
      onFrame: (frame) => {
        // The connection a frame came over, fixed on arrival: what it asks for is answered only there.
        const relay = this.relayGeneration;
        void this.ready.then(() => this.onFrame(frame, relay));
      },
      onWelcome: (features) => {
        this.relayShare = features.includes("share");
        void this.ready.then(() => this.onWelcome());
      },
      onLost: () => {
        // At once: every command of the lost connection fails its next check from here on.
        this.relayGeneration += 1;
        this.relayShare = false;
        void this.ready.then(() => this.onLost());
      },
      onState: (state) => {
        this.broadcastPanels({ type: "worker.connection", connection: state });
        this.scheduleTarget();
      },
      ...(options.WebSocketImpl === undefined ? {} : { WebSocketImpl: options.WebSocketImpl }),
    });
    this.ready = this.restore();
    // Learn early whether this generation is still on disk; every capability asks again anyway.
    void this.ready.then(() => this.integrity());
  }

  async consoleUrl(): Promise<string> {
    const stored = await chrome.storage.local.get(STORAGE_CONSOLE_URL);
    return normalizeConsoleUrl(stored[STORAGE_CONSOLE_URL]) ?? DEFAULT_CONSOLE_URL;
  }

  connectionState(): ConnectionState {
    return this.connection.current;
  }

  /** The options page's view: the connection, this build, and whether its own files are still in place. */
  async optionsStatus(): Promise<OptionsStatus> {
    const integrity = await this.integrity();
    return { ...this.connection.current, build: this.build, intact: integrity.state === "intact" };
  }

  // ---- this worker's own generation --------------------------------------------

  /**
   * Whether the folder still holds the build directory this worker was
   * loaded from, re-read at most every {@link INTEGRITY_TTL_MS} (never cached
   * when the answer is unknown) and never longer than {@link INTEGRITY_TIMEOUT_MS}.
   */
  integrity(): Promise<WorkerIntegrity> {
    const now = Date.now();
    const cached = this.integrityCheck;
    if (cached !== undefined && (cached.pending || now - cached.at < INTEGRITY_TTL_MS)) return cached.result;
    const check: { readonly at: number; pending: boolean; result: Promise<WorkerIntegrity> } = { at: now, pending: true, result: Promise.resolve({ state: "unknown" }) };
    check.result = this.checkIntegrity().then((result) => {
      check.pending = false;
      if (result.state === "unknown" && this.integrityCheck === check) this.integrityCheck = undefined;
      this.integrityChanged(result);
      return result;
    });
    this.integrityCheck = check;
    return check.result;
  }

  /** The content script file of this generation, or undefined while the worker may not inject one. */
  async contentScriptFile(): Promise<string | undefined> {
    const integrity = await this.integrity();
    return integrity.state === "intact" ? `${integrity.base}content.js` : undefined;
  }

  private async checkIntegrity(): Promise<WorkerIntegrity> {
    if (this.base === undefined) return { state: "invalid_location" };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const text = await Promise.race([
        this.readOwnFile(chrome.runtime.getURL(`${this.base}build.json`)),
        new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), INTEGRITY_TIMEOUT_MS); }),
      ]);
      if (text === null) return { state: "unknown" };
      if (text === undefined) return { state: "missing" };
      return recordedBuild(text) === this.build ? { state: "intact", base: this.base } : { state: "replaced" };
    } catch {
      return { state: "unknown" };
    } finally {
      clearTimeout(timer);
    }
  }

  private integrityChanged(result: WorkerIntegrity): void {
    if (result.state === "unknown") return;
    const before = this.intact;
    this.intact = result.state === "intact";
    if (before !== false && !this.intact) this.retireCapabilities();
  }

  /**
   * The worker's own generation left the folder: stop what it started. Each
   * panel is told why and unbound (its picks and notes end); debuggers detach.
   * Group membership, take-overs and handoffs stay as they are.
   */
  private retireCapabilities(): void {
    for (const binding of [...this.panels]) if (binding.verified) this.refusePanel(binding, "worker_stale");
    for (const tab of this.tabs.values()) void this.detach(tab, true);
  }

  /** Whether the worker may act for the user or an agent now (a fresh or cached check). */
  private async capable(): Promise<boolean> {
    return (await this.integrity()).state === "intact";
  }

  /**
   * Ask the content script in a tab's current main document which build it
   * runs: `same` only for a live script of this build; `other` for another
   * build or a script that stopped; `none` when nothing answered in time.
   */
  private async ping(tabId: number): Promise<"same" | "other" | "none"> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const reply: unknown = await Promise.race([
        chrome.tabs.sendMessage(tabId, { type: "worker.ping", build: this.build } satisfies WorkerToContent, { frameId: 0 }),
        new Promise((resolve) => { timer = setTimeout(() => resolve(undefined), CONTENT_PING_TIMEOUT_MS); }),
      ]);
      if (typeof reply !== "object" || reply === null) return "none";
      const { build, active } = reply as Partial<ContentPing>;
      return build === this.build && active === true ? "same" : "other";
    } catch {
      return "none";
    } finally {
      clearTimeout(timer);
    }
  }

  /** Whether the tab's current page is known to run another build or a stopped content script. */
  private knownMismatch(tabId: number): boolean {
    return this.mismatches.get(tabId) === (this.navEpochs.get(tabId) ?? 0);
  }

  /**
   * Positive protection for a command that acts on a page: this worker's
   * own content script answers, live, from the page the command was meant
   * for. Asked for every such command, never cached, retried while that page
   * loads and bounded by {@link HostOptions.protectionWaitMs}. If the tab
   * loads another page meanwhile, the command is refused, never carried over,
   * even when the new page answers or is blank. Navigating the blank tab it
   * was sent for needs none; anything else on a page without an http(s)
   * address has none and is refused at once.
   */
  private async protection(admission: Admission): Promise<void> {
    const { tab } = admission;
    const deadline = Date.now() + this.protectionWaitMs;
    for (;;) {
      const current = await chrome.tabs.get(tab.tabId).catch(() => undefined);
      if (current === undefined) throw cdpFailure(NOT_IN_GROUP);
      this.live(admission);
      // Meant for the page shown when it arrived, whatever is shown now.
      if ((this.navEpochs.get(tab.tabId) ?? 0) !== admission.epoch) throw cdpFailure(PAGE_CHANGED);
      if (admission.need === "navigation" && isBlankTab(current)) return;
      if (!isWebUrl(current.url) && !isWebUrl(current.pendingUrl)) throw cdpFailure(NOT_A_WEB_PAGE);
      const answer = await this.ping(tab.tabId);
      this.live(admission);
      // An answer is about the page it came from: a load meanwhile ends the command.
      if ((this.navEpochs.get(tab.tabId) ?? 0) !== admission.epoch) throw cdpFailure(PAGE_CHANGED);
      if (answer === "same") {
        this.mismatches.delete(tab.tabId);
        return;
      }
      if (answer === "other") {
        this.mismatches.set(tab.tabId, admission.epoch);
        throw cdpFailure(TAB_GENERATION);
      }
      if (Date.now() >= deadline) throw cdpFailure(UNPROTECTED_PAGE);
      await new Promise((resolve) => setTimeout(resolve, PROTECTION_POLL_MS));
    }
  }

  /** Marks may not arm, and agent input may not start, while the user owns a tab's input. */
  private inputBlocked(tabId: number): boolean {
    return this.revoking.has(tabId) || [...this.panels].some(({ notes }) => notes?.tabId === tabId && notes.ownsInput);
  }

  private reserveInput(tabId: number, delta: 1 | -1): void {
    const count = (this.inputReservations.get(tabId) ?? 0) + delta;
    if (count > 0) this.inputReservations.set(tabId, count);
    else this.inputReservations.delete(tabId);
  }

  /**
   * Checked after every wait: the tab is still this conversation's (not
   * revoked, not given again), the relay connection the command came over is
   * still the current one, and, for a command that acts on the page, the
   * user has not taken the tab over since it arrived (even if they handed it
   * back since).
   */
  private live(admission: Admission): void {
    const { tab } = admission;
    if (this.tabs.get(tab.tabId) !== tab) throw cdpFailure(NOT_IN_GROUP);
    if (admission.relay !== this.relayGeneration || !this.connection.connected) throw cdpFailure(RELAY_CHANGED);
    if (admission.need !== "bootstrap" && this.takeover.userEpoch(tab.tabId) !== admission.user) {
      throw cdpFailure(this.takeover.isUserDriving(tab.tabId) ? USER_INTERACTING : USER_TOOK_OVER);
    }
  }

  /**
   * The last check, right before Chrome runs the command: everything
   * {@link live} checks, the worker's own build is still on disk, the page is
   * the one the command was meant for, and the user is not driving it or
   * marking in it. While the user drives a tab, only setup and reads run:
   * page script cannot be told apart from an edit, so it waits like input.
   */
  private dispatchable(admission: Admission): void {
    const { tab, method, need } = admission;
    this.live(admission);
    if (this.intact !== true) throw cdpFailure(RELOAD_REQUIRED);
    if (this.knownMismatch(tab.tabId)) throw cdpFailure(TAB_GENERATION);
    if (need !== "bootstrap" && (this.navEpochs.get(tab.tabId) ?? 0) !== admission.epoch) throw cdpFailure(PAGE_CHANGED);
    if (need !== "bootstrap" && this.takeover.isUserDriving(tab.tabId)) throw cdpFailure(USER_INTERACTING);
    if (method.startsWith("Input.") && this.inputBlocked(tab.tabId)) throw cdpFailure(USER_INTERACTING);
  }

  // ---- startup and persistence ----------------------------------------------

  private async restore(): Promise<void> {
    const local = await chrome.storage.local.get(STORAGE_SESSIONS);
    const session = await chrome.storage.session.get([STORAGE_TABS, STORAGE_HANDOFFS]);
    const storedSessions = (local[STORAGE_SESSIONS] ?? {}) as Record<string, Partial<SessionRecord> & { unconfirmed?: number[] }>;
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
      const sameBrowser = session[STORAGE_TABS] !== undefined;
      let group = sameBrowser ? groups.find((item) => item.id === stored.groupId) : undefined;
      if (!sameBrowser && !stored.unconfirmed?.length) {
        // Both sides must be unique. Group and tab ids can be reused after a
        // browser restart, and unresolved edits can no longer be identified.
        const matches = groups.filter((item) => item.title === record.title);
        const owners = Object.values(storedSessions).filter((item) => item.title === record.title);
        if (matches.length === 1 && owners.length === 1) group = matches[0];
      }
      if (group !== undefined && !claimed.has(group.id)) {
        record.groupId = group.id;
        claimed.add(group.id);
        for (const tab of await chrome.tabs.query({ groupId: group.id })) {
          if (tab.id === undefined) continue;
          if (stored.unconfirmed?.includes(tab.id)) {
            this.unconfirmed.set(tab.id, group.id);
            continue;
          }
          const known = storedTabs[String(tab.id)];
          const origin: TabOrigin = known?.thread === thread && (known.origin === "agent" || known.origin === "user")
            ? known.origin : "user";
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
    const sessions: Record<string, Omit<SessionRecord, "thread" | "autoAttach"> & { unconfirmed?: number[] }> = {};
    // Only conversations with a group need to outlive the worker; the relay re-sends
    // `session.open` before it uses any other.
    for (const record of this.sessions.values()) {
      if (record.groupId === null) continue;
      const unconfirmed = [...this.unconfirmed].filter(([, group]) => group === record.groupId).map(([id]) => id);
      sessions[record.thread] = { ...(unconfirmed.length ? { unconfirmed } : {}), title: record.title, requestedColor: record.requestedColor, color: record.color, groupId: record.groupId };
    }
    const tabs: Record<string, { thread: string; origin: TabOrigin }> = {};
    for (const tab of this.tabs.values()) tabs[String(tab.tabId)] = { thread: tab.thread, origin: tab.origin };
    await chrome.storage.local.set({ [STORAGE_SESSIONS]: sessions });
    await chrome.storage.session.set({ [STORAGE_TABS]: tabs, [STORAGE_HANDOFFS]: Object.fromEntries(this.handoffs) });
    this.scheduleTarget();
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
    for (const settle of [...this.shareWaits.values()]) settle("not_connected");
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

  private onFrame(frame: RelayFrame, relay: number): void {
    switch (frame.type) {
      case "session.open":
        void this.openSession(frame.session, frame.group.title, frame.group.color ?? null, relay);
        return;
      case "cdp":
        void this.onCdp(frame.session, frame.message, relay);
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
        void this.onFocus(frame.session, frame.requestId, frame.targetId, relay);
        return;
      case "probe":
        void this.onProbe(frame.requestId, relay);
        return;
      case "share.ready":
        this.shareWaits.get(frame.requestId)?.(frame.ok ? "ok" : frame.error?.code ?? "open_failed");
        return;
      default:
    }
  }

  private async openSession(thread: string, title: string, color: BrowserGroupColor | null, relay: number): Promise<void> {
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
    if (this.sessions.get(thread) === record) this.sendOver(relay, { type: "session.opened", session: thread });
  }

  /** D2: the conversation was archived or deleted; its group turns grey and keeps its tabs. */
  private async endSession(thread: string): Promise<void> {
    const record = this.sessions.get(thread);
    if (record === undefined) return;
    // Retire ownership synchronously. An immediate restore may open a fresh
    // session while Chrome is still detaching the previous one's debugger.
    this.sessions.delete(thread);
    const detaching: Promise<void>[] = [];
    for (const tab of [...this.tabs.values()]) {
      if (tab.thread !== thread) continue;
      this.forgetTab(tab.tabId);
      detaching.push(this.detach(tab, false));
      void this.pushOverlay(tab.tabId);
    }
    for (const handoff of [...this.handoffs.values()]) if (handoff.thread === thread) this.handoffs.delete(handoff.handoffId);
    await Promise.all(detaching);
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

  /** Send an answer only over the connection whose frame asked for it; a later connection never hears it. */
  private sendOver(relay: number, frame: ExtensionFrame): void {
    if (relay === this.relayGeneration) this.connection.send(frame);
  }

  private reply(relay: number, thread: string, id: number, sessionId: string | undefined, outcome: { result: Record<string, unknown> } | { error: { code: number; message: string } }): void {
    this.sendOver(relay, { type: "cdp", session: thread, message: { id, ...outcome, ...(sessionId === undefined ? {} : { sessionId }) } });
  }

  private async onCdp(thread: string, message: CdpMessage, relay: number): Promise<void> {
    // A command of a connection that has ended is not started at all.
    if (message.id === undefined || message.method === undefined || relay !== this.relayGeneration) return;
    const { id, method, sessionId } = message;
    const params = message.params ?? {};
    const fail = (text: string): void => this.reply(relay, thread, id, sessionId, { error: { code: CDP_ERROR, message: text } });
    const record = this.sessions.get(thread);
    if (record === undefined) {
      fail("mono-agent for Chrome has no tab group for this conversation; reconnect.");
      return;
    }
    try {
      if (sessionId === undefined) {
        // Nothing is opened or driven by a worker whose own generation left the folder.
        if (!await this.capable()) {
          fail(RELOAD_REQUIRED);
          return;
        }
        this.reply(relay, thread, id, undefined, { result: await this.browserCommand(record, method, params, relay) });
        return;
      }
      const tab = this.tabBySession(thread, sessionId);
      if (tab === undefined) {
        fail(`No tab found for sessionId: ${sessionId}`);
        return;
      }
      const child = sessionId === tab.session ? undefined : sessionId;
      if (child === undefined && method === "Target.getTargetInfo") {
        this.reply(relay, thread, id, sessionId, { result: { targetInfo: await this.targetInfo(tab) } });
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
        const result = await this.tabCommand(tab, child, method, params, relay);
        if (!await this.inOwnGroup(tab)) {
          fail("That tab is no longer in this conversation's group.");
          return;
        }
        this.reply(relay, thread, id, sessionId, { result });
        return;
      }
      this.reply(relay, thread, id, sessionId, { result: await this.tabCommand(tab, child, method, params, relay) });
    } catch (error) {
      const cdp = cdpError(error);
      this.reply(relay, thread, id, sessionId, { error: cdp });
    }
  }

  private async browserCommand(record: SessionRecord, method: string, params: Record<string, unknown>, relay: number): Promise<Record<string, unknown>> {
    // Nothing is opened, closed or shown for a connection that ended while the worker checked its files.
    if (relay !== this.relayGeneration) throw cdpFailure(RELAY_CHANGED);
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
        const tab = await this.createTab(record, params.url, params.background === true, relay);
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

  private async tabCommand(tab: TabRecord, child: string | undefined, method: string, params: Record<string, unknown>, relay: number): Promise<Record<string, unknown>> {
    const input = method.startsWith("Input.");
    const need = commandNeed(method, params);
    // Frozen now, before any wait: the page, the take-overs and the connection this command is for.
    const admission: Admission = {
      tab, method, need, relay, epoch: this.navEpochs.get(tab.tabId) ?? 0, user: this.takeover.userEpoch(tab.tabId),
    };
    this.live(admission);
    if (need !== "bootstrap" && this.takeover.isUserDriving(tab.tabId)) throw cdpFailure(USER_INTERACTING);
    if (input && this.inputBlocked(tab.tabId)) throw cdpFailure(USER_INTERACTING);
    tab.inFlight += 1;
    tab.lastCommand = this.now();
    // Accepted input keeps marks from arming from now on. The user's own input
    // still counts as theirs until the command is actually dispatched.
    if (input) this.reserveInput(tab.tabId, 1);
    let dispatched = false;
    try {
      // Nothing is driven by a worker whose own generation left the folder.
      if (!await this.capable()) throw cdpFailure(RELOAD_REQUIRED);
      this.live(admission);
      if (need === "bootstrap" && this.knownMismatch(tab.tabId)) throw cdpFailure(TAB_GENERATION);
      // A command that acts on a page needs that page's live protection, asked now.
      if (need !== "bootstrap") await this.protection(admission);
      await this.ensureAttached(tab, relay);
      this.live(admission);
      if (need !== "bootstrap" && !await this.inOwnGroup(tab)) throw cdpFailure(NOT_IN_GROUP);
      this.dispatchable(admission);
      if (input) {
        this.takeover.agentInputStarted(tab.tabId);
        dispatched = true;
      }
      const target: chrome.debugger.DebuggerSession = child === undefined ? { tabId: tab.tabId } : { tabId: tab.tabId, sessionId: child };
      const result = (await chrome.debugger.sendCommand(target, method, params)) as Record<string, unknown> | undefined;
      if (child === undefined && STICKY_METHODS.has(method)) tab.sticky.set(method, params);
      const reset = child === undefined ? STICKY_RESETS.get(method) : undefined;
      if (reset !== undefined) tab.sticky.delete(reset);
      return result ?? {};
    } finally {
      if (input) {
        this.reserveInput(tab.tabId, -1);
        if (dispatched) this.takeover.agentInputFinished(tab.tabId);
      }
      tab.inFlight -= 1;
      tab.lastCommand = this.now();
      this.scheduleIdleDetach(tab);
    }
  }

  private async ensureAttached(tab: TabRecord, relay: number): Promise<void> {
    // While a re-attach is still replaying, later commands wait for it, so the
    // agent's own commands (a viewport clear, say) are never sent between replayed ones.
    if (tab.attached && tab.attaching === undefined) return;
    tab.attaching ??= (async () => {
      const current = await chrome.tabs.get(tab.tabId);
      if (NON_DEBUGGABLE.test(current.url ?? "")) throw cdpFailure(`Chrome does not allow debugging ${current.url ?? "this page"}.`);
      if (relay !== this.relayGeneration) throw cdpFailure(RELAY_CHANGED);
      await chrome.debugger.attach({ tabId: tab.tabId }, DEBUGGER_PROTOCOL);
      // The connection ended or the tab left the conversation while Chrome attached:
      // let go at once and replay nothing for it.
      if (relay !== this.relayGeneration || this.tabs.get(tab.tabId) !== tab) {
        await chrome.debugger.detach({ tabId: tab.tabId }).catch(() => undefined);
        throw cdpFailure(relay !== this.relayGeneration ? RELAY_CHANGED : NOT_IN_GROUP);
      }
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
    this.scheduleTarget();
  }

  private async createTab(record: SessionRecord, url: string, background: boolean, relay: number): Promise<TabRecord> {
    const group = record.groupId === null ? undefined : await chrome.tabGroups.get(record.groupId).catch(() => undefined);
    if (group === undefined) record.groupId = null;
    const windowId = group?.windowId ?? (await chrome.windows.getLastFocused({ windowTypes: ["normal"] }).catch(() => undefined))?.id;
    if (relay !== this.relayGeneration) throw cdpFailure(RELAY_CHANGED);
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
    await this.serialized(() => this.groupLocked(record, tabId, windowId));
  }

  /** {@link addToGroup}'s edit; the caller holds the group queue. */
  private async groupLocked(record: SessionRecord, tabId: number, windowId: number): Promise<void> {
    const group = record.groupId === null ? undefined : await chrome.tabGroups.get(record.groupId).catch(() => undefined);
    if (group !== undefined) {
      await retryEdit(() => chrome.tabs.group({ groupId: group.id, tabIds: [tabId] }));
      if (group.collapsed) await retryEdit(() => chrome.tabGroups.update(group.id, { collapsed: false })).catch(() => undefined);
      return;
    }
    record.groupId = await retryEdit(() => chrome.tabs.group({ tabIds: [tabId], createProperties: { windowId } }));
    record.color = record.requestedColor ?? await this.freeColor(windowId, record.groupId);
    const connected = this.connection.connected;
    await retryEdit(() => chrome.tabGroups.update(record.groupId!, { title: record.title, color: connected ? record.color! : "grey", collapsed: false }));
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
      // An event may predate a rollback or a subsequent drag. Trust live membership only.
      const tab = await chrome.tabs.get(tabId).catch(() => undefined);
      if (tab === undefined || tab.groupId !== groupId || this.unconfirmed.get(tabId) === groupId) return;
      if (this.unconfirmed.delete(tabId)) void this.save();
      const current = this.tabs.get(tabId);
      const owner = groupId === -1 ? undefined : [...this.sessions.values()].find((record) => record.groupId === groupId);
      if (current?.thread === owner?.thread) return;
      if (current !== undefined) this.removeTab(tabId);
      if (owner === undefined) return;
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
    this.retirePage(tabId);
    this.mismatches.delete(tabId);
    this.opened.delete(tabId);
    if (this.unconfirmed.delete(tabId)) void this.save();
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
  private async onFocus(thread: string, requestId: string, targetId: string, relay: number): Promise<void> {
    const answer = (result: { ok: boolean; active?: boolean; windowFocused?: boolean; error?: { code: string } }): void => {
      this.sendOver(relay, { type: "focus.result", session: thread, requestId, ...result });
    };
    const record = this.sessions.get(thread);
    const tab = this.tabByTarget(thread, targetId);
    const inGroup = tab === undefined || record?.groupId == null ? undefined
      : await chrome.tabs.get(tab.tabId).then((current) => current.groupId === record.groupId ? current : undefined, () => undefined);
    if (tab === undefined || inGroup === undefined) {
      answer({ ok: false, error: { code: "tab_not_found" } });
      return;
    }
    // Asked over a connection that has ended: nobody is waiting to see the tab.
    if (relay !== this.relayGeneration) return;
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
  private async onProbe(requestId: string, relay: number): Promise<void> {
    const granted = await chrome.permissions.getAll().then((value) => value, () => undefined);
    const all = await chrome.permissions.contains({ origins: ["<all_urls>"] }).then((value) => value, () => undefined);
    const permissions = granted === undefined ? null
      : (granted.permissions ?? []).filter((item) => /^[A-Za-z][A-Za-z0-9._-]{0,63}$/u.test(item)).slice(0, 32);
    const hostAccess = all === true ? "all" : all === undefined || granted === undefined ? "unknown"
      : (granted.origins ?? []).length > 0 ? "some" : "none";
    this.sendOver(relay, { type: "probe.result", requestId, permissions, hostAccess });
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

  /** Picking is armed in a window while a side panel is bound to it; its Pick button arms one plain click there. */
  pickState(windowId: number | undefined): PickState {
    const binding = windowId === undefined ? undefined : this.windowPanels.get(windowId);
    return { armed: binding !== undefined, toggle: binding?.toggle === true };
  }

  private async pushOverlay(tabId: number): Promise<void> {
    const tab = await chrome.tabs.get(tabId).catch(() => undefined);
    await this.sendToTab(tabId, { type: "worker.state", overlay: this.overlayFor(tabId), pick: this.pickState(tab?.windowId), build: this.build });
  }

  /** Message a tab's content script, injecting this generation's first into a tab that has none. */
  private async sendToTab(tabId: number, message: WorkerToContent): Promise<void> {
    try {
      await chrome.tabs.sendMessage(tabId, message);
    } catch {
      const tab = await chrome.tabs.get(tabId).catch(() => undefined);
      if (tab === undefined || !/^https?:/u.test(tab.url ?? "")) return;
      const file = await this.contentScriptFile();
      if (file === undefined) return;
      try {
        await chrome.scripting.executeScript({ target: { tabId }, files: [file] });
      } catch {
        // A page that refuses scripts, or this generation's file is gone: look again next time.
        this.integrityCheck = undefined;
        return;
      }
      await chrome.tabs.sendMessage(tabId, message).catch(() => undefined);
    }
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

  /**
   * A message from a page's content script. Its build decides what it may
   * do: input, a take-over and a cancelled pick only restrain the agent and
   * count from any of this extension's content scripts; ending a take-over,
   * answering a handoff and picking count only from this worker's own build.
   */
  async onContentMessage(message: ContentToWorker, sender: chrome.runtime.MessageSender): Promise<ContentHello | undefined> {
    const tabId = sender.tab?.id;
    if (tabId === undefined) return undefined;
    const same = message.build === this.build;
    switch (message.type) {
      case "content.hello":
        // A page of another build is remembered, to refuse even setup there. Its
        // own word never authorizes anything: protection is asked per command.
        if (sender.frameId === 0 && !same) this.mismatches.set(tabId, this.navEpochs.get(tabId) ?? 0);
        return same ? { build: this.build, overlay: this.overlayFor(tabId), pick: this.pickState(sender.tab?.windowId) }
          : { build: this.build, overlay: NEUTRAL_OVERLAY, pick: DISARMED };
      case "content.user-input":
        if (this.tabs.has(tabId) && this.connection.connected) this.takeover.userInput(tabId);
        return undefined;
      case "content.takeover":
        if (this.tabs.has(tabId) && (message.active === true || same)) this.takeover.explicit(tabId, message.active === true);
        return undefined;
      case "content.handoff": {
        if (!same) return undefined;
        const handoff = this.handoffs.get(message.handoffId);
        if (handoff === undefined || handoff.tabId !== tabId) return undefined;
        this.connection.send({ type: "handoff.resolve", session: handoff.thread, handoffId: handoff.handoffId, outcome: message.outcome });
        await this.endHandoff(handoff.handoffId);
        return undefined;
      }
      case "content.pick":
        if (!same || sender.frameId !== 0 || sender.tab?.windowId === undefined) return undefined;
        await this.onPick(tabId, sender.tab.windowId, sender.documentId ?? null, message);
        return undefined;
      case "content.pick-cancel": {
        const binding = sender.tab?.windowId === undefined ? undefined : this.windowPanels.get(sender.tab.windowId);
        if (binding !== undefined) this.setPickToggle(binding, false);
        return undefined;
      }
    }
  }

  /**
   * A pick from a tab's top frame. It belongs to the panel bound to that
   * tab's window and to the conversation that panel shows at this moment:
   * both are frozen here, before anything asynchronous, and the pick goes to
   * that panel only (never another window's, never a replacement panel).
   */
  private async onPick(tabId: number, windowId: number, documentId: string | null, message: Extract<ContentToWorker, { type: "content.pick" }>): Promise<void> {
    const binding = this.windowPanels.get(windowId);
    if (binding === undefined || binding.closed) return;
    this.setPickToggle(binding, false);
    if (!await this.capable()) {
      this.postPanel(binding, { type: "worker.pick-failed", message: "Reload mono-agent for Chrome (↻ on its card in chrome://extensions), then pick again." });
      return;
    }
    if (this.windowPanels.get(windowId) !== binding || binding.closed) return;
    const context = binding.context;
    if (context === null || context.sourceId === null) {
      this.postPanel(binding, { type: "worker.pick-failed", message: "Wait for the console to load in this panel, then pick again." });
      return;
    }
    const target: PickTarget = { consoleGeneration: context.consoleGeneration, sourceId: context.sourceId, threadId: context.threadId, title: context.title };
    const element = message.element;
    const details = parsePickDetails(element.details) ?? null;
    const nav = this.navEpochs.get(tabId);
    const active = this.activeEpochs.get(windowId);
    const stillThere = async (): Promise<boolean> => {
      const tab = await chrome.tabs.get(tabId).catch(() => undefined);
      return tab !== undefined && tab.active === true && tab.windowId === windowId && tab.url === message.page.url && tab.pendingUrl === undefined
        && this.navEpochs.get(tabId) === nav && this.activeEpochs.get(windowId) === active && this.windowPanels.get(windowId) === binding;
    };
    // Even an identical URL can be a new document. Never probe a replacement
    // page or inject a content script to make this check succeed.
    const probe = async (paint: boolean): Promise<string | undefined> => {
      if (!documentId) return undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const response: unknown = await Promise.race([
          chrome.tabs.sendMessage(tabId, { type: "worker.pick-check", crop: element.crop, paint, build: this.build } satisfies WorkerToContent, { documentId }),
          new Promise((resolve) => { timer = setTimeout(() => resolve(undefined), 1_500); }),
        ]);
        return typeof response === "string" && response !== "inactive" ? response : undefined;
      } catch { return undefined; } finally { clearTimeout(timer); }
    };
    const checked = await probe(true);
    if (checked === undefined || !await stillThere()) {
      this.postPanel(binding, { type: "worker.pick-failed", message: "The page changed. Pick the element again." });
      return;
    }
    let screenshot: string | null = null;
    let screenshotError: string | null = element.screenshotRefusal ?? (checked === "safe" ? null : checked);
    if (screenshotError === null) {
      try {
        screenshot = await captureElement(windowId, element, stillThere, () => probe(false));
      } catch (error) {
        screenshotError = error instanceof CaptureRefused ? error.message : "Chrome could not take the screenshot.";
      }
    }
    if (this.windowPanels.get(windowId) !== binding || binding.closed) return;
    const record = target.threadId === null ? undefined : this.sessions.get(target.threadId);
    const tab = this.tabs.get(tabId);
    const url = redactUrl(message.page.url);
    const title = redactText(String(message.page.title));
    const pick: PanelPick = {
      id: `pick-${crypto.randomUUID()}`,
      target,
      page: { url: url.url, title: title.text.slice(0, 300), documentId },
      element: { selector: element.selector, html: element.html, text: element.text, rect: element.rect, details },
      screenshot,
      screenshotError,
      redactions: element.redactions + url.redacted + title.redacted + (details?.redactions ?? 0),
      sharedHere: tab !== undefined && record !== undefined && tab.thread === record.thread,
    };
    this.postPanel(binding, { type: "worker.pick", pick });
  }

  // ---- side panels ------------------------------------------------------------

  /**
   * A panel page connected (listeners.ts admitted only this extension's own
   * panel-shaped URLs). It is told nothing and may ask nothing until its
   * `panel.hello` names this worker's build from this worker's exact panel
   * URL while the worker's own generation is intact (see greetPanel).
   */
  onPanelConnected(port: chrome.runtime.Port): void {
    const exact = this.base !== undefined && port.sender?.url === chrome.runtime.getURL(`${this.base}sidepanel.html`);
    const binding: PanelBinding = {
      id: this.nextPanelId++, port, windowId: null, ownTabId: port.sender?.tab?.id ?? null, context: null, toggle: false, closed: false, superseded: false, hello: false,
      exact, verified: false, nonce: null, targetTimer: undefined,
    };
    this.panels.add(binding);
    port.onMessage.addListener((message: PanelToWorker) => void this.onPanelMessage(binding, message));
    port.onDisconnect.addListener(() => {
      binding.closed = true;
      binding.notes?.close("panel");
      this.panels.delete(binding);
      if (binding.targetTimer !== undefined) clearTimeout(binding.targetTimer);
      if (binding.windowId !== null && this.windowPanels.get(binding.windowId) === binding) {
        this.windowPanels.delete(binding.windowId);
        void this.broadcastPickState(binding.windowId);
      }
    });
  }

  private async onPanelMessage(binding: PanelBinding, message: PanelToWorker): Promise<void> {
    await this.ready;
    if (binding.closed || binding.superseded || typeof message !== "object" || message === null) return;
    if (message.type === "panel.hello") {
      if (binding.hello) return;
      binding.hello = true;
      await this.greetPanel(binding, message);
      return;
    }
    if (!binding.verified) return;
    switch (message.type) {
      case "panel.context":
        binding.context = parsePanelContext(message.context);
        binding.notes?.contextChanged();
        this.scheduleTarget(binding.windowId ?? undefined);
        return;
      case "panel.notes":
        if (this.isCurrent(binding)) await this.onNotes(binding, message);
        return;
      case "panel.pick-toggle":
        if (message.on === true) {
          binding.notes?.cancel();
          if (!await this.capable()) return;
        }
        if (this.isCurrent(binding)) this.setPickToggle(binding, message.on === true);
        return;
      case "panel.share":
        await this.onPanelShare(binding, message);
        return;
      case "panel.unshare":
        await this.onPanelUnshare(binding, message);
        return;
      default:
    }
  }

  /**
   * The handshake. The panel must name this worker's build with a fresh
   * nonce, from this worker's own exact panel URL, while the worker's own
   * generation is on disk. Then, and only then, it gets `worker.welcome`
   * (echoing the nonce, so an older connection's answer never counts) and
   * everything else; otherwise it gets `worker.refused` with the reason.
   */
  private async greetPanel(binding: PanelBinding, hello: Extract<PanelToWorker, { type: "panel.hello" }>): Promise<void> {
    const nonce = typeof hello.nonce === "string" && NONCE.test(hello.nonce) ? hello.nonce : null;
    binding.nonce = nonce;
    if (nonce === null || hello.build !== this.build) return this.refusePanel(binding, "panel_mismatch");
    const capable = await this.capable();
    if (binding.closed || binding.superseded) return;
    if (!capable) return this.refusePanel(binding, "worker_stale");
    if (!binding.exact) return this.refusePanel(binding, "panel_location");
    binding.verified = true;
    this.postPanel(binding, { type: "worker.welcome", nonce, build: this.build });
    this.postPanel(binding, { type: "worker.connection", connection: this.connection.current });
    await this.bindPanel(binding, hello.windowId);
  }

  /** Stop serving a panel and tell it why; its window's picking and its notes end with it. */
  private refusePanel(binding: PanelBinding, reason: PanelRefusal): void {
    binding.notes?.close("unavailable");
    binding.verified = false;
    binding.toggle = false;
    binding.context = null;
    clearTimeout(binding.targetTimer);
    binding.targetTimer = undefined;
    if (binding.windowId !== null && this.windowPanels.get(binding.windowId) === binding) {
      this.windowPanels.delete(binding.windowId);
      void this.broadcastPickState(binding.windowId);
    }
    this.postPanel(binding, {
      type: "worker.refused", nonce: binding.nonce, reason, build: BROWSER_EXTENSION_BUILD_PATTERN.test(this.build) ? this.build : null,
    });
  }

  /**
   * Bind a panel to its window. A panel page open as a tab belongs to that
   * tab's window, whatever it claims; Chrome's side panel names its own
   * window (`chrome.windows.getCurrent`), which must exist. The newest panel
   * of a window wins; the one it replaces is told so.
   */
  private async bindPanel(binding: PanelBinding, claimed: unknown): Promise<void> {
    let windowId: number | undefined;
    if (binding.ownTabId !== null) {
      windowId = (await chrome.tabs.get(binding.ownTabId).catch(() => undefined))?.windowId;
    } else if (typeof claimed === "number" && Number.isSafeInteger(claimed)) {
      windowId = (await chrome.windows.get(claimed).catch(() => undefined))?.id;
    }
    if (windowId === undefined || binding.closed || !binding.verified || binding.windowId !== null || binding.superseded) return;
    this.attachPanel(binding, windowId);
  }

  private attachPanel(binding: PanelBinding, windowId: number): void {
    if (binding.superseded || binding.closed || !binding.verified) return;
    const before = binding.windowId;
    const moving = this.isCurrent(binding) && before !== windowId;
    if (moving && before !== null) {
      binding.notes?.close("panel");
      this.windowPanels.delete(before);
      void this.broadcastPickState(before);
    }
    binding.windowId = windowId;
    binding.toggle = false;
    const previous = this.windowPanels.get(windowId);
    const rank = this.panelRank.get(windowId) ?? 0;
    // High water fences an outstanding first hello, not a new Chrome move
    // by a current winner. An actual newer occupant still takes precedence.
    if ((moving ? previous?.id ?? 0 : rank) > binding.id) return this.supersede(binding);
    this.panelRank.set(windowId, Math.max(rank, binding.id));
    if (previous !== undefined && previous !== binding) {
      this.supersede(previous);
    }
    this.windowPanels.set(windowId, binding);
    this.postPanel(binding, { type: "worker.pick-state", pick: this.pickState(windowId) });
    void this.broadcastPickState(windowId);
    this.scheduleTarget(windowId);
  }

  private supersede(binding: PanelBinding): void {
    binding.notes?.close("panel");
    binding.superseded = true;
    binding.toggle = false;
    binding.context = null;
    clearTimeout(binding.targetTimer);
    this.postPanel(binding, { type: "worker.superseded" });
  }

  private isCurrent(binding: PanelBinding): boolean {
    return binding.verified && !binding.superseded && !binding.closed && binding.windowId !== null && this.windowPanels.get(binding.windowId) === binding;
  }

  private setPickToggle(binding: PanelBinding, on: boolean): void {
    if (binding.toggle === on || binding.windowId === null) return;
    binding.toggle = on;
    void this.broadcastPickState(binding.windowId);
  }

  /** Tell one window's panel and pages whether picking is armed there. */
  private async broadcastPickState(windowId: number): Promise<void> {
    const binding = this.windowPanels.get(windowId);
    if (binding !== undefined) this.postPanel(binding, { type: "worker.pick-state", pick: this.pickState(windowId) });
    for (const tab of await chrome.tabs.query({ windowId }).catch(() => [] as chrome.tabs.Tab[])) {
      if (tab.id !== undefined && /^https?:/u.test(tab.url ?? "")) void this.pushOverlay(tab.id);
    }
  }

  private postPanel(binding: PanelBinding, message: WorkerToPanel): void {
    const handshake = message.type === "worker.welcome" || message.type === "worker.refused";
    if (binding.closed || (!handshake && !binding.verified) || (binding.superseded && message.type !== "worker.superseded"
      && !(message.type === "worker.share-result" && !message.ok))) return;
    try { binding.port.postMessage(message); } catch { /* the panel closed */ }
  }

  /** Connection state is not about any window or conversation: every panel gets it. */
  private broadcastPanels(message: WorkerToPanel): void {
    for (const binding of this.panels) this.postPanel(binding, message);
  }

  // ---- document-bound design notes --------------------------------------------

  onNotesConnected(port: chrome.runtime.Port): void {
    const windowId = port.sender?.tab?.windowId;
    if (windowId === undefined || !this.windowPanels.get(windowId)?.notes?.accept(port)) port.disconnect();
  }

  retirePage(tabId: number): void {
    for (const binding of this.panels) {
      if (binding.notes?.tabId === tabId || binding.ownTabId === tabId) binding.notes?.close("page");
    }
  }

  retireNotes(): void {
    for (const binding of this.panels) binding.notes?.close("context");
  }

  private async onNotes(binding: PanelBinding, request: PanelNotesRequest): Promise<void> {
    if (typeof request.requestId !== "string" || !/^[\w:-]{1,128}$/u.test(request.requestId)) return;
    const stale = () => this.postPanel(binding, { type: "worker.notes", requestId: request.requestId,
      session: request.op === "start" ? "" : request.session, state: "failed", reason: "stale" });
    // Opening, resuming or arming marks needs an intact worker; closing, pausing or cancelling never does.
    if (request.op !== "start") {
      if (!binding.notes || binding.notes.session !== request.session) return stale();
      if ((request.op === "resume" || request.op === "arm") && !await this.capable()) {
        if (binding.notes?.session === request.session) binding.notes.close("unavailable", request.requestId);
        return;
      }
      await binding.notes?.request(request);
      return;
    }
    if (!await this.capable() || !this.isCurrent(binding)) return stale();
    const context = parsePanelContext(request.context);
    const windowId = binding.windowId!;
    const activation = () => this.activeEpochs.get(windowId) ?? 0;
    if (binding.notes || !context?.notes || !context.shareable || !context.threadId || !context.sourceId
      || !sameContext(binding.context, context) || context.notes.peer !== binding.context?.notes?.peer
      || context.notes.token !== binding.context.notes.token || !Number.isSafeInteger(request.tabId)
      || !Number.isSafeInteger(request.epoch) || request.activation !== activation()) return stale();
    const lease = new NotesLease({ ...request, context }, {
      build: this.build, windowId, activation, context: () => binding.context,
      send: result => this.postPanel(binding, result),
      agentInput: () => this.inputReservations.has(request.tabId) || this.takeover.agentWindowOpen(request.tabId),
      admitted: () => this.setPickToggle(binding, false),
      release: unconfirmedArm => {
        if (binding.notes === lease) delete binding.notes;
        if (unconfirmedArm) {
          // Disconnect is asynchronous. A hung content script may still
          // intercept a trusted click up to its last renewal deadline.
          clearTimeout(this.revoking.get(request.tabId));
          this.revoking.set(request.tabId, setTimeout(() => this.revoking.delete(request.tabId), NOTES_LIMITS.lease));
        }
      },
      page: async () => {
        const origin = await this.consoleUrl().catch(() => undefined);
        const tab = await chrome.tabs.get(request.tabId).catch(() => undefined);
        if (!this.isCurrent(binding) || binding.windowId !== windowId || origin !== context.consoleOrigin
          || !tab || tab.windowId !== windowId || !tab.url || tab.pendingUrl !== undefined || tab.incognito
          || restrictedPage(tab.url, origin) !== null || (this.navEpochs.get(request.tabId) ?? 0) !== request.epoch) return;
        if (!tab.active || tab.pinned) { lease.pause(); return; }
        const group = await this.groupOf(request.tabId, tab.groupId);
        const sharedHere = group.kind === "conversation" && group.thread === context.threadId;
        if (sharedHere || group.kind === "none") return { url: tab.url, sharedHere };
        lease.pause();
        return;
      },
    });
    binding.notes = lease;
    await lease.open();
  }

  // ---- the panel's tab row ----------------------------------------------------

  /** Refresh what a window's panel shows about its active tab (all windows when none is named), coalesced. */
  scheduleTarget(windowId?: number): void {
    for (const binding of this.panels) {
      if (binding.superseded || binding.windowId === null || (windowId !== undefined && binding.windowId !== windowId) || binding.targetTimer !== undefined) continue;
      binding.targetTimer = setTimeout(() => {
        binding.targetTimer = undefined;
        void this.pushTarget(binding);
      }, 50);
    }
  }

  private async pushTarget(binding: PanelBinding): Promise<void> {
    if (!this.isCurrent(binding)) return;
    const target = await this.targetFor(binding.windowId!);
    if (this.isCurrent(binding) && binding.windowId === target.windowId) this.postPanel(binding, { type: "worker.target", target });
  }

  /** The active tab of a window, as Chrome reports it now, with its true group membership. */
  async targetFor(windowId: number): Promise<PanelTarget> {
    const relay = { connected: this.connection.connected, share: this.relayShare };
    const observed = this.epochCounter;
    const [tab] = await chrome.tabs.query({ active: true, windowId }).catch(() => [] as chrome.tabs.Tab[]);
    if (tab?.id === undefined) return { windowId, relay, tab: null };
    const epoch = this.navEpochs.get(tab.id) ?? 0;
    const url = tab.url ?? tab.pendingUrl ?? "";
    const consoleUrl = await this.consoleUrl();
    const restricted = tab.incognito ? "private_window" : restrictedPage(url, consoleUrl) ?? (tab.pinned ? "pinned" : null);
    let host = "";
    try { host = /^https?:$/u.test(new URL(url).protocol) ? new URL(url).hostname : ""; } catch { /* no host */ }
    const group = await this.groupOf(tab.id, tab.groupId ?? -1);
    if (observed !== this.epochCounter) {
      this.scheduleTarget(windowId);
      return { windowId, relay, tab: null };
    }
    return {
      windowId, relay,
      tab: {
        tabId: tab.id, epoch, activation: this.activeEpochs.get(windowId) ?? 0, host, title: (tab.title ?? "").slice(0, 120), restricted, group,
      } satisfies PanelTab,
    };
  }

  private async groupOf(tabId: number, groupId: number): Promise<PanelTabGroup> {
    if (groupId === -1) return { kind: "none" };
    if (this.unconfirmed.get(tabId) === groupId) return { kind: "unconfirmed" };
    const record = [...this.sessions.values()].find((item) => item.groupId === groupId);
    if (record !== undefined) {
      return {
        kind: "conversation", groupId, thread: record.thread, title: record.title, color: this.connection.connected ? record.color ?? "grey" : "grey",
        origin: this.tabs.get(tabId)?.origin ?? "user",
      };
    }
    const group = await chrome.tabGroups.get(groupId).catch(() => undefined);
    return { kind: "other", groupId, title: (group?.title ?? "").slice(0, 120) };
  }

  /** A tab started loading or navigated: requests and captures made for its previous page are stale. */
  onTabUpdated(tabId: number, change: chrome.tabs.OnUpdatedInfo, tab?: chrome.tabs.Tab): void {
    if (change.status === "loading" || change.url !== undefined) {
      this.navEpochs.set(tabId, ++this.epochCounter);
      this.retirePage(tabId);
    } else if (change.pinned || change.groupId !== undefined) {
      for (const binding of this.panels) if (binding.notes?.tabId === tabId) binding.notes.pause();
    }
    if (change.groupId !== undefined) this.onTabGroupChanged(tabId, change.groupId);
    if (change.url !== undefined || change.title !== undefined || change.status !== undefined || change.groupId !== undefined || change.pinned !== undefined) {
      this.scheduleTarget(tab?.windowId);
    }
  }

  onTabActivated(info: { tabId: number; windowId: number }): void {
    this.activeEpochs.set(info.windowId, ++this.epochCounter);
    this.windowPanels.get(info.windowId)?.notes?.pause();
    this.scheduleTarget(info.windowId);
  }

  /** A tab moved between windows; a panel page open as that tab follows it. */
  onTabAttached(tabId: number, windowId: number): void {
    this.retirePage(tabId);
    this.navEpochs.set(tabId, ++this.epochCounter);
    for (const binding of this.panels) if (binding.ownTabId === tabId && binding.verified && binding.windowId !== windowId) this.attachPanel(binding, windowId);
    void this.pushOverlay(tabId);
    this.scheduleTarget();
  }

  onGroupUpdated(): void {
    this.scheduleTarget();
  }

  // ---- sharing from the side panel -------------------------------------------

  /**
   * Share exactly the tab the panel showed with exactly the conversation it
   * showed. Checked when the request arrives, again right before Chrome is
   * asked to group it (after the console opened the session), and the
   * answer reports what Chrome says afterwards. Never moves a tab out of
   * another group or window.
   */
  private async onPanelShare(binding: PanelBinding, request: Extract<PanelToWorker, { type: "panel.share" }>): Promise<void> {
    const reply = (outcome: "ok" | ShareErrorCode, title?: string): void => this.postPanel(binding, {
      type: "worker.share-result", requestId: String(request.requestId).slice(0, 64), action: "share", ok: outcome === "ok",
      ...(title === undefined ? {} : { title }),
      ...(outcome === "ok" ? {} : { error: { code: outcome, message: SHARE_MESSAGES[outcome] } }),
    });
    if (!await this.capable()) {
      reply("reload_required");
      return;
    }
    const context = parsePanelContext(request.context);
    if (context === null || !Number.isSafeInteger(request.tabId) || !Number.isSafeInteger(request.epoch)) {
      reply("context_changed");
      return;
    }
    const thread = context.threadId;
    const sourceId = context.sourceId;
    if (thread === null || sourceId === null) {
      reply("no_conversation");
      return;
    }
    const windowId = binding.windowId;
    const generation = this.relayGeneration;
    const activeEpoch = this.activeEpochs.get(windowId ?? -1);
    const original = binding.context;
    const check = async (expectedGroup?: number): Promise<ShareErrorCode | { readonly tab: chrome.tabs.Tab; readonly already: boolean }> => {
      const consoleUrl = await this.consoleUrl();
      const tab = await chrome.tabs.get(request.tabId).catch(() => undefined);
      if (!this.isCurrent(binding) || binding.windowId !== windowId) return "panel_replaced";
      if (generation !== this.relayGeneration || !this.connection.connected) return "not_connected";
      if (binding.context !== original || !sameContext(binding.context, context) || context.consoleOrigin !== new URL(consoleUrl).origin
        || this.connection.current.consoleUrl !== consoleUrl) return "context_changed";
      if (context.shareable === false) return "thread_unavailable";
      if (tab === undefined || tab.windowId !== windowId || tab.active !== true || tab.pendingUrl !== undefined
        || this.activeEpochs.get(tab.windowId) !== activeEpoch || (this.navEpochs.get(request.tabId) ?? 0) !== request.epoch) return "target_changed";
      if (tab.incognito || tab.pinned || restrictedPage(tab.url ?? "", consoleUrl) !== null) return "restricted_page";
      const groupId = tab.groupId ?? -1;
      if (expectedGroup !== undefined) return groupId === expectedGroup ? { tab, already: true } : "group_edit_failed";
      if (groupId === -1) return { tab, already: false };
      if (this.unconfirmed.get(request.tabId) === groupId) return "group_edit_failed";
      const owner = [...this.sessions.values()].find((record) => record.groupId === groupId);
      if (owner === undefined) return "in_user_group";
      return owner.thread === thread ? { tab, already: true } : "in_other_conversation";
    };
    const first = await check();
    if (typeof first === "string") {
      reply(first);
      return;
    }
    if (!first.already) {
      if (!this.connection.connected) {
        reply("not_connected");
        return;
      }
      if (!this.relayShare) {
        reply("console_outdated");
        return;
      }
      const prepared = await this.prepareShare(thread, sourceId);
      if (prepared !== "ok") {
        reply(prepared);
        return;
      }
      const record = this.sessions.get(thread);
      const outcome = await this.serialized(async (): Promise<"ok" | ShareErrorCode> => {
        if (record === undefined || record !== this.sessions.get(thread)) return "open_failed";
        const existing = record.groupId;
        const group = existing === null ? undefined : await chrome.tabGroups.get(existing);
        if (group !== undefined && group.windowId !== windowId) return "group_in_other_window";
        const color = record.requestedColor ?? record.color ?? await this.freeColor(first.tab.windowId, -1);
        let id: number | undefined;
        let committed = false;
        try {
          if (existing !== null) {
            // Persist before the edit: worker termination, navigation or a failed
            // rollback must never turn this operation into implicit drag consent.
            this.unconfirmed.set(request.tabId, existing);
            await this.save();
          }
          const now = await check();
          if (typeof now === "string") return now;
          if (record !== this.sessions.get(thread) || record.groupId !== existing) return "open_failed";
          if (now.already) return "ok";
          // Chrome refusing a drag is a refusal, never permission to retry later.
          id = await chrome.tabs.group({ tabIds: [request.tabId], ...(existing === null
            ? { createProperties: { windowId: now.tab.windowId } } : { groupId: existing }) });
          if (existing === null) await chrome.tabGroups.update(id, { title: record.title, color, collapsed: false });
          const after = await check(id);
          if (typeof after === "string") return after;
          if (record !== this.sessions.get(thread) || record.groupId !== existing) return "open_failed";
          record.groupId = id;
          record.color = color;
          if (this.tabs.has(request.tabId)) this.removeTab(request.tabId);
          this.registerTab(request.tabId, thread, "user");
          committed = true;
          return "ok";
        } finally {
          if (!committed && id !== undefined) {
            const current = await chrome.tabs.get(request.tabId);
            if (current.groupId === id) {
              if (current.windowId !== windowId) throw new Error("Tab moved during sharing.");
              await chrome.tabs.ungroup([request.tabId]);
              if ((await chrome.tabs.get(request.tabId)).groupId === id) throw new Error("Tab still grouped.");
            }
          }
          if (existing !== null && this.unconfirmed.delete(request.tabId)) await this.save();
        }
      }).catch((): ShareErrorCode => "group_edit_failed");
      if (outcome !== "ok") {
        reply(outcome);
        return;
      }
    }
    // Success is what Chrome and the registry say now, not that a request went out.
    const record = this.sessions.get(thread);
    const registered = this.tabs.get(request.tabId);
    if (record?.groupId == null || registered?.thread !== thread) {
      reply("group_edit_failed");
      return;
    }
    await this.save();
    await this.announce(registered);
    const final = await check(record.groupId);
    if (typeof final === "string" || this.sessions.get(thread) !== record || this.tabs.get(request.tabId) !== registered) {
      reply(typeof final === "string" ? final : "group_edit_failed");
      return;
    }
    void this.pushOverlay(request.tabId);
    reply("ok", record.title);
  }

  /** Ask the console to validate the conversation and open its session; resolves with its answer. */
  private prepareShare(thread: string, sourceId: string): Promise<"ok" | ShareErrorCode> {
    const requestId = `share-${String(++this.shareSequence)}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => settle("timeout"), SHARE_PREPARE_TIMEOUT_MS);
      const settle = (outcome: "ok" | ShareErrorCode): void => {
        if (!this.shareWaits.has(requestId)) return;
        clearTimeout(timer);
        this.shareWaits.delete(requestId);
        resolve(outcome);
      };
      this.shareWaits.set(requestId, settle);
      if (!this.connection.send({ type: "share.prepare", session: thread, sourceId, requestId })) settle("not_connected");
    });
  }

  /**
   * Stop sharing exactly the tab the panel showed, from exactly the
   * conversation group it showed. A local edit: it works while the console
   * is away too. The tab's other state is left alone.
   */
  private async onPanelUnshare(binding: PanelBinding, request: Extract<PanelToWorker, { type: "panel.unshare" }>): Promise<void> {
    let title: string | undefined;
    const outcome = await this.serialized(async (): Promise<"ok" | ShareErrorCode> => {
      const tab = await chrome.tabs.get(request.tabId).catch(() => undefined);
      if (!this.isCurrent(binding)) return "panel_replaced";
      if (tab === undefined || tab.windowId !== binding.windowId || tab.active !== true || tab.pendingUrl !== undefined || (this.navEpochs.get(request.tabId) ?? 0) !== request.epoch) return "target_changed";
      const record = [...this.sessions.values()].find((item) => item.groupId === request.groupId);
      if (record === undefined || tab.groupId !== request.groupId) return "not_shared";
      title = record.title;
      try {
        await chrome.tabs.ungroup([request.tabId]);
      } catch {
        return "group_edit_failed";
      }
      return "ok";
    }).catch((): ShareErrorCode => "group_edit_failed");
    const after = outcome === "ok" ? await chrome.tabs.get(request.tabId).catch(() => undefined) : undefined;
    const done = outcome === "ok" && after?.groupId === -1 && this.isCurrent(binding);
    this.postPanel(binding, {
      type: "worker.share-result", requestId: String(request.requestId).slice(0, 64), action: "unshare", ok: done,
      ...(title === undefined ? {} : { title }),
      ...(done ? {} : { error: { code: outcome === "ok" ? "group_edit_failed" : outcome, message: SHARE_MESSAGES[outcome === "ok" ? "group_edit_failed" : outcome] } }),
    });
    this.scheduleTarget(binding.windowId ?? undefined);
  }

  /** Test and diagnostics view of the registry. */
  snapshot(): {
    sessions: Array<{ thread: string; groupId: number | null; color: string | null; title: string }>;
    tabs: Array<{ tabId: number; thread: string; origin: TabOrigin; attached: boolean; targetId: string | null }>;
    panels: Array<{ windowId: number | null; current: boolean; toggle: boolean; threadId: string | null }>;
  } {
    return {
      panels: [...this.panels].map((binding) => ({ windowId: binding.windowId, current: this.isCurrent(binding), toggle: binding.toggle, threadId: binding.context?.threadId ?? null })),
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

/**
 * One of the extension's own files as it is on disk now (`no-store`), or
 * `undefined` when Chrome finds no such file. Reads at most 4 KiB + 1.
 */
async function readExtensionFile(url: string): Promise<string | undefined> {
  let response: Response;
  try {
    response = await fetch(url, { cache: "no-store" });
  } catch {
    return undefined;
  }
  if (!response.ok || response.body === null) return undefined;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size <= 4_096) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
    }
  } finally {
    void reader.cancel().catch(() => undefined);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

/** A panel context from the panel page, strictly shaped, or null. */
function parsePanelContext(value: unknown): PanelContext | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  const id = (item: unknown): string | null | undefined => item === null ? null : typeof item === "string" && /^[A-Za-z0-9._:-]{1,128}$/u.test(item) ? item : undefined;
  const sourceId = typeof record.sourceId === "string" && record.sourceId.length > 0 && record.sourceId.length <= 256 ? record.sourceId : record.sourceId === null ? null : undefined;
  const threadId = id(record.threadId);
  const title = record.title === null ? null : typeof record.title === "string" ? record.title.slice(0, 300) : undefined;
  const shareable = record.shareable === null || record.shareable === undefined ? null : typeof record.shareable === "boolean" ? record.shareable : undefined;
  if (typeof record.consoleOrigin !== "string" || !Number.isSafeInteger(record.consoleGeneration) || sourceId === undefined || threadId === undefined || title === undefined || shareable === undefined) return null;
  const notes = record.notes as Record<string, unknown> | undefined;
  const peer = id(notes?.peer);
  const token = id(notes?.token);
  return { consoleOrigin: record.consoleOrigin, consoleGeneration: record.consoleGeneration as number, sourceId, threadId, title, shareable,
    ...(peer && token ? { notes: { peer, token } } : {}) };
}

function sameContext(current: PanelContext | null, expected: PanelContext): boolean {
  return current !== null && current.consoleOrigin === expected.consoleOrigin && current.shareable === expected.shareable && current.consoleGeneration === expected.consoleGeneration && current.sourceId === expected.sourceId && current.threadId === expected.threadId;
}
