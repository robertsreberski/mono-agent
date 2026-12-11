import { expect, it, vi } from "vitest";

// Simulate a future Pi release that ships `openai:gpt-6.3-astra` natively with
// different (fictional) data: the upstream row must win everywhere.
vi.mock("@earendil-works/pi-ai/providers/all", async (original) => {
  const upstream = await original<typeof import("@earendil-works/pi-ai/providers/all")>();
  const native = {
    ...upstream.getBuiltinModel("openai", "gpt-6.1-sol"),
    id: "gpt-6.3-astra", name: "Fictional upstream row", contextWindow: 900_000,
    cost: { input: 99, output: 199, cacheRead: 9, cacheWrite: 19 },
  };
  return {
    ...upstream,
    getBuiltinModel: (provider: string, id: string) => provider === "openai" && id === native.id ? native : upstream.getBuiltinModel(provider as never, id),
    getBuiltinModels: (provider: string) => [...upstream.getBuiltinModels(provider as never), ...(provider === "openai" ? [native] : [])],
  };
});

import { builtinModels, getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
import { getPiBuiltinModel, listPiBuiltinModels } from "../../providers/pi/catalog.js";
import { registerPiSupplementModels } from "../../providers/pi/supplement.js";
import { resolvePiRuntimeModel } from "../../providers/pi/models.js";
import { supportsPiContext1M } from "../../providers/pi/context-1m.js";
import { estimateCost } from "../../telemetry/cost.js";

const id = "gpt-6.3-astra";

it("lets a future upstream row win in lookup, listing, runtime resolution, context and pricing", () => {
  const native = (getBuiltinModel as (provider: string, id: string) => unknown)("openai", id);
  expect(getPiBuiltinModel("openai", id)).toEqual(native);
  expect(getPiBuiltinModel("openai", id)).toMatchObject({ name: "Fictional upstream row", contextWindow: 900_000 });
  expect(listPiBuiltinModels("openai").filter((row) => row.id === id)).toEqual([native]);
  expect(resolvePiRuntimeModel({ provider: "openai", model: id }, {}).model).toEqual(native);
  expect(estimateCost({ model: `openai:${id}`, inputTokens: 1_000_000 })).toBe(99);
  expect(supportsPiContext1M(`openai:${id}`)).toBe(false);
  // The provider Pi has not caught up on keeps the backfill.
  expect(getPiBuiltinModel("openai-codex", id)).toMatchObject({ name: "GPT-6.3 Astra", contextWindow: 272_000 });
});

it("keeps the run collection's upstream row while adding the other provider's missing row", () => {
  const models = builtinModels();
  const entry = models.getProvider("openai")!;
  const native = getPiBuiltinModel("openai", id)!;
  const classifiers = models.getModelsOfType("classifier", "openai");
  models.setProvider({
    ...entry,
    getModels: () => [...entry.getModels(), native as never],
    getAllModels: () => [...entry.getAllModels!(), native as never],
  });
  registerPiSupplementModels(models);
  expect(models.getModel("openai", id)).toEqual(native);
  expect(models.getModelOfType("chat", "openai", id)).toEqual(native);
  expect(models.getModels("openai").filter((row) => row.id === id)).toEqual([native]);
  expect(models.getModelsOfType("classifier", "openai")).toEqual(classifiers);
  expect(models.getModel("openai-codex", id)).toMatchObject({ name: "GPT-6.3 Astra", api: "openai-codex-responses" });
});
