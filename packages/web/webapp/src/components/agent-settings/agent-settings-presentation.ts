import type { AgentSettingsField, AgentSettingsHint, AgentSettingsIssue, AgentSettingsValue, FieldIdV1 } from "@mono-agent/channel-operator/agent-settings";
import { rows, value, type DraftValue } from "./use-agent-settings-editor";
import { effortName } from "../model-catalog";

export const settingLabels = {
  "agent.name": "Name", "runtime.model": "Primary", "runtime.model.context1M": "Primary context window", "runtime.effort": "Primary thinking", "runtime.fallbacks": "Fallbacks",
  "runtime.session.mode": "Mode", "runtime.session.idleTimeoutMs": "Idle timeout", "runtime.session.rollover": "Daily rollover", "runtime.session.rolloverTimezone": "Time zone",
  "runtime.session.rolloverNotice": "Rollover notice", "runtime.session.isolateProactive": "Proactive runs", "runtime.session.continuity.enabled": "Continuity", "runtime.session.continuity.packEnabled": "Context pack",
  "runtime.session.continuity.ledgerEnabled": "Ledger", "runtime.session.continuity.upkeep.enabled": "Upkeep", "runtime.session.continuity.upkeep.requireRequestCap": "Request cap", "runtime.session.continuity.upkeep.extractionModel": "Extraction model",
  "runtime.compaction.enabled": "Compaction", "runtime.compaction.effort": "Summary effort", "runtime.compaction.triggerRatio": "Start at", "runtime.compaction.maxInputTokens": "Input ceiling",
  "runtime.compaction.keepRecentTokens": "Keep recent", "runtime.compaction.summaryMaxTokens": "Summary size", "runtime.compaction.minSavingsTokens": "Minimum savings", "runtime.compaction.fixedOverheadEnabled": "Fixed overhead",
  "runtime.compaction.contextWindowOverride": "Context window", "runtime.compaction.failureCooldownMs": "After a failure", "runtime.retry.primaryAttempts": "Primary attempts",
  "runtime.retry.backoffMs": "Retry wait", "runtime.retry.maxBackoffMs": "Longest wait", "runtime.maxTurns": "Max turns", "concurrency.maxConcurrentRuns": "Runs at once", "concurrency.maxPendingRuns": "Admission limit",
} as const satisfies Record<FieldIdV1, string>;

