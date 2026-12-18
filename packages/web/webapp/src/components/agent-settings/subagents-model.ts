import type { SettingsV2BackgroundProjection, SettingsV2Edit, SettingsV2Field, SettingsV2Projection, SettingsV2Scalar, SettingsV2Snapshot } from "../../../../../channel-operator/src/agent-settings-v2.js";
import { INLINE_SUBAGENT_UNGRANTABLE, SUBAGENT_HARD_DENY } from "../../../../../contracts/src/subagent-tools.js";
import { durationDisplay } from "./agent-settings-presentation";
import { PROFILES_FIELD, table } from "./subagent-draft";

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

/** Profiles as drafted, for counts and setup notes; the editor itself lives in `subagent-draft`. */
export const profileCount = (r: Reader, expanded: Draft) => table(r.saved(PROFILES_FIELD), expanded[PROFILES_FIELD]).rows.length;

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
  readonly label: string; readonly helpers: boolean; readonly profiles: readonly { readonly name: string; readonly timeoutMs?: number }[];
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
