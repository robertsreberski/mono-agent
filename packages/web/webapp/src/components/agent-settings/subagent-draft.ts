import { parseSettingsV2SubagentEfforts, SETTINGS_V2_MAX_ROWS, type SettingsV2Edit, type SettingsV2Row, type SettingsV2RowEdit, type SettingsV2Scalar } from "../../../../../channel-operator/src/agent-settings-v2.js";
import {
  antigravityChoiceEfforts, SUBAGENT_ACCESS_LEVELS, SUBAGENT_EFFORT_LEVELS, SUBAGENT_HARNESSES, SUBAGENT_MODEL_ALIAS, SUBAGENT_MODEL_LIMIT,
  SUBAGENT_NATIVE_TOOLS, SUBAGENT_RESERVED_ALIASES, type SubagentAccess, type SubagentHarness,
} from "@mono-agent/contracts/subagent-presentation";

/**
 * Settings → Subagents as one pure draft: the approved-models inventory and the profiles that use it, both as
 * row patches over what is saved. Every edit is one `subagentsReducer` action, so the rule for what an edit
 * may change lives in one place: nothing widens a profile unless the action is the deliberate widening itself
 * (allow all, tick a model, a wider access level), a default or effort is never switched behind the
 * operator's back, and an edit that leaves a profile invalid keeps it visible with a way to fix it.
 */

type Cells = Readonly<Record<string, unknown>>;
type Patch = Readonly<Record<string, SettingsV2Scalar | null>>;
export interface Table { readonly stored: readonly SettingsV2Row[]; readonly rows: readonly SettingsV2RowEdit[] }
export interface SubagentsDraft { readonly profiles: Table; readonly models: Table }
export const PROFILES_FIELD = "subagents.profiles" as const;
export const MODELS_FIELD = "subagents.models" as const;
export const PROFILE_NAME = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/u;
export const NATIVE_KEYS = ["native.allowedTools", "native.disallowedTools", "native.mcpServers", "native.maxTurns"] as const;
export type NativeKey = typeof NATIVE_KEYS[number];
export const ACCESS_RANK: Readonly<Record<SubagentAccess, number>> = { "read-only": 0, edit: 1, auto: 2, unrestricted: 3 };

