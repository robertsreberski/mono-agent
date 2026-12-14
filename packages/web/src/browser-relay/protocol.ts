/**
 * Wire contract between the console's browser relay and "mono-agent for Chrome".
 *
 * One WebSocket from the extension carries every conversation ("session") as
 * JSON text frames. Inside a session the extension speaks plain Chrome DevTools
 * Protocol with flat sessions, exactly like Playwright's extension protocol v3:
 * it behaves like a browser that contains only that conversation's tab group.
 * See `PROTOCOL.md` next to this file for the narrative version PR D implements.
 *
 * Compatibility rule: both sides ignore frame types they do not know, and
 * `BROWSER_RELAY_PROTOCOL` changes only for a breaking change.
 */

export const BROWSER_RELAY_PROTOCOL = 1;
/** Public console server path the extension's service worker connects to. */
export const BROWSER_EXTENSION_SOCKET_PATH = "/api/v1/browser/extension";
/** Loopback ingress path an agent's CDP client connects to: `/internal/v1/browser/<capability>/cdp`. */
export const BROWSER_AGENT_SOCKET_PATTERN = /^\/internal\/v1\/browser\/([A-Za-z0-9_-]{43})\/cdp$/u;
/** The console address "mono-agent for Chrome" uses until the user enters another in its options. */
export const BROWSER_EXTENSION_DEFAULT_CONSOLE_URL = "http://localhost:5050";
export const BROWSER_HEARTBEAT_MS = 20_000;
/** The first frame must be `hello`, within this window. */
export const BROWSER_HELLO_TIMEOUT_MS = 10_000;
/** Bound on one frame from the extension: a full-page PNG screenshot is the largest legitimate one. */
export const MAX_EXTENSION_FRAME_BYTES = 64 * 1024 * 1024;
/** Bound on one CDP frame from an agent. */
export const MAX_AGENT_FRAME_BYTES = 16 * 1024 * 1024;

const SESSION_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u;

/** Chrome tab-group colours (`chrome.tabGroups.Color`). */
export type BrowserGroupColor = "grey" | "blue" | "red" | "yellow" | "green" | "pink" | "purple" | "cyan" | "orange";

export interface CdpError {
  readonly code: number;
  readonly message: string;
}

/** A CDP command, response or event; `sessionId` selects a tab (or a child target) session. */
export interface CdpMessage {
  readonly id?: number;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
  readonly result?: Record<string, unknown>;
  readonly error?: CdpError;
  readonly sessionId?: string;
}

/** The operating system Chrome runs on, as `chrome.runtime.getPlatformInfo()` names it (others are not reported). */
export type BrowserPlatform = "mac" | "win" | "linux" | "cros";
export const BROWSER_PLATFORMS: readonly BrowserPlatform[] = ["mac", "win", "linux", "cros"];
/**
 * Optional abilities an extension announces in `hello`. Protocol 1 stays
 * additive: an extension without a feature simply never receives its frames.
 * - `focus`: answers `focus` with `focus.result`.
 * - `probe`: answers `probe` with `probe.result` (the console's connection test).
 * - `share`: shares a tab from its side panel with `share.prepare`.
 */
export type BrowserExtensionFeature = "focus" | "probe" | "share";
export const BROWSER_EXTENSION_FEATURES: readonly BrowserExtensionFeature[] = ["focus", "probe", "share"];

/**
 * How much of the web the extension may reach, as Chrome reports its granted
 * host access; `unknown` when Chrome's permissions API failed to answer.
 */
export type BrowserHostAccess = "all" | "some" | "none" | "unknown";
/**
 * Optional abilities the relay announces in `welcome`; an extension that sees
 * none of them must not send their frames (an older console ignores them).
 * - `share`: answers `share.prepare` with `share.ready`.
 */
export type BrowserRelayFeature = "share";
export const BROWSER_RELAY_FEATURES: readonly BrowserRelayFeature[] = ["share"];
/** Why the relay refused to prepare a share. */
export type BrowserShareRefusal = "thread_unavailable" | "open_failed" | "busy";

/** A build fingerprint: 64 lowercase hex characters (see `browser-extension-build.ts`). */
export const BROWSER_EXTENSION_BUILD_PATTERN = /^[0-9a-f]{64}$/u;

/**
 * Where the running worker's own script sits in the folder Chrome loaded:
 * `flat` (`background.js` at the top: a build folder or the download) or
 * `versioned` (`b/<build>/background.js`: the stable folder's layout). Taken
 * from the worker's own compiled script URL, never a path; a hint for set-up
 * advice, never evidence of which folder it is and never a grant.
 */
