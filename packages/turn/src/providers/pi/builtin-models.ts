import { type Api, type Model, type MutableModels } from "@earendil-works/pi-ai";
import { getBuiltinModel, getBuiltinModels, getBuiltinProviders, type BuiltinProvider } from "@earendil-works/pi-ai/providers/all";
import { getPiSupplementModel, missingPiSupplementModels } from "./supplement.js";

// Pi publishes catalog data for Google AI Ultra but does not register it in
// builtinProviders(). It needs an app-owned OAuth client. Do not advertise a
// built-in route that our runtime cannot authenticate or dispatch.
const unregisteredProvider = "google-ai-ultra";

export function listPiCatalogProviders(): string[] {
  return getBuiltinProviders().filter((id) => id !== unregisteredProvider);
}

// Keep SubQ Savant's existing implicit-only cache behavior. Pi 1.9's native
// Responses row otherwise sends our session id as prompt_cache_key (and can
// send 24h retention). Preserve the native route, auth and session headers.
function withModelCachePolicy(model: Model<Api>): Model<Api> {
  if (model.provider !== "opencode-go" || model.id !== "subq-savant-1.4-free" || model.api !== "openai-responses") return model;
  return { ...model, compat: { ...model.compat, promptCacheKeyMode: "disabled", supportsLongCacheRetention: false } };
}

export function getPiCatalogModel(provider: string, id: string): Model<Api> | undefined {
  if (provider === unregisteredProvider) return undefined;
  // Pi's literal overload is for static pairs; dynamic lookup may miss.
  // Temporary backfill rows apply only after the upstream lookup misses.
  const model = (getBuiltinModel as (provider: string, id: string) => Model<Api> | undefined)(provider, id)
    ?? getPiSupplementModel(provider, id);
  return model === undefined ? undefined : withModelCachePolicy(model);
}

export function listPiCatalogModels(provider: string): Model<Api>[] {
  if (provider === unregisteredProvider) return [];
  const native = getBuiltinModels(provider as BuiltinProvider);
  if (provider === "opencode-go") return native.map(withModelCachePolicy);
  // Keep Pi's order; append only temporary backfill rows Pi does not ship.
  const missing = missingPiSupplementModels(provider, native);
  return missing.length === 0 ? native : [...native, ...missing];
}

/** Apply the same cache policy to the built-in collection used for dispatch. */
export function applyPiCatalogCachePolicy(models: MutableModels): void {
  const provider = models.getProvider("opencode-go");
  if (provider === undefined) return;
  const chat = provider.getModels().map(withModelCachePolicy);
  const all = provider.getAllModels?.().map((model) => model.type === "chat" ? withModelCachePolicy(model) : model) ?? chat;
  models.setProvider({ ...provider, getModels: () => chat, getAllModels: () => all });
}
