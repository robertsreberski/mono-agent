

import { modelReferenceKey, parseMonoRuntimeModelReference } from "@mono-agent/turn/host/config";

import type { RuntimeModelReference } from "@mono-agent/turn/host/types";

import { type SubagentChoicePolicy, SUBAGENT_AGENT_DEFAULT, ANTIGRAVITY_EFFORT_ORDER, ANTIGRAVITY_MODEL_ID, antigravityChoiceEfforts, antigravityChoiceModel, antigravityModelVariant, readChoice } from "@mono-agent/contracts";

import { ALLOW_ALL_TOOLS, ANTIGRAVITY_CAPABLE_TOOLS, ANTIGRAVITY_CLI_ROUTE, ANTIGRAVITY_EFFORT_LEVELS, ANTIGRAVITY_MODES, ANTIGRAVITY_READ_ONLY_HONORED_TOOLS, EFFORT_LEVELS } from "../enums.js";

import type {
  AntigravityMode,
  MonoAgentAntigravityChoice,
  EffortLevel,
  MonoAgentInlineSubagentsConfig,
  MonoAgentSubagentConfig,
  MonoAgentSubagentDefinitionDefaults,
  MonoAgentSubagentModelChoice,
  MonoAgentSubagentsConfig,
} from "../types.js";

import { invalidJson, MonoAgentConfigError } from "../errors.js";

import { jsonRecord } from "./scalars.js";

import { modelReferenceEcho, modelReferenceReason, readModelSelection } from "./model-reference.js";

import { readPath } from "./paths.js";

import { isAbsolute, normalize } from "node:path";

const SUBAGENT_NAME_RE = /^[a-z0-9][a-z0-9-]*$/u;

export function readSubagentsConfig(
  value: unknown,
  cwd: string,
  agentModel: RuntimeModelReference,
): MonoAgentSubagentsConfig | undefined {
  if (value === undefined) {
    return undefined;
  }
  const parsed = jsonRecord(value, "subagents");
  if (parsed === undefined) {
    return undefined;
  }
  const record = parsed;
  const container = readDefinitionsContainer(record.definitions);
  const pending = readSubagentDefinitions(container?.profiles, cwd, container?.form ?? "array");
  const read = readSubagentModels(record.models, pending);
  const models = read?.models;
  const aliases = new Map((models ?? []).flatMap((choice) => choice.name === undefined ? [] : [[choice.name, choice.model] as const]));
  const cli = read?.cli ?? [];
  const contexts = new Map<string, boolean>();
  if (Array.isArray(record.models)) for (const cell of record.models) {
    if (typeof cell?.name === "string" && typeof cell.context1M === "boolean") contexts.set(cell.name, cell.context1M);
  }
  const defaults = container?.defaults === undefined ? undefined : readDefinitionDefaults(container.defaults, aliases, cli);
  const definitions = pending?.map((entry) => resolveDefinition(entry, aliases, defaults, cli, contexts, read?.orderedNames ?? [], agentModel));
  return {
    ...(record.providerRetryBudgetMs === undefined ? {} : { providerRetryBudgetMs: readSubagentInteger(record.providerRetryBudgetMs, "providerRetryBudgetMs", 0, 180_000) }),
    ...(record.enabled === undefined ? {} : { enabled: readSubagentBoolean(record.enabled, "enabled") }),
    ...(record.maxConcurrent === undefined ? {} : { maxConcurrent: readSubagentInteger(record.maxConcurrent, "maxConcurrent", 1, 10) }),
    ...(record.maxPerTurn === undefined ? {} : { maxPerTurn: readSubagentInteger(record.maxPerTurn, "maxPerTurn", 1, 200) }),
    ...(record.timeoutMs === undefined ? {} : { timeoutMs: readSubagentInteger(record.timeoutMs, "timeoutMs", 1_000, 14_400_000) }),
    ...(record.commandTimeoutMs === undefined ? {} : { commandTimeoutMs: readSubagentInteger(record.commandTimeoutMs, "commandTimeoutMs", 1, Number.MAX_SAFE_INTEGER) }),
    ...(record.maxTurns === undefined ? {} : { maxTurns: readSubagentInteger(record.maxTurns, "maxTurns", 1, 400) }),
    ...(definitions === undefined ? {} : { definitions }),
    ...(defaults === undefined ? {} : { definitionDefaults: defaults }),
    ...(models === undefined ? {} : { models }),
    ...(cli.length === 0 ? {} : { antigravityChoices: cli }),
    ...(record.inline === undefined ? {} : { inline: readInlineSubagentsConfig(record.inline) }),
    ...(record.instances === undefined ? {} : { instances: readSubagentInstancesConfig(record.instances, cwd) }),
    ...(record.antigravity === undefined ? {} : { antigravity: readAntigravityConfig(record.antigravity) }),
  };
}

