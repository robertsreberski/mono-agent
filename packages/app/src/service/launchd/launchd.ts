import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import process from "node:process";

import {
  isLauncherRuntimePaths,
  launcherConfigHash,
  installedLauncherLayout,
  WEB_LAUNCHD_LABEL as CANONICAL_WEB_LAUNCHD_LABEL,
  type LauncherLayout,
} from "./launcher-paths.js";
import { accountHomeDirectory } from "../../host/account-home.js";
import {
  activeFixtureAccountScope,
  assertFixtureLaunchctlArguments,
  fixtureAgentLabelSegment,
  scopedFixedServiceLabel,
} from "../../host/fixture-account-home.js";
import {
  isBackgroundOperationalEnvName,
  MANAGED_BACKGROUND_WORKER_ENV,
} from "../background/background-environment.js";
import { MANAGED_LAUNCHD_MAINTENANCE_ENTRY_FILE } from "./launchd-maintenance-command.js";
import {
  managedWebLogMaintenanceEnvironment,
} from "./managed-web-maintenance-environment.js";

export { MANAGED_WEB_LOG_MAINTENANCE_ENV } from "./managed-web-maintenance-environment.js";

/**
 * Thin, side-effect-light helpers around macOS launchd. The `launchctl` runner
 * is injectable so orchestration can be unit tested without touching the real
 * service domain. Everything here is pure except `makeLaunchctlRunner`.
 */

export interface LaunchctlResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type LaunchctlRunner = (args: readonly string[]) => Promise<LaunchctlResult>;

export interface LaunchdPaths {
  readonly plistPath: string;
  readonly stdoutPath: string;
  readonly stderrPath: string;
  readonly logDir: string;
  readonly launchAgentsDir: string;
}

interface LaunchdMaintenancePaths {
  readonly label: string;
  readonly plistPath: string;
}

export interface PlistInput {
  /** Verified executable returned by private bundle provisioning. */
  readonly launcherPath?: string;
  readonly label: string;
  readonly nodePath: string;
  readonly cliPath: string;
  readonly configPath: string;
  readonly cwd: string;
  readonly envFile?: string;
  /** Secret-free approved input identity, encoded for the internal worker. */
  readonly expectedBackgroundSnapshot: string;
  /** Path-free finalized managed-runtime proof for the internal worker. */
  readonly expectedManagedRuntimeLaunch: string;
  readonly stdoutPath: string;
  readonly stderrPath: string;
  /** Deliberately allowlisted, non-secret worker environment. */
  readonly environment: Readonly<Record<string, string>>;
}

export interface MaintenancePlistInput {
  readonly label: string;
  readonly nodePath: string;
  /** Attested lightweight executable in the immutable managed closure. */
  readonly cliPath: string;
  readonly configPath: string;
  readonly cwd: string;
  /** Original controller CLI used only as managed-runtime installation input. */
  readonly controllerCliPath: string;
  readonly agentCwd: string;
  readonly agentPath: string;
  /** Path-free proof covering the managed marker, main CLI, and helper entry. */
  readonly expectedManagedRuntimeLaunch: string;
  readonly envFile?: string;
  /** Deliberately allowlisted, non-secret maintenance environment. */
  readonly environment: Readonly<Record<string, string>>;
  /** Minute in each hour derived from the canonical main LaunchAgent label. */
  readonly calendarMinute: number;
}

export interface WebMaintenancePlistInput {
  /** Must equal WEB_MAINTENANCE_LAUNCHD_LABEL; validated by the builder. */
  readonly label: string;
  readonly nodePath: string;
  /** The same attested lightweight entry used by agent maintenance. */
  readonly cliPath: string;
  readonly cwd: string;
  readonly expectedManagedRuntimeLaunch: string;
  /** Fresh dev:ino:size:sha256 identity of the paired main web plist. */
  readonly expectedWebPlistIdentity: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly calendarMinute: number;
}

export interface WebPlistInput {
  readonly launcherPath?: string;
  readonly label: string;
  readonly nodePath: string;
  readonly cliPath: string;
  readonly cwd: string;
  readonly host: string;
  readonly port: number;
  readonly theme: string;
  /** Operator-chosen console label; absent means the worker falls back to the machine hostname. */
  readonly name?: string;
  readonly stdoutPath: string;
  readonly stderrPath: string;
  /** Deliberately allowlisted, non-secret worker environment. */
  readonly environment: Readonly<Record<string, string>>;
}

export interface LaunchdServiceInfo {
  readonly loaded: boolean;
  readonly pid?: number;
}

