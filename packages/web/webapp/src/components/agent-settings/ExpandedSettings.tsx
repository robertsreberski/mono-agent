import { AddProvider, providerPreset } from "./AddProvider";
import { INLINE_SUBAGENT_UNGRANTABLE } from "../../../../../contracts/src/subagent-tools.js";
import { SUBAGENT_AGENT_DEFAULT, subagentChoiceLabel } from "@mono-agent/contracts/subagent-presentation";
import { Fragment, useId, useState, useLayoutEffect, useRef, type ComponentProps, type ReactNode } from "react";
import { SETTINGS_V2_FIELDS, SETTINGS_V2_EFFECTS, SETTINGS_V2_EFFECT_TEXT, SETTINGS_V2_MAX_ROWS, SETTINGS_V2_PROMPT_BYTES, isSettingsV2Listener, parseSettingsV2Edit, settingsV2Rows, settingsV2WebBackendLabel,
  type SettingsV2Capability, type SettingsV2Change, type SettingsV2Effect, type SettingsV2Field, type SettingsV2Issue, type SettingsV2Projection,
  type SettingsV2FolderStart, type SettingsV2CronProjection, type SettingsV2EndpointProjection, type SettingsV2EndpointRow, type SettingsV2CronRoute, type SettingsV2CronRow, type SettingsV2CronTarget, type SettingsV2ListenerProjection, type SettingsV2ModelRow, type SettingsV2ModelRowEdit, type SettingsV2Row, type SettingsV2RowEdit, type SettingsV2Sandbox, type SettingsV2Scalar, type SettingsV2Snapshot, type SettingsV2Unavailable, type SettingsV2Value,
} from "../../../../../channel-operator/src/agent-settings-v2.js";
import type { AgentSettingsEditor } from "./use-agent-settings-editor";
import { ModelName, RoutePicker, SelectWrap, activateBand, type SettingsCatalog } from "./AgentSettingsField";
import { canonicalRef, durations, durationDisplay, editorEffort, exactDuration, listenerLoopback, naturalUnit, parseDuration, type DurationUnit } from "./agent-settings-presentation";
import type { AgentSettingsEffort } from "@mono-agent/channel-operator/agent-settings";
import { Terminal } from "./CapabilityTree";
import { Icon } from "../Icon";

export const expandedTitles: Record<SettingsV2Capability, string> = {
  telegram: "Telegram", slack: "Slack", webhook: "Webhook", "openai-api": "OpenAI-compatible API", cron: "Scheduled jobs",
  subagents: "Subagents", "subagent-instances": "Persistent subagents", peers: "Peers", "tool-policy": "Built-in tools",
  "files-history": "Files and history", mcp: "MCP servers", "computer-use": "Desktop control", sandbox: "Sandbox",
  "web-search": "Web search", "web-fetch": "Web fetch", "provider-definitions": "Provider definitions",
  "profile-defaults": "Shared profile settings", "background-jobs": "Background work",
};
export const expandedNodes: Record<SettingsV2Capability, string> = {
  telegram: "telegram", slack: "slack", webhook: "webhook", "openai-api": "openai-api", cron: "cron",
  subagents: "subagents", "subagent-instances": "persistent-subagents", peers: "peers", "tool-policy": "built-in-tools",
  "files-history": "files-history", mcp: "mcp", "computer-use": "desktop-control", sandbox: "sandbox",
  "web-search": "web-search", "web-fetch": "web-fetch", "provider-definitions": "provider-definitions",
  "profile-defaults": "subagents", "background-jobs": "shell-jobs",
};
export const expandedLabels: Record<SettingsV2Field, string> = {
  "subagents.enabled": "Delegation", "subagents.definitions": "Profiles", "subagents.models": "Approved models",
  "subagents.maxConcurrent": "Subagents at once per reply", "subagents.maxPerTurn": "Starts per reply", "subagents.timeoutMs": "Time per run",
  "subagents.commandTimeoutMs": "Command time", "subagents.maxTurns": "Model turns per run", "subagents.providerRetryBudgetMs": "Provider retry budget",
  "subagents.inline.enabled": "Inline subagents", "subagents.inline.allowedTools": "Inline tool ceiling", "subagents.instances.enabled": "Persistent subagents",
  "subagents.instances.maxPerConversation": "Persistent per conversation", "subagents.instances.idleTtlMs": "Persistent kept while idle", "subagents.instances.maxTurns": "Turns per persistent subagent",
  "subagents.definitions.defaults.model": "Shared model", "subagents.definitions.defaults.effort": "Shared effort",
  "subagents.definitions.defaults.allowedTools": "Shared tools", "subagents.definitions.defaults.disallowedTools": "Shared blocked tools",
  "subagents.definitions.defaults.mcpServers": "Shared MCP servers", "processJobs.enabled": "Background work",
  "processJobs.maxActivePerConversation": "Background work per conversation", "processJobs.maxConcurrent": "Background work across the agent",
  peers: "Peers", "tools.allowedTools": "Allowed tools", "tools.disallowedTools": "Always blocked",
  "tools.filesystem.readableRoots": "File tools can read", "tools.filesystem.writableRoots": "File tools can write",
  "tools.conversationSearch.datedSnippets": "Dated snippets", "tools.conversationRead.enabled": "Read other conversations",
  "tools.mcpConfigPath": "MCP configuration file", "tools.mcpRequestContextServers": "Request context", "tools.continuationServers": "Continuation reporting",
  "tools.mcpCallTimeoutMs": "Call timeout", "tools.mcpCallMaxTotalTimeoutMs": "Total call timeout",
  "tools.computerUse.backend": "Desktop driver", "tools.computerUse.command": "Driver executable", "sandbox.mode": "Protection", "sandbox.network.mode": "Network",
  "sandbox.network.allowlist": "Listed hosts", "sandbox.readableRoots": "Commands can read", "sandbox.writableRoots": "Commands can write", "sandbox.denyWrite": "Never write",
  "sandbox.fallback": "If the sandbox can’t start",
  "tools.web.search.backend": "Backends", "tools.web.search.searxng.endpoint": "SearXNG address",
  "tools.web.search.ollama.baseUrl": "Ollama address", "tools.web.search.ollama.trustPublicUrl": "Trust public Ollama",
  "tools.web.search.codex.model": "Codex search model", "tools.web.search.maxRequestsPerRun": "Requests per run",
  "tools.web.coordination": "Shared limits", "tools.web.fetch.provider": "Providers", "tools.web.fetch.render": "Render pages",
  "tools.web.fetch.browserCommand": "Browser command", providers: "Providers", "providers.piNative.transport": "Transport",
  "providers.piNative.cacheRetention": "Cache retention", "providers.piNative.promptCacheDiagnostics": "Cache diagnostics",
  "providers.piNative.piMaxRetries": "Request retries", "providers.piNative.maxRetryDelayMs": "Maximum retry delay",
  "providers.piNative.requestRetryBudgetMs": "Request retry budget",
  "telegram.enabled": "Telegram",
  "telegram.allowedChatIds": "Allowed chats",
  "telegram.allowAllChats": "Chat audience",
  "telegram.groupMode": "In groups, answer",
  "telegram.stripMentionText": "Mention text",
  "telegram.topics": "Topics",
  "telegram.commands": "Commands",
  "telegram.reactions": "Reactions",
  "telegram.quietHours.start": "Quiet hours start",
  "telegram.quietHours.end": "Quiet hours end",
  "telegram.quietHours.timezone": "Time zone",
  "telegram.sendTools.scope": "Send files · conversation",
  "telegram.sendTools.pathScope": "Send files · file source",
  "telegram.projects.enabled": "Topics as projects",
  "telegram.attachments.maxBytes": "Largest download",
  "telegram.attachments.downloadTimeoutMs": "Download timeout",
  "telegram.attachments.maxUploadBytes": "Largest upload",
  "telegram.transport.ipFamily": "Network",
  "telegram.pollWatchdogMs": "Polling watchdog",
  "slack.enabled": "Slack",
  "slack.allowedChannelIds": "Allowed channels",
  "slack.allowAllChannels": "Channel audience",
  "slack.botUserIds": "Bot user IDs",
  "slack.mentionTextAliases": "Mention aliases",
  "slack.stripMentionText": "Mention text",
  "slack.unfurlLinks": "Unfurl links",
  "slack.unfurlMedia": "Unfurl media",
  "slack.resolveUserNames": "Resolve user names",
  "slack.resolveChannelNames": "Resolve channel names",
  "slack.threadContext.enabled": "Thread context",
  "slack.threadContext.maxMessages": "Messages",
  "slack.threadContext.requestLimit": "Requests",
  "slack.threadContext.timeoutMs": "Timeout",
  "slack.threadContext.includeBotMessages": "Include bot messages",
  "slack.shortcuts": "Shortcuts",
  "slack.homeTab.enabled": "Home tab",
  "slack.homeTab.headerText": "Header text",
  "slack.homeTab.buttons": "Home buttons",
  "slack.heartbeatIntervalMs": "Heartbeat every",
  "slack.heartbeatTimeoutMs": "Heartbeat timeout",
  "slack.reconnectInitialBackoffMs": "First reconnect wait",
  "slack.reconnectMaxBackoffMs": "Longest reconnect wait",
  "slack.reconnectStabilityMs": "Reconnect stability",
  "slack.reconnectStartupGraceMs": "Reconnect startup grace",
  "slack.drainDeadlineMs": "Shutdown deadline",
  "webhook.enabled": "Webhook", "webhook.host": "Address", "webhook.port": "Port", "webhook.allowNonLoopback": "Other machines",
  "webhook.defaultMode": "Answer", "webhook.retentionMs": "Keep request statuses", "webhook.maxStoredRequests": "Stored requests",
  "webhook.maxRunMs": "Longest run", "webhook.maxAttachmentBytes": "Largest attachment",
  "openaiApi.enabled": "API listener", "openaiApi.host": "Address", "openaiApi.port": "Port", "openaiApi.allowNonLoopback": "Other machines",
  "openaiApi.basePath": "Path", "openaiApi.modelId": "Model name shown", "cron.jobs": "Jobs", "webhook.endpoints": "Endpoints", "cron.dir": "Jobs folder", "webhook.dir": "Endpoints folder",
};
const inlineUngrantable = (name: string) => INLINE_SUBAGENT_UNGRANTABLE.some((denied) => denied.toLowerCase() === name.toLowerCase());
const choices: Readonly<Record<string, string>> = { native: "Native sandbox", off: "Off", none: "No network", localhost: "This machine only",
  allowlist: "Listed hosts", all: "Any host", "fail-closed": "Stop the command", "unsafe-host-process": "Run on the host, unprotected", "cua-driver": "CuaDriver", never: "Never", auto: "Automatic", process: "Per agent process", host: "Shared across the host",
  sync: "While the caller waits", async: "Later",
  any: "Every message", mention: "Mentions and replies", listen: "Mentions, replies and context", inherit: "Same as the group",
  "producing-conversation": "Only to the conversation that asked", "run-output": "Only files the run produced",
  ollama: "Ollama", lmstudio: "LM Studio", openai_compat: "OpenAI-compatible", "@all": "All approved models, now and later",
  [SUBAGENT_AGENT_DEFAULT]: subagentChoiceLabel(SUBAGENT_AGENT_DEFAULT) };
export const reasons: Record<SettingsV2Unavailable["code"], string> = {
  "platform-unsupported": "Background work isn’t available on Windows.",
  "path-platform-unsupported": "Path editing isn’t available on Windows. The console can’t verify path ownership on this host.",
  "protection-off": "Kept, but not applied while Protection is Off.", "desktop-unavailable": "Not available on this host. CuaDriver needs macOS or Windows.",
  "needs-bujo": "Needs BuJo memory.",
  "needs-agent-tools": "Needs the Agent and AgentManage tools. Allow both before starting persistent subagents.",
  "needs-mcp-file": "Attach a trusted MCP configuration file first, then restart to load its servers.",
  "mcp-unavailable": "The running agent has not reported this file’s server inventory. Other settings can still be saved.",
  "credential-bound": "Locked while a key is bound. Detach it in the owner terminal and restart before changing the address.",
  "opaque-value": "This saved value can’t be safely represented here. Edit it in the agent folder.",
  "collection-too-large": "This saved list exceeds the editor’s limit. It stays intact; edit it in the agent folder.",
  "environment": "Set by the environment.",
  "needs-token": "Needs a bot token. Store it here before turning Telegram on.",
  "needs-both-tokens": "Needs both tokens. Store a bot token and an app token before turning Slack on.",
  "needs-audience": "Choose who can talk to the agent. An empty list lets no one in; it never means everyone.",
  "setup-unfinished": "Token setup is unfinished. Check the stored tokens before continuing.",
  "credential-fence-unreadable": "Token setup can’t be verified. Use the owner terminal to identify the file that needs repair.",
  "durable-env-unavailable": "The saved environment could not be verified. Check the selected dotenv in the owner terminal.",
  "save-not-confirmed": "Token save not confirmed. Don’t enter the token again yet. Nothing restarts until this is settled.",
  "cron-legacy": "This job comes from the older single-job settings. Move it into the job list in the agent folder before adding jobs here.",
  "endpoint-legacy": "This endpoint comes from the older single-endpoint settings. Move it into the endpoint list in the agent folder before adding endpoints here.",
};
const rowLabels: Record<string, string> = {
  name: "Name", alias: "Alias", model: "Model", description: "Description", promptPath: "Prompt file", effort: "Effort",
  allowedTools: "Allowed tools", disallowedTools: "Blocked tools", mcpServers: "MCP servers", maxTurns: "Turn limit",
  chatId: "Chat ID", topicId: "Topic number", groupMode: "In this topic, answer", command: "Command", callbackId: "Callback ID",
  actionId: "Action ID", label: "Label", channelId: "Posts to", ackText: "First reply", threadReply: "Reply in thread", prompt: "Prompt",
  timeoutMs: "Timeout", context1M: "Context", sourceId: "Agent", modelChoices: "Models", defaultModel: "Default model", shareWithAntigravity: "Antigravity included", antigravityMode: "Antigravity mode",
  id: "Job", enabled: "Scheduled", expression: "Schedule", timezone: "Time zone", conversationId: "Conversation", maxRunMs: "Longest run",
  notify: "Send the result", notifyConversationId: "Send the result to", notifyFailureCooldownHours: "Failure notices",
};
const bytes = (value: string) => new TextEncoder().encode(value).length;
function textDraft(input: HTMLInputElement): string | number | undefined {
  if (!input.value) return undefined;
  if (input.type !== "number") return bytes(input.value) <= 512 ? input.value : undefined;
  return Number.isSafeInteger(input.valueAsNumber) && input.valueAsNumber >= 0 ? input.valueAsNumber : undefined;
}
/* B1a control metrics: one drawn height, a 44px coarse band, 16px touch type. */
export const Select = ({ className, ...props }: ComponentProps<"select">) => <SelectWrap><select {...props} className={`cap-drawn cap-select${className ? ` ${className}` : ""}`} /></SelectWrap>;
export const Text = ({ className, ...props }: ComponentProps<"input">) => <label className={`cap-tap${props.type === "number" ? "" : " cap-text-wrap"}`} onClick={activateBand}>
  <input {...props} className={`cap-drawn cap-input${props.type === "number" ? " is-number" : ""}${className ? ` ${className}` : ""}`} /></label>;
export const More = ({ title, count, children, summaryId }: { readonly summaryId?: string; readonly title: string; readonly count: string; readonly children: ReactNode }) => <details className="cap-manual cap-editor-more cap-v2-advanced">
  <summary id={summaryId}><Icon name="chevron" size={12} className="cap-tree-chevron" />{title} <small>{count}</small></summary>{children}</details>;
const Reason = ({ text }: { readonly text: string }) => { const cut = text.indexOf(". "); return cut < 0 ? <strong>{text}</strong> : <><strong>{text.slice(0, cut + 1)}</strong>{" "}{text.slice(cut + 2)}</>; };
function ChannelTokenTerminalRepair({ channel, environment }: { readonly channel: "telegram" | "slack"; readonly environment: string }) {
  const prefix = channel === "slack" ? "MONO_AGENT_SLACK" : "MONO_AGENT_TELEGRAM";
  return <>In the owner terminal, set <code>{environment}=false</code> in the selected dotenv to leave the channel off. To keep it on, set <code>{environment}=true</code> and store the intended <code>{prefix}_BOT_TOKEN</code>{channel === "slack" && <> and <code>{prefix}_APP_TOKEN</code></>}. Check again after editing.</>;
}
export function ChannelTokenStartWarning({ channel, environment, canClear }: { readonly channel: "telegram" | "slack"; readonly environment: string; readonly canClear: boolean }) {
  const tokens = channel === "slack" ? "both tokens" : "a bot token";
  return <><strong>{expandedTitles[channel]} stays On without {tokens}. The next start will fail.</strong>{" "}
    {canClear ? <>After clearing the hold, store {channel === "slack" ? "both tokens" : "the bot token"} in Capabilities, or set <code>{environment}=false</code> in the selected dotenv before restarting.</>
      : <ChannelTokenTerminalRepair channel={channel} environment={environment} />}</>;
}
function ChannelTerminalRow({ id, label, children }: { readonly id?: string; readonly label: string; readonly children: ReactNode }) {
  return <div id={id} className="cap-v2-cell cap-channel-terminal"><strong>{label}</strong><p className="settings-row-note">{children}</p><Terminal /></div>;
}
export function Checkbox({ id, value, disabled, describe, defaultOn = false, set, action, accessibleName }: { readonly id: string; readonly value?: unknown; readonly disabled: boolean;
  readonly describe?: string; readonly defaultOn?: boolean; readonly action?: string | undefined; readonly accessibleName?: string; readonly set: (value: boolean) => void }) {
  const ref = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => { if (ref.current) ref.current.indeterminate = value === undefined; }, [value]);
  return <label className="cap-tap cap-checkbox" htmlFor={id}>
    <input id={id} ref={ref} type="checkbox" aria-label={accessibleName} aria-describedby={describe} aria-checked={value === undefined ? "mixed" : value === true}
      checked={value === true} disabled={disabled} onChange={() => set(value !== true)} />
    <span>{action ?? (value === undefined ? `Default · ${defaultOn ? "On" : "Off"}` : value ? "On" : "Off")}</span>
  </label>;
}
export function Duration({ id, label, value, defaultMs, disabled, describe, set }: { readonly id: string; readonly label: string; readonly value?: unknown;
  readonly defaultMs?: number; readonly disabled: boolean; readonly describe?: string; readonly set: (value: number | undefined) => void }) {
  const [preferred, choose] = useState<DurationUnit>();
  const [typing, type] = useState<string>();
  const ms = typeof value === "number" && Number.isSafeInteger(value) ? value : undefined;
  const sample = ms ?? defaultMs;
  const formatted = sample === undefined ? undefined : exactDuration(sample, preferred ?? naturalUnit(sample));
  const unit = formatted?.unit ?? preferred ?? "seconds";
  return <div className="cap-duration">
    <Text id={id} aria-describedby={describe} inputMode="decimal" maxLength={23} disabled={disabled}
      value={typing ?? (ms === undefined ? "" : formatted?.text ?? "")} placeholder={ms === undefined ? formatted?.text ?? "Default" : undefined}
      onBlur={() => type(undefined)} onChange={(event) => {
        const raw = event.currentTarget.value;
        if (raw === "") { type(undefined); set(undefined); return; }
        const parsed = parseDuration(raw.replace(/\.$/u, ""), unit);
        if (parsed !== undefined) { choose(unit); type(raw); set(parsed); }
      }} />
    <Select aria-label={`${label} unit`} value={unit} disabled={disabled} onChange={(event) => { type(undefined); choose(event.currentTarget.value as DurationUnit); }}>
      {Object.keys(durations).map((u) => <option key={u}>{u}</option>)}
    </Select>
  </div>;
}
function Megabytes({ attrs, value, set, placeholder = "Default" }: { readonly attrs: ComponentProps<"input">; readonly value?: unknown; readonly placeholder?: string; readonly set: (value: number | undefined) => void }) {
  const [typing, type] = useState<string>();
  const rendered = typeof value === "number" ? (value / 1_000_000).toFixed(6).replace(/\.?0+$/u, "") : "";
  return <div className="cap-duration"><Text {...attrs} inputMode="decimal" maxLength={16} placeholder={placeholder} value={typing ?? rendered} onBlur={() => type(undefined)} onChange={(event) => {
    const raw = event.currentTarget.value;
    if (raw === "") { type(undefined); set(undefined); return; }
    if (!/^\d+(?:\.\d{0,6})?$/u.test(raw)) return;
    type(raw);
    const [mb, fraction = ""] = raw.split(".");
    const bytes = Number(mb) * 1_000_000 + Number(fraction.padEnd(6, "0"));
    if (Number.isSafeInteger(bytes) && bytes > 0) set(bytes);
  }} /><span>MB</span></div>;
}
const defaultLabels: Partial<Record<SettingsV2Field, string>> = { "webhook.defaultMode": "While the caller waits", "webhook.maxStoredRequests": "100", "openaiApi.basePath": "/v1", "openaiApi.modelId": "agent", "subagents.maxConcurrent": "5", "subagents.maxPerTurn": "20", "subagents.maxTurns": "100",
  "sandbox.network.mode": "No network", "sandbox.fallback": "Stop the command", "tools.computerUse.backend": "Off", "tools.web.coordination": "Per agent process", "tools.web.fetch.render": "Never",
  "tools.web.fetch.browserCommand": "agent-browser", "tools.web.search.maxRequestsPerRun": "4", "tools.web.search.codex.model": "gpt-5.6-luna",
  "tools.web.search.ollama.baseUrl": "http://127.0.0.1:11434", "providers.piNative.cacheRetention": "Long" };
const runLimitDisplay = (ms: number) => ms === 0 ? "No limit" : durationDisplay(ms);
const pollWatchdogDisplay = (ms: number) => ms === 0 ? "Off" : durationDisplay(ms);
const defaultPollWatchdogMs = 120_000;
const durationDefaults: Partial<Record<SettingsV2Field, number>> = { "telegram.pollWatchdogMs": defaultPollWatchdogMs, "webhook.retentionMs": 300_000, "webhook.maxRunMs": 1_200_000, "subagents.timeoutMs": 14_400_000, "subagents.instances.idleTtlMs": 86_400_000, "subagents.commandTimeoutMs": 1_800_000,
  "tools.mcpCallTimeoutMs": 120_000, "tools.mcpCallMaxTotalTimeoutMs": 2_700_000 };
export function Tokens({ value, set, options, noun, disabled, describe, ineffective, accepts }: { readonly value: readonly string[]; readonly set: (value: readonly string[]) => void;
  readonly options?: readonly string[]; readonly accepts?: (name: string) => boolean; readonly ineffective?: (name: string) => boolean; readonly noun: string; readonly disabled: boolean; readonly describe?: string }) {
  const [entry, setEntry] = useState("");
  const [announcement, announce] = useState("");
  const id = useId();
  const add = (name: string) => {
    if (!name || accepts?.(name) === false || bytes(name) > 512 || value.includes(name) || value.length >= SETTINGS_V2_MAX_ROWS) return;
    set([...value, name]); setEntry(""); announce(`${name} added. ${value.length + 1} entries.`);
  };
  const remaining = options?.filter((name) => !value.includes(name));
  const remove = (name: string, index: number) => {
    set(value.filter((_, n) => n !== index)); announce(`${name} removed.`);
    requestAnimationFrame(() => (document.getElementById(`${id}-${index}`) ?? document.getElementById(id))?.focus());
  };
  return <div className="cap-tokens" aria-describedby={describe}>
    {value.map((name, index) => {
      const unavailable = ineffective?.(name) === true;
      const unknown = !unavailable && options !== undefined && !options.includes(name);
      return <span className={`cap-token${unknown || unavailable ? " is-retained" : ""}`} key={`${name}:${index}`}>{options === undefined || unknown || unavailable ? <code>{name}</code> : <span>{name}</span>}{unavailable ? <small>configured, ineffective</small> : unknown && <small>not recognized</small>}
        <button id={`${id}-${index}`} type="button" className="cap-token-remove" disabled={disabled} aria-label={`Remove ${name}${unavailable ? ", configured but ineffective" : unknown ? ", not recognized" : ""}`} onClick={() => remove(name, index)}><Icon name="close" size={11} strokeWidth={2} /></button></span>;
    })}
    {remaining !== undefined ? <Select id={id} className="is-add" aria-label={`Add a ${noun}`} value="" disabled={disabled || value.length >= SETTINGS_V2_MAX_ROWS || !remaining.length} onChange={(event) => add(event.currentTarget.value)}>
      <option value="">Add a {noun}…</option>{remaining.map((name) => <option key={name}>{name}</option>)}
    </Select> : <div className="cap-token-entry"><Text id={id} aria-label={`Add a ${noun}`} placeholder={`Add a ${noun}`} value={entry} maxLength={512}
      disabled={disabled || value.length >= SETTINGS_V2_MAX_ROWS} onChange={(event) => { if (bytes(event.currentTarget.value) <= 512) setEntry(event.currentTarget.value); }} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); add(entry.trim()); } }} />
      <button type="button" className="settings-button cap-drawn" disabled={disabled || !entry.trim() || accepts?.(entry.trim()) === false || value.includes(entry.trim()) || value.length >= SETTINGS_V2_MAX_ROWS} onClick={() => { add(entry.trim()); document.getElementById(id)?.focus(); }}>Add</button></div>}
    {options !== undefined && value.some((name) => !ineffective?.(name) && !options.includes(name)) && <p className="settings-row-note">Unrecognized entries stay as written until you remove them.</p>}
    <span className="sr-only" role="status">{announcement}</span>
  </div>;
}
const strings = (raw: unknown): readonly string[] => Array.isArray(raw) ? raw.filter((v): v is string => typeof v === "string") : [];
const collection = (raw: SettingsV2Value): readonly SettingsV2Row[] => raw.state === "value" && Array.isArray(raw.value) ? raw.value as readonly SettingsV2Row[] : [];
const scalar = (raw: SettingsV2Value): SettingsV2Scalar | undefined => raw.state === "value" ? raw.value as SettingsV2Scalar : undefined;

