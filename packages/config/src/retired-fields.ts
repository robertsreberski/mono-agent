

import { normalizeOptionalString, readCsv } from "@mono-agent/contracts";

import { renamedToolMessage, renamedToolName, retiredToolMessage } from "./enums.js";

import { MonoAgentConfigError } from "./errors.js";

import { isRecord, jsonContainer } from "./parse/scalars.js";
import { decodeWebProviderSelection } from "./parse/tools.js";

/**
 * Retired settings stay explicit here so every loader entry point gives the
 * same repair instead of silently dropping a fallback chain or surfacing an
 * unactionable unknown-key error from a host-owned schema.
 *
 * `message` repairs the JSON key the operator actually edits. Stale
 * `MONO_AGENT_*` environment variables are silently ignored and never reported
 * here: there is no surface left that reads them.
 */
interface MigrationDiagnostic {
  readonly path: string;
  readonly message: string;
}

interface RetiredConfigField extends MigrationDiagnostic {
  /** Return true only when the legacy JSON value represented active behavior. */
  readonly jsonValueIsActive?: (value: unknown) => boolean;
}

function retiredObservabilityJsonIsActive(value: unknown): boolean {
  if (!isRecord(value) || Array.isArray(value)) return true;
  const keys = Object.keys(value);
  if (keys.length === 0) return false;
  if (keys.length !== 1 || keys[0] !== "exporters") return true;
  return !Array.isArray(value.exporters) || value.exporters.length !== 0;
}

function retiredSupermemorySelectorIsActive(value: unknown): boolean {
  return typeof value === "string" && normalizeOptionalString(value) === "supermemory";
}

function retiredSupermemoryBlockIsActive(value: unknown): boolean {
  return !isRecord(value) || Array.isArray(value) || Object.keys(value).length !== 0;
}

const RETIRED_SUPERMEMORY_SELECTOR_JSON_MESSAGE =
  "`memory.backend` no longer accepts `supermemory`: first-party Supermemory support was removed. Remove the selector before upgrading. mono-agent does not select a replacement or migrate remote data; remote data remains untouched.";

const RETIRED_SUPERMEMORY_BLOCK_JSON_MESSAGE =
  "`memory.supermemory` was removed with first-party Supermemory support. Remove the block before upgrading. mono-agent does not select a replacement or migrate remote data; remote data remains untouched.";

const RETIRED_CONFIG_FIELDS: readonly RetiredConfigField[] = [
  { path: "tools.history", message: "`tools.history` was removed. Delete the entire block, including empty blocks and unified:false. History is always the only history tool; there is no opt-out or alias." },
  {
    path: "runtime.permissionMode",
    message: "`runtime.permissionMode` was removed because the Pi runtime never enforced it. Delete the key; configure `sandbox` for enforced tool isolation.",
  },
  {
    path: "tools.web.search.hound.endpoint",
    message: "`tools.web.search.hound.endpoint` was removed: local search is built in. Delete the endpoint setting; no external service is contacted.",
  },
  {
    path: "tools.web.fetch.hound.endpoint",
    message: "`tools.web.fetch.hound.endpoint` was removed: local fetch is built in. Delete the endpoint setting; no external service is contacted.",
  },
  {
    path: "runtime.executionMode",
    message: "`runtime.executionMode` was removed; mono-agent runs only the Pi runtime (SDK). Delete the key.",
  },
  {
    path: "runtime.routeSafety",
    message: "`runtime.routeSafety` was removed; every route is Pi-native, so `per-route-native` has no meaning. Delete the key.",
  },
  {
    path: "runtime.fallbackModels",
    message: "`runtime.fallbackModels` was replaced by `runtime.fallbacks: [{ \"model\": \"...\" }]`. Replace the key with that shape.",
  },
  {
    path: "memory.backend",
    message: RETIRED_SUPERMEMORY_SELECTOR_JSON_MESSAGE,
    jsonValueIsActive: retiredSupermemorySelectorIsActive,
  },
  {
    path: "memory.supermemory",
    message: RETIRED_SUPERMEMORY_BLOCK_JSON_MESSAGE,
    jsonValueIsActive: retiredSupermemoryBlockIsActive,
  },
  {
    path: "memory.llm.executionMode",
    message: "`memory.llm.executionMode` was removed for the same reason as `runtime.executionMode`: mono-agent runs only the Pi runtime (SDK). Delete the key.",
  },
  {
    path: "observability",
    message: "`observability.exporters` was removed with first-party Phoenix/OTLP export. Remove the active exporter block before upgrading. Local run artifacts are unchanged and mono-agent does not select a replacement. If a final export is required, perform it before upgrading with the known-good version you already operate.",
    jsonValueIsActive: retiredObservabilityJsonIsActive,
  },
  {
    path: "piToolParallelismMode",
    message: "`piToolParallelismMode` was renamed to `piToolExecutionMode`; use `sequential` instead of `one-at-a-time`, or `safe-parallel` instead of `all`.",
  },
  {
    path: "runtimeOptions.piToolParallelismMode",
    message: "`runtimeOptions.piToolParallelismMode` was renamed to `runtimeOptions.piToolExecutionMode`; use `sequential` instead of `one-at-a-time`, or `safe-parallel` instead of `all`.",
  },
] as const;