/** Agent-wide Antigravity CLI settings: an absolute executable and absolute working roots. Never probed here. */
function readAntigravityConfig(value: unknown): NonNullable<MonoAgentSubagentsConfig["antigravity"]> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw invalidSubagents("antigravity must be an object.");
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== "command" && key !== "roots" && key !== "deny") throw invalidSubagents(`antigravity contains unknown field "${key}".`);
  }
  const absolute = (raw: unknown, field: string): string => {
    if (typeof raw !== "string" || raw.trim() !== raw || !isAbsolute(raw) || raw.length > 1024 || /[\0\r\n]/u.test(raw)) {
      throw invalidSubagents(`${field} must be an absolute path.`);
    }
    return normalize(raw).replace(/(?<=.)\/+$/u, "");
  };
  if (record.roots !== undefined && (!Array.isArray(record.roots) || record.roots.length === 0 || record.roots.length > 32)) {
    throw invalidSubagents("antigravity.roots must be a non-empty array of at most 32 absolute folders.");
  }
  return {
    ...(record.command === undefined ? {} : { command: absolute(record.command, "antigravity.command") }),
    ...(record.roots === undefined ? {} : { roots: [...new Set((record.roots as unknown[]).map((root, index) => absolute(root, `antigravity.roots[${index}]`)))] }),
    ...(record.deny === undefined ? {} : { deny: readAntigravityDeny(record.deny) }),
  };
}

/** `action(target)` deny rules in Antigravity's permission syntax, bounded; never parsed further here. */
const ANTIGRAVITY_DENY_RULE = /^(read_file|write_file|read_url|execute_url|download_url|command|mcp)\([^\p{Cc}()]{1,512}\)$/u;
function readAntigravityDeny(value: unknown): readonly string[] {
  if (!Array.isArray(value) || value.length > 64 || value.some((rule) => typeof rule !== "string" || !ANTIGRAVITY_DENY_RULE.test(rule))) {
    throw invalidSubagents("antigravity.deny must be at most 64 Antigravity deny rules such as \"read_file(/absolute/secrets)\" or \"command(git push)\".");
  }
  return [...new Set(value as string[])];
}

/**
 * Antigravity runs its own tools, so a block it cannot honor refuses the
 * profile: the agent's own blocked tools carry down to every helper, and a
 * profile can never drop a shared block. A read-only profile's deny rules
 * honor blocks on writes, commands and web access; reads stay its own.
 */
export function assertAntigravityPolicy(subagents: MonoAgentSubagentsConfig | undefined, agentDisallowedTools: readonly string[]): void {
  const honored = new Set<string>(ANTIGRAVITY_READ_ONLY_HONORED_TOOLS);
  const profiles = (subagents?.definitions ?? []).filter((definition) => definition.antigravity !== undefined || definition.choicePolicy?.shareWithAntigravity);
  if (profiles.length === 0) return;
  const capable = (profile: MonoAgentSubagentConfig) => new Set<string>(ANTIGRAVITY_CAPABLE_TOOLS.filter((tool) => (profile.antigravity?.mode ?? profile.choicePolicy?.antigravityMode) !== "read-only" || !honored.has(tool)));
  const offending = profiles.filter((profile) => [...agentDisallowedTools, ...(subagents?.definitionDefaults?.disallowedTools ?? [])].some((tool) => capable(profile).has(tool)));
  if (offending.length === 0) return;
  const all = new Set<string>(ANTIGRAVITY_CAPABLE_TOOLS);
  const agent = agentDisallowedTools.filter((tool) => all.has(tool) && offending.some((profile) => capable(profile).has(tool)));
  const shared = (subagents?.definitionDefaults?.disallowedTools ?? []).filter((tool) => all.has(tool) && offending.some((profile) => capable(profile).has(tool)));
  const names = offending.map((profile) => `"${profile.name}"`).join(", ");
  const blocked = [...new Set([...agent, ...shared])].join(", ");
  throw invalidSubagents(`Antigravity CLI profile${offending.length === 1 ? "" : "s"} ${names} cannot honor blocked tools ${blocked}${agent.length > 0 ? " (tools.disallowedTools)" : ""}${shared.length > 0 ? " (definitions.defaults.disallowedTools)" : ""}: Antigravity uses its own tools and permission rules. Remove the block or use a built-in profile.`);
}

/**
 * `definitions` is either the original array of profiles or the opt-in object
 * `{ defaults, profiles }`. The object form is deliberately not an array: every
 * earlier reader requires an array here and refuses the whole file, so a
 * shared tool, model or deny setting can never be silently dropped by an older
 * loader.
 */
function readDefinitionsContainer(value: unknown): { readonly form: "array" | "object"; readonly profiles: readonly unknown[]; readonly defaults?: unknown } | undefined {
  if (value === undefined) return undefined;
  if (Array.isArray(value)) return { form: "array", profiles: value };
  if (value === null || typeof value !== "object") {
    throw invalidSubagents("definitions must be an array of profiles or an object with profiles and optional defaults.");
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== "defaults" && key !== "profiles") throw invalidSubagents(`definitions contains unknown field "${key}"; use defaults and profiles.`);
  }
  if (!Array.isArray(record.profiles)) throw invalidSubagents("definitions.profiles must be an array.");
  return { form: "object", profiles: record.profiles, ...(record.defaults === undefined ? {} : { defaults: record.defaults }) };
}

