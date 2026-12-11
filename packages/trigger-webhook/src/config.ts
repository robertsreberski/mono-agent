import { resolve } from "node:path";

import {
  fieldSpecMappings,
  isLoopbackHost,
  layerJsonOntoEnv,
  normalizeOptionalString,
  readBoolean,
  readChoice,
  readInteger,
  readJsonSection,
  readSettingsJson,
  readString,
  redactedSecret,
} from "@mono-agent/contracts";
import type { JsonEnvFieldSpec, RedactedSecretValue, SettingsJson } from "@mono-agent/contracts";

import { assertEndpointIdentity } from "./endpoint-identity.js";
import { loadWebhookEndpointsFromDirectory, parseWebhookFolderEndpoints } from "./endpoints-dir.js";
import { normalizePath, WebhookAdapterError, type WebhookInvocationMode } from "./server.js";

/** One HTTP endpoint of the webhook server (shares the server's host + port). */
export interface WebhookEndpointConfig {
  readonly name: string;
  readonly path: string;
  readonly mode: WebhookInvocationMode;
  readonly enabled: boolean;
  /** Pre-instructions prepended to the incoming request text. Same role as a cron job's prompt. */
  readonly prompt?: string;
  readonly notify?: boolean;
  readonly notifyConversationId?: string;
  /** Per-endpoint runtime model override (e.g. `claude:claude-opus-4-8`). A request body `model` wins. */
  readonly model?: string;
  /** Per-endpoint reasoning effort override (e.g. `high`). A request body `effort` wins. */
  readonly effort?: string;
  /** Per-endpoint run watchdog override in milliseconds. `0` disables it for this endpoint. */
  readonly maxRunMs?: number;
}

export interface WebhookListenerConfig {
  readonly enabled: boolean;
  readonly host: string;
  readonly port: number;
  readonly allowNonLoopback: boolean;
  readonly apiKey?: string;
  readonly retentionMs: number;
  readonly maxStoredRequests: number;
  /** Wall-clock bound (ms) per webhook run. Omit to use the adapter default (20 min). */
  readonly maxRunMs?: number;
  /**
   * Decoded-byte ceiling for one inbound audio attachment (multipart/form-data
   * or raw `audio/*` bodies). Omit to use `DEFAULT_AGENT_ATTACHMENT_MAX_BYTES`.
   */
  readonly maxAttachmentBytes?: number;
  /** Default for endpoints that do not choose their own mode. */
  readonly defaultMode: WebhookInvocationMode;
}

export interface WebhookAdapterConfig extends WebhookListenerConfig {
  /** Authored default, without the legacy first-endpoint override. */
  readonly listenerDefaultMode?: WebhookInvocationMode;
  readonly endpoints: readonly WebhookEndpointConfig[];
  /** Back-compat mirror of `endpoints[0].path`. */
  readonly path: string;
  /** Back-compat mirror of `endpoints[0].mode`. */
  readonly defaultMode: WebhookInvocationMode;
}

export interface RedactedWebhookAdapterConfig extends Omit<WebhookAdapterConfig, "apiKey"> {
  readonly apiKey: RedactedSecretValue;
}

/** Host-owned verification hook. Return sorted Markdown names and verified bytes, or throw to refuse the binding. */
export type WebhookFolderReader = (binding: { readonly path: string; readonly explicit: boolean }) => Promise<
  readonly { readonly name: string; readonly bytes: Uint8Array }[]
>;

export interface LoadWebhookAdapterConfigInput {
  readonly env: Record<string, string | undefined>;
  readonly json?: SettingsJson;
  readonly jsonPath?: string;
  /** Base directory the webhook endpoints folder resolves against (usually the app cwd). */
  readonly cwd?: string;
  /** Overrides the endpoints folder; defaults to `webhook.dir` / `MONO_AGENT_WEBHOOK_DIR` / `webhook`. */
  readonly dir?: string;
  /** When supplied, the adapter parses these bytes and never opens the folder itself. */
  readonly readFolder?: WebhookFolderReader;
}

