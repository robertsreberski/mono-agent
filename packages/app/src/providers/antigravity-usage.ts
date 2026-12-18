import { createHash } from "node:crypto";
import {
  PROVIDER_USAGE_ERRORS, PROVIDER_USAGE_LABELS,
  type ProviderUsage, type ProviderUsageErrorCode, type ProviderUsageWindow,
} from "@mono-agent/contracts";
import type { MonoAgentConfig } from "@mono-agent/config";
import {
  readAntigravityUsage, resolveExecutable,
  type AntigravityDiscoverySandbox, type AntigravityUsageRead,
} from "../subagents/antigravity-cli.js";
import { PROVIDER_USAGE_CACHE_MS } from "./provider-usage.js";
import { zonedTimestamp } from "./provider-usage-mappers.js";

const HOUR = 3_600_000;
const MAX_ITEMS = 32;
/** Exact model-group names from `agy usage --json`; anything else is skipped, never guessed. */
const GROUPS: ReadonlyMap<string, "gemini" | "claude-gpt"> = new Map([["gemini models", "gemini"], ["claude and gpt models", "claude-gpt"]]);
const WINDOWS = {
  "gemini-5h": { label: "Gemini · 5h", periodMs: 5 * HOUR },
  "gemini-weekly": { label: "Gemini · Weekly", periodMs: 7 * 24 * HOUR },
  "claude-gpt-5h": { label: "Claude & GPT · 5h", periodMs: 5 * HOUR },
  "claude-gpt-weekly": { label: "Claude & GPT · Weekly", periodMs: 7 * 24 * HOUR },
} as const satisfies Partial<Record<ProviderUsageWindow["kind"], { label: ProviderUsageWindow["label"]; periodMs: number }>>;
type Kind = keyof typeof WINDOWS;
const ORDER = Object.keys(WINDOWS) as Kind[];
/** Below the console's 15 s usage request deadline, with margin for the rest of the snapshot. */
export const ANTIGRAVITY_USAGE_DEADLINE_MS = 10_000;

export class AntigravityUsageFailure extends Error {
  constructor(readonly code: ProviderUsageErrorCode) { super(PROVIDER_USAGE_ERRORS[code]); }
}
const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const list = (value: unknown): readonly unknown[] => {
  if (!Array.isArray(value) || value.length > MAX_ITEMS) throw new AntigravityUsageFailure("invalid_response");
  return value;
};

/**
 * Structured quota buckets only; the `response` text table is never read.
 * Known group and window, a finite remaining fraction in [0, 1] and an
 * optional valid reset. Zero such buckets, or an ambiguous repeat, is invalid.
 */
export function parseAntigravityUsage(stdout: string): ProviderUsageWindow[] {
  let body: unknown;
  try { body = JSON.parse(stdout); } catch { throw new AntigravityUsageFailure("invalid_response"); }
  const root = object(body);
  if (root === undefined) throw new AntigravityUsageFailure("invalid_response");
  // The CLI reported its own failure (for example signed out): unavailable, not malformed.
  if (root.status !== "SUCCESS") throw new AntigravityUsageFailure("unavailable");
  const command = object(root.command);
  const data = object(command?.data);
  if (command?.name !== "usage" || data === undefined) throw new AntigravityUsageFailure("invalid_response");
  const found = new Map<Kind, ProviderUsageWindow>();
  for (const rawGroup of list(data.groups)) {
    const group = object(rawGroup);
    const prefix = typeof group?.name === "string" && group.name.length <= 64 ? GROUPS.get(group.name.trim().toLowerCase()) : undefined;
    if (prefix === undefined) continue;
    for (const rawBucket of list(group!.buckets)) {
      const bucket = object(rawBucket);
      const window = bucket?.window === "5h" || bucket?.window === "weekly" ? bucket.window : undefined;
      const remaining = bucket?.remaining_fraction;
      if (window === undefined || typeof remaining !== "number" || !Number.isFinite(remaining) || remaining < 0 || remaining > 1) continue;
      const reset = bucket!.reset_time;
      // Only an explicitly zoned timestamp on a real calendar day; anything else skips the bucket.
      const resetsAt = reset === undefined ? undefined : zonedTimestamp(reset, 9);
      if (reset !== undefined && resetsAt === undefined) continue;
      const kind: Kind = `${prefix}-${window}`;
      if (found.has(kind)) throw new AntigravityUsageFailure("invalid_response");
      found.set(kind, { kind, ...WINDOWS[kind], usedPercent: Math.round((1 - remaining) * 100), ...(resetsAt === undefined ? {} : { resetsAt }) });
    }
  }
  if (found.size === 0) throw new AntigravityUsageFailure("invalid_response");
  return ORDER.flatMap((kind) => found.get(kind) ?? []);
}

function failureFor(read: Extract<AntigravityUsageRead, { status: "unavailable" }>): ProviderUsageErrorCode {
  return read.reason === "timeout" ? "timeout" : read.reason === "oversized" ? "invalid_response" : "unavailable";
}

/** One agent configuration's read target. The sandbox is resolved again on every CLI run. */
export interface AntigravityUsageTarget {
  readonly config: MonoAgentConfig;
  readonly env: NodeJS.ProcessEnv;
  readonly sandbox: () => AntigravityDiscoverySandbox | Promise<AntigravityDiscoverySandbox>;
}
interface Entry { readonly key: string; value?: ProviderUsage; nextAt: number; flight?: Promise<ProviderUsage> }