export type BrowserExtensionLayout = "flat" | "versioned";
export const BROWSER_EXTENSION_LAYOUTS: readonly BrowserExtensionLayout[] = ["flat", "versioned"];

/** What the extension says about itself in `hello`. */
export interface BrowserExtensionInfo {
  readonly version: string;
  readonly platform?: BrowserPlatform;
  readonly features?: readonly BrowserExtensionFeature[];
  /**
   * The fingerprint compiled into the running worker. Metadata only: it says
   * which build runs, never grants anything. Absent from builds that predate
   * it; a malformed value is ignored like one that is absent. `version` is not
   * evidence of the running code (Chrome reports the folder's manifest).
   */
  readonly build?: string;
  /**
   * The worker's layout ({@link BrowserExtensionLayout}), only alongside a
   * well-formed `build`. Absent from builds that predate it; anything else is
   * ignored like one that is absent.
   */
  readonly layout?: BrowserExtensionLayout;
}

/** The well-formed `build` and `layout` of what an extension said, or neither (a layout never stands without its build). */
export function extensionBuildFacts(build: unknown, layout: unknown): { readonly build?: string; readonly layout?: BrowserExtensionLayout } {
  if (typeof build !== "string" || !BROWSER_EXTENSION_BUILD_PATTERN.test(build)) return {};
  const known = BROWSER_EXTENSION_LAYOUTS.find((item) => item === layout);
  return known === undefined ? { build } : { build, layout: known };
}

/** Frames the extension sends. */
export type ExtensionFrame =
  | { readonly type: "hello"; readonly protocol: number; readonly extension: BrowserExtensionInfo }
  | { readonly type: "ping" }
  /** Answer to `session.open`: the session exists and accepts CDP. */
  | { readonly type: "session.opened"; readonly session: string }
  /** Answer to `session.open` when the extension cannot host the session. */
  | { readonly type: "session.error"; readonly session: string; readonly error: { readonly message: string } }
  /** The user ended the session (closed or ungrouped the conversation's tab group). */
  | { readonly type: "session.closed"; readonly session: string; readonly reason?: string }
  | { readonly type: "cdp"; readonly session: string; readonly message: CdpMessage }
  /**
   * The user is driving `targetId` (`active: true`, re-sent while input
   * continues) or handed it back (`active: false`).
   */
  | { readonly type: "takeover"; readonly session: string; readonly targetId: string; readonly active: boolean }
  /** The user answered an agent's handoff request in the page banner. */
  | { readonly type: "handoff.resolve"; readonly session: string; readonly handoffId: string; readonly outcome: "done" | "cancelled" }
  /**
   * The user pressed Share in the side panel showing conversation `session`
   * of agent `sourceId` (relay feature `share`): validate the conversation and
   * open its session, then answer `share.ready`. Nothing is grouped yet.
   */
  | { readonly type: "share.prepare"; readonly session: string; readonly sourceId: string; readonly requestId: string }
  /**
   * Answer to `focus`: `ok` when the tab was found and activated; `active` and
   * `windowFocused` are what Chrome reports right after, so the console can
   * tell the user whether the tab is actually in front.
   */
  | {
    readonly type: "focus.result"; readonly session: string; readonly requestId: string; readonly ok: boolean;
    readonly active?: boolean; readonly windowFocused?: boolean; readonly error?: { readonly code: string };
  }
  /**
   * Answer to `probe` (feature `probe`): the API permissions Chrome has
   * granted the extension (`null` when Chrome could not say) and how much of
   * the web it may reach. Reading them opens no tab and attaches no debugger.
   */
  | {
    readonly type: "probe.result"; readonly requestId: string;
    readonly permissions: readonly string[] | null; readonly hostAccess: BrowserHostAccess;
  };

/** How a handoff ended: the user's answer, its 10-minute limit, or its turn ending first. */
export type BrowserHandoffOutcome = "done" | "cancelled" | "timeout" | "ended";

