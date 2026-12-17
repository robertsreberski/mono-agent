import type { JsonEnvFieldSpec, SettingsJsonValue } from "@mono-agent/contracts";
import { DEFAULT_AGENT_ATTACHMENT_MAX_BYTES, SUBAGENT_AGENT_DEFAULT } from "@mono-agent/contracts";
import {
  ALLOW_ALL_TOOLS,
  CORE_CONFIG_FIELD_IDS,
  EFFORT_LEVELS,
  MEMORY_BACKENDS,
  MEMORY_EMBEDDINGS_INSTRUCTIONS,
  MEMORY_EMBEDDINGS_PROVIDERS,
  MEMORY_LLM_PROVIDERS,
  MEMORY_MODES,
  MEMORY_WRITE_MODES,
  MonoAgentConfigError,
} from "@mono-agent/config";
import type { MonoAgentConfigJson } from "@mono-agent/config";
import { PI_TRANSPORTS } from "@mono-agent/turn/host/types";
import { SANDBOX_FALLBACKS, SANDBOX_MODES, SANDBOX_NETWORK_MODES } from "@mono-agent/turn/host/sandbox";
import { CRON_CONFIG_FIELDS } from "@mono-agent/trigger-cron";
import { OPENAI_API_CONFIG_FIELDS } from "@mono-agent/channel-openai-api";
import { TUI_CONFIG_FIELDS } from "@mono-agent/channel-operator";
import { SLACK_CONFIG_FIELDS } from "@mono-agent/channel-slack";
import { TELEGRAM_CONFIG_FIELDS } from "@mono-agent/channel-telegram";
import { WEBHOOK_CONFIG_FIELDS } from "@mono-agent/trigger-webhook";

/**
 * Canonical config schema URL, served as a static asset by the project website.
 * The generator mirrors `packages/app/schema/mono-agent.config.schema.json` to
 * `marketing/public/schema.json`. Configs that still reference the former raw
 * GitHub URL keep working: `$schema` accepts any string and the repository file
 * stays in place.
 */
export const MONO_AGENT_CONFIG_SCHEMA_URL = "https://mono-agent.dev/schema.json";

const CORE_FIELDS: readonly ConfigReferenceField[] = Object.keys(CORE_CONFIG_FIELD_IDS).map((jsonPath) =>
  referenceField({
    jsonPath,
    env: "--",
    type: inferType(jsonPath),
    defaultLabel: defaultLabelFor(jsonPath),
    defaultValue: defaultValueFor(jsonPath),
    example: exampleFor(jsonPath),
    description: descriptionFor(jsonPath),
  }),
);

const CHANNEL_FIELD_GROUPS: readonly (readonly JsonEnvFieldSpec[])[] = [
  TELEGRAM_CONFIG_FIELDS,
  SLACK_CONFIG_FIELDS,
  WEBHOOK_CONFIG_FIELDS,
  OPENAI_API_CONFIG_FIELDS,
  CRON_CONFIG_FIELDS,
  TUI_CONFIG_FIELDS,
];

const CHANNEL_FIELDS: readonly ConfigReferenceField[] = CHANNEL_FIELD_GROUPS.flatMap((fields) =>
  fields.map((field) =>
    referenceField({
      jsonPath: field.id,
      env: field.env,
      type: typeFromKind(field.kind, field.id),
      defaultLabel: defaultLabelFor(field.id),
      defaultValue: defaultValueFor(field.id),
      example: exampleFor(field.id),
      description: descriptionFor(field.id),
      secret: field.secret === true,
    }),
  ),
);

const PROCESS_JOBS_RUNTIME_DESCRIPTION = "Explicit hard runtime ceiling for all jobs (compiled cap 24 hours). Omit to keep the 30-minute ceiling for Bash/Exec and PeerAgent and let detached Agent/AgentManage use their bounded turn budget plus settlement.";

const APP_FIELDS: readonly ConfigReferenceField[] = [
  {
    jsonPath: "peers", env: "--", type: "object", defaultLabel: "none", defaultValue: {},
    example: { finance: { sourceId: "finance-ai" } },
    description: "Named local ACP peers for PeerAgent. Each sourceId must resolve to a running compatible mono-agent. Names and source IDs must be unique; this does not grant the peer owner approval.",
  },
  {
    jsonPath: "processJobs.enabled", env: "--", type: "boolean",
    defaultLabel: "false", defaultValue: false, example: true,
    description: "Enable Pi-native background execution for allowed Bash/Exec tools and configured persistent subagents (unsupported on Windows). Init selects native SRT by default with --background-jobs or --background-subagents.",
  },
  {
    jsonPath: "processJobs.unsafeAllowUnprotectedState", env: "--", type: "boolean",
    defaultLabel: "false", defaultValue: false, example: false,
    description: "Unsafe trusted-host opt-in: requires enabled ProcessJobs or retained state, explicit sandbox.mode=off, and Pi-only routes. Without SRT, commands run directly on the host and job state and the operator secret become model-accessible. In init, explicitly confirm the warning or pass --unsafe-background-without-srt with a background flag.",
  },
  {
    jsonPath: "processJobs.stateDir", env: "--", type: "string",
    defaultLabel: ".mono-agent/process-jobs", defaultValue: ".mono-agent/process-jobs", example: ".mono-agent/process-jobs",
    description: "Agent-root-confined owner-private process-job records and artifacts; must be disjoint from every restart --clear-sessions purge root.",
  },
  {
    jsonPath: "processJobs.maxConcurrent", env: "--", type: "integer",
    defaultLabel: "8", defaultValue: 8, example: 8,
    description: "Maximum simultaneously running process jobs (compiled cap 32).",
  },
  {
    jsonPath: "processJobs.maxActivePerConversation", env: "--", type: "integer",
    defaultLabel: "4", defaultValue: 4, example: 4,
    description: "Maximum simultaneously running or starting jobs per conversation (compiled cap 8); waiting jobs use the global queue. Nested child launches may borrow their running ancestor's conversation slot.",
  },
  {
    jsonPath: "processJobs.maxQueued", env: "--", type: "integer",
    defaultLabel: "8", defaultValue: 8, example: 8,
    description: "Maximum waiting process jobs globally, including jobs waiting on a conversation slot (compiled cap 64).",
  },
  {
    jsonPath: "processJobs.maxRuntimeMs", env: "--", type: "integer",
    defaultLabel: "1800000 for Bash/Exec and PeerAgent; requested budget plus settlement for native children", example: 1_800_000,
    description: PROCESS_JOBS_RUNTIME_DESCRIPTION,
  },
  {
    jsonPath: "processJobs.maxQueueAgeMs", env: "--", type: "integer",
    defaultLabel: "300000", defaultValue: 300_000, example: 300_000,
    description: "Maximum admission-to-spawn queue age (compiled cap one hour).",
  },
  {
    jsonPath: "processJobs.maxOutputBytes", env: "--", type: "integer",
    defaultLabel: "1048576", defaultValue: 1_048_576, example: 1_048_576,
    description: "Combined retained process-output ceiling (compiled cap 8 MiB).",
  },
  {
    jsonPath: "processJobs.previewChars", env: "--", type: "integer",
    defaultLabel: "2000", defaultValue: 2_000, example: 2_000,
    description: "Bound for redacted wake/operator output previews (compiled cap 8000; calls may narrow it).",
  },
  {
    jsonPath: "processJobs.maxChainDepth", env: "--", type: "integer",
    defaultLabel: "4", defaultValue: 4, example: 4,
    description: "Maximum host-owned background wake chain depth (compiled cap 64).",
  },
  {
    jsonPath: "processJobs.retention.maxRecords", env: "--", type: "integer",
    defaultLabel: "1000", defaultValue: 1_000, example: 1_000,
    description: "Maximum retained terminal process-job records (compiled cap 10000).",
  },
  {
    jsonPath: "processJobs.retention.maxAgeMs", env: "--", type: "integer",
    defaultLabel: "604800000", defaultValue: 604_800_000, example: 604_800_000,
    description: "Maximum terminal process-job record age (compiled cap 30 days).",
  },
  {
    jsonPath: "processJobs.retention.artifactMaxBytes", env: "--", type: "integer",
    defaultLabel: "268435456", defaultValue: 268_435_456, example: 268_435_456,
    description: "Aggregate retained terminal output artifact budget (compiled cap 1 GiB).",
  },
  {
    jsonPath: "interaction.bridge.host",
    env: "--",
    type: "string",
    defaultLabel: "127.0.0.1",
    defaultValue: "127.0.0.1",
    example: "127.0.0.1",
    description: "Bind host for the app-owned AskUser/tool-progress bridge. Defaults to loopback; keep it local because non-loopback values are not rejected.",
  },
  {
    jsonPath: "interaction.bridge.port",
    env: "--",
    type: "integer",
    defaultLabel: "0",
    defaultValue: 0,
    example: 0,
    description: "Bridge port. 0 chooses an ephemeral port.",
  },
  {
    jsonPath: "interaction.askUser.timeoutMs",
    env: "--",
    type: "integer",
    defaultLabel: "600000",
    defaultValue: 600_000,
    example: 600_000,
    nullable: true,
    description: "Maximum wait for one AskUser interaction (one to five questions); set null to disable automatic expiry.",
  },
  {
    jsonPath: "interaction.progress.enabled",
    env: "--",
    type: "boolean",
    defaultLabel: "true",
    defaultValue: true,
    example: true,
    description: "Whether tool progress posts are relayed to channel status messages.",
  },
  {
    jsonPath: "continuations.enabled",
    env: "--",
    type: "boolean",
    defaultLabel: "true",
    defaultValue: true,
    example: true,
    description: "Enables the host-owned durable continuation service when the block is configured.",
  },
  {
    jsonPath: "continuations.host",
    env: "--",
    type: "string",
    defaultLabel: "127.0.0.1",
    defaultValue: "127.0.0.1",
    example: "127.0.0.1",
    description: "Loopback bind host; non-loopback values are rejected.",
  },
  {
    jsonPath: "continuations.port",
    env: "--",
    type: "integer",
    defaultLabel: "4319",
    defaultValue: 4319,
    example: 4319,
    description: "Fixed loopback continuation service port (1-65535); persisted result/status URLs and the operator CLI remain valid across restarts.",
  },
  {
    jsonPath: "continuations.stateDir",
    env: "--",
    type: "string",
    defaultLabel: ".mono-agent/continuations",
    defaultValue: ".mono-agent/continuations",
    example: ".mono-agent/continuations",
    description: "Owner-only per-record continuation store and token-derivation secret.",
  },
  {
    jsonPath: "continuations.namedRoutes",
    env: "--",
    type: "object",
    defaultLabel: "{}",
    defaultValue: {},
    example: { verification: { mode: "capture", conversationId: "slack:D123" } },
    description: "Host-owned detached delivery policies: notify_if_actionable, capture, or silent.",
  },
  {
    jsonPath: "continuations.detachedServices",
    env: "--",
    type: "array",
    defaultLabel: "[]",
    defaultValue: [],
    example: [{ name: "work-control", tokenEnv: "WORK_CONTROL_CONTINUATION_TOKEN" }],
    description: "Detached service names and the environment variable holding each bearer; raw tokens never belong in config.",
  },
  {
    jsonPath: "continuations.limits.maxActiveRecords",
    env: "--",
    type: "integer",
    defaultLabel: "10000",
    defaultValue: 10_000,
    example: 10_000,
    description: "Global admission ceiling for non-terminal durable continuations.",
  },
  {
    jsonPath: "continuations.limits.maxActivePerOrigin",
    env: "--",
    type: "integer",
    defaultLabel: "500",
    defaultValue: 500,
    example: 500,
    description: "Admission ceiling for one immutable run or detached-route claim origin.",
  },
  {
    jsonPath: "continuations.limits.maxConcurrent",
    env: "--",
    type: "integer",
    defaultLabel: "16",
    defaultValue: 16,
    example: 16,
    description: "Maximum independently tracked continuation workers; one hung provider cannot occupy the whole service.",
  },
  {
    jsonPath: "continuations.limits.synthesisTimeoutMs",
    env: "--",
    type: "integer",
    defaultLabel: "600000",
    defaultValue: 600_000,
    example: 600_000,
    description: "Hard synthesis timeout; an ambiguous timeout is dead-lettered and never synthesized twice.",
  },
  {
    jsonPath: "continuations.limits.deliveryTimeoutMs",
    env: "--",
    type: "integer",
    defaultLabel: "120000",
    defaultValue: 120_000,
    example: 120_000,
    description: "Hard native-delivery and history-only commit timeout; ambiguous sends are never replayed automatically.",
  },
  {
    jsonPath: "continuations.limits.operatorPageSize",
    env: "--",
    type: "integer",
    defaultLabel: "100",
    defaultValue: 100,
    example: 100,
    description: "Maximum keyset-paginated records returned by one operator list request.",
  },
  {
    jsonPath: "continuations.retention.terminalMaxRecords",
    env: "--",
    type: "integer",
    defaultLabel: "50000",
    defaultValue: 50_000,
    example: 50_000,
    description: "Maximum retained terminal metadata/idempotency tombstones after payload compaction.",
  },
  {
    jsonPath: "continuations.retention.terminalMaxAgeMs",
    env: "--",
    type: "integer",
    defaultLabel: "31536000000",
    defaultValue: 31_536_000_000,
    example: 31_536_000_000,
    description: "Maximum age in milliseconds for terminal continuation tombstones.",
  },
  {
    jsonPath: "continuations.retention.capturedTextMaxRecords",
    env: "--",
    type: "integer",
    defaultLabel: "1000",
    defaultValue: 1_000,
    example: 1_000,
    description: "Maximum delivered capture continuations whose synthesized text remains retrievable.",
  },
  {
    jsonPath: "continuations.retention.capturedTextMaxAgeMs",
    env: "--",
    type: "integer",
    defaultLabel: "2592000000",
    defaultValue: 2_592_000_000,
    example: 2_592_000_000,
    description: "Maximum age in milliseconds for retained captured synthesis text.",
  },
  {
    jsonPath: "channels.plugins",
    env: "--",
    type: "array",
    defaultLabel: "[]",
    defaultValue: [],
    example: [{ package: "@mono-agent/channel-whatsapp", config: { enabled: true } }],
    description: "External channel plugin envelopes loaded by package name.",
  },
  {
    jsonPath: "cron.jobs",
    env: "MONO_AGENT_CRON_JOBS_JSON",
    type: "array",
    defaultLabel: "[]",
    defaultValue: [],
    example: [{ id: "daily", expression: "0 8 * * *", prompt: "Summarize the overnight queue." }],
    description: "Inline scheduled jobs. Folder-based cron jobs still merge from cron.dir.",
  },
  {
    jsonPath: "webhook.endpoints",
    env: "MONO_AGENT_WEBHOOK_ENDPOINTS_JSON",
    type: "array",
    defaultLabel: "[]",
    defaultValue: [],
    example: [{ name: "triage", path: "/webhook/triage", prompt: "Triage this payload." }],
    description: "Named webhook endpoints with per-endpoint prompt, model/effort, and maxRunMs overrides.",
  },
  {
    jsonPath: "slack.shortcuts",
    env: "--",
    type: "array",
    defaultLabel: "[]",
    defaultValue: [],
    example: [{ callbackId: "triage", prompt: "Prepare the daily support triage checklist.", channelId: "C0123" }],
    description: "JSON-only global/message Slack shortcut bindings; there is no environment-variable form.",
  },
  {
    jsonPath: "slack.homeTab",
    env: "--",
    type: "object",
    defaultLabel: "unset",
    example: {
      enabled: true,
      headerText: "*Quick actions*",
      buttons: [{ actionId: "triage", label: "Triage", prompt: "Triage today's requests.", channelId: "C0123" }],
    },
    description: "JSON-only Slack App Home configuration; enabled is optional (default false), buttons is optional (default []), and there is no environment-variable form.",
  },
  {
    jsonPath: "telegram.commands",
    env: "--",
    type: "array",
    defaultLabel: "[]",
    defaultValue: [],
    example: [{ command: "status", prompt: "Report current status." }],
    description: "Telegram command definitions handled by the Telegram adapter.",
  },
  {
    jsonPath: "telegram.topics",
    env: "--",
    type: "array",
    defaultLabel: "[]",
    defaultValue: [],
    example: [{ chatId: "-1001234567890", topicId: 12, groupMode: "any" }],
    description: "Per-forum-topic trigger overrides for allowlisted chats: `groupMode` is `inherit` (default), `any`, `mention`, or `listen`. The General topic follows `telegram.groupMode`; entries never widen the chat allowlist.",
  },
  {
    jsonPath: "telegram.reactions",
    env: "MONO_AGENT_TELEGRAM_REACTIONS",
    type: "object",
    defaultLabel: "unset",
    example: { working: true, done: true, error: true },
    description: "Telegram lifecycle reactions. The env override is boolean and toggles all states.",
  },
  {
    jsonPath: "telegram.quietHours",
    env: "--",
    type: "object",
    defaultLabel: "unset",
    example: { timezone: "UTC", start: "22:00", end: "07:00" },
    description: "Quiet-hours rules for Telegram notifications.",
  },
  {
    jsonPath: "telegram.sendTools.scope",
    env: "--",
    type: "string",
    defaultLabel: "unset",
    example: "producing-conversation",
    description: "Bind Telegram send tools to the chat, or forum topic, that produced the current run.",
  },
  {
    jsonPath: "telegram.sendTools.pathScope",
    env: "--",
    type: "string",
    defaultLabel: "unset",
    example: "run-output",
    description: "Confine Telegram path uploads to the current run output directory.",
  },
  {
    jsonPath: "telegram.projects.enabled",
    env: "--",
    type: "boolean",
    defaultLabel: "false",
    defaultValue: false,
    example: true,
    description: "Mirror each forum topic the bot sees (and a forum's General conversation) one way into a web-console project, record observations under `.mono-agent/telegram-topics-v1/`, inject the project's shared context into every turn there, and add `projectId` to the Telegram send tools. Needs a running web console (`mono-agent web run`); project tools on Telegram turns stay gated by `tools.allowedTools`.",
  },
];