const DEFAULT_ENABLED = false;
const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 0;
const DEFAULT_PATH = "/webhook/invoke";
const DEFAULT_MODE: WebhookInvocationMode = "sync";
const DEFAULT_RETENTION_MS = 300_000;
const DEFAULT_MAX_STORED_REQUESTS = 100;
const DEFAULT_WEBHOOK_DIR = "webhook";
const MAX_RUN_MS = 86_400_000;
/** Upper bound for the operator-configured attachment ceiling (mirrors Telegram). */
const MAX_ATTACHMENT_CONFIG_BYTES = 2_147_483_648;

const WEBHOOK_MODES: readonly WebhookInvocationMode[] = ["sync", "async"];

const invalidConfig = (message: string, details?: Record<string, unknown>): WebhookAdapterError =>
  new WebhookAdapterError("invalid_config", message, details);

/** Parse exactly the adapter’s listener settings without inspecting folders or binding. */
export function parseWebhookListenerConfig(json: SettingsJson, source: Record<string, string | undefined>): WebhookListenerConfig {
  const env = layerWebhookJsonOntoEnv(json, source);
  const enabled = readBoolean(env.MONO_AGENT_WEBHOOK_ENABLED, "MONO_AGENT_WEBHOOK_ENABLED", DEFAULT_ENABLED, invalidConfig);
  const host = readString(env.MONO_AGENT_WEBHOOK_HOST, DEFAULT_HOST);
  const port = readInteger(env.MONO_AGENT_WEBHOOK_PORT, "MONO_AGENT_WEBHOOK_PORT", DEFAULT_PORT, invalidConfig, { min: 0, max: 65535 });
  const allowNonLoopback = readBoolean(env.MONO_AGENT_WEBHOOK_ALLOW_NON_LOOPBACK, "MONO_AGENT_WEBHOOK_ALLOW_NON_LOOPBACK", false, invalidConfig);
  const apiKey = normalizeOptionalString(env.MONO_AGENT_WEBHOOK_API_KEY);
  const defaultMode = readChoice(env.MONO_AGENT_WEBHOOK_DEFAULT_MODE, "MONO_AGENT_WEBHOOK_DEFAULT_MODE", WEBHOOK_MODES, DEFAULT_MODE, invalidConfig);
  const retentionMs = readInteger(env.MONO_AGENT_WEBHOOK_RETENTION_MS, "MONO_AGENT_WEBHOOK_RETENTION_MS", DEFAULT_RETENTION_MS, invalidConfig, { min: 1, max: 86_400_000 });
  const maxStoredRequests = readInteger(env.MONO_AGENT_WEBHOOK_MAX_STORED_REQUESTS, "MONO_AGENT_WEBHOOK_MAX_STORED_REQUESTS", DEFAULT_MAX_STORED_REQUESTS, invalidConfig, { min: 1, max: 10_000 });
  const maxRunMsRaw = normalizeOptionalString(env.MONO_AGENT_WEBHOOK_MAX_RUN_MS);
  const maxRunMs =
    maxRunMsRaw === undefined
      ? undefined
      : readInteger(maxRunMsRaw, "MONO_AGENT_WEBHOOK_MAX_RUN_MS", 0, invalidConfig, { min: 0, max: MAX_RUN_MS });
  const maxAttachmentBytesRaw = normalizeOptionalString(env.MONO_AGENT_WEBHOOK_MAX_ATTACHMENT_BYTES);
  const maxAttachmentBytes =
    maxAttachmentBytesRaw === undefined
      ? undefined
      : readInteger(maxAttachmentBytesRaw, "MONO_AGENT_WEBHOOK_MAX_ATTACHMENT_BYTES", 0, invalidConfig, {
        min: 1,
        max: MAX_ATTACHMENT_CONFIG_BYTES,
      });

  return { enabled, host, port, allowNonLoopback, defaultMode, retentionMs, maxStoredRequests,
    ...(apiKey === undefined ? {} : { apiKey }), ...(maxRunMs === undefined ? {} : { maxRunMs }),
    ...(maxAttachmentBytes === undefined ? {} : { maxAttachmentBytes }) };
}

