import { randomBytes } from "node:crypto";

import type { WebBrowserStatus, WebBrowserTestResult } from "../contracts.js";
import { WebConsoleError } from "../errors.js";
import { ConversationSession, type AgentHandle, type AgentLink, type SharedBrowserTab } from "./conversation-session.js";
import {
  BROWSER_RELAY_FEATURES, BROWSER_RELAY_PROTOCOL, extensionBuildFacts,
  type BrowserExtensionInfo, type BrowserGroupColor, type BrowserHandoffOutcome, type ExtensionFrame, type RelayFrame,
} from "./protocol.js";

/** The live web turn a shared-browser capability is bound to. */
export interface BrowserTurnScope {
  readonly sourceId: string;
  readonly threadId: string;
  readonly turnId: string;
}

/**
 * Which of a turn's agents holds a capability: its commands (Bash/Exec
 * agent-browser) or the typed Browser tool. Each has its own capability, so
 * each one's "current tab" is the tab its own browser session drove last,
 * never another client's.
 */
export type BrowserCapabilityClient = "commands" | "tool";

export type BrowserCapabilityResult =
  | { readonly status: "connected"; readonly capability: string; readonly group: { readonly title: string } }
  | { readonly status: "unavailable"; readonly reason: "extension_not_connected" };

export interface ExtensionLink {
  send(frame: RelayFrame): void;
  close(code: number, reason: string): void;
}

export interface ExtensionHandle {
  receive(frame: ExtensionFrame): void;
  /** The socket closed; idempotent. */
  closed(): void;
}

export interface BrowserRelayOptions {
  /** Throws while the turn is not a live, eligible web turn. */
  readonly assertTurn: (scope: BrowserTurnScope) => void;
  readonly assertBound?: (scope: BrowserTurnScope) => void;
  readonly onGenerationChanged?: () => void;
  /**
   * Throws unless the user may share a tab with this conversation from the
   * side panel: an existing, unarchived, ordinary web conversation of exactly
   * this agent (`sourceId`), named by its own id.
   */
  readonly assertShare: (threadId: string, sourceId: string) => void;
  readonly group: (threadId: string) => { readonly title: string; readonly color?: BrowserGroupColor };
  readonly onStatus: (status: WebBrowserStatus) => void;
  readonly now?: () => number;
}

/** What the agent's BrowserStatus tool reports about its conversation's group. */
export interface SharedBrowserDescription {
  readonly connected: boolean;
  /** The OS the connected Chrome runs on, when the extension says (for "Chrome on Mac"). */
  readonly platform: BrowserExtensionInfo["platform"] | null;
  readonly group: { readonly title: string };
  readonly tabs: readonly SharedBrowserTab[];
  readonly driver: "agent" | "user" | "idle";
  readonly handoff: { readonly handoffId: string; readonly reason: string; readonly expiresAt: string } | null;
}

/**
 * One conversation's tab group as the owner's console sees it: what the
 * relay knows right now. Reading it never opens a session or attaches a
 * debugger; a session that is not open reports no tabs.
 */
export interface BrowserThreadDetail {
  readonly connected: boolean;
  /** The relay has a live session with the extension for this conversation. */
  readonly sessionOpen: boolean;
  readonly platform: BrowserExtensionInfo["platform"] | null;
  readonly features: readonly string[];
  readonly group: { readonly title: string };
  readonly tabs: ReadonlyArray<{
    readonly targetId: string;
    readonly title: string;
    /** Host name only: never a path or query (which can carry capability tokens). */
    readonly host: string;
    readonly origin: "agent" | "user";
    readonly active: boolean;
    readonly userDriving: boolean;
  }>;
  readonly driver: "agent" | "user" | "idle";
  readonly handoff: { readonly handoffId: string; readonly reason: string; readonly expiresAt: string; readonly targetId?: string } | null;
}

/** A capture refused or failed, with a stable code the console maps to plain text. */
export class BrowserViewError extends WebConsoleError {}

interface PendingHandoff {
  readonly handoffId: string;
  readonly threadId: string;
  readonly capability: string;
  readonly reason: string;
  readonly targetId?: string;
  readonly expiresAt: string;
  readonly settle: (outcome: BrowserHandoffOutcome) => void;
}