/** Reject retired settings even when a caller supplies a resolved config directly. */
export function assertNoRetiredMonoAgentConfig(config: object): void {
  assertNoConfigMigrations(config, false);
}

/** Authored JSON has additional legacy spellings which a resolved config cannot carry. */
export function assertNoRetiredMonoAgentConfigJson(json: object): void {
  assertNoConfigMigrations(json, true);
}

/**
 * Run only migration rules; do not let an unrelated validation failure hide a repair.
 * Messages contain stable field paths and guidance, never arbitrary authored values.
 */
function assertNoConfigMigrations(config: object, authoredJson: boolean): void {
  const migrations: MigrationDiagnostic[] = [];
  for (const { path, message, jsonValueIsActive } of RETIRED_CONFIG_FIELDS) {
    const found = ownConfigPathValue(config, path);
    if (found.present && (jsonValueIsActive?.(found.value) ?? true)) migrations.push({ path, message });
  }
  const { retired, renamed } = retiredToolPolicyEntries(config, authoredJson);
  migrations.push(...retired);
  const piNative = authoredJson ? jsonContainer(ownConfigPathValue(config, "providers.piNative").value) : undefined;
  if (hasRetiredPiSessionsRoot(piNative)) {
    migrations.push({
      path: "providers.piNative.piSessionsRoot",
      message: "providers.piNative.piSessionsRoot was renamed to runtime.session.root; move the value there",
    });
  }
  migrations.push(...renamed);
  if (authoredJson) migrations.push(...retiredWebSelections(config));
  if (authoredJson || ownConfigPathValue(config, "subagents.definitions").present) migrations.push(...retiredSubagentFields(config));
  const first = migrations[0];
  if (first === undefined) return;
  throw new MonoAgentConfigError("invalid_json", migrations.map(({ message }) => message).join(" "), {
    path: first.path,
    paths: [...new Set(migrations.map(({ path }) => path))],
    migrations,
  });
}

function ownConfigPathValue(config: object, path: string): { readonly present: boolean; readonly value?: unknown } {
  let current: unknown = config;
  for (const segment of path.split(".")) {
    if (!isRecord(current) || Array.isArray(current)) return { present: false };
    if (!Object.prototype.hasOwnProperty.call(current, segment)) return { present: false };
    current = current[segment];
  }
  return { present: true, value: current };
}

/** Presence only: callers retain their own container guards and diagnostics. */
export function hasRetiredPiSessionsRoot(value: unknown): boolean {
  return value !== null && typeof value === "object" && Object.hasOwn(value, "piSessionsRoot");
}

