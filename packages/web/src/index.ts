/**
 * `@mono-agent/web` — persistent, always-on local/LAN browser console for
 * discovering mono-agent instances and driving independent conversations.
 */
export {
  DEFAULT_WEB_HOST,
  DEFAULT_WEB_PORT,
  startWebServer,
} from "./server.js";
export type { StartWebServerOptions, WebServerHandle } from "./server.js";
export type { WebStableExtensionConsole, WebStableExtensionHost, WebStableExtensionPreparation } from "./browser-extension-stable-folder.js";

export {
  defaultWebStateDir,
  prepareWebState,
  prepareWebStatePaths,
  resetWebState,
  resolveWebStatePaths,
} from "./state-paths.js";
export type { WebStatePathOptions, WebStatePaths } from "./state-paths.js";
export { compactWebState } from "./compact.js";
export type { CompactWebStateOptions, CompactWebStateResult, WebStateFileSizes } from "./compact.js";

export {
  beginWebExternalTurn,
  createWebConsoleToolClient,
  createWebAgentLogoClient,
  createWebSharedBrowserClient,
  confirmWebBrowserTurn,
  receiveWebUploads,
  confirmWebAgentEntry,
  deliverWebNotification,
  markWebExternalConversationGone,
  readWebHarnessConversations,
  resolveWebExternalProjectDestination,
  syncWebExternalConversations,
} from "./notification-client.js";
export { AGENT_LOGO_MAX_BYTES, AGENT_LOGO_FORMATS } from "./agent-logo.js";
export { withProjectContext } from "./project-context.js";
export type { ProjectContextSource } from "./project-context.js";
export type {
  BeginWebExternalTurnInput,
  WebExternalObservationInput,
  WebExternalTurn,
  DeliverWebNotificationInput,
  DeliverWebNotificationOptions,
  DeliverWebNotificationResult,
  DeliverWebProcessJobNotificationInput,
  DeliverWebThreadNotificationInput,
  WebBrowserHandoffOutcome,
  WebSharedBrowserConnection,
} from "./notification-client.js";

export {
  discoverAcpBridgeAgents,
  defaultTraceRegistryDir,
  discoverOperatorAgents,
  isTrustedOperatorBaseUrl,
  operatorBaseUrlFromMetadata,
} from "./discovery.js";
export type {
  DiscoverAcpBridgeAgentsOptions,
  DiscoverOperatorAgentsOptions,
  DiscoveredOperatorAgent,
} from "./discovery.js";

export { OperatorClient } from "./operator-client.js";
export type {
  OperatorClientOptions,
  OperatorConnection,
  OperatorInfo,
  OperatorTurnInput,
  OperatorTurnResult,
} from "./operator-client.js";

