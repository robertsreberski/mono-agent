import { resolveConfiguredProviders, subagentProviderRoutes, type MonoAgentConfig } from "@mono-agent/config";
import {
  MAX_PROVIDER_AUTH_ITEMS,
  MAX_PROVIDER_AUTH_STRING_BYTES,
  type ProviderAuthMethod,
  type ProviderAuthProviderStatus,
  type ProviderAuthStatusSnapshot,
  type ProviderAuthUsage,
} from "@mono-agent/contracts";
import {
  checkPiProviderAuth,
  describePiProviderAuth,
} from "@mono-agent/turn/ai";
import { localProviderDefinitionFor, modelReferenceKey, parseMonoRuntimeModelReference } from "@mono-agent/turn/host/config";
import { type RuntimeModelReference } from "@mono-agent/turn/host/types";

import type { MonoAgentAppConfigInput } from "../composition/app-config.js";
import type { ChannelDriver } from "../channels/types.js";
import { inspectPiAuthStore } from "./pi-auth-store-inspection.js";
import { hasUsablePiOAuthClientId } from "./credential-values.js";
import type { ProviderAuthObservationTracker } from "./provider-auth-observations.js";
import { configuredRuntimeModels } from "../composition/runtime-routes.js";

interface UsedProviderReference {
  readonly usage: ProviderAuthUsage;
  readonly ref: RuntimeModelReference;
}

