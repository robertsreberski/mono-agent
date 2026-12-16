import type { SettingsV2BackgroundProjection, SettingsV2Edit, SettingsV2Field, SettingsV2Projection, SettingsV2Row, SettingsV2RowEdit, SettingsV2Scalar, SettingsV2Snapshot } from "../../../../../channel-operator/src/agent-settings-v2.js";
import { INLINE_SUBAGENT_UNGRANTABLE, SUBAGENT_HARD_DENY } from "../../../../../contracts/src/subagent-tools.js";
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
export interface Availability {
  readonly delegation: boolean;
  /** Subagents the agent describes itself at call time (`subagents.inline`). */
  readonly inline: boolean;
  /** Subagents that keep their own conversation (`subagents.instances`); background ones are persistent. */
  readonly persistent: boolean;
  /** The agent's own policy for Agent and AgentManage. */
  readonly tools: ToolPolicy;
  readonly deniedTools: readonly string[];
  readonly missingTools: readonly string[];
  /** Background work as drafted or saved; unknown when this agent doesn't report it. */
  readonly background: "on" | "off" | "unknown" | "unsupported";
  /** Every requirement for background subagents holds in the draft. */
  readonly backgroundSubagents: boolean;
  /** Why background subagents aren't available, most actionable first. */
  readonly reasons: readonly string[];
}

