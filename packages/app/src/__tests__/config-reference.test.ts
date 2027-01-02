import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { CORE_CONFIG_FIELD_IDS } from "@mono-agent/config";
import { AGENT_SETTINGS_FIELD_IDS, SETTINGS_V2_FIELD_IDS } from "@mono-agent/channel-operator";
import { resolveJsonMonoAgentConfig } from "../../../config/dist/config.js";
import { loadSlackAdapterConfig } from "@mono-agent/channel-slack";
import { describe, expect, it } from "vitest";

import {
  allConfigReferenceFields,
  assertKnownAppConfigKeys,
  buildGeneratedConfigReferenceMarkdown,
  buildMonoAgentConfigSchema,
  findUnknownAppConfigPaths,
  MONO_AGENT_CONFIG_SCHEMA_URL,
  schemaForField,
} from "../config-reference/config-reference.js";
import type { ConfigReferenceType } from "../config-reference/config-reference.js";

const here = dirname(fileURLToPath(import.meta.url));
/** Former canonical schema URL; existing configs may still reference it. */
const LEGACY_RAW_GITHUB_SCHEMA_URL =
  "https://raw.githubusercontent.com/robertsreberski/mono-agent/main/packages/app/schema/mono-agent.config.schema.json";

const EXPECTED_CORE_FIELD_TYPES: Record<keyof typeof CORE_CONFIG_FIELD_IDS, ConfigReferenceType> = {
  "agent.name": "string",
  "runtime.model": "string | object",
  "runtime.fallbacks": "array",
  subagents: "object",
  "runtime.retry.primaryAttempts": "integer",
  "runtime.retry.backoffMs": "integer",
  "runtime.retry.maxBackoffMs": "integer",
  "runtime.effort": "string",
  "runtime.maxTurns": "integer",
  "runtime.compaction.enabled": "boolean",
  "runtime.compaction.effort": "string",
  "runtime.compaction.failureCooldownMs": "integer",
  "runtime.compaction.triggerRatio": "number",
  "runtime.compaction.maxInputTokens": "integer",
  "runtime.compaction.keepRecentTokens": "integer",
  "runtime.compaction.summaryMaxTokens": "integer",
  "runtime.compaction.minSavingsTokens": "integer",
  "runtime.compaction.fixedOverheadEnabled": "boolean",
  "runtime.compaction.contextWindowOverride": "integer",
  "runtime.workspace": "string",
  "runtime.session.mode": "string",
  "runtime.session.idleTimeoutMs": "integer",
  "runtime.session.rollover": "string",
  "runtime.session.rolloverTimezone": "string",
  "runtime.session.rolloverNotice": "boolean",
  "runtime.session.isolateProactive": "boolean",
  "runtime.session.modelSwitch.enabled": "boolean",
  "runtime.session.continuity.enabled": "boolean",
  "runtime.session.continuity.packEnabled": "boolean",
  "runtime.session.continuity.ledgerEnabled": "boolean",
  "runtime.session.continuity.upkeep.enabled": "boolean",
  "runtime.session.continuity.upkeep.requireRequestCap": "boolean",
  "runtime.session.continuity.upkeep.extractionModel": "string",
  "concurrency.maxConcurrentRuns": "integer",
  "concurrency.maxPendingRuns": "integer",
  "context.identityPath": "string",
  "context.soulPath": "string",
  "context.skillsRoot": "string",
  "context.selectedSkills": "string[]",
  "context.skillMaxBytes": "integer",
  "context.skillDisclosure": "string",
  "memory.backend": "string",
  "memory.mode": "string",
  "memory.path": "string",
  "memory.maxBytes": "integer",
  "memory.writeMode": "string",
  "memory.capture.cron": "boolean",
  "memory.capture.webhook": "boolean",
  "memory.capture.focus": "string",
  "memory.capture.only": "string[]",
  "memory.capture.reconcileModel": "string",
  "memory.embeddings.provider": "string",
  "memory.embeddings.model": "string",
  "memory.embeddings.endpoint": "string",
  "memory.embeddings.apiKey": "string",
  "memory.embeddings.apiKeyEnv": "string",
  "memory.embeddings.dim": "integer",
  "memory.embeddings.timeoutMs": "integer",
  "memory.embeddings.instructions": "string",
  "memory.embeddings.circuitBreaker.failureThreshold": "integer",
  "memory.embeddings.circuitBreaker.cooldownMs": "integer",
  "memory.llm.provider": "string",
  "memory.llm.model": "string",
  "memory.llm.trace": "boolean",
  "memory.llm.timeoutMs": "integer",
  "memory.llm.endpoint": "string",
  "memory.recallTool.enabled": "boolean",
  "memory.recall.intentExpiry": "boolean",
  "memory.recall.recency": "boolean",
  "memory.recall.filter.model": "string",
  "memory.recall.filter.effort": "string",
  "memory.recall.filter.timeoutMs": "integer",
  "memory.capture.intentLifecycle": "boolean",
  "memory.profile.enabled": "boolean",
  "memory.rememberTool.enabled": "boolean",
  "memory.consolidation.enabled": "boolean",
  "memory.consolidation.cron": "string",
  "tools.allowedTools": "string[]",
  "tools.disallowedTools": "string[]",
  "tools.filesystem.readableRoots": "string[]",
  "tools.filesystem.writableRoots": "string[]",
  "tools.conversationSearch.datedSnippets": "boolean",
  "tools.conversationRead.enabled": "boolean",
  "tools.computerUse.backend": "string",
  "tools.computerUse.command": "string",
  "tools.mcpConfigPath": "string",
  "tools.mcpRequestContextServers": "string[]",
  "tools.continuationServers": "string[]",
  "tools.mcpCallTimeoutMs": "integer",
  "tools.mcpCallMaxTotalTimeoutMs": "integer",
  "tools.web.coordination": "string",
  "tools.web.search.backend": "string | string[]",
  "tools.web.fetch.provider": "string | string[]",
  "tools.web.search.parallel.apiKeyEnv": "string",
  "tools.web.fetch.parallel.apiKeyEnv": "string",
  "tools.web.search.maxRequestsPerRun": "integer",
  "tools.web.search.codex.model": "string",
  "tools.web.search.endpoint": "string",
  "tools.web.search.searxng.endpoint": "string",
  "tools.web.search.ollama.baseUrl": "string",
  "tools.web.search.ollama.apiKeyEnv": "string",
  "tools.web.search.ollama.trustPublicUrl": "boolean",
  "tools.web.fetch.render": "string",
  "tools.web.fetch.browserCommand": "string",
  "sandbox.mode": "string",
  "sandbox.network.mode": "string",
  "sandbox.network.allowlist": "string[]",
  "sandbox.readableRoots": "string[]",
  "sandbox.writableRoots": "string[]",
  "sandbox.denyWrite": "string[]",
  "sandbox.fallback": "string",
  "sandbox.unsafeAllowHostProcess": "boolean",
  "artifacts.dir": "string",
  "artifacts.replyFiles.inline": "boolean",
  "artifacts.replyFiles.maxStorageBytes": "integer | unlimited",
  "artifacts.replyFiles.maxFileBytes": "integer",
  "artifacts.retention.maxAgeDays": "integer",
  "artifacts.retention.maxCount": "integer",
  "artifacts.retention.dryRun": "boolean",
  "artifacts.memoryRetention.maxAgeDays": "integer",
  "artifacts.memoryRetention.maxCount": "integer",
  "artifacts.memoryRetention.dryRun": "boolean",
  "traceability.registryDir": "string",
  "traceability.sourceId": "string",
  "traceability.sourceLabel": "string",
  "traceability.heartbeatMs": "integer",
  "traceability.staleAfterMs": "integer",
  "traceability.globalDiscovery": "boolean",
  providers: "object",
  "providers.piAuthPath": "string",
  "providers.piNative.transport": "string",
  "providers.piNative.cacheRetention": "string",
  "providers.piNative.promptCacheDiagnostics": "boolean",
  "providers.piNative.piMaxRetries": "integer",
  "providers.piNative.maxRetryDelayMs": "integer",
  "providers.piNative.requestRetryBudgetMs": "integer",
  "runtime.session.root": "string | false",
};

