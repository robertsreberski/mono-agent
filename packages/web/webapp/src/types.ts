// Wire types belong to the producer. These type-only references never load
// server modules into the browser bundle.
import type * as Wire from "../../src/contracts.js";
import type {
  AgentMcpAppResource,
  ChannelAskOption,
  ChannelAskQuestion,
  ChannelAskAnswer,
  ChannelAskSnapshot,
  ChannelAskSubmissionResult,
  SessionToolHistoryEventMetadata,
} from "@mono-agent/contracts";

export type {
  ProcessJobState,
  ProcessJobProjection,
  ProcessJobSubagentProgress,
  ProviderAuthMethod,
  ProviderAuthProviderStatus,
  ProviderAuthStatusSnapshot,
  ProviderAuthSessionSnapshot,
  ProviderAuthCheckResult,
  ProviderAuthCheckSessionSnapshot,
} from "@mono-agent/contracts";

export const API_VERSION: typeof Wire.WEB_API_VERSION = 1;

export type WebTheme = Wire.WebTheme;
export type ConsoleIdentity = Wire.WebConsoleIdentity;
export type PushBootstrap = Wire.WebPushBootstrap;
export type PushSubscriptionStatus = Wire.WebPushSubscriptionStatus;
export type AgentStatus = Wire.WebAgentStatus;
export type NotificationTriggerKind = Wire.WebThreadNotificationTriggerKind;
export type RunStatus = Wire.WebRunStatus;
export type AgentAccess = Wire.WebAgentAccess;
export type ModelOption = Wire.WebModelOption;
export type RunSettingSource = Wire.WebRunSettingSource;
export type AgentRunSettings = Wire.WebAgentRunSettings;
export type AgentSummary = Wire.WebAgentSummary;
export type RunPreset = Wire.WebRunPreset;
export type RestartOperation = Wire.WebAgentRestartOperation;
export type HostUpdateView = Wire.WebHostUpdateView;
export type HostUpdateCheckResult = Wire.WebHostUpdateCheckResult;
export type HostUpdateStatus = Wire.WebHostUpdateStatus;
export type HostUpdateApplyRequest = Wire.WebHostUpdateApplyRequest;
export type HostUpdateOperation = Wire.WebHostUpdateOperation;
export type HostUpdateService = Wire.WebHostUpdateService;
export type RestartProposalPart = Extract<Wire.WebMessagePart, { readonly type: "restart_proposal" }>;
export type RestartProposalAvailability = Wire.WebRestartProposalAvailability;
export type SkillAvailability = Wire.WebSkillAvailability;
export type SkillUnavailableReason = Wire.WebSkillUnavailableReason;
export type SkillInfo = Wire.WebSkillInfo;
export type AgentSkillRegistry = Wire.WebSkillRegistry;
export type RunSelection = Wire.WebRunSelection;
export type RunExecution = Wire.WebRunExecution;
export type RunTransition = Wire.WebRunTransition;
export type RunRetry = Wire.WebRunRetry;
export type RunAttribution = Wire.WebRunAttribution;
export type RunState = Wire.WebRunState;
export type JobActivity = Wire.WebJobActivity;
export type ToolCallStatus = Wire.WebToolCallStatus;
export type ToolCall = Wire.WebToolCall;
export type MessagePart = Wire.WebMessagePart;
export type WebAttachment = Wire.WebAttachment;
export type WebQuote = Wire.WebQuote;
export type MessageDeltaOp = Wire.WebMessageDeltaOp;
export type MessageDelta = Wire.WebMessageDelta;
export type CronRunStatus = Wire.WebCronRunStatus;
export type CronHealth = Wire.WebCronHealth;
export type CronRun = Wire.WebCronRunSummary;
export type CronJob = Wire.WebCronJob;
export type CronOverview = Wire.WebCronOverview;
export type WebEvent = Wire.WebEvent;
export type ModelCatalogPage = Wire.WebModelPage;
export type AgentProvider = Wire.WebAgentProvider;
export type CatalogModel = Wire.WebCatalogModel;
export type StartTurnInput = Wire.StartWebTurnInput;
export type RunActivity = Wire.WebRunActivity;
export type RouteSelection = Wire.WebRouteSelection;
export type ProjectColor = Wire.WebProjectColor;
export type ProjectSummary = Wire.WebProject;
export type ProjectChangedPayload = Wire.WebProjectChangedPayload;
export type ConversationMarkerPart = Wire.WebConversationMarkerPart;
export type ProjectIdentity = Wire.WebProjectIdentity;
export type TagColor = Wire.WebTagColor;
export type TagSummary = Wire.WebTag;
export type CreateTagInput = Wire.CreateWebTagInput;
export type PatchTagInput = Wire.PatchWebTagInput;
export type TagChangedPayload = Wire.WebTagChangedPayload;
export type ChannelConfigView = Wire.WebChannelConfigView;
export type CronConfirmation = Wire.WebCronConfirmation;
export type CronMutationResult<T> = Wire.WebCronMutationResult<T>;
export type CronReplySnapshotKind = Wire.WebCronReplySnapshotKind;
export type CronReplyContextPart = Wire.WebCronReplyContextPart;

