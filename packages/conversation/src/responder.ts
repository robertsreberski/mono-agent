import { operatorThought, operatorToolPreview } from "@mono-agent/turn/host";
import { operatorDelegationArguments, operatorDelegationText, operatorDelegationValue, isDelegationTool,
  isAgentContextForkRequest, parseCompactionProgress, parseForwardedUpkeepAccounting } from "@mono-agent/contracts";
import { forwardedUpkeepAccounting } from "./harness/external-summary.js";
import { stripDailyBucketSuffix, hasDailyBucketSuffix } from "./history/conversation-id.js";
import type { ConversationHarness, ConversationHarnessFailure, ConversationHarnessSessionBoundary } from "./harness/contracts.js";
import { ConversationHarnessError } from "./harness/error.js";
import type {
  AgentLiveInputRequest,
  AgentManualCompactionOptions,
  AgentCompactionProgress,
  AgentMessageStream,
  AgentRequestBase,
  AgentResponder,
  AgentResponse,
  AgentStreamEvent,
} from "@mono-agent/contracts";
import {
  AgentResponseCancelledError,
  formatLiveInputActivityLine,
  markSilentTurnAlreadyVisible,
  suppressesNotification,
} from "@mono-agent/contracts";

interface PendingLiveInputActivity {
  readonly text: string;
  readonly receivedAt: string;
}

export class ConversationHarnessFailureError extends Error {
  readonly failure: ConversationHarnessFailure;

  constructor(failure: ConversationHarnessFailure) {
    super(failure.message);
    this.name = "ConversationHarnessFailureError";
    this.failure = failure;
  }
}

type SessionRollover = "none" | "daily";

