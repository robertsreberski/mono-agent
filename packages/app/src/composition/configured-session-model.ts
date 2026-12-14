import type { MonoAgentConfig } from "@mono-agent/config";
import type { ConversationHarnessOptions, ConversationHistoryTurnInspection } from "@mono-agent/conversation";
import { nativePiModelIdentity } from "@mono-agent/turn/host";
import { modelReferenceKey, parseMonoRuntimeModelReference, runtimeOptionsForLocalProvider } from "@mono-agent/turn/host/config";
import type { RuntimeModelReference } from "@mono-agent/turn/host/types";
import type { StaticRuntimeOptions } from "./configured-agent-options.js";
import { runtimeUsesFallbackRouter } from "./runtime-routes.js";

/**
 * Durable route discriminator for a native turn's public model key:
 * `custom` binds the configured endpoint's native provider, `direct` the
 * public provider itself (built-in catalog or a pinned model).
 */
type SessionRouteSelection = "direct" | "custom";

function localEndpoint(selected: RuntimeModelReference, config: MonoAgentConfig) {
  // Endpoint identity only: an empty environment never resolves credentials.
  return runtimeOptionsForLocalProvider(selected, config.providers?.local, {}).customProvider;
}

function routeSelection(selected: RuntimeModelReference, options: { readonly customProvider?: unknown; readonly piResolvedModel?: unknown }): SessionRouteSelection {
  return nativePiModelIdentity(selected, options).provider === selected.provider ? "direct" : "custom";
}

/**
 * Selection from the effective options just before dispatch. The fallback
 * router replaces the endpoint block for every attempt from configuration, so
 * routed turns take it from there; a pinned Pi model is never replaced.
 */
export function sessionRuntimeSelection(config: MonoAgentConfig): NonNullable<ConversationHarnessOptions["runtimeSelectionForTurn"]> {
  const routed = runtimeUsesFallbackRouter(config.runtime);
  return ({ modelKey, runtimeOptions }) => {
    const selected = parseMonoRuntimeModelReference(modelKey);
    return routeSelection(selected, { customProvider: routed ? localEndpoint(selected, config) : runtimeOptions.customProvider,
      piResolvedModel: runtimeOptions.piResolvedModel });
  };
}

/**
 * Exact native identity for a pending turn. A bound selection is projected
 * from the fence-bound model key; records written before selections existed
 * use the static configuration that owned them. Unknown values fail closed.
 */
export function expectedSessionModel(request: ConversationHistoryTurnInspection, config: MonoAgentConfig,
  primary: RuntimeModelReference, defaults: StaticRuntimeOptions) {
  const selected = parseMonoRuntimeModelReference(request.modelKey);
  if (request.runtimeSelection === "custom") return nativePiModelIdentity(selected, { customProvider: { id: selected.provider } });
  if (request.runtimeSelection === "direct") return nativePiModelIdentity(selected, {});
  if (request.runtimeSelection !== undefined) throw new Error("Unknown durable runtime selection.");
  const customProvider = !runtimeUsesFallbackRouter(config.runtime) && request.modelKey === modelReferenceKey(primary)
    ? defaults.customProvider : localEndpoint(selected, config);
  return nativePiModelIdentity(selected, { customProvider, piResolvedModel: defaults.piResolvedModel });
}
