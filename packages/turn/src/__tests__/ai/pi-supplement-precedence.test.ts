import { expect, it, vi } from "vitest";

vi.mock("@earendil-works/pi-ai/providers/all", async (original) => {
  const upstream = await original<typeof import("@earendil-works/pi-ai/providers/all")>();
  const provider = "opencode-go";
  const native = {
    ...upstream.getBuiltinModel(provider, "minimax-m3.1-flash"),
    id: "minimax-m4", name: "Fictional upstream row", contextWindow: 900_000,
    cost: { input: 99, output: 199, cacheRead: 9, cacheWrite: 19 },
  };
  return {
    ...upstream,
    getBuiltinModel: (p: string, id: string) => p === provider && id === native.id ? native : upstream.getBuiltinModel(p as never, id),
    getBuiltinModels: (p: string) => [...upstream.getBuiltinModels(p as never), ...(p === provider ? [native] : [])],
  };
});

import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { getNativePiModel, registerPiSupplementModels } from "../../providers/pi/builtin-models.js";
import { getPiBuiltinModel, listPiBuiltinModels } from "../../providers/pi/catalog.js";
import { resolvePiRuntimeModel } from "../../providers/pi/models.js";
import { estimateCost } from "../../telemetry/cost.js";

const provider = "opencode-go";
const id = "minimax-m4";

it("keeps a future native row in lookup, listing, runtime resolution and telemetry", () => {
  const native = getNativePiModel(provider, id);
  expect(native?.name).toBe("Fictional upstream row");
  expect(getPiBuiltinModel(provider, id)).toEqual(native);
  expect(listPiBuiltinModels(provider).filter((row) => row.id === id)).toEqual([native]);
  expect(resolvePiRuntimeModel({ provider, model: id }, {}).model).toEqual(native);
  expect(estimateCost({ model: `${provider}:${id}`, inputTokens: 1_000_000 })).toBe(99);
});

it("keeps the run collection's upstream row and classifiers while adding the other missing row", () => {
  const models = builtinModels();
  const entry = models.getProvider(provider)!;
  const native = getNativePiModel(provider, id)!;
  const classifiers = models.getModelsOfType("classifier", provider);
  expect(classifiers.length).toBeGreaterThan(0);
  models.setProvider({
    ...entry,
    getModels: () => [...entry.getModels(), native],
    getAllModels: () => [...entry.getAllModels!(), native],
  });
  registerPiSupplementModels(models);
  expect(models.getModel(provider, id)).toEqual(native);
  expect(models.getModelOfType("chat", provider, id)).toEqual(native);
  expect(models.getModels(provider).filter((row) => row.id === id)).toEqual([native]);
  expect(models.getModelsOfType("classifier", provider)).toEqual(classifiers);
  expect(models.getModel(provider, "subq-savant-1.4-free")).toMatchObject({ api: "openai-responses" });
});
