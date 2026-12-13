import { useEffect, useState } from "react";
import type { ThreadDetail, ThreadSummary } from "../types";
import { runningManualCompaction } from "../manual-compaction";
import { parseCompactionProgress } from "../compaction-presentation";
import { manualCompactionResults } from "../manual-compaction-order";
import { ContextCompactionRow } from "./ContextCompactionRow";

/** Transient only: the final result comes from the same transcript path as automatic compaction. */
export function ManualCompactionMarker({ thread, detail }: {
  readonly thread: ThreadSummary | null; readonly detail: ThreadDetail | null;
}) {
  const running = runningManualCompaction(thread) ? thread!.compaction! : undefined;
  const progress = parseCompactionProgress(running?.progress);
  const operationId = progress?.operationId;
  const [held, setHeld] = useState<{ readonly threadId: string; readonly at: string; readonly operationId?: string } | null>(null);
  useEffect(() => {
    if (thread === null) { setHeld(null); return; }
    if (running) { setHeld({ threadId: thread.id, at: running.startedAt, operationId }); return; }
    if (held !== null && held.threadId !== thread.id) { setHeld(null); return; }
    if (held === null) return;
    // Bridge the asynchronous marker repair, not another live save stage.
    const timeout = window.setTimeout(() => setHeld(null), 3_000);
    return () => window.clearTimeout(timeout);
  }, [thread?.id, running?.startedAt, operationId, held?.threadId, held?.at]);
  const pending = running ? { at: running.startedAt, operationId } : held?.threadId === thread?.id ? held : null;
  if (!pending) return null;
  const hasResult = detail !== null && detail.thread.id === thread?.id && detail.messages.some(message =>
    manualCompactionResults(message).some(result => pending.operationId !== undefined && result.operationId === pending.operationId
      || result.at >= Date.parse(pending.at) && (pending.operationId === undefined || (!running && result.status !== "succeeded"))));
  if (hasResult) return null;
  return <ContextCompactionRow key={`${thread?.id}:${pending.at}`} isRunning awaitingOutcome={!running}
    payload={{ status: "running", trigger: "manual", timestamp: Date.parse(pending.at), operationId: pending.operationId, progress }} />;
}