interface ConfigReferenceField {
  readonly jsonPath: string;
  readonly env: string;
  readonly type: ConfigReferenceType;
  readonly defaultLabel: string;
  readonly defaultValue?: SettingsJsonValue;
  readonly example: SettingsJsonValue;
  readonly description: string;
  readonly secret?: boolean;
  readonly nullable?: boolean;
}

export type ConfigReferenceType = "string" | "number" | "integer" | "boolean" | "string[]" | "string | string[]" | "string | object" | "integer | unlimited" | "string | false" | "object" | "array";

interface JsonSchema {
  readonly [key: string]: unknown;
}

function referenceField(input: Omit<ConfigReferenceField, "defaultValue" | "secret"> & {
  readonly defaultValue?: SettingsJsonValue | undefined;
  readonly secret?: boolean | undefined;
}): ConfigReferenceField {
  return {
    jsonPath: input.jsonPath,
    env: input.env,
    type: input.type,
    defaultLabel: input.defaultLabel,
    example: input.example,
    description: input.description,
    ...(input.nullable === true ? { nullable: true } : {}),
    ...(input.defaultValue === undefined ? {} : { defaultValue: input.defaultValue }),
    ...(input.secret === true ? { secret: true } : {}),
  };
}

export function monoAgentConfigWithSchema(config: MonoAgentConfigJson): MonoAgentConfigJson {
  return { $schema: MONO_AGENT_CONFIG_SCHEMA_URL, ...config } as MonoAgentConfigJson;
}

export function allConfigReferenceFields(): readonly ConfigReferenceField[] {
  return [...CORE_FIELDS, ...APP_FIELDS, ...CHANNEL_FIELDS, {
    jsonPath: "tui.apiKey",
    env: "--",
    type: "string",
    defaultLabel: "ignored",
    example: "",
    description: "Deprecated and ignored, including MONO_AGENT_TUI_API_KEY. Operator routes are keyless; remove this obsolete setting when convenient.",
  }, {
    jsonPath: "monitors",
    env: "--",
    type: "object",
    defaultLabel: "unset",
    example: {},
    description: "Deprecated compatibility object. The whole object, including unknown nested keys, is accepted and ignored. Use background process jobs for finite work.",
  }];
}

export function buildMonoAgentConfigSchema(): JsonSchema {
  const root: Record<string, JsonSchema> = {};
  for (const field of allConfigReferenceFields()) {
    setSchemaPath(root, field.jsonPath.split("."), schemaForField(field));
  }
  setRequired(root, ["runtime"], ["model"]);
  setRequired(root, ["context"], ["identityPath"]);
  setMemoryTierSchema(root);
  setProcessJobsSchema(root);
  setContinuationSchema(root);
  setStructuredAppSchemas(root);
  setRemovedConfigSchemas(root);
  setSchemaPath(root, ["tools", "computerUse"], {
    type: "object", additionalProperties: false, required: ["backend"],
    properties: {
      backend: { type: "string", enum: ["cua-driver"] },
      command: { type: "string", minLength: 1, pattern: "^[^\\u0000-\\u001f\\u007f]+$" },
    },
    description: "Opt-in desktop control via a separately installed cua-driver. Permission modes/manifests are operator-owned, not configured here.",
  });
  setSchemaPath(root, ["channels", "plugins"], {
    type: "array",
    description: "External channel plugins loaded by package name.",
    items: {
      type: "object",
      additionalProperties: false,
      required: ["package"],
      properties: {
        package: { type: "string", description: "Package name exporting createChannelDriver(options)." },
        id: { type: "string", description: "Optional channel id override." },
        label: { type: "string", description: "Optional operator-facing label." },
        config: { type: "object", description: "Plugin-owned config payload.", additionalProperties: true },
      },
    },
  });
  root.peers = {
    type: "object",
    description: "Named local mono-agent ACP targets; only running compatible sources can be called.",
    propertyNames: { pattern: "^[a-z][a-z0-9-]{0,39}$" },
    additionalProperties: {
      type: "object", additionalProperties: false, required: ["sourceId"],
      properties: { sourceId: { type: "string", pattern: "^(?!.*\\.\\.)[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$" } },
    },
  };
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: MONO_AGENT_CONFIG_SCHEMA_URL,
    title: "mono-agent.config.json",
    type: "object",
    required: ["runtime", "context"],
    allOf: [{
      if: { required: ["runtime"], properties: { runtime: { required: ["session"], properties: {
        session: { required: ["modelSwitch"], properties: { modelSwitch: { required: ["enabled"], properties: { enabled: { const: true } } } } },
      } } } },
      then: { required: ["runtime"], properties: {
        runtime: { required: ["session"], properties: { session: { required: ["root"], properties: {
          root: { type: "string", minLength: 1, pattern: "\\S" },
          mode: { const: "continuous" },
        } } } },
      } },
    }, {
      if: { required: ["tools"], properties: { tools: { required: ["conversationSearch"], properties: {
        conversationSearch: { required: ["datedSnippets"], properties: { datedSnippets: { const: true } } },
      } } } },
      then: { required: ["memory"], properties: { memory: { required: ["mode"], properties: {
        mode: { const: "bujo" }, backend: { const: "bujo" },
      } } } },
    }],
    additionalProperties: false,
    properties: {
      $schema: { type: "string" },
      ...root,
    },
  };
}

function setProcessJobsSchema(root: Record<string, JsonSchema>): void {
  root.processJobs = {
    type: "object",
    additionalProperties: false,
    properties: {
      enabled: { type: "boolean", default: false },
      unsafeAllowUnprotectedState: { type: "boolean", default: false },
      stateDir: { type: "string", minLength: 1, default: ".mono-agent/process-jobs" },
      maxConcurrent: { type: "integer", minimum: 1, maximum: 32, default: 8 },
      maxActivePerConversation: { type: "integer", minimum: 1, maximum: 8, default: 4 },
      maxQueued: { type: "integer", minimum: 1, maximum: 64, default: 8 },
      maxRuntimeMs: { type: "integer", minimum: 1, maximum: 86_400_000, description: PROCESS_JOBS_RUNTIME_DESCRIPTION },
      maxQueueAgeMs: { type: "integer", minimum: 1, maximum: 3_600_000, default: 300_000 },
      maxOutputBytes: { type: "integer", minimum: 1, maximum: 8_388_608, default: 1_048_576 },
      previewChars: { type: "integer", minimum: 1, maximum: 8_000, default: 2_000 },
      maxChainDepth: { type: "integer", minimum: 1, maximum: 64, default: 4 },
      retention: {
        type: "object",
        additionalProperties: false,
        properties: {
          maxRecords: { type: "integer", minimum: 1, maximum: 10_000, default: 1_000 },
          maxAgeMs: { type: "integer", minimum: 1, maximum: 2_592_000_000, default: 604_800_000 },
          artifactMaxBytes: { type: "integer", minimum: 1, maximum: 1_073_741_824, default: 268_435_456 },
        },
      },
    },
  };
}

function setStructuredAppSchemas(root: Record<string, JsonSchema>): void {
  setSchemaPath(root, ["providers", "local"], {
    type: "array",
    items: providerEntrySchema(true),
  });
  const providersSchema = schemaAt(root, ["providers"]);
  if (providersSchema !== undefined) {
    // Provider ids are intentionally open because pi-ai and self-hosted
    // endpoints own that namespace. The entry itself remains typed and closed,
    // unlike plugin payloads whose complete nested shape is package-owned.
    (providersSchema as Record<string, unknown>).additionalProperties = providerEntrySchema(false);
  }
  setSchemaPath(root, ["cron", "jobs"], {
    type: "array",
    items: cronJobSchema(),
  });
  setSchemaPath(root, ["webhook", "endpoints"], {
    type: "array",
    items: webhookEndpointSchema(),
  });
  setSchemaPath(root, ["slack", "shortcuts"], {
    type: "array",
    items: slackActionSchema("callbackId", false),
  });
  setSchemaPath(root, ["slack", "homeTab"], {
    type: "object",
    additionalProperties: false,
    properties: {
      enabled: { type: "boolean" },
      headerText: { type: "string", minLength: 1 },
      buttons: {
        type: "array",
        items: slackActionSchema("actionId", true),
      },
    },
  });
  setSchemaPath(root, ["telegram", "commands"], {
    type: "array",
    items: {
      type: "object",
      additionalProperties: false,
      required: ["command", "description"],
      properties: {
        command: { type: "string", pattern: "^[a-z0-9_]{1,32}$" },
        description: { type: "string", minLength: 1, maxLength: 256 },
        prompt: { type: "string", minLength: 1 },
      },
    },
  });
  setSchemaPath(root, ["telegram", "topics"], {
    type: "array",
    items: {
      type: "object",
      additionalProperties: false,
      required: ["chatId", "topicId"],
      properties: {
        chatId: { oneOf: [{ type: "string", pattern: "^-?(0|[1-9][0-9]*)$" }, { type: "integer" }] },
        topicId: { type: "integer", minimum: 1 },
        groupMode: { enum: ["inherit", "any", "mention", "listen"] },
      },
    },
  });
  setSchemaPath(root, ["telegram", "reactions"], {
    oneOf: [
      { type: "boolean" },
      {
        type: "object",
        additionalProperties: false,
        properties: {
          working: { type: "boolean" },
          done: { type: "boolean" },
          error: { type: "boolean" },
        },
      },
    ],
  });
  setSchemaPath(root, ["telegram", "quietHours"], {
    type: "object",
    additionalProperties: false,
    required: ["start", "end", "timezone"],
    properties: {
      start: { type: "string", pattern: "^([01]\\d|2[0-3]):[0-5]\\d$" },
      end: { type: "string", pattern: "^([01]\\d|2[0-3]):[0-5]\\d$" },
      timezone: { type: "string", minLength: 1 },
    },
  });
}

