import { randomBytes } from "node:crypto";
import type { AgentEntryScope } from "@mono-agent/channel-operator/client";
import type { BrowserRelay } from "./browser-relay/relay.js";
import type { WebAgentAccess, WebAgentAccessSlot } from "./contracts.js";
import { WebConsoleError } from "./errors.js";

/** What the agent may start itself: one browser, and desktop control. */
export type AgentEntryCapability = "browser" | "computer";

/**
 * Ephemeral eligibility of one owner message, bound to the agent process and
 * operator instance that were live when it was sent. Never persisted.
 */
export interface AgentEntryFence {
  readonly threadId: string;
  readonly sourceId: string;
  readonly instance: string;
  readonly generation: string;
  readonly browser?: true;
  /** Present only for a negotiated choice with Chrome connected at acceptance. */
  readonly chrome?: number;
  readonly computer?: true;
}

type Intent<S> = S extends AgentEntryScope ? Omit<S, "threadId" | "turnId" | "userMessageId"> : never;
export type AgentEntryIntent = Intent<AgentEntryScope>;

export const agentEntryRefused = () => new WebConsoleError("browser_turn_refused", "Browser dispatch unavailable.", 403);

/** Preparation (driver or browser start) must finish within this, or the start fails. */
const START_MS = 15_000;

type SlotState = "idle" | "starting" | "active" | "ended";
interface Slot { state: SlotState; deadline?: number; timer?: ReturnType<typeof setTimeout> }

/**
 * One owner turn's agent-started access, owned by the console. The agent's
 * host claims it once, then each capability goes `idle → starting → active`
 * exactly once; stop, loss, failure, an explicit Off or the turn ending is
 * final for that capability in this turn. Nothing here aborts the turn.
 */
export class AgentEntry {
  private state: "armed" | "sent" | "claimed" | "closed" = "armed";
  private readonly slots = new Map<AgentEntryCapability, Slot>();
  private intent: AgentEntryIntent;
  private mode?: "shared" | "isolated";
  private grant?: string;
  private browserEnd?: WebAgentAccess["browserEnd"];
  private projectionRevision = 0;
  /** Set by the first activation and kept until the turn ends, like the agent's own steering guard. */
  private entered = false;

  constructor(readonly fence: AgentEntryFence, readonly turnId: string, readonly userMessageId: string,
    private readonly onChange: () => void, private readonly nextRevision: () => number,
    private readonly relay?: BrowserRelay) {
    const { sourceId, instance, browser, computer } = fence;
    if (!browser && !computer) throw new TypeError("An agent entry needs a capability.");
    if (browser) this.slots.set("browser", { state: "idle" });
    if (computer) this.slots.set("computer", { state: "idle" });
    this.intent = { ...(browser && fence.chrome !== undefined ? { version: 2, browser: "choice" } as const
      : { version: 1 as const, ...(browser ? { browser: "isolated" as const } : {}) }), ...(computer ? { computer: true as const } : {}),
      sourceId, instance, entryId: randomBytes(32).toString("base64url") };
  }

  get closed(): boolean { return this.state === "closed"; }
  /**
   * Whether anything was started in this turn. Steering then queues for the
   * rest of the turn, even after a Stop or failure, matching the agent, which
   * keeps live input closed once access started.
   */
  get started(): boolean { return this.entered; }
  /** Whether any capability is starting or active right now. */
  private get visible(): boolean { return [...this.slots.values()].some(slot => slot.state === "starting" || slot.state === "active"); }

  /** The public hint for request metadata: never the entry ID. */
  hint() {
    return { schema: this.intent.version, ...(this.intent.browser ? { browser: this.intent.browser } : {}), ...(this.intent.computer ? { computer: true as const } : {}) };
  }

  send(): AgentEntryIntent {
    if (this.state !== "armed") throw agentEntryRefused();
    // A queued message or an upload may outlive its original Chrome connection.
    if (this.intent.version === 2 && !this.sameChrome()) this.intent = { ...this.intent, version: 1, browser: "isolated" };
    this.state = "sent";
    return { ...this.intent };
  }

  /** Live, unstored projection. Absent until something started. */
  projection(): WebAgentAccess | undefined {
    if (this.projectionRevision === 0) return undefined;
    const slot = (capability: AgentEntryCapability): WebAgentAccessSlot | undefined => {
      const state = this.slots.get(capability)?.state;
      return state === "starting" || state === "active" ? { state, origin: "agent" } : undefined;
    };
    const browser = slot("browser"), computer = slot("computer");
    return { turnId: this.turnId, revision: this.projectionRevision,
      ...(browser ? this.mode === "shared" ? { chrome: browser } : { browser } : {}),
      ...(this.browserEnd ? { browserEnd: this.browserEnd } : {}), ...(computer ? { computer } : {}) };
  }

  private sameChrome(): boolean {
    return this.fence.chrome !== undefined && this.relay?.connectionGeneration === this.fence.chrome;
  }

  revalidateChrome(): void {
    if (this.mode === "shared" && !this.sameChrome()) this.end("browser", "disconnected");
  }

  /** The relay checks eligibility at mint, and binding at every use of a grant. */
  sharedLive(bound: boolean): boolean {
    const slot = this.slots.get("browser");
    return this.state === "claimed" && this.mode === "shared" && this.sameChrome()
      && ((!bound && slot?.state === "starting" && performance.now() < slot.deadline!) || slot?.state === "active");
  }

