import { isDeepStrictEqual as equal } from "node:util";
import { SETTINGS_V2_FIELDS, SETTINGS_V2_MAX_ROWS, parseSettingsV2Value, type SettingsV2ModelRow, type SettingsV2ModelRowEdit, type SettingsV2Row, type SettingsV2RowEdit, type SettingsV2Value } from "@mono-agent/channel-operator";
import type { MonoAgentConfig } from "@mono-agent/config";
import type { SettingsJson, SettingsJsonValue } from "@mono-agent/contracts";
import { isPiBuiltinProvider, validateAuthoredProviderEndpoint, validateProviderIdentityEdit, validateProviderModelMetadataEdit } from "@mono-agent/turn/host/config";
import { record, type MutableJson } from "./agent-settings-registry.js";

const reserved = new Set(["local", "piAuthPath", "piNative", "__proto__", "constructor", "prototype"]);
const safeId = (id: unknown): id is string => typeof id === "string" && /^[a-z0-9][a-z0-9-]{0,62}$/u.test(id) && !reserved.has(id);
const fields = SETTINGS_V2_FIELDS.providers[2];
const hasKey = (row: unknown) => record(row)?.apiKey !== undefined || record(row)?.apiKeyEnv !== undefined;
export const canonicalProviderRows = (raw: unknown) => Object.entries(record(raw) ?? {}).filter(([id]) => !reserved.has(id));
const compatibleAddress = (row: Record<string, unknown>, value: unknown) => {
  if (typeof value !== "string") return false;
  try { validateAuthoredProviderEndpoint(value, { trustPublicUrl: row.trustPublicUrl === true }); return true; }
  catch { return false; }
};
const own = (row: Record<string, unknown>, key: string) => Object.hasOwn(row, key) ? row[key] : undefined;
const modelCell = (row: Record<string, unknown>, key: string) => {
  const [outer, inner] = key.split(".");
  const child = inner === undefined ? undefined : record(own(row, outer!));
  return inner === undefined ? own(row, outer!) : child === undefined ? undefined : own(child, inner);
};
const validModelCell = (key: string, value: unknown) => {
  if (key.includes(".")) { validateProviderModelMetadataEdit(key, value); return; }
  if (key === "enabled" && typeof value === "boolean") return;
  if (key !== "enabled" && typeof value === "string" && value === value.trim() && value.length > 0 && Buffer.byteLength(value) <= 512 && !/[\p{Cc}\p{Cf}]/u.test(value)) return;
  throw new Error("Invalid model field");
};
const modelOpaque = (row: Record<string, unknown>) => Object.keys(row).some((key) => {
  if (key !== "capabilities" && key !== "pricing") return !Object.hasOwn(fields.models, key);
  const map = record(row[key]);
  return map === undefined || Object.keys(map).some((child) => !Object.hasOwn(fields.models, `${key}.${child}`));
});
/** Compare only what cannot be shown by inverse Review. Credentials are
 * filtered separately by the destination guard, not disclosed as metadata. */
export function retainedProviderMetadata(raw: unknown) {
  const providers = record(raw);
  return {
    legacy: providers?.local, authPath: providers?.piAuthPath,
    rows: canonicalProviderRows(raw).flatMap(([id, entry]) => {
      const row = record(entry);
      if (!row) return [[id, entry]];
      const extras = Object.fromEntries(Object.entries(row).filter(([key]) => !Object.hasOwn(fields.keys, key) && key !== "models"));
      const models = Array.isArray(row.models) ? row.models.flatMap((model) => {
        const typed = record(model);
        if (!typed) return [model];
        const extra = Object.fromEntries(Object.entries(typed).flatMap<[string, unknown]>(([key, value]) => {
          if (Object.hasOwn(fields.models, key)) return [];
          if (key !== "capabilities" && key !== "pricing" || !record(value)) return [[key, value]];
          const retained = Object.fromEntries(Object.entries(record(value)!).filter(([child]) => !Object.hasOwn(fields.models, `${key}.${child}`)));
          return Object.keys(retained).length ? [[key, retained]] : [];
        }));
        return Object.keys(extra).length ? [extra] : [];
      }) : row.models;
      return Object.keys(extras).length || (Array.isArray(models) ? models.length : models !== undefined) ? [[id, extras, models]] : [];
    }),
  };
}
function modelRow(raw: unknown, handle: string): SettingsV2ModelRow {
  const row = record(raw);
  if (!row) return { handle, cells: {}, opaque: true };
  let opaque = modelOpaque(row);
  const cells: Record<string, unknown> = {};
  for (const key of Object.keys(fields.models)) {
    const value = modelCell(row, key);
    if (value === undefined) continue;
    try { validModelCell(key, value); cells[key] = value; } catch { opaque = true; }
  }
  return { handle, cells: cells as SettingsV2ModelRow["cells"], ...(opaque ? { opaque: true } : {}) };
}