export interface LaunchdManagedWorkerDefinition {
  readonly launcherPath?: string;
  readonly launcherLayout?: LauncherLayout;
  readonly plistPath: string;
  readonly nodePath: string;
  readonly cliPath: string;
  readonly configPath: string;
  readonly cwd: string;
  readonly envFile?: string;
  readonly expectedBackgroundSnapshot: string;
  readonly expectedManagedRuntimeLaunch: string;
  readonly stdoutPath: string;
  readonly stderrPath: string;
  readonly environment: Readonly<Record<string, string>>;
}

export interface LaunchdWebMaintenanceDefinition {
  readonly plistPath: string;
  readonly nodePath: string;
  readonly cliPath: string;
  readonly cwd: string;
  readonly expectedManagedRuntimeLaunch: string;
  readonly expectedWebPlistIdentity: string;
}

export interface LaunchdWebMaintenanceInfo extends LaunchdServiceInfo {
  /** Present only when launchctl exposes the exact cached helper definition. */
  readonly definition?: LaunchdWebMaintenanceDefinition;
}

const LABEL_PREFIX = "com.mono-agent";
const MAINTENANCE_LABEL_PREFIX = "com.mono-agent-maintenance";
const MAX_FOLDER_SEGMENT = 40;
const FALLBACK_PATH = "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin";
const PATH_EXTRAS = ["/opt/homebrew/bin", "/usr/local/bin"];

export const INTERNAL_LAUNCHD_LOG_MAINTENANCE_COMMAND = "__launchd-log-maintenance";
export const MANAGED_LAUNCHD_LOG_MAINTENANCE_ENV = "MONO_AGENT_MANAGED_LOG_MAINTENANCE";
/** Production identities; the effective labels below differ only under the internal fixture account home. */
export const PRODUCTION_WEB_LAUNCHD_LABEL: string = CANONICAL_WEB_LAUNCHD_LABEL;
export const PRODUCTION_WEB_MAINTENANCE_LAUNCHD_LABEL = "com.mono-agent-web-maintenance";
// Evaluated once at module load: a misconfigured fixture seam refuses here,
// before any launchd label can be addressed.
const FIXTURE_SCOPE_AT_LOAD = activeFixtureAccountScope();
export const WEB_LAUNCHD_LABEL: string = scopedFixedServiceLabel(PRODUCTION_WEB_LAUNCHD_LABEL, FIXTURE_SCOPE_AT_LOAD);
export const WEB_MAINTENANCE_LAUNCHD_LABEL: string = scopedFixedServiceLabel(
  PRODUCTION_WEB_MAINTENANCE_LAUNCHD_LABEL,
  FIXTURE_SCOPE_AT_LOAD,
);
export const INTERNAL_WEB_LOG_MAINTENANCE_COMMAND = "__web-log-maintenance";

/**
 * A stable, launchd-legal label derived from the resolved config path. The
 * folder name keeps it human-readable; an 8-char hash of the absolute config
 * path disambiguates same-named folders and keeps the label deterministic so
 * `start`/`stop`/`status` all address the same service.
 */
export function deriveLaunchdLabel(configPath: string): string {
  const resolved = resolve(configPath);
  const folder = basename(dirname(resolved))
    .toLowerCase()
    .replace(/[^a-z0-9-]+/gu, "-")
    .replace(/-+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, MAX_FOLDER_SEGMENT)
    .replace(/-+$/gu, "");
  const hash = launcherConfigHash(resolved).slice(0, 8);
  // Under the internal fixture account home every agent label is fixture-scoped
  // (never a real agent's label); production labels are unchanged.
  if (FIXTURE_SCOPE_AT_LOAD !== undefined) return `${LABEL_PREFIX}.${fixtureAgentLabelSegment(FIXTURE_SCOPE_AT_LOAD)}-${hash}`;
  return `${LABEL_PREFIX}.${folder.length === 0 ? "agent" : folder}-${hash}`;
}

export function launchdPathsFor(label: string, home: string = accountHomeDirectory()): LaunchdPaths {
  const launchAgentsDir = resolve(home, "Library", "LaunchAgents");
  const logDir = resolve(home, ".mono-agent", "logs");
  return {
    launchAgentsDir,
    logDir,
    plistPath: resolve(launchAgentsDir, `${label}.plist`),
    stdoutPath: resolve(logDir, `${label}.out.log`),
    stderrPath: resolve(logDir, `${label}.err.log`),
  };
}

/**
 * The maintenance label deliberately does not begin with `com.mono-agent.`:
 * fleet discovery treats that namespace as serving agent instances and must
 * not mistake a scheduled one-shot helper for an extra agent.
 */
