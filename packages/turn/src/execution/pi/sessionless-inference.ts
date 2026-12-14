import { nativePiModelIdentity, resolvePiRuntimeModel } from "../../providers/pi/models.js";
import type { RuntimeRunOptions } from "../../host/runtime-contracts.js";

/** Only inference inputs, never tools, session state, or request authority. */
export function inferenceOptions(options: Readonly<Record<string, unknown>> = {}): Record<string, unknown> {
  return Object.fromEntries(["resolvePiApiKey", "resolveCustomPricing", "piResolvedModels", "piResolvedModel",
    "customProvider", "customModel", "modelCapabilities", "isPrivateProvider", "context1MModels", "providerCheckAuthContext"]
    .filter(key => options[key] !== undefined).map(key => [key, options[key]]));
}

export function resolveInferenceRuntime(options: RuntimeRunOptions) {
  const resolved = (options.piResolvedModels as any)?.getModel(options.model.provider, options.model.model);
  const pinned = options.piResolvedModel as any;
  const runtime = resolved ? { model: resolved, apiKeys: new Map() }
    : pinned?.id === options.model.model && pinned?.provider === options.model.provider ? { model: pinned, apiKeys: new Map() }
    : resolvePiRuntimeModel(options.model, options);
  const model = runtime.model;
  const expected = nativePiModelIdentity(options.model,
    !resolved && runtime.apiKeys.has(model.provider) ? { customProvider: options.customProvider } : {},
    (options.toolContext as { runtimeBrand?: { providerModelPrefix: string } } | undefined)?.runtimeBrand);
  if (model.id !== expected.id || model.provider !== expected.provider) throw new Error("model_identity");
  return runtime;
}
