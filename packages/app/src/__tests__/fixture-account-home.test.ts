import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
  assertFixtureLaunchctlArguments,
  isFixtureScopedServiceLabel,
  defaultFixtureAccountHomeProbe,
  FIXTURE_ACCOUNT_HOME_ENV,
  FIXTURE_ACCOUNT_HOME_MARKER_FILE,
  FIXTURE_ACCOUNT_HOME_MARKER_SCHEMA,
  FIXTURE_SCOPED_PRODUCTION_LABELS,
  fixtureScopeEnvironment,
  resolveFixtureAccountScope,
  scopedFixedServiceLabel,
} from "../host/fixture-account-home.js";
import type { FixtureAccountHomeProbe, FixtureAccountScope, FixturePlistProbe } from "../host/fixture-account-home.js";
import {
  launchdPathsFor,
  PRODUCTION_WEB_LAUNCHD_LABEL,
  PRODUCTION_WEB_MAINTENANCE_LAUNCHD_LABEL,
  WEB_LAUNCHD_LABEL,
  WEB_MAINTENANCE_LAUNCHD_LABEL,
} from "../service/launchd/launchd.js";
import { managedWebLogMaintenanceEnvironment } from "../service/launchd/managed-web-maintenance-environment.js";
import { PRODUCTION_UPDATER_LAUNCHD_LABEL, UPDATER_LAUNCHD_LABEL } from "../service/update/apply-updater.js";
import { managedWebPaths } from "../service/web/web-maintenance-paths.js";

const FIXTURE_ID = "0123456789abcdef0123456789abcdef";
let scratch: string | undefined;

afterEach(async () => {
  if (scratch !== undefined) await rm(scratch, { recursive: true, force: true });
  scratch = undefined;
});

/** A valid fixture home under the real system temp directory. */
async function validFixture(marker: unknown = { schema: FIXTURE_ACCOUNT_HOME_MARKER_SCHEMA, fixtureId: FIXTURE_ID }): Promise<string> {
  scratch = await realpath(await mkdtemp(join(tmpdir(), "mono-agent-fixture-test-")));
  const home = join(scratch, "home");
  await mkdir(home, { mode: 0o700 });
  await chmod(home, 0o700);
  await writeFile(join(home, FIXTURE_ACCOUNT_HOME_MARKER_FILE), typeof marker === "string" ? marker : JSON.stringify(marker), { mode: 0o600 });
  return home;
}

/** Real probes, but the "real account home" is a fictional path that cannot overlap the temp dir. */
function probe(overrides: Partial<FixtureAccountHomeProbe> = {}): FixtureAccountHomeProbe {
  const real = defaultFixtureAccountHomeProbe();
  return {
    ...real,
    realAccountHome: () => "/home/example",
    realpath: (path) => (path === "/home/example" ? path : real.realpath(path)),
    ...overrides,
  };
}

