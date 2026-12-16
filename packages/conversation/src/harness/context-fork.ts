import { createHash } from "node:crypto";
import {
  AGENT_CONTEXT_FORK_SYSTEM_PROVENANCE, AGENT_CONTEXT_IMPORT_MAX_TEXT_BYTES,
  isAgentContextForkRequest, isAgentContextForkResult,
  type AgentContextForkAccounting, type AgentContextForkRequest, type AgentContextForkResult,
} from "@mono-agent/contracts";
import { modelReferenceKey, parseMonoRuntimeModelReference } from "@mono-agent/turn/host/config";
import type { HistoryMessage } from "../context/types.js";
import { logicalConversationIdForFence } from "../history/canonical/identity.js";
import { sessionModelKey } from "../sessions/model-key.js";
import type { SessionRuntimeResolver } from "../sessions/runtime-owner.js";
import type { Semaphore } from "../semaphore.js";
import type { ConversationHarnessOptions } from "./contracts.js";
import { eligibleContextImport } from "./context-import.js";
import { mergeRuntimeOptions } from "./runtime-options.js";

// One opaque key for both optimistic reads and the under-claim duplicate check.
// Provider settings do not change the source identity of a retried operation.
function forkKey(parent: string, { idempotencyKey, boundary, extra }: AgentContextForkRequest): string {
  const digest = createHash("sha256").update(JSON.stringify([
    idempotencyKey, logicalConversationIdForFence(parent), boundary.kind === "before" ? boundary.at : null,
    extra?.ownerText, extra?.brief,
  ])).digest("hex");
  return `fork:v1:${digest}`;
}

function prefix(messages: readonly HistoryMessage[], boundary: AgentContextForkRequest["boundary"], truncatedAfterPin: boolean) {
  if (boundary.kind === "all") return messages;
  const cutoff = Date.parse(boundary.at);
  const runStart = (index: number) => {
    const { runId } = messages[index]!;
    return runId === undefined ? index : messages.findIndex(row => row.runId === runId);
  };
  let end = messages.length;
  for (const [index, message] of messages.entries()) {
    const at = Date.parse(message.timestamp ?? "");
    if (!Number.isFinite(at)) return undefined;
    if (at < cutoff) continue;
    // Live inputs and the assistant may have different timestamps. Never split a run.
    end = runStart(index);
    break;
  }
  // Legacy exchanges lack run ids. Do not retain an unanswered user tail.
  while (end > 0) {
    const last = messages[end - 1]!;
    if (last.role !== "user" && !(last.role === "tool" && last.runId === undefined)) break;
    end = runStart(end - 1);
  }
  if ((end === 0 && messages.length > 0) || (truncatedAfterPin && end <= 2)) return undefined;
  return messages.slice(0, end);
}

function receipt(status: "committed" | "duplicate", text: string, accounting: AgentContextForkAccounting | null): AgentContextForkResult {
  const result = { status, bytes: Buffer.byteLength(text), sha256: createHash("sha256").update(text).digest("hex"), accounting };
  // A display-only restriction must not invalidate an otherwise legal fork or retry.
  const preview = { ...result, text };
  return isAgentContextForkResult(preview) ? preview : result;
}

export async function forkHarnessContext(options: ConversationHarnessOptions, resolveRuntime: SessionRuntimeResolver,
  limiter: Semaphore | undefined, parent: string, request: AgentContextForkRequest, signal: AbortSignal): Promise<AgentContextForkResult> {
  const support = eligibleContextImport(options)?.fork;
  if (!support) return { status: "failed", reason: "unsupported" };
  if (!isAgentContextForkRequest(parent, request)
    || logicalConversationIdForFence(parent) === logicalConversationIdForFence(request.childConversationId)) {
    return { status: "failed", reason: "invalid_request" };
  }
  const { childConversationId: child, boundary, extra } = request;
  const idempotencyKey = forkKey(parent, request);
  let phase: "summary_failed" | "storage_failed" = "storage_failed";
  let accounting: AgentContextForkAccounting | undefined;
  try {
    const prior = await support.read(child);
    if (prior.messages.length) {
      const [marker, summary] = prior.messages;
      if (marker?.role === "system" && marker.name === "context-import-provenance" && marker.content === AGENT_CONTEXT_FORK_SYSTEM_PROVENANCE
        && summary?.role === "assistant" && summary.name === "context-import" && summary.timestamp === marker.timestamp && summary.idempotencyKey === idempotencyKey) {
        return receipt("duplicate", summary.content, null);
      }
      return { status: "failed", reason: "conflict_not_empty" };
    }
    const source = await support.read(parent);
    const history = prefix(source.messages, boundary, source.truncatedAfterPin);
    if (!history) return { status: "failed", reason: "anchor_compacted" };
    if (!history.length) return { status: "failed", reason: "nothing_to_fork" };
    phase = "summary_failed";
    const defaultKey = sessionModelKey(options.model);
    let model;
    try { model = parseMonoRuntimeModelReference(request.model ?? source.modelKey ?? defaultKey); }
    catch { return { status: "failed", reason: "invalid_request" }; }
    const key = modelReferenceKey(model);
    const runtime = resolveRuntime(key);
    if (!runtime.summarizeContextFork || (key !== defaultKey && options.runtimeOptions?.customProvider !== undefined
      && !options.runtimeOptionsForManualCompaction)) return { status: "failed", reason: "unsupported" };
    const endpoint = await options.runtimeOptionsForManualCompaction?.(key, request.context1M);
    const inference = mergeRuntimeOptions(options.runtimeOptions, endpoint);
    const evidence = JSON.stringify({ history: history.map(({ role, name, timestamp, content }) => ({ role, name, timestamp, content })), extra });
    await limiter?.acquire(signal);
    let summary;
    try {
      signal.throwIfAborted();
      summary = await runtime.summarizeContextFork(evidence, {
        ...inference, model, abortSignal: signal, effort: request.effort ?? "auto", messages: [],
        allowedTools: [], disallowedTools: ["*"], mcpServers: {},
      });
    } finally { limiter?.release(); }
    if (summary.status === "failed") return isAgentContextForkResult(summary) ? summary : { status: "failed", reason: "summary_failed" };
    accounting = summary.accounting;
    const text = summary.text;
    if (Buffer.byteLength(text) > AGENT_CONTEXT_IMPORT_MAX_TEXT_BYTES) return { status: "failed", reason: "over_budget", accounting };
    const committed = receipt("committed", text, accounting);
    if (!text.trim() || !isAgentContextForkResult(committed)) return { status: "failed", reason: "summary_failed" };
    signal.throwIfAborted();
    phase = "storage_failed";
    // Recheck emptiness under the child's durable claim, after the provider request.
    const staged = await support.prepare(parent, child, { text, idempotencyKey, timestamp: (options.now?.() ?? new Date()).toISOString() });
    if (staged.result.status !== "appended") {
      if (staged.append) { await staged.append.abort(); throw new Error("Unexpected context fork stage"); }
      if (staged.result.status === "duplicate" && staged.duplicateText !== undefined) return receipt("duplicate", staged.duplicateText, accounting);
      return { status: "failed", reason: "conflict_not_empty", accounting };
    }
    if (!staged.append) throw new Error("Missing context fork stage");
    try {
      signal.throwIfAborted();
      await staged.append.commit();
      return committed;
    } catch (error) {
      await staged.append.abort();
      throw error;
    }
  } catch {
    return { status: "failed", reason: signal.aborted ? "cancelled" : phase, ...(accounting === undefined ? {} : { accounting }) };
  }
}
