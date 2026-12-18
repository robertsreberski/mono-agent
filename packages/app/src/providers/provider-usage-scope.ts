import {
  PROVIDER_USAGE_IDS, PROVIDER_USAGE_SCHEMA,
  type ProviderUsage, type ProviderUsageId, type ProviderUsageOperator,
} from "@mono-agent/contracts";
import type { MonoAgentConfig } from "@mono-agent/config";
import type { MonoAgentAppConfigInput } from "../composition/app-config.js";
import type { ChannelDriver } from "../channels/types.js";
import { collectProviderActivation } from "./provider-auth-status.js";

/** Agent/config scope only: credential identity, backoff and flights belong to the shared service. */
export function createAgentProviderUsage(options: {
  readonly config: MonoAgentConfig;
  readonly drivers: readonly ChannelDriver[];
  readonly input: MonoAgentAppConfigInput;
  readonly service: ProviderUsageOperator & Required<Pick<ProviderUsageOperator, "snapshot" | "refresh">>;
  /** This agent's Antigravity CLI quota read; quota only, never history. */
  readonly antigravity?: { snapshot(): Promise<ProviderUsage | undefined>; refresh(): Promise<ProviderUsage | undefined> };
}): ProviderUsageOperator & Required<Pick<ProviderUsageOperator, "snapshot" | "refresh">> {
  // Active only while enabled subagents approve at least one Antigravity CLI model.
  const antigravityActive = options.antigravity !== undefined && options.config.subagents?.enabled === true
    && (options.config.subagents.models ?? []).some((model) => model.harness === "antigravity-cli");
  async function activeIds(provider?: ProviderUsageId) {
    // Reload channel references just like auth status. Never retain a mutable
    // allowlist in the path-shared service or across config generations.
    const { byProvider, configured } = await collectProviderActivation(options);
    // A custom endpoint shadowing a Pi id does not use that subscription.
    return PROVIDER_USAGE_IDS.filter((id) => (id === "antigravity" ? antigravityActive
      : byProvider.has(id) && configured.byId.get(id)?.type === undefined) && (provider === undefined || id === provider));
  }
  async function read(method: "snapshot" | "refresh", provider?: ProviderUsageId) {
    const ids = await activeIds(provider);
    const snapshots = await Promise.all(ids.map(async (id) => id === "antigravity"
      ? [await options.antigravity![method]()].filter((usage): usage is ProviderUsage => usage !== undefined)
      : (await options.service[method](id)).providers));
    return { schema: PROVIDER_USAGE_SCHEMA, providers: snapshots.flat() };
  }
  const historyIds = async (provider?: ProviderUsageId) => (await activeIds(provider)).filter((id) => id !== "antigravity");
  return {
    snapshot: (provider) => read("snapshot", provider),
    refresh: (provider) => read("refresh", provider),
    ...(options.service.history === undefined ? {} : {
      async history(query: Parameters<NonNullable<ProviderUsageOperator["history"]>>[0]) {
        const ids = await historyIds(query.provider);
        const snapshots = await Promise.all(ids.map(provider => options.service.history!({ ...query, provider })));
        const { provider: _provider, ...range } = query;
        return { schema: "mono-agent.provider-usage-history.v1" as const, ...range, retentionDays: 90 as const,
          storage: snapshots.some(s => s.storage === "unavailable") ? "unavailable" as const : "ready" as const,
          providers: snapshots.some(s => s.storage === "unavailable") ? [] : snapshots.flatMap(s => s.providers) };
      },
    }),
    ...(options.service.clearHistory === undefined ? {} : {
      async clearHistory(provider?: ProviderUsageId) {
        for (const id of await historyIds(provider)) await options.service.clearHistory!(id);
      },
    }),
  };
}