export const editorGroups = [
  { id: "identity", title: "Identity", fields: ["agent.name"] },
  { id: "model-routes", title: "Model routes", fields: ["runtime.model", "runtime.effort", "runtime.model.context1M", "runtime.fallbacks"] },
  { id: "sessions", title: "Sessions", fields: ["runtime.session.mode", "runtime.session.idleTimeoutMs", "runtime.session.rollover", "runtime.session.rolloverTimezone", "runtime.session.rolloverNotice", "runtime.session.isolateProactive"],
    advanced: { id: "continuity", title: "Continuity", fields: ["runtime.session.continuity.enabled", "runtime.session.continuity.packEnabled", "runtime.session.continuity.ledgerEnabled", "runtime.session.continuity.upkeep.enabled", "runtime.session.continuity.upkeep.requireRequestCap", "runtime.session.continuity.upkeep.extractionModel"] } },
  { id: "compaction", title: "Compaction", fields: ["runtime.compaction.enabled", "runtime.compaction.effort", "runtime.compaction.triggerRatio", "runtime.compaction.maxInputTokens"],
    advanced: { id: "token-budgets", title: "Token budgets", fields: ["runtime.compaction.keepRecentTokens", "runtime.compaction.summaryMaxTokens", "runtime.compaction.minSavingsTokens", "runtime.compaction.fixedOverheadEnabled", "runtime.compaction.contextWindowOverride", "runtime.compaction.failureCooldownMs"] } },
  { id: "runtime-limits", title: "Runtime limits", fields: ["runtime.retry.primaryAttempts", "runtime.retry.backoffMs", "runtime.retry.maxBackoffMs", "runtime.maxTurns", "concurrency.maxConcurrentRuns", "concurrency.maxPendingRuns"] },
] as const satisfies readonly EditorGroup[];
export interface EditorGroup { readonly id: string; readonly title: string; readonly fields: readonly FieldIdV1[]; readonly advanced?: { readonly id: string; readonly title: string; readonly fields: readonly FieldIdV1[] } }
export const durations = { ms: 1, seconds: 1_000, minutes: 60_000, hours: 3_600_000 } as const;
export type DurationUnit = keyof typeof durations;
export function parseDuration(text: string, unit: DurationUnit): number | undefined {
  const match = /^(\d{0,15})(?:\.(\d{1,15}))?$/u.exec(text.trim());
  if (!match || (!match[1] && !match[2])) return undefined;
  const digits = match[2] ?? "";
  const divisor = 10n ** BigInt(digits.length);
  const numerator = BigInt(`${match[1] ?? ""}${digits}`) * BigInt(durations[unit]);
  const result = numerator / divisor;
  return numerator % divisor !== 0n || result > BigInt(Number.MAX_SAFE_INTEGER) ? undefined : Number(result);
}
export function exactDuration(ms: number, unit: DurationUnit): { readonly text: string; readonly unit: DurationUnit } {
  const divisor = BigInt(durations[unit]);
  let remainder = BigInt(ms) % divisor;
  let text = (BigInt(ms) / divisor).toString();
  if (remainder !== 0n) text += ".";
  for (let digits = 0; remainder !== 0n; digits++) {
    if (digits >= 15) return { text: String(ms), unit: "ms" };
    remainder *= 10n;
    text += String(remainder / divisor);
    remainder %= divisor;
  }
  return { text, unit };
}
export function naturalUnit(ms: number): DurationUnit { return ms === 0 ? "ms" : (["hours", "minutes", "seconds", "ms"] as const).find((unit) => ms % durations[unit] === 0) ?? "ms"; }
/** Move the decimal point without binary floating-point multiplication/division. */
export function percentText(ratio: number): string {
  const [whole, fraction = ""] = String(ratio).split(".");
  const shifted = `${whole}${fraction.padEnd(2, "0").slice(0, 2)}`.replace(/^0+(?=\d)/u, "");
  return shifted + (fraction.length > 2 ? `.${fraction.slice(2)}` : "");
}
export function parsePercent(input: string): number | undefined {
  const match = /^(\d{1,3})(?:\.(\d{1,18}))?$/u.exec(input.trim());
  if (!match) return undefined;
  const whole = match[1]!.padStart(3, "0");
  return Number(`${whole.slice(0, -2)}.${whole.slice(-2)}${match[2] ?? ""}`);
}
export const editorEffort = (effort: string) => effort === "none" ? "None" : effort === "auto" ? "Auto" : effortName(effort);
export function listenerLoopback(host: unknown): boolean {
  if (host === undefined || host === "" || typeof host === "string" && host.toLowerCase() === "localhost") return true;
  if (typeof host !== "string") return false;
  if (/^127(?:\.(?:0|[1-9]\d{0,2})){3}$/u.test(host) && host.split(".").slice(1).every((n) => Number(n) <= 255)) return true;
  const literal = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (!/^[a-f0-9:.]*:[a-f0-9:.]*$/iu.test(literal)) return false;
  try { const canonical = new URL(`http://[${literal}]`).hostname; return canonical === "[::1]" || /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/u.test(canonical); }
  catch { return false; }
}
export function durationDisplay(ms: number, short = false): string {
  const { text, unit } = exactDuration(ms, naturalUnit(ms));
  const name = short ? ({ milliseconds: "ms", seconds: "sec", minutes: "min", hours: "hr", days: "days" } as Record<string, string>)[unit] ?? unit
    : text === "1" && unit.endsWith("s") ? unit.slice(0, -1) : unit;
  return `${text} ${name}`;
}
export function settingDisplay(id: FieldIdV1, state: DraftValue | undefined, hint?: AgentSettingsHint): string {
  if (state?.state === "invalid") return state.text;
  if (state?.state === "unset") return hint?.defaultLabel ? `Default · ${hint.defaultLabel}` : "Default";
  const raw = value(state);
  if (raw === undefined) return "Not reported";
  if (id === "runtime.fallbacks") return `${rows(state).length} routes`;
  if (typeof raw === "boolean") return id === "runtime.model.context1M" ? raw ? "1M" : "Standard" : raw ? "On" : "Off";
  if (typeof raw === "number") {
    if (hint?.unit === "ms") { const { text, unit } = exactDuration(raw, naturalUnit(raw)); return `${text} ${unit}${raw === 0 && hint.zeroLabel ? ` · ${hint.zeroLabel}` : ""}`; }
    if (hint?.unit === "ratio") return `${percentText(raw)}%`;
    if (raw === 0 && hint?.zeroLabel) return `0 · ${hint.zeroLabel}`;
    return `${raw.toLocaleString()}${hint?.unit ? ` ${hint.unit}` : ""}`;
  }
  if (typeof raw !== "string") return "Not reported";
  if (id.toLowerCase().endsWith("effort")) return editorEffort(raw) + (raw === "none" ? " (explicit)" : "");
  if (raw === "per-message") return "Per message";
  if (raw === "continuous") return "Continuous";
  if (id === "runtime.session.rollover") return raw === "daily" ? "Daily" : "Off";
  return raw;
}
export const attemptText = (count: number) => `${count} ${count === 1 ? "attempt" : "attempts"}`;
export const isModelField = (id: FieldIdV1) => id === "runtime.model" || id === "runtime.session.continuity.upkeep.extractionModel";
export function issueText(issue: AgentSettingsIssue, hint?: AgentSettingsHint): string {
  if (issue.code === "invalid-value") {
    if (issue.field === "runtime.fallbacks" && issue.row !== undefined) return "Enter 1 to 10 attempts.";
    if (hint?.min !== undefined && hint.max !== undefined) {
      const min = issue.field === "runtime.maxTurns" ? 1 : hint.nonzeroMin ?? hint.min;
      if (issue.field === "runtime.maxTurns") return `Enter ${min} to ${hint.max}, or choose No limit.`;
      const durationBound = (ms: number) => { const { text, unit } = exactDuration(ms, naturalUnit(ms)); return `${text} ${unit}`; };
      const range = hint.unit === "ms" ? `${durationBound(min)} to ${durationBound(hint.max)}` : hint.unit === "ratio" ? `${percentText(min)}% to ${percentText(hint.max)}%`
        : `${min.toLocaleString()} to ${hint.max.toLocaleString()}${hint.unit ? ` ${hint.unit}` : ""}`;
      return `Enter ${range}${issue.field === "runtime.compaction.maxInputTokens" ? ", or choose No ceiling" : ""}.`;
    }
  }
  return ({
  "invalid-value": "Enter a value in the accepted range or format.", inapplicable: "This setting isn’t used with the other selected settings.", "unknown-row": "This row no longer matches the original config. Refresh and review again.",
  "too-many-routes": "The console edits up to 32 fallback routes.", "catalog-stale": "The model list is out of date. Restart the agent before changing the model.",
  "model-unavailable": "This model is not selectable in the agent’s catalog.", "model-ambiguous": "This reference matches more than one configured model. Choose an unambiguous model.", "duplicate-model": "This model is already used by another route.", "effort-unsupported": "Use an effort this model supports or choose Provider default.",
  "context-unsupported": "This model does not support a custom 1M context setting.", "candidate-invalid": "The complete configuration didn’t pass validation. Run mono-agent validate in the owner terminal.",
  "undo-unavailable": "The last console save is no longer eligible for Undo.", "plugin-declarations-changed": "The file’s plugin declarations differ. Restore the file from the owner terminal.",
  })[issue.code];
}
export const fieldValue = (raw: string | number | boolean | readonly import("@mono-agent/channel-operator/agent-settings").AgentSettingsRoute[]): AgentSettingsValue => ({ state: "value", value: raw });

export const canonicalRef = (ref: string) => ref.trim().replace(/^pi:/u, "").replace(/^codex:/u, "openai-codex:");
export function knownLoadedDifferent(field: AgentSettingsField) {
  const { id, saved, loaded } = field;
  if (saved.state !== "value" || loaded.state === "unknown") return false;
  if (id === "runtime.fallbacks" && loaded.state === "value") return saved.value.length !== loaded.value.length || saved.value.some((route, index) => {
    const running = loaded.value[index];
    return running === undefined || canonicalRef(route.canonical ?? route.model) !== canonicalRef(running.model)
      || (route.attempts ?? 1) !== (running.attempts ?? 1) || route.effort !== running.effort || (route.context1M !== undefined && route.context1M !== (running.context1M ?? false));
  });
  if (id === "runtime.maxTurns" && saved.value === 0 && loaded.state === "unset") return false;
  if ((id === "runtime.model" || id.endsWith("extractionModel")) && typeof saved.value === "string" && loaded.state === "value" && typeof loaded.value === "string") return canonicalRef(saved.value) !== canonicalRef(loaded.value);
  return value(saved) !== value(loaded);
}
