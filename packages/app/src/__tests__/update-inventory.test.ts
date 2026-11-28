import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { MANAGED_BACKGROUND_WORKER_ENV } from "../service/background/background-environment.js";
import {
  buildLaunchdMaintenancePlistXml,
  buildLaunchdMaintenanceProgramArguments,
  buildLaunchdProgramArguments,
  deriveLaunchdLabel,
  launchdMaintenanceEntrypointPathForCli,
  WEB_LAUNCHD_LABEL,
} from "../service/launchd/launchd.js";
import type { LaunchctlRunner, MaintenancePlistInput } from "../service/launchd/launchd.js";
import { collectUpdateInventory, createLaunchctlPrinter } from "../service/update/inventory.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface Agent {
  readonly label: string;
  readonly helperLabel: string;
  readonly helper: MaintenancePlistInput;
  readonly mainCli: string;
}

interface Host {
  readonly root: string;
  readonly home: string;
  readonly launchAgents: string;
  readonly ownCli: string;
  readonly foreignCli: string;
  readonly launchctlCalls: string[][];
  /** Exact `launchctl print` output per loaded label. */
  readonly printed: Map<string, string>;
  readonly launchctl: LaunchctlRunner;
  addAgent(name: string, options?: { readonly controllerCli?: string; readonly helper?: "valid" | "malformed" | "none" }): Agent;
  /** Load the agent and its helper with definitions; overrides model another install's loaded state. */
  load(agent: Agent, overrides?: { readonly helperControllerCli?: string; readonly mainConfigPath?: string; readonly mainOutput?: string }): void;
}

function printOutput(label: string, plistPath: string, cwd: string, args: readonly string[], extra: readonly string[] = []): string {
  return [
    `${label} = {`,
    `\tpath = ${plistPath}`,
    "\tprogram = /usr/bin/env",
    `\tworking directory = ${cwd}`,
    ...extra,
    "\targuments = {",
    ...args.map((argument) => `\t\t${argument}`),
    "\t}",
    "\tpid = 4242",
    "}",
  ].join("\n");
}

function host(): Host {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mono-agent-update-inventory-")));
  roots.push(root);
  const home = join(root, "home", "morgan");
  const launchAgents = join(home, "Library", "LaunchAgents");
  mkdirSync(launchAgents, { recursive: true });
  const ownCli = join(root, "checkout", "packages", "app", "dist", "cli.js");
  const foreignCli = join(root, "other-install", "node_modules", "@mono-agent", "app", "dist", "cli.js");
  for (const cli of [ownCli, foreignCli]) {
    mkdirSync(join(cli, ".."), { recursive: true });
    writeFileSync(cli, "#!/usr/bin/env node\n");
  }
  const launchctlCalls: string[][] = [];
  const printed = new Map<string, string>();
  const writePrivate = (path: string, contents: string): void => {
    writeFileSync(path, contents, { mode: 0o600 });
    chmodSync(path, 0o600);
  };
  return {
    root,
    home,
    launchAgents,
    ownCli,
    foreignCli,
    launchctlCalls,
    printed,
    launchctl: async (args) => {
      launchctlCalls.push([...args]);
      const label = args[1]?.split("/").at(-1) ?? "";
      const output = printed.get(label);
      return output === undefined ? { code: 113, stdout: "", stderr: "Could not find service" } : { code: 0, stdout: output, stderr: "" };
    },
    addAgent(name, options = {}) {
      const agentDir = join(root, "agents", name);
      mkdirSync(agentDir, { recursive: true });
      const configPath = join(agentDir, "mono-agent.config.json");
      const label = deriveLaunchdLabel(configPath);
      const suffix = label.slice("com.mono-agent.".length);
      writePrivate(join(launchAgents, `${label}.plist`), "<?xml version=\"1.0\"?><plist version=\"1.0\"><dict/></plist>\n");
      const helperLabel = `com.mono-agent-maintenance.${suffix}`;
      const helperPath = join(launchAgents, `${helperLabel}.plist`);
      const mainCli = join(home, ".mono-agent", "runtimes", "agent-app", "0.27.1", name, "dist", "cli.js");
      const helper: MaintenancePlistInput = {
        label: helperLabel,
        nodePath: "/usr/local/bin/node",
        cliPath: launchdMaintenanceEntrypointPathForCli(mainCli),
        configPath,
        cwd: join(home, ".mono-agent"),
        controllerCliPath: options.controllerCli ?? ownCli,
        agentCwd: agentDir,
        agentPath: "/usr/bin:/bin",
        expectedManagedRuntimeLaunch: "proof_abc123",
        environment: { PATH: "/usr/bin:/bin" },
        calendarMinute: 7,
      };
      if (options.helper === "malformed") writePrivate(helperPath, "<plist><dict><key>Label</key><string>");
      else if (options.helper !== "none") writePrivate(helperPath, buildLaunchdMaintenancePlistXml(helper));
      return { label, helperLabel, helper, mainCli };
    },
    load(agent, overrides = {}) {
      const helperArgs = buildLaunchdMaintenanceProgramArguments({
        ...agent.helper,
        ...(overrides.helperControllerCli === undefined ? {} : { controllerCliPath: overrides.helperControllerCli }),
      });
      printed.set(agent.helperLabel, printOutput(agent.helperLabel, join(launchAgents, `${agent.helperLabel}.plist`), agent.helper.cwd, helperArgs));
      const logs = join(home, ".mono-agent", "logs");
      const mainArgs = buildLaunchdProgramArguments({
        label: agent.label,
        nodePath: "/usr/local/bin/node",
        cliPath: agent.mainCli,
        configPath: overrides.mainConfigPath ?? agent.helper.configPath,
        cwd: agent.helper.agentCwd,
        expectedBackgroundSnapshot: "snapshot_abc",
        expectedManagedRuntimeLaunch: agent.helper.expectedManagedRuntimeLaunch,
        stdoutPath: join(logs, "out.log"),
        stderrPath: join(logs, "err.log"),
        environment: { [MANAGED_BACKGROUND_WORKER_ENV]: "1", PATH: "/usr/bin:/bin" },
      });
      printed.set(agent.label, overrides.mainOutput ?? printOutput(
        agent.label, join(launchAgents, `${agent.label}.plist`), agent.helper.agentCwd, mainArgs,
        [`\tstdout path = ${join(logs, "out.log")}`, `\tstderr path = ${join(logs, "err.log")}`],
      ));
    },
  };
}

