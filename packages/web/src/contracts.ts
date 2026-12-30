import type { BrowserReadiness, CapabilitySetupSnapshot } from "@mono-agent/channel-operator/client";
export type WebCapabilitySetupSnapshot = CapabilitySetupSnapshot;
export type WebBrowserReadiness = BrowserReadiness;
import {
  AGENT_LIVE_INPUT_MAX_MESSAGES,
  type AgentReplyMcpAppPart,
  type BuildIdentity,
  type AgentReplyPartFailure,
  type CronOperatorHealth,
  type CronOperatorJob,
  type CronOperatorOverview,
  type CronOperatorRun,
  type CronOperatorRunBase,
  type CronOperatorRunDetail,
  type CronOperatorRunPage,
  type CronOperatorRunStatus,
  type CronOperatorRunSummary,
  type CronOperatorRunTrigger,
  type CronOperatorRunTruncatedField,
  type SessionToolHistoryEventMetadata,
  type ProcessJobProjection,
  type SubagentRoleTurn,
  type SubagentThought,
} from "@mono-agent/contracts";

/** Machine-readable discovery contract consumed by local ACP clients such as Worklab. */
export const ACP_BRIDGE_DISCOVERY_SCHEMA = "mono-agent.acp-discovery.v1" as const;
export const ACP_BRIDGE_SOURCE_SCHEMA = "mono-agent.acp-source.v1" as const;
export const ACP_BRIDGE_VERSION = 1 as const;
export const ACP_PROTOCOL_VERSION = 1 as const;

export type AcpBridgeSourceHealth = "running" | "stale" | "stopped" | "failed";

export interface AcpBridgeSourceDescriptor {
  readonly schema: typeof ACP_BRIDGE_SOURCE_SCHEMA;
  /** Version published by this running source; clients compare it with ACP_BRIDGE_VERSION. */
  readonly bridgeVersion: number;
  /** ACP protocol version published by this running source. */
  readonly protocolVersion: number;
  readonly installedVersion: string;
  readonly sourceId: string;
  readonly label: string;
  readonly health: AcpBridgeSourceHealth;
  readonly compatible: boolean;
  readonly workspace: {
    readonly path: string;
    readonly owner: "agent";
  };
  readonly ownership: {
    readonly configuration: "agent";
    readonly workspace: "agent";
    readonly mcp: "agent";
  };
  readonly constraints: {
    readonly promptContent: readonly ["text", "resource_link"];
    readonly clientMcp: false;
    readonly clientFilesystem: false;
    readonly clientTerminal: false;
    readonly attachments: false;
    readonly additionalDirectories: false;
  };
  readonly warnings: readonly string[];
}

export interface AcpBridgeDiscovery {
  readonly schema: typeof ACP_BRIDGE_DISCOVERY_SCHEMA;
  readonly bridgeVersion: typeof ACP_BRIDGE_VERSION;
  readonly protocolVersion: typeof ACP_PROTOCOL_VERSION;
  readonly sources: readonly AcpBridgeSourceDescriptor[];
}

/** Version of the browser-facing JSON and SSE contract. */
export const WEB_API_VERSION = 1 as const;

export { WEB_THEMES, DEFAULT_WEB_THEME, WEB_CONSOLE_NAME_MAX_CHARACTERS } from "./appearance-contract.js";
export type { WebTheme } from "./appearance-contract.js";
import type { WebTheme } from "./appearance-contract.js";

/**
 * How many running conversations {@link WebActiveThreads} carries.
 *
 * A dashboard section, not a page: the cards fold behind a per-agent "more"
 * control long before fifty of them, and the counts beside them are exact
 * whatever this is. Raising it costs every connected console one bigger
 * response per event.
 */
export const WEB_ACTIVE_THREAD_LIMIT = 50;
export const WEB_MAX_FILES_PER_TURN = 10;
export const WEB_MAX_TURN_ATTACHMENT_BYTES = 200 * 1024 * 1024;
export const WEB_STAGED_UPLOAD_TTL_MS = 24 * 60 * 60 * 1000;
export const WEB_MAX_STAGED_UPLOAD_BYTES = 256 * 1024 * 1024;
export const WEB_MAX_STAGED_UPLOADS = 100;
export const WEB_MAX_CONCURRENT_UPLOADS = 4;
export const WEB_MAX_ACTIVE_ATTACHMENT_TURN_BYTES = 64 * 1024 * 1024;
export const WEB_MAX_QUEUED_ATTACHMENT_TURNS = 32;
export const WEB_MAX_TURN_TEXT_CHARACTERS = 200_000;
export const WEB_MAX_LIVE_INPUTS_PER_THREAD = AGENT_LIVE_INPUT_MAX_MESSAGES;
export { WEB_MAX_RUN_PRESETS } from "./run-presets.js";
/** Canonical upper bound on a project name, counted in characters. */
export const WEB_MAX_PROJECT_NAME_CHARACTERS = 120;
/** Canonical upper bound on a project's free-text context, counted in characters. */
export const WEB_MAX_PROJECT_CONTEXT_CHARACTERS = 4_000;

export type WebAgentStatus = "online" | "offline" | "degraded";
export type WebThreadNotificationTriggerKind = "cron" | "webhook";
export type WebNotificationTriggerKind = WebThreadNotificationTriggerKind | "job";

export type WebThreadTrigger =
  | { readonly kind: "webhook" }
  | {
      readonly kind: "cron";
      readonly jobId?: string;
      /** False keeps historical channel history visible after the job leaves config. */
      readonly configured?: boolean;
    };

export interface WebCronCapability {
  readonly read: boolean;
  readonly actions: boolean;
}

export interface WebModelOption {
  readonly effortLevels?: readonly string[];
  /** Configured fallback effort; null means provider default. */
  readonly effort?: string | null;
  readonly reasoning?: boolean;
  readonly reasoningMode?: string;
  readonly label?: string;
  readonly contextWindow?: number;
  readonly supportsContext1M?: true;
  readonly context1M?: boolean;
}

export type WebRunSettingSource = "config" | "override";

/** Config defaults, optional web-console overrides, and the effective values for new conversations. */
export interface WebAgentRunSettings {
  readonly config: {
    readonly model?: string;
    readonly effort?: string;
    readonly context1M?: boolean;
  };
  readonly override: {
    readonly model?: string;
    readonly effort?: string;
    readonly context1M?: boolean;
  } | null;
  readonly effective: {
    readonly model?: string;
    readonly modelSource: WebRunSettingSource;
    readonly effort?: string;
    readonly context1M?: boolean;
    readonly effortSource: WebRunSettingSource;
    readonly context1MSource?: WebRunSettingSource;
  };
}

/**
 * One starred run preset: a concrete model, its reasoning grade and the
 * context-window choice, saved per agent by this console.
 *
 * `effort: null` means "no explicit grade" (the model's inherited default),
 * which is different from `"none"`, an actual grade. `context1M: false` means
 * Standard, including on models that never offer a 1M window.
 */
export interface WebRunPreset {
  readonly model: string;
  readonly effort: string | null;
  readonly context1M: boolean;
}

export interface WebAgentRestartSupport {
  readonly supported: boolean;
  readonly reason?: string;
}

export type WebAgentRestartStage = "requesting" | "restarting" | "back_online";
export type WebAgentRestartOutcome = "success" | "failure" | "not_confirmed";
/** Secret-free, reload-safe operation status; 202 acceptance is not success. */
export interface WebAgentRestartOperation {
  readonly id: string;
  readonly sourceId: string;
  readonly stage: WebAgentRestartStage;
  readonly outcome?: WebAgentRestartOutcome;
  readonly reason?: string;
  readonly requestedAt: string;
  readonly deadline: string;
  /** Count from web-owned in-flight turns only; never an admission fence. */
  readonly approximateRunningTurns?: number;
}

export interface WebAgentSummary {
  /** Live build identity from the matching process generation. */
  readonly build?: BuildIdentity;
  readonly sourceId: string;
  /**
   * Opaque token for the agent PROCESS this summary describes: stable while
   * that process lives, different once it is replaced. Additive, and additive
   * only -- no client is required to read it.
   *
   * A source id outlives the process behind it, so anything a client caches
   * per agent (the `/v1/models` pages the model picker fetches, above all)
   * outlives the catalog that filled it. The console's server already scopes
   * its own catalog cache this way; before this field the browser had nothing
   * generation-shaped to observe at all -- no pid, no start time, and an
   * `updatedAt` that is a discovery heartbeat -- so a tab kept offering a
   * restarted agent's retired models until it was reloaded.
   *
   * Absent on any summary not built from a live discovery pass.
   */
  readonly generation?: string;
  readonly label: string;
  readonly status: WebAgentStatus;
  readonly pinned?: boolean;
  /** Current console-owned agent image, on this console’s origin. */
  readonly logoUrl?: string;
  readonly health?: string;
  readonly supportsAttachments: boolean;
  readonly supportsUploadStreams?: true;
  /**
   * Agent operator exposes Pi provider authentication v1. The operator client
   * serves current agents keylessly, forwarding a legacy bearer to older agents
   * for one release only.
   *
   * Usability is projected from the live connection's `/v1/info`; a stored bit
   * is presentation state, never authorization to call the agent.
   */
  /** Current live capability; old/malformed and offline producers fail closed. */
  readonly restart?: WebAgentRestartSupport;
  readonly supportsProviderAuth?: true;
  readonly supportsManualCompaction?: true;
  /** Agent and console have the private saved-summary read capability. */
  readonly supportsCompactionPreview?: true;
  /** Ephemeral UI invalidation tag. Random, non-authorizing and unrelated to any credential. */
  readonly compactionPreviewGeneration?: string;
  readonly supportsCapabilitySetup?: true;
  /** Freshness fence of the live, verified loopback adapter; not a credential. */
  readonly browserCheckInstance?: string;
  /** Public operator freshness fence, never a dispatch credential. */
  readonly browserIntentInstance?: string;
  /**
   * Present when this live agent accepts Use Computer selections. `configured`
   * reflects `tools.computerUse` only: not driver installation, OS permission
   * or readiness. Absent on older agents, which never receive the selection.
   */
  readonly computerUse?: { readonly configured: boolean };
  /** Present when this live agent accepts agent-started access. Not a grant. */
  readonly agentEntry?: { readonly version: 1 };
  /** Accepts a negotiated first-use choice between Chrome and isolated. */
  readonly chromeEntry?: { readonly version: 1 };
  readonly supportsCapabilityActions?: true;
  readonly agentSettingsVersion?: 1;
  readonly agentSettingsV2Groups?: readonly import("@mono-agent/channel-operator/client").SettingsV2Group[];
  /** The Scheduled jobs settings group; requested with `X-Mono-Agent-Settings-Cron: 1`. */
  readonly agentSettingsV2Cron?: true;
  /** The Webhook endpoints settings group; requested with `X-Mono-Agent-Settings-Webhook-Endpoints: 1`. */
  readonly agentSettingsV2WebhookEndpoints?: true;
  /** The agent offers the Helpers group: shared profile defaults and typed ProcessJobs limits. */
  readonly agentSettingsV2Helpers?: true;
  readonly supportsCredentialSetup?: true;
  readonly supportsProviderUsage?: true;
  readonly supportsProviderUsageRefresh?: true;
  readonly supportsProviderUsageHistory?: true;
  readonly supportsProviderUsageHistoryClear?: true;
  /** Additive explicit live-check action; passive status remains traffic-free. */
  readonly supportsProviderAuthChecks?: true;
  readonly models?: readonly string[];
  readonly defaultModel?: string;
  readonly defaultEffort?: string;
  readonly efforts?: readonly string[];
  readonly modelOptions?: Readonly<Record<string, WebModelOption>>;
  /** Web-console-owned defaults copied into conversations created after they are saved. */
  readonly runSettings: WebAgentRunSettings;
  /**
   * Starred run presets in the order they were starred, at most
   * {@link WEB_MAX_RUN_PRESETS}. Console-owned and shared by every device on
   * this console. A server that supports presets always sends the field, `[]`
   * included; absence means the server predates presets, not an empty list.
   * A saved preset is not proof the agent still advertises its model.
   */
  readonly runPresets?: readonly WebRunPreset[];
  /**
   * Providers this agent supports. `models`/`modelOptions` stay the configured
   * shortlist; this is what the selector groups and filters by, and what tells
   * a client which providers are worth requesting a `/v1/models` page for.
   * Absent when the agent predates the provider catalog.
   */
  readonly providers?: readonly WebAgentProvider[];
  /** Absent when the addressed agent predates first-class cron operator routes. */
  readonly cron?: WebCronCapability;
  readonly supportsAskById?: boolean;
  /**
   * Conversations of THIS agent with work in flight, fleet-wide.
   *
   * The same aggregate {@link WebActiveThreads.runningCounts} carries, counted
   * over the whole qualifying set rather than over the capped listing, and
   * supplied on every bootstrap summary -- so a console drawing a badge per
   * agent never has to infer one from the conversations it happens to hold.
   *
   * Absent on summaries an older server built and on the ones a discovery pass
   * or a pin writes back, which describe a capability rather than a moment.
   */
  readonly runningCount?: number;
  readonly updatedAt: string;
}

