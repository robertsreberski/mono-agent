import { UploadDispatch } from "./upload-dispatch.js";
import { BrowserDispatch, browserRevoked, browserUnavailable, computerUnavailable, dispatchUnavailable, type BrowserFence } from "./browser-admission.js";
import { AgentEntry, agentEntryRefused, type AgentEntryCapability, type AgentEntryFence } from "./agent-entry.js";
import type { BrowserRelay, BrowserTurnScope } from "./browser-relay/relay.js";
import type { WebCompactionPreview } from "./contracts.js";
import { SETTINGS_V2_FIELDS, type SettingsV2Group, type SettingsV2PreviewInput } from "@mono-agent/channel-operator/client";
import type { ManagedSettingsStatus, SettingsEligibility, SettingsRestoreReview, SettingsSaveRequest, SettingsV2RestoreReview, SettingsV2SaveRequest, WebManagedSettingsController } from "./managed-settings.js";
import { AGENT_SETTINGS_ERRORS, parseAgentSettingsPreviewInput, parseAgentSettingsSaveInput, type AgentSettingsPreviewInput, type AgentSettingsSaveInput } from "@mono-agent/channel-operator/client";
import type { StoredWebConsoleAppearance } from "./console-appearance.js";
import type { WebConsoleTimeAction, WebConsoleTimeActivity, WebConsoleTimeDeviceRequest, WebConsoleTimeDeviceResponse, WebConsoleTimeReport, WebConsoleTimeTracking, WebUsageAnalyticsQuery } from "./contracts.js";
import { parseCredentialRequest, parseCredentialSaveRequest, type CredentialRequest, type CredentialSaveRequest } from "@mono-agent/channel-operator/client";
import { parseCapabilityActionInput, parseCapabilityActionSaveInput, type CapabilityActionInput, type CapabilityActionSaveInput } from "@mono-agent/channel-operator/client";
import type { CapabilitySetupSnapshot } from "@mono-agent/channel-operator/client";
import { constants as fsConstants } from "node:fs";
import { open as openAttachment } from "node:fs/promises";
import { PDF_LIMITS, pdfConversation, pdfFilename, pdfImagePixels, pdfMayDraw, type PdfImage, type PdfAttachment, type PdfPicture } from "./pdf-model.js";
import { planPdfWorker, renderPdfWorker } from "./pdf-worker-client.js";
import { findPdfBrowser } from "./pdf-browser.js";
import { drawPdfPictures } from "./pdf-visuals.js";
import { DEFAULT_WEB_THEME, type WebTheme } from "./appearance-contract.js";
import { fileURLToPath } from "node:url";
import { loadVoiceConfig, type WebVoiceConfig } from "./voice-config.js";
import { WebTranscriptions, WEB_VOICE_LIMITS, type VoiceOperation } from "./transcription.js";
import { dataLayers, isUpkeepTelemetry, upkeepTelemetryData } from "./message-cost.js";
import { type ProcessJobWakeRecovery } from "./process-job-wake-recovery.js";
import { detectLocalProvider } from "./local-provider-detection.js";
import type { ProviderUsageId, ProviderUsageSnapshot, ProviderUsageHistoryQuery } from "@mono-agent/contracts";
import type { WebCancelOrigin, WebExternalConversationChannel } from "./contracts.js";
import { validateAgentLogo, type AgentLogo } from "./agent-logo.js";
import { assertBranchReady, operatorBranchSummary, type AgentBranchInput, type BranchDispatch, type BranchMode, type BranchSummaryStrategy, type CreateBranchInput } from "./branches.js";
import { readHarnessConversations } from "./console-tools.js";
import type { WebConsoleToolScope, ConsoleToolScope, ConsoleToolOperation, ExternalConsoleToolScope } from "./console-tools.js";
import type { ExternalConversationObservation } from "./external-conversations.js";
import type { ExternalTurnContext } from "./store.js";
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { rename, unlink, writeFile } from "node:fs/promises";

import {
  AGENT_CONTEXT_IMPORT_MAX_TEXT_BYTES,
  type AgentCompactionProgress,
  AGENT_CONTEXT_IMPORT_SYSTEM_PROVENANCE,
  AGENT_LIVE_INPUT_MAX_CHARACTERS,
  DEFAULT_AGENT_ATTACHMENT_MAX_BYTES,
  DEFAULT_AGENT_ATTACHMENT_MIME_ALLOWLIST,
  canonicalizeAgentAttachmentMimeType,
  type AgentReplyPart,
  createChannelUserCancelReason,
  isChannelUserCancelReason,
  type AgentAttachment,
  type AgentMcpAppHostRequest,
  type AgentMcpAppResource,
  type AgentReplyAttachmentPart,
  type AgentStreamWireFrame,
  type ChannelAskAnswer,
  type ChannelAskSnapshot,
  type ChannelAskSubmissionResult,
  processJobPublicError,
  type ProcessJobProjection,
  type ProviderAuthSessionInput,
  type ProviderAuthSessionSnapshot,
  type ProviderAuthSessionStartInput,
  type ProviderAuthStatusSnapshot,
  type ProviderAuthCheckSessionSnapshot,
  type ProviderAuthCheckStartInput,
} from "@mono-agent/contracts";
import { EFFORT_LEVELS } from "@mono-agent/config";

import {
  WEB_API_VERSION,
  WEB_MAX_CONCURRENT_UPLOADS,
  WEB_MAX_ACTIVE_ATTACHMENT_TURN_BYTES,
  WEB_MAX_FILES_PER_TURN,
  WEB_MAX_STAGED_UPLOAD_BYTES,
  WEB_MAX_STAGED_UPLOADS,
  WEB_MAX_QUEUED_ATTACHMENT_TURNS,
  WEB_MAX_TURN_TEXT_CHARACTERS,
  WEB_MAX_TURN_ATTACHMENT_BYTES,
  WEB_MAX_PROJECT_CONTEXT_CHARACTERS,
  WEB_MAX_PROJECT_NAME_CHARACTERS,
  WEB_STAGED_UPLOAD_TTL_MS,
  type CreateWebUploadInput,
  type CreateWebCronReplyInput,
  type CreateWebProjectInput,
  type CreateWebThreadInput,
  type PatchWebAgentInput,
  type PatchWebProjectInput,
  type PatchWebThreadInput,
  type PutWebAgentRunSettingsInput,
  type PatchWebAgentRunPresetsInput,
  type StartWebTurnInput,
  type StartWebSubmissionInput,
  type StartWebComposerSubmissionInput,
  type WebAgentsChangedPayload,
  type WebAgentSummary,
  type WebAgentRestartOperation,
  type WebRestartProposalAvailability,
  type LocalProviderDetection,
  type WebAgentProvider,
  type WebAttachment,
  type WebBootstrap,
  type WebBootstrapScope,
  type WebChannelConfigView,
  type WebCronMutationResult,
  type WebCronOverview,
  type WebCronRunSummary,
  type WebCronRunPage,
  type WebCronReplyReceipt,
  type WebEvent,
  type WebEventType,
  type WebEventPayloadMap,
  type WebInboxIndexPage,
  type WebInboxItem,
  type WebInboxPage,
  type WebBrowserStatus,
  type WebLiveInputReceipt,
  type WebSubmissionReceipt,
  type WebMessage,
  type WebMessageChangedPayload,
  type WebMessageDelta,
  type WebMessagePart,
  type WebModelOption,
  type WebThreadNotificationTriggerKind,
  type WebSkillRegistry,
  type WebProject,
  type WebProjectChangedPayload,
  type WebBranchContext,
  type WebThread,
  type WebWakeSchedule,
  type WebWakeScheduleDefinition,
  type WebThreadChangedPayload,
  type WebThreadDetail,
  type WebActiveThreads,
  type WebThreadPage,
  type WebThreadListScope,
  type WebThreadSearchPage,
  type WebToolCall,
  type SearchWebThreadsInput,
  type WebMessagePage,
  type WebModelPage,
  type WebPushSubscriptionStatus,
} from "./contracts.js";
import {
  discoverWebOperatorAgents,
  type DiscoverOperatorAgentsOptions,
  type DiscoveredOperatorAgent,
} from "./discovery.js";
import { conversationTitleFromFrame } from "./conversation-title.js";
import { parseCronReplyContext } from "./cron-reply-context.js";
import type { WebTag, CreateWebTagInput, PatchWebTagInput, WebTagChangedPayload } from "./contracts.js";
import { formatQuotedTurn, neutraliseProjectContext, withProjectContext, type ProjectContextSource } from "./project-context.js";
import {
  advertisedEffortLevels,
  effectiveModelForAgent,
  effortLevelsForModel,
  inheritedEffortForModel,
  type EffortAdvertisement,
} from "./effort-ladder.js";
import { errorCode, errorMessage, WebConsoleError } from "./errors.js";
import { collectKnownWebSecrets, createSecretSafeWebLogger, redactWebSecretText } from "./log-redaction.js";
import { OperatorClient, OperatorTurnFrameError, type AgentSettingsCall, type OperatorInfo, type SettingsV2Call } from "./operator-client.js";
import { isAskUserToolName } from "./run-activity.js";
import { payloadPreview, shapedArgs, wholePayloadDigest, type ToolPayloadTrust } from "./tool-payloads.js";
import { volumeFreeBytes } from "./tool-payload-store.js";
import {
  generateWebPushIdentity,
  normalizeWebPushEndpoint,
  resolveWebPushSubject,
  validateWebPushEndpoint,
  validateWebPushKeys,
  WebPushDispatcher,
  WEB_PUSH_SERVICE_WORKER_VERSION,
  type WebPushDnsResolver,
  type WebPushSend,
} from "./push.js";
import { formatInboxPreview, formatNotification } from "./notification-format.js";
import { isVisualMediaType } from "./reply-visual-kit.js";
import { acquireWebStateLease, prepareWebStatePaths, type WebStateLease, type WebStatePathOptions } from "./state-paths.js";
import {
  cronChannelReadOnlyError,
  toWebAttachment,
  WebStore,
  WEB_THREAD_PAGE_DEFAULT,
  notificationPushLogicalKey,
  type StoredAttachment,
  type StoredRestartOperation,
  type StoredRestartProposalBinding,
  type StoredMessageWrite,
  type CronRunReconciliationResult,
  type StoredTurnExecution,
  type BeginStoredTurnResult,
  type StoredWebSubmission,
  type CronReplyReservationResult,
  type StoredWebPushEvent,
  isTerminalProcessJobState,
  type WebProcessJobCardCursor,
  type WebProcessJobCardRef,
  type WebPushIdentity,
} from "./store.js";

const DEFAULT_DISCOVERY_INTERVAL_MS = 5_000;
const DEFAULT_PURGE_INTERVAL_MS = 60 * 60 * 1_000;
/** About four batches a second: steady progress without competing with live writes. */
const DEFAULT_TOOL_PAYLOAD_BACKFILL_INTERVAL_MS = 250;
const TOOL_PAYLOAD_BACKFILL_MIN_FREE_BYTES = 2 * 1024 * 1024 * 1024;
const TOOL_PAYLOAD_BACKFILL_LOW_SPACE_RETRY_MS = 60_000;
const TOOL_PAYLOAD_BACKFILL_RETRY_BASE_MS = 1_000;
const TOOL_PAYLOAD_BACKFILL_RETRY_MAX_MS = 5 * 60_000;
const TOOL_PAYLOAD_LOG_INTERVAL_MS = 10 * 60_000;
/** A slice of the body walk per tick; a full cycle over a large archive takes minutes, not one blocking pass. */
const DEFAULT_TOOL_PAYLOAD_GC_INTERVAL_MS = 60_000;
const TOOL_PAYLOAD_GC_BODIES_PER_TICK = 512;
/** At most one "deletion deferred by WAL size" warning per hour. */
const TOOL_PAYLOAD_GC_SKIP_LOG_INTERVAL_MS = 60 * 60 * 1_000;
const INFO_TIMEOUT_MS = 2_500;
/** One `inbox.changed` hint per burst of notification writes. */
const INBOX_CHANGED_COALESCE_MS = 100;
const ANSWERED_ASK_MEMORY = 500;
/** Only bound a human steer after its target turn has settled. */
export const SETTLED_TURN_LIVE_INPUT_GRACE_MS = 60_000;
/**
 * Consecutive inconclusive presence samples tolerated before a discovered
 * agent is reported offline. ONE missed probe is not evidence of a dead agent:
 * the operator's info route is a synchronous handler, so a probe that runs out
 * `INFO_TIMEOUT_MS` was queued behind a blocked event loop -- a busy agent --
 * while the same route answers an idle agent in well under a millisecond. A
 * running manifest can likewise omit its operator endpoint for one publication,
 * and one failed registry walk is not an authoritative empty fleet.
 * Tolerating a few samples costs about 15s at the discovery interval, and the
 * trace heartbeat's own 30s staleness is the independent backstop that still
 * reports an agent which is genuinely gone.
 */
export const PROBE_FAILURE_TOLERANCE = 3;
/**
 * How rarely a still-connected agent is re-asked about the job cards this
 * console still draws as running. Reconnecting is the event that matters; this
 * is only the floor under a console that never loses the connection but did
 * lose a notification.
 */
const PROCESS_JOB_RECONCILE_INTERVAL_MS = 15 * 60 * 1_000;
/**
 * Cards ONE sweep re-asks about across the whole fleet; the rest wait for the
 * next one. Per-agent it would be this many times the fleet size -- a 67-agent
 * reconnect would admit thousands of job reads inside one discovery refresh.
 */
const PROCESS_JOB_RECONCILE_LIMIT = 50;
/** Concurrent job reads during a sweep, across the whole fleet. */
const PROCESS_JOB_RECONCILE_CONCURRENCY = 4;
const ASK_DISCOVERY_TIMEOUT_MS = 120_000;
/** Bounded per-agent catalog-admitted model refs; beyond it, oldest go first. */
const MODEL_CATALOG_CACHE_CAP = 2_048;
/** Matches the browser picker: enough for today's 200-row provider ceiling,
 * with slack for an older or independently implemented operator. */
const MODEL_CATALOG_RESTORE_PAGE_SIZE = 100;
const MODEL_CATALOG_RESTORE_PAGE_LIMIT = 5;
/**
 * Built-in providers whose GPT models can offer the 1M window. Conversation
 * overrides on them are revalidated after the catalog cache is lost; every
 * other provider is left to the picker, exactly as before.
 */
const CONTEXT_1M_CATALOG_PROVIDERS = ["openai", "openai-codex"] as const;
/** A provider whose revalidation failed is retried no sooner than this. */
const MODEL_CATALOG_RESTORE_RETRY_MS = 60_000;
const REPLY_ACCESS_TTL_MS = 10 * 60 * 1_000;
/**
 * How coarsely a reply capability's expiry is quantised.
 *
 * The expiry is part of the signed URL, so an expiry read off the wall clock
 * made every projection of the same message a DIFFERENT transcript: the
 * conversation's ETag moved once a second for the life of a running turn and no
 * console could ever be answered with a 304, however little had changed. Rounded
 * DOWN to the bucket the mint falls in, the URL is stable for the bucket and a
 * key's life is between five and ten minutes -- shortened, never extended, so
 * the validator's ceiling is untouched.
 */
const REPLY_ACCESS_BUCKET_MS = 5 * 60 * 1_000;
/**
 * Raster types the console keeps its own copy of. `image/svg+xml` is absent on
 * purpose: it is active content, and both the inline gate in the browser and
 * `setReplyDownloadHeaders` already refuse to treat it as an image.
 */
const REPLY_IMAGE_MEDIA_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
/** Kept like a picture, served like any other download: the browser types the bytes itself. */
const REPLY_SVG_MEDIA_TYPE = "image/svg+xml";
/** Kept so it still opens while the agent is stopped; served as a download, which the console draws itself. */
const REPLY_PDF_MEDIA_TYPE = "application/pdf";
/**
 * Audio the console keeps its own copy of and serves as audio, so a player can
 * be pointed at it and start on the tap. None of these can run as a page.
 */
export const REPLY_AUDIO_MEDIA_TYPES: ReadonlySet<string> = new Set([
  "audio/mpeg", "audio/mp4", "audio/aac", "audio/wav", "audio/ogg", "audio/webm", "audio/flac",
]);

/**
 * Telemetry whose `data` the console actually reads.
 *
 * `webapp/src/runtime.tsx` renders only `runtime_telemetry` of kind
 * `context_compaction`/`assistant_message_boundary`/`context_usage` plus
 * `cron_run`; `webapp/src/usage.ts` sums any part labelled `context_usage`,
 * `context_compaction`, or containing `usage`/`cost`. Everything else --
 * `provider_status`, `memory_recalled`, `status`, `run_config`, `cache_hit`,
 * `capabilities_resolved`, ... -- is carried across the wire and dropped, which
 * is ~10 KB a conversation.
 */
const TELEMETRY_DATA_ALLOWLIST: ReadonlySet<string> = new Set([
  "usage_update",
  "cron_run",
  "context_usage",
  "context_compaction",
  "assistant_message_boundary",
]);

/**
 * `?full=1`: serve the transcript exactly as recorded. The escape hatch for an
 * operator (or a support read) who needs the payloads the console elides.
 */
export interface WebTranscriptShape {
  readonly full?: boolean;
}

type WebTelemetryPart = Extract<WebMessagePart, { type: "telemetry" }>;
type WebToolCallPart = Extract<WebMessagePart, { type: "tool-call" }>;
type WebSubagentPart = Extract<WebMessagePart, { type: "subagent" }>;

/** A `runtime_telemetry` event's variant, which the store stores inside `data`. */
function telemetryKind(data: unknown): string | undefined {
  if (data === null || typeof data !== "object" || Array.isArray(data)) return undefined;
  const kind = (data as Record<string, unknown>).kind;
  return typeof kind === "string" && kind.length > 0 ? kind : undefined;
}

/** The allowlist, or the `usage`/`cost` substring rule `usage.ts` applies. */
function readsTelemetryLabel(label: string | undefined): boolean {
  if (label === undefined) return false;
  const normalized = label.toLowerCase();
  return TELEMETRY_DATA_ALLOWLIST.has(normalized)
    || normalized.includes("usage")
    || normalized.includes("cost");
}

function keepsTelemetryData(part: WebTelemetryPart): boolean {
  // `usage.ts` matches on the event name AND on a nested `kind`, so both are
  // measured against the same rule -- a `runtime_telemetry{kind:"token_usage"}`
  // counts towards the run's tokens exactly like a bare `usage_update`.
  return readsTelemetryLabel(part.event) || readsTelemetryLabel(telemetryKind(part.data));
}

/**
 * Keep the part, drop the payload the console never reads.
 *
 * Removing it outright would renumber every later part, and both the client's
 * part conversion and the index-based transcript reads that follow this change
 * depend on positions being stable. `kind` is surfaced whenever the event has
 * one -- kept or stripped -- so its presence is never a back-channel for "the
 * payload was dropped".
 */
function shapeTelemetryPart(part: WebTelemetryPart): WebTelemetryPart {
  if (part.kind === "continuity_upkeep" || isUpkeepTelemetry(part.event, dataLayers(part.data))) {
    const data = upkeepTelemetryData(part.data);
    return { type: "telemetry", event: part.event, kind: "continuity_upkeep", ...(data === undefined ? {} : { data }) };
  }
  const kind = telemetryKind(part.data);
  const keepsData = part.data === undefined || keepsTelemetryData(part);
  if (keepsData && (kind === undefined || part.kind === kind)) return part;
  return {
    type: "telemetry",
    event: part.event,
    ...(kind === undefined ? {} : { kind }),
    ...(keepsData ? { data: part.data } : {}),
  };
}

function shapeToolCall(call: WebToolCall, trust: ToolPayloadTrust): WebToolCall {
  // AskUser's arguments and answer ARE the card the console renders, and they
  // are bounded at the emitter. `structuredResult` is never shaped here: MCP
  // and canonical host outcomes are already bounded and remain opaque.
  if (isAskUserToolName(call.toolName)) return call;
  const args = shapedArgs(call.args, trust);
  const result = payloadPreview(call.result, trust);
  if (args === undefined && result === undefined) return call;
  return {
    ...call,
    ...(args === undefined
      ? {}
      : { args: args.preview, argsTruncated: true, argsBytes: args.length, argsDigest: args.digest }),
    ...(result === undefined
      ? {}
      : { result: result.preview, resultTruncated: true, resultBytes: result.length, resultDigest: result.digest }),
  };
}

function shapeToolCallPart(part: WebToolCallPart, trust: ToolPayloadTrust): WebToolCallPart {
  return { ...shapeToolCall(part, trust), type: "tool-call" };
}

function shapeSubagentPart(part: WebSubagentPart, trust: ToolPayloadTrust): WebSubagentPart {
  const args = shapedArgs(part.args, trust);
  const result = payloadPreview(part.result, trust);
  return {
    ...part,
    ...(args === undefined
      ? {}
      : { args: args.preview, argsTruncated: true, argsBytes: args.length, argsDigest: args.digest }),
    ...(result === undefined
      ? {}
      : { result: result.preview, resultTruncated: true, resultBytes: result.length, resultDigest: result.digest }),
    calls: part.calls.map((call) => shapeToolCall(call, trust)),
  };
}

/**
 * ONE part's own payloads, named the way a preview of them would be.
 *
 * The repair read serves what is stored; without these the console has nothing
 * to compare a later preview against and, failing closed, would drop every
 * repair it made.
 *
 * Only the part handed to it -- a delegation's `calls` are NOT walked. They do
 * not need to be: a repair is addressed by tool-call id, and a request naming a
 * child is answered by synthesizing that child as the tool-call part it would
 * have been, which comes back through here as a part in its own right.
 */
function nameWholePayloads(part: WebToolCallPart | WebSubagentPart, trust: ToolPayloadTrust, stored: Pick<WebToolCall, "args" | "result">): WebToolCallPart | WebSubagentPart {
  // An older sealed body may need filtering after verification. Bind the
  // repair to the stored preview identity, not to the filtered text.
  const args = wholePayloadDigest(stored.args, trust);
  const result = wholePayloadDigest(stored.result, trust);
  if (args === undefined && result === undefined) return part;
  return {
    ...part,
    ...(args === undefined ? {} : { argsDigest: args }),
    ...(result === undefined ? {} : { resultDigest: result }),
  };
}

function assertTurnTextWithinLimit(operatorText: string): void {
  if (operatorText.length <= WEB_MAX_TURN_TEXT_CHARACTERS) return;
  throw new WebConsoleError(
    "turn_text_too_large",
    `The message and quote may contain at most ${WEB_MAX_TURN_TEXT_CHARACTERS} characters after formatting.`,
    413,
  );
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) =>
      `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export interface WebServiceLogger {
  debug?(message: string, metadata?: Readonly<Record<string, unknown>>): void;
  info?(message: string, metadata?: Readonly<Record<string, unknown>>): void;
  warn?(message: string, metadata?: Readonly<Record<string, unknown>>): void;
  error?(message: string, metadata?: Readonly<Record<string, unknown>>): void;
}

export interface CreateWebServiceOptions extends WebStatePathOptions, DiscoverOperatorAgentsOptions {
  readonly branchSummaryStrategy?: BranchSummaryStrategy;
  readonly fetchImpl?: typeof fetch;
  readonly managedSettings?: WebManagedSettingsController;
  /** Server-only voice configuration; false disables the optional owner-private voice.json. */
  readonly voice?: WebVoiceConfig | false;
  readonly transcriptionFetchImpl?: typeof fetch;
  /** A rejected (e.g. Proxy) logger is dropped, never restored unwrapped. */
  readonly logger?: WebServiceLogger | undefined;
  readonly clock?: () => Date;
  readonly discoveryIntervalMs?: number;
  /**
   * Consecutive inconclusive presence samples tolerated before a discovered
   * agent is reported offline. This covers failed operator probes, temporarily
   * absent endpoint metadata, and registry discovery failures. Test/embedding
   * override; production uses `PROBE_FAILURE_TOLERANCE`.
   */
  readonly probeFailureTolerance?: number;
  readonly purgeIntervalMs?: number;
  /**
   * Delay between background tool-payload backfill batches; `0` disables the
   * background pass (`mono-agent web compact` still finishes it offline).
   */
  readonly toolPayloadBackfillIntervalMs?: number;
  /** The backfill pauses while the state volume has less free space than this. Default 2 GiB. */
  readonly toolPayloadBackfillMinFreeBytes?: number;
  /** Delay between bounded tool-payload garbage-collection slices; `0` disables online collection. */
  readonly toolPayloadGcIntervalMs?: number;
  /** Test seam: free bytes on the state volume. Production uses `statfs`. */
  readonly freeSpaceImpl?: (path: string) => Promise<number>;
  readonly discoverImpl?: (options: DiscoverOperatorAgentsOptions) => Promise<readonly DiscoveredOperatorAgent[]>;
  /** Test/embedding override; production defaults to one 64 MiB weighted attachment turn. */
  readonly maxActiveAttachmentTurnBytes?: number;
  readonly maxQueuedAttachmentTurns?: number;
  /** Test/embedding seam. Production uses the pinned-address HTTPS sender. */
  readonly pushSendImpl?: WebPushSend;
  /** Test/embedding seam for registration and send-time DNS validation. */
  readonly pushDnsResolver?: WebPushDnsResolver;
  readonly pushDispatchIntervalMs?: number;
  readonly pushRandom?: () => number;
  /**
   * Test/embedding seam: the browser the PDF export draws HTML pages,
   * diagrams and images with, or null for none. Production finds an installed
   * Chrome, Chromium or Edge.
   */
  readonly pdfBrowser?: string | null;
}

interface ActiveTurn {
  readonly browser?: BrowserDispatch;
  /** Agent-started access the console may confirm for this turn. */
  readonly entry?: AgentEntry;
  readonly turnId: string;
  readonly controller: AbortController;
  readonly client: OperatorClient;
  readonly completion: Promise<void>;
  /** Resolves `true` once the operator returned a turn stream, `false` if the turn settled first. */
  readonly admitted: Promise<boolean>;
  readonly resolveAdmitted: (admitted: boolean) => void;
}

interface ActiveLiveInput {
  readonly threadId: string;
  readonly turnId: string;
  readonly controller: AbortController;
  readonly completion: Promise<void>;
  graceTimer: ReturnType<typeof setTimeout> | undefined;
}

type HostWakeReceipt = NonNullable<DeliverWebNotificationResult["delivery"]>;

// Allow the app's 24-hour hold plus the one upstream submission budget.
// This ceiling only releases Web coordination; it never infers an outcome.
const SETTINGS_RESERVATION_LIMIT_MS = 24 * 60 * 60 * 1_000 + 40_000;
const SETTINGS_RECONCILE_LIMIT = 4;

interface AgentConnection {
  readonly client: OperatorClient;
  readonly info: OperatorInfo;
  readonly pid: number | undefined;
  /** Process-only identity, never the endpoint-plus-process connection digest. */
  readonly processGeneration: string;
  readonly preview?: { readonly owner: PreviewOwner; readonly client: OperatorClient; readonly uiGeneration: string };
  readonly startedAt: string;
  /** Process plus endpoint identity; unlike a summary generation, an endpoint move retires this client. */
  readonly generation: string;
}

interface PreviewOwner {
  readonly endpoint: string;
  readonly bearer: string;
  readonly instance?: string;
  readonly receiptKey?: string;
  readonly isCurrent?: () => Promise<boolean>;
}

function previewOwner(agent: DiscoveredOperatorAgent): PreviewOwner | undefined {
  if (agent.source.status !== "running" || agent.source.health !== "running" || agent.baseUrl === undefined) return;
  return agent.compactionPreviewCredential ?? (agent.compactionPreviewBearer === undefined ? undefined
    : { endpoint: agent.baseUrl, bearer: agent.compactionPreviewBearer });
}

function samePreviewOwner(owner: PreviewOwner, other: PreviewOwner | undefined): boolean {
  return other !== undefined && owner.endpoint === other.endpoint && owner.instance === other.instance && owner.bearer === other.bearer && owner.receiptKey === other.receiptKey;
}

interface AskWatch {
  readonly toolCallId: string;
  readonly controller: AbortController;
  readonly promise: Promise<void>;
  /** A submit can finish while the discovery response is still on the wire. */
  answeredInteractionId?: string;
}

interface AwaitingInput {
  readonly parentThreadId: string | undefined;
  readonly at: string;
  readonly turnId: string;
  readonly toolCallId: string;
  readonly interactionId: string;
  readonly expiresAt: number | null;
  timer?: ReturnType<typeof setTimeout>;
}

type WebRichReplyPart =
  | Extract<WebMessagePart, { type: "attachment" }>
  | Extract<WebMessagePart, { type: "mcp_app" }>;

export interface DeliverWebThreadNotificationInput {
  readonly sourceId: string;
  readonly triggerKind: WebThreadNotificationTriggerKind;
  readonly deliveryKey: string;
  readonly text: string;
  readonly jobId?: string;
  readonly runId?: string;
}

export interface DeliverWebProcessJobNotificationInput {
  readonly sourceId: string;
  readonly triggerKind: "job";
  readonly deliveryKey: string;
  readonly threadId: string;
  readonly processJob: ProcessJobProjection;
  /** Present only for the terminal wake delivery, not lifecycle-only updates. */
  readonly wakePrompt?: string;
  readonly wakeRecovery?: ProcessJobWakeRecovery;
  readonly text?: string;
  readonly parts?: readonly AgentReplyPart[];
}

export type DeliverWebNotificationInput =
  | DeliverWebThreadNotificationInput
  | DeliverWebProcessJobNotificationInput;

export interface DeliverWebNotificationResult {
  readonly thread?: WebThread;
  readonly duplicate: boolean;
  readonly tombstoned?: true;
  readonly delivery?: {
    readonly delivered: boolean;
    readonly disposition?: "steered" | "follow_up";
    readonly code?: string;
    readonly retryable?: boolean;
    readonly ambiguous?: boolean;
  };
}

export interface WebUploadReservation {
  readonly attachment: StoredAttachment;
  readonly maxBytes: number;
  release(): void;
}

/**
 * One admitted model reference. `source` records who said it: a `/v1/models`
 * page is the live word on the models it serves, while the `modelOptions` seed
 * only proves the ref is selectable and never describes a ladder.
 */
interface CatalogModelRecord {
  readonly source: "page" | "shortlist";
  readonly efforts: readonly string[] | undefined;
  readonly advertisement?: EffortAdvertisement;
  /** A page row's canonical `<provider>:<model>` reference, under every alias it is admitted by. */
  readonly canonical?: string;
}

/** One agent generation's admitted refs. See `reconcileModelCatalogCache`. */
interface CatalogCacheEntry {
  readonly generation: string;
  readonly models: Map<string, CatalogModelRecord>;
  /**
   * Conversation-override revalidation per 1M-capable provider in this
   * generation: `"done"`, or the time a failed attempt may be retried.
   */
  threadModelRestore?: Map<string, "done" | number>;
}

type PersistedCatalogTarget =
  | {
      readonly kind: "canonical";
      readonly provider: string;
      readonly modelId: string;
    }
  | {
      readonly kind: "bare";
      readonly modelId: string;
    };

/**
 * The runtime wire makes only the first colon structural: provider ids may
 * not contain one, while opaque model ids commonly do. Keeping that exact
 * split also prevents a malformed colon-bearing provider from colliding
 * with a legitimate provider plus colon-bearing model id.
 */
function persistedCatalogTarget(model: string): PersistedCatalogTarget {
  const separator = model.indexOf(":");
  return separator > 0 && separator < model.length - 1
    ? { kind: "canonical", provider: model.slice(0, separator), modelId: model.slice(separator + 1) }
    : { kind: "bare", modelId: model };
}

const catalogTargetReference = (target: PersistedCatalogTarget): string =>
  target.kind === "canonical" ? `${target.provider}:${target.modelId}` : target.modelId;

export class WebService {
  readonly store: WebStore;
  private readonly options: CreateWebServiceOptions;
  private readonly lease: WebStateLease;
  /** Snapshot of the effective env's credential values for message redaction. */
  private readonly knownSecrets: readonly string[];
  private readonly transcriptions: WebTranscriptions;
  private readonly subscribers = new Set<(event: WebEvent) => boolean | void>();
  private readonly activeTurns = new Map<string, ActiveTurn>();
  /** Threads with an in-flight manual compaction; wakes wait on the promise. */
  private readonly activeCompactions = new Map<string, Promise<unknown>>();
  private readonly branchProgress = new Map<string, { progress?: AgentCompactionProgress }>();
  private readonly manualCompactionState = new Map<string, { startedAt: string; progress?: AgentCompactionProgress }>();
  private readonly activeLiveInputs = new Map<string, ActiveLiveInput>();
  private readonly drainingLiveInputThreads = new Set<string>();
  private uploadDispatch: UploadDispatch | undefined;
  private readonly activeUploads = new Map<string, number>();
  private readonly activeNotifications = new Map<string, Promise<DeliverWebNotificationResult>>();
  private readonly activeCronReplies = new Map<string, {
    readonly sourceId: string;
    readonly jobId: string;
    readonly runId: string;
    readonly promise: Promise<WebCronReplyReceipt>;
  }>();
  /** One serialization lane shared by queued user input and every host wake kind. */
  private readonly hostWakeTails = new Map<string, Promise<void>>();
  private readonly hostWakeReservations = new Map<string, number>();
  private readonly activeHostWakes = new Map<string, Promise<HostWakeReceipt>>();
  private readonly allowlist = new Set(DEFAULT_AGENT_ATTACHMENT_MIME_ALLOWLIST);
  private readonly attachmentTurnBudget: WeightedTurnBudget;
  private readonly pushIdentity: WebPushIdentity;
  private readonly pushDispatcher: WebPushDispatcher;
  private readonly pushAckKey = randomBytes(32);
  private readonly replyAccessKey: Buffer;
  private readonly askWatches = new Map<string, AskWatch>();
  private readonly awaitingInput = new Map<string, AwaitingInput>();
  private connections = new Map<string, AgentConnection>();
  private readonly compoundDispatches = new Set<string>();
  private readonly preparingSettingsRestore = new Set<string>();
  private readonly settingsReconciles = new Map<string, Promise<void>>();
  /** Preserve the process binding of in-flight turn clients across discovery replacement. */
  private readonly clientProcessGeneration = new WeakMap<OperatorClient, string>();
  private readonly clientConnectionGeneration = new WeakMap<OperatorClient, string>();
  /**
   * Source id -> the capability signature projected for it on the last
   * discovery pass. No projected capability is on the summary or in the store,
   * so this is the only record of them that survives a poll -- and the only way
   * `refreshAgentsOnce` can tell that provider authentication itself moved.
   */
  private projectedCapabilities = new Map<string, string>();
  /**
   * Source id -> consecutive failed probe or missing-endpoint samples for that
   * agent's CURRENT process generation. One failed sample can be a blocked event
   * loop or transient channel-status publication rather than a dead agent, so it
   * is the COUNT that reaches `PROBE_FAILURE_TOLERANCE` and makes it evidence of
   * anything. Keyed by process generation, so endpoint churn keeps one budget
   * while a restart can neither inherit the previous process's failures nor hide
   * behind them.
   */
  private readonly probeFailures = new Map<string, { readonly generation: string; readonly count: number }>();
  /**
   * Consecutive failed registry walks. A successful walk resets this fleet-wide
   * counter even when individual operator probes in that result fail.
   */
  private discoveryFailures = 0;
  /** Bounded catalog-admitted model refs per agent, seeded from `modelOptions`
   *  and appended to by every proxied `/v1/models` page. Admission is `has`,
   *  metadata is `get`. Map preserves insertion order, so evicting the oldest
   *  entry is deleting the head. Scoped to the agent GENERATION that filled it
   *  (see `reconcileModelCatalogCache`), because a source id outlives the
   *  process behind it. */
  private readonly modelCatalogCache = new Map<string, CatalogCacheEntry>();
  /** Parts whose durable copy is being fetched, so concurrent reads fetch once. */
  private persistingReplyImages = new Set<string>();
  /**
   * Source id -> when its unsettled job cards were last re-asked about, in ms.
   * Deliberately in memory: it paces a sweep, and a process that has just
   * started has by definition missed everything said while it was down.
   */
  private readonly jobCardSweepAt = new Map<string, number>();
  /**
   * Source id -> the card its last sweep stopped on, so the next one continues
   * past it. Cards that answer "still running" or "could not ask" stay in the
   * unsettled set, so without this the oldest page would be the only page ever
   * asked about and a stale card behind it would never be repaired.
   */
  private readonly jobCardProbeCursor = new Map<string, WebProcessJobCardCursor>();
  /** The agent the last sweep's budget reached last; the next one starts after it. */
  private jobCardAgentCursor: string | undefined;
  /** Set while a fleet sweep is in flight, so a sweep never overlaps itself. */
  private sweepingJobCards = false;
  private discoveryTimer: ReturnType<typeof setInterval> | undefined;
  private purgeTimer: ReturnType<typeof setInterval> | undefined;
  private wakeTimer: ReturnType<typeof setInterval> | undefined;
  private purgePromise: Promise<void> | undefined;
  private toolPayloadBackfillTimer: ReturnType<typeof setTimeout> | undefined;
  private toolPayloadBackfillTotals = {
    batches: 0, scanned: 0, rewritten: 0, skipped: 0, failures: 0, lowSpaceLogged: false, lastFailureLogAt: -Infinity, lastSkipLogAt: -Infinity,
  };
  private toolPayloadGcTimer: ReturnType<typeof setTimeout> | undefined;
  private inboxChangedTimer: ReturnType<typeof setTimeout> | undefined;
  /** Interactions this service saw answered, so a late poll cannot re-record them. */
  private readonly answeredAsks = new Set<string>();
  private toolPayloadGcWalSkips = 0;
  private toolPayloadGcWalSkipLogAt = Number.NEGATIVE_INFINITY;
  private refreshPromise: Promise<void> | undefined;
  private refreshController: AbortController | undefined;
  private eventSequence = 0;
  private stopped = false;

  private constructor(
    store: WebStore,
    lease: WebStateLease,
    options: CreateWebServiceOptions,
    pushIdentity: WebPushIdentity,
    pushSubject: string,
    replyAccessKey: Buffer,
    voice: WebVoiceConfig | undefined,
    knownSecrets: readonly string[] = [],
  ) {
    this.transcriptions = new WebTranscriptions(voice, options.transcriptionFetchImpl);
    this.store = store;
    store.branchCapabilities = sourceId => {
      const info = this.connections.get(sourceId)?.info;
      return { summary: !!info?.contextFork, transcript: !!info?.contextImport };
    };
    store.branchWaiting = id => this.waitingBranches(id);
    store.onBranchChanged = id => this.emitStoredThread(id, ["thread.changed", "threads.changed"]);
    store.onConversationMarker = ({ threadId, messageId, updatedAt }) => this.emit("message.changed", threadId, { messageId, updatedAt });
    store.onInboxChange = () => this.scheduleInboxChanged();
    this.lease = lease;
    this.options = options;
    this.knownSecrets = knownSecrets;
    this.pushIdentity = pushIdentity;
    this.replyAccessKey = replyAccessKey;
    this.attachmentTurnBudget = new WeightedTurnBudget(
      options.maxActiveAttachmentTurnBytes ?? WEB_MAX_ACTIVE_ATTACHMENT_TURN_BYTES,
      options.maxQueuedAttachmentTurns ?? WEB_MAX_QUEUED_ATTACHMENT_TURNS,
    );
    this.pushDispatcher = new WebPushDispatcher(store, pushIdentity, pushSubject, {
      ...(options.pushSendImpl === undefined ? {} : { send: options.pushSendImpl }),
      ...(options.pushDnsResolver === undefined ? {} : { resolve: options.pushDnsResolver }),
      ...(options.pushDispatchIntervalMs === undefined ? {} : { intervalMs: options.pushDispatchIntervalMs }),
      ...(options.pushRandom === undefined ? {} : { random: options.pushRandom }),
      ...(options.clock === undefined ? {} : { clock: options.clock }),
      ...(options.logger === undefined ? {} : { logger: options.logger }),
      beforeSend: (event, signal) => this.pushEventStillRelevant(event, signal),
    });
  }

  static async create(options: CreateWebServiceOptions = {}): Promise<WebService> {
    // Route every service diagnostic sink through the redacting logger, including
    // direct `WebService.create` embedding and forwarded logger options. Known
    // environment credential values are supplied where available. Web never
    // imports from app; the redactor is the public contracts helper.
    const knownSecrets = collectKnownWebSecrets(options.env ?? process.env);
    const safeLogger = createSecretSafeWebLogger(options.logger, knownSecrets);
    const safeOptions: CreateWebServiceOptions = options.logger === undefined
      ? options
      : { ...options, logger: safeLogger };
    const paths = await prepareWebStatePaths(safeOptions);
    const voice = await loadVoiceConfig(paths.root, safeOptions.voice);
    let lease: WebStateLease;
    try {
      lease = await acquireWebStateLease(paths);
    } catch (error) { throw error; }
    let store: WebStore;
    try {
      // Recovery mutates active rows, so it must happen only after singleton
      // ownership is established. A losing second process never opens the DB.
      store = await WebStore.openPrepared(paths, safeOptions);
    } catch (error) {
      await lease.release();
      throw error;
    }
    let service: WebService | undefined;
    try {
      const pushIdentity = store.ensureWebPushIdentity(generateWebPushIdentity);
      const replyAccessKey = Buffer.from(
        store.ensureReplyAccessKey(() => randomBytes(32).toString("base64url")),
        "base64url",
      );
      const pushSubject = resolveWebPushSubject(safeOptions.env?.MONO_AGENT_WEB_PUSH_SUBJECT);
      service = new WebService(store, lease, safeOptions, pushIdentity, pushSubject, replyAccessKey, voice, knownSecrets);
      await store.purgePartialUploadFiles();
      await service.purgeOrphans();
      await service.refreshAgents();
      service.startTimers();
      service.dispatchWakes();
      service.pushDispatcher.start();
      return service;
    } catch (error) {
      if (service === undefined) {
        store.close();
        await lease.release();
      } else {
        await service.stop();
      }
      throw error;
    }
  }

  async bootstrap(scope: WebBootstrapScope = {}): Promise<Omit<WebBootstrap, "console">> {
    const currentThreadId = this.store.currentThreadId();
    const currentThread = currentThreadId === undefined ? undefined : this.store.getThread(currentThreadId);
    const discoveredCurrentThreadId = currentThread !== undefined
      && this.store.getAgent(currentThread.sourceId) !== undefined
      ? currentThreadId
      : undefined;
    // ONE store read behind both the agent badges and the running cards, so a
    // console cannot be handed a count of three and two cards from the same
    // response. Read before the bucket page for the same reason.
    const activeThreads = this.store.listActiveThreads();
    const agents = this.store.listAgents().map((agent) => ({
      ...this.decorateProjectedCapabilities(agent),
      runningCount: activeThreads.runningCounts[agent.sourceId] ?? 0,
    }));
    const threadsSourceId = this.bootstrapSourceId(scope.sourceId, currentThread, agents);
    const archived = scope.archived ?? false;
    const page = threadsSourceId === null
      ? { threads: [] as readonly WebThread[] }
      : this.store.listThreadsPage({
        sourceId: threadsSourceId,
        archived,
        limit: scope.limit ?? WEB_THREAD_PAGE_DEFAULT,
        ...(scope.scope === undefined ? {} : { scope: scope.scope }),
      });
    // The resolved agent's projects, archived included: the Dashboard and the
    // conversation picker filter archived out locally.
    const projectsSourceId = threadsSourceId;
    const projects = projectsSourceId === null ? [] : this.store.listProjects(projectsSourceId);
    return {
      version: WEB_API_VERSION,
      voice: { enabled: this.transcriptions.enabled, ...WEB_VOICE_LIMITS },
      push: {
        applicationServerKey: this.pushIdentity.publicKey,
        keyFingerprint: this.pushIdentity.fingerprint,
        serviceWorkerVersion: WEB_PUSH_SERVICE_WORKER_VERSION,
      },
      agents,
      threads: page.threads.map((thread) => this.projectThread(thread)),
      threadsSourceId,
      threadsNextCursor: page.nextCursor ?? null,
      tags: projectsSourceId === null ? [] : this.store.listTags(projectsSourceId),
      projects,
      projectsSourceId,
      activeThreads: { ...activeThreads, threads: activeThreads.threads.map((thread) => this.projectThread(thread)) },
      ...(discoveredCurrentThreadId === undefined ? {} : { currentThreadId: discoveredCurrentThreadId }),
      limits: {
        maxFileBytes: WEB_MAX_TURN_ATTACHMENT_BYTES,
        maxFilesPerTurn: WEB_MAX_FILES_PER_TURN,
        maxTurnBytes: WEB_MAX_TURN_ATTACHMENT_BYTES,
        accept: DEFAULT_AGENT_ATTACHMENT_MIME_ALLOWLIST,
      },
    };
  }

  /**
   * The one bucket a bootstrap answers with.
   *
   * An absent or unknown `sourceId` is the ordinary case, not an error: the
   * first request a fresh console makes has no selection to name, and a
   * console whose stored agent has since gone away must still get a console.
   * The chain is the one the browser resolves its own selection with -- the
   * agent of the conversation the console was last in, else the first agent
   * that can answer, else the first agent at all.
   */
  private bootstrapSourceId(
    requested: string | undefined,
    currentThread: WebThread | undefined,
    agents: readonly WebAgentSummary[],
  ): string | null {
    if (requested !== undefined && agents.some((agent) => agent.sourceId === requested)) return requested;
    const current = currentThread === undefined
      ? undefined
      : agents.find((agent) => agent.sourceId === currentThread.sourceId);
    return current?.sourceId
      ?? agents.find((agent) => agent.status !== "offline")?.sourceId
      ?? agents[0]?.sourceId
      ?? null;
  }

  /**
   * The only place provider authentication is projected onto an agent summary.
   *
   * It is derived from the live operator connection's `/v1/info` response.
   * `supportsProviderAuth` has an `agents` column, but the stored presentation
   * bit is never authorization to call an agent. Keeping the field off discovery
   * summaries prevents every heartbeat from looking like a fleet change.
   *
   * Provider authentication also requires a live connection deliberately:
   * `requireProviderAuthConnection` refuses without one, so advertising it to a
   * browser that cannot use it would expose a button whose route only 409s.
   *
   * `refreshAgentsOnce` tracks this projection explicitly so real transitions
   * still emit `agents.changed` without treating heartbeats as changes.
   */
  private decorateProjectedCapabilities(agent: WebAgentSummary): WebAgentSummary {
    const connection = this.connections.get(agent.sourceId);
    // Registry and endpoint can briefly name different generations, including
    // a PID reused after restart. Never attach that endpoint's build to this row.
    const build = agent.status !== "offline"
      && connection !== undefined
      && agent.generation === connection.processGeneration
      && connection.pid !== undefined
      && connection.info.pid === connection.pid
      && connection.info.startedAt === connection.startedAt
      ? connection.info.build
      : undefined;
    const providerAuth = connection?.info.supportsProviderAuth === true;
    const providerAuthChecks = connection?.info.supportsProviderAuthChecks === true;
    const capabilitySetup = connection?.info.supportsCapabilitySetup === true;
    const providerUsage = connection?.info.supportsProviderUsage === true;
    const restart = connection === undefined || agent.status === "offline"
      ? { supported: false, reason: "Agent is offline." } as const
      : connection.pid === undefined || connection.info.pid !== connection.pid
        ? { supported: false, reason: "Agent process identity could not be verified." } as const
        : connection.info.restart;
    return {
      ...agent,
      ...(build === undefined ? {} : { build }),
      restart,
      ...(providerAuth ? { supportsProviderAuth: true as const } : {}),
      ...(connection?.info.supportsManualCompaction === true ? { supportsManualCompaction: true as const } : {}),
      ...(agent.status === "online" && connection?.preview !== undefined ? { supportsCompactionPreview: true as const, compactionPreviewGeneration: connection.preview.uiGeneration } : {}),
      ...(agent.status === "online" && connection?.info.browserIntent?.sourceId === agent.sourceId
        && connection.pid !== undefined && agent.generation === connection.processGeneration
        && connection.info.pid === connection.pid && connection.info.startedAt === connection.startedAt
        ? { browserIntentInstance: connection.info.browserIntent.instance,
          ...(connection.info.uploadStreams && connection.info.supportsAttachments ? { supportsUploadStreams: true as const } : {}),
          ...(connection.info.computerUse === undefined ? {} : { computerUse: { configured: connection.info.computerUse.configured } }),
          ...(connection.info.agentEntry?.version === 1 ? { agentEntry: { version: 1 as const },
            ...(connection.info.chromeEntry ? { chromeEntry: connection.info.chromeEntry } : {}) } : {}) } : {}),
      ...(agent.status === "online" && connection?.info.browserReadiness?.sourceId === agent.sourceId
        && connection.pid !== undefined && agent.generation === connection.processGeneration
        && connection.info.pid === connection.pid && connection.info.startedAt === connection.startedAt
        ? { browserCheckInstance: connection.info.browserReadiness.instance } : {}),
      ...(capabilitySetup ? { supportsCapabilitySetup: true as const } : {}),
      ...(connection?.info.supportsCredentialSetup === true ? { supportsCredentialSetup: true as const } : {}),
      ...(agent.status === "online" && connection?.info.agentSettingsVersion === 1 && connection.pid !== undefined
        && agent.generation === connection.processGeneration && connection.info.pid === connection.pid && connection.info.startedAt === connection.startedAt
        ? { agentSettingsVersion: 1 as const } : {}),
      ...(agent.status === "online" && connection?.info.agentSettingsV2Groups?.length && connection.pid !== undefined
        && agent.generation === connection.processGeneration && connection.info.pid === connection.pid && connection.info.startedAt === connection.startedAt
        // Scheduled jobs is advertised separately: a console that predates it never
        // reads the group or includes it in a review scope.
        ? { agentSettingsV2Groups: connection.info.agentSettingsV2Groups.filter((group) => group !== "cron" && group !== "webhook-endpoints" && group !== "trigger-folders" && group !== "helpers"),
          ...(connection.info.agentSettingsV2Groups.includes("cron") ? { agentSettingsV2Cron: true as const } : {}),
          ...(connection.info.agentSettingsV2Groups.includes("helpers") ? { agentSettingsV2Helpers: true as const } : {}),
          ...(connection.info.agentSettingsV2Groups.includes("webhook-endpoints") ? { agentSettingsV2WebhookEndpoints: true as const } : {}) } : {}),
      ...(connection?.info.supportsCapabilityActions === true ? { supportsCapabilityActions: true as const } : {}),
      ...(providerUsage ? { supportsProviderUsage: true as const } : {}),
      ...(providerUsage && connection?.info.supportsProviderUsageRefresh === true ? { supportsProviderUsageRefresh: true as const } : {}),
      ...(providerUsage && connection?.info.supportsProviderUsageHistory === true ? { supportsProviderUsageHistory: true as const } : {}),
      ...(providerUsage && connection?.info.supportsProviderUsageHistoryClear === true ? { supportsProviderUsageHistoryClear: true as const } : {}),
      ...(providerAuthChecks ? { supportsProviderAuthChecks: true as const } : {}),
    };
  }

  /**
   * Compared pass to pass, this says provider authentication moved when
   * nothing on the stored summary did.
   */
  private projectedCapabilitySignature(agent: WebAgentSummary): string {
    const projected = this.decorateProjectedCapabilities(agent);
    return [
      JSON.stringify(projected.restart),
      JSON.stringify(projected.build),
      projected.browserCheckInstance ?? "",
      projected.browserIntentInstance ?? "",
      projected.supportsUploadStreams ?? false,
      JSON.stringify(projected.computerUse ?? null),
      JSON.stringify(projected.agentEntry ?? null),
      projected.chromeEntry?.version ?? "",
      projected.supportsCapabilitySetup === true ? "capabilitySetup" : "",
      projected.supportsCredentialSetup === true ? "credentialSetup" : "",
      projected.supportsCapabilityActions === true ? "capabilityActions" : "",
      projected.agentSettingsVersion === 1 ? "agentSettings:v1" : "",
      JSON.stringify(projected.agentSettingsV2Groups),
      projected.agentSettingsV2Cron === true ? "agentSettingsV2Cron" : "",
      projected.agentSettingsV2WebhookEndpoints === true ? "agentSettingsV2WebhookEndpoints" : "",
      projected.agentSettingsV2Helpers === true ? "agentSettingsV2Helpers" : "",
      projected.supportsProviderUsage === true ? "providerUsage" : "",
      projected.supportsProviderUsageRefresh === true ? "providerUsageRefresh" : "",
      projected.supportsProviderUsageHistory === true ? "providerUsageHistory" : "",
      projected.supportsProviderUsageHistoryClear === true ? "providerUsageHistoryClear" : "",
      projected.supportsProviderAuth === true ? "providerAuth" : "",
      projected.supportsManualCompaction === true ? "manualCompaction" : "",
      projected.compactionPreviewGeneration ?? "",
      projected.supportsProviderAuthChecks === true ? "providerAuthChecks" : "",
    ].join("|");
  }

  createThread(sourceId: string, input: Omit<CreateWebThreadInput, "sourceId"> = {}): WebThread {
    const agent = this.store.getAgent(sourceId);
    if (agent === undefined) {
      throw new WebConsoleError("agent_not_found", "The selected agent is no longer available.", 404);
    }
    const inherited = agent.runSettings.override;
    const model = input.model === undefined ? inherited?.model : input.model ?? undefined;
    const effort = input.effort === undefined ? inherited?.effort : input.effort ?? undefined;
    this.validateModelAndEffort(
      sourceId,
      agent,
      model,
      effort,
      input.model === undefined && inherited?.model !== undefined,
    );
    this.validateContext1M(sourceId, agent, model, input.context1M);
    const thread = this.store.createThread(sourceId, this.supportsContext1M(sourceId, agent, model) ? input : { ...input, context1M: null });
    this.emitThread("threads.changed", { thread });
    this.refreshMemberProject(thread);
    return this.projectThread(thread);
  }

  /**
   * One agent's projects, archived included.
   *
   * Unknown agents 404 from the store, like the conversation listing.
   */
  private readonly consoleToolTurns = new Set<string>();
  private browserRelay?: BrowserRelay;
  // User message ids survive queue promotion. Loss of this map is a visible
  // failure for positive rows, never permission to replay on a fresh endpoint.
  private readonly queuedBrowsers = new Map<string, BrowserFence>();
  // Neutral eligibility of queued owner messages, in this process only. A
  // lost or stale one runs the message unarmed; it is never persisted.
  private readonly queuedEntries = new Map<string, AgentEntryFence>();
  private agentAccessRevision = 0;
  private readonly agentLogoTurns = new Set<string>();

  assertConsoleToolTurn(scope: ConsoleToolScope): void {
    if (scope.kind === "external") {
      this.assertExternalToolScope(scope);
      return;
    }
    const thread = this.store.getThread(scope.threadId);
    const active = this.activeTurns.get(scope.threadId);
    if (this.stopped || !this.consoleToolTurns.has(scope.turnId) || active?.turnId !== scope.turnId
      || active.controller.signal.aborted || thread?.sourceId !== scope.sourceId || thread.archivedAt !== null
      || thread.trigger !== undefined || this.store.activeTurn(scope.threadId)?.id !== scope.turnId
      || (scope.agentLogo === true && !this.agentLogoTurns.has(scope.turnId))
      || ((scope.agentLogo === true || scope.datedSnippets === true || scope.readConversation === true) && !this.store.isOwnerConsoleTurn(scope.threadId, scope.turnId))) {
      throw new WebConsoleError("console_tool_revoked", scope.datedSnippets === true || scope.readConversation === true ? "console_tool_revoked" : "The originating turn is no longer writable.", 403);
    }
  }

  setBrowserRelay(relay: BrowserRelay): void { this.browserRelay = relay; }

  private currentBrowserFence(fence: BrowserFence): boolean {
    const { sourceId, threadId, generation, instance } = fence;
    const connection = this.connections.get(sourceId);
    const agent = this.store.getAgent(sourceId);
    const thread = this.store.getThread(threadId);
    const relay = this.browserRelay;
    // Use Computer alone needs no relay or extension; a browser mode still does.
    return !this.stopped && (fence.mode !== undefined || fence.computer === true) && thread?.id === threadId && thread.sourceId === sourceId
      && thread.canSend && thread.archivedAt === null && !thread.trigger && agent?.status === "online"
      && connection?.generation === generation && connection.processGeneration === agent.generation
      && connection.pid !== undefined && connection.pid === connection.info.pid && connection.startedAt === connection.info.startedAt
      && connection.info.browserIntent?.sourceId === sourceId && connection.info.browserIntent.instance === instance
      && !this.store.activeRestartOperation(sourceId)
      && (fence.computer !== true || connection.info.computerUse?.configured === true)
      && (fence.mode === undefined ? true : !!relay && (fence.mode === "shared"
        ? fence.chrome !== undefined && relay.connectionGeneration === fence.chrome
        : relay.extensionSeen));
  }

  /** The same live agent, process, instance and ordinary conversation; no Chrome terms. */
  private currentEntryFence(fence: AgentEntryFence): boolean {
    const { sourceId, threadId, generation, instance } = fence;
    const connection = this.connections.get(sourceId);
    const agent = this.store.getAgent(sourceId);
    const thread = this.store.getThread(threadId);
    return !this.stopped && thread?.id === threadId && thread.sourceId === sourceId
      && thread.canSend && thread.archivedAt === null && !thread.trigger && agent?.status === "online"
      && connection?.generation === generation && connection.processGeneration === agent.generation
      && connection.pid !== undefined && connection.pid === connection.info.pid && connection.startedAt === connection.info.startedAt
      && connection.info.browserIntent?.sourceId === sourceId && connection.info.browserIntent.instance === instance
      && connection.info.agentEntry?.version === 1 && !this.store.activeRestartOperation(sourceId)
      && (fence.chrome === undefined || connection.info.chromeEntry?.version === 1);
  }

  /** Whether this capability may start or continue now. The isolated browser has the manual isolated prerequisite. */
  private entryCapabilityLive(fence: AgentEntryFence, capability: AgentEntryCapability): boolean {
    if (!this.currentEntryFence(fence)) return false;
    return capability === "computer"
      ? fence.computer === true && this.connections.get(fence.sourceId)?.info.computerUse?.configured === true
      : fence.browser === true && this.browserRelay?.extensionSeen === true;
  }

  /** A change invalidates pending acceptance too, even if an endpoint later returns. */
  revalidateBrowserTurns(): void {
    for (const [messageId, fence] of this.queuedBrowsers) {
      if (!this.currentBrowserFence(fence)) this.queuedBrowsers.delete(messageId);
    }
    for (const [messageId, fence] of this.queuedEntries) {
      if (!this.currentEntryFence(fence)) this.queuedEntries.delete(messageId);
    }
    for (const { browser, entry } of this.activeTurns.values()) {
      if (browser && !this.currentBrowserFence(browser.fence)) browser.invalidate();
      // Loss ends agent-started access for the turn; the turn itself continues.
      if (entry && !entry.closed && !this.currentEntryFence(entry.fence)) entry.invalidate();
      else entry?.revalidateChrome();
    }
  }

  /** Ingress only. The entry checks the exact scope, step and capability. */
  private ownerEntry(body: Record<string, unknown>): AgentEntry {
    const { sourceId, threadId, turnId } = body;
    if (typeof sourceId !== "string" || typeof threadId !== "string" || typeof turnId !== "string") throw agentEntryRefused();
    const active = this.activeTurns.get(threadId);
    const entry = active?.entry;
    if (!entry || entry.closed || active.turnId !== turnId || active.controller.signal.aborted || entry.fence.sourceId !== sourceId
      || !this.currentEntryFence(entry.fence) || !this.store.isOwnerConsoleTurn(threadId, turnId, entry.userMessageId)) throw agentEntryRefused();
    this.assertConsoleToolTurn({ sourceId, threadId, turnId });
    return entry;
  }

  agentEntryRequest(body: Record<string, unknown>): Record<string, unknown> {
    const entry = this.ownerEntry(body);
    return entry.confirm(body, capability => this.entryCapabilityLive(entry.fence, capability));
  }

  mintAgentEntry(body: Record<string, unknown>) {
    return this.ownerEntry(body).mint(body);
  }

  /** Acceptance, promotion and this fence all run synchronously. An accepted
   * neutral browser is either waiting here or already owned by activeTurns.
   * Never carry a deny bit forward to messages accepted after this point. */
  private revokeAcceptedBrowsers(threadId: string): boolean {
    let changed = false;
    for (const [messageId, fence] of this.queuedEntries) {
      if (fence.threadId !== threadId || !fence.browser) continue;
      const { browser: _browser, chrome: _chrome, ...rest } = fence;
      if (rest.computer) this.queuedEntries.set(messageId, rest);
      else this.queuedEntries.delete(messageId);
      changed = true;
    }
    const stopped = this.activeTurns.get(threadId)?.entry?.stop("browser");
    return stopped === true || changed;
  }

  /** Browser Off is one thread-wide fence, independent of the client's last projection. */
  browserOff(threadId: string): { readonly stopped: boolean; readonly thread: WebThread } {
    const thread = this.store.getThread(threadId);
    if (!thread) throw new WebConsoleError("thread_not_found", "Conversation not found.", 404);
    const stopped = this.revokeAcceptedBrowsers(threadId);
    return { stopped, thread: this.projectThread(this.store.getThread(threadId) ?? thread) };
  }

  /** Card Stop is only for this exact turn. An action already sent may have taken effect. */
  stopAgentAccess(threadId: string, turnId: string, capability: AgentEntryCapability): { readonly stopped: boolean; readonly thread: WebThread } {
    const thread = this.store.getThread(threadId);
    if (!thread) throw new WebConsoleError("thread_not_found", "Conversation not found.", 404);
    const active = this.activeTurns.get(threadId);
    const stopped = active?.turnId === turnId && active.entry !== undefined && active.entry.stop(capability);
    return { stopped, thread: this.projectThread(this.store.getThread(threadId) ?? thread) };
  }

  private emitAgentAccess(threadId: string): void {
    if (!this.stopped) this.emitStoredThread(threadId, ["thread.changed", "threads.changed"]);
  }

  /** Ingress only. Dispatch.check verifies the exact one-shot scope and step. */
  browserDispatch(body: Record<string, unknown>): BrowserDispatch {
    const { sourceId, threadId, turnId } = body;
    if (typeof sourceId !== "string" || typeof threadId !== "string" || typeof turnId !== "string") throw browserRevoked();
    const dispatch = this.activeTurns.get(threadId)?.browser;
    if (!dispatch?.live || dispatch.turnId !== turnId || dispatch.fence.sourceId !== sourceId
      || !this.currentBrowserFence(dispatch.fence) || !this.store.isOwnerConsoleTurn(threadId, turnId, dispatch.userMessageId)) throw browserRevoked();
    this.assertConsoleToolTurn({ sourceId, threadId, turnId });
    return dispatch;
  }

  assertSharedBrowserTurn(scope: BrowserTurnScope, bound = false): void {
    // A manual Computer dispatch may coexist with a lazy Chrome slot. Never
    // use its successful bind as proof that the browser also bound.
    if (this.activeTurns.get(scope.threadId)?.entry?.sharedLive(bound)) {
      this.ownerEntry({ ...scope });
      return;
    }
    const dispatch = this.browserDispatch({ ...scope });
    if (dispatch.fence.mode !== "shared" || (bound && !dispatch.bound)) throw browserRevoked();
  }

  /**
   * The owner's console may look at (and act on) a conversation's tab group:
   * an existing, unarchived, ordinary web conversation. Cron and webhook
   * threads never have one (D10).
   */
  assertSharedBrowserThread(threadId: string): void {
    const thread = this.store.getThread(threadId);
    if (thread === undefined || thread.archivedAt !== null || thread.trigger !== undefined) {
      throw new WebConsoleError("browser_thread_unavailable", "This conversation has no shared Chrome tab group.", 404);
    }
  }

  /**
   * The user may share a tab with this conversation from the Chrome side
   * panel: the conversation the panel shows exists under exactly this id (not
   * an alias), belongs to `sourceId`, and is an unarchived, ordinary web
   * conversation. Cron and webhook threads never get a tab group (D10).
   */
  assertSharedBrowserShare(threadId: string, sourceId: string): void {
    const thread = this.store.getThread(threadId);
    if (thread === undefined || thread.id !== threadId || thread.sourceId !== sourceId || thread.archivedAt !== null || thread.trigger !== undefined) {
      throw new WebConsoleError("browser_thread_unavailable", "This conversation cannot share a Chrome tab.", 404);
    }
  }

  /** The tab group a conversation drives in shared Chrome: `mono · <title>`, in its project's colour when it has one. */
  sharedBrowserGroup(threadId: string): { readonly title: string; readonly color?: "grey" | "blue" | "purple" | "yellow" | "pink" } {
    const thread = this.store.getThread(threadId);
    const name = (thread?.title ?? "").trim() || "Conversation";
    const title = `mono · ${name.length > 24 ? `${name.slice(0, 23)}…` : name}`;
    const project = thread?.projectId === null || thread?.projectId === undefined ? undefined : this.store.getProject(thread.projectId);
    const color = project?.color === "blue" ? "blue" : project?.color === "purple" ? "purple" : project?.color === "amber" ? "yellow"
      : project?.color === "rose" ? "pink" : project?.color === "default" ? "grey" : undefined;
    return color === undefined ? { title } : { title, color };
  }

  emitBrowserChanged(status: WebBrowserStatus): void {
    this.emit("browser.changed", undefined, status);
  }

  /**
   * A channel-turn scope stays bound to the discovered process generation that
   * asked for it: a restarted or vanished agent process revokes it, as does
   * this service stopping. The owning process revokes it when its turn settles.
   */
  assertExternalToolScope(scope: ExternalConsoleToolScope): void {
    const connection = this.connections.get(scope.sourceId);
    if (this.stopped || connection === undefined || connection.pid !== scope.pid
      || this.store.getAgent(scope.sourceId) === undefined) {
      throw new WebConsoleError("console_tool_revoked", "The originating turn is no longer writable.", 403);
    }
  }

  harnessConversations(sourceId: string, pid: number, tool: string, args: Record<string, unknown>): Record<string, unknown> {
    const connection = this.connections.get(sourceId);
    if (this.stopped || connection?.pid !== pid || this.store.getAgent(sourceId)?.status !== "online") {
      throw new WebConsoleError("agent_not_running", "The web console has no live connection to that agent process.", 409);
    }
    return readHarnessConversations(this.store, sourceId, tool, args);
  }

  /** Mirror a channel's observations into projects and announce what changed. */
  observeExternalConversations(
    sourceId: string,
    channel: WebExternalConversationChannel,
    observations: readonly ExternalConversationObservation[],
  ): { readonly truncated: boolean } {
    const commit = this.store.observeExternalConversations(sourceId, channel, observations);
    for (const id of commit.projects) this.refreshProject(id);
    return { truncated: commit.truncated };
  }

  externalTurnContext(sourceId: string, channel: WebExternalConversationChannel, key: string): ExternalTurnContext {
    return this.store.externalTurnContext(sourceId, channel, key);
  }

  markExternalConversationGone(sourceId: string, channel: WebExternalConversationChannel, key: string): void {
    const { projectId } = this.store.markExternalConversationGone(sourceId, channel, key);
    if (projectId !== undefined) this.refreshProject(projectId);
  }

  resolveExternalProjectDestination(sourceId: string, channel: WebExternalConversationChannel, projectId: string): { readonly key: string; readonly label: string } {
    return this.store.resolveExternalProjectDestination(sourceId, channel, projectId);
  }

  consoleToolOperation(scope: ConsoleToolScope, operation: ConsoleToolOperation): Record<string, unknown> {
    if (scope.kind !== "external" && scope.agentLogo === true) {
      throw new WebConsoleError("console_tool_forbidden", "This capability only sets an agent logo.", 403);
    }
    this.assertConsoleToolTurn(scope);
    const commit = this.store.consoleToolOperation(scope, operation);
    for (const id of commit.threads) {
      const thread = this.store.getThread(id);
      if (thread !== undefined) {
        this.emitThread("thread.changed", { thread });
        this.emitThread("threads.changed", { thread });
      }
    }
    for (const id of commit.tags) {
      const tag = this.store.getTag(id);
      if (tag !== undefined) this.emitTag({ tag });
    }
    for (const tagId of commit.deletedTags) this.emitTag({ tagId, removed: true });
    for (const id of commit.projects) this.refreshProject(id);
    for (const projectId of commit.deletedProjects) this.emitProject({ projectId, removed: true });
    if (commit.threads.length > 0 && (operation.tool === "SetWakeSchedule" || operation.tool === "ClearWakeSchedule")) this.dispatchWakes();
    if (commit.threads.length > 0 && operation.tool === "CreateChildConversation") this.dispatchBranchOperations();
    return commit.result;
  }

  tags(sourceId: string): WebTag[] { return this.store.listTags(sourceId); }

  createTag(input: CreateWebTagInput): WebTag {
    const tag = this.store.createTag(input);
    this.emitTag({ tag });
    return tag;
  }

  patchTag(id: string, patch: PatchWebTagInput): WebTag {
    const tag = this.store.patchTag(id, patch);
    this.emitTag({ tag });
    return tag;
  }

  deleteTag(id: string): void {
    for (const threadId of this.store.deleteTag(id)) {
      const thread = this.store.getThread(threadId)!;
      this.emitThread("thread.changed", { thread });
      this.emitThread("threads.changed", { thread });
    }
    this.emitTag({ tagId: id, removed: true });
  }

  projects(sourceId: string): WebProject[] {
    return this.store.listProjects(sourceId);
  }

  createProject(input: CreateWebProjectInput): WebProject {
    const project = this.store.createProject({
      sourceId: input.sourceId,
      name: input.name.trim(),
      context: input.context ?? "",
      ...(input.color === undefined ? {} : { color: input.color }),
    });
    this.emitProject({ project });
    return project;
  }

  patchProject(id: string, patch: PatchWebProjectInput): WebProject {
    if (patch.name === undefined && patch.context === undefined && patch.archived === undefined && patch.color === undefined) {
      throw new WebConsoleError("invalid_project", "Provide name, context, color, or archived.", 400);
    }
    const project = this.store.patchProject(id, {
      ...(patch.name === undefined ? {} : { name: patch.name.trim() }),
      ...(patch.context === undefined ? {} : { context: patch.context }),
      ...(patch.color === undefined ? {} : { color: patch.color }),
      ...(patch.archived === undefined ? {} : { archived: patch.archived }),
    });
    this.emitProject({ project });
    return project;
  }

  /**
   * Delete one project and detach its chats back to the agent.
   *
   * Detached summaries go out first -- with their bumped revisions -- so a
   * console applies them before the removal tells it the project is gone and
   * its member page must close.
   */
  deleteProject(id: string): void {
    const members = this.store.deleteProject(id);
    for (const memberId of members) {
      const thread = this.store.getThread(memberId);
      if (thread === undefined) continue;
      this.emitThread("thread.changed", { thread });
      this.emitThread("threads.changed", { thread });
    }
    this.emitProject({ projectId: id, removed: true });
  }

  threadUsage(id: string): Promise<import("./contracts.js").WebThreadUsage> {
    return this.store.threadUsage(id);
  }

  thread(id: string, options: WebTranscriptShape = {}): WebThreadDetail {
    const detail = this.store.getThreadDetail(id);
    if (detail === undefined) throw new WebConsoleError("thread_not_found", "Conversation not found.", 404);
    return this.decorateThreadDetail(detail, options);
  }

  branchContext(id: string): WebBranchContext | undefined {
    return this.store.branchContext(id);
  }

  listBranches(id: string): WebThread[] {
    return this.store.listBranches(id).map(thread => this.projectThread(thread));
  }

  createBranch(parentThreadId: string, input: CreateBranchInput = {}): WebThread {
    return this.branchCreated(this.store.createBranch(parentThreadId, input));
  }

  createAgentBranch(scope: WebConsoleToolScope, input: AgentBranchInput): WebThread {
    this.assertConsoleToolTurn(scope);
    return this.branchCreated(this.store.createAgentBranch(scope, input));
  }

  private branchCreated(thread: WebThread): WebThread {
    this.emitStoredThread(thread.id, ["thread.changed", "threads.changed"]);
    this.refreshMemberProject(thread);
    this.dispatchBranchOperations();
    return this.projectThread(this.store.getThread(thread.id)!);
  }

  retryBranch(id: string, mode: BranchMode): WebThread {
    this.store.retryBranch(id, mode);
    this.emitStoredThread(id, ["thread.changed", "threads.changed"]);
    this.dispatchBranchOperations();
    return this.projectThread(this.store.getThread(id)!);
  }

  branchTaskAction(id: string, action: "start" | "cancel"): WebThread {
    this.store.branchTaskAction(id, action);
    this.emitStoredThread(id, ["thread.changed", "threads.changed"]);
    this.dispatchBranchStarts();
    return this.projectThread(this.store.getThread(id)!);
  }

  /** Invoked after commit, on reconnect and from the wake timer. Only pending work is replayable. */
  dispatchBranchOperations(): void {
    if (this.stopped) return;
    for (const { id, sourceId, mode } of this.store.pendingBranchDispatches()) {
      const connection = this.connections.get(sourceId);
      if (mode !== "empty" && !connection) continue;
      const op = this.store.claimBranchDispatch(id);
      if (!op) continue;
      this.emitStoredThread(id, ["thread.changed", "threads.changed"]);
      void this.runBranchDispatch(op, connection).catch(error => {
        this.options.logger?.error?.("Branch dispatch settlement failed.", { threadId: id, errorCode: errorCode(error) ?? "unknown" });
      });
    }
    this.dispatchBranchStarts();
  }

  private async runBranchDispatch(op: BranchDispatch, connection?: AgentConnection): Promise<void> {
    let sent = false;
    try {
      let summary;
      if (op.mode === "summary") {
        if (!op.boundary.finishedAt) throw new WebConsoleError("no_branch_prose", "No settled history to summarize.", 409);
        const preview = !this.options.branchSummaryStrategy && connection?.preview && await this.currentPreviewOwner(op.sourceId, connection)
          ? connection.preview : undefined;
        if (this.stopped) return;
        if (this.connections.get(op.sourceId)?.generation !== connection?.generation) {
          throw new WebConsoleError("agent_changed", "Agent changed during preparation.", 409);
        }
        const strategy = this.options.branchSummaryStrategy ?? (connection?.info.contextFork
          ? operatorBranchSummary(preview?.client ?? connection.client, this.resolveTurnSelection(op.threadId)) : undefined);
        if (!strategy) throw new WebConsoleError("branch_summary_unsupported", "Summary unavailable.", 409);
        sent = true;
        const current: { progress?: AgentCompactionProgress } = {};
        this.branchProgress.set(op.threadId, current);
        try {
          const result = await strategy.dispatch(op, progress => {
            if (this.stopped || this.branchProgress.get(op.threadId) !== current) return;
            current.progress = progress;
            this.emitStoredThread(op.threadId, ["thread.changed"]);
          });
          if ("failure" in result) {
            sent = false;
            throw new WebConsoleError(result.failure, "Branch summary was refused.", 409);
          }
          // A revoked preview owner can still settle the fork by receipt.
          if (preview && connection && result.text !== undefined && "receipt" in result && !await this.currentPreviewOwner(op.sourceId, connection)) {
            const { text: _text, ...receipt } = result;
            summary = receipt;
          } else summary = result;
        } finally { this.branchProgress.delete(op.threadId); }
      } else if (op.mode === "transcript") {
        if (!connection || connection.info.contextImport?.version !== 1
          || connection.info.contextImport.maxTextBytes < AGENT_CONTEXT_IMPORT_MAX_TEXT_BYTES) {
          throw new WebConsoleError("context_import_unsupported", "Context import unavailable.", 409);
        }
        const preview = op.snapshotText === undefined && op.boundary.previewMarkerId
          ? await this.getCompactionPreview(op.parentThreadId, op.boundary.previewMarkerId) : undefined;
        if (this.stopped) return;
        if (this.connections.get(op.sourceId)?.generation !== connection.generation) {
          throw new WebConsoleError("agent_changed", "Agent changed during preparation.", 409);
        }
        const text = this.store.prepareBranchTranscript(op, preview?.text);
        sent = true;
        await connection.client.recordContextImport(`web:${op.threadId}`, text, op.idempotencyKey);
      }
      // Empty is intentionally a local no-op: importing invented text would not be empty.
      if (!this.stopped) this.store.completeBranchDispatch(op.threadId, summary);
    } catch (error) {
      if (this.stopped) return;
      // A strategy throw never proves non-commit. Only an explicit refusal
      // above resets sent; context import has its own definitive error codes.
      const refusedImport = op.mode === "transcript" && error instanceof WebConsoleError
        && ["context_import_failed", "context_import_conflict", "context_import_unsupported"].includes(error.code);
      if (sent && !refusedImport) this.store.failBranchDispatch(op.threadId, "outcome_unknown", "unknown");
      else {
        const known = refusedImport || error instanceof WebConsoleError && ["branch_summary_unsupported", "anchor_compacted",
          "summary_failed", "summary_too_large", "summary_truncated", "context_import_failed", "context_import_conflict", "compaction_preview_unavailable", "agent_changed", "no_branch_prose"].includes(error.code);
        this.store.failBranchDispatch(op.threadId, known ? error.code : "snapshot_failed");
      }
    }
    if (this.stopped) return;
    this.emitStoredThread(op.threadId, ["thread.changed", "threads.changed"]);
    this.dispatchBranchStarts();
  }

  private dispatchBranchStarts(): void {
    if (this.stopped) return;
    for (const id of this.store.expireBranchTasks()) this.emitStoredThread(id, ["thread.changed", "threads.changed"]);
    for (const { id, sourceId } of this.store.pendingBranchStarts()) {
      const connection = this.connections.get(sourceId);
      if (!connection || this.activeTurns.has(id) || this.hostWakeReservations.has(id)
        || this.activeCompactions.has(id) || this.drainingLiveInputThreads.has(id)) continue;
      try {
        const claim = this.store.claimBranchStart(id, sourceId, () => !this.stopped && this.connections.get(sourceId) === connection,
          this.resolveTurnSelection(id));
        if (!claim) continue;
        const { started, prompt } = claim;
        this.emitStoredThread(id, ["thread.changed", "threads.changed"]);
        this.emit("message.changed", id, { messageId: started.assistantMessageId, updatedAt: started.thread.updatedAt });
        this.emit("turn.changed", id, { turn: started.thread.runState });
        this.detachTurn(id, this.launchTurn(started, connection.client, prompt, undefined, "branch").completion);
      } catch (error) {
        this.options.logger?.error?.("Branch task admission failed.", { threadId: id, errorCode: errorCode(error) ?? "unknown" });
      }
    }
  }

  threadsPage(input: {
    readonly tree?: boolean;
    readonly sourceId: string;
    readonly archived: boolean;
    readonly limit?: number;
    readonly before?: string;
    readonly scope?: WebThreadListScope;
    readonly projectId?: string;
    readonly tagId?: string;
  }): WebThreadPage {
    const page = this.store.listThreadsPage(input);
    return { ...page, threads: page.threads.map((thread) => this.projectThread(thread)) };
  }

  /**
   * What is running across the whole fleet.
   *
   * The SAME projection a bootstrap carries, from the same store method: a
   * console re-reads this after any event that could have changed membership,
   * and a second reading of the question would let the refresh disagree with
   * the snapshot it is refreshing.
   */
  activeThreads(): WebActiveThreads {
    const active = this.store.listActiveThreads();
    return { ...active, threads: active.threads.map((thread) => this.projectThread(thread)) };
  }

  /**
   * Read-only, so it emits nothing: a search changes no state that another
   * console tab needs to hear about.
   */
  searchThreads(input: SearchWebThreadsInput): WebThreadSearchPage {
    const page = this.store.searchThreads(input);
    return { ...page, hits: page.hits.map((hit) => ({ ...hit, thread: this.projectThread(hit.thread) })) };
  }

  private pdfExportController: AbortController | undefined;
  /** The export's drawing, awaited on stop so no browser outlives the service. */
  private pdfDrawing: Promise<unknown> | undefined;

  /**
   * The conversation as a PDF. HTML pages, Mermaid diagrams, SVG, WebP and GIF
   * are drawn in an installed browser in the console's `theme` (the built
   * console in `staticDir` supplies the diagram renderer); without one they
   * are named.
   */
  async exportPdf(id: string, signal?: AbortSignal, options: { readonly theme?: WebTheme; readonly staticDir?: string } = {}): Promise<{ bytes: Buffer; filename: string }> {
    if (this.stopped) throw new WebConsoleError("service_stopping", "The web service is stopping.", 503);
    if (this.pdfExportController !== undefined) throw new WebConsoleError("pdf_busy", "Another PDF is being generated. Try again shortly.", 429);
    const controller = new AbortController();
    this.pdfExportController = controller;
    const started = Date.now();
    const expire = (): void => controller.abort(new WebConsoleError("pdf_timeout", "PDF export took too long. Try a shorter conversation.", 504));
    let timeout = setTimeout(expire, PDF_LIMITS.timeoutMs);
    const abort = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    try {
      abort.throwIfAborted();
      const { thread, messages } = this.store.pdfMessages(id);
      const conversation = pdfConversation(thread.title, this.currentDate().toISOString(), messages);
      const images: PdfImage[] = [];
      let bytes = 0; let pixels = 0; let attempts = 0;
      for (const message of conversation.messages) for (const attachment of message.attachments) {
        abort.throwIfAborted();
        if (!["image/png", "image/jpeg"].includes(attachment.mediaType)
          || attachment.sizeBytes > PDF_LIMITS.imageBytes || attachment.sizeBytes <= 0
          || attempts >= PDF_LIMITS.images || bytes + attachment.sizeBytes > PDF_LIMITS.totalImageBytes) continue;
        attempts++;
        // Reserve the declared size even when an unavailable source fails, so
        // adversarial metadata cannot cause unlimited best-effort transfers.
        bytes += attachment.sizeBytes;
        try {
          const data = await this.pdfAttachmentBytes(thread.id, attachment, abort);
          const count = pdfImagePixels(data, attachment.mediaType);
          if (count === undefined || pixels + count > PDF_LIMITS.totalImagePixels) continue;
          pixels += count;
          images.push({ key: attachment.key, bytes: data });
        } catch { abort.throwIfAborted(); /* Named placeholder; do not expose internal diagnostics. */ }
      }
      let pictures: PdfPicture[] = [];
      const plan = conversation.messages.some(pdfMayDraw) ? await planPdfWorker(conversation, abort, this.options.logger) : [];
      if (plan.length > 0) {
        // Drawing gets its own share of time on top of the export's.
        clearTimeout(timeout);
        timeout = setTimeout(expire, Math.max(0, started + PDF_LIMITS.timeoutMs + PDF_LIMITS.drawTimeoutMs - Date.now()));
        const drawing = drawPdfPictures(plan, {
          executable: this.options.pdfBrowser !== undefined ? this.options.pdfBrowser : findPdfBrowser() ?? null,
          theme: options.theme ?? DEFAULT_WEB_THEME,
          staticDir: options.staticDir ?? fileURLToPath(new URL("../webapp/dist", import.meta.url)),
          signal: abort,
          deadline: Date.now() + PDF_LIMITS.drawTimeoutMs,
          bytes: PDF_LIMITS.totalImageBytes - bytes,
          read: (attachment, readSignal) => this.pdfAttachmentBytes(thread.id, attachment, readSignal),
          ...(this.options.logger === undefined ? {} : { logger: this.options.logger }),
        });
        this.pdfDrawing = drawing;
        try { pictures = await drawing; } finally { this.pdfDrawing = undefined; }
      }
      return { bytes: await renderPdfWorker(conversation, images, abort, this.options.logger, pictures), filename: pdfFilename(thread.title) };
    } finally { clearTimeout(timeout); this.pdfExportController = undefined; }
  }

  private async pdfAttachmentBytes(threadId: string, attachment: PdfAttachment, signal: AbortSignal): Promise<Buffer> {
    // Authoritative message/attachment membership, not a Markdown-supplied path.
    const message = this.store.getMessage(attachment.messageId);
    if (message?.threadId !== threadId) throw new Error("PDF attachment unavailable.");
    const stored = attachment.origin === "upload" ? this.store.getStoredAttachment(attachment.id)
      : this.store.storedReplyAttachment(message.id, attachment.id);
    if (stored !== undefined) {
      if (stored.threadId !== threadId || stored.messageId !== message.id || stored.status !== "committed"
        || !stored.uploaded || stored.sizeBytes !== attachment.sizeBytes) throw new Error("PDF attachment unavailable.");
      const handle = await openAttachment(this.store.attachmentPath(stored), fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.size !== attachment.sizeBytes || info.size > PDF_LIMITS.imageBytes) throw new Error("PDF attachment unavailable.");
        signal.throwIfAborted();
        const data = Buffer.alloc(attachment.sizeBytes);
        let offset = 0;
        while (offset < data.length) {
          signal.throwIfAborted();
          const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
          if (bytesRead === 0) throw new Error("PDF attachment unavailable.");
          offset += bytesRead;
        }
        const extra = await handle.read(Buffer.alloc(1), 0, 1, offset);
        if (extra.bytesRead !== 0) throw new Error("PDF attachment unavailable.");
        return data;
      } finally { await handle.close(); }
    }
    if (attachment.origin !== "reply") throw new Error("PDF attachment unavailable.");
    const part = this.replyPartAccess(threadId, message.id, attachment.id, "attachment");
    if (part.type !== "attachment" || part.contentUrl === undefined) throw new Error("PDF attachment unavailable.");
    const access = new URL(part.contentUrl, "http://localhost").searchParams;
    const { response } = await this.replyAttachment(threadId, message.id, attachment.id,
      access.get("expires")!, access.get("token")!, signal);
    if (!response.ok || response.body === null) throw new Error("PDF attachment unavailable.");
    const declared = response.headers.get("content-length");
    if (declared !== null && Number(declared) !== attachment.sizeBytes) { await response.body.cancel(); throw new Error("PDF attachment unavailable."); }
    const chunks: Buffer[] = []; let length = 0;
    const reader = response.body.getReader();
    const cancelRead = (): void => { void reader.cancel().catch(() => undefined); };
    signal.addEventListener("abort", cancelRead, { once: true });
    try {
      while (true) {
        signal.throwIfAborted();
        const next = await reader.read();
        if (next.done) break;
        length += next.value.length;
        if (length > attachment.sizeBytes || length > PDF_LIMITS.imageBytes) throw new Error("PDF attachment too large.");
        chunks.push(Buffer.from(next.value));
      }
    } finally { signal.removeEventListener("abort", cancelRead); await reader.cancel().catch(() => undefined); reader.releaseLock(); }
    signal.throwIfAborted();
    const data = Buffer.concat(chunks);
    if (data.length !== attachment.sizeBytes || `sha256:${createHash("sha256").update(data).digest("hex")}` !== part.integrityId.toLowerCase()) throw new Error("PDF attachment unavailable.");
    return data;
  }

  messagePage(
    threadId: string,
    input: { readonly limit?: number; readonly before?: string } & WebTranscriptShape,
  ): WebMessagePage {
    // The store pages; the shape is a view concern and has no business reaching it.
    const { full, ...query } = input;
    const page = this.store.listMessagesPage(threadId, query);
    const shape: WebTranscriptShape = full === undefined ? {} : { full };
    return { ...page, messages: this.shapeMessages(page.messages, shape) };
  }

  /**
   * ONE message, at the version it currently holds.
   *
   * The recovery a streamed transcript needs: a console whose delta no longer
   * chains onto the `seq` it is holding re-reads the one message rather than
   * the conversation around it. Addressed by (conversation, message) for the
   * same reason the tool-call read is -- a message id is not a capability, and
   * a lookup that took it alone would serve any caller any conversation.
   */
  message(threadId: string, messageId: string, options: WebTranscriptShape = {}): WebMessage {
    const thread = this.store.getThread(threadId);
    const message = this.store.getMessage(messageId);
    if (thread === undefined || message === undefined || message.threadId !== thread.id) {
      throw new WebConsoleError("message_not_found", "The message is unavailable.", 404);
    }
    return this.shapeMessage(message, options);
  }

  /**
   * The untruncated payloads of ONE tool call, for a transcript that was served
   * a preview of it.
   *
   * Addressed by (conversation, message, tool call) rather than by tool-call id
   * alone: the id is not a capability, and a lookup that took it on its own
   * would hand any caller any conversation's transcript.
   */
  toolCallPart(threadId: string, messageId: string, toolCallId: string): WebMessagePart {
    const thread = this.store.getThread(threadId);
    const message = this.store.getMessage(messageId);
    if (thread === undefined || message === undefined || message.threadId !== thread.id) {
      throw new WebConsoleError("tool_call_not_found", "The tool call is unavailable.", 404);
    }
    const owned = message.parts.find(
      (part): part is WebToolCallPart | WebSubagentPart =>
        (part.type === "tool-call" || part.type === "subagent") && part.toolCallId === toolCallId,
    );
    const trust = this.store.toolPayloadTrust(message.id);
    if (owned !== undefined) return nameWholePayloads(this.store.hydrateToolPayloads(message.id, owned), trust, owned);
    for (const part of message.parts) {
      if (part.type !== "subagent") continue;
      const call = part.calls.find((candidate) => candidate.toolCallId === toolCallId);
      // A subagent's child owns no part of its own, so it answers as the
      // tool-call part it would have been outside the delegation.
      if (call !== undefined) return nameWholePayloads(this.store.hydrateToolPayloads(message.id, { type: "tool-call" as const, ...call }), trust, call);
    }
    throw new WebConsoleError("tool_call_not_found", "The tool call is unavailable.", 404);
  }

  /**
   * Re-mint a browser capability from the authoritative durable message. The
   * HTTP route supplies exact-origin console authority; stale access tokens are
   * deliberately not accepted as renewable credentials.
   */
  replyPartAccess(
    threadId: string,
    messageId: string,
    partId: string,
    type: "attachment" | "mcp_app",
  ): WebRichReplyPart {
    const { message, part } = this.requireReplyPart(threadId, messageId, partId, type);
    this.assertReplyPartRetained(part);
    return this.decorateReplyPart(message, part);
  }

  async replyAttachment(
    threadId: string,
    messageId: string,
    partId: string,
    expires: string,
    token: string,
    signal?: AbortSignal,
  ): Promise<{
    readonly part: Extract<WebMessagePart, { type: "attachment" }>;
    readonly response: Response;
    /** See {@link WebService.authorizeReplyPart}; the route's `max-age`. */
    readonly remainingSeconds: number;
  }> {
    const { thread, part, remainingSeconds } = this.authorizeReplyPart(
      threadId,
      messageId,
      partId,
      "attachment",
      expires,
      token,
    );
    const connection = this.connections.get(thread.sourceId);
    if (connection === undefined || connection.info.replyAttachments?.version !== 1) {
      throw new WebConsoleError("reply_attachment_unavailable", "The attachment source is offline or incompatible.", 409);
    }
    const attachment: AgentReplyAttachmentPart = {
      type: "attachment",
      id: part.id,
      reference: { scheme: "mono-agent-artifact", id: part.artifactId },
      name: part.name,
      mediaType: part.mediaType,
      sizeBytes: part.sizeBytes,
      integrityId: part.integrityId,
      ...(part.expiresAt === undefined ? {} : { expiresAt: part.expiresAt }),
    };
    const response = await connection.client.replyArtifact(
      this.conversationIdForThread(thread.id),
      attachment,
      signal,
    );
    return { part, response, remainingSeconds };
  }

  async mcpAppResource(
    threadId: string,
    messageId: string,
    partId: string,
    expires: string,
    token: string,
    signal?: AbortSignal,
  ): Promise<AgentMcpAppResource> {
    const { thread, part } = this.authorizeReplyPart(
      threadId,
      messageId,
      partId,
      "mcp_app",
      expires,
      token,
    );
    const connection = this.connections.get(thread.sourceId);
    if (connection === undefined || connection.info.mcpApps?.bridgeVersion !== 1) {
      throw new WebConsoleError("mcp_app_unavailable", "The MCP App source is offline or incompatible.", 409);
    }
    const resource = await connection.client.mcpAppResource(
      this.conversationIdForThread(thread.id),
      part.invocationId,
      part.connectionId,
      signal,
    );
    if (
      resource.app.invocationId !== part.invocationId
      || resource.app.connectionId !== part.connectionId
      || resource.app.resourceUri !== part.resourceUri
      || resource.app.protocolVersion !== part.protocolVersion
    ) {
      throw new WebConsoleError("mcp_app_identity_mismatch", "The MCP App identity changed after publication.", 409);
    }
    return resource;
  }

  async mcpAppRequest(
    threadId: string,
    messageId: string,
    partId: string,
    expires: string,
    token: string,
    input: Pick<AgentMcpAppHostRequest, "method" | "params" | "confirmed">,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const { thread, part } = this.authorizeReplyPart(
      threadId,
      messageId,
      partId,
      "mcp_app",
      expires,
      token,
    );
    const confirmationRequired = input.method === "tools/call"
      || input.method === "ui/open-link"
      || input.method === "ui/update-model-context";
    if (confirmationRequired && input.confirmed !== true) {
      throw new WebConsoleError("mcp_app_confirmation_required", "Confirm this MCP App action before continuing.", 409);
    }
    const connection = this.connections.get(thread.sourceId);
    if (connection === undefined || connection.info.mcpApps?.bridgeVersion !== 1) {
      throw new WebConsoleError("mcp_app_unavailable", "The MCP App source is offline or incompatible.", 409);
    }
    return await connection.client.mcpAppRequest(
      this.conversationIdForThread(thread.id),
      {
        invocationId: part.invocationId,
        connectionId: part.connectionId,
        method: input.method,
        ...(input.params === undefined ? {} : { params: input.params }),
        ...(input.confirmed === undefined ? {} : { confirmed: input.confirmed }),
      },
      signal,
    );
  }

  async registerWebPushSubscription(input: {
    readonly endpoint: string;
    readonly p256dh: string;
    readonly auth: string;
    readonly expirationTime?: number;
    readonly siteOrigin: string;
    readonly previousSubscriptionId?: string;
    readonly previousEndpoint?: string;
  }): Promise<WebPushSubscriptionStatus> {
    if (input.previousSubscriptionId !== undefined && input.previousEndpoint !== undefined) {
      throw new WebConsoleError(
        "invalid_push_subscription",
        "A replacement may identify the previous subscription by id or endpoint, but not both.",
        400,
      );
    }
    validateWebPushKeys(input.p256dh, input.auth);
    const endpoint = await validateWebPushEndpoint(input.endpoint, this.options.pushDnsResolver);
    const previousEndpoint = input.previousEndpoint === undefined
      ? undefined
      : normalizeWebPushEndpoint(input.previousEndpoint);
    if (input.expirationTime !== undefined
      && (!Number.isSafeInteger(input.expirationTime) || input.expirationTime <= this.currentDate().getTime())) {
      throw new WebConsoleError("invalid_push_subscription", "The push subscription expiration is invalid.", 400);
    }
    return this.store.registerWebPushSubscription({
      endpoint: endpoint.endpoint,
      p256dh: input.p256dh,
      auth: input.auth,
      ...(input.expirationTime === undefined ? {} : { expirationTime: input.expirationTime }),
      siteOrigin: input.siteOrigin,
      keyFingerprint: this.pushIdentity.fingerprint,
      ...(input.previousSubscriptionId === undefined ? {} : { previousSubscriptionId: input.previousSubscriptionId }),
      ...(previousEndpoint === undefined ? {} : { previousEndpoint }),
    });
  }

  webPushSubscription(id: string): WebPushSubscriptionStatus {
    const subscription = this.store.getWebPushSubscription(id);
    if (subscription === undefined) {
      throw new WebConsoleError("push_subscription_not_found", "Notification subscription not found.", 404);
    }
    return subscription;
  }

  disableWebPushSubscription(id: string): void {
    this.store.disableWebPushSubscription(id);
  }

  testWebPushSubscription(id: string): WebPushSubscriptionStatus {
    this.store.enqueueWebPushTest(id);
    this.pushDispatcher.wake();
    return this.webPushSubscription(id);
  }

  acknowledgeWebPushEvent(eventId: string, subscriptionId: string, token: string): void {
    if (!this.validPushAckToken(eventId, token)) return;
    this.store.acknowledgeWebPushEvent(eventId, subscriptionId);
  }

  webPushDegraded(): boolean {
    return this.pushDispatcher.isDegraded();
  }

  async pendingAsk(threadId: string): Promise<ChannelAskSnapshot | undefined> {
    const thread = this.store.getThread(threadId);
    if (thread === undefined) throw new WebConsoleError("thread_not_found", "Conversation not found.", 404);
    threadId = thread.id;
    const connection = this.connections.get(thread.sourceId);
    if (connection === undefined) throw new WebConsoleError("agent_offline", "This agent is offline.", 409);
    if (!connection.info.supportsAskUser) return undefined;
    const snapshot = await connection.client.pendingAsk(
      this.store.cronConversationIdForThread(thread.id) ?? `web:${thread.id}`,
      AbortSignal.timeout(INFO_TIMEOUT_MS),
    );
    if (!this.stopped && snapshot !== undefined && isFuturePendingAsk(snapshot, this.currentDate())
      && this.enqueueAskPush(thread.id, snapshot)) {
      this.emitStoredThread(thread.id, ["thread.changed", "threads.changed"]);
    }
    return snapshot;
  }

  async ask(threadId: string, interactionId: string): Promise<ChannelAskSnapshot | undefined> {
    const thread = this.store.getThread(threadId);
    if (thread === undefined) throw new WebConsoleError("thread_not_found", "Conversation not found.", 404);
    const connection = this.connections.get(thread.sourceId);
    if (connection === undefined) throw new WebConsoleError("agent_offline", "This agent is offline.", 409);
    if (!connection.info.supportsAskById) return undefined;
    return await connection.client.ask(interactionId, AbortSignal.timeout(INFO_TIMEOUT_MS));
  }

  async submitAsk(
    threadId: string,
    interactionId: string,
    answers: readonly ChannelAskAnswer[],
  ): Promise<ChannelAskSubmissionResult> {
    const thread = this.store.getThread(threadId);
    if (thread === undefined) throw new WebConsoleError("thread_not_found", "Conversation not found.", 404);
    const connection = this.connections.get(thread.sourceId);
    if (connection === undefined || !connection.info.supportsAskUser) {
      throw new WebConsoleError("ask_user_unavailable", "This agent does not support interactive questions.", 409);
    }
    const conversationId = this.store.cronConversationIdForThread(thread.id) ?? `web:${thread.id}`;
    const turnId = thread.runState.id;
    const result = await connection.client.submitAsk(conversationId, interactionId, answers);
    if (result.accepted) {
      this.store.staleWebPushEvent(`ask:${interactionId}`, "answered");
      // An accepted partial answer is still waiting for the remaining answers:
      // the Inbox row now names the question that is.
      if (result.snapshot?.status === "pending" && result.snapshot.interactionId === interactionId) {
        this.enqueueAskPush(thread.id, result.snapshot);
      }
      if (result.snapshot?.status !== "pending") {
        this.noteAskAnswered(interactionId);
        const watch = turnId === undefined ? undefined : this.askWatches.get(turnId);
        if (watch !== undefined) watch.answeredInteractionId = interactionId;
        const waiting = this.awaitingInput.get(thread.id);
        if (waiting?.interactionId === interactionId && waiting.turnId === turnId) {
          this.clearAwaitingInput(thread.id, waiting);
        }
      }
    }
    return result;
  }

  patchThread(id: string, patch: PatchWebThreadInput): WebThread {
    const current = this.store.getThread(id);
    const agent = current === undefined ? undefined : this.store.getAgent(current.sourceId);
    if (agent !== undefined && current !== undefined) {
      const model = patch.model === undefined ? current.runModel ?? undefined : patch.model ?? undefined;
      this.validateContext1M(current.sourceId, agent, model, patch.context1M);
      if (patch.model !== undefined && !this.supportsContext1M(current.sourceId, agent, model)) patch = { ...patch, context1M: null };
    }
    if ((patch.projectId !== undefined || patch.tagIds !== undefined) && patch.ifRunConfigUnset === true) {
      throw new WebConsoleError("invalid_request", "projectId and tagIds cannot be combined with ifRunConfigUnset.", 400);
    }
    if (patch.ifRunConfigUnset === true) {
      // Compare-and-set for the console's one-time adoption of a browser-local
      // override. Whoever set an override first keeps it; the loser adopts what
      // it reads back, and no event is emitted because nothing changed.
      //
      // The check and the write are one `BEGIN IMMEDIATE` inside the store, not
      // two calls from here: this request handler is synchronous, so no other
      // HTTP request can interleave, but the process lease is held on a
      // separate database file and does not stop a second connection to the
      // state DB from writing between a bare read and a bare write.
      const result = this.store.patchThreadIfRunConfigUnset(id, patch);
      if (!result.applied) return this.projectThread(result.thread);
      this.emitThread("thread.changed", { thread: result.thread });
      this.emitThread("threads.changed", { thread: result.thread });
      return this.projectThread(result.thread);
    }
    const before = this.store.getThread(id);
    const thread = this.store.patchThread(id, patch);
    if (thread.archivedAt !== null) this.revalidateBrowserTurns();
    if (patch.archived === false) this.dispatchBranchOperations();
    if (patch.tagIds !== undefined && before?.revision === thread.revision) return this.projectThread(thread);
    this.emitThread("thread.changed", { thread });
    this.emitThread("threads.changed", { thread });
    if (before?.projectId !== thread.projectId || before?.archivedAt !== thread.archivedAt) {
      if (before?.projectId !== undefined && before.projectId !== null && before.projectId !== thread.projectId) {
        this.refreshProject(before.projectId);
      }
      this.refreshMemberProject(thread);
    }
    return this.projectThread(thread);
  }

  async deleteThread(id: string, options: { readonly emptyOnly?: boolean } = {}): Promise<number> {
    const resolved = this.store.getThread(id)?.id;
    if (resolved === undefined) throw new WebConsoleError("thread_not_found", "Conversation not found.", 404);
    const projectId = this.store.getThread(resolved)?.projectId ?? null;
    const children = this.store.listBranches(resolved);
    if (this.activeTurns.has(resolved) || children.some(child => this.activeTurns.has(child.id))) {
      throw new WebConsoleError("turn_active", "Cancel the active turn before deleting this conversation.", 409);
    }
    const result = await this.store.deleteArchivedThread(resolved, options);
    if (result.orphanedFiles > 0) {
      this.options.logger?.warn?.("Deleted a web conversation with attachment files deferred to orphan cleanup.", {
        threadId: resolved,
        count: result.orphanedFiles,
      });
    }
    for (const threadId of [resolved, ...children.map(child => child.id)]) {
      this.emitThread("thread.changed", { threadId, removed: true });
      this.emitThread("threads.changed", { threadId, removed: true });
    }
    if (projectId !== null) this.refreshProject(projectId);
    return children.length;
  }

  /** Shared entry point for settings and (later) persisted reply-part clicks. */
  async requestAgentRestart(
    sourceId: string,
    onPrepared?: (operationId: string) => boolean,
    alreadyBound?: () => string | undefined,
  ): Promise<WebAgentRestartOperation> {
    const agent = this.store.getAgent(sourceId);
    if (agent === undefined) throw new WebConsoleError("agent_not_found", "Agent not found.", 404);
    if (this.preparingSettingsRestore.has(sourceId)) throw new WebConsoleError("restart_in_progress", "A settings change already owns this restart.", 409);
    const active = this.store.activeRestartOperation(sourceId);
    if (active !== undefined && active.kind !== "restart") {
      await this.refreshSettingsReservation(sourceId, active.id);
      if (this.store.activeRestartOperation(sourceId)?.id === active.id) throw new WebConsoleError("restart_in_progress", "A settings change already owns this restart.", 409);
    } else if (active !== undefined) {
      const current = this.restartStatus(active.id);
      if (current.outcome === undefined) return current;
    }
    const connection = this.connections.get(sourceId);
    if (connection === undefined || agent.status === "offline" || agent.generation !== connection.processGeneration) {
      throw new WebConsoleError("agent_offline", "This agent is offline.", 409);
    }
    if (connection.pid === undefined || connection.info.pid !== connection.pid) {
      throw new WebConsoleError("restart_unsupported", "Agent process identity could not be verified.", 409);
    }
    if (connection.info.restart.supported !== true) {
      throw new WebConsoleError("restart_unsupported", connection.info.restart.reason ?? "Agent restart is unavailable.", 409);
    }
    // Probe support again before committing the web-owned pending marker.
    // A policy change after advertisement must refuse without forwarding.
    let verified: OperatorInfo;
    try {
      verified = await connection.client.info(AbortSignal.timeout(INFO_TIMEOUT_MS));
    } catch {
      throw new WebConsoleError("restart_unavailable", "Could not verify the agent's restart support.", 409);
    }
    if (this.connections.get(sourceId) !== connection
      || this.store.getAgent(sourceId)?.generation !== connection.processGeneration) {
      throw new WebConsoleError("agent_generation_changed", "This agent changed during restart verification.", 409);
    }
    if (verified.restart.supported !== true || verified.pid !== connection.pid) {
      throw new WebConsoleError("restart_unsupported", verified.restart.reason ?? "Agent process identity changed.", 409);
    }
    // A second click may finish its async info probe only after the first
    // click's operation has already settled. Re-read the card's durable link
    // before allocating another operation; never shadow its real outcome with
    // a fabricated failed CAS attempt.
    const boundId = alreadyBound?.();
    if (boundId !== undefined) return this.restartStatus(boundId);
    if (this.preparingSettingsRestore.has(sourceId)) throw new WebConsoleError("restart_in_progress", "A settings change already owns this restart.", 409);
    const now = (this.options.clock ?? (() => new Date()))();
    const created = this.store.createRestartOperation({
      sourceId, generation: connection.processGeneration, requestedAt: now.toISOString(),
      deadline: new Date(now.getTime() + 120_000).toISOString(),
      approximateRunningTurns: this.store.listActiveThreads().runningCounts[sourceId] ?? 0,
    });
    this.revalidateBrowserTurns();
    if (!created.created) {
      if (created.operation.kind !== "restart") throw new WebConsoleError("restart_in_progress", "A settings change already owns this restart.", 409);
      return this.restartStatus(created.operation.id);
    }
    const id = created.operation.id;
    if (onPrepared !== undefined) {
      let claimed = false;
      try { claimed = onPrepared(id); } catch {
        // Bind failure is definitive before forwarding. Do not strand the
        // unique active-source reservation or send an unaudited POST.
      }
      if (!claimed) {
        this.store.updateRestartOperation(id, { outcome: "failure", reason: "The proposal is no longer available." });
        throw new WebConsoleError("restart_proposal_unavailable", "The proposal is no longer available.", 409);
      }
    }
    // No await between the durable operation and the adapter POST. The
    // cancellation frame can arrive before we parse the POST's 202.
    try {
      const receipt = await connection.client.restart(AbortSignal.timeout(10_000));
      if (receipt.kind === "refused") {
        this.store.updateRestartOperation(id, { outcome: "failure", reason: receipt.reason });
      } else if (receipt.kind === "accepted" && receipt.pid !== connection.pid) {
        this.store.updateRestartOperation(id, { uncertain: true,
          reason: "The responding agent process did not match the discovered agent." });
      } else {
        this.store.updateRestartOperation(id, { stage: "restarting", operationId: receipt.operationId });
      }
    } catch {
      this.store.updateRestartOperation(id, {
        uncertain: true, reason: "The restart request was sent, but acceptance was not confirmed.",
      });
    }
    return this.restartStatus(id);
  }

  /** Reload-safe settings discovery; never starts or retries a restart. */
  latestAgentRestart(sourceId: string): WebAgentRestartOperation | null {
    const latest = this.store.latestRestartOperation(sourceId);
    if (latest === undefined) {
      if (this.store.getAgent(sourceId) === undefined) throw new WebConsoleError("agent_not_found", "Agent not found.", 404);
      return null;
    }
    return this.restartStatus(latest.id);
  }

  /** Pollable minimal DTO. Success is only a new ready process on the same source id. */
  restartStatus(id: string): WebAgentRestartOperation {
    const operation = this.store.restartOperation(id);
    if (operation === undefined || operation.kind !== "restart") throw new WebConsoleError("restart_not_found", "Restart request not found.", 404);
    this.reconcileRestartOperation(operation);
    const current = this.store.restartOperation(id)!;
    return {
      id: current.id, sourceId: current.sourceId, requestedAt: current.requestedAt,
      deadline: current.deadline, stage: current.stage,
      ...(current.outcome === undefined ? {} : { outcome: current.outcome }),
      ...(current.reason === undefined ? {} : { reason: current.reason }),
      ...(current.approximateRunningTurns === undefined ? {} : { approximateRunningTurns: current.approximateRunningTurns }),
    };
  }

  private async reconcilePendingRestartOperations(): Promise<void> {
    const settings: Promise<void>[] = [];
    for (const operation of this.store.pendingRestartOperations()) {
      if (operation.kind === "restart") this.reconcileRestartOperation(operation);
      else settings.push(this.refreshSettingsReservation(operation.sourceId, operation.id));
    }
    await Promise.all(settings);
  }

  /** Discovery and proposal reads share a bounded, non-dispatching evidence refresh. */
  private refreshSettingsReservation(sourceId: string, operationId: string): Promise<void> {
    const pending = this.settingsReconciles.get(operationId);
    if (pending !== undefined) return pending;
    if (this.stopped || this.compoundDispatches.has(operationId)) return Promise.resolve();
    const expire = this.store.restartOperation(operationId);
    const fallback = expire !== undefined && (this.options.managedSettings === undefined || this.settingsReservationExpired(expire));
    if (!fallback && this.settingsReconciles.size >= SETTINGS_RECONCILE_LIMIT) return Promise.resolve();
    const work = this.managedSettingsStatus(sourceId, operationId).then(() => undefined, () => undefined)
      .finally(() => { this.settingsReconciles.delete(operationId); });
    this.settingsReconciles.set(operationId, work);
    return work;
  }

  private settingsReservationExpired(operation: StoredRestartOperation): boolean {
    return this.currentDate().getTime() >= Date.parse(operation.requestedAt) + SETTINGS_RESERVATION_LIMIT_MS;
  }

  private reconcileRestartOperation(operation: StoredRestartOperation): void {
    if (operation.outcome !== undefined) return;
    const now = (this.options.clock ?? (() => new Date()))().getTime();
    if (now >= new Date(operation.deadline).getTime()) {
      this.store.updateRestartOperation(operation.id, { outcome: "not_confirmed", reason: "Agent restart was not confirmed within two minutes." });
      return;
    }
    const agent = this.store.getAgent(operation.sourceId);
    const connection = this.connections.get(operation.sourceId);
    if (agent?.generation === undefined || agent.generation === operation.generation
      || agent.status === "offline" || connection === undefined || connection.processGeneration !== agent.generation
      || connection.pid === undefined || connection.info.pid !== connection.pid) return;
    // nextConnections contains only successful /v1/info probes; an endpoint
    // move with the same PROCESS digest cannot pass this comparison.
    if (operation.operationId !== undefined) {
      this.store.updateRestartOperation(operation.id, { stage: "back_online", outcome: "success" });
    } else if (operation.uncertain) {
      this.store.updateRestartOperation(operation.id, { stage: "back_online", outcome: "not_confirmed",
        reason: "A new process is online, but acceptance of the restart request was not confirmed." });
    }
  }

  /** Resolve a persisted card, never a model-provided target or generation. */
  private requireRestartProposal(threadId: string, messageId: string, partId: string): {
    readonly thread: WebThread;
    readonly binding: StoredRestartProposalBinding;
  } {
    const thread = this.store.getThread(threadId);
    const message = this.store.getMessage(messageId);
    if (thread === undefined || message === undefined || message.threadId !== thread.id
      || message.role !== "assistant"
      || !message.parts.some((part) => part.type === "restart_proposal" && part.id === partId)) {
      throw new WebConsoleError("restart_proposal_not_found", "Restart proposal not found.", 404);
    }
    const binding = this.store.restartProposalBinding(messageId, partId);
    if (binding === undefined || binding.threadId !== thread.id || binding.sourceId !== thread.sourceId) {
      throw new WebConsoleError("restart_proposal_unavailable", "This restart proposal has no valid agent binding.", 409);
    }
    return { thread, binding };
  }

  private restartProposalAvailability(binding: StoredRestartProposalBinding, refresh = true): {
    readonly state: WebRestartProposalAvailability; readonly reason?: string; readonly operationId?: string;
  } {
    if (binding.operationId !== undefined) return {
      state: "used", reason: "This proposal has already been used.", operationId: binding.operationId,
    };
    const agent = this.store.getAgent(binding.sourceId);
    if (agent?.generation !== undefined && agent.generation !== binding.generation) {
      return { state: "stale", reason: "The agent has restarted since this suggestion." };
    }
    const connection = this.connections.get(binding.sourceId);
    if (connection === undefined || agent?.status === "offline") return { state: "offline", reason: "The agent is offline." };
    if (connection.processGeneration !== binding.generation) return { state: "stale", reason: "The agent process changed." };
    if (connection.pid === undefined || connection.info.pid !== connection.pid
      || connection.info.restart.supported !== true) {
      return { state: "unsupported", reason: connection.info.restart.reason ?? "Agent restart is unavailable." };
    }
    if (this.preparingSettingsRestore.has(binding.sourceId)) return { state: "in_progress", reason: "A settings restore is in progress." };
    const active = this.store.activeRestartOperation(binding.sourceId);
    if (refresh && active !== undefined && active.kind !== "restart") void this.refreshSettingsReservation(binding.sourceId, active.id);
    if (active !== undefined && (active.kind !== "restart" || this.restartStatus(active.id).outcome === undefined)) {
      return { state: "in_progress", reason: "A restart is already in progress." };
    }
    return { state: "available" };
  }

  /** Same operation as settings, but a card must carry persisted source/process proof. */
  async restartFromProposal(threadId: string, messageId: string, partId: string): Promise<WebAgentRestartOperation> {
    const { binding } = this.requireRestartProposal(threadId, messageId, partId);
    if (binding.operationId !== undefined) return this.restartStatus(binding.operationId);
    const active = this.store.activeRestartOperation(binding.sourceId);
    if (active !== undefined && active.kind !== "restart") await this.refreshSettingsReservation(binding.sourceId, active.id);
    const availability = this.restartProposalAvailability(binding, false);
    if (availability.state !== "available") {
      throw new WebConsoleError(`restart_proposal_${availability.state}`, availability.reason ?? "Restart proposal is unavailable.", 409);
    }
    const result = await this.requestAgentRestart(binding.sourceId, (id) =>
      this.store.claimRestartProposalOperation(messageId, partId, binding.sourceId, binding.generation, id), () => {
      const latest = this.store.restartProposalBinding(messageId, partId);
      return latest?.sourceId === binding.sourceId && latest.generation === binding.generation
        && latest.threadId === binding.threadId ? latest.operationId : undefined;
    });
    // Another click can join the source's request before the first POST settles.
    // Only the card that claimed it may treat that operation as its own.
    if (this.store.restartProposalBinding(messageId, partId)?.operationId !== result.id) {
      throw new WebConsoleError("restart_proposal_in_progress", "A restart is already in progress.", 409);
    }
    return result;
  }

  putAgentLogo(sourceId: string, bytes: Buffer, mime?: string, authorize?: () => void): WebAgentSummary {
    const logo = validateAgentLogo(bytes, mime);
    authorize?.();
    return this.commitAgentLogo(sourceId, logo);
  }

  clearAgentLogo(sourceId: string): WebAgentSummary {
    return this.commitAgentLogo(sourceId, null);
  }

  private commitAgentLogo(sourceId: string, logo: AgentLogo | null): WebAgentSummary {
    const { agent, changed } = this.store.setAgentLogo(sourceId, logo);
    if (changed) this.emit("agents.changed");
    return this.decorateProjectedCapabilities(agent);
  }

  patchAgent(sourceId: string, patch: PatchWebAgentInput): WebAgentSummary {
    const agent = this.store.setAgentPinned(sourceId, patch.pinned);
    // A pin says exactly what it changed. The payload-less form means "discovery
    // saw something move", which costs every open console a bootstrap plus its
    // skills and cron -- for one boolean the pinning tab already applied from
    // this call's own response.
    const payload: WebAgentsChangedPayload = { sourceId: agent.sourceId, pinned: agent.pinned === true };
    this.emit("agents.changed", undefined, payload);
    return this.decorateProjectedCapabilities(agent);
  }

  setAgentRunDefaults(sourceId: string, input: PutWebAgentRunSettingsInput): WebAgentSummary {
    const agent = this.store.getAgent(sourceId);
    if (agent === undefined) throw new WebConsoleError("agent_not_found", "Agent not found.", 404);
    if (this.connections.get(sourceId) === undefined || agent.status === "offline") {
      throw new WebConsoleError("agent_offline", "This agent is offline. Reconnect it before saving new defaults.", 409);
    }
    this.validateModelAndEffort(
      sourceId,
      agent,
      input.model ?? undefined,
      input.effort ?? undefined,
      true,
    );
    this.validateContext1M(sourceId, agent, input.model ?? undefined, input.context1M);
    const updated = this.store.setAgentRunOverride(sourceId, this.supportsContext1M(sourceId, agent, input.model ?? undefined) ? input : { ...input, context1M: null });
    this.emit("agents.changed");
    return this.decorateProjectedCapabilities(updated);
  }

  /**
   * Star or unstar one run preset. A NEW star needs a reachable agent and the
   * same strict admission run defaults use -- the configured shortlist or this
   * process's current catalog, never the syntactic floor -- plus the shared
   * effort and 1M checks. Unstarring needs only a discovered agent, so a
   * preset whose model went away can still be removed while it is offline.
   * `agents.changed` follows the commit, and only a real change.
   */
  patchAgentRunPresets(sourceId: string, input: PatchWebAgentRunPresetsInput): WebAgentSummary {
    const { preset } = input;
    const { agent, changed } = this.store.updateAgentRunPresets(sourceId, input.action, preset, (current) => {
      if (this.connections.get(sourceId) === undefined || current.status === "offline") {
        throw new WebConsoleError("agent_offline", "This agent is offline. Reconnect it before starring a preset.", 409);
      }
      if (!this.presetModelAdvertised(sourceId, current, preset.model)) {
        throw new WebConsoleError("invalid_model", "This agent did not advertise the selected model.", 400);
      }
      this.validateModelAndEffort(sourceId, current, preset.model, preset.effort ?? undefined, true);
      // Standard is the only window a model without 1M support has, so only a
      // 1M request needs the model's advertisement.
      this.validateContext1M(sourceId, current, preset.model, preset.context1M ? true : null);
    });
    if (changed) this.emit("agents.changed");
    return this.decorateProjectedCapabilities(agent);
  }

  clearAgentRunDefaults(sourceId: string): WebAgentSummary {
    const agent = this.store.clearAgentRunOverride(sourceId);
    this.emit("agents.changed");
    return this.decorateProjectedCapabilities(agent);
  }

  agentSkills(sourceId: string): WebSkillRegistry {
    const agent = this.store.getAgent(sourceId);
    if (agent === undefined) throw new WebConsoleError("agent_not_found", "Agent not found.", 404);
    const connection = this.connections.get(sourceId);
    if (connection === undefined || agent.status === "offline") {
      return { status: "offline", items: [] };
    }
    return connection.info.skills ?? { status: "unsupported", items: [] };
  }

  async cronOverview(sourceId: string): Promise<WebCronOverview> {
    const agent = this.store.getAgent(sourceId);
    if (agent === undefined) throw new WebConsoleError("agent_not_found", "Agent not found.", 404);
    const connection = this.connections.get(sourceId);
    if (connection?.info.cron?.read === true) {
      const overview = await connection.client.cronOverview(AbortSignal.timeout(INFO_TIMEOUT_MS));
      const synced = this.store.syncCronOverviewResult({ sourceId, ...overview });
      if (synced.changed) {
        this.emit("cron.changed", undefined, { sourceId });
        this.emit("threads.changed");
      }
      return synced.overview;
    }
    const stored = this.store.storedCronOverview(sourceId);
    if (stored !== undefined) return { ...stored, actionsEnabled: false };
    throw new WebConsoleError(
      "cron_unavailable",
      "This agent does not expose first-class cron operator state.",
      404,
    );
  }

  async cronRuns(
    sourceId: string,
    jobId: string,
    input: { readonly limit: number; readonly before?: string },
  ): Promise<WebCronRunPage> {
    const agent = this.store.getAgent(sourceId);
    if (agent === undefined) throw new WebConsoleError("agent_not_found", "Agent not found.", 404);
    const connection = this.connections.get(sourceId);
    if (connection?.info.cron?.read !== true) {
      if (this.store.cronThread(sourceId, jobId) === undefined) {
        throw new WebConsoleError("cron_job_not_found", "Cron job not found for this agent.", 404);
      }
      if (input.before !== undefined) return { runs: [] };
      const stored = this.store.storedCronRuns(sourceId, jobId, input.limit);
      return stored.messages === undefined
        ? stored
        : { ...stored, messages: stored.messages.map((message) => this.shapeMessage(message)) };
    }
    const page = await connection.client.cronRuns(jobId, {
      limit: input.limit,
      ...(input.before === undefined ? {} : { before: input.before }),
      signal: AbortSignal.timeout(INFO_TIMEOUT_MS),
    });
    const reconciled = this.store.reconcileCronRunsResult(sourceId, jobId, page.runs);
    if (reconciled.changed) {
      this.announceReconciledMessages(reconciled);
      this.emitStoredThread(this.store.cronThread(sourceId, jobId)?.id, ["thread.changed", "threads.changed"]);
    }
    return { ...page, messages: reconciled.messages.map((message) => this.shapeMessage(message)) };
  }

  async cronRun(sourceId: string, jobId: string, runId: string): Promise<WebMessage> {
    const connection = this.requireCronConnection(sourceId, false);
    const run = await connection.client.cronRun(jobId, runId, AbortSignal.timeout(INFO_TIMEOUT_MS));
    const reconciled = this.store.reconcileCronRunsResult(sourceId, jobId, [run]);
    const message = reconciled.messages[0];
    if (reconciled.changed) {
      this.announceReconciledMessages(reconciled);
      this.emitStoredThread(this.store.cronThread(sourceId, jobId)?.id, ["thread.changed", "threads.changed"]);
    }
    if (message === undefined) {
      if (reconciled.suppressedRunIds?.includes(runId)) {
        throw new WebConsoleError("cron_run_not_visible", "This cron run has no visible message.", 404);
      }
      throw new WebConsoleError("invalid_operator_cron", "Cron detail did not reconcile a message.", 502);
    }
    return this.shapeMessage(message);
  }

  createCronReplyThread(
    sourceId: string,
    jobId: string,
    runId: string,
    input: CreateWebCronReplyInput,
  ): Promise<WebCronReplyReceipt> {
    const running = this.activeCronReplies.get(input.operationId);
    if (running !== undefined) {
      if (running.sourceId !== sourceId || running.jobId !== jobId || running.runId !== runId) {
        return Promise.reject(new WebConsoleError(
          "cron_reply_operation_conflict",
          "Cron reply operation id was used for another run.",
          409,
        ));
      }
      return running.promise;
    }
    const operation = this.createCronReplyThreadOnce(sourceId, jobId, runId, input)
      .then((receipt) => ({ ...receipt, messages: this.shapeMessages(receipt.messages) }));
    this.activeCronReplies.set(input.operationId, { sourceId, jobId, runId, promise: operation });
    const release = (): void => {
      if (this.activeCronReplies.get(input.operationId)?.promise === operation) {
        this.activeCronReplies.delete(input.operationId);
      }
    };
    void operation.then(release, release);
    return operation;
  }

  private async createCronReplyThreadOnce(
    sourceId: string,
    jobId: string,
    runId: string,
    input: CreateWebCronReplyInput,
  ): Promise<WebCronReplyReceipt> {
    let state = this.store.cronReplyOperation(input.operationId);
    if (state !== undefined) {
      this.assertCronReplyStateIdentity(state, sourceId, jobId, runId);
      const terminal = this.cronReplyTerminalResult(state);
      if (terminal !== undefined) return terminal;
    }

    const candidate = state === undefined
      ? this.store.captureCronReplySnapshot(sourceId, jobId, runId, input.snapshotKind)
      : undefined;
    const connection = this.connections.get(sourceId);
    if (connection === undefined) {
      throw new WebConsoleError("cron_reply_agent_offline", "This agent is offline; Reply was not started.", 503);
    }
    if (connection.info.contextImport?.version !== 1
      || connection.info.contextImport.maxTextBytes < AGENT_CONTEXT_IMPORT_MAX_TEXT_BYTES) {
      throw new WebConsoleError(
        "cron_reply_unsupported",
        "This agent does not support canonical cron-result Reply.",
        503,
      );
    }

    if (state === undefined) {
      state = this.store.reserveCronReplyOperation(input.operationId, candidate!);
      this.assertCronReplyStateIdentity(state, sourceId, jobId, runId);
      const terminal = this.cronReplyTerminalResult(state);
      if (terminal !== undefined) return terminal;
      if (state.kind === "pending" && state.operation.operationId !== input.operationId) {
        throw new WebConsoleError(
          "cron_reply_pending",
          "A Reply for this cron result is already pending. Retry it explicitly.",
          409,
          { operationId: state.operation.operationId, pendingSince: state.operation.createdAt },
        );
      }
    }
    if (state.kind !== "reserved" && state.kind !== "pending") {
      throw new WebConsoleError("cron_reply_operation_conflict", "Cron reply operation cannot continue.", 409);
    }
    const reservation = state.operation;
    if (reservation.snapshotText === undefined) {
      throw new WebConsoleError("storage_corrupt", "Pending cron reply lost its immutable snapshot.", 500);
    }

    let canonicalStatus: "appended" | "duplicate";
    try {
      canonicalStatus = await connection.client.recordContextImport(
        reservation.conversationId,
        reservation.snapshotText,
        reservation.idempotencyKey,
      );
    } catch (error) {
      if (error instanceof WebConsoleError
        && (error.code === "context_import_conflict"
          || error.code === "context_import_failed"
          || error.code === "context_import_unsupported")) {
        const failed = this.store.failCronReplyOperation(
          input.operationId,
          typeof error.details?.reason === "string" ? error.details.reason : error.code,
        );
        const wonRace = this.cronReplyTerminalResult(failed);
        if (wonRace !== undefined) return wonRace;
        throw new WebConsoleError(
          error.code === "context_import_conflict"
            ? "cron_reply_conflict"
            : error.code === "context_import_unsupported"
              ? "cron_reply_unsupported"
              : "cron_reply_failed",
          error.message,
          error.code === "context_import_conflict" ? 409 : error.code === "context_import_unsupported" ? 503 : 502,
        );
      }
      throw new WebConsoleError(
        "cron_reply_outcome_unknown",
        "Cron Reply may have reached the agent. Retry explicitly to resolve it.",
        504,
        { operationId: input.operationId },
      );
    }

    const completed = this.store.completeCronReplyOperation(input.operationId, canonicalStatus);
    const receipt = this.cronReplyTerminalResult(completed);
    if (receipt === undefined) {
      throw new WebConsoleError("cron_reply_operation_conflict", "Cron reply operation did not complete.", 409);
    }
    if (!receipt.duplicate) {
      for (const message of receipt.messages) {
        if (this.isCronReplyProvenanceMessage(message)) continue;
        this.emit("message.changed", receipt.thread.id, { messageId: message.id, updatedAt: message.updatedAt });
      }
      this.emitThread("threads.changed", { thread: receipt.thread });
      this.emitThread("thread.changed", { thread: receipt.thread });
    }
    return receipt;
  }

  private assertCronReplyStateIdentity(
    state: CronReplyReservationResult,
    sourceId: string,
    jobId: string,
    runId: string,
  ): void {
    const identity = state.kind === "completed" ? state.receipt : state.operation;
    if (identity.sourceId !== sourceId || identity.jobId !== jobId || identity.runId !== runId) {
      throw new WebConsoleError("cron_reply_operation_conflict", "Cron reply operation id was used for another run.", 409);
    }
  }

  private cronReplyTerminalResult(state: CronReplyReservationResult): WebCronReplyReceipt | undefined {
    if (state.kind === "completed") return state.receipt;
    if (state.kind === "tombstoned") {
      throw new WebConsoleError("cron_reply_gone", "This imported conversation was deleted.", 410);
    }
    if (state.kind === "failed") {
      throw new WebConsoleError("cron_reply_failed", "This cron Reply failed definitively; start a new Reply to try again.", 409, {
        ...(state.operation.failureReason === undefined ? {} : { reason: state.operation.failureReason }),
      });
    }
    return undefined;
  }

  async agentModels(sourceId: string, input: {
    readonly provider?: string;
    readonly q?: string;
    readonly cursor?: string;
    readonly limit: number;
  }): Promise<WebModelPage> {
    const agent = this.store.getAgent(sourceId);
    if (agent === undefined) throw new WebConsoleError("agent_not_found", "Agent not found.", 404);
    const connection = this.connections.get(sourceId);
    if (connection === undefined) throw new WebConsoleError("agent_offline", "This agent is offline.", 409);
    const generation = this.modelCatalogCache.get(sourceId)?.generation;
    const page = await connection.client.models({
      ...(input.provider === undefined ? {} : { provider: input.provider }),
      ...(input.q === undefined ? {} : { q: input.q }),
      ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
      limit: input.limit,
      signal: AbortSignal.timeout(INFO_TIMEOUT_MS),
    });
    // Every proxied page widens the per-agent catalog cache, the only feed
    // (besides `modelOptions` keys) that makes tier-2 model admission possible,
    // and the only place the effort ladder a catalog model advertises is ever
    // seen -- `modelOptions` never describes it, so dropping it here is what
    // left effort validation with nothing to judge against.
    //
    // Admitted under the generation the request was ISSUED under, never under
    // whatever is current when it answers. A discovery refresh can retire this
    // agent's generation inside the await above, and keyed by source id alone
    // the reply -- fetched from a process that is gone -- was written straight
    // into the freshly reconciled map, where `source: "page"` overwrites
    // unconditionally. Generation 1's ladder then judged generation 2's turns.
    this.admitModelPage(sourceId, generation, page);
    return page;
  }

  async credentials(sourceId: string, operation: "read" | "save" | "retry", raw?: CredentialSaveRequest | CredentialRequest, listeners = false) {
    if (this.store.getAgent(sourceId) === undefined) throw new WebConsoleError("agent_not_found", "Agent not found.", 404);
    const connection = this.connections.get(sourceId);
    if (connection === undefined || connection.info.supportsCredentialSetup !== true) throw new WebConsoleError("credential_unavailable", "Credential entry is unavailable.", 409);
    const input = operation === "read" ? undefined : operation === "save" ? parseCredentialSaveRequest(raw) : parseCredentialRequest(raw);
    if (connection.pid === undefined || connection.info.pid !== connection.pid || (input !== undefined && (input.process.pid !== connection.pid || input.process.startedAt !== connection.startedAt))) throw new WebConsoleError("credential_conflict", "Agent process changed; reopen settings.", 409);
    if (input !== undefined && "mode" in input && input.mode === "tokens-only"
      && !connection.info.agentSettingsV2Groups?.some((group) => group === input.card)) throw new WebConsoleError("credential_unavailable", "Update the agent for token-only setup.", 409);
    const result = await connection.client.credentials(operation, input, listeners);
    if (result.process.pid !== connection.pid || result.process.startedAt !== connection.startedAt || (input !== undefined && (!("card" in result) || result.card !== input.card)) || this.connections.get(sourceId)?.generation !== connection.generation || this.store.getAgent(sourceId)?.generation !== connection.processGeneration) throw new WebConsoleError("credential_outcome_unknown", "Agent process changed; the save outcome is unknown. Do not automatically replay it.", 502);
    return result;
  }

  async agentSettings(sourceId: string, operation: "read" | "preview" | "save", raw?: AgentSettingsPreviewInput | AgentSettingsSaveInput) {
    const agent = this.store.getAgent(sourceId);
    if (agent === undefined) throw new WebConsoleError("agent_not_found", "Agent not found.", 404);
    const connection = this.connections.get(sourceId);
    if (agent.status !== "online" || connection === undefined) throw new WebConsoleError("agent_settings_conflict", "Reconnect to review or save.", 409);
    if (connection.info.agentSettingsVersion !== 1) throw new WebConsoleError("agent_settings_unsupported", "This agent does not offer settings editing.", 501);
    if (operation === "save") {
      if (this.preparingSettingsRestore.has(sourceId)) throw new WebConsoleError("agent_settings_conflict", "A settings restore is in progress.", 409);
      const active = this.store.activeRestartOperation(sourceId);
      if (active !== undefined) {
        if (active.kind !== "restart") await this.refreshSettingsReservation(sourceId, active.id);
        if (this.store.activeRestartOperation(sourceId) !== undefined) throw new WebConsoleError("agent_settings_conflict", "A restart is already in progress.", 409);
      }
    }
    if (operation === "save" && this.preparingSettingsRestore.has(sourceId)) throw new WebConsoleError("agent_settings_conflict", "A settings restore is in progress.", 409);
    const call: AgentSettingsCall = operation === "read" ? ["read"] : operation === "preview" ? ["preview", parseAgentSettingsPreviewInput(raw)] : ["save", parseAgentSettingsSaveInput(raw)];
    const input = call[1];
    if (agent.generation !== connection.processGeneration || connection.pid === undefined || connection.info.pid !== connection.pid || connection.info.startedAt !== connection.startedAt
      || (input !== undefined && (input.process.pid !== connection.pid || input.process.startedAt !== connection.startedAt))) {
      throw new WebConsoleError("agent_settings_conflict", "Refresh and review again.", 409);
    }
    const changed = () => {
      const code = operation === "save" ? "agent_settings_outcome_unknown" : "agent_settings_conflict";
      const [status, message] = AGENT_SETTINGS_ERRORS[code];
      throw new WebConsoleError(code, message, status);
    };
    const assertConnection = () => {
      const currentAgent = this.store.getAgent(sourceId);
      if (currentAgent?.status !== "online" || this.connections.get(sourceId)?.generation !== connection.generation
        || currentAgent.generation !== connection.processGeneration) changed();
    };
    const result = await connection.client.agentSettings(...call).catch((error: unknown) => {
      assertConnection();
      throw error;
    });
    assertConnection();
    if (result.process.pid !== connection.pid || result.process.startedAt !== connection.startedAt
      || (operation === "preview" && input !== undefined && "intent" in input
        && (!("intent" in result) || result.intent !== input.intent.kind || result.revision !== input.revision))) changed();
    return result;
  }

  /** Explicit operator refresh of the Antigravity CLI models the agent's own agy lists; same identity fences as settings. */
  async antigravityModelsV2(sourceId: string, input: import("@mono-agent/channel-operator/client").SettingsV2AntigravityModelsInput) {
    const agent = this.store.getAgent(sourceId), connection = this.connections.get(sourceId);
    const error = (code: keyof typeof AGENT_SETTINGS_ERRORS): never => { const [status, message] = AGENT_SETTINGS_ERRORS[code]; throw new WebConsoleError(code, message, status); };
    if (agent === undefined) return error("agent_settings_unavailable");
    if (!connection) return error("agent_settings_conflict");
    const { generation, processGeneration, pid, startedAt } = connection;
    const assertCurrent = () => {
      const current = this.store.getAgent(sourceId), active = this.connections.get(sourceId);
      if (current?.status !== "online" || current.generation !== processGeneration || !active || active.generation !== generation
        || active.processGeneration !== processGeneration || pid === undefined || active.pid !== pid || active.startedAt !== startedAt
        || active.info.pid !== pid || active.info.startedAt !== startedAt || !active.info.agentSettingsV2Groups?.includes("delegation")
        || input.process.pid !== pid || input.process.startedAt !== startedAt) error("agent_settings_conflict");
    };
    assertCurrent();
    const result = await connection.client.antigravityModelsV2(input).catch((failure: unknown) => { assertCurrent(); throw failure; });
    assertCurrent();
    if (result.process.pid !== connection.pid || result.process.startedAt !== connection.startedAt) return error("agent_settings_conflict");
    return result;
  }

  async settingsV2(sourceId: string, ...call: SettingsV2Call) {
    const [operation, input, ...scope] = call;
    const agent = this.store.getAgent(sourceId), connection = this.connections.get(sourceId);
    if (agent === undefined) throw new WebConsoleError("agent_settings_unavailable", "Agent not found.", 404);
    const error = (code: keyof typeof AGENT_SETTINGS_ERRORS): never => { const [status, message] = AGENT_SETTINGS_ERRORS[code]; throw new WebConsoleError(code, message, status); };
    if (agent.status !== "online" || connection === undefined) return error("agent_settings_conflict");
    const groups = connection.info.agentSettingsV2Groups ?? [];
    const supported = (request: SettingsV2PreviewInput) => request.intent.kind === "undo"
      || (request.intent.kind === "subagents-enable" ? groups.includes("delegation") && groups.includes("tools")
        : request.intent.kind === "credential-reconcile" ? groups.includes(request.intent.card)
        : request.intent.edits.every((edit) => groups.includes(SETTINGS_V2_FIELDS[edit.field][0])));
    if (!groups.length || (operation === "read" && !groups.includes(input)) || (operation === "preview" && !supported(input))) return error("agent_settings_unsupported");
    if (operation === "save") {
      const active = this.store.activeRestartOperation(sourceId);
      if (active && active.kind !== "restart") await this.refreshSettingsReservation(sourceId, active.id);
      if (this.store.activeRestartOperation(sourceId) !== undefined || this.preparingSettingsRestore.has(sourceId)) return error("agent_settings_conflict");
    }
    if (agent.generation !== connection.processGeneration || connection.pid === undefined || connection.info.pid !== connection.pid || connection.info.startedAt !== connection.startedAt
      || (operation !== "read" && (input.process.pid !== connection.pid || input.process.startedAt !== connection.startedAt))) return error("agent_settings_conflict");
    const assertConnection = () => {
      const current = this.store.getAgent(sourceId);
      if (current?.status !== "online" || this.connections.get(sourceId)?.generation !== connection.generation || current.generation !== connection.processGeneration) {
        error(operation === "save" ? "agent_settings_outcome_unknown" : "agent_settings_conflict");
      }
    };
    // Review scope is understood by agents that advertise a channel group or
    // Helpers, which can't be reviewed without it.
    const scoped = groups.some((group) => group === "telegram" || group === "slack" || group === "helpers");
    const forwarded: SettingsV2Call = operation === "preview" && input.groups !== undefined
      ? [operation, { ...input, ...(scoped
        ? { groups: input.groups.filter((group) => groups.includes(group)) } : {}) },
      ...scope]
      : call;
    if (forwarded[0] === "preview" && !scoped) {
      const { groups: _scope, ...legacy } = forwarded[1];
      forwarded[1] = legacy;
    }
    const result = await connection.client.settingsV2(...forwarded).catch((failure: unknown) => { assertConnection(); throw failure; });
    assertConnection();
    if (result.process.pid !== connection.pid || result.process.startedAt !== connection.startedAt
      || (operation === "read" && (!("group" in result) || result.group !== input))
      || (operation === "preview" && (!("intent" in result) || result.intent !== input.intent.kind || result.revision !== input.revision))) {
      return error(operation === "save" ? "agent_settings_outcome_unknown" : "agent_settings_conflict");
    }
    return result;
  }

  async detectLocalProviders(sourceId: string): Promise<LocalProviderDetection> {
    const generation = this.connections.get(sourceId)?.generation;
    // Reuse the negotiated settings read and process fence, not the frozen
    // startup catalog. Saved definitions (including disabled ones) win.
    const snapshot = await this.settingsV2(sourceId, "read", "providers");
    const field = "group" in snapshot && snapshot.fields.find(({ id }) => id === "providers");
    const unavailable = () => new WebConsoleError("agent_settings_unavailable", "Provider settings unavailable.", 503);
    if (!field || field.unavailable || !["unset", "value"].includes(field.saved.state)) throw unavailable();
    const saved = field.saved.state === "value" ? field.saved.value : [];
    const check = (id: "ollama" | "lmstudio") => Array.isArray(saved) && saved.some((row) => row.cells.id === id)
      ? "configured" as const : detectLocalProvider(id);
    const [ollama, lmstudio] = await Promise.all([check("ollama"), check("lmstudio")]);
    const connection = this.connections.get(sourceId), agent = this.store.getAgent(sourceId);
    if (!generation || connection?.generation !== generation || agent?.status !== "online" || agent.generation !== connection.processGeneration) throw unavailable();
    return { revision: snapshot.revision, process: snapshot.process, ollama, lmstudio };
  }

  async managedSettingsEligibility(sourceId: string, version?: 1 | 2): Promise<SettingsEligibility> {
    const controller = this.options.managedSettings;
    const connection = this.connections.get(sourceId);
    if (connection?.info.runtimePlatform === "linux") return { available: false, reason: "platform_unsupported" };
    if (controller === undefined) return { available: false, reason: "controller_unavailable" };
    if (connection?.pid === undefined || connection.info.pid !== connection.pid || connection.startedAt !== connection.info.startedAt
      || this.store.getAgent(sourceId)?.status !== "online") return { available: false, reason: "target_unverified" };
    const app = await controller.eligibility(sourceId, { pid: connection.pid, startedAt: connection.startedAt });
    if (!app.available) return app;
    if (!await connection.client.supportsManagedSettingsRestart(version ?? (connection.info.agentSettingsV2Groups?.length ? 2 : 1))) return { available: false, reason: "protocol_unavailable" };
    if (this.connections.get(sourceId) !== connection) return { available: false, reason: "target_unverified" };
    const active = this.store.activeRestartOperation(sourceId);
    if (active !== undefined) {
      if (active.kind !== "restart") await this.refreshSettingsReservation(sourceId, active.id);
      if (this.store.activeRestartOperation(sourceId) !== undefined) return { available: false, reason: "busy" };
    }
    return app;
  }

  /** App evidence is authoritative. A reopened row is read, never re-dispatched. */
  async managedSettingsStatus(sourceId: string, id?: string): Promise<ManagedSettingsStatus | null> {
    const controller = this.options.managedSettings;
    const row = id === undefined ? this.store.activeRestartOperation(sourceId) : this.store.restartOperation(id);
    if (id !== undefined && (row?.sourceId !== sourceId || row.kind === "restart")) return null;
    const settle = (status: ManagedSettingsStatus | null) => {
      if (row === undefined || row.kind === "restart" || row.outcome !== undefined || this.compoundDispatches.has(row.id)) return;
      const same = row.kind === "settings-save-restart" ? status?.id === row.id : status?.restore?.id === row.id;
      const reconnect = row.kind === "settings-save-restart" ? status?.reconnect : status?.restore?.reconnect;
      if (reconnect === "verified" && same) this.store.updateRestartOperation(row.id, { stage: "back_online", outcome: "success" });
      else if (reconnect === "waiting" && same && !this.settingsReservationExpired(row)) this.store.updateRestartOperation(row.id, { stage: "restarting" });
      else this.store.updateRestartOperation(row.id, { outcome: "not_confirmed", uncertain: true });
    };
    if (controller === undefined) { settle(null); return null; }
    let status: ManagedSettingsStatus | null;
    try { status = await controller.status(sourceId, id); }
    catch (error) {
      // Do not infer completion from an unreadable record. At the outer hold
      // deadline stop wedging the Console slot; the app's own fences remain.
      if (row !== undefined && this.settingsReservationExpired(row)) settle(null);
      throw error;
    }
    settle(status);
    return status;
  }

  async managedSettingsSave(sourceId: string, input: SettingsSaveRequest | SettingsV2SaveRequest, subagents = false): Promise<ManagedSettingsStatus | null> {
    const controller = this.options.managedSettings;
    const connection = this.connections.get(sourceId);
    if (controller === undefined || (input.version === 2 && !connection?.info.agentSettingsV2Groups?.length) || connection?.pid !== input.process.pid || connection.startedAt !== input.process.startedAt
      || !(await this.managedSettingsEligibility(sourceId, input.version)).available || this.connections.get(sourceId) !== connection) {
      throw new WebConsoleError("agent_settings_conflict", "Review the settings again before saving and restarting.", 409);
    }
    const row = this.reserveSettingsRestart(sourceId, connection.processGeneration, "settings-save-restart");
    this.compoundDispatches.add(row.id);
    try {
      const prepared = await controller.prepareSave(sourceId, row.id, input);
      if (!prepared.available || this.connections.get(sourceId) !== connection) {
        if (prepared.available) await controller.abandonSave(sourceId, row.id);
        this.store.updateRestartOperation(row.id, { outcome: "failure" });
        throw new WebConsoleError("agent_settings_conflict", "The reviewed worker is no longer available.", 409);
      }
      try {
        const confirmation = { operationId: row.id, process: input.process, receipt: input.receipt, confirmed: true } as const;
        const result = input.version === 2 ? await connection.client.saveAndRestartV2({ ...confirmation, version: 2 }, subagents)
          : await connection.client.saveAndRestart({ ...confirmation, version: 1 });
        if (result.operationId !== row.id || result.process.pid !== input.process.pid || result.process.startedAt !== input.process.startedAt) {
          throw new WebConsoleError("agent_settings_outcome_unknown", "The settings operation could not be confirmed.", 502);
        }
      } catch (error) {
        if (error instanceof WebConsoleError && ["agent_settings_conflict", "agent_settings_expired", "agent_settings_automations_changed", "agent_settings_blocked", "agent_settings_unsupported", "agent_settings_invalid"].includes(error.code)) {
          await controller.abandonSave(sourceId, row.id).catch(() => undefined);
          this.store.updateRestartOperation(row.id, { outcome: "failure" });
          throw error;
        }
        // Observe retained evidence only. No fallback to Save only and no replay.
        this.store.updateRestartOperation(row.id, { uncertain: true });
      }
    } finally { this.compoundDispatches.delete(row.id); }
    return await this.managedSettingsStatus(sourceId, row.id);
  }

  async managedSettingsRestoreReview(sourceId: string, id: string): Promise<SettingsRestoreReview> {
    if (this.options.managedSettings === undefined) return { status: "unavailable", reason: "controller_unavailable" };
    const previous = await this.managedSettingsStatus(sourceId, id);
    if (previous?.id !== id) return { status: "unavailable", reason: "no_confirmed_save" };
    return await this.options.managedSettings.previewRestore(sourceId, id);
  }

  async managedSettingsRestoreReviewV2(sourceId: string, id: string, groups?: readonly SettingsV2Group[], subagents = false): Promise<SettingsV2RestoreReview> {
    const controller = this.options.managedSettings;
    if (controller?.previewRestoreV2 === undefined) return { status: "unavailable", reason: "controller_unavailable" };
    const previous = await this.managedSettingsStatus(sourceId, id);
    if (previous?.id !== id) return { status: "unavailable", reason: "no_confirmed_save" };
    if (subagents) return await controller.previewRestoreV2(sourceId, id, groups, true);
    return await (groups === undefined ? controller.previewRestoreV2(sourceId, id) : controller.previewRestoreV2(sourceId, id, groups));
  }

  async managedSettingsRestore(sourceId: string, id: string, receipt: string, version: 1 | 2 = 1, groups?: readonly SettingsV2Group[], subagents = false) {
    const controller = this.options.managedSettings;
    const parent = this.store.restartOperation(id);
    const restore = (version === 1 ? controller?.restore : controller?.restoreV2) as WebManagedSettingsController["restoreV2"];
    if (controller === undefined || restore === undefined || parent?.sourceId !== sourceId || parent.kind !== "settings-save-restart") {
      return { result: { status: "unavailable", reason: "controller_unavailable" } as const, operation: null };
    }
    const active = this.store.activeRestartOperation(sourceId);
    if (this.preparingSettingsRestore.has(sourceId) || this.compoundDispatches.has(id) || (active !== undefined && active.id !== id)) {
      return { result: { status: "unavailable", reason: "busy" } as const, operation: null };
    }
    const restoreId = randomUUID();
    const now = (this.options.clock ?? (() => new Date()))();
    // Keep an active parent from being reconciled while the app validates the
    // restore. The source fence also covers a parent already settled by review.
    this.preparingSettingsRestore.add(sourceId);
    this.compoundDispatches.add(id);
    this.compoundDispatches.add(restoreId);
    try {
      const result = await restore.call(controller, sourceId, id, restoreId, receipt, () => this.store.claimSettingsRestore({
        id: restoreId, sourceId, parentOperationId: id, requestedAt: now.toISOString(), deadline: new Date(now.getTime() + 120_000).toISOString(),
      }), groups, subagents);
      return { result, operation: await controller.status(sourceId, id) };
    } finally {
      this.compoundDispatches.delete(restoreId);
      this.compoundDispatches.delete(id);
      this.preparingSettingsRestore.delete(sourceId);
      await this.managedSettingsStatus(sourceId, restoreId).catch(() => undefined);
    }
  }

  private reserveSettingsRestart(sourceId: string, generation: string, kind: "settings-save-restart") {
    if (this.preparingSettingsRestore.has(sourceId)) throw new WebConsoleError("agent_settings_conflict", "A settings restore is in progress.", 409);
    const now = (this.options.clock ?? (() => new Date()))();
    const created = this.store.createRestartOperation({ sourceId, generation, requestedAt: now.toISOString(),
      deadline: new Date(now.getTime() + 120_000).toISOString(), approximateRunningTurns: 0, kind,
    });
    this.revalidateBrowserTurns();
    if (!created.created) throw new WebConsoleError("agent_settings_conflict", "A restart is already in progress.", 409);
    return created.operation;
  }

  async capabilityActions(sourceId: string, operation: "read" | "preview" | "save", raw?: CapabilityActionInput | CapabilityActionSaveInput) {
    if (this.store.getAgent(sourceId) === undefined) throw new WebConsoleError("agent_not_found", "Agent not found.", 404);
    const connection = this.connections.get(sourceId);
    if (connection === undefined) throw new WebConsoleError("agent_offline", "This agent is offline.", 409);
    if (connection.info.supportsCapabilityActions !== true) throw new WebConsoleError("capability_actions_unsupported", "Update the agent to enable features from the console.", 409);
    if (connection.pid === undefined || connection.info.pid !== connection.pid) throw new WebConsoleError("agent_generation_changed", "Reopen settings to verify the agent process.", 409);
    const input = operation === "read" ? undefined : operation === "preview" ? parseCapabilityActionInput(raw) : parseCapabilityActionSaveInput(raw);
    if (input !== undefined && input.process.pid !== connection.pid) throw new WebConsoleError("agent_generation_changed", "The agent restarted; reopen settings.", 409);
    const result = operation === "read" ? await connection.client.capabilityActions("read")
      : operation === "preview" ? await connection.client.capabilityActions("preview", parseCapabilityActionInput(raw))
      : await connection.client.capabilityActions("save", parseCapabilityActionSaveInput(raw));
    if (result.process.pid !== connection.pid || result.process.startedAt !== connection.startedAt || (input !== undefined && (result.process.startedAt !== input.process.startedAt || !("action" in result) || result.action !== input.action)) || this.connections.get(sourceId)?.generation !== connection.generation
      || this.store.getAgent(sourceId)?.generation !== connection.processGeneration) throw new WebConsoleError("agent_generation_changed", "The agent restarted; reopen settings. A submitted save may have completed.", 409);
    return result;
  }

  async browserReadiness(sourceId: string, instance: string, caller: AbortSignal): Promise<import("./contracts.js").WebBrowserReadiness> {
    const connection = this.connections.get(sourceId);
    if (!connection) throw new WebConsoleError("agent_unavailable", "Agent offline. Reconnect and check again.", 409);
    const current = () => {
      const agent = this.store.getAgent(sourceId);
      if (this.stopped || !agent || agent.status !== "online") {
        throw new WebConsoleError("agent_unavailable", "Agent offline. Reconnect and check again.", 409);
      }
      if (this.connections.get(sourceId)?.generation !== connection.generation
        || this.decorateProjectedCapabilities(agent).browserCheckInstance !== instance) {
        throw new WebConsoleError("agent_generation_changed", "Reopen settings to verify this agent.", 409);
      }
    };
    current();
    const signal = AbortSignal.any([caller, AbortSignal.timeout(7_000)]);
    const report = await connection.client.browserReadiness(instance, signal).catch(() => {
      throw new WebConsoleError("browser_check_failed", "Could not check the running agent.", 502);
    });
    current();
    if (signal.aborted || report.process.pid !== connection.pid || report.process.startedAt !== connection.startedAt) {
      throw new WebConsoleError("agent_generation_changed", "Reopen settings to verify this agent.", 409);
    }
    const { version, cli, policy, sandbox } = report;
    return { version, cli, policy, sandbox };
  }

  async capabilitySetup(sourceId: string): Promise<CapabilitySetupSnapshot> {
    if (this.store.getAgent(sourceId) === undefined) throw new WebConsoleError("agent_not_found", "Agent not found.", 404);
    const connection = this.connections.get(sourceId);
    if (connection === undefined) throw new WebConsoleError("agent_offline", "This agent is offline.", 409);
    if (connection.info.supportsCapabilitySetup !== true) throw new WebConsoleError("capabilities_unsupported", "This agent version doesn't report capabilities.", 409);
    if (connection.pid === undefined || connection.info.pid !== connection.pid) {
      throw new WebConsoleError("agent_generation_changed", "Agent process identity could not be verified; reopen settings.", 409);
    }
    const snapshot = await connection.client.capabilitySetup(AbortSignal.timeout(35_000));
    if (snapshot.process.pid !== connection.pid) {
      throw new WebConsoleError("agent_generation_changed", "The capability report belongs to another process; reopen settings.", 409);
    }
    if (this.connections.get(sourceId)?.generation !== connection.generation
      || this.store.getAgent(sourceId)?.generation !== connection.processGeneration) throw new WebConsoleError("agent_generation_changed", "The agent restarted; reopen settings.", 409);
    return snapshot;
  }

  async providerUsage(sourceId: string, provider?: ProviderUsageId, refresh = false): Promise<ProviderUsageSnapshot> {
    if (this.store.getAgent(sourceId) === undefined) throw new WebConsoleError("agent_not_found", "Agent not found.", 404);
    const connection = this.connections.get(sourceId);
    if (connection === undefined) throw new WebConsoleError("agent_offline", "This agent is offline.", 409);
    if (connection.info.supportsProviderUsage !== true) throw new WebConsoleError("provider_usage_unavailable", "This agent does not expose provider usage.", 409);
    if (refresh && connection.info.supportsProviderUsageRefresh !== true) throw new WebConsoleError("provider_usage_refresh_unavailable", "This agent does not support manual usage refresh.", 409);
    const snapshot = await (refresh ? connection.client.refreshProviderUsage(provider, AbortSignal.timeout(15_000)) : connection.client.providerUsage(provider, AbortSignal.timeout(15_000)));
    if (this.connections.get(sourceId)?.generation !== connection.generation
      || this.store.getAgent(sourceId)?.generation !== connection.processGeneration) throw new WebConsoleError("agent_generation_changed", "The agent restarted; reopen settings.", 409);
    return snapshot;
  }

  async usageAnalytics(sourceId: string, query: WebUsageAnalyticsQuery, signal?: AbortSignal) {
    if (this.store.getAgent(sourceId) === undefined) throw new WebConsoleError("agent_not_found", "Agent not found.", 404);
    return this.store.usageAnalytics(sourceId, query, signal);
  }

  async providerUsageHistory(sourceId: string, query: ProviderUsageHistoryQuery, signal?: AbortSignal) {
    if (this.store.getAgent(sourceId) === undefined) throw new WebConsoleError("agent_not_found", "Agent not found.", 404);
    const connection = this.connections.get(sourceId);
    if (!connection) throw new WebConsoleError("agent_offline", "This agent is offline.", 409);
    if (!connection.info.supportsProviderUsageHistory) throw new WebConsoleError("provider_usage_history_unavailable", "This agent version does not expose quota history.", 409);
    const history = await connection.client.providerUsageHistory(query, signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000));
    if (this.connections.get(sourceId)?.generation !== connection.generation || this.store.getAgent(sourceId)?.generation !== connection.processGeneration) throw new WebConsoleError("agent_generation_changed", "The agent restarted; reopen settings.", 409);
    return history;
  }

  async clearProviderUsageHistory(sourceId: string, provider?: ProviderUsageId) {
    if (this.store.getAgent(sourceId) === undefined) throw new WebConsoleError("agent_not_found", "Agent not found.", 404);
    const connection = this.connections.get(sourceId);
    if (!connection) throw new WebConsoleError("agent_offline", "This agent is offline.", 409);
    if (!connection.info.supportsProviderUsageHistoryClear) throw new WebConsoleError("provider_usage_history_clear_unavailable", "This agent version cannot clear quota history.", 409);
    await connection.client.clearProviderUsageHistory(provider, AbortSignal.timeout(15_000));
    if (this.connections.get(sourceId)?.generation !== connection.generation || this.store.getAgent(sourceId)?.generation !== connection.processGeneration) throw new WebConsoleError("agent_generation_changed", "The agent restarted; refresh history to check the result.", 409);
  }

  async providerAuthStatus(sourceId: string): Promise<ProviderAuthStatusSnapshot> {
    return await this.providerAuthCall(sourceId, async (connection) =>
      await connection.client.providerAuthStatus(AbortSignal.timeout(INFO_TIMEOUT_MS)));
  }

  async startProviderAuth(sourceId: string, input: ProviderAuthSessionStartInput): Promise<ProviderAuthSessionSnapshot> {
    return await this.providerAuthCall(sourceId, async (connection) =>
      await connection.client.startProviderAuth(input, AbortSignal.timeout(INFO_TIMEOUT_MS)));
  }

  async providerAuthSession(sourceId: string, sessionId: string): Promise<ProviderAuthSessionSnapshot> {
    return await this.providerAuthCall(sourceId, async (connection) =>
      await connection.client.providerAuthSession(sessionId, AbortSignal.timeout(INFO_TIMEOUT_MS)));
  }

  async submitProviderAuth(
    sourceId: string,
    sessionId: string,
    input: ProviderAuthSessionInput,
  ): Promise<ProviderAuthSessionSnapshot> {
    return await this.providerAuthCall(sourceId, async (connection) =>
      await connection.client.submitProviderAuth(sessionId, input, AbortSignal.timeout(INFO_TIMEOUT_MS)));
  }

  async cancelProviderAuth(sourceId: string, sessionId: string): Promise<void> {
    await this.providerAuthCall(sourceId, async (connection) =>
      await connection.client.cancelProviderAuth(sessionId, AbortSignal.timeout(INFO_TIMEOUT_MS)));
  }

  async startProviderAuthCheck(
    sourceId: string,
    input: ProviderAuthCheckStartInput,
  ): Promise<ProviderAuthCheckSessionSnapshot> {
    return await this.providerAuthCheckCall(sourceId, async (connection) =>
      await connection.client.startProviderAuthCheck(input, AbortSignal.timeout(INFO_TIMEOUT_MS)));
  }

  async providerAuthCheck(sourceId: string, checkId: string): Promise<ProviderAuthCheckSessionSnapshot> {
    return await this.providerAuthCheckCall(sourceId, async (connection) =>
      await connection.client.providerAuthCheck(checkId, AbortSignal.timeout(INFO_TIMEOUT_MS)));
  }

  async cancelProviderAuthCheck(sourceId: string, checkId: string): Promise<void> {
    await this.providerAuthCheckCall(sourceId, async (connection) =>
      await connection.client.cancelProviderAuthCheck(checkId, AbortSignal.timeout(INFO_TIMEOUT_MS)));
  }

  async cronConfigView(sourceId: string): Promise<WebChannelConfigView> {
    const connection = this.requireCronConnection(sourceId, false);
    return await connection.client.cronConfigView(AbortSignal.timeout(INFO_TIMEOUT_MS));
  }

  async cronRunNow(
    sourceId: string,
    jobId: string,
    input: { readonly idempotencyKey: string; readonly confirmationToken?: string },
  ): Promise<WebCronMutationResult<{ readonly run: WebCronRunSummary }>> {
    const connection = this.requireCronConnection(sourceId, true);
    const result = await connection.client.cronRunNow(jobId, input, AbortSignal.timeout(INFO_TIMEOUT_MS));
    if (result.kind === "completed") {
      const reconciled = this.store.reconcileCronRunsResult(sourceId, jobId, [result.value.run]);
      if (reconciled.changed) {
        this.announceReconciledMessages(reconciled);
        this.emitStoredThread(this.store.cronThread(sourceId, jobId)?.id, ["thread.changed", "threads.changed"]);
      }
    }
    return result;
  }

  async cronSetEffectiveEnabled(
    sourceId: string,
    jobId: string,
    enabled: boolean,
    input: { readonly idempotencyKey: string; readonly confirmationToken?: string },
  ): Promise<WebCronMutationResult<{ readonly job: WebCronOverview["jobs"][number] }>> {
    const connection = this.requireCronConnection(sourceId, true);
    const result = await connection.client.cronSetEffectiveEnabled(
      jobId,
      enabled,
      input,
      AbortSignal.timeout(INFO_TIMEOUT_MS),
    );
    if (result.kind === "confirmation_required") return result;
    const refreshed = await connection.client.cronOverview(AbortSignal.timeout(INFO_TIMEOUT_MS));
    const synced = this.store.syncCronOverviewResult({ sourceId, ...refreshed });
    const overview = synced.overview;
    const job = overview.jobs.find((candidate) => candidate.jobId === jobId);
    if (job === undefined) throw new WebConsoleError("invalid_operator_cron", "Updated cron job disappeared.", 502);
    if (synced.changed) {
      this.emit("cron.changed", job.threadId, { sourceId, jobId });
      this.emitStoredThread(job.threadId, ["thread.changed", "threads.changed"]);
    }
    return { ...result, value: { job } };
  }

  async deliverNotification(input: DeliverWebNotificationInput): Promise<DeliverWebNotificationResult> {
    if (this.stopped) {
      throw new WebConsoleError("web_service_stopping", "The web service is stopping.", 409);
    }
    if (this.store.getAgent(input.sourceId) === undefined) {
      await this.refreshAgents();
    }
    if (this.stopped) {
      throw new WebConsoleError("web_service_stopping", "The web service is stopping.", 409);
    }
    if (input.triggerKind === "job") {
      // Destructured off: the card's message id is how this service addresses
      // the invalidation, and it is not part of the delivery result on the wire.
      const { messageId, activityChanged, ...completed } = this.store.upsertProcessJobCard({
        sourceId: input.sourceId,
        threadId: input.threadId,
        deliveryKey: input.deliveryKey,
        processJob: input.processJob,
        deferActivityRevision: input.wakePrompt === undefined,
        ...(input.text === undefined ? {} : { responseText: input.text }),
        ...(input.parts === undefined ? {} : { replyParts: input.parts }),
      });
      if (!completed.duplicate || !activityChanged) this.emitProcessJobCardChange(input.threadId, messageId, completed.duplicate);
      // Admission can wait behind a parent turn or fail altogether. A retry
      // at this same revision won't trigger another activity change.
      if (activityChanged) this.requestJobActivity(input, messageId);
      if (input.wakePrompt === undefined) return completed;
      if (this.connections.get(input.sourceId) === undefined) await this.refreshAgents();
      if (this.stopped) {
        throw new WebConsoleError("web_service_stopping", "The web service is stopping.", 409);
      }
      const delivery = await this.deliverProcessJobWake(
        input as DeliverWebProcessJobNotificationInput & { readonly wakePrompt: string },
      );
      return { ...completed, delivery };
    }
    const reservation = this.store.reserveNotification(input);
    if (reservation.duplicate) return this.store.completeNotification(reservation);

    const activeKey = `${input.sourceId}\0${input.deliveryKey}`;
    const existing = this.activeNotifications.get(activeKey);
    if (existing !== undefined) return existing;
    const delivery = this.deliverNotificationOnce(reservation).finally(() => {
      this.activeNotifications.delete(activeKey);
    });
    this.activeNotifications.set(activeKey, delivery);
    return delivery;
  }

  /**
   * Announce one written job card. Addressed, not searched: scanning a page of
   * the conversation meant a job that finished behind thirty later messages
   * emitted no invalidation at all, and its card sat at "running" until
   * something else forced a read.
   */
  private emitProcessJobCardChange(threadId: string, messageId: string, duplicate: boolean): void {
    const message = this.store.getMessage(messageId);
    if (!duplicate && message !== undefined) {
      this.emit("message.changed", threadId, { messageId: message.id, updatedAt: message.updatedAt });
    }
    // Read back rather than trusted: the shared notification result leaves the
    // conversation optional, and an event that carries `undefined` is exactly
    // the bare event this normalisation exists to remove.
    this.emitStoredThread(threadId, ["threads.changed", "thread.changed"]);
  }

  // Lifecycle delivery never waits for optional, owner-only activity. At
  // most one read and one pending refresh per card, never a polling loop.
  private readonly activityReads = new Map<string, { pending?: () => void }>();
  private readonly activityRetries = new Map<string, { sourceId: string; retry: () => Promise<void> }>();

  private async readOnce(key: string, read: () => Promise<void>): Promise<void> {
    const state: { pending?: () => void } = {};
    this.activityReads.set(key, state);
    try { await read(); }
    finally {
      this.activityReads.delete(key);
      if (!this.stopped) state.pending?.();
    }
  }

  private requestJobActivity(input: DeliverWebProcessJobNotificationInput, messageId: string): void {
    const { sourceId, threadId, processJob: job } = input;
    if (job.kind !== "internal" || !job.subagentProgress) return;
    void this.fetchJobActivity(sourceId, threadId, job.jobId, messageId, job.subagentProgress.revision, isTerminalProcessJobState(job.state));
  }

  private async fetchJobActivity(sourceId: string, threadId: string, jobId: string, messageId: string, revision: number, retry: boolean): Promise<void> {
    const key = `${sourceId}\0${jobId}`;
    const reading = this.activityReads.get(key);
    if (reading) {
      reading.pending = () => void this.fetchJobActivity(sourceId, threadId, jobId, messageId, revision, retry);
      return;
    }
    this.activityRetries.delete(key);
    await this.readOnce(key, async () => {
      const projection = await this.threadJob(threadId, jobId, true);
      if (this.stopped || projection.kind !== "internal" || !projection.subagentProgress?.thoughts) return;
      const message = this.store.getMessage(messageId);
      const job = message?.parts.find((part) => part.type === "process-job")?.job;
      if (!message || !job || job.kind !== "internal" || job.jobId !== jobId || !job.subagentProgress
        || job.instanceId !== projection.instanceId || job.tool !== projection.tool
        || job.timestamps.admittedAt !== projection.timestamps.admittedAt
        || job.origin.conversationId !== projection.origin.conversationId || job.origin.bucket !== projection.origin.bucket
        || job.origin.runId !== projection.origin.runId || job.origin.historyBoundary !== projection.origin.historyBoundary
        || projection.subagentProgress.revision < Math.max(revision, job.subagentProgress.revision)) return;
      // Do not race a wake or advance lifecycle from a display read.
      this.applyReconciledProcessJob(sourceId, { job, threadId, jobId, deliveryKey: job.wake.deliveryKey,
        updatedAt: message.updatedAt }, { ...job, subagentProgress: projection.subagentProgress });
    }).catch(() => {
      // A settled card is no longer in the active sweep. Keep only its
      // address for one retry inside the existing fleet-wide read budget.
      if (retry && !this.stopped && !this.activityReads.has(key) && this.activityRetries.size < PROCESS_JOB_RECONCILE_LIMIT) {
        this.activityRetries.set(key, { sourceId, retry: () => this.fetchJobActivity(sourceId, threadId, jobId, messageId, revision, false) });
      }
    });
  }

  /** Proxy one authenticated retained card to its exact agent/thread owner. */
  async threadJob(threadId: string, jobId: string, activity = false): Promise<ProcessJobProjection> {
    const thread = this.store.getThread(threadId);
    if (thread === undefined) throw new WebConsoleError("thread_not_found", "Conversation not found.", 404);
    if (!this.store.processJobCardBelongsToThread(thread.sourceId, threadId, jobId)) {
      throw new WebConsoleError("process_job_not_found", "Process job was not found for this conversation.", 404);
    }
    const connection = this.connections.get(thread.sourceId);
    if (connection === undefined || connection.info.supportsJobs !== true) {
      throw new WebConsoleError("process_jobs_unavailable", "Process jobs are unavailable for this agent.", 409);
    }
    const job = await connection.client.getJob(jobId, AbortSignal.timeout(INFO_TIMEOUT_MS), activity);
    if (job.jobId !== jobId
      || job.origin.channel !== "web"
      || job.origin.conversationId.split("#", 1)[0] !== `web:${threadId}`) {
      throw new WebConsoleError("process_job_not_found", "Process job was not found for this conversation.", 404);
    }
    return job;
  }

  async compactThread(threadId: string): Promise<import("@mono-agent/contracts").AgentManualCompactionResult> {
    const thread = this.store.getThread(threadId);
    if (thread === undefined) throw new WebConsoleError("thread_not_found", "Conversation not found.", 404);
    threadId = thread.id;
    if (thread.trigger?.kind === "cron") throw cronChannelReadOnlyError();
    const connection = this.connections.get(thread.sourceId);
    assertBranchReady(thread);
    if (connection === undefined || !thread.canSend) {
      throw new WebConsoleError("agent_offline", "This agent is offline.", 409);
    }
    if (connection.info.supportsManualCompaction !== true) {
      throw new WebConsoleError("compaction_unsupported", "This agent does not support manual compaction.", 409);
    }
    if (thread.runState.status === "running" || this.activeTurns.has(threadId) || this.activeCompactions.has(threadId)
      || this.hostWakeReservations.has(threadId) || this.drainingLiveInputThreads.has(threadId)) {
      throw new WebConsoleError("compaction_busy", "Wait for the current turn or compaction to finish.", 409);
    }
    return this.compactIdleThread(threadId, connection);
  }

  private async currentPreviewOwner(sourceId: string, connection: AgentConnection): Promise<boolean> {
    const authority = connection.preview;
    if (!authority || (authority.owner.isCurrent && !await authority.owner.isCurrent().catch(() => false))) return false;
    const current = this.connections.get(sourceId);
    return !this.stopped && current?.generation === connection.generation
      && current.preview?.uiGeneration === authority.uiGeneration
      && samePreviewOwner(authority.owner, current.preview.owner);
  }

  async getCompactionPreview(threadId: string, markerId: string): Promise<WebCompactionPreview> {
    const unavailable = () => new WebConsoleError("compaction_preview_unavailable", "Saved summary is unavailable.", 404);
    const thread = this.store.getThread(threadId);
    if (!thread || thread.trigger?.kind === "cron") throw unavailable();
    const connection = this.connections.get(thread.sourceId);
    const marker = this.store.compactionPreviewMarker(thread.id, markerId);
    if (!connection?.preview || !marker) throw unavailable();
    const authority = connection.preview;
    if (!await this.currentPreviewOwner(thread.sourceId, connection)) throw unavailable();
    const preview = await authority.client.getCompactionPreview(this.conversationIdForThread(thread.id), marker.operationId)
      .catch(() => undefined);
    // Revocation, ownership changes and replaced endpoints discard an in-flight read.
    if (!preview || !await this.currentPreviewOwner(thread.sourceId, connection) || this.store.getThread(thread.id)?.sourceId !== thread.sourceId
      || this.store.compactionPreviewMarker(thread.id, markerId)?.operationId !== marker.operationId) throw unavailable();
    return { ...preview,
      ...(marker.tokensBefore === undefined ? {} : { tokensBefore: marker.tokensBefore }),
      ...(marker.tokensAfter === undefined ? {} : { tokensAfter: marker.tokensAfter }),
      ...(marker.tokenCountsExact === undefined ? {} : { tokenCountsExact: marker.tokenCountsExact }),
    };
  }

  /**
   * `scheduledWake` marks optional compact-first preparation: the caller holds
   * the wake reservation and launches the turn itself, so inputs do not drain.
   */
  private async compactIdleThread(threadId: string, connection: AgentConnection, scheduledWake = false): Promise<import("@mono-agent/contracts").AgentManualCompactionResult> {
    // The model the next turn on this thread would declare (see launchTurn metadata).
    const { model, context1M } = this.resolveTurnSelection(threadId);
    const state: { startedAt: string; progress?: AgentCompactionProgress } = { startedAt: this.currentDate().toISOString() };
    this.manualCompactionState.set(threadId, state);
    const operation = (async () => {
      const result = await connection.client.compactConversation(
        this.conversationIdForThread(threadId),
        { ...(model === undefined ? {} : { model }), ...(context1M === undefined ? {} : { context1M }) },
        connection.info.supportsCompactionProgress === true ? (progress) => {
          if (this.stopped || this.manualCompactionState.get(threadId) !== state || this.store.getThread(threadId) === undefined) return;
          state.progress = progress;
          this.emitStoredThread(threadId, ["thread.changed"]);
        } : undefined,
      );
      // A thread deleted meanwhile keeps the agent's outcome but records nothing.
      if (this.store.getThread(threadId) !== undefined) {
        const messageId = this.store.recordManualCompaction(threadId, result);
        if (messageId !== undefined) {
          this.emit("message.changed", threadId, { messageId, updatedAt: new Date().toISOString() });
        }
      }
      return result;
    })().catch((error: unknown) => {
      // Only an explicit agent failure is known to have failed. A lost or
      // malformed response can race an already committed provider revision.
      // An agent that advertised compaction but refuses it at admission never
      // started an operation, so optional wake preparation was only skipped.
      const unsupported = error instanceof WebConsoleError && error.code === "compaction_unsupported";
      if (this.store.getThread(threadId) !== undefined) {
        if (scheduledWake && unsupported) this.recordUnsupportedWakeCompaction(threadId);
        else this.store.recordManualCompactionFailure(threadId,
          error instanceof WebConsoleError && error.code === "compaction_busy" ? "busy"
            : unsupported ? "unsupported"
              : error instanceof WebConsoleError && error.code === "compaction_failed" ? "provider_error" : "outcome_unknown");
      }
      throw error;
    });
    this.activeCompactions.set(threadId, operation.catch(() => undefined));
    this.emitStoredThread(threadId, ["thread.changed"]);
    try {
      return await operation;
    } finally {
      // Service restarts forget the in-memory hint; completed requests now
      // leave a durable outcome (including an explicitly unknown one).
      this.activeCompactions.delete(threadId);
      this.manualCompactionState.delete(threadId);
      // Preparation keeps its reservation until claim/launch; do not publish
      // an idle boundary (or drain input) before that synchronous handoff.
      if (!scheduledWake) {
        if (!this.stopped) this.emitStoredThread(threadId, ["thread.changed"]);
        // Live input queued during manual compaction can now drain.
        if (!this.stopped) void this.drainQueuedLiveInputs(threadId);
        this.dispatchWake(threadId);
      }
    }
  }

  async startTurn(threadId: string, input: StartWebTurnInput): Promise<{ readonly thread: WebThread; readonly turn: WebThread["runState"] }> {
    const text = input.text ?? "";
    const quotedText = input.quote === undefined ? text : formatQuotedTurn(input.quote.text, text);
    // The 200 000-char bound covers prefix, quote and text together, checked
    // before anything is written. The stored user row keeps the raw text.
    const operatorText = this.withProjectPrefix(threadId, quotedText);
    assertTurnTextWithinLimit(operatorText);
    const attachmentIds = input.attachmentIds ?? [];
    const selection = this.resolveTurnSelection(threadId, input.model, input.effort, input.context1M, input.inheritRunSettings);
    const { thread, model, effort, context1M, requestedModel, requestedEffort } = selection;
    threadId = thread.id;
    const connection = this.connections.get(thread.sourceId);
    if (this.activeCompactions.has(threadId)) throw new WebConsoleError("compaction_busy", "Wait for compaction to finish.", 409);
    if (thread.trigger?.kind === "cron") throw cronChannelReadOnlyError();
    assertBranchReady(thread);
    if (connection === undefined || !thread.canSend) {
      throw new WebConsoleError("agent_offline", "This agent is offline. The conversation remains available read-only.", 409);
    }
    this.preflightUploads(thread, attachmentIds);
    const started = this.store.beginTurn({
      threadId,
      text,
      attachmentIds,
      ...(input.quote === undefined ? {} : { quote: input.quote }),
      ...(model === undefined ? {} : { model }),
      ...(effort === undefined ? {} : { effort }),
      ...(context1M === undefined ? {} : { context1M }),
      ...(requestedModel === undefined ? {} : { requestedModel }),
      ...(requestedEffort === undefined ? {} : { requestedEffort }),
    });
    this.detachTurn(started.thread.id, this.launchTurn(started, connection.client, quotedText).completion);
    // The operator's own row, inserted by `beginTurn` and announced by nothing
    // else. A console that did not issue this turn holds neither it nor the
    // assistant row the deltas are about to describe, and it no longer answers
    // a conversation summary by re-reading the transcript.
    this.emit("message.changed", threadId, {
      messageId: started.userMessageId,
      updatedAt: started.thread.updatedAt,
    });
    this.emit("turn.changed", threadId, { turn: started.thread.runState });
    this.emitThread("threads.changed", { thread: started.thread });
    this.refreshMemberProject(started.thread);
    return { thread: this.projectThread(started.thread), turn: started.thread.runState };
  }

  reserveTranscription(threadId: string): VoiceOperation {
    const thread = this.store.getThread(threadId);
    if (!thread) throw new WebConsoleError("thread_not_found", "Conversation not found.", 404);
    if (thread.archivedAt || thread.trigger?.kind === "cron" || !thread.canSend
      || !this.connections.has(thread.sourceId) || this.activeCompactions.has(thread.id)) {
      throw new WebConsoleError("voice_thread_unavailable", "Select a connected, writable conversation and wait for compaction to finish.", 409);
    }
    return this.transcriptions.reserve(thread.id);
  }

  submit(threadId: string, input: StartWebSubmissionInput | StartWebComposerSubmissionInput, instance?: string): WebSubmissionReceipt {
    const mode = "browserMode" in input ? input.browserMode : "off";
    if (mode !== "off" && mode !== "shared" && mode !== "isolated") throw new WebConsoleError("invalid_browser_mode", "Unknown browser mode.", 400);
    const computer = "computerUse" in input && input.computerUse === true;
    const requestedEntry = "agentEntry" in input ? input.agentEntry : undefined;
    if (requestedEntry !== undefined && ((requestedEntry.browser !== undefined && mode !== "off") || (requestedEntry.computer !== undefined && computer))) {
      throw new WebConsoleError("invalid_body", "A capability is either selected or left to the agent, not both.", 400);
    }
    const requestedThread = threadId;
    if (this.stopped) throw new WebConsoleError("web_service_stopping", "The web service is stopping.", 409);
    const thread = this.store.getThread(threadId);
    if (thread === undefined) throw new WebConsoleError("thread_not_found", "Conversation not found.", 404);
    threadId = thread.id;
    const text = input.text ?? "";
    const attachmentIds = input.attachmentIds ?? [];
    const quotedText = input.quote === undefined ? text : formatQuotedTurn(input.quote.text, text);
    // Composed (prefix included) for the limit preflight and the operator wire;
    // the stored queue text and submission hash stay unprefixed.
    const operatorText = this.withProjectPrefix(threadId, quotedText);
    const payloadSha256 = createHash("sha256").update(JSON.stringify({
      text,
      ...(mode === "off" ? {} : { browserMode: mode }),
      ...(computer ? { computerUse: true } : {}),
      // Canonical bits; absent keeps older submission hashes unchanged.
      ...(requestedEntry === undefined ? {} : { agentEntry: {
        ...(requestedEntry.browser === undefined ? {} : { browser: requestedEntry.browser }),
        ...(requestedEntry.computer === undefined ? {} : { computer: requestedEntry.computer }),
      } }),
      quote: input.quote ?? null,
      attachmentIds,
      model: input.model ?? null,
      effort: input.effort ?? null,
      ...(input.inheritRunSettings === false ? { inheritRunSettings: false } : {}),
      ...(input.context1M == null ? {} : { context1M: input.context1M }),
    })).digest("hex");
    const existing = this.store.webSubmission(threadId, input.submissionId);
    if (existing !== undefined) {
      if (existing.payloadSha256 !== payloadSha256) {
        throw new WebConsoleError("submission_conflict", "Submission id was already used for different content.", 409);
      }
      return this.submissionReceipt(existing);
    }
    if (this.activeCompactions.has(threadId)) throw new WebConsoleError("compaction_busy", "Wait for compaction to finish.", 409);
    assertTurnTextWithinLimit(operatorText);
    if (thread.trigger?.kind === "cron") throw cronChannelReadOnlyError();
    const connection = this.connections.get(thread.sourceId);
    assertBranchReady(thread);
    if (connection === undefined || !thread.canSend) {
      throw new WebConsoleError("agent_offline", "This agent is offline. The conversation remains available read-only.", 409);
    }
    let fence: BrowserFence | undefined;
    if (mode !== "off" || computer) {
      // Combined selections name both: which half changed is not known here.
      const unavailable = () => !computer ? browserUnavailable() : mode === "off" ? computerUnavailable() : dispatchUnavailable({ mode, computer });
      if (requestedThread !== threadId || !instance) throw unavailable();
      const chrome = this.browserRelay?.connectionGeneration;
      fence = { threadId, sourceId: thread.sourceId, ...(mode === "off" ? {} : { mode }), ...(computer ? { computer } : {}),
        instance, generation: connection.generation, ...(mode === "shared" && chrome !== undefined ? { chrome } : {}) };
      if (!this.currentBrowserFence(fence)) throw unavailable();
    }
    // Neutral choices the agent may act on itself. Ineligible means unarmed,
    // never a refused send.
    let entryFence: AgentEntryFence | undefined;
    if (requestedEntry !== undefined && requestedThread === threadId && instance) {
      const choice = requestedEntry.browser === "auto-with-chrome" && connection.info.chromeEntry?.version === 1;
      const chrome = choice ? this.browserRelay?.connectionGeneration : undefined;
      const candidate: AgentEntryFence = { threadId, sourceId: thread.sourceId, instance, generation: connection.generation,
        ...((requestedEntry.browser === "auto" || choice) && this.browserRelay?.extensionSeen === true ? { browser: true as const } : {}),
        ...(chrome === undefined ? {} : { chrome }),
        ...(requestedEntry.computer === "auto" && connection.info.computerUse?.configured === true ? { computer: true as const } : {}) };
      if ((candidate.browser || candidate.computer) && this.currentEntryFence(candidate)) entryFence = candidate;
    }
    let started: BeginStoredTurnResult | undefined;
    let reserved: ReturnType<WebStore["reserveLiveInput"]> | undefined;
    const activeTurnId = this.store.activeTurn(threadId)?.id;
    const activeTarget = activeTurnId === undefined ? undefined : this.activeTurns.get(threadId);
    const ownsActiveTarget = activeTarget?.turnId === activeTurnId;
    const claimed = this.store.claimWebSubmission({
      threadId,
      submissionId: input.submissionId,
      payloadSha256,
      create: () => {
        if (activeTurnId !== undefined && attachmentIds.length > 0) {
          return { outcome: "rejected", reason: "active_attachments_unsupported" };
        }
        if (activeTurnId !== undefined) {
          reserved = this.store.reserveLiveInput(threadId, text, input.quote, quotedText, fence?.mode, fence?.computer);
          if (fence || activeTarget?.browser || activeTarget?.entry?.started || !connection.info.supportsLiveInputTargeting || !ownsActiveTarget) {
            const reason = connection.info.supportsLiveInputTargeting
              ? "closed_before_dispatch"
              : "unsupported_targeting";
            this.store.queueLiveInput(reserved.input.id, reason);
            return {
              outcome: "live-input",
              reason,
              messageId: reserved.message.id,
              inputId: reserved.input.id,
              turnId: activeTurnId,
            };
          }
          return {
            outcome: "live-input",
            messageId: reserved.message.id,
            inputId: reserved.input.id,
            turnId: activeTurnId,
          };
        }
        const { model, effort, context1M, requestedModel, requestedEffort } = this.resolveTurnSelection(
          threadId,
          input.model,
          input.effort,
          input.context1M,
          input.inheritRunSettings,
        );
        this.preflightUploads(thread, attachmentIds);
        started = this.store.beginTurn({
          threadId,
          text,
          attachmentIds,
          ...(input.quote === undefined ? {} : { quote: input.quote }),
          ...(model === undefined ? {} : { model }),
          ...(effort === undefined ? {} : { effort }),
          ...(context1M === undefined ? {} : { context1M }),
          ...(requestedModel === undefined ? {} : { requestedModel }),
          ...(requestedEffort === undefined ? {} : { requestedEffort }),
        });
        return {
          outcome: "turn",
          messageId: started.userMessageId,
          turnId: started.turnId,
        };
      },
    });

    // Browser Off also ends a racing start or active browser. Desktop stays idle-only.
    if (claimed.created && requestedEntry !== undefined) {
      if (requestedEntry.browser === "off") this.revokeAcceptedBrowsers(threadId);
      if (requestedEntry.computer === "off") activeTarget?.entry?.deny("computer");
    }
    if (claimed.created && started !== undefined) {
      this.detachTurn(started.thread.id, this.launchTurn(started, connection.client, quotedText, undefined, undefined, undefined, fence, entryFence).completion);
      this.emit("message.changed", threadId, { messageId: started.userMessageId, updatedAt: started.thread.updatedAt });
      this.emit("turn.changed", threadId, { turn: started.thread.runState });
      this.emitThread("threads.changed", { thread: started.thread });
      this.refreshMemberProject(started.thread);
    } else if (claimed.created && reserved !== undefined) {
      if (fence) this.queuedBrowsers.set(reserved.message.id, fence);
      // Its own neutral eligibility, kept in memory until the message is
      // steered (then dropped), promoted to its own turn, cancelled or stale.
      // A steer that races an activation and queues keeps it; nothing is upgraded.
      if (entryFence) this.queuedEntries.set(reserved.message.id, entryFence);
      this.emit("message.changed", threadId, { messageId: reserved.message.id, updatedAt: reserved.message.updatedAt });
      this.emitThread("threads.changed", { thread: reserved.thread });
      if (claimed.submission.reason !== undefined || activeTarget === undefined) {
        void this.drainQueuedLiveInputs(threadId);
      } else {
        void this.dispatchTargetedSubmission(claimed.submission, activeTarget);
      }
    }
    return this.submissionReceipt(claimed.submission);
  }

  /** GET 404 can race a delayed POST. Only an explicit user decision can
   * retire the unused UUID. Never change an existing receipt or cancel work
   * the server has already accepted. Neither branch starts a turn. */
  closeUnsentSubmission(threadId: string, submissionId: string): WebSubmissionReceipt {
    if (this.stopped) throw new WebConsoleError("web_service_stopping", "The web service is stopping.", 409);
    const thread = this.store.getThread(threadId);
    if (!thread || thread.id !== threadId) throw new WebConsoleError("thread_not_found", "Conversation not found.", 404);
    const existing = this.store.webSubmission(threadId, submissionId);
    if (existing) return this.submissionReceipt(existing);
    // Same synchronous claim as submit, with a domain outside JSON payloads.
    const claimed = this.store.claimWebSubmission({
      threadId, submissionId, payloadSha256: createHash("sha256").update("closed-before-submission").digest("hex"),
      create: () => ({ outcome: "rejected" }),
    });
    return this.submissionReceipt(claimed.submission);
  }

  submission(threadId: string, submissionId: string): WebSubmissionReceipt {
    const stored = this.store.webSubmission(threadId, submissionId);
    if (stored === undefined) throw new WebConsoleError("submission_not_found", "Submission not found.", 404);
    return this.submissionReceipt(stored);
  }

  submitLiveInput(threadId: string, text: string): WebLiveInputReceipt {
    if (this.stopped) {
      throw new WebConsoleError("web_service_stopping", "The web service is stopping.", 409);
    }
    const thread = this.store.getThread(threadId);
    if (thread === undefined) throw new WebConsoleError("thread_not_found", "Conversation not found.", 404);
    threadId = thread.id;
    const connection = this.connections.get(thread.sourceId);
    const active = this.activeTurns.get(threadId);
    const reserved = this.store.reserveLiveInput(threadId, text);
    this.emit("message.changed", threadId, { messageId: reserved.message.id, updatedAt: reserved.message.updatedAt });
    this.emitThread("threads.changed", { thread: reserved.thread });

    if (!reserved.offered || active === undefined || active.browser || active.entry?.started || connection === undefined || !connection.info.supportsLiveInput) {
      const queued = reserved.offered ? this.store.queueLiveInput(reserved.input.id) ?? reserved.message : reserved.message;
      this.emit("message.changed", threadId, { messageId: queued.id, updatedAt: queued.updatedAt });
      void this.drainQueuedLiveInputs(threadId);
      return { message: queued, disposition: "queued" };
    }

    // The project prefix is composed at dispatch, so the queued text above
    // stays unprefixed. Never truncate it silently: an oversized composition
    // becomes a normal queued follow-up instead.
    if (this.withProjectPrefix(threadId, reserved.input.text).length > AGENT_LIVE_INPUT_MAX_CHARACTERS) {
      const queued = this.store.queueLiveInput(reserved.input.id) ?? reserved.message;
      this.emit("message.changed", threadId, { messageId: queued.id, updatedAt: queued.updatedAt });
      void this.drainQueuedLiveInputs(threadId);
      return { message: queued, disposition: "queued" };
    }

    if (!this.store.markLiveInputDispatchStarted(reserved.input.id, active.turnId)) {
      // A concurrent terminal transition won before the request boundary. Do
      // not dispatch and do not recreate a fallback from stale in-memory state.
      return {
        message: this.store.getMessage(reserved.message.id) ?? reserved.message,
        disposition: "pending",
      };
    }

    this.startTargetedLiveInput(reserved.input.id, threadId, active, {
      conversationId: `web:${threadId}`,
      id: reserved.input.id,
      text: reserved.input.text,
      receivedAt: reserved.input.createdAt,
    });
    return { message: reserved.message, disposition: "pending" };
  }

  async cancelTurn(threadId: string, origin: WebCancelOrigin = "api"): Promise<WebThread> {
    const resolved = this.store.getThread(threadId)?.id;
    if (resolved === undefined) throw new WebConsoleError("thread_not_found", "Conversation not found.", 404);
    threadId = resolved;
    const active = this.activeTurns.get(threadId);
    const stored = this.store.activeTurn(threadId);
    if (stored === undefined) throw new WebConsoleError("no_active_turn", "This conversation has no active turn.", 409);
    this.consoleToolTurns.delete(stored.id);
    this.agentLogoTurns.delete(stored.id);
    active?.browser?.close();
    active?.entry?.close();
    this.store.recordCancelOrigin(stored.id, origin);
    this.retireTurnAsk(threadId, stored.id, true);
    const reason = createChannelUserCancelReason("Web");
    const liveInputs = [...this.activeLiveInputs.entries()]
      .filter(([, input]) => input.threadId === threadId);
    const cancelledInputs = this.store.cancelLiveInputs(threadId);
    for (const message of cancelledInputs) {
      this.queuedBrowsers.delete(message.id);
      this.queuedEntries.delete(message.id);
      this.emit("message.changed", threadId, { messageId: message.id, updatedAt: message.updatedAt });
    }
    for (const [, input] of liveInputs) {
      input.controller.abort(reason);
    }
    if (active !== undefined) {
      if (active.browser || this.uploadDispatch?.scope.turnId === stored.id) active.controller.abort(reason);
      await active.client.cancel(stored.conversationId).catch((error: unknown) => {
        this.options.logger?.debug?.("Web turn cancel request failed.", { error: errorMessage(error) });
      });
      active.controller.abort(reason);
    }
    const thread = this.store.getThread(threadId);
    if (thread === undefined) throw new WebConsoleError("thread_not_found", "Conversation not found.", 404);
    return this.projectThread(thread);
  }

  private needsStream(files: readonly StoredAttachment[]): boolean {
    return files.some(file => !this.allowlist.has(file.contentType) || file.sizeBytes > DEFAULT_AGENT_ATTACHMENT_MAX_BYTES)
      || files.reduce((total, file) => total + file.sizeBytes, 0) > WEB_MAX_ACTIVE_ATTACHMENT_TURN_BYTES;
  }

  private uploadInstance(sourceId: string): string | undefined {
    const agent = this.store.getAgent(sourceId);
    const projection = agent && this.decorateProjectedCapabilities(agent);
    return projection?.supportsUploadStreams && !this.store.activeRestartOperation(sourceId) ? projection.browserIntentInstance : undefined;
  }

  private preflightUploads(thread: WebThread, ids: readonly string[]): void {
    if (!ids.length || ids.length > WEB_MAX_FILES_PER_TURN) return; // store owns count/uniqueness checks
    const files = ids.map(id => this.storedAttachment(id));
    if (!this.needsStream(files)) return;
    if (files.reduce((sum, file) => sum + file.sizeBytes, 0) > WEB_MAX_TURN_ATTACHMENT_BYTES) {
      throw new WebConsoleError("attachment_aggregate_limit", "The turn's attachments exceed the 200 MiB aggregate limit.", 413);
    }
    if (thread.trigger || !this.uploadInstance(thread.sourceId)) {
      throw new WebConsoleError("upload_streams_unsupported", "This file needs an updated, connected agent in an ordinary web conversation. Update the agent or choose a smaller supported file.", 409);
    }
    if (this.uploadDispatch) throw new WebConsoleError("upload_stream_busy", "Another message is transferring files. Try again shortly.", 429);
  }

  stopUploadDispatch(): void { this.uploadDispatch?.close(); }

  /** Only called by the owner-authenticated ingress. */
  async serveUploads(body: Record<string, unknown>, response: Parameters<UploadDispatch["serve"]>[1]): Promise<void> {
    if (!this.uploadDispatch) throw new Error("No active upload.");
    await this.uploadDispatch.serve(body, response);
  }

  createUpload(input: CreateWebUploadInput): WebAttachment {
    const name = normalizeFilename(input.name);
    const reported = canonicalizeAgentAttachmentMimeType(input.contentType ?? "");
    const contentType = this.allowlist.has(reported) && (input.sizeBytes ?? 0) <= DEFAULT_AGENT_ATTACHMENT_MAX_BYTES
      ? reported : "application/octet-stream";
    if (input.sizeBytes !== undefined && (!Number.isSafeInteger(input.sizeBytes) || input.sizeBytes < 0)) {
      throw new WebConsoleError("invalid_attachment_size", "Attachment size must be a non-negative integer.", 400);
    }
    if ((input.sizeBytes ?? 0) > WEB_MAX_TURN_ATTACHMENT_BYTES) {
      throw new WebConsoleError("attachment_too_large", "Attachment exceeds the 200 MiB file limit.", 413);
    }
    const usage = this.store.stagedUploadUsage();
    if (usage.count >= WEB_MAX_STAGED_UPLOADS
      || usage.bytes + this.activeReservedUploadBytes() + (input.sizeBytes ?? 0) > WEB_MAX_STAGED_UPLOAD_BYTES) {
      throw new WebConsoleError("staged_upload_quota", "The staged upload quota is full. Remove an upload or try later.", 429);
    }
    const attachment = this.store.createUpload({
      name,
      contentType,
      kind: contentType.startsWith("image/") ? "image" : "document",
      ...(input.sizeBytes === undefined ? {} : { declaredSize: input.sizeBytes }),
    });
    const web = toWebAttachment(attachment);
    this.emit("attachment.changed", undefined, { attachment: web });
    return web;
  }

  reserveUpload(id: string, length?: number): WebUploadReservation {
    const attachment = this.store.getStoredAttachment(id);
    if (attachment === undefined) throw new WebConsoleError("attachment_not_found", "Attachment not found.", 404);
    if (attachment.status !== "staged" || attachment.uploaded) {
      throw new WebConsoleError("attachment_unavailable", "This attachment is not available for upload.", 409);
    }
    if (this.activeUploads.size >= WEB_MAX_CONCURRENT_UPLOADS || this.activeUploads.has(id)) {
      throw new WebConsoleError("upload_concurrency_limit", "Too many uploads are already in progress.", 429);
    }
    const usage = this.store.stagedUploadUsage();
    if (length !== undefined && length > WEB_MAX_TURN_ATTACHMENT_BYTES) {
      throw new WebConsoleError("attachment_too_large", "Attachment exceeds the 200 MiB file limit.", 413);
    }
    if (length !== undefined && attachment.sizeBytes > 0 && length !== attachment.sizeBytes) {
      throw new WebConsoleError("attachment_size_mismatch", "Upload size does not match the declared file size.", 400);
    }
    const maxBytes = attachment.sizeBytes || (length ?? WEB_MAX_TURN_ATTACHMENT_BYTES);
    const reservationBytes = maxBytes - attachment.sizeBytes;
    const worstCaseBytes = usage.bytes + this.activeReservedUploadBytes() + reservationBytes;
    if (worstCaseBytes > WEB_MAX_STAGED_UPLOAD_BYTES) {
      throw new WebConsoleError("staged_upload_quota", "The staged upload byte quota is full.", 429);
    }
    this.activeUploads.set(id, reservationBytes);
    let released = false;
    return {
      attachment,
      maxBytes,
      release: () => {
        if (released) return;
        released = true;
        this.activeUploads.delete(id);
      },
    };
  }

  completeUpload(id: string, sizeBytes: number): WebAttachment {
    const web = toWebAttachment(this.store.markUploadComplete(id, sizeBytes));
    this.emit("attachment.changed", undefined, { attachment: web });
    return web;
  }

  storedAttachment(id: string): StoredAttachment {
    const attachment = this.store.getStoredAttachment(id);
    if (attachment === undefined) throw new WebConsoleError("attachment_not_found", "Attachment not found.", 404);
    return attachment;
  }

  async removeUpload(id: string): Promise<void> {
    if (this.activeUploads.has(id)) throw new WebConsoleError("upload_active", "This upload is still in progress.", 409);
    await this.store.removeStagedAttachment(id);
    this.emit("attachment.changed", undefined, { attachmentId: id, removed: true });
  }

  updateConsoleAppearance(stored: StoredWebConsoleAppearance): void {
    this.store.writeConsoleAppearance(stored);
    this.emit("console.appearance.changed");
  }

  consoleTimeTracking(): WebConsoleTimeTracking {
    return this.store.consoleTimeTracking();
  }

  changeConsoleTimeTracking(action: WebConsoleTimeAction, confirmed: boolean): WebConsoleTimeTracking {
    return this.store.changeConsoleTimeTracking(action, confirmed);
  }

  recordConsoleTime(activity: WebConsoleTimeActivity): WebConsoleTimeTracking {
    return this.store.recordConsoleTime(activity);
  }

  consoleTimeDevice(request: WebConsoleTimeDeviceRequest): WebConsoleTimeDeviceResponse {
    return this.store.consoleTimeDevice(request);
  }

  consoleTimeReport(query: unknown): WebConsoleTimeReport {
    return this.store.consoleTimeReport(query);
  }

  subscribe(callback: (event: WebEvent) => boolean | void): () => void {
    this.subscribers.add(callback);
    return () => this.subscribers.delete(callback);
  }

  readyEvent(iconVersion?: string): WebEvent {
    return this.createEvent("ready", undefined, { version: WEB_API_VERSION, ...(iconVersion === undefined ? {} : { iconVersion }) });
  }

  /**
   * The id a conversation is known by NOW, following whatever superseded it.
   *
   * Every read resolves redirects on its way through the store; the event
   * stream matches its subscription by string equality against the id events
   * carry, so it has to ask for the same resolution explicitly. An id nothing
   * superseded resolves to itself, so this is safe for any string.
   */
  resolveThreadId(id: string): string {
    return this.store.resolveThreadId(id);
  }

  refreshAgents(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.refreshPromise !== undefined) return this.refreshPromise;
    const controller = new AbortController();
    this.refreshController = controller;
    this.refreshPromise = this.refreshAgentsOnce(controller.signal).finally(() => {
      this.refreshPromise = undefined;
      if (this.refreshController === controller) this.refreshController = undefined;
    });
    return this.refreshPromise;
  }

  /** Whether this service still holds its state lease and is not stopping: read from the lock itself, never cached. */
  leaseHeld(): boolean {
    return !this.stopped && this.lease.held();
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.transcriptions.stop();
    this.pdfExportController?.abort(new WebConsoleError("service_stopping", "The web service is stopping.", 503));
    // The abort has killed its browser; wait for the profile to go too.
    const pdfDrawing = this.pdfDrawing?.catch(() => undefined);
    if (this.discoveryTimer !== undefined) clearInterval(this.discoveryTimer);
    if (this.purgeTimer !== undefined) clearInterval(this.purgeTimer);
    if (this.wakeTimer !== undefined) clearInterval(this.wakeTimer);
    if (this.toolPayloadBackfillTimer !== undefined) clearTimeout(this.toolPayloadBackfillTimer);
    if (this.toolPayloadGcTimer !== undefined) clearTimeout(this.toolPayloadGcTimer);
    if (this.inboxChangedTimer !== undefined) clearTimeout(this.inboxChangedTimer);
    const pendingRefresh = this.refreshPromise;
    const pendingPurge = this.purgePromise;
    this.refreshController?.abort(new Error("Web service is stopping."));
    const askWatches = [...this.askWatches.values()];
    for (const watch of askWatches) watch.controller.abort(new Error("Web service is stopping."));
    for (const [threadId, waiting] of this.awaitingInput) this.clearAwaitingInput(threadId, waiting, false);
    const active = [...this.activeTurns.values()];
    const activeLiveInputs = [...this.activeLiveInputs.entries()];
    const activeNotifications = [...this.activeNotifications.values()];
    const activeHostWakes = [...this.activeHostWakes.values()];
    const trackedIds = new Set(active.map((turn) => turn.turnId));
    for (const turnId of this.store.listActiveTurnIds()) {
      if (!trackedIds.has(turnId)) {
        this.store.recordCancelOrigin(turnId, "service-shutdown");
        this.store.interruptTurn(turnId);
      }
    }
    for (const turn of active) {
      this.store.recordCancelOrigin(turn.turnId, "service-shutdown");
      this.store.interruptTurn(turn.turnId);
      turn.controller.abort(new WebTurnCancellation("shutdown", "Web service is stopping."));
    }
    for (const [id, input] of activeLiveInputs) {
      // Dispatch has already crossed the durable marker boundary. Seal it as
      // uncertain before abort so a crash at any later shutdown cut-point can
      // never recover it into the automatic next-turn queue.
      this.store.markLiveInputUncertain(id);
      input.controller.abort(new WebTurnCancellation("shutdown", "Web service is stopping."));
    }
    await Promise.allSettled(active.map((turn) => turn.completion));
    await Promise.allSettled(activeLiveInputs.map(([, input]) => input.completion));
    await Promise.allSettled(activeHostWakes);
    await Promise.allSettled(activeNotifications);
    await Promise.allSettled(askWatches.map((watch) => watch.promise));
    await this.pushDispatcher.stopAndDrain(5_000);
    await pdfDrawing;
    if (pendingRefresh !== undefined) await pendingRefresh.catch(() => undefined);
    if (pendingPurge !== undefined) await pendingPurge.catch(() => undefined);
    await Promise.allSettled(this.settingsReconciles.values());
    this.subscribers.clear();
    this.store.close();
    await this.lease.release();
  }

  private async runTurn(
    started: StoredTurnExecution,
    client: OperatorClient,
    controller: AbortController,
    operatorText: string,
    hostWakeDeliveryKey?: string,
    onAdmitted?: () => void,
    nonOwner = false,
    ownerText?: string,
    hostWakeAttempt?: string,
    onRefusedBeforeDispatch?: () => void,
    browser?: BrowserDispatch,
    entry?: AgentEntry,
  ): Promise<void> {
    const coalescer = new StreamFrameCoalescer(
      async (frames) => {
        const write = this.store.applyStreamFrames(started.turnId, frames);
        this.emitMessageWrite(started.thread.id, write);
        for (const message of write.recoveredSteers ?? []) {
          this.emit("message.changed", started.thread.id, { messageId: message.id, updatedAt: message.updatedAt });
        }
        if (write.recoveredSteers?.length) this.emitStoredThread(started.thread.id, ["threads.changed"]);
        return write.serializedBytes ?? 0;
      },
      (error) => controller.abort(error),
    );
    let dispatch: UploadDispatch | undefined;
    let releaseAttachmentBudget: (() => void) | undefined;
    let operatorTurnFailure: unknown;
    let operatorTurnRejected = false;
    try {
      assertTurnTextWithinLimit(operatorText);
      const attachmentBytes = started.attachments.reduce((total, attachment) => total + attachment.sizeBytes, 0);
      if (this.needsStream(started.attachments)) {
        const { sourceId, id: threadId } = started.thread;
        const instance = this.uploadInstance(sourceId);
        const generation = this.clientConnectionGeneration.get(client);
        if (!instance || !generation || nonOwner || !("userMessageId" in started) || this.uploadDispatch) throw new Error("Cannot transfer files.");
        const scope = { sourceId, threadId, instance, turnId: started.turnId, userMessageId: started.userMessageId };
        dispatch = this.uploadDispatch = new UploadDispatch(scope, started.attachments, this.store,
          () => !this.stopped && !controller.signal.aborted && this.activeTurns.get(threadId)?.turnId === scope.turnId
            && this.connections.get(sourceId)?.generation === generation && this.uploadInstance(sourceId) === instance
            && this.store.activeTurn(threadId)?.id === scope.turnId && this.store.isOwnerConsoleTurn(threadId, scope.turnId, scope.userMessageId),
          () => { if (this.uploadDispatch === dispatch) this.uploadDispatch = undefined; }, controller);
      }
      releaseAttachmentBudget = await this.attachmentTurnBudget.acquire(dispatch ? 0 : attachmentBytes, controller.signal);
      const reads = dispatch ? [] : started.attachments.map(async (attachment) => this.toAgentAttachment(attachment));
      const preparation = Promise.all(reads);
      // A refused dispatch can finish before a filesystem read. Keep its
      // weighted budget reserved until those reads have actually settled.
      const attachments = await (browser ? browser.wait(preparation).catch(error => {
        const release = releaseAttachmentBudget;
        releaseAttachmentBudget = undefined;
        void Promise.allSettled(reads).then(() => release?.());
        throw error;
      }) : preparation);
      if (browser && (!browser.live || !this.currentBrowserFence(browser.fence)
        || this.activeTurns.get(started.thread.id)?.browser !== browser || hostWakeDeliveryKey !== undefined || nonOwner
        || this.clientConnectionGeneration.get(client) !== browser.fence.generation)) throw dispatchUnavailable(browser.fence);
      const agent = this.store.getAgent(started.thread.sourceId);
      // Queued selections retain intent, but capability can disappear while waiting.
      const context1M = agent !== undefined && this.supportsContext1M(started.thread.sourceId, agent, started.thread.runState.model)
        ? started.thread.runState.context1M : undefined;
      const modelMetadata = {
        ...(started.thread.runState.model === undefined ? {} : { model: started.thread.runState.model }),
        ...(started.thread.runState.effort === undefined ? {} : { effort: started.thread.runState.effort }),
        ...(context1M === undefined ? {} : { context1M }),
      };
      // A host wake (process-job completion) runs an ordinary live turn
      // on an ordinary conversation, so it carries the same turn-bound console
      // capability as a typed turn: an agent reacting to finished background work
      // is exactly when filing or moving the conversation is useful. Cron and
      // webhook channels stay excluded here and in `assertConsoleToolTurn`.
      const consoleTools = started.thread.trigger === undefined;
      if (consoleTools) this.consoleToolTurns.add(started.turnId);
      if (consoleTools && !nonOwner && hostWakeDeliveryKey === undefined
        && ownerText !== undefined && "userMessageId" in started) {
        this.agentLogoTurns.add(started.turnId);
      }
      if (hostWakeDeliveryKey !== undefined) {
        // Attachment preparation yields: re-check the exact wake claim and
        // connection immediately before dispatch, not just before launchTurn.
        const connection = this.connections.get(started.thread.sourceId);
        const restart = this.store.activeRestartOperation(started.thread.sourceId);
        if (this.stopped || connection === undefined
          || connection.generation !== this.clientConnectionGeneration.get(client)
          || (restart !== undefined && restart.generation === connection.processGeneration)
          || (hostWakeAttempt !== undefined && !connection.info.supportsProcessJobWakeAdmission)
          || !this.store.ownsProcessJobWake(hostWakeDeliveryKey, hostWakeAttempt)) {
          onRefusedBeforeDispatch?.();
          throw new WebConsoleError("process_job_wake_superseded", "The wake's dispatch ownership changed.", 409);
        }
      }
      dispatch?.check();
      if (browser) this.browserDispatch({ sourceId: started.thread.sourceId, threadId: started.thread.id, turnId: started.turnId });
      // Eligibility can lapse while attachments load: the turn then runs unarmed.
      const armed = entry !== undefined && !entry.closed && hostWakeDeliveryKey === undefined && !nonOwner
        && ownerText !== undefined && "userMessageId" in started && started.thread.trigger === undefined
        && this.activeTurns.get(started.thread.id)?.entry === entry && this.clientConnectionGeneration.get(client) === entry.fence.generation
        && this.currentEntryFence(entry.fence);
      if (entry && !armed) entry.close();
      const interruptionContext = this.store.markTurnDispatchStarted(started.turnId, this.clientProcessGeneration.get(client),
        !nonOwner && hostWakeDeliveryKey === undefined && "userMessageId" in started);
      if (interruptionContext) operatorText += `\n\n${interruptionContext}`;
      let response;
      try {
        const operation = client.turn({
        ...(dispatch ? { upload: { grant: dispatch.grant, instance: dispatch.scope.instance } } : {}),
        ...(browser ? { browserIntent: browser.send() } : {}),
        ...(armed ? { agentEntry: entry.send() } : {}),
        conversationId: started.conversationId,
        text: operatorText,
        attachments,
        signal: controller.signal,
        metadata: {
          web: {
            threadId: started.thread.id,
            turnId: started.turnId,
            // Persisted inbound message identity, independent of run/HTTP attempt.
            ...(!nonOwner && hostWakeDeliveryKey === undefined && ownerText !== undefined && "userMessageId" in started
              ? { userMessageId: started.userMessageId } : {}),
            // Host-only unprefixed owner text for memory; the dispatched text
            // still includes project context, tags and conversation markers.
            ...(!nonOwner && hostWakeDeliveryKey === undefined && ownerText !== undefined ? { ownerText } : {}),
            ...modelMetadata,
            ...(consoleTools ? { consoleProjects: { schema: 1, ...(started.thread.parentThreadId ? { child: true } : {}) } } : {}),
            ...(this.agentLogoTurns.has(started.turnId) ? { agentLogo: { schema: 1 } } : {}),
            // A hint, never authorization. The private owner checks the dispatch separately.
            ...(browser?.fence.mode ? { sharedBrowser: { schema: 2, mode: browser.fence.mode } } : {}),
            ...(browser?.fence.computer ? { computerUse: { schema: 1 } } : {}),
            // A hint, never authorization. Matches the envelope's bits exactly.
            ...(armed ? { agentEntry: entry.hint() } : {}),
            ...(!nonOwner && hostWakeDeliveryKey === undefined && this.store.canApplyAgentTitle(started.thread.id)
              ? { conversationTitle: { schema: 1, writable: true } }
              : {}),
          },
          tui: modelMetadata,
        },
        ...(hostWakeDeliveryKey === undefined ? {} : { processJobWakeDeliveryKey: hostWakeDeliveryKey }),
        ...(hostWakeAttempt === undefined ? {} : { processJobWakeAttempt: hostWakeAttempt }),
        onFrame: (frame) => {
          if (browser && (!browser.bound || !browser.live)) return;
          this.observeAskUserFrame(started.thread.id, started.turnId, frame);
          if (!nonOwner) this.observeConversationTitleFrame(started.thread.id, started.turnId, frame);
          coalescer.push(frame);
        },
        ...(onAdmitted === undefined || browser ? {} : { onAdmitted }),
        });
        response = await (browser ? browser.wait(operation) : operation);
        if (dispatch && !dispatch.completed) throw new Error("The agent did not receive the files.");
        if (browser && !browser.bound) throw dispatchUnavailable(browser.fence);
      } catch (error) {
        operatorTurnRejected = true;
        operatorTurnFailure = error;
        throw error;
      }
      await coalescer.flush();
      if (browser && !browser.bound) throw dispatchUnavailable(browser.fence);
      const replyProcessGeneration = this.clientProcessGeneration.get(client);
      const detail = this.store.completeTurn(
        started.turnId,
        response.finalText,
        response.metadata,
        response.parts,
        {
          ...(hostWakeDeliveryKey === undefined ? {} : { hostWakeDeliveryKey }),
          ...(replyProcessGeneration === undefined ? {} : { replyProcessGeneration }),
        },
      );
      this.emitMessageWrite(started.thread.id, detail.write);
      this.emit("turn.changed", started.thread.id, { turn: detail.thread.runState });
      this.emitThread("thread.changed", { thread: detail.thread });
      this.emitThread("threads.changed", { thread: detail.thread });
      this.refreshMemberProject(detail.thread);
      if (started.thread.projectId !== null && started.thread.projectId !== detail.thread.projectId) this.refreshProject(started.thread.projectId);
      this.announcePushEvent(`turn:${started.turnId}:terminal`);
      // Detached: the turn is already finished and reported, and keeping a copy
      // must neither delay nor fail it. The agent is still connected here, which
      // is when a fetch is most likely to succeed.
      void this.persistReplyImages(started.thread.id, detail.messages);
    } catch (error) {
      const reason = controller.signal.reason;
      let failure = browser && !browser.bound
        ? reason instanceof WebConsoleError && reason.code === "browser_session_ended" ? reason : dispatchUnavailable(browser.fence)
        : error;
      try {
        await coalescer.flush();
      } catch (flushError) {
        failure = flushError;
      }
      const explicitCancellation = this.store.turnCancelOrigin(started.turnId) !== undefined
        || isChannelUserCancelReason(controller.signal.reason)
        || controller.signal.reason instanceof WebTurnCancellation;
      const cancelled = explicitCancellation || (error as { cancelled?: unknown }).cancelled === true;
      const code = browser && explicitCancellation ? "cancelled" : errorCode(failure);
      const transportCode = operatorTurnRejected ? errorCode(operatorTurnFailure) : undefined;
      // An agent error *frame* is a completed transport exchange, even if its
      // provider error says "terminated" or carries an unreachable-looking code.
      // Only the operator request/stream can supply this durable classification.
      const connectionLost = !cancelled && operatorTurnRejected && failure === operatorTurnFailure
        && !(operatorTurnFailure instanceof OperatorTurnFrameError)
        && (transportCode === "agent_unreachable" || transportCode === "incomplete_operator_stream"
          || (operatorTurnFailure instanceof Error && !(operatorTurnFailure instanceof WebConsoleError)
            && (transportCode === "ECONNRESET" || transportCode === "EPIPE" || transportCode === "UND_ERR_SOCKET"
              || /\bterminated\b|socket closed|other side closed/iu.test(operatorTurnFailure.message))));
      const pendingRestart = this.store.activeRestartOperation(started.thread.sourceId);
      // The pending marker was committed before POST. The shutdown frame can
      // therefore arrive before the response's 202 is parsed (N3); an actual
      // user cancel or diagnosed provider failure keeps its own classification.
      const restartSevered = !explicitCancellation
        && pendingRestart !== undefined
        && pendingRestart.generation === this.clientProcessGeneration.get(client)
        && (this.options.clock ?? (() => new Date()))().getTime() <= new Date(pendingRestart.deadline).getTime()
        && (code === undefined || code === "cancelled" || connectionLost);
      const detail = restartSevered
        ? this.store.interruptTurnForRestart(started.turnId)
        : this.store.failTurn(started.turnId, {
            message: cancelled ? "Turn cancelled." : this.safeTurnFailureMessage(failure),
            ...(connectionLost ? { code: "agent_connection_lost" } : code === undefined ? {} : { code }),
            cancelled,
          });
      this.emitMessageWrite(started.thread.id, detail.write);
      this.emit("turn.changed", started.thread.id, { turn: detail.thread.runState });
      this.emitThread("thread.changed", { thread: detail.thread });
      this.emitThread("threads.changed", { thread: detail.thread });
      this.refreshMemberProject(detail.thread);
      if (started.thread.projectId !== null && started.thread.projectId !== detail.thread.projectId) this.refreshProject(started.thread.projectId);
      this.announcePushEvent(`turn:${started.turnId}:terminal`);
    } finally {
      this.consoleToolTurns.delete(started.turnId);
      this.agentLogoTurns.delete(started.turnId);
      browser?.close();
      entry?.close();
      // The terminal summary above already removes the projection (by run id
      // and status). Drop the timer and any in-flight discovery here as well.
      this.retireTurnAsk(started.thread.id, started.turnId, false);
      dispatch?.close();
      releaseAttachmentBudget?.();
      coalescer.close();
    }
  }

  /**
   * Keep turn failures informative without leaking credentials. Reviewed
   * web-originated `WebConsoleError` text is preserved; an
   * `OperatorTurnFrameError` carries agent-frame text and is untrusted input,
   * so it runs through the same known-secret redactor as the diagnostic logs,
   * bounded for storage — as does anything else.
   */
  private safeTurnFailureMessage(failure: unknown): string {
    if (failure instanceof WebConsoleError && !(failure instanceof OperatorTurnFrameError)) {
      return failure.message;
    }
    return redactWebSecretText(errorMessage(failure), this.knownSecrets).slice(0, 1_000);
  }

  /**
   * A launch nobody awaits. A settlement failure is logged rather than left
   * as an unhandled rejection, which Node's default handling turns into a
   * process exit; a throwing logger cannot re-detach it.
   */
  private detachTurn(threadId: string, completion: Promise<void>): void {
    completion.catch((error: unknown) => {
      try {
        this.options.logger?.error?.("Turn settlement failed.", { threadId, errorCode: errorCode(error) ?? "unknown" });
      } catch {
        // Nothing left to report to.
      }
    });
  }

  private launchTurn(
    started: StoredTurnExecution,
    client: OperatorClient,
    operatorText: string,
    hostWakeDeliveryKey?: string,
    hostTurn?: "scheduled" | "branch",
    hostWakeAttempt?: string,
    fence?: BrowserFence,
    entryFence?: AgentEntryFence,
  ): { readonly completion: Promise<void>; readonly admitted: Promise<boolean>; readonly refusedBeforeDispatch: () => boolean } {
    const nonOwner = hostTurn !== undefined || hostWakeDeliveryKey !== undefined || !("userMessageId" in started);
    const rawOwnerText = operatorText;
    operatorText = withProjectContext(operatorText, this.projectContextForThread(started.thread.id), this.store.conversationMarkersForTurn(started.turnId), started.branchHeader);
    const ownerText = nonOwner ? undefined : operatorText === rawOwnerText ? rawOwnerText : neutraliseProjectContext(rawOwnerText);
    const threadId = started.thread.id;
    const controller = new AbortController();
    const browser = fence ? new BrowserDispatch(fence, started.turnId,
      "userMessageId" in started ? started.userMessageId : "", controller, this.browserRelay) : undefined;
    const entry = entryFence && entryFence.threadId === threadId && "userMessageId" in started && hostWakeDeliveryKey === undefined && !nonOwner
      ? new AgentEntry(entryFence, started.turnId, started.userMessageId, () => { this.emitAgentAccess(threadId); }, () => ++this.agentAccessRevision, this.browserRelay)
      : undefined;
    let resolveAdmitted!: (admitted: boolean) => void;
    const admitted = new Promise<boolean>((resolve) => { resolveAdmitted = resolve; });
    let refusedBeforeDispatch = false;
    const completion = this.runTurn(
      started,
      client,
      controller,
      operatorText,
      hostWakeDeliveryKey,
      () => {
        resolveAdmitted(true);
        if (hostTurn === "branch" && !this.stopped) {
          this.store.markBranchAdmitted(started.turnId);
          this.emitStoredThread(threadId, ["thread.changed", "threads.changed"]);
        }
      },
      nonOwner,
      ownerText,
      hostWakeAttempt,
      () => { refusedBeforeDispatch = true; },
      browser,
      entry,
    ).finally(() => {
      // Inert once admission already resolved; the turn settled without the
      // operator ever returning a stream when it did not.
      resolveAdmitted(false);
      const active = this.activeTurns.get(threadId);
      if (active?.turnId === started.turnId) this.activeTurns.delete(threadId);
      // Never bound a blocked tool call while its turn is running. Once that
      // turn settles, a missing HTTP receipt gets one final grace window.
      for (const input of this.activeLiveInputs.values()) {
        if (input.threadId !== threadId || input.turnId !== started.turnId || input.controller.signal.aborted) continue;
        input.graceTimer = setTimeout(() => {
          input.graceTimer = undefined;
          input.controller.abort(new Error("Settled turn's live-input receipt did not arrive."));
        }, SETTLED_TURN_LIVE_INPUT_GRACE_MS);
        input.graceTimer.unref();
      }
      if (hostTurn === "scheduled") {
        try {
          if (this.store.finishWake(started.turnId) !== null) this.emitWakeThread(threadId);
        } catch (error) {
          this.options.logger?.error?.("Scheduled wake-up outcome could not be settled.", {
            threadId, errorCode: errorCode(error) ?? "unknown",
          });
        }
      }
      this.dispatchBranchOperations();
      if (!this.stopped && !this.hostWakeReservations.has(threadId)) {
        void this.drainQueuedLiveInputs(threadId);
        this.dispatchWake(threadId);
      }
    });
    this.activeTurns.set(threadId, {
      ...(browser ? { browser } : {}),
      ...(entry ? { entry } : {}),
      turnId: started.turnId,
      controller,
      client,
      completion,
      admitted,
      resolveAdmitted,
    });
    return { completion, admitted, refusedBeforeDispatch: () => refusedBeforeDispatch };
  }

  private submissionReceipt(submission: StoredWebSubmission): WebSubmissionReceipt {
    const message = submission.messageId === undefined ? undefined : this.store.getMessage(submission.messageId);
    const thread = this.store.getThread(submission.threadId);
    return {
      submissionId: submission.submissionId,
      threadId: submission.threadId,
      outcome: submission.outcome,
      ...(submission.reason === undefined ? {} : { reason: submission.reason }),
      ...(submission.messageId === undefined ? {} : { messageId: submission.messageId }),
      ...(submission.turnId === undefined ? {} : { turnId: submission.turnId }),
      ...(message === undefined ? {} : { message }),
      ...(submission.turnId === undefined || thread?.runState.id !== submission.turnId
        ? {}
        : { turn: thread.runState }),
      ...(submission.outcome !== "live-input"
        ? {}
        : message?.liveInputStatus === "queued"
          ? { disposition: "queued" }
          : message?.liveInputStatus === "pending"
            ? { disposition: "pending" }
            : {}),
    };
  }

  private async dispatchTargetedSubmission(submission: StoredWebSubmission, active: ActiveTurn): Promise<void> {
    if (submission.inputId === undefined || submission.messageId === undefined || submission.turnId === undefined) return;
    await active.admitted;
    // Started access closes steering for the rest of the turn, also when it started meanwhile.
    if (active.browser || active.entry?.started || this.activeTurns.get(submission.threadId) !== active
      || this.store.activeTurn(submission.threadId)?.id !== submission.turnId) {
      const queued = this.store.queueLiveInput(submission.inputId, "closed_before_dispatch");
      if (queued !== undefined) {
        this.emit("message.changed", submission.threadId, { messageId: queued.id, updatedAt: queued.updatedAt });
        void this.drainQueuedLiveInputs(submission.threadId);
      }
      return;
    }
    const input = this.store.storedLiveInput(submission.inputId);
    if (input === undefined) return;
    // Composed size is tested before the dispatch marker moves: an oversized
    // project prefix must queue a normal follow-up, never truncate.
    if (this.withProjectPrefix(submission.threadId, input.text).length > AGENT_LIVE_INPUT_MAX_CHARACTERS) {
      const queued = this.store.queueLiveInput(submission.inputId, "operator_too_large");
      if (queued !== undefined) {
        this.emit("message.changed", submission.threadId, { messageId: queued.id, updatedAt: queued.updatedAt });
        void this.drainQueuedLiveInputs(submission.threadId);
      }
      return;
    }
    if (!this.store.markLiveInputDispatchStarted(submission.inputId, submission.turnId)) return;
    this.startTargetedLiveInput(submission.inputId, submission.threadId, active, {
      conversationId: `web:${submission.threadId}`,
      id: submission.inputId,
      text: input.text,
      receivedAt: input.createdAt,
      targetTurnId: submission.turnId,
    });
  }

  private startTargetedLiveInput(
    id: string,
    threadId: string,
    active: ActiveTurn,
    input: Omit<Parameters<OperatorClient["liveInput"]>[0], "signal">,
  ): void {
    const controller = new AbortController();
    const completion = this.deliverLiveInput(id, threadId, active.client, controller, input).finally(() => {
      const tracked = this.activeLiveInputs.get(id);
      if (tracked?.graceTimer !== undefined) clearTimeout(tracked.graceTimer);
      this.activeLiveInputs.delete(id);
    });
    this.activeLiveInputs.set(id, { threadId, turnId: active.turnId, controller, completion, graceTimer: undefined });
  }

  private async deliverLiveInput(
    id: string,
    threadId: string,
    client: OperatorClient,
    controller: AbortController,
    input: Omit<Parameters<OperatorClient["liveInput"]>[0], "signal">,
  ): Promise<void> {
    let queued = false;
    let changedMessage: ReturnType<WebStore["markLiveInputApplied"]>;
    const messageId = this.store.storedLiveInput(id)?.messageId;
    try {
      // The stored text stays unprefixed; the prefix is resolved anew here, at
      // dispatch, so a context edited while the input waited still applies.
      const dispatchedText = this.withProjectPrefix(threadId, input.text);
      const result = await client.liveInput({
        ...input,
        text: dispatchedText,
        ownerText: dispatchedText === input.text ? input.text : neutraliseProjectContext(input.text),
        signal: controller.signal,
      });
      if (result.status === "applied") {
        changedMessage = this.store.markLiveInputApplied(id);
      } else if (result.status === "discarded") {
        changedMessage = this.store.cancelLiveInput(id);
      } else if (result.status === "requeue") {
        changedMessage = this.store.queueLiveInput(id, `mailbox_${result.reason}`);
        queued = changedMessage !== undefined;
      } else if (result.status === "unavailable") {
        changedMessage = this.store.queueLiveInput(id, `operator_${result.reason}`);
        queued = changedMessage !== undefined;
      } else {
        changedMessage = this.store.markLiveInputUncertain(id);
      }
    } catch (error) {
      changedMessage = this.store.markLiveInputUncertain(id);
      if (changedMessage !== undefined && !controller.signal.aborted) {
        this.options.logger?.debug?.("Web live-input delivery outcome is uncertain; automatic fallback is suppressed.", {
          threadId,
          error: errorMessage(error),
        });
      }
    }
    if (changedMessage !== undefined) {
      this.emit("message.changed", threadId, {
        messageId: changedMessage.id,
        updatedAt: changedMessage.updatedAt,
      });
    }
    if (changedMessage !== undefined) this.emitStoredThread(threadId, ["threads.changed"]);
    // Steered, discarded or uncertain: never its own turn, so no eligibility kept.
    if (!queued && messageId !== undefined) this.queuedEntries.delete(messageId);
    if (queued && !this.stopped) await this.drainQueuedLiveInputs(threadId);
  }

  private async drainQueuedLiveInputs(threadId: string): Promise<void> {
    if (this.stopped
      || this.activeTurns.has(threadId)
      || this.activeCompactions.has(threadId)
      || this.hostWakeReservations.has(threadId)
      || this.drainingLiveInputThreads.has(threadId)) return;
    this.drainingLiveInputThreads.add(threadId);
    try {
      for (;;) {
        const thread = this.store.getThread(threadId);
        if (thread === undefined || thread.archivedAt !== null || !thread.canSend) return;
        const connection = this.connections.get(thread.sourceId);
        if (connection === undefined) return;
        const started = this.store.promoteNextQueuedLiveInput(threadId);
        if (started === undefined) return;
        const fence = this.queuedBrowsers.get(started.userMessageId);
        this.queuedBrowsers.delete(started.userMessageId);
        const queuedEntry = this.queuedEntries.get(started.userMessageId);
        this.queuedEntries.delete(started.userMessageId);
        // Neutral only: a stale eligibility runs the message without it.
        const entryFence = queuedEntry && queuedEntry.threadId === threadId && this.currentEntryFence(queuedEntry) ? queuedEntry : undefined;
        // The durable column records what was chosen; only this process's
        // fence can still dispatch it. A lost or stale fence refuses visibly.
        if (started.browserMode !== fence?.mode || (started.computerUse === true) !== (fence?.computer === true)
          || (fence && (fence.threadId !== threadId || !this.currentBrowserFence(fence)))) {
          this.failTurnBeforeDispatch(threadId, started.turnId, undefined, started.computerUse === true, started.browserMode !== undefined);
          continue;
        }
        // Resolved anew: the queued text was stored unprefixed, and the
        // membership or context may have changed while it waited.
        const operatorText = withProjectContext(started.text, this.projectContextForThread(threadId), this.store.conversationMarkersForTurn(started.turnId), started.branchHeader);
        if (operatorText.length > WEB_MAX_TURN_TEXT_CHARACTERS) {
          // Never dispatch an over-limit turn, and never throw into the void
          // drain: the promoted turn settles on the launch-failure path, which
          // consumes this head so the next queued input still drains.
          this.failTurnBeforeDispatch(threadId, started.turnId, operatorText.length);
          continue;
        }
        this.detachTurn(started.thread.id, this.launchTurn(started, connection.client, started.text, undefined, undefined, undefined, fence, entryFence).completion);
        // BOTH rows. `promoteNextQueuedLiveInput` rewrites the queued operator
        // message (its live-input status becomes "applied") as well as opening
        // the assistant row, and a console that heard only about the second was
        // left showing a steer that still reads "queued".
        this.emit("message.changed", threadId, {
          messageId: started.userMessageId,
          updatedAt: started.thread.updatedAt,
        });
        this.emit("message.changed", threadId, {
          messageId: started.assistantMessageId,
          updatedAt: started.thread.updatedAt,
        });
        this.emit("turn.changed", threadId, { turn: started.thread.runState });
        this.emitThread("threads.changed", { thread: started.thread });
        this.refreshMemberProject(started.thread);
        return;
      }
    } finally {
      this.drainingLiveInputThreads.delete(threadId);
      this.dispatchWake(threadId);
    }
  }

  /**
   * Settle a promoted turn that can never be dispatched, on the same path a
   * launch failure takes: no operator call, no active turn, a visible failed
   * turn naming the bound that stopped it.
   */
  private failTurnBeforeDispatch(threadId: string, turnId: string, composedLength?: number, computer = false, browser = false): void {
    const detail = this.store.failTurn(turnId, composedLength === undefined ? computer ? {
      // Chosen together, either half may be the one that changed: name both.
      message: browser
        ? "The browser connection, the agent or its desktop control changed while this message was queued. Check the connection and Use Computer, then send again."
        : "The agent or its desktop control changed while this message was queued. Check Use Computer and send again.",
      code: "computer_use_changed",
    } : {
      message: "The browser connection changed while this message was queued. Check the connection and send again.",
      code: "browser_generation_changed",
    } : {
      message: `The message is too large to send with this project's context `
        + `(${String(composedLength)} of at most ${String(WEB_MAX_TURN_TEXT_CHARACTERS)} characters).`,
      code: "operator_too_large",
    });
    this.emitMessageWrite(threadId, detail.write);
    this.emit("turn.changed", threadId, { turn: detail.thread.runState });
    this.emitThread("thread.changed", { thread: detail.thread });
    this.emitThread("threads.changed", { thread: detail.thread });
    this.refreshMemberProject(detail.thread);
    this.announcePushEvent(`turn:${turnId}:terminal`);
  }

  private readonly processJobWakeWorkers = new Map<string, AbortController>();

  private async deliverProcessJobWake(
    input: DeliverWebProcessJobNotificationInput & { readonly wakePrompt: string },
  ): Promise<HostWakeReceipt> {
    const workerKey = `${input.sourceId}\0${input.deliveryKey}`;
    const attemptToken = input.wakeRecovery?.token;
    const activeKey = `${workerKey}\0${attemptToken ?? "legacy"}`;
    const existing = this.activeHostWakes.get(activeKey);
    if (existing !== undefined) return await existing;

    const reservation = this.store.reserveProcessJobWake({
      sourceId: input.sourceId,
      threadId: input.threadId,
      jobId: input.processJob.jobId,
      deliveryKey: input.deliveryKey,
      ...(input.wakeRecovery === undefined ? {} : { wakeRecovery: input.wakeRecovery }),
    });
    if (reservation.kind === "completed") {
      return { delivered: true, disposition: reservation.disposition };
    }
    if (reservation.kind === "uncertain") {
      return {
        delivered: false,
        code: "process_job_wake_ambiguous",
        retryable: false,
        ambiguous: true,
      };
    }

    this.processJobWakeWorkers.get(workerKey)?.abort();
    const worker = new AbortController();
    this.processJobWakeWorkers.set(workerKey, worker);
    const ambiguous: HostWakeReceipt = { delivered: false, code: "process_job_wake_ambiguous", retryable: false, ambiguous: true };
    const ownsClaim = (): boolean => !worker.signal.aborted && this.store.ownsProcessJobWake(input.deliveryKey, attemptToken);
    const abandonUndispatched = (): HostWakeReceipt => {
      try {
        if (ownsClaim() && this.store.abandonProcessJobWake({ sourceId: input.sourceId,
          jobId: input.processJob.jobId, deliveryKey: input.deliveryKey,
          ...(attemptToken === undefined ? {} : { attemptToken }) })) {
          return { delivered: false, code: "destination_channel_unavailable", retryable: true };
        }
      } catch { /* A failed exact release preserves ambiguity, never retry authority. */ }
      return ambiguous;
    };
    const stoppingConnection = (connection: AgentConnection): boolean => {
      const restart = this.store.activeRestartOperation(input.sourceId);
      return restart !== undefined && restart.generation === connection.processGeneration;
    };
    const cancelled = new Promise<HostWakeReceipt>((resolve) => worker.signal.addEventListener("abort", () => resolve(ambiguous), { once: true }));
    this.retainHostWakeReservation(input.threadId);
    const previous = this.hostWakeTails.get(input.threadId) ?? Promise.resolve();
    const work = previous.catch(() => undefined).then(async (): Promise<HostWakeReceipt> => {
      if (!ownsClaim()) return ambiguous;
      const connection = this.connections.get(input.sourceId);
      if (connection === undefined) {
        this.store.abandonProcessJobWake({
          sourceId: input.sourceId,
          jobId: input.processJob.jobId,
          deliveryKey: input.deliveryKey,
          ...(attemptToken === undefined ? {} : { attemptToken }),
        });
        return { delivered: false, code: "destination_channel_unavailable", retryable: true };
      }
      if (stoppingConnection(connection) || (attemptToken !== undefined && !connection.info.supportsProcessJobWakeAdmission)) return abandonUndispatched();
      const active = this.activeTurns.get(input.threadId);
      // The wake text is steered operator-facing with the member prefix; an
      // oversized composition skips steering and falls through to the normal
      // follow-up below instead of truncating.
      const steeredText = this.withProjectPrefix(input.threadId, input.wakePrompt);
      // Even before activation, a wake must not be able to direct a signed-in
      // browser. Let it run as an unarmed follow-up after the owner turn.
      if (active !== undefined && !active.browser && active.entry?.fence.chrome === undefined && connection.info.supportsLiveInput
        && this.clientConnectionGeneration.get(active.client) === connection.generation
        && steeredText.length <= AGENT_LIVE_INPUT_MAX_CHARACTERS) {
        try {
          this.store.associateProcessJobWakeTurn(input.deliveryKey, active.turnId, true, attemptToken);
          const settlement = await active.client.liveInput({
            conversationId: `web:${input.threadId}`,
            id: input.deliveryKey,
            text: steeredText,
            receivedAt: new Date().toISOString(),
            deliveryKey: input.deliveryKey,
            ...(attemptToken === undefined ? {} : { processJobWakeAttempt: attemptToken }),
            signal: AbortSignal.any([worker.signal, AbortSignal.timeout(10 * 60 * 1_000)]),
          });
          if (!ownsClaim()) return ambiguous;
          if (settlement.status === "applied") {
            const message = this.store.completeProcessJobWake({
              sourceId: input.sourceId,
              jobId: input.processJob.jobId,
              deliveryKey: input.deliveryKey,
              ...(attemptToken === undefined ? {} : { attemptToken }),
              disposition: "steered",
              turnId: active.turnId,
            });
            if (message !== undefined) {
              this.emit("message.changed", input.threadId, { messageId: message.id, updatedAt: message.updatedAt });
            }
            return { delivered: true, disposition: "steered" };
          }
          if (settlement.status !== "requeue" && settlement.status !== "unavailable") {
            this.store.releaseProcessJobWakeTurn(input.deliveryKey, active.turnId, attemptToken);
            return {
              delivered: false,
              code: "process_job_wake_ambiguous",
              retryable: false,
              ambiguous: true,
            };
          }
          this.store.associateProcessJobWakeTurn(input.deliveryKey, active.turnId, false, attemptToken);
        } catch (error) {
          // Receipt uncertainty forbids replay, but is not authority to silence
          // the ordinary answer from the active turn indefinitely.
          this.store.releaseProcessJobWakeTurn(input.deliveryKey, active.turnId, attemptToken);
          this.options.logger?.warn?.("Web process-job steering outcome is unknown; automatic fallback is suppressed.", {
            threadId: input.threadId,
            error: errorMessage(error),
          });
          return {
            delivered: false,
            code: "process_job_wake_ambiguous",
            retryable: false,
            ambiguous: true,
          };
        }
      }

      if (active !== undefined) {
        try {
          if (!await Promise.race([active.completion.then(() => true), cancelled.then(() => false)])) return ambiguous;
        } catch {
          // No live-input request was sent, or the active run explicitly said
          // requeue/unavailable before this wait. This wake therefore has not
          // crossed an operator boundary and is safe to release only when the
          // store proves that it deleted the exact accepted reservation.
          let abandoned = false;
          try {
            abandoned = this.store.abandonProcessJobWake({
              sourceId: input.sourceId,
              jobId: input.processJob.jobId,
              deliveryKey: input.deliveryKey,
              ...(attemptToken === undefined ? {} : { attemptToken }),
            });
          } catch {
            // The accepted claim may remain. Preserve ambiguity and no-replay.
          }
          if (!abandoned) {
            return {
              delivered: false,
              code: "process_job_wake_ambiguous",
              retryable: false,
              ambiguous: true,
            };
          }
          return {
            delivered: false,
            code: "process_job_wake_failed",
            retryable: false,
          };
        }
      }
      // Like an active turn, an in-flight manual compaction is waited out; the
      // wake's reservation keeps any new compaction from starting meanwhile.
      if (!await Promise.race([Promise.resolve(this.activeCompactions.get(input.threadId)).then(() => true),
        cancelled.then(() => false)])) return ambiguous;
      if (!ownsClaim()) return ambiguous;
      if (this.stopped) {
        this.store.abandonProcessJobWake({
          sourceId: input.sourceId,
          jobId: input.processJob.jobId,
          deliveryKey: input.deliveryKey,
          ...(attemptToken === undefined ? {} : { attemptToken }),
        });
        return { delivered: false, code: "destination_channel_unavailable", retryable: true };
      }
      const refreshedConnection = this.connections.get(input.sourceId);
      if (refreshedConnection === undefined) {
        this.store.abandonProcessJobWake({
          sourceId: input.sourceId,
          jobId: input.processJob.jobId,
          deliveryKey: input.deliveryKey,
          ...(attemptToken === undefined ? {} : { attemptToken }),
        });
        return { delivered: false, code: "destination_channel_unavailable", retryable: true };
      }
      if (refreshedConnection.generation !== connection.generation
        || stoppingConnection(refreshedConnection)
        || (attemptToken !== undefined && !refreshedConnection.info.supportsProcessJobWakeAdmission)) {
        this.store.abandonProcessJobWake({ sourceId: input.sourceId, jobId: input.processJob.jobId,
          deliveryKey: input.deliveryKey, ...(attemptToken === undefined ? {} : { attemptToken }) });
        return { delivered: false, code: "destination_channel_unavailable", retryable: true };
      }
      // Bounded before any turn exists: an over-limit composition fails the
      // delivery the way an unstartable follow-up does, without an operator
      // call. Abandoned rather than held, so a later redelivery with a smaller
      // composition can still proceed.
      const followUpText = this.withProjectPrefix(input.threadId, input.wakePrompt);
      if (followUpText.length > WEB_MAX_TURN_TEXT_CHARACTERS) {
        this.store.abandonProcessJobWake({
          sourceId: input.sourceId,
          jobId: input.processJob.jobId,
          deliveryKey: input.deliveryKey,
          ...(attemptToken === undefined ? {} : { attemptToken }),
        });
        return { delivered: false, code: "process_job_wake_failed", retryable: false };
      }
      let started;
      try {
        const selection = this.resolveTurnSelection(input.threadId);
        started = this.store.beginAssistantTurn({
          threadId: input.threadId,
          prompt: input.wakePrompt,
          ...(attemptToken === undefined ? {} : { processJobWakeAttempt: attemptToken }),
          processJobWake: {
            jobId: input.processJob.jobId,
            deliveryKey: input.deliveryKey,
            disposition: "follow_up",
          },
          ...(selection.model === undefined ? {} : { model: selection.model }),
          ...(selection.effort === undefined ? {} : { effort: selection.effort }),
          ...(selection.context1M === undefined ? {} : { context1M: selection.context1M }),
          ...(selection.requestedModel === undefined ? {} : { requestedModel: selection.requestedModel }),
          ...(selection.requestedEffort === undefined ? {} : { requestedEffort: selection.requestedEffort }),
        });
      } catch (error) {
        this.store.abandonProcessJobWake({
          sourceId: input.sourceId,
          jobId: input.processJob.jobId,
          deliveryKey: input.deliveryKey,
          ...(attemptToken === undefined ? {} : { attemptToken }),
        });
        return {
          delivered: false,
          code: errorCode(error) ?? "process_job_wake_failed",
          retryable: false,
        };
      }
      const { completion, admitted, refusedBeforeDispatch } = this.launchTurn(
        started,
        refreshedConnection.client,
        input.wakePrompt,
        input.deliveryKey,
        undefined,
        attemptToken,
      );
      // Receipt ownership moves to the durable turn below. The turn remains
      // owned by `activeTurns`, but its completion is no longer part of the
      // notification request and an unexpected terminal-store failure must not
      // become an unhandled rejection after the receipt has returned. Attached
      // before the admission wait below, so a rejection in that window cannot
      // escape either.
      void completion.catch((error: unknown) => {
        try {
          this.options.logger?.error?.("Web process-job follow-up turn settlement failed after admission.", {
            threadId: input.threadId,
            turnId: started.turnId,
            errorCode: errorCode(error) ?? "unknown",
          });
        } catch {
          // A caller-provided logger cannot be allowed to re-detach the failure.
        }
      });
      // Announced before the wait: this row exists either way, and a turn that
      // never reaches the operator still has to be visible as the failure it is.
      this.emit("message.changed", input.threadId, {
        messageId: started.assistantMessageId,
        updatedAt: started.thread.updatedAt,
      });
      this.emit("turn.changed", input.threadId, { turn: started.thread.runState });
      this.emitThread("threads.changed", { thread: started.thread });
      this.refreshMemberProject(started.thread);
      // The wake's host-owned capability — chain depth and remaining background
      // starts — is bound to this exact request by the agent when it accepts the
      // turn. Receipting earlier ends the wake route on the agent side and
      // strips that capability from the very turn the wake raised, so the
      // follow-up can no longer start the next job. This waits for admission
      // only; the model turn itself stays detached above.
      if (!await admitted) {
        // Only this explicit local guard certifies that client.turn was never
        // called. A dispatched request without a receipt remains ambiguous.
        if (refusedBeforeDispatch()) return abandonUndispatched();
        // The request may still have reached the agent, so the accepted claim
        // stays put: no abandon, no replay, and any retry fails closed.
        return {
          delivered: false,
          code: "process_job_wake_ambiguous",
          retryable: false,
          ambiguous: true,
        };
      }
      if (!ownsClaim()) return ambiguous;
      const message = this.store.completeProcessJobWake({
        sourceId: input.sourceId,
        jobId: input.processJob.jobId,
        deliveryKey: input.deliveryKey,
        ...(attemptToken === undefined ? {} : { attemptToken }),
        disposition: "follow_up",
        turnId: started.turnId,
      });
      if (message !== undefined) {
        this.emit("message.changed", input.threadId, { messageId: message.id, updatedAt: message.updatedAt });
      }
      return { delivered: true, disposition: "follow_up" };
    });
    const delivery = Promise.race([work, cancelled]);
    const tail = delivery.then(() => undefined, () => undefined);
    this.hostWakeTails.set(input.threadId, tail);
    this.activeHostWakes.set(activeKey, delivery);
    try {
      return await delivery;
    } finally {
      if (this.hostWakeTails.get(input.threadId) === tail) {
        this.hostWakeTails.delete(input.threadId);
      }
      if (this.activeHostWakes.get(activeKey) === delivery) {
        this.activeHostWakes.delete(activeKey);
      }
      if (this.processJobWakeWorkers.get(workerKey) === worker) this.processJobWakeWorkers.delete(workerKey);
      this.releaseHostWakeReservation(input.threadId);
    }
  }

  private retainHostWakeReservation(threadId: string): void {
    this.hostWakeReservations.set(
      threadId,
      (this.hostWakeReservations.get(threadId) ?? 0) + 1,
    );
  }

  private releaseHostWakeReservation(threadId: string): void {
    const remaining = (this.hostWakeReservations.get(threadId) ?? 1) - 1;
    if (remaining > 0) this.hostWakeReservations.set(threadId, remaining);
    else this.hostWakeReservations.delete(threadId);
    if (!this.stopped) void this.drainQueuedLiveInputs(threadId);
  }

  private async deliverNotificationOnce(
    reservation: ReturnType<WebStore["reserveNotification"]>,
  ): Promise<DeliverWebNotificationResult> {
    let connection = this.connections.get(reservation.sourceId);
    if (connection === undefined) {
      await this.refreshAgents();
      connection = this.connections.get(reservation.sourceId);
    }
    if (connection === undefined) {
      throw new WebConsoleError("agent_offline", "The notification agent is offline.", 409);
    }
    if (!connection.info.supportsHistoryAppend) {
      throw new WebConsoleError(
        "history_record_unavailable",
        "The notification agent does not support durable history append.",
        409,
      );
    }
    await connection.client.recordVerbatim(
      this.store.notificationConversationId(reservation),
      reservation.text,
      reservation.deliveryKey,
    );
    const completed = this.store.completeNotification(reservation);
    if (completed.thread === undefined) {
      if (completed.tombstoned === true) return completed;
      throw new WebConsoleError("storage_corrupt", "A new notification completed without a conversation.", 500);
    }
    // Before the summaries, so a console applies the transcript move it can act
    // on rather than being told only that the conversation's revision moved.
    if (!completed.duplicate && completed.messageId !== undefined) {
      const written = this.store.getMessage(completed.messageId);
      if (written !== undefined) {
        this.emit("message.changed", completed.thread.id, {
          messageId: written.id,
          updatedAt: written.updatedAt,
        });
      }
    }
    this.emitThread("threads.changed", { thread: completed.thread });
    this.emitThread("thread.changed", { thread: completed.thread });
    if (!completed.duplicate) {
      this.announcePushEvent(notificationPushLogicalKey(reservation.sourceId, reservation.deliveryKey));
    }
    return completed;
  }

  private async toAgentAttachment(attachment: StoredAttachment): Promise<AgentAttachment> {
    const invalid = () => new WebConsoleError("attachment_integrity", `Attachment ${attachment.name} failed its size check.`, 409);
    if (attachment.sizeBytes > DEFAULT_AGENT_ATTACHMENT_MAX_BYTES) throw invalid();
    const handle = await openAttachment(this.store.attachmentPath(attachment), fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    const bytes = Buffer.alloc(attachment.sizeBytes);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.nlink !== 1 || info.size !== bytes.length) throw invalid();
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset);
        if (!bytesRead) throw invalid();
        offset += bytesRead;
      }
    } finally { await handle.close(); }
    // The inline harness sanitizes to 80 characters. Keep the extension even
    // when an older receiver would otherwise cut the name at the prefix.
    const chars = Array.from(attachment.name);
    return {
      kind: attachment.kind,
      mimeType: attachment.contentType,
      data: bytes.toString("base64"),
      name: chars.length <= 80 ? attachment.name : [...chars.slice(0, 47), "_", ...chars.slice(-32)].join(""),
      sizeBytes: bytes.byteLength,
    };
  }

  /**
   * Re-ask each due agent about the job cards this console still draws as
   * running.
   *
   * A process-job card is written `queued|starting|running` from the agent's
   * notification and leaves that state only when a terminal one arrives. If
   * that notification never lands -- the agent restarted while this service was
   * disconnected, a wake was lost -- nothing else reconciles it: the card sits
   * in `listActiveThreads` and in the job-activity aggregate forever, and the
   * Dashboard reports work that stopped days ago.
   *
   * Due means the connection was just (re)established, which is the event that
   * loses notifications, or the slow floor has passed on a connection that
   * never dropped. Agents that do not support jobs are left alone, and so are
   * cards for a source id discovery no longer reports -- there is nothing to
   * ask, and a card nobody can confirm is not evidence that the job ended.
   *
   * One sweep is bounded for the SERVICE, not per agent: one card budget and
   * one worker pool cover the whole fleet, because a fleet reconnect is the
   * very case this runs in. Agents the budget did not reach keep no sweep
   * timestamp, so they stay due and the next refresh starts with them.
   */
  private async reconcileDueProcessJobCards(
    previous: ReadonlyMap<string, AgentConnection>,
    next: ReadonlyMap<string, AgentConnection>,
    signal: AbortSignal,
  ): Promise<void> {
    for (const [key, { sourceId }] of this.activityRetries) {
      if (!next.has(sourceId)) this.activityRetries.delete(key);
    }
    if (this.sweepingJobCards) return;
    const now = this.currentDate().getTime();
    // Sorted, so the rotation below is over a stable order rather than over
    // whatever order discovery happened to report the fleet in.
    const due = [...next].filter(([sourceId, connection]) => {
      if (connection.info.supportsJobs !== true) return false;
      const before = previous.get(sourceId);
      // A restart under the same source id is the same event as a reconnect:
      // the process that owned those jobs is gone either way.
      if (before === undefined || before.generation !== connection.generation) return true;
      const swept = this.jobCardSweepAt.get(sourceId);
      return swept === undefined || now - swept >= PROCESS_JOB_RECONCILE_INTERVAL_MS;
    }).sort(([left], [right]) => left.localeCompare(right));
    // Nothing is remembered about an agent discovery no longer reports: it
    // comes back on a new generation, which is due on sight either way.
    for (const sourceId of [...this.jobCardSweepAt.keys()]) {
      if (!next.has(sourceId)) {
        this.jobCardSweepAt.delete(sourceId);
        this.jobCardProbeCursor.delete(sourceId);
      }
    }
    if (due.length === 0) return;
    this.sweepingJobCards = true;
    try {
      await this.sweepProcessJobCards(due, now, signal);
    } finally {
      this.sweepingJobCards = false;
    }
  }

  /** One bounded fleet-wide pass; every card taken is asked about exactly once. */
  private async sweepProcessJobCards(
    due: ReadonlyArray<readonly [string, AgentConnection]>,
    now: number,
    signal: AbortSignal,
  ): Promise<void> {
    // An even share of the one budget, so no agent at the head of the order can
    // spend it all, and every agent that is reached gets at least one card.
    const share = Math.max(1, Math.floor(PROCESS_JOB_RECONCILE_LIMIT / due.length));
    const start = Math.max(0, due.findIndex(([sourceId]) => sourceId === this.jobCardAgentCursor) + 1);
    const ordered = [...due.slice(start), ...due.slice(0, start)];
    const work: Array<() => Promise<void>> = [];
    let reached: string | undefined;
    for (const [sourceId, connection] of ordered) {
      if (work.length >= PROCESS_JOB_RECONCILE_LIMIT) break;
      reached = sourceId;
      this.jobCardSweepAt.set(sourceId, now);
      let take = Math.min(share, PROCESS_JOB_RECONCILE_LIMIT - work.length);
      for (const [key, read] of this.activityRetries) {
        if (!take) break;
        if (read.sourceId === sourceId) {
          work.push(async () => {
            // A newer notice can supersede this retry while other probes run.
            if (this.activityRetries.get(key) === read) await read.retry();
          });
          take--;
        }
      }
      for (const card of this.nextProcessJobCardPage(sourceId, take)) {
        work.push(() => this.reconcileProcessJobCard(sourceId, connection, card, signal));
      }
    }
    this.jobCardAgentCursor = reached;
    let cursor = 0;
    const probe = async (): Promise<void> => {
      for (let index = cursor++; index < work.length; index = cursor++) {
        if (this.stopped || signal.aborted) return;
        await work[index]!();
      }
    };
    await Promise.all(Array.from(
      { length: Math.min(PROCESS_JOB_RECONCILE_CONCURRENCY, work.length) },
      async () => { await probe(); },
    ));
  }

  /**
   * One agent's next page of unsettled cards, continuing past the last sweep.
   *
   * A page shorter than asked for means the cursor has reached the end of this
   * agent's set, so the rest is taken from the front -- the order stays the
   * store's own, and a card that keeps answering "still running" cannot hold
   * the page against the ones behind it.
   */
  private nextProcessJobCardPage(sourceId: string, limit: number): readonly WebProcessJobCardRef[] {
    if (limit <= 0) return [];
    const after = this.jobCardProbeCursor.get(sourceId);
    const tail = this.store.listUnsettledProcessJobCards(sourceId, limit, after);
    const cards = after === undefined || tail.length >= limit
      ? tail
      : [
          ...tail,
          ...this.store.listUnsettledProcessJobCards(sourceId, limit - tail.length)
            .filter((card) => !tail.some((seen) => seen.jobId === card.jobId)),
        ];
    const last = cards.at(-1);
    if (last === undefined) this.jobCardProbeCursor.delete(sourceId);
    else this.jobCardProbeCursor.set(sourceId, { updatedAt: last.updatedAt, jobId: last.jobId });
    return cards;
  }

  private async reconcileProcessJobCard(
    sourceId: string,
    connection: AgentConnection,
    card: WebProcessJobCardRef,
    signal: AbortSignal,
  ): Promise<void> {
    const key = `${sourceId}\0${card.jobId}`;
    if (this.activityReads.has(key)) return;
    await this.readOnce(key, () => this.readReconciledCard(sourceId, connection, card, signal));
  }

  private async readReconciledCard(
    sourceId: string,
    connection: AgentConnection,
    card: WebProcessJobCardRef,
    signal: AbortSignal,
  ): Promise<void> {
    let projection: ProcessJobProjection;
    try {
      projection = await connection.client.getJob(
        card.jobId,
        AbortSignal.any([signal, AbortSignal.timeout(INFO_TIMEOUT_MS)]),
        card.job.kind === "internal" && card.job.tool !== "PeerAgent",
      );
    } catch (error) {
      if (errorCode(error) !== "process_job_not_found") {
        // "This console could not ask" is not "the job ended". The card stays
        // exactly as it is and the next sweep asks again.
        this.options.logger?.debug?.("A retained process-job card could not be re-read from its agent.", {
          sourceId,
          jobId: card.jobId,
          error: errorMessage(error),
        });
        return;
      }
      // The agent keeps no lifecycle for this job: it restarted, or the job
      // aged out of its retained set. Nothing will ever settle this card, so
      // this console settles it with the one terminal state the contract has
      // for a job whose end nobody observed, and says why on the card.
      this.applyReconciledProcessJob(sourceId, card, {
        ...card.job,
        state: "interrupted",
        timestamps: { ...card.job.timestamps, completedAt: this.currentDate().toISOString() },
        lastError: processJobPublicError("process_job_agent_restarted"),
      });
      return;
    }
    if (projection.jobId !== card.jobId || !this.store.processJobCardBelongsToThread(sourceId, card.threadId, card.jobId)) return;
    if (!isTerminalProcessJobState(projection.state) && !(projection.kind === "internal" && projection.subagentProgress)) return;
    this.applyReconciledProcessJob(sourceId, card, projection);
  }

  /** Write a reconciled projection exactly as its notification would have. */
  private applyReconciledProcessJob(
    sourceId: string,
    card: WebProcessJobCardRef,
    projection: ProcessJobProjection,
  ): void {
    try {
      const written = this.store.upsertProcessJobCard({
        sourceId,
        threadId: card.threadId,
        deliveryKey: card.deliveryKey,
        processJob: projection,
      });
      if (written.duplicate) return;
      this.emitProcessJobCardChange(card.threadId, written.messageId, false);
    } catch (error) {
      // The card's own contract refused the projection -- a changed identity
      // field, or a lifecycle step the transition table does not allow. The
      // card is left as it is rather than forced.
      this.options.logger?.warn?.("A retained process-job card refused its agent's projection.", {
        sourceId,
        jobId: card.jobId,
        error: errorMessage(error),
      });
    }
  }

  /** Summary tolerance never extends browser authority. Withdraw it in the
   * current map, not just the next one: another agent may still be probing. */
  private withdrawBrowser(sourceId: string, replacement?: OperatorInfo): void {
    const connection = this.connections.get(sourceId);
    if (!connection) return;
    const { browserIntent, browserReadiness, uploadStreams, ...ordinary } = connection.info;
    if (!browserIntent && !browserReadiness && !uploadStreams) return;
    const matches = (previous: OperatorInfo["browserIntent"], next: OperatorInfo["browserIntent"]) =>
      previous?.instance === next?.instance && previous?.sourceId === next?.sourceId;
    const verified = replacement && replacement.pid === connection.pid && replacement.startedAt === connection.startedAt;
    const keepIntent = verified && browserIntent && matches(browserIntent, replacement.browserIntent)
      && (!connection.info.chromeEntry || replacement.chromeEntry?.version === 1);
    const keepUploads = keepIntent && uploadStreams && replacement?.uploadStreams && replacement.supportsAttachments;
    if (!keepUploads && this.uploadDispatch?.scope.sourceId === sourceId) this.uploadDispatch.close();
    const keepCheck = verified && browserReadiness && matches(browserReadiness, replacement.browserReadiness);
    if ((!browserIntent || keepIntent) && (!browserReadiness || keepCheck) && (!uploadStreams || keepUploads)) return;
    this.connections.set(sourceId, { ...connection, info: { ...ordinary,
      ...(keepIntent ? { browserIntent } : {}), ...(keepCheck ? { browserReadiness } : {}), ...(keepUploads ? { uploadStreams } : {}),
    } });
    this.revalidateBrowserTurns();
    const agent = this.store.getAgent(sourceId);
    if (agent) this.projectedCapabilities.set(sourceId, this.projectedCapabilitySignature(agent));
    this.emit("agents.changed");
  }

  private async refreshAgentsOnce(signal: AbortSignal): Promise<void> {
    const discover = this.options.discoverImpl ?? discoverWebOperatorAgents;
    let discovered: readonly DiscoveredOperatorAgent[];
    try {
      discovered = await discover({
        includeStopped: true,
        ...(this.options.registryDirs === undefined ? {} : { registryDirs: this.options.registryDirs }),
        ...(this.options.staleAfterMs === undefined ? {} : { staleAfterMs: this.options.staleAfterMs }),
        ...(this.options.env === undefined ? {} : { env: this.options.env }),
      });
    } catch (error) {
      this.options.logger?.warn?.("Web agent discovery failed.", { error: errorMessage(error) });
      this.discoveryFailures += 1;
      const tolerance = this.options.probeFailureTolerance ?? PROBE_FAILURE_TOLERANCE;
      const changed = this.discoveryFailures >= tolerance
        ? this.store.markDiscoveredAgentsOffline()
        : false;

      // A failed registry walk says nothing about whether the process behind a
      // source id restarted or moved. Keep its last summary below the tolerance,
      // but never hand out a client whose endpoint/process binding discovery
      // could not re-establish: sending through that stale authority is less safe
      // than temporarily refusing an operation. Capabilities derived from those
      // clients disappear in the same pass and are announced independently of
      // whether the retained summary itself changed.
      this.connections = new Map();
      this.revalidateBrowserTurns();
      await this.reconcilePendingRestartOperations();
      const projected = new Map(
        this.store.listAgents().map((summary) => [
          summary.sourceId,
          this.projectedCapabilitySignature(summary),
        ] as const),
      );
      const capabilityChanged = projected.size !== this.projectedCapabilities.size
        || [...projected].some(([sourceId, signature]) =>
          this.projectedCapabilities.get(sourceId) !== signature);
      this.projectedCapabilities = projected;
      if (changed || capabilityChanged) this.emit("agents.changed");
      return;
    }
    this.discoveryFailures = 0;
    // Registries also retain ephemeral stopped runs. Keep only identities with
    // console-owned state, without probing them or creating new agent rows.
    if (discovered.some((agent) => agent.source.health === "stopped")) {
      const retained = this.store.retainedStoppedAgentSourceIds();
      discovered = discovered.filter((agent) => agent.source.health !== "stopped"
        || retained.has(agent.source.sourceId));
    }

    // Drop a revoked preview as soon as discovery disproves its binding, even
    // while ordinary probes are still pending. Retention tolerance is not authority.
    const discoveredById = new Map(discovered.map(agent => [agent.source.sourceId, agent]));
    // Revocation can settle the stream before the generation reconciliation
    // below. Keep just the turn ids and binding state for this comparison.
    const interruptedBrowsers = new Map<string, boolean>();
    for (const { browser } of this.activeTurns.values()) {
      if (browser?.live) interruptedBrowsers.set(browser.turnId, browser.bound);
    }
    for (const [sourceId, { preview, ...connection }] of this.connections) {
      const agent = discoveredById.get(sourceId);
      if (preview && (!agent?.baseUrl || connection.generation !== agentConnectionGeneration(agent, agent.baseUrl)
        || !samePreviewOwner(preview.owner, previewOwner(agent)))) this.connections.set(sourceId, connection);
      if (!agent?.baseUrl || agent.source.status !== "running" || agent.source.health !== "running"
        || connection.generation !== agentConnectionGeneration(agent, agent.baseUrl)) this.withdrawBrowser(sourceId);
    }

    const nextConnections = new Map<string, AgentConnection>();
    // Summary/catalog identity belongs to the process, not the endpoint string:
    // live metadata can temporarily omit or move that endpoint without replacing
    // the process that supplied the summary. Connections below carry the stricter
    // endpoint-bearing identity so a client can never survive such a move.
    const generations = new Map(discovered.map((agent) => [
      agent.source.sourceId,
      agentGeneration(agent),
    ]));
    this.reconcileModelCatalogCache(generations);
    this.reconcileProbeFailures(generations);
    const tolerance = this.options.probeFailureTolerance ?? PROBE_FAILURE_TOLERANCE;
    const summaries = await Promise.all(discovered.map(async (agent): Promise<WebAgentSummary> => {
      const generation = generations.get(agent.source.sourceId)!;
      // A terminal manifest is authoritative, unlike a missing channel field in
      // an otherwise-running process. It must not spend a tolerance window or
      // preserve either the previous summary or connection.
      if (agent.source.status !== "running") {
        this.probeFailures.delete(agent.source.sourceId);
        return offlineSummary(agent, generation);
      }
      if (agent.baseUrl === undefined) {
        const failures = this.recordProbeFailure(agent.source.sourceId, generation);
        return this.retainSummaryAfterPresenceFailure(
          agent,
          generation,
          undefined,
          failures,
          tolerance,
          nextConnections,
        ) ?? offlineSummary(agent, generation);
      }
      const connectionGeneration = agentConnectionGeneration(agent, agent.baseUrl);
      const client = new OperatorClient({
        baseUrl: agent.baseUrl,
        ...(agent.apiKey === undefined ? {} : { apiKey: agent.apiKey }),
        ...(agent.processJobsBearer === undefined ? {} : { processJobsBearer: agent.processJobsBearer }),
        ...(this.options.fetchImpl === undefined ? {} : { fetchImpl: this.options.fetchImpl }),
      });
      try {
        const info = await client.info(AbortSignal.any([signal, AbortSignal.timeout(INFO_TIMEOUT_MS)]));
        this.withdrawBrowser(agent.source.sourceId, info);
        // A probe that answered is the evidence the counter exists to require,
        // so the next failure starts a fresh count rather than resuming one
        // from a stall that this pass has just disproved.
        this.probeFailures.delete(agent.source.sourceId);
        const owner = previewOwner(agent);
        const previousPreview = this.connections.get(agent.source.sourceId)?.preview;
        const preview = owner && info.supportsCompactionPreview === true && info.compactionPreviewInstance === owner.instance
          && (owner.instance === undefined || (owner.receiptKey !== undefined && info.pid === agent.source.pid && info.startedAt === agent.source.startedAt))
          ? { owner, uiGeneration: previousPreview && samePreviewOwner(previousPreview.owner, owner) ? previousPreview.uiGeneration : randomUUID(),
              client: new OperatorClient({ baseUrl: owner.endpoint, compactionPreviewBearer: owner.bearer,
              ...(owner.instance !== undefined && owner.receiptKey !== undefined ? { compactionPreviewProof: { instance: owner.instance, receiptKey: owner.receiptKey } } : {}),
              ...(this.options.fetchImpl === undefined ? {} : { fetchImpl: this.options.fetchImpl }) }) } : undefined;
        nextConnections.set(agent.source.sourceId, { client, info, pid: agent.source.pid, startedAt: agent.source.startedAt,
          generation: connectionGeneration, processGeneration: generation, ...(preview === undefined ? {} : { preview }) });
        this.clientProcessGeneration.set(client, generation);
        this.clientConnectionGeneration.set(client, connectionGeneration);
        this.seedModelCatalogFromOptions(agent.source.sourceId, generation, info.modelOptions);
        await this.restorePersistedModelAdmission(
          client,
          agent.source.sourceId,
          generation,
          info.providers,
          signal,
        );
        await this.restoreThreadModelAdmission(client, agent.source.sourceId, generation, signal);
        const efforts = collectEfforts(info);
        return {
          sourceId: agent.source.sourceId,
          generation,
          label: info.label ?? agent.source.label,
          status: agent.source.health === "running" ? "online" : "degraded",
          pinned: false,
          health: agent.source.health,
          supportsAttachments: info.supportsAttachments,
          ...(info.models === undefined ? {} : { models: info.models }),
          ...(info.model === undefined ? {} : { defaultModel: info.model }),
          ...(info.effort === undefined ? {} : { defaultEffort: info.effort }),
          ...(efforts.length === 0 ? {} : { efforts }),
          ...(info.modelOptions === undefined ? {} : { modelOptions: info.modelOptions }),
          runSettings: configRunSettings(info.model, info.effort),
          ...(info.providers === undefined ? {} : { providers: info.providers }),
          ...(info.cron === undefined ? {} : { cron: info.cron }),
          ...(info.supportsAskById ? { supportsAskById: true } : {}),
          updatedAt: agent.source.updatedAt,
        };
      } catch (error) {
        this.withdrawBrowser(agent.source.sourceId);
        nextConnections.delete(agent.source.sourceId);
        this.options.logger?.debug?.("Discovered agent operator probe failed.", {
          sourceId: agent.source.sourceId,
          error: errorMessage(error),
        });
        const failures = this.recordProbeFailure(agent.source.sourceId, generation);
        return this.retainSummaryAfterPresenceFailure(
          agent,
          generation,
          connectionGeneration,
          failures,
          tolerance,
          nextConnections,
        ) ?? offlineSummary(agent, generation);
      }
    }));
    const previousConnections = this.connections;
    this.connections = nextConnections;
    const agentsChanged = this.store.replaceAgents(summaries);
    this.revalidateBrowserTurns();
    for (const [sourceId, connection] of nextConnections) {
      for (const notice of this.store.reconcileParentInterruptions(sourceId, connection.processGeneration, interruptedBrowsers)) {
        this.emit("message.changed", notice.threadId, { messageId: notice.messageId, updatedAt: this.currentDate().toISOString() });
        this.emitThread("threads.changed", { thread: this.store.getThread(notice.threadId)! });
      }

    }
    await this.reconcilePendingRestartOperations();
    // Usable provider authentication comes from the live connection, so when it
    // turns on or off nothing on the discovery summary moves and `replaceAgents`
    // is right to say so. An operator can start or stop advertising
    // `capabilities.providerAuth` across a restart; an open console would
    // otherwise keep the action hidden until an unrelated change, or keep
    // offering one whose route now 409s. Read here after assigning the live
    // connections and before the cron refresh awaits on the network.
    const projected = new Map(
      summaries.map((summary) => [summary.sourceId, this.projectedCapabilitySignature(summary)] as const),
    );
    const capabilityChanged = projected.size !== this.projectedCapabilities.size
      || [...projected].some(([sourceId, signature]) => this.projectedCapabilities.get(sourceId) !== signature);
    const cronChangedSources = new Set<string>();
    await Promise.all([...nextConnections.entries()].map(async ([sourceId, connection]) => {
      if (connection.info.cron?.read !== true) return;
      try {
        const overview = await connection.client.cronOverview(
          AbortSignal.any([signal, AbortSignal.timeout(INFO_TIMEOUT_MS)]),
        );
        const synced = this.store.syncCronOverviewResult({ sourceId, ...overview });
        if (synced.changed) cronChangedSources.add(sourceId);
      } catch (error) {
        this.options.logger?.debug?.("Cron operator refresh failed; retaining the last authoritative snapshot.", {
          sourceId,
          error: errorMessage(error),
        });
      }
    }));
    // Adopted only once the announcement is about to go out. Assigning it
    // before the cron refresh would let a throw in that window consume the
    // transition: the next pass would compare against a map that already
    // carried the new signatures, find nothing changed, and the flip would be
    // lost rather than deferred.
    this.projectedCapabilities = projected;
    if (agentsChanged || capabilityChanged) this.emit("agents.changed");
    for (const sourceId of cronChangedSources) this.emit("cron.changed", undefined, { sourceId });
    if (cronChangedSources.size > 0) this.emit("threads.changed");
    await this.reconcileDueProcessJobCards(previousConnections, nextConnections, signal);
    this.dispatchWakes();
    for (const threadId of this.store.queuedLiveInputThreadIds()) {
      void this.drainQueuedLiveInputs(threadId);
    }
  }

  /**
   * Preserve the last summary for an inconclusive presence sample, but only for
   * the same process and only below the shared tolerance. A failed info request
   * can be a busy event loop, and a missing endpoint can be one transient
   * channel-status publication; neither single sample replaces the process that
   * supplied the summary. The trace heartbeat's 30s staleness still independently
   * projects `degraded`, while exhausting this shorter budget projects `offline`.
   *
   * Summary identity deliberately excludes the endpoint. Connection identity
   * does not: a changed or absent endpoint never inherits the previous client,
   * even while the process's non-offline summary is retained.
   */
  private retainSummaryAfterPresenceFailure(
    agent: DiscoveredOperatorAgent,
    generation: string,
    connectionGeneration: string | undefined,
    failures: number,
    tolerance: number,
    nextConnections: Map<string, AgentConnection>,
  ): WebAgentSummary | undefined {
    if (failures >= tolerance) return undefined;
    const sourceId = agent.source.sourceId;
    const previous = this.store.getAgent(sourceId);
    if (previous === undefined
      || previous.generation !== generation
      || previous.status === "offline") return undefined;
    const connection = this.connections.get(sourceId);
    if (connectionGeneration !== undefined
      && connection !== undefined
      && connection.generation === connectionGeneration) {
      const { preview: _preview, ...ordinaryConnection } = connection;
      const { browserIntent: _intent, browserReadiness: _readiness, chromeEntry: _chrome, ...info } = ordinaryConnection.info;
      nextConnections.set(sourceId, { ...ordinaryConnection, info });
    }
    return previous;
  }

  /**
   * Count one more consecutive failed-probe or missing-endpoint sample for
   * `sourceId`'s current generation and return the running total. The process
   * generation is compared here,
   * not only in the sweep below, so the count can never be inherited: a count
   * earned by one process must not spend another process's tolerance.
   */
  private recordProbeFailure(sourceId: string, generation: string): number {
    const seen = this.probeFailures.get(sourceId);
    const count = seen !== undefined && seen.generation === generation ? seen.count + 1 : 1;
    this.probeFailures.set(sourceId, { generation, count });
    return count;
  }

  /**
   * Bind failure counts to the agents discovery still reports, and to the
   * generations those agents are on now -- the same sweep
   * `reconcileModelCatalogCache` makes, for the same reason. A replaced
   * generation starts from zero failures, and a departed source id takes its
   * count with it instead of accumulating for the life of the process.
   */
  private reconcileProbeFailures(generations: ReadonlyMap<string, string>): void {
    for (const [sourceId, seen] of this.probeFailures) {
      if (generations.get(sourceId) !== seen.generation) this.probeFailures.delete(sourceId);
    }
  }

  private requireProviderAuthConnection(sourceId: string): AgentConnection {
    const agent = this.store.getAgent(sourceId);
    if (agent === undefined) throw new WebConsoleError("agent_not_found", "Agent not found.", 404);
    const connection = this.connections.get(sourceId);
    if (connection === undefined) throw new WebConsoleError("agent_offline", "This agent is offline.", 409);
    if (connection.info.supportsProviderAuth !== true) {
      throw new WebConsoleError("provider_auth_unavailable", "This agent does not expose provider authentication.", 409);
    }
    return connection;
  }

  private async providerAuthCall<T>(
    sourceId: string,
    operation: (connection: AgentConnection) => Promise<T>,
  ): Promise<T> {
    const connection = this.requireProviderAuthConnection(sourceId);
    const result = await operation(connection);
    if (this.connections.get(sourceId)?.generation !== connection.generation) {
      throw new WebConsoleError(
        "agent_generation_changed",
        "The agent restarted during provider authentication. Refresh status and retry.",
        409,
      );
    }
    return result;
  }

  private async providerAuthCheckCall<T>(
    sourceId: string,
    operation: (connection: AgentConnection) => Promise<T>,
  ): Promise<T> {
    return await this.providerAuthCall(sourceId, async (connection) => {
      if (connection.info.supportsProviderAuthChecks !== true) {
        throw new WebConsoleError("provider_auth_unavailable", "This agent does not expose provider checks.", 409);
      }
      return await operation(connection);
    });
  }

  wakeSchedule(threadId: string): WebWakeSchedule | null { return this.store.wakeSchedule(threadId); }

  createWakeSchedule(threadId: string, definition: WebWakeScheduleDefinition): WebWakeSchedule {
    const schedule = this.store.createWakeSchedule(threadId, definition);
    this.emitWakeThread(threadId);
    this.dispatchWakes();
    return schedule;
  }

  changeWakeSchedule(threadId: string, expectedRevision: number,
    change: { readonly definition: WebWakeScheduleDefinition } | { readonly state: "active" | "paused" } | { readonly delete: true },
  ): WebWakeSchedule | null {
    const schedule = this.store.changeWakeSchedule(threadId, expectedRevision, change);
    this.emitWakeThread(threadId);
    this.dispatchWakes();
    return schedule;
  }

  private emitWakeThread(threadId: string): void {
    const thread = this.store.getThread(threadId);
    if (thread === undefined) return;
    this.emitThread("thread.changed", { thread });
    this.emitThread("threads.changed", { thread });
  }

  /** Indexed due scan; sync admission avoids an interleaving with ordinary user input. */
  private dispatchWakes(): void {
    if (this.stopped) return;
    this.dispatchBranchOperations();
    for (const threadId of this.store.wakeDueThreadIds()) this.dispatchWake(threadId);
  }

  private dispatchWake(threadId: string): void {
    if (this.stopped) return;
    const thread = this.store.getThread(threadId);
    if (thread === undefined) return;
    const connection = this.connections.get(thread.sourceId);
    const revision = thread.revision;
    this.store.reconcileWake(threadId, connection !== undefined);
    if (this.store.getThread(threadId)?.revision !== revision) this.emitWakeThread(threadId);
    if (connection === undefined || this.activeTurns.has(threadId) || this.activeCompactions.has(threadId)
      || this.hostWakeReservations.has(threadId) || this.drainingLiveInputThreads.has(threadId)) return;
    const schedule = this.store.wakeSchedule(threadId);
    if (schedule?.definition.compactFirst === true && this.store.wakeReadyForCompaction(threadId)) {
      // Leave the occurrence pending until compaction settles. A restart can
      // retry preparation, but only claimWake can consume/launch the occurrence.
      this.retainHostWakeReservation(threadId);
      void (async () => {
        try {
          if (connection.info.supportsManualCompaction === true) {
            try { await this.compactIdleThread(threadId, connection, true); }
            catch { /* The normal compaction marker records skip/failure/uncertainty. */ }
          } else {
            // Nothing was attempted: an agent without the capability skips it.
            this.recordUnsupportedWakeCompaction(threadId);
          }
          // Discovery refreshes replace connection objects even for the same
          // running endpoint. Keep that preparation; only a generation change
          // (or disconnection) invalidates it and requires another compaction.
          const current = this.connections.get(thread.sourceId);
          if (!this.stopped && current !== undefined && current.generation === connection.generation
            && current.processGeneration === connection.processGeneration
            && this.store.wakeSchedule(threadId)?.scheduleId === schedule.scheduleId
            && this.store.wakeSchedule(threadId)?.revision === schedule.revision) {
            this.launchScheduledWake(threadId, current, true);
          }
        } finally {
          if (!this.stopped) this.emitStoredThread(threadId, ["thread.changed"]);
          this.releaseHostWakeReservation(threadId);
        }
      })().catch((error: unknown) => {
        this.options.logger?.error?.("Scheduled wake-up preparation failed.", { threadId, errorCode: errorCode(error) ?? "unknown" });
      });
      return;
    }
    this.launchScheduledWake(threadId, connection);
  }

  private recordUnsupportedWakeCompaction(threadId: string): void {
    const messageId = this.store.recordManualCompaction(threadId, { operationId: randomUUID(), trigger: "manual",
      status: "skipped", reason: "unsupported" });
    if (messageId !== undefined) this.emit("message.changed", threadId, { messageId, updatedAt: new Date().toISOString() });
    this.emitStoredThread(threadId, ["thread.changed"]);
  }

  private launchScheduledWake(threadId: string, connection: AgentConnection, afterCompaction = false): void {
    const thread = this.store.getThread(threadId);
    if (thread === undefined) return;
    const selection = this.resolveTurnSelection(threadId);
    const claimed = this.store.claimWake(threadId, thread.sourceId,
      () => !this.stopped && this.connections.get(thread.sourceId) === connection
        && (afterCompaction ? this.hostWakeReservations.has(threadId) : !this.hostWakeReservations.has(threadId))
        && !this.activeCompactions.has(threadId), selection, afterCompaction);
    if (claimed === null) return;
    const { started, prompt } = claimed;
    this.emitWakeThread(threadId);
    this.emit("message.changed", threadId, { messageId: started.assistantMessageId, updatedAt: started.thread.updatedAt });
    this.emit("turn.changed", threadId, { turn: started.thread.runState });
    const { completion, admitted } = this.launchTurn(started, connection.client, prompt, undefined, "scheduled");
    void admitted.then((accepted) => {
      if (accepted && !this.stopped) {
        this.store.markWakeAdmitted(started.turnId);
        this.emitWakeThread(threadId);
      }
    });
    void completion.catch((error: unknown) => {
      this.options.logger?.error?.("Scheduled wake-up settlement failed.", { threadId, errorCode: errorCode(error) ?? "unknown" });
    });
  }

  private startTimers(): void {
    this.wakeTimer = setInterval(() => this.dispatchWakes(), 15_000);
    this.wakeTimer.unref();
    const discoveryInterval = this.options.discoveryIntervalMs ?? DEFAULT_DISCOVERY_INTERVAL_MS;
    const purgeInterval = this.options.purgeIntervalMs ?? DEFAULT_PURGE_INTERVAL_MS;
    if (discoveryInterval > 0) {
      this.discoveryTimer = setInterval(() => {
        void this.refreshAgents().catch((error: unknown) => {
          this.options.logger?.warn?.("Scheduled web agent discovery failed.", { error: errorMessage(error) });
        });
      }, discoveryInterval);
      this.discoveryTimer.unref();
    }
    if (purgeInterval > 0) {
      this.purgeTimer = setInterval(() => {
        void this.purgeOrphans().catch((error: unknown) => {
          this.options.logger?.warn?.("Scheduled web upload purge failed.", { error: errorMessage(error) });
        });
      }, purgeInterval);
      this.purgeTimer.unref();
    }
    this.scheduleToolPayloadBackfill(this.options.toolPayloadBackfillIntervalMs ?? DEFAULT_TOOL_PAYLOAD_BACKFILL_INTERVAL_MS);
    this.scheduleToolPayloadGc(this.options.toolPayloadGcIntervalMs ?? DEFAULT_TOOL_PAYLOAD_GC_INTERVAL_MS);
  }

  /**
   * Move existing large tool payloads out of `parts_json`, one bounded batch
   * per tick, until the persisted cursor reaches the end. Pauses while the
   * volume is short of space: the payload file grows before compaction can
   * shrink `state.sqlite`. A failed tick (a rejected free-space probe, a full
   * disk, a busy database) is retried with capped exponential backoff and a
   * rate-limited warning; it never stops the pass and never spins. Logs counts
   * only, never content.
   */
  private scheduleToolPayloadBackfill(delayMs: number): void {
    const interval = this.options.toolPayloadBackfillIntervalMs ?? DEFAULT_TOOL_PAYLOAD_BACKFILL_INTERVAL_MS;
    if (interval <= 0 || this.stopped) return;
    this.toolPayloadBackfillTimer = setTimeout(() => {
      this.toolPayloadBackfillTimer = undefined;
      void this.runToolPayloadBackfillTick().then(
        (next) => {
          this.toolPayloadBackfillTotals.failures = 0;
          if (next !== undefined) this.scheduleToolPayloadBackfill(next);
        },
        (error: unknown) => {
          const totals = this.toolPayloadBackfillTotals;
          totals.failures += 1;
          const retryMs = Math.min(TOOL_PAYLOAD_BACKFILL_RETRY_MAX_MS, TOOL_PAYLOAD_BACKFILL_RETRY_BASE_MS * 2 ** Math.min(totals.failures - 1, 16));
          const now = Date.now();
          if (now - totals.lastFailureLogAt >= TOOL_PAYLOAD_LOG_INTERVAL_MS) {
            totals.lastFailureLogAt = now;
            this.options.logger?.warn?.("Tool payload backfill batch failed; retrying.", {
              errorCode: errorCode(error) ?? "unknown", failures: totals.failures, retryMs,
            });
          }
          this.scheduleToolPayloadBackfill(retryMs);
        },
      );
    }, delayMs);
    this.toolPayloadBackfillTimer.unref();
  }

  /** One backfill batch; resolves the delay before the next one, or `undefined` when done. */
  private async runToolPayloadBackfillTick(): Promise<number | undefined> {
    if (this.stopped || this.store.toolPayloadBackfillComplete()) return undefined;
    const interval = this.options.toolPayloadBackfillIntervalMs ?? DEFAULT_TOOL_PAYLOAD_BACKFILL_INTERVAL_MS;
    const minimum = this.options.toolPayloadBackfillMinFreeBytes ?? TOOL_PAYLOAD_BACKFILL_MIN_FREE_BYTES;
    const free = await (this.options.freeSpaceImpl ?? volumeFreeBytes)(this.store.paths.root);
    if (this.stopped) return undefined;
    const totals = this.toolPayloadBackfillTotals;
    if (free < minimum) {
      if (!totals.lowSpaceLogged) {
        totals.lowSpaceLogged = true;
        this.options.logger?.warn?.("Tool payload backfill paused: low free space on the state volume.", { freeBytes: free, minimumBytes: minimum });
      }
      return TOOL_PAYLOAD_BACKFILL_LOW_SPACE_RETRY_MS;
    }
    totals.lowSpaceLogged = false;
    const batch = this.store.backfillToolPayloads();
    totals.batches += 1;
    totals.scanned += batch.scanned;
    totals.rewritten += batch.rewritten;
    totals.skipped += batch.skipped;
    const counts = { batches: totals.batches, scanned: totals.scanned, rewritten: totals.rewritten, skipped: totals.skipped };
    if (batch.done) {
      this.options.logger?.info?.("Tool payload backfill complete.", counts);
      return undefined;
    }
    if (batch.skipped > 0 && Date.now() - totals.lastSkipLogAt >= TOOL_PAYLOAD_LOG_INTERVAL_MS) {
      totals.lastSkipLogAt = Date.now();
      this.options.logger?.warn?.("Tool payload backfill left unreadable messages in place.", counts);
    }
    if (totals.batches % 200 === 0) this.options.logger?.info?.("Tool payload backfill progress.", counts);
    return interval;
  }

  /**
   * Collect unreferenced payload bodies a bounded slice per tick, resuming
   * from the store's cursor, so a large archive never holds the event loop.
   */
  private scheduleToolPayloadGc(delayMs: number): void {
    const interval = this.options.toolPayloadGcIntervalMs ?? DEFAULT_TOOL_PAYLOAD_GC_INTERVAL_MS;
    if (interval <= 0 || this.stopped) return;
    this.toolPayloadGcTimer = setTimeout(() => {
      this.toolPayloadGcTimer = undefined;
      if (this.stopped) return;
      try {
        const outcome = this.store.collectToolPayloadGarbage({ maxBodies: TOOL_PAYLOAD_GC_BODIES_PER_TICK });
        if (outcome.deleted > 0) this.options.logger?.info?.("Removed unreferenced tool payload bodies.", { count: outcome.deleted });
        if (outcome.walGuardBytes !== undefined) {
          this.toolPayloadGcWalSkips += 1;
          if (Date.now() - this.toolPayloadGcWalSkipLogAt >= TOOL_PAYLOAD_GC_SKIP_LOG_INTERVAL_MS) {
            this.toolPayloadGcWalSkipLogAt = Date.now();
            // Counts only; -1 bytes means the WAL index could not be read.
            this.options.logger?.warn?.("Tool payload collection deferred deletion: too much uncheckpointed WAL.", {
              uncheckpointedBytes: outcome.walGuardBytes,
              skippedTicks: this.toolPayloadGcWalSkips,
            });
            this.toolPayloadGcWalSkips = 0;
          }
        }
      } catch (error) {
        this.options.logger?.warn?.("Tool payload collection failed; retrying.", { errorCode: errorCode(error) ?? "unknown" });
      }
      this.scheduleToolPayloadGc(interval);
    }, delayMs);
    this.toolPayloadGcTimer.unref();
  }

  private purgeOrphans(): Promise<void> {
    if (this.purgePromise !== undefined) return this.purgePromise;
    this.purgePromise = this.purgeOrphansOnce().finally(() => {
      this.purgePromise = undefined;
    });
    return this.purgePromise;
  }

  private async purgeOrphansOnce(): Promise<void> {
    const before = new Date((this.options.clock?.() ?? new Date()).getTime() - WEB_STAGED_UPLOAD_TTL_MS).toISOString();
    this.store.purgeWebPushState();
    this.store.pruneConsoleTime();
    const partialCount = await this.store.purgePartialUploadFiles(before, this.activeUploads);
    const count = await this.store.purgeStagedAttachments(before, this.activeUploads);
    const unreferencedCount = await this.store.purgeUnreferencedAttachmentFiles();
    if (count > 0 || partialCount > 0 || unreferencedCount > 0) {
      this.options.logger?.info?.("Purged orphaned web uploads.", { count, partialCount, unreferencedCount });
    }
  }

  /**
   * A listing event that names a conversation AND describes it.
   *
   * The id comes off the payload, so the two can never disagree: an event that
   * named one conversation while carrying another would have every console
   * apply the wrong row.
   */
  private emitThread(type: "thread.changed" | "threads.changed", payload: WebThreadChangedPayload): void {
    const projected = "thread" in payload ? { thread: this.projectThread(payload.thread) } : payload;
    this.emit(type, "thread" in projected ? projected.thread.id : projected.threadId, projected);
  }

  private waitingBranches(id: string): ReadonlyMap<string, string> {
    const waiting = new Map<string, string>();
    for (const [childId, ask] of this.awaitingInput) {
      if (ask.parentThreadId === id && (ask.expiresAt === null || ask.expiresAt > this.currentDate().getTime())) waiting.set(childId, ask.at);
    }
    return waiting;
  }

  private projectThread(thread: WebThread): WebThread {
    const progress = this.branchProgress.get(thread.id)?.progress;
    if (thread.branch && progress) thread = { ...thread, branch: { ...thread.branch, progress } };
    if (thread.branches && this.awaitingInput.size) {
      const asks = [...this.awaitingInput.values()].filter(ask => ask.parentThreadId === thread.id
        && (ask.expiresAt === null || ask.expiresAt > this.currentDate().getTime())).length;
      if (asks) thread = { ...thread, branches: { ...thread.branches, awaitingInput: thread.branches.awaitingInput + asks } };
    }
    const compaction = this.manualCompactionState.get(thread.id);
    const waiting = this.awaitingInput.get(thread.id);
    const needsInput = thread.runState.status === "running" && waiting !== undefined
      && thread.runState.id === waiting.turnId
      && (waiting.expiresAt === null || waiting.expiresAt > this.currentDate().getTime());
    const active = this.activeTurns.get(thread.id);
    const access = thread.runState.status === "running" && active?.entry !== undefined && active.turnId === thread.runState.id
      ? active.entry.projection() : undefined;
    if (compaction === undefined && !needsInput && access === undefined) return thread;
    return {
      ...thread,
      ...(compaction === undefined ? {} : { compaction: { status: "running", trigger: "manual", ...compaction } }),
      ...(needsInput ? { awaitingInput: true } : {}),
      ...(access === undefined ? {} : { agentAccess: access }),
    };
  }

  /**
   * A project listing event that names a project AND describes it, mirroring
   * {@link emitThread}: a removal carries no summary and says so.
   * Projects are global hints, so one event updates both the page and listing;
   * a second singular event would duplicate the full context on the wire.
   */
  private emitTag(payload: WebTagChangedPayload): void {
    this.emit("tags.changed", undefined, payload);
  }

  private emitProject(payload: WebProjectChangedPayload): void {
    this.emit("projects.changed", undefined, payload);
  }

  /**
   * Refresh one project's summary after a member moved it.
   *
   * Turn starts and settles call this through {@link refreshMemberProject};
   * token deltas never do -- they carry no summary and change no count.
   */
  private refreshProject(projectId: string): void {
    const project = this.store.getProject(projectId);
    if (project === undefined) return;
    this.emitProject({ project });
  }

  /** Refresh the member project's summary, when the conversation has one. */
  private refreshMemberProject(thread: WebThread): void {
    if (thread.projectId !== null) this.refreshProject(thread.projectId);
  }

  /**
   * Resolve the injectable project envelope for one conversation at dispatch
   * time, and prepend it to operator-facing text.
   *
   * One composition point for every `client.turn`/`client.liveInput` call
   * below: stored and displayed user text never passes through here, so it can
   * never double-prefix.
   */
  private withProjectPrefix(threadId: string, operatorText: string): string {
    return withProjectContext(operatorText, this.projectContextForThread(threadId));
  }

  /** The injectable context for one conversation, resolved at dispatch time. */
  projectContextForThread(threadId: string): ProjectContextSource | undefined {
    return this.store.projectContextForThread(threadId);
  }

  /**
   * Name every row a cron reconciliation actually wrote.
   *
   * A reconciliation moves a transcript and has no delta to describe it, so
   * each written row reaches a console as the invalidation it answers with one
   * message read. Rows the poll left alone are not announced: an unchanged page
   * must cost a console nothing.
   */
  private announceReconciledMessages(reconciled: CronRunReconciliationResult): void {
    const written = new Set(reconciled.writtenMessageIds);
    for (const message of reconciled.messages) {
      if (!written.has(message.id)) continue;
      this.emit("message.changed", message.threadId, {
        messageId: message.id,
        updatedAt: message.updatedAt,
      });
    }
  }

  /**
   * The same as {@link emitThread}, for a write whose caller kept no snapshot of
   * what it produced -- a cron reconcile, a live-input hand-off -- so the store
   * is the only place the fresh summary can come from.
   *
   * A conversation that is no longer there leaves nothing to describe, and the
   * bulk form is the only honest scope left for a listing that did change.
   */
  private emitStoredThread(
    threadId: string | undefined,
    types: readonly ("thread.changed" | "threads.changed")[],
  ): void {
    const thread = threadId === undefined ? undefined : this.store.getThread(threadId);
    if (thread === undefined) {
      this.emit("threads.changed");
      return;
    }
    for (const type of types) this.emitThread(type, { thread });
  }

  /**
   * Put one persisted assistant-message write on the wire as content.
   *
   * A streaming answer is rewritten every {@link STREAM_FLUSH_INTERVAL_MS}
   * milliseconds. Announcing each one as an invalidation made every connected
   * console re-read the whole conversation to find the few characters that had
   * arrived, so these two paths -- the stream coalescer and the write that
   * settles a turn -- say what changed instead.
   *
   * Three rules keep that honest:
   * - A write that did not happen says nothing. `applyStreamFrames` and the
   *   finish both answer a settled turn with no delta at all, and a version
   *   nobody wrote is not a version to announce.
   * - An empty `ops` list is still announced. A status-only finish moves the
   *   sequence number without changing a part, and a console that never heard
   *   about it would reject the next delta as a gap.
   * - The parts inside a `set` are shaped exactly as a read would serve them,
   *   and a delta that would cost more than re-reading the message declines to
   *   the invalidation hint every other writer emits. A splice-driven finish
   *   re-sets every part it shifted, which is bigger than the message itself.
   *   That hint carries no sequence number, so the NEXT delta will not chain
   *   onto the last one a console applied -- which is exactly the mismatch that
   *   sends it to the message read.
   */
  private emitMessageWrite(threadId: string, write: StoredMessageWrite | undefined): void {
    // ONE announcement for both, because both are the same run state: the
    // provider route this turn actually took, and the bounded activity a card
    // draws. `activityChanged` is set by the write only when the projection
    // MOVED -- never per text delta -- so this stays a semantic event.
    if (write?.attributionChanged === true || write?.activityChanged === true) {
      const thread = this.store.getThread(threadId);
      if (thread !== undefined) this.emit("turn.changed", threadId, { turn: thread.runState });
    }
    if (write === undefined || write.delta === undefined) return;
    const { message, delta } = write;
    // An invariant, not a case: all three callers pass the assistant row of a
    // turn. `mapMessage` filters quote and live-input telemetry off user rows,
    // so a delta diffed against one would describe parts no reader ever holds,
    // and quietly downgrading here would hide the day that stops being true.
    if (message.role !== "assistant") {
      throw new TypeError(`A ${message.role} message reached the delta path.`);
    }
    const shaped: WebMessageDelta = {
      ...delta,
      // Set only once a turn, by the write that ends it. Without it a
      // subscribed console still bought one whole-conversation read per turn
      // finish, purely to draw the Activity header's window.
      ...(message.finishedAt === undefined ? {} : { finishedAt: message.finishedAt }),
      ops: delta.ops.map((op) => (op.op === "set" ? { ...op, part: this.shapePart(message, op.part, {}) } : op)),
    };
    // Only a write that REWRITES parts can outweigh the message it describes: an
    // `append` carries strictly less than the part it grew, and the message
    // carries that whole part plus its own envelope. Worth the check, because
    // the comparison shapes the entire message -- reply capabilities re-minted
    // and all -- and the streaming path runs this every 50 ms.
    if (shaped.ops.some((op) => op.op !== "append")
      && JSON.stringify(shaped.ops).length > JSON.stringify(this.shapeMessage(message)).length) {
      const declined: WebMessageChangedPayload = {
        messageId: message.id,
        updatedAt: message.updatedAt,
        deltaDeclined: true,
      };
      this.emit("message.changed", threadId, declined);
      return;
    }
    this.emit("message.delta", threadId, shaped);
  }

  /**
   * Coalesce Inbox invalidations into one content-free hint. Store writers call
   * this inside their transaction, so the hint is sent only after they commit.
   */
  private scheduleInboxChanged(): void {
    if (this.stopped || this.inboxChangedTimer !== undefined) return;
    this.inboxChangedTimer = setTimeout(() => {
      this.inboxChangedTimer = undefined;
      this.emit("inbox.changed");
    }, INBOX_CHANGED_COALESCE_MS);
    this.inboxChangedTimer.unref?.();
  }

  /**
   * The Inbox: logical notifications across every discovered agent, newest
   * first. A question row says it is awaiting an answer only while this
   * service holds that exact interaction as the conversation's pending
   * question; after a restart it stays quiet until the question is seen again.
   */
  inbox(input: { readonly limit?: number; readonly before?: string } = {}): WebInboxPage {
    const page = this.store.listInbox(input);
    const now = this.currentDate().getTime();
    return {
      items: page.items.map(({ interactionId, ...item }): WebInboxItem => {
        if (interactionId === undefined) return item;
        const waiting = this.awaitingInput.get(item.threadId);
        const thread = waiting?.interactionId === interactionId ? this.store.getThread(item.threadId) : undefined;
        const pending = waiting !== undefined && thread !== undefined
          && thread.runState.status === "running" && thread.runState.id === waiting.turnId
          && (waiting.expiresAt === null || waiting.expiresAt > now);
        return pending ? { ...item, awaitingAnswer: true } : item;
      }),
      ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
    };
  }

  /** Lean unread metadata for the same rows as {@link inbox}. */
  inboxIndex(input: { readonly limit?: number; readonly before?: string } = {}): WebInboxIndexPage {
    return this.store.listInboxIndex(input);
  }

  private emit<K extends WebEventType>(type: K, threadId?: string, payload?: WebEventPayloadMap[K]): void {
    if (this.stopped) return;
    const event = this.createEvent(type, threadId, payload);
    for (const subscriber of [...this.subscribers]) {
      try {
        if (subscriber(event) === false) this.subscribers.delete(subscriber);
      } catch {
        this.subscribers.delete(subscriber);
      }
    }
  }

  private createEvent<K extends WebEventType>(type: K, threadId?: string, payload?: WebEventPayloadMap[K]): WebEvent {
    this.eventSequence += 1;
    return {
      id: `${Date.now()}-${this.eventSequence}`,
      version: WEB_API_VERSION,
      type,
      at: (this.options.clock?.() ?? new Date()).toISOString(),
      ...(threadId === undefined ? {} : { threadId }),
      ...(payload === undefined ? {} : { payload }),
    };
  }

  private observeAskUserFrame(threadId: string, turnId: string, frame: AgentStreamWireFrame): void {
    if (this.stopped || frame.kind !== "event") return;
    const { event } = frame;
    const watch = this.askWatches.get(turnId);
    const waiting = this.awaitingInput.get(threadId);
    if (event.type === "tool_call_completed") {
      if (watch?.toolCallId === event.id) watch.controller.abort();
      if (waiting?.turnId === turnId && waiting.toolCallId === event.id) this.clearAwaitingInput(threadId, waiting);
      return;
    }
    if (event.type !== "tool_call_started" || !isAskUserToolName(event.name)
      || (watch !== undefined && !watch.controller.signal.aborted)
      || (waiting?.turnId === turnId && waiting.toolCallId === event.id)
      || this.store.turnCancelOrigin(turnId) !== undefined) return;
    const controller = new AbortController();
    const promise = this.watchForPendingAsk(threadId, turnId, event.id, controller.signal).finally(() => {
      if (this.askWatches.get(turnId)?.promise === promise) this.askWatches.delete(turnId);
    });
    this.askWatches.set(turnId, { controller, promise, toolCallId: event.id });
  }

  private retireTurnAsk(threadId: string, turnId: string, emit: boolean): void {
    this.askWatches.get(turnId)?.controller.abort();
    const waiting = this.awaitingInput.get(threadId);
    if (waiting?.turnId === turnId) this.clearAwaitingInput(threadId, waiting, emit);
  }

  private clearAwaitingInput(threadId: string, waiting: AwaitingInput, emit = true): void {
    if (this.awaitingInput.get(threadId) !== waiting) return;
    if (waiting.timer !== undefined) clearTimeout(waiting.timer);
    this.awaitingInput.delete(threadId);
    this.scheduleInboxChanged();
    if (emit) this.emitStoredThread(threadId, ["thread.changed", "threads.changed"]);
  }

  private setAwaitingInput(threadId: string, turnId: string, toolCallId: string, snapshot: ChannelAskSnapshot): void {
    const prior = this.awaitingInput.get(threadId);
    // The operator serves one pending ask per conversation. A second call
    // must not take ownership of the same interaction from the first.
    if (prior?.turnId === turnId && prior.interactionId === snapshot.interactionId) return;
    if (prior !== undefined) this.clearAwaitingInput(threadId, prior, false);
    const waiting: AwaitingInput = {
      parentThreadId: this.store.getThread(threadId)?.parentThreadId, at: this.currentDate().toISOString(),
      turnId, toolCallId, interactionId: snapshot.interactionId,
      expiresAt: snapshot.expiresAt === null ? null : Date.parse(snapshot.expiresAt),
    };
    this.awaitingInput.set(threadId, waiting);
    this.scheduleInboxChanged();
    const expire = () => {
      if (this.awaitingInput.get(threadId) !== waiting || waiting.expiresAt === null) return;
      const remaining = waiting.expiresAt - this.currentDate().getTime();
      if (remaining <= 0) this.clearAwaitingInput(threadId, waiting);
      else {
        // Node clamps delays beyond the signed 32-bit limit to one ms.
        waiting.timer = setTimeout(expire, Math.min(remaining, 2_147_483_647));
        waiting.timer.unref();
      }
    };
    expire();
    if (this.awaitingInput.get(threadId) === waiting) this.emitStoredThread(threadId, ["thread.changed", "threads.changed"]);
  }

  private observeConversationTitleFrame(threadId: string, turnId: string, frame: AgentStreamWireFrame): void {
    if (this.stopped || this.store.activeTurn(threadId)?.id !== turnId) return;
    const title = conversationTitleFromFrame(frame);
    if (title === undefined) return;
    try {
      const thread = this.store.applyAgentTitle(threadId, title);
      if (thread === undefined) return;
      this.emitThread("thread.changed", { thread });
      this.emitThread("threads.changed", { thread });
    } catch (error) {
      this.options.logger?.warn?.("Agent conversation-title update failed; the turn is continuing.", {
        threadId,
        turnId,
        error: errorMessage(error),
      });
    }
  }

  private async watchForPendingAsk(threadId: string, turnId: string, toolCallId: string, signal: AbortSignal): Promise<void> {
    const deadline = Date.now() + ASK_DISCOVERY_TIMEOUT_MS;
    let delayMs = 100;
    while (!this.stopped && !signal.aborted && Date.now() < deadline) {
      if (this.store.activeTurn(threadId)?.id !== turnId) return;
      const thread = this.store.getThread(threadId);
      const connection = thread === undefined ? undefined : this.connections.get(thread.sourceId);
      if (connection !== undefined && connection.info.supportsAskUser) {
        try {
          const snapshot = await connection.client.pendingAsk(
            this.store.cronConversationIdForThread(threadId) ?? `web:${threadId}`,
            AbortSignal.any([signal, AbortSignal.timeout(INFO_TIMEOUT_MS)]),
          );
          if (snapshot !== undefined) {
            if (isFuturePendingAsk(snapshot, this.currentDate())) {
              if (this.stopped || signal.aborted || this.store.activeTurn(threadId)?.id !== turnId) return;
              if (this.askWatches.get(turnId)?.answeredInteractionId === snapshot.interactionId) return;
              // Record first: a new question advances the revision, and the
              // summary `setAwaitingInput` emits then carries it.
              this.enqueueAskPush(threadId, snapshot, { turnId, toolCallId });
              this.setAwaitingInput(threadId, turnId, toolCallId, snapshot);
            }
            return;
          }
        } catch (error) {
          if (signal.aborted || this.stopped) return;
          this.options.logger?.debug?.("Web Push AskUser discovery retry failed.", {
            threadId,
            error: errorMessage(error),
          });
        }
      }
      await abortableDelay(delayMs, signal);
      delayMs = Math.min(1_000, delayMs * 2);
    }
  }

  /**
   * Record (or refresh) the Inbox row for a pending AskUser snapshot and push
   * it once. Returns whether this observation recorded a NEW question, which
   * advanced the conversation revision and so owes subscribers a summary.
   * A poll that answers with an interaction this service already saw answered
   * is stale and records nothing.
   */
  private enqueueAskPush(
    threadId: string,
    snapshot: ChannelAskSnapshot,
    origin: { readonly turnId: string; readonly toolCallId: string } | undefined = this.askOrigin(threadId, snapshot.interactionId),
  ): boolean {
    const question = snapshot.questions[snapshot.activeQuestionIndex];
    if (this.stopped || question === undefined || snapshot.status !== "pending"
      || !isFuturePendingAsk(snapshot, this.currentDate()) || this.answeredAsks.has(snapshot.interactionId)) return false;
    const thread = this.store.getThread(threadId);
    if (thread === undefined) return false;
    const notificationInput = {
      kind: "input.required",
      ...this.store.notificationContext(thread),
      question: question.question,
      header: question.header,
      questionIndex: snapshot.activeQuestionIndex,
      questionCount: snapshot.questions.length,
    } as const;
    const notification = formatNotification(notificationInput);
    if (notification === undefined) return false;
    const { event, recorded } = this.store.recordAskNotification({
      interactionId: snapshot.interactionId,
      threadId,
      sourceId: thread.sourceId,
      ...notification,
      preview: formatInboxPreview(notificationInput) ?? notification.body,
      questionIndex: snapshot.activeQuestionIndex,
      ...(origin === undefined ? {} : { origin }),
      // Push delivery remains bounded even when the underlying AskUser wait is
      // unbounded. Expiring this notification does not expire the interaction.
      expiresAt: snapshot.expiresAt
        ?? new Date(this.currentDate().getTime() + ASK_PUSH_DELIVERY_TTL_MS).toISOString(),
    });
    if (event !== undefined) this.announcePushEvent(event.logicalKey);
    return recorded;
  }

  /**
   * The AskUser call a pending interaction belongs to, only when this service
   * already correlated exactly this interaction with a call: the awaiting
   * question its own watch discovered. A snapshot that merely arrives while
   * some call is being watched proves nothing -- a slow answer about an
   * earlier, cancelled question would bind to the new one -- so it records no
   * target; the call's durable completion can supply it later.
   */
  private askOrigin(threadId: string, interactionId: string): { readonly turnId: string; readonly toolCallId: string } | undefined {
    const waiting = this.awaitingInput.get(threadId);
    return waiting?.interactionId === interactionId ? { turnId: waiting.turnId, toolCallId: waiting.toolCallId } : undefined;
  }

  private noteAskAnswered(interactionId: string): void {
    this.answeredAsks.delete(interactionId);
    this.answeredAsks.add(interactionId);
    while (this.answeredAsks.size > ANSWERED_ASK_MEMORY) {
      const oldest = this.answeredAsks.values().next().value;
      if (oldest === undefined) break;
      this.answeredAsks.delete(oldest);
    }
  }

  private async pushEventStillRelevant(
    event: StoredWebPushEvent,
    signal: AbortSignal,
  ): Promise<"current" | "stale" | "unknown"> {
    if (event.kind !== "input.required") return "current";
    if (event.threadId === undefined || !event.logicalKey.startsWith("ask:")) return "stale";
    const interactionId = event.logicalKey.slice("ask:".length);
    const thread = this.store.getThread(event.threadId);
    const connection = thread === undefined ? undefined : this.connections.get(thread.sourceId);
    if (connection === undefined || !connection.info.supportsAskUser) return "unknown";
    try {
      const boundedSignal = AbortSignal.any([signal, AbortSignal.timeout(INFO_TIMEOUT_MS)]);
      const snapshot = connection.info.supportsAskById
        ? await connection.client.ask(interactionId, boundedSignal)
        : await connection.client.pendingAsk(
            this.store.cronConversationIdForThread(event.threadId) ?? `web:${event.threadId}`,
            boundedSignal,
          );
      return snapshot?.interactionId === interactionId
        && snapshot.status === "pending"
        && (snapshot.expiresAt === null
          || new Date(snapshot.expiresAt).getTime() > this.currentDate().getTime())
        ? "current"
        : "stale";
    } catch {
      return "unknown";
    }
  }

  private requireCronConnection(sourceId: string, actions: boolean): AgentConnection {
    if (this.store.getAgent(sourceId) === undefined) {
      throw new WebConsoleError("agent_not_found", "Agent not found.", 404);
    }
    const connection = this.connections.get(sourceId);
    if (connection === undefined || connection.info.cron?.read !== true) {
      throw new WebConsoleError("cron_unavailable", "Cron operator state is unavailable for this agent.", 409);
    }
    if (actions && connection.info.cron.actions !== true) {
      throw new WebConsoleError(
        "cron_actions_disabled",
        "Cron actions require this agent's authenticated operator capability.",
        403,
      );
    }
    return connection;
  }

  /**
   * Tier-2 admission: the catalog cache, seeded from `modelOptions` keys and
   * appended to by every proxied `/v1/models` page.
   *
   * Both feeds cross an await between deciding what to admit and admitting it,
   * so both name the generation they read. A write whose generation is no
   * longer the one on file is dropped outright rather than filed under the
   * successor: it describes a process that has been replaced, and admitting it
   * is exactly the cross-generation contamination `reconcileModelCatalogCache`
   * exists to prevent. Nothing is created here either -- an entry exists for
   * every discovered source from the moment a refresh reconciles it, and a
   * source with no entry is one discovery has dropped.
   *
   * @returns whether the refs were admitted.
   */
  private admitCatalogRefs(
    sourceId: string,
    generation: string | undefined,
    refs: readonly (readonly [string, CatalogModelRecord])[],
  ): boolean {
    if (generation === undefined) return false;
    const entry = this.modelCatalogCache.get(sourceId);
    if (entry === undefined || entry.generation !== generation) return false;
    for (const [ref, record] of refs) this.admitModelRef(entry.models, ref, record);
    return true;
  }

  /**
   * Bind the cache to the agent process that filled it, and to nothing else.
   * A source id outlives the process behind it: reconfigure an agent and
   * restart it and the next generation advertises a different catalog under
   * the same id. Keyed by id alone, generation 1's ladder judged generation
   * 2's turns and rejected grades the running agent accepts, with no way to
   * clear it short of restarting the console.
   *
   * The single place the cache is scoped, so there is one answer to "whose
   * catalog is this". Runs before the per-agent probes of a refresh, so a seed
   * or a proxied page during that refresh files under the current generation.
   * Sources discovery no longer reports are dropped outright, or a retired
   * agent's refs would accumulate for the life of the process.
   */
  private reconcileModelCatalogCache(
    generations: ReadonlyMap<string, string>,
  ): void {
    for (const sourceId of [...this.modelCatalogCache.keys()]) {
      if (!generations.has(sourceId)) this.modelCatalogCache.delete(sourceId);
    }
    for (const [sourceId, generation] of generations) {
      if (this.modelCatalogCache.get(sourceId)?.generation === generation) continue;
      this.modelCatalogCache.set(sourceId, { generation, models: new Map() });
    }
  }

  private seedModelCatalogFromOptions(
    sourceId: string,
    generation: string,
    modelOptions: Readonly<Record<string, WebModelOption>> | undefined,
  ): void {
    if (modelOptions === undefined) return;
    // `modelOptions` stays the authority for the refs it names, so the seed
    // only records admission; recording a ladder here would shadow it.
    this.admitCatalogRefs(
      sourceId,
      generation,
      Object.keys(modelOptions).map((key) => [key, { source: "shortlist", efforts: undefined }] as const),
    );
  }

  /**
   * A catalog-only web default outlives this process, while the admission cache
   * deliberately does not. Revalidate that one persisted ref against the live
   * generation during discovery so first-use thread creation never depends on
   * a browser having opened the model picker. An exact match is mandatory: a
   * retired ref remains unadmitted even if the search returns close names.
   */
  private async restorePersistedModelAdmission(
    client: OperatorClient,
    sourceId: string,
    generation: string,
    providers: readonly WebAgentProvider[] | undefined,
    signal: AbortSignal,
  ): Promise<void> {
    const model = this.store.getAgent(sourceId)?.runSettings.override?.model;
    if (model === undefined || this.modelCatalogCache.get(sourceId)?.models.has(model) === true) return;
    const target = persistedCatalogTarget(model);
    const boundedSignal = AbortSignal.any([signal, AbortSignal.timeout(INFO_TIMEOUT_MS)]);
    try {
      if (target.kind === "canonical") {
        await this.restorePersistedModelFromProvider(
          client,
          sourceId,
          generation,
          target.provider,
          [target],
          boundedSignal,
        );
        return;
      }

      // Bare ids have no provider address. Keep the cheap global search, but
      // accept only an exact id; if its 100-row fuzzy cap hides the target,
      // traverse the bounded provider window advertised in `/v1/info`.
      const search = await client.models({
        q: target.modelId,
        limit: MODEL_CATALOG_RESTORE_PAGE_SIZE,
        signal: boundedSignal,
      });
      if (this.admitModelPage(sourceId, generation, search, [target])) return;
      for (const provider of new Set((providers ?? []).map((entry) => entry.id))) {
        if (await this.restorePersistedModelFromProvider(
          client,
          sourceId,
          generation,
          provider,
          [target],
          boundedSignal,
        )) return;
      }
    } catch (error) {
      this.options.logger?.debug?.("Persisted web model default could not be revalidated.", {
        sourceId,
        error: errorMessage(error),
      });
    }
  }

  /**
   * The same revalidation for per-conversation overrides that can carry a 1M
   * choice. Whether a stored choice may be dispatched -- or changed -- is
   * judged against the live catalog advertisement, and a restarted console
   * (or a restarted agent) starts with an empty cache: until some browser
   * reopened the picker, a conversation on a catalog-only GPT model silently
   * ran on the standard window and its choice could not be edited.
   *
   * Only the two built-in 1M providers are walked, each with the existing
   * bounded page window, admitting exact persisted refs and nothing else.
   * Every such ref is a target, however old. Each provider succeeds or fails
   * on its own; a failed one is retried after a delay rather than on every
   * refresh, and a ref its live catalog no longer serves stays unadmitted.
   */
  private async restoreThreadModelAdmission(
    client: OperatorClient,
    sourceId: string,
    generation: string,
    signal: AbortSignal,
  ): Promise<void> {
    const entry = this.modelCatalogCache.get(sourceId);
    if (entry === undefined || entry.generation !== generation) return;
    const restore = entry.threadModelRestore ??= new Map();
    const now = this.currentDate().getTime();
    const due = CONTEXT_1M_CATALOG_PROVIDERS.filter((provider) => {
      const state = restore.get(provider);
      return state === undefined || (state !== "done" && state <= now);
    });
    if (due.length === 0) return;
    // The persisted web default has its own revalidation just above.
    const webDefault = this.store.getAgent(sourceId)?.runSettings.override?.model;
    const targets = this.store.context1MCandidateRunModels(sourceId)
      .filter((model) => model !== webDefault && !entry.models.has(model))
      .map(persistedCatalogTarget);
    for (const provider of due) {
      const providerTargets = targets.filter((target) => target.kind === "canonical" && target.provider === provider);
      try {
        if (providerTargets.length > 0) {
          await this.restorePersistedModelFromProvider(
            client,
            sourceId,
            generation,
            provider,
            providerTargets,
            AbortSignal.any([signal, AbortSignal.timeout(INFO_TIMEOUT_MS)]),
          );
        }
        if (this.modelCatalogCache.get(sourceId) === entry) restore.set(provider, "done");
      } catch (error) {
        if (this.modelCatalogCache.get(sourceId) === entry) restore.set(provider, now + MODEL_CATALOG_RESTORE_RETRY_MS);
        this.options.logger?.debug?.("Conversation model overrides could not be revalidated.", {
          sourceId,
          provider,
          error: errorMessage(error),
        });
      }
    }
  }

  private async restorePersistedModelFromProvider(
    client: OperatorClient,
    sourceId: string,
    generation: string,
    provider: string,
    targets: readonly PersistedCatalogTarget[],
    signal: AbortSignal,
  ): Promise<boolean> {
    let cursor: string | undefined;
    const seenCursors = new Set<string>();
    for (let pageIndex = 0; pageIndex < MODEL_CATALOG_RESTORE_PAGE_LIMIT; pageIndex += 1) {
      if (this.modelCatalogCache.get(sourceId)?.generation !== generation) return false;
      const page = await client.models({
        provider,
        ...(cursor === undefined ? {} : { cursor }),
        limit: MODEL_CATALOG_RESTORE_PAGE_SIZE,
        signal,
      });
      if (this.modelCatalogCache.get(sourceId)?.generation !== generation) return false;
      if (this.admitModelPage(sourceId, generation, page, targets)
        && targets.every((target) => this.modelCatalogCache.get(sourceId)?.models.has(catalogTargetReference(target)) === true)) return true;
      const nextCursor = page.truncated ? page.nextCursor : undefined;
      if (nextCursor === undefined || nextCursor.length === 0 || seenCursors.has(nextCursor)) return false;
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }
    return false;
  }

  private admitModelPage(
    sourceId: string,
    generation: string | undefined,
    page: WebModelPage,
    exactTargets?: readonly PersistedCatalogTarget[],
  ): boolean {
    // Exact persisted refs only, by set membership.
    // Keyed by the exact (provider, id) pair: a colon-bearing provider must
    // never collide with a provider plus a colon-bearing model id.
    const exactCanonical = new Set(exactTargets?.flatMap((target) => target.kind === "canonical" ? [JSON.stringify([target.provider, target.modelId])] : []));
    const exactBare = new Set(exactTargets?.flatMap((target) => target.kind === "bare" ? [target.modelId] : []));
    const refs = page.models.flatMap((model) => {
      // The wire carries provider-local ids while every selection surface
      // speaks the canonical `<provider>:<model>` reference. Admit both, or a
      // turn is judged against metadata the page did advertise but under a
      // name nothing ever asks for.
      const reference = model.provider ? `${model.provider}:${model.id}` : model.id;
      const record: CatalogModelRecord = {
        source: "page",
        efforts: advertisedEffortLevels(model),
        advertisement: model,
        canonical: reference,
      };
      if (exactTargets !== undefined && !exactCanonical.has(JSON.stringify([model.provider, model.id]))
        && !exactBare.has(model.id)) return [];
      const entries: (readonly [string, CatalogModelRecord])[] = [[model.id, record]];
      if (reference !== model.id) entries.push([reference, record]);
      return entries;
    });
    return refs.length > 0 && this.admitCatalogRefs(sourceId, generation, refs);
  }

  private admitModelRef(
    entries: Map<string, CatalogModelRecord>,
    ref: string,
    record: CatalogModelRecord,
  ): void {
    const known = entries.get(ref);
    if (known !== undefined) {
      // A page is the live word on what it serves, so its metadata replaces
      // whatever is held -- including replacing a ladder with silence, which
      // is how a re-fetched catalog heals a model whose grades changed. The
      // shortlist seed only records admission and must never shadow a page.
      // A row's canonical reference outranks another row's bare alias that
      // happens to spell the same string (`atlas`+`swift` against `grove`+
      // `atlas:swift`): whichever page arrived last must not decide it.
      // Re-setting an existing key leaves its eviction position alone.
      const aliasOverCanonical = known.canonical === ref && record.canonical !== ref;
      if (record.source === "page" && !aliasOverCanonical) entries.set(ref, record);
      return;
    }
    entries.set(ref, record);
    if (entries.size > MODEL_CATALOG_CACHE_CAP) {
      const oldest = entries.keys().next().value;
      if (oldest !== undefined) entries.delete(oldest);
    }
  }

  /** Resolve dispatch and durable attribution from the same fresh thread snapshot. */
  private resolveTurnSelection(
    threadId: string,
    explicitModel?: string,
    explicitEffort?: string,
    explicitContext1M?: boolean | null,
    inheritRunSettings = true,
  ): {
    readonly thread: WebThread;
    readonly agent: WebAgentSummary;
    readonly model?: string;
    readonly effort?: string;
    readonly context1M?: boolean;
    readonly requestedModel?: string;
    readonly requestedEffort?: string;
  } {
    const thread = this.store.getThread(threadId);
    if (thread === undefined) throw new WebConsoleError("thread_not_found", "Conversation not found.", 404);
    const agent = this.store.getAgent(thread.sourceId);
    if (agent === undefined) {
      throw new WebConsoleError("agent_offline", "This agent is offline. The conversation remains available read-only.", 409);
    }
    const model = explicitModel ?? (inheritRunSettings ? thread.runModel : undefined) ?? undefined;
    const effort = explicitEffort ?? (inheritRunSettings ? thread.runEffort : undefined) ?? undefined;
    this.validateModelAndEffort(thread.sourceId, agent, model, effort);
    this.validateContext1M(thread.sourceId, agent, model, explicitContext1M);
    const context1M = this.supportsContext1M(thread.sourceId, agent, model)
      ? (explicitContext1M === undefined ? (inheritRunSettings ? thread.runContext1M ?? undefined : undefined) : explicitContext1M ?? undefined)
      : undefined;
    const requestedModel = effectiveModelForAgent(agent, model);
    const cached = requestedModel === undefined
      ? undefined
      : this.modelCatalogCache.get(thread.sourceId)?.models.get(requestedModel);
    const requestedEffort = effort ?? inheritedEffortForModel(
      agent,
      requestedModel,
      cached?.advertisement,
      agent.defaultEffort,
    );
    return {
      thread,
      agent,
      ...(model === undefined ? {} : { model }),
      ...(effort === undefined ? {} : { effort }),
      ...(context1M === undefined ? {} : { context1M }),
      ...(requestedModel === undefined ? {} : { requestedModel }),
      ...(requestedEffort === undefined ? {} : { requestedEffort }),
    };
  }

  private supportsContext1M(sourceId: string, agent: WebAgentSummary, model?: string): boolean {
    const selected = effectiveModelForAgent(agent, model);
    if (selected === undefined) return false;
    return (agent.modelOptions?.[selected] ?? this.modelCatalogCache.get(sourceId)?.models.get(selected)?.advertisement)?.supportsContext1M === true;
  }

  private validateContext1M(sourceId: string, agent: WebAgentSummary, model: string | undefined, value: unknown): void {
    if (value == null) return;
    if (typeof value !== "boolean" || !this.supportsContext1M(sourceId, agent, model)) {
      throw new WebConsoleError("invalid_context_1m", "The selected model does not support a 1M context selection.", 400);
    }
  }

  private validateModelAndEffort(
    sourceId: string,
    agent: WebAgentSummary,
    model: string | undefined,
    effort: string | undefined,
    strictModel = false,
  ): void {
    if (model !== undefined && !(strictModel
      ? this.modelStrictlyAdmitted(sourceId, agent, model)
      : this.modelAdmitted(sourceId, agent, model))) {
      throw new WebConsoleError("invalid_model", "This agent did not advertise the selected model.", 400);
    }
    // Both ends resolve a blank selection to the same route -- the browser fell
    // back to the first shortlist entry while this stopped at `defaultModel`,
    // so any `/v1/info` omitting `model` had the picker offering one ladder and
    // this rejecting from another.
    const effectiveModel = effectiveModelForAgent(agent, model);
    // `modelOptions` only ever covers the configured shortlist, so a model
    // reached through the provider catalog has no entry there. `effort-ladder`
    // holds the tiering, and the browser runs the exact same function, so the
    // picker cannot offer a grade this rejects or hide one it accepts.
    const cached = effectiveModel === undefined
      ? undefined
      : this.modelCatalogCache.get(sourceId)?.models.get(effectiveModel);
    const allowedEfforts = effortLevelsForModel(agent, effectiveModel, cached?.efforts);
    if (effort !== undefined && !allowedEfforts.includes(effort)) {
      throw new WebConsoleError("invalid_effort", "This agent did not advertise the selected effort for this model.", 400);
    }
  }

  private modelAdmitted(sourceId: string, agent: WebAgentSummary, model: string): boolean {
    if (this.modelStrictlyAdmitted(sourceId, agent, model)) return true;
    // Tier 3: syntactic `<provider>:<model>` floor. Existing per-conversation
    // selections retain this compatibility path; durable web defaults do not.
    return modelPassesSyntacticFloor(model);
  }

  /**
   * A star names a model by its exact reference: a configured shortlist ref,
   * or the canonical `<provider>:<model>` of a row this generation's catalog
   * advertised. The bare provider-local alias the cache also admits (for
   * existing selections) is not a reference the browser can verify or apply.
   */
  private presetModelAdvertised(sourceId: string, agent: WebAgentSummary, model: string): boolean {
    if (agent.models === undefined ? model === agent.defaultModel : agent.models.includes(model)) return true;
    return this.modelCatalogCache.get(sourceId)?.models.get(model)?.canonical === model;
  }

  private modelStrictlyAdmitted(sourceId: string, agent: WebAgentSummary, model: string): boolean {
    // Tier 1: the configured-route shortlist — unchanged, always allowed.
    if (agent.models === undefined ? model === agent.defaultModel : agent.models.includes(model)) return true;
    // Tier 2: a model reached only through the catalog cache.
    const cached = this.modelCatalogCache.get(sourceId);
    return cached !== undefined && cached.models.has(model);
  }

  private authorizeReplyPart<T extends "attachment" | "mcp_app">(
    threadId: string,
    messageId: string,
    partId: string,
    type: T,
    expires: string,
    token: string,
  ): {
    readonly thread: WebThread;
    readonly part: Extract<WebMessagePart, { type: T }>;
    /** Whole seconds this capability is still good for. */
    readonly remainingSeconds: number;
  } {
    const access = this.replyAccessTokenStatus(threadId, messageId, type, partId, expires, token);
    if (access === "invalid") {
      throw new WebConsoleError("reply_part_not_found", "The reply part is unavailable.", 404);
    }
    const { thread, part } = this.requireReplyPart(threadId, messageId, partId, type);
    this.assertReplyPartRetained(part);
    if (access === "expired") {
      throw new WebConsoleError(
        "reply_access_expired",
        "Reply access expired. Refresh this reply part and try again.",
        410,
      );
    }
    // Answered here rather than at the route, because the SERVICE owns the
    // clock this expiry was signed against -- a route reading `Date.now()`
    // against an injected clock reports a body that may already be cold.
    const remainingMs = Number(expires) * 1_000 - this.currentDate().getTime();
    return { thread, part, remainingSeconds: Math.max(0, Math.floor(remainingMs / 1_000)) };
  }

  private requireReplyPart<T extends "attachment" | "mcp_app">(
    threadId: string,
    messageId: string,
    partId: string,
    type: T,
  ): {
    readonly thread: WebThread;
    readonly message: WebMessage;
    readonly part: Extract<WebMessagePart, { type: T }>;
  } {
    const thread = this.store.getThread(threadId);
    const message = this.store.getMessage(messageId);
    if (thread === undefined || message === undefined || message.threadId !== thread.id) {
      throw new WebConsoleError("reply_part_not_found", "The reply part is unavailable.", 404);
    }
    const matches = message.parts.filter(
      (part): part is Extract<WebMessagePart, { type: T }> => part.type === type && part.id === partId,
    );
    if (matches.length !== 1) {
      throw new WebConsoleError("reply_part_not_found", "The reply part is unavailable.", 404);
    }
    const part = matches[0]!;
    return { thread, message, part };
  }

  private assertReplyPartRetained(part: WebRichReplyPart): void {
    const expiresAt = (part as WebRichReplyPart).expiresAt;
    if (expiresAt !== undefined && Date.parse(expiresAt) <= this.currentDate().getTime()) {
      throw new WebConsoleError("reply_part_expired", "The reply part has expired.", 410);
    }
  }

  private decorateThreadDetail(detail: WebThreadDetail, options: WebTranscriptShape = {}): WebThreadDetail {
    // Backfill: messages that predate this feature, and any turn whose own
    // attempt failed or was interrupted. Idempotent and guarded, so repeated
    // reads of the same thread fetch each image at most once.
    void this.persistReplyImages(detail.thread.id, detail.messages);
    return { ...detail, thread: this.projectThread(detail.thread), messages: this.shapeMessages(detail.messages, options) };
  }

  /**
   * Fold the host's provenance row into the imported-context card.
   *
   * The exact host-owned string is enough to identify this row: no model turn
   * can own it, and the store writes it only for canonical context imports.
   * Filtering independently of its neighbour is intentional, because the two
   * stored rows can straddle a message-page boundary. `?full=1` remains the raw
   * transcript escape hatch and therefore returns both stored rows unchanged.
   */
  private shapeMessages(messages: readonly WebMessage[], options: WebTranscriptShape = {}): WebMessage[] {
    const visible = options.full === true
      ? messages
      : messages.filter((message) => !this.isCronReplyProvenanceMessage(message));
    return visible.map((message) => this.shapeMessage(message, options));
  }

  private isCronReplyProvenanceMessage(message: WebMessage): boolean {
    return message.role === "system"
      && message.turnId === undefined
      && message.parts.length === 1
      && message.parts[0]?.type === "text"
      && message.parts[0].text === AGENT_CONTEXT_IMPORT_SYSTEM_PROVENANCE;
  }

  /**
   * The one boundary every browser-facing message crosses: it mints the
   * short-lived reply capabilities, and it puts the transcript on a diet.
   *
   * Shaping lives HERE and never in the store. The store's parts feed the
   * sidebar preview, the streamed-text split, and the transcript deltas that
   * follow this change, all of which need the payloads whole and the indexes
   * exactly as recorded.
   */
  private shapeMessage(message: WebMessage, options: WebTranscriptShape = {}): WebMessage {
    if (options.full !== true && this.isCronReplyProvenanceMessage(message)) {
      // Individual-message recovery cannot omit its addressed row. An empty
      // projection keeps the raw provenance out of the UI; list reads remove
      // the row altogether through `shapeMessages`.
      return { ...message, parts: [] };
    }
    return { ...message, parts: message.parts.map((part) => this.shapePart(message, part, options)) };
  }

  /**
   * One part, shaped exactly as a read of its message would serve it.
   *
   * A streamed delta puts individual parts on the wire, and they cross the same
   * boundary the transcript does. Reading the rules from one place is what keeps
   * a `set` op and a re-read of the same message from disagreeing about what a
   * tool result contains.
   */
  private shapePart(message: WebMessage, part: WebMessagePart, options: WebTranscriptShape): WebMessagePart {
    if (part.type === "attachment" || part.type === "mcp_app") return this.decorateReplyPart(message, part);
    if (part.type === "restart_proposal") {
      const binding = this.store.restartProposalBinding(message.id, part.id);
      const restartable = binding === undefined || binding.threadId !== message.threadId
        ? { state: "unsupported" as const, reason: "This proposal has no verified agent binding." }
        : this.restartProposalAvailability(binding);
      // Reconstruct from allowlisted fields even on ?full=1: the browser never
      // receives the private source, generation or operation binding.
      return { type: "restart_proposal", id: part.id,
        ...(part.reason === undefined ? {} : { reason: part.reason }), restartable };
    }
    if (part.type === "telemetry" && (part.kind === "continuity_upkeep" || isUpkeepTelemetry(part.event, dataLayers(part.data)))) return shapeTelemetryPart(part);
    // `?full=1` promises whole bodies: a stored reference is read back and
    // verified, and a missing or damaged body is an explicit error.
    if (options.full === true) {
      return part.type === "tool-call" || part.type === "subagent" ? this.store.hydrateToolPayloads(message.id, part) : part;
    }
    if (message.role === "assistant"
      && message.turnId === undefined
      && message.parts.length === 1
      && part.type === "text") {
      return parseCronReplyContext(part.text) ?? part;
    }
    if (part.type === "telemetry") return shapeTelemetryPart(part);
    if (part.type === "tool-call") return shapeToolCallPart(part, this.store.toolPayloadTrust(message.id));
    if (part.type === "subagent") return shapeSubagentPart(part, this.store.toolPayloadTrust(message.id));
    return part;
  }

  /**
   * Keeps the console's own copy of an image the agent published.
   *
   * Reply artifacts are proxied from the agent and never stored, so without this
   * a generated image dies at the agent's retention deadline and shows broken
   * whenever that agent is stopped. Raster types, SVG, HTML, PDF and audio.
   * SVG, HTML and PDF are kept as a `document`, so the upload route keeps
   * serving them as an octet-stream download; the browser shows an SVG through a
   * typed Blob in an `<img>`, where its scripts never run, an HTML visual only
   * through the separate sandboxed `/visual` route, and a PDF by drawing its
   * bytes itself. Audio is a `document` the route serves as audio, in ranges,
   * which is what lets a player start it without downloading it first.
   *
   * Entirely best-effort. Every failure leaves the part on its existing
   * capability path, because a stored copy is an optimisation and a turn must
   * never fail over one.
   */
  private async persistReplyImages(threadId: string, messages: readonly WebMessage[]): Promise<void> {
    for (const message of messages) {
      for (const part of message.parts) {
        if (part.type !== "attachment") continue;
        const mediaType = part.mediaType.toLowerCase();
        if (!REPLY_IMAGE_MEDIA_TYPES.has(mediaType) && mediaType !== REPLY_SVG_MEDIA_TYPE && mediaType !== REPLY_PDF_MEDIA_TYPE
          && !isVisualMediaType(mediaType) && !REPLY_AUDIO_MEDIA_TYPES.has(mediaType)) continue;
        if (part.sizeBytes > DEFAULT_AGENT_ATTACHMENT_MAX_BYTES) continue;
        if (this.store.storedReplyAttachment(message.id, part.id) !== undefined) continue;
        const key = WebStore.replyAttachmentId(message.id, part.id);
        if (this.persistingReplyImages.has(key)) continue;
        this.persistingReplyImages.add(key);
        try {
          await this.persistReplyImage(threadId, message, part);
          // A player can only be pointed at a copy it has heard of: an open
          // console reads the message again and finds its address.
          if (REPLY_AUDIO_MEDIA_TYPES.has(mediaType) && this.store.storedReplyAttachment(message.id, part.id) !== undefined) {
            this.emit("message.changed", threadId, { messageId: message.id, updatedAt: message.updatedAt });
          }
        } catch (error) {
          this.options.logger?.debug?.("Web reply image was not persisted.", {
            threadId,
            messageId: message.id,
            partId: part.id,
            error: errorMessage(error),
          });
        } finally {
          this.persistingReplyImages.delete(key);
        }
      }
    }
  }

  private async persistReplyImage(
    threadId: string,
    message: WebMessage,
    part: Extract<WebMessagePart, { type: "attachment" }>,
  ): Promise<void> {
    const thread = this.store.getThread(threadId);
    if (thread === undefined) return;
    const connection = this.connections.get(thread.sourceId);
    if (connection === undefined || connection.info.replyAttachments?.version !== 1) return;

    const response = await connection.client.replyArtifact(
      this.conversationIdForThread(thread.id),
      {
        type: "attachment",
        id: part.id,
        reference: { scheme: "mono-agent-artifact", id: part.artifactId },
        name: part.name,
        mediaType: part.mediaType,
        sizeBytes: part.sizeBytes,
        integrityId: part.integrityId,
        ...(part.expiresAt === undefined ? {} : { expiresAt: part.expiresAt }),
      },
    );
    if (!response.ok || response.body === null) return;
    const bytes = Buffer.from(await response.arrayBuffer());

    // The same pair the browser checks before handing a download to the user. A
    // copy that fails either is not written at all, so a corrupt artifact can
    // never be served from a stable URL that outlives its source.
    if (bytes.byteLength !== part.sizeBytes) return;
    const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
    if (digest !== part.integrityId.toLowerCase()) return;

    const storageName = `${randomUUID()}.bin`;
    const destination = this.store.attachmentPath({ storageName });
    const staging = `${destination}.partial-${randomUUID()}`;
    await writeFile(staging, bytes, { mode: 0o600 });
    try {
      await rename(staging, destination);
    } catch (error) {
      await unlink(staging).catch(() => undefined);
      throw error;
    }
    try {
      this.store.recordReplyAttachment({
        threadId: thread.id,
        messageId: message.id,
        partId: part.id,
        name: part.name,
        contentType: part.mediaType,
        sizeBytes: bytes.byteLength,
        storageName,
        kind: REPLY_IMAGE_MEDIA_TYPES.has(part.mediaType.toLowerCase()) ? "image" : "document",
      });
    } catch (error) {
      await unlink(destination).catch(() => undefined);
      throw error;
    }
  }

  private decorateReplyPart(message: WebMessage, part: WebRichReplyPart): WebRichReplyPart {
    // A durable copy is resolved before the retention gate below, because
    // outliving that deadline is the entire reason it was kept.
    const stored = part.type === "attachment"
      ? this.store.storedReplyAttachment(message.id, part.id)
      : undefined;
    const storedUrl = stored === undefined
      ? {}
      : { storedUrl: `/api/v1/uploads/${encodeURIComponent(stored.id)}/content` } as const;
    const now = this.currentDate().getTime();
    const retentionDeadline = part.expiresAt === undefined
      ? Number.POSITIVE_INFINITY
      : Date.parse(part.expiresAt);
    // From the bucket, not from this instant. A retention deadline that binds is
    // already a fixed value and is left exactly as it is.
    const bucketStart = Math.floor(now / REPLY_ACCESS_BUCKET_MS) * REPLY_ACCESS_BUCKET_MS;
    const expiresAt = Math.min(bucketStart + REPLY_ACCESS_TTL_MS, retentionDeadline);
    if (!Number.isFinite(expiresAt) || expiresAt <= now) {
      return part.type === "attachment" ? { ...part, ...storedUrl } : part;
    }
    const expires = String(Math.floor(expiresAt / 1_000));
    const token = this.replyAccessToken(message.threadId, message.id, part.type, part.id, expires);
    const base = `/api/v1/threads/${encodeURIComponent(message.threadId)}`
      + `/messages/${encodeURIComponent(message.id)}`;
    const query = new URLSearchParams({ expires, token }).toString();
    return part.type === "attachment"
      ? {
          ...part,
          ...storedUrl,
          contentUrl: `${base}/reply-attachments/${encodeURIComponent(part.id)}/content?${query}`,
        }
      : {
          ...part,
          resourceUrl: `${base}/mcp-apps/${encodeURIComponent(part.id)}?${query}`,
          bridgeUrl: `${base}/mcp-apps/${encodeURIComponent(part.id)}/requests?${query}`,
        };
  }

  private replyAccessToken(
    threadId: string,
    messageId: string,
    type: "attachment" | "mcp_app",
    partId: string,
    expires: string,
  ): string {
    return createHmac("sha256", this.replyAccessKey)
      .update(["v1", threadId, messageId, type, partId, expires].join("\0"))
      .digest("base64url");
  }

  private replyAccessTokenStatus(
    threadId: string,
    messageId: string,
    type: "attachment" | "mcp_app",
    partId: string,
    expires: string,
    supplied: string,
  ): "valid" | "expired" | "invalid" {
    if (!/^\d{10,13}$/u.test(expires) || !/^[A-Za-z0-9_-]{43}$/u.test(supplied)) return "invalid";
    const expiresMs = Number(expires) * 1_000;
    if (!Number.isSafeInteger(expiresMs)) return "invalid";
    const expected = Buffer.from(this.replyAccessToken(threadId, messageId, type, partId, expires), "utf8");
    const candidate = Buffer.from(supplied, "utf8");
    if (candidate.byteLength !== expected.byteLength || !timingSafeEqual(candidate, expected)) return "invalid";
    const now = this.currentDate().getTime();
    if (expiresMs > now + REPLY_ACCESS_TTL_MS + 1_000) return "invalid";
    return expiresMs <= now ? "expired" : "valid";
  }

  private conversationIdForThread(threadId: string): string {
    return this.store.cronConversationIdForThread(threadId) ?? `web:${threadId}`;
  }

  private currentDate(): Date {
    return this.options.clock?.() ?? new Date();
  }

  private announcePushEvent(logicalKey: string): void {
    const event = this.store.webPushEventByLogicalKey(logicalKey);
    if (event === undefined) return;
    this.pushDispatcher.wake();
    if (event.kind === "test" || event.threadId === undefined) return;
    this.emit("push.pending", event.threadId, {
      eventId: event.id,
      threadId: event.threadId,
      ackToken: this.pushAckToken(event.id),
    });
  }

  private pushAckToken(eventId: string): string {
    return createHmac("sha256", this.pushAckKey).update(eventId).digest("base64url").slice(0, 32);
  }

  private validPushAckToken(eventId: string, supplied: string): boolean {
    if (!/^[A-Za-z0-9_-]{32}$/u.test(supplied)) return false;
    const expected = Buffer.from(this.pushAckToken(eventId), "utf8");
    const candidate = Buffer.from(supplied, "utf8");
    return candidate.byteLength === expected.byteLength && timingSafeEqual(candidate, expected);
  }

  private activeReservedUploadBytes(): number {
    let total = 0;
    for (const bytes of this.activeUploads.values()) total += bytes;
    return total;
  }
}

function abortableDelay(delayMs: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolvePromise) => {
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolvePromise();
    };
    const timer = setTimeout(done, delayMs);
    timer.unref();
    signal.addEventListener("abort", done, { once: true });
  });
}

function isFuturePendingAsk(snapshot: ChannelAskSnapshot, now: Date): boolean {
  if (snapshot.status !== "pending") return false;
  if (snapshot.expiresAt === null) return true;
  const expiresAt = new Date(snapshot.expiresAt).getTime();
  return Number.isFinite(expiresAt) && expiresAt > now.getTime();
}

const STREAM_FLUSH_INTERVAL_MS = 50;
const ASK_PUSH_DELIVERY_TTL_MS = 24 * 60 * 60 * 1_000;

class WebTurnCancellation extends Error {
  constructor(readonly kind: "user" | "shutdown", message: string) {
    super(message);
    this.name = "WebTurnCancellation";
  }
}

export class StreamFrameCoalescer {
  private intervalMs = STREAM_FLUSH_INTERVAL_MS;
  private pending: AgentStreamWireFrame[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private tail: Promise<void> = Promise.resolve();
  private failure: unknown;
  private closed = false;

  constructor(
    private readonly persist: (frames: readonly AgentStreamWireFrame[]) => Promise<number>,
    private readonly onFailure: (error: unknown) => void,
  ) {}

  push(frame: AgentStreamWireFrame): void {
    if (this.failure !== undefined) throw this.failure;
    if (this.closed) return;
    this.pending.push(frame);
    if (this.timer === undefined) {
      this.timer = setTimeout(() => {
        this.timer = undefined;
        void this.flush().catch((error: unknown) => {
          this.failure = error;
          this.onFailure(error);
        });
      }, this.intervalMs);
      this.timer.unref();
    }
  }

  async flush(): Promise<void> {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    const frames = this.pending;
    this.pending = [];
    if (frames.length > 0) {
      this.tail = this.tail.then(async () => {
        const started = performance.now();
        const bytes = await this.persist(frames);
        // Ordinary replies stay at 50 ms. Large snapshots buy idle time (4x
        // persistence cost, or 50 ms per MiB), capped at 250 ms batching latency.
        // The cap is a scheduling bound, not a promise that synchronous I/O is fast.
        const duration = performance.now() - started;
        this.intervalMs = Math.min(250, Math.max(STREAM_FLUSH_INTERVAL_MS,
          Math.ceil(duration * 4), Math.ceil(bytes / (1024 * 1024)) * 50));
      });
    }
    await this.tail;
    if (this.failure !== undefined) throw this.failure;
  }

  close(): void {
    this.closed = true;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }
}

interface BudgetWaiter {
  readonly weight: number;
  readonly resolve: (release: () => void) => void;
  readonly reject: (error: unknown) => void;
  readonly signal: AbortSignal;
  readonly onAbort: () => void;
}

/** FIFO weighted semaphore: zero-weight text turns bypass attachment memory pressure. */
export class WeightedTurnBudget {
  private used = 0;
  private readonly queue: BudgetWaiter[] = [];

  constructor(private readonly capacity: number, private readonly maxQueue: number) {
    if (!Number.isSafeInteger(capacity) || capacity <= 0 || !Number.isSafeInteger(maxQueue) || maxQueue < 0) {
      throw new TypeError("Weighted turn budget requires positive capacity and a non-negative queue bound.");
    }
  }

  acquire(weight: number, signal: AbortSignal): Promise<() => void> {
    if (!Number.isSafeInteger(weight) || weight < 0 || weight > this.capacity) {
      return Promise.reject(new WebConsoleError("attachment_turn_capacity", "Attachment turn exceeds the active memory budget.", 429));
    }
    if (signal.aborted) return Promise.reject(signal.reason ?? new Error("Turn cancelled."));
    if (weight === 0) return Promise.resolve(() => undefined);
    if (this.queue.length === 0 && this.used + weight <= this.capacity) {
      return Promise.resolve(this.grant(weight));
    }
    if (this.queue.length >= this.maxQueue) {
      return Promise.reject(new WebConsoleError("attachment_turn_queue_full", "Too many attachment turns are waiting.", 429));
    }
    return new Promise<() => void>((resolvePromise, reject) => {
      const waiter: BudgetWaiter = {
        weight,
        resolve: resolvePromise,
        reject,
        signal,
        onAbort: () => {
          const index = this.queue.indexOf(waiter);
          if (index >= 0) this.queue.splice(index, 1);
          reject(signal.reason ?? new Error("Turn cancelled."));
          this.drain();
        },
      };
      signal.addEventListener("abort", waiter.onAbort, { once: true });
      this.queue.push(waiter);
    });
  }

  private grant(weight: number): () => void {
    this.used += weight;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.used -= weight;
      this.drain();
    };
  }

  private drain(): void {
    for (;;) {
      const next = this.queue[0];
      if (next === undefined || this.used + next.weight > this.capacity) return;
      this.queue.shift();
      next.signal.removeEventListener("abort", next.onAbort);
      next.resolve(this.grant(next.weight));
    }
  }
}

/**
 * The identity of the agent PROCESS behind a source id. `sourceId` is stable
 * across restarts by design, so the pid and `startedAt` scope everything the
 * running process told us. The operator endpoint is deliberately excluded: one
 * live process can republish it after a transient channel-status omission or a
 * port move, and neither event invalidates its retained summary or model catalog.
 * `updatedAt` is excluded because every heartbeat moves it.
 *
 * This is what the model catalog cache, probe-failure budget, and
 * `WebAgentSummary.generation` are scoped to. A separate endpoint-bearing digest
 * below fences cached clients, because endpoint churn is harmless to a summary
 * but must always retire an `OperatorClient` bound to the old address.
 *
 * Hashed because the token goes on the wire and the console has no reason to
 * expose a pid. Parts are length-prefixed rather than concatenated or joined by
 * a delimiter, and hashed as UTF-16 code units: that preserves the exact tuple
 * even for accepted strings containing separators or unpaired surrogates.
 */
export function agentGeneration(agent: DiscoveredOperatorAgent): string {
  return agentIdentityDigest([
    String(agent.source.pid ?? ""),
    agent.source.startedAt,
  ]);
}

/** The stricter process-plus-endpoint identity carried only by cached clients. */
function agentConnectionGeneration(agent: DiscoveredOperatorAgent, baseUrl: string): string {
  return agentIdentityDigest([
    baseUrl,
    String(agent.source.pid ?? ""),
    agent.source.startedAt,
  ]);
}

function agentIdentityDigest(parts: readonly string[]): string {
  return createHash("sha256")
    .update(parts.map((part) => `${String(part.length)}:${part}`).join(""), "utf16le")
    .digest("hex")
    .slice(0, 16);
}

function offlineSummary(agent: DiscoveredOperatorAgent, generation: string): WebAgentSummary {
  return {
    sourceId: agent.source.sourceId,
    generation,
    label: agent.source.label,
    status: "offline",
    pinned: false,
    health: agent.source.health,
    supportsAttachments: false,
    runSettings: configRunSettings(),
    updatedAt: agent.source.updatedAt,
  };
}

function configRunSettings(model?: string, effort?: string): WebAgentSummary["runSettings"] {
  return {
    config: {
      ...(model === undefined ? {} : { model }),
      ...(effort === undefined ? {} : { effort }),
    },
    override: null,
    effective: {
      ...(model === undefined ? {} : { model }),
      modelSource: "config",
      ...(effort === undefined ? {} : { effort }),
      effortSource: "config",
    },
  };
}

function collectEfforts(info: OperatorInfo): readonly string[] {
  // Older operator schemas do not advertise per-model metadata. Match the TUI
  // picker in that case: cloud/unknown models use the canonical global effort
  // ladder rather than treating only the current default as selectable.
  if (info.modelOptions === undefined) return EFFORT_LEVELS;
  const models = info.models ?? (info.model === undefined ? [] : [info.model]);
  // Same rule as every other effort decision, so the union an agent advertises
  // cannot disagree with what a turn on one of those models may carry.
  return [...new Set(models.flatMap((model) => effortLevelsForModel(info, model, undefined)))];
}

/**
 * Tier 3: the syntactic floor. `@mono-agent/web` may not import pi-ai, so this
 * cannot be authoritative -- the agent is. It exists to reject obvious garbage,
 * and it must not be looser than the runtime parser, or a reference the console
 * accepts is silently ignored and the turn runs on the default model instead.
 */
function modelPassesSyntacticFloor(model: string): boolean {
  const separator = model.indexOf(":");
  if (separator <= 0 || separator >= model.length - 1) return false;
  const provider = model.slice(0, separator);
  const rest = model.slice(separator + 1);
  // Provider ids are lowercase kebab/alphanumeric; the model half may carry
  // further colons and slashes but must not be blank or padded.
  return /^[a-z0-9][a-z0-9-]*$/u.test(provider) && rest.trim() === rest && rest.trim().length > 0;
}

function normalizeFilename(value: string): string {
  const withoutPath = value.replace(/\\/gu, "/").split("/").at(-1)?.trim() ?? "";
  const normalized = withoutPath.replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, "").replace(/[<>:"|?*]/gu, "_").trim();
  if (!normalized || /^\.+$/u.test(normalized)) {
    throw new WebConsoleError("invalid_attachment_name", "Attachment filename is invalid.", 400);
  }
  // Keep the useful end of long names, without splitting surrogate pairs.
  const chars = Array.from(normalized);
  return chars.length <= 255 ? normalized : [...chars.slice(0, 190), "_", ...chars.slice(-64)].join("");
}
