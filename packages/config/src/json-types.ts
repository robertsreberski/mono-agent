
import type { AntigravityEffort, SettingsJson, SettingsJsonValue, SubagentAccess } from "@mono-agent/contracts";

import type { PiTransport } from "@mono-agent/turn/host/types";

import type {
  EffortLevel,
  MemoryBackend,
  MemoryEmbeddingsInstructions,
  MemoryEmbeddingsProvider,
  MemoryLlmProvider,
  MemoryMode,
  MemoryWriteMode,
} from "./types.js";

/** An opt-in model declaration; effort remains a sibling runtime setting. */
export type MonoAgentModelSelectionJson = string | { readonly model: string; readonly context1M?: boolean };

/** Read a model reference without flattening the caller-owned JSON object. */
export function modelReferenceFromConfigJson(value: MonoAgentModelSelectionJson | undefined): string | undefined {
  return typeof value === "string" ? value : value?.model;
}

/** JSON form of one canonical runtime fallback route. */
export type MonoAgentRuntimeFallbackJson = {
  readonly model?: string;
  readonly effort?: string;
  readonly context1M?: boolean;
  /** Total attempts on this route including the first, 1-10. Omitted = single shot. */
  readonly attempts?: number;
};

/** JSON-serialisable shape for run-artifact retention. */
export type MonoAgentArtifactRetentionJson = {
  readonly maxAgeDays?: number;
  readonly maxCount?: number;
  readonly dryRun?: boolean;
};

/** JSON-serialisable shape for the embeddings circuit-breaker block. */
type MonoAgentMemoryEmbeddingsCircuitBreakerJson = {
  readonly failureThreshold?: number;
  readonly cooldownMs?: number;
};

/** JSON-serialisable shape for the memory embeddings block. */
export type MonoAgentMemoryEmbeddingsJson = {
  readonly provider?: MemoryEmbeddingsProvider;
  readonly model?: string;
  readonly endpoint?: string;
  readonly apiKey?: string;
  readonly apiKeyEnv?: string;
  readonly dim?: number;
  readonly timeoutMs?: number;
  readonly instructions?: MemoryEmbeddingsInstructions;
  readonly circuitBreaker?: MonoAgentMemoryEmbeddingsCircuitBreakerJson;
};

/** @deprecated Compatibility tombstone. Only an exact empty object is accepted. */
export type MonoAgentMemorySupermemoryJson = Readonly<Record<string, never>>;

/** JSON-serialisable shape for memory consolidation config. */
export type MonoAgentMemoryConsolidationJson = {
  readonly enabled?: boolean;
  readonly cron?: string;
};

type MonoAgentLocalProviderModelJson = {
  readonly name?: string;
  readonly alias?: string;
  readonly displayName?: string;
  readonly enabled?: boolean;
  readonly capabilities?: { readonly [key: string]: SettingsJsonValue };
  readonly pricing?: { readonly [key: string]: SettingsJsonValue };
};

type MonoAgentLocalProviderJson = {
  readonly id?: string;
  readonly type?: string;
  readonly baseUrl?: string;
  readonly enabled?: boolean;
  readonly trustPublicUrl?: boolean;
  readonly apiKey?: string;
  readonly apiKeyEnv?: string;
  readonly models?: readonly MonoAgentLocalProviderModelJson[];
  readonly maxAdvertisedModels?: number;
};

/** Map entry form; its provider id is the containing `providers` key. */
type MonoAgentProviderJson = Omit<MonoAgentLocalProviderJson, "id">;

type MonoAgentPiNativeProviderJson = {
  readonly transport?: PiTransport;
  readonly promptCacheDiagnostics?: boolean;
  /** Anthropic Messages cache retention. Config loading defaults to long; short opts out. */
  readonly cacheRetention?: "short" | "long";
  readonly piMaxRetries?: number;
  readonly maxRetryDelayMs?: number;
  /** Conversation assistant-request outage window (0–180000 ms, default 120000; 0 restores legacy). */
  readonly requestRetryBudgetMs?: number;
};

export type MonoAgentProvidersJson = {
  readonly piAuthPath?: string;
  readonly local?: readonly MonoAgentLocalProviderJson[];
  readonly piNative?: MonoAgentPiNativeProviderJson;
  readonly [providerId: string]:
    | string
    | readonly MonoAgentLocalProviderJson[]
    | MonoAgentPiNativeProviderJson
    | MonoAgentProviderJson;
};

export type MonoAgentMemoryLlmJson = {
  readonly provider?: MemoryLlmProvider;
  readonly model?: string;
  readonly endpoint?: string;
  readonly trace?: boolean;
  readonly timeoutMs?: number;
};

/**
 * Serializable shape of MonoAgentConfig persisted as `mono-agent.config.json`.
 *
 * All fields are optional for partial authoring. The resolver validates required
 * fields and applies built-in defaults; core environment variables are ignored.
 *
 * Paths inside this file are relative to the file's containing directory (or
 * the loader's `cwd`); they are resolved by the loader, not at write time.
 */