export type {
  ProviderAuthCheckResult,
  ProviderAuthCheckSessionSnapshot,
  ProviderAuthCheckStartInput,
  ProviderAuthMethod,
  ProviderAuthPrompt,
  ProviderAuthProviderStatus,
  ProviderAuthSessionInput,
  ProviderAuthSessionSnapshot,
  ProviderAuthSessionStartInput,
  ProviderAuthStatusSnapshot,
  ProviderAuthUsage,
} from "@mono-agent/contracts";
export type WebSkillAvailability = "inlined" | "on-demand" | "unavailable";
export type WebSkillUnavailableReason = "not-selected" | "read-skill-disabled" | "unsupported-name";

export interface WebSkillInfo {
  readonly name: string;
  readonly description: string;
  readonly availability: WebSkillAvailability;
  readonly reference?: string;
  readonly unavailableReason?: WebSkillUnavailableReason;
}

export type WebSkillRegistry =
  | {
      readonly status: "ready";
      readonly items: readonly WebSkillInfo[];
      readonly total: number;
      readonly truncated?: true;
    }
  | {
      readonly status: "error" | "unsupported" | "offline";
      readonly items: readonly [];
    };

export type WebRunStatus =
  | "idle"
  | "running"
  | "complete"
  | "failed"
  | "cancelled"
  | "interrupted";

export interface WebRunSelection {
  readonly model?: string;
  readonly effort?: string;
}

export interface WebRunExecution extends WebRunSelection {
  readonly effectiveEffort?: string;
}

export interface WebRunTransition {
  readonly from: string;
  readonly to: string;
  readonly attemptIndex?: number;
  readonly reason?: string;
}

export interface WebRunRetry {
  readonly model?: string;
  readonly retryIndex?: number;
  readonly attempts?: number;
  readonly reason?: string;
}

export interface WebRunAttribution {
  readonly requested: WebRunSelection;
  readonly attempted?: WebRunExecution;
  readonly executed?: WebRunExecution;
  readonly disposition: "requested" | "fallback" | "unknown";
  readonly transitions: readonly WebRunTransition[];
  readonly retries: readonly WebRunRetry[];
  readonly truncated?: true;
}

/**
 * The little a status line can honestly say about a turn that is still going.
 *
 * Derived from the retained parts of the running foreground turn's assistant
 * message and from nothing else -- no agent is polled for it, and no counter is
 * kept beside the transcript. What is NOT here is deliberate: a
 * provider-neutral "step" ordinal, an estimate of how much longer, a token or
 * context percentage, and any accounting of the calls a subagent made. Each of
 * those either does not exist across runtimes or would be a number the console
 * cannot stand behind.
 */
export interface WebRunActivity {
  readonly upkeep?: WebUsageSlice & { readonly operations: number; readonly models: readonly string[] };
  /**
   * Retained TOP-LEVEL tool calls, each counted once.
   *
   * Model steps are not tool calls and are not counted. A delegation's own
   * calls belong to the subagent group that owns them and are not counted
   * either -- concurrent subagents interleave, so a flat total would be a
   * number with no owner.
   */
  readonly toolCallCount: number;
  /**
   * `asking` iff a retained AskUser tool call is still running.
   *
   * That is the one interruption the console can name from the transcript
   * alone. It is NOT a claim about approvals, permission prompts or any other
   * pending interaction: those are not tool calls and leave nothing retained to
   * read.
   */
  readonly phase: "working" | "asking";
  /**
   * The latest cumulative run cost the runtime reported, in USD.
   *
   * Absent when no cost was observed; null when the reported total is unknown.
   * Browser wire/storage omits null and sends `costUnknown: true` instead.
   * Invalid numeric samples are not observations; a priced zero remains zero.
   */
  readonly cumulativeUsd?: number | null;
  readonly knownCostUsd?: number;
  readonly costUnknown?: true;
}

export type WebCancelOrigin = "user-stop" | "client-disconnect" | "client-reconnect" | "service-shutdown" | "api";

export interface WebRunState {
  readonly context1M?: boolean;
  readonly cancelOrigin?: WebCancelOrigin;
  readonly id?: string;
  readonly status: WebRunStatus;
  readonly startedAt?: string;
  readonly finishedAt?: string;
  /** Previous meaningful outcome when this completion was a silent host-only wake. */
  readonly lastOutcome?: { readonly status: WebRunStatus; readonly finishedAt?: string } | null;
  readonly error?: { readonly code?: string; readonly message: string };
  readonly model?: string;
  readonly effort?: string;
  readonly attribution?: WebRunAttribution;
  /**
   * Present ONLY while this run is the foreground turn and it is running.
   *
   * A terminal run has no activity: what a finished turn did is in its
   * transcript, and a status line that kept counting after the answer arrived
   * would be describing the past in the present tense.
   */
  readonly activity?: WebRunActivity;
}

/** Bounded activity derived from every retained process-job card in a thread. */
export interface WebJobActivity {
  readonly queued: number;
  readonly starting: number;
  readonly running: number;
  readonly latestTerminal?: {
    readonly state: Exclude<ProcessJobProjection["state"], "queued" | "starting" | "running">;
    readonly completedAt: string;
    readonly replyPreview?: string;
  };
}

export type WebWakeScheduleDefinition =
  | { readonly kind: "once"; readonly timezone: string; readonly localAt: string; readonly message?: string; readonly compactFirst?: boolean }
  | { readonly kind: "weekly"; readonly timezone: string; readonly days: readonly number[]; readonly times: readonly string[]; readonly message?: string; readonly compactFirst?: boolean };

export interface WebWakeSchedule {
  readonly scheduleId: string;
  readonly threadId: string;
  readonly sourceId: string;
  readonly definition: WebWakeScheduleDefinition;
  readonly state: "active" | "paused" | "completed";
  readonly revision: number;
  readonly nextFireAt: string | null;
  readonly lastOutcome: "fired" | "skipped" | "uncertain" | "failed" | null;
  readonly createdAt: string;
}

export type WebCompactionPreview = import("@mono-agent/contracts").AgentCompactionPreview & {
  readonly tokensBefore?: number;
  readonly tokensAfter?: number;
  readonly tokenCountsExact?: boolean;
};

export interface WebBranchContext {
  /** Untrusted agent Markdown, separate from the framed evidence in text. */
  readonly summaryText?: string;
  /** Byte count and digest of the summary in branch history, not of the returned text. */
  readonly receipt?: { readonly bytes: number; readonly sha256: string };
  readonly text: string;
  readonly mode: "summary" | "transcript";
  readonly bytes: number;
  readonly sha256: string;
}

export interface WebThread {
  readonly parentThreadId?: string;
  readonly branch?: {
    readonly origin: "user" | "agent";
    readonly anchorMessageId?: string;
    readonly anchorTurnId?: string;
    readonly forkedAt: string;
    readonly state: "pending" | "dispatched" | "ready" | "failed" | "unknown";
    readonly mode: "summary" | "transcript" | "empty";
    readonly failureReason?: string;
    readonly snapshotBytes?: number;
    readonly progress?: import("@mono-agent/contracts").AgentCompactionProgress;
    readonly task: {
      readonly state: "none" | "pending" | "claimed" | "admitted" | "held" | "cancelled" | "expired" | "uncertain";
      readonly heldReason?: string;
      readonly startedAt?: string;
      readonly finishedAt?: string;
      readonly lastOutcome?: WebMessageStatus;
      readonly deadline?: string;
    };
  };
  readonly branches?: { readonly total: number; readonly running: number; readonly awaitingInput: number; readonly archived: number };
  /** Transient service-owned operation; not part of the stored thread or revision. */
  readonly compaction?: { readonly status: "running"; readonly trigger: "manual"; readonly startedAt: string; readonly progress?: import("@mono-agent/contracts").AgentCompactionProgress };
  /** A verified pending AskUser for the running turn. Live projection only; not stored. */
  readonly awaitingInput?: true;
  /** What the agent itself started in the running turn. Live projection only; not stored. */
  readonly agentAccess?: WebAgentAccess;
  readonly wakeSchedule?: Pick<WebWakeSchedule, "state" | "revision" | "nextFireAt"> & { readonly kind: WebWakeScheduleDefinition["kind"]; readonly compactFirst?: boolean };
  readonly id: string;
  readonly sourceId: string;
  readonly title: string;
  readonly archivedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly revision: number;
  /** Explicit agent read signal; devices adopt upward without reporting their own reads. */
  readonly readRevision?: number;
  /** The project this conversation belongs to, or null when it belongs to the agent directly. */
  readonly tagIds: readonly string[];
  readonly projectId: string | null;
  /**
   * That project's name, carried on the summary so a reader can label the row
   * without holding the project list it came from. Present exactly when
   * `projectId` is; a listing that crosses agents (Running) has no other way to
   * say which project a card belongs to.
   */
  readonly projectName?: string;
  /** Desired membership; effective only after the named active turn settles. */
  readonly pendingProject?: { readonly projectId: string | null; readonly turnId: string };
  readonly trigger?: WebThreadTrigger;
  readonly lastMessagePreview?: string;
  readonly messageCount: number;
  readonly runState: WebRunState;
  readonly jobActivity?: WebJobActivity;
  readonly canSend: boolean;
  readonly canUpload: boolean;
  /** Per-conversation model override, or null when the agent default applies. */
  readonly runModel: string | null;
  /** Per-conversation effort override, or null when the agent default applies. */
  readonly runEffort: string | null;
  readonly runContext1M?: boolean | null;
}

export type WebMessageStatus = "running" | "complete" | "failed" | "cancelled" | "interrupted";

export type WebTagColor = "default" | "blue" | "purple" | "amber" | "rose" | "green" | "teal" | "red";

export interface WebTag {
  readonly id: string;
  readonly sourceId: string;
  readonly name: string;
  readonly color: WebTagColor;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly revision: number;
}

export interface CreateWebTagInput {
  readonly sourceId: string;
  readonly name: string;
  readonly color?: WebTagColor;
}

export interface PatchWebTagInput {
  readonly name?: string;
  readonly color?: WebTagColor;
}

export type WebTagChangedPayload =
  | { readonly tag: WebTag }
  | { readonly tagId: string; readonly removed: true };

/**
 * A per-agent named container of conversations.
 *
 * Membership is independent of archive state: archiving a project hides its
 * navigation entry while keeping chats, membership and context injection.
 * Deleting a project detaches its chats instead -- they reappear under the
 * agent, never deleted or stopped.
 *
 * `monthUsd` is the current UTC calendar month's recognised priced usage over
 * the project's current non-archived members, on the same ledger as each
 * member's conversation usage: messages created in the month, synchronous
 * children inside their parent, each detached background job once, upkeep
 * deduplicated per conversation. Absent when no priced observation exists; a
 * measured zero is kept as zero. When any contributing cost is unknown or only
 * a lower bound is known, the server's internal value is `null`; the browser
 * wire never carries that `null`: it omits `monthUsd` and sets
 * `monthCostUnknown: true` instead. `monthKnownUsd` then carries the priced
 * part. An omitted `monthUsd` without the marker means no priced observation.
 */

export type WebProjectColor = "default" | "blue" | "purple" | "amber" | "rose";

export interface WebRouteSelection {
  /** Resolved model id, or null when nothing reported one for that turn. */
  readonly model: string | null;
  /** Resolved effort, or null when nothing reported one for that turn. */
  readonly effort: string | null;
}

export type WebConversationMarkerPart = {
  readonly type: "conversation-marker";
  /** Actual event instant, independent of monotonic transcript ordering. */
  readonly at: string;
} & (
  | { readonly kind: "model"; readonly before: WebRouteSelection; readonly after: WebRouteSelection }
  | { readonly kind: "project"; readonly before: WebProjectIdentity | null; readonly after: WebProjectIdentity | null }
  | { readonly kind: "resumed"; readonly previousMessageAt: string; readonly idleMs: number }
  | { readonly kind: "compaction"; readonly previewSupported?: true; readonly operationId: string; readonly trigger: "manual" | "automatic"; readonly status: "succeeded" | "skipped" | "failed"; readonly tokensBefore?: number; readonly tokensAfter?: number; readonly tokenCountsExact?: boolean; readonly reason?: import("@mono-agent/contracts").AgentManualCompactionReason; readonly httpStatus?: number }
);

