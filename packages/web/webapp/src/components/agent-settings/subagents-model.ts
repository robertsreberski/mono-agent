import type { SettingsV2BackgroundProjection, SettingsV2Edit, SettingsV2Field, SettingsV2Projection, SettingsV2Row, SettingsV2RowEdit, SettingsV2Scalar, SettingsV2Snapshot } from "../../../../../channel-operator/src/agent-settings-v2.js";
import { INLINE_SUBAGENT_UNGRANTABLE, SUBAGENT_HARD_DENY } from "../../../../../contracts/src/subagent-tools.js";
import { SUBAGENT_AGENT_DEFAULT } from "@mono-agent/contracts/subagent-presentation";
import { durationDisplay } from "./agent-settings-presentation";

/**
 * Pure view model for Settings → Subagents. It reads the negotiated
 * `delegation`, `helpers`, `tools` and `sandbox` groups plus the shared draft,
 * and never infers a live state: saved, loaded and draft stay separate.
 */

export const SUBAGENT_DEFAULTS = {
  perReply: 5, perReplyMax: 10, perTurn: 20, instances: 8, instancesMax: 32, timeoutMs: 14_400_000,
  maxTurns: 100, jobsPerConversation: 4, jobsPerConversationMax: 8, jobsAgentWide: 8, jobsAgentWideMax: 32,
  idleTtlMs: 86_400_000, commandTimeoutMs: 1_800_000, settleMaxMs: 15_000,
} as const;
/** What a saved profile without its own or shared tools gets (DEFAULT_SUBAGENT_TOOLS). */
export const READ_ONLY_TOOLS = ["Read", "Glob", "Grep", "WebFetch", "WebSearch"] as const;
/** The profile `model` value of an earlier Antigravity-only profile, run through the official agy CLI (mirrors @mono-agent/config). */
export const ANTIGRAVITY_ROUTE = "@antigravity-cli";
/** At most this many approved Antigravity models, the agent's own limit. */
export const ANTIGRAVITY_MAX_CHOICES = 32;
export const ANTIGRAVITY_EFFORTS = ["none", "low", "medium", "high", "xhigh", "max"] as const;
/** Antigravity modes, from least to most permissive; auto is the default and skip-permissions is high risk. */
export const ANTIGRAVITY_MODES = [["read-only", "Read only"], ["accept-edits", "Accept edits"], ["auto", "Auto"], ["skip-permissions", "Skip permissions"]] as const;
export const ANTIGRAVITY_MODE_LABEL: Readonly<Record<string, string>> = Object.fromEntries(ANTIGRAVITY_MODES);
/** The profile `model` value for a role choosing among its listed approved models, native or Antigravity (mirrors @mono-agent/config). */
export const CHOICES_ROUTE = "@choices";
/**
 * A role's `modelChoices` value for every approved model, native or Antigravity alike, current and
 * approved later. It is itself the authorization: no `shareWithAntigravity` goes with it. Never expanded: a list is
 * always exactly that list.
 */
export const ALL_CHOICES = "@all";
/**
 * A role's `defaultModel` value, only with every approved model (`modelChoices: "@all"`) and only where the agent
 * negotiated it: a start that names no model runs the agent's configured default model (`runtime.model`), never the
 * conversation's, the shared profile model or a fallback. Not an approved model: never listed, ticked or depended on.
 */
export const AGENT_DEFAULT = SUBAGENT_AGENT_DEFAULT;
/** Every approved model with the agent's configured default model as its default: a native route of its own. */
export const isAgentDefault = (cells: Readonly<Record<string, unknown>>) => cells.model === CHOICES_ROUTE && cells.modelChoices === ALL_CHOICES && cells.defaultModel === AGENT_DEFAULT;
/** An approved model a role may list: where it runs and what it runs. */
export interface RoleChoice {
  readonly name: string;
  readonly source: "native" | "agy";
  /** The native model reference, or the exact Antigravity model ID. */
  readonly id: string;
  readonly label?: string;
  /** For an Antigravity model listed at several efforts: each effort's exact ID. */
  readonly efforts?: Readonly<Record<string, string>>;
}
/** An approved model row that runs in Antigravity. */
export const isAntigravityChoice = (cells: Readonly<Record<string, unknown>>) => cells.model === ANTIGRAVITY_ROUTE;
/** The efforts an Antigravity choice row lists (`effort=exact-id` cells), lowest first; undefined for an exact ID. */
export function antigravityRowEfforts(cells: Readonly<Record<string, unknown>>): Readonly<Record<string, string>> | undefined {
  if (!Array.isArray(cells.antigravityEfforts)) return undefined;
  const pairs = (cells.antigravityEfforts as unknown[]).flatMap((entry) => typeof entry === "string" && /^[a-z]+=.+$/u.test(entry) ? [entry.split("=") as [string, string]] : []);
  return Object.fromEntries(ANTIGRAVITY_EFFORTS.flatMap((effort) => { const found = pairs.find(([key]) => key === effort); return found ? [[effort, found[1]]] : []; }));
}
/** A listed model's efforts as the `effort=exact-id` cells a choice row stores. */
export const antigravityEffortCells = (efforts: Readonly<Record<string, string>>) => ANTIGRAVITY_EFFORTS.flatMap((effort) => efforts[effort] === undefined ? [] : [`${effort}=${efforts[effort]}`]);
/** An approved model name derived from a discovered model ID: lowercase kebab-case, at most 40 characters. */
export function antigravityChoiceName(id: string): string {
  return id.toLowerCase().replace(/[^a-z0-9-]+/gu, "-").replace(/-+/gu, "-").replace(/^-|-$/gu, "").slice(0, 40).replace(/-$/u, "") || "model";
}
/** Tools Antigravity exercises itself; a block on any of them refuses the profile. */
export const ANTIGRAVITY_CAPABLE_TOOLS = ["Read", "Glob", "Grep", "Write", "Edit", "Bash", "Exec", "WebFetch", "WebSearch"] as const;
/** Tools the agent itself needs for delegation; setup appends only these, only to a restrictive list. */
export const PARENT_DELEGATION_TOOLS = ["Agent", "AgentManage"] as const;
/**
 * Legacy spellings the runtime still matches (app `LEGACY_TOOL_ALIASES`,
 * packages/app/src/tools/known-tools.ts). Kept in step by hand: the console
 * can't import app sources.
 */
const LEGACY_TOOL_ALIASES: Readonly<Record<string, string>> = {
  slack_send_message: "SlackSendMessage", telegram_send_message: "TelegramSendMessage", telegram_send_document: "TelegramSendFile",
  telegram_send_photo: "TelegramSendFile", memory_recall: "MemoryRecall", read_skill: "ReadSkill", ask_collaborator: "AskCollaborator",
};
export const canonicalTool = (name: string) => LEGACY_TOOL_ALIASES[name] ?? name;
/** Never available to a saved profile's subagent, whatever it lists. */
export const neverForProfiles = (name: string) => (SUBAGENT_HARD_DENY as readonly string[]).includes(canonicalTool(name));
/** Never grantable through an inline ceiling (AskParent is injected, not granted). */
export const neverForInline = (name: string) => (INLINE_SUBAGENT_UNGRANTABLE as readonly string[]).includes(canonicalTool(name));

type Draft = Partial<Record<SettingsV2Field, SettingsV2Edit>>;
export interface SubagentSources {
  readonly groups: readonly SettingsV2Snapshot[];
  readonly expanded: Draft;
}

export interface Reader {
  readonly projection: (id: SettingsV2Field) => SettingsV2Projection | undefined;
  /** The saved file value, `undefined` when unset or unreadable. */
  readonly saved: (id: SettingsV2Field) => unknown;
  /** Draft-aware: the drafted value, else the saved one. */
  readonly value: (id: SettingsV2Field) => unknown;
  readonly dirty: (id: SettingsV2Field) => boolean;
  readonly group: (group: SettingsV2Snapshot["group"]) => SettingsV2Snapshot | undefined;
}

export function reader({ groups, expanded }: SubagentSources): Reader {
  const projection = (id: SettingsV2Field) => groups.flatMap((group) => group.fields).find((field) => field.id === id);
  const saved = (id: SettingsV2Field) => { const field = projection(id); return field?.saved.state === "value" ? field.saved.value : undefined; };
  return {
    projection, saved,
    value: (id) => { const edit = expanded[id]; return edit?.kind === "set" ? edit.value : edit?.kind === "unset" ? undefined : edit?.kind === "rows" ? undefined : saved(id); },
    dirty: (id) => expanded[id] !== undefined,
    group: (name) => groups.find((group) => group.group === name),
  };
}

const num = (raw: unknown): number | undefined => typeof raw === "number" && Number.isFinite(raw) ? raw : undefined;
export const strings = (raw: unknown): readonly string[] => Array.isArray(raw) ? raw.filter((item): item is string => typeof item === "string") : [];

