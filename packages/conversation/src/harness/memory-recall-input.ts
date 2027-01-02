import type { HistoryMessage } from "../context/index.js";

import type { PreviousMemoryExchange } from "../sessions/warm-store.js";

/** Project only the most recent exchange from history the host already has. */
export function previousMemoryExchange(history: readonly HistoryMessage[]): PreviousMemoryExchange | undefined {
  let assistant: HistoryMessage | undefined;
  for (let index = history.length - 1; index >= 0; index--) {
    const message = history[index]!;
    if (message.role === "assistant") {
      // A second assistant message is not evidence that the first answers
      // the user found further back in history.
      if (assistant !== undefined) return undefined;
      assistant = message;
    } else if (message.role === "user") {
      return {
        previousUser: message.content.slice(-300),
        ...(assistant !== undefined && assistant.runId === message.runId
          ? { previousAssistant: assistant.content.slice(0, 500) } : {}),
      };
    }
  }
  return undefined;
}