function providerEntrySchema(includeId: boolean): JsonSchema {
  return {
    type: "object",
    additionalProperties: false,
    ...(includeId ? { required: ["id", "type"] } : {}),
    properties: {
      ...(includeId ? { id: { type: "string", minLength: 1 } } : {}),
      type: { enum: ["ollama", "lmstudio", "openai_compat"] },
      baseUrl: { type: "string" },
      enabled: { type: "boolean" },
      trustPublicUrl: { type: "boolean" },
      apiKey: { type: "string" },
      apiKeyEnv: { type: "string" },
      maxAdvertisedModels: { type: "integer", minimum: 1, maximum: 200, default: 100 },
      models: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["name"],
          properties: {
            name: { type: "string", minLength: 1 },
            alias: { type: "string", minLength: 1 },
            displayName: { type: "string", minLength: 1 },
            enabled: { type: "boolean" },
            capabilities: { type: "object", additionalProperties: true },
            pricing: { type: "object", additionalProperties: true },
          },
        },
      },
    },
  };
}

function cronJobSchema(): JsonSchema {
  return {
    type: "object",
    additionalProperties: false,
    required: ["id", "expression", "prompt"],
    properties: {
      id: { type: "string", minLength: 1 },
      enabled: { type: "boolean" },
      expression: { type: "string", minLength: 1 },
      timezone: { type: "string", minLength: 1 },
      prompt: { type: "string", minLength: 1 },
      conversationId: { type: "string", minLength: 1 },
      maxRunMs: { type: "integer", minimum: 1 },
      notify: { type: "boolean" },
      notifyConversationId: { type: "string", minLength: 1 },
      notifyFailureCooldownHours: { type: "integer", minimum: 1 },
      model: { type: "string", minLength: 1 },
      effort: { type: "string", minLength: 1 },
      preflight: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } },
      preflightTimeoutMs: { type: "integer", minimum: 1, maximum: 60_000 },
    },
  };
}

function webhookEndpointSchema(): JsonSchema {
  return {
    type: "object",
    additionalProperties: false,
    required: ["path"],
    properties: {
      name: { type: "string", minLength: 1 },
      path: { type: "string", minLength: 1 },
      mode: { enum: ["sync", "async"] },
      enabled: { type: "boolean" },
      prompt: { type: "string", minLength: 1 },
      notify: { type: "boolean" },
      notifyConversationId: { type: "string", minLength: 1 },
      model: { type: "string", minLength: 1 },
      effort: { type: "string", minLength: 1 },
      maxRunMs: { type: "integer", minimum: 0, maximum: 86_400_000 },
    },
  };
}

function slackActionSchema(idKey: "callbackId" | "actionId", requireLabel: boolean): JsonSchema {
  return {
    type: "object",
    additionalProperties: false,
    required: [idKey, ...(requireLabel ? ["label"] : []), "prompt"],
    properties: {
      [idKey]: { type: "string", minLength: 1 },
      ...(requireLabel ? { label: { type: "string", minLength: 1 } } : {}),
      prompt: { type: "string", minLength: 1 },
      channelId: { type: "string", minLength: 1 },
      ackText: { type: "string", minLength: 1 },
      threadReply: { type: "boolean" },
    },
  };
}

function setRemovedConfigSchemas(root: Record<string, JsonSchema>): void {
  setSchemaPath(root, ["tui", "apiKey"], {
    deprecated: true,
    description: "Deprecated and ignored. Operator endpoints no longer use an API key.",
  });
  root.observability = {
    type: "object",
    deprecated: true,
    additionalProperties: false,
    description: "First-party Phoenix/OTLP export was removed. Only this inert empty compatibility shape is accepted.",
    properties: {
      exporters: { type: "array", maxItems: 0 },
    },
  };
  root.monitors = {
    type: "object",
    deprecated: true,
    description: "Deprecated and ignored. Monitors were removed; use background process jobs for finite work.",
  };
  setSchemaPath(root, ["memory", "supermemory"], {
    type: "object",
    deprecated: true,
    additionalProperties: false,
    properties: {},
    description: "Retired Supermemory configuration. Only an inert empty object is accepted; remove this key.",
  });
  for (const key of ["reflection", "migration"] as const) {
    setSchemaPath(root, ["memory", key], {
      type: "object",
      deprecated: true,
      additionalProperties: true,
      description: `Removed memory.${key} settings are tolerated only to emit a migration warning.`,
    });
  }
}

function setContinuationSchema(root: Record<string, JsonSchema>): void {
  root.continuations = {
    type: "object",
    additionalProperties: false,
    properties: {
      enabled: {
        type: "boolean",
        default: true,
        description: "Enable the durable continuation service when continuation functionality is configured.",
      },
      host: {
        type: "string",
        enum: ["127.0.0.1", "::1", "localhost"],
        default: "127.0.0.1",
        description: "Loopback-only continuation service host.",
      },
      port: {
        type: "integer",
        minimum: 1,
        maximum: 65_535,
        default: 4319,
        description: "Fixed continuation service port; 0 is intentionally invalid.",
      },
      stateDir: {
        type: "string",
        minLength: 1,
        default: ".mono-agent/continuations",
        description: "Owner-only durable continuation state directory.",
      },
      namedRoutes: {
        type: "object",
        default: {},
        propertyNames: { minLength: 1, maxLength: 128 },
        additionalProperties: {
          oneOf: [
            continuationDestinationRouteSchema("notify_if_actionable"),
            continuationDestinationRouteSchema("capture"),
            {
              type: "object",
              additionalProperties: false,
              required: ["mode"],
              properties: { mode: { const: "silent" } },
            },
          ],
        },
      },
      detachedServices: {
        type: "array",
        default: [],
        uniqueItems: true,
        items: {
          type: "object",
          additionalProperties: false,
          required: ["name", "tokenEnv"],
          properties: {
            name: { type: "string", minLength: 1, maxLength: 128 },
            tokenEnv: { type: "string", pattern: "^[A-Z_][A-Z0-9_]*$" },
          },
        },
      },
      limits: {
        type: "object",
        additionalProperties: false,
        default: {},
        properties: {
          maxActiveRecords: { type: "integer", minimum: 1, maximum: 1_000_000, default: 10_000 },
          maxActivePerOrigin: { type: "integer", minimum: 1, maximum: 1_000_000, default: 500 },
          maxConcurrent: { type: "integer", minimum: 1, maximum: 256, default: 16 },
          synthesisTimeoutMs: { type: "integer", minimum: 1, maximum: 86_400_000, default: 600_000 },
          deliveryTimeoutMs: { type: "integer", minimum: 1, maximum: 86_400_000, default: 120_000 },
          operatorPageSize: { type: "integer", minimum: 1, maximum: 500, default: 100 },
        },
      },
      retention: {
        type: "object",
        additionalProperties: false,
        default: {},
        properties: {
          terminalMaxRecords: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER, default: 50_000 },
          terminalMaxAgeMs: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER, default: 31_536_000_000 },
          capturedTextMaxRecords: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER, default: 1_000 },
          capturedTextMaxAgeMs: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER, default: 2_592_000_000 },
        },
      },
    },
  };
}

function continuationDestinationRouteSchema(mode: "notify_if_actionable" | "capture"): JsonSchema {
  return {
    type: "object",
    additionalProperties: false,
    required: ["mode", "conversationId"],
    properties: {
      mode: { const: mode },
      conversationId: { type: "string", minLength: 1 },
    },
  };
}

function setMemoryTierSchema(root: Record<string, JsonSchema>): void {
  const memory = schemaAt(root, ["memory"]);
  if (memory === undefined) {
    return;
  }
  // An omitted backend means the built-in BuJo store, so these conditions
  // intentionally do not require `backend`. Explicit external backends bypass
  // the tier matrix because they own extraction and capture server-side.
  (memory as Record<string, unknown>).allOf = [
    memoryTierRule("lite", {
      not: {
        anyOf: [
          propertyPresentSchema("embeddings"),
          propertyPresentSchema("llm"),
          propertyPresentSchema("consolidation"),
          captureWriteModeSchema(),
        ],
      },
    }),
    memoryTierRule("journal", {
      required: ["embeddings"],
      properties: {
        embeddings: { type: "object", minProperties: 1 },
      },
      not: {
        anyOf: [
          propertyPresentSchema("llm"),
          propertyPresentSchema("consolidation"),
          captureWriteModeSchema(),
        ],
      },
    }),
    memoryTierRule("bujo", {
      required: ["embeddings", "llm"],
      properties: {
        embeddings: { type: "object", minProperties: 1 },
        llm: {
          type: "object",
          properties: { model: {} },
          required: ["model"],
        },
      },
    }),
    ...([["recall", "intentExpiry"], ["recall", "recency"], ["capture", "intentLifecycle"], ["profile", "enabled"]] as const).map(([key, field]): JsonSchema => ({
      if: { required: [key], properties: { [key]: { required: [field],
        properties: { [field]: { const: true } } } } },
      then: { required: ["mode"], properties: { mode: { const: "bujo" } } },
    })),
    {
      if: propertyPresentSchema("capture"),
      then: { properties: { mode: { const: "bujo" }, writeMode: { const: "capture" } }, required: ["mode", "writeMode"] },
    },
    {
      if: {
        properties: {
          backend: { const: "bujo" },
          writeMode: { const: "capture" },
        },
        required: ["writeMode"],
      },
      then: {
        properties: { mode: { const: "bujo" } },
        required: ["mode"],
      },
    },
  ];
}

function memoryTierRule(mode: "lite" | "journal" | "bujo", then: JsonSchema): JsonSchema {
  return {
    if: {
      properties: {
        backend: { const: "bujo" },
        mode: { const: mode },
      },
      ...(mode === "lite" ? {} : { required: ["mode"] }),
    },
    then,
  };
}

function captureWriteModeSchema(): JsonSchema {
  return {
    properties: { writeMode: { const: "capture" } },
    required: ["writeMode"],
  };
}

function propertyPresentSchema(property: string): JsonSchema {
  return {
    properties: { [property]: {} },
    required: [property],
  };
}

/** @coreScanRetained */
export function buildGeneratedConfigReferenceMarkdown(): string {
  const rows = allConfigReferenceFields()
    .slice()
    .sort((a, b) => a.jsonPath.localeCompare(b.jsonPath))
    .map((field) => `| \`${field.jsonPath}\` | \`${field.type}\` | \`${field.env}\` | ${escapeCell(field.defaultLabel)} | \`${jsonInline(field.example)}\` | ${escapeCell(field.description)} |`)
    .join("\n");
  return `---
title: "Generated config reference"
description: "Complete generated reference for mono-agent.config.json fields, environment overrides, defaults, examples, and plugin-channel envelopes."
sidebar:
  order: 4
---

This page is generated from the same config field registries that power \`mono-agent config\`, recipe output, and the JSON Schema. Do not edit this table by hand; run \`pnpm run generate:config-reference\`.

Schema: \`${MONO_AGENT_CONFIG_SCHEMA_URL}\`

| JSON key | Type | Env override | Default | Example | Notes |
| --- | --- | --- | --- | --- | --- |
${rows}

## Plugin channels

\`channels.plugins[]\` entries are intentionally open at \`config\`: the plugin package owns that nested payload. The host validates the plugin envelope (\`package\`, optional \`id\`, optional \`label\`, and \`config\`) and each loaded plugin reports its own config warnings.
`;
}

/** Return raw JSON paths that the generated schema would reject as unknown. */
export function findUnknownAppConfigPaths(json: object): readonly string[] {
  return [...unknownPathsForSchema(json, buildMonoAgentConfigSchema(), "")].sort();
}

/** Fail before config values are flattened so misspelled settings cannot be ignored. */
export function assertKnownAppConfigKeys(json: object): void {
  const paths = findUnknownAppConfigPaths(json);
  if (paths.length === 0) {
    return;
  }
  const message = `mono-agent.config.json contains unknown ${paths.length === 1 ? "key" : "keys"}: ${paths.join(", ")}. Remove or correct ${paths.length === 1 ? "it" : "them"}; unknown keys are not ignored.`;
  throw new MonoAgentConfigError("invalid_json", message, {
    path: paths[0],
    paths,
    reason: message,
  });
}