export interface WebProjectIdentity {
  readonly id: string;
  readonly name: string;
  readonly color: WebProjectColor;
}

/** Channels whose conversations can be mirrored into a project. */
export type WebExternalConversationChannel = "telegram";

/**
 * `open`/`closed` follow the channel's own lifecycle messages; `gone` means a
 * send proved the conversation no longer exists (Telegram sends no deletion
 * update). A gone conversation keeps its project, context and web chats.
 */
export type WebExternalConversationState = "open" | "closed" | "gone";

/**
 * A conversation that lives on another channel, such as a Telegram forum
 * topic, mirrored one way into a project. The id is opaque; channel routing
 * identities never leave the host. Its history is not viewable in the console.
 */
export interface WebExternalConversation {
  readonly id: string;
  readonly channel: WebExternalConversationChannel;
  /** Sanitized `Chat › Topic` label. */
  readonly label: string;
  readonly state: WebExternalConversationState;
  readonly projectId: string | null;
  readonly lastSeenAt: string;
}

export interface WebProject {
  readonly color?: WebProjectColor;
  readonly id: string;
  readonly sourceId: string;
  readonly name: string;
  readonly context: string;
  readonly archivedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly revision: number;
  /** Current non-archived member conversations. */
  readonly conversationCount: number;
  /** Members with a foreground turn running. */
  readonly runningCount: number;
  readonly monthUsd?: number | null;
  readonly monthKnownUsd?: number;
  readonly monthCostUnknown?: true;
  /** The channel conversation this project mirrors, when it is bound to one. */
  readonly external?: WebExternalConversation;
}

export interface CreateWebProjectInput {
  readonly color?: WebProjectColor;
  readonly sourceId: string;
  readonly name: string;
  readonly context?: string;
}

export interface PatchWebProjectInput {
  readonly color?: WebProjectColor;
  readonly name?: string;
  readonly context?: string;
  readonly archived?: boolean;
}

export type WebToolCallStatus = "running" | "complete" | "failed";

export interface WebCronReplyContextPart {
  readonly type: "cron-reply-context";
  readonly schema: "mono-agent.web.cron-reply-context.v1";
  readonly untrusted: true;
  readonly source: {
    readonly sourceId: string;
    readonly jobId: string;
    readonly runId: string;
  };
  readonly run: {
    readonly sequence: number;
    readonly trigger: WebCronRunTrigger;
    readonly status: WebCronRunStatus;
    readonly scheduledAt: string;
    readonly orderedAt: string;
    readonly startedAt?: string;
    readonly completedAt?: string;
    readonly blockedByRunId?: string;
    readonly blockedByTrigger?: WebCronRunTrigger;
    readonly queueDepth?: number;
  };
  readonly snapshot: {
    readonly capturedAt: string;
    readonly kind: WebCronReplySnapshotKind;
    readonly sourceTruncationKnown: boolean;
    readonly sourceFieldsTruncated: readonly WebCronRunTruncatedField[];
    readonly maxBytes: number;
    readonly originalErrorBytes: number;
    readonly retainedErrorBytes: number;
    readonly originalResultBytes: number;
    readonly retainedResultBytes: number;
    readonly truncatedFields: readonly ("failure.message" | "result.text")[];
  };
  readonly result: { readonly text: string };
  readonly failure: {
    readonly code?: string;
    readonly message?: string;
  };
  /** Exact human-readable framing which precedes the JSON on the agent wire. */
  readonly prefix: string;
  /** Exact JSON substring from the imported wire text; never re-serialized. */
  readonly rawJson: string;
  /** Exact imported wire text retained for diagnostics and copy-safe display. */
  readonly rawText: string;
}

/** One tool call, whether the agent made it or one of its subagents did. */
export interface WebToolCall {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly args?: unknown;
  readonly result?: unknown;
  /** Redacted before/after excerpt from a transcript edit, at most 1,024 UTF-8 bytes. Never inferred from prose. */
  readonly diffExcerpt?: string;
  /**
   * A bounded machine-readable tool result, from MCP or a canonical host tool
   * outcome. `result` is model-facing and lossy; consumers validate the schema here.
   */
  readonly structuredResult?: unknown;
  readonly status: WebToolCallStatus;
  /**
   * How long the runtime spent executing the call, when it reported a timing.
   * Historical rows recorded before the console preserved it have none, so
   * renderers must treat a missing duration as normal rather than as zero.
   */
  readonly executionMs?: number;
  /** Canonical durable-tool record metadata received on the live event. */
  readonly history?: SessionToolHistoryEventMetadata;
  /**
   * Set when the transcript carries only the head of `result`. A 20 KB `Exec`
   * body is the single largest thing a conversation read transfers and almost
   * none of it is ever looked at, so a browser read gets a preview and the
   * whole body stays one request away at
   * `/threads/:id/messages/:messageId/tool-calls/:toolCallId`. Never set on a
   * `?full=1` read.
   */
  readonly resultTruncated?: boolean;
  /** Character length of the untruncated `result` text, when it was truncated. */
  readonly resultBytes?: number;
  /**
   * Lowercase sha-256 hex of the SERIALIZED untruncated `result` -- the string
   * itself for a string payload, its JSON otherwise.
   *
   * Carried by a truncated preview AND by the whole body the tool-call route
   * serves, so a console holding a repaired body can prove the preview that
   * arrived after it describes the same content. It is an identity, not a
   * signature: nothing here is secret and nothing is keyed.
   */
  readonly resultDigest?: string;
  /** As {@link resultTruncated}, for the call's arguments. */
  readonly argsTruncated?: boolean;
  /** Character length of the untruncated `args` text, when it was truncated. */
  readonly argsBytes?: number;
  /** As {@link resultDigest}, for the call's arguments. */
  readonly argsDigest?: string;
}

export type WebRestartProposalAvailability =
  | "available" | "stale" | "offline" | "unsupported" | "in_progress" | "used";

export type WebMessagePart =
  | {
      readonly type: "branch-origin";
      readonly parentThreadId: string;
      readonly anchorMessageId?: string;
      readonly origin: "user" | "agent";
      readonly forkedAt: string;
      readonly initialMessage?: string;
    }
  | {
      readonly type: "branch-start";
      readonly parentThreadId: string;
      readonly message: string;
      readonly approved: boolean;
    }
  | { readonly type: "reply_options"; readonly id: string; readonly options: readonly string[] }
  | WebConversationMarkerPart
  | { readonly type: "text"; readonly text: string; readonly interruptedQuestion?: true }
  | {
      readonly type: "restart_proposal";
      readonly id: string;
      readonly reason?: string;
      /** Computed by the web service, not persisted or supplied by the agent. */
      readonly restartable?: {
        readonly state: WebRestartProposalAvailability;
        readonly reason?: string;
        /** Web-owned poll id for a used proposal; never the adapter operation id. */
        readonly operationId?: string;
      };
    }
  | { readonly type: "reasoning"; readonly text: string }
  | WebCronReplyContextPart
  | ({ readonly type: "tool-call" } & WebToolCall)
  /**
   * One `Agent` delegation and the tool calls its subagent made. The children
   * are owned by the delegation rather than listed alongside it because
   * concurrent subagents interleave their events: a flat transcript would
   * shuffle several agents' work into one indistinguishable run.
   */
  | {
      readonly type: "subagent";
      readonly thoughts?: readonly SubagentThought[];
      readonly thoughtsTruncated?: true;
      /** The parent `Agent` tool call id, which every child event carries. */
      readonly toolCallId: string;
      /** The subagent profile that ran. */
      readonly name: string;
      /** The model's short label for this task, when it supplied one. */
      readonly label?: string;
      readonly args?: unknown;
      readonly result?: unknown;
      readonly executionMs?: number;
      /** What this delegation cost, when the runtime priced its model. */
      readonly costUsd?: number | null;
      readonly knownCostUsd?: number;
      readonly costUnknown?: true;
      /** Child token counts, when measured; omitted for unreported runs. */
      readonly usage?: WebUsageTokens;
      /** Provider route requested, attempted, and executed by this child. */
      readonly attribution?: WebRunAttribution;
      /** Reported reasoning tokens, already counted in `usage.output`; informational, never added to totals. */
      readonly reasoning?: number;
      /** Host-attested execution route when not the built-in runtime. */
      readonly runner?: "antigravity-cli";
      readonly roleTurn?: SubagentRoleTurn;
      /** Model reference whose published rates priced this child's usage (an estimate, not a bill). */
      readonly pricedAs?: string;
      /** Metadata for the persisted parent `Agent` call; child internals omit it. */
      readonly history?: SessionToolHistoryEventMetadata;
      /** See {@link WebToolCall.resultTruncated}; the delegation's report is truncated the same way. */
      readonly resultTruncated?: boolean;
      readonly resultBytes?: number;
      /** See {@link WebToolCall.resultDigest}. */
      readonly resultDigest?: string;
      readonly argsTruncated?: boolean;
      readonly argsBytes?: number;
      /** See {@link WebToolCall.resultDigest}. */
      readonly argsDigest?: string;
      readonly status: WebToolCallStatus;
      readonly calls: readonly WebToolCall[];
    }
  | {
      readonly type: "process-job";
      readonly job: ProcessJobProjection;
      /** Bounded normal-turn answer produced by the terminal wake, when ready. */
      readonly responseText?: string;
    }
  | {
      readonly type: "scheduled-wake";
      readonly occurrenceId: string;
      readonly scheduledAt: string;
      readonly firedAt: string;
      readonly timezone: string;
      readonly message?: string;
    }
  | {
      /** Chronological marker for the point where a retained job wake was applied. */
      readonly type: "process-job-wake";
      readonly jobId: string;
      readonly deliveryKey: string;
      readonly disposition: "steered" | "follow_up";
    }
  | {
      /**
       * Chronological marker for the point where an operator's live follow-up
       * ("steer") was consumed by the running turn. The steered user message
       * row stays in the database and API untouched; the browser renders the
       * inline bubble from this self-contained marker and drops the duplicate
       * standalone bubble. Full operator text (bounded by
       * `AGENT_LIVE_INPUT_MAX_CHARACTERS`) travels here so the marker needs
       * no second fetch when the user row is paged out.
       */
      readonly type: "steer";
      /** `live_inputs.id`, matching the synthetic event's `metadata.inputId`. */
      readonly inputId: string;
      /** The steered user message this marker duplicates inline. */
      readonly messageId: string;
      /** Full operator text, verbatim (never the 40-code-point preview). */
      readonly text: string;
      /** When the operator sent the steer, when known. Length/control-char checked only. */
      readonly receivedAt?: string;
      /** The steer author's quote, when the standalone bubble carries one. */
      readonly quote?: WebQuote;
    }
  /**
   * One runtime/provider diagnostic. `data` is present only for the events the
   * console actually renders or sums; everything else keeps its identity (and
   * its position, which the transcript's index-based reads depend on) and drops
   * the payload. `kind` names a stripped `runtime_telemetry`'s variant so the
   * part still says what it was.
   */
  | {
      readonly type: "telemetry";
      readonly event: string;
      readonly kind?: string;
      readonly data?: unknown;
    }
  | { readonly type: "error"; readonly code?: string; readonly message: string }
  | {
      readonly type: "attachment";
      readonly id: string;
      readonly artifactId: string;
      readonly name: string;
      readonly mediaType: string;
      readonly sizeBytes: number;
      readonly integrityId: string;
      readonly expiresAt?: string;
      /**
       * Stable path to the console's own durable copy, present once an image has
       * been persisted. Unlike `contentUrl` it carries no capability token and
       * never expires, so it keeps working past the agent's retention deadline
       * and while that agent is stopped.
       */
      readonly storedUrl?: string;
      /** Short-lived, message-bound URL added only to browser DTOs. */
      readonly contentUrl?: string;
    }
  | {
      readonly type: "mcp_app";
      readonly id: string;
      readonly invocationId: string;
      readonly connectionId: string;
      readonly serverName: string;
      readonly toolName: string;
      readonly resourceUri: string;
      readonly mediaType: "text/html;profile=mcp-app";
      readonly protocolVersion: AgentReplyMcpAppPart["protocolVersion"];
      readonly title?: string;
      readonly description?: string;
      readonly expiresAt?: string;
      /** Short-lived, message-bound host endpoints added only to browser DTOs. */
      readonly resourceUrl?: string;
      readonly bridgeUrl?: string;
    }
  | {
      readonly type: "failure";
      readonly id: string;
      readonly code: AgentReplyPartFailure["code"];
      readonly message: string;
      readonly relatedPartId?: string;
    };

