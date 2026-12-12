import type { ThreadSummary, WebMessage } from "./types";
import { isContextCompactionPart } from "./process-job-presentation";
import { runningManualCompaction } from "./manual-compaction";
import { compactionPayload, parseCompactionProgress, type AgentCompactionProgress } from "./compaction-presentation";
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

interface Active { readonly startedAt: string; readonly progress?: AgentCompactionProgress }

/** Fence equal-revision late rows and preserve the newest fact across listing/detail/switches. */
export function createManualCompactionOrder() {
  const seen = new Map<string, Active>();
  const cleared = new Map<string, Active[]>();
  const remember = (threadId: string, value: Active) => {
    const values = cleared.get(threadId) ?? [];
    cleared.delete(threadId);
    cleared.set(threadId, [...values, value].slice(-4));
    if (cleared.size > 256) cleared.delete(cleared.keys().next().value!);
    seen.delete(threadId);
  };
  return {
    accept(thread: ThreadSummary): ThreadSummary {
      const previous = seen.get(thread.id);
      if (!runningManualCompaction(thread)) {
        if (previous !== undefined) remember(thread.id, previous);
        return thread;
      }
      const active = thread.compaction!;
      const progress = parseCompactionProgress(active.progress);
      const current = previous?.startedAt === active.startedAt ? previous.progress : undefined;
      if (cleared.get(thread.id)?.some(value => value.startedAt === active.startedAt
        && (!progress || !value.progress || value.progress.operationId === progress.operationId))) {
        const { compaction: _stale, ...safe } = thread;
        return safe;
      }
      if (previous && Date.parse(active.startedAt) < Date.parse(previous.startedAt)) {
        return { ...thread, compaction: { ...active, ...previous } };
      }
      const latest = current && (!progress || current.operationId !== progress.operationId || current.sequence >= progress.sequence) ? current : progress;
      seen.set(thread.id, { startedAt: active.startedAt, progress: latest });
      return active.progress === undefined && latest === undefined ? thread : { ...thread, compaction: { ...active, progress: latest } };
    },
    clear(threadId: string, resultTimestamp?: number, operationId?: string): boolean {
      const active = seen.get(threadId);
      if (active === undefined || (resultTimestamp !== undefined && (active.progress
        ? operationId !== active.progress.operationId : resultTimestamp < Date.parse(active.startedAt)))) return false;
      remember(threadId, active);
      return true;
    },
    reset(): void { seen.clear(); cleared.clear(); },
  };
}
