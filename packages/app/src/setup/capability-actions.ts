import { captureSettingsTriggerInputs, readCronTriggerFolder, type SettingsTriggerInputs } from "./settings-trigger-inputs.js";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { lstat, readdir, realpath, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { privateTemp, readSettingsJson, readSettingsJsonBackup, restoreGuardedSettingsJson, SettingsJsonError, writeSettingsJson, type SettingsJson } from "@mono-agent/contracts";
import { loadCronAdapterConfig, validateCronExpression } from "@mono-agent/trigger-cron";
import {
  CapabilityActionError, parseCapabilityActionInput, parseCapabilityActionSaveInput,
  type CapabilityActionId, type CapabilityActionInput, type CapabilityActionPreview,
  type CapabilityActionReason, type CapabilityActionsService,
} from "@mono-agent/channel-operator";
import { isAgentToolDenied } from "../tools/known-tools.js";
import { configCandidateValidator, InvalidConfigCandidate } from "./config-candidate-validation.js";
import type { ValidateMonoAgentFolderOptions } from "../doctor/options.js";
import { processRuntimeProvenanceDetail, type RuntimeProvenanceSource } from "../provenance/process-runtime-provenance.js";
import { evaluateSettingsInverse, parseSettingsDocument } from "./agent-settings-v2-policy.js";
import { CAPABILITY_MODULES } from "./modules/catalog.js";

const processIdentity = () => ({ pid: process.pid, startedAt: new Date(performance.timeOrigin).toISOString() });
const fail = (code: "capability_action_conflict" | "capability_action_unavailable" = "capability_action_unavailable"): never => { throw new CapabilityActionError(code, 409); };
const invalid = (): never => { throw new CapabilityActionError("capability_action_invalid", 409); };
const litePatch = CAPABILITY_MODULES.find((module) => module.id === "memory:lite")!.configFragment({});
const UNDO_PREVIEW_VALUE = "Restore the exact prior file, including its formatting. The one-level slot is consumed; dotenv credentials and memory data are untouched.";

/** Never initializes, migrates, repairs, or removes a memory root. */
async function safeLiteRoot(cwd: string): Promise<boolean> {
  const root = resolve(cwd, ".mono-agent/memory");
  try {
    // Refuse symlink ancestors, including the standard parent when the root is absent.
    for (const path of [cwd, dirname(root), root]) {
      try {
        if ((await lstat(path)).isSymbolicLink() || await realpath(path) !== path) return false;
      }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false; }
    }
    const stat = await lstat(root).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return undefined; throw error; });
    if (stat === undefined) return true;
    if (!stat.isDirectory()) return false;
    if ((await readdir(root)).length === 0) return true;
    const { auditBujoMemoryHealth } = await import("@mono-agent/memory/bujo");
    const manifestState = async (): Promise<string | undefined> => {
      const stat = await lstat(join(root, ".index/manifest.json")).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
      return stat === undefined ? undefined : `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
    };
    const before = await manifestState();
    const health = auditBujoMemoryHealth({ root, mode: "lite" });
    if (await manifestState() !== before || !health.issues.every((issue) => issue === "runtime_missing" || issue === "runtime_stale")) return false;
    if (before !== undefined) return true; // Strict audit verified the stable manifest's Lite database identity.
    // A legacy root needs explicit SQLite tier metadata too; absence is not proof of Lite.
    const { openMemoryDb } = await import("@mono-agent/memory/store");
    const db = openMemoryDb({ path: join(root, "memory.db"), readOnly: true });
    try { return db.indexMetadata()?.tier === "lite"; } finally { db.close(); }
  } catch { return false; }
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

const stringList = (value: unknown): readonly string[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string") ? value as readonly string[] : [];

const deniedAgent = (json: SettingsJson): boolean =>
  isAgentToolDenied(stringList(record(json.tools)?.disallowedTools));

export function createCapabilityActionsService(
  input: ValidateMonoAgentFolderOptions,
  dependencies: {
    readonly loadedState?: () => { readonly memory: boolean; readonly cron: boolean; readonly subagents?: boolean };
    readonly log?: (message: string) => void;
    /** Informational runtime provenance; defaults to the process-lifetime memo, never a per-validation closure re-hash. */
    readonly runtimeProvenanceDetail?: RuntimeProvenanceSource;
  } = {},
): CapabilityActionsService {
  const identity = processIdentity();
  const reviewKey = randomBytes(32);
  const runtimeProvenance = dependencies.runtimeProvenanceDetail ?? processRuntimeProvenanceDetail;
  const assertIdentity = (request: CapabilityActionInput): void => {
    if (request.process.pid !== identity.pid || request.process.startedAt !== identity.startedAt) fail("capability_action_conflict");
  };
  const validate = configCandidateValidator(input, runtimeProvenance, true);
  const compatible = async (json: SettingsJson, prior: Buffer) => {
    try { return (await evaluateSettingsInverse(json, parseSettingsDocument(prior), input, { legacy: true })).kind === "legacy"; }
    catch { return false; }
  };
  const validateCandidate = async (candidate: SettingsJson, path: string) => {
    try { return await validate(candidate, path); }
    catch (error) { if (error instanceof InvalidConfigCandidate) invalid(); throw error; }
  };
  type UndoCandidate = { readonly prior: Buffer; readonly backupDigest: string; readonly triggers: SettingsTriggerInputs };
  let probe: { key: string; value: UndoCandidate } | undefined;
  const undoCandidate = async (json: SettingsJson, version: string) => {
    try {
      const backup = await readSettingsJsonBackup(input.configPath, true);
      if (backup.status !== "ok" || backup.backup.previousMissing || backup.backup.intendedSha256 !== version) return undefined;
      const key = `${version}:${backup.digest}`;
      if (probe?.key === key) {
        try { probe.value.triggers.assertCurrent(); return probe.value; }
        catch { probe = undefined; }
      }
      const prior = Buffer.from(backup.backup.previousBase64, "base64");
      if (!await compatible(json, prior)) return undefined;
      const temp = await privateTemp(input.configPath, prior);
      try {
        const value = { prior, backupDigest: backup.digest, triggers: (await validateCandidate(parseSettingsDocument(prior), temp)).triggers };
        probe = { key, value };
        return value;
      } finally { await unlink(temp).catch(() => undefined); }
    } catch { return undefined; }
  };
  const baseEligibility = async (action: CapabilityActionId, json: SettingsJson, version?: string): Promise<CapabilityActionReason> => {
    if (action === "config-undo") {
      if (version === undefined) {
        const source = await readSettingsJson(input.configPath);
        if (source.missing || source.duplicateKeyPaths.length > 0) return "undo-unavailable";
        return undoFence(source.version);
      }
      return undoFence(version);
    }
    if (action === "subagents-enable") return deniedAgent(json) ? "subagents-denied" : "subagents-unconfigured"; // v2 preset owns this write.
    if (action === "memory-lite") {
      const memory = json.memory as { mode?: unknown } | undefined;
      if (memory?.mode === "lite") return "already-configured";
      if (memory !== undefined && (memory === null || typeof memory !== "object" || Array.isArray(memory) || Object.keys(memory).length > 0)) return "memory-configured";
      // Core env variables are ignored today; still refuse shadow-looking settings rather than silently supersede them.
      if (Object.entries(input.env).some(([key, value]) => key.startsWith("MONO_AGENT_MEMORY_") && value?.trim())) return "env-shadowed";
      return await safeLiteRoot(resolve(input.cwd)) ? "eligible" : "memory-root-unsafe";
    }
    if (Object.entries(input.env).some(([key, value]) => key.startsWith("MONO_AGENT_CRON_") && value?.trim())) return "env-shadowed";
    try {
      const cron = await loadCronAdapterConfig({ env: input.env, json, cwd: input.cwd, readFolder: readCronTriggerFolder });
      // "No valid jobs" only when there are none; jobs that do not validate
      // make the config this would write invalid, which says what to do.
      if (cron.jobs.length === 0) return "no-valid-jobs";
      if (cron.jobs.some((job) => !validateCronExpression(job.expression, { timezone: job.timezone, hashSeed: job.id }).ok)) return "candidate-invalid";
      return cron.operatorActionsEnabled === true ? "already-configured" : "eligible";
    } catch { return "candidate-invalid"; }
  };
  /** Fence only: the current bytes must still hash to the backup's recorded result. */
  const undoFence = async (version: string): Promise<Extract<CapabilityActionReason, "eligible" | "undo-unavailable" | "undo-stale">> => {
    const backup = await readSettingsJsonBackup(input.configPath);
    if (backup.status === "missing" || backup.status === "corrupt" || backup.status === "unreadable" || backup.backup.previousMissing) return "undo-unavailable";
    return version === backup.backup.intendedSha256 ? "eligible" : "undo-stale";
  };
  const eligibility = async (action: CapabilityActionId, json: SettingsJson, version?: string): Promise<CapabilityActionReason> => {
    const reason = await baseEligibility(action, json, version);
    if (reason !== "eligible") return reason;
    // E2 actions recheck the publishable candidate so read() never offers an action its save would refuse.
    if (action === "config-undo") {
      const probedVersion = version ?? (await source()).version;
      return await undoCandidate(json, probedVersion) ? "eligible" : "candidate-invalid";
    }
    return reason;
  };
  const source = async () => {
    const result = await readSettingsJson(input.configPath);
    if (result.missing || result.duplicateKeyPaths.length > 0) fail();
    return result;
  };
  const patchFor = (action: "memory-lite" | "cron-controls"): SettingsJson => action === "memory-lite"
    ? litePatch as SettingsJson : { cron: { operatorActions: { enabled: true } } };
  const changesFor = (action: CapabilityActionId): CapabilityActionPreview["changes"] => action === "config-undo"
    ? [{ field: "config", value: UNDO_PREVIEW_VALUE }]
    : [{ field: action === "memory-lite" ? "memory" : "cron.operatorActions.enabled", value: action === "memory-lite" ? JSON.stringify(litePatch.memory, null, 2) : "true" }];
  // The legacy console echoes a 64-hex expectedVersion. Keep that wire shape,
  // but make it an opaque review commitment, not an unbound config digest.
  const reviewVersion = (action: CapabilityActionId, version: string, triggerEvidence: string, backupDigest?: string) =>
    createHmac("sha256", reviewKey).update(JSON.stringify([action, version, triggerEvidence, backupDigest])).digest("hex");
  const review = async (request: CapabilityActionInput) => {
    assertIdentity(request);
    const current = await source();
    const reason = await baseEligibility(request.action, current.json, current.version);
    if (reason === "undo-stale") fail("capability_action_conflict");
    if (reason !== "eligible" && reason !== "already-configured") fail();
    const undo = request.action === "config-undo" ? await undoCandidate(current.json, current.version) ?? invalid() : undefined;
    // Enable actions don't change any directory bindings or effective rows.
    const triggers = undo?.triggers ?? await captureSettingsTriggerInputs({ cwd: input.cwd, env: input.env, json: current.json }).catch(invalid);
    triggers.assertCurrent();
    const preview: CapabilityActionPreview = {
      ...request, expectedVersion: reviewVersion(request.action, current.version, triggers.evidence, undo?.backupDigest),
      normalizesFormatting: request.action !== "config-undo", exactBytes: request.action === "config-undo", noOp: reason === "already-configured",
      changes: reason === "already-configured" ? [] : changesFor(request.action),
    };
    return { preview, current, undo };
  };
  const sanitized = async <T>(work: () => Promise<T>): Promise<T> => {
    try { return await work(); }
    catch (error) {
      if (error instanceof CapabilityActionError) throw error;
      if (error instanceof SettingsJsonError && error.code === "config_conflict") fail("capability_action_conflict");
      throw new CapabilityActionError("capability_action_failed", 503);
    }
  };
  return {
    read: () => sanitized(async () => {
      const current = await source();
      const actions = await Promise.all((["memory-lite", "cron-controls", "subagents-enable", "config-undo"] as const).map(async (id) => {
        const reason = await eligibility(id, current.json, current.version);
        const active = dependencies.loadedState?.() ?? { memory: false, cron: false };
        const subagentsActive = active.subagents ?? false;
        return { id, reason, active: id === "memory-lite" ? active.memory : id === "cron-controls" ? active.cron : id === "subagents-enable" ? subagentsActive : false, available: reason === "eligible" || reason === "already-configured" };
      }));
      return { version: 1 as const, process: identity, actions };
    }),
    preview: (raw) => sanitized(async () => (await review(parseCapabilityActionInput(raw))).preview),
    save: (raw) => sanitized(async () => {
      const request = parseCapabilityActionSaveInput(raw);
      const { preview, current, undo } = await review({ action: request.action, process: request.process });
      if (preview.expectedVersion !== request.expectedVersion) fail("capability_action_conflict");
      if (preview.noOp) return { action: request.action, process: identity, version: current.version, changed: false };
      let assertCurrent: (() => void) | undefined;
      const verifyCandidate = async (candidate: SettingsJson, candidatePath: string) => {
        const { triggers } = await validateCandidate(candidate, candidatePath);
        if (reviewVersion(request.action, current.version, triggers.evidence, undo?.backupDigest) !== request.expectedVersion) fail("capability_action_conflict");
        assertCurrent = triggers.assertCurrent;
      };
      const guard = {
        expectedVersion: current.version,
        log: dependencies.log ?? ((message: string) => console.info(message)),
        assertBeforePublish: () => { try { assertCurrent?.(); } catch { fail("capability_action_conflict"); } },
      };
      if (undo !== undefined) {
        const { prior, backupDigest } = undo;
        if (createHash("sha256").update(prior).digest("hex") === current.version) fail("capability_action_conflict");
        const saved = await restoreGuardedSettingsJson(input.configPath, prior, { ...guard, expectedBackupDigest: backupDigest,
          validate: async (candidate, candidatePath) => {
            const base = await source();
            if (base.version !== current.version || await undoFence(base.version) !== "eligible" || !await compatible(base.json, prior)) fail("capability_action_conflict");
            await verifyCandidate(candidate, candidatePath);
          } });
        return { action: request.action, process: identity, version: saved.version, changed: true };
      }
      if (request.action === "config-undo" || request.action === "subagents-enable") return fail();
      const saved = await writeSettingsJson({ path: input.configPath, patch: patchFor(request.action), guarded: { ...guard,
        validate: async (candidate, candidatePath) => {
          const base = await source();
          if (base.version !== current.version || await baseEligibility(request.action, base.json, base.version) !== "eligible") fail("capability_action_conflict");
          await verifyCandidate(candidate, candidatePath);
        },
      } });
      return { action: request.action, process: identity, version: saved.version, changed: true };
    }),
  };
}
