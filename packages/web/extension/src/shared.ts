/**
 * Constants and message shapes shared by the extension's service worker,
 * content script, side panel and options page. Nothing here touches `chrome.*`
 * so every context (and the unit tests) can import it.
 */

export type { BrowserGroupColor, CdpMessage, ExtensionFrame, RelayFrame } from "../../src/browser-relay/protocol.js";
import { BROWSER_EXTENSION_DEFAULT_CONSOLE_URL, type BrowserGroupColor } from "../../src/browser-relay/protocol.js";
/** The optional abilities this build announces in `hello`; the console compares a connected copy against them. */
export { BROWSER_EXTENSION_FEATURES } from "../../src/browser-relay/protocol.js";

declare global {
  /** Replaced at build time by the placeholder that `extension/build.mjs` stamps with the build fingerprint. */
  var __MONO_AGENT_EXTENSION_BUILD__: string | undefined;
}
/**
 * This build's fingerprint (64 hex), compiled into the worker so it describes
 * the code actually running, whatever the folder holds now. `unbuilt` under
 * unit tests and never reported. Metadata only: it authorizes nothing.
 */
export const EXTENSION_BUILD: string = globalThis.__MONO_AGENT_EXTENSION_BUILD__ ?? "unbuilt";

export const RELAY_PROTOCOL = 1;
export const EXTENSION_SOCKET_PATH = "/api/v1/browser/extension";
export const DEFAULT_CONSOLE_URL = BROWSER_EXTENSION_DEFAULT_CONSOLE_URL;
/** The relay closes a socket that misses a pong after 20 s; the worker also needs traffic well inside Chrome's 30 s idle limit. */
export const PING_INTERVAL_MS = 15_000;
/** `chrome.alarms` floor in current Chrome: the alarm revives a stopped worker and its connection. */
export const KEEPALIVE_ALARM = "mono-agent-keepalive";
export const KEEPALIVE_PERIOD_MINUTES = 0.5;
/** D8: a tab's debugger detaches after this long without an agent command. */
export const DEBUGGER_IDLE_MS = 60_000;
/** D4: a take-over lapses after this long without user input (the relay applies the same limit). */
export const TAKEOVER_IDLE_MS = 30_000;
/** While the user keeps driving, the take-over is re-announced this often so the relay's 30 s window never lapses mid-input. */
export const TAKEOVER_REPEAT_MS = 5_000;
/** User input this soon after an agent input command finished is the agent's own synthesized event, not the user. */
export const AGENT_INPUT_GRACE_MS = 400;
/** The overlay's "agent driving" state lasts this long after the agent's last input or navigation. */
export const AGENT_ACTIVE_MS = 10_000;
/** R4: the framed console must say it booted within this window. */
export const CONSOLE_READY_TIMEOUT_MS = 5_000;

/** Colours a conversation's group can take when its project names none, in order of preference. */
export const GROUP_COLORS: readonly BrowserGroupColor[] = ["blue", "green", "purple", "cyan", "orange", "pink", "red", "yellow"];

/** CSS colour for each `chrome.tabGroups.Color`, for the in-page frame and pill. */
export const GROUP_CSS_COLORS: Readonly<Record<BrowserGroupColor, string>> = {
  grey: "#5f6368", blue: "#1a73e8", red: "#d93025", yellow: "#e8a600", green: "#188038",
  pink: "#d01884", purple: "#9334e6", cyan: "#007b83", orange: "#e8710a",
};

export const isGroupColor = (value: unknown): value is BrowserGroupColor =>
  typeof value === "string" && Object.hasOwn(GROUP_CSS_COLORS, value);

/** The first preferred colour no other group in the window uses (blue when all are taken). */
export function firstFreeColor(used: Iterable<string>): BrowserGroupColor {
  const taken = new Set(used);
  return GROUP_COLORS.find((color) => !taken.has(color)) ?? "blue";
}

/**
 * The console URL the extension talks to: `http(s)://host[:port]` with no
 * path. Returns `undefined` for anything else.
 */
export function normalizeConsoleUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return undefined;
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username !== "" || url.password !== "") return undefined;
  return url.origin;
}

