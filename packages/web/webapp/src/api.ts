import { MAX_COMPACTION_PREVIEW_BYTES } from "@mono-agent/contracts/compaction-progress";
import { parseSettingsV2AntigravityModels, parseSettingsV2Effects, parseSettingsV2Preview, parseSettingsV2Saved, parseSettingsV2Snapshot,
  SETTINGS_V2_TRIGGER_FOLDERS_HEADER, SETTINGS_V2_HELPERS_HEADER, SETTINGS_V2_ANTIGRAVITY_HEADER, SETTINGS_V2_ANTIGRAVITY_HEADER_VALUE, SETTINGS_V2_SUBAGENT_ALL_MODELS_HEADER, SETTINGS_V2_SUBAGENT_ALL_MODELS_HEADER_VALUE, SETTINGS_V2_SUBAGENT_AGENT_DEFAULT_HEADER, SETTINGS_V2_SUBAGENT_AGENT_DEFAULT_HEADER_VALUE, SETTINGS_V2_CRON_HEADER, SETTINGS_V2_CRON_HEADER_VALUE, SETTINGS_V2_ENDPOINTS_HEADER, SETTINGS_V2_ENDPOINTS_HEADER_VALUE, SETTINGS_V2_TELEGRAM_WATCHDOG_HEADER, type SettingsV2Group, type SettingsV2PreviewInput, type SettingsV2Preview, type SettingsV2SaveInput,
} from "../../../channel-operator/src/agent-settings-v2.js";
import { withRequestTimeout } from "./request-timeout";
import type { ManagedSettingsStatus, SettingsEligibility, SettingsRecovery, SettingsRestoreReview, SettingsSaveRequest, SettingsV2RestoreReview, SettingsV2SaveRequest } from "../../src/managed-settings.js";
import { parseAgentSettingsSnapshot, parseAgentSettingsPreview, parseAgentSettingsSaved, type AgentSettingsPreview, type AgentSettingsPreviewInput, type AgentSettingsSaveInput } from "../../../channel-operator/src/agent-settings.js";
import type { WebCredentialSnapshot, WebCredentialSaveRequest, WebCredentialRequest, WebCredentialSaved } from "./types";
import type { WebCapabilityActionsSnapshot, WebCapabilityActionInput, WebCapabilityActionSaveInput, WebCapabilityActionPreview, WebCapabilityActionSaved } from "./types.js";
import type { WebCapabilitySetupSnapshot } from "./types.js";
import { normalizeBrowserCosts } from "../../src/cost-wire.js";
import { parseProviderUsageSnapshot, parseProviderUsageHistory, parseUsageHistoryRange, type UsageHistoryRange } from "@mono-agent/contracts/provider-usage";
import type {
  WebConsoleTimeAction, WebConsoleTimeActivity, WebConsoleTimeDeviceRequest, WebConsoleTimeDeviceResponse, WebConsoleTimeReport, WebConsoleTimeTracking,
} from "../../src/contracts.js";
import type { PatchWebConsoleAppearance, WebConsoleIdentity, WebCompactionPreview, WebThreadUsage, WebUsageSlice, WebUsageAnalytics } from "../../src/contracts.js";
import type { TagSummary, TagColor, ProjectColor } from "./types";
import type {
  ActiveThreads,
  InboxIndexPage,
  InboxPage,
  AgentSkillRegistry,
  AgentSummary,
  RestartOperation,
  RunPreset,
  AskAnswer,
  AskSnapshot,
  AskSubmissionResult,
  Bootstrap,
  ChannelConfigView,
  CronJob,
  CronMutationResult,
  CronOverview,
  CronReplyReceipt,
  CronReplySnapshotKind,
  CronRun,
  CronRunPage,
  LiveInputReceipt,
  McpAppPart,
  McpAppResource,
  MessagePage,
  MessagePart,
  ModelCatalogPage,
  ProcessJobProjection,
  ProjectSummary,
  ProviderAuthMethod,
  ProviderAuthCheckSessionSnapshot,
  ProviderAuthSessionSnapshot,
  ProviderAuthStatusSnapshot,
  PushSubscriptionStatus,
  StartTurnInput,
  SubmissionReceipt,
  ThreadDetail,
  ThreadPage,
  ThreadSearchPage,
  ThreadSummary,
  WebAttachment,
  WebMessage,
} from "./types";

import { recordEstimatedUsage, recordResponsePayload, recordTransferredBody } from "./data-usage";

export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(
    message: string,
    status: number,
    code?: string,
    details?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/**
 * One body, read once and counted once.
 *
 * The console's whole data story is only as honest as its meter, so the single
 * place every JSON body is decoded is the single place it is measured. `text()`
 * rather than `json()` because the decoded length is the fallback for a chunked
 * response that declared no `content-length`; the parse is identical either way.
 */
const readJson = async <T>(response: Response): Promise<T> => {
  const text = await response.text();
  recordResponsePayload(response, text);
  const parsed: T = JSON.parse(text);
  normalizeBrowserCosts(parsed);
  return parsed;
};

const readError = async (response: Response): Promise<ApiError> => {
  let message = `${response.status} ${response.statusText}`.trim();
  let code: string | undefined;
  let details: Readonly<Record<string, unknown>> | undefined;
  try {
    const payload = await readJson<{
      error?: string | { message?: string; code?: string; details?: unknown };
      message?: string;
      code?: string;
      details?: unknown;
    }>(response);
    if (typeof payload.error === "string") message = payload.error;
    if (payload.error && typeof payload.error === "object") {
      message = payload.error.message ?? message;
      code = payload.error.code;
      if (payload.error.details !== null
        && typeof payload.error.details === "object"
        && !Array.isArray(payload.error.details)) {
        details = payload.error.details as Readonly<Record<string, unknown>>;
      }
    }
    message = payload.message ?? message;
    code = payload.code ?? code;
    if (payload.details !== null && typeof payload.details === "object" && !Array.isArray(payload.details)) {
      details = payload.details as Readonly<Record<string, unknown>>;
    }
  } catch {
    // The status line is still useful when the response is not JSON.
  }
  return new ApiError(message, response.status, code, details);
};

/**
 * One request, and the response it is worth reading.
 *
 * `304` is let through, but only for a READ: it is the answer to a conditional
 * GET -- see {@link NOT_MODIFIED} -- and `readError` would turn the cheapest
 * response the server can give into a thrown "304 Not Modified". A write that
 * came back 304 is not an answer to anything this console asked, so it stays a
 * reported failure rather than a silent success.
 */
const send = async (path: string, init?: RequestInit): Promise<Response> => {
  const response = await fetch(path, {
    ...init,
    headers: {
      Accept: "application/json",
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...init?.headers,
    },
  });
  const method = (init?.method ?? "GET").toUpperCase();
  if (!response.ok && !(response.status === 304 && method === "GET")) throw await readError(response);
  return response;
};

const request = async <T>(path: string, init?: RequestInit): Promise<T> => {
  const response = await send(path, init);
  // Only a conditional read can be answered this way, and this one quoted no
  // validator: there is no held copy for the status line to confirm, so there
  // is nothing to return. Reported rather than papered over with an empty body.
  if (response.status === 304) {
    throw new ApiError("The server answered a read that quoted no validator with 304.", 304);
  }
  return await readJson<T>(response);
};

const cronMutation = async <T>(
  path: string,
  body: Readonly<Record<string, unknown>>,
): Promise<CronMutationResult<T>> => {
  const response = await fetch(path, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "X-Mono-Agent-Web-Origin": window.location.origin,
    },
    body: JSON.stringify(body),
  });
  if (!response.ok && response.status !== 428) throw await readError(response);
  return await readJson<CronMutationResult<T>>(response);
};

/**
 * The server's answer to a conditional read: what this console holds is still
 * current.
 *
 * A distinct value rather than `undefined`, so a caller that forgets to handle
 * it fails a type check instead of quietly reading it as "nothing there".
 */
export const NOT_MODIFIED = Symbol("not modified");
export type NotModified = typeof NOT_MODIFIED;

/** A response body, plus the validator a later read of it may quote. */
type Validated<T> = T & { readonly etag?: string };

/** A conversation read, carrying the validator its response was served with. */
export type ReadThreadDetail = Validated<ThreadDetail>;

const validatedRequest = async <T>(
  path: string,
  etag: string | undefined,
  init?: RequestInit,
): Promise<Validated<T> | NotModified> => {
  const response = await send(path, {
    ...init,
    headers: {
      ...init?.headers,
      ...(etag === undefined ? {} : { "If-None-Match": etag }),
    },
  });
  if (response.status === 304) return NOT_MODIFIED;
  const value = await readJson<T>(response);
  const served = response.headers.get("ETag");
  return { ...value, ...(served === null ? {} : { etag: served }) };
};

/** Reject a compromised/stale DTO that tries to move a private rich-part request off origin. */
export const sameOriginReplyUrl = (value: string): string => {
  const url = new URL(value, window.location.origin);
  if (url.origin !== window.location.origin || !url.pathname.startsWith("/api/v1/threads/")) {
    throw new Error("The reply part endpoint is not on this console origin.");
  }
  return `${url.pathname}${url.search}`;
};

type ReplyAttachmentPart = Extract<MessagePart, { readonly type: "attachment" }>;
type RichReplyPart = ReplyAttachmentPart | McpAppPart;
type RichReplyType = RichReplyPart["type"];
const inFlightReplyAccessRefreshes = new WeakMap<
  AbortSignal,
  Map<string, Promise<RichReplyPart>>
>();

/** Adopt only the exact rich part returned by an authenticated access refresh. */
export type ReplyAccessRefreshHandler<T extends RichReplyType> = (
  part: Extract<RichReplyPart, { readonly type: T }>,
) => void;

interface ReplyEndpoint {
  readonly type: RichReplyType;
  readonly partId: string;
  readonly accessPath: string;
}

const replyEndpoint = (value: string): ReplyEndpoint => {
  const sameOrigin = sameOriginReplyUrl(value);
  const url = new URL(sameOrigin, window.location.origin);
  const match = /^\/api\/v1\/threads\/([^/]+)\/messages\/([^/]+)\/(reply-attachments|mcp-apps)\/([^/]+)(\/content|\/requests)?$/u
    .exec(url.pathname);
  if (match === null) throw new Error("The reply part endpoint has an invalid route.");
  const [, , , family, encodedPartId, suffix = ""] = match;
  const type = family === "reply-attachments" ? "attachment" : "mcp_app";
  if ((type === "attachment" && suffix !== "/content") || (type === "mcp_app" && suffix === "/content")) {
    throw new Error("The reply part endpoint has an invalid route.");
  }
  let partId: string;
  try {
    partId = decodeURIComponent(encodedPartId!);
  } catch {
    throw new Error("The reply part endpoint has an invalid identifier.");
  }
  const basePath = suffix.length === 0 ? url.pathname : url.pathname.slice(0, -suffix.length);
  return { type, partId, accessPath: `${basePath}/access` };
};

export const isReplyAccessExpired = (error: unknown): error is ApiError =>
  error instanceof ApiError && error.code === "reply_access_expired";