function unknownPathsForSchema(value: unknown, schema: JsonSchema, path: string): ReadonlySet<string> {
  let alternatives = Array.isArray(schema.oneOf) ? schema.oneOf.filter(isPlainObject) : [];
  // An array-or-object union (`subagents.definitions`) is checked against the
  // alternative of the value's own shape, so neither form hides unknown keys.
  if (alternatives.some((candidate) => candidate.type === "array") && alternatives.some((candidate) => candidate.type === "object")
    && (Array.isArray(value) || isPlainObject(value))) {
    alternatives = alternatives.filter((candidate) => candidate.type === (Array.isArray(value) ? "array" : "object"));
  }
  if (alternatives.length > 0) {
    const results = alternatives.map((candidate) => unknownPathsForSchema(value, candidate, path));
    if (results.length === 0) {
      return new Set();
    }
    return new Set([...results[0]!].filter((entry) => results.every((result) => result.has(entry))));
  }

  if (Array.isArray(value)) {
    const items = isPlainObject(schema.items) ? schema.items : undefined;
    if (items === undefined) {
      return new Set();
    }
    const paths = new Set<string>();
    value.forEach((entry, index) => {
      addAll(paths, unknownPathsForSchema(entry, items, `${path}[${index}]`));
    });
    return paths;
  }
  if (!isPlainObject(value)) {
    return new Set();
  }

  const properties = isPlainObject(schema.properties) ? schema.properties : {};
  const additional = schema.additionalProperties;
  const paths = new Set<string>();
  for (const [key, entry] of Object.entries(value)) {
    const entryPath = path.length === 0 ? key : `${path}.${key}`;
    const propertySchema = properties[key];
    if (isPlainObject(propertySchema)) {
      addAll(paths, unknownPathsForSchema(entry, propertySchema, entryPath));
    } else if (additional === false) {
      paths.add(entryPath);
    } else if (isPlainObject(additional)) {
      addAll(paths, unknownPathsForSchema(entry, additional, entryPath));
    }
  }
  return paths;
}