function readSubagentInstancesConfig(value: unknown, cwd: string): NonNullable<MonoAgentSubagentsConfig["instances"]> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw invalidSubagents("instances must be an object.");
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!["enabled", "root", "maxPerConversation", "idleTtlMs", "maxTurns"].includes(key)) {
      throw invalidSubagents(`instances contains unknown field "${key}".`);
    }
  }
  if (record.root !== undefined && (typeof record.root !== "string" || !record.root.trim())) {
    throw invalidSubagents("instances.root must be a non-empty path.");
  }
  return {
    ...(record.enabled === undefined ? {} : { enabled: readSubagentBoolean(record.enabled, "instances.enabled") }),
    ...(record.root === undefined ? {} : { root: readPath(String(record.root), cwd) }),
    ...(record.maxPerConversation === undefined ? {} : { maxPerConversation: readSubagentInteger(record.maxPerConversation, "instances.maxPerConversation", 1, 32) }),
    ...(record.idleTtlMs === undefined ? {} : { idleTtlMs: readSubagentInteger(record.idleTtlMs, "instances.idleTtlMs", 60_000, 604_800_000) }),
    ...(record.maxTurns === undefined ? {} : { maxTurns: readSubagentInteger(record.maxTurns, "instances.maxTurns", 1, 500) }),
  };
}

type PendingCliChoice = MonoAgentAntigravityChoice;

/** Antigravity CLI usage is priced automatically from the model that ran; the manual rate key never shipped. */
/** Each profile picks its own default Antigravity model; the shared default mark never shipped. */
const SHARED_DEFAULT_REMOVED = "default is not supported on an Antigravity CLI model choice: each profile picks its own default model with antigravityDefault (needed only when it can use several). Remove it.";

const RATES_REMOVED = "antigravityRates is no longer supported: Antigravity CLI usage is priced automatically from the model each turn runs, or shown as unknown. Remove it.";

/**
 * Model choices: built-in routes, and Antigravity CLI models (rows with model
 * `@antigravity-cli`). They share one name space so a call names either, but
 * CLI rows never become built-in aliases.
 */
function readSubagentModels(
  value: unknown,
  definitions: readonly { readonly name: string }[] | undefined,
): { readonly models?: readonly MonoAgentSubagentModelChoice[]; readonly cli: readonly PendingCliChoice[]; readonly orderedNames: readonly string[] } | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw invalidSubagents("models must be an array.");
  const names = new Set<string>();
  const models = new Set<string>();
  const ids = new Set<string>();
  const cli: PendingCliChoice[] = [];
  const orderedNames: string[] = [];
  const reserved = new Set(["general-purpose", ANTIGRAVITY_CLI_ROUTE, ...(definitions ?? []).map((definition) => definition.name)]);
  const native = value.flatMap((entry, index) => {
    const subject = `models[${index}]`;
    if (typeof entry !== "string" && (entry === null || typeof entry !== "object" || Array.isArray(entry))) {
      throw invalidSubagents(`${subject} must be a model reference string or object.`);
    }
    const record = typeof entry === "string" ? { model: entry } : entry as Record<string, unknown>;
    if (record.model === ANTIGRAVITY_CLI_ROUTE) {
      const choice = readCliChoice(record, subject, names, ids, reserved);
      cli.push(choice);
      orderedNames.push(choice.name);
      return [];
    }
    for (const key of Object.keys(record)) {
      if (key !== "name" && key !== "model" && key !== "context1M") throw invalidSubagents(`${subject} contains unknown field "${key}".`);
    }
    if (typeof record.model !== "string" || record.model.trim().length === 0) {
      throw invalidSubagents(`${subject} model must be a model reference string.`);
    }
    let model: RuntimeModelReference;
    try {
      model = parseMonoRuntimeModelReference(record.model);
    } catch (error) {
      const reason = modelReferenceReason(error);
      throw new MonoAgentConfigError("invalid_model_reference",
        `subagents ${subject} model \`${modelReferenceEcho(record.model)}\` is not a valid runtime model reference: ${reason}`,
        { path: "subagents", reason });
    }
    if (record.name !== undefined && (typeof record.name !== "string" || !/^[a-z0-9][a-z0-9-]{0,39}$/u.test(record.name))) {
      throw invalidSubagents(`${subject} name must be lowercase kebab-case, 1-40 characters, without a colon.`);
    }
    const key = modelReferenceKey(model);
    const name = record.name as string | undefined;
    const effectiveName = name ?? key;
    if (reserved.has(effectiveName)) throw invalidSubagents(`${subject} name "${effectiveName}" collides with a subagent name.`);
    if (models.has(key)) throw invalidSubagents(`${subject} duplicate model reference "${key}".`);
    if (names.has(effectiveName)) throw invalidSubagents(`${subject} duplicate model name "${effectiveName}".`);
    names.add(effectiveName);
    models.add(key);
    if (name !== undefined) orderedNames.push(name);
    return [{ ...(name === undefined ? {} : { name }), model }];
  });
  // A profile inherits every Antigravity CLI choice, and an instance keeps at most 32.
  if (cli.length > 32) throw invalidSubagents("models lists more than 32 Antigravity CLI choices.");
  return { ...(native.length > 0 || cli.length === 0 ? { models: native } : {}), cli, orderedNames };
}