export function createConversationResponder(options: {
  readonly harness: ConversationHarness;
  /**
   * Session rollover policy applied centrally to EVERY channel (cron, telegram,
   * slack, whatsapp, …) that routes through this responder. "daily" appends a
   * local-date bucket to the conversationId so a new calendar day starts a fresh
   * session (queue/warm-session/durable transcript/history all key off
   * conversationId), bounding unbounded growth. Default "none" = unchanged.
   */
  readonly rollover?: SessionRollover;
  readonly rolloverTimezone?: string;
  readonly rolloverNotice?: boolean;
  /** Injectable clock for the rollover date; defaults to the system clock. */
  readonly now?: () => Date;
}): AgentResponder & {
  dispose(): Promise<void>;
  cancel(conversationId: string, reason?: unknown): void;
  startNewSession(conversationId: string): Promise<void>;
} {
  if (typeof options.harness?.run !== "function") {
    throw new TypeError("createConversationResponder requires a harness with run().");
  }

  // Prefer submit() (queue-after-turn: a mid-run follow-up is answered on the
  // warm session after the current turn) and fall back to run() for harnesses
  // that do not implement it.
  const invoke = typeof options.harness.submit === "function"
    ? options.harness.submit.bind(options.harness)
    : options.harness.run.bind(options.harness);

  const now = options.now ?? ((): Date => new Date());
  const bucket = (conversationId: string): string =>
    bucketConversationId(conversationId, options.rollover, options.rolloverTimezone, now);
  const lastBucketByBaseConversation = new Map<string, string>();
  const responseTailsByBaseConversation = new Map<string, Promise<void>>();
  const cancellationGenerationByBaseConversation = new Map<string, number>();
  const cancellationReasonByBaseConversation = new Map<string, { generation: number; reason?: unknown }>();
  const activeBucketByBaseConversation = new Map<string, string>();
  const pendingLiveInputByBaseConversation = new Map<string, Map<string, PendingLiveInputActivity>>();

  return {
    ...(options.harness.liveInputOwnership === undefined ? {} : { liveInputOwnership: options.harness.liveInputOwnership }),
    ...(options.harness.compactConversation === undefined ? {} : {
      async compactConversation(conversationId: string, compactionOptions?: AgentManualCompactionOptions, signal?: AbortSignal, onProgress?: (progress: AgentCompactionProgress) => void) {
        const key = responseSerializationKey(conversationId, options.rollover);
        // Reject rather than joining the normal turn queue. serializeByKey
        // reserves synchronously before its first await, fencing later turns.
        if (responseTailsByBaseConversation.has(key)) {
          throw new ConversationHarnessError("compaction_busy", "This conversation has a turn or compaction in progress.");
        }
        return await serializeByKey(responseTailsByBaseConversation, key, async () =>
          await options.harness.compactConversation!(bucket(conversationId), compactionOptions, signal, onProgress));
      },
    }),
    ...(options.harness.getCompactionPreview === undefined ? {} : {
      getCompactionPreview: (conversationId: string, operationId: string) =>
        options.harness.getCompactionPreview!(conversationId, operationId, options.rollover === "daily"),
    }),
    async dispose(): Promise<void> {
      pendingLiveInputByBaseConversation.clear();
      await options.harness.dispose?.();
    },
    ...(options.harness.offerLiveInput === undefined
      ? {}
      : {
        offerLiveInput(request: AgentLiveInputRequest) {
          const serializationKey = responseSerializationKey(request.conversationId, options.rollover);
          const activeBucket = activeBucketByBaseConversation.get(serializationKey);
          if (activeBucket === undefined) {
            return { status: "unavailable" as const, reason: "inactive" as const };
          }
          const offer = options.harness.offerLiveInput?.({ ...request, conversationId: activeBucket })
            ?? { status: "unavailable" as const, reason: "unsupported" as const };
          if (offer.status === "accepted") {
            let pending = pendingLiveInputByBaseConversation.get(serializationKey);
            if (pending === undefined) {
              pending = new Map();
              pendingLiveInputByBaseConversation.set(serializationKey, pending);
            }
            const activity = pending.get(request.id) ?? {
              text: request.text,
              receivedAt: request.receivedAt,
            };
            pending.set(request.id, activity);
            const remove = (): void => {
              const current = pendingLiveInputByBaseConversation.get(serializationKey);
              if (current?.get(request.id) !== activity) return;
              current.delete(request.id);
              if (current.size === 0) pendingLiveInputByBaseConversation.delete(serializationKey);
            };
            void offer.settled.then((settlement) => {
              // An applied settlement and the runtime acknowledgement event
              // describe the same provider boundary. Keep the preview until
              // that event is correlated; all non-applied outcomes can be
              // discarded immediately.
              if (settlement.status !== "applied") remove();
            }, remove);
          }
          return offer;
        },
      }),
    cancel(conversationId: string, reason?: unknown): void {
      const serializationKey = responseSerializationKey(conversationId, options.rollover);
      // Prefer the bucket captured when the active turn started. Recomputing a
      // daily bucket after midnight would otherwise leave yesterday's run alive.
      options.harness.cancel?.(
        activeBucketByBaseConversation.get(serializationKey) ?? bucket(conversationId),
        reason,
      );
      if (responseTailsByBaseConversation.has(serializationKey)) {
        const generation = (cancellationGenerationByBaseConversation.get(serializationKey) ?? 0) + 1;
        cancellationGenerationByBaseConversation.set(serializationKey, generation);
        cancellationReasonByBaseConversation.set(serializationKey, { generation, reason });
      }
    },
    async startNewSession(conversationId: string): Promise<void> {
      const serializationKey = responseSerializationKey(conversationId, options.rollover);
      const reason = new Error("Conversation session reset requested by the user.");
      options.harness.cancel?.(
        activeBucketByBaseConversation.get(serializationKey) ?? bucket(conversationId),
        reason,
      );
      if (responseTailsByBaseConversation.has(serializationKey)) {
        const generation = (cancellationGenerationByBaseConversation.get(serializationKey) ?? 0) + 1;
        cancellationGenerationByBaseConversation.set(serializationKey, generation);
        cancellationReasonByBaseConversation.set(serializationKey, { generation, reason });
      }
      await serializeByKey(responseTailsByBaseConversation, serializationKey, async () => {
        if (options.harness.resetConversation === undefined) {
          throw new Error("The configured agent harness does not support conversation reset.");
        }
        await options.harness.resetConversation(bucket(conversationId));
      });
      if (!responseTailsByBaseConversation.has(serializationKey)) {
        cancellationGenerationByBaseConversation.delete(serializationKey);
        cancellationReasonByBaseConversation.delete(serializationKey);
      }
    },
    ...(options.harness.forkContext === undefined ? {} : {
      async forkContext(parent, request, signal) {
        if (!isAgentContextForkRequest(parent, request)) return { status: "failed", reason: "invalid_request" };
        const child = request.childConversationId;
        const key = responseSerializationKey(child, options.rollover);
        const parentKey = responseSerializationKey(parent, options.rollover);
        if (parentKey === key) return { status: "failed", reason: "invalid_request" };
        const source = activeBucketByBaseConversation.get(parentKey) ?? bucket(parent);
        const snapshot = { ...structuredClone(request), childConversationId: bucket(child) };
        return await serializeByKey(responseTailsByBaseConversation, key, () => options.harness.forkContext!(source, snapshot, signal));
      },
    }),
    ...(options.harness.importContext === undefined
      ? {}
      : {
        async importContext(conversationId: string, request) {
          const serializationKey = responseSerializationKey(conversationId, options.rollover);
          return await serializeByKey(responseTailsByBaseConversation, serializationKey, async () =>
            await options.harness.importContext!(bucket(conversationId), request));
        },
      }),
    async deliverVerbatim(
      conversationId: string,
      text: string,
      deliveryOptions?: { readonly idempotencyKey?: string },
    ): Promise<void> {
      const serializationKey = responseSerializationKey(conversationId, options.rollover);
      await serializeByKey(responseTailsByBaseConversation, serializationKey, async () => {
        // Bucket identically to respond() so the verbatim post lands under the same
        // history/session key a later reply on this conversation will resume.
        await options.harness.appendVerbatimTurn?.(bucket(conversationId), text, deliveryOptions);
      });
    },
    async respond(request: AgentRequestBase, stream: AgentMessageStream): Promise<AgentResponse> {
      const serializationKey = responseSerializationKey(request.conversationId, options.rollover);
      const admittedGeneration = cancellationGenerationByBaseConversation.get(serializationKey) ?? 0;
      try {
        return await serializeByKey(
          responseTailsByBaseConversation,
          serializationKey,
          async () => {
            const currentGeneration = cancellationGenerationByBaseConversation.get(serializationKey) ?? 0;
            if (currentGeneration !== admittedGeneration) {
              const cancellation = cancellationReasonByBaseConversation.get(serializationKey);
              throw new AgentResponseCancelledError("Cancelled while queued before the harness.", {
                ...(cancellation?.generation === currentGeneration && cancellation.reason !== undefined
                  ? { reason: cancellation.reason }
                  : {}),
              });
            }
            // A continuation carries an immutable origin history identity. If
            // that identity already has an explicit daily bucket, preserve it
            // even when synthesis runs on a later calendar day.
            const activeBucket = request.continuation !== undefined && hasDailyBucketSuffix(request.conversationId)
              ? request.conversationId
              : bucket(request.conversationId);
            activeBucketByBaseConversation.set(serializationKey, activeBucket);
            try {
              return await respondOnce(request, stream, activeBucket, serializationKey);
            } finally {
              if (activeBucketByBaseConversation.get(serializationKey) === activeBucket) {
                activeBucketByBaseConversation.delete(serializationKey);
              }
              pendingLiveInputByBaseConversation.delete(serializationKey);
            }
          },
        );
      } finally {
        if (!responseTailsByBaseConversation.has(serializationKey)) {
          cancellationGenerationByBaseConversation.delete(serializationKey);
          cancellationReasonByBaseConversation.delete(serializationKey);
        }
      }
    },
  };

  async function respondOnce(
    request: AgentRequestBase,
    stream: AgentMessageStream,
    bucketed: string,
    serializationKey: string,
  ): Promise<AgentResponse> {
    const runtimeEventStream = createRuntimeEventStream(stream);
    const boundary = request.continuation === undefined ? rolloverBoundaryForRequest({
      conversationId: request.conversationId,
      bucketedConversationId: bucketed,
      rollover: options.rollover,
      lastBucketByBaseConversation,
      now,
    }) : undefined;
    const notice = boundary !== undefined && options.rolloverNotice === true
      ? `${sessionRolloverNotice(boundary)}\n\n`
      : undefined;
    if (notice !== undefined) {
      markSilentTurnAlreadyVisible(request);
      runtimeEventStream.enqueueText(notice);
    }
    // Per-turn scratch: tool_timing arrives strictly before its tool_result and
    // is folded into that tool_call_completed rather than emitted on its own.
    // The tool's name is folded in the same way, carried over from its tool_use.
    const eventContext: StreamEventContext = { toolTimings: new Map(), toolNames: new Map(),
      web: request.conversationId.startsWith("web:") && request.metadata?.source === "web" };
    const emittedLiveInputIds = new Set<string>();
    // Per-turn scratch: which route actually answered, when that is not the one
    // the operator configured. Read from the router's own events rather than
    // from the result's `model`, which is bridge-set and optional.
    const routing: RoutingScratch = {};
    // Whether the last cost receipt forwarded for this turn was provisional.
    let provisionalReceipt: { readonly model?: string } | undefined;
    const response = await invoke({
      conversationId: bucketed,
      userMessage: request.text,
      ...(request.onLiveInputOwnership === undefined ? {} : { onLiveInputOwnership: request.onLiveInputOwnership }),
      abortSignal: request.abortSignal,
      ...(request.metadata === undefined ? {} : { metadata: request.metadata }),
      ...(request.captureSpeakerKind === undefined ? {} : { captureSpeakerKind: request.captureSpeakerKind }),
      ...(request.attachments === undefined ? {} : { attachments: request.attachments }),
      ...(request.toolEnvironment === undefined ? {} : { toolEnvironment: request.toolEnvironment }),
      ...(request.sender === undefined ? {} : { sender: request.sender }),
      // An empty array collapses to `undefined` so every downstream reader is a
      // single presence check rather than a length check.
      ...(request.precedingMessages === undefined || request.precedingMessages.length === 0
        ? {}
        : { precedingMessages: request.precedingMessages }),
      ...(request.surface === undefined ? {} : { surface: request.surface }),
      ...(request.replyTo === undefined ? {} : { replyTo: request.replyTo }),
      ...(request.continuation === undefined ? {} : { continuation: request.continuation }),
      ...(boundary === undefined ? {} : { sessionBoundary: boundary }),
      onEvent: (event) => {
        recordRoutingTransition(event, routing);
        if (isRecord(event) && event.type === "cost_accumulated") {
          const model = stringField(event, "model");
          provisionalReceipt = event.provisional === true ? (model === undefined ? {} : { model }) : undefined;
        }
        const liveInputEvents = liveInputActivityFromRuntimeEvent(
          event,
          pendingLiveInputByBaseConversation.get(serializationKey),
          emittedLiveInputIds,
        );
        if (liveInputEvents !== undefined) {
          for (const streamEvent of liveInputEvents) {
            runtimeEventStream.enqueueEvent(streamEvent);
          }
          return;
        }
        const streamEvent = streamEventFromRuntimeEvent(event, eventContext);
        if (streamEvent !== undefined) {
          runtimeEventStream.enqueueEvent(streamEvent);
        }
        const delta = assistantTextFromRuntimeEvent(event);
        if (delta.length > 0) {
          runtimeEventStream.enqueueText(delta);
        }
        // Commentary-phase narration appears in neither thinking nor the
        // answer; surface it transiently on the ephemeral status line.
        const commentary = commentaryTextFromRuntimeEvent(event);
        if (commentary.length > 0) {
          runtimeEventStream.enqueueStatus(commentary);
        }
      },
    });
    if (response.failure !== undefined) {
      try {
        // Error frames have no metadata slot. Reconcile the content-free summary
        // before throwing, so a lost live receipt is not lost with the response.
        const summary = response.metadata.summary;
        if (summary) {
          let partial = summary.upkeepAccountingPartial === true;
          const values = summary.upkeepAccounting;
          if (values !== undefined && !Array.isArray(values)) partial = true;
          for (const value of Array.isArray(values) ? values : []) {
            try {
              const accounting = parseForwardedUpkeepAccounting(value);
              if (accounting.runId !== summary.runId || accounting.conversationId !== summary.conversationId) { partial = true; continue; }
              runtimeEventStream.enqueueEvent({ type: "runtime_telemetry", kind: "continuity_upkeep", data: { accounting } });
            } catch { partial = true; }
          }
          if (partial) runtimeEventStream.enqueueEvent({ type: "runtime_telemetry", kind: "continuity_upkeep", data: { accountingPartial: true } });
        }
        await runtimeEventStream.flush();
      } catch { /* Recovery is best-effort; never replace the harness failure. */ }
      throw new ConversationHarnessFailureError(response.failure);
    }

    // A runtime can return an authoritative cost without repeating it as a
    // final stream receipt. The turn must not complete on a "so far" receipt
    // then: close it with the result's own receipt, in the existing shape.
    if (provisionalReceipt !== undefined) {
      const reconciled = usageUpdateFromSummary(response.metadata.summary?.usage, provisionalReceipt.model);
      if (reconciled !== undefined) runtimeEventStream.enqueueEvent(reconciled);
    }
    await runtimeEventStream.flush();

    const text = response.metadata?.turnDisposition === "silent"
      ? "" : composeResponseText(response.text, notice, routing);
    return {
      ...(text === undefined ? {} : { text }),
      metadata: { ...response.metadata },
    };
  }
}