export async function loadWebhookAdapterConfig(input: LoadWebhookAdapterConfigInput): Promise<WebhookAdapterConfig> {
  const json = input.json ?? (input.jsonPath === undefined ? {} : (await readSettingsJson(input.jsonPath)).json);
  const listener = parseWebhookListenerConfig(json, input.env);
  const { enabled, host, allowNonLoopback, apiKey, defaultMode } = listener;
  if (enabled && !isLoopbackHost(host) && !allowNonLoopback) {
    throw invalidConfig("MONO_AGENT_WEBHOOK_ALLOW_NON_LOOPBACK must be true when the enabled webhook adapter binds a non-loopback host.", { listenerBind: "non-loopback-disabled" });
  }
  if (enabled && !isLoopbackHost(host) && apiKey === undefined) {
    throw invalidConfig("MONO_AGENT_WEBHOOK_API_KEY is required when the enabled webhook adapter binds a non-loopback host.", { listenerBind: "bearer-required" });
  }
  const env = layerWebhookJsonOntoEnv(json, input.env);
  const configEndpoints = loadConfigEndpoints(json, env, defaultMode);
  const directoryEndpoints = (await loadDirectoryEndpoints(json, input, defaultMode)).map(({ endpoint }) => endpoint);
  let merged;
  try { merged = mergeEndpoints(configEndpoints, directoryEndpoints); }
  catch (error) {
    if (input.readFolder !== undefined && directoryEndpoints.length > 0) {
      // Keep the original error for an invalid inline collection.
      mergeEndpoints(configEndpoints, []);
      throw invalidConfig(error instanceof WebhookAdapterError && error.message.startsWith("Duplicate")
        ? "Duplicate name or path across inline and folder Webhook endpoints. Choose unique names and paths."
        : "Invalid name or path in the combined Webhook endpoints. Check the inline and folder definitions.",
      { source: "verified-folder" });
    }
    throw error;
  }
  const endpoints = merged.length > 0 ? merged : [defaultEndpoint(defaultMode)];
  const primary = endpoints[0] ?? defaultEndpoint(defaultMode);

  return {
    ...listener,
    listenerDefaultMode: defaultMode,
    endpoints,
    path: primary.path,
    defaultMode: primary.mode,
  };
}

/** Which inline source supplies the endpoint list; folder endpoints always merge in. */
export type WebhookEndpointListSource = "environment" | "config" | "legacy" | "none";

/** The endpoint the listener synthesizes while no source defines one. */
export const DEFAULT_WEBHOOK_ENDPOINT = { name: "default", path: DEFAULT_PATH } as const;

/**
 * Resolve the inline precedence without validating endpoint definitions:
 * `MONO_AGENT_WEBHOOK_ENDPOINTS_JSON`, then a present `webhook.endpoints`
 * array (even an empty one), then the older single-endpoint fields.
 */
export function webhookEndpointListSource(json: SettingsJson, env: Record<string, string | undefined>): WebhookEndpointListSource {
  if (normalizeOptionalString(env.MONO_AGENT_WEBHOOK_ENDPOINTS_JSON) !== undefined) return "environment";
  let section: Record<string, unknown>;
  try { section = readJsonSection(json, "webhook"); } catch { return "legacy"; }
  if (section.endpoints !== undefined) return "config";
  let layered: Record<string, string | undefined>;
  try { layered = layerWebhookJsonOntoEnv(json, env); } catch { return "legacy"; }
  if (["MONO_AGENT_WEBHOOK_PATH", "MONO_AGENT_WEBHOOK_PROMPT", "MONO_AGENT_WEBHOOK_NOTIFY_CONVERSATION_ID", "MONO_AGENT_WEBHOOK_MODEL", "MONO_AGENT_WEBHOOK_EFFORT"]
    .some((name) => normalizeOptionalString(layered[name]) !== undefined)) return "legacy";
  try {
    return readBoolean(layered.MONO_AGENT_WEBHOOK_NOTIFY, "MONO_AGENT_WEBHOOK_NOTIFY", false, invalidConfig) ? "legacy" : "none";
  } catch { return "legacy"; }
}