/** D5: a handoff waits for the user at most this long. */
export const BROWSER_HANDOFF_TIMEOUT_MS = 10 * 60_000;
const MAX_HANDOFF_REASON = 500;
const MAX_CAPABILITIES = 256;
const MAX_SESSIONS = 64;
const MAX_ENDED_NOTICES = 256;
/** Side-panel shares waiting for their session to open, per extension connection. */
const MAX_SHARE_PREPARES = 16;
/** How long a side-panel share waits for the conversation's session to open. */
export const BROWSER_SHARE_OPEN_TIMEOUT_MS = 10_000;
/** Bounds on the user's on-demand screenshot of one tab. */
export const BROWSER_CAPTURE_TIMEOUT_MS = 8_000;
export const BROWSER_CAPTURE_MIN_INTERVAL_MS = 2_000;
export const BROWSER_CAPTURE_MAX_BYTES = 8 * 1024 * 1024;
export const BROWSER_FOCUS_TIMEOUT_MS = 3_000;
/** The user's connection test waits this long for the extension's answer. */
export const BROWSER_PROBE_TIMEOUT_MS = 3_000;
/** Replacements kept for the status, so the console can tell two profiles taking turns. */
const MAX_REPLACEMENTS_REPORTED = 5;
/** WebSocket close codes in the private 4000-4999 range. */
export const BROWSER_CLOSE_REVOKED = 4403;
export const BROWSER_CLOSE_REPLACED = 4409;
export const BROWSER_CLOSE_STOPPING = 4503;

/**
 * Registry of the console's shared-browser relay: the one extension
 * connection, one {@link ConversationSession} per console thread, and the
 * turn-bound capabilities agents connect with.
 */
export class BrowserRelay {
  private readonly options: BrowserRelayOptions;
  private readonly sessions = new Map<string, ConversationSession>();
  private readonly capabilities = new Map<string, {
    readonly scope: BrowserTurnScope;
    readonly client: BrowserCapabilityClient;
    readonly links: Set<AgentLink>;
    readonly onRevoke?: () => void;
    /** The tab this capability's own connections drove last. */
    lastTarget?: string;
  }>();
  private extension: { readonly link: ExtensionLink; readonly info: BrowserExtensionInfo; readonly connectedAt: string; readonly generation: number } | undefined;
  private generation = 0;
  private readonly focusRequests = new Map<string, { readonly threadId: string; readonly settle: (frame: Extract<ExtensionFrame, { type: "focus.result" }> | undefined) => void }>();
  private readonly captures = new Map<string, { inFlight: boolean; lastAt: number }>();
  private probeRequest: { readonly requestId: string; readonly settle: (frame: Extract<ExtensionFrame, { type: "probe.result" }> | undefined) => void } | undefined;
  /** The last extension refused for its protocol, until a compatible one connects. */
  private refused: { readonly version: string; readonly protocol: number; readonly at: string } | undefined;
  /** When connections replaced the one before them, newest last. */
  private readonly replacedAt: string[] = [];
  private readonly handoffs = new Map<string, PendingHandoff>();
  private statusTimer: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;
  private seen = false;
  /** Archived or deleted conversations the extension has not heard about yet (D2). */
  private readonly endedUnsent = new Map<string, { reason: "archived" | "deleted"; resumed: boolean }>();
  /** Conversations already reported ended, so repeated thread events send nothing. */
  private readonly endedSent = new Set<string>();

  constructor(options: BrowserRelayOptions) {
    this.options = options;
  }

  get extensionConnected(): boolean { return this.extension !== undefined; }
  /** The extension has connected at least once since the console started. */
  get extensionSeen(): boolean { return this.seen; }
  get connectionGeneration(): number | undefined { return this.extension?.generation; }
  hasGrant(token: string): boolean { return this.capabilities.has(token); }

