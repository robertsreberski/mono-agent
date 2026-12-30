import { type Api, type Model, type MutableModels } from "@earendil-works/pi-ai";
import { getBuiltinModel, getBuiltinModels, getBuiltinProviders, type BuiltinProvider } from "@earendil-works/pi-ai/providers/all";

// Pi publishes catalog data for Google AI Ultra but does not register it in
// builtinProviders(). It needs an app-owned OAuth client. Do not advertise a
// built-in route that our runtime cannot authenticate or dispatch.
const unregisteredProvider = "google-ai-ultra";

export function listPiCatalogProviders(): string[] {
  return getBuiltinProviders().filter((id) => id !== unregisteredProvider);
}

// Keep OpenCode Go's SubQ Savant routes on implicit caching. Pi's native
// Responses rows otherwise send our session id as prompt_cache_key (and can
// send 24h retention). Preserve the native route, auth and session headers.
function withModelCachePolicy(model: Model<Api>): Model<Api> {
  if (model.provider !== "opencode-go" || model.api !== "openai-responses") return model;
  if (model.id !== "subq-savant-1.4" && model.id !== "subq-savant-1.5") return model;
  return { ...model, compat: { ...model.compat, promptCacheKeyMode: "disabled", supportsLongCacheRetention: false } };
}

export function getPiCatalogModel(provider: string, id: string): Model<Api> | undefined {
  if (provider === unregisteredProvider) return undefined;
  // Pi's literal overload is for static pairs; dynamic lookup may miss.
  const model = (getBuiltinModel as (provider: string, id: string) => Model<Api> | undefined)(provider, id);
  return model === undefined ? undefined : withModelCachePolicy(model);
}

export function listPiCatalogModels(provider: string): Model<Api>[] {
  if (provider === unregisteredProvider) return [];
  const native = getBuiltinModels(provider as BuiltinProvider);
  return provider === "opencode-go" ? native.map(withModelCachePolicy) : native;
}

/** Apply the same cache policy to the built-in collection used for dispatch. */
export function applyPiCatalogCachePolicy(models: MutableModels): void {
  const provider = models.getProvider("opencode-go");
  if (provider === undefined) return;
  const chat = provider.getModels().map(withModelCachePolicy);
  const all = provider.getAllModels?.().map((model) => model.type === "chat" ? withModelCachePolicy(model) : model) ?? chat;
  models.setProvider({ ...provider, getModels: () => chat, getAllModels: () => all });
}
