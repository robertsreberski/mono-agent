import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { RuntimeRunOptions } from "@mono-agent/turn/host/types";
import { acquireOwnerPrivateLock, type OwnerPrivateLockMutationStep } from "../durable-state/owner-private-lock.js";
import {
  HISTORY_PROCESS_INCARNATION_SCHEMA, PROCESS_INCARNATION_SCHEMA, currentProcessIncarnation, isProcessIncarnationLive,
  processIncarnationFromJson, type ProcessIncarnation,
} from "@mono-agent/conversation/process-incarnation";
import { readVerifiedFile, secureFileReplace } from "../durable-state/secure-file-replace.js";

type Coordinator = NonNullable<RuntimeRunOptions["webRequestCoordinator"]>;
// `incarnation` keeps the v1 value older runtimes compare; Darwin adds the stable v2 sibling.
type LeaseOwner = { incarnation: ProcessIncarnation; stableIncarnation?: ProcessIncarnation };
type Lease = LeaseOwner & { id: string; pid: number; expiresAt: number };
type Bucket = { nextAt: number; cooldownUntil: number; strikes: number; failures: number; leases: Lease[] };
type State = { schema: "mono-agent.web-control.v1"; buckets: Record<string, Bucket>; quota?: { checkedAt: number; value: unknown } };
const MAX_STATE_BYTES = 256 * 1024;
const MAX_BUCKETS = 512;
/** Administrative reads/reset and each SQLite busy wait stay short. */
const LOCK_WAIT_MS = 2000;
/** Admission/settlement may ride out brief contention without opening an uncoordinated path. */
const REQUEST_LOCK_WAIT_MS = 6000;
/** Permanent cross-process gate beside the lock; never removed by reset. */
export const WEB_CONTROL_MUTATION_GATE = ".mutation-gate.sqlite";
// Parallel gets one overlapping request, not a higher sustained send rate.
// Keep the inherited 2 s spacing and one half-open probe after a cooldown.
const defaults: Readonly<Record<string, readonly [number, number]>> = { parallel: [2, 2000], searxng: [1, 2000], ollama: [1, 2000], duckduckgo: [1, 3000], startpage: [1, 3000], codex: [1, 0], fetch: [2, 500] } as const;

function webControlDirectory(): string { return join(homedir(), ".mono-agent", "web-control"); }

type LockOptions = Parameters<typeof acquireOwnerPrivateLock>[0];
type AdmissionDeadline = Pick<Parameters<Coordinator["acquire"]>[0], "deadlineMs" | "signal">;
type LockWait = { maxMs: number; admission?: AdmissionDeadline };

/**
 * The exact web-control lock protocol. Directory creation through owner
 * publication and every final check-then-rename run under the gate; the
 * secure state compare-and-swap stays the second layer.
 */
export function webControlLockOptions(
  directory: string,
  seams: { readonly gateBusyTimeoutMs?: number; readonly mutationStep?: LockOptions["mutationStep"] } = {},
): LockOptions {
  return {
    path: join(directory, ".lock"), label: "Web request coordination",
    schemaTag: "mono-agent.web-control-lock.v1", ownerlessGraceMs: 5000,
    waitTimeoutMs: LOCK_WAIT_MS, pollIntervalMs: 25, invalidOwner: "error",
    mutationGate: { path: join(directory, WEB_CONTROL_MUTATION_GATE), busyTimeoutMs: seams.gateBusyTimeoutMs ?? LOCK_WAIT_MS },
    // A busy gate during release proves nothing moved: this process still
    // validly holds the lock and its state change is already committed. The
    // primitive finishes the release in the background with capped backoff,
    // and this process's next transaction finishes it first.
    releaseGateBusy: "background",
    ...(seams.mutationStep === undefined ? {} : { mutationStep: seams.mutationStep }),
  };
}

