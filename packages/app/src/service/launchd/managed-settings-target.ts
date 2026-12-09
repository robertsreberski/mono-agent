import { createHash } from "node:crypto";
import { dirname, isAbsolute, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { managedLaunchdLogMaintenanceEnvironment } from "../background/target.js";
import { readManagedRuntimeUpdateCapabilities } from "../managed-runtime/managed-runtime-maintenance-entry.js";
import {
  buildLaunchdMaintenanceProgramArguments, deriveLaunchdMaintenanceLabel, INTERNAL_LAUNCHD_LOG_MAINTENANCE_COMMAND,
  launchdMaintenanceCalendarMinute, launchdMaintenanceEntrypointPathForCli, readLaunchdArguments, readLaunchdField, serviceTarget,
  type LaunchctlRunner, type LaunchdManagedWorkerDefinition,
} from "./launchd.js";
import type { BackgroundLifecycleTarget } from "./launchd-lifecycle-lock.js";

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const refusal = () => new Error("Managed settings restart target could not be verified.");

/** Inspect the cached helper, anchored to the loaded worker's attested runtime, not the plist on disk. */
export async function inspectManagedSettingsTarget(input: {
  readonly target: BackgroundLifecycleTarget;
  readonly definition: LaunchdManagedWorkerDefinition;
  readonly runner: LaunchctlRunner;
  readonly uid: number;
  readonly signal: AbortSignal;
}) {
  const { target, definition, runner, uid, signal } = input;
  signal.throwIfAborted();
  const label = deriveLaunchdMaintenanceLabel(target.label);
  const cwd = dirname(target.paths.logDir);
  const entry = launchdMaintenanceEntrypointPathForCli(definition.cliPath);
  const launchProof = definition.expectedManagedRuntimeLaunch;
  const cached = await runner(["print", serviceTarget(label, uid)]);
  const args = readLaunchdArguments(cached.stdout);
  const command = args?.indexOf(INTERNAL_LAUNCHD_LOG_MAINTENANCE_COMMAND) ?? -1;
  const controller = args?.[command + 4];
  const agentPath = definition.environment.PATH;
  const plist = resolve(target.paths.launchAgentsDir, `${label}.plist`);
  if (cached.code !== 0 || command < 4 || controller === undefined || !isAbsolute(controller) || resolve(controller) !== controller
    || readLaunchdField(cached.stdout, "path") !== plist || readLaunchdField(cached.stdout, "working directory") !== cwd
    || readLaunchdField(cached.stdout, "program") !== "/usr/bin/env" || agentPath === undefined
    || !isDeepStrictEqual(args, buildLaunchdMaintenanceProgramArguments({
      label, cwd, cliPath: entry, nodePath: definition.nodePath, configPath: definition.configPath,
      controllerCliPath: controller, agentCwd: definition.cwd, agentPath, expectedManagedRuntimeLaunch: launchProof,
      ...(definition.envFile === undefined ? {} : { envFile: definition.envFile }),
      environment: managedLaunchdLogMaintenanceEnvironment(definition.environment), calendarMinute: launchdMaintenanceCalendarMinute(target.label),
    }))) throw refusal();
  const capabilities = await readManagedRuntimeUpdateCapabilities({ currentEntrypointPath: entry, launchProof, signal, controllerCliPath: controller });
  // Older pinned helpers cannot protect this operation from unattended replacement.
  if (!capabilities.includes("managed-settings-operation-1")) throw refusal();
  return { definitionDigest: digest(definition), runtimeDigest: digest(launchProof), helperDigest: digest([plist, cwd, args]) };
}
