import { WEB_APPEARANCE_STARTUP_ENV } from "./appearance.js";
import { basename } from "node:path";

import { isBackgroundOperationalEnvName } from "../background/background-environment.js";
import { isLauncherRuntimePaths, installedLauncherLayout, WEB_LAUNCHD_LABEL } from "../launchd/launcher-paths.js";

import type { WebTheme } from "@mono-agent/web";

/**
 * Fresh-install bind for the CLI console commands. A pristine install binds
 * loopback; `--host <addr>` widens it explicitly, and `--share-tailnet` (macOS
 * managed start/restart) publishes an owned Tailscale Serve route. Installed
 * services keep whatever bind they were published with. The `@mono-agent/web`
 * library keeps its own independent default; this constant governs the CLI.
 */
export const DEFAULT_WEB_HOST = "127.0.0.1";
export const DEFAULT_WEB_PORT = 5050;
/** The CLI's historical wide bind: what a definition without `--host` used to run. */
export const LEGACY_DEFAULT_WEB_HOST = "0.0.0.0";

// Installed macOS launchers freeze these values and the bundled worker tail.
export const WEB_THEMES = ["evergreen", "ocean", "plum", "terracotta"] as const satisfies readonly WebTheme[];
export const DEFAULT_WEB_THEME: WebTheme = "evergreen";

// Mirrors WEB_CONSOLE_NAME_MAX_CHARACTERS in @mono-agent/web; declared locally so
// this module keeps a type-only dependency on the lazily loaded web package.
const WEB_CONSOLE_NAME_MAX_CHARACTERS = 80 satisfies typeof import("@mono-agent/web").WEB_CONSOLE_NAME_MAX_CHARACTERS;

/** True when `value` is one of the curated console themes. */
export function isWebTheme(value: unknown): value is WebTheme {
  return typeof value === "string" && (WEB_THEMES as readonly string[]).includes(value);
}

/** Reject labels the manifest, launchd argv, or launcher cannot carry faithfully. */
export function invalidWebConsoleName(value: string): string | undefined {
  if (/[\u0000-\u001f\u007f-\u009f\u2028-\u202e]/u.test(value)) {
    return "--name must not contain control characters, line separators, or bidirectional overrides.";
  }
  const name = value.trim();
  if (name.length === 0) return "--name must not be empty.";
  if ([...name].length > WEB_CONSOLE_NAME_MAX_CHARACTERS) {
    return `--name must be at most ${String(WEB_CONSOLE_NAME_MAX_CHARACTERS)} characters.`;
  }
  return undefined;
}

/** A persisted managed worker definition, recovered from a plist or systemd unit. */
export interface ManagedWebDefinition {
  readonly host: string;
  readonly port: number;
  readonly theme: WebTheme;
  readonly name?: string;
}

const MANAGED_WEB_OPTION_NAMES: readonly string[] = ["--host", "--port", "--theme", "--name"];

/**
 * `env -i` environment assignment as both builders write it
 * (`buildEnvironmentArguments` / `operationalEnvironment`).
 */
const MANAGED_WEB_ENVIRONMENT_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/u;

function managedWebEnvironmentEnd(argv: readonly string[]): number | undefined {
  if (argv[0] !== "/usr/bin/env" || argv[1] !== "-i") return undefined;
  let end = 2;
  while (end < argv.length && MANAGED_WEB_ENVIRONMENT_ASSIGNMENT.test(argv[end] ?? "")) end++;
  return end;
}

/** Read only launcher assignments, never user-provided data in worker arguments. */
export function managedWebEnvironmentValue(argv: readonly string[], name: string): string | undefined {
  const end = managedWebEnvironmentEnd(argv);
  if (end === undefined) return undefined;
  const prefix = `${name}=`;
  return argv.slice(2, end).find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
}

/** A launcher/entrypoint token: non-empty and not another option. */
function isPathToken(value: string | undefined): value is string {
  return value !== undefined && value.length > 0 && !value.startsWith("-");
}

/**
 * The Node executable the producers persist. Both builders write the binary
 * that is running the CLI (`process.execPath`): a system node, a version-manager
 * node, or the same binary recorded in the managed runtime layout. The install
 * directory and version are deliberately not part of the check.
 */
function isManagedNodePath(value: string | undefined): value is string {
  return isPathToken(value) && /^node(?:\.exe)?$/iu.test(basename(value));
}

/**
 * The CLI entrypoint the producers persist: the `bin.mono-agent` target
 * `dist/cli.js` from the running package, or its pinned copy under the managed
 * runtime's install root. Only the filename is checked, so install paths stay
 * independent.
 */
function isManagedCliPath(value: string | undefined): value is string {
  return isPathToken(value) && basename(value) === "cli.js";
}

/** One `--flag value` pair, unique per flag, with the value kept as opaque data. */
function readManagedOptionPairs(
  suffix: readonly string[],
): ReadonlyMap<string, string> | undefined {
  const values = new Map<string, string>();
  for (let index = 0; index < suffix.length; index += 2) {
    const flag = suffix[index];
    const value = suffix[index + 1];
    if (flag === undefined || value === undefined || !MANAGED_WEB_OPTION_NAMES.includes(flag)) return undefined;
    if (values.has(flag)) return undefined;
    values.set(flag, value);
  }
  return values;
}

