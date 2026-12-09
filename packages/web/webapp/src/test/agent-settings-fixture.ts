import { AGENT_SETTINGS_FIELD_IDS, type AgentSettingsEffect, type AgentSettingsChange, type AgentSettingsField, type AgentSettingsHint, type AgentSettingsPreview, type AgentSettingsPreviewInput, type AgentSettingsRoute, type AgentSettingsSaved, type AgentSettingsSnapshot, type AgentSettingsValue, type FieldIdV1 } from "@mono-agent/channel-operator/agent-settings";
import type { AgentSummary } from "../types";

const process = { pid: 42, startedAt: "2030-01-02T12:00:00.000Z" };
const unset = { state: "unset" } as const;
const known = <T>(value: T) => ({ state: "value", value }) as const;
const initial = {
  "agent.name": known("Atlas"), "runtime.model": known("morgan:standard"), "runtime.effort": known("medium"),
  "runtime.fallbacks": known([{ handle: "1".repeat(64), model: "morgan:fast", attempts: 2 }, { handle: "2".repeat(64), model: "lab:legacy-large", effort: "xhigh" }]),
  "runtime.session.idleTimeoutMs": known(2_700_000), "runtime.session.rollover": known("daily"),
  "runtime.compaction.triggerRatio": known(0.8), "runtime.compaction.maxInputTokens": known(0),
  "runtime.retry.primaryAttempts": known(3), "runtime.retry.backoffMs": known(500), "concurrency.maxConcurrentRuns": known(4),
} satisfies Partial<Record<FieldIdV1, AgentSettingsValue>>;
const defaults: Record<FieldIdV1, string> = {
  "agent.name": "Use the host’s name", "runtime.model": "Required", "runtime.model.context1M": "Model default", "runtime.effort": "Provider default", "runtime.fallbacks": "No fallbacks",
  "runtime.session.mode": "Continuous", "runtime.session.rollover": "Off", "runtime.session.rolloverTimezone": "Host-local time",
  "runtime.session.rolloverNotice": "No stock notice unless enabled", "runtime.session.idleTimeoutMs": "30 minutes", "runtime.session.isolateProactive": "Off",
  "runtime.session.continuity.enabled": "On", "runtime.session.continuity.packEnabled": "On", "runtime.session.continuity.ledgerEnabled": "Off; upkeep can enable ledger reading",
  "runtime.session.continuity.upkeep.enabled": "Off", "runtime.session.continuity.upkeep.requireRequestCap": "Off",
  "runtime.session.continuity.upkeep.extractionModel": "Effective primary model", "runtime.compaction.enabled": "On", "runtime.compaction.effort": "Auto",
  "runtime.compaction.triggerRatio": "90% (headroom may trigger sooner)", "runtime.compaction.maxInputTokens": "400,000 tokens", "runtime.compaction.keepRecentTokens": "Adaptive",
  "runtime.compaction.summaryMaxTokens": "Adaptive", "runtime.compaction.minSavingsTokens": "Adaptive", "runtime.compaction.fixedOverheadEnabled": "On",
  "runtime.compaction.contextWindowOverride": "Automatic", "runtime.compaction.failureCooldownMs": "15 minutes", "runtime.retry.primaryAttempts": "2 attempts",
  "runtime.retry.backoffMs": "1 second", "runtime.retry.maxBackoffMs": "15 seconds", "runtime.maxTurns": "No configured cap", "concurrency.maxConcurrentRuns": "Unbounded per channel", "concurrency.maxPendingRuns": "Unbounded per channel",
};
function hint(id: FieldIdV1): AgentSettingsHint {
  const defaultLabel = defaults[id];
  if (id === "runtime.fallbacks") return { control: "routes", defaultLabel };
  if (id === "runtime.model" || id.endsWith("extractionModel")) return { control: "model", defaultLabel };
  if (id === "agent.name" || id.endsWith("Timezone")) return { control: "text", defaultLabel };
  if (id === "runtime.model.context1M" || id.endsWith("effort") || id.endsWith(".mode") || id.endsWith(".rollover")) return { control: "select", defaultLabel };
  if (id.endsWith("Enabled") || id.endsWith(".enabled") || id.endsWith("rolloverNotice") || id.endsWith("requireRequestCap") || id.endsWith("isolateProactive")) return { control: "checkbox", defaultLabel };
  if (id.endsWith("Ms")) {
    const durations = { "runtime.session.idleTimeoutMs": 1_800_000, "runtime.compaction.failureCooldownMs": 900_000, "runtime.retry.backoffMs": 1_000, "runtime.retry.maxBackoffMs": 15_000 } as Partial<Record<FieldIdV1, number>>;
    return { control: "duration", unit: "ms", defaultLabel, defaultValue: durations[id]!, min: 0, max: 86_400_000, ...(id === "runtime.retry.backoffMs" ? { zeroLabel: "No configured router wait" } : {}) };
  }
  if (id.endsWith("Ratio")) return { control: "percent", unit: "ratio", defaultLabel, defaultValue: 0.9, min: 0.2, max: 0.95 };
  if (id === "runtime.retry.primaryAttempts") return { control: "integer", unit: "attempts", defaultLabel, defaultValue: 2, min: 1, max: 10 };
  if (id === "runtime.compaction.maxInputTokens") return { control: "integer", unit: "tokens", defaultLabel, defaultValue: 400_000, min: 0, nonzeroMin: 32_000, max: 10_000_000 };
  if (id === "runtime.maxTurns") return { control: "integer", defaultLabel, min: 0, max: 100, zeroLabel: "No configured cap" };
  return { control: "integer", defaultLabel, min: 0, max: 400_000 };
}
export function fixtureSettings(overrides: Partial<AgentSettingsSnapshot> = {}): AgentSettingsSnapshot {
  return { version: 1, process, revision: "a".repeat(64), catalog: "current", eligibleProviders: ["morgan", "harbor"], undo: "eligible",
    fields: AGENT_SETTINGS_FIELD_IDS.map((id) => ({ id, saved: (initial as Partial<Record<FieldIdV1, AgentSettingsValue>>)[id] ?? unset, loaded: (initial as Partial<Record<FieldIdV1, AgentSettingsValue>>)[id] ?? { state: "unknown" }, hint: hint(id), availability: "editable" }) as AgentSettingsField), ...overrides };
}
export const fixtureProviders: NonNullable<AgentSummary["providers"]> = [
  { id: "morgan", label: "Morgan Cloud", configured: true }, { id: "harbor", label: "Harbor Labs", configured: true },
];
export const fixtureCatalog = {
  morgan: { status: "loaded" as const, models: [
    { id: "standard", name: "Atlas Standard", provider: "morgan", providerLabel: "Morgan Cloud", reasoning: true, effortLevels: ["none", "low", "medium", "high"] },
    { id: "fast", name: "Atlas Fast", provider: "morgan", providerLabel: "Morgan Cloud", reasoning: false },
    { id: "mini", name: "Atlas Mini", provider: "morgan", providerLabel: "Morgan Cloud", reasoning: false },
  ] },
  harbor: { status: "loaded" as const, models: [
    { id: "deep", name: "Harbor Deep", provider: "harbor", providerLabel: "Harbor Labs", supportsContext1M: true as const, reasoning: true, effortLevels: ["none", "low", "medium", "high"] },
  ] },
};
export function createSettingsFixture() {
  let snapshot = fixtureSettings();
  const previous = snapshot;
  let reviewed: AgentSettingsPreview | undefined;
  const read = () => snapshot;
  const preview = (input: AgentSettingsPreviewInput): AgentSettingsPreview => {
    const base = { version: 1 as const, process: snapshot.process, revision: snapshot.revision, intent: input.intent.kind };
    if (input.intent.kind === "undo") return reviewed = { ...base, kind: "ready", receipt: "b".repeat(64), expiresAt: new Date(Date.now() + 300_000).toISOString(), changes: [], issues: [], warnings: [] };
    const invalid = input.intent.edits.find((edit) => edit.kind === "set" && edit.field === "runtime.maxTurns" && edit.value > 100);
    if (invalid) return { ...base, kind: "blocked", changes: [], warnings: [], issues: [{ code: "invalid-value", field: invalid.field }] };
    const changes = input.intent.edits.map((edit): AgentSettingsChange => {
      const before = snapshot.fields.find(({ id }) => id === edit.field)?.saved ?? unset;
      if (edit.kind !== "routes") return { field: edit.field, before, after: edit.kind === "set" ? known(edit.value) : unset } as AgentSettingsChange;
      const old = before.state === "value" && Array.isArray(before.value) ? before.value as readonly AgentSettingsRoute[] : [];
      const next = edit.rows.map((row, i) => {
        const found = old.find(({ handle }) => handle === row.handle);
        const value = { ...found, ...row, model: row.model ?? found?.model ?? "fictional:missing", handle: row.handle ?? String(i + 3).repeat(64) };
        return Object.fromEntries(Object.entries(value).filter(([, value]) => value !== null)) as unknown as AgentSettingsRoute;
      });
      return { field: "runtime.fallbacks", before, after: known(next) } as AgentSettingsChange;
    });
    const warnings: AgentSettingsEffect[] = changes.some((change) => change.field === "runtime.model") ? [{ field: "runtime.model" as const, code: "provider-changed" as const }, { field: "runtime.model" as const, code: "conversation-overrides-kept" as const }] : [];
    if (changes.some((change) => change.field === "runtime.model.context1M" && change.after.state === "value" && change.after.value === true)) warnings.push({ field: "runtime.model.context1M", code: "long-context" });
    if (changes.some((change) => change.field === "runtime.fallbacks" && change.before.state === "value" && change.before.value.some(({ model }) => model.startsWith("lab:"))
      && change.after.state === "value" && !change.after.value.some(({ model }) => model.startsWith("lab:")))) warnings.push({ field: "runtime.fallbacks", code: "custom-route-removed" });
    return reviewed = { ...base, kind: "ready", receipt: "b".repeat(64), expiresAt: new Date(Date.now() + 300_000).toISOString(), changes, warnings, issues: [] };
  };
  const save = (): AgentSettingsSaved => {
    if (!reviewed || reviewed.kind !== "ready") throw new Error("Synthetic review missing");
    const kind = reviewed.intent === "undo" ? "undone" : "saved";
    const changed = reviewed.changes;
    snapshot = kind === "undone" ? { ...previous, undo: "missing" } : { ...snapshot, revision: "c".repeat(64), undo: "eligible", fields: snapshot.fields.map((field) => {
      const change = changed.find(({ field: id }) => id === field.id);
      return change ? { ...field, saved: change.after } as AgentSettingsField : field;
    }) };
    return { version: 1, process: snapshot.process, kind, revision: snapshot.revision, apply: "next-start" };
  };
  return { read, preview, save, replace: (next: AgentSettingsSnapshot) => { snapshot = next; } };
}
