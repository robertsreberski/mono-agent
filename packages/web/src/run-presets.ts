/**
 * Starred run presets: one agent's `{ model, effort, context1M }` tuples.
 *
 * Shared by the store (decoding what it reads back from `settings`), the HTTP
 * parser (deciding what a request may carry) and the browser (comparing a
 * conversation's selection with a star). It is imported relatively by
 * `webapp/src`, the way `effort-ladder.ts` is, so it must stay dependency-free.
 */
import type { WebRunPreset } from "./contracts.js";

/** Stars per agent. A ninth distinct tuple is refused, never evicting one. */
export const WEB_MAX_RUN_PRESETS = 8;
/** The same bound thread and run-default overrides already use. */
export const WEB_MAX_RUN_PRESET_FIELD_CHARACTERS = 120;

const PRESET_KEYS = ["context1M", "effort", "model"] as const;

const boundedToken = (value: unknown): value is string =>
  typeof value === "string"
  && value.length > 0
  && value.length <= WEB_MAX_RUN_PRESET_FIELD_CHARACTERS
  && value.trim() === value;

/**
 * Why `value` is not a preset, or `undefined` when it is one. Exact keys, a
 * nonblank unpadded model, an effort that is either `null` ("no explicit
 * grade") or such a string, and a literal boolean window choice.
 */
export function runPresetProblem(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "preset must be an object.";
  const keys = Object.keys(value).sort();
  if (keys.length !== PRESET_KEYS.length || keys.some((key, index) => key !== PRESET_KEYS[index])) {
    return "preset must have exactly model, effort and context1M.";
  }
  const record = value as Record<string, unknown>;
  if (!boundedToken(record.model)) {
    return `preset.model must be a non-empty, unpadded string of at most ${WEB_MAX_RUN_PRESET_FIELD_CHARACTERS} characters.`;
  }
  if (record.effort !== null && !boundedToken(record.effort)) {
    return `preset.effort must be null or a non-empty, unpadded string of at most ${WEB_MAX_RUN_PRESET_FIELD_CHARACTERS} characters.`;
  }
  if (typeof record.context1M !== "boolean") return "preset.context1M must be boolean.";
  return undefined;
}

/** Exact tuple identity. There are no ids, names or timestamps. */
export function sameRunPreset(a: WebRunPreset, b: WebRunPreset): boolean {
  return a.model === b.model && a.effort === b.effort && a.context1M === b.context1M;
}

/**
 * Defensive decode of the stored list. Anything malformed is dropped rather
 * than trusted, duplicates collapse to their first occurrence and the cap is
 * re-applied, so a hand-edited or corrupt value can never widen the contract.
 */
export function decodeRunPresets(json: string | null | undefined): WebRunPreset[] {
  if (json === null || json === undefined) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const presets: WebRunPreset[] = [];
  for (const entry of parsed) {
    if (presets.length >= WEB_MAX_RUN_PRESETS) break;
    if (runPresetProblem(entry) !== undefined) continue;
    const { model, effort, context1M } = entry as WebRunPreset;
    const preset = { model, effort, context1M };
    if (!presets.some((existing) => sameRunPreset(existing, preset))) presets.push(preset);
  }
  return presets;
}
