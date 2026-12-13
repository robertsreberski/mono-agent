import { publishLoadedTriggerProof } from "../../service/background/loaded-trigger-proof.js";
import { captureStartupTriggerInputs, captureTriggerInputFingerprint } from "../../setup/settings-trigger-inputs.js";
import { credentialFenceBlocksAgentStart, credentialFenceBlocksManagedStart, credentialStartupRefusal, hasCredentialFence } from "../../setup/channel-credential-fence.js";
import { launchdWorkerInfo } from "../../service/launchd/launchd-worker.js";
import { refuseManagedRuntimeLaunch } from "../../service/managed-runtime/runtime-launch-refusal.js";
import { ensureStartable } from "../../service/start-preflight.js";
import { type PreflightResult } from "../../service/start-preflight.js";
import { resolveAppArtifactDir, resolveAppSessionsRootSetting } from "../../composition/app-config.js";
import { assertDefaultSessionsRootAdoptable } from "../../conversation-admin/sessions-root.js";
import { WorkerActivityTracker } from "../../durable-state/worker-activity.js";
import { publishWorkerActivity } from "../../durable-state/activity-snapshot.js";
import { readLaunchdMaintenanceActivityStatus } from "../../service/launchd/launchd-maintenance-activity.js";
import { accountHomeDirectory } from "../../host/account-home.js";
import { inspectMaintenanceSource } from "../../service/update/maintenance-source.js";
import { managedCloneLifecycleGuard, releaseManagedCloneStop, retainManagedCloneStop } from "../../service/update/managed-clone-guard.js";
import { dirname, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { listRecordedRuns } from "@mono-agent/observability";
import type { TuiRestartAuthority } from "@mono-agent/channel-operator";
import { createSupervisedRestartLatch, type SupervisedRestartLatch } from "../../service/restart/supervised-restart-latch.js";
import type { PreparedSupervisedRestartInputs } from "../../service/restart/supervised-restart.js";
import { isDeepStrictEqual } from "node:util";
import { attestManagedSettingsReady } from "../../service/launchd/managed-settings-reconnect.js";
import { inspectManagedSettingsTarget } from "../../service/launchd/managed-settings-target.js";
import { assertManagedSettingsLifecycle, retainManagedSettingsLifecycle, withManagedSettingsLifecycle } from "../../service/launchd/managed-settings-lifecycle.js";
import { managedSettingsOperationWriter, readManagedSettingsOperation } from "../../service/launchd/managed-settings-operation.js";
import { loadBackgroundSnapshotKey } from "../../service/background/background-snapshot-key.js";
import type { ManagedSettingsRestartWorker } from "../../setup/managed-settings-restart.js";
import { acquireFilesystemLifecycleLock } from "../../service/launchd/launchd-lifecycle-lock.js";
import { resolveConfiguredManagedRuntimePackages } from "../../service/managed-runtime/managed-runtime-packages.js";
import { resolveApprovedBackgroundSnapshot, stageApprovedBackgroundSnapshot, type ApprovedBackgroundSnapshotBinding } from "../../service/background/approved-background-snapshot.js";
import { createSupervisedRestartAuthority } from "../../service/restart/supervised-restart-authority.js";
import { sandboxEffectiveStateWarning } from "@mono-agent/turn/host/sandbox";

import { startMonoAgentApp } from "../../host/app.js";
import type { MonoAgentApp, SandboxStatus } from "../../host/app.js";
import { startVerifiedManagedMonoAgentApp } from "../../host/app-controller.js";
import {
  forceRestartBackground,
  maintainLaunchdController,
  reportCheckoutSourceSkip,
  restartBackground,
  startBackground,
  stopBackground,
  tailLogs,
} from "../../service/background/background.js";
import { acquireBackgroundWorkerLease } from "../../service/background/background-worker-lease.js";
import { canonicalBackgroundConfigPath, managedBackgroundEnvironment, resolveInstanceTarget } from "../../service/background/target.js";
import { defaultBackgroundDeps } from "../../service/background/deps.js";
import { statusBackground } from "../../service/background/status.js";
import type { BackgroundDeps, InstanceTarget } from "../../service/background/types.js";
import type { LaunchdMaintenanceCommandArgs } from "../../service/launchd/launchd-maintenance-command.js";
import {
  assertLaunchdMaintenanceLifecycleLease,
  withLaunchdMaintenanceControllerLock,
} from "../../service/launchd/launchd-maintenance-gate.js";
import type { LaunchdMaintenanceLifecycleLease } from "../../service/launchd/launchd-maintenance-gate.js";
import {
  backgroundSnapshotForMetadata,
  captureBackgroundSnapshot,
  captureDurableBackgroundInputs,
  assertBackgroundInputVersionsUnchanged,
  decodeBackgroundSnapshot,
  loadDurableBackgroundEnvironment,
  materializeBackgroundRuntimeInputs,
  sameBackgroundSnapshot,
} from "../../service/background/background-snapshot.js";
import type { BackgroundSnapshot } from "../../service/background/background-snapshot.js";
import { managedRuntimeLaunchRefusalReason, verifyManagedRuntimeLaunch } from "../../service/managed-runtime/background-runtime.js";
import { legacyLockHolderMessage, type LegacyLockHolder } from "../../durable-state/owner-private-lock.js";
import type { ManagedRuntimeLaunchRefusalReason, ManagedRuntimeLaunchVerification } from "../../service/managed-runtime/types.js";
import { startManagedLaunchdLogMonitor } from "../../service/launchd/background-log-maintenance.js";
import type {
  ManagedLaunchdLogMonitor,
  ManagedLaunchdLogMonitorDependencies,
} from "../../service/launchd/background-log-maintenance.js";
import { writeLaunchdLogMonitorStatus } from "../../service/launchd/launchd-log-monitor-status.js";
import { clearLaunchdSnapshotRefusal, writeLaunchdSnapshotRefusal } from "../../service/launchd/launchd-snapshot-refusal.js";
import { selectBackgroundOperationalEnvironment, selectSystemdBackgroundOperationalEnvironment } from "../../service/background/background-environment.js";
import { formatChannelFactValue } from "../../channels/channel-fact-format.js";
import { formatHumanChannelSections } from "../../channels/channel-status-display.js";
import type { ChannelStatus } from "../../channels/types.js";
import { loadCliEnvFile } from "../cli-args.js";
import type { ParsedCliArgs } from "../cli-args.js";
import type { ValidationSection, ValidationStatus } from "../../doctor/doctor-types.js";
import { readCliConfigSnapshot } from "../../service/background/source-inputs.js";
import { buildRunsHealthDisplay, RUNS_HEALTH_MAX_RUNS } from "../../diagnostics/runs-health.js";
import { purgeConversationState, type PurgeConversationStateResult } from "../../conversation-admin/sessions.js";
import { deriveLaunchdLabel, launchdPathsFor, makeLaunchctlRunner } from "../../service/launchd/launchd.js";
import { waitForManagedRuntimePublication } from "../../service/managed-runtime/managed-runtime-publication.js";
import * as ui from "../ui.js";

const DEFAULT_LOG_LINES = 200;
// Node's maximum setInterval/setTimeout delay (2^31 - 1 ms, ~24.8 days).
const KEEP_ALIVE_INTERVAL_MS = 2_147_483_647;
const BACKGROUND_COMMANDS = ["start", "restart", "stop", "status", "logs"] as const;

function formatSection(section: ValidationSection): string {
  let out = `${ui.badge(section.status)}${ui.style.bold(section.label)}\n`;
  for (const detail of section.details) {
    out += `    ${colorDetail(section.status, detail)}\n`;
  }
  return out;
}

function colorDetail(status: ValidationStatus, detail: string): string {
  if (status === "error") return ui.style.red(detail);
  if (detail.startsWith("[WARN]") || detail.startsWith("WARNING:")) {
    return ui.style.yellow(detail);
  }
  return ui.style.dim(detail);
}

type PreflightFailure = Extract<PreflightResult, { ok: false }>;

function printPreflightFailure(result: PreflightFailure): void {
  if (result.kind === "missing-config") {
    process.stderr.write(ui.errorLine(`No mono-agent config found at ${result.configPath}.`));
    process.stderr.write(ui.hint("Run `mono-agent init` to scaffold one, or pass --config <path>."));
    return;
  }
  process.stderr.write(ui.heading("Cannot start: config has errors"));
  for (const section of result.report.sections) {
    if (section.status === "error") {
      process.stderr.write(formatSection(section));
    }
  }
  process.stderr.write(ui.hint("Run `mono-agent validate` for the full report, fix the errors, then retry."));
}

// Simulate only CLI routing in tests; native filesystem and process probes
// must continue to observe the real host platform.
export async function runStart(
  args: ParsedCliArgs,
  env?: Record<string, string | undefined>,
  managedBackgroundWorker = false,
  systemdBackgroundWorker = false,
  dispatchPlatform: NodeJS.Platform = process.platform,
): Promise<number> {
  if (args.foreground) {
    return await runForeground(args, env, managedBackgroundWorker, systemdBackgroundWorker, dispatchPlatform);
  }
  return await runBackgroundCommand(args, "start", env, dispatchPlatform);
}

/** Select only the actual reloadable CLI source; managed callers supply their verified snapshot. */
export function foregroundDotenvPath(cwd: string, args: Pick<ParsedCliArgs, "envFile">, snapshot?: BackgroundSnapshot): string {
  const selected = resolve(cwd, args.envFile ?? ".env");
  if (snapshot !== undefined && snapshot.dotenvPath !== selected) throw new Error("Reloadable dotenv destination conflicts with the managed startup snapshot.");
  return snapshot?.dotenvPath ?? selected;
}

/** Decode the secret-free worker transport and bind it to this exact invocation. */
export function decodeAndVerifyWorkerSnapshot(
  args: Pick<ParsedCliArgs, "envFile" | "expectedBackgroundSnapshot">,
  cwd: string,
  configPath: string,
): BackgroundSnapshot {
  if (args.expectedBackgroundSnapshot === undefined) {
    throw new Error("The worker is missing its approved background snapshot.");
  }
  const snapshot = decodeBackgroundSnapshot(args.expectedBackgroundSnapshot);
  const dotenvPath = resolve(cwd, args.envFile ?? ".env");
  if (snapshot.configPath !== configPath || snapshot.dotenvPath !== dotenvPath) {
    throw new Error("The approved snapshot paths do not match the worker arguments.");
  }
  return snapshot;
}

export async function recordManagedSnapshotRefusal(
  configPath: string,
  target = launchdPathsFor(deriveLaunchdLabel(configPath)),
): Promise<void> {
  const label = deriveLaunchdLabel(configPath);
  await writeLaunchdSnapshotRefusal(label, target).catch((error) => {
    process.stderr.write(ui.errorLine(`Could not publish managed snapshot refusal status: ${error instanceof Error ? error.message : String(error)}`));
  });
}

const INPUT_VALIDATION_REFUSAL = "Startup config is invalid or unreadable. Run `mono-agent validate` from its folder; the old worker is still serving.";
const LEGACY_TRIGGER_PROOF = "Startup proof does not cover Cron and Webhook folders. Run `mono-agent restart` from the agent folder first.";
const CLOSURE_REFUSAL = "Config requires packages unavailable in the pinned runtime. Run `mono-agent restart` from a terminal; the old worker is still serving.";
/** Shared terminal recovery; every pinned-runtime refusal must fit the restart capability's 256-byte reason bound. */
const PINNED_RUNTIME_RECOVERY = "The old worker is still serving. In the agent folder, run `mono-agent restart` with the controlling CLI "
  + "(managed clone if applicable). Retrying here won't repair it.";

/**
 * Fixed, path-free supervised-restart refusal for a pinned runtime that no
 * longer verifies. The worker cannot rebind its own proof; a successful
 * restart by the controlling CLI reissues the worker and its recovery helper.
 */
function pinnedRuntimeRestartRefusal(reason: ManagedRuntimeLaunchRefusalReason): string {
  switch (reason) {
    case "mismatch": return `The pinned runtime no longer matches this agent. It may have been replaced. ${PINNED_RUNTIME_RECOVERY}`;
    case "missing": return `The pinned runtime is missing or unsafe. ${PINNED_RUNTIME_RECOVERY}`;
    case "integrity": return `The pinned runtime failed integrity checks. ${PINNED_RUNTIME_RECOVERY}`;
    case "unverified": return `The pinned runtime could not be verified. ${PINNED_RUNTIME_RECOVERY}`;
  }
}

function preflightRestartReason(result: PreflightFailure): string {
  if (result.kind === "missing-config") return "Startup config is missing. The old worker is still serving.";
  // Only fixed validator section ids enter the public reason, never file contents/errors.
  const section = result.report.sections.find((item) => item.status === "error")?.id;
  const known: Record<string, string> = {
    core: "config", config: "config", context: "IDENTITY or SOUL", tools: "tools or MCP config",
    runtime: "runtime", credentials: "provider credentials", channels: "channels", sandbox: "sandbox",
    memory: "memory", "web-tools": "web tools", continuations: "continuations", "process-jobs": "process jobs",
  };
  return `Startup ${known[section ?? ""] ?? "input"} validation failed. Run \`mono-agent validate\`; the old worker is still serving.`;
}

function captureRestartReason(error: unknown): string {
  // Classify internal errors without forwarding paths, values or arbitrary exception prose.
  const message = error instanceof Error ? error.message : "";
  if (/changed during|changed\./u.test(message)) return "Startup inputs changed during validation. Retry; the old worker is still serving.";
  if (/dotenv|\.env/u.test(message)) return "Startup .env is invalid or unreadable. The old worker is still serving.";
  if (/identity/iu.test(message)) return "Startup IDENTITY is missing or unreadable. The old worker is still serving.";
  if (/soul/iu.test(message)) return "Startup SOUL is missing or unreadable. The old worker is still serving.";
  if (/MCP/u.test(message)) return "Startup MCP config is missing or unreadable. The old worker is still serving.";
  return INPUT_VALIDATION_REFUSAL;
}

export function workerApprovalBinding(input: {
  readonly args: Pick<ParsedCliArgs, "expectedBackgroundSnapshot" | "expectedManagedRuntimeLaunch">;
  readonly configPath: string;
  readonly managedRoot?: string;
}): ApprovedBackgroundSnapshotBinding {
  const label = deriveLaunchdLabel(input.configPath);
  if (input.args.expectedBackgroundSnapshot === undefined || input.args.expectedManagedRuntimeLaunch === undefined) {
    throw new Error("Managed worker is missing its startup approval binding.");
  }
  return { label, configPath: input.configPath,
    managedRoot: input.managedRoot ?? dirname(launchdPathsFor(label).logDir),
    encodedSnapshot: input.args.expectedBackgroundSnapshot, launchProof: input.args.expectedManagedRuntimeLaunch };
}

/** Linux keeps structural validation, with freshly reconstructed durable environment. */
export async function verifySupervisedRestartInputs(input: {
  readonly args: ParsedCliArgs;
  readonly cwd: string;
  readonly configPath: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly platform: "darwin" | "linux";
}): Promise<{ readonly supported: boolean; readonly reason?: string }> {
  try {
    const approved = decodeAndVerifyWorkerSnapshot(input.args, input.cwd, input.configPath);
    if (approved.triggerInputsFingerprint === undefined) return { supported: false, reason: LEGACY_TRIGGER_PROOF };
    if (input.platform === "darwin") {
      // This read-only legacy check grants no approval. Managed POST uses preparation below.
      const fresh = await captureBackgroundSnapshot({ cwd: input.cwd, configPath: input.configPath,
        ...(input.args.envFile === undefined ? {} : { envFile: input.args.envFile }), env: input.env });
      if (!sameBackgroundSnapshot(approved, fresh)) return { supported: false, reason: "Startup inputs changed. Run `mono-agent restart` from a terminal." };
    } else {
      let effective: Record<string, string>;
      try { effective = await loadDurableBackgroundEnvironment({ cwd: input.cwd,
        ...(input.args.envFile === undefined ? {} : { envFile: input.args.envFile }),
        operationalEnvironment: selectSystemdBackgroundOperationalEnvironment(input.env) }); }
      catch { return { supported: false, reason: "Startup .env is invalid or unreadable. The old worker is still serving." }; }
      const triggers = await captureStartupTriggerInputs({ cwd: input.cwd, jsonPath: input.configPath, env: effective });
      const proofKey = await loadBackgroundSnapshotKey(input.configPath);
      if (approved.triggerInputsFingerprint !== captureTriggerInputFingerprint(triggers, proofKey)) {
        return { supported: false, reason: "Cron or Webhook startup inputs changed. Run `mono-agent restart` from a terminal." };
      }
      const preflight = await ensureStartable(input.args, effective, { cwd: input.cwd,
        configPath: input.configPath, supervisedRestartPreflight: true, triggerConfigs: triggers.configs });
      if (!preflight.ok) return { supported: false, reason: preflightRestartReason(preflight) };
    }
    return { supported: true };
  } catch (error) { return { supported: false, reason: captureRestartReason(error) }; }
}

/** Authenticated POST only. No supervisor mutation or runtime provisioning is performed here. */
export async function prepareSupervisedRestartInputs(input: {
  readonly args: ParsedCliArgs;
  readonly cwd: string;
  readonly configPath: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly runtime: ManagedRuntimeLaunchVerification;
  readonly signal: AbortSignal;
  readonly runner: ReturnType<typeof makeLaunchctlRunner>;
  readonly pid?: number;
  readonly uid?: number;
  readonly managedRoot?: string;
  readonly heldLifecycle?: object;
  readonly retainLifecycle: (release: () => Promise<void>) => void;
}): Promise<PreparedSupervisedRestartInputs> {
  let release: (() => Promise<void>) | undefined;
  let staged: Awaited<ReturnType<typeof stageApprovedBackgroundSnapshot>> | undefined;
  let published = false;
  const dispose = async (): Promise<void> => {
    try { await staged?.dispose(); } finally {
      if (!published) { const held = release; release = undefined; await held?.(); }
    }
  };
  const refuse = async (reason: string): Promise<PreparedSupervisedRestartInputs> => {
    await dispose();
    return { supported: false, reason, dispose: async () => undefined };
  };
  try {
    decodeAndVerifyWorkerSnapshot(input.args, input.cwd, input.configPath);
    const binding = workerApprovalBinding(input);
    if (resolveApprovedBackgroundSnapshot(binding).triggerInputsFingerprint === undefined) {
      return await refuse(LEGACY_TRIGGER_PROOF);
    }
    const paths = launchdPathsFor(binding.label);
    const lockPaths = input.managedRoot === undefined ? paths : { ...paths, logDir: resolve(input.managedRoot, "logs") };
    const target = { label: binding.label, paths: lockPaths };
    if (input.heldLifecycle !== undefined) assertManagedSettingsLifecycle(input.heldLifecycle, target);
    else {
      try { release = await acquireFilesystemLifecycleLock(target, { waitTimeoutMs: 0 }); }
      catch { return await refuse("Startup approval lifecycle lock is unavailable. The old worker is still serving."); }
      if (release === undefined) return await refuse("Another lifecycle command is active. Retry after it finishes; the old worker is still serving.");
    }
    let worker: Awaited<ReturnType<typeof launchdWorkerInfo>>;
    try { worker = await launchdWorkerInfo(input.runner, binding.label, input.uid ?? process.getuid!()); }
    catch { return await refuse("Loaded supervisor verification failed. The old worker is still serving."); }
    const definition = worker.definition;
    if (!worker.loaded || worker.workerPid !== (input.pid ?? process.pid) || worker.relaunchOnFailure !== true
      || definition === undefined || definition.configPath !== input.configPath || definition.cwd !== input.cwd
      || definition.envFile !== input.args.envFile
      || definition.expectedBackgroundSnapshot !== binding.encodedSnapshot
      || definition.expectedManagedRuntimeLaunch !== binding.launchProof
      || JSON.stringify(selectBackgroundOperationalEnvironment(definition.environment))
        !== JSON.stringify(selectBackgroundOperationalEnvironment(input.env))) {
      return await refuse("Loaded supervisor inputs do not match this worker. The old worker is still serving.");
    }
    let expectedConfigFingerprint: string | undefined;
    let expectedTriggerInputsFingerprint: string | undefined;
    if (input.heldLifecycle !== undefined) {
      const record = await readManagedSettingsOperation(target);
      if (record?.phase !== "saved" || record.save.expectedConfigFingerprint === undefined
        || record.save.expectedTriggerInputsFingerprint === undefined
        || decodeBackgroundSnapshot(record.binding.loadedSnapshot).triggerInputsFingerprint === undefined) return await refuse(INPUT_VALIDATION_REFUSAL);
      expectedConfigFingerprint = record.save.expectedConfigFingerprint;
      expectedTriggerInputsFingerprint = record.save.expectedTriggerInputsFingerprint;
      const identity = await inspectManagedSettingsTarget({ target, definition, runner: input.runner, uid: input.uid ?? process.getuid!(), signal: input.signal });
      if (!sameManagedSettingsTarget(identity, record.binding)) return await refuse(INPUT_VALIDATION_REFUSAL);
    }
    let verified: ManagedRuntimeLaunchVerification;
    try { verified = await verifyManagedRuntimeLaunch({ currentCliPath: definition.cliPath, launchProof: binding.launchProof }); }
    catch (error) { return await refuse(pinnedRuntimeRestartRefusal(managedRuntimeLaunchRefusalReason(error))); }
    if (verified.installRoot !== input.runtime.installRoot) return await refuse("Loaded runtime does not match this worker. The old worker is still serving.");
    try {
      await loadDurableBackgroundEnvironment({ cwd: input.cwd,
        ...(input.args.envFile === undefined ? {} : { envFile: input.args.envFile }), operationalEnvironment: definition.environment });
    } catch { return await refuse("Startup .env is invalid or unreadable. The old worker is still serving."); }
    const candidate = await captureDurableBackgroundInputs({ cwd: input.cwd, configPath: input.configPath,
      ...(input.args.envFile === undefined ? {} : { envFile: input.args.envFile }), operationalEnvironment: definition.environment });
    if (expectedConfigFingerprint !== undefined && (candidate.snapshot.configFingerprint !== expectedConfigFingerprint
      || candidate.snapshot.triggerInputsRefused || candidate.snapshot.triggerInputsFingerprint !== expectedTriggerInputsFingerprint)) {
      return await refuse(INPUT_VALIDATION_REFUSAL);
    }
    let packages: Awaited<ReturnType<typeof resolveConfiguredManagedRuntimePackages>>;
    try { packages = await resolveConfiguredManagedRuntimePackages({ cwd: input.cwd, configPath: input.configPath, env: candidate.environment }); }
    catch { return await refuse(CLOSURE_REFUSAL); }
    if (packages.some((pkg) => !pkg.packageSource.startsWith(`${verified.installRoot}/`))) return await refuse(CLOSURE_REFUSAL);
    const materialized = await materializeBackgroundRuntimeInputs({ snapshot: candidate.snapshot, cwd: input.cwd,
      env: candidate.environment, ...(input.managedRoot === undefined ? {} : { runtimeRoot: resolve(input.managedRoot, "runtime-inputs") }) });
    try {
      const preflight = await ensureStartable(input.args, materialized.environment, { cwd: input.cwd,
        configPath: materialized.configPath, triggerConfigs: materialized.triggerConfigs, privateRuntimePaths: materialized.privateRuntimePaths, verifiedRuntimeProvenanceDetail: verified.provenanceDetail,
        supervisedRestartPreflight: true });
      if (!preflight.ok) return await refuse(preflightRestartReason(preflight));
    } finally { await materialized.dispose(); }
    const final = await captureDurableBackgroundInputs({ cwd: input.cwd, configPath: input.configPath,
      ...(input.args.envFile === undefined ? {} : { envFile: input.args.envFile }), operationalEnvironment: definition.environment });
    if (!sameBackgroundSnapshot(candidate.snapshot, final.snapshot)) return await refuse("Startup inputs changed during validation. Retry; the old worker is still serving.");
    if (input.signal.aborted) return await refuse("Startup input validation timed out. The old worker is still serving.");
    try { staged = await stageApprovedBackgroundSnapshot(binding, candidate.snapshot); }
    catch { return await refuse("Startup approval staging failed. The old worker is still serving."); }
    if (input.signal.aborted) return await refuse("Startup input validation timed out. The old worker is still serving.");
    return { supported: true, dispose, configFingerprint: final.snapshot.configFingerprint, publish: () => {
      if (input.heldLifecycle !== undefined) assertManagedSettingsLifecycle(input.heldLifecycle, target);
      if (input.signal.aborted || (release === undefined && input.heldLifecycle === undefined)) throw new Error("Startup approval preparation expired. The old worker is still serving.");
      assertBackgroundInputVersionsUnchanged(final.inputVersions);
      staged!.publish();
      published = true;
      input.retainLifecycle(input.heldLifecycle === undefined ? release! : retainManagedSettingsLifecycle(input.heldLifecycle, target));
    } };
  } catch (error) { return await refuse(captureRestartReason(error)); }
}

function sameManagedSettingsTarget(
  actual: Awaited<ReturnType<typeof inspectManagedSettingsTarget>>,
  expected: Awaited<ReturnType<typeof inspectManagedSettingsTarget>>,
): boolean {
  return actual.definitionDigest === expected.definitionDigest && actual.runtimeDigest === expected.runtimeDigest
    && actual.helperDigest === expected.helperDigest;
}

export function managedSettingsWorker(
  input: Omit<Parameters<typeof prepareSupervisedRestartInputs>[0], "signal" | "heldLifecycle">,
  authority: TuiRestartAuthority,
  loaded: BackgroundSnapshot,
): ManagedSettingsRestartWorker {
  const anchor = workerApprovalBinding(input);
  const target = { label: anchor.label, paths: launchdPathsFor(anchor.label) };
  return {
    target, authority, loadProofKey: () => loadBackgroundSnapshotKey(input.configPath),
    async verifyBinding(binding, signal) {
      if (loaded.triggerInputsFingerprint === undefined || loaded.triggerInputsRefused) throw new Error(LEGACY_TRIGGER_PROOF);
      const uid = input.uid ?? process.getuid!();
      const worker = await launchdWorkerInfo(input.runner, target.label, uid);
      const definition = worker.definition;
      if (binding.holdUntil === undefined || Date.parse(binding.holdUntil) <= Date.now()
        || binding.cwd !== input.cwd || !worker.loaded || worker.workerPid !== (input.pid ?? process.pid) || worker.relaunchOnFailure !== true
        || definition?.configPath !== input.configPath || definition.cwd !== input.cwd || definition.envFile !== input.args.envFile
        || definition.expectedBackgroundSnapshot !== anchor.encodedSnapshot || definition.expectedManagedRuntimeLaunch !== anchor.launchProof
        || !isDeepStrictEqual(selectBackgroundOperationalEnvironment(definition.environment), selectBackgroundOperationalEnvironment(input.env))
        || !sameBackgroundSnapshot(loaded, decodeBackgroundSnapshot(binding.loadedSnapshot))) throw new Error(INPUT_VALIDATION_REFUSAL);
      const identity = await inspectManagedSettingsTarget({ target, definition, runner: input.runner, uid, signal });
      if (!sameManagedSettingsTarget(identity, binding)) throw new Error(INPUT_VALIDATION_REFUSAL);
      signal.throwIfAborted();
      const current = await captureDurableBackgroundInputs({ cwd: input.cwd, configPath: input.configPath,
        ...(input.args.envFile === undefined ? {} : { envFile: input.args.envFile }), operationalEnvironment: definition.environment });
      if (!sameBackgroundSnapshot(loaded, current.snapshot)) throw new Error(INPUT_VALIDATION_REFUSAL);
      return () => assertBackgroundInputVersionsUnchanged(current.inputVersions);
    },
  };
}

/**
 * The blocking worker: builds the responder, starts every configured channel
 * plus traceability, and stays alive until a signal. This is what launchd
 * invokes (via `start --foreground`) and what users get with `--foreground`/`-f`.
 */
async function runForeground(
  args: ParsedCliArgs,
  env: Record<string, string | undefined> = process.env,
  managedBackgroundWorker = false,
  systemdBackgroundWorker = false,
  dispatchPlatform: NodeJS.Platform = process.platform,
): Promise<number> {
  const managedSettingsTarget = managedBackgroundWorker && !systemdBackgroundWorker && dispatchPlatform === "darwin";
  const cwd = process.cwd();
  const configPath = await canonicalBackgroundConfigPath(cwd, args.configPath);
  if (await credentialFenceBlocksAgentStart(configPath)) {
    process.stderr.write(ui.errorLine(await credentialStartupRefusal(configPath)));
    return managedBackgroundWorker || systemdBackgroundWorker ? 0 : 1;
  }

  let managedRuntime: ManagedRuntimeLaunchVerification | undefined;
  if (managedBackgroundWorker) {
    try {
      const label = deriveLaunchdLabel(configPath);
      const paths = launchdPathsFor(label);
      await waitForManagedRuntimePublication({
        label,
        managedRoot: dirname(paths.logDir),
      });
      if (args.expectedBackgroundSnapshot === undefined) {
        throw new Error("Managed LaunchAgent worker is missing its approved background snapshot.");
      }
      if (args.expectedManagedRuntimeLaunch === undefined) {
        throw new Error("Managed LaunchAgent worker is missing its finalized runtime proof.");
      }
      managedRuntime = await verifyManagedRuntimeLaunch({
        currentCliPath: fileURLToPath(new URL("../../cli.js", import.meta.url)),
        launchProof: args.expectedManagedRuntimeLaunch,
      });
    } catch (error) {
      process.stderr.write(ui.errorLine(
        `Managed worker could not verify its finalized runtime: ${error instanceof Error ? error.message : String(error)}`,
      ));
      // No lease, app, trace registration or readiness is published on this path.
      // A dedicated failure state and cooldown preserve both integrity and a
      // non-zero exit without turning a stale definition into a restart storm.
      return await refuseManagedRuntimeLaunch(configPath);
    }
  }
  if (managedBackgroundWorker) {
    loadCliEnvFile(resolve(cwd, args.envFile ?? ".env"));
  }
  const startupEnvironment = { ...env };

  let systemdBackgroundSnapshot: BackgroundSnapshot | undefined;
  if (systemdBackgroundWorker) {
    try {
      systemdBackgroundSnapshot = decodeAndVerifyWorkerSnapshot(args, cwd, configPath);
    } catch (error) {
      process.stderr.write(ui.errorLine(
        `Systemd worker could not verify its startup snapshot: ${error instanceof Error ? error.message : String(error)}`,
      ));
      // systemd's Restart=on-failure policy is bounded by StartLimitBurst. A
      // non-zero exit preserves a visible failed unit instead of disguising a
      // malformed or mismatched installed worker as a clean shutdown.
      return 1;
    }
  }

  let lease;
  let legacyHolder: LegacyLockHolder | undefined;
  try {
    lease = await acquireBackgroundWorkerLease(configPath, { onLegacyOwnerHeld: (holder) => { legacyHolder = holder; } });
  } catch (error) {
    process.stderr.write(ui.errorLine(
      `Could not acquire the worker singleton lease: ${error instanceof Error ? error.message : String(error)}`,
    ));
    return 1;
  }
  if (lease === undefined) {
    process.stderr.write(ui.errorLine(
      `Another foreground or managed background worker already owns ${configPath}; refusing to start a duplicate.`,
    ));
    if (legacyHolder !== undefined) process.stderr.write(ui.hint(legacyLockHolderMessage(legacyHolder)));
    return 1;
  }

  let runtimeInputs: Awaited<ReturnType<typeof materializeBackgroundRuntimeInputs>> | undefined;
  let app: MonoAgentApp | undefined;
  let logMonitor: ReturnType<typeof startManagedLaunchdLogMonitor> | undefined;
  const activityTracker = new WorkerActivityTracker();
  let activityPublisher: Awaited<ReturnType<typeof publishWorkerActivity>> | undefined;
  let shutdownWaitStarted = false;
  const restartLatch = managedBackgroundWorker || systemdBackgroundWorker ? createSupervisedRestartLatch() : undefined;
  let restartLifecycleRelease: (() => Promise<void>) | undefined;
  const restartInputs = managedBackgroundWorker && managedRuntime !== undefined ? {
    args, cwd, configPath, env: startupEnvironment, runtime: managedRuntime,
    runner: makeLaunchctlRunner(2_000), retainLifecycle: (release: () => Promise<void>) => { restartLifecycleRelease = release; },
  } : undefined;
  const restartAuthority: TuiRestartAuthority | undefined = restartLatch === undefined ? undefined
    : createSupervisedRestartAuthority({
        configPath,
        startedAt: new Date().toISOString(),
        ...(managedBackgroundWorker ? { launchdRunner: makeLaunchctlRunner(2_000) } : {}),
        ...(restartInputs !== undefined ? {
          prepareStartupInputs: (signal: AbortSignal) => prepareSupervisedRestartInputs({ ...restartInputs, signal }),
          ...(managedSettingsTarget ? {
            prepareHeldStartupInputs: (heldLifecycle: object, signal: AbortSignal) => prepareSupervisedRestartInputs({ ...restartInputs, signal, heldLifecycle }),
          } : {}),
        } : { verifyStartupInputs: () => verifySupervisedRestartInputs({
          args, cwd, configPath, env: startupEnvironment,
          platform: "linux",
        }) }),
        logger: consoleLogger(),
      }, restartLatch);
  try {
    let backgroundSnapshot = systemdBackgroundSnapshot;
    if (managedBackgroundWorker) {
      try {
        decodeAndVerifyWorkerSnapshot(args, cwd, configPath);
        backgroundSnapshot = resolveApprovedBackgroundSnapshot(workerApprovalBinding({ args, configPath }));
        runtimeInputs = await materializeBackgroundRuntimeInputs({
          snapshot: backgroundSnapshot,
          cwd,
          env: startupEnvironment,
        });
      } catch (error) {
        process.stderr.write(ui.errorLine(
          `Managed worker could not freeze its startup snapshot: ${error instanceof Error ? error.message : String(error)}`,
        ));
        // KeepAlive must not spin on an unapproved snapshot. Publish an offline
        // status before a successful exit; scheduled/explicit controllers repair it.
        await recordManagedSnapshotRefusal(configPath);
        return 0;
      }
    }

    // systemd boots with the current trigger inputs, without switching its
    // config, Identity/Soul/MCP, or reply-protection paths to private copies.
    const systemdTriggers = systemdBackgroundSnapshot === undefined ? undefined
      : await captureStartupTriggerInputs({ cwd, jsonPath: configPath, env: startupEnvironment }).catch(() => undefined);
    const triggerConfigs = runtimeInputs?.triggerConfigs ?? systemdTriggers?.configs;
    const preflightEnvironment = runtimeInputs?.environment ?? startupEnvironment;
    const pre = await ensureStartable(args, preflightEnvironment, {
      ...(triggerConfigs === undefined ? {} : { triggerConfigs }),
      ...(runtimeInputs === undefined
        ? {}
        : {
            cwd,
            configPath: runtimeInputs.configPath,
            privateRuntimePaths: runtimeInputs.privateRuntimePaths,
          }),
      ...(managedRuntime === undefined
        ? {}
        : { verifiedRuntimeProvenanceDetail: managedRuntime.provenanceDetail }),
    });
    if (!pre.ok) {
      printPreflightFailure(pre);
      return managedBackgroundWorker ? 0 : pre.code;
    }
    try {
      await readCliConfigSnapshot(runtimeInputs?.configPath ?? configPath);
    } catch (error) {
      process.stderr.write(ui.errorLine(
        `Cannot establish the foreground config identity: ${error instanceof Error ? error.message : String(error)}`,
      ));
      return managedBackgroundWorker ? 0 : 1;
    }

    if (managedBackgroundWorker) {
      const label = deriveLaunchdLabel(configPath);
      activityPublisher = await publishWorkerActivity({ label, paths: launchdPathsFor(label) }, activityTracker,
        () => process.stderr.write(ui.errorLine("Could not publish managed worker activity; maintenance will treat it as unknown.")));
    }
    const appOptions = {
      activityTracker,
      ...(triggerConfigs === undefined ? {} : { triggerConfigs }),
      cwd,
      configPath,
      dotenvPath: foregroundDotenvPath(cwd, args, backgroundSnapshot),
      ...(runtimeInputs === undefined ? {} : {
        configReadPath: runtimeInputs.configPath,
        privateRuntimePaths: runtimeInputs.privateRuntimePaths,
      }),
      env: runtimeInputs?.environment ?? startupEnvironment,
      logger: consoleLogger(),
      ...(backgroundSnapshot === undefined ? {} : { backgroundSnapshot }),
      ...(restartAuthority === undefined ? {} : { restartAuthority }),
      ...(restartLatch === undefined ? {} : { canWriteCredentials: () => restartLatch.exitCode === 0 }),
    };
    const workerIdentity = { pid: process.pid, startedAt: new Date(performance.timeOrigin).toISOString() };
    try {
      if (runtimeInputs !== undefined) await publishLoadedTriggerProof(runtimeInputs.observedSnapshot, workerIdentity);
      else if (systemdBackgroundSnapshot !== undefined && systemdTriggers !== undefined) {
        const key = await loadBackgroundSnapshotKey(configPath);
        await publishLoadedTriggerProof({
          ...backgroundSnapshotForMetadata(systemdBackgroundSnapshot),
          triggerInputsFingerprint: captureTriggerInputFingerprint(systemdTriggers, key),
          ...(systemdTriggers.refusal === undefined ? {} : { triggerInputsRefused: true as const }),
        }, workerIdentity);
      }
    } catch { process.stderr.write(ui.errorLine("Could not record this worker's trigger proof.")); }
    app = managedRuntime === undefined
      ? await startMonoAgentApp(appOptions)
      : await startVerifiedManagedMonoAgentApp(appOptions, managedRuntime,
        managedSettingsTarget && restartInputs !== undefined && restartAuthority !== undefined && backgroundSnapshot !== undefined
          ? managedSettingsWorker(restartInputs, restartAuthority, runtimeInputs?.observedSnapshot ?? backgroundSnapshot) : undefined);

    if (managedSettingsTarget && restartInputs !== undefined && backgroundSnapshot !== undefined
      && app.traceabilityStatus.kind === "running" && app.channelStatus("tui").kind === "running") {
      const label = deriveLaunchdLabel(configPath);
      const ready = { sourceId: app.traceabilityStatus.sourceId, pid: process.pid,
        startedAt: new Date(performance.timeOrigin).toISOString(), snapshot: backgroundSnapshot };
      // A prior exiting worker or active controller may still own lifecycle.
      // Never wait behind it at startup; status or the helper can attest later.
      await withManagedSettingsLifecycle({ label, paths: launchdPathsFor(label) }, (held) =>
        attestManagedSettingsReady({ held, runner: restartInputs.runner, uid: process.getuid!(), ready })).catch(() => undefined);
    }
    if (managedBackgroundWorker) {
      await clearLaunchdSnapshotRefusal(deriveLaunchdLabel(configPath), launchdPathsFor(deriveLaunchdLabel(configPath)))
        .catch((error) => process.stderr.write(ui.errorLine(`Could not clear the managed snapshot refusal status: ${error instanceof Error ? error.message : String(error)}`)));
    }
    await printAppStatus(app);
    // Block until a shutdown signal. Returning here (the old behavior) let the
    // process exit immediately whenever no channel owned a live handle — e.g. a
    // traceability-only config, now that the operator console is retired and the
    // trace heartbeat timer is unref'd.
    if (managedBackgroundWorker) {
      logMonitor = startManagedBackgroundLogMonitorForConfig(configPath, {
        ...defaultBackgroundDeps(), isWorkerBusy: () => activityTracker.busy(),
        maintenanceEpisode: async () => (await readLaunchdMaintenanceActivityStatus(deriveLaunchdLabel(configPath), launchdPathsFor(deriveLaunchdLabel(configPath))))?.pending,
      });
    }
    const shutdown = waitForShutdownSignal(app, () => {
      logMonitor?.stop();
      logMonitor = undefined;
    }, restartLatch);
    shutdownWaitStarted = true;
    return await shutdown;
  } finally {
    logMonitor?.stop();
    // The shutdown waiter already called stop exactly once; even if it failed,
    // do not issue a second process shutdown for one accepted operation.
    if (!shutdownWaitStarted) await app?.stop().catch(() => undefined);
    await activityPublisher?.stop().catch(() => undefined);
    await runtimeInputs?.dispose().catch(() => undefined);
    await restartLifecycleRelease?.().catch(() => undefined);
    await lease.release().catch((error) => {
      process.stderr.write(ui.style.yellow(
        `⚠ Could not cleanly release worker singleton lease ${lease.path}: ${error instanceof Error ? error.message : String(error)}`,
      ) + "\n");
    });
  }
}

/** The exact managed-worker composition, exported for a real idle-path contract test. */
export function startManagedBackgroundLogMonitorForConfig(
  configPath: string,
  deps: ManagedLaunchdLogMonitorDependencies,
): ManagedLaunchdLogMonitor {
  const label = deriveLaunchdLabel(configPath);
  const monitorTarget = { label, paths: launchdPathsFor(label) };
  return startManagedLaunchdLogMonitor(monitorTarget, {
    inspectLaunchdLogs: deps.inspectLaunchdLogs,
    runner: deps.runner,
    getuid: deps.getuid,
    stderr: deps.stderr,
    ...(deps.isWorkerBusy === undefined ? {} : { isWorkerBusy: deps.isWorkerBusy }),
    ...(deps.maintenanceEpisode === undefined ? {} : { maintenanceEpisode: deps.maintenanceEpisode }),
    ...(deps.monotonicNow === undefined ? {} : { monotonicNow: deps.monotonicNow }),
    ...(deps.wallClockNow === undefined ? {} : { wallClockNow: deps.wallClockNow }),
    ...(deps.isStopped === undefined ? {} : { isStopped: deps.isStopped }),
    recordStatus: deps.recordStatus
      ?? (async (status) => await writeLaunchdLogMonitorStatus(monitorTarget, status)),
  });
}

export async function runBackgroundCommand(
  args: ParsedCliArgs,
  command: (typeof BACKGROUND_COMMANDS)[number],
  env: Record<string, string | undefined> = process.env,
  dispatchPlatform: NodeJS.Platform = process.platform,
): Promise<number> {
  if (dispatchPlatform === "linux") {
    const { runSystemdAgentCommand } = await import("../../service/systemd/systemd-command.js");
    return await runSystemdAgentCommand(args, command, env);
  }
  const deps = defaultBackgroundDeps();
  const heldByCredentialSetup = (configPath: string, action: "start" | "restart") => credentialFenceBlocksManagedStart(configPath, action, async () => {
    if (dispatchPlatform !== "darwin") return false;
    // The presence of a loaded job is enough. Do not probe its process tree.
    const worker = await launchdWorkerInfo(deps.runner, deriveLaunchdLabel(configPath), deps.getuid(), { probe: async () => undefined });
    return !worker.loaded && worker.workerPid === undefined;
  });
  if (command === "start" || command === "restart") {
    const configPath = await canonicalBackgroundConfigPath(process.cwd(), args.configPath);
    if (await heldByCredentialSetup(configPath, command)) {
      process.stderr.write(ui.errorLine(await credentialStartupRefusal(configPath, command)));
      return 1;
    }
  }
  const guard = requireDarwin(command, dispatchPlatform);
  if (guard !== undefined) {
    return guard;
  }

  let controllerEnvironment: Record<string, string | undefined>;
  try {
    controllerEnvironment = await loadDurableBackgroundEnvironment({
      cwd: process.cwd(),
      ...(args.envFile === undefined ? {} : { envFile: args.envFile }),
      operationalEnvironment: managedBackgroundEnvironment(env),
    });
  } catch (error) {
    if (command === "start" || command === "restart") {
      process.stderr.write(ui.errorLine(
        `Cannot reconstruct the managed worker environment: ${error instanceof Error ? error.message : String(error)}`,
      ));
      process.stderr.write(ui.hint("No LaunchAgent changes were made. Fix the dotenv path and retry."));
      return 1;
    }
    controllerEnvironment = { ...env };
    process.stderr.write(ui.style.yellow(
      `⚠ Could not reconstruct the managed worker environment; ${command} will use the current shell only: ${error instanceof Error ? error.message : String(error)}`,
    ) + "\n");
  }

  // Refuse to launch (or relaunch) an unconfigured/broken folder BEFORE writing
  // the plist and bootstrapping launchctl — otherwise the worker would crash and
  // launchd's KeepAlive would retry it forever. stop/status/logs stay ungated so
  // a broken instance can still be inspected and torn down.
  if (command === "start" || command === "restart") {
    const pre = await ensureStartable(args, controllerEnvironment);
    if (!pre.ok) {
      printPreflightFailure(pre);
      return pre.code;
    }
  }

  let target = await resolveInstanceTarget({
    args: {
      ...(args.configPath === undefined ? {} : { configPath: args.configPath }),
      ...(args.envFile === undefined ? {} : { envFile: args.envFile }),
    },
    env: controllerEnvironment,
    cwd: process.cwd(),
    cliPath: fileURLToPath(new URL("../../cli.js", import.meta.url)),
  });
  if (command === "start" || command === "restart") {
    try {
      const expectedSnapshot = await captureBackgroundSnapshot({
        cwd: target.cwd,
        configPath: target.configPath,
        ...(target.envFile === undefined ? {} : { envFile: target.envFile }),
        env: controllerEnvironment,
      });
      target = { ...target, expectedSnapshot };
    } catch (error) {
      process.stderr.write(ui.errorLine(
        `Cannot prove the durable background snapshot: ${error instanceof Error ? error.message : String(error)}`,
      ));
      process.stderr.write(ui.hint("No LaunchAgent changes were made. Fix the config/dotenv/Identity/Soul/MCP mismatch and retry."));
      return 1;
    }
  }
  if (command === "status") return await statusBackground(target, deps, { json: args.json === true });
  if (command === "logs") return await tailLogs(target, deps, { follow: args.follow, lines: args.lines ?? DEFAULT_LOG_LINES });
  // The explicit owner may supersede a retained hold, but only after its
  // lifecycle command succeeds under the very same per-label ownership.
  const result = await withManagedSettingsLifecycle(target, async (held) => {
    // Check again under lifecycle ownership: another start or a credential
    // write may have intervened while preflight captured the durable inputs.
    if ((command === "start" || command === "restart") && await heldByCredentialSetup(target.configPath, command)) {
      process.stderr.write(ui.errorLine(await credentialStartupRefusal(target.configPath, command)));
      return 1;
    }
    let record;
    try { record = await readManagedSettingsOperation(target); }
    catch {
      process.stderr.write(ui.errorLine("Retained settings recovery state could not be verified. No LaunchAgent changes were made."));
      return 1;
    }
    // Under a managed-clone update policy, another CLI must not take back a
    // clone-controlled agent; a no-op for every other policy.
    const home = accountHomeDirectory();
    let cloneGuard;
    try {
      cloneGuard = await managedCloneLifecycleGuard({
        homeDir: home, callerCli: fileURLToPath(new URL("../../cli.js", import.meta.url)), label: target.label, command, uid: deps.getuid(),
      });
    } catch (error) {
      process.stderr.write(ui.errorLine(`Could not verify whether the managed clone controls ${target.label}: ${error instanceof Error ? error.message : String(error)}`));
      process.stderr.write(ui.hint("No LaunchAgent changes were made."));
      return 1;
    }
    if (cloneGuard.kind === "refused") {
      process.stderr.write(ui.errorLine(cloneGuard.message));
      process.stderr.write(ui.hint("No LaunchAgent changes were made."));
      return 1;
    }
    if (command === "stop") {
      // Stop removes the definitions that prove the clone controls this agent:
      // retain it durably first, under this same lifecycle lock, or do not stop.
      try {
        await retainManagedCloneStop(home, target.label, cloneGuard);
      } catch (error) {
        process.stderr.write(ui.errorLine(error instanceof Error ? error.message : String(error)));
        process.stderr.write(ui.hint("No LaunchAgent changes were made."));
        return 1;
      }
    }
    const owned: BackgroundDeps = { ...deps, acquireLifecycleLock: async (candidate, options) => {
      if (candidate.label !== target.label || options?.purpose === "shared-launchd-logs") return await deps.acquireLifecycleLock(candidate, options);
      assertManagedSettingsLifecycle(held, candidate);
      return async () => undefined; // The outer lifecycle owner releases after the hold checkpoint.
    } };
    const code = command === "start" ? await startBackground(target, owned) : command === "stop" ? await stopBackground(target, owned)
      : args.clearSessions === true ? await runForceRestart(target, owned, controllerEnvironment) : await restartBackground(target, owned);
    if (code === 0 && command !== "stop") {
      await releaseManagedCloneStop(home, target.label, cloneGuard).catch((error: unknown) => {
        process.stderr.write(ui.hint(`The managed clone still reserves ${target.label} for itself: ${error instanceof Error ? error.message : String(error)}`));
      });
    }
    if (code === 0 && record !== undefined) {
      if (command !== "stop" && target.expectedSnapshot !== undefined) {
        // The ready worker cannot take this lock while the explicit lifecycle
        // command waits for it. Attest before superseding the maintenance hold.
        await attestManagedSettingsReady({ held, runner: makeLaunchctlRunner(1_200), uid: deps.getuid(), ownerApprovedSnapshot: target.expectedSnapshot,
          loadSources: async () => (await deps.listTraceSources({ registryDir: target.registryDir })).sources,
        }).catch(() => undefined);
      }
      await managedSettingsOperationWriter.supersede(held, record.operationId).catch(() => {
        process.stderr.write(ui.hint("The retained settings recovery hold could not be updated."));
      });
    }
    return code;
  });
  if (result !== undefined) return result;
  process.stderr.write(ui.errorLine("Another lifecycle command is already active. No LaunchAgent changes were made."));
  return 1;
}

/** Private launchd-only entry point; `runCli` recognizes its launchd-only env marker. */
export async function runLaunchdLogMaintenanceCommand(
  args: ParsedCliArgs,
  deps: BackgroundDeps = defaultBackgroundDeps(),
): Promise<number> {
  const guard = requireDarwin("scheduled log maintenance");
  if (guard !== undefined) return guard;
  if (args.configPath === undefined || args.controllerCliPath === undefined
    || args.agentCwd === undefined || args.agentPath === undefined) {
    process.stderr.write(ui.errorLine("Managed launchd recovery requires its pinned config, controller CLI, agent cwd, and worker PATH."));
    return 2;
  }
  const agentCwd = resolve(args.agentCwd);
  try {
    const configPath = await canonicalBackgroundConfigPath(agentCwd, args.configPath);
    const label = deriveLaunchdLabel(configPath);
    const lockTarget = { label, paths: launchdPathsFor(label) };
    return await withLaunchdMaintenanceControllerLock(lockTarget, deps, async (ownership) =>
      await runLaunchdLogMaintenanceCommandWithLifecycleLease(args, ownership, deps));
  } catch (error) {
    process.stderr.write(ui.errorLine(
      `Scheduled recovery could not establish its canonical ownership boundary: ${error instanceof Error ? error.message : String(error)}`,
    ));
    return 1;
  }
}

/** Heavy reconciliation path callable only with the per-agent capability minted by the leaf gate. */
export async function runLaunchdLogMaintenanceCommandWithLifecycleLease(
  args: LaunchdMaintenanceCommandArgs | ParsedCliArgs,
  ownership: LaunchdMaintenanceLifecycleLease,
  deps: BackgroundDeps = defaultBackgroundDeps(),
): Promise<number> {
  const guard = requireDarwin("scheduled log maintenance");
  if (guard !== undefined) return guard;
  if (args.configPath === undefined || args.controllerCliPath === undefined
    || args.agentCwd === undefined || args.agentPath === undefined) {
    process.stderr.write(ui.errorLine("Managed launchd recovery requires its pinned config, controller CLI, agent cwd, and worker PATH."));
    return 2;
  }
  const controllerCliPathInput = args.controllerCliPath;
  const agentCwd = resolve(args.agentCwd);
  try {
    const configPath = await canonicalBackgroundConfigPath(agentCwd, args.configPath);
    const label = deriveLaunchdLabel(configPath);
    const lockTarget = { label, paths: launchdPathsFor(label) };
    assertLaunchdMaintenanceLifecycleLease(ownership, lockTarget);
    let controllerEnvironment: Record<string, string | undefined>;
    try {
      controllerEnvironment = await loadDurableBackgroundEnvironment({
        cwd: agentCwd,
        ...(args.envFile === undefined ? {} : { envFile: args.envFile }),
        operationalEnvironment: managedBackgroundEnvironment({
          ...process.env,
          // The helper itself keeps a closed system PATH. Rehydrate the worker's
          // original non-secret PATH from its private launchd arguments so a
          // healthy login pass is stable and recovery preserves tool discovery.
          PATH: args.agentPath,
        }),
      });
    } catch (error) {
      process.stderr.write(ui.errorLine(
        `Scheduled recovery could not reconstruct the managed worker environment: ${error instanceof Error ? error.message : String(error)}`,
      ));
      return 1;
    }

    let source: Awaited<ReturnType<typeof inspectMaintenanceSource>>;
    try {
      source = await inspectMaintenanceSource(controllerCliPathInput, accountHomeDirectory());
    } catch (error) {
      process.stderr.write(ui.errorLine(
        `Scheduled recovery could not inspect the original controller CLI: ${error instanceof Error ? error.message : String(error)}`,
      ));
      return 1;
    }
    if (source.kind === "unavailable" && source.reason !== undefined) await reportCheckoutSourceSkip(deps, source.reason);
    const privateCliPath = fileURLToPath(new URL("../../cli.js", import.meta.url));
    const controllerCliPath = source.kind === "unavailable" ? privateCliPath : source.cliPath;
    let target: InstanceTarget;
    try {
      target = await resolveInstanceTarget({
        args: {
          configPath,
          ...(args.envFile === undefined ? {} : { envFile: args.envFile }),
        },
        env: controllerEnvironment,
        cwd: agentCwd,
        cliPath: controllerCliPath,
      });
    } catch (error) {
      process.stderr.write(ui.errorLine(
        `Scheduled recovery could not resolve the managed worker target: ${error instanceof Error ? error.message : String(error)}`,
      ));
      return 1;
    }
    if (target.label !== lockTarget.label || target.configPath !== configPath) {
      process.stderr.write(ui.errorLine(
        "Scheduled recovery refused a target whose canonical identity changed after lock acquisition.",
      ));
      return 1;
    }
    target = {
      ...target,
      // A fallback recovery installs from the helper closure for this run, but
      // the durable helper must keep probing the original source. Otherwise one
      // missing checkout would permanently pin all later recoveries to the old
      // private closure even after the source reappeared.
      controllerCliPath: resolve(controllerCliPathInput),
    };
    try {
      target = {
        ...target,
        expectedSnapshot: await captureBackgroundSnapshot({
          cwd: target.cwd,
          configPath: target.configPath,
          ...(target.envFile === undefined ? {} : { envFile: target.envFile }),
          env: controllerEnvironment,
        }),
      };
    } catch (error) {
      process.stderr.write(ui.errorLine(
        `Scheduled recovery could not prove the durable background snapshot: ${error instanceof Error ? error.message : String(error)}`,
      ));
      return 1;
    }
    return await maintainLaunchdController(target, deps, {
      sourceAvailable: source.kind !== "unavailable",
      ...(source.kind === "checkout" ? { checkoutSource: { ...source, privateCliPath } } : {}),
      recoveryPreflight: async () => {
        const preflight = await ensureStartable(
          args,
          controllerEnvironment,
          { cwd: agentCwd, configPath },
        );
        if (preflight.ok) return 0;
        printPreflightFailure(preflight);
        return preflight.code;
      },
    }, ownership);
  } catch (error) {
    process.stderr.write(ui.errorLine(
      `Scheduled recovery failed inside its owned-lock boundary: ${error instanceof Error ? error.message : String(error)}`,
    ));
    return 1;
  }
}

/**
 * `restart --clear-sessions`: stop the worker, purge provider transcripts, canonical
 * active-conversation history, and ACP session authorizations, then start fresh.
 * Stopping first guarantees no conversation state is being written during deletion.
 * Durable memory and run artifacts live elsewhere and remain untouched.
 */
async function runForceRestart(
  target: InstanceTarget,
  deps: BackgroundDeps,
  environment: Record<string, string | undefined>,
): Promise<number> {
  // Reject renamed raw config, and an unrecognized default sessions root,
  // before stopping the current worker.
  const configInput = { env: environment, cwd: target.cwd, configPath: target.configPath };
  const sessions = await resolveAppSessionsRootSetting(configInput);
  if (sessions?.implicit === true) {
    await assertDefaultSessionsRootAdoptable(sessions.root, [{ label: "artifacts.dir", path: await resolveAppArtifactDir(configInput) }]);
  }
  return await forceRestartBackground(target, deps, async () => {
    const result = await purgeConversationState({ env: environment, cwd: target.cwd, configPath: target.configPath });
    process.stdout.write(formatConversationStatePurgeResult(result));
  });
}

/** Describe every store the stopped clear-sessions operation actually removed. */
export function formatConversationStatePurgeResult(result: PurgeConversationStateResult): string {
  const cleared: string[] = [];
  if (result.sessions.removed) {
    const count = result.sessions.files === 0
      ? ""
      : ` (${result.sessions.files} session file${result.sessions.files === 1 ? "" : "s"})`;
    cleared.push(`persisted provider sessions${count}`);
  }
  if (result.history.removed) {
    const count = result.history.messageHistory.files === 0
      ? ""
      : ` (${result.history.messageHistory.files} conversation file${result.history.messageHistory.files === 1 ? "" : "s"}, ${result.history.messageHistory.bytes} bytes)`;
    cleared.push(`active conversation history${count}`);
    const toolCounts = result.history.toolHistory.countsKnown
      ? `; ${result.history.toolHistory.calls ?? 0} calls, ${result.history.toolHistory.records ?? 0} records, ${result.history.toolHistory.tombstones ?? 0} tombstones`
      : "; record counts unavailable";
    const continuity = result.history.toolHistory.continuity;
    const continuityCounts = continuity === undefined
      ? ""
      : `; continuity ${continuity.records} records, ${continuity.tombstones} tombstones, ${continuity.pins} pins, ${continuity.retainedBytes} retained text bytes, ${continuity.generations} generations (${continuity.unresolvedGenerations} unresolved, ${continuity.abandonedGenerations} abandoned)${continuity.degraded ? ", quota-degraded" : ""}`;
    cleared.push(`tool history (${result.history.toolHistory.files} files, ${result.history.toolHistory.bytes} bytes${toolCounts}${continuityCounts})`);
  }
  if (result.acpSessions.removed) {
    const count = result.acpSessions.files === 0
      ? ""
      : ` (${result.acpSessions.files} authorization file${result.acpSessions.files === 1 ? "" : "s"})`;
    cleared.push(`ACP session authorizations${count}`);
  }
  if (result.subagents.removed) {
    cleared.push(`persistent subagents (${result.subagents.registries} ${result.subagents.registries === 1 ? "registry" : "registries"}, ${result.subagents.sessions} session file${result.subagents.sessions === 1 ? "" : "s"})`);
  }
  if (cleared.length > 0) {
    return `${ui.badge("ok")}${ui.style.bold(`Cleared ${cleared.join(" and ")}`)}.\n`;
  } else {
    return ui.style.dim("No persisted provider sessions, conversation history, ACP authorizations, or subagents to clear.") + "\n";
  }
}

/**
 * Background service mode is launchd-specific. On other platforms point the
 * user at the still-supported blocking foreground path.
 */
function requireDarwin(command: string, dispatchPlatform = process.platform): number | undefined {
  if (dispatchPlatform === "darwin") {
    return undefined;
  }
  process.stderr.write(ui.errorLine(`Background service mode (mono-agent ${command}) requires macOS (launchd).`));
  process.stderr.write(ui.hint("Run `mono-agent start --foreground` to run in the foreground on this platform."));
  return 1;
}

export interface PrintAppStatusOptions {
  readonly listRecordedRuns?: typeof listRecordedRuns;
  readonly nowMs?: number;
}

export async function printAppStatus(app: MonoAgentApp, options: PrintAppStatusOptions = {}): Promise<void> {
  const trace = app.traceabilityStatus;
  process.stdout.write(ui.rule("instance"));
  process.stdout.write(
    ui.keyValue(
      [
        ["config", app.configPath],
        [
          "traceability",
          trace.kind === "running" ? `running (source ${trace.sourceId})` : `${trace.kind}: ${trace.reason}`,
        ],
      ],
      2,
    ),
  );
  const artifactDir = app.traceabilityStatus.kind === "running" ? app.traceabilityStatus.artifactDir : undefined;
  if (app.processJobsProtection !== undefined) {
    process.stdout.write(ui.rule("process jobs protection"));
    process.stdout.write(
      `  protection: ${app.processJobsProtection.protection}; retained roots: ${app.processJobsProtection.retainedRoots ? "yes" : "no"}` +
      `${app.processJobsProtection.warning === undefined ? "" : `; ${ui.style.yellow(app.processJobsProtection.warning)}`}\n`,
    );
  }
  process.stdout.write(ui.rule("sandbox"));
  process.stdout.write(`  ${describeSandboxStatus(app.sandboxStatus)}\n`);
  const channels = [...app.channelStatuses()];
  if (channels.length > 0) {
    const sections = formatHumanChannelSections(channels.map(([id, status]) => ({
      id,
      kind: status.kind,
      text: describeChannelStatus(status),
    })));
    for (const section of sections) {
      process.stdout.write(ui.rule(section.title));
      for (const line of section.lines) process.stdout.write(`${line}\n`);
    }
  }
  await writeAppRunsHealthDetail(app, options);
}

async function writeAppRunsHealthDetail(app: MonoAgentApp, options: PrintAppStatusOptions): Promise<void> {
  const artifactDir = app.traceabilityStatus.kind === "running" ? app.traceabilityStatus.artifactDir : undefined;
  if (artifactDir === undefined || artifactDir.trim().length === 0) {
    return;
  }
  const reader = options.listRecordedRuns ?? listRecordedRuns;
  let result;
  try {
    result = await reader({ artifactDir, maxRuns: RUNS_HEALTH_MAX_RUNS, scope: "agent" });
  } catch (error) {
    result = {
      totalRuns: 0,
      runs: [],
      warnings: [`Unable to read run summaries: ${reasonOf(error)}`],
    };
  }
  const display = buildRunsHealthDisplay({
    artifactDir,
    totalRuns: result.totalRuns,
    runs: result.runs,
    warnings: result.warnings,
    includeSelectedSkills: true,
    runOwnerAlive: true,
    maxRuns: RUNS_HEALTH_MAX_RUNS,
    ...(app.selectedSkills === undefined ? {} : { selectedSkills: app.selectedSkills }),
    ...(options.nowMs === undefined ? {} : { nowMs: options.nowMs }),
  });
  process.stdout.write(ui.rule("runs health"));
  for (const detail of display.details) {
    process.stdout.write(`  ${detail}\n`);
  }
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function describeSandboxStatus(status: SandboxStatus): string {
  const engineAvailability = status.engineAvailable === true
    ? "present"
    : status.engineAvailable === false
      ? "absent"
      : "not checked";
  const parts = [
    `effective: ${status.effective}`,
    `engine: ${status.engine ?? "none"} (${engineAvailability})`,
    ...(status.fallback === undefined ? [] : [`fallback: ${status.fallback}`]),
    `fallback active: ${status.fallbackActive ? "yes" : "no"}`,
    status.detail,
  ];
  const warning = status.warning ?? sandboxEffectiveStateWarning(status);
  if (warning !== undefined) {
    parts.push(ui.style.yellow(warning));
  }
  return parts.join("; ");
}

export function describeChannelStatus(status: ChannelStatus): string {
  if (status.kind === "running") {
    const facts = Object.entries(status.summary)
      .map(([key, value]) => `${key}=${formatChannelFactValue(value)}`)
      .join(" ");
    return facts.length === 0 ? "running" : `running (${facts})`;
  }
  return `${status.kind}: ${status.reason}`;
}

/**
 * Block the foreground process until SIGINT/SIGTERM, then stop the app and
 * resolve the exit code. A referenced no-op timer owns the event loop so the
 * process stays alive even with no channel handle (signal listeners alone do
 * NOT keep Node running, and the trace heartbeat is unref'd). Cleared on stop so
 * the loop drains cleanly without a forceful `process.exit`. Exported for tests.
 */
export function waitForShutdownSignal(
  app: Pick<MonoAgentApp, "stop">,
  beforeAppStop?: () => void,
  restartLatch?: SupervisedRestartLatch,
): Promise<number> {
  return new Promise<number>((resolve) => {
    const keepAlive = setInterval(() => {}, KEEP_ALIVE_INTERVAL_MS);
    let stopping = false;
    let receivedSignal: NodeJS.Signals | undefined;
    const beginShutdown = (signal?: NodeJS.Signals): void => {
      if (stopping) {
        return;
      }
      stopping = true;
      process.off("SIGINT", onSigint);
      process.off("SIGTERM", onSigterm);
      clearInterval(keepAlive);
      void (async () => {
        try {
          process.stdout.write("\n" + ui.hint(signal === undefined ? "Supervised restart accepted; stopping mono agent app…" : `Received ${signal}; stopping mono agent app…`));
        } catch {
          // Reporter failure cannot prevent app shutdown or become unhandled.
        }
        let latchFailed = false;
        try {
          beforeAppStop?.();
        } catch (error) {
          latchFailed = true;
          try {
            process.stderr.write(ui.errorLine(
              `Foreground shutdown latch failed: ${error instanceof Error ? error.message : String(error)}`,
            ));
          } catch {
            // Reporter failure cannot prevent app shutdown or become unhandled.
          }
        }
        try {
          const deadline = restartLatch?.beginShutdownDeadline();
          await app.stop(deadline);
          resolve(restartLatch?.exitCode || (latchFailed ? 1 : 0));
        } catch (error) {
          try {
            process.stderr.write(ui.errorLine(
              `Foreground shutdown failed: ${error instanceof Error ? error.message : String(error)}`,
            ));
          } catch {
            // Reporter failure cannot prevent outer idempotent cleanup.
          }
          // Resolve so runForeground's finally block can retry idempotent app
          // cleanup and release the process-lifetime singleton lease.
          resolve(restartLatch?.exitCode || 1);
        }
      })();
    };
    const onSignal = (signal: NodeJS.Signals): void => {
      receivedSignal = signal;
      restartLatch?.signal();
      beginShutdown(signal);
    };
    const onSigint = () => onSignal("SIGINT");
    const onSigterm = () => onSignal("SIGTERM");
    process.on("SIGINT", onSigint);
    process.on("SIGTERM", onSigterm);
    restartLatch?.onStop(() => beginShutdown(receivedSignal));
  });
}

function consoleLogger() {
  return {
    info(message: string, metadata?: Record<string, unknown>) {
      process.stdout.write(`${message}${metadata === undefined ? "" : ` ${JSON.stringify(metadata)}`}\n`);
    },
    warn(message: string, metadata?: Record<string, unknown>) {
      process.stderr.write(`${message}${metadata === undefined ? "" : ` ${JSON.stringify(metadata)}`}\n`);
    },
    error(message: string, metadata?: Record<string, unknown>) {
      process.stderr.write(`${message}${metadata === undefined ? "" : ` ${JSON.stringify(metadata)}`}\n`);
    },
  };
}
