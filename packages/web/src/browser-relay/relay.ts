import { randomBytes } from "node:crypto";

import type { WebBrowserStatus } from "../contracts.js";
import { WebConsoleError } from "../errors.js";
import { ConversationSession, type AgentHandle, type AgentLink, type SharedBrowserTab } from "./conversation-session.js";
import { BROWSER_RELAY_PROTOCOL, type BrowserGroupColor, type BrowserHandoffOutcome, type ExtensionFrame, type RelayFrame } from "./protocol.js";

/** The live web turn a shared-browser capability is bound to. */
export interface BrowserTurnScope {
  readonly sourceId: string;
  readonly threadId: string;
  readonly turnId: string;
}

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
  readonly group: (threadId: string) => { readonly title: string; readonly color?: BrowserGroupColor };
  readonly onStatus: (status: WebBrowserStatus) => void;
  readonly now?: () => number;
}

/** What the agent's BrowserStatus tool reports about its conversation's group. */
export interface SharedBrowserDescription {
  readonly connected: boolean;
  readonly group: { readonly title: string };
  readonly tabs: readonly SharedBrowserTab[];
  readonly driver: "agent" | "user" | "idle";
  readonly handoff: { readonly handoffId: string; readonly reason: string; readonly expiresAt: string } | null;
}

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
  private readonly capabilities = new Map<string, { readonly scope: BrowserTurnScope; readonly links: Set<AgentLink> }>();
  private extension: { readonly link: ExtensionLink; readonly version: string; readonly connectedAt: string } | undefined;
  private readonly handoffs = new Map<string, PendingHandoff>();
  private statusTimer: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;
  private seen = false;
  /** Archived or deleted conversations the extension has not heard about yet (D2). */
  private readonly endedUnsent = new Map<string, "archived" | "deleted">();
  /** Conversations already reported ended, so repeated thread events send nothing. */
  private readonly endedSent = new Set<string>();

  constructor(options: BrowserRelayOptions) {
    this.options = options;
  }

  get extensionConnected(): boolean { return this.extension !== undefined; }
  /** The extension has connected at least once since the console started. */
  get extensionSeen(): boolean { return this.seen; }

  /** A newer extension connection replaces the current one (a restarted service worker). */
  attachExtension(link: ExtensionLink, version: string): ExtensionHandle {
    if (this.stopped) {
      link.close(BROWSER_CLOSE_STOPPING, "The console is stopping.");
      return { receive: () => undefined, closed: () => undefined };
    }
    const previous = this.extension;
    const current = { link, version, connectedAt: new Date(this.options.now?.() ?? Date.now()).toISOString() };
    this.extension = current;
    this.seen = true;
    if (previous !== undefined) {
      for (const session of this.sessions.values()) session.extensionLost();
      previous.link.close(BROWSER_CLOSE_REPLACED, "Replaced by a newer mono-agent for Chrome connection.");
    }
    link.send({ type: "welcome", protocol: BROWSER_RELAY_PROTOCOL, heartbeatMs: 20_000 });
    const port = { send: (frame: RelayFrame) => { if (this.extension === current) link.send(frame); } };
    for (const session of this.sessions.values()) session.attachExtension(port);
    // A restarted service worker restores the banners of requests still waiting.
    for (const handoff of this.handoffs.values()) port.send(handoffFrame(handoff));
    for (const [threadId, reason] of this.endedUnsent) {
      port.send({ type: "session.ended", session: threadId, reason });
      this.endedSent.add(threadId);
    }
    this.endedUnsent.clear();
    this.changed();
    let closed = false;
    return {
      receive: (frame) => {
        if (closed || this.extension !== current) return;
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
        this.sessions.get(frame.session)?.fromExtension(frame);
      },
      closed: () => {
        if (closed) return;
        closed = true;
        if (this.extension !== current) return;
        this.extension = undefined;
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
  mint(scope: BrowserTurnScope): BrowserCapabilityResult {
    this.options.assertTurn(scope);
    this.prune();
    if (this.extension === undefined) return { status: "unavailable", reason: "extension_not_connected" };
    const group = { title: this.options.group(scope.threadId).title };
    for (const [capability, entry] of this.capabilities) {
      if (entry.scope.sourceId === scope.sourceId && entry.scope.threadId === scope.threadId && entry.scope.turnId === scope.turnId) {
        return { status: "connected", capability, group };
      }
    }
    if (this.capabilities.size >= MAX_CAPABILITIES) throw new WebConsoleError("shared_browser_busy", "Too many active shared Chrome capabilities.", 409);
    const capability = randomBytes(32).toString("base64url");
    this.capabilities.set(capability, { scope: { sourceId: scope.sourceId, threadId: scope.threadId, turnId: scope.turnId }, links: new Set() });
    return { status: "connected", capability, group };
  }

  /** Revoking also disconnects every agent socket opened with the capability and ends its handoff. Unknown capabilities are a no-op. */
  revoke(capability: string): void {
    const entry = this.capabilities.get(capability);
    if (entry === undefined) return;
    this.capabilities.delete(capability);
    for (const handoff of [...this.handoffs.values()]) if (handoff.capability === capability) handoff.settle("ended");
    if (entry.links.size > 0) this.sessions.get(entry.scope.threadId)?.closeAgents(BROWSER_CLOSE_REVOKED, "The turn that opened shared Chrome has ended.", entry.links);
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
    const extension = this.extension;
    if (extension === undefined) {
      this.endedUnsent.set(threadId, reason);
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
    this.endedUnsent.delete(threadId);
  }

  /** Whether an upgrade presenting this capability may proceed; a stale one is revoked on the spot. */
  acceptsCapability(capability: string): boolean {
    if (this.stopped) return false;
    const entry = this.capabilities.get(capability);
    if (entry === undefined) return false;
    try {
      this.options.assertTurn(entry.scope);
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
    } catch {
      this.revoke(capability);
      return undefined;
    }
    const session = this.sessionFor(entry.scope.threadId);
    entry.links.add(link);
    const handle = session.addAgent(link);
    // Refused at the session's connection limit (and already closed).
    if (handle.closed) entry.links.delete(link);
    return {
      receive: (message) => handle.receive(message),
      close: () => {
        entry.links.delete(link);
        handle.close();
      },
      get closed() { return handle.closed; },
    };
  }

  /** The capability's conversation group, for the agent's BrowserStatus tool. */
  async describe(capability: string): Promise<SharedBrowserDescription> {
    const scope = this.liveScope(capability);
    const session = this.sessions.get(scope.threadId);
    const handoff = [...this.handoffs.values()].find((item) => item.threadId === scope.threadId);
    return {
      connected: this.extension !== undefined,
      group: { title: this.options.group(scope.threadId).title },
      tabs: session === undefined ? [] : await session.describeTabs(),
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

  status(): WebBrowserStatus {
    const extension = this.extension;
    return {
      connected: extension !== undefined,
      extension: extension === undefined ? null : { version: extension.version, protocol: BROWSER_RELAY_PROTOCOL, connectedAt: extension.connectedAt },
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
    };
  }

  /** The ingress is stopping: drop agent sockets and every capability. */
  closeAgents(): void {
    for (const handoff of [...this.handoffs.values()]) handoff.settle("ended");
    for (const session of this.sessions.values()) session.closeAgents(BROWSER_CLOSE_STOPPING, "The console is stopping.");
    this.capabilities.clear();
  }

  stop(): void {
    if (this.stopped) return;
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

function handoffFrame(handoff: PendingHandoff): RelayFrame {
  return {
    type: "handoff", session: handoff.threadId, handoffId: handoff.handoffId, reason: handoff.reason, expiresAt: handoff.expiresAt,
    ...(handoff.targetId === undefined ? {} : { targetId: handoff.targetId }),
  };
}