interface SchemaNode {
  readonly type?: string;
  readonly additionalProperties?: boolean | SchemaNode;
  readonly required?: readonly string[];
  readonly enum?: readonly string[];
  readonly const?: string;
  readonly default?: unknown;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly examples?: readonly unknown[];
  readonly minLength?: number;
  readonly pattern?: string;
  readonly maxLength?: number;
  readonly minProperties?: number;
  readonly properties?: Record<string, SchemaNode>;
  readonly items?: SchemaNode;
  readonly allOf?: readonly SchemaNode[];
  readonly anyOf?: readonly SchemaNode[];
  readonly oneOf?: readonly SchemaNode[];
  readonly if?: SchemaNode;
  readonly then?: SchemaNode;
  readonly not?: SchemaNode;
}

function repoRoot(): string {
  let dir = here;
  for (let depth = 0; depth < 12; depth += 1) {
    if (existsSync(join(dir, "pnpm-workspace.yaml"))) {
      return dir;
    }
    dir = dirname(dir);
  }
  throw new Error("could not locate pnpm-workspace.yaml above the test file");
}

describe("config reference", () => {
  it("accepts subagents.commandTimeoutMs in mono-agent.config.json", () => {
    const json = { subagents: { enabled: true, definitions: { version: 2, profiles: [] }, commandTimeoutMs: 600_000 } };
    expect(findUnknownAppConfigPaths(json)).toEqual([]);
    expect(() => assertKnownAppConfigKeys(json)).not.toThrow();
    const schema = buildMonoAgentConfigSchema() as SchemaNode;
    expect(schema.properties!.subagents!.properties!.commandTimeoutMs).toMatchObject({ type: "integer", minimum: 1, default: 1_800_000 });
  });

  it("accepts every config path that Settings can write", () => {
    const nested = (path: string): object => path.split(".").reduceRight<unknown>((value, key) => ({ [key]: value }), 1) as object;
    const unknown = [...new Set([...AGENT_SETTINGS_FIELD_IDS, ...SETTINGS_V2_FIELD_IDS])]
      .flatMap((id) => findUnknownAppConfigPaths(nested(id === "subagents.profiles" ? "subagents.definitions.profiles" : id)));
    expect(unknown).toEqual([]);
  });

  it("keeps computer-use schema strict and opt-in", () => {
    const schema = buildMonoAgentConfigSchema() as SchemaNode;
    const block = schema.properties!.tools!.properties!.computerUse!;
    expect(block.required).toEqual(["backend"]);
    expect(block.additionalProperties).toBe(false);
    expect(Object.keys(block.properties!)).toEqual(["backend", "command"]);
    expect(block.properties!.backend!.enum).toEqual(["cua-driver"]);
    expect(block.default).toBeUndefined();
  });

  it("tolerates the deprecated ignored operator key without registering it as a resolved field", () => {
    for (const apiKey of ["fictional-legacy", "", null, { obsolete: true }]) {
      expect(findUnknownAppConfigPaths({ tui: { apiKey } })).toEqual([]);
      expect(() => assertKnownAppConfigKeys({ tui: { apiKey } })).not.toThrow();
    }
    const schema = buildMonoAgentConfigSchema() as SchemaNode;
    expect(schema.properties?.tui?.properties?.apiKey).toMatchObject({ deprecated: true, description: expect.stringContaining("ignored") });
    expect(allConfigReferenceFields()).toContainEqual(expect.objectContaining({ jsonPath: "tui.apiKey", env: "--", description: expect.stringContaining("ignored") }));
  });

  it("accepts the retired monitors block only as deprecated inert configuration", () => {
    const schema = buildMonoAgentConfigSchema();
    expect((schema.properties as Record<string, unknown>).monitors).toEqual({
      type: "object",
      deprecated: true,
      description: "Deprecated and ignored. Monitors were removed; use background process jobs for finite work.",
    });
    expect(findUnknownAppConfigPaths({ monitors: { enabled: true, legacySetting: "ignored" } })).toEqual([]);
    expect(allConfigReferenceFields()).toContainEqual(expect.objectContaining({
      jsonPath: "monitors",
      type: "object",
      description: expect.stringContaining("including unknown nested keys, is accepted and ignored"),
    }));
  });
  it("keeps removed observability schema compatibility narrow and unadvertised", () => {
    const schema = buildMonoAgentConfigSchema();
    expect((schema.properties as Record<string, unknown>).observability).toEqual({
      type: "object",
      deprecated: true,
      additionalProperties: false,
      description: "First-party Phoenix/OTLP export was removed. Only this inert empty compatibility shape is accepted.",
      properties: { exporters: { type: "array", maxItems: 0 } },
    });
    expect(allConfigReferenceFields().some((field) => field.jsonPath === "observability.exporters")).toBe(false);
    expect(findUnknownAppConfigPaths({ observability: {} })).toEqual([]);
    expect(findUnknownAppConfigPaths({ observability: { exporters: [] } })).toEqual([]);
    expect(findUnknownAppConfigPaths({ observability: { unknown: [] } })).toEqual(["observability.unknown"]);
  });

  it("describes the child-only bounded provider outage window", () => {
    expect((buildMonoAgentConfigSchema().properties as Record<string, unknown>).subagents).toMatchObject({
      properties: { providerRetryBudgetMs: { type: "integer", minimum: 0, maximum: 180_000, default: 120_000 } },
    });
    expect(findUnknownAppConfigPaths({ subagents: { providerRetryBudgetMs: 0 } })).toEqual([]);
  });

  it("requires a versioned profile envelope and discriminated inventory rows", () => {
    const schema = buildMonoAgentConfigSchema();
    expect((schema.properties as Record<string, unknown>).subagents).toMatchObject({
      required: ["definitions"], properties: {
        definitions: { required: ["version", "profiles"], properties: { version: { const: 2 } } },
        models: { type: "array", items: { oneOf: ["native", "antigravity-cli"].map((harness) => ({
          type: "object", additionalProperties: false, required: ["harness", "name", "model"], properties: { harness: { const: harness } },
        })) } },
      },
    });
  });

  it("rejects unknown top-level and nested keys from the generated schema", () => {
    const json = {
      $schema: MONO_AGENT_CONFIG_SCHEMA_URL,
      runtime: {
        model: "openai-codex:gpt-5.5",
        session: {
          idleMs: 5_000,
        },
      },
      context: { identityPath: "./IDENTITY.md" },
      traceability: {
        heartBeatMs: 10_000,
        heartbeatMs: 10_000,
      },
      console: { enabled: true, port: 4400 },
      webhook: {
        enabled: true,
        endpoints: [{ name: "ok", path: "/ok", extraPluginOwnedShape: true }],
      },
      channels: {
        plugins: [
          {
            package: "@mono-agent/channel-a2a",
            config: { provider: { enabled: false, pluginOwned: true } },
          },
        ],
      },
      continuations: {
        port: 4319,
        namedRoutes: {
          owner: { mode: "notify_if_actionable", conversationId: "slack:D1" },
        },
        retryForever: true,
      },
      processJobs: {
        enabled: true,
        retryForever: true,
      },
    };

    expect(findUnknownAppConfigPaths(json)).toEqual([
      "console",
      "continuations.retryForever",
      "processJobs.retryForever",
      "runtime.session.idleMs",
      "traceability.heartBeatMs",
      "webhook.endpoints[0].extraPluginOwnedShape",
    ]);
    expect(() => assertKnownAppConfigKeys(json)).toThrow(
      /unknown keys: console, continuations\.retryForever, processJobs\.retryForever, runtime\.session\.idleMs, traceability\.heartBeatMs, webhook\.endpoints\[0\]\.extraPluginOwnedShape/u,
    );
  });

  it("checks the subagent envelope, profile and native overrides for unknown keys", () => {
    const profile = { name: "reviewer", description: "Reviews.", prompt: "Review." };
    const definitions = { version: 2, profiles: [{ ...profile, typo: 2, native: { typo: true } }], extra: true };
    expect(findUnknownAppConfigPaths({ subagents: { definitions } })).toEqual([
      "subagents.definitions.extra", "subagents.definitions.profiles[0].native.typo", "subagents.definitions.profiles[0].typo",
    ]);
    expect(findUnknownAppConfigPaths({ subagents: { definitions: { version: 2, profiles: [profile] } } })).toEqual([]);
  });

  it("keeps only explicitly plugin-owned and extensible maps open", () => {
    expect(findUnknownAppConfigPaths({
      runtime: { model: "openai-codex:gpt-5.5" },
      context: { identityPath: "./IDENTITY.md" },
      channels: {
        plugins: [{ package: "@mono-agent/channel-a2a", config: { nested: { pluginOwned: true } } }],
      },
      providers: {
        openrouter: {
          models: [{ name: "anthropic/claude-opus-4.5", capabilities: { vendor_extension: true } }],
        },
        local: [{
          id: "local",
          type: "openai_compat",
          models: [{ name: "model", capabilities: { vendor_extension: true } }],
        }],
      },
      observability: { exporters: [] },
      memory: { reflection: { removedLegacyShape: true } },
    })).toEqual([]);

    expect(findUnknownAppConfigPaths({
      runtime: { model: "openai-codex:gpt-5.5" },
      context: { identityPath: "./IDENTITY.md" },
      cron: { jobs: [{ id: "daily", expression: "0 8 * * *", prompt: "Run", retryForever: true }] },
      channels: { plugins: [{ package: "pkg", typo: true, config: {} }] },
      providers: { openrouter: { typo: true } },
    })).toEqual(["channels.plugins[0].typo", "cron.jobs[0].retryForever", "providers.openrouter.typo"]);
  });

  it("keeps the committed schema generated from the current registry", () => {
    const root = repoRoot();
    const schema = readFileSync(join(root, "packages/app/schema/mono-agent.config.schema.json"), "utf8");
    expect(schema).toBe(`${JSON.stringify(buildMonoAgentConfigSchema(), null, 2)}\n`);
  });

  it("keeps the website-hosted schema byte-identical to the committed schema", () => {
    const root = repoRoot();
    const committed = readFileSync(join(root, "packages/app/schema/mono-agent.config.schema.json"));
    const hosted = readFileSync(join(root, "marketing/public/schema.json"));
    expect(
      hosted.equals(committed),
      "marketing/public/schema.json drifted from packages/app/schema/mono-agent.config.schema.json; run `pnpm run generate:config-reference`",
    ).toBe(true);
  });

  it("publishes the schema under its canonical mono-agent.dev URL", () => {
    expect(MONO_AGENT_CONFIG_SCHEMA_URL).toBe("https://mono-agent.dev/schema.json");
    const schema = buildMonoAgentConfigSchema() as { $id?: unknown };
    expect(schema.$id).toBe(MONO_AGENT_CONFIG_SCHEMA_URL);
    expect(buildGeneratedConfigReferenceMarkdown()).toContain(`Schema: \`${MONO_AGENT_CONFIG_SCHEMA_URL}\``);
  });

  it("keeps configs that reference the former raw GitHub schema URL valid", () => {
    const json = {
      $schema: LEGACY_RAW_GITHUB_SCHEMA_URL,
      runtime: { model: "openai-codex:gpt-5.5" },
      context: { identityPath: "./IDENTITY.md" },
    };
    const schema = buildMonoAgentConfigSchema() as SchemaNode;
    expect(schema.properties?.$schema).toEqual({ type: "string" });
    expect(findUnknownAppConfigPaths(json)).toEqual([]);
    expect(() => assertKnownAppConfigKeys(json)).not.toThrow();
    expect(() => resolveJsonMonoAgentConfig({ cwd: process.cwd(), json })).not.toThrow();
  });

  it("keeps every core field's inferred type aligned with the hand-written fidelity table", () => {
    const registryIds = Object.keys(CORE_CONFIG_FIELD_IDS).sort() as Array<keyof typeof CORE_CONFIG_FIELD_IDS>;
    const expectedIds = Object.keys(EXPECTED_CORE_FIELD_TYPES).sort();
    expect(expectedIds).toEqual(registryIds);

    const coreFields = allConfigReferenceFields().filter((field) =>
      Object.prototype.hasOwnProperty.call(CORE_CONFIG_FIELD_IDS, field.jsonPath),
    );
    expect(coreFields).toHaveLength(registryIds.length);
    const fieldsById = new Map(coreFields.map((field) => [field.jsonPath, field]));

    for (const id of registryIds) {
      const field = fieldsById.get(id);
      expect(field, `missing config reference field for ${id}`).toBeDefined();
      const expectedType = EXPECTED_CORE_FIELD_TYPES[id];
      expect(field?.type, `${id} inferred ConfigReferenceType`).toBe(expectedType);
      if (id === "artifacts.replyFiles.maxStorageBytes") {
        expect(schemaForField(field!).anyOf).toEqual([
          { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER }, { const: "unlimited" },
        ]);
      } else {
        expect(schemaForField(field!).type, `${id} generated JSON-Schema type`).toEqual(
          jsonSchemaTypeFor(expectedType),
        );
      }
    }
  });

  it("models required core keys and important numeric/object shapes in the schema", () => {
    const schema = buildMonoAgentConfigSchema() as SchemaNode;

    expect(schema.required).toEqual(["runtime", "context"]);
    expect(schemaNode(schema, "runtime").required).toEqual(["model"]);
    expect(schemaNode(schema, "context").required).toEqual(["identityPath"]);
    expect(schemaNode(schema, "concurrency", "maxConcurrentRuns").type).toBe("integer");
    expect(schemaNode(schema, "concurrency", "maxPendingRuns").type).toBe("integer");
    expect(schemaNode(schema, "interaction", "askUser", "timeoutMs").type).toEqual(["integer", "null"]);
    expect(schemaNode(schema, "memory", "embeddings", "circuitBreaker", "failureThreshold").type).toBe("integer");
    expect(schemaNode(schema, "cron", "jobs").items?.required).toEqual(["id", "expression", "prompt"]);
    expect(schemaNode(schema, "cron", "jobs").items?.properties?.preflight).toMatchObject({
      type: "array",
      minItems: 1,
      items: { type: "string", minLength: 1 },
    });
    expect(schemaNode(schema, "cron", "jobs").items?.properties?.preflightTimeoutMs).toMatchObject({
      type: "integer",
      minimum: 1,
      maximum: 60_000,
    });
    expect(schemaNode(schema, "cron", "preflight")).toMatchObject({
      type: "array",
      minItems: 1,
      items: { type: "string", minLength: 1 },
    });
    expect(schemaNode(schema, "cron", "preflightTimeoutMs")).toMatchObject({
      type: "integer",
      minimum: 1,
      maximum: 60_000,
    });
    expect(schemaNode(schema, "webhook", "endpoints").items?.required).toEqual(["path"]);
    expect(schemaNode(schema, "webhook", "endpoints").items?.properties?.maxRunMs).toMatchObject({
      type: "integer",
      minimum: 0,
      maximum: 86_400_000,
    });
    expect(schemaNode(schema, "agent", "name")).toMatchObject({
      type: "string",
      minLength: 1,
      maxLength: 80,
      pattern: "^[^\\u0000-\\u001f\\u007f]+$",
    });
    expect(schemaNode(schema, "runtime", "fallbacks").items?.required).toEqual(["model"]);
    expect(schemaNode(schema, "runtime", "fallbacks").items?.properties?.effort?.enum)
      .toEqual(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
    expect(schemaNode(schema, "runtime", "compaction", "enabled")).toMatchObject({
      type: "boolean",
      default: true,
    });
    expect(schemaNode(schema, "runtime", "compaction", "triggerRatio")).toMatchObject({
      type: "number",
      default: 0.95,
      minimum: 0.2,
      maximum: 0.95,
    });
    expect(schemaNode(schema, "runtime", "compaction", "maxInputTokens")).toMatchObject({
      type: "integer",
      default: 400_000,
      anyOf: [{ const: 0 }, { minimum: 32_000, maximum: 10_000_000 }],
    });
    expect(schemaNode(schema, "runtime", "compaction", "keepRecentTokens")).toMatchObject({
      type: "integer",
      minimum: 4_000,
      maximum: 200_000,
    });
    expect(schemaNode(schema, "runtime", "compaction", "summaryMaxTokens")).toMatchObject({
      type: "integer",
      description: expect.stringContaining("derives 8% of the effective window, clamped to 2,000-16,000 tokens"),
      minimum: 1_000,
      maximum: 64_000,
    });
    expect(schemaNode(schema, "runtime", "compaction", "minSavingsTokens")).toMatchObject({
      type: "integer",
      minimum: 0,
      maximum: 500_000,
    });
    expect(schemaNode(schema, "runtime", "compaction", "fixedOverheadEnabled")).toMatchObject({
      type: "boolean",
      default: true,
    });
    expect(schemaNode(schema, "runtime", "compaction", "contextWindowOverride")).toMatchObject({
      type: "integer",
      minimum: 32_000,
      maximum: 10_000_000,
    });
    expect(schemaNode(schema, "memory", "backend").enum).toEqual(["bujo"]);
    expect(schemaNode(schema, "memory", "supermemory")).toEqual({
      type: "object",
      deprecated: true,
      additionalProperties: false,
      properties: {},
      description: expect.stringContaining("Only an inert empty object is accepted"),
    });
    expect(schemaNode(schema, "memory", "mode").enum).toEqual(["lite", "journal", "bujo"]);
    expect(schemaNode(schema, "memory", "writeMode").enum).toEqual(["disabled", "append-host-summary", "capture"]);
    expect(schemaNode(schema, "memory", "embeddings", "provider").enum).toEqual(["ollama", "lmstudio", "openai"]);
    expect(schemaNode(schema, "memory", "llm", "provider").enum).toEqual(["ollama", "agent-host"]);
    expect(schemaNode(schema, "sandbox", "mode").enum).toEqual(["native", "off"]);
    expect(schemaNode(schema, "sandbox", "network", "mode").enum).toEqual(["none", "localhost", "allowlist"]);
    expect(schemaNode(schema, "sandbox", "fallback").enum).toEqual(["fail-closed", "unsafe-host-process"]);
    expect(schemaNode(schema, "providers", "piNative", "transport")).toMatchObject({
      type: "string",
      default: "auto",
      enum: ["auto", "sse", "websocket", "websocket-cached"],
    });
    expect(schemaNode(schema, "telegram", "groupMode")).toMatchObject({
      type: "string",
      default: "any",
      enum: ["any", "mention", "listen"],
    });
    expect(schemaNode(schema, "telegram", "stripMentionText")).toMatchObject({
      type: "boolean",
      default: true,
    });
    const slackMentionText = schemaNode(schema, "slack", "stripMentionText");
    expect(slackMentionText).toMatchObject({
      type: "boolean",
      description: expect.stringContaining("preserves one readable authenticated self-mention marker"),
    });
    expect(slackMentionText).not.toHaveProperty("default");
    for (const key of ["unfurlLinks", "unfurlMedia"] as const) {
      const unfurl = schemaNode(schema, "slack", key);
      expect(unfurl).toMatchObject({
        type: "boolean",
        examples: [false],
        description: expect.stringContaining("chat.postMessage"),
      });
      expect(unfurl).not.toHaveProperty("default");
    }
  });

  it("models durable continuations as a strict fixed-port host-owned block", () => {
    const schema = buildMonoAgentConfigSchema() as SchemaNode;
    const continuations = schemaNode(schema, "continuations");
    const port = schemaNode(continuations, "port");
    const routes = schemaNode(continuations, "namedRoutes") as SchemaNode & {
      readonly additionalProperties?: SchemaNode;
    };
    const detached = schemaNode(continuations, "detachedServices");

    expect((continuations as SchemaNode & { readonly additionalProperties?: boolean }).additionalProperties).toBe(false);
    expect(schemaNode(continuations, "host").enum).toEqual(["127.0.0.1", "::1", "localhost"]);
    expect(port).toMatchObject({ type: "integer", minimum: 1, maximum: 65_535, default: 4319 });
    expect(routes.additionalProperties?.oneOf).toHaveLength(3);
    expect(routes.additionalProperties?.oneOf?.[0]?.required).toEqual(["mode", "conversationId"]);
    expect(routes.additionalProperties?.oneOf?.[1]?.required).toEqual(["mode", "conversationId"]);
    expect(routes.additionalProperties?.oneOf?.[2]?.required).toEqual(["mode"]);
    expect(detached.items?.required).toEqual(["name", "tokenEnv"]);
  });

  it("models process jobs as a strict bounded owner-private block", () => {
    const schema = buildMonoAgentConfigSchema() as SchemaNode;
    const jobs = schemaNode(schema, "processJobs");
    const retention = schemaNode(jobs, "retention");

    expect((jobs as SchemaNode & { readonly additionalProperties?: boolean }).additionalProperties).toBe(false);
    expect((retention as SchemaNode & { readonly additionalProperties?: boolean }).additionalProperties).toBe(false);
    expect(schemaNode(jobs, "enabled")).toMatchObject({ type: "boolean", default: false });
    expect(schemaNode(jobs, "unsafeAllowUnprotectedState")).toMatchObject({ type: "boolean", default: false });
    expect(schemaNode(jobs, "maxConcurrent")).toMatchObject({ minimum: 1, maximum: 32, default: 8 });
    expect(schemaNode(jobs, "maxActivePerConversation")).toMatchObject({ maximum: 8, default: 4 });
    expect(schemaNode(jobs, "maxQueued")).toMatchObject({ maximum: 64, default: 8 });
    const runtimeCap = schemaNode(jobs, "maxRuntimeMs");
    expect(runtimeCap).toMatchObject({ type: "integer", minimum: 1, maximum: 86_400_000 });
    // Materializing a schema default would silently set a hard cap on native children.
    expect(runtimeCap).not.toHaveProperty("default");
    expect(schemaNode(jobs, "maxQueueAgeMs")).toMatchObject({ maximum: 3_600_000, default: 300_000 });
    expect(schemaNode(jobs, "maxOutputBytes")).toMatchObject({ maximum: 8_388_608, default: 1_048_576 });
    expect(schemaNode(jobs, "previewChars")).toMatchObject({ maximum: 8_000, default: 2_000 });
    expect(schemaNode(jobs, "maxChainDepth")).toMatchObject({ maximum: 64, default: 4 });
    expect(schemaNode(retention, "maxRecords")).toMatchObject({ maximum: 10_000, default: 1_000 });
    expect(schemaNode(retention, "maxAgeMs")).toMatchObject({ maximum: 2_592_000_000, default: 604_800_000 });
    expect(schemaNode(retention, "artifactMaxBytes")).toMatchObject({ maximum: 1_073_741_824, default: 268_435_456 });
  });

  it("models the strict built-in memory tier prerequisites and incompatibilities", () => {
    const schema = buildMonoAgentConfigSchema() as SchemaNode;
    const memory = schemaNode(schema, "memory");
    const lite = memoryTierRule(memory, "lite");
    const journal = memoryTierRule(memory, "journal");
    const bujo = memoryTierRule(memory, "bujo");

    expect(lite.if?.required).toBeUndefined();
    expect(rejectedMemoryProperties(lite)).toEqual(["embeddings", "llm", "consolidation", "capture"]);

    expect(journal.then?.required).toEqual(["embeddings"]);
    expect(journal.then?.properties?.embeddings?.minProperties).toBe(1);
    expect(rejectedMemoryProperties(journal)).toEqual(["llm", "consolidation", "capture"]);

    expect(bujo.then?.required).toEqual(["embeddings", "llm"]);
    expect(bujo.then?.properties?.embeddings?.minProperties).toBe(1);
    expect(bujo.then?.properties?.llm?.required).toEqual(["model"]);

    const capture = memory.allOf?.find((rule) => rule.if?.properties?.writeMode?.const === "capture");
    expect(capture?.if?.required).toEqual(["writeMode"]);
    expect(capture?.then).toMatchObject({
      required: ["mode"],
      properties: { mode: { const: "bujo" } },
    });
  });

  it("shares the runtime memory defaults with the schema and generated reference registry", () => {
    const fields = new Map(allConfigReferenceFields().map((field) => [field.jsonPath, field]));
    expect(fields.get("memory.mode")?.defaultValue).toBe("lite");
    expect(fields.get("memory.writeMode")?.defaultValue).toBe("disabled");
    expect(fields.get("memory.recallTool.enabled")?.defaultValue).toBe(true);

    const schema = buildMonoAgentConfigSchema() as SchemaNode;
    expect(schemaNode(schema, "memory", "mode").default).toBe("lite");
    expect(schemaNode(schema, "memory", "writeMode").default).toBe("disabled");
    expect(schemaNode(schema, "memory", "recallTool", "enabled").default).toBe(true);
  });

  it("requires a model for the strict, BuJo-only recall filter schema", () => {
    const schema = buildMonoAgentConfigSchema() as SchemaNode;
    const memory = schemaNode(schema, "memory");
    const filter = schemaNode(schema, "memory", "recall", "filter");
    expect(filter).toMatchObject({ type: "object", additionalProperties: false, required: ["model"], properties: {
      model: { type: "string", minLength: 1 }, effort: { default: "none" },
      timeoutMs: { type: "integer", minimum: 1, maximum: 10_000, default: 3000 },
    } });
    expect(filter).not.toHaveProperty("default");
    expect(memory.allOf).toContainEqual({
      if: { required: ["recall"], properties: { recall: { required: ["filter"], properties: { filter: {} } } } },
      then: { required: ["mode"], properties: { mode: { const: "bujo" } } },
    });
    expect(findUnknownAppConfigPaths({ memory: { recall: { filter: { model: "openai-codex:gpt-5.6-terra", typo: true } } } }))
      .toEqual(["memory.recall.filter.typo"]);
  });

  it("documents the default durable sessions root and its false opt-out", () => {
    const field = allConfigReferenceFields().find((entry) => entry.jsonPath === "runtime.session.root");
    expect(field).toMatchObject({ type: "string | false", defaultLabel: ".mono-agent/sessions (continuous)" });
    expect(field?.description).toMatch(/Set false to keep continuous sessions in memory only/u);
    const node = schemaNode(buildMonoAgentConfigSchema() as SchemaNode, "runtime", "session", "root");
    expect(node.type).toEqual(["string", "boolean"]);
    expect(node.anyOf).toEqual([{ type: "string", minLength: 1, pattern: "\\S" }, { const: false }]);
    expect(node.examples).toEqual(["./.mono-agent/sessions", false]);
  });

  it("leaves the browser command without a static default, so editors never pin it implicitly", () => {
    const field = allConfigReferenceFields().find((entry) => entry.jsonPath === "tools.web.fetch.browserCommand");
    expect(field).toMatchObject({ type: "string", defaultLabel: "service PATH, then verified app copy if available", example: "/opt/homebrew/bin/agent-browser" });
    expect(field).not.toHaveProperty("defaultValue");
    expect(field?.description).toMatch(/used exclusively when set, including the bare name agent-browser/u);
    expect(field?.description).toContain("Only a complete search with no entry allows the app's verified optional CLI");
    const node = schemaNode(buildMonoAgentConfigSchema() as SchemaNode, "tools", "web", "fetch", "browserCommand");
    // Materializing a schema default would turn an unset command into an explicit one.
    expect(node).not.toHaveProperty("default");
    expect(node).toMatchObject({ type: "string", examples: ["/opt/homebrew/bin/agent-browser"] });
    // The example must stay loader-valid and authored.
    expect(resolveJsonMonoAgentConfig({ cwd: "/repo", json: {
      runtime: { model: "pi:openai-codex:gpt-5.5" }, context: { identityPath: "IDENTITY.md" },
      tools: { web: { fetch: { browserCommand: field?.example as string } } },
    } }).tools.web?.fetch.browserCommand).toBe("/opt/homebrew/bin/agent-browser");
  });

  it("uses loader-valid examples for generated complex fields", () => {
    const cronJobs = allConfigReferenceFields().find((field) => field.jsonPath === "cron.jobs");
    expect(cronJobs?.example).toEqual([
      { id: "daily", expression: "0 8 * * *", prompt: "Summarize the overnight queue." },
    ]);

    const webhookEndpoints = allConfigReferenceFields().find((field) => field.jsonPath === "webhook.endpoints");
    expect(webhookEndpoints?.example).toEqual([
      { name: "triage", path: "/webhook/triage", prompt: "Triage this payload." },
    ]);

    const slackShortcuts = allConfigReferenceFields().find((field) => field.jsonPath === "slack.shortcuts");
    expect(slackShortcuts?.example).toEqual([
      { callbackId: "triage", prompt: "Prepare the daily support triage checklist.", channelId: "C0123" },
    ]);

    const slackHomeTab = allConfigReferenceFields().find((field) => field.jsonPath === "slack.homeTab");
    expect(slackHomeTab?.example).toEqual({
      enabled: true,
      headerText: "*Quick actions*",
      buttons: [
        { actionId: "triage", label: "Triage", prompt: "Triage today's requests.", channelId: "C0123" },
      ],
    });
  });

  it("does not advertise unsupported env-reference syntax for the webhook API key", () => {
    const webhookApiKey = allConfigReferenceFields().find(
      (field) => field.jsonPath === "webhook.apiKey",
    );
    expect(webhookApiKey?.example).toBe("set-via-MONO_AGENT_WEBHOOK_API_KEY");
    expect(String(webhookApiKey?.example)).not.toMatch(/^env:/u);

    const schema = buildMonoAgentConfigSchema() as SchemaNode;
    expect(schemaNode(schema, "webhook", "apiKey").examples).toEqual([
      "set-via-MONO_AGENT_WEBHOOK_API_KEY",
    ]);
  });

  it("keeps JSON-only Slack interaction config discoverable across canonical and consumer docs", () => {
    const root = repoRoot();
    const fields = allConfigReferenceFields().filter(
      (field) => field.jsonPath === "slack.shortcuts" || field.jsonPath === "slack.homeTab",
    );
    expect(fields.map((field) => [field.jsonPath, field.env])).toEqual([
      ["slack.shortcuts", "--"],
      ["slack.homeTab", "--"],
    ]);

    const surfaces = [
      "docs/channels/slack.md",
      "docs/reference/feature-registry.md",
      "docs/reference/feature-matrix.md",
      "packages/channel-slack/README.md",
      "packages/app/skills/mono-agent-composer/references/feature-coverage.md",
      "packages/app/skills/mono-agent-composer/references/config-blueprint.md",
    ];
    for (const surface of surfaces) {
      const contents = readFileSync(join(root, surface), "utf8");
      for (const field of fields) {
        expect(contents, `${surface} must mention ${field.jsonPath}`).toContain(field.jsonPath);
      }
    }
  });

  it("keeps the canonical Slack shortcuts and App Home examples loader-valid", async () => {
    const guide = readFileSync(join(repoRoot(), "docs/channels/slack.md"), "utf8");
    const jsonBlocks = [...guide.matchAll(/```json\n([\s\S]*?)\n```/g)].map((match) => match[1] ?? "");
    const loadExample = async (field: "shortcuts" | "homeTab") => {
      const source = jsonBlocks.find((block) => block.includes(`"${field}"`));
      expect(source, `Slack guide must include a JSON example for ${field}`).toBeDefined();
      return loadSlackAdapterConfig({
        env: {
          MONO_AGENT_SLACK_BOT_TOKEN: "test-bot-token",
          MONO_AGENT_SLACK_APP_TOKEN: "test-app-token",
        },
        json: JSON.parse(source ?? "{}"),
      });
    };

    const shortcuts = await loadExample("shortcuts");
    expect(shortcuts.shortcuts).toHaveLength(1);

    const homeTab = await loadExample("homeTab");
    expect(homeTab.homeTab).toMatchObject({ enabled: true });
    expect(homeTab.homeTab.buttons).toHaveLength(1);
  });

  it("keeps the committed generated config reference in sync", () => {
    const root = repoRoot();
    const reference = readFileSync(join(root, "docs/config/reference.md"), "utf8");
    expect(reference).toBe(buildGeneratedConfigReferenceMarkdown());
  });
});

function schemaNode(schema: SchemaNode, ...path: readonly string[]): SchemaNode {
  let current = schema;
  for (const segment of path) {
    const next = current.properties?.[segment];
    if (next === undefined) {
      throw new Error(`missing schema node ${path.join(".")}`);
    }
    current = next;
  }
  return current;
}

function jsonSchemaTypeFor(type: ConfigReferenceType): string | string[] {
  if (type === "string | object") return ["string", "object"];
  if (type === "string | string[]") return ["string", "array"];
  if (type === "string | false") return ["string", "boolean"];
  return type === "string[]" ? "array" : type;
}

function memoryTierRule(memory: SchemaNode, mode: string): SchemaNode {
  const rule = memory.allOf?.find((candidate) => candidate.if?.properties?.mode?.const === mode);
  if (rule === undefined) {
    throw new Error(`missing memory tier rule for ${mode}`);
  }
  expect(rule.if?.properties?.backend?.const).toBe("bujo");
  return rule;
}

function rejectedMemoryProperties(rule: SchemaNode): readonly string[] {
  return (rule.then?.not?.anyOf ?? []).map((candidate) => {
    if (candidate.required?.[0] !== undefined && candidate.required[0] !== "writeMode") {
      return candidate.required[0];
    }
    if (candidate.properties?.writeMode?.const === "capture") {
      return "capture";
    }
    throw new Error("unknown rejected memory schema shape");
  });
}

it.each(["", " ", "\t\n", "\u00a0", "children", "  children  "])("matches instance root schema and loader validation for %j", (root) => {
  const node = schemaNode(buildMonoAgentConfigSchema() as SchemaNode, "subagents", "instances", "root");
  const accepts = root.length >= Number(node.minLength) && new RegExp(String(node.pattern), "u").test(root);
  const load = () => resolveJsonMonoAgentConfig({ cwd: process.cwd(), json: {
    runtime: { model: "openai-codex:gpt-5.5" },
    context: { identityPath: "IDENTITY.md" },
    subagents: { enabled: true, instances: { root }, definitions: { version: 2, profiles: [] } },
  } });
  if (accepts) expect(load).not.toThrow();
  else expect(load).toThrow(/root/);
  expect(accepts).toBe(root.trim().length > 0);
});

it("continues to accept AskParent in global and profile deny policy", () => {
  const config = resolveJsonMonoAgentConfig({ cwd: process.cwd(), json: {
    runtime: { model: "openai-codex:gpt-5.5" },
    context: { identityPath: "IDENTITY.md" },
    tools: { disallowedTools: ["AskParent"] },
    subagents: { enabled: true, definitions: { version: 2, profiles: [{ name: "helper", description: "Help", prompt: "Help", native: { disallowedTools: ["AskParent"] } }] } },
  } });
  expect(config.tools.disallowedTools).toContain("AskParent");
  expect(config.subagents?.profiles[0]?.grant.native?.disallowedTools).toContain("AskParent");
});

it("keeps the Anthropic retention schema default aligned with config normalization", () => {
  const config = resolveJsonMonoAgentConfig({ cwd: process.cwd(), json: {
    runtime: { model: "anthropic:claude-sonnet-4-6" },
    context: { identityPath: "IDENTITY.md" },
  } });
  const node = schemaNode(buildMonoAgentConfigSchema() as SchemaNode, "providers", "piNative", "cacheRetention");
  expect(node.default).toBe("long");
  expect(node.default).toBe(config.providers?.piNative?.cacheRetention);
  expect(node.enum).toEqual(["short", "long"]);
});

it("accepts four-hour subagent timeouts and rejects one millisecond more", () => {
  const schema = buildMonoAgentConfigSchema() as SchemaNode;
  const subagents = schemaNode(schema, "subagents");
  expect(subagents.properties?.timeoutMs?.maximum).toBe(14_400_000);
  expect(subagents.properties?.definitions?.properties?.profiles?.items?.properties?.timeoutMs?.maximum).toBe(14_400_000);
  const load = (payload: object) => resolveJsonMonoAgentConfig({ cwd: process.cwd(), json: {
    runtime: { model: "openai-codex:gpt-5.5" }, context: { identityPath: "IDENTITY.md" }, subagents: { definitions: { version: 2, profiles: [] }, ...payload },
  } });
  const definition = (timeoutMs: number) => ({ name: "helper", description: "Help", prompt: "Help", timeoutMs });
  expect(load({ timeoutMs: 14_400_000 }).subagents?.timeoutMs).toBe(14_400_000);
  expect(() => load({ timeoutMs: 14_400_001 })).toThrow(/timeoutMs must be an integer between 1000 and 14400000/u);
  expect(load({ definitions: { version: 2, profiles: [definition(14_400_000)] } }).subagents?.profiles[0]?.timeoutMs).toBe(14_400_000);
  expect(() => load({ definitions: { version: 2, profiles: [definition(14_400_001)] } })).toThrow(/timeoutMs must be an integer between 1000 and 14400000/u);
});

it("keeps the subagent maxTurns loader ceilings aligned with the generated schema", () => {
  const subagents = schemaNode(buildMonoAgentConfigSchema() as SchemaNode, "subagents");
  const topMaximum = subagents.properties?.maxTurns?.maximum;
  const definitionMaximum = subagents.properties?.definitions?.properties?.profiles?.items?.properties?.native?.properties?.maxTurns?.maximum;
  const instancesMaximum = subagents.properties?.instances?.properties?.maxTurns?.maximum;
  if (typeof topMaximum !== "number") {
    throw new Error("missing schema maximum for subagents.maxTurns");
  }
  if (typeof definitionMaximum !== "number") {
    throw new Error("missing schema maximum for subagents.definitions.profiles[].native.maxTurns");
  }
  if (typeof instancesMaximum !== "number") {
    throw new Error("missing schema maximum for subagents.instances.maxTurns");
  }

  const loadSubagents = (payload: object) => () => resolveJsonMonoAgentConfig({
    cwd: process.cwd(),
    json: {
      runtime: { model: "openai-codex:gpt-5.5" },
      context: { identityPath: "IDENTITY.md" },
      subagents: { definitions: { version: 2, profiles: [] }, ...payload },
    },
  });
  const definition = (maxTurns: unknown) => ({
    name: "helper", description: "Help", prompt: "Help", native: { maxTurns },
  });

  expect(loadSubagents({ maxTurns: topMaximum })()).toMatchObject({ subagents: { maxTurns: topMaximum } });
  expect(loadSubagents({ maxTurns: topMaximum + 1 })).toThrow(
    `maxTurns must be an integer between 1 and ${topMaximum}`,
  );

  expect(loadSubagents({ definitions: { version: 2, profiles: [definition(definitionMaximum)] } })())
    .toMatchObject({ subagents: { profiles: [{ grant: { native: { maxTurns: definitionMaximum } } }] } });
  expect(loadSubagents({ definitions: { version: 2, profiles: [definition(definitionMaximum + 1)] } })).toThrow(
    `maxTurns must be an integer between 1 and ${definitionMaximum}`,
  );

  expect(loadSubagents({ instances: { maxTurns: instancesMaximum } })())
    .toMatchObject({ subagents: { instances: { maxTurns: instancesMaximum } } });
  expect(loadSubagents({ instances: { maxTurns: instancesMaximum + 1 } })).toThrow(
    `instances.maxTurns must be an integer between 1 and ${instancesMaximum}`,
  );
});

it("publishes switching prerequisites without a stopped-writer config acknowledgement", () => {
  const fields = allConfigReferenceFields();
  const enabled = fields.find((field) => field.jsonPath === "runtime.session.modelSwitch.enabled")!;
  expect(schemaForField(enabled)).toMatchObject({ type: "boolean", default: false });
  expect(JSON.stringify(buildMonoAgentConfigSchema())).not.toContain("olderWritersStopped");
  expect(enabled.description).toContain("Web");
});

it("publishes default-on recording and packs without paid upkeep or clearing settings", () => {
  const field = allConfigReferenceFields().find((f) => f.jsonPath === "runtime.session.continuity.enabled")!;
  expect(schemaForField(field)).toMatchObject({ type: "boolean", default: true });
  expect(field.description).toContain("History (said scope)");
  const pack = allConfigReferenceFields().find(f => f.jsonPath === "runtime.session.continuity.packEnabled")!;
  expect(schemaForField(pack)).toMatchObject({ type: "boolean", default: true });
  expect(findUnknownAppConfigPaths({ runtime: { session: { continuity: { packEnabled: false } } } })).toEqual([]);
  expect(findUnknownAppConfigPaths({ runtime: { session: { continuity: { enabled: true } } } })).toEqual([]);
  expect(findUnknownAppConfigPaths({ runtime: { session: { continuity: { maintenanceMode: "boundary" } } } }))
    .toContain("runtime.session.continuity.maintenanceMode");
});

it("describes the dynamic extraction default without adding a literal schema default", () => {
  const field = allConfigReferenceFields().find(field => field.jsonPath === "runtime.session.continuity.upkeep.extractionModel")!;
  expect(field.defaultLabel).toBe("conversation model");
  expect(schemaForField(field)).not.toHaveProperty("default");
});


it("advertises the independent parent outage window and its validated bounds", () => {
  const schema = buildMonoAgentConfigSchema();
  expect(schema).toMatchObject({ properties: { providers: { properties: { piNative: { properties: {
    requestRetryBudgetMs: { type: "integer", minimum: 0, maximum: 180_000, default: 120_000 },
  } } } } } });
  expect(findUnknownAppConfigPaths({ providers: { piNative: { requestRetryBudgetMs: 0 } } })).toEqual([]);
});