/** The relay socket for a console URL: same host, `ws(s):`, the extension path. */
export function extensionSocketUrl(consoleUrl: string): string {
  const url = new URL(consoleUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = EXTENSION_SOCKET_PATH;
  url.search = "";
  return url.href;
}

/** D9: a microphone and a service worker need a secure context; plain http works only on loopback. */
export function isSecureConsoleUrl(consoleUrl: string): boolean {
  const url = new URL(consoleUrl);
  return url.protocol === "https:" || url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
}

/** Hosts whose pages no extension may script or debug. */
const PROTECTED_HOSTS = new Set(["chromewebstore.google.com", "chrome.google.com"]);

/**
 * Why a page cannot be shared with a conversation, or null when it can: only
 * http(s) pages Chrome lets extensions use, and never the console itself.
 */
export function restrictedPage(url: string, consoleUrl: string): "chrome_page" | "console_page" | "file_page" | null {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return "chrome_page"; }
  if (parsed.protocol === "file:") return "file_page";
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "chrome_page";
  if (PROTECTED_HOSTS.has(parsed.hostname) && (parsed.hostname !== "chrome.google.com" || parsed.pathname.startsWith("/webstore"))) return "chrome_page";
  try { if (parsed.origin === new URL(consoleUrl).origin) return "console_page"; } catch { /* no console URL */ }
  return null;
}

// ---- content script <-> service worker -------------------------------------

/** What the page overlay shows for one tab. */
export interface OverlayState {
  /** The tab is in a conversation's group. */
  readonly owned: boolean;
  readonly color: BrowserGroupColor;
  readonly groupTitle: string;
  /** `agent` while the agent acted here in the last 10 s, `user` during a take-over. */
  readonly driver: "agent" | "user" | null;
  readonly cursor: { readonly x: number; readonly y: number } | null;
  readonly handoff: { readonly handoffId: string; readonly reason: string; readonly expiresAt: string } | null;
}

export interface PickState {
  /** The side panel is open in this tab's window: Alt/Option-click picks. */
  readonly armed: boolean;
  /** That panel's Pick button is on: the next click picks, no modifier needed. */
  readonly toggle: boolean;
}

export interface PickRect { readonly x: number; readonly y: number; readonly width: number; readonly height: number }

export interface PickedElement {
  readonly selector: string;
  /** Redacted HTML excerpt. */
  readonly html: string;
  /** Redacted visible text. */
  readonly text: string;
  /** Viewport CSS pixels. */
  readonly rect: PickRect;
  /** The screenshot crop around the element, viewport CSS pixels. */
  readonly crop: PickRect;
  readonly devicePixelRatio: number;
  readonly viewport: { readonly width: number; readonly height: number };
  /** Why no screenshot may be taken (a sensitive field in view), or null. */
  readonly screenshotRefusal: string | null;
  /** Values the content script replaced with `[redacted]` in the selector, text and HTML. */
  readonly redactions: number;
  /** `PickDetails` (src/browser-pick.ts); validated again by the worker. */
  readonly details?: unknown;
}

/**
 * Every message a content script sends names the build it was compiled from
 * (`build`, absent from older content scripts). The worker takes messages
 * that only restrain the agent (input, a take-over, a cancelled pick) from
 * any content script of this extension, and everything else only from its
 * own build.
 */
export type ContentToWorker = (
  | { readonly type: "content.hello" }
  | { readonly type: "content.user-input"; readonly kind: string }
  | { readonly type: "content.takeover"; readonly active: boolean }
  | { readonly type: "content.handoff"; readonly handoffId: string; readonly outcome: "done" | "cancelled" }
  /** `page.url` is the raw `location.href`; it never leaves the worker unredacted. */
  | { readonly type: "content.pick"; readonly page: { readonly url: string; readonly title: string }; readonly element: PickedElement }
  | { readonly type: "content.pick-cancel" }
) & { readonly build?: string };

/**
 * Every message the worker sends a content script names the worker's build;
 * a content script of another build stops (see content.ts). `worker.ping`
 * asks a page's content script which build it runs and whether it is live.
 */
export type WorkerToContent = (
  | NotesCommand
  | { readonly type: "worker.pick-check"; readonly crop: PickRect; readonly paint: boolean }
  | { readonly type: "worker.state"; readonly overlay: OverlayState; readonly pick: PickState }
  | { readonly type: "worker.ping" }
) & { readonly build: string };

/** The worker's answer to `content.hello`: neutral (nothing owned, nothing armed) for another build. */
export interface ContentHello {
  readonly build: string;
  readonly overlay: OverlayState;
  readonly pick: PickState;
}

/** A content script's answer to `worker.ping`: `active` is false once it stopped for another build. */
export interface ContentPing {
  readonly build: string;
  readonly active: boolean;
}

