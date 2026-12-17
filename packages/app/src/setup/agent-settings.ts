import { hasCredentialFence } from "./channel-credential-fence.js";
import type { SettingsTriggerInputs } from "./settings-trigger-inputs.js";
import { inspectCredentialReconciliation, reconcileChannelCredential } from "./channel-credential-reconciliation.js";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import {
  AGENT_SETTINGS_FIELD_IDS, AGENT_SETTINGS_MAX_EDITS, AGENT_SETTINGS_MAX_FALLBACKS, AGENT_SETTINGS_RESPONSE_BYTES,
  AgentSettingsError, parseAgentSettingsPreviewInput, parseAgentSettingsSaveInput, parseAgentSettingsSaveAndRestartInput,
  type AgentSettingsChange, type AgentSettingsEdit, type AgentSettingsEffect, type AgentSettingsIssue,
  type AgentSettingsPreview, type AgentSettingsPreviewInput, type AgentSettingsService, type AgentSettingsUndoReason,
  type AgentSettingsValue, type FieldIdV1,
} from "@mono-agent/channel-operator";
import {
  mergeSettingsJsonPatch, readSettingsJsonBackup, restoreGuardedSettingsJson, type NotifyDestination,
  SettingsJsonError, writeSettingsJson, type SettingsJson, type SettingsJsonValue, type GuardedSettingsJsonWrite,
} from "@mono-agent/contracts";
import { readSandboxConfig, resolveConfiguredProviders, MonoAgentConfigError, resolveJsonMonoAgentConfig, type MonoAgentConfig } from "@mono-agent/config";
import { supportsPiContext1M } from "@mono-agent/turn/ai";
import { isAutodiscoverableProviderId, modelReferenceKey } from "@mono-agent/turn/host/config";
import type { MonoAgentAppConfigInput } from "../composition/app-config.js";
import { resolveAdvertisedModelEffort } from "../providers/model-effort-capabilities.js";
import type { ProviderModelCatalog } from "../providers/provider-model-catalog.js";
import type { RuntimeProvenanceSource } from "../provenance/process-runtime-provenance.js";
import { configCandidateValidator, withConfigCandidate } from "./config-candidate-validation.js";
import {
  fieldAvailability, knownValue, lookup, normalizedScalar, patchLeaf, primaryRaw, primaryRef,
  projectFallbacks, projectedScalar, rawFallbacks, record, reference, settingProjection, unsetValue,
  type MutableJson,
} from "./agent-settings-registry.js";
import { saveAndRestartManagedSettings, type ManagedSettingsRestartWorker } from "./managed-settings-restart.js";
import { SETTINGS_V2_CREDENTIAL_CHANNELS, SETTINGS_V2_FIELDS, SETTINGS_V2_FIELD_IDS, SETTINGS_V2_GROUPS, SETTINGS_V2_RESPONSE_BYTES, isSettingsV2Listener, parseSettingsV2PreviewInput, parseSettingsV2AntigravityModelsInput,
  parseSettingsV2SaveInput, parseSettingsV2RestartInput, type SettingsV2Edit, type SettingsV2Effect, type SettingsV2Group, type SettingsV2ReadOptions,
  type SettingsV2Intent, type SettingsV2Issue, type SettingsV2Preview, type SettingsV2Sandbox, type SettingsV2Service, type SettingsV2Listener, type SettingsV2ListenerProjection,
} from "@mono-agent/channel-operator";
import type { SandboxEffectiveState } from "@mono-agent/turn/host/types";
import { evaluateSettingsInverse, evaluateSettingsPolicy, parseSettingsDocument, sandboxProjection, toolInventory, type SettingsPolicyInput } from "./agent-settings-v2-policy.js";
import { canonicalProviderRows } from "./settings-provider-rows.js";
import { expandedSettingsRegistry } from "./agent-settings-v2-registry.js";
import type { ProcessJobsSettings } from "../process-jobs/process-jobs-config.js";
import { discoverAntigravityModels, type AntigravityDiscoverySandbox, type AntigravityModelDiscovery } from "../subagents/antigravity-cli.js";
import { allModelEditRefused, antigravityEditRefused, helpersBackgroundProjection, helpersInverseRefused, subagentAgentDefaultEditRefused, usesHelperSemantics, type LoadedBackground } from "./settings-helpers.js";
import { channelEnvNames, channelSetup, channelEnvironmentValue } from "./settings-channel-policy.js";
import { listenerEnabledField, listenerEnvNames, listenerGroups, listenerProjection, listenerSectionChanged } from "./settings-listener-policy.js";
import type { SettingsDurableEnvironment } from "./settings-durable-environment.js";
import { UnsafeSettingsFolder, UnsafeSettingsPath } from "./settings-path-trust.js";
import { CRON_JOBS_ENV, cronDestinationIssues, cronProjection, cronStartEnvironment } from "./settings-cron-policy.js";
import { triggerFolderChanged, triggerFolderProjection } from "./settings-trigger-folders.js";
import { ENDPOINTS_ENV, endpointDestinationIssues, endpointInputsChanged, endpointProjection, endpointRows } from "./settings-endpoint-policy.js";
import { CRON_START_KEYS, ENDPOINT_START_KEYS, WEBHOOK_FOLDER_START_KEYS, shellStartEnvironment, startInputs } from "./settings-trigger-starts.js";
import { inspectEffectiveSandboxBoundary } from "../service/sandbox/effective-sandbox.js";
import { isAgentToolAllowed, isAgentToolDenied } from "../tools/known-tools.js";
import { persistentSubagentsEnabled } from "../subagents/subagent-instances.js";
import { withRequiredSetupTools } from "./background-work.js";


const RECEIPT_MS = 5 * 60_000;
const MAX_RECEIPTS = 16;
const MAX_CONFIG_BYTES = 2 * 1024 * 1024;
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const fail = (code: ConstructorParameters<typeof AgentSettingsError>[0]): never => { throw new AgentSettingsError(code); };
const blocked = () => fail("agent_settings_blocked");
const conflict = () => fail("agent_settings_conflict");
const plugins = (j: SettingsJson) => lookup(j, "channels.plugins");

interface Source { readonly json: SettingsJson; readonly digest: string }
interface Candidate {
  readonly json: SettingsJson;
  readonly patch: SettingsJson;
  readonly changes: readonly AgentSettingsChange[];
  readonly issues: readonly AgentSettingsIssue[];
  readonly warnings: readonly AgentSettingsEffect[];
}
interface Reviewed {
  readonly digest: string;
  readonly intent: AgentSettingsPreviewInput["intent"];
  readonly dependencies: string;
  readonly result: string;
  readonly effects: readonly AgentSettingsEffect[];
  readonly expires: number;
  readonly changeCount: number;
  readonly backupDigest?: string;
}
interface OwnerInput extends Pick<MonoAgentAppConfigInput, "cwd" | "configPath" | "env"> {
  readonly loaded: MonoAgentConfig;
  readonly dotenvPath?: string | undefined;
  readonly managedTriggerInputs?: true;
  readonly readDurableEnvironment?: () => Promise<SettingsDurableEnvironment>;
  readonly readCredentialShadow?: () => Promise<(name: string) => boolean>;
  readonly readTelegramPollWatchdog?: () => number | undefined;
  readonly readListener?: (group: SettingsV2Listener) => Pick<SettingsV2ListenerProjection, "loaded" | "inEffect">;
  /** Destinations the running agent may message, from loaded adapter state; never re-read from saved settings. */
  readonly readNotifyDestinations?: () => Promise<readonly NotifyDestination[]>;
  readonly readCredentialPending?: () => Promise<SettingsPolicyInput["channelPending"]>;
  /** What the running agent loaded for ProcessJobs; never re-read from saved settings. */
  readonly readBackground?: () => LoadedBackground;
  readonly routeInputsKnown: boolean;
  readonly catalog: Pick<ProviderModelCatalog, "lookup" | "isEmbeddingOnly" | "listProviders">;
  readonly provenance: RuntimeProvenanceSource;
  readonly log?: (message: string) => void;
  readonly current?: () => boolean;
  readonly now?: () => number;
  readonly policy?: Pick<SettingsPolicyInput, "getuid" | "sandboxBoundary" | "account" | "desktopHome" | "loadedMcp" | "inspectCronControl" | "bundledAgentBrowser"> & {
    readonly desktopSupported?: boolean;
    readonly loadedSandbox?: () => SandboxEffectiveState | undefined;
    /** ProcessJobs settings prepared at start, so a save can't change what the running boundary reports. */
    readonly loadedProcessJobs?: () => ProcessJobsSettings | undefined;
    readonly peerIdentities?: () => Promise<readonly string[]>;
    readonly toolNames?: () => readonly string[] | undefined;
  };
  readonly managedRestart?: { readonly worker: ManagedSettingsRestartWorker; readonly sourceId: string };
  /** The running agent's effective command sandbox for ACP model discovery; without it discovery runs nothing. */
  readonly antigravityDiscoverySandbox?: () => AntigravityDiscoverySandbox | Promise<AntigravityDiscoverySandbox>;
  /** Tests only: stands in for the agent's own ACP model discovery. */
  readonly discoverAntigravityModels?: typeof discoverAntigravityModels;
}

interface ReviewedV2 extends Omit<Reviewed, "intent"> {
  readonly intent: SettingsV2Intent;
  readonly policy: string;
  readonly inverseEffects: readonly SettingsV2Effect[];
  readonly groups: readonly SettingsV2Group[];
  /** The reviewing console negotiated Antigravity CLI profile cells. */
  readonly antigravity: boolean;
  readonly subagentAllModels: boolean;
  readonly subagentAgentDefault: boolean;
  readonly restartUnavailable: boolean;
  /** Automations' state bound into this review, when it reviews a Scheduled jobs change. */
  readonly cronControl?: string;
}

/** The trigger lists a start's own shell values can change: scheduled jobs, or Webhook endpoints. */
type StartFamily = "cron" | "endpoints";
const startFamilies = { cron: CRON_START_KEYS, endpoints: ENDPOINT_START_KEYS } as const;
/**
 * The candidate validates for one start but not the other: the next managed
 * start, or a start from this shell, for one trigger list. `unsafe` when that
 * start's folder failed its trust check.
 */
class StartRejected extends Error {
  constructor(readonly start: "managed" | "shell", readonly family: StartFamily, readonly unsafe: boolean) { super("A start would reject the trigger list."); }
}