/**
 * The run summary's own cost receipt as a `usage_update`, or undefined without
 * a recognized price (zero included) or explicit unknown. Token counters ride
 * along without the summary requests' own counters, which the usage includes
 * for billing but which are not context occupancy.
 */
function usageUpdateFromSummary(usage: unknown, model: string | undefined): AgentStreamEvent | undefined {
  if (!isRecord(usage)) return undefined;
  const price = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
  const total = usage.cost_usd === null ? null : price(usage.cost_usd);
  if (total === undefined) return undefined;
  const known = total === null ? price(usage.known_cost_usd) : undefined;
  const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  const summaries = isRecord(usage.compaction) ? usage.compaction : {};
  const own = (key: string, value: number | undefined) => value === undefined ? undefined : Math.max(0, value - (count(summaries[key]) ?? 0));
  const counters = [own("input_tokens", count(usage.input_tokens)), own("output_tokens", count(usage.output_tokens)),
    own("cache_read_tokens", count(usage.cache_read_tokens)),
    own("cache_write_tokens", count(usage.cache_write_tokens) ?? count(usage.cache_creation_tokens))];
  const tokens = counters.some((value) => value !== undefined)
    ? { input: counters[0] ?? 0, output: counters[1] ?? 0, cacheRead: counters[2] ?? 0, cacheCreation: counters[3] ?? 0 }
    : undefined;
  return {
    type: "usage_update",
    ...(model === undefined ? {} : { model }),
    cumulativeUsd: total,
    ...(known === undefined ? {} : { knownCostUsd: known }),
    ...(tokens === undefined ? {} : { tokens }),
  };
}

