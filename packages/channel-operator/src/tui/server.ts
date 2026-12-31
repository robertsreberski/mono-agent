import { agentEntryScope, browserTurnScope, uploadTurnScope, type BrowserTurnOperator } from "../browser-intent.js";
import { parseBrowserReadiness, type BrowserReadinessOperator } from "../browser-readiness.js";
import { COMPACTION_PREVIEW_CHALLENGE_HEADER, COMPACTION_PREVIEW_RECEIPT_HEADER, compactionPreviewReceipt } from "../compaction-preview-credential.js";
import { registerAgentSettingsRoutes } from "./agent-settings-routes.js";
import { AGENT_SETTINGS_CLAIM, type AgentSettingsService } from "../agent-settings.js";
import { findDuplicateJsonKeyPaths, manualCompactionDiagnostic } from "@mono-agent/contracts";
import { registerCredentialRoutes } from "./credential-routes.js";
import type { CredentialSetupService } from "../credential-setup.js";
import { CapabilityActionError, parseCapabilityActionInput, parseCapabilityActionSaveInput, parseCapabilityActionsSnapshot, parseCapabilityActionPreview, parseCapabilityActionSaved, type CapabilityActionsService } from "../capability-actions.js";
import { parseCapabilitySetupSnapshot, type CapabilitySetupService } from "../capability-setup.js";
import { isAgentCompactionAccounting } from "@mono-agent/contracts";
import { isProviderUsageId, parseProviderUsageSnapshot, parseProviderUsageHistoryQuery, parseProviderUsageHistory, type ProviderUsageOperator } from "@mono-agent/contracts";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { isAbsolute } from "node:path";

import {
  AGENT_LIVE_INPUT_MAX_CHARACTERS,
  COMPACTION_PROGRESS_MEDIA_TYPE,
  MAX_COMPACTION_PREVIEW_BYTES,
  isCompactionOperationId,
  parseCompactionProgress,
  isAgentContextForkRequest, isAgentContextForkResult,
  AGENT_CONTEXT_IMPORT_MAX_CONVERSATION_ID_BYTES,
  AGENT_CONTEXT_IMPORT_MAX_IDEMPOTENCY_KEY_BYTES,
  AGENT_CONTEXT_IMPORT_MAX_TEXT_BYTES,
  AGENT_CONTEXT_IMPORT_VERSION,
  DEFAULT_AGENT_ATTACHMENT_MAX_BYTES,
  DEFAULT_AGENT_ATTACHMENT_MIME_ALLOWLIST,
  MCP_APP_RESOURCE_MIME_TYPE,
  MCP_APP_SUPPORTED_VERSIONS,
  MAX_AGENT_REPLY_PARTS,
  MAX_PROVIDER_AUTH_BODY_BYTES,
  ProviderAuthOperationError,
  BoundedHttpResponseWriter,
  agentAttachmentKindFromMimeType,
  closeServerBounded,
  createChannelUserCancelReason,
  decodeAgentAttachmentText,
  isAgentResponseCancelledError,
  parseProcessJobProjection,
  parseProcessJobProjections,
  parseProviderAuthSessionInput,
  parseProviderAuthSessionSnapshot,
  parseProviderAuthSessionStartInput,
  parseProviderAuthCheckSessionSnapshot,
  parseProviderAuthCheckStartInput,
  parseProviderAuthStatusSnapshot,
  serializeAgentStreamFrame,
  type AgentAttachment,
  type AgentContextImportRequest,
  type AgentMessageStream,
  type AgentReplyAttachmentPart,
  type AgentReplyPart,
  type AgentLiveInputOffer,
  type AgentLiveInputRequest,
  type AgentRequestBase,
  type AgentResponder,
  type AgentResponse,
  type AgentStreamEvent,
  type AgentStreamWireFrame,
  type AgentToolEnvironment,
  type ChannelAskAnswer,
  type ChannelInteractionHub,
  type ProcessJobOperator,
  type ProcessJobProjection,
  type ProviderAuthOperator,
} from "@mono-agent/contracts";
import {
  assertSafeBind,
  bearerTokensEqual,
  hostForUrl,
  isLoopbackHost,
  listen,
  type BuildIdentity,
  MAX_INFO_BODY_BYTES,
  parseBuildIdentity,
  normalizeOptionalString,
  parseCronOperatorOverview,
  parseCronOperatorRunDetail,
  parseCronOperatorRunPage,
  readAuthorizationBearer,
} from "@mono-agent/contracts";
import express, { type NextFunction, type Request, type Response } from "express";

const TARGET_WAITER_TIMEOUT_MS = 10 * 60 * 1_000;
const MAX_TARGET_WAITERS_PER_OPERATION = 100;
const MAX_TARGET_WAITERS_GLOBAL = 1_000;

type LiveInputTargetWaiter = (runId: string | undefined) => void;

interface LiveInputTarget {
  state: "pending" | "ready" | "closed";
  runId?: string;
  readonly waiters: Set<LiveInputTargetWaiter>;
}

function liveInputTargetKey(conversationId: string, turnId: string): string {
  return `${conversationId.length}:${conversationId}${turnId}`;
}

function validWakeAttempt(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u.test(value);
}

import { DEFAULT_BASE_PATH, DEFAULT_HOST, DEFAULT_PORT, MAX_FRAME_BYTES, TUI_WIRE_SCHEMA } from "./constants.js";
import {
  CronOperatorError,
  MAX_CRON_OPERATOR_RESPONSE_BYTES,
  MAX_CRON_OPERATOR_RUN_PAGE,
  type CronOperatorActionInput,
  type CronOperatorService,
} from "./cron.js";
import { TuiAdapterError } from "./errors.js";
import { scheduleRestartStop } from "./restart-response.js";
import type { RequestToolEnvironmentConfig } from "./config.js";

export interface TuiAdapterLogger {
  debug?(message: string, metadata?: Record<string, unknown>): void;
  info?(message: string, metadata?: Record<string, unknown>): void;
  warn?(message: string, metadata?: Record<string, unknown>): void;
  error?(message: string, metadata?: Record<string, unknown>): void;
}

export type TuiSkillAvailability = "inlined" | "on-demand" | "unavailable";
export type TuiSkillUnavailableReason = "not-selected" | "read-skill-disabled" | "unsupported-name";

export interface TuiSkillInfo {
  readonly name: string;
  readonly description: string;
  readonly availability: TuiSkillAvailability;
  /** Canonical composer reference. Present only when this skill can be inserted. */
  readonly reference?: string;
  readonly unavailableReason?: TuiSkillUnavailableReason;
}

export type TuiSkillRegistry =
  | {
      readonly status: "ready";
      readonly items: readonly TuiSkillInfo[];
      readonly total: number;
      readonly truncated?: true;
    }
  | {
      readonly status: "error";
      readonly items: readonly [];
    };

/** Static facts surfaced by GET /v1/info so the TUI can label the session. */
export interface TuiModelOption {
  readonly effortLevels?: readonly string[];
  /**
   * Configured fallback-route effort. A string pins the route, `null` selects
   * provider default, and absence means the producer predates this field.
   */
  readonly effort?: string | null;
  readonly reasoning?: boolean;
  readonly reasoningMode?: string;
  readonly label?: string;
  /** Known model context capacity, in tokens. Omitted when unknown. */
  readonly contextWindow?: number;
  readonly supportsContext1M?: true;
  readonly context1M?: boolean;
  /** Canonical provider id the model belongs to. */
  readonly provider?: string;
  /** Provider display label. */
  readonly providerLabel?: string;
}

/** One provider advertised in the bounded `/v1/info` provider catalog. */
export interface TuiProviderInfo {
  /** Canonical provider id, e.g. "anthropic". */
  readonly id: string;
  /** Human display label, e.g. "Anthropic". */
  readonly label: string;
  /** Number of models this provider advertises (post-narrowing, post-cap). */
  readonly modelCount: number;
  /** Present only when the advertised list was capped, so a UI can say "100 of 351". */
  readonly totalModelCount?: number;
  readonly source: "builtin" | "custom" | "discovered";
  /** The agent explicitly supports this provider: it is listed in `providers`,
   *  or a configured runtime route uses it. */
  readonly configured?: true;
}

