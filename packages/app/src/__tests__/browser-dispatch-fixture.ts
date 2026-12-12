import type { BrowserTurnScope } from "@mono-agent/channel-operator";
import type { ConversationHarnessRuntimeOptionsInput } from "@mono-agent/conversation";
import { browserTurnOperator } from "../channels/browser-intent.js";

export const scope: BrowserTurnScope = {
  version: 1, sourceId: "agent-one", threadId: "thread1abcdef", turnId: "turn-1", userMessageId: "message-1",
  mode: "shared", instance: "generation-one", dispatchId: "D".repeat(43),
};

export function browserRequest(mode: BrowserTurnScope["mode"] = "shared", signal: AbortSignal = new AbortController().signal): ConversationHarnessRuntimeOptionsInput {
  return {
    request: { conversationId: `web:${scope.threadId}`, userMessage: "Check the shop", abortSignal: signal,
      metadata: { source: "web", web: { threadId: scope.threadId, turnId: scope.turnId, userMessageId: scope.userMessageId,
        ownerText: "Check the shop", sharedBrowser: { schema: 2, mode } } } },
    runId: "run", context: {} as never,
  };
}

export function accepted<T>(input: ConversationHarnessRuntimeOptionsInput, run: () => T | Promise<T>, mode: BrowserTurnScope["mode"] = "shared") {
  return browserTurnOperator(scope.sourceId, async () => {}).run({ ...scope, mode }, input.request.metadata!, async () => run());
}
