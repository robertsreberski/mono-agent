import { isAbsolute, normalize } from "node:path";
import type { SubagentModel } from "@mono-agent/contracts";
import { ANTIGRAVITY_CAPABLE_TOOLS, ANTIGRAVITY_READ_ONLY_HONORED_TOOLS } from "../enums.js";
import type { MonoAgentInlineSubagentsConfig, MonoAgentSubagentsConfig } from "../types.js";
import { readPath } from "./paths.js";
import { readSubagentModels } from "./subagent-models.js";
import { readSubagentProfiles, type ProfileContext } from "./subagent-profiles.js";
import { allowedTools, block, flag, integer, invalid, nonEmpty, strings } from "./subagent-values.js";

const limits = {
  providerRetryBudgetMs: [0, 180_000], maxConcurrent: [1, 10], maxPerTurn: [1, 200],
  timeoutMs: [1_000, 14_400_000], commandTimeoutMs: [1, Number.MAX_SAFE_INTEGER], maxTurns: [1, 400],
} as const;
const instanceLimits = { maxPerConversation: [1, 32], idleTtlMs: [60_000, 604_800_000], maxTurns: [1, 500] } as const;

function readLimits<K extends string>(
  record: Record<string, unknown>, path: string, ranges: Record<K, readonly [number, number]>,
): Partial<Record<K, number>> {
  const result: Partial<Record<K, number>> = {};
  for (const key in ranges) {
    if (!Object.hasOwn(ranges, key) || record[key] === undefined) continue;
    const [min, max] = ranges[key];
    result[key] = integer(record[key], `${path}.${key}`, min, max);
  }
  return result;
}

export function readSubagentsConfig(value: unknown, context: ProfileContext): MonoAgentSubagentsConfig | undefined {
  if (value === undefined) return undefined;
  const record = block(value, "subagents", [
    "enabled", "definitions", "models", "denyTools", "inline", "instances", "antigravity", ...Object.keys(limits),
  ]);
  const models = readSubagentModels(record.models, context.contexts);
  const denyTools = record.denyTools === undefined ? [] : strings(record.denyTools, "subagents.denyTools");
  const profiles = readSubagentProfiles(record.definitions, models, denyTools, context);
  const config = {
    models, denyTools, profiles,
    ...readLimits(record, "subagents", limits),
    ...(record.enabled === undefined ? {} : { enabled: flag(record.enabled, "subagents.enabled") }),
    ...(record.inline === undefined ? {} : { inline: readInline(record.inline) }),
    ...(record.instances === undefined ? {} : { instances: readInstances(record.instances, context.cwd) }),
    ...(record.antigravity === undefined ? {} : { antigravity: readAntigravityConfig(record.antigravity) }),
  };
  assertAntigravityPolicy(config, context.agentDenies);
  return config;
}

/** Inline and general-purpose helpers never inherit a private pin, an external route or a profile grant. */
export function sharedNativeSubagentModels(subagents: MonoAgentSubagentsConfig): readonly Extract<SubagentModel, { harness: "native" }>[] {
  return subagents.models.filter((model): model is Extract<SubagentModel, { harness: "native" }> => model.harness === "native" && !model.visibility);
}

function readInstances(value: unknown, cwd: string): NonNullable<MonoAgentSubagentsConfig["instances"]> {
  const path = "subagents.instances";
  const record = block(value, path, ["enabled", "root", ...Object.keys(instanceLimits)]);
  return {
    ...(record.enabled === undefined ? {} : { enabled: flag(record.enabled, `${path}.enabled`) }),
    ...(record.root === undefined ? {} : { root: readPath(nonEmpty(record.root, `${path}.root`), cwd) }),
    ...readLimits(record, path, instanceLimits),
  };
}

function readInline(value: unknown): MonoAgentInlineSubagentsConfig {
  const record = block(value, "subagents.inline", ["enabled", "allowedTools"]);
  return {
    ...(record.enabled === undefined ? {} : { enabled: flag(record.enabled, "subagents.inline.enabled") }),
    ...(record.allowedTools === undefined ? {} : { allowedTools: allowedTools(record.allowedTools, "subagents.inline.allowedTools") }),
  };
}

/** Absolute operator-owned paths only. Never probe a CLI or a folder while loading config. */
function readAntigravityConfig(value: unknown): NonNullable<MonoAgentSubagentsConfig["antigravity"]> {
  const path = "subagents.antigravity";
  const { command, roots, deny } = block(value, path, ["command", "roots", "deny"]);
  const absolute = (raw: unknown, field: string): string => {
    if (typeof raw !== "string" || raw.trim() !== raw || !isAbsolute(raw) || raw.length > 1024 || /[\0\r\n]/u.test(raw)) {
      invalid(field, "must be an absolute path");
    }
    return normalize(raw).replace(/(?<=.)\/+$/u, "");
  };
  if (roots !== undefined && (!Array.isArray(roots) || roots.length === 0 || roots.length > 32)) {
    invalid(`${path}.roots`, "must be a non-empty array of at most 32 absolute folders");
  }
  return {
    ...(command === undefined ? {} : { command: absolute(command, `${path}.command`) }),
    ...(roots === undefined ? {} : { roots: [...new Set(roots.map((root, index) => absolute(root, `${path}.roots[${index}]`)))] }),
    ...(deny === undefined ? {} : { deny: readAntigravityDeny(deny) }),
  };
}

const ANTIGRAVITY_DENY_RULE = /^(read_file|write_file|read_url|execute_url|download_url|command|mcp)\([^\p{Cc}()]{1,512}\)$/u;
function readAntigravityDeny(value: unknown): readonly string[] {
  if (!Array.isArray(value) || value.length > 64 || value.some((rule) => typeof rule !== "string" || !ANTIGRAVITY_DENY_RULE.test(rule))) {
    invalid("subagents.antigravity.deny", "must be at most 64 Antigravity deny rules such as command(git push)");
  }
  return [...new Set<string>(value)];
}

/** Native-only overrides do not constrain ACP. Agent and shared denies must be enforceable on every approved route. */
function assertAntigravityPolicy(subagents: MonoAgentSubagentsConfig, agentDenies: readonly string[]): void {
  const honored = new Set<string>(ANTIGRAVITY_READ_ONLY_HONORED_TOOLS);
  const capable = new Set<string>(ANTIGRAVITY_CAPABLE_TOOLS);
  for (const [index, { grant }] of subagents.profiles.entries()) {
    if (!grant.models.some((model) => model.harness === "antigravity-cli")) continue;
    const path = `subagents.definitions.profiles[${index}]`;
    if (grant.access === "unrestricted" && subagents.antigravity?.deny?.length) {
      invalid(`${path}.access`, "cannot honor subagents.antigravity.deny with unrestricted access");
    }
    for (const [field, tools] of [["tools.disallowedTools", agentDenies], ["subagents.denyTools", subagents.denyTools]] as const) {
      const blocked = tools.filter((tool) => capable.has(tool) && (grant.access !== "read-only" || !honored.has(tool)));
      if (blocked.length) invalid(path, `cannot honor blocked tools ${blocked.join(", ")} (${field}) on Antigravity CLI`);
    }
  }
}
