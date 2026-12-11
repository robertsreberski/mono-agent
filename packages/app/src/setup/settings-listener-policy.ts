import { isIP } from "node:net";
import { isDeepStrictEqual as equal } from "node:util";
import { OPENAI_API_CONFIG_FIELDS, parseOpenAIApiListenerConfig, type OpenAIApiAdapterConfig } from "@mono-agent/channel-openai-api";
import { SETTINGS_V2_FIELDS, SETTINGS_V2_FIELD_IDS, type SettingsV2Effect, type SettingsV2Field, type SettingsV2Issue, type SettingsV2Listener, type SettingsV2ListenerEffect, type SettingsV2ListenerIntent, type SettingsV2ListenerProjection } from "@mono-agent/channel-operator";
import { DEFAULT_AGENT_ATTACHMENT_MAX_BYTES, isLoopbackHost, normalizeHostForBind, type SettingsJson } from "@mono-agent/contracts";
import { WEBHOOK_CONFIG_FIELDS, parseWebhookListenerConfig, type WebhookListenerConfig, type WebhookAdapterConfig } from "@mono-agent/trigger-webhook";
import { lookup } from "./agent-settings-registry.js";

const DEFAULT_WEBHOOK_MAX_RUN_MS = 1_200_000;

type Env = Record<string, string | undefined>;
export type ListenerConfig = OpenAIApiAdapterConfig | WebhookListenerConfig;
export type ListenerCredentialPending = SettingsV2ListenerProjection["pending"];
export const listenerGroups = ["webhook", "openai-api"] as const;
export const listenerSection = (group: SettingsV2Listener) => group === "webhook" ? "webhook" : "openaiApi";
export const listenerEnabledField = (group: SettingsV2Listener) => `${listenerSection(group)}.enabled` as const;
export const listenerEnvNames = new Map([...WEBHOOK_CONFIG_FIELDS, ...OPENAI_API_CONFIG_FIELDS]
  .filter(({ secret, id }) => !secret && Object.hasOwn(SETTINGS_V2_FIELDS, id)).map(({ id, env }) => [id, env]));
const keyName = (group: SettingsV2Listener) => group === "webhook" ? "MONO_AGENT_WEBHOOK_API_KEY" : "MONO_AGENT_OPENAI_API_KEY";
const parse = (group: SettingsV2Listener, json: SettingsJson, env: Env): ListenerConfig => group === "webhook"
  ? parseWebhookListenerConfig(json, env) : parseOpenAIApiListenerConfig(json, env);