/** Frames the relay sends. */
export type RelayFrame =
  | { readonly type: "welcome"; readonly protocol: typeof BROWSER_RELAY_PROTOCOL; readonly heartbeatMs: number; readonly features?: readonly BrowserRelayFeature[] }
  | { readonly type: "pong" }
  | { readonly type: "session.open"; readonly session: string; readonly group: { readonly title: string; readonly color?: BrowserGroupColor } }
  | { readonly type: "cdp"; readonly session: string; readonly message: CdpMessage }
  /** An agent command is about to act on `targetId`; drives the overlay and the take-over detector. */
  | {
    readonly type: "activity"; readonly session: string; readonly targetId: string;
    readonly kind: "input" | "navigation"; readonly method: string; readonly x?: number; readonly y?: number;
  }
  /**
   * An agent needs the user in this conversation's group (a login, a CAPTCHA,
   * a second factor): show a banner with Done and Cancel, on `targetId` when
   * given. Re-sent for every pending request when the extension reconnects.
   */
  | {
    readonly type: "handoff"; readonly session: string; readonly handoffId: string;
    readonly reason: string; readonly targetId?: string; readonly expiresAt: string;
  }
  /**
   * The conversation was archived or deleted (D2): the extension greys its
   * group, keeps the tabs, and forgets the group. Sent once per thread.
   */
  | { readonly type: "session.ended"; readonly session: string; readonly reason: "archived" | "deleted" }
  /** The request ended (answered here or in the console, timed out, or its turn ended): remove the banner. */
  | { readonly type: "handoff.ended"; readonly session: string; readonly handoffId: string; readonly outcome: BrowserHandoffOutcome }
  /**
   * The user asked the console to bring this conversation's tab to the front
   * (feature `focus`): activate exactly `targetId` if it is still in the
   * session's group, focus its window, and answer with `focus.result`.
   */
  | { readonly type: "focus"; readonly session: string; readonly requestId: string; readonly targetId: string }
  /**
   * The user asked the console to test the connection (feature `probe`):
   * answer `probe.result` at once. Belongs to no conversation.
   */
  | { readonly type: "probe"; readonly requestId: string }
  /**
   * Answer to `share.prepare`: `ok` once the conversation's session is open
   * (after `session.open` and `Target.setAutoAttach`), else why not.
   */
  | {
    readonly type: "share.ready"; readonly session: string; readonly requestId: string; readonly ok: boolean;
    readonly error?: { readonly code: BrowserShareRefusal };
  }
  /** Sent before the relay closes the socket for a protocol violation. */
  | { readonly type: "error"; readonly error: { readonly code: string; readonly message: string } };

export class BrowserProtocolError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "BrowserProtocolError";
  }
}