export interface WebhookEndpointSources {
  readonly list: WebhookEndpointListSource;
  /** The listener default an endpoint without its own mode uses. */
  readonly defaultMode: WebhookInvocationMode;
  /** Endpoints from the winning inline source, in authored order. */
  readonly inline: readonly WebhookEndpointConfig[];
  /** Folder endpoints with the Markdown file that defines each one (absent for the unverified reader). */
  readonly folder: readonly { readonly file?: string; readonly endpoint: WebhookEndpointConfig }[];
}

/** Load each endpoint source separately, before merging, so a host can attribute rows. */
export async function loadWebhookEndpointSources(input: LoadWebhookAdapterConfigInput): Promise<WebhookEndpointSources> {
  const json = input.json ?? (input.jsonPath === undefined ? {} : (await readSettingsJson(input.jsonPath)).json);
  const { defaultMode } = parseWebhookListenerConfig(json, input.env);
  return { list: webhookEndpointListSource(json, input.env), defaultMode,
    inline: loadConfigEndpoints(json, layerWebhookJsonOntoEnv(json, input.env), defaultMode),
    folder: await loadDirectoryEndpoints(json, input, defaultMode) };
}

/** Normalize one inline `webhook.endpoints[]` entry with the loader's own rules. */
export function normalizeWebhookEndpointConfig(entry: unknown, index = 0, defaultMode: WebhookInvocationMode = DEFAULT_MODE): WebhookEndpointConfig {
  return normalizeEndpointConfig(entry, index, defaultMode);
}

/** Whether an endpoint's name and path are bounded, printable, single-line text, as loading requires. */
export function checkWebhookEndpointIdentity(endpoint: Pick<WebhookEndpointConfig, "name" | "path">): boolean {
  try { assertEndpointIdentity(endpoint, "check"); return true; } catch { return false; }
}

export function redactWebhookAdapterConfig(config: WebhookAdapterConfig): RedactedWebhookAdapterConfig {
  const { apiKey: _apiKey, listenerDefaultMode: _listenerDefaultMode, ...publicConfig } = config;
  return {
    ...publicConfig,
    apiKey: redactedSecret(config.apiKey),
    endpoints: config.endpoints.map((endpoint) => ({ ...endpoint })),
  };
}

/**
 * Endpoints defined inline in config: `MONO_AGENT_WEBHOOK_ENDPOINTS_JSON` (highest),
 * then the `webhook.endpoints` array, then the single legacy `webhook.path`/`prompt`
 * fields. Returns an empty list when nothing inline is configured (the webhook
 * folder may still add endpoints, and a default endpoint is synthesized when both
 * sources are empty).
 */