export function deriveLaunchdMaintenanceLabel(mainLabel: string): string {
  const match = /^com\.mono-agent\.([a-z0-9](?:[a-z0-9-]*[a-z0-9])?)$/u.exec(mainLabel);
  if (match?.[1] === undefined) {
    throw new Error("Launchd maintenance requires a canonical mono-agent label.");
  }
  return `${MAINTENANCE_LABEL_PREFIX}.${match[1]}`;
}

/** Deterministically stagger recurring helpers by the canonical main label. */
export function launchdMaintenanceCalendarMinute(canonicalMainLabel: string): number {
  return launchdMaintenanceHashBucket(canonicalMainLabel, 60);
}

export const LAUNCHD_MAINTENANCE_DISPERSION_SECONDS = 120;

/** Spread login helpers before PID authentication, locking, or heavy import. */
export function launchdMaintenanceDispersionSeconds(canonicalMainLabel: string): number {
  return launchdMaintenanceHashBucket(
    canonicalMainLabel,
    LAUNCHD_MAINTENANCE_DISPERSION_SECONDS,
  );
}

/** Web has a fixed label and therefore a distinct exact-label schedule validator. */
export function webMaintenanceCalendarMinute(label: string = WEB_LAUNCHD_LABEL): number {
  return webMaintenanceHashBucket(label, 60);
}

/** Mirror agent RunAtLoad dispersion without admitting the web label to agent grammar. */
export function webMaintenanceDispersionSeconds(label: string = WEB_LAUNCHD_LABEL): number {
  return webMaintenanceHashBucket(label, LAUNCHD_MAINTENANCE_DISPERSION_SECONDS);
}

function webMaintenanceHashBucket(label: string, bucketCount: number): number {
  if (label !== WEB_LAUNCHD_LABEL) {
    throw new Error("Web maintenance requires the exact managed web LaunchAgent label.");
  }
  return createHash("sha256").update(label).digest().readUInt32BE(0) % bucketCount;
}

function launchdMaintenanceHashBucket(canonicalMainLabel: string, bucketCount: number): number {
  // Reuse the canonical-label validator. Hashing a maintenance label would
  // silently create a different schedule/dispersion and is therefore rejected.
  deriveLaunchdMaintenanceLabel(canonicalMainLabel);
  return createHash("sha256").update(canonicalMainLabel).digest().readUInt32BE(0) % bucketCount;
}

/** Canonical lightweight helper next to the attested managed-runtime CLI. */
export function launchdMaintenanceEntrypointPathForCli(cliPath: string): string {
  const canonicalCliPath = resolve(cliPath);
  if (basename(canonicalCliPath) !== "cli.js" || basename(dirname(canonicalCliPath)) !== "dist") {
    throw new Error("Launchd maintenance requires the canonical dist/cli.js managed runtime layout.");
  }
  return resolve(dirname(canonicalCliPath), MANAGED_LAUNCHD_MAINTENANCE_ENTRY_FILE);
}

export function escapeXml(value: string): string {
  return value
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;")
    .replace(/'/gu, "&apos;");
}

/**
 * The plist runs the blocking worker through `/usr/bin/env -i`. Clearing the
 * launchd job's inherited environment before Node starts is important: Node
 * startup variables such as NODE_OPTIONS execute before cli.ts can sanitise
 * process.env. Only the explicit, non-secret operational allowlist is restored.
 */
export function buildPlistXml(input: PlistInput): string {
  const programArguments = buildLaunchdProgramArguments(input);
  for (const [name, value] of [
    ["launchd label", input.label],
    ["working directory", input.cwd],
    ["stdout path", input.stdoutPath],
    ["stderr path", input.stderrPath],
  ] as const) {
    assertControlFree(value, name);
  }
  const argsXml = programArguments.map((arg) => `    <string>${escapeXml(arg)}</string>`).join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(input.label)}</string>
  <key>ProgramArguments</key>
  <array>
${argsXml}
  </array>
  <key>WorkingDirectory</key>
  <string>${escapeXml(input.cwd)}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>StandardOutPath</key>
  <string>${escapeXml(input.stdoutPath)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(input.stderrPath)}</string>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>ProcessType</key>
  <string>Interactive</string>
</dict>
</plist>
`;
}

/** Scheduled one-shot recovery controller. It owns no logs and never KeepAlives. */
export function buildLaunchdMaintenancePlistXml(input: MaintenancePlistInput): string {
  if (!Number.isSafeInteger(input.calendarMinute)
    || input.calendarMinute < 0
    || input.calendarMinute > 59) {
    throw new Error("Launchd maintenance calendar minute must be an integer from 0 through 59.");
  }
  for (const [name, value] of [
    ["launchd maintenance label", input.label],
    ["working directory", input.cwd],
  ] as const) {
    assertControlFree(value, name);
  }
  const argsXml = buildLaunchdMaintenanceProgramArguments(input)
    .map((arg) => `    <string>${escapeXml(arg)}</string>`)
    .join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(input.label)}</string>
  <key>ProgramArguments</key>
  <array>
${argsXml}
  </array>
  <key>WorkingDirectory</key>
  <string>${escapeXml(input.cwd)}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>StartCalendarInterval</key>
  <dict>
    <key>Minute</key>
    <integer>${String(input.calendarMinute)}</integer>
  </dict>
  <key>StandardOutPath</key>
  <string>/dev/null</string>
  <key>StandardErrorPath</key>
  <string>/dev/null</string>
  <key>ProcessType</key>
  <string>Background</string>
</dict>
</plist>
`;
}