function readCliChoice(record: Record<string, unknown>, subject: string, names: Set<string>, ids: Set<string>, reserved: ReadonlySet<string>): PendingCliChoice {
  for (const key of Object.keys(record)) {
    if (key === "antigravityRates") throw invalidSubagents(`${subject} ${RATES_REMOVED}`);
    if (key === "default") throw invalidSubagents(`${subject} ${SHARED_DEFAULT_REMOVED}`);
    if (!["name", "model", "antigravityModel", "antigravityEfforts", "label"].includes(key)) throw invalidSubagents(`${subject} contains unknown field "${key}".`);
  }
  if (typeof record.name !== "string" || !/^[a-z0-9][a-z0-9-]{0,39}$/u.test(record.name)) {
    throw invalidSubagents(`${subject} name must be lowercase kebab-case, 1-40 characters: an Antigravity CLI choice needs one.`);
  }
  const id = record.antigravityModel;
  if (typeof id !== "string" || !ANTIGRAVITY_MODEL_ID.test(id)) {
    throw invalidSubagents(`${subject} antigravityModel must be an exact Antigravity model ID (letters, digits, ".", "_" and "-").`);
  }
  if (record.label !== undefined && (typeof record.label !== "string" || !record.label.trim() || record.label.length > 80 || /[\p{Cc}\p{Cf}]/u.test(record.label))) {
    throw invalidSubagents(`${subject} label must be 1-80 printable characters.`);
  }
  // A model agy lists at several efforts keeps the exact ID of each, as listed; any other ID is used exactly as written.
  const mapped = record.antigravityEfforts;
  if (mapped !== undefined) {
    const entries = mapped !== null && typeof mapped === "object" && !Array.isArray(mapped) ? Object.entries(mapped as Record<string, unknown>) : [];
    if (entries.length === 0 || entries.some(([effort, exact]) => !ANTIGRAVITY_EFFORT_ORDER.includes(effort) || typeof exact !== "string" || !ANTIGRAVITY_MODEL_ID.test(exact))
      || new Set(entries.map(([, exact]) => exact)).size !== entries.length) {
      throw invalidSubagents(`${subject} antigravityEfforts must map efforts (${ANTIGRAVITY_EFFORT_ORDER.join(", ")}) to distinct exact Antigravity model IDs.`);
    }
    const wrong = entries.find(([effort, exact]) => { const variant = antigravityModelVariant(exact as string); return variant !== undefined && variant.effort !== effort; });
    if (wrong !== undefined) throw invalidSubagents(`${subject} antigravityEfforts maps "${wrong[0]}" to ${wrong[1]}, which runs at "${antigravityModelVariant(wrong[1] as string)!.effort}".`);
  }
  if (reserved.has(record.name)) throw invalidSubagents(`${subject} name "${record.name}" collides with a subagent name.`);
  if (names.has(record.name)) throw invalidSubagents(`${subject} duplicate model name "${record.name}".`);
  const efforts = mapped === undefined ? undefined : Object.fromEntries(ANTIGRAVITY_EFFORT_ORDER.flatMap((effort) => Object.hasOwn(mapped as object, effort) ? [[effort, (mapped as Record<string, string>)[effort]!]] : []));
  // Each exact ID is approved once, whether named on its own or as one effort of a model.
  const approved = efforts === undefined ? [id] : Object.values(efforts);
  const twice = approved.find((exact) => ids.has(exact));
  if (twice !== undefined) throw invalidSubagents(`${subject} duplicate Antigravity model ID "${twice}".`);
  names.add(record.name); for (const exact of approved) ids.add(exact);
  return { name: record.name, model: id, ...(record.label === undefined ? {} : { label: (record.label as string).trim() }),
    ...(efforts === undefined ? {} : { efforts }) };
}

function readInlineSubagentsConfig(value: unknown): MonoAgentInlineSubagentsConfig {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw invalidSubagents("inline must be an object.");
  }
  const record = value as Record<string, unknown>;
  const allowedTools = readSubagentTools(record.allowedTools, "inline", "allowedTools");
  // Same reasoning as a declared profile: the ceiling is what stops an authored
  // subagent reaching past its author, so it must be enumerated, and `Agent`
  // stays out of it because subagents never spawn subagents.
  if (allowedTools?.includes(ALLOW_ALL_TOOLS)) {
    throw invalidSubagents(`inline allowedTools cannot use the ${ALLOW_ALL_TOOLS} wildcard; list the tools it needs.`);
  }
  if (allowedTools?.some((tool) => tool === "Agent" || tool === "AgentManage")) {
    throw invalidSubagents("inline allowedTools cannot allow Agent or AgentManage; subagents never spawn subagents or continue other instances.");
  }
  return {
    ...(record.enabled === undefined ? {} : { enabled: readSubagentBoolean(record.enabled, "inline.enabled") }),
    ...(allowedTools === undefined ? {} : { allowedTools }),
  };
}

type PendingDefinition = Omit<MonoAgentSubagentConfig, "model" | "antigravity" | "choicePolicy"> & {
  readonly choiceRecord?: Record<string, unknown>;
  /** Present when `model` is the Antigravity CLI route; resolved after `models`. */
  readonly antigravityPending?: { readonly model?: string; readonly mode: AntigravityMode; readonly choices?: readonly string[]; readonly defaultChoice?: string };
  /** String spelling, resolved after `models` so it may name a model choice. */
  readonly modelText?: string;
  /** Object `{model, context1M}` pins are always full references, never aliases. */
  readonly modelObject?: boolean;
  readonly path: string;
};

