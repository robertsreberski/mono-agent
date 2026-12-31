import type { AgentEntryScope, BrowserTurnScope } from "@mono-agent/channel-operator/client";
import { AGENT_LOGO_FORMATS, agentLogoUrl } from "./agent-logo.js";
import { type ProcessJobWakeRecovery } from "./process-job-wake-recovery.js";
import { constants as fsConstants } from "node:fs";
import { lstat, open } from "node:fs/promises";

import type { AgentReplyPart, ProcessJobProjection } from "@mono-agent/contracts";

import type { WebThreadNotificationTriggerKind } from "./contracts.js";
import { WebConsoleError } from "./errors.js";
import { fetchLongLivedHostWake } from "@mono-agent/channel-operator/client";
import { resolveWebStatePaths, type WebStatePathOptions } from "./state-paths.js";

const NOTIFICATION_INGRESS_SCHEMA = 1;
const NOTIFICATION_INGRESS_PATH = "/internal/v1/notifications";
const MAX_INGRESS_RECORD_BYTES = 64 * 1024;
const MAX_RESPONSE_BYTES = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 5_000;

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
  readonly wakePrompt?: string;
  readonly wakeRecovery?: ProcessJobWakeRecovery;
  readonly text?: string;
  readonly parts?: readonly AgentReplyPart[];
}

export type DeliverWebNotificationInput =
  | DeliverWebThreadNotificationInput
  | DeliverWebProcessJobNotificationInput;

