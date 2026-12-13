import { randomBytes } from "node:crypto";
import type { AgentEntryScope } from "@mono-agent/channel-operator/client";
import type { WebAgentAccess, WebAgentAccessSlot } from "./contracts.js";
import { WebConsoleError } from "./errors.js";

/** What the agent may start itself: only the isolated browser, and desktop control. */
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
  readonly computer?: true;
}

export type AgentEntryIntent = Pick<AgentEntryScope, "version" | "browser" | "computer" | "sourceId" | "instance" | "entryId">;

export const agentEntryRefused = () => new WebConsoleError("browser_turn_refused", "Browser dispatch unavailable.", 403);

/** Preparation (driver or browser start) must finish within this, or the start fails. */
const START_MS = 15_000;

type SlotState = "idle" | "starting" | "active" | "ended";
interface Slot { state: SlotState; timer?: ReturnType<typeof setTimeout> }

/**
 * One owner turn's agent-started access, owned by the console. The agent's
 * host claims it once, then each capability goes `idle → starting → active`
 * exactly once; stop, loss, failure, an explicit Off or the turn ending is
 * final for that capability in this turn. Nothing here aborts the turn.
 */
export class AgentEntry {
  private state: "armed" | "sent" | "claimed" | "closed" = "armed";
  private readonly slots = new Map<AgentEntryCapability, Slot>();
  private readonly intent: AgentEntryIntent;
  private projectionRevision = 0;
  /** Set by the first activation and kept until the turn ends, like the agent's own steering guard. */
  private entered = false;

  constructor(readonly fence: AgentEntryFence, readonly turnId: string, readonly userMessageId: string,
    private readonly onChange: () => void, private readonly nextRevision: () => number) {
    const { sourceId, instance, browser, computer } = fence;
    if (!browser && !computer) throw new TypeError("An agent entry needs a capability.");
    if (browser) this.slots.set("browser", { state: "idle" });
    if (computer) this.slots.set("computer", { state: "idle" });
    this.intent = { version: 1, ...(browser ? { browser: "isolated" as const } : {}), ...(computer ? { computer: true as const } : {}),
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
  hint(): { readonly schema: 1; readonly browser?: "isolated"; readonly computer?: true } {
    return { schema: 1, ...(this.intent.browser ? { browser: this.intent.browser } : {}), ...(this.intent.computer ? { computer: true as const } : {}) };
  }

  send(): AgentEntryIntent {
    if (this.state !== "armed") throw agentEntryRefused();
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
    return { turnId: this.turnId, revision: this.projectionRevision, ...(browser ? { browser } : {}), ...(computer ? { computer } : {}) };
  }

  /**
   * One host request. Every value must equal the original scope; `live` is
   * the console's current check for the capability (agent, generation, setup).
   */
  confirm(body: Record<string, unknown>, live: (capability: AgentEntryCapability) => boolean): Record<string, unknown> {
    const phase = body.phase;
    const claim = phase === "claim";
    const scope: Record<string, unknown> = { ...this.intent, threadId: this.fence.threadId, turnId: this.turnId, userMessageId: this.userMessageId };
    if (typeof phase !== "string" || !["claim", "activate", "bind", "use", "abandon"].includes(phase) || this.state === "closed"
      || Object.keys(body).length !== Object.keys(scope).length + (claim ? 1 : 2)
      || Object.entries(scope).some(([key, value]) => body[key] !== value)) throw agentEntryRefused();
    if (claim) {
      if (this.state !== "sent") throw agentEntryRefused();
      this.state = "claimed";
      const { browser, computer, entryId } = this.intent;
      return { version: 1, status: "confirmed", phase, entryId, ...(browser ? { browser } : {}), ...(computer ? { computer } : {}) };
    }
    const capability = body.capability;
    const slot = capability === "browser" || capability === "computer" ? this.slots.get(capability) : undefined;
    if (this.state !== "claimed" || slot === undefined) throw agentEntryRefused();
    const cap = capability as AgentEntryCapability;
    if (phase === "abandon") {
      this.end(cap);
    } else {
      const expected: SlotState = phase === "activate" ? "idle" : phase === "bind" ? "starting" : "active";
      if (slot.state !== expected || !live(cap)) {
        // A refused step ends that capability for the turn; it never restarts.
        if (slot.state !== "ended") this.end(cap);
        throw agentEntryRefused();
      }
      if (phase === "activate") {
        slot.state = "starting";
        this.entered = true;
        slot.timer = setTimeout(() => this.end(cap), START_MS).unref();
        this.changed();
      } else if (phase === "bind") {
        slot.state = "active";
        clearTimeout(slot.timer);
        this.changed();
      }
    }
    return { version: 1, status: "confirmed", phase, entryId: this.intent.entryId, capability: cap };
  }

  /** The user's Stop or explicit Off. Returns whether something changed. */
  stop(capability: AgentEntryCapability): boolean {
    const slot = this.slots.get(capability);
    if (slot === undefined || slot.state === "ended") return false;
    this.end(capability);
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
    for (const slot of this.slots.values()) {
      clearTimeout(slot.timer);
      slot.state = "ended";
    }
    if (visible) this.changed();
  }

  private end(capability: AgentEntryCapability): void {
    const slot = this.slots.get(capability);
    if (slot === undefined || slot.state === "ended") return;
    const visible = slot.state === "starting" || slot.state === "active";
    clearTimeout(slot.timer);
    slot.state = "ended";
    if (visible) this.changed();
  }

  private changed(): void {
    this.projectionRevision = this.nextRevision();
    this.onChange();
  }
}