  private checkScope(body: Record<string, unknown>, fields: number): void {
    const scope = { ...this.intent, threadId: this.fence.threadId, turnId: this.turnId, userMessageId: this.userMessageId };
    if (this.closed || Object.keys(body).length !== Object.keys(scope).length + fields
      || Object.entries(scope).some(([key, value]) => body[key] !== value)) throw agentEntryRefused();
  }

  /** Exactly one typed-tool grant, never a shell grant. No action before bind. */
  mint(body: Record<string, unknown>) {
    this.checkScope(body, 3);
    if (!this.relay || body.client !== "tool" || body.capability !== "browser" || body.mode !== "shared"
      || !this.sharedLive(false) || this.slots.get("browser")?.state !== "starting" || this.grant !== undefined) throw agentEntryRefused();
    const result = this.relay.mint({ threadId: this.fence.threadId, sourceId: this.fence.sourceId, turnId: this.turnId }, "tool",
      () => { if (this.grant) this.end("browser"); });
    if (result.status !== "connected") throw agentEntryRefused();
    this.grant = result.capability;
    return result;
  }

  /**
   * One host request. Every value must equal the original scope; `live` is
   * the console's current check for the capability (agent, generation, setup).
   */
  confirm(body: Record<string, unknown>, live: (capability: AgentEntryCapability) => boolean): Record<string, unknown> {
    const phase = body.phase;
    const claim = phase === "claim";
    const choice = !claim && body.capability === "browser" && this.intent.version === 2;
    this.checkScope(body, claim ? 1 : choice ? 3 : 2);
    if (typeof phase !== "string" || !["claim", "activate", "bind", "use", "abandon"].includes(phase)
      || (choice && body.mode !== "shared" && body.mode !== "isolated")) throw agentEntryRefused();
    if (claim) {
      if (this.state !== "sent") throw agentEntryRefused();
      this.state = "claimed";
      const { browser, computer, entryId } = this.intent;
      return { version: this.intent.version, status: "confirmed", phase, entryId, ...(browser ? { browser } : {}), ...(computer ? { computer } : {}) };
    }
    const capability = body.capability;
    const slot = capability === "browser" || capability === "computer" ? this.slots.get(capability) : undefined;
    if (this.state !== "claimed" || slot === undefined) throw agentEntryRefused();
    const cap = capability as AgentEntryCapability;
    const mode = choice && body.mode === "shared" ? "shared" : "isolated";
    if (choice && this.mode && mode !== this.mode) throw agentEntryRefused();
    if (phase === "abandon") {
      this.end(cap);
    } else {
      const expected: SlotState = phase === "activate" ? "idle" : phase === "bind" ? "starting" : "active";
      if (slot.state !== expected || !live(cap) || (expected === "starting" && performance.now() >= slot.deadline!)
        || (mode === "shared" && (!this.sameChrome() || (phase !== "activate" && (!this.grant || !this.relay?.hasGrant(this.grant)))))) {
        // A refused step ends that capability for the turn; it never restarts.
        if (slot.state !== "ended") this.end(cap);
        throw agentEntryRefused();
      }
      if (phase === "activate") {
        if (cap === "browser") this.mode = mode;
        slot.state = "starting";
        slot.deadline = performance.now() + START_MS;
        this.entered = true;
        slot.timer = setTimeout(() => this.end(cap), START_MS).unref();
        this.changed();
      } else if (phase === "bind") {
        slot.state = "active";
        clearTimeout(slot.timer);
        this.changed();
      }
    }
    return { version: this.intent.version, status: "confirmed", phase, entryId: this.intent.entryId, capability: cap, ...(choice ? { mode } : {}) };
  }

  /** The user's Stop or explicit Off. Returns whether something changed. */
  stop(capability: AgentEntryCapability): boolean {
    const slot = this.slots.get(capability);
    if (slot === undefined || slot.state === "ended") return false;
    this.end(capability, "stopped");
    return true;
  }

  /** An explicit Off sent meanwhile refuses a capability that has not started yet. */
  deny(capability: AgentEntryCapability): void {
    if (this.slots.get(capability)?.state === "idle") this.end(capability);
  }

  /** The agent, its process or the console changed: every capability ends. */
  invalidate(): void {
    for (const capability of this.slots.keys()) this.end(capability);
  }

  close(): void {
    const visible = this.visible;
    this.state = "closed";
    this.revoke();
    for (const slot of this.slots.values()) {
      clearTimeout(slot.timer);
      slot.state = "ended";
    }
    if (visible) this.changed();
  }

  private revoke(): void {
    if (!this.grant) return;
    const grant = this.grant;
    delete this.grant;
    this.relay?.revoke(grant);
  }

  private end(capability: AgentEntryCapability, reason: NonNullable<WebAgentAccess["browserEnd"]>["reason"] = "unavailable"): void {
    const slot = this.slots.get(capability);
    if (slot === undefined || slot.state === "ended") return;
    const visible = slot.state === "starting" || slot.state === "active";
    clearTimeout(slot.timer);
    slot.state = "ended";
    if (capability === "browser") {
      this.revoke();
      if (visible && this.mode) this.browserEnd = { mode: this.mode, reason };
    }
    if (visible) this.changed();
  }

  private changed(): void {
    this.projectionRevision = this.nextRevision();
    this.onChange();
  }
}
