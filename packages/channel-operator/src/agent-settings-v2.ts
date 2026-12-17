import { SUBAGENT_AGENT_DEFAULT } from "@mono-agent/contracts/subagent-presentation";
import { AGENT_SETTINGS_EFFORTS, AGENT_SETTINGS_MAX_EDITS, AgentSettingsError, parseAgentSettingsPreview, parseAgentSettingsPreviewInput, parseAgentSettingsSaveAndRestartInput, parseAgentSettingsSaveAndRestartResult, parseAgentSettingsSaveInput, parseAgentSettingsSaved, type AgentSettingsChange, type AgentSettingsEdit, type AgentSettingsEffect, type AgentSettingsIssue, type AgentSettingsProcess, type AgentSettingsSaveAndRestartContext, type AgentSettingsSaveAndRestartInput, type AgentSettingsSaveAndRestartResult, type AgentSettingsSaveInput, type AgentSettingsSaved, type AgentSettingsUndoReason } from "./agent-settings.js";

// The efforts `agy --effort` accepts, as ANTIGRAVITY_EFFORT_ORDER in @mono-agent/contracts; kept here because
// this module also runs in the browser, where the contracts entry point can't be loaded.
const ANTIGRAVITY_EFFORT_ORDER: readonly string[] = ["none", "low", "medium", "high", "xhigh", "max"];
export const SETTINGS_V2_REQUEST_BYTES = 64 * 1024;
export const SETTINGS_V2_RESPONSE_BYTES = 128 * 1024;
export const SETTINGS_V2_MAX_ROWS = 32;
export const SETTINGS_V2_PROMPT_BYTES = 8 * 1024;
export type SettingsV2Group = "delegation" | "tools" | "sandbox" | "web" | "providers" | SettingsV2CredentialChannel | "cron" | "webhook-endpoints" | "trigger-folders" | "helpers";
export const SETTINGS_V2_GROUPS = ["delegation", "tools", "sandbox", "web", "providers", "telegram", "slack", "webhook", "openai-api", "cron", "webhook-endpoints", "trigger-folders", "helpers"] as const satisfies readonly SettingsV2Group[];
export const SETTINGS_V2_CLAIM = { version: 2, groups: SETTINGS_V2_GROUPS } as const;

const profiles = { name: "id", description: "text", prompt: "prompt", promptPath: "path", model: "model", effort: AGENT_SETTINGS_EFFORTS,
  allowedTools: "tools", disallowedTools: "tools", mcpServers: "servers", maxTurns: "integer", timeoutMs: "duration",
  // With model "@antigravity-cli": a pinned model ID, or approved model choices and this profile's own default, and the mode.
  antigravityModel: "text", antigravityMode: ["auto", "accept-edits", "read-only", "skip-permissions"],
  antigravityChoices: "tools", antigravityDefault: "id",
  // With model "@choices": a fixed list or "@all" and one default; external consent is explicit for lists.
  modelChoices: "role-model-choices", defaultModel: "role-default-model", shareWithAntigravity: "consent" } as const;
// A choice with model "@antigravity-cli" is an approved Antigravity CLI model: an exact ID, or a model agy lists
// at several efforts with each effort's exact ID (`effort=id` cells), and a label. Each profile picks its own default; pricing is automatic.
const models = { name: "id", model: "model", context1M: "boolean", antigravityModel: "text", antigravityEfforts: "effort-map", label: "text" } as const;
const peers = { alias: "id", sourceId: "peer" } as const;
const searchBackends = ["searxng", "ollama", "codex", "keyless", "duckduckgo", "startpage", "parallel", "local"] as const;
const fetchProviders = ["local", "parallel"] as const;
const providerCells = { id: "id", type: ["ollama", "lmstudio", "openai_compat"], baseUrl: "endpoint", enabled: "boolean",
  trustPublicUrl: "boolean", maxAdvertisedModels: "integer" } as const;
const providerModelCells = { name: "model", alias: "model", displayName: "text", enabled: "boolean",
  "capabilities.tool_use": "boolean", "capabilities.reasoning": "boolean", "capabilities.reasoning_mode": ["none", "toggle", "effort"],
  "capabilities.reasoning_levels": "effort-list", "capabilities.reasoning_disable_supported": "boolean", "capabilities.vision": "boolean",
  "capabilities.json_mode": "boolean", "capabilities.context_window": "positive", "capabilities.num_ctx": "positive", "capabilities.max_tokens": "positive",
  "capabilities.family": "text", "capabilities.advertised_capabilities": "advertised-list",
  "pricing.input_per_million": "price", "pricing.cached_input_per_million": "price", "pricing.cache_write_per_million": "price", "pricing.output_per_million": "price" } as const;
const telegramGroupModes = ["any", "mention", "listen"] as const;
const telegramTopics = { chatId: "chat-id", topicId: "positive", groupMode: ["inherit", ...telegramGroupModes] } as const;
const telegramCommands = { command: "command-name", description: "text", prompt: "prompt" } as const;
const slackAction = { prompt: "prompt", channelId: "channel-id", ackText: "text", threadReply: "boolean" } as const;
const slackShortcuts = { callbackId: "action-id", ...slackAction } as const;
const slackHomeButtons = { actionId: "action-id", label: "text", ...slackAction } as const;
const cronJobs = { id: "job-id", enabled: "boolean", expression: "cron-expression", timezone: "timezone", prompt: "prompt", conversationId: "conversation-id",
  maxRunMs: "duration", notify: "boolean", notifyConversationId: "destination", notifyFailureCooldownHours: "positive", model: "model", effort: AGENT_SETTINGS_EFFORTS } as const;
const webhookEndpoints = { name: "endpoint-name", path: "endpoint-path", enabled: "boolean", mode: ["sync", "async"], prompt: "prompt", notify: "boolean",
  notifyConversationId: "destination", model: "model", effort: AGENT_SETTINGS_EFFORTS, maxRunMs: "duration" } as const;
// The field ids are protocol identifiers, never caller-supplied JSON paths.
export const SETTINGS_V2_FIELDS = {
  "subagents.enabled": ["delegation", "subagents", "boolean"],
  "subagents.definitions": ["delegation", "subagents", { keys: profiles, ordered: false }],
  "subagents.models": ["delegation", "subagents", { keys: models, ordered: true }],
  "subagents.maxConcurrent": ["delegation", "subagents", "integer"],
  "subagents.maxPerTurn": ["delegation", "subagents", "integer"],
  "subagents.timeoutMs": ["delegation", "subagents", "duration"],
  "subagents.commandTimeoutMs": ["delegation", "subagents", "duration"],
  "subagents.maxTurns": ["delegation", "subagents", "integer"],
  "subagents.providerRetryBudgetMs": ["delegation", "subagents", "duration"],
  "subagents.inline.enabled": ["delegation", "subagents", "boolean"],
  "subagents.inline.allowedTools": ["delegation", "subagents", "tools"],
  "subagents.instances.enabled": ["delegation", "subagent-instances", "boolean"],
  "subagents.instances.maxPerConversation": ["delegation", "subagent-instances", "integer"],
  "subagents.instances.idleTtlMs": ["delegation", "subagent-instances", "duration"],
  "subagents.instances.maxTurns": ["delegation", "subagent-instances", "integer"],
  peers: ["delegation", "peers", { keys: peers, ordered: false }],
  "tools.allowedTools": ["tools", "tool-policy", "tools"],
  "tools.disallowedTools": ["tools", "tool-policy", "tools"],
  "tools.filesystem.readableRoots": ["tools", "files-history", "folders"],
  "tools.filesystem.writableRoots": ["tools", "files-history", "folders"],
  "tools.conversationSearch.datedSnippets": ["tools", "files-history", "boolean"],
  "tools.conversationRead.enabled": ["tools", "files-history", "boolean"],
  "tools.mcpConfigPath": ["tools", "mcp", "path"],
  "tools.mcpRequestContextServers": ["tools", "mcp", "servers"],
  "tools.continuationServers": ["tools", "mcp", "servers"],
  "tools.mcpCallTimeoutMs": ["tools", "mcp", "duration"],
  "tools.mcpCallMaxTotalTimeoutMs": ["tools", "mcp", "duration"],
  "tools.computerUse.backend": ["tools", "computer-use", ["cua-driver"]],
  "tools.computerUse.command": ["tools", "computer-use", "executable"],
  "sandbox.mode": ["sandbox", "sandbox", ["native", "off"]],
  "sandbox.network.mode": ["sandbox", "sandbox", ["none", "localhost", "allowlist", "all"]],
  "sandbox.network.allowlist": ["sandbox", "sandbox", "hosts"],
  "sandbox.readableRoots": ["sandbox", "sandbox", "folders"],
  "sandbox.writableRoots": ["sandbox", "sandbox", "folders"],
  "sandbox.denyWrite": ["sandbox", "sandbox", "folders"],
  "sandbox.fallback": ["sandbox", "sandbox", ["fail-closed", "unsafe-host-process"]],
  "tools.web.coordination": ["web", "web-search", ["process", "host"]],
  "tools.web.search.backend": ["web", "web-search", { chain: searchBackends }],
  "tools.web.search.maxRequestsPerRun": ["web", "web-search", "positive"],
  "tools.web.search.searxng.endpoint": ["web", "web-search", "endpoint"],
  "tools.web.search.ollama.baseUrl": ["web", "web-search", "endpoint"],
  "tools.web.search.ollama.trustPublicUrl": ["web", "web-search", "boolean"],
  "tools.web.search.codex.model": ["web", "web-search", "model"],
  "tools.web.fetch.provider": ["web", "web-fetch", { chain: fetchProviders }],
  "tools.web.fetch.render": ["web", "web-fetch", ["never", "auto"]],
  "tools.web.fetch.browserCommand": ["web", "web-fetch", "executable"],
  providers: ["providers", "provider-definitions", { keys: providerCells, ordered: false, models: providerModelCells }],
  "providers.piNative.transport": ["providers", "provider-definitions", ["auto", "sse", "websocket", "websocket-cached"]],
  "providers.piNative.cacheRetention": ["providers", "provider-definitions", ["short", "long"]],
  "providers.piNative.promptCacheDiagnostics": ["providers", "provider-definitions", "boolean"],
  "providers.piNative.piMaxRetries": ["providers", "provider-definitions", "integer"],
  "providers.piNative.maxRetryDelayMs": ["providers", "provider-definitions", "duration"],
  "providers.piNative.requestRetryBudgetMs": ["providers", "provider-definitions", "duration"],
  "telegram.enabled": ["telegram", "telegram", "boolean"],
  "telegram.allowedChatIds": ["telegram", "telegram", "chat-ids"],
  "telegram.allowAllChats": ["telegram", "telegram", "boolean"],
  "telegram.groupMode": ["telegram", "telegram", telegramGroupModes],
  "telegram.stripMentionText": ["telegram", "telegram", "boolean"],
  "telegram.topics": ["telegram", "telegram", { keys: telegramTopics, ordered: false }],
  "telegram.commands": ["telegram", "telegram", { keys: telegramCommands, ordered: true }],
  "telegram.reactions": ["telegram", "telegram", "reactions"],
  "telegram.quietHours.start": ["telegram", "telegram", "clock"],
  "telegram.quietHours.end": ["telegram", "telegram", "clock"],
  "telegram.quietHours.timezone": ["telegram", "telegram", "text"],
  "telegram.sendTools.scope": ["telegram", "telegram", ["producing-conversation"]],
  "telegram.sendTools.pathScope": ["telegram", "telegram", ["run-output"]],
  "telegram.projects.enabled": ["telegram", "telegram", "boolean"],
  "telegram.attachments.maxBytes": ["telegram", "telegram", "bytes"],
  "telegram.attachments.downloadTimeoutMs": ["telegram", "telegram", "duration"],
  "telegram.attachments.maxUploadBytes": ["telegram", "telegram", "bytes"],
  "telegram.transport.ipFamily": ["telegram", "telegram", "ip-family"],
  "telegram.pollWatchdogMs": ["telegram", "telegram", "duration"],
  "slack.enabled": ["slack", "slack", "boolean"],
  "slack.allowedChannelIds": ["slack", "slack", "channel-ids"],
  "slack.allowAllChannels": ["slack", "slack", "boolean"],
  "slack.botUserIds": ["slack", "slack", "channel-ids"],
  "slack.mentionTextAliases": ["slack", "slack", "tokens"],
  "slack.stripMentionText": ["slack", "slack", "boolean"],
  "slack.unfurlLinks": ["slack", "slack", "boolean"],
  "slack.unfurlMedia": ["slack", "slack", "boolean"],
  "slack.resolveUserNames": ["slack", "slack", "boolean"],
  "slack.resolveChannelNames": ["slack", "slack", "boolean"],
  "slack.threadContext.enabled": ["slack", "slack", "boolean"],
  "slack.threadContext.maxMessages": ["slack", "slack", "integer"],
  "slack.threadContext.requestLimit": ["slack", "slack", "positive"],
  "slack.threadContext.timeoutMs": ["slack", "slack", "duration"],
  "slack.threadContext.includeBotMessages": ["slack", "slack", "boolean"],
  "slack.shortcuts": ["slack", "slack", { keys: slackShortcuts, ordered: false }],
  "slack.homeTab.enabled": ["slack", "slack", "boolean"],
  "slack.homeTab.headerText": ["slack", "slack", "text"],
  "slack.homeTab.buttons": ["slack", "slack", { keys: slackHomeButtons, ordered: true }],
  "slack.heartbeatIntervalMs": ["slack", "slack", "duration"],
  "slack.heartbeatTimeoutMs": ["slack", "slack", "duration"],
  "slack.reconnectInitialBackoffMs": ["slack", "slack", "duration"],
  "slack.reconnectMaxBackoffMs": ["slack", "slack", "duration"],
  "slack.reconnectStabilityMs": ["slack", "slack", "duration"],
  "slack.reconnectStartupGraceMs": ["slack", "slack", "duration"],
  "slack.drainDeadlineMs": ["slack", "slack", "duration"],
  "webhook.enabled": ["webhook", "webhook", "boolean"],
  "webhook.host": ["webhook", "webhook", "listener-host"],
  "webhook.port": ["webhook", "webhook", "port"],
  "webhook.allowNonLoopback": ["webhook", "webhook", "boolean"],
  "webhook.defaultMode": ["webhook", "webhook", ["sync", "async"]],
  "webhook.retentionMs": ["webhook", "webhook", "duration"],
  "webhook.maxStoredRequests": ["webhook", "webhook", "positive"],
  "webhook.maxRunMs": ["webhook", "webhook", "duration"],
  "webhook.maxAttachmentBytes": ["webhook", "webhook", "bytes"],
  "openaiApi.enabled": ["openai-api", "openai-api", "boolean"],
  "openaiApi.host": ["openai-api", "openai-api", "listener-host"],
  "openaiApi.port": ["openai-api", "openai-api", "port"],
  "openaiApi.allowNonLoopback": ["openai-api", "openai-api", "boolean"],
  "openaiApi.basePath": ["openai-api", "openai-api", "text"],
  "openaiApi.modelId": ["openai-api", "openai-api", "text"],
  "cron.jobs": ["cron", "cron", { keys: cronJobs, ordered: false }],
  // Endpoint rows are their own negotiated group, shown inside the Webhook node.
  "webhook.endpoints": ["webhook-endpoints", "webhook", { keys: webhookEndpoints, ordered: false }],
  "cron.dir": ["trigger-folders", "cron", "path"],
  "webhook.dir": ["trigger-folders", "webhook", "path"],
  // Shared saved-profile values: written as `subagents.definitions: { defaults, profiles }`.
  "subagents.definitions.defaults.model": ["helpers", "profile-defaults", "model"],
  "subagents.definitions.defaults.effort": ["helpers", "profile-defaults", AGENT_SETTINGS_EFFORTS],
  "subagents.definitions.defaults.allowedTools": ["helpers", "profile-defaults", "tools"],
  "subagents.definitions.defaults.disallowedTools": ["helpers", "profile-defaults", "tools"],
  "subagents.definitions.defaults.mcpServers": ["helpers", "profile-defaults", "servers"],
  // The only typed ProcessJobs keys. Shared with background commands; every other key stays in the file.
  "processJobs.enabled": ["helpers", "background-jobs", "boolean"],
  "processJobs.maxActivePerConversation": ["helpers", "background-jobs", "positive"],
  "processJobs.maxConcurrent": ["helpers", "background-jobs", "positive"],
} as const;
export type SettingsV2Field = keyof typeof SETTINGS_V2_FIELDS;
export type SettingsV2Capability = typeof SETTINGS_V2_FIELDS[SettingsV2Field][1];
export const SETTINGS_V2_FIELD_IDS = Object.keys(SETTINGS_V2_FIELDS) as SettingsV2Field[];
export type SettingsV2Scalar = boolean | number | string | readonly string[];
export interface SettingsV2Prompt { readonly bytes: number; readonly digest: string }
type SettingsV2ReadCells = Readonly<Record<string, SettingsV2Scalar | SettingsV2Prompt>>;
type SettingsV2EditCells = Readonly<Record<string, SettingsV2Scalar | null>>;
export interface SettingsV2ModelRow { readonly handle: string; readonly cells: SettingsV2ReadCells; readonly opaque?: true }
export interface SettingsV2ModelRowEdit { readonly handle?: string; readonly cells: SettingsV2EditCells }
export interface SettingsV2Row extends SettingsV2ModelRow {
  readonly models?: readonly SettingsV2ModelRow[];
  readonly modelsUnavailable?: "opaque-value" | "collection-too-large";
  readonly addressUnavailable?: "opaque-value";
  readonly credentialBound?: true;
  readonly builtin?: true;
  readonly afterRestart?: true;
  /** A Cron job declares a check before running; its command stays in the agent folder. */
  readonly preflight?: true;
  /** A Webhook endpoint's saved path is a route pattern: kept as written and edited in the agent folder. */
  readonly pattern?: true;
}
export interface SettingsV2RowEdit extends SettingsV2ModelRowEdit { readonly models?: readonly SettingsV2ModelRowEdit[] }
export type SettingsV2Edit = { readonly kind: "unset"; readonly field: SettingsV2Field }
  | { readonly kind: "set"; readonly field: SettingsV2Field; readonly value: SettingsV2Scalar }
  | { readonly kind: "rows"; readonly field: SettingsV2Field; readonly rows: readonly SettingsV2RowEdit[] };
