import { describe, expect, it } from "vitest";
import { sameRunPreset as serverSameRunPreset } from "../../../src/run-presets.js";
import { agent } from "../test/fixtures";
import type { CatalogModel } from "../types";
import { buildSelectorModels } from "./model-catalog";
import {
  currentRunPreset,
  projectRunPresets,
  runPresetMatches,
  runPresetTargetProblem,
  sameRunPreset,
  type RunPresetCatalog,
} from "./run-presets";

const oneM = "atlas:swift";
const plain = "atlas:steady";
const catalogOnly = "grove:catalog-model";
const now = 1_000_000;
const ttlMs = 60_000;
const owner = agent("atlas", {
  models: [oneM, plain],
  defaultModel: oneM,
  modelOptions: {
    [oneM]: { label: "Atlas Swift", supportsContext1M: true, context1M: true, reasoning: true, effortLevels: ["low", "high"] },
    [plain]: { label: "Atlas Steady", reasoning: true, effortLevels: ["low", "medium"] },
  },
  providers: [{ id: "atlas", label: "Atlas" }, { id: "grove", label: "Grove" }],
});
const groveModel: CatalogModel = { id: "catalog-model", name: "Grove Catalog", provider: "grove", providerLabel: "Grove", reasoning: true, effortLevels: ["low", "high"] };
const loaded = (models: readonly CatalogModel[], fetchedAt = now - 1_000): RunPresetCatalog => ({ grove: { status: "loaded", models, fetchedAt } });
const project = (runPresets: readonly { model: string; effort: string | null; context1M: boolean }[], options: {
  readonly catalog?: RunPresetCatalog; readonly authored?: Record<string, unknown>; readonly status?: "online" | "offline";
  readonly draft?: boolean; readonly effective?: { model: string; effort: string | null; context1M: boolean };
} = {}) => projectRunPresets({
  agent: { ...owner, runPresets, ...(options.status ? { status: options.status } : {}) },
  catalog: options.catalog ?? {}, authored: options.authored ?? {}, now, ttlMs, ...(options.draft ? { draft: true } : {}),
  ...(options.effective ? { effective: options.effective } : {}),
});

