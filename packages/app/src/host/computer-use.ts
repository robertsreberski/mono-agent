import { execFile } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve, win32 } from "node:path";
import { promisify } from "node:util";

import { loadToolPolicyFromJsonFileSync, type ToolPolicyInput } from "@mono-agent/conversation";
import { MonoAgentConfigError, type MonoAgentConfig } from "@mono-agent/config";
import { rememberSettingsMcpInventory } from "../tools/settings-mcp-inventory.js";
import type { ValidationSection } from "../doctor/doctor-types.js";

export const COMPUTER_USE_SERVER_NAME = "computer-use";
type ComputerUseConfig = NonNullable<MonoAgentConfig["tools"]["computerUse"]>;

interface BinaryResolutionOptions {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly home?: string;
  readonly cwd?: string;
  readonly executable?: (path: string) => boolean;
}

/** One lookup order for the worker and settings review. No I/O here. */
export function cuaDriverCandidates(command?: string, options: BinaryResolutionOptions = {}) {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const paths = platform === "win32" ? win32 : { join, resolve, isAbsolute, dirname };
  const absolute = (value: string | undefined) => value && paths.isAbsolute(value) ? value : undefined;
  // os.homedir() itself consults HOME/USERPROFILE. If that value is bad,
  // fall back to the OS account, never the caller's or server's working dir.
  const accountHome = () => {
    try { return absolute(userInfo().homedir); } catch { return undefined; }
  };
  const home = absolute(options.home) ?? absolute(platform === "win32" ? env.USERPROFILE : env.HOME) ?? absolute(homedir()) ?? accountHome();
  const candidate = (path: string, relativePath = false) => ({ path, directory: paths.dirname(path), relativePath });
  if (command !== undefined && (paths.isAbsolute(command) || /[\\/]/u.test(command))) return [candidate(paths.resolve(cwd, command))];
  const name = command ?? (platform === "win32" ? "cua-driver.exe" : "cua-driver");
  const names = platform === "win32" && !name.toLowerCase().endsWith(".exe") ? [name, `${name}.exe`] : [name];
  const candidates = (env.PATH ?? env.Path ?? "").split(platform === "win32" ? ";" : delimiter)
    .filter((part) => part.length > 0)
    .flatMap((part) => names.map((entry) => candidate(paths.resolve(cwd, part, entry), !paths.isAbsolute(part))));
  if (command === undefined) {
    const appData = absolute(env.LOCALAPPDATA) ?? (home === undefined ? undefined : paths.join(home, "AppData", "Local"));
    const defaults = platform === "win32"
      ? appData === undefined ? [] : [paths.join(appData, "Programs", "Cua", "cua-driver", "bin", "cua-driver.exe")]
      : [...(home === undefined ? [] : [join(home, ".local", "bin", "cua-driver")]),
        ...(platform === "darwin" ? ["/Applications/CuaDriver.app/Contents/MacOS/cua-driver"] : [])];
    candidates.push(...defaults.map((path) => candidate(path)));
  }
  return candidates;
}

/** Explicit overrides never fall back to a different installation. */
export function resolveCuaDriverCommand(command?: string, options: BinaryResolutionOptions = {}): string | undefined {
  const executable = options.executable ?? ((path: string) => {
    try {
      accessSync(path, (options.platform ?? process.platform) === "win32" ? constants.F_OK : constants.X_OK);
      return statSync(path).isFile();
    } catch { return false; }
  });
  return cuaDriverCandidates(command, options).find(({ path }) => executable(path))?.path;
}

export function assertComputerUseServerNameAvailable(servers: Record<string, unknown>): void {
  if (Object.hasOwn(servers, COMPUTER_USE_SERVER_NAME)) {
    throw new MonoAgentConfigError("invalid_json", 'MCP server name "computer-use" is reserved when tools.computerUse is enabled; rename the entry in tools.mcpConfigPath.');
  }
}

/**
 * Marks the reserved server this module injects as the built-in integration,
 * which the runtime discloses through a compact describe/call pair. It grants
 * nothing: the server is still present only when the driver resolves, and a
 * same-named entry in tools.mcpConfigPath is rejected while this is configured.
 * Without tools.computerUse a custom `computer-use` server stays ordinary MCP.
 */
export function computerUseToolExposure(config: MonoAgentConfig): { readonly builtinComputerUse: true } | undefined {
  return config.tools.computerUse === undefined ? undefined : { builtinComputerUse: true };
}

const warnedMissingDriver = new WeakSet<MonoAgentConfig>();