export function settingsProviderRows(token: (scope: string, data: string) => string) {
  const handle = (rev: string, id: string) => token("v2-provider-row", JSON.stringify([rev, id]));
  const modelHandle = (rev: string, id: string, index: number) => token("v2-provider-model", JSON.stringify([rev, id, index]));
  const loadedRow = (loaded: MonoAgentConfig | undefined, id: string) => (loaded?.providers?.entries ?? loaded?.providers?.local)?.find((row) => row.id === id);
  function value(raw: unknown, rev: string, loaded?: MonoAgentConfig, handles?: ReadonlyMap<string, readonly string[]>): SettingsV2Value {
    if (raw !== undefined && !record(raw)) return { state: "invalid" };
    const rows = canonicalProviderRows(raw);
    if (rows.length === 0) return { state: "unset" };
    if (rows.length > SETTINGS_V2_MAX_ROWS) return { state: "oversized", count: rows.length };
    const projected = rows.map(([id, rawRow]): SettingsV2Row => {
      const row = record(rawRow) ?? {};
      const addressUnavailable = row.baseUrl !== undefined && !compatibleAddress(row, row.baseUrl);
      let opaque = !record(rawRow) || !safeId(id) || Object.keys(row).some((key) => !["models", "apiKey", "apiKeyEnv"].includes(key)
        && (!Object.hasOwn(fields.keys, key) || key === "id"));
      const cells: Record<string, unknown> = safeId(id) ? { id } : {};
      for (const key of Object.keys(fields.keys)) {
        if (key === "id" || (key === "baseUrl" && addressUnavailable) || own(row, key) === undefined) continue;
        try { parseSettingsV2Value("providers", { state: "value", value: [{ handle: handle(rev, id), cells: { [key]: row[key] } }] }); cells[key] = row[key]; }
        catch { opaque = true; }
      }
      const models = Array.isArray(row.models) && row.models.length <= SETTINGS_V2_MAX_ROWS
        ? row.models.map((model, index) => modelRow(model, handles?.get(id)?.[index] ?? modelHandle(rev, id, index))) : undefined;
      const modelsUnavailable = row.models === undefined || models !== undefined ? undefined
        : Array.isArray(row.models) ? "collection-too-large" : "opaque-value";
      const loadedProvider = loadedRow(loaded, id);
      return { handle: handle(rev, id), cells: cells as SettingsV2Row["cells"],
        ...(models === undefined ? {} : { models }), ...(modelsUnavailable === undefined ? {} : { modelsUnavailable }),
        ...(addressUnavailable ? { addressUnavailable: "opaque-value" } : {}),
        ...(opaque || modelsUnavailable || models?.some((model) => model.opaque) || addressUnavailable ? { opaque: true } : {}),
        ...(hasKey(row) || hasKey(loadedProvider) ? { credentialBound: true } : {}),
        ...(isPiBuiltinProvider(id) ? { builtin: true } : {}),
        ...(loaded !== undefined && loadedProvider === undefined ? { afterRestart: true } : {}) };
    });
    if (Buffer.byteLength(JSON.stringify(projected)) > 48 * 1024) return { state: "oversized", count: rows.length };
    return { state: "value", value: projected };
  }
  const modelEdits = (id: string, raw: unknown, edits: readonly SettingsV2ModelRowEdit[], rev: string) => {
    if (raw !== undefined && !Array.isArray(raw)) throw new Refusal("opaque-row");
    const original = Array.isArray(raw) ? raw : [];
    if (original.length > SETTINGS_V2_MAX_ROWS) throw new Refusal("collection-too-large");
    const byHandle = new Map(original.map((item, index) => [modelHandle(rev, id, index), { item, index }]));
    const retained = new Set(edits.map((edit) => edit.handle));
    for (const [key, { item }] of byHandle) if (!retained.has(key) && modelRow(item, key).opaque) throw new Refusal("opaque-row");
    const next = edits.map((edit, index) => {
      const saved = edit.handle === undefined ? undefined : byHandle.get(edit.handle);
      if (edit.handle !== undefined && !saved) throw new Refusal("unknown-row");
      const old = record(saved?.item);
      if (saved && !old && Object.keys(edit.cells).length) throw new Refusal("opaque-row");
      if (saved && Object.hasOwn(edit.cells, "name") && edit.cells.name !== old?.name && modelRow(saved.item, edit.handle!).opaque) throw new Refusal("opaque-row");
      if (saved && !Object.keys(edit.cells).length) return { item: saved.item, index: saved.index, handle: edit.handle! };
      const row = { ...old };
      for (const [key, cell] of Object.entries(edit.cells)) {
        const [outer, inner] = key.split(".");
        if (cell !== null) validModelCell(key, cell);
        if (inner === undefined) {
          if (cell === null) delete row[key]; else row[key] = cell;
        } else {
          const map = record(own(row, outer!));
          if (!map && own(row, outer!) !== undefined) throw new Refusal("opaque-row");
          const next = { ...map };
          if (cell === null) delete next[inner]; else next[inner] = cell;
          if (Object.keys(next).length) row[outer!] = next as SettingsJsonValue; else delete row[outer!];
        }
      }
      validModelCell("name", row.name);
      return { item: row, index: saved?.index ?? original.length + index, handle: edit.handle ?? modelHandle(rev, id, SETTINGS_V2_MAX_ROWS + index) };
    }).sort((a, b) => a.index - b.index);
    const used = new Set<string>();
    for (const { item } of next) {
      const row = record(item);
      const name = typeof row?.name === "string" ? row.name.trim() : undefined;
      const alias = typeof row?.alias === "string" ? row.alias.trim() : undefined;
      for (const key of new Set([name, alias])) {
        if (!key) continue;
        if (used.has(key)) throw new Refusal("invalid-value");
        used.add(key);
      }
      if (name !== undefined && name === alias) throw new Refusal("invalid-value");
    }
    return { value: next.map(({ item }) => item), handles: next.map(({ handle }) => handle) };
  };
  function evaluate(json: SettingsJson, rev: string, edits: readonly SettingsV2RowEdit[], loaded: MonoAgentConfig) {
    const prior = value(json.providers, rev, loaded);
    try {
      if (prior.state === "invalid") throw new Refusal("opaque-row");
      if (prior.state === "oversized") throw new Refusal("collection-too-large");
      const rows = (prior.state === "value" ? prior.value : []) as readonly SettingsV2Row[];
      const originals = new Map(canonicalProviderRows(json.providers).map(([id, raw]) => [handle(rev, id), { id, raw }]));
      const statuses = new Map(rows.map((row) => [row.handle, row]));
      const retained = new Set(edits.map((edit) => edit.handle));
      const legacy = record(json.providers)?.local;
      const ids = new Set((Array.isArray(legacy) ? legacy : []).map((raw) => record(raw)?.id));
      const patch: MutableJson = {};
      const modelHandles = new Map<string, readonly string[]>();
      for (const [key, { id }] of originals) {
        if (retained.has(key)) continue;
        if (statuses.get(key)?.credentialBound) throw new Refusal("credential-bound");
        if (statuses.get(key)?.opaque) throw new Refusal("opaque-row");
        patch[id] = undefined;
      }
      for (const edit of edits) {
        const original = edit.handle === undefined ? undefined : originals.get(edit.handle);
        if (edit.handle !== undefined && !original) throw new Refusal("unknown-row");
        const id = original?.id ?? edit.cells.id;
        if (typeof id !== "string" || ids.has(id) || (Object.hasOwn(edit.cells, "id") && edit.cells.id !== id)) throw new Refusal("invalid-value");
        ids.add(id);
        if (original && !Object.keys(edit.cells).length && edit.models === undefined) continue;
        if (!safeId(id) || (!original && originals.has(handle(rev, id)))) throw new Refusal("invalid-value");
        const before = record(original?.raw);
        const after = { ...before };
        const delta: MutableJson = {};
        for (const [key, cell] of Object.entries(edit.cells)) {
          if (key === "id") continue;
          const next = cell === null ? undefined : cell;
          if (equal(own(after, key), next)) continue;
          if (key === "type" || key === "baseUrl") {
            if (edit.handle && statuses.get(edit.handle)?.credentialBound) throw new Refusal("credential-bound");
            if (key === "baseUrl" && edit.handle && statuses.get(edit.handle)?.addressUnavailable) throw new Refusal("opaque-row");
          }
          if (next === undefined) delete after[key]; else after[key] = next;
          delta[key] = next;
        }
        if (original === undefined || ["type", "baseUrl"].some((key) => Object.hasOwn(delta, key))) {
          if (!original && hasKey(loadedRow(loaded, id))) throw new Refusal("credential-bound");
          validateProviderIdentityEdit(id, after.type, after.baseUrl);
        }
        if ((Object.hasOwn(delta, "baseUrl") || Object.hasOwn(delta, "trustPublicUrl")) && after.baseUrl !== undefined
          && !compatibleAddress(after, after.baseUrl)) throw new Refusal("invalid-value");
        if (edit.models !== undefined) {
          const models = modelEdits(id, before?.models, edit.models, rev);
          if (!equal(before?.models ?? [], models.value)) {
            delta.models = models.value.length ? models.value as SettingsJsonValue : undefined;
            modelHandles.set(id, models.handles);
          }
        }
        if (!original || Object.keys(delta).length) patch[id] = delta as SettingsJsonValue;
      }
      return { patch, modelHandles };
    } catch (error) { return { issue: error instanceof Refusal ? error.code : "invalid-value" as const }; }
  }
  return { value, evaluate };
}
class Refusal extends Error {
  constructor(readonly code: "opaque-row" | "invalid-value" | "credential-bound" | "unknown-row" | "collection-too-large") { super(code); }
}