/** What `respondOnce` learns about a turn's routing from the router's events. */
interface RoutingScratch {
  /** `from` of the FIRST transition: the route the operator configured. */
  configuredModel?: string;
  /** `model` of the completion: the route that actually answered. */
  answeredByModel?: string;
  /** Classified cause of the most recent transition, when the router named one. */
  reason?: string;
}

/**
 * Record a routing transition from a raw runtime event.
 *
 * Only a genuine route change is tracked. A same-model retry emits
 * `provider_retry_started` and no completion, so a run that recovered on its
 * configured primary leaves this scratch empty and produces no note.
 */
function recordRoutingTransition(event: unknown, routing: RoutingScratch): void {
  if (!isRecord(event)) {
    return;
  }
  if (event.type === "provider_failover_started") {
    const from = stringField(event, "from");
    // First one wins: a multi-hop chain reports the route the operator asked
    // for, not the intermediate hop it failed through.
    if (from !== undefined && routing.configuredModel === undefined) {
      routing.configuredModel = from;
    }
    const reason = stringField(event, "reason");
    if (reason !== undefined) {
      routing.reason = reason;
    }
    return;
  }
  if (event.type === "provider_failover_completed") {
    const model = stringField(event, "model");
    if (model !== undefined) {
      routing.answeredByModel = model;
    }
  }
}

/**
 * Compose the text delivered to the channel: the optional rollover notice, the
 * model's answer, and — when the run did not execute on its configured route —
 * one line naming what actually answered.
 *
 * The note is suppressed for a `NOTHING_TO_REPORT` turn. `classifyNotifySuppression`
 * matches the whole text or its FINAL line, so appending after the sentinel would
 * silently convert a suppressed cron/webhook run into a delivered one. A run with
 * nothing to report also has no output to attribute.
 */
function composeResponseText(
  text: string | undefined,
  notice: string | undefined,
  routing: RoutingScratch,
): string | undefined {
  if (text === undefined) {
    return undefined;
  }
  const withNotice = notice === undefined ? text : `${notice}${text}`;
  const { configuredModel, answeredByModel, reason } = routing;
  if (
    answeredByModel === undefined
    || configuredModel === undefined
    || answeredByModel === configuredModel
    || suppressesNotification(withNotice)
  ) {
    return withNotice;
  }
  const cause = reason === undefined ? "" : ` (${reason})`;
  return `${withNotice}\n\n⚠️ Answered by ${answeredByModel}, not the configured ${configuredModel}${cause}.`;
}

function liveInputActivityFromRuntimeEvent(
  event: unknown,
  pending: ReadonlyMap<string, PendingLiveInputActivity> | undefined,
  emittedInputIds: Set<string>,
): readonly [
  Extract<AgentStreamEvent, { type: "tool_call_started" }>,
  Extract<AgentStreamEvent, { type: "tool_call_completed" }>,
] | undefined {
  if (!isRecord(event) || event.type !== "live_input_applied") return undefined;
  const inputId = stringField(event, "inputId");
  if (inputId === undefined || emittedInputIds.has(inputId)) return undefined;
  emittedInputIds.add(inputId);

  const activity = pending?.get(inputId);
  const receivedAt = stringField(event, "receivedAt") ?? activity?.receivedAt;
  const name = formatLiveInputActivityLine(activity?.text ?? "");
  const id = `live-input:${inputId}`;
  const metadata = {
    liveInput: true,
    synthetic: true,
    inputId,
    ...(receivedAt === undefined ? {} : { receivedAt }),
  };
  return [
    { type: "tool_call_started", id, name, metadata },
    {
      type: "tool_call_completed",
      id,
      name,
      content: "Consumed by current run",
      metadata,
    },
  ];
}

export function assistantTextFromRuntimeEvent(event: unknown): string {
  if (!isRecord(event) || event.type !== "assistant") {
    return "";
  }
  const message = event.message;
  if (!isRecord(message) || !Array.isArray(message.content)) {
    return "";
  }
  let text = "";
  for (const block of message.content) {
    if (isRecord(block) && block.type === "text" && stringField(block, "phase") !== "commentary" && typeof block.text === "string") {
      text += block.text;
    }
  }
  return text;
}

async function serializeByKey<T>(
  tails: Map<string, Promise<void>>,
  key: string,
  task: () => Promise<T>,
): Promise<T> {
  const previous = tails.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const next = previous.catch(() => undefined).then(() => current);
  tails.set(key, next);
  await previous.catch(() => undefined);
  try {
    return await task();
  } finally {
    release();
    if (tails.get(key) === next) {
      tails.delete(key);
    }
  }
}

/**
 * Per-turn state threaded through the mapper. `toolTimings` collects
 * tool_timing events (tool_use_id → execution_ms) so the duration can be
 * stamped onto the matching tool_call_completed instead of surfacing as a
 * separate event; entries are consumed on use.
 *
 * `toolNames` does the same for the tool's name, which the raw `tool_result`
 * block does not carry. Without it a consumer cannot tell WHICH tool finished —
 * and a subagent launch that failed before the runtime ever spawned a child has
 * no lifecycle bookend either, so its activity header would never settle and a
 * rejected `Agent` call would read as one still running.
 */
interface StreamEventContext {
  readonly web?: boolean;
  readonly toolTimings?: Map<string, number>;
  readonly toolNames?: Map<string, string>;
}

/**
 * Raw runtime event kinds that ride through as the generic runtime_telemetry
 * variant. Deliberately an allowlist, not a catch-all: other unmapped runtime
 * events (bridge-specific `system`/`result` payloads, …) stay off the channel
 * stream as before.
 */
const RUNTIME_TELEMETRY_KINDS = new Set([
  "assistant_message_boundary",
  "cache_hit",
  "cache_miss",
  "capabilities_resolved",
  "context_compaction",
  "context_usage",
  "provider_bridge_latency",
  "provider_execution_config",
  "run_config",
  "session_boundary",
  "continuity_pack_injected",
  "continuity_pack_skipped",
  "continuity_upkeep",
  "continuity_upkeep_dispatch",
]);

// Also protect restored tool events and nameless completion frames before
// operator transport sizing/truncation. Do not edit the parent's session.
function observerPayload(tool: string | undefined, payload: unknown) {
  return tool === undefined || isDelegationTool(tool) ? operatorDelegationValue(payload) : payload;
}