/** Host-owned operational state only: no queries, documents, or credentials. */
export function createHostWebRequestCoordinator(options: {
  directory?: string;
  now?: () => number;
  spacingScale?: number;
  /** Test-only seams for the cross-process lock. */
  lockSeams?: {
    readonly gateBusyTimeoutMs?: number;
    readonly mutationStep?: (step: OwnerPrivateLockMutationStep, path: string) => void | Promise<void>;
    readonly beforeRelease?: () => void | Promise<void>;
  };
} = {}): Coordinator & { inspect(): Promise<unknown>; reset(): Promise<void> } {
  const directory = options.directory ?? webControlDirectory();
  const now = options.now ?? Date.now;
  const statePath = join(directory, "state.json");
  let incarnation: Promise<LeaseOwner> | undefined;

  async function prepare(): Promise<void> {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const stat = await lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0
      || (process.getuid && stat.uid !== process.getuid())) throw unavailable();
  }

  function assertAdmissionActive(request: AdmissionDeadline): void {
    request.signal?.throwIfAborted();
    if (now() >= request.deadlineMs) throw Object.assign(new Error("Web request deadline exceeded."), { code: "deadline_exceeded" });
  }

  async function unsafeTransaction<T>(change: (state: State) => Promise<T> | T, wait: LockWait): Promise<T> {
    const { admission, maxMs } = wait;
    await prepare();
    if (admission) assertAdmissionActive(admission);
    // The lock primitive retries only a held lock or busy gate. Invalid owners,
    // files or gates never become retryable and still fail closed.
    const lock = await acquireOwnerPrivateLock({
      ...webControlLockOptions(directory, options.lockSeams),
      waitTimeoutMs: admission ? Math.max(1, Math.min(maxMs, admission.deadlineMs - now())) : maxMs,
      ...(admission ? {
        beforeIteration: () => assertAdmissionActive(admission),
        sleep: (ms) => delay(ms, undefined, { signal: admission.signal }),
        onGateBusy: () => { assertAdmissionActive(admission); return unavailable(); },
      } : {}),
    });
    if (!lock) {
      if (admission) assertAdmissionActive(admission);
      throw unavailable();
    }
    try {
      if (admission) assertAdmissionActive(admission);
      const snapshot = await readVerifiedFile(statePath, {
        validate: (s) => {
          if (!s.isFile() || s.nlink !== 1n || (s.mode & 0o077n) !== 0n || s.size > BigInt(MAX_STATE_BYTES)
            || (process.getuid && s.uid !== BigInt(process.getuid()))) throw unavailable();
        }, changedError: unavailable,
      });
      const state = snapshot ? parseState(snapshot.contents.toString("utf8")) : emptyState();
      const before = JSON.stringify(state);
      const result = await change(state);
      const contents = JSON.stringify(state);
      if (Buffer.byteLength(contents) > MAX_STATE_BYTES) throw unavailable();
      if (contents === before) return result;
      await secureFileReplace({
        path: statePath, contents, mode: 0o600,
        target: { recovery: "preserve-current", expected: snapshot ? {
          kind: "present", invalidError: unavailable,
          validate: async (path) => {
            const s = await lstat(path, { bigint: true });
            return s.dev === snapshot.details.dev && s.ino === snapshot.details.ino;
          },
        } : { kind: "missing" } },
      });
      return result;
    } finally {
      await options.lockSeams?.beforeRelease?.();
      await lock.release();
    }
  }

  async function transaction<T>(change: (state: State) => Promise<T> | T, wait: LockWait = { maxMs: LOCK_WAIT_MS }): Promise<T> {
    try { return await unsafeTransaction(change, wait); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (["rate_limited", "deadline_exceeded", "coordination_unavailable", "ABORT_ERR"].includes(code ?? "")
        || (error as Error).name === "AbortError"
        // A caller may abort with any reason; that is not a broken coordinator.
        || (wait.admission?.signal?.aborted && error === wait.admission.signal.reason)
        || (error as Error).message === "Cannot reset web control while requests are active.") throw error;
      throw unavailable();
    }
  }

  async function prune(state: State): Promise<void> {
    const owners = new Map<string, Promise<boolean>>();
    for (const [key, bucket] of Object.entries(state.buckets)) {
      const retained: Lease[] = [];
      for (const lease of bucket.leases) {
        if (lease.expiresAt <= now()) continue;
        const evidence = lease.stableIncarnation ?? lease.incarnation;
        const ownerKey = JSON.stringify([lease.pid, evidence]);
        let alive = owners.get(ownerKey);
        // Expiry above stays independent of identity. Liveness only drops a lease
        // whose PID is absent or provably reused; unavailable evidence keeps it.
        if (!alive) { alive = isProcessIncarnationLive(lease.pid, evidence); owners.set(ownerKey, alive); }
        if (await alive) retained.push(lease);
      }
      bucket.leases = retained;
      if (!retained.length && bucket.cooldownUntil <= now() && bucket.nextAt + 3_600_000 < now()) delete state.buckets[key];
    }
  }

  return {
    scope: `host:${createHash("sha256").update(directory).digest("hex")}`,
    async acquire(request) {
      const started = now();
      const kind = request.kind;
      if (!/^[a-z][a-z0-9-]{0,63}$/u.test(kind)) throw unavailable();
      const [max, spacing] = Object.hasOwn(defaults, kind) ? defaults[kind]! : [1, 2000];
      const key = `${kind}:${createHash("sha256").update(request.key).digest("hex")}`;
      const capture = incarnation ??= currentLeaseOwner();
      // A bounded probe can time out; never cache that failure for this coordinator's lifetime.
      capture.catch(() => { if (incarnation === capture) incarnation = undefined; });
      const owner = await capture;
      while (true) {
        assertAdmissionActive(request);
        const admitted = await transaction(async (state) => {
          await prune(state);
          assertAdmissionActive(request);
          let bucket = state.buckets[key];
          if (!bucket) {
            if (Object.keys(state.buckets).length >= MAX_BUCKETS) throw unavailable();
            bucket = state.buckets[key] = { nextAt: 0, cooldownUntil: 0, strikes: 0, failures: 0, leases: [] };
          }
          if (bucket.cooldownUntil > now()) throw Object.assign(new Error("Web backend is cooling down."), {
            code: "rate_limited", retryAfterMs: bucket.cooldownUntil - now(), retryAtMs: bucket.cooldownUntil,
          });
          // One half-open probe, even for normally concurrent fetches.
          const capacity = bucket.strikes > 0 || bucket.failures >= 2 ? 1 : max;
          if (bucket.leases.length >= capacity || bucket.nextAt > now()) return undefined;
          const id = randomUUID();
          bucket.leases.push({ id, pid: process.pid, ...owner, expiresAt: request.deadlineMs + 5000 });
          bucket.nextAt = now() + spacing * (options.spacingScale ?? 1);
          return id;
        }, { maxMs: REQUEST_LOCK_WAIT_MS, admission: request });
        if (!admitted) {
          await delay(Math.min(100, Math.max(1, request.deadlineMs - now())), undefined, { signal: request.signal });
          continue;
        }
        let completed = false;
        const permit: Awaited<ReturnType<Coordinator["acquire"]>> = {
          waitMs: now() - started,
          async complete(outcome) {
            if (completed) return;
            const cooldown = await transaction((state) => {
              const bucket = state.buckets[key];
              if (!bucket) throw unavailable();
              bucket.leases = bucket.leases.filter((lease) => lease.id !== admitted);
              if (outcome.status === "rate_limited") {
                bucket.strikes += 1;
                const base = kind === "fetch" ? 60_000 : 300_000;
                const retryAt = outcome.retryAtMs
                  ?? (outcome.retryAfterMs === undefined ? undefined : now() + Math.max(1_000, outcome.retryAfterMs));
                const fallbackAt = now() + Math.min(3_600_000, base * 2 ** Math.min(10, bucket.strikes - 1));
                bucket.cooldownUntil = Math.max(bucket.cooldownUntil, retryAt ?? fallbackAt);
                return {
                  retryAfterMs: Math.max(0, bucket.cooldownUntil - now()),
                  retryAtMs: bucket.cooldownUntil,
                };
              } else if (outcome.status === "unavailable") {
                bucket.failures += 1;
                if (bucket.failures >= 2) bucket.cooldownUntil = Math.max(bucket.cooldownUntil, now() + 60_000);
              } else if (outcome.status === "ok" && bucket.cooldownUntil <= now()) {
                bucket.strikes = 0; bucket.failures = 0;
              }
            }, { maxMs: REQUEST_LOCK_WAIT_MS });
            completed = true;
            return cooldown;
          },
        };
        try { assertAdmissionActive(request); }
        catch (error) {
          // Settle without the caller's signal. If the state is now unsafe,
          // no permit escapes and lease expiry is the recovery backstop;
          // the settlement failure must not mask cancellation or timeout.
          await permit.complete({ status: "cancelled" }).catch(() => undefined);
          throw error;
        }
        return permit;
      }
    },
    async inspect() {
      return await transaction((state) => ({
        scope: "host", buckets: Object.entries(state.buckets).map(([key, b]) => ({
          backend: key.split(":")[0], active: b.leases.length,
          cooldownUntil: b.cooldownUntil, failures: b.failures, strikes: b.strikes,
        })), quotaCheckedAt: state.quota?.checkedAt ?? null,
      }));
    },
    async reset() {
      await transaction(async (state) => {
        await prune(state);
        if (Object.values(state.buckets).some((b) => b.leases.length > 0)) throw new Error("Cannot reset web control while requests are active.");
        state.buckets = {}; delete state.quota;
      });
    },
    async readQuota() { return await transaction((state) => state.quota); },
    async writeQuota(value) { await transaction((state) => { state.quota = { checkedAt: now(), value }; }); },
  };
}

