import { runPresetEffortLabel, runPresetId, runPresetWindowLabel, type RunPresetRow } from "../run-presets";
import type { ModelSelectorOption, ModelSelectorPresets } from "./ModelSelector";

/** Fictional catalog shared by visual stories and layout regressions. */
export const selectorEfforts = [
  { id: "", name: "Default · High" },
  { id: "minimal", name: "Minimal" },
  { id: "low", name: "Low" },
  { id: "medium", name: "Medium" },
  { id: "high", name: "High" },
  { id: "xhigh", name: "Extra high" },
  { id: "max", name: "Max" },
];
const providers = ["Atlas", "Grove", "Harbor", "Juniper", "Lumen", "Meadow", "Summit"];
export const selectorModels: readonly ModelSelectorOption[] = [
  { id: "", name: "Default · Atlas Standard", description: "Follow agent default · atlas:standard", efforts: selectorEfforts,
    supportsContext1M: true as const, standardContextWindow: 272_000 },
  ...providers.flatMap((label) => ["Standard", "Fast", "Pro", "Compact"].map((name) => ({
    id: `${label.toLowerCase()}:${name.toLowerCase()}`, name: `${label} ${name}`,
    description: `${label.toLowerCase()}:${name.toLowerCase()}`, provider: label.toLowerCase(), providerLabel: label,
    efforts: selectorEfforts, supportsContext1M: true as const, standardContextWindow: 272_000,
  }))),
];

export const smallSelectorModels: readonly ModelSelectorOption[] = selectorModels
  .filter((model) => model.provider === "atlas").slice(0, 3)
  .map((model) => ({ ...model, supportsContext1M: undefined, efforts: selectorEfforts.slice(2, 4) }));

const presetRow = (model: string, name: string, effort: string | null, context1M: boolean,
  options: { readonly problem?: string; readonly current?: boolean } = {}): RunPresetRow => {
  const preset = { model, effort, context1M };
  const detail = `${runPresetEffortLabel(effort)} · ${runPresetWindowLabel(context1M)}`;
  const current = options.current === true;
  const row = { id: runPresetId(preset), preset, name, detail, label: `${name} · ${detail}`, current, authored: current };
  return options.problem !== undefined ? { ...row, problem: options.problem } : { ...row, application: { model, effort, context1M } };
};

/**
 * The cap: eight fictional stars, one whose model went away and one current.
 * The current one matches the selector state the fixtures render with
 * (`selectorPresetState`), so the picker never shows a contradiction.
 */
export const selectorPresetState = { value: "atlas:standard", effort: "medium", context1M: true } as const;
export const selectorPresetRows: readonly RunPresetRow[] = [
  presetRow("atlas:standard", "Atlas Standard", "medium", true, { current: true }),
  presetRow("grove:fast", "Grove Fast", "low", false),
  presetRow("harbor:pro", "Harbor Pro", "xhigh", true),
  presetRow("juniper:compact", "Juniper Compact", null, false),
  presetRow("retired:legacy-model", "retired:legacy-model", "high", false, { problem: "Model no longer available" }),
  presetRow("lumen:standard", "Lumen Standard", "medium", false),
  presetRow("meadow:pro", "Meadow Pro", "max", true),
  presetRow("summit:fast", "Summit Fast", "minimal", false),
];

/**
 * Eight stars none of which names the selector state (`selectorPresetState`):
 * the current one is swapped for a distinct tuple, so Star current is honest.
 */
export const unstarredPresetRows: readonly RunPresetRow[] = [
  presetRow("atlas:pro", "Atlas Pro", "high", true),
  ...selectorPresetRows.slice(1),
];

/** Three stars with one degraded: the representative phone/desktop state. */
export const fewSelectorPresetRows: readonly RunPresetRow[] = [
  selectorPresetRows[0]!, selectorPresetRows[1]!, selectorPresetRows[4]!,
];

export const selectorPresets = (overrides: Partial<ModelSelectorPresets> = {}): ModelSelectorPresets => ({
  rows: selectorPresetRows, starred: true,
  onStarCurrent: async () => {}, onRemove: async () => {}, onApply: () => true,
  ...overrides,
});
