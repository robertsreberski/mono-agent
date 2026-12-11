import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { parseBuildIdentity } from "@mono-agent/contracts";

import { resolveAppTraceRegistryDir } from "../../composition/app-config.js";
import { ensureBackgroundReady } from "../background/background.js";
import { captureBackgroundSnapshot, loadDurableBackgroundEnvironment } from "../background/background-snapshot.js";
import { startedAtMs } from "../background/status.js";
import { canonicalBackgroundConfigPath, managedBackgroundEnvironment, resolveInstanceTarget } from "../background/target.js";
import type { BackgroundDeps, InstanceTarget } from "../background/types.js";
import {
  deriveLaunchdLabel,
  deriveLaunchdMaintenanceLabel,
  launchdPathsFor,
  parseLaunchdManagedWorkerArguments,
  readLaunchdPlistArguments,
} from "../launchd/launchd.js";
import type { LaunchctlRunner, LaunchdManagedWorkerDefinition } from "../launchd/launchd.js";
import { launchdWorkerInfo } from "../launchd/launchd-worker.js";
import { MANAGED_LAUNCHD_MAINTENANCE_ENTRY_FILE } from "../launchd/launchd-maintenance-command.js";
import { readOwnerPrivateLaunchdPlist } from "../launchd/plist-files.js";
import { readManagedRuntimeUpdateCapabilities } from "../managed-runtime/managed-runtime-maintenance-entry.js";
import { resolveConfiguredManagedRuntimePackages } from "../managed-runtime/managed-runtime-packages.js";
import type { ManagedBackgroundRuntime, ManagedBackgroundRuntimeInput } from "../managed-runtime/types.js";
import { ensureStartable } from "../start-preflight.js";
import type { AgentRestartResult, ApplyCutoverDeps, ChangedAgent, CutoverAgentState, PreparedAgentRestart, RepairAgent } from "./apply-cutover.js";
import type { RunningSource } from "./inventory.js";
import { assessServiceOwnership } from "./inventory.js";
import type { LaunchctlPrinter, WebRecordBinding } from "./inventory.js";
import { readTrustedTraceSources } from "./trace-evidence.js";

/**
 * The real lifecycle behind the cutover's agent seams. It reuses, in-process
 * and unchanged, what `mono-agent restart` and the hourly recovery helper
 * already run:
 *
 * - target reconstruction as the helper does it (`loadDurableBackgroundEnvironment`
 *   → `ensureStartable` → `resolveInstanceTarget` → `captureBackgroundSnapshot`),
 *   from the LOADED worker definition (or, for an agent an earlier failed
 *   update left stopped, its on-disk definition), with `cliPath` = the
 *   attested checkout CLI;
 * - `ensureBackgroundReady` (stage runtime from that CLI → helper and worker
 *   bootout with PID-death proof → rewrite both plists → bootstrap → wait for
 *   a ready trace source of the new incarnation). This is the explicit-restart
 *   path (no unattended activity gate), so a busy agent is interrupted by the
 *   ordinary graceful stop.
 *
 * Apply-only options passed to it (no behaviour change for other callers):
 * `preserveDefinitionsOnFailure` (a failed restart keeps both definitions and
 * the recovery helper, so the agent stays in the roster and a re-run finds
 * it), `restorePriorPairOnFailure` (a failure after the stop restores and
 * verifies the previous pair, or, for a refused main bootstrap, keeps the
 * proven-loaded replacement helper with the coherent new definitions: never
 * both jobs unloaded) and `verifyUnchanged` (under the agent's
 * lifecycle lock, before any staging or stop: still owned by this install,
 * still loaded/stopped as planned, same loaded definition, same plists).
 *
 * Ownership is re-proved AFTER the build, under the agent's lifecycle lock,
 * when the restart is prepared (`verifyOwned`, the roster's own rules against
 * the plan's controller CLI); the definition snapshot used for the restart is
 * taken under the same lock, and both are checked again immediately before
 * the stop. An agent another install took over during the build is skipped.
 *
 * Plugins (`additionalPackages`) resolve beside the CANDIDATE install, and the
 * same resolver feeds staging and restart, so both see the same roots.
 */

