import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { withLegacyWebWorker } from "./fixtures/launchd-worker-print.js";
import { sharedLauncherPaths } from "../service/launchd/launcher-paths.js";
import { startWebBackground } from "../service/web/service.js";
import type { WebReplacementApplyPolicy } from "../service/web/service.js";
import { managedWebPaths } from "../service/web/web-maintenance-paths.js";

let dir: string | undefined;
afterEach(async () => {
  if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

const prepareState = async (options: { readonly stateDir?: string }) => {
  if (options.stateDir !== undefined) await mkdir(options.stateDir, { recursive: true, mode: 0o700 });
};

/**
 * A loaded previous worker whose replacement fails at one chosen point. The
 * only difference between the ordinary and the Apply run is the policy.
 */
async function restartScenario(failAt: "helper-bootstrap" | "readiness", policy?: WebReplacementApplyPolicy) {
  dir = await realpath(await mkdtemp(join(tmpdir(), "mono-agent-web-apply-")));
  const home = dir;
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
  let bootstraps = 0;
  const calls: string[][] = [];
  const labelOf = (args: readonly string[]): string => (args[0] === "bootstrap"
    ? (args.at(-1) ?? "").split("/").at(-1)!.replace(/\.plist$/u, "")
    : (args[1] ?? "").split("/").at(-1)!);
  const launchctl = async (args: readonly string[]) => {
    calls.push([...args]);
    const service = state.get(labelOf(args));
    if (service === undefined) return { code: 1, stdout: "", stderr: "unexpected label" };
    if (args[0] === "print") return { code: service.loaded ? 0 : 113, stdout: service.loaded ? `pid = ${String(service.pid)}\n` : "", stderr: service.loaded ? "" : "Could not find service" };
    if (args[0] === "bootout") { service.loaded = false; service.alive = false; return { code: 0, stdout: "", stderr: "" }; }
    if (args[0] === "bootstrap") {
      bootstraps += 1;
      if (failAt === "helper-bootstrap" && bootstraps === 1) return { code: 5, stdout: "", stderr: "refused" };
      service.loaded = true;
      service.alive = true;
      return { code: 0, stdout: "", stderr: "" };
    }
    return { code: 1, stdout: "", stderr: "unexpected" };
  };
  let clock = 0;
  let errors = "";
  const code = await startWebBackground(
    { positionals: [], env: {}, loopback: true, port: 50_124 },
    {
      platform: "darwin",
      homeDir: home,
      getuid: () => 501,
      prepareState,
      acquireLifecycleLock: async () => async () => undefined,
      launchctl: withLegacyWebWorker(launchctl),
      ensureManagedRuntime: async () => ({ cliPath: "/managed/dist/cli.js", nodePath: "/managed/node", launchProof: "cHJvb2Y" }),
      prepareLauncher: async () => ({ executable: sharedLauncherPaths(home).executable }),
      healthcheck: async (url) => url.includes(":50123/"),
      isAlive: (pid) => [...state.values()].some((service) => service.pid === pid && service.alive),
      now: () => { clock += 20_000; return clock; },
      sleep: async () => undefined,
      stdout: { write: () => undefined },
      stderr: { write: (text) => { errors += text; } },
    },
    true,
    policy,
  );
  const bootouts = calls.filter((args) => args[0] === "bootout").map((args) => labelOf(args));
  return { code, calls, errors, paths, oldPlist, oldRecord, bootouts, MAIN };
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
    expect(run.calls.filter((args) => args[0] === "bootstrap").map((args) => args.at(-1)))
      .toEqual([run.paths.maintenancePlistPath, run.paths.launchd.plistPath]);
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
    expect(steps).toEqual(["runtime-ready", "previous-stopped", "published", "helper-bootstrapped", "main-bootstrapped"]);
  });
});