export function streamEventFromRuntimeEvent(
  event: unknown,
  context?: StreamEventContext,
): AgentStreamEvent | undefined {
  if (!isRecord(event)) {
    return undefined;
  }
  // Subagent activity rides the existing tool-call events rather than a new
  // union variant: only four event types are field-reducible on the operator
  // wire, so a new variant would collapse to an `oversized_event` marker on
  // exactly the payloads worth seeing. `subagent.id` is the canonical parent
  // tool-use id, while a provider's own task/thread id stays in `nativeId`.
  // Activity ids arrive pre-namespaced from that canonical id because both the
  // TUI and the web store key tool state flatly on the id. This branch is
  // required rather than optional:
  // the pi-shaped mapping below reconstructs events from raw blocks and copies
  // no metadata, so `metadata.subagent` has no other way through.
  if (event.type === "subagent_activity") {
    const phase = stringField(event, "phase");
    if (phase === "message") {
      const thought = context?.web && event.kind === "thinking" ? operatorThought(event) : undefined;
      const subagentId = isRecord(event.subagent) ? stringField(event.subagent, "id") : undefined;
      if (!thought || event.id !== thought.id || !subagentId || Buffer.byteLength(subagentId) > 256) return undefined;
      const data = { subagentId, thought };
      return Buffer.byteLength(JSON.stringify(data)) <= 24 * 1024 - 128
        ? { type: "runtime_telemetry", kind: "subagent_thought", data } : undefined;
    }
    if (
      phase !== "agent_started"
      && phase !== "started"
      && phase !== "completed"
      && phase !== "agent_completed"
    ) {
      return undefined;
    }
    const id = stringField(event, "id");
    if (id === undefined || !isRecord(event.subagent) || stringField(event.subagent, "id") === undefined) {
      return undefined;
    }
    const name = stringField(event, "name") ?? stringField(event.subagent, "name") ?? "subagent";
    // The two bookends describe the subagent itself, not a tool it ran. Flag
    // them here so every renderer can tell a lifecycle event from real activity
    // by reading one field, instead of pattern-matching the `agent:<callId>` id
    // format in four packages that would each drift independently.
    const lifecycle = phase === "agent_started" || phase === "agent_completed";
    const metadata = {
      // Preserve the complete provider-neutral object, including optional
      // nativeId/agentPath metadata; consumers group only by its canonical id.
      subagent: operatorDelegationValue(event.subagent),
      synthetic: true,
      ...(lifecycle ? { subagentLifecycle: true } : {}),
    };
    // Never use a raw child invocation/result as fallback when withheld. The
    // existing interactive AskUser row has its own structured protocol.
    const display = context?.web && !lifecycle && !name.endsWith("▸AskUser");
    const preview = display ? operatorToolPreview(event) : undefined;
    const label = preview?.toolName ?? preview?.stepName;
    const displayName = label ? `${name.slice(0, name.indexOf("▸") + 1)}${label}` : name;
    if (phase === "started" || phase === "agent_started") {
      return {
        type: "tool_call_started",
        id,
        name: displayName,
        ...(preview?.argsSummary ? { arguments: preview.argsSummary } : {}),
        ...(!display && hasOwn(event, "arguments") ? { arguments: operatorDelegationArguments(event.arguments) } : {}),
        metadata,
      };
    }
    return {
      type: "tool_call_completed",
      id,
      name: displayName,
      ...(preview?.argsSummary ? { arguments: preview.argsSummary } : {}),
      ...(!event.isError && preview?.diffExcerpt ? { diffExcerpt: preview.diffExcerpt } : {}),
      ...(display ? (preview?.resultPreview ? { content: preview.resultPreview } : {})
        : hasOwn(event, "content") ? { content: operatorDelegationValue(event.content) } : {}),
      ...(typeof event.isError === "boolean" ? { isError: event.isError } : {}),
      ...(typeof event.executionMs === "number" ? { executionMs: event.executionMs } : {}),
      metadata,
    };
  }
  if (event.type === "runtime_warning") {
    const message = stringField(event, "message");
    if (message === undefined) {
      return undefined;
    }
    const warningKind = stringField(event, "warning_kind");
    return {
      type: "runtime_warning",
      message,
      ...(warningKind === undefined ? {} : { warningKind }),
    };
  }
  if (event.type === "tool_update") {
    const id = stringField(event, "tool_use_id");
    if (id === undefined) {
      return undefined;
    }
    const name = stringField(event, "name");
    return {
      type: "tool_call_progress",
      id,
      ...(name === undefined ? {} : { name }),
      ...(hasOwn(event, "partial_result") ? { partialResult: observerPayload(name ?? context?.toolNames?.get(id), event.partial_result) } : {}),
    };
  }
  if (event.type === "tool_timing") {
    const id = stringField(event, "tool_use_id");
    if (id !== undefined && typeof event.execution_ms === "number") {
      context?.toolTimings?.set(id, event.execution_ms);
    }
    return undefined;
  }
  if (event.type === "cost_accumulated") {
    const model = stringField(event, "model");
    // A provisional ("so far") receipt crosses as its cost only, marked
    // `provisional`: its billing counters include summary requests, which live
    // consumers would otherwise read as context occupancy, and its cost is a
    // certified total only once a final receipt replaces it.
    const tokens = event.provisional !== true && isRecord(event.tokens)
      ? {
          input: numberOrZero(event.tokens.input),
          output: numberOrZero(event.tokens.output),
          cacheRead: numberOrZero(event.tokens.cacheReadTokens),
          cacheCreation: numberOrZero(event.tokens.cacheCreationTokens),
        }
      : undefined;
    return {
      type: "usage_update",
      ...(model === undefined ? {} : { model }),
      ...(event.provisional === true ? { provisional: true as const } : {}),
      ...(event.cumulativeUsd === null || typeof event.cumulativeUsd === "number" ? { cumulativeUsd: event.cumulativeUsd } : {}),
      ...(event.cumulativeUsd === null && typeof event.knownCostUsd === "number" && Number.isFinite(event.knownCostUsd) && event.knownCostUsd >= 0 ? { knownCostUsd: event.knownCostUsd } : {}),
      ...(tokens === undefined ? {} : { tokens }),
      ...(event.provisional !== true && Number.isSafeInteger(event.contextTokens) && Number(event.contextTokens) >= 0 ? { contextTokens: Number(event.contextTokens) } : {}),
    };
  }
  if (
    event.type === "provider_request_started" ||
    event.type === "provider_request_completed" ||
    event.type === "provider_failover_started" ||
    event.type === "provider_failover_completed" ||
    event.type === "provider_retry_started"
  ) {
    const kind = event.type.replace("provider_", "") as
      | "request_started"
      | "request_completed"
      | "failover_started"
      | "failover_completed"
      | "retry_started";
    const model = stringField(event, "model");
    const from = stringField(event, "from");
    const to = stringField(event, "to");
    // The router emits `reason: null` when it could not classify the failure;
    // stringField already drops that, so renderers only ever see a real subkind.
    const reason = stringField(event, "reason");
    return {
      type: "provider_status",
      kind,
      ...(model === undefined ? {} : { model }),
      ...(from === undefined ? {} : { from }),
      ...(to === undefined ? {} : { to }),
      ...(reason === undefined ? {} : { reason }),
      ...(typeof event.attemptIndex === "number" ? { attemptIndex: event.attemptIndex } : {}),
      ...(typeof event.retryIndex === "number" ? { retryIndex: event.retryIndex } : {}),
      ...(typeof event.durationMs === "number" ? { durationMs: event.durationMs } : {}),
      ...(typeof event.cancelled === "boolean" ? { cancelled: event.cancelled } : {}),
    };
  }
  if (event.type === "memory_recalled") {
    const source = stringField(event, "source");
    return {
      type: "memory_recalled",
      ...(source === undefined ? {} : { source }),
      ...(typeof event.bytes === "number" ? { bytes: event.bytes } : {}),
    };
  }
  if (event.type === "context_compaction_progress") {
    const progress = parseCompactionProgress(event.progress);
    if (!progress || (event.trigger !== "proactive" && event.trigger !== "overflow")) return undefined;
    return { type: "runtime_telemetry", kind: "context_compaction", data: {
      operationId: progress.operationId, status: "running", sdk: "pi", trigger: event.trigger, progress,
    } };
  }
  if (typeof event.type === "string" && RUNTIME_TELEMETRY_KINDS.has(event.type)) {
    if (event.type === "continuity_upkeep" || event.type === "continuity_upkeep_dispatch") {
      const data: Record<string, unknown> = {};
      if (event.accounting !== undefined) {
        try { data.accounting = forwardedUpkeepAccounting(event.accounting); } catch { return undefined; }
      }
      if (["valid", "invalid", "uncertain", "skipped"].includes(String(event.status))) data.status = event.status;
      if (typeof event.providerInvoked === "boolean") data.providerInvoked = event.providerInvoked;
      return { type: "runtime_telemetry", kind: "continuity_upkeep", data };
    }
    const { type, ...data } = event;
    return { type: "runtime_telemetry", kind: type, data };
  }
  if (event.type !== "assistant" && event.type !== "user") {
    return undefined;
  }
  const message = event.message;
  if (!isRecord(message) || !Array.isArray(message.content)) {
    return undefined;
  }
  for (const block of message.content) {
    if (!isRecord(block)) {
      continue;
    }
    if (event.type === "assistant") {
      const thought = thoughtTextFromBlock(block);
      if (thought !== undefined) {
        return { type: "assistant_thought", text: thought };
      }
      if (block.type === "tool_use") {
        const id = stringField(block, "id");
        const name = stringField(block, "name");
        if (id !== undefined && name !== undefined) {
          context?.toolNames?.set(id, name);
          const history = toolHistoryEventMetadata(block.history);
          return {
            type: "tool_call_started",
            id,
            name,
            ...(hasOwn(block, "input") ? { arguments: isDelegationTool(name) ? operatorDelegationArguments(block.input) : block.input } : {}),
            ...(history === undefined ? {} : { history }),
          };
        }
      }
    }
    if (event.type === "user" && block.type === "tool_result") {
      const id = stringField(block, "tool_use_id") ?? stringField(block, "tool_call_id");
      if (id !== undefined) {
        const executionMs = context?.toolTimings?.get(id);
        if (executionMs !== undefined) {
          context?.toolTimings?.delete(id);
        }
        const name = context?.toolNames?.get(id);
        if (name !== undefined) {
          context?.toolNames?.delete(id);
        }
        const history = toolHistoryEventMetadata(block.history);
        const structuredContent = structuredContentFromToolResult(block.raw_result, name);
        return {
          type: "tool_call_completed",
          id,
          ...(name === undefined ? {} : { name }),
          ...(hasOwn(block, "content") ? { content: observerPayload(name, block.content) } : {}),
          ...(structuredContent === undefined ? {} : { structuredContent: observerPayload(name, structuredContent) }),
          ...(typeof block.is_error === "boolean" ? { isError: block.is_error } : {}),
          ...(executionMs === undefined ? {} : { executionMs }),
          ...(history === undefined ? {} : { history }),
        };
      }
    }
  }
  return undefined;
}

