import { randomBytes } from "node:crypto";

import type { WebBrowserStatus } from "../contracts.js";
import { WebConsoleError } from "../errors.js";
import { ConversationSession, type AgentHandle, type AgentLink } from "./conversation-session.js";
import { BROWSER_RELAY_PROTOCOL, type BrowserGroupColor, type ExtensionFrame, type RelayFrame } from "./protocol.js";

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

const MAX_CAPABILITIES = 256;
const MAX_SESSIONS = 64;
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
  private statusTimer: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;

  constructor(options: BrowserRelayOptions) {
    this.options = options;
  }

  get extensionConnected(): boolean { return this.extension !== undefined; }

  /** A newer extension connection replaces the current one (a restarted service worker). */
  attachExtension(link: ExtensionLink, version: string): ExtensionHandle {
    if (this.stopped) {
      link.close(BROWSER_CLOSE_STOPPING, "The console is stopping.");
      return { receive: () => undefined, closed: () => undefined };
    }
    const previous = this.extension;
    const current = { link, version, connectedAt: new Date(this.options.now?.() ?? Date.now()).toISOString() };
    this.extension = current;
    if (previous !== undefined) {
      for (const session of this.sessions.values()) session.extensionLost();
      previous.link.close(BROWSER_CLOSE_REPLACED, "Replaced by a newer mono-agent for Chrome connection.");
    }
    link.send({ type: "welcome", protocol: BROWSER_RELAY_PROTOCOL, heartbeatMs: 20_000 });
    const port = { send: (frame: RelayFrame) => { if (this.extension === current) link.send(frame); } };
    for (const session of this.sessions.values()) session.attachExtension(port);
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

  /** Revoking also disconnects every agent socket opened with the capability. Unknown capabilities are a no-op. */
  revoke(capability: string): void {
    const entry = this.capabilities.get(capability);
    if (entry === undefined) return;
    this.capabilities.delete(capability);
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
    };
  }

  /** The ingress is stopping: drop agent sockets and every capability. */
  closeAgents(): void {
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
