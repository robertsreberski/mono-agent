import { SUBAGENT_ACCESS_LEVELS, SUBAGENT_NATIVE_TOOLS, type SettingsJson, type SubagentAccess } from "@mono-agent/contracts";
import { resolveJsonMonoAgentConfig } from "../config.js";
import { EFFORT_LEVELS } from "../enums.js";
import { parseModel } from "../parse/model-reference.js";
import { allowedTools, choice, invalid, strings } from "../parse/subagent-values.js";
import { cli, inventory, list, row, text, type AliasChange, type Row } from "./inventory.js";

const nativeFields = ["allowedTools", "disallowedTools", "mcpServers", "maxTurns"];
const common = ["name", "description", "prompt", "promptPath", "timeoutMs", "effort", "model"];
const direct = ["antigravityModel", "antigravityDefault", "antigravityChoices", "antigravityMode"];
const mixed = ["modelChoices", "defaultModel", "shareWithAntigravity", "antigravityMode"];
const modes = { "read-only": "read-only", "accept-edits": "edit", auto: "auto", "skip-permissions": "unrestricted" } as const;
const defs = "subagents.definitions";
const defaultsPath = `${defs}.defaults`;
const pool = "subagents.models";

type Inventory = ReturnType<typeof inventory>;

function routes(profile: Row, at: string, defaults: Row, approved: Inventory) {
  const external = profile.model === cli;
  if (!external && profile.model !== "@choices") {
    const model = profile.model === undefined ? defaults.model : profile.model;
    const pinned = model === undefined ? undefined : approved.nativePin(model, profile.model === undefined ? `${defaultsPath}.model` : `${at}.model`);
    const names = approved.shared.filter((entry) => entry.harness === "native").map(({ name }) => name);
    if (pinned?.visibility) names.push(pinned.name);
    return { models: names, default: pinned?.name ?? "parent", native: true, external: false };
  }
  if (external && profile.antigravityModel !== undefined) {
    if (profile.antigravityChoices !== undefined || profile.antigravityDefault !== undefined) invalid(`${at}.antigravityModel`, "cannot combine pin and choices");
    const { name } = approved.externalPin(profile.antigravityModel, `${at}.antigravityModel`);
    return { models: [name], default: name, native: false, external: true };
  }
  const field = external ? "antigravityChoices" : "modelChoices";
  const defaultField = external ? "antigravityDefault" : "defaultModel";
  const all = !external && profile.modelChoices === "@all";
  const implicit = external && profile.antigravityChoices === undefined;
  const names = implicit || all ? [...approved.named].filter(([, m]) => all || m.harness === "antigravity-cli").map(([name]) => name)
    : list(profile[field], `${at}.${field}`).map((value, i) => text(value, `${at}.${field}[${i}]`));
  if (!names.length && implicit) invalid(`${at}.antigravityModel`, "pin the intended exact ID in v1, then retry");
  if (!names.length || new Set(names).size !== names.length) invalid(`${at}.${field}`, "needs distinct approvals");
  const choices = names.map((name, i) => {
    const entry = approved.named.get(name);
    if (!entry || (external && entry.harness !== "antigravity-cli")) invalid(`${at}.${field}[${i}]`, "must name an approved model");
    return entry;
  });
  const selected = profile[defaultField] === undefined && !all && choices.length === 1 ? choices[0]
    : choices.find((_, i) => names[i] === profile[defaultField]);
  if (!selected) invalid(`${at}.${defaultField}`, "choose an approved alias as the default");
  const hasExternal = choices.some((entry) => entry.harness === "antigravity-cli");
  if (profile.shareWithAntigravity !== undefined && (all || !hasExternal) || !external && !all && hasExternal && profile.shareWithAntigravity !== true) {
    invalid(`${at}.shareWithAntigravity`, "check explicit consent in v1");
  }
  if (!hasExternal && profile.antigravityMode !== undefined) invalid(`${at}.antigravityMode`, "requires an external model");
  return {
    models: all && choices.length === approved.shared.length ? "all" : choices.map(({ name }) => name),
    default: selected.name, native: choices.some((entry) => entry.harness === "native"), external: hasExternal,
  };
}