/**
 * Maximum serialized size of a forwarded `structuredContent`. The pi bridge already
 * bounds the whole raw MCP result, but that ceiling is far larger than anything a
 * renderer needs; this keeps a chatty MCP tool from inflating every persisted tool-call
 * part and every operator-wire frame. Oversized payloads are dropped, not truncated —
 * a half-serialized object is worse than none, because consumers parse it as structure.
 */
const MAX_STRUCTURED_CONTENT_CHARS = 16_000;

/**
 * Lift a bounded machine-readable result out of the transcript block's raw result.
 *
 * The pi bridge stores the untouched MCP payload at `raw_result.details.raw`
 * (`turn/src/tools/pi-tools.js`), while `content` keeps only the
 * flattened text. `content` is therefore lossy for any tool whose real answer is
 * structured — AskUser's `interactionId`/`answered` live nowhere else — so consumers
 * that must reason about the outcome read this instead of parsing prose.
 *
 * Returns undefined when the tool returned no structured payload, when the bridge
 * replaced an oversized raw result with its truncation marker, or when the payload
 * exceeds MAX_STRUCTURED_CONTENT_CHARS.
 */
function structuredContentFromToolResult(rawResult: unknown, toolName?: string): unknown {
  if (!isRecord(rawResult)) return undefined;
  let details: unknown;
  try {
    details = rawResult.details;
  } catch {
    return undefined;
  }
  if (!isRecord(details)) return undefined;
  const processJobReceipt = processJobStartReceipt(details, toolName);
  if (processJobReceipt !== undefined) return processJobReceipt;
  let raw: unknown;
  try {
    raw = details.raw;
  } catch {
    return undefined;
  }
  // `compactRawMcpResult` swaps an oversized payload for {truncated, preview, ...};
  // that marker carries no structuredContent, so this falls through to undefined.
  if (!isRecord(raw)) return undefined;
  let structuredContent: unknown;
  try {
    structuredContent = raw.structuredContent;
  } catch {
    return undefined;
  }
  if (structuredContent === undefined || structuredContent === null) return undefined;
  let serialized: string;
  try {
    serialized = JSON.stringify(structuredContent) ?? "";
  } catch {
    // Cyclic or otherwise unserializable: it cannot survive the wire regardless.
    return undefined;
  }
  return serialized.length > MAX_STRUCTURED_CONTENT_CHARS ? undefined : structuredContent;
}

