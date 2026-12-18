import { ALLOW_ALL_TOOLS } from "../enums.js";
import { MonoAgentConfigError } from "../errors.js";
import { jsonContainer } from "./scalars.js";

export function invalid(path: string, reason: string): never {
  throw new MonoAgentConfigError("invalid_json", `${path} ${reason}.`, { path });
}

export function block(value: unknown, path: string, keys: readonly string[]): Record<string, unknown> {
  const record = jsonContainer(value);
  if (!record || ![Object.prototype, null].includes(Object.getPrototypeOf(record))) invalid(path, "must be an object");
  for (const key of Object.keys(record)) {
    if (!keys.includes(key)) invalid(path, `contains unknown field ${JSON.stringify(key.slice(0, 80))}`);
  }
  return record;
}

export function choice<T extends string>(value: unknown, path: string, choices: readonly T[]): T {
  return choices.find((entry) => entry === value) ?? invalid(path, `must be one of ${choices.join(", ")}`);
}

export function flag(value: unknown, path: string): boolean {
  if (typeof value !== "boolean") invalid(path, "must be a boolean");
  return value;
}

export function integer(value: unknown, path: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    invalid(path, `must be an integer between ${min} and ${max}`);
  }
  return value;
}

export function nonEmpty(value: unknown, path: string): string {
  if (typeof value !== "string" || !value.trim()) invalid(path, "must be a non-empty string");
  return value.trim();
}

export function strings(value: unknown, path: string): string[] {
  if (!Array.isArray(value)) invalid(path, "must be an array of non-empty strings");
  return value.map((item, index) => nonEmpty(item, `${path}[${index}]`));
}

export function allowedTools(value: unknown, path: string): string[] {
  const tools = strings(value, path);
  if (tools.includes(ALLOW_ALL_TOOLS)) invalid(path, "cannot use the * wildcard; list the tools it needs");
  if (tools.includes("Agent") || tools.includes("AgentManage")) {
    invalid(path, "cannot allow Agent or AgentManage; subagents never spawn subagents or continue other instances");
  }
  return tools;
}