/** One staged closure per distinct (CLI, Node, additional packages): stage and verify once per run. */
export function memoiseManagedRuntime(
  stage: (input: ManagedBackgroundRuntimeInput) => Promise<ManagedBackgroundRuntime>,
): (input: ManagedBackgroundRuntimeInput) => Promise<ManagedBackgroundRuntime> {
  const cache = new Map<string, Promise<ManagedBackgroundRuntime>>();
  return async (input) => {
    const key = JSON.stringify([input.currentCliPath, input.nodePath, input.homeDir ?? null,
      [...(input.additionalPackages ?? [])].map((pkg) => [pkg.packageName, pkg.packageSource]).sort()]);
    let staged = cache.get(key);
    if (staged === undefined) {
      staged = stage(input);
      cache.set(key, staged);
      // A failed staging is not reused; a later caller may retry it.
      staged.catch(() => { if (cache.get(key) === staged) cache.delete(key); });
    }
    return await staged;
  };
}

interface PreparedLifecycleAgent extends PreparedAgentRestart {
  readonly target: InstanceTarget;
  /** Fingerprint of loaded state, loaded definition and both plists at preparation. */
  readonly identity: string;
}

export interface AgentRunningBuildInput {
  readonly runner: LaunchctlRunner;
  readonly uid: number;
  readonly homeDir: string;
  /** The machine-wide registry (the update inventory's reader). */
  readonly globalSources: () => Promise<readonly RunningSource[] | undefined>;
  /** Read a trusted registry directory; default `readTrustedTraceSources`. */
  readonly readSources?: (registryDir: string) => Promise<readonly RunningSource[] | undefined>;
  /** The agent's own registry from its durable inputs; default: resolved exactly as its worker does. */
  readonly privateRegistryDir?: (definition: PlannedDefinition) => Promise<string>;
}

/**
 * Launchd state and the verified running build of one agent. The build comes
 * from the trace manifest bound to launchd's worker PID and the agent's
 * config: first the machine-wide registry, then the agent's own registry as
 * its durable inputs resolve it (an agent with `traceability.globalDiscovery:
 * false` publishes only there).
 */
export async function agentRunningState(
  input: AgentRunningBuildInput,
  label: string,
  processStartedAt?: (pid: number) => Promise<string | undefined>,
): Promise<CutoverAgentState> {
  let info;
  try {
    info = await launchdWorkerInfo(input.runner, label, input.uid, { home: input.homeDir });
  } catch (error) {
    return { state: "unknown", detail: errorText(error) };
  }
  if (!info.loaded) return { state: "not-running" };
  const pid = info.workerPid;
  if (pid === undefined) return { state: "running" };
  const startId = await processStartedAt?.(pid);
  const definition = info.definition;
  const configPath = definition?.configPath;
  const matching = (sources: readonly RunningSource[] | undefined) => (sources ?? []).filter((source) => source.health === "running"
    && source.pid === pid && configPath !== undefined && source.configPath === configPath);
  let matches = matching(await input.globalSources().catch(() => undefined));
  if (matches.length === 0 && definition !== undefined) {
    const registryDir = await (input.privateRegistryDir ?? agentRegistryDir)(definition).catch(() => undefined);
    if (registryDir !== undefined) {
      matches = matching(await (input.readSources ?? (async (dir) => await readTrustedTraceSources(dir, input.uid)))(registryDir).catch(() => undefined));
    }
  }
  const build = matches.length === 1 ? parseBuildIdentity(matches[0]!.metadata?.build) : undefined;
  return {
    state: "running", pid,
    ...(startId === undefined ? {} : { startId }),
    ...(build === undefined ? {} : { build: { version: build.version,
      ...(build.commit === undefined ? {} : { commit: build.commit }),
      ...(build.sourceState === undefined ? {} : { sourceState: build.sourceState }) } }),
  };
}