/** Scheduled one-shot web log controller. It never owns a KeepAlive or log stream. */
export function buildWebMaintenancePlistXml(input: WebMaintenancePlistInput): string {
  if (input.label !== WEB_MAINTENANCE_LAUNCHD_LABEL) {
    throw new Error("Web maintenance requires its exact private LaunchAgent label.");
  }
  if (!Number.isSafeInteger(input.calendarMinute)
    || input.calendarMinute < 0
    || input.calendarMinute > 59) {
    throw new Error("Web maintenance calendar minute must be an integer from 0 through 59.");
  }
  assertWebPlistIdentity(input.expectedWebPlistIdentity);
  for (const [name, value] of [
    ["web maintenance launchd label", input.label],
    ["web maintenance working directory", input.cwd],
  ] as const) {
    assertControlFree(value, name);
  }
  const argsXml = buildWebMaintenanceProgramArguments(input)
    .map((argument) => `    <string>${escapeXml(argument)}</string>`)
    .join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(input.label)}</string>
  <key>ProgramArguments</key>
  <array>
${argsXml}
  </array>
  <key>WorkingDirectory</key>
  <string>${escapeXml(input.cwd)}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>StartCalendarInterval</key>
  <dict>
    <key>Minute</key>
    <integer>${String(input.calendarMinute)}</integer>
  </dict>
  <key>StandardOutPath</key>
  <string>/dev/null</string>
  <key>StandardErrorPath</key>
  <string>/dev/null</string>
  <key>ProcessType</key>
  <string>Background</string>
</dict>
</plist>
`;
}

/** Always-on web-console LaunchAgent. It runs the public blocking `web run` worker. */
export function buildWebPlistXml(input: WebPlistInput): string {
  if (!Number.isSafeInteger(input.port) || input.port < 1 || input.port > 65_535) {
    throw new Error("Web LaunchAgent port must be an integer between 1 and 65535.");
  }
  for (const [name, value] of [
    ["web launchd label", input.label],
    ["web working directory", input.cwd],
    ["web bind host", input.host],
    ["web console theme", input.theme],
    ["web stdout path", input.stdoutPath],
    ["web stderr path", input.stderrPath],
  ] as const) {
    assertControlFree(value, name);
  }
  if (input.name !== undefined) assertControlFree(input.name, "web console name");
  const argsXml = buildWebLaunchdProgramArguments(input)
    .map((argument) => `    <string>${escapeXml(argument)}</string>`)
    .join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(input.label)}</string>
  <key>ProgramArguments</key>
  <array>
${argsXml}
  </array>
  <key>WorkingDirectory</key>
  <string>${escapeXml(input.cwd)}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>StandardOutPath</key>
  <string>${escapeXml(input.stdoutPath)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(input.stderrPath)}</string>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>ProcessType</key>
  <string>Interactive</string>
</dict>
</plist>
`;
}

/** Exact argv persisted by the managed LaunchAgent producer; the signed macOS launcher freezes the worker tail. */
export function buildLaunchdProgramArguments(input: PlistInput): readonly string[] {
  const environmentArguments = buildEnvironmentArguments(input.environment);
  if (input.launcherPath !== undefined && input.label !== deriveLaunchdLabel(input.configPath)) {
    throw new Error("An agent launcher must match the canonical config label.");
  }
  const arguments_ = [
    ...launcherPrefix(input),
    "/usr/bin/env",
    "-i",
    ...environmentArguments,
    input.nodePath,
    input.cliPath,
    "start",
    "--foreground",
    "--config",
    input.configPath,
    ...(input.envFile === undefined ? [] : ["--env-file", input.envFile]),
    "--expected-background-snapshot",
    input.expectedBackgroundSnapshot,
    "--expected-managed-runtime-launch",
    input.expectedManagedRuntimeLaunch,
  ];
  for (const argument of arguments_) assertControlFree(argument, "launchd program argument");
  return arguments_;
}

