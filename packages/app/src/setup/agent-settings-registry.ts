import { MAX_AGENT_NAME_LENGTH, type MonoAgentConfig } from "@mono-agent/config";
import { modelReferenceKey, parseMonoRuntimeModelReference } from "@mono-agent/turn/host/config";
import type { SettingsJson, SettingsJsonValue } from "@mono-agent/contracts";
import {
  AGENT_SETTINGS_EFFORTS, AGENT_SETTINGS_MAX_FALLBACKS,
  type AgentSettingsAvailability, type AgentSettingsEffectCode, type AgentSettingsField,
  type AgentSettingsHint, type AgentSettingsRoute, type AgentSettingsValue, type FieldIdV1,
} from "@mono-agent/channel-operator";

export const unsetValue = { state: "unset" } as const;
export const unknownValue = { state: "unknown" } as const;
export const knownValue = <T>(value: T) => ({ state: "value", value }) as const;
export type MutableJson = Record<string, SettingsJsonValue | undefined>;
const bad = Symbol("invalid field value");
type Scalar = string | boolean | number;
interface ScalarEntry {
  readonly hint: AgentSettingsHint;
  readonly parse: (value: unknown) => Scalar | typeof bad;
  readonly loaded: (input: MonoAgentConfig) => unknown;
  readonly when?: (json: SettingsJson) => AgentSettingsAvailability;
  readonly effects?: readonly AgentSettingsEffectCode[];
}
interface RoutesEntry { readonly hint: AgentSettingsHint; readonly effects: readonly AgentSettingsEffectCode[] }
type Registry = { readonly [K in FieldIdV1]: K extends "runtime.fallbacks" ? RoutesEntry : ScalarEntry };
const safeString = (value: unknown, max = 512): value is string => typeof value === "string" && Boolean(value.trim()) && Buffer.byteLength(value) <= max && !/[\p{Cc}\p{Cf}]/u.test(value);
const text = (value: unknown) => safeString(value) ? value : bad;
const model = (value: unknown) => safeString(value) && reference(value) !== undefined ? value : bad;
const name = (value: unknown) => safeString(value) && [...value.trim()].length <= MAX_AGENT_NAME_LENGTH ? value.trim() : bad;
const timezone = (value: unknown) => {
  if (!safeString(value, 96) || !/^[\w/+\-]+$/u.test(value)) return bad;
  try { new Intl.DateTimeFormat("en", { timeZone: value }); return value; }
  catch { return bad; }
};
const bool = (value: unknown) => typeof value === "boolean" ? value : bad;
const choices = (values: readonly string[]) => (value: unknown) => typeof value === "string" && values.includes(value) ? value : bad;
export const parseRouteAttempts = (n: unknown) => typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= 10 ? n : bad;
const integer = (defaultLabel: string, unit: NonNullable<AgentSettingsHint["unit"]>, min: number, max: number, loaded: ScalarEntry["loaded"], options: { when?: ScalarEntry["when"]; zeroLabel?: string; nonzeroMin?: number; defaultValue?: number } = {}): ScalarEntry => ({
  hint: { control: unit === "ms" ? "duration" : "integer", defaultLabel, unit, min, max, ...(options.defaultValue === undefined ? {} : { defaultValue: options.defaultValue }), ...(options.nonzeroMin === undefined ? {} : { nonzeroMin: options.nonzeroMin }), ...(options.zeroLabel === undefined ? {} : { zeroLabel: options.zeroLabel }) },
  parse: (n) => typeof n === "number" && Number.isInteger(n) && n >= min && n <= max && (n === 0 || options.nonzeroMin === undefined || n >= options.nonzeroMin) ? n : bad,
  loaded, ...(options.when === undefined ? {} : { when: options.when }),
});
const check = (defaultLabel: string, loaded: ScalarEntry["loaded"], when?: ScalarEntry["when"], effects?: ScalarEntry["effects"]): ScalarEntry => ({
  hint: { control: "checkbox", defaultLabel }, parse: bool, loaded, ...(when === undefined ? {} : { when }), ...(effects === undefined ? {} : { effects }),
});
const select = (defaultLabel: string, values: readonly string[], loaded: ScalarEntry["loaded"], when?: ScalarEntry["when"]): ScalarEntry => ({
  hint: { control: "select", defaultLabel }, parse: choices(values), loaded, ...(when === undefined ? {} : { when }),
});
const continuous = (j: SettingsJson) => lookup(j, "runtime.session.mode") === "per-message" ? "session-per-message" : "editable";
const daily = (j: SettingsJson) => continuous(j) !== "editable" ? "session-per-message" : lookup(j, "runtime.session.rollover") !== "daily" ? "rollover-off" : "editable";
const continuity = (j: SettingsJson) => authoredBool(lookup(j, "runtime.session.continuity.enabled")) === false ? "continuity-off" : "editable";
const upkeep = (j: SettingsJson) => continuity(j) !== "editable" ? "continuity-off" : authoredBool(lookup(j, "runtime.session.continuity.upkeep.enabled")) !== true ? "upkeep-off" : "editable";
const compaction = (j: SettingsJson) => authoredBool(lookup(j, "runtime.compaction.enabled")) === false ? "compaction-off" : "editable";
const rr = (c: MonoAgentConfig) => c.runtime.retry;
const rc = (c: MonoAgentConfig) => c.runtime.compaction;
const rs = (c: MonoAgentConfig) => c.runtime.session;
const cont = (c: MonoAgentConfig) => rs(c).continuity;

