import {
  ANTIGRAVITY_EFFORT_ORDER, ANTIGRAVITY_MODEL_ID, antigravityModelVariant,
  SUBAGENT_HARNESSES, SUBAGENT_MODEL_ALIAS, SUBAGENT_MODEL_LIMIT, SUBAGENT_RESERVED_ALIASES,
  type AntigravityEffort, type SubagentModel,
} from "@mono-agent/contracts";
import { modelReferenceKey } from "@mono-agent/turn/host/config";
import { parseModel } from "./model-reference.js";
import { block, choice, flag, invalid } from "./subagent-values.js";

const common = ["name", "harness", "model", "label", "visibility"];

function exactId(value: unknown, path: string, ids: Set<string>): string {
  if (typeof value !== "string" || !ANTIGRAVITY_MODEL_ID.test(value)) invalid(path, "must be an exact Antigravity model ID");
  if (ids.has(value)) invalid(path, "duplicates an approved Antigravity model ID");
  ids.add(value);
  return value;
}

function effortMap(value: unknown, path: string, ids: Set<string>): Partial<Record<AntigravityEffort, string>> {
  const record = block(value, path, ANTIGRAVITY_EFFORT_ORDER);
  if (!Object.keys(record).length) invalid(path, "must map at least one effort to an exact model ID");
  const result: Partial<Record<AntigravityEffort, string>> = {};
  for (const effort of ANTIGRAVITY_EFFORT_ORDER) {
    if (!Object.hasOwn(record, effort)) continue;
    const id = exactId(record[effort], `${path}.${effort}`, ids);
    const variant = antigravityModelVariant(id);
    if (variant && variant.effort !== effort) invalid(`${path}.${effort}`, `names a model with embedded effort ${variant.effort}`);
    result[effort] = id;
  }
  return result;
}

/** Validate every approval, not just aliases reached by today's configured profiles. */
export function readSubagentModels(value: unknown, contexts: Readonly<Record<string, boolean>>): SubagentModel[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > SUBAGENT_MODEL_LIMIT) {
    invalid("subagents.models", `must be an array of at most ${SUBAGENT_MODEL_LIMIT} models`);
  }
  const reserved = new Set<string>(SUBAGENT_RESERVED_ALIASES);
  const aliases = new Set<string>();
  const references = new Set<string>();
  const ids = new Set<string>();
  return value.map((entry, index): SubagentModel => {
    const path = `subagents.models[${index}]`;
    const row = block(entry, path, [...common, "context1M", "efforts"]);
    const harness = choice(row.harness, `${path}.harness`, SUBAGENT_HARNESSES);
    const { name, label, model, visibility } = row;
    if (typeof name !== "string" || !SUBAGENT_MODEL_ALIAS.test(name)) {
      invalid(`${path}.name`, "must be lowercase kebab-case, 1-40 characters");
    }
    if (reserved.has(name)) invalid(`${path}.name`, "is reserved");
    if (aliases.has(name)) invalid(`${path}.name`, "is a duplicate model name");
    aliases.add(name);
    if (label !== undefined && (typeof label !== "string" || !label.trim() || label.length > 80 || /[\p{Cc}\p{Cf}]/u.test(label))) {
      invalid(`${path}.label`, "must be 1-80 printable characters");
    }
    if (visibility !== undefined && visibility !== "explicit") invalid(`${path}.visibility`, 'must be "explicit" or omitted');
    const identity = {
      name,
      ...(label === undefined ? {} : { label: label.trim() }),
      ...(visibility === undefined ? {} : { visibility } as const),
    };
    if (harness === "native") {
      if (Object.hasOwn(row, "efforts")) invalid(`${path}.efforts`, "is not valid for native models");
      if (row.context1M !== undefined) flag(row.context1M, `${path}.context1M`);
      if (typeof model !== "string" || !model.trim()) invalid(`${path}.model`, "must be a model reference string");
      const parsed = parseModel(model, `${path}.model`);
      const key = modelReferenceKey(parsed);
      if (references.has(key)) invalid(`${path}.model`, "is a duplicate model reference");
      references.add(key);
      return { ...identity, harness, model: parsed, context1M: contexts[key] === true };
    }
    if (Object.hasOwn(row, "context1M")) invalid(`${path}.context1M`, "is only valid for native models");
    if (row.efforts === undefined) return { ...identity, harness, model: exactId(model, `${path}.model`, ids) };
    // The base name of a mapped model is for display, not an additional dispatchable exact ID.
    if (typeof model !== "string" || !ANTIGRAVITY_MODEL_ID.test(model)) invalid(`${path}.model`, "must be an Antigravity model ID");
    return { ...identity, harness, model, efforts: effortMap(row.efforts, `${path}.efforts`, ids) };
  });
}