export interface WebAttachment {
  readonly id: string;
  readonly name: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly kind: "image" | "document";
  readonly status: "staged" | "committed";
  readonly uploaded: boolean;
  readonly createdAt: string;
  readonly contentUrl?: string;
}

export interface WebMessage {
  readonly id: string;
  readonly threadId: string;
  readonly turnId?: string;
  readonly role: "user" | "assistant" | "system";
  readonly quote?: WebQuote;
  readonly parts: readonly WebMessagePart[];
  readonly attachments: readonly WebAttachment[];
  readonly createdAt: string;
  readonly updatedAt: string;
  /**
   * When the turn that produced this assistant message reached a terminal state
   * (complete, failed, cancelled or interrupted). `createdAt` is that turn's
   * start, so the pair is the turn's wall-clock window. Absent while the turn
   * runs, on user and system rows, and on assistant rows with no turn.
   */
  readonly finishedAt?: string;
  readonly status: WebMessageStatus;
  readonly liveInputStatus?: "pending" | "applied" | "queued" | "cancelled" | "uncertain";
  readonly attribution?: WebRunAttribution;
  /**
   * How many times this message's parts have been persisted, counted from the
   * row's creation. It is what makes a {@link WebMessageDelta} safe to apply:
   * a holder of `seq` can tell the very next write from one that skipped ahead
   * of it, and re-read the message instead of guessing. Rows written before the
   * console counted read 0.
   */
  readonly seq: number;
}

export interface WebQuote {
  readonly text: string;
  readonly messageId: string;
}

export interface WebUsageTokens {
  readonly input: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly output: number;
}

/** Internally nullable; browser wire omits unknown amounts and carries costUnknown: true.
 * The same convention applies to message telemetry, activity and job progress. */
export interface WebUsageSlice {
  /** Upkeep dispatches exist, but no terminal observation has arrived. */
  readonly pending?: true;
  readonly tokens?: WebUsageTokens;
  readonly costUsd?: number | null;
      readonly knownCostUsd?: number;
      readonly costUnknown?: true;
  readonly tokensPartial?: true;
  readonly costPartial?: true;
}

export interface WebThreadUsage {
  readonly total: WebUsageSlice;
  /** Excluded upkeep, included once in total and attributed to its extraction model. */
  readonly upkeep?: WebUsageSlice & { readonly operations: number };
  /** Included subset of total; never an additional surcharge. */
  readonly compaction?: WebUsageSlice & { readonly requests: number; readonly requestsWithUsage?: number };
  readonly subagents?: WebUsageSlice & { readonly runs: number; readonly runsWithTokens?: number };
  /** Costs are additive. Tokens are main-run and detached tokens only: synchronous
   * child tokens are folded into their parent's model, not added to child rows. */
  readonly byModel: readonly (WebUsageSlice & { readonly model?: string })[];
  readonly computedAt: string;
  /** Settled assistant rows with a turn, including cron/notification runs; excludes process-job cards. */
  readonly settledAssistantTurns?: number;
}

export interface WebThreadDetail {
  readonly thread: WebThread;
  readonly messages: readonly WebMessage[];
  /** Opaque keyset cursor for the next older message page. */
  readonly messagesNextCursor?: string;
}

export interface WebThreadPage {
  readonly threads: readonly WebThread[];
  readonly nextCursor?: string;
}

/** Which durable conversation classes a list or search includes. */
export type WebThreadListScope = "all" | "chats";

/**
 * Every conversation in the fleet with work in flight -- bounded, and counted
 * before it is bounded.
 *
 * The one listing on this API that is NOT scoped to an agent or to an archive
 * bucket, because "what is running right now" is not a question about either.
 * Membership is one row per conversation whose foreground turn is running OR
 * that has a retained process job queued, starting or running, joined to the
 * agents discovery currently reports. A conversation retained for a source id
 * discovery no longer reports is excluded: the console has nowhere to draw it.
 *
 * `threads` is capped, so it can only ever be part of the answer;
 * {@link WebActiveThreads.total} and {@link WebActiveThreads.runningCounts} are
 * computed over the whole qualifying set and are what a client counts from. A
 * cap the counts also obeyed would silently report a busy fleet as a quiet one.
 *
 * Fixed scope and a fixed cap: no filters, no cursor. A projection with a
 * cursor invites a console to walk it on every event, which is the cost this
 * whole listing exists to avoid.
 */
export interface WebActiveThreads {
  /** At most {@link WEB_ACTIVE_THREAD_LIMIT}, `updated_at DESC, id DESC`. */
  readonly threads: readonly WebThread[];
  /** Distinct qualifying conversations, before the cap. */
  readonly total: number;
  /** `total` exceeded the cap, so `threads` is part of the answer. */
  readonly truncated: boolean;
  /**
   * Per discovered agent, INCLUDING the ones with nothing running: a key that
   * is simply missing cannot be told apart from an agent the listing forgot.
   */
  readonly runningCounts: Readonly<Record<string, number>>;
}

/** Default and maximum page sizes for `GET /api/v1/inbox`. */
export const WEB_INBOX_PAGE_LIMIT = 30;
export const WEB_INBOX_MAX_PAGE_LIMIT = 100;

/**
 * What an Inbox row is about. Derived from the logical notification, never
 * from a delivery attempt: `reply` is a finished response (including a web
 * automation's result), `question` is a blocking AskUser request, and
 * `failure`/`interruption` are runs that stopped without finishing.
 */
export type WebInboxItemKind = "reply" | "question" | "failure" | "interruption";

/**
 * One logical notification, recorded whether or not any device was subscribed
 * to Web Push. Carries only what a console row draws: no delivery state,
 * subscription, acknowledgement token or raw message content.
 */
export interface WebInboxItem {
  /** Stable identity of the logical notification. */
  readonly id: string;
  readonly kind: WebInboxItemKind;
  readonly threadId: string;
  readonly sourceId: string;
  /** The conversation's current title. */
  readonly title: string;
  /** Redacted plain-text preview, bounded like a push body. */
  readonly preview: string;
  readonly createdAt: string;
  /**
   * The conversation revision this notification was recorded at. A device
   * that has looked at the conversation at or past it has seen this item.
   * Absent for rows recorded before the Inbox existed.
   */
  readonly revision?: number;
  /** The conversation now lives on the archive shelf. */
  readonly archived?: true;
  /** Web automation that produced the conversation. */
  readonly automation?: WebThreadNotificationTriggerKind;
  /** A reply that closes with a question or offers quick replies. */
  readonly invitesReply?: true;
  /** This question is still waiting for an answer right now. */
  readonly awaitingAnswer?: true;
  /** The agent explicitly marked the conversation read at or past this item. */
  readonly markedRead?: true;
  /**
   * The message in `threadId` this notification is about: the turn's reply
   * (or the message it failed or stopped in), the automation result, or the
   * message holding the question. Present only when the server recorded that
   * association itself and the message is still in the conversation; absent
   * otherwise, and never inferred from text or time. Several rows can share
   * one message, so it never identifies the row -- {@link id} does.
   */
  readonly messageId?: string;
  /** For a question: the `AskUser` tool call inside {@link messageId} that asked it. */
  readonly toolCallId?: string;
}

/** Default and maximum page sizes for `GET /api/v1/inbox/index`. */
export const WEB_INBOX_INDEX_PAGE_LIMIT = 300;
export const WEB_INBOX_INDEX_MAX_PAGE_LIMIT = 500;

/**
 * What a device needs to decide whether an Inbox row is unread, without its
 * content: the same rows, order and filters as {@link WebInboxPage}.
 */
export interface WebInboxIndexEntry {
  readonly id: string;
  readonly threadId: string;
  readonly createdAt: string;
  readonly revision?: number;
  readonly markedRead?: true;
}

export interface WebInboxIndexPage {
  readonly entries: readonly WebInboxIndexEntry[];
  /** Opaque cursor for the next older page. */
  readonly nextCursor?: string;
}

/** Newest first, `createdAt DESC, id DESC`, within the 30-day notification horizon. */
export interface WebInboxPage {
  readonly items: readonly WebInboxItem[];
  /** Opaque cursor for the next older page. */
  readonly nextCursor?: string;
}

export interface WebMessagePage {
  readonly messages: readonly WebMessage[];
  readonly nextCursor?: string;
}

/** One conversation that matched a search, with the evidence for the match. */
export interface WebThreadSearchHit {
  readonly thread: WebThread;
  /**
   * The best-ranked matching message, with each match wrapped in the
   * `WEB_SEARCH_HIGHLIGHT_*` sentinels. Absent when only the title matched.
   */
  readonly snippet?: string;
  /**
   * Matching messages inside the bounded scan window, so a term used hundreds
   * of times reports the window figure rather than the true total.
   */
  readonly messageMatches: number;
  readonly titleMatch: boolean;
  /** Opt-in model search only: identity and date of the actual best message. */
  readonly messageMatch?: {
    readonly messageId: string;
    readonly role: "user" | "assistant";
    readonly createdAt: string;
  };
}

export interface WebThreadSearchPage {
  readonly hits: readonly WebThreadSearchHit[];
  /** Some matches were cut: the counts and the list are a bounded view. */
  readonly truncated: boolean;
}

export interface SearchWebThreadsInput {
  readonly sourceId: string;
  readonly query: string;
  readonly limit?: number;
  /** Defaults to `all` for clients written before scoped navigation. */
  readonly scope?: WebThreadListScope;
}

export type WebCronRunTrigger = CronOperatorRunTrigger;
export type WebCronRunStatus = CronOperatorRunStatus;
export type WebCronHealth = CronOperatorHealth;
export type WebCronRunTruncatedField = CronOperatorRunTruncatedField;
export type WebCronRunBase = CronOperatorRunBase;
export type WebCronRunSummary = CronOperatorRunSummary;
export type WebCronRunDetail = CronOperatorRunDetail;
export type WebCronRun = CronOperatorRun;

export interface WebCronJob extends CronOperatorJob {
  readonly threadId: string;
}

export interface WebCronOverview extends Omit<CronOperatorOverview, "jobs"> {
  readonly jobs: readonly WebCronJob[];
}

export interface WebCronRunPage extends CronOperatorRunPage {
  /** Canonical messages reconciled by the web backend for this page. */
  readonly messages?: readonly WebMessage[];
}

export type WebCronReplySnapshotKind = "summary" | "detail";

export interface CreateWebCronReplyInput {
  readonly operationId: string;
  readonly snapshotKind: WebCronReplySnapshotKind;
}

/** One durable, server-owned import receipt. `duplicate` means local replay. */
export interface WebCronReplyReceipt {
  readonly operationId: string;
  readonly sourceId: string;
  readonly jobId: string;
  readonly runId: string;
  readonly duplicate: boolean;
  readonly thread: WebThread;
  /** Presentation-shaped messages. The two canonical stored rows fold to one card. */
  readonly messages: readonly WebMessage[];
}

export type LocalProviderStatus = "configured" | "detected" | "empty" | "no-response" | "unavailable";
export interface LocalProviderDetection {
  readonly revision: string;
  readonly process: { readonly pid: number; readonly startedAt: string };
  readonly ollama: LocalProviderStatus;
  readonly lmstudio: LocalProviderStatus;
}

/** One provider an agent advertises as supported. */
export interface WebAgentProvider {
  readonly id: string;
  readonly label: string;
  /** The agent declared this provider or routes through it. */
  readonly configured?: true;
}

/** One model served by the lazy agent `/v1/models` catalog endpoint. */
export interface WebCatalogModel {
  readonly id: string;
  readonly name: string;
  readonly provider: string;
  readonly providerLabel: string;
  readonly contextWindow?: number;
  readonly supportsContext1M?: true;
  readonly context1M?: boolean;
  readonly reasoning?: boolean;
  readonly effortLevels?: readonly string[];
  readonly reasoningMode?: string;
}

/** A bounded model-catalog page proxied from an agent's `/v1/models` endpoint. */
export interface WebModelPage {
  readonly models: readonly WebCatalogModel[];
  readonly nextCursor?: string;
  readonly truncated: boolean;
}

export interface WebCronConfirmation {
  readonly token: string;
  readonly expiresAt: string;
  readonly message: string;
}

export type WebCronMutationResult<T> =
  | { readonly kind: "confirmation_required"; readonly confirmation: WebCronConfirmation }
  | { readonly kind: "completed"; readonly value: T; readonly replayed: boolean };

export interface WebChannelConfigViewField {
  readonly id: string;
  readonly label: string;
  readonly value: string;
  readonly source: "env" | "json" | "default";
  readonly redacted?: boolean;
  readonly envKey?: string;
}

export interface WebChannelConfigView {
  readonly id: string;
  readonly label: string;
  readonly status: "active" | "disabled";
  readonly fields: readonly WebChannelConfigViewField[];
}