describe("fixture account home seam", () => {
  it("is off when the variable is unset", () => {
    expect(resolveFixtureAccountScope(undefined, { HOME: "/home/example" })).toBeUndefined();
  });

  it("accepts a canonical, private, marked temp directory and derives a non-production label suffix", async () => {
    const home = await validFixture();
    const scope = resolveFixtureAccountScope(home, { HOME: home }, probe());
    expect(scope).toEqual({ home, fixtureId: FIXTURE_ID, labelSuffix: ".fixture-0123456789abcdef" });
    for (const label of [PRODUCTION_WEB_LAUNCHD_LABEL, PRODUCTION_WEB_MAINTENANCE_LAUNCHD_LABEL, PRODUCTION_UPDATER_LAUNCHD_LABEL]) {
      const scoped = scopedFixedServiceLabel(label, scope);
      expect(scoped).not.toBe(label);
      expect(scoped.startsWith(`${label}.fixture-`)).toBe(true);
      expect(scoped.startsWith("com.mono-agent.")).toBe(false);
    }
    expect(fixtureScopeEnvironment(scope)).toEqual({ [FIXTURE_ACCOUNT_HOME_ENV]: home, HOME: home });
  });

  it.each([
    ["a relative path", "relative/home"],
    ["an empty value", ""],
    ["a non-normalized path", "/tmp/../tmp/x"],
  ])("refuses %s", (_name, value) => {
    expect(() => resolveFixtureAccountScope(value, { HOME: value }, probe())).toThrow(/Refusing to run/u);
  });

  it("refuses a directory outside the system temporary directory", async () => {
    const home = await validFixture();
    const elsewhere = await realpath(await mkdtemp(join(tmpdir(), "mono-agent-fixture-other-")));
    try {
      expect(() => resolveFixtureAccountScope(home, { HOME: home }, probe({ tmpdir: () => elsewhere })))
        .toThrow(/not strictly inside the system temporary directory/u);
    } finally { await rm(elsewhere, { recursive: true, force: true }); }
  });

  it("refuses the temp directory itself", async () => {
    const temp = await realpath(tmpdir());
    expect(() => resolveFixtureAccountScope(temp, { HOME: temp }, probe())).toThrow(/Refusing to run/u);
  });

  it("refuses a directory that overlaps the real account home", async () => {
    const home = await validFixture();
    expect(() => resolveFixtureAccountScope(home, { HOME: home }, probe({ realAccountHome: () => scratch!, realpath: (path) => defaultFixtureAccountHomeProbe().realpath(path) })))
      .toThrow(/overlaps the real account home/u);
  });

  it("refuses a symlinked alias", async () => {
    const home = await validFixture();
    const alias = join(scratch!, "alias");
    await symlink(home, alias);
    expect(() => resolveFixtureAccountScope(alias, { HOME: alias }, probe())).toThrow(/not canonical/u);
  });

  it("refuses a wrong directory mode", async () => {
    const home = await validFixture();
    await chmod(home, 0o755);
    expect(() => resolveFixtureAccountScope(home, { HOME: home }, probe())).toThrow(/mode is not 0700/u);
  });

  it("refuses a directory owned by another user", async () => {
    const home = await validFixture();
    const real = defaultFixtureAccountHomeProbe();
    expect(() => resolveFixtureAccountScope(home, { HOME: home }, probe({ getuid: () => real.getuid() + 1 })))
      .toThrow(/not owned by the current user/u);
  });

  it("refuses when HOME names a different directory", async () => {
    const home = await validFixture();
    expect(() => resolveFixtureAccountScope(home, { HOME: "/home/example" }, probe())).toThrow(/HOME does not name/u);
  });

  it("refuses a missing marker", async () => {
    const home = await validFixture();
    await rm(join(home, FIXTURE_ACCOUNT_HOME_MARKER_FILE));
    expect(() => resolveFixtureAccountScope(home, { HOME: home }, probe())).toThrow(/marker file is missing/u);
  });

  it("refuses a marker that is not owner-only", async () => {
    const home = await validFixture();
    await chmod(join(home, FIXTURE_ACCOUNT_HOME_MARKER_FILE), 0o644);
    expect(() => resolveFixtureAccountScope(home, { HOME: home }, probe())).toThrow(/owner-only/u);
  });

  it("refuses a symlinked marker", async () => {
    const home = await validFixture();
    const target = join(scratch!, "marker.json");
    await writeFile(target, JSON.stringify({ schema: FIXTURE_ACCOUNT_HOME_MARKER_SCHEMA, fixtureId: FIXTURE_ID }), { mode: 0o600 });
    await rm(join(home, FIXTURE_ACCOUNT_HOME_MARKER_FILE));
    await symlink(target, join(home, FIXTURE_ACCOUNT_HOME_MARKER_FILE));
    expect(() => resolveFixtureAccountScope(home, { HOME: home }, probe())).toThrow(/not a regular file/u);
  });

  it.each([
    ["invalid JSON", "{broken", /not valid JSON/u],
    ["an array", "[]", /not an object/u],
    ["extra fields", { schema: FIXTURE_ACCOUNT_HOME_MARKER_SCHEMA, fixtureId: FIXTURE_ID, extra: 1 }, /unexpected fields/u],
    ["a wrong schema", { schema: "mono-agent-fixture-account-home/v0", fixtureId: FIXTURE_ID }, /schema is unsupported/u],
    ["a short fixture id", { schema: FIXTURE_ACCOUNT_HOME_MARKER_SCHEMA, fixtureId: "abc" }, /fixture id/u],
    ["an uppercase fixture id", { schema: FIXTURE_ACCOUNT_HOME_MARKER_SCHEMA, fixtureId: FIXTURE_ID.toUpperCase() }, /fixture id/u],
  ])("refuses a marker with %s", async (_name, marker, message) => {
    const home = await validFixture(marker);
    expect(() => resolveFixtureAccountScope(home, { HOME: home }, probe())).toThrow(message);
  });
});