const present = (value: unknown) => typeof value === "string" && Boolean(value.trim());
export const listenerSectionChanged = (group: SettingsV2Listener, old: SettingsJson, next: SettingsJson) => !equal(old[listenerSection(group)], next[listenerSection(group)]);
const numeric = (host: string) => isIP(normalizeHostForBind(host)) !== 0 && !host.includes("%");
const literalPath = (path: unknown) => typeof path === "string" && /^\/(?:[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*\/?)?$/u.test(path)
  && !path.split("/").some((part) => part === "." || part === "..");

/** Scope review data to authored nonsecret values, never URLs, error text or keys. */
export function listenerIntent(config: ListenerConfig): SettingsV2ListenerIntent | undefined {
  const { enabled, host, port, allowNonLoopback, apiKey } = config;
  if (host.length > 253 || !numeric(host) && !/^[a-z0-9][a-z0-9.-]*$/iu.test(host)) return undefined;
  const bind = { enabled, host, port, allowNonLoopback, bearerRequired: apiKey !== undefined };
  if ("basePath" in config) {
    if (!literalPath(config.basePath) || config.basePath.length > 1024 || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/u.test(config.modelId)) return undefined;
    return { ...bind, basePath: config.basePath, modelId: config.modelId };
  }
  return { ...bind, defaultMode: (config as WebhookAdapterConfig).listenerDefaultMode ?? config.defaultMode, retentionMs: config.retentionMs, maxStoredRequests: config.maxStoredRequests,
    maxRunMs: config.maxRunMs ?? DEFAULT_WEBHOOK_MAX_RUN_MS, maxAttachmentBytes: config.maxAttachmentBytes ?? DEFAULT_AGENT_ATTACHMENT_MAX_BYTES };
}

export function listenerProjection(group: SettingsV2Listener, json: SettingsJson, durable: Env | null, live: Env,
  reported?: { readonly loaded?: SettingsV2ListenerIntent; readonly inEffect: SettingsV2ListenerEffect },
  pending?: ListenerCredentialPending, shadowed?: (name: string) => boolean): SettingsV2ListenerProjection {
  let saved: SettingsV2ListenerIntent | undefined;
  try { if (durable !== null) saved = listenerIntent(parse(group, json, durable)); } catch { /* Invalid intent is not evidence of a bind. */ }
  const inline = present(lookup(json, `${listenerSection(group)}.apiKey`));
  const stored = present(durable?.[keyName(group)]);
  return { ...reported, inEffect: reported?.inEffect ?? { state: "unknown" }, ...(saved === undefined ? {} : { saved }),
    bearer: pending !== undefined ? "not-confirmed" : inline || stored && shadowed?.(keyName(group)) ? "set-elsewhere"
      : stored ? "stored" : present(live[keyName(group)]) ? "this-run-only" : durable === null ? "not-confirmed" : "not-set",
    durableBearer: durable !== null && (stored || inline) && pending === undefined,
    ...(pending === undefined ? {} : { pending }) };
}

export function listenerSettingsPolicy(old: SettingsJson, next: SettingsJson, durable: Env | null, live: Env,
  pending?: (group: SettingsV2Listener) => ListenerCredentialPending) {
  const effects: SettingsV2Effect[] = [], issues: SettingsV2Issue[] = [];
  let startupProofRequired = false;
  const retainedListenerEnvironment: Env = {};
  for (const group of listenerGroups) {
    if (!listenerSectionChanged(group, old, next)) continue;
    const prefix = listenerSection(group), enabled = listenerEnabledField(group);
    const field = <K extends "host" | "allowNonLoopback" | "port">(key: K) => `${prefix}.${key}` as const;
    const changed = SETTINGS_V2_FIELD_IDS.filter((id) => SETTINGS_V2_FIELDS[id][0] === group && !equal(lookup(old, id), lookup(next, id)));
    const issue = (code: SettingsV2Issue["code"], id: SettingsV2Field = changed[0] ?? enabled) => issues.push({ code, field: id });
    if (!equal(lookup(old, `${prefix}.apiKey`), lookup(next, `${prefix}.apiKey`))) { issue("credential-bound", enabled); continue; }
    if (!changed.length) continue;
    const env = durable ?? {};
    const locked = changed.filter((id) => { const name = listenerEnvNames.get(id)!; return present(env[name]) || present(live[name]); });
    if (locked.length) { for (const id of locked) issue("environment", id); continue; }
    if (durable === null) { issue("durable-env-unavailable"); continue; }
    let before: ListenerConfig | undefined, after: ListenerConfig;
    try { before = parse(group, old, env); } catch { /* Restore/enabling is still checked against the candidate. */ }
    try { after = parse(group, next, env); } catch (error) {
      issue("invalid-value", changed.find((id) => error instanceof Error && error.message.includes(listenerEnvNames.get(id)!)));
      continue;
    }
    if (changed.includes(field("host")) && after.host !== before?.host && !numeric(after.host)) issue("invalid-value", field("host"));
    if (changed.includes("openaiApi.basePath") && lookup(next, "openaiApi.basePath") !== undefined && !literalPath(lookup(next, "openaiApi.basePath"))) issue("invalid-value", "openaiApi.basePath");
    const remote = !isLoopbackHost(after.host);
    const liveBearer = present(live[keyName(group)]) ? live[keyName(group)] : undefined;
    const oldRemote = before?.enabled === true && !isLoopbackHost(before.host) && before.allowNonLoopback && (before.apiKey !== undefined || liveBearer !== undefined);
    const newRemote = after.enabled && remote;
    if (newRemote && !after.allowNonLoopback) issue("invalid-value", field("allowNonLoopback"));
    const hold = pending?.(group);
    // A changed active socket can expose the channel at a different address
    // or port. A non-bind edit may retain an already-running shell bearer;
    // never use that transient input to authorize an enable or wider bind.
    const socketChanged = before === undefined || normalizeHostForBind(before.host) !== normalizeHostForBind(after.host) || before.port !== after.port;
    const widening = newRemote && (!oldRemote || socketChanged) || remote && after.allowNonLoopback && changed.includes(field("allowNonLoopback"));
    if (widening) {
      startupProofRequired = true;
      if (hold !== undefined) issue(hold, field("allowNonLoopback"));
      else if (after.apiKey === undefined) issue("needs-bearer", field("allowNonLoopback"));
    } else if (after.enabled && !before?.enabled && hold !== undefined) issue(hold, enabled);
    if (!widening && newRemote && oldRemote && after.apiKey === undefined && liveBearer !== undefined) retainedListenerEnvironment[keyName(group)] = liveBearer;
    if (issues.some(({ field: id }) => id?.startsWith(`${prefix}.`))) continue;
    const emit = (code: SettingsV2Effect["code"], details: Omit<SettingsV2Effect, "code" | "channel">) => effects.push({ code, channel: group, ...details });
    if ((before?.enabled ?? false) !== after.enabled) emit("channel-activation", { before: before?.enabled ? "On" : "Off", after: after.enabled ? "On" : "Off" });
    const bind = { ...(numeric(after.host) ? { address: normalizeHostForBind(after.host) } : {}), port: after.port };
    if (oldRemote !== newRemote || newRemote && socketChanged) {
      emit("listener-exposure-changed", { ...bind, before: oldRemote ? "Other machines" : "Not exposed", after: newRemote ? "Other machines" : "Not exposed" });
    }
    const oldAuth = before?.enabled === true && (before.apiKey !== undefined || liveBearer !== undefined);
    const newAuth = after.apiKey !== undefined || !widening && liveBearer !== undefined;
    if (after.enabled && oldAuth !== newAuth) emit("listener-auth-changed", { ...bind, before: oldAuth ? "Required" : "Not enforced", after: newAuth ? "Required" : "Not enforced" });
    if (after.enabled && "retentionMs" in after) {
      const previous = before?.enabled && "retentionMs" in before ? before : undefined;
      const runLimit = { beforeMs: previous?.maxRunMs ?? DEFAULT_WEBHOOK_MAX_RUN_MS, afterMs: after.maxRunMs ?? DEFAULT_WEBHOOK_MAX_RUN_MS };
      if (runLimit.beforeMs !== runLimit.afterMs) emit("webhook-run-limit-changed", { runLimit });
      const oldBytes = previous?.maxAttachmentBytes ?? DEFAULT_AGENT_ATTACHMENT_MAX_BYTES;
      const bytes = after.maxAttachmentBytes ?? DEFAULT_AGENT_ATTACHMENT_MAX_BYTES;
      if (oldBytes !== bytes) emit("attachment-budget-changed", { mb: bytes / 1_000_000, before: `${oldBytes / 1_000_000} MB`, after: `${bytes / 1_000_000} MB` });
      const retention = { beforeMs: previous?.retentionMs ?? 300_000, afterMs: after.retentionMs,
        beforeCount: previous?.maxStoredRequests ?? 100, afterCount: after.maxStoredRequests };
      if (retention.beforeMs !== retention.afterMs || retention.beforeCount !== retention.afterCount) emit("channel-retention-changed", { retention });
    }
  }
  return { issues, effects, startupProofRequired, retainedListenerEnvironment };
}