/** Complete replacement; omit the name/monogram to return to the default. */
export interface WebConsoleAppearance {
  readonly name?: string;
  readonly theme: WebTheme;
  readonly monogram?: string;
}

/** Update only supplied fields. Null clears the name or monogram. */
export interface PatchWebConsoleAppearance {
  readonly name?: string | null;
  readonly theme?: WebTheme;
  readonly monogram?: string | null;
}

export interface WebConsoleIdentity {
  /** Build of the running console server, not its service worker. */
  readonly build?: BuildIdentity;
  /** Machine hostname; the default display name and the LAN identity operators recognise. */
  readonly hostName: string;
  /** Operator-chosen console label, falling back to `hostName`. */
  readonly displayName: string;
  readonly theme: WebTheme;
  readonly appearance?: WebConsoleAppearance;
  readonly iconVersion?: string;
}

export interface WebPushBootstrap {
  readonly applicationServerKey: string;
  readonly keyFingerprint: string;
  readonly serviceWorkerVersion: 2;
}

export type WebPushSubscriptionState = "active" | "disabled" | "expired";

/** Secret-free projection returned by the subscription API. */
export interface WebPushSubscriptionStatus {
  readonly id: string;
  readonly state: WebPushSubscriptionState;
  readonly keyFingerprint: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lastSuccessAt?: string;
  readonly lastErrorAt?: string;
  readonly lastErrorCode?: string;
}

/**
 * What a bootstrap should carry, when the console knows.
 *
 * A bootstrap used to carry every discovered agent's conversations -- one
 * 200-row bucket per agent per archive state -- and the console then re-read
 * the single bucket its sidebar shows. `sourceId` names the bucket it wants;
 * an absent or unknown one falls back rather than failing, because the first
 * request a fresh console makes has no selection to name yet.
 */
export interface WebBootstrapScope {
  readonly sourceId?: string;
  readonly archived?: boolean;
  readonly limit?: number;
  /** Defaults to `all` for clients written before scoped navigation. */
  readonly scope?: WebThreadListScope;
}

export interface WebBrowserExtensionBootstrap {
  readonly agentCheckVersion?: 1;
  readonly composerSubmissionVersion?: 1;
  /** The console accepts `agentEntry` on composer submissions and projects `agentAccess`. */
  readonly agentEntryVersion?: 1;
  /** Accepts `auto-with-chrome` when the selected agent also advertises chromeEntry. */
  readonly chromeEntryVersion?: 1;
  /** Extension ids (`chrome-extension://<id>`), the pinned production id first. */
  readonly ids: readonly string[];
}

export interface WebBootstrap {
  /** Absent on older servers: voice is unavailable. No provider details cross this boundary. */
  readonly voice?: { readonly enabled: boolean; readonly maxBytes: number; /** @deprecated Older servers only; recording is byte-bounded, not time-bounded. */ readonly maxSeconds?: number; readonly maxTextCharacters: number };
  readonly version: typeof WEB_API_VERSION;
  readonly console: WebConsoleIdentity;
  /**
   * Chrome extensions whose side panel may frame this console and post picked
   * page elements into it. Absent on older servers: the console accepts none.
   */
  readonly browserExtension?: WebBrowserExtensionBootstrap;
  readonly push: WebPushBootstrap;
  /** Every discovered agent, in full: the rail shows all of them at once. */
  readonly agents: readonly WebAgentSummary[];
  /** One page of ONE (agent, archived) bucket -- the one `threadsSourceId` names. */
  readonly threads: readonly WebThread[];
  /** The bucket `threads` came from, or `null` when there is no agent to open on. */
  readonly threadsSourceId: string | null;
  /** Keyset cursor for the next older page of that bucket, or `null` at its end. */
  readonly threadsNextCursor: string | null;
  /**
   * The resolved agent's projects, archived included: the Dashboard and the
   * conversation picker filter archived out locally.
   */
  readonly tags: readonly WebTag[];
  readonly projects: readonly WebProject[];
  /** The agent `projects` belong to, or `null` when there is no agent to open on. */
  readonly projectsSourceId: string | null;
  /**
   * What is running across the WHOLE fleet, from the same store snapshot the
   * `agents` above were counted from.
   *
   * Carried here so a cold console can draw its running section on the first
   * response instead of paying a second round trip for it. Absent only on a
   * bootstrap an older server built, which is exactly when a client has to fall
   * back to what it can see for itself -- and say so.
   */
  readonly activeThreads?: WebActiveThreads;
  readonly currentThreadId?: string;
  readonly limits: {
    readonly maxFileBytes: number;
    readonly maxFilesPerTurn: number;
    readonly maxTurnBytes: number;
    readonly accept: readonly string[];
  };
}

export type WebEventType =
  | "ready"
  | "console.appearance.changed"
  | "agents.changed"
  | "cron.changed"
  | "threads.changed"
  | "thread.changed"
  | "tags.changed"
  | "projects.changed"
  | "message.changed"
  | "message.delta"
  | "turn.changed"
  | "attachment.changed"
  | "push.pending"
  | "inbox.changed"
  | "browser.changed";

/** One console conversation's tab group in shared Chrome, as the browser relay sees it. */
export interface WebBrowserGroupStatus {
  readonly threadId: string;
  readonly tabCount: number;
  /** Tabs the user shared into the group rather than ones an agent opened. */
  readonly sharedTabCount: number;
  readonly agentConnected: boolean;
  /** `user` while the user has taken over a tab (agent input paused), `agent` during recent agent input. */
  readonly driver: "agent" | "user" | "idle";
}

/** An agent's open request for the user to act in shared Chrome (BrowserHandoff). */
export interface WebBrowserHandoff {
  readonly handoffId: string;
  readonly threadId: string;
  readonly reason: string;
  readonly targetId?: string;
  readonly expiresAt: string;
}

/**
 * `GET /api/v1/browser/extension-package`: the unpacked "mono-agent for
 * Chrome" build this console serves for installing (Settings → Console →
 * Chrome extension). The download is `GET /api/v1/browser/extension-package/download`.
 */
export interface WebBrowserExtensionPackage {
  /** The pinned extension id the console allows to frame it and to connect. */
  readonly id: string;
  /** This console has a build to offer. */
  readonly available: boolean;
  /** The build's manifest version; `null` without a build. */
  readonly version: string | null;
  /**
   * The build's folder on the console's computer, for Chrome's "Load
   * unpacked"; `null` without a build, and for a viewer on another device
   * (a folder path is no use there and stays on this computer).
   */
  readonly directory: string | null;
  /** The API permissions the build's manifest asks for (`[]` without a build). */
  readonly permissions: readonly string[];
  /** The host permissions the build's manifest asks for (`[]` without a build). */
  readonly hostPermissions: readonly string[];
  /**
   * The request came from this computer (a loopback peer naming a loopback
   * host): the only place Chrome can connect from, so the only place set-up
   * is offered. Other devices see the connection status only.
   */
  readonly local: boolean;
  /**
   * The address Chrome on the console's computer reaches this console at
   * (`http://localhost:<port>`), to enter in the extension's options and to
   * open set-up there; `null` when the console does not listen on that
   * computer's loopback address. Never a path.
   */
  readonly consoleUrl: string | null;
  /** The address the extension uses until it is told another. */
  readonly defaultConsoleUrl: string;
  /** The console computer's operating system, for this-computer viewers only (`null` otherwise or when unknown). */
  readonly hostPlatform: "mac" | "win" | "linux" | null;
  /**
   * The optional abilities this console's copy announces when it connects
   * (`focus`, `probe`, `share`; `[]` without a build). A connected extension missing
   * one is an older copy even when its version number matches.
   */
  readonly features: readonly string[];
  /**
   * The verified fingerprint (64 hex) of the build this console offers:
   * every byte of every file, stamp sites checked. `null` when there is no
   * build or it does not verify; absent from older consoles. Metadata only.
   */
  readonly build?: string | null;
  /**
   * The stable folder the managed console keeps in step with its build, so
   * Chrome's ↻ on the extension's card picks up each update. Separate from
   * `build` (what this console offers) and from the connected extension's
   * build (the browser status). Absent from older consoles.
   */
  readonly stableFolder?: WebBrowserExtensionStableFolder;
}

/**
 * Why this console start did not replace the stable folder's `manifest.json`:
 * a fixed, path-free code. `lifecycle_busy`: a lifecycle command (install,
 * restart, update) still held the console's lifecycle lock when this start
 * stopped waiting for it; `lifecycle_unverified`: that lock's place was not
 * what the lifecycle commands make it.
 */
export type WebBrowserExtensionStableFolderReason =
  | "unsupported_platform"
  | "fixture_scope"
  | "unsafe_home"
  | "lease_not_held"
  | "runtime_unverified"
  | "not_serving_console"
  | "source_unverified"
  | "lifecycle_busy"
  | "lifecycle_unverified"
  | "unsafe_path"
  | "invalid_source"
  | "unsupported_manifest"
  | "authority_lost"
  | "busy"
  | "record_invalid"
  | "record_changed"
  | "foreign_root"
  | "foreign_entry"
  | "foreign_build"
  | "root_missing"
  | "root_replaced"
  | "build_modified"
  | "pointer_missing"
  | "pointer_modified"
  | "staging_mismatch"
  | "retention_full"
  | "io_error"
  | "internal_error";

/**
 * The stable folder (`~/.mono-agent/extensions/chrome`) as this console start
 * left it. Only `verified` says which build the folder names; nothing here
 * says what Chrome runs.
 */
export interface WebBrowserExtensionStableFolder {
  /**
   * - `unsupported`: this console does not keep one (only the managed macOS
   *   console does); install from `directory` or the download, as before.
   * - `pending`: this console start has not finished with it yet.
   * - `verified`: read back after the console's last check, the folder names
   *   exactly this console's build (`build`).
   * - `refused`: this console start did not replace the folder's
   *   `manifest.json` (`reason`), so the folder still names what it named
   *   before. Files it staged for a later start may remain beside it.
   * - `uncertain`: the folder may have changed (its `manifest.json` rename
   *   was already handed to the system); whether it names this build is
   *   unknown until the next console start reads it back.
   */
  readonly status: "unsupported" | "pending" | "verified" | "refused" | "uncertain";
  /** For `verified` only: the build fingerprint (64 hex) the folder names. */
  readonly build: string | null;
  /** For `refused` only. */
  readonly reason: WebBrowserExtensionStableFolderReason | null;
  /**
   * For `verified` and a viewer on this computer only: the folder for
   * Chrome's "Load unpacked". Another device never sees a path.
   */
  readonly path: string | null;
}

/** The operating system the connected Chrome runs on. */
export type WebBrowserPlatform = "mac" | "win" | "linux" | "cros";

/** How the connected worker's folder is laid out (`WebBrowserStatus.extension.layout`). */
export type WebBrowserExtensionLayout = "flat" | "versioned";

/** Shared Chrome ("mono-agent for Chrome") as seen by the console's browser relay. */
export interface WebBrowserStatus {
  readonly connected: boolean;
  readonly extension: {
    readonly version: string;
    readonly protocol: number;
    readonly connectedAt: string;
    /** Absent when the extension did not say (an older build). */
    readonly platform?: WebBrowserPlatform;
    /** Optional abilities the extension announced, such as `focus`. */
    readonly features?: readonly string[];
    /**
     * The build fingerprint compiled into the connected worker (64 hex), when
     * it reported one. It describes the running code, unlike `version`, which
     * Chrome takes from the folder's manifest. Metadata, never a grant.
     */
    readonly build?: string;
    /**
     * Where the connected worker's own script sits in the folder Chrome
     * loaded, from its compiled script URL (only alongside `build`; absent
     * from builds that predate it): `flat` (`background.js` at the top, as in
     * a build folder or the download) or `versioned` (`b/<build>/`, the
     * stable folder's layout). Never a path; a hint for set-up advice, not
     * evidence of which folder it is.
     */
    readonly layout?: WebBrowserExtensionLayout;
  } | null;
  readonly groups: readonly WebBrowserGroupStatus[];
  /** Requests waiting for the user; the console can answer them even while Chrome is away. */
  readonly handoffs: readonly WebBrowserHandoff[];
  /**
   * The last extension refused for speaking another protocol, until one
   * that speaks this console's protocol connects. Absent otherwise.
   */
  readonly refused?: { readonly version: string; readonly protocol: number; readonly at: string };
  /**
   * When recent connections replaced the one before them (at most five,
   * oldest first): several within a minute mean two Chrome profiles, or two
   * copies of the extension, take turns. Absent when there were none.
   */
  readonly replacedAt?: readonly string[];
}