describe("production identity without the seam", () => {
  it("keeps every fixed label, path and plist environment byte-identical", () => {
    expect(WEB_LAUNCHD_LABEL).toBe("com.mono-agent-web");
    expect(WEB_MAINTENANCE_LAUNCHD_LABEL).toBe("com.mono-agent-web-maintenance");
    expect(UPDATER_LAUNCHD_LABEL).toBe("com.mono-agent-update");
    expect(fixtureScopeEnvironment()).toEqual({});
    expect(managedWebLogMaintenanceEnvironment()).toEqual({ PATH: "/usr/bin:/bin", MONO_AGENT_MANAGED_WEB_LOG_MAINTENANCE: "1" });
    expect(managedWebPaths("/home/example")).toEqual({
      stateDir: "/home/example/.mono-agent/web",
      recordPath: "/home/example/.mono-agent/web/service.json",
      tailscalePath: "/home/example/.mono-agent/web/tailscale-serve.json",
      monitorStatusPath: "/home/example/.mono-agent/web/log-monitor-status.json",
      maintenanceStatusPath: "/home/example/.mono-agent/web/log-maintenance-status.json",
      maintenancePlistPath: "/home/example/Library/LaunchAgents/com.mono-agent-web-maintenance.plist",
      launchd: {
        launchAgentsDir: "/home/example/Library/LaunchAgents",
        logDir: "/home/example/.mono-agent/web/logs",
        plistPath: "/home/example/Library/LaunchAgents/com.mono-agent-web.plist",
        stdoutPath: "/home/example/.mono-agent/web/logs/web.out.log",
        stderrPath: "/home/example/.mono-agent/web/logs/web.err.log",
      },
    });
    expect(launchdPathsFor("com.mono-agent.example-0123abcd", "/home/example").plistPath)
      .toBe("/home/example/Library/LaunchAgents/com.mono-agent.example-0123abcd.plist");
    expect(() => assertFixtureLaunchctlArguments(["bootout", "gui/501/com.mono-agent-web"], undefined)).not.toThrow();
  });
});