/** One model served by the lazy `/v1/models` catalog endpoint. */
export interface TuiCatalogModel {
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

/** A bounded, serializable model-catalog page produced by the injected provider. */
export interface TuiModelCatalogRequest {
  /** Provider-scoped listing. Mutually exclusive with `query`. */
  readonly provider?: string;
  /** Cross-provider text search. Mutually exclusive with `provider`. */
  readonly query?: string;
  /** Opaque pagination cursor returned by a previous page. */
  readonly cursor?: string;
  /** Page size, already bounded by the adapter to 1..maxPageSize. */
  readonly limit: number;
}

export interface TuiModelCatalogPage {
  readonly models: readonly TuiCatalogModel[];
  readonly nextCursor?: string;
  readonly truncated: boolean;
}

/**
 * Injected model-catalog data source for GET /v1/models. The adapter validates,
 * bounds, and serializes; the channel composition layer supplies the data
 * (mirroring the `info` seam). Absent when the host does not serve a catalog,
 * in which case `/v1/models` 404s and `/v1/info` omits the `modelCatalog`
 * capability.
 */
export type TuiModelCatalogProvider = (request: TuiModelCatalogRequest) => TuiModelCatalogPage;

/** Static facts surfaced by GET /v1/info so the TUI can label the session. */
export interface TuiAdapterInfo {
  readonly build?: BuildIdentity;
  readonly label?: string;
  readonly model?: string;
  /**
   * The statically configured reasoning-effort level. Per-run overrides
   * (e.g. a per-trigger effort override on a given turn) do NOT flow through
   * here — those arrive via the `run_config` runtime_telemetry event instead.
   */
  readonly effort?: string;
  /**
   * The candidate models a TUI session may switch to — the host's primary model
   * first, then each configured fallback, as canonical reference strings. Absent
   * on older agents; the TUI tolerates that and offers no model picker.
   */
  readonly models?: readonly string[];
  /**
   * Per-model reasoning/effort metadata, keyed by the same canonical ref
   * strings that appear in `models`. Local-provider models resolve a precise
   * `reasoningMode` (`"effort"` with graded `effortLevels`, `"toggle"` for
   * binary thinking, or `"none"`); cloud models degrade to `{ reasoning: true }`
   * with no mode/levels so the TUI falls back to the global effort enum. Absent
   * on older agents; the TUI tolerates that and offers no model-aware picker.
   */
  readonly modelOptions?: Record<string, TuiModelOption>;
  /** Bounded provider catalog so the TUI can browse beyond the configured shortlist. */
  readonly providers?: readonly TuiProviderInfo[];
  /** Bounded active-agent skill registry. Absent only on older producers. */
  readonly skills?: TuiSkillRegistry;
}

export interface TuiRestartSupport {
  readonly supported: boolean;
  readonly reason?: string;
}

export type TuiRestartAcceptance =
  | { readonly kind: "accepted"; readonly operationId: string }
  | { readonly kind: "conflict"; readonly operationId: string }
  | { readonly kind: "refused"; readonly reason: string };

/** The supervised CLI host owns acceptance and the nonzero process disposition. */
export interface TuiRestartAuthority {
  /** Cached, prompt response for /v1/info and proposal-tool visibility. */
  verify(): Promise<TuiRestartSupport>;
  /** Fresh, bounded request-time inspection before the host commits acceptance. */
  verifyFresh?(): Promise<TuiRestartSupport>;
  /** In-process only. The host validates this opaque, already-held lifecycle authority. */
  prepareHeld?(ownership: object, signal: AbortSignal): Promise<TuiHeldRestartPreparation | undefined>;
  accept(verified: TuiRestartSupport): TuiRestartAcceptance;
  processIdentity(): { readonly pid: number; readonly startedAt: string };
  beginStop(operationId: string): void;
}

export interface TuiHeldRestartPreparation {
  readonly configFingerprint: string;
  /** Synchronous approval and acceptance; caller holds its final input fences. */
  accept(): TuiRestartAcceptance;
  dispose(): Promise<void>;
}

export interface TuiAdapterOptions {
  readonly host?: string;
  readonly port?: number;
  readonly basePath?: string;
  readonly allowNonLoopback?: boolean;
  /** @deprecated Ignored, including incoming Authorization headers on operator routes. */
  readonly apiKey?: string;
  /** Optional loopback-only boundary for ACP request-scoped process-tool env. */
  readonly requestToolEnvironment?: RequestToolEnvironmentConfig;
  readonly responder: AgentResponder;
  readonly logger?: TuiAdapterLogger;
  /**
   * Static info, OR a provider invoked fresh on every GET /v1/info. Discovery
   * of local-provider models can change after the adapter starts (an endpoint
   * started later, or restarted); a provider lets `/v1/info` reflect that
   * without a restart. The channel composition layer is responsible for
   * caching/rate-limiting any expensive work the provider does — this adapter
   * just calls it (and awaits it) on every request.
   */
  readonly info?: TuiAdapterInfo | (() => TuiAdapterInfo | Promise<TuiAdapterInfo>);
  /**
   * Optional lazy model-catalog data source served through GET /v1/models.
   * Absent when the host does not expose a browsable catalog. The adapter
   * validates/bounds/serializes every request and response; the supplier
   * returns already-bounded, deterministic pages.
   */
  readonly modelCatalog?: TuiModelCatalogProvider;
  /**
   * Invoked when the already-listening HTTP server dies (e.g. EADDRINUSE
   * appearing later, socket-level failure). The hosting channel driver maps
   * this to its onFailure hook so the channel flips to "failed" instead of
   * silently serving nothing.
   */
  readonly onServerError?: (reason: string) => void;
  /** In-process bridge state used by the web console's structured AskUser form. */
  readonly interaction?: ChannelInteractionHub;
  /** Agent-owned cron truth and controls. Absent on older/non-cron hosts. */
  readonly cron?: CronOperatorService;
  readonly browserReadiness?: BrowserReadinessOperator;
  readonly browserIntent?: BrowserTurnOperator;
  readonly capabilitySetup?: CapabilitySetupService;
  readonly capabilityActions?: CapabilityActionsService;
  readonly agentSettings?: AgentSettingsService;
  readonly credentialSetup?: CredentialSetupService;
  /** Private app-owned v1 fence; deliberately not an AgentResponder contract. */
  readonly processJobWakeAdmission?: {
    claim(deliveryKey: string, token: string, boundary: string): Promise<boolean>;
    release(deliveryKey: string, token: string, boundary: string): Promise<boolean>;
    /** Host-scoped proof for this exact claimed offer; never sourced from JSON. */
    offerClaimedLiveInput?(deliveryKey: string, token: string, boundary: string, offer: () => AgentLiveInputOffer): AgentLiveInputOffer;
  };
  /** Owner-authorized process-job control plane; omitted when unavailable. */
  readonly processJobs?: ProcessJobOperator;
  /** Independent owner bearer for process-job routes. Required with processJobs. */
  readonly processJobsBearer?: string;
  /** Owner-only authorization for private saved-summary reads. No keyless fallback. */
  readonly compactionPreviewBearer?: string;
  /** App-owned response attestation for the discovered operator incarnation. */
  readonly compactionPreviewProof?: { readonly instance: string; readonly receiptKey: string };
  /** Pi credential status/login surface; available without an operator key. */
  readonly providerAuth?: ProviderAuthOperator;
  readonly providerUsage?: ProviderUsageOperator;
  /** Read-only memory from the running host, served only to native loopback clients. */
  readonly memory?: {
    recall(input: { readonly query: string; readonly limit?: number }): Promise<string>;
    context(): string;
  };
  /** Present only on a supervised CLI worker. Keyless endpoints cannot use it. */
  readonly restart?: TuiRestartAuthority;
}

export interface TuiAdapterStartResult {
  readonly url: string;
  readonly baseUrl: string;
  readonly infoUrl: string;
  /** Literal bound endpoint for the private preview capability, never a DNS name. */
  readonly compactionPreviewBaseUrl?: string;
  readonly turnsUrl: string;
  readonly host: string;
  readonly port: number;
  stop(): Promise<void>;
}

const MAX_TURN_BODY_BYTES = 96 * 1024 * 1024;
const MAX_MODEL_CATALOG_PAGE_SIZE = 200;
const DEFAULT_MODEL_CATALOG_PAGE_SIZE = 100;
const MAX_MODEL_CATALOG_RESPONSE_BYTES = 1024 * 1024;
const MAX_MODEL_CATALOG_PROVIDER_BYTES = 256;
const MAX_MODEL_CATALOG_QUERY_BYTES = 512;
const MAX_MODEL_CATALOG_CURSOR_BYTES = 4 * 1024;
const MAX_VERBATIM_BODY_BYTES = 2 * 1024 * 1024;
// `{"idempotencyKey":"","text":""}` is 31 bytes. Each legal decoded
// text/key byte can require a six-byte JSON escape; 31 + 6*(32768+512).
const MAX_CONTEXT_IMPORT_BODY_BYTES = 199_711;
const MAX_VERBATIM_TEXT_CHARACTERS = 200_000;
const MAX_VERBATIM_TEXT_BYTES = 1024 * 1024;
const MAX_LIVE_INPUT_BODY_BYTES = 32 * 1024;
const MAX_PROCESS_JOBS_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_WEB_ATTACHMENTS = 10;
const MAX_WEB_ATTACHMENT_BYTES = 64 * 1024 * 1024;
const MAX_REQUEST_TOOL_ENVIRONMENT_KEYS = 32;
const MAX_REQUEST_TOOL_ENVIRONMENT_VALUE_BYTES = 16 * 1024;
const MAX_REQUEST_TOOL_ENVIRONMENT_TOTAL_BYTES = 64 * 1024;
const MAX_REQUEST_TOOL_ENVIRONMENT_PATHS = 4;
const MAX_CRON_ACTION_BODY_BYTES = 32 * 1024;
const MAX_REPLY_ARTIFACT_ID_BYTES = 128;
const MAX_REPLY_ARTIFACT_CONVERSATION_BYTES = 4 * 1024;
const MAX_MCP_APP_IDENTITY_BYTES = 4 * 1024;
const MAX_MCP_APP_REQUEST_BYTES = 64 * 1024;
const REPLY_ARTIFACT_DRAIN_TIMEOUT_MS = 30_000;
const ALLOWED_ATTACHMENT_MIME_TYPES = new Set(
  DEFAULT_AGENT_ATTACHMENT_MIME_ALLOWLIST.map((mimeType) => mimeType.toLowerCase()),
);

export async function startTuiAdapter(options: TuiAdapterOptions): Promise<TuiAdapterStartResult> {
  if (typeof options.responder?.respond !== "function") {
    throw new TuiAdapterError("invalid_config", "startTuiAdapter requires a responder with respond().");
  }
  const host = options.host ?? DEFAULT_HOST;
  const port = options.port ?? DEFAULT_PORT;
  const basePath = normalizeBasePath(options.basePath ?? DEFAULT_BASE_PATH);
  const processJobsBearer = normalizeOptionalString(options.processJobsBearer);
  const compactionPreviewBearer = normalizeOptionalString(options.compactionPreviewBearer);
  const compactionPreviewProof = options.compactionPreviewProof;
  const validPreviewProof = compactionPreviewProof === undefined || (isCompactionOperationId(compactionPreviewProof.instance)
    && /^[A-Za-z0-9_-]{43}$/u.test(compactionPreviewProof.receiptKey));
  // Public freshness fence, not a credential. Never run a check on a
  // replacement process, even if discovery has not yet noticed the restart.
  const browserInstance = randomUUID();
  let browserOnLoopback = false;
  let previewOnLoopback = false;
  if ((options.processJobs === undefined) !== (processJobsBearer === undefined)) {
    throw new TuiAdapterError(
      "invalid_config",
      "processJobs and processJobsBearer must be configured together.",
    );
  }
  if (options.requestToolEnvironment !== undefined && !isLoopbackHost(host)) {
    throw new TuiAdapterError(
      "unsafe_host",
      "Request tool environment requires a loopback-only TUI adapter bind.",
      { host },
    );
  }
  assertSafeBind(host, options.allowNonLoopback === true, (boundHost) =>
    new TuiAdapterError(
      "unsafe_host",
      "TUI adapter refuses to bind a non-loopback host unless allowNonLoopback is true.",
      { host: boundHost },
    ));

  const app = express();
  const server = createServer(app);
  const activeTurns = new Set<AbortController>();
  const browserTurns = new Set<string>();
  const browserActive = (conversationId: string) => browserTurns.has(conversationId.replace(/#\d{4}-\d{2}-\d{2}$/u, ""));
  const liveInputTargets = new Map<string, LiveInputTarget>();
  let pendingTargetWaiters = 0;
  const settleTarget = (target: LiveInputTarget, runId: string | undefined): void => {
    target.state = runId === undefined ? "closed" : "ready";
    if (runId === undefined) delete target.runId;
    else target.runId = runId;
    for (const waiter of [...target.waiters]) waiter(runId);
  };
  let stopping = false;
  let stopPromise: Promise<void> | undefined;
  const infoPath = `${basePath}/v1/info`;
  const startedAt = new Date(performance.timeOrigin).toISOString();
  const modelsPath = `${basePath}/v1/models`;
  const turnsPath = `${basePath}/v1/turns`;
  const cancelPath = `${basePath}/v1/conversations/:conversationId/cancel`;
  const verbatimPath = `${basePath}/v1/conversations/:conversationId/verbatim`;
  const contextForkPath = `${basePath}/v1/conversations/:conversationId/context-forks`;
  const contextImportPath = `${basePath}/v1/conversations/:conversationId/context-imports`;
  const manualCompactionPath = `${basePath}/v1/conversations/:conversationId/compact`;
  const compactionPreviewPath = `${basePath}/v1/conversations/:conversationId/compactions/:operationId/preview`;
  const liveInputPath = `${basePath}/v1/conversations/:conversationId/live-input`;
  const replyArtifactPath = `${basePath}/v1/conversations/:conversationId/reply-artifacts/:artifactId`;
  const mcpAppPath = `${basePath}/v1/conversations/:conversationId/mcp-apps/:invocationId`;
  const mcpAppRequestPath = `${mcpAppPath}/requests`;
  const askPath = `${basePath}/v1/conversations/:conversationId/ask`;
  const interactionPath = `${basePath}/v1/interactions/:interactionId`;
  const cronOverviewPath = `${basePath}/v1/cron`;
  const cronRunsPath = `${basePath}/v1/cron/jobs/:jobId/runs`;
  const cronRunDetailPath = `${basePath}/v1/cron/jobs/:jobId/runs/:runId`;
  const cronConfigViewPath = `${basePath}/v1/cron/config-view`;
  const cronRunNowPath = `${basePath}/v1/cron/jobs/:jobId/run`;
  const cronEnabledPath = `${basePath}/v1/cron/jobs/:jobId/effective-enabled`;
  const jobsPath = `${basePath}/v1/jobs`;
  const jobPath = `${basePath}/v1/jobs/:jobId`;
  const jobCancelPath = `${basePath}/v1/jobs/:jobId/cancel`;
  const providerAuthPath = `${basePath}/v1/provider-auth`;
  const providerAuthSessionsPath = `${providerAuthPath}/sessions`;
  const providerAuthSessionPath = `${providerAuthSessionsPath}/:sessionId`;
  const providerAuthInputPath = `${providerAuthSessionPath}/input`;
  const providerAuthChecksPath = `${providerAuthPath}/checks`;
  const providerAuthCheckPath = `${providerAuthChecksPath}/:checkId`;

  app.post(`${basePath}/v1/browser/check`, (req: Request, res: Response, next: NextFunction) => {
    res.setHeader("Cache-Control", "private, no-store");
    if (stopping || !options.browserReadiness || !browserOnLoopback || !isLoopbackHost(req.socket.remoteAddress ?? "")
      || !req.headers.host || !isLoopbackHost(req.hostname ?? "") || req.headers.origin !== undefined
      || req.headers["x-mono-browser-instance"] !== browserInstance) {
      res.status(403).json({ error: "browser_check_unavailable" }); return;
    }
    next();
  }, express.raw({ type: "application/json", limit: 32, inflate: false }), (req: Request, res: Response) => {
    if (req.originalUrl.includes("?") || !Buffer.isBuffer(req.body) || !/^[ \n\t\r]*\{[ \n\t\r]*\}[ \n\t\r]*$/u.test(req.body.toString("utf8"))) {
      res.status(400).json({ error: "invalid_browser_check" }); return;
    }
    const controller = new AbortController();
    activeTurns.add(controller);
    res.once("close", () => controller.abort());
    void Promise.resolve().then(async () => {
      if (stopping || !options.browserReadiness || controller.signal.aborted) throw new Error();
      const report = await options.browserReadiness.check(controller.signal);
      res.json(parseBrowserReadiness({ ...report, process: { pid: process.pid, startedAt } }));
    }).catch(() => { res.status(503).json({ error: "browser_check_failed" }); })
      .finally(() => activeTurns.delete(controller));
  }, (_error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    res.status(400).json({ error: "invalid_browser_check" });
  });

  app.get(infoPath, (req, res) => {
    const cronInfo = options.cron === undefined
      ? Promise.resolve({ kind: "absent" } as const)
      : Promise.resolve()
        .then(async () => await options.cron!.overview())
        .then((overview) => ({ kind: "available", overview } as const))
        .catch((error: unknown) => {
          // Cron is an additive capability, never the agent-liveness probe. A
          // stopped registry or failed control store must not turn /v1/info into
          // a 500 that makes the whole agent appear unreachable.
          options.logger?.error?.("Cron operator overview failed during TUI info.", {
            error: errorToMessage(error),
          });
          return { kind: "degraded" } as const;
        });
    void Promise.all([resolveInfo(options.info), cronInfo, describeRestartSupport(options.restart)])
      .then(([info, cronState, restartSupport]) => {
        const build = parseBuildIdentity(info?.build);
        sendBoundedInfo(res, {
          schema: TUI_WIRE_SCHEMA,
          pid: process.pid,
          ...(options.agentSettings === undefined ? {} : { runtimePlatform: process.platform }),
          capabilities: {
            attachments: true,
            ...(typeof options.responder.openReplyArtifact === "function"
              ? { replyAttachments: { version: 1, maxBytes: DEFAULT_AGENT_ATTACHMENT_MAX_BYTES } }
              : {}),
            ...(typeof options.responder.loadMcpApp === "function"
              && typeof options.responder.requestMcpApp === "function"
              ? {
                  mcpApps: {
                    bridgeVersion: 1,
                    versions: MCP_APP_SUPPORTED_VERSIONS,
                    mimeTypes: [MCP_APP_RESOURCE_MIME_TYPE],
                  },
                }
              : {}),
            ...(typeof options.responder.offerLiveInput === "function" ? { liveInput: true } : {}),
            ...(options.processJobWakeAdmission === undefined ? {} : { processJobWakeAdmission: { version: 1 } }),
            ...(typeof options.responder.offerLiveInput === "function"
              && options.responder.liveInputOwnership?.version === 1
              ? { liveInputTargeting: { version: 1 } }
              : {}),
            ...(typeof options.responder.deliverVerbatim === "function" ? { historyAppend: true } : {}),
            ...(typeof options.responder.forkContext === "function"
              ? { contextFork: { version: 1, maxTextBytes: AGENT_CONTEXT_IMPORT_MAX_TEXT_BYTES } } : {}),
            ...(typeof options.responder.importContext === "function"
              ? { contextImport: { version: AGENT_CONTEXT_IMPORT_VERSION, maxTextBytes: AGENT_CONTEXT_IMPORT_MAX_TEXT_BYTES } }
              : {}),
            ...(previewOnLoopback && !stopping
              ? { compactionPreview: { version: 1, ...(compactionPreviewProof === undefined ? {} : { instance: compactionPreviewProof.instance }) } } : {}),
            ...(typeof options.responder.compactConversation === "function" ? { manualCompaction: { version: 1, progress: 1 } } : {}),
            ...(options.interaction === undefined ? {} : { askUser: true }),
            ...(typeof options.interaction?.getAsk === "function" ? { askById: true } : {}),
            ...(cronState.kind === "absent"
              ? {}
              : cronState.kind === "degraded"
                ? { cron: { status: "degraded", read: false, actions: false } }
                : {
                    cron: {
                      status: cronState.overview.degradedReason === undefined ? "ready" : "degraded",
                      read: true,
                      actions: cronState.overview.degradedReason === undefined
                        && cronState.overview.actionsEnabled === true,
                    },
                  }),
            restart: restartSupport,
            ...(options.credentialSetup === undefined ? {} : { credentialSetup: { version: 1, save: true } }),
            ...(options.agentSettings === undefined ? {} : { agentSettings: AGENT_SETTINGS_CLAIM }),
            ...(options.agentSettings?.v2 === undefined ? {} : { agentSettingsV2: { version: 2, groups: options.agentSettings.v2.groups } }),
            ...(options.capabilityActions === undefined ? {} : { capabilityActions: { version: 1, preview: true, save: true } }),
            ...(!browserOnLoopback || stopping || !options.browserIntent ? {} : {
              browserIntent: { version: 1, instance: browserInstance, sourceId: options.browserIntent.sourceId },
              ...(options.browserIntent.runUpload ? { uploadStreams: { version: 1 } } : {}),
            }),
            ...(!browserOnLoopback || stopping || !options.browserIntent?.computerUse ? {} : {
              computerUse: { version: 1, configured: options.browserIntent.computerUse.configured === true },
            }),
            ...(!browserOnLoopback || stopping || options.browserIntent?.agentEntry?.version !== 1 || !options.browserIntent.arm ? {} : {
              agentEntry: { version: 1 },
              ...(options.browserIntent.chromeEntry?.version === 1 ? { chromeEntry: { version: 1 } } : {}),
            }),
            ...(!browserOnLoopback || stopping || !options.browserReadiness ? {} : {
              browserReadiness: { version: 1, instance: browserInstance, sourceId: options.browserReadiness.sourceId },
            }),
            ...(options.capabilitySetup === undefined ? {} : {
              capabilitySetup: { version: 1, read: true, propose: false, apply: false },
            }),
            ...(options.processJobs === undefined || processJobsBearer === undefined ? {} : { jobs: true }),
            ...(options.requestToolEnvironment === undefined ? {} : { toolEnvironment: true }),
            ...(options.modelCatalog === undefined
              ? {}
              : { modelCatalog: { version: 1, maxPageSize: MAX_MODEL_CATALOG_PAGE_SIZE } }),
            ...(options.providerUsage === undefined ? {} : { providerUsage: { version: 1, ...(typeof options.providerUsage.refresh === "function" ? { refresh: true } : {}), ...(typeof options.providerUsage.history === "function" ? { history: { version: 1, ...(typeof options.providerUsage.clearHistory === "function" ? { clear: true } : {}) } } : {}) } }),
            ...(options.providerAuth === undefined
              ? {}
              : {
                  providerAuth: {
                    version: 1,
                    ...(options.providerAuth.checks === undefined ? {} : { checks: { version: 1 } }),
                  },
                }),
          },
          ...(build === undefined ? {} : { build }),
          ...(build === undefined && options.agentSettings === undefined && options.memory === undefined && !browserOnLoopback ? {} : { startedAt }),
          ...(info?.label === undefined ? {} : { label: info.label }),
          ...(info?.model === undefined ? {} : { model: info.model }),
          ...(info?.effort === undefined ? {} : { effort: info.effort }),
          ...(info?.models === undefined || info.models.length === 0 ? {} : { models: info.models }),
          ...(info?.modelOptions === undefined || Object.keys(info.modelOptions).length === 0
            ? {}
            : { modelOptions: info.modelOptions }),
          ...(info?.skills === undefined ? {} : { skills: info.skills }),
          ...(info?.providers === undefined || info.providers.length === 0 ? {} : { providers: info.providers }),
        }, options.logger);
      })
      .catch((error: unknown) => {
        options.logger?.error?.("TUI info provider failed.", { error: errorToMessage(error) });
        sendJsonError(res, 500, error);
      });
  });

  registerCredentialRoutes(app, basePath, options.credentialSetup);

  registerAgentSettingsRoutes(app, basePath, options.agentSettings);
  app.use(`${basePath}/v1/capability-actions`, (_req, res, next) => { res.setHeader("Cache-Control", "private, no-store, max-age=0"); next(); });
  for (const operation of ["read", "preview", "save"] as const) {
    const handler = (req: Request, res: Response): void => {
      res.setHeader("Cache-Control", "private, no-store, max-age=0");
      const service = options.capabilityActions;
      if (service === undefined) { res.status(501).json({ error: { code: "capability_actions_unsupported", message: "Update the agent to enable features from the console." } }); return; }
      if (Object.keys(req.query).length !== 0) { res.status(400).json({ error: { code: "invalid_capability_action", message: "Invalid capability action." } }); return; }
      let work: Promise<unknown>;
      try {
        work = operation === "read" ? service.read().then(parseCapabilityActionsSnapshot)
          : operation === "preview" ? service.preview(parseCapabilityActionInput(req.body)).then(parseCapabilityActionPreview)
          : service.save(parseCapabilityActionSaveInput(req.body)).then(parseCapabilityActionSaved);
      } catch { res.status(400).json({ error: { code: "invalid_capability_action", message: "Invalid capability action." } }); return; }
      void work.then((result) => res.json(result)).catch((error: unknown) => {
        const safe = error instanceof CapabilityActionError ? error : new CapabilityActionError("capability_action_failed", 503);
        res.status(safe.status).json({ error: { code: safe.code, message: safe.message } });
      });
    };
    if (operation === "read") app.get(`${basePath}/v1/capability-actions`, handler);
    else app.post(`${basePath}/v1/capability-actions/${operation}`, express.json({ limit: "1kb", strict: true }), handler, (error: unknown, _req: Request, res: Response, next: NextFunction) => {
      const parser = error as { status?: unknown; type?: unknown } | null;
      if (parser?.status === 413 || parser?.type === "entity.too.large") { next(error); return; }
      // Keep malformed action bodies out of SyntaxError diagnostic responses.
      res.status(400).json({ error: { code: "invalid_capability_action", message: "Invalid capability action." } });
    });
  }

  app.get(`${basePath}/v1/capabilities`, (req, res) => {
    res.setHeader("Cache-Control", "private, no-store, max-age=0");
    if (options.capabilitySetup === undefined) {
      res.status(501).json({ error: { code: "capabilities_unsupported", message: "This agent version does not report capabilities." } });
      return;
    }
    void options.capabilitySetup.read()
      .then((snapshot) => res.json(parseCapabilitySetupSnapshot(snapshot)))
      .catch(() => {
        // Deliberately do not log arbitrary service/decoder diagnostics or config.
        options.logger?.error?.("TUI capability validation failed.", { error: "capabilities_unavailable" });
        res.status(503).json({ error: { code: "capabilities_unavailable", message: "Capability validation is unavailable. Run mono-agent validate in the agent folder." } });
      });
  });

  // The host commits exit disposition synchronously BEFORE a 202 can be written.
  app.post(`${basePath}/v1/restart`, express.json({ limit: "4kb", strict: true }), (req, res) => {
    if (req.body === null || typeof req.body !== "object" || Array.isArray(req.body) || Object.keys(req.body as object).length !== 0) {
      res.status(400).json({ error: { code: "invalid_request", message: "Restart requires an empty JSON object." } });
      return;
    }
    const authority = options.restart;
    if (authority === undefined) {
      res.status(409).json({ error: { code: "restart_unsupported", message: "Agent is not a supervised worker." } });
      return;
    }
    // Capture callbacks without relying on a receiver; injected authorities may
    // be prototype methods and must bind their own state explicitly.
    const verify = (authority.verifyFresh ?? authority.verify).bind(authority);
    const accept = authority.accept.bind(authority);
    const identity = authority.processIdentity.bind(authority);
    const beginStop = authority.beginStop.bind(authority);
    // Fit the app's 8.5 s inspection/preparation budget inside the web
    // console's 10 s upstream request timeout, leaving time to write the receipt.
    void boundedRestartVerify(verify, 9_000).then((support) => {
      if (res.destroyed || res.closed) return;
      const result = accept(support);
      if (result.kind === "refused") {
        res.status(409).json({ error: { code: "restart_unsupported", message: restartReason(result.reason) } });
        return;
      }
      if (result.kind === "conflict") {
        res.status(409).json({ error: { code: "restart_in_progress", message: "Agent restart is already in progress." }, operation: { id: result.operationId } });
        return;
      }
      const id = result.operationId;
      // Acceptance cannot be rolled back if the client disappears. Either a
      // finished response or a bounded timer begins the one host-owned stop.
      scheduleRestartStop(res, () => beginStop(id));
      res.status(202).json({ operation: { id }, process: identity() });
    }).catch((error: unknown) => {
      options.logger?.error?.("Restart verification failed.", { error: errorToMessage(error) });
      if (!res.headersSent && !res.destroyed) {
        res.status(409).json({ error: { code: "restart_unsupported", message: "Supervisor verification failed." } });
      }
    });
  });

  app.get(modelsPath, (req, res, next) => {
    if (options.modelCatalog === undefined) {
      sendJsonError(res, 404, new TuiAdapterError("invalid_request", "The model catalog is unavailable."));
      return;
    }
    let request: TuiModelCatalogRequest;
    try {
      request = normalizeModelCatalogRequest(req);
    } catch (error) {
      next(error);
      return;
    }
    let page: TuiModelCatalogPage;
    try {
      // The catalog is a trust boundary only in the sense that the provider is
      // host-owned; a throwing supplier must still fail as a server error
      // rather than silently serving an empty catalog (see the "totality"
      // contract in the composition layer — that layer never throws).
      page = options.modelCatalog(request);
    } catch (error) {
      next(error);
      return;
    }
    try {
      sendBoundedModelCatalog(res, page);
    } catch (error) {
      next(error);
    }
  });

  app.get(jobsPath, (req, res, next) => {
    if (!authorize(req, res, processJobsBearer)) return;
    if (options.processJobs === undefined || processJobsBearer === undefined) {
      sendJsonError(res, 404, new TuiAdapterError("invalid_request", "Process jobs are unavailable."));
      return;
    }
    void options.processJobs.list()
      .then((jobs) => sendBoundedJobs(res, jobs))
      .catch(next);
  });

  app.get(jobPath, (req, res, next) => {
    if (!authorize(req, res, processJobsBearer)) return;
    if (options.processJobs === undefined || processJobsBearer === undefined) {
      sendJsonError(res, 404, new TuiAdapterError("invalid_request", "Process jobs are unavailable."));
      return;
    }
    const jobId = normalizeOptionalString(typeof req.params.jobId === "string" ? req.params.jobId : undefined);
    if (jobId === undefined || jobId.length > 256) {
      sendJsonError(res, 400, new TuiAdapterError("invalid_request", "A bounded jobId is required."));
      return;
    }
    const activity = req.query.subagentActivity === "1";
    void (activity ? options.processJobs.get(jobId, { subagentActivity: true }) : options.processJobs.get(jobId))
      .then((job) => {
        if (job === undefined) {
          res.status(404).json({ error: { code: "process_job_not_found", message: "Process job was not found." } });
        } else {
          sendBoundedJob(res, job, activity);
        }
      })
      .catch(next);
  });

  app.post(jobCancelPath, (req, res, next) => {
    if (!authorize(req, res, processJobsBearer)) return;
    if (options.processJobs === undefined || processJobsBearer === undefined) {
      sendJsonError(res, 404, new TuiAdapterError("invalid_request", "Process jobs are unavailable."));
      return;
    }
    const jobId = normalizeOptionalString(typeof req.params.jobId === "string" ? req.params.jobId : undefined);
    if (jobId === undefined || jobId.length > 256) {
      sendJsonError(res, 400, new TuiAdapterError("invalid_request", "A bounded jobId is required."));
      return;
    }
    void options.processJobs.cancel(jobId)
      .then((job) => sendBoundedJob(res, job))
      .catch((error: unknown) => {
        const code = typeof error === "object" && error !== null
          ? (error as { code?: unknown }).code
          : undefined;
        if (code === "process_job_not_found") {
          res.status(404).json({ error: { code, message: errorToMessage(error) } });
        } else if (code === "process_job_conflict") {
          res.status(409).json({ error: { code, message: errorToMessage(error) } });
        } else {
          next(error);
        }
      });
  });

  // Keep the enlarged parser scoped to turn submission. 64 MiB of decoded
  // files expands to about 85.4 MiB in base64, while info/cancel stay bodyless.
  const browserTurnsPath = `${basePath}/v1/browser/turns`;
  const submitTurn = (positive: boolean, streaming = false) => (req: Request, res: Response) => {
    void handleTurn(req, res, positive, streaming).catch((error: unknown) => {
      options.logger?.error?.("TUI turn failed before response.", { error: errorToMessage(error) });
      if (!res.headersSent) {
        sendJsonError(res, error instanceof TuiAdapterError && error.code === "invalid_request" ? 400 : 500, error);
      }
    });
  };
  app.post(turnsPath, express.json({ limit: MAX_TURN_BODY_BYTES }), submitTurn(false));
  // A distinct route fails closed on older servers even for captioned files.
  const uploadPath = `${basePath}/v1/upload-turns`;
  const protectedParser = (limit: number) => express.json({ limit, inflate: false, verify(_req, _res, bytes, encoding) {
    if (encoding !== "utf-8") throw new Error("Expected UTF-8");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    JSON.parse(text);
    if (findDuplicateJsonKeyPaths(text).length) throw new Error("Duplicate dispatch field");
  } });
  app.post(uploadPath, (req: Request, res: Response, next: NextFunction) => {
    res.setHeader("Cache-Control", "private, no-store");
    if (!browserOnLoopback || stopping || !options.browserIntent?.runUpload || req.originalUrl !== uploadPath
      || !isLoopbackHost(req.socket.remoteAddress ?? "") || !req.headers.host || !isLoopbackHost(req.hostname ?? "")
      || req.headers.origin !== undefined || req.headers["x-mono-upload-instance"] !== browserInstance) {
      res.status(400).json({ error: "upload_dispatch_unavailable" }); return;
    }
    next();
  }, protectedParser(3 * 1024 * 1024), (req: Request, res: Response) => {
    const positive = req.headers["x-mono-browser-instance"] !== undefined;
    if (positive && req.headers["x-mono-browser-instance"] !== browserInstance) { res.status(400).end(); return; }
    submitTurn(positive, true)(req, res);
  }, (_error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    res.status(400).json({ error: "invalid_upload_dispatch" });
  });
  app.post(browserTurnsPath, (req: Request, res: Response, next: NextFunction) => {
    res.setHeader("Cache-Control", "private, no-store");
    if (!browserOnLoopback || stopping || !options.browserIntent || req.originalUrl !== browserTurnsPath
      || !isLoopbackHost(req.socket.remoteAddress ?? "") || !req.headers.host || !isLoopbackHost(req.hostname ?? "")
      || req.headers.origin !== undefined || req.headers["x-mono-browser-instance"] !== browserInstance) {
      res.status(400).json({ error: "browser_dispatch_unavailable" }); return;
    }
    next();
  }, protectedParser(MAX_TURN_BODY_BYTES), submitTurn(true),
  (_error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    // Never echo parser diagnostics containing the one-use dispatch ID.
    res.status(400).json({ error: "invalid_browser_dispatch" });
  });

  app.post(cancelPath, (req, res) => {
    const rawConversationId = req.params.conversationId;
    const conversationId = normalizeOptionalString(
      typeof rawConversationId === "string" ? rawConversationId : undefined,
    );
    if (conversationId === undefined) {
      sendJsonError(res, 400, new TuiAdapterError("invalid_request", "conversationId is required."));
      return;
    }
    if (typeof options.responder.cancel !== "function") {
      sendJsonError(res, 501, new TuiAdapterError("invalid_request", "This responder does not support cancel."));
      return;
    }
    options.responder.cancel(conversationId, createChannelUserCancelReason("TUI"));
    options.interaction?.cancelAsks(conversationId);
    res.status(202).json({ cancelled: conversationId });
  });

  app.get(replyArtifactPath, (req, res, next) => {
    if (typeof options.responder.openReplyArtifact !== "function") {
      sendJsonError(res, 404, new TuiAdapterError("invalid_request", "Reply artifacts are unavailable."));
      return;
    }
    const conversationId = normalizeOptionalString(
      typeof req.params.conversationId === "string" ? req.params.conversationId : undefined,
    );
    const artifactId = normalizeOptionalString(
      typeof req.params.artifactId === "string" ? req.params.artifactId : undefined,
    );
    const expectedIntegrityId = normalizeOptionalString(req.header("x-mono-agent-integrity-id"));
    if (
      conversationId === undefined
      || artifactId === undefined
      || Buffer.byteLength(conversationId, "utf8") > MAX_REPLY_ARTIFACT_CONVERSATION_BYTES
      || Buffer.byteLength(artifactId, "utf8") > MAX_REPLY_ARTIFACT_ID_BYTES
    ) {
      sendJsonError(res, 400, new TuiAdapterError("invalid_request", "A valid conversation and artifact id are required."));
      return;
    }
    void options.responder.openReplyArtifact({
      conversationId,
      reference: { scheme: "mono-agent-artifact", id: artifactId },
      ...(expectedIntegrityId === undefined ? {} : { expectedIntegrityId }),
    }).then(async (opened) => {
      setReplyArtifactHeaders(res, opened.attachment);
      let streamed = 0;
      for await (const chunk of opened.body) {
        streamed += chunk.byteLength;
        if (streamed > opened.attachment.sizeBytes) {
          throw new TuiAdapterError("invalid_request", "Reply artifact exceeded its declared size.");
        }
        await writeBinaryChunk(res, chunk);
      }
      if (streamed !== opened.attachment.sizeBytes) {
        throw new TuiAdapterError("invalid_request", "Reply artifact stream ended before its declared size.");
      }
      res.end();
    }).catch((error: unknown) => {
      if (res.headersSent) {
        res.destroy(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      const code = codeOf(error);
      const status = code === "artifact_forbidden" || code === "artifact_missing" || code === "artifact_expired"
        ? 404
        : code === "artifact_integrity_failed" ? 409 : 500;
      sendJsonError(res, status, error);
    }).catch(next);
  });

  app.get(mcpAppPath, (req, res) => {
    if (typeof options.responder.loadMcpApp !== "function") {
      sendJsonError(res, 404, new TuiAdapterError("invalid_request", "MCP Apps are unavailable."));
      return;
    }
    const identity = normalizeMcpAppIdentity(req);
    if (identity === undefined) {
      sendJsonError(res, 400, new TuiAdapterError(
        "invalid_request",
        "A valid conversation, invocation, and connection id are required.",
      ));
      return;
    }
    void options.responder.loadMcpApp(identity).then((resource) => {
      setPrivateMcpAppHeaders(res);
      res.status(200).json(resource);
    }).catch((error: unknown) => sendMcpAppError(res, error));
  });

  app.post(
    mcpAppRequestPath,
    express.json({ limit: MAX_MCP_APP_REQUEST_BYTES, strict: true }),
    (req, res) => {
        if (typeof options.responder.requestMcpApp !== "function") {
        sendJsonError(res, 404, new TuiAdapterError("invalid_request", "MCP Apps are unavailable."));
        return;
      }
      const identity = normalizeMcpAppIdentity(req);
      const body = isRecord(req.body) ? req.body : undefined;
      const method = body?.method;
      const params = body?.params;
      const confirmed = body?.confirmed;
      if (
        identity === undefined
        || (method !== "resources/read"
          && method !== "tools/call"
          && method !== "ui/open-link"
          && method !== "ui/update-model-context")
        || (confirmed !== undefined && typeof confirmed !== "boolean")
      ) {
        sendJsonError(res, 400, new TuiAdapterError("invalid_request", "The MCP App bridge request is invalid."));
        return;
      }
      void options.responder.requestMcpApp({
        ...identity,
        method,
        ...(params === undefined ? {} : { params }),
        ...(confirmed === undefined ? {} : { confirmed }),
      }).then((result) => {
        setPrivateMcpAppHeaders(res);
        res.status(200).json({ result });
      }).catch((error: unknown) => sendMcpAppError(res, error));
    },
  );

  app.post(verbatimPath, express.json({ limit: MAX_VERBATIM_BODY_BYTES, strict: true }), (req, res, next) => {
    let body: NormalizedVerbatimBody;
    try {
      body = normalizeVerbatimBody(req.params.conversationId, req.body);
    } catch (error) {
      next(error);
      return;
    }
    if (typeof options.responder.deliverVerbatim !== "function") {
      sendJsonError(
        res,
        501,
        new TuiAdapterError("invalid_request", "This responder does not support history append."),
      );
      return;
    }
    void options.responder.deliverVerbatim(body.conversationId, body.text, {
      idempotencyKey: body.idempotencyKey,
    }).then(() => {
      res.status(200).json({ recorded: true, conversationId: body.conversationId });
    }).catch(next);
  });

  app.post(
    contextForkPath,
    (_req, res, next) => {
      res.setHeader("Cache-Control", "private, no-store, max-age=0");
      next();
    },
    express.json({ limit: "96kb", strict: true }),
    async (req, res) => {
      const parent = req.params.conversationId;
      if (typeof options.responder.forkContext !== "function") {
        res.status(501).json({ status: "failed", reason: "unsupported" });
        return;
      }
      if (typeof parent !== "string" || !isAgentContextForkRequest(parent, req.body)) {
        res.status(400).json({ status: "failed", reason: "invalid_request" });
        return;
      }
      const controller = new AbortController();
      const onClose = () => { if (!res.writableFinished) controller.abort(); };
      activeTurns.add(controller);
      res.on("close", onClose);
      try {
        const result = await options.responder.forkContext(parent, req.body, controller.signal);
        if (!isAgentContextForkResult(result)) throw new Error("Invalid fork receipt");
        const status = result.status !== "failed" ? 200 : result.reason === "unsupported" ? 501
          : result.reason === "invalid_request" ? 400 : result.reason === "conflict_not_empty" ? 409
          : result.reason === "storage_failed" || result.reason === "summary_failed" ? 500 : 422;
        // A fork mutation is keyless, but reading retained web history is not.
        // Only the private preview client opts in; older clients require the
        // original closed receipt. Never attach credentials to the fork body.
        if (result.status !== "failed" && result.text !== undefined) {
          const { text: _text, ...receipt } = result;
          const challenge = req.header(COMPACTION_PREVIEW_CHALLENGE_HEADER);
          const bearer = readAuthorizationBearer(req.header("authorization"));
          const child = req.body.childConversationId;
          if (!previewOnLoopback || stopping || !compactionPreviewBearer || !bearer || !bearerTokensEqual(bearer, compactionPreviewBearer)
            || !isCompactionOperationId(challenge) || ![parent, child].every(id => id.startsWith("web:") && id.length > 4 && !id.includes("#"))) {
            res.status(200).json(receipt);
            return;
          }
          const body = JSON.stringify(result);
          if (compactionPreviewProof) res.setHeader(COMPACTION_PREVIEW_RECEIPT_HEADER,
            compactionPreviewReceipt(compactionPreviewProof.receiptKey, compactionPreviewProof.instance, challenge, parent, `fork:${child}`, body));
          res.status(200).type("application/json").end(body);
          return;
        }
        res.status(status).json(result);
      } catch (error) {
        // Admission wrappers may reject before the harness can return a receipt.
        const cancelled = isAgentResponseCancelledError(error) || controller.signal.aborted;
        res.status(cancelled ? 422 : 500).json({ status: "failed", reason: cancelled ? "cancelled" : "storage_failed" });
      } finally {
        res.off("close", onClose);
        activeTurns.delete(controller);
      }
    },
  );

  app.post(
    contextImportPath,
    (_req, res, next) => {
      res.setHeader("Cache-Control", "private, no-store, max-age=0");
      next();
    },
    express.json({ limit: MAX_CONTEXT_IMPORT_BODY_BYTES, strict: true }),
    (req, res, next) => {
        if (typeof options.responder.importContext !== "function") {
        sendContextImportError(
          res,
          501,
          "context_import_unsupported",
          "This responder does not support canonical context import.",
          "unsupported",
        );
        return;
      }
      let normalized: { readonly conversationId: string; readonly request: AgentContextImportRequest };
      try {
        normalized = normalizeContextImportBody(req.params.conversationId, req.body);
      } catch (error) {
        next(error);
        return;
      }
      void options.responder.importContext(normalized.conversationId, normalized.request).then((result) => {
        res.setHeader("Cache-Control", "private, no-store, max-age=0");
        if (result.status === "conflict") {
          sendContextImportError(
            res,
            409,
            "context_import_conflict",
            "Canonical context import conflicts with existing history.",
            result.reason,
          );
          return;
        }
        res.status(200).json({ imported: true, status: result.status, conversationId: normalized.conversationId });
      }).catch((error: unknown) => {
        options.logger?.error?.("TUI context import failed.", { error: errorToMessage(error) });
        sendContextImportError(
          res,
          500,
          "context_import_failed",
          "Canonical context import failed.",
          "operation_failed",
        );
      });
    },
  );

  app.post(manualCompactionPath, express.json({ limit: "1kb", strict: true }), (req, res) => {
    res.setHeader("Cache-Control", "private, no-store, max-age=0");
    const id = req.params.conversationId;
    if (typeof id !== "string" || id.length === 0 || id.includes("\0")
      || Buffer.byteLength(id, "utf8") > 4096
      || typeof req.body !== "object" || req.body === null || Array.isArray(req.body)
      || Object.keys(req.body as object).some((key) => key !== "model" && key !== "context1M")) {
      res.status(400).json({ error: { code: "invalid_compaction_request", message: "A conversation id and an object with optional model/context1M are required." } });
      return;
    }
    // Optional: the same model selection a turn on this conversation carries.
    const context1M = (req.body as { context1M?: unknown }).context1M;
    if (context1M !== undefined && typeof context1M !== "boolean") {
      res.status(400).json({ error: { code: "invalid_compaction_request", message: "context1M must be boolean." } }); return;
    }
    const model = (req.body as { model?: unknown }).model;
    if (model !== undefined && (typeof model !== "string" || model.trim().length === 0
      || Buffer.byteLength(model, "utf8") > 256)) {
      res.status(400).json({ error: { code: "invalid_compaction_request", message: "model must be a non-empty model reference." } });
      return;
    }
    if (typeof options.responder.compactConversation !== "function") {
      res.status(501).json({ error: { code: "compaction_unsupported", message: "This agent does not support manual compaction." } });
      return;
    }
    const controller = new AbortController();
    const progressRequested = req.header("accept") === COMPACTION_PROGRESS_MEDIA_TYPE;
    res.vary("Accept");
    const onClose = () => { if (!res.writableFinished) controller.abort(); };
    activeTurns.add(controller);
    res.on("close", onClose);
    let observedOperationId: string | undefined;
    let lastSequence = 0;
    let settling = false;
    const onProgress = (value: unknown) => {
      if (settling || controller.signal.aborted || res.writableNeedDrain) return;
      const progress = parseCompactionProgress(value);
      if (!progress || (observedOperationId !== undefined && observedOperationId !== progress.operationId)
        || progress.sequence <= lastSequence) return;
      observedOperationId = progress.operationId;
      lastSequence = progress.sequence;
      if (!res.headersSent) res.status(200).type(COMPACTION_PROGRESS_MEDIA_TYPE);
      // Small, bounded frames are best effort. Never await a slow observer.
      res.write(`${JSON.stringify({ kind: "progress", progress })}\n`);
    };
    const compactionOptions = model === undefined && context1M === undefined ? undefined
      : { ...(model === undefined ? {} : { model }), ...(context1M === undefined ? {} : { context1M }) };
    void Promise.resolve().then(() => progressRequested
      ? options.responder.compactConversation!(id, compactionOptions, controller.signal, onProgress)
      : options.responder.compactConversation!(id, compactionOptions, controller.signal)).then((result) => {
      settling = true;
      if (controller.signal.aborted) return;
      const status = ["succeeded", "skipped", "failed"].includes(result.status) ? result.status : "failed";
      const outcome = {
        status,
        trigger: "manual",
        operationId: typeof result.operationId === "string" ? result.operationId.slice(0, 128) : "",
        ...(result.reason !== undefined || status === "failed" ? manualCompactionDiagnostic(result) : {}),
        ...(typeof result.tokensBefore === "number" && Number.isFinite(result.tokensBefore) && result.tokensBefore >= 0 ? { tokensBefore: result.tokensBefore } : {}),
        ...(typeof result.tokensAfter === "number" && Number.isFinite(result.tokensAfter) && result.tokensAfter >= 0 ? { tokensAfter: result.tokensAfter } : {}),
        tokenCountsExact: result.tokenCountsExact === true,
        ...(isAgentCompactionAccounting(result.accounting) ? { accounting: result.accounting } : {}),
        ...(status === "succeeded" && isCompactionOperationId(result.operationId) && result.previewSupported === true ? { previewSupported: true } : {}),
      };
      if (progressRequested) {
        if (!res.headersSent) res.status(200).type(COMPACTION_PROGRESS_MEDIA_TYPE);
        res.end(`${JSON.stringify({ kind: "outcome", outcome })}\n`);
      } else res.status(200).json(outcome);
    }).catch((error: unknown) => {
      settling = true;
      if (controller.signal.aborted) return;
      const kind = typeof error === "object" && error !== null && "failureKind" in error ? error.failureKind : undefined;
      const busy = kind === "compaction_busy";
      const unsupported = kind === "compaction_unsupported";
      if (unsupported) {
        // Only trusted harness-authored reasons may enter host logs. An arbitrary
        // responder error can carry provider output or conversation content.
        const reason = errorToMessage(error);
        const knownReasons = [
          "Manual compaction needs a durable session.",
          "Manual compaction is unavailable for this conversation's model.",
          "The history store cannot report the session model binding.",
          "The runtime cannot compact a durable session.",
        ];
        options.logger?.warn?.("TUI manual compaction unsupported.", {
          reason: knownReasons.includes(reason) ? reason : "unknown",
        });
      } else if (!busy) {
        // Host-side diagnostics only; the response stays generic.
        options.logger?.error?.("TUI manual compaction failed.", { reason: "provider_error" });
      }
      const httpStatus = busy ? 409 : unsupported ? 501 : 500;
      const payload = { error: {
        code: busy ? "compaction_busy" : unsupported ? "compaction_unsupported" : "compaction_failed",
        message: busy ? "This conversation is busy; wait for the turn to finish." : unsupported
          ? "Manual compaction is unavailable for this agent." : "Context compaction failed.",
      } };
      if (res.headersSent) res.end(`${JSON.stringify({ kind: "error", httpStatus, ...payload })}\n`);
      else res.status(httpStatus).json(payload);
    }).finally(() => {
      activeTurns.delete(controller);
      res.off("close", onClose);
    });
  });

  app.get(compactionPreviewPath, (req, res) => {
    res.setHeader("Cache-Control", "private, no-store, max-age=0, no-transform");
    res.setHeader("X-Content-Type-Options", "nosniff");
    const unavailable = () => res.status(404).json({ error: { code: "compaction_preview_unavailable", message: "Saved summary is unavailable." } });
    if (!previewOnLoopback || stopping || compactionPreviewBearer === undefined || options.responder.getCompactionPreview === undefined) {
      unavailable(); return;
    }
    if (!authorize(req, res, compactionPreviewBearer)) return;
    const id = req.params.conversationId, operationId = req.params.operationId;
    // The preview capability is scoped to the web conversation plane.
    if (typeof id !== "string" || !id.startsWith("web:") || id.length <= 4 || id.includes("#") || id.includes("\0")
      || Buffer.byteLength(id) > AGENT_CONTEXT_IMPORT_MAX_CONVERSATION_ID_BYTES || !isCompactionOperationId(operationId)) {
      unavailable(); return;
    }
    const challenge = req.header(COMPACTION_PREVIEW_CHALLENGE_HEADER);
    if (compactionPreviewProof !== undefined && !isCompactionOperationId(challenge)) { unavailable(); return; }
    void Promise.resolve().then(() => options.responder.getCompactionPreview!(id, operationId)).then((preview) => {
      if (!previewOnLoopback || stopping || !preview || typeof preview.text !== "string" || !preview.text.trim() || typeof preview.redacted !== "boolean"
        || Buffer.byteLength(preview.text) > MAX_COMPACTION_PREVIEW_BYTES) { unavailable(); return; }
      // Do not generate an ETag (including one derived from retained text).
      const body = JSON.stringify({ text: preview.text, redacted: preview.redacted });
      if (compactionPreviewProof && challenge) res.setHeader(COMPACTION_PREVIEW_RECEIPT_HEADER,
        compactionPreviewReceipt(compactionPreviewProof.receiptKey, compactionPreviewProof.instance, challenge, id, operationId, body));
      res.status(200).type("application/json").end(body);
    }).catch(() => { if (!res.headersSent) unavailable(); });
  });

  async function offerWakeLiveInput(res: Response, body: Record<string, unknown>, request: AgentLiveInputRequest): Promise<void> {
    const token = body.processJobWakeAttempt;
    const boundary = randomUUID();
    const fenced = token !== undefined || (request.deliveryKey?.startsWith("process-job:") === true
      && options.processJobWakeAdmission !== undefined);
    if (stopping) throw new TuiAdapterError("invalid_request", "Process-job wake admission is unavailable.");
    if (fenced && (options.processJobWakeAdmission === undefined
      || !await options.processJobWakeAdmission.claim(request.deliveryKey!, typeof token === "string" ? token : "", boundary))) {
      throw new TuiAdapterError("invalid_request", "Process-job wake admission is unavailable.");
    }
    if (stopping) {
      if (fenced) await options.processJobWakeAdmission!.release(request.deliveryKey!, typeof token === "string" ? token : "", boundary);
      throw new TuiAdapterError("invalid_request", "Process-job wake admission is unavailable.");
    }
    // A persisted wake claim may have yielded since the route checked.
    const offerInput = () => browserActive(request.conversationId)
      ? { status: "unavailable" as const, reason: "inactive" as const }
      : options.responder.offerLiveInput!(request);
    const offer = fenced && options.processJobWakeAdmission?.offerClaimedLiveInput
      ? options.processJobWakeAdmission.offerClaimedLiveInput(request.deliveryKey!, typeof token === "string" ? token : "", boundary, offerInput)
      : offerInput();
    const settlement = offer.status === "unavailable" ? offer : await offer.settled.catch(() => ({
      status: "uncertain" as const, reason: "delivery_uncertain" as const,
    }));
    if (fenced && (settlement.status === "unavailable" || settlement.status === "requeue")) {
      if (!await options.processJobWakeAdmission!.release(request.deliveryKey!, typeof token === "string" ? token : "", boundary)) {
        throw new TuiAdapterError("invalid_request", "Process-job wake release is unavailable.");
      }
    }
    if (!res.writableEnded) res.status(200).json(settlement);
  }

  app.post(liveInputPath, express.json({ limit: MAX_LIVE_INPUT_BODY_BYTES, strict: true }), (req, res, next) => {
    const conversationId = normalizeOptionalString(
      typeof req.params.conversationId === "string" ? req.params.conversationId : undefined,
    );
    const body = typeof req.body === "object" && req.body !== null
      ? req.body as Record<string, unknown>
      : {};
    if (
      conversationId === undefined
      || typeof body.id !== "string"
      || body.id.trim().length === 0
      || typeof body.text !== "string"
      || body.text.trim().length === 0
      || body.text.length > AGENT_LIVE_INPUT_MAX_CHARACTERS
      || typeof body.receivedAt !== "string"
      || Number.isNaN(Date.parse(body.receivedAt))
      || (body.deliveryKey !== undefined
        && (typeof body.deliveryKey !== "string"
          || body.deliveryKey.trim().length === 0
          || body.deliveryKey.length > 1_024))
      || (body.processJobWakeAttempt !== undefined
        && (!validWakeAttempt(body.processJobWakeAttempt) || typeof body.deliveryKey !== "string"))
      || (body.targetTurnId !== undefined
        && (typeof body.targetTurnId !== "string" || body.targetTurnId.trim().length === 0 || body.targetTurnId.length > 4_096))
      || (body.targetRunId !== undefined
        && (typeof body.targetRunId !== "string" || body.targetRunId.trim().length === 0 || body.targetRunId.length > 4_096))
    ) {
      next(new TuiAdapterError(
        "invalid_request",
        `Live input requires id, receivedAt, and 1-${String(AGENT_LIVE_INPUT_MAX_CHARACTERS)} text characters.`,
      ));
      return;
    }
    if (typeof options.responder.offerLiveInput !== "function") {
      res.status(200).json({ status: "unavailable", reason: "unsupported" });
      return;
    }
    // No steering into browser turns, even without a target or via a wake.
    if (browserActive(conversationId)) {
      res.status(200).json({ status: "unavailable", reason: "inactive" }); return;
    }
    const inputId = body.id as string;
    const inputText = body.text as string;
    const receivedAt = body.receivedAt as string;
    const targetTurnId = typeof body.targetTurnId === "string" ? body.targetTurnId : undefined;
    const explicitRunId = typeof body.targetRunId === "string" ? body.targetRunId : undefined;
    if (targetTurnId !== undefined) {
      const target = liveInputTargets.get(liveInputTargetKey(conversationId, targetTurnId));
      if (target === undefined || target.state === "closed") {
        res.status(200).json({ status: "unavailable", reason: "inactive" });
        return;
      }
      const offerToTarget = (runId: string | undefined): void => {
        if (res.writableEnded || res.destroyed) return;
        if (runId === undefined || (explicitRunId !== undefined && explicitRunId !== runId)) {
          res.status(200).json({ status: "unavailable", reason: "inactive" });
          return;
        }
        try {
          void offerWakeLiveInput(res, body, {
            conversationId,
            id: inputId,
            text: inputText,
            ...(typeof body.ownerText === "string" && body.ownerText.length <= inputText.length
              ? { ownerText: body.ownerText } : {}),
            receivedAt,
            targetRunId: runId,
            ...(typeof body.deliveryKey === "string" ? { deliveryKey: body.deliveryKey } : {}),
          }).catch(next);
        } catch (error) {
          next(error);
        }
      };
      if (target.state === "ready") {
        offerToTarget(target.runId);
        return;
      }
      if (target.waiters.size >= MAX_TARGET_WAITERS_PER_OPERATION || pendingTargetWaiters >= MAX_TARGET_WAITERS_GLOBAL) {
        res.status(200).json({ status: "unavailable", reason: "full" });
        return;
      }
      pendingTargetWaiters += 1;
      let detached = false;
      let timer: NodeJS.Timeout | undefined;
      const abort = (): void => { detach(); };
      const settle: LiveInputTargetWaiter = (runId) => {
        detach();
        offerToTarget(runId);
      };
      const detach = (): void => {
        if (detached) return;
        detached = true;
        if (timer !== undefined) clearTimeout(timer);
        req.off("aborted", abort);
        res.off("close", abort);
        target.waiters.delete(settle);
        pendingTargetWaiters -= 1;
      };
      target.waiters.add(settle);
      timer = setTimeout(() => { settle(undefined); }, TARGET_WAITER_TIMEOUT_MS);
      timer.unref?.();
      req.once("aborted", abort);
      res.once("close", abort);
      return;
    }
    void offerWakeLiveInput(res, body, {
      conversationId,
      id: inputId,
      text: inputText,
      ...(typeof body.ownerText === "string" && body.ownerText.length <= inputText.length ? { ownerText: body.ownerText } : {}),
      receivedAt,
      ...(explicitRunId === undefined ? {} : { targetRunId: explicitRunId }),
      ...(typeof body.deliveryKey === "string" ? { deliveryKey: body.deliveryKey } : {}),
    }).catch(next);
  });

  app.get(askPath, (req, res) => {
    const conversationId = normalizeOptionalString(
      typeof req.params.conversationId === "string" ? req.params.conversationId : undefined,
    );
    if (conversationId === undefined) {
      sendJsonError(res, 400, new TuiAdapterError("invalid_request", "conversationId is required."));
      return;
    }
    void Promise.resolve(options.interaction?.getPendingAsk(conversationId))
      .then((ask) => res.status(200).json({ ask: ask ?? null }))
      .catch((error: unknown) => sendJsonError(res, 500, error));
  });

  app.post(askPath, express.json({ limit: "64kb" }), (req, res) => {
    const conversationId = normalizeOptionalString(
      typeof req.params.conversationId === "string" ? req.params.conversationId : undefined,
    );
    const body = typeof req.body === "object" && req.body !== null ? req.body as Record<string, unknown> : {};
    if (
      conversationId === undefined
      || typeof body.interactionId !== "string"
      || !Array.isArray(body.answers)
      || options.interaction === undefined
    ) {
      sendJsonError(res, 400, new TuiAdapterError("invalid_request", "A supported interactionId and answers are required."));
      return;
    }
    void Promise.resolve(options.interaction.submitAskAnswers({
      conversationId,
      interactionId: body.interactionId,
      answers: body.answers as readonly ChannelAskAnswer[],
    })).then((result) => {
      res.status(200).json(result);
    }).catch((error: unknown) => sendJsonError(res, 500, error));
  });

  app.get(interactionPath, (req, res) => {
    const interactionId = normalizeOptionalString(
      typeof req.params.interactionId === "string" ? req.params.interactionId : undefined,
    );
    if (interactionId === undefined) {
      sendJsonError(res, 400, new TuiAdapterError("invalid_request", "interactionId is required."));
      return;
    }
    if (typeof options.interaction?.getAsk !== "function") {
      sendJsonError(res, 501, new TuiAdapterError("invalid_request", "Exact interaction lookup is unsupported."));
      return;
    }
    void Promise.resolve(options.interaction.getAsk(interactionId))
      .then((ask) => res.status(200).json({ ask: ask ?? null }))
      .catch((error: unknown) => sendJsonError(res, 500, error));
  });

  app.get(cronOverviewPath, (req, res, next) => {
    if (options.cron === undefined) {
      sendJsonError(res, 404, new CronOperatorError("unavailable", "Cron operator capability is unavailable.", 404));
      return;
    }
    void Promise.resolve(options.cron.overview())
      .then((overview) => sendBoundedCronJson(res, 200, parseCronOperatorOverview(overview)))
      .catch(next);
  });

  app.get(cronRunsPath, (req, res, next) => {
    if (options.cron === undefined) {
      sendJsonError(res, 404, new CronOperatorError("unavailable", "Cron operator capability is unavailable.", 404));
      return;
    }
    try {
      const jobId = cronJobId(req.params.jobId);
      const rawLimit = typeof req.query.limit === "string" ? Number(req.query.limit) : 50;
      if (!Number.isSafeInteger(rawLimit) || rawLimit < 1 || rawLimit > MAX_CRON_OPERATOR_RUN_PAGE) {
        throw new CronOperatorError(
          "invalid_request",
          `limit must be 1-${String(MAX_CRON_OPERATOR_RUN_PAGE)}.`,
          400,
        );
      }
      const before = typeof req.query.before === "string" && req.query.before.length > 0
        ? req.query.before
        : undefined;
      if (before !== undefined && Buffer.byteLength(before, "utf8") > 4_096) {
        throw new CronOperatorError("invalid_request", "before cursor is too large.", 400);
      }
      void Promise.resolve(options.cron.runs({ jobId, limit: rawLimit, ...(before === undefined ? {} : { before }) }))
        .then((page) => sendBoundedCronJson(res, 200, parseCronOperatorRunPage(page)))
        .catch(next);
    } catch (error) {
      next(error);
    }
  });

  app.get(cronRunDetailPath, (req, res, next) => {
    if (options.cron === undefined) {
      sendJsonError(res, 404, new CronOperatorError("unavailable", "Cron operator capability is unavailable.", 404));
      return;
    }
    try {
      const jobId = cronJobId(req.params.jobId);
      const runId = cronRunId(req.params.runId);
      void Promise.resolve(options.cron.run({ jobId, runId }))
        .then((run) => sendBoundedCronJson(res, 200, { run: parseCronOperatorRunDetail(run) }))
        .catch(next);
    } catch (error) {
      next(error);
    }
  });

  app.get(cronConfigViewPath, (req, res, next) => {
    if (options.cron === undefined) {
      sendJsonError(res, 404, new CronOperatorError("unavailable", "Cron operator capability is unavailable.", 404));
      return;
    }
    void Promise.resolve(options.cron.configView())
      .then((configView) => res.status(200).json({ configView }))
      .catch(next);
  });

  app.post(cronRunNowPath, express.json({ limit: MAX_CRON_ACTION_BODY_BYTES, strict: true }), (req, res, next) => {
    if (options.cron === undefined) {
      sendJsonError(res, 404, new CronOperatorError("unavailable", "Cron operator capability is unavailable.", 404));
      return;
    }
    try {
      const jobId = cronJobId(req.params.jobId);
      const action = cronActionInput(req.body);
      void Promise.resolve(options.cron.runNow(jobId, action))
        .then((result) => sendCronMutation(res, result))
        .catch(next);
    } catch (error) {
      next(error);
    }
  });

  app.post(cronEnabledPath, express.json({ limit: MAX_CRON_ACTION_BODY_BYTES, strict: true }), (req, res, next) => {
    if (options.cron === undefined) {
      sendJsonError(res, 404, new CronOperatorError("unavailable", "Cron operator capability is unavailable.", 404));
      return;
    }
    try {
      const jobId = cronJobId(req.params.jobId);
      if (!isRecord(req.body) || typeof req.body.enabled !== "boolean") {
        throw new CronOperatorError("invalid_request", "enabled must be a boolean.", 400);
      }
      const action = cronActionInput(req.body);
      void Promise.resolve(options.cron.setEffectiveEnabled(jobId, req.body.enabled, action))
        .then((result) => sendCronMutation(res, result))
        .catch(next);
    } catch (error) {
      next(error);
    }
  });

  const requireProviderAuth = (req: Request, res: Response): ProviderAuthOperator | undefined => {
    if (options.providerAuth === undefined) {
      sendJsonError(res, 404, new TuiAdapterError("invalid_request", "Provider authentication is unavailable."));
      return undefined;
    }
    return options.providerAuth;
  };
  const sendProviderAuth = (res: Response, status: number, body: unknown) => {
    res.setHeader("Cache-Control", "private, no-store, max-age=0");
    res.status(status).json(body);
  };

  const memoryPath = `${basePath}/v1/memory`;
  const memory = options.memory;
  app.use(memoryPath, (req, res, next) => {
    res.setHeader("Cache-Control", "private, no-store");
    // These are keyless native reads of private data, not a browser or LAN API.
    if (req.headers.origin !== undefined || !isLoopbackHost(req.socket.remoteAddress ?? "")
      || !req.headers.host || !isLoopbackHost(req.hostname)) {
      res.status(403).json({ error: "memory_requires_native_loopback" });
      return;
    }
    if (memory === undefined) {
      res.status(501).json({ error: "memory_unavailable" });
      return;
    }
    next();
  });
  if (memory !== undefined) {
    app.post(`${memoryPath}/recall`, express.json({ limit: 16 * 1024, strict: true, inflate: false }), async (req, res) => {
      const body: unknown = req.body;
      if (typeof body !== "object" || body === null || Array.isArray(body)
        || Object.keys(body).some((key) => key !== "query" && key !== "limit")) {
        res.status(400).json({ error: "memory_invalid_recall" });
        return;
      }
      const { query, limit } = body as Record<string, unknown>;
      if (typeof query !== "string" || !query.trim() || Buffer.byteLength(query, "utf8") > 2048
        || (limit !== undefined && (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 50))) {
        res.status(400).json({ error: "memory_invalid_recall" });
        return;
      }
      try {
        res.json({ text: await memory.recall({ query: query.trim(), ...(limit === undefined ? {} : { limit }) }) });
      } catch {
        res.status(503).json({ error: "memory_recall_unavailable" });
      }
    });
    app.get(`${memoryPath}/context`, (_req, res) => {
      try {
        res.json({ text: memory.context() });
      } catch {
        res.status(503).json({ error: "memory_context_unavailable" });
      }
    });
  }

  app.use(`${basePath}/v1/provider-usage`, (_req, res, next) => {
    res.setHeader("Cache-Control", "private, no-store, max-age=0");
    next();
  });
  app.post(`${basePath}/v1/provider-usage/refresh`, express.json({ limit: 1024, strict: true }), (req, res, next) => {
    if (typeof options.providerUsage?.refresh !== "function") { res.status(409).json({ error: "provider_usage_refresh_unavailable" }); return; }
    const provider = req.query.provider;
    if (Object.keys(req.query).some((key) => key !== "provider") || (provider !== undefined && !isProviderUsageId(provider))
      || req.body === null || typeof req.body !== "object" || Array.isArray(req.body) || Object.keys(req.body).length !== 0) {
      res.status(400).json({ error: "invalid_provider_usage_refresh" }); return;
    }
    void options.providerUsage.refresh(provider).then((snapshot) => res.json(parseProviderUsageSnapshot(snapshot))).catch(next);
  });

  app.use(`${basePath}/v1/provider-usage/history`, (req, res, next) => {
    // Native operator clients have no browser Origin; reject a foreign browser.
    if (req.headers.origin !== undefined && req.headers.origin !== `${req.protocol}://${req.get("host")}`) {
      res.status(403).json({ error: "origin_forbidden" }); return;
    }
    next();
  });
  app.get(`${basePath}/v1/provider-usage/history`, (req, res, next) => {
    if (typeof options.providerUsage?.history !== "function") { res.status(409).json({ error: "provider_usage_history_unavailable" }); return; }
    let query;
    try { query = parseProviderUsageHistoryQuery(req.query); }
    catch { res.status(400).json({ error: "invalid_provider_usage_history" }); return; }
    void options.providerUsage.history(query).then(value => {
      const body = JSON.stringify(parseProviderUsageHistory(value));
      if (Buffer.byteLength(body) > 2 * 1024 * 1024) { res.status(502).json({ error: "provider_usage_history_too_large" }); return; }
      res.type("json").send(body);
    }).catch(next);
  });
  app.delete(`${basePath}/v1/provider-usage/history`, express.json({ limit: 1024, strict: true }), (req, res, next) => {
    if (typeof options.providerUsage?.clearHistory !== "function") { res.status(409).json({ error: "provider_usage_history_clear_unavailable" }); return; }
    const provider = req.query.provider;
    if (Object.keys(req.query).some(key => key !== "provider") || provider !== undefined && !isProviderUsageId(provider)
      || !req.body || typeof req.body !== "object" || Array.isArray(req.body) || Object.keys(req.body).length !== 0) {
      res.status(400).json({ error: "invalid_provider_usage_history_clear" }); return;
    }
    void options.providerUsage.clearHistory(provider).then(() => res.json({})).catch(next);
  });

  app.get(`${basePath}/v1/provider-usage`, (req, res, next) => {
    res.setHeader("Cache-Control", "private, no-store, max-age=0");
    if (options.providerUsage === undefined) { res.status(503).json({ error: "provider_usage_unavailable" }); return; }
    const provider = req.query.provider;
    if (Object.keys(req.query).some((key) => key !== "provider") || (provider !== undefined && !isProviderUsageId(provider))) {
      res.status(400).json({ error: "invalid_provider" }); return;
    }
    void options.providerUsage.snapshot(provider).then((snapshot) => res.json(parseProviderUsageSnapshot(snapshot))).catch(next);
  });

  app.use(providerAuthPath, (_req, res, next) => {
    res.setHeader("Cache-Control", "private, no-store, max-age=0");
    next();
  });

  app.get(providerAuthPath, (req, res, next) => {
    const providerAuth = requireProviderAuth(req, res);
    if (providerAuth === undefined) return;
    void providerAuth.status()
      .then((snapshot) => sendProviderAuth(res, 200, parseProviderAuthStatusSnapshot(snapshot)))
      .catch(next);
  });

  app.post(providerAuthSessionsPath, express.json({ limit: MAX_PROVIDER_AUTH_BODY_BYTES, strict: true }), (req, res, next) => {
    const providerAuth = requireProviderAuth(req, res);
    if (providerAuth === undefined) return;
    let input;
    try {
      input = parseProviderAuthSessionStartInput(req.body);
    } catch (error) {
      next(error);
      return;
    }
    void providerAuth.start(input)
      .then((snapshot) => sendProviderAuth(res, 201, parseProviderAuthSessionSnapshot(snapshot)))
      .catch(next);
  });

  app.get(providerAuthSessionPath, (req, res, next) => {
    const providerAuth = requireProviderAuth(req, res);
    if (providerAuth === undefined) return;
    const sessionId = boundedProviderAuthSessionId(req.params.sessionId);
    if (sessionId === undefined) {
      next(new TuiAdapterError("invalid_request", "A bounded provider auth session id is required."));
      return;
    }
    void providerAuth.get(sessionId).then((snapshot) => {
      if (snapshot === undefined) {
        sendJsonError(res, 404, new ProviderAuthOperationError(
          "provider_auth_not_found",
          "Provider authentication session was not found.",
          404,
        ));
      } else {
        sendProviderAuth(res, 200, parseProviderAuthSessionSnapshot(snapshot));
      }
    }).catch(next);
  });

  app.post(providerAuthInputPath, express.json({ limit: MAX_PROVIDER_AUTH_BODY_BYTES, strict: true }), (req, res, next) => {
    const providerAuth = requireProviderAuth(req, res);
    if (providerAuth === undefined) return;
    const sessionId = boundedProviderAuthSessionId(req.params.sessionId);
    if (sessionId === undefined) {
      next(new TuiAdapterError("invalid_request", "A bounded provider auth session id is required."));
      return;
    }
    let input;
    try {
      input = parseProviderAuthSessionInput(req.body);
    } catch (error) {
      next(error);
      return;
    }
    void providerAuth.submit(sessionId, input)
      .then((snapshot) => sendProviderAuth(res, 200, parseProviderAuthSessionSnapshot(snapshot)))
      .catch(next);
  });

  app.delete(providerAuthSessionPath, (req, res, next) => {
    const providerAuth = requireProviderAuth(req, res);
    if (providerAuth === undefined) return;
    const sessionId = boundedProviderAuthSessionId(req.params.sessionId);
    if (sessionId === undefined) {
      next(new TuiAdapterError("invalid_request", "A bounded provider auth session id is required."));
      return;
    }
    void providerAuth.cancel(sessionId).then(() => {
      res.setHeader("Cache-Control", "private, no-store, max-age=0");
      res.status(204).end();
    }).catch(next);
  });

  app.post(providerAuthChecksPath, express.json({ limit: MAX_PROVIDER_AUTH_BODY_BYTES, strict: true }), (req, res, next) => {
    const providerAuth = requireProviderAuth(req, res);
    if (providerAuth === undefined) return;
    if (providerAuth.checks === undefined) {
      next(new ProviderAuthOperationError("provider_auth_unavailable", "Provider checks are unavailable.", 503));
      return;
    }
    let input;
    try {
      input = parseProviderAuthCheckStartInput(req.body);
    } catch (error) {
      next(error);
      return;
    }
    void providerAuth.checks.start(input)
      .then((snapshot) => sendProviderAuth(res, 201, parseProviderAuthCheckSessionSnapshot(snapshot)))
      .catch(next);
  });

  app.get(providerAuthCheckPath, (req, res, next) => {
    const providerAuth = requireProviderAuth(req, res);
    if (providerAuth === undefined) return;
    if (providerAuth.checks === undefined) {
      next(new ProviderAuthOperationError("provider_auth_unavailable", "Provider checks are unavailable.", 503));
      return;
    }
    const checkId = boundedProviderAuthSessionId(req.params.checkId);
    if (checkId === undefined) {
      next(new TuiAdapterError("invalid_request", "A bounded provider auth check id is required."));
      return;
    }
    void providerAuth.checks.get(checkId).then((snapshot) => {
      if (snapshot === undefined) {
        sendJsonError(res, 404, new ProviderAuthOperationError(
          "provider_auth_not_found",
          "Provider auth check was not found.",
          404,
        ));
      } else {
        sendProviderAuth(res, 200, parseProviderAuthCheckSessionSnapshot(snapshot));
      }
    }).catch(next);
  });

  app.delete(providerAuthCheckPath, (req, res, next) => {
    const providerAuth = requireProviderAuth(req, res);
    if (providerAuth === undefined) return;
    if (providerAuth.checks === undefined) {
      next(new ProviderAuthOperationError("provider_auth_unavailable", "Provider checks are unavailable.", 503));
      return;
    }
    const checkId = boundedProviderAuthSessionId(req.params.checkId);
    if (checkId === undefined) {
      next(new TuiAdapterError("invalid_request", "A bounded provider auth check id is required."));
      return;
    }
    void providerAuth.checks.cancel(checkId).then(() => {
      res.setHeader("Cache-Control", "private, no-store, max-age=0");
      res.status(204).end();
    }).catch(next);
  });

  app.use((error: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) {
      next(error);
      return;
    }
    const parserStatus = (error as { status?: unknown } | null)?.status;
    const parserType = (error as { type?: unknown } | null)?.type;
    if (parserStatus === 413 || parserType === "entity.too.large") {
      sendJsonError(res, 413, error);
      return;
    }
    // 400 only for client mistakes (invalid_request, body-parse SyntaxError);
    // anything else is a server-side failure and must read as one.
    if (error instanceof CronOperatorError) {
      sendJsonError(res, error.status, error);
      return;
    }
    if (error instanceof ProviderAuthOperationError) {
      if (error.retryAfterSeconds !== undefined) {
        res.setHeader("Retry-After", String(error.retryAfterSeconds));
      }
      sendJsonError(res, error.status, error);
      return;
    }
    const isClientError =
      codeOf(error) === "invalid_request" ||
      (error instanceof SyntaxError && (error as { status?: unknown }).status === 400);
    sendJsonError(res, isClientError ? 400 : 500, error);
  });

  const address = await listen(server, port, host, {
    listenFailed: (reason) =>
      new TuiAdapterError("start_failed", "TUI adapter failed to listen.", { reason }),
    noAddress: () => new TuiAdapterError("start_failed", "TUI adapter did not receive a TCP address."),
  });

  async function closeRejectedServer(): Promise<void> {
    stopping = true;
    for (const controller of activeTurns) controller.abort(new Error("TUI adapter rejected its actual bound address."));
    await closeServerBounded(server);
    activeTurns.clear();
  }

  const boundNonLoopback = !isLoopbackHost(address.address);
  if (boundNonLoopback && options.allowNonLoopback !== true) {
    await closeRejectedServer();
    throw new TuiAdapterError(
      "unsafe_host",
      "TUI adapter resolved a loopback host to a non-loopback bind address.",
      { host, boundAddress: address.address, boundPort: address.port },
    );
  }
  if (boundNonLoopback && options.requestToolEnvironment !== undefined) {
    await closeRejectedServer();
    throw new TuiAdapterError(
      "unsafe_host",
      "Request tool environment requires the resolved TUI adapter bind to remain loopback-only.",
      { host, boundAddress: address.address, boundPort: address.port },
    );
  }

  server.on("error", (error) => {
    browserOnLoopback = false;
    previewOnLoopback = false;
    options.onServerError?.(errorToMessage(error));
  });
  browserOnLoopback = !boundNonLoopback && isLoopbackHost(host) && (options.browserReadiness !== undefined || options.browserIntent !== undefined);
  previewOnLoopback = !boundNonLoopback && validPreviewProof && compactionPreviewBearer !== undefined
    && typeof options.responder.getCompactionPreview === "function";
  const boundPort = address.port;
  const url = `http://${hostForUrl(host)}:${boundPort}`;

  async function handleTurn(req: Request, res: Response, positive: boolean, streaming: boolean): Promise<void> {
    const operator = options.browserIntent;
    const upload = streaming && operator?.runUpload && browserOnLoopback
      ? uploadTurnScope(req.body, operator.sourceId, browserInstance) : undefined;
    if ((streaming && !upload) || (!streaming && isRecord(req.body) && req.body.uploadGrant !== undefined)) {
      throw new TuiAdapterError("invalid_request", "Invalid upload dispatch.");
    }
    if (upload) delete req.body.uploadGrant;
    const live = positive && operator && browserOnLoopback && !stopping;
    // Each half present must parse exactly; a malformed half refuses the whole
    // envelope before inference, so a manual selection is never silently lost.
    const scope = live && isRecord(req.body) && req.body.browserIntent !== undefined
      ? browserTurnScope(req.body, operator.sourceId, browserInstance, operator.computerUse !== undefined) : undefined;
    const entry = live && operator.agentEntry?.version === 1 && operator.arm && isRecord(req.body) && req.body.agentEntry !== undefined
      ? agentEntryScope(req.body, operator.sourceId, browserInstance, operator.chromeEntry?.version === 1) : undefined;
    if (positive && ((!scope && !entry) || (isRecord(req.body) && ((req.body.browserIntent !== undefined && !scope)
      || (req.body.agentEntry !== undefined && !entry))))) throw new TuiAdapterError("invalid_request", "Browser dispatch unavailable.");
    const body = normalizeTurnBody(req.body, options.requestToolEnvironment, !!upload);
    const requestId = randomUUID();
    const web = isRecord(body.metadata.web) ? body.metadata.web : undefined;
    if ((!positive && (req.body.browserIntent !== undefined || req.body.agentEntry !== undefined || req.body.browserMode !== undefined || req.headers["x-mono-browser-instance"] !== undefined
        || (isRecord(web?.sharedBrowser) && web.sharedBrowser.schema === 2) || (web !== undefined && (Object.hasOwn(web, "computerUse") || Object.hasOwn(web, "agentEntry")))))
      || (positive && browserActive(body.conversationId))) {
      throw new TuiAdapterError("invalid_request", "Browser dispatch unavailable.");
    }
    const webTurnId = body.client === "web" && typeof web?.turnId === "string" && web.turnId.length > 0
      ? web.turnId
      : undefined;
    const targetKey = webTurnId === undefined || options.responder.liveInputOwnership?.version !== 1
      ? undefined
      : liveInputTargetKey(body.conversationId, webTurnId);
    if (stopping) throw new TuiAdapterError("invalid_request", "Process-job wake admission is unavailable.");
    if (targetKey !== undefined && liveInputTargets.has(targetKey)) {
      throw new TuiAdapterError("invalid_request", "Web turn is already active.");
    }
    const fenced = body.processJobWakeAttempt !== undefined
      || (body.processJobWakeDeliveryKey?.startsWith("process-job:") === true && options.processJobWakeAdmission !== undefined);
    if (fenced && (options.processJobWakeAdmission === undefined
      || !await options.processJobWakeAdmission.claim(body.processJobWakeDeliveryKey!, body.processJobWakeAttempt ?? "", requestId))) {
      throw new TuiAdapterError("invalid_request", "Process-job wake admission is unavailable.");
    }
    // Claim persistence yields. A certain synchronous refusal afterward must
    // release only this boundary; it must not leave a false admission marker.
    if (stopping || (targetKey !== undefined && liveInputTargets.has(targetKey))) {
      if (fenced) await options.processJobWakeAdmission!.release(body.processJobWakeDeliveryKey!, body.processJobWakeAttempt ?? "", requestId);
      throw new TuiAdapterError("invalid_request", "Process-job wake admission is unavailable.");
    }
    const controller = new AbortController();
    activeTurns.add(controller);
    if (stopping) controller.abort(new Error("TUI adapter is stopping."));
    let target: LiveInputTarget | undefined;
    if (targetKey !== undefined) {
      target = { state: "pending", waiters: new Set() };
      liveInputTargets.set(targetKey, target);
    }
    const metadata = requestMetadata(body, requestId);
    const request: AgentRequestBase = {
      conversationId: body.conversationId,
      text: body.text,
      abortSignal: controller.signal,
      metadata,
      // Every admitted operator turn is attributed to the human owner,
      // regardless of bind, display label or client-supplied provenance.
      captureSpeakerKind: "human-turn",
      ...(target === undefined ? {} : {
        onLiveInputOwnership: (event) => {
          if (target?.state === "closed") return;
          if (event.status === "ready") {
            settleTarget(target!, event.runId);
          } else {
            settleTarget(target!, undefined);
          }
        },
      }),
      ...(body.attachments === undefined || body.attachments.length === 0
        ? {}
        : { attachments: body.attachments }),
      ...(body.toolEnvironment === undefined ? {} : { toolEnvironment: body.toolEnvironment }),
    };

    res.status(200);
    res.setHeader("Content-Type", "application/x-ndjson");
    if (!scope) res.setHeader("Cache-Control", "no-cache");
    res.socket?.setNoDelay(true);
    res.flushHeaders();

    res.once("close", () => {
      if (!res.writableEnded) {
        controller.abort(new Error("TUI client disconnected."));
      }
    });

    const stream = new NdjsonMessageStream(res, (error) => controller.abort(error));
    if (scope) browserTurns.add(body.conversationId);
    // Agent-started access blocks steering only once it actually started.
    let entered = false;
    const onEntered = () => {
      if (entered || controller.signal.aborted) return;
      entered = true;
      browserTurns.add(body.conversationId);
    };
    try {
      const respond = () => {
        if (scope || entry || upload) controller.signal.throwIfAborted();
        const invoke = () => options.responder.respond(request, stream);
        return upload ? operator!.runUpload!(upload, metadata, invoke) : invoke();
      };
      // The arm adds no guard of its own: the manual dispatch's guard (or the
      // web marker) stays the outer one, never shadowed.
      const armed = entry ? () => operator!.arm!(entry, metadata, respond, onEntered) : respond;
      // A web-client turn is marked at ingress, so a wrapper that rebuilds its
      // metadata cannot make it look like a non-web operator turn.
      const response: AgentResponse = scope ? await operator!.run(scope, metadata, armed)
        : body.client === "web" && operator?.runWeb ? await operator.runWeb(metadata, armed) : await armed();
      await stream.writeFrame({
        kind: "finish",
        ...(response.text === undefined ? {} : { finalText: response.text }),
        ...(response.metadata === undefined ? {} : { metadata: response.metadata }),
        ...(response.parts === undefined || response.parts.length === 0 ? {} : { parts: response.parts }),
      });
    } catch (error) {
      const cancelled = isAgentResponseCancelledError(error) || controller.signal.aborted;
      const code = codeOf(error);
      await stream.writeFrame({
        kind: "error",
        message: errorToMessage(error),
        ...(code === undefined ? {} : { code }),
        cancelled,
      }).catch(() => undefined);
    } finally {
      if (scope || entered) browserTurns.delete(body.conversationId);
      if (target !== undefined) {
        settleTarget(target, undefined);
        if (targetKey !== undefined && liveInputTargets.get(targetKey) === target) liveInputTargets.delete(targetKey);
      }
      activeTurns.delete(controller);
      res.end();
    }
  }

  return {
    url,
    baseUrl: `${url}${basePath}`,
    infoUrl: `${url}${infoPath}`,
    ...(previewOnLoopback ? { compactionPreviewBaseUrl: `http://${hostForUrl(address.address)}:${boundPort}${basePath}` } : {}),
    turnsUrl: `${url}${turnsPath}`,
    host,
    port: boundPort,
    stop() {
      stopPromise ??= (async () => {
        stopping = true;
        for (const target of liveInputTargets.values()) {
          settleTarget(target, undefined);
        }
        liveInputTargets.clear();
        for (const controller of activeTurns) controller.abort(new Error("TUI adapter stopped."));
        await Promise.all([closeServerBounded(server), options.providerAuth?.stop()]);
        activeTurns.clear();
      })();
      return stopPromise;
    },
  };
}

/**
 * Serializes each AgentMessageStream callback as one NDJSON frame. Writes honor
 * the response's backpressure signal and carry a bounded pending-byte budget,
 * so a slow client cannot grow the process heap without limit. Oversized event
 * frames are reduced or replaced with a marker to meet the exported UTF-8 byte
 * cap. Append text is split losslessly; other text fields are deterministically
 * truncated, and terminal rich parts that cannot fit are replaced by an
 * explicit failure marker.
 */
class NdjsonMessageStream implements AgentMessageStream {
  private readonly writer: BoundedHttpResponseWriter;

  constructor(private readonly res: Response, onWriteFailure: (error: Error) => void) {
    this.writer = new BoundedHttpResponseWriter(res, { onFailure: onWriteFailure });
  }

  async writeFrame(frame: AgentStreamWireFrame): Promise<void> {
    if (this.res.writableEnded) {
      return;
    }
    const boundedFrame = frame.kind === "finish" ? capFinishReplyParts(frame) : frame;
    const line = serializeAgentStreamFrame(boundedFrame);
    if (Buffer.byteLength(line, "utf8") <= MAX_FRAME_BYTES) {
      await this.writer.write(line);
      return;
    }
    if (boundedFrame.kind === "append") {
      for (const chunk of splitTextForWireFrame("append", boundedFrame.delta)) {
        await this.writer.write(serializeAgentStreamFrame({ kind: "append", delta: chunk }));
      }
      return;
    }
    const capped = boundedFrame.kind === "event"
      ? serializeCappedEventFrame(boundedFrame.event, line)
      : boundedFrame.kind === "finish"
        ? serializeCappedFinishFrame(line)
        : boundedFrame.kind === "status" || boundedFrame.kind === "replace" || boundedFrame.kind === "error"
          ? serializeCappedTextFrame(boundedFrame)
          : serializeAgentStreamFrame({
              kind: "error",
              code: "frame_too_large",
              message: "A transport frame exceeded the maximum size.",
            });
    await this.writer.write(capped);
  }

  async status(text: string): Promise<void> {
    await this.writeFrame({ kind: "status", text });
  }

  async append(delta: string): Promise<void> {
    await this.writeFrame({ kind: "append", delta });
  }

  async replace(text: string): Promise<void> {
    await this.writeFrame({ kind: "replace", text });
  }

  async event(event: AgentStreamEvent): Promise<void> {
    await this.writeFrame({ kind: "event", event });
  }

  async finish(): Promise<void> {
    // The terminal "finish" frame is written by handleTurn from the responder's
    // AgentResponse (which carries metadata); mid-stream finish() is a no-op.
  }
}

function capFinishReplyParts(
  frame: Extract<AgentStreamWireFrame, { kind: "finish" }>,
): Extract<AgentStreamWireFrame, { kind: "finish" }> {
  const parts = frame.parts;
  if (parts === undefined || parts.length <= MAX_AGENT_REPLY_PARTS) return frame;
  const omitted = parts.length - (MAX_AGENT_REPLY_PARTS - 1);
  return {
    ...frame,
    parts: [
      ...parts.slice(0, MAX_AGENT_REPLY_PARTS - 1),
      {
        type: "failure",
        id: "wire-rich-parts-over-limit",
        code: "reply_part_too_large",
        message: `${omitted} rich reply part${omitted === 1 ? " was" : "s were"} omitted because the reply exceeded the 20-part transport limit.`,
      },
    ],
  };
}

/**
 * Prepare a stable reducer for the payload-bearing event variants whose shape
 * the operator adapter preserves under truncation. The input is the parsed
 * snapshot of the already serialized frame, so getters/toJSON hooks from the
 * provider event cannot run again on every size probe. Other event variants
 * use the bounded oversized-event marker directly.
 */
function prepareEventReducer(
  event: AgentStreamEvent,
): ((maxPayloadChars: number) => AgentStreamEvent) | undefined {
  if (!isPayloadReducibleEventType(event.type)) {
    return undefined;
  }
  const metadata = { ...event.metadata, truncated: true };
  if (event.type === "tool_call_progress") {
    const partialResult = serializeUnknown(event.partialResult);
    return (maxPayloadChars) => ({
      ...event,
      partialResult: truncatePreparedText(partialResult, maxPayloadChars),
      metadata,
    });
  }
  if (event.type === "tool_call_completed") {
    const content = serializeUnknown(event.content);
    const argumentsText = event.arguments === undefined
      ? undefined
      : serializeUnknown(event.arguments);
    return (maxPayloadChars) => ({
      ...event,
      content: truncatePreparedText(content, maxPayloadChars),
      ...(argumentsText === undefined
        ? {}
        : { arguments: truncatePreparedText(argumentsText, maxPayloadChars) }),
      metadata,
    });
  }
  if (event.type === "tool_call_started") {
    const argumentsText = serializeUnknown(event.arguments);
    return (maxPayloadChars) => ({
      ...event,
      arguments: truncatePreparedText(argumentsText, maxPayloadChars),
      metadata,
    });
  }
  if (event.type === "assistant_thought") {
    return (maxPayloadChars) => ({
      ...event,
      text: event.text.slice(0, maxPayloadChars),
      metadata,
    });
  }
  return undefined;
}

function isPayloadReducibleEventType(type: string): boolean {
  return type === "assistant_thought"
    || type === "tool_call_started"
    || type === "tool_call_progress"
    || type === "tool_call_completed";
}

/**
 * Reject non-reducible variants before parsing their oversized payload, then
 * stabilize reducible variants from the already serialized frame and probe the
 * minimal candidate before binary search. The search never reserializes the
 * original unbounded provider object, and an oversized invariant field/metadata
 * object falls back after one minimal probe. Measuring each bounded candidate
 * keeps multibyte text, JSON escaping, metadata, and the trailing newline inside
 * the byte contract.
 */
function serializeCappedEventFrame(
  originalEvent: AgentStreamEvent,
  serializedFrame: string,
): string {
  if (!isPayloadReducibleEventType(originalEvent.type)) {
    return serializeOversizedEventMarker(originalEvent.type);
  }
  const event = (JSON.parse(serializedFrame) as Extract<
    AgentStreamWireFrame,
    { kind: "event" }
  >).event;
  const reduceEvent = prepareEventReducer(event);
  if (reduceEvent === undefined) {
    return serializeOversizedEventMarker(event.type);
  }

  const minimal = serializeAgentStreamFrame({ kind: "event", event: reduceEvent(0) });
  if (Buffer.byteLength(minimal, "utf8") > MAX_FRAME_BYTES) {
    return serializeOversizedEventMarker(event.type);
  }

  let lower = 1;
  let upper = MAX_FRAME_BYTES;
  let best = minimal;

  while (lower <= upper) {
    const maxPayloadChars = Math.floor((lower + upper) / 2);
    const candidate = serializeAgentStreamFrame({
      kind: "event",
      event: reduceEvent(maxPayloadChars),
    });
    if (Buffer.byteLength(candidate, "utf8") <= MAX_FRAME_BYTES) {
      best = candidate;
      lower = maxPayloadChars + 1;
    } else {
      upper = maxPayloadChars - 1;
    }
  }

  return best;
}

function serializeOversizedEventMarker(originalType: string): string {
  return serializeAgentStreamFrame({
    kind: "event",
    event: {
      type: "runtime_telemetry",
      kind: "oversized_event",
      data: { originalType: originalType.slice(0, 128) },
      metadata: { truncated: true },
    },
  });
}

function serializeCappedFinishFrame(serializedFrame: string): string {
  const snapshot = JSON.parse(serializedFrame) as Extract<AgentStreamWireFrame, { kind: "finish" }>;
  const safeMetadata = compactFinishMetadata(snapshot.metadata);
  const base: Extract<AgentStreamWireFrame, { kind: "finish" }> = {
    kind: "finish",
    ...(safeMetadata === undefined ? {} : { metadata: safeMetadata }),
  };
  const parts = snapshot.parts ?? [];
  const allPartsFrame = {
    ...base,
    ...(parts.length === 0 ? {} : { parts }),
  };
  const allPartsWithoutText = serializeAgentStreamFrame(allPartsFrame);
  if (Buffer.byteLength(allPartsWithoutText, "utf8") <= MAX_FRAME_BYTES) {
    const withText = serializeFinishWithCappedText(allPartsFrame, snapshot.finalText);
    if (Buffer.byteLength(withText, "utf8") <= MAX_FRAME_BYTES) return withText;
  }

  const failure: AgentReplyPart = {
    type: "failure",
    id: "wire-rich-parts-truncated",
    code: "reply_part_too_large",
    message: "One or more rich reply parts were omitted because the terminal frame exceeded 256 KiB.",
  };
  let frame = {
    ...base,
    ...(snapshot.finalText === undefined ? {} : { finalText: snapshot.finalText }),
    parts: [failure] as AgentReplyPart[],
  };
  let line = serializeAgentStreamFrame(frame);
  if (Buffer.byteLength(line, "utf8") > MAX_FRAME_BYTES && snapshot.finalText !== undefined) {
    frame = {
      ...frame,
      finalText: `${largestTextThatFits(
        snapshot.finalText,
        (candidate) => serializeAgentStreamFrame({ ...frame, finalText: `${candidate}… [truncated]` }),
      )}… [truncated]`,
    };
  }
  const accepted: AgentReplyPart[] = [];
  for (const part of parts) {
    const candidate = serializeAgentStreamFrame({ ...frame, parts: [...accepted, part, failure] });
    if (Buffer.byteLength(candidate, "utf8") <= MAX_FRAME_BYTES) {
      accepted.push(part);
    }
  }
  line = serializeAgentStreamFrame({
    ...frame,
    parts: [...accepted, failure],
  });
  return Buffer.byteLength(line, "utf8") <= MAX_FRAME_BYTES
    ? line
    : serializeAgentStreamFrame({ kind: "finish", metadata: { truncated: true } });
}

function serializeFinishWithCappedText(
  frame: Extract<AgentStreamWireFrame, { kind: "finish" }>,
  finalText: string | undefined,
): string {
  if (finalText === undefined) return serializeAgentStreamFrame(frame);
  const complete = serializeAgentStreamFrame({ ...frame, finalText });
  if (Buffer.byteLength(complete, "utf8") <= MAX_FRAME_BYTES) return complete;
  const suffix = "… [truncated]";
  const text = largestTextThatFits(finalText, (candidate) => serializeAgentStreamFrame({
    ...frame,
    finalText: `${candidate}${suffix}`,
  }));
  return serializeAgentStreamFrame({ ...frame, finalText: `${text}${suffix}` });
}

function compactFinishMetadata(
  metadata: Extract<AgentStreamWireFrame, { kind: "finish" }>["metadata"],
): Record<string, unknown> | undefined {
  if (metadata === undefined) return undefined;
  const compact: Record<string, unknown> = { truncated: true };
  for (const key of ["runId", "conversationId", "requestId"] as const) {
    const value = metadata[key];
    if (typeof value === "string") compact[key] = value.slice(0, 512);
  }
  return compact;
}

function serializeCappedTextFrame(
  frame: Extract<AgentStreamWireFrame, { kind: "status" | "replace" | "error" }>,
): string {
  const suffix = "… [truncated]";
  if (frame.kind === "error") {
    const text = largestTextThatFits(frame.message, (candidate) => serializeAgentStreamFrame({
      ...frame,
      message: `${candidate}${suffix}`,
    }));
    return serializeAgentStreamFrame({ ...frame, message: `${text}${suffix}` });
  }
  const text = largestTextThatFits(frame.text, (candidate) => serializeAgentStreamFrame({
    ...frame,
    text: `${candidate}${suffix}`,
  }));
  return serializeAgentStreamFrame({ ...frame, text: `${text}${suffix}` });
}

function splitTextForWireFrame(kind: "append", text: string): string[] {
  if (text.length === 0) return [""];
  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > 0) {
    const chunk = largestTextThatFits(
      remaining,
      (candidate) => serializeAgentStreamFrame({ kind, delta: candidate }),
    );
    if (chunk.length === 0) break;
    chunks.push(chunk);
    remaining = remaining.slice(chunk.length);
  }
  return chunks;
}

function largestTextThatFits(text: string, serialize: (candidate: string) => string): string {
  let lower = 0;
  let upper = text.length;
  let best = "";
  while (lower <= upper) {
    let length = Math.floor((lower + upper) / 2);
    if (length > 0 && isHighSurrogate(text.charCodeAt(length - 1))) length -= 1;
    const candidate = text.slice(0, length);
    if (Buffer.byteLength(serialize(candidate), "utf8") <= MAX_FRAME_BYTES) {
      best = candidate;
      lower = Math.max(lower + 1, length + 1);
    } else {
      upper = length - 1;
    }
  }
  return best;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function serializeUnknown(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value) ?? "";
}

function truncatePreparedText(text: string, cap: number): string {
  return text.length > cap ? `${text.slice(0, cap)}… [truncated]` : text;
}

function setReplyArtifactHeaders(res: Response, attachment: AgentReplyAttachmentPart): void {
  const asciiName = attachment.name
    .replace(/[^\x20-\x7e]/gu, "_")
    .replace(/["\\]/gu, "_")
    .slice(0, 180) || "attachment";
  const encodedName = encodeURIComponent(attachment.name).replace(/['()*]/gu, (character) =>
    `%${character.codePointAt(0)!.toString(16).toUpperCase()}`);
  res.status(200);
  const risky = /^(?:text\/(?:html|javascript|xml)|application\/(?:javascript|xhtml\+xml|xml)|image\/svg\+xml)$/iu
    .test(attachment.mediaType);
  res.setHeader("Content-Type", risky ? "application/octet-stream" : attachment.mediaType);
  if (risky) res.setHeader("X-Original-Content-Type", attachment.mediaType);
  res.setHeader("Content-Length", String(attachment.sizeBytes));
  res.setHeader("Accept-Ranges", "none");
  res.setHeader("Content-Disposition", `attachment; filename="${asciiName}"; filename*=UTF-8''${encodedName}`);
  res.setHeader("Cache-Control", "private, no-store, max-age=0");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Content-Security-Policy", "sandbox; default-src 'none'; base-uri 'none'; form-action 'none'");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  res.setHeader("X-Mono-Agent-Integrity-Id", attachment.integrityId);
}

async function writeBinaryChunk(res: Response, chunk: Uint8Array): Promise<void> {
  if (res.destroyed || res.writableEnded) throw new Error("Reply artifact client disconnected.");
  if (res.write(Buffer.from(chunk))) return;
  await new Promise<void>((resolveDrain, rejectDrain) => {
    const cleanup = (): void => {
      clearTimeout(timer);
      res.off("drain", onDrain);
      res.off("close", onClose);
      res.off("error", onError);
    };
    const onDrain = (): void => { cleanup(); resolveDrain(); };
    const onClose = (): void => { cleanup(); rejectDrain(new Error("Reply artifact client disconnected.")); };
    const onError = (error: Error): void => { cleanup(); rejectDrain(error); };
    const timer = setTimeout(() => {
      cleanup();
      rejectDrain(new Error("Reply artifact response did not drain in time."));
    }, REPLY_ARTIFACT_DRAIN_TIMEOUT_MS);
    res.once("drain", onDrain);
    res.once("close", onClose);
    res.once("error", onError);
  });
}

function normalizeMcpAppIdentity(req: Request): {
  readonly conversationId: string;
  readonly invocationId: string;
  readonly connectionId: string;
} | undefined {
  const conversationId = normalizeOptionalString(
    typeof req.params.conversationId === "string" ? req.params.conversationId : undefined,
  );
  const invocationId = normalizeOptionalString(
    typeof req.params.invocationId === "string" ? req.params.invocationId : undefined,
  );
  const connectionId = normalizeOptionalString(req.header("x-mono-agent-mcp-connection-id"));
  if (
    conversationId === undefined
    || invocationId === undefined
    || connectionId === undefined
    || Buffer.byteLength(conversationId, "utf8") > MAX_MCP_APP_IDENTITY_BYTES
    || Buffer.byteLength(invocationId, "utf8") > MAX_MCP_APP_IDENTITY_BYTES
    || Buffer.byteLength(connectionId, "utf8") > MAX_MCP_APP_IDENTITY_BYTES
  ) return undefined;
  return { conversationId, invocationId, connectionId };
}

function setPrivateMcpAppHeaders(res: Response): void {
  res.setHeader("Cache-Control", "private, no-store, max-age=0");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Content-Security-Policy", "default-src 'none'; base-uri 'none'; frame-ancestors 'none'");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
}

function sendMcpAppError(res: Response, error: unknown): void {
  const code = codeOf(error);
  const status = code === "app_forbidden" || code === "app_missing" || code === "app_expired"
    ? 404
      : code === "app_request_too_large" ? 413
      : code === "app_tool_forbidden" || code === "app_resource_forbidden" || code === "app_open_link_forbidden" ? 403
        : code === "app_confirmation_required" ? 409
          : code === "app_audit_incomplete" ? 409
          : code === "app_rate_limited" ? 429
          : code === "app_connection_closed" ? 410
            : code === "app_audit_failed" ? 507
            : 500;
  setPrivateMcpAppHeaders(res);
  sendJsonError(res, status, error);
}

interface NormalizedTurnBody {
  readonly conversationId: string;
  readonly text: string;
  readonly metadata: Record<string, unknown>;
  readonly client: "tui" | "web" | "acp";
  readonly processJobWakeDeliveryKey?: string;
  readonly processJobWakeAttempt?: string;
  readonly attachments?: readonly AgentAttachment[];
  readonly toolEnvironment?: AgentToolEnvironment;
}

interface NormalizedVerbatimBody {
  readonly conversationId: string;
  readonly text: string;
  readonly idempotencyKey: string;
}

function normalizeContextImportBody(
  rawConversationId: string | string[] | undefined,
  body: unknown,
): { readonly conversationId: string; readonly request: AgentContextImportRequest } {
  const conversationId = normalizeOptionalString(
    typeof rawConversationId === "string" ? rawConversationId : undefined,
  );
  if (
    conversationId === undefined
    || Buffer.byteLength(conversationId, "utf8") > AGENT_CONTEXT_IMPORT_MAX_CONVERSATION_ID_BYTES
    || conversationId.includes("\0")
  ) {
    throw new TuiAdapterError("invalid_request", "A bounded conversationId is required.");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new TuiAdapterError("invalid_request", "Request body must be a JSON object.");
  }
  const record = body as Record<string, unknown>;
  if (Object.keys(record).sort().join("\0") !== ["idempotencyKey", "text"].join("\0")) {
    throw new TuiAdapterError("invalid_request", "Request body must contain only text and idempotencyKey.");
  }
  if (
    typeof record.text !== "string"
    || record.text.trim().length === 0
    || Buffer.byteLength(record.text, "utf8") > AGENT_CONTEXT_IMPORT_MAX_TEXT_BYTES
  ) {
    throw new TuiAdapterError("invalid_request", "text must be a string within the context import byte limit.");
  }
  if (
    typeof record.idempotencyKey !== "string"
    || record.idempotencyKey.trim().length === 0
    || record.idempotencyKey.includes("\0")
    || Buffer.byteLength(record.idempotencyKey, "utf8") > AGENT_CONTEXT_IMPORT_MAX_IDEMPOTENCY_KEY_BYTES
  ) {
    throw new TuiAdapterError("invalid_request", "idempotencyKey must be a bounded non-empty UTF-8 string.");
  }
  return {
    conversationId,
    request: { text: record.text, idempotencyKey: record.idempotencyKey },
  };
}

function normalizeVerbatimBody(rawConversationId: string | string[] | undefined, body: unknown): NormalizedVerbatimBody {
  const conversationId = normalizeOptionalString(
    typeof rawConversationId === "string" ? rawConversationId : undefined,
  );
  if (conversationId === undefined) {
    throw new TuiAdapterError("invalid_request", "conversationId is required.");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new TuiAdapterError("invalid_request", "Request body must be a JSON object.");
  }
  const record = body as Record<string, unknown>;
  const text = typeof record.text === "string" ? record.text : undefined;
  const idempotencyKey = normalizeOptionalString(
    typeof record.idempotencyKey === "string" ? record.idempotencyKey : undefined,
  );
  if (text === undefined || text.trim().length === 0) {
    throw new TuiAdapterError("invalid_request", "text is required.");
  }
  if (text.length > MAX_VERBATIM_TEXT_CHARACTERS || Buffer.byteLength(text, "utf8") > MAX_VERBATIM_TEXT_BYTES) {
    throw new TuiAdapterError("invalid_request", "text exceeds the history append limit.");
  }
  if (idempotencyKey === undefined || idempotencyKey.length > 512) {
    throw new TuiAdapterError("invalid_request", "idempotencyKey is required and must be at most 512 characters.");
  }
  return { conversationId, text, idempotencyKey };
}

function normalizeTurnBody(
  body: unknown,
  requestToolEnvironment: RequestToolEnvironmentConfig | undefined,
  streaming: boolean,
): NormalizedTurnBody {
  if (typeof body !== "object" || body === null) {
    throw new TuiAdapterError("invalid_request", "Request body must be a JSON object.");
  }
  const record = body as Record<string, unknown>;
  const conversationId = normalizeOptionalString(
    typeof record.conversationId === "string" ? record.conversationId : undefined,
  );
  if (conversationId === undefined) {
    throw new TuiAdapterError("invalid_request", "conversationId is required.");
  }
  if (record.text !== undefined && typeof record.text !== "string") {
    throw new TuiAdapterError("invalid_request", "text must be a string when provided.");
  }
  const text = typeof record.text === "string" ? record.text : "";
  const metadata =
    typeof record.metadata === "object" && record.metadata !== null && !Array.isArray(record.metadata)
      ? (record.metadata as Record<string, unknown>)
      : {};
  if (record.client !== undefined && record.client !== "tui" && record.client !== "web" && record.client !== "acp") {
    throw new TuiAdapterError("invalid_request", "client must be 'tui', 'web', or 'acp' when provided.");
  }
  const client = record.client === "acp"
    ? "acp"
    : record.client === "web" || (record.client === undefined && metadata.source === "web")
      ? "web"
      : "tui";
  const processJobWakeDeliveryKey = normalizeOptionalString(
    typeof record.processJobWakeDeliveryKey === "string"
      ? record.processJobWakeDeliveryKey
      : undefined,
  );
  const processJobWakeAttempt = record.processJobWakeAttempt;
  if (processJobWakeAttempt !== undefined && (!validWakeAttempt(processJobWakeAttempt) || processJobWakeDeliveryKey === undefined)) {
    throw new TuiAdapterError("invalid_request", "processJobWakeAttempt is invalid.");
  }
  if (processJobWakeDeliveryKey !== undefined
    && (client !== "web" || processJobWakeDeliveryKey.length > 1_024)) {
    throw new TuiAdapterError("invalid_request", "processJobWakeDeliveryKey is invalid.");
  }
  const attachments = normalizeTurnAttachments(record.attachments, client);
  const toolEnvironment = normalizeRequestToolEnvironment(
    record.toolEnvironment,
    client,
    requestToolEnvironment,
  );
  if (!streaming && text.length === 0 && (attachments === undefined || attachments.length === 0)) {
    throw new TuiAdapterError("invalid_request", "text or at least one attachment is required.");
  }
  return {
    conversationId,
    text,
    metadata,
    client,
    ...(processJobWakeDeliveryKey === undefined ? {} : { processJobWakeDeliveryKey }),
    ...(processJobWakeAttempt === undefined ? {} : { processJobWakeAttempt: processJobWakeAttempt as string }),
    ...(attachments === undefined ? {} : { attachments }),
    ...(toolEnvironment === undefined ? {} : { toolEnvironment }),
  };
}

function requestMetadata(body: NormalizedTurnBody, requestId: string): Record<string, unknown> {
  if (body.client === "tui") {
    return { ...body.metadata, source: "tui", tuiRequestId: requestId };
  }
  if (body.client === "acp") {
    return { ...body.metadata, source: "acp", acpRequestId: requestId };
  }

  const incomingWeb = isRecord(body.metadata.web) ? body.metadata.web : undefined;
  const web = incomingWeb !== undefined && typeof incomingWeb.ownerText === "string"
    && incomingWeb.ownerText.length > body.text.length
    ? Object.fromEntries(Object.entries(incomingWeb).filter(([key]) => key !== "ownerText"))
    : incomingWeb;
  const existingTui = isRecord(body.metadata.tui) ? body.metadata.tui : undefined;
  const overrideMirror = web === undefined
    ? undefined
    : {
        ...(typeof web.model === "string" ? { model: web.model } : {}),
        ...(typeof web.effort === "string" ? { effort: web.effort } : {}),
      };
  const tui = existingTui === undefined && (overrideMirror === undefined || Object.keys(overrideMirror).length === 0)
    ? undefined
    : { ...existingTui, ...overrideMirror };

  const metadata: Record<PropertyKey, unknown> = {
    ...body.metadata,
    web: web ?? {},
    ...(tui === undefined ? {} : { tui }),
    source: "web",
    webRequestId: requestId,
  };
  if (body.processJobWakeDeliveryKey !== undefined) {
    Object.defineProperty(metadata, Symbol.for("mono-agent.process-job-wake.delivery-key.v1"), {
      value: body.processJobWakeDeliveryKey,
      enumerable: false,
      configurable: false,
      writable: false,
    });
  }
  return metadata as Record<string, unknown>;
}

function normalizeTurnAttachments(
  value: unknown,
  client: NormalizedTurnBody["client"],
): readonly AgentAttachment[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw new TuiAdapterError("invalid_request", "attachments must be an array when provided.");
  }
  if (client === "acp" && value.length > 0) {
    throw new TuiAdapterError("invalid_request", "ACP turns do not support attachments.");
  }
  if (client === "web" && value.length > MAX_WEB_ATTACHMENTS) {
    throw new TuiAdapterError(
      "invalid_request",
      `A web turn supports at most ${String(MAX_WEB_ATTACHMENTS)} attachments.`,
    );
  }

  let totalBytes = 0;
  const attachments = value.map((entry, index) => {
    const attachment = normalizeTurnAttachment(entry, index, client);
    totalBytes += attachment.sizeBytes ?? 0;
    return attachment;
  });
  if (client === "web" && totalBytes > MAX_WEB_ATTACHMENT_BYTES) {
    throw new TuiAdapterError(
      "invalid_request",
      `Web turn attachments exceed the ${String(MAX_WEB_ATTACHMENT_BYTES)}-byte aggregate limit.`,
    );
  }
  return attachments;
}

function normalizeRequestToolEnvironment(
  value: unknown,
  client: NormalizedTurnBody["client"],
  config: RequestToolEnvironmentConfig | undefined,
): AgentToolEnvironment | undefined {
  if (value === undefined) return undefined;
  if (client !== "acp") {
    throw new TuiAdapterError("invalid_request", "toolEnvironment is only supported for ACP turns.");
  }
  if (config === undefined) {
    throw new TuiAdapterError("invalid_request", "Request tool environment is not enabled for this agent.");
  }
  if (!isRecord(value) || value.schema !== 1 || !isRecord(value.values)) {
    throw new TuiAdapterError("invalid_request", "toolEnvironment must use schema 1 with a values object.");
  }
  const entries = Object.entries(value.values);
  if (entries.length > MAX_REQUEST_TOOL_ENVIRONMENT_KEYS) {
    throw new TuiAdapterError("invalid_request", "toolEnvironment contains too many values.");
  }
  const allowed = new Set(config.allowedKeys);
  const values: Record<string, string> = {};
  let totalBytes = 0;
  for (const [key, raw] of entries) {
    if (!allowed.has(key) || typeof raw !== "string" || raw.includes("\0")) {
      throw new TuiAdapterError("invalid_request", `toolEnvironment value '${key}' is not allowed.`);
    }
    const valueBytes = Buffer.byteLength(raw, "utf8");
    if (valueBytes > MAX_REQUEST_TOOL_ENVIRONMENT_VALUE_BYTES) {
      throw new TuiAdapterError("invalid_request", `toolEnvironment value '${key}' is too large.`);
    }
    totalBytes += Buffer.byteLength(key, "utf8") + valueBytes;
    values[key] = raw;
  }
  const rawPathPrepend = value.pathPrepend;
  if (rawPathPrepend !== undefined && !config.allowPathPrepend) {
    throw new TuiAdapterError("invalid_request", "toolEnvironment pathPrepend is not enabled.");
  }
  if (rawPathPrepend !== undefined && !Array.isArray(rawPathPrepend)) {
    throw new TuiAdapterError("invalid_request", "toolEnvironment pathPrepend must be an array.");
  }
  const pathPrepend = rawPathPrepend === undefined
    ? undefined
    : rawPathPrepend.map((entry) => {
        if (typeof entry !== "string" || !isAbsolute(entry) || entry.includes("\0")) {
          throw new TuiAdapterError("invalid_request", "toolEnvironment pathPrepend entries must be absolute paths.");
        }
        totalBytes += Buffer.byteLength(entry, "utf8");
        return entry;
      });
  if ((pathPrepend?.length ?? 0) > MAX_REQUEST_TOOL_ENVIRONMENT_PATHS) {
    throw new TuiAdapterError("invalid_request", "toolEnvironment pathPrepend contains too many paths.");
  }
  if (totalBytes > MAX_REQUEST_TOOL_ENVIRONMENT_TOTAL_BYTES) {
    throw new TuiAdapterError("invalid_request", "toolEnvironment exceeds the aggregate byte limit.");
  }
  return {
    schema: 1,
    values,
    ...(pathPrepend === undefined || pathPrepend.length === 0 ? {} : { pathPrepend }),
  };
}

function normalizeTurnAttachment(
  value: unknown,
  index: number,
  client: NormalizedTurnBody["client"],
): AgentAttachment {
  if (!isRecord(value)) {
    throw invalidAttachment(index, "must be a JSON object");
  }
  if (value.kind !== "image" && value.kind !== "document") {
    throw invalidAttachment(index, "kind must be 'image' or 'document'");
  }
  const mimeType = normalizeOptionalString(typeof value.mimeType === "string" ? value.mimeType : undefined);
  if (mimeType === undefined) {
    throw invalidAttachment(index, "mimeType is required");
  }
  const normalizedMimeType = mimeType.toLowerCase();
  if (!ALLOWED_ATTACHMENT_MIME_TYPES.has(normalizedMimeType)) {
    throw invalidAttachment(index, `MIME type '${mimeType}' is not allowed`);
  }
  if (value.kind !== agentAttachmentKindFromMimeType(normalizedMimeType)) {
    throw invalidAttachment(index, `kind does not match MIME type '${mimeType}'`);
  }
  if (typeof value.data !== "string" || !isCanonicalBase64(value.data)) {
    throw invalidAttachment(index, "data must be canonical base64");
  }
  const decoded = Buffer.from(value.data, "base64");
  if (decoded.byteLength > DEFAULT_AGENT_ATTACHMENT_MAX_BYTES) {
    throw invalidAttachment(
      index,
      `decoded data exceeds the ${String(DEFAULT_AGENT_ATTACHMENT_MAX_BYTES)}-byte limit`,
    );
  }
  const name = optionalAttachmentString(value.name, index, "name");
  // Web uploads intentionally carry the bytes only. Reconstruct text after
  // decoding so a valid 64 MiB turn remains bounded by the 96 MiB JSON parser
  // and browser-supplied text can never disagree with the attachment bytes.
  // Legacy TUI callers retain their explicit extracted-text behavior.
  const text = client === "web"
    ? decodeAgentAttachmentText(normalizedMimeType, decoded)
    : optionalAttachmentString(value.text, index, "text");
  const declaredSizeBytes = optionalAttachmentNumber(value.sizeBytes, index, "sizeBytes");
  if (declaredSizeBytes !== undefined && declaredSizeBytes !== decoded.byteLength) {
    throw invalidAttachment(index, "sizeBytes does not match decoded data");
  }
  const durationSeconds = optionalAttachmentNumber(value.durationSeconds, index, "durationSeconds");

  return {
    kind: value.kind,
    mimeType,
    data: value.data,
    sizeBytes: decoded.byteLength,
    ...(name === undefined ? {} : { name }),
    ...(text === undefined ? {} : { text }),
    ...(durationSeconds === undefined ? {} : { durationSeconds }),
  };
}

function optionalAttachmentString(
  value: unknown,
  index: number,
  field: "name" | "text",
): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw invalidAttachment(index, `${field} must be a string when provided`);
  }
  return value;
}

function optionalAttachmentNumber(
  value: unknown,
  index: number,
  field: "sizeBytes" | "durationSeconds",
): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw invalidAttachment(index, `${field} must be a non-negative finite number when provided`);
  }
  return value;
}

function isCanonicalBase64(value: string): boolean {
  if (value.length % 4 !== 0) {
    return false;
  }
  if (value.length === 0) {
    return true;
  }

  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  const payloadLength = value.length - padding;
  for (let index = 0; index < payloadLength; index += 1) {
    if (base64Value(value.charCodeAt(index)) === undefined) {
      return false;
    }
  }
  // Padding is only legal in the final quartet, and its unused bits must be
  // zero for the spelling to be canonical rather than merely decodable.
  if (padding === 2) {
    const tail = base64Value(value.charCodeAt(payloadLength - 1));
    return payloadLength >= 2 && tail !== undefined && (tail & 0b1111) === 0;
  }
  if (padding === 1) {
    const tail = base64Value(value.charCodeAt(payloadLength - 1));
    return payloadLength >= 3 && tail !== undefined && (tail & 0b11) === 0;
  }
  return true;
}

function base64Value(code: number): number | undefined {
  if (code >= 65 && code <= 90) return code - 65;
  if (code >= 97 && code <= 122) return code - 71;
  if (code >= 48 && code <= 57) return code + 4;
  if (code === 43) return 62;
  if (code === 47) return 63;
  return undefined;
}

function invalidAttachment(index: number, reason: string): TuiAdapterError {
  return new TuiAdapterError("invalid_request", `attachments[${String(index)}] ${reason}.`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function resolveInfo(info: TuiAdapterOptions["info"]): Promise<TuiAdapterInfo | undefined> {
  if (typeof info === "function") {
    return await info();
  }
  return info;
}

function normalizeModelCatalogRequest(req: Request): TuiModelCatalogRequest {
  const rawProvider = typeof req.query.provider === "string" ? req.query.provider : undefined;
  const provider = normalizeOptionalString(rawProvider);
  if (provider !== undefined && Buffer.byteLength(provider, "utf8") > MAX_MODEL_CATALOG_PROVIDER_BYTES) {
    throw new TuiAdapterError("invalid_request", "provider is too large.");
  }
  const rawQuery = typeof req.query.q === "string" ? req.query.q : undefined;
  const query = normalizeOptionalString(rawQuery);
  if (query !== undefined && Buffer.byteLength(query, "utf8") > MAX_MODEL_CATALOG_QUERY_BYTES) {
    throw new TuiAdapterError("invalid_request", "q is too large.");
  }
  const rawCursor = typeof req.query.cursor === "string" ? req.query.cursor : undefined;
  const cursor = normalizeOptionalString(rawCursor);
  if (cursor !== undefined && Buffer.byteLength(cursor, "utf8") > MAX_MODEL_CATALOG_CURSOR_BYTES) {
    throw new TuiAdapterError("invalid_request", "cursor is too large.");
  }
  if (provider === undefined && query === undefined) {
    throw new TuiAdapterError("invalid_request", "provider or q is required.");
  }
  // `TuiModelCatalogRequest` documents the two modes as mutually exclusive and
  // suppliers honour that by servicing `provider` and ignoring `query`. Sending
  // both must therefore be a client error, not a silently provider-scoped page
  // that looks like it answered the search.
  if (provider !== undefined && query !== undefined) {
    throw new TuiAdapterError("invalid_request", "provider and q are mutually exclusive.");
  }
  const rawLimit = typeof req.query.limit === "string"
    ? Number(req.query.limit)
    : DEFAULT_MODEL_CATALOG_PAGE_SIZE;
  if (!Number.isSafeInteger(rawLimit) || rawLimit < 1 || rawLimit > MAX_MODEL_CATALOG_PAGE_SIZE) {
    throw new TuiAdapterError(
      "invalid_request",
      `limit must be 1-${String(MAX_MODEL_CATALOG_PAGE_SIZE)}.`,
    );
  }
  return {
    ...(provider === undefined ? {} : { provider }),
    ...(query === undefined ? {} : { query }),
    ...(cursor === undefined ? {} : { cursor }),
    limit: rawLimit,
  };
}



/**
 * `/v1/info` fields the fence may shed, least load-bearing first. Every one of
 * them is already optional on the wire — the response literal omits each when
 * its source is absent — so shedding produces a body that is still valid at
 * schema 1, which matters because `TUI_WIRE_SCHEMA` is compared with `!==` and
 * cannot be bumped. `schema`, `pid` and `capabilities` are never sheddable:
 * they are the liveness and negotiation half of the response.
 */
const INFO_SHED_ORDER = [
  "build",
  "startedAt",
  "modelOptions",
  "models",
  "providers",
  "skills",
  "label",
  "effort",
  "model",
] as const;

type SheddableInfoField = (typeof INFO_SHED_ORDER)[number];

/**
 * Send `/v1/info` under the byte contract its consumer enforces.
 *
 * Every contributor to this body carries its own producer-side budget (see the
 * budget table in `app`'s `channels/drivers/tui.ts`, and
 * `MAX_SKILL_REGISTRY_BYTES` for skills) and those budgets sum to 960 KiB. This
 * is the last-resort fence behind them: without it the ONLY enforcement of the
 * 1 MiB cap lived in the consumer, so any producer-side miss took the agent
 * offline instead of degrading it.
 *
 * It measures the exact string it sends rather than estimating, and sends that
 * string rather than re-serializing, so what was measured is what goes on the
 * wire. Shedding is logged at error level: a body that reaches this fence is a
 * producer bug, and it must not disappear silently.
 */
function sendBoundedInfo(
  res: Response,
  body: Record<string, unknown>,
  logger: TuiAdapterLogger | undefined,
): void {
  const candidate: Record<string, unknown> = { ...body };
  const dropped: string[] = [];
  let serialized = serializeInfoBody(candidate);
  while (serialized === undefined) {
    const field = largestSheddableInfoField(candidate);
    // Each pass removes one field from a finite set, so this terminates.
    if (field === undefined) break;
    delete candidate[field];
    dropped.push(field);
    serialized = serializeInfoBody(candidate);
  }
  if (serialized !== undefined) {
    if (dropped.length > 0) {
      logger?.error?.("TUI info body exceeded its wire budget; fields were dropped.", {
        droppedFields: dropped.join(","),
      });
    }
    res.status(200).type("application/json").send(serialized);
    return;
  }
  // Nothing sheddable is left and the remainder still will not fit (or will not
  // serialize at all). Fall back to the fixed liveness floor: a schema-1 body
  // small by construction, which keeps the agent reachable and its capability
  // negotiation honest rather than answering 500 and reading as offline.
  logger?.error?.("TUI info body could not be bounded; served the minimal liveness body.", {
    droppedFields: dropped.join(","),
  });
  res.status(200).type("application/json").send(JSON.stringify({
    schema: TUI_WIRE_SCHEMA,
    pid: process.pid,
    capabilities: { attachments: true },
  }));
}

/**
 * The optional field costing the most bytes right now.
 *
 * Shedding the biggest field first means the fence removes what is ACTUALLY
 * oversized instead of four innocent projections queued ahead of it: a 1.5 MiB
 * `skills` registry costs the console its skills, not its model picker as well.
 * Ties break towards the front of `INFO_SHED_ORDER` (least load-bearing first),
 * so the choice is deterministic. A field whose own value will not serialize
 * sorts first of all — it is the reason the body cannot be measured at all.
 */
function largestSheddableInfoField(
  body: Record<string, unknown>,
): SheddableInfoField | undefined {
  let largest: SheddableInfoField | undefined;
  let largestBytes = -1;
  for (const field of INFO_SHED_ORDER) {
    if (!(field in body)) continue;
    const bytes = infoFieldBytes(body[field]);
    if (bytes > largestBytes) {
      largest = field;
      largestBytes = bytes;
    }
  }
  return largest;
}

/** Serialized size of one field value; `Infinity` when it cannot be serialized at all. */
function infoFieldBytes(value: unknown): number {
  try {
    const serialized = JSON.stringify(value);
    return typeof serialized === "string"
      ? Buffer.byteLength(serialized, "utf8")
      : Number.POSITIVE_INFINITY;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/** Serialize the candidate body, or `undefined` when it does not fit or does not serialize. */
function serializeInfoBody(body: Record<string, unknown>): string | undefined {
  let serialized: string;
  try {
    serialized = JSON.stringify(body);
  } catch {
    return undefined;
  }
  // `JSON.stringify` yields undefined for a non-serializable top-level value.
  if (typeof serialized !== "string") return undefined;
  return Buffer.byteLength(serialized, "utf8") > MAX_INFO_BODY_BYTES ? undefined : serialized;
}

function sendBoundedModelCatalog(res: Response, page: TuiModelCatalogPage): void {
  const body = JSON.stringify(page);
  if (Buffer.byteLength(body, "utf8") > MAX_MODEL_CATALOG_RESPONSE_BYTES) {
    // The supplier is expected to pre-bound pages; hitting this fence is a
    // producer bug, not a client mistake, so it reads as a 500.
    throw new TuiAdapterError(
      "model_catalog_too_large",
      "Model catalog page exceeded its bounded wire contract.",
    );
  }
  res.status(200).type("application/json").send(body);
}

function cronJobId(value: string | readonly string[] | undefined): string {
  const raw = typeof value === "string" ? value : undefined;
  const jobId = normalizeOptionalString(raw);
  if (jobId === undefined || Buffer.byteLength(jobId, "utf8") > 512) {
    throw new CronOperatorError("invalid_request", "A valid cron job id is required.", 400);
  }
  return jobId;
}

function cronRunId(value: string | readonly string[] | undefined): string {
  const raw = typeof value === "string" ? value : undefined;
  const runId = normalizeOptionalString(raw);
  if (runId === undefined || Buffer.byteLength(runId, "utf8") > 4_096) {
    throw new CronOperatorError("invalid_request", "A valid cron run id is required.", 400);
  }
  return runId;
}

function cronActionInput(value: unknown): CronOperatorActionInput {
  if (!isRecord(value)) {
    throw new CronOperatorError("invalid_request", "A JSON action body is required.", 400);
  }
  const idempotencyKey = normalizeOptionalString(
    typeof value.idempotencyKey === "string" ? value.idempotencyKey : undefined,
  );
  if (idempotencyKey === undefined || Buffer.byteLength(idempotencyKey, "utf8") > 256) {
    throw new CronOperatorError("invalid_request", "A valid idempotencyKey is required.", 400);
  }
  const confirmationToken = normalizeOptionalString(
    typeof value.confirmationToken === "string" ? value.confirmationToken : undefined,
  );
  if (confirmationToken !== undefined && Buffer.byteLength(confirmationToken, "utf8") > 1_024) {
    throw new CronOperatorError("invalid_request", "confirmationToken is too large.", 400);
  }
  return { idempotencyKey, ...(confirmationToken === undefined ? {} : { confirmationToken }) };
}

function sendCronMutation(
  res: Response,
  result: { readonly kind: "confirmation_required"; readonly confirmation: unknown }
    | { readonly kind: "completed"; readonly value: unknown; readonly replayed: boolean },
): void {
  if (result.kind === "confirmation_required") {
    sendBoundedCronJson(res, 428, result);
    return;
  }
  sendBoundedCronJson(res, 200, result);
}

function sendBoundedCronJson(res: Response, status: number, value: unknown): void {
  const serialized = JSON.stringify(value);
  if (Buffer.byteLength(serialized, "utf8") > MAX_CRON_OPERATOR_RESPONSE_BYTES) {
    throw new CronOperatorError(
      "unavailable",
      "Cron operator response exceeded its bounded wire contract.",
      503,
    );
  }
  res.status(status).type("application/json").send(serialized);
}

function restartReason(reason: unknown): string {
  return typeof reason === "string" && reason.length > 0 && Buffer.byteLength(reason, "utf8") <= 256
    ? reason : "Agent restart is unavailable.";
}

async function boundedRestartVerify(verify: () => Promise<TuiRestartSupport>, deadlineMs: number): Promise<TuiRestartSupport> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(verify),
      new Promise<TuiRestartSupport>((resolve) => {
        timer = setTimeout(() => resolve({ supported: false, reason: "Supervisor verification timed out." }), deadlineMs);
        timer.unref();
      }),
    ]);
  } finally { if (timer !== undefined) clearTimeout(timer); }
}

async function describeRestartSupport(authority: TuiRestartAuthority | undefined): Promise<TuiRestartSupport> {
  if (authority === undefined) return { supported: false, reason: "Agent is not a supervised worker." };
  try {
    const support = await boundedRestartVerify(() => authority.verify(), 150);
    return support.supported === true ? { supported: true } : { supported: false, reason: restartReason(support.reason) };
  } catch {
    return { supported: false, reason: "Supervisor verification failed." };
  }
}

function authorize(req: Request, res: Response, apiKey: string | undefined): boolean {
  if (apiKey === undefined) {
    return true;
  }
  const presented = readAuthorizationBearer(req.header("authorization"));
  if (presented !== undefined && bearerTokensEqual(presented, apiKey)) {
    return true;
  }
  res.status(401).json({ error: { message: "Invalid API key.", code: "invalid_api_key" } });
  return false;
}

function boundedProviderAuthSessionId(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && Buffer.byteLength(value, "utf8") <= 128
    ? value
    : undefined;
}

function sendJsonError(res: Response, status: number, error: unknown): void {
  res.status(status).type("application/json").send(boundedErrorBody(error));
}

function sendContextImportError(
  res: Response,
  status: 409 | 500 | 501,
  code: "context_import_conflict" | "context_import_failed" | "context_import_unsupported",
  message: string,
  reason: "conversation_not_empty" | "idempotency_conflict" | "operation_failed" | "unsupported",
): void {
  res.setHeader("Cache-Control", "private, no-store, max-age=0");
  res.status(status).json({ error: { code, message, reason } });
}

/** Appended to a message the fence had to cut, so a reader is never handed a
 * truncated diagnostic as if it were the whole one. */
const TRUNCATED_MESSAGE_SUFFIX = "\u2026 [truncated]";

/**
 * Serialize one error envelope under the SHARED `/v1/info` body cap.
 *
 * `sendBoundedInfo` bounds a success body by shedding fields; an error body has
 * no field to shed — it is one diagnostic message — so it is bounded by
 * clamping that message instead, which is the one place truncating is
 * obviously correct. Bounding success and not failure is not a wire contract:
 * before this, a rejecting `info` provider answered whatever its message
 * measured (a real probe: 1,052,696 bytes against a 1,048,576-byte cap),
 * because the route's `.catch` lands here and this responder had no bound.
 *
 * `code` survives clamping — the console and the TUI switch on it — and the
 * message keeps its head, so a clamped body still names what failed.
 */
function boundedErrorBody(error: unknown): string {
  const message = errorToMessage(error);
  const rawCode = codeOf(error);
  // A `code` is an identifier, kept whole whenever it can be. A "code" that
  // alone overruns the cap is not an identifier, and dropping it is better than
  // letting it crowd out the message that explains the failure.
  const code = rawCode !== undefined
    && Buffer.byteLength(errorEnvelope(TRUNCATED_MESSAGE_SUFFIX, rawCode), "utf8") <= MAX_INFO_BODY_BYTES
    ? rawCode
    : undefined;
  const full = errorEnvelope(message, code);
  if (Buffer.byteLength(full, "utf8") <= MAX_INFO_BODY_BYTES) return full;
  return errorEnvelope(clampErrorMessage(message, code), code);
}

function errorEnvelope(message: string, code: string | undefined): string {
  return JSON.stringify({ error: { message, ...(code === undefined ? {} : { code }) } });
}

/**
 * A prefix of `message` whose envelope fits, plus the truncation marker.
 *
 * Measured against the SERIALIZED envelope, not the raw string, and shrunk in
 * PROPORTION to how far over the envelope is. Both halves matter: the overshoot
 * is counted in bytes while `kept` is counted in code units, and one unit can
 * escape to six bytes (`\u0007` -> `\\u0007`), so subtracting a byte overshoot
 * from a unit count deletes the entire message the moment escaping is heavy —
 * leaving a body that is bounded but says nothing about what failed.
 */
function clampErrorMessage(message: string, code: string | undefined): string {
  let kept = message;
  for (;;) {
    const candidate = kept + TRUNCATED_MESSAGE_SUFFIX;
    const bytes = Buffer.byteLength(errorEnvelope(candidate, code), "utf8");
    // The marker-only envelope was proven to fit before this was called, so the
    // loop cannot spin at length 0.
    if (bytes <= MAX_INFO_BODY_BYTES || kept.length === 0) return candidate;
    // Never drop less than an eighth, so a proportion that barely moves (the
    // envelope's own fixed overhead) still converges in O(log n) passes.
    const proportional = Math.floor(kept.length * (MAX_INFO_BODY_BYTES / bytes));
    kept = kept.slice(0, Math.min(proportional, kept.length - Math.ceil(kept.length / 8)));
    // Never end on a lone high surrogate split out of a pair.
    const last = kept.charCodeAt(kept.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) kept = kept.slice(0, -1);
  }
}

function sendBoundedJobs(res: Response, jobs: readonly unknown[]): void {
  const body = serializeBoundedJobs(jobs);
  if (body === undefined) {
    sendJsonError(
      res,
      413,
      new TuiAdapterError(
        "process_job_response_too_large",
        `Process-job list exceeds the ${String(MAX_PROCESS_JOBS_RESPONSE_BYTES)}-byte operator response bound.`,
      ),
    );
    return;
  }
  res.status(200).type("application/json").send(body);
}

function serializeBoundedJobs(jobs: readonly unknown[]): string | undefined {
  const parsed = parseProcessJobProjections(jobs);
  const selected = new Map<number, string>();
  let selectedCount = 0;
  let bodyBytes = Buffer.byteLength('{"jobs":[]}', "utf8");

  const add = (index: number, projection: ProcessJobProjection): boolean => {
    const serialized = JSON.stringify(projection);
    const nextBytes = bodyBytes
      + Buffer.byteLength(serialized, "utf8")
      + (selectedCount === 0 ? 0 : 1);
    if (nextBytes > MAX_PROCESS_JOBS_RESPONSE_BYTES) return false;
    selected.set(index, serialized);
    selectedCount += 1;
    bodyBytes = nextBytes;
    return true;
  };

  // The app can retain up to 32 starting/running and 64 queued records
  // alongside its terminal ceiling. Keep that complete control-plane view
  // even when large terminal projections require a smaller HTTP representation.
  for (const [index, projection] of parsed.entries()) {
    if (isActiveProcessJobProjection(projection) && !add(index, projection)) return undefined;
  }

  // Service lists are already newest-first. Select one deterministic terminal
  // prefix so a larger byte budget can only extend, never reshuffle, history.
  for (const [index, projection] of parsed.entries()) {
    if (isActiveProcessJobProjection(projection)) continue;
    if (!add(index, projection)) break;
  }

  const serialized = [...selected.entries()]
    .sort(([left], [right]) => left - right)
    .map(([, projection]) => projection);
  return `{"jobs":[${serialized.join(",")}]}`;
}

function isActiveProcessJobProjection(projection: ProcessJobProjection): boolean {
  return projection.state === "queued"
    || projection.state === "starting"
    || projection.state === "running";
}

function sendBoundedJob(res: Response, job: unknown, subagentActivity = false): void {
  const body = JSON.stringify(parseProcessJobProjection(job, { subagentActivity }));
  if (Buffer.byteLength(body, "utf8") > MAX_PROCESS_JOBS_RESPONSE_BYTES) {
    sendJsonError(
      res,
      413,
      new TuiAdapterError(
        "process_job_response_too_large",
        `Process-job projection exceeds the ${String(MAX_PROCESS_JOBS_RESPONSE_BYTES)}-byte operator response bound.`,
      ),
    );
    return;
  }
  res.status(200).type("application/json").send(body);
}

function codeOf(error: unknown): string | undefined {
  const candidate = (error as { code?: unknown } | null)?.code;
  return typeof candidate === "string" ? candidate : undefined;
}

function errorToMessage(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) {
    return error.message;
  }
  return String(error);
}

function normalizeBasePath(basePath: string): string {
  if (!basePath.startsWith("/")) {
    throw new TuiAdapterError("invalid_config", "basePath must start with '/'.");
  }
  return basePath.length === 1 ? "" : basePath.replace(/\/+$/u, "");
}
