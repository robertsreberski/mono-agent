/**
 * Constants and message shapes shared by the extension's service worker,
 * content script, side panel and options page. Nothing here touches `chrome.*`
 * so every context (and the unit tests) can import it.
 */

export type { BrowserGroupColor, CdpMessage, ExtensionFrame, RelayFrame } from "../../src/browser-relay/protocol.js";
import { BROWSER_EXTENSION_DEFAULT_CONSOLE_URL, type BrowserGroupColor } from "../../src/browser-relay/protocol.js";
/** The optional abilities this build announces in `hello`; the console compares a connected copy against them. */
export { BROWSER_EXTENSION_FEATURES } from "../../src/browser-relay/protocol.js";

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
  /** The side panel is open: Alt/Option-click picks. */
  readonly armed: boolean;
  /** The side panel's Pick button is on: the next click picks, no modifier needed. */
  readonly toggle: boolean;
}

export interface PickedElement {
  readonly selector: string;
  readonly html: string;
  readonly text: string;
  /** Viewport CSS pixels. */
  readonly rect: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
  readonly devicePixelRatio: number;
}

export type ContentToWorker =
  | { readonly type: "content.hello" }
  | { readonly type: "content.user-input"; readonly kind: string }
  | { readonly type: "content.takeover"; readonly active: boolean }
  | { readonly type: "content.handoff"; readonly handoffId: string; readonly outcome: "done" | "cancelled" }
  | { readonly type: "content.pick"; readonly page: { readonly url: string; readonly title: string }; readonly element: PickedElement }
  | { readonly type: "content.pick-cancel" };

export type WorkerToContent =
  | { readonly type: "worker.state"; readonly overlay: OverlayState; readonly pick: PickState };

/** The worker's answer to `content.hello`. */
export interface ContentHello {
  readonly overlay: OverlayState;
  readonly pick: PickState;
}

// ---- side panel <-> service worker (a runtime Port named "sidepanel") ------

export const SIDE_PANEL_PORT = "sidepanel";

export type PanelToWorker =
  | { readonly type: "panel.pick-toggle"; readonly on: boolean };

export interface PanelPick {
  readonly id: string;
  readonly page: { readonly url: string; readonly title: string };
  readonly element: { readonly selector: string; readonly html: string; readonly text: string; readonly rect: PickedElement["rect"] };
  /** PNG of the element as a data URL (runtime messages cannot carry a Blob). */
  readonly screenshot: string | null;
}

export type WorkerToPanel =
  | { readonly type: "worker.pick"; readonly pick: PanelPick }
  | { readonly type: "worker.pick-state"; readonly pick: PickState }
  | { readonly type: "worker.connection"; readonly connection: ConnectionState }
  | { readonly type: "worker.pick-failed"; readonly message: string };

// ---- options page <-> service worker ----------------------------------------

export interface ConnectionState {
  readonly consoleUrl: string;
  readonly status: "connecting" | "connected" | "disconnected";
  readonly detail: string | null;
}

export type OptionsToWorker =
  | { readonly type: "options.status" }
  | { readonly type: "options.reconnect" };

export const STORAGE_CONSOLE_URL = "consoleUrl";