function retiredToolPolicyEntries(config: object, authoredJson: boolean): {
  retired: MigrationDiagnostic[];
  renamed: MigrationDiagnostic[];
} {
  const retired: MigrationDiagnostic[] = [];
  const renamed: MigrationDiagnostic[] = [];
  const check = (container: unknown, path: string, policy?: "root" | "inline" | "definition" | "shared"): void => {
    const block = jsonContainer(container);
    if (block === undefined) return;
    for (const field of policy === "shared" ? ["denyTools"] : ["allowedTools", "disallowedTools"]) {
      const value = block[field];
      const csv = authoredJson && policy === "root" && typeof value === "string";
      const list = csv ? readCsv(value) : value;
      if (!Array.isArray(list)) continue;
      list.forEach((value, index) => {
        if (typeof value !== "string") return;
        const name = value.trim();
        const entryPath = csv ? `${path}.${field}` : `${path}.${field}[${index}]`;
        const message = retiredToolMessage(name, entryPath, policy === "root" ? field === "allowedTools" : undefined);
        if (message !== undefined) retired.push({ path: entryPath, message });
        // Root renames remain advisory in app. Only the subagent parser refused them.
        if (policy !== "definition" && policy !== "shared" && !(policy === "inline" && field === "allowedTools")) return;
        const replacement = renamedToolName(name);
        if (replacement === undefined) return;
        renamed.push({
          path: entryPath,
          message: replacement === "AgentManage" && field === "allowedTools"
            ? `${entryPath} lists AgentSend, which was renamed to AgentManage. Remove the entry: subagents cannot use AgentManage.`
            : renamedToolMessage(name, entryPath),
        });
      });
    }
  };
  const root = config as Record<string, unknown>;
  check(root.tools, "tools", "root");
  const subagents = jsonContainer(root.subagents);
  if (subagents !== undefined) {
    check(subagents, "subagents");
    check(subagents, "subagents", "shared");
    if (!authoredJson && Array.isArray(subagents.profiles)) {
      subagents.profiles.forEach((profile, index) => {
        const grant = jsonContainer(jsonContainer(profile)?.grant);
        check(grant?.native, `subagents.profiles[${index}].grant.native`, "definition");
      });
    }
    check(subagents.inline, "subagents.inline", "inline");
    const definitions = subagents.definitions;
    if (Array.isArray(definitions)) {
      definitions.forEach((definition, index) => check(definition, `subagents.definitions[${index}]`, "definition"));
    } else {
      // The `{ defaults, profiles }` form: shared tools are profile policy too.
      const container = jsonContainer(definitions);
      if (container !== undefined) {
        check(container.defaults, "subagents.definitions.defaults", "definition");
        if (Array.isArray(container.profiles)) {
          container.profiles.forEach((definition, index) => {
            const path = `subagents.definitions.profiles[${index}]`;
            check(definition, path, "definition");
            check(jsonContainer(definition)?.native, `${path}.native`, "definition");
          });
        }
      }
    }
  }
  return { retired, renamed };
}

function retiredWebSelections(config: object): MigrationDiagnostic[] {
  const diagnostics: MigrationDiagnostic[] = [];
  const search = jsonContainer(ownConfigPathValue(config, "tools.web.search").value);
  const fetch = jsonContainer(ownConfigPathValue(config, "tools.web.fetch").value);
  const searchPath = "tools.web.search.backend";
  const fetchPath = "tools.web.fetch.provider";
  const backends = selectionEntries(search?.backend);
  if (backends.includes("auto")) {
    // Name the old explicit order using only presence tests; malformed endpoint
    // values cannot throw here or be copied into the diagnostic.
    const order = [
      ...(search?.ollama !== undefined ? ["ollama"] : []),
      ...(hasScalarSetting(jsonContainer(search?.searxng)?.endpoint) || hasScalarSetting(search?.endpoint) ? ["searxng"] : []),
      "codex", "keyless",
    ];
    diagnostics.push({
      path: searchPath,
      message: `${searchPath} "auto" was removed; use ${JSON.stringify(order)} (the previous auto order for this configuration)`,
    });
  }
  if (backends.includes("hound")) {
    diagnostics.push({
      path: searchPath,
      message: "`tools.web.search.backend` value `hound` was renamed to `local`; use `local` instead.",
    });
  }
  if (selectionEntries(fetch?.provider).includes("hound")) {
    diagnostics.push({
      path: fetchPath,
      message: "`tools.web.fetch.provider` value `hound` was renamed to `local`, which is not equivalent: `local` uses the standard fetch retry policy, performs no robots preflight, and honors the configured render mode instead of forcing document-only/render-never. Update the selection to `local` only if that posture is acceptable.",
    });
  }
  return diagnostics;
}

function selectionEntries(value: unknown): readonly unknown[] {
  const selection = typeof value === "string" ? decodeWebProviderSelection(value) : value;
  return Array.isArray(selection) ? selection : [selection];
}

