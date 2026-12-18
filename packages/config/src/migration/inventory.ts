import {
  SUBAGENT_MODEL_ALIAS, SUBAGENT_MODEL_LIMIT, SUBAGENT_RESERVED_ALIASES, type SettingsJsonValue,
} from "@mono-agent/contracts";
import { modelReferenceKey } from "@mono-agent/turn/host/config";
import { parseModel } from "../parse/model-reference.js";
import { readSubagentModels } from "../parse/subagent-models.js";
import { flag, invalid } from "../parse/subagent-values.js";

export type Row = { [key: string]: SettingsJsonValue };
export type AliasChange = { path: string; alias: string };
export const cli = "@antigravity-cli";

export function row(value: SettingsJsonValue | undefined, path: string, keys?: readonly string[]): Row {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid(path, "must be an object");
  if (keys) for (const key of Object.keys(value)) {
    if (!keys.includes(key)) invalid(`${path}.${key}`, "is not supported; repair it manually");
  }
  return value as Row;
}

export function list(value: SettingsJsonValue | undefined, path: string): readonly SettingsJsonValue[] {
  if (!Array.isArray(value)) invalid(path, "must be an array");
  return value;
}

export function text(value: SettingsJsonValue | undefined, path: string): string {
  if (typeof value !== "string" || !value.trim()) invalid(path, "must be a non-empty string");
  return value;
}

type Model = Row & { name: string; harness: "native" | "antigravity-cli"; model: string };
const keyOf = (model: string, path: string) => modelReferenceKey(parseModel(model, path));

/** Reserve original names before allocating any generated names. New pins never enter shared pools. */
export function inventory(value: SettingsJsonValue | undefined, profiles: readonly Row[]) {
  const path = "subagents.models";
  const original = value === undefined ? [] : list(value, path);
  if (original.length > SUBAGENT_MODEL_LIMIT) invalid(path, "exceeds the approval limit");
  const used = new Set<string>([...SUBAGENT_RESERVED_ALIASES, ...profiles.map((p) => String(p.name))]);
  const changes: AliasChange[] = [];
  const entries = original.map((item, index) => {
    const at = `${path}[${index}]`;
    const source = typeof item === "string" ? { model: item } : row(item, at);
    const external = source.model === cli;
    row(source, at, external ? ["name", "model", "label", "antigravityModel", "antigravityEfforts"] : ["name", "model", "context1M"]);
    const name = source.name === undefined && !external ? undefined : text(source.name, `${at}.name`);
    if (name !== undefined) {
      if (!SUBAGENT_MODEL_ALIAS.test(name) || name === "general-purpose" || profiles.some((p) => p.name === name)) invalid(`${at}.name`, "is not a valid v1 alias");
      if (SUBAGENT_RESERVED_ALIASES.some((reserved) => reserved === name)) invalid(`${at}.name`, "is reserved; rename the alias and its references in v1 before migrating");
      used.add(name);
    }
    return { at, source, name, external };
  });
  function allocate(base: string, path: string): string {
    const slug = base.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 40) || "model";
    let alias = slug;
    for (let n = 2; used.has(alias); n++) alias = `${slug.slice(0, 39 - String(n).length)}-${n}`;
    used.add(alias);
    changes.push({ path, alias });
    return alias;
  }
  const named = new Map<string, Model>();
  const native = new Map<string, Model>();
  const models = entries.map(({ at, source, name: old, external }): Model => {
    const model = text(external ? source.antigravityModel : source.model, `${at}.${external ? "antigravityModel" : "model"}`);
    const name = old ?? allocate(model, at);
    const result: Model = { name, harness: external ? "antigravity-cli" : "native", model };
    if (old) {
      if (named.has(old)) invalid(`${at}.name`, "duplicates another alias");
      named.set(old, result);
    }
    if (external) {
      if (source.label !== undefined) result.label = source.label;
      if (source.antigravityEfforts !== undefined) result.efforts = source.antigravityEfforts;
    } else {
      native.set(keyOf(model, `${at}.model`), result);
      if (source.context1M !== undefined) result.context1M = source.context1M;
    }
    return result;
  });
  readSubagentModels(models, {});
  const shared = [...models];
  function pin(model: string, external: boolean, path: string): Model {
    if (models.length >= SUBAGENT_MODEL_LIMIT) invalid(path, "requires more than 32 approvals");
    const result: Model = { name: allocate(model, path), harness: external ? "antigravity-cli" : "native", model, visibility: "explicit" };
    models.push(result);
    return result;
  }
  function nativePin(value: SettingsJsonValue, at: string): Model {
    if (typeof value === "string" && !value.includes(":")) {
      const entry = named.get(value);
      if (!entry || entry.harness !== "native") invalid(at, "must name a native alias or a full reference");
      return entry;
    }
    const source = typeof value === "string" ? { model: value } : row(value, at, ["model", "context1M"]);
    const reference = text(source.model, at);
    const key = keyOf(reference, at);
    const result = native.get(key) ?? pin(reference, false, at);
    native.set(key, result);
    if (source.context1M !== undefined) {
      const context = flag(source.context1M, `${at}.context1M`);
      if (result.context1M !== undefined && result.context1M !== context) invalid(`${at}.context1M`, "conflicts with another declaration");
      result.context1M = context;
    }
    return result;
  }
  function externalPin(value: SettingsJsonValue, at: string): Model {
    const id = text(value, at);
    for (const entry of models) {
      if (entry.harness === "native") continue;
      if (entry.efforts === undefined && entry.model === id) return entry;
      if (entry.efforts && Object.values(entry.efforts).includes(id)) invalid(at, "overlaps a mapped effort; choose a distinct exact ID");
    }
    return pin(id, true, at);
  }
  return { shared, named, models, changes, nativePin, externalPin };
}