/**
 * `POST /api/v1/browser/test`: one round trip to the connected extension,
 * started by the user. Opens no tab and attaches no debugger.
 */
export interface WebBrowserTestResult {
  /** The connection that answered (its `connectedAt` matches `WebBrowserStatus.extension`). */
  readonly extension: {
    readonly version: string;
    readonly protocol: number;
    readonly connectedAt: string;
    readonly platform?: WebBrowserPlatform;
    readonly features: readonly string[];
    /** The fingerprint the answering worker reported, as in `WebBrowserStatus`. */
    readonly build?: string;
    /** Its layout, as in `WebBrowserStatus`. */
    readonly layout?: WebBrowserExtensionLayout;
  };
  readonly roundTripMs: number;
  /** The API permissions Chrome has granted the extension; `null` when Chrome's permissions API failed to answer. */
  readonly permissions: readonly string[] | null;
  /** All sites, only some (the user limited site access in Chrome), none, or `unknown` when Chrome failed to say. */
  readonly hostAccess: "all" | "some" | "none" | "unknown";
}

/** One tab of a conversation's group, as the owner's console shows it. */
export interface WebBrowserTab {
  readonly targetId: string;
  readonly title: string;
  /** Host name only, never a path or query. Empty for pages without one. */
  readonly host: string;
  /** `agent` for tabs an agent opened, `user` for tabs the user shared into the group. */
  readonly origin: "agent" | "user";
  /** The tab an agent worked on most recently. */
  readonly active: boolean;
  readonly userDriving: boolean;
}

/**
 * `POST /api/v1/browser/threads/:threadId`: one conversation's group now.
 * Reading it never opens a session or attaches a debugger; `sessionOpen`
 * false means the relay has no tab list for it (no agent used it since Chrome
 * connected).
 */
export interface WebBrowserThreadDetail {
  readonly connected: boolean;
  readonly sessionOpen: boolean;
  readonly platform: WebBrowserPlatform | null;
  readonly features: readonly string[];
  readonly group: { readonly title: string };
  readonly tabs: readonly WebBrowserTab[];
  readonly driver: "agent" | "user" | "idle";
  readonly handoff: WebBrowserHandoffDetail | null;
}

/** The waiting handoff of one conversation, as its detail shows it. */
export interface WebBrowserHandoffDetail {
  readonly handoffId: string;
  readonly reason: string;
  readonly expiresAt: string;
  readonly targetId?: string;
}

/**
 * `POST /api/v1/browser/threads/:threadId/focus` body; the answer is
 * {@link WebBrowserFocusResult}. `POST …/screenshot` takes the same body and
 * answers with an `image/jpeg` that is never stored.
 */
export interface WebBrowserTabRequest {
  readonly targetId: string;
}

/** What Chrome reported right after the console asked it to show a tab. */
export interface WebBrowserFocusResult {
  readonly active: boolean;
  readonly windowFocused: boolean;
}

/** The console's answer to a pending handoff. */
export interface WebBrowserHandoffResolution {
  readonly outcome: "done" | "cancelled";
}

/**
 * The payload of every `thread.changed`/`threads.changed` that names a
 * conversation.
 *
 * The fresh summary travels WITH the event: one that only named a conversation
 * cost every connected console a page of its bucket to find out what had
 * changed about a row it was already holding. A removal has no summary left to
 * carry, so it says so.
 */
export type WebThreadChangedPayload =
  | { readonly thread: WebThread }
  | { readonly threadId: string; readonly removed: true };

/**
 * The payload of every `projects.changed` that names a
 * project, mirroring {@link WebThreadChangedPayload}.
 *
 * The fresh summary travels WITH the event so a console never re-reads a
 * listing to learn what changed about a row it already holds. A removal has
 * no summary left to carry, so it says so.
 */
export type WebProjectChangedPayload =
  | { readonly project: WebProject }
  | { readonly projectId: string; readonly removed: true };

/**
 * What an `agents.changed` says about itself.
 *
 * A pin is a one-field write the writing tab already applied from the PATCH
 * response, so it names the agent and the new state rather than telling every
 * console to re-read the bootstrap, its skills and its cron. Discovery-driven
 * invalidations carry nothing: an agent that appeared, went away, or advertises
 * something different can have changed anything at all.
 */
export type WebAgentsChangedPayload =
  | { readonly sourceId: string; readonly pinned: boolean }
  | undefined;

/**
 * One edit to a message's part array.
 *
 * Ops are ordered so that applying them front to back is always well defined: a
 * `truncate` comes first when the array shrank, and the rest ascend by index,
 * which is also why an index never names a slot the shortened array lost.
 */
export type WebMessageDeltaOp =
  /** Text streamed onto the end of the `text`/`reasoning` part at `index`. */
  | { readonly op: "append"; readonly index: number; readonly delta: string }
  /** The whole part at `index`, replaced or appended one past the end. */
  | { readonly op: "set"; readonly index: number; readonly part: WebMessagePart }
  /** Drop every part from `length` onward. Emitted first when it is emitted. */
  | { readonly op: "truncate"; readonly length: number };

/**
 * One persisted parts write, as content rather than an invalidation hint.
 *
 * A streaming answer is rewritten every ~50 ms, and a hint made every console
 * answer each one by re-reading the whole conversation. This says what actually
 * changed instead. `baseSeq` is the version the ops apply to and `seq` the one
 * they produce: a client whose message is not at `baseSeq` has missed a write
 * and must re-read that message rather than apply anything.
 */
export interface WebMessageDelta {
  readonly messageId: string;
  /** The message's {@link WebMessage.seq} BEFORE this write. */
  readonly baseSeq: number;
  /** The message's `seq` after it, always `baseSeq + 1`. */
  readonly seq: number;
  readonly status: WebMessageStatus;
  readonly updatedAt: string;
  /**
   * {@link WebMessage.finishedAt}, carried by the write that SETS it.
   *
   * The turn's wall-clock window is `createdAt` to this, and a console holding
   * only the first half had to re-read the whole conversation at every turn
   * finish to draw it. Absent on every write that leaves the turn running.
   */
  readonly finishedAt?: string;
  /** Full replacement snapshot when provider routing metadata changed. */
  readonly attribution?: WebRunAttribution;
  readonly ops: readonly WebMessageDeltaOp[];
}

/**
 * The payload of a `message.changed`: the message moved, go and read it.
 *
 * `deltaDeclined` is NOT part of the wire contract -- the event stream strips
 * it, and a browser reads the same two fields either way. It marks the hint the
 * delta path emits when the delta it built would have cost more than the
 * message it describes, so the stream layer can tell one write-rate frame from
 * a reconciliation and rate-limit only the first.
 */
export interface WebMessageChangedPayload {
  readonly messageId: string;
  readonly updatedAt: string;
  readonly deltaDeclined?: true;
}

export interface WebEvent {
  readonly id: string;
  readonly version: typeof WEB_API_VERSION;
  readonly type: WebEventType;
  readonly at: string;
  readonly threadId?: string;
  /**
   * Event-specific detail. A payload-less `agents.changed` invalidates the
   * bootstrap snapshot; see {@link WebAgentsChangedPayload}.
   */
  readonly payload?: unknown;
}

/** Payload vocabulary for the v1 SSE wire; omitted payloads are invalidation hints. */
export interface WebEventPayloadMap {
  readonly ready: { readonly version: typeof WEB_API_VERSION; readonly iconVersion?: string };
  readonly "console.appearance.changed": undefined;
  readonly "agents.changed": WebAgentsChangedPayload;
  readonly "cron.changed": { readonly sourceId: string; readonly jobId?: string };
  readonly "threads.changed": WebThreadChangedPayload | undefined;
  readonly "thread.changed": WebThreadChangedPayload;
  readonly "tags.changed": WebTagChangedPayload;
  readonly "projects.changed": WebProjectChangedPayload;
  readonly "message.changed": Omit<WebMessageChangedPayload, "deltaDeclined">;
  readonly "message.delta": WebMessageDelta;
  readonly "turn.changed": { readonly turn: WebRunState };
  readonly "attachment.changed": { readonly attachment: WebAttachment } | { readonly attachmentId: string; readonly removed: true };
  readonly "push.pending": { readonly eventId: string; readonly threadId: string; readonly ackToken: string };
  /** Invalidation hint: re-read the first Inbox page. Carries no item content. */
  readonly "inbox.changed": undefined;
  readonly "browser.changed": WebBrowserStatus;
}

/** Discriminated wire envelope. The legacy, permissive WebEvent remains unchanged. */
export type WebTypedEvent = {
  [K in WebEventType]: Omit<WebEvent, "type" | "payload"> & { readonly type: K } & (
    undefined extends WebEventPayloadMap[K]
      ? { readonly payload?: Exclude<WebEventPayloadMap[K], undefined> }
      : { readonly payload: WebEventPayloadMap[K] }
  );
}[WebEventType];

export interface CreateWebThreadInput {
  readonly sourceId: string;
  /** Explicit draft choice; absent inherits the web default and null selects config. */
  readonly model?: string | null;
  /** Explicit draft choice; absent inherits the web default and null selects config. */
  readonly effort?: string | null;
  /** Optional project the new conversation joins; same agent, not archived. */
  readonly projectId?: string;
  readonly context1M?: boolean | null;
}

export interface PutWebAgentRunSettingsInput {
  readonly model: string | null;
  readonly effort: string | null;
  readonly context1M?: boolean | null;
}

export interface PatchWebAgentInput {
  readonly pinned: boolean;
}

/**
 * Star or unstar one exact preset tuple. Both are idempotent: starring an
 * existing tuple and unstarring an absent one change nothing.
 */
export interface PatchWebAgentRunPresetsInput {
  readonly action: "star" | "unstar";
  readonly preset: WebRunPreset;
}

export interface PatchWebThreadInput {
  readonly tagIds?: readonly string[];
  readonly title?: string;
  readonly archived?: boolean;
  readonly model?: string | null;
  readonly effort?: string | null;
  /**
   * Move the conversation into a project, or detach it back to the agent with
   * `null`. Never combined with `ifRunConfigUnset`.
   */
  readonly projectId?: string | null;
  /**
   * Compare-and-set: apply nothing unless this conversation still has NO run
   * override. The console's one-time adoption of a browser-local preference
   * reads the thread and then writes it, and between those two calls another
   * tab (or another device) can set a real override -- an unconditional write
   * then makes the adopting tab's stale local value the final server state.
   * The precondition is checked and the write applied in one synchronous step,
   * so nothing can interleave. When it does not hold the current thread comes
   * back untouched, which is exactly what the caller must adopt.
   */
  readonly ifRunConfigUnset?: boolean;
  readonly context1M?: boolean | null;
}

export interface StartWebTurnInput {
  /** Default true. False uses only explicit selections and agent defaults, never mutable thread overrides. */
  readonly inheritRunSettings?: boolean;
  readonly text?: string;
  readonly quote?: WebQuote;
  readonly attachmentIds?: readonly string[];
  readonly model?: string;
  readonly effort?: string;
  readonly context1M?: boolean | null;
}

export interface StartWebLiveInputInput {
  readonly text: string;
}

export interface StartWebSubmissionInput extends StartWebTurnInput {
  readonly submissionId: string;
}

export interface StartWebComposerSubmissionInput extends StartWebSubmissionInput {
  readonly browserMode: "off" | "shared" | "isolated";
  /** Use Computer for this exact message. Omitted means not selected. */
  readonly computerUse?: true;
  /**
   * Whether the agent may start a capability itself for this message, per
   * capability not selected manually: neutral (see WebAgentEntryRequest) or
   * `off` (the user turned it off). Sent only when the console advertises
   * `browserExtension.agentEntryVersion` and the agent `agentEntry`. Never a
   * grant: the console decides, and the agent's use is confirmed live.
   */
  readonly agentEntry?: WebAgentEntryRequest;
}

/** The requested agent-started capabilities of one composer submission. */
export interface WebAgentEntryRequest {
  /** `auto` remains isolated only. `auto-with-chrome` also permits connected Chrome. */
  readonly browser?: "auto" | "auto-with-chrome" | "off";
  /** The agent's configured desktop control. */
  readonly computer?: "auto" | "off";
}

/** One capability the agent started for the running response. */
export interface WebAgentAccessSlot {
  readonly state: "starting" | "active";
  /** Always `agent`: started by the agent, not selected by the user. */
  readonly origin: "agent";
}

/**
 * Live, unstored projection of what the agent itself started in the running
 * turn. Appears with the first start; a capability is listed only while it is
 * starting or active and disappears when it is stopped, fails or ends. Absent
 * once the turn ends. Observation only, never a grant.
 */
