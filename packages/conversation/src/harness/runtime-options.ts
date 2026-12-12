import { mergeSandboxPolicies } from "@mono-agent/turn/host/sandbox";
import type { RuntimeModelReference, SandboxPolicy } from "@mono-agent/turn/host/types";

import type { ConversationHarnessRuntimeOptionsExtension } from "./contracts.js";
import { isRecord } from "./value-utils.js";

const ENDPOINT_CLEAR_KEYS: ReadonlySet<string> = new Set([
  "customProvider",
  "customModel",
  "modelCapabilities",
  "isPrivateProvider",
]);

const TOOL_POLICY_OPTION_KEYS: ReadonlySet<string> = new Set([
  "allowedTools",
  "disallowedTools",
  "mcpServers",
  "mcpConfigPath",
]);

export function withoutToolPolicyOptions(
  options: ConversationHarnessRuntimeOptionsExtension["runtimeOptions"] | Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (options === undefined) return undefined;
  return Object.fromEntries(
    Object.entries(options).filter(([key]) => !TOOL_POLICY_OPTION_KEYS.has(key)),
  );
}

interface ToolEnvironment {
  readonly schema: 1;
  readonly values: Readonly<Record<string, string>>;
  readonly pathPrepend?: readonly string[];
}

/**
 * Combine two per-turn tool environments instead of letting one replace the
 * other. `next` wins a key both set; its PATH prefixes come first.
 */
export function mergeToolEnvironments(base: unknown, next: unknown): ToolEnvironment | undefined {
  const a = asToolEnvironment(base);
  const b = asToolEnvironment(next);
  if (a === undefined || b === undefined) return b ?? a;
  const pathPrepend = [...new Set([...(b.pathPrepend ?? []), ...(a.pathPrepend ?? [])])];
  return { schema: 1, values: { ...a.values, ...b.values }, ...(pathPrepend.length === 0 ? {} : { pathPrepend }) };
}

function asToolEnvironment(value: unknown): ToolEnvironment | undefined {
  return isRecord(value) && value.schema === 1 && isRecord(value.values) ? value as unknown as ToolEnvironment : undefined;
}

export function mergeRuntimeOptions(
  ...optionsList: readonly (ConversationHarnessRuntimeOptionsExtension["runtimeOptions"] | Record<string, unknown> | undefined)[]
): Record<string, unknown> {
  const merged: Record<string, unknown> = {};
  for (const options of optionsList) {
    if (options === undefined) {
      continue;
    }
    for (const [key, value] of Object.entries(options)) {
      if (value === undefined) {
        continue;
      }
      if (value === null && ENDPOINT_CLEAR_KEYS.has(key)) {
        delete merged[key];
        continue;
      }
      if (key === "allowedTools" || key === "disallowedTools") {
        merged[key] = mergeStringLists(merged[key], value);
        continue;
      }
      if ((key === "mcpServers" || key === "hostCapabilities" || key === "toolExposure")) {
        merged[key] = {
          ...(isRecord(merged[key]) ? merged[key] : {}),
          ...(isRecord(value) ? value : {}),
        };
        continue;
      }
      if (key === "sandboxPolicy") {
        merged[key] = mergeSandboxPolicies(asSandboxPolicy(merged[key]), asSandboxPolicy(value));
        continue;
      }
      if (key === "toolEnvironment") {
        merged[key] = mergeToolEnvironments(merged[key], value);
        continue;
      }
      merged[key] = value;
    }
  }
  return merged;
}

function asSandboxPolicy(value: unknown): SandboxPolicy | undefined {
  return isRecord(value) ? value as unknown as SandboxPolicy : undefined;
}

/** Narrow a merged-options value to a RuntimeModelReference (a per-request model override). */
export function isRuntimeModelReference(value: unknown): value is RuntimeModelReference {
  return isRecord(value)
    && typeof value.provider === "string"
    && typeof value.model === "string"
    && typeof value.reference === "string";
}


function mergeStringLists(current: unknown, next: unknown): readonly string[] {
  const out: string[] = [];
  for (const value of [...stringList(current), ...stringList(next)]) {
    if (!out.includes(value)) {
      out.push(value);
    }
  }
  return out;
}

function stringList(value: unknown): readonly string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}