  /** A newer extension connection replaces the current one (a restarted service worker). */
  attachExtension(link: ExtensionLink, extension: BrowserExtensionInfo | string): ExtensionHandle {
    if (this.stopped) {
      link.close(BROWSER_CLOSE_STOPPING, "The console is stopping.");
      return { receive: () => undefined, closed: () => undefined };
    }
    const previous = this.extension;
    const given = typeof extension === "string" ? { version: extension } : extension;
    // Only a well-formed fingerprint (and a known layout beside it) is ever reported; metadata, never a grant.
    const { build, layout, ...rest } = given;
    const info: BrowserExtensionInfo = { ...rest, ...extensionBuildFacts(build, layout) };
    this.generation += 1;
    this.settleFocusRequests();
    const current = { link, info, connectedAt: new Date(this.options.now?.() ?? Date.now()).toISOString(), generation: this.generation };
    this.extension = current;
    this.seen = true;
    this.options.onGenerationChanged?.();
    this.refused = undefined;
    if (previous !== undefined) {
      this.replacedAt.push(current.connectedAt);
      if (this.replacedAt.length > MAX_REPLACEMENTS_REPORTED) this.replacedAt.shift();
      for (const session of this.sessions.values()) session.extensionLost();
      previous.link.close(BROWSER_CLOSE_REPLACED, "Replaced by a newer mono-agent for Chrome connection.");
    }
    link.send({ type: "welcome", protocol: BROWSER_RELAY_PROTOCOL, heartbeatMs: 20_000, features: [...BROWSER_RELAY_FEATURES] });
    const port = { send: (frame: RelayFrame) => { if (this.extension === current) link.send(frame); } };
    // Retire the old group before any pending agent can reopen this thread,
    // even if the user already restored it while Chrome was away.
    for (const [threadId, notice] of this.endedUnsent) {
      port.send({ type: "session.ended", session: threadId, reason: notice.reason });
      if (!notice.resumed) this.endedSent.add(threadId);
    }
    this.endedUnsent.clear();
    for (const session of this.sessions.values()) session.attachExtension(port);
    // A restarted service worker restores the banners of requests still waiting.
    for (const handoff of this.handoffs.values()) port.send(handoffFrame(handoff));
    this.changed();
    let closed = false;
    let preparing = 0;
    return {
      receive: (frame) => {
        if (closed || this.extension !== current) return;
        if (frame.type === "share.prepare") {
          const answer = (ok: boolean, code?: "thread_unavailable" | "open_failed" | "busy"): void => {
            if (this.extension !== current) return;
            port.send({ type: "share.ready", session: frame.session, requestId: frame.requestId, ok, ...(code === undefined ? {} : { error: { code } }) });
          };
          if (preparing >= MAX_SHARE_PREPARES) {
            answer(false, "busy");
            return;
          }
          try {
            this.options.assertShare(frame.session, frame.sourceId);
          } catch {
            answer(false, "thread_unavailable");
            return;
          }
          preparing += 1;
          const session = this.sessionFor(frame.session);
          const epoch = session.epoch;
          void session.ensureOpen(BROWSER_SHARE_OPEN_TIMEOUT_MS).then(
            () => {
              if (this.extension !== current) return;
              try {
                this.options.assertShare(frame.session, frame.sourceId);
              } catch {
                answer(false, "thread_unavailable");
                return;
              }
              if (this.sessions.get(frame.session) !== session || session.epoch !== epoch || !session.isOpen) answer(false, "open_failed");
              else answer(true);
            },
            () => answer(false, "open_failed"),
          ).finally(() => { preparing -= 1; });
          return;
        }
        if (frame.type === "ping") {
          link.send({ type: "pong" });
          return;
        }
        if (frame.type === "hello") return;
        if (frame.type === "handoff.resolve") {
          const handoff = this.handoffs.get(frame.handoffId);
          if (handoff?.threadId === frame.session) handoff.settle(frame.outcome);
          return;
        }
        if (frame.type === "focus.result") {
          const request = this.focusRequests.get(frame.requestId);
          if (request?.threadId === frame.session) request.settle(frame);
          return;
        }
        if (frame.type === "probe.result") {
          if (this.probeRequest?.requestId === frame.requestId) this.probeRequest.settle(frame);
          return;
        }
        this.sessions.get(frame.session)?.fromExtension(frame);
      },
      closed: () => {
        if (closed) return;
        closed = true;
        if (this.extension !== current) return;
        this.extension = undefined;
        this.generation += 1;
        this.options.onGenerationChanged?.();
        this.settleFocusRequests();
        for (const [threadId, session] of this.sessions) {
          session.extensionLost();
          if (session.agentCount === 0) {
            session.dispose();
            this.sessions.delete(threadId);
          }
        }
        this.changed();
      },
    };
  }

  /**
   * Issue (or return the existing) capability for one live turn. No
   * capability exists while Chrome is absent: the caller says so to the agent
   * instead of handing it an endpoint that can only fail.
   */
  mint(scope: BrowserTurnScope, client: BrowserCapabilityClient = "commands", onRevoke?: () => void): BrowserCapabilityResult {
    this.options.assertTurn(scope);
    this.prune();
    if (this.extension === undefined) return { status: "unavailable", reason: "extension_not_connected" };
    const group = { title: this.options.group(scope.threadId).title };
    for (const [capability, entry] of this.capabilities) {
      if (entry.scope.sourceId === scope.sourceId && entry.scope.threadId === scope.threadId && entry.scope.turnId === scope.turnId && entry.client === client) {
        return { status: "connected", capability, group };
      }
    }
    if (this.capabilities.size >= MAX_CAPABILITIES) throw new WebConsoleError("shared_browser_busy", "Too many active shared Chrome capabilities.", 409);
    const capability = randomBytes(32).toString("base64url");
    this.capabilities.set(capability, { scope: { sourceId: scope.sourceId, threadId: scope.threadId, turnId: scope.turnId }, client, links: new Set(), ...(onRevoke ? { onRevoke } : {}) });
    return { status: "connected", capability, group };
  }