describe("fixture launchctl guard", () => {
  const scope: FixtureAccountScope = { home: "/tmp/example-fixture/root", fixtureId: FIXTURE_ID, labelSuffix: ".fixture-0123456789abcdef" };
  const webPlist = "/tmp/example-fixture/root/Library/LaunchAgents/com.mono-agent-web.fixture-0123456789abcdef.plist";
  const plistText = (label: string): string => `<plist><dict>\n  <key>Label</key>\n  <string>${label}</string>\n</dict></plist>\n`;
  /** In-memory plist probe: one owner-only, single-link regular file per entry. */
  function plistProbe(files: Record<string, { text: string; mode?: number; nlink?: number; realpath?: string; symlink?: boolean }>): FixturePlistProbe {
    return {
      lstat: (path) => {
        const file = files[path];
        if (file === undefined) throw Object.assign(new Error("missing"), { code: "ENOENT" });
        return {
          isFile: () => file.symlink !== true,
          isSymbolicLink: () => file.symlink === true,
          uid: 501,
          mode: file.mode ?? 0o100600,
          nlink: file.nlink ?? 1,
          size: file.text.length,
        };
      },
      realpath: (path) => files[path]?.realpath ?? path,
      read: (path) => files[path]!.text,
      getuid: () => 501,
    };
  }
  const goodProbe = plistProbe({ [webPlist]: { text: plistText("com.mono-agent-web.fixture-0123456789abcdef") } });

  it("admits fixture agent labels (agent grammar, fixture segment) and never a real agent's label", () => {
    const agentPlist = "/tmp/example-fixture/root/Library/LaunchAgents/com.mono-agent.fx0123456789abcdef-1a2b3c4d.plist";
    const probe = plistProbe({ [agentPlist]: { text: plistText("com.mono-agent.fx0123456789abcdef-1a2b3c4d") } });
    expect(isFixtureScopedServiceLabel("com.mono-agent.fx0123456789abcdef-1a2b3c4d", scope)).toBe(true);
    expect(isFixtureScopedServiceLabel("com.mono-agent-maintenance.fx0123456789abcdef-1a2b3c4d", scope)).toBe(true);
    for (const label of ["com.mono-agent.example-1a2b3c4d", "com.mono-agent.fx0123456789abcdee-1a2b3c4d", "com.mono-agent.fx0123456789abcdef-1a2b3c4d.x"]) {
      expect(isFixtureScopedServiceLabel(label, scope)).toBe(false);
    }
    expect(() => assertFixtureLaunchctlArguments(["bootstrap", "gui/501", agentPlist], scope, probe)).not.toThrow();
    expect(() => assertFixtureLaunchctlArguments(["bootout", "gui/501/com.mono-agent.fx0123456789abcdef-1a2b3c4d"], scope, probe)).not.toThrow();
    expect(() => assertFixtureLaunchctlArguments(["bootout", "gui/501/com.mono-agent-maintenance.fx0123456789abcdef-1a2b3c4d"], scope, probe)).not.toThrow();
    expect(() => assertFixtureLaunchctlArguments(["bootout", "gui/501/com.mono-agent.example-1a2b3c4d"], scope, probe)).toThrow();
    const realAgent = plistProbe({ [agentPlist]: { text: plistText("com.mono-agent.example-1a2b3c4d") } });
    expect(() => assertFixtureLaunchctlArguments(["bootstrap", "gui/501", agentPlist], scope, realAgent)).toThrow();
  });

  it("pins its label list to the production constants", () => {
    expect([...FIXTURE_SCOPED_PRODUCTION_LABELS]).toEqual([
      PRODUCTION_WEB_LAUNCHD_LABEL,
      PRODUCTION_WEB_MAINTENANCE_LAUNCHD_LABEL,
      PRODUCTION_UPDATER_LAUNCHD_LABEL,
    ]);
  });

  it.each([
    [["print", "gui/501/com.mono-agent-web"]],
    [["list"]],
    [["bootstrap", "gui/501", webPlist]],
    [["bootout", "gui/501/com.mono-agent-web.fixture-0123456789abcdef"]],
    [["kickstart", "-k", "gui/501/com.mono-agent-web-maintenance.fixture-0123456789abcdef"]],
  ])("allows %j", (args) => {
    expect(() => assertFixtureLaunchctlArguments(args, scope, goodProbe)).not.toThrow();
  });

  it.each([
    ["a production label", [["bootout", "gui/501/com.mono-agent-web"]], goodProbe],
    ["a non-fixture plist path", [["bootstrap", "gui/501", "/home/example/Library/LaunchAgents/com.mono-agent-web.plist"]], goodProbe],
    ["the fixture root as a plist", [["bootstrap", "gui/501", "/tmp/example-fixture/root"]], goodProbe],
    ["path-form bootout", [["bootout", "gui/501", webPlist]], goodProbe],
    ["a suffixed label that is not one of the three", [["kickstart", "gui/501/com.example.fixture-0123456789abcdef"]], goodProbe],
    ["a production helper kickstart", [["kickstart", "-k", "gui/501/com.mono-agent-web-maintenance"]], goodProbe],
    ["an agent label", [["kill", "TERM", "gui/501/com.mono-agent.example-0123abcd"]], goodProbe],
    ["a production disable", [["disable", "gui/501/com.mono-agent-update"]], goodProbe],
    ["an unknown subcommand", [["remove", "com.mono-agent-web.fixture-0123456789abcdef"]], goodProbe],
    ["a fixture plist naming a production label", [["bootstrap", "gui/501", webPlist]], plistProbe({ [webPlist]: { text: plistText("com.mono-agent-web") } })],
    ["a fixture plist with two labels", [["bootstrap", "gui/501", webPlist]], plistProbe({ [webPlist]: { text: plistText("com.mono-agent-web.fixture-0123456789abcdef") + plistText("com.mono-agent-web") } })],
    ["a group-readable plist", [["bootstrap", "gui/501", webPlist]], plistProbe({ [webPlist]: { text: plistText("com.mono-agent-web.fixture-0123456789abcdef"), mode: 0o100640 } })],
    ["a hard-linked plist", [["bootstrap", "gui/501", webPlist]], plistProbe({ [webPlist]: { text: plistText("com.mono-agent-web.fixture-0123456789abcdef"), nlink: 2 } })],
    ["a plist behind a symlink hop", [["bootstrap", "gui/501", webPlist]], plistProbe({ [webPlist]: { text: plistText("com.mono-agent-web.fixture-0123456789abcdef"), realpath: "/home/example/elsewhere.plist" } })],
    ["a symlinked plist", [["bootstrap", "gui/501", webPlist]], plistProbe({ [webPlist]: { text: plistText("com.mono-agent-web.fixture-0123456789abcdef"), symlink: true } })],
    ["a missing plist", [["bootstrap", "gui/501", webPlist]], plistProbe({})],
  ])("refuses %s", (_name, [args], probe) => {
    expect(() => assertFixtureLaunchctlArguments(args!, scope, probe)).toThrow(/outside the internal fixture account home allowlist/u);
  });
});

