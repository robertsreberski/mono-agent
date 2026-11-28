import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import process from "node:process";
import { expect, it, vi } from "vitest";

import { parseCliArgs } from "../cli/cli-args.js";
import { runLaunchdLogMaintenanceCommand } from "../cli/commands/cli-background-command.js";
import * as account from "../host/account-home.js";
import * as background from "../service/background/background.js";
import { defaultBackgroundDeps } from "../service/background/deps.js";
import { deriveLaunchdLabel, deriveLaunchdMaintenanceLabel, INTERNAL_LAUNCHD_LOG_MAINTENANCE_COMMAND } from "../service/launchd/launchd.js";
import { checkoutBlockers, updateMaintenanceFixture } from "./fixtures/update-maintenance-source-fixture.js";

// The real maintenance command proves its durable snapshot with macOS-only ACL tooling.
it.skipIf(process.platform !== "darwin")("wires the authenticated helper's real source probe, private CLI, and per-tick diagnostic into reconciliation", async () => {
  const f = await updateMaintenanceFixture();
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
  const home = vi.spyOn(account, "accountHomeDirectory").mockReturnValue(f.home);
  // Observe the heavy reconciliation boundary; background.test.ts exercises
  // that implementation with the real guard and fake launchd lifecycle.
  const reconcile = vi.spyOn(background, "maintainLaunchdController").mockResolvedValue(0);
  try {
    const configPath = join(f.home, "mono-agent.config.json");
    await writeFile(join(f.home, "IDENTITY.md"), "# Identity\n\nA fictional helper.\n");
    await writeFile(configPath, JSON.stringify({
      runtime: { model: "ollama:qwen3:8b", workspace: "." },
      context: { identityPath: "IDENTITY.md", selectedSkills: [] },
      tools: { allowedTools: [], disallowedTools: [] },
    }));
    const helperLabel = deriveLaunchdMaintenanceLabel(deriveLaunchdLabel(configPath));
    const logCheckoutSourceSkip = vi.fn(async () => undefined);
    const deps = {
      ...defaultBackgroundDeps(),
      getuid: () => 501,
      runner: async (args: readonly string[]) => {
        expect(args).toEqual(["print", `gui/501/${helperLabel}`]);
        return { code: 0, stdout: `pid = ${process.pid}\n`, stderr: "" };
      },
      acquireLifecycleLock: async () => async () => undefined,
      logCheckoutSourceSkip,
    };
    const tick = async (controllerCliPath: string) => {
      expect(await runLaunchdLogMaintenanceCommand(parseCliArgs([
        INTERNAL_LAUNCHD_LOG_MAINTENANCE_COMMAND, "--config", configPath, "--controller-cli", controllerCliPath,
        "--agent-cwd", f.home, "--agent-path", "/usr/bin:/bin",
      ]), deps)).toBe(0);
      expect(reconcile).toHaveBeenCalledTimes(1);
      const [target, , options, lease] = reconcile.mock.calls[0]!;
      expect(lease).toMatchObject({ label: target.label, pid: process.pid });
      expect(target.controllerCliPath).toBe(controllerCliPath);
      reconcile.mockClear();
      return { target, options };
    };
    const complete = await tick(f.cliPath);
    expect(complete.target.cliPath).toBe(f.cliPath);
    expect(complete.options.checkoutSource?.fingerprint).toEqual(expect.any(String));
    expect(logCheckoutSourceSkip).not.toHaveBeenCalled();

    const reasons = ["build marker missing", "build marker unsafe", "build lock present", "update hold present", "update hold unreadable"];
    for (const [index, blocker] of checkoutBlockers.entries()) {
      await f.block(blocker);
      const { target, options } = await tick(f.cliPath);
      expect(target.cliPath).toBe(complete.options.checkoutSource?.privateCliPath);
      expect(options.sourceAvailable).toBe(false);
      expect(options.checkoutSource).toBeUndefined();
      expect(logCheckoutSourceSkip).toHaveBeenCalledExactlyOnceWith(`Scheduled recovery did not use checkout source: ${reasons[index]}.`);
      logCheckoutSourceSkip.mockClear();
      // Isolate each wake without changing the configured controller path.
      for (const path of [f.markerPath, f.lockPath, f.paths.holdPath]) await rm(path, { force: true });
      await f.writeMarker();
    }

    const npmCli = join(f.home, "node_modules", "@mono-agent", "app", "dist", "cli.js");
    await mkdir(dirname(npmCli), { recursive: true });
    await writeFile(npmCli, "// installed controller\n");
    await f.writeHold();
    const npm = await tick(npmCli);
    expect(npm.target.cliPath).toBe(npmCli);
    expect(npm.options.sourceAvailable).toBe(true);
    expect(npm.options.checkoutSource).toBeUndefined();
    expect(logCheckoutSourceSkip).not.toHaveBeenCalled();
  } finally {
    Object.defineProperty(process, "platform", platform);
    home.mockRestore();
    reconcile.mockRestore();
    await f.cleanup();
  }
});