describe("starred run preset projection", () => {
  it("shares the server's exact-tuple identity", () => {
    expect(sameRunPreset).toBe(serverSameRunPreset);
  });

  it("hides stars on an older server and lists an empty supported list", () => {
    expect(projectRunPresets({ agent: owner, catalog: {}, authored: {}, now, ttlMs })).toBeUndefined();
    expect(project([])).toEqual([]);
  });

  it("applies a shortlist preset as one tuple and clears the window on a model without 1M", () => {
    const [swift, steady] = project([
      { model: oneM, effort: "high", context1M: false },
      { model: plain, effort: null, context1M: false },
    ])!;
    expect(swift).toMatchObject({ name: "Atlas Swift", detail: "High · Standard", label: "Atlas Swift · High · Standard",
      application: { model: oneM, effort: "high", context1M: false } });
    expect(swift?.problem).toBeUndefined();
    // Standard is the only mode there, so applying clears the override.
    expect(steady).toMatchObject({ detail: "Default effort · Standard", application: { model: plain, effort: null, context1M: null } });
  });

  it("requires a current exact catalog page for a catalog-only model, never the synthesized held row", () => {
    const preset = { model: catalogOnly, effort: "high", context1M: false };
    // The picker synthesizes a row for a held model; that is not advertisement.
    const held = buildSelectorModels({ agent: owner, modelOptions: owner.models!, defaultEffort: "", selectedModel: catalogOnly });
    expect(held.some((row) => row.id === catalogOnly)).toBe(true);
    expect(project([preset])![0]).toMatchObject({ problem: "Couldn't verify model" });
    // A held page still NAMES the star while it can't vouch for it, so a
    // search by display name keeps finding it mid-revalidation.
    expect(project([preset], { catalog: { grove: { status: "error", models: [groveModel] } } })![0])
      .toMatchObject({ problem: "Couldn't verify model", name: "Grove Catalog" });
    expect(project([preset], { catalog: { grove: { status: "loading", models: [groveModel] } } })![0])
      .toMatchObject({ problem: "Checking model…", name: "Grove Catalog" });
    expect(project([preset], { catalog: loaded([groveModel], now - ttlMs - 1) })![0])
      .toMatchObject({ problem: "Checking model…", name: "Grove Catalog" });
    expect(project([preset])![0]?.name).toBe(catalogOnly);
    expect(project([preset], { catalog: loaded([]) })![0]?.problem).toBe("Model no longer available");
    // A bare provider-local id is not an exact reference.
    expect(project([{ ...preset, model: "catalog-model" }], { catalog: loaded([groveModel]) })![0]?.problem).toBe("Couldn't verify model");
    expect(project([preset], { catalog: loaded([groveModel]) })![0]).toMatchObject({
      name: "Grove Catalog", application: { model: catalogOnly, effort: "high", context1M: null },
    });
  });

  it("keeps degraded rows visible with a reason", () => {
    const rows = project([
      { model: oneM, effort: "ultra", context1M: false },
      { model: plain, effort: "low", context1M: true },
      { model: "atlas:retired", effort: null, context1M: false },
    ], { catalog: { atlas: { status: "loaded", models: [], fetchedAt: now } } })!;
    expect(rows.map((row) => row.problem)).toEqual(["Effort no longer offered", "1M no longer available", "Model no longer available"]);
    expect(rows.every((row) => row.application === undefined)).toBe(true);
    expect(project([{ model: oneM, effort: null, context1M: true }], { status: "offline" })![0]?.problem).toBe("Agent offline");
  });

  it("marks a row authored only when the AUTHORED settings equal it", () => {
    const preset = { model: oneM, effort: "high", context1M: false };
    expect(project([preset], { authored: { model: oneM, effort: "high", context1M: false } })![0]?.authored).toBe(true);
    // Inherited window (null) does not match an explicit Standard star.
    expect(project([preset], { authored: { model: oneM, effort: "high" } })![0]?.authored).toBe(false);
    expect(project([preset], { authored: {} })![0]?.authored).toBe(false);
    expect(project([{ model: plain, effort: null, context1M: false }], { authored: { model: plain, effort: "" } })![0]?.authored).toBe(true);
  });

  it("marks current the one row equal to the EFFECTIVE tuple, inherited or authored", () => {
    const inherited = { model: oneM, effort: "high", context1M: false };
    const other = { model: oneM, effort: "high", context1M: true };
    // Nothing authored: the inherited tuple still identifies its star.
    const rows = project([other, inherited], { authored: {}, effective: inherited })!;
    expect(rows.map((row) => [row.current, row.authored])).toEqual([[false, false], [true, false]]);
    // An unresolved effective tuple marks nothing.
    expect(project([inherited], { authored: {} })![0]?.current).toBe(false);
    // Authored equality alone never marks a row the effective tuple differs from.
    expect(project([inherited], { authored: { model: oneM, effort: "high", context1M: false }, effective: other })![0])
      .toMatchObject({ current: false, authored: true });
  });

  it("never treats a draft's inherited effort as an authored null", () => {
    const preset = { model: plain, effort: null, context1M: false };
    // On a draft an absent effort inherits the web default; only "" is null.
    expect(project([preset], { draft: true, authored: { model: plain } })![0]?.authored).toBe(false);
    expect(project([preset], { draft: true, authored: { model: plain, effort: "" } })![0]?.authored).toBe(true);
    // On an existing conversation absence already means no effort override.
    expect(project([preset], { authored: { model: plain } })![0]?.authored).toBe(true);
  });

  it("knows the effective window only once the model's advertisement is in hand", () => {
    expect(runPresetTargetProblem(owner, {}, oneM)).toBeUndefined();
    expect(runPresetTargetProblem(owner, {}, catalogOnly)).toBe("Checking this model's details…");
    expect(runPresetTargetProblem(owner, { grove: { status: "loading", models: [] } }, catalogOnly)).toBe("Checking this model's details…");
    expect(runPresetTargetProblem(owner, loaded([groveModel]), catalogOnly)).toBeUndefined();
    expect(runPresetTargetProblem(owner, loaded([]), catalogOnly)).toBe("This model's details aren't available");
    expect(runPresetTargetProblem(owner, { grove: { status: "error", models: [] } }, catalogOnly)).toBe("This model's details aren't available");
  });

  it("searches by model name and id, effort and window", () => {
    const [swift, steady] = project([
      { model: oneM, effort: "high", context1M: true },
      { model: plain, effort: null, context1M: false },
    ])!;
    for (const query of ["swift", "atlas:sw", "high", "1m"]) expect(runPresetMatches(swift!, query)).toBe(true);
    expect(runPresetMatches(steady!, "1m")).toBe(false);
    expect(runPresetMatches(steady!, "standard")).toBe(true);
    expect(runPresetMatches(steady!, "default effort")).toBe(true);
  });

  it("stars the effective concrete model and resolved grade", () => {
    expect(currentRunPreset(oneM, "high", true)).toEqual({ model: oneM, effort: "high", context1M: true });
    expect(currentRunPreset(plain, "", undefined)).toEqual({ model: plain, effort: null, context1M: false });
    expect(currentRunPreset("", "high", true)).toBeUndefined();
  });
});
