import { AsyncLocalStorage } from "node:async_hooks";
import type { MonoAgentConfig } from "@mono-agent/config";
import type { ConversationHarness, ConversationHistoryTurnInspection } from "@mono-agent/conversation";
import { nativePiModelIdentity } from "@mono-agent/turn/host";
import { modelReferenceKey, parseMonoRuntimeModelReference, runtimeOptionsForLocalProvider } from "@mono-agent/turn/host/config";
import type { RuntimeModelReference } from "@mono-agent/turn/host/types";
import type { StaticRuntimeOptions } from "./configured-agent-options.js";
import type { RuntimeOptionsExtension } from "./runtime-option-extensions.js";
import { runtimeUsesFallbackRouter } from "./runtime-routes.js";

// A request extension may pin a Pi model (bypassing custom construction) or
// explicitly replace/clear an endpoint. Keep only the selection, never keys,
// through settlement. Extension cleanup itself runs before canonical commit.
const live = new AsyncLocalStorage<{ selection?: {
  turnId: string; pinned: boolean; providerId: string | null | undefined;
} }>();

export function withSessionModelScope(owned: ConversationHarness): ConversationHarness {
  return { ...owned,
    run: request => live.run({}, () => owned.run(request)),
    ...(owned.submit === undefined ? {} : { submit: request => live.run({}, () => owned.submit!(request)) }),
  };
}

export function captureSessionModel(next: RuntimeOptionsExtension): RuntimeOptionsExtension {
  return async input => {
    const result = await next(input);
    const scope = live.getStore();
    if (scope) {
      const endpoint = result.runtimeOptions?.customProvider;
      scope.selection = { turnId: input.runId, pinned: Boolean(result.runtimeOptions?.piResolvedModel),
        providerId: endpoint === undefined ? undefined : endpoint && typeof endpoint === "object" && "id" in endpoint
          && typeof endpoint.id === "string" ? endpoint.id : null };
    }
    return result;
  };
}

export function expectedSessionModel(request: ConversationHistoryTurnInspection, config: MonoAgentConfig,
  primary: RuntimeModelReference, defaults: StaticRuntimeOptions) {
  const selected = parseMonoRuntimeModelReference(request.modelKey);
  const scope = live.getStore()?.selection;
  const current = scope?.turnId === request.descriptor.turnId ? scope : undefined;
  // Only the first primary attempt owns durable state. The router replaces
  // the endpoint block, and after restart the fence (not today's default)
  // selects it. Never replay a request extension or resolve credentials.
  const routed = runtimeUsesFallbackRouter(config.runtime);
  const customProvider = !routed && current?.providerId !== undefined ? { id: current.providerId }
    : !routed && request.modelKey === modelReferenceKey(primary) ? defaults.customProvider
    : runtimeOptionsForLocalProvider(selected, config.providers?.local, {}).customProvider;
  return nativePiModelIdentity(selected, { customProvider, piResolvedModel: current?.pinned || defaults.piResolvedModel });
}