export type SettingsV2Value = { readonly state: "unset" | "invalid" } | { readonly state: "oversized"; readonly count: number }
  | { readonly state: "value"; readonly value: SettingsV2Scalar | readonly SettingsV2Row[] };
const activationCodes = ["needs-token", "needs-both-tokens", "needs-audience", "setup-unfinished", "save-not-confirmed", "credential-fence-unreadable", "durable-env-unavailable"] as const;
const reasons = ["platform-unsupported", "path-platform-unsupported","protection-off", "desktop-unavailable", "needs-bujo", "needs-agent-tools", "needs-mcp-file", "mcp-unavailable", "credential-bound", "opaque-value", "collection-too-large", "environment", ...activationCodes, "cron-legacy", "endpoint-legacy"] as const;
const targets = ["memory", "tool-policy", "sandbox", "mcp"] as const;
export interface SettingsV2Unavailable { readonly code: typeof reasons[number]; readonly target?: typeof targets[number] }
/** Verified Markdown inventory and source for one start. Environment values are not reflected. */
export interface SettingsV2FolderStart {
  readonly source: "default" | "config" | "environment" | "host";
  readonly state: "found" | "missing" | "unsafe" | "oversized";
  readonly count?: number;
  /** Name of the winning environment variable, never its value. */
  readonly environment?: "MONO_AGENT_CRON_DIR" | "MONO_AGENT_WEBHOOK_DIR";
}
export interface SettingsV2FolderBinding {
  readonly managed: SettingsV2FolderStart;
  readonly shell?: SettingsV2FolderStart;
  readonly kept?: true;
  /** The retained config binding was verified to resolve outside the agent folder. */
  readonly outside?: true;
}
export interface SettingsV2Projection { readonly folderBinding?: SettingsV2FolderBinding; readonly id: SettingsV2Field; readonly saved: SettingsV2Value; readonly defaultTokens?: readonly string[]; readonly promptPathUnavailable?: "path-platform-unsupported"; readonly unavailable?: SettingsV2Unavailable; readonly environment?: string }
export type SettingsV2SandboxMode = "native" | "off" | "omitted";
export interface SettingsV2Sandbox {
  readonly configured: SettingsV2SandboxMode;
  readonly loadedMode?: SettingsV2SandboxMode;
  readonly effective: "native" | "off" | "blocked" | "unsafe-host-process" | "unprobed";
  readonly network: "none" | "localhost" | "allowlist" | "all";
  readonly fallback: "fail-closed" | "unsafe-host-process";
  readonly retainedJobs: number;
}
/** Read-only ProcessJobs facts for the Helpers group. Never paths, never the private store. */
export interface SettingsV2BackgroundLimits {
  readonly enabled: boolean;
  readonly maxActivePerConversation: number;
  readonly maxConcurrent: number;
  /** JSON-only trusted-host posture (`processJobs.unsafeAllowUnprotectedState`). */
  readonly unprotectedState: boolean;
}
export interface SettingsV2BackgroundProjection {
  /** Whether this host and the saved routes can run background work at all. */
  readonly support: "supported" | "platform-unsupported" | "routes-not-pi-native" | "invalid";
  /** What the saved file asks for; absent when the saved block can't be read. */
  readonly saved?: SettingsV2BackgroundLimits & {
    /** Explicit `processJobs.maxRuntimeMs`; absent means each helper run uses its own budget plus settlement. */
    readonly maxRuntimeMs?: number;
    readonly maxQueued: number;
    readonly maxQueueAgeMs: number;
    readonly maxChainDepth: number;
  };
  /** Native protection the saved file requires for job storage; never probed. */
  readonly protection?: { readonly required: boolean; readonly retainedRoots: number; /** The ProcessJobs registry is unusable: commands and turns are refused. */ readonly blocked?: true };
  readonly defaults: { readonly maxActivePerConversation: number; readonly maxConcurrent: number };
  readonly caps: { readonly maxActivePerConversation: number; readonly maxConcurrent: number };
  /** What this running process loaded. `unknown` whenever it is not proven. */
  readonly loaded: { readonly state: "off" | "running" | "degraded" | "unknown" } & Partial<SettingsV2BackgroundLimits>;
}
export interface SettingsV2Inventory {
  readonly knownTools: readonly string[];
  readonly callableTools: readonly string[];
  readonly toolEvidence: "policy" | "last-turn";
  readonly mcpServers: readonly { readonly name: string; readonly transport: "stdio" | "loopback-http" | "remote" }[];
  readonly peers: readonly string[];
}
export interface SettingsV2Envelope { readonly version: 2; readonly process: AgentSettingsProcess }
export interface SettingsV2Snapshot extends SettingsV2Envelope, SettingsV2Inventory {
  readonly group: SettingsV2Group;
  readonly revision: string;
  readonly fields: readonly SettingsV2Projection[];
  readonly undo: AgentSettingsUndoReason | "requires-v2-review";
  readonly sandbox?: SettingsV2Sandbox;
  readonly channelSetup?: SettingsV2ChannelSetup;
  /** Effective timeout for the running Telegram generation; 0 means disabled. */
  readonly loadedTelegramPollWatchdogMs?: number;
  readonly listener?: SettingsV2ListenerProjection;
  readonly cron?: SettingsV2CronProjection;
  readonly endpoints?: SettingsV2EndpointProjection;
  /** Present only on the Helpers group. */
  readonly background?: SettingsV2BackgroundProjection;
  /** Delegation only, for a caller that negotiated it: this agent runs saved profiles in Antigravity CLI. */
  readonly antigravity?: true;
  /** Delegation only, for a caller that negotiated dynamic role model choices. */
  readonly subagentAllModels?: true;
  /** Delegation only, after negotiation: all-model profiles can follow the agent’s configured default model. */
  readonly subagentAgentDefault?: true;
}
export type SettingsV2Intent = { readonly kind: "undo" } | { readonly kind: "subagents-enable" }
  | { readonly kind: "credential-reconcile"; readonly card: SettingsV2CredentialChannel; readonly choice: "finish" | "keep-disabled" | "confirm-stored-tokens" }
  | { readonly kind: "edit"; readonly edits: readonly SettingsV2Edit[]; readonly basic: readonly AgentSettingsEdit[] };
export type SettingsV2IntentKind = "edit" | "undo" | "subagents-enable" | "credential-reconcile";
export interface SettingsV2PreviewInput extends SettingsV2Envelope { readonly revision: string; readonly intent: SettingsV2Intent; readonly groups?: readonly SettingsV2Group[] }
export type SettingsV2SaveInput = Omit<AgentSettingsSaveInput, "version"> & SettingsV2Envelope;
export type SettingsV2Saved = Omit<AgentSettingsSaved, "version"> & SettingsV2Envelope;
export type SettingsV2RestartInput = Omit<AgentSettingsSaveAndRestartInput, "version"> & SettingsV2Envelope;
export type SettingsV2RestartResult = Omit<AgentSettingsSaveAndRestartResult, "version"> & SettingsV2Envelope;
export const SETTINGS_V2_EFFECTS = {
  "delegation-expanded": ["execution", "subagents"], "child-lifetime-expanded": ["execution", "subagent-instances"],
  "antigravity-cli": ["execution", "subagents"], "antigravity-skip-permissions": ["protection", "subagents"],
  "tools-expanded": ["execution", "tool-policy"], "desktop-enabled": ["execution", "computer-use"],
  "mcp-exposure": ["execution", "mcp"], "history-access": ["execution", "files-history"],
  "file-access-expanded": ["protection", "files-history"], "sandbox-defaults": ["protection", "sandbox"],
  "sandbox-weakened": ["protection", "sandbox"], "network-expanded": ["protection", "sandbox"],
  "retained-job-protection": ["protection", "sandbox"],
  "peer-audience": ["audience", "peers"], "peer-alias-retained": ["audience", "peers"], "mcp-context": ["audience", "mcp"],
  "child-expiry-changed": ["model", "subagent-instances"], "delegation-model-changed": ["model", "subagents"],
  "subagent-all-models": ["model", "subagents"],
  "model-route-restored": ["model", "settings"],
  "search-audience": ["audience", "web-search"], "ollama-credential-required": ["audience", "web-search"], "fetch-audience": ["audience", "web-fetch"],
  "browser-rendering": ["execution", "web-fetch"], "browser-rendering-disabled": ["execution", "web-fetch"], "host-web-coordination": ["protection", "web-search"],
  "provider-destination": ["audience", "provider-definitions"], "pi-retry-cache": ["model", "provider-definitions"],
  "pi-diagnostics": ["model", "provider-definitions"], "pricing-probe-changed": ["model", "provider-definitions"], "pricing-probe-unavailable": ["model", "provider-definitions"],
  "embedding-only-route": ["model", "provider-definitions"], "text-route-restored": ["model", "provider-definitions"], "search-budget-model": ["model", "web-search"],
  "channel-activation": ["execution", "channels"], "group-trigger-changed": ["execution", "channels"],
  "interaction-starts-run": ["execution", "channels"], "attachment-budget-changed": ["protection", "channels"],
  "channel-allow-all": ["audience", "channels"], "channel-audience-changed": ["audience", "channels"],
  "channel-context-changed": ["audience", "channels"], "channel-retention-changed": ["audience", "channels"],
  "webhook-run-limit-changed": ["execution", "channels"], "telegram-poll-watchdog-changed": ["protection", "channels"],
  "listener-exposure-changed": ["protection", "channels"], "listener-auth-changed": ["protection", "channels"], "send-scope": ["audience", "channels"],
  "trigger-schedule-changed": ["execution", "cron"], "cron-override-retained": ["execution", "cron"], "preflight-armed": ["execution", "cron"],
  "notification-destination-changed": ["audience", "cron"], "trigger-route-changed": ["model", "cron"], "trigger-volume-changed": ["model", "cron"],
  "endpoint-path-changed": ["execution", "endpoints"], "builtin-endpoint-changed": ["execution", "endpoints"], "endpoint-mode-changed": ["execution", "endpoints"],
  "folder-jobs-added": ["execution", "cron"], "folder-jobs-removed": ["execution", "cron"],
  "folder-endpoints-stopped": ["execution", "endpoints"],
  "other-config-restored": ["execution", "settings"],
  // Helpers-scoped: always carried with `channel: "helpers"`, so earlier readers never receive them.
  "background-enabled": ["execution", "background-jobs"], "background-disabled": ["execution", "background-jobs"],
  "background-capacity-expanded": ["execution", "background-jobs"],
  "background-protection-required": ["protection", "background-jobs"], "background-protection-removed": ["protection", "background-jobs"],
  "background-unprotected-state": ["protection", "background-jobs"],
} as const;
export type SettingsV2EffectCode = keyof typeof SETTINGS_V2_EFFECTS;
type SettingsV2WebDestination = "searxng" | "ollama" | "codex" | "keyless" | "duckduckgo" | "startpage" | "parallel" | "local";
const webBackendLabels: Readonly<Record<SettingsV2WebDestination, string>> = {
  searxng: "SearXNG", ollama: "Ollama", codex: "Codex", keyless: "Keyless", duckduckgo: "DuckDuckGo", startpage: "Startpage",
  parallel: "Parallel", local: "Local",
};