/** Exact argv persisted by the private scheduled maintenance LaunchAgent. */
export function buildLaunchdMaintenanceProgramArguments(
  input: MaintenancePlistInput,
): readonly string[] {
  const arguments_ = [
    "/usr/bin/env",
    "-i",
    ...buildEnvironmentArguments(input.environment),
    input.nodePath,
    input.cliPath,
    INTERNAL_LAUNCHD_LOG_MAINTENANCE_COMMAND,
    "--config",
    input.configPath,
    "--controller-cli",
    input.controllerCliPath,
    "--agent-cwd",
    input.agentCwd,
    "--agent-path",
    input.agentPath,
    "--expected-managed-runtime-launch",
    input.expectedManagedRuntimeLaunch,
    ...(input.envFile === undefined ? [] : ["--env-file", input.envFile]),
  ];
  for (const argument of arguments_) assertControlFree(argument, "launchd maintenance program argument");
  return arguments_;
}

/** Exact argv persisted by the private scheduled web-maintenance LaunchAgent. */
export function buildWebMaintenanceProgramArguments(
  input: WebMaintenancePlistInput,
): readonly string[] {
  assertWebPlistIdentity(input.expectedWebPlistIdentity);
  const arguments_ = [
    "/usr/bin/env",
    "-i",
    ...buildEnvironmentArguments(input.environment),
    input.nodePath,
    input.cliPath,
    INTERNAL_WEB_LOG_MAINTENANCE_COMMAND,
    "--expected-managed-runtime-launch",
    input.expectedManagedRuntimeLaunch,
    "--expected-web-plist-identity",
    input.expectedWebPlistIdentity,
  ];
  for (const argument of arguments_) assertControlFree(argument, "web maintenance program argument");
  return arguments_;
}

/** Exact web console argv; installed signed macOS launchers freeze these flags and their order. */
export function buildWebLaunchdProgramArguments(input: WebPlistInput): readonly string[] {
  if (input.launcherPath !== undefined && input.label !== WEB_LAUNCHD_LABEL) {
    throw new Error("A web launcher must match the canonical console label.");
  }
  const arguments_ = [
    ...launcherPrefix(input),
    "/usr/bin/env",
    "-i",
    ...buildEnvironmentArguments(input.environment),
    input.nodePath,
    input.cliPath,
    "web",
    "run",
    "--host",
    input.host,
    "--port",
    String(input.port),
    "--theme",
    input.theme,
    ...(input.name === undefined ? [] : ["--name", input.name]),
  ];
  for (const argument of arguments_) assertControlFree(argument, "web launchd program argument");
  return arguments_;
}

function launcherPrefix(input: { readonly launcherPath?: string }): readonly string[] {
  if (input.launcherPath === undefined) return [];
  if (!isAbsolute(input.launcherPath) || resolve(input.launcherPath) !== input.launcherPath) {
    throw new Error("A macOS launcher path must be canonical and absolute.");
  }
  return [input.launcherPath];
}

export function buildEnvironmentArguments(environment: Readonly<Record<string, string>>): string[] {
  return Object.entries(environment)
    .sort(([left], [right]) => compareCodeUnits(left, right))
    .map(([key, value]) => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key)) {
        throw new Error("Launchd environment names must use the portable identifier grammar.");
      }
      assertControlFree(value, `launchd environment ${key}`);
      return `${key}=${value}`;
    });
}

function assertControlFree(value: string, label: string): void {
  if (/[\u0000-\u001f\u007f]/u.test(value)) {
    throw new Error(`${label} must not contain control characters.`);
  }
}

export function assertWebPlistIdentity(value: string): void {
  if (!/^\d+:\d+:\d+:[0-9a-f]{64}$/u.test(value)) {
    throw new Error("Web LaunchAgent plist identity must be dev:ino:size:sha256.");
  }
}

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * PATH for the background worker: the launching shell's PATH (so the user's
 * toolchain is reachable) plus Homebrew/usr-local in case launchd started from
 * a bare login. Never includes anything secret.
 */
export function defaultPathEnv(env: Record<string, string | undefined> = process.env): string {
  const current = env.PATH?.trim();
  if (current === undefined || current.length === 0) {
    return FALLBACK_PATH;
  }
  const parts = current.split(":").filter((part) => part.length > 0);
  for (const extra of PATH_EXTRAS) {
    if (!parts.includes(extra)) {
      parts.push(extra);
    }
  }
  return parts.join(":");
}

export function domainTarget(uid: number): string {
  return `gui/${uid}`;
}