export interface WebAgentAccess {
  readonly turnId: string;
  /** Increases with every change in this console process; a lower one is stale. */
  readonly revision: number;
  /** Isolated only, so older clients never mistake Chrome for an isolated session. */
  readonly browser?: WebAgentAccessSlot;
  /** Mutually exclusive with browser. Both use capability `browser` for Stop. */
  readonly chrome?: WebAgentAccessSlot;
  /** Terminal feedback for a started browser, until turn settlement. */
  readonly browserEnd?: { readonly mode: "shared" | "isolated"; readonly reason: "stopped" | "disconnected" | "unavailable" };
  readonly computer?: WebAgentAccessSlot;
}

export interface WebSubmissionReceipt {
  readonly submissionId: string;
  readonly threadId: string;
  readonly outcome: "turn" | "live-input" | "rejected";
  readonly reason?:
    | "active_attachments_unsupported"
    | "unsupported_targeting"
    | "closed_before_dispatch"
    | "operator_inactive"
    | "operator_unsupported"
    | "operator_too_large"
    | "operator_full"
    | "operator_invalid"
    | "mailbox_unsupported"
    | "mailbox_closed"
    | "mailbox_failed";
  readonly disposition?: "pending" | "queued";
  readonly messageId?: string;
  readonly turnId?: string;
  readonly message?: WebMessage;
  readonly turn?: WebRunState;
}

export interface WebLiveInputReceipt {
  readonly message: WebMessage;
  readonly disposition: "pending" | "queued";
}

export interface CreateWebUploadInput {
  readonly name: string;
  readonly contentType?: string;
  readonly sizeBytes?: number;
}

export type { CapabilityActionsSnapshot as WebCapabilityActionsSnapshot, CapabilityActionInput as WebCapabilityActionInput, CapabilityActionSaveInput as WebCapabilityActionSaveInput, CapabilityActionPreview as WebCapabilityActionPreview, CapabilityActionSaved as WebCapabilityActionSaved } from "@mono-agent/channel-operator/client";

export type { CredentialSnapshot as WebCredentialSnapshot, CredentialSaveRequest as WebCredentialSaveRequest, CredentialRequest as WebCredentialRequest, CredentialSaved as WebCredentialSaved } from "@mono-agent/channel-operator/client";

/** Local console accounting, not a vendor/account billing statement. */
export interface WebUsageAnalyticsQuery {
  readonly from: string;
  readonly to: string;
  readonly bucket: "hour" | "day";
  readonly timeZone?: string;
}
export interface WebUsageAnalytics extends WebUsageAnalyticsQuery {
  readonly schema: "mono-agent.usage-analytics.v1";
  readonly sourceId: string;
  readonly timeZone: string;
  readonly computedAt: string;
  readonly attribution: "message-created-at";
  readonly scope: "retained-conversations";
  readonly total: WebUsageSlice;
  readonly buckets: readonly {
    readonly start: string;
    readonly end: string;
    readonly total: WebUsageSlice;
    readonly models: readonly (WebUsageSlice & { readonly provider: string | null; readonly model: string | null; readonly other?: true })[];
  }[];
  readonly topConversations: readonly { readonly threadId: string; readonly title: string; readonly usage: WebUsageSlice }[];
  readonly topProjects: readonly { readonly projectId: string; readonly name: string; readonly usage: WebUsageSlice; readonly projectSummaryUsage: WebUsageSlice }[];
  readonly unassignedUsage: WebUsageSlice;
  readonly coverage: {
    readonly messages: number;
    readonly conversations: number;
    readonly projects: number;
    readonly containsRunningUsage: boolean;
    readonly tokensPartial: boolean;
    readonly costPartial: boolean;
  };
}

/**
 * Opt-in console time tracking. Console-wide on the console host, never per
 * person: every browser and device that reaches the console shares one state
 * and one history. `epoch` fences buffered activity across pause, resume and
 * clear; `serverTime` lets a browser stamp activity on the server's clock.
 * Browser profiles may be named devices (a random key kept in that profile's
 * site storage); a device is a browser profile, never a person.
 */
export type WebConsoleTimeState = "off" | "on" | "paused";
export interface WebConsoleTimeTracking {
  readonly state: WebConsoleTimeState;
  readonly epoch?: string;
  /** When the current on/paused period began. */
  readonly since?: string;
  readonly retentionDays: 90;
  readonly hasHistory: boolean;
  readonly serverTime: string;
}
export interface WebConsoleTimeTrackingResponse {
  readonly tracking: WebConsoleTimeTracking;
}
export type WebConsoleTimeAction = "enable" | "pause" | "resume" | "clear" | "disable";
/** `clear` and `disable` delete history and require `confirmed: true`. */
export interface WebConsoleTimeTrackingChange {
  readonly action: WebConsoleTimeAction;
  readonly confirmed?: true;
}
/** One active stretch, in server-clock epoch milliseconds frozen at capture. */
export interface WebConsoleTimeSegment {
  readonly start: number;
  readonly end: number;
  /** The conversation on screen; absent means other console time. */
  readonly threadId?: string;
}
export interface WebConsoleTimeActivity {
  readonly epoch: string;
  /** This browser profile's random device key (32 lowercase hex); absent when it cannot keep one. */
  readonly device?: string;
  readonly segments: readonly WebConsoleTimeSegment[];
}
/** Look up (registering with a default name) or rename this browser profile, under the current epoch. */
export interface WebConsoleTimeDeviceRequest {
  readonly epoch: string;
  readonly device: string;
  readonly name?: string;
}
export interface WebConsoleTimeDevice {
  /** Opaque per-console number; not the browser's key. */
  readonly deviceId: number;
  readonly name: string;
}
/** `device` is null when the console already keeps the maximum number of devices. */
export interface WebConsoleTimeDeviceResponse {
  readonly device: WebConsoleTimeDevice | null;
  readonly tracking: WebConsoleTimeTracking;
}
/** Inclusive local end date, a day count and the viewer's IANA zone; at most one scope filter. */
export interface WebConsoleTimeQuery {
  readonly date: string;
  readonly days?: number | string;
  readonly timeZone: string;
  readonly sourceId?: string;
  readonly projectId?: string;
  readonly threadId?: string;
}
export type WebConsoleTimeScope =
  | { readonly kind: "console" }
  | { readonly kind: "agent"; readonly sourceId: string; readonly label: string }
  | { readonly kind: "project"; readonly projectId: string; readonly sourceId: string; readonly name: string }
  | { readonly kind: "conversation"; readonly threadId: string; readonly sourceId: string; readonly projectId: string | null; readonly title: string; readonly archived: boolean };
export interface WebConsoleTimeOmitted {
  readonly count: number;
  readonly seconds: number;
}
export interface WebConsoleTimeReport {
  readonly schema: "mono-agent.console-time.v1";
  readonly computedAt: string;
  readonly timeZone: string;
  /** Inclusive local calendar dates. */
  readonly startDate: string;
  readonly endDate: string;
  readonly from: string;
  readonly to: string;
  readonly estimate: { readonly idleCapSeconds: 120; readonly slotSeconds: 5; readonly attention: "visible-focused-input" };
  readonly tracking: WebConsoleTimeTracking;
  /** Older activity has been removed by retention. */
  readonly retainedFrom: string;
  /** The range starts before `retainedFrom`, so early days can be incomplete. */
  readonly partialRange: boolean;
  readonly scope: WebConsoleTimeScope;
  /** `otherSeconds` (time outside a retained conversation) is reported only for the console scope. */
  readonly totals: { readonly seconds: number; readonly conversationSeconds: number; readonly otherSeconds?: number };
  readonly days: readonly {
    readonly date: string;
    readonly start: string;
    readonly end: string;
    readonly seconds: number;
    readonly conversationSeconds: number;
    readonly otherSeconds?: number;
  }[];
  /** `unassignedSeconds`: this agent's conversations without a project, computed from every row. */
  readonly agents: readonly { readonly sourceId: string; readonly label: string; readonly seconds: number; readonly unassignedSeconds: number }[];
  readonly projects: readonly { readonly projectId: string; readonly sourceId: string; readonly name: string; readonly seconds: number }[];
  readonly conversations: readonly {
    readonly threadId: string;
    readonly sourceId: string;
    readonly projectId: string | null;
    readonly title: string;
    readonly archived: boolean;
    readonly seconds: number;
  }[];
  /**
   * Console scope only (empty otherwise): each named browser profile's own
   * active time, counted once across its tabs and retries. Profiles used at
   * the same moment each count it, so these can add up to more than the total.
   */
  readonly devices: readonly (WebConsoleTimeDevice & { readonly seconds: number })[];
  /** Console scope only: time from browsers that could not keep a device key, or beyond the device limit. */
  readonly unattributedDeviceSeconds: number;
  /** Rows beyond the list caps, with their exact total. */
  readonly omitted: {
    readonly agents: WebConsoleTimeOmitted;
    readonly projects: WebConsoleTimeOmitted;
    readonly conversations: WebConsoleTimeOmitted;
    readonly devices: WebConsoleTimeOmitted;
  };
}

/*
 * Host update view (`GET /api/v1/host/update`). The console host injects an
 * adapter that maps its read-only update snapshot onto these DTOs; the web
 * package never imports the app. Every field is HTTP-safe: no absolute paths,
 * no git or transport output, and fixed messages keyed by code. Commit
 * subjects and release notes are untrusted plain text: render them as text.
 */
export type WebHostUpdateChannel = "stable" | "nightly";
export type WebHostUpdateSourceKind = "existing-checkout" | "updater-managed-clone" | "npm-install" | "unsupported";
export type WebHostUpdateBuild =
  | { readonly state: "attested"; readonly commit: string; readonly sourceState: "clean" | "dirty"; readonly completedAt: string }
  | { readonly state: "unattested"; readonly reason: "missing" | "malformed" | "unsafe" | "building" }
  | { readonly state: "not-applicable" };
export type WebHostUpdateRelation = "equal" | "behind" | "ahead" | "diverged" | "dirty" | "unattested" | "unknown";
export type WebHostUpdateAvailability =
  | { readonly state: "up-to-date" }
  | { readonly state: "available" }
  | { readonly state: "not-available" | "unknown"; readonly reason: string; readonly message: string };
export interface WebHostUpdateTarget {
  readonly channel: WebHostUpdateChannel;
  /** `main` (nightly) or `v<version>` (stable). */
  readonly ref: string;
  readonly commit?: string;
  readonly version?: string;
}
export type WebHostUpdateChanges =
  | { readonly kind: "none" }
  | {
    readonly kind: "commits"; readonly from: string; readonly to: string; readonly total: number;
    readonly commits: readonly { readonly commit: string; readonly subject: string }[]; readonly truncated: boolean;
  }
  | {
    readonly kind: "release-notes"; readonly version: string; readonly source: "changelog-at-tag" | "github-release";
    readonly text: string; readonly truncated: boolean;
  }
  | { readonly kind: "unavailable"; readonly code: string; readonly reason: string };
/**
 * Newsworthy changes between the installed build and the target: the
 * user-facing CHANGELOG entries present at the target but not at the
 * installed build, grouped by release (`unreleased` for entries not yet in a
 * release). Untrusted plain text, bounded; render as text. Absent on older
 * hosts and where the host cannot read both CHANGELOGs (npm installs).
 */
export interface WebHostUpdateHighlights {
  readonly releases: readonly { readonly version: string; readonly entries: readonly string[] }[];
  /** Entries were left out to keep the list bounded. */
  readonly truncated: boolean;
}
export type WebHostUpdateRunningBuild =
  | { readonly state: "unknown"; readonly reason: "build_identity_unavailable" | "not_running" | "no_live_source" | "ambiguous_source" }
  | {
    readonly state: "known"; readonly version: string; readonly commit?: string; readonly sourceState?: "clean" | "dirty";
    readonly matchesInstall: boolean | null; readonly matchesTarget: boolean | null;
  };