  /** Revoking also disconnects every agent socket opened with the capability and ends its handoff. Unknown capabilities are a no-op. */
  revoke(capability: string): void {
    const entry = this.capabilities.get(capability);
    if (entry === undefined) return;
    this.capabilities.delete(capability);
    for (const handoff of [...this.handoffs.values()]) if (handoff.capability === capability) handoff.settle("ended");
    if (entry.links.size > 0) this.sessions.get(entry.scope.threadId)?.closeAgents(BROWSER_CLOSE_REVOKED, "The turn that opened shared Chrome has ended.", entry.links);
    entry.onRevoke?.();
  }

  /** Revoke capabilities whose turn is no longer live, optionally only one thread's. */
  revalidate(threadId?: string): void {
    for (const [capability, entry] of [...this.capabilities]) {
      if (threadId !== undefined && entry.scope.threadId !== threadId) continue;
      try {
        this.options.assertTurn(entry.scope);
      } catch {
        this.revoke(capability);
      }
    }
  }

  /**
   * D2: the conversation was archived or deleted. Its capabilities end, and
   * the extension greys the group and keeps its tabs. Reported once; a
   * conversation that is restored can end again later.
   */
  threadEnded(threadId: string, reason: "archived" | "deleted"): void {
    this.revalidate(threadId);
    if (this.endedSent.has(threadId)) return;
    this.sessions.get(threadId)?.threadEnded();
    const extension = this.extension;
    if (extension === undefined) {
      this.endedUnsent.set(threadId, { reason, resumed: false });
      while (this.endedUnsent.size > MAX_ENDED_NOTICES) this.endedUnsent.delete(this.endedUnsent.keys().next().value!);
      return;
    }
    extension.link.send({ type: "session.ended", session: threadId, reason });
    this.endedSent.add(threadId);
    while (this.endedSent.size > MAX_ENDED_NOTICES) this.endedSent.delete(this.endedSent.keys().next().value!);
  }

  /** The conversation is live again (restored from the archive). */
  threadResumed(threadId: string): void {
    this.endedSent.delete(threadId);
    const notice = this.endedUnsent.get(threadId);
    if (notice !== undefined) notice.resumed = true;
  }

  /** Whether an upgrade presenting this capability may proceed; a stale one is revoked on the spot. */
  acceptsCapability(capability: string): boolean {
    if (this.stopped) return false;
    const entry = this.capabilities.get(capability);
    if (entry === undefined) return false;
    try {
      this.options.assertTurn(entry.scope);
      this.options.assertBound?.(entry.scope);
      return true;
    } catch {
      this.revoke(capability);
      return false;
    }
  }

  /** Bind an agent socket to its capability's conversation, or `undefined` to refuse it. */
  attachAgent(capability: string, link: AgentLink): AgentHandle | undefined {
    if (this.stopped) return undefined;
    const entry = this.capabilities.get(capability);
    if (entry === undefined) return undefined;
    try {
      this.options.assertTurn(entry.scope);
      this.options.assertBound?.(entry.scope);
    } catch {
      this.revoke(capability);
      return undefined;
    }
    const session = this.sessionFor(entry.scope.threadId);
    const tracked: AgentLink = {
      send: (message) => link.send(message),
      close: (code, reason) => link.close(code, reason),
      drove: (targetId) => { entry.lastTarget = targetId; },
    };
    entry.links.add(tracked);
    const handle = session.addAgent(tracked, entry.lastTarget);
    // Refused at the session's connection limit (and already closed).
    if (handle.closed) entry.links.delete(tracked);
    return {
      receive: (message) => handle.receive(message),
      close: () => {
        entry.links.delete(tracked);
        handle.close();
      },
      get closed() { return handle.closed; },
    };
  }