export function serviceTarget(label: string, uid: number): string {
  return `gui/${uid}/${label}`;
}

export function makeLaunchctlRunner(timeoutMs = 90_000): LaunchctlRunner {
  return (args) =>
    new Promise<LaunchctlResult>((resolvePromise) => {
      // No-op in production; under the fixture seam a mutation outside the
      // fixture allowlist throws (rejects) before anything is spawned.
      assertFixtureLaunchctlArguments(args);
      // A stuck `launchctl print` must not hold agent info/turn admission or
      // leave an inspection child alive after a restart check times out.
      const child = spawn("/bin/launchctl", [...args], { stdio: ["ignore", "pipe", "pipe"], timeout: timeoutMs });
      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      child.on("error", (error: Error) => {
        resolvePromise({ code: 127, stdout, stderr: `${stderr}${error.message}` });
      });
      child.on("close", (code, signal) => {
        resolvePromise({ code: code ?? (signal === null ? 1 : 124), stdout, stderr });
      });
    });
}

/** True when the service is bootstrapped in the user's gui domain. */
export async function isLoaded(runner: LaunchctlRunner, label: string, uid: number): Promise<boolean> {
  return (await launchdServiceInfo(runner, label, uid)).loaded;
}

/** Read the launchd-owned process identity from `launchctl print`. */
export async function launchdServiceInfo(
  runner: LaunchctlRunner,
  label: string,
  uid: number,
): Promise<LaunchdServiceInfo> {
  const result = await runner(["print", serviceTarget(label, uid)]);
  if (result.code !== 0) return { loaded: false };
  const pid = parseLaunchdServicePid(result.stdout);
  return pid === undefined ? { loaded: true } : { loaded: true, pid };
}

/** launchctl encodes KeepAlive.SuccessfulExit=false in its semaphore block. */
export function launchdRelaunchesOnFailure(output: string): boolean {
  const block = /\bsemaphores\s*=\s*\{([^{}]*)\}/u.exec(output)?.[1];
  const flags = block?.split("\n").map((line) => line.trim())
    .filter((line) => line.startsWith("successful exit")) ?? [];
  return flags.length === 1 && flags[0] === "successful exit => 0";
}

/** Read the cached definition, not merely the mutable helper plist on disk. */
export async function launchdWebMaintenanceInfo(
  runner: LaunchctlRunner,
  uid: number,
): Promise<LaunchdWebMaintenanceInfo> {
  const result = await runner(["print", serviceTarget(WEB_MAINTENANCE_LAUNCHD_LABEL, uid)]);
  if (result.code !== 0) return { loaded: false };
  const pid = parseLaunchdServicePid(result.stdout);
  const definition = parseLaunchdWebMaintenanceDefinition(result.stdout);
  return {
    loaded: true,
    ...(pid === undefined ? {} : { pid }),
    ...(definition === undefined ? {} : { definition }),
  };
}

/** Parse only the exact cached web-helper definition emitted by this producer. */
export function parseLaunchdWebMaintenanceDefinition(
  output: string,
): LaunchdWebMaintenanceDefinition | undefined {
  const lines = output.endsWith("\n") ? output.slice(0, -1).split("\n") : output.split("\n");
  const oneValue = (name: string): string | undefined => {
    const prefix = `\t${name} = `;
    const matches = lines.filter((line) => line.startsWith(prefix));
    if (matches.length !== 1) return undefined;
    const value = matches[0]!.slice(prefix.length);
    return value.length > 0 && !/[\u0000-\u001f\u007f]/u.test(value) ? value : undefined;
  };
  const blockStarts = lines
    .map((line, index) => line === "\targuments = {" ? index : -1)
    .filter((index) => index >= 0);
  if (blockStarts.length !== 1) return undefined;
  const blockStart = blockStarts[0]!;
  const blockEnd = lines.indexOf("\t}", blockStart + 1);
  if (blockEnd <= blockStart + 1) return undefined;
  const args = lines.slice(blockStart + 1, blockEnd).map((line) =>
    line.startsWith("\t\t") ? line.slice(2) : "");
  if (args.some((argument) => argument.length === 0 || /[\u0000-\u001f\u007f]/u.test(argument))) {
    return undefined;
  }
  const expectedPrefix = [
    "/usr/bin/env",
    "-i",
    ...buildEnvironmentArguments(managedWebLogMaintenanceEnvironment()),
  ];
  const nodeIndex = expectedPrefix.length;
  if (oneValue("program") !== "/usr/bin/env"
    || args.length !== expectedPrefix.length + 7
    || expectedPrefix.some((value, index) => args[index] !== value)
    || args[nodeIndex + 2] !== INTERNAL_WEB_LOG_MAINTENANCE_COMMAND
    || args[nodeIndex + 3] !== "--expected-managed-runtime-launch"
    || args[nodeIndex + 5] !== "--expected-web-plist-identity") {
    return undefined;
  }
  const nodePath = args[nodeIndex];
  const cliPath = args[nodeIndex + 1];
  const expectedManagedRuntimeLaunch = args[nodeIndex + 4];
  const expectedWebPlistIdentity = args[nodeIndex + 6];
  const plistPath = oneValue("path");
  const cwd = oneValue("working directory");
  if (nodePath === undefined || cliPath === undefined || plistPath === undefined || cwd === undefined
    || ![nodePath, cliPath, plistPath, cwd].every((path) => isAbsolute(path))
    || expectedManagedRuntimeLaunch === undefined
    || !/^[A-Za-z0-9_-]+$/u.test(expectedManagedRuntimeLaunch)
    || expectedWebPlistIdentity === undefined) return undefined;
  try {
    assertWebPlistIdentity(expectedWebPlistIdentity);
  } catch {
    return undefined;
  }
  return {
    plistPath,
    nodePath,
    cliPath,
    cwd,
    expectedManagedRuntimeLaunch,
    expectedWebPlistIdentity,
  };
}

