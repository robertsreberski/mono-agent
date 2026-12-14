import type { HistoryMessage } from "../context/types.js";

/** Allowlist the portable history shape. Canonical retention metadata stays on disk. */
export function projectHistoryMessage(message: HistoryMessage): HistoryMessage {
  return {
    role: message.role,
    content: message.content,
    ...(message.name === undefined ? {} : { name: message.name }),
    ...(message.timestamp === undefined ? {} : { timestamp: message.timestamp }),
    ...(message.runId === undefined ? {} : { runId: message.runId }),
    ...(message.idempotencyKey === undefined ? {} : { idempotencyKey: message.idempotencyKey }),
  };
}
