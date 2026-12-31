import type { BrowserIntent } from "./browser-admission.js";
import type { AgentEntryIntent } from "./agent-entry.js";
import { parseBrowserReadiness } from "@mono-agent/channel-operator/client";
import { randomUUID } from "node:crypto";
import { parseSettingsV2Groups, parseSettingsV2Preview, parseSettingsV2RestartResult, parseSettingsV2Saved, parseSettingsV2Snapshot,
  SETTINGS_V2_SUBAGENTS_HEADER, SETTINGS_V2_SUBAGENTS_HEADER_VALUE, SETTINGS_V2_TRIGGER_FOLDERS_HEADER, SETTINGS_V2_HELPERS_HEADER,
  SETTINGS_V2_HELPERS_HEADER_VALUE, parseSettingsV2AntigravityModels, type SettingsV2AntigravityModelsInput, SETTINGS_V2_RESPONSE_BYTES,
  SETTINGS_V2_CRON_HEADER, SETTINGS_V2_CRON_HEADER_VALUE, SETTINGS_V2_ENDPOINTS_HEADER, SETTINGS_V2_ENDPOINTS_HEADER_VALUE,
  SETTINGS_V2_TELEGRAM_WATCHDOG_HEADER, type SettingsV2Group, type SettingsV2PreviewInput, type SettingsV2RestartInput, type SettingsV2SaveInput,
  type SettingsV2ReadOptions,
} from "@mono-agent/channel-operator/client";
import { parseAgentSettingsSaveAndRestartResult, type AgentSettingsSaveAndRestartInput } from "@mono-agent/channel-operator/client";
import {
  AGENT_SETTINGS_ERRORS, AGENT_SETTINGS_RESPONSE_BYTES, parseAgentSettingsPreview, parseAgentSettingsSaved, parseAgentSettingsSnapshot,
  type AgentSettingsErrorCode, type AgentSettingsPreviewInput, type AgentSettingsSaveInput,
} from "@mono-agent/channel-operator/client";
import { compactionMarkerDiagnostic } from "./conversation-markers.js";
import { CREDENTIAL_LISTENERS_HEADER, parseCredentialSnapshot, parseCredentialSaved, type CredentialSaveRequest, type CredentialRequest } from "@mono-agent/channel-operator/client";
import { parseCapabilityActionsSnapshot, parseCapabilityActionPreview, parseCapabilityActionSaved, MAX_CAPABILITY_ACTION_BYTES, type CapabilityActionInput, type CapabilityActionSaveInput } from "@mono-agent/channel-operator/client";
import { parseCapabilitySetupSnapshot, MAX_CAPABILITY_SETUP_BYTES, type CapabilitySetupSnapshot } from "@mono-agent/channel-operator/client";
import { isAgentCompactionAccounting, parseProviderUsageSnapshot, parseProviderUsageHistory, type ProviderUsageHistory, type ProviderUsageHistoryQuery, type ProviderUsageId, type ProviderUsageSnapshot } from "@mono-agent/contracts";
import {
  isAgentContextForkResult, type AgentContextForkRequest, type AgentContextForkResult,
  AGENT_CONTEXT_IMPORT_MAX_TEXT_BYTES,
  bearerTokensEqual,
  COMPACTION_PROGRESS_MEDIA_TYPE,
  MAX_COMPACTION_PROGRESS_SEQUENCE,
  MAX_COMPACTION_PREVIEW_BYTES,
  isCompactionOperationId,
  parseCompactionProgress,
  type AgentCompactionProgress,
  type AgentCompactionPreview,
  AGENT_CONTEXT_IMPORT_VERSION,
  CronOperatorWireError,
  MCP_APP_SUPPORTED_VERSIONS,
  parseCronOperatorJob,
  parseCronOperatorOverview,
  parseCronOperatorRunDetail,
  parseCronOperatorRunPage,
  parseCronOperatorRunSummary,
  parseProcessJobProjection,
  parseProviderAuthSessionSnapshot,
  parseProviderAuthStatusSnapshot,
  parseProviderAuthCheckSessionSnapshot,
  type BuildIdentity,
  MAX_INFO_BODY_BYTES,
  parseBuildIdentity,
  MAX_INFO_PROVIDER_ID_BYTES,
  MAX_INFO_PROVIDER_ITEMS,
  MAX_INFO_PROVIDER_LABEL_BYTES,
  type AgentManualCompactionResult,
  type AgentLiveInputSettlement,
  type AgentLiveInputUnavailableReason,
  type AgentAttachment,
  type AgentMcpAppHostRequest,
  type AgentMcpAppResource,
  type AgentReplyAttachmentPart,
  type AgentReplyPart,
  type AgentStreamWireFrame,
  type AgentToolEnvironment,
  type ChannelAskAnswer,
  type ChannelAskSnapshot,
  type ChannelAskSubmissionResult,
  type ProcessJobProjection,
  type ProviderAuthSessionInput,
  type ProviderAuthSessionSnapshot,
  type ProviderAuthSessionStartInput,
  type ProviderAuthStatusSnapshot,
  type ProviderAuthCheckSessionSnapshot,
  type ProviderAuthCheckStartInput,
} from "@mono-agent/contracts";

import type {
  WebChannelConfigView,
  WebCronJob,
  WebCronMutationResult,
  WebCronOverview,
  WebCronRunDetail,
  WebCronRunPage,
  WebCronRunSummary,
  WebAgentProvider,
  WebModelOption,
  WebModelPage,
  WebSkillInfo,
  WebSkillRegistry,
} from "./contracts.js";
import { WebConsoleError } from "./errors.js";
import { isTrustedOperatorBaseUrl } from "./discovery.js";
import {
  fetchLongLivedHostWake,
  fetchLongLivedTurn,
  operatorResponseFromFinishFrame,
  OperatorStreamFrameTooLargeError,
  readOperatorStreamFrames,
  readBoundedNdjsonLines,
  COMPACTION_PREVIEW_CHALLENGE_HEADER,
  COMPACTION_PREVIEW_RECEIPT_HEADER,
  compactionPreviewReceipt,
} from "@mono-agent/channel-operator/client";

const OPERATOR_WIRE_SCHEMA = 1;
// Align with the ten-minute agent/wake budget, with room for provider cleanup.
export const MANUAL_COMPACTION_TIMEOUT_MS = 15 * 60 * 1_000;
const MAX_PROCESS_JOBS_BODY_BYTES = 16 * 1024 * 1024;
const MAX_ERROR_BODY_BYTES = 64 * 1024;
// Compatibility boundary: older operators may emit frames up to 8 MiB. New
// producers remain independently bounded, but the console must consume both.
const MAX_NDJSON_FRAME_BYTES = 8 * 1024 * 1024;
const MAX_MCP_APP_RESOURCE_BYTES = 4 * 1024 * 1024;
const MAX_MCP_APP_RESULT_BYTES = 1024 * 1024;
const PRESERVED_MCP_APP_OPERATOR_ERRORS = new Map<string, number>([
  ["app_audit_incomplete", 409],
  ["app_audit_failed", 507],
]);
const PRESERVED_CAPABILITY_ERRORS = new Map<string, number>([
  ["capabilities_unavailable", 503], ["capabilities_unsupported", 501],
]);
const PRESERVED_PROVIDER_AUTH_ERRORS = new Map<string, number>([
  ["provider_auth_invalid_request", 400],
  ["provider_auth_not_found", 404],
  ["provider_auth_conflict", 409],
  ["provider_auth_too_large", 413],
  ["provider_auth_rate_limited", 429],
  ["provider_auth_upstream", 502],
  ["provider_auth_unavailable", 503],
]);
const CANCEL_TIMEOUT_MS = 2_000;
const HISTORY_APPEND_TIMEOUT_MS = 5_000;
const CONTEXT_IMPORT_TIMEOUT_MS = 5_000;
/**
 * "This agent has no such job" is an ANSWER, not a transport failure: card
 * reconciliation retires a card on it, and the proxy route turns it into its
 * own 404 rather than a 502 about an agent that replied perfectly well.
 */
const PRESERVED_PROCESS_JOB_ERRORS = new Map<string, number>([
  ["process_job_not_found", 404],
]);
const PRESERVED_COMPACTION_ERRORS = new Map<string, number>([
  ["compaction_busy", 409], ["compaction_unsupported", 501], ["compaction_failed", 500],
]);
const PRESERVED_CONTEXT_IMPORT_ERRORS = new Map<string, number>([
  ["context_import_conflict", 409],
  ["context_import_failed", 500],
  ["context_import_unsupported", 501],
]);
// The provider summary rides `/v1/info`, which shares one 1 MiB body cap with
// every other field and is polled every 5s, so this parse stays bounded: an
// oversized summary must cost the summary, never the whole response (which
// shows the agent OFFLINE).
//
// Its bounds come from `@mono-agent/contracts`, NOT from numbers chosen
// here. Chosen here, they drifted from the producer's in both directions and
// each drift silently cost the operator a provider: a 129-byte id the catalog
// published was dropped, and the route provider the producer deliberately
// admitted first sat at entry 65 of 71. The producer reads the same window and
// keeps route providers inside it.
const MAX_SKILL_ITEMS = 256;
const MAX_SKILL_DESCRIPTION_BYTES = 256;
const MAX_SKILL_NAME_BYTES = 256;
const MAX_SKILL_REGISTRY_BYTES = 256 * 1024;
const SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/u;

type OperatorSkillRegistry =
  | Extract<WebSkillRegistry, { readonly status: "ready" }>
  | { readonly status: "error"; readonly items: readonly [] };

export interface OperatorConnection {
  readonly baseUrl: string;
  /** @deprecated One-release forwarding to older keyed agents only; ignored by current agents. */
  readonly apiKey?: string;
  /** Independent owner-only bearer for process-job routes. */
  readonly processJobsBearer?: string;
  /** Owner-only bearer for saved checkpoints and fork summary text. */
  readonly compactionPreviewBearer?: string;
  readonly compactionPreviewProof?: { readonly instance: string; readonly receiptKey: string };
}

export interface OperatorRestartSupport {
  readonly supported: boolean;
  readonly reason?: string;
}

export type OperatorRestartResponse =
  | { readonly kind: "accepted"; readonly operationId: string; readonly pid: number }
  | { readonly kind: "in_progress"; readonly operationId: string }
  | { readonly kind: "refused"; readonly reason: string };