async function inventoryOf(h: Host, extra: { readonly webControllerCli?: () => Promise<string | undefined> } = {}) {
  return await collectUpdateInventory(h.ownCli, { platform: "darwin", homeDir: h.home, uid: 501, launchctl: h.launchctl, ...extra });
}

describe("update inventory", () => {
  it("classifies owned, managed-elsewhere, unloaded, malformed and helper-less services", async () => {
    const h = host();
    const ownAlias = join(h.root, "alias-checkout");
    symlinkSync(join(h.root, "checkout"), ownAlias);
    const atlas = h.addAgent("atlas", { controllerCli: join(ownAlias, "packages", "app", "dist", "cli.js") });
    const beacon = h.addAgent("beacon", { controllerCli: h.foreignCli });
    h.addAgent("comet");
    const delta = h.addAgent("delta", { helper: "malformed" });
    h.addAgent("echo", { helper: "none" });
    h.addAgent("fable", { controllerCli: join(h.root, "removed-install", "dist", "cli.js") });
    writeFileSync(join(h.launchAgents, `${WEB_LAUNCHD_LABEL}.plist`), "<plist/>\n", { mode: 0o600 });
    writeFileSync(join(h.launchAgents, "com.example.unrelated.plist"), "<plist/>\n", { mode: 0o600 });
    h.load(atlas);
    h.load(beacon);
    h.load(delta);
    h.printed.set(WEB_LAUNCHD_LABEL, "state = running\n");

    const inventory = await inventoryOf(h);
    expect(inventory.platform).toBe("launchd");
    const byName = Object.fromEntries(inventory.services.map((service) => [service.displayName, service]));
    expect(Object.keys(byName).sort()).toEqual(["Web console", "atlas", "beacon", "comet", "delta", "echo", "fable"]);
    expect(byName.atlas).toMatchObject({ kind: "agent", ownership: "owned", ownershipEvidence: "loaded", loaded: true });
    expect(byName.beacon).toMatchObject({ ownership: "managed-elsewhere", ownershipEvidence: "loaded", loaded: true });
    expect(byName.comet).toMatchObject({ ownership: "owned", ownershipEvidence: "on-disk", loaded: false });
    expect(byName.comet!.ownershipReason).toContain("recorded on disk; not loaded");
    expect(byName.delta).toMatchObject({ ownership: "unknown", ownershipEvidence: "none", loaded: true, ownershipReason: expect.stringContaining("malformed") });
    expect(byName.echo).toMatchObject({ ownership: "unknown", ownershipReason: expect.stringContaining("no recovery helper") });
    expect(byName.fable).toMatchObject({ ownership: "unknown", ownershipReason: expect.stringContaining("no longer exists") });
    expect(byName["Web console"]).toMatchObject({
      kind: "web-console",
      ownership: "unknown",
      ownershipReason: "unknown (restart the console once with the new CLI to record it)",
      loaded: true,
    });
    for (const service of inventory.services) {
      expect(service.id).toMatch(/^svc_[0-9a-f]{16}$/u);
      expect(service.runningBuild).toEqual({ state: "unknown", reason: "build_identity_unavailable" });
    }
    expect(JSON.stringify(inventory.services)).not.toContain(h.root);
    const atlasDetail = inventory.details.find((detail) => detail.id === byName.atlas!.id);
    expect(atlasDetail).toMatchObject({ label: atlas.label, configPath: join(h.root, "agents", "atlas", "mono-agent.config.json") });
    // Read-only: launchctl is only ever asked to print.
    expect(h.launchctlCalls.every((args) => args[0] === "print")).toBe(true);
  });

  it("does not claim a stale on-disk helper while another install's helper is loaded", async () => {
    const h = host();
    const atlas = h.addAgent("atlas");
    h.load(atlas, { helperControllerCli: h.foreignCli });
    const [service] = (await inventoryOf(h)).services;
    expect(service).toMatchObject({ ownership: "unknown", ownershipEvidence: "none", loaded: true });
    expect(service!.ownershipReason).toContain("loaded recovery helper differs");
  });

  it("does not claim a service whose loaded agent definition is unparseable or differs", async () => {
    const h = host();
    const atlas = h.addAgent("atlas");
    const comet = h.addAgent("comet");
    h.load(atlas, { mainOutput: "com.mono-agent.atlas = {\n\tstate = running\n}\n" });
    h.load(comet, { mainConfigPath: join(h.root, "agents", "comet-old", "mono-agent.config.json") });
    const byName = Object.fromEntries((await inventoryOf(h)).services.map((service) => [service.displayName, service]));
    expect(byName.atlas).toMatchObject({ ownership: "unknown", ownershipReason: expect.stringContaining("could not be read") });
    expect(byName.comet).toMatchObject({ ownership: "unknown", ownershipReason: expect.stringContaining("loaded agent definition differs") });
  });

  it("treats unreadable launchd state and oversized output as unknown", async () => {
    const h = host();
    const atlas = h.addAgent("atlas");
    h.load(atlas);
    h.printed.set(atlas.label, `${h.printed.get(atlas.label)!}\n${"x".repeat(300 * 1024)}`);
    let [service] = (await inventoryOf(h)).services;
    expect(service).toMatchObject({ ownership: "unknown", loaded: true });
    const failing: LaunchctlRunner = async () => ({ code: 5, stdout: "", stderr: "" });
    [service] = (await collectUpdateInventory(h.ownCli, { platform: "darwin", homeDir: h.home, uid: 501, launchctl: failing })).services;
    expect(service).toMatchObject({ ownership: "unknown", loaded: null, ownershipReason: expect.stringContaining("could not be read") });
  });

  it("fills web-console ownership once its controller CLI is recorded", async () => {
    const h = host();
    writeFileSync(join(h.launchAgents, `${WEB_LAUNCHD_LABEL}.plist`), "<plist/>\n", { mode: 0o600 });
    const inventory = await inventoryOf(h, { webControllerCli: async () => h.foreignCli });
    expect(inventory.services).toEqual([expect.objectContaining({ kind: "web-console", ownership: "managed-elsewhere", loaded: false })]);
  });

  it("reports an empty unsupported roster off macOS", async () => {
    const h = host();
    h.addAgent("atlas");
    const inventory = await collectUpdateInventory(h.ownCli, {
      platform: "linux", homeDir: h.home, uid: 1000, launchctl: h.launchctl,
    });
    expect(inventory).toEqual({ platform: "unsupported", services: [], details: [] });
    expect(h.launchctlCalls).toEqual([]);
  });

  it("the production printer refuses every verb except print", async () => {
    const printer = createLaunchctlPrinter(1_000);
    await expect(printer(["bootout", "gui/501/com.mono-agent.atlas"])).rejects.toThrow(/only run/u);
    await expect(printer(["print", "gui/501/x;rm"])).rejects.toThrow(/only run/u);
  });
});
