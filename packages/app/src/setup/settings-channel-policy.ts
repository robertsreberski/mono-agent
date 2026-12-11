import { isDeepStrictEqual as equal } from "node:util";
import { DEFAULT_ATTACHMENT_MAX_BYTES, parseTelegramAdapterStructure, TELEGRAM_CONFIG_FIELDS, TelegramAdapterConfigError } from "@mono-agent/channel-telegram";
import { parseSlackAdapterStructure, SLACK_CONFIG_FIELDS, SlackAdapterConfigError } from "@mono-agent/channel-slack";
import { SETTINGS_V2_FIELDS, SETTINGS_V2_FIELD_IDS, SETTINGS_V2_MAX_ROWS, parseSettingsV2Value, type SettingsV2Channel, type SettingsV2ChannelSetup, type SettingsV2Effect, type SettingsV2Field, type SettingsV2Issue, type SettingsV2Value } from "@mono-agent/channel-operator";
import { readBoolean, type SettingsJson } from "@mono-agent/contracts";
import { lookup, record } from "./agent-settings-registry.js";

type Env = Readonly<Record<string, string | undefined>>;
export const DEFAULT_TELEGRAM_POLL_WATCHDOG_MS = 120_000;
const settingsChannels = ["telegram", "slack"] as const;
export const channelEnvNames = new Map([
  ...[...TELEGRAM_CONFIG_FIELDS, ...SLACK_CONFIG_FIELDS].filter(({ secret }) => !secret).map(({ id, env }) => [id, env] as const),
  ["telegram.reactions", "MONO_AGENT_TELEGRAM_REACTIONS"],
]);
const channelKeys = (channel: SettingsV2Channel) => channel === "telegram"
  ? [["bot", "MONO_AGENT_TELEGRAM_BOT_TOKEN", "telegram.botToken"]] as const
  : [["bot", "MONO_AGENT_SLACK_BOT_TOKEN", "slack.botToken"], ["app", "MONO_AGENT_SLACK_APP_TOKEN", "slack.appToken"]] as const;
const audienceFields = {
  telegram: ["telegram.allowedChatIds", "telegram.allowAllChats"],
  slack: ["slack.allowedChannelIds", "slack.allowAllChannels"],
} as const;
const truth = (raw: string | undefined, otherwise: boolean) => readBoolean(raw, "channel setting", otherwise, () => new Error("Invalid channel setting"));
const textPresent = (value: unknown) => typeof value === "string" && Boolean(value.trim());
type Pending = "setup-unfinished" | "save-not-confirmed" | "credential-fence-unreadable";
/** Only offer no-config recovery when the saved activation and token inputs can be verified. */
export function channelEnvironmentRecovery(channel: SettingsV2Channel, json: SettingsJson, durable: Env) {
  const rawEnabled = durable[channelEnvNames.get(`${channel}.enabled`)!];
  if (!textPresent(rawEnabled)) return undefined;
  let enabled: boolean | undefined;
  try { enabled = truth(rawEnabled, false); } catch { /* Invalid authored activation still belongs to the environment. */ }
  const keys = channelKeys(channel);
  const confirmStoredTokens = enabled !== undefined && keys.every(([, name]) => textPresent(durable[name]));
  // In Slack a single saved token is evidence of a partial setup, not an empty one.
  const noDurableToken = keys.every(([, name, path]) => !textPresent(durable[name]) && !textPresent(lookup(json, path)));
  return { enabled, confirmStoredTokens, clearWithoutConfig: enabled === false || (enabled === true && noDurableToken) };
}
export function channelSetup(channel: SettingsV2Channel, json: SettingsJson, durable: Env | null, live: Env, pending?: Pending,
  shadowed?: (name: string) => boolean): SettingsV2ChannelSetup {
  const keys = channelKeys(channel);
  const inline = (path: string) => textPresent(lookup(json, path));
  const stored = (name: string) => textPresent(durable?.[name]);
  const states = keys.map(([, name, path]) => inline(path) || stored(name) && shadowed?.(name) ? "set-elsewhere" as const
    : stored(name) ? "stored" as const : textPresent(live[name]) ? "this-run-only" as const : "not-set" as const);
  // Ownership and durability are separate facts: a process-only shadow cannot enable the channel.
  const missing = keys.findIndex(([, name, path]) => !inline(path) && !stored(name));
  const [idsField, allField] = audienceFields[channel];
  const ids = durable?.[channelEnvNames.get(idsField)!]?.split(",") ?? lookup(json, idsField);
  let all = false;
  try { all = truth(durable?.[channelEnvNames.get(allField)!], lookup(json, allField) === true); } catch { /* Invalid authored policy cannot enable. */ }
  const activation: SettingsV2ChannelSetup["activation"] = pending !== undefined ? { code: pending, target: "credential-setup" }
    : durable === null ? { code: "durable-env-unavailable", target: "environment" }
    : missing !== -1 ? { code: channel === "telegram" ? "needs-token" : "needs-both-tokens", target: keys[missing]![0] }
    : !all && !(Array.isArray(ids) && ids.some(textPresent)) ? { code: "needs-audience", target: "audience" } : undefined;
  const recoverable = pending === "setup-unfinished" || pending === "save-not-confirmed";
  const recovery = recoverable && durable !== null ? channelEnvironmentRecovery(channel, json, durable) : undefined;
  return { bot: states[0]!, ...(channel === "slack" ? { app: states[1]! } : {}), ...(activation === undefined ? {} : { activation }),
    ...(recovery !== undefined ? { confirmStoredTokens: recovery.confirmStoredTokens, ...(recovery.clearWithoutConfig ? { clearWithoutConfig: true as const } : {}) }
      : recoverable && durable === null ? { confirmStoredTokens: false } : {}) };
}