function readSubagentDefinitions(
  value: readonly unknown[] | undefined,
  cwd: string,
  form: "array" | "object",
): readonly PendingDefinition[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  const seen = new Set<string>();
  return value.map((entry, index) => {
    const path = form === "array" ? `subagents.definitions[${index}]` : `subagents.definitions.profiles[${index}]`;
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      throw invalidSubagents(`definition ${index + 1} must be an object.`);
    }
    const record = entry as Record<string, unknown>;
    const name = typeof record.name === "string" ? record.name.trim() : "";
    if (!SUBAGENT_NAME_RE.test(name)) {
      throw invalidSubagents(`definition ${index + 1} name must be lowercase kebab-case (got ${JSON.stringify(record.name)}).`);
    }
    if (seen.has(name)) {
      throw invalidSubagents(`duplicate definition name "${name}".`);
    }
    seen.add(name);
    const description = typeof record.description === "string" ? record.description.trim() : "";
    if (description.length === 0) {
      throw invalidSubagents(`definition "${name}" needs a non-empty description; the model picks profiles by it.`);
    }
    const hasPrompt = typeof record.prompt === "string" && record.prompt.trim().length > 0;
    const hasPromptPath = typeof record.promptPath === "string" && record.promptPath.trim().length > 0;
    if (hasPrompt === hasPromptPath) {
      throw invalidSubagents(`definition "${name}" needs exactly one of prompt or promptPath.`);
    }
    const subject = `definition "${name}"`;
    const allowedTools = readSubagentTools(record.allowedTools, subject, "allowedTools");
    const disallowedTools = readSubagentTools(record.disallowedTools, subject, "disallowedTools");
    const mcpServers = readSubagentTools(record.mcpServers, subject, "mcpServers");
    rejectWideningTools(allowedTools, subject);
    const explicit = record.model === "@choices";
    if (!explicit && ["modelChoices", "defaultModel", "shareWithAntigravity"].some((key) => key in record)) {
      throw invalidSubagents(`${subject} modelChoices, defaultModel and shareWithAntigravity require model "@choices".`);
    }
    if (explicit) {
      const permitted = new Set(["name", "description", "prompt", "promptPath", "model", "modelChoices", "defaultModel", "shareWithAntigravity",
        "antigravityMode", "effort", "allowedTools", "disallowedTools", "mcpServers", "maxTurns", "timeoutMs"]);
      if (Object.keys(record).some((key) => !permitted.has(key)) || ("prompt" in record && "promptPath" in record)
        || ("effort" in record && typeof record.effort !== "string")) throw invalidSubagents(`${subject} has incompatible @choices fields.`);
    }
    const antigravityPending = explicit ? undefined : readAntigravityProfile(record, subject, path);
    const modelText = explicit || record.model === undefined || antigravityPending !== undefined ? undefined : readModelSelection(record.model, `${path}.model`);
    return {
      ...(explicit ? { choiceRecord: record } : {}),
      ...(antigravityPending === undefined ? {} : { antigravityPending }),
      name,
      description,
      path,
      ...(hasPrompt ? { prompt: String(record.prompt).trim() } : {}),
      ...(hasPromptPath ? { promptPath: readPath(String(record.promptPath), cwd) } : {}),
      ...(modelText === undefined ? {} : { modelText, ...(typeof record.model === "string" ? {} : { modelObject: true }) }),
      ...(record.effort === undefined ? {} : {
        effort: readChoice<EffortLevel>(String(record.effort), `${path}.effort`, EFFORT_LEVELS, "medium", invalidJson),
      }),
      ...(allowedTools === undefined ? {} : { allowedTools }),
      ...(disallowedTools === undefined ? {} : { disallowedTools }),
      ...(mcpServers === undefined ? {} : { mcpServers }),
      ...(record.maxTurns === undefined ? {} : { maxTurns: readSubagentInteger(record.maxTurns, `definition "${name}" maxTurns`, 1, 400) }),
      ...(record.timeoutMs === undefined ? {} : { timeoutMs: readSubagentInteger(record.timeoutMs, `definition "${name}" timeoutMs`, 1_000, 14_400_000) }),
    };
  });
}

// `"*"` would hand a subagent every built-in including shell and writes.
// Widening a helper's reach must be an explicit, enumerated decision.
function rejectWideningTools(allowedTools: readonly string[] | undefined, subject: string): void {
  if (allowedTools?.includes(ALLOW_ALL_TOOLS)) {
    throw invalidSubagents(`${subject} cannot use the ${ALLOW_ALL_TOOLS} wildcard; list the tools it needs.`);
  }
  if (allowedTools?.some((tool) => tool === "Agent" || tool === "AgentManage")) {
    throw invalidSubagents(`${subject} cannot allow Agent or AgentManage; subagents never spawn subagents or continue other instances.`);
  }
}

/**
 * `model: "@antigravity-cli"` selects the Antigravity CLI. Its own settings are
 * flat keys so the console edits them as ordinary profile cells; tool, server
 * and turn settings cannot apply to Antigravity's loop and are refused.
 */