describe.skipIf(process.platform === "win32")("fixture seam in a real child process (built graph)", () => {
  const distUrl = (path: string): string => pathToFileURL(join(import.meta.dirname, "..", "..", "dist", path)).href;
  const script = `
    const [{ accountHomeDirectory }, launchd, updater, paths] = await Promise.all([
      import(${JSON.stringify(distUrl("host/account-home.js"))}),
      import(${JSON.stringify(distUrl("service/launchd/launchd.js"))}),
      import(${JSON.stringify(distUrl("service/update/apply-updater.js"))}),
      import(${JSON.stringify(distUrl("service/web/web-maintenance-paths.js"))}),
    ]);
    process.stdout.write(JSON.stringify({
      home: accountHomeDirectory(),
      web: launchd.WEB_LAUNCHD_LABEL,
      maintenance: launchd.WEB_MAINTENANCE_LAUNCHD_LABEL,
      updater: updater.UPDATER_LAUNCHD_LABEL,
      plist: paths.managedWebPaths().launchd.plistPath,
    }));`;
  /** Generated fixture plists and the intent validator, evaluated inside the scope. */
  const plistScript = `
    const [launchd, maintenance, updater, web, logs, paths] = await Promise.all([
      import(${JSON.stringify(distUrl("service/launchd/launchd.js"))}),
      import(${JSON.stringify(distUrl("service/launchd/managed-web-maintenance-environment.js"))}),
      import(${JSON.stringify(distUrl("service/update/apply-updater.js"))}),
      import(${JSON.stringify(distUrl("service/web/service.js"))}),
      import(${JSON.stringify(distUrl("service/launchd/launchd-logs.js"))}),
      import(${JSON.stringify(distUrl("service/web/web-maintenance-paths.js"))}),
    ]);
    const webEnv = web.managedWebWorkerEnvironment({ ...process.env, TMPDIR: "/home/example/tmp", TMP: "/home/example/tmp", TEMP: "/home/example/tmp" }, undefined);
    const webPlist = launchd.buildWebPlistXml({ label: launchd.WEB_LAUNCHD_LABEL, nodePath: "/opt/example/node", cliPath: "/opt/example/dist/cli.js",
      cwd: "/opt/example", host: "127.0.0.1", port: 50123, theme: "evergreen", stdoutPath: "/opt/example/out.log", stderrPath: "/opt/example/err.log", environment: webEnv });
    const maintenanceArgs = launchd.buildEnvironmentArguments(maintenance.managedWebLogMaintenanceEnvironment());
    const updaterPlist = updater.buildUpdaterPlistXml({ label: updater.UPDATER_LAUNCHD_LABEL, nodePath: "/opt/example/node",
      entryPath: "/opt/example/dist/update-apply-runner-entry.js", launchProof: "cHJvb2Y", operationId: "op-0123456789", cwd: "/opt/example", environment: updater.updaterEnvironment() });
    const intent = async (label) => {
      try {
        await logs.beginLaunchdLogMaintenanceIntent(paths.managedWebPaths().launchd, { version: 1, phase: "stopping", label, plistFingerprint: "example:1" });
        return "accepted";
      } catch (error) { return /invalid label/u.test(String(error)) ? "invalid label" : "accepted"; }
    };
    process.stdout.write(JSON.stringify({
      webPlist, maintenanceArgs, updaterPlist,
      scopedIntent: await intent(launchd.WEB_LAUNCHD_LABEL),
      productionIntent: await intent("com.mono-agent-web"),
    }));`;
  const run = (env: Record<string, string>, source = script) => spawnSync(process.execPath, ["--input-type=module", "-e", source], {
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...(process.env.TMPDIR === undefined ? {} : { TMPDIR: process.env.TMPDIR }), ...env },
    encoding: "utf8",
  });
  it("redirects the account home, labels and paths for a valid fixture", async () => {
    const home = await validFixture();
    const result = run({ HOME: home, [FIXTURE_ACCOUNT_HOME_ENV]: home });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      home,
      web: "com.mono-agent-web.fixture-0123456789abcdef",
      maintenance: "com.mono-agent-web-maintenance.fixture-0123456789abcdef",
      updater: "com.mono-agent-update.fixture-0123456789abcdef",
      plist: join(home, "Library", "LaunchAgents", "com.mono-agent-web.fixture-0123456789abcdef.plist"),
    });
  });

  it("scopes every macOS launcher identity, so a fixture bundle can never carry a production id", async () => {
    const home = await validFixture();
    const launcherScript = `
      const launcher = await import(${JSON.stringify(distUrl("service/launchd/launcher-paths.js"))});
      process.stdout.write(JSON.stringify({
        shared: launcher.sharedLauncherId(), name: launcher.sharedLauncherName(),
        bundle: launcher.sharedLauncherPaths(${JSON.stringify(home)}).bundle,
        console: launcher.launcherIdentifier(), agent: launcher.launcherIdentifier("/home/example/agent/mono-agent.config.json"),
        info: launcher.launcherInfoPlist(launcher.sharedLauncherId(), launcher.sharedLauncherName(), "shared"),
      }));`;
    const scoped = run({ HOME: home, [FIXTURE_ACCOUNT_HOME_ENV]: home }, launcherScript);
    expect(scoped.status, scoped.stderr).toBe(0);
    const out = JSON.parse(scoped.stdout) as Record<string, string>;
    expect(out.shared).toBe("dev.mono-agent.launcher.fixture-0123456789abcdef");
    expect(out.name).toBe("Mono Agent Fixture 0123456789abcdef");
    expect(out.bundle).toBe(join(home, ".mono-agent", "launchers", "Mono Agent Fixture 0123456789abcdef.app"));
    expect(out.console).toBe("dev.mono-agent.tcc.fixture-0123456789abcdef.console");
    expect(out.agent).toMatch(/^dev\.mono-agent\.tcc\.fixture-0123456789abcdef\.agent\.[0-9a-f]{64}$/u);
    // No production identity anywhere in what the fixture would sign.
    for (const id of ["dev.mono-agent.launcher", "dev.mono-agent.tcc.console"]) expect(out.info).not.toContain(`<string>${id}</string>`);
    expect(out.info).not.toContain("<string>Mono Agent</string>");
    // Production (seam off) is unchanged.
    const production = run({ HOME: "/home/example" }, launcherScript);
    expect(production.status, production.stderr).toBe(0);
    expect(JSON.parse(production.stdout)).toMatchObject({ shared: "dev.mono-agent.launcher", name: "Mono Agent", console: "dev.mono-agent.tcc.console" });
  });

  it("derives fixture-scoped agent labels and addresses only fixture agent folders", async () => {
    const home = await validFixture();
    await mkdir(join(home, "agents", "alpha"), { recursive: true, mode: 0o700 });
    const agentScript = `
      const [launchd, target] = await Promise.all([
        import(${JSON.stringify(distUrl("service/launchd/launchd.js"))}),
        import(${JSON.stringify(distUrl("service/background/target.js"))}),
      ]);
      const resolveIn = async (cwd) => { try { return (await target.resolveInstanceTarget({ args: {}, env: {}, cwd, cliPath: "/opt/example/dist/cli.js" })).label; } catch (error) { return "refused: " + error.message; } };
      process.stdout.write(JSON.stringify({
        label: launchd.deriveLaunchdLabel(${JSON.stringify(join(home, "agents", "alpha", "mono-agent.config.json"))}),
        inside: await resolveIn(${JSON.stringify(join(home, "agents", "alpha"))}),
        outside: await resolveIn("/"),
      }));`;
    const result = run({ HOME: home, [FIXTURE_ACCOUNT_HOME_ENV]: home }, agentScript);
    expect(result.status, result.stderr).toBe(0);
    const out = JSON.parse(result.stdout) as { label: string; inside: string; outside: string };
    expect(out.label).toMatch(/^com\.mono-agent\.fx0123456789abcdef-[0-9a-f]{8}$/u);
    expect(out.inside).toBe(out.label);
    expect(out.outside).toMatch(/^refused: .*inside the fixture home/u);
  });

  it("reconciles only fixture-scoped loaded labels in the strict roster", async () => {
    const home = await validFixture();
    const inventoryScript = `
      const { collectUpdateInventory } = await import(${JSON.stringify(distUrl("service/update/inventory.js"))});
      const strict = async (loaded) => {
        try {
          await collectUpdateInventory("/opt/example/dist/cli.js", { platform: "darwin", homeDir: ${JSON.stringify(home)}, uid: 501, strict: true,
            launchctl: async () => ({ code: 113, stdout: "", stderr: "Could not find service" }),
            listDirectory: async () => [], listLoadedLabels: async () => loaded });
          return "ok";
        } catch (error) { return error.code ?? String(error); }
      };
      process.stdout.write(JSON.stringify({
        realAgent: await strict(["com.mono-agent.example-1a2b3c4d", "com.mono-agent-web"]),
        fixtureAgent: await strict(["com.mono-agent.fx0123456789abcdef-1a2b3c4d"]),
      }));`;
    const result = run({ HOME: home, [FIXTURE_ACCOUNT_HOME_ENV]: home }, inventoryScript);
    expect(result.status, result.stderr).toBe(0);
    // The owner's real jobs are outside the fixture roster; a loaded fixture agent without its plist is refused.
    expect(JSON.parse(result.stdout)).toEqual({ realAgent: "ok", fixtureAgent: "loaded-without-definition" });
  });

  it("refuses to load at all for an invalid fixture instead of falling back", async () => {
    const home = await validFixture();
    await chmod(home, 0o755);
    const result = run({ HOME: home, [FIXTURE_ACCOUNT_HOME_ENV]: home });
    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Refusing to run");
  });

  it("refuses a scoped process whose temp root differs from the fixture's", async () => {
    const home = await validFixture();
    const elsewhere = join(scratch!, "other-temp");
    await mkdir(elsewhere, { mode: 0o700 });
    const result = run({ HOME: home, [FIXTURE_ACCOUNT_HOME_ENV]: home, TMPDIR: elsewhere });
    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("not strictly inside the system temporary directory");
  });

  it("generates fixture plists without any temp-root override and accepts only the scoped web intent label", async () => {
    const home = await validFixture();
    const result = run({ HOME: home, [FIXTURE_ACCOUNT_HOME_ENV]: home }, plistScript);
    expect(result.status, result.stderr).toBe(0);
    const out = JSON.parse(result.stdout) as { webPlist: string; maintenanceArgs: string[]; updaterPlist: string; scopedIntent: string; productionIntent: string };
    for (const text of [out.webPlist, out.updaterPlist, out.maintenanceArgs.join("\n")]) {
      expect(text).not.toMatch(/\b(?:TMPDIR|TMP|TEMP)=/u);
      expect(text).toContain(`${FIXTURE_ACCOUNT_HOME_ENV}=${home}`);
      expect(text).toContain(`HOME=${home}`);
    }
    expect(out.scopedIntent).toBe("accepted");
    expect(out.productionIntent).toBe("invalid label");
  });
});

describe("production web worker environment", () => {
  it("keeps the caller's temp-root variables when the seam is off", async () => {
    const { managedWebWorkerEnvironment } = await import("../service/web/service.js");
    const env = managedWebWorkerEnvironment({ HOME: "/home/example", TMPDIR: "/home/example/tmp", PATH: "/usr/bin" }, undefined);
    expect(env.TMPDIR).toBe("/home/example/tmp");
    expect(env[FIXTURE_ACCOUNT_HOME_ENV]).toBeUndefined();
  });
});
