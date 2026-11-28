import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { MANAGED_BACKGROUND_WORKER_ENV } from "../service/background/background-environment.js";
import {
  buildLaunchdMaintenancePlistXml,
  buildLaunchdProgramArguments,
  deriveLaunchdLabel,
  WEB_LAUNCHD_LABEL,
} from "../service/launchd/launchd.js";
import type { LaunchctlRunner } from "../service/launchd/launchd.js";
import { collectUpdateInventory } from "../service/update/inventory.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface Host {
  readonly root: string;
  readonly home: string;
  readonly launchAgents: string;
  readonly ownCli: string;
  readonly foreignCli: string;
  readonly launchctlCalls: string[][];
  readonly loaded: Set<string>;
  /** Exact `launchctl print` output per label, for loaded definitions. */
  readonly printed: Map<string, string>;
  readonly launchctl: LaunchctlRunner;
  addAgent(name: string, options?: { readonly controllerCli?: string; readonly helper?: "valid" | "malformed" | "none" }): string;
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
  const loaded = new Set<string>();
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
    loaded,
    printed,
    launchctl: async (args) => {
      launchctlCalls.push([...args]);
      const label = args[1]?.split("/").at(-1) ?? "";
      return loaded.has(label) ? { code: 0, stdout: printed.get(label) ?? "state = running\n", stderr: "" } : { code: 113, stdout: "", stderr: "Could not find service" };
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
      if (options.helper === "malformed") writePrivate(helperPath, "<plist><dict><key>Label</key><string>");
      else if (options.helper !== "none") {
        writePrivate(helperPath, buildLaunchdMaintenancePlistXml({
          label: helperLabel,
          nodePath: "/usr/local/bin/node",
          cliPath: join(home, ".mono-agent", "runtimes", "agent-app", "0.27.1", "closure", "dist", "launchd-maintenance-entry.js"),
          configPath,
          cwd: join(home, ".mono-agent"),
          controllerCliPath: options.controllerCli ?? ownCli,
          agentCwd: agentDir,
          agentPath: "/usr/bin:/bin",
          expectedManagedRuntimeLaunch: "proof_abc123",
          environment: { PATH: "/usr/bin:/bin" },
          calendarMinute: 7,
        }));
      }
      return label;
    },
  };
}

describe("update inventory", () => {
  it("classifies owned, managed-elsewhere, unloaded, malformed and helper-less services", async () => {
    const h = host();
    const ownAlias = join(h.root, "alias-checkout");
    symlinkSync(join(h.root, "checkout"), ownAlias);
    const atlas = h.addAgent("atlas", { controllerCli: join(ownAlias, "packages", "app", "dist", "cli.js") });
    h.addAgent("beacon", { controllerCli: h.foreignCli });
    h.addAgent("comet");
    const delta = h.addAgent("delta", { helper: "malformed" });
    h.addAgent("echo", { helper: "none" });
    h.addAgent("fable", { controllerCli: join(h.root, "removed-install", "dist", "cli.js") });
    writeFileSync(join(h.launchAgents, `${WEB_LAUNCHD_LABEL}.plist`), "<plist/>\n", { mode: 0o600 });
    writeFileSync(join(h.launchAgents, "com.example.unrelated.plist"), "<plist/>\n", { mode: 0o600 });
    h.loaded.add(atlas);
    h.loaded.add(delta);
    h.loaded.add(WEB_LAUNCHD_LABEL);

    const inventory = await collectUpdateInventory(h.ownCli, {
      platform: "darwin", homeDir: h.home, uid: 501, launchctl: h.launchctl,
    });
    expect(inventory.platform).toBe("launchd");
    const byName = Object.fromEntries(inventory.services.map((service) => [service.displayName, service]));
    expect(Object.keys(byName).sort()).toEqual(["Web console", "atlas", "beacon", "comet", "delta", "echo", "fable"]);
    expect(byName.atlas).toMatchObject({ kind: "agent", ownership: "owned", loaded: true });
    expect(byName.beacon).toMatchObject({ ownership: "managed-elsewhere", loaded: false });
    expect(byName.comet).toMatchObject({ ownership: "owned", loaded: false });
    expect(byName.delta).toMatchObject({ ownership: "unknown", loaded: true, ownershipReason: expect.stringContaining("malformed") });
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
    expect(atlasDetail).toMatchObject({ label: atlas, configPath: join(h.root, "agents", "atlas", "mono-agent.config.json") });
    // Read-only: launchctl is only ever asked to print.
    expect(h.launchctlCalls.every((args) => args[0] === "print")).toBe(true);
  });

  it("does not claim a service whose loaded definition differs from the plist on disk", async () => {
    const h = host();
    const label = h.addAgent("atlas");
    const staleConfig = join(h.root, "agents", "atlas-old", "mono-agent.config.json");
    const args = buildLaunchdProgramArguments({
      label,
      nodePath: "/usr/local/bin/node",
      cliPath: join(h.home, ".mono-agent", "runtimes", "agent-app", "closure", "dist", "cli.js"),
      configPath: staleConfig,
      cwd: join(h.root, "agents", "atlas-old"),
      expectedBackgroundSnapshot: "snapshot_abc",
      expectedManagedRuntimeLaunch: "proof_abc",
      stdoutPath: join(h.home, ".mono-agent", "logs", "out.log"),
      stderrPath: join(h.home, ".mono-agent", "logs", "err.log"),
      environment: { [MANAGED_BACKGROUND_WORKER_ENV]: "1", PATH: "/usr/bin:/bin" },
    });
    h.printed.set(label, [
      `${label} = {`,
      `\tpath = ${join(h.launchAgents, `${label}.plist`)}`,
      "\tprogram = /usr/bin/env",
      `\tworking directory = ${join(h.root, "agents", "atlas-old")}`,
      `\tstdout path = ${join(h.home, ".mono-agent", "logs", "out.log")}`,
      `\tstderr path = ${join(h.home, ".mono-agent", "logs", "err.log")}`,
      "\targuments = {",
      ...args.map((argument) => `\t\t${argument}`),
      "\t}",
      "\tpid = 4242",
      "}",
    ].join("\n"));
    h.loaded.add(label);
    const inventory = await collectUpdateInventory(h.ownCli, {
      platform: "darwin", homeDir: h.home, uid: 501, launchctl: h.launchctl,
    });
    expect(inventory.services).toEqual([expect.objectContaining({
      displayName: "atlas", ownership: "unknown", loaded: true, ownershipReason: expect.stringContaining("loaded definition differs"),
    })]);
  });

  it("fills web-console ownership once its controller CLI is recorded", async () => {
    const h = host();
    writeFileSync(join(h.launchAgents, `${WEB_LAUNCHD_LABEL}.plist`), "<plist/>\n", { mode: 0o600 });
    const inventory = await collectUpdateInventory(h.ownCli, {
      platform: "darwin", homeDir: h.home, uid: 501, launchctl: h.launchctl, webControllerCli: async () => h.foreignCli,
    });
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
});