/** What a page shows when the worker does not vouch for it: nothing owned, nothing armed. */
export const NEUTRAL_OVERLAY: OverlayState = { owned: false, color: "grey", groupTitle: "", driver: null, cursor: null, handoff: null };
export const DISARMED: PickState = { armed: false, toggle: false };

// ---- side panel <-> service worker (a runtime Port named "sidepanel") ------

export const SIDE_PANEL_PORT = "sidepanel";

/**
 * The conversation the panel's console shows, as the console last said it.
 * `consoleGeneration` counts the console documents the panel has loaded, so a
 * reply from an older document is never mistaken for the current one.
 */
export interface PanelContext {
  readonly consoleOrigin: string;
  readonly consoleGeneration: number;
  readonly sourceId: string | null;
  readonly threadId: string | null;
  readonly title: string | null;
  /** The console says the conversation may share tabs (ordinary, unarchived); null from an older console. */
  readonly shareable: boolean | null;
  /** Present only for an open chat in a notes-capable console. */
  readonly notes?: { readonly peer: string; readonly token: string; readonly canUpload?: boolean };
}

/** Where a pick must land: frozen when the click arrives, before any capture. */
export interface PickTarget {
  readonly consoleGeneration: number;
  readonly sourceId: string;
  readonly threadId: string | null;
  readonly title: string | null;
}

export type RestrictedReason = "chrome_page" | "console_page" | "file_page" | "private_window" | "pinned";

export type PanelTabGroup =
  | { readonly kind: "unconfirmed" }
  | { readonly kind: "none" }
  | {
    readonly kind: "conversation"; readonly groupId: number; readonly thread: string; readonly title: string;
    readonly color: BrowserGroupColor; readonly origin: "agent" | "user";
  }
  /** A group that is not a live conversation's: the user's own, or an archived conversation's grey one. */
  | { readonly kind: "other"; readonly groupId: number; readonly title: string };

/** The active tab of the panel's window, as Chrome reports it now. */
export interface PanelTab {
  readonly tabId: number;
  /** Changes on every load or navigation of the tab, so a request for an older page is refused. */
  readonly epoch: number;
  readonly activation?: number;
  readonly host: string;
  readonly title: string;
  readonly restricted: RestrictedReason | null;
  readonly group: PanelTabGroup;
}

export interface PanelTarget {
  readonly windowId: number;
  readonly relay: { readonly connected: boolean; readonly share: boolean };
  readonly tab: PanelTab | null;
}

export type ShareErrorCode =
  | "not_connected" | "console_outdated" | "context_changed" | "no_conversation" | "target_changed" | "restricted_page"
  | "in_other_conversation" | "in_user_group" | "group_in_other_window" | "thread_unavailable" | "open_failed" | "busy"
  | "timeout" | "group_edit_failed" | "not_shared" | "panel_replaced" | "reload_required";

export type PanelToWorker =
  | PanelNotesRequest
  /** `build` is the panel's compiled fingerprint; `nonce` is new for every connection, so only this one's answer counts. */
  | { readonly type: "panel.hello"; readonly windowId: number; readonly build?: string; readonly nonce?: string }
  | { readonly type: "panel.context"; readonly context: PanelContext | null }
  | { readonly type: "panel.pick-toggle"; readonly on: boolean }
  | { readonly type: "panel.share"; readonly requestId: string; readonly tabId: number; readonly epoch: number; readonly context: PanelContext }
  | { readonly type: "panel.unshare"; readonly requestId: string; readonly tabId: number; readonly epoch: number; readonly groupId: number };

export interface PanelPick {
  readonly id: string;
  readonly target: PickTarget;
  /** `url` is redacted; `documentId` scopes the page for later annotations. */
  readonly page: { readonly url: string; readonly title: string; readonly documentId: string | null };
  readonly element: {
    readonly selector: string; readonly html: string; readonly text: string; readonly rect: PickRect;
    readonly details: unknown;
  };
  /** PNG of the element as a data URL (runtime messages cannot carry a Blob). */
  readonly screenshot: string | null;
  /** Why there is no screenshot, when there is none. */
  readonly screenshotError: string | null;
  readonly redactions: number;
  /** The tab is in the target conversation's group. */
  readonly sharedHere: boolean;
}

