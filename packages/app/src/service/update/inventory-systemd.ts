import { readdir, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

import { parseBuildIdentity } from "@mono-agent/contracts";
import type { BuildIdentity } from "@mono-agent/contracts";

import type { SystemdDefinition } from "../systemd/systemd.js";
import { runBoundedProcess } from "./bounded-process.js";
import {
  classifyController, displayText, knownBuild, serviceId, StrictInventoryRefusal,
} from "./inventory-common.js";
import type { RunningSource } from "./inventory-common.js";
import type { UpdateInventory, UpdateRunningBuild, UpdateServiceDetail, UpdateServiceEntry, UpdateServiceOwnership } from "./types.js";

/**
 * Read-only systemd user-service roster for the update view (Linux).
 *
 * `owned` is proven, never inferred, by the same rule as the launchd roster:
 * the controller CLI a unit records must canonicalize to this install's CLI.
 * On Linux a unit runs its controller's own CLI straight from that install
 * (dev, unmanaged runtime), so the record is the unit's base64 ownership
 * marker and the CLI is the one its worker argv runs. Every piece of
 * evidence must agree: the file is safe and carries the marker, its name is
 * the marker identity's unit name, its `ExecStart=` line is exactly what the
 * lifecycle renders from the marker, and a loaded unit is that very file
 * (`FragmentPath`), needs no daemon reload, and runs exactly that argv.
 * Anything missing, edited, foreign or unreadable is `unknown`. The only
 * systemctl verbs used are `show` and `list-units`.
 */

export type SystemctlReader = (
  args: readonly string[],
  options?: { readonly timeoutMs: number; readonly signal?: AbortSignal },
) => Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }>;

export interface SystemdInventoryDeps {
  readonly homeDir: string;
  /** XDG config root holding `systemd/user` (default: `$homeDir/.config`). */
  readonly configDir?: string;
  readonly systemctl: SystemctlReader;
  readonly listDirectory?: (path: string) => Promise<readonly string[]>;
  readonly canonicalPath?: (path: string) => Promise<string>;
  readonly traceSources?: () => Promise<readonly RunningSource[] | undefined>;
  readonly consoleProcess?: { readonly pid: number; readonly build: BuildIdentity | undefined };
  readonly budgetMs?: number;
  readonly clock?: () => number;
  readonly signal?: AbortSignal;
  /** Apply admission only (see the launchd roster): incomplete evidence throws `StrictInventoryRefusal`. */
  readonly strict?: boolean;
  readonly maxRoster?: number;
}

export const SYSTEMD_SHOW_PROPERTIES = "LoadState,ActiveState,SubState,MainPID,FragmentPath,DropInPaths,NeedDaemonReload,ExecStart";
export const SYSTEMD_LIST_ARGS = ["--user", "list-units", "--all", "--plain", "--no-legend", "--no-pager", "mono-agent-*.service"] as const;
const AGENT_UNIT = /^mono-agent-[0-9a-f]{24}\.service$/u;
// Literal, not derived: the systemd owners load only when Linux code runs (service-platform isolation);
// a test pins both to `systemdUnitName(SYSTEMD_WEB_IDENTITY)`.
export const SYSTEMD_WEB_IDENTITY = "web";
const WEB_UNIT = "mono-agent-web.service";
const MAX_UNITS = 256;
const MAX_SHOW_BYTES = 256 * 1024;
const SHOW_TIMEOUT_MS = 10_000;
const INVENTORY_BUDGET_MS = 20_000;
const RUNNING_STATES = new Set(["active", "activating", "reloading"]);
const VENDOR_TYPE_DROP_IN = /^(?:\/usr)?\/lib\/systemd\/user\/service\.d\/[A-Za-z0-9._-]+\.conf$/u;

/** Fixed text: why Apply is refused on systemd hosts, and what the owner does instead. */
export const SYSTEMD_APPLY_UNSUPPORTED_MESSAGE = "Applying updates is not supported on Linux systemd hosts yet: "
  + "these services run straight from this install's build output, so an in-place build would change code under running workers, "
  + "and the updater cannot yet run, journal and verify the restarts through systemd.";