export type AskOption = ChannelAskOption;
export type AskQuestion = ChannelAskQuestion;
export type AskAnswer = ChannelAskAnswer;
export type AskSnapshot = ChannelAskSnapshot;
export type AskSubmissionResult = ChannelAskSubmissionResult;
export type SessionToolHistoryMetadata = SessionToolHistoryEventMetadata;
export type UploadLimits = Wire.WebBootstrap["limits"] & { readonly anyFile?: boolean };

// Locally minted optimistic messages and persisted caches can predate these
// server fields. Keep that browser compatibility explicit and narrowly scoped.
export type ThreadSummary = Omit<Wire.WebThread, "runModel" | "runEffort">
  & Partial<Pick<Wire.WebThread, "runModel" | "runEffort">>;
export type WebMessage = Omit<Wire.WebMessage, "seq"> & Partial<Pick<Wire.WebMessage, "seq">>;
export type ThreadDetail = Omit<Wire.WebThreadDetail, "thread" | "messages"> & {
  readonly thread: ThreadSummary;
  readonly messages: readonly WebMessage[];
};
export type ThreadPage = Omit<Wire.WebThreadPage, "threads"> & { readonly threads: readonly ThreadSummary[] };
export type ThreadSearchHit = Omit<Wire.WebThreadSearchHit, "thread"> & { readonly thread: ThreadSummary };
export type ThreadSearchPage = Omit<Wire.WebThreadSearchPage, "hits"> & { readonly hits: readonly ThreadSearchHit[] };
export type MessagePage = Omit<Wire.WebMessagePage, "messages"> & { readonly messages: readonly WebMessage[] };
export type CronRunPage = Omit<Wire.WebCronRunPage, "messages"> & { readonly messages?: readonly WebMessage[] };
export type InboxItem = Wire.WebInboxItem;
export type InboxItemKind = Wire.WebInboxItemKind;
export type InboxPage = Wire.WebInboxPage;
export type InboxIndexEntry = Wire.WebInboxIndexEntry;
export type InboxIndexPage = Wire.WebInboxIndexPage;
export type ActiveThreads = Omit<Wire.WebActiveThreads, "threads"> & { readonly threads: readonly ThreadSummary[] };
export type Bootstrap = Omit<Wire.WebBootstrap, "threads" | "activeThreads"> & {
  readonly threads: readonly ThreadSummary[];
  readonly activeThreads?: ActiveThreads;
};
export type LiveInputReceipt = Omit<Wire.WebLiveInputReceipt, "message"> & { readonly message: WebMessage };
export type SubmissionReceipt = Omit<Wire.WebSubmissionReceipt, "message"> & { readonly message?: WebMessage };
export type CronReplyReceipt = Omit<Wire.WebCronReplyReceipt, "thread" | "messages"> & {
  readonly thread: ThreadSummary;
  readonly messages: readonly WebMessage[];
};

/** Browser-derived states wrap the live endpoint while a refresh is in flight. */
export type SkillRegistryState =
  | AgentSkillRegistry
  | { readonly status: "loading"; readonly items: readonly [] }
  | {
      readonly status: "stale";
      readonly items: readonly SkillInfo[];
      readonly total: number;
      readonly truncated?: true;
    };


/**
 * Per-tool-call metadata the console renders but assistant-ui's tool-call part cannot
 * type. These fields ride in that part's single `artifact` slot, so they are wrapped
 * together rather than competing for it.
 */
export interface ToolCallArtifact {
  readonly history?: unknown;
  readonly structuredResult?: unknown;
  readonly executionMs?: number;
  /** See {@link ToolCall.resultTruncated}; carried through assistant-ui's one metadata slot. */
  readonly resultTruncated?: boolean;
  readonly resultBytes?: number;
  readonly argsTruncated?: boolean;
  readonly argsBytes?: number;
}


export type McpAppPart = Extract<MessagePart, { readonly type: "mcp_app" }>;

export interface McpAppResource extends Omit<AgentMcpAppResource, "app"> {
  readonly app: McpAppPart;
  readonly connected: boolean;
}


export const DEFAULT_UPLOAD_LIMITS: UploadLimits = {
  maxFileBytes: 20 * 1024 * 1024,
  maxFilesPerTurn: 10,
  maxTurnBytes: 64 * 1024 * 1024,
  accept: [],
};

// Provider usage meters read the producer's own subpath (types only; no runtime import).
export type { ProviderUsage, ProviderUsageSnapshot, ProviderUsageId } from "@mono-agent/contracts/provider-usage";

export type { WebCapabilitySetupSnapshot } from "../../src/contracts.js";

export type { WebCapabilityActionsSnapshot, WebCapabilityActionInput, WebCapabilityActionSaveInput, WebCapabilityActionPreview, WebCapabilityActionSaved } from "../../src/contracts.js";

export type WebCredentialSnapshot = Wire.WebCredentialSnapshot;
export type WebCredentialSaveRequest = Wire.WebCredentialSaveRequest;
export type WebCredentialRequest = Wire.WebCredentialRequest;
export type WebCredentialSaved = Wire.WebCredentialSaved;

export type {
  AgentSettingsSnapshot, AgentSettingsPreviewInput, AgentSettingsPreview, AgentSettingsSaveInput, AgentSettingsSaved,
} from "../../../channel-operator/src/agent-settings.js";