export function availability(r: Reader, background: SettingsV2BackgroundProjection | undefined, label: string): Availability {
  const delegation = r.value("subagents.enabled") === true;
  const inline = r.value("subagents.inline.enabled") !== false;
  const persistent = r.value("subagents.instances.enabled") !== false;
  const toolsKnown = r.group("tools") !== undefined && r.projection("tools.allowedTools")?.unavailable === undefined
    && ["unset", "value"].includes(r.projection("tools.allowedTools")?.saved.state ?? "invalid");
  const allow = r.value("tools.allowedTools");
  const denied = strings(r.value("tools.disallowedTools")).map(canonicalTool);
  const deniedTools = PARENT_DELEGATION_TOOLS.filter((tool) => denied.includes(tool));
  const list = Array.isArray(allow) ? strings(allow).map(canonicalTool) : undefined;
  const missingTools = list === undefined || list.includes("*") ? [] : PARENT_DELEGATION_TOOLS.filter((tool) => !list.includes(tool));
  const tools: ToolPolicy = !toolsKnown ? "unknown" : deniedTools.length ? "denied" : missingTools.length ? "needs-tools" : "allowed";
  const supported = background?.support;
  const jobs = background === undefined || supported === "invalid" ? "unknown" as const : supported !== "supported" ? "unsupported" as const
    : (r.dirty("processJobs.enabled") ? r.value("processJobs.enabled") === true : background.saved?.enabled === true) ? "on" as const : "off" as const;
  const reasons = [
    ...(!delegation ? ["Delegation is off."] : []),
    ...(tools === "denied" ? [`${deniedTools.join(" and ")} ${deniedTools.length === 1 ? "is" : "are"} always blocked for ${label}.`]
      : tools === "needs-tools" ? [`${label}’s tool list doesn’t allow ${missingTools.join(" and ")}.`] : tools === "unknown" ? [`${label}’s tool policy couldn’t be read here.`] : []),
    ...(!persistent ? ["Persistent subagents are off. Background subagents are persistent."] : []),
    ...(jobs === "off" ? ["Background work is off."] : jobs === "unknown" ? ["Background work isn’t reported by this agent."]
      : jobs === "unsupported" ? [supported === "platform-unsupported" ? "Background work isn’t available on Windows." : `Background work needs ${label}’s model routes to run on the built-in runtime.`] : []),
  ];
  return { delegation, inline, persistent, tools, deniedTools, missingTools, background: jobs,
    backgroundSubagents: delegation && persistent && tools === "allowed" && jobs === "on", reasons };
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
  /** Off: no subagents; reply: while one reply waits; background: background subagents in one conversation. */
  readonly mode: "off" | "reply" | "background";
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
  const mode = !available.delegation ? "off" as const : available.backgroundSubagents ? "background" as const : "reply" as const;
  const limits = [
    limit("per-reply", "Subagents at once per reply", "subagents.maxConcurrent", SUBAGENT_DEFAULTS.perReply, "Background subagents started in one reply share these slots."),
    limit("per-turn", "Starts per reply", "subagents.maxPerTurn", SUBAGENT_DEFAULTS.perTurn, "Every start counts, in the background or not."),
    ...(mode === "background" ? [
      limit("jobs-per-conversation", "Background work per conversation", "processJobs.maxActivePerConversation", background?.defaults.maxActivePerConversation ?? SUBAGENT_DEFAULTS.jobsPerConversation, "Background commands in the same conversation count too.", true),
      limit("kept", "Persistent subagents per conversation", "subagents.instances.maxPerConversation", SUBAGENT_DEFAULTS.instances, "Idle ones count until closed. When full, a new one is refused instead of waiting."),
      limit("jobs-agent-wide", "Background work across the agent", "processJobs.maxConcurrent", background?.defaults.maxConcurrent ?? SUBAGENT_DEFAULTS.jobsAgentWide, "Shared with background commands and every other conversation. Some may already be in use.", true),
    ] : []),
  ];
  const atOnce = mode === "off" ? 0 : Math.min(...limits.map(({ value }) => value));
  const timeout = num(r.value("subagents.timeoutMs")) ?? SUBAGENT_DEFAULTS.timeoutMs;
  const cap = background?.saved?.maxRuntimeMs;
  const capped = mode === "background" && cap !== undefined && cap - settleMs(cap) < timeout;
  return {
    mode, atOnce, limits, binding: mode === "off" ? [] : limits.filter(({ value }) => value === atOnce),
    run: { ms: capped ? Math.max(0, cap - settleMs(cap)) : timeout, turns: num(r.value("subagents.maxTurns")) ?? SUBAGENT_DEFAULTS.maxTurns,
      limitedBy: capped ? "job-runtime-cap" : "time-per-run", ...(cap === undefined ? {} : { capMs: cap }) },
    kept: { enabled: available.persistent, perConversation: num(r.value("subagents.instances.maxPerConversation")) ?? SUBAGENT_DEFAULTS.instances,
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
  /** own/shared/agent: blocked there; never: no subagent gets it; persistent: added for persistent subagents. */
  readonly reason?: "own" | "shared" | "agent" | "never" | "persistent";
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
export function profileView(row: SettingsV2RowEdit, index: number, stored: readonly SettingsV2Row[], shared: SharedDefaults, agentDenied: readonly string[], persistent = true): ProfileView {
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
  if (persistent && !blockedList.some((item) => item.name === "AskParent") && !entries.some((entry) => entry.name === "AskParent")) entries.push({ name: "AskParent", usable: true, reason: "persistent" });
  return {
    key: row.handle ?? `new-${index}`, ...(row.handle === undefined ? {} : { handle: row.handle }),
    name: isString(cells.name) ? cells.name : "", description: isString(cells.description) ? cells.description : "",
    isNew: row.handle === undefined, dirty: row.handle === undefined || Object.keys(row.cells).length > 0, instructions,
    model: { source: model !== undefined ? "own" : shared.model !== undefined ? "shared" : "default", ...(modelValue === undefined ? {} : { value: modelValue }),
      ...(modelValue !== undefined && isChoice(modelValue) ? { choice: modelValue } : {}) },
    effort: { source: effort !== undefined ? "own" : shared.effort !== undefined ? "shared" : "default", ...((effort ?? shared.effort) === undefined ? {} : { value: effort ?? shared.effort }) },
    // An own list replaces the shared one; an explicit empty list keeps the read-only defaults.
    tools: { ...granted, entries, usable: entries.filter((entry) => entry.usable && entry.reason !== "persistent").length },
    blocked: blockedList,
    servers: servers !== undefined ? { value: servers, source: "own" } : shared.mcpServers !== undefined ? { value: shared.mcpServers, source: "shared" } : { value: [], source: "default" },
    ...(typeof cells.timeoutMs === "number" ? { timeoutMs: cells.timeoutMs } : {}),
    ...(typeof cells.maxTurns === "number" ? { maxTurns: cells.maxTurns } : {}),
    cells,
  };
}

/** Model choice names referenced by profiles or the shared model. */
export function choiceUsage(profiles: readonly ProfileView[], shared: SharedDefaults): ReadonlyMap<string, readonly string[]> {
  const used = new Map<string, string[]>();
  const add = (name: string, by: string) => used.set(name, [...(used.get(name) ?? []), by]);
  if (shared.model !== undefined && isChoice(shared.model)) add(shared.model, "Shared profile settings");
  for (const profile of profiles) {
    const own = profile.cells.model;
    if (typeof own === "string" && isChoice(own)) add(own, profile.name || "New profile");
  }
  return used;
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
}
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
  if (available.tools === "unknown") blockers.push({ text: `${label}’s tool policy couldn’t be read, so setup can’t check that Agent and AgentManage are allowed. Refresh, or check Capabilities → Built-in tools.` });
  else if (available.tools === "denied") blockers.push({ text: `${available.deniedTools.join(" and ")} ${available.deniedTools.length === 1 ? "is" : "are"} always blocked for ${label}. Remove ${available.deniedTools.length === 1 ? "it" : "them"} from Always blocked in Capabilities first; setup never removes a block.` });
  // Background subagents are persistent. An explicit Off is the user's choice: offer, never apply.
  if (!available.persistent) blockers.push({ text: "Persistent subagents are off, as set. Background subagents are persistent, so none could start in the background.",
    action: { label: "Turn on persistent subagents", edits: [{ kind: "set", field: "subagents.instances.enabled", value: true }] } });
  if (r.value("subagents.enabled") !== true) set("subagents.enabled", true, "Delegation", "Off", "On");
  if (available.tools === "needs-tools") {
    const list = strings(r.value("tools.allowedTools"));
    set("tools.allowedTools", [...list, ...available.missingTools], `${label}’s allowed tools`, `${list.length} tools`, `adds ${available.missingTools.join(" and ")}`);
  }
  const perReply = num(r.value("subagents.maxConcurrent")) ?? SUBAGENT_DEFAULTS.perReply;
  if (perReply < target.atOnce) set("subagents.maxConcurrent", target.atOnce, "Subagents at once per reply", String(perReply), String(target.atOnce));
  const perTurn = num(r.value("subagents.maxPerTurn")) ?? SUBAGENT_DEFAULTS.perTurn;
  if (perTurn < target.atOnce) notes.push(`Starts per reply is ${perTurn}, so one reply can start only ${perTurn}. Raise it under One reply if you want ${target.atOnce}.`);
  const kept = num(r.value("subagents.instances.maxPerConversation"));
  if (available.persistent && kept !== undefined && kept < target.atOnce) set("subagents.instances.maxPerConversation", target.atOnce, "Persistent subagents per conversation", String(kept), String(target.atOnce));
  const timeout = num(r.value("subagents.timeoutMs"));
  const effective = timeout ?? SUBAGENT_DEFAULTS.timeoutMs;
  if (effective !== target.runMs) {
    if (target.runMs === SUBAGENT_DEFAULTS.timeoutMs) { edits.push({ kind: "unset", field: "subagents.timeoutMs" }); lines.push({ field: "subagents.timeoutMs", label: "Time per run", from: humanDuration(effective), to: `${humanDuration(target.runMs)} (default)` }); }
    else set("subagents.timeoutMs", target.runMs, "Time per run", humanDuration(effective), humanDuration(target.runMs));
  }
  for (const profile of context.profiles) if (profile.timeoutMs !== undefined && profile.timeoutMs !== target.runMs) notes.push(`${profile.name || "A new profile"} keeps its own ${humanDuration(profile.timeoutMs)} per run.`);
  notes.push(`Each run also ends after ${num(r.value("subagents.maxTurns")) ?? SUBAGENT_DEFAULTS.maxTurns} model turns.`);
  if (context.helpers && background?.support === "supported") {
    if (available.background !== "on") set("processJobs.enabled", true, "Background work", "Off", "On");
    const perConversation = num(r.value("processJobs.maxActivePerConversation")) ?? background.defaults.maxActivePerConversation;
    if (perConversation < target.atOnce) set("processJobs.maxActivePerConversation", target.atOnce, "Background work per conversation", String(perConversation), String(target.atOnce));
    const agentWide = num(r.value("processJobs.maxConcurrent")) ?? background.defaults.maxConcurrent;
    if (agentWide < target.atOnce) set("processJobs.maxConcurrent", target.atOnce, "Background work across the agent", String(agentWide), String(target.atOnce));
    const cap = background.saved?.maxRuntimeMs;
    if (cap !== undefined && cap - settleMs(cap) < target.runMs) {
      notes.push(`processJobs.maxRuntimeMs is ${humanDuration(cap)} in the agent folder, so background runs stop after about ${humanDuration(Math.max(0, cap - settleMs(cap)))}. Raise it to at least ${humanDuration(target.runMs + SUBAGENT_DEFAULTS.settleMaxMs)} there; the console doesn’t change it.`);
    }
  }
  return { edits: blockers.length ? [] : edits, lines: blockers.length ? [] : lines, blockers, notes };
}

/** Fields this page owns in the shared draft; anything else is reviewed in Capabilities. */
export function ownedBySubagents(field: SettingsV2Field): boolean {
  return field === "tools.allowedTools" || field.startsWith("subagents.") || field.startsWith("processJobs.");
}