export function channelEnvironmentValue(field: SettingsV2Field, raw: string): SettingsV2Value {
  const kind = SETTINGS_V2_FIELDS[field][2];
  try {
    const value = kind === "reactions" ? truth(raw, false) ? ["working", "done", "error"] : []
      : kind === "boolean" ? truth(raw, false)
      : kind === "chat-ids" || kind === "channel-ids" || kind === "tokens" ? raw.split(",").map((id) => id.trim()).filter(Boolean)
      : kind === "integer" || kind === "port" || kind === "positive" || kind === "bytes" || kind === "duration" || kind === "ip-family" ? Number(raw.trim()) : raw.trim();
    if (Array.isArray(value) && value.length > SETTINGS_V2_MAX_ROWS) return { state: "oversized", count: value.length };
    return parseSettingsV2Value(field, { state: "value", value });
  } catch { return { state: "invalid" }; }
}

/** Review applies exactly the adapter's nonsecret structure, even when disabled. */
export function channelSettingsPolicy(old: SettingsJson, next: SettingsJson, durable: Env | null, live: Env, pending?: (channel: SettingsV2Channel) => Pending | undefined) {
  const issues: SettingsV2Issue[] = [];
  const effects: SettingsV2Effect[] = [];
  for (const channel of settingsChannels) {
    if (equal(old[channel], next[channel])) continue;
    const [idsField, allField] = audienceFields[channel];
    const enabled = `${channel}.enabled` as const;
    const changed = SETTINGS_V2_FIELD_IDS.filter((id) => SETTINGS_V2_FIELDS[id][0] === channel && !equal(lookup(old, id), lookup(next, id)));
    const emit = (code: SettingsV2Effect["code"], details: Omit<SettingsV2Effect, "code" | "channel"> = {}) => effects.push({ code, channel, ...details });
    if (durable === null) {
      const field = changed.find((id) => channelEnvNames.has(id) || id === "telegram.topics" || id === "slack.shortcuts"
        || id === "slack.homeTab.buttons" || id === "slack.homeTab.enabled");
      if (field !== undefined) { issues.push({ code: "durable-env-unavailable", field }); continue; }
    }
    const effectiveEnv = durable ?? live;
    for (const field of changed) {
      const name = channelEnvNames.get(field);
      if (name && textPresent(effectiveEnv[name])) issues.push({ code: "environment", field });
    }
    for (const [, , path] of channelKeys(channel)) {
      if (!equal(lookup(old, path), lookup(next, path))) issues.push({ code: "credential-bound", field: enabled });
    }
    // Restoring an old endpoint must not silently retarget an existing Telegram key.
    if (channel === "telegram" && !equal(lookup(old, "telegram.apiRoot"), lookup(next, "telegram.apiRoot"))) issues.push({ code: "credential-bound", field: enabled });
    if (issues.some(({ field }) => field?.startsWith(`${channel}.`))) continue;
    const parse = channel === "telegram" ? parseTelegramAdapterStructure : parseSlackAdapterStructure;
    let candidate: ReturnType<typeof parse>;
    let prior: ReturnType<typeof parse> | undefined;
    try { prior = parse(old, { ...effectiveEnv }); } catch { /* A terminal-authored invalid value can be repaired. */ }
    try { candidate = parse(next, { ...effectiveEnv }); } catch (error) {
      // A pure opt-out must remain possible through a retained invalid row.
      if (changed.length === 1 && changed[0] === enabled && lookup(next, enabled) !== true) {
        if (lookup(old, enabled) === true) emit("channel-activation", { before: "On", after: "Off" });
        continue;
      }
      let field = changed[0] ?? enabled;
      let code: SettingsV2Issue["code"] = "invalid-value";
      if (error instanceof TelegramAdapterConfigError || error instanceof SlackAdapterConfigError) {
        if (error.message.includes("telegram.topics") && error.message.includes("chatId")) { field = "telegram.topics"; code = "topic-chat"; }
        else if (error.message.includes("threadReply requires ackText")) { field = error.message.includes("homeTab") ? "slack.homeTab.buttons" : "slack.shortcuts"; code = "thread-reply-needs-ack"; }
        else field = SETTINGS_V2_FIELD_IDS.find((id) => error.message.includes(id) || channelEnvNames.has(id) && error.message.includes(channelEnvNames.get(id)!)) ?? field;
      }
      issues.push({ code, field });
      continue;
    }
    const ids = "allowedChatIds" in candidate ? candidate.allowedChatIds : candidate.allowedChannelIds;
    const all = "allowAllChats" in candidate ? candidate.allowAllChats : candidate.allowAllChannels;
    const oldIds = prior === undefined ? [] : "allowedChatIds" in prior ? prior.allowedChatIds : prior.allowedChannelIds;
    const oldAll = prior !== undefined && ("allowAllChats" in prior ? prior.allowAllChats : prior.allowAllChannels);
    const audienceTouched = changed.includes(idsField) || changed.includes(allField);
    if (!all && !ids.length && audienceTouched) issues.push({ code: "needs-audience", field: idsField });
    if (candidate.enabled && durable !== null) {
      const setup = channelSetup(channel, next, durable, live, pending?.(channel));
      if (setup.activation !== undefined) issues.push({ code: setup.activation.code, field: setup.activation.code === "needs-audience" ? idsField : enabled });
    } else if (changed.includes(enabled) && pending?.(channel) !== undefined) {
      issues.push({ code: pending(channel)!, field: enabled });
    }
    if ((prior?.enabled ?? false) !== candidate.enabled) emit("channel-activation", {
      before: prior?.enabled ? "On" : "Off", after: candidate.enabled ? "On" : "Off", ...(ids.length > 0 ? { count: ids.length } : {}),
    });
    if (all && (!oldAll || candidate.enabled && !prior?.enabled)) emit("channel-allow-all", ids.length ? { count: ids.length } : {});
    const idPattern = channel === "telegram" ? /^-?[1-9]\d{0,15}$/u : /^[A-Za-z0-9]{1,64}$/u;
    const names = (arr: readonly string[]) => arr.filter((id) => idPattern.test(id)).slice(0, 3);
    const oldFirst = oldIds[0], first = ids[0];
    const normalized = (item: string) => channel === "slack" ? item.toLowerCase() : item;
    const orderedSet = (list: readonly string[]) => [...new Set(list.map(normalized))].sort();
    const membership = oldAll !== all || (!all && !equal(orderedSet(ids), orderedSet(oldIds)));
    const fallback = channel === "slack" && oldFirst?.toLowerCase() !== first?.toLowerCase();
    if ((membership && !all) || fallback) emit("channel-audience-changed", {
      ...(ids.length ? { count: ids.length, names: names(ids.filter((item) => !oldIds.some((previous) => normalized(previous) === normalized(item)))) } : {}),
      ...(fallback ? { label: "default channel", before: oldFirst && idPattern.test(oldFirst) ? oldFirst : "None", after: first && idPattern.test(first) ? first : "None" } : {}),
    });
    if ("allowedChatIds" in candidate) {
      const before = prior && "allowedChatIds" in prior ? prior : undefined;
      if (changed.includes("telegram.pollWatchdogMs")) {
        const beforeMs = before?.pollWatchdogMs ?? DEFAULT_TELEGRAM_POLL_WATCHDOG_MS;
        const afterMs = candidate.pollWatchdogMs ?? DEFAULT_TELEGRAM_POLL_WATCHDOG_MS;
        if (beforeMs !== afterMs) emit("telegram-poll-watchdog-changed", { pollWatchdog: { beforeMs, afterMs } });
      }
      if (changed.includes("telegram.groupMode") && candidate.groupMode !== (before?.groupMode ?? "any") || !equal(candidate.topics ?? [], before?.topics ?? [])) emit("group-trigger-changed");
      const oldCommands = new Map(before?.commands?.map((row) => [row.command, row]));
      const commands = (candidate.commands ?? []).filter((row) => oldCommands.get(row.command)?.prompt !== row.prompt || !oldCommands.has(row.command));
      if (commands.length) emit("interaction-starts-run", { count: commands.length, names: commands.slice(0, 3).map((row) => `/${row.command}`) });
      if (!equal(candidate.sendTools, before?.sendTools) || Boolean(candidate.projects?.enabled) !== Boolean(before?.projects?.enabled)) emit("send-scope");
      const sizes = (config: typeof before) => [config?.attachments?.maxBytes ?? DEFAULT_ATTACHMENT_MAX_BYTES, config?.attachments?.maxUploadBytes ?? DEFAULT_ATTACHMENT_MAX_BYTES];
      const limits = (config: typeof before) => sizes(config).map((bytes) => `${bytes / 1_000_000} MB`).join(" / ");
      if (!equal(sizes(candidate), sizes(before))) emit("attachment-budget-changed", { before: limits(before), after: limits(candidate) });
    } else {
      const before = prior && "allowedChannelIds" in prior ? prior : undefined;
      const actions = (config: typeof before) => [...(config?.shortcuts ?? []).map((action) => [action.callbackId, action] as const),
        ...(config?.homeTab.enabled ? config.homeTab.buttons.map((action) => [action.actionId, action] as const) : [])];
      const previous = new Map<string, unknown>(actions(before));
      const entries = actions(candidate).filter(([id, action]) => !equal(action, previous.get(id)));
      if (entries.length) emit("interaction-starts-run", { count: entries.length, names: [...new Set(entries.map(([id]) => id).filter((id) => /^[\w.-]{1,64}$/u.test(id)))].slice(0, 3) });
      for (const [field, rows] of [["slack.shortcuts", candidate.shortcuts], ["slack.homeTab.buttons", candidate.homeTab.buttons]] as const) {
        // Explicit new interaction destinations cannot point outside the reviewed audience.
        if ((changed.includes(field) || audienceTouched) && !all && rows.some(({ channelId }) => channelId !== undefined
          && !ids.some((id) => id.toLowerCase() === channelId.trim().toLowerCase()))) issues.push({ code: "invalid-value", field });
      }
      if (!equal(before?.threadContext, candidate.threadContext) && (changed.some((field) => field.startsWith("slack.threadContext."))) && (before?.threadContext.enabled || candidate.threadContext.enabled)) {
        emit("channel-context-changed", { before: before?.threadContext.enabled ? String(before.threadContext.maxMessages) : "Off", after: candidate.threadContext.enabled ? String(candidate.threadContext.maxMessages) : "Off" });
      }
    }
  }
  return { issues, effects };
}

export function channelSavedValue(id: SettingsV2Field, source: SettingsJson) {
  const value = lookup(source, id);
  if (id !== "telegram.reactions" || value === undefined) return value;
  const flags = ["working", "done", "error"];
  if (typeof value === "boolean") return value ? flags : [];
  const object = record(value);
  if (!object || Object.keys(object).some((key) => !flags.includes(key) || typeof object[key] !== "boolean")) return value;
  return flags.filter((flag) => object[flag] !== false);
}
