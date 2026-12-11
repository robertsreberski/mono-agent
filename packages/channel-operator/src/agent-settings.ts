import type { SettingsV2Service } from "./agent-settings-v2.js";

/** B1a's closed, Save-only contract. There is deliberately no JSON path or restart input. */
export const AGENT_SETTINGS_REQUEST_BYTES = 32 * 1024;
export const AGENT_SETTINGS_RESPONSE_BYTES = 96 * 1024;
export const AGENT_SETTINGS_MAX_EDITS = 64;
export const AGENT_SETTINGS_MAX_FALLBACKS = 32;
export const AGENT_SETTINGS_SAVE_AND_RESTART_CLAIM = { version: 1, saveAndRestart: true } as const;
export const AGENT_SETTINGS_CLAIM = { version: 1, preview: true, save: true, undo: true } as const;

export const AGENT_SETTINGS_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"] as const;
export type AgentSettingsEffort = typeof AGENT_SETTINGS_EFFORTS[number];
const fieldKinds = {
  "agent.name": "text",
  "runtime.model": "text",
  "runtime.model.context1M": "boolean",
  "runtime.effort": "effort",
  "runtime.fallbacks": "fallbacks",
  "runtime.session.mode": "mode",
  "runtime.session.idleTimeoutMs": "number",
  "runtime.session.rollover": "rollover",
  "runtime.session.rolloverTimezone": "text",
  "runtime.session.rolloverNotice": "boolean",
  "runtime.session.isolateProactive": "boolean",
  "runtime.session.continuity.enabled": "boolean",
  "runtime.session.continuity.packEnabled": "boolean",
  "runtime.session.continuity.ledgerEnabled": "boolean",
  "runtime.session.continuity.upkeep.enabled": "boolean",
  "runtime.session.continuity.upkeep.requireRequestCap": "boolean",
  "runtime.session.continuity.upkeep.extractionModel": "text",
  "runtime.compaction.enabled": "boolean",
  "runtime.compaction.effort": "summary-effort",
  "runtime.compaction.triggerRatio": "number",
  "runtime.compaction.maxInputTokens": "number",
  "runtime.compaction.keepRecentTokens": "number",
  "runtime.compaction.summaryMaxTokens": "number",
  "runtime.compaction.minSavingsTokens": "number",
  "runtime.compaction.fixedOverheadEnabled": "boolean",
  "runtime.compaction.contextWindowOverride": "number",
  "runtime.compaction.failureCooldownMs": "number",
  "runtime.retry.primaryAttempts": "number",
  "runtime.retry.backoffMs": "number",
  "runtime.retry.maxBackoffMs": "number",
  "runtime.maxTurns": "number",
  "concurrency.maxConcurrentRuns": "number",
  "concurrency.maxPendingRuns": "number",
} as const;
export type FieldIdV1 = keyof typeof fieldKinds;
export const AGENT_SETTINGS_FIELD_IDS = Object.freeze(Object.keys(fieldKinds) as FieldIdV1[]);
export interface AgentSettingsProcess { readonly pid: number; readonly startedAt: string }
export interface AgentSettingsRoute {
  readonly model: string;
  readonly canonical?: string;
  /** Present only for an authored row in the addressed revision, not a row index. */
  readonly handle?: string;
  readonly effort?: AgentSettingsEffort;
  readonly context1M?: boolean;
  readonly attempts?: number;
}
interface KindValues {
  readonly text: string;
  readonly boolean: boolean;
  readonly number: number;
  readonly effort: AgentSettingsEffort;
  readonly "summary-effort": "auto" | AgentSettingsEffort;
  readonly mode: "continuous" | "per-message";
  readonly rollover: "none" | "daily";
  readonly fallbacks: readonly AgentSettingsRoute[];
}
export type ValueByFieldV1 = { readonly [K in FieldIdV1]: KindValues[typeof fieldKinds[K]] };
export type AgentSettingsValue<K extends FieldIdV1 = FieldIdV1> =
  | { readonly state: "unknown" | "unset" }
  | { readonly state: "value"; readonly value: ValueByFieldV1[K] };
