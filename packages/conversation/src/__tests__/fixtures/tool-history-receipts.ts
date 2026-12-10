import type { RuntimeToolLifecyclePersistence } from "@mono-agent/turn/host/types";
import { expect } from "vitest";
import { toolHistoryRecordId, type ToolHistoryRunBinding } from "../../tool-history/contracts.js";
import type { ToolHistoryWriter } from "../../tool-history/writer.js";

/** A lifecycle receipt is `deferred` once the foreground ceiling elapses while
 * the worker transaction is still running, so it is not a commit barrier. The
 * worker serializes requests: a later round trip proves every earlier lifecycle
 * write committed. Record ids are deterministic for the deferred receipt. */
export async function settleToolHistoryResult(
  writer: Pick<ToolHistoryWriter, "stats">,
  receipt: RuntimeToolLifecyclePersistence,
  binding: Pick<ToolHistoryRunBinding, "conversationId" | "runId">,
  toolCallId: string,
): Promise<string> {
  await writer.stats();
  if (receipt.persistence === "persisted") return receipt.recordId!;
  expect(receipt).toEqual({ persistence: "deferred" });
  return toolHistoryRecordId(binding.conversationId, binding.runId, toolCallId, "result");
}