function loadConfigEndpoints(
  json: SettingsJson,
  env: Record<string, string | undefined>,
  defaultMode: WebhookInvocationMode,
): WebhookEndpointConfig[] {
  const endpointsJson = normalizeOptionalString(env.MONO_AGENT_WEBHOOK_ENDPOINTS_JSON);
  if (endpointsJson !== undefined) {
    return [...readEndpointsJson(endpointsJson, defaultMode)];
  }
  const section = readJsonSection(json, "webhook");
  if (section.endpoints !== undefined) {
    if (!Array.isArray(section.endpoints)) {
      throw invalidConfig("webhook.endpoints must be an array of endpoint objects.");
    }
    return section.endpoints.map((entry, index) => normalizeEndpointConfig(entry, index, defaultMode));
  }
  const path = normalizeOptionalString(env.MONO_AGENT_WEBHOOK_PATH);
  const prompt = normalizeOptionalString(env.MONO_AGENT_WEBHOOK_PROMPT);
  const notify = readBoolean(env.MONO_AGENT_WEBHOOK_NOTIFY, "MONO_AGENT_WEBHOOK_NOTIFY", false, invalidConfig);
  const notifyConversationId = normalizeOptionalString(env.MONO_AGENT_WEBHOOK_NOTIFY_CONVERSATION_ID);
  const model = normalizeOptionalString(env.MONO_AGENT_WEBHOOK_MODEL);
  const effort = normalizeOptionalString(env.MONO_AGENT_WEBHOOK_EFFORT);
  if (
    path === undefined &&
    prompt === undefined &&
    !notify &&
    notifyConversationId === undefined &&
    model === undefined &&
    effort === undefined
  ) {
    return [];
  }
  return [{
    name: "default",
    path: normalizePath(path ?? DEFAULT_PATH),
    mode: defaultMode,
    enabled: true,
    ...(prompt === undefined ? {} : { prompt }),
    ...(notify ? { notify } : {}),
    ...(notifyConversationId === undefined ? {} : { notifyConversationId }),
    ...(model === undefined ? {} : { model }),
    ...(effort === undefined ? {} : { effort }),
  }];
}

/**
 * Endpoints authored as `*.md` files in the webhook folder. Skipped unless a
 * base directory (`input.cwd`) is known, so a loader called without a host never
 * scans the process working directory implicitly.
 */
async function loadDirectoryEndpoints(
  json: SettingsJson,
  input: LoadWebhookAdapterConfigInput,
  defaultMode: WebhookInvocationMode,
): Promise<{ readonly file?: string; readonly endpoint: WebhookEndpointConfig }[]> {
  if (input.cwd === undefined) {
    return [];
  }
  const section = readJsonSection(json, "webhook");
  if (section.dir !== undefined && typeof section.dir !== "string") {
    throw invalidConfig("webhook.dir must be a string.");
  }
  const binding =
    normalizeOptionalString(input.dir) ??
    normalizeOptionalString(input.env.MONO_AGENT_WEBHOOK_DIR) ??
    asOptionalString(section.dir);
  const path = resolve(input.cwd, binding ?? DEFAULT_WEBHOOK_DIR);
  if (input.readFolder !== undefined) {
    const files = await input.readFolder({ path, explicit: binding !== undefined });
    return parseWebhookFolderEndpoints(files.map(({ name, bytes }) => ({ name, content: Buffer.from(bytes).toString("utf8") })), defaultMode);
  }
  return (await loadWebhookEndpointsFromDirectory(path, defaultMode)).map((endpoint) => ({ endpoint }));
}

/**
 * Combine inline-config endpoints with folder endpoints; duplicate name or path is a hard
 * error. Identity is asserted here for the inline sources, which have no earlier gate; a
 * folder endpoint was already checked by the directory loader and re-checking it is a no-op.
 */
function mergeEndpoints(
  configEndpoints: WebhookEndpointConfig[],
  directoryEndpoints: WebhookEndpointConfig[],
): WebhookEndpointConfig[] {
  const merged: WebhookEndpointConfig[] = [];
  const nameSource = new Map<string, string>();
  const pathSource = new Map<string, string>();
  const append = (endpoint: WebhookEndpointConfig, source: string): void => {
    assertEndpointIdentity(endpoint, source);
    const priorName = nameSource.get(endpoint.name);
    if (priorName !== undefined) {
      throw invalidConfig(`Duplicate webhook endpoint name "${endpoint.name}" from ${priorName} and ${source}.`, { name: endpoint.name });
    }
    const priorPath = pathSource.get(endpoint.path);
    if (priorPath !== undefined) {
      throw invalidConfig(`Duplicate webhook endpoint path "${endpoint.path}" from ${priorPath} and ${source}.`, { path: endpoint.path });
    }
    nameSource.set(endpoint.name, source);
    pathSource.set(endpoint.path, source);
    merged.push(endpoint);
  };
  for (const endpoint of configEndpoints) {
    append(endpoint, "config");
  }
  for (const endpoint of directoryEndpoints) {
    append(endpoint, "webhook folder");
  }
  return merged;
}

