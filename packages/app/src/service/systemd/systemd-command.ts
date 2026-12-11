import { inspectConsoleAppearance, managedAppearanceStartup, WEB_APPEARANCE_STARTUP_ENV } from "../web/appearance.js";
import { managedWebPaths } from "../web/web-maintenance-paths.js";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { listTraceSources } from "@mono-agent/observability";
import type { TraceSourceListItem } from "@mono-agent/observability";

import { canonicalBackgroundConfigPath, resolveInstanceTarget } from "../background/target.js";
import {
  selectSystemdBackgroundOperationalEnvironment,
  SYSTEMD_BACKGROUND_WORKER_ENV,
} from "../background/background-environment.js";
import {
  captureBackgroundSnapshot,
  encodeBackgroundSnapshot,
  loadDurableBackgroundEnvironment,
} from "../background/background-snapshot.js";
import type { ParsedCliArgs } from "../../cli/cli-args.js";
import { credentialFenceBlocksManagedStart, credentialStartupRefusal } from "../../setup/channel-credential-fence.js";
import { ensureStartable } from "../start-preflight.js";
import { hasCompletedManagedStartup } from "../managed-runtime/managed-startup.js";
import {
  inspectSystemd, isSystemdUserManagerUnavailable, readSystemdDefinition, startSystemd, stopSystemd, systemdLogs,
  systemdUnitName, withSystemdLock, SYSTEMD_WEB_IDENTITY,
} from "./systemd.js";
import type { SystemdDefinition, SystemdDeps, SystemdService } from "./systemd.js";
import type { RunWebCommandOptions } from "../web/types.js";
import * as ui from "../../cli/ui.js";
import {
  DEFAULT_WEB_HOST,
  DEFAULT_WEB_PORT,
  DEFAULT_WEB_THEME,
  decodeManagedWebDefinition,
  managedWebEnvironmentValue,
  LEGACY_DEFAULT_WEB_HOST,
} from "../web/web-service-definition.js";

const cliPath = fileURLToPath(new URL("../../cli.js", import.meta.url));
type Action = "start" | "restart" | "stop" | "status" | "logs";

// Shared with the macOS lifecycle: a pristine install binds loopback, and a
// legacy unit published without --host keeps its historical wide bind.
const FRESH_WEB_HOST = DEFAULT_WEB_HOST;
const LEGACY_WEB_HOST = LEGACY_DEFAULT_WEB_HOST;

/** Clear the systemd manager's ambient environment; provider settings come from dotenv. */
function workerArgv(args: readonly string[], environment: Readonly<Record<string, string>>): readonly string[] {
  return ["/usr/bin/env", "-i", ...Object.entries(environment).map(([key, value]) => `${key}=${value}`), process.execPath, "--", cliPath, ...args];
}

function operationalEnvironment(env: Record<string, string | undefined>): Record<string, string> {
  return {
    ...selectSystemdBackgroundOperationalEnvironment(env),
  };
}

function statusFields(identity: string, service: SystemdService, ready: boolean) {
  return { backend: "systemd-user", unit: systemdUnitName(identity), runtime: "dev (unmanaged)", ...service, ready } as const;
}

function report(identity: string, service: SystemdService, ready: boolean, deps: SystemdDeps): void {
  const status = statusFields(identity, service, ready);
  (deps.stdout ?? process.stdout).write(
    `${status.unit}: ${service.activeState}/${service.subState}; PID ${service.pid}; ready ${ready ? "yes" : "no"}\nRuntime: dev (unmanaged)\nStarted: ${service.startedAt || "—"}; boot enabled: ${service.enabled ? "yes" : "no"}\n`,
  );
}

