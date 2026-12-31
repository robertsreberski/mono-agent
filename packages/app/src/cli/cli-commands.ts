#!/usr/bin/env node
import { resolveValidateContext } from "./validate-context.js";
// Internal command implementation; `cli.ts` remains the stable public/bin facade.
import { resolve } from "node:path";
import process from "node:process";
import {
  MANAGED_BACKGROUND_WORKER_ENV,
  SYSTEMD_BACKGROUND_WORKER_ENV,
  sanitizeManagedBackgroundWorkerEnvironment,
} from "../service/background/background-environment.js";
import { readCliDotenvFile } from "../service/background/source-inputs.js";
import { loadCliEnvFile, parseCliArgs } from "./cli-args.js";
import type { ParsedCliArgs } from "./cli-args.js";

import { monoAgentVersion, renderHelp, renderHelpTopic, renderMemorySubcommandHelp } from "./cli-help.js";

import { runInstallSkill } from "./commands/cli-install-skill-command.js";
import { runConfig, runPresets, runValidate } from "./commands/cli-validate-config-command.js";

import { runAuth } from "./commands/auth.js";
import { runInit } from "./commands/cli-init-command.js";

import {
  runBackgroundCommand,
  runLaunchdLogMaintenanceCommand,
  runStart,
} from "./commands/cli-background-command.js";

import { runRunsCommand } from "./commands/cli-runs-command.js";
import { isRunInspectionInvocation, writeRunInspectionUsageFailure } from "../diagnostics/run-inspection.js";
import {
  INTERNAL_LAUNCHD_LOG_MAINTENANCE_COMMAND,
  INTERNAL_WEB_LOG_MAINTENANCE_COMMAND,
  MANAGED_LAUNCHD_LOG_MAINTENANCE_ENV,
  MANAGED_WEB_LOG_MAINTENANCE_ENV,
} from "../service/launchd/launchd.js";
import { sanitizeManagedLaunchdLogMaintenanceEnvironment } from "../service/launchd/managed-launchd-maintenance-environment.js";
import { sanitizeManagedWebLogMaintenanceEnvironment } from "../service/launchd/managed-web-maintenance-environment.js";
import { runSandboxCommand } from "./commands/cli-sandbox-command.js";

import * as ui from "./ui.js";