export interface AgentSettingsHint {
  readonly control: "text" | "checkbox" | "select" | "integer" | "duration" | "percent" | "model" | "routes";
  readonly defaultLabel: string;
  readonly defaultValue?: number;
  readonly unit?: "ms" | "ratio" | "tokens" | "attempts" | "runs" | "turns";
  readonly min?: number;
  readonly max?: number;
  readonly zeroLabel?: string;
  readonly nonzeroMin?: number;
}
const availability = ["editable", "too-many-routes", "not-representable", "session-per-message", "rollover-off", "continuity-off", "upkeep-off", "compaction-off"] as const;
export type AgentSettingsAvailability = typeof availability[number];
export type AgentSettingsField = { [K in FieldIdV1]: {
  readonly id: K;
  readonly saved: AgentSettingsValue<K>;
  readonly loaded: AgentSettingsValue<K>;
  readonly hint: AgentSettingsHint;
  readonly availability: AgentSettingsAvailability;
  readonly count?: number;
} }[FieldIdV1];
const undoReasons = ["eligible", "missing", "stale", "invalid", "plugin-declarations-changed"] as const;
export type AgentSettingsUndoReason = typeof undoReasons[number];
interface Envelope { readonly version: 1; readonly process: AgentSettingsProcess }
export interface AgentSettingsSnapshot extends Envelope {
  readonly revision: string;
  readonly fields: readonly AgentSettingsField[];
  readonly undo: AgentSettingsUndoReason;
  readonly catalog: "current" | "stale";
  readonly eligibleProviders: readonly string[];
}
export type AgentSettingsFallbackEdit =
  | { readonly handle: string; readonly model?: string; readonly effort?: AgentSettingsEffort | null; readonly context1M?: boolean | null; readonly attempts?: number | null }
  | { readonly handle?: never; readonly model: string; readonly effort?: AgentSettingsEffort; readonly context1M?: boolean; readonly attempts?: number };
type ScalarField = Exclude<FieldIdV1, "runtime.fallbacks">;
export type AgentSettingsEdit =
  | { [K in ScalarField]: { readonly kind: "set"; readonly field: K; readonly value: ValueByFieldV1[K] } }[ScalarField]
  | { readonly kind: "unset"; readonly field: Exclude<FieldIdV1, "runtime.model"> }
  | { readonly kind: "routes"; readonly field: "runtime.fallbacks"; readonly rows: readonly AgentSettingsFallbackEdit[] };
