import { sameRunPreset, WEB_MAX_RUN_PRESETS } from "../../../src/run-presets.js";
import type { AgentSummary, CatalogModel, RunPreset } from "../types";
import {
  catalogModelReference,
  effortLevelsForAgentModel,
  effortName,
  providerOfModel,
} from "./model-catalog";

/**
 * Starred run presets, projected once for both the model picker and `/model`.
 *
 * Pure: everything is a function of its arguments. A preset is only a saved
 * tuple; whether it can run NOW is decided here against what this tab can
 * prove the agent advertises -- the configured shortlist or a loaded provider
 * catalog page, by exact reference. The picker's synthesized "held model" row
 * and fuzzy matches are deliberately not evidence.
 */

export { sameRunPreset, WEB_MAX_RUN_PRESETS };

/** One provider's lazily fetched catalog, as the store keeps it. */
export type RunPresetCatalog = Readonly<Record<string, {
  readonly models: readonly CatalogModel[];
  readonly status: "loading" | "loaded" | "error";
  readonly fetchedAt?: number;
}>>;

/** The conversation's AUTHORED run fields (absent means inherited). */
export interface RunPresetAuthored {
  readonly model?: string;
  readonly effort?: string;
  readonly context1M?: boolean | null;
}

/**
 * What applying a preset writes as one change. `context1M: null` clears the
 * window choice on a model without 1M support, where Standard is the only mode.
 */
export interface RunPresetApplication {
  readonly model: string;
  readonly effort: string | null;
  readonly context1M: boolean | null;
}

export interface RunPresetRow {
  /** Stable, distinct from any model id. */
  readonly id: string;
  readonly preset: RunPreset;
  readonly name: string;
  readonly detail: string;
  readonly label: string;
  /**
   * The conversation's EFFECTIVE settings equal this tuple, inherited or not:
   * the row is marked current. The same match hides Star current, so the
   * header never disappears without a marked row to remove the star from.
   */
  readonly current: boolean;
  /**
   * The conversation's AUTHORED settings already equal this tuple, so applying
   * it would change nothing. A row matching only inherited values is current
   * but not authored: applying it still writes the fields explicitly.
   */
  readonly authored: boolean;
  /** Why it cannot be applied now; absent when `application` is present. */
  readonly problem?: string;
  readonly application?: RunPresetApplication;
}

export const runPresetId = (preset: RunPreset): string =>
  `preset:${JSON.stringify([preset.model, preset.effort, preset.context1M])}`;

export const runPresetEffortLabel = (effort: string | null): string =>
  effort === null ? "Default effort" : effortName(effort);

export const runPresetWindowLabel = (context1M: boolean): string => context1M ? "1M" : "Standard";

type Advertisement =
  | { readonly status: "advertised"; readonly catalogModel?: CatalogModel }
  | { readonly status: "missing" | "checking" | "unverifiable" };

function advertisement(
  agent: AgentSummary,
  catalog: RunPresetCatalog,
  model: string,
  now: number,
  ttlMs: number,
): Advertisement {
  let catalogModel: CatalogModel | undefined;
  for (const state of Object.values(catalog)) {
    if (state.status !== "loaded" && state.status !== "loading") continue;
    catalogModel ??= state.models.find((entry) => catalogModelReference(entry) === model);
  }
  const shortlisted = agent.models === undefined ? model === agent.defaultModel : agent.models.includes(model);
  if (shortlisted) return { status: "advertised", ...(catalogModel === undefined ? {} : { catalogModel }) };
  // A catalog-only model needs a current page. Rows kept from an earlier
  // fetch while the provider revalidates prove nothing about now.
  const fresh = (fetchedAt: number | undefined) => fetchedAt !== undefined && now - fetchedAt < ttlMs;
  for (const state of Object.values(catalog)) {
    if (state.status !== "loaded" || !fresh(state.fetchedAt)) continue;
    const exact = state.models.find((entry) => catalogModelReference(entry) === model);
    if (exact !== undefined) return { status: "advertised", catalogModel: exact };
  }
  const state = catalog[providerOfModel(model)];
  if (state?.status === "loaded" && fresh(state.fetchedAt)) return { status: "missing" };
  if (state?.status === "loading" || (state?.status === "loaded" && !fresh(state.fetchedAt))) return { status: "checking" };
  return { status: "unverifiable" };
}

/** The display name any held page row (fresh, stale, loading or failed) gives the model. */
function heldCatalogName(catalog: RunPresetCatalog, model: string): string | undefined {
  for (const state of Object.values(catalog)) {
    const name = state.models.find((entry) => catalogModelReference(entry) === model)?.name.trim();
    if (name) return name;
  }
  return undefined;
}