/** The built-in server entry, resolved now. Undefined when not configured or the driver is missing. */
export function computerUseServerSpec(config: MonoAgentConfig, onWarning?: (message: string) => void, env?: NodeJS.ProcessEnv): { readonly command: string; readonly args: readonly ["mcp"] } | undefined {
  if (config.tools.computerUse === undefined) return undefined;
  const command = resolveCuaDriverCommand(config.tools.computerUse.command, { cwd: config.runtime.workspace, ...(env === undefined ? {} : { env }) });
  if (command === undefined && onWarning !== undefined && !warnedMissingDriver.has(config)) {
    warnedMissingDriver.add(config);
    try {
      onWarning("Computer use unavailable: cua-driver executable not found; continuing without the computer-use MCP server. Install it separately or set tools.computerUse.command. See docs/tools/computer-use.md.");
    } catch { /* Diagnostic failures must not prevent agent startup. */ }
  }
  return command === undefined ? undefined : { command, args: ["mcp"] };
}

/**
 * Shared by primary runs, harness policy and ordinary subagent MCP selection.
 * `builtinComputerUse: "request"` leaves the built-in entry to a per-request
 * decision (the web operator responder); the reserved name stays enforced.
 */
export function configuredToolPolicyInput(config: MonoAgentConfig, onWarning?: (message: string) => void, env?: NodeJS.ProcessEnv,
  options: { readonly builtinComputerUse?: "static" | "request" } = {}): ToolPolicyInput {
  const filePolicy = config.tools.mcpConfigPath === undefined ? undefined : loadToolPolicyFromJsonFileSync(config.tools.mcpConfigPath);
  let servers = filePolicy?.mcpServers;
  if (config.tools.computerUse !== undefined) assertComputerUseServerNameAvailable(servers ?? {});
  if (filePolicy !== undefined) rememberSettingsMcpInventory(config, servers ?? {});
  if (options.builtinComputerUse !== "request") {
    const spec = computerUseServerSpec(config, onWarning, env);
    if (spec !== undefined) servers = { ...servers, [COMPUTER_USE_SERVER_NAME]: spec };
  }
  return {
    allowedTools: config.tools.allowedTools,
    disallowedTools: config.tools.disallowedTools,
    ...(config.tools.mcpConfigPath === undefined ? {} : { mcpConfigPath: config.tools.mcpConfigPath }),
    ...(servers === undefined ? {} : { mcpServers: servers }),
  };
}

const runFile = promisify(execFile);
type Probe = (command: string, args: readonly string[]) => Promise<string>;
const probe: Probe = async (command, args) => {
  const result = await runFile(command, [...args], { timeout: 5_000, maxBuffer: 64 * 1024, windowsHide: true });
  return result.stdout;
};

/** No screenshot/input tools, grants, installation, or raw CLI output in doctor. */
export async function computerUseSection(config: ComputerUseConfig | undefined, options: {
  readonly platform?: NodeJS.Platform;
  readonly subprocessProbes?: boolean;
  readonly resolveCommand?: (command?: string) => string | undefined;
  readonly probe?: Probe;
} = {}): Promise<ValidationSection> {
  const section = (status: ValidationSection["status"], details: readonly string[]): ValidationSection => ({ id: "computer-use", label: "Computer use", status, details });
  if (config === undefined) return section("disabled", ["tools.computerUse is not configured."]);
  if (options.subprocessProbes === false) return section("waiting", ["Computer-use readiness is not probed here. Run mono-agent validate in the owner terminal."]);
  const command = (options.resolveCommand ?? resolveCuaDriverCommand)(config.command);
  if (command === undefined) return section("waiting", ["cua-driver is not installed or not executable. Install from https://cua.ai/docs/cua-driver or set tools.computerUse.command to its absolute path."]);
  const details = [`Executable: ${command}.`, "Standard invocation; mono-agent does not configure or verify daemon permission mode."];
  const run = options.probe ?? probe;
  try {
    const version = (await run(command, ["--version"])).trim();
    if (!/^cua-driver \d+\.\d+\.\d+(?:[-+][\w.-]+)?$/u.test(version)) {
      return section("waiting", [...details, "Unable to confirm cua-driver version; check the executable."]);
    }
    details.push(`Version: ${version}.`);
    const report: unknown = JSON.parse(await run(command, ["doctor", "--json"]));
    if (!isRecord(report) || report.ok !== true) {
      return section("waiting", [...details, "cua-driver install/runtime checks are not ready. Run cua-driver doctor interactively."]);
    }
    if ((options.platform ?? process.platform) === "darwin") {
      const permissions: unknown = JSON.parse(await run(command, ["permissions", "status", "--json"]));
      if (!isRecord(permissions) || (permissions.status !== undefined && !["ok", "ready", "granted"].includes(String(permissions.status)))
        || permissions.daemon_running === false || permissions.accessibility !== true || permissions.screen_recording !== true
        || permissions.screen_recording_capturable === false) {
        return section("waiting", [...details, "CuaDriver daemon/Accessibility/Screen Recording readiness is not confirmed (unknown or pending). Run cua-driver permissions grant from an interactive session; check System Settings → Privacy & Security, then rerun doctor."]);
      }
    }
    return section("ok", details);
  } catch {
    return section("waiting", [...details, "cua-driver readiness probe failed, timed out, or returned unrecognized JSON. Run cua-driver doctor and permissions status interactively."]);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