export {
  ACP_BRIDGE_DISCOVERY_SCHEMA,
  ACP_BRIDGE_SOURCE_SCHEMA,
  ACP_BRIDGE_VERSION,
  ACP_PROTOCOL_VERSION,
  DEFAULT_WEB_THEME,
  WEB_API_VERSION,
  WEB_CONSOLE_NAME_MAX_CHARACTERS,
  WEB_MAX_CONCURRENT_UPLOADS,
  WEB_MAX_ACTIVE_ATTACHMENT_TURN_BYTES,
  WEB_MAX_FILES_PER_TURN,
  WEB_MAX_LIVE_INPUTS_PER_THREAD,
  WEB_MAX_PROJECT_CONTEXT_CHARACTERS,
  WEB_MAX_PROJECT_NAME_CHARACTERS,
  WEB_MAX_STAGED_UPLOAD_BYTES,
  WEB_MAX_STAGED_UPLOADS,
  WEB_MAX_QUEUED_ATTACHMENT_TURNS,
  WEB_MAX_TURN_ATTACHMENT_BYTES,
  WEB_STAGED_UPLOAD_TTL_MS,
  WEB_THEMES,
} from "./contracts.js";
export type {
  AcpBridgeDiscovery,
  AcpBridgeSourceDescriptor,
  AcpBridgeSourceHealth,
  CreateWebCronReplyInput,
  CreateWebProjectInput,
  CreateWebThreadInput,
  CreateWebUploadInput,
  PatchWebAgentInput,
  PatchWebAgentRunPresetsInput,
  PatchWebProjectInput,
  PatchWebThreadInput,
  PutWebAgentRunSettingsInput,
  StartWebLiveInputInput,
  StartWebSubmissionInput,
  StartWebComposerSubmissionInput,
  StartWebTurnInput,
  WebAgentsChangedPayload,
  WebAgentStatus,
  WebAgentRunSettings,
  WebAgentSummary,
  WebRunPreset,
  WebAgentRestartSupport,
  WebAgentRestartStage,
  WebAgentRestartOutcome,
  WebAgentRestartOperation,
  WebRestartProposalAvailability,
  WebAttachment,
  WebBootstrap,
  WebBootstrapScope,
  WebThreadListScope,
  PatchWebConsoleAppearance,
  WebCompactionPreview,
  WebConsoleAppearance,
  WebConsoleIdentity,
  WebCronReplyReceipt,
  WebCronReplyContextPart,
  WebCronReplySnapshotKind,
  WebEvent,
  WebEventType,
  WebEventPayloadMap,
  WebBrowserGroupStatus,
  WebBrowserStatus,
  WebBrowserReadiness,
  WebBrowserHandoff,
  WebBrowserHandoffResolution,
  WebBrowserExtensionPackage,
  WebBrowserExtensionLayout,
  WebBrowserExtensionStableFolder,
  WebBrowserExtensionStableFolderReason,
  WebBrowserPlatform,
  WebBrowserTab,
  WebBrowserThreadDetail,
  WebBrowserHandoffDetail,
  WebBrowserTabRequest,
  WebBrowserFocusResult,
  WebTypedEvent,
  WebLiveInputReceipt,
  WebSubmissionReceipt,
  WebMessage,
  WebMessageDelta,
  WebMessageDeltaOp,
  WebMessagePart,
  WebMessageStatus,
  WebModelOption,
  WebTag,
  WebTagColor,
  CreateWebTagInput,
  PatchWebTagInput,
  WebTagChangedPayload,
  WebExternalConversation,
  WebExternalConversationChannel,
  WebExternalConversationState,
  WebProject,
  WebProjectColor,
  WebConversationMarkerPart,
  WebProjectIdentity,
  WebProjectChangedPayload,
  WebNotificationTriggerKind,
  WebThreadNotificationTriggerKind,
  WebPushBootstrap,
  WebPushSubscriptionState,
  WebPushSubscriptionStatus,
  WebQuote,
  WebRunState,
  WebRunAttribution,
  WebRunExecution,
  WebRunRetry,
  WebRunSelection,
  WebRunTransition,
  WebRunSettingSource,
  WebRunStatus,
  WebSkillAvailability,
  WebSkillInfo,
  WebSkillRegistry,
  WebSkillUnavailableReason,
  WebThread,
  WebWakeSchedule,
  WebWakeScheduleDefinition,
  WebJobActivity,
  WebThreadChangedPayload,
  WebThreadDetail,
  WebThreadUsage,
  WebUsageSlice,
  WebUsageTokens,
  WebThreadSearchHit,
  WebThreadSearchPage,
  SearchWebThreadsInput,
  WebThreadTrigger,
  WebTheme,
  WebHostUpdate,
  WebHostUpdateAdapter,
  WebHostUpdateApplyDecision,
  WebHostUpdateApplyReason,
  WebHostUpdateApplyRequest,
  WebHostUpdateCheckResult,
  WebHostUpdateResumeTarget,
  WebHostUpdateOperation,
  WebHostUpdateHighlights,
  WebHostUpdateProgress,
  WebHostUpdateSegment,
  WebHostUpdateServiceProgress,
  WebHostUpdateServiceStep,
  WebHostUpdateStepCode,
  WebHostUpdateError,
  WebHostUpdateStatus,
  WebHostUpdateView,
} from "./contracts.js";

export {
  WEB_SEARCH_HIGHLIGHT_CLOSE,
  WEB_SEARCH_HIGHLIGHT_OPEN,
  WEB_THREAD_SEARCH_MAX,
  WEB_THREAD_SEARCH_MIN_QUERY,
} from "./store.js";

export { WebConsoleError } from "./errors.js";

export { CONVERSATION_READ_NOTICE } from "./console-tools.js";
export type { ConsoleToolScope, ConsoleToolOperation, ConsoleToolName, ExternalConsoleToolScope, WebConsoleToolScope } from "./console-tools.js";

export type { WebVoiceConfig } from "./voice-config.js";

export type { WebCapabilitySetupSnapshot } from "./contracts.js";

export type { WebCapabilityActionsSnapshot, WebCapabilityActionInput, WebCapabilityActionSaveInput, WebCapabilityActionPreview, WebCapabilityActionSaved } from "./contracts.js";

export { inspectWebConsoleAppearance, parseManagedWebAppearanceStartup } from "./console-appearance.js";
export type { WebConsoleStartupMode } from "./console-appearance.js";

export { inspectConsoleTime, type InspectConsoleTimeOptions } from "./console-time-inspect.js";
export { formatConsoleDuration, plainConsoleLabel } from "./console-time.js";
export type { WebConsoleTimeDevice, WebConsoleTimeQuery, WebConsoleTimeReport, WebConsoleTimeScope, WebConsoleTimeState, WebConsoleTimeTracking } from "./contracts.js";

export type { WebAgentSettingsSnapshot, WebAgentSettingsPreviewInput, WebAgentSettingsPreview, WebAgentSettingsSaveInput, WebAgentSettingsSaved } from "./contracts.js";

export type {
  ManagedSettingsStatus, SettingsEligibility, SettingsReconnect, SettingsRecovery,
  SettingsRestoreReview, SettingsRestartDisposition, SettingsSaveRequest, SettingsV2RestoreReview, SettingsV2SaveRequest, WebManagedSettingsController,
} from "./managed-settings.js";