export interface OperatorInfo {
  readonly build?: BuildIdentity;
  readonly startedAt?: string;
  /** Always fail closed on older or malformed producers. */
  readonly restart: OperatorRestartSupport;
  readonly uploadStreams?: true;
  readonly browserIntent?: { readonly instance: string; readonly sourceId: string };
  /** The agent accepts v2 (Use Computer) dispatches; `configured` reports tools.computerUse only, never readiness. */
  readonly computerUse?: { readonly configured: boolean };
  /** The agent accepts agent-started access (isolated browser, desktop) on positive web dispatches. */
  readonly agentEntry?: { readonly version: 1 };
  readonly chromeEntry?: { readonly version: 1 };
  readonly browserReadiness?: { readonly instance: string; readonly sourceId: string };
  readonly supportsCapabilitySetup?: true;
  readonly supportsCapabilityActions?: true;
  readonly agentSettingsVersion?: 1;
  readonly agentSettingsV2Groups?: readonly SettingsV2Group[];
  readonly runtimePlatform?: "darwin" | "linux";
  readonly supportsCredentialSetup?: true;
  readonly schema: number;
  readonly pid?: number;
  readonly label?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly models?: readonly string[];
  readonly modelOptions?: Readonly<Record<string, WebModelOption>>;
  /** Providers this agent supports, for the catalog selector. Bounded. */
  readonly providers?: readonly WebAgentProvider[];
  /** Live registry snapshot. Absent when the producer predates skill discovery. */
  readonly skills?: OperatorSkillRegistry;
  readonly supportsAttachments: boolean;
  readonly supportsHistoryAppend: boolean;
  readonly supportsManualCompaction?: true;
  readonly supportsCompactionProgress?: true;
  readonly supportsCompactionPreview?: true;
  readonly compactionPreviewInstance?: string;
  readonly contextFork?: { readonly version: 1; readonly maxTextBytes: number };
  readonly contextImport?: {
    readonly version: typeof AGENT_CONTEXT_IMPORT_VERSION;
    readonly maxTextBytes: number;
  };
  readonly supportsAskUser: boolean;
  readonly supportsAskById?: boolean;
  readonly supportsLiveInput: boolean;
  readonly supportsProcessJobWakeAdmission?: true;
  readonly supportsLiveInputTargeting?: true;
  readonly supportsToolEnvironment?: boolean;
  readonly replyAttachments?: { readonly version: 1; readonly maxBytes: number };
  readonly mcpApps?: {
    readonly bridgeVersion: 1;
    readonly versions: readonly (typeof MCP_APP_SUPPORTED_VERSIONS)[number][];
    readonly mimeTypes: readonly ["text/html;profile=mcp-app"];
  };
  readonly cron?: { readonly read: true; readonly actions: boolean };
  readonly supportsJobs?: boolean;
  readonly supportsProviderAuth?: true;
  readonly supportsProviderUsage?: true;
  readonly supportsProviderUsageRefresh?: true;
  readonly supportsProviderUsageHistory?: true;
  readonly supportsProviderUsageHistoryClear?: true;
  readonly supportsProviderAuthChecks?: true;
}

export type OperatorLiveInputResult =
  | AgentLiveInputSettlement
  | { readonly status: "unavailable"; readonly reason: AgentLiveInputUnavailableReason };

export interface OperatorLiveInputInput {
  readonly conversationId: string;
  readonly id: string;
  readonly text: string;
  readonly ownerText?: string;
  readonly receivedAt: string;
  readonly deliveryKey?: string;
  readonly processJobWakeAttempt?: string;
  readonly targetTurnId?: string;
  readonly targetRunId?: string;
  readonly signal?: AbortSignal;
}

export interface OperatorTurnInput {
  readonly upload?: { readonly grant: string; readonly instance: string };
  readonly browserIntent?: BrowserIntent;
  /** Agent-started access; travels on the same positive path, outside metadata. */
  readonly agentEntry?: AgentEntryIntent;
  readonly conversationId: string;
  readonly text: string;
  readonly attachments: readonly AgentAttachment[];
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly processJobWakeDeliveryKey?: string;
  readonly processJobWakeAttempt?: string;
  readonly client?: "web" | "acp";
  readonly toolEnvironment?: AgentToolEnvironment;
  readonly signal: AbortSignal;
  readonly onFrame: (frame: AgentStreamWireFrame) => void | Promise<void>;
  readonly onAdmitted?: () => void;
}

export interface OperatorTurnResult {
  readonly finalText?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly parts?: readonly AgentReplyPart[];
}

export interface OperatorClientOptions extends OperatorConnection {
  readonly fetchImpl?: typeof fetch;
}

/* Only the agent's explicit error frame carries this type. Transport failures
 * and an incomplete stream must remain distinguishable from provider errors. */
export class OperatorTurnFrameError extends WebConsoleError {}

type SettingsV2Scope = SettingsV2ReadOptions & { readonly folders?: boolean };
export type SettingsV2Call =
  | ["read", SettingsV2Group, SettingsV2Scope?]
  | ["preview", SettingsV2PreviewInput, SettingsV2Scope?]
  | ["save", SettingsV2SaveInput, SettingsV2Scope?];
export type AgentSettingsCall = [operation: "read"] | [operation: "preview", input: AgentSettingsPreviewInput] | [operation: "save", input: AgentSettingsSaveInput];

export class OperatorClient {
  private readonly baseUrl: string;
  private readonly apiKey: string | undefined;
  private readonly processJobsBearer: string | undefined;
  private readonly compactionPreviewBearer: string | undefined;
  private readonly compactionPreviewProof: OperatorConnection["compactionPreviewProof"];
  private readonly fetchImpl: typeof fetch;
  private readonly turnFetchImpl: typeof fetch;
  private readonly liveInputFetchImpl: typeof fetch;

  constructor(options: OperatorClientOptions) {
    if (!isTrustedOperatorBaseUrl(options.baseUrl)) {
      throw new WebConsoleError("untrusted_operator_url", "Refusing to connect to a non-loopback operator endpoint.", 400);
    }
    this.baseUrl = options.baseUrl.replace(/\/+$/u, "");
    this.apiKey = options.apiKey;
    this.processJobsBearer = options.processJobsBearer;
    this.compactionPreviewBearer = options.compactionPreviewBearer;
    this.compactionPreviewProof = options.compactionPreviewProof;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.turnFetchImpl = options.fetchImpl ?? fetchLongLivedTurn;
    // The agent settles this response only when the run consumes the steer.
    // A blocking tool may hold headers longer than Undici's parser default.
    this.liveInputFetchImpl = options.fetchImpl ?? fetchLongLivedHostWake;
  }