export type WorkerToPanel =
  | NotesResult
  | { readonly type: "worker.pick"; readonly pick: PanelPick }
  | { readonly type: "worker.pick-state"; readonly pick: PickState }
  | { readonly type: "worker.connection"; readonly connection: ConnectionState }
  | { readonly type: "worker.pick-failed"; readonly message: string }
  | { readonly type: "worker.target"; readonly target: PanelTarget }
  | {
    readonly type: "worker.share-result"; readonly requestId: string; readonly action: "share" | "unshare"; readonly ok: boolean;
    readonly title?: string; readonly error?: { readonly code: ShareErrorCode; readonly message: string };
  }
  /** Another panel took over this window (the newest one wins); this one no longer receives picks. */
  | { readonly type: "worker.superseded" }
  /** The first answer to a matching `panel.hello`: same build, own exact URL, intact worker. Nothing else is sent before it. */
  | { readonly type: "worker.welcome"; readonly nonce: string; readonly build: string }
  /** The worker will not serve this panel (or no longer can); `build` is the worker's, when its own location is valid. */
  | { readonly type: "worker.refused"; readonly nonce: string | null; readonly reason: PanelRefusal; readonly build: string | null };

/**
 * Why the worker refuses a panel: another build than the worker's
 * (`panel_mismatch`), not the worker's own exact panel URL
 * (`panel_location`), or the worker's own generation is no longer on disk or
 * cannot be checked (`worker_stale`). Every one needs a ↻ on the card.
 */
export type PanelRefusal = "panel_mismatch" | "panel_location" | "worker_stale";

/** How long a panel waits for its handshake before it shows the ↻ guidance (it keeps listening). */
export const HANDSHAKE_TIMEOUT_MS = 8_000;

// ---- options page <-> service worker ----------------------------------------

export interface ConnectionState {
  readonly consoleUrl: string;
  readonly status: "connecting" | "connected" | "disconnected";
  readonly detail: string | null;
}

export type OptionsToWorker = (
  | { readonly type: "options.status" }
  | { readonly type: "options.reconnect" }
) & { readonly build?: string };

/** The worker's answer to the options page: its connection, its build and whether its own files are still in place. */
export type OptionsStatus = ConnectionState & { readonly build: string; readonly intact: boolean };

export const STORAGE_CONSOLE_URL = "consoleUrl";

// Design notes are never part of worker.state, the relay or the Quick Pick queue.
export const NOTES_PORT = "design-notes:";
/** A page's notes channel names its session and its content script's build; the worker accepts only its own build's. */
export const notesPortName = (session: string, build: string): string => `${NOTES_PORT}${session}/${build}`;
export { NOTES_LIMITS } from "../../src/browser-design-notes.js";
export type PanelNotesRequest = { type: "panel.notes"; requestId: string } & (
  | { op: "start"; tabId: number; epoch: number; activation: number; context: PanelContext }
  | ({ session: string } & (
    | { op: "close" }
    | { op: "pause"; grant: string }
    | { op: "cancel"; grant: string; armRequestId: string }
    | { op: "resume"; grant: string; activation: number; context: PanelContext; retained: readonly number[] }
    | { op: "arm"; grant: string; screenshot: boolean }
    | { op: "remove"; grant: string; number: number }
    | { op: "validate"; grant: string }
  ))
);
export type NotesReason = "expired" | "panel" | "page" | "context" | "unavailable" | "agent" | "busy" | "limit" | "stale";
export type NotesResult = { type: "worker.notes"; session: string; requestId: string } & (
  | { state: "open"; expiresAt: number; grant: string }
  | { state: "armed" | "validated" | "cancelled" | "pausing" | "paused" }
  | { state: "removed" | "missing"; number: number }
  | { state: "marked"; number: number; pick: PanelPick }
  | { state: "closed" | "failed"; reason: NotesReason }
);
/** All but the initial challenge are directed to the Chrome-issued documentId. */
export type NotesCommand = { type: "worker.notes"; session: string } & (
  | { op: "open"; expiresAt: number }
  | ({ sequence: number } & NotesOperation)
);
export type NotesOperation = (
  | { op: "check" }
  | { op: "resume" | "pause" | "cancel"; numbers: readonly number[] }
  | { op: "arm"; action: string; screenshot: boolean }
  | { op: "probe"; action: string; paint: boolean }
  | { op: "pin"; action: string; number: number }
  | { op: "remove"; number: number }
);
/** Content → worker, only on the opened document's dedicated port. */
export type PageNoteEvent =
  | { op: "hidden" }
  | { op: "missing"; number: number }
  | { op: "cancel"; action: string }
  | { op: "mark"; action: string; page: { url: string; title: string }; element: PickedElement };