const PROCESS_JOB_OUTCOME_KEYS = [
  "status",
  "code",
  "retryable",
  "attempts",
  "durationMs",
  "bytes",
  "truncated",
  "exitCode",
  "signal",
  "timedOut",
  "background",
  "job_id",
  "state",
  "started_at",
] as const;

const canonicalIsoTimestamp = (value: unknown): value is string => {
  if (typeof value !== "string") return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value;
};

const isPlainRecord = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  try {
    const prototype = Object.getPrototypeOf(value) as unknown;
    return prototype === Object.prototype || prototype === null;
  } catch {
    return false;
  }
};

/**
 * Recognize only the host-authored successful background handoff from Exec/Bash.
 * The Bash tool historically adds `legacyTimeoutUsed: true` after the shared
 * handoff when its supported deprecated timeout parameter was used; that exact
 * extension is admitted but deliberately omitted from the canonical receipt.
 */
function processJobStartReceipt(
  details: Record<string, unknown>,
  toolName: string | undefined,
): Record<string, unknown> | undefined {
  if (!["Exec", "Bash", "Agent", "AgentManage"].includes(toolName ?? "")) return undefined;
  try {
    if (details.tool !== toolName || !isPlainRecord(details.outcome)) return undefined;
    const outcome = details.outcome;
    const actualKeys = Object.keys(outcome);
    const allowedKeys: readonly string[] = [
      ...PROCESS_JOB_OUTCOME_KEYS,
      "max_runtime_ms", "queue_position", "queue_deadline_at",
      ...(toolName === "Bash" ? ["legacyTimeoutUsed"] : []),
    ];
    if (!PROCESS_JOB_OUTCOME_KEYS.every((key) => hasOwn(outcome, key))
      || actualKeys.some((key) => !allowedKeys.includes(key))) return undefined;
    if (outcome.status !== "ok"
      || outcome.code !== "background_started"
      || outcome.retryable !== false
      || outcome.attempts !== 1
      || typeof outcome.durationMs !== "number"
      || !Number.isFinite(outcome.durationMs)
      || outcome.durationMs < 0
      || outcome.bytes !== 0
      || outcome.truncated !== false
      || outcome.exitCode !== null
      || outcome.signal !== null
      || outcome.timedOut !== false
      || outcome.background !== true
      || typeof outcome.job_id !== "string"
      || outcome.job_id.trim().length === 0
      || outcome.job_id.length > 256
      || (outcome.state !== "queued" && outcome.state !== "starting" && outcome.state !== "running")
      || (outcome.started_at !== null && !canonicalIsoTimestamp(outcome.started_at))) return undefined;
    if (hasOwn(outcome, "max_runtime_ms")
      && (!Number.isSafeInteger(outcome.max_runtime_ms) || Number(outcome.max_runtime_ms) <= 0)) return undefined;
    if (hasOwn(outcome, "queue_position")
      && (outcome.state !== "queued" || !Number.isSafeInteger(outcome.queue_position) || Number(outcome.queue_position) < 1)) return undefined;
    if (hasOwn(outcome, "queue_deadline_at")
      && (outcome.state !== "queued" || !canonicalIsoTimestamp(outcome.queue_deadline_at))) return undefined;
    if (hasOwn(outcome, "legacyTimeoutUsed")
      && (toolName !== "Bash" || outcome.legacyTimeoutUsed !== true)) return undefined;
    const expectedLength = PROCESS_JOB_OUTCOME_KEYS.length
      + (hasOwn(outcome, "max_runtime_ms") ? 1 : 0)
      + (hasOwn(outcome, "queue_position") ? 1 : 0)
      + (hasOwn(outcome, "queue_deadline_at") ? 1 : 0)
      + (hasOwn(outcome, "legacyTimeoutUsed") ? 1 : 0);
    if (actualKeys.length !== expectedLength) return undefined;
    return {
      schema: "mono-agent.process-job-start-receipt.v1",
      jobId: outcome.job_id,
      tool: toolName,
      state: outcome.state,
      startedAt: outcome.started_at,
      ...(hasOwn(outcome, "max_runtime_ms") ? { maxRuntimeMs: outcome.max_runtime_ms } : {}),
    };
  } catch {
    return undefined;
  }
}

function toolHistoryEventMetadata(value: unknown): NonNullable<
  Extract<AgentStreamEvent, { readonly type: "tool_call_started" }>['history']
> | undefined {
  if (
    !isRecord(value)
    || (value.persistence !== "persisted" && value.persistence !== "deferred" && value.persistence !== "failed")
    || value.untrusted !== true
  ) {
    return undefined;
  }
  const terminalState = stringField(value, "terminalState");
  const allowedTerminal = terminalState !== undefined
    && ["success", "rejected", "error", "exit_nonzero", "timeout", "signal", "cancelled", "interrupted"].includes(terminalState)
    ? terminalState as NonNullable<Extract<AgentStreamEvent, { readonly type: "tool_call_completed" }>['history']>["terminalState"]
    : undefined;
  const artifacts = Array.isArray(value.artifactReferences)
    ? value.artifactReferences.flatMap((item) => isRecord(item) && typeof item.id === "string" && typeof item.available === "boolean"
      ? [{ id: item.id, available: item.available }]
      : [])
    : undefined;
  const recordId = stringField(value, "recordId");
  const errorCode = stringField(value, "errorCode");
  return {
    ...(recordId === undefined ? {} : { recordId }),
    ...(typeof value.sequence === "number" && Number.isSafeInteger(value.sequence) ? { sequence: value.sequence } : {}),
    persistence: value.persistence,
    ...(allowedTerminal === undefined ? {} : { terminalState: allowedTerminal }),
    ...(typeof value.truncated === "boolean" ? { truncated: value.truncated } : {}),
    ...(typeof value.originalBytes === "number" ? { originalBytes: value.originalBytes } : {}),
    ...(typeof value.retainedBytes === "number" ? { retainedBytes: value.retainedBytes } : {}),
    ...(artifacts === undefined || artifacts.length === 0 ? {} : { artifactReferences: artifacts }),
    ...(errorCode === undefined ? {} : { errorCode }),
    untrusted: true,
  };
}

