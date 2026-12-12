import { AGENT_SETTINGS_FIELD_IDS, type AgentSettingsEffect, type AgentSettingsChange, type AgentSettingsField, type AgentSettingsHint, type AgentSettingsIssue, type AgentSettingsSaveInput, type AgentSettingsPreview, type AgentSettingsPreviewInput, type AgentSettingsRoute, type AgentSettingsSaved, type AgentSettingsSnapshot, type AgentSettingsValue, type FieldIdV1 } from "@mono-agent/channel-operator/agent-settings";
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
// The app registry's hints (packages/app/src/setup/agent-settings-registry.ts),
// copied verbatim: the webapp cannot import app sources. Keep zeroLabel, units
// and bounds identical so stories and browser tests render what agents report.
const integer = (defaultLabel: string, unit: NonNullable<AgentSettingsHint["unit"]>, min: number, max: number, options: { zeroLabel?: string; nonzeroMin?: number; defaultValue?: number } = {}): AgentSettingsHint =>
  ({ control: unit === "ms" ? "duration" : "integer", defaultLabel, unit, min, max, ...options });
const check = (defaultLabel: string): AgentSettingsHint => ({ control: "checkbox", defaultLabel });
const select = (defaultLabel: string): AgentSettingsHint => ({ control: "select", defaultLabel });
const hints: Record<FieldIdV1, AgentSettingsHint> = {
  "agent.name": { control: "text", defaultLabel: "Use the host’s name" },
  "runtime.model": { control: "model", defaultLabel: "Required" },
  "runtime.model.context1M": select("Model default"),
  "runtime.effort": select("Provider default"),
  "runtime.fallbacks": { control: "routes", defaultLabel: "No fallbacks" },
  "runtime.session.mode": select("Continuous"),
  "runtime.session.idleTimeoutMs": integer("30 minutes", "ms", 1_000, 86_400_000, { defaultValue: 1_800_000 }),
  "runtime.session.rollover": select("Off"),
  "runtime.session.rolloverTimezone": { control: "text", defaultLabel: "Host-local time" },
  "runtime.session.rolloverNotice": check("No stock notice unless enabled"),
  "runtime.session.isolateProactive": check("Off"),
  "runtime.session.continuity.enabled": check("On"),
  "runtime.session.continuity.packEnabled": check("On"),
  "runtime.session.continuity.ledgerEnabled": check("Off; upkeep can enable ledger reading"),
  "runtime.session.continuity.upkeep.enabled": check("Off"),
  "runtime.session.continuity.upkeep.requireRequestCap": check("Off"),
  "runtime.session.continuity.upkeep.extractionModel": { control: "model", defaultLabel: "Effective primary model" },
  "runtime.compaction.enabled": check("On"),
  "runtime.compaction.effort": select("Auto"),
  "runtime.compaction.triggerRatio": { control: "percent", unit: "ratio", defaultLabel: "95% (headroom or ceiling may trigger sooner)", defaultValue: 0.95, min: 0.2, max: 0.95 },
  "runtime.compaction.maxInputTokens": integer("400,000 tokens", "tokens", 0, 10_000_000, { nonzeroMin: 32_000, defaultValue: 400_000, zeroLabel: "No absolute ceiling; window-based compaction still applies" }),
  "runtime.compaction.keepRecentTokens": integer("Adaptive", "tokens", 4_000, 200_000),
  "runtime.compaction.summaryMaxTokens": integer("Adaptive", "tokens", 1_000, 64_000),
  "runtime.compaction.minSavingsTokens": integer("Adaptive", "tokens", 0, 500_000, { zeroLabel: "No positive savings threshold" }),
  "runtime.compaction.fixedOverheadEnabled": check("On"),
  "runtime.compaction.contextWindowOverride": integer("Automatic", "tokens", 32_000, 10_000_000),
  "runtime.compaction.failureCooldownMs": integer("15 minutes", "ms", 0, 86_400_000, { zeroLabel: "No cooldown", defaultValue: 900_000 }),
  "runtime.retry.primaryAttempts": integer("2 attempts", "attempts", 1, 10, { defaultValue: 2 }),
  "runtime.retry.backoffMs": integer("1 second", "ms", 0, 60_000, { defaultValue: 1_000, zeroLabel: "No configured router wait" }),
  "runtime.retry.maxBackoffMs": integer("15 seconds", "ms", 0, 300_000, { defaultValue: 15_000, zeroLabel: "No configured router wait" }),
  "runtime.maxTurns": integer("No configured cap", "turns", 0, 100, { zeroLabel: "No configured cap" }),
  "concurrency.maxConcurrentRuns": integer("Unbounded per channel", "runs", 1, 100_000),
  "concurrency.maxPendingRuns": integer("Unbounded per channel", "runs", 1, 100_000),
};
export function fixtureSettings(overrides: Partial<AgentSettingsSnapshot> = {}): AgentSettingsSnapshot {
  return { version: 1, process, revision: "a".repeat(64), catalog: "current", eligibleProviders: ["morgan", "harbor"], undo: "eligible",
    fields: AGENT_SETTINGS_FIELD_IDS.map((id) => ({ id, saved: (initial as Partial<Record<FieldIdV1, AgentSettingsValue>>)[id] ?? unset, loaded: (initial as Partial<Record<FieldIdV1, AgentSettingsValue>>)[id] ?? { state: "unknown" }, hint: hints[id], availability: "editable" }) as AgentSettingsField), ...overrides };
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
  let previews = 0;
  // Each review gets its own receipt, so a save replaying an older one is detectable.
  const nextReceipt = () => (++previews).toString(16).padStart(64, "b");
  const read = () => snapshot;
  const preview = (input: AgentSettingsPreviewInput): AgentSettingsPreview => {
    const base = { version: 1 as const, process: snapshot.process, revision: snapshot.revision, intent: input.intent.kind };
    if (input.intent.kind === "undo") return reviewed = { ...base, kind: "ready", receipt: nextReceipt(), expiresAt: new Date(Date.now() + 300_000).toISOString(), changes: [], issues: [], warnings: [] };
    // The operator's numeric bounds for every field, and route attempts 1–10.
    const issues: AgentSettingsIssue[] = input.intent.edits.flatMap((edit): AgentSettingsIssue[] => {
      if (edit.kind === "routes") return edit.rows.flatMap((row, i) => row.attempts != null && !(Number.isInteger(row.attempts) && row.attempts >= 1 && row.attempts <= 10) ? [{ code: "invalid-value", field: edit.field, row: i }] : []);
      if (edit.kind !== "set" || typeof edit.value !== "number") return [];
      const { control, min = -Infinity, max = Infinity, nonzeroMin } = hints[edit.field];
      const n = edit.value;
      const valid = (control === "percent" || Number.isInteger(n)) && n >= min && n <= max && (n === 0 || nonzeroMin === undefined || n >= nonzeroMin);
      return valid ? [] : [{ code: "invalid-value", field: edit.field }];
    });
    if (issues.length) return { ...base, kind: "blocked", changes: [], warnings: [], issues };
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
    return reviewed = { ...base, kind: "ready", receipt: nextReceipt(), expiresAt: new Date(Date.now() + 300_000).toISOString(), changes, warnings, issues: [] };
  };
  /** With a packet, refuse anything but the exact reviewed receipt, process and envelope, as the operator does. */
  const save = (input?: AgentSettingsSaveInput): AgentSettingsSaved => {
    if (!reviewed || reviewed.kind !== "ready") throw new Error("Synthetic review missing");
    if (input !== undefined && (input.version !== 1 || input.confirmed !== true || input.receipt !== reviewed.receipt
      || input.process.pid !== snapshot.process.pid || input.process.startedAt !== snapshot.process.startedAt)) throw new Error("Synthetic save packet does not match the review");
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