function readAntigravityProfile(record: Record<string, unknown>, subject: string, path: string): PendingDefinition["antigravityPending"] {
  const selected = record.model === ANTIGRAVITY_CLI_ROUTE;
  if (record.antigravityRates !== undefined) throw invalidSubagents(`${subject} ${RATES_REMOVED}`);
  const own = ["antigravityModel", "antigravityMode", "antigravityChoices", "antigravityDefault"].filter((key) => record[key] !== undefined);
  if (!selected) {
    if (own.length > 0) throw invalidSubagents(`${subject} sets ${own.join(", ")} without model "${ANTIGRAVITY_CLI_ROUTE}".`);
    return undefined;
  }
  const refused = ["allowedTools", "disallowedTools", "mcpServers", "maxTurns"].filter((key) => record[key] !== undefined);
  if (refused.length > 0) {
    throw invalidSubagents(`${subject} runs through Antigravity CLI, which uses its own tools and permission rules; remove ${refused.join(", ")}.`);
  }
  if (record.effort !== undefined && !(ANTIGRAVITY_EFFORT_LEVELS as readonly unknown[]).includes(record.effort)) {
    throw invalidSubagents(`${subject} effort for Antigravity CLI must be one of ${ANTIGRAVITY_EFFORT_LEVELS.join(", ")}.`);
  }
  const model = record.antigravityModel;
  if (model !== undefined && (typeof model !== "string" || !ANTIGRAVITY_MODEL_ID.test(model))) {
    throw invalidSubagents(`${subject} antigravityModel must be an Antigravity model ID (letters, digits, ".", "_" and "-").`);
  }
  // No silent upgrade of the earlier spellings: the operator chooses the new mode.
  const mode = record.antigravityMode ?? "auto";
  if (typeof mode !== "string" || !(ANTIGRAVITY_MODES as readonly string[]).includes(mode)) {
    throw invalidSubagents(`${subject} antigravityMode must be one of ${ANTIGRAVITY_MODES.join(", ")}${mode === "plan" || mode === "default" ? ` ("${mode}" is no longer offered; choose one)` : ""}.`);
  }
  const choices = record.antigravityChoices;
  if (choices !== undefined && (!Array.isArray(choices) || choices.length === 0 || choices.length > 32
    || choices.some((name) => typeof name !== "string" || !/^[a-z0-9][a-z0-9-]{0,39}$/u.test(name)) || new Set(choices).size !== choices.length)) {
    throw invalidSubagents(`${subject} antigravityChoices must be a non-empty list of distinct Antigravity model choice names.`);
  }
  const defaultChoice = record.antigravityDefault;
  if (defaultChoice !== undefined && (typeof defaultChoice !== "string" || !/^[a-z0-9][a-z0-9-]{0,39}$/u.test(defaultChoice))) {
    throw invalidSubagents(`${subject} antigravityDefault must be an Antigravity model choice name.`);
  }
  if (model !== undefined && (choices !== undefined || defaultChoice !== undefined)) {
    throw invalidSubagents(`${subject} pins antigravityModel; remove antigravityChoices and antigravityDefault, or use model choices instead of the pin.`);
  }
  void path;
  return { ...(model === undefined ? {} : { model: model as string }), mode: mode as AntigravityMode,
    ...(choices === undefined ? {} : { choices: choices as string[] }), ...(defaultChoice === undefined ? {} : { defaultChoice: defaultChoice as string }) };
}

/** Shared values for saved profiles only; authored and general-purpose helpers never read them. */
function readDefinitionDefaults(value: unknown, aliases: ReadonlyMap<string, RuntimeModelReference>, cli: readonly MonoAgentAntigravityChoice[]): MonoAgentSubagentDefinitionDefaults {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw invalidSubagents("definitions.defaults must be an object.");
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!["model", "effort", "allowedTools", "disallowedTools", "mcpServers"].includes(key)) {
      throw invalidSubagents(`definitions.defaults contains unknown field "${key}".`);
    }
  }
  const subject = "definitions.defaults";
  if (record.model !== undefined && typeof record.model !== "string") {
    throw invalidSubagents("definitions.defaults model must be a model choice name or a model reference string.");
  }
  if (record.model === ANTIGRAVITY_CLI_ROUTE || cli.some((choice) => choice.name === record.model)) {
    throw invalidSubagents(`definitions.defaults model cannot be "${ANTIGRAVITY_CLI_ROUTE}" or one of its model choices; choose Antigravity CLI per profile.`);
  }
  const allowedTools = readSubagentTools(record.allowedTools, subject, "allowedTools");
  const disallowedTools = readSubagentTools(record.disallowedTools, subject, "disallowedTools");
  const mcpServers = readSubagentTools(record.mcpServers, subject, "mcpServers");
  rejectWideningTools(allowedTools, subject);
  return {
    ...(record.model === undefined ? {} : { model: resolveModelText(record.model as string, aliases, subject, false) }),
    ...(record.effort === undefined ? {} : {
      effort: readChoice<EffortLevel>(String(record.effort), "subagents.definitions.defaults.effort", EFFORT_LEVELS, "medium", invalidJson),
    }),
    ...(allowedTools === undefined ? {} : { allowedTools }),
    ...(disallowedTools === undefined ? {} : { disallowedTools }),
    ...(mcpServers === undefined ? {} : { mcpServers }),
  };
}

/** Only this reserved discriminator opts in. Older readers reject it as
 * neither a registered alias nor a native model reference. */