/** Extract a unique, top-level launchctl print field. */
export function readLaunchdField(output: string, name: string): string | undefined {
  const prefix = `\t${name} = `;
  const matches = output.split("\n").filter((line) => line.startsWith(prefix));
  const value = matches.length === 1 ? matches[0]!.slice(prefix.length) : "";
  return value.length > 0 && !/[\u0000-\u001f\u007f]/u.test(value) ? value : undefined;
}

export function readLaunchdArguments(output: string): string[] | undefined {
  const lines = output.split("\n");
  const starts = lines.flatMap((line, index) => line === "\targuments = {" ? [index] : []);
  if (starts.length !== 1) return undefined;
  const start = starts[0]!;
  const end = lines.indexOf("\t}", start + 1);
  if (end <= start + 1) return undefined;
  const args = lines.slice(start + 1, end).map((line) => line.startsWith("\t\t") ? line.slice(2) : "");
  return args.some((arg) => arg.length === 0 || /[\u0000-\u001f\u007f]/u.test(arg)) ? undefined : args;
}

/** Parse only the exact managed-worker launchctl-print shape emitted here. */
export function parseLaunchdManagedWorkerDefinition(
  output: string,
  trusted?: { readonly label: string; readonly home: string },
): LaunchdManagedWorkerDefinition | undefined {
  const oneValue = (name: string) => readLaunchdField(output, name);
  const program = oneValue("program");
  const args = readLaunchdArguments(output);
  if (program === undefined || args === undefined || args[0] !== program) return undefined;
  const invocation = parseLaunchdManagedWorkerArguments(args, trusted);
  if (invocation === undefined) return undefined;
  const plistPath = oneValue("path");
  const cwd = oneValue("working directory");
  const stdoutPath = oneValue("stdout path");
  const stderrPath = oneValue("stderr path");
  if (plistPath === undefined || cwd === undefined || stdoutPath === undefined || stderrPath === undefined
    || ![plistPath, cwd, stdoutPath, stderrPath].every((path) => isAbsolute(path))) return undefined;
  return { ...invocation, plistPath, cwd, stdoutPath, stderrPath };
}