/** Display an ordered web settings backend consistently across review surfaces. */
export function settingsV2WebBackendLabel(id: string): string {
  return Object.hasOwn(webBackendLabels, id) ? webBackendLabels[id as SettingsV2WebDestination] : id;
}
export interface SettingsV2Effect {
  /** Folder binding Review evidence for the named start. Requires folder negotiation. */
  readonly start?: "managed" | "shell"; readonly code: SettingsV2EffectCode; readonly count?: number; readonly order?: readonly SettingsV2WebDestination[]; readonly strict?: boolean;
  readonly channel?: SettingsV2EffectScope; readonly names?: readonly string[];
  readonly before?: string; readonly after?: string; readonly label?: "default channel";
  readonly address?: string; readonly port?: number; readonly mb?: number;
  readonly pollWatchdog?: { readonly beforeMs: number; readonly afterMs: number };
  readonly runLimit?: { readonly beforeMs: number; readonly afterMs: number };
  readonly retention?: { readonly beforeMs: number; readonly afterMs: number; readonly beforeCount: number; readonly afterCount: number };
  /** Up to three changed jobs' schedules, as typed; `count` covers the rest. */
  readonly schedules?: readonly SettingsV2CronChange<SettingsV2CronSchedule>[];
  /** Up to three changed jobs' result destinations; `before` is absent for a new job. */
  readonly targets?: readonly SettingsV2CronChange<SettingsV2CronTarget>[];
  /** Up to three changed jobs' model routes; an absent model is the agent's own. */
  readonly routes?: readonly SettingsV2CronChange<SettingsV2CronRoute>[];
  /** Which Automations state an ID keeps; `removed` marks a pause kept for a removed job. */
  readonly override?: "paused" | "resumed" | "mixed";
  readonly removed?: true;
  /** Enabled scheduled jobs before and after; configured counts when `pauseUnknown`. */
  readonly volume?: { readonly before: number; readonly after: number };
  /**
   * Automations' pause state could not be read: counts, checks, schedules,
   * destinations and models are configured changes, not proof a job runs.
   */
  readonly pauseUnknown?: true;
  /** Up to three accepting endpoints' paths, before → after; `count` covers the rest. */
  readonly paths?: readonly SettingsV2CronChange<string>[];
  /** Up to three accepting endpoints' answer modes, before → after (or new); `count` covers the rest. */
  readonly modes?: readonly SettingsV2CronChange<"sync" | "async">[];
  /** The built-in endpoint stops accepting requests (`replaced`) or accepts them again (`returns`). */
  readonly builtin?: "replaced" | "returns";
}
export interface SettingsV2CronSchedule { readonly expression: string; readonly timezone: string }
export type SettingsV2CronTarget = { readonly kind: "off" } | { readonly kind: "inherited" } | { readonly kind: "chosen"; readonly label: string };
export interface SettingsV2CronRoute { readonly model?: string; readonly effort?: string }
export interface SettingsV2CronChange<T> { readonly name: string; readonly before?: T; readonly after: T }
/** Cron effects name at most this many jobs; `count` gives the total. */
export const SETTINGS_V2_CRON_EFFECT_JOBS = 3;
/** Opt in to the Scheduled jobs group; older readers reject its rows, projection and effect codes. */
export const SETTINGS_V2_CRON_HEADER = "X-Mono-Agent-Settings-Cron";
/** The one Cron wire format. Any future breaking change to the Cron wire needs a new header value. */
export const SETTINGS_V2_CRON_HEADER_VALUE = "1";
/** Only the exact value negotiates Scheduled jobs; any other value reads as an older console's request. */
export function settingsV2CronNegotiated(value: string | undefined): boolean {
  return value === SETTINGS_V2_CRON_HEADER_VALUE;
}
/** Drop the Scheduled jobs group from a scope that did not negotiate it. */
export function settingsV2CronScope<T extends readonly SettingsV2Group[] | undefined>(groups: T, supported: boolean): T {
  return supported || groups === undefined ? groups : groups.filter((group) => group !== "cron") as unknown as T;
}
/** Opt in to the Webhook endpoints group; older readers reject its rows, projection, effect codes and refusals. */
export const SETTINGS_V2_ENDPOINTS_HEADER = "X-Mono-Agent-Settings-Webhook-Endpoints";
/** The one endpoints wire format. Any future breaking change to the endpoints wire needs a new header value. */
export const SETTINGS_V2_ENDPOINTS_HEADER_VALUE = "1";
/** Only the exact value negotiates Webhook endpoints; any other value reads as an older console's request. */
export function settingsV2EndpointsNegotiated(value: string | undefined): boolean {
  return value === SETTINGS_V2_ENDPOINTS_HEADER_VALUE;
}
/** Drop the Webhook endpoints group from a scope that did not negotiate it. */
export function settingsV2EndpointsScope<T extends readonly SettingsV2Group[] | undefined>(groups: T, supported: boolean): T {
  return supported || groups === undefined ? groups : groups.filter((group) => group !== "webhook-endpoints") as unknown as T;
}
/**
 * Opt in to the Helpers group: shared saved-profile values, the typed ProcessJobs
 * keys and their Review effects. Callers without it never receive those, and
 * cannot edit profiles, model choices or activation once the file uses
 * `{ defaults, profiles }` or a model choice name.
 */
export const SETTINGS_V2_HELPERS_HEADER = "X-Mono-Agent-Settings-Helpers";
export const SETTINGS_V2_HELPERS_HEADER_VALUE = "1";
export function settingsV2HelpersNegotiated(value: string | undefined): boolean {
  return value === SETTINGS_V2_HELPERS_HEADER_VALUE;
}
/**
 * Opt in to Antigravity CLI profiles: the `antigravity*` profile cells, the
 * `antigravity-cli` effect and the Delegation snapshot's `antigravity` marker.
 * A caller without it (including a Helpers v1 console) sees saved profiles
 * that use them as opaque and can't change them; a console offers the route
 * only when the snapshot carries the marker, so an earlier agent never sees it.
 */
export const SETTINGS_V2_ANTIGRAVITY_HEADER = "X-Mono-Agent-Settings-Antigravity";
// V1 knows only disjoint profiles and may use a pre-ACP discovery command.
export const SETTINGS_V2_ANTIGRAVITY_HEADER_VALUE = "2";
export function settingsV2AntigravityNegotiated(value: string | undefined): boolean {
  return value === SETTINGS_V2_ANTIGRAVITY_HEADER_VALUE;
}
/** Opt in to dynamic role choices and their Review effect on top of Helpers and Antigravity v2. */
export const SETTINGS_V2_SUBAGENT_ALL_MODELS_HEADER = "X-Mono-Agent-Settings-Subagent-All-Models";
export const SETTINGS_V2_SUBAGENT_ALL_MODELS_HEADER_VALUE = "1";
export function settingsV2SubagentAllModelsNegotiated(value: string | undefined, helpers: boolean, antigravity: boolean): boolean {
  return helpers && antigravity && value === SETTINGS_V2_SUBAGENT_ALL_MODELS_HEADER_VALUE;
}
/** Opt in on top of the trusted all-model negotiation, which already requires Helpers and Antigravity v2. */
export const SETTINGS_V2_SUBAGENT_AGENT_DEFAULT_HEADER = "X-Mono-Agent-Settings-Subagent-Agent-Default";
export const SETTINGS_V2_SUBAGENT_AGENT_DEFAULT_HEADER_VALUE = "1";
export function settingsV2SubagentAgentDefaultNegotiated(value: string | undefined, subagentAllModels: boolean): boolean {
  return subagentAllModels && value === SETTINGS_V2_SUBAGENT_AGENT_DEFAULT_HEADER_VALUE;
}
/** Opt in to the trigger-folder fields and their start-specific Review data. */
export const SETTINGS_V2_TRIGGER_FOLDERS_HEADER = "X-Mono-Agent-Settings-Trigger-Folders";
/** Opt in to the new Telegram fields; v0.30.0 readers reject unknown settings fields/effects. */
export const SETTINGS_V2_TELEGRAM_WATCHDOG_HEADER = "X-Mono-Agent-Settings-Telegram-Watchdog";
export function settingsV2WatchdogView<T extends SettingsV2Snapshot | { readonly effects: readonly SettingsV2Effect[] }>(view: T, supported: boolean): T {
  if (supported) return view;
  return "effects" in view ? { ...view, effects: view.effects.filter(({ code }) => code !== "telegram-poll-watchdog-changed") }
    : { ...view, loadedTelegramPollWatchdogMs: undefined };
}
export interface SettingsV2Change { readonly field: SettingsV2Field; readonly before: SettingsV2Value; readonly after: SettingsV2Value }
const issueCodes = ["trigger-folder-rejected", "path-platform-unsupported","invalid-value", "invalid-schedule", "duplicate-job", "cron-legacy", "cron-legacy-revealed", "destination-unavailable", "destination-removed", "cron-unknown-setting", "cron-start-rejected", "duplicate-endpoint", "endpoint-path-pattern", "endpoint-path-overlap", "endpoint-legacy", "endpoint-legacy-revealed", "endpoint-unknown-setting", "endpoint-start-rejected", "effort-unsupported", "unknown-row", "inapplicable", "unsafe-path", "collection-too-large", "prompt-too-large", "request-too-large", "response-too-large", "candidate-invalid", "undo-unavailable", "plugin-declarations-changed", "model-unavailable", "needs-agent-tools", "mcp-unavailable", "credential-bound", "route-stranded", "opaque-row", "environment", "topic-chat", "thread-reply-needs-ack", "needs-bearer", ...activationCodes] as const;
export interface SettingsV2Issue {
  readonly code: typeof issueCodes[number]; readonly field?: SettingsV2Field;
  /** The unrecognized row key a `cron-unknown-setting` or `endpoint-unknown-setting` refusal names. */
  readonly key?: string;
  /**
   * Which start a `cron-start-rejected` or `endpoint-start-rejected` refusal,
   * or an `unsafe-path` refusal for one start's Scheduled jobs or Webhook
   * endpoints folder, names: the next managed start (the durable environment),
   * or a start from this shell, whose own values win.
   */
  readonly start?: "managed" | "shell";
  /** Why that start would reject the job or endpoint list. */
  readonly reason?: "too-many-jobs" | "duplicate-job" | "duplicate-endpoint" | "invalid" | "unsafe-folder" | "oversized-folder" | "path-overlap";
}
interface SettingsV2ReviewBody extends SettingsV2Envelope {
  readonly revision: string;
  readonly intent: SettingsV2IntentKind;
  readonly changes: readonly SettingsV2Change[];
  readonly basicChanges: readonly AgentSettingsChange[];
  readonly warnings: readonly AgentSettingsEffect[];
  readonly basicIssues: readonly AgentSettingsIssue[];
  readonly effects: readonly SettingsV2Effect[];
  readonly issues: readonly SettingsV2Issue[];
  readonly sandbox?: SettingsV2Sandbox;
  readonly restartChannel?: SettingsV2CredentialChannel;
  /** This reviewed Keep disabled choice clears the setup hold without changing config or dotenv. */
  readonly clearWithoutConfig?: true;
  readonly restartUnavailable?: "mcp-binding-changed" | "prompt-binding-changed" | "browser-binding-changed" | "credential-setup-unfinished";
}
export type SettingsV2Preview = SettingsV2ReviewBody & ({ readonly kind: "ready"; readonly receipt: string; readonly expiresAt: string } | { readonly kind: "no-op" | "blocked" });
export interface SettingsV2ReadOptions {
  /** The caller negotiated the Helpers group and its file semantics. */
  readonly helpers?: boolean;
  /** The caller negotiated Antigravity CLI profile cells. */
  readonly antigravity?: boolean;
  /** The caller negotiated dynamic role model choices with both prerequisites. */
  readonly subagentAllModels?: boolean;
  /** The caller negotiated the configured default model on top of all-model support. */
  readonly subagentAgentDefault?: boolean;
}
/** An explicit, operator-only request to list the models the agent's own trusted `agy` offers. */
export type SettingsV2AntigravityModelsInput = SettingsV2Envelope;
export const SETTINGS_V2_ANTIGRAVITY_MODEL_REASONS = ["not-found", "failed", "timeout", "invalid-output", "sandbox"] as const;
/**
 * What `agy models` listed, as untrusted display data: discovery is never an
 * approval, and nothing is saved until the operator adds a model and saves.
 */
