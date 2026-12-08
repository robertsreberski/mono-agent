import { type Api, type Model, type MutableModels } from "@earendil-works/pi-ai";
import { getBuiltinModel, getBuiltinModels, type BuiltinProvider } from "@earendil-works/pi-ai/providers/all";
import { OPENCODE_GO_PROVIDER, OPENCODE_GO_SUPPLEMENT } from "./supplement.js";

// Pi's literal overload is for statically known pairs. Dynamic references
// are checked by Pi's lookup and return undefined when there is no chat row.
export const getNativePiModel = getBuiltinModel as (provider: string, id: string) => Model<Api> | undefined;

/** Internal chat catalog lookup; local rows never override a Pi entry. */
export function getPiCatalogModel(provider: string, id: string): Model<Api> | undefined {
  return getNativePiModel(provider, id)
    ?? (provider === OPENCODE_GO_PROVIDER ? OPENCODE_GO_SUPPLEMENT.find((row) => row.id === id) : undefined);
}

function missingOpenCodeGoModels(native: readonly Model<Api>[]): Model<Api>[] {
  return OPENCODE_GO_SUPPLEMENT.filter((row) =>
    !native.some((model) => model.provider === row.provider && model.id === row.id));
}

/** Keep Pi's order and chat-only scope, appending only missing Go rows. */
export function listPiCatalogModels(provider: string): Model<Api>[] {
  const native = getBuiltinModels(provider as BuiltinProvider);
  return provider === OPENCODE_GO_PROVIDER ? [...native, ...missingOpenCodeGoModels(native)] : native;
}

/** Use the existing Pi provider to dispatch; preserve auth, APIs and classifiers. */
export function registerPiSupplementModels(models: MutableModels): void {
  const provider = models.getProvider(OPENCODE_GO_PROVIDER);
  if (!provider) return;
  const native = provider.getModels();
  const missing = structuredClone(missingOpenCodeGoModels(native));
  if (missing.length === 0) return;
  const chat = [...native, ...missing];
  const all = [...(provider.getAllModels?.() ?? native), ...missing];
  models.setProvider({ ...provider, getModels: () => chat, getAllModels: () => all });
}