  async info(signal?: AbortSignal): Promise<OperatorInfo> {
    const response = await this.request(`${this.baseUrl}/v1/info`, {
      headers: this.headers(false),
      ...(signal === undefined ? {} : { signal }),
    });
    let raw: unknown;
    try {
      raw = JSON.parse(await readBoundedBody(response, MAX_INFO_BODY_BYTES, "operator_info_too_large")) as unknown;
    } catch (error) {
      if (error instanceof WebConsoleError) throw error;
      throw new WebConsoleError("invalid_operator_info", "The agent returned invalid operator metadata JSON.", 502);
    }
    const body = record(raw);
    if (body === undefined || typeof body.schema !== "number") {
      throw new WebConsoleError("invalid_operator_info", "The agent returned invalid operator metadata.", 502);
    }
    if (body.schema !== OPERATOR_WIRE_SCHEMA) {
      throw new WebConsoleError("unsupported_operator_schema", `Agent operator schema ${body.schema} is not supported.`, 502);
    }
    const build = parseBuildIdentity(body.build);
    const startedAt = typeof body.startedAt === "string"
      && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(body.startedAt)
      ? body.startedAt
      : undefined;
    const models = stringArray(body.models);
    const modelOptions = parseModelOptions(body.modelOptions);
    const providers = parseProviders(body.providers);
    const skills = parseSkillRegistry(body.skills);
    const capabilities = record(body.capabilities);
    const cron = record(capabilities?.cron);
    const agentSettings = record(capabilities?.agentSettings);
    const claimV2 = record(capabilities?.agentSettingsV2);
    let settingsGroups: SettingsV2Group[] = [];
    if (claimV2?.version === 2) { try { settingsGroups = parseSettingsV2Groups(claimV2.groups); } catch { /* No partial claim. */ } }
    const replyAttachments = parseReplyAttachmentsCapability(capabilities?.replyAttachments);
    const mcpApps = parseMcpAppsCapability(capabilities?.mcpApps);
    const contextImport = parseContextSeedCapability(capabilities?.contextImport);
    const contextFork = parseContextSeedCapability(capabilities?.contextFork);
    const preview = record(capabilities?.compactionPreview);
    const browser = record(capabilities?.browserReadiness);
    const uploads = record(capabilities?.uploadStreams);
    const intent = record(capabilities?.browserIntent);
    const computer = record(capabilities?.computerUse);
    const entry = record(capabilities?.agentEntry);
    const chrome = record(capabilities?.chromeEntry);
    return {
      schema: body.schema,
      ...(build === undefined ? {} : { build }),
      ...(startedAt === undefined ? {} : { startedAt }),
      ...(Number.isSafeInteger(body.pid) && (body.pid as number) > 0 ? { pid: body.pid as number } : {}),
      restart: !Number.isSafeInteger(body.pid) || (body.pid as number) <= 0
        ? { supported: false, reason: "Agent restart needs a verified process identity." }
        : parseRestartSupport(capabilities?.restart),
      ...(typeof body.label === "string" ? { label: body.label } : {}),
      ...(typeof body.model === "string" ? { model: body.model } : {}),
      ...(typeof body.effort === "string" ? { effort: body.effort } : {}),
      ...(models === undefined ? {} : { models }),
      ...(modelOptions === undefined ? {} : { modelOptions }),
      ...(providers === undefined ? {} : { providers }),
      ...(skills === undefined ? {} : { skills }),
      supportsAttachments: capabilities?.attachments === true,
      supportsHistoryAppend: capabilities?.historyAppend === true,
      ...(record(capabilities?.manualCompaction)?.version === 1 ? { supportsManualCompaction: true,
        ...(record(capabilities?.manualCompaction)?.progress === 1 ? { supportsCompactionProgress: true } : {}) } : {}),
      ...(preview?.version === 1 ? { supportsCompactionPreview: true,
        ...(isCompactionOperationId(preview.instance) ? { compactionPreviewInstance: preview.instance } : {}) } : {}),
      ...(contextImport === undefined ? {} : { contextImport }),
      ...(contextFork === undefined ? {} : { contextFork }),
      supportsAskUser: capabilities?.askUser === true,
      ...(capabilities?.askById === true ? { supportsAskById: true } : {}),
      supportsLiveInput: capabilities?.liveInput === true,
      ...(record(capabilities?.processJobWakeAdmission)?.version === 1 ? { supportsProcessJobWakeAdmission: true } : {}),
      ...(record(capabilities?.liveInputTargeting)?.version === 1 ? { supportsLiveInputTargeting: true } : {}),
      ...(capabilities?.toolEnvironment === true ? { supportsToolEnvironment: true } : {}),
      ...(replyAttachments === undefined ? {} : { replyAttachments }),
      ...(mcpApps === undefined ? {} : { mcpApps }),
      ...(cron?.read === true ? { cron: { read: true, actions: cron.actions === true } } : {}),
      ...(record(capabilities?.credentialSetup)?.version === 1 && record(capabilities?.credentialSetup)?.save === true ? { supportsCredentialSetup: true as const } : {}),
      ...(capabilities?.jobs === true ? { supportsJobs: true } : {}),
      ...(body.runtimePlatform === "darwin" || body.runtimePlatform === "linux" ? { runtimePlatform: body.runtimePlatform } : {}),
      ...(settingsGroups.length ? { agentSettingsV2Groups: settingsGroups } : {}),
      ...(agentSettings?.version === 1 && agentSettings.preview === true && agentSettings.save === true && agentSettings.undo === true ? { agentSettingsVersion: 1 as const } : {}),
      ...(record(capabilities?.capabilityActions)?.version === 1 && record(capabilities?.capabilityActions)?.preview === true && record(capabilities?.capabilityActions)?.save === true ? { supportsCapabilityActions: true as const } : {}),
      ...(intent?.version === 1 && !/[?#]/u.test(this.baseUrl) && Object.keys(intent).length === 3 && typeof intent.instance === "string"
        && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(intent.instance)
        && typeof intent.sourceId === "string" && intent.sourceId.length > 0 && intent.sourceId.length <= 512
        ? { browserIntent: { instance: intent.instance, sourceId: intent.sourceId },
          ...(uploads?.version === 1 && Object.keys(uploads).length === 1 ? { uploadStreams: true as const } : {}),
          ...(computer?.version === 1 && Object.keys(computer).length === 2 && typeof computer.configured === "boolean"
            ? { computerUse: { configured: computer.configured } } : {}),
          ...(entry?.version === 1 && Object.keys(entry).length === 1 ? {
            agentEntry: { version: 1 as const },
            ...(chrome?.version === 1 && Object.keys(chrome).length === 1 ? { chromeEntry: { version: 1 as const } } : {}),
          } : {}) } : {}),
      ...(browser?.version === 1 && typeof browser.instance === "string"
        && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(browser.instance)
        && typeof browser.sourceId === "string" && browser.sourceId.length > 0 && browser.sourceId.length <= 512
        ? { browserReadiness: { instance: browser.instance, sourceId: browser.sourceId } } : {}),
      ...(record(capabilities?.capabilitySetup)?.version === 1
        && record(capabilities?.capabilitySetup)?.read === true ? { supportsCapabilitySetup: true as const } : {}),
      ...(record(capabilities?.providerUsage)?.version === 1 ? {
        supportsProviderUsage: true,
        ...(record(capabilities?.providerUsage)?.refresh === true ? { supportsProviderUsageRefresh: true } : {}),
        ...(record(record(capabilities?.providerUsage)?.history)?.version === 1 ? {
          supportsProviderUsageHistory: true,
          ...(record(record(capabilities?.providerUsage)?.history)?.clear === true ? { supportsProviderUsageHistoryClear: true } : {}),
        } : {}),
      } : {}),
      ...(record(capabilities?.providerAuth)?.version === 1 ? { supportsProviderAuth: true } : {}),
      ...(record(record(capabilities?.providerAuth)?.checks)?.version === 1
        ? { supportsProviderAuthChecks: true }
        : {}),
    };
  }

  /** Send only to the discovered operator connection; no agent-supplied target. */
  async restart(signal?: AbortSignal): Promise<OperatorRestartResponse> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/v1/restart`, {
        method: "POST", redirect: "error", headers: this.headers(true), body: "{}",
        ...(signal === undefined ? {} : { signal }),
      });
    } catch {
      // Request may have reached the worker and committed despite transport loss.
      throw new WebConsoleError("restart_unconfirmed", "The restart request could not be confirmed.", 502);
    }
    let body: Record<string, unknown> | undefined;
    try {
      body = record(JSON.parse(await readBoundedBody(response, 4096, "restart_unconfirmed")) as unknown);
    } catch {
      throw new WebConsoleError("restart_unconfirmed", "The restart response could not be confirmed.", 502);
    }
    const operation = record(body?.operation);
    const operationId = operation?.id;
    const process = record(body?.process);
    if (response.status === 202 && typeof operationId === "string" && operationId.length > 0
      && Buffer.byteLength(operationId, "utf8") <= 128
      && Number.isSafeInteger(process?.pid) && (process?.pid as number) > 0
      && typeof process?.startedAt === "string" && Number.isFinite(Date.parse(process.startedAt))) {
      return { kind: "accepted", operationId, pid: process.pid as number };
    }
    const error = record(body?.error);
    if (response.status === 409 && error?.code === "restart_in_progress") {
      if (typeof operationId === "string" && operationId.length > 0 && Buffer.byteLength(operationId, "utf8") <= 128) {
        return { kind: "in_progress", operationId };
      }
      throw new WebConsoleError("restart_unconfirmed", "The in-progress restart ID was not confirmed.", 502);
    }
    if ([400, 401, 403].includes(response.status)
      || (response.status === 409 && error?.code === "restart_unsupported")) {
      return { kind: "refused", reason: boundedRestartReason(error?.message) };
    }
    throw new WebConsoleError("restart_unconfirmed", "The restart response could not be confirmed.", 502);
  }

  async credentials(operation: "read" | "save" | "retry", input?: CredentialSaveRequest | CredentialRequest, listeners = false) {
    try {
      const errors = new Map([["credential_invalid", 400], ["credential_conflict", 409], ["credential_unavailable", 409], ["credential_outcome_unknown", 503]]);
      const response = await this.request(`${this.baseUrl}/v1/credentials${operation === "read" ? "" : `/${operation}`}`, {
        method: operation === "read" ? "GET" : "POST", headers: { ...this.headers(operation !== "read"), ...(operation === "read" ? { "X-Mono-Agent-Credential-Inventory": "extended" } : {}), ...(listeners ? { [CREDENTIAL_LISTENERS_HEADER]: "1" } : {}) },
        ...(input === undefined ? {} : { body: JSON.stringify(input) }), signal: AbortSignal.timeout(35_000),
      }, errors);
      const value: unknown = JSON.parse(await readBoundedBody(response, 16 * 1024, "credential_outcome_unknown"));
      return operation === "read" ? parseCredentialSnapshot(value) : parseCredentialSaved(value);
    } catch (error) {
      const code = error instanceof WebConsoleError && ["credential_invalid", "credential_conflict", "credential_unavailable"].includes(error.code) ? error.code : "credential_outcome_unknown";
      throw new WebConsoleError(code, "Credential operation could not be confirmed. Refresh status; never automatically replay a save.", code === "credential_invalid" ? 400 : code === "credential_outcome_unknown" ? 502 : 409);
    }
  }

  /** Each operation takes only its own input, so a mismatched call cannot compile. */
  async agentSettings(...args: AgentSettingsCall) {
    const [operation, input] = args;
    const codes = new Map(Object.entries(AGENT_SETTINGS_ERRORS).map(([code, [status]]) => [code, status]));
    try {
      const response = await this.request(`${this.baseUrl}/v1/agent-settings${operation === "read" ? "" : `/${operation}`}`, {
        method: operation === "read" ? "GET" : "POST", headers: this.headers(operation !== "read"),
        ...(input === undefined ? {} : { body: JSON.stringify(input) }), signal: AbortSignal.timeout(35_000),
      }, codes);
      const raw: unknown = JSON.parse(await readBoundedBody(response, AGENT_SETTINGS_RESPONSE_BYTES, "operator_agent_settings_too_large"));
      return operation === "read" ? parseAgentSettingsSnapshot(raw) : operation === "preview" ? parseAgentSettingsPreview(raw) : parseAgentSettingsSaved(raw);
    } catch (error) {
      // Only a documented operator refusal is definitive after a save has been dispatched.
      const code: AgentSettingsErrorCode = error instanceof WebConsoleError
        && codes.get(error.code) === error.status
        && (operation !== "save" || ["agent_settings_conflict", "agent_settings_expired", "agent_settings_blocked", "agent_settings_unsupported", "agent_settings_invalid"].includes(error.code))
        ? error.code as AgentSettingsErrorCode : operation === "save" ? "agent_settings_outcome_unknown" : "agent_settings_unavailable";
      const [status, message] = AGENT_SETTINGS_ERRORS[code];
      throw new WebConsoleError(code, message, status);
    }
  }

  async settingsV2(...[operation, input, scope = {}]: SettingsV2Call) {
    const codes = new Map(Object.entries(AGENT_SETTINGS_ERRORS).map(([code, [status]]) => [code, status]));
    try {
      const read = operation === "read";
      const response = await this.request(`${this.baseUrl}/v2/agent-settings/${read ? input : operation}`, {
        method: read ? "GET" : "POST", headers: {
          ...this.headers(!read),
          ...(scope.subagents ? { [SETTINGS_V2_SUBAGENTS_HEADER]: SETTINGS_V2_SUBAGENTS_HEADER_VALUE } : {}),
          ...(operation !== "save" ? {
            [SETTINGS_V2_TELEGRAM_WATCHDOG_HEADER]: "1",
            [SETTINGS_V2_CRON_HEADER]: SETTINGS_V2_CRON_HEADER_VALUE,
            [SETTINGS_V2_ENDPOINTS_HEADER]: SETTINGS_V2_ENDPOINTS_HEADER_VALUE,
            ...(scope.folders ? { [SETTINGS_V2_TRIGGER_FOLDERS_HEADER]: "1" } : {}),
            ...(scope.helpers ? { [SETTINGS_V2_HELPERS_HEADER]: SETTINGS_V2_HELPERS_HEADER_VALUE } : {}),
          } : {}),
        }, signal: AbortSignal.timeout(35_000),
        ...(read ? {} : { body: JSON.stringify(input) }),
      }, codes);
      let body: string;
      try { body = await readBoundedBody(response, SETTINGS_V2_RESPONSE_BYTES, "operator_agent_settings_too_large"); }
      catch (error) {
        if (error instanceof WebConsoleError && error.code === "operator_agent_settings_too_large") throw new WebConsoleError("agent_settings_response_too_large", AGENT_SETTINGS_ERRORS.agent_settings_response_too_large[1], 413);
        throw error;
      }
      const value: unknown = JSON.parse(body);
      if (read) {
        const snapshot = parseSettingsV2Snapshot(value);
        if (snapshot.subagents && !scope.subagents) throw new Error("Unnegotiated delegation capability");
        return snapshot;
      }
      return operation === "preview" ? parseSettingsV2Preview(value) : parseSettingsV2Saved(value);
    } catch (error) {
      if (error instanceof WebConsoleError && codes.get(error.code) === error.status
        && (operation !== "save" || ["agent_settings_conflict", "agent_settings_expired", "agent_settings_automations_changed", "agent_settings_blocked", "agent_settings_unsupported", "agent_settings_invalid"].includes(error.code))) throw error;
      const code = operation === "save" ? "agent_settings_outcome_unknown" : "agent_settings_unavailable";
      throw new WebConsoleError(code, AGENT_SETTINGS_ERRORS[code][1], AGENT_SETTINGS_ERRORS[code][0]);
    }
  }

  /** The operator's explicit refresh: the agent lists its own models over protected ACP. */
  async antigravityModelsV2(input: SettingsV2AntigravityModelsInput) {
    const codes = new Map(Object.entries(AGENT_SETTINGS_ERRORS).map(([code, [status]]) => [code, status]));
    try {
      const response = await this.request(`${this.baseUrl}/v2/agent-settings/antigravity-models`, {
        method: "POST", headers: { ...this.headers(true), [SETTINGS_V2_SUBAGENTS_HEADER]: SETTINGS_V2_SUBAGENTS_HEADER_VALUE },
        body: JSON.stringify(input), signal: AbortSignal.timeout(30_000),
      }, codes);
      return parseSettingsV2AntigravityModels(JSON.parse(await readBoundedBody(response, SETTINGS_V2_RESPONSE_BYTES, "operator_agent_settings_too_large")));
    } catch (error) {
      if (error instanceof WebConsoleError && codes.get(error.code) === error.status) throw error;
      throw new WebConsoleError("agent_settings_unavailable", AGENT_SETTINGS_ERRORS.agent_settings_unavailable[1], AGENT_SETTINGS_ERRORS.agent_settings_unavailable[0]);
    }
  }

  async saveAndRestartV2(input: SettingsV2RestartInput, subagents = false) {
    const codes = new Map(Object.entries(AGENT_SETTINGS_ERRORS).map(([code, [status]]) => [code, status]));
    const response = await this.request(`${this.baseUrl}/v2/agent-settings/save-and-restart`, {
      method: "POST", headers: { ...this.headers(true), ...(subagents ? { [SETTINGS_V2_SUBAGENTS_HEADER]: SETTINGS_V2_SUBAGENTS_HEADER_VALUE } : {}) },
      body: JSON.stringify(input), signal: AbortSignal.timeout(40_000),
    }, codes);
    return parseSettingsV2RestartResult(JSON.parse(await readBoundedBody(response, SETTINGS_V2_RESPONSE_BYTES, "operator_agent_settings_too_large")));
  }

  async supportsManagedSettingsRestart(version: 1 | 2 = 1): Promise<boolean> {
    try {
      const response = await this.request(`${this.baseUrl}/v${version}/agent-settings/save-and-restart`, { headers: this.headers(false), signal: AbortSignal.timeout(1_000) });
      const raw = JSON.parse(await readBoundedBody(response, 4096, "operator_agent_settings_too_large")) as { version?: unknown; saveAndRestart?: unknown };
      return Object.keys(raw).length === 2 && raw.version === version && raw.saveAndRestart === true;
    } catch { return false; }
  }

  async saveAndRestart(input: AgentSettingsSaveAndRestartInput) {
    const codes = new Map(Object.entries(AGENT_SETTINGS_ERRORS).map(([code, [status]]) => [code, status]));
    const response = await this.request(`${this.baseUrl}/v1/agent-settings/save-and-restart`, {
      method: "POST", headers: this.headers(true), body: JSON.stringify(input), signal: AbortSignal.timeout(40_000),
    }, codes);
    return parseAgentSettingsSaveAndRestartResult(JSON.parse(await readBoundedBody(response, AGENT_SETTINGS_RESPONSE_BYTES, "operator_agent_settings_too_large")));
  }

  async capabilityActions(...args: [operation: "read"] | [operation: "preview", input: CapabilityActionInput] | [operation: "save", input: CapabilityActionSaveInput]) {
    const [operation, input] = args;
    const failures: Readonly<Record<string, { readonly status: number; readonly message: string }>> = {
      capability_action_conflict: { status: 409, message: "Settings or process changed; refresh and review a new preview." },
      capability_action_unavailable: { status: 409, message: "This action is unavailable; use manual setup guidance." },
      capability_action_invalid: { status: 409, message: "The configuration this would write is no longer valid. Run mono-agent validate in the owner terminal." },
      capability_action_failed: { status: 503, message: "Settings could not be confirmed; inspect them before retrying." },
      capability_actions_unsupported: { status: 501, message: "Update the agent to enable features from the console." },
    };
    try {
      const response = await this.request(`${this.baseUrl}/v1/capability-actions${operation === "read" ? "" : `/${operation}`}`, {
        method: operation === "read" ? "GET" : "POST", headers: this.headers(operation !== "read"),
        ...(input === undefined ? {} : { body: JSON.stringify(input) }), signal: AbortSignal.timeout(35_000),
      }, new Map(Object.entries(failures).map(([code, failure]) => [code, failure.status])));
      const value: unknown = JSON.parse(await readBoundedBody(response, MAX_CAPABILITY_ACTION_BYTES, "operator_capability_actions_too_large"));
      return operation === "read" ? parseCapabilityActionsSnapshot(value) : operation === "preview" ? parseCapabilityActionPreview(value) : parseCapabilityActionSaved(value);
    } catch (error) {
      const known = error instanceof WebConsoleError ? failures[error.code] : undefined;
      if (known !== undefined && error instanceof WebConsoleError && known.status === error.status) throw new WebConsoleError(error.code, known.message, known.status);
      throw new WebConsoleError("capability_action_failed", "Capability action outcome could not be confirmed; refresh and inspect settings before retrying.", 502);
    }
  }

  async browserReadiness(instance: string, signal: AbortSignal) {
    const response = await this.request(`${this.baseUrl}/v1/browser/check`, {
      method: "POST", body: "{}", signal, headers: { ...this.headers(true), "X-Mono-Browser-Instance": instance },
    });
    const body = await readBoundedBody(response, 4096, "invalid_browser_readiness");
    if (response.status !== 200 || response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") throw new Error();
    return parseBrowserReadiness(JSON.parse(body));
  }

  async capabilitySetup(signal?: AbortSignal): Promise<CapabilitySetupSnapshot> {
    const response = await this.request(`${this.baseUrl}/v1/capabilities`, {
      headers: this.headers(false), ...(signal === undefined ? {} : { signal }),
    }, PRESERVED_CAPABILITY_ERRORS);
    try {
      return parseCapabilitySetupSnapshot(JSON.parse(await readBoundedBody(response, MAX_CAPABILITY_SETUP_BYTES, "operator_capabilities_too_large")));
    } catch (error) {
      if (error instanceof WebConsoleError || signal?.aborted
        || (error instanceof Error && ["AbortError", "TimeoutError"].includes(error.name))) throw error;
      throw new WebConsoleError("operator_capabilities_invalid", "The agent returned an invalid capability report.", 502);
    }
  }

  async memoryRecall(input: { readonly query: string; readonly limit?: number }, signal: AbortSignal): Promise<string> {
    return await this.memoryText("recall", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input), signal,
    });
  }

  async memoryContext(signal: AbortSignal): Promise<string> {
    return await this.memoryText("context", { signal });
  }

  /** Memory is keyless, including on clients that carry unrelated owner credentials. */
  private async memoryText(endpoint: "recall" | "context", init: RequestInit): Promise<string> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/v1/memory/${endpoint}`, { ...init, redirect: "error" });
    } catch (error) {
      if (init.signal?.aborted) throw error;
      throw new WebConsoleError("agent_unreachable", "The mono-agent operator is unreachable.", 502);
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 404 || response.status === 501) {
        throw new WebConsoleError("operator_memory_unsupported",
          "The running mono-agent does not expose memory. Check that MemoryRecall is enabled and the agent is up to date.", response.status);
      }
      throw new WebConsoleError("operator_memory_unavailable", `The mono-agent memory request failed (HTTP ${response.status}).`, response.status);
    }
    const body = record(JSON.parse(await readBoundedBody(response, 1024 * 1024, "operator_memory_too_large")));
    if (typeof body?.text !== "string") {
      throw new WebConsoleError("operator_memory_invalid", "The mono-agent returned an invalid memory response.", 502);
    }
    return body.text;
  }

  async providerUsage(provider?: ProviderUsageId, signal?: AbortSignal): Promise<ProviderUsageSnapshot> {
    const response = await this.request(`${this.baseUrl}/v1/provider-usage${provider === undefined ? "" : `?provider=${encodeURIComponent(provider)}`}`, {
      headers: this.headers(false), ...(signal === undefined ? {} : { signal }),
    });
    return parseProviderUsageSnapshot(JSON.parse(await readBoundedBody(response, 128 * 1024, "operator_provider_usage_too_large")));
  }

  async refreshProviderUsage(provider?: ProviderUsageId, signal?: AbortSignal): Promise<ProviderUsageSnapshot> {
    const response = await this.request(`${this.baseUrl}/v1/provider-usage/refresh${provider === undefined ? "" : `?provider=${encodeURIComponent(provider)}`}`, {
      method: "POST", headers: this.headers(true), body: "{}", ...(signal === undefined ? {} : { signal }),
    });
    return parseProviderUsageSnapshot(JSON.parse(await readBoundedBody(response, 128 * 1024, "operator_provider_usage_too_large")));
  }

  async providerUsageHistory(query: ProviderUsageHistoryQuery, signal?: AbortSignal): Promise<ProviderUsageHistory> {
    const search = new URLSearchParams(Object.entries(query));
    const response = await this.request(`${this.baseUrl}/v1/provider-usage/history?${search}`, {
      headers: this.headers(false), ...(signal === undefined ? {} : { signal }),
    });
    const body = await readBoundedBody(response, 2 * 1024 * 1024, "operator_provider_usage_history_too_large");
    try { return parseProviderUsageHistory(JSON.parse(body)); }
    catch { throw new WebConsoleError("operator_provider_usage_history_invalid", "Invalid quota history response.", 502); }
  }

  async clearProviderUsageHistory(provider?: ProviderUsageId, signal?: AbortSignal): Promise<void> {
    const response = await this.request(`${this.baseUrl}/v1/provider-usage/history${provider === undefined ? "" : `?provider=${encodeURIComponent(provider)}`}`, {
      method: "DELETE", headers: this.headers(true), body: "{}", ...(signal === undefined ? {} : { signal }),
    });
    const body = await readBoundedBody(response, 1024, "operator_provider_usage_history_too_large");
    let value: unknown;
    try { value = JSON.parse(body); }
    catch { throw new WebConsoleError("operator_provider_usage_history_invalid", "Invalid history clear response.", 502); }
    if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length) throw new WebConsoleError("operator_provider_usage_history_invalid", "Invalid history clear response.", 502);
  }

  async providerAuthStatus(signal?: AbortSignal): Promise<ProviderAuthStatusSnapshot> {
    const response = await this.request(`${this.baseUrl}/v1/provider-auth`, {
      headers: this.headers(false),
      ...(signal === undefined ? {} : { signal }),
    }, PRESERVED_PROVIDER_AUTH_ERRORS);
    return parseProviderAuthStatusSnapshot(
      JSON.parse(await readBoundedBody(response, MAX_INFO_BODY_BYTES, "operator_provider_auth_too_large")),
    );
  }

  async startProviderAuth(
    input: ProviderAuthSessionStartInput,
    signal?: AbortSignal,
  ): Promise<ProviderAuthSessionSnapshot> {
    const response = await this.request(`${this.baseUrl}/v1/provider-auth/sessions`, {
      method: "POST",
      headers: this.headers(true),
      ...(signal === undefined ? {} : { signal }),
      body: JSON.stringify(input),
    }, PRESERVED_PROVIDER_AUTH_ERRORS);
    return parseProviderAuthSessionSnapshot(
      JSON.parse(await readBoundedBody(response, MAX_INFO_BODY_BYTES, "operator_provider_auth_too_large")),
    );
  }

  async providerAuthSession(sessionId: string, signal?: AbortSignal): Promise<ProviderAuthSessionSnapshot> {
    const response = await this.request(`${this.baseUrl}/v1/provider-auth/sessions/${encodeURIComponent(sessionId)}`, {
      headers: this.headers(false),
      ...(signal === undefined ? {} : { signal }),
    }, PRESERVED_PROVIDER_AUTH_ERRORS);
    return parseProviderAuthSessionSnapshot(
      JSON.parse(await readBoundedBody(response, MAX_INFO_BODY_BYTES, "operator_provider_auth_too_large")),
    );
  }

  async submitProviderAuth(
    sessionId: string,
    input: ProviderAuthSessionInput,
    signal?: AbortSignal,
  ): Promise<ProviderAuthSessionSnapshot> {
    const response = await this.request(`${this.baseUrl}/v1/provider-auth/sessions/${encodeURIComponent(sessionId)}/input`, {
      method: "POST",
      headers: this.headers(true),
      ...(signal === undefined ? {} : { signal }),
      body: JSON.stringify(input),
    }, PRESERVED_PROVIDER_AUTH_ERRORS);
    return parseProviderAuthSessionSnapshot(
      JSON.parse(await readBoundedBody(response, MAX_INFO_BODY_BYTES, "operator_provider_auth_too_large")),
    );
  }

  async cancelProviderAuth(sessionId: string, signal?: AbortSignal): Promise<void> {
    const response = await this.request(`${this.baseUrl}/v1/provider-auth/sessions/${encodeURIComponent(sessionId)}`, {
      method: "DELETE",
      headers: this.headers(false),
      ...(signal === undefined ? {} : { signal }),
    }, PRESERVED_PROVIDER_AUTH_ERRORS);
    await response.body?.cancel().catch(() => undefined);
  }

  async startProviderAuthCheck(
    input: ProviderAuthCheckStartInput,
    signal?: AbortSignal,
  ): Promise<ProviderAuthCheckSessionSnapshot> {
    const response = await this.request(`${this.baseUrl}/v1/provider-auth/checks`, {
      method: "POST",
      headers: this.headers(true),
      ...(signal === undefined ? {} : { signal }),
      body: JSON.stringify(input),
    }, PRESERVED_PROVIDER_AUTH_ERRORS);
    return parseProviderAuthCheckSessionSnapshot(
      JSON.parse(await readBoundedBody(response, MAX_INFO_BODY_BYTES, "operator_provider_auth_too_large")),
    );
  }

  async providerAuthCheck(checkId: string, signal?: AbortSignal): Promise<ProviderAuthCheckSessionSnapshot> {
    const response = await this.request(`${this.baseUrl}/v1/provider-auth/checks/${encodeURIComponent(checkId)}`, {
      headers: this.headers(false),
      ...(signal === undefined ? {} : { signal }),
    }, PRESERVED_PROVIDER_AUTH_ERRORS);
    return parseProviderAuthCheckSessionSnapshot(
      JSON.parse(await readBoundedBody(response, MAX_INFO_BODY_BYTES, "operator_provider_auth_too_large")),
    );
  }

  async cancelProviderAuthCheck(checkId: string, signal?: AbortSignal): Promise<void> {
    const response = await this.request(`${this.baseUrl}/v1/provider-auth/checks/${encodeURIComponent(checkId)}`, {
      method: "DELETE",
      headers: this.headers(false),
      ...(signal === undefined ? {} : { signal }),
    }, PRESERVED_PROVIDER_AUTH_ERRORS);
    await response.body?.cancel().catch(() => undefined);
  }

  async turn(input: OperatorTurnInput): Promise<OperatorTurnResult> {
    const intent = input.browserIntent;
    const entry = input.agentEntry;
    if (intent && entry && intent.instance !== entry.instance) throw new WebConsoleError("browser_binding_failed", "Browser dispatch does not match.", 409);
    const upload = input.upload;
    const instance = intent?.instance ?? entry?.instance;
    if (upload && (input.attachments.length || (instance && instance !== upload.instance))) throw new Error("Upload dispatch mismatch.");
    const response = await this.request(
      `${this.baseUrl}/v1/${upload ? "upload-turns" : instance ? "browser/turns" : "turns"}`,
      {
        method: "POST",
        headers: { ...this.headers(true), ...(upload ? { "X-Mono-Upload-Instance": upload.instance } : {}), ...(instance ? { "X-Mono-Browser-Instance": instance } : {}) },
        signal: input.signal,
        body: JSON.stringify({
          ...(upload ? { uploadGrant: upload.grant } : {}),
          conversationId: input.conversationId,
          text: input.text,
          client: input.client ?? "web",
          metadata: input.metadata,
          ...(intent ? { browserIntent: intent } : {}),
          ...(entry ? { agentEntry: entry } : {}),
          ...(input.processJobWakeAttempt === undefined ? {} : { processJobWakeAttempt: input.processJobWakeAttempt }),
          ...(input.processJobWakeDeliveryKey === undefined
            ? {}
            : { processJobWakeDeliveryKey: input.processJobWakeDeliveryKey }),
          ...(input.toolEnvironment === undefined ? {} : { toolEnvironment: input.toolEnvironment }),
          ...(input.attachments.length === 0 ? {} : { attachments: input.attachments }),
        }),
      },
      undefined,
      this.turnFetchImpl,
    );
    if (!response.headers.get("content-type")?.toLowerCase().includes("application/x-ndjson")) {
      await response.body?.cancel().catch(() => undefined);
      throw new WebConsoleError("invalid_operator_content_type", "The agent turn endpoint did not return NDJSON.", 502);
    }
    if (response.body === null) {
      throw new WebConsoleError("empty_operator_stream", "The agent returned an empty response stream.", 502);
    }
    if (!intent) input.onAdmitted?.();
    try {
      for await (const frame of readOperatorStreamFrames(response.body, MAX_NDJSON_FRAME_BYTES)) {
        if ((intent && JSON.stringify(frame).includes(intent.dispatchId)) || (upload && JSON.stringify(frame).includes(upload.grant))) {
          throw new WebConsoleError("invalid_operator_frame", "The agent returned an invalid browser frame.", 502);
        }
        if (frame.kind === "finish") {
          const { text, ...result } = operatorResponseFromFinishFrame(frame);
          return { ...result, ...(text === undefined ? {} : { finalText: text }) };
        }
        if (frame.kind === "error") {
          const error = new OperatorTurnFrameError(
            frame.code ?? (frame.cancelled === true ? "cancelled" : "agent_error"),
            frame.message,
            frame.cancelled === true ? 409 : 502,
          ) as WebConsoleError & { cancelled?: boolean };
          error.cancelled = frame.cancelled === true;
          throw error;
        }
        await input.onFrame(frame);
      }
    } catch (error) {
      if (error instanceof OperatorStreamFrameTooLargeError) {
        throw new WebConsoleError("operator_frame_too_large", "Agent stream frame exceeded its size limit.", 502);
      }
      throw error;
    }
    throw new WebConsoleError("incomplete_operator_stream", "The agent stream ended without a terminal frame.", 502);
  }

  async cancel(conversationId: string): Promise<void> {
    await this.request(`${this.baseUrl}/v1/conversations/${encodeURIComponent(conversationId)}/cancel`, {
      method: "POST",
      headers: this.headers(false),
      signal: AbortSignal.timeout(CANCEL_TIMEOUT_MS),
    }).then(async (response) => {
      await response.body?.cancel().catch(() => undefined);
    });
  }

  async liveInput(input: OperatorLiveInputInput): Promise<OperatorLiveInputResult> {
    const response = await this.request(
      `${this.baseUrl}/v1/conversations/${encodeURIComponent(input.conversationId)}/live-input`,
      {
        method: "POST",
        headers: this.headers(true),
        ...(input.signal === undefined ? {} : { signal: input.signal }),
        body: JSON.stringify({
          id: input.id,
          text: input.text,
          ...(input.ownerText === undefined ? {} : { ownerText: input.ownerText }),
          receivedAt: input.receivedAt,
          ...(input.targetTurnId === undefined ? {} : { targetTurnId: input.targetTurnId }),
          ...(input.targetRunId === undefined ? {} : { targetRunId: input.targetRunId }),
          ...(input.deliveryKey === undefined ? {} : { deliveryKey: input.deliveryKey }),
          ...(input.processJobWakeAttempt === undefined ? {} : { processJobWakeAttempt: input.processJobWakeAttempt }),
        }),
      },
      undefined,
      this.liveInputFetchImpl,
    );
    const body = record(JSON.parse(await readBoundedBody(response, MAX_INFO_BODY_BYTES, "operator_live_input_too_large")));
    if (body === undefined || typeof body.status !== "string") {
      throw new WebConsoleError("invalid_operator_live_input", "The agent returned an invalid live-input response.", 502);
    }
    if (body.status === "applied" && typeof body.runId === "string") {
      return { status: "applied", runId: body.runId };
    }
    if (body.status === "discarded" && body.reason === "cancelled") {
      return { status: "discarded", reason: "cancelled" };
    }
    if (body.status === "uncertain" && body.reason === "delivery_uncertain") {
      return { status: "uncertain", reason: "delivery_uncertain" };
    }
    if (
      body.status === "requeue"
      && (body.reason === "unsupported" || body.reason === "closed" || body.reason === "failed")
    ) {
      return { status: "requeue", reason: body.reason };
    }
    if (
      body.status === "unavailable"
      && (body.reason === "inactive" || body.reason === "unsupported" || body.reason === "too_large" || body.reason === "full" || body.reason === "invalid")
    ) {
      return { status: "unavailable", reason: body.reason };
    }
    throw new WebConsoleError("invalid_operator_live_input", "The agent returned an invalid live-input settlement.", 502);
  }

  async compactConversation(conversationId: string, options?: { readonly model?: string; readonly context1M?: boolean },
    onProgress?: (progress: AgentCompactionProgress) => void): Promise<AgentManualCompactionResult> {
    const signal = AbortSignal.timeout(MANUAL_COMPACTION_TIMEOUT_MS);
    let raw: unknown;
    try {
      const response = await this.request(
        `${this.baseUrl}/v1/conversations/${encodeURIComponent(conversationId)}/compact`,
        {
          method: "POST",
          headers: { ...this.headers(true), ...(onProgress === undefined ? {} : { accept: COMPACTION_PROGRESS_MEDIA_TYPE }) },
          // The same model selection the next turn would declare; {} means the agent default.
          body: JSON.stringify(options ?? {}),
          signal,
        },
        PRESERVED_COMPACTION_ERRORS,
        this.liveInputFetchImpl,
      );
      raw = response.headers.get("content-type")?.split(";", 1)[0] === COMPACTION_PROGRESS_MEDIA_TYPE
        ? await readCompactionOutcome(response, onProgress)
        : JSON.parse(await readBoundedBody(response, 8192, "compaction_response_too_large")) as unknown;
    } catch (error) {
      if (signal.aborted || error instanceof TypeError || (error instanceof DOMException && ["TimeoutError", "AbortError"].includes(error.name))
        || (error instanceof WebConsoleError && error.code === "agent_unreachable")) throw lostCompactionOutcome();
      if (error instanceof WebConsoleError && PRESERVED_COMPACTION_ERRORS.has(error.code)) throw error;
      if (error instanceof WebConsoleError && (error.code === "agent_http_error" || error.code === "agent_unauthorized" || error.code === "compaction_outcome_unknown")) throw error;
      throw invalidCompactionResponse();
    }
    const body = record(raw);
    if (body === undefined || !["succeeded", "skipped", "failed"].includes(String(body.status))
      || body.trigger !== "manual" || typeof body.operationId !== "string"
      || body.operationId.length === 0 || body.operationId.length > 128
      || (body.tokensBefore !== undefined && (typeof body.tokensBefore !== "number" || !Number.isFinite(body.tokensBefore) || body.tokensBefore < 0))
      || (body.tokensAfter !== undefined && (typeof body.tokensAfter !== "number" || !Number.isFinite(body.tokensAfter) || body.tokensAfter < 0))) {
      throw new WebConsoleError("invalid_compaction_response", "The agent returned invalid compaction data.", 502);
    }
    if (body.accounting !== undefined && !isAgentCompactionAccounting(body.accounting)) throw new WebConsoleError("invalid_compaction_response", "Invalid compaction accounting.", 502);
    return {
      ...(isAgentCompactionAccounting(body.accounting) ? { accounting: body.accounting } : {}),
      status: body.status as AgentManualCompactionResult["status"], trigger: "manual", operationId: body.operationId,
      ...compactionMarkerDiagnostic({ status: body.status, reason: body.reason, httpStatus: body.httpStatus }),
      ...(typeof body.tokensBefore === "number" ? { tokensBefore: body.tokensBefore } : {}),
      ...(typeof body.tokensAfter === "number" ? { tokensAfter: body.tokensAfter } : {}),
      tokenCountsExact: body.tokenCountsExact === true,
      ...(body.status === "succeeded" && isCompactionOperationId(body.operationId) && body.previewSupported === true ? { previewSupported: true } : {}),
    };
  }

  async getCompactionPreview(conversationId: string, operationId: string): Promise<AgentCompactionPreview | undefined> {
    if (!isCompactionOperationId(operationId) || this.compactionPreviewBearer === undefined) return;
    const proof = this.compactionPreviewProof, challenge = proof ? randomUUID() : undefined;
    const response = await this.request(
      `${this.baseUrl}/v1/conversations/${encodeURIComponent(conversationId)}/compactions/${operationId}/preview`,
      { method: "GET", headers: { authorization: `Bearer ${this.compactionPreviewBearer}`, "cache-control": "no-store",
        ...(challenge === undefined ? {} : { [COMPACTION_PREVIEW_CHALLENGE_HEADER]: challenge }) }, signal: AbortSignal.timeout(5_000) },
    );
    const text = await readBoundedBody(response, 6 * MAX_COMPACTION_PREVIEW_BYTES + 128, "compaction_preview_too_large");
    if (proof && challenge) {
      const receipt = response.headers.get(COMPACTION_PREVIEW_RECEIPT_HEADER);
      if (receipt === null || !bearerTokensEqual(receipt, compactionPreviewReceipt(proof.receiptKey, proof.instance, challenge, conversationId, operationId, text))) return;
    }
    const body = record(JSON.parse(text));
    return typeof body?.text === "string" && body.text.trim() && typeof body.redacted === "boolean"
      && Buffer.byteLength(body.text) <= MAX_COMPACTION_PREVIEW_BYTES ? { text: body.text, redacted: body.redacted } : undefined;
  }

  async recordVerbatim(conversationId: string, text: string, idempotencyKey: string): Promise<void> {
    await this.request(`${this.baseUrl}/v1/conversations/${encodeURIComponent(conversationId)}/verbatim`, {
      method: "POST",
      headers: this.headers(true),
      signal: AbortSignal.timeout(HISTORY_APPEND_TIMEOUT_MS),
      body: JSON.stringify({ text, idempotencyKey }),
    }).then(async (response) => {
      await response.body?.cancel().catch(() => undefined);
    });
  }

  async forkContext(parentConversationId: string, request: AgentContextForkRequest, signal?: AbortSignal): Promise<AgentContextForkResult> {
    const timeout = AbortSignal.timeout(190_000);
    const challenge = this.compactionPreviewBearer ? randomUUID() : undefined;
    const proof = this.compactionPreviewProof;
    let response: Response | undefined;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/v1/conversations/${encodeURIComponent(parentConversationId)}/context-forks`, {
        method: "POST", redirect: "error", body: JSON.stringify(request),
        headers: { ...this.headers(true), ...(challenge ? { authorization: `Bearer ${this.compactionPreviewBearer}`,
          [COMPACTION_PREVIEW_CHALLENGE_HEADER]: challenge } : {}) },
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      // JSON controls can cost six bytes per byte of decoded summary.
      const raw = await readBoundedBody(response, 6 * AGENT_CONTEXT_IMPORT_MAX_TEXT_BYTES + 4096, "context_fork_response_too_large");
      const body: unknown = JSON.parse(raw);
      if (isAgentContextForkResult(body) && response.ok === (body.status !== "failed")) {
        if (body.status === "failed" || body.text === undefined) return body;
        const signature = response.headers.get(COMPACTION_PREVIEW_RECEIPT_HEADER);
        if (challenge && (!proof || signature && bearerTokensEqual(signature, compactionPreviewReceipt(
          proof.receiptKey, proof.instance, challenge, parentConversationId, `fork:${request.childConversationId}`, raw)))) return body;
        // Attestation gates the optional preview, not the already validated fork receipt.
        const { text: _text, ...receipt } = body;
        return receipt;
      }
    } catch (error) {
      if (signal?.aborted) throw error;
      if (timeout.aborted) throw new WebConsoleError("context_fork_outcome_unknown", "Context fork timed out; its outcome is unknown.", 504);
    }
    // A gateway or body parser can reject before the fork route emits a receipt.
    if (response && response.status >= 400 && response.status < 500) {
      throw new WebConsoleError("context_fork_rejected", "The agent rejected the context fork request.", response.status);
    }
    throw new WebConsoleError("context_fork_outcome_unknown", "No valid context fork receipt; the outcome is unknown.", 502);
  }

  async recordContextImport(
    conversationId: string,
    text: string,
    idempotencyKey: string,
  ): Promise<"appended" | "duplicate"> {
    let response: Response;
    try {
      response = await this.request(
        `${this.baseUrl}/v1/conversations/${encodeURIComponent(conversationId)}/context-imports`,
        {
          method: "POST",
          headers: this.headers(true),
          signal: AbortSignal.timeout(CONTEXT_IMPORT_TIMEOUT_MS),
          body: JSON.stringify({ text, idempotencyKey }),
        },
        PRESERVED_CONTEXT_IMPORT_ERRORS,
      );
    } catch (error) {
      if (error instanceof DOMException && error.name === "TimeoutError") {
        throw new WebConsoleError(
          "context_import_outcome_unknown",
          "Canonical context import timed out; its outcome is unknown.",
          504,
        );
      }
      throw error;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(await readBoundedBody(
        response,
        MAX_INFO_BODY_BYTES,
        "context_import_response_too_large",
      )) as unknown;
    } catch (error) {
      if (error instanceof WebConsoleError) throw error;
      throw new WebConsoleError("invalid_context_import_response", "The agent returned invalid context-import JSON.", 502);
    }
    const body = record(raw);
    if (body?.imported !== true
      || (body.status !== "appended" && body.status !== "duplicate")
      || body.conversationId !== conversationId) {
      throw new WebConsoleError("invalid_context_import_response", "The agent returned an invalid context-import receipt.", 502);
    }
    return body.status;
  }

  async getJob(jobId: string, signal?: AbortSignal, subagentActivity = false): Promise<ProcessJobProjection> {
    const response = await this.request(
      `${this.baseUrl}/v1/jobs/${encodeURIComponent(boundedJobId(jobId))}${subagentActivity ? "?subagentActivity=1" : ""}`,
      {
        headers: this.processJobHeaders(),
        ...(signal === undefined ? {} : { signal }),
      },
      PRESERVED_PROCESS_JOB_ERRORS,
    );
    return parseProcessJobProjection(
      JSON.parse(await readBoundedBody(response, MAX_PROCESS_JOBS_BODY_BYTES, "operator_job_too_large")),
      { subagentActivity },
    );
  }

  async cancelJob(jobId: string, signal?: AbortSignal): Promise<ProcessJobProjection> {
    const response = await this.request(
      `${this.baseUrl}/v1/jobs/${encodeURIComponent(boundedJobId(jobId))}/cancel`,
      {
        method: "POST",
        headers: this.processJobHeaders(),
        ...(signal === undefined ? {} : { signal }),
      },
    );
    return parseProcessJobProjection(
      JSON.parse(await readBoundedBody(response, MAX_PROCESS_JOBS_BODY_BYTES, "operator_job_too_large")),
    );
  }

  async pendingAsk(conversationId: string, signal?: AbortSignal): Promise<ChannelAskSnapshot | undefined> {
    const response = await this.request(
      `${this.baseUrl}/v1/conversations/${encodeURIComponent(conversationId)}/ask`,
      {
        headers: this.headers(false),
        ...(signal === undefined ? {} : { signal }),
      },
    );
    const body = record(JSON.parse(await readBoundedBody(response, MAX_INFO_BODY_BYTES, "operator_ask_too_large")));
    return body?.ask === null ? undefined : body?.ask as ChannelAskSnapshot | undefined;
  }

  async ask(interactionId: string, signal?: AbortSignal): Promise<ChannelAskSnapshot | undefined> {
    const response = await this.request(
      `${this.baseUrl}/v1/interactions/${encodeURIComponent(interactionId)}`,
      { headers: this.headers(false), ...(signal === undefined ? {} : { signal }) },
    );
    const body = record(JSON.parse(await readBoundedBody(response, MAX_INFO_BODY_BYTES, "operator_ask_too_large")));
    return body?.ask === null ? undefined : body?.ask as ChannelAskSnapshot | undefined;
  }

  async cronOverview(signal?: AbortSignal): Promise<Omit<WebCronOverview, "jobs"> & {
    readonly jobs: readonly Omit<WebCronJob, "threadId">[];
  }> {
    const response = await this.request(`${this.baseUrl}/v1/cron`, {
      headers: this.headers(false),
      ...(signal === undefined ? {} : { signal }),
    });
    return parseCronOverview(JSON.parse(await readBoundedBody(response, MAX_INFO_BODY_BYTES, "operator_cron_too_large")));
  }

  async cronRuns(jobId: string, input: {
    readonly limit: number;
    readonly before?: string;
    readonly signal?: AbortSignal;
  }): Promise<WebCronRunPage> {
    const query = new URLSearchParams({ limit: String(input.limit) });
    if (input.before !== undefined) query.set("before", input.before);
    const response = await this.request(
      `${this.baseUrl}/v1/cron/jobs/${encodeURIComponent(jobId)}/runs?${query.toString()}`,
      {
        headers: this.headers(false),
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      },
    );
    return parseCronRunPage(JSON.parse(await readBoundedBody(response, MAX_INFO_BODY_BYTES, "operator_cron_too_large")));
  }

  async models(input: {
    readonly provider?: string;
    readonly q?: string;
    readonly cursor?: string;
    readonly limit: number;
    readonly signal?: AbortSignal;
  }): Promise<WebModelPage> {
    const query = new URLSearchParams({ limit: String(input.limit) });
    if (input.provider !== undefined) query.set("provider", input.provider);
    if (input.q !== undefined) query.set("q", input.q);
    if (input.cursor !== undefined) query.set("cursor", input.cursor);
    const response = await this.request(
      `${this.baseUrl}/v1/models?${query.toString()}`,
      {
        headers: this.headers(false),
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      },
    );
    return parseModelPage(JSON.parse(await readBoundedBody(response, MAX_INFO_BODY_BYTES, "operator_models_too_large")));
  }

  async cronRun(jobId: string, runId: string, signal?: AbortSignal): Promise<WebCronRunDetail> {
    const response = await this.request(
      `${this.baseUrl}/v1/cron/jobs/${encodeURIComponent(jobId)}/runs/${encodeURIComponent(runId)}`,
      {
        headers: this.headers(false),
        ...(signal === undefined ? {} : { signal }),
      },
    );
    const body = record(JSON.parse(await readBoundedBody(response, MAX_INFO_BODY_BYTES, "operator_cron_too_large")));
    if (!hasOnlyKeys(body, ["run"])) return invalidCronResponse();
    return parseCronRunDetail(body.run);
  }

  async cronConfigView(signal?: AbortSignal): Promise<WebChannelConfigView> {
    const response = await this.request(`${this.baseUrl}/v1/cron/config-view`, {
      headers: this.headers(false),
      ...(signal === undefined ? {} : { signal }),
    });
    const body = record(JSON.parse(await readBoundedBody(response, MAX_INFO_BODY_BYTES, "operator_cron_too_large")));
    return parseCronConfigView(body?.configView);
  }

  async cronRunNow(
    jobId: string,
    input: { readonly idempotencyKey: string; readonly confirmationToken?: string },
    signal?: AbortSignal,
  ): Promise<WebCronMutationResult<{ readonly run: WebCronRunSummary }>> {
    const result = await this.cronMutation(
      `${this.baseUrl}/v1/cron/jobs/${encodeURIComponent(jobId)}/run`,
      input,
      signal,
    );
    if (result.kind === "confirmation_required") return result;
    const value = record(result.value);
    if (value === undefined) invalidCronResponse();
    if (!hasOnlyKeys(value, ["run"])) return invalidCronResponse();
    return { ...result, value: { run: parseCronRunSummary(value.run) } };
  }

  async cronSetEffectiveEnabled(
    jobId: string,
    enabled: boolean,
    input: { readonly idempotencyKey: string; readonly confirmationToken?: string },
    signal?: AbortSignal,
  ): Promise<WebCronMutationResult<{ readonly job: Omit<WebCronJob, "threadId"> }>> {
    const result = await this.cronMutation(
      `${this.baseUrl}/v1/cron/jobs/${encodeURIComponent(jobId)}/effective-enabled`,
      { ...input, enabled },
      signal,
    );
    if (result.kind === "confirmation_required") return result;
    const value = record(result.value);
    if (value === undefined) invalidCronResponse();
    if (!hasOnlyKeys(value, ["job"])) return invalidCronResponse();
    return { ...result, value: { job: parseCronJob(value.job) } };
  }

  async submitAsk(
    conversationId: string,
    interactionId: string,
    answers: readonly ChannelAskAnswer[],
    signal?: AbortSignal,
  ): Promise<ChannelAskSubmissionResult> {
    const response = await this.request(
      `${this.baseUrl}/v1/conversations/${encodeURIComponent(conversationId)}/ask`,
      {
        method: "POST",
        headers: this.headers(true),
        ...(signal === undefined ? {} : { signal }),
        body: JSON.stringify({ interactionId, answers }),
      },
    );
    const body = record(JSON.parse(await readBoundedBody(response, MAX_INFO_BODY_BYTES, "operator_ask_too_large")));
    if (body === undefined || typeof body.accepted !== "boolean") {
      throw new WebConsoleError("invalid_operator_ask", "The agent returned an invalid AskUser response.", 502);
    }
    return body as unknown as ChannelAskSubmissionResult;
  }

  async replyArtifact(
    conversationId: string,
    attachment: AgentReplyAttachmentPart,
    signal?: AbortSignal,
  ): Promise<Response> {
    const response = await this.request(
      `${this.baseUrl}/v1/conversations/${encodeURIComponent(conversationId)}`
        + `/reply-artifacts/${encodeURIComponent(attachment.reference.id)}`,
      {
        headers: {
          ...this.headers(false),
          "x-mono-agent-integrity-id": attachment.integrityId,
        },
        ...(signal === undefined ? {} : { signal }),
      },
    );
    const length = Number(response.headers.get("content-length"));
    const integrity = response.headers.get("x-mono-agent-integrity-id");
    if (
      response.body === null
      || !Number.isSafeInteger(length)
      || length !== attachment.sizeBytes
      || integrity !== attachment.integrityId
    ) {
      await response.body?.cancel().catch(() => undefined);
      throw new WebConsoleError("invalid_operator_artifact", "The agent returned invalid artifact metadata.", 502);
    }
    return response;
  }

  async mcpAppResource(
    conversationId: string,
    invocationId: string,
    connectionId: string,
    signal?: AbortSignal,
  ): Promise<AgentMcpAppResource> {
    const response = await this.request(
      `${this.baseUrl}/v1/conversations/${encodeURIComponent(conversationId)}`
        + `/mcp-apps/${encodeURIComponent(invocationId)}`,
      {
        headers: {
          ...this.headers(false),
          "x-mono-agent-mcp-connection-id": connectionId,
        },
        ...(signal === undefined ? {} : { signal }),
      },
    );
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readBoundedBody(
        response,
        MAX_MCP_APP_RESOURCE_BYTES,
        "operator_mcp_app_too_large",
      )) as unknown;
    } catch (error) {
      if (error instanceof WebConsoleError) throw error;
      throw new WebConsoleError("invalid_operator_mcp_app", "The agent returned invalid MCP App JSON.", 502);
    }
    const resource = record(parsed);
    const app = record(resource?.app);
    if (
      resource === undefined
      || app === undefined
      || app.type !== "mcp_app"
      || app.invocationId !== invocationId
      || app.connectionId !== connectionId
      || typeof resource.html !== "string"
      || Buffer.byteLength(resource.html, "utf8") > 2 * 1024 * 1024
      || typeof resource.connected !== "boolean"
    ) {
      throw new WebConsoleError("invalid_operator_mcp_app", "The agent returned invalid MCP App state.", 502);
    }
    return parsed as AgentMcpAppResource;
  }

  async mcpAppRequest(
    conversationId: string,
    request: Omit<AgentMcpAppHostRequest, "conversationId">,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const response = await this.request(
      `${this.baseUrl}/v1/conversations/${encodeURIComponent(conversationId)}`
        + `/mcp-apps/${encodeURIComponent(request.invocationId)}/requests`,
      {
        method: "POST",
        headers: {
          ...this.headers(true),
          "x-mono-agent-mcp-connection-id": request.connectionId,
        },
        ...(signal === undefined ? {} : { signal }),
        body: JSON.stringify({
          method: request.method,
          ...(request.params === undefined ? {} : { params: request.params }),
          ...(request.confirmed === undefined ? {} : { confirmed: request.confirmed }),
        }),
      },
      PRESERVED_MCP_APP_OPERATOR_ERRORS,
    );
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readBoundedBody(
        response,
        MAX_MCP_APP_RESULT_BYTES,
        "operator_mcp_app_result_too_large",
      )) as unknown;
    } catch (error) {
      if (error instanceof WebConsoleError) throw error;
      throw new WebConsoleError("invalid_operator_mcp_app", "The agent returned invalid MCP App bridge JSON.", 502);
    }
    const body = record(parsed);
    if (body === undefined || !Object.hasOwn(body, "result")) {
      throw new WebConsoleError("invalid_operator_mcp_app", "The agent returned invalid MCP App bridge state.", 502);
    }
    return body.result;
  }

  private headers(json: boolean): Record<string, string> {
    return {
      ...(json ? { "content-type": "application/json" } : {}),
      // Remove legacy key forwarding after one published release.
      ...(this.apiKey === undefined ? {} : { authorization: `Bearer ${this.apiKey}` }),
    };
  }

  private async cronMutation(
    url: string,
    body: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
  ): Promise<WebCronMutationResult<unknown>> {
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: "POST",
        headers: this.headers(true),
        redirect: "error",
        ...(signal === undefined ? {} : { signal }),
        body: JSON.stringify(body),
      });
    } catch (error) {
      if (signal?.aborted === true) throw error;
      throw new WebConsoleError("agent_unreachable", "Agent is unreachable.", 502);
    }
    if (response.status !== 200 && response.status !== 428) {
      await readBodyPrefix(response, MAX_ERROR_BODY_BYTES).catch(() => "");
      throw new WebConsoleError(
        response.status === 401 ? "agent_unauthorized" : "agent_http_error",
        `Agent responded ${response.status}.`,
        502,
      );
    }
    const parsed = JSON.parse(await readBoundedBody(response, MAX_INFO_BODY_BYTES, "operator_cron_too_large")) as unknown;
    return parseCronMutation(parsed);
  }

  private processJobHeaders(): Record<string, string> {
    if (this.processJobsBearer === undefined) {
      throw new WebConsoleError(
        "process_jobs_unavailable",
        "Owner process-job credentials are unavailable for this agent.",
        409,
      );
    }
    return { authorization: `Bearer ${this.processJobsBearer}` };
  }

  private async request(
    url: string,
    init: RequestInit,
    preservedErrors?: ReadonlyMap<string, number>,
    fetchImpl: typeof fetch = this.fetchImpl,
  ): Promise<Response> {
    let response: Response;
    try {
      response = await fetchImpl(url, { ...init, redirect: "error" });
    } catch (error) {
      if (init.signal?.aborted === true) throw error;
      throw new WebConsoleError("agent_unreachable", "Agent is unreachable.", 502);
    }
    if (!response.ok && !response.headers.get("content-type")?.includes("application/x-ndjson")) {
      const detail = await readBodyPrefix(response, MAX_ERROR_BODY_BYTES).catch(() => "");
      const preserved = preservedErrors === undefined
        ? undefined
        : preservedOperatorError(detail, response.status, preservedErrors);
      if (preserved !== undefined) {
        const retryAfter = response.headers.get("Retry-After");
        const retryAfterSeconds = retryAfter === null ? undefined : Number(retryAfter);
        throw new WebConsoleError(
          preserved.code,
          preserved.message,
          response.status,
          {
            ...(typeof retryAfterSeconds === "number" && Number.isSafeInteger(retryAfterSeconds) && retryAfterSeconds > 0
              ? { retryAfterSeconds }
              : {}),
            ...(preserved.reason === undefined ? {} : { reason: preserved.reason }),
          },
        );
      }
      throw new WebConsoleError(
        response.status === 401 ? "agent_unauthorized" : "agent_http_error",
        `Agent responded ${response.status}.`,
        502,
      );
    }
    return response;
  }
}

function preservedOperatorError(
  body: string,
  status: number,
  expected: ReadonlyMap<string, number>,
): { readonly code: string; readonly message: string; readonly reason?: string } | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body) as unknown;
  } catch {
    return undefined;
  }
  const error = record(record(parsed)?.error);
  const code = typeof error?.code === "string" ? error.code : undefined;
  if (code === undefined || expected.get(code) !== status) return undefined;
  const message = typeof error?.message === "string" && error.message.length <= 1_024
    ? error.message
    // The agent named the failure; only a missing or oversized message lands
    // here, and this helper now serves more than one route.
    : "The agent reported a failure without a usable message.";
  const reason = typeof error?.reason === "string" && error.reason.length <= 128
    ? error.reason
    : undefined;
  return { code, message, ...(reason === undefined ? {} : { reason }) };
}

function invalidCronResponse(): never {
  throw new WebConsoleError("invalid_operator_cron", "The agent returned invalid cron operator data.", 502);
}

function parseReplyAttachmentsCapability(
  value: unknown,
): OperatorInfo["replyAttachments"] | undefined {
  const capability = record(value);
  return capability?.version === 1
    && Number.isSafeInteger(capability.maxBytes)
    && Number(capability.maxBytes) > 0
    ? { version: 1, maxBytes: capability.maxBytes as number }
    : undefined;
}

function parseContextSeedCapability(value: unknown): OperatorInfo["contextImport"] | undefined {
  const capability = record(value);
  return capability?.version === AGENT_CONTEXT_IMPORT_VERSION
    && Number.isSafeInteger(capability.maxTextBytes)
    && Number(capability.maxTextBytes) >= AGENT_CONTEXT_IMPORT_MAX_TEXT_BYTES
    ? { version: AGENT_CONTEXT_IMPORT_VERSION, maxTextBytes: Number(capability.maxTextBytes) }
    : undefined;
}

function parseMcpAppsCapability(value: unknown): OperatorInfo["mcpApps"] | undefined {
  const capability = record(value);
  const versions = stringArray(capability?.versions);
  const mimeTypes = stringArray(capability?.mimeTypes);
  const effectiveVersions = MCP_APP_SUPPORTED_VERSIONS.filter((version) => versions?.includes(version) === true);
  return capability?.bridgeVersion === 1
    && effectiveVersions.length > 0
    && mimeTypes?.includes("text/html;profile=mcp-app") === true
    ? {
        bridgeVersion: 1,
        versions: effectiveVersions,
        mimeTypes: ["text/html;profile=mcp-app"],
      }
    : undefined;
}

function parseCronOverview(value: unknown): Omit<WebCronOverview, "jobs"> & {
  readonly jobs: readonly Omit<WebCronJob, "threadId">[];
} {
  return parseSharedCron(parseCronOperatorOverview, value);
}

function parseCronJob(value: unknown): Omit<WebCronJob, "threadId"> {
  return parseSharedCron(parseCronOperatorJob, value);
}

function parseCronRunSummary(value: unknown): WebCronRunSummary {
  return parseSharedCron(parseCronOperatorRunSummary, value);
}

function parseCronRunDetail(value: unknown): WebCronRunDetail {
  return parseSharedCron(parseCronOperatorRunDetail, value);
}

function parseCronRunPage(value: unknown): WebCronRunPage {
  return parseSharedCron(parseCronOperatorRunPage, value);
}

function parseModelPage(value: unknown): WebModelPage {
  const body = record(value);
  if (body === undefined
    || !Array.isArray(body.models)
    || (body.nextCursor !== undefined && typeof body.nextCursor !== "string")
    || typeof body.truncated !== "boolean") {
    throw new WebConsoleError("invalid_operator_models", "The agent returned invalid model catalog data.", 502);
  }
  return {
    models: body.models.map(parseCatalogModel),
    ...(body.nextCursor === undefined ? {} : { nextCursor: body.nextCursor }),
    truncated: body.truncated,
  };
}

function parseCatalogModel(value: unknown): WebModelPage["models"][number] {
  const model = record(value);
  if (model === undefined
    || typeof model.id !== "string"
    || typeof model.name !== "string"
    || typeof model.provider !== "string"
    || typeof model.providerLabel !== "string") {
    throw new WebConsoleError("invalid_operator_models", "The agent returned invalid model catalog data.", 502);
  }
  const effortLevels = stringArray(model.effortLevels);
  if (model.effortLevels !== undefined && effortLevels === undefined) {
    throw new WebConsoleError("invalid_operator_models", "The agent returned invalid model catalog data.", 502);
  }
  if (model.contextWindow !== undefined && typeof model.contextWindow !== "number") {
    throw new WebConsoleError("invalid_operator_models", "The agent returned invalid model catalog data.", 502);
  }
  if (model.reasoning !== undefined && typeof model.reasoning !== "boolean") {
    throw new WebConsoleError("invalid_operator_models", "The agent returned invalid model catalog data.", 502);
  }
  if (model.reasoningMode !== undefined && typeof model.reasoningMode !== "string") {
    throw new WebConsoleError("invalid_operator_models", "The agent returned invalid model catalog data.", 502);
  }
  return {
    id: model.id,
    name: model.name,
    provider: model.provider,
    providerLabel: model.providerLabel,
    ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
    ...(model.supportsContext1M === true ? { supportsContext1M: true as const, ...(typeof model.context1M === "boolean" ? { context1M: model.context1M } : {}) } : {}),
    ...(model.reasoning === undefined ? {} : { reasoning: model.reasoning }),
    ...(effortLevels === undefined ? {} : { effortLevels }),
    ...(model.reasoningMode === undefined ? {} : { reasoningMode: model.reasoningMode }),
  };
}

function parseSharedCron<T>(parser: (value: unknown) => T, value: unknown): T {
  try {
    return parser(value);
  } catch (error) {
    if (error instanceof CronOperatorWireError) return invalidCronResponse();
    throw error;
  }
}

function parseCronConfigView(value: unknown): WebChannelConfigView {
  const view = record(value);
  if (view === undefined
    || typeof view.id !== "string"
    || typeof view.label !== "string"
    || (view.status !== "active" && view.status !== "disabled")
    || !Array.isArray(view.fields)) return invalidCronResponse();
  const fields = view.fields.map((value) => {
    const field = record(value);
    if (field === undefined
      || typeof field.id !== "string"
      || typeof field.label !== "string"
      || typeof field.value !== "string"
      || !["env", "json", "default"].includes(String(field.source))
      || (field.redacted !== undefined && typeof field.redacted !== "boolean")
      || (field.envKey !== undefined && typeof field.envKey !== "string")) return invalidCronResponse();
    return field as unknown as WebChannelConfigView["fields"][number];
  });
  return { id: view.id, label: view.label, status: view.status, fields };
}

function parseCronMutation(value: unknown): WebCronMutationResult<unknown> {
  const mutation = record(value);
  if (mutation?.kind === "confirmation_required") {
    const confirmation = record(mutation.confirmation);
    if (!hasOnlyKeys(mutation, ["kind", "confirmation"])
      || !hasOnlyKeys(confirmation, ["token", "expiresAt", "message"])
      || typeof confirmation.token !== "string"
      || !validDateString(confirmation.expiresAt)
      || typeof confirmation.message !== "string") return invalidCronResponse();
    return {
      kind: "confirmation_required",
      confirmation: {
        token: confirmation.token,
        expiresAt: confirmation.expiresAt,
        message: confirmation.message,
      },
    };
  }
  if (mutation?.kind === "completed"
    && hasOnlyKeys(mutation, ["kind", "value", "replayed"])
    && mutation.value !== undefined
    && typeof mutation.replayed === "boolean") {
    return { kind: "completed", value: mutation.value, replayed: mutation.replayed };
  }
  return invalidCronResponse();
}

function boundedJobId(value: string): string {
  const normalized = value.trim();
  if (normalized.length === 0 || normalized.length > 256) {
    throw new WebConsoleError("invalid_process_job", "A bounded process job id is required.", 400);
  }
  return normalized;
}

function parseSkillRegistry(
  value: unknown,
): OperatorSkillRegistry | undefined {
  if (value === undefined) return undefined;
  const registry = record(value);
  if (
    registry !== undefined
    && Buffer.byteLength(JSON.stringify(registry), "utf8") > MAX_SKILL_REGISTRY_BYTES
  ) {
    return { status: "error", items: [] };
  }
  if (registry?.status === "error") return { status: "error", items: [] };
  if (registry?.status !== "ready" || !Array.isArray(registry.items)) {
    return { status: "error", items: [] };
  }
  if (
    !Number.isSafeInteger(registry.total)
    || (registry.total as number) < registry.items.length
    || registry.items.length > MAX_SKILL_ITEMS
    || (registry.truncated !== undefined && registry.truncated !== true)
    || (registry.truncated === true) !== ((registry.total as number) > registry.items.length)
  ) {
    return { status: "error", items: [] };
  }
  const items: WebSkillInfo[] = [];
  const names = new Set<string>();
  for (const value of registry.items) {
    const item = parseSkillInfo(value);
    if (item === undefined) continue;
    const key = item.name.toLowerCase();
    if (names.has(key)) {
      return { status: "error", items: [] };
    }
    names.add(key);
    items.push(item);
  }
  return {
    status: "ready",
    items,
    total: registry.total as number,
    ...(registry.truncated === true || items.length < registry.items.length
      ? { truncated: true }
      : {}),
  };
}

function parseSkillInfo(value: unknown): WebSkillInfo | undefined {
  const item = record(value);
  if (
    item === undefined
    || typeof item.name !== "string"
    || item.name.length === 0
    || Buffer.byteLength(item.name, "utf8") > MAX_SKILL_NAME_BYTES
    || typeof item.description !== "string"
    || Buffer.byteLength(item.description, "utf8") > MAX_SKILL_DESCRIPTION_BYTES
    || !["inlined", "on-demand", "unavailable"].includes(String(item.availability))
  ) {
    return undefined;
  }
  if (item.availability === "inlined" || item.availability === "on-demand") {
    if (
      !SKILL_NAME.test(item.name)
      || item.reference !== `$${item.name}`
      || item.unavailableReason !== undefined
    ) return undefined;
    return {
      name: item.name,
      description: item.description,
      availability: item.availability,
      reference: item.reference,
    };
  }
  if (
    item.reference !== undefined
    || !["not-selected", "read-skill-disabled", "unsupported-name"]
      .includes(String(item.unavailableReason))
    || (item.unavailableReason === "unsupported-name") === SKILL_NAME.test(item.name)
  ) {
    return undefined;
  }
  return {
    name: item.name,
    description: item.description,
    availability: "unavailable",
    unavailableReason: item.unavailableReason as NonNullable<WebSkillInfo["unavailableReason"]>,
  };
}

function invalidCompactionResponse(): WebConsoleError {
  return new WebConsoleError("invalid_compaction_response", "The agent returned invalid compaction data.", 502);
}

function lostCompactionOutcome(): WebConsoleError {
  return new WebConsoleError("compaction_outcome_unknown", "The compaction response was lost; its outcome is unknown. Refresh this conversation.", 504);
}

async function readCompactionOutcome(response: Response, observe?: (progress: AgentCompactionProgress) => void): Promise<unknown> {
  if (!response.ok || response.body === null) throw invalidCompactionResponse();
  let frameCount = 0, sequence = 0, operationId: string | undefined;
  for await (const line of readBoundedNdjsonLines(response.body, 8192)) {
    if (++frameCount > MAX_COMPACTION_PROGRESS_SEQUENCE + 1) throw invalidCompactionResponse();
    const frame = record(JSON.parse(line));
    if (frame?.kind === "progress") {
      const progress = parseCompactionProgress(frame.progress);
      if (!progress || (operationId !== undefined && operationId !== progress.operationId) || progress.sequence <= sequence) continue;
      operationId = progress.operationId;
      sequence = progress.sequence;
      try { void Promise.resolve(observe?.(progress)).catch(() => undefined); } catch { /* An observer never settles the request. */ }
    } else if (frame?.kind === "outcome") {
      const outcome = record(frame.outcome);
      if (outcome?.status === "succeeded" && operationId !== undefined && outcome.operationId !== operationId) throw invalidCompactionResponse();
      return outcome;
    } else if (frame?.kind === "error" && typeof frame.httpStatus === "number") {
      const error = preservedOperatorError(line, frame.httpStatus, PRESERVED_COMPACTION_ERRORS);
      if (error) throw new WebConsoleError(error.code, error.message, frame.httpStatus);
      throw invalidCompactionResponse();
    } else throw invalidCompactionResponse();
  }
  throw lostCompactionOutcome();
}

async function readBoundedBody(response: Response, maxBytes: number, code: string): Promise<string> {
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new WebConsoleError(code, "Agent response exceeded its size limit.", 502);
      }
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)), total).toString("utf8");
}

async function readBodyPrefix(response: Response, maxBytes: number): Promise<string> {
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const remaining = maxBytes - total;
      if (value.byteLength > remaining) {
        if (remaining > 0) chunks.push(value.subarray(0, remaining));
        total = maxBytes;
        truncated = true;
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return `${Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)), total).toString("utf8")}${truncated ? "…" : ""}`;
}

function parseModelOptions(value: unknown): Record<string, WebModelOption> | undefined {
  const input = record(value);
  if (input === undefined) return undefined;
  const result: Record<string, WebModelOption> = {};
  for (const [model, raw] of Object.entries(input)) {
    const option = record(raw);
    if (option === undefined) continue;
    const effortLevels = stringArray(option.effortLevels);
    result[model] = {
      ...(effortLevels === undefined ? {} : { effortLevels }),
      ...(typeof option.effort === "string" || option.effort === null
        ? { effort: option.effort }
        : {}),
      ...(typeof option.reasoning === "boolean" ? { reasoning: option.reasoning } : {}),
      ...(typeof option.reasoningMode === "string" ? { reasoningMode: option.reasoningMode } : {}),
      ...(typeof option.label === "string" ? { label: option.label } : {}),
      ...(option.supportsContext1M === true ? { supportsContext1M: true as const, ...(typeof option.context1M === "boolean" ? { context1M: option.context1M } : {}) } : {}),
      ...(Number.isSafeInteger(option.contextWindow) && Number(option.contextWindow) > 0
        ? { contextWindow: option.contextWindow as number }
        : {}),
    };
  }
  return Object.keys(result).length === 0 ? undefined : result;
}

/**
 * Parse the agent's provider summary. Total by construction: a malformed entry
 * is skipped rather than throwing, because a throw here becomes a 500 for the
 * entire `/v1/info` response and takes the agent offline.
 *
 * The item cap is a PREFIX window, and the producer knows its size: it orders
 * the providers its own routes use into the front of the list precisely so this
 * cut cannot reach them. Reading the window from any other order — sorting,
 * filtering, or reversing before this loop — would throw that guarantee away.
 */
function parseProviders(value: unknown): readonly WebAgentProvider[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const result: WebAgentProvider[] = [];
  for (const raw of value) {
    if (result.length >= MAX_INFO_PROVIDER_ITEMS) break;
    const entry = record(raw);
    if (entry === undefined) continue;
    const id = typeof entry.id === "string" ? entry.id : undefined;
    if (id === undefined || id.length === 0) continue;
    if (Buffer.byteLength(id, "utf8") > MAX_INFO_PROVIDER_ID_BYTES) continue;
    const rawLabel = typeof entry.label === "string" && entry.label.length > 0 ? entry.label : id;
    const label = Buffer.byteLength(rawLabel, "utf8") > MAX_INFO_PROVIDER_LABEL_BYTES ? id : rawLabel;
    result.push({
      id,
      label,
      ...(entry.configured === true ? { configured: true } : {}),
    });
  }
  return result.length === 0 ? undefined : result;
}

function stringArray(value: unknown): readonly string[] | undefined {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string") ? value : undefined;
}

function boundedRestartReason(value: unknown): string {
  return typeof value === "string" && value.length > 0 && Buffer.byteLength(value, "utf8") <= 256
    ? value : "Agent restart was refused.";
}

function parseRestartSupport(value: unknown): OperatorRestartSupport {
  const support = record(value);
  if (support === undefined || !hasOnlyKeys(support, ["supported", "reason"])) {
    return { supported: false, reason: "Agent restart support is unavailable." };
  }
  if (support.supported === true && support.reason === undefined) return { supported: true };
  if (support.supported === false) return { supported: false, reason: boundedRestartReason(support.reason) };
  return { supported: false, reason: "Agent restart support is unavailable." };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function hasOnlyKeys(
  value: Record<string, unknown> | undefined,
  allowed: readonly string[],
): value is Record<string, unknown> {
  if (value === undefined) return false;
  const accepted = new Set(allowed);
  return Object.keys(value).every((key) => accepted.has(key));
}

function validDateString(value: unknown): value is string {
  return typeof value === "string" && !Number.isNaN(Date.parse(value));
}
