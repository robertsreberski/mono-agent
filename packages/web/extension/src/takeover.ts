import { AGENT_INPUT_GRACE_MS, TAKEOVER_IDLE_MS, TAKEOVER_REPEAT_MS } from "./shared.js";

/**
 * D4 take-over detection for the tabs in conversation groups.
 *
 * Input that CDP synthesizes is `isTrusted` like the user's, so the page
 * cannot tell them apart. The worker can: it marks a window around every
 * agent `Input.*` command it runs on a tab (from just before the command until
 * a short grace after its answer). Trusted input the page reports outside such
 * a window is the user's, and the relay is told the user is driving that tab
 * (repeated while input continues). The take-over ends when the user hands
 * the tab back or after 30 s without input.
 */
export interface TakeoverOptions {
  readonly now: () => number;
  /** Tell the relay (`takeover` frame). */
  readonly announce: (tabId: number, active: boolean) => void;
  /** The tab's driving state changed (overlay refresh). */
  readonly changed: (tabId: number) => void;
}

interface AgentInput {
  inFlight: number;
  until: number;
  expiry?: ReturnType<typeof setTimeout>;
}

interface UserDriving {
  lastInput: number;
  lastAnnounced: number;
  timer: ReturnType<typeof setTimeout> | undefined;
}

export class TakeoverTracker {
  private readonly agentInput = new Map<number, AgentInput>();
  private readonly driving = new Map<number, UserDriving>();
  /** Each tab's latest take-over, numbered across all tabs (never reused). */
  private readonly takeovers = new Map<number, number>();
  private takeoverCount = 0;

  constructor(private readonly options: TakeoverOptions) {}

  /** An agent `Input.*` command is about to run on the tab. */
  agentInputStarted(tabId: number): void {
    const entry = this.agentInput.get(tabId) ?? { inFlight: 0, until: 0 };
    clearTimeout(entry.expiry);
    entry.inFlight += 1;
    this.agentInput.set(tabId, entry);
  }

  /** That command answered; its trailing events may still arrive for a moment. */
  agentInputFinished(tabId: number): void {
    const entry = this.agentInput.get(tabId);
    if (entry === undefined) return;
    entry.inFlight = Math.max(0, entry.inFlight - 1);
    entry.until = this.options.now() + AGENT_INPUT_GRACE_MS;
    if (!entry.inFlight) entry.expiry = setTimeout(() => this.agentInput.delete(tabId), AGENT_INPUT_GRACE_MS);
  }

  /** Whether input on the tab right now belongs to the agent. */
  agentWindowOpen(tabId: number): boolean {
    const entry = this.agentInput.get(tabId);
    return entry !== undefined && (entry.inFlight > 0 || this.options.now() < entry.until);
  }

  isUserDriving(tabId: number): boolean {
    return this.driving.has(tabId);
  }

  /**
   * The tab's latest take-over (0 before any): it changes whenever the user
   * starts driving the tab or presses "Take over", and never goes back, so an
   * agent command accepted before it can tell that the user stepped in
   * meanwhile even after they handed the tab back.
   */
  userEpoch(tabId: number): number {
    return this.takeovers.get(tabId) ?? 0;
  }

  /**
   * The page saw trusted input. Returns whether it counted as the user
   * driving (it does not inside an agent input window).
   */
  userInput(tabId: number): boolean {
    if (this.agentWindowOpen(tabId)) return false;
    this.drive(tabId, false);
    return true;
  }

  /** The user pressed "Take over" or "Hand back" in the page. */
  explicit(tabId: number, active: boolean): void {
    if (active) {
      this.drive(tabId, true);
      return;
    }
    if (this.release(tabId)) this.options.announce(tabId, false);
  }

  /** The tab left its group or closed: forget it without telling the relay. */
  forget(tabId: number): void {
    // A group change or relay disconnect cannot retract dispatched input.
    // Let its window run through the last answer and trailing grace.
    this.release(tabId);
  }

  private drive(tabId: number, force: boolean): void {
    const now = this.options.now();
    const existing = this.driving.get(tabId);
    const entry = existing ?? { lastInput: now, lastAnnounced: -Infinity, timer: undefined };
    if (existing === undefined || force) this.takeovers.set(tabId, ++this.takeoverCount);
    entry.lastInput = now;
    if (force || now - entry.lastAnnounced >= TAKEOVER_REPEAT_MS) {
      entry.lastAnnounced = now;
      this.options.announce(tabId, true);
    }
    if (entry.timer !== undefined) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      if (this.release(tabId)) this.options.announce(tabId, false);
    }, TAKEOVER_IDLE_MS);
    this.driving.set(tabId, entry);
    if (existing === undefined) this.options.changed(tabId);
  }

  private release(tabId: number): boolean {
    const entry = this.driving.get(tabId);
    if (entry === undefined) return false;
    if (entry.timer !== undefined) clearTimeout(entry.timer);
    this.driving.delete(tabId);
    this.options.changed(tabId);
    return true;
  }
}
