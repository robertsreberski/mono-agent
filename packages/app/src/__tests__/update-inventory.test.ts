import { installedLauncherFixture } from "./fixtures/installed-launcher.js";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MANAGED_BACKGROUND_WORKER_ENV } from "../service/background/background-environment.js";
import {
  buildLaunchdMaintenancePlistXml,
  buildLaunchdMaintenanceProgramArguments,
  buildLaunchdProgramArguments,
  buildWebLaunchdProgramArguments,
  deriveLaunchdLabel,
  launchdMaintenanceEntrypointPathForCli,
  WEB_LAUNCHD_LABEL,
} from "../service/launchd/launchd.js";
import type { LaunchctlRunner, MaintenancePlistInput } from "../service/launchd/launchd.js";
import { assessServiceOwnership, collectUpdateInventory, createLaunchctlPrinter, ORPHANED_CONTROLLER, servingConsoleMatchesRecord, StrictInventoryRefusal } from "../service/update/inventory.js";
import { ensureManagedBackgroundRuntime } from "../service/managed-runtime/background-runtime.js";
import * as maintenanceProof from "../service/managed-runtime/managed-runtime-maintenance-entry.js";
import * as boundedProcess from "../service/update/bounded-process.js";
import { readTrustedTraceSources } from "../service/update/trace-evidence.js";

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

interface AgentOptions {
  readonly controllerCli?: string;
  readonly helper?: "valid" | "malformed" | "none";
  readonly runtime?: { readonly cliPath: string; readonly launchProof: string };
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
  addAgent(name: string, options?: AgentOptions): Agent;
  /** Load the agent and its helper with definitions; overrides model another install's loaded state. */
  load(agent: Agent, overrides?: { readonly helperControllerCli?: string; readonly mainConfigPath?: string; readonly mainOutput?: string }): void;
}