/** Binds must be a single printable, non-flag token; the actual bind is proven by the worker. */
function isValidManagedBindHost(value: string): boolean {
  const host = value.trim();
  return host.length > 0
    && host === value
    && host.length <= 255
    && !host.startsWith("-")
    && !/[\u0000-\u0020\u007f]/u.test(host);
}

/**
 * Decode the managed `web run` invocation persisted by `buildWebLaunchdProgramArguments`
 * (macOS LaunchAgent) or `workerArgv` (Linux systemd unit).
 *
 * Returns `undefined` unless argv is `env -i [assignments] node [--] cli.js web run <options>`
 * — the exact shape both producers write, with one value per recognized option
 * and no unknown or duplicated token — so a caller can fail closed instead of
 * reinterpreting an unrelated command as an owned web definition. Three deliberate legacy omissions are preserved:
 * `--name` (pre-name definitions), `--theme` (pre-theme definitions; evergreen)
 * and `--host` (definitions written while the worker's own default was the
 * historical wide bind).
 */
export function decodeManagedWebDefinition(argv: readonly string[]): ManagedWebDefinition | undefined {
  // Both generated prefixes start with `env -i` (buildLaunchdProgramArguments /
  // workerArgv). The command is decoded only at this fixed boundary — never by
  // searching for marker tokens anywhere in argv — so option values such as a
  // console named `web` or `run` stay data.
  let index = managedWebEnvironmentEnd(argv);
  if (index === undefined) return undefined;
  // Node executable, then the optional Linux `--` separator, then the CLI
  // entrypoint. Filenames are validated (not merely token positions), so an
  // unrelated env-wrapped command cannot be reinterpreted as the worker.
  if (!isManagedNodePath(argv[index])) return undefined;
  index += 1;
  if (argv[index] === "--") index += 1;
  if (!isManagedCliPath(argv[index])) return undefined;
  index += 1;
  if (argv[index] !== "web" || argv[index + 1] !== "run") return undefined;
  index += 2;

  const values = readManagedOptionPairs(argv.slice(index));
  if (values === undefined) return undefined;

  const port = Number(values.get("--port"));
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) return undefined;
  const theme = values.get("--theme") ?? DEFAULT_WEB_THEME;
  if (!isWebTheme(theme)) return undefined;
  const host = values.get("--host") ?? LEGACY_DEFAULT_WEB_HOST;
  if (!isValidManagedBindHost(host)) return undefined;
  const name = values.get("--name");
  if (name !== undefined && invalidWebConsoleName(name) !== undefined) return undefined;
  return { host, port, theme, ...(name === undefined ? {} : { name }) };
}

export const MANAGED_WEB_WORKER_ENV = "MONO_AGENT_MANAGED_WEB_WORKER";
/** Non-operational additions frozen into the signed macOS launcher. */
export const MANAGED_LAUNCHD_WEB_ENV_NAMES = [
  MANAGED_WEB_WORKER_ENV, "MONO_AGENT_GLOBAL_TRACE_REGISTRY_DIR", "MONO_AGENT_WEB_ALLOWED_HOSTS", "MONO_AGENT_WEB_PUSH_SUBJECT", WEB_APPEARANCE_STARTUP_ENV,
] as const;

/** Keep historical bare definitions readable; require the current exact producer tail for bundles. */
export function decodeLaunchdWebWorker(argv: readonly string[], home: string) {
  const launcherPath = argv[0] === "/usr/bin/env" ? undefined : argv[0];
  const launcherLayout = launcherPath === undefined ? undefined : installedLauncherLayout(launcherPath, home, WEB_LAUNCHD_LABEL);
  if (launcherPath !== undefined && launcherLayout === undefined) return undefined;
  const args = launcherPath === undefined ? argv : argv.slice(1);
  const definition = decodeManagedWebDefinition(args);
  if (definition === undefined || args.some((arg) => /[\u0000-\u001f\u007f]/u.test(arg))) return undefined;
  let i = 2;
  let previous = "";
  let hasMarker = false;
  let hasPath = false;
  while (MANAGED_WEB_ENVIRONMENT_ASSIGNMENT.test(args[i] ?? "")) {
    const arg = args[i++]!;
    const name = arg.slice(0, arg.indexOf("="));
    if (launcherPath !== undefined && (name <= previous || (!isBackgroundOperationalEnvName(name)
      && !(MANAGED_LAUNCHD_WEB_ENV_NAMES as readonly string[]).includes(name)))) return undefined;
    previous = name;
    if (arg === `${MANAGED_WEB_WORKER_ENV}=1`) hasMarker = true;
    if (name === "PATH" && arg !== "PATH=") hasPath = true;
  }
  const nodePath = args[i]!;
  const cliPath = args[i + 1]!;
  if (launcherPath !== undefined && (!hasMarker || !hasPath || !isLauncherRuntimePaths(home, nodePath, cliPath)
    || args[i + 2] !== "web" || args[i + 3] !== "run" || args[i + 4] !== "--host"
    || args[i + 6] !== "--port" || args[i + 7] !== String(definition.port) || args[i + 8] !== "--theme"
    || (args.length !== i + 10 && (args.length !== i + 12 || args[i + 10] !== "--name")))) return undefined;
  return { definition, nodePath, cliPath, ...(launcherPath === undefined || launcherLayout === undefined ? {} : { launcherPath, launcherLayout }) };
}