/** Readiness/reset use the same validation and lock as requests, never remove active leases. */
export async function inspectWebControl(directory = webControlDirectory()): Promise<{ exists: boolean; bytes: number }> {
  try {
    const details = await lstat(join(directory, "state.json"));
    if (!details.isFile() || details.isSymbolicLink() || details.size > MAX_STATE_BYTES) throw unavailable();
    await createHostWebRequestCoordinator({ directory }).readQuota();
    return { exists: true, bytes: details.size };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { exists: false, bytes: 0 };
    throw error;
  }
}

async function currentLeaseOwner(): Promise<LeaseOwner> {
  const primary = await currentProcessIncarnation();
  return primary.schema === PROCESS_INCARNATION_SCHEMA
    ? { incarnation: primary }
    : { incarnation: await currentProcessIncarnation(PROCESS_INCARNATION_SCHEMA), stableIncarnation: primary };
}
function emptyState(): State { return { schema: "mono-agent.web-control.v1", buckets: {} }; }
function unavailable(): Error { return Object.assign(new Error("Web request coordination state is unavailable or unsafe."), { code: "coordination_unavailable" }); }
function parseState(text: string): State {
  let value: State;
  try { value = JSON.parse(text) as State; } catch { throw unavailable(); }
  if (value?.schema !== "mono-agent.web-control.v1" || !value.buckets || Array.isArray(value.buckets)
    || typeof value.buckets !== "object" || Object.keys(value.buckets).length > MAX_BUCKETS) throw unavailable();
  for (const [key, bucket] of Object.entries(value.buckets)) {
    if (!/^[a-z][a-z0-9-]{0,63}:[a-f0-9]{64}$/u.test(key)
      || !bucket || ![bucket.nextAt, bucket.cooldownUntil, bucket.strikes, bucket.failures].every((v) => Number.isSafeInteger(v) && v >= 0)
      || !Array.isArray(bucket.leases) || bucket.leases.length > 2) throw unavailable();
    for (const lease of bucket.leases) {
      if (!lease || typeof lease.id !== "string" || !Number.isSafeInteger(lease.pid) || lease.pid <= 0
        || !Number.isSafeInteger(lease.expiresAt) || !processIncarnationFromJson(lease.incarnation)
        || (lease.stableIncarnation !== undefined
          && processIncarnationFromJson(lease.stableIncarnation)?.schema !== HISTORY_PROCESS_INCARNATION_SCHEMA)) throw unavailable();
    }
  }
  if (value.quota && (!Number.isSafeInteger(value.quota.checkedAt) || value.quota.checkedAt < 0)) throw unavailable();
  return value;
}