/** Short jobs reserve 10% for settlement, long jobs up to 15 s (agent-tool settlement margin). */
export const settleMs = (capMs: number) => Math.min(SUBAGENT_DEFAULTS.settleMaxMs, Math.max(1, Math.floor(capMs / 10)));

export type ToolPolicy = "allowed" | "needs-tools" | "denied" | "unknown";
/** One of the agent's own tools: allowed, absent from an explicit list, always blocked, or not readable here. */
export type ToolState = "allowed" | "missing" | "denied" | "unknown";
/** Configured off; on and usable; configured on but blocked by the agent's tools; or not knowable here. */
export type FeatureState = "on" | "off" | "blocked" | "unknown";
export interface Availability {
  /** `subagents.enabled`, as drafted or saved. */
  readonly delegation: boolean;
  /** Settings as configured (`subagents.inline.enabled`, `subagents.instances.enabled`); not whether they can run. */
  readonly inlineSet: boolean;
  readonly persistentSet: boolean;
  /** Without Agent nothing starts; without AgentManage only foreground one-off subagents run. */
  readonly agentTool: ToolState;
  readonly manageTool: ToolState;
  /** Whether any subagent can start: delegation on and Agent usable. */
  readonly starts: FeatureState;
  /** Subagents the agent describes itself at call time, effective. */
  readonly inline: FeatureState;
  /** Subagents that keep their own conversation, effective; background ones are persistent. */
  readonly persistent: FeatureState;
  /** Agent and AgentManage together, for setup. */
  readonly tools: ToolPolicy;
  readonly deniedTools: readonly string[];
  readonly missingTools: readonly string[];
  /** The agent's own block list could be read (an opaque or oversized list is not empty). */
  readonly deniedKnown: boolean;
  readonly denied: readonly string[];
  /** Background work as drafted or saved; unknown when this agent doesn't report it; blocked when its storage is unusable. */
  readonly background: "on" | "off" | "unknown" | "unsupported" | "blocked";
  /** Every requirement for background subagents holds in the draft. */
  readonly backgroundSubagents: boolean;
  /** Why background subagents aren't available, most fundamental first. */
  readonly reasons: readonly string[];
}

/** A list field is known when drafted, or saved as unset or a readable value. */
function listKnown(r: Reader, field: SettingsV2Field): boolean {
  if (r.dirty(field)) return true;
  const projection = r.projection(field);
  return projection !== undefined && projection.unavailable === undefined && (projection.saved.state === "unset" || projection.saved.state === "value");
}

export function availability(r: Reader, background: SettingsV2BackgroundProjection | undefined, label: string): Availability {
  const delegation = r.value("subagents.enabled") === true;
  const inlineSet = r.value("subagents.inline.enabled") !== false;
  const persistentSet = r.value("subagents.instances.enabled") !== false;
  const toolsGroup = r.group("tools") !== undefined;
  const allowKnown = toolsGroup && listKnown(r, "tools.allowedTools");
  const deniedKnown = toolsGroup && listKnown(r, "tools.disallowedTools");
  const allow = r.value("tools.allowedTools");
  const denied = deniedKnown ? strings(r.value("tools.disallowedTools")).map(canonicalTool) : [];
  const list = Array.isArray(allow) ? strings(allow).map(canonicalTool) : undefined;
  const toolState = (tool: string): ToolState => denied.includes(tool) ? "denied"
    : allowKnown && list !== undefined && !list.includes("*") && !list.includes(tool) ? "missing"
    : allowKnown && deniedKnown ? "allowed" : "unknown";
  const agentTool = toolState("Agent"), manageTool = toolState("AgentManage");
  const deniedTools = PARENT_DELEGATION_TOOLS.filter((tool) => toolState(tool) === "denied");
  const missingTools = PARENT_DELEGATION_TOOLS.filter((tool) => toolState(tool) === "missing");
  const tools: ToolPolicy = deniedTools.length ? "denied" : agentTool === "unknown" || manageTool === "unknown" ? "unknown" : missingTools.length ? "needs-tools" : "allowed";
  const effective = (state: ToolState): FeatureState => state === "allowed" ? "on" : state === "unknown" ? "unknown" : "blocked";
  const starts: FeatureState = !delegation ? "off" : effective(agentTool);
  const inline: FeatureState = !inlineSet || starts === "off" ? "off" : starts;
  const persistent: FeatureState = !persistentSet || starts === "off" ? "off" : starts !== "on" ? starts : effective(manageTool);
  const supported = background?.support;
  const jobs = background === undefined || supported === "invalid" ? "unknown" as const : supported !== "supported" ? "unsupported" as const
    : background.protection?.blocked ? "blocked" as const
    : (r.dirty("processJobs.enabled") ? r.value("processJobs.enabled") === true : background.saved?.enabled === true) ? "on" as const : "off" as const;
  const blockedText = (tool: string, state: ToolState) => state === "denied" ? `${tool} is always blocked for ${label}` : `${label}’s tool list doesn’t allow ${tool}`;
  const reasons = [
    ...(!delegation ? ["Delegation is off."] : []),
    ...(agentTool === "denied" || agentTool === "missing" ? [`${blockedText("Agent", agentTool)}, so no subagent can start.`]
      : agentTool === "unknown" ? [`${label}’s tool policy couldn’t be read here, so whether subagents can start isn’t known.`]
      : manageTool === "denied" || manageTool === "missing" ? [`${blockedText("AgentManage", manageTool)}, so only one-off subagents run, while the reply waits.`]
      : manageTool === "unknown" ? [`${label}’s tool policy couldn’t be read here, so whether persistent subagents can run isn’t known.`] : []),
    ...(!persistentSet ? ["Persistent subagents are off. Background subagents are persistent."] : []),
    ...(jobs === "off" ? ["Background work is off."] : jobs === "unknown" ? ["Background work isn’t reported by this agent."]
      : jobs === "blocked" ? ["Background job storage can’t be used, so background commands and turns are refused. Run mono-agent doctor in the agent folder."]
      : jobs === "unsupported" ? [supported === "platform-unsupported" ? "Background work isn’t available on Windows." : `Background work needs ${label}’s model routes to run on the built-in runtime.`] : []),
  ];
  return { delegation, inlineSet, persistentSet, agentTool, manageTool, starts, inline, persistent, tools, deniedTools, missingTools, deniedKnown, denied, background: jobs,
    backgroundSubagents: delegation && persistent === "on" && jobs === "on", reasons };
}

export type LimitId = "per-reply" | "per-turn" | "jobs-per-conversation" | "kept" | "jobs-agent-wide";
export interface Limit {
  readonly id: LimitId; readonly label: string; readonly value: number; readonly field: SettingsV2Field;
  /** Set in the file, not the built-in default. */
  readonly set: boolean;
  /** Shared with background commands and every conversation. */
  readonly shared?: true;
  readonly note: string;
}
export interface Capacity {
  /** Off: none can start; unknown: not knowable here; reply: while one reply waits; background: background subagents in one conversation. */
  readonly mode: "off" | "unknown" | "reply" | "background";
  /** The configured ceiling, never a promise of free slots. */
  readonly atOnce: number;
  readonly binding: readonly Limit[];
  readonly limits: readonly Limit[];
  readonly run: { readonly ms: number; readonly turns: number; readonly limitedBy: "time-per-run" | "job-runtime-cap"; readonly capMs?: number };
  readonly kept: { readonly enabled: boolean; readonly perConversation: number; readonly idleMs: number };
  readonly queue?: { readonly max: number; readonly ageMs: number };
}