const refreshReplyPartAccess = async <T extends RichReplyType>(
  staleUrl: string,
  expectedType: T,
  signal?: AbortSignal,
): Promise<Extract<RichReplyPart, { readonly type: T }>> => {
  const endpoint = replyEndpoint(staleUrl);
  if (endpoint.type !== expectedType) throw new Error("The reply part endpoint type changed.");
  const payload = await request<{ readonly part: MessagePart }>(endpoint.accessPath, {
    method: "POST",
    headers: { "X-Mono-Agent-Web-Origin": window.location.origin },
    ...(signal === undefined ? {} : { signal }),
  });
  const part = payload.part;
  if (part.type !== expectedType || part.id !== endpoint.partId) {
    throw new Error("The refreshed reply part identity changed.");
  }
  let capabilityUrls: readonly string[];
  if (part.type === "attachment") {
    if (part.contentUrl === undefined) {
      throw new Error("The refreshed reply part has no private endpoint.");
    }
    capabilityUrls = [part.contentUrl];
  } else {
    if (part.resourceUrl === undefined || part.bridgeUrl === undefined) {
      throw new Error("The refreshed MCP App has incomplete private endpoints.");
    }
    capabilityUrls = [part.resourceUrl, part.bridgeUrl];
  }
  for (const capabilityUrl of capabilityUrls) {
    const refreshedEndpoint = replyEndpoint(capabilityUrl);
    if (
      refreshedEndpoint.type !== endpoint.type
      || refreshedEndpoint.partId !== endpoint.partId
      || refreshedEndpoint.accessPath !== endpoint.accessPath
    ) {
      throw new Error("The refreshed reply part binding changed.");
    }
  }
  return part as Extract<RichReplyPart, { readonly type: T }>;
};

const coordinatedReplyPartAccessRefresh = async <T extends RichReplyType>(
  staleUrl: string,
  expectedType: T,
  signal?: AbortSignal,
): Promise<Extract<RichReplyPart, { readonly type: T }>> => {
  if (signal === undefined) return await refreshReplyPartAccess(staleUrl, expectedType);
  const endpoint = replyEndpoint(staleUrl);
  const key = `${expectedType}:${endpoint.accessPath}`;
  let byEndpoint = inFlightReplyAccessRefreshes.get(signal);
  if (byEndpoint === undefined) {
    byEndpoint = new Map();
    inFlightReplyAccessRefreshes.set(signal, byEndpoint);
  }
  let pending = byEndpoint.get(key);
  if (pending === undefined) {
    pending = refreshReplyPartAccess(staleUrl, expectedType, signal).finally(() => {
      if (byEndpoint?.get(key) === pending) byEndpoint.delete(key);
      if (byEndpoint?.size === 0) inFlightReplyAccessRefreshes.delete(signal);
    });
    byEndpoint.set(key, pending);
  }
  const refreshed = await pending;
  if (refreshed.type !== expectedType) throw new Error("The refreshed reply part type changed.");
  return refreshed as Extract<RichReplyPart, { readonly type: T }>;
};

const withReplyAccessRetry = async <T extends RichReplyType, TResult>(
  initialUrl: string,
  type: T,
  refreshedUrl: (part: Extract<RichReplyPart, { readonly type: T }>) => string | undefined,
  operation: (url: string) => Promise<TResult>,
  signal?: AbortSignal,
  onAccessRefreshed?: ReplyAccessRefreshHandler<T>,
): Promise<TResult> => {
  try {
    return await operation(sameOriginReplyUrl(initialUrl));
  } catch (error) {
    if (!isReplyAccessExpired(error) || signal?.aborted === true) throw error;
  }
  const refreshed = await coordinatedReplyPartAccessRefresh(initialUrl, type, signal);
  const nextUrl = refreshedUrl(refreshed);
  if (nextUrl === undefined) throw new Error("The refreshed reply part has no private endpoint.");
  const boundNextUrl = sameOriginReplyUrl(nextUrl);
  signal?.throwIfAborted();
  // The caller owns the in-memory DTO projection. Hand it only the validated,
  // exact-type/exact-id refresh result so later operations can stop replaying
  // the stale capability without granting any broader renewal authority.
  onAccessRefreshed?.(refreshed);
  // Only an authenticated expiry response reaches this retry, and the newly
  // minted request is attempted exactly once.
  return await operation(boundNextUrl);
};

/**
 * How much of one bucket the sidebar asks for.
 *
 * It used to ask for 200 rows -- the server's whole per-bucket cap -- on every
 * agent switch, every archive toggle and every cron refresh, which is the same
 * page the bootstrap had just delivered. A sidebar shows a handful of rows and
 * pages from there, so a page is what it now requests.
 */
export const THREAD_PAGE_LIMIT = 50;

/**
 * Half of it on a lean link.
 *
 * A sidebar shows a handful of rows before anything is scrolled, and every row
 * carries a title, a preview and a run state. Paging is one tap; a page nobody
 * reads is bytes nobody asked for.
 */
export const LEAN_THREAD_PAGE_LIMIT = 25;

/**
 * How much older transcript one "load older" buys.
 *
 * The server's own page for a cold read is 30 messages; this is the walk
 * backwards from there, and it used to ask for the ceiling.
 */
export const MESSAGE_PAGE_LIMIT = 30;
export const LEAN_MESSAGE_PAGE_LIMIT = 15;

/**
 * The bucket a bootstrap should carry.
 *
 * A bootstrap answers with one page of one `(sourceId, archived)` bucket and
 * says which one it chose. An absent `sourceId` is answered with the agent of
 * the current conversation rather than refused, which is what a console with
 * no stored selection asks for on its very first request.
 */
export interface BootstrapScope {
  readonly sourceId?: string;
  readonly archived?: boolean;
  readonly limit?: number;
  readonly scope?: "chats";
}

const recordOf = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
const safeNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
function validUsageSlice(value: unknown): value is WebUsageSlice {
  const slice = recordOf(value);
  if (slice === null || (slice.pending !== undefined && slice.pending !== true) || (slice.costUsd !== undefined && slice.costUsd !== null && !safeNumber(slice.costUsd))
    || (slice.knownCostUsd !== undefined && !safeNumber(slice.knownCostUsd))
    || (slice.costUnknown !== undefined && slice.costUnknown !== true)
    || (slice.tokensPartial !== undefined && slice.tokensPartial !== true)
    || (slice.costPartial !== undefined && slice.costPartial !== true)) return false;
  if (slice.tokens === undefined) return true;
  const tokens = recordOf(slice.tokens);
  return tokens !== null && ["input", "cacheRead", "cacheWrite", "output"].every((key) => Number.isSafeInteger(tokens[key]) && Number(tokens[key]) >= 0);
}
export function parseThreadUsage(value: unknown): WebThreadUsage {
  normalizeBrowserCosts(value);
  const usage = recordOf(value);
  const compaction = recordOf(usage?.compaction);
  const upkeep = recordOf(usage?.upkeep);
  if (usage === null || !validUsageSlice(usage.total)
    || (usage.upkeep !== undefined && (!validUsageSlice(usage.upkeep) || upkeep === null
      || !Number.isSafeInteger(upkeep.operations) || Number(upkeep.operations) < 0))
    || (usage.compaction !== undefined && (!validUsageSlice(usage.compaction) || compaction === null
      || !Number.isSafeInteger(compaction.requests) || Number(compaction.requests) < 1
      || (compaction.requestsWithUsage !== undefined && (!Number.isSafeInteger(compaction.requestsWithUsage) || Number(compaction.requestsWithUsage) < 0
        || Number(compaction.requestsWithUsage) > Number(compaction.requests)))))
    || (usage.settledAssistantTurns !== undefined
      && (!Number.isSafeInteger(usage.settledAssistantTurns) || Number(usage.settledAssistantTurns) < 0))
    || typeof usage.computedAt !== "string" || Number.isNaN(Date.parse(usage.computedAt))
    || !Array.isArray(usage.byModel) || !usage.byModel.every((row: unknown) => {
      const model = recordOf(row);
      return validUsageSlice(row) && model !== null && (model.model === undefined || typeof model.model === "string");
    }) || (usage.subagents !== undefined && (!validUsageSlice(usage.subagents)
      || !Number.isSafeInteger(recordOf(usage.subagents)?.runs) || Number(recordOf(usage.subagents)?.runs) < 1
      || (recordOf(usage.subagents)?.runsWithTokens !== undefined
        && (!Number.isSafeInteger(recordOf(usage.subagents)?.runsWithTokens)
          || Number(recordOf(usage.subagents)?.runsWithTokens) < 0
          || Number(recordOf(usage.subagents)?.runsWithTokens) > Number(recordOf(usage.subagents)?.runs)))))) {
    throw new Error("Invalid conversation usage response.");
  }
  return usage as unknown as WebThreadUsage;
}

/** Strict console time tracking state; anything else is refused rather than guessed. */
export function parseConsoleTimeTracking(value: unknown): WebConsoleTimeTracking {
  const fail = (): never => { throw new Error("Invalid console time tracking response."); };
  const outer = recordOf(value);
  const t = recordOf(outer?.tracking);
  if (!outer || !t || Object.keys(outer).length !== 1) return fail();
  const date = (v: unknown) => typeof v === "string" && v.length <= 35 && Number.isFinite(Date.parse(v));
  if (Object.keys(t).some(key => !["state", "epoch", "since", "retentionDays", "hasHistory", "serverTime"].includes(key))
    || !["off", "on", "paused"].includes(t.state as string) || t.retentionDays !== 90 || typeof t.hasHistory !== "boolean" || !date(t.serverTime)
    || (t.state === "off" ? t.epoch !== undefined || t.since !== undefined : typeof t.epoch !== "string" || !/^[0-9a-f-]{36}$/u.test(t.epoch) || !date(t.since))) fail();
  return t as unknown as WebConsoleTimeTracking;
}

const consoleTimeDeviceName = (v: unknown) => typeof v === "string" && [...v].length >= 1 && [...v].length <= 40;
const consoleTimeDeviceId = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 1;

/** This browser profile's device answer; `device` is null at the console's device limit. */
export function parseConsoleTimeDevice(value: unknown): WebConsoleTimeDeviceResponse {
  const fail = (): never => { throw new Error("Invalid console time device response."); };
  const outer = recordOf(value);
  if (!outer || Object.keys(outer).some(key => key !== "device" && key !== "tracking")) return fail();
  const tracking = parseConsoleTimeTracking({ tracking: outer.tracking });
  if (outer.device === null) return { device: null, tracking };
  const device = recordOf(outer.device);
  if (!device || !consoleTimeDeviceId(device.deviceId) || !consoleTimeDeviceName(device.name)) fail();
  return { device: { deviceId: device!.deviceId as number, name: device!.name as string }, tracking };
}

/**
 * Shape check of the bounded console time report: every field the screen
 * renders is checked here, so a malformed answer is an error, never a crash.
 * Titles stay untrusted text for rendering.
 */