export interface SettingsV2AntigravityModels extends SettingsV2Envelope {
  readonly status: "ok" | "unavailable";
  readonly reason?: typeof SETTINGS_V2_ANTIGRAVITY_MODEL_REASONS[number];
  readonly models: readonly { readonly id: string; readonly label?: string }[];
  readonly checkedAt: string;
}
export function parseSettingsV2AntigravityModelsInput(raw: unknown): SettingsV2AntigravityModelsInput {
  const r = object(raw, ["version", "process"]);
  if (r.version !== 2) return invalid();
  return { version: 2, process: processOf({ ...r, version: 2, revision: "a".repeat(64) }) };
}
export function parseSettingsV2AntigravityModels(raw: unknown): SettingsV2AntigravityModels {
  const r = object(raw, ["version", "process", "status", "reason", "models", "checkedAt"]);
  if (r.version !== 2) return invalid();
  const status = choice(r.status, ["ok", "unavailable"] as const);
  if ((r.reason !== undefined) !== (status === "unavailable")) return invalid();
  const models = entries(r.models, 64).map((value) => {
    const row = object(value, ["id", "label"]);
    if (typeof row.id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(row.id)) return invalid();
    return { id: row.id, ...(row.label === undefined ? {} : { label: text(row.label, 80) }) };
  });
  distinct(models.map(({ id }) => id));
  if (status === "unavailable" && models.length > 0) return invalid();
  if (typeof r.checkedAt !== "string" || !Number.isFinite(Date.parse(r.checkedAt))) return invalid();
  return { version: 2, process: processOf({ ...r, revision: "a".repeat(64) }), status, ...(r.reason === undefined ? {} : { reason: choice(r.reason, SETTINGS_V2_ANTIGRAVITY_MODEL_REASONS) }),
    models, checkedAt: r.checkedAt };
}
export interface SettingsV2Service {
  readonly groups: readonly SettingsV2Group[];
  /** Explicit operator action only: run the agent's own `agy models`. Absent on agents without Antigravity CLI profiles support. */
  antigravityModels?(input: SettingsV2AntigravityModelsInput): Promise<SettingsV2AntigravityModels>;
  read(group: SettingsV2Group, options?: SettingsV2ReadOptions): Promise<SettingsV2Snapshot>;
  preview(input: SettingsV2PreviewInput, options?: Pick<SettingsV2ReadOptions, "antigravity" | "subagentAllModels" | "subagentAgentDefault">): Promise<SettingsV2Preview>;
  save(input: SettingsV2SaveInput): Promise<SettingsV2Saved>;
  saveAndRestart?(input: SettingsV2RestartInput, context: AgentSettingsSaveAndRestartContext): Promise<SettingsV2RestartResult>;
}

const invalid = (): never => { throw new AgentSettingsError("agent_settings_invalid"); };
const size = (code: "agent_settings_collection_too_large" | "agent_settings_prompt_too_large"): never => { throw new AgentSettingsError(code); };
const encoder = new TextEncoder();
const has = Object.hasOwn;
function object(raw: unknown, keys: readonly string[]): Record<string, unknown> {
  return raw !== null && typeof raw === "object" && [Object.prototype, null].includes(Object.getPrototypeOf(raw))
    && Object.keys(raw).every((key) => keys.includes(key)) ? raw as Record<string, unknown> : invalid();
}
function choice<T extends string>(raw: unknown, values: readonly T[]): T { return typeof raw === "string" && values.includes(raw as T) ? raw as T : invalid(); }
function entries(raw: unknown, max = SETTINGS_V2_MAX_ROWS): unknown[] {
  if (!Array.isArray(raw)) return invalid();
  return raw.length <= max ? raw : size("agent_settings_collection_too_large");
}
function integer(raw: unknown, min = 0): number { return typeof raw === "number" && Number.isSafeInteger(raw) && raw >= min ? raw : invalid(); }
function milliseconds(raw: unknown, max: number): number { const ms = integer(raw); return ms > max ? invalid() : ms; }
const telegramPollWatchdogMaxMs = 3_600_000;
function text(raw: unknown, max = 512): string {
  return typeof raw === "string" && raw.trim() && encoder.encode(raw).length <= max && !/[\p{Cc}\p{Cf}]/u.test(raw) ? raw : invalid();
}
function token(raw: unknown): string { return typeof raw === "string" && /^[a-f0-9]{64}$/u.test(raw) ? raw : invalid(); }
function distinct<T>(values: readonly T[]): void { if (new Set(values).size !== values.length) invalid(); }
export function parseSettingsV2Group(raw: unknown): SettingsV2Group { return choice(raw, SETTINGS_V2_GROUPS); }
export function parseSettingsV2Groups(raw: unknown): SettingsV2Group[] {
  const values = entries(raw, 32).map((group) => text(group, 64));
  distinct(values);
  return SETTINGS_V2_GROUPS.filter((group) => values.includes(group));
}
const field = (raw: unknown) => choice(raw, SETTINGS_V2_FIELD_IDS);
export const settingsV2Rows = (kind: typeof SETTINGS_V2_FIELDS[SettingsV2Field][2]): kind is typeof SETTINGS_V2_FIELDS["peers" | "subagents.definitions" | "subagents.models" | "providers" | "telegram.topics" | "telegram.commands" | "slack.shortcuts" | "slack.homeTab.buttons" | "cron.jobs" | "webhook.endpoints"][2] => typeof kind === "object" && "keys" in kind && !Array.isArray(kind);
export type SettingsV2Channel = "telegram" | "slack";
export type SettingsV2Listener = "webhook" | "openai-api";
export type SettingsV2CredentialChannel = SettingsV2Channel | SettingsV2Listener;
export const SETTINGS_V2_CREDENTIAL_CHANNELS = ["telegram", "slack", "webhook", "openai-api"] as const;
export const isSettingsV2Listener = (group: string): group is SettingsV2Listener => group === "webhook" || group === "openai-api";
/** Effects name the group whose review scope they belong to. */
export type SettingsV2EffectScope = SettingsV2CredentialChannel | "cron" | "webhook-endpoints" | "helpers";
export type SettingsV2CronSource = "environment" | "folder" | "legacy";
/** A row the console cannot edit. Only identity, file and schedule are projected; never the prompt or a command. */
export interface SettingsV2CronRow {
  readonly source: SettingsV2CronSource;
  readonly id: string;
  readonly expression: string;
  readonly timezone: string;
  readonly enabled: boolean;
  readonly file?: string;
  readonly preflight?: true;
  /** A row only a start from this shell would use: shown and checked, never what the next managed start reads. */
  readonly runOnly?: true;
}
export interface SettingsV2CronDestination { readonly value: string; readonly label: string }
/** Read-only Automations state for job IDs: paused or resumed there. Unknown is never proof of either. */
export type SettingsV2CronControl = { readonly state: "known"; readonly paused: readonly string[]; readonly resumed: readonly string[] } | { readonly state: "unknown" };
export interface SettingsV2CronProjection {
  /** Which inline source the next managed start uses; folder jobs merge in either way. */
  readonly list: "config" | "environment" | "legacy" | "none";
  readonly rows: readonly SettingsV2CronRow[];
  /**
   * A job count from `rows` and the saved config list is not verifiable: a
   * start's inputs could not be read (the saved environment included), its own
   * loader would not accept exactly the jobs its sources list, or a row is
   * beyond the bound or has a value the console does not show.
   */
  readonly partial?: true;
  /**
   * The run-only figure from `runOnly` rows is not verifiable: a list a start
   * from this shell loads is neither its own (marked) nor the managed start's.
   */
  readonly runOnlyPartial?: true;
  readonly folder?: "unavailable";
  readonly control: SettingsV2CronControl;
  /** Loaded destinations a result may be sent to, or why the list is not offered. */
  readonly destinations: readonly SettingsV2CronDestination[] | "collection-too-large" | "unknown";
  /** What an inherited destination resolves to now; absent when it is not resolvable. */
  readonly inherited?: SettingsV2CronDestination;
  /**
   * Where a start from this shell uses other sources than the next managed
   * start: `list` for its environment or older single-job list, `folder` for
   * its folder binding. Its rows carry `runOnly`; unmarked rows are the
   * managed start's. Always locked.
   */
  readonly runOnly?: readonly ("list" | "folder")[];
}
export const SETTINGS_V2_CRON_DESTINATIONS = 64;
export type SettingsV2EndpointSource = "environment" | "folder" | "legacy" | "builtin";
/**
 * An endpoint row the console cannot edit. Only identity, file, path, answer
 * mode and whether it accepts requests are projected; never the prompt.
 */
export interface SettingsV2EndpointRow {
  readonly source: SettingsV2EndpointSource;
  readonly name: string;
  readonly path: string;
  readonly enabled: boolean;
  readonly mode: "sync" | "async";
  readonly file?: string;
  /** The path is a route pattern, kept as written. */
  readonly pattern?: true;
  /** A row only a start from this shell would use: shown and checked, never what the next managed start reads. */
  readonly runOnly?: true;
}
export interface SettingsV2EndpointProjection {
  /** Which inline source the next managed start uses; folder endpoints merge in either way. */
  readonly list: "config" | "environment" | "legacy" | "none";
  readonly rows: readonly SettingsV2EndpointRow[];
  /** The listener default an endpoint without its own answer mode uses. */
  readonly defaultMode: "sync" | "async";
  /** An endpoint count from `rows` and the saved config list is not verifiable (as for Scheduled jobs). */
  readonly partial?: true;
  /** The run-only figure from `runOnly` rows is not verifiable. */
  readonly runOnlyPartial?: true;
  readonly folder?: "unavailable";
  /** Loaded destinations a result may be sent to, or why the list is not offered. */
  readonly destinations: readonly SettingsV2CronDestination[] | "collection-too-large" | "unknown";
  /** What an inherited destination falls back to when the request's own conversation cannot take the result; absent when not resolvable. */
  readonly inherited?: SettingsV2CronDestination;
  /** As for Scheduled jobs: where a start from this shell uses other sources; its rows carry `runOnly`. */
  readonly runOnly?: readonly ("list" | "folder")[];
}
const SETTINGS_V2_CRON_ROWS = 128;
export interface SettingsV2ListenerIntent {
  readonly enabled: boolean;
  readonly host: string;
  readonly port: number;
  readonly allowNonLoopback: boolean;
  readonly bearerRequired: boolean;
  readonly basePath?: string;
  readonly modelId?: string;
  readonly defaultMode?: "sync" | "async";
  readonly retentionMs?: number;
  readonly maxStoredRequests?: number;
  readonly maxRunMs?: number;
  readonly maxAttachmentBytes?: number;
}
const listenerRefusals = ["bearer-required", "non-loopback-disabled", "bearer-setup-unfinished"] as const;
const listenerWaits = ["off", "saved-on", "config-invalid", "trigger-inputs", "bind-failed", "no-endpoints"] as const;
export type SettingsV2ListenerEffect =
  | { readonly state: "unknown" }
  | { readonly state: "not-bound"; readonly reason?: typeof listenerWaits[number] }
  | { readonly state: "refused"; readonly reason?: typeof listenerRefusals[number] }
  | { readonly state: "listening"; readonly start: string; readonly address: string; readonly port: number; readonly loopback: boolean; readonly bearerRequired: boolean };