/** Strictly parse one extension frame. Unknown frame types return `undefined` (ignored, never fatal). */
export function parseExtensionFrame(text: string): ExtensionFrame | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    throw new BrowserProtocolError("invalid_frame", "Frame is not JSON.");
  }
  const frame = asRecord(value);
  if (frame === undefined || typeof frame.type !== "string") throw new BrowserProtocolError("invalid_frame", "Frame has no type.");
  switch (frame.type) {
    case "hello": {
      const extension = asRecord(frame.extension);
      if (!Number.isSafeInteger(frame.protocol) || extension === undefined || !boundedString(extension.version, 64)) {
        throw new BrowserProtocolError("invalid_frame", "Invalid hello.");
      }
      const platform = BROWSER_PLATFORMS.find((item) => item === extension.platform);
      // Unknown features and platforms are ignored, never fatal: a newer extension stays compatible.
      const features = Array.isArray(extension.features)
        ? BROWSER_EXTENSION_FEATURES.filter((feature) => (extension.features as unknown[]).slice(0, 16).includes(feature))
        : undefined;
      return {
        type: "hello", protocol: frame.protocol as number,
        extension: {
          version: extension.version as string, ...(platform === undefined ? {} : { platform }), ...(features === undefined ? {} : { features }),
          ...extensionBuildFacts(extension.build, extension.layout),
        },
      };
    }
    case "ping":
      return { type: "ping" };
    case "session.opened":
      return { type: "session.opened", session: sessionField(frame.session) };
    case "session.error": {
      const error = asRecord(frame.error);
      if (error === undefined || !boundedString(error.message, 1_000)) throw new BrowserProtocolError("invalid_frame", "Invalid session.error.");
      return { type: "session.error", session: sessionField(frame.session), error: { message: error.message as string } };
    }
    case "session.closed":
      if (frame.reason !== undefined && !boundedString(frame.reason, 200)) throw new BrowserProtocolError("invalid_frame", "Invalid session.closed.");
      return { type: "session.closed", session: sessionField(frame.session), ...(frame.reason === undefined ? {} : { reason: frame.reason as string }) };
    case "cdp":
      return { type: "cdp", session: sessionField(frame.session), message: parseCdpMessage(frame.message) };
    case "takeover":
      if (!boundedString(frame.targetId, 128) || typeof frame.active !== "boolean") throw new BrowserProtocolError("invalid_frame", "Invalid takeover.");
      return { type: "takeover", session: sessionField(frame.session), targetId: frame.targetId as string, active: frame.active };
    case "handoff.resolve":
      if (!boundedString(frame.handoffId, 64) || (frame.outcome !== "done" && frame.outcome !== "cancelled")) {
        throw new BrowserProtocolError("invalid_frame", "Invalid handoff.resolve.");
      }
      return { type: "handoff.resolve", session: sessionField(frame.session), handoffId: frame.handoffId as string, outcome: frame.outcome };
    case "share.prepare":
      if (typeof frame.requestId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/u.test(frame.requestId) || !boundedString(frame.sourceId, 256)) {
        throw new BrowserProtocolError("invalid_frame", "Invalid share.prepare.");
      }
      return { type: "share.prepare", session: sessionField(frame.session), sourceId: frame.sourceId as string, requestId: frame.requestId };
    case "focus.result": {
      const error = frame.error === undefined ? undefined : asRecord(frame.error);
      if (!boundedString(frame.requestId, 64) || typeof frame.ok !== "boolean"
        || (frame.active !== undefined && typeof frame.active !== "boolean")
        || (frame.windowFocused !== undefined && typeof frame.windowFocused !== "boolean")
        || (frame.error !== undefined && (error === undefined || !/^[a-z_]{1,64}$/u.test(String(error.code))))) {
        throw new BrowserProtocolError("invalid_frame", "Invalid focus.result.");
      }
      return {
        type: "focus.result", session: sessionField(frame.session), requestId: frame.requestId as string, ok: frame.ok,
        ...(frame.active === undefined ? {} : { active: frame.active as boolean }),
        ...(frame.windowFocused === undefined ? {} : { windowFocused: frame.windowFocused as boolean }),
        ...(error === undefined ? {} : { error: { code: String(error.code) } }),
      };
    }
    case "probe.result": {
      const permissions = frame.permissions;
      if (!boundedString(frame.requestId, 64)
        || (permissions !== null && (!Array.isArray(permissions) || permissions.length > 32
          || !permissions.every((item) => typeof item === "string" && /^[A-Za-z][A-Za-z0-9._-]{0,63}$/u.test(item))))
        || (frame.hostAccess !== "all" && frame.hostAccess !== "some" && frame.hostAccess !== "none" && frame.hostAccess !== "unknown")) {
        throw new BrowserProtocolError("invalid_frame", "Invalid probe.result.");
      }
      return {
        type: "probe.result", requestId: frame.requestId as string,
        permissions: permissions === null ? null : [...permissions as string[]], hostAccess: frame.hostAccess,
      };
    }
    default:
      return undefined;
  }
}

/** A CDP envelope: shape only. Method-specific params are validated where they are used. */
export function parseCdpMessage(value: unknown): CdpMessage {
  const message = asRecord(value);
  if (message === undefined) throw new BrowserProtocolError("invalid_cdp", "CDP message must be an object.");
  if (message.id !== undefined && (!Number.isSafeInteger(message.id) || (message.id as number) < 0)) {
    throw new BrowserProtocolError("invalid_cdp", "CDP id must be a non-negative integer.");
  }
  if (message.method !== undefined && !boundedString(message.method, 128)) throw new BrowserProtocolError("invalid_cdp", "Invalid CDP method.");
  if (message.sessionId !== undefined && !boundedString(message.sessionId, 128)) throw new BrowserProtocolError("invalid_cdp", "Invalid CDP sessionId.");
  for (const key of ["params", "result"] as const) {
    if (message[key] !== undefined && asRecord(message[key]) === undefined) throw new BrowserProtocolError("invalid_cdp", `CDP ${key} must be an object.`);
  }
  if (message.error !== undefined) {
    const error = asRecord(message.error);
    if (error === undefined || typeof error.message !== "string") throw new BrowserProtocolError("invalid_cdp", "Invalid CDP error.");
  }
  if (message.id === undefined && message.method === undefined) throw new BrowserProtocolError("invalid_cdp", "CDP message has neither id nor method.");
  return message as CdpMessage;
}

function isBrowserSession(value: unknown): value is string {
  return typeof value === "string" && SESSION_PATTERN.test(value);
}

function sessionField(value: unknown): string {
  if (!isBrowserSession(value)) throw new BrowserProtocolError("invalid_frame", "Invalid session.");
  return value;
}

function boundedString(value: unknown, max: number): boolean {
  return typeof value === "string" && value.length > 0 && value.length <= max;
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