export function parseConsoleTimeReport(value: unknown): WebConsoleTimeReport {
  const fail = (): never => { throw new Error("Invalid console time report."); };
  const r = recordOf(value);
  const dateText = (v: unknown) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(v);
  const instant = (v: unknown) => typeof v === "string" && v.length <= 35 && Number.isFinite(Date.parse(v));
  const text = (v: unknown) => typeof v === "string" && v.length <= 4_096;
  const id = (v: unknown) => typeof v === "string" && v.length > 0 && v.length <= 512;
  const seconds = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
  const optionalSeconds = (v: unknown) => v === undefined || seconds(v);
  const list = (v: unknown, max: number) => Array.isArray(v) && v.length <= max && v.every(item => recordOf(item) !== null) ? v as Record<string, unknown>[] : fail();
  if (!r || r.schema !== "mono-agent.console-time.v1" || !text(r.timeZone) || !dateText(r.startDate) || !dateText(r.endDate)
    || !instant(r.computedAt) || !instant(r.retainedFrom) || typeof r.partialRange !== "boolean") return fail();
  parseConsoleTimeTracking({ tracking: r.tracking });
  const totals = recordOf(r.totals);
  if (!totals || !seconds(totals.seconds) || !seconds(totals.conversationSeconds) || !optionalSeconds(totals.otherSeconds)) fail();
  const days = list(r.days, 90);
  if (days.length < 1) fail();
  for (const day of days) if (!dateText(day.date) || !seconds(day.seconds) || !seconds(day.conversationSeconds) || !optionalSeconds(day.otherSeconds)) fail();
  for (const row of list(r.agents, 50)) if (!id(row.sourceId) || !text(row.label) || !seconds(row.seconds) || !seconds(row.unassignedSeconds)) fail();
  for (const row of list(r.projects, 50)) if (!id(row.projectId) || !id(row.sourceId) || !text(row.name) || !seconds(row.seconds)) fail();
  for (const row of list(r.devices, 20)) if (!consoleTimeDeviceId(row.deviceId) || !consoleTimeDeviceName(row.name) || !seconds(row.seconds)) fail();
  if (!seconds(r.unattributedDeviceSeconds)) fail();
  for (const row of list(r.conversations, 100)) {
    if (!id(row.threadId) || !id(row.sourceId) || !(row.projectId === null || id(row.projectId)) || !text(row.title)
      || typeof row.archived !== "boolean" || !seconds(row.seconds)) fail();
  }
  const scope = recordOf(r.scope);
  const scopeValid = scope !== null && (scope.kind === "console"
    || (scope.kind === "agent" && id(scope.sourceId) && text(scope.label))
    || (scope.kind === "project" && id(scope.projectId) && id(scope.sourceId) && text(scope.name))
    || (scope.kind === "conversation" && id(scope.threadId) && id(scope.sourceId) && text(scope.title)));
  if (!scopeValid) fail();
  const omitted = recordOf(r.omitted);
  const omittedRow = (v: unknown) => { const row = recordOf(v); return row !== null && seconds(row.count) && seconds(row.seconds); };
  if (!omitted || !omittedRow(omitted.agents) || !omittedRow(omitted.projects) || !omittedRow(omitted.conversations) || !omittedRow(omitted.devices)) fail();
  return value as WebConsoleTimeReport;
}

export function parseUsageAnalytics(value: unknown): WebUsageAnalytics {
  normalizeBrowserCosts(value);
  const fail = (): never => { throw new Error("Invalid usage analytics response."); };
  const closed = (v: unknown, keys: readonly string[]) => {
    const object = recordOf(v);
    if (!object || Object.keys(object).some(key => !keys.includes(key))) return fail();
    return object;
  };
  const fields = ["pending", "tokens", "costUsd", "knownCostUsd", "costUnknown", "tokensPartial", "costPartial"];
  const slice = (v: unknown, extra: readonly string[] = []) => {
    const object = closed(v, [...fields, ...extra]);
    if (!validUsageSlice(object)) fail();
    if (object.tokens !== undefined) closed(object.tokens, ["input", "output", "cacheRead", "cacheWrite"]);
    return object;
  };
  const date = (v: unknown): v is string => typeof v === "string" && v.length <= 35 && Number.isFinite(Date.parse(v));
  const text = (v: unknown, max = 4096): v is string => typeof v === "string" && v.length <= max;
  const array = (v: unknown, max: number): unknown[] => Array.isArray(v) && v.length <= max && Object.keys(v).length === v.length ? v : fail();
  const a = closed(value, ["schema", "sourceId", "from", "to", "bucket", "timeZone", "computedAt", "attribution", "scope", "total", "buckets", "topConversations", "topProjects", "unassignedUsage", "coverage"]);
  if (a.schema !== "mono-agent.usage-analytics.v1" || !text(a.sourceId, 256) || a.scope !== "retained-conversations" || a.attribution !== "message-created-at" || !date(a.computedAt)) fail();
  parseUsageHistoryRange({ from: a.from, to: a.to, bucket: a.bucket, timeZone: a.timeZone });
  slice(a.total); slice(a.unassignedUsage);
  for (const input of array(a.buckets, 169)) {
    const b = closed(input, ["start", "end", "total", "models"]);
    if (!date(b.start) || !date(b.end) || Date.parse(b.end) <= Date.parse(b.start)) fail();
    slice(b.total);
    for (const input of array(b.models, 21)) {
      const m = slice(input, ["model", "provider", "other"]);
      if (m.model !== null && !text(m.model, 512) || m.provider !== null && !text(m.provider, 128) || m.other !== undefined && m.other !== true) fail();
    }
  }
  for (const input of array(a.topConversations, 10)) {
    const t = closed(input, ["threadId", "title", "usage"]); if (!text(t.threadId, 256) || !text(t.title)) fail(); slice(t.usage);
  }
  for (const input of array(a.topProjects, 10)) {
    const p = closed(input, ["projectId", "name", "usage", "projectSummaryUsage"]); if (!text(p.projectId, 256) || !text(p.name)) fail(); slice(p.usage); slice(p.projectSummaryUsage);
  }
  const c = closed(a.coverage, ["messages", "conversations", "projects", "containsRunningUsage", "tokensPartial", "costPartial"]);
  for (const key of ["messages", "conversations", "projects"]) if (!Number.isSafeInteger(c[key]) || Number(c[key]) < 0 || Number(c[key]) > 100_000) fail();
  for (const key of ["containsRunningUsage", "tokensPartial", "costPartial"]) if (typeof c[key] !== "boolean") fail();
  return a as unknown as WebUsageAnalytics;
}

function revokeAgentAccess(threadId: string, body:
  | { turnId: string; capability: "browser" | "computer" }
  | { capability: "browser"; off: true }) {
  return withRequestTimeout(10_000, signal => request<{ stopped: boolean; thread: ThreadSummary }>(
    `/api/v1/threads/${encodeURIComponent(threadId)}/agent-access/stop`,
    { method: "POST", body: JSON.stringify(body), redirect: "error", cache: "no-store", signal },
  ));
}