/** In-flight ACP model listings, one per agent (its config file), shared by every console asking meanwhile. */
const antigravityDiscoveries = new Map<string, Promise<AntigravityModelDiscovery>>();

export function createAgentSettingsService(input: OwnerInput): AgentSettingsService & { readonly v2: SettingsV2Service } {
  const processIdentity = { pid: process.pid, startedAt: new Date(performance.timeOrigin).toISOString() };
  const envelope = { version: 1 as const, process: processIdentity };
  const secret = randomBytes(32);
  const token = (scope: string, value: string) => createHmac("sha256", secret).update(`${scope}:${value}`).digest("hex");
  const revision = (digest: string) => token("revision", digest);
  const handles = (digest: string) => (index: number) => token("row", `${digest}:${index}`);
  const now = input.now ?? Date.now;
  const readDurable = async (): Promise<SettingsDurableEnvironment | null | undefined> =>
    await input.readDurableEnvironment?.().catch(() => null);
  const validate = async (json: SettingsJson, candidatePath: string, routes: ReturnType<typeof catalogScope>["hasDiscoveredRoute"],
    files?: Awaited<ReturnType<typeof v2Policy>>["files"], retained?: Awaited<ReturnType<typeof v2Policy>>["retained"],
    channelInputs?: { readonly durableEnvironment: SettingsDurableEnvironment | null | undefined; readonly touchesChannels: boolean; readonly cronStarts?: boolean; readonly endpointStarts?: boolean; readonly webhookFolder?: boolean; readonly retainedListenerEnvironment?: Record<string, string | undefined> }) => {
    const pending = channelInputs === undefined ? await input.readCredentialPending?.() : undefined;
    const durable = channelInputs === undefined ? pending === undefined ? undefined : await readDurable() : channelInputs.durableEnvironment;
    const env = channelInputs?.touchesChannels ? { ...(durable?.env ?? input.env), ...channelInputs.retainedListenerEnvironment } : input.env;
    // Managed workers reconstruct trigger paths from durable dotenv, not the
    // previous worker's loaded env. Foreground keeps its live shell overrides.
    const startup = input.managedTriggerInputs ? durable ?? await readDurable() : undefined;
    if (input.managedTriggerInputs && startup == null) return blocked();
    const validator = configCandidateValidator({ cwd: input.cwd, env, configPath: input.configPath }, input.provenance, true);
    const families = (["cron", "endpoints"] as const).filter((family) => family === "cron" ? channelInputs?.cronStarts : channelInputs?.endpointStarts);
    // The next managed start reads the durable environment only: the saved
    // dotenv and the operational allowlist, never what this worker inherited.
    // It is the restart proof.
    const triggerEnvironment = startup != null ? { ...startup.env, ...channelInputs?.retainedListenerEnvironment }
      : families.length && durable?.env !== undefined ? { ...durable.env, ...channelInputs?.retainedListenerEnvironment } : env;
    // A start from this shell keeps this process's own job (or endpoint)
    // values over the dotenv's. When they differ, that start validates the
    // candidate too, and a refusal names the start that would reject the list.
    // The two lists load independently, so each family is its own start.
    const keys = { ...startFamilies, ...(channelInputs?.webhookFolder ? { endpoints: WEBHOOK_FOLDER_START_KEYS } : {}) };
    const shells = durable?.env === undefined ? [] : families.flatMap((family) => {
      const shell = shellStartEnvironment(triggerEnvironment, input.env, keys[family]);
      return startInputs(shell, keys[family]) === startInputs(triggerEnvironment, keys[family]) ? [] : [{ family, env: shell }];
    });
    // Both starts are validated before either failure surfaces, a folder trust failure included.
    const attempt = <T>(run: () => Promise<T>) => run().then((value) => ({ value }), (error: unknown) => ({ error }));
    const unsafe = (error: unknown) => error instanceof UnsafeSettingsPath || error instanceof UnsafeSettingsFolder;
    const managed = await attempt(() => validator(json, candidatePath, routes, files, retained, triggerEnvironment));
    const own = [];
    for (const shell of shells) own.push({ ...shell, result: await attempt(() => validator(json, candidatePath, routes, files, retained, shell.env)) });
    if ("error" in managed) {
      // Only one list's inputs differ between the two: a failure in the managed start alone is that start's.
      const accepted = own.find(({ result }) => "value" in result);
      if (accepted !== undefined) throw new StartRejected("managed", accepted.family, unsafe(managed.error));
      throw managed.error;
    }
    for (const { family, result } of own) if ("error" in result) throw new StartRejected("shell", family, unsafe(result.error));
    const dependency = managed.value;
    const shellDependencies = own.map(({ family, result }) => ({ family, value: (result as { value: typeof dependency }).value }));
    if (pending !== undefined && durable?.fingerprint !== (await readDurable())?.fingerprint) return conflict();
    return {
      // Both starts' job and endpoint inputs and sources are bound into the review.
      evidence: hash(JSON.stringify([dependency.evidence, durable === null ? "env-unknown" : durable?.fingerprint, startup?.fingerprint,
        ...families.map((family) => [family, startInputs(triggerEnvironment, keys[family]), shells.find((shell) => shell.family === family) === undefined ? null
          : startInputs(shells.find((shell) => shell.family === family)!.env, keys[family])]),
        ...shellDependencies.map(({ family, value }) => [family, value.evidence])])),
      assertCurrent: () => { durable?.assertCurrent?.(); startup?.assertCurrent?.(); dependency.triggers.assertCurrent(); for (const { value } of shellDependencies) value.triggers.assertCurrent(); },
      triggers: dependency.triggers,
      // The jobs and endpoints each start loads, as its own validation built them.
      cronJobs: [dependency.triggers.configs.cron.jobs, ...shellDependencies.filter(({ family }) => family === "cron").map(({ value }) => value.triggers.configs.cron.jobs)],
      endpoints: [dependency.triggers.configs.webhook.endpoints, ...shellDependencies.filter(({ family }) => family === "endpoints").map(({ value }) => value.triggers.configs.webhook.endpoints)],
    };
  };
  const receipts = new Map<string, Reviewed>();
  const receiptsV2 = new Map<string, ReviewedV2>();
  const expanded = expandedSettingsRegistry(token);
  const platform = input.policy?.account?.platform ?? process.platform;
  const desktopSupported = input.policy?.desktopSupported ?? (platform === "darwin");
  const policyInput = { cwd: input.cwd, configPath: input.configPath, env: input.env, loadedSettings: input.loaded, ...input.policy };
  const loadedSandbox = () => input.policy?.loadedSandbox?.();
  const path = resolve(input.configPath);
  const source = async (): Promise<Source> => {
    if (input.current?.() === false) return conflict();
    const dir = dirname(path);
    if (await realpath(dir) !== dir) return blocked();
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      const directory = await lstat(dir);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_CONFIG_BYTES || (stat.mode & 0o022) !== 0 || (directory.mode & 0o022) !== 0
        || (process.getuid !== undefined && (stat.uid !== process.getuid() || directory.uid !== process.getuid()))) return blocked();
      const bytes = Buffer.alloc(stat.size + 1);
      let count = 0;
      while (count < bytes.length) {
        const { bytesRead } = await file.read(bytes, count, bytes.length - count, count);
        if (bytesRead === 0) break;
        count += bytesRead;
      }
      const after = await lstat(path);
      if (count !== stat.size || stat.size !== after.size || stat.ino !== after.ino || stat.dev !== after.dev
        || stat.mtimeMs !== after.mtimeMs || stat.ctimeMs !== after.ctimeMs) return conflict();
      const durable = bytes.subarray(0, count);
      return { json: parseSettingsDocument(durable), digest: hash(durable) };
    } finally { await file.close(); }
  };
  function identity(request: { readonly process: AgentSettingsPreviewInput["process"] }): void {
    if (!equal(request.process, processIdentity) || input.current?.() === false) conflict();
  }
  function catalogScope(base: SettingsJson) {
    let durable: MonoAgentConfig | undefined;
    try { durable = resolveJsonMonoAgentConfig({ cwd: input.cwd, json: base }); } catch { /* Invalid current definitions give no admission authority. */ }
    const definitions = durable === undefined ? undefined : resolveConfiguredProviders(durable);
    const stale = durable === undefined || !equal(durable.providers, input.loaded.providers);
    const allowed = new Set(definitions?.entries.filter((p) => p.enabled !== false).map((p) => p.id));
    const durableProviders = new Set<string>();
    const existing = [primaryRef(base), ...(rawFallbacks(base) ?? []).map((r) => record(r)?.model)];
    for (const raw of existing) {
      if (typeof raw !== "string") continue;
      const ref = reference(raw);
      if (ref !== undefined && definitions?.byId.get(ref.provider)?.enabled !== false) {
        allowed.add(ref.provider);
        durableProviders.add(ref.provider);
      }
    }
    const providers = input.catalog.listProviders();
    const discovered = new Set(providers.filter((p) => p.source === "discovered" && durableProviders.has(p.id)).map((p) => p.id));
    const eligible = providers.filter((p) => allowed.has(p.id) && (p.source !== "discovered" || discovered.has(p.id))).map((p) => p.id);
    // Doctor's static resolver cannot know which zero-config routes startup
    // discovered. Only reuse exact, non-embedding roster evidence for providers
    // already in the durable chain. Never probe or expand the approved roster.
    const hasDiscoveredRoute = (ref: NonNullable<ReturnType<typeof reference>>) => !stale && discovered.has(ref.provider)
      && isAutodiscoverableProviderId(ref.provider) && input.catalog.lookup(ref) !== undefined && !input.catalog.isEmbeddingOnly(ref);
    const canonical = (ref: string) => {
      const parsed = reference(ref);
      if (parsed === undefined) return undefined;
      const found = definitions?.byId.get(parsed.provider)?.models?.find((m) => m.name === parsed.model || m.alias === parsed.model);
      return found === undefined ? modelReferenceKey(parsed) : `${parsed.provider}:${found.name}`;
    };
    return { durable, definitions, stale, eligible, canonical, hasDiscoveredRoute };
  }
  async function undoBase(base: Source, version: 1 | 2 = 1) {
    const backupPath = `${path}.bak`;
    const stat = await lstat(backupPath).catch(() => undefined);
    if (stat === undefined) return { reason: "missing" as const };
    if (stat.size > MAX_CONFIG_BYTES * 2) return { reason: "invalid" as const };
    const slot = await readSettingsJsonBackup(path, true);
    if (slot.status !== "ok") return { reason: slot.status === "missing" ? "missing" as const : "invalid" as const };
    if (slot.backup.previousMissing) return { reason: "missing" as const };
    if (slot.backup.intendedSha256 !== base.digest) return { reason: "stale" as const };
    const bytes = Buffer.from(slot.backup.previousBase64, "base64");
    if (hash(bytes) === base.digest || bytes.length > MAX_CONFIG_BYTES) return { reason: "invalid" as const };
    try {
      const json = parseSettingsDocument(bytes);
      if (!equal(plugins(base.json), plugins(json))) return { reason: "plugin-declarations-changed" as const };
      const legacy = await evaluateSettingsInverse(base.json, json, policyInput, { legacy: true });
      if (version === 1 && legacy.kind === "requires-v2-review") return { reason: "invalid" as const };
      return { reason: "eligible" as const, json, bytes, backupDigest: slot.digest, requiresReview: legacy.kind === "requires-v2-review" };
    } catch { return { reason: "invalid" as const }; }
  }
  function evaluate(base: Source, edits: readonly AgentSettingsEdit[]): Candidate {
    const scope = catalogScope(base.json);
    const patch: MutableJson = {};
    const warnings: AgentSettingsEffect[] = [];
    const issues: AgentSettingsIssue[] = [];
    const beforeRows = projectFallbacks(base.json, handles(base.digest), scope.canonical);
    const before = (id: FieldIdV1): AgentSettingsValue => id === "runtime.fallbacks" ? beforeRows : projectedScalar(id, base.json);
    const deferred: FieldIdV1[] = [];
    let finalRows: readonly SettingsJsonValue[] | undefined;
    let rowHandles: readonly (string | undefined)[] | undefined;
    let primary = primaryRef(base.json);
    let context = lookup(base.json, "runtime.model.context1M");
    const changed = new Set<FieldIdV1>();
    const issue = (code: AgentSettingsIssue["code"], field: FieldIdV1, row?: number) => issues.push({ code, field, ...(row === undefined ? {} : { row }) });
    const warn = (code: AgentSettingsEffect["code"], field: FieldIdV1, row?: number) => warnings.push({ code, field, ...(row === undefined ? {} : { row }) });
    for (const edit of edits) {
      const id = edit.field;
      const prev = before(id);
      if (prev.state === "unknown") { issue(id === "runtime.fallbacks" && (rawFallbacks(base.json)?.length ?? 0) > AGENT_SETTINGS_MAX_FALLBACKS ? "too-many-routes" : "invalid-value", id); continue; }
      if (edit.kind === "routes") {
        const rawRows = rawFallbacks(base.json) ?? [];
        const byHandle = new Map(rawRows.map((row, i) => [handles(base.digest)(i), row]));
        const next: SettingsJsonValue[] = [];
        for (const [index, editRow] of edit.rows.entries()) {
          const old = editRow.handle === undefined ? undefined : record(byHandle.get(editRow.handle));
          if (editRow.handle !== undefined && old === undefined) { issue("unknown-row", id, index); continue; }
          const row: MutableJson = { ...old };
          for (const key of ["model", "effort", "context1M", "attempts"] as const) {
            if (editRow[key] === null) delete row[key];
            else if (editRow[key] !== undefined) row[key] = editRow[key];
          }
          if (editRow.attempts != null && (!Number.isInteger(editRow.attempts) || editRow.attempts < 1 || editRow.attempts > 10)) issue("invalid-value", id, index);
          next.push(row as SettingsJsonValue);
        }
        if (issues.some((i) => i.field === id) || equal(rawRows, next)) continue;
        finalRows = next;
        rowHandles = edit.rows.map((r) => r.handle);
        patchLeaf(patch, base.json, edit.field, finalRows);
      } else {
        const value = edit.kind === "unset" ? undefined : normalizedScalar(edit.field, edit.value);
        if (edit.kind === "set" && value === undefined) { issue("invalid-value", id); continue; }
        if (equal(prev, value === undefined ? unsetValue : knownValue(value))) continue;
        if (id === "runtime.model") primary = value;
        else if (id === "runtime.model.context1M") context = value;
        else patchLeaf(patch, base.json, id, value);
      }
      changed.add(id);
      if (edit.kind !== "unset") deferred.push(id);
    }
    if (changed.has("runtime.model") || changed.has("runtime.model.context1M")) {
      const old = primaryRaw(base.json);
      patchLeaf(patch, base.json, "runtime.model", typeof old === "string" && context === undefined ? primary
        : { model: primary!, context1M: context } as SettingsJsonValue);
      // Merge-patch removes context1M on reset and preserves the primary's raw spelling.
    }
    const json = mergeSettingsJsonPatch(base.json, patch);
    for (const id of deferred) if (fieldAvailability(id, json, unsetValue) !== "editable") issue("inapplicable", id);
    const applicableRoute = (field: FieldIdV1, current: unknown, prior: unknown, afterEffort: unknown, beforeEffort: unknown, afterContext: unknown, beforeContext: unknown, row?: number) => {
      if (typeof current !== "string") return;
      const ref = reference(current);
      if (ref === undefined) { issue("invalid-value", field, row); return; }
      const replacement = current !== prior;
      if (replacement && scope.stale) { issue("catalog-stale", field, row); return; }
      const matches = scope.definitions?.byId.get(ref.provider)?.models?.filter((row) => row.name === ref.model || row.alias === ref.model);
      if (replacement && (matches?.length ?? 0) > 1) { issue("model-ambiguous", field, row); return; }
      if (replacement && (!scope.eligible.includes(ref.provider) || input.catalog.lookup(ref) === undefined || input.catalog.isEmbeddingOnly(ref))) {
        issue("model-unavailable", field, row); return;
      }
      if ((replacement || !equal(afterEffort, beforeEffort)) && afterEffort !== undefined) {
        const capability = scope.durable === undefined ? undefined : resolveAdvertisedModelEffort(ref, {
          ...(scope.durable.providers?.local === undefined ? {} : { localProviders: scope.durable.providers.local }),
        });
        if (afterEffort !== "none" && (capability?.reasoning !== true || !capability.effortLevels?.includes(String(afterEffort)))) issue("effort-unsupported", field, row);
        else if (afterEffort === "none" && capability?.reasoning !== false && !capability?.effortLevels?.includes("none")) issue("effort-unsupported", field, row);
      }
      if ((replacement || !equal(afterContext, beforeContext)) && afterContext !== undefined) {
        if (!supportsPiContext1M(modelReferenceKey(ref)) || scope.definitions?.byId.get(ref.provider)?.type !== undefined || scope.durable === undefined) {
          issue("context-unsupported", field, row);
        } else if (afterContext === true && (replacement || beforeContext !== true)) warn("long-context", field, row);
      }
      if (replacement && typeof prior === "string") {
        if (!scope.stale && reference(prior) !== undefined && input.catalog.lookup(reference(prior)!) === undefined) warn("custom-route-removed", field, row);
        if (ref.provider !== reference(prior)?.provider) warn("provider-changed", field, row);
      }
    };
    const primaryChanged = changed.has("runtime.model");
    if (primaryChanged || changed.has("runtime.effort") || changed.has("runtime.model.context1M")) {
      applicableRoute(primaryChanged ? "runtime.model" : changed.has("runtime.effort") ? "runtime.effort" : "runtime.model.context1M",
        primary, primaryRef(base.json), lookup(json, "runtime.effort"), lookup(base.json, "runtime.effort"), context, lookup(base.json, "runtime.model.context1M"));
      if (primaryChanged) warn("conversation-overrides-kept", "runtime.model");
    }
    const fallbackChanged = changed.has("runtime.fallbacks");
    if (fallbackChanged) {
      const srcRows = rawFallbacks(base.json) ?? [];
      const srcHandles = new Map(srcRows.map((r, i) => [handles(base.digest)(i), record(r)]));
      for (const [i, raw] of (finalRows ?? []).entries()) {
        const row = record(raw)!;
        const handle = rowHandles?.[i];
        const prior = handle === undefined ? undefined : srcHandles.get(handle);
        applicableRoute("runtime.fallbacks", row.model, prior?.model, row.effort, prior?.effort, row.context1M, prior?.context1M, i);
      }
      if (!scope.stale) for (const [handle, prior] of srcHandles) {
        if (typeof prior?.model !== "string" || rowHandles?.includes(handle)) continue;
        const ref = reference(prior.model);
        if (ref !== undefined && input.catalog.lookup(ref) === undefined) warn("custom-route-removed", "runtime.fallbacks");
      }
    }
    if (primaryChanged || fallbackChanged) {
      const seen = new Set<string>();
      if (typeof primary === "string") { const key = scope.canonical(primary); if (key !== undefined) seen.add(key); }
      (rawFallbacks(json) ?? []).forEach((raw, row) => {
        const model = record(raw)?.model;
        const key = typeof model === "string" ? scope.canonical(model) : undefined;
        if (key === undefined) return;
        if (seen.has(key)) issue("duplicate-model", fallbackChanged && row < AGENT_SETTINGS_MAX_FALLBACKS ? "runtime.fallbacks" : "runtime.model", fallbackChanged && row < AGENT_SETTINGS_MAX_FALLBACKS ? row : undefined);
        seen.add(key);
      });
    }
    const extraction = "runtime.session.continuity.upkeep.extractionModel";
    const upkeep = "runtime.session.continuity.upkeep.enabled";
    const continuity = "runtime.session.continuity.enabled";
    if (changed.has(extraction)) applicableRoute(extraction, lookup(json, extraction), lookup(base.json, extraction), undefined, undefined, undefined, undefined);
    if (changed.has("agent.name") && typeof lookup(json, "traceability.sourceLabel") === "string" && String(lookup(json, "traceability.sourceLabel")).trim()) warn("trace-label-kept", "agent.name");
    if (changed.has(continuity) && lookup(json, continuity) === false) warn("continuity-disabled", continuity);
    if (changed.has(upkeep) && lookup(json, upkeep) === true && lookup(json, "runtime.session.continuity.ledgerEnabled") !== true) warn("upkeep-ledger-reading", upkeep);
    if ((changed.has(extraction) || primaryChanged) && lookup(json, upkeep) === true) {
      const before = lookup(base.json, extraction) ?? primaryRef(base.json);
      const after = lookup(json, extraction) ?? primary;
      if (typeof before === "string" && typeof after === "string" && reference(before)?.provider !== reference(after)?.provider) warn("upkeep-provider-changed", changed.has(extraction) ? extraction : "runtime.model");
    }
    const projected = fallbackChanged && finalRows !== undefined
      ? projectFallbacks(json, (i) => rowHandles?.[i] ?? handles(base.digest)(AGENT_SETTINGS_MAX_FALLBACKS + i), scope.canonical)
      : projectFallbacks(json, handles(base.digest), scope.canonical);
    const changes = AGENT_SETTINGS_FIELD_IDS.filter((id) => changed.has(id)).map((id) => ({ field: id, before: before(id), after: id === "runtime.fallbacks" ? projected : projectedScalar(id, json) }) as AgentSettingsChange);
    const unique = <T>(items: readonly T[]) => [...new Map(items.map((item) => [JSON.stringify(item), item])).values()].slice(0, AGENT_SETTINGS_MAX_EDITS);
    return { json, patch, changes, issues: unique(issues), warnings: unique(warnings) };
  }
  const serialized = (json: SettingsJson): string => {
    const text = `${JSON.stringify(json, null, 2)}\n`;
    if (Buffer.byteLength(text) > MAX_CONFIG_BYTES || !equal(json, JSON.parse(text))) return blocked();
    return text;
  };
  const checkHeld = async (base: Source, validatePath: string, json: SettingsJson, reviewed: Reviewed) => {
    if (!equal(plugins(base.json), plugins(json))) return blocked();
    const evidence = await validate(json, validatePath, catalogScope(reviewed.intent.kind === "undo" ? json : base.json).hasDiscoveredRoute).catch(blocked);
    if (evidence.evidence !== reviewed.dependencies || input.current?.() === false || now() >= reviewed.expires) return conflict();
    return evidence;
  };
  const sanitized = async <T>(mode: "read" | "preview" | "save", work: () => Promise<T>): Promise<T> => {
    try { return await work(); }
    catch (error) {
      if (error instanceof AgentSettingsError) {
        if (mode === "read" && error.code === "agent_settings_blocked") return fail("agent_settings_unavailable");
        throw error;
      }
      if (error instanceof SettingsJsonError && error.code === "config_conflict") return conflict();
      if (error instanceof SettingsJsonError && error.code === "unsafe_config_write") return mode === "read" ? fail("agent_settings_unavailable") : blocked();
      return fail(mode === "save" ? "agent_settings_outcome_unknown" : "agent_settings_unavailable");
    }
  };
  const saveBase = async (reviewed: Pick<Reviewed, "digest">) => {
    const base = await source().catch((error: unknown) => { if (error instanceof AgentSettingsError) throw error; return conflict(); });
    if (base.digest !== reviewed.digest) return conflict();
    return base;
  };
  const saveGuard = (base: Source) => ({ expectedVersion: base.digest, log: input.log ?? console.info });
  const writeEdit = async (base: Source, reviewed: Reviewed, edits: readonly AgentSettingsEdit[], commit?: GuardedSettingsJsonWrite["commit"], proposed?: (triggers: SettingsTriggerInputs) => void) => {
    const initial = evaluate(base, edits);
    if (initial.issues.length || subagentAgentDefaultEditRefused(base.json, initial.json, false) || hash(serialized(initial.json)) !== reviewed.result || !equal(initial.warnings, reviewed.effects)) return conflict();
    let checkInputs: (() => void) | undefined;
    return await writeSettingsJson({ path, patch: initial.patch, guarded: { ...saveGuard(base),
      assertBeforePublish: () => { try { checkInputs?.(); } catch { conflict(); } },
      ...(commit === undefined ? {} : { commit }),
      validate: async (json, candidatePath) => {
        const current = await source();
        if (current.digest !== base.digest || hash(serialized(json)) !== reviewed.result) return conflict();
        const next = evaluate(current, edits);
        if (next.issues.length || subagentAgentDefaultEditRefused(current.json, json, false) || !equal(next.warnings, reviewed.effects)) return conflict();
        commit?.signal.throwIfAborted();
        const evidence = await checkHeld(current, candidatePath, json, reviewed);
        checkInputs = evidence.assertCurrent;
        proposed?.(evidence.triggers);
      },
    } });
  };
  let busy = false;
  const managed = input.managedRestart;
  const scopedToken = (receipt: string) => token("v2-receipt", receipt);
  const v2Envelope = { version: 2 as const, process: processIdentity };
  async function v2Candidate(base: Source, intent: Exclude<SettingsV2Intent, { kind: "undo" }>, helpers: boolean, antigravity: boolean, subagentAllModels: boolean, subagentAgentDefault: boolean) {
    const issues: SettingsV2Issue[] = [];
    let edits: readonly SettingsV2Edit[];
    if (intent.kind === "subagents-enable") {
      const config = resolveJsonMonoAgentConfig({ cwd: input.cwd, json: base.json });
      if (isAgentToolDenied(config.tools.disallowedTools)) issues.push({ code: "needs-agent-tools", field: "subagents.enabled" });
      const allow = withRequiredSetupTools(config.tools.allowedTools, ["Agent"]);
      edits = [{ kind: "set", field: "subagents.enabled", value: true },
        ...(allow === config.tools.allowedTools ? [] : [{ kind: "set" as const, field: "tools.allowedTools" as const, value: allow }])];
    } else edits = intent.kind === "edit" ? intent.edits : [];
    const v1 = evaluate(base, intent.kind === "edit" ? intent.basic : []);
    const v2 = expanded.evaluate(v1.json, base.digest, edits, input.loaded, desktopSupported, platform, { helpers, antigravity, subagentAllModels, subagentAgentDefault });
    const patch = { ...v1.patch, ...v2.patch };
    // A console without Helpers can't show inherited grants or named models, so
    // it may not turn on delegation for a file that uses them.
    // Nor may it introduce them: it couldn't read or undo what it wrote.
    // A console without Antigravity CLI cells can neither add nor change such profiles.
    if (antigravityEditRefused(base.json, v2.candidate, antigravity) || allModelEditRefused(base.json, v2.candidate, subagentAllModels)
      || subagentAgentDefaultEditRefused(base.json, v2.candidate, subagentAgentDefault)) issues.push({ code: "invalid-value", field: "subagents.definitions" });
    else if (!helpers && usesHelperSemantics(v2.candidate) && !usesHelperSemantics(base.json)) issues.push({ code: "invalid-value", field: "subagents.definitions" });
    else if (!helpers && usesHelperSemantics(v2.candidate)) {
      const active = (json: SettingsJson) => { try { const c = resolveJsonMonoAgentConfig({ cwd: input.cwd, json }); return c.subagents?.enabled === true && isAgentToolAllowed(c.tools.allowedTools, c.tools.disallowedTools); } catch { return false; } };
      if (active(v2.candidate) && !active(base.json)) issues.push({ code: "inapplicable", field: "subagents.enabled" });
    }
    return { patch, json: v2.candidate, changes: v2.changes, basicChanges: v1.changes,
      warnings: v1.warnings, basicIssues: v1.issues.slice(0, AGENT_SETTINGS_MAX_EDITS - 1), issues: [...issues, ...v2.issues].slice(0, AGENT_SETTINGS_MAX_EDITS) };
  }
  async function v2Policy(base: Source, candidate: SettingsJson, undo: boolean) {
    if (!equal(plugins(base.json), plugins(candidate))) return blocked();
    const state = loadedSandbox();
    const options = state === undefined ? {} : { loadedSandbox: state };
    const touchesCron = !equal(base.json.cron, candidate.cron);
    const touchesEndpoints = endpointInputsChanged(base.json, candidate);
    const touchesChannels = !equal(base.json.telegram, candidate.telegram) || !equal(base.json.slack, candidate.slack)
      || listenerGroups.some((group) => listenerSectionChanged(group, base.json, candidate)) || touchesCron;
    // A drafted primary model changes the route of every job and endpoint that
    // inherits it: each start validates the candidate and names what it loads.
    const primaryDrafted = !undo && !equal(primaryRef(base.json), primaryRef(candidate));
    const cronStarts = touchesCron || primaryDrafted;
    const endpointStarts = touchesEndpoints || primaryDrafted;
    const channelPending = await input.readCredentialPending?.();
    const durableEnvironment = touchesChannels || channelPending !== undefined || cronStarts || endpointStarts ? await readDurable() : undefined;
    const channelInputs = { durableEnvironment, touchesChannels, cronStarts, endpointStarts, webhookFolder: triggerFolderChanged("webhook", base.json, candidate) };
    const policyDurable = touchesChannels || endpointStarts || channelPending !== undefined ? durableEnvironment : undefined;
    const context: SettingsPolicyInput = { ...policyInput, ...(policyDurable === undefined ? {} : { durableEnvironment: policyDurable }),
      ...(channelPending === undefined ? {} : { channelPending }) };
    if (undo) {
      const inverse = await evaluateSettingsInverse(base.json, candidate, context, options);
      if (inverse.kind !== "reviewed") return blocked();
      return { ...inverse, channelInputs: { ...channelInputs, retainedListenerEnvironment: inverse.retainedListenerEnvironment } };
    }
    const policy = await evaluateSettingsPolicy(base.json, candidate, context, options);
    return { ...policy, channelInputs: { ...channelInputs, retainedListenerEnvironment: policy.retainedListenerEnvironment } };
  }
  const loadedDestinations = async () => await input.readNotifyDestinations?.().catch(() => undefined);
  function effortAdmitted(eligible: ReturnType<typeof catalogScope>, ref: NonNullable<ReturnType<typeof reference>>, value: unknown) {
    const capability = eligible.durable === undefined ? undefined : resolveAdvertisedModelEffort(ref, {
      ...(eligible.durable.providers?.local === undefined ? {} : { localProviders: eligible.durable.providers.local }) });
    return value !== "none" ? capability?.reasoning === true && capability.effortLevels?.includes(String(value)) === true
      : capability?.reasoning === false || capability?.effortLevels?.includes("none") === true;
  }
  /**
   * A drafted primary model changes the route of every job that inherits it.
   * A retained effort is checked on each job a start loads (config, folder,
   * environment or older single-job settings), as that start's validation
   * built the list; rows a start does not load are not its jobs.
   */
  function retainedEffortIssue(before: SettingsJson, after: SettingsJson, policy: Awaited<ReturnType<typeof v2Policy>>,
    starts: readonly (readonly { readonly model?: string | undefined; readonly effort?: unknown }[])[], field: "cron.jobs" | "webhook.endpoints" = "cron.jobs"): SettingsV2Issue | undefined {
    if (equal(primaryRef(before), primaryRef(after))) return undefined;
    const eligible = catalogScope(before);
    const primary = policy.after.runtime.model;
    return starts.some((jobs) => jobs.some((job) => job.model === undefined && job.effort !== undefined && !effortAdmitted(eligible, primary, job.effort)))
      ? { code: "effort-unsupported", field } : undefined;
  }
  function candidateIssues(baseForCatalog: SettingsJson, policy: Awaited<ReturnType<typeof v2Policy>>, changed: readonly { readonly field: string }[],
    jobs?: { readonly before: SettingsJson; readonly after: SettingsJson; readonly destinations: readonly NotifyDestination[] | undefined }) {
    const ids = new Set(changed.map(({ field }) => field));
    const issues: SettingsV2Issue[] = [];
    const { before, after } = policy;
    if (ids.has("subagents.enabled") && after.subagents?.enabled && !isAgentToolAllowed(after.tools.allowedTools, after.tools.disallowedTools)) {
      issues.push({ code: "needs-agent-tools", field: "subagents.enabled" });
    }
    if (ids.has("subagents.instances.enabled") && after.subagents?.instances?.enabled && !persistentSubagentsEnabled(after)) {
      issues.push({ code: "needs-agent-tools", field: "subagents.instances.enabled" });
    }
    const eligible = catalogScope(baseForCatalog);
    const defaultsModel = (config: MonoAgentConfig) => config.subagents?.definitionDefaults?.model === undefined ? undefined : [{ model: config.subagents.definitionDefaults.model }];
    for (const [field, rows, prior] of [["subagents.definitions", after.subagents?.definitions, before.subagents?.definitions],
      ["subagents.models", after.subagents?.models, before.subagents?.models],
      ["subagents.definitions.defaults.model", defaultsModel(after), defaultsModel(before)]] as const) {
      if (!ids.has(field)) continue;
      if (rows?.some((row) => row.model !== undefined && !prior?.some((old) => equal(old.model, row.model))
        && (eligible.stale || !eligible.eligible.includes(row.model.provider) || input.catalog.lookup(row.model) === undefined || input.catalog.isEmbeddingOnly(row.model)))) {
        issues.push({ code: "model-unavailable", field });
      }
    }
    // Model and effort overrides use the loaded catalog and effort admission,
    // like helper profiles. Whenever either changes, the resulting route is
    // checked: an effort on an inherited model against the model the agent
    // loaded, or the primary the draft saves. Retained efforts on a changed
    // primary are checked per start, after validation (retainedEffortIssue).
    for (const [field, list] of [["cron.jobs", { id: (row: Record<string, unknown>) => typeof row.id === "string" ? row.id : undefined }], ["webhook.endpoints", endpointRows]] as const) {
      if (!ids.has(field) || jobs === undefined) continue;
      const primaryChanged = !equal(primaryRef(jobs.before), primaryRef(jobs.after));
      const prior = new Map((Array.isArray(lookup(jobs.before, field)) ? lookup(jobs.before, field) as unknown[] : [])
        .flatMap((row) => { const r = record(row), id = r === undefined ? undefined : list.id(r); return id === undefined ? [] : [[id, r!] as const]; }));
      const rows = Array.isArray(lookup(jobs.after, field)) ? lookup(jobs.after, field) as unknown[] : [];
      const inherited = primaryChanged ? after.runtime.model : input.loaded.runtime.model;
      let model = false, effort = false;
      for (const raw of rows) {
        const row = record(raw);
        if (row === undefined) continue;
        const id = list.id(row);
        const saved = id === undefined ? undefined : prior.get(id);
        const modelChanged = row.model !== saved?.model, effortChanged = row.effort !== saved?.effort;
        if (!modelChanged && !effortChanged) continue;
        const ref = typeof row.model === "string" ? reference(row.model) : row.model === undefined ? inherited : undefined;
        if (modelChanged && row.model !== undefined && (ref === undefined || eligible.stale || !eligible.eligible.includes(ref.provider)
          || input.catalog.lookup(ref) === undefined || input.catalog.isEmbeddingOnly(ref))) { model = true; continue; }
        if (row.effort === undefined || ref === undefined) continue;
        if (!effortAdmitted(eligible, ref, row.effort)) effort = true;
      }
      if (model) issues.push({ code: "model-unavailable", field });
      if (effort) issues.push({ code: "effort-unsupported", field });
      const env = cronStartEnvironment(policy.channelInputs.durableEnvironment?.env, input.env);
      issues.push(...(field === "cron.jobs" ? cronDestinationIssues(jobs.before, jobs.after, jobs.destinations, env) : endpointDestinationIssues(jobs.before, jobs.after, jobs.destinations, env)));
    }
    return issues;
  }
  const v2 = {
    groups: SETTINGS_V2_GROUPS,
    read: (group: SettingsV2Group, options?: SettingsV2ReadOptions) => sanitized("read", async () => {
      const helpers = options?.helpers === true;
      const antigravity = options?.antigravity === true;
      const subagentAllModels = helpers && antigravity && options?.subagentAllModels === true;
      const subagentAgentDefault = subagentAllModels && options?.subagentAgentDefault === true;
      const base = await source();
      const channel = group === "telegram" || group === "slack" ? group : undefined;
      const listenerGroup = isSettingsV2Listener(group) ? group : undefined;
      const durable = channel === undefined && listenerGroup === undefined ? undefined : await readDurable();
      const effectiveEnv = durable === null ? {} : durable?.env ?? input.env;
      const setup = channel === undefined ? undefined : channelSetup(channel, base.json, durable === null ? null : effectiveEnv, input.env, (await input.readCredentialPending?.())?.(channel), await input.readCredentialShadow?.());
      const listener = listenerGroup === undefined ? undefined : listenerProjection(listenerGroup, base.json, durable?.env ?? null, input.env,
        input.readListener?.(listenerGroup), (await input.readCredentialPending?.())?.(listenerGroup), await input.readCredentialShadow?.());
      const loadedTelegramPollWatchdogMs = channel === "telegram" ? input.readTelegramPollWatchdog?.() : undefined;
      // Scheduled jobs: sources, read-only Automations state and loaded destinations. Never resets control state.
      const cronDurable = group === "cron" ? await readDurable() : undefined;
      const cron = group === "cron" ? await cronProjection(base.json, { durable: cronDurable === null ? null : cronDurable?.env, live: input.env }, input.cwd, {
        ...(input.policy?.inspectCronControl === undefined ? {} : { inspect: input.policy.inspectCronControl }), destinations: await loadedDestinations() }) : undefined;
      // Webhook endpoints: sources, the built-in endpoint and loaded destinations.
      const endpointsDurable = group === "webhook-endpoints" ? await readDurable() : undefined;
      const endpoints = group === "webhook-endpoints" ? await endpointProjection(base.json, { durable: endpointsDurable === null ? null : endpointsDurable?.env, live: input.env }, input.cwd,
        { destinations: await loadedDestinations() }) : undefined;
      const folderEnv = group === "trigger-folders" ? await readDurable() : undefined;
      const folders = group !== "trigger-folders" ? undefined : await Promise.all((["cron", "webhook"] as const).map((kind) =>
        triggerFolderProjection(kind, base.json, input.cwd, folderEnv === null ? null : folderEnv?.env, input.env)));
      const backup = await undoBase(base, 2);
      const mcpPath = lookup(base.json, "tools.mcpConfigPath");
      const mcp = typeof mcpPath === "string" && group !== "sandbox" ? input.policy?.loadedMcp?.(resolve(input.cwd, mcpPath.trim())) : undefined;
      const fields = SETTINGS_V2_FIELD_IDS.filter((id) => SETTINGS_V2_FIELDS[id][0] === group)
        .map((id) => {
          const field = expanded.project(id, base.json, base.digest, input.loaded, desktopSupported, platform, { helpers, antigravity, subagentAllModels, subagentAgentDefault });
          if (folders !== undefined && (id === "cron.dir" || id === "webhook.dir")) {
            const folderBinding = folders[id === "cron.dir" ? 0 : 1]!;
            const { source, state } = folderBinding.managed;
            const code = folderEnv === null ? "durable-env-unavailable" as const : source === "environment" || source === "host" ? "environment" as const
              : state === "oversized" ? "collection-too-large" as const : undefined;
            return { id, saved: field.saved, folderBinding, ...(code === undefined ? {} : { unavailable: { code } }) };
          }
          const name = channelEnvNames.get(id) ?? listenerEnvNames.get(id);
          if (name !== undefined && (effectiveEnv[name]?.trim() || listenerGroup !== undefined && input.env[name]?.trim())) {
            const saved = channelEnvironmentValue(id, effectiveEnv[name]?.trim() ? effectiveEnv[name]! : input.env[name]!);
            return { ...field, saved, environment: name, unavailable: { code: saved.state === "oversized" ? "collection-too-large" as const : "environment" as const } };
          }
          if (id === "cron.jobs" && cron !== undefined && field.unavailable === undefined) {
            // A winning environment list keeps config rows but makes them read-only;
            // the older single-job fields refuse new list rows until moved.
            if (cron.list === "environment") return { ...field, environment: CRON_JOBS_ENV, unavailable: { code: "environment" as const } };
            if (cron.list === "legacy") return { ...field, unavailable: { code: "cron-legacy" as const } };
            if (cronDurable === null) return { ...field, unavailable: { code: "durable-env-unavailable" as const } };
          }
          if (id === "webhook.endpoints" && endpoints !== undefined && field.unavailable === undefined) {
            // As for jobs: an environment list keeps config rows read-only, and the
            // older single-endpoint fields refuse new list rows until moved.
            if (endpoints.list === "environment") return { ...field, environment: ENDPOINTS_ENV, unavailable: { code: "environment" as const } };
            if (endpoints.list === "legacy") return { ...field, unavailable: { code: "endpoint-legacy" as const } };
            if (endpointsDurable === null) return { ...field, unavailable: { code: "durable-env-unavailable" as const } };
          }
          if (setup?.activation !== undefined && id === `${channel}.enabled`
              && (field.saved.state !== "value" || field.saved.value !== true || (setup.activation.target === "credential-setup" || setup.activation.target === "environment"))) {
            return { ...field, unavailable: { code: setup.activation.code } };
          }
          if (field.unavailable === undefined && mcpPath !== undefined && mcp === undefined
              && (id === "tools.mcpRequestContextServers" || id === "tools.continuationServers")) {
            return { ...field, unavailable: { code: "mcp-unavailable" as const } };
          }
          return field;
        });
      const names = (values: readonly string[], pattern: RegExp, max: number) => [...new Set(values.filter((name) => pattern.test(name)))].slice(0, max);
      const observed = input.policy?.toolNames?.();
      const roster = observed === undefined ? undefined : names(observed, /^[a-zA-Z0-9._-]{1,128}$/u, 128);
      const inventory = toolInventory(input.loaded, roster);
      const mcpServers = (mcp ?? []).filter(({ name }) => name.length <= 128).slice(0, 32).map(({ name, transport }) => ({ name, transport }));
      const peers = group !== "delegation" ? [] : names(await input.policy?.peerIdentities?.().catch(() => []) ?? [], /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u, 128);
      const sandbox = group !== "sandbox" ? undefined : await (async () => {
        // The running boundary is what this process started with: the loaded
        // core config with the ProcessJobs settings prepared at start, never a
        // newly saved jobs block.
        const loadedJobs = input.policy?.loadedProcessJobs?.();
        const running = sandboxProjection(input.loaded,
          await (input.policy?.sandboxBoundary ?? inspectEffectiveSandboxBoundary)(input.loaded, { ...policyInput, ...(loadedJobs === undefined ? {} : { settings: loadedJobs }) })
            .catch(() => fail("agent_settings_unavailable")), loadedSandbox());
        // Keep the actual loaded boundary separate from the durable settings.
        // An invalid hand-edit must still let the individual fields report
        // their invalid/opaque state, including the repairable fallback pair.
        const workspace = input.loaded.runtime.workspace;
        let saved: MonoAgentConfig["sandbox"];
        try { saved = readSandboxConfig(base.json.sandbox, workspace); }
        catch {
          const mode = lookup(base.json, "sandbox.mode") === "off" ? "off" : "native";
          saved = readSandboxConfig({ mode }, workspace);
        }
        const configured: "native" | "off" | "omitted" = saved?.mode ?? "omitted";
        return { ...running, configured, ...(running.configured === configured ? {} : { loadedMode: running.configured }),
          network: saved?.network.mode ?? "all", fallback: saved?.fallback ?? "fail-closed" };
      })();
      const background = group !== "helpers" ? undefined : await helpersBackgroundProjection({ json: base.json, cwd: input.cwd, configPath: input.configPath, env: input.env,
        platform, inspect: input.policy?.sandboxBoundary ?? inspectEffectiveSandboxBoundary, loaded: input.readBackground?.() });
      const result = { ...v2Envelope, group, revision: revision(base.digest), fields, ...inventory, mcpServers, peers, ...(background === undefined ? {} : { background }),
        ...(antigravity && group === "delegation" ? { antigravity: true as const } : {}),
        ...(subagentAllModels && group === "delegation" ? { subagentAllModels: true as const } : {}),
        ...(subagentAgentDefault && group === "delegation" ? { subagentAgentDefault: true as const } : {}),
        undo: backup.reason === "eligible" && backup.requiresReview ? "requires-v2-review" as const : backup.reason,
        ...(sandbox === undefined ? {} : { sandbox }), ...(setup === undefined ? {} : { channelSetup: setup }),
        ...(loadedTelegramPollWatchdogMs === undefined ? {} : { loadedTelegramPollWatchdogMs }), ...(listener === undefined ? {} : { listener }), ...(cron === undefined ? {} : { cron }), ...(endpoints === undefined ? {} : { endpoints }) };
      if (Buffer.byteLength(JSON.stringify(result)) > SETTINGS_V2_RESPONSE_BYTES) return fail("agent_settings_response_too_large");
      if ((await source()).digest !== base.digest) return conflict();
      return result;
    }),
    preview: (raw, options) => sanitized("preview", async (): Promise<SettingsV2Preview> => {
      const antigravity = options?.antigravity === true;
      const requestedAllModels = antigravity && options?.subagentAllModels === true;
      const request = parseSettingsV2PreviewInput(raw, { subagentAllModels: requestedAllModels, subagentAgentDefault: requestedAllModels && options?.subagentAgentDefault === true });
      identity(request);
      if (busy) return conflict();
      busy = true;
      try {
        const base = await source(), rev = revision(base.digest);
        if (request.revision !== rev) return conflict();
        const header = { ...v2Envelope, revision: rev, intent: request.intent.kind,
          changes: [], basicChanges: [], warnings: [], basicIssues: [], effects: [], issues: [] };
        const refuse = (code: SettingsV2Issue["code"]): SettingsV2Preview => ({ ...header, kind: "blocked", issues: [{ code }] });
        const undo = request.intent.kind === "undo" ? await undoBase(base, 2) : undefined;
        if (undo !== undefined && undo.reason !== "eligible") return refuse(undo.reason === "plugin-declarations-changed" ? undo.reason : "undo-unavailable");
        const groups = request.groups ?? [];
        const subagentAllModels = requestedAllModels && groups.includes("helpers") && groups.includes("delegation");
        const subagentAgentDefault = subagentAllModels && options?.subagentAgentDefault === true;
        // Channel, Scheduled jobs and Webhook endpoints data reach only callers whose review scope names them.
        const canShow = (group: SettingsV2Group) => !(SETTINGS_V2_CREDENTIAL_CHANNELS as readonly SettingsV2Group[]).includes(group) && group !== "cron" && group !== "webhook-endpoints" && group !== "trigger-folders" && group !== "helpers" || groups.includes(group);
        if (request.intent.kind === "edit" && request.intent.edits.some(({ field }) => !canShow(SETTINGS_V2_FIELDS[field][0]))) return fail("agent_settings_unsupported");
        if (request.intent.kind === "credential-reconcile") {
          const { card, choice } = request.intent;
          if (!canShow(card)) return fail("agent_settings_unsupported");
          const plan = await inspectCredentialReconciliation({ ...input, card, choice }).catch(() => undefined);
          if (plan === undefined) {
            const pending = (await input.readCredentialPending?.())?.(card);
            return refuse(pending === "credential-fence-unreadable" ? pending : "candidate-invalid");
          }
          if (plan.version !== base.digest) return conflict();
          const field = isSettingsV2Listener(card) ? listenerEnabledField(card) : `${card}.enabled` as const;
          const before = expanded.value(field, base.json, base.digest);
          const after = expanded.value(field, plan.candidate, base.digest);
          const changes = equal(before, after) ? [] : [{ field, before, after }];
          const effects = plan.effects;
          const expires = now() + RECEIPT_MS;
          const receipt = scopedToken(randomBytes(32).toString("hex"));
          for (const [key, value] of receiptsV2) if (value.expires <= now()) receiptsV2.delete(key);
          if (receiptsV2.size >= MAX_RECEIPTS) receiptsV2.delete(receiptsV2.keys().next().value!);
          receiptsV2.set(receipt, { digest: base.digest, intent: request.intent, dependencies: plan.evidence, result: hash(serialized(plan.candidate)),
            expires, policy: "", groups, antigravity, subagentAllModels, subagentAgentDefault, effects: [], inverseEffects: effects, changeCount: changes.length, restartUnavailable: true });
          return { ...header, kind: "ready", changes, effects, restartUnavailable: "credential-setup-unfinished", restartChannel: card,
            ...(choice === "keep-disabled" && plan.patch === undefined ? { clearWithoutConfig: true as const } : {}), receipt, expiresAt: new Date(expires).toISOString() };
        }
        const draft = request.intent.kind === "undo" ? undefined : await v2Candidate(base, request.intent, canShow("helpers"), antigravity, subagentAllModels, subagentAgentDefault);
        if (undo?.reason === "eligible" && helpersInverseRefused(base.json, undo.json, canShow("helpers"), antigravity, subagentAllModels, subagentAgentDefault)) return refuse("undo-unavailable");
        const summary = draft === undefined ? header : { ...header, changes: draft.changes, basicChanges: draft.basicChanges, warnings: draft.warnings, basicIssues: draft.basicIssues, issues: draft.issues };
        if (draft && (draft.issues.length || draft.basicIssues.length)) {
          const response = { ...summary, kind: "blocked" as const, warnings: [] };
          return Buffer.byteLength(JSON.stringify(response)) > SETTINGS_V2_RESPONSE_BYTES ? refuse("response-too-large") : response;
        }
        if (draft && equal(draft.json, base.json)) return { ...header, kind: "no-op" };
        if (draft && draft.changes.length + draft.basicChanges.length > AGENT_SETTINGS_MAX_EDITS) return refuse("collection-too-large");
        if (draft && !draft.changes.length && !draft.basicChanges.length) return refuse("invalid-value");
        const candidate = undo?.json ?? draft!.json;
        let policy: Awaited<ReturnType<typeof v2Policy>>, bytes: string | Buffer, dependencies: string;
        try {
          policy = await v2Policy(base, candidate, undo !== undefined);
          if (!subagentAllModels && policy.effects.some(({ code }) => code === "subagent-all-models")) return refuse("invalid-value");
          const issues = [...policy.issues, ...(undo === undefined ? candidateIssues(base.json, policy, draft?.changes ?? [], { before: base.json, after: candidate, destinations: await loadedDestinations() }) : [])];
          if (issues.length) return { ...header, kind: "blocked", issues: issues.map((issue) => issue.field !== undefined && !canShow(SETTINGS_V2_FIELDS[issue.field][0]) ? { code: "candidate-invalid" as const } : issue) };
          bytes = undo?.bytes ?? serialized(candidate);
          const validated = await withConfigCandidate(bytes, (candidatePath) => validate(candidate, candidatePath, catalogScope(undo === undefined ? base.json : candidate).hasDiscoveredRoute, policy.files, policy.retained, policy.channelInputs));
          dependencies = validated.evidence;
          const retainedEffort = undo === undefined ? retainedEffortIssue(base.json, candidate, policy, validated.cronJobs) : undefined;
          if (retainedEffort !== undefined) return { ...header, kind: "blocked", issues: [canShow("cron") ? retainedEffort : { code: "candidate-invalid" }] };
          const retainedEndpointEffort = undo === undefined ? retainedEffortIssue(base.json, candidate, policy, validated.endpoints, "webhook.endpoints") : undefined;
          if (retainedEndpointEffort !== undefined) return { ...header, kind: "blocked", issues: [canShow("webhook-endpoints") ? retainedEndpointEffort : { code: "candidate-invalid" }] };
          const checked = await v2Policy(base, candidate, undo !== undefined);
          if (checked.dependencies !== policy.dependencies || !equal(checked.effects, policy.effects)) return conflict();
          try { policy.assertTriggerFoldersCurrent(); validated.assertCurrent(); } catch { return conflict(); }
        } catch (error) {
          if (error instanceof AgentSettingsError && error.code === "agent_settings_conflict") throw error;
          if (error instanceof MonoAgentConfigError && error.code === "invalid_model_reference" && typeof error.details.providerId === "string"
            && (draft?.changes.some(({ field }) => field === "providers") || undo && !equal(canonicalProviderRows(base.json.providers), canonicalProviderRows(candidate.providers)))) {
            return { ...header, kind: "blocked", issues: [{ code: "route-stranded", field: "providers" }] };
          }
          if (error instanceof StartRejected) {
            // A folder trust failure stays one; a console that reviewed the list learns which start's.
            const [group, field, code] = error.family === "cron" ? ["cron", "cron.jobs", "cron-start-rejected"] as const : ["webhook-endpoints", "webhook.endpoints", "endpoint-start-rejected"] as const;
            return { ...header, kind: "blocked", issues: [!canShow(group) ? { code: error.unsafe ? "unsafe-path" : "candidate-invalid" }
              : error.unsafe ? { code: "unsafe-path", field, start: error.start } : { code, field, start: error.start, reason: "invalid" }] };
          }
          return refuse(error instanceof UnsafeSettingsPath || error instanceof UnsafeSettingsFolder ? "unsafe-path" : "candidate-invalid");
        }
        const expires = now() + RECEIPT_MS;
        const receipt = scopedToken(randomBytes(32).toString("hex"));
        const changes = undo ? SETTINGS_V2_FIELD_IDS.filter((id) => canShow(SETTINGS_V2_FIELDS[id][0])).filter((id) => id === "providers" ? !equal(canonicalProviderRows(base.json.providers), canonicalProviderRows(candidate.providers))
          : !equal(lookup(base.json, id), lookup(candidate, id)) || id === "tools.web.search.searxng.endpoint" && !equal(lookup(base.json, "tools.web.search.endpoint"), lookup(candidate, "tools.web.search.endpoint")))
          .map((id) => ({ field: id, before: expanded.value(id, base.json, base.digest), after: expanded.value(id, candidate, undo.backupDigest) })) : summary.changes;
        const basicChanges = undo ? AGENT_SETTINGS_FIELD_IDS.flatMap((id): AgentSettingsChange[] => {
          const project = (json: SettingsJson, digest: string) => id === "runtime.fallbacks"
            ? projectFallbacks(json, handles(digest), catalogScope(json).canonical) : projectedScalar(id, json);
          const prior = project(base.json, base.digest), after = project(candidate, undo.backupDigest);
          const equalValue = id === "runtime.fallbacks" ? equal(rawFallbacks(base.json), rawFallbacks(candidate)) : equal(prior, after);
          return equalValue ? [] : [{ field: id, before: prior, after } as AgentSettingsChange];
        }) : summary.basicChanges;
        if (basicChanges.length + changes.length > AGENT_SETTINGS_MAX_EDITS) return refuse("collection-too-large");
        const visibleEffects = policy.effects.filter(({ channel, start }) => start !== undefined ? canShow("trigger-folders") : channel === undefined || canShow(channel));
        // An edit from a console without Webhook endpoints may still change how inheriting
        // endpoints answer (the listener default): that is not a restored setting, so it is
        // left out rather than disclosed as one. Undo discloses every hidden change.
        const hidden = policy.effects.filter((effect) => !visibleEffects.includes(effect));
        const other = hidden.some(({ channel }) => undo || channel !== "webhook-endpoints") || undo && (SETTINGS_V2_CREDENTIAL_CHANNELS.some((channel) => !canShow(channel) && (isSettingsV2Listener(channel)
          ? listenerSectionChanged(channel, base.json, candidate) : !equal(candidate[channel], base.json[channel])))
          || !canShow("cron") && !equal(lookup(candidate, "cron.jobs"), lookup(base.json, "cron.jobs"))
          || !canShow("webhook-endpoints") && !equal(lookup(candidate, "webhook.endpoints"), lookup(base.json, "webhook.endpoints"))
          || !canShow("trigger-folders") && (["cron", "webhook"] as const).some((kind) => triggerFolderChanged(kind, base.json, candidate)));
        if (other && !visibleEffects.some(({ code }) => code === "other-config-restored")) visibleEffects.push({ code: "other-config-restored" });
        const pending = (await input.readCredentialPending?.());
        const pendingChannels = SETTINGS_V2_CREDENTIAL_CHANNELS.filter((channel) => pending?.(channel) !== undefined);
        const hasPending = pendingChannels.length > 0;
        const restartChannel = pendingChannels.length === 1 && canShow(pendingChannels[0]!) ? pendingChannels[0] : undefined;
        const result = { ...summary, changes, basicChanges, kind: "ready", receipt, expiresAt: new Date(expires).toISOString(), effects: visibleEffects, ...(policy.sandbox === undefined ? {} : { sandbox: policy.sandbox }),
          ...(hasPending && request.groups !== undefined ? { restartUnavailable: "credential-setup-unfinished" as const, ...(restartChannel === undefined ? {} : { restartChannel }) } : policy.mcpBindingChanged ? { restartUnavailable: "mcp-binding-changed" as const } : policy.promptBindingChanged ? { restartUnavailable: "prompt-binding-changed" as const } : policy.browserBindingChanged ? { restartUnavailable: "browser-binding-changed" as const } : {}) } as const;
        if (Buffer.byteLength(JSON.stringify(result)) > SETTINGS_V2_RESPONSE_BYTES) return refuse("response-too-large");
        if ((await source()).digest !== base.digest) return conflict();
        // Receipts retain only the reviewed draft in memory, never in the browser's storage or a durable record.
        for (const [key, value] of receiptsV2) if (value.expires <= now()) receiptsV2.delete(key);
        if (receiptsV2.size >= MAX_RECEIPTS) receiptsV2.delete(receiptsV2.keys().next().value!);
        receiptsV2.set(receipt, { digest: base.digest, intent: request.intent, dependencies, result: hash(bytes), effects: result.warnings,
          policy: policy.dependencies, inverseEffects: policy.effects, groups, antigravity, subagentAllModels, subagentAgentDefault, expires, changeCount: result.changes.length + result.basicChanges.length,
          restartUnavailable: hasPending || policy.mcpBindingChanged || policy.promptBindingChanged || policy.browserBindingChanged, ...(undo === undefined ? {} : { backupDigest: undo.backupDigest }),
          ...(policy.cronControl === undefined ? {} : { cronControl: policy.cronControl.evidence }) });
        return result;
      } finally { busy = false; }
    }),
    // The operator's picker requests a prompt-free ACP listing on demand or on manual refresh.
    // One listing at a time per agent: concurrent requests from any console share it.
    antigravityModels: async (raw: unknown) => {
      const request = parseSettingsV2AntigravityModelsInput(raw);
      identity(request);
      const key = resolve(input.configPath);
      let discovering = antigravityDiscoveries.get(key);
      if (discovering === undefined) {
        const run: Promise<AntigravityModelDiscovery> = Promise.resolve().then(async () => {
          let sandbox: AntigravityDiscoverySandbox | undefined;
          try { sandbox = await input.antigravityDiscoverySandbox?.(); } catch { sandbox = { blocked: true }; }
          return await (input.discoverAntigravityModels ?? discoverAntigravityModels)(input.loaded, sandbox, input.env);
        }).catch((): AntigravityModelDiscovery => ({ status: "unavailable", reason: "failed", models: [], checkedAt: new Date().toISOString() }))
          .finally(() => { if (antigravityDiscoveries.get(key) === run) antigravityDiscoveries.delete(key); });
        antigravityDiscoveries.set(key, run);
        discovering = run;
      }
      return { ...v2Envelope, ...await discovering };
    },
    save: (raw) => sanitized("save", async () => {
      const request = parseSettingsV2SaveInput(raw);
      identity(request);
      if (busy) return conflict();
      const reviewed = receiptsV2.get(request.receipt);
      receiptsV2.delete(request.receipt);
      if (reviewed === undefined || reviewed.expires <= now()) return fail("agent_settings_expired");
      busy = true;
      try {
        const saved = await publishV2(reviewed);
        return { ...v2Envelope, kind: reviewed.intent.kind === "undo" ? "undone" : "saved", revision: revision(saved.version), apply: "next-start" };
      } finally { busy = false; }
    }),
    ...(managed?.worker.authority.prepareHeld === undefined ? {} : {
      saveAndRestart: (raw, context) => sanitized("save", async () => {
        const request = parseSettingsV2RestartInput(raw);
        identity(request);
        if (busy) return conflict();
        const reviewed = receiptsV2.get(request.receipt);
        if (reviewed === undefined || reviewed.expires <= now()) return fail("agent_settings_expired");
        if (reviewed.intent.kind === "undo" || reviewed.changeCount === 0 || reviewed.restartUnavailable) return blocked();
        const pending = await input.readCredentialPending?.();
        if (pending?.("telegram") !== undefined || pending?.("slack") !== undefined) return blocked();
        busy = true;
        try {
          const result = await saveAndRestartManagedSettings({ ...managed, configPath: path, request: { ...request, version: 1 }, context, reviewVersion: 2,
            reviewedRevision: revision(reviewed.digest), reviewExpires: reviewed.expires, changeCount: reviewed.changeCount,
            current: () => input.current?.() !== false,
            save: async (commit, proposed) => { receiptsV2.delete(request.receipt); await publishV2(reviewed, commit, proposed); } });
          return { ...result, version: 2 as const };
        } finally { busy = false; }
      }),
    }),
  } satisfies SettingsV2Service;
  async function publishV2(reviewed: ReviewedV2, commit?: GuardedSettingsJsonWrite["commit"], proposed?: (triggers: SettingsTriggerInputs) => void) {
    const base = await saveBase(reviewed);
    if (reviewed.intent.kind === "credential-reconcile") {
      if (commit !== undefined) return blocked();
      const { card, choice } = reviewed.intent;
      return await reconcileChannelCredential({ ...input, card, choice }, reviewed.dependencies);
    }
    const undo = reviewed.intent.kind === "undo" ? await undoBase(base, 2) : undefined;
    let checkInputs: (() => void) | undefined;
    let checkControl: (() => Promise<string>) | undefined;
    const assertBeforePublish = () => { try { checkInputs?.(); } catch { conflict(); } };
    // Automations owns its pause state. Name that change, to a console that
    // reviewed Scheduled jobs; any other caller sees the generic conflict.
    const automationsChanged = () => (reviewed.groups.includes("cron") || reviewed.groups.includes("trigger-folders")) ? fail("agent_settings_automations_changed") : conflict();
    const verifyBeforePublish = async () => {
      if (checkControl === undefined || reviewed.cronControl === undefined) return;
      if (await checkControl().catch(() => undefined) !== reviewed.cronControl) automationsChanged();
    };
    const held = async (candidate: SettingsJson, candidatePath: string) => {
      const current = await saveBase(reviewed);
      const attest = async () => {
        const policy = await v2Policy(current, candidate, undo !== undefined).catch(conflict);
        if (policy.cronControl?.evidence !== reviewed.cronControl) return automationsChanged();
        if (policy.dependencies !== reviewed.policy || !equal(policy.effects, reviewed.inverseEffects)) return conflict();
        return policy;
      };
      if (undo === undefined && hash(serialized(candidate)) !== reviewed.result) return conflict();
      const policy = await attest();
      if (reviewed.intent.kind !== "undo" && candidateIssues(current.json, policy, (await v2Candidate(current, reviewed.intent, reviewed.groups.includes("helpers"), reviewed.antigravity, reviewed.subagentAllModels, reviewed.subagentAgentDefault)).changes,
        { before: current.json, after: candidate, destinations: await loadedDestinations() }).length) return conflict();
      const evidence = await validate(candidate, candidatePath, catalogScope(undo === undefined ? current.json : candidate).hasDiscoveredRoute, policy.files, policy.retained, policy.channelInputs).catch(blocked);
      if (reviewed.intent.kind !== "undo" && (retainedEffortIssue(current.json, candidate, policy, evidence.cronJobs) !== undefined
        || retainedEffortIssue(current.json, candidate, policy, evidence.endpoints, "webhook.endpoints") !== undefined)) return conflict();
      checkControl = (await attest()).cronControl?.recheck;
      if (evidence.evidence !== reviewed.dependencies || input.current?.() === false || now() >= reviewed.expires) return conflict();
      checkInputs = () => {
        evidence.assertCurrent();
        policy.assertTriggerFoldersCurrent();
        if (listenerGroups.some((group) => listenerSectionChanged(group, current.json, candidate))
          && policy.listenerStartupProofRequired && hasCredentialFence(input.configPath)) return conflict();
      };
      proposed?.(evidence.triggers);
      commit?.signal.throwIfAborted();
    };
    if (reviewed.intent.kind === "undo") {
      if (!undo || undo.reason !== "eligible" || undo.backupDigest !== reviewed.backupDigest || hash(undo.bytes) !== reviewed.result) return conflict();
      if (undo.reason === "eligible" && helpersInverseRefused(base.json, undo.json, reviewed.groups.includes("helpers"), reviewed.antigravity, reviewed.subagentAllModels, reviewed.subagentAgentDefault)) return conflict();
      return await restoreGuardedSettingsJson(path, undo.bytes, { ...saveGuard(base), expectedBackupDigest: undo.backupDigest, validate: held, assertBeforePublish, verifyBeforePublish });
    }
    const draft = await v2Candidate(base, reviewed.intent, reviewed.groups.includes("helpers"), reviewed.antigravity, reviewed.subagentAllModels, reviewed.subagentAgentDefault);
    if (draft.issues.length || draft.basicIssues.length || hash(serialized(draft.json)) !== reviewed.result || !equal(draft.warnings, reviewed.effects)) return conflict();
    return await writeSettingsJson({ path, patch: draft.patch, guarded: { ...saveGuard(base), ...(commit === undefined ? {} : { commit }), validate: held, assertBeforePublish, verifyBeforePublish } });
  }
  return {
    v2,
    read: () => sanitized("read", async () => {
      const base = await source();
      const scope = catalogScope(base.json);
      const rows = projectFallbacks(base.json, handles(base.digest), scope.canonical);
      const fields = AGENT_SETTINGS_FIELD_IDS.map((id) => settingProjection(id, base.json, input.loaded, rows, input.routeInputsKnown));
      const undo: AgentSettingsUndoReason = (await undoBase(base)).reason;
      return { ...envelope, revision: revision(base.digest), fields, undo, catalog: scope.stale ? "stale" : "current", eligibleProviders: scope.eligible.filter((id) => Buffer.byteLength(id) <= 128).slice(0, 128) };
    }),
    preview: (raw) => sanitized("preview", async () => {
      const request = parseAgentSettingsPreviewInput(raw);
      identity(request);
      if (busy) return conflict();
      busy = true;
      try {
        const base = await source();
        const rev = revision(base.digest);
        if (request.revision !== rev) return conflict();
        const header = { ...envelope, revision: rev, intent: request.intent.kind };
        const refusal = (code: AgentSettingsIssue["code"]): AgentSettingsPreview => ({ ...header, kind: "blocked", changes: [], issues: [{ code }], warnings: [] });
        const undo = request.intent.kind === "undo" ? await undoBase(base) : undefined;
        if (undo !== undefined && undo.reason !== "eligible") return refusal(undo.reason === "plugin-declarations-changed" ? undo.reason : "undo-unavailable");
        const edits = request.intent.kind === "edit" ? evaluate(base, request.intent.edits) : undefined;
        if (edits?.issues.length) return { ...header, kind: "blocked", changes: edits.changes, issues: edits.issues, warnings: [] };
        if (edits !== undefined && equal(base.json, edits.json)) return { ...header, kind: "no-op", changes: [], issues: [], warnings: [] };
        const candidate = undo?.json ?? edits!.json;
        if (subagentAgentDefaultEditRefused(base.json, candidate, false)) return refusal("candidate-invalid");
        if (!equal(plugins(base.json), plugins(candidate))) return refusal("plugin-declarations-changed");
        let bytes: string | Buffer, dependencies: string;
        try {
          bytes = undo?.bytes ?? serialized(candidate);
          dependencies = await withConfigCandidate(bytes, (candidatePath) => validate(candidate, candidatePath, catalogScope(undo === undefined ? base.json : candidate).hasDiscoveredRoute)).then(({ evidence }) => evidence);
        } catch { return refusal("candidate-invalid"); }
        if ((await source()).digest !== base.digest) return conflict();
        const expires = now() + RECEIPT_MS;
        const receipt = randomBytes(32).toString("hex");
        const warnings = edits?.warnings ?? [];
        const result = { ...header, kind: "ready", changes: edits?.changes ?? [], issues: [], warnings, receipt, expiresAt: new Date(expires).toISOString() } as const;
        if (Buffer.byteLength(JSON.stringify(result)) > AGENT_SETTINGS_RESPONSE_BYTES) return refusal("candidate-invalid");
        for (const [key, value] of receipts) if (value.expires <= now()) receipts.delete(key);
        if (receipts.size >= MAX_RECEIPTS) receipts.delete(receipts.keys().next().value!);
        receipts.set(receipt, { digest: base.digest, intent: request.intent, dependencies, result: hash(bytes), effects: warnings, expires, changeCount: result.changes.length,
          ...(undo === undefined ? {} : { backupDigest: undo.backupDigest }) });
        return result;
      } finally { busy = false; }
    }),
    save: (raw) => sanitized("save", async () => {
      const request = parseAgentSettingsSaveInput(raw);
      identity(request);
      if (busy) return conflict();
      const reviewed = receipts.get(request.receipt);
      receipts.delete(request.receipt);
      if (reviewed === undefined || reviewed.expires <= now()) return fail("agent_settings_expired");
      busy = true;
      try {
        const base = await saveBase(reviewed);
        if (reviewed.intent.kind === "undo") {
          const undo = await undoBase(base);
          if (undo.reason !== "eligible" || undo.backupDigest !== reviewed.backupDigest || hash(undo.bytes) !== reviewed.result) return conflict();
          let assertInputs: (() => void) | undefined;
          const restored = await restoreGuardedSettingsJson(path, undo.bytes, { ...saveGuard(base), expectedBackupDigest: undo.backupDigest,
            assertBeforePublish: () => { try { assertInputs?.(); } catch { conflict(); } },
            validate: async (json, candidatePath) => { assertInputs = (await checkHeld(base, candidatePath, json, reviewed)).assertCurrent; } });
          return { ...envelope, kind: "undone", revision: revision(restored.version), apply: "next-start" };
        }
        const saved = await writeEdit(base, reviewed, reviewed.intent.edits);
        return { ...envelope, kind: "saved", revision: revision(saved.version), apply: "next-start" };
      } finally { busy = false; }
    }),
    ...(managed?.worker.authority.prepareHeld === undefined ? {} : {
      saveAndRestart: (raw, context) => sanitized("save", async () => {
        const request = parseAgentSettingsSaveAndRestartInput(raw);
        identity(request);
        if (busy) return conflict();
        const reviewed = receipts.get(request.receipt);
        if (reviewed === undefined || reviewed.expires <= now()) return fail("agent_settings_expired");
        if (reviewed.intent.kind !== "edit" || reviewed.changeCount === 0) return conflict();
        const edits = reviewed.intent.edits;
        busy = true;
        try {
          return await saveAndRestartManagedSettings({ ...managed, configPath: path, request, context,
            reviewedRevision: revision(reviewed.digest), reviewExpires: reviewed.expires, changeCount: reviewed.changeCount,
            current: () => input.current?.() !== false,
            save: async (commit, proposed) => {
              receipts.delete(request.receipt);
              await writeEdit(await saveBase(reviewed), reviewed, edits, commit, proposed);
            },
          });
        } finally { busy = false; }
      }),
    }),
  };
}