export const agentSettingsRegistry = {
  "agent.name": { hint: { control: "text", defaultLabel: "Use the host’s name" }, parse: name, loaded: (c) => c.agent?.name, effects: ["trace-label-kept"] },
  "runtime.model": { hint: { control: "model", defaultLabel: "Required" }, parse: model, loaded: (c) => modelReferenceKey(c.runtime.model), effects: ["provider-changed", "conversation-overrides-kept", "custom-route-removed", "upkeep-provider-changed"] },
  "runtime.model.context1M": { hint: { control: "select", defaultLabel: "Model default" }, parse: bool, loaded: (c) => c.runtime.context1MModels?.[modelReferenceKey(c.runtime.model)], effects: ["long-context"] },
  "runtime.effort": select("Provider default", AGENT_SETTINGS_EFFORTS, (c) => c.runtime.effort),
  "runtime.fallbacks": { hint: { control: "routes", defaultLabel: "No fallbacks" }, effects: ["provider-changed", "long-context", "custom-route-removed"] },
  "runtime.session.mode": select("Continuous", ["continuous", "per-message"], (c) => rs(c).mode),
  "runtime.session.idleTimeoutMs": integer("30 minutes", "ms", 1_000, 86_400_000, (c) => rs(c).idleTimeoutMs, { when: continuous, defaultValue: 1_800_000 }),
  "runtime.session.rollover": select("Off", ["none", "daily"], (c) => rs(c).rollover, continuous),
  "runtime.session.rolloverTimezone": { hint: { control: "text", defaultLabel: "Host-local time" }, parse: timezone, loaded: (c) => rs(c).rolloverTimezone, when: daily },
  "runtime.session.rolloverNotice": check("No stock notice unless enabled", (c) => rs(c).rolloverNotice, daily),
  "runtime.session.isolateProactive": check("Off", (c) => rs(c).isolateProactive, continuous),
  "runtime.session.continuity.enabled": check("On", (c) => cont(c)?.enabled ?? true, undefined, ["continuity-disabled"]),
  "runtime.session.continuity.packEnabled": check("On", (c) => cont(c)?.packEnabled ?? true, continuity),
  "runtime.session.continuity.ledgerEnabled": check("Off; upkeep can enable ledger reading", (c) => cont(c)?.ledgerEnabled ?? false, continuity),
  "runtime.session.continuity.upkeep.enabled": check("Off", (c) => cont(c)?.upkeep?.enabled ?? false, continuity, ["upkeep-ledger-reading", "upkeep-provider-changed"]),
  "runtime.session.continuity.upkeep.requireRequestCap": check("Off", (c) => cont(c)?.upkeep?.requireRequestCap ?? false, upkeep),
  "runtime.session.continuity.upkeep.extractionModel": { hint: { control: "model", defaultLabel: "Effective primary model" }, parse: model, loaded: (c) => { const selected = cont(c)?.upkeep?.extractionModel; return selected === undefined ? undefined : modelReferenceKey(selected); }, when: upkeep, effects: ["upkeep-provider-changed", "custom-route-removed"] },
  "runtime.compaction.enabled": check("On", (c) => rc(c)?.enabled),
  "runtime.compaction.effort": select("Auto", ["auto", ...AGENT_SETTINGS_EFFORTS], (c) => rc(c)?.effort, compaction),
  "runtime.compaction.triggerRatio": { hint: { control: "percent", unit: "ratio", defaultLabel: "95% (headroom or ceiling may trigger sooner)", defaultValue: 0.95, min: 0.2, max: 0.95 }, parse: (n) => typeof n === "number" && n >= 0.2 && n <= 0.95 ? n : bad, loaded: (c) => rc(c)?.triggerRatio, when: compaction },
  "runtime.compaction.maxInputTokens": integer("400,000 tokens", "tokens", 0, 10_000_000, (c) => rc(c)?.maxInputTokens, { nonzeroMin: 32_000, defaultValue: 400_000, zeroLabel: "No absolute ceiling; window-based compaction still applies", when: compaction }),
  "runtime.compaction.keepRecentTokens": integer("Adaptive", "tokens", 4_000, 200_000, (c) => rc(c)?.keepRecentTokens, { when: compaction }),
  "runtime.compaction.summaryMaxTokens": integer("Adaptive", "tokens", 1_000, 64_000, (c) => rc(c)?.summaryMaxTokens, { when: compaction }),
  "runtime.compaction.minSavingsTokens": integer("Adaptive", "tokens", 0, 500_000, (c) => rc(c)?.minSavingsTokens, { zeroLabel: "No positive savings threshold", when: compaction }),
  "runtime.compaction.fixedOverheadEnabled": check("On", (c) => rc(c)?.fixedOverheadEnabled, compaction),
  "runtime.compaction.contextWindowOverride": integer("Automatic", "tokens", 32_000, 10_000_000, (c) => rc(c)?.contextWindowOverride, { when: compaction }),
  "runtime.compaction.failureCooldownMs": integer("15 minutes", "ms", 0, 86_400_000, (c) => rc(c)?.failureCooldownMs, { zeroLabel: "No cooldown", defaultValue: 900_000, when: compaction }),
  "runtime.retry.primaryAttempts": integer("2 attempts", "attempts", 1, 10, (c) => rr(c)?.primaryAttempts, { defaultValue: 2 }),
  "runtime.retry.backoffMs": integer("1 second", "ms", 0, 60_000, (c) => rr(c)?.backoffMs, { defaultValue: 1_000, zeroLabel: "No configured router wait" }),
  "runtime.retry.maxBackoffMs": integer("15 seconds", "ms", 0, 300_000, (c) => rr(c)?.maxBackoffMs, { defaultValue: 15_000, zeroLabel: "No configured router wait" }),
  "runtime.maxTurns": integer("No configured cap", "turns", 0, 100, (c) => c.runtime.maxTurns, { zeroLabel: "No configured cap" }),
  "concurrency.maxConcurrentRuns": integer("Unbounded per channel", "runs", 1, 100_000, (c) => c.concurrency?.maxConcurrentRuns),
  "concurrency.maxPendingRuns": integer("Unbounded per channel", "runs", 1, 100_000, (c) => c.concurrency?.maxPendingRuns),
} satisfies Registry;