export async function collectUsedProviderReferences(
  config: MonoAgentConfig,
  drivers: readonly ChannelDriver[],
  input: MonoAgentAppConfigInput,
): Promise<readonly UsedProviderReference[]> {
  const refs: UsedProviderReference[] = configuredRuntimeModels(config.runtime).map((ref, index) => ({
    ref,
    usage: {
      kind: index === 0 ? "primary" : "fallback",
      model: modelReferenceKey(ref),
      label: index === 0 ? "Primary model" : `Fallback ${index}`,
    },
  }));
  if (config.runtime.session?.continuity?.upkeep?.enabled) {
    const ref = config.runtime.session?.continuity.upkeep.extractionModel ?? config.runtime.model;
    refs.push({ ref, usage: { kind: "continuity_upkeep", model: modelReferenceKey(ref), label: config.runtime.session.continuity.upkeep.extractionModel ? "Continuity upkeep" : "Continuity upkeep default representative" } });
  }
  if (config.memory?.llm?.provider === "agent-host") {
    try {
      const ref = parseMonoRuntimeModelReference(config.memory.llm.model);
      refs.push({ ref, usage: { kind: "memory_llm", model: modelReferenceKey(ref), label: "Memory LLM" } });
    } catch {
      // The existing memory validation owns malformed model-reference errors.
    }
  }
  if (config.memory?.capture?.reconcileModel !== undefined) {
    try {
      const ref = parseMonoRuntimeModelReference(config.memory.capture.reconcileModel);
      refs.push({ ref, usage: { kind: "memory_llm", model: modelReferenceKey(ref), label: "Capture reconcile model" } });
    } catch {
      // The capture model's shape is checked by config validation.
    }
  }
  if (config.memory?.recall?.filter !== undefined) {
    try {
      const ref = parseMonoRuntimeModelReference(config.memory.recall.filter.model);
      refs.push({ ref, usage: { kind: "memory_llm", model: modelReferenceKey(ref), label: "Recall filter model" } });
    } catch {
      // A malformed reference is reported by memory validation.
    }
  }
  for (const driver of drivers) {
    if (driver.id !== "cron" && driver.id !== "webhook") continue;
    let loaded: unknown;
    try {
      loaded = await driver.loadConfig(input);
    } catch {
      continue;
    }
    if (!record(loaded) || (driver.id === "webhook" && loaded.enabled === false)) continue;
    const entries = driver.id === "cron" ? loaded.jobs : loaded.endpoints;
    if (!Array.isArray(entries)) continue;
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index];
      if (!record(entry) || entry.enabled === false || typeof entry.model !== "string") continue;
      try {
        const ref = parseMonoRuntimeModelReference(entry.model);
        refs.push({
          ref,
          usage: {
            kind: driver.id,
            model: modelReferenceKey(ref),
            label: `${driver.id}.${driver.id === "cron" ? "jobs" : "endpoints"}[${index}]`,
          },
        });
      } catch {
        // The channel config validation owns malformed model-reference errors.
      }
    }
  }
  const seen = new Set<string>();
  return refs.filter(({ usage }) => {
    const key = `${usage.kind}\0${usage.label}\0${usage.model}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export interface ProviderAuthStatusOptions {
  readonly config: MonoAgentConfig;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly drivers: readonly ChannelDriver[];
  readonly input: MonoAgentAppConfigInput;
  readonly observations: ProviderAuthObservationTracker;
}

interface ProviderActivation {
  readonly byProvider: ReadonlyMap<string, readonly ProviderAuthUsage[]>;
  readonly configured: ReturnType<typeof resolveConfiguredProviders>;
  readonly configuredRoutes: readonly RuntimeModelReference[];
}

/** Collect agent activation independently of credentials and of the v1 usage projection. */
export async function collectProviderActivation(
  { config, drivers, input }: Pick<ProviderAuthStatusOptions, "config" | "drivers" | "input">,
): Promise<ProviderActivation> {
  const configured = resolveConfiguredProviders(config);
  const used = await collectUsedProviderReferences(config, drivers, input);
  const byProvider = new Map<string, ProviderAuthUsage[]>();
  const configuredRoutes = used.map(({ ref }) => ref);
  for (const { ref, usage } of used) {
    const usages = byProvider.get(ref.provider) ?? [];
    usages.push(usage);
    byProvider.set(ref.provider, usages);
  }
  const activate = (id: string) => {
    if (!byProvider.has(id)) byProvider.set(id, []);
  };
  if (config.subagents?.enabled === true) {
    for (const { model } of subagentProviderRoutes(config.subagents)) {
      if (configured.byId.get(model.provider)?.enabled === false) continue;
      configuredRoutes.push(model);
      activate(model.provider);
    }
  }
  for (const provider of configured.entries) {
    if (provider.enabled !== false) activate(provider.id);
  }
  return { byProvider, configured, configuredRoutes };
}

export async function providerAuthStatusSnapshot(
  options: ProviderAuthStatusOptions,
  activation?: ProviderActivation,
): Promise<ProviderAuthStatusSnapshot> {
  const { byProvider, configured } = activation ?? await collectProviderActivation(options);
  // Preserve the wire bounds and prioritize existing routes over new activation
  // sources. A declaration/subagent-only row needs no v1 `usages` entries.
  const rows = [...byProvider].filter(([id]) => Buffer.byteLength(id, "utf8") <= MAX_PROVIDER_AUTH_STRING_BYTES)
    .slice(0, MAX_PROVIDER_AUTH_ITEMS);
  options.observations.retainProviders(rows.map(([id]) => id));
  const authPath = options.config.providers?.piAuthPath;
  const inspection = authPath === undefined ? { status: "missing" as const } : await inspectPiAuthStore(authPath);
  const localById = new Map((options.config.providers?.local ?? []).map((provider) => [provider.id, provider] as const));
  const providers: ProviderAuthProviderStatus[] = [];
  for (const [providerId, usages] of rows) {
    const observation = options.observations.get(providerId);
    const declaration = configured.byId.get(providerId);
    const local = localById.get(providerId) ?? (declaration === undefined ? undefined : localProviderDefinitionFor(declaration));
    if (local !== undefined) {
      const keyInEnv = local.apiKeyEnv !== undefined && nonEmpty(options.env[local.apiKeyEnv]);
      const hasKey = keyInEnv || nonEmpty(local.apiKey);
      const keyless = local.apiKeyEnv === undefined && local.apiKey === undefined;
      const state = keyless ? "not_applicable" as const : hasKey ? "present" as const : "missing" as const;
      const verifiedAt = state === "present" ? observation?.verifiedAt : undefined;
      providers.push({
        providerId,
        label: providerId,
        usages,
        state,
        ...(keyless ? {} : { credentialType: "api_key" as const }),
        ...(hasKey ? { source: keyInEnv ? "environment" as const : "config" as const } : {}),
        verification: keyless ? "not_applicable" : verifiedAt === undefined ? "not_verified" : "verified_by_live_request",
        ...(verifiedAt === undefined ? {} : { verifiedAt }),
        methods: [],
        ...(local.enabled === false
          ? { unavailableReason: "Provider is disabled in providers.local." }
          : keyless ? { unavailableReason: "Keyless local provider." }
          : !hasKey ? { unavailableReason: `Set ${local.apiKeyEnv ?? "the configured API key"} in agent configuration.` } : {}),
        ...(observation?.failure === undefined ? {} : { lastFailure: observation.failure }),
      });
      continue;
    }
    const description = describePiProviderAuth(providerId);
    const entry = inspection.status === "ok" ? inspection.auth[providerId] : undefined;
    let state: ProviderAuthProviderStatus["state"] = "missing";
    let credentialType: ProviderAuthProviderStatus["credentialType"];
    let source: ProviderAuthProviderStatus["source"];
    let expiresAt: string | undefined;
    let unavailableReason: string | undefined;
    if (description === undefined || description.methods.length === 0) {
      state = "not_applicable";
      unavailableReason = "This provider does not expose an authentication method through Pi.";
    } else {
      const storedType = record(entry) && (entry.type === "oauth" || entry.type === "api_key")
        ? entry.type : undefined;
      const hasStoredEntry = inspection.status === "ok" && entry !== undefined;
      if (inspection.status === "unsafe") {
        unavailableReason = `Pi auth store is unsafe (${inspection.reason}).`;
      } else if (hasStoredEntry && storedType === undefined) {
        unavailableReason = "Stored credential type is not supported by this provider.";
      } else if (storedType !== undefined && !description.methods.some((method) => method.type === storedType)) {
        state = "missing";
        credentialType = storedType;
        unavailableReason = "Stored credential type is not supported by this provider.";
      } else if (record(entry) && entry.type === "oauth") {
        credentialType = "oauth";
        source = "stored";
        if (!nonEmpty(entry.access) && !nonEmpty(entry.refresh)) {
          state = "missing";
          unavailableReason = "Stored OAuth credential is unusable.";
        } else if (!hasUsablePiOAuthClientId(providerId, entry)) {
          state = "missing";
          unavailableReason = "Stored ChatGPT sign-in is missing its issued client ID; reconnect ChatGPT.";
        } else if (entry.expires !== undefined && isoFromEpochMillis(entry.expires) === undefined) {
          state = "missing";
          unavailableReason = "Stored OAuth credential has an invalid expiry.";
        } else if (typeof entry.expires === "number") {
          expiresAt = isoFromEpochMillis(entry.expires) as string;
          state = entry.expires < Date.now() && !nonEmpty(entry.refresh) ? "expired" : "present";
        } else {
          state = "present";
        }
      } else {
        const checked = await checkPiProviderAuth(
          providerId,
          inspection.status === "ok" ? entry : undefined,
          options.env,
        ).catch(() => undefined);
        if (checked !== undefined && checked.source !== "ambient") {
          credentialType = checked.type;
          source = checked.source;
          state = "present";
        } else if (checked?.source === "ambient") {
          unavailableReason = "Ambient credential evidence cannot establish a usable credential.";
        } else if (record(entry) && entry.type === "api_key") {
          state = "missing";
          credentialType = "api_key";
          unavailableReason = "Stored API-key credential is unusable.";
        }
      }
      if (record(entry) && entry.type === "api_key" && state === "missing" && unavailableReason === undefined) {
        credentialType = "api_key";
        unavailableReason = "Stored API-key credential is unusable.";
      }
    }
    const verifiedAt = state === "present" ? observation?.verifiedAt ?? observation?.accountVerifiedAt : undefined;
    providers.push({
      providerId,
      label: description?.label ?? providerId,
      usages,
      state,
      ...(credentialType === undefined ? {} : { credentialType }),
      ...(source === undefined ? {} : { source }),
      ...(expiresAt === undefined ? {} : { expiresAt }),
      verification: state === "not_applicable" ? "not_applicable"
        : verifiedAt === undefined ? "not_verified"
        : observation?.verifiedAt !== undefined ? "verified_by_live_request" : "verified_by_account_request",
      ...(verifiedAt === undefined ? {} : { verifiedAt }),
      methods: description === undefined ? [] : methodsFor(providerId, description.methods),
      ...(unavailableReason === undefined ? {} : { unavailableReason }),
      ...(observation?.failure === undefined ? {} : { lastFailure: observation.failure }),
    });
  }
  return {
    schema: "mono-agent.provider-auth.v1",
    generatedAt: new Date().toISOString(),
    providers,
  };
}

function methodsFor(
  providerId: string,
  methods: readonly { type: "oauth" | "api_key"; label: string }[],
): ProviderAuthMethod[] {
  const result: ProviderAuthMethod[] = [];
  for (const method of methods) {
    if (method.type === "api_key") {
      result.push({ authType: method.type, strategy: "api_key_prompt", label: method.label, recommended: methods.length === 1 });
    } else if (providerId === "openai-codex") {
      result.push(
        { authType: method.type, strategy: "device_code", label: `${method.label} (device code)`, recommended: true },
        { authType: method.type, strategy: "paste_back", label: `${method.label} (paste redirect)`, recommended: false },
      );
    } else if (providerId === "openai") {
      result.push({ authType: "oauth", strategy: "paste_back", label: "Sign in with ChatGPT", recommended: false });
    } else if (providerId === "github-copilot") {
      result.push({ authType: method.type, strategy: "device_code", label: method.label, recommended: true });
    } else if (providerId === "anthropic") {
      result.push({ authType: method.type, strategy: "paste_back", label: method.label, recommended: true });
    } else {
      result.push({ authType: method.type, strategy: "provider_prompt", label: method.label, recommended: methods.length === 1 });
    }
  }
  return result;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 65_536 && !value.includes("\0");
}

function isoFromEpochMillis(value: unknown): string | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  try {
    return new Date(value).toISOString();
  } catch {
    return undefined;
  }
}
