import { isCompactionOperationId, parseCompactionProgress } from "@mono-agent/contracts/compaction-progress";
import { isConversationMarker } from "./conversation-markers";
import type { WebMessage } from "./types";
import { formatTokenCount } from "./usage";

/** Never present a shortened/rounded count as an exact measurement. */
export const formatCompactionTokenCount = (value: number, exact: boolean): string =>
  exact ? value.toLocaleString() : `≈${formatTokenCount(value)}`;

export { isCompactionOperationId, parseCompactionProgress };
export type { AgentCompactionProgress } from "@mono-agent/contracts/compaction-progress";

export function compactionPayload(value: unknown): Record<string, unknown> {
  let current = value, best: Record<string, unknown> = {};
  const seen = new Set<object>();
  for (let depth = 0; depth < 8; depth += 1) {
    if (current === null || typeof current !== "object" || Array.isArray(current) || seen.has(current)) break;
    seen.add(current);
    const record = current as Record<string, unknown>;
    if (typeof record.status === "string") best = record;
    current = record.data;
  }
  return best;
}

export interface CompactionPreviewMarker {
  readonly messageId: string;
  readonly trigger: "manual" | "automatic";
}

/** Only exact persisted markers can authorize an intentional preview read.
 * Collect them before hiding duplicate automatic dividers (including paged rows).
 */
export function compactionPreviewMarkersForMessages(messages: readonly WebMessage[], threadId: string): ReadonlyMap<string, CompactionPreviewMarker> {
  const markers = new Map<string, CompactionPreviewMarker>();
  const seen = new Set<string>();
  for (const message of messages) {
    if (message.role !== "system" || message.threadId !== threadId || message.status !== "complete" || message.parts.length !== 1 || !message.id) continue;
    const marker = message.parts[0];
    if (!isConversationMarker(marker) || marker.kind !== "compaction" || !isCompactionOperationId(marker.operationId)) continue;
    if (seen.has(marker.operationId)) { markers.delete(marker.operationId); continue; }
    seen.add(marker.operationId);
    if (marker.status === "succeeded" && marker.previewSupported === true) {
      markers.set(marker.operationId, { messageId: message.id, trigger: marker.trigger });
    }
  }
  return markers;
}
