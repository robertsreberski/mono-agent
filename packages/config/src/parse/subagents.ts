

import { modelReferenceKey, parseMonoRuntimeModelReference } from "@mono-agent/turn/host/config";

import type { RuntimeModelReference } from "@mono-agent/turn/host/types";

import { readChoice } from "@mono-agent/contracts";

import { ALLOW_ALL_TOOLS, EFFORT_LEVELS } from "../enums.js";

import type {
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

const SUBAGENT_NAME_RE = /^[a-z0-9][a-z0-9-]*$/u;

export function readSubagentsConfig(
  value: unknown,
  cwd: string,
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
  const models = readSubagentModels(record.models, pending);
  const aliases = new Map((models ?? []).flatMap((choice) => choice.name === undefined ? [] : [[choice.name, choice.model] as const]));
  const defaults = container?.defaults === undefined ? undefined : readDefinitionDefaults(container.defaults, aliases);
  const definitions = pending?.map((entry) => resolveDefinition(entry, aliases, defaults));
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
    ...(record.inline === undefined ? {} : { inline: readInlineSubagentsConfig(record.inline) }),
    ...(record.instances === undefined ? {} : { instances: readSubagentInstancesConfig(record.instances, cwd) }),
  };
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

function readSubagentModels(
  value: unknown,
  definitions: readonly { readonly name: string }[] | undefined,
): readonly MonoAgentSubagentModelChoice[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw invalidSubagents("models must be an array.");
  const names = new Set<string>();
  const models = new Set<string>();
  const reserved = new Set(["general-purpose", ...(definitions ?? []).map((definition) => definition.name)]);
  return value.map((entry, index) => {
    const subject = `models[${index}]`;
    if (typeof entry !== "string" && (entry === null || typeof entry !== "object" || Array.isArray(entry))) {
      throw invalidSubagents(`${subject} must be a model reference string or object.`);
    }
    const record = typeof entry === "string" ? { model: entry } : entry as Record<string, unknown>;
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
    return { ...(name === undefined ? {} : { name }), model };
  });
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

type PendingDefinition = Omit<MonoAgentSubagentConfig, "model"> & {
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
    const modelText = record.model === undefined ? undefined : readModelSelection(record.model, `${path}.model`);
    return {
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

/** Shared values for saved profiles only; authored and general-purpose helpers never read them. */
function readDefinitionDefaults(value: unknown, aliases: ReadonlyMap<string, RuntimeModelReference>): MonoAgentSubagentDefinitionDefaults {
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

/**
 * Own model, effort, tools and servers replace the shared value; blocked tools
 * add up, so a profile can never drop a shared block. An explicit empty
 * `allowedTools` keeps meaning the read-only default set.
 */
function resolveDefinition(
  entry: PendingDefinition,
  aliases: ReadonlyMap<string, RuntimeModelReference>,
  defaults: MonoAgentSubagentDefinitionDefaults | undefined,
): MonoAgentSubagentConfig {
  const { modelText, modelObject, path: _path, ...rest } = entry;
  const model = modelText === undefined ? defaults?.model : resolveModelText(modelText, aliases, `definition "${entry.name}"`, modelObject === true);
  const effort = entry.effort ?? defaults?.effort;
  const allowedTools = entry.allowedTools ?? defaults?.allowedTools;
  const mcpServers = entry.mcpServers ?? defaults?.mcpServers;
  const disallowedTools = entry.disallowedTools === undefined && defaults?.disallowedTools === undefined
    ? undefined : [...new Set([...(defaults?.disallowedTools ?? []), ...(entry.disallowedTools ?? [])])];
  const { effort: _effort, allowedTools: _allowed, disallowedTools: _denied, mcpServers: _servers, maxTurns, timeoutMs, ...identity } = rest;
  return {
    ...identity,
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