export interface ProjectRunPresetsInput {
  readonly agent: AgentSummary | null;
  readonly catalog: RunPresetCatalog;
  readonly authored: RunPresetAuthored;
  /**
   * A conversation not created yet. Its ABSENT fields inherit the agent's
   * web defaults, so only an authored value can match a star; on an existing
   * conversation absence already means "no override".
   */
  readonly draft?: boolean;
  /**
   * The conversation's effective tuple (`currentRunPreset`), only once it is
   * resolved (`runPresetTargetProblem` found nothing). Marks the equal row current.
   */
  readonly effective?: RunPreset;
  readonly now: number;
  readonly ttlMs: number;
}

/**
 * Every starred preset with its live verdict, in star order. `undefined` when
 * the server predates presets (the field is absent): hide stars entirely.
 */
export function projectRunPresets({ agent, catalog, authored, draft = false, effective, now, ttlMs }: ProjectRunPresetsInput): readonly RunPresetRow[] | undefined {
  if (agent === null || agent.runPresets === undefined) return undefined;
  return agent.runPresets.map((preset) => {
    const found = advertisement(agent, catalog, preset.model, now, ttlMs);
    const catalogModel = found.status === "advertised" ? found.catalogModel : undefined;
    // The name only labels the row, so a page held while it is checked again
    // (or after that check failed) still names it. Falling back to the id
    // dropped the star out of a `/model <name>` search mid-revalidation,
    // leaving its plain model row as what Enter would pick.
    const name = agent.modelOptions?.[preset.model]?.label?.trim() || catalogModel?.name
      || heldCatalogName(catalog, preset.model) || preset.model;
    const detail = `${runPresetEffortLabel(preset.effort)} · ${runPresetWindowLabel(preset.context1M)}`;
    const supports1M = (agent.modelOptions?.[preset.model] ?? catalogModel)?.supportsContext1M === true;
    const authoredContext = authored.context1M ?? null;
    const current = effective !== undefined && sameRunPreset(preset, effective);
    const authoredMatch = authored.model === preset.model
      && (!draft || authored.effort !== undefined)
      && (authored.effort || null) === preset.effort
      && (supports1M ? authoredContext === preset.context1M : authoredContext === null && !preset.context1M);
    let problem: string | undefined;
    if (agent.status === "offline") problem = "Agent offline";
    else if (found.status === "missing") problem = "Model no longer available";
    else if (found.status === "checking") problem = "Checking model…";
    else if (found.status === "unverifiable") problem = "Couldn't verify model";
    else if (preset.effort !== null && !effortLevelsForAgentModel(agent, preset.model, catalogModel).includes(preset.effort)) {
      problem = "Effort no longer offered";
    } else if (preset.context1M && !supports1M) problem = "1M no longer available";
    const row = { id: runPresetId(preset), preset, name, detail, label: `${name} · ${detail}`, current, authored: authoredMatch };
    return problem !== undefined ? { ...row, problem } : {
      ...row,
      application: { model: preset.model, effort: preset.effort, context1M: supports1M ? preset.context1M : null },
    };
  });
}

const fold = (value: string) => value.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();

/** Search covers the model name and id, the effort and the window. */
export function runPresetMatches(row: RunPresetRow, query: string): boolean {
  const search = fold(query.trim());
  if (search.length === 0) return true;
  return [row.name, row.preset.model, row.detail, row.preset.effort ?? ""]
    .some((field) => fold(field).includes(search));
}

/**
 * The conversation's effective settings as a star: the concrete model and the
 * resolved grade even when inherited, and the effective window choice.
 */
export function currentRunPreset(
  effectiveModel: string,
  effectiveEffort: string,
  context1M: boolean | null | undefined,
): RunPreset | undefined {
  if (effectiveModel === "") return undefined;
  return { model: effectiveModel, effort: effectiveEffort === "" ? null : effectiveEffort, context1M: context1M === true };
}

/**
 * Why the conversation's effective settings can't be starred yet. A star
 * records the window too, and with no advertisement for the effective model
 * this tab cannot tell a 1M selection from Standard: a cold catalog is not
 * evidence the model is Standard-only.
 */
export function runPresetTargetProblem(
  agent: AgentSummary,
  catalog: RunPresetCatalog,
  model: string,
): string | undefined {
  if (agent.modelOptions?.[model] !== undefined) return undefined;
  for (const state of Object.values(catalog)) {
    if (state.models.some((entry) => catalogModelReference(entry) === model)) return undefined;
  }
  // An agent that predates per-model metadata has nothing more to tell.
  if (agent.modelOptions === undefined && (agent.models ?? []).includes(model)) return undefined;
  const state = catalog[providerOfModel(model)];
  return state === undefined || state.status === "loading"
    ? "Checking this model's details…"
    : "This model's details aren't available";
}