function defaultEndpoint(defaultMode: WebhookInvocationMode): WebhookEndpointConfig {
  return { name: "default", path: DEFAULT_PATH, mode: defaultMode, enabled: true };
}

function readEndpointsJson(value: string, defaultMode: WebhookInvocationMode): readonly WebhookEndpointConfig[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch (error) {
    throw invalidConfig("MONO_AGENT_WEBHOOK_ENDPOINTS_JSON must contain valid JSON.", {
      reason: error instanceof Error ? error.message : String(error),
    });
  }
  if (!Array.isArray(parsed)) {
    throw invalidConfig("MONO_AGENT_WEBHOOK_ENDPOINTS_JSON must be an array.");
  }
  return parsed.map((entry, index) => normalizeEndpointConfig(entry, index, defaultMode));
}

function normalizeEndpointConfig(
  entry: unknown,
  index: number,
  defaultMode: WebhookInvocationMode,
): WebhookEndpointConfig {
  if (!isRecord(entry)) {
    throw invalidConfig("Webhook endpoint entries must be objects.", { index });
  }
  const rawPath = asOptionalString(entry.path);
  if (rawPath === undefined) {
    throw invalidConfig("Webhook endpoints require a path.", { index });
  }
  const path = normalizePath(rawPath);
  const mode = readEndpointMode(entry.mode, index, defaultMode);
  const prompt = asOptionalString(entry.prompt);
  const notify = asOptionalBoolean(entry.notify, "webhook.endpoints[].notify", { index });
  const notifyConversationId = asOptionalString(entry.notifyConversationId);
  const model = asOptionalString(entry.model);
  const effort = asOptionalString(entry.effort);
  const maxRunMs = asOptionalMaxRunMs(entry.maxRunMs, "webhook.endpoints[].maxRunMs", { index });
  const name = asOptionalString(entry.name) ?? deriveEndpointName(path);
  const enabled = typeof entry.enabled === "boolean" ? entry.enabled : true;
  return {
    name,
    path,
    mode,
    enabled,
    ...(prompt === undefined ? {} : { prompt }),
    ...(notify === undefined ? {} : { notify }),
    ...(notifyConversationId === undefined ? {} : { notifyConversationId }),
    ...(model === undefined ? {} : { model }),
    ...(effort === undefined ? {} : { effort }),
    ...(maxRunMs === undefined ? {} : { maxRunMs }),
  };
}

function readEndpointMode(value: unknown, index: number, defaultMode: WebhookInvocationMode): WebhookInvocationMode {
  const mode = asOptionalString(value);
  if (mode === undefined) {
    return defaultMode;
  }
  if (mode !== "sync" && mode !== "async") {
    throw invalidConfig("Webhook endpoint mode must be sync or async.", { index });
  }
  return mode;
}

/** Default an endpoint name to the last path segment (e.g. `/webhook/results` → `results`). */
function deriveEndpointName(path: string): string {
  const segments = path.split("/").filter((segment) => segment.length > 0);
  return segments[segments.length - 1] ?? "default";
}

/**
 * The `webhook` section's field registry: the single source of truth both the
 * JSON→env layering below and the app's config provenance view derive from.
 * Covers the single-endpoint fields (multi-endpoint `endpoints[]` and `dir`
 * are read straight from JSON / their own env forms).
 */
