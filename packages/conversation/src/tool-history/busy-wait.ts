import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";

/**
 * Poll schedule for a contended SQLite lock. It mirrors SQLite's own default
 * busy handler so a lock released early is still noticed within milliseconds.
 */
export const TOOL_HISTORY_BUSY_RETRY_DELAYS_MS: readonly number[] = [1, 2, 5, 10, 15, 20, 25, 25, 25, 50, 50, 100];

function retryDelay(attempt: number): number {
  return TOOL_HISTORY_BUSY_RETRY_DELAYS_MS[Math.min(attempt, TOOL_HISTORY_BUSY_RETRY_DELAYS_MS.length - 1)] ?? 100;
}

/** Clock seam for the synchronous wall-clock busy wait. */
export interface ToolHistoryBusyWaitClock {
  now(): number;
  sleep(milliseconds: number): void;
}

const sleepCell = new Int32Array(new SharedArrayBuffer(4));
const systemClock: ToolHistoryBusyWaitClock = {
  now: () => performance.now(),
  sleep: (milliseconds) => {
    Atomics.wait(sleepCell, 0, 0, milliseconds);
  },
};

/**
 * Retries a synchronous SQLite lock acquisition on a wall-clock budget. The
 * first attempt always runs. By default the writer can make one final attempt
 * after the last sleep; `strictDeadline` disallows starting a retry at or after
 * the deadline. Neither mode interrupts an attempt already in progress.
 *
 * SQLite's built-in `busy_timeout` stops after the sum of the sleeps it
 * requested, not after elapsed time. On darwin, background and utility QoS let
 * the kernel coalesce each short sleep by tens of milliseconds, so a 200 ms
 * SQLite timeout was measured at 1-2 s of wall time. Run the statement with
 * SQLite's timeout disabled and check a real clock between attempts instead:
 * timer slack can delay at most the final attempt by one sleep, never multiply
 * the whole wait.
 */
export function runWithinToolHistoryBusyDeadline<T>(
  operation: () => T,
  timeoutMs: number,
  clock: ToolHistoryBusyWaitClock = systemClock,
  { strictDeadline = false }: { readonly strictDeadline?: boolean } = {},
): T {
  const deadline = clock.now() + timeoutMs;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return operation();
    } catch (error) {
      if (!isToolHistorySqliteBusy(error)) throw error;
      const remainingMs = deadline - clock.now();
      if (remainingMs <= 0) throw error;
      clock.sleep(Math.min(retryDelay(attempt), remainingMs));
      if (strictDeadline && clock.now() >= deadline) throw error;
    }
  }
}

/** True for node:sqlite `SQLITE_BUSY`/`SQLITE_LOCKED` failures. */
export function isToolHistorySqliteBusy(error: unknown): boolean {
  const { code, errcode } = (error ?? {}) as { code?: unknown; errcode?: unknown };
  if (code !== "ERR_SQLITE_ERROR" || typeof errcode !== "number" || !Number.isInteger(errcode)) return false;
  // Extended SQLite result codes preserve the primary code in the low byte.
  const primary = errcode & 0xff;
  return primary === 5 /* SQLITE_BUSY */ || primary === 6 /* SQLITE_LOCKED */;
}

// Reader callbacks are synchronous: the active deadline is scoped to this
// stack only, never across an await or on the public reader instance.
let activeReadDeadline: number | undefined;
export function hasToolHistoryReadWindow(): boolean { return activeReadDeadline !== undefined; }
export class ToolHistoryReadDeadlineError extends Error {
  constructor() { super("Tool-history read window elapsed."); }
}
export function toolHistoryReadConnectionTimeout(): number {
  if (activeReadDeadline === undefined) return 250;
  if (performance.now() >= activeReadDeadline) throw new ToolHistoryReadDeadlineError();
  return 0;
}

type ReadWindowOptions = { readonly window?: "history" | "upkeep"; readonly signal?: AbortSignal };
export function toolHistoryReadDeadline(window: ReadWindowOptions["window"] = "history"): number {
  return performance.now() + (window === "upkeep" ? 10_000 : 5_000);
}

/**
 * Retry a complete read (a fresh connection per attempt), never a mutation.
 * The History read window is 5 s; upkeep preparation uses its existing 10 s
 * ceiling. The window and abort signal gate attempts, not an already running
 * synchronous SQLite call. Backoff yields to the host without sleeping it.
 */
export function retryToolHistoryRead<T>(read: () => T, options?: ReadWindowOptions): Promise<T> {
  return retryToolHistoryReadWithinDeadline(() => read(), toolHistoryReadDeadline(options?.window), options?.signal, value => value);
}

/** A compound read can use its current in-budget source if another retry cannot fit. */
export async function retryToolHistoryReadWithinDeadline<T, R>(
  read: (canRetry: () => boolean) => T,
  deadline: number,
  signal: AbortSignal | undefined,
  consume: (value: T) => R,
): Promise<R> {
  signal?.throwIfAborted();
  if (performance.now() >= deadline) throw new ToolHistoryReadDeadlineError();
  for (let attempt = 0; ; attempt += 1) {
    const delay = retryDelay(attempt);
    let value: T;
    try {
      const previous = activeReadDeadline;
      activeReadDeadline = Math.min(previous ?? deadline, deadline);
      try { value = read(() => performance.now() + delay < deadline && !signal?.aborted); }
      finally { activeReadDeadline = previous; }
    }
    catch (error) {
      const remaining = deadline - performance.now();
      if (!isToolHistorySqliteBusy(error) || remaining <= 0 || signal?.aborted) throw error;
      try { await sleep(Math.min(delay, remaining), undefined, { signal }); }
      catch (waitError) { throw signal?.aborted ? error : waitError; }
      if (signal?.aborted || performance.now() >= deadline) throw error;
      continue;
    }
    // Consume on the validating stack, but outside the SQLite scope and retry catch.
    return consume(value);
  }
}

/** A proof wait shares the consuming read's existing budget. The owning
 * callback also receives that deadline and cannot start SQLite after it. */
export async function awaitToolHistoryReadDeadline(work: () => Promise<void>, deadline: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const remaining = deadline - performance.now();
  if (remaining <= 0) throw new ToolHistoryReadDeadlineError();
  const timer = new AbortController();
  try {
    await Promise.race([work(), sleep(Math.ceil(remaining), undefined, { signal: AbortSignal.any([signal, timer.signal]) })
      .then(() => { throw new ToolHistoryReadDeadlineError(); })]);
  } finally { timer.abort(); }
}