export interface SettingsV2ListenerProjection {
  readonly saved?: SettingsV2ListenerIntent;
  readonly loaded?: SettingsV2ListenerIntent;
  readonly inEffect: SettingsV2ListenerEffect;
  readonly bearer: SettingsV2KeyState | "not-confirmed";
  readonly durableBearer: boolean;
  readonly pending?: "setup-unfinished" | "save-not-confirmed" | "credential-fence-unreadable";
}
const isChannel = (group: SettingsV2Group): group is SettingsV2Channel => group === "telegram" || group === "slack";
function channelId(raw: unknown, channel: SettingsV2Channel) {
  const pattern = channel === "telegram" ? /^-?[1-9]\d{0,15}$/u : /^[A-Za-z0-9]{1,64}$/u;
  return typeof raw === "string" && pattern.test(raw) ? raw : invalid();
}
export type SettingsV2ActivationCode = typeof activationCodes[number];
export type SettingsV2KeyState = "stored" | "not-set" | "this-run-only" | "set-elsewhere";
export interface SettingsV2ChannelSetup {
  readonly bot: SettingsV2KeyState;
  readonly confirmStoredTokens?: boolean;
  /** Keep disabled is available as a clear-only action for environment-owned activation. */
  readonly clearWithoutConfig?: true;
  readonly app?: SettingsV2KeyState;
  readonly activation?: { readonly code: SettingsV2ActivationCode; readonly target: "bot" | "app" | "audience" | "credential-setup" | "environment" };
}
type ChainKind = { readonly chain: readonly string[] };
type ScalarKind = string | readonly string[] | ChainKind;
function chain(raw: unknown, choices: readonly string[]) {
  const values = entries(raw, choices.length).map((value) => choice(value, choices));
  if (!values.length) return invalid();
  distinct(values);
  return values;
}
function endpoint(raw: unknown): string {
  const value = text(raw);
  if (value !== value.trim() || !/^https?:\/\/[^/?#]*[^/?#]/iu.test(value) || /[?#\\]/u.test(value)
      || value.split("/")[2]?.includes("@")) return invalid();
  try { const url = new URL(value); if (url.username || url.password) return invalid(); } catch { return invalid(); }
  return value;
}
function scalar(raw: unknown, kind: ScalarKind, promptProjection: boolean): SettingsV2Scalar | SettingsV2Prompt {
  if (typeof kind !== "string") return "chain" in kind ? chain(raw, kind.chain) : choice(raw, kind);
  switch (kind) {
    case "boolean": return typeof raw === "boolean" ? raw : invalid();
    case "bytes": return integer(raw, 1);
    case "ip-family": return raw === 4 || raw === 6 ? raw : invalid();
    case "clock": return typeof raw === "string" && /^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/u.test(raw) ? raw : invalid();
    case "chat-id": return channelId(raw, "telegram");
    case "channel-id": return channelId(raw, "slack");
    case "command-name": return typeof raw === "string" && /^\/?[A-Za-z0-9_]{1,32}$/u.test(raw) ? raw : invalid();
    case "action-id": return typeof raw === "string" && /^[A-Za-z0-9_.-]{1,128}$/u.test(raw) ? raw : invalid();
    case "chat-ids": case "channel-ids": case "tokens": case "reactions": {
      const values = entries(raw, kind === "reactions" ? 3 : SETTINGS_V2_MAX_ROWS).map((value) => kind === "reactions"
        ? choice(value, ["working", "done", "error"] as const) : kind === "tokens" ? text(value, 128)
          : channelId(value, kind === "chat-ids" ? "telegram" : "slack"));
      distinct(values.map((value) => kind === "channel-ids" ? value.toLowerCase() : value));
      return values;
    }
    case "job-id": case "cron-expression": case "endpoint-name": case "endpoint-path": return text(raw, 256);
    case "timezone": return text(raw, 128);
    case "conversation-id": case "destination": return text(raw, 512);
    case "listener-host": return listenerHost(raw);
    case "port": return listenerPort(raw);
    case "integer": case "duration": return integer(raw);
    case "positive": return integer(raw, 1);
    case "price": return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? raw : invalid();
    case "endpoint": return endpoint(raw);
    case "effort-list": case "advertised-list": {
      const values = entries(raw).map((item) => text(item, 48));
      distinct(values);
      return values;
    }
    case "consent": return raw === true ? raw : invalid();
    case "model-alias": return typeof raw === "string" && /^[a-z0-9][a-z0-9-]{0,39}$/u.test(raw) ? raw : invalid();
    case "role-default-model": return raw === SUBAGENT_AGENT_DEFAULT ? raw : scalar(raw, "model-alias", promptProjection);
    case "role-model-choices": {
      if (raw === "@all") return raw;
      const aliases = entries(raw, SETTINGS_V2_MAX_ROWS).map((name) => scalar(name, "model-alias", false) as string);
      if (!aliases.length) return invalid();
      distinct(aliases);
      return aliases;
    }
    case "effort-map": {
      // `effort=exact-id`: each effort once, from agy's efforts, each mapped to its own exact model ID.
      const pairs = entries(raw, ANTIGRAVITY_EFFORT_ORDER.length).map((item) => {
        const match = /^([a-z]+)=([A-Za-z0-9][A-Za-z0-9._-]{0,127})$/u.exec(text(item, 160));
        return match === null || !ANTIGRAVITY_EFFORT_ORDER.includes(match[1]!) ? invalid() : [match[1]!, match[2]!] as const;
      });
      if (pairs.length === 0) return invalid();
      distinct(pairs.map(([effort]) => effort));
      distinct(pairs.map(([, id]) => id));
      return pairs.map(([effort, id]) => `${effort}=${id}`);
    }
    case "tools": case "servers": case "folders": case "hosts": return entries(raw).map((item) => text(item));
    case "prompt": {
      if (promptProjection) {
        const prompt = object(raw, ["bytes", "digest"]);
        return { bytes: integer(prompt.bytes, 1), digest: typeof prompt.digest === "string" && /^[a-f0-9]{12}$/u.test(prompt.digest) ? prompt.digest : invalid() };
      }
      if (typeof raw !== "string" || !raw.trim() || /[\p{Cc}\p{Cf}]/u.test(raw.replace(/[\r\n\t]/gu, ""))) return invalid();
      return encoder.encode(raw).length <= SETTINGS_V2_PROMPT_BYTES ? raw : size("agent_settings_prompt_too_large");
    }
    default: return text(raw);
  }
}
function modelEdits(raw: unknown): SettingsV2ModelRowEdit[] {
  const models = entries(raw).map((value) => {
    const row = object(value, ["handle", "cells"]);
    return { ...(row.handle === undefined ? {} : { handle: token(row.handle) }), cells: cells(row.cells, providerModelCells, false) as SettingsV2EditCells };
  });
  distinct(models.flatMap(({ handle }) => handle === undefined ? [] : [handle]));
  return models;
}
function modelRows(raw: unknown): SettingsV2ModelRow[] {
  const models = entries(raw).map((value) => {
    const row = object(value, ["handle", "cells", "opaque"]);
    return { handle: token(row.handle), cells: cells(row.cells, providerModelCells, true) as SettingsV2ReadCells,
      ...(row.opaque === undefined ? {} : { opaque: yes(row.opaque) }) };
  });
  distinct(models.map(({ handle }) => handle));
  return models;
}
const yes = (raw: unknown): true => raw === true ? true : invalid();
function cells(raw: unknown, keys: Readonly<Record<string, string | readonly string[]>>, read: boolean) {
  return Object.fromEntries(Object.entries(object(raw, Object.keys(keys))).map(([key, value]) => [key, !read && value === null ? null : scalar(value, keys[key]!, read)]));
}
export function parseSettingsV2Edit(raw: unknown): SettingsV2Edit {
  const r = object(raw, ["field", "kind", "value", "rows"]);
  const id = field(r.field);
  const kind = SETTINGS_V2_FIELDS[id][2];
  if (r.kind === "unset" && !has(r, "value") && !has(r, "rows")) return { kind: "unset", field: id };
  if (r.kind === "set" && !settingsV2Rows(kind) && !has(r, "rows")) {
    // "Never write" carries a bounded list of strings like before, but its
    // syntax is diagnosed by the registry as a field issue during Review.
    const value = id === "sandbox.denyWrite" ? entries(r.value).map((entry) => typeof entry === "string" ? entry : invalid())
      : scalar(r.value, kind, false) as SettingsV2Scalar;
    return { kind: "set", field: id, value: kind === "listener-host" && typeof value === "string" && value.startsWith("[") ? listenerAddress(value.slice(1, -1)) : value };
  }
  if (r.kind !== "rows" || !settingsV2Rows(kind) || has(r, "value")) return invalid();
  const rows = entries(r.rows).map((item) => {
    const row = object(item, id === "providers" ? ["handle", "cells", "models"] : ["handle", "cells"]);
    return { ...(row.handle === undefined ? {} : { handle: token(row.handle) }), cells: cells(row.cells, kind.keys, false) as SettingsV2EditCells,
      ...(row.models === undefined ? {} : { models: modelEdits(row.models) }) };
  });
  distinct(rows.flatMap(({ handle }) => handle === undefined ? [] : [handle]));
  return { kind: "rows", field: id, rows };
}
export function parseSettingsV2Value(id: SettingsV2Field, raw: unknown): SettingsV2Value {
  const r = object(raw, ["state", "value", "count"]);
  if ((r.state === "unset" || r.state === "invalid") && Object.keys(r).length === 1) return { state: r.state };
  if (r.state === "oversized" && !has(r, "value")) return { state: r.state, count: integer(r.count, 1) };
  if (r.state !== "value" || has(r, "count")) return invalid();
  const kind = SETTINGS_V2_FIELDS[id][2];
  if (!settingsV2Rows(kind)) return { state: "value", value: scalar(r.value, kind, true) as SettingsV2Scalar };
  const rows = entries(r.value).map((item) => {
    const row = object(item, id === "providers" ? ["handle", "cells", "models", "modelsUnavailable", "addressUnavailable", "opaque", "credentialBound", "builtin", "afterRestart"]
      : id === "cron.jobs" ? ["handle", "cells", "preflight"] : id === "webhook.endpoints" ? ["handle", "cells", "pattern"] : ["handle", "cells"]);
    if (row.models !== undefined && row.modelsUnavailable !== undefined) return invalid();
    const parsedCells = cells(row.cells, kind.keys, true) as SettingsV2ReadCells;
    if (id === "subagents.definitions" && parsedCells.defaultModel === SUBAGENT_AGENT_DEFAULT
      && (parsedCells.model !== "@choices" || parsedCells.modelChoices !== "@all")) return invalid();
    return { handle: token(row.handle), cells: parsedCells,
      ...(row.models === undefined ? {} : { models: modelRows(row.models) }),
      ...(row.modelsUnavailable === undefined ? {} : { modelsUnavailable: choice(row.modelsUnavailable, ["opaque-value", "collection-too-large"] as const) }),
      ...(row.addressUnavailable === undefined ? {} : { addressUnavailable: choice(row.addressUnavailable, ["opaque-value"] as const) }),
      ...Object.fromEntries(["opaque", "credentialBound", "builtin", "afterRestart", "preflight", "pattern"].flatMap((key) => row[key] === undefined ? [] : [[key, yes(row[key])]])) };
  });
  distinct(rows.map((row) => row.handle));
  return { state: "value", value: rows };
}
function v1(r: Record<string, unknown>) { if (r.version !== 2) invalid(); return { ...r, version: 1 }; }
/** All-model and agent-default edits require trusted negotiation, not a flag in the request body. */
export function parseSettingsV2PreviewInput(raw: unknown, options?: Pick<SettingsV2ReadOptions, "subagentAllModels" | "subagentAgentDefault">): SettingsV2PreviewInput {
  const r = object(raw, ["version", "process", "revision", "intent", "groups"]);
  const i = object(r.intent, ["kind", "edits", "basic", "card", "choice"]);
  const kind = choice(i.kind, ["edit", "undo", "subagents-enable", "credential-reconcile"]);
  if (kind === "edit") entries(i.basic, AGENT_SETTINGS_MAX_EDITS);
  const { groups, ...baseRequest } = r;
  const scope = groups === undefined ? {} : { groups: parseSettingsV2Groups(groups) };
  const base = parseAgentSettingsPreviewInput({ ...v1(baseRequest), intent: kind === "edit" ? { kind, edits: i.basic } : { kind: "undo" } });
  if (kind === "credential-reconcile") {
    if (Object.keys(i).length !== 3) return invalid();
    const card = choice(i.card, SETTINGS_V2_CREDENTIAL_CHANNELS);
    if (!scope.groups?.includes(card)) return invalid();
    return { ...base, version: 2, ...scope, intent: { kind, card, choice: choice(i.choice, ["finish", "keep-disabled", "confirm-stored-tokens"]) } };
  }
  if (i.card !== undefined || i.choice !== undefined) return invalid();
  if (kind !== "edit") return Object.keys(i).length !== 1 ? invalid() : { ...base, version: 2, ...scope, intent: { kind } };
  const edits = entries(i.edits, AGENT_SETTINGS_MAX_EDITS).map(parseSettingsV2Edit);
  for (const edit of edits) {
    if (edit.field !== "subagents.definitions" || edit.kind !== "rows") continue;
    for (const { handle, cells } of edit.rows) {
      if (cells.modelChoices === "@all" && options?.subagentAllModels !== true) return invalid();
      if (cells.defaultModel !== SUBAGENT_AGENT_DEFAULT) continue;
      if (options?.subagentAllModels !== true || options.subagentAgentDefault !== true) return invalid();
      // A handled row can patch only the default; the service must validate the merged candidate.
      if ((handle === undefined || has(cells, "model")) && cells.model !== "@choices"
        || (handle === undefined || has(cells, "modelChoices")) && cells.modelChoices !== "@all") return invalid();
    }
  }
  const basic = base.intent.kind === "edit" ? base.intent.edits : [];
  if (edits.length + basic.length > AGENT_SETTINGS_MAX_EDITS) size("agent_settings_collection_too_large");
  distinct(edits.map((edit) => edit.field));
  return { ...base, version: 2, ...scope, intent: { kind, edits, basic } };
}
export function parseSettingsV2SaveInput(raw: unknown): SettingsV2SaveInput {
  return { ...parseAgentSettingsSaveInput(v1(object(raw, ["version", "process", "receipt", "confirmed"]))), version: 2 };
}
export function parseSettingsV2RestartInput(raw: unknown): SettingsV2RestartInput {
  return { ...parseAgentSettingsSaveAndRestartInput(v1(object(raw, ["version", "process", "receipt", "confirmed", "operationId"]))), version: 2 };
}
export function parseSettingsV2RestartResult(raw: unknown): SettingsV2RestartResult {
  return { ...parseAgentSettingsSaveAndRestartResult(v1(object(raw, ["version", "process", "save", "restart", "operationId"])), AGENT_SETTINGS_MAX_EDITS), version: 2 };
}
export function parseSettingsV2Saved(raw: unknown): SettingsV2Saved {
  return { ...parseAgentSettingsSaved(v1(object(raw, ["version", "process", "kind", "revision", "apply"]))), version: 2 };
}
function processOf(r: Record<string, unknown>): AgentSettingsProcess {
  return parseAgentSettingsPreviewInput({ version: v1(r).version, process: r.process, revision: r.revision, intent: { kind: "undo" } }).process;
}
function sandbox(raw: unknown): SettingsV2Sandbox {
  const r = object(raw, ["configured", "loadedMode", "effective", "network", "fallback", "retainedJobs"]);
  return { configured: choice(r.configured, ["native", "off", "omitted"]),
    ...(r.loadedMode === undefined ? {} : { loadedMode: choice(r.loadedMode, ["native", "off", "omitted"] as const) }), effective: choice(r.effective, ["native", "off", "blocked", "unsafe-host-process", "unprobed"]),
    network: choice(r.network, ["none", "localhost", "allowlist", "all"]), fallback: choice(r.fallback, ["fail-closed", "unsafe-host-process"]), retainedJobs: integer(r.retainedJobs) };
}
function folderBinding(raw: unknown, field: SettingsV2Field): SettingsV2FolderBinding {
  const r = object(raw, ["managed", "shell", "kept", "outside"]);
  const start = (raw: unknown): SettingsV2FolderStart => {
    const s = object(raw, ["source", "state", "count", "environment"]);
    const source = choice(s.source, ["default", "config", "environment", "host"] as const);
    const state = choice(s.state, ["found", "missing", "unsafe", "oversized"] as const);
    if ((s.count !== undefined) !== (state === "found") || (state === "missing" && source !== "default")) return invalid();
    const count = s.count === undefined ? undefined : integer(s.count);
    if (count !== undefined && count > 64) return invalid();
    const expected = field === "cron.dir" ? "MONO_AGENT_CRON_DIR" : "MONO_AGENT_WEBHOOK_DIR";
    if (s.environment !== undefined && (source !== "environment" || s.environment !== expected)) return invalid();
    return { source, state, ...(count === undefined ? {} : { count }), ...(s.environment === expected ? { environment: expected } : {}) };
  };
  const managed = start(r.managed);
  if (r.kept !== undefined && r.kept !== true || r.outside !== undefined && (r.outside !== true || r.kept !== true || managed.source !== "config" || managed.state !== "found")) return invalid();
  return { managed, ...(r.shell === undefined ? {} : { shell: start(r.shell) }), ...(r.kept === true ? { kept: true } : {}), ...(r.outside === true ? { outside: true } : {}) };
}
export function parseSettingsV2Snapshot(raw: unknown): SettingsV2Snapshot {
  const r = object(raw, ["version", "process", "group", "revision", "fields", "undo", "sandbox", "knownTools", "callableTools", "toolEvidence", "mcpServers", "peers", "channelSetup", "listener", "loadedTelegramPollWatchdogMs", "cron", "endpoints", "background", "antigravity", "subagentAllModels", "subagentAgentDefault"]);
  const group = parseSettingsV2Group(r.group);
  const expected = SETTINGS_V2_FIELD_IDS.filter((id) => SETTINGS_V2_FIELDS[id][0] === group);
  const fields = entries(r.fields, expected.length).map((rawField) => {
    const f = object(rawField, ["id", "saved", "defaultTokens", "promptPathUnavailable", "unavailable", "environment", "folderBinding"]);
    const id = choice(f.id, expected);
    if ((f.folderBinding !== undefined) !== (group === "trigger-folders")) return invalid();
    const reason = f.unavailable === undefined ? undefined : object(f.unavailable, ["code", "target"]);
    if (f.promptPathUnavailable !== undefined && id !== "subagents.definitions") return invalid();
    if (f.defaultTokens !== undefined && id !== "sandbox.denyWrite") return invalid();
    if (f.environment !== undefined && (typeof f.environment !== "string" || /_(TOKEN|KEY)$/u.test(f.environment)
      || (isSettingsV2Listener(group) ? !(group === "webhook" ? /^MONO_AGENT_WEBHOOK_[A-Z_]+$/u : /^MONO_AGENT_OPENAI_API_[A-Z_]+$/u).test(f.environment)
        : group === "cron" ? f.environment !== "MONO_AGENT_CRON_JOBS_JSON" : group === "webhook-endpoints" ? f.environment !== "MONO_AGENT_WEBHOOK_ENDPOINTS_JSON"
        : !isChannel(group) || !/^MONO_AGENT_(TELEGRAM|SLACK)_[A-Z_]+$/u.test(f.environment)))) return invalid();
    const saved = parseSettingsV2Value(id, f.saved);
    if (id === "subagents.definitions" && saved.state === "value" && Array.isArray(saved.value)
      && saved.value.some((row) => typeof row === "object" && "cells" in row && (
        row.cells.modelChoices === "@all" && r.subagentAllModels !== true
        || row.cells.defaultModel === SUBAGENT_AGENT_DEFAULT && r.subagentAgentDefault !== true))) return invalid();
    return { id, ...(f.folderBinding === undefined ? {} : { folderBinding: folderBinding(f.folderBinding, id) }), ...(f.environment === undefined ? {} : { environment: f.environment }), saved,
      ...(f.promptPathUnavailable === undefined ? {} : { promptPathUnavailable: choice(f.promptPathUnavailable, ["path-platform-unsupported"] as const) }),
      ...(f.defaultTokens === undefined ? {} : { defaultTokens: entries(f.defaultTokens).map((token) => text(token)) }), ...(reason === undefined ? {} : { unavailable: {
      code: choice(reason.code, reasons), ...(reason.target === undefined ? {} : { target: choice(reason.target, targets) }),
    } }) };
  });
  distinct(fields.map(({ id }) => id));
  if (fields.length !== expected.length || (group === "sandbox") !== (r.sandbox !== undefined)) return invalid();
  if (r.channelSetup !== undefined && !isChannel(group)) return invalid();
  const channelSetup = r.channelSetup === undefined ? undefined : parseChannelSetup(r.channelSetup, group as SettingsV2Channel);
  if (r.loadedTelegramPollWatchdogMs !== undefined && group !== "telegram") return invalid();
  if (r.listener !== undefined && !isSettingsV2Listener(group)) return invalid();
  const listener = r.listener === undefined ? undefined : listenerProjection(r.listener, group as SettingsV2Listener);
  if ((r.cron !== undefined) !== (group === "cron")) return invalid();
  const cron = r.cron === undefined ? undefined : cronProjection(r.cron);
  if ((r.endpoints !== undefined) !== (group === "webhook-endpoints")) return invalid();
  const endpoints = r.endpoints === undefined ? undefined : endpointProjection(r.endpoints);
  if ((r.background !== undefined) !== (group === "helpers")) return invalid();
  if (r.antigravity !== undefined && (r.antigravity !== true || group !== "delegation")) return invalid();
  if (r.subagentAllModels !== undefined && (r.subagentAllModels !== true || group !== "delegation" || r.antigravity !== true)) return invalid();
  if (r.subagentAgentDefault !== undefined && (r.subagentAgentDefault !== true || r.subagentAllModels !== true)) return invalid();
  const background = r.background === undefined ? undefined : backgroundProjection(r.background);
  const inventory = (value: unknown) => entries(value, 128).map((value) => text(value, 128));
  const mcpServers = entries(r.mcpServers).map((value) => {
    const row = object(value, ["name", "transport"]);
    return { name: text(row.name, 128), transport: choice(row.transport, ["stdio", "loopback-http", "remote"]) };
  });
  return { version: 2, process: processOf(r), group, revision: token(r.revision), fields,
    undo: choice(r.undo, ["eligible", "missing", "invalid", "stale", "plugin-declarations-changed", "requires-v2-review"]),
    ...(r.sandbox === undefined ? {} : { sandbox: sandbox(r.sandbox) }),
    ...(channelSetup === undefined ? {} : { channelSetup }),
    ...(r.loadedTelegramPollWatchdogMs === undefined ? {} : { loadedTelegramPollWatchdogMs: milliseconds(r.loadedTelegramPollWatchdogMs, telegramPollWatchdogMaxMs) }),
    ...(listener === undefined ? {} : { listener }), ...(cron === undefined ? {} : { cron }), ...(endpoints === undefined ? {} : { endpoints }),
    ...(background === undefined ? {} : { background }), ...(r.antigravity === true ? { antigravity: true as const } : {}),
    ...(r.subagentAllModels === true ? { subagentAllModels: true as const } : {}),
    ...(r.subagentAgentDefault === true ? { subagentAgentDefault: true as const } : {}),
    knownTools: inventory(r.knownTools), callableTools: inventory(r.callableTools), toolEvidence: choice(r.toolEvidence, ["policy", "last-turn"]), mcpServers, peers: inventory(r.peers) };
}
const bool = (raw: unknown): boolean => typeof raw === "boolean" ? raw : invalid();
const bounded = (raw: unknown, max: number, min = 1): number => { const value = integer(raw, min); return value > max ? invalid() : value; };
function backgroundLimits(raw: Record<string, unknown>, partial: boolean): Partial<SettingsV2BackgroundLimits> {
  const read = <T>(key: string, parse: (value: unknown) => T) => raw[key] === undefined && partial ? {} : { [key]: parse(raw[key]) };
  return { ...read("enabled", bool), ...read("maxActivePerConversation", (v) => bounded(v, 8)), ...read("maxConcurrent", (v) => bounded(v, 32)),
    ...read("unprotectedState", bool) } as Partial<SettingsV2BackgroundLimits>;
}
function backgroundProjection(raw: unknown): SettingsV2BackgroundProjection {
  const r = object(raw, ["support", "saved", "protection", "defaults", "caps", "loaded"]);
  const pair = (value: unknown) => { const v = object(value, ["maxActivePerConversation", "maxConcurrent"]); return { maxActivePerConversation: bounded(v.maxActivePerConversation, 8), maxConcurrent: bounded(v.maxConcurrent, 32) }; };
  const savedRaw = r.saved === undefined ? undefined : object(r.saved, ["enabled", "maxActivePerConversation", "maxConcurrent", "unprotectedState", "maxRuntimeMs", "maxQueued", "maxQueueAgeMs", "maxChainDepth"]);
  const saved = savedRaw === undefined ? undefined : { ...backgroundLimits(savedRaw, false) as SettingsV2BackgroundLimits,
    ...(savedRaw.maxRuntimeMs === undefined ? {} : { maxRuntimeMs: bounded(savedRaw.maxRuntimeMs, 86_400_000) }),
    maxQueued: bounded(savedRaw.maxQueued, 64), maxQueueAgeMs: bounded(savedRaw.maxQueueAgeMs, 3_600_000), maxChainDepth: bounded(savedRaw.maxChainDepth, 64) };
  const protectionRaw = r.protection === undefined ? undefined : object(r.protection, ["required", "retainedRoots", "blocked"]);
  const loadedRaw = object(r.loaded, ["state", "enabled", "maxActivePerConversation", "maxConcurrent", "unprotectedState"]);
  return { support: choice(r.support, ["supported", "platform-unsupported", "routes-not-pi-native", "invalid"] as const),
    ...(saved === undefined ? {} : { saved }),
    ...(protectionRaw === undefined ? {} : { protection: { required: bool(protectionRaw.required), retainedRoots: bounded(protectionRaw.retainedRoots, 64, 0), ...(protectionRaw.blocked === undefined ? {} : { blocked: yes(protectionRaw.blocked) }) } }),
    defaults: pair(r.defaults), caps: pair(r.caps),
    loaded: { state: choice(loadedRaw.state, ["off", "running", "degraded", "unknown"] as const), ...backgroundLimits(loadedRaw, true) } };
}
function listenerPort(raw: unknown, min = 0): number {
  const value = integer(raw, min);
  return value <= 65535 ? value : invalid();
}
function listenerHost(raw: unknown): string {
  const value = text(raw, 253);
  // The host owner validates actual numeric addresses; the browser codec only
  // accepts bounded literals/legacy names, never URLs, zones or credentials.
  return /^[a-z0-9][a-z0-9.-]*$/iu.test(value) || /^\[?[a-f0-9:.]*:[a-f0-9:.]*\]?$/iu.test(value) ? value : invalid();
}
function listenerAddress(raw: unknown): string {
  const value = text(raw, 45);
  if (/^(?:\d{1,3}\.){3}\d{1,3}$/u.test(value) && value.split(".").every((octet) => Number(octet) <= 255 && String(Number(octet)) === octet)) return value;
  if (!/^[a-f0-9:.]*:[a-f0-9:.]*$/iu.test(value)) return invalid();
  try { new URL(`http://[${value}]`); } catch { return invalid(); }
  return value;
}
function listenerIntent(raw: unknown, group: SettingsV2Listener): SettingsV2ListenerIntent {
  const r = object(raw, ["enabled", "host", "port", "allowNonLoopback", "bearerRequired", ...(group === "webhook"
    ? ["defaultMode", "retentionMs", "maxStoredRequests", "maxRunMs", "maxAttachmentBytes"] : ["basePath", "modelId"])]);
  return { enabled: bool(r.enabled), host: listenerHost(r.host), port: listenerPort(r.port), allowNonLoopback: bool(r.allowNonLoopback), bearerRequired: bool(r.bearerRequired),
    ...(group === "webhook" ? { defaultMode: choice(r.defaultMode, ["sync", "async"] as const), retentionMs: integer(r.retentionMs, 1), maxStoredRequests: integer(r.maxStoredRequests, 1),
      maxRunMs: integer(r.maxRunMs), maxAttachmentBytes: integer(r.maxAttachmentBytes, 1) } : { basePath: text(r.basePath), modelId: text(r.modelId) }) };
}
function listenerProjection(raw: unknown, group: SettingsV2Listener): SettingsV2ListenerProjection {
  const r = object(raw, ["saved", "loaded", "inEffect", "bearer", "durableBearer", "pending"]);
  const b = object(r.inEffect, ["state", "start", "address", "port", "loopback", "bearerRequired", "reason"]);
  const state = choice(b.state, ["unknown", "not-bound", "refused", "listening"] as const);
  if (state !== "listening" && [b.start, b.address, b.port, b.loopback, b.bearerRequired].some((item) => item !== undefined)) return invalid();
  if ((state === "unknown" || state === "listening") && b.reason !== undefined) return invalid();
  const inEffect: SettingsV2ListenerEffect = state === "unknown" ? { state } : state === "refused" ? { state, ...(b.reason === undefined ? {} : { reason: choice(b.reason, listenerRefusals) }) }
    : state === "not-bound" ? { state, ...(b.reason === undefined ? {} : { reason: choice(b.reason, listenerWaits) }) } : {
      state, start: typeof b.start === "string" && /^[a-f0-9-]{36}$/u.test(b.start) ? b.start : invalid(),
      address: listenerAddress(b.address), port: listenerPort(b.port, 1), loopback: bool(b.loopback), bearerRequired: bool(b.bearerRequired),
    };
  if (inEffect.state === "listening" && !inEffect.loopback && !inEffect.bearerRequired) return invalid();
  return { inEffect, bearer: choice(r.bearer, ["stored", "not-set", "this-run-only", "set-elsewhere", "not-confirmed"]), durableBearer: bool(r.durableBearer),
    ...(r.pending === undefined ? {} : { pending: choice(r.pending, ["setup-unfinished", "save-not-confirmed", "credential-fence-unreadable"] as const) }),
    ...(r.saved === undefined ? {} : { saved: listenerIntent(r.saved, group) }), ...(r.loaded === undefined ? {} : { loaded: listenerIntent(r.loaded, group) }) };
}
function cronDestination(raw: unknown): SettingsV2CronDestination {
  const r = object(raw, ["value", "label"]);
  return { value: text(r.value, 512), label: text(r.label, 128) };
}
function cronProjection(raw: unknown): SettingsV2CronProjection {
  const r = object(raw, ["list", "rows", "partial", "runOnlyPartial", "folder", "control", "destinations", "inherited", "runOnly"]);
  const rows = entries(r.rows, SETTINGS_V2_CRON_ROWS).map((value) => {
    const row = object(value, ["source", "id", "expression", "timezone", "enabled", "file", "preflight", "runOnly"]);
    const source = choice(row.source, ["environment", "folder", "legacy"] as const);
    if ((row.file !== undefined) !== (source === "folder")) return invalid();
    return { source, id: text(row.id, 256), expression: text(row.expression, 256), timezone: text(row.timezone, 128), enabled: bool(row.enabled),
      ...(row.file === undefined ? {} : { file: text(row.file, 255) }), ...(row.preflight === undefined ? {} : { preflight: yes(row.preflight) }),
      ...(row.runOnly === undefined ? {} : { runOnly: yes(row.runOnly) }) };
  });
  const c = object(r.control, ["state", "paused", "resumed"]);
  const state = choice(c.state, ["known", "unknown"] as const);
  if ((state === "unknown") !== (c.paused === undefined && c.resumed === undefined)) return invalid();
  const ids = (value: unknown) => { const list = entries(value, SETTINGS_V2_CRON_ROWS).map((id) => text(id, 256)); distinct(list); return list; };
  const control: SettingsV2CronControl = state === "unknown" ? { state } : { state, paused: ids(c.paused), resumed: ids(c.resumed) };
  const destinations = r.destinations === "collection-too-large" || r.destinations === "unknown" ? r.destinations
    : entries(r.destinations, SETTINGS_V2_CRON_DESTINATIONS).map(cronDestination);
  if (Array.isArray(destinations)) distinct(destinations.map(({ value }) => value));
  const list = choice(r.list, ["config", "environment", "legacy", "none"] as const);
  const runOnly = r.runOnly === undefined ? undefined : entries(r.runOnly, 2).map((value) => choice(value, ["list", "folder"] as const));
  if (runOnly !== undefined) {
    distinct(runOnly);
    // The managed start's list labels the group; this shell's own list may be any other.
    if (!runOnly.length) return invalid();
  }
  // A row is This run only under a list or folder binding that is.
  if (rows.some((row) => row.runOnly && !runOnly?.includes(row.source === "folder" ? "folder" : "list"))) return invalid();
  return { list, rows, ...(r.partial === undefined ? {} : { partial: yes(r.partial) }),
    ...(r.runOnlyPartial === undefined ? {} : { runOnlyPartial: yes(r.runOnlyPartial) }),
    ...(r.folder === undefined ? {} : { folder: choice(r.folder, ["unavailable"] as const) }), control, destinations,
    ...(r.inherited === undefined ? {} : { inherited: cronDestination(r.inherited) }), ...(runOnly === undefined ? {} : { runOnly }) };
}
function endpointProjection(raw: unknown): SettingsV2EndpointProjection {
  const r = object(raw, ["list", "rows", "defaultMode", "partial", "runOnlyPartial", "folder", "destinations", "inherited", "runOnly"]);
  const mode = (value: unknown) => choice(value, ["sync", "async"] as const);
  const rows = entries(r.rows, SETTINGS_V2_CRON_ROWS).map((value) => {
    const row = object(value, ["source", "name", "path", "enabled", "mode", "file", "pattern", "runOnly"]);
    const source = choice(row.source, ["environment", "folder", "legacy", "builtin"] as const);
    // A start from this shell may load the built-in endpoint while the next managed start loads another list.
    if ((row.file !== undefined) !== (source === "folder") || source === "builtin" && row.pattern !== undefined) return invalid();
    return { source, name: text(row.name, 255), path: text(row.path, 255), enabled: bool(row.enabled), mode: mode(row.mode),
      ...(row.file === undefined ? {} : { file: text(row.file, 255) }), ...(row.pattern === undefined ? {} : { pattern: yes(row.pattern) }),
      ...(row.runOnly === undefined ? {} : { runOnly: yes(row.runOnly) }) };
  });
  const destinations = r.destinations === "collection-too-large" || r.destinations === "unknown" ? r.destinations
    : entries(r.destinations, SETTINGS_V2_CRON_DESTINATIONS).map(cronDestination);
  if (Array.isArray(destinations)) distinct(destinations.map(({ value }) => value));
  const runOnly = r.runOnly === undefined ? undefined : entries(r.runOnly, 2).map((value) => choice(value, ["list", "folder"] as const));
  if (runOnly !== undefined) { distinct(runOnly); if (!runOnly.length) return invalid(); }
  // A run-only built-in endpoint follows whichever of this shell's sources differs: its list or its folder.
  if (rows.some((row) => row.runOnly && !(row.source === "builtin" ? runOnly?.length : runOnly?.includes(row.source === "folder" ? "folder" : "list")))) return invalid();
  // The built-in endpoint stands only while no source defines one.
  if (rows.filter(({ source }) => source === "builtin").length > 1) return invalid();
  return { list: choice(r.list, ["config", "environment", "legacy", "none"] as const), rows, defaultMode: mode(r.defaultMode),
    ...(r.partial === undefined ? {} : { partial: yes(r.partial) }), ...(r.runOnlyPartial === undefined ? {} : { runOnlyPartial: yes(r.runOnlyPartial) }),
    ...(r.folder === undefined ? {} : { folder: choice(r.folder, ["unavailable"] as const) }), destinations,
    ...(r.inherited === undefined ? {} : { inherited: cronDestination(r.inherited) }), ...(runOnly === undefined ? {} : { runOnly }) };
}
function parseChannelSetup(raw: unknown, group: SettingsV2Channel): SettingsV2ChannelSetup {
  const r = object(raw, ["bot", "app", "activation", "confirmStoredTokens", "clearWithoutConfig"]);
  if ((group === "slack") !== (r.app !== undefined)) return invalid();
  const states = ["stored", "not-set", "this-run-only", "set-elsewhere"] as const;
  const a = r.activation === undefined ? undefined : object(r.activation, ["code", "target"]);
  if (r.confirmStoredTokens !== undefined && (typeof r.confirmStoredTokens !== "boolean" || a?.target !== "credential-setup"
    || (a.code !== "save-not-confirmed" && a.code !== "setup-unfinished"))) return invalid();
  if (r.clearWithoutConfig !== undefined && (r.clearWithoutConfig !== true || r.confirmStoredTokens === undefined)) return invalid();
  return { bot: choice(r.bot, states), ...(typeof r.confirmStoredTokens === "boolean" ? { confirmStoredTokens: r.confirmStoredTokens } : {}),
    ...(r.clearWithoutConfig === true ? { clearWithoutConfig: true } : {}), ...(r.app === undefined ? {} : { app: choice(r.app, states) }),
    ...(a === undefined ? {} : { activation: { code: choice(a.code, activationCodes), target: choice(a.target, ["bot", "app", "audience", "credential-setup", "environment"]) } }) };
}
export function parseSettingsV2Effects(raw: unknown): SettingsV2Effect[] {
  const effects = entries(raw, Object.keys(SETTINGS_V2_EFFECTS).length + 16).map((value) => {
    const r = object(value, ["code", "count", "order", "strict", "channel", "names", "before", "after", "label", "address", "port", "mb", "retention", "runLimit", "pollWatchdog", "schedules", "targets", "routes", "override", "removed", "volume", "pauseUnknown", "paths", "modes", "builtin", "start"]);
    const code = choice(r.code, Object.keys(SETTINGS_V2_EFFECTS) as SettingsV2EffectCode[]);
    const choices = code === "search-audience" ? searchBackends : code === "fetch-audience" ? fetchProviders : undefined;
    if (r.order !== undefined && choices === undefined) return invalid();
    if (r.strict !== undefined && (code !== "ollama-credential-required" || typeof r.strict !== "boolean")) return invalid();
    const cronCode = SETTINGS_V2_EFFECTS[code][1] === "cron";
    const endpointCode = SETTINGS_V2_EFFECTS[code][1] === "endpoints";
    // Results, model routes and volume are shared by scheduled jobs and Webhook endpoints.
    const triggerCode = code === "notification-destination-changed" || code === "trigger-route-changed" || code === "trigger-volume-changed";
    const backgroundCode = SETTINGS_V2_EFFECTS[code][1] === "background-jobs";
    const b3 = SETTINGS_V2_EFFECTS[code][1] === "channels" || cronCode || endpointCode || backgroundCode;
    if (b3 !== (r.channel !== undefined) || !b3 && [r.names, r.before, r.after, r.label].some((item) => item !== undefined)) return invalid();
    const listenerCode = code === "listener-exposure-changed" || code === "listener-auth-changed" || code === "channel-retention-changed" || code === "webhook-run-limit-changed";
    if (backgroundCode && [r.names, r.before, r.after, r.label, r.count, r.start].some((item) => item !== undefined)) return invalid();
    const channel: SettingsV2EffectScope | undefined = b3 ? choice<SettingsV2EffectScope>(r.channel, backgroundCode ? ["helpers"] : triggerCode ? ["cron", "webhook-endpoints"] : cronCode ? ["cron"]
      : endpointCode ? ["webhook-endpoints"] : code === "interaction-starts-run" ? ["telegram", "slack", "cron", "webhook-endpoints"]
      : code === "channel-activation" || code === "attachment-budget-changed" || listenerCode ? SETTINGS_V2_CREDENTIAL_CHANNELS : ["telegram", "slack"]) : undefined;
    const start = r.start === undefined ? undefined : choice(r.start, ["managed", "shell"] as const);
    const folderCode = code === "folder-jobs-added" || code === "folder-jobs-removed" || code === "folder-endpoints-stopped";
    if (start !== undefined && channel !== "cron" && channel !== "webhook-endpoints"
      || folderCode && (start === undefined || r.count === undefined)) return invalid();
    if ((r.schedules !== undefined && code !== "trigger-schedule-changed") || (r.targets !== undefined && code !== "notification-destination-changed")
      || (r.routes !== undefined && code !== "trigger-route-changed") || ((r.override !== undefined) !== (code === "cron-override-retained"))
      || (r.removed !== undefined && (code !== "cron-override-retained" || r.removed !== true)) || ((r.volume !== undefined) !== (code === "trigger-volume-changed"))
      || (r.pauseUnknown !== undefined && (r.pauseUnknown !== true || !["preflight-armed", "trigger-volume-changed", "interaction-starts-run", "trigger-schedule-changed", "notification-destination-changed", "trigger-route-changed"].includes(code) || r.channel !== "cron"))
      || (r.paths !== undefined && code !== "endpoint-path-changed") || (r.modes !== undefined && code !== "endpoint-mode-changed")
      || ((r.builtin !== undefined) !== (code === "builtin-endpoint-changed"))) return invalid();
    const jobName = (raw: unknown) => typeof raw === "string" && /^[A-Za-z0-9_.-]{1,64}$/u.test(raw) ? raw : invalid();
    const changed = <T>(raw: unknown, part: (value: unknown) => T, before: "required" | "optional") => {
      const list = entries(raw, SETTINGS_V2_CRON_EFFECT_JOBS).map((value) => {
        const c = object(value, ["name", "before", "after"]);
        if (before === "required" && c.before === undefined) return invalid();
        return { name: jobName(c.name), ...(c.before === undefined ? {} : { before: part(c.before) }), after: part(c.after) };
      });
      if (!list.length) return invalid();
      distinct(list.map(({ name }) => name));
      return list;
    };
    const scheduleOf = (raw: unknown): SettingsV2CronSchedule => { const v = object(raw, ["expression", "timezone"]); return { expression: text(v.expression, 256), timezone: text(v.timezone, 128) }; };
    const targetOf = (raw: unknown): SettingsV2CronTarget => {
      const v = object(raw, ["kind", "label"]);
      const kind = choice(v.kind, ["off", "inherited", "chosen"] as const);
      if ((v.label !== undefined) !== (kind === "chosen")) return invalid();
      return kind === "chosen" ? { kind, label: text(v.label, 80) } : { kind };
    };
    const routeOf = (raw: unknown): SettingsV2CronRoute => {
      const v = object(raw, ["model", "effort"]);
      return { ...(v.model === undefined ? {} : { model: text(v.model, 256) }), ...(v.effort === undefined ? {} : { effort: text(v.effort, 32) }) };
    };
    const pathOf = (raw: unknown) => text(raw, 255);
    const modeOf = (raw: unknown) => choice(raw, ["sync", "async"] as const);
    const paths = r.paths === undefined ? undefined : changed(r.paths, pathOf, "required");
    const modes = r.modes === undefined ? undefined : changed(r.modes, modeOf, "required");
    const schedules = r.schedules === undefined ? undefined : changed(r.schedules, scheduleOf, "required");
    const targets = r.targets === undefined ? undefined : changed(r.targets, targetOf, "optional");
    const routes = r.routes === undefined ? undefined : changed(r.routes, routeOf, "optional");
    if ([schedules, targets, routes, paths, modes].some((list) => list !== undefined && (r.count === undefined || integer(r.count, 1) < list.length))) return invalid();
    if ((code === "endpoint-path-changed" || code === "endpoint-mode-changed") && r.count === undefined) return invalid();
    const volume = r.volume === undefined ? undefined : object(r.volume, ["before", "after"]);
    const listener = channel !== undefined && isSettingsV2Listener(channel);
    if (listenerCode && !listener || (code === "attachment-budget-changed" || code === "channel-retention-changed") && channel === "openai-api") return invalid();
    if ((r.address !== undefined || r.port !== undefined) && code !== "listener-exposure-changed" && code !== "listener-auth-changed") return invalid();
    if (r.retention !== undefined && code !== "channel-retention-changed") return invalid();
    if ((r.runLimit !== undefined) !== (code === "webhook-run-limit-changed") || r.runLimit !== undefined && channel !== "webhook") return invalid();
    const runLimit = r.runLimit === undefined ? undefined : object(r.runLimit, ["beforeMs", "afterMs"]);
    if ((r.pollWatchdog !== undefined) !== (code === "telegram-poll-watchdog-changed") || r.pollWatchdog !== undefined && channel !== "telegram") return invalid();
    const pollWatchdog = r.pollWatchdog === undefined ? undefined : object(r.pollWatchdog, ["beforeMs", "afterMs"]);
    const retention = r.retention === undefined ? undefined : object(r.retention, ["beforeMs", "afterMs", "beforeCount", "afterCount"]);
    const mb = listener && code === "attachment-budget-changed" ? r.mb : undefined;
    if (mb !== r.mb || listener && code === "attachment-budget-changed" && (typeof mb !== "number" || !Number.isSafeInteger(Math.round(mb * 1_000_000)) || mb !== Math.round(mb * 1_000_000) / 1_000_000 || mb < 0.000001 || mb > 2147.483648)) return invalid();
    if (b3 && r.count !== undefined && integer(r.count) > 2_147_483_648) return invalid();
    if (r.label !== undefined && (code !== "channel-audience-changed" || channel !== "slack")) return invalid();
    if (r.names !== undefined && code !== "interaction-starts-run" && code !== "channel-audience-changed" && code !== "folder-endpoints-stopped" && (!cronCode || triggerCode || code === "trigger-schedule-changed")) return invalid();
    if ((r.before === undefined) !== (r.after === undefined)) return invalid();
    if (r.before !== undefined && !["channel-activation", "channel-audience-changed", "channel-context-changed", "attachment-budget-changed", "channel-retention-changed", "listener-exposure-changed", "listener-auth-changed",
      ].includes(code)) return invalid();
    if (code === "channel-audience-changed" && (r.before !== undefined || r.label !== undefined)
      && (channel !== "slack" || r.label !== "default channel" || r.before === undefined)) return invalid();
    const parameter = (raw: unknown) => code === "channel-audience-changed" && raw !== "None" ? channelId(raw, channel as SettingsV2Channel) : text(raw, 80);
    const names = r.names === undefined ? undefined : entries(r.names, 3).map((name) => {
      if (code === "channel-audience-changed") return channelId(name, channel as SettingsV2Channel);
      if (channel === "cron" || channel === "webhook-endpoints") return typeof name === "string" && /^[A-Za-z0-9_.-]{1,64}$/u.test(name) ? name : invalid();
      if (typeof name !== "string" || !/^\/?[A-Za-z0-9_.-]{1,64}$/u.test(name)) return invalid();
      return name;
    });
    if (names !== undefined) {
      distinct(names);
      if (folderCode && names.length > integer(r.count, 1)) return invalid();
    }
    return { code, ...(channel === undefined ? {} : { channel }),
      ...(names === undefined ? {} : { names }),
      ...(r.before === undefined ? {} : { before: parameter(r.before) }), ...(r.after === undefined ? {} : { after: parameter(r.after) }),
      ...(r.label === undefined ? {} : { label: choice(r.label, ["default channel"] as const) }),
      ...(r.count === undefined ? {} : { count: integer(r.count, 1) }),
      ...(r.order === undefined ? {} : { order: chain(r.order, choices!) as SettingsV2WebDestination[] }),
      ...(r.strict === undefined ? {} : { strict: r.strict }),
      ...(r.address === undefined ? {} : { address: listenerAddress(r.address) }), ...(r.port === undefined ? {} : { port: listenerPort(r.port) }),
      ...(typeof mb === "number" ? { mb } : {}),
      ...(runLimit === undefined ? {} : { runLimit: { beforeMs: milliseconds(runLimit.beforeMs, 86_400_000), afterMs: milliseconds(runLimit.afterMs, 86_400_000) } }),
      ...(pollWatchdog === undefined ? {} : { pollWatchdog: {
        beforeMs: milliseconds(pollWatchdog.beforeMs, telegramPollWatchdogMaxMs), afterMs: milliseconds(pollWatchdog.afterMs, telegramPollWatchdogMaxMs),
      } }),
      ...(retention === undefined ? {} : { retention: {
        beforeMs: integer(retention.beforeMs, 1), afterMs: integer(retention.afterMs, 1), beforeCount: integer(retention.beforeCount, 1), afterCount: integer(retention.afterCount, 1),
      } }),
      ...(schedules === undefined ? {} : { schedules }), ...(targets === undefined ? {} : { targets }), ...(routes === undefined ? {} : { routes }),
      ...(r.pauseUnknown === true ? { pauseUnknown: true as const } : {}),
      ...(r.override === undefined ? {} : { override: choice(r.override, ["paused", "resumed", "mixed"] as const) }),
      ...(r.removed === true ? { removed: true as const } : {}),
      ...(volume === undefined ? {} : { volume: { before: integer(volume.before), after: integer(volume.after) } }),
      ...(paths === undefined ? {} : { paths }), ...(modes === undefined ? {} : { modes }),
      ...(start === undefined ? {} : { start }),
      ...(r.builtin === undefined ? {} : { builtin: choice(r.builtin, ["replaced", "returns"] as const) }) };
  });
  distinct(effects.map(({ code, channel, removed, start }) => `${code}:${channel ?? ""}:${removed ? "removed" : ""}:${start ?? ""}`));
  return effects;
}
export function parseSettingsV2Preview(raw: unknown): SettingsV2Preview {
  const r = object(raw, ["version", "process", "revision", "intent", "kind", "changes", "basicChanges", "effects", "warnings", "basicIssues", "issues", "receipt", "expiresAt", "sandbox", "restartUnavailable", "restartChannel", "clearWithoutConfig"]);
  const process = processOf(r);
  // Reuse the strict B1 codecs; the v2 envelope controls the overall disposition.
  const basic = parseAgentSettingsPreview({ version: 1, process, revision: r.revision, intent: "edit", kind: "blocked", changes: r.basicChanges,
    warnings: r.warnings, issues: [{ code: "candidate-invalid" }, ...entries(r.basicIssues, AGENT_SETTINGS_MAX_EDITS - 1)] });
  const changes = entries(r.changes, SETTINGS_V2_FIELD_IDS.length).map((value) => {
    const c = object(value, ["field", "before", "after"]);
    const id = field(c.field);
    return { field: id, before: parseSettingsV2Value(id, c.before), after: parseSettingsV2Value(id, c.after) };
  });
  distinct(changes.map((change) => change.field));
  const issues = entries(r.issues, AGENT_SETTINGS_MAX_EDITS).map((value) => {
    const i = object(value, ["code", "field", "key", "start", "reason"]);
    const code = choice(i.code, issueCodes);
    const unknownKey = code === "cron-unknown-setting" || code === "endpoint-unknown-setting";
    if ((i.key !== undefined) !== unknownKey || i.key !== undefined && (typeof i.key !== "string" || !/^[A-Za-z][A-Za-z0-9_]{0,63}$/u.test(i.key))) return invalid();
    if (code === "endpoint-unknown-setting" && i.field !== "webhook.endpoints") return invalid();
    const folderRejected = code === "trigger-folder-rejected";
    const rejected = folderRejected || code === "cron-start-rejected" || code === "endpoint-start-rejected";
    // A Scheduled jobs or Webhook endpoints folder trust failure in one start alone names that start.
    const unsafeStart = code === "unsafe-path" && i.start !== undefined;
    const listField = folderRejected ? i.field === "cron.dir" || i.field === "webhook.dir" : code === "cron-start-rejected" ? i.field === "cron.jobs" : code === "endpoint-start-rejected" ? i.field === "webhook.endpoints"
      : i.field === "cron.jobs" || i.field === "webhook.endpoints";
    if ((i.start !== undefined) !== (rejected || unsafeStart) || (i.reason !== undefined) !== rejected || (rejected || unsafeStart) && !listField) return invalid();
    return { code, ...(i.field === undefined ? {} : { field: field(i.field) }), ...(typeof i.key === "string" ? { key: i.key } : {}),
      ...(rejected || unsafeStart ? { start: choice(i.start, ["managed", "shell"] as const) } : {}),
      ...(rejected ? { reason: choice(i.reason, folderRejected
        ? i.field === "cron.dir" ? ["unsafe-folder", "oversized-folder", "invalid", "duplicate-job", "too-many-jobs"] as const
          : ["unsafe-folder", "oversized-folder", "invalid", "duplicate-endpoint", "path-overlap"] as const
        : code === "cron-start-rejected" ? ["too-many-jobs", "duplicate-job", "invalid"] as const : ["duplicate-endpoint", "invalid"] as const) } : {}) };
  });
  const effects = parseSettingsV2Effects(r.effects);
  const intent = choice(r.intent, ["edit", "undo", "subagents-enable", "credential-reconcile"]);
  const kind = choice(r.kind, ["ready", "blocked", "no-op"]);
  if (r.restartChannel !== undefined && r.restartUnavailable !== "credential-setup-unfinished") return invalid();
  if (r.clearWithoutConfig !== undefined && (r.clearWithoutConfig !== true || intent !== "credential-reconcile" || kind !== "ready"
    || r.restartChannel === undefined || changes.length !== 0 || basic.changes.length !== 0 || effects.length !== 0)) return invalid();
  const base = { version: 2 as const, process, revision: basic.revision, intent, changes, basicChanges: basic.changes, warnings: basic.warnings, basicIssues: basic.issues.slice(1), effects, issues,
    ...(r.sandbox === undefined ? {} : { sandbox: sandbox(r.sandbox) }),
    ...(r.clearWithoutConfig === true ? { clearWithoutConfig: true as const } : {}),
    ...(r.restartChannel === undefined ? {} : { restartChannel: choice(r.restartChannel, SETTINGS_V2_CREDENTIAL_CHANNELS) }),
    ...(r.restartUnavailable === undefined ? {} : { restartUnavailable: choice(r.restartUnavailable, ["mcp-binding-changed", "prompt-binding-changed", "browser-binding-changed", "credential-setup-unfinished"]) }) };
  const issueCount = issues.length + base.basicIssues.length;
  if (kind === "ready") {
    const date = text(r.expiresAt, 24);
    if (issueCount || (intent !== "undo" && intent !== "credential-reconcile" && !changes.length && !basic.changes.length) || !Number.isFinite(Date.parse(date)) || new Date(date).toISOString() !== date) return invalid();
    return { ...base, kind, receipt: token(r.receipt), expiresAt: date };
  }
  if (has(r, "receipt") || has(r, "expiresAt") || ((kind === "blocked") !== (issueCount > 0))
    || (kind === "no-op" && (changes.length || basic.changes.length || effects.length || basic.warnings.length))) return invalid();
  return { ...base, kind };
}

export const SETTINGS_V2_EFFECT_TEXT: Readonly<Record<SettingsV2EffectCode, string>> = {
  "delegation-expanded": "Subagents can do more work or use more tools after this change.",
  "antigravity-cli": "A subagent runs in Antigravity CLI: Google's agent uses its own tools and your Antigravity permission rules in its working folder, and receives its instructions and tasks under your Google account. In auto mode Antigravity may approve work outside that folder; deny rules this agent sends may add to or replace your own Antigravity lists.",
  "antigravity-skip-permissions": "UNSAFE: a subagent runs in Antigravity CLI with permission checks skipped. It can edit files, run commands and use web and MCP tools without asking, limited only by this agent's sandbox when it is on and the folder it starts in. Antigravity's deny rules and terminal sandbox are not a guarantee in this mode.",
  "child-lifetime-expanded": "The agent can keep more persistent subagents or continue them for more turns.",
  "tools-expanded": "More built-in tools are allowed by the agent’s policy.",
  "desktop-enabled": "The desktop driver can operate the local screen with the permissions it already has.",
  "mcp-exposure": "External MCP servers can supply tools to the agent or its helpers.",
  "history-access": "The agent can see more retained conversation evidence in authorized owner sessions.",
  "file-access-expanded": "File tools can access additional folders outside their previous scope.",
  "sandbox-defaults": "The first sandbox setting activates native protection. Unless changed, network access is off and commands stop if the sandbox cannot start.",
  "sandbox-weakened": "Commands have a broader filesystem scope or can run with less protection.",
  "network-expanded": "Commands can reach destinations previously outside the sandbox network policy.",
  "retained-job-protection": "Retained ProcessJobs folders still require native protection, even with Protection Off.",
  "peer-audience": "Delegated messages can go to a new peer or to a different agent behind an alias.",
  "peer-alias-retained": "Threads stay under their previous peer aliases. Removing or renaming an alias does not move or delete those threads.",
  "mcp-context": "Additional MCP servers can receive request context or report continuation work.",
  "child-expiry-changed": "The time persistent helper conversations stay available changes.",
  "delegation-model-changed": "Helper approved models, routes or retry budget change; model usage or cost may change too.",
  "subagent-all-models": "Subagent profiles can use all current and future named Approved models. If an Antigravity model is used, Google can receive the role instructions, task, explicit handoff and eligible working-folder contents.",
  "model-route-restored": "The earlier model routes will be used for future turns.",
  "ollama-credential-required": "Hosted Ollama Web Search stays unavailable until a key is bound.",
  "search-audience": "The order or destination of recipients for search queries changes.",
  "fetch-audience": "The order or destination of services receiving fetched URLs or content changes.",
  "browser-rendering-disabled": "Local fetch no longer starts a browser to render pages.",
  "text-route-restored": "A model is no longer marked embedding-only and can be offered for text generation after restart.",
  "browser-rendering": "Local fetch can launch the reviewed browser executable and run page scripts.",
  "host-web-coordination": "Host coordination shares web quotas and cooldowns across agents; process coordination keeps them separate.",
  "provider-destination": "Future inference may use a different endpoint or protocol. A bound key cannot be moved with these settings.",
  "pi-retry-cache": "Retry or cache policy changes can affect usage, billing, or retention at the provider.",
  "pi-diagnostics": "Prompt cache diagnostics change the metadata kept in run artifacts.",
  "pricing-probe-unavailable": "Check access won’t run for this provider until its eligible models have comparable prices.",
  "pricing-probe-changed": "The configured prices change which model Check access can use, not what the vendor bills.",
  "embedding-only-route": "A model advertised as embedding-only is not eligible for text generation.",
  "search-budget-model": "The web search request budget or Codex search model changes; usage can change too.",
  "channel-activation": "The channel turns on or off on next start.",
  "group-trigger-changed": "The messages the agent answers in Telegram groups or topics change.",
  "interaction-starts-run": "Changed commands, shortcuts or Home buttons can start work.",
  "attachment-budget-changed": "Attachment size limits change.",
  "listener-exposure-changed": "Other machines’ access to the listener changes on next start.",
  "listener-auth-changed": "Client bearer requirements change on next start.",
  "channel-retention-changed": "Webhook request status retention changes on next start.",
  "webhook-run-limit-changed": "The default Webhook run limit changes on next start.",
  "telegram-poll-watchdog-changed": "The Telegram polling watchdog changes on next start.",
  "channel-allow-all": "Any chat or channel that finds the bot can talk to the agent. The listed IDs are kept.",
  "channel-audience-changed": "The listed audience or the default destination changes.",
  "channel-context-changed": "Slack thread context sent to the model changes.",
  "send-scope": "The scope of Telegram send tools or project topic mirroring changes.",
  "trigger-schedule-changed": "A scheduled job runs at a different time.",
  "cron-override-retained": "A pause or resume set in Automations stays recorded for this job ID and keeps applying.",
  "preflight-armed": "A job with a check before running can run; the check runs a command from the agent folder.",
  "notification-destination-changed": "Scheduled job results go to a different destination.",
  "trigger-route-changed": "A scheduled job uses a different model; usage and cost can change with it.",
  "trigger-volume-changed": "The number of enabled scheduled jobs or accepting Webhook endpoints changes.",
  "endpoint-path-changed": "A Webhook endpoint accepts requests at a different path.",
  "builtin-endpoint-changed": "The built-in Webhook endpoint /webhook/invoke stops or starts accepting requests.",
  "endpoint-mode-changed": "A Webhook endpoint answers while the caller waits, or later, differently.",
  "folder-jobs-added": "New jobs load from the jobs folder.",
  "folder-jobs-removed": "Jobs stop loading from the jobs folder.",
  "folder-endpoints-stopped": "Webhook endpoints stop accepting requests.",
  "other-config-restored": "The earlier file also restores settings outside this editor. Inspect the file in the owner terminal if you need to verify those changes.",
  "background-enabled": "Subagents, background commands and background peer calls can keep running after a reply and wake the conversation that started them. Limits are shared by every conversation.",
  "background-disabled": "Background subagents and background commands are no longer offered after restart. Storage kept from earlier background work stays as it is.",
  "background-capacity-expanded": "More background work can run at once. The limits are shared by subagents and background commands in every conversation.",
  "background-protection-required": "Commands and turns need native protection so job storage stays private. Without a working sandbox, commands and turns are refused instead of running unprotected.",
  "background-protection-removed": "Job storage is no longer protected by native sandboxing; the model and its tools can read job state.",
  "background-unprotected-state": "UNSAFE trusted-host setting: job state and the operator secret are readable by the model and its tools. Change it only in the agent folder.",
};
