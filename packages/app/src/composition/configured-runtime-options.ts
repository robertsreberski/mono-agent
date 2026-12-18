export const DEFAULT_PI_REQUEST_RETRY_BUDGET_MS = 120_000;
export const DEFAULT_HELPER_RETRY_BUDGET_MS = 120_000;
import type { MonoAgentConfig } from "@mono-agent/config";
import { createPiOAuthApiKeyResolver } from "@mono-agent/turn";
import { createMonoRuntime } from "@mono-agent/turn/host";
import { createSrtSandboxEngine } from "@mono-agent/turn/host/sandbox";
import type { SandboxEngine } from "@mono-agent/turn/host/types";

import { computerUseToolExposure } from "../host/computer-use.js";
import { createHostWebRequestCoordinator } from "../host/web-request-coordinator.js";
import { webFetchBrowserCommandResolver } from "../request-tools/browser-command.js";
import type { StaticRuntimeOptions } from "./configured-agent-options.js";

export function configuredSandboxEngine(
  explicit: SandboxEngine | undefined,
): SandboxEngine {
  return explicit ?? createSrtSandboxEngine();
}

export function runtimeHostOptionsForConfig(config: MonoAgentConfig): NonNullable<Parameters<typeof createMonoRuntime>[0]> {
  return {
    workspace: config.runtime.workspace,
    ...(config.tools.filesystem === undefined
      ? {}
      : {
          additionalReadRoots: config.tools.filesystem.readableRoots,
          additionalWriteRoots: config.tools.filesystem.writableRoots,
        }),
    qaOutputDir: config.artifacts.dir,
    ...(config.providers?.piAuthPath === undefined
      ? {}
      : { resolvePiApiKey: createPiOAuthApiKeyResolver({ path: config.providers.piAuthPath }) }),
  };
}

export function mergeStaticRuntimeOptions(
  ...optionsList: readonly (StaticRuntimeOptions | undefined)[]
): StaticRuntimeOptions {
  const merged: Record<string, unknown> = {};
  for (const options of optionsList) {
    if (options === undefined) {
      continue;
    }
    for (const [key, value] of Object.entries(options)) {
      if (value === undefined) {
        continue;
      }
      if (key === "allowedTools" || key === "disallowedTools") {
        merged[key] = mergeStringLists(merged[key], value);
        continue;
      }
      if (key === "mcpServers" || key === "toolExposure" || key === "hostCapabilities") {
        merged[key] = {
          ...(isRecord(merged[key]) ? merged[key] : {}),
          ...(isRecord(value) ? value : {}),
        };
        continue;
      }
      merged[key] = value;
    }
  }
  return merged;
}

function mergeStringLists(current: unknown, next: unknown): readonly string[] {
  const out: string[] = [];
  for (const value of [...stringList(current), ...stringList(next)]) {
    if (!out.includes(value)) {
      out.push(value);
    }
  }
  return out;
}

function stringList(value: unknown): readonly string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}


export function configRuntimeFlags(config: MonoAgentConfig, scope: "conversation" | "memory" = "conversation"): StaticRuntimeOptions {
  const { compaction } = config.runtime;
  // NOTE: there is intentionally no reasoning-summary runtime option. The sole pi
  // runtime (pi-native) derives reasoning from `effort` and does not consume an
  // explicit summary level, and the codex/claude CLIs emit summaries
  // unconditionally — so the former `piReasoningSummary` runtime option was dead
  // plumbing and the `runtime.reasoningSummary` config field was removed.
  const piNative = config.providers?.piNative;
  // Memory maintenance keeps its legacy request policy, independently of the
  // conversation outage window, while retaining transport and short retry knobs.
  const { piRequestRetryBudgetMs, ...providerOptions } = configProviderOptions(config);
  // Typed MCP limits override runtime defaults only when explicitly configured.
  const { mcpCallTimeoutMs, mcpCallMaxTotalTimeoutMs } = config.tools;
  const webSearchConfig = config.tools.web?.search;
  const webFetchConfig = config.tools.web?.fetch;
  // Only an omitted command with rendering on lets the host choose agent-browser.
  const webBrowserCommandResolver = webFetchBrowserCommandResolver(webFetchConfig);
  const toolLimits = mcpCallTimeoutMs === undefined && mcpCallMaxTotalTimeoutMs === undefined
    ? undefined
    : {
        ...(mcpCallTimeoutMs === undefined ? {} : { mcpCallTimeoutMs }),
        ...(mcpCallMaxTotalTimeoutMs === undefined
          ? {}
          : { mcpCallMaxTotalTimeoutMs }),
      };
  const toolExposure = scope === "conversation" ? computerUseToolExposure(config) : undefined;
  return {
    ...providerOptions,
    ...(scope === "conversation" && piRequestRetryBudgetMs !== undefined ? { piRequestRetryBudgetMs } : {}),
    ...(toolExposure === undefined ? {} : { toolExposure }),
    ...(piNative?.cacheRetention === undefined ? {} : { cacheRetention: piNative.cacheRetention }),
    ...(piNative?.promptCacheDiagnostics === undefined ? {} : { promptCacheDiagnostics: piNative.promptCacheDiagnostics }),
    ...(compaction === undefined ? {} : { compaction }),
    ...(config.runtime.context1MModels === undefined ? {} : { context1MModels: config.runtime.context1MModels }),
    ...(toolLimits === undefined ? {} : { toolLimits }),
    ...(webSearchConfig === undefined ? {} : { webSearchConfig }),
    ...(webFetchConfig === undefined ? {} : { webFetchConfig }),
    ...(webBrowserCommandResolver === undefined ? {} : { webBrowserCommandResolver }),
    ...(config.tools.web?.coordination === "host" ? { webRequestCoordinator: createHostWebRequestCoordinator() } : {}),
  };
}

/** Provider transport/retry policy only; never inherit parent execution authority. */
export function configProviderOptions(config: MonoAgentConfig, { subagent = false }: { subagent?: boolean } = {}): Partial<Pick<
  import("@mono-agent/turn/host/types").RuntimeRunOptions, "piTransport" | "piMaxRetries" | "maxRetryDelayMs" | "piRequestRetryBudgetMs">> {
  const piNative = config.providers?.piNative;
  return {
    // Disabled parent requests must also stay compatible with single-shot hosts
    // that reject any retry-profile field. Children retain their existing shape.
    ...(subagent || piNative?.piMaxRetries !== 0 ? { piRequestRetryBudgetMs: subagent
      ? config.subagents?.providerRetryBudgetMs ?? DEFAULT_HELPER_RETRY_BUDGET_MS
      : piNative?.requestRetryBudgetMs ?? DEFAULT_PI_REQUEST_RETRY_BUDGET_MS } : {}),
    ...(piNative?.transport === undefined ? {} : { piTransport: piNative.transport }),
    ...(piNative?.piMaxRetries === undefined ? {} : { piMaxRetries: piNative.piMaxRetries }),
    ...(piNative?.maxRetryDelayMs === undefined ? {} : { maxRetryDelayMs: piNative.maxRetryDelayMs }),
  };
}