/** The agent's own trace registry, resolved from its durable inputs exactly as its worker resolves it. */
async function agentRegistryDir(definition: Pick<LaunchdManagedWorkerDefinition, "cwd" | "configPath" | "envFile" | "environment">): Promise<string> {
  const env = await loadDurableBackgroundEnvironment({
    cwd: definition.cwd,
    ...(definition.envFile === undefined ? {} : { envFile: definition.envFile }),
    operationalEnvironment: managedBackgroundEnvironment(definition.environment),
  });
  return await resolveAppTraceRegistryDir({ env, cwd: definition.cwd, configPath: definition.configPath });
}

export interface AgentCutoverLifecycleInput extends AgentRunningBuildInput {
  /** The attested checkout CLI (`<checkout>/packages/app/dist/cli.js`). */
  readonly candidateCli: string;
  /** Real lifecycle deps whose `ensureManagedRuntime` is already memoised. */
  readonly backgroundDeps: BackgroundDeps;
  readonly processStartedAt: (pid: number) => Promise<string | undefined>;
  /**
   * Re-prove that this install (the plan's controller CLI) still owns the
   * agent, by the roster's rules (`serviceOwnershipReproof`).
   */
  readonly verifyOwned: (label: string) => Promise<OwnershipReproof>;
  readonly note?: (message: string) => void;
  /** Tests: replace the lifecycle call itself. */
  readonly ensureReady?: typeof ensureBackgroundReady;
  /** Tests: replace the plugin resolver (it receives the candidate as `appBase`). */
  readonly resolvePackages?: typeof resolveConfiguredManagedRuntimePackages;
  /** Tests: replace the folder reconstruction (environment, startability, target, snapshot). */
  readonly reconstructTarget?: (label: string, definition: PlannedDefinition) => Promise<InstanceTarget | string>;
  /** How long inspection and restart wait for the agent's lifecycle lock (default 2 minutes). */
  readonly lifecycleLockWaitMs?: number;
  /**
   * A capability every staged candidate closure must declare (a move:
   * `managed-clone-guard-1`), read from the closure's authenticated
   * maintenance entry, never inferred from file names. Staging fails, before
   * any stop, when a closure does not declare it.
   */
  readonly requireCapability?: string;
  /** Tests: read a staged closure's declared capabilities. */
  readonly readCapabilities?: (runtime: { readonly cliPath: string; readonly launchProof: string }) => Promise<readonly string[]>;
  /** Pause before the one re-read of an agent that looks not loaded (default 1 s). */
  readonly settleMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  /** Tests: read an owner-private plist (default: the real, verified read). */
  readonly readPlist?: (path: string) => Promise<{ readonly contents: string }>;
}

/**
 * Result of re-proving ownership after the build: `undefined` while this
 * install still owns the service; `elsewhere` when another install controls
 * it now (it is skipped, untouched: `skipped-changed`); `unprovable` when
 * ownership cannot be read (launchd or a definition unreadable, an error).
 * An unprovable service is never treated as changed: the update fails,
 * naming the cause, with nothing changed for that service.
 */
export type OwnershipReproof = undefined | { readonly kind: "elsewhere" | "unprovable"; readonly detail: string };

/** The cutover's ownership re-proof: the roster's own rules for one label, against the plan's controller CLI. */
export function serviceOwnershipReproof(controllerCli: string, input: {
  readonly homeDir: string;
  readonly uid: number;
  readonly launchctl: LaunchctlPrinter;
  readonly webRecord?: () => Promise<WebRecordBinding | undefined>;
  /** Tests: canonicalize a path (default `realpath`). */
  readonly canonicalPath?: (path: string) => Promise<string>;
}, options: {
  /**
   * A move's incumbent CLI, frozen canonical in its plan: a recorded
   * controller that is exactly this path is still this install's after the
   * file is gone (npm uninstalled or upgraded mid-move). Only the literal,
   * already-canonical path matches; the definitions remain the evidence.
   */
  readonly frozen?: boolean;
} = {}): (label: string) => Promise<OwnershipReproof> {
  const canonical = input.canonicalPath ?? realpath;
  const canonicalPath = options.frozen !== true ? canonical : async (path: string): Promise<string> => {
    try {
      return await canonical(path);
    } catch (error) {
      if (path === controllerCli && (error as { code?: unknown }).code === "ENOENT") return path;
      throw error;
    }
  };
  return async (label) => {
    try {
      const assessed = await assessServiceOwnership(controllerCli, { ...input, canonicalPath }, label);
      if (assessed.ownership === "owned") return undefined;
      return assessed.ownership === "managed-elsewhere"
        ? { kind: "elsewhere", detail: `it is now controlled by another install (${assessed.reason})` }
        : { kind: "unprovable", detail: `its ownership could not be re-proved (${assessed.reason})` };
    } catch (error) {
      return { kind: "unprovable", detail: `its ownership could not be re-proved (${errorText(error)})` };
    }
  };
}