export const SYSTEMD_APPLY_UNSUPPORTED_REMEDY = "Update on the host instead: pull and build a source checkout (git pull, pnpm install, pnpm run build) "
  + "or update an npm install with npm, then run mono-agent restart in each agent's folder and mono-agent web restart.";

/** Show/list-only, output-capped systemctl reader for the update inventory. */
export function createSystemctlReader(
  env: Readonly<Record<string, string | undefined>> = process.env,
  uid: number = typeof process.getuid === "function" ? process.getuid() : -1,
  ownerSignal?: AbortSignal,
): SystemctlReader {
  // The user manager is reached through the session bus; the worker's own `env -i` keeps these.
  const childEnv: Record<string, string> = {
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    LC_ALL: "C",
    XDG_RUNTIME_DIR: env.XDG_RUNTIME_DIR ?? `/run/user/${String(uid)}`,
    ...(env.DBUS_SESSION_BUS_ADDRESS === undefined ? {} : { DBUS_SESSION_BUS_ADDRESS: env.DBUS_SESSION_BUS_ADDRESS }),
    ...(env.HOME === undefined ? {} : { HOME: env.HOME }),
  };
  return async (args, options) => {
    const show = args.length === 4 && args[0] === "--user" && args[1] === "show"
      && (AGENT_UNIT.test(args[2] ?? "") || args[2] === WEB_UNIT) && args[3] === `--property=${SYSTEMD_SHOW_PROPERTIES}`;
    const list = args.length === SYSTEMD_LIST_ARGS.length && args.every((arg, index) => arg === SYSTEMD_LIST_ARGS[index]);
    if (!show && !list) throw new Error("The update inventory may only run `systemctl --user show` or `list-units` for mono-agent units.");
    const signal = options?.signal ?? ownerSignal;
    const result = await runBoundedProcess("systemctl", args, {
      env: childEnv,
      timeoutMs: Math.min(SHOW_TIMEOUT_MS, options?.timeoutMs ?? SHOW_TIMEOUT_MS),
      ...(signal === undefined ? {} : { signal }),
      maxOutputBytes: MAX_SHOW_BYTES,
    });
    if (result.timedOut || result.truncated) return { code: 124, stdout: "", stderr: "" };
    return { code: result.code, stdout: result.stdout, stderr: result.stderr };
  };
}

/** A parsed `env -i … node -- cli <args>` worker argv as `workerArgv` in systemd-command.ts builds it. */
export interface SystemdWorkerArgv {
  readonly node: string;
  readonly cli: string;
  readonly args: readonly string[];
}

const ENVIRONMENT_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/u;

export function parseSystemdWorkerArgv(argv: readonly string[]): SystemdWorkerArgv | undefined {
  if (argv[0] !== "/usr/bin/env" || argv[1] !== "-i") return undefined;
  if (argv.some((argument) => /[\u0000-\u001f\u007f]/u.test(argument))) return undefined;
  let index = 2;
  while (index < argv.length && ENVIRONMENT_ASSIGNMENT.test(argv[index]!)) index += 1;
  const node = argv[index];
  const cli = argv[index + 2];
  if (node === undefined || argv[index + 1] !== "--" || cli === undefined || !isAbsolute(node) || !isAbsolute(cli)) return undefined;
  return { node, cli, args: argv.slice(index + 3) };
}

/** The unit's worker shape for its identity: an agent's foreground start of exactly its config, or the console. */
function workerFor(definition: SystemdDefinition): SystemdWorkerArgv | undefined {
  const worker = parseSystemdWorkerArgv(definition.argv);
  if (worker === undefined) return undefined;
  if (definition.identity === SYSTEMD_WEB_IDENTITY) return worker.args[0] === "web" && worker.args[1] === "run" ? worker : undefined;
  return isAbsolute(definition.identity) && worker.args[0] === "start" && worker.args[1] === "--foreground"
    && worker.args[2] === "--config" && worker.args[3] === definition.identity ? worker : undefined;
}