function addAll(target: Set<string>, source: ReadonlySet<string>): void {
  for (const value of source) {
    target.add(value);
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function setSchemaPath(root: Record<string, JsonSchema>, parts: readonly string[], schema: JsonSchema): void {
  const [head, ...tail] = parts;
  if (head === undefined) {
    return;
  }
  if (tail.length === 0) {
    root[head] = schema;
    return;
  }
  const existing = root[head];
  const objectSchema = isSchemaObject(existing) ? existing : { type: "object", additionalProperties: false, properties: {} };
  const properties = objectSchema.properties as Record<string, JsonSchema>;
  setSchemaPath(properties, tail, schema);
  root[head] = objectSchema;
}

function setRequired(root: Record<string, JsonSchema>, parts: readonly string[], required: readonly string[]): void {
  const schema = schemaAt(root, parts);
  if (schema !== undefined) {
    (schema as Record<string, unknown>).required = required;
  }
}

function schemaAt(root: Record<string, JsonSchema>, parts: readonly string[]): JsonSchema | undefined {
  const [head, ...tail] = parts;
  if (head === undefined) {
    return undefined;
  }
  const schema = root[head];
  if (schema === undefined || tail.length === 0) {
    return schema;
  }
  if (!isSchemaObject(schema)) {
    return undefined;
  }
  return schemaAt(schema.properties, tail);
}

function isSchemaObject(value: unknown): value is JsonSchema & { properties: Record<string, JsonSchema> } {
  return isPlainObject(value) && isPlainObject(value.properties);
}

function subagentDefinitionSchema(): JsonSchema {
  const namedAlias = { type: "string", pattern: "^[a-z0-9][a-z0-9-]{0,39}$" };
  return {
    type: "object",
    additionalProperties: false,
    required: ["name", "description"],
    if: { required: ["model"], properties: { model: { const: "@choices" } } },
    then: { required: ["modelChoices"], not: { anyOf: ["antigravityModel", "antigravityChoices", "antigravityDefault"].map((key) => ({ required: [key] })) },
      if: { properties: { modelChoices: { const: "@all" } } },
      then: { required: ["defaultModel"], not: { required: ["shareWithAntigravity"] } },
      else: { properties: { defaultModel: namedAlias }, if: { properties: { modelChoices: { type: "array", minItems: 2 } } }, then: { required: ["defaultModel"] } } },
    else: { not: { anyOf: ["modelChoices", "defaultModel", "shareWithAntigravity"].map((key) => ({ required: [key] })) } },
    properties: {
      name: { type: "string", pattern: "^[a-z0-9][a-z0-9-]*$" },
      description: { type: "string", minLength: 1 },
      prompt: { type: "string", minLength: 1 },
      promptPath: { type: "string", minLength: 1 },
      model: { ...modelSelectionSchema(), description: "A model reference, a { model, context1M } pin, (string only) a subagents.models choice name, or \"@choices\" for a policy for named saved choices, or \"@antigravity-cli\" to run this profile through the official Antigravity CLI." },
      effort: { type: "string", enum: EFFORT_LEVELS },
      modelChoices: { anyOf: [{ const: "@all" }, { type: "array", uniqueItems: true, minItems: 1, maxItems: 32, items: { type: "string", pattern: "^[a-z0-9][a-z0-9-]{0,39}$" } }],
        description: "With @choices only: an exact list, or @all for all current and future named approved models, including Antigravity CLI. At most 32 aliases." },
      defaultModel: { anyOf: [namedAlias, { const: SUBAGENT_AGENT_DEFAULT }], description: "One allowed alias, or @agent-default only with @all to use configured runtime.model on new starts that omit model. Required with @all or multiple listed choices." },
      shareWithAntigravity: { const: true, description: "Required for an exact list that includes Antigravity CLI. Omit for @all, which authorizes all approved models and permits sharing instructions, tasks, working folder and explicit handoffs with Google's agent if an Antigravity model is used." },
      antigravityModel: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$", description: "With model \"@antigravity-cli\": pin this one Antigravity model ID listed by ACP instead of approved model choices. An unknown ID fails the run." },
      antigravityMode: { type: "string", enum: ["auto", "accept-edits", "read-only", "skip-permissions"], default: "auto", description: "When Antigravity CLI is authorized: auto (requires confirmed Auto), accept-edits, read-only (requires saved denies for writes, commands, MCP and web actions) or skip-permissions (high risk, operator only, incompatible with required denies). Never chosen per call." },
      antigravityChoices: { type: "array", minItems: 1, maxItems: 32, uniqueItems: true, items: { type: "string", pattern: "^[a-z0-9][a-z0-9-]{0,39}$" }, description: "With model \"@antigravity-cli\": the Antigravity CLI model choice names (subagents.models) this profile may use; default all of them." },
      antigravityDefault: { type: "string", pattern: "^[a-z0-9][a-z0-9-]{0,39}$", description: "With model \"@antigravity-cli\": the model choice used when a call names none. Required when the profile can use several Antigravity CLI models; with one, that one." },
      allowedTools: { type: "array", items: { type: "string", minLength: 1 } },
      disallowedTools: { type: "array", items: { type: "string", minLength: 1 } },
      mcpServers: { type: "array", items: { type: "string", minLength: 1 } },
      maxTurns: { type: "integer", minimum: 1, maximum: 400 },
      timeoutMs: { type: "integer", minimum: 1_000, maximum: 14_400_000, description: "Override the global child turn budget for this profile." },
    },
  };
}

function modelSelectionSchema(): JsonSchema {
  return { type: ["string", "object"], anyOf: [
    { type: "string", minLength: 1 },
    { type: "object", additionalProperties: false, required: ["model"], properties: {
      model: { type: "string", minLength: 1 }, context1M: { type: "boolean", description: "Opt in to 1,000,000 tokens for eligible built-in GPT models; absent is off." },
    } },
  ] };
}

export function schemaForField(field: ConfigReferenceField): JsonSchema {
  if (field.jsonPath === "runtime.model") return { ...modelSelectionSchema(), description: field.description, examples: [field.example] };
  if (field.jsonPath === "artifacts.replyFiles.maxStorageBytes") return {
    description: field.description,
    examples: [field.example],
    default: 2_147_483_648,
    anyOf: [{ type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER }, { const: "unlimited" }],
  };
  if (field.jsonPath === "runtime.session.root") return {
    type: ["string", "boolean"],
    description: field.description,
    examples: [field.example, false],
    anyOf: [{ type: "string", minLength: 1, pattern: "\\S" }, { const: false }],
  };
  if (field.jsonPath === "artifacts.replyFiles.maxFileBytes") return {
    type: "integer", minimum: 1, maximum: DEFAULT_AGENT_ATTACHMENT_MAX_BYTES,
    default: DEFAULT_AGENT_ATTACHMENT_MAX_BYTES, description: field.description, examples: [field.example],
  };
  const schema: Record<string, unknown> = {
    description: field.description,
    examples: [field.example],
  };
  switch (field.type) {
    case "number":
      schema.type = "number";
      break;
    case "integer":
      schema.type = "integer";
      break;
    case "boolean":
      schema.type = "boolean";
      break;
    case "string | string[]":
      schema.type = ["string", "array"];
      break;
    case "string[]":
      schema.type = "array";
      schema.items = { type: "string" };
      break;
    case "array":
      schema.type = "array";
      schema.items = arrayItemSchemaForField(field);
      break;
    case "object":
      schema.type = "object";
      if (field.jsonPath === "subagents") {
        schema.additionalProperties = false;
        schema.properties = {
          enabled: { type: "boolean" },
          instances: { type: "object", additionalProperties: false, properties: {
            enabled: { type: "boolean", default: true },
            root: { type: "string", minLength: 1, pattern: "\\S", description: "Registry and child sessions root; defaults to <artifacts.dir>/../subagents." },
            maxPerConversation: { type: "integer", minimum: 1, maximum: 32, default: 8 },
            idleTtlMs: { type: "integer", minimum: 60_000, maximum: 604_800_000, default: 86_400_000 },
            maxTurns: { type: "integer", minimum: 1, maximum: 500, default: 60 },
          } },
          providerRetryBudgetMs: { type: "integer", minimum: 0, maximum: 180_000, default: 120_000 },
          maxConcurrent: { type: "integer", minimum: 1, maximum: 10 },
          maxPerTurn: { type: "integer", minimum: 1, maximum: 200 },
          timeoutMs: { type: "integer", minimum: 1_000, maximum: 14_400_000, description: "Child turn budget in milliseconds; defaults to four hours unless the profile overrides it." },
          antigravity: { type: "object", additionalProperties: false, description: "Antigravity CLI profiles: where agy is and which folders its children may work in. Edited only in this file.", properties: {
            command: { type: "string", minLength: 1, pattern: "^/", description: "Absolute path of the agy executable; absent searches the service PATH at each launch." },
            roots: { type: "array", minItems: 1, maxItems: 32, items: { type: "string", minLength: 1, pattern: "^/" }, description: "Absolute folders an Antigravity child may work in; defaults to runtime.workspace." },
            deny: { type: "array", maxItems: 64, items: { type: "string", pattern: "^(read_file|write_file|read_url|execute_url|download_url|command|mcp)\\([^()]{1,512}\\)$" }, description: "Required Antigravity rules. Every entry must already be in the service account’s saved CLI permissions.deny, along with read-only denies when applicable." },
          } },
          commandTimeoutMs: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER, default: 1_800_000, description: "Foreground Bash/Exec ceiling for every child in milliseconds; clamped to the child's remaining turn or process-job runtime." },
          maxTurns: { type: "integer", minimum: 1, maximum: 400 },
          models: {
            type: "array",
            items: { anyOf: [
              { type: "string", minLength: 1 },
              { type: "object", additionalProperties: false, required: ["model"], properties: {
                name: { type: "string", pattern: "^[a-z0-9][a-z0-9-]{0,39}$" },
                model: { type: "string", minLength: 1, description: "A model reference, or \"@antigravity-cli\" for an approved Antigravity CLI model (then name and antigravityModel are required)." },
                context1M: { type: "boolean" },
                antigravityModel: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$", description: "With model \"@antigravity-cli\": the exact ACP model ID, or with antigravityEfforts the model those efforts belong to." },
                antigravityEfforts: { type: "object", minProperties: 1, additionalProperties: false, propertyNames: { enum: ["none", "low", "medium", "high", "xhigh", "max"] },
                  patternProperties: { "^(none|low|medium|high|xhigh|max)$": { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$" } },
                  description: "With model \"@antigravity-cli\": the efforts ACP lists this model at, each mapped to the exact ACP model ID that runs it (for example { \"low\": \"gemini-4-hydrogen-low\" }). Capability only: a profile or call picks the effort." },
                label: { type: "string", minLength: 1, maxLength: 80, description: "With model \"@antigravity-cli\": display label." },
              } },
            ] },
          },
          definitions: {
            description: "Saved profiles: an array, or the opt-in object form { defaults, profiles } whose defaults apply to every profile. Earlier versions refuse the object form.",
            oneOf: [
              { type: "array", items: subagentDefinitionSchema() },
              { type: "object", additionalProperties: false, required: ["profiles"], properties: {
                defaults: { type: "object", additionalProperties: false, description: "Shared values for saved profiles only. A profile's own model, effort, allowedTools and mcpServers replace them; disallowedTools add up.", properties: {
                  model: { type: "string", minLength: 1, description: "A model reference or a subagents.models choice name." },
                  effort: { type: "string", enum: EFFORT_LEVELS },
                  allowedTools: { type: "array", items: { type: "string", minLength: 1 } },
                  disallowedTools: { type: "array", items: { type: "string", minLength: 1 } },
                  mcpServers: { type: "array", items: { type: "string", minLength: 1 } },
                } },
                profiles: { type: "array", items: subagentDefinitionSchema() },
              } },
            ],
          },
          inline: {
            type: "object",
            additionalProperties: false,
            properties: {
              enabled: { type: "boolean" },
              allowedTools: { type: "array", items: { type: "string", minLength: 1 } },
            },
          },
        };
      } else {
        schema.additionalProperties = true;
      }
      break;
    case "string":
    default:
      schema.type = "string";
      break;
  }
  if (field.nullable === true) {
    schema.type = [schema.type, "null"];
  }
  if (field.defaultValue !== undefined) {
    schema.default = field.defaultValue;
  }
  if (field.jsonPath === "agent.name") {
    schema.minLength = 1;
    schema.maxLength = 80;
    schema.pattern = "^[^\\u0000-\\u001f\\u007f]+$";

  } else if (field.jsonPath === "runtime.compaction.effort") {
    schema.enum = ["auto", ...EFFORT_LEVELS];
  } else if (field.jsonPath === "runtime.compaction.maxInputTokens") {
    // 0 is the explicit opt-out; any other value must be a usable ceiling.
    schema.anyOf = [{ const: 0 }, { minimum: 32_000, maximum: 10_000_000 }];
  } else if (field.jsonPath === "runtime.effort") {
    schema.enum = EFFORT_LEVELS;
  } else if (field.jsonPath === "memory.backend") {
    schema.enum = MEMORY_BACKENDS;
  } else if (field.jsonPath === "memory.mode") {
    schema.enum = MEMORY_MODES;
  } else if (field.jsonPath === "memory.writeMode") {
    schema.enum = MEMORY_WRITE_MODES;
  } else if (field.jsonPath === "memory.capture.focus") {
    schema.minLength = 1;
    schema.maxLength = 2048;
  } else if (field.jsonPath === "memory.capture.reconcileModel") {
    schema.minLength = 1;
  } else if (field.jsonPath === "memory.capture.only") {
    schema.maxItems = 3;
    schema.uniqueItems = true;
    schema.items = { type: "string", enum: ["fact", "preference", "lesson"] };
  } else if (field.jsonPath === "memory.embeddings.provider") {
    schema.enum = MEMORY_EMBEDDINGS_PROVIDERS;
  } else if (field.jsonPath === "memory.embeddings.instructions") {
    schema.enum = MEMORY_EMBEDDINGS_INSTRUCTIONS;
  } else if (field.jsonPath === "memory.llm.provider") {
    schema.enum = MEMORY_LLM_PROVIDERS;
  } else if (field.jsonPath === "sandbox.mode") {
    schema.enum = SANDBOX_MODES;
  } else if (field.jsonPath === "sandbox.network.mode") {
    // SRT 0.0.64 cannot enforce `all`; deliberate unrestricted execution is
    // represented by sandbox.mode=off rather than a pretend sandbox policy.
    schema.enum = SANDBOX_NETWORK_MODES.filter((mode) => mode !== "all");
  } else if (field.jsonPath === "sandbox.fallback") {
    schema.enum = SANDBOX_FALLBACKS;
  } else if (field.jsonPath === "providers.piNative.cacheRetention") {
    schema.enum = ["short", "long"];
  } else if (field.jsonPath === "providers.piNative.transport") {
    schema.enum = PI_TRANSPORTS;
  } else if (field.jsonPath === "tools.web.coordination") {
    schema.enum = ["process", "host"];
  } else if (field.jsonPath === "tools.web.search.backend" || field.jsonPath === "tools.web.fetch.provider") {
    const names = field.jsonPath === "tools.web.search.backend"
      ? ["searxng", "ollama", "codex", "keyless", "duckduckgo", "startpage", "parallel", "local"] : ["local", "parallel"];
    schema.anyOf = [{ type: "string", enum: names }, { type: "array", minItems: 1, uniqueItems: true, items: { type: "string", enum: names } }];
  } else if (field.jsonPath === "tools.web.fetch.render") {
    schema.enum = ["never", "auto"];
  } else if (field.jsonPath === "telegram.groupMode") {
    schema.enum = ["any", "mention", "listen"];
  } else if (field.jsonPath === "telegram.sendTools.scope") {
    schema.enum = ["producing-conversation"];
  } else if (field.jsonPath === "telegram.sendTools.pathScope") {
    schema.enum = ["run-output"];
  }
  const numericBounds: Record<string, { readonly minimum: number; readonly maximum: number }> = {
    "runtime.compaction.triggerRatio": { minimum: 0.2, maximum: 0.95 },
    "runtime.compaction.keepRecentTokens": { minimum: 4_000, maximum: 200_000 },
    "runtime.compaction.summaryMaxTokens": { minimum: 1_000, maximum: 64_000 },
    "runtime.compaction.failureCooldownMs": { minimum: 0, maximum: 86_400_000 },
    "runtime.compaction.minSavingsTokens": { minimum: 0, maximum: 500_000 },
    "runtime.compaction.contextWindowOverride": { minimum: 32_000, maximum: 10_000_000 },
    "providers.piNative.requestRetryBudgetMs": { minimum: 0, maximum: 180_000 },
    "runtime.retry.primaryAttempts": { minimum: 1, maximum: 10 },
    "runtime.retry.backoffMs": { minimum: 0, maximum: 60_000 },
    "runtime.retry.maxBackoffMs": { minimum: 0, maximum: 300_000 },
    "cron.preflightTimeoutMs": { minimum: 1, maximum: 60_000 },
    "tools.web.search.maxRequestsPerRun": { minimum: 1, maximum: 20 },
  };
  const bounds = numericBounds[field.jsonPath];
  if (bounds !== undefined) {
    schema.minimum = bounds.minimum;
    schema.maximum = bounds.maximum;
  }
  if (field.jsonPath === "cron.preflight") {
    schema.type = "array";
    schema.minItems = 1;
    schema.items = { type: "string", minLength: 1 };
  }
  if (field.jsonPath === "tools.mcpRequestContextServers") {
    schema.uniqueItems = true;
    schema.items = { type: "string", minLength: 1 };
  }
  return schema;
}

function arrayItemSchemaForField(field: ConfigReferenceField): JsonSchema {
  if (field.jsonPath === "runtime.fallbacks") {
    return {
      type: "object",
      additionalProperties: false,
      required: ["model"],
      properties: {
        model: { type: "string", minLength: 1 },
        context1M: { type: "boolean" },
        effort: { type: "string", enum: EFFORT_LEVELS },
        attempts: { type: "integer", minimum: 1, maximum: 10 },
      },
    };
  }
  if (field.jsonPath === "cron.jobs") {
    return {
      type: "object",
      additionalProperties: true,
      required: ["id", "expression", "prompt"],
      properties: {
        id: { type: "string" },
        enabled: { type: "boolean" },
        expression: { type: "string" },
        timezone: { type: "string" },
        prompt: { type: "string" },
        conversationId: { type: "string" },
        maxRunMs: { type: "integer" },
        notify: { type: "boolean" },
        notifyConversationId: { type: "string" },
        notifyFailureCooldownHours: { type: "integer" },
        model: { type: "string" },
        effort: { type: "string" },
        preflight: { type: "array", items: { type: "string" } },
        preflightTimeoutMs: { type: "integer" },
      },
    };
  }
  if (field.jsonPath === "webhook.endpoints") {
    return {
      type: "object",
      additionalProperties: true,
      required: ["path"],
      properties: {
        name: { type: "string" },
        path: { type: "string" },
        mode: { enum: ["sync", "async"] },
        enabled: { type: "boolean" },
        prompt: { type: "string" },
        notify: { type: "boolean" },
        notifyConversationId: { type: "string" },
        model: { type: "string" },
        effort: { type: "string" },
        maxRunMs: { type: "integer", minimum: 0, maximum: 86_400_000 },
      },
    };
  }
  return { type: "object", additionalProperties: true };
}

function typeFromKind(kind: JsonEnvFieldSpec["kind"], id: string): ConfigReferenceType {
  if (kind === "boolean") {
    return "boolean";
  }
  if (kind === "integer") {
    return "integer";
  }
  if (kind === "csv") {
    return "string[]";
  }
  return inferType(id);
}

function inferType(id: string): ConfigReferenceType {
  if (id === "tools.conversationSearch.datedSnippets" || id === "tools.conversationRead.enabled") return "boolean";
  if (id === "runtime.model") return "string | object";
  if (id === "artifacts.replyFiles.maxStorageBytes") return "integer | unlimited";
  if (id === "runtime.session.root") return "string | false";
  if (id === "tools.web.search.backend" || id === "tools.web.fetch.provider") return "string | string[]";
  if (id === "runtime.fallbacks") {
    return "array";
  }
  if (id === "subagents") {
    return "object";
  }
  if (id === "providers") {
    return "object";
  }
  if (id === "providers.piNative.transport") {
    return "string";
  }
  if (id === "runtime.compaction.triggerRatio") {
    return "number";
  }
  if ([
    "runtime.compaction.maxInputTokens",
    "runtime.compaction.keepRecentTokens",
    "runtime.compaction.summaryMaxTokens",
    "runtime.compaction.minSavingsTokens",
    "runtime.compaction.contextWindowOverride",
  ].includes(id)) {
    return "integer";
  }
  if (id === "memory.recall.intentExpiry" || id === "memory.recall.recency" || id === "memory.capture.intentLifecycle" || id === "memory.profile.enabled") return "boolean";
  if (id === "memory.capture.cron" || id === "memory.capture.webhook") return "boolean";
  if (id === "providers.piNative.promptCacheDiagnostics") return "boolean";
  if (id === "runtime.compaction.fixedOverheadEnabled") {
    return "boolean";
  }
  if (id === "tools.web.search.maxRequestsPerRun") return "integer";
  if (id === "cron.preflight" || id === "memory.capture.only") return "string[]";
  if (id.endsWith("Models") || id.endsWith("Tools") || id.endsWith("Servers") || id.endsWith("Roots") || id.endsWith("allowlist") || id.endsWith("denyWrite") || id.endsWith("selectedSkills") || id.endsWith("Ids") || id.endsWith("Aliases")) {
    return "string[]";
  }
  if (id === "runtime.session.continuity.ledgerEnabled" || id === "runtime.session.continuity.upkeep.requireRequestCap" || id === "runtime.session.continuity.packEnabled" || id.endsWith("enabled") || id.endsWith("allowAllChats") || id.endsWith("allowAllChannels") || id.endsWith("allowNonLoopback") || id.endsWith("trustPublicUrl") || id.endsWith("dryRun") || id.endsWith("globalDiscovery") || id.endsWith("rolloverNotice") || id.endsWith("isolateProactive") || id.endsWith("unsafeAllowHostProcess") || id.endsWith("trace")) {
    return "boolean";
  }
  if (/(Ms|Bytes|Count|Days|Turns|Retries|Attempts|Delay|port|dim|threshold|Hours|Runs)$/iu.test(id) || id.endsWith(".port")) {
    return "integer";
  }
  return "string";
}

function defaultLabelFor(id: string): string {
  if (id === "runtime.session.continuity.upkeep.extractionModel") return "conversation model";
  if ([
    "runtime.compaction.keepRecentTokens",
    "runtime.compaction.summaryMaxTokens",
    "runtime.compaction.minSavingsTokens",
  ].includes(id)) {
    return "adaptive by model";
  }
  if (id === "runtime.compaction.contextWindowOverride") {
    return "auto-detected";
  }
  if (id === "runtime.session.root") return ".mono-agent/sessions (continuous)";
  // Deliberately no static default: a materialized value would pin the command.
  if (id === "tools.web.fetch.browserCommand") return "service PATH, then verified app copy if available";
  if (id === "slack.stripMentionText") {
    return "preserve";
  }
  const value = defaultValueFor(id);
  if (value !== undefined) {
    return jsonInline(value);
  }
  if (id === "runtime.model" || id === "context.identityPath") {
    return "required";
  }
  return "unset";
}

function defaultValueFor(id: string): SettingsJsonValue | undefined {
  const defaults: Record<string, SettingsJsonValue> = {
    "tools.conversationSearch.datedSnippets": false,
    "tools.conversationRead.enabled": false,
    "runtime.fallbacks": [],
    subagents: { enabled: false },
    "slack.resolveUserNames": true,
    "slack.resolveChannelNames": true,
    "slack.threadContext.enabled": true,
    "slack.threadContext.maxMessages": 15,
    "slack.threadContext.requestLimit": 15,
    "slack.threadContext.timeoutMs": 4000,
    "slack.threadContext.includeBotMessages": true,
    "runtime.retry.primaryAttempts": 2,
    "runtime.retry.backoffMs": 1_000,
    "runtime.retry.maxBackoffMs": 15_000,
    "runtime.compaction.enabled": true,
    "runtime.compaction.effort": "auto",
    "runtime.compaction.failureCooldownMs": 900000,
    "runtime.compaction.triggerRatio": 0.95,
    "runtime.compaction.maxInputTokens": 400_000,
    "runtime.compaction.fixedOverheadEnabled": true,
    "runtime.workspace": ".",
    "runtime.session.mode": "continuous",
    "runtime.session.idleTimeoutMs": 1_800_000,
    "runtime.session.rollover": "none",
    "runtime.session.rolloverNotice": false,
    "runtime.session.isolateProactive": false,
    "runtime.session.modelSwitch.enabled": false,
    "runtime.session.continuity.enabled": true,
    "runtime.session.continuity.packEnabled": true,
    "runtime.session.continuity.ledgerEnabled": false,
    "runtime.session.continuity.upkeep.enabled": false,
    "runtime.session.continuity.upkeep.requireRequestCap": false,
    "context.selectedSkills": [],
    "context.skillMaxBytes": 48_000,
    "context.skillDisclosure": "full",
    "memory.backend": "bujo",
    "memory.mode": "lite",
    "memory.maxBytes": 64_000,
    "memory.writeMode": "disabled",
    "memory.embeddings.timeoutMs": 10_000,
    "memory.embeddings.instructions": "auto",
    "memory.embeddings.circuitBreaker.failureThreshold": 3,
    "memory.embeddings.circuitBreaker.cooldownMs": 30_000,
    "memory.llm.trace": true,
    "memory.llm.timeoutMs": 60_000,
    "memory.recallTool.enabled": true,
    "memory.recall.intentExpiry": false,
    "memory.recall.recency": false,
    "memory.capture.intentLifecycle": false,
    "memory.profile.enabled": false,
  "memory.rememberTool.enabled": true,
    "memory.consolidation.enabled": true,
    "memory.consolidation.cron": "0 */2 * * *",
    "tools.allowedTools": [ALLOW_ALL_TOOLS],
    "tools.disallowedTools": [],
    "tools.mcpRequestContextServers": [],
    "tools.mcpCallTimeoutMs": 120_000,
    "tools.mcpCallMaxTotalTimeoutMs": 2_700_000,
    "tools.web.coordination": "process",
    "tools.web.search.backend": ["parallel", "ollama"],
    "tools.web.fetch.provider": "local",
    "tools.web.search.maxRequestsPerRun": 4,
    "tools.web.search.ollama.baseUrl": "http://127.0.0.1:11434",
    "tools.web.search.ollama.trustPublicUrl": false,
    "tools.web.search.codex.model": "gpt-5.6-luna",
    "tools.web.fetch.render": "never",
    "sandbox.network.mode": "none",
    "sandbox.fallback": "fail-closed",
    "sandbox.unsafeAllowHostProcess": false,
    "artifacts.dir": ".mono-agent/artifacts",
    "artifacts.replyFiles.maxStorageBytes": 2_147_483_648,
    "artifacts.replyFiles.maxFileBytes": DEFAULT_AGENT_ATTACHMENT_MAX_BYTES,
    "artifacts.retention.maxAgeDays": 365,
    "artifacts.retention.maxCount": 50_000,
    "artifacts.retention.dryRun": false,
    "artifacts.memoryRetention.maxAgeDays": 7,
    "artifacts.memoryRetention.maxCount": 5_000,
    "artifacts.memoryRetention.dryRun": false,
    "traceability.registryDir": ".mono-agent/trace-sources",
    "traceability.heartbeatMs": 10_000,
    "traceability.staleAfterMs": 30_000,
    "traceability.globalDiscovery": true,
    "providers.piNative.promptCacheDiagnostics": false,
    "providers.piNative.cacheRetention": "long",
    "providers.piNative.piMaxRetries": 2,
    "providers.piNative.maxRetryDelayMs": 60_000,
    "providers.piNative.requestRetryBudgetMs": 120_000,
    "providers.piNative.transport": "auto",
    "telegram.enabled": false,
    "telegram.allowAllChats": false,
    "telegram.groupMode": "any",
    "telegram.stripMentionText": true,
    "slack.enabled": false,
    "slack.allowAllChannels": false,
    "webhook.enabled": false,
    "webhook.host": "127.0.0.1",
    "webhook.port": 0,
    "webhook.path": "/webhook/invoke",
    "webhook.dir": "webhook",
    "webhook.defaultMode": "sync",
    "webhook.retentionMs": 300_000,
    "webhook.maxStoredRequests": 100,
    "webhook.maxAttachmentBytes": DEFAULT_AGENT_ATTACHMENT_MAX_BYTES,
    "cron.operatorActions.enabled": false,
    "cron.enabled": false,
    "cron.dir": "cron",
    "cron.timezone": "UTC",
    "cron.notify": false,
    "cron.notifyFailureCooldownHours": 6,
    "cron.preflightTimeoutMs": 5_000,
    "openaiApi.enabled": false,
    "openaiApi.host": "127.0.0.1",
    "openaiApi.port": 0,
    "openaiApi.basePath": "/v1",
    "openaiApi.allowNonLoopback": false,
    "openaiApi.modelId": "agent",
    "tui.enabled": true,
    "tui.host": "127.0.0.1",
    "tui.port": 0,
    "tui.basePath": "/gui",
    "tui.allowNonLoopback": false,
    "tui.requestToolEnvironment.allowedKeys": [],
    "tui.requestToolEnvironment.allowPathPrepend": false,
  };
  return defaults[id];
}

function exampleFor(id: string): SettingsJsonValue {
  const examples: Record<string, SettingsJsonValue> = {
    "artifacts.replyFiles.maxStorageBytes": "unlimited",
    "runtime.session.root": "./.mono-agent/sessions",
    "tools.web.fetch.browserCommand": "/opt/homebrew/bin/agent-browser",
    "providers.piNative.cacheRetention": "long",
    "agent.name": "Research Partner",
    "runtime.model": { model: "openai-codex:gpt-6.1-sol", context1M: true },
    "runtime.session.continuity.upkeep.extractionModel": "openai:gpt-4o-mini",
    "runtime.fallbacks": [
      { model: "openai-codex:gpt-5.6-sol" },
      { model: "anthropic:claude-sonnet-4-6", effort: "high" },
    ],
    subagents: {
      enabled: true,
      maxConcurrent: 5,
      instances: { enabled: true, maxPerConversation: 8, idleTtlMs: 86_400_000, maxTurns: 60 },
      models: [{ name: "fable", model: "anthropic:claude-fable-5-1" }, "openai-codex:gpt-6-astra"],
      definitions: [{
        name: "researcher",
        description: "Reads code and docs to answer a factual question about the codebase. Read-only.",
        prompt: "You are a codebase researcher. Answer with file:line citations. Never modify files.",
        allowedTools: ["Read", "Glob", "Grep"],
      }],
    },
    "runtime.retry.primaryAttempts": 3,
    "runtime.retry.backoffMs": 2_000,
    "runtime.retry.maxBackoffMs": 30_000,
    "runtime.effort": "medium",
    "runtime.compaction.triggerRatio": 0.95,
    "runtime.compaction.maxInputTokens": 300_000,
    "runtime.compaction.keepRecentTokens": 12_800,
    "runtime.compaction.summaryMaxTokens": 10_240,
    "runtime.compaction.effort": "auto",
    "runtime.compaction.failureCooldownMs": 900000,
    "runtime.compaction.minSavingsTokens": 12_800,
    "runtime.compaction.contextWindowOverride": 128_000,
    "context.identityPath": "./IDENTITY.md",
    "memory.mode": "journal",
    "memory.path": "./.mono-agent/memory",
    "memory.embeddings.provider": "ollama",
    "memory.embeddings.model": "nomic-embed-text:v1.5",
    "memory.llm.provider": "agent-host",
    "memory.llm.model": "openai-codex:gpt-5.6-terra",
    "memory.capture.cron": false,
    "memory.capture.webhook": false,
    "memory.capture.focus": "Keep durable coding preferences and verified lessons; skip PR and CI status.",
    "memory.capture.only": ["preference", "lesson"],
    "memory.capture.reconcileModel": "openai-codex:gpt-6-sol",
    "sandbox.mode": "native",
    "traceability.sourceId": "my-agent",
    "traceability.sourceLabel": "My Agent",
    "tools.computerUse.backend": "cua-driver",
    "tools.computerUse.command": "/opt/tools/cua-driver",
    "tools.mcpRequestContextServers": ["transcribe"],
    "tools.filesystem.readableRoots": ["/srv/shared/reference"],
    "tools.filesystem.writableRoots": ["/srv/shared/output"],
    "tools.web.search.searxng.endpoint": "http://127.0.0.1:8088",
    "tools.web.search.ollama.baseUrl": "https://ollama.com",
    "tools.web.search.ollama.apiKeyEnv": "OLLAMA_API_KEY",
    providers: {
      "openai-codex": {},
      ollama: { baseUrl: "http://localhost:11434" },
    },
    "providers.piAuthPath": "~/.pi/agent/auth.json",
    "providers.piNative.transport": "sse",
    "telegram.botToken": "env:MONO_AGENT_TELEGRAM_BOT_TOKEN",
    "telegram.groupMode": "mention",
    "slack.botToken": "env:MONO_AGENT_SLACK_BOT_TOKEN",
    "slack.appToken": "env:MONO_AGENT_SLACK_APP_TOKEN",
    "slack.stripMentionText": false,
    "slack.unfurlLinks": false,
    "slack.unfurlMedia": false,
    "slack.resolveUserNames": true,
    "slack.resolveChannelNames": true,
    "slack.threadContext.enabled": true,
    "slack.threadContext.maxMessages": 15,
    "slack.threadContext.requestLimit": 15,
    "slack.threadContext.timeoutMs": 4000,
    "slack.threadContext.includeBotMessages": true,
    "webhook.apiKey": "set-via-MONO_AGENT_WEBHOOK_API_KEY",
    "openaiApi.apiKey": "env:MONO_AGENT_OPENAI_API_KEY",
    "cron.preflight": ["node", "scripts/check-queue.mjs"],
    "tui.requestToolEnvironment.allowedKeys": ["MULTICA_TOKEN", "MULTICA_TASK_ID"],
  };
  if (examples[id] !== undefined) {
    return examples[id];
  }
  if (id.endsWith("enabled") || inferType(id) === "boolean") {
    return true;
  }
  if (inferType(id) === "integer") {
    return defaultValueFor(id) ?? 1;
  }
  if (inferType(id) === "number") {
    return defaultValueFor(id) ?? 0.5;
  }
  if (inferType(id) === "string[]") {
    return id.endsWith("Tools") ? ["Read", "Grep"] : ["example"];
  }
  if (inferType(id) === "array") {
    return [];
  }
  return String(defaultValueFor(id) ?? "example");
}

function descriptionFor(id: string): string {
  if (id === "runtime.session.mode") return "Conversation session mode. Every durable-history user upgrades one way: the first durable turn rewrites canonical history as v3, with or without runtime.session.root or model switching. Stop all writers and back up canonical history and any native root first; rollback requires restoring the consistent backup.";
  if (id === "runtime.session.root") return "Durable provider-session store, so continuous conversations resume across restarts and support manual and compact-first wake compaction. Omitted in continuous mode, it defaults to .mono-agent/sessions under the agent directory (independent of workspace and artifacts.dir); per-message mode stays in memory unless a path is set. Set false to keep continuous sessions in memory only. Blank or non-path values are rejected. The default is adopted or purged only when it is absent, empty or contains exactly the session-store layout, through real directories, and does not overlap other configured state; otherwise startup, doctor and restart --clear-sessions refuse and leave it untouched. An explicit path adopts existing session data. restart --clear-sessions removes this store; false stops using it but leaves existing files in place, so it is not a rollback (restore a consistent backup of history and sessions instead). The first durable turn after upgrading writes session journals, .pending-turns and the new canonical history format. This is a one-way upgrade: older binaries must not run against this root; rollback requires restoring a backup.";
  if (id === "runtime.session.continuity.ledgerEnabled") return "Opt-in read-only reuse of a verified ledger, without buying upkeep. Upkeep also enables ledger reading. False by default; deterministic controls leave both switches off.";
  if (id === "runtime.session.continuity.upkeep.enabled") return "Opt-in boundary ledger upkeep. One no-tools completion on the turn's effective primary conversation model or explicit extractionModel, no fallback; up to 128k bootstrap / 64k incremental estimated input, 4k output including reasoning, 60 seconds before first token. Only primary owned continuous cold seeds. Disabled by default in P3a.";
  if (id === "runtime.session.continuity.upkeep.requireRequestCap") return "Skip before dispatch when the adapter cannot emit a server output cap. Default false. Codex otherwise uses conservative visible-stream abort; hidden reasoning/quota cannot be client-capped. Reported overrun invalidates extraction.";
  if (id === "runtime.session.continuity.upkeep.extractionModel") return "Explicit upkeep model override; otherwise the turn's effective primary conversation model, captured before fallback. Switches also select extraction, including private-to-cloud evidence egress (up to about 128k retained tokens). Pin the previous runtime.model here to preserve fixed extraction. No fallback; budgets unchanged.";
  if (id === "runtime.session.continuity.packEnabled") return "Default-on deterministic continuity evidence at cold canonical-history rebuilds. No model call. At most 16000 estimated tokens, further limited by target headroom; whole owner quotations, finalized tool evidence, latest summary and coverage/omission marker. Subordinate historical requests are not fresh approval. False keeps B1 recording and retrieval but injects no pack; continuity.enabled=false takes precedence. True native resumes get no additional pack. Per-message replay pays pack input tokens each turn. Legacy canonical messages lack exact record identities, so uncertain overlap is retained and reported. Native model-switch handoffs and subagents are unchanged.";
  if (id === "runtime.session.continuity.enabled") return "Default-on durable conversation evidence and History (said scope) retrieval in the current logical conversation. No memory backend is required. Retains sanitized user/assistant text, portable summaries and permitted tool text in the existing sidecar, at most 1 MiB per record within its shared 256 MiB payload budget. Pins never silently expire; capacity exhaustion reports degraded continuity. Disabled capture does not upgrade a v2 sidecar; existing v3 evidence stays on disk for doctor, stats and purge, but History (said scope) is not registered while disabled. Disabling continuity leaves previously retained evidence and any pending purges at rest until continuity is re-enabled or storage is purged via session admin or restart --clear-sessions. That evidence is never served while a purge is pending. Enabling upgrades the tool-history sidecar to v3 in place; older binaries refuse it, so rollback requires a pre-upgrade backup. Set runtime.session.continuity.enabled=false to opt out with legacy capture/storage behavior. This does not add a ledger, paid upkeep or tool-result clearing; deterministic cold packs are controlled separately by packEnabled.";
  if (id === "runtime.session.modelSwitch.enabled") return "OFF-default Web-only durable model switching. Requires continuous sessions and an explicit runtime.session.root path (the default store does not enable it). Every model change, including a return to an earlier model, uses a structured handoff (outgoing summary, then the previously validated summary plus later history, then incoming summary); there is no summary-less model change and native session state is never reused across models. Only Web persisted user-message IDs authorize switches or new summary generations (at most two billed summary calls per switch per generation); No-ID turns on non-native conversations keep the original cold-replay path; no-ID turns on native conversations inherit the current model even when a different sticky model is declared; model-specific context-window overrides for that different model do not carry. Changing runtime.model does not move existing native conversations until a persisted Web message selects the new model. Pending messages are not queued or replayed. With this on, Web turns with a persisted message ID (including a new conversation's first message) and no-ID wakes on native conversations use the primary model only: no configured fallback-chain backup or router re-attempt. Prepared requests resolve ordinary provider authentication on each actual call, including OAuth refresh; credentials are not lease-pinned. Other turns keep fallbacks.";
  if (id === "memory.capture.intentLifecycle") return "BuJo capture-only, default-off owner-supported intention state and inclusive civil end proposals. Reuses note status and due=; state changes supersede, never infer completion from a date. Tasks stay authoritative in the task app.";
  if (id === "memory.recall.intentExpiry") return "BuJo-only, default-off: exclude all dated notes and done/dropped notes from automatic sections, including unexpired/ambiguous legacy dates. Deliberate recall interprets reviewed note due= as an inclusive civil end. Requires reviewed curate audit before enablement; independent of intentLifecycle; no backfill.";
  if (id === "memory.recall.recency") return "BuJo-only, default-off bounded secondary recency ranking for relevance-qualified deliberate event/unlabelled-note hits: at most 0.02, 30-day half-life. Facts/preferences never decay; base scores, floors and automatic retrieval are unchanged.";
  if (id === "tools.allowedTools") return "Allow tool names or * (default); disallowedTools wins. On ordinary parent web turns, CreateChildConversation can request autonomous work and ListChildConversations reads child previews independently of conversationRead.";
  if (id === "tools.conversationRead.enabled") return "Opt in to ReadConversation on verified owner web turns. Reads bounded user and assistant prose from other ordinary chats of this agent, including archived chats. Requires tool policy permission; no memory prerequisite. Disabled by default.";
  if (id === "tools.conversationSearch.datedSnippets") return "Opt in to dated SearchConversations message evidence on verified owner web turns. Requires local BuJo memory; disabled by default. Telegram and the console UI keep legacy search. No new index or stored history fields.";
  if (id === "memory.capture.cron") return "Set false to skip automatic capture and raw audit for host-identified cron turns (including run-now); other turns and explicit Remember writes are unchanged. When Remember is enabled, this turn gets host-injected manual memory guidance. Unset preserves capture.";
  if (id === "memory.capture.webhook") return "Set false to skip automatic capture and raw audit for host-identified webhook turns; other turns and explicit Remember writes are unchanged. When Remember is enabled, this turn gets host-injected manual memory guidance. Unset preserves capture.";
  if (id === "memory.profile.enabled") return "BuJo-only, default-off deterministic owner-stated label profile, at most 600 Unicode code points. Independent of embeddings. Warm provider context suppresses unchanged profile/served lines using invocation receipts; receipt loss conservatively suppresses automatic reinjection until a cold reseed.";
  if (id === "memory.capture.focus") return "Operator guidance (at most 2048 UTF-8 bytes) narrows BuJo capture extraction and review; it cannot override host safety or the strict JSON contract. Requires mode bujo and writeMode capture.";
  if (id === "memory.capture.only") return "Keep automatic capture memories only when a host-accepted label matches one of these kinds. An empty array drops all automatic captures; unset preserves current behavior. Remember writes are unaffected. Requires mode bujo and writeMode capture.";
  if (id === "memory.capture.reconcileModel") return "Optional validated agent-host runtime model reference for the capture reconciliation classifier only. Unset uses memory.llm for extraction, review and reconciliation. Requires mode bujo and writeMode capture; failures do not fall back to the capture model.";
  if (id === "providers.piNative.cacheRetention") return "Anthropic Messages cache retention (short or long; default long). Short opts out. JSON > long; the resolved value overrides ambient PI_CACHE_RETENTION. Long requires model support: 1h writes cost 2× normal input, reads 0.1×; short writes cost 1.25×. No guaranteed hit.";
  if (id === "artifacts.replyFiles.maxStorageBytes") return "Aggregate reply-file and MCP App content budget in bytes (default 2 GiB), or 'unlimited' to disable quota rejection. MCP App audit keeps a separate 1 MiB reserve when enabled; retention still applies.";
  if (id === "artifacts.replyFiles.maxFileBytes") return "Maximum bytes per published reply file (default and maximum 20 MiB); larger values cannot be delivered safely by all channels.";
  if (id === "providers.piNative.promptCacheDiagnostics") return "Emit metadata-only prompt-cache request fingerprints into run artifacts; never prompt text, tool arguments, cache keys, endpoints or credentials.";
  if (id === "runtime.model") return "Canonical provider:model string, or {model, context1M?}. The optional boolean declares a 1,000,000-token window for eligible built-in openai/openai-codex GPT chat models inferred from Pi’s 272,000-token catalog window and long-input pricing tier; not an entitlement guarantee. Absent is off. Effort stays in runtime.effort.";
  const section = id.split(".")[0] ?? "config";
  const name = id.split(".").slice(1).join(".");
  if (id === "providers") {
    return "Provider-id map that widens or narrows the selectable Pi model catalog.";
  }
  if (id === "tui.requestToolEnvironment.allowedKeys") {
    return "Explicit environment-variable names an ACP request may pass to Bash, Exec, and nested subagents for one turn. Disabled when empty; dangerous process-loader, shell-startup, home, temp, and PATH keys are rejected.";
  }
  if (id === "tui.requestToolEnvironment.allowPathPrepend") {
    return "Allows an ACP request to prepend up to four absolute directories to process-tool PATH for one turn. The caller cannot replace PATH.";
  }
  if (id === "tools.filesystem.readableRoots") {
    return "Extra roots for managed Read, Glob, and Grep while sandbox.mode is off. Access requires lexical and realpath containment; native sandbox roots remain authoritative when sandboxing is enabled.";
  }
  if (id === "tools.filesystem.writableRoots") {
    return "Extra roots for managed Write and Edit while sandbox.mode is off; writable roots are also readable. Access requires lexical and realpath containment; native sandbox roots remain authoritative when sandboxing is enabled.";
  }
  if (id === "cron.operatorActions.enabled") {
    return "Allows explicitly confirmed run-now and runtime enable/disable actions through the agent operator endpoint. Defaults off and never rewrites cron config sources.";
  }
  if (id === "cron.preflight") {
    return "Explicit argv evaluated before the model responder. `{\"run\":false}` ends the firing as skipped_gate with no model turn; `{\"run\":true,\"input\":\"…\"}` runs the job with the input appended to its prompt. Any failure (non-zero exit, signal, timeout, malformed verdict) fails open with the plain prompt. Never a shell line.";
  }
  if (id === "cron.preflightTimeoutMs") {
    return "Wall-clock bound for one preflight evaluation before it is killed and fails open. Positive integer milliseconds, default 5000, capped at 60000; separate from maxRunMs.";
  }
  if (id === "slack.stripMentionText") {
    return "When unset, preserves one readable authenticated self-mention marker; `true` restores legacy full stripping and `false` keeps raw mention forms.";
  }
  if (id === "slack.unfurlLinks") {
    return "Controls link previews on native Slack agent `chat.postMessage` requests. When unset, the request field is omitted and Slack's current default behavior is preserved.";
  }
  if (id === "slack.unfurlMedia") {
    return "Controls media previews on native Slack agent `chat.postMessage` requests. When unset, the request field is omitted and Slack's current default behavior is preserved.";
  }
  if (id === "slack.resolveUserNames") {
    return "Resolves the speaker's display name and handle via `users.info` so the agent knows who is talking. Requires the `users:read` scope; a missing scope degrades to an unnamed speaker rather than failing turns.";
  }
  if (id === "slack.resolveChannelNames") {
    return "Resolves the channel's name via `conversations.info` so the agent knows WHICH channel it is talking in, not just that it is in one. Requires `channels:read` (public) / `groups:read` (private); a missing scope degrades to the surface kind and id alone rather than failing turns.";
  }
  const slackThreadContextDescriptions: Record<string, string> = {
    "slack.threadContext.enabled": "Sends what was said in the conversation before the agent was triggered as untrusted background context. Reads the thread for an in-thread trigger and recent channel history otherwise; needs a `*:history` scope.",
    "slack.threadContext.maxMessages": "Messages of context sent per turn, newest kept. `0` disables the read. Capped at the harness's own 30-message bound.",
    "slack.threadContext.requestLimit": "Objects requested from Slack per read. Slack caps this at 15 for non-Marketplace apps; internal apps can raise it.",
    "slack.threadContext.timeoutMs": "Budget for the whole context phase, including name resolution. Exceeding it submits the turn with less context rather than delaying it. `0` bounds the phase only by the turn itself.",
    "slack.threadContext.includeBotMessages": "Include other apps' messages (a CI or alert bot) labelled as bots. The agent's own posts are always excluded.",
  };
  if (slackThreadContextDescriptions[id] !== undefined) {
    return slackThreadContextDescriptions[id]!;
  }
  if (id === "telegram.groupMode") {
    return "Group-message trigger rule: `any` runs every allowed group message; `mention` runs only native @mentions of the bot and replies to its messages; `listen` triggers like `mention` but gives the next turn the unaddressed messages since the bot last answered as untrusted background context. Direct chats and commands are unaffected.";
  }
  if (id === "telegram.stripMentionText") {
    return "Removes matching native @mentions from responder text in `mention` mode; replies without a mention are unchanged.";
  }
  const compactionDescriptions: Record<string, string> = {
    "runtime.compaction.effort": "Independent summary effort: auto disables thinking when supported, otherwise uses low or the lowest supported level; never inherits conversation effort.",
    "runtime.compaction.failureCooldownMs": "Suppress unchanged failed summaries for this many milliseconds (default 15 minutes); 0 disables suppression. Meaningful growth or summary-policy changes allow an earlier attempt.",
    "runtime.compaction.enabled": "Enables adaptive proactive compaction and one-shot reactive overflow recovery.",
    "runtime.compaction.triggerRatio": "Fraction of the effective model context window used for the proactive trigger, additionally capped by adaptive safety headroom (10% of the window, 16,000-48,000 tokens).",
    "runtime.compaction.maxInputTokens": "Absolute proactive compaction ceiling in tokens; the trigger is the lowest of the ratio, the safety-headroom trigger and this value, so with default settings windows up to about 444,000 tokens are unaffected by the ceiling. 0 disables it; other values must be 32,000-10,000,000. A soft trigger only: it never refuses a request or changes the usable window, and it is lifted when fixed request overhead plus summary, retained tail and minimum savings would not fit beneath it.",
    "runtime.compaction.keepRecentTokens": "Explicit recent-context retention override; omitted derives 10% of the effective context window, clamped to 4,000-20,000 tokens.",
    "runtime.compaction.summaryMaxTokens": "Combined generated-summary text target; omitted derives 8% of the effective window, clamped to 2,000-16,000 tokens. Adaptive thinking may add a bounded 2,048-8,192-token allowance per request, subject to model/context limits.",
    "runtime.compaction.minSavingsTokens": "Minimum verified token reduction required for proactive compaction; omitted derives 10% of the effective window, clamped to 4,000-20,000. Reactive recovery accepts any positive reduction.",
    "runtime.compaction.fixedOverheadEnabled": "Includes system instructions, tool schemas, and the current user turn in proactive request-size estimates.",
    "runtime.compaction.contextWindowOverride": "Persistent correction for inaccurate provider context-window metadata; learned overflow ceilings may lower it process-locally.",
  };
  if (compactionDescriptions[id] !== undefined) {
    return compactionDescriptions[id];
  }
  if (id === "memory.embeddings.provider") {
    return "Embedding service used by Journal/BuJo memory: ollama, lmstudio, or openai.";
  }
  if (id === "memory.embeddings.instructions") {
    return "Query/document instruction preset: auto (per model when an index is built; an existing index keeps its prefixes), search, none, query, or qwen3. Changing it requires the stopped-agent memory rebuild.";
  }
  if (id === "memory.embeddings.endpoint") {
    return "Provider service root. LM Studio uses <root>/v1/embeddings and defaults to http://localhost:1234.";
  }
  if (id === "memory.embeddings.apiKeyEnv") {
    return "Environment-variable name containing an optional provider bearer token; an explicitly declared name must resolve before memory starts.";
  }
  if (id === "memory.recallTool.enabled") {
    return "Enables explicit memory reads: targeted MemoryRecall for every backend and chronological MemoryJournal when a local store supports it. Automatic recall is unchanged.";
  }
  if (id === "tools.web.search.ollama.apiKeyEnv") {
    return "Environment variable containing the hosted Ollama API key. Required only for exact https://ollama.com and rejected for every other origin; the key value is never stored in JSON.";
  }
  if (id.includes("apiKey") || id.includes("Token")) {
    return `Secret value for ${id}; prefer the env override.`;
  }
  if (id.endsWith("enabled")) {
    return `Enables the ${section} capability.`;
  }
  if (id === "agent.name") {
    return "Public display identity used for trace labels and default A2A metadata; never used in paths or service ids.";
  }
  if (id === "providers.piNative.piMaxRetries") {
    return "Short provider retries (0–8, default 2). With outage recovery enabled, the driver owns connection/server retries and disables adapter retries; HTTP throttling stays short. With outage budget 0 or unsupported adapters, legacy SDK pre-response and up to three driver post-response retries apply. 0 disables both policies. Provider checks and summaries disable framework request retries; Bedrock retains AWS-owned SDK retries.";
  }
  if (id === "providers.piNative.requestRetryBudgetMs") {
    return "Conversation assistant-request outage recovery window (integer 0–180000 ms, default 120000) for Anthropic Messages, OpenAI Responses and Codex. Retries only the failed model request, never completed tools or consumed live input. 0 restores legacy retries; piMaxRetries:0 disables both policies. Children use subagents.providerRetryBudgetMs independently; memory capture, reconciliation and curation keep legacy request retries. Unknown-outcome resends may duplicate provider billing. Provider checks and summaries disable framework request retries; Bedrock retains AWS-owned SDK retries.";
  }
  if (id === "providers.piNative.maxRetryDelayMs") {
    return "Ceiling for provider-requested retry delays in milliseconds (default 60000). Nonpositive embedder values use the default; longer requested delays fail.";
  }
  if (id === "runtime.fallbacks") {
    return "Canonical ordered fallback routes. Omitted per-route effort means that provider's default.";
  }
  if (id === "subagents") {
    return "Subagent profiles the Agent tool can deploy, plus its caps. Init --subagents configures one-off Agent calls only; --background-subagents also enables persistent children, AgentManage, and ProcessJobs for detached runs. providerRetryBudgetMs (integer 0–180000 ms, default 120000) gives child assistant requests an outage recovery window; 0 restores legacy retries. piNative.piMaxRetries:0 disables both retry kinds. Parent outage recovery is configured independently by providers.piNative.requestRetryBudgetMs. Bedrock retains AWS retry ownership. instances enables conversation-scoped persistent children when subagents are enabled and effective tool policy allows both Agent and AgentManage: root defaults to <artifacts.dir>/../subagents, maxPerConversation is 1–32 (default 8), idleTtlMs is 60000–604800000 (default 86400000), and maxTurns is 1–500 (default 60). Agent persist:true creates a child; AgentManage resumes or closes it. Persistent children automatically receive AskParent on native turns only, unless global/profile policy denies it; it durably saves a question and returns successful awaiting_reply. Answer through ordinary AgentManage in the same session. Disabling instances preserves stateless Agent. Native Agent and AgentManage turns default to a four-hour budget. definitions[].timeoutMs overrides subagents.timeoutMs; both accept 1000–14400000 ms. If processJobs.maxRuntimeMs is omitted, detached native jobs get their bounded requested turn budget plus settlement. A detached child's actual timer is clamped to remaining job runtime less a settlement margin (10% for short jobs, at most 15 s). Setup can shorten it, and an explicit hard job cap still wins. commandTimeoutMs (positive integer milliseconds, default 1800000) is the foreground Bash/Exec ceiling for all children: detached children clamp it to their process job's remaining runtime, and foreground children clamp it to their remaining turn time minus a settlement reserve (10% for short turns, at most 15 s). Child timers and parent aborts still stop commands sooner; interactive parent turns keep the 120 s default. models is an operator allow-list of model reference strings or {name?, model} objects; an omitted name uses the canonical reference. Explicit names must be lowercase kebab-case (1-40 characters), unique, and distinct from profile names and general-purpose; duplicate models are rejected. Agent accepts model from that list and effort on every call shape. Each value resolves as call-time override, profile pin, parent effective value, then base/runtime default. Disabled unless enabled is true, in which case Agent must also appear in tools.allowedTools. Each definition needs exactly one of prompt or promptPath; omitted allowedTools means a read-only default set, and the \"*\" wildcard is rejected. definitions may instead be the object { defaults, profiles }: defaults (model, effort, allowedTools, disallowedTools, mcpServers) apply to saved profiles only, never to authored or general-purpose helpers; a profile's own model, effort, allowedTools and mcpServers replace them, disallowedTools add up, and an explicit empty profile allowedTools keeps the read-only default set. Versions before this form refuse it. A string profile or defaults model may name a models choice; listing a choice also authorizes call-time Agent overrides and AgentManage retargets, while a direct reference pins one profile without adding a choice. The agent may also author a specialized subagent at call time unless inline.enabled is false; inline.allowedTools caps what an authored subagent may request, defaulting to the parent agent's own built-ins. maxConcurrent is a ceiling, not a scheduling guarantee: Agent and read-only calls can overlap even when stateful tools are offered, but an invoked stateful, MCP, or unknown call is an exclusive FIFO barrier. Background jobs and detached children release admission on their started receipt. Use model \"@choices\" with modelChoices (1–32 named saved aliases or \"@all\"), defaultModel (required for \"@all\" or multiple listed aliases) and optional effort. \"@all\" authorizes all current and future named approved models for new starts, including Antigravity CLI, never discovered or unnamed models. Do not set shareWithAntigravity for \"@all\"; exact lists with an Antigravity alias still require shareWithAntigravity: true. Configure antigravityMode only while the profile has an Antigravity choice. A saved profile whose model is \"@antigravity-cli\" runs through the official, separately installed Antigravity CLI (stable agy 1.5.32 or newer with ACP v1, turnUsage, resume and close; telemetry disabled; signed in separately by the operator) instead of the built-in runtime. Its antigravityMode (auto by default, accept-edits, read-only or skip-permissions) is operator-only and never chosen per call. Approved Antigravity models are models rows with model \"@antigravity-cli\", a name, an antigravityModel, and an optional label (at most 32 rows; defaults belong to profiles). antigravityModel is an exact agy model ID, or with antigravityEfforts a model agy lists at several efforts, each mapped to its exact ID; any other ID is used exactly as written. A profile uses them all or antigravityChoices, with antigravityDefault, or pins one exact antigravityModel; its own effort is its default effort, among those its default model supports (else that model's lowest), so profiles sharing one model may default to different efforts. Agent and AgentManage may pick an approved model and, separately, an effort (none, low, medium, high, xhigh or max) per call; a model listed at several efforts runs as its exact ID for that effort, a follow-up keeps the instance's last model and effort unless changed, and nothing unapproved or unsupported is ever chosen in its place. Such a profile cannot use allowedTools, disallowedTools, mcpServers, maxTurns or shared defaults. Agent-wide or shared blocks on Read, Glob, Grep, Write, Edit, Bash, Exec, WebFetch or WebSearch refuse it because Antigravity uses its own tools, except that read-only honors blocks on writes, commands and web access. subagents.antigravity.command (absolute path; default agy on the service PATH), subagents.antigravity.roots (absolute folders; default runtime.workspace) and subagents.antigravity.deny are file-only. The service account needs readable CLI settings with credit overages and non-workspace access off, request-review or stricter, and all required denies already saved. Per-turn ACP usage is estimated at the selected exact model’s rates: a verified model ID's catalog model or an exact unambiguous catalog match; otherwise cost is unknown. The earlier antigravityRates key is refused.";
  }
  if (id === "runtime.retry.primaryAttempts") {
    return "Total attempts on runtime.model including the first, before the chain advances. Retries fire only for transient provider failures (overloaded, rate-limited, timeout, network, 5xx); context overflow and bad credentials advance immediately. Set 1 to disable.";
  }
  if (id === "runtime.retry.backoffMs") {
    return "Delay before the first same-model retry. Doubles on each further retry, capped by runtime.retry.maxBackoffMs.";
  }
  if (id === "runtime.retry.maxBackoffMs") {
    return "Ceiling for the doubling same-model retry delay.";
  }
  if (id === "runtime.effort") {
    return "Route-specific effort forwarded through Pi to the selected provider. Doctor warns when a configured value falls outside the model's advertised ladder but keeps turn-time handling permissive. Message text never changes effort.";
  }
  if (id === "tools.computerUse.backend") {
    return 'Opt into local desktop control using "cua-driver" (only backend). Absent means disabled; MCP tools bypass built-in allow/deny policy. See Computer use for safety and permission boundaries.';
  }
  if (id === "tools.computerUse.command") {
    return "Optional executable name or path. Relative paths resolve against the config workspace. Otherwise resolve PATH, then platform installation locations; doctor reports the selected path.";
  }
  if (id === "tools.mcpRequestContextServers") {
    return "Configured stdio MCP server names that receive trusted per-request conversation, run, output-directory, and scoped progress context.";
  }
  if (id === "tools.web.coordination") return "Host mode shares web request budgets and cooldowns across participating local mono-agent processes; process preserves isolated coordination.";
  if (id === "tools.web.search.backend") {
    return "WebSearch provider name (strict) or non-empty ordered chain. Default [parallel, ollama] uses anonymous Parallel then local Ollama. Keyless engines are opt-in. auto was removed; the config error prints the previous explicit order.";
  }
  if (id === "tools.web.search.maxRequestsPerRun") {
    return "Hard ceiling from 1 to 20 on answered provider searches in one logical runtime run, including empty answers; failures are refunded. Cache hits, coalesced followers, cooldown skips, and quota skips consume no request. A separate dispatch ceiling is four times this limit. Default 4.";
  }
  if (id === "tools.web.search.searxng.endpoint") {
    return "Optional unauthenticated loopback HTTP SearXNG base URL. Remote HTTPS, credentials, query strings, and fragments are rejected.";
  }
  if (id === "tools.web.search.ollama.baseUrl") {
    return "Ollama origin. Defaults to local http://127.0.0.1:11434 when Ollama is selected, including in a chain. Hosted search is exactly https://ollama.com; custom public origins require HTTPS and trustPublicUrl=true.";
  }
  if (id === "tools.web.search.ollama.trustPublicUrl") {
    return "Explicit acknowledgement for an HTTPS custom public Ollama origin. It never permits sending hosted credentials to that origin.";
  }
  if (id === "tools.web.search.endpoint") {
    return "Compatibility alias for tools.web.search.searxng.endpoint. Existing configurations remain valid; new configurations should use the provider-specific block.";
  }
  if (id === "tools.web.search.codex.model") {
    return "Codex app-server model used for ChatGPT-subscription web search. The signed-in account must expose both this model and web search; default gpt-5.6-luna.";
  }
  if (id === "tools.web.fetch.provider") return "WebFetch provider name or ordered chain: local (default), parallel. Parallel cannot serve raw format, custom headers, or browser rendering. Local is built-in HTTP static acquisition/extraction; it enforces sandbox network policy but performs no robots.txt preflight. It supports raw format and allowed headers; browser rendering follows tools.web.fetch.render.";

  if (id === "tools.web.search.parallel.apiKeyEnv" || id === "tools.web.fetch.parallel.apiKeyEnv") return "Optional credential environment-variable name for Parallel MCP. Omit for anonymous access; the value is read at call time and never stored in config.";
  if (id === "tools.web.fetch.render") {
    return "Browser-render capability for sparse JavaScript pages. never forces every call to static extraction; auto permits an isolated agent-browser session when needed.";
  }
  if (id === "tools.web.fetch.browserCommand") {
    return "Direct executable name or path for Browser and WebFetch rendering, used exclusively when set, including the bare name agent-browser; no shell parsing. Omit it to check the agent service PATH for agent-browser first. Only a complete search with no entry allows the app's verified optional CLI. A blank value counts as the explicit name agent-browser.";
  }
  if (id === "providers.piNative.transport") {
    return "Preferred Pi provider transport: auto, sse, websocket, or websocket-cached. Providers without multiple transports ignore it.";
  }
  return `Configures ${name.length > 0 ? name : id} for the ${section} section.`;
}

function jsonInline(value: SettingsJsonValue): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

function escapeCell(value: string): string {
  return value.replace(/\|/gu, "\\|");
}
