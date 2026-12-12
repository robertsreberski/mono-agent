import { isProviderUsageId } from "@mono-agent/contracts/provider-usage";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { useConsoleStore } from "../console-store";
import { runningManualCompaction } from "../manual-compaction";
import type { ProviderUsageId, ThreadDetail } from "../types";
import { conversationConsoleUsage, type ConsoleContextProjection, type ConsoleUsage } from "../usage";
import { sameModel } from "./model-comparison";
import {
  buildSelectorModels,
  initialCatalogProviders,
  providerOfModel,
  type ModelSelectorOption,
} from "./model-catalog";

export interface ModelChangeNoticeInput {
  readonly selectedModel: string | null | undefined;
  readonly lastRequestedModel: string | null;
  readonly hasAssistantMessage: boolean;
}

export function modelChangeNotice({
  selectedModel,
  lastRequestedModel,
  hasAssistantMessage,
}: ModelChangeNoticeInput): { readonly kind: "pending_cold_turn" } | null {
  return hasAssistantMessage
    && lastRequestedModel !== null
    && !sameModel(selectedModel, lastRequestedModel)
    ? { kind: "pending_cold_turn" }
    : null;
}

export function modelChangeNoticeInput(
  detail: ThreadDetail | null,
  selectedModel: string | null | undefined,
): ModelChangeNoticeInput {
  let lastRequestedModel: string | null = null;
  if (detail !== null) {
    for (let index = detail.messages.length - 1; index >= 0; index -= 1) {
      const message = detail.messages[index];
      if (message?.role !== "assistant" || message.attribution === undefined) continue;
      lastRequestedModel = message.attribution.requested.model ?? null;
      break;
    }
  }
  return {
    selectedModel,
    lastRequestedModel,
    hasAssistantMessage: detail?.messages.some((message) => message.role === "assistant") ?? false,
  };
}

export function activeProviderUsageId(
  effectiveModel: string,
  context: ConsoleContextProjection | undefined,
): ProviderUsageId | null {
  const model = effectiveModel.trim() || context?.measuredModel || context?.usage?.model;
  if (model === undefined) return null;
  const provider = providerOfModel(model);
  return isProviderUsageId(provider) ? provider : null;
}

/**
 * The model and context derivations, owned by neither surface that shows them.
 * The desktop renders a popover in the chat header and the phone renders bottom
 * sheets from the conversation sheet; both need the same resolved model list and
 * the same context projection, and the phone's copy used to not exist at all.
 */