function explicitChoices(record: Record<string, unknown>, aliases: ReadonlyMap<string, RuntimeModelReference>,
  cli: readonly MonoAgentAntigravityChoice[], contexts: ReadonlyMap<string, boolean>, effort: EffortLevel | undefined,
  orderedNames: readonly string[], agentModel: RuntimeModelReference): SubagentChoicePolicy {
  const all = record.modelChoices === "@all";
  const followsAgent = record.defaultModel === SUBAGENT_AGENT_DEFAULT;
  if (followsAgent && !all) throw invalidSubagents(`defaultModel "${SUBAGENT_AGENT_DEFAULT}" requires modelChoices "@all".`);
  // The explicit all-model selector authorizes every saved named alias, even
  // when the first external alias is added later. The grant remains concrete.
  if (all && "shareWithAntigravity" in record) {
    throw invalidSubagents(`definition "${record.name}" cannot set shareWithAntigravity with modelChoices "@all"; "@all" already authorizes every named approved model.`);
  }
  if (all && ((!followsAgent && orderedNames.length < 1) || orderedNames.length > 32)) {
    throw invalidSubagents(`definition "${record.name}" needs 1–32 named approved models for modelChoices "@all" (found ${orderedNames.length}).`);
  }
  const names = all ? orderedNames : record.modelChoices;
  if (!Array.isArray(names) || (!followsAgent && names.length < 1) || names.length > 32 || new Set(names).size !== names.length) {
    throw invalidSubagents("modelChoices requires 1–32 unique named model aliases.");
  }
  const choices = names.map((name: unknown): SubagentChoicePolicy["choices"][number] => {
    if (typeof name !== "string" || !/^[a-z0-9][a-z0-9-]{0,39}$/u.test(name)) throw invalidSubagents("modelChoices requires named aliases only.");
    const native = aliases.get(name);
    if (native) return { source: "native", name, model: native, ...(contexts.has(name) ? { context1M: contexts.get(name)! } : {}) };
    const entry = cli.find((choice) => choice.name === name);
    if (!entry) throw invalidSubagents(`Unknown modelChoices alias "${name}".`);
    return { source: "antigravity-cli", name, model: entry.model, ...(entry.efforts ? { efforts: entry.efforts } : {}) };
  });
  // Bind the config reference to the original grant without making it an inventory row or costing a named alias slot.
  if (followsAgent) choices.push({ name: SUBAGENT_AGENT_DEFAULT, source: "native", model: agentModel });
  const selected = !all && choices.length === 1 && record.defaultModel === undefined ? choices[0] : choices.find((entry) => entry.name === record.defaultModel);
  if (!selected) throw invalidSubagents(all ? `definition "${record.name}" needs an explicit defaultModel for "@all": a named approved model or "${SUBAGENT_AGENT_DEFAULT}".`
    : "defaultModel must name one of the role's modelChoices.");
  if (!choices.some((entry) => entry.source === "native") && ["allowedTools", "disallowedTools", "mcpServers", "maxTurns"].some((key) => key in record)) {
    throw invalidSubagents("Only roles with native choices may configure native tools, servers and maxTurns.");
  }
  const common = { choices, defaultModel: selected.name, ...(effort ? { effort } : {}) };
  if (!choices.some((entry) => entry.source === "antigravity-cli")) {
    if ("shareWithAntigravity" in record || "antigravityMode" in record) throw invalidSubagents("Antigravity settings require an Antigravity choice.");
    return common;
  }
  if (!all && record.shareWithAntigravity !== true) throw invalidSubagents("Roles permitting Antigravity CLI require explicit shareWithAntigravity: true.");
  if (selected.source === "antigravity-cli" && effort && !(antigravityChoiceEfforts(selected) ?? ANTIGRAVITY_EFFORT_ORDER).includes(effort)) {
    throw invalidSubagents("The profile effort is unsupported by defaultModel.");
  }
  const mode = record.antigravityMode === undefined ? "auto" : record.antigravityMode;
  if (!(ANTIGRAVITY_MODES as readonly unknown[]).includes(mode)) throw invalidSubagents("Invalid antigravityMode for @choices.");
  return { ...common, antigravityMode: mode as AntigravityMode, shareWithAntigravity: true };
}

/**
 * Own model, effort, tools and servers replace the shared value; blocked tools
 * add up, so a profile can never drop a shared block. An explicit empty
 * `allowedTools` keeps meaning the read-only default set.
 */