function convert(profile: Row, at: string, defaults: Row, approved: Inventory): Row {
  if (profile.defaultModel === "@agent-default") {
    invalid(`${at}.defaultModel`, "choose an approved model as the default, or remove the default to follow the parent's current model");
  }
  row(profile, at, [...common, ...nativeFields, ...profile.model === cli ? direct : profile.model === "@choices" ? mixed : []]);
  const { models, default: selected, native, external } = routes(profile, at, defaults, approved);
  const result: Row = { models, default: selected };
  for (const key of common) if (key !== "model" && profile[key] !== undefined) result[key] = profile[key];
  if (!external && profile.model !== "@choices" && result.effort === undefined && defaults.effort !== undefined) result.effort = defaults.effort;
  let access: SubagentAccess | undefined;
  if (external) {
    const mode = profile.antigravityMode === undefined ? "auto" : profile.antigravityMode;
    if (typeof mode !== "string" || !Object.hasOwn(modes, mode)) invalid(`${at}.antigravityMode`, "choose a supported access mode");
    access = modes[mode as keyof typeof modes];
  }
  if (native) {
    const configured = profile.allowedTools === undefined ? defaults.allowedTools : profile.allowedTools;
    const explicit = configured === undefined ? [] : allowedTools(configured, `${at}.allowedTools`);
    const tools = explicit.length ? explicit : SUBAGENT_NATIVE_TOOLS["read-only"].preset;
    const fits = (level: SubagentAccess) => tools.every((tool) => SUBAGENT_NATIVE_TOOLS[level].ceiling.includes(tool));
    access ??= SUBAGENT_ACCESS_LEVELS.find(fits);
    if (!access || !fits(access)) invalid(`${at}.allowedTools`, "cannot represent the native policy at this access level");
    const overrides: Row = {};
    if (JSON.stringify(tools) !== JSON.stringify(SUBAGENT_NATIVE_TOOLS[access].preset)) overrides.allowedTools = tools;
    if (defaults.mcpServers !== undefined) overrides.mcpServers = defaults.mcpServers;
    for (const key of ["mcpServers", "maxTurns", "disallowedTools"]) if (profile[key] !== undefined) overrides[key] = profile[key];
    if (Object.keys(overrides).length) result.native = overrides;
  } else {
    for (const key of nativeFields) if (profile[key] !== undefined) invalid(`${at}.${key}`, "requires a native route");
  }
  result.access = access ?? invalid(at, "has no routes");
  return result;
}

export interface SubagentMigration {
  readonly json: SettingsJson;
  readonly needed: boolean;
  readonly aliases: readonly AliasChange[];
  readonly profiles: number;
}

/** A bounded v1-only transform. Never used as a fallback by the normal loader. */
export function migrateSubagents(json: SettingsJson, cwd: string): SubagentMigration {
  const source = json.subagents === undefined ? undefined : row(json.subagents, "subagents");
  const raw = source?.definitions;
  const container = raw === undefined || Array.isArray(raw) ? undefined : row(raw, defs);
  if (!source || container?.version !== undefined) {
    const resolved = resolveJsonMonoAgentConfig({ json, cwd });
    return { json, needed: false, aliases: [], profiles: resolved.subagents?.profiles.length ?? 0 };
  }
  row(source, "subagents", ["enabled", "definitions", "models", "inline", "instances", "antigravity", "maxConcurrent", "maxPerTurn",
    "timeoutMs", "commandTimeoutMs", "maxTurns", "providerRetryBudgetMs"]);
  if (container) row(container, defs, ["defaults", "profiles"]);
  const path = container ? `${defs}.profiles` : defs;
  const original = container ? container.profiles : raw;
  const profiles = original === undefined && !container ? [] : list(original, path).map((value, i) => row(value, `${path}[${i}]`));
  const approved = inventory(source.models, profiles);
  const defaults = container?.defaults === undefined ? {} : row(container.defaults, defaultsPath, ["model", "effort", "allowedTools", "disallowedTools", "mcpServers"]);
  if (defaults.model !== undefined) {
    const name = text(defaults.model, `${defaultsPath}.model`);
    if (name.includes(":")) parseModel(name, `${defaultsPath}.model`);
    else if (approved.named.get(name)?.harness !== "native") invalid(`${defaultsPath}.model`, `must name a native alias in ${pool}`);
  }
  if (defaults.effort !== undefined) choice(defaults.effort, `${defaultsPath}.effort`, EFFORT_LEVELS);
  if (defaults.allowedTools !== undefined) allowedTools(defaults.allowedTools, `${defaultsPath}.allowedTools`);
  if (defaults.mcpServers !== undefined) strings(defaults.mcpServers, `${defaultsPath}.mcpServers`);
  const next = profiles.map((profile, i) => convert(profile, `${path}[${i}]`, defaults, approved));
  const candidate = { ...json, subagents: { ...source, models: approved.models, definitions: { version: 2, profiles: next },
    ...(defaults.disallowedTools === undefined ? {} : { denyTools: strings(defaults.disallowedTools, `${defaultsPath}.disallowedTools`) }),
  } } satisfies SettingsJson;
  const result: SettingsJson = candidate;
  resolveJsonMonoAgentConfig({ json: result, cwd });
  return { json: result, needed: true, aliases: approved.changes, profiles: next.length };
}
