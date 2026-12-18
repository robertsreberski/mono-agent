import {
  ANTIGRAVITY_EFFORT_ORDER, ANTIGRAVITY_MODEL_ID, antigravityModelVariant,
  SUBAGENT_ACCESS_LEVELS, SUBAGENT_EFFORT_LEVELS, SUBAGENT_HARNESSES, SUBAGENT_MODEL_ALIAS, SUBAGENT_RESERVED_ALIASES,
  type AntigravityEffort, type SubagentAccess, type SubagentEffort,
} from "@mono-agent/contracts/subagent-presentation";
import { AgentSettingsError } from "./agent-settings.js";
import type { SettingsV2Prompt } from "./agent-settings-v2.js";

/** Complete, non-opaque snapshot rows. Inline instructions are never sent back as text. */
export type SettingsV2SubagentProfileCells = {
  readonly name: string;
  readonly description: string;
  readonly models?: "all" | readonly string[];
  readonly default?: string;
  readonly effort?: SubagentEffort;
  readonly access?: SubagentAccess;
  readonly timeoutMs?: number;
  readonly "native.allowedTools"?: readonly string[];
  readonly "native.disallowedTools"?: readonly string[];
  readonly "native.mcpServers"?: readonly string[];
  readonly "native.maxTurns"?: number;
} & (
  | { readonly prompt: SettingsV2Prompt; readonly promptPath?: never }
  | { readonly promptPath: string; readonly prompt?: never }
);

export type SettingsV2SubagentModelCells = {
  readonly name: string;
  readonly model: string;
  readonly label?: string;
  readonly visibility?: "explicit";
} & (
  | { readonly harness: "native"; readonly context1M?: boolean; readonly efforts?: never }
  | { readonly harness: "antigravity-cli"; readonly efforts?: readonly string[]; readonly context1M?: never }
);

/** A handle identifies the retained row. Missing cells preserve values; null deletes one. */
type Patch<T> = { readonly [K in keyof T]?: T[K] | null };
export type SettingsV2SubagentProfileEditCells = Patch<Omit<SettingsV2SubagentProfileCells, "prompt"> & { prompt: string }>;
export type SettingsV2SubagentModelEditCells = Patch<SettingsV2SubagentModelCells>;

export const profileCells = {
  name: "id", description: "text", prompt: "prompt", promptPath: "path", models: "profile-models", default: "profile-default",
  effort: SUBAGENT_EFFORT_LEVELS, access: SUBAGENT_ACCESS_LEVELS, timeoutMs: "duration",
  "native.allowedTools": "tools", "native.disallowedTools": "tools", "native.mcpServers": "servers", "native.maxTurns": "integer",
} as const satisfies Record<keyof SettingsV2SubagentProfileCells, string | readonly string[]>;

export const modelCells = {
  name: "model-alias", harness: SUBAGENT_HARNESSES, model: "model", label: "text", visibility: ["explicit"], context1M: "boolean", efforts: "effort-map",
} as const satisfies Record<keyof SettingsV2SubagentModelCells, string | readonly string[]>;

function invalid(): never {
  throw new AgentSettingsError("agent_settings_invalid");
}

export function modelAlias(value: unknown): string {
  if (typeof value !== "string" || !SUBAGENT_MODEL_ALIAS.test(value) || SUBAGENT_RESERVED_ALIASES.some((name) => name === value)) invalid();
  return value;
}

/** Transport uses strings so the existing flat row editor can patch a map as one cell. */
export function parseSettingsV2SubagentEfforts(pairs: readonly string[]): Partial<Record<AntigravityEffort, string>> {
  if (!pairs.length || pairs.length > ANTIGRAVITY_EFFORT_ORDER.length) invalid();
  const map: Partial<Record<AntigravityEffort, string>> = {};
  const seen = new Set<string>();
  for (const pair of pairs) {
    const [key, id, extra] = pair.split("=");
    const effort = ANTIGRAVITY_EFFORT_ORDER.find((level) => level === key);
    if (!effort || Object.hasOwn(map, effort) || !id || !ANTIGRAVITY_MODEL_ID.test(id) || extra !== undefined || seen.has(id)) invalid();
    const variant = antigravityModelVariant(id);
    if (variant && variant.effort !== effort) invalid();
    seen.add(id);
    map[effort] = id;
  }
  return map;
}

export function settingsV2SubagentEffortCells(efforts: Readonly<Partial<Record<AntigravityEffort, string>>>): string[] {
  return ANTIGRAVITY_EFFORT_ORDER.flatMap((level) => efforts[level] === undefined ? [] : [`${level}=${efforts[level]}`]);
}

/** Handles permit partial patches. The loader, not the client, checks the merged selector and grant. */
export function checkSubagentCells(field: string, cells: Readonly<Record<string, unknown>>, partial: boolean): void {
  if (field === "subagents.models") {
    if (!partial && (!cells.name || !cells.model || !cells.harness)) invalid();
    if (typeof cells.model === "string" && cells.model.startsWith("@")) invalid();
    if (typeof cells.label === "string" && cells.label.length > 80) invalid();
    if (cells.harness === "native" && cells.efforts != null) invalid();
    if (cells.harness === "antigravity-cli") {
      if (cells.context1M != null || (typeof cells.model === "string" && !ANTIGRAVITY_MODEL_ID.test(cells.model))) invalid();
    }
  } else if (field === "subagents.profiles") {
    if (!partial && (!cells.name || !cells.description || (!cells.prompt && !cells.promptPath))) invalid();
    if (cells.prompt && cells.promptPath) invalid();
  }
}
