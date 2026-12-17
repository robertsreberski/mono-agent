import {
  ANTIGRAVITY_EFFORT_ORDER, antigravityChoiceEfforts, SUBAGENT_ACCESS_LEVELS, SUBAGENT_HARD_DENY, SUBAGENT_NATIVE_TOOLS,
  type SubagentAccess, type SubagentDefault, type SubagentModel, type SubagentNativeGrant,
} from "@mono-agent/contracts";
import { isValidMcpServerName, resolveModelEffortLevels } from "@mono-agent/turn/host/config";
import type { LocalProviderDefinition } from "@mono-agent/turn/host/types";
import { EFFORT_LEVELS } from "../enums.js";
import type { EffortLevel, MonoAgentSubagentConfig } from "../types.js";
import { readPath } from "./paths.js";
import { allowedTools, block, choice, integer, invalid, nonEmpty, strings } from "./subagent-values.js";

export interface ProfileContext {
  readonly cwd: string;
  readonly contexts: Readonly<Record<string, boolean>>;
  readonly localProviders: readonly LocalProviderDefinition[];
  readonly agentDenies: readonly string[];
}

function selectedModels(value: unknown, path: string, models: readonly SubagentModel[]): readonly SubagentModel[] {
  if (value === undefined) return [];
  if (value === "all") return models.filter((model) => !model.visibility);
  if (!Array.isArray(value)) invalid(path, 'must be "all" or an array of aliases');
  const selected = new Set<string>();
  return value.map((name, index) => {
    const model = models.find((entry) => entry.name === name);
    if (!model) invalid(`${path}[${index}]`, "must name an approved model alias");
    if (selected.has(model.name)) invalid(`${path}[${index}]`, "is a duplicate alias");
    selected.add(model.name);
    return model;
  });
}

function defaultIntent(
  value: unknown, path: string, models: readonly SubagentModel[], effort: EffortLevel | undefined, context: ProfileContext,
): SubagentDefault {
  // The actual parent route and the live native catalog are known only at dispatch.
  if (value === undefined || value === "parent") return { origin: "parent" };
  const selected = models.find((entry) => entry.name === value);
  if (!selected) invalid(`${path}.default`, "must be parent or a selected alias");
  if (effort !== undefined) {
    if (selected.harness === "antigravity-cli") {
      // An unknown ID still pins exactly that ID. Verify its actual thought levels with ACP before dispatch.
      const supported: readonly string[] = antigravityChoiceEfforts(selected) ?? ANTIGRAVITY_EFFORT_ORDER;
      if (!supported.includes(effort)) invalid(`${path}.effort`, "is not supported by the default Antigravity model");
    } else {
      const capabilities = resolveModelEffortLevels(selected.model, context.localProviders);
      if (!capabilities.reasoning || (capabilities.effortLevels && !capabilities.effortLevels.includes(effort))) {
        invalid(`${path}.effort`, "is not supported by the default native model");
      }
    }
  }
  return { origin: "alias", alias: selected.name };
}

function nativeGrant(value: unknown, path: string, access: SubagentAccess, denies: readonly string[]): SubagentNativeGrant {
  const overrides = value === undefined ? {} : block(value, path, ["allowedTools", "disallowedTools", "mcpServers", "maxTurns"]);
  const tools = SUBAGENT_NATIVE_TOOLS[access];
  const allowed = overrides.allowedTools === undefined ? tools.preset : allowedTools(overrides.allowedTools, `${path}.allowedTools`);
  for (const [index, name] of allowed.entries()) {
    if (!tools.ceiling.includes(name)) invalid(`${path}.allowedTools[${index}]`, `is not permitted by ${access} access`);
  }
  const blocked = overrides.disallowedTools === undefined ? [] : strings(overrides.disallowedTools, `${path}.disallowedTools`);
  const mcpServers = overrides.mcpServers === undefined ? [] : strings(overrides.mcpServers, `${path}.mcpServers`);
  for (const [index, server] of mcpServers.entries()) {
    if (!isValidMcpServerName(server)) invalid(`${path}.mcpServers[${index}]`, "must name an MCP server");
  }
  return {
    allowedTools: [...new Set(allowed)],
    disallowedTools: [...new Set([...SUBAGENT_HARD_DENY, ...denies, ...blocked])],
    mcpServers: [...new Set(mcpServers)],
    ...(overrides.maxTurns === undefined ? {} : { maxTurns: integer(overrides.maxTurns, `${path}.maxTurns`, 1, 400) }),
  };
}

export function readSubagentProfiles(
  value: unknown, inventory: readonly SubagentModel[], denyTools: readonly string[], context: ProfileContext,
): MonoAgentSubagentConfig[] {
  const container = block(value, "subagents.definitions", ["version", "profiles"]);
  if (container.version !== 2) invalid("subagents.definitions.version", "must be 2");
  if (!Array.isArray(container.profiles)) invalid("subagents.definitions.profiles", "must be an array");
  const names = new Set<string>();
  return container.profiles.map((entry, index): MonoAgentSubagentConfig => {
    const path = `subagents.definitions.profiles[${index}]`;
    const row = block(entry, path, ["name", "description", "prompt", "promptPath", "models", "default", "effort", "access", "timeoutMs", "native"]);
    const { name } = row;
    if (typeof name !== "string" || !/^[a-z0-9][a-z0-9-]*$/u.test(name)) invalid(`${path}.name`, "must be lowercase kebab-case");
    if (names.has(name)) invalid(`${path}.name`, "is a duplicate profile name");
    if (name === "general-purpose" || inventory.some((model) => model.name === name)) invalid(`${path}.name`, "collides with a helper or model alias");
    names.add(name);
    const description = nonEmpty(row.description, `${path}.description`);
    if (Object.hasOwn(row, "prompt") === Object.hasOwn(row, "promptPath")) invalid(path, "needs exactly one of prompt or promptPath");
    const instructions = Object.hasOwn(row, "prompt")
      ? { prompt: nonEmpty(row.prompt, `${path}.prompt`) }
      : { promptPath: readPath(nonEmpty(row.promptPath, `${path}.promptPath`), context.cwd) };
    const models = selectedModels(row.models, `${path}.models`, inventory);
    const access = row.access === undefined ? "read-only" : choice(row.access, `${path}.access`, SUBAGENT_ACCESS_LEVELS);
    const effort = row.effort === undefined ? undefined : choice(row.effort, `${path}.effort`, EFFORT_LEVELS);
    const intent = defaultIntent(row.default, path, models, effort, context);
    const native = intent.origin !== "alias" || models.some((model) => model.harness === "native");
    if (!native && row.native !== undefined) invalid(`${path}.native`, "requires a native route");
    return {
      name, description, ...instructions,
      ...(row.timeoutMs === undefined ? {} : { timeoutMs: integer(row.timeoutMs, `${path}.timeoutMs`, 1_000, 14_400_000) }),
      selection: row.models === "all" ? "all" : "list",
      grant: {
        models, default: intent, access,
        ...(effort === undefined ? {} : { effort }),
        ...(native ? { native: nativeGrant(row.native, `${path}.native`, access, [...context.agentDenies, ...denyTools]) } : {}),
      },
    };
  });
}