function printOutput(label: string, plistPath: string, cwd: string, args: readonly string[], extra: readonly string[] = []): string {
  return [
    `${label} = {`,
    `\tpath = ${plistPath}`,
    `\tprogram = ${args[0]}`,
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
      const mainCli = options.runtime?.cliPath ?? join(home, ".mono-agent", "runtimes", "agent-app", "0.27.1", name, "dist", "cli.js");
      const helper: MaintenancePlistInput = {
        label: helperLabel,
        nodePath: "/usr/local/bin/node",
        cliPath: launchdMaintenanceEntrypointPathForCli(mainCli),
        configPath,
        cwd: join(home, ".mono-agent"),
        controllerCliPath: options.controllerCli ?? ownCli,
        agentCwd: agentDir,
        agentPath: "/usr/bin:/bin",
        expectedManagedRuntimeLaunch: options.runtime?.launchProof ?? "proof_abc123",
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

async function inventoryOf(h: Host, extra: Partial<Parameters<typeof collectUpdateInventory>[1]> = {}) {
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
      ownershipReason: "unknown (restart the console once with this CLI to record it)",
      loaded: true,
    });
    for (const service of inventory.services) {
      expect(service.id).toMatch(/^svc_[0-9a-f]{16}$/u);
      expect(service.runningBuild.state).toBe("unknown");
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

  it("names an orphaned controller: a loaded helper whose controller CLI no longer exists (a removed checkout)", async () => {
    const h = host();
    const atlas = h.addAgent("atlas");
    h.load(atlas, { helperControllerCli: join(h.root, "removed-checkout", "packages", "app", "dist", "cli.js") });
    const [service] = (await inventoryOf(h)).services;
    expect(service).toMatchObject({ ownership: "unknown", loaded: true });
    expect(service!.ownershipReason).toBe(`${ORPHANED_CONTROLLER}; the loaded recovery helper differs from its plist on disk`);
    // Path-free: the reason crosses HTTP.
    expect(service!.ownershipReason).not.toContain(h.root);
    // The strict roster names it with that reason.
    const refusal = await inventoryOf(h, { strict: true, listLoadedLabels: async () => [atlas.label, atlas.helperLabel] })
      .then(() => undefined, (error: unknown) => error);
    expect(refusal).toBeInstanceOf(StrictInventoryRefusal);
    expect((refusal as StrictInventoryRefusal).services).toEqual([{ label: atlas.label, reason: service!.ownershipReason }]);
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

  it("re-proves one service's ownership by the roster's rules (the update cutover's post-build check)", async () => {
    const h = host();
    const atlas = h.addAgent("atlas");
    h.load(atlas);
    const deps = { homeDir: h.home, uid: 501, launchctl: h.launchctl };
    expect(await assessServiceOwnership(h.ownCli, deps, atlas.label)).toMatchObject({ ownership: "owned" });
    // Another install restarted it: its helper plist and loaded helper now name that install's CLI.
    h.addAgent("atlas", { controllerCli: h.foreignCli });
    h.load(atlas, { helperControllerCli: h.foreignCli });
    expect(await assessServiceOwnership(h.ownCli, deps, atlas.label)).toMatchObject({ ownership: "managed-elsewhere" });
    // A helper on disk that disagrees with the loaded one is not provably owned either.
    h.load(atlas);
    expect(await assessServiceOwnership(h.ownCli, deps, atlas.label)).toMatchObject({ ownership: "unknown", reason: expect.stringContaining("differs") });
    // A plist that exists but is not owner-private counts as present (as in the roster's listing),
    // so the service is unknown because it is unreadable, not because it is missing.
    chmodSync(join(h.launchAgents, `${atlas.helperLabel}.plist`), 0o644);
    expect(await assessServiceOwnership(h.ownCli, deps, atlas.label)).toMatchObject({ ownership: "unknown", reason: expect.stringContaining("unreadable or malformed") });
    chmodSync(join(h.launchAgents, `${atlas.helperLabel}.plist`), 0o600);
    // The console, from its service record.
    writeFileSync(join(h.launchAgents, `${WEB_LAUNCHD_LABEL}.plist`), "<plist/>\n", { mode: 0o600 });
    const record = { host: "127.0.0.1", port: 5050, theme: "evergreen", runtimeCli: join(h.home, "runtime", "dist", "cli.js"), runtimeNode: "/usr/local/bin/node" };
    expect(await assessServiceOwnership(h.ownCli, { ...deps, webRecord: async () => ({ ...record, controllerCli: h.ownCli }) }, WEB_LAUNCHD_LABEL)).toMatchObject({ ownership: "owned" });
    expect(await assessServiceOwnership(h.ownCli, { ...deps, webRecord: async () => ({ ...record, controllerCli: h.foreignCli }) }, WEB_LAUNCHD_LABEL)).toMatchObject({ ownership: "managed-elsewhere" });
    expect(h.launchctlCalls.every((args) => args[0] === "print")).toBe(true);
  });

  it("classifies the web console from its record and the exact loaded definition", async () => {
    const h = host();
    writeFileSync(join(h.launchAgents, `${WEB_LAUNCHD_LABEL}.plist`), "<plist/>\n", { mode: 0o600 });
    const runtimeCli = join(h.home, ".mono-agent", "runtimes", "agent-app", "0.27.1", "web", "dist", "cli.js");
    const runtimeNode = "/usr/local/bin/node";
    const webArgs = (patch: Partial<Parameters<typeof buildWebLaunchdProgramArguments>[0]> = {}) => buildWebLaunchdProgramArguments({
      label: WEB_LAUNCHD_LABEL, nodePath: runtimeNode, cliPath: runtimeCli, cwd: join(h.home, ".mono-agent", "web"),
      host: "127.0.0.1", port: 5050, theme: "evergreen", stdoutPath: "/dev/null", stderrPath: "/dev/null", environment: { PATH: "/usr/bin:/bin" },
      ...patch,
    });
    const webPrint = (args: readonly string[]) =>
      printOutput(WEB_LAUNCHD_LABEL, join(h.launchAgents, `${WEB_LAUNCHD_LABEL}.plist`), join(h.home, ".mono-agent", "web"), args);
    const record = (patch: Record<string, unknown> = {}) => async () =>
      ({ host: "127.0.0.1", port: 5050, theme: "evergreen", controllerCli: h.ownCli, runtimeCli, runtimeNode, ...patch });
    const webOf = async (binding: Parameters<typeof collectUpdateInventory>[1]["webRecord"], consoleProcess?: { pid: number; build: { version: string; commit: string; sourceState: "clean" } }) =>
      (await inventoryOf(h, { ...(binding === undefined ? {} : { webRecord: binding }), ...(consoleProcess === undefined ? {} : { consoleProcess }) })).services[0]!;

    // Not loaded: recorded on disk only.
    expect(await webOf(record({ controllerCli: h.foreignCli }))).toMatchObject({
      kind: "web-console", ownership: "managed-elsewhere", ownershipEvidence: "on-disk", loaded: false,
      runningBuild: { state: "unknown", reason: "not_running" },
    });
    // Legacy records without the controller CLI or the runtime node.
    expect(await webOf(async () => ({}))).toMatchObject({ ownership: "unknown", ownershipReason: expect.stringContaining("restart the console once with this CLI") });
    expect(await webOf(record({ runtimeNode: undefined }))).toMatchObject({ ownership: "unknown", ownershipReason: expect.stringContaining("restart the console once with this CLI") });
    // Loaded, agreeing exactly with the record, and reporting its own build.
    h.printed.set(WEB_LAUNCHD_LABEL, webPrint(webArgs()));
    const build = { version: "0.27.1", commit: "c".repeat(40), sourceState: "clean" as const };
    expect(await webOf(record(), { pid: 4242, build })).toMatchObject({
      ownership: "owned", ownershipEvidence: "loaded", loaded: true,
      runningBuild: { state: "known", version: "0.27.1", commit: "c".repeat(40), sourceState: "clean" },
    });
    // Another process claims the console's build: not bound to the loaded PID.
    expect((await webOf(record(), { pid: 1, build })).runningBuild).toEqual({ state: "unknown", reason: "build_identity_unavailable" });
    h.printed.set(WEB_LAUNCHD_LABEL, webPrint(webArgs()).replace(/^\tpid = 4242\n/mu, ""));
    expect((await webOf(record())).runningBuild).toEqual({ state: "unknown", reason: "not_running" });

    const differs = { ownership: "unknown", ownershipReason: expect.stringContaining("loaded console differs") };
    const unreadable = { ownership: "unknown", ownershipReason: expect.stringContaining("could not be read") };
    // Another install's runtime, another node executable, other options.
    for (const args of [
      webArgs({ cliPath: join(h.root, "other-runtime", "dist", "cli.js") }),
      webArgs({ nodePath: join(h.root, "other-node", "bin", "node") }),
      webArgs({ port: 5051 }),
      webArgs({ host: "0.0.0.0" }),
      webArgs({ name: "Atlas desk" }),
    ]) {
      h.printed.set(WEB_LAUNCHD_LABEL, webPrint(args));
      expect(await webOf(record())).toMatchObject(differs);
    }
    // Anything outside the exact managed grammar is unverifiable.
    const exact = webArgs();
    const web = exact.indexOf("web");
    for (const args of [
      [...exact, "--extra", "value"],
      [...exact, "--port", "5050"],
      [...exact.slice(0, web), "--inspect", ...exact.slice(web)],
      ["/bin/sh", "-c", `${runtimeNode} ${runtimeCli} web run`],
      [...exact.slice(0, web - 1), "web", "run", ...exact.slice(web + 2)],
      exact.filter((argument, index) => !(argument === "--theme" || exact[index - 1] === "--theme")),
      ["/usr/bin/env", "-i", "PATH=/usr/bin", "node", runtimeCli, "web", "run", "--host", "127.0.0.1", "--port", "5050", "--theme", "evergreen"],
    ]) {
      h.printed.set(WEB_LAUNCHD_LABEL, webPrint(args));
      expect(await webOf(record())).toMatchObject(unreadable);
    }
    h.printed.set(WEB_LAUNCHD_LABEL, "state = running\n");
    expect(await webOf(record())).toMatchObject(unreadable);
  });

  it("verifies the serving console against its record before deriving an install", async () => {
    const h = host();
    const runtimeCli = join(h.root, "runtime", "dist", "cli.js");
    const runtimeNode = join(h.root, "runtime-node", "node");
    for (const path of [runtimeCli, runtimeNode]) {
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, "");
    }
    const binding = { host: "127.0.0.1", port: 5050, theme: "evergreen", controllerCli: h.ownCli, runtimeCli, runtimeNode };
    h.printed.set(WEB_LAUNCHD_LABEL, printOutput(WEB_LAUNCHD_LABEL, "/dev/null", h.home, buildWebLaunchdProgramArguments({
      label: WEB_LAUNCHD_LABEL, nodePath: runtimeNode, cliPath: runtimeCli, cwd: h.home, host: "127.0.0.1", port: 5050,
      theme: "evergreen", stdoutPath: "/dev/null", stderrPath: "/dev/null", environment: {},
    })));
    const verify = async (self: { pid: number; node: string; cli: string | undefined }, record = binding) =>
      await servingConsoleMatchesRecord({ launchctl: h.launchctl, uid: 501, record, self });
    expect(await verify({ pid: 4242, node: runtimeNode, cli: runtimeCli })).toBe("match");
    expect(await verify({ pid: 1, node: runtimeNode, cli: runtimeCli })).toBe("mismatch");
    expect(await verify({ pid: 4242, node: runtimeNode, cli: h.ownCli })).toBe("mismatch");
    expect(await verify({ pid: 4242, node: h.ownCli, cli: runtimeCli })).toBe("mismatch");
    expect(await verify({ pid: 4242, node: runtimeNode, cli: undefined })).toBe("mismatch");
    expect(await verify({ pid: 4242, node: runtimeNode, cli: runtimeCli }, { ...binding, port: 5051 })).toBe("mismatch");
    h.printed.delete(WEB_LAUNCHD_LABEL);
    expect(await verify({ pid: 4242, node: runtimeNode, cli: runtimeCli })).toBe("unavailable");
  });

  it("binds a bundled console to the worker PID under the injected account home", async () => {
    const h = host();
    writeFileSync(join(h.launchAgents, `${WEB_LAUNCHD_LABEL}.plist`), "<plist/>\n", { mode: 0o600 });
    const runtimeCli = join(h.home, ".mono-agent/runtimes/agent-app/test/node_modules/@mono-agent/app/dist/cli.js");
    const runtimeNode = "/mock/runtime/bin/node";
    const record = { host: "127.0.0.1", port: 5050, theme: "ocean", controllerCli: h.ownCli, runtimeCli, runtimeNode };
    const launcher = installedLauncherFixture(h.home, WEB_LAUNCHD_LABEL, "Mono Agent Console");
    const args = buildWebLaunchdProgramArguments({
      label: WEB_LAUNCHD_LABEL, launcherPath: launcher.executable, nodePath: runtimeNode, cliPath: runtimeCli,
      cwd: h.home, host: record.host, port: record.port, theme: record.theme, stdoutPath: "/dev/null", stderrPath: "/dev/null",
      environment: { PATH: "/usr/bin", MONO_AGENT_MANAGED_WEB_WORKER: "1" },
    });
    h.printed.set(WEB_LAUNCHD_LABEL, printOutput(WEB_LAUNCHD_LABEL, "/mock/console.plist", h.home, args));
    const observed = (pid: number) => ({ pid, incarnation: { schema: "mono-agent.process-incarnation.v2" as const,
      bootSessionId: "fixture", processStartId: String(pid) } });
    const probeLauncher = vi.fn(async () => ({ service: observed(4242), worker: observed(4243) }));
    const build = { version: "0.28.0", commit: "b".repeat(40), sourceState: "clean" as const };
    const inventory = await inventoryOf(h, { webRecord: async () => record, consoleProcess: { pid: 4243, build }, probeLauncher });
    expect(inventory.services.find((service) => service.kind === "web-console")?.runningBuild).toMatchObject({ state: "known", version: build.version });
    const verify = async (pid: number, homeDir = h.home) => servingConsoleMatchesRecord({ launchctl: h.launchctl, uid: 501,
      homeDir, record, self: { pid, node: runtimeNode, cli: runtimeCli }, canonicalPath: async (path) => path, probeLauncher });
    expect(await verify(4243)).toBe("match");
    expect(await verify(4242)).toBe("mismatch");
    expect(await verify(4243, "/mock/other-home")).not.toBe("match");
    expect(probeLauncher).toHaveBeenCalledWith({ pid: 4242, uid: 501, launcherPath: args[0], nodePath: runtimeNode });
  });

  it("reports loaded evidence only when both the helper and the worker are loaded", async () => {
    const h = host();
    const atlas = h.addAgent("atlas");
    const beacon = h.addAgent("beacon");
    h.load(atlas);
    h.load(beacon);
    h.printed.delete(atlas.helperLabel);
    h.printed.delete(beacon.label);
    const byName = Object.fromEntries((await inventoryOf(h)).services.map((service) => [service.displayName, service]));
    expect(byName.atlas).toMatchObject({ ownership: "owned", ownershipEvidence: "on-disk", loaded: true });
    expect(byName.atlas!.ownershipReason).toContain("recovery helper is not loaded");
    expect(byName.beacon).toMatchObject({ ownership: "owned", ownershipEvidence: "on-disk", loaded: false });
    expect(byName.beacon!.ownershipReason).toContain("the agent is not loaded");
  });

  it("stops probing launchd once its signal aborts", async () => {
    const h = host();
    for (const name of ["atlas", "beacon", "comet"]) h.load(h.addAgent(name));
    const controller = new AbortController();
    const probing: LaunchctlRunner = async (args) => {
      const printed = await h.launchctl(args);
      if (h.launchctlCalls.length === 2) controller.abort();
      return printed;
    };
    const inventory = await collectUpdateInventory(h.ownCli, {
      platform: "darwin", homeDir: h.home, uid: 501, launchctl: probing, signal: controller.signal,
    });
    expect(h.launchctlCalls).toHaveLength(2);
    expect(inventory.services.at(-1)).toMatchObject({ ownership: "unknown", loaded: null });
  });

  it("stops printing at the overall inventory budget", async () => {
    const h = host();
    for (const name of ["atlas", "beacon", "comet"]) h.load(h.addAgent(name));
    let now = 0;
    const slow: LaunchctlRunner = async (args) => {
      now += 400;
      return await h.launchctl(args);
    };
    const inventory = await collectUpdateInventory(h.ownCli, {
      platform: "darwin", homeDir: h.home, uid: 501, launchctl: slow, budgetMs: 1_000, clock: () => now,
    });
    expect(inventory.services).toHaveLength(3);
    expect(h.launchctlCalls.length).toBeLessThanOrEqual(3);
    expect(inventory.services.at(-1)).toMatchObject({ ownership: "unknown", loaded: null });
  });

  it("binds an agent's running build to the live trace source with the loaded PID and config", async () => {
    const h = host();
    const atlas = h.addAgent("atlas");
    h.load(atlas);
    const build = { version: "0.27.1", commit: "c".repeat(40), sourceState: "clean" };
    const source = { pid: 4242, configPath: atlas.helper.configPath, health: "running", metadata: { build } };
    const running = async (sources: readonly Record<string, unknown>[]) =>
      (await inventoryOf(h, { traceSources: async () => sources as never })).services[0]!.runningBuild;
    expect(await running([source])).toMatchObject({ state: "known", version: "0.27.1", commit: "c".repeat(40), sourceState: "clean" });
    expect(await running([{ ...source, pid: 99 }])).toEqual({ state: "unknown", reason: "no_live_source" });
    expect(await running([{ ...source, configPath: join(h.root, "agents", "other", "mono-agent.config.json") }])).toEqual({ state: "unknown", reason: "no_live_source" });
    expect(await running([{ ...source, health: "stale" }])).toEqual({ state: "unknown", reason: "no_live_source" });
    expect(await running([source, { ...source }])).toEqual({ state: "unknown", reason: "ambiguous_source" });
    expect(await running([{ ...source, metadata: { build: { version: "not-a-version" } } }])).toEqual({ state: "unknown", reason: "build_identity_unavailable" });
    h.printed.delete(atlas.label);
    expect(await running([source])).toEqual({ state: "unknown", reason: "not_running" });
  });

  it("reports a loaded dormant legacy agent as not running", async () => {
    const h = host();
    const a = h.addAgent("atlas");
    h.load(a);
    h.printed.set(a.label, h.printed.get(a.label)!.replace(/^\tpid = 4242\n/mu, ""));
    expect((await inventoryOf(h)).services[0]?.runningBuild).toEqual({ state: "unknown", reason: "not_running" });
  });

  it("accepts running-build evidence only from owner-private, bounded trace manifests", async () => {
    const h = host();
    const registry = join(h.root, "trace-sources");
    mkdirSync(registry, { mode: 0o700 });
    chmodSync(registry, 0o700);
    const uid = process.getuid?.() ?? 0;
    const manifest = (sourceId: string) => `${JSON.stringify({
      schema: "agent-runtime.trace-source.v1", sourceId, label: sourceId, artifactDir: join(h.root, "artifacts", sourceId),
      pid: 4242, status: "running", startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      configPath: join(h.root, "agents", sourceId, "mono-agent.config.json"), metadata: { build: { version: "0.27.1" } },
    })}\n`;
    const write = (name: string, contents: string, mode = 0o600): void => {
      writeFileSync(join(registry, name), contents, { mode });
      chmodSync(join(registry, name), mode);
    };
    write("atlas.json", manifest("atlas"));
    write("beacon.json", manifest("beacon"), 0o622);
    write("comet.json", `${manifest("comet").slice(0, -2)}, "padding": "${"x".repeat(70 * 1024)}"}\n`);
    write("delta-target.txt", manifest("delta"));
    symlinkSync(join(registry, "delta-target.txt"), join(registry, "delta.json"));
    // A valid, owner-private file that claims another file's source id is ignored.
    write("echo.json", manifest("atlas"));
    const ids = async () => (await readTrustedTraceSources(registry, uid))?.map((source) => source.configPath?.split("/").at(-2));
    expect(await ids()).toEqual(["atlas"]);
    expect((await readTrustedTraceSources(registry, uid))?.[0]).toMatchObject({ pid: 4242, health: "running", metadata: { build: { version: "0.27.1" } } });
    // The heartbeat window matches the shared reader.
    expect((await readTrustedTraceSources(registry, uid, () => Date.now() + 60_000))?.[0]?.health).toBe("stale");
    expect(await readTrustedTraceSources(registry, uid + 1)).toBeUndefined();
    chmodSync(registry, 0o777);
    expect(await readTrustedTraceSources(registry, uid)).toBeUndefined();
    chmodSync(registry, 0o700);
    for (let index = 0; index < 520; index += 1) writeFileSync(join(registry, `filler-${String(index)}.tmp`), "");
    expect(await readTrustedTraceSources(registry, uid)).toBeUndefined();
    expect(await readTrustedTraceSources(join(h.root, "missing"), uid)).toBeUndefined();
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

  it("takes the guard capability from the proof of the loaded helper, not from disk enrollment alone", async () => {
    const h = host();
    const makeRuntime = async (name: string, contents: string) => {
      const packageRoot = join(h.root, name);
      const cli = join(packageRoot, "dist", "cli.js");
      mkdirSync(dirname(cli), { recursive: true });
      writeFileSync(cli, "#!/usr/bin/env node\n");
      writeFileSync(join(dirname(cli), "launchd-maintenance-entry.js"), `#!/usr/bin/env node\n${contents}`);
      writeFileSync(join(packageRoot, "package.json"), JSON.stringify({
        name: "@mono-agent/app", version: "1.2.3", type: "module", files: ["dist"],
      }));
      return await ensureManagedBackgroundRuntime({ currentCliPath: cli, homeDir: h.home, nodePath: process.execPath });
    };
    const guarded = await makeRuntime("guarded", "// mono-agent-runtime-update-capabilities: source-guard-1\n");
    const legacy = await makeRuntime("legacy", "// no capabilities\n");
    const installed = h.addAgent("atlas", { runtime: guarded });
    h.load(installed);
    h.load(h.addAgent("beacon", { runtime: legacy }));
    h.addAgent("comet", { runtime: guarded }); // enrolled but not loaded
    const read = async () => (await inventoryOf(h, { includeHelperCapabilities: true })).details.map((detail) => detail.helperSourceGuard);
    expect(await read()).toEqual([true, false, null]);
    expect((await inventoryOf(h)).details.every((detail) => detail.helperSourceGuard === undefined)).toBe(true);
    writeFileSync(installed.helper.cliPath, "// tampered entry\n");
    expect(await read()).toEqual([null, false, null]);
  });

  it("does not probe for console refreshes or when the roster has already spent the budget", async () => {
    const h = host();
    h.load(h.addAgent("atlas"));
    const probe = vi.spyOn(maintenanceProof, "readManagedRuntimeUpdateCapabilities").mockResolvedValue(["source-guard-1"]);
    try {
      expect((await inventoryOf(h)).details[0]?.helperSourceGuard).toBeUndefined();
      let clock = 0;
      const launchctl: typeof h.launchctl = async (args) => {
        const result = await h.launchctl(args);
        if (args[1]?.includes("mono-agent-maintenance")) clock = 50;
        return result;
      };
      const expired = await inventoryOf(h, { launchctl, includeHelperCapabilities: true, budgetMs: 50, clock: () => clock });
      expect(expired.services[0]?.ownershipEvidence).toBe("loaded");
      expect(expired.details[0]?.helperSourceGuard).toBeNull();
      expect(probe).not.toHaveBeenCalled();
    } finally { probe.mockRestore(); }
  });

  it.each(["budget", "caller abort"] as const)("stops waiting for an in-flight capability probe on %s", async (reason) => {
    const h = host();
    h.load(h.addAgent("atlas"));
    h.load(h.addAgent("beacon"));
    const abort = new AbortController();
    let started!: (signal: AbortSignal | undefined) => void;
    const inFlight = new Promise<AbortSignal | undefined>((resolve) => { started = resolve; });
    const probe = vi.spyOn(maintenanceProof, "readManagedRuntimeUpdateCapabilities").mockImplementation(async ({ signal }) => {
      started(signal);
      // Model an outstanding syscall that does not immediately return on abort.
      return await new Promise(() => undefined);
    });
    vi.useFakeTimers();
    try {
      let clock = 0;
      const launchctl: typeof h.launchctl = async (args) => {
        const result = await h.launchctl(args);
        if (args[1]?.includes("maintenance.beacon")) clock = 75;
        return result;
      };
      const pending = inventoryOf(h, { launchctl, includeHelperCapabilities: true, budgetMs: 100, clock: () => clock, signal: abort.signal });
      const signal = await inFlight;
      expect(signal?.aborted).toBe(false);
      if (reason === "budget") {
        await vi.advanceTimersByTimeAsync(24);
        expect(signal?.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
      } else abort.abort();
      expect(signal?.aborted).toBe(true);
      const inventory = await pending;
      expect(inventory.services.map((service) => service.ownershipEvidence)).toEqual(["loaded", "loaded"]);
      expect(inventory.details.map((detail) => detail.helperSourceGuard)).toEqual([null, null]);
      expect(probe).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); probe.mockRestore(); }
  });

  it("passes the remaining budget and cancels the launchctl probe already in flight", async () => {
    const h = host();
    h.addAgent("atlas");
    const abort = new AbortController();
    let probeStarted!: () => void;
    const started = new Promise<void>((resolve) => { probeStarted = resolve; });
    const launchctl = vi.fn<Parameters<typeof collectUpdateInventory>[1]["launchctl"]>(async (_args, options) => {
      probeStarted();
      return await new Promise((resolve) => {
        // Bounded even if a regression stops passing the signal to the fake.
        const timer = setTimeout(() => resolve({ code: 0, stdout: "", stderr: "" }), 200);
        options?.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          resolve({ code: 130, stdout: "", stderr: "cancelled" });
        }, { once: true });
      });
    });
    let clock = 0;
    const pending = inventoryOf(h, { launchctl, budgetMs: 250, clock: () => clock++ === 0 ? 0 : 75, signal: abort.signal });
    await started;
    abort.abort();
    expect(launchctl).toHaveBeenCalledExactlyOnceWith(expect.arrayContaining(["print"]), { timeoutMs: 175, signal: abort.signal });
    expect((await pending).services[0]).toMatchObject({ loaded: null, ownership: "unknown" });
  });

  it("caps the print subprocess by the inventory's remaining timeout and forwards its signal", async () => {
    const run = vi.spyOn(boundedProcess, "runBoundedProcess").mockResolvedValue({ code: 124, timedOut: true, truncated: false, stdout: "", stderr: "" });
    try {
      const signal = new AbortController().signal;
      const printer = createLaunchctlPrinter(1_000);
      await printer(["print", "gui/501/com.mono-agent.atlas"], { timeoutMs: 120, signal });
      expect(run).toHaveBeenCalledExactlyOnceWith("/bin/launchctl", expect.any(Array), expect.objectContaining({ timeoutMs: 120, signal }));
    } finally { run.mockRestore(); }
  });

  it("the production printer refuses every verb except print", async () => {
    const printer = createLaunchctlPrinter(1_000);
    await expect(printer(["bootout", "gui/501/com.mono-agent.atlas"])).rejects.toThrow(/only run/u);
    await expect(printer(["print", "gui/501/x;rm"])).rejects.toThrow(/only run/u);
  });
});