function Rows({ field, snapshot, editor, catalog, label, disabled, describe, topicChats, slackChannels }: { readonly topicChats?: readonly string[] | undefined; readonly slackChannels?: readonly string[] | undefined; readonly label: string; readonly field: SettingsV2Projection; readonly snapshot: SettingsV2Snapshot;
  readonly editor: AgentSettingsEditor; readonly catalog: SettingsCatalog; readonly disabled: boolean; readonly describe?: string }) {
  const id = useId();
  const [opened, setOpened] = useState<string>();
  const [announcement, announce] = useState("");
  const [promptMode, setPromptMode] = useState<Readonly<Record<string, "prompt" | "promptPath">>>({});
  const type = SETTINGS_V2_FIELDS[field.id][2];
  if (!settingsV2Rows(type)) return null;
  const profile = field.id === "subagents.definitions";
  const peers = field.id === "peers";
  const channelRow = field.id === "telegram.topics" ? { singular: "topic", key: "topicId", note: "A topic can answer differently from its group. It never lets a chat in." }
    : field.id === "telegram.commands" ? { singular: "command", key: "command", note: "Shown in Telegram's menu in this order." }
    : field.id === "slack.shortcuts" ? { singular: "shortcut", key: "callbackId", note: "Each one starts work from Slack’s shortcut menu." }
    : field.id === "slack.homeTab.buttons" ? { singular: "button", key: "actionId", note: "Shown in this order." } : undefined;
  const flatTopic = channelRow?.key === "topicId";
  const expandable = profile || channelRow !== undefined && !flatTopic;
  const singular = channelRow?.singular ?? (profile ? "profile" : peers ? "peer" : "approved model");
  const stored = collection(field.saved);
  const originals = new Map(stored.map((row) => [row.handle, row.cells]));
  const draft = editor.expanded[field.id];
  const rows: readonly SettingsV2RowEdit[] = draft?.kind === "rows" ? draft.rows : draft?.kind === "unset" ? [] : stored.map(({ handle }) => ({ handle, cells: {} }));
  const renderCells = (row: SettingsV2RowEdit) => {
    const result = { ...originals.get(row.handle ?? ""), ...row.cells };
    if (row.cells.prompt !== undefined && row.cells.promptPath === undefined) delete result.promptPath;
    if (row.cells.promptPath !== undefined && row.cells.prompt === undefined) delete result.prompt;
    return result;
  };
  const persist = (next: readonly SettingsV2RowEdit[]) => editor.changeExpanded(field.id,
    next.length === stored.length && next.every((row, i) => row.handle === stored[i]?.handle && !Object.keys(row.cells).length)
      ? undefined : { field: field.id, kind: "rows", rows: next });
  const rowKey = (row: SettingsV2RowEdit, index: number) => row.handle ?? `new-${index}`;
  const focus = (key: string, slot: string) => requestAnimationFrame(() => document.getElementById(`${id}-${key}-${slot}`)?.focus());
  const handleCell = (index: number, name: string, value: SettingsV2Scalar | null) => {
    const row = rows[index]!;
    const payload = { ...row.cells };
    const old = originals.get(row.handle ?? "")?.[name];
    if (JSON.stringify(value) === JSON.stringify(old ?? null)) delete payload[name];
    else payload[name] = value;
    if (name === "prompt" && value !== null) delete payload.promptPath;
    if (name === "promptPath" && value !== null) delete payload.prompt;
    persist(rows.map((item, i) => i === index ? { ...row, cells: payload } : item));
  };
  const List = type.ordered ? "ol" : "ul";
  const cancelled = stored.filter((row) => !rows.some(({ handle }) => row.handle === handle));
  return <section className={`cap-list${flatTopic ? " cap-topic-list" : ""}`} aria-label={expandedLabels[field.id]} aria-describedby={describe}>
    {!peers && <header><strong>{expandedLabels[field.id]} <small>{rows.length}</small></strong><span className="settings-row-note">{channelRow?.note ?? (profile ? `Named subagents ${label} can start.` : `Shown in this order when ${label} delegates.`)}</span></header>}
    <List>
      {rows.map((row, index) => {
        const key = rowKey(row, index);
        const cells = renderCells(row);
        const alias = cells.alias ?? cells.name;
        const model = typeof cells.model === "string" ? cells.model : "Same as agent";
        const channelName = channelRow && (cells.label ?? cells[channelRow.key]);
        const name = channelRow ? (channelName == null ? `New ${singular}` : `${flatTopic ? "Topic " : channelRow.key === "command" && !String(channelName).startsWith("/") ? "/" : ""}${String(channelName)}`) : typeof alias === "string" && alias ? alias : profile ? "New profile" : peers ? "New peer" : row.handle === undefined ? "New approved model" : model;
        const open = opened === key;
        const saved = row.handle !== undefined;
        const offline = peers && saved && typeof cells.sourceId === "string" && !snapshot.peers.includes(cells.sourceId);
        const cell = (name: string, keyType: string | readonly string[]) => {
          const item = cells[name];
          const savedPrompt = name === "prompt" ? originals.get(row.handle ?? "")?.prompt : undefined;
          const controlId = `${id}-${key}-${name}`;
          const immutable = saved && (name !== "topicId" && name === channelRow?.key || name === "alias" || (name === "name" && originals.get(row.handle ?? "")?.name !== undefined));
          let control: ReactNode;
          if (immutable) control = <div className="cap-fixed-cell"><code>{name === "command" ? "/" : ""}{String(item)}</code><p className="settings-row-note">Fixed after the first save.</p></div>;
          else if (name === "channelId" && slackChannels !== undefined) control = <><Select id={controlId} className="cap-channel-id" disabled={disabled} value={typeof item === "string" ? item : ""}
            onChange={(event) => handleCell(index, name, event.currentTarget.value || null)}>
            <option value="">Where it was started</option>{typeof item === "string" && !slackChannels.includes(item) && <option value={item}>{item} · not listed</option>}
            {slackChannels.map((channel) => <option value={channel} key={channel}>{channel}</option>)}
          </Select><p className="settings-row-note">Outside a channel it uses the default channel above.</p></>;
          else if (name === "chatId" && topicChats !== undefined) control = <Select id={controlId} disabled={disabled} value={typeof item === "string" ? item : ""}
            onChange={(event) => handleCell(index, name, event.currentTarget.value || null)}>
            <option value="">Choose a listed chat</option>
            {typeof item === "string" && !topicChats.includes(item) && <option value={item}>{item} · not listed</option>}
            {topicChats.map((chat) => <option value={chat} key={chat}>{chat}</option>)}
          </Select>;
          else if (name === "threadReply") control = <Checkbox id={controlId} value={item ?? undefined} disabled={disabled} set={(v) => handleCell(index, name, v)} />;
          else if (name === "prompt") control = <><textarea className="settings-textarea" id={controlId} rows={3} disabled={disabled} value={typeof item === "string" ? item : ""} maxLength={SETTINGS_V2_PROMPT_BYTES}
            placeholder={typeof item === "object" && item !== null ? "Saved prompt is hidden. Enter text to replace it." : "Write the instructions"}
            onChange={(event) => { if (bytes(event.currentTarget.value) <= SETTINGS_V2_PROMPT_BYTES) handleCell(index, name, event.currentTarget.value || null); }} />
            <p className="settings-row-note">{savedPrompt && typeof savedPrompt === "object" && "bytes" in savedPrompt ? `A ${savedPrompt.bytes}-byte prompt is saved. ` : ""}Review shows the prompt’s size, not its text.</p></>;
          else if (typeof keyType !== "string") control = <Select id={controlId} disabled={disabled} value={typeof item === "string" ? item : ""}
            onChange={(event) => handleCell(index, name, event.currentTarget.value || null)}><option value="">Default</option>{keyType.map((choice) => <option key={choice} value={choice}>{choices[choice] ?? choice}</option>)}</Select>;
          else if (keyType === "tools" || keyType === "servers") control = <Tokens noun={keyType === "tools" ? "tool" : "server"} value={strings(item)}
            options={keyType === "tools" ? snapshot.knownTools.filter((tool) => !["Agent", "AgentManage"].includes(tool)) : snapshot.mcpServers.map(({ name }) => name)}
            disabled={disabled} set={(list) => handleCell(index, name, list)} />;
          else if (keyType === "model") control = <RoutePicker catalog={catalog} used={new Map()} label={rowLabels.model!} disabled={disabled}
            route={typeof item === "string" ? { model: item, ...(typeof cells.effort === "string" ? { effort: cells.effort as AgentSettingsEffort } : {}) } : undefined}
            onModel={(model) => handleCell(index, name, model)} onEffort={profile && typeof item === "string" ? (effort) => handleCell(index, "effort", effort ?? null) : undefined} />;
          else if (keyType === "peer") control = <Select id={controlId} disabled={disabled} value={typeof item === "string" ? item : ""}
            onChange={(event) => handleCell(index, name, event.currentTarget.value || null)}>
            <option value="" disabled>Choose an agent</option>
            {typeof item === "string" && !snapshot.peers.includes(item) && <option value={item}>{item} · retained</option>}
            {snapshot.peers.map((peer) => <option key={peer}>{peer}</option>)}
          </Select>;
          else if (keyType === "boolean") control = <Select id={controlId} disabled={disabled} value={item == null ? "" : String(item)} onChange={(event) => handleCell(index, name, event.currentTarget.value === "" ? null : event.currentTarget.value === "true")}>
            <option value="">Default context</option><option value="false">Standard</option><option value="true">1M</option></Select>;
          else if (keyType === "duration") control = <Duration id={controlId} label={rowLabels[name] ?? name} value={item ?? undefined} disabled={disabled} set={(ms) => handleCell(index, name, ms ?? null)} />;
          else control = <Text id={controlId} disabled={disabled || (name === "promptPath" && field.promptPathUnavailable !== undefined)} type={keyType === "integer" || keyType === "positive" ? "number" : "text"} value={typeof item === "number" || typeof item === "string" ? item : ""}
            maxLength={keyType === "id" ? 40 : 512} min={0} step={1} placeholder={name === "topicId" ? "Topic" : keyType === "id" || name === "chatId" ? rowLabels[name] : ""}
            onChange={(event) => {
              const next = textDraft(event.currentTarget);
              if (next !== undefined || (!event.currentTarget.value && !event.currentTarget.validity.badInput)) handleCell(index, name, next ?? null);
            }} />;
          return <div className="cap-v2-cell" key={name} data-cell={name}><label htmlFor={immutable || keyType === "model" ? undefined : controlId}>{flatTopic && name === "topicId" ? "Topic" : flatTopic && name === "groupMode" ? "Answer mode" : rowLabels[name] ?? name}</label>
            <div className={profile ? "cap-row-control" : "cap-flat-control"}>{control}
              {keyType === "id" && !saved && <p className="settings-row-note">Lowercase letters, digits and hyphens. It can’t be changed after the first save.</p>}
              {profile && keyType === "model" && typeof item === "string" && <button type="button" className="settings-button is-ghost cap-drawn" disabled={disabled} onClick={() => handleCell(index, name, null)}>Use {label}’s model</button>}</div></div>;
        };
        const persistentMode = promptMode[key] ?? (cells.promptPath == null ? "prompt" : "promptPath");
        const inline = typeof cells.prompt === "string" ? cells.prompt : "";
        const advancedSet = ["disallowedTools", "mcpServers", "maxTurns", "timeoutMs"].filter((key) => cells[key] != null).length;
        return <li id={`${id}-${key}-row`} key={key} data-dirty={!saved || Object.keys(row.cells).length > 0 || (type.ordered && stored[index]?.handle !== row.handle) || undefined}>
          <div className="cap-item-row" data-open={open || undefined}>
            <div className="cap-item-id">{expandable ? <button id={`${id}-${key}-open`} type="button" className="settings-button is-ghost" aria-expanded={open} onClick={() => setOpened(open ? undefined : key)}><Icon name="chevron" size={12} />{name}</button> : <><small aria-hidden="true">{type.ordered ? index + 1 : ""}</small>{name}</>}</div>
            <div className="cap-item-summary">{channelRow ? flatTopic ? Object.entries(type.keys).map(([field, kind]) => cell(field, kind))
              : channelRow.key === "command" ? cells.description as string | undefined : <>{cells.channelId == null ? "Posts where it was started" : <>Posts to <code>{String(cells.channelId)}</code></>}{cells.threadReply === true && " · replies in thread"}</> : profile ? <>{typeof cells.model === "string" ? <ModelName model={cells.model} catalog={catalog} /> : model}<small> · {typeof cells.effort === "string" ? cells.effort : "Default effort"} · {strings(cells.allowedTools).length || "Default"} tools</small></>
              : peers ? <>{!saved && cell("alias", "id")}{cell("sourceId", "peer")}</> : <>{!saved && cell("name", "id")}{cell("model", "model")}{cell("context1M", "boolean")}</>}</div>
            <span className="cap-item-state">{!saved ? "New" : offline ? "Offline" : undefined}</span>
            <div className="cap-item-actions cap-route-actions">{type.ordered && [-1, 1].map((delta) => <button key={delta} id={`${id}-${key}-move-${delta}`} type="button" className="settings-button is-ghost cap-drawn" data-move={delta}
              disabled={disabled || index + delta < 0 || index + delta >= rows.length} aria-label={`Move ${name} ${delta < 0 ? "up" : "down"}`} onClick={() => {
                const next = [...rows]; next.splice(index + delta, 0, next.splice(index, 1)[0]!); persist(next);
                announce(`${name} moved to position ${index + delta + 1} of ${rows.length}.`);
                focus(rowKey(row, index + delta), `move-${index + 2 * delta < 0 || index + 2 * delta >= rows.length ? -delta : delta}`);
              }}><Icon name="chevron-down" size={14} strokeWidth={2} /></button>)}
              <button type="button" className="settings-button is-ghost cap-drawn" disabled={disabled} aria-label={`Remove ${name}`}
                onClick={() => { persist(rows.filter((_, i) => i !== index)); announce(`${name} removed.${saved ? " Restore is available until you save." : ""}`); saved ? focus(key, "restore") : focus("add", "add"); }}><Icon name="close" size={14} strokeWidth={2} /></button></div>
          </div>
          {offline && <p className="settings-row-note cap-item-reason">Kept as configured; {label} can’t reach it until it is back.</p>}
          {channelRow && expandable && open && <div className="cap-item-body">{Object.entries(type.keys).map(([key, kind]) => cell(key, kind))}
            {cells.threadReply === true && !cells.ackText && <p className="settings-row-note" role="status">Set First reply before choosing Reply in thread.</p>}
          </div>}
          {profile && open && <div className="cap-item-body">
            {cell("name", "id")}{cell("description", "text")}
            <div className="cap-v2-cell"><label htmlFor={`${id}-${key}-prompt-source`}>Prompt source</label><Select id={`${id}-${key}-prompt-source`} disabled={disabled}
              value={persistentMode} onChange={(event) => setPromptMode((previous) => ({ ...previous, [key]: event.currentTarget.value as "prompt" | "promptPath" }))}>
              <option value="prompt">Written here</option><option value="promptPath" disabled={field.promptPathUnavailable !== undefined}>From a file</option></Select></div>
            {field.promptPathUnavailable && <p className="settings-row-note">{reasons[field.promptPathUnavailable]}</p>}
            {persistentMode === "prompt" ? <div className="cap-v2-cell"><label htmlFor={`${id}-${key}-prompt`}>Inline prompt</label><div>
              <textarea className="settings-textarea" id={`${id}-${key}-prompt`} rows={4} disabled={disabled} maxLength={SETTINGS_V2_PROMPT_BYTES} value={inline} placeholder={cells.prompt && typeof cells.prompt === "object" ? "Saved prompt is hidden. Enter text to replace it." : "Write the helper’s instructions"}
                onChange={(event) => { if (bytes(event.currentTarget.value) <= SETTINGS_V2_PROMPT_BYTES) handleCell(index, "prompt", event.currentTarget.value || null); }} />
              <p className="settings-row-note">{inline ? `${bytes(inline)} / ${SETTINGS_V2_PROMPT_BYTES} bytes` : "Review shows the prompt’s size, not its text."}</p></div></div> : cell("promptPath", "path")}
            {cell("model", "model")}{typeof cells.model !== "string" && cell("effort", ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"])}{cell("allowedTools", "tools")}
            <More title="Advanced" count={`4 settings${advancedSet ? ` · ${advancedSet} set` : ""}`}>
              {cell("disallowedTools", "tools")}{cell("mcpServers", "servers")}{cell("maxTurns", "integer")}{cell("timeoutMs", "duration")}</More>
          </div>}
        </li>;
      })}
      {cancelled.map((row) => {
        const name = String(row.cells.name ?? row.cells.alias ?? row.cells.model ?? (channelRow ? row.cells.label ?? row.cells[channelRow.key] : undefined) ?? singular);
        return <li data-dirty className="cap-item-row is-removed" key={row.handle}><s>{name}</s><span>Removed</span><button id={`${id}-${row.handle}-restore`} type="button" className="settings-button cap-drawn" aria-label={`Restore ${name}`} disabled={disabled} onClick={() => {
          const rowIndex = stored.indexOf(row), next = [...rows];
          const before = next.findIndex(({ handle }) => stored.findIndex((entry) => handle === entry.handle) > rowIndex);
          next.splice(before < 0 ? next.length : before, 0, { handle: row.handle, cells: {} }); persist(next); announce(`${name} restored.`); if (expandable) focus(row.handle, "open");
          else if (flatTopic) focus(row.handle, "topicId");
          else if (peers) focus(row.handle, "sourceId");
          else requestAnimationFrame(() => document.getElementById(`${id}-${row.handle}-row`)?.querySelector<HTMLElement>("[data-slot=model-selector-trigger]")?.focus());
        }}>Restore</button></li>;
      })}
    </List>
    <button id={`${id}-add-add`} type="button" className="settings-button is-ghost cap-drawn cap-add-trigger" disabled={disabled || rows.length >= SETTINGS_V2_MAX_ROWS} onClick={() => {
      const key = `new-${rows.length}`; persist([...rows, { cells: {} }]); setOpened(key); announce(`${singular} added. ${rows.length + 1} entries.`);
      focus(key, channelRow?.key ?? (peers ? "alias" : "name"));
    }}><Icon name="new" size={14} />Add {singular}</button>
    <span className="sr-only" role="status">{announcement}</span>
  </section>;
}

const channelNames: Readonly<Record<string, string>> = { telegram: "Telegram", slack: "Slack", messenger: "Messenger", whatsapp: "WhatsApp", a2a: "A2A", web: "Web" };
/** The same label the agent derives: channel, then chat or channel ID, with a typographic minus. */
export function destinationLabel(value: string): string {
  if (value === "web:new") return "New web conversation";
  const colon = value.indexOf(":");
  const channel = colon > 0 ? value.slice(0, colon) : value;
  return `${channelNames[channel] ?? channel}${colon > 0 ? ` · ${value.slice(colon + 1)}` : ""}`.replace(/(^|\s)-(\d)/gu, "$1−$2");
}
const minus = (text: string) => text.replace(/(^|\s)-(\d)/gu, "$1−$2");
const defaultCronRunMs = 20 * 60_000;
const defaultFailureNoticeHours = 6;
const cronSchedule = (expression: unknown, timezone: unknown) => `${typeof expression === "string" ? expression : "Not set"} · ${typeof timezone === "string" ? timezone : "UTC"}`;
const destinationName = (cells: CronCells) => { const target = cronDestination(cells); return target === "off" ? "Off" : target === "inherited" ? "Inherited" : destinationLabel(target); };
type CronCells = Readonly<Record<string, unknown>>;
const cronDestination = (cells: CronCells) => cells.notify !== true ? "off" : typeof cells.notifyConversationId === "string" ? cells.notifyConversationId : "inherited";
function SourceChip({ source }: { readonly source: "config" | "folder" | "environment" | "legacy" }) {
  return <span className="cap-source-chip">{source === "config" ? "CONFIG" : source === "folder" ? "FOLDER" : source === "environment" ? "ENVIRONMENT" : "LEGACY"}</span>;
}
function pauseState(control: SettingsV2CronProjection["control"] | undefined, id: unknown): "paused" | "resumed" | "unknown" | undefined {
  if (control === undefined || typeof id !== "string") return undefined;
  if (control.state === "unknown") return "unknown";
  // Automations keys a pause by the job's runtime ID: the saved ID as the adapter trims it.
  const runtime = id.trim();
  return control.paused.includes(runtime) ? "paused" : control.resumed.includes(runtime) ? "resumed" : undefined;
}
const pauseWords = { paused: "Paused in Automations", resumed: "Resumed in Automations", unknown: "Pause state unknown" } as const;
/** The configured value and Automations' state stay visible together. */
const cronStateWord = (enabled: boolean, pause: ReturnType<typeof pauseState>) => pause === undefined ? enabled ? undefined : "Off" : enabled ? pauseWords[pause] : `Off · ${pauseWords[pause]}`;
const RUN_ONLY = "This process’s own value. The next managed start reads the saved environment instead; to keep it, set it in the agent folder or the saved environment.";
const checkNote = <><strong>A check runs before this job.</strong> It runs a command from the agent folder. Set there; nothing here runs it.</>;

function LockedCronRow({ row, control, reasonId, runOnly }: { readonly row: SettingsV2CronRow; readonly control: SettingsV2CronProjection["control"] | undefined; readonly reasonId?: string; readonly runOnly: boolean }) {
  const pause = pauseState(control, row.id);
  return <li className="cap-item" data-locked data-source={row.source}><div className="cap-item-row is-locked">
    <span className="cap-item-id cap-locked-name">{row.id}</span>
    <span className="cap-item-summary"><SourceChip source={row.source} />{runOnly && <span className="cap-source-chip">THIS RUN ONLY</span>}<span className="cap-cron-facts">{row.source === "folder" && <><span className="cap-cron-file" title={row.file}>{row.file}</span><span className="cap-cron-sep"> · </span></>}<span className="cap-cron-when"><code>{row.expression}</code> · {row.timezone}</span></span></span>
    <span className="cap-item-state" data-tone={pause === "paused" ? "warning" : "quiet"}>{cronStateWord(row.enabled, pause)}</span>
    <span className="cap-item-actions"><Terminal /></span>
  </div>{row.source === "legacy" && <p id={reasonId} className="settings-row-note cap-item-reason cap-v2-reason"><Reason text={reasons["cron-legacy"]} /></p>}
  {row.source === "legacy" && row.preflight && <p className="settings-row-note cap-item-reason">{checkNote}</p>}</li>;
}

function CronJobs({ field, snapshot, editor, catalog, label, locked, describe, showsFolderBinding }: { readonly field: SettingsV2Projection; readonly snapshot: SettingsV2Snapshot; readonly editor: AgentSettingsEditor;
  readonly catalog: SettingsCatalog; readonly label: string; readonly locked: boolean; readonly describe?: string | undefined; readonly showsFolderBinding: boolean }) {
  const id = useId();
  const [opened, setOpened] = useState<string>();
  const [announcement, announce] = useState("");
  const cron = snapshot.cron;
  const control = cron?.control;
  const environment = cron?.list === "environment";
  const legacy = cron?.list === "legacy";
  const stored = collection(field.saved);
  const originals = new Map(stored.map((row) => [row.handle, row]));
  const draft = editor.expanded["cron.jobs"];
  const rows: readonly SettingsV2RowEdit[] = draft?.kind === "rows" ? draft.rows : draft?.kind === "unset" ? [] : stored.map(({ handle }) => ({ handle, cells: {} }));
  const editable = field.unavailable === undefined && field.saved.state !== "invalid";
  const disabled = locked || !editable;
  const persist = (next: readonly SettingsV2RowEdit[]) => editor.changeExpanded("cron.jobs",
    next.length === stored.length && next.every((row, i) => row.handle === stored[i]?.handle && !Object.keys(row.cells).length) ? undefined : { field: "cron.jobs", kind: "rows", rows: next });
  const cellsOf = (row: SettingsV2RowEdit): CronCells => {
    const values: Record<string, unknown> = { ...originals.get(row.handle ?? "")?.cells };
    for (const [key, value] of Object.entries(row.cells)) { if (value === null) delete values[key]; else values[key] = value; }
    return values;
  };
  const setCells = (index: number, patch: Readonly<Record<string, SettingsV2Scalar | null>>) => {
    const row = rows[index]!;
    const cells = { ...row.cells };
    const saved = originals.get(row.handle ?? "")?.cells ?? {};
    for (const [key, value] of Object.entries(patch)) {
      // A job is on unless the file says otherwise; ticking it back is not an edit.
      const same = JSON.stringify(value ?? null) === JSON.stringify(saved[key] ?? null) || key === "enabled" && value === true && saved.enabled === undefined;
      if (row.handle === undefined ? value === null : same) delete cells[key]; else cells[key] = value;
    }
    persist(rows.map((item, i) => i === index ? { ...row, cells } : item));
  };
  const focus = (key: string, slot: string) => requestAnimationFrame(() => document.getElementById(`${id}-${key}-${slot}`)?.focus());
  const destinations = Array.isArray(cron?.destinations) ? cron.destinations : [];
  const removed = stored.filter((row) => !rows.some(({ handle }) => handle === row.handle));
  const folder = cron?.rows.filter(({ source }) => source === "folder") ?? [];
  const external = cron?.rows.filter(({ source }) => source !== "folder") ?? [];
  const runOnly = new Set(cron?.runOnly ?? []);
  // The Add refusal points at the first older single-job row; a second one (another start's) keeps its own ID.
  const firstLegacy = external.findIndex(({ source }) => source === "legacy");
  // This shell's own list names its kind; the managed start's list labels the group.
  // A run-only list with no rows is an empty environment list (older settings always show one).
  const shellList = external.find((row) => row.runOnly)?.source ?? "environment";
  // The jobs the next managed start loads; a start from this shell's own differ, and struck-through config rows load in neither.
  // The saved config list, past the editor's row limit too: the server verified that count with the managed
  // start's own loader (not `partial`); a draft is not a loaded job until it is saved. Unverified: no number.
  const configured = environment ? 0 : field.saved.state === "oversized" ? field.saved.count : field.saved.state === "invalid" ? undefined : stored.length;
  const count = cron === undefined || cron.partial || cron.folder === "unavailable" || configured === undefined ? undefined
    : [...external, ...folder].filter((row) => !row.runOnly).length + configured;
  // A list this shell loads that is not shown as This run only leaves that figure unverified: no number.
  const shellOnly = cron?.runOnlyPartial ? 0 : [...external, ...folder].filter((row) => row.runOnly).length;
  return <section className="cap-list cap-cron-list" aria-label="Jobs" aria-describedby={describe}>
    <header><strong>Jobs{count !== undefined && <> <small>{count}</small>{shellOnly > 0 && <> <small>· {shellOnly} more in this run only</small></>}</>}</strong><span className="settings-row-note">Config jobs are edited here. Folder jobs are files in the agent folder.</span></header>
    <ul className="cap-list-items">
      {external.map((row, index) => <LockedCronRow key={`${row.source}:${row.runOnly ? "run" : "managed"}:${row.id}`} row={row} control={control}
        reasonId={index === firstLegacy ? `${id}-legacy` : `${id}-legacy-${index}`} runOnly={row.runOnly === true} />)}
      {environment ? stored.map((row) => <li className="cap-item" key={row.handle} data-locked><div className="cap-item-row is-locked is-unused">
        <s className="cap-item-id cap-locked-name">{String(row.cells.id ?? "Job")}</s>
        <span className="cap-item-summary"><SourceChip source="config" /><span><s><code>{String(row.cells.expression ?? "")}</code></s> · not used</span></span>
        <span className="cap-item-state" /><span className="cap-item-actions"><Terminal /></span></div></li>)
      : rows.map((row, index) => {
        const key = row.handle ?? `new-${index}`;
        const saved = row.handle !== undefined;
        const base = originals.get(row.handle ?? "");
        const cells = cellsOf(row);
        const name = typeof cells.id === "string" && cells.id ? cells.id : "New job";
        const open = opened === key;
        const pause = saved ? pauseState(control, base?.cells.id) : undefined;
        const enabled = cells.enabled !== false;
        const target = cronDestination(cells);
        const savedTarget = base === undefined ? undefined : cronDestination(base.cells);
        const control_ = (slot: string) => `${id}-${key}-${slot}`;
        const dirty = (...keys: string[]) => keys.some((item) => Object.hasOwn(row.cells, item)) || !saved;
        const revert = (...keys: string[]) => saved && keys.some((item) => Object.hasOwn(row.cells, item)) ? <button type="button" className="cap-revert" disabled={disabled}
          onClick={() => setCells(index, Object.fromEntries(keys.map((item) => [item, (base?.cells[item] as SettingsV2Scalar | undefined) ?? null])))}>Revert</button> : null;
        const result = target === "off" ? "result off" : target === "inherited" ? "result inherited" : `result to ${destinationLabel(target).split(" · ")[0]}`;
        const advancedSet = ["conversationId", "maxRunMs", "notifyFailureCooldownHours"].filter((item) => cells[item] !== undefined).length;
        const promptSaved = base?.cells.prompt;
        return <li className="cap-item" key={key} id={control_("row")} data-dirty={!saved || Object.keys(row.cells).length > 0 || undefined}>
          <div className="cap-item-row" data-open={open || undefined}>
            <div className="cap-item-id"><button id={control_("open")} type="button" className="settings-button is-ghost" aria-expanded={open} aria-controls={control_("body")}
              onClick={() => setOpened(open ? undefined : key)}><Icon name="chevron" size={12} className="cap-tree-chevron" />{name}</button></div>
            <span className="cap-item-summary"><SourceChip source="config" /><span><code>{typeof cells.expression === "string" ? cells.expression : "Not set"}</code> · {typeof cells.timezone === "string" ? cells.timezone : "UTC"} · {result}</span></span>
            <span className="cap-item-state" data-tone={pause === "paused" ? "warning" : "quiet"}>{!saved ? "New" : cronStateWord(enabled, pause)}</span>
            <div className="cap-item-actions cap-route-actions"><button type="button" className="settings-button is-ghost cap-drawn" disabled={disabled} aria-label={`Remove ${name}`}
              onClick={() => { persist(rows.filter((_, i) => i !== index)); announce(`${name} removed.${saved ? " Restore is available until you save." : ""}${pause === "paused" ? " Its pause stays recorded for that ID." : ""}`);
                if (saved) focus(row.handle!, "restore"); else focus("add", "add"); }}><Icon name="close" size={14} strokeWidth={2} /></button></div>
          </div>
          {open && <div className="cap-item-body" id={control_("body")}>
            <div className="cap-v2-cell"><label htmlFor={saved ? undefined : control_("id")}>Job</label><div>{saved ? <div className="cap-fixed-cell"><code>{name}</code>
              <p className="settings-row-note">Fixed after the first save. To rename it, remove this job and add a new one.</p></div>
              : <><Text id={control_("id")} disabled={disabled} maxLength={64} spellCheck={false} autoComplete="off" placeholder="morning-brief" value={typeof cells.id === "string" ? cells.id : ""}
                onChange={(event) => { const value = event.currentTarget.value; if (/^[A-Za-z0-9._-]{0,64}$/u.test(value)) setCells(index, { id: value || null }); }} />
                <p className="settings-row-note">Letters, digits, dots, hyphens and underscores. Fixed after the first save.</p></>}</div></div>
            <div className="cap-v2-cell" data-dirty={dirty("enabled") || undefined}><label htmlFor={control_("enabled")}>Scheduled</label><div>
              <Checkbox id={control_("enabled")} value={enabled} disabled={disabled} describe={pause ? control_("pause") : undefined} set={(on) => setCells(index, { enabled: on })} />
              {pause === "paused" && <p id={control_("pause")} className="settings-row-note"><strong>Paused from Automations.</strong> The config says {enabled ? "On" : "Off"}; the pause set in Automations wins until it is resumed there.</p>}
              {pause === "resumed" && <p id={control_("pause")} className="settings-row-note"><strong>Resumed from Automations.</strong> The config says {enabled ? "On" : "Off"}; the state set in Automations wins until it is changed there.</p>}
              {pause === "unknown" && <p id={control_("pause")} className="settings-row-note"><strong>Pause state unknown.</strong> {label} could not read Automations’ state. The config value is shown; it is not proof the job runs.</p>}</div>
              <div className="cap-v2-aside">{revert("enabled")}</div></div>
            <div className="cap-v2-cell" data-dirty={dirty("expression", "timezone") || undefined}><label htmlFor={control_("expression")}>Schedule</label><div>
              <div className="cap-listener-controls cap-cron-schedule"><Text id={control_("expression")} className="cap-cron-expression" aria-label="Schedule, five fields" disabled={disabled} maxLength={256} spellCheck={false} autoComplete="off"
                placeholder="0 7 * * 1-5" value={typeof cells.expression === "string" ? cells.expression : ""} onChange={(event) => setCells(index, { expression: event.currentTarget.value || null })} />
                <Text className="cap-zone" aria-label="Time zone" disabled={disabled} maxLength={96} spellCheck={false} autoComplete="off" placeholder="UTC"
                  value={typeof cells.timezone === "string" ? cells.timezone : ""} onChange={(event) => setCells(index, { timezone: event.currentTarget.value || null })} /></div>
              <p className="settings-row-note">Five fields: minute, hour, day of month, month, day of week.</p></div>
              <div className="cap-v2-aside">{revert("expression", "timezone")}</div></div>
            <div className="cap-v2-cell" data-dirty={dirty("prompt") || undefined}><label htmlFor={control_("prompt")}>Prompt</label><div>
              <textarea className="settings-textarea" id={control_("prompt")} rows={3} disabled={disabled} maxLength={SETTINGS_V2_PROMPT_BYTES} value={typeof cells.prompt === "string" ? cells.prompt : ""}
                placeholder={typeof promptSaved === "object" && promptSaved !== null ? "Saved prompt is hidden. Enter text to replace it." : "Write the instructions"}
                onChange={(event) => { if (bytes(event.currentTarget.value) <= SETTINGS_V2_PROMPT_BYTES) setCells(index, { prompt: event.currentTarget.value || null }); }} />
              <p className="settings-row-note">Review shows the prompt’s size, not its text.</p></div><div className="cap-v2-aside">{revert("prompt")}</div></div>
            <div className="cap-v2-cell" data-dirty={dirty("notify", "notifyConversationId") || undefined}><label htmlFor={control_("destination")}>Send the result to</label><div>
              <Select id={control_("destination")} disabled={disabled || (cron?.destinations === "collection-too-large" && target !== "off")} value={target} aria-describedby={control_("destination-note")}
                onChange={(event) => {
                  const choice = event.currentTarget.value;
                  if (choice === "inherited") setCells(index, { notify: base?.cells.notify as SettingsV2Scalar ?? null, notifyConversationId: null });
                  else if (choice === "off") setCells(index, { notify: null, notifyConversationId: null });
                  else setCells(index, { notify: true, notifyConversationId: choice });
                }}>
                {savedTarget === "inherited" && <option value="inherited">Inherited{cron?.inherited ? ` · ${minus(cron.inherited.label.replace(" · ", " "))}` : ""}</option>}
                <option value="off">Off</option>
                {target !== "off" && target !== "inherited" && !destinations.some(({ value }) => value === target) && <option value={target}>{destinationLabel(target)} · not listed</option>}
                {destinations.map(({ value, label: name }) => <option key={value} value={value}>{minus(name)}</option>)}
              </Select>
              <p id={control_("destination-note")} className="settings-row-note">{target === "inherited"
                ? cron?.inherited ? <><strong>Inherited, not pinned.</strong> {label} sends to the only chat it is allowed to message. Adding another chat would change this. Choose a destination to pin it.</>
                  : <><strong>Inherited, not pinned.</strong> {label} can’t tell where this would go now: it sends only when exactly one chat is allowed. Choose a destination to pin it.</>
                : cron?.destinations === "collection-too-large" ? reasons["collection-too-large"]
                : cron?.destinations === "unknown" ? `${label} hasn’t reported where it can send. Off is still available.`
                : target === "off" ? undefined : `Only chats and channels ${label} is allowed to message are listed. Nothing is sent to test it.`}</p></div>
              <div className="cap-v2-aside">{revert("notify", "notifyConversationId")}</div></div>
            <div className="cap-v2-cell" data-dirty={dirty("model", "effort") || undefined}><label htmlFor={control_("model")}>Model</label><div className="cap-cron-model">
              <RoutePicker id={control_("model")} empty={`${label}’s model`} catalog={catalog} used={new Map()} label="Model" disabled={disabled}
                route={typeof cells.model === "string" ? { model: cells.model, ...(typeof cells.effort === "string" ? { effort: cells.effort as AgentSettingsEffort } : {}) } : undefined}
                onModel={(model) => setCells(index, { model })} onEffort={typeof cells.model === "string" ? (effort) => setCells(index, { effort: effort ?? null }) : undefined} />
              {typeof cells.model === "string" && <button type="button" className="settings-button is-ghost cap-drawn" disabled={disabled} onClick={() => setCells(index, { model: null, effort: null })}>Use {label}’s model</button>}</div>
              <div className="cap-v2-aside">{revert("model", "effort")}</div></div>
            <More title="Advanced" count={`3 settings${advancedSet ? ` · ${advancedSet} set` : ""}`}>
              <div className="cap-v2-cell" data-dirty={dirty("conversationId") || undefined}><label htmlFor={control_("conversation")}>Conversation</label><div>
                <Text id={control_("conversation")} disabled={disabled} maxLength={512} spellCheck={false} autoComplete="off" placeholder="A new one for each run"
                  value={typeof cells.conversationId === "string" ? cells.conversationId : ""} onChange={(event) => setCells(index, { conversationId: event.currentTarget.value || null })} />
                <p className="settings-row-note">Runs continue this conversation when it is set.</p></div><div className="cap-v2-aside">{revert("conversationId")}</div></div>
              <div className="cap-v2-cell" data-dirty={dirty("maxRunMs") || undefined}><label htmlFor={control_("run")}>Longest run</label><div>
                <Duration id={control_("run")} label="Longest run" value={cells.maxRunMs} defaultMs={defaultCronRunMs} disabled={disabled} set={(ms) => setCells(index, { maxRunMs: ms === 0 ? null : ms ?? null })} />
                <p className="settings-row-note">Default · {runLimitDisplay(defaultCronRunMs)}. A run that takes longer is stopped.</p></div><div className="cap-v2-aside">{revert("maxRunMs")}</div></div>
              <div className="cap-v2-cell" data-dirty={dirty("notifyFailureCooldownHours") || undefined}><label htmlFor={control_("failures")}>Failure notices</label><div>
                <div className="cap-duration"><Text id={control_("failures")} type="number" min={1} step={1} disabled={disabled} placeholder={String(defaultFailureNoticeHours)}
                  value={typeof cells.notifyFailureCooldownHours === "number" ? cells.notifyFailureCooldownHours : ""} onChange={(event) => {
                    const value = event.currentTarget.valueAsNumber;
                    if (event.currentTarget.value === "") setCells(index, { notifyFailureCooldownHours: null });
                    else if (Number.isSafeInteger(value) && value >= 1) setCells(index, { notifyFailureCooldownHours: value });
                  }} /><span>hours</span></div>
                <p className="settings-row-note">When every model fails, a notice goes to the chosen destination at most once per this many hours. Default · {defaultFailureNoticeHours} hours.</p></div>
                <div className="cap-v2-aside">{revert("notifyFailureCooldownHours")}</div></div>
            </More>
            <ChannelTerminalRow label="Check before running">{base?.preflight ? checkNote
              : <><strong>None.</strong> A check can be added in the agent folder; nothing here runs one.</>}</ChannelTerminalRow>
          </div>}
        </li>;
      })}
      {!environment && removed.map((row) => {
        const name = String(row.cells.id ?? "Job");
        const pause = pauseState(control, row.cells.id);
        return <li className="cap-item" data-dirty key={row.handle}><div className="cap-item-row is-removed"><s>{name}</s><span>Removed</span>
          <button id={`${id}-${row.handle}-restore`} type="button" className="settings-button cap-drawn" aria-label={`Restore ${name}`} disabled={disabled} onClick={() => {
            const index = stored.indexOf(row), next = [...rows];
            const before = next.findIndex(({ handle }) => stored.findIndex((entry) => entry.handle === handle) > index);
            next.splice(before < 0 ? next.length : before, 0, { handle: row.handle, cells: {} }); persist(next); announce(`${name} restored.`); focus(row.handle, "open");
          }}>Restore</button></div>
          {pause === "paused" && <p className="settings-row-note cap-item-reason">Its pause stays recorded in Automations for this ID. A job added later with the same ID starts paused.</p>}</li>;
      })}
      {folder.map((row) => <LockedCronRow key={`folder:${row.runOnly ? "run" : "managed"}:${row.file ?? row.id}`} row={row} control={control} runOnly={row.runOnly === true} />)}
    </ul>
    {environment && <p className="settings-row-note cap-v2-reason"><strong>The job list is set by the environment.</strong> <code>MONO_AGENT_CRON_JOBS_JSON</code> replaces the jobs in the config file.{stored.length === 1 ? " The job written there is kept but not used." : stored.length > 1 ? ` The ${stored.length} jobs written there are kept but not used.` : ""} Folder jobs still run.</p>}
    {runOnly.has("list") && <p className="settings-row-note cap-v2-reason"><strong>{shellList === "legacy" ? "Older single-job settings" : "Job list"}: this run only.</strong> {shellList === "environment" && !environment
      // The managed start loads the config rows; only this shell's start replaces them.
      ? <>A start from this shell uses the job list from <code>MONO_AGENT_CRON_JOBS_JSON</code> instead.</> : RUN_ONLY}</p>}
    {runOnly.has("folder") && !showsFolderBinding && <p className="settings-row-note cap-v2-reason"><strong>Folder binding: this run only.</strong> {RUN_ONLY}</p>}
    {runOnly.size > 0 && <p className="settings-row-note cap-v2-reason"><strong>Two starts read different jobs.</strong> Rows marked This run only are what a start from this shell uses; the other rows are what the next managed start uses. Both are checked.</p>}
    {cron?.folder === "unavailable" && <p className="settings-row-note cap-v2-reason"><strong>Folder jobs could not be read.</strong> Run <code>mono-agent validate</code> in the agent folder.</p>}
    {field.unavailable && !environment && !legacy && <p className="settings-row-note cap-v2-reason"><Reason text={reasons[field.unavailable.code]} />{field.saved.state === "oversized" && ` ${field.saved.count} entries retained.`}</p>}
    <button id={`${id}-add-add`} type="button" className="settings-button is-ghost cap-drawn cap-add-trigger" disabled={disabled || rows.length >= SETTINGS_V2_MAX_ROWS}
      aria-describedby={legacy ? `${id}-legacy` : undefined} onClick={() => {
        const key = `new-${rows.length}`; persist([...rows, { cells: { enabled: true, timezone: "UTC" } }]); setOpened(key); announce(`Job added. ${rows.length + 1} jobs in the config file.`); focus(key, "id");
      }}><Icon name="new" size={14} />Add job</button>
    {legacy && !external.some(({ source }) => source === "legacy") && <p id={`${id}-legacy`} className="settings-row-note cap-v2-reason"><Reason text={reasons["cron-legacy"]} /></p>}
    <span className="sr-only" role="status">{announcement}</span>
  </section>;
}

const answerWords = { sync: "While the caller waits", async: "Later" } as const;
const BUILT_IN_PATH = "/webhook/invoke";
/** The name an endpoint loads under: its own, or the last segment of its path. */
const endpointName = (cells: CronCells) => typeof cells.name === "string" && cells.name ? cells.name
  : typeof cells.path === "string" ? cells.path.trim().replace(/\/+$/u, "").split("/").filter(Boolean).at(-1) ?? "default" : "New endpoint";
function EndpointChip({ source }: { readonly source: SettingsV2EndpointRow["source"] | "config" }) {
  return source === "builtin" ? <span className="cap-source-chip">BUILT IN</span> : <SourceChip source={source} />;
}
/**
 * One endpoint's facts: the path gives way first (ellipsis, the full path in
 * its title), the answer and result stay whole, then the file it comes from.
 */
function EndpointFacts({ path, rest, file }: { readonly path: string | undefined; readonly rest: string; readonly file?: string | undefined }) {
  return <span className="cap-endpoint-facts">
    <span className="cap-endpoint-line"><code title={path}>{path ?? "No path"}</code><span className="cap-endpoint-rest"><span className="cap-endpoint-sep"> · </span>{rest}</span></span>
    {file !== undefined && <span className="cap-endpoint-file"><span className="cap-endpoint-sep"> · </span><span className="cap-cron-file" title={file}>{file}</span></span>}
  </span>;
}
const PATTERN_LEAD = "This path is a route pattern.";
/** Names for a sentence: up to three, then a count. */
const endpointList = (names: readonly string[]) => names.length > 3 ? `${names.length} other endpoints`
  : names.length < 3 ? names.join(" and ") : `${names[0]}, ${names[1]} and ${names[2]}`;
function LockedEndpointRow({ row, reasonId, runOnly, builtinNote }: { readonly row: SettingsV2EndpointRow; readonly reasonId?: string; readonly runOnly: boolean; readonly builtinNote?: ReactNode }) {
  return <li className="cap-item" data-locked data-source={row.source}><div className="cap-item-row is-locked">
    <span className="cap-item-id cap-locked-name">{row.name}</span>
    <span className="cap-item-summary"><EndpointChip source={row.source} />{runOnly && <span className="cap-source-chip">THIS RUN ONLY</span>}
      <EndpointFacts path={row.path} rest={answerWords[row.mode]} file={row.source === "folder" ? row.file : undefined} /></span>
    <span className="cap-item-state" data-tone="quiet">{row.enabled ? undefined : "Off"}</span>
    {/* The built-in endpoint is replaced here, with Add endpoint: no terminal marker. */}
    <span className="cap-item-actions">{row.source === "builtin" ? null : <Terminal />}</span>
  </div>{row.source === "legacy" && <p id={reasonId} className="settings-row-note cap-item-reason cap-v2-reason"><Reason text={reasons["endpoint-legacy"]} /></p>}
  {row.source === "builtin" && <p id={reasonId} className="settings-row-note cap-item-reason cap-v2-reason">{builtinNote}</p>}
  {row.pattern && <p className="settings-row-note cap-item-reason"><strong>{PATTERN_LEAD}</strong> It is kept as written. New paths here are literal, and none may overlap it.</p>}</li>;
}

/** Endpoints in the config file are edited here; folder, environment, older and built-in endpoints are shown locked. */
function WebhookEndpoints({ field, snapshot, editor, catalog, label, locked, listening, showsFolderBinding }: { readonly field: SettingsV2Projection; readonly snapshot: SettingsV2Snapshot; readonly editor: AgentSettingsEditor;
  readonly catalog: SettingsCatalog; readonly label: string; readonly locked: boolean;
  /** Whether the Webhook listener is on, as saved or drafted: what accepts requests depends on it. */
  readonly listening: boolean; readonly showsFolderBinding: boolean }) {
  const id = useId();
  const [opened, setOpened] = useState<string>();
  const [announcement, announce] = useState("");
  const endpoints: SettingsV2EndpointProjection | undefined = snapshot.endpoints;
  const environment = endpoints?.list === "environment";
  const legacy = endpoints?.list === "legacy";
  const stored = collection(field.saved);
  const originals = new Map(stored.map((row) => [row.handle, row]));
  const draft = editor.expanded["webhook.endpoints"];
  const rows: readonly SettingsV2RowEdit[] = draft?.kind === "rows" ? draft.rows : draft?.kind === "unset" ? [] : stored.map(({ handle }) => ({ handle, cells: {} }));
  const editable = field.unavailable === undefined && field.saved.state !== "invalid";
  const disabled = locked || !editable;
  const persist = (next: readonly SettingsV2RowEdit[]) => editor.changeExpanded("webhook.endpoints",
    next.length === stored.length && next.every((row, i) => row.handle === stored[i]?.handle && !Object.keys(row.cells).length) ? undefined : { field: "webhook.endpoints", kind: "rows", rows: next });
  const cellsOf = (row: SettingsV2RowEdit): CronCells => {
    const values: Record<string, unknown> = { ...originals.get(row.handle ?? "")?.cells };
    for (const [key, value] of Object.entries(row.cells)) { if (value === null) delete values[key]; else values[key] = value; }
    return values;
  };
  const setCells = (index: number, patch: Readonly<Record<string, SettingsV2Scalar | null>>) => {
    const row = rows[index]!;
    const cells = { ...row.cells };
    const saved = originals.get(row.handle ?? "")?.cells ?? {};
    for (const [key, value] of Object.entries(patch)) {
      // An endpoint accepts requests unless the file says otherwise; ticking it back is not an edit.
      const same = JSON.stringify(value ?? null) === JSON.stringify(saved[key] ?? null) || key === "enabled" && value === true && saved.enabled === undefined;
      if (row.handle === undefined ? value === null : same) delete cells[key]; else cells[key] = value;
    }
    persist(rows.map((item, i) => i === index ? { ...row, cells } : item));
  };
  const focus = (key: string, slot: string) => requestAnimationFrame(() => document.getElementById(`${id}-${key}-${slot}`)?.focus());
  const destinations = Array.isArray(endpoints?.destinations) ? endpoints.destinations : [];
  const removed = stored.filter((row) => !rows.some(({ handle }) => handle === row.handle));
  const folder = endpoints?.rows.filter(({ source }) => source === "folder") ?? [];
  const external = endpoints?.rows.filter(({ source }) => source === "environment" || source === "legacy") ?? [];
  const builtin = endpoints?.rows.filter(({ source }) => source === "builtin") ?? [];
  const runOnly = new Set(endpoints?.runOnly ?? []);
  const firstLegacy = external.findIndex(({ source }) => source === "legacy");
  const defaultMode = endpoints?.defaultMode ?? "sync";
  // As for jobs: the endpoints the next managed start loads, verified by its own loader, or no number.
  const configured = environment ? 0 : field.saved.state === "oversized" ? field.saved.count : field.saved.state === "invalid" ? undefined : stored.length;
  const count = endpoints === undefined || endpoints.partial || endpoints.folder === "unavailable" || configured === undefined ? undefined
    : [...external, ...folder, ...builtin].filter((row) => !row.runOnly).length + configured;
  const runOnlyRows = [...external, ...folder, ...builtin].filter((row) => row.runOnly);
  const shellOnly = endpoints?.runOnlyPartial ? 0 : runOnlyRows.length;
  // A start that loads the built-in endpoint loads nothing else: where the other start's rows differ, they replace it.
  const instead = builtin.length > 0 && runOnlyRows.length > 0;
  const managedRows = [...external, ...folder].filter((row) => !row.runOnly);
  const builtinNote = (row: SettingsV2EndpointRow) => !instead ? <><strong>Used while no endpoint is defined.</strong> Adding one replaces it.</>
    : row.runOnly ? <><strong>Used by this run, while no endpoint is defined.</strong> The next managed start loads {managedRows.every(({ source }) => source === "legacy")
      ? "the older single-endpoint settings" : endpointList(managedRows.map(({ name }) => name))} instead.</>
    : <><strong>Used by the next managed start, while no endpoint is defined.</strong> This run loads {endpointList(runOnlyRows.map(({ name }) => name))} instead. Adding one replaces it.</>;
  // Removing the last endpoint any source defines brings the built-in one back.
  const revealsBuiltin = !environment && !legacy && rows.length === 0 && removed.length > 0 && folder.every((row) => row.runOnly) && external.every((row) => row.runOnly);
  const returns = listening ? "will accept requests again." : "will accept requests once the Webhook listener is on.";
  return <section className="cap-list cap-cron-list cap-endpoint-list" aria-label="Endpoints">
    <header><strong>Endpoints{count !== undefined && <> <small>{count}</small>{shellOnly > 0 && <> <small>· {instead ? `this run loads ${shellOnly} other${shellOnly === 1 ? "" : "s"} instead` : `${shellOnly} more in this run only`}</small></>}</>}</strong>
      <span className="settings-row-note">Each path starts a run. Two endpoints can’t share a name or a path.</span></header>
    <ul className="cap-list-items">
      {builtin.filter((row) => !row.runOnly).map((row) => <LockedEndpointRow key="builtin" row={row} reasonId={`${id}-builtin`} runOnly={false} builtinNote={builtinNote(row)} />)}
      {external.map((row, index) => <LockedEndpointRow key={`${row.source}:${row.runOnly ? "run" : "managed"}:${row.name}`} row={row}
        reasonId={index === firstLegacy ? `${id}-legacy` : `${id}-legacy-${index}`} runOnly={row.runOnly === true} />)}
      {/* This shell's built-in endpoint follows the managed start's own rows. */}
      {builtin.filter((row) => row.runOnly).map((row) => <LockedEndpointRow key="builtin-run" row={row} reasonId={`${id}-builtin`} runOnly builtinNote={builtinNote(row)} />)}
      {environment ? stored.map((row) => <li className="cap-item" key={row.handle} data-locked><div className="cap-item-row is-locked is-unused">
        <s className="cap-item-id cap-locked-name">{endpointName(row.cells)}</s>
        <span className="cap-item-summary"><SourceChip source="config" /><span><s><code>{String(row.cells.path ?? "")}</code></s> · not used</span></span>
        <span className="cap-item-state" /><span className="cap-item-actions"><Terminal /></span></div></li>)
      : rows.map((row, index) => {
        const key = row.handle ?? `new-${index}`;
        const saved = row.handle !== undefined;
        const base = originals.get(row.handle ?? "");
        const cells = cellsOf(row);
        const name = endpointName(cells);
        if (base?.pattern) return <li className="cap-item" key={key} data-locked><div className="cap-item-row is-locked">
          <span className="cap-item-id cap-locked-name">{name}</span>
          <span className="cap-item-summary"><SourceChip source="config" /><EndpointFacts path={String(cells.path ?? "")}
            rest={answerWords[cells.mode === "sync" || cells.mode === "async" ? cells.mode : defaultMode]} /></span>
          <span className="cap-item-state" data-tone="quiet">{cells.enabled === false ? "Off" : undefined}</span><span className="cap-item-actions"><Terminal /></span></div>
          <p className="settings-row-note cap-item-reason cap-v2-reason"><strong>{PATTERN_LEAD}</strong> It is kept as written. Edit or remove this endpoint in the agent folder.</p></li>;
        const open = opened === key;
        const enabled = cells.enabled !== false;
        const mode = cells.mode === "sync" || cells.mode === "async" ? cells.mode : undefined;
        const target = cronDestination(cells);
        const savedTarget = base === undefined ? undefined : cronDestination(base.cells);
        const control_ = (slot: string) => `${id}-${key}-${slot}`;
        const dirty = (...keys: string[]) => keys.some((item) => Object.hasOwn(row.cells, item)) || !saved;
        const revert = (...keys: string[]) => saved && keys.some((item) => Object.hasOwn(row.cells, item)) ? <button type="button" className="cap-revert" disabled={disabled}
          onClick={() => setCells(index, Object.fromEntries(keys.map((item) => [item, (base?.cells[item] as SettingsV2Scalar | undefined) ?? null])))}>Revert</button> : null;
        const result = target === "off" ? "result off" : target === "inherited" ? "result inherited" : `result to ${destinationLabel(target).split(" · ")[0]}`;
        const promptSaved = base?.cells.prompt;
        return <li className="cap-item" key={key} id={control_("row")} data-dirty={!saved || Object.keys(row.cells).length > 0 || undefined}>
          <div className="cap-item-row" data-open={open || undefined}>
            <div className="cap-item-id"><button id={control_("open")} type="button" className="settings-button is-ghost" aria-expanded={open} aria-controls={control_("body")}
              onClick={() => setOpened(open ? undefined : key)}><Icon name="chevron" size={12} className="cap-tree-chevron" />{name}</button></div>
            <span className="cap-item-summary"><SourceChip source="config" /><EndpointFacts path={typeof cells.path === "string" ? cells.path : undefined} rest={`${answerWords[mode ?? defaultMode]} · ${result}`} /></span>
            <span className="cap-item-state" data-tone="quiet">{!saved ? "New" : enabled ? undefined : "Off"}</span>
            <div className="cap-item-actions cap-route-actions"><button type="button" className="settings-button is-ghost cap-drawn" disabled={disabled} aria-label={`Remove ${name}`}
              onClick={() => {
                const last = rows.length === 1 && folder.every((item) => item.runOnly) && external.every((item) => item.runOnly);
                persist(rows.filter((_, i) => i !== index));
                announce(`${name} removed.${saved ? " Restore is available until you save." : ""}${last ? ` Removing the last endpoint brings back the built-in one: ${BUILT_IN_PATH} ${returns}` : ""}`);
                if (saved) focus(row.handle!, "restore"); else focus("add", "add");
              }}><Icon name="close" size={14} strokeWidth={2} /></button></div>
          </div>
          {open && <div className="cap-item-body" id={control_("body")}>
            <div className="cap-v2-cell"><label htmlFor={saved ? undefined : control_("name")}>Endpoint</label><div>{saved ? <div className="cap-fixed-cell"><code>{name}</code>
              <p className="settings-row-note">Fixed after the first save. To rename it, remove this endpoint and add a new one.</p></div>
              : <><Text id={control_("name")} disabled={disabled} maxLength={64} spellCheck={false} autoComplete="off" placeholder="harbor-intake" value={typeof cells.name === "string" ? cells.name : ""}
                onChange={(event) => { const value = event.currentTarget.value; if (/^[A-Za-z0-9._-]{0,64}$/u.test(value)) setCells(index, { name: value || null }); }} />
                <p className="settings-row-note">Letters, digits, dots, hyphens and underscores. Fixed after the first save.</p></>}</div></div>
            <div className="cap-v2-cell" data-dirty={dirty("enabled") || undefined}><label htmlFor={control_("enabled")}>Accepting requests</label><div>
              <Checkbox id={control_("enabled")} value={enabled} disabled={disabled} set={(on) => setCells(index, { enabled: on })} /></div>
              <div className="cap-v2-aside">{revert("enabled")}</div></div>
            <div className="cap-v2-cell" data-dirty={dirty("path") || undefined}><label htmlFor={control_("path")}>Path</label><div>
              <Text id={control_("path")} disabled={disabled} maxLength={255} spellCheck={false} autoComplete="off" placeholder="/hooks/harbor" aria-describedby={control_("path-note")}
                value={typeof cells.path === "string" ? cells.path : ""} onChange={(event) => setCells(index, { path: event.currentTarget.value || null })} />
              <p id={control_("path-note")} className="settings-row-note">Literal segments only, such as <code>/hooks/harbor</code>: letters, digits, dots, hyphens, underscores and tildes. Paths are matched without regard to case.{saved && typeof base?.cells.name !== "string" ? " This endpoint’s name comes from the path’s last segment, so keep that segment." : ""}</p></div>
              <div className="cap-v2-aside">{revert("path")}</div></div>
            <div className="cap-v2-cell" data-dirty={dirty("mode") || undefined}><label htmlFor={control_("mode")}>Answer</label><div>
              <Select id={control_("mode")} disabled={disabled} value={mode ?? ""} onChange={(event) => { const value = event.currentTarget.value; setCells(index, { mode: value === "sync" || value === "async" ? value : null }); }}>
                <option value="">Default · {answerWords[defaultMode]}</option><option value="sync">{answerWords.sync}</option><option value="async">{answerWords.async}</option></Select>
              <p className="settings-row-note">{(mode ?? defaultMode) === "sync" ? "The caller gets the answer in the same request." : "The caller gets a request ID at once and looks up the answer later."}</p></div>
              <div className="cap-v2-aside">{revert("mode")}</div></div>
            <div className="cap-v2-cell" data-dirty={dirty("prompt") || undefined}><label htmlFor={control_("prompt")}>Prompt</label><div>
              <textarea className="settings-textarea" id={control_("prompt")} rows={3} disabled={disabled} maxLength={SETTINGS_V2_PROMPT_BYTES} value={typeof cells.prompt === "string" ? cells.prompt : ""}
                placeholder={typeof promptSaved === "object" && promptSaved !== null ? "Saved prompt is hidden. Enter text to replace it." : "Optional instructions placed before the request text"}
                onChange={(event) => { if (bytes(event.currentTarget.value) <= SETTINGS_V2_PROMPT_BYTES) setCells(index, { prompt: event.currentTarget.value || null }); }} />
              <p className="settings-row-note">Placed before the request’s own text. Review shows the prompt’s size, not its text.</p></div><div className="cap-v2-aside">{revert("prompt")}</div></div>
            <div className="cap-v2-cell" data-dirty={dirty("notify", "notifyConversationId") || undefined}><label htmlFor={control_("destination")}>Send the result to</label><div>
              <Select id={control_("destination")} disabled={disabled || (endpoints?.destinations === "collection-too-large" && target !== "off")} value={target} aria-describedby={control_("destination-note")}
                onChange={(event) => {
                  const choice = event.currentTarget.value;
                  if (choice === "inherited") setCells(index, { notify: base?.cells.notify as SettingsV2Scalar ?? null, notifyConversationId: null });
                  else if (choice === "off") setCells(index, { notify: null, notifyConversationId: null });
                  else setCells(index, { notify: true, notifyConversationId: choice });
                }}>
                {savedTarget === "inherited" && <option value="inherited">Inherited{endpoints?.inherited ? ` · ${minus(endpoints.inherited.label.replace(" · ", " "))}` : ""}</option>}
                <option value="off">Off</option>
                {target !== "off" && target !== "inherited" && !destinations.some(({ value }) => value === target) && <option value={target}>{destinationLabel(target)} · not listed</option>}
                {destinations.map(({ value, label: destination }) => <option key={value} value={value}>{minus(destination)}</option>)}
              </Select>
              <p id={control_("destination-note")} className="settings-row-note">{target === "inherited"
                ? endpoints?.inherited ? <><strong>Inherited, not pinned.</strong> {label} sends to the request’s own conversation when it can, otherwise to the only chat it is allowed to message. Choose a destination to pin it.</>
                  : <><strong>Inherited, not pinned.</strong> {label} sends to the request’s own conversation when it can; otherwise it can’t tell where this would go now, since it sends only when exactly one chat is allowed. Choose a destination to pin it.</>
                : endpoints?.destinations === "collection-too-large" ? reasons["collection-too-large"]
                : endpoints?.destinations === "unknown" ? `${label} hasn’t reported where it can send. Off is still available.`
                : target === "off" ? undefined : `Only chats and channels ${label} is allowed to message are listed. Nothing is sent to test it.`}</p></div>
              <div className="cap-v2-aside">{revert("notify", "notifyConversationId")}</div></div>
            <div className="cap-v2-cell" data-dirty={dirty("model", "effort") || undefined}><label htmlFor={control_("model")}>Model</label><div className="cap-cron-model">
              <RoutePicker id={control_("model")} empty={`${label}’s model`} catalog={catalog} used={new Map()} label="Model" disabled={disabled}
                route={typeof cells.model === "string" ? { model: cells.model, ...(typeof cells.effort === "string" ? { effort: cells.effort as AgentSettingsEffort } : {}) } : undefined}
                onModel={(model) => setCells(index, { model })} onEffort={typeof cells.model === "string" ? (effort) => setCells(index, { effort: effort ?? null }) : undefined} />
              {typeof cells.model === "string" && <button type="button" className="settings-button is-ghost cap-drawn" disabled={disabled} onClick={() => setCells(index, { model: null, effort: null })}>Use {label}’s model</button>}
              <p className="settings-row-note">A model or effort named in the request wins over this.</p></div>
              <div className="cap-v2-aside">{revert("model", "effort")}</div></div>
            <More title="Advanced" count={`1 setting${cells.maxRunMs !== undefined ? " · set" : ""}`}>
              <div className="cap-v2-cell" data-dirty={dirty("maxRunMs") || undefined}><label htmlFor={control_("run")}>Longest run</label><div>
                <Duration id={control_("run")} label="Longest run" value={cells.maxRunMs} disabled={disabled} set={(ms) => setCells(index, { maxRunMs: ms ?? null })} />
                <p className="settings-row-note">Empty uses the listener’s Longest run. Zero disables the run limit.</p></div><div className="cap-v2-aside">{revert("maxRunMs")}</div></div>
            </More>
          </div>}
        </li>;
      })}
      {!environment && removed.map((row) => {
        const name = endpointName(row.cells);
        return <li className="cap-item" data-dirty key={row.handle}><div className="cap-item-row is-removed"><s>{name}</s><span>Removed</span>
          <button id={`${id}-${row.handle}-restore`} type="button" className="settings-button cap-drawn" aria-label={`Restore ${name}`} disabled={disabled} onClick={() => {
            const index = stored.indexOf(row), next = [...rows];
            const before = next.findIndex(({ handle }) => stored.findIndex((entry) => entry.handle === handle) > index);
            next.splice(before < 0 ? next.length : before, 0, { handle: row.handle, cells: {} }); persist(next); announce(`${name} restored.`); focus(row.handle, "open");
          }}>Restore</button></div>
          {revealsBuiltin && <p className="settings-row-note cap-item-reason cap-endpoint-note"><strong>Removing the last endpoint brings back the built-in one.</strong> <code>{BUILT_IN_PATH}</code> {returns}</p>}</li>;
      })}
      {folder.map((row) => <LockedEndpointRow key={`folder:${row.runOnly ? "run" : "managed"}:${row.file ?? row.name}`} row={row} runOnly={row.runOnly === true} />)}
    </ul>
    {environment && <p className="settings-row-note cap-v2-reason"><strong>The endpoint list is set by the environment.</strong> <code>MONO_AGENT_WEBHOOK_ENDPOINTS_JSON</code> replaces the endpoints in the config file.{stored.length === 1 ? " The endpoint written there is kept but not used." : stored.length > 1 ? ` The ${stored.length} endpoints written there are kept but not used.` : ""} {listening ? "Folder endpoints still accept requests." : "Folder endpoints are still loaded."}</p>}
    {runOnly.has("list") && <p className="settings-row-note cap-v2-reason"><strong>Endpoint list: this run only.</strong> {RUN_ONLY}</p>}
    {runOnly.has("folder") && !showsFolderBinding && <p className="settings-row-note cap-v2-reason"><strong>Folder binding: this run only.</strong> {RUN_ONLY}</p>}
    {runOnly.size > 0 && <p className="settings-row-note cap-v2-reason"><strong>Two starts read different endpoints.</strong> Rows marked This run only are what a start from this shell uses; the other rows are what the next managed start uses. Both are checked.</p>}
    {endpoints?.folder === "unavailable" && <p className="settings-row-note cap-v2-reason"><strong>Folder endpoints could not be read.</strong> Run <code>mono-agent validate</code> in the agent folder.</p>}
    {field.unavailable && !environment && !legacy && <p className="settings-row-note cap-v2-reason"><Reason text={reasons[field.unavailable.code]} />{field.saved.state === "oversized" && ` ${field.saved.count} entries retained.`}</p>}
    <button id={`${id}-add-add`} type="button" className="settings-button is-ghost cap-drawn cap-add-trigger" disabled={disabled || rows.length >= SETTINGS_V2_MAX_ROWS}
      aria-describedby={legacy ? `${id}-legacy` : undefined} onClick={() => {
        const key = `new-${rows.length}`; persist([...rows, { cells: {} }]); setOpened(key);
        announce(`Endpoint added. ${rows.length + 1} endpoints in the config file.${builtin.length && rows.length === 0 ? ` It replaces the built-in ${BUILT_IN_PATH}.` : ""}`); focus(key, "name");
      }}><Icon name="new" size={14} />Add endpoint</button>
    {legacy && !external.some(({ source }) => source === "legacy") && <p id={`${id}-legacy`} className="settings-row-note cap-v2-reason"><Reason text={reasons["endpoint-legacy"]} /></p>}
    <span className="sr-only" role="status">{announcement}</span>
  </section>;
}

const webDestinations: Readonly<Record<string, string>> = { local: "This machine · no key", parallel: "Parallel’s hosted service", searxng: "This machine · no key",
  ollama: "Your Ollama address", codex: "ChatGPT subscription", keyless: "Public search engines · no key", duckduckgo: "duckduckgo.com · no key", startpage: "startpage.com · no key" };
const moveFocus = (id: string) => requestAnimationFrame(() => document.getElementById(id)?.focus());
const ActionIcon = ({ action, label, ...props }: { readonly action: "up" | "down" | "close"; readonly label: string } & Omit<ComponentProps<"button">, "type">) =>
  <button {...props} type="button" className="settings-button is-ghost cap-drawn" data-move={action === "up" ? -1 : action === "down" ? 1 : undefined} aria-label={label} title={label}><Icon name={action === "close" ? "close" : "chevron-down"} size={14} strokeWidth={2} /></button>;

function WebChain({ id, allowed, selected, disabled, isDefault, dirty, set, revert }: { readonly id: "tools.web.search.backend" | "tools.web.fetch.provider";
  readonly allowed: readonly string[]; readonly selected: readonly string[]; readonly disabled: boolean; readonly isDefault: boolean; readonly dirty: boolean;
  readonly set: (value: readonly string[] | undefined) => void; readonly revert: () => void }) {
  const prefix = useId();
  const [announcement, announce] = useState("");
  const options = allowed.filter((name) => !selected.includes(name));
  const search = id === "tools.web.search.backend";
  const noun = search ? "backend" : "provider";
  return <section className="cap-list cap-web-chain" aria-label={expandedLabels[id]} data-dirty={dirty || undefined}>
    <header><strong>{expandedLabels[id]} <small>{selected.length}</small></strong><span className="settings-row-note">Tried in this order. {search ? "Queries go to the first backend that answers." : "Fetch URLs go to the first provider that can return a page."}</span></header>
    <ol className="cap-list-items">{selected.map((name, index) => <li className="cap-item" key={name}><div className="cap-item-row">
      <span className="cap-item-id"><small>{index + 1}.</small> {settingsV2WebBackendLabel(name)}</span><span className="cap-item-summary">{webDestinations[name]}</span>
      <div className="cap-item-actions cap-route-actions">{([-1, 1] as const).map((delta) => {
        const direction = delta < 0 ? "up" : "down", to = index + delta;
        return <ActionIcon key={direction} id={`${prefix}-${name}-${direction}`} action={direction} label={`Move ${settingsV2WebBackendLabel(name)} ${direction}`} disabled={disabled || to < 0 || to >= selected.length} onClick={() => {
          const next = [...selected]; next.splice(to, 0, next.splice(index, 1)[0]!); set(next);
          announce(`${settingsV2WebBackendLabel(name)} moved to position ${to + 1} of ${next.length}.`);
          moveFocus(`${prefix}-${name}-${to + delta < 0 || to + delta >= next.length ? delta < 0 ? "down" : "up" : direction}`);
        }} />;
      })}<ActionIcon action="close" label={`Remove ${settingsV2WebBackendLabel(name)}`} disabled={disabled || selected.length <= 1} onClick={() => {
        set(selected.filter((id) => id !== name)); announce(`${settingsV2WebBackendLabel(name)} removed.`); moveFocus(`${prefix}-add`);
      }} /></div>
    </div></li>)}</ol>
    <div className="cap-web-chain-actions"><Select id={`${prefix}-add`} className="is-add" aria-label={`Add a ${noun}`} disabled={disabled || options.length === 0} value="" onChange={({ currentTarget }) => {
      if (!currentTarget.value) return;
      set([...selected, currentTarget.value]); announce(`${settingsV2WebBackendLabel(currentTarget.value)} added.`);
      if (options.length === 1) moveFocus(`${prefix}-${currentTarget.value}-up`);
    }}><option value="">Add a {noun}…</option>{options.map((name) => <option key={name} value={name}>{settingsV2WebBackendLabel(name)}</option>)}</Select>
    {isDefault ? <span className="cap-v2-aside">Default</span> : <button className="settings-button is-ghost cap-drawn" type="button" disabled={disabled} onClick={() => set(undefined)}>Use default order</button>}
    {dirty && <button className="cap-revert" type="button" disabled={disabled} onClick={revert}>Revert</button>}</div>
    <span className="sr-only" role="status">{announcement}</span>
  </section>;
}

// Keep unvalidated address text in the input only. Reject it before it enters
// the shared draft (and clear it from the input); paste never sends credentials.
function Endpoint({ id, value, disabled, set, ...props }: { readonly id: string; readonly value?: string | undefined; readonly disabled: boolean;
  readonly set: (value: string | undefined) => void; readonly placeholder?: string | undefined; readonly "aria-describedby"?: string | undefined }) {
  const ref = useRef<HTMLInputElement>(null);
  const [invalid, setInvalid] = useState(false);
  useLayoutEffect(() => { if (ref.current) ref.current.value = value ?? ""; }, [value]);
  return <><label className="cap-tap cap-text-wrap" onClick={activateBand}><input ref={ref} id={id} type="text" inputMode="url" maxLength={512} spellCheck={false} autoComplete="off"
    className="cap-drawn cap-input" disabled={disabled} placeholder={props.placeholder} aria-invalid={invalid || undefined}
    aria-describedby={invalid ? `${id}-invalid` : props["aria-describedby"]} onBlur={({ currentTarget }) => {
      const address = currentTarget.value;
      if (address) {
        try { parseSettingsV2Edit({ kind: "set", field: "tools.web.search.searxng.endpoint", value: address }); }
        catch { currentTarget.value = value ?? ""; setInvalid(true); return; }
      }
      setInvalid(false); if ((address || undefined) !== value) set(address || undefined);
    }} /></label>{invalid && <p className="settings-row-note is-danger" role="alert" id={`${id}-invalid`}>Address not kept. Use an HTTP(S) URL with no user name, password, query or fragment.</p>}</>;
}

const modelLabels: Readonly<Record<string, string>> = { name: "Model name", alias: "Alias", displayName: "Display name", enabled: "Enabled",
  "capabilities.tool_use": "Tool use", "capabilities.reasoning": "Reasoning", "capabilities.reasoning_mode": "Reasoning mode", "capabilities.reasoning_levels": "Reasoning levels",
  "capabilities.reasoning_disable_supported": "Can disable reasoning", "capabilities.vision": "Vision", "capabilities.json_mode": "JSON mode",
  "capabilities.context_window": "Context window", "capabilities.num_ctx": "Native context tokens", "capabilities.max_tokens": "Max output tokens",
  "capabilities.family": "Model family", "capabilities.advertised_capabilities": "Advertised capabilities", "pricing.input_per_million": "Input / million",
  "pricing.cached_input_per_million": "Cached input / million", "pricing.cache_write_per_million": "Cache write / million", "pricing.output_per_million": "Output / million" };
const providerLabels: Readonly<Record<string, string>> = { id: "Provider ID", type: "Type", baseUrl: "Address", enabled: "Enabled", trustPublicUrl: "Trust public address", maxAdvertisedModels: "Advertised model limit" };
const boundCopy = "Locked while a key is bound. Detach it in the owner terminal and restart before changing Type or Address, or removing this provider.";
function providerControl(id: string, key: string, label: string, kind: string | readonly string[], value: unknown, disabled: boolean,
  set: (value: SettingsV2Scalar | null) => void, note?: ReactNode) {
  const describe = note === undefined ? undefined : `${id}-note`;
  const props = { id, disabled, "aria-describedby": describe };
  return <div key={id} className="cap-v2-cell"><label htmlFor={id}>{label}</label><div>
    {kind === "endpoint" ? <Endpoint {...props} value={typeof value === "string" ? value : undefined} set={(v) => set(v ?? null)} placeholder="http://127.0.0.1:8080/v1" />
      : kind === "boolean" ? <Select {...props} value={value === undefined ? "" : String(value)} onChange={({ currentTarget }) => set(currentTarget.value === "" ? null : currentTarget.value === "true")}>
        <option value="">Default{key === "enabled" ? " · on" : ""}</option><option value="true">On</option><option value="false">Off</option></Select>
      : typeof kind !== "string" ? <Select {...props} value={typeof value === "string" ? value : ""} onChange={({ currentTarget }) => set(currentTarget.value || null)}>
        <option value="">Default</option>{kind.map((item) => <option key={item} value={item}>{choices[item] ?? item}</option>)}</Select>
      : kind === "effort-list" || kind === "advertised-list" ? <div id={id}><Tokens value={strings(value)} noun={kind === "effort-list" ? "reasoning level" : "capability"} disabled={disabled} describe={describe}
        {...(kind === "effort-list" ? { options: ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"] } : {})} set={set} />{value !== undefined && <button className="settings-button is-ghost cap-drawn" type="button" disabled={disabled} onClick={() => set(null)}>Use default</button>}</div>
      : <Text {...props} type={["integer", "positive", "price"].includes(kind) ? "number" : "text"} min={kind === "positive" || key === "maxAdvertisedModels" ? 1 : 0} step={kind === "price" ? "any" : 1}
        max={key === "maxAdvertisedModels" ? 200 : undefined} maxLength={512} value={typeof value === "string" || typeof value === "number" ? value : ""}
        onChange={({ currentTarget }) => {
          if (currentTarget.validity.badInput || currentTarget.validity.rangeUnderflow || currentTarget.validity.rangeOverflow) return;
          const next = kind === "price" && Number.isFinite(currentTarget.valueAsNumber) ? currentTarget.valueAsNumber : textDraft(currentTarget);
          if (next !== undefined || !currentTarget.value) set(next ?? null);
        }} />}
    {note && <p className="settings-row-note" id={describe}>{note}</p>}</div></div>;
}
const withCells = (base: SettingsV2ModelRow | undefined, row: SettingsV2ModelRowEdit) => {
  const values = { ...base?.cells };
  for (const [key, value] of Object.entries(row.cells)) { if (value === null) delete values[key]; else values[key] = value; }
  return values;
};
function changeCells(row: SettingsV2ModelRowEdit, base: SettingsV2ModelRow | undefined, key: string, value: SettingsV2Scalar | null) {
  const cells = { ...row.cells };
  if ((value ?? undefined) === base?.cells[key]) delete cells[key]; else cells[key] = value;
  return cells;
}

function DefinitionList<Edit extends SettingsV2ModelRowEdit>({ saved, rows, disabled, noun, set, render, title, blank, restore, agent = "The agent", foot, choose, compact }: {
  readonly choose?: (trigger: string, custom: () => void, collapseRows: () => void) => ReactNode; readonly compact?: boolean; readonly agent?: string; readonly foot?: ReactNode; readonly saved: readonly SettingsV2ModelRow[]; readonly rows: readonly Edit[]; readonly blank: () => Edit; readonly restore: (handle: string) => Edit;
  readonly disabled: boolean; readonly noun: "provider" | "model"; readonly set: (rows: readonly Edit[]) => void;
  readonly title?: string; readonly render: (base: SettingsV2ModelRow | undefined, row: Edit, key: string, disabled: boolean, update: (row: Edit) => void) => ReactNode }) {
  const prefix = useId();
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set());
  const [announcement, announce] = useState("");
  const label = (cells: SettingsV2ModelRow["cells"]) => String(cells[noun === "provider" ? "id" : "name"] ?? `New ${noun}`);
  const removed = saved.filter(({ handle }) => !rows.some((row) => row.handle === handle));
  const add = () => {
    const key = `new-${rows.length}`; set([...rows, blank()]); setOpened((old) => new Set([...old, key])); announce(`New ${noun} added.`);
    moveFocus(`${prefix}-${key}-${noun === "provider" ? "id" : "name"}`);
  };
  return <section className={`cap-list cap-definitions cap-${noun}-list`} aria-label={title ?? "Provider definitions"}>
    {title && <header><strong>{title} <small>{rows.length}</small></strong></header>}
    <ul className="cap-list-items">{rows.map((row, index) => {
      const base = saved.find(({ handle }) => handle === row.handle), key = row.handle ?? `new-${index}`;
      const id = `${prefix}-${key}`, cells = withCells(base, row), name = label(cells), title = cells.displayName ?? cells.baseUrl ?? (cells.type && choices[String(cells.type)]);
      const provider = noun === "provider" ? base as SettingsV2Row | undefined : undefined;
      if (compact && base && !provider?.afterRestart && !Object.keys(row.cells).length && !("models" in row)) return null;
      const preset = noun === "provider" && (compact || !base) ? providerPreset(name) : undefined;
      const expanded = opened.has(key);
      // Presets have no setup form. Existing definitions stay editable in
      // Capabilities, and an intentional custom override keeps its editor.
      const presetOnly = preset && !expanded && (base || Object.keys(row.cells).length === 1 && !("models" in row));
      const status = !base ? "New" : provider?.afterRestart ? "After restart" : cells.enabled === false ? "Off" : provider?.credentialBound ? "Key bound" : undefined;
      return <li key={key} className="cap-item" data-dirty={!base || Object.keys(row.cells).length > 0 || "models" in row || undefined}><div className="cap-item-row" data-open={expanded || undefined}>
        <div className="cap-item-id">{presetOnly ? <strong>{preset.name}</strong> : <button className="settings-button is-ghost" id={`${id}-toggle`} type="button" aria-expanded={expanded} aria-controls={`${id}-body`} onClick={() => setOpened((old) => {
          const next = new Set(old); if (expanded) next.delete(key); else next.add(key); return next;
        })}><Icon name="chevron" size={12} className="cap-tree-chevron" />{preset?.name ?? name}</button>}</div>
        <span className="cap-item-summary">{typeof title === "string" && title}</span>{status && <span className="cap-item-state" data-tone={status === "Key bound" || status === "Off" ? "quiet" : undefined}><i aria-hidden="true" />{status}</span>}
        <div className="cap-item-actions cap-route-actions">{(!compact || !base) && <ActionIcon action="close" label={`Remove ${preset?.name ?? name}`} disabled={disabled || provider?.credentialBound === true || base?.opaque === true}
          onClick={() => { if (!base && noun === "provider") setOpened(new Set()); set(rows.filter((_, n) => n !== index)); announce(`${name} removed.`); moveFocus(base ? `${id}-restore` : `${prefix}-add`); }} />}</div>
      </div>
      {!presetOnly && provider?.credentialBound && !expanded && <p className="settings-row-note cap-item-reason cap-v2-reason"><Reason text={boundCopy} /></p>}
      {!presetOnly && base?.opaque && <p className="settings-row-note cap-item-reason cap-v2-reason"><Reason text="Retained settings. This row can’t be removed here; unrecognized values stay in the file." /></p>}
      {!compact && provider?.afterRestart && <p className="settings-row-note cap-item-reason cap-v2-reason"><Reason text={`Not in Model routes yet. ${agent} loads this provider when it next starts.`} /></p>}
      {expanded && <div id={`${id}-body`} className="cap-item-body">{render(base, row, id, disabled, (next) => set(rows.map((item, n) => n === index ? next : item)))}</div>}</li>;
    })}{removed.map((row) => <li className="cap-item" data-dirty key={row.handle}><div className="cap-item-row is-removed"><s>{label(row.cells)}</s><span>Removed</span>
      <button id={`${prefix}-${row.handle}-restore`} type="button" className="settings-button cap-drawn" aria-label={`Restore ${label(row.cells)}`} disabled={disabled} onClick={() => {
        set([...rows, restore(row.handle)]); announce(`${label(row.cells)} restored.`); moveFocus(compact ? `${prefix}-add` : `${prefix}-${row.handle}-toggle`);
      }}>Restore</button></div></li>)}</ul>
    <div className="cap-list-foot">{choose ? choose(`${prefix}-add`, add, () => setOpened(new Set())) : <button id={`${prefix}-add`} type="button" className="settings-button is-ghost cap-drawn cap-add-trigger" disabled={disabled || rows.length >= SETTINGS_V2_MAX_ROWS} onClick={add}>
      <Icon name="new" size={14} />Add {noun}</button>}{foot}</div><span className="sr-only" role="status">{announcement}</span>
  </section>;
}

export function ProviderRows({ field, editor, disabled, providerLink, label, compact = false }: { readonly compact?: boolean; readonly label: string; readonly field: SettingsV2Projection; readonly editor: AgentSettingsEditor; readonly disabled: boolean; readonly providerLink: ReactNode }) {
  const saved = collection(field.saved);
  const defaults = saved.map(({ handle }) => ({ handle, cells: {} }));
  const draft = editor.expanded.providers;
  const disabledPicker = disabled || (field.saved.state !== "unset" && field.saved.state !== "value");
  const rows = draft?.kind === "rows" ? draft.rows : defaults;
  const persist = (next: readonly SettingsV2RowEdit[]) => {
    const ordered = [...saved.flatMap(({ handle }) => next.filter((row) => row.handle === handle)), ...next.filter(({ handle }) => handle === undefined)];
    editor.changeExpanded("providers", JSON.stringify(defaults) === JSON.stringify(ordered) ? undefined : { field: "providers", kind: "rows", rows: ordered });
  };
  return <>{!compact && <p className="settings-row-note">Changes apply when {label} next starts. Add a provider and restart before choosing its models in Model routes.</p>}
    {draft && <p className="settings-row-note" role="status">Review and save your changes, then restart {label}. After restart, choose Authenticate on Providers if prompted.</p>}
    {providerLink && <div className="cap-links">{providerLink}</div>}
    <DefinitionList<SettingsV2RowEdit> blank={() => ({ cells: {} })} restore={(handle) => ({ handle, cells: {} })} saved={saved} rows={rows} disabled={disabled} noun="provider" set={persist} agent={label} compact={compact}
      choose={(trigger, custom, collapseRows) => <AddProvider trigger={trigger} label={label} saved={saved} rows={rows} persist={(next) => { collapseRows(); persist(next); }} editor={editor} disabled={disabledPicker} custom={custom} />}
      foot={draft && <button className="cap-revert" type="button" disabled={disabled} onClick={() => editor.changeExpanded("providers")}>Revert</button>}
      render={(base, edit, id, disabled, update) => {
        const provider = base as SettingsV2Row | undefined, row = edit as SettingsV2RowEdit;
        const cells = withCells(base, row), providerId = String(cells.id ?? ""), intrinsic = providerId === "ollama" || providerId === "lmstudio";
        const builtin = provider?.builtin || (!provider && providerPreset(providerId) !== undefined && !intrinsic);
        const bound = provider?.credentialBound === true;
        const editCell = (key: string, value: SettingsV2Scalar | null) => update({ ...row, cells: changeCells(row, base, key, value) });
        const control = (key: keyof typeof SETTINGS_V2_FIELDS.providers[2]["keys"], lock = false, note?: ReactNode) => providerControl(`${id}-${key}`, key, providerLabels[key]!, SETTINGS_V2_FIELDS.providers[2].keys[key], cells[key], disabled || lock, (value) => editCell(key, value), note);
        const modelDefaults = provider?.models?.map(({ handle }) => ({ handle, cells: {} })) ?? [];
        return <>{base ? <div className="cap-v2-cell"><strong>Provider ID</strong><div><code>{providerId || "Unavailable"}</code><p className="settings-row-note">Fixed after the first save.</p></div></div>
          : control("id", false, "Lowercase letters, digits and hyphens. Fixed after the first save.")}
          {control("type", bound || !!builtin || intrinsic, intrinsic ? `Built-in local type: ${choices[providerId]}.` : builtin ? "Pi owns the endpoint for this provider. You can narrow its catalog." : undefined)}
          {control("baseUrl", bound || !!builtin || !!provider?.addressUnavailable, provider?.addressUnavailable || bound ? <>
            {bound && <Reason text={boundCopy} />}{provider?.addressUnavailable && <>{bound && " "}This saved address is hidden. Correct it in the owner terminal.</>}
            </> : builtin ? "Pi owns this address." : "Public endpoints require HTTPS and explicit trust. Never put a key in an address.")}
          {control("enabled")}{control("trustPublicUrl", !!builtin)}{control("maxAdvertisedModels")}
          {!builtin && (base || !intrinsic) && <More title={bound ? "Key set in terminal" : "Set up in terminal"} count=""><p className="settings-row-note">In the agent folder, put the key in <code>.env</code> (or the configured environment file) and set this provider’s <code>apiKeyEnv</code> to the variable’s name. Then restart {label}. To move or remove the provider later, remove its <code>apiKeyEnv</code> and any old inline <code>apiKey</code> first, then restart. Keys are never shown here and are not part of Undo.</p></More>}
          {provider?.modelsUnavailable ? <p className="settings-row-note"><Reason text={reasons[provider.modelsUnavailable]} /></p> : <DefinitionList<SettingsV2ModelRowEdit> blank={() => ({ cells: {} })} restore={(handle) => ({ handle, cells: {} })} saved={provider?.models ?? []} rows={row.models ?? modelDefaults} noun="model" title="Models" disabled={disabled}
            set={(models) => {
              const ordered = [...modelDefaults.flatMap(({ handle }) => models.filter((model) => model.handle === handle)), ...models.filter(({ handle }) => handle === undefined)];
              const { models: _prior, ...rest } = row;
              update(JSON.stringify(modelDefaults) === JSON.stringify(ordered) ? rest : { ...rest, models: ordered });
            }} render={(baseModel, model, modelId, disabled, patchModel) => {
              const values = withCells(baseModel, model);
              const keys = SETTINGS_V2_FIELDS.providers[2].models;
              const controls = (advanced: boolean) => (Object.keys(keys) as (keyof typeof keys)[]).filter((key) => key.includes(".") === advanced).map((key) => providerControl(`${modelId}-${key}`, key, modelLabels[key]!, keys[key], values[key], disabled || key === "name" && baseModel?.opaque === true,
                (value) => patchModel({ ...model, cells: changeCells(model, baseModel, key, value) }),
                key === "name" && baseModel?.opaque ? "Retained metadata locks the model name. Edit the model in the agent folder to rename it." : undefined));
              const setCount = Object.keys(values).filter((key) => key.includes(".")).length;
              return <>{controls(false)}<More title="Capabilities and pricing" count={`16 settings${setCount ? ` · ${setCount} set` : ""}`}>{controls(true)}</More></>;
            }} />}
        </>;
      }} /></>;
}

export function SandboxSummary({ value, label, preview = false }: { readonly value: SettingsV2Sandbox; readonly label: string; readonly preview?: boolean }) {
  const retained = value.effective === "native" && (value.loadedMode ?? value.configured) === "off" && value.retainedJobs > 0;
  const effective = { native: retained ? "Native sandbox, workspace only" : "Native sandbox", off: "None", blocked: "Commands blocked", "unsafe-host-process": "Unprotected", unprobed: preview ? "Native sandbox" : "Native sandbox not yet checked" }[value.effective];
  const explanation = { native: retained ? <><strong>Retained ProcessJobs protection still applies.</strong> {value.retainedJobs} protected job {value.retainedJobs === 1 ? "folder keeps" : "folders keep"} commands sandboxed while Protection is Off.</>
    : preview ? "Commands run inside the sandbox with the reviewed network and folders."
      : "Commands run inside the sandbox using the settings loaded on the last start.", off: `Commands run directly on the host with ${label}’s own permissions.`,
    blocked: `The sandbox can’t start, and ${label} stops a command rather than run it unprotected.`,
    "unsafe-host-process": "The sandbox can’t start, so commands run directly on the host.", unprobed: preview ? `Checked when ${label} next starts; this review does not start the sandbox.` : `The console hasn’t verified sandbox availability for ${label}.` }[value.effective];
  return <div className="cap-v2-cell cap-effective" role="status"><strong>{preview ? "After restart" : "In effect"}</strong><div><strong className="cap-live" data-effect={value.effective}><i aria-hidden="true" />{effective}</strong>
    <p className="settings-row-note">{explanation}</p></div></div>;
}
function formatSocket(address: string, port: number): string {
  return `${address.includes(":") && !address.startsWith("[") ? `[${address}]` : address}:${port}`;
}
export function ListenerInEffect({ projection, label, bindDraft }: { readonly projection: SettingsV2ListenerProjection | undefined; readonly label: string; readonly bindDraft: boolean }) {
  const running = projection?.inEffect, saved = projection?.saved, loaded = projection?.loaded;
  const state = running?.state ?? "unknown";
  const changed = saved && loaded ? (Object.keys(saved) as (keyof typeof saved)[]).filter((key) => saved[key] !== loaded[key]) : [];
  const keys = { enabled: "On", host: "Address", port: "Port", allowNonLoopback: "Other machines", bearerRequired: "Bearer", basePath: "Path", modelId: "Model name",
    defaultMode: "Answer", retentionMs: "Retention", maxStoredRequests: "Stored requests", maxRunMs: "Longest run", maxAttachmentBytes: "Largest attachment" };
  const description = (key: keyof typeof keys) => {
    const value = saved?.[key];
    return key === "enabled" ? value ? "on" : "off" : key === "bearerRequired" ? value ? "bearer required" : "no bearer required"
      : key === "allowNonLoopback" ? value ? "other machines allowed" : "other machines not allowed"
        : `${keys[key]}: ${key === "port" && value === 0 ? "Automatic" : key === "maxAttachmentBytes" && typeof value === "number" ? `${value / 1_000_000} MB`
          : (key === "retentionMs" || key === "maxRunMs") && typeof value === "number" ? (key === "maxRunMs" ? runLimitDisplay(value) : durationDisplay(value)) : String(value ?? "Not set")}`;
  };
  const validate = <code>mono-agent validate</code>;
  const reason = running?.state === "listening" ? `${running.loopback ? "This machine only." : "Other machines can connect."} ${running.bearerRequired ? "Every request must carry the bearer." : "No bearer is asked for."}`
    : running?.state === "refused" ? running.reason === "bearer-required" && projection?.bearer === "not-set"
      ? `${label} did not open it: another address is set, and no bearer is stored.`
      : running.reason === "bearer-setup-unfinished" ? "Bearer setup is unfinished. Confirm the bearer or keep the listener disabled."
        : <>The listener did not open. Check the saved address and bearer, or run {validate} in the owner terminal.</>
    : running?.state === "not-bound" ? running.reason === "trigger-inputs" ? <>Webhook endpoint inputs need attention. Run {validate} in the agent folder.</>
      : running.reason === "config-invalid" ? <>The listener configuration is invalid. Run {validate} in the agent folder.</>
      : running.reason === "bind-failed" ? "The listener could not bind. Check the address and port in the owner terminal."
      : running.reason === "no-endpoints" ? "No Webhook endpoints are enabled."
      : saved?.enabled ? `Saved on. It opens when ${label} next starts.` : "The listener is off."
    : `This ${label} has not reported where the listener is bound. Check again after it restarts.`;
  return <div className="cap-v2-cell cap-listener-effect"><strong>In effect</strong><div>
    <strong className="cap-listener-state" data-state={state}>{running?.state === "listening" ? `Listening on ${formatSocket(running.address, running.port)}`
      : state === "not-bound" ? "Not bound" : state === "refused" ? "Refused" : "Unknown"}</strong>
    <p className="settings-row-note">{reason}</p>
    {running?.state === "listening" && running.bearerRequired && projection?.bearer === "this-run-only" && <p className="settings-row-note">This bearer is only in the running process. The next start needs it in the agent folder or the environment it starts with.</p>}
    {running?.state === "listening" && bindDraft && <p className="settings-row-note">This is the running listener. The address below applies when {label} next starts.</p>}
    {running?.state === "listening" && changed.length > 0 && <><p className="settings-row-note"><strong>Saved settings differ from the running listener.</strong> They apply when {label} next starts.</p>
      <p className="settings-row-note"><strong>Saved:</strong> {changed.map(description).join(" · ")}.</p></>}
  </div></div>;
}
export function TelegramWatchdogInEffect({ loadedMs, saved }: { readonly loadedMs: number; readonly saved: SettingsV2Value | undefined }) {
  const savedMs = saved?.state === "unset" ? defaultPollWatchdogMs : saved?.state === "value" ? saved.value : undefined;
  return <div className="cap-v2-cell"><strong>In effect</strong><div>
    <strong>Polling watchdog: {pollWatchdogDisplay(loadedMs)}</strong>
    {typeof savedMs === "number" && savedMs !== loadedMs && <p className="settings-row-note">Saved: {pollWatchdogDisplay(savedMs)}. Applies after restart.</p>}
  </div></div>;
}
const unsafeFolder = "Folder not found, or not safe to read. Create it in the agent folder first; nothing is created from here.";
const oversizedFolder = "Folder is too large to review. Keep at most 64 Markdown files, 64 KiB per file, and 1 MiB total.";
const externalFolderUnsafe = "The folder it names was not found, or is not safe to read. Fix it in the owner terminal.";
const folderName = (id: "cron.dir" | "webhook.dir") => id === "cron.dir" ? "cron" : "webhook";
const folderNoun = (id: "cron.dir" | "webhook.dir") => id === "cron.dir" ? "job" : "endpoint";
const folderOverride = (start: SettingsV2FolderStart) => start.source === "environment" || start.source === "host";
function folderFiles(count: number, id: "cron.dir" | "webhook.dir", where = "") {
  const noun = folderNoun(id);
  return count === 0 ? `No ${noun} files yet.` : `${count} ${noun} ${count === 1 ? "file" : "files"} found${where}.`;
}
function folderText(start: SettingsV2FolderStart, id: "cron.dir" | "webhook.dir", label: string) {
  if (start.state === "unsafe") return folderOverride(start) ? externalFolderUnsafe : unsafeFolder;
  if (start.state === "oversized") return oversizedFolder;
  if (start.state === "missing") return <>No <code>{folderName(id)}/</code> folder yet, so there are no folder {folderNoun(id)}s.</>;
  return <>Inside {label}'s agent folder. {folderFiles(start.count!, id)}{start.count !== 0 && " The files are written and edited there."}</>;
}

function RunOnlyTriggerFolder({ shell, managed, saved, id, label }: { readonly shell: SettingsV2FolderStart; readonly managed: SettingsV2FolderStart;
  readonly saved: string; readonly id: "cron.dir" | "webhook.dir"; readonly label: string }) {
  const shellOverride = folderOverride(shell), managedOverride = folderOverride(managed);
  const selected = shell.source === "environment" ? "The environment names another folder for this run" : "The host names another folder for this run";
  const winner = managedOverride ? (managed.source === "host" ? "the folder named by the host" : "the folder named by its own environment")
    : managed.source === "default" ? "the default folder" : "the saved folder";
  return <p className={shell.state === "unsafe" && !shellOverride ? "cap-error" : "settings-row-note"}><strong>This run only.</strong>{" "}
    {shellOverride ? <>{selected}, so <s>{saved || folderName(id)}</s> is not used. {shell.state === "found" ? folderFiles(shell.count!, id, " there") : folderText(shell, id, label)}</>
      : <>This run uses {shell.source === "default" ? "the default folder" : "the saved folder"}. {folderText(shell, id, label)}</>}{" "}
    The next managed start uses {winner}.
  </p>;
}

export function TriggerFolder({ field, id, label, editor, locked }: { readonly field: SettingsV2Projection; readonly id: "cron.dir" | "webhook.dir";
  readonly label: string; readonly editor: Pick<AgentSettingsEditor, "expanded" | "expandedIssues" | "changeExpanded">; readonly locked: boolean }) {
  const [replacing, replace] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const b = field.folderBinding!, start = b.managed;
  const draft = editor.expanded[id];
  const saved = field.saved.state === "value" ? String(field.saved.value) : "";
  const text = draft?.kind === "set" ? String(draft.value) : draft?.kind === "unset" || replacing ? "" : saved;
  const issue = editor.expandedIssues.find((i) => i.field === id);
  const managedOverride = folderOverride(start);
  const disable = locked || field.unavailable !== undefined || managedOverride;
  const danger = !managedOverride && (issue !== undefined || draft === undefined && !replacing && start.state === "unsafe");
  const control = `agent-setting-${id}`;
  const set = (raw: string) => editor.changeExpanded(id, raw.trim() ? { kind: "set", field: id, value: raw } : { kind: "unset", field: id });
  const slot = draft?.kind === "unset" ? "Default" : draft || replacing ? undefined
    : start.source === "environment" ? "Environment" : start.source === "host" ? "Host override"
      : field.unavailable ? "Unavailable" : field.saved.state === "unset" ? "Default" : undefined;
  const managedNote = managedOverride ? <>
    {start.source === "host" ? <><strong>Set by the host.</strong> It wins over the config file and the environment.</>
      : <><strong>Set by the environment.</strong> {start.environment === undefined ? "The environment" : <code>{start.environment}</code>} wins over the config file. Change it in the owner terminal.</>}
  </> : undefined;
  return <div id={control} className="cap-v2-cell cap-trigger-folder" data-dirty={draft !== undefined || undefined}>
    <label htmlFor={`${control}-input`}>{expandedLabels[id]}</label>
    <div><Text ref={input} id={`${control}-input`} type="text" spellCheck={false} autoComplete="off"
      aria-describedby={`${control}-note`} aria-invalid={danger || undefined} data-overridden={managedOverride && saved !== "" || undefined}
      readOnly={disable || b.kept === true && !replacing && draft === undefined} value={text}
      placeholder={replacing ? "Folder in the agent folder" : folderName(id)}
      onChange={(event) => set(event.currentTarget.value)} />
      <div id={`${control}-note`} className={danger ? "cap-error" : "settings-row-note"}>
        {managedOverride ? <><p>{managedNote}</p>
          <p>{start.state === "found" ? folderFiles(start.count!, id, " in the folder it names") : folderText(start, id, label)}
            {saved !== "" && <> <code>{saved}</code> is kept in the config file but not used.</>}</p></>
          : issue ? expandedIssueContent(issue) : draft?.kind === "unset" ? <>The next start uses <code>{folderName(id)}/</code>.</>
            : draft || replacing ? "Use an existing folder relative to the agent folder. Review checks it before saving."
              : b.kept && start.state === "found" && start.source === "config" ? <><strong>Kept as written.</strong> {b.outside ? `It points outside ${label}'s agent folder. Replace it with a folder inside it, or use the default.` : "It is not a relative folder binding. Use a relative folder inside the agent folder, or use the default."}</>
                : folderText(start, id, label)}
      </div>
      {field.unavailable?.code === "durable-env-unavailable" && <p className="settings-row-note">{expandedIssueText["durable-env-unavailable"]}</p>}
      {b.shell && <RunOnlyTriggerFolder shell={b.shell} managed={start} saved={saved} id={id} label={label} />}
    </div>
    <div className="cap-v2-aside">
      {!disable && b.kept && !replacing && draft === undefined && <button className="cap-revert" type="button" onClick={() => {
        replace(true); requestAnimationFrame(() => input.current?.focus());
      }}>Replace</button>}
      {!disable && (text || field.saved.state !== "unset") && draft?.kind !== "unset" && <button className="settings-button is-ghost cap-drawn" type="button"
        aria-label={`Use default for ${expandedLabels[id]}`} onClick={() => { replace(false); set(""); }}>Use default</button>}
      {slot && <span>{slot}</span>}
      {!disable && (draft || replacing) && <button className="cap-revert" type="button" onClick={() => { replace(false); editor.changeExpanded(id); }}>Revert</button>}
    </div>
  </div>;
}

export function ExpandedCapability({ capability, snapshot, editor, catalog, label, memoryMode, jump, providerLink, channelKeys, endpoints }: { readonly capability: SettingsV2Capability; readonly snapshot: SettingsV2Snapshot;
  readonly editor: AgentSettingsEditor; readonly catalog: SettingsCatalog; readonly label: string; readonly memoryMode?: string; readonly jump: (target: NonNullable<SettingsV2Unavailable["target"]>) => void; readonly providerLink?: ReactNode; readonly channelKeys?: ReactNode;
  /** The Webhook endpoints group, when this agent offers it; its rows are shown inside the Webhook node. */
  readonly endpoints?: SettingsV2Snapshot | undefined }) {
  const [toolSelection, setToolSelection] = useState(false);
  const [addressMode, chooseAddress] = useState(false);
  const [portMode, choosePort] = useState(false);
  const fields = snapshot.fields.filter((field) => SETTINGS_V2_FIELDS[field.id][1] === capability);
  const resolved = (id: SettingsV2Field) => {
    const edit = editor.expanded[id];
    return edit?.kind === "set" ? edit.value : edit?.kind === "unset" ? undefined : scalar(snapshot.fields.find((field) => field.id === id)?.saved ?? { state: "unset" });
  };
  const search = strings(resolved("tools.web.search.backend") ?? ["parallel", "ollama"]);
  const visibleWebField = ({ id, saved }: SettingsV2Projection) => saved.state !== "unset" || editor.expanded[id] !== undefined
    || (id.includes(".ollama.") ? search.includes("ollama") : id.includes(".searxng.") ? search.includes("searxng") : id.includes(".codex.") ? search.includes("codex") : true);
  const visibleSearchFields = fields.filter(visibleWebField);
  const protectedOff = (resolved("sandbox.mode") ?? snapshot.sandbox?.configured) === "off";
  const network = resolved("sandbox.network.mode");
  const backend = resolved("tools.computerUse.backend");
  const channel = capability === "telegram" || capability === "slack" ? capability : undefined;
  const listener = isSettingsV2Listener(capability) ? capability : undefined;
  const listenerPrefix = listener === "webhook" ? "webhook" : "openaiApi";
  const listenerHost = resolved(`${listenerPrefix}.host`);
  const otherAddress = addressMode || !listenerLoopback(listenerHost);
  const listenerSetup = snapshot.listener;
  const bearerLocked = listenerSetup?.durableBearer !== true;
  const permissionField = `${listenerPrefix}.allowNonLoopback` as const;
  const bindDraft = ["host", "port", "allowNonLoopback"].some((field) => editor.expanded[`${listenerPrefix}.${field}` as SettingsV2Field] !== undefined);
  const allField = channel === "telegram" ? "telegram.allowAllChats" : "slack.allowAllChannels";
  const audienceField = channel === "telegram" ? "telegram.allowedChatIds" : "slack.allowedChannelIds";
  const all = resolved(allField) === true;
  const audience = strings(resolved(audienceField));
  const [reactionSelection, setReactionSelection] = useState(false);
  const quietFields = ["telegram.quietHours.start", "telegram.quietHours.end", "telegram.quietHours.timezone"] as const;
  const quiet = quietFields.some((id) => resolved(id) !== undefined);
  const setup = snapshot.channelSetup;
  const activation = setup?.activation;
  const activationOwner = fields.find(({ id }) => id === `${channel}.enabled`)?.environment;
  const channelEnabled = channel === undefined ? undefined : resolved(`${channel}.enabled`);
  const recoveryChoices = setup?.confirmStoredTokens === undefined ? [["finish", "Finish setup"], ["keep-disabled", "Keep disabled"]] as const
    : [...(setup.confirmStoredTokens ? [["confirm-stored-tokens", "Confirm stored tokens"]] as const : []),
        ...(setup.clearWithoutConfig && channel !== undefined ? [["keep-disabled", channelEnabled === false ? "Keep disabled" : "Clear setup hold"]] as const : [])];
  const savedAudience = strings(scalar(fields.find(({ id }) => id === audienceField)?.saved ?? { state: "unset" }));
  const onlyDefaultChanged = channel === "slack" && savedAudience.length === audience.length && savedAudience[0] !== audience[0] && savedAudience.every((id) => audience.includes(id));
  const dirtyAudience = editor.expanded[allField] !== undefined || (!onlyDefaultChanged && editor.expanded[audienceField] !== undefined);
  const locked = !editor.canSubmit || editor.saving || editor.flight !== undefined || editor.drift;
  const folderId = capability === "cron" ? "cron.dir" : "webhook.dir";
  const folder = editor.groups.find(({ group }) => group === "trigger-folders")?.fields.find(({ id }) => id === folderId);
  const folderRow = folder?.folderBinding === undefined ? null : <TriggerFolder key={folderId} field={folder} id={folderId} label={label} editor={editor} locked={locked} />;
  const endpointsField = endpoints?.fields.find(({ id }) => id === "webhook.endpoints");
  const render = (field: SettingsV2Projection) => {
    const id = field.id, kind = SETTINGS_V2_FIELDS[id][2], value = resolved(id);
    const controlId = `agent-setting-${id}`;
    const helpId = `${controlId}-reason`;
    const protectedControl = id.startsWith("sandbox.") && id !== "sandbox.mode" && id !== "sandbox.fallback";
    const authoredUnavailable = field.unavailable?.code === "needs-audience" && (all || audience.length > 0) ? undefined : field.unavailable;
    const unavailable = protectedControl ? protectedOff ? { code: "protection-off" as const } : field.unavailable?.code === "protection-off" ? undefined : field.unavailable : authoredUnavailable;
    const renderUnsupported = id === "tools.web.fetch.render" && unavailable?.code === "path-platform-unsupported";
    const bindRow = listener !== undefined && id === permissionField;
    const bindLocked = bindRow && bearerLocked && value !== true;
    const refusedWithoutBearer = bindRow && value === true && bearerLocked && listenerSetup?.inEffect.state === "refused" && listenerSetup.inEffect.reason === "bearer-required";
    const enableHeld = listener !== undefined && id === `${listenerPrefix}.enabled` && listenerSetup?.pending !== undefined && value !== true;
    const disabled = locked || bindLocked || enableHeld || unavailable !== undefined && !renderUnsupported;
    const repeated = unavailable !== undefined && ((unavailable.code === "protection-off" && id !== "sandbox.network.mode") || (unavailable.code === "desktop-unavailable" && id !== "tools.computerUse.backend"));
    const pendingSetup = channel !== undefined && activation?.target === "credential-setup" && id === `${channel}.enabled`;
    const missingApp = activation?.target === "app";
    const otherSlackKey = missingApp ? snapshot.channelSetup?.bot : snapshot.channelSetup?.app;
    const reasonText = unavailable?.code === "needs-both-tokens" && otherSlackKey === "stored"
      ? `Needs both tokens. The ${missingApp ? "app" : "bot"} token is not stored yet. 1 of 2 stored.` : unavailable && reasons[unavailable.code];
    const reason = unavailable === undefined || repeated || pendingSetup && unavailable.code !== "environment" ? undefined : <div id={helpId} className="cap-v2-reason">
      <p className="settings-row-note"><Reason text={renderUnsupported ? "Automatic rendering is unavailable on Windows. The console can’t verify the browser command on this host." : reasonText!} />
        {unavailable.code === "needs-bujo" && memoryMode && ` Memory is set to ${memoryMode}.`}
        {field.environment && <> <code>{field.environment}</code> wins over the config file. Change it in the owner terminal.</>}
        {field.saved.state === "oversized" && ` ${field.saved.count} entries retained.`}</p>
      {id === `${channel}.enabled` && activation && ["bot", "app", "audience"].includes(activation.target) && <button className="cap-revert" type="button" onClick={() => document.getElementById(`channel-${channel}-${activation.target}`)?.focus()}>Go to {activation.target === "bot" ? "Bot token" : activation.target === "app" ? "App token" : "Audience"}</button>}
      {"target" in unavailable && unavailable.target !== undefined && <button className="cap-revert" type="button" onClick={() => jump(unavailable.target!)}>Go to {unavailable.target === "memory" ? "Memory" : expandedTitles[unavailable.target]}</button>}</div>;
    const set = (next: SettingsV2Scalar | undefined) => editor.changeExpanded(id, next === undefined ? { kind: "unset", field: id } : { kind: "set", field: id, value: next });
    if (id === "providers") return <div key={id} id={controlId}><ProviderRows field={field} editor={editor} disabled={disabled} providerLink={providerLink} label={label} />{reason}</div>;
    if (id === "cron.jobs") return <div id={controlId} key={id}><CronJobs field={field} snapshot={snapshot} editor={editor} catalog={catalog} label={label} locked={locked} describe={unavailable && helpId} showsFolderBinding={folder?.folderBinding?.shell !== undefined} />{folderRow}</div>;
    if (settingsV2Rows(kind)) return <div id={controlId} key={id}><Rows field={field} snapshot={snapshot} editor={editor} catalog={catalog} label={label} disabled={disabled} describe={unavailable && helpId} topicChats={all ? undefined : audience} slackChannels={channel === "slack" ? audience : undefined} />{reason}</div>;
    if (id === "tools.web.search.backend" || id === "tools.web.fetch.provider") return <div id={controlId} key={id}>
      <WebChain id={id} allowed={SETTINGS_V2_FIELDS[id][2].chain} selected={value === undefined ? id === "tools.web.search.backend" ? ["parallel", "ollama"] : ["local"] : strings(value)}
        disabled={disabled} isDefault={value === undefined} dirty={editor.expanded[id] !== undefined} set={set} revert={() => editor.changeExpanded(id)} />{reason}</div>;
    let body: ReactNode;
    const attrs = { id: `${controlId}-input`, disabled, "aria-describedby": reason || bindLocked || refusedWithoutBearer || enableHeld ? helpId : pendingSetup ? `channel-${channel}-credential-setup` : undefined };
    const defaultLabel = id === "sandbox.mode" ? fields.some((entry) => entry.id !== id && resolved(entry.id) !== undefined)
      ? "Native sandbox" : "Off until configured" : defaultLabels[id];
    const offDraft = id === "sandbox.mode" && value === "off" && editor.expanded[id] !== undefined;
    const webNote = id === "tools.web.search.searxng.endpoint" ? "Must be on this machine. If the file still uses the older name for this setting, saving replaces it."
      : id === "tools.web.search.ollama.baseUrl" ? "Use the exact https://ollama.com origin for hosted search. Save it before adding a key."
      : id === "tools.web.fetch.render" ? "Automatic rendering can run page scripts. Requires Local in the provider chain."
      : id === "tools.web.fetch.browserCommand" ? "One bare executable name or absolute path. No arguments." : undefined;
    const channelNote = id === "telegram.groupMode" ? "Direct chats and commands always get an answer."
      : id === "slack.threadContext.enabled" ? "Earlier messages in the thread are sent to the model."
      : id === "telegram.projects.enabled" ? "Forum topics appear as projects in the console." : undefined;
    const listenerNote = id === "openaiApi.modelId" ? `The name clients see and send. It does not choose ${label}’s model.`
      : id === "webhook.maxRunMs" ? "Zero disables the run limit." : undefined;
    const note = listenerNote ?? channelNote ?? webNote ?? (offDraft ? (snapshot.sandbox?.retainedJobs ?? 0) > 0
      ? "After restart, retained ProcessJobs protection still applies."
      : `After restart, commands run directly on the host with ${label}’s own permissions.`
      : id.startsWith("tools.filesystem") ? `Relative paths start at ${label}’s agent folder.` : id === "sandbox.denyWrite" ? "Use absolute paths or patterns from the workspace. Deny rules win over write access. An empty list uses the defaults."
      : protectedControl && kind === "folders" ? "Relative paths start at the workspace." : id === "tools.computerUse.command" ? "One bare executable name or absolute path. No arguments."
        : id === "tools.mcpConfigPath" ? "Attach an existing trusted file. Server commands and credentials stay in that file."
          : id === "tools.disallowedTools" ? "Blocked tools stay blocked, whatever is allowed above." : undefined);
    if (listener && id === `${listenerPrefix}.host`) {
      body = <><div className="cap-listener-controls"><Select {...attrs} value={otherAddress ? "other" : "local"} onChange={(event) => {
        const other = event.currentTarget.value === "other"; chooseAddress(other);
        if (!other) {
          set("127.0.0.1");
          if (resolved(permissionField) === true && fields.some(({ id, unavailable }) => id === permissionField && unavailable === undefined)) {
            editor.changeExpanded(permissionField, { kind: "set", field: permissionField, value: false });
          }
        }
      }}><option value="local">This machine only</option><option value="other">Other address</option></Select>
        {otherAddress && <Text aria-label="Numeric address" aria-describedby={`${controlId}-address-note`} disabled={disabled} maxLength={253} spellCheck={false} autoComplete="off"
          value={typeof value === "string" && value !== "127.0.0.1" ? value : ""} onChange={(event) => {
            const raw = event.currentTarget.value;
            const next = raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
            if (/^[A-Za-z0-9.:-]*$/u.test(next)) set(next || undefined);
          }} />}</div>
        <p id={`${controlId}-address-note`} className="settings-row-note">{otherAddress
          ? "A numeric address of this machine. 0.0.0.0 means all of them."
          : `${value ?? "127.0.0.1"}. Nothing outside this machine can connect.`}</p>
        <span className="sr-only" role="status">{otherAddress ? "Other machines permission is below." : ""}</span></>;
    } else if (listener && id === `${listenerPrefix}.port`) {
      const fixed = portMode || typeof value === "number" && value > 0;
      body = <><div className="cap-listener-controls"><Select {...attrs} value={fixed ? "fixed" : "automatic"} onChange={(event) => {
        const isFixed = event.currentTarget.value === "fixed"; choosePort(isFixed); if (!isFixed) set(0);
      }}><option value="automatic">Automatic</option><option value="fixed">Fixed</option></Select>
        {fixed && <Text aria-label="Fixed port" inputMode="numeric" disabled={disabled} maxLength={5} value={typeof value === "number" && value > 0 ? value : ""}
          onChange={(event) => { const raw = event.currentTarget.value; if (raw === "") set(undefined); else if (/^\d{1,5}$/u.test(raw) && Number(raw) >= 1 && Number(raw) <= 65535) set(Number(raw)); }} />}</div>
        {!fixed && <p className="settings-row-note">A free port is picked at each start. In effect shows the one in use.</p>}</>;
    } else if (listener && id === `${listenerPrefix}.allowNonLoopback`) {
      if (!otherAddress && editor.expanded[id] === undefined && !field.environment) return null;
      body = <><Checkbox id={attrs.id} disabled={disabled} describe={attrs["aria-describedby"]} value={value ?? false} set={set} action="Allow other machines to connect" accessibleName="Allow other machines to connect" />
        <div id={(bindLocked || refusedWithoutBearer) && !reason ? helpId : undefined} className="cap-v2-reason"><p className="settings-row-note">{bindLocked ? <><strong>Needs a client bearer first.</strong> Store one below. Without it this listener cannot open to other machines.</> : refusedWithoutBearer ? <><strong>No bearer is stored.</strong> {label} will keep refusing this listener until one is stored below, or this is turned off.</>
          : bearerLocked && value === true ? "A durable client bearer is needed to widen access from the console." : "Every request must carry the client bearer."}</p>
          {(bindLocked || refusedWithoutBearer) && channelKeys && <button className="cap-revert" type="button" onClick={() => document.getElementById(`channel-${listener}-bearer`)?.focus()}>Go to Client bearer</button>}</div></>;
    } else if (channel && id === audienceField) {
      const allProjection = fields.find((field) => field.id === allField);
      body = <><Select {...attrs} id={`channel-${channel}-audience`} aria-label={expandedLabels[id]} disabled={disabled || allProjection?.unavailable !== undefined} value={all ? "all" : "listed"}
        onChange={(event) => editor.changeExpanded(allField, { kind: "set", field: allField, value: event.currentTarget.value === "all" })}>
        <option value="listed">Listed {channel === "telegram" ? "chats" : "channels"}</option><option value="all">All {channel === "telegram" ? "chats" : "channels"}</option></Select>
        <div className={all ? "cap-audience-kept cap-tokens" : undefined}>{all ? audience.map((id) => <span className="cap-token" key={id}><code>{id}</code></span>) : <Tokens noun={channel === "telegram" ? "chat ID" : "channel ID"}
          value={audience} disabled={disabled || all} set={set} accepts={(value) => channel === "telegram" ? /^-?[1-9]\d{0,15}$/u.test(value) : /^[A-Za-z0-9]{1,64}$/u.test(value) && !audience.some((item) => item.toLowerCase() === value.toLowerCase())} />}</div>
        <p className="settings-row-note" aria-live="polite">{all ? <><strong>Anyone who finds the bot can talk to {label}.</strong> The {audience.length} listed {channel === "telegram" ? "chats" : "channels"} are kept for switching back, but no longer limit anyone.</>
          : audience.length ? `Only these ${channel === "telegram" ? "chats" : "channels"} can talk to ${label}.` : "An empty list lets no one in; it never means everyone."}</p>
        {allProjection?.environment && <p className="settings-row-note">Set by the environment: <code>{allProjection.environment}</code>.</p>}
        {channel === "telegram" && !all && <p className="settings-row-note">Group IDs start with −100.</p>}</>;
    } else if (id === "telegram.reactions") {
      const flags = ["working", "done", "error"];
      const selected = strings(value);
      body = <><Select {...attrs} value={reactionSelection ? "selected" : selected.length === 0 ? "off" : selected.length === flags.length ? "all" : "selected"}
        onChange={(event) => { const mode = event.currentTarget.value; setReactionSelection(mode === "selected"); set(mode === "all" ? flags : mode === "off" ? [] : selected); }}>
        <option value="off">Off</option><option value="all">All</option><option value="selected">Selected</option></Select>
        {(reactionSelection || selected.length > 0 && selected.length < flags.length) && <div className="cap-composed-controls">{flags.map((flag, index) => <label key={flag} className="cap-tap cap-checkbox">
          <input type="checkbox" disabled={disabled} checked={selected.includes(flag)} onChange={(event) => set(event.currentTarget.checked ? [...selected, flag] : selected.filter((item) => item !== flag))} />{flag[0]!.toUpperCase() + flag.slice(1)} {["👀", "👍", "👎"][index]}</label>)}</div>}</>;
    } else if (kind === "bytes") body = <Megabytes attrs={attrs} value={value} set={set} {...(id === "webhook.maxAttachmentBytes" ? { placeholder: "20.97152" } : {})} />;
    else if (kind === "ip-family") body = <Select {...attrs} value={typeof value === "number" ? value : ""} onChange={(event) => set(event.currentTarget.value ? Number(event.currentTarget.value) : undefined)}>
      <option value="">Automatic</option><option value="4">IPv4</option><option value="6">IPv6</option></Select>;
    else if (id === "tools.allowedTools") {
      const list = strings(value);
      const mode = value === undefined ? "default" : list.includes("*") ? "all" : !list.length && !toolSelection ? "none" : "selected";
      body = <><Select {...attrs} value={mode} onChange={(event) => {
        const next = event.currentTarget.value; setToolSelection(next === "selected");
        set(next === "default" ? undefined : next === "all" ? ["*", ...list.filter((item) => item !== "*")] : next === "none" ? [] : list.filter((item) => item !== "*"));
      }}><option value="default">Default · all tools</option><option value="all">All tools</option><option value="selected">Selected tools</option><option value="none">No tools</option></Select>
        {(mode === "selected" || (mode === "all" && list.length > 1)) && <Tokens value={list.filter((item) => item !== "*")} options={snapshot.knownTools} noun="tool" disabled={disabled} set={(next) => set(mode === "all" ? ["*", ...next] : next)} />}
        <p className="settings-row-note">{mode === "default" ? "Nothing is set in the file; all built-ins are allowed unless blocked." : mode === "all" ? "Written as *. Blocked tools stay blocked." : mode === "none" ? "An empty list, not unset. Built-in tools are not offered." : `Choose the tools ${label} may call.`}</p></>;
    } else if (kind === "boolean") body = <Checkbox id={attrs.id} disabled={disabled} describe={attrs["aria-describedby"]} value={value} action={id === "slack.threadContext.enabled" ? "Read the thread before answering" : id.endsWith(".stripMentionText") ? "Remove the @mention from the message" : undefined}
      defaultOn={id === "subagents.inline.enabled"} set={set} />;
    else if (kind === "endpoint") body = <Endpoint {...attrs} value={typeof value === "string" ? value : undefined} set={set} placeholder={defaultLabel} />;
    else if (typeof kind !== "string") body = "chain" in kind ? null : <Select {...attrs} value={typeof value === "string" ? value : field.saved.state === "invalid" && !editor.expanded[id] ? "invalid" : ""} onChange={(event) => set(event.currentTarget.value || undefined)}>
      {field.saved.state === "invalid" && <option value="invalid" disabled>Invalid — choose a replacement</option>}<option value="">{defaultLabel ? `Default · ${defaultLabel}` : "Default"}</option>
      {kind.map((item) => <option key={item} value={item} disabled={renderUnsupported && item === "auto"}>{id === "tools.web.fetch.render" && item === "auto" ? "When a page needs it" : choices[item] ?? item}</option>)}</Select>;
    else if (["tools", "servers", "hosts", "folders", "channel-ids", "tokens"].includes(kind)) body = <Tokens value={strings(value).length === 0 && id === "sandbox.denyWrite" ? field.defaultTokens ?? [] : strings(value)}
      noun={kind === "channel-ids" ? "user ID" : kind === "tokens" ? "mention alias" : kind === "tools" ? "tool" : kind === "servers" ? "server" : kind === "hosts" ? "host" : id === "sandbox.denyWrite" ? "path" : "folder"}
      options={kind === "tools" ? id === "subagents.inline.allowedTools" ? snapshot.knownTools.filter((name) => !inlineUngrantable(name)) : snapshot.knownTools : kind === "servers" ? snapshot.mcpServers.filter((server) => id === "tools.mcpRequestContextServers" ? server.transport === "stdio" : server.transport !== "remote").map(({ name }) => name) : undefined}
      {...(id === "subagents.inline.allowedTools" ? { ineffective: inlineUngrantable } : {})}
      disabled={disabled} describe={unavailable && !repeated ? helpId : undefined} set={set} />;
    else if (kind === "duration") body = <Duration id={attrs.id} label={expandedLabels[id]} value={value} defaultMs={durationDefaults[id]} disabled={disabled} describe={attrs["aria-describedby"]} set={set} />;
    else body = <Text {...attrs} disabled={disabled || (id === "tools.computerUse.command" && backend !== "cua-driver")}
      type={kind === "integer" || kind === "positive" ? "number" : "text"} min={kind === "positive" ? 1 : 0} step={1} maxLength={512} placeholder={id === "tools.computerUse.command" ? "cua-driver" : defaultLabel ?? "Default"}
      value={typeof value === "number" || typeof value === "string" ? value : ""} onChange={(event) => {
        const next = textDraft(event.currentTarget);
        if ((next !== undefined && (kind !== "positive" || next !== 0)) || (!event.currentTarget.value && !event.currentTarget.validity.badInput)) set(next);
      }} />;
    if (id === "sandbox.network.allowlist" && network !== "allowlist" && !protectedOff && value === undefined) return null;
    return <div className="cap-v2-cell" id={controlId} key={id} data-dirty={(id === audienceField && channel ? dirtyAudience : editor.expanded[id] !== undefined) || undefined}>
      <label htmlFor={id === audienceField && channel ? `channel-${channel}-audience` : attrs.id}>{expandedLabels[id]}</label><div>{body}{note && <p className="settings-row-note">{note}</p>}{reason}{enableHeld && <p id={helpId} className="settings-row-note">Confirm the bearer setup first.</p>}</div>
      {bindLocked && !field.environment || enableHeld && !field.environment ? <div className="cap-v2-aside"><span>Unavailable</span>
        {bindRow && editor.expanded[id] !== undefined && <button type="button" className="cap-revert" disabled={locked} onClick={() => editor.changeExpanded(id)}>Revert</button>}</div> : unavailable && !renderUnsupported ? unavailable.code === "protection-off" || repeated ? null : <span className="cap-v2-aside">{field.environment ? "Environment" : "Unavailable"}</span>
        : <div className="cap-v2-aside">{id === audienceField && channel || bindRow ? null : value === undefined ? <span>Default</span> : <button type="button" className="settings-button is-ghost cap-drawn" aria-label={`Use default for ${expandedLabels[id]}`} disabled={disabled} onClick={() => { if (id === `${listenerPrefix}.host`) chooseAddress(false); if (id === `${listenerPrefix}.port`) choosePort(false); set(undefined); }}>Use default</button>}
          {(id === audienceField && channel ? dirtyAudience : editor.expanded[id]) && <button type="button" className="cap-revert" disabled={locked} onClick={() => {
            if (id === audienceField && channel) { editor.changeExpanded(allField); if (!onlyDefaultChanged) editor.changeExpanded(id); }
            else { if (id === `${listenerPrefix}.host`) chooseAddress(false); if (id === `${listenerPrefix}.port`) choosePort(false); editor.changeExpanded(id); }
          }}>Revert</button>}</div>}</div>;
  };
  const byId = (id: SettingsV2Field) => fields.filter((field) => field.id === id).map(render);
  const except = (excluded: readonly SettingsV2Field[]) => fields.filter(({ id }) => !excluded.includes(id)).map(render);
  const tAdvance = ["telegram.attachments.maxBytes", "telegram.attachments.downloadTimeoutMs", "telegram.attachments.maxUploadBytes", "telegram.transport.ipFamily", "telegram.pollWatchdogMs"] as const;
  const sMentions = ["slack.botUserIds", "slack.mentionTextAliases", "slack.stripMentionText", "slack.unfurlLinks", "slack.unfurlMedia", "slack.resolveUserNames", "slack.resolveChannelNames"] as const;
  return <div className="cap-v2" key={`${snapshot.revision}:${capability}`}>
    {capability === "sandbox" && snapshot.sandbox && <SandboxSummary value={snapshot.sandbox} label={label} />}
    {listener ? <><ListenerInEffect projection={listenerSetup} label={label} bindDraft={bindDraft} />
      {byId(`${listenerPrefix}.enabled`)}{byId(`${listenerPrefix}.host`)}{byId(`${listenerPrefix}.allowNonLoopback`)}{byId(`${listenerPrefix}.port`)}{channelKeys}
      {listenerSetup?.pending && <div className="cap-token-setup"><p className="settings-row-note"><strong>Client bearer change not confirmed.</strong> Verify the selected dotenv. Do not enter the bearer again yet.</p>
        {listenerSetup.pending === "credential-fence-unreadable" ? <p className="settings-row-note">Use <code>{`mono-agent reconcile-credentials --config <path-to-config> --card ${listener}`}</code> in the owner terminal.</p>
          : <div className="settings-row-actions"><button type="button" className="settings-button" disabled={locked || editor.count > 0}
            onClick={() => void editor.reviewChanges({ kind: "credential-reconcile", card: listener, choice: "confirm-stored-tokens" })}>Confirm stored bearer</button>
          <button type="button" className="settings-button" disabled={locked || editor.count > 0}
            onClick={() => void editor.reviewChanges({ kind: "credential-reconcile", card: listener, choice: "keep-disabled" })}>Keep disabled</button></div>}</div>}
      {listener === "webhook" ? <><More title="Defaults and limits" count="5 settings">{except(["webhook.enabled", "webhook.host", "webhook.port", "webhook.allowNonLoopback"])}</More>
        {endpointsField !== undefined && endpoints !== undefined ? <div id="agent-setting-webhook.endpoints"><WebhookEndpoints field={endpointsField} snapshot={endpoints} editor={editor} catalog={catalog} label={label} locked={locked}
          showsFolderBinding={folder?.folderBinding?.shell !== undefined} listening={editor.expanded["webhook.enabled"] !== undefined || listenerSetup?.saved === undefined ? resolved("webhook.enabled") === true : listenerSetup.saved.enabled} /></div>
          : editor.groupFailures["webhook-endpoints"] !== undefined ? <ChannelTerminalRow label="Endpoints"><strong>Endpoints could not be read.</strong> Refresh settings, or manage endpoints in the agent folder.</ChannelTerminalRow>
          : <ChannelTerminalRow label="Endpoints"><strong>Set in the agent folder.</strong> Manage endpoint paths, prompts and result destinations there.</ChannelTerminalRow>}{folderRow}</>
        : <>{byId("openaiApi.basePath")}{byId("openaiApi.modelId")}</>}
    </> : channel ? <>{byId(`${channel}.enabled`)}{channelKeys}
      {activation?.target === "credential-setup" && (activation.code === "credential-fence-unreadable"
        ? <ChannelTerminalRow id={`channel-${channel}-credential-setup`} label="Token setup"><Reason text={reasons[activation.code]} /> From the agent’s start directory, run <code>{`mono-agent reconcile-credentials --config <path-to-config> --card ${channel}`}</code>. Replace <code>{"<path-to-config>"}</code> with the config path.</ChannelTerminalRow>
        : <div className="cap-token-setup" id={`channel-${channel}-credential-setup`}>
          <p className="settings-row-note"><Reason text={reasons[activation.code]} /></p>
          {setup?.confirmStoredTokens === false && !(channelEnabled === false && setup.clearWithoutConfig) && <p className="settings-row-note">{activationOwner === undefined
            ? "Check the selected dotenv in the owner terminal. Confirming requires a valid activation setting and the stored tokens to be present."
            : channelEnabled === true ? <ChannelTokenStartWarning channel={channel} environment={activationOwner} canClear={setup.clearWithoutConfig === true} />
              : <ChannelTokenTerminalRepair channel={channel} environment={activationOwner} />}</p>}
          <div className="settings-row-actions">
            {recoveryChoices.map(([choice, text]) => <button key={choice} className="settings-button cap-drawn" type="button" disabled={locked || editor.count > 0}
                onClick={() => void editor.reviewChanges({ kind: "credential-reconcile", card: channel, choice })}>{text}</button>)}
            <button type="button" className="settings-button is-ghost cap-drawn" disabled={locked} onClick={editor.refresh}>Check again</button>
          </div>
        </div>)}{byId(audienceField)}
      {channel === "telegram" ? <>{byId("telegram.groupMode")}{byId("telegram.topics")}{byId("telegram.commands")}
        <More title="Reactions and quiet hours" count="3 settings">{byId("telegram.reactions")}
          <div className="cap-v2-cell" data-dirty={quietFields.some((id) => editor.expanded[id]) || undefined}><label htmlFor="telegram-quiet-mode">Quiet hours</label><div>
            <div className="cap-composed-controls"><Select id="telegram-quiet-mode" value={quiet ? "set" : "off"} disabled={locked} onChange={(event) => {
              const on = event.currentTarget.value === "set";
              quietFields.forEach((field, index) => editor.changeExpanded(field, on ? { kind: "set", field, value: ["22:00", "07:00", "UTC"][index]! } : { kind: "unset", field }));
            }}><option value="off">Off</option><option value="set">Set hours</option></Select>
            {quiet && <>{quietFields.map((field, index) => <Fragment key={field}>{index === 1 && <span>to</span>}<Text className={index === 2 ? "cap-zone" : "cap-clock"}
              aria-label={expandedLabels[field]} placeholder={index === 2 ? "Time zone" : "HH:MM"} disabled={locked} value={String(resolved(field) ?? "")}
              onChange={(event) => editor.changeExpanded(field, { kind: "set", field, value: event.currentTarget.value })} /></Fragment>)}</>}</div>
            <p className="settings-row-note">Messages {label} starts on its own arrive silently in these hours.</p></div>
            <div className="cap-v2-aside">{quiet && <button className="settings-button is-ghost cap-drawn" type="button" disabled={locked} onClick={() => quietFields.forEach((field) => editor.changeExpanded(field, { kind: "unset", field }))}>Use default</button>}
              {quietFields.some((field) => editor.expanded[field]) && <button className="cap-revert" type="button" disabled={locked} onClick={() => quietFields.forEach((field) => editor.changeExpanded(field))}>Revert</button>}</div></div>
          {byId("telegram.stripMentionText")}</More>
        <More title="Files and projects" count="2 settings"><div className="cap-v2-cell" data-dirty={Boolean(editor.expanded["telegram.sendTools.scope"] || editor.expanded["telegram.sendTools.pathScope"]) || undefined}>
          <strong id="telegram-send-files">Send files</strong><div className="cap-composed-controls" role="group" aria-labelledby="telegram-send-files">{[["telegram.sendTools.scope", "Only to the conversation that asked"], ["telegram.sendTools.pathScope", "Only files the run produced"]].map(([field, text]) => {
            const id = field as "telegram.sendTools.scope" | "telegram.sendTools.pathScope";
            return <Checkbox key={id} id={id} disabled={locked} value={resolved(id) === undefined ? undefined : true} action={text!}
              set={(on) => editor.changeExpanded(id, on ? { kind: "set", field: id, value: SETTINGS_V2_FIELDS[id][2][0] } : { kind: "unset", field: id })} />;
          })}</div><div className="cap-v2-aside">{(editor.expanded["telegram.sendTools.scope"] || editor.expanded["telegram.sendTools.pathScope"]) && <button className="cap-revert" type="button" disabled={locked}
            onClick={() => { editor.changeExpanded("telegram.sendTools.scope"); editor.changeExpanded("telegram.sendTools.pathScope"); }}>Revert</button>}</div></div>{byId("telegram.projects.enabled")}</More>
        <More title="Advanced" count="5 settings">{tAdvance.map(byId)}
          {snapshot.loadedTelegramPollWatchdogMs !== undefined && <TelegramWatchdogInEffect loadedMs={snapshot.loadedTelegramPollWatchdogMs}
            saved={fields.find(({ id }) => id === "telegram.pollWatchdogMs")?.saved} />}</More>
        <ChannelTerminalRow label="API server"><Reason text="Set in the agent folder. It decides where the bot token is sent, so it is not a field here." /></ChannelTerminalRow>
        <ChannelTerminalRow label="Voice transcription"><Reason text="Set in the agent folder. It decides where voice messages are sent, so it is not a field here." /></ChannelTerminalRow></>
      : <><div className="cap-v2-cell" data-dirty={onlyDefaultChanged || undefined}><label htmlFor="slack-default-channel">Default channel</label><div><Select id="slack-default-channel" className="cap-channel-id" value={audience[0] ?? ""}
        disabled={locked || audience.length === 0 || fields.some(({ id, unavailable }) => id === audienceField && unavailable !== undefined)}
        onChange={(event) => { const choice = event.currentTarget.value; editor.changeExpanded(audienceField, { kind: "set", field: audienceField, value: [choice, ...audience.filter((id) => id !== choice)] }); }}>
        {!audience.length && <option value="">No listed channels</option>}{audience.map((id) => <option key={id}>{id}</option>)}</Select>
        <p className="settings-row-note">Where a shortcut posts when it was not started in a channel.</p></div>{onlyDefaultChanged && <div className="cap-v2-aside"><button type="button" className="cap-revert" disabled={locked} onClick={() => editor.changeExpanded(audienceField)}>Revert</button></div>}</div>
        {byId("slack.threadContext.enabled")}<More title="Thread limits" count="4 settings">{fields.filter(({ id }) => id.startsWith("slack.threadContext.") && id !== "slack.threadContext.enabled").map(render)}</More>
        {byId("slack.shortcuts")}{byId("slack.homeTab.enabled")}{byId("slack.homeTab.headerText")}{byId("slack.homeTab.buttons")}
        <More title="Mentions, names and links" count="7 settings">{sMentions.map(byId)}</More>
        <More title="Advanced" count="7 settings">{except(["slack.enabled", "slack.allowedChannelIds", "slack.allowAllChannels", "slack.shortcuts", "slack.homeTab.enabled", "slack.homeTab.headerText", "slack.homeTab.buttons", ...sMentions, ...fields.filter(({ id }) => id.startsWith("slack.threadContext.")).map(({ id }) => id)])}</More></>}
    </> : capability === "subagents" ? <>{fields.filter(({ id }) => ["subagents.enabled", "subagents.definitions", "subagents.models"].includes(id)).map(render)}
      {resolved("subagents.enabled") !== true && <button className="settings-button cap-drawn" type="button" disabled={locked || editor.count > 0 || !editor.groups.some((group) => group.group === "tools")} onClick={() => void editor.reviewChanges("subagents-enable")}>Turn on delegation…</button>}
      <More title="Limits" count="6 settings">{fields.filter(({ id }) => !["subagents.enabled", "subagents.definitions", "subagents.models"].includes(id) && !id.includes(".inline.")).map(render)}</More>
      <More title="Inline subagents" count="2 settings">{fields.filter(({ id }) => id.includes(".inline.")).map(render)}</More></>
      : capability === "provider-definitions" ? <>{fields.filter(({ id }) => id === "providers").map(render)}
        <More title="Pi request options" count={`${fields.length - 1} settings`}>{fields.filter(({ id }) => id !== "providers").map(render)}</More></>
      : capability === "web-search" ? <>{visibleSearchFields.filter(({ id }) => id === "tools.web.search.backend" || id === "tools.web.search.searxng.endpoint").map(render)}
        <More title="Advanced" count={`${visibleSearchFields.filter(({ id }) => id !== "tools.web.search.backend" && id !== "tools.web.search.searxng.endpoint").length} settings`}>{visibleSearchFields.filter(({ id }) => id !== "tools.web.search.backend" && id !== "tools.web.search.searxng.endpoint").map(render)}</More></>
      : fields.filter(({ id }) => id !== "sandbox.fallback").map(render)}
    {capability === "sandbox" && <More title="Advanced" count="1 setting">{fields.filter(({ id }) => id === "sandbox.fallback").map(render)}</More>}
    {capability === "tool-policy" && <div className="cap-v2-cell"><strong>Can call</strong><div><strong className="cap-live">{snapshot.callableTools.length} {snapshot.callableTools.length === 1 ? "tool" : "tools"}</strong>
      <p className="settings-row-note">{snapshot.callableTools.join(", ") || "None"}. {snapshot.toolEvidence === "last-turn" ? `As of ${label}’s last turn that used tools.` : `Built-in tools before ${label} first uses tools. External tools aren’t checked.`}</p></div></div>}
    {capability === "mcp" && snapshot.mcpServers.length > 0 && <p className="settings-row-note">Loaded server names: {snapshot.mcpServers.map(({ name, transport }) => `${name} (${transport})`).join(", ")}.</p>}
  </div>;
}

const headings = { execution: "Execution and access", protection: "Protection and network", audience: "Who receives data", model: "Model use and cost" } as const;
const effectCopy = (label: string) => ({
  "tools-expanded": [`${label} can call more tools.`],
  "delegation-expanded": ["Subagents can do more.", "They can run more at once, for longer, or with more tools."],
  "antigravity-cli": ["A subagent can run in Antigravity.", "Antigravity’s telemetry is off, but Google processes its instructions, each task, any handoff and eligible files in its working folder under your Google account. Google’s agent uses its own tools and your saved Antigravity permissions; in auto mode it may approve work outside its working folder. Read only and any deny rules in the agent file must already be saved in your Antigravity settings, or runs are refused."],
  "antigravity-skip-permissions": ["UNSAFE: a subagent runs in Antigravity with permission checks skipped.", "It can edit files, run commands and use web and MCP tools without asking, limited only by this agent’s sandbox when it is on and the folder it starts in. Antigravity’s deny rules and terminal sandbox are not a guarantee in this mode."],
  "child-lifetime-expanded": [`${label} can keep more persistent subagents,`, "or keep them going for more turns."],
  "desktop-enabled": [`${label} can control this computer’s screen,`, "with the permissions the driver already has."],
  "mcp-exposure": ["More outside tool servers can offer tools", `to ${label} or its subagents.`],
  "history-access": [`${label} can read more of your earlier conversations`, "in owner web conversations."],
  "file-access-expanded": ["File tools can reach more folders."],
  "sandbox-defaults": ["This turns the sandbox on.", "Unless you change them, commands get no network and stop if the sandbox can’t start."],
  "sandbox-weakened": ["Commands are less confined.", "They can reach more folders or run with less protection."],
  "network-expanded": ["Commands can reach more of the network."],
  "retained-job-protection": ["Retained ProcessJobs protection still applies.", "Commands stay sandboxed even with Protection Off."],
  "peer-audience": [`${label} can hand text to another agent.`, "A peer was added, or now points at a different agent."],
  "peer-alias-retained": ["Earlier peer conversations stay where they are.", "Removing or renaming a peer does not move or delete them."],
  "mcp-context": ["More tool servers receive request details", "or can report follow-up work."],
  "child-expiry-changed": ["Persistent helper conversations are kept for a different time.", "Nothing is deleted now."],
  "subagent-all-models": ["A subagent profile can use every approved model.", "New subagents from it can use every approved model, now and any approved later, native or in Antigravity. When one runs in Antigravity, Google receives its instructions, each task, any handoff and eligible files in its working folder, with telemetry off."],
  "delegation-model-changed": ["Subagents may use a different model.", "Usage and cost can change with it, and another model of the same kind (native, or Antigravity) can see a subagent’s earlier conversation and tool results."],
  "model-route-restored": [`${label} goes back to its earlier models`, "for new turns."],
  "ollama-credential-required": ["Hosted Ollama stays unavailable until a key is bound."],
  "search-audience": ["Search queries reach a different destination or order."],
  "fetch-audience": ["Fetch URLs or content reach a different destination or order."],
  "browser-rendering-disabled": ["Local fetch no longer starts a browser to render pages."],
  "text-route-restored": ["A model is no longer marked embedding-only.", "It can be offered for text generation after restart."],
  "browser-rendering": ["Local fetch can start the browser executable.", "Rendering can run the page’s scripts."],
  "host-web-coordination": ["Web quotas and cooldowns change scope.", "Host coordination shares them across agents; process coordination keeps them separate."],
  "provider-destination": ["Inference can go to a different endpoint.", "A bound key cannot be moved with these settings."],
  "pi-retry-cache": ["Retry or cache policy changes.", "This can affect provider billing or retention."],
  "pi-diagnostics": ["Run artifacts change what cache metadata they keep."],
  "pricing-probe-unavailable": ["Check access will stop running for this provider.", "It needs comparable prices for the eligible models before it can run again."],
  "pricing-probe-changed": ["Check access may test a different model.", "When model prices are comparable, the check picks the lowest estimated cost. These prices don’t change what the provider bills."],
  "embedding-only-route": ["An embedding-only model is not a text route.", "It won’t appear in the text model picker."],
  "search-budget-model": ["Web search model use or request budget changes.", "This can affect usage or quota."],
  "channel-activation": ["Channel activation changes."],
  "group-trigger-changed": ["Telegram answers a different set of group messages."],
  "interaction-starts-run": ["Changed interactions can start work."],
  "attachment-budget-changed": ["Telegram’s file limits change."],
  "channel-allow-all": ["When on, anyone who finds the bot can talk to the agent.", "The listed IDs are kept for switching back."],
  "channel-audience-changed": ["The audience or default destination changes."],
  "channel-context-changed": ["Slack thread context changes.", "Earlier messages may be sent to the model."],
  "send-scope": ["Telegram’s send scope or project topic mirroring changes."],
  "listener-exposure-changed": ["Other machines’ access to the listener changes."],
  "listener-auth-changed": ["Client bearer requirements change."],
  "channel-retention-changed": ["Webhook request status retention changes."],
  "webhook-run-limit-changed": ["The default Webhook run limit changes."],
  "telegram-poll-watchdog-changed": ["The Telegram polling watchdog changes."],
  "trigger-schedule-changed": ["A scheduled job runs at a different time."],
  "cron-override-retained": ["A pause or resume set in Automations stays recorded for a job ID."],
  "preflight-armed": ["A job with a check before running can run.", "The check runs a command from the agent folder."],
  "notification-destination-changed": ["Scheduled job results go to a different destination."],
  "trigger-route-changed": ["A scheduled job uses a different model.", "Usage and cost can change with it."],
  "trigger-volume-changed": ["The number of enabled scheduled jobs changes."],
  "endpoint-path-changed": ["A Webhook endpoint accepts requests at a different path."],
  "builtin-endpoint-changed": ["The built-in Webhook endpoint changes."],
  "endpoint-mode-changed": ["A Webhook endpoint answers differently."],
  "folder-jobs-added": [SETTINGS_V2_EFFECT_TEXT["folder-jobs-added"]],
  "folder-jobs-removed": [SETTINGS_V2_EFFECT_TEXT["folder-jobs-removed"]],
  "folder-endpoints-stopped": [SETTINGS_V2_EFFECT_TEXT["folder-endpoints-stopped"]],
  "other-config-restored": ["Undo also restores settings this page does not show.", "Check the file in the owner terminal if you need to see them."],
  "background-enabled": [SETTINGS_V2_EFFECT_TEXT["background-enabled"]],
  "background-disabled": [SETTINGS_V2_EFFECT_TEXT["background-disabled"]],
  "background-capacity-expanded": [SETTINGS_V2_EFFECT_TEXT["background-capacity-expanded"]],
  "background-protection-required": [SETTINGS_V2_EFFECT_TEXT["background-protection-required"]],
  "background-protection-removed": [SETTINGS_V2_EFFECT_TEXT["background-protection-removed"]],
  "background-unprotected-state": [SETTINGS_V2_EFFECT_TEXT["background-unprotected-state"]],
} satisfies Record<SettingsV2Effect["code"], readonly [string, string?]>);
const jobNames = (names: readonly string[] | undefined, count: number | undefined) => {
  const listed = names ?? [];
  const more = (count ?? listed.length) - listed.length;
  return listed.length ? `${listed.join(", ")}${more > 0 ? ` and ${more} more` : ""}` : `${count ?? 0} jobs`;
};
/** Names a model through the loaded catalog, with the effort's display name. Unset is the agent's own model. */
export function cronRouteLabel(label: string, { model, effort }: SettingsV2CronRoute, catalog?: SettingsCatalog): string {
  const name = model === undefined ? `${label}’s model` : catalog?.labels.get(canonicalRef(model)) ?? model;
  return effort === undefined ? name : `${name}, ${editorEffort(effort).toLowerCase()} effort`;
}
/** A chosen destination reads "Telegram −1001234500011" in a sentence; the list keeps its separator. */
const chosenLabel = (label: string) => minus(label.replace(" · ", " "));
const targetLabel = (target: SettingsV2CronTarget) => target.kind === "off" ? "Off" : target.kind === "inherited" ? "the inherited destination" : chosenLabel(target.label);
/** Appended to a configured change when Automations' state could not be read. */
const UNKNOWN = "Pause state unknown.";
const moreJobs = (count: number | undefined, shown: number) => (count ?? shown) > shown ? ` And ${(count ?? shown) - shown} more.` : "";
const cronEffect = (label: string, { start, code, count, names, schedules, targets, routes, override, removed, volume, pauseUnknown }: SettingsV2Effect, catalog?: SettingsCatalog): readonly [string, string?] => {
  const jobs = jobNames(names, count), one = count === 1 && names?.length === 1 ? names[0]! : undefined;
  const route = (value: SettingsV2CronRoute) => cronRouteLabel(label, value, catalog);
  const unknownTail = pauseUnknown ? ` ${UNKNOWN}` : "";
  switch (code) {
    case "trigger-schedule-changed": {
      const times = schedules === undefined ? `${jobs}.` : `${schedules.map(({ name, before, after }) => before!.timezone === after.timezone ? `${name}: ${after.expression} instead of ${before!.expression}, ${after.timezone}.`
        : `${name}: ${after.expression}, ${after.timezone} instead of ${before!.expression}, ${before!.timezone}.`).join(" ")}${moreJobs(count, schedules.length)}`;
      // Without Automations' state, the configured schedule changes; whether the job runs is not known.
      if (pauseUnknown) return [one !== undefined || schedules?.length === 1 && count === 1 ? `${one ?? schedules![0]!.name} is set to run at a different time.` : "Scheduled jobs are set to run at different times.", `${times}${unknownTail}`];
      return [count === 1 ? "A scheduled job runs at a different time." : "Scheduled jobs run at different times.", times];
    }
    case "cron-override-retained": {
      const state = override === "paused" ? "pause" : override === "resumed" ? "resume" : "pause or resume";
      return removed ? [`${one ?? jobs}’s ${state} from Automations stays recorded.`, `A job added later with ${one ? "this ID" : "these IDs"} picks it up. Nothing here clears it.`]
        : [`${one ?? jobs} ${one ? "keeps" : "keep"} the ${state} set in Automations.`, override === "paused" ? "It stays paused until it is resumed there." : "The state set there wins over the config file."];
    }
    case "preflight-armed": return start !== undefined ? [count === 1 ? "A folder job has a check before running." : "Folder jobs have a check before running.", `${jobs}. The check runs a command from the agent folder when the job runs.${unknownTail}`] : pauseUnknown ? [count === 1 ? "A job with a check may run." : "Jobs with a check may run.", `Pause state unknown. ${jobs}. The check runs a command from the agent folder.`]
      : [count === 1 ? "A job with a check before running can run." : "Jobs with a check before running can run.", `${jobs}. The check runs a command from the agent folder.`];
    case "interaction-starts-run": return pauseUnknown ? [count === 1 ? "A scheduled job may start work." : "Scheduled jobs may start work.", `${jobs}. Pause state unknown.`]
      : [count === 1 ? "A scheduled job can start work." : "Scheduled jobs can start work.", `${jobs}.`];
    case "notification-destination-changed": {
      const single = targets?.length === 1 && count === 1 ? targets[0]! : undefined;
      const set = pauseUnknown ? "are set to go" : "go";
      if (single !== undefined) {
        const { name, before, after } = single;
        const went = before === undefined || before.kind === "off" ? "" : `They went to ${targetLabel(before)}.`;
        if (after.kind === "off") return [`${name} results are no longer sent.`, `${went}${pauseUnknown ? `${went ? " " : ""}${UNKNOWN}` : ""}` || undefined];
        if (after.kind === "inherited") return [`${name} results ${set} back to the inherited destination.`, `It is not pinned.${unknownTail}`];
        return [`${name} results ${set} to a chosen destination.`, `${before === undefined || before.kind === "off" ? `${chosenLabel(after.label)}.` : `${chosenLabel(after.label)}, instead of ${targetLabel(before)}.`}${unknownTail}`];
      }
      return [`Scheduled job results ${set} to different destinations.`, `${targets === undefined ? `${jobs}.` : `${targets.map(({ name, before, after }) => after.kind === "off"
        ? `${name}: no longer sent.${before === undefined || before.kind === "off" ? "" : ` It went to ${targetLabel(before)}.`}`
        : `${name}: ${targetLabel(after)}${before === undefined || before.kind === "off" ? "" : `, instead of ${targetLabel(before)}`}.`).join(" ")}${moreJobs(count, targets.length)}`}${unknownTail}`];
    }
    case "trigger-route-changed": {
      const single = routes?.length === 1 && count === 1 ? routes[0]! : undefined;
      if (single !== undefined) return [`${single.name} ${pauseUnknown ? "is set to use" : "uses"} a different model.`, `${route(single.after)}${single.before === undefined ? "" : ` instead of ${route(single.before)}`}. Usage and cost can change with it.${unknownTail}`];
      return [pauseUnknown ? "Scheduled jobs are set to use different models." : "Scheduled jobs use different models.", `${routes === undefined ? `${jobs}. Usage and cost can change with them.`
        : `${routes.map(({ name, before, after }) => `${name}: ${route(after)}${before === undefined ? "" : ` instead of ${route(before)}`}.`).join(" ")}${moreJobs(count, routes.length)} Usage and cost can change with them.`}${unknownTail}`];
    }
    case "folder-jobs-added": return [count === 1 ? "A folder job starts loading." : "Folder jobs start loading.", `${jobs}.`];
    case "folder-jobs-removed": return [count === 1 ? "A folder job stops loading." : "Folder jobs stop loading.", `${jobs}.`];
    case "trigger-volume-changed": return volume === undefined ? ["The number of enabled scheduled jobs changes."]
      : pauseUnknown ? [`${volume.after} ${volume.after === 1 ? "job" : "jobs"} set to run`, `instead of ${volume.before}. Pause state unknown, so Automations may still hold some.`]
        : [volume.after > volume.before ? "More scheduled jobs run." : "Fewer scheduled jobs run.", `${volume.after} enabled instead of ${volume.before}.`];
    default: return [SETTINGS_V2_EFFECT_TEXT[code]];
  }
};
/** Webhook endpoint effects: names, paths and answer modes, never prompts. */
const endpointEffect = (label: string, { start, code, count, names, targets, routes, volume, paths, modes, builtin }: SettingsV2Effect, catalog?: SettingsCatalog): readonly [string, string?] => {
  const listed = jobNames(names, count).replace(/ jobs$/u, " endpoints");
  const route = (value: SettingsV2CronRoute) => cronRouteLabel(label, value, catalog);
  switch (code) {
    case "builtin-endpoint-changed": return builtin === "returns" ? ["The built-in endpoint accepts requests again.", "/webhook/invoke is used while no endpoint is defined."]
      : ["The built-in endpoint stops accepting requests.", start === undefined ? "/webhook/invoke is replaced by the endpoints defined here." : "/webhook/invoke is replaced by the endpoints in the new folder."];
    case "folder-endpoints-stopped": return [count === 1 ? "A Webhook endpoint stops accepting requests." : "Webhook endpoints stop accepting requests.", `${listed}.`];
    case "interaction-starts-run": return [count === 1 ? "A new Webhook endpoint can start work." : "New Webhook endpoints can start work.", `${listed}.`];
    case "endpoint-path-changed": {
      const single = paths?.length === 1 && count === 1 ? paths[0]! : undefined;
      // Another endpoint or a saved pattern may still take the old path, so only this endpoint's own route is described.
      if (single !== undefined) return [`${single.name} accepts requests at a different path.`, `${single.after} instead of ${single.before}.${start === undefined ? " This endpoint no longer answers at the old path." : ""}`];
      return ["Webhook endpoints accept requests at different paths.", `${paths === undefined ? `${listed}.` : `${paths.map(({ name, before, after }) => `${name}: ${after} instead of ${before}.`).join(" ")}${moreJobs(count, paths.length)}`}${start === undefined ? " These endpoints no longer answer at their old paths." : ""}`];
    }
    case "endpoint-mode-changed": {
      const word = (mode: "sync" | "async") => mode === "sync" ? "while the caller waits" : "later";
      const single = modes?.length === 1 && count === 1 ? modes[0]! : undefined;
      if (single !== undefined) return [`${single.name} answers ${word(single.after)}.`, single.after === "async"
        ? "The caller gets a request ID and looks the answer up, instead of waiting for it." : "The caller gets the answer in the same request, instead of a request ID."];
      return ["Webhook endpoints answer differently.", `${modes === undefined ? `${listed}.` : `${modes.map(({ name, before, after }) => `${name}: ${word(after)} instead of ${word(before!)}.`).join(" ")}${moreJobs(count, modes.length)}`}`];
    }
    case "notification-destination-changed": {
      const single = targets?.length === 1 && count === 1 ? targets[0]! : undefined;
      if (single !== undefined) {
        const { name, before, after } = single;
        if (after.kind === "off") return [`${name} results are no longer sent.`, before === undefined || before.kind === "off" ? undefined : `They went to ${targetLabel(before)}.`];
        if (after.kind === "inherited") return [`${name} results go back to the inherited destination.`, "It is not pinned."];
        return [`${name} results go to a chosen destination.`, `${before === undefined || before.kind === "off" ? `${chosenLabel(after.label)}.` : `${chosenLabel(after.label)}, instead of ${targetLabel(before)}.`}`];
      }
      return ["Webhook endpoint results go to different destinations.", targets === undefined ? `${listed}.` : `${targets.map(({ name, before, after }) => after.kind === "off"
        ? `${name}: no longer sent.${before === undefined || before.kind === "off" ? "" : ` It went to ${targetLabel(before)}.`}`
        : `${name}: ${targetLabel(after)}${before === undefined || before.kind === "off" ? "" : `, instead of ${targetLabel(before)}`}.`).join(" ")}${moreJobs(count, targets.length)}`];
    }
    case "trigger-route-changed": {
      const single = routes?.length === 1 && count === 1 ? routes[0]! : undefined;
      if (single !== undefined) return [`${single.name} uses a different model.`, `${route(single.after)}${single.before === undefined ? "" : ` instead of ${route(single.before)}`}. Usage and cost can change with it.`];
      return ["Webhook endpoints use different models.", `${routes === undefined ? `${listed}.` : `${routes.map(({ name, before, after }) => `${name}: ${route(after)}${before === undefined ? "" : ` instead of ${route(before)}`}.`).join(" ")}${moreJobs(count, routes.length)}`} Usage and cost can change with them.`];
    }
    case "trigger-volume-changed": return volume === undefined ? ["The number of accepting Webhook endpoints changes."]
      : [volume.after > volume.before ? "More Webhook endpoints accept requests." : "Fewer Webhook endpoints accept requests.", `${volume.after} accepting instead of ${volume.before}.`];
    default: return [SETTINGS_V2_EFFECT_TEXT[code]];
  }
};
const channelEffect = (label: string, { channel, code, count, names, before, after, address, port, mb, retention, runLimit, pollWatchdog, label: parameter }: SettingsV2Effect, changes: readonly SettingsV2Change[]) => {
  const name = channel === undefined ? "Channel" : channel === "webhook-endpoints" ? "Webhook" : channel === "helpers" ? "Background work" : expandedTitles[channel];
  const socket = port === undefined ? undefined : port === 0 ? `${address ? `${address}, ` : ""}automatic port` : address ? `${address}, port ${port}` : `port ${port}`;
  const audience = channel === "telegram" ? "chats" : "channels";
  const listed = `${count ?? 0} listed ${count === 1 ? audience.slice(0, -1) : audience}`;
  const changeTo = (field: SettingsV2Field) => {
    const value = changes.find((change) => change.field === field)?.after;
    return value?.state === "value" ? value.value : undefined;
  };
  switch (code) {
    case "listener-exposure-changed": return [after === "Other machines" ? `Other machines can reach the ${name} listener.` : `The ${name} listener stops accepting connections from other machines.`,
      after === "Other machines" ? `${socket ? `${socket}. ` : ""}Every request must carry the stored bearer.` : undefined];
    case "listener-auth-changed": return [after === "Required" ? `The ${name} listener asks for a bearer.` : `The ${name} listener no longer asks for a bearer.`,
      address !== undefined && listenerLoopback(address) ? "It stays on this machine." : undefined];
    case "webhook-run-limit-changed": return ["The default Webhook run limit changes.",
      runLimit === undefined ? undefined : `${runLimitDisplay(runLimit.afterMs)} instead of ${runLimitDisplay(runLimit.beforeMs)}.`];
    case "telegram-poll-watchdog-changed": return ["The Telegram polling watchdog changes.",
      pollWatchdog === undefined ? undefined : `${pollWatchdogDisplay(pollWatchdog.afterMs)} instead of ${pollWatchdogDisplay(pollWatchdog.beforeMs)}.`];
    case "channel-retention-changed": {
      if (retention === undefined) return ["Webhook request status retention changes.", after && before ? `${after} instead of ${before}.` : undefined];
      const { beforeMs, afterMs, beforeCount, afterCount } = retention;
      return [afterMs > beforeMs ? "Request statuses are kept longer." : afterMs < beforeMs ? "Request statuses are kept for less time."
        : "The number of stored request statuses changes.", [afterMs !== beforeMs ? `${durationDisplay(afterMs)} instead of ${durationDisplay(beforeMs)}.` : "",
        afterCount !== beforeCount ? `Keep up to ${afterCount} requests instead of ${beforeCount}.` : ""].filter(Boolean).join(" ")];
    }
    case "channel-allow-all": return [`${channel === "telegram" ? "Any Telegram chat that finds the bot" : "Any Slack channel the bot can see"} can talk to ${label}.`,
      count === 1 ? `The ${listed} is kept but no longer limits anyone.` : count ? `The ${listed} are kept but no longer limit anyone.` : "No listed IDs limit access."];
    case "channel-activation": return [`${name} turns ${after === "On" ? "on" : "off"}.`, after === "On" && count ? `People in the ${listed} can start work for ${label}.` : undefined];
    case "channel-audience-changed": return parameter ? ["Slack shortcuts post to a different default channel.", `${after} instead of ${before}.`]
      : [`${name} limits access to ${listed}.`, names?.length ? `Newly listed: ${names.join(", ")}.` : undefined];
    case "group-trigger-changed": {
      const mode = changeTo("telegram.groupMode");
      return mode === "any" ? [`${label} answers every Telegram group message.`, "Not just mentions and replies."]
        : mode === "mention" ? [`${label} answers mentions and replies in Telegram groups.`]
          : mode === "listen" ? [`${label} reads earlier group messages before replying to a mention or reply.`]
            : [`The Telegram group or topic messages ${label} answers change.`];
    }
    case "interaction-starts-run": return [`${channel === "telegram" ? count === 1 ? "A Telegram command" : "Telegram commands" : count === 1 ? "A Slack shortcut or Home button" : "Slack shortcuts or Home buttons"} can start work for ${label}.`, names?.join(", ")];
    case "attachment-budget-changed": {
      if (channel === "webhook") return [Number.parseFloat(after ?? "0") > Number.parseFloat(before ?? "0") ? "Larger uploads are accepted." : "Smaller uploads are accepted.", mb === undefined ? undefined : `Up to ${mb} MB each.`];
      const [oldDownload, oldUpload] = before?.split(" / ") ?? [];
      const [download, upload] = after?.split(" / ") ?? [];
      if (download && upload && oldDownload === download && oldUpload) return [Number.parseFloat(upload) > Number.parseFloat(oldUpload) ? "Larger Telegram uploads are accepted." : "Telegram accepts smaller uploads.", `Up to ${upload} each.`];
      if (download && upload && oldUpload === upload && oldDownload) return [Number.parseFloat(download) > Number.parseFloat(oldDownload) ? "Larger Telegram downloads are accepted." : "Telegram accepts smaller downloads.", `Up to ${download} each.`];
      return ["Telegram’s file limits change.", after ? `Download / upload: ${after} instead of ${before}.` : undefined];
    }
    case "channel-context-changed": return after === "Off" ? [`${label} stops reading earlier Slack messages before answering.`] : [`${label} reads the Slack thread before answering.`, after ? `Up to ${after} earlier messages are sent to the model.` : undefined];
    case "send-scope": {
      const constraints = [changeTo("telegram.sendTools.scope") === "producing-conversation" ? "Only to the conversation that asked." : undefined,
        changeTo("telegram.sendTools.pathScope") === "run-output" ? "Only files the run produced." : undefined].filter(Boolean).join(" ");
      return constraints ? [`${label} limits how Telegram sends files.`, constraints] : [`${label} changes where it can send files or how it mirrors Telegram topics as projects.`];
    }
    default: return [];
  }
};
export function SettingsEffects({ effects, label, changes = [], undo = false, basic, catalog }: { readonly label: string; readonly effects: readonly SettingsV2Effect[]; readonly changes?: readonly SettingsV2Change[]; readonly undo?: boolean;
  readonly basic?: Partial<Record<keyof typeof headings, readonly ReactNode[]>>; readonly catalog?: SettingsCatalog }) {
  const copy = effectCopy(label);
  const count = effects.length + Object.values(basic ?? {}).reduce((sum, items) => sum + items.length, 0);
  if (!count) return null;
  return <section className="cap-effects"><header><h3>{undo ? "What undoing allows" : "What these changes allow"}</h3><span>{count} {count === 1 ? "thing" : "things"} to check</span></header>
    {(Object.keys(headings) as (keyof typeof headings)[]).map((heading) => {
      const rows = effects.filter(({ code }) => SETTINGS_V2_EFFECTS[code][0] === heading);
      if (rows.length === 0 && !basic?.[heading]?.length) return null;
      return <div className="cap-effect-category" key={heading}><h4>{headings[heading]}</h4><ul>{rows.map((effect) => {
        const { code, count, order, strict, channel } = effect;
        const capability = SETTINGS_V2_EFFECTS[code][1];
        const first = order?.[0];
        const lead = code === "ollama-credential-required" && strict === true ? "Web search is unavailable until a key is bound."
          : first === undefined ? copy[code][0] : `${code === "search-audience" ? "Search queries" : "Fetch URLs"} go to ${settingsV2WebBackendLabel(first)}${order!.length > 1 ? " first" : ""}.`;
        if (channel) {
          const [title, detail] = channel === "cron" ? cronEffect(label, effect, catalog) : channel === "webhook-endpoints" ? endpointEffect(label, effect, catalog) : channelEffect(label, effect, changes);
          const configured = effect.start === undefined ? undefined : ({ "trigger-schedule-changed": "The configured schedule changes.",
            "notification-destination-changed": "The configured result destination changes.", "trigger-route-changed": "The configured model route changes.",
            "endpoint-path-changed": "The configured endpoint path changes.", "endpoint-mode-changed": "The configured answer mode changes.",
          } as Partial<Record<SettingsV2Effect["code"], string>>)[code];
          return <li key={`${code}:${channel}:${effect.removed ? "removed" : ""}:${effect.start ?? ""}`}><strong>{configured ?? title ?? lead}</strong>{detail ? ` ${detail}` : ""} <small>{channel === "webhook-endpoints" ? "Webhook" : channel === "helpers" ? "Background work" : expandedTitles[channel]}{effect.start === "shell" ? " · This run only" : effect.start === "managed" ? " · Next managed start" : ""}</small></li>;
        }
        return <li key={code}><strong>{lead}</strong>{order && order.length > 1 ? ` Next, if needed: ${order.slice(1).map(settingsV2WebBackendLabel).join(", then ")}.` : copy[code][1] ? ` ${copy[code][1]}` : null}{count === undefined ? "" : ` (${count} ${count === 1 ? "folder" : "folders"})`} <small>{capability === "settings" || capability === "channels" ? "Config file" : capability === "endpoints" ? "Webhook" : expandedTitles[capability]}</small></li>;
      })}{basic?.[heading]?.map((row, i) => <li key={i}>{row}</li>)}</ul></div>;
    })}</section>;
}
export const expandedIssueText: Record<SettingsV2Issue["code"], string> = {
  "trigger-folder-rejected": unsafeFolder,
  "path-platform-unsupported": "Path editing isn’t available on Windows. Change this binding in the owner terminal.",
  "invalid-value": "Check the value or choose a supported one.", "unknown-row": "The saved list changed. Refresh and review again.",
  inapplicable: "This setting isn’t applicable with the other settings in this draft.", "unsafe-path": "A path is missing or unsafe. Check it in the agent folder. Cron and Webhook folders must be trusted and fit within 64 Markdown files, 64 KiB per file, and 1 MiB total.",
  "collection-too-large": "At most 32 entries per list and 64 edits per review are supported.", "prompt-too-large": "An inline prompt exceeds 8 KiB.",
  "request-too-large": "These edits exceed 64 KiB. Review fewer changes together.", "response-too-large": "The review exceeds 128 KiB. Review fewer changes together.",
  "candidate-invalid": "The composed settings did not pass validation. Check the draft or run mono-agent validate in the agent folder.",
  "undo-unavailable": "The exact backup could not be verified.", "plugin-declarations-changed": "Plugin declarations changed. Restore this file in the owner terminal.",
  "model-unavailable": "Choose a model available to the running agent.", "needs-agent-tools": "Allow the required Agent tools without changing deny rules.",
  "mcp-unavailable": "The server list or reserved computer-use name could not be verified. Load the selected MCP file with the agent, or check its names and transports.",
  "credential-bound": "Locked while a key is bound. Detach it in the owner terminal and restart before changing its destination. Credential changes cannot be undone here.",
  "route-stranded": "A configured text route would become unavailable. Select a compatible loaded route first or include its replacement in this review.",
  "opaque-row": "This row has settings the console can’t safely replace or remove. Keep it or edit it in the agent folder.",
  "environment": "Set by the environment.",
  "needs-bearer": "Store a client bearer where the next start can find it before allowing other machines.",
  "needs-token": "Needs a bot token. Store it here before turning Telegram on.",
  "needs-both-tokens": "Needs both tokens. Store a bot token and an app token before turning Slack on.",
  "needs-audience": "Choose who can talk to the agent. An empty list lets no one in; it never means everyone.",
  "setup-unfinished": "Token setup is unfinished. Check the stored tokens before continuing.",
  "credential-fence-unreadable": "Token setup can’t be verified. Use the owner terminal to identify the file that needs repair.",
  "durable-env-unavailable": "The saved environment could not be verified. Check the selected dotenv in the owner terminal.",
  "save-not-confirmed": "Token save not confirmed. Check the stored tokens before continuing.",
  "topic-chat": "Enter a valid chat ID. In Listed chats, the chat must be on the allowed list.",
  "thread-reply-needs-ack": "Set First reply before choosing Reply in thread.",
  "invalid-schedule": "Check the schedule: five fields (minute, hour, day of month, month, day of week) and a time zone such as Europe/Rome or UTC.",
  "duplicate-job": "Each job needs its own ID, including disabled jobs and jobs from the folder or the environment.",
  "cron-legacy": "This job comes from the older single-job settings. Move it into the job list in the agent folder before adding jobs here.",
  "cron-legacy-revealed": "Removing the last job would bring back the older single-job settings in the config file. Remove those in the agent folder first, or keep a job here.",
  "destination-unavailable": "Choose Off or a listed destination. Inherited can’t be chosen again once changed.",
  "destination-removed": "A job’s result goes to a chat or channel this review removes from the allowed list. Keep it listed or choose another destination.",
  "cron-unknown-setting": "This job has settings the console doesn’t know. Edit it in the agent folder.",
  "cron-start-rejected": "The next start would reject the job list. Check the jobs here and in the folder.",
  "effort-unsupported": "Use an effort this job’s model supports, or the model’s default.",
  "duplicate-endpoint": "Each endpoint needs its own name and path, including disabled endpoints and endpoints from the folder or the environment. Paths are compared without regard to case.",
  "endpoint-path-pattern": "Use a literal path such as /hooks/harbor: segments of letters, digits, dots, hyphens, underscores and tildes, with no trailing slash. Route patterns are kept as written and edited in the agent folder.",
  "endpoint-path-overlap": "Another endpoint’s route pattern, or the listener’s request-status route, may reach this path. Choose a path outside them.",
  "endpoint-legacy": "This endpoint comes from the older single-endpoint settings. Move it into the endpoint list in the agent folder before adding endpoints here.",
  "endpoint-legacy-revealed": "Removing the last endpoint would bring back the older single-endpoint settings in the config file. Remove those in the agent folder first, or keep an endpoint here.",
  "endpoint-unknown-setting": "This endpoint has settings the console doesn’t know. Edit it in the agent folder.",
  "endpoint-start-rejected": "The next start would reject the endpoint list. Check the endpoints here and in the folder.",
};
const startRejections = {
  "unsafe-folder": unsafeFolder,
  "oversized-folder": oversizedFolder,
  "path-overlap": "an endpoint path may overlap another endpoint or a request-status route",
  "too-many-jobs": "it would load more jobs than the agent runs, with that folder’s jobs added",
  "duplicate-job": "two of its jobs would share an ID",
  "invalid": "a job there doesn’t load",
  "duplicate-endpoint": "two of its endpoints would share a name or path",
} satisfies Record<NonNullable<SettingsV2Issue["reason"]>, string>;
/** The refusal text for one issue, naming an unknown Cron key in code, or the start that would reject the job list. */
export function expandedIssueContent(issue: SettingsV2Issue): ReactNode {
  if (issue.code === "cron-unknown-setting" && issue.key !== undefined) return <>This job has settings the console doesn’t know (<code>{issue.key}</code>). Edit it in the agent folder.</>;
  if (issue.code === "endpoint-unknown-setting" && issue.key !== undefined) return <>This endpoint has settings the console doesn’t know (<code>{issue.key}</code>). Edit it in the agent folder.</>;
  const start = issue.start === "shell" ? "A start from this shell" : "The next managed start";
  if (issue.code === "trigger-folder-rejected" && issue.reason !== undefined) {
    const detail = startRejections[issue.reason];
    return issue.reason === "unsafe-folder" || issue.reason === "oversized-folder" ? `${issue.start === "shell" ? "For a start from this shell: " : ""}${detail}`
      : `${start} would reject this folder: ${issue.reason === "invalid" && issue.field === "webhook.dir" ? "an endpoint there doesn’t load" : detail}.`;
  }
  if (issue.field === "webhook.endpoints") {
    if (issue.code === "endpoint-start-rejected" && issue.reason !== undefined) return `${start} would reject the endpoint list: ${issue.reason === "invalid" ? "an endpoint there doesn’t load" : startRejections[issue.reason]}.`;
    if (issue.code === "unsafe-path" && issue.start !== undefined) return `${start} would refuse its Webhook endpoints folder: it is missing or unsafe. Folders must be trusted and fit within 64 Markdown files, 64 KiB per file, and 1 MiB total.`;
    if (issue.code === "effort-unsupported") return "Use an effort this endpoint’s model supports, or the model’s default.";
    if (issue.code === "destination-unavailable") return "Choose Off or a listed destination. Inherited can’t be chosen again once changed.";
    if (issue.code === "destination-removed") return "An endpoint’s result goes to a chat or channel this review removes from the allowed list. Keep it listed or choose another destination.";
  }
  if (issue.code === "cron-start-rejected" && issue.start !== undefined && issue.reason !== undefined) {
    return `${issue.start === "shell" ? "A start from this shell" : "The next managed start"} would reject the job list: ${startRejections[issue.reason]}.`;
  }
  if (issue.code === "unsafe-path" && issue.start !== undefined) {
    return `${issue.start === "shell" ? "A start from this shell" : "The next managed start"} would refuse its scheduled jobs folder: it is missing or unsafe. Folders must be trusted and fit within 64 Markdown files, 64 KiB per file, and 1 MiB total.`;
  }
  if (issue.code === "destination-removed" && issue.field !== undefined && issue.field !== "cron.jobs") return "A scheduled job sends its result here, and this review removes it. Keep it listed or change that job’s destination.";
  return expandedIssueText[issue.code];
}
function RowFacts({ row, catalog }: { readonly row: SettingsV2ModelRow; readonly catalog: SettingsCatalog }) {
  const facts = Object.entries(row.cells).filter(([key]) => !["name", "alias", "id"].includes(key));
  return <>{facts.map(([key, cell], index) => <span key={key}>{index > 0 && " · "}{key === "prompt" && typeof cell === "object" && "digest" in cell
    ? `Prompt written here, ${cell.bytes} bytes` : <>{modelLabels[key] ?? providerLabels[key] ?? rowLabels[key] ?? key}: {key === "model" && cell === "@choices" ? "Picks per call from its approved models" : key === "model" && typeof cell === "string" ? <ModelName model={cell} catalog={catalog} />
      : Array.isArray(cell) ? cell.join(", ") : typeof cell === "boolean" ? cell ? "On" : "Off" : choices[String(cell)] ?? String(cell)}</>}</span>)}</>;
}
function ExpandedValues({ value, order = false, megabytes = false }: { readonly value: SettingsV2Value; readonly order?: boolean; readonly megabytes?: boolean }) {
  if (value.state !== "value") return <>{value.state === "unset" ? "Default" : value.state === "oversized" ? `${value.count} retained entries` : "Not representable"}</>;
  const raw = scalar(value);
  if (megabytes && typeof raw === "number") return <>{raw / 1_000_000} MB</>;
  if (order && Array.isArray(raw) && raw.length) return <>{raw.map((name) => settingsV2WebBackendLabel(String(name))).join(", ")}</>;
  return <>{Array.isArray(raw) ? <code>{raw.length ? raw.join(", ") : "[empty]"}</code> : typeof raw === "boolean" ? raw ? "On" : "Off" : choices[String(raw)] ?? String(raw)}</>;
}

function DefinitionDiff({ before, after, catalog }: { readonly before: readonly SettingsV2Row[]; readonly after: readonly SettingsV2Row[]; readonly catalog: SettingsCatalog }) {
  const cellDiff = (a: SettingsV2ModelRow, b: SettingsV2ModelRow) => {
    const keys = [...new Set([...Object.keys(a.cells), ...Object.keys(b.cells)])].filter((key) => JSON.stringify(a.cells[key]) !== JSON.stringify(b.cells[key]));
    if (!keys.length) return null;
    const shown = (cell: unknown) => cell === undefined ? "Default" : Array.isArray(cell) ? cell.join(", ") : typeof cell === "boolean" ? cell ? "On" : "Off" : choices[String(cell)] ?? String(cell);
    return <>{keys.map((key) => <div className="cap-diff-line" key={key}><span className="cap-before">{modelLabels[key] ?? providerLabels[key] ?? key}: {shown(a.cells[key])}</span><span aria-hidden="true">→</span><strong>{shown(b.cells[key])}</strong></div>)}</>;
  };
  const modelDelta = (old: readonly SettingsV2ModelRow[], next: readonly SettingsV2ModelRow[]) => {
    const match = (a: SettingsV2ModelRow, b: SettingsV2ModelRow) => a.handle === b.handle || a.cells.name !== undefined && a.cells.name === b.cells.name;
    return [...old.filter((row) => !next.some((item) => match(item, row))).map((row) => <div key={row.handle}><s>{String(row.cells.name ?? "Model")}</s> · Removed</div>),
      ...next.flatMap((row) => {
        const prior = old.find((item) => match(item, row));
        const cellChange = prior ? cellDiff(prior, row) : null;
        const diff = prior ? cellChange && <><small>{String(row.cells.name ?? "Model")}</small>{cellChange}</> : <><strong>{String(row.cells.name ?? "Model")}</strong> · Added <small><RowFacts row={row} catalog={catalog} /></small></>;
        return diff ? [<div key={row.handle}>{diff}</div>] : [];
      })];
  };
  const same = (a: SettingsV2Row, b: SettingsV2Row) => a.handle === b.handle || a.cells.id !== undefined && a.cells.id === b.cells.id;
  return <div className="cap-row-diff">{before.filter((row) => !after.some((item) => same(item, row))).map((row) => <div key={row.handle}><s>{String(row.cells.id ?? "Provider")}</s> · Removed</div>)}
    {after.flatMap((row) => {
      const prior = before.find((item) => same(item, row));
      const models = modelDelta(prior?.models ?? [], row.models ?? []);
      if (!prior) return [<div key={row.handle}><strong>{String(row.cells.id ?? "Provider")}</strong> · Added <small><RowFacts row={row} catalog={catalog} /></small>{models}</div>];
      const diff = cellDiff(prior, row);
      return diff || models.length ? [<div key={row.handle}><strong>{String(row.cells.id ?? "Provider")}</strong>{diff}{models}</div>] : [];
    })}</div>;
}

function CronDiff({ before, after, catalog, label }: { readonly before: readonly SettingsV2Row[]; readonly after: readonly SettingsV2Row[]; readonly catalog: SettingsCatalog; readonly label: string }) {
  const id = (row: SettingsV2Row) => String(row.cells.id ?? "Job");
  const prompt = (cell: unknown) => typeof cell === "object" && cell !== null && "bytes" in cell && "digest" in cell ? cell as { readonly bytes: number; readonly digest: string } : undefined;
  const promptSize = (cell: unknown) => prompt(cell) === undefined ? "Not set" : `Written here, ${prompt(cell)!.bytes} bytes`;
  const model = (cells: CronCells) => typeof cells.model === "string" ? catalog.labels.get(canonicalRef(cells.model)) ?? cells.model : `${label}’s model`;
  const lines: readonly (readonly [string, (cells: CronCells) => string])[] = [
    ["Scheduled", (cells) => cells.enabled === false ? "Off" : "On"],
    ["Schedule", (cells) => cronSchedule(cells.expression, cells.timezone)],
    ["Send the result to", destinationName],
    ["Model", model],
    ["Effort", (cells) => typeof cells.effort === "string" ? editorEffort(cells.effort) : "Provider default"],
    ["Conversation", (cells) => typeof cells.conversationId === "string" ? cells.conversationId : "A new one for each run"],
    ["Longest run", (cells) => runLimitDisplay(typeof cells.maxRunMs === "number" ? cells.maxRunMs : defaultCronRunMs)],
    ["Failure notices", (cells) => `At most every ${typeof cells.notifyFailureCooldownHours === "number" ? cells.notifyFailureCooldownHours : defaultFailureNoticeHours} hours`],
  ];
  return <div className="cap-row-diff">
    {before.filter((row) => !after.some((item) => id(item) === id(row))).map((row) => <div key={row.handle}><s>{id(row)}</s> · Removed</div>)}
    {after.flatMap((row) => {
      const prior = before.find((item) => id(item) === id(row));
      if (!prior) return [<div key={row.handle}><strong>{id(row)}</strong> · Added <small>{cronSchedule(row.cells.expression, row.cells.timezone)} · {cronDestination(row.cells) === "off" ? "result off" : `result to ${destinationName(row.cells)}`} · {promptSize(row.cells.prompt)}</small></div>];
      // Prompts compare by digest: a same-length replacement is still a change, and the text never shows.
      const was = prompt(prior.cells.prompt), now = prompt(row.cells.prompt);
      const promptLine = was?.digest === now?.digest ? null : was !== undefined && now !== undefined && was.bytes === now.bytes
        ? <div className="cap-diff-line" key="Prompt"><strong>Prompt replaced · {now.bytes} bytes</strong></div>
        : <div className="cap-diff-line" key="Prompt"><span className="cap-before">Prompt: {promptSize(prior.cells.prompt)}</span><span aria-hidden="true">→</span><strong>{promptSize(row.cells.prompt)}</strong></div>;
      const shown = lines.flatMap(([name, show], index) => [...(index === 2 && promptLine ? [promptLine] : []),
        ...(show(prior.cells) === show(row.cells) ? [] : [<div className="cap-diff-line" key={name}><span className="cap-before">{name}: {show(prior.cells)}</span><span aria-hidden="true">→</span><strong>{show(row.cells)}</strong></div>])]);
      return shown.length ? [<div key={row.handle}><small>{id(row)}</small>{shown}</div>] : [];
    })}
  </div>;
}
function EndpointDiff({ before, after, catalog, label, defaultMode }: { readonly before: readonly SettingsV2Row[]; readonly after: readonly SettingsV2Row[]; readonly catalog: SettingsCatalog; readonly label: string;
  /** The listener default an added endpoint without its own answer inherits, when this review does not change it. */
  readonly defaultMode?: "sync" | "async" | undefined }) {
  const id = (row: SettingsV2Row) => endpointName(row.cells);
  const prompt = (cell: unknown) => typeof cell === "object" && cell !== null && "bytes" in cell && "digest" in cell ? cell as { readonly bytes: number; readonly digest: string } : undefined;
  const answer = (cells: CronCells) => cells.mode === "sync" || cells.mode === "async" ? answerWords[cells.mode] : defaultMode === undefined ? "The listener’s default answer" : answerWords[defaultMode];
  // The arrow travels with the new value, so a wrapped line never ends in one.
  const arrowTo = (value: string) => <span className="cap-diff-after"><span aria-hidden="true">→</span><strong>{value}</strong></span>;
  const promptSize = (cell: unknown) => prompt(cell) === undefined ? "Not set" : `Written here, ${prompt(cell)!.bytes} bytes`;
  const model = (cells: CronCells) => typeof cells.model === "string" ? catalog.labels.get(canonicalRef(cells.model)) ?? cells.model : `${label}’s model`;
  const lines: readonly (readonly [string, (cells: CronCells) => string])[] = [
    ["Accepting requests", (cells) => cells.enabled === false ? "Off" : "On"],
    ["Path", (cells) => typeof cells.path === "string" ? cells.path : "Not set"],
    ["Answer", (cells) => cells.mode === "sync" || cells.mode === "async" ? answerWords[cells.mode] : "The listener’s default"],
    ["Send the result to", destinationName],
    ["Model", model],
    ["Effort", (cells) => typeof cells.effort === "string" ? editorEffort(cells.effort) : "Provider default"],
    ["Longest run", (cells) => typeof cells.maxRunMs === "number" ? runLimitDisplay(cells.maxRunMs) : "The listener’s Longest run"],
  ];
  return <div className="cap-row-diff">
    {before.filter((row) => !after.some((item) => id(item) === id(row))).map((row) => <div key={row.handle}><s>{id(row)}</s> · Removed</div>)}
    {after.flatMap((row) => {
      const prior = before.find((item) => id(item) === id(row));
      if (!prior) {
        const added = prompt(row.cells.prompt);
        return [<div key={row.handle}><strong>{id(row)}</strong> · Added <small><code>{String(row.cells.path ?? "")}</code> · {answer(row.cells)} · {cronDestination(row.cells) === "off" ? "result off" : cronDestination(row.cells) === "inherited" ? "result inherited" : `result to ${destinationName(row.cells)}`} · {added === undefined ? "no prompt" : `prompt written here, ${added.bytes} bytes`}</small></div>];
      }
      // Prompts compare by digest: a same-length replacement is still a change, and the text never shows.
      const was = prompt(prior.cells.prompt), now = prompt(row.cells.prompt);
      const promptLine = was?.digest === now?.digest ? null : was !== undefined && now !== undefined && was.bytes === now.bytes
        ? <div className="cap-diff-line" key="Prompt"><strong>Prompt replaced · {now.bytes} bytes</strong></div>
        : <div className="cap-diff-line" key="Prompt"><span className="cap-before">Prompt: {promptSize(prior.cells.prompt)}</span>{arrowTo(promptSize(row.cells.prompt))}</div>;
      const shown = lines.flatMap(([name, show], index) => [...(index === 3 && promptLine ? [promptLine] : []),
        ...(show(prior.cells) === show(row.cells) ? [] : [<div className="cap-diff-line" key={name}><span className="cap-before">{name}: {show(prior.cells)}</span>{arrowTo(show(row.cells))}</div>])]);
      return shown.length ? [<div key={row.handle}><small>{id(row)}</small>{shown}</div>] : [];
    })}
  </div>;
}
export function ExpandedDiff({ change, catalog, label: agentLabel = "The agent", endpointDefaultMode }: { readonly change: SettingsV2Change; readonly catalog: SettingsCatalog; readonly label?: string;
  /** The listener default an added Webhook endpoint inherits, when known and unchanged by this review. */
  readonly endpointDefaultMode?: "sync" | "async" | undefined }) {
  const kind = SETTINGS_V2_FIELDS[change.field][2];
  if (["tools", "servers", "hosts", "folders"].includes(String(kind)) && change.before.state === "value" && change.after.state === "value") {
    const old = strings(change.before.value), next = strings(change.after.value);
    const added = next.filter((item) => !old.includes(item)), removed = old.filter((item) => !next.includes(item));
    if (added.length || removed.length) return <ul className="cap-list-diff">
      {added.map((item) => <li key={`add:${item}`}><strong>{item}</strong> Added</li>)}
      {removed.map((item) => <li key={`remove:${item}`}><s>{item}</s> Removed</li>)}
    </ul>;
  }
  if (change.field === "webhook.endpoints" && change.before.state !== "oversized" && change.after.state !== "oversized") return <EndpointDiff before={collection(change.before)} after={collection(change.after)} catalog={catalog} label={agentLabel} defaultMode={endpointDefaultMode} />;
  if (change.field === "cron.jobs" && change.before.state !== "oversized" && change.after.state !== "oversized") return <CronDiff before={collection(change.before)} after={collection(change.after)} catalog={catalog} label={agentLabel} />;
  if (change.field === "providers" && change.before.state !== "oversized" && change.after.state !== "oversized") return <DefinitionDiff catalog={catalog} before={collection(change.before)} after={collection(change.after)} />;
  if (change.field === "telegram.pollWatchdogMs") {
    const named = (value: SettingsV2Value) => value.state === "unset" ? pollWatchdogDisplay(defaultPollWatchdogMs)
      : value.state === "value" && typeof value.value === "number" ? pollWatchdogDisplay(value.value) : "Invalid";
    return <div className="cap-diff-line"><span className="cap-before">{named(change.before)}</span><span aria-hidden="true">→</span><strong>{named(change.after)}</strong></div>;
  }
  const listener = isSettingsV2Listener(SETTINGS_V2_FIELDS[change.field][0]);
  if (listener && (kind === "port" || kind === "listener-host" || kind === "duration" || change.field.endsWith(".allowNonLoopback"))) {
    const named = (value: SettingsV2Value) => {
      if (value.state !== "unset" && value.state !== "value") return "Invalid";
      const scalar = value.state === "value" ? value.value : undefined;
      if (kind === "port") return scalar ? String(scalar) : "Automatic";
      if (kind === "listener-host") return listenerLoopback(scalar) ? "This machine only" : String(scalar);
      if (kind === "duration") {
        const ms = typeof scalar === "number" ? scalar : durationDefaults[change.field] ?? 0;
        return change.field === "webhook.maxRunMs" ? runLimitDisplay(ms) : durationDisplay(ms);
      }
      return scalar === true ? "Allowed" : "Not allowed";
    };
    return <div className="cap-diff-line"><span className="cap-before">{named(change.before)}</span><span aria-hidden="true">→</span><strong>{named(change.after)}</strong></div>;
  }
  const order = typeof kind === "object" && "chain" in kind;
  if (!settingsV2Rows(kind) || change.before.state === "oversized" || change.after.state === "oversized") return <div className="cap-diff-line">
    <span className="cap-before"><ExpandedValues value={change.before} order={order} megabytes={kind === "bytes"} /></span><span aria-hidden="true">→</span>
    <strong><ExpandedValues value={change.after} order={order} megabytes={kind === "bytes"} /></strong></div>;
  const old = collection(change.before), next = collection(change.after);
  const label = (row: SettingsV2Row) => String(row.cells.name ?? row.cells.alias ?? row.cells.model ?? (row.cells.command ? `/${String(row.cells.command)}` : row.cells.callbackId ?? row.cells.actionId ?? (row.cells.topicId ? `Topic ${String(row.cells.topicId)}` : "Row")));
  const matches = (a: SettingsV2Row, b: SettingsV2Row) => a.handle === b.handle || label(a) === label(b);
  const orderChanged = kind.ordered && old.length === next.length && old.every((row) => next.some((item) => matches(row, item)))
    && old.some((row, i) => !matches(row, next[i]!));
  return <div className="cap-row-diff">
    {old.filter((row) => !next.some((item) => matches(row, item))).map((row) => <div key={row.handle}><s>{label(row)}</s> · Removed</div>)}
    {next.flatMap((row) => {
      const previous = old.find((item) => matches(row, item));
      if (!previous) return [<div key={row.handle}><strong>{label(row)}</strong> Added <small><RowFacts row={row} catalog={catalog} /></small></div>];
      if (JSON.stringify(previous.cells) === JSON.stringify(row.cells)) return [];
      return [<div className="cap-diff-line" key={row.handle}><span className="cap-before"><RowFacts row={previous} catalog={catalog} /></span><span aria-hidden="true">→</span><strong><RowFacts row={row} catalog={catalog} /></strong></div>];
    })}
    {orderChanged && <div className="cap-diff-line"><span className="cap-before">{old.map(label).join(", ")}</span><span aria-hidden="true">→</span><strong>{next.map(label).join(", ")}</strong></div>}
    {next.length === 0 && old.length === 0 && <span>{change.after.state === "unset" ? "Reset to default" : "Empty list"}</span>}
  </div>;
}