function resolveDefinition(
  entry: PendingDefinition,
  aliases: ReadonlyMap<string, RuntimeModelReference>,
  defaults: MonoAgentSubagentDefinitionDefaults | undefined,
  cli: readonly MonoAgentAntigravityChoice[],
  contexts: ReadonlyMap<string, boolean>,
  orderedNames: readonly string[],
  agentModel: RuntimeModelReference,
): MonoAgentSubagentConfig {
  const { modelText, modelObject, path: _path, antigravityPending, choiceRecord, ...rest } = entry;
  const choicePolicy = choiceRecord && explicitChoices(choiceRecord, aliases, cli, contexts, entry.effort, orderedNames, agentModel);
  if (choicePolicy && !choicePolicy.choices.some((choice) => choice.source === "native")) return { ...rest, choicePolicy };
  if (modelText !== undefined && cli.some((choice) => choice.name === modelText)) {
    throw invalidSubagents(`definition "${entry.name}" model "${modelText}" is an Antigravity CLI model choice; set model "${ANTIGRAVITY_CLI_ROUTE}" to use it.`);
  }
  if (antigravityPending !== undefined) {
    // Shared model, effort, tools and servers belong to the built-in runtime.
    const { choices: choiceNames, defaultChoice, ...pinned } = antigravityPending;
    const { effort, timeoutMs, name, description, prompt, promptPath } = rest;
    const subject = `definition "${entry.name}"`;
    let antigravity: MonoAgentSubagentConfig["antigravity"] & object;
    if (pinned.model !== undefined || cli.length === 0) {
      if (choiceNames !== undefined || defaultChoice !== undefined) throw invalidSubagents(`${subject} names Antigravity model choices, but subagents.models has none.`);
      antigravity = { ...pinned };
    } else {
      const allowed = (choiceNames ?? cli.map((choice) => choice.name)).map((choiceName) => {
        const found = cli.find((choice) => choice.name === choiceName);
        if (found === undefined) throw invalidSubagents(`${subject} antigravityChoices names "${choiceName}", which is not an Antigravity model choice.`);
        return found;
      });
      // The profile alone chooses its default model: its only model, else the one it names. Never list order or a shared mark.
      const fallback = defaultChoice !== undefined ? allowed.find((choice) => choice.name === defaultChoice) : allowed.length === 1 ? allowed[0] : undefined;
      if (fallback === undefined) {
        throw invalidSubagents(defaultChoice !== undefined ? `${subject} antigravityDefault "${defaultChoice}" is not one of its Antigravity model choices.`
          : `${subject} can use ${allowed.length} Antigravity CLI models (${allowed.map((choice) => choice.name).join(", ")}); set antigravityDefault to the one it runs when a call names none.`);
      }
      // The profile owns its default effort, within what its default model supports (else that model's lowest).
      const efforts = antigravityChoiceEfforts(fallback);
      if (fallback.efforts !== undefined && effort !== undefined && !Object.hasOwn(fallback.efforts, effort)) {
        throw invalidSubagents(`${subject} effort "${effort}" isn't supported by its default Antigravity model ${fallback.name} (${efforts!.join(", ")}); choose one of those or remove effort.`);
      }
      antigravity = { mode: pinned.mode, model: antigravityChoiceModel(fallback, fallback.efforts === undefined ? undefined : effort)!,
        choices: allowed.map((choice) => ({ ...choice })) };
    }
    // A model whose ID names its effort runs at exactly that effort.
    const variant = antigravity.model === undefined ? undefined : antigravityModelVariant(antigravity.model);
    if (variant !== undefined && effort !== undefined && effort !== variant.effort) {
      throw invalidSubagents(`${subject} effort "${effort}" conflicts with its default Antigravity model ${antigravity.model}, which runs at "${variant.effort}"; remove effort or choose the matching model.`);
    }
    return {
      name, description,
      ...(prompt === undefined ? {} : { prompt }),
      ...(promptPath === undefined ? {} : { promptPath }),
      ...(effort === undefined ? {} : { effort }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      antigravity,
    } satisfies MonoAgentSubagentConfig;
  }
  const model = choicePolicy ? undefined : modelText === undefined ? defaults?.model : resolveModelText(modelText, aliases, `definition "${entry.name}"`, modelObject === true);
  const effort = entry.effort ?? (choicePolicy ? undefined : defaults?.effort);
  const allowedTools = entry.allowedTools ?? defaults?.allowedTools;
  const mcpServers = entry.mcpServers ?? defaults?.mcpServers;
  const disallowedTools = entry.disallowedTools === undefined && defaults?.disallowedTools === undefined
    ? undefined : [...new Set([...(defaults?.disallowedTools ?? []), ...(entry.disallowedTools ?? [])])];
  const { effort: _effort, allowedTools: _allowed, disallowedTools: _denied, mcpServers: _servers, maxTurns, timeoutMs, ...identity } = rest;
  return {
    ...identity,
    ...(choicePolicy ? { choicePolicy } : {}),
    ...(model === undefined ? {} : { model }),
    ...(effort === undefined ? {} : { effort }),
    ...(allowedTools === undefined ? {} : { allowedTools }),
    ...(disallowedTools === undefined ? {} : { disallowedTools }),
    ...(mcpServers === undefined ? {} : { mcpServers }),
    ...(maxTurns === undefined ? {} : { maxTurns }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  } satisfies MonoAgentSubagentConfig;
}

/**
 * A colon-free string names a `subagents.models` choice; anything else is a
 * full runtime reference. Model references always carry a colon, so the two
 * never overlap. Object pins are references only.
 */
function resolveModelText(value: string, aliases: ReadonlyMap<string, RuntimeModelReference>, subject: string, objectForm: boolean): RuntimeModelReference {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw invalidSubagents(`${subject} model must be a model reference string.`);
  }
  const alias = !objectForm && !value.includes(":") ? aliases.get(value) : undefined;
  if (alias !== undefined) return alias;
  try {
    return parseMonoRuntimeModelReference(value);
  } catch (error) {
    const reason = modelReferenceReason(error);
    const choice = !objectForm && !value.includes(":") ? " or a subagents.models choice name" : "";
    throw new MonoAgentConfigError(
      "invalid_model_reference",
      `subagents ${subject} model \`${modelReferenceEcho(value)}\` is not a valid runtime model reference${choice}: ${reason}`,
      { path: "subagents", reason },
    );
  }
}

/** `subject` is the already-formatted owner of the field, e.g. `definition "researcher"`. */
function readSubagentTools(value: unknown, subject: string, field: string): readonly string[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string" || entry.trim().length === 0)) {
    throw invalidSubagents(`${subject} ${field} must be an array of non-empty strings.`);
  }
  return value.map((entry) => entry.trim());
}

function readSubagentBoolean(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") {
    throw invalidSubagents(`${field} must be a boolean.`);
  }
  return value;
}

function readSubagentInteger(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw invalidSubagents(`${field} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

function invalidSubagents(detail: string): MonoAgentConfigError {
  return new MonoAgentConfigError("invalid_json", `subagents ${detail}`, {
    path: "subagents",
  });
}