export const api = {
  async exportPdf(threadId: string, signal?: AbortSignal): Promise<{ blob: Blob; filename: string }> {
    const response = await fetch(`/api/v1/threads/${encodeURIComponent(threadId)}/export/pdf`, {
      method: "POST", credentials: "same-origin", ...(signal ? { signal } : {}),
    });
    if (!response.ok) throw await readError(response);
    if (response.headers.get("content-type")?.split(";", 1)[0] !== "application/pdf") {
      await response.body?.cancel().catch(() => undefined);
      throw new Error("The server did not return a PDF. Try again.");
    }
    const limit = 32 * 1024 * 1024;
    if (Number(response.headers.get("content-length")) > limit || !response.body) {
      await response.body?.cancel().catch(() => undefined); throw new Error("The PDF download is too large or unavailable.");
    }
    const reader = response.body.getReader(); const chunks: Uint8Array<ArrayBuffer>[] = []; let size = 0;
    try {
      while (true) {
        const next = await reader.read(); if (next.done) break;
        size += next.value.length;
        if (size > limit) throw new Error("The PDF download is too large.");
        chunks.push(Uint8Array.from(next.value));
      }
    } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
    recordTransferredBody(size);
    const blob = new Blob(chunks, { type: "application/pdf" });
    const header = new Uint8Array(5); let copied = 0;
    for (const chunk of chunks) {
      const part = chunk.subarray(0, 5 - copied); header.set(part, copied); copied += part.length;
      if (copied === 5) break;
    }
    if (new TextDecoder().decode(header) !== "%PDF-") throw new Error("The PDF download is invalid. Try again.");
    const disposition = response.headers.get("content-disposition") ?? "";
    let filename = /filename="([^"]+)"/u.exec(disposition)?.[1] ?? "conversation.pdf";
    const encoded = /filename\*=UTF-8''([^;]+)/iu.exec(disposition)?.[1];
    if (encoded) { try { filename = decodeURIComponent(encoded); } catch { /* ASCII fallback */ } }
    filename = filename.replace(/[\x00-\x1f\x7f/\\]/gu, "_").slice(0, 150);
    if (!filename.endsWith(".pdf")) filename = "conversation.pdf";
    return { blob, filename };
  },
  transcribe: (threadId: string, audio: Blob, signal: AbortSignal) => request<{ readonly text: string }>(`/api/v1/threads/${encodeURIComponent(threadId)}/transcriptions`, { method: "POST", body: audio, signal, cache: "no-store", headers: { "Content-Type": audio.type } }),
  branches: (id: string, signal?: AbortSignal) => request<{ threads: ThreadSummary[] }>(
    `/api/v1/threads/${encodeURIComponent(id)}/branches`, { signal, cache: "no-store" }),
  branchContext: (id: string, signal: AbortSignal) => request<import("../../src/contracts.js").WebBranchContext>(`/api/v1/threads/${encodeURIComponent(id)}/branch/context`, { signal, cache: "no-store" }),
  branchAction: async (id: string, { kind, ...body }: import("./branches").BranchAction, signal: AbortSignal) => {
    const path = kind === "create" ? "branches" : `branch/${kind}`;
    const result = await request<{ thread: ThreadSummary }>(`/api/v1/threads/${encodeURIComponent(id)}/${path}`, {
      method: "POST", body: JSON.stringify(body), signal, cache: "no-store",
    });
    return result.thread;
  },
  threadUsage: async (threadId: string, signal?: AbortSignal): Promise<WebThreadUsage> => {
    const response = await request<{ usage: unknown }>(`/api/v1/threads/${encodeURIComponent(threadId)}/usage`, { signal });
    return parseThreadUsage(response.usage);
  },
  wakeSchedule: (threadId: string, signal?: AbortSignal) =>
    request<{ schedule: import("../../src/contracts.js").WebWakeSchedule | null }>(`/api/v1/threads/${encodeURIComponent(threadId)}/wake-schedule`, { signal }),
  saveWakeSchedule: (threadId: string, definition: import("../../src/contracts.js").WebWakeScheduleDefinition, expectedRevision?: number) =>
    request<{ schedule: import("../../src/contracts.js").WebWakeSchedule }>(`/api/v1/threads/${encodeURIComponent(threadId)}/wake-schedule`, {
      method: expectedRevision === undefined ? "POST" : "PUT",
      headers: { "X-Mono-Agent-Web-Origin": window.location.origin },
      body: JSON.stringify({ ...definition, ...(expectedRevision === undefined ? {} : { expectedRevision }) }),
    }),
  setWakeState: (threadId: string, expectedRevision: number, state: "active" | "paused") =>
    request<{ schedule: import("../../src/contracts.js").WebWakeSchedule }>(`/api/v1/threads/${encodeURIComponent(threadId)}/wake-schedule`, {
      method: "PATCH", headers: { "X-Mono-Agent-Web-Origin": window.location.origin },
      body: JSON.stringify({ expectedRevision, state }),
    }),
  deleteWakeSchedule: async (threadId: string, expectedRevision: number): Promise<void> => {
    await send(`/api/v1/threads/${encodeURIComponent(threadId)}/wake-schedule`, {
      method: "DELETE", headers: { "X-Mono-Agent-Web-Origin": window.location.origin },
      body: JSON.stringify({ expectedRevision }),
    });
  },
  bootstrap: (signal?: AbortSignal, scope?: BootstrapScope) => {
    const query = new URLSearchParams();
    if (scope?.sourceId !== undefined) query.set("sourceId", scope.sourceId);
    if (scope?.archived !== undefined) query.set("archived", String(scope.archived));
    if (scope?.limit !== undefined) query.set("limit", String(scope.limit));
    if (scope?.scope !== undefined) query.set("scope", scope.scope);
    const search = query.toString();
    return request<Bootstrap>(
      search === "" ? "/api/v1/bootstrap" : `/api/v1/bootstrap?${search}`,
      { signal },
    );
  },

  /** Intentional private read; bypass transcript caches and generic response instrumentation. */
  compactionPreview: async (threadId: string, markerId: string, signal: AbortSignal): Promise<WebCompactionPreview | undefined> => {
    const response = await fetch(`/api/v1/threads/${encodeURIComponent(threadId)}/compactions/${encodeURIComponent(markerId)}/preview`, {
      method: "POST", body: "{}", cache: "no-store", redirect: "error", signal,
      headers: { Accept: "application/json", "Content-Type": "application/json", "X-Mono-Agent-Web-Origin": window.location.origin },
    });
    if (!response.ok || response.body === null || !response.headers.get("content-type")?.startsWith("application/json")) {
      await response.body?.cancel(); return;
    }
    const reader = response.body.getReader(), decoder = new TextDecoder("utf-8", { fatal: true });
    let source = "", bytes = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > 6 * MAX_COMPACTION_PREVIEW_BYTES + 512) return;
        source += decoder.decode(value, { stream: true });
      }
      source += decoder.decode();
    } finally { await reader.cancel().catch(() => undefined); }
    if (signal.aborted) return;
    // Never let an invalid JSON error echo a fragment of the private response.
    let body: Record<string, unknown> | null;
    try { body = recordOf(JSON.parse(source)); } catch { return; }
    if (typeof body?.text !== "string" || !body.text.trim() || typeof body.redacted !== "boolean"
      || new TextEncoder().encode(body.text).byteLength > MAX_COMPACTION_PREVIEW_BYTES) return;
    const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
    const before = count(body.tokensBefore), after = count(body.tokensAfter);
    return { text: body.text, redacted: body.redacted,
      ...(before === undefined ? {} : { tokensBefore: before }), ...(after === undefined ? {} : { tokensAfter: after }),
      ...(typeof body.tokenCountsExact === "boolean" ? { tokenCountsExact: body.tokenCountsExact } : {}),
    };
  },
  /** Promptless manual compaction of one idle conversation; returns counts only. */
  compactThread: (threadId: string) => request<import("@mono-agent/contracts").AgentManualCompactionResult>(
    `/api/v1/threads/${encodeURIComponent(threadId)}/compact`,
    { method: "POST", body: JSON.stringify({}) },
  ),
  /**
   * One whole conversation, with the validator the response carried.
   *
   * The `etag` rides along on every read so a later one can quote it. It is an
   * ADDITION to {@link ThreadDetail}, so nothing that only wants the transcript
   * has to know about it.
   */
  thread: async (threadId: string, signal?: AbortSignal): Promise<ReadThreadDetail> => {
    const read = await validatedRequest<ThreadDetail>(
      `/api/v1/threads/${encodeURIComponent(threadId)}`,
      undefined,
      { signal },
    );
    // Unreachable: `validatedRequest` only answers this way to a request that
    // quoted a validator, and this one quoted none.
    if (read === NOT_MODIFIED) {
      throw new ApiError("The server answered a read that quoted no validator with 304.", 304);
    }
    return read;
  },

  /**
   * The same conversation, read CONDITIONALLY.
   *
   * {@link NOT_MODIFIED} is the server confirming what this console already
   * holds, for the cost of a status line instead of a transcript -- which is
   * what makes a reconnect or an app-switch resume nearly free. Never `?full=1`
   * for the same reason {@link api.message} is not: the console's held copy is
   * the DEFAULT shape, and deltas chain onto it.
   */
  threadIfChanged: (threadId: string, etag: string, signal?: AbortSignal) =>
    validatedRequest<ThreadDetail>(
      `/api/v1/threads/${encodeURIComponent(threadId)}`,
      etag,
      { signal },
    ),

  threads: (
    sourceId: string,
    archived: boolean,
    before?: string,
    signal?: AbortSignal,
    limit: number = THREAD_PAGE_LIMIT,
  ) => {
    const query = new URLSearchParams({
      sourceId,
      archived: String(archived),
      limit: String(limit),
      scope: "chats",
    });
    if (before !== undefined) query.set("before", before);
    return request<ThreadPage>(`/api/v1/threads?${query.toString()}`, { signal });
  },

  /**
   * One project's member conversations, newest first.
   *
   * Unlike `threads` this names no archive bucket: the page shows active
   * members, and a member archived elsewhere drops out on the next read. No
   * scope either: the page lists members only, whatever started them.
   */
  projectThreads: (
    sourceId: string,
    projectId: string,
    before?: string,
    signal?: AbortSignal,
    limit: number = THREAD_PAGE_LIMIT,
  ) => {
    const query = new URLSearchParams({
      sourceId,
      archived: "false",
      limit: String(limit),
      projectId,
    });
    if (before !== undefined) query.set("before", before);
    return request<ThreadPage>(`/api/v1/threads?${query.toString()}`, { signal });
  },

  /**
   * What the WHOLE fleet has in flight -- the one read on this client that is
   * not scoped to an agent or an archive bucket.
   *
   * No parameters, by contract: the scope and the cap are fixed server-side, so
   * there is nothing here for a console to walk. It is re-read after any event
   * that could have changed what is running, and the response settles
   * membership, truncation and the per-agent counts together.
   */
  activeThreads: (signal?: AbortSignal) =>
    request<ActiveThreads>("/api/v1/threads/active", { signal }),

  /**
   * The Inbox: logical notifications across every agent, newest first. Read
   * state is this device's own and is never sent.
   */
  inbox: (options: { readonly limit?: number; readonly before?: string } = {}, signal?: AbortSignal) => {
    const query = new URLSearchParams();
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    if (options.before !== undefined) query.set("before", options.before);
    const suffix = query.size === 0 ? "" : `?${query.toString()}`;
    return request<InboxPage>(`/api/v1/inbox${suffix}`, { signal, cache: "no-store" });
  },

  /** Lean unread metadata for the same rows; no titles or previews. */
  inboxIndex: (options: { readonly limit?: number; readonly before?: string } = {}, signal?: AbortSignal) => {
    const query = new URLSearchParams();
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    if (options.before !== undefined) query.set("before", options.before);
    const suffix = query.size === 0 ? "" : `?${query.toString()}`;
    return request<InboxIndexPage>(`/api/v1/inbox/index${suffix}`, { signal, cache: "no-store" });
  },

  /**
   * Server-side search over titles and message prose. Unlike `threads`, this is
   * not limited to a loaded page: it is the only way to reach a conversation
   * older than the sidebar has fetched.
   */
  searchThreads: (sourceId: string, query: string, signal?: AbortSignal) => {
    const params = new URLSearchParams({ sourceId, q: query, scope: "chats" });
    return request<ThreadSearchPage>(
      `/api/v1/threads/search?${params.toString()}`,
      { signal },
    );
  },

  /**
   * One tool call's untruncated payloads, for a row the server sent a preview
   * of. Addressed by (conversation, message, call): the tool-call id alone is
   * not a capability and the server refuses it on its own.
   */
  toolCallPart: async (
    threadId: string,
    messageId: string,
    toolCallId: string,
    signal?: AbortSignal,
  ) => {
    const result = await request<{ readonly part: MessagePart }>(
      `/api/v1/threads/${encodeURIComponent(threadId)}`
      + `/messages/${encodeURIComponent(messageId)}`
      + `/tool-calls/${encodeURIComponent(toolCallId)}`,
      { ...(signal === undefined ? {} : { signal }) },
    );
    return result.part;
  },

  /**
   * ONE message, by id.
   *
   * What a console reads when a `message.delta` cannot be applied: the version
   * it holds is not the one the ops were diffed against, the message is not
   * held at all, or a hint named a row it already has. Repairing one message is
   * the alternative to re-reading the whole conversation around it, which is
   * the cost the delta stream exists to remove.
   *
   * Never `?full=1`: deltas describe the DEFAULT shape, and a transcript read
   * untruncated could not take one.
   */
  message: async (threadId: string, messageId: string, signal?: AbortSignal) => {
    const result = await request<{ readonly message: WebMessage }>(
      `/api/v1/threads/${encodeURIComponent(threadId)}`
      + `/messages/${encodeURIComponent(messageId)}`,
      { ...(signal === undefined ? {} : { signal }) },
    );
    return result.message;
  },

  messages: (
    threadId: string,
    before: string,
    signal?: AbortSignal,
    limit: number = MESSAGE_PAGE_LIMIT,
  ) => {
    const query = new URLSearchParams({ before, limit: String(limit) });
    return request<MessagePage>(
      `/api/v1/threads/${encodeURIComponent(threadId)}/messages?${query.toString()}`,
      { signal },
    );
  },

  threadJob: async (threadId: string, jobId: string, signal?: AbortSignal) => {
    const result = await request<{ job: ProcessJobProjection }>(
      `/api/v1/threads/${encodeURIComponent(threadId)}/jobs/${encodeURIComponent(jobId)}`,
      { signal },
    );
    return result.job;
  },

  /**
   * `signal` because the server commits and emits the creation event BEFORE it
   * answers this POST, so a held response describes a conversation the console
   * may already know about -- and may already have deleted. The caller bounds
   * it for the same reason it bounds every write.
   */
  createThread: async (
    sourceId: string,
    runConfig: { readonly model?: string | null; readonly effort?: string | null; readonly context1M?: boolean | null } = {},
    signal?: AbortSignal,
    projectId?: string,
  ) => {
    const result = await request<{ thread: ThreadSummary }>("/api/v1/threads", {
      method: "POST",
      body: JSON.stringify({
        sourceId,
        ...runConfig,
        ...(projectId === undefined ? {} : { projectId }),
      }),
      ...(signal === undefined ? {} : { signal }),
    });
    return result.thread;
  },

  /**
   * One agent's projects, archived included: the Dashboard and the
   * conversation picker filter archived out locally.
   */
  listTags: async (sourceId: string, signal?: AbortSignal) => {
    const query = new URLSearchParams({ sourceId });
    const result = await request<{ tags: TagSummary[] }>(
      `/api/v1/tags?${query.toString()}`,
      { ...(signal === undefined ? {} : { signal }) },
    );
    return result.tags;
  },

  createTag: async (
    sourceId: string,
    input: { readonly name: string; readonly color?: TagColor },
    signal?: AbortSignal,
  ) => {
    const result = await request<{ tag: TagSummary }>("/api/v1/tags", {
      method: "POST",
      body: JSON.stringify({ sourceId, ...input }),
      ...(signal === undefined ? {} : { signal }),
    });
    return result.tag;
  },

  patchTag: async (
    tagId: string,
    patch: { readonly name?: string; readonly color?: TagColor },
    signal?: AbortSignal,
  ) => {
    const result = await request<{ tag: TagSummary }>(
      `/api/v1/tags/${encodeURIComponent(tagId)}`,
      { method: "PATCH", body: JSON.stringify(patch), ...(signal === undefined ? {} : { signal }) },
    );
    return result.tag;
  },

  deleteTag: async (tagId: string, signal?: AbortSignal) => {
    const response = await fetch(`/api/v1/tags/${encodeURIComponent(tagId)}`, {
      method: "DELETE",
      headers: { Accept: "application/json" },
      ...(signal === undefined ? {} : { signal }),
    });
    if (!response.ok) throw await readError(response);
  },

  projects: async (sourceId: string, signal?: AbortSignal) => {
    const query = new URLSearchParams({ sourceId });
    const result = await request<{ projects: ProjectSummary[] }>(
      `/api/v1/projects?${query.toString()}`,
      { ...(signal === undefined ? {} : { signal }) },
    );
    return result.projects;
  },

  createProject: async (
    sourceId: string,
    input: { readonly name: string; readonly context?: string; readonly color?: ProjectColor },
    signal?: AbortSignal,
  ) => {
    const result = await request<{ project: ProjectSummary }>("/api/v1/projects", {
      method: "POST",
      body: JSON.stringify({ sourceId, ...input }),
      ...(signal === undefined ? {} : { signal }),
    });
    return result.project;
  },

  patchProject: async (
    projectId: string,
    patch: { readonly name?: string; readonly context?: string; readonly archived?: boolean; readonly color?: ProjectColor },
    signal?: AbortSignal,
  ) => {
    const result = await request<{ project: ProjectSummary }>(
      `/api/v1/projects/${encodeURIComponent(projectId)}`,
      { method: "PATCH", body: JSON.stringify(patch), ...(signal === undefined ? {} : { signal }) },
    );
    return result.project;
  },

  deleteProject: async (projectId: string, signal?: AbortSignal) => {
    const response = await fetch(`/api/v1/projects/${encodeURIComponent(projectId)}`, {
      method: "DELETE",
      headers: { Accept: "application/json" },
      ...(signal === undefined ? {} : { signal }),
    });
    if (!response.ok) throw await readError(response);
  },

  cronReply: (
    sourceId: string,
    jobId: string,
    runId: string,
    input: {
      readonly operationId: string;
      readonly snapshotKind: CronReplySnapshotKind;
    },
    signal?: AbortSignal,
  ) => request<CronReplyReceipt>(
    `/api/v1/agents/${encodeURIComponent(sourceId)}`
      + `/cron/jobs/${encodeURIComponent(jobId)}`
      + `/runs/${encodeURIComponent(runId)}/reply-threads`,
    {
      method: "POST",
      body: JSON.stringify(input),
      headers: { "X-Mono-Agent-Web-Origin": window.location.origin },
      ...(signal === undefined ? {} : { signal }),
    },
  ),

  saveConsoleAppearance: (input: PatchWebConsoleAppearance, signal?: AbortSignal) => request<WebConsoleIdentity>(
    "/api/v1/console/appearance", {
      method: "PATCH", body: JSON.stringify(input), headers: { "X-Mono-Agent-Web-Origin": window.location.origin },
      ...(signal === undefined ? {} : { signal }),
    }),

  // Validated by host-update-validate before use: an older or newer server may answer another shape.
  hostUpdate: (signal?: AbortSignal) => request<unknown>("/api/v1/host/update",
    { headers: { "X-Mono-Agent-Web-Origin": window.location.origin }, ...(signal === undefined ? {} : { signal }) }),

  checkHostUpdate: (signal?: AbortSignal) => request<unknown>("/api/v1/host/update/check",
    { method: "POST", body: "{}", headers: { "X-Mono-Agent-Web-Origin": window.location.origin },
      ...(signal === undefined ? {} : { signal }) }),

  applyHostUpdate: (input: import("./types").HostUpdateApplyRequest, signal: AbortSignal) => request<unknown>("/api/v1/host/update/apply",
    { method: "POST", body: JSON.stringify(input), headers: { "X-Mono-Agent-Web-Origin": window.location.origin }, signal, cache: "no-store" }),

  hostUpdateOperation: (signal: AbortSignal) => request<unknown>("/api/v1/host/update/operation",
    { headers: { "X-Mono-Agent-Web-Origin": window.location.origin }, signal, cache: "no-store" }),

  requestAgentRestart: (sourceId: string, signal?: AbortSignal) => request<RestartOperation>(
    `/api/v1/agents/${encodeURIComponent(sourceId)}/restart`,
    { method: "POST", body: "{}", headers: { "X-Mono-Agent-Web-Origin": window.location.origin },
      ...(signal === undefined ? {} : { signal }) },
  ),

  restartFromProposal: (
    threadId: string, messageId: string, partId: string, signal?: AbortSignal,
  ) => request<RestartOperation>(
    `/api/v1/threads/${encodeURIComponent(threadId)}/messages/${encodeURIComponent(messageId)}`
      + `/parts/${encodeURIComponent(partId)}/restart`,
    { method: "POST", body: "{}", headers: { "X-Mono-Agent-Web-Origin": window.location.origin },
      ...(signal === undefined ? {} : { signal }) },
  ),

  restartStatus: (sourceId: string, operationId: string, signal?: AbortSignal) => request<RestartOperation>(
    `/api/v1/agents/${encodeURIComponent(sourceId)}/restart/${encodeURIComponent(operationId)}`,
    { headers: { "X-Mono-Agent-Web-Origin": window.location.origin },
      ...(signal === undefined ? {} : { signal }) },
  ),

  latestAgentRestart: (sourceId: string, signal?: AbortSignal) => request<{ readonly operation: RestartOperation | null }>(
    `/api/v1/agents/${encodeURIComponent(sourceId)}/restart`,
    { headers: { "X-Mono-Agent-Web-Origin": window.location.origin },
      ...(signal === undefined ? {} : { signal }) },
  ).then((result) => result.operation),

  patchAgent: async (sourceId: string, pinned: boolean) => {
    const result = await request<{ agent: AgentSummary }>(
      `/api/v1/agents/${encodeURIComponent(sourceId)}`,
      { method: "PATCH", body: JSON.stringify({ pinned }) },
    );
    return result.agent;
  },

  putAgentLogo: (sourceId: string, file: File) => withRequestTimeout(15_000, (signal) => request<{ agent: AgentSummary }>(
    `/api/v1/agents/${encodeURIComponent(sourceId)}/logo`, {
      method: "PUT", body: file, signal,
      headers: { "Content-Type": file.type, "X-Mono-Agent-Web-Origin": window.location.origin },
    },
  )).then(({ agent }) => agent),

  deleteAgentLogo: (sourceId: string) => withRequestTimeout(15_000, (signal) => request<{ agent: AgentSummary }>(
    `/api/v1/agents/${encodeURIComponent(sourceId)}/logo`, {
      method: "DELETE", signal, headers: { "X-Mono-Agent-Web-Origin": window.location.origin },
    },
  )).then(({ agent }) => agent),

  /** Star or unstar one exact preset. Answers with the agent as committed. */
  patchAgentRunPresets: async (sourceId: string, input: { readonly action: "star" | "unstar"; readonly preset: RunPreset }) => {
    const result = await request<{ agent: AgentSummary }>(
      `/api/v1/agents/${encodeURIComponent(sourceId)}/run-presets`,
      { method: "PATCH", body: JSON.stringify(input) },
    );
    return result.agent;
  },

  setAgentRunDefaults: async (
    sourceId: string,
    input: { readonly model: string | null; readonly effort: string | null; readonly context1M?: boolean | null },
  ) => {
    const result = await request<{ agent: AgentSummary }>(
      `/api/v1/agents/${encodeURIComponent(sourceId)}/run-defaults`,
      { method: "PUT", body: JSON.stringify(input) },
    );
    return result.agent;
  },

  clearAgentRunDefaults: async (sourceId: string) => {
    const result = await request<{ agent: AgentSummary }>(
      `/api/v1/agents/${encodeURIComponent(sourceId)}/run-defaults`,
      { method: "DELETE" },
    );
    return result.agent;
  },

  credentials: (sourceId: string, signal?: AbortSignal) => request<WebCredentialSnapshot>(`/api/v1/agents/${encodeURIComponent(sourceId)}/credentials`, { headers: { "X-Mono-Agent-Web-Origin": window.location.origin, "X-Mono-Agent-Credential-Listeners": "1" }, signal, cache: "no-store" }),
  saveCredentials: (sourceId: string, input: WebCredentialSaveRequest) => request<WebCredentialSaved>(`/api/v1/agents/${encodeURIComponent(sourceId)}/credentials/save`, { headers: { "X-Mono-Agent-Web-Origin": window.location.origin, "X-Mono-Agent-Credential-Listeners": "1" }, method: "POST", body: JSON.stringify(input), cache: "no-store" }),
  retryCredentialConfig: (sourceId: string, input: WebCredentialRequest) => request<WebCredentialSaved>(`/api/v1/agents/${encodeURIComponent(sourceId)}/credentials/retry`, { headers: { "X-Mono-Agent-Web-Origin": window.location.origin, "X-Mono-Agent-Credential-Listeners": "1" }, method: "POST", body: JSON.stringify(input), cache: "no-store" }),
  agentSettings: (sourceId: string, signal?: AbortSignal) => request<unknown>(`/api/v1/agents/${encodeURIComponent(sourceId)}/agent-settings`, { headers: { "X-Mono-Agent-Web-Origin": window.location.origin }, signal, cache: "no-store" }).then(parseAgentSettingsSnapshot),
  previewAgentSettings: (sourceId: string, input: AgentSettingsPreviewInput): Promise<AgentSettingsPreview> => request<unknown>(`/api/v1/agents/${encodeURIComponent(sourceId)}/agent-settings/preview`, { headers: { "X-Mono-Agent-Web-Origin": window.location.origin }, method: "POST", body: JSON.stringify(input), cache: "no-store" }).then(parseAgentSettingsPreview),
  detectLocalProviders: (source: string, signal?: AbortSignal) => request<import("../../src/contracts.js").LocalProviderDetection>(`/api/v1/agents/${encodeURIComponent(source)}/agent-settings/local-providers`, { headers: { "X-Mono-Agent-Web-Origin": window.location.origin }, signal, cache: "no-store" }),
  agentSettingsV2: (source: string, group: SettingsV2Group, signal?: AbortSignal) => request<unknown>(`/api/v1/agents/${encodeURIComponent(source)}/agent-settings/v2/${group}`, { headers: { "X-Mono-Agent-Web-Origin": window.location.origin, [SETTINGS_V2_TELEGRAM_WATCHDOG_HEADER]: "1", [SETTINGS_V2_CRON_HEADER]: SETTINGS_V2_CRON_HEADER_VALUE, [SETTINGS_V2_ENDPOINTS_HEADER]: SETTINGS_V2_ENDPOINTS_HEADER_VALUE, [SETTINGS_V2_TRIGGER_FOLDERS_HEADER]: "1", [SETTINGS_V2_HELPERS_HEADER]: "1", [SETTINGS_V2_ANTIGRAVITY_HEADER]: SETTINGS_V2_ANTIGRAVITY_HEADER_VALUE, [SETTINGS_V2_SUBAGENT_ALL_MODELS_HEADER]: SETTINGS_V2_SUBAGENT_ALL_MODELS_HEADER_VALUE, [SETTINGS_V2_SUBAGENT_AGENT_DEFAULT_HEADER]: SETTINGS_V2_SUBAGENT_AGENT_DEFAULT_HEADER_VALUE }, signal, cache: "no-store" }).then(parseSettingsV2Snapshot),
  /** Explicit operator action: the agent lists its own models over protected ACP. Never called on page load. */
  antigravityModelsV2: (source: string, process: { readonly pid: number; readonly startedAt: string }) => request<unknown>(`/api/v1/agents/${encodeURIComponent(source)}/agent-settings/v2/antigravity-models`,
    { headers: { "X-Mono-Agent-Web-Origin": window.location.origin, [SETTINGS_V2_ANTIGRAVITY_HEADER]: SETTINGS_V2_ANTIGRAVITY_HEADER_VALUE }, method: "POST", body: JSON.stringify({ version: 2, process }), cache: "no-store" }).then(parseSettingsV2AntigravityModels),
  previewAgentSettingsV2: (source: string, input: SettingsV2PreviewInput): Promise<SettingsV2Preview> => request<unknown>(`/api/v1/agents/${encodeURIComponent(source)}/agent-settings/v2/preview`, { headers: { "X-Mono-Agent-Web-Origin": window.location.origin, [SETTINGS_V2_TELEGRAM_WATCHDOG_HEADER]: "1", [SETTINGS_V2_CRON_HEADER]: SETTINGS_V2_CRON_HEADER_VALUE, [SETTINGS_V2_ENDPOINTS_HEADER]: SETTINGS_V2_ENDPOINTS_HEADER_VALUE, [SETTINGS_V2_TRIGGER_FOLDERS_HEADER]: "1", [SETTINGS_V2_HELPERS_HEADER]: "1", [SETTINGS_V2_ANTIGRAVITY_HEADER]: SETTINGS_V2_ANTIGRAVITY_HEADER_VALUE, [SETTINGS_V2_SUBAGENT_ALL_MODELS_HEADER]: SETTINGS_V2_SUBAGENT_ALL_MODELS_HEADER_VALUE, [SETTINGS_V2_SUBAGENT_AGENT_DEFAULT_HEADER]: SETTINGS_V2_SUBAGENT_AGENT_DEFAULT_HEADER_VALUE }, method: "POST", body: JSON.stringify(input), cache: "no-store" }).then(parseSettingsV2Preview),
  saveAgentSettingsV2: (source: string, input: SettingsV2SaveInput) => request<unknown>(`/api/v1/agents/${encodeURIComponent(source)}/agent-settings/v2/save`, { headers: { "X-Mono-Agent-Web-Origin": window.location.origin }, method: "POST", body: JSON.stringify(input), cache: "no-store" }).then(parseSettingsV2Saved),
  managedSettingsEligibility: (source: string, signal?: AbortSignal) => request<SettingsEligibility>(`/api/v1/agents/${encodeURIComponent(source)}/agent-settings/eligibility`, { headers: { "X-Mono-Agent-Web-Origin": window.location.origin }, signal, cache: "no-store" }),
  managedSettingsStatus: (source: string, signal?: AbortSignal) => request<ManagedSettingsStatus | null>(`/api/v1/agents/${encodeURIComponent(source)}/agent-settings/operations`, { headers: { "X-Mono-Agent-Web-Origin": window.location.origin }, signal, cache: "no-store" }),
  saveAndRestartSettings: (source: string, body: SettingsSaveRequest | SettingsV2SaveRequest) => withRequestTimeout(45_000, (signal) => request<ManagedSettingsStatus | null>(`/api/v1/agents/${encodeURIComponent(source)}/agent-settings${body.version === 2 ? "/v2" : ""}/save-and-restart`, { headers: { "X-Mono-Agent-Web-Origin": window.location.origin }, method: "POST", body: JSON.stringify(body), signal, cache: "no-store" })),
  previewRestoreSettings: (source: string, id: string) => request<SettingsRestoreReview>(`/api/v1/agents/${encodeURIComponent(source)}/agent-settings/operations/${encodeURIComponent(id)}/restore-preview`, { headers: { "X-Mono-Agent-Web-Origin": window.location.origin }, method: "POST", body: "{}", cache: "no-store" }),
  previewRestoreSettingsV2: (source: string, id: string) => request<SettingsV2RestoreReview>(`/api/v1/agents/${encodeURIComponent(source)}/agent-settings/v2/operations/${encodeURIComponent(id)}/restore-preview`, { headers: { "X-Mono-Agent-Web-Origin": window.location.origin, [SETTINGS_V2_TELEGRAM_WATCHDOG_HEADER]: "1", [SETTINGS_V2_CRON_HEADER]: SETTINGS_V2_CRON_HEADER_VALUE, [SETTINGS_V2_ENDPOINTS_HEADER]: SETTINGS_V2_ENDPOINTS_HEADER_VALUE, [SETTINGS_V2_TRIGGER_FOLDERS_HEADER]: "1", [SETTINGS_V2_HELPERS_HEADER]: "1" }, method: "POST", body: JSON.stringify({ groups: ["telegram", "slack", "cron", "webhook-endpoints", "trigger-folders", "helpers"] }), cache: "no-store" }).then((review) => {
    if (review.status === "ready") {
      if (review.version !== 2) throw new Error("Unversioned restore review.");
      return { ...review, effects: parseSettingsV2Effects(review.effects) };
    }
    return review;
  }),
  restoreAndRestartSettings: (source: string, id: string, receipt: string, version: 1 | 2 = 1) => withRequestTimeout(45_000, (signal) => request<{ result: SettingsRecovery; operation: ManagedSettingsStatus | null }>(`/api/v1/agents/${encodeURIComponent(source)}/agent-settings${version === 2 ? "/v2" : ""}/operations/${encodeURIComponent(id)}/restore`, { headers: { "X-Mono-Agent-Web-Origin": window.location.origin, ...(version === 2 ? { [SETTINGS_V2_CRON_HEADER]: SETTINGS_V2_CRON_HEADER_VALUE, [SETTINGS_V2_ENDPOINTS_HEADER]: SETTINGS_V2_ENDPOINTS_HEADER_VALUE, [SETTINGS_V2_TRIGGER_FOLDERS_HEADER]: "1", [SETTINGS_V2_HELPERS_HEADER]: "1" } : {}) }, method: "POST", body: JSON.stringify({ receipt, confirmed: true, ...(version === 2 ? { groups: ["telegram", "slack", "cron", "webhook-endpoints", "trigger-folders", "helpers"] } : {}) }), signal, cache: "no-store" })),
  saveAgentSettings: (sourceId: string, input: AgentSettingsSaveInput) => request<unknown>(`/api/v1/agents/${encodeURIComponent(sourceId)}/agent-settings/save`, { headers: { "X-Mono-Agent-Web-Origin": window.location.origin }, method: "POST", body: JSON.stringify(input), cache: "no-store" }).then(parseAgentSettingsSaved),
  capabilityActions: (sourceId: string, signal?: AbortSignal) => request<WebCapabilityActionsSnapshot>(`/api/v1/agents/${encodeURIComponent(sourceId)}/capability-actions`, { headers: { "X-Mono-Agent-Web-Origin": window.location.origin }, signal }),
  previewCapabilityAction: (sourceId: string, input: WebCapabilityActionInput) => request<WebCapabilityActionPreview>(`/api/v1/agents/${encodeURIComponent(sourceId)}/capability-actions/preview`, { headers: { "X-Mono-Agent-Web-Origin": window.location.origin }, method: "POST", body: JSON.stringify(input) }),
  saveCapabilityAction: (sourceId: string, input: WebCapabilityActionSaveInput) => request<WebCapabilityActionSaved>(`/api/v1/agents/${encodeURIComponent(sourceId)}/capability-actions/save`, { headers: { "X-Mono-Agent-Web-Origin": window.location.origin }, method: "POST", body: JSON.stringify(input) }),
  capabilitySetup: (sourceId: string, signal?: AbortSignal) => request<WebCapabilitySetupSnapshot>(
    `/api/v1/agents/${encodeURIComponent(sourceId)}/capabilities`,
    { headers: { "X-Mono-Agent-Web-Origin": window.location.origin }, ...(signal === undefined ? {} : { signal }) },
  ),
  providerUsage: (sourceId: string, signal?: AbortSignal) => request<unknown>(
    `/api/v1/agents/${encodeURIComponent(sourceId)}/provider-usage`,
    { headers: { "X-Mono-Agent-Web-Origin": window.location.origin }, ...(signal === undefined ? {} : { signal }) },
  ).then(parseProviderUsageSnapshot),

  refreshProviderUsage: (sourceId: string, signal?: AbortSignal) => request<unknown>(
    `/api/v1/agents/${encodeURIComponent(sourceId)}/provider-usage/refresh`,
    { method: "POST", body: "{}", headers: { "X-Mono-Agent-Web-Origin": window.location.origin }, ...(signal === undefined ? {} : { signal }) },
  ).then(parseProviderUsageSnapshot),

  consoleTimeTracking: (signal?: AbortSignal) => request<unknown>("/api/v1/console/time/tracking", {
    headers: { "X-Mono-Agent-Web-Origin": window.location.origin }, cache: "no-store", ...(signal ? { signal } : {}),
  }).then(parseConsoleTimeTracking),
  changeConsoleTimeTracking: (action: WebConsoleTimeAction, confirmed = false) => request<unknown>("/api/v1/console/time/tracking", {
    method: "POST", body: JSON.stringify({ action, ...(confirmed ? { confirmed: true } : {}) }),
    headers: { "X-Mono-Agent-Web-Origin": window.location.origin }, cache: "no-store",
  }).then(parseConsoleTimeTracking),
  /** `keepalive` lets a flush outlive the page as it is hidden or closed. */
  recordConsoleTime: (activity: WebConsoleTimeActivity, keepalive = false) => request<unknown>("/api/v1/console/time/activity", {
    method: "POST", body: JSON.stringify(activity), keepalive,
    headers: { "X-Mono-Agent-Web-Origin": window.location.origin }, cache: "no-store",
  }).then(parseConsoleTimeTracking),
  /** Look up (registering) or rename this browser profile. The key is sent only in this body. */
  consoleTimeDevice: (input: WebConsoleTimeDeviceRequest) => request<unknown>("/api/v1/console/time/device", {
    method: "POST", body: JSON.stringify(input),
    headers: { "X-Mono-Agent-Web-Origin": window.location.origin }, cache: "no-store",
  }).then(parseConsoleTimeDevice),
  consoleTimeReport: (query: Readonly<Record<string, string>>, signal?: AbortSignal) => request<unknown>(`/api/v1/console/time/report?${new URLSearchParams(query)}`, {
    headers: { "X-Mono-Agent-Web-Origin": window.location.origin }, cache: "no-store", ...(signal ? { signal } : {}),
  }).then(parseConsoleTimeReport),
  usageAnalytics: (sourceId: string, range: UsageHistoryRange, signal?: AbortSignal) => request<unknown>(
    `/api/v1/agents/${encodeURIComponent(sourceId)}/usage-analytics?${new URLSearchParams(Object.entries(range))}`,
    { headers: { "X-Mono-Agent-Web-Origin": window.location.origin }, ...(signal ? { signal } : {}) },
  ).then(value => { const parsed = parseUsageAnalytics(value); if (parsed.sourceId !== sourceId) throw new Error("Invalid usage analytics source."); return parsed; }),
  providerUsageHistory: (sourceId: string, range: UsageHistoryRange, signal?: AbortSignal) => request<unknown>(
    `/api/v1/agents/${encodeURIComponent(sourceId)}/provider-usage/history?${new URLSearchParams(Object.entries(range))}`,
    { headers: { "X-Mono-Agent-Web-Origin": window.location.origin }, ...(signal ? { signal } : {}) },
  ).then(parseProviderUsageHistory),
  clearProviderUsageHistory: (sourceId: string, signal?: AbortSignal) => request<Record<string, never>>(
    `/api/v1/agents/${encodeURIComponent(sourceId)}/provider-usage/history`,
    { method: "DELETE", body: "{}", headers: { "X-Mono-Agent-Web-Origin": window.location.origin }, ...(signal ? { signal } : {}) },
  ),

  providerAuthStatus: (
    sourceId: string,
    signal?: AbortSignal,
  ) => request<ProviderAuthStatusSnapshot>(
    `/api/v1/agents/${encodeURIComponent(sourceId)}/provider-auth`,
    {
      headers: { "X-Mono-Agent-Web-Origin": window.location.origin },
      ...(signal === undefined ? {} : { signal }),
    },
  ),

  beginProviderAuth: (
    sourceId: string,
    providerId: string,
    method: ProviderAuthMethod,
    signal?: AbortSignal,
  ) => request<ProviderAuthSessionSnapshot>(
    `/api/v1/agents/${encodeURIComponent(sourceId)}/provider-auth/sessions`,
    {
      method: "POST",
      headers: { "X-Mono-Agent-Web-Origin": window.location.origin },
      body: JSON.stringify({ providerId, authType: method.authType, strategy: method.strategy }),
      ...(signal === undefined ? {} : { signal }),
    },
  ),

  providerAuthSession: (
    sourceId: string,
    sessionId: string,
    signal?: AbortSignal,
  ) => request<ProviderAuthSessionSnapshot>(
    `/api/v1/agents/${encodeURIComponent(sourceId)}/provider-auth/sessions/${encodeURIComponent(sessionId)}`,
    {
      headers: { "X-Mono-Agent-Web-Origin": window.location.origin },
      ...(signal === undefined ? {} : { signal }),
    },
  ),

  submitProviderAuth: (
    sourceId: string,
    sessionId: string,
    input: { readonly promptId: string; readonly value: string },
    signal?: AbortSignal,
  ) => request<ProviderAuthSessionSnapshot>(
    `/api/v1/agents/${encodeURIComponent(sourceId)}/provider-auth/sessions/${encodeURIComponent(sessionId)}/input`,
    {
      method: "POST",
      headers: { "X-Mono-Agent-Web-Origin": window.location.origin },
      body: JSON.stringify(input),
      ...(signal === undefined ? {} : { signal }),
    },
  ),

  cancelProviderAuth: async (sourceId: string, sessionId: string, signal?: AbortSignal) => {
    await send(
      `/api/v1/agents/${encodeURIComponent(sourceId)}/provider-auth/sessions/${encodeURIComponent(sessionId)}`,
      {
        method: "DELETE",
        headers: { "X-Mono-Agent-Web-Origin": window.location.origin },
        ...(signal === undefined ? {} : { signal }),
      },
    );
  },

  beginProviderAuthCheck: (
    sourceId: string,
    idempotencyKey: string,
    signal?: AbortSignal,
  ) => request<ProviderAuthCheckSessionSnapshot>(
    `/api/v1/agents/${encodeURIComponent(sourceId)}/provider-auth/checks`,
    {
      method: "POST",
      headers: { "X-Mono-Agent-Web-Origin": window.location.origin },
      body: JSON.stringify({ idempotencyKey }),
      ...(signal === undefined ? {} : { signal }),
    },
  ),

  providerAuthCheck: (
    sourceId: string,
    checkId: string,
    signal?: AbortSignal,
  ) => request<ProviderAuthCheckSessionSnapshot>(
    `/api/v1/agents/${encodeURIComponent(sourceId)}/provider-auth/checks/${encodeURIComponent(checkId)}`,
    {
      headers: { "X-Mono-Agent-Web-Origin": window.location.origin },
      ...(signal === undefined ? {} : { signal }),
    },
  ),

  cancelProviderAuthCheck: async (sourceId: string, checkId: string, signal?: AbortSignal) => {
    await send(
      `/api/v1/agents/${encodeURIComponent(sourceId)}/provider-auth/checks/${encodeURIComponent(checkId)}`,
      {
        method: "DELETE",
        headers: { "X-Mono-Agent-Web-Origin": window.location.origin },
        ...(signal === undefined ? {} : { signal }),
      },
    );
  },

  /**
   * One agent's skill registry, with the validator the response carried.
   *
   * `etag` lets a reconnect ask again for a status line instead of the whole
   * registry: this is re-read on every transition back to "live" -- an app
   * switch on a phone is one of those -- and the registry only changes when the
   * agent's advertisement does.
   */
  agentSkills: async (
    sourceId: string,
    signal?: AbortSignal,
    etag?: string,
  ): Promise<Validated<AgentSkillRegistry> | NotModified> =>
    validatedRequest<AgentSkillRegistry>(
      `/api/v1/agents/${encodeURIComponent(sourceId)}/skills`,
      etag,
      { signal },
    ),

  agentModels: (
    sourceId: string,
    provider: string,
    cursor?: string,
    signal?: AbortSignal,
  ) => {
    const query = new URLSearchParams({ provider, limit: "100" });
    if (cursor !== undefined) query.set("cursor", cursor);
    return request<ModelCatalogPage>(
      `/api/v1/agents/${encodeURIComponent(sourceId)}/models?${query.toString()}`,
      { signal },
    );
  },

  /**
   * `ifRunConfigUnset` is a compare-and-set: the server applies nothing unless
   * the conversation still has no run override. The one-time adoption of a
   * browser-local preference needs it -- it reads the thread and then writes
   * it, and another tab can set a real override in between. `signal` matters
   * for the same path: thread writes are serialized, so an unbounded one
   * blocks every later write to that conversation.
   */
  patchThread: async (
    threadId: string,
    patch: {
      title?: string;
      archived?: boolean;
      model?: string | null;
      effort?: string | null;
      context1M?: boolean | null;
      tagIds?: readonly string[];
      projectId?: string | null;
      ifRunConfigUnset?: boolean;
    },
    signal?: AbortSignal,
  ) => {
    const result = await request<{ thread: ThreadSummary }>(
      `/api/v1/threads/${encodeURIComponent(threadId)}`,
      { method: "PATCH", body: JSON.stringify(patch), ...(signal === undefined ? {} : { signal }) },
    );
    return result.thread;
  },

  /**
   * `signal` because an unbounded delete never settles for the operator, not
   * because it is queued: a delete deliberately BYPASSES the conversation's
   * write queue -- see `deleteThread` in the console store -- so it does not
   * wait out a stalled write before removing what the operator asked to remove.
   */
  deleteThread: async (threadId: string, signal?: AbortSignal, emptyOnly = false) => {
    const query = emptyOnly ? "?emptyOnly=true" : "";
    const response = await fetch(`/api/v1/threads/${encodeURIComponent(threadId)}${query}`, {
      method: "DELETE",
      headers: { Accept: "application/json" },
      ...(signal === undefined ? {} : { signal }),
    });
    if (!response.ok) throw await readError(response);
  },

  startTurn: async (threadId: string, input: StartTurnInput) =>
    request<{ thread: ThreadSummary; turn: { id: string; status: string } }>(
      `/api/v1/threads/${encodeURIComponent(threadId)}/turns`,
      { method: "POST", body: JSON.stringify(input) },
    ),

  submit: async (threadId: string, submissionId: string, input: StartTurnInput, browser?: import("./browser-choice").BrowserSend) =>
    request<SubmissionReceipt>(
      `/api/v1/threads/${encodeURIComponent(threadId)}/composer-submissions`,
      {
        method: "POST", redirect: "error", cache: "no-store",
        ...(browser?.instance ? { headers: { "X-Mono-Browser-Instance": browser.instance } } : {}),
        body: JSON.stringify({ submissionId, ...input, browserMode: browser?.mode ?? "off", ...(browser?.computer ? { computerUse: true } : {}),
          ...(browser?.agentEntry ? { agentEntry: browser.agentEntry } : {}) }),
      },
    ),

  stopAgentAccess: (threadId: string, turnId: string, capability: "browser" | "computer") =>
    revokeAgentAccess(threadId, { turnId, capability }),
  browserOff: (threadId: string) => revokeAgentAccess(threadId, { capability: "browser", off: true }),

  closeUnsentSubmission: (threadId: string, submissionId: string) =>
    withRequestTimeout(10_000, signal => request<SubmissionReceipt>(
      `/api/v1/threads/${encodeURIComponent(threadId)}/submissions/${encodeURIComponent(submissionId)}/close-unsent`,
      { method: "POST", body: "{}", redirect: "error", cache: "no-store", signal },
    )),

  submission: (threadId: string, submissionId: string) =>
    withRequestTimeout(10_000, signal => request<SubmissionReceipt>(
      `/api/v1/threads/${encodeURIComponent(threadId)}/submissions/${encodeURIComponent(submissionId)}`,
      { redirect: "error", cache: "no-store", signal },
    )),

  liveInput: async (threadId: string, text: string) =>
    request<LiveInputReceipt>(
      `/api/v1/threads/${encodeURIComponent(threadId)}/live-input`,
      { method: "POST", body: JSON.stringify({ text }) },
    ),

  cancelTurn: async (threadId: string, origin: "user-stop" | "api" = "api") =>
    request<{ cancelled: true; thread: ThreadSummary }>(
      `/api/v1/threads/${encodeURIComponent(threadId)}/cancel`,
      { method: "POST", body: JSON.stringify({ origin }) },
    ),

  pendingAsk: async (threadId: string, signal?: AbortSignal) => {
    const result = await request<{ ask: AskSnapshot | null }>(
      `/api/v1/threads/${encodeURIComponent(threadId)}/ask`,
      { signal },
    );
    return result.ask ?? undefined;
  },

  ask: async (threadId: string, interactionId: string, signal?: AbortSignal) => {
    const result = await request<{ ask: AskSnapshot | null }>(
      `/api/v1/threads/${encodeURIComponent(threadId)}/ask/${encodeURIComponent(interactionId)}`,
      { signal },
    );
    return result.ask ?? undefined;
  },

  submitAsk: async (threadId: string, interactionId: string, answers: readonly AskAnswer[]) =>
    request<AskSubmissionResult>(`/api/v1/threads/${encodeURIComponent(threadId)}/ask`, {
      method: "POST",
      body: JSON.stringify({ interactionId, answers }),
    }),

  cronOverview: (sourceId: string, signal?: AbortSignal) =>
    request<CronOverview>(`/api/v1/agents/${encodeURIComponent(sourceId)}/cron`, { signal }),

  cronRuns: (sourceId: string, jobId: string, before?: string, signal?: AbortSignal) => {
    const query = new URLSearchParams({ limit: "100" });
    if (before !== undefined) query.set("before", before);
    return request<CronRunPage>(
      `/api/v1/agents/${encodeURIComponent(sourceId)}/cron/jobs/${encodeURIComponent(jobId)}/runs?${query.toString()}`,
      { signal },
    );
  },

  cronRun: async (sourceId: string, jobId: string, runId: string, signal?: AbortSignal) => {
    const result = await request<{ message: WebMessage }>(
      `/api/v1/agents/${encodeURIComponent(sourceId)}/cron/jobs/${encodeURIComponent(jobId)}/runs/${encodeURIComponent(runId)}`,
      { signal },
    );
    return result.message;
  },

  cronConfigView: async (sourceId: string, signal?: AbortSignal) => {
    const result = await request<{ configView: ChannelConfigView }>(
      `/api/v1/agents/${encodeURIComponent(sourceId)}/cron/config-view`,
      { signal },
    );
    return result.configView;
  },

  cronRunNow: (
    sourceId: string,
    jobId: string,
    idempotencyKey: string,
    confirmationToken?: string,
  ) => cronMutation<{ readonly run: CronRun }>(
    `/api/v1/agents/${encodeURIComponent(sourceId)}/cron/jobs/${encodeURIComponent(jobId)}/run`,
    { idempotencyKey, ...(confirmationToken === undefined ? {} : { confirmationToken }) },
  ),

  cronSetEnabled: (
    sourceId: string,
    jobId: string,
    enabled: boolean,
    idempotencyKey: string,
    confirmationToken?: string,
  ) => cronMutation<{ readonly job: CronJob }>(
    `/api/v1/agents/${encodeURIComponent(sourceId)}/cron/jobs/${encodeURIComponent(jobId)}/effective-enabled`,
    { enabled, idempotencyKey, ...(confirmationToken === undefined ? {} : { confirmationToken }) },
  ),

  registerPushSubscription: async (subscription: PushSubscription, previousSubscriptionId?: string) => {
    const serialized = subscription.toJSON();
    const p256dh = serialized.keys?.p256dh;
    const auth = serialized.keys?.auth;
    if (typeof p256dh !== "string" || typeof auth !== "string") {
      throw new Error("The browser returned an incomplete push subscription.");
    }
    const result = await request<{ subscription: PushSubscriptionStatus }>("/api/v1/push/subscriptions", {
      method: "PUT",
      headers: { "X-Mono-Agent-Web-Origin": window.location.origin },
      body: JSON.stringify({
        endpoint: subscription.endpoint,
        expirationTime: subscription.expirationTime,
        keys: { p256dh, auth },
        ...(previousSubscriptionId === undefined ? {} : { previousSubscriptionId }),
      }),
    });
    return result.subscription;
  },

  pushSubscription: async (id: string) => {
    const result = await request<{ subscription: PushSubscriptionStatus }>(
      `/api/v1/push/subscriptions/${encodeURIComponent(id)}`,
      { headers: { "X-Mono-Agent-Web-Origin": window.location.origin } },
    );
    return result.subscription;
  },

  deletePushSubscription: async (id: string) => {
    const response = await fetch(`/api/v1/push/subscriptions/${encodeURIComponent(id)}`, {
      method: "DELETE",
      headers: { Accept: "application/json" },
    });
    if (!response.ok) throw await readError(response);
  },

  testPushSubscription: async (id: string) => {
    const result = await request<{ subscription: PushSubscriptionStatus }>(
      `/api/v1/push/subscriptions/${encodeURIComponent(id)}/test`,
      { method: "POST" },
    );
    return result.subscription;
  },

  /** Shared Chrome ("mono-agent for Chrome") as the console's browser relay sees it. */
  browserStatus: (signal?: AbortSignal) =>
    request<import("../../src/contracts.js").WebBrowserStatus>("/api/v1/browser/status", { ...(signal ? { signal } : {}), cache: "no-store" }),

  /** Explicit selected-agent check; never call from background refresh. */
  browserReadiness: (sourceId: string, instance: string, signal: AbortSignal) =>
    request<import("../../src/contracts.js").WebBrowserReadiness>(`/api/v1/agents/${encodeURIComponent(sourceId)}/browser/check`, {
      method: "POST", body: "{}", headers: { "X-Mono-Browser-Instance": instance }, signal, cache: "no-store", redirect: "error",
    }),

  /** The unpacked "mono-agent for Chrome" build this console offers (Settings → Console → Chrome extension). */
  browserExtensionPackage: (signal?: AbortSignal) =>
    request<import("../../src/contracts.js").WebBrowserExtensionPackage>("/api/v1/browser/extension-package", { ...(signal ? { signal } : {}), cache: "no-store" }),

  /**
   * One conversation's tab group now: tabs by host only. POST so the server
   * can check the exact Origin; reading it never opens a session.
   */
  browserThread: (threadId: string, signal?: AbortSignal) =>
    request<import("../../src/contracts.js").WebBrowserThreadDetail>(`/api/v1/browser/threads/${encodeURIComponent(threadId)}`, {
      method: "POST", body: "{}", cache: "no-store", ...(signal ? { signal } : {}),
    }),

  /** Bring exactly this tab of the conversation's group to the front in Chrome. */
  focusBrowserTab: (threadId: string, targetId: string) =>
    request<import("../../src/contracts.js").WebBrowserFocusResult>(`/api/v1/browser/threads/${encodeURIComponent(threadId)}/focus`, {
      method: "POST", body: JSON.stringify({ targetId }), cache: "no-store",
    }),

  /**
   * A JPEG of exactly this tab, taken now for this request. Never cached or
   * stored: the caller shows it and lets it go.
   */
  browserScreenshot: async (threadId: string, targetId: string, signal?: AbortSignal): Promise<Blob> => {
    const response = await send(`/api/v1/browser/threads/${encodeURIComponent(threadId)}/screenshot`, {
      method: "POST", body: JSON.stringify({ targetId }), cache: "no-store", headers: { Accept: "image/jpeg" }, ...(signal ? { signal } : {}),
    });
    const blob = await response.blob();
    if (blob.type !== "image/jpeg" || blob.size === 0) throw new ApiError("The console did not return an image.", 502);
    return blob;
  },

  /**
   * Test the connection to "mono-agent for Chrome": one round trip, started
   * by the user. Opens no tab and attaches no debugger.
   */
  browserTest: (signal?: AbortSignal) =>
    request<import("../../src/contracts.js").WebBrowserTestResult>("/api/v1/browser/test", {
      method: "POST", body: "{}", cache: "no-store", ...(signal ? { signal } : {}),
    }),

  /** Answer an agent's BrowserHandoff request from the console. */
  answerBrowserHandoff: (handoffId: string, outcome: "done" | "cancelled") =>
    request<import("../../src/contracts.js").WebBrowserStatus>(`/api/v1/browser/handoffs/${encodeURIComponent(handoffId)}`, {
      method: "POST", body: JSON.stringify({ outcome }),
    }),

  acknowledgePushEvent: async (eventId: string, subscriptionId: string, ackToken: string) => {
    const response = await fetch(`/api/v1/push/events/${encodeURIComponent(eventId)}/ack`, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({ subscriptionId, ackToken }),
    });
    if (!response.ok) throw await readError(response);
  },

  createUpload: async (file: File, signal?: AbortSignal) => {
    const result = await request<{ attachment: WebAttachment }>("/api/v1/uploads", {
      signal,
      method: "POST",
      body: JSON.stringify({
        name: file.name,
        contentType: file.type || "application/octet-stream",
        sizeBytes: file.size,
      }),
    });
    return result.attachment;
  },

  uploadAvailable: async (id: string, size: number, signal: AbortSignal): Promise<boolean> => {
    const response = await fetch(`/api/v1/uploads/${encodeURIComponent(id)}/content`, { method: "HEAD", cache: "no-store", signal });
    if (response.status === 404) return false;
    if (!response.ok || response.headers.get("content-length") !== String(size)) throw new Error("Could not check the staged files. Retry.");
    return true;
  },
  deleteUpload: async (uploadId: string) => {
    const response = await fetch(`/api/v1/uploads/${encodeURIComponent(uploadId)}`, {
      method: "DELETE",
      headers: { Accept: "application/json" },
    });
    if (!response.ok) throw await readError(response);
  },

  /**
   * A fresh capability for one reply attachment, addressed by its own ids.
   *
   * The retry path inside {@link withReplyAccessRetry} derives this same route
   * from a stale capability URL, which a part restored from this device does not
   * have: persistence strips the credential deliberately. Addressed by
   * (conversation, message, part) instead — the same triple the route itself is
   * built from, and the same authorization: the server checks the origin header
   * and mints for that exact part or refuses.
   */
  replyAttachmentAccess: async (
    threadId: string,
    messageId: string,
    partId: string,
    signal?: AbortSignal,
  ): Promise<Extract<MessagePart, { readonly type: "attachment" }>> => {
    const accessPath = `/api/v1/threads/${encodeURIComponent(threadId)}`
      + `/messages/${encodeURIComponent(messageId)}`
      + `/reply-attachments/${encodeURIComponent(partId)}/access`;
    const payload = await request<{ readonly part: MessagePart }>(accessPath, {
      method: "POST",
      headers: { "X-Mono-Agent-Web-Origin": window.location.origin },
      ...(signal === undefined ? {} : { signal }),
    });
    const part = payload.part;
    if (part.type !== "attachment" || part.id !== partId) {
      throw new Error("The refreshed reply part identity changed.");
    }
    if (part.contentUrl === undefined) {
      throw new Error("The refreshed reply part has no private endpoint.");
    }
    // The minted capability must address the part that was asked for, on this
    // origin, through the route this access path owns. Same check the expiry
    // retry makes, for the same reason: a compromised DTO must not be able to
    // point a private read anywhere else.
    const endpoint = replyEndpoint(part.contentUrl);
    if (
      endpoint.type !== "attachment"
      || endpoint.partId !== partId
      || endpoint.accessPath !== accessPath
    ) {
      throw new Error("The refreshed reply part binding changed.");
    }
    return part;
  },

  replyAttachmentContent: (
    contentUrl: string,
    signal?: AbortSignal,
    onAccessRefreshed?: ReplyAccessRefreshHandler<"attachment">,
  ) =>
    withReplyAccessRetry(
      contentUrl,
      "attachment",
      (part) => part.contentUrl,
      async (url) => {
        const response = await fetch(url, {
          headers: { Accept: "application/octet-stream" },
          ...(signal === undefined ? {} : { signal }),
        });
        if (!response.ok) throw await readError(response);
        return response;
      },
      signal,
      onAccessRefreshed,
    ),

  mcpAppResource: (
    resourceUrl: string,
    signal?: AbortSignal,
    onAccessRefreshed?: ReplyAccessRefreshHandler<"mcp_app">,
  ) =>
    withReplyAccessRetry(
      resourceUrl,
      "mcp_app",
      (part) => part.resourceUrl,
      (url) => request<McpAppResource>(url, { signal }),
      signal,
      onAccessRefreshed,
    ),

  mcpAppRequest: async (
    bridgeUrl: string,
    method: "resources/read" | "tools/call" | "ui/open-link" | "ui/update-model-context",
    params: unknown,
    confirmed: boolean,
    signal?: AbortSignal,
    onAccessRefreshed?: ReplyAccessRefreshHandler<"mcp_app">,
  ) => {
    return await withReplyAccessRetry(
      bridgeUrl,
      "mcp_app",
      (part) => part.bridgeUrl,
      async (url) => {
        const payload = await request<{ readonly result: unknown }>(url, {
          method: "POST",
          headers: { "X-Mono-Agent-Web-Origin": window.location.origin },
          body: JSON.stringify({ method, params, confirmed }),
          signal,
        });
        return payload.result;
      },
      signal,
      onAccessRefreshed,
    );
  },
};

