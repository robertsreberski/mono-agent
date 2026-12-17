import type { WebConsoleTimeSegment } from "../../src/contracts";
import { CONSOLE_TIME_ADMISSION_WINDOW_MS, CONSOLE_TIME_IDLE_CAP_MS, CONSOLE_TIME_MAX_REQUEST_MS, CONSOLE_TIME_MAX_SEGMENTS } from "../../src/console-time";

/**
 * Estimated active console time, as a pure state machine.
 *
 * Time accrues only while the console is attentive (visible and focused) and
 * an actual user input happened within the idle cap; reading counts until
 * then. Programmatic events, streamed output and state refreshes never reset
 * the cap. Every timestamp is frozen on the server's clock when it is captured,
 * so a retried batch always names the same instants.
 *
 * Every entry point first checks for a suspension (sleep, frozen tab) or a
 * clock jump and closes the open stretch at the last moment it was observed
 * alive, before acting on the new event.
 */
export interface ConsoleTimeClock {
  /** Server-clock epoch milliseconds. */
  readonly server: () => number;
  /** Monotonic milliseconds (performance.now). */
  readonly mono: () => number;
}

export const RECORDER_LIMITS = {
  /** A tick gap longer than this is a suspension, not activity. */
  gapMs: 15_000,
  /** Server and monotonic clocks disagreeing by more than this is a jump. */
  jumpMs: 5_000,
  /** One stretch is split before the service's 15-minute segment bound. */
  maxSegmentMs: 10 * 60_000,
  maxPending: 2_000,
} as const;

interface Open { readonly start: number; readonly threadId: string | null }

export class ConsoleTimeRecorder {
  private epochValue: string | null = null;
  private attentive = false;
  private scope: string | null = null;
  private lastInput: number | null = null;
  private open: Open | null = null;
  private last: { server: number; mono: number } | null = null;
  private pending: WebConsoleTimeSegment[] = [];

  private readonly clock: ConsoleTimeClock;

  constructor(clock: ConsoleTimeClock) {
    this.clock = clock;
  }

  get epoch(): string | null { return this.epochValue; }
  get pendingCount(): number { return this.pending.length; }
  /** Anything to send: finished stretches or the one still open. */
  get hasActivity(): boolean { return this.epochValue !== null && (this.pending.length > 0 || this.open !== null); }

  /** Tracking on with this epoch, or null when off/paused. A new epoch discards everything buffered. */
  setEpoch(epoch: string | null): void {
    this.check();
    if (epoch === this.epochValue) return;
    this.epochValue = epoch;
    this.pending = [];
    this.open = null;
    this.lastInput = null;
  }

  setAttention(attentive: boolean): void {
    const now = this.check();
    if (!attentive) this.close(now);
    this.attentive = attentive;
  }

  /** The conversation on screen, or null for other console time. */
  setScope(threadId: string | null): void {
    const now = this.check();
    if (threadId === this.scope) return;
    const resume = this.open !== null;
    this.close(now);
    this.scope = threadId;
    if (resume) this.open = { start: now, threadId };
  }

  /** A trusted user input: click, key, wheel or touch. */
  input(): void {
    const now = this.check();
    if (this.epochValue === null || !this.attentive) return;
    this.lastInput = now;
    if (this.open === null) this.open = { start: now, threadId: this.scope };
  }

  tick(): void {
    this.check();
  }

  /**
   * Finished stretches for one request (bounded like the service), closing and
   * reopening the current one so a long session is sent in pieces.
   */
  take(): { readonly epoch: string; readonly segments: WebConsoleTimeSegment[] } | null {
    const now = this.check();
    if (this.open !== null) {
      const threadId = this.open.threadId;
      this.close(now);
      if (this.active(now)) this.open = { start: now, threadId };
    }
    if (this.epochValue === null || this.pending.length === 0) return null;
    const segments: WebConsoleTimeSegment[] = [];
    let total = 0;
    while (this.pending.length > 0 && segments.length < CONSOLE_TIME_MAX_SEGMENTS) {
      const next = this.pending[0]!;
      if (total + next.end - next.start > CONSOLE_TIME_MAX_REQUEST_MS) break;
      total += next.end - next.start;
      segments.push(this.pending.shift()!);
    }
    return { epoch: this.epochValue, segments };
  }

  /** Put an unconfirmed batch back in front, unless tracking changed meanwhile. */
  requeue(epoch: string, segments: readonly WebConsoleTimeSegment[]): void {
    if (epoch !== this.epochValue) return;
    this.pending.unshift(...segments);
    this.bound(this.clock.server());
  }

  private active(now: number): boolean {
    return this.epochValue !== null && this.attentive && this.lastInput !== null && now < this.lastInput + CONSOLE_TIME_IDLE_CAP_MS;
  }

  private check(): number {
    const server = this.clock.server();
    const mono = this.clock.mono();
    const last = this.last;
    this.last = { server, mono };
    if (last !== null && this.open !== null) {
      const suspended = mono - last.mono > RECORDER_LIMITS.gapMs;
      const jumped = Math.abs((server - last.server) - (mono - last.mono)) > RECORDER_LIMITS.jumpMs;
      if (suspended || jumped) {
        // Close where we last knew the page was alive; require new input to resume.
        this.close(Math.min(last.server, this.idleEnd(last.server)));
        this.lastInput = null;
        return server;
      }
    }
    if (this.open !== null) {
      const idleEnd = this.idleEnd(server);
      if (server >= idleEnd) {
        this.close(idleEnd);
      } else if (server - this.open.start >= RECORDER_LIMITS.maxSegmentMs) {
        const threadId = this.open.threadId;
        this.close(server);
        this.open = { start: server, threadId };
      }
    }
    return server;
  }

  private idleEnd(fallback: number): number {
    return this.lastInput === null ? fallback : this.lastInput + CONSOLE_TIME_IDLE_CAP_MS;
  }

  private close(at: number): void {
    const open = this.open;
    this.open = null;
    if (open === null) return;
    const end = Math.min(at, this.idleEnd(at));
    if (end > open.start) {
      this.pending.push({ start: Math.round(open.start), end: Math.round(end), ...(open.threadId === null ? {} : { threadId: open.threadId }) });
      this.bound(end);
    }
  }

  private bound(now: number): void {
    const oldest = now - CONSOLE_TIME_ADMISSION_WINDOW_MS;
    this.pending = this.pending.filter(segment => segment.end > oldest);
    if (this.pending.length > RECORDER_LIMITS.maxPending) this.pending.splice(0, this.pending.length - RECORDER_LIMITS.maxPending);
  }
}