/** A recovery helper's pass holds the lifecycle lock for seconds; Apply waits for it instead of misreading its window. */
export const CUTOVER_LIFECYCLE_LOCK_WAIT_MS = 2 * 60_000;

type PlannedDefinition = Pick<LaunchdManagedWorkerDefinition, "configPath" | "cwd" | "envFile" | "environment">;

export function agentCutoverLifecycle(input: AgentCutoverLifecycleInput):
  Pick<ApplyCutoverDeps, "inspectAgent" | "prepareAgent" | "stageCandidate" | "restartAgent" | "workerPid"> {
  const worker = async (label: string) => await launchdWorkerInfo(input.runner, label, input.uid, { home: input.homeDir });
  const appBase = pathToFileURL(input.candidateCli).href;
  const resolvePackages = input.resolvePackages ?? resolveConfiguredManagedRuntimePackages;
  const backgroundDeps: BackgroundDeps = {
    ...input.backgroundDeps,
    resolveManagedRuntimePackages: async (target) => await resolvePackages({
      cwd: target.cwd, configPath: target.configPath, env: target.configurationEnvironment, appBase,
    }),
  };
  const plistPaths = (label: string) => {
    const paths = launchdPathsFor(label, input.homeDir);
    return { main: paths.plistPath, helper: join(paths.launchAgentsDir, `${deriveLaunchdMaintenanceLabel(label)}.plist`) };
  };
  const plistBytes = async (path: string): Promise<string> => {
    try { return (await (input.readPlist ?? readOwnerPrivateLaunchdPlist)(path)).contents; } catch (error) {
      return (error as { code?: unknown }).code === "ENOENT" ? "absent" : `unreadable:${errorText(error)}`;
    }
  };
  /** Both plists: the stop and replacement evidence a move records and a retry must match. */
  const digestOf = (main: string, helper: string): string => createHash("sha256").update(JSON.stringify([main, helper])).digest("hex");
  const definitionOf = async (label: string): Promise<string> => {
    const files = plistPaths(label);
    return digestOf(await plistBytes(files.main), await plistBytes(files.helper));
  };
  /** Loaded state, loaded definition and both plists: what "the service the update planned" means. */
  const identityOf = async (label: string): Promise<string> => {
    const info = await worker(label);
    const files = plistPaths(label);
    return createHash("sha256").update(JSON.stringify([
      info.loaded, info.definition ?? null, await plistBytes(files.main), await plistBytes(files.helper),
    ])).digest("hex");
  };
  const lockWaitMs = input.lifecycleLockWaitMs ?? CUTOVER_LIFECYCLE_LOCK_WAIT_MS;
  const sleep = input.sleep ?? (async (ms: number) => { await new Promise((resolve) => { setTimeout(resolve, ms); }); });
  return {
    // Loaded or not is decided UNDER the agent's lifecycle lock: a recovery
    // helper holds it across its bootout → bootstrap, so its window is never
    // read as "not running". A label that still looks absent is re-read once.
    inspectAgent: async (label): Promise<CutoverAgentState> => {
      const release = await backgroundDeps.acquireLifecycleLock({ label, paths: launchdPathsFor(label, input.homeDir) },
        { purpose: "lifecycle", waitTimeoutMs: lockWaitMs });
      if (release === undefined) {
        return { state: "unknown", detail: "its lifecycle lock stayed held (a recovery pass or another lifecycle command is running)" };
      }
      try {
        const first = await agentRunningState(input, label, input.processStartedAt);
        if (first.state !== "not-running") return first;
        await sleep(input.settleMs ?? 1_000);
        return await agentRunningState(input, label, input.processStartedAt);
      } finally {
        await release().catch(() => undefined);
      }
    },
    // Under the agent's lifecycle lock: ownership re-proved against the plan's
    // controller CLI, then the definition and the identity the restart compares.
    prepareAgent: async (label, options): Promise<PreparedLifecycleAgent | ChangedAgent | RepairAgent | string> => {
      const release = await backgroundDeps.acquireLifecycleLock({ label, paths: launchdPathsFor(label, input.homeDir) },
        { purpose: "lifecycle", waitTimeoutMs: lockWaitMs });
      if (release === undefined) return "its lifecycle lock stayed held (a recovery pass or another lifecycle command is running)";
      try {
        const owner = await input.verifyOwned(label);
        if (owner?.kind === "elsewhere") return { changed: owner.detail };
        // Unprovable is a failure before any stop, never "changed".
        if (owner !== undefined) return `${owner.detail}; nothing was changed. Run \`mono-agent update\` again once launchd answers`;
        const info = await worker(label);
        let definition: PlannedDefinition | undefined;
        if (info.loaded) {
          definition = info.definition;
          if (definition === undefined) return "its loaded definition could not be read; restart it once with `mono-agent restart` from its folder";
        } else {
          if (options.stopped !== true) return "it stopped after it was inspected";
          // Stopped by an earlier attempt of this operation: only exactly the definitions it
          // stopped, or the replacement it wrote (a refused bootstrap keeps that), start again.
          if (options.definitions !== undefined && options.definitions.length > 0 && !options.definitions.includes(await definitionOf(label))) {
            return { repair: "its definitions match neither what this update stopped nor the replacement it wrote (a write was interrupted); it was left untouched" };
          }
          // Left stopped by an earlier failed update: its on-disk definition is the planned one.
          definition = await definitionOnDisk(plistPaths(label).main, label, input.homeDir);
          if (definition === undefined) return "its stopped definition could not be read; restart it once with `mono-agent restart` from its folder";
        }
        const identity = await identityOf(label);
        const target = await (input.reconstructTarget ?? ((planned, from) => reconstructTarget(planned, from, input.candidateCli)))(label, definition);
        if (typeof target === "string") return target;
        return { label, target, identity };
      } finally {
        await release().catch(() => undefined);
      }
    },
    stageCandidate: async (agents, progress) => {
      // Exactly the inputs the lifecycle will ask for, so its own staging call is a memo hit:
      // each agent's (Node, config-selected packages), and the console's base closure.
      const inputs: { readonly nodePath: string; readonly additionalPackages: readonly { readonly packageName: string; readonly packageSource: string }[] }[] = [
        { nodePath: process.execPath, additionalPackages: [] },
      ];
      for (const agent of agents as readonly PreparedLifecycleAgent[]) {
        inputs.push({ nodePath: agent.target.nodePath, additionalPackages: await backgroundDeps.resolveManagedRuntimePackages!(agent.target) });
      }
      const seen = new Set<string>();
      const distinct = inputs.filter(({ nodePath, additionalPackages }) => {
        const key = JSON.stringify([nodePath, additionalPackages.map((pkg) => [pkg.packageName, pkg.packageSource]).sort()]);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      // Advisory only: a progress observer must never abort staging (the runtime aborts on a throwing observer).
      const observe = (body: () => void): void => { try { body(); } catch { /* advisory */ } };
      for (const [index, { nodePath, additionalPackages }] of distinct.entries()) {
        observe(() => progress?.closure(index, distinct.length));
        let started: number | undefined;
        observe(() => { started = performance.now(); });
        const runtime = await backgroundDeps.ensureManagedRuntime({
          currentCliPath: input.candidateCli, nodePath, additionalPackages,
          ...(progress === undefined ? {} : { onProgress: (event) => { observe(() => progress.runtime(event.phase, event.completed, event.total)); } }),
        });
        // Timing is observation only: a failing clock or note never fails the staging.
        observe(() => { if (started !== undefined) input.note?.(`timing stage closure ${String(index + 1)}/${String(distinct.length)} ${String(Math.round(performance.now() - started))}ms`); });
        if (input.requireCapability !== undefined) {
          const declared = await (input.readCapabilities ?? (async (staged) => await readManagedRuntimeUpdateCapabilities({
            currentEntrypointPath: join(dirname(staged.cliPath), MANAGED_LAUNCHD_MAINTENANCE_ENTRY_FILE), launchProof: staged.launchProof, homeDir: input.homeDir,
          })))(runtime).catch((error: unknown) => `its capabilities could not be read (${errorText(error)})`);
          if (typeof declared === "string") return `the staged target ${declared}`;
          if (!declared.includes(input.requireCapability)) return `the staged target does not declare ${input.requireCapability}: it cannot control services as the managed clone`;
        }
      }
      observe(() => progress?.closure(distinct.length, distinct.length));
      input.note?.(`step candidate-staged (${String(seen.size)} closure${seen.size === 1 ? "" : "s"})`);
      return undefined;
    },
    restartAgent: async (prepared, hooks): Promise<AgentRestartResult> => {
      const agent = prepared as PreparedLifecycleAgent;
      const errors: string[] = [];
      const deps: BackgroundDeps = {
        ...backgroundDeps,
        stdout: (text) => { input.note?.(`${prepared.label}: ${plain(text)}`); },
        stderr: (text) => { errors.push(plain(text)); input.note?.(`${prepared.label}: ${plain(text)}`); },
      };
      let changed: string | undefined;
      let unprovable: string | undefined;
      const result = await (input.ensureReady ?? ensureBackgroundReady)(agent.target, deps, undefined, {
        preserveDefinitionsOnFailure: true,
        restorePriorPairOnFailure: true,
        lifecycleLockWaitMs: lockWaitMs,
        // Under the same lock, before anything is staged or stopped: the same owner and the same evidence.
        verifyUnchanged: async () => {
          const owner = await input.verifyOwned(agent.label);
          if (owner?.kind === "unprovable") {
            unprovable = owner.detail;
            return owner.detail;
          }
          changed = owner?.detail ?? (await identityOf(agent.label) === agent.identity
            ? undefined : "its loaded state, definition or owner changed since the update planned it");
          return changed;
        },
        // The durable stop evidence, at the stop itself (after staging and every
        // other preparation): if it cannot be recorded, nothing is stopped.
        ...(hooks?.beforeStop === undefined ? {} : { beforeFirstStop: async () => {
          try {
            await hooks.beforeStop!(await definitionOf(agent.label));
          } catch (error) {
            unprovable = `its stop could not be recorded (${errorText(error)})`;
            throw error;
          }
        } }),
        // The replacement this update writes: a refused bootstrap keeps it, and a retry accepts it.
        ...(hooks?.replaced === undefined ? {} : { beforeDefinitionsWritten: async (main: string, helper: string) => {
          await hooks.replaced!(digestOf(main, helper));
        } }),
        // Advisory sub-steps for the console's progress view; never part of the decision.
        ...(hooks?.onStep === undefined ? {} : { onApplyStep: hooks.onStep }),
      });
      if (!result.ok) {
        if (unprovable !== undefined) return { ok: false, detail: `${unprovable}; it was not stopped` };
        if (result.reason === "superseded") return { ok: false, skipped: true, detail: changed ?? "it changed since the update planned it" };
        // The lifecycle's own error line (✗ …), not its trailing recovery hints.
        const lines = errors.flatMap((text) => text.split("\n")).map((line) => line.trim()).filter((line) => line.length > 0);
        const reason = lines.find((line) => line.startsWith("✗")) ?? lines[0];
        return { ok: false, detail: `${result.reason}${reason === undefined ? "" : ` — ${reason.replace(/^✗\s*/u, "")}`}` };
      }
      const source = result.source;
      if (source.pid === undefined) return { ok: false, detail: "the ready trace source names no process" };
      const build = parseBuildIdentity(source.metadata?.build);
      return {
        ok: true,
        source: {
          pid: source.pid,
          startedAtMs: startedAtMs(source),
          ...(build === undefined ? {} : { build: { version: build.version,
            ...(build.commit === undefined ? {} : { commit: build.commit }),
            ...(build.sourceState === undefined ? {} : { sourceState: build.sourceState }) } }),
        },
      };
    },
    workerPid: async (label) => {
      try { return (await worker(label)).workerPid; } catch { return undefined; }
    },
  };
}

/** Rebuild the instance target from the planned definition exactly as the recovery helper does. */
async function reconstructTarget(label: string, definition: PlannedDefinition, candidateCli: string): Promise<InstanceTarget | string> {
  const configPath = await canonicalBackgroundConfigPath(definition.cwd, definition.configPath);
  if (deriveLaunchdLabel(configPath) !== label) return "its config path no longer derives its label";
  let environment: Record<string, string>;
  try {
    environment = await loadDurableBackgroundEnvironment({
      cwd: definition.cwd,
      ...(definition.envFile === undefined ? {} : { envFile: definition.envFile }),
      operationalEnvironment: managedBackgroundEnvironment(definition.environment),
    });
  } catch (error) {
    return `its environment could not be reconstructed: ${errorText(error)}`;
  }
  const preflight = await ensureStartable({ configPath }, environment, { cwd: definition.cwd, configPath });
  if (!preflight.ok) {
    return preflight.kind === "missing-config"
      ? "its config file is missing"
      : `its folder does not validate (${preflight.report.sections.filter((section) => section.status === "error").map((section) => section.label).join(", ") || "errors"}); run \`mono-agent validate\` in it`;
  }
  let target = await resolveInstanceTarget({
    args: { configPath, ...(definition.envFile === undefined ? {} : { envFile: definition.envFile }) },
    env: environment,
    cwd: definition.cwd,
    cliPath: candidateCli,
  });
  if (target.label !== label) return "its reconstructed target names another label";
  try {
    target = {
      ...target,
      expectedSnapshot: await captureBackgroundSnapshot({
        cwd: target.cwd, configPath: target.configPath,
        ...(target.envFile === undefined ? {} : { envFile: target.envFile }),
        env: environment,
      }),
    };
  } catch (error) {
    return `its startup inputs could not be proven: ${errorText(error)}`;
  }
  return target;
}

/** The worker definition from the owner-private plist on disk (a stopped agent has no loaded one). */
async function definitionOnDisk(plistPath: string, label: string, home: string): Promise<PlannedDefinition | undefined> {
  let xml: string;
  try { xml = (await readOwnerPrivateLaunchdPlist(plistPath)).contents; } catch { return undefined; }
  const args = readLaunchdPlistArguments(xml);
  const parsed = args === undefined ? undefined : parseLaunchdManagedWorkerArguments(args, { label, home });
  const cwd = /<key>WorkingDirectory<\/key>\s*<string>([^<]*)<\/string>/u.exec(xml)?.[1]
    ?.replace(/&lt;/gu, "<").replace(/&gt;/gu, ">").replace(/&quot;/gu, '"').replace(/&apos;/gu, "'").replace(/&amp;/gu, "&");
  if (parsed === undefined || cwd === undefined || !cwd.startsWith("/")) return undefined;
  return { configPath: parsed.configPath, cwd, ...(parsed.envFile === undefined ? {} : { envFile: parsed.envFile }), environment: parsed.environment };
}

/** Lifecycle output without terminal styling (it goes to the private runner log and the journal detail). */
function plain(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;]*m/gu, "").replace(/\s+$/u, "");
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