export function capacity(r: Reader, background: SettingsV2BackgroundProjection | undefined, available: Availability): Capacity {
  const limit = (id: LimitId, label: string, field: SettingsV2Field, fallback: number, note: string, shared?: true): Limit => {
    const value = num(r.value(field));
    return { id, label, field, value: value ?? fallback, set: value !== undefined, note, ...(shared ? { shared } : {}) };
  };
  const mode = available.starts === "off" || available.starts === "blocked" ? "off" as const : available.starts === "unknown" ? "unknown" as const
    : available.backgroundSubagents ? "background" as const : "reply" as const;
  const limits = [
    limit("per-reply", "Subagents at once per reply", "subagents.maxConcurrent", SUBAGENT_DEFAULTS.perReply, "Background subagents started in one reply share these slots."),
    limit("per-turn", "Starts per reply", "subagents.maxPerTurn", SUBAGENT_DEFAULTS.perTurn, "Every start counts, in the background or not."),
    ...(mode === "background" ? [
      limit("jobs-per-conversation", "Background work per conversation", "processJobs.maxActivePerConversation", background?.defaults.maxActivePerConversation ?? SUBAGENT_DEFAULTS.jobsPerConversation, "Background commands in the same conversation count too.", true),
      limit("kept", "Persistent subagents per conversation", "subagents.instances.maxPerConversation", SUBAGENT_DEFAULTS.instances, "Idle ones count until closed. When full, a new one is refused instead of waiting."),
      limit("jobs-agent-wide", "Background work across the agent", "processJobs.maxConcurrent", background?.defaults.maxConcurrent ?? SUBAGENT_DEFAULTS.jobsAgentWide, "Shared with background commands and every other conversation. Some may already be in use.", true),
    ] : []),
  ];
  const atOnce = mode === "off" || mode === "unknown" ? 0 : Math.min(...limits.map(({ value }) => value));
  const timeout = num(r.value("subagents.timeoutMs")) ?? SUBAGENT_DEFAULTS.timeoutMs;
  const cap = background?.saved?.maxRuntimeMs;
  const capped = mode === "background" && cap !== undefined && cap - settleMs(cap) < timeout;
  return {
    mode, atOnce, limits, binding: mode === "off" || mode === "unknown" ? [] : limits.filter(({ value }) => value === atOnce),
    run: { ms: capped ? Math.max(0, cap - settleMs(cap)) : timeout, turns: num(r.value("subagents.maxTurns")) ?? SUBAGENT_DEFAULTS.maxTurns,
      limitedBy: capped ? "job-runtime-cap" : "time-per-run", ...(cap === undefined ? {} : { capMs: cap }) },
    kept: { enabled: available.persistent === "on", perConversation: num(r.value("subagents.instances.maxPerConversation")) ?? SUBAGENT_DEFAULTS.instances,
      idleMs: num(r.value("subagents.instances.idleTtlMs")) ?? SUBAGENT_DEFAULTS.idleTtlMs },
    ...(mode === "background" && background?.saved ? { queue: { max: background.saved.maxQueued, ageMs: background.saved.maxQueueAgeMs } } : {}),
  };
}