export type AgentSettingsIntent = { readonly kind: "undo" } | { readonly kind: "edit"; readonly edits: readonly AgentSettingsEdit[] };
export interface AgentSettingsPreviewInput extends Envelope { readonly revision: string; readonly intent: AgentSettingsIntent }
export interface AgentSettingsSaveInput extends Envelope { readonly receipt: string; readonly confirmed: true }
export type AgentSettingsChange = { [K in FieldIdV1]: {
  readonly field: K;
  readonly before: AgentSettingsValue<K>;
  readonly after: AgentSettingsValue<K>;
} }[FieldIdV1];
const issueCodes = ["invalid-value", "inapplicable", "unknown-row", "too-many-routes", "catalog-stale", "model-unavailable", "model-ambiguous", "duplicate-model", "effort-unsupported", "context-unsupported", "candidate-invalid", "undo-unavailable", "plugin-declarations-changed"] as const;
const effectCodes = ["provider-changed", "long-context", "conversation-overrides-kept", "custom-route-removed", "trace-label-kept", "upkeep-ledger-reading", "upkeep-provider-changed", "continuity-disabled"] as const;
export type AgentSettingsIssueCode = typeof issueCodes[number];
export type AgentSettingsEffectCode = typeof effectCodes[number];
export interface AgentSettingsIssue { readonly code: AgentSettingsIssueCode; readonly field?: FieldIdV1; readonly row?: number }
export interface AgentSettingsEffect { readonly code: AgentSettingsEffectCode; readonly field: FieldIdV1; readonly row?: number }
interface Preview extends Envelope {
  readonly revision: string;
  readonly intent: AgentSettingsIntent["kind"];
  readonly changes: readonly AgentSettingsChange[];
  readonly issues: readonly AgentSettingsIssue[];
  readonly warnings: readonly AgentSettingsEffect[];
}
export type AgentSettingsPreview = Preview & (
  | { readonly kind: "ready"; readonly receipt: string; readonly expiresAt: string }
  | { readonly kind: "no-op" | "blocked" }
);
export interface AgentSettingsSaved extends Envelope { readonly kind: "saved" | "undone"; readonly revision: string; readonly apply: "next-start" }
/** Separately negotiated from the Save-only v1 contract. The ID is not a grant. */
export interface AgentSettingsSaveAndRestartInput extends AgentSettingsSaveInput {
  readonly operationId: string;
}
export interface AgentSettingsSaveAndRestartContext {
  readonly signal: AbortSignal;
  /** Register response-finish/fallback shutdown immediately after acceptance. */
  onAccepted(beginStop: () => void): void;
}
export interface AgentSettingsSaveAndRestartResult extends Envelope {
  readonly operationId: string;
  readonly save: { readonly kind: "committed"; readonly savedAt: string; readonly changeCount: number };
  readonly restart: "not_requested" | "refused" | "accepted" | "unknown";
}
export interface AgentSettingsService {
  readonly v2?: SettingsV2Service;
  read(): Promise<AgentSettingsSnapshot>;
  preview(input: AgentSettingsPreviewInput): Promise<AgentSettingsPreview>;
  save(input: AgentSettingsSaveInput): Promise<AgentSettingsSaved>;
  saveAndRestart?(input: AgentSettingsSaveAndRestartInput, context: AgentSettingsSaveAndRestartContext): Promise<AgentSettingsSaveAndRestartResult>;
}
export const AGENT_SETTINGS_ERRORS = {
  agent_settings_invalid: [400, "Invalid agent settings request."],
  agent_settings_request_too_large: [413, "The settings request exceeds 64 KiB."],
  agent_settings_response_too_large: [413, "This group exceeds the settings response limit."],
  agent_settings_collection_too_large: [413, "Too many settings edits or collection entries."],
  agent_settings_prompt_too_large: [413, "An inline prompt exceeds 8 KiB."],
  agent_settings_unsupported: [501, "This agent does not offer settings editing."],
  agent_settings_conflict: [409, "The settings or agent process changed. Refresh and review again."],
  agent_settings_expired: [409, "This review expired. Review again."],
  agent_settings_automations_changed: [409, "Automations changed this job's pause after Review. Review again to see the current state."],
  agent_settings_blocked: [409, "The configuration did not pass the save checks. Nothing was saved."],
  agent_settings_unavailable: [503, "Agent settings are unavailable. Refresh to try again."],
  agent_settings_outcome_unknown: [502, "Save was not confirmed. Refresh and inspect the file before trying again."],
} as const;
export type AgentSettingsErrorCode = keyof typeof AGENT_SETTINGS_ERRORS;
export class AgentSettingsError extends Error {
  readonly status: typeof AGENT_SETTINGS_ERRORS[AgentSettingsErrorCode][0];
  readonly code: AgentSettingsErrorCode;
  constructor(code: AgentSettingsErrorCode) {
    super(AGENT_SETTINGS_ERRORS[code][1]);
    this.code = code;
    this.status = AGENT_SETTINGS_ERRORS[code][0];
  }
}