export async function runCli(argv: readonly string[], startedAt = performance.now()): Promise<number> {
  if (argv[0] === "preflight") {
    const { runHostPreflight } = await import("./commands/cli-host-preflight-command.js");
    return runHostPreflight(argv.slice(1));
  }
  let args: ParsedCliArgs;
  try {
    args = parseCliArgs(argv);
  } catch (error) {
    if (argv[0] === "bridge" && argv[1] === "context") {
      process.stdout.write("{}\n");
      return 0;
    }
    if (isRunInspectionInvocation(argv)) {
      writeRunInspectionUsageFailure(argv.includes("--json"));
      return 2;
    }
    if (argv[0] === "memory" && argv.includes("adopt-replay")) {
      const { writeReplayAdoptionCliFailure } = await import("./commands/memory/replay-failure.js");
      writeReplayAdoptionCliFailure(argv.includes("--json"), "replay_adoption_usage");
      return 2;
    }
    if (argv[0] === "memory" && argv.includes("forget")) {
      const { writeMemoryForgetFailure } = await import("./commands/memory/forget-failure.js");
      const operationIndex = argv.indexOf("forget") + 1;
      writeMemoryForgetFailure(argv.includes("--json"), argv[operationIndex] ?? "unknown", "forget_usage");
      return 2;
    }
    if (argv[0] === "memory" && argv.includes("--json")) {
      process.stdout.write(`${JSON.stringify({ operation: "memory", status: "failed", code: "memory_usage", reason: "Invalid memory command arguments." })}\n`);
      return 2;
    }
    process.stderr.write(ui.errorLine(error instanceof Error ? error.message : String(error)));
    if (argv[0] !== "bridge" || argv[1] !== "mcp") process.stdout.write(`\n${renderHelp()}`);
    return 2;
  }

  const managedWebLogMaintenance =
    args.command === INTERNAL_WEB_LOG_MAINTENANCE_COMMAND
    && process.env[MANAGED_WEB_LOG_MAINTENANCE_ENV] === "1"
    && process.env[MANAGED_LAUNCHD_LOG_MAINTENANCE_ENV] !== "1";
  if (args.command === INTERNAL_WEB_LOG_MAINTENANCE_COMMAND) {
    if (!managedWebLogMaintenance
      || args.expectedManagedRuntimeLaunch === undefined
      || args.expectedWebPlistIdentity === undefined) {
      process.stderr.write(ui.errorLine("The web log maintenance command is reserved for its exact managed LaunchAgent."));
      return 2;
    }
    sanitizeManagedWebLogMaintenanceEnvironment(process.env);
    const { runWebLogMaintenanceCommand } = await import("../service/web/web-log-maintenance.js");
    return await runWebLogMaintenanceCommand({
      expectedManagedRuntimeLaunch: args.expectedManagedRuntimeLaunch,
      expectedWebPlistIdentity: args.expectedWebPlistIdentity,
    });
  }
  if (process.env[MANAGED_WEB_LOG_MAINTENANCE_ENV] === "1") {
    process.stderr.write(ui.errorLine("The managed web-maintenance marker cannot authorize another CLI command."));
    return 2;
  }

  const managedLaunchdLogMaintenance =
    args.command === INTERNAL_LAUNCHD_LOG_MAINTENANCE_COMMAND
    && process.env[MANAGED_LAUNCHD_LOG_MAINTENANCE_ENV] === "1"
    && process.env[MANAGED_WEB_LOG_MAINTENANCE_ENV] !== "1";
  if (args.command === INTERNAL_LAUNCHD_LOG_MAINTENANCE_COMMAND) {
    if (!managedLaunchdLogMaintenance) {
      process.stderr.write(ui.errorLine("The launchd log maintenance command is reserved for its managed LaunchAgent."));
      return 2;
    }
    sanitizeManagedLaunchdLogMaintenanceEnvironment(process.env);
    return await runLaunchdLogMaintenanceCommand(args);
  }
  if (process.env[MANAGED_LAUNCHD_LOG_MAINTENANCE_ENV] === "1") {
    process.stderr.write(ui.errorLine("The managed log-maintenance marker cannot authorize another CLI command."));
    return 2;
  }

  // Only an exact internal foreground-worker shape may honor either lifecycle
  // marker. A stray global variable must not authorize snapshot transport on an
  // unrelated command, and the launchd and systemd paths stay mutually exclusive.
  const foregroundWorkerShape = args.command === "start" && args.foreground;
  const managedBackgroundWorker = foregroundWorkerShape
    && process.env[MANAGED_BACKGROUND_WORKER_ENV] === "1"
    && process.env[SYSTEMD_BACKGROUND_WORKER_ENV] !== "1";
  const systemdBackgroundWorker = foregroundWorkerShape
    && process.env[SYSTEMD_BACKGROUND_WORKER_ENV] === "1"
    && process.env[MANAGED_BACKGROUND_WORKER_ENV] !== "1";
  if (args.expectedBackgroundSnapshot !== undefined && !managedBackgroundWorker && !systemdBackgroundWorker) {
    process.stderr.write(ui.errorLine("--expected-background-snapshot is reserved for an installed background worker."));
    return 2;
  }
  if (args.expectedManagedRuntimeLaunch !== undefined && !managedBackgroundWorker && !managedWebLogMaintenance) {
    process.stderr.write(ui.errorLine("--expected-managed-runtime-launch is reserved for the managed LaunchAgent worker."));
    return 2;
  }
  if (args.expectedWebPlistIdentity !== undefined && !managedWebLogMaintenance) {
    process.stderr.write(ui.errorLine("--expected-web-plist-identity is reserved for the managed web-maintenance LaunchAgent."));
    return 2;
  }
  if (managedBackgroundWorker) {
    sanitizeManagedBackgroundWorkerEnvironment(process.env);
  }

  if (args.command === "memory"
    && args.positionals[0] === "adopt-replay"
    && hasUnsupportedReplayAdoptionFlag(argv)) {
    const { writeReplayAdoptionCliFailure } = await import("./commands/memory/replay-failure.js");
    writeReplayAdoptionCliFailure(args.json === true, "replay_adoption_usage");
    return 2;
  }
  if (args.command === "memory"
    && args.positionals[0] === "forget"
    && hasUnsupportedMemoryForgetFlag(argv)) {
    const { writeMemoryForgetFailure } = await import("./commands/memory/forget-failure.js");
    writeMemoryForgetFailure(args.json === true, args.positionals[1] ?? "unknown", "forget_usage");
    return 2;
  }

  // The retired renderer topic must remain side-effect free. Keep this after the
  // managed-maintenance authorization guards, but before dotenv/config loading.
  if (args.command === "help" && args.positionals[0] === "tui") {
    const result = renderHelpTopic("tui");
    if (result.ok) {
      process.stdout.write(result.text);
      return 0;
    }
  }

  if (args.command === "config" && args.positionals[0] === "migrate") {
    const { runConfigMigration } = await import("./commands/cli-config-migration.js");
    return runConfigMigration(args);
  }
  const invocationCwd = process.cwd();
  // Capture the exported shell before dotenv loading. Guided init retains only
  // worker-operational values and reports shell/background credential drift;
  // normal CLI commands still get the established shell-over-dotenv precedence.
  const shellEnv = { ...process.env };
  const envFilePath = args.command === "validate"
    ? resolveValidateContext(args, invocationCwd).envFilePath
    : resolve(invocationCwd, args.envFile ?? ".env");
  let dotenvEnv: Record<string, string> = {};
  if (args.command === "init") {
    try {
      dotenvEnv = await readCliDotenvFile(envFilePath);
    } catch (error) {
      process.stderr.write(ui.errorLine(
        `Cannot read ${envFilePath}: ${error instanceof Error ? error.message : String(error)}`,
      ));
      return 1;
    }
  }
  // The machine-wide web console is not an agent/config consumer. In
  // particular, its managed `web run` worker must never ingest an arbitrary
  // .env from whichever directory invoked the controller.
  // Managed workers must first wait for runtime publication and verify the
  // finalized closure. Their foreground entrypoint loads dotenv immediately
  // after that barrier, before snapshot materialization.
  if (shouldLoadCommandDotenv(args.command) && !managedBackgroundWorker) loadCliEnvFile(envFilePath);

  switch (args.command) {
    case "help": {
      const topic = args.positionals[0];
      if (topic === "memory" && args.positionals.length > 1) {
        const usage = renderMemorySubcommandHelp(args.positionals.slice(1));
        if (usage !== undefined) { process.stdout.write(usage); return 0; }
        process.stderr.write(ui.errorLine("Unknown memory help topic."));
        return 2;
      }
      if (topic === undefined) {
        process.stdout.write(renderHelp());
        return 0;
      }
      const result = renderHelpTopic(topic);
      if (result.ok) {
        process.stdout.write(result.text);
        return 0;
      }
      process.stderr.write(ui.errorLine(result.message));
      return 2;
    }
    case "version":
      process.stdout.write(`mono-agent ${monoAgentVersion()}\n`);
      return 0;
    case "init":
      return await runInit(args, { shellEnv, dotenvEnv, dotenvPath: envFilePath });
    case "web-control": {
      const { createHostWebRequestCoordinator } = await import("../host/web-request-coordinator.js");
      const action = args.positionals[0] ?? "status";
      if (args.positionals.length > 1 || !["status", "reset"].includes(action)) throw new Error("Usage: mono-agent web-control [status|reset] [--json]");
      const coordinator = createHostWebRequestCoordinator();
      if (action === "reset") await coordinator.reset();
      const result = { ok: true, action, state: await coordinator.inspect() };
      process.stdout.write(JSON.stringify(result, null, args.json ? undefined : 2) + "\n");
      return 0;
    }
    case "preflight": {
      const { runHostPreflight } = await import("./commands/cli-host-preflight-command.js");
      return runHostPreflight(argv.slice(1));
    }
    case "validate":
      return await runValidate(args);
    case "auth":
      return await runAuth(args);
    case "sandbox":
      return await runSandboxCommand(args);
    case "config":
      return await runConfig(args);
    case "presets":
      return runPresets(args);
    case "start":
      return await runStart(args, undefined, managedBackgroundWorker, systemdBackgroundWorker);
    case "reconcile-credentials": {
      if (argv.length !== 5 || argv[1] !== "--config" || argv[3] !== "--card" || args.configPath === undefined || args.credentialCard === undefined) {
        process.stderr.write("Usage: mono-agent reconcile-credentials --config <path> --card <telegram|slack|webhook|openai-api>\n");
        return 2;
      }
      const { runReconcileCredentials } = await import("./commands/cli-reconcile-credentials-command.js");
      return await runReconcileCredentials(args.configPath, args.credentialCard);
    }
    case "restore-settings": {
      if (argv.length !== 3 || argv[1] !== "--config" || args.configPath === undefined) {
        process.stderr.write("Usage: mono-agent restore-settings --config <path>\n");
        return 2;
      }
      const { runRestoreSettings } = await import("./commands/cli-restore-settings-command.js");
      return await runRestoreSettings(args.configPath);
    }
    case "restart":
    case "stop":
    case "status":
    case "logs":
      return await runBackgroundCommand(args, args.command);
    case "web": {
      // Lazy import: assistant-ui and the persistent web store load only on demand.
      const { runWebCommand } = await import("./commands/web-command.js");
      return await runWebCommand({
        positionals: args.positionals,
        env: process.env,
        ...(args.host === undefined ? {} : { host: args.host }),
        ...(args.port === undefined ? {} : { port: args.port }),
        ...(args.theme === undefined ? {} : { theme: args.theme }),
        ...(args.name === undefined ? {} : { name: args.name }),
        ...(args.loopback === true ? { loopback: true } : {}),
        ...(args.shareTailnet === true ? { shareTailnet: true } : {}),
        ...(args.json === true ? { json: true } : {}),
        ...(args.follow === true ? { follow: true } : {}),
        ...(args.lines === undefined ? {} : { lines: args.lines }),
        ...(args.all === true ? { all: true } : {}),
        ...(args.yes === true ? { yes: true } : {}),
        ...(args.dryRun === true ? { dryRun: true } : {}),
        ...(args.date === undefined ? {} : { date: args.date }),
        ...(args.days === undefined ? {} : { days: args.days }),
      });
    }
    case "harness": {
      const { runHarnessSync } = await import("./commands/harness-sync-command.js");
      return await runHarnessSync(invocationCwd, args.configPath, args.force);
    }
    case "bridge": {
      if (args.positionals[0] === "mcp") {
        const { runHarnessMcpBridge } = await import("./commands/harness-bridge-command.js");
        return await runHarnessMcpBridge(resolve(invocationCwd, args.configPath ?? "mono-agent.config.json"));
      }
      if (args.positionals[0] === "context") {
        try {
          const { runAntigravityContext } = await import("./commands/harness-bridge-command.js");
          return await runAntigravityContext(invocationCwd, args.configPath, startedAt);
        } catch {
          process.stdout.write("{}\n");
          return 0;
        }
      }
      if (args.discover === true) {
        const { runAcpDiscovery } = await import("./commands/acp-discovery-command.js");
        return await runAcpDiscovery({ env: process.env });
      }
      const { runAcpBridge } = await import("../acp/acp-bridge.js");
      return await runAcpBridge({
        sourceId: args.sourceId as string,
        ...(args.requireToolEnvironment === true ? { requireToolEnvironment: true } : {}),
        env: process.env,
      });
    }
    case "update": {
      const { runUpdateCommand } = await import("./commands/update-command.js");
      return await runUpdateCommand(args.positionals);
    }
    case "install-skill":
      return await runInstallSkill(args);
    case "continuations": {
      const { runContinuationCommand } = await import("./commands/continuation-command.js");
      return await runContinuationCommand({
        cwd: process.cwd(),
        configPath: resolve(process.cwd(), args.configPath ?? "mono-agent.config.json"),
        env: process.env,
        positionals: args.positionals,
        ...(args.json === true ? { json: true } : {}),
        ...(args.limit === undefined ? {} : { limit: args.limit }),
        ...(args.cursor === undefined ? {} : { cursor: args.cursor }),
      });
    }
    case "jobs": {
      const { runJobsCommand } = await import("./commands/jobs-command.js");
      return await runJobsCommand({
        cwd: process.cwd(),
        configPath: resolve(process.cwd(), args.configPath ?? "mono-agent.config.json"),
        env: process.env,
        positionals: args.positionals,
        ...(args.agent === undefined ? {} : { agent: args.agent }),
        ...(args.json === true ? { json: true } : {}),
      });
    }
    case "runs":
      return await runRunsCommand(args);
    case "memory": {
      // Lazy import: the memory preview path pulls SQLite/backend clients only on demand.
      const { runMemoryCommand } = await import("./commands/memory-command.js");
      return await runMemoryCommand({
        cwd: process.cwd(),
        env: process.env,
        ...(args.configPath === undefined ? {} : { configPath: args.configPath }),
        positionals: args.positionals,
        json: args.json === true,
        strict: args.strict === true,
        ...(args.labelKind === undefined ? {} : { labelKind: args.labelKind }),
        ...(args.labelAbout === undefined ? {} : { labelAbout: args.labelAbout }),
        ...(args.labelScope === undefined ? {} : { labelScope: args.labelScope }),
        ...(args.propose === undefined ? {} : { propose: args.propose }),
        ...(args.limit === undefined ? {} : { limit: args.limit }),
        ...(args.idsFile === undefined ? {} : { idsFile: args.idsFile }),
        ...(args.reason === undefined ? {} : { reason: args.reason }),
        ...(args.planPath === undefined ? {} : { planPath: args.planPath }),
        ...(args.curateSelect === undefined ? {} : { curateSelect: args.curateSelect }),
        ...(args.curateAccept === undefined ? {} : { curateAccept: args.curateAccept }),
        ...(args.curateReject === undefined ? {} : { curateReject: args.curateReject }),
        ...(args.curateMerges === undefined ? {} : { curateMerges: args.curateMerges }),
        ...(args.curateMergeFile === undefined ? {} : { curateMergeFile: args.curateMergeFile }),
        ...(args.allowCrossType === undefined ? {} : { allowCrossType: args.allowCrossType }),
        ...(args.ownerBackfill === undefined ? {} : { ownerBackfill: args.ownerBackfill }),
        ...(args.linkPeople === undefined ? {} : { linkPeople: args.linkPeople }),
        ...(args.tasksToNotes === undefined ? {} : { tasksToNotes: args.tasksToNotes }),
        ...(args.semanticReview === undefined ? {} : { semanticReview: args.semanticReview }),
        ...(args.tasksBefore === undefined ? {} : { tasksBefore: args.tasksBefore }),
        ...(args.captureOnly === undefined ? {} : { captureOnly: args.captureOnly }),
        ...(args.duplicates === undefined ? {} : { duplicates: args.duplicates }),
        ...(args.model === undefined ? {} : { model: args.model }),
        dryRun: args.dryRun,
        ...(args.backupPath === undefined ? {} : { backupPath: args.backupPath }),
        ...(args.bundlePath === undefined ? {} : { bundlePath: args.bundlePath }),
        ...(args.includeExtras === undefined ? {} : { includeExtras: args.includeExtras }),
        ...(args.allowPending === undefined ? {} : { allowPending: args.allowPending }),
        ...(args.onConflict === undefined ? {} : { onConflict: args.onConflict }),
        ...(args.entityConflict === undefined ? {} : { entityConflict: args.entityConflict }),
        ...(args.acceptDerivedAssociationDrift === undefined
          ? {}
          : { acceptDerivedAssociationDrift: args.acceptDerivedAssociationDrift }),
      });
    }
  }
}

export function shouldLoadCommandDotenv(command: ParsedCliArgs["command"]): boolean {
  return command !== "preflight" && command !== "web" && command !== "bridge" && command !== "harness" && command !== "update";
}

/**
 * `adopt-replay` is a stopped-store trust boundary, so command-global flags
 * must never be silently ignored. In particular, `--dry-run` cannot be parsed
 * successfully and then execute the mutation. Validate the raw invocation so
 * future parser flags also fail closed unless they are explicitly admitted.
 */
function hasUnsupportedReplayAdoptionFlag(argv: readonly string[]): boolean {
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--config" || token === "--env-file") {
      index += 1;
      continue;
    }
    if (token === "--json") continue;
    if (token?.startsWith("-") === true) return true;
  }
  return false;
}

/** Forget is mutating, so every accepted command-global flag is explicit. */
function hasUnsupportedMemoryForgetFlag(argv: readonly string[]): boolean {
  const valueFlags = new Set(["--config", "--env-file", "--ids-file", "--reason", "--plan", "--backup"]);
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index];
    if (token !== undefined && valueFlags.has(token)) {
      index += 1;
      continue;
    }
    if (token === "--json") continue;
    if (token?.startsWith("-") === true) return true;
  }
  return false;
}
