import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { withLegacyWebWorker } from "./fixtures/launchd-worker-print.js";
import { sharedLauncherPaths } from "../service/launchd/launcher-paths.js";
import { APPLY_JOURNAL_SCHEMA, readApplyJournal, writeApplyJournal } from "../service/update/apply-journal.js";
import { APPLY_WEB_READY_TIMEOUT_MS, replaceWebConsole } from "../service/update/apply-runner.js";
import { UPDATER_LAUNCHD_LABEL } from "../service/update/apply-updater.js";
import { updatePaths } from "../service/update/policy.js";
import { startWebBackground } from "../service/web/service.js";
import type { WebReplacementApplyPolicy, WebReplacementStep } from "../service/web/service.js";
import type { RunWebCommandDeps } from "../service/web/types.js";
import { managedWebPaths } from "../service/web/web-maintenance-paths.js";

let dir: string | undefined;
afterEach(async () => {
  if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

const prepareState = async (options: { readonly stateDir?: string }) => {
  if (options.stateDir !== undefined) await mkdir(options.stateDir, { recursive: true, mode: 0o700 });
};

/** How the replacement console behaves after launchd starts it (times are after its launch). */
interface ReplacementBehaviour {
  /** It answers its health check from this point on; never when absent. */
  readonly healthyAfterMs?: number;
  /** launchd reports no PID for it until this point (it is still spawning). */
  readonly pidAfterMs?: number;
  /** It stops: the process exits, launchd respawns it under a new PID, or its label unloads. */
  readonly stops?: { readonly afterMs: number; readonly how: "exit" | "respawn" | "unload" };
}

/**
 * A loaded previous worker (PID 777 on port 50123) replaced by a new one on
 * port 50124 with a deterministic clock: every poll's sleep advances it.
 */
async function consoleHost(replacement: ReplacementBehaviour, failAt?: "helper-bootstrap") {
  dir = await realpath(await mkdtemp(join(tmpdir(), "mono-agent-web-apply-")));
  const home = dir;
  await chmod(home, 0o700);
  const paths = managedWebPaths(home);
  await mkdir(join(home, "Library"), { recursive: true, mode: 0o700 });
  await prepareState({ stateDir: paths.stateDir });
  await mkdir(paths.launchd.launchAgentsDir, { mode: 0o700 });
  const oldPlist = "old verified plist\n";
  const oldRecord = `${JSON.stringify({ schema: "mono-agent.web-service.v1", host: "127.0.0.1", port: 50_123, updatedAt: "2026-01-01T00:00:00.000Z" }, undefined, 2)}\n`;
  await writeFile(paths.launchd.plistPath, oldPlist, { mode: 0o600 });
  await writeFile(paths.recordPath, oldRecord, { mode: 0o600 });
  // Independent state per launchd label: the console and its maintenance helper.
  const MAIN = "com.mono-agent-web";
  const HELPER = "com.mono-agent-web-maintenance";
  const state = new Map<string, { loaded: boolean; alive: boolean; pid: number }>([
    [MAIN, { loaded: true, alive: true, pid: 777 }], [HELPER, { loaded: false, alive: false, pid: 778 }],
  ]);
  let clock = 0;
  let nextPid = 900;
  let bootstraps = 0;
  /** Clock at each bootstrap of the console's own label (the replacement, then any restore). */
  const mainLaunches: number[] = [];
  let stopped = false;
  const calls: string[][] = [];
  const labelOf = (args: readonly string[]): string => (args[0] === "bootstrap"
    ? (args.at(-1) ?? "").split("/").at(-1)!.replace(/\.plist$/u, "")
    : (args[1] ?? "").split("/").at(-1)!);
  const sinceReplacement = (): number | undefined => (mainLaunches[0] === undefined ? undefined : clock - mainLaunches[0]);
  const evolve = (): void => {
    const since = sinceReplacement();
    const main = state.get(MAIN)!;
    if (since === undefined || stopped || mainLaunches.length !== 1 || replacement.stops === undefined || since < replacement.stops.afterMs) return;
    stopped = true;
    if (replacement.stops.how === "exit") main.alive = false;
    if (replacement.stops.how === "respawn") main.pid = nextPid++;
    if (replacement.stops.how === "unload") { main.loaded = false; main.alive = false; }
  };
  const launchctl = async (args: readonly string[]) => {
    calls.push([...args]);
    evolve();
    const label = labelOf(args);
    const service = state.get(label);
    if (service === undefined) return { code: 1, stdout: "", stderr: "unexpected label" };
    if (args[0] === "print") {
      if (!service.loaded) return { code: 113, stdout: "", stderr: "Could not find service" };
      const since = sinceReplacement();
      const spawning = label === MAIN && mainLaunches.length === 1 && since !== undefined && since < (replacement.pidAfterMs ?? 0);
      return { code: 0, stdout: service.alive && !spawning ? `pid = ${String(service.pid)}\n` : "", stderr: "" };
    }
    if (args[0] === "bootout") { service.loaded = false; service.alive = false; return { code: 0, stdout: "", stderr: "" }; }
    if (args[0] === "bootstrap") {
      bootstraps += 1;
      if (failAt === "helper-bootstrap" && bootstraps === 1) return { code: 5, stdout: "", stderr: "refused" };
      service.loaded = true;
      service.alive = true;
      if (label === MAIN) { service.pid = nextPid++; mainLaunches.push(clock); }
      return { code: 0, stdout: "", stderr: "" };
    }
    return { code: 1, stdout: "", stderr: "unexpected" };
  };
  const isAlive = (pid: number): boolean => { evolve(); return [...state.values()].some((service) => service.pid === pid && service.alive); };
  const replacementHealthy = (): boolean => {
    evolve();
    const since = sinceReplacement();
    const main = state.get(MAIN)!;
    return since !== undefined && main.loaded && main.alive && replacement.healthyAfterMs !== undefined && since >= replacement.healthyAfterMs;
  };
  let retired = 0;
  let output = "";
  let errors = "";
  const deps: RunWebCommandDeps = {
    platform: "darwin",
    homeDir: home,
    getuid: () => 501,
    prepareState,
    acquireLifecycleLock: async () => async () => undefined,
    launchctl: withLegacyWebWorker(launchctl),
    ensureManagedRuntime: async () => ({ cliPath: "/managed/dist/cli.js", nodePath: "/managed/node", launchProof: "cHJvb2Y" }),
    // Retiring the previous launcher is work that runs only after readiness.
    prepareLauncher: async () => ({ executable: sharedLauncherPaths(home).executable, retire: async () => { retired += 1; } }),
    healthcheck: async (url) => url.includes(":50123/") || (url.includes(":50124/") && replacementHealthy()),
    isAlive,
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
    stdout: { write: (text) => { output += text; } },
    stderr: { write: (text) => { errors += text; } },
  };
  /** Clock at each lifecycle step the policy reports. */
  const steps = new Map<WebReplacementStep, number>();
  const withStepClock = (policy: WebReplacementApplyPolicy | undefined): WebReplacementApplyPolicy | undefined => (policy === undefined ? undefined : {
    ...policy,
    onStep: (step) => { steps.set(step, clock); policy.onStep?.(step); },
  });
  const restart = async (policy?: WebReplacementApplyPolicy) => await startWebBackground(
    { positionals: [], env: {}, loopback: true, port: 50_124 }, deps, true, withStepClock(policy));
  return {
    home, paths, oldPlist, oldRecord, MAIN, deps, steps, calls, mainLaunches, restart, isAlive, replacementHealthy,
    clock: () => clock,
    retired: () => retired,
    output: () => output,
    errors: () => errors,
    bootouts: () => calls.filter((args) => args[0] === "bootout").map((args) => labelOf(args)),
    bootstrapped: () => calls.filter((args) => args[0] === "bootstrap").map((args) => args.at(-1)),
  };
}

/** The ordinary scenario of the original tests: a replacement that never becomes healthy (or a refused helper). */
async function restartScenario(failAt: "helper-bootstrap" | "readiness", policy?: WebReplacementApplyPolicy) {
  const host = await consoleHost({}, failAt === "helper-bootstrap" ? "helper-bootstrap" : undefined);
  const code = await host.restart(policy);
  return { ...host, code, errors: host.errors(), bootouts: host.bootouts() };
}

describe("Apply-only web replacement policy", () => {
  it("never restores the previous worker once the replacement main may have launched", async () => {
    let boundaries = 0;
    const run = await restartScenario("readiness", {
      suppressRestoreAfterMainLaunch: true,
      onMainLaunchBoundary: () => { boundaries += 1; },
    });
    expect(run.code).toBe(1);
    expect(boundaries).toBe(1);
    expect(run.bootstrapped()).toEqual([run.paths.maintenancePlistPath, run.paths.launchd.plistPath]);
    expect(await readFile(run.paths.launchd.plistPath, "utf8")).not.toBe(run.oldPlist);
    expect(run.errors).toContain("deliberately not restored");
    expect(run.errors).not.toContain("previous web worker is running again");
    // The previous console itself was stopped (by its own label), exactly once.
    expect(run.bootouts.filter((label) => label === run.MAIN)).toHaveLength(1);
  });

  it("keeps the existing rollback when Apply fails before the main launch boundary", async () => {
    let boundaries = 0;
    const run = await restartScenario("helper-bootstrap", {
      suppressRestoreAfterMainLaunch: true,
      onMainLaunchBoundary: () => { boundaries += 1; },
    });
    expect(run.code).toBe(1);
    expect(boundaries).toBe(0);
    expect(await readFile(run.paths.launchd.plistPath, "utf8")).toBe(run.oldPlist);
    expect(await readFile(run.paths.recordPath, "utf8")).toBe(run.oldRecord);
    expect(run.errors).toContain("previous web worker is running again");
  });

  it("leaves ordinary restart rollback unchanged after the launch (no policy)", async () => {
    const run = await restartScenario("readiness");
    expect(run.code).toBe(1);
    expect(await readFile(run.paths.launchd.plistPath, "utf8")).toBe(run.oldPlist);
    expect(run.errors).toContain("previous web worker is running again");
    expect(run.errors).not.toContain("deliberately not restored");
  });
});

describe("Apply step milestones", () => {
  it("reports path-free lifecycle steps in order and stages the runtime before stopping the previous worker", async () => {
    const steps: string[] = [];
    const run = await restartScenario("readiness", { suppressRestoreAfterMainLaunch: true, onStep: (step) => { steps.push(step); } });
    expect(run.code).toBe(1);
    expect(steps).toEqual(["runtime-ready", "previous-stopped", "published", "helper-bootstrapped", "main-bootstrapped", "waiting-ready"]);
  });
});

describe("Apply readiness budget", () => {
  const apply = (extra: Partial<WebReplacementApplyPolicy> = {}): WebReplacementApplyPolicy => ({
    suppressRestoreAfterMainLaunch: true, readyTimeoutMs: APPLY_WEB_READY_TIMEOUT_MS, ...extra,
  });

  it("waits for a slow but healthy replacement, then runs the post-ready work without restoring anything", async () => {
    const host = await consoleHost({ healthyAfterMs: 40_000 });
    const order: string[] = [];
    const code = await host.restart(apply({ onStep: (step) => { order.push(step); } }));
    expect(code).toBe(0);
    expect(order.slice(-3)).toEqual(["main-bootstrapped", "waiting-ready", "ready"]);
    expect(host.steps.get("ready")! - host.steps.get("waiting-ready")!).toBeGreaterThanOrEqual(40_000);
    // Post-ready work ran: the previous launcher was retired and the restart reported.
    expect(host.retired()).toBe(1);
    expect(host.output()).toContain("Restarted mono-agent web");
    // Nothing was restored: the replacement launched once and kept its definition.
    expect(host.bootstrapped()).toEqual([host.paths.maintenancePlistPath, host.paths.launchd.plistPath]);
    expect(await readFile(host.paths.launchd.plistPath, "utf8")).not.toBe(host.oldPlist);
    expect(host.errors()).not.toContain("not restored");
    expect(host.errors()).not.toContain("running again");
  });

  it("fails a replacement that never becomes healthy at the Apply deadline, not at 15 s, with no restore", async () => {
    const host = await consoleHost({});
    const code = await host.restart(apply());
    expect(code).toBe(1);
    const waited = host.clock() - host.steps.get("waiting-ready")!;
    expect(waited).toBeGreaterThanOrEqual(APPLY_WEB_READY_TIMEOUT_MS);
    expect(waited).toBeLessThan(APPLY_WEB_READY_TIMEOUT_MS + 1_000);
    expect(host.steps.has("ready")).toBe(false);
    expect(host.errors()).toContain("did not become healthy before the startup timeout");
    expect(host.errors()).toContain("deliberately not restored");
    expect(host.mainLaunches).toHaveLength(1);
    expect(host.retired()).toBe(0);
  });

  it("is not misled by a PID launchd has not assigned yet while it spawns the replacement", async () => {
    const host = await consoleHost({ pidAfterMs: 2_000, healthyAfterMs: 20_000 });
    expect(await host.restart(apply())).toBe(0);
    expect(host.steps.has("ready")).toBe(true);
  });

  for (const how of ["exit", "respawn", "unload"] as const) {
    it(`fails fast, with no restore, when the replacement ${how === "exit" ? "exits" : how === "respawn" ? "crashes and launchd respawns it" : "unloads"} while starting`, async () => {
      // It would answer later (a respawned process included): a stop alone ends the wait.
      const host = await consoleHost({ healthyAfterMs: 40_000, stops: { afterMs: 5_000, how } });
      const code = await host.restart(apply());
      expect(code).toBe(1);
      const waited = host.clock() - host.steps.get("waiting-ready")!;
      expect(waited).toBeGreaterThanOrEqual(5_000);
      expect(waited).toBeLessThan(6_000);
      expect(host.steps.has("ready")).toBe(false);
      expect(host.errors()).toContain("stopped before it became healthy");
      expect(host.errors()).toContain(how === "exit" ? "exited" : how === "respawn" ? "new PID" : "unloaded");
      expect(host.errors()).toContain("deliberately not restored");
      expect(host.mainLaunches).toHaveLength(1);
      expect(host.retired()).toBe(0);
    });
  }

  it("keeps ordinary restart at 15 s with rollback, and without the Apply stop checks (no policy)", async () => {
    const slow = await consoleHost({ healthyAfterMs: 40_000 });
    expect(await slow.restart()).toBe(1);
    // The restore bootstraps the console's label again after the fixed 15 s wait.
    expect(slow.mainLaunches).toHaveLength(2);
    expect(slow.mainLaunches[1]! - slow.mainLaunches[0]!).toBeGreaterThanOrEqual(15_000);
    expect(slow.mainLaunches[1]! - slow.mainLaunches[0]!).toBeLessThan(16_000);
    expect(slow.errors()).toContain("did not become healthy before the startup timeout");
    expect(slow.errors()).toContain("previous web worker is running again");
    await rm(slow.home, { recursive: true, force: true });
    // An ordinary restart still accepts a respawned worker that becomes healthy within 15 s.
    const respawned = await consoleHost({ healthyAfterMs: 10_000, stops: { afterMs: 5_000, how: "respawn" } });
    expect(await respawned.restart()).toBe(0);
  });
});

describe("Update console replacement through the real lifecycle", () => {
  const AT = Date.parse("2026-01-02T03:04:05.000Z");
  const BUILD = { version: "0.0.0-example", commit: "a".repeat(40), sourceState: "clean" };

  async function replacement(behaviour: ReplacementBehaviour) {
    const host = await consoleHost(behaviour);
    const paths = updatePaths(host.home);
    const at = new Date(AT).toISOString();
    await writeApplyJournal(paths, {
      schema: APPLY_JOURNAL_SCHEMA, operationId: "op-0123456789", checkoutPath: "/home/example/checkout", target: null,
      state: "running", createdAt: at, updatedAt: at,
      phases: [{ name: "submitting", at }, { name: "running", at }],
      services: [], updater: { label: UPDATER_LAUNCHD_LABEL, pid: 4242, processStartedAt: "example" }, outcome: null,
    });
    const outcome = await replaceWebConsole({
      paths, operationId: "op-0123456789", runner: host.deps.launchctl!, uid: 501,
      now: () => new Date(AT + host.clock()),
      readWebBinding: async () => ({ host: "127.0.0.1", port: 50_124 }),
      loadedWebEnvironment: async () => ({ PATH: "/usr/bin:/bin" }),
      restartWeb: async (options, policy) => await startWebBackground(options, host.deps, true, policy),
      isAlive: host.isAlive,
      fetchServedBuild: async () => (host.replacementHealthy() ? BUILD : undefined),
      expectedBuild: BUILD,
      sleep: host.deps.sleep!,
      readinessTimeoutMs: 50,
    });
    const read = await readApplyJournal(paths);
    if (read.kind !== "valid") throw new Error("the journal is unreadable");
    return { outcome, journal: read.journal, host };
  }

  it("ends a slow but healthy console start as web:new instead of a false failure", async () => {
    const { outcome, journal, host } = await replacement({ healthyAfterMs: 40_000 });
    expect(outcome).toEqual({ ok: true, detail: "replaced" });
    expect(journal.phases.map((phase) => phase.name)).toEqual(["submitting", "running", "web:restarting", "web:launch-boundary", "web:new"]);
    expect(journal.services).toMatchObject([{ id: "web", state: "new", previousPid: 777, newPid: 900 }]);
    expect(host.retired()).toBe(1);
  });

  it("still fails honestly, without restoring, when the replacement crashes while starting", async () => {
    const { outcome, journal, host } = await replacement({ healthyAfterMs: 40_000, stops: { afterMs: 5_000, how: "respawn" } });
    expect(outcome.ok).toBe(false);
    expect(outcome.detail).toContain("the previous console was deliberately not restored and the console may be down");
    expect(journal.phases.at(-1)?.name).toBe("web:failed");
    expect(journal.services).toMatchObject([{ id: "web", state: "failed", previousPid: 777, wasRunning: true }]);
    expect(host.mainLaunches).toHaveLength(1);
  });
});
