import type { ThreadSummary, WebMessage } from "./types";
import { isContextCompactionPart } from "./process-job-presentation";
import { runningManualCompaction } from "./manual-compaction";
import { compactionPayload, parseCompactionProgress } from "./compaction-presentation";
import { isConversationMarker } from "./conversation-markers";

interface Result {
  readonly at: number;
  readonly operationId?: string;
  readonly status: "succeeded" | "skipped" | "failed";
}

/** A message can own multiple results. Running telemetry is never terminal evidence. */
export function manualCompactionResults(message: WebMessage): readonly Result[] {
  return message.parts.flatMap(part => {
    if (message.role === "system" && isConversationMarker(part) && part.kind === "compaction" && part.trigger === "manual") {
      return [{ at: Date.parse(part.at), operationId: part.operationId, status: part.status }];
    }
    if (message.role !== "assistant" || part.type !== "telemetry" || !isContextCompactionPart(part)) return [];
    const { timestamp: at, operationId, status, trigger } = compactionPayload(part.data);
    if (trigger !== "manual" || typeof at !== "number" || !Number.isFinite(at)
      || (status !== "succeeded" && status !== "skipped" && status !== "failed")) return [];
    return [{ at, status, ...(typeof operationId === "string" ? { operationId } : {}) }];
  });
}

type Active = NonNullable<ThreadSummary["compaction"]>;

function project(thread: ThreadSummary, compaction: Active | undefined): ThreadSummary {
  if (thread.compaction === compaction) return thread;
  if (compaction !== undefined) return { ...thread, compaction };
  const { compaction: _stale, ...idle } = thread;
  return idle;
}

/** Thread revisions don't order transient stage/clear events at equal revision.
 * Order reads by issuance, live events by observation, and exact facts by
 * operation and sequence. A beaten snapshot can still contribute other fields.
 */
export function createManualCompactionOrder() {
  let clock = 0;
  const observed = new Map<string, { revision: number; stamp: number; active?: Active }>();
  const cleared = new Map<string, Active[]>();
  const observe = (threadId: string, revision: number, stamp: number, active?: Active) => {
    observed.delete(threadId);
    observed.set(threadId, { revision, stamp, active });
    if (observed.size > 512) observed.delete(observed.keys().next().value!);
  };
  const remember = (threadId: string, value: Active) => {
    const values = cleared.get(threadId) ?? [];
    cleared.delete(threadId);
    cleared.set(threadId, [...values, value].slice(-4));
    if (cleared.size > 256) cleared.delete(cleared.keys().next().value!);
  };
  return {
    issue(): number { return ++clock; },
    overlay(thread: ThreadSummary): ThreadSummary {
      const previous = observed.get(thread.id);
      return previous === undefined ? thread : project(thread, previous.active);
    },
    accept(thread: ThreadSummary, stamp = ++clock): ThreadSummary {
      const previous = observed.get(thread.id), active = previous?.active;
      if (previous && (thread.revision < previous.revision || stamp < previous.stamp)) return project(thread, active);
      if (!runningManualCompaction(thread)) {
        if (active) remember(thread.id, active);
        observe(thread.id, thread.revision, stamp);
        return project(thread, undefined);
      }
      const incoming = thread.compaction!;
      const progress = parseCompactionProgress(incoming.progress);
      const held = active?.startedAt === incoming.startedAt ? active.progress : undefined;
      if (cleared.get(thread.id)?.some(value => value.startedAt === incoming.startedAt
        && (!progress || !value.progress || value.progress.operationId === progress.operationId))) return project(thread, active);
      if (active && Date.parse(incoming.startedAt) < Date.parse(active.startedAt)) return project(thread, active);
      const latest = held && (!progress || held.operationId !== progress.operationId || held.sequence >= progress.sequence) ? held : progress;
      const next = latest === incoming.progress ? incoming : { ...incoming, progress: latest };
      observe(thread.id, thread.revision, stamp, next);
      return project(thread, next);
    },
    clear(threadId: string, resultTimestamp?: number, operationId?: string): boolean {
      const previous = observed.get(threadId), active = previous?.active;
      if (active === undefined || (resultTimestamp !== undefined && (active.progress
        ? operationId !== active.progress.operationId : resultTimestamp < Date.parse(active.startedAt)))) return false;
      remember(threadId, active);
      observe(threadId, previous!.revision, ++clock);
      return true;
    },
    reset(): void { observed.clear(); cleared.clear(); },
  };
}