/** A saved field value and its draft edit, as one table of row patches. */
export function table(saved: unknown, edit: SettingsV2Edit | undefined): Table {
  const stored = Array.isArray(saved) ? saved as readonly SettingsV2Row[] : [];
  const rows = edit?.kind === "rows" ? edit.rows : edit?.kind === "unset" ? [] : stored.map(({ handle }) => ({ handle, cells: {} }));
  return { stored, rows };
}
/** The edit for a table, or undefined when it is exactly what is saved. */
export function tableEdit(field: typeof PROFILES_FIELD | typeof MODELS_FIELD, { stored, rows }: Table): SettingsV2Edit | undefined {
  const same = rows.length === stored.length && rows.every((row, i) => row.handle === stored[i]?.handle && Object.keys(row.cells).length === 0);
  return same ? undefined : { kind: "rows", field, rows };
}
const savedOf = (t: Table, row: SettingsV2RowEdit): Cells | undefined => row.handle === undefined ? undefined : t.stored.find(({ handle }) => handle === row.handle)?.cells;
/** Saved cells with the row's patch applied; one instruction source wins. */
export function merged(t: Table, row: SettingsV2RowEdit): Record<string, unknown> {
  const result: Record<string, unknown> = { ...savedOf(t, row) };
  for (const [key, value] of Object.entries(row.cells)) { if (value === null) delete result[key]; else result[key] = value; }
  if (row.cells.prompt != null) delete result.promptPath;
  if (row.cells.promptPath != null) delete result.prompt;
  return result;
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const strings = (raw: unknown): readonly string[] => Array.isArray(raw) ? raw.filter((item): item is string => typeof item === "string") : [];

/** One cell of a row patch: only what differs from saved is kept; `null` clears a saved cell. */
function patchCell(t: Table, row: SettingsV2RowEdit, key: string, raw: SettingsV2Scalar | null): SettingsV2RowEdit {
  const saved = savedOf(t, row);
  const original = saved?.[key];
  // Writing the implicit default is no edit of a saved row that omits it.
  const value = (key === "default" && raw === "parent" && original !== "parent") || (key === "access" && raw === "read-only" && saved !== undefined && original === undefined) ? null : raw;
  const cells: Record<string, SettingsV2Scalar | null> = { ...row.cells };
  // Clearing the text box never deletes saved instructions the console can't show.
  if (key === "prompt" && value === null && original !== null && typeof original === "object") { delete cells.prompt; return { ...row, cells }; }
  if (saved === undefined) { if (value === null) delete cells[key]; else cells[key] = value; }
  else if (same(value, original ?? null)) delete cells[key];
  else cells[key] = value;
  if (key === "prompt" && value !== null) { delete cells.promptPath; if (saved?.promptPath !== undefined) cells.promptPath = null; }
  if (key === "promptPath" && value !== null) { delete cells.prompt; if (saved?.prompt !== undefined) cells.prompt = null; }
  return { ...row, cells };
}
const patchRow = (t: Table, row: SettingsV2RowEdit, patch: Patch) => Object.entries(patch).reduce((next, [key, value]) => patchCell(t, next, key, value), row);
const withRows = (t: Table, rows: readonly SettingsV2RowEdit[]): Table => ({ stored: t.stored, rows });

// ---- Approved models ------------------------------------------------------

export interface ApprovedModel {
  readonly index: number;
  readonly key: string;
  readonly saved: boolean;
  readonly name: string;
  readonly harness: SubagentHarness;
  /** A native model reference, or an exact Antigravity model ID (the display ID of a mapped one). */
  readonly model: string;
  readonly label?: string;
  /** Only an explicit profile list can approve it; never part of "all". */
  readonly explicit: boolean;
  readonly context1M?: boolean;
  /** An Antigravity model's effort → exact ID map. */
  readonly efforts?: Readonly<Partial<Record<string, string>>>;
  /** It runs a different target than saved (or isn't saved): saving approves this target, and every exact ID it maps. */
  readonly newTarget: boolean;
}
function efforts(raw: unknown): ApprovedModel["efforts"] {
  if (!Array.isArray(raw)) return undefined;
  try { return parseSettingsV2SubagentEfforts(strings(raw)); } catch { return undefined; }
}
/** What saving a row approves: its harness and model, and for Antigravity every exact ID its effort map adds, as one comparable key. */
function targetIdentity(cells: Cells): string {
  const ids = cells.harness === "antigravity-cli" ? [...new Set([String(cells.model), ...Object.values(efforts(cells.efforts) ?? {}).filter((id): id is string => id !== undefined)])].sort() : [String(cells.model)];
  return JSON.stringify([cells.harness, ids]);
}
/** The inventory as drafted, in order; a row without a name, harness or model can't be approved by a profile. */
export function approvedModels(models: Table): readonly ApprovedModel[] {
  return models.rows.flatMap((row, index): ApprovedModel[] => {
    const cells = merged(models, row);
    const harness = SUBAGENT_HARNESSES.find((entry) => entry === cells.harness);
    if (typeof cells.name !== "string" || cells.name === "" || typeof cells.model !== "string" || harness === undefined) return [];
    const map = efforts(cells.efforts);
    const saved = savedOf(models, row);
    return [{ index, key: row.handle ?? `new-${index}`, saved: saved?.name !== undefined, name: cells.name, harness, model: cells.model,
      newTarget: saved === undefined || targetIdentity(saved) !== targetIdentity(cells),
      ...(typeof cells.label === "string" ? { label: cells.label } : {}), explicit: cells.visibility === "explicit",
      ...(typeof cells.context1M === "boolean" ? { context1M: cells.context1M } : {}), ...(map === undefined ? {} : { efforts: map }) }];
  });
}
/** The efforts an Antigravity model is verified for; undefined when it doesn't say. */
export const antigravityEfforts = (model: ApprovedModel): readonly string[] | undefined => antigravityChoiceEfforts({ model: model.model, ...(model.efforts === undefined ? {} : { efforts: model.efforts as Record<string, string> }) });

// ---- Profiles --------------------------------------------------------------

export type Instructions = { readonly kind: "inline-saved"; readonly bytes: number } | { readonly kind: "inline-draft"; readonly bytes: number }
  | { readonly kind: "file"; readonly path: string } | { readonly kind: "none" };
export interface ProfileView {
  readonly index: number;
  readonly key: string;
  readonly handle?: string;
  readonly isNew: boolean;
  readonly dirty: boolean;
  readonly name: string;
  readonly description: string;
  readonly instructions: Instructions;
  /** Allows every approved model, now and later (explicit-only ones excepted). */
  readonly all: boolean;
  /** Its own list, in list order; empty while it allows all. */
  readonly listed: readonly string[];
  /** The approved models it may use now. */
  readonly allowed: readonly ApprovedModel[];
  /** Listed names that aren't approved models. */
  readonly unknown: readonly string[];
  /** An approved alias, or undefined for the parent's current model. */
  readonly defaultAlias?: string;
  readonly defaultModel?: ApprovedModel;
  readonly effort?: string;
  readonly access: SubagentAccess;
  readonly native: { readonly allowedTools?: readonly string[]; readonly disallowedTools?: readonly string[]; readonly mcpServers?: readonly string[]; readonly maxTurns?: number };
  readonly overrides: number;
  /** A native model can run for it: the parent's model, or a native model it may use. */
  readonly nativeReachable: boolean;
  readonly timeoutMs?: number;
  readonly cells: Cells;
}

export function profileView(draft: SubagentsDraft, index: number, inventory = approvedModels(draft.models)): ProfileView {
  const row = draft.profiles.rows[index]!;
  const cells = merged(draft.profiles, row);
  const all = cells.models === "all";
  const listed = all ? [] : strings(cells.models);
  const allowed = all ? inventory.filter((model) => !model.explicit) : inventory.filter((model) => listed.includes(model.name));
  const defaultAlias = typeof cells.default === "string" && cells.default !== "parent" ? cells.default : undefined;
  const defaultModel = defaultAlias === undefined ? undefined : allowed.find((model) => model.name === defaultAlias);
  const list = (key: NativeKey) => Array.isArray(cells[key]) ? strings(cells[key]) : undefined;
  const native = { ...(list("native.allowedTools") ? { allowedTools: list("native.allowedTools")! } : {}), ...(list("native.disallowedTools") ? { disallowedTools: list("native.disallowedTools")! } : {}),
    ...(list("native.mcpServers") ? { mcpServers: list("native.mcpServers")! } : {}), ...(typeof cells["native.maxTurns"] === "number" ? { maxTurns: cells["native.maxTurns"] as number } : {}) };
  const prompt = cells.prompt;
  const instructions: Instructions = typeof prompt === "string" ? { kind: "inline-draft", bytes: new TextEncoder().encode(prompt).length }
    : prompt !== null && typeof prompt === "object" && "bytes" in prompt ? { kind: "inline-saved", bytes: Number((prompt as { bytes: number }).bytes) }
    : typeof cells.promptPath === "string" ? { kind: "file", path: cells.promptPath } : { kind: "none" };
  return {
    index, key: row.handle ?? `new-${draft.profiles.rows.slice(0, index).filter(({ handle }) => handle === undefined).length}`,
    ...(row.handle === undefined ? {} : { handle: row.handle }), isNew: row.handle === undefined, dirty: row.handle === undefined || Object.keys(row.cells).length > 0,
    name: typeof cells.name === "string" ? cells.name : "", description: typeof cells.description === "string" ? cells.description : "", instructions,
    all, listed, allowed, unknown: listed.filter((name) => !inventory.some((model) => model.name === name)),
    ...(defaultAlias === undefined ? {} : { defaultAlias }), ...(defaultModel === undefined ? {} : { defaultModel }),
    ...(typeof cells.effort === "string" ? { effort: cells.effort } : {}),
    access: SUBAGENT_ACCESS_LEVELS.find((level) => level === cells.access) ?? "read-only",
    native, overrides: Object.keys(native).length,
    nativeReachable: defaultAlias === undefined || allowed.some((model) => model.harness === "native"),
    ...(typeof cells.timeoutMs === "number" ? { timeoutMs: cells.timeoutMs } : {}), cells,
  };
}
export const profileViews = (draft: SubagentsDraft): readonly ProfileView[] => {
  const inventory = approvedModels(draft.models);
  return draft.profiles.rows.map((_, index) => profileView(draft, index, inventory));
};

/**
 * What a default model lets a profile's effort be, and why: the parent's model decides at run time (every level),
 * the levels verified for the default model (none for a model without reasoning), a native model this agent's
 * catalog doesn't list (every level, checked by the agent on save), or an Antigravity model that doesn't say (none).
 */
export interface EffortChoice { readonly options: readonly string[]; readonly verified: boolean; readonly basis: "parent" | "verified" | "native-unknown" | "antigravity-unknown" }
/** `nativeEfforts` reads a native model's levels from the agent's catalog (empty without reasoning); undefined when the catalog doesn't list it. */
export function effortChoice(view: ProfileView, nativeEfforts: (model: ApprovedModel) => readonly string[] | undefined): EffortChoice {
  const model = view.defaultModel;
  if (model === undefined) return { options: SUBAGENT_EFFORT_LEVELS, verified: false, basis: "parent" };
  const levels = model.harness === "antigravity-cli" ? antigravityEfforts(model) : nativeEfforts(model)?.filter((level) => (SUBAGENT_EFFORT_LEVELS as readonly string[]).includes(level));
  if (levels !== undefined) return { options: levels, verified: true, basis: "verified" };
  return model.harness === "antigravity-cli" ? { options: [], verified: false, basis: "antigravity-unknown" } : { options: SUBAGENT_EFFORT_LEVELS, verified: false, basis: "native-unknown" };
}

// ---- Problems a draft must fix, each with the edit that fixes it -----------

export type IssueCell = "name" | "description" | "instructions" | "models" | "default" | "effort" | "native";
export interface ProfileIssue { readonly cell: IssueCell; readonly text: string; readonly fix?: SubagentsAction }

/** The approved-model names a profile's cells refer to: its list and its default. */
const referenced = (cells: Cells): readonly string[] => [...(cells.models === "all" ? [] : strings(cells.models)), ...(typeof cells.default === "string" ? [cells.default] : [])];
/**
 * Names a new or renamed model can't take, though no drafted model has them: every saved alias (one this draft
 * removed included) and every name a saved or drafted profile still refers to. A restored profile's grant or
 * default is never reattached to a different model that happens to take its name, not even while an alias is typed.
 * The renamed model's own references follow it, so they don't count.
 */
function reservedAliases(draft: SubagentsDraft, except?: number): ReadonlySet<string> {
  const own = except === undefined ? undefined : draft.models.rows[except] === undefined ? undefined : merged(draft.models, draft.models.rows[except]!).name;
  const saved = [...draft.models.stored.map(({ cells }) => cells.name), ...draft.profiles.stored.flatMap(({ cells }) => referenced(cells))];
  const drafted = draft.profiles.rows.flatMap((row) => referenced(merged(draft.profiles, row))).filter((name) => name !== own);
  return new Set([...saved, ...drafted].filter((name): name is string => typeof name === "string"));
}

/** Why an alias can't be taken, or undefined. */
export function aliasProblem(name: string, draft: SubagentsDraft, except?: number): string | undefined {
  if (name === "") return "Enter an alias.";
  if (!SUBAGENT_MODEL_ALIAS.test(name)) return "Use lowercase letters, digits and hyphens, up to 40 characters, starting with a letter or digit.";
  if ((SUBAGENT_RESERVED_ALIASES as readonly string[]).includes(name)) return `“${name}” is reserved.`;
  if (draft.models.rows.some((row, i) => i !== except && merged(draft.models, row).name === name) || reservedAliases(draft, except).has(name)) return "Another approved model already uses this alias.";
  if (draft.profiles.rows.some((row) => merged(draft.profiles, row).name === name)) return "A profile already uses this name.";
  return undefined;
}

export function profileIssues(draft: SubagentsDraft, view: ProfileView, nativeEfforts: (model: ApprovedModel) => readonly string[] | undefined): readonly ProfileIssue[] {
  const issues: ProfileIssue[] = [];
  const { index } = view;
  const others = draft.profiles.rows.flatMap((row, i) => i === index ? [] : [merged(draft.profiles, row).name]);
  const fixedName = !view.isNew && typeof savedOf(draft.profiles, draft.profiles.rows[index]!)?.name === "string";
  if (view.name === "") issues.push({ cell: "name", text: "Give it a name." });
  else if (!fixedName && !PROFILE_NAME.test(view.name)) issues.push({ cell: "name", text: "Use lowercase letters, digits and hyphens, up to 40 characters." });
  else if (others.includes(view.name)) issues.push({ cell: "name", text: "Another profile already has this name." });
  else if (view.name === "general-purpose" || approvedModels(draft.models).some((model) => model.name === view.name)) issues.push({ cell: "name", text: "An approved model or built-in helper already uses this name." });
  if (view.description.trim() === "") issues.push({ cell: "description", text: "Say when to use it; the parent reads this to decide." });
  if (view.instructions.kind === "none" || (view.instructions.kind === "file" && view.instructions.path.trim() === "")) issues.push({ cell: "instructions", text: "Write its instructions or name a file." });
  for (const name of view.unknown) issues.push({ cell: "models", text: `${name} isn’t an approved model. Untick it.`, fix: { type: "profile-model", index, name, on: false } });
  if (view.defaultAlias !== undefined && view.defaultModel === undefined) {
    issues.push({ cell: "default", text: `${view.defaultAlias} isn’t one of the models it may use. Choose its default model.`, fix: { type: "profile-default", index, value: "parent" } });
  }
  const effort = effortChoice(view, nativeEfforts);
  if (view.effort !== undefined && view.defaultModel !== undefined && effort.verified && !effort.options.includes(view.effort)) {
    issues.push({ cell: "effort", text: `${view.defaultModel.label ?? view.defaultModel.name} doesn’t support ${view.effort} effort. Choose another.`, fix: { type: "profile-effort", index, value: null } });
  }
  const ceiling: readonly string[] = SUBAGENT_NATIVE_TOOLS[view.access].ceiling;
  const beyond = (view.native.allowedTools ?? []).filter((tool) => !ceiling.includes(tool));
  if (beyond.length > 0) issues.push({ cell: "native", text: `${beyond.join(", ")} ${beyond.length === 1 ? "isn’t" : "aren’t"} allowed at this access level. Remove ${beyond.length === 1 ? "it" : "them"} or choose a wider level.`,
    fix: { type: "profile-cell", index, key: "native.allowedTools", value: view.native.allowedTools!.filter((tool) => ceiling.includes(tool)) } });
  if (view.overrides > 0 && !view.nativeReachable) issues.push({ cell: "native", text: "No native model can run for it, so its native tool overrides would be refused. Clear them, or allow a native model.", fix: { type: "profile-clear-native", index } });
  return issues;
}

// ---- Who uses each approved model ------------------------------------------

export interface ModelUse { readonly uses: readonly string[]; readonly offered: readonly string[] }
/** Profiles that list an alias or default to it, and profiles offered it only because they allow all. */
export function modelUsage(views: readonly ProfileView[]): ReadonlyMap<string, ModelUse> {
  const out = new Map<string, { uses: string[]; offered: string[] }>();
  const entry = (name: string) => { let found = out.get(name); if (!found) out.set(name, found = { uses: [], offered: [] }); return found; };
  for (const view of views) {
    const who = view.name || "New profile";
    for (const name of new Set([...view.listed, ...(view.defaultAlias === undefined ? [] : [view.defaultAlias])])) entry(name).uses.push(who);
    if (view.all) for (const model of view.allowed) if (model.name !== view.defaultAlias) entry(model.name).offered.push(who);
  }
  return out;
}

// ---- The reducer ------------------------------------------------------------

export type ProfileCellKey = "name" | "description" | "prompt" | "promptPath" | "timeoutMs" | NativeKey;
export interface ModelTarget { readonly harness: SubagentHarness; readonly model: string; readonly label?: string; readonly efforts?: readonly string[] }
export type SubagentsAction =
  | { readonly type: "profile-add" }
  | { readonly type: "profile-remove"; readonly index: number }
  | { readonly type: "profile-restore"; readonly handle: string }
  | { readonly type: "profile-revert"; readonly index: number }
  | { readonly type: "profile-cell"; readonly index: number; readonly key: ProfileCellKey; readonly value: SettingsV2Scalar | null }
  | { readonly type: "profile-all-models"; readonly index: number; readonly on: boolean }
  | { readonly type: "profile-model"; readonly index: number; readonly name: string; readonly on: boolean }
  | { readonly type: "profile-default"; readonly index: number; readonly value: string }
  | { readonly type: "profile-effort"; readonly index: number; readonly value: string | null }
  | { readonly type: "profile-access"; readonly index: number; readonly value: SubagentAccess }
  | { readonly type: "profile-clear-native"; readonly index: number }
  | { readonly type: "model-add"; readonly name: string; readonly target: ModelTarget }
  | { readonly type: "model-remove"; readonly index: number }
  | { readonly type: "model-rename"; readonly index: number; readonly name: string }
  | { readonly type: "model-target"; readonly index: number; readonly target: ModelTarget }
  | { readonly type: "model-context"; readonly index: number; readonly value: boolean | null }
  | { readonly type: "model-move"; readonly index: number; readonly delta: -1 | 1 };

/** New profiles allow all approved models, follow the parent's current model and may only read. */
export const NEW_PROFILE: Patch = { models: "all", access: "read-only" };

const targetCells = (target: ModelTarget): Patch => ({ harness: target.harness, model: target.model, label: target.label ?? null,
  efforts: target.harness === "antigravity-cli" && target.efforts?.length ? [...target.efforts] : null, ...(target.harness === "antigravity-cli" ? { context1M: null } : {}) });

function setProfile(draft: SubagentsDraft, index: number, patch: (cells: Cells) => Patch | undefined): SubagentsDraft {
  const { profiles } = draft;
  const row = profiles.rows[index];
  if (row === undefined) return draft;
  const next = patch(merged(profiles, row));
  return next === undefined ? draft : { ...draft, profiles: withRows(profiles, profiles.rows.map((item, i) => i === index ? patchRow(profiles, item, next) : item)) };
}
/** A profile's list after `change`, in inventory order; names it lists that aren't approved stay until unticked. */
function relist(cells: Cells, inventory: readonly ApprovedModel[], change: (list: readonly string[]) => readonly string[]): Patch | undefined {
  if (cells.models === "all") return undefined;
  const next = change(strings(cells.models));
  const known = inventory.map(({ name }) => name).filter((name) => next.includes(name));
  return { models: [...new Set([...known, ...next.filter((name) => !known.includes(name))])] };
}
/** Every profile's own list and default renamed or narrowed together with the inventory. */
function followInventory(draft: SubagentsDraft, change: (list: readonly string[]) => readonly string[], rename?: { readonly from: string; readonly to: string }): Table {
  const { profiles } = draft;
  return withRows(profiles, profiles.rows.map((row) => {
    const cells = merged(profiles, row);
    const patch: Record<string, SettingsV2Scalar | null> = {};
    if (Array.isArray(cells.models)) { const before = strings(cells.models), after = change(before); if (!same(before, after)) patch.models = [...after]; }
    if (rename !== undefined && cells.default === rename.from) patch.default = rename.to;
    return Object.keys(patch).length ? patchRow(profiles, row, patch) : row;
  }));
}

export function subagentsReducer(draft: SubagentsDraft, action: SubagentsAction): SubagentsDraft {
  const { profiles, models } = draft;
  const inventory = approvedModels(models);
  switch (action.type) {
    case "profile-add":
      return profiles.rows.length >= SETTINGS_V2_MAX_ROWS ? draft : { ...draft, profiles: withRows(profiles, [...profiles.rows, { cells: { ...NEW_PROFILE } }]) };
    case "profile-remove":
      return { ...draft, profiles: withRows(profiles, profiles.rows.filter((_, i) => i !== action.index)) };
    case "profile-restore": {
      const saved = profiles.stored.findIndex(({ handle }) => handle === action.handle);
      if (saved < 0 || profiles.rows.length >= SETTINGS_V2_MAX_ROWS || profiles.rows.some(({ handle }) => handle === action.handle)) return draft;
      const rows = [...profiles.rows];
      const before = rows.findIndex(({ handle }) => profiles.stored.findIndex((entry) => entry.handle === handle) > saved);
      rows.splice(before < 0 ? rows.length : before, 0, { handle: action.handle, cells: {} });
      return { ...draft, profiles: withRows(profiles, rows) };
    }
    case "profile-revert":
      return profiles.rows[action.index]?.handle === undefined ? draft
        : { ...draft, profiles: withRows(profiles, profiles.rows.map((row, i) => i === action.index ? { ...row, cells: {} } : row)) };
    case "profile-cell":
      return setProfile(draft, action.index, () => ({ [action.key]: action.value }));
    case "profile-all-models":
      return setProfile(draft, action.index, (cells) => {
        if (action.on) return cells.models === "all" ? undefined : { models: "all" };
        if (cells.models !== "all") return undefined;
        // Off is never wider than what was saved: the list it was saved with (explicit-only names included, removed ones not), the
        // empty list a saved profile without one has, or for a profile saved with all (or new) exactly what all allows now.
        const saved = savedOf(profiles, profiles.rows[action.index]!);
        if (saved !== undefined && saved.models === undefined) return { models: null };
        const list = Array.isArray(saved?.models) ? strings(saved.models).filter((name) => inventory.some((model) => model.name === name))
          : inventory.filter((model) => !model.explicit).map(({ name }) => name);
        return { models: list };
      });
    case "profile-model":
      return setProfile(draft, action.index, (cells) => {
        if (action.on && !inventory.some((model) => model.name === action.name)) return undefined;
        // Unticking the last model leaves an empty list: it never becomes "all".
        return relist(cells, inventory, (list) => action.on ? [...list, action.name] : list.filter((name) => name !== action.name));
      });
    case "profile-default":
      return setProfile(draft, action.index, () => ({ default: action.value === "parent" || action.value === "" ? "parent" : action.value }));
    case "profile-effort":
      return setProfile(draft, action.index, () => ({ effort: action.value }));
    case "profile-access":
      return setProfile(draft, action.index, () => ({ access: action.value }));
    case "profile-clear-native":
      return setProfile(draft, action.index, () => Object.fromEntries(NATIVE_KEYS.map((key) => [key, null])));
    case "model-add": {
      if (models.rows.length >= SUBAGENT_MODEL_LIMIT || aliasProblem(action.name, draft) !== undefined) return draft;
      const cells = Object.fromEntries(Object.entries({ name: action.name, ...targetCells(action.target) }).filter(([, value]) => value !== null)) as Patch;
      return { ...draft, models: withRows(models, [...models.rows, { cells }]) };
    }
    case "model-remove": {
      const removed = inventory.find((model) => model.index === action.index)?.name;
      const next = { ...draft, models: withRows(models, models.rows.filter((_, i) => i !== action.index)) };
      // Lists narrow with it; a default that named it stays visible as a problem, never switched to another model.
      return removed === undefined ? next : { ...next, profiles: followInventory(next, (list) => list.filter((name) => name !== removed)) };
    }
    case "model-rename": {
      const row = models.rows[action.index];
      if (row === undefined || savedOf(models, row)?.name !== undefined || aliasProblem(action.name, draft, action.index) !== undefined) return draft;
      const from = merged(models, row).name;
      const next = { ...draft, models: withRows(models, models.rows.map((item, i) => i === action.index ? patchCell(models, item, "name", action.name) : item)) };
      return typeof from !== "string" || from === "" ? next
        : { ...next, profiles: followInventory(next, (list) => list.map((name) => name === from ? action.name : name), { from, to: action.name }) };
    }
    case "model-target": {
      const row = models.rows[action.index];
      return row === undefined ? draft : { ...draft, models: withRows(models, models.rows.map((item, i) => i === action.index ? patchRow(models, item, targetCells(action.target)) : item)) };
    }
    case "model-context":
      return models.rows[action.index] === undefined ? draft
        : { ...draft, models: withRows(models, models.rows.map((item, i) => i === action.index ? patchCell(models, item, "context1M", action.value) : item)) };
    case "model-move": {
      const to = action.index + action.delta;
      if (to < 0 || to >= models.rows.length) return draft;
      const rows = [...models.rows];
      rows.splice(to, 0, rows.splice(action.index, 1)[0]!);
      return { ...draft, models: withRows(models, rows) };
    }
  }
}