const invalid = (): never => { throw new AgentSettingsError("agent_settings_invalid"); };
function object(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (value === null || typeof value !== "object" || ![Object.prototype, null].includes(Object.getPrototypeOf(value)) || Object.keys(value).some((key) => !keys.includes(key))) return invalid();
  return value as Record<string, unknown>;
}
function choice<T extends string>(value: unknown, choices: readonly T[]): T {
  if (typeof value !== "string" || !(choices as readonly string[]).includes(value)) return invalid();
  return value as T;
}
function field(value: unknown): FieldIdV1 { return choice(value, AGENT_SETTINGS_FIELD_IDS); }
function entries(value: unknown, max: number): unknown[] { return Array.isArray(value) && value.length <= max ? value : invalid(); }
const encoder = new TextEncoder();
function text(value: unknown, max = 512): string {
  if (typeof value !== "string" || !value.trim() || encoder.encode(value).length > max || /[\p{Cc}\p{Cf}]/u.test(value)) return invalid();
  return value;
}
function token(value: unknown): string { return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value) ? value : invalid(); }
function date(value: unknown): string { const raw = text(value, 32); return Number.isFinite(Date.parse(raw)) && new Date(raw).toISOString() === raw ? raw : invalid(); }
function num(value: unknown): number { return typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER ? value : invalid(); }
function int(value: unknown, min: number, max: number): number {
  const n = num(value);
  return Number.isSafeInteger(n) && n >= min && n <= max ? n : invalid();
}
function flag(value: unknown): boolean { return typeof value === "boolean" ? value : invalid(); }
function envelope(r: Record<string, unknown>): Envelope {
  if (r.version !== 1) return invalid();
  const process = object(r.process, ["pid", "startedAt"]);
  return { version: 1, process: { pid: int(process.pid, 1, Number.MAX_SAFE_INTEGER), startedAt: date(process.startedAt) } };
}
function optional<T>(value: unknown, parse: (raw: unknown) => T): T | undefined { return value === undefined ? undefined : parse(value); }
function nullable<T>(value: unknown, parse: (raw: unknown) => T): T | null { return value === null ? null : parse(value); }
function unique<T>(items: readonly T[]): void { if (new Set(items).size !== items.length) invalid(); }
const effort = (value: unknown) => choice(value, AGENT_SETTINGS_EFFORTS);
function route(value: unknown): AgentSettingsRoute {
  const r = object(value, ["model", "canonical", "handle", "effort", "context1M", "attempts"]);
  optional(r.canonical, text); optional(r.handle, token); optional(r.effort, effort);
  optional(r.context1M, flag); optional(r.attempts, (raw) => int(raw, 1, 10)); text(r.model);
  return r as unknown as AgentSettingsRoute;
}
function fallbackEdit(value: unknown): AgentSettingsFallbackEdit {
  const r = object(value, ["handle", "model", "effort", "context1M", "attempts"]);
  if (r.handle === undefined) {
    text(r.model); optional(r.effort, effort); optional(r.context1M, flag); optional(r.attempts, num);
  } else {
    token(r.handle); optional(r.model, text);
    optional(r.effort, (raw) => nullable(raw, effort)); optional(r.context1M, (raw) => nullable(raw, flag)); optional(r.attempts, (raw) => nullable(raw, num));
  }
  return r as unknown as AgentSettingsFallbackEdit;
}
function valueFor(id: FieldIdV1, value: unknown): ValueByFieldV1[FieldIdV1] {
  switch (fieldKinds[id]) {
    case "text": return text(value);
    case "boolean": return flag(value);
    case "number": return num(value);
    case "effort": return effort(value);
    case "summary-effort": return choice(value, ["auto", ...AGENT_SETTINGS_EFFORTS]);
    case "mode": return choice(value, ["continuous", "per-message"]);
    case "rollover": return choice(value, ["none", "daily"]);
    case "fallbacks": {
      const rows = entries(value, AGENT_SETTINGS_MAX_FALLBACKS).map(route);
      unique(rows.flatMap(({ handle }) => handle === undefined ? [] : [handle]));
      return rows;
    }
  }
}
function settingValue(id: FieldIdV1, raw: unknown): AgentSettingsValue {
  const r = object(raw, ["state", "value"]);
  const state = choice(r.state, ["value", "unknown", "unset"]);
  if (state === "value") return { state, value: valueFor(id, r.value) };
  return Object.hasOwn(r, "value") ? invalid() : { state };
}
function edit(value: unknown): AgentSettingsEdit {
  const r = object(value, ["kind", "field", "value", "rows"]);
  const id = field(r.field);
  if (r.kind === "unset" && id !== "runtime.model" && !Object.hasOwn(r, "value") && !Object.hasOwn(r, "rows")) return { kind: "unset", field: id };
  if (r.kind === "set" && id !== "runtime.fallbacks" && !Object.hasOwn(r, "rows")) return { kind: "set", field: id, value: valueFor(id, r.value) } as AgentSettingsEdit;
  if (r.kind === "routes" && id === "runtime.fallbacks" && !Object.hasOwn(r, "value")) {
    const rows = entries(r.rows, AGENT_SETTINGS_MAX_FALLBACKS).map(fallbackEdit);
    unique(rows.flatMap(({ handle }) => handle === undefined ? [] : [handle]));
    return { kind: "routes", field: id, rows };
  }
  return invalid();
}
export function parseAgentSettingsPreviewInput(value: unknown): AgentSettingsPreviewInput {
  const r = object(value, ["version", "process", "revision", "intent"]);
  const i = object(r.intent, ["kind", "edits"]);
  const base = { ...envelope(r), revision: token(r.revision) };
  if (i.kind === "undo" && !Object.hasOwn(i, "edits")) return { ...base, intent: { kind: "undo" } };
  if (i.kind !== "edit") return invalid();
  const edits = entries(i.edits, AGENT_SETTINGS_MAX_EDITS).map(edit);
  unique(edits.map(({ field }) => field));
  return { ...base, intent: { kind: "edit", edits } };
}
export function parseAgentSettingsSaveInput(value: unknown): AgentSettingsSaveInput {
  const r = object(value, ["version", "process", "receipt", "confirmed"]);
  return r.confirmed === true ? { ...envelope(r), receipt: token(r.receipt), confirmed: true } : invalid();
}
export function isAgentSettingsOperationId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/u.test(value);
}
export function parseAgentSettingsSaveAndRestartInput(value: unknown): AgentSettingsSaveAndRestartInput {
  const r = object(value, ["version", "process", "operationId", "receipt", "confirmed"]);
  if (!isAgentSettingsOperationId(r.operationId) || r.confirmed !== true) return invalid();
  return { ...envelope(r), operationId: r.operationId, receipt: token(r.receipt), confirmed: true };
}
export function parseAgentSettingsSaveAndRestartResult(value: unknown, maxChanges = AGENT_SETTINGS_FIELD_IDS.length): AgentSettingsSaveAndRestartResult {
  const r = object(value, ["version", "process", "operationId", "save", "restart"]);
  const save = object(r.save, ["kind", "savedAt", "changeCount"]);
  if (!isAgentSettingsOperationId(r.operationId) || save.kind !== "committed") return invalid();
  return { ...envelope(r), operationId: r.operationId,
    save: { kind: "committed", savedAt: date(save.savedAt), changeCount: int(save.changeCount, 1, maxChanges) },
    restart: choice(r.restart, ["not_requested", "refused", "accepted", "unknown"]),
  };
}
function hint(value: unknown): AgentSettingsHint {
  const h = object(value, ["control", "unit", "defaultLabel", "defaultValue", "min", "max", "zeroLabel", "nonzeroMin"]);
  choice(h.control, ["text", "checkbox", "select", "integer", "duration", "percent", "model", "routes"]);
  optional(h.unit, (raw) => choice(raw, ["ms", "ratio", "tokens", "attempts", "runs", "turns"]));
  text(h.defaultLabel, 256);
  if (h.defaultValue !== undefined) {
    if (h.control === "integer" || h.control === "duration") int(h.defaultValue, 0, Number.MAX_SAFE_INTEGER);
    else if (h.control === "percent") num(h.defaultValue);
    else return invalid();
  }
  optional(h.min, num); optional(h.max, num); optional(h.nonzeroMin, num); optional(h.zeroLabel, (raw) => text(raw, 256));
  return h as unknown as AgentSettingsHint;
}
export function parseAgentSettingsSnapshot(value: unknown): AgentSettingsSnapshot {
  const r = object(value, ["version", "process", "revision", "fields", "undo", "catalog", "eligibleProviders"]);
  const fields = entries(r.fields, AGENT_SETTINGS_FIELD_IDS.length).map((value) => {
    const f = object(value, ["id", "saved", "loaded", "hint", "availability", "count"]);
    const id = field(f.id);
    if (f.count !== undefined) { if (id !== "runtime.fallbacks") return invalid(); int(f.count, 0, Number.MAX_SAFE_INTEGER); }
    return { ...f, id, saved: settingValue(id, f.saved), loaded: settingValue(id, f.loaded), hint: hint(f.hint), availability: choice(f.availability, availability) } as AgentSettingsField;
  });
  if (fields.length !== AGENT_SETTINGS_FIELD_IDS.length) return invalid();
  unique(fields.map(({ id }) => id));
  const eligibleProviders = entries(r.eligibleProviders, 128).map((value) => text(value, 128));
  unique(eligibleProviders);
  return { ...envelope(r), revision: token(r.revision), fields, undo: choice(r.undo, undoReasons), catalog: choice(r.catalog, ["current", "stale"]), eligibleProviders };
}
export function parseAgentSettingsPreview(value: unknown): AgentSettingsPreview {
  const r = object(value, ["version", "process", "revision", "intent", "kind", "changes", "issues", "warnings", "receipt", "expiresAt"]);
  const changes = entries(r.changes, AGENT_SETTINGS_FIELD_IDS.length).map((value) => {
    const c = object(value, ["field", "before", "after"]);
    const id = field(c.field);
    return { field: id, before: settingValue(id, c.before), after: settingValue(id, c.after) } as AgentSettingsChange;
  });
  unique(changes.map(({ field }) => field));
  const issues = entries(r.issues, AGENT_SETTINGS_MAX_EDITS).map((value) => {
    const i = object(value, ["code", "field", "row"]);
    const id = optional(i.field, field);
    const row = optional(i.row, (value) => int(value, 0, AGENT_SETTINGS_MAX_FALLBACKS - 1));
    if (row !== undefined && id !== "runtime.fallbacks") return invalid();
    return { code: choice(i.code, issueCodes), ...(id === undefined ? {} : { field: id }), ...(row === undefined ? {} : { row }) };
  });
  const warnings = entries(r.warnings, AGENT_SETTINGS_MAX_EDITS).map((value) => {
    const w = object(value, ["code", "field", "row"]);
    const id = field(w.field);
    const row = optional(w.row, (value) => int(value, 0, AGENT_SETTINGS_MAX_FALLBACKS - 1));
    if (row !== undefined && id !== "runtime.fallbacks") return invalid();
    return { code: choice(w.code, effectCodes), field: id, ...(row === undefined ? {} : { row }) };
  });
  const intent = choice(r.intent, ["edit", "undo"]);
  const kind = choice(r.kind, ["ready", "blocked", "no-op"]);
  if (intent === "undo" && (changes.length || warnings.length)) return invalid();
  const base = { ...envelope(r), revision: token(r.revision), intent, changes, issues, warnings };
  if (kind === "ready") return issues.length || (intent === "edit" && changes.length === 0) ? invalid() : { ...base, kind, receipt: token(r.receipt), expiresAt: date(r.expiresAt) };
  if (Object.hasOwn(r, "receipt") || Object.hasOwn(r, "expiresAt") || ((kind === "blocked") !== (issues.length > 0)) || (kind === "no-op" && (changes.length || warnings.length))) return invalid();
  return { ...base, kind };
}
export function parseAgentSettingsSaved(value: unknown): AgentSettingsSaved {
  const r = object(value, ["version", "process", "kind", "revision", "apply"]);
  if (r.apply !== "next-start") return invalid();
  return { ...envelope(r), kind: choice(r.kind, ["saved", "undone"]), revision: token(r.revision), apply: r.apply };
}