export function reference(raw: string) {
  try { return parseMonoRuntimeModelReference(raw.trim()); }
  catch { return undefined; }
}
export function record(value: unknown): SettingsJson | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as SettingsJson : undefined;
}
function child(value: unknown, key: string): SettingsJsonValue | undefined {
  const r = record(value);
  return r !== undefined && Object.hasOwn(r, key) ? r[key] : undefined;
}
export function lookup(json: SettingsJson, path: string): SettingsJsonValue | undefined {
  let value: SettingsJsonValue | undefined = json as SettingsJsonValue;
  for (const key of path.split(".")) value = child(value, key);
  return value;
}
const authoredBool = (raw: unknown): unknown => {
  if (typeof raw !== "string") return raw;
  const value = raw.trim();
  return value === "true" ? true : value === "false" ? false : raw;
};
export const primaryRaw = (json: SettingsJson) => lookup(json, "runtime.model");
export const primaryRef = (json: SettingsJson) => {
  const raw = primaryRaw(json);
  return typeof raw === "string" ? raw : child(raw, "model");
};
export function normalizedScalar(id: Exclude<FieldIdV1, "runtime.fallbacks">, value: unknown): Scalar | undefined {
  const parsed = (agentSettingsRegistry[id] as ScalarEntry).parse(value);
  return parsed === bad ? undefined : parsed;
}
export function projectedScalar(id: Exclude<FieldIdV1, "runtime.fallbacks">, json: SettingsJson): AgentSettingsValue {
  const raw = id === "runtime.model" ? primaryRef(json) : lookup(json, id);
  if (raw === undefined) return unsetValue;
  const { hint } = agentSettingsRegistry[id];
  const value = hint.control === "checkbox" ? authoredBool(raw)
    : ["integer", "percent", "duration"].includes(hint.control) && typeof raw === "string" && raw.trim() ? Number(raw)
    : hint.control === "select" && typeof raw === "string" ? raw.trim() : raw;
  // Retain raw model refs and authored text; odd legacy scalars fail closed.
  const parsed = id === "runtime.session.rolloverTimezone" ? text(value) : normalizedScalar(id, value);
  return parsed === undefined || parsed === bad ? unknownValue : knownValue(typeof value === "string" ? value : parsed) as AgentSettingsValue;
}
export function rawFallbacks(json: SettingsJson): readonly SettingsJsonValue[] | undefined {
  const raw = lookup(json, "runtime.fallbacks");
  return Array.isArray(raw) ? raw : undefined;
}
export function projectFallbacks(json: SettingsJson, handle: (index: number) => string, canonical: (model: string) => string | undefined): AgentSettingsValue<"runtime.fallbacks"> {
  const raw = rawFallbacks(json);
  if (raw === undefined) return lookup(json, "runtime.fallbacks") === undefined ? unsetValue : unknownValue;
  if (raw.length > AGENT_SETTINGS_MAX_FALLBACKS) return unknownValue;
  const rows: AgentSettingsRoute[] = [];
  for (const [index, rawRow] of raw.entries()) {
    const r = record(rawRow);
    if (r === undefined || Object.keys(r).some((k) => !["model", "effort", "context1M", "attempts"].includes(k))
      || !safeString(r.model) || reference(r.model) === undefined || (r.effort !== undefined && typeof r.effort !== "string")
      || (r.context1M !== undefined && typeof r.context1M !== "boolean")
      || (r.attempts !== undefined && parseRouteAttempts(r.attempts) === bad)) return unknownValue;
    const effort = typeof r.effort === "string" ? r.effort.trim() as AgentSettingsRoute["effort"] : undefined;
    if (effort !== undefined && !AGENT_SETTINGS_EFFORTS.includes(effort)) return unknownValue;
    const key = canonical(r.model);
    rows.push({ model: r.model, handle: handle(index), ...(key === undefined || !safeString(key) ? {} : { canonical: key }),
      ...(effort === undefined ? {} : { effort }), ...(r.context1M === undefined ? {} : { context1M: r.context1M }),
      ...(typeof r.attempts !== "number" ? {} : { attempts: r.attempts }) });
  }
  return knownValue(rows);
}
export function fieldAvailability(id: FieldIdV1, json: SettingsJson, saved: AgentSettingsValue): AgentSettingsAvailability {
  if (id === "runtime.fallbacks" && (rawFallbacks(json)?.length ?? 0) > AGENT_SETTINGS_MAX_FALLBACKS) return "too-many-routes";
  if (saved.state === "unknown") return "not-representable";
  return (agentSettingsRegistry[id] as ScalarEntry | RoutesEntry & { when?: never }).when?.(json) ?? "editable";
}
export function settingProjection(id: FieldIdV1, json: SettingsJson, loaded: MonoAgentConfig, fallbacks: AgentSettingsValue<"runtime.fallbacks">, routeInputsKnown: boolean): AgentSettingsField {
  const entry = agentSettingsRegistry[id];
  const isRoute = id === "runtime.fallbacks" || id === "runtime.effort" || id.startsWith("runtime.model");
  const saved = id === "runtime.fallbacks" ? fallbacks : projectedScalar(id, json);
  let running: AgentSettingsValue = unknownValue;
  if (id === "runtime.fallbacks" && routeInputsKnown) {
    const routes = loaded.runtime.fallbacks ?? [];
    if (routes.length <= AGENT_SETTINGS_MAX_FALLBACKS && routes.every(({ model }) => safeString(modelReferenceKey(model)))) {
      running = knownValue(routes.map((route) => {
        const model = modelReferenceKey(route.model);
        const context1M = loaded.runtime.context1MModels?.[model];
        return { model, ...(route.effort === undefined ? {} : { effort: route.effort }),
          ...(route.attempts === undefined ? {} : { attempts: route.attempts }), ...(context1M === undefined ? {} : { context1M }) };
      }));
    }
  } else if (id !== "runtime.fallbacks" && (!isRoute || routeInputsKnown)) {
    const value = (entry as ScalarEntry).loaded(loaded);
    // TUI owns its thread boundary. Its rollover inputs don't establish what
    // is currently loaded across the other channel responders.
    if (id !== "runtime.session.rollover" && id !== "runtime.session.rolloverNotice" && id !== "runtime.session.rolloverTimezone") {
      running = value === undefined ? unsetValue : normalizedScalar(id, value) === undefined ? unknownValue : knownValue(value) as AgentSettingsValue;
    }
  }
  return { id, saved, loaded: running, hint: entry.hint, availability: fieldAvailability(id, json, saved),
    ...(id === "runtime.fallbacks" && rawFallbacks(json) !== undefined ? { count: rawFallbacks(json)!.length } : {}) } as AgentSettingsField;
}
/** Patch paths come exclusively from the closed registry; an unset never creates a missing parent. */
export function patchLeaf(patch: MutableJson, original: SettingsJson, id: Exclude<FieldIdV1, "runtime.model.context1M">, value: SettingsJsonValue | undefined): void {
  const parts = id.split(".");
  if (value === undefined && lookup(original, id) === undefined) return;
  let parent = patch;
  for (const key of parts.slice(0, -1)) {
    if (record(parent[key]) === undefined) parent[key] = {};
    parent = parent[key] as MutableJson;
  }
  parent[parts.at(-1)!] = value;
}
