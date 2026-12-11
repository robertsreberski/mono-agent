import { activeFixtureAccountScope, isFixtureScopedServiceLabel } from "../../host/fixture-account-home.js";
import { accountHomeDirectory } from "../../host/account-home.js";
import { launchdWorkerInfo } from "../launchd/launchd-worker.js";
import type { ProbeLaunchdLauncher } from "../launchd/launcher-process.js";
import { decodeLaunchdWebWorker } from "../web/web-service-definition.js";
import { createHash } from "node:crypto";
import { parseBuildIdentity } from "@mono-agent/contracts";
import type { BuildIdentity } from "@mono-agent/contracts";
import { lstat, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";

import {
  deriveLaunchdLabel,
  INTERNAL_LAUNCHD_LOG_MAINTENANCE_COMMAND,
  launchdMaintenanceEntrypointPathForCli,
  parseLaunchdManagedWorkerDefinition,
  readLaunchdArguments,
  readLaunchdField,
  serviceTarget,
  WEB_LAUNCHD_LABEL,
  WEB_MAINTENANCE_LAUNCHD_LABEL,
} from "../launchd/launchd.js";
import type { LaunchctlResult } from "../launchd/launchd.js";
import { readManagedRuntimeUpdateCapabilities } from "../managed-runtime/managed-runtime-maintenance-entry.js";
import { readOwnerPrivateLaunchdPlist } from "../launchd/plist-files.js";
import { APPLY_MAX_ROSTER } from "./apply-plan.js";
import { runBoundedProcess } from "./bounded-process.js";
import type {
  UpdateInventory,
  UpdateRunningBuild,
  UpdateServiceDetail,
  UpdateServiceEntry,
  UpdateServiceOwnership,
} from "./types.js";
import { sanitizeUntrustedText } from "./untrusted-text.js";

/**
 * Read-only launchd roster for the update view.
 *
 * `owned` will later authorize restarting a service, so it is proven, never
 * inferred: the canonical controller CLI recorded in the agent's private
 * recovery helper plist must equal this install's CLI, and every LOADED
 * definition must agree with that plist — the loaded helper (controller CLI,
 * config, entry, launch proof) and the loaded worker (config, managed-runtime
 * entry, launch proof). Anything missing, stale, mismatched or unparseable is
 * `unknown`. Never matched by version, name or path prefix; the only
 * launchctl verb used is `print`.
 */

export interface UpdateInventoryDeps {
  readonly platform: NodeJS.Platform;
  readonly homeDir: string;
  readonly probeLauncher?: ProbeLaunchdLauncher;
  readonly uid: number;
  readonly launchctl: LaunchctlPrinter;
  readonly readPlist?: (path: string) => Promise<{ readonly contents: string }>;
  readonly listDirectory?: (path: string) => Promise<readonly string[]>;
  readonly canonicalPath?: (path: string) => Promise<string>;
  /**
   * The managed web service record's controller CLI and published runtime
   * CLI. A legacy record without them keeps the console's ownership unknown.
   */
  readonly webRecord?: () => Promise<WebRecordBinding | undefined>;
  /** Live trace-source manifests (local registry read; no network). */
  readonly traceSources?: () => Promise<readonly RunningSource[] | undefined>;
  /** Set inside the console process: its own PID and build identity. */
  readonly consoleProcess?: { readonly pid: number; readonly build: BuildIdentity | undefined };
  /** Shared launchctl/capability budget; probes past it become unknown. */
  readonly budgetMs?: number;
  readonly clock?: () => number;
  /** Cancels the inventory's current and subsequent launchctl probes. */
  readonly signal?: AbortSignal;
  /** CLI-only: verify each owned loaded helper's immutable runtime declaration. */
  readonly includeHelperCapabilities?: boolean;
  /**
   * Apply admission only: a listing failure, a truncated listing or any
   * service of unknown ownership throws `StrictInventoryRefusal` instead of
   * degrading, so a failed listing can never become an empty cohort.
   * Status and the console never set it.
   */
  readonly strict?: boolean;
  /**
   * Strict only: the labels loaded in this GUI domain (one bounded
   * `launchctl list`). A loaded mono-agent job without its definition on
   * disk is a refusal, so a deleted-but-loaded agent or helper can never be
   * missing from the cohort.
   */
  readonly listLoadedLabels?: () => Promise<readonly string[]>;
}

export type StrictInventoryRefusalCode = "listing-failed" | "listing-truncated" | "unknown-ownership" | "loaded-without-definition";

export class StrictInventoryRefusal extends Error {
  constructor(
    readonly code: StrictInventoryRefusalCode,
    message: string,
    /** Display names and reasons of the services whose ownership is unknown. */
    readonly services: readonly { readonly label: string; readonly reason: string }[] = [],
  ) {
    super(message);
    this.name = "StrictInventoryRefusal";
  }
}

export interface WebRecordBinding {
  readonly host?: string;
  readonly port?: number;
  readonly theme?: string;
  readonly name?: string;
  readonly controllerCli?: string;
  readonly runtimeCli?: string;
  readonly runtimeNode?: string;
}

/** Exact `buildWebLaunchdProgramArguments` shape of a loaded managed console. */
export interface ManagedWebArguments {
  readonly node: string;
  readonly cli: string;
  readonly host: string;
  readonly port: number;
  readonly theme: string;
  readonly name?: string;
}

/** The fields of a trace-source list item the binding needs. */
export interface RunningSource {
  readonly pid?: number;
  readonly configPath?: string;
  readonly health: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

const AGENT_LABEL = /^com\.mono-agent\.([a-z0-9](?:[a-z0-9-]*[a-z0-9])?)$/u;
const HELPER_LABEL = /^com\.mono-agent-maintenance\.([a-z0-9](?:[a-z0-9-]*[a-z0-9])?)$/u;
const MAX_PLISTS = 256;
const MAX_PRINT_BYTES = 256 * 1024;
const PRINT_TIMEOUT_MS = 10_000;
const INVENTORY_BUDGET_MS = 20_000;
const WEB_UNKNOWN_REASON = "unknown (restart the console once with this CLI to record it)";

interface HelperDefinition {
  readonly entryPath: string;
  readonly configPath: string;
  readonly controllerCliPath: string;
  readonly agentCwd: string;
  readonly launchProof: string;
}

type PrintState =
  | { readonly state: "loaded"; readonly output: string | undefined }
  | { readonly state: "not-loaded" }
  | { readonly state: "unreadable" };

export type LaunchctlPrinter = (
  args: readonly string[],
  options?: { readonly timeoutMs: number; readonly signal?: AbortSignal },
) => Promise<LaunchctlResult>;

/** Print-only, output-capped launchctl reader for the inventory. */
export function createLaunchctlPrinter(timeoutMs = PRINT_TIMEOUT_MS, ownerSignal?: AbortSignal): LaunchctlPrinter {
  return async (args, options) => {
    if (args.length !== 2 || args[0] !== "print" || !/^gui\/\d+\/[A-Za-z0-9.-]+$/u.test(args[1] ?? "")) {
      throw new Error("The update inventory may only run `launchctl print <service>`.");
    }
    const signal = options?.signal ?? ownerSignal;
    const printed = await runBoundedProcess("/bin/launchctl", args, {
      env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LC_ALL: "C" },
      timeoutMs: Math.min(timeoutMs, options?.timeoutMs ?? timeoutMs),
      ...(signal === undefined ? {} : { signal }),
      maxOutputBytes: MAX_PRINT_BYTES,
    });
    if (printed.timedOut) return { code: 124, stdout: "", stderr: "" };
    // A truncated definition is reported loaded-but-unreadable, never parsed.
    return { code: printed.code, stdout: printed.truncated ? "" : printed.stdout, stderr: "" };
  };
}

export async function collectUpdateInventory(installCliPath: string, input: UpdateInventoryDeps): Promise<UpdateInventory> {
  if (input.platform !== "darwin") return { platform: "unsupported", services: [], details: [] };
  const clock = input.clock ?? (() => performance.now());
  const deadline = clock() + (input.budgetMs ?? INVENTORY_BUDGET_MS);
  const deps: UpdateInventoryDeps = {
    ...input,
    launchctl: async (args) => {
      input.signal?.throwIfAborted();
      const remainingMs = deadline - clock();
      if (remainingMs <= 0) throw new Error("The inventory time budget is spent.");
      return await input.launchctl(args, {
        timeoutMs: remainingMs,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      });
    },
  };
  const listDirectory = deps.listDirectory ?? (async (path: string) => await readdir(path));
  const readPlist = deps.readPlist ?? readOwnerPrivateLaunchdPlist;
  const canonicalPath = deps.canonicalPath ?? realpath;
  const launchAgentsDir = join(deps.homeDir, "Library", "LaunchAgents");

  let names: readonly string[];
  try {
    names = await listDirectory(launchAgentsDir);
  } catch (error) {
    if (input.strict === true) {
      const code = (error as { code?: unknown }).code;
      // An absent LaunchAgents directory is a real, empty roster; anything else is unknown.
      if (code !== "ENOENT") throw new StrictInventoryRefusal("listing-failed", "The LaunchAgents directory could not be listed.");
    }
    names = [];
  }
  const allLabels = names
    .filter((name) => name.endsWith(".plist") && !name.startsWith("."))
    .map((name) => name.slice(0, -".plist".length));
  let labels: readonly string[];
  if (input.strict === true) {
    // Unrelated LaunchAgents never count toward the cap that refuses.
    labels = allLabels.filter(isManagedNamespaceLabel);
    // Every service derives from at least one listed label, so a roster within
    // this cap always fits the plan parser's limits (admission can persist it).
    if (labels.length > APPLY_MAX_ROSTER) {
      throw new StrictInventoryRefusal("listing-truncated", `The LaunchAgents directory lists more than ${String(APPLY_MAX_ROSTER)} mono-agent plists; the roster would be incomplete.`);
    }
    await reconcileLoadedLabels(input, labels);
  } else {
    labels = allLabels.slice(0, MAX_PLISTS);
  }
  const agents = new Set<string>();
  for (const label of labels) {
    const agent = AGENT_LABEL.exec(label)?.[1] ?? HELPER_LABEL.exec(label)?.[1];
    if (agent !== undefined) agents.add(agent);
  }
  let ownCli: string;
  try {
    ownCli = await canonicalPath(installCliPath);
  } catch {
    ownCli = installCliPath;
  }

  let sources: readonly RunningSource[] | undefined;
  try {
    sources = await deps.traceSources?.();
  } catch {
    sources = undefined;
  }
  const services: UpdateServiceEntry[] = [];
  const details: UpdateServiceDetail[] = [];
  const helperCandidates: { readonly index: number; readonly helper: HelperDefinition }[] = [];
  for (const suffix of [...agents].sort()) {
    const label = `com.mono-agent.${suffix}`;
    const helperLabel = `com.mono-agent-maintenance.${suffix}`;
    const id = serviceId(label);
    const main = await printState(deps, label);
    const assessed = await assessAgent({
      deps, readPlist, canonicalPath, ownCli, label, helperLabel, main,
      helperPath: join(launchAgentsDir, `${helperLabel}.plist`),
      hasMain: labels.includes(label),
      hasHelper: labels.includes(helperLabel),
    });
    services.push({
      id,
      kind: "agent",
      displayName: displayText(suffix.replace(/-[0-9a-f]{8}$/u, "")) || "agent",
      ownership: assessed.ownership,
      ownershipEvidence: assessed.ownership === "unknown" ? "none" : assessed.evidence,
      ownershipReason: assessed.reason,
      loaded: main.state === "unreadable" ? null : main.state === "loaded",
      runningBuild: agentRunningBuild(main, assessed.helper?.configPath, sources, await inventoryWorkerPid(deps, label, main)),
      needsRestart: false,
    });
    const helper = assessed.helper;
    const reportCapability = deps.includeHelperCapabilities === true && assessed.ownership === "owned";
    if (reportCapability && assessed.loadedHelper !== undefined) {
      helperCandidates.push({ index: details.length, helper: assessed.loadedHelper });
    }
    details.push({
      id,
      label,
      plistPath: join(launchAgentsDir, `${label}.plist`),
      ...(reportCapability ? { helperSourceGuard: null } : {}),
      ...(input.strict === true && assessed.helperLoaded !== undefined ? { helperLoaded: assessed.helperLoaded } : {}),
      ...(helper === undefined
        ? {}
        : { controllerCliPath: helper.controllerCliPath, configPath: helper.configPath, cwd: helper.agentCwd }),
    });
  }

  if (labels.includes(WEB_LAUNCHD_LABEL)) {
    const id = serviceId(WEB_LAUNCHD_LABEL);
    let record: WebRecordBinding | undefined;
    try {
      record = await deps.webRecord?.();
    } catch {
      record = undefined;
    }
    const state = await printState(deps, WEB_LAUNCHD_LABEL);
    const assessed = await assessWebConsole(record, state, ownCli, canonicalPath, deps.homeDir);
    services.push({
      id,
      kind: "web-console",
      displayName: "Web console",
      ownership: assessed.ownership,
      ownershipEvidence: assessed.ownership === "unknown" ? "none" : assessed.evidence,
      ownershipReason: assessed.reason,
      loaded: state.state === "unreadable" ? null : state.state === "loaded",
      runningBuild: consoleRunningBuild(state, deps.consoleProcess, await inventoryWorkerPid(deps, WEB_LAUNCHD_LABEL, state)),
      needsRestart: false,
    });
    details.push({
      id,
      label: WEB_LAUNCHD_LABEL,
      plistPath: join(launchAgentsDir, `${WEB_LAUNCHD_LABEL}.plist`),
      ...(record?.controllerCli === undefined ? {} : { controllerCliPath: record.controllerCli }),
    });
  }
  // CLI detail is lower priority than launchd ownership. Spend only the time
  // left after the normal roster, and never probe on console refreshes.
  if (helperCandidates.length > 0) {
    const remainingMs = deadline - clock();
    if (remainingMs > 0 && input.signal?.aborted !== true) {
      const budget = new AbortController();
      const timer = setTimeout(() => budget.abort(), Math.ceil(remainingMs));
      const signal = input.signal === undefined ? budget.signal : AbortSignal.any([budget.signal, input.signal]);
      try {
        for (const { index, helper } of helperCandidates) {
          if (signal.aborted || clock() >= deadline) break;
          const guard = await loadedHelperSourceGuard(helper, deps.homeDir, signal);
          if (signal.aborted || clock() >= deadline) break;
          details[index] = { ...details[index]!, helperSourceGuard: guard };
        }
      } finally {
        clearTimeout(timer);
      }
    }
  }
  if (input.strict === true) {
    const unknown = services.flatMap((service, index) => service.ownership === "unknown"
      ? [{ label: details[index]?.label ?? service.id, reason: service.ownershipReason }]
      : []);
    if (unknown.length > 0) {
      throw new StrictInventoryRefusal("unknown-ownership", "Some mono-agent services have unknown ownership.", unknown);
    }
  }
  return { platform: "launchd", services, details };
}

/**
 * Ownership of ONE agent or the console, by exactly the rules of the roster
 * above (helper record / service record, loaded definitions agreeing with
 * it, canonical controller CLI). The update cutover re-proves each service
 * with it under that service's lifecycle lock, after the build: another
 * install may have restarted (taken over) the service meanwhile.
 */
export async function assessServiceOwnership(
  installCliPath: string,
  input: Pick<UpdateInventoryDeps, "homeDir" | "uid" | "launchctl" | "readPlist" | "canonicalPath" | "webRecord" | "probeLauncher">,
  label: string,
): Promise<{ readonly ownership: UpdateServiceOwnership; readonly reason: string }> {
  const readPlist = input.readPlist ?? readOwnerPrivateLaunchdPlist;
  const canonicalPath = input.canonicalPath ?? realpath;
  const launchAgentsDir = join(input.homeDir, "Library", "LaunchAgents");
  let ownCli: string;
  try {
    ownCli = await canonicalPath(installCliPath);
  } catch {
    ownCli = installCliPath;
  }
  const deps: UpdateInventoryDeps = { ...input, platform: "darwin" };
  if (label === WEB_LAUNCHD_LABEL) {
    let record: WebRecordBinding | undefined;
    try {
      record = await input.webRecord?.();
    } catch {
      record = undefined;
    }
    const assessed = await assessWebConsole(record, await printState(deps, label), ownCli, canonicalPath, input.homeDir);
    return { ownership: assessed.ownership, reason: assessed.reason };
  }
  const suffix = AGENT_LABEL.exec(label)?.[1];
  if (suffix === undefined) return { ownership: "unknown", reason: "not a managed agent label" };
  const helperLabel = `com.mono-agent-maintenance.${suffix}`;
  // Existence as the roster's directory listing sees it: a plist that is present
  // but unreadable or unsafe is "present", and its read below makes it unknown.
  const present = async (name: string): Promise<boolean> => {
    try {
      await lstat(join(launchAgentsDir, `${name}.plist`));
      return true;
    } catch (error) {
      if ((error as { code?: unknown }).code === "ENOENT") return false;
      throw error;
    }
  };
  const assessed = await assessAgent({
    deps, readPlist, canonicalPath, ownCli, label, helperLabel,
    main: await printState(deps, label),
    helperPath: join(launchAgentsDir, `${helperLabel}.plist`),
    hasMain: await present(label),
    hasHelper: await present(helperLabel),
  });
  return { ownership: assessed.ownership, reason: assessed.reason };
}

/**
 * What the on-disk and loaded definitions say about who controls ONE label,
 * keeping "nothing is there" apart from "it could not be read":
 * `owned`/`managed-elsewhere` are the exact proofs of `assessServiceOwnership`;
 * `recorded-unverified` names the controller a definition records although
 * the full proof failed (e.g. launchd could not be read); `unclaimed` means
 * readable definitions that are not loaded record no controller; `absent`
 * means no definition on disk and nothing loaded; `unverifiable` means the
 * evidence itself could not be read, the loaded definitions contradict (or
 * cannot be read against) the record on disk, or the service is loaded with
 * nothing recording its controller. Used only by the managed-clone lifecycle
 * guard; the update inventory's ownership classification does not use it.
 */
export type ServiceControlEvidence =
  | { readonly kind: "owned" | "managed-elsewhere" | "unclaimed" | "unverifiable"; readonly reason: string }
  | { readonly kind: "recorded-unverified"; readonly controllerCli: string; readonly reason: string }
  | { readonly kind: "absent"; readonly reason: string };

export type WebRecordRead =
  | { readonly kind: "absent" }
  | { readonly kind: "invalid" }
  | { readonly kind: "valid"; readonly binding: WebRecordBinding };

export async function assessServiceControlEvidence(
  installCliPath: string,
  input: Pick<UpdateInventoryDeps, "homeDir" | "uid" | "launchctl" | "readPlist" | "canonicalPath" | "probeLauncher">
    & { readonly webRecordRead: () => Promise<WebRecordRead> },
  label: string,
): Promise<ServiceControlEvidence> {
  const readPlist = input.readPlist ?? readOwnerPrivateLaunchdPlist;
  const canonicalPath = input.canonicalPath ?? realpath;
  const launchAgentsDir = join(input.homeDir, "Library", "LaunchAgents");
  let ownCli: string;
  try {
    ownCli = await canonicalPath(installCliPath);
  } catch {
    ownCli = installCliPath;
  }
  const deps: UpdateInventoryDeps = { ...input, platform: "darwin" };
  // ENOENT is absence; any other lstat failure propagates (the caller fails closed).
  const present = async (name: string): Promise<boolean> => {
    try {
      await lstat(join(launchAgentsDir, `${name}.plist`));
      return true;
    } catch (error) {
      if ((error as { code?: unknown }).code === "ENOENT") return false;
      throw error;
    }
  };
  if (label === WEB_LAUNCHD_LABEL) {
    const record = await input.webRecordRead();
    if (record.kind === "invalid") return { kind: "unverifiable", reason: "the console's service record is unreadable" };
    const state = await printState(deps, label);
    if (record.kind === "valid" && record.binding.controllerCli !== undefined) {
      const assessed = await assessWebConsole(record.binding, state, ownCli, canonicalPath, input.homeDir);
      if (assessed.ownership !== "unknown") return { kind: assessed.ownership, reason: assessed.reason };
      // A record the loaded definition contradicts proves nothing about who runs it.
      if (assessed.contradicted === true) return { kind: "unverifiable", reason: assessed.reason };
      return { kind: "recorded-unverified", controllerCli: record.binding.controllerCli, reason: assessed.reason };
    }
    if (state.state === "unreadable") return { kind: "unverifiable", reason: "launchd state could not be read" };
    // Running, but nothing records who controls it: not the same as nothing being there.
    if (state.state === "loaded") return { kind: "unverifiable", reason: "the console is loaded but nothing records its controller CLI" };
    if (record.kind === "absent" && !await present(label)) {
      return { kind: "absent", reason: "no console definition or record exists and nothing is loaded" };
    }
    return { kind: "unclaimed", reason: "the console's definitions record no controller CLI" };
  }
  const suffix = AGENT_LABEL.exec(label)?.[1];
  if (suffix === undefined) return { kind: "unverifiable", reason: "not a managed agent label" };
  const helperLabel = `com.mono-agent-maintenance.${suffix}`;
  const hasMain = await present(label);
  const hasHelper = await present(helperLabel);
  const main = await printState(deps, label);
  const assessed = await assessAgent({
    deps, readPlist, canonicalPath, ownCli, label, helperLabel, main,
    helperPath: join(launchAgentsDir, `${helperLabel}.plist`), hasMain, hasHelper,
  });
  if (assessed.ownership !== "unknown") return { kind: assessed.ownership, reason: assessed.reason };
  // A record on disk the loaded definitions contradict proves nothing about who runs the service.
  if (assessed.contradicted === true) return { kind: "unverifiable", reason: assessed.reason };
  if (assessed.helper !== undefined) {
    // The proof may have stopped before probing launchd (e.g. the agent plist
    // is missing): a loaded helper that is unreadable or differs from the
    // plist on disk still contradicts it, so the disk record proves nothing.
    const helperState = await printState(deps, helperLabel);
    if (helperState.state === "loaded") {
      const loaded = helperState.output === undefined ? undefined : parseLoadedHelper(helperState.output);
      if (loaded === undefined || !sameHelper(loaded, assessed.helper)) {
        return { kind: "unverifiable", reason: "the loaded recovery helper differs from its plist on disk or could not be read" };
      }
    }
    return { kind: "recorded-unverified", controllerCli: assessed.helper.controllerCliPath, reason: assessed.reason };
  }
  if (hasHelper) return { kind: "unverifiable", reason: assessed.reason };
  const helperState = await printState(deps, helperLabel);
  if (main.state === "unreadable" || helperState.state === "unreadable") return { kind: "unverifiable", reason: "launchd state could not be read" };
  if (helperState.state === "loaded") {
    // A loaded helper without its plist still records its controller.
    const loaded = helperState.output === undefined ? undefined : parseLoadedHelper(helperState.output);
    return loaded === undefined
      ? { kind: "unverifiable", reason: "a loaded recovery helper without a plist could not be read" }
      : { kind: "recorded-unverified", controllerCli: loaded.controllerCliPath, reason: "a recovery helper is loaded without its plist" };
  }
  // Running, but nothing records who controls it: not the same as nothing being there.
  if (main.state === "loaded") return { kind: "unverifiable", reason: "the agent is loaded but nothing records its controller CLI" };
  if (!hasMain) return { kind: "absent", reason: "no agent definition exists and nothing is loaded" };
  return { kind: "unclaimed", reason: assessed.reason };
}

function isManagedNamespaceLabel(label: string): boolean {
  return AGENT_LABEL.test(label) || HELPER_LABEL.test(label)
    || label === WEB_LAUNCHD_LABEL || label === WEB_MAINTENANCE_LAUNCHD_LABEL;
}

/** Strict: every loaded job in the managed namespaces must have its definition in the listing. */
async function reconcileLoadedLabels(input: UpdateInventoryDeps, onDisk: readonly string[]): Promise<void> {
  let loaded: readonly string[];
  try {
    loaded = await (input.listLoadedLabels ?? listLoadedLaunchdLabels)();
  } catch {
    throw new StrictInventoryRefusal("listing-failed", "The loaded launchd jobs could not be listed.");
  }
  const present = new Set(onDisk);
  // Under the internal fixture account home only fixture-scoped labels belong
  // to this roster; the owner's real jobs are outside it by construction.
  const scope = activeFixtureAccountScope();
  const inRoster = (label: string): boolean => isManagedNamespaceLabel(label) && (scope === undefined || isFixtureScopedServiceLabel(label, scope));
  const orphans = [...new Set(loaded.filter((label) => inRoster(label) && !present.has(label)))].sort();
  if (orphans.length > 0) {
    throw new StrictInventoryRefusal("loaded-without-definition",
      "Some mono-agent jobs are loaded in launchd but their LaunchAgent plist is missing; stop them (or restore their plists) first.",
      orphans.map((label) => ({ label, reason: "loaded without a LaunchAgent plist" })));
  }
}

/** One bounded, read-only `launchctl list` of this GUI domain's labels. */
async function listLoadedLaunchdLabels(): Promise<readonly string[]> {
  const listed = await runBoundedProcess("/bin/launchctl", ["list"], {
    env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LC_ALL: "C" }, timeoutMs: PRINT_TIMEOUT_MS, maxOutputBytes: 4 * 1024 * 1024,
  });
  if (listed.code !== 0 || listed.timedOut || listed.truncated) throw new Error("launchctl list failed");
  const lines = listed.stdout.split("\n");
  if (!/^PID\tStatus\tLabel$/u.test(lines[0] ?? "")) throw new Error("unexpected launchctl list header");
  return lines.slice(1).flatMap((line) => {
    const label = line.split("\t")[2];
    return label === undefined || label.length === 0 ? [] : [label];
  });
}