function hasScalarSetting(value: unknown): boolean {
  return typeof value === "string" ? value.trim().length > 0 : typeof value === "number" || typeof value === "boolean";
}

const retiredProfileKeys = [
  "model", "modelChoices", "defaultModel", "shareWithAntigravity", "antigravityModel", "antigravityMode", "antigravityChoices",
  "antigravityDefault", "antigravityRates", "allowedTools", "disallowedTools", "mcpServers", "maxTurns",
];
const retiredSelectors = new Set(["@choices", "@all", "@antigravity-cli", "@agent-default"]);

/** Detect the old grammar before any other parsing. Report only fixed paths, never prompts, model IDs or tool values. */
function retiredSubagentFields(config: object): MigrationDiagnostic[] {
  const subagents = jsonContainer(ownConfigPathValue(config, "subagents").value);
  if (!subagents) return [];
  const manual: MigrationDiagnostic[] = [];
  const retired = new Set<string>();
  const refuse = (path: string, reason: string) => {
    manual.push({ path, message: `${path} cannot be converted by \`mono-agent config migrate\`: ${reason}.` });
  };
  const mark = (path: string, key: string, value: unknown) => {
    if (value === "@agent-default") {
      refuse(path, "choose an approved model as the default, or remove the default to follow the parent's current model");
    } else if (key === "antigravityMode" && (value === "default" || value === "plan")) {
      refuse(path, "choose a supported permission mode before migrating");
    } else if (key === "antigravityRates") {
      refuse(path, "remove the unsupported manual rates; usage is priced automatically when known");
    } else {
      retired.add(path);
    }
  };
  const envelope = jsonContainer(subagents.definitions);
  if (!envelope) retired.add("subagents.definitions");
  else {
    if (envelope.version === undefined || envelope.version === 1) retired.add("subagents.definitions.version");
    else if (envelope.version !== 2) refuse("subagents.definitions.version", "use a reader compatible with this version or supply version 2");
    if (Object.hasOwn(envelope, "defaults")) retired.add("subagents.definitions.defaults");
  }
  if (Array.isArray(subagents.models)) subagents.models.forEach((value: unknown, index) => {
    const path = `subagents.models[${index}]`;
    if (typeof value === "string") retired.add(path);
    const row = jsonContainer(value);
    if (!row) return;
    if (envelope?.version === undefined && (row.name === "parent" || row.name === "agent" || row.name === "all")) {
      refuse(`${path}.name`, `rename the reserved alias \`${row.name}\` and its references in v1 before migrating`);
    }
    if (!Object.hasOwn(row, "name")) retired.add(`${path}.name`);
    if (!Object.hasOwn(row, "harness")) retired.add(`${path}.harness`);
    if (Object.hasOwn(row, "default")) refuse(`${path}.default`, "remove the inventory default and choose a default per profile");
    for (const key of ["antigravityModel", "antigravityEfforts", "antigravityRates"]) {
      if (Object.hasOwn(row, key)) mark(`${path}.${key}`, key, row[key]);
    }
    if (typeof row.model === "string" && retiredSelectors.has(row.model)) mark(`${path}.model`, "model", row.model);
  });
  const profiles = envelope ? envelope.profiles : subagents.definitions;
  if (Array.isArray(profiles)) profiles.forEach((value: unknown, index) => {
    const path = `subagents.definitions${envelope ? ".profiles" : ""}[${index}]`;
    const row = jsonContainer(value);
    if (!row) return;
    for (const key of retiredProfileKeys) {
      if (Object.hasOwn(row, key)) mark(`${path}.${key}`, key, row[key]);
    }
    for (const key of ["default", "models"]) {
      const selector = row[key];
      if (typeof selector === "string" && retiredSelectors.has(selector)) mark(`${path}.${key}`, key, selector);
      if (Array.isArray(selector)) selector.forEach((name, i) => {
        if (typeof name === "string" && retiredSelectors.has(name)) mark(`${path}.${key}[${i}]`, key, name);
      });
    }
  });
  // Do not suggest the command alone can repair an unsupported grant.
  const guidance = manual.length || envelope?.version !== undefined ? "Resolve the manual repairs first." : "Run `mono-agent config migrate`.";
  return [...manual, ...Array.from(retired, (path) => ({ path, message: `${path} uses the retired subagent format. ${guidance}` }))];
}