/** Parse the shared exact agent invocation from a cached or on-disk definition. */
export function parseLaunchdManagedWorkerArguments(
  args: readonly string[],
  trusted?: { readonly label: string; readonly home: string },
): Omit<LaunchdManagedWorkerDefinition, "plistPath" | "cwd" | "stdoutPath" | "stderrPath"> | undefined {
  const launcherPath = args[0] === "/usr/bin/env" ? undefined : args[0];
  if (args.some((arg) => arg.length === 0 || /[\u0000-\u001f\u007f]/u.test(arg))) return undefined;
  const prefix = launcherPath === undefined ? 0 : 1;
  if (args[prefix] !== "/usr/bin/env" || args[prefix + 1] !== "-i") return undefined;

  const environment: Record<string, string> = {};
  const environmentNames: string[] = [];
  let index = prefix + 2;
  while (index < args.length && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(args[index]!)) {
    const assignment = args[index]!;
    const separator = assignment.indexOf("=");
    const name = assignment.slice(0, separator);
    if ((!isBackgroundOperationalEnvName(name) && name !== MANAGED_BACKGROUND_WORKER_ENV)
      || Object.hasOwn(environment, name)) return undefined;
    environment[name] = assignment.slice(separator + 1);
    environmentNames.push(name);
    index += 1;
  }
  if (environmentNames.some((name, position) =>
    position > 0 && compareCodeUnits(environmentNames[position - 1]!, name) > 0)) return undefined;
  if (environment[MANAGED_BACKGROUND_WORKER_ENV] !== "1" || !environment.PATH) return undefined;

  const nodePath = args[index++];
  const cliPath = args[index++];
  if (nodePath === undefined || cliPath === undefined || !isAbsolute(nodePath) || !isAbsolute(cliPath)) {
    return undefined;
  }
  if (args[index++] !== "start" || args[index++] !== "--foreground" || args[index++] !== "--config") {
    return undefined;
  }
  const configPath = args[index++];
  if (configPath === undefined || !isAbsolute(configPath)) return undefined;
  let launcherLayout: LauncherLayout | undefined;
  if (launcherPath !== undefined) {
    if (trusted === undefined || configPath !== resolve(configPath)
      || trusted.label !== deriveLaunchdLabel(configPath)
      || !isLauncherRuntimePaths(trusted.home, nodePath, cliPath)) return undefined;
    launcherLayout = installedLauncherLayout(launcherPath, trusted.home, trusted.label, configPath);
    if (launcherLayout === undefined) return undefined;
  }
  let envFile: string | undefined;
  if (args[index] === "--env-file") {
    index += 1;
    envFile = args[index++];
    if (envFile === undefined || !isAbsolute(envFile) || (launcherPath !== undefined && resolve(envFile) !== envFile)) return undefined;
  }
  if (args[index++] !== "--expected-background-snapshot") return undefined;
  const expectedBackgroundSnapshot = args[index++];
  if (expectedBackgroundSnapshot === undefined || !/^[A-Za-z0-9_-]+$/u.test(expectedBackgroundSnapshot)) {
    return undefined;
  }
  if (args[index++] !== "--expected-managed-runtime-launch") return undefined;
  const expectedManagedRuntimeLaunch = args[index++];
  if (expectedManagedRuntimeLaunch === undefined
    || !/^[A-Za-z0-9_-]+$/u.test(expectedManagedRuntimeLaunch)
    || index !== args.length) return undefined;

  return {
    ...(launcherPath === undefined || launcherLayout === undefined ? {} : { launcherPath, launcherLayout }),
    nodePath,
    cliPath,
    configPath,
    ...(envFile === undefined ? {} : { envFile }),
    expectedBackgroundSnapshot,
    expectedManagedRuntimeLaunch,
    environment,
  };
}

/** Parse only launchd's top-level `pid = N` field; never infer a pid from noise. */
export function parseLaunchdServicePid(output: string): number | undefined {
  const match = /^\s*pid\s*=\s*(\d+)\s*$/mu.exec(output);
  if (match?.[1] === undefined) return undefined;
  const pid = Number(match[1]);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
}

/** Bootstrap (load + RunAtLoad-launch) the plist. Caller tolerates "already bootstrapped". */
export async function bootstrap(runner: LaunchctlRunner, plistPath: string, uid: number): Promise<LaunchctlResult> {
  return await runner(["bootstrap", domainTarget(uid), plistPath]);
}

/** Ask launchd to start a loaded one-shot service without replacing a running instance. */
export async function kickstart(runner: LaunchctlRunner, label: string, uid: number): Promise<LaunchctlResult> {
  return await runner(["kickstart", serviceTarget(label, uid)]);
}

/**
 * Remove the service from the domain. Sends SIGTERM and — unlike a plain kill —
 * prevents KeepAlive from relaunching it. Caller tolerates "not loaded".
 */
export async function bootout(runner: LaunchctlRunner, label: string, uid: number): Promise<LaunchctlResult> {
  return await runner(["bootout", serviceTarget(label, uid)]);
}

/** Read the only ProgramArguments form emitted by our plist builders. */
export function readLaunchdPlistArguments(xml: string): string[] | undefined {
  if (/<key>Program<\/key>/u.test(xml)) return undefined;
  const arrays = [...xml.matchAll(/<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/gu)];
  const contents = arrays.length === 1 ? arrays[0]?.[1] : undefined;
  if (contents === undefined) return undefined;
  const strings = /<string>([^<]*)<\/string>/gu;
  if (contents.replace(strings, "").trim() !== "") return undefined;
  return [...contents.matchAll(strings)].map((match) => match[1]!
    .replace(/&lt;/gu, "<").replace(/&gt;/gu, ">").replace(/&quot;/gu, '"')
    .replace(/&apos;/gu, "'").replace(/&amp;/gu, "&"));
}