/**
 * Process-shared, on-demand Antigravity quota. One CLI run at a time, five
 * minutes fresh, the same backoff after a failure (manual refresh honours it),
 * last-good windows marked stale on failure, and no history. The cache follows
 * the service HOME and the exact executable; a replaced `agy` reads again.
 */
export function createAntigravityUsageService(options: {
  readonly read?: typeof readAntigravityUsage;
  readonly resolve?: typeof resolveExecutable;
  readonly now?: () => number;
  /** Longest a caller waits; the console's usage request gives up at 15 s. */
  readonly deadlineMs?: number;
} = {}) {
  const read = options.read ?? readAntigravityUsage;
  const resolveAgy = options.resolve ?? resolveExecutable;
  const now = options.now ?? Date.now;
  let entry: Entry | undefined;
  const lifetime = new AbortController();
  async function keyFor(target: AntigravityUsageTarget): Promise<string> {
    const command = target.config.subagents?.antigravity?.command;
    const executable = await resolveAgy(command, target.env).catch(() => undefined);
    // Private in-memory equality key, never persisted or returned.
    return createHash("sha256").update(JSON.stringify([target.env.HOME ?? null, command ?? null, executable ?? null])).digest("hex");
  }
  async function fetchInto(current: Entry, target: AntigravityUsageTarget): Promise<ProviderUsage> {
    const label = PROVIDER_USAGE_LABELS.antigravity;
    try {
      let sandbox: AntigravityDiscoverySandbox;
      try { sandbox = await target.sandbox(); } catch { sandbox = { blocked: true }; }
      const result = await read(target.config, sandbox, target.env, { signal: lifetime.signal });
      if (result.status !== "ok") throw new AntigravityUsageFailure(failureFor(result));
      current.value = { providerId: "antigravity", label, windows: parseAntigravityUsage(result.stdout), fetchedAt: new Date(now()).toISOString(), stale: false };
    } catch (caught) {
      const code = caught instanceof AntigravityUsageFailure ? caught.code : "unavailable";
      const previous = current.value;
      current.value = { providerId: "antigravity", label, windows: previous?.windows ?? [], fetchedAt: previous?.fetchedAt ?? new Date(now()).toISOString(),
        stale: previous !== undefined && previous.windows.length > 0, error: { code, message: PROVIDER_USAGE_ERRORS[code] } };
    }
    current.nextAt = now() + PROVIDER_USAGE_CACHE_MS;
    return current.value;
  }
  /**
   * Caller-visible bound over lookup, preparation and the CLI run. On expiry the
   * caller gets a `timeout` entry (with any last-good windows, marked stale);
   * the read itself continues in its single flight and fills the cache.
   */
  async function bounded(target: AntigravityUsageTarget, manual: boolean): Promise<ProviderUsage | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = Symbol("expired");
    const deadline = new Promise<typeof expired>((done) => { timer = setTimeout(() => done(expired), options.deadlineMs ?? ANTIGRAVITY_USAGE_DEADLINE_MS); timer.unref?.(); });
    try {
      const pending = get(target, manual);
      pending.catch(() => undefined); // a late settlement after the deadline is never unhandled
      const result = await Promise.race([pending, deadline]);
      if (result !== expired) return result;
    } finally { clearTimeout(timer); }
    if (lifetime.signal.aborted) return undefined;
    const previous = entry?.value;
    const windows = previous?.windows ?? [];
    return { providerId: "antigravity", label: PROVIDER_USAGE_LABELS.antigravity, windows: structuredClone(windows),
      fetchedAt: previous?.fetchedAt ?? new Date(now()).toISOString(), stale: windows.length > 0,
      error: { code: "timeout", message: PROVIDER_USAGE_ERRORS.timeout } };
  }
  async function get(target: AntigravityUsageTarget, manual: boolean): Promise<ProviderUsage | undefined> {
    if (lifetime.signal.aborted) return undefined;
    const key = await keyFor(target);
    if (lifetime.signal.aborted) return undefined; // never launch after stop
    if (entry?.flight && entry.key !== key) {
      await entry.flight.catch(() => undefined); // never overlap CLI runs, even across a replaced executable
      return get(target, manual);
    }
    if (!entry || entry.key !== key) entry = { key, nextAt: 0 };
    const current = entry;
    if (manual && current.flight) {
      const value = await current.flight;
      return lifetime.signal.aborted ? undefined : structuredClone(value);
    }
    // Manual reads bypass successful freshness, never the failure backoff.
    if (current.value && now() < current.nextAt && (!manual || current.value.error !== undefined)) return structuredClone(current.value);
    if (!current.flight) current.flight = fetchInto(current, target).finally(() => { delete current.flight; });
    if (!manual && current.value && current.value.windows.length > 0) return { ...structuredClone(current.value), stale: true };
    const value = await current.flight;
    return lifetime.signal.aborted ? undefined : structuredClone(value);
  }
  return {
    snapshot: (target: AntigravityUsageTarget) => bounded(target, false),
    refresh: (target: AntigravityUsageTarget) => bounded(target, true),
    /** Cancel an in-flight read (its process group is terminated) and wait briefly for exit and cleanup; never launch again. */
    async stop(waitMs = 3_000) {
      lifetime.abort();
      const flight = entry?.flight;
      entry = undefined;
      if (flight === undefined) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([flight.then(() => undefined, () => undefined), new Promise<void>((done) => { timer = setTimeout(done, waitMs); timer.unref?.(); })]);
      clearTimeout(timer);
    },
  };
}