export function useRunControls() {
  const {
    model,
    effort,
    context1M,
    setContext1M,
    modelOptions,
    effortOptions,
    setModel,
    setEffort,
    selectedThread,
    selectedAgent,
    detail,
    effectiveModel,
    effectiveEffort,
    hasRunOverride,
    resetRunOverride,
    catalogByProvider,
    ensureProviderCatalog,
  } = useConsoleStore();
  // A blank selector displays the field's actual inheritance target. For a new
  // draft that can be the web-owned agent default; an explicit blank or an
  // existing thread resolves back to the agent's configured default.
  const agentDefaultModel = model === "" ? effectiveModel : selectedAgent?.defaultModel ?? "";
  const agentDefaultEffort = selectedThread === null && effort === ""
    ? selectedAgent?.runSettings.effective.effort ?? selectedAgent?.defaultEffort ?? ""
    : selectedAgent?.defaultEffort ?? "";

  const firstRenderProviders = useMemo(
    () => initialCatalogProviders(selectedAgent, effectiveModel, modelOptions),
    [effectiveModel, modelOptions, selectedAgent],
  );
  const initialCatalogScope = [
    selectedAgent?.sourceId ?? "",
    selectedAgent?.generation ?? "",
    effectiveModel,
    ...firstRenderProviders,
  ].join("\u0000");
  const requestedInitialCatalogScopeRef = useRef<string | null>(null);
  useEffect(() => {
    if (firstRenderProviders.length === 0) return;
    if (requestedInitialCatalogScopeRef.current === initialCatalogScope) return;
    requestedInitialCatalogScopeRef.current = initialCatalogScope;
    for (const provider of firstRenderProviders) void ensureProviderCatalog(provider);
  }, [ensureProviderCatalog, firstRenderProviders, initialCatalogScope]);

  const usage = useMemo<ConsoleUsage | null>(() => {
    // The selection that will apply to the next turn, compared with what the
    // latest measurement actually ran on -- never substituted for it.
    const projected = conversationConsoleUsage(detail, {
      selectedModel: effectiveModel,
      ...(typeof context1M === "boolean" ? { selectedContext1M: context1M } : {}),
    });
    if (projected !== null) return projected;
    if (selectedThread === null) return null;
    return {
      context: selectedThread.runState.status === "running"
        ? {
            status: "updating",
            reason: "The conversation is loading while the current turn updates context.",
          }
        : {
            status: "unavailable",
            reason: "Context measurements are loading for this conversation.",
          },
    };
  }, [context1M, detail, effectiveModel, selectedThread]);
  const providerUsageId = useMemo(
    () => activeProviderUsageId(effectiveModel, usage?.context),
    [effectiveModel, usage?.context],
  );

  const changeNoticeInput = useMemo(
    () => modelChangeNoticeInput(detail, effectiveModel),
    [detail, effectiveModel],
  );
  const changeNotice = selectedThread === null ? null : modelChangeNotice(changeNoticeInput);

  const selectorModels = useMemo<readonly ModelSelectorOption[]>(() => {
    const catalogModels = Object.fromEntries(
      Object.entries(catalogByProvider ?? {}).map(([provider, state]) => [provider, state.models]),
    );
    return buildSelectorModels({
      agent: selectedAgent === null
        ? null
        : { ...selectedAgent, ...(agentDefaultModel === "" ? {} : { defaultModel: agentDefaultModel }) },
      modelOptions,
      defaultEffort: agentDefaultEffort || selectedAgent?.defaultEffort || "",
      catalogByProvider: catalogModels,
      selectedModel: model,
    });
  }, [agentDefaultEffort, agentDefaultModel, catalogByProvider, model, modelOptions, selectedAgent]);

  const catalogStatusByProvider = useMemo(
    () => Object.fromEntries(
      Object.entries(catalogByProvider ?? {}).map(([provider, state]) => [provider, state.status]),
    ),
    [catalogByProvider],
  );

  // The selector calls these when it opens (preload the shortlist routes) and
  // when a provider chip is requested directly; the store fetches once per
  // (agent, provider) with an in-flight guard.
  const agentProviders = selectedAgent?.providers ?? [];
  const openCatalog = useCallback(() => {
    // Shortlist routes first so the default groups render immediately, then the
    // agent's declared providers -- a provider listed purely to widen selection
    // appears in neither `modelOptions` nor any group until it is fetched.
    const providers = new Set(modelOptions.map((reference) => providerOfModel(reference)));
    for (const provider of agentProviders) providers.add(provider.id);
    for (const provider of providers) void ensureProviderCatalog(provider);
  }, [agentProviders, ensureProviderCatalog, modelOptions]);

  const requestProvider = useCallback(
    (provider: string) => {
      void ensureProviderCatalog(provider);
    },
    [ensureProviderCatalog],
  );

  return {
    usage,
    threadId: selectedThread?.id,
    detail,
    running: selectedThread?.runState.status === "running",
    contextLoading: selectedThread !== null && detail === null,
    compactThreadId: selectedAgent?.supportsManualCompaction === true
      && selectedAgent.status !== "offline" && selectedThread?.canSend === true
      && selectedThread.trigger?.kind !== "cron" ? selectedThread.id : undefined,
    compactBlocked: selectedThread?.runState.status === "running",
    manualCompacting: runningManualCompaction(selectedThread),
    providerUsage: selectedAgent !== null && providerUsageId !== null
      ? { agent: selectedAgent, providerId: providerUsageId }
      : undefined,
    selectorModels,
    model,
    effort,
    context1M,
    setContext1M,
    effectiveModel,
    effectiveEffort,
    setModel,
    setEffort,
    agentDefaultModel,
    hasRunOverride,
    resetRunOverride,
    catalogStatusByProvider,
    openCatalog,
    requestProvider,
    agentProviders,
    changeNotice,
    showModelChangeHint: selectedThread !== null && changeNoticeInput.hasAssistantMessage,
    // A running turn owns its model; changing it mid-flight would describe a
    // request the agent never received.
    disabled: selectedThread?.runState.status === "running",
    hasSettings: modelOptions.length > 0 || effortOptions.length > 0,
  };
}