interface AgentAssessment {
  readonly ownership: UpdateServiceOwnership;
  readonly evidence: "loaded" | "on-disk";
  readonly reason: string;
  readonly helper?: HelperDefinition;
  readonly loadedHelper?: HelperDefinition;
  readonly helperLoaded?: boolean;
  /** The loaded definitions contradict the record on disk, or could not be read while loaded. */
  readonly contradicted?: true;
}

async function loadedHelperSourceGuard(helper: HelperDefinition, homeDir: string, signal: AbortSignal): Promise<boolean | null> {
  if (signal.aborted) return null;
  let onAbort!: () => void;
  const stopped = new Promise<null>((resolve) => {
    onAbort = () => resolve(null);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    // Stop waiting at the shared deadline even if an already-issued filesystem
    // operation is slow. The verifier closes file handles and stops before
    // issuing its next read when that operation returns.
    return await Promise.race([stopped, readManagedRuntimeUpdateCapabilities({
      currentEntrypointPath: helper.entryPath, launchProof: helper.launchProof, homeDir, signal,
    }).then((capabilities) => capabilities.includes("source-guard-1"))]);
  } catch {
    return null;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

async function assessAgent(input: {
  readonly deps: UpdateInventoryDeps;
  readonly readPlist: (path: string) => Promise<{ readonly contents: string }>;
  readonly canonicalPath: (path: string) => Promise<string>;
  readonly ownCli: string;
  readonly label: string;
  readonly helperLabel: string;
  readonly helperPath: string;
  readonly hasMain: boolean;
  readonly hasHelper: boolean;
  readonly main: PrintState;
}): Promise<AgentAssessment> {
  const unknown = (reason: string, helper?: HelperDefinition, contradicted = false): AgentAssessment =>
    ({ ownership: "unknown", evidence: "on-disk", reason, ...(helper === undefined ? {} : { helper }), ...(contradicted ? { contradicted: true as const } : {}) });
  if (!input.hasHelper) return unknown("no recovery helper records this agent's controller CLI");
  const helper = await readHelper(input.readPlist, input.helperPath, input.helperLabel);
  if (helper === undefined) return unknown("the recovery helper plist is unreadable or malformed");
  if (deriveLaunchdLabel(helper.configPath) !== input.label) return unknown("the recovery helper does not belong to this agent");
  if (!input.hasMain) return unknown("the agent LaunchAgent plist is missing", helper);

  const helperState = await printState(input.deps, input.helperLabel);
  if (input.main.state === "unreadable" || helperState.state === "unreadable") {
    return unknown("launchd state could not be read", helper);
  }
  let loadedHelper: HelperDefinition | undefined;
  if (helperState.state === "loaded") {
    loadedHelper = helperState.output === undefined ? undefined : parseLoadedHelper(helperState.output);
    if (loadedHelper === undefined) return unknown("the loaded recovery helper definition could not be read", helper, true);
    if (!sameHelper(loadedHelper, helper)) {
      // A loaded helper whose controller CLI is gone (a removed checkout or install) is an orphan: say so.
      return unknown(await controllerMissing(loadedHelper.controllerCliPath, input.canonicalPath)
        ? `${ORPHANED_CONTROLLER}; the loaded recovery helper differs from its plist on disk`
        : "the loaded recovery helper differs from its plist on disk (another install may control it); restart the agent once to reconcile", helper, true);
    }
  }
  if (input.main.state === "loaded") {
    const definition = input.main.output === undefined ? undefined : parseLaunchdManagedWorkerDefinition(input.main.output, { home: input.deps.homeDir, label: input.label });
    if (definition === undefined) return unknown("the loaded agent definition could not be read", helper, true);
    let entryPath: string | undefined;
    try {
      entryPath = launchdMaintenanceEntrypointPathForCli(definition.cliPath);
    } catch {
      entryPath = undefined;
    }
    if (definition.configPath !== helper.configPath || entryPath !== helper.entryPath
      || definition.expectedManagedRuntimeLaunch !== helper.launchProof) {
      return unknown("the loaded agent definition differs from its recovery helper; restart the agent once to reconcile", helper, true);
    }
  }
  // "loaded" evidence needs BOTH loaded definitions to agree with the record.
  const live = input.main.state === "loaded" && helperState.state === "loaded";
  const classified = await classifyController(helper.controllerCliPath, input.ownCli, input.canonicalPath);
  if (classified.ownership === "unknown") return unknown(classified.reason, helper);
  const diskOnly = input.main.state === "loaded"
    ? "recorded on disk; the recovery helper is not loaded"
    : helperState.state === "loaded" ? "recorded on disk; the agent is not loaded" : "recorded on disk; not loaded";
  return {
    ownership: classified.ownership,
    evidence: live ? "loaded" : "on-disk",
    reason: live ? `${classified.reason} (verified against the loaded definitions)` : `${classified.reason} (${diskOnly})`,
    helper,
    ...(loadedHelper === undefined ? {} : { loadedHelper }),
    helperLoaded: helperState.state === "loaded",
  };
}

function sameHelper(left: HelperDefinition, right: HelperDefinition): boolean {
  return left.controllerCliPath === right.controllerCliPath && left.configPath === right.configPath
    && left.entryPath === right.entryPath && left.launchProof === right.launchProof && left.agentCwd === right.agentCwd;
}

/**
 * The console is owned when its record names this install's CLI and every
 * loaded definition runs exactly the runtime CLI that record published.
 */
async function assessWebConsole(
  record: WebRecordBinding | undefined,
  state: PrintState,
  ownCli: string,
  canonicalPath: (path: string) => Promise<string>,
  home: string,
): Promise<AgentAssessment> {
  const unknown = (reason: string, contradicted = false): AgentAssessment =>
    ({ ownership: "unknown", evidence: "on-disk", reason, ...(contradicted ? { contradicted: true as const } : {}) });
  if (record?.controllerCli === undefined || record.runtimeCli === undefined || record.runtimeNode === undefined) {
    return unknown(WEB_UNKNOWN_REASON);
  }
  if (state.state === "unreadable") return unknown("launchd state could not be read");
  if (state.state === "loaded") {
    const loaded = state.output === undefined ? undefined : parseLoadedManagedWeb(state.output, home);
    if (loaded === undefined) return unknown("the loaded console definition could not be read", true);
    if (!webDefinitionMatchesRecord(loaded, record)) {
      return unknown("the loaded console differs from its service record; restart the console once to reconcile", true);
    }
  }
  const classified = await classifyController(record.controllerCli, ownCli, canonicalPath);
  if (classified.ownership === "unknown") return unknown(classified.reason);
  const live = state.state === "loaded";
  return {
    ownership: classified.ownership,
    evidence: live ? "loaded" : "on-disk",
    reason: live ? `${classified.reason} (verified against the loaded definition)` : `${classified.reason} (recorded on disk; not loaded)`,
  };
}

const WEB_OPTIONS = new Set(["--host", "--port", "--theme", "--name"]);
const ENVIRONMENT_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/u;

/**
 * Strict parse of `buildWebLaunchdProgramArguments`: `/usr/bin/env -i`,
 * environment assignments, the node executable, the runtime CLI, `web run`
 * and only the known options, each at most once. Anything else is undefined.
 */
export function parseManagedWebArguments(args: readonly string[]): ManagedWebArguments | undefined {
  if (args[0] !== "/usr/bin/env" || args[1] !== "-i") return undefined;
  if (args.some((argument) => argument.length === 0 || /[\u0000-\u001f\u007f]/u.test(argument))) return undefined;
  let index = 2;
  while (index < args.length && ENVIRONMENT_ASSIGNMENT.test(args[index]!)) index += 1;
  const node = args[index];
  const cli = args[index + 1];
  if (node === undefined || cli === undefined || !isAbsolute(node) || !isAbsolute(cli)) return undefined;
  if (args[index + 2] !== "web" || args[index + 3] !== "run") return undefined;
  const options = new Map<string, string>();
  for (let flag = index + 4; flag < args.length; flag += 2) {
    const name = args[flag]!;
    const value = args[flag + 1];
    if (!WEB_OPTIONS.has(name) || value === undefined || value.startsWith("--") || options.has(name)) return undefined;
    options.set(name, value);
  }
  const host = options.get("--host");
  const port = options.get("--port");
  const theme = options.get("--theme");
  if (host === undefined || port === undefined || theme === undefined || !/^[1-9][0-9]{0,4}$/u.test(port) || Number(port) > 65_535) {
    return undefined;
  }
  const name = options.get("--name");
  return { node, cli, host, port: Number(port), theme, ...(name === undefined ? {} : { name }) };
}

/** The loaded managed console definition, when `launchctl print` shows exactly that grammar. */
export function parseLoadedManagedWeb(output: string, home = accountHomeDirectory()): ManagedWebArguments | undefined {
  const args = readLaunchdArguments(output);
  if (args === undefined || readLaunchdField(output, "program") !== args[0]) return undefined;
  if (args[0] === "/usr/bin/env") return parseManagedWebArguments(args);
  const worker = decodeLaunchdWebWorker(args, home);
  return worker === undefined ? undefined : { node: worker.nodePath, cli: worker.cliPath, ...worker.definition };
}

/**
 * The console adapter's own install derivation: the loaded managed console is
 * this very process (PID), its definition has the exact managed grammar and
 * matches the record, and this process runs that node and runtime CLI.
 */
export async function servingConsoleMatchesRecord(input: {
  readonly launchctl: LaunchctlPrinter;
  readonly uid: number;
  readonly homeDir?: string;
  readonly probeLauncher?: ProbeLaunchdLauncher;
  readonly record: WebRecordBinding;
  readonly self: { readonly pid: number; readonly node: string; readonly cli: string | undefined };
  readonly canonicalPath?: (path: string) => Promise<string>;
}): Promise<"match" | "mismatch" | "unavailable"> {
  const canonicalPath = input.canonicalPath ?? realpath;
  const state = await printState(input, WEB_LAUNCHD_LABEL);
  // launchd could not be read (or not yet): transient, retried by the caller.
  if (state.state !== "loaded" || state.output === undefined) return "unavailable";
  const homeDir = input.homeDir ?? accountHomeDirectory();
  const loaded = parseLoadedManagedWeb(state.output, homeDir);
  const pid = await inventoryWorkerPid({ ...input, homeDir }, WEB_LAUNCHD_LABEL, state);
  if (pid === undefined) return "unavailable";
  if (pid !== input.self.pid) return "mismatch";
  if (loaded === undefined || !webDefinitionMatchesRecord(loaded, input.record) || input.self.cli === undefined) return "mismatch";
  let paths: string[];
  try {
    paths = await Promise.all([
      canonicalPath(loaded.node), canonicalPath(loaded.cli), canonicalPath(input.self.node), canonicalPath(input.self.cli),
    ]);
  } catch {
    return "unavailable";
  }
  return paths[0] === paths[2] && paths[1] === paths[3] ? "match" : "mismatch";
}

/** The loaded executable, runtime CLI and options are exactly what the record published. */
export function webDefinitionMatchesRecord(loaded: ManagedWebArguments, record: WebRecordBinding): boolean {
  return record.runtimeNode !== undefined && record.runtimeCli !== undefined
    && loaded.node === record.runtimeNode && loaded.cli === record.runtimeCli
    && loaded.host === record.host && loaded.port === record.port
    && (record.theme === undefined || loaded.theme === record.theme)
    && loaded.name === record.name;
}

async function inventoryWorkerPid(
  deps: Pick<UpdateInventoryDeps, "launchctl" | "uid" | "homeDir" | "probeLauncher">,
  label: string, state: PrintState,
): Promise<number | undefined> {
  if (state.state !== "loaded" || state.output === undefined) return undefined;
  try {
    return (await launchdWorkerInfo(deps.launchctl, label, deps.uid, { home: deps.homeDir,
      ...(deps.probeLauncher === undefined ? {} : { probe: deps.probeLauncher }),
    }, { code: 0, stdout: state.output, stderr: "" })).workerPid;
  } catch {
    return undefined;
  }
}

function agentRunningBuild(main: PrintState, configPath: string | undefined, sources: readonly RunningSource[] | undefined, pid: number | undefined): UpdateRunningBuild {
  if (main.state !== "loaded") return { state: "unknown", reason: main.state === "not-loaded" ? "not_running" : "build_identity_unavailable" };
  if (pid === undefined) return { state: "unknown", reason: noLaunchdPid(main) ? "not_running" : "build_identity_unavailable" };
  if (sources === undefined || configPath === undefined) return { state: "unknown", reason: "build_identity_unavailable" };
  // Bound to the live launchd PID and the same config: a stale manifest, a
  // reused PID from another agent or a stopped generation never matches.
  const matches = sources.filter((source) => source.health === "running" && source.pid === pid
    && source.configPath !== undefined && resolve(source.configPath) === resolve(configPath));
  if (matches.length === 0) return { state: "unknown", reason: "no_live_source" };
  if (matches.length > 1) return { state: "unknown", reason: "ambiguous_source" };
  return knownBuild(parseBuildIdentity(matches[0]!.metadata?.build));
}

function consoleRunningBuild(state: PrintState, own: UpdateInventoryDeps["consoleProcess"], workerPid: number | undefined): UpdateRunningBuild {
  if (state.state === "not-loaded" || noLaunchdPid(state)) return { state: "unknown", reason: "not_running" };
  if (state.state !== "loaded" || own === undefined || state.output === undefined) return { state: "unknown", reason: "build_identity_unavailable" };
  // Only this console process can vouch for its build, and only when it is the loaded one.
  return workerPid === own.pid ? knownBuild(own.build) : { state: "unknown", reason: "build_identity_unavailable" };
}

function noLaunchdPid(state: PrintState): boolean {
  return state.state === "loaded" && state.output !== undefined && !/^\tpid = /mu.test(state.output);
}

function knownBuild(build: BuildIdentity | undefined): UpdateRunningBuild {
  if (build === undefined) return { state: "unknown", reason: "build_identity_unavailable" };
  return {
    state: "known",
    version: build.version,
    ...(build.commit === undefined ? {} : { commit: build.commit }),
    ...(build.sourceState === undefined ? {} : { sourceState: build.sourceState }),
    matchesInstall: null,
    matchesTarget: null,
  };
}

/** Stable, path-free id for HTTP consumers. */
export function serviceId(label: string): string {
  return `svc_${createHash("sha256").update(`mono-agent.update-service.v1\0${label}`).digest("hex").slice(0, 16)}`;
}

function displayText(value: string): string {
  return sanitizeUntrustedText(value, { maxBytes: 80, multiline: false }).text;
}

/** Fixed ownership reason of a service whose recorded controller CLI no longer exists. */
export const ORPHANED_CONTROLLER = "orphaned controller: the controller CLI it records no longer exists (its install or checkout was removed)";

async function controllerMissing(controllerCliPath: string, canonicalPath: (path: string) => Promise<string>): Promise<boolean> {
  if (!isAbsolute(controllerCliPath)) return false;
  try {
    await canonicalPath(controllerCliPath);
    return false;
  } catch (error) {
    return (error as { code?: unknown }).code === "ENOENT";
  }
}

async function classifyController(
  controllerCliPath: string,
  ownCli: string,
  canonicalPath: (path: string) => Promise<string>,
): Promise<{ readonly ownership: UpdateServiceOwnership; readonly reason: string }> {
  if (!isAbsolute(controllerCliPath)) return { ownership: "unknown", reason: "the recorded controller CLI is not absolute" };
  let canonical: string;
  try {
    canonical = await canonicalPath(controllerCliPath);
  } catch {
    return { ownership: "unknown", reason: ORPHANED_CONTROLLER };
  }
  return canonical === ownCli
    ? { ownership: "owned", reason: "controlled by this install's CLI" }
    : { ownership: "managed-elsewhere", reason: "controlled by a different mono-agent install" };
}

async function printState(deps: Pick<UpdateInventoryDeps, "launchctl" | "uid">, label: string): Promise<PrintState> {
  try {
    const printed = await deps.launchctl(["print", serviceTarget(label, deps.uid)]);
    if (printed.code === 0) {
      return { state: "loaded", output: Buffer.byteLength(printed.stdout, "utf8") > MAX_PRINT_BYTES ? undefined : printed.stdout };
    }
    // launchctl exits 113 for a service that is not bootstrapped.
    return printed.code === 113 ? { state: "not-loaded" } : { state: "unreadable" };
  } catch {
    return { state: "unreadable" };
  }
}

async function readHelper(
  readPlist: (path: string) => Promise<{ readonly contents: string }>,
  path: string,
  label: string,
): Promise<HelperDefinition | undefined> {
  let contents: string;
  try {
    contents = (await readPlist(path)).contents;
  } catch {
    return undefined;
  }
  const plistLabel = /<key>Label<\/key>\s*<string>([^<]*)<\/string>/u.exec(contents)?.[1];
  if (plistLabel === undefined || unescapeXml(plistLabel) !== label) return undefined;
  const block = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/u.exec(contents)?.[1];
  if (block === undefined) return undefined;
  const items = block.trim().length === 0 ? [] : block.trim().split(/\s*\n\s*/u);
  const args: string[] = [];
  for (const item of items) {
    const value = /^<string>([^<]*)<\/string>$/u.exec(item)?.[1];
    if (value === undefined) return undefined;
    args.push(unescapeXml(value));
  }
  return parseHelperArguments(args);
}

/** Parse the cached helper definition from `launchctl print` (same producer shape). */
function parseLoadedHelper(output: string): HelperDefinition | undefined {
  const args = loadedArguments(output);
  return args === undefined ? undefined : parseHelperArguments(args);
}

/** The single `arguments` block of a `launchctl print` whose program is /usr/bin/env. */
function loadedArguments(output: string): string[] | undefined {
  const lines = output.split("\n");
  const programs = lines.filter((line) => line.startsWith("\tprogram = "));
  if (programs.length !== 1 || programs[0] !== "\tprogram = /usr/bin/env") return undefined;
  const starts = lines.map((line, index) => line === "\targuments = {" ? index : -1).filter((index) => index >= 0);
  if (starts.length !== 1) return undefined;
  const end = lines.indexOf("\t}", starts[0]! + 1);
  if (end <= starts[0]! + 1) return undefined;
  const args: string[] = [];
  for (const line of lines.slice(starts[0]! + 1, end)) {
    if (!line.startsWith("\t\t") || line.length === 2) return undefined;
    args.push(line.slice(2));
  }
  return args;
}

/** Strict parse of buildLaunchdMaintenanceProgramArguments output. */
function parseHelperArguments(args: readonly string[]): HelperDefinition | undefined {
  if (args[0] !== "/usr/bin/env" || args[1] !== "-i") return undefined;
  if (args.some((argument) => argument.length === 0 || /[\u0000-\u001f\u007f]/u.test(argument))) return undefined;
  const command = args.indexOf(INTERNAL_LAUNCHD_LOG_MAINTENANCE_COMMAND);
  if (command < 4 || args.indexOf(INTERNAL_LAUNCHD_LOG_MAINTENANCE_COMMAND, command + 1) >= 0) return undefined;
  const entryPath = args[command - 1]!;
  const flags = ["--config", "--controller-cli", "--agent-cwd", "--agent-path", "--expected-managed-runtime-launch"];
  const values: string[] = [];
  let index = command + 1;
  for (const flag of flags) {
    if (args[index] !== flag || args[index + 1] === undefined) return undefined;
    values.push(args[index + 1]!);
    index += 2;
  }
  if (args[index] === "--env-file") index += 2;
  if (index !== args.length) return undefined;
  const [configPath, controllerCliPath, agentCwd, , launchProof] = values as [string, string, string, string, string];
  if (![entryPath, configPath, controllerCliPath, agentCwd].every((path) => isAbsolute(path))
    || !/^[A-Za-z0-9_-]+$/u.test(launchProof)) {
    return undefined;
  }
  return { entryPath, configPath, controllerCliPath, agentCwd, launchProof };
}

function unescapeXml(value: string): string {
  return value
    .replace(/&lt;/gu, "<")
    .replace(/&gt;/gu, ">")
    .replace(/&quot;/gu, "\"")
    .replace(/&apos;/gu, "'")
    .replace(/&amp;/gu, "&");
}