export type SystemdUnitState =
  | {
    readonly state: "loaded";
    readonly activeState: string;
    readonly pid: number;
    readonly fragmentPath: string;
    readonly hasNonVendorDropIns: boolean;
    readonly needDaemonReload: boolean;
    /** The loaded `argv[]=` of its single ExecStart, space-joined as systemctl prints it. */
    readonly execArgv: string | undefined;
  }
  | { readonly state: "not-loaded" }
  | { readonly state: "unreadable" };

export function parseSystemdShow(stdout: string): SystemdUnitState {
  const properties = new Map<string, string>();
  for (const line of stdout.split("\n")) {
    const index = line.indexOf("=");
    if (index > 0) properties.set(line.slice(0, index), line.slice(index + 1));
  }
  const loadState = properties.get("LoadState");
  if (loadState === "not-found") return { state: "not-loaded" };
  if (loadState !== "loaded") return { state: "unreadable" };
  const activeState = properties.get("ActiveState");
  const pid = Number(properties.get("MainPID") ?? "");
  if (activeState === undefined || !Number.isSafeInteger(pid) || pid < 0) return { state: "unreadable" };
  const exec = properties.get("ExecStart") ?? "";
  // One command only: `{ path=… ; argv[]=… ; ignore_errors=… }`.
  const commands = exec.match(/\{ path=/gu)?.length ?? 0;
  const execArgv = commands === 1 ? /; argv\[\]=(.*?) ; ignore_errors=/u.exec(exec)?.[1] : undefined;
  const dropInPaths = properties.get("DropInPaths") ?? "";
  // systemctl show joins this string array with single spaces and shell-quotes
  // paths as needed. Accept only simple, literal vendor paths; never unquote,
  // unescape or normalize them into the allowlist. An empty array may be omitted.
  const hasNonVendorDropIns = dropInPaths !== "" && !dropInPaths.split(" ").every((path) => VENDOR_TYPE_DROP_IN.test(path));
  return {
    state: "loaded", activeState, pid, fragmentPath: properties.get("FragmentPath") ?? "",
    hasNonVendorDropIns,
    needDaemonReload: properties.get("NeedDaemonReload") !== "no", execArgv,
  };
}

async function showUnit(systemctl: SystemctlReader, unit: string): Promise<SystemdUnitState> {
  try {
    const result = await systemctl(["--user", "show", unit, `--property=${SYSTEMD_SHOW_PROPERTIES}`]);
    // `show` prints LoadState=not-found with exit 0 for an unknown unit.
    return result.code === 0 ? parseSystemdShow(result.stdout) : { state: "unreadable" };
  } catch {
    return { state: "unreadable" };
  }
}

interface UnitAssessment {
  readonly ownership: UpdateServiceOwnership;
  readonly evidence: "loaded" | "on-disk";
  readonly reason: string;
  readonly definition?: SystemdDefinition;
  readonly worker?: SystemdWorkerArgv;
  readonly running: boolean | null;
  readonly pid: number | undefined;
}

/**
 * Ownership of ONE unit by the rules above. `unknown` names why; a loaded
 * unit that contradicts its file is never classified from the file.
 */
export async function assessSystemdUnit(input: {
  readonly unitName: string;
  readonly unitPath: string;
  readonly ownCli: string;
  readonly systemctl: SystemctlReader;
  readonly canonicalPath: (path: string) => Promise<string>;
}): Promise<UnitAssessment> {
  const { readSystemdUnitFile, renderSystemdExecStart, systemdUnitName } = await import("../systemd/systemd.js");
  const loaded = await showUnit(input.systemctl, input.unitName);
  const running = loaded.state === "unreadable" ? null : loaded.state === "loaded" && RUNNING_STATES.has(loaded.activeState);
  const pid = loaded.state === "loaded" && loaded.pid > 0 ? loaded.pid : undefined;
  const unknown = (reason: string, extra: Partial<UnitAssessment> = {}): UnitAssessment =>
    ({ ownership: "unknown", evidence: "on-disk", reason, running, pid, ...extra });
  const file = await readSystemdUnitFile(input.unitPath);
  if (file === undefined) return unknown("the unit file is missing");
  if (file === "unrecognized") return unknown("the unit file is unsafe or carries no mono-agent ownership record");
  const { definition, contents } = file;
  if (systemdUnitName(definition.identity) !== input.unitName) return unknown("the unit's ownership record names a different service");
  const worker = workerFor(definition);
  if (worker === undefined) return unknown("the unit's ownership record is not a recognized mono-agent worker definition");
  const execLines = contents.split("\n").filter((line) => line.startsWith("ExecStart="));
  if (execLines.length !== 1 || execLines[0] !== `ExecStart=${renderSystemdExecStart(definition.argv)}`) {
    return unknown("the unit file's command differs from its ownership record (edited outside mono-agent); restart it once with this CLI to reconcile", { definition });
  }
  if (loaded.state === "unreadable") return unknown("systemd state could not be read", { definition });
  if (loaded.state === "loaded") {
    let sameFragment = loaded.fragmentPath === input.unitPath;
    if (!sameFragment && loaded.fragmentPath !== "") {
      try {
        sameFragment = await input.canonicalPath(loaded.fragmentPath) === await input.canonicalPath(input.unitPath);
      } catch {
        sameFragment = false;
      }
    }
    if (!sameFragment) return unknown("systemd loaded this unit from a different file", { definition });
    if (loaded.hasNonVendorDropIns) return unknown("systemd applies one or more drop-in overrides to this unit; remove them and restart it once with this CLI to reconcile", { definition });
    if (loaded.needDaemonReload) return unknown("the loaded unit differs from its file on disk (systemd needs a daemon-reload); restart it once with this CLI to reconcile", { definition });
    if (loaded.execArgv !== definition.argv.join(" ")) {
      return unknown("the loaded command differs from the unit's ownership record; restart it once with this CLI to reconcile", { definition });
    }
  }
  const classified = await classifyController(worker.cli, input.ownCli, input.canonicalPath);
  if (classified.ownership === "unknown") return unknown(classified.reason, { definition });
  const live = loaded.state === "loaded" && running === true;
  return {
    ownership: classified.ownership,
    evidence: live ? "loaded" : "on-disk",
    reason: live ? `${classified.reason} (verified against the loaded unit)` : `${classified.reason} (recorded on disk; not running)`,
    definition, worker, running, pid,
  };
}

export function systemdUserUnitDirectory(homeDir: string, configDir?: string): string {
  return join(configDir ?? join(homeDir, ".config"), "systemd", "user");
}

export async function collectSystemdUpdateInventory(installCliPath: string, input: SystemdInventoryDeps): Promise<UpdateInventory> {
  const clock = input.clock ?? (() => performance.now());
  const deadline = clock() + (input.budgetMs ?? INVENTORY_BUDGET_MS);
  const systemctl: SystemctlReader = async (args) => {
    input.signal?.throwIfAborted();
    const remainingMs = deadline - clock();
    if (remainingMs <= 0) throw new Error("The inventory time budget is spent.");
    return await input.systemctl(args, { timeoutMs: remainingMs, ...(input.signal === undefined ? {} : { signal: input.signal }) });
  };
  const canonicalPath = input.canonicalPath ?? realpath;
  const listDirectory = input.listDirectory ?? (async (path: string) => await readdir(path));
  const unitDir = systemdUserUnitDirectory(input.homeDir, input.configDir);
  let names: readonly string[];
  try {
    names = await listDirectory(unitDir);
  } catch (error) {
    if (input.strict === true && (error as { code?: unknown }).code !== "ENOENT") {
      throw new StrictInventoryRefusal("listing-failed", "The systemd user unit directory could not be listed.");
    }
    names = [];
  }
  const onDisk = names.filter((name) => AGENT_UNIT.test(name) || name === WEB_UNIT).sort();
  const loaded = await listLoadedUnits(systemctl, input.strict === true);
  const units = [...new Set([...onDisk, ...loaded])].sort();
  if (input.strict === true) {
    const cap = input.maxRoster ?? MAX_UNITS;
    if (units.length > cap) {
      throw new StrictInventoryRefusal("listing-truncated", `The systemd user manager knows more than ${String(cap)} mono-agent units; the roster would be incomplete.`);
    }
    reconcileLoadedUnits(onDisk, loaded);
  }
  let ownCli: string;
  try {
    ownCli = await canonicalPath(installCliPath);
  } catch {
    ownCli = installCliPath;
  }
  let sources: readonly RunningSource[] | undefined;
  try {
    sources = await input.traceSources?.();
  } catch {
    sources = undefined;
  }
  const agents: { service: UpdateServiceEntry; detail: UpdateServiceDetail }[] = [];
  const consoles: { service: UpdateServiceEntry; detail: UpdateServiceDetail }[] = [];
  for (const unitName of units.slice(0, MAX_UNITS)) {
    const unitPath = join(unitDir, unitName);
    const web = unitName === WEB_UNIT;
    const assessed = await assessSystemdUnit({ unitName, unitPath, ownCli, systemctl, canonicalPath });
    const identity = assessed.definition?.identity;
    const service: UpdateServiceEntry = {
      id: serviceId(unitName),
      kind: web ? "web-console" : "agent",
      displayName: web ? "Web console" : agentDisplayName(identity),
      ownership: assessed.ownership,
      ownershipEvidence: assessed.ownership === "unknown" ? "none" : assessed.evidence,
      ownershipReason: assessed.reason,
      loaded: assessed.running,
      runningBuild: web ? consoleRunningBuild(assessed, input.consoleProcess) : agentRunningBuild(assessed, identity, sources),
      needsRestart: false,
    };
    const detail: UpdateServiceDetail = {
      id: service.id,
      label: unitName,
      plistPath: unitPath,
      ...(assessed.worker === undefined ? {} : { controllerCliPath: assessed.worker.cli }),
      ...(identity === undefined || web ? {} : { configPath: identity }),
      ...(assessed.definition === undefined ? {} : { cwd: assessed.definition.cwd }),
    };
    (web ? consoles : agents).push({ service, detail });
  }
  const rows = [...agents, ...consoles];
  if (input.strict === true) {
    const unknown = rows.filter((row) => row.service.ownership === "unknown")
      .map((row) => ({ label: row.detail.label, reason: row.service.ownershipReason }));
    if (unknown.length > 0) throw new StrictInventoryRefusal("unknown-ownership", "Some mono-agent services have unknown ownership.", unknown);
  }
  return { platform: "systemd", services: rows.map((row) => row.service), details: rows.map((row) => row.detail) };
}

/** List every loaded Mono unit. Status degrades to the on-disk roster if the manager is unavailable; strict apply admission refuses. */
async function listLoadedUnits(systemctl: SystemctlReader, strict: boolean): Promise<readonly string[]> {
  let listed: { readonly code: number; readonly stdout: string };
  try {
    listed = await systemctl(SYSTEMD_LIST_ARGS);
  } catch {
    if (strict) throw new StrictInventoryRefusal("listing-failed", "The loaded systemd user units could not be listed.");
    return [];
  }
  if (listed.code !== 0) {
    if (strict) throw new StrictInventoryRefusal("listing-failed", "The loaded systemd user units could not be listed.");
    return [];
  }
  return [...new Set(listed.stdout.split("\n").map((line) => line.trim().split(/\s+/u)[0] ?? "")
    .filter((unit) => AGENT_UNIT.test(unit) || unit === WEB_UNIT))].sort();
}

/** Strict: every Mono unit systemd knows must still have its file in the listing. */
function reconcileLoadedUnits(onDisk: readonly string[], loaded: readonly string[]): void {
  const present = new Set(onDisk);
  const orphans = loaded.filter((unit) => !present.has(unit));
  if (orphans.length > 0) {
    throw new StrictInventoryRefusal("loaded-without-definition",
      "Some mono-agent units are loaded in systemd but their unit file is missing; stop them (or restore their unit files) first.",
      orphans.map((label) => ({ label, reason: "loaded without a unit file" })));
  }
}

/** The agent's folder name from its config path; never a full path. */
function agentDisplayName(identity: string | undefined): string {
  if (identity === undefined || !isAbsolute(identity)) return "agent";
  return displayText(basename(dirname(identity))) || "agent";
}

function agentRunningBuild(assessed: UnitAssessment, configPath: string | undefined, sources: readonly RunningSource[] | undefined): UpdateRunningBuild {
  if (assessed.running !== true) return { state: "unknown", reason: assessed.running === false ? "not_running" : "build_identity_unavailable" };
  if (assessed.pid === undefined) return { state: "unknown", reason: "not_running" };
  if (sources === undefined || configPath === undefined) return { state: "unknown", reason: "build_identity_unavailable" };
  // Bound to the live MainPID and the same config: a stale manifest or a reused PID never matches.
  const matches = sources.filter((source) => source.health === "running" && source.pid === assessed.pid
    && source.configPath !== undefined && resolve(source.configPath) === resolve(configPath));
  if (matches.length === 0) return { state: "unknown", reason: "no_live_source" };
  if (matches.length > 1) return { state: "unknown", reason: "ambiguous_source" };
  return knownBuild(parseBuildIdentity(matches[0]!.metadata?.build));
}

function consoleRunningBuild(assessed: UnitAssessment, own: SystemdInventoryDeps["consoleProcess"]): UpdateRunningBuild {
  if (assessed.running === false || (assessed.running === true && assessed.pid === undefined)) return { state: "unknown", reason: "not_running" };
  if (assessed.running !== true || own === undefined) return { state: "unknown", reason: "build_identity_unavailable" };
  // Only this console process can vouch for its build, and only when it is the unit's main process.
  return assessed.pid === own.pid ? knownBuild(own.build) : { state: "unknown", reason: "build_identity_unavailable" };
}

/**
 * The console adapter's install derivation on Linux: the owned web unit's
 * main process is this very process, and this process runs exactly the node
 * and CLI that unit records. The CLI is then this console's controller.
 */
export async function servingSystemdConsole(input: {
  readonly homeDir: string;
  readonly configDir?: string;
  readonly systemctl: SystemctlReader;
  readonly self: { readonly pid: number; readonly node: string; readonly cli: string | undefined };
  readonly canonicalPath?: (path: string) => Promise<string>;
}): Promise<{ readonly kind: "match"; readonly cli: string } | { readonly kind: "unrecorded" | "mismatch" | "unavailable" }> {
  const canonicalPath = input.canonicalPath ?? realpath;
  const unitPath = join(systemdUserUnitDirectory(input.homeDir, input.configDir), WEB_UNIT);
  const { readSystemdUnitFile } = await import("../systemd/systemd.js");
  const file = await readSystemdUnitFile(unitPath);
  if (file === undefined) return { kind: "unrecorded" };
  if (file === "unrecognized" || file.definition.identity !== SYSTEMD_WEB_IDENTITY || input.self.cli === undefined) return { kind: "mismatch" };
  const worker = workerFor(file.definition);
  if (worker === undefined) return { kind: "mismatch" };
  const assessed = await assessSystemdUnit({ unitName: WEB_UNIT, unitPath, ownCli: worker.cli, systemctl: input.systemctl, canonicalPath });
  if (assessed.running === null) return { kind: "unavailable" };
  if (assessed.ownership !== "owned" || assessed.pid !== input.self.pid) return { kind: "mismatch" };
  let paths: string[];
  try {
    paths = await Promise.all([canonicalPath(worker.node), canonicalPath(worker.cli), canonicalPath(input.self.node), canonicalPath(input.self.cli)]);
  } catch {
    return { kind: "unavailable" };
  }
  return paths[0] === paths[2] && paths[1] === paths[3] ? { kind: "match", cli: paths[1]! } : { kind: "mismatch" };
}