export interface MonoAgentConfigJson extends SettingsJson {
  readonly agent?: {
    readonly name?: string;
  };
  readonly runtime?: {
    readonly model?: MonoAgentModelSelectionJson;
    readonly fallbacks?: readonly MonoAgentRuntimeFallbackJson[];
    readonly retry?: {
      readonly primaryAttempts?: number;
      readonly backoffMs?: number;
      readonly maxBackoffMs?: number;
    };
    readonly effort?: string;
    readonly maxTurns?: number;
    readonly compaction?: {
      readonly enabled?: boolean;
      readonly triggerRatio?: number;
      readonly maxInputTokens?: number;
      readonly keepRecentTokens?: number;
      readonly summaryMaxTokens?: number;
      readonly effort?: string;
      readonly failureCooldownMs?: number;
      readonly minSavingsTokens?: number;
      readonly fixedOverheadEnabled?: boolean;
      readonly contextWindowOverride?: number;
    };
    readonly workspace?: string;
    readonly session?: {
      /** Durable store path; `false` keeps continuous sessions in memory. Default `.mono-agent/sessions` (continuous). */
      readonly root?: string | false;
      readonly mode?: string;
      readonly idleTimeoutMs?: number;
      readonly rollover?: string;
      readonly rolloverTimezone?: string;
      readonly rolloverNotice?: boolean;
      readonly isolateProactive?: boolean;
      readonly continuity?: { readonly enabled?: boolean; readonly packEnabled?: boolean; readonly ledgerEnabled?: boolean; readonly upkeep?: { readonly enabled?: boolean; readonly requireRequestCap?: boolean; readonly extractionModel?: string } };
      readonly modelSwitch?: {
        readonly enabled?: boolean;
      };
    };
  };
  readonly peers?: Readonly<Record<string, { readonly sourceId: string }>>;
  readonly subagents?: {
    /** Child provider outage recovery: 0–180000 ms, default 120000; 0 keeps legacy retries. */
    readonly providerRetryBudgetMs?: number;
    readonly instances?: {
      /** Default true when subagents are enabled. */
      readonly enabled?: boolean;
      /** Default <artifacts.dir>/../subagents. Relative paths use the config directory. */
      readonly root?: string;
      /** Live instances per conversation: 1–32, default 8. */
      readonly maxPerConversation?: number;
      /** Idle expiry in milliseconds: 60000–604800000, default 86400000. */
      readonly idleTtlMs?: number;
      /** Total child turns per instance: 1–500, default 60. */
      readonly maxTurns?: number;
    };
    readonly models?: readonly ModelRow[];
    /** File-only deny floor for saved profiles, not inline or general-purpose helpers. */
    readonly denyTools?: readonly string[];
    readonly enabled?: boolean;
    readonly maxConcurrent?: number;
    readonly maxPerTurn?: number;
    readonly commandTimeoutMs?: number;
    readonly timeoutMs?: number;
    readonly maxTurns?: number;
    /** Ceiling for inline and general-purpose helpers. */
    readonly inline?: {
      readonly enabled?: boolean;
      readonly allowedTools?: readonly string[];
    };
    /** Operator-owned settings, not part of the approval inventory. */
    readonly antigravity?: { readonly command?: string; readonly roots?: readonly string[]; readonly deny?: readonly string[] };
    /** Required even when empty: earlier readers must fail closed on the version key. */
    readonly definitions: { readonly version: 2; readonly profiles: readonly ProfileRow[] };
  };
  readonly concurrency?: {
    readonly maxConcurrentRuns?: number;
    readonly maxPendingRuns?: number;
  };
  readonly context?: {
    readonly identityPath?: string;
    readonly soulPath?: string;
    readonly skillsRoot?: string;
    readonly selectedSkills?: readonly string[];
    readonly skillMaxBytes?: number;
    readonly skillDisclosure?: string;
  };
  readonly memory?: {
    readonly backend?: MemoryBackend;
    readonly mode?: MemoryMode;
    readonly path?: string;
    readonly maxBytes?: number;
    readonly writeMode?: MemoryWriteMode;
    readonly capture?: { readonly focus?: string; readonly only?: readonly string[]; readonly reconcileModel?: string; readonly cron?: boolean; readonly webhook?: boolean; readonly intentLifecycle?: boolean };
    readonly supermemory?: MonoAgentMemorySupermemoryJson;
    readonly embeddings?: MonoAgentMemoryEmbeddingsJson;
    readonly llm?: MonoAgentMemoryLlmJson;
    readonly recallTool?: { readonly enabled?: boolean };
    readonly recall?: {
      readonly intentExpiry?: boolean;
      readonly recency?: boolean;
      readonly filter?: { readonly model: string; readonly effort?: string; readonly timeoutMs?: number };
    };
    readonly profile?: { readonly enabled?: boolean };
    readonly rememberTool?: { readonly enabled?: boolean };
    readonly consolidation?: MonoAgentMemoryConsolidationJson;
    /** Removed and ignored; retained so stale JSON stays typed/tolerated. */
    readonly reflection?: MonoAgentMemoryConsolidationJson;
    /** Removed and ignored; retained so stale JSON stays typed/tolerated. */
    readonly migration?: MonoAgentMemoryConsolidationJson;
  };
  readonly tools?: {
    readonly allowedTools?: readonly string[];
    readonly disallowedTools?: readonly string[];
    readonly filesystem?: {
      readonly readableRoots?: readonly string[];
      readonly writableRoots?: readonly string[];
    };
    /** Default-off BuJo owner-web conversation evidence. */
    readonly conversationSearch?: { readonly datedSnippets?: boolean };
    readonly conversationRead?: { readonly enabled?: boolean };
    /** Opt-in local desktop control via the separately installed cua-driver. */
    readonly computerUse?: {
      readonly backend: "cua-driver";
      readonly command?: string;
    };
    readonly mcpConfigPath?: string;
    readonly mcpRequestContextServers?: readonly string[];
    readonly continuationServers?: readonly string[];
    readonly mcpCallTimeoutMs?: number;
    readonly mcpCallMaxTotalTimeoutMs?: number;
    readonly web?: {
      readonly coordination?: "process" | "host";
      readonly search?: {
        readonly backend?: string | readonly string[];
        readonly parallel?: { readonly apiKeyEnv?: string };
        readonly maxRequestsPerRun?: number;
        /** Compatibility alias for tools.web.search.searxng.endpoint. */
        readonly endpoint?: string;
        readonly searxng?: {
          readonly endpoint?: string;
        };
        /** @deprecated Endpoint tombstone; presence is rejected before layering. */
        readonly hound?: {
          readonly endpoint?: string;
        };
        readonly ollama?: {
          readonly baseUrl?: string;
          readonly apiKeyEnv?: string;
          readonly trustPublicUrl?: boolean;
        };
        readonly codex?: {
          readonly model?: string;
        };
      };
      readonly fetch?: {
        readonly provider?: string | readonly string[];
        readonly parallel?: { readonly apiKeyEnv?: string };
        /** @deprecated Endpoint tombstone; presence is rejected before layering. */
        readonly hound?: {
          readonly endpoint?: string;
        };
        readonly render?: string;
        readonly browserCommand?: string;
      };
    };
  };
  readonly sandbox?: {
    readonly mode?: string;
    readonly network?: {
      readonly mode?: string;
      readonly allowlist?: readonly string[];
    };
    readonly readableRoots?: readonly string[];
    readonly writableRoots?: readonly string[];
    readonly denyWrite?: readonly string[];
    readonly fallback?: string;
    readonly unsafeAllowHostProcess?: boolean;
  };
  readonly artifacts?: {
    readonly dir?: string;
    readonly replyFiles?: { readonly inline?: boolean; readonly maxStorageBytes?: number | "unlimited"; readonly maxFileBytes?: number };
    readonly retention?: MonoAgentArtifactRetentionJson;
    readonly memoryRetention?: MonoAgentArtifactRetentionJson;
  };
  readonly traceability?: {
    readonly registryDir?: string;
    readonly sourceId?: string;
    readonly sourceLabel?: string;
    readonly heartbeatMs?: number;
    readonly staleAfterMs?: number;
    readonly globalDiscovery?: boolean;
  };
  /** Removed exporter compatibility: only an absent/empty object or empty array is accepted on read. */
  readonly observability?: {
    readonly exporters?: readonly never[];
  };
  readonly providers?: MonoAgentProvidersJson;
}

/** One authored approval. Explicit rows are never included by "all" or offered to helpers. */
export type ModelRow = {
  readonly name: string;
  readonly label?: string;
  readonly visibility?: "explicit";
} & (
  | { readonly harness: "native"; readonly model: string; readonly context1M?: boolean; readonly efforts?: never }
  | {
      readonly harness: "antigravity-cli";
      readonly model: string;
      readonly efforts?: Readonly<Partial<Record<AntigravityEffort, string>>>;
      readonly context1M?: never;
    }
);

export type ProfileRow = {
  readonly name: string;
  readonly description: string;
  /** Omitted and [] both authorize no callable aliases. */
  readonly models?: "all" | readonly string[];
  /** "parent" (default) or a selected alias. */
  readonly default?: string;
  readonly effort?: EffortLevel;
  readonly access?: SubagentAccess;
  readonly timeoutMs?: number;
  readonly native?: {
    readonly allowedTools?: readonly string[];
    readonly disallowedTools?: readonly string[];
    readonly mcpServers?: readonly string[];
    readonly maxTurns?: number;
  };
} & (
  | { readonly prompt: string; readonly promptPath?: never }
  | { readonly promptPath: string; readonly prompt?: never }
);