export interface DeliverWebNotificationOptions extends WebStatePathOptions {
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

export interface DeliverWebNotificationResult {
  readonly threadId?: string;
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

interface NotificationIngressRecord {
  readonly schema: number;
  readonly pid: number;
  readonly instanceId: string;
  readonly url: string;
  readonly token: string;
  readonly updatedAt: string;
}

/** Deliver once to the active local web console. There is intentionally no retry or outbox. */
export async function deliverWebNotification(
  input: DeliverWebNotificationInput,
  options: DeliverWebNotificationOptions = {},
): Promise<DeliverWebNotificationResult> {
  const path = resolveWebStatePaths(options).notificationIngress;
  const ingress = await readIngressRecord(path);
  const carriesWakeTurn = input.triggerKind === "job" && input.wakePrompt !== undefined;
  const fetchImpl = options.fetchImpl ?? (carriesWakeTurn ? fetchLongLivedHostWake : fetch);
  let response: Response;
  try {
    response = await fetchImpl(ingress.url, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(options.timeoutMs
        ?? (carriesWakeTurn ? 10 * 60 * 1_000 : DEFAULT_TIMEOUT_MS)),
      headers: {
        authorization: `Bearer ${ingress.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(input),
    });
  } catch (error) {
    // An abort means the request reached the wire and the console may still be
    // running the delivery — for a job wake that is a whole agent turn. Callers
    // must be able to tell that apart from a connect failure, which provably
    // delivered nothing and is therefore safe to replay.
    if (isAbortError(error)) {
      throw new WebConsoleError(
        "notification_ingress_timeout",
        "The web notification ingress did not answer in time.",
        504,
      );
    }
    throw new WebConsoleError(
      "notification_ingress_unavailable",
      "The web notification ingress is unavailable.",
      503,
    );
  }
  const bodyText = await readBoundedResponse(response);
  if (!response.ok) {
    // Job ingress returns 400/invalid_notification only before accepting a
    // card or wake (request parsing precedes service delivery). Preserve that
    // narrow refusal separately from timeouts and post-acceptance failures.
    let rejection: unknown;
    try { rejection = JSON.parse(bodyText) as unknown; } catch { /* opaque response */ }
    const rejectedBeforeAcceptance = input.triggerKind === "job" && response.status === 400
      && asRecord(asRecord(rejection)?.error)?.code === "invalid_notification";
    throw new WebConsoleError(
      rejectedBeforeAcceptance ? "notification_rejected" : "notification_delivery_failed",
      `The web notification ingress responded ${String(response.status)}.`,
      502,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText) as unknown;
  } catch {
    throw new WebConsoleError("invalid_notification_response", "The web notification ingress returned invalid JSON.", 502);
  }
  const result = asRecord(parsed);
  if (result === undefined
    || (typeof result.threadId !== "string" && result.threadId !== null)
    || typeof result.duplicate !== "boolean"
    || (result.threadId === null && (result.duplicate !== true || result.tombstoned !== true))) {
    throw new WebConsoleError("invalid_notification_response", "The web notification ingress returned an invalid result.", 502);
  }
  const delivery = parseDeliveryResult(result.delivery);
  return {
    ...(typeof result.threadId === "string" ? { threadId: result.threadId } : {}),
    duplicate: result.duplicate,
    ...(result.tombstoned === true ? { tombstoned: true } : {}),
    ...(delivery === undefined ? {} : { delivery }),
  };
}

function isAbortError(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("name" in error)) return false;
  const name = (error as { readonly name?: unknown }).name;
  return name === "AbortError" || name === "TimeoutError";
}

function parseDeliveryResult(value: unknown): DeliverWebNotificationResult["delivery"] | undefined {
  if (value === undefined) return undefined;
  const result = asRecord(value);
  if (result === undefined
    || typeof result.delivered !== "boolean"
    || (result.disposition !== undefined
      && result.disposition !== "steered"
      && result.disposition !== "follow_up")
    || (result.code !== undefined && typeof result.code !== "string")
    || (result.retryable !== undefined && typeof result.retryable !== "boolean")
    || (result.ambiguous !== undefined && typeof result.ambiguous !== "boolean")) {
    throw new WebConsoleError("invalid_notification_response", "The web notification ingress returned an invalid delivery receipt.", 502);
  }
  return {
    delivered: result.delivered,
    ...(result.disposition === undefined ? {} : { disposition: result.disposition }),
    ...(result.code === undefined ? {} : { code: result.code }),
    ...(result.retryable === undefined ? {} : { retryable: result.retryable }),
    ...(result.ambiguous === undefined ? {} : { ambiguous: result.ambiguous }),
  } as DeliverWebNotificationResult["delivery"];
}

async function readIngressRecord(path: string): Promise<NotificationIngressRecord> {
  const info = await lstat(path).catch(() => undefined);
  const currentUid = typeof process.getuid === "function" ? process.getuid() : undefined;
  if (info === undefined || !info.isFile() || info.isSymbolicLink()
    || info.nlink !== 1 || info.size <= 0 || info.size > MAX_INGRESS_RECORD_BYTES
    || (currentUid !== undefined && info.uid !== currentUid)
    || (info.mode & 0o077) !== 0) {
    throw new WebConsoleError(
      "notification_ingress_unavailable",
      "The owner-private web notification ingress record is unavailable.",
      503,
    );
  }
  const handle = await open(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  let contents: string;
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino || opened.size !== info.size
      || opened.nlink !== 1 || (currentUid !== undefined && opened.uid !== currentUid)
      || (opened.mode & 0o077) !== 0) {
      throw new WebConsoleError("notification_ingress_unavailable", "The web notification ingress record changed while opening.", 503);
    }
    contents = await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(contents) as unknown;
  } catch {
    throw new WebConsoleError("notification_ingress_unavailable", "The web notification ingress record is invalid.", 503);
  }
  const record = asRecord(parsed);
  if (record === undefined
    || record.schema !== NOTIFICATION_INGRESS_SCHEMA
    || !Number.isSafeInteger(record.pid) || (record.pid as number) <= 0
    || typeof record.instanceId !== "string" || record.instanceId.length === 0 || record.instanceId.length > 128
    || typeof record.url !== "string"
    || typeof record.token !== "string" || record.token.length < 32 || record.token.length > 256
    || typeof record.updatedAt !== "string" || !Number.isFinite(Date.parse(record.updatedAt))) {
    throw new WebConsoleError("notification_ingress_unavailable", "The web notification ingress record is invalid.", 503);
  }
  assertTrustedIngressUrl(record.url);
  return record as unknown as NotificationIngressRecord;
}

function assertTrustedIngressUrl(value: string): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new WebConsoleError("notification_ingress_unavailable", "The web notification ingress URL is invalid.", 503);
  }
  if (url.protocol !== "http:"
    || url.hostname !== "127.0.0.1"
    || url.port.length === 0
    || url.pathname !== NOTIFICATION_INGRESS_PATH
    || url.search.length > 0
    || url.hash.length > 0
    || url.username.length > 0
    || url.password.length > 0) {
    throw new WebConsoleError("notification_ingress_unavailable", "The web notification ingress URL is not trusted.", 503);
  }
}

async function readBoundedResponse(response: Response, maxBytes = MAX_RESPONSE_BYTES): Promise<string> {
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
        throw new WebConsoleError("invalid_notification_response", "The web notification response is too large.", 502);
      }
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)), total).toString("utf8");
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

/** App-owned callback client. Discovery and credentials stay inside this closure. */
export async function createWebConsoleToolClient(
  scope: import("./console-tools.js").WebConsoleToolScope,
  options: DeliverWebNotificationOptions = {},
): Promise<(operation: import("./console-tools.js").ConsoleToolOperation) => Promise<Record<string, unknown>>> {
  const ingress = await readIngressRecord(resolveWebStatePaths(options).notificationIngress);
  const request = consoleToolRequester(ingress, options);
  const issued = await request(ingress.token, scope);
  if (typeof issued.capability !== "string" || !/^[a-zA-Z0-9_-]{40,128}$/u.test(issued.capability)) {
    throw new WebConsoleError("console_tool_unavailable", "Console capability unavailable.", 503);
  }
  return consoleToolCaller(request, issued.capability);
}

/** Owner-authenticated issuance followed by binary writes addressed only by the grant. */
export async function createWebAgentLogoClient(
  scope: { readonly sourceId: string; readonly threadId: string; readonly turnId: string },
  options: DeliverWebNotificationOptions = {},
): Promise<(bytes: Uint8Array<ArrayBuffer>) => Promise<string>> {
  const ingress = await readIngressRecord(resolveWebStatePaths(options).notificationIngress);
  const request = consoleToolRequester(ingress, options);
  const { capability } = await request(ingress.token, { ...scope, agentLogo: true });
  if (typeof capability !== "string" || !/^[a-zA-Z0-9_-]{40,128}$/u.test(capability)) {
    throw new WebConsoleError("console_tool_unavailable", "Console capability unavailable.", 503);
  }
  const endpoint = new URL("/internal/v1/console-tools/agent-logo", ingress.url).href;
  return async (bytes) => {
    const unknown = () => new WebConsoleError("console_tool_delivery_unknown",
      "Logo write outcome is unknown. Check About this agent; do not automatically retry.", 502);
    let response: Response;
    try {
      response = await (options.fetchImpl ?? fetch)(endpoint, {
        method: "PUT", redirect: "error", signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
        headers: { authorization: `Bearer ${capability}`, "content-type": "application/octet-stream" }, body: bytes,
      });
    } catch { throw unknown(); }
    let parsed: Record<string, unknown> | undefined;
    try { parsed = asRecord(JSON.parse(await readBoundedResponse(response))); } catch { throw unknown(); }
    if (!response.ok) {
      if (response.status >= 500) throw unknown();
      const message = [400, 413, 415].includes(response.status)
        ? `The console rejected the image. Resize or re-export it. ${AGENT_LOGO_FORMATS}`
        : "This turn can no longer set the logo. Ask again in a new web conversation turn or use About this agent.";
      throw new WebConsoleError("agent_logo_refused", message, response.status);
    }
    const logoUrl = parsed?.logoUrl;
    if (typeof logoUrl !== "string" || logoUrl !== agentLogoUrl(scope.sourceId, logoUrl.slice(-64))) throw unknown();
    return logoUrl;
  };
}

/** Owner-only, one-shot admission followed by a final live binding check.
 * No tab or CDP capability, including for isolated mode. Old owners refuse. */
export async function confirmWebBrowserTurn(scope: BrowserTurnScope, phase: "claim" | "bind", options: DeliverWebNotificationOptions = {}): Promise<void> {
  const reply = await ownerPost("/internal/v2/browser/admission", { ...scope, phase }, options);
  const keys = 4 + (scope.mode === undefined ? 0 : 1) + (scope.computer ? 1 : 0);
  if (reply.version !== scope.version || reply.status !== "confirmed" || reply.mode !== scope.mode || reply.phase !== phase
    || reply.computer !== scope.computer || reply.dispatchId !== scope.dispatchId || Object.keys(reply).length !== keys) {
    throw new WebConsoleError("browser_turn_refused", "Browser admission was not confirmed.", 409);
  }
}

/**
 * One step of agent-started access, owner-authenticated against the owning
 * console. `claim` once per request; then per capability `activate` (the
 * console projects "starting"), `bind` (projects "active"), `use` before every
 * later action, or `abandon`. Only an exact confirmation passes; anything else
 * refuses. Old consoles refuse the route. No endpoint, grant or tab is issued.
 */
export async function confirmWebAgentEntry(scope: AgentEntryScope,
  step: { readonly phase: "claim" } | { readonly phase: "activate" | "bind" | "use" | "abandon"; readonly capability: "browser" | "computer"; readonly mode?: "shared" | "isolated" },
  options: DeliverWebNotificationOptions = {}): Promise<void> {
  const reply = await ownerPost("/internal/v2/browser/entry", { ...scope, ...step }, options);
  const expected: Record<string, unknown> = { version: scope.version, status: "confirmed", phase: step.phase, entryId: scope.entryId,
    ...(step.phase === "claim"
      ? { ...(scope.browser ? { browser: scope.browser } : {}), ...(scope.computer ? { computer: scope.computer } : {}) }
      : { capability: step.capability, ...(step.mode ? { mode: step.mode } : {}) }) };
  if (Object.keys(reply).length !== Object.keys(expected).length || Object.entries(expected).some(([key, value]) => reply[key] !== value)) {
    throw new WebConsoleError("browser_turn_refused", "Agent-started access was not confirmed.", 409);
  }
}

/** How a BrowserHandoff request ended. */
export type WebBrowserHandoffOutcome = "done" | "cancelled" | "timeout" | "ended";

/** One turn's view of shared Chrome, from {@link createWebSharedBrowserClient}. */
export type WebSharedBrowserConnection =
  | {
    readonly status: "connected";
    /** The turn's CDP endpoint on the loopback ingress: the value for `AGENT_BROWSER_CDP`. */
    readonly endpoint: string;
    readonly group: { readonly title: string };
    /** The conversation's tab group now (BrowserStatus). */
    describe(): Promise<Record<string, unknown>>;
    /** Ask the user to act in Chrome and wait for the answer (BrowserHandoff, D5). */
    handoff(input: { readonly reason: string; readonly targetId?: string }, signal?: AbortSignal): Promise<WebBrowserHandoffOutcome>;
    /** Idempotent; the console also revokes the capability when the turn ends. */
    revoke(): Promise<void>;
  }
  | { readonly status: "unavailable"; readonly reason: string };

const SHARED_BROWSER_CAPABILITY = /^[A-Za-z0-9_-]{43}$/u;
/** The console waits ten minutes for a handoff; the caller allows a little more. */
const HANDOFF_REQUEST_TIMEOUT_MS = 11 * 60_000;

/**
 * Ask the console for this live web turn's shared Chrome endpoint. Owner
 * discovery authorizes issuance; every later call carries only the turn-bound
 * capability. A console without Chrome connected answers `unavailable`.
 */
export async function createWebSharedBrowserClient(
  scope: {
    readonly sourceId: string; readonly threadId: string; readonly turnId: string;
    /** `tool`: the typed Browser tool's own capability, separate from the turn's commands (`commands`, the default). */
    readonly client?: "commands" | "tool";
    readonly admission?: BrowserTurnScope;
    /** A negotiated, already activated v2 browser entry. Only the typed tool. */
    readonly entry?: Extract<AgentEntryScope, { version: 2 }>;
  },
  options: DeliverWebNotificationOptions = {},
): Promise<WebSharedBrowserConnection> {
  const { admission, entry } = scope;
  if (entry && (admission || scope.client !== "tool" || entry.version !== 2 || entry.browser !== "choice"
    || entry.threadId !== scope.threadId || entry.turnId !== scope.turnId || entry.sourceId !== scope.sourceId)) {
    throw new WebConsoleError("browser_turn_refused", "Browser entry does not match.", 409);
  }
  if (admission && (admission.mode !== "shared" || admission.threadId !== scope.threadId || admission.turnId !== scope.turnId || admission.sourceId !== scope.sourceId)) {
    throw new WebConsoleError("browser_turn_refused", "Browser dispatch does not match.", 409);
  }
  const issued = entry ? await ownerPost("/internal/v2/browser/entry/grant", {
    ...entry, mode: "shared", capability: "browser", client: "tool",
  }, options) : await ownerPost(admission ? "/internal/v2/browser/turns" : "/internal/v1/browser/turns", {
    ...(admission ?? {}),
    sourceId: scope.sourceId, threadId: scope.threadId, turnId: scope.turnId,
    ...(admission ? { client: scope.client ?? "commands" } : scope.client === "tool" ? { client: "tool" } : {}),
  }, options);
  if (issued.status === "unavailable") {
    return { status: "unavailable", reason: typeof issued.reason === "string" && /^[a-z_]{1,64}$/u.test(issued.reason) ? issued.reason : "shared_browser_unavailable" };
  }
  const ingress = await readIngressRecord(resolveWebStatePaths(options).notificationIngress);
  const capability = issued.capability;
  const group = asRecord(issued.group);
  const expectedEndpoint = typeof capability === "string"
    ? `ws://${new URL(ingress.url).host}/internal/v1/browser/${capability}/cdp` : undefined;
  if (issued.status !== "connected" || typeof capability !== "string" || !SHARED_BROWSER_CAPABILITY.test(capability)
    || issued.endpoint !== expectedEndpoint || typeof group?.title !== "string") {
    throw new WebConsoleError("shared_browser_unavailable", "The console returned an invalid shared Chrome grant.", 502);
  }
  const call = async (path: string, body: unknown, timeoutMs: number, signal?: AbortSignal): Promise<Record<string, unknown>> => {
    let response: Response;
    try {
      response = await (options.fetchImpl ?? fetch)(new URL(path, ingress.url).href, {
        method: "POST", redirect: "error",
        signal: signal === undefined ? AbortSignal.timeout(timeoutMs) : AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
        headers: { authorization: `Bearer ${capability}`, "content-type": "application/json" }, body: JSON.stringify(body),
      });
    } catch {
      throw new WebConsoleError("shared_browser_unavailable", "The web console did not answer.", 503);
    }
    let parsed: Record<string, unknown> | undefined;
    try { parsed = asRecord(JSON.parse(await readBoundedResponse(response))); } catch {
      throw new WebConsoleError("shared_browser_unavailable", "The web console returned an invalid response.", 502);
    }
    if (!response.ok) throw new WebConsoleError(errorCode(parsed, "shared_browser_refused"), "The web console refused this request.", response.status);
    if (parsed === undefined) throw new WebConsoleError("shared_browser_unavailable", "The web console returned an invalid response.", 502);
    return parsed;
  };
  let revoked = false;
  return {
    status: "connected",
    endpoint: expectedEndpoint!,
    group: { title: group.title },
    describe: async () => await call("/internal/v1/browser/status", {}, options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    handoff: async (input, signal) => {
      const result = await call("/internal/v1/browser/handoff", input, HANDOFF_REQUEST_TIMEOUT_MS, signal);
      const outcome = result.outcome;
      if (outcome !== "done" && outcome !== "cancelled" && outcome !== "timeout" && outcome !== "ended") {
        throw new WebConsoleError("shared_browser_unavailable", "The web console returned an invalid handoff outcome.", 502);
      }
      return outcome;
    },
    revoke: async () => {
      if (revoked) return;
      revoked = true;
      await call("/internal/v1/browser/revoke", {}, options.timeoutMs ?? DEFAULT_TIMEOUT_MS).catch(() => undefined);
    },
  };
}

type ConsoleToolRequester = (token: string, body: unknown) => Promise<Record<string, unknown>>;

function consoleToolRequester(ingress: NotificationIngressRecord, options: DeliverWebNotificationOptions): ConsoleToolRequester {
  const endpoint = new URL("/internal/v1/console-tools", ingress.url).href;
  return async (token, body) => {
    let response: Response;
    try {
      response = await (options.fetchImpl ?? fetch)(endpoint, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(options.timeoutMs ?? 5000),
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body),
      });
    } catch {
      throw new WebConsoleError("console_tool_delivery_unknown", "Console delivery is unknown. Do not automatically retry this operation.", 502);
    }
    let parsed: Record<string, unknown> | undefined;
    try { parsed = asRecord(JSON.parse(await readBoundedResponse(response))); } catch {
      throw new WebConsoleError("console_tool_delivery_unknown", "Console response is unavailable. Do not automatically retry this operation.", 502);
    }
    if (!response.ok) {
      const code = errorCode(parsed, "console_tool_failed");
      // The callback emits controlled validation messages only; never reflect an arbitrary server body.
      throw new WebConsoleError(code, code === "project_busy" ? "Wait for current conversation turns before deleting or archiving this project." : "The console refused this operation.", response.status);
    }
    if (parsed === undefined) throw new WebConsoleError("console_tool_delivery_unknown", "Invalid console response; do not retry automatically.", 502);
    return parsed;
  };
}

function consoleToolCaller(
  request: ConsoleToolRequester,
  capability: string,
): (operation: import("./console-tools.js").ConsoleToolOperation) => Promise<Record<string, unknown>> {
  return async (operation) => {
    const response = await request(capability, operation);
    const result = asRecord(response.result);
    if (result === undefined) throw new WebConsoleError("console_tool_delivery_unknown", "Invalid console result; do not retry automatically.", 502);
    return result;
  };
}

function errorCode(body: Record<string, unknown> | undefined, fallback: string): string {
  const error = asRecord(body?.error);
  return typeof error?.code === "string" && /^[a-z_]{1,64}$/u.test(error.code) ? error.code : fallback;
}

const HARNESS_CONVERSATIONS_PATH = "/internal/v1/harness-conversations";
// 50 summaries can include ten 120-character tags each and 320-code-point snippets.
// Keep the ordinary 64 KiB limit for all other ingress calls.
const HARNESS_PAGE_BYTES = 512 * 1024;

/** One owner-authenticated call; failures carry a code only. */
async function ownerPost(path: string, body: unknown, options: DeliverWebNotificationOptions): Promise<Record<string, unknown>> {
  const ingress = await readIngressRecord(resolveWebStatePaths(options).notificationIngress);
  let response: Response;
  try {
    response = await (options.fetchImpl ?? fetch)(new URL(path, ingress.url).href, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
      headers: { authorization: `Bearer ${ingress.token}`, "content-type": "application/json" }, body: JSON.stringify(body),
    });
  } catch {
    throw new WebConsoleError("web_console_unavailable", "The web console did not answer.", 503);
  }
  let parsed: Record<string, unknown> | undefined;
  try {
    parsed = asRecord(JSON.parse(await readBoundedResponse(response, path === HARNESS_CONVERSATIONS_PATH ? HARNESS_PAGE_BYTES : MAX_RESPONSE_BYTES)));
  } catch {
    // Older Express servers return an HTML 404 rather than a JSON error code.
    if (path === HARNESS_CONVERSATIONS_PATH && response.status === 404) {
      throw new WebConsoleError("harness_unavailable", "Update the web console to read conversations.", 404);
    }
    throw new WebConsoleError("web_console_unavailable", "The web console returned an invalid response.", 502);
  }
  if (!response.ok) throw new WebConsoleError(errorCode(parsed, "web_console_refused"), "The web console refused this request.", response.status);
  if (parsed === undefined) throw new WebConsoleError("web_console_unavailable", "The web console returned an invalid response.", 502);
  return parsed;
}

/** Owner-private read for one discovered agent. No turn, capability or retry. */
export async function readWebHarnessConversations(input: {
  readonly sourceId: string;
  readonly pid: number;
  readonly tool: "ListConversations" | "SearchConversations" | "ReadConversation";
  readonly args: Record<string, unknown>;
}, options: DeliverWebNotificationOptions = {}): Promise<Record<string, unknown>> {
  const response = await ownerPost(HARNESS_CONVERSATIONS_PATH, input, options);
  const result = asRecord(response.result);
  if (!result) throw new WebConsoleError("web_console_unavailable", "The web console returned an invalid response.", 502);
  return result;
}

/** What an owning process observed about one channel conversation. */
export interface WebExternalObservationInput {
  /** Host-owned routing key, `telegram:<bot>:<chat>:<topic|main>`. */
  readonly key: string;
  readonly kind: "topic" | "main";
  readonly chatLabel?: string;
  readonly topicLabel?: string;
  readonly state?: "open" | "closed";
  readonly stateAt?: string;
  readonly seenAt: string;
}

/** Mirror a batch of channel observations into projects. No retry: the caller replays. */
export async function syncWebExternalConversations(
  input: { readonly sourceId: string; readonly channel: "telegram"; readonly observations: readonly WebExternalObservationInput[] },
  options: DeliverWebNotificationOptions = {},
): Promise<{ readonly truncated: boolean }> {
  const result = await ownerPost("/internal/v1/external-conversations", input, options);
  return { truncated: result.truncated === true };
}

export interface BeginWebExternalTurnInput {
  readonly sourceId: string;
  readonly channel: "telegram";
  /** This process's pid: the scope is bound to the discovered process generation. */
  readonly pid: number;
  /** The owning process's own identity for this turn. */
  readonly turnKey: string;
  /** Present only for a conversation that can be a project. */
  readonly key?: string;
  readonly observation?: WebExternalObservationInput;
  /** Ask for a console-tool capability as well as the context. */
  readonly tools: boolean;
}

/** One channel turn's view of the web console. */
export interface WebExternalTurn {
  readonly project?: { readonly id: string; readonly name: string; readonly context: string };
  readonly conversation?: { readonly id: string; readonly label: string; readonly state: "open" | "closed" | "gone" };
  /** Present when a capability was issued. Each call is one operation; no retry. */
  readonly call?: (operation: import("./console-tools.js").ConsoleToolOperation) => Promise<Record<string, unknown>>;
  readonly capabilityError?: string;
  /** Revoke the capability, best effort. Idempotent. */
  revoke(): Promise<void>;
}

/**
 * Read a channel turn's project context and, when asked, a console-tool
 * capability bound to this process and revoked at settlement.
 */
export async function beginWebExternalTurn(
  input: BeginWebExternalTurnInput,
  options: DeliverWebNotificationOptions = {},
): Promise<WebExternalTurn> {
  const ingress = await readIngressRecord(resolveWebStatePaths(options).notificationIngress);
  const result = await ownerPost("/internal/v1/external-turns", input, options);
  const project = asRecord(result.project);
  const conversation = asRecord(result.conversation);
  if ((result.project !== null && (project === undefined || typeof project.id !== "string" || typeof project.name !== "string" || typeof project.context !== "string"))
    || (result.conversation !== null && (conversation === undefined || typeof conversation.id !== "string" || typeof conversation.label !== "string"
      || !["open", "closed", "gone"].includes(conversation.state as string)))) {
    throw new WebConsoleError("web_console_unavailable", "The web console returned an invalid channel turn.", 502);
  }
  const capability = typeof result.capability === "string" && /^[a-zA-Z0-9_-]{40,128}$/u.test(result.capability) ? result.capability : undefined;
  let revoked = false;
  return {
    ...(project === undefined ? {} : { project: { id: project.id as string, name: project.name as string, context: project.context as string } }),
    ...(conversation === undefined ? {} : { conversation: { id: conversation.id as string, label: conversation.label as string, state: conversation.state as "open" | "closed" | "gone" } }),
    ...(capability === undefined ? {} : { call: consoleToolCaller(consoleToolRequester(ingress, options), capability) }),
    ...(typeof result.capabilityError === "string" && /^[a-z_]{1,64}$/u.test(result.capabilityError) ? { capabilityError: result.capabilityError } : {}),
    async revoke() {
      if (capability === undefined || revoked) return;
      revoked = true;
      await (options.fetchImpl ?? fetch)(new URL("/internal/v1/console-tools/revoke", ingress.url).href, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
        headers: { authorization: `Bearer ${capability}`, "content-type": "application/json" }, body: "{}",
      }).then((response) => response.body?.cancel()).catch(() => undefined);
    },
  };
}

/** Resolve a project to its bound channel conversation's host-owned key, for a send. */
export async function resolveWebExternalProjectDestination(
  input: { readonly sourceId: string; readonly channel: "telegram"; readonly projectId: string },
  options: DeliverWebNotificationOptions = {},
): Promise<{ readonly key: string; readonly label: string }> {
  const result = await ownerPost("/internal/v1/external-destinations", input, options);
  if (typeof result.key !== "string" || typeof result.label !== "string") {
    throw new WebConsoleError("web_console_unavailable", "The web console returned an invalid destination.", 502);
  }
  return { key: result.key, label: result.label };
}

/** Record that a send proved a channel conversation gone. */
export async function markWebExternalConversationGone(
  input: { readonly sourceId: string; readonly channel: "telegram"; readonly key: string },
  options: DeliverWebNotificationOptions = {},
): Promise<void> {
  await ownerPost("/internal/v1/external-conversations/gone", input, options);
}

/** Owner-authenticated, ordered, single-use pull. Only the local discovery
 * record chooses the destination. No redirects, caller paths or upload IDs. */
export async function* receiveWebUploads(scope: import("./upload-dispatch.js").UploadScope, signal: AbortSignal,
  options: WebStatePathOptions = {}) {
  const ingress = await readIngressRecord(resolveWebStatePaths(options).notificationIngress);
  const controller = new AbortController();
  const idle = setTimeout(() => controller.abort(), 30_000).unref();
  const request = async (index: number) => {
    const response = await fetch(new URL("/internal/v1/uploads", ingress.url), {
      method: "POST", redirect: "error", signal: AbortSignal.any([signal, controller.signal]),
      headers: { authorization: `Bearer ${ingress.token}`, "content-type": "application/json", "accept-encoding": "identity" },
      body: JSON.stringify({ ...scope, index }),
    });
    if (!response.ok || response.headers.has("content-encoding")) throw new Error("Upload refused.");
    return response;
  };
  try {
    const manifest = asRecord(JSON.parse(await readBoundedResponse(await request(-1))));
    const files = manifest?.files;
    if (!Array.isArray(files) || !files.length || files.length > 10) throw new Error("Invalid file count.");
    for (const [index, raw] of files.entries()) {
      const file = asRecord(raw);
      if (!file || typeof file.name !== "string" || typeof file.mimeType !== "string" || typeof file.sizeBytes !== "number") throw new Error("Invalid upload metadata.");
      const response = await request(index);
      const stream = response.body;
      if (!stream || response.status !== 200 || response.headers.get("content-length") !== String(file.sizeBytes)
        || response.headers.get("content-type") !== "application/octet-stream") throw new Error("Invalid file response.");
      async function* bytes() {
        const reader = stream!.getReader();
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) return;
            idle.refresh();
            yield value;
          }
        } finally { reader.releaseLock(); }
      }
      yield { name: file.name, mimeType: file.mimeType, sizeBytes: file.sizeBytes, bytes: bytes() };
    }
    if ((await request(files.length)).status !== 204) throw new Error("Upload expired.");
  } finally { clearTimeout(idle); controller.abort(); }
}