  /**
   * The capability's conversation group, for the agent's BrowserStatus and
   * Browser tools. `active` marks the tab THIS capability's own connections
   * drove last (none before they drove one): another agent client of the
   * same conversation driving a different tab never moves it.
   */
  async describe(capability: string): Promise<SharedBrowserDescription> {
    const scope = this.liveScope(capability);
    const entry = this.capabilities.get(capability);
    const session = this.sessions.get(scope.threadId);
    const handoff = [...this.handoffs.values()].find((item) => item.threadId === scope.threadId);
    const tabs = session === undefined ? [] : await session.describeTabs();
    this.liveScope(capability); // The owning turn can end during discovery.
    return {
      connected: this.extension !== undefined,
      platform: this.extension?.info.platform ?? null,
      group: { title: this.options.group(scope.threadId).title },
      tabs: tabs.map((tab) => ({ ...tab, active: entry?.lastTarget !== undefined && tab.targetId === entry.lastTarget })),
      driver: session?.status().driver ?? "idle",
      handoff: handoff === undefined ? null : { handoffId: handoff.handoffId, reason: handoff.reason, expiresAt: handoff.expiresAt },
    };
  }

  /**
   * Ask the user to act in the conversation's group (D5). Resolves with the
   * user's answer from the page banner or the console, `timeout` after
   * `timeoutMs`, or `ended` when the turn ends or the caller goes away first.
   * One request per conversation at a time.
   */
  handoff(
    capability: string,
    input: { readonly reason: string; readonly targetId?: string },
    options: { readonly timeoutMs?: number; readonly signal?: AbortSignal } = {},
  ): Promise<BrowserHandoffOutcome> {
    const scope = this.liveScope(capability);
    const reason = input.reason.trim();
    if (reason.length === 0 || reason.length > MAX_HANDOFF_REASON || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(reason)) {
      throw new WebConsoleError("invalid_browser_handoff", "Give a reason of 1 to 500 characters.", 400);
    }
    if (this.extension === undefined) throw new WebConsoleError("shared_browser_unavailable", "Shared Chrome is not connected.", 409);
    if (input.targetId !== undefined && this.sessions.get(scope.threadId)?.hasTarget(input.targetId) !== true) {
      throw new WebConsoleError("invalid_browser_handoff", "That tab is not in this conversation's group.", 400);
    }
    if ([...this.handoffs.values()].some((item) => item.threadId === scope.threadId)) {
      throw new WebConsoleError("browser_handoff_pending", "This conversation already waits for the user.", 409);
    }
    const timeoutMs = options.timeoutMs ?? BROWSER_HANDOFF_TIMEOUT_MS;
    const handoffId = randomBytes(12).toString("base64url");
    const expiresAt = new Date((this.options.now?.() ?? Date.now()) + timeoutMs).toISOString();
    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => settle("timeout"), timeoutMs);
      timer.unref?.();
      const onAbort = (): void => settle("ended");
      const settle = (outcome: BrowserHandoffOutcome): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        this.handoffs.delete(handoffId);
        this.extension?.link.send({ type: "handoff.ended", session: scope.threadId, handoffId, outcome });
        this.changed();
        resolve(outcome);
      };
      const pending: PendingHandoff = {
        handoffId, threadId: scope.threadId, capability, reason, expiresAt, settle,
        ...(input.targetId === undefined ? {} : { targetId: input.targetId }),
      };
      this.handoffs.set(handoffId, pending);
      options.signal?.addEventListener("abort", onAbort, { once: true });
      if (options.signal?.aborted === true) {
        settle("ended");
        return;
      }
      this.extension?.link.send(handoffFrame(pending));
      this.changed();
    });
  }

  /** The user answered from the console. `false` when no such request is waiting. */
  resolveHandoff(handoffId: string, outcome: "done" | "cancelled"): boolean {
    const handoff = this.handoffs.get(handoffId);
    if (handoff === undefined) return false;
    handoff.settle(outcome);
    return true;
  }

  /**
   * An extension said hello in a protocol this console does not speak (the
   * upgrade refused it). Kept for the status until a compatible one connects,
   * so set-up can say what to reload instead of just "not connected".
   */
  noteRefusedHello(extension: BrowserExtensionInfo, protocol: number): void {
    if (this.stopped) return;
    this.refused = { version: extension.version, protocol, at: new Date(this.options.now?.() ?? Date.now()).toISOString() };
    this.changed();
  }

  /**
   * The user's connection test: one `probe` round trip to the connected
   * extension, answered with what Chrome granted it. Opens no tab, attaches
   * no debugger, belongs to no conversation. An answer from a connection
   * that was replaced or lost meanwhile is never reported as this one's.
   */
  async probe(timeoutMs = BROWSER_PROBE_TIMEOUT_MS): Promise<WebBrowserTestResult> {
    const extension = this.stopped ? undefined : this.extension;
    if (extension === undefined) throw new BrowserViewError("shared_browser_unavailable", "Shared Chrome is not connected.", 409);
    if (!(extension.info.features ?? []).includes("probe")) {
      throw new BrowserViewError("browser_extension_outdated", "This version of mono-agent for Chrome cannot run the test; reload it from the folder shown in Settings.", 409);
    }
    if (this.probeRequest !== undefined) throw new BrowserViewError("browser_test_busy", "A connection test is already running.", 429);
    const requestId = randomBytes(12).toString("base64url");
    const started = performance.now();
    const answer = await new Promise<Extract<ExtensionFrame, { type: "probe.result" }> | undefined>((resolve) => {
      const timer = setTimeout(() => settle(undefined), timeoutMs);
      timer.unref?.();
      const settle = (frame: Extract<ExtensionFrame, { type: "probe.result" }> | undefined): void => {
        if (this.probeRequest?.requestId !== requestId) return;
        clearTimeout(timer);
        this.probeRequest = undefined;
        resolve(frame);
      };
      this.probeRequest = { requestId, settle };
      extension.link.send({ type: "probe", requestId });
    });
    const roundTripMs = Math.max(0, Math.round(performance.now() - started));
    if (this.extension?.generation !== extension.generation) {
      throw new BrowserViewError("browser_extension_reconnected", "Chrome reconnected during the test; run it again.", 409);
    }
    if (answer === undefined) throw new BrowserViewError("browser_test_timeout", "mono-agent for Chrome did not answer the test in time.", 504);
    return {
      extension: {
        version: extension.info.version, protocol: BROWSER_RELAY_PROTOCOL, connectedAt: extension.connectedAt,
        ...(extension.info.platform === undefined ? {} : { platform: extension.info.platform }),
        features: [...(extension.info.features ?? [])],
        ...(extension.info.build === undefined ? {} : { build: extension.info.build }),
        ...(extension.info.layout === undefined ? {} : { layout: extension.info.layout }),
      },
      roundTripMs,
      permissions: answer.permissions === null ? null : [...answer.permissions].sort(),
      hostAccess: answer.hostAccess,
    };
  }

  status(): WebBrowserStatus {
    const extension = this.extension;
    return {
      connected: extension !== undefined,
      extension: extension === undefined ? null : {
        version: extension.info.version, protocol: BROWSER_RELAY_PROTOCOL, connectedAt: extension.connectedAt,
        ...(extension.info.platform === undefined ? {} : { platform: extension.info.platform }),
        features: [...(extension.info.features ?? [])],
        ...(extension.info.build === undefined ? {} : { build: extension.info.build }),
        ...(extension.info.layout === undefined ? {} : { layout: extension.info.layout }),
      },
      groups: [...this.sessions.values()].map((session) => {
        const status = session.status();
        return {
          threadId: status.threadId,
          tabCount: status.tabCount,
          sharedTabCount: status.sharedTabCount,
          agentConnected: status.agentConnections > 0,
          driver: status.driver,
        };
      }),
      handoffs: [...this.handoffs.values()].map((handoff) => ({
        handoffId: handoff.handoffId,
        threadId: handoff.threadId,
        reason: handoff.reason,
        expiresAt: handoff.expiresAt,
        ...(handoff.targetId === undefined ? {} : { targetId: handoff.targetId }),
      })),
      ...(this.refused === undefined ? {} : { refused: { ...this.refused } }),
      ...(this.replacedAt.length === 0 ? {} : { replacedAt: [...this.replacedAt] }),
    };
  }

  /**
   * What the owner's console shows about one conversation's group. Never
   * opens a session, sends a command that attaches a debugger, or reports
   * anything about another conversation.
   */
  async threadDetail(threadId: string): Promise<BrowserThreadDetail> {
    const session = this.sessions.get(threadId);
    const extension = this.extension;
    const open = extension !== undefined && session?.isOpen === true;
    const tabs = open ? await session.describeTabs() : [];
    const handoff = [...this.handoffs.values()].find((item) => item.threadId === threadId);
    return {
      connected: extension !== undefined,
      sessionOpen: open,
      platform: extension?.info.platform ?? null,
      features: [...(extension?.info.features ?? [])],
      group: { title: this.options.group(threadId).title },
      tabs: tabs.map((tab) => ({
        targetId: tab.targetId, title: tab.title, host: hostOf(tab.url), origin: tab.origin, active: tab.active, userDriving: tab.userDriving,
      })),
      driver: session?.status().driver ?? "idle",
      handoff: handoff === undefined ? null : {
        handoffId: handoff.handoffId, reason: handoff.reason, expiresAt: handoff.expiresAt,
        ...(handoff.targetId === undefined ? {} : { targetId: handoff.targetId }),
      },
    };
  }

  /**
   * Bring exactly one tab of a conversation's group to the front, at the
   * user's request. The tab must be in that group now; the answer says what
   * Chrome reports afterwards, so a tab that did not come to the front is not
   * claimed as focused.
   */
  async focus(threadId: string, targetId: string, timeoutMs = BROWSER_FOCUS_TIMEOUT_MS): Promise<{ readonly active: boolean; readonly windowFocused: boolean }> {
    const { extension, session } = this.liveView(threadId, targetId);
    if (!(extension.info.features ?? []).includes("focus")) {
      throw new BrowserViewError("browser_extension_outdated", "Update mono-agent for Chrome to show tabs from the console.", 409);
    }
    const requestId = randomBytes(12).toString("base64url");
    const result = await new Promise<Extract<ExtensionFrame, { type: "focus.result" }> | undefined>((resolve) => {
      const timer = setTimeout(() => { this.focusRequests.delete(requestId); resolve(undefined); }, timeoutMs);
      timer.unref?.();
      this.focusRequests.set(requestId, {
        threadId,
        settle: (frame) => { clearTimeout(timer); this.focusRequests.delete(requestId); resolve(frame); },
      });
      extension.link.send({ type: "focus", session: threadId, requestId, targetId });
    });
    if (this.extension?.generation !== extension.generation || !session.hasTarget(targetId)) {
      throw new BrowserViewError("browser_tab_gone", "That tab is no longer in this conversation's group.", 404);
    }
    if (result === undefined) throw new BrowserViewError("browser_focus_timeout", "Chrome did not answer in time.", 504);
    if (!result.ok) {
      throw result.error?.code === "tab_not_found"
        ? new BrowserViewError("browser_tab_gone", "That tab is no longer in this conversation's group.", 404)
        : new BrowserViewError("browser_focus_failed", "Chrome could not show that tab.", 502);
    }
    return { active: result.active === true, windowFocused: result.windowFocused === true };
  }

  /**
   * A JPEG of exactly one tab of a conversation's group, at the user's
   * request: taken on that tab's own debugger session, never by focusing
   * anything, and never kept. One at a time per conversation, at most one
   * every {@link BROWSER_CAPTURE_MIN_INTERVAL_MS}.
   */
  async capture(threadId: string, targetId: string): Promise<Buffer> {
    const { extension, session } = this.liveView(threadId, targetId);
    const now = this.options.now?.() ?? Date.now();
    const pace = this.captures.get(threadId) ?? { inFlight: false, lastAt: -Infinity };
    if (pace.inFlight || now - pace.lastAt < BROWSER_CAPTURE_MIN_INTERVAL_MS) {
      throw new BrowserViewError("browser_capture_busy", "A screenshot was just taken; try again in a moment.", 429);
    }
    pace.inFlight = true;
    pace.lastAt = now;
    this.captures.set(threadId, pace);
    while (this.captures.size > MAX_SESSIONS) this.captures.delete(this.captures.keys().next().value!);
    let shot: { readonly data: string; readonly epoch: number };
    try {
      shot = await session.captureScreenshot(targetId, BROWSER_CAPTURE_TIMEOUT_MS);
    } catch (error) {
      const code = typeof (error as { code?: unknown }).code === "string" ? (error as { code: string }).code : "capture_failed";
      throw code === "browser_tab_gone" ? new BrowserViewError(code, "That tab is no longer in this conversation's group.", 404)
        : code === "capture_timeout" ? new BrowserViewError("browser_capture_timeout", "Chrome did not render the tab in time. A tab in the background or a minimized window may not render.", 504)
          : new BrowserViewError("browser_capture_failed", "Chrome could not capture that tab.", 502);
    } finally {
      pace.inFlight = false;
    }
    // Discard an answer from a reconnected extension or a tab that left the group meanwhile.
    if (this.extension?.generation !== extension.generation || session.epoch !== shot.epoch || !session.hasTarget(targetId)) {
      throw new BrowserViewError("browser_tab_gone", "That tab is no longer in this conversation's group.", 404);
    }
    if (shot.data.length > Math.ceil(BROWSER_CAPTURE_MAX_BYTES * 4 / 3) + 4 || !/^[A-Za-z0-9+/]*={0,2}$/u.test(shot.data)) {
      throw new BrowserViewError("browser_capture_failed", "Chrome returned an image that is too large.", 502);
    }
    const image = Buffer.from(shot.data, "base64");
    if (image.length === 0 || image.length > BROWSER_CAPTURE_MAX_BYTES || image[0] !== 0xff || image[1] !== 0xd8) {
      throw new BrowserViewError("browser_capture_failed", "Chrome did not return a JPEG image.", 502);
    }
    return image;
  }

  /** The connected extension and an open session that holds `targetId` now, or an explicit refusal. */
  private liveView(threadId: string, targetId: string): { readonly extension: NonNullable<BrowserRelay["extension"]>; readonly session: ConversationSession } {
    const extension = this.stopped ? undefined : this.extension;
    if (extension === undefined) throw new BrowserViewError("shared_browser_unavailable", "Shared Chrome is not connected.", 409);
    const session = this.sessions.get(threadId);
    if (session === undefined || !session.isOpen) {
      throw new BrowserViewError("browser_session_closed", "No agent has used this conversation's tab group since Chrome connected.", 409);
    }
    if (!session.hasTarget(targetId)) throw new BrowserViewError("browser_tab_gone", "That tab is no longer in this conversation's group.", 404);
    return { extension, session };
  }

  private settleFocusRequests(): void {
    for (const request of [...this.focusRequests.values()]) request.settle(undefined);
    this.probeRequest?.settle(undefined);
  }

  /** The ingress is stopping: drop agent sockets and every capability. */
  closeAgents(): void {
    for (const handoff of [...this.handoffs.values()]) handoff.settle("ended");
    for (const session of this.sessions.values()) session.closeAgents(BROWSER_CLOSE_STOPPING, "The console is stopping.");
    this.capabilities.clear();
  }

  stop(): void {
    if (this.stopped) return;
    this.settleFocusRequests();
    this.closeAgents();
    this.stopped = true;
    if (this.statusTimer !== undefined) clearTimeout(this.statusTimer);
    this.extension?.link.close(BROWSER_CLOSE_STOPPING, "The console is stopping.");
    this.extension = undefined;
    for (const session of this.sessions.values()) session.dispose();
    this.sessions.clear();
  }

  private sessionFor(threadId: string): ConversationSession {
    const existing = this.sessions.get(threadId);
    if (existing !== undefined) return existing;
    if (this.sessions.size >= MAX_SESSIONS) {
      for (const [id, session] of this.sessions) {
        if (session.agentCount > 0) continue;
        session.dispose();
        this.sessions.delete(id);
        if (this.sessions.size < MAX_SESSIONS) break;
      }
    }
    const session = new ConversationSession({
      threadId,
      group: () => this.options.group(threadId),
      onChange: () => this.changed(),
      ...(this.options.now === undefined ? {} : { now: this.options.now }),
    });
    this.sessions.set(threadId, session);
    const current = this.extension;
    if (current !== undefined) session.attachExtension({ send: (frame) => { if (this.extension === current) current.link.send(frame); } });
    return session;
  }

  /** The scope of a capability whose turn is still live; a stale one is revoked and refused. */
  private liveScope(capability: string): BrowserTurnScope {
    const entry = this.stopped ? undefined : this.capabilities.get(capability);
    if (entry === undefined) throw new WebConsoleError("shared_browser_revoked", "The turn that opened shared Chrome has ended.", 403);
    try {
      this.options.assertTurn(entry.scope);
      this.options.assertBound?.(entry.scope);
    } catch {
      this.revoke(capability);
      throw new WebConsoleError("shared_browser_revoked", "The turn that opened shared Chrome has ended.", 403);
    }
    return entry.scope;
  }

  private prune(): void {
    this.revalidate();
  }

  /** Coalesced: a burst of agent activity is one `browser.changed`. */
  private changed(): void {
    if (this.stopped || this.statusTimer !== undefined) return;
    this.statusTimer = setTimeout(() => {
      this.statusTimer = undefined;
      if (!this.stopped) this.options.onStatus(this.status());
    }, 50);
    this.statusTimer.unref?.();
  }
}

/** The host of a tab URL, or "" for anything without one (about:blank, data:, chrome:). */
export function hostOf(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.hostname : "";
  } catch {
    return "";
  }
}

function handoffFrame(handoff: PendingHandoff): RelayFrame {
  return {
    type: "handoff", session: handoff.threadId, handoffId: handoff.handoffId, reason: handoff.reason, expiresAt: handoff.expiresAt,
    ...(handoff.targetId === undefined ? {} : { targetId: handoff.targetId }),
  };
}