/** "4 hours", "30 minutes", "1 hour 30 minutes". */
export function humanDuration(ms: number): string {
  if (ms >= 3_600_000 && ms % 3_600_000 !== 0 && ms % 60_000 === 0) {
    const hours = Math.floor(ms / 3_600_000), minutes = (ms % 3_600_000) / 60_000;
    return `${hours} ${hours === 1 ? "hour" : "hours"} ${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
  }
  return durationDisplay(ms);
}
export const shortDuration = (ms: number) => ms % 3_600_000 === 0 ? `${ms / 3_600_000} h` : ms % 60_000 === 0 && ms < 3_600_000 ? `${ms / 60_000} min` : humanDuration(ms);

// ---- Profiles -------------------------------------------------------------

export type ValueSource = "own" | "shared" | "default";
export interface ProfileView {
  readonly key: string;
  readonly handle?: string;
  readonly name: string;
  readonly description: string;
  readonly isNew: boolean;
  readonly dirty: boolean;
  readonly instructions: { readonly kind: "inline-saved"; readonly bytes: number } | { readonly kind: "inline-draft"; readonly bytes: number } | { readonly kind: "file"; readonly path: string } | { readonly kind: "none" };
  readonly model: { readonly value?: string; readonly source: ValueSource; readonly choice?: string };
  /** Present for an earlier Antigravity-only profile (`model: "@antigravity-cli"`). */
  readonly antigravity?: { readonly model?: string; readonly mode: string; readonly choices?: readonly string[]; readonly default?: string };
  /**
   * Present when the profile is a role choosing among its approved models (`model: "@choices"`): a fixed list, or with
   * `all` every named choice its sources allow, now and later (`modelChoices: "@all"`, `choices` then empty).
   */
  readonly role?: { readonly choices: readonly string[]; readonly all: boolean; readonly default?: string; readonly shared: boolean; readonly mode: string;
    /** Its default is the agent's configured default model, not an approved model (`default` is then absent). */
    readonly agentDefault?: true };
  readonly effort: { readonly value?: string; readonly source: ValueSource };
  readonly tools: {
    /** What the profile grants before blocks: its own list, the shared one, or the read-only set. */
    readonly value: readonly string[]; readonly source: ValueSource | "read-only";
    /** Each granted tool with whether it is usable, plus AskParent for persistent subagents. */
    readonly entries: readonly ToolEntry[];
    readonly usable: number;
  };
  readonly blocked: readonly { readonly name: string; readonly source: "own" | "shared" | "agent" }[];
  readonly servers: { readonly value: readonly string[]; readonly source: ValueSource };
  readonly timeoutMs?: number;
  readonly maxTurns?: number;
  readonly cells: Readonly<Record<string, unknown>>;
}
export interface ToolEntry {
  readonly name: string;
  readonly usable: boolean;
  /** own/shared/agent: blocked there; never: no subagent gets it; persistent: added for persistent subagents;
   * persistent-unavailable: configured for persistent subagents, which can't run (or can't be confirmed) now. */
  readonly reason?: "own" | "shared" | "agent" | "never" | "persistent" | "persistent-unavailable";
}
export interface SharedDefaults { readonly model?: string; readonly effort?: string; readonly allowedTools?: readonly string[]; readonly disallowedTools?: readonly string[]; readonly mcpServers?: readonly string[] }
export const DEFAULT_FIELDS = {
  model: "subagents.definitions.defaults.model", effort: "subagents.definitions.defaults.effort", allowedTools: "subagents.definitions.defaults.allowedTools",
  disallowedTools: "subagents.definitions.defaults.disallowedTools", mcpServers: "subagents.definitions.defaults.mcpServers",
} as const satisfies Record<keyof SharedDefaults, SettingsV2Field>;
export function sharedDefaults(r: Reader): SharedDefaults {
  const pick = (key: keyof SharedDefaults) => r.value(DEFAULT_FIELDS[key]);
  const model = pick("model"), effort = pick("effort");
  const list = (key: "allowedTools" | "disallowedTools" | "mcpServers") => { const raw = pick(key); return Array.isArray(raw) ? strings(raw) : undefined; };
  const allowedTools = list("allowedTools"), disallowedTools = list("disallowedTools"), mcpServers = list("mcpServers");
  return { ...(typeof model === "string" ? { model } : {}), ...(typeof effort === "string" ? { effort } : {}), ...(allowedTools ? { allowedTools } : {}),
    ...(disallowedTools ? { disallowedTools } : {}), ...(mcpServers ? { mcpServers } : {}) };
}

/** Saved rows, with the draft's row edits applied in place. Removed saved rows are reported separately. */
export function profileRows(r: Reader, expanded: Draft): { readonly rows: readonly SettingsV2RowEdit[]; readonly stored: readonly SettingsV2Row[]; readonly removed: readonly SettingsV2Row[] } {
  const saved = r.saved("subagents.definitions");
  const stored = Array.isArray(saved) ? saved as readonly SettingsV2Row[] : [];
  const draft = expanded["subagents.definitions"];
  const rows: readonly SettingsV2RowEdit[] = draft?.kind === "rows" ? draft.rows : draft?.kind === "unset" ? [] : stored.map(({ handle }) => ({ handle, cells: {} }));
  return { rows, stored, removed: stored.filter((row) => !rows.some(({ handle }) => handle === row.handle)) };
}
export function mergedCells(row: SettingsV2RowEdit, stored: readonly SettingsV2Row[]): Record<string, unknown> {
  const original = stored.find(({ handle }) => handle === row.handle)?.cells ?? {};
  const result: Record<string, unknown> = { ...original };
  for (const [key, value] of Object.entries(row.cells)) { if (value === null) delete result[key]; else result[key] = value; }
  if (row.cells.prompt != null) delete result.promptPath;
  if (row.cells.promptPath != null) delete result.prompt;
  return result;
}
const isChoice = (model: string) => !model.includes(":");
export function profileView(row: SettingsV2RowEdit, index: number, stored: readonly SettingsV2Row[], shared: SharedDefaults, agentDenied: readonly string[], persistent: FeatureState = "on"): ProfileView {
  const cells = mergedCells(row, stored);
  const own = <T>(key: string, guard: (value: unknown) => value is T): T | undefined => guard(cells[key]) ? cells[key] as T : undefined;
  const isString = (value: unknown): value is string => typeof value === "string";
  const isList = (value: unknown): value is readonly string[] => Array.isArray(value);
  const model = own("model", isString), effort = own("effort", isString);
  const tools = own("allowedTools", isList), blocked = own("disallowedTools", isList), servers = own("mcpServers", isList);
  const prompt = cells.prompt;
  const instructions: ProfileView["instructions"] = typeof prompt === "string" ? { kind: "inline-draft", bytes: new TextEncoder().encode(prompt).length }
    : prompt && typeof prompt === "object" && "bytes" in prompt ? { kind: "inline-saved", bytes: Number((prompt as { bytes: number }).bytes) }
    : typeof cells.promptPath === "string" ? { kind: "file", path: cells.promptPath } : { kind: "none" };
  const modelValue = model ?? shared.model;
  const blockedList: { name: string; source: "own" | "shared" | "agent" }[] = [];
  const block = (name: string, source: "own" | "shared" | "agent") => { const canonical = canonicalTool(name); if (!blockedList.some((item) => item.name === canonical)) blockedList.push({ name: canonical, source }); };
  for (const name of shared.disallowedTools ?? []) block(name, "shared");
  for (const name of blocked ?? []) block(name, "own");
  for (const name of agentDenied) block(name, "agent");
  // An own list replaces the shared one; an empty list (own or shared) keeps the read-only set.
  const granted = tools !== undefined ? tools.length ? { value: tools, source: "own" as const } : { value: READ_ONLY_TOOLS, source: "read-only" as const }
    : shared.allowedTools?.length ? { value: shared.allowedTools, source: "shared" as const } : { value: READ_ONLY_TOOLS, source: "read-only" as const };
  const entries: ToolEntry[] = [...new Set(granted.value.map(canonicalTool))].map((name) => {
    if (neverForProfiles(name)) return { name, usable: false, reason: "never" as const };
    const hit = blockedList.find((item) => item.name === name);
    return hit ? { name, usable: false, reason: hit.source } : { name, usable: true };
  });
  if (persistent !== "off" && !blockedList.some((item) => item.name === "AskParent") && !entries.some((entry) => entry.name === "AskParent")) {
    entries.push(persistent === "on" ? { name: "AskParent", usable: true, reason: "persistent" } : { name: "AskParent", usable: false, reason: "persistent-unavailable" });
  }
  return {
    key: row.handle ?? `new-${index}`, ...(row.handle === undefined ? {} : { handle: row.handle }),
    name: isString(cells.name) ? cells.name : "", description: isString(cells.description) ? cells.description : "",
    isNew: row.handle === undefined, dirty: row.handle === undefined || Object.keys(row.cells).length > 0, instructions,
    model: { source: model !== undefined ? "own" : shared.model !== undefined ? "shared" : "default", ...(modelValue === undefined ? {} : { value: modelValue }),
      ...(modelValue !== undefined && modelValue !== ANTIGRAVITY_ROUTE && modelValue !== CHOICES_ROUTE && isChoice(modelValue) ? { choice: modelValue } : {}) },
    ...(model === CHOICES_ROUTE ? { role: { choices: isList(cells.modelChoices) ? cells.modelChoices.filter(isString) : [], all: cells.modelChoices === ALL_CHOICES,
      ...(isAgentDefault(cells) ? { agentDefault: true as const } : typeof cells.defaultModel === "string" ? { default: cells.defaultModel } : {}), shared: cells.shareWithAntigravity === true,
      mode: typeof cells.antigravityMode === "string" ? cells.antigravityMode : "auto" } } : {}),
    ...(model === ANTIGRAVITY_ROUTE ? { antigravity: { ...(typeof cells.antigravityModel === "string" ? { model: cells.antigravityModel } : {}),
      mode: typeof cells.antigravityMode === "string" ? cells.antigravityMode : "auto",
      ...(isList(cells.antigravityChoices) ? { choices: cells.antigravityChoices } : {}),
      ...(typeof cells.antigravityDefault === "string" ? { default: cells.antigravityDefault } : {}) } } : {}),
    effort: { source: effort !== undefined ? "own" : shared.effort !== undefined ? "shared" : "default", ...((effort ?? shared.effort) === undefined ? {} : { value: effort ?? shared.effort }) },
    // An own list replaces the shared one; an explicit empty list keeps the read-only defaults.
    tools: { ...granted, entries, usable: entries.filter((entry) => entry.usable && !entry.reason?.startsWith("persistent")).length },
    blocked: blockedList,
    servers: servers !== undefined ? { value: servers, source: "own" } : shared.mcpServers !== undefined ? { value: shared.mcpServers, source: "shared" } : { value: [], source: "default" },
    ...(typeof cells.timeoutMs === "number" ? { timeoutMs: cells.timeoutMs } : {}),
    ...(typeof cells.maxTurns === "number" ? { maxTurns: cells.maxTurns } : {}),
    cells,
  };
}

/**
 * Approved model names referenced by profiles or the shared model. An earlier
 * Antigravity-only profile without its own list or pin uses every Antigravity choice.
 */
export function choiceUsage(profiles: readonly ProfileView[], shared: SharedDefaults, choices: readonly Readonly<Record<string, unknown>>[] = []): ReadonlyMap<string, readonly string[]> {
  const used = new Map<string, string[]>();
  const add = (name: string, by: string) => { if (!used.get(name)?.includes(by)) used.set(name, [...(used.get(name) ?? []), by]); };
  const cli = choices.filter(isAntigravityChoice).map((cells) => String(cells.name ?? "")).filter(Boolean);
  const native = choices.filter((cells) => !isAntigravityChoice(cells) && typeof cells.model === "string").map((cells) => String(cells.name ?? "")).filter(Boolean);
  if (shared.model !== undefined && isChoice(shared.model)) add(shared.model, "Shared profile settings");
  for (const profile of profiles) {
    const own = profile.cells.model;
    const by = profile.name || "New profile";
    if (typeof own === "string" && own !== ANTIGRAVITY_ROUTE && own !== CHOICES_ROUTE && isChoice(own)) add(own, by);
    // A role with a list uses exactly the choices it lists; nothing else, and never choices added later.
    if (own === CHOICES_ROUTE) {
      for (const name of Array.isArray(profile.cells.modelChoices) ? profile.cells.modelChoices : []) if (typeof name === "string") add(name, by);
      if (typeof profile.cells.defaultModel === "string" && profile.cells.defaultModel !== AGENT_DEFAULT) add(profile.cells.defaultModel, by);
      // One following every approved model depends on its default, and on the last model of a source while it has settings
      // only that source uses: its own native tools, blocks, servers or turn limit, or its own Antigravity mode. Those are
      // never left invalid or set aside unseen across a save. Other members can come and go. The agent's default model is
      // a native route of its own, so with it no approved native model holds its native settings.
      if (profile.cells.modelChoices === ALL_CHOICES) {
        if (native.length === 1 && !isAgentDefault(profile.cells) && SLOT_KEYS.native.some((key) => profile.cells[key] !== undefined)) add(native[0]!, `${by}’s native settings`);
        if (cli.length === 1 && profile.cells.antigravityMode !== undefined) add(cli[0]!, `${by}’s Antigravity mode`);
      }
      continue;
    }
    if (own !== ANTIGRAVITY_ROUTE) continue;
    if (typeof profile.cells.antigravityModel === "string") continue;
    const listed: readonly unknown[] = Array.isArray(profile.cells.antigravityChoices) ? profile.cells.antigravityChoices : cli;
    for (const name of listed) if (typeof name === "string") add(name, by);
    if (typeof profile.cells.antigravityDefault === "string") add(profile.cells.antigravityDefault, by);
  }
  return used;
}

/**
 * Profiles that follow every approved model (`modelChoices: "@all"`), by the approved models they are offered: all of
 * them, whatever their source. Membership is an impact of adding or removing one, never a reason to keep it;
 * `choiceUsage` holds what they depend on.
 */
export function choiceFollowers(profiles: readonly ProfileView[], choices: readonly RoleChoice[]): ReadonlyMap<string, readonly string[]> {
  const out = new Map<string, string[]>();
  for (const profile of profiles) {
    if (profile.cells.model !== CHOICES_ROUTE || profile.cells.modelChoices !== ALL_CHOICES) continue;
    for (const choice of choices) out.set(choice.name, [...(out.get(choice.name) ?? []), profile.name || "New profile"]);
  }
  return out;
}

export function matchesSearch(profile: ProfileView, query: string): boolean {
  const q = query.trim().toLowerCase();
  return q === "" || profile.name.toLowerCase().includes(q) || profile.description.toLowerCase().includes(q)
    || (profile.model.value ?? "").toLowerCase().includes(q);
}

/** A row edit holding only cells that differ from the saved row; `null` clears a saved cell. */
export function changeCell(row: SettingsV2RowEdit, stored: readonly SettingsV2Row[], key: string, value: SettingsV2Scalar | null): SettingsV2RowEdit {
  const original = stored.find(({ handle }) => handle === row.handle)?.cells[key];
  const cells: Record<string, SettingsV2Scalar | null> = { ...row.cells };
  // Clearing the text box never deletes saved instructions the console can't show.
  if (key === "prompt" && value === null && original !== undefined && typeof original === "object") { delete cells.prompt; return { ...row, cells }; }
  if (row.handle === undefined) { if (value === null) delete cells[key]; else cells[key] = value; }
  else if (JSON.stringify(value) === JSON.stringify(original ?? null)) delete cells[key];
  else cells[key] = value;
  if (key === "prompt" && value !== null) delete cells.promptPath;
  if (key === "promptPath" && value !== null) delete cells.prompt;
  if (key === "prompt" && value !== null && row.handle !== undefined && stored.find(({ handle }) => handle === row.handle)?.cells.promptPath !== undefined) cells.promptPath = null;
  if (key === "promptPath" && value !== null && row.handle !== undefined && stored.find(({ handle }) => handle === row.handle)?.cells.prompt !== undefined) cells.prompt = null;
  return { ...row, cells };
}
/** The definitions edit for these rows, or `undefined` when they match the saved list. */
export function rowsEdit(rows: readonly SettingsV2RowEdit[], stored: readonly SettingsV2Row[]): SettingsV2Edit | undefined {
  const unchanged = rows.length === stored.length && rows.every((row, i) => row.handle === stored[i]?.handle && !Object.keys(row.cells).length);
  return unchanged ? undefined : { kind: "rows", field: "subagents.definitions", rows };
}
export const PROFILE_NAME = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/u;

// ---- Background setup ----------------------------------------------------

export interface SetupTarget { readonly atOnce: number; readonly runMs: number }
export interface SetupLine { readonly field: SettingsV2Field; readonly label: string; readonly from: string; readonly to: string }
export interface SetupBlocker {
  readonly text: string;
  /** A deliberate, separately drafted fix the user may choose; setup never applies it itself. */
  readonly action?: { readonly label: string; readonly edits: readonly SettingsV2Edit[] };
}
export interface SetupPlan {
  readonly edits: readonly SettingsV2Edit[];
  readonly lines: readonly SetupLine[];
  /** Why setup can't be drafted here; nothing is drafted while any applies. */
  readonly blockers: readonly SetupBlocker[];
  /** Settings setup leaves alone, and what they still limit. */
  readonly notes: readonly string[];
  /**
   * What the settings allow once these edits apply (or already, without any):
   * a configured target for one conversation, never a promise of free slots.
   * `limits` names each setting that keeps it below the target.
   */
  readonly reach: { readonly atOnce: number; readonly runMs: number; readonly limits: readonly string[] };
  /** Whether the values setup builds on include unsaved edits. */
  readonly source: "saved" | "draft";
}
/** Fields whose saved or drafted values setup reads. */
const SETUP_INPUTS: readonly SettingsV2Field[] = ["subagents.enabled", "subagents.maxConcurrent", "subagents.maxPerTurn", "subagents.timeoutMs", "subagents.maxTurns",
  "subagents.instances.enabled", "subagents.instances.maxPerConversation", "processJobs.enabled", "processJobs.maxActivePerConversation", "processJobs.maxConcurrent",
  "tools.allowedTools", "tools.disallowedTools"];
export const SETUP_RUN_CHOICES = [1_800_000, 3_600_000, 7_200_000, 14_400_000] as const;

export function planSetup(r: Reader, background: SettingsV2BackgroundProjection | undefined, target: SetupTarget, context: {
  readonly label: string; readonly helpers: boolean; readonly profiles: readonly ProfileView[];
  /** Profiles or shared settings couldn't be read: drafting would be blind. */
  readonly blind?: string | undefined;
}): SetupPlan {
  const edits: SettingsV2Edit[] = [], lines: SetupLine[] = [], blockers: SetupBlocker[] = [], notes: string[] = [];
  const set = (field: SettingsV2Field, value: SettingsV2Scalar, label: string, from: string, to: string) => { edits.push({ kind: "set", field, value }); lines.push({ field, label, from, to }); };
  const { label } = context;
  const available = availability(r, background, label);
  if (context.blind) blockers.push({ text: context.blind });
  if (!context.helpers) blockers.push({ text: `${label} doesn’t offer background settings to this console yet. Update the agent, or set them in the agent folder.` });
  else if (background === undefined) blockers.push({ text: "Background settings couldn’t be read. Refresh, then try again." });
  else if (background.support === "platform-unsupported") blockers.push({ text: "Background work isn’t available on Windows." });
  else if (background.support === "routes-not-pi-native") blockers.push({ text: `Background work needs ${label}’s model routes to run on the built-in runtime. Check Capabilities → Model routes.` });
  else if (background.support === "invalid") blockers.push({ text: "The saved background settings can’t be read. Run mono-agent validate in the agent folder." });
  // The agent's own tools: only an explicit restrictive list is appended to; a block is never removed.
  if (background?.protection?.blocked) blockers.push({ text: "Background job storage can’t be used, so background commands and turns are refused. Run mono-agent doctor in the agent folder, then refresh." });
  if (available.tools === "unknown") blockers.push({ text: `${label}’s tool policy couldn’t be read, so setup can’t check that Agent and AgentManage are allowed. Refresh, or check Capabilities → Built-in tools.` });
  else if (available.tools === "denied") blockers.push({ text: `${available.deniedTools.join(" and ")} ${available.deniedTools.length === 1 ? "is" : "are"} always blocked for ${label}. Remove ${available.deniedTools.length === 1 ? "it" : "them"} from Always blocked in Capabilities first; setup never removes a block.` });
  // Background subagents are persistent. An explicit Off is the user's choice: offer, never apply.
  if (!available.persistentSet) blockers.push({ text: "Persistent subagents are off, as set. Background subagents are persistent, so none could start in the background.",
    action: { label: "Turn on persistent subagents", edits: [{ kind: "set", field: "subagents.instances.enabled", value: true }] } });
  if (r.value("subagents.enabled") !== true) set("subagents.enabled", true, "Delegation", "Off", "On");
  if (available.tools === "needs-tools") {
    const list = strings(r.value("tools.allowedTools"));
    set("tools.allowedTools", [...list, ...available.missingTools], `${label}’s allowed tools`, `${list.length} tools`, `adds ${available.missingTools.join(" and ")}`);
  }
  const perReply = num(r.value("subagents.maxConcurrent")) ?? SUBAGENT_DEFAULTS.perReply;
  if (perReply < target.atOnce) set("subagents.maxConcurrent", target.atOnce, "Subagents at once per reply", String(perReply), String(target.atOnce));
  const limits: string[] = [];
  let reachAtOnce = target.atOnce, reachRunMs = target.runMs;
  const perTurn = num(r.value("subagents.maxPerTurn")) ?? SUBAGENT_DEFAULTS.perTurn;
  if (perTurn < target.atOnce) {
    reachAtOnce = Math.min(reachAtOnce, perTurn);
    limits.push(`Starts per reply is ${perTurn}, so one reply can start only ${perTurn}. Setup doesn’t change it; raise it under One reply if you want ${target.atOnce}.`);
  }
  const kept = num(r.value("subagents.instances.maxPerConversation"));
  if (available.persistentSet && kept !== undefined && kept < target.atOnce) set("subagents.instances.maxPerConversation", target.atOnce, "Persistent subagents per conversation", String(kept), String(target.atOnce));
  const timeout = num(r.value("subagents.timeoutMs"));
  const effective = timeout ?? SUBAGENT_DEFAULTS.timeoutMs;
  if (effective !== target.runMs) {
    if (target.runMs === SUBAGENT_DEFAULTS.timeoutMs) { edits.push({ kind: "unset", field: "subagents.timeoutMs" }); lines.push({ field: "subagents.timeoutMs", label: "Time per run", from: humanDuration(effective), to: `${humanDuration(target.runMs)} (default)` }); }
    else set("subagents.timeoutMs", target.runMs, "Time per run", humanDuration(effective), humanDuration(target.runMs));
  }
  for (const profile of context.profiles) if (profile.timeoutMs !== undefined && profile.timeoutMs !== target.runMs) notes.push(`${profile.name || "A new profile"} keeps its own ${humanDuration(profile.timeoutMs)} per run.`);
  notes.push(`Each run also ends after ${num(r.value("subagents.maxTurns")) ?? SUBAGENT_DEFAULTS.maxTurns} model turns.`);
  if (context.helpers && background?.support === "supported") {
    if (available.background !== "on" && available.background !== "blocked") {
      set("processJobs.enabled", true, "Background work", "Off", "On");
      if (!background.protection?.required && !background.saved?.unprotectedState && r.saved("sandbox.mode") !== "native") notes.push(`Background work protects its job storage with the native sandbox. Without a working one, ${label}’s commands and turns are refused; Review shows this before saving.`);
    }
    const perConversation = num(r.value("processJobs.maxActivePerConversation")) ?? background.defaults.maxActivePerConversation;
    if (perConversation < target.atOnce) set("processJobs.maxActivePerConversation", target.atOnce, "Background work per conversation", String(perConversation), String(target.atOnce));
    const agentWide = num(r.value("processJobs.maxConcurrent")) ?? background.defaults.maxConcurrent;
    if (agentWide < target.atOnce) set("processJobs.maxConcurrent", target.atOnce, "Background work across the agent", String(agentWide), String(target.atOnce));
    const cap = background.saved?.maxRuntimeMs;
    if (cap !== undefined && cap - settleMs(cap) < target.runMs) {
      reachRunMs = Math.max(0, cap - settleMs(cap));
      limits.push(`processJobs.maxRuntimeMs is ${humanDuration(cap)} in the agent folder, so background runs stop after about ${humanDuration(reachRunMs)}. Raise it to at least ${humanDuration(target.runMs + SUBAGENT_DEFAULTS.settleMaxMs)} there; the console doesn’t change it.`);
    }
  }
  return { edits: blockers.length ? [] : edits, lines: blockers.length ? [] : lines, blockers, notes,
    reach: { atOnce: reachAtOnce, runMs: reachRunMs, limits }, source: SETUP_INPUTS.some((field) => r.dirty(field)) ? "draft" : "saved" };
}

/** Fields this page owns in the shared draft; anything else is reviewed in Capabilities. */
export function ownedBySubagents(field: SettingsV2Field): boolean {
  return field === "tools.allowedTools" || field.startsWith("subagents.") || field.startsWith("processJobs.");
}

type Cells = Record<string, SettingsV2Scalar | null>;
/**
 * What a profile's source change set aside in the unsaved draft, so a round trip brings it back exactly, even after
 * the sheet was closed and opened again. Sharing consent is never kept here: it is given again each time.
 */
export interface ProfileAside {
  /** Native turns' tools, blocks, MCP servers and turn limit (and a native-only effort) while no native model may run. */
  native?: Cells;
  /** The Antigravity mode (null: Auto) while no Antigravity turn may run. */
  mode?: Cells;
  /** An earlier Antigravity-only profile's pin, subset and default while it is something else. */
  cli?: Cells;
  /** A role's list and default while it is something else. */
  role?: Cells;
  /**
   * Where the agent offers "Allow all approved models": the model form (model, list and default cells, never sharing)
   * the profile had while it allowed all of them, kept while it is limited to a few, so switching back restores it.
   */
  all?: Cells;
  /** The same for its limited form (a ticked list or an earlier pin), kept while it allows all of them. */
  subset?: Cells;
}
/** Set-asides of one draft by profile; a new profile's entry also names the row it was written for. */
export type ProfileAsides = Readonly<Record<string, ProfileAside & { readonly row?: string }>>;
export const ASIDES_NOTE = "subagentAsides";

/** A saved profile by its handle; a new one by its place among new profiles, which only changes when one is removed. */
export function asideKey(rows: readonly SettingsV2RowEdit[], index: number): string {
  const row = rows[index]!;
  return row.handle ?? `new#${rows.slice(0, index).filter(({ handle }) => handle === undefined).length}`;
}
const stamp = (aside: ProfileAside, row: SettingsV2RowEdit) => row.handle === undefined ? { ...aside, row: JSON.stringify(row.cells) } : { ...aside };
const emptyAside = (aside: ProfileAside) => Object.values(aside).every((value) => value === undefined);

/**
 * The set-aside settings of the profile at `index`, or none. A new profile's entry counts only while the row is exactly
 * as this editor last left it: an edit or removal elsewhere never lets one profile's settings reach another.
 */
export function asideOf(asides: ProfileAsides | undefined, rows: readonly SettingsV2RowEdit[], index: number): ProfileAside | undefined {
  const row = rows[index];
  const kept = row === undefined ? undefined : asides?.[asideKey(rows, index)];
  if (kept === undefined || (row!.handle === undefined && kept.row !== JSON.stringify(row!.cells))) return undefined;
  const { row: _row, ...aside } = kept;
  return structuredClone(aside);
}

/**
 * The set-asides after `before` became `after` through this editor: each profile keeps its own (saved ones by handle,
 * new ones by their place among new ones), a removed profile's are dropped, and the edited profile's are replaced.
 */
export function carryAsides(asides: ProfileAsides | undefined, before: readonly SettingsV2RowEdit[], after: readonly SettingsV2RowEdit[],
  change?: { readonly edited: number; readonly aside: ProfileAside } | { readonly removed: number }): ProfileAsides {
  const out: Record<string, ProfileAside & { row?: string }> = {};
  const removed = change !== undefined && "removed" in change ? change.removed : undefined;
  const removedNew = removed === undefined || before[removed]?.handle !== undefined ? undefined : Number(asideKey(before, removed).slice(4));
  const newAt = (ordinal: number) => { let seen = -1; return after.findIndex(({ handle }) => handle === undefined && ++seen === ordinal); };
  for (let i = 0; i < before.length; i++) {
    if (i === removed) continue;
    const aside = asideOf(asides, before, i);
    if (aside === undefined) continue;
    const row = before[i]!;
    let j: number;
    if (row.handle !== undefined) j = after.findIndex(({ handle }) => handle === row.handle);
    else { const ordinal = Number(asideKey(before, i).slice(4)); j = newAt(removedNew !== undefined && ordinal > removedNew ? ordinal - 1 : ordinal); }
    if (j < 0 || (change !== undefined && "edited" in change && j === change.edited)) continue;
    out[asideKey(after, j)] = stamp(aside, after[j]!);
  }
  if (change !== undefined && "edited" in change && after[change.edited] !== undefined && !emptyAside(change.aside)) out[asideKey(after, change.edited)] = stamp(change.aside, after[change.edited]!);
  return out;
}

/** Settings that belong to one source of a profile; each is in use or set aside, never both. */
export type ProfileSlot = "native" | "mode" | "cli" | "role";
export const SLOT_KEYS: Readonly<Record<ProfileSlot, readonly string[]>> = {
  native: ["allowedTools", "disallowedTools", "mcpServers", "maxTurns"], mode: ["antigravityMode"],
  cli: ["antigravityModel", "antigravityChoices", "antigravityDefault"], role: ["modelChoices", "defaultModel"],
};
const SLOTS = Object.keys(SLOT_KEYS) as ProfileSlot[];
/** Which of a profile's sources are in use: native turns, external turns (mode), an earlier Antigravity-only profile, a role. */
export type ProfileActivity = Readonly<Record<ProfileSlot, boolean>> & { readonly consent: boolean };
/**
 * What `cells` (merged: saved plus draft) put in use. A role's sources come from the choices it lists; when those
 * can't be told apart (`unknown`), both count as in use so nothing is set aside or cleared blindly.
 */
export function profileActivity(cells: Readonly<Record<string, unknown>>, sourceOf: (name: string) => "native" | "agy" | undefined, unknown = false, pool?: ChoicePool): ProfileActivity {
  if (cells.model === ANTIGRAVITY_ROUTE) return { native: false, mode: true, cli: true, role: false, consent: false };
  if (cells.model !== CHOICES_ROUTE) return { native: true, mode: false, cli: false, role: false, consent: false };
  // Every approved model: each source whenever one of its models is approved. Its own authorization, not a sharing flag.
  // The agent's default model runs natively whatever is approved.
  if (cells.modelChoices === ALL_CHOICES) {
    const native = unknown || pool?.native === true || cells.defaultModel === AGENT_DEFAULT, agy = unknown || pool?.agy === true;
    return { native, mode: agy, cli: false, role: true, consent: agy };
  }
  const list = Array.isArray(cells.modelChoices) ? cells.modelChoices.filter((name): name is string => typeof name === "string") : [];
  const native = unknown || list.some((name) => sourceOf(name) === "native"), agy = unknown || list.some((name) => sourceOf(name) === "agy");
  return { native, mode: agy, cli: false, role: true, consent: agy };
}
/**
 * A set-aside never holds a source that is in use: what is in use is the latest word. The same holds for the model
 * form kept for "Allow all approved models": the form in use (`mode`) drops the one kept for it.
 */
export function settledAside(aside: ProfileAside, activity: ProfileActivity, mode?: AllModelsMode): ProfileAside {
  const out: ProfileAside = { ...aside };
  for (const slot of SLOTS) if (activity[slot]) delete out[slot];
  if (mode !== undefined) delete out[mode === "on" ? "all" : "subset"];
  return out;
}
const isAgyEffort = (effort: unknown) => (ANTIGRAVITY_EFFORTS as readonly unknown[]).includes(effort);
/**
 * One change of a profile's sources, as a pure rule for every path (model menu, ticking a role's models, any order):
 * - a source that stops being used has its latest settings set aside, "shared" and Auto included, and cleared;
 * - a source that comes into use gets them back unless the change itself sets them, and the set-aside is used up;
 * - a source in use before and after keeps what it has, and nothing of it stays aside;
 * - sharing with Google is cleared whenever a role's external turns stop or start, and is never set aside; only `grant`
 *   (the operator deliberately ticking an Antigravity model into this role) sets it, and only while external turns remain.
 *   An earlier Antigravity-only profile has no flag to keep: becoming a role leaves it unset until confirmed.
 * - every approved model (`"@all"`) authorizes its Antigravity models itself and carries no sharing flag; narrowing it
 *   to a list that keeps Antigravity models keeps that authorization as the list's `shareWithAntigravity`.
 * A native effort Antigravity can't take is set aside with native settings on the way into an Antigravity-only profile, and
 * comes back only if no effort was chosen meanwhile. `change` holds cells to set (null clears); the result adds what
 * the rule clears or restores.
 */
export function sourceTransition(cells: Readonly<Record<string, unknown>>, aside: ProfileAside, change: Readonly<Cells>,
  sourceOf: (name: string) => "native" | "agy" | undefined, unknown = false, grant = false, pool?: ChoicePool): { readonly cells: Cells; readonly aside: ProfileAside } {
  const before = profileActivity(cells, sourceOf, unknown, pool);
  const apply = (patch: Readonly<Cells>) => {
    const merged: Record<string, unknown> = { ...cells };
    for (const [key, value] of Object.entries(patch)) { if (value === null) delete merged[key]; else merged[key] = value; }
    return merged;
  };
  // A role's or Antigravity-only profile's own models coming back decide which other sources are in use, so they go first.
  const shaped: Cells = { ...change };
  const first = profileActivity(apply(change), sourceOf, unknown, pool);
  for (const slot of ["role", "cli"] as const) if (!before[slot] && first[slot]) for (const [key, keptValue] of Object.entries(aside[slot] ?? {})) if (shaped[key] === undefined) shaped[key] = keptValue;
  change = shaped;
  const merged = apply(change), after = profileActivity(merged, sourceOf, unknown, pool);
  const out: Cells = { ...change };
  const next: ProfileAside = { ...aside };
  const value = (key: string) => (cells[key] ?? null) as SettingsV2Scalar | null;
  for (const slot of SLOTS) {
    const keys = SLOT_KEYS[slot];
    if (before[slot] && !after[slot]) {
      const kept: Cells = Object.fromEntries(keys.map((key) => [key, value(key)]));
      if (slot === "native" && after.cli && typeof cells.effort === "string" && !isAgyEffort(cells.effort) && change.effort === undefined) { kept.effort = cells.effort; out.effort = null; }
      next[slot] = kept;
      for (const key of keys) if (change[key] === undefined) out[key] = null;
    } else if (!before[slot] && after[slot]) {
      const kept = aside[slot];
      delete next[slot];
      if (kept) for (const [key, keptValue] of Object.entries(kept)) {
        if (change[key] !== undefined) continue;
        if (key === "effort" && merged.effort !== undefined) continue;
        out[key] = keptValue;
      }
    } else if (after[slot]) delete next[slot];
  }
  const all = (state: Readonly<Record<string, unknown>>) => state.model === CHOICES_ROUTE && state.modelChoices === ALL_CHOICES;
  if (all(merged)) { if (cells.shareWithAntigravity !== undefined || change.shareWithAntigravity !== undefined) out.shareWithAntigravity = null; }
  else if (grant && after.consent && !unknown) out.shareWithAntigravity = true;
  else if (all(cells) && before.consent && after.consent && !unknown) out.shareWithAntigravity = true;
  else if (!(before.consent && after.consent) && (cells.shareWithAntigravity !== undefined || change.shareWithAntigravity !== undefined)) out.shareWithAntigravity = null;
  // The agent's default model is a default only with every approved model: no other form ever keeps it.
  const result = apply(out);
  if (result.defaultModel === AGENT_DEFAULT && !isAgentDefault(result)) out.defaultModel = null;
  // Where the agent offers "Allow all approved models" (`pool`), crossing between all and a few keeps the form left
  // behind (never its sharing), and the form arrived at is the latest word.
  if (pool !== undefined && !unknown) {
    const was = allModelsMode(cells, pool), now = allModelsMode(apply(out), pool);
    if (was !== now) { next[was === "on" ? "all" : "subset"] = formCells(cells); delete next[now === "on" ? "all" : "subset"]; }
  }
  return { cells: out, aside: next };
}

// ---- Allow all approved models ---------------------------------------------

/** What a profile's sources are read against: the approved models' sources by name, and which sources have any. */
export interface PoolView { readonly sourceOf: (name: string) => "native" | "agy" | undefined; readonly pool: ChoicePool }
/**
 * Approved models changed in the draft (added, removed, renamed or moved to the other source) without this profile being
 * edited: a profile that follows every approved model can gain or lose a source. The same rule as `sourceTransition` applies at
 * that moment: a source that stops has its settings set aside and cleared, one that starts gets back exactly what it set
 * aside (grants and restrictions alike, used up), and sharing never comes back. Undefined when nothing changes.
 */
export function poolTransition(cells: Readonly<Record<string, unknown>>, aside: ProfileAside, before: PoolView, after: PoolView): { readonly cells: Cells; readonly aside: ProfileAside } | undefined {
  const was = profileActivity(cells, before.sourceOf, false, before.pool), now = profileActivity(cells, after.sourceOf, false, after.pool);
  if (SLOTS.every((slot) => was[slot] === now[slot]) && was.consent === now.consent) return undefined;
  const out: Cells = {};
  const next: ProfileAside = { ...aside };
  for (const slot of SLOTS) {
    if (was[slot] && !now[slot]) {
      next[slot] = Object.fromEntries(SLOT_KEYS[slot].map((key) => [key, (cells[key] ?? null) as SettingsV2Scalar | null]));
      for (const key of SLOT_KEYS[slot]) if (cells[key] !== undefined) out[key] = null;
    } else if (!was[slot] && now[slot]) {
      for (const [key, value] of Object.entries(aside[slot] ?? {})) out[key] = value;
      delete next[slot];
    }
  }
  if (was.consent && !now.consent && cells.shareWithAntigravity !== undefined) out.shareWithAntigravity = null;
  return { cells: out, aside: next };
}

/** Whether any approved model of each source is saved (draft-aware): what "every approved model" can hold. */
export interface ChoicePool { readonly native: boolean; readonly agy: boolean }
export const choicePool = (choices: readonly RoleChoice[]): ChoicePool => ({ native: choices.some(({ source }) => source === "native"), agy: choices.some(({ source }) => source === "agy") });
/** The cells that say which models a profile may use; sharing, mode and effort are not among them. */
const FORM_KEYS = ["model", "modelChoices", "defaultModel", "antigravityModel", "antigravityChoices", "antigravityDefault"] as const;
const formCells = (cells: Readonly<Record<string, unknown>>): Cells => Object.fromEntries(FORM_KEYS.map((key) => [key, (cells[key] ?? null) as SettingsV2Scalar | null]));
/**
 * Whether a profile allows all approved models (`on`) or is limited (`off`). Only following every approved model
 * (`"@all"`) is on: an earlier form (the shared, agent's or a specific model, one model as a default, an earlier
 * Antigravity-only profile) is limited to one source and never authorized for later approvals, even while nothing of the
 * other source is approved, so it is off and switching it on is a deliberate conversion. With nothing approved yet, the
 * shared, agent's or a specific model is all a profile can run, so nothing is left out: those read as on.
 */
export type AllModelsMode = "on" | "off";
export function allModelsMode(cells: Readonly<Record<string, unknown>>, pool: ChoicePool): AllModelsMode {
  const form = modelFormOf(cells.model);
  if (form === "role") return cells.modelChoices === ALL_CHOICES ? "on" : "off";
  return !pool.native && !pool.agy && (form === "inherit" || form === "direct") ? "on" : "off";
}
/** What a profile's switch reads: the approved models (draft-aware, list order), the shared model and the saved row. */
export interface AllModelsScope {
  readonly choices: readonly RoleChoice[];
  readonly sharedModel?: string | undefined;
  readonly saved?: Readonly<Record<string, unknown>> | undefined;
}
const isAll = (cells: Readonly<Record<string, unknown>>) => cells.model === CHOICES_ROUTE && cells.modelChoices === ALL_CHOICES;
/**
 * The model a profile runs when a call names none, as an approved model's name, or undefined when that isn't one: a role's
 * default (else its only model), a plain default, an earlier Antigravity-only profile's default (else its pinned model,
 * else its only allowed model, its own subset or every approved Antigravity model), or the shared model for a profile
 * that inherits it. Never the list order, and never the shared model for a profile that doesn't run it.
 */
export function effectiveDefault(cells: Readonly<Record<string, unknown>>, scope: AllModelsScope): string | undefined {
  const form = modelFormOf(cells.model);
  const agy = scope.choices.filter((choice) => choice.source === "agy");
  const only = (list: readonly string[]) => list.length === 1 ? list[0] : undefined;
  const current = form === "role" ? typeof cells.defaultModel === "string" ? cells.defaultModel : cells.modelChoices === ALL_CHOICES ? undefined : only(strings(cells.modelChoices))
    : form === "choice" ? cells.model as string
    : form === "inherit" ? scope.sharedModel
    : form === "legacy" ? typeof cells.antigravityDefault === "string" ? cells.antigravityDefault
      : typeof cells.antigravityModel === "string" ? agy.find((choice) => choice.id === cells.antigravityModel)?.name
      : only(Array.isArray(cells.antigravityChoices) ? strings(cells.antigravityChoices) : agy.map(({ name }) => name))
    : undefined;
  return current !== undefined && scope.choices.some(({ name }) => name === current) ? current : undefined;
}
/**
 * The cells that turn "Allow all approved models" on: the every-model form it had in this draft (or is saved with), else
 * every approved model (`"@all"`), whatever its source, with the default it runs now when that is approved; otherwise
 * the default is asked for, never taken from the list order. With nothing approved it uses the shared or the agent's
 * model; an earlier Antigravity-only profile then has nothing to allow (undefined). No sharing flag goes with `"@all"`:
 * it is its own authorization.
 */
export function allModelsOn(cells: Readonly<Record<string, unknown>>, aside: ProfileAside, scope: AllModelsScope): Cells | undefined {
  for (const kept of [aside.all, scope.saved === undefined ? undefined : formCells(scope.saved)]) {
    if (kept !== undefined && isAll(kept)) return { ...kept, shareWithAntigravity: null };
  }
  if (scope.choices.length === 0) return modelFormOf(cells.model) === "legacy" ? undefined : { model: null, modelChoices: null, defaultModel: null, shareWithAntigravity: null };
  return { model: CHOICES_ROUTE, modelChoices: ALL_CHOICES, defaultModel: effectiveDefault(cells, scope) ?? null, shareWithAntigravity: null,
    antigravityModel: null, antigravityChoices: null, antigravityDefault: null };
}
/**
 * A limited form as far as it still holds after approved models changed: names no longer approved leave its list (and
 * its default), and a list or plain default with nothing left is gone (undefined). A pin, the shared or a specific model
 * stay as they are.
 */
function stillLimited(form: Readonly<Cells>, scope: AllModelsScope): Cells | undefined {
  const sourceOf = (name: string) => scope.choices.find((choice) => choice.name === name)?.source;
  const kind = modelFormOf(form.model);
  if (kind === "role") {
    if (!Array.isArray(form.modelChoices)) return undefined;
    const list = strings(form.modelChoices).filter((name) => sourceOf(name) !== undefined);
    if (list.length === 0) return undefined;
    return { ...form, modelChoices: list, defaultModel: typeof form.defaultModel === "string" && list.includes(form.defaultModel) ? form.defaultModel : null };
  }
  if (kind === "choice") return sourceOf(form.model as string) === "native" ? { ...form } : undefined;
  if (kind === "legacy") {
    if (typeof form.antigravityModel === "string") return { ...form };
    const agy = scope.choices.filter((choice) => choice.source === "agy").map(({ name }) => name);
    if (agy.length === 0) return undefined;
    const list = Array.isArray(form.antigravityChoices) ? strings(form.antigravityChoices).filter((name) => agy.includes(name)) : undefined;
    if (list !== undefined && list.length === 0) return undefined;
    const allowed = list ?? agy;
    return { ...form, ...(list === undefined ? {} : { antigravityChoices: list }),
      antigravityDefault: typeof form.antigravityDefault === "string" && allowed.includes(form.antigravityDefault) ? form.antigravityDefault : null };
  }
  return { ...form };
}
/**
 * The cells that turn it off, always a limited form: the few it was limited to in this draft, else as saved, as far as
 * they still hold; else exactly the approved models it may use now, in the list's order, its default kept. Undefined
 * when there is nothing to tick yet.
 */
export function allModelsOff(cells: Readonly<Record<string, unknown>>, aside: ProfileAside, scope: AllModelsScope): Cells | undefined {
  const pool = choicePool(scope.choices);
  for (const kept of [aside.subset, scope.saved === undefined ? undefined : formCells(scope.saved)]) {
    const form = kept === undefined || isAll(kept) ? undefined : stillLimited(kept, scope);
    if (form !== undefined && allModelsMode(form, pool) === "off") return form;
  }
  const approved = scope.choices.map(({ name }) => name);
  if (approved.length === 0) return undefined;
  const current = effectiveDefault(cells, scope);
  return { model: CHOICES_ROUTE, modelChoices: approved, defaultModel: current ?? null, antigravityModel: null, antigravityChoices: null, antigravityDefault: null };
}

/** The cells that make the agent's configured default model a profile's default, with every approved model; never sharing. */
export const agentDefaultCells = (): Cells => ({ model: CHOICES_ROUTE, modelChoices: ALL_CHOICES, defaultModel: AGENT_DEFAULT, shareWithAntigravity: null,
  antigravityModel: null, antigravityChoices: null, antigravityDefault: null });
/**
 * With nothing approved yet, the fallback a profile ran before the agent's default model was chosen: the specific model it
 * is saved with, else the shared or the agent's model. Choosing it again goes back to that, never to an approved name.
 */
export function fallbackCells(saved: Readonly<Record<string, unknown>> | undefined): Cells {
  return { model: saved !== undefined && modelFormOf(saved.model) === "direct" ? saved.model as string : null, modelChoices: null, defaultModel: null,
    shareWithAntigravity: null, antigravityModel: null, antigravityChoices: null, antigravityDefault: null };
}

/** How a profile names its model: inherited, one saved choice, a specific model, an earlier Antigravity-only profile, or a role's list. */
export type ModelForm = "inherit" | "choice" | "direct" | "legacy" | "role";
export const modelFormOf = (model: unknown): ModelForm => typeof model !== "string" ? "inherit" : model === ANTIGRAVITY_ROUTE ? "legacy"
  : model === CHOICES_ROUTE ? "role" : model.includes(":") ? "direct" : "choice";

/**
 * What ticking or unticking one approved model in a profile's list writes. `next` is the list it leaves ticked (names in
 * tick order). The form changes only as far as the new list needs:
 * - an earlier Antigravity-only profile keeps its own format while it lists only Antigravity models;
 * - on an agent that can limit a profile to its models (`limits`), anything ticked is a role (`@choices`) listing
 *   exactly `next`, even one native model: the plain `model: name` form is only a default the agent may override per
 *   call with any approved native model, so it is never written for a deliberate selection;
 * - an agent from before roles saves one native model in the plain form, which stays a default it may override.
 * The default stays while listed; a model that was the implicit default is kept explicitly once there are several.
 * `grant` marks a deliberate opt-in to Google handling the role's work: an Antigravity model ticked now. Turning an
 * earlier Antigravity-only profile into a role by ticking a native model grants nothing by itself: handoffs between
 * native and Antigravity turns are new, so the operator confirms them separately. Returns undefined for an empty list.
 */
export function selectionChange(input: {
  readonly cells: Readonly<Record<string, unknown>>;
  readonly next: readonly string[];
  readonly tickedAgy: boolean;
  readonly sourceOf: (name: string) => "native" | "agy" | undefined;
  /** The model it runs when none is named, before this change: its default among the ticked choices. */
  readonly previousDefault: string | undefined;
  /** The agent negotiated roles: a profile can be limited to exactly its ticked models. */
  readonly limits: boolean;
}): { readonly kind: "cells" | "shift"; readonly cells: Cells; readonly grant: boolean } | undefined {
  const { cells, next, sourceOf, previousDefault } = input;
  if (next.length === 0) return undefined;
  const form = modelFormOf(cells.model);
  const agy = next.filter((name) => sourceOf(name) === "agy");
  const native = next.filter((name) => sourceOf(name) === "native");
  if (form === "legacy" && agy.length === next.length) {
    const own = typeof cells.antigravityDefault === "string" ? cells.antigravityDefault : undefined;
    const keep = own !== undefined ? next.includes(own) ? own : null : next.length > 1 && previousDefault !== undefined && next.includes(previousDefault) ? previousDefault : null;
    return { kind: "cells", cells: { antigravityModel: null, antigravityChoices: [...next], antigravityDefault: keep }, grant: false };
  }
  if (!input.limits) {
    if (next.length !== 1 || native.length !== 1) return undefined;
    return { kind: "shift", cells: { model: next[0]!, modelChoices: null, defaultModel: null }, grant: false };
  }
  const explicit = form === "role" && typeof cells.defaultModel === "string" ? cells.defaultModel : undefined;
  const defaultModel = explicit !== undefined && next.includes(explicit) ? explicit
    : next.length > 1 && previousDefault !== undefined && next.includes(previousDefault) ? previousDefault : null;
  return { kind: "shift", cells: { model: CHOICES_ROUTE, modelChoices: [...next], defaultModel }, grant: agy.length > 0 && input.tickedAgy };
}