function reportAgentJson(identity: string, installed: boolean, service: SystemdService, ready: boolean, deps: SystemdDeps): void {
  const status = { backend: "systemd-user", unit: systemdUnitName(identity), runtime: "dev (unmanaged)", ...service, ready };
  const present = installed || service.loadState !== "not-found";
  (deps.stdout ?? process.stdout).write(`${JSON.stringify({
    ok: ready,
    instance: present ? {
      pid: service.pid > 0 ? service.pid : null,
      health: ready ? "running" : service.activeState === "failed" ? "crashed" : "stopped",
      status: service.activeState,
      configPath: identity,
      startedAt: service.startedAt,
    } : null,
    others: [],
    ...status,
  })}\n`);
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export async function runSystemdAgentCommand(
  args: ParsedCliArgs, action: Action, env: Record<string, string | undefined>, deps: SystemdDeps = {},
): Promise<number> {
  const stderr = deps.stderr ?? process.stderr;
  try {
    const identity = await canonicalBackgroundConfigPath(process.cwd(), args.configPath);
    if (action === "logs") return await systemdLogs(identity, args.follow, args.lines ?? 200, deps);
    if (action === "stop") {
      await withSystemdLock(identity, deps, () => stopSystemd(identity, deps));
      (deps.stdout ?? process.stdout).write(`${systemdUnitName(identity)} stopped and removed.\n`);
      return 0;
    }
    const heldByCredentialSetup = async (command: "start" | "restart") => {
      if (!await credentialFenceBlocksManagedStart(identity, command, async () => {
        const service = await inspectSystemd(identity, deps);
        return service.loadState === "not-found" && service.activeState === "inactive" && service.pid === 0;
      })) return false;
      stderr.write(ui.errorLine(await credentialStartupRefusal(identity, command)));
      return true;
    };
    if ((action === "start" || action === "restart") && await heldByCredentialSetup(action)) return 1;
    if (action === "restart" && args.clearSessions) {
      throw new Error("Linux restart --clear-sessions is not supported yet. No service or conversation state was changed.");
    }
    // Read the installed cwd/env-file when inspecting or restarting from another directory.
    const installed = await readSystemdDefinition(identity, deps);
    const cwd = installed?.cwd ?? await realpath(process.cwd());
    const envIndex = installed?.argv.indexOf("--env-file") ?? -1;
    const envFile = args.envFile === undefined
      ? (envIndex >= 0 ? installed?.argv[envIndex + 1] : undefined) ?? resolve(cwd, ".env")
      : resolve(process.cwd(), args.envFile);
    const environment = operationalEnvironment(env);
    if (action === "status") {
      const service = await inspectSystemd(identity, deps);
      let healthy = false;
      if (installed && service.activeState === "active" && service.pid > 0) {
        try {
          const effective = { ...await loadDurableBackgroundEnvironment({ cwd, envFile, operationalEnvironment: environment }), ...environment };
          const target = await resolveInstanceTarget({ args: { configPath: identity, envFile }, env: effective, cwd, cliPath });
          const traces = await listTraceSources({ registryDir: target.registryDir, staleAfterMs: target.staleAfterMs });
          healthy = traces.sources.some((source) => source.configPath === identity && source.pid === service.pid && sourceReady(source));
        } catch {
          stderr.write("Service state is available, but config/trace readiness could not be read. Inspect validate and logs.\n");
        }
      }
      if (args.json === true) reportAgentJson(identity, installed !== undefined, service, healthy, deps);
      else report(identity, service, healthy, deps);
      return healthy ? 0 : 1;
    }
    const effective = { ...await loadDurableBackgroundEnvironment({ cwd, envFile, operationalEnvironment: environment }), ...environment };
    const target = await resolveInstanceTarget({ args: { configPath: identity, envFile }, env: effective, cwd, cliPath });
    const ready = async (service: SystemdService): Promise<boolean> => {
      const result = await listTraceSources({ registryDir: target.registryDir, staleAfterMs: target.staleAfterMs });
      return result.sources.some((source) => source.configPath === identity && source.pid === service.pid && sourceReady(source));
    };
    const preflight = await ensureStartable(args, effective, { cwd, configPath: identity });
    if (!preflight.ok) {
      stderr.write(preflight.kind === "missing-config" ? `No config at ${identity}. Run mono-agent init.\n`
        : `Cannot start: ${preflight.report.sections.filter((section) => section.status === "error").map((section) => `${section.label}: ${section.details.join("; ")}`).join("\n")}\n`);
      return preflight.code;
    }
    let expectedBackgroundSnapshot: string;
    try {
      expectedBackgroundSnapshot = encodeBackgroundSnapshot(await captureBackgroundSnapshot({
        cwd,
        configPath: identity,
        envFile,
        env: effective,
        operationalEnvironmentPolicy: "systemd",
      }));
    } catch (error) {
      throw new Error(
        `Cannot capture the selected dotenv snapshot: ${error instanceof Error ? error.message : String(error)} `
        + "Unset conflicting exported values or align them with the selected env file, then retry; no unit changes were made.",
      );
    }
    const definition: SystemdDefinition = { identity, cwd, environment: {}, argv: workerArgv([
      "start", "--foreground", "--config", identity, "--env-file", envFile,
      "--expected-background-snapshot", expectedBackgroundSnapshot,
    ], { ...environment, [SYSTEMD_BACKGROUND_WORKER_ENV]: "1" }) };
    const started = await withSystemdLock(identity, deps, async () => {
      if (await heldByCredentialSetup(action)) return false;
      // The foreground singleton lease is the final guard; fail before installing a unit when a live trace is already present.
      const current = await inspectSystemd(identity, deps);
      const traces = await listTraceSources({ registryDir: target.registryDir, staleAfterMs: target.staleAfterMs });
      const isAlive = deps.isAlive ?? processIsAlive;
      if (traces.sources.some((source) => source.configPath === identity && source.health === "running"
        && source.pid !== undefined && source.pid > 0 && source.pid !== current.pid && isAlive(source.pid))) {
        throw new Error("Another supervisor or foreground worker already runs this config. Stop it explicitly before installing a Mono systemd service.");
      }
      await startSystemd(definition, action === "restart", ready, deps);
      return true;
    });
    if (!started) return 1;
    report(identity, await inspectSystemd(identity, deps), true, deps);
    return 0;
  } catch (error) {
    stderr.write(`Linux lifecycle: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

function sourceReady(source: TraceSourceListItem): boolean {
  if (source.health !== "running" || !hasCompletedManagedStartup(source) || source.memoryHealth?.status === "unhealthy") return false;
  const channels = source.metadata?.channels;
  return !channels || typeof channels !== "object" || !Object.values(channels).some((channel) =>
    channel !== null && typeof channel === "object" && (channel as { kind?: string }).kind === "failed");
}

export async function runSystemdWebCommand(options: RunWebCommandOptions, deps: SystemdDeps = {}): Promise<number> {
  const identity = SYSTEMD_WEB_IDENTITY;
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const action = options.positionals[0] ?? "status";
  try {
    if (action === "logs") return await systemdLogs(identity, options.follow === true, options.lines ?? 200, deps);
    if (action === "stop") {
      await withSystemdLock(identity, deps, () => stopSystemd(identity, deps));
      stdout.write("Web systemd service stopped and removed; conversation data and external HTTPS routes retained.\n");
      return 0;
    }
    const installed = await readSystemdDefinition(identity, deps);
    // Validate the installed unit with the same decoder the macOS lifecycle
    // uses: a syntactically present unit whose invocation or option values are
    // not a recognized managed web definition must fail before any mutation
    // instead of being republished from half-parsed values (F6).
    const installedDefinition = installed === undefined ? undefined : decodeManagedWebDefinition(installed.argv);
    const definitionUnknown = installed !== undefined && installedDefinition === undefined;
    const host = options.loopback
      ? "127.0.0.1"
      : options.host ?? installedDefinition?.host ?? (installed === undefined ? FRESH_WEB_HOST : LEGACY_WEB_HOST);
    const port = options.port ?? installedDefinition?.port ?? DEFAULT_WEB_PORT;
    const theme = options.theme ?? installedDefinition?.theme ?? DEFAULT_WEB_THEME;
    // No default: an absent name means the worker falls back to the machine hostname.
    let consoleName = installedDefinition?.name;
    if (options.name !== undefined) {
      const requestedName = options.name.trim();
      consoleName = requestedName === "-" ? undefined : requestedName;
    }
    const probeHost = host === "0.0.0.0" ? "127.0.0.1" : host === "::" || host === "[::]" ? "[::1]" : host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
    const url = `http://${probeHost}:${port}/`;
    const { webHealthcheck } = await import("../web/health.js");
    const ready = async () => await webHealthcheck(`${url}healthz`);
    const { stateDir } = managedWebPaths(deps.homeDir);
    if (action === "status") {
      const service = await inspectSystemd(identity, deps);
      const saved = await inspectConsoleAppearance(stateDir).then((value) => value?.appearance, () => null);
      const effectiveTheme = saved === null ? null : saved?.theme ?? theme;
      const effectiveName = saved === undefined ? consoleName : saved?.name;
      // An unreadable definition stays unknown: it is never probed as if it
      // were the fresh default.
      const healthy = !definitionUnknown && service.activeState === "active" && service.pid > 0 && await ready();
      const code = definitionUnknown ? 1 : options.positionals.length === 0 ? 0 : healthy ? 0 : 1;
      if (options.json === true) {
        stdout.write(`${JSON.stringify({
          ok: code === 0,
          action: "status",
          listener: definitionUnknown
            ? { host: null, port: null, url: null, source: "unknown", provenRunning: false }
            : {
                host,
                port,
                url,
                source: installed === undefined ? "fresh default" : "installed unit",
                provenRunning: service.activeState === "active" && service.pid > 0 && healthy,
              },
          console: { theme: effectiveTheme, name: effectiveName ?? null,
            ...(saved?.monogram === undefined ? {} : { monogram: saved.monogram }),
            ...(saved === null ? { appearanceError: "Saved console appearance is unavailable." } : {}) },
          service: {
            state: service.activeState ?? "unknown",
            pid: service.pid > 0 ? service.pid : null,
            healthy,
          },
          authentication: "none",
          ownedTailscaleRoute: { state: "not-managed", detail: "Linux HTTPS routes are externally managed" },
          definitionError: definitionUnknown
            ? "the installed systemd unit is not a recognized managed web definition"
            : null,
          note: "other proxies and routes are not inspected; network reachability is the access boundary",
        }, null, 2)}\n`);
        return code;
      }
      report(identity, service, healthy, deps);
      if (definitionUnknown) {
        stdout.write(ui.errorLine(
          "The installed systemd web unit is not a recognized managed web definition; the effective listener is unknown and was not probed.",
        ));
      } else {
        stdout.write(`Web: ${url}\nTheme: ${effectiveTheme ?? "saved appearance unavailable"}\nName: ${saved === null ? "saved appearance unavailable" : effectiveName ?? "— (machine hostname)"}\nHTTPS routes: externally managed; inspect tailscale serve status.\n`);
      }
      return code;
    }
    if (definitionUnknown) {
      throw new Error(
        "Refusing to change the installed web unit because its definition is not a recognized managed web invocation; nothing was changed.",
      );
    }
    if (action !== "start" && action !== "restart") throw new Error(`Unsupported systemd web action: ${action}`);
    const environment = operationalEnvironment(options.env);
    const previousAllowed = managedWebEnvironmentValue(installed?.argv ?? [], "MONO_AGENT_WEB_ALLOWED_HOSTS");
    const allowed = options.env.MONO_AGENT_WEB_ALLOWED_HOSTS ?? previousAllowed;
    if (allowed !== undefined) environment.MONO_AGENT_WEB_ALLOWED_HOSTS = allowed;
    await withSystemdLock(identity, deps, async () => {
      const service = await inspectSystemd(identity, deps);
      if (action === "start" && service.activeState === "active" && (options.theme !== undefined || options.name !== undefined)) {
        throw new Error("mono-agent web is already managed by systemd; use `mono-agent web restart` with your appearance flags, or use Settings → Console appearance.");
      }
      const ownedServiceMayAnswer = installedDefinition !== undefined && service.pid > 0 && installedDefinition.port === port;
      if (!ownedServiceMayAnswer && await ready()) throw new Error("A web console already answers at this address. Stop its existing supervisor before installing this service.");
      if (action === "start" && service.activeState === "active") {
        // Keep an idempotent start byte-for-byte identical, including on legacy units.
        const existingIntent = managedWebEnvironmentValue(installed?.argv ?? [], WEB_APPEARANCE_STARTUP_ENV);
        if (existingIntent !== undefined) environment[WEB_APPEARANCE_STARTUP_ENV] = existingIntent;
      } else {
        environment[WEB_APPEARANCE_STARTUP_ENV] = await managedAppearanceStartup(stateDir, options);
      }
      const definition: SystemdDefinition = { identity, cwd: deps.homeDir ?? homedir(), environment: {},
        argv: workerArgv([
          "web", "run", "--host", host, "--port", String(port), "--theme", theme,
          ...(consoleName === undefined ? [] : ["--name", consoleName]),
        ], environment) };
      await startSystemd(definition, action === "restart", ready, deps);
    });
    stdout.write(`Web ready: ${url}\nRuntime: dev (unmanaged); logs: mono-agent web logs\nHTTPS routes remain externally managed on Linux.\n`);
    return 0;
  } catch (error) {
    if (action === "status" && isSystemdUserManagerUnavailable(error)) throw error;
    stderr.write(`Linux web lifecycle: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}