function createRuntimeEventStream(stream: AgentMessageStream): {
  enqueueText(delta: string): void;
  enqueueEvent(event: AgentStreamEvent): void;
  enqueueStatus(text: string): void;
  flush(): Promise<void>;
} {
  // A serialized promise chain preserves the order of text deltas and events
  // while letting the runtime's onEvent stay synchronous. Each delta is appended
  // immediately (no microtask batching) so SSE consumers like Open WebUI receive
  // tokens as they are produced rather than in coalesced bursts; the SSE adapter
  // itself disables Nagle so each chunk leaves the socket promptly.
  let chain = Promise.resolve();
  let firstError: unknown;
  function enqueue(operation: () => Promise<void>): void {
    chain = chain
      .then(async () => {
        if (firstError !== undefined) {
          return;
        }
        await operation();
      })
      .catch((error: unknown) => {
        if (firstError === undefined) {
          firstError = error;
        }
      });
  }
  return {
    enqueueText(delta: string): void {
      if (delta.length === 0) {
        return;
      }
      enqueue(async () => {
        await stream.append(delta);
      });
    },
    enqueueEvent(event: AgentStreamEvent): void {
      enqueue(async () => {
        if (typeof stream.event === "function") {
          await stream.event(event);
          return;
        }
        if (event.type === "assistant_thought" && typeof stream.status === "function") {
          await stream.status(event.text);
        }
      });
    },
    enqueueStatus(text: string): void {
      if (typeof stream.status !== "function") {
        return;
      }
      enqueue(async () => {
        await stream.status?.(text);
      });
    },
    async flush(): Promise<void> {
      await chain;
      if (firstError !== undefined) {
        throw firstError;
      }
    },
  };
}

/**
 * Only genuine `thinking`-typed blocks are model reasoning. A `text` block
 * tagged `phase:"commentary"` (tool-preamble narration like "inspecting glob
 * results") is deliberately NOT a thought — it goes to the ephemeral status
 * line instead (see {@link commentaryTextFromRuntimeEvent}) so the thinking
 * cell (and its chars/duration stats) reflects pure reasoning. This also
 * matches replay, where classifyAssistantContent counts only thinking-typed
 * blocks as the thinking category.
 */
function thoughtTextFromBlock(block: Record<string, unknown>): string | undefined {
  if (block.type === "thinking") {
    return stringField(block, "text") ?? stringField(block, "thinking") ?? stringField(block, "content");
  }
  return undefined;
}

/**
 * Commentary-phase text out of an assistant runtime event: tool-preamble
 * narration that belongs in neither the thinking stream nor the answer text
 * ({@link assistantTextFromRuntimeEvent} already excludes it there). Routed
 * to the stream's ephemeral `status` callback so the operator still sees the
 * progress transiently.
 */
function commentaryTextFromRuntimeEvent(event: unknown): string {
  if (!isRecord(event) || event.type !== "assistant") {
    return "";
  }
  const message = event.message;
  if (!isRecord(message) || !Array.isArray(message.content)) {
    return "";
  }
  let text = "";
  for (const block of message.content) {
    if (isRecord(block) && block.type === "text" && stringField(block, "phase") === "commentary" && typeof block.text === "string") {
      text += block.text;
    }
  }
  return text;
}

function stringField(value: Record<string, unknown>, field: string): string | undefined {
  const candidate = value[field];
  return typeof candidate === "string" && candidate.length > 0 ? candidate : undefined;
}

function numberOrZero(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function hasOwn(value: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Append a local-date bucket (`#YYYY-MM-DD`) to a conversationId under the
 * "daily" rollover policy. Idempotent — re-bucketing within the same day is a
 * no-op — and a passthrough when rollover is off. Exported for unit testing.
 */
export function bucketConversationId(
  conversationId: string,
  rollover: SessionRollover | undefined,
  timezone: string | undefined,
  now: () => Date,
): string {
  if (rollover !== "daily") {
    return conversationId;
  }
  const baseConversationId = stripDailyBucketSuffix(conversationId);
  const suffix = `#${formatRolloverDay(now(), timezone)}`;
  return baseConversationId.endsWith(suffix) ? baseConversationId : `${baseConversationId}${suffix}`;
}

function responseSerializationKey(conversationId: string, rollover: SessionRollover | undefined): string {
  return rollover === "daily" ? stripDailyBucketSuffix(conversationId) : conversationId;
}

function rolloverBoundaryForRequest(input: {
  readonly conversationId: string;
  readonly bucketedConversationId: string;
  readonly rollover: SessionRollover | undefined;
  readonly lastBucketByBaseConversation: Map<string, string>;
  readonly now: () => Date;
}): ConversationHarnessSessionBoundary | undefined {
  if (input.rollover !== "daily") {
    return undefined;
  }
  const baseConversationId = stripDailyBucketSuffix(input.conversationId);
  const previousConversationId = input.lastBucketByBaseConversation.get(baseConversationId);
  input.lastBucketByBaseConversation.set(baseConversationId, input.bucketedConversationId);
  if (previousConversationId === undefined || previousConversationId === input.bucketedConversationId) {
    return undefined;
  }
  return {
    type: "session_boundary",
    kind: "rollover",
    context: "reconstructed",
    conversationId: input.bucketedConversationId,
    baseConversationId,
    previousConversationId,
    timestamp: input.now().toISOString(),
  };
}

function sessionRolloverNotice(boundary: ConversationHarnessSessionBoundary): string {
  return `New session bucket started: ${boundary.conversationId}.`;
}

function formatRolloverDay(date: Date, timezone: string | undefined): string {
  // en-CA renders as YYYY-MM-DD. Fall back to the system-local date when the
  // configured timezone is invalid rather than throwing on a hot path.
  try {
    return new Intl.DateTimeFormat("en-CA", {
      ...(timezone === undefined ? {} : { timeZone: timezone }),
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(date);
  } catch {
    return new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
  }
}