export const WEBHOOK_CONFIG_FIELDS: readonly JsonEnvFieldSpec[] = [
  { id: "webhook.enabled", env: "MONO_AGENT_WEBHOOK_ENABLED", kind: "boolean", fromJson: (s) => s.enabled },
  { id: "webhook.dir", env: "MONO_AGENT_WEBHOOK_DIR", fromJson: (s) => s.dir },
  { id: "webhook.host", env: "MONO_AGENT_WEBHOOK_HOST", fromJson: (s) => s.host },
  { id: "webhook.port", env: "MONO_AGENT_WEBHOOK_PORT", kind: "integer", fromJson: (s) => s.port },
  { id: "webhook.path", env: "MONO_AGENT_WEBHOOK_PATH", fromJson: (s) => s.path },
  { id: "webhook.prompt", env: "MONO_AGENT_WEBHOOK_PROMPT", fromJson: (s) => s.prompt },
  { id: "webhook.notify", env: "MONO_AGENT_WEBHOOK_NOTIFY", kind: "boolean", fromJson: (s) => s.notify },
  { id: "webhook.notifyConversationId", env: "MONO_AGENT_WEBHOOK_NOTIFY_CONVERSATION_ID", fromJson: (s) => s.notifyConversationId },
  { id: "webhook.model", env: "MONO_AGENT_WEBHOOK_MODEL", fromJson: (s) => s.model },
  { id: "webhook.effort", env: "MONO_AGENT_WEBHOOK_EFFORT", fromJson: (s) => s.effort },
  { id: "webhook.allowNonLoopback", env: "MONO_AGENT_WEBHOOK_ALLOW_NON_LOOPBACK", kind: "boolean", fromJson: (s) => s.allowNonLoopback },
  { id: "webhook.apiKey", env: "MONO_AGENT_WEBHOOK_API_KEY", secret: true, fromJson: (s) => s.apiKey },
  { id: "webhook.defaultMode", env: "MONO_AGENT_WEBHOOK_DEFAULT_MODE", fromJson: (s) => s.defaultMode },
  { id: "webhook.retentionMs", env: "MONO_AGENT_WEBHOOK_RETENTION_MS", kind: "integer", fromJson: (s) => s.retentionMs },
  { id: "webhook.maxStoredRequests", env: "MONO_AGENT_WEBHOOK_MAX_STORED_REQUESTS", kind: "integer", fromJson: (s) => s.maxStoredRequests },
  { id: "webhook.maxAttachmentBytes", env: "MONO_AGENT_WEBHOOK_MAX_ATTACHMENT_BYTES", kind: "integer", fromJson: (s) => s.maxAttachmentBytes },
  { id: "webhook.maxRunMs", env: "MONO_AGENT_WEBHOOK_MAX_RUN_MS", kind: "integer", fromJson: (s) => s.maxRunMs },
];

function layerWebhookJsonOntoEnv(
  json: SettingsJson,
  env: Record<string, string | undefined>,
): Record<string, string | undefined> {
  return layerJsonOntoEnv(env, fieldSpecMappings(readJsonSection(json, "webhook"), WEBHOOK_CONFIG_FIELDS));
}

/** Trim a JSON value to a non-empty string, treating non-strings as absent. */
function asOptionalString(value: unknown): string | undefined {
  return typeof value === "string" ? normalizeOptionalString(value) : undefined;
}

function asOptionalBoolean(
  value: unknown,
  field: string,
  details: Record<string, unknown>,
): boolean | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "boolean") {
    throw invalidConfig(`${field} must be a boolean.`, { ...details, value });
  }
  return value;
}

function asOptionalMaxRunMs(
  value: unknown,
  field: string,
  details: Record<string, unknown>,
): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_RUN_MS) {
    throw invalidConfig(`${field} must be an integer from 0 to ${String(MAX_RUN_MS)} milliseconds.`, {
      ...details,
      value,
    });
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
