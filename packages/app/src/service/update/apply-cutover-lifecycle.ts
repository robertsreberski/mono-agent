import process from "node:process";

import { parseBuildIdentity } from "@mono-agent/contracts";

import { ensureBackgroundReady } from "../background/background.js";
import { captureBackgroundSnapshot, loadDurableBackgroundEnvironment } from "../background/background-snapshot.js";
import { startedAtMs } from "../background/status.js";
import { canonicalBackgroundConfigPath, managedBackgroundEnvironment, resolveInstanceTarget } from "../background/target.js";
import type { BackgroundDeps, InstanceTarget } from "../background/types.js";
import { deriveLaunchdLabel } from "../launchd/launchd.js";
import type { LaunchctlRunner } from "../launchd/launchd.js";
import { launchdWorkerInfo } from "../launchd/launchd-worker.js";
import type { ManagedBackgroundRuntime, ManagedBackgroundRuntimeInput } from "../managed-runtime/types.js";
import { ensureStartable } from "../start-preflight.js";
import type { AgentRestartResult, ApplyCutoverDeps, CutoverAgentState, PreparedAgentRestart } from "./apply-cutover.js";
import type { RunningSource } from "./inventory.js";

/**
 * The real lifecycle behind the cutover's agent seams. It reuses, in-process
 * and unchanged, what `mono-agent restart` and the hourly recovery helper
 * already run:
 *
 * - target reconstruction as the helper does it (`loadDurableBackgroundEnvironment`
 *   → `ensureStartable` → `resolveInstanceTarget` → `captureBackgroundSnapshot`),
 *   from the LOADED worker definition (config, cwd, env file and the worker's
 *   own operational environment), with `cliPath` = the attested checkout CLI;
 * - `ensureBackgroundReady` (stage runtime from that CLI → helper and worker
 *   bootout with PID-death proof → rewrite both plists → bootstrap → wait for
 *   a ready trace source of the new incarnation). Its failure paths are its
 *   own: a failed stop restores the unchanged helper definition, an unready
 *   worker is cleaned up. This is the explicit-restart path (no unattended
 *   activity gate), so a busy agent is interrupted by the ordinary graceful
 *   stop.
 *
 * Parameterised (no lifecycle change): `cliPath` of the target, and
 * `ensureManagedRuntime` wrapped by `memoiseManagedRuntime` so the candidate
 * closure is staged and verified once for the whole cohort.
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
}

export interface AgentCutoverLifecycleInput {
  readonly homeDir: string;
  readonly uid: number;
  readonly runner: LaunchctlRunner;
  /** The attested checkout CLI (`<checkout>/packages/app/dist/cli.js`). */
  readonly candidateCli: string;
  /** Real lifecycle deps whose `ensureManagedRuntime` is already memoised. */
  readonly backgroundDeps: BackgroundDeps;
  /** Trusted live trace sources (the update inventory's reader). */
  readonly traceSources: () => Promise<readonly RunningSource[] | undefined>;
  readonly processStartedAt: (pid: number) => Promise<string | undefined>;
  readonly note?: (message: string) => void;
  /** Tests: replace the lifecycle call itself. */
  readonly ensureReady?: typeof ensureBackgroundReady;
}

export function agentCutoverLifecycle(input: AgentCutoverLifecycleInput):
  Pick<ApplyCutoverDeps, "inspectAgent" | "prepareAgent" | "stageCandidate" | "restartAgent" | "workerPid"> {
  const worker = async (label: string) => await launchdWorkerInfo(input.runner, label, input.uid, { home: input.homeDir });
  return {
    inspectAgent: async (label): Promise<CutoverAgentState> => {
      let info;
      try { info = await worker(label); } catch (error) { return { state: "unknown", detail: errorText(error) }; }
      if (!info.loaded) return { state: "not-running" };
      const pid = info.workerPid;
      if (pid === undefined) return { state: "running" };
      const startId = await input.processStartedAt(pid);
      const configPath = info.definition?.configPath;
      const sources = await input.traceSources().catch(() => undefined);
      const matches = (sources ?? []).filter((source) => source.health === "running" && source.pid === pid
        && configPath !== undefined && source.configPath === configPath);
      const build = matches.length === 1 ? parseBuildIdentity(matches[0]!.metadata?.build) : undefined;
      return {
        state: "running", pid,
        ...(startId === undefined ? {} : { startId }),
        ...(build === undefined ? {} : { build: { version: build.version,
          ...(build.commit === undefined ? {} : { commit: build.commit }),
          ...(build.sourceState === undefined ? {} : { sourceState: build.sourceState }) } }),
      };
    },
    prepareAgent: async (label): Promise<PreparedLifecycleAgent | string> => {
      const info = await worker(label);
      if (!info.loaded) return "it stopped after it was inspected";
      const definition = info.definition;
      if (definition === undefined) return "its loaded definition could not be read; restart it once with `mono-agent restart` from its folder";
      const configPath = await canonicalBackgroundConfigPath(definition.cwd, definition.configPath);
      if (deriveLaunchdLabel(configPath) !== label) return "its loaded config path no longer derives its label";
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
        cliPath: input.candidateCli,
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
      return { label, target };
    },
    stageCandidate: async (agents) => {
      const deps = input.backgroundDeps;
      // Exactly the inputs the lifecycle will ask for, so its own staging call is a memo hit:
      // each agent's (Node, config-selected packages), and the console's base closure.
      const inputs: { readonly nodePath: string; readonly additionalPackages: readonly { readonly packageName: string; readonly packageSource: string }[] }[] = [
        { nodePath: process.execPath, additionalPackages: [] },
      ];
      for (const agent of agents as readonly PreparedLifecycleAgent[]) {
        inputs.push({ nodePath: agent.target.nodePath, additionalPackages: await deps.resolveManagedRuntimePackages?.(agent.target) ?? [] });
      }
      const seen = new Set<string>();
      for (const { nodePath, additionalPackages } of inputs) {
        const key = JSON.stringify([nodePath, additionalPackages.map((pkg) => [pkg.packageName, pkg.packageSource]).sort()]);
        if (seen.has(key)) continue;
        seen.add(key);
        await deps.ensureManagedRuntime({ currentCliPath: input.candidateCli, nodePath, additionalPackages });
      }
      input.note?.(`step candidate-staged (${String(seen.size)} closure${seen.size === 1 ? "" : "s"})`);
      return undefined;
    },
    restartAgent: async (prepared): Promise<AgentRestartResult> => {
      const errors: string[] = [];
      const deps: BackgroundDeps = {
        ...input.backgroundDeps,
        stdout: (text) => { input.note?.(`${prepared.label}: ${plain(text)}`); },
        stderr: (text) => { errors.push(plain(text)); input.note?.(`${prepared.label}: ${plain(text)}`); },
      };
      const result = await (input.ensureReady ?? ensureBackgroundReady)((prepared as PreparedLifecycleAgent).target, deps);
      if (!result.ok) {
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

/** Lifecycle output without terminal styling (it goes to the private runner log and the journal detail). */
function plain(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;]*m/gu, "").replace(/\s+$/u, "");
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