export interface WebHostUpdateService {
  /** Opaque, stable id; never a launchd label or path. */
  readonly id: string;
  readonly kind: "agent" | "web-console";
  readonly displayName: string;
  readonly ownership: "owned" | "managed-elsewhere" | "unknown";
  readonly ownershipEvidence: "loaded" | "on-disk" | "none";
  readonly ownershipReason: string;
  readonly loaded: boolean | null;
  readonly runningBuild: WebHostUpdateRunningBuild;
  readonly needsRestart: boolean;
}
export interface WebHostUpdateError { readonly code: string; readonly message: string; readonly at: string }
export interface WebHostUpdateStatus {
  readonly channel: WebHostUpdateChannel;
  readonly channelSource: "policy" | "default";
  readonly enrollment: "enrolled" | "default" | "mismatch" | "invalid";
  readonly install: {
    readonly sourceKind: WebHostUpdateSourceKind; readonly packageVersion: string | null; readonly build: WebHostUpdateBuild;
  };
  readonly target: WebHostUpdateTarget | null;
  readonly relation: WebHostUpdateRelation | null;
  readonly availability: WebHostUpdateAvailability | null;
  readonly changes: WebHostUpdateChanges | null;
  /**
   * How far the install is behind an available target (source checkouts
   * only): commits to a stable release tag, and releases the target's
   * CHANGELOG lists newer than the installed build's version. Each part is
   * absent when the host cannot say it; the whole field on older hosts.
   */
  readonly behind?: { readonly commits?: number; readonly releases?: number };
  /** What the target brings; see {@link WebHostUpdateHighlights}. */
  readonly highlights?: WebHostUpdateHighlights;
  readonly rollout: {
    readonly targetBuilt: boolean | null;
    readonly restart: {
      readonly state: "no_target" | "target_not_built" | "restart_pending" | "on_target" | "unknown";
      readonly ownedRunning: number; readonly onTarget: number; readonly needsRestart: number; readonly unknown: number;
    };
  };
  /** `systemd`: Linux systemd user services (roster and status; Apply is refused there). */
  readonly inventory: "launchd" | "systemd" | "unsupported";
  readonly services: readonly WebHostUpdateService[];
  readonly lastCheckedAt: string | null;
  readonly lastAttemptAt: string | null;
  readonly stale: boolean;
  readonly staleReason: "never_checked" | "check_failed" | "install_changed" | "inputs_changed" | "policy_unusable" | null;
  readonly error: WebHostUpdateError | null;
  readonly autoCheck: boolean;
  /**
   * The effective console-started-update preference of the host's update
   * policy: true without a policy, and for an enrolled policy unless it sets
   * `"allowConsoleApply": false` (a legacy v1 policy's false is read as true);
   * false for an invalid policy or one that enrolls another install.
   * Settings → Console → Updates can start an update when `apply.available`
   * is true; the host checks authorization again on Apply.
   */
  readonly allowConsoleApply: boolean;
  /** Whether this snapshot can be confirmed; the host checks again at admission. */
  readonly apply: {
    readonly available: boolean;
    /** Every independent reason Apply is unavailable (older hosts send at most one, without remedy or services). */
    readonly reasons: readonly WebHostUpdateApplyReason[];
    /**
     * Fixed texts saying what is checked only once Apply runs: for
     * `first-move` (a candidate, not a verified update) what only the clone
     * can tell; for `update`, a host pnpm whose version only running it tells.
     */
    readonly unverified?: readonly string[];
    /** `update` only: which pnpm the build would run, when the host knows it locally (an exact X.Y.Z version). */
    readonly buildTool?: { readonly source: "host" | "private" | "install"; readonly version: string };
    /**
     * When the host last assessed readiness (`reasons` from its admission
     * checks, `unverified`, `buildTool`). Snapshots between assessments
     * reuse it; a check assesses again. Absent: not assessed (or an older host).
     */
    readonly readinessCheckedAt?: string;
    /**
     * `update`: build and restart in place (a source checkout). `first-move`:
     * an npm host on nightly moves every owned running service to the
     * host-chosen managed clone (Update all only). `resume`: finish an
     * interrupted move. Absent: an older host (treat as `update`).
     */
    readonly mode?: "update" | "first-move" | "resume";
    /** `resume` only: the interrupted move from the host's journal; a resume confirms exactly this. */
    readonly resumeTarget?: WebHostUpdateResumeTarget;
  };
}
/**
 * Why Apply is unavailable: a stable code and fixed public text, plus (for
 * readiness blockers from the host's admission checks) the owner's next
 * step and the services it names by opaque id, safe display name and fixed
 * ownership reason. Never a path, launchd label or tool output.
 */
export interface WebHostUpdateApplyReason {
  readonly code: string;
  readonly message: string;
  readonly remedy?: string;
  readonly services?: readonly { readonly id: string; readonly displayName: string; readonly reason: string }[];
}
/** An interrupted move, as the host journal records it (never cached `main`). */
export interface WebHostUpdateResumeTarget {
  readonly operationId: string;
  /** Frozen target commit (full SHA). */
  readonly commit: string;
  /** Confirmation revision: changes on every host transition, so a stale or replayed confirmation is refused. */
  readonly revision: string;
}
export type WebHostUpdate =
  /** `not_managed`: foreground/standalone console or a platform without the update view. */
  | { readonly state: "unsupported"; readonly reason: "not_managed" | "controller_unrecorded" | "controller_unverified" }
  | { readonly state: "ready"; readonly status: WebHostUpdateStatus };
export interface WebHostUpdateView {
  readonly update: WebHostUpdate;
  /** A manual or scheduled check is in flight. */
  readonly checking: boolean;
}
export interface WebHostUpdateCheckResult extends WebHostUpdateView {
  /** This refresh's error (fixed public text); the cached one is `update.status.error`. */
  readonly checkError: WebHostUpdateError | null;
}
/** Only a comparison against host-resolved state, never an update source or ref. */
export type WebHostUpdateExpectedTarget = {
  /** Full commit SHA (for stable: the peeled release tag commit). */
  readonly commit: string;
  readonly checkedAt: string;
} & ({ readonly channel: "nightly" } | { readonly channel: "stable"; readonly version: string });

export type WebHostUpdateSelection = { readonly all: true } | {
  /** Opaque service IDs from the host status, not launchd labels. */
  readonly agents: readonly string[];
  readonly console: boolean;
};

/**
 * Either a confirmed target (an update, or a first move with `{ all: true }`)
 * or a confirmed resume of the host's interrupted move (`{ all: true }`).
 * The browser never names a channel, path or upstream.
 */
export type WebHostUpdateApplyRequest =
  | { readonly confirmed: true; readonly selection: WebHostUpdateSelection; readonly expectedTarget: WebHostUpdateExpectedTarget }
  | { readonly confirmed: true; readonly selection: { readonly all: true }; readonly resume: WebHostUpdateResumeTarget };

export type WebHostUpdateApplyResult = { readonly result: "accepted"; readonly operationId: string }
  | { readonly result: "nothing-to-do" };

/** Adapter-only decision. Diagnostics are for redacted host logs, never the wire. */
export type WebHostUpdateApplyDecision = (WebHostUpdateApplyResult | { readonly result: "uncertain" } | {
  readonly result: "refused";
  readonly code: "console_apply_disabled" | "console_apply_unsupported" | "update_target_changed"
    | "update_in_progress" | "update_preflight_refused" | "update_not_started";
  /** Fixed, path- and log-free public text. */
  readonly message: string;
}) & { readonly diagnostic?: unknown };

export type WebHostUpdateServiceProgress = {
  readonly id: string;
  readonly kind: "agent" | "web-console";
  readonly displayName: string;
  /**
   * `needs-repair`: the update stopped it and its definitions now match
   * neither what was stopped nor the replacement (an interrupted write).
   * It is left untouched, and the owner must repair it on the host.
   */
  readonly state: "pending" | "restarting" | "new" | "failed" | "not-running" | "on-target" | "skipped-managed-elsewhere" | "skipped-changed" | "needs-repair";
  /** When the row entered its current state or sub-step (host clock). Absent on older hosts. */
  readonly since?: string;
  /** While `restarting`: what the restart is doing now (advisory). Absent on older hosts. */
  readonly step?: WebHostUpdateServiceStep;
};

/**
 * A service restart's current sub-step. Agents: `verifying-runtime` →
 * `replacing` → `waiting-ready` → `verifying`; the console: `staging` →
 * `stopping` → `publishing` → `launching` → `waiting-ready` → `verifying`.
 * A browser shows a code it does not know as generic text.
 */
export type WebHostUpdateServiceStep =
  | "verifying-runtime" | "replacing" | "staging" | "stopping" | "publishing" | "launching" | "waiting-ready" | "verifying";

/**
 * One part of an update, in order: `prepare` (admission until the updater
 * runs), `clone` (a move only), `build`, `preflight` (every service checked
 * and the target staged before anything stops), `agents` and `console`.
 * `completed`/`total` count the segment's own steps (`preflight` in
 * thousandths when detailed); `total` is null when the host cannot say.
 */
export interface WebHostUpdateSegment {
  readonly id: "prepare" | "clone" | "build" | "preflight" | "agents" | "console";
  readonly state: "pending" | "active" | "done" | "skipped" | "failed";
  readonly completed: number;
  readonly total: number | null;
  readonly startedAt?: string;
  readonly endedAt?: string;
}

/** What the update is doing now. A browser shows a code it does not know as generic text. */
export type WebHostUpdateStepCode =
  | "preparing" | "creating-clone" | "verifying-plan" | "holding" | "checking-out" | "installing" | "building" | "attesting"
  | "checking-services" | "inspecting" | "validating" | "staging" | "restarting-agents" | "replacing-console" | "finishing";

/**
 * Determinate progress: segments by step count (no time estimate). The
 * journal is the source; `detailed` says the host also had its runner's
 * advisory sub-steps (preflight counts, restart sub-steps). Absent on older
 * hosts: show the coarse `stage` instead.
 */
export interface WebHostUpdateProgress {
  readonly phase: WebHostUpdateSegment["id"] | "finishing" | "done";
  readonly segments: readonly WebHostUpdateSegment[];
  readonly step?: { readonly code: WebHostUpdateStepCode; readonly since: string; readonly completed?: number; readonly total?: number };
  readonly detailed: boolean;
}

export interface WebHostUpdateOperation {
  readonly operationId: string;
  /** `move`: the first move of an npm host's services to the managed clone. Absent: an update. */
  readonly kind?: "update" | "move";
  readonly target: { readonly channel: WebHostUpdateChannel; readonly commit: string; readonly version?: string };
  readonly updatedAt: string;
  /** When the operation was admitted (host clock). Absent on older hosts. */
  readonly startedAt?: string;
  /** Segmented progress; absent on older hosts. `stage` keeps its meaning. */
  readonly progress?: WebHostUpdateProgress;
  /**
   * A move only: its confirmation revision (as `apply.resumeTarget.revision`).
   * It changes on every host transition, including one between two polls
   * that leaves the result unchanged.
   */
  readonly revision?: string;
  /** `creating-clone`: a move fetches and publishes the managed clone (before `building`). */
  readonly stage: "preparing" | "creating-clone" | "building" | "restarting-services" | "restarting-console";
  readonly result: "active" | "succeeded" | "failed" | "interrupted";
  /** Interrupted only: true until the host has reconciled the unfinished journal (a move: until it is resumed). */
  readonly recoveryRequired?: boolean;
  /** Owned service IDs to match against the roster for recovery from an earlier failed restart. */
  readonly retryServiceIds?: readonly string[];
  readonly services: readonly WebHostUpdateServiceProgress[];
  /**
   * A failed, interrupted or abandoned operation: its typed cause in fixed
   * public text with the next step (never the journal's detail or tool
   * output). Absent on older hosts and while active or succeeded.
   */
  readonly failure?: { readonly code: string; readonly message: string; readonly remedy: string };
}

export interface WebHostUpdateOperationView {
  /** The latest operation on this install; the host retains one journal. */
  readonly operation: WebHostUpdateOperation | null;
}

/** Injected by the console host. Must be single-flight and HTTP-safe. */
export interface WebHostUpdateAdapter {
  /** Cached status: no network and no fetch. */
  status(): Promise<WebHostUpdate>;
  /** Explicit refresh, shared with any in-flight scheduled check. */
  check(): Promise<{ readonly update: WebHostUpdate; readonly checkError: WebHostUpdateError | null }>;
  checking(): boolean;
  /** A rejection means no admission was attempted. Return `uncertain` when admission itself threw. */
  apply?(request: WebHostUpdateApplyRequest): Promise<WebHostUpdateApplyDecision>;
  /** Read the latest journal without mutating it. */
  operation?(): Promise<WebHostUpdateOperation | "unreadable" | null>;
}

export type {
  AgentSettingsSnapshot as WebAgentSettingsSnapshot, AgentSettingsPreviewInput as WebAgentSettingsPreviewInput,
  AgentSettingsPreview as WebAgentSettingsPreview, AgentSettingsSaveInput as WebAgentSettingsSaveInput,
  AgentSettingsSaved as WebAgentSettingsSaved,
} from "@mono-agent/channel-operator/client";

export type {
  SettingsV2Group, SettingsV2Snapshot, SettingsV2PreviewInput, SettingsV2Preview, SettingsV2SaveInput, SettingsV2Saved,
  SettingsV2SubagentProfileCells, SettingsV2SubagentProfileEditCells, SettingsV2SubagentModelCells, SettingsV2SubagentModelEditCells,
} from "@mono-agent/channel-operator/client";