export const uploadContent = (
  upload: WebAttachment,
  file: File,
  onProgress: (progress: number) => void,
  signal?: AbortSignal,
): Promise<WebAttachment> =>
  new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const onAbort = () => xhr.abort();
    const cleanup = () => signal?.removeEventListener("abort", onAbort);
    if (signal?.aborted) {
      reject(new DOMException("The upload was cancelled.", "AbortError"));
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    xhr.open("PUT", `/api/v1/uploads/${encodeURIComponent(upload.id)}/content`);
    // TEXT, not `json`: the response body is the one part of an upload a
    // resource entry does report, but only where there is one -- and the meter
    // must be able to count it for itself where there is not. Parsed below.
    xhr.responseType = "text";
    // The reservation already stores the declared MIME. The content endpoint
    // deliberately accepts only an opaque byte stream.
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.setRequestHeader("Accept", "application/json");
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) {
        onProgress(Math.min(99, Math.round((event.loaded / event.total) * 100)));
      }
    };
    // Bytes LEAVING the device are bytes the operator is billed for too, and an
    // XHR body is the one transfer no resource entry and no `request()` sees.
    // An ESTIMATE: `file.size` is the payload and not the multipart envelope,
    // the headers, or the framing, so it is a floor and the total says so.
    xhr.upload.onload = () => recordEstimatedUsage(file.size);
    xhr.onerror = () => {
      cleanup();
      reject(new Error("The upload connection was interrupted."));
    };
    xhr.onabort = () => {
      cleanup();
      reject(new DOMException("The upload was cancelled.", "AbortError"));
    };
    xhr.onload = () => {
      cleanup();
      const body = typeof xhr.response === "string" ? xhr.response : "";
      recordTransferredBody(new TextEncoder().encode(body).byteLength);
      type UploadReply = { attachment?: WebAttachment; error?: string | { message?: string } };
      let payload: UploadReply | null = null;
      try {
        payload = body === "" ? null : JSON.parse(body) as UploadReply;
      } catch {
        // A body that is not JSON still has a status line worth reporting.
      }
      if (xhr.status < 200 || xhr.status >= 300 || !payload?.attachment) {
        const message =
          typeof payload?.error === "string"
            ? payload.error
            : payload?.error?.message ?? `Upload failed with status ${xhr.status}.`;
        reject(new ApiError(message, xhr.status));
        return;
      }
      onProgress(100);
      resolve(payload.attachment);
    };
    xhr.send(file);
  });
