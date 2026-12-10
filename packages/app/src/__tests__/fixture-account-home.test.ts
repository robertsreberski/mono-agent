import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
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
/**
 * Several suites below run the COMPILED graph (packages/app/dist) in child
 * processes, as launchd would, like the other dist-graph tests in this
 * package. The repository's test pipelines build first. A bare package test
 * run without a build skips them with this reason; CI never skips them.
 */
const BUILT_GRAPH = existsSync(join(import.meta.dirname, "..", "..", "dist", "host", "fixture-account-home.js"));
const NEEDS_BUILD = "(needs the built app: pnpm --filter @mono-agent/app run build)";
if (!BUILT_GRAPH && process.env.CI !== undefined) {
  throw new Error(`fixture-account-home tests ${NEEDS_BUILD}; CI must build before testing`);
}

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

  it("addresses only this user's GUI domain, never another account's", () => {
    const web = "com.mono-agent-web.fixture-0123456789abcdef";
    expect(() => assertFixtureLaunchctlArguments(["bootstrap", "gui/501", webPlist], scope, goodProbe)).not.toThrow();
    expect(() => assertFixtureLaunchctlArguments(["bootstrap", "gui/502", webPlist], scope, goodProbe)).toThrow(/allowlist/u);
    expect(() => assertFixtureLaunchctlArguments(["bootout", `gui/501/${web}`], scope, goodProbe)).not.toThrow();
    for (const args of [["bootout", `gui/0/${web}`], ["kickstart", "-k", `gui/502/${web}`], ["kill", "TERM", `gui/502/${web}`], ["enable", `gui/502/${web}`]]) {
      expect(() => assertFixtureLaunchctlArguments(args, scope, goodProbe)).toThrow(/allowlist/u);
    }
  });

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

describe.skipIf(process.platform === "win32" || !BUILT_GRAPH)(`fixture seam in a real child process (built graph)${BUILT_GRAPH ? "" : ` ${NEEDS_BUILD}`}`, () => {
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
        shared: launcher.sharedLauncherId(), name: launcher.sharedLauncherName(), display: launcher.sharedLauncherDisplayName(),
        executable: launcher.sharedLauncherPaths(${JSON.stringify(home)}).executable,
        bundle: launcher.sharedLauncherPaths(${JSON.stringify(home)}).bundle,
        console: launcher.launcherIdentifier(), agent: launcher.launcherIdentifier("/home/example/agent/mono-agent.config.json"),
        info: launcher.launcherInfoPlist(launcher.sharedLauncherId(), launcher.sharedLauncherDisplayName(), "shared"),
      }));`;
    const scoped = run({ HOME: home, [FIXTURE_ACCOUNT_HOME_ENV]: home }, launcherScript);
    expect(scoped.status, scoped.stderr).toBe(0);
    const out = JSON.parse(scoped.stdout) as Record<string, string>;
    expect(out.shared).toBe("dev.mono-agent.launcher.fixture-0123456789abcdef");
    expect(out.display).toBe("Mono Agent Fixture 0123456789abcdef");
    // The bundle path and executable keep the production name: the signed
    // launcher (ABI 2) anchors its runtime to exactly this suffix, inside the fixture home.
    expect(out.name).toBe("Mono Agent");
    expect(out.bundle).toBe(join(home, ".mono-agent", "launchers", "Mono Agent.app"));
    expect(out.executable).toBe(join(home, ".mono-agent", "launchers", "Mono Agent.app", "Contents", "MacOS", "Mono Agent"));
    expect(out.console).toBe("dev.mono-agent.tcc.fixture-0123456789abcdef.console");
    expect(out.agent).toMatch(/^dev\.mono-agent\.tcc\.fixture-0123456789abcdef\.agent\.[0-9a-f]{64}$/u);
    // No production identity anywhere in what the fixture would sign.
    for (const id of ["dev.mono-agent.launcher", "dev.mono-agent.tcc.console"]) expect(out.info).not.toContain(`<string>${id}</string>`);
    expect(out.info).toContain("<key>CFBundleName</key><string>Mono Agent Fixture 0123456789abcdef</string>");
    expect(out.info).toContain("<key>CFBundleDisplayName</key><string>Mono Agent Fixture 0123456789abcdef</string>");
    // Production (seam off) is unchanged.
    const production = run({ HOME: "/home/example" }, launcherScript);
    expect(production.status, production.stderr).toBe(0);
    expect(JSON.parse(production.stdout)).toMatchObject({ shared: "dev.mono-agent.launcher", name: "Mono Agent", display: "Mono Agent", console: "dev.mono-agent.tcc.console" });
  });

  it("derives fixture-scoped agent labels and addresses only fixture agent folders", async () => {
    const home = await validFixture();
    await mkdir(join(home, "agents", "alpha"), { recursive: true, mode: 0o700 });
    const agentScript = `
      const [launchd, target] = await Promise.all([
        import(${JSON.stringify(distUrl("service/launchd/launchd.js"))}),
        import(${JSON.stringify(distUrl("service/background/target.js"))}),
      ]);
      const resolveIn = async (cwd, args = {}) => { try { return (await target.resolveInstanceTarget({ args, env: {}, cwd, cliPath: "/opt/example/dist/cli.js" })).label; } catch (error) { return "refused: " + error.message; } };
      process.stdout.write(JSON.stringify({
        label: launchd.deriveLaunchdLabel(${JSON.stringify(join(home, "agents", "alpha", "mono-agent.config.json"))}),
        inside: await resolveIn(${JSON.stringify(join(home, "agents", "alpha"))}),
        outside: await resolveIn("/"),
        linkedConfig: await resolveIn(${JSON.stringify(join(home, "agents", "beta"))}),
        envInside: await resolveIn(${JSON.stringify(join(home, "agents", "alpha"))}, { envFile: ".env" }),
        envOutside: await resolveIn(${JSON.stringify(join(home, "agents", "alpha"))}, { envFile: ${JSON.stringify(join(scratch!, "elsewhere.env"))} }),
        envLinked: await resolveIn(${JSON.stringify(join(home, "agents", "alpha"))}, { envFile: "linked.env" }),
      }));`;
    // An in-fixture config symlink and an in-fixture dotenv symlink, both pointing outside the fixture.
    await mkdir(join(home, "agents", "beta"), { recursive: true, mode: 0o700 });
    await writeFile(join(scratch!, "elsewhere.json"), "{}\n");
    await writeFile(join(scratch!, "elsewhere.env"), "EXAMPLE=1\n");
    await symlink(join(scratch!, "elsewhere.json"), join(home, "agents", "beta", "mono-agent.config.json"));
    await symlink(join(scratch!, "elsewhere.env"), join(home, "agents", "alpha", "linked.env"));
    const result = run({ HOME: home, [FIXTURE_ACCOUNT_HOME_ENV]: home }, agentScript);
    expect(result.status, result.stderr).toBe(0);
    const out = JSON.parse(result.stdout) as Record<string, string>;
    expect(out.label).toMatch(/^com\.mono-agent\.fx0123456789abcdef-[0-9a-f]{8}$/u);
    expect(out.inside).toBe(out.label);
    expect(out.outside).toMatch(/^refused: .*inside the fixture home/u);
    expect(out.linkedConfig).toMatch(/^refused: .*agent config/u);
    expect(out.envInside).toBe(out.label);
    expect(out.envOutside).toMatch(/^refused: .*dotenv file/u);
    expect(out.envLinked).toMatch(/^refused: .*dotenv file/u);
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
      expect(text).toContain(`HOME=${home}`);
    }
    // The helper and the updater (plain env -i plists) name the scope; the
    // launcher-started console worker cannot (the signed launcher admits no
    // fixture-only name) and derives it from HOME instead.
    for (const text of [out.updaterPlist, out.maintenanceArgs.join("\n")]) expect(text).toContain(`${FIXTURE_ACCOUNT_HOME_ENV}=${home}`);
    expect(out.webPlist).not.toContain(FIXTURE_ACCOUNT_HOME_ENV);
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

describe.runIf(process.platform === "darwin" && BUILT_GRAPH)(`fixture worker definitions against the signed launcher's validator${BUILT_GRAPH ? "" : ` ${NEEDS_BUILD}`}`, () => {
  const distUrl = (path: string): string => pathToFileURL(join(import.meta.dirname, "..", "..", "dist", path)).href;
  const launcherBytes = join(import.meta.dirname, "..", "..", "resources", "macos-launcher", "launcher");
  /** The exact web and agent argv the fixture's own producers would persist, with a node that does not exist. */
  const producerScript = (home: string) => `
    const [launchd, paths, web, target] = await Promise.all([
      import(${JSON.stringify(distUrl("service/launchd/launchd.js"))}),
      import(${JSON.stringify(distUrl("service/launchd/launcher-paths.js"))}),
      import(${JSON.stringify(distUrl("service/web/service.js"))}),
      import(${JSON.stringify(distUrl("service/background/target.js"))}),
    ]);
    const home = ${JSON.stringify(home)};
    const launcherPath = paths.sharedLauncherPaths(home).executable;
    const nodePath = home + "/missing/bin/node";
    const cliPath = home + "/.mono-agent/runtimes/agent-app/example/node_modules/@mono-agent/app/dist/cli.js";
    const callerEnv = { HOME: home, PATH: "/usr/bin:/bin", USER: "morgan", TMPDIR: process.env.TMPDIR ?? "/tmp" };
    const webArgv = launchd.buildWebLaunchdProgramArguments({ label: launchd.WEB_LAUNCHD_LABEL, launcherPath, nodePath, cliPath,
      cwd: home, host: "127.0.0.1", port: 50123, theme: "ocean", name: "Fixture", stdoutPath: "/dev/null", stderrPath: "/dev/null",
      environment: web.managedWebWorkerEnvironment(callerEnv, undefined) });
    const configPath = home + "/agents/alpha/mono-agent.config.json";
    const agentArgv = launchd.buildLaunchdProgramArguments({ label: launchd.deriveLaunchdLabel(configPath), launcherPath, nodePath, cliPath,
      cwd: home + "/agents/alpha", configPath, stdoutPath: "/dev/null", stderrPath: "/dev/null",
      expectedBackgroundSnapshot: "snapshot-proof", expectedManagedRuntimeLaunch: "launch-proof",
      environment: target.managedBackgroundEnvironment(callerEnv) });
    const helperEnv = target.managedLaunchdLogMaintenanceEnvironment(callerEnv);
    const info = paths.launcherInfoPlist(paths.sharedLauncherId(), paths.sharedLauncherDisplayName(), "shared");
    process.stdout.write(JSON.stringify({ launcherPath, webArgv, agentArgv, helperEnv, info, agentLabel: launchd.deriveLaunchdLabel(configPath) }));`;
  /** The TypeScript definition readers (they mirror the launcher) over the installed fixture bundle. */
  const decodeScript = (home: string, input: { webArgv: string[]; agentArgv: string[]; agentLabel: string }) => `
    const [launchd, definition] = await Promise.all([
      import(${JSON.stringify(distUrl("service/launchd/launchd.js"))}),
      import(${JSON.stringify(distUrl("service/web/web-service-definition.js"))}),
    ]);
    const home = ${JSON.stringify(home)};
    const input = ${JSON.stringify(input)};
    const at = input.webArgv.indexOf("HOME=" + home) + 1;
    process.stdout.write(JSON.stringify({
      web: definition.decodeLaunchdWebWorker(input.webArgv, home) !== undefined,
      agent: launchd.parseLaunchdManagedWorkerArguments(input.agentArgv, { label: input.agentLabel, home }) !== undefined,
      webWithVariable: definition.decodeLaunchdWebWorker([...input.webArgv.slice(0, at), ${JSON.stringify(FIXTURE_ACCOUNT_HOME_ENV)} + "=" + home, ...input.webArgv.slice(at)], home) !== undefined,
    }));`;

  /** Install the shipped launcher bytes at `executable` and sign them ad hoc, as provisioning would. */
  async function installLauncher(executable: string, info?: string): Promise<void> {
    const { copyFile } = await import("node:fs/promises");
    await mkdir(join(executable, ".."), { recursive: true, mode: 0o700 });
    if (info !== undefined) await writeFile(join(executable, "..", "..", "Info.plist"), info, { mode: 0o600 });
    await copyFile(launcherBytes, executable);
    await chmod(executable, 0o700);
    const signed = spawnSync("/usr/bin/codesign", ["--force", "--sign", "-", executable], { encoding: "utf8" });
    expect(signed.status, signed.stderr).toBe(0);
  }

  /** Run the launcher with a definition. 64 = refused by validation; 127 = validated, then env found no node (nothing was started). */
  function launch(argv: readonly string[]): { status: number | null; stderr: string } {
    const result = spawnSync(argv[0]!, argv.slice(1), { env: {}, encoding: "utf8", timeout: 10_000 });
    return { status: result.status, stderr: result.stderr };
  }

  it("admits the fixture console and agent definitions and refuses both causes of the first harness run", async () => {
    const home = await validFixture();
    const inFixture = (source: string) => spawnSync(process.execPath, ["--input-type=module", "-e", source], {
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...(process.env.TMPDIR === undefined ? {} : { TMPDIR: process.env.TMPDIR }), HOME: home, [FIXTURE_ACCOUNT_HOME_ENV]: home },
      encoding: "utf8",
    });
    const produced = inFixture(producerScript(home));
    expect(produced.status, produced.stderr).toBe(0);
    const out = JSON.parse(produced.stdout) as { launcherPath: string; webArgv: string[]; agentArgv: string[]; helperEnv: Record<string, string>; info: string; agentLabel: string };
    expect(out.launcherPath).toBe(join(home, ".mono-agent", "launchers", "Mono Agent.app", "Contents", "MacOS", "Mono Agent"));
    expect(out.webArgv[0]).toBe(out.launcherPath);
    expect(out.agentArgv[0]).toBe(out.launcherPath);
    for (const argv of [out.webArgv, out.agentArgv]) {
      expect(argv.some((arg) => arg.startsWith(`${FIXTURE_ACCOUNT_HOME_ENV}=`))).toBe(false);
      expect(argv).toContain(`HOME=${home}`);
      expect(argv.some((arg) => /^(?:TMPDIR|TMP|TEMP)=/u.test(arg))).toBe(false);
    }
    expect(out.helperEnv).toMatchObject({ HOME: home, MONO_AGENT_MANAGED_LOG_MAINTENANCE: "1" });
    expect(out.helperEnv).not.toHaveProperty("TMPDIR");

    await installLauncher(out.launcherPath, out.info);
    // Run 1 also logged "Unrecognized cached web worker definition": the readers refuse the fixture variable too.
    const decoded = inFixture(decodeScript(home, out));
    expect(decoded.status, decoded.stderr).toBe(0);
    expect(JSON.parse(decoded.stdout)).toEqual({ web: true, agent: true, webWithVariable: false });
    for (const argv of [out.webArgv, out.agentArgv]) {
      const result = launch(argv);
      expect(result.stderr).not.toContain("invalid managed worker definition");
      expect(result.status, result.stderr).toBe(127);
    }
    // Cause 1 of the first run: a fixture-only variable in the worker environment.
    const withVariable = [...out.webArgv];
    withVariable.splice(withVariable.indexOf(`HOME=${home}`) + 1, 0, `${FIXTURE_ACCOUNT_HOME_ENV}=${home}`);
    expect(launch(withVariable)).toMatchObject({ status: 64, stderr: expect.stringContaining("invalid managed worker definition") });
    // Cause 2: a renamed bundle executable (the launcher anchors its runtime to ".../Mono Agent.app/Contents/MacOS/Mono Agent").
    const renamed = join(home, ".mono-agent", "launchers", "Mono Agent Fixture 0123456789abcdef.app", "Contents", "MacOS", "Mono Agent Fixture 0123456789abcdef");
    await installLauncher(renamed);
    expect(launch([renamed, ...out.webArgv.slice(1)])).toMatchObject({ status: 64, stderr: expect.stringContaining("invalid managed worker definition") });
  }, 60_000);
});

describe.skipIf(process.platform === "win32" || !BUILT_GRAPH)(`fixture console label in maintenance and launcher code${BUILT_GRAPH ? "" : ` ${NEEDS_BUILD}`}`, () => {
  const distUrl = (path: string): string => pathToFileURL(join(import.meta.dirname, "..", "..", "dist", path)).href;
  it("finds the console launcher under the fixture home (harness run 2: the console helper read it under <home>/.mono-agent and exited 1)", async () => {
    const home = await validFixture();
    const script = `
      const [maintenance, launchd, paths] = await Promise.all([
        import(${JSON.stringify(distUrl("service/launchd/background-log-maintenance.js"))}),
        import(${JSON.stringify(distUrl("service/launchd/launchd.js"))}),
        import(${JSON.stringify(distUrl("service/web/web-maintenance-paths.js"))}),
      ]);
      const web = paths.managedWebPaths();
      const agent = launchd.launchdPathsFor("com.mono-agent.fx0123456789abcdef-1a2b3c4d");
      process.stdout.write(JSON.stringify({
        web: maintenance.launcherHomeForLogDir({ label: launchd.WEB_LAUNCHD_LABEL, paths: web.launchd }),
        agent: maintenance.launcherHomeForLogDir({ label: "com.mono-agent.fx0123456789abcdef-1a2b3c4d", paths: agent }),
      }));`;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...(process.env.TMPDIR === undefined ? {} : { TMPDIR: process.env.TMPDIR }), HOME: home, [FIXTURE_ACCOUNT_HOME_ENV]: home },
      encoding: "utf8",
    });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ web: home, agent: home });
  });
});

describe.runIf(process.platform === "darwin" && BUILT_GRAPH)(`fixture seam: update enrolment and apply act only on a checkout inside the fixture${BUILT_GRAPH ? "" : ` ${NEEDS_BUILD}`}`, () => {
  const distUrl = (path: string): string => pathToFileURL(join(import.meta.dirname, "..", "..", "dist", path)).href;
  /** A minimal mono-agent workspace checkout (git repository) at `dir`. */
  const checkoutAt = async (dir: string): Promise<string> => {
    await mkdir(join(dir, "packages", "app", "dist"), { recursive: true });
    await writeFile(join(dir, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
    await writeFile(join(dir, "package.json"), `${JSON.stringify({ name: "mono-agent", private: true, packageManager: "pnpm@11.18.0" })}\n`);
    await writeFile(join(dir, "packages", "app", "package.json"), `${JSON.stringify({ name: "@mono-agent/app", version: "0.27.1" })}\n`);
    await writeFile(join(dir, "packages", "app", "dist", "cli.js"), "#!/usr/bin/env node\n");
    const git = (...args: string[]) => spawnSync("/usr/bin/git", ["-c", "init.defaultBranch=main", ...args], { cwd: dir, encoding: "utf8" });
    git("init", "-q");
    return dir;
  };
  const script = `
    const [{ fixtureCheckoutRefusal }, { inspectCheckout, runApplyPreflight }, { changeUpdatePolicy }, { createGitRunner, gitChildEnvironment }] = await Promise.all([
      import(${JSON.stringify(distUrl("service/update/fixture-checkout.js"))}),
      import(${JSON.stringify(distUrl("service/update/apply-preflight.js"))}),
      import(${JSON.stringify(distUrl("service/update/host-update.js"))}),
      import(${JSON.stringify(distUrl("service/update/git.js"))}),
    ]);
    const home = process.env.HOME;
    const checkout = process.argv[1];
    const calls = [];
    const real = createGitRunner("/usr/bin/git", gitChildEnvironment({}, home));
    const git = async (args, options) => { calls.push(args.join(" ")); return await real(args, options); };
    const out = { direct: await fixtureCheckoutRefusal(git, checkout) ?? null };
    out.inspect = (await inspectCheckout(git, checkout)).refusals.filter((r) => r.message.includes("fixture")).map((r) => r.code);
    const before = calls.length;
    const preflight = await runApplyPreflight({ env: { platform: "darwin", git, packageRoot: checkout + "/packages/app", homeDir: home }, operationId: "op-0123456789", guiDomain: async () => true });
    out.preflight = preflight.kind === "refused" ? preflight.refusals.map((r) => r.code + ": " + r.message) : preflight.kind;
    out.fetched = calls.slice(before).some((call) => call.includes("fetch"));
    try { await changeUpdatePolicy({ git, packageRoot: checkout + "/packages/app", homeDir: home, now: () => new Date(0) }, { channel: "nightly" }); out.enrolled = true; }
    catch (error) { out.enrolled = String(error.message); }
    process.stdout.write(JSON.stringify(out));`;
  const run = (home: string, checkout: string) => {
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script, checkout], {
      env: { PATH: "/usr/bin:/bin", ...(process.env.TMPDIR === undefined ? {} : { TMPDIR: process.env.TMPDIR }), HOME: home, [FIXTURE_ACCOUNT_HOME_ENV]: home },
      encoding: "utf8",
    });
    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(result.stdout) as { direct: string | null; inspect: string[]; preflight: string[] | string; fetched: boolean; enrolled: true | string };
  };

  it("refuses a real checkout outside the fixture before any fetch, in the runner's re-proof, and at enrolment", async () => {
    const home = await validFixture();
    const outside = await checkoutAt(join(scratch!, "elsewhere-checkout"));
    const result = run(home, outside);
    expect(result.direct).toMatch(/the checkout must be inside the fixture directory/u);
    expect(result.inspect).toEqual(["not-a-source-checkout"]);
    expect(result.preflight).toEqual([expect.stringMatching(/^not-a-source-checkout: Under the internal fixture account home, the checkout must be inside/u)]);
    expect(result.fetched).toBe(false);
    expect(result.enrolled).toMatch(/must be inside the fixture directory/u);
  });

  it("refuses a checkout inside the fixture whose git metadata lives outside it (a linked worktree or gitdir file)", async () => {
    const home = await validFixture();
    const outside = await checkoutAt(join(scratch!, "elsewhere-repo"));
    const linked = join(home, "checkout");
    spawnSync("/usr/bin/git", ["add", "-A", "-f"], { cwd: outside });
    spawnSync("/usr/bin/git", ["-c", "user.name=Morgan", "-c", "user.email=morgan@example.invalid", "commit", "-q", "-m", "init"], { cwd: outside });
    spawnSync("/usr/bin/git", ["worktree", "add", "-q", "--detach", linked], { cwd: outside });
    await mkdir(join(linked, "packages", "app", "dist"), { recursive: true });
    await writeFile(join(linked, "packages", "app", "dist", "cli.js"), "#!/usr/bin/env node\n");
    const result = run(home, linked);
    expect(result.direct).toMatch(/git directory must be inside the fixture directory/u);
    expect(result.fetched).toBe(false);
    expect(result.enrolled).toMatch(/must be inside the fixture directory/u);
  });

  it("admits a checkout and git metadata inside the fixture", async () => {
    const home = await validFixture();
    const inside = await checkoutAt(join(home, "checkout"));
    expect(run(home, inside).direct).toBeNull();
  });

  it("lets a move to the managed clone ask and fetch only a fixture-local, unsymlinked upstream whose git and object store are the fixture's, with no alternates", async () => {
    const home = await validFixture();
    const inside = await checkoutAt(join(home, "upstream"));
    const outside = await checkoutAt(join(scratch!, "elsewhere-upstream"));
    const { symlink } = await import("node:fs/promises");
    await symlink(outside, join(home, "linked-upstream"));
    // Inside the fixture, but borrowing objects from a repository outside it.
    const borrowing = await checkoutAt(join(home, "borrowing-upstream"));
    await mkdir(join(borrowing, ".git", "objects", "info"), { recursive: true });
    await writeFile(join(borrowing, ".git", "objects", "info", "alternates"), `${join(outside, ".git", "objects")}\n`);
    // Borrowing from inside the fixture is refused too: that store could chain to one outside.
    const chained = await checkoutAt(join(home, "chained-upstream"));
    await mkdir(join(chained, ".git", "objects", "info"), { recursive: true });
    await writeFile(join(chained, ".git", "objects", "info", "alternates"), `${join(inside, ".git", "objects")}\n`);
    const script = `
      const [{ fixtureEndpointRefusal }, { createGitRunner, gitChildEnvironment, resolveGitExecutable }] = await Promise.all([
        import(${JSON.stringify(distUrl("service/update/fixture-checkout.js"))}),
        import(${JSON.stringify(distUrl("service/update/git.js"))}),
      ]);
      const git = createGitRunner(await resolveGitExecutable(), gitChildEnvironment(process.env, process.env.HOME));
      const out = [];
      for (const endpoint of process.argv.slice(1)) out.push((await fixtureEndpointRefusal(endpoint, git)) ?? null);
      process.stdout.write(JSON.stringify(out));`;
    const endpoints = [inside, `file://${inside}`, outside, join(home, "linked-upstream"), "https://github.com/example/mono-agent.git", "upstream", borrowing, chained];
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script, ...endpoints], {
      env: { PATH: "/usr/bin:/bin", ...(process.env.TMPDIR === undefined ? {} : { TMPDIR: process.env.TMPDIR }), HOME: home, [FIXTURE_ACCOUNT_HOME_ENV]: home },
      encoding: "utf8",
    });
    expect(result.status, result.stderr).toBe(0);
    const [local, url, ...refused] = JSON.parse(result.stdout) as (string | null)[];
    expect([local, url]).toEqual([null, null]);
    for (const reason of refused) expect(reason).toMatch(/must be a local repository inside the fixture directory/u);
  });
});

describe.skipIf(process.platform === "win32" || !BUILT_GRAPH)(`fixture scope derived by launchd-started managed children${BUILT_GRAPH ? "" : ` ${NEEDS_BUILD}`}`, () => {
  const distPath = (path: string): string => join(import.meta.dirname, "..", "..", "dist", path);
  /** The seam modules as a staged runtime has them: copied under `<root>/runtime/host/`. */
  const runtimeIn = async (root: string): Promise<string> => {
    const host = join(root, "runtime", "host");
    await mkdir(host, { recursive: true });
    for (const name of ["account-home.js", "fixture-account-home.js"]) await copyFile(distPath(`host/${name}`), join(host, name));
    return host;
  };
  const scriptFor = (host: string): string => `
    const [{ accountHomeDirectory }, fixture] = await Promise.all([
      import(${JSON.stringify(pathToFileURL(join(host, "account-home.js")).href)}),
      import(${JSON.stringify(pathToFileURL(join(host, "fixture-account-home.js")).href)}),
    ]);
    let scope;
    try { scope = fixture.activeFixtureAccountScope()?.labelSuffix ?? "off"; } catch (error) { scope = "refused"; }
    process.stdout.write(JSON.stringify({ scope, home: scope === "refused" ? undefined : accountHomeDirectory(), inherited: process.env[${JSON.stringify(FIXTURE_ACCOUNT_HOME_ENV)}] ?? null }));`;
  const run = (env: Record<string, string>, host = join(import.meta.dirname, "..", "..", "dist", "host")) => {
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", scriptFor(host)], {
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...(process.env.TMPDIR === undefined ? {} : { TMPDIR: process.env.TMPDIR }), ...env },
      encoding: "utf8",
    });
    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(result.stdout) as { scope: string; home?: string; inherited: string | null };
  };

  it("pins the managed child markers to their producers", async () => {
    const [{ MANAGED_LAUNCHD_CHILD_MARKERS }, { MANAGED_BACKGROUND_WORKER_ENV }, { MANAGED_LAUNCHD_LOG_MAINTENANCE_ENV }, { MANAGED_WEB_WORKER_ENV }, { MANAGED_WEB_LOG_MAINTENANCE_ENV }] = await Promise.all([
      import("../host/fixture-account-home.js"),
      import("../service/background/background-environment.js"),
      import("../service/launchd/launchd.js"),
      import("../service/web/web-service-definition.js"),
      import("../service/launchd/managed-web-maintenance-environment.js"),
    ]);
    expect([...MANAGED_LAUNCHD_CHILD_MARKERS].sort()).toEqual([MANAGED_BACKGROUND_WORKER_ENV, MANAGED_LAUNCHD_LOG_MAINTENANCE_ENV, MANAGED_WEB_WORKER_ENV, MANAGED_WEB_LOG_MAINTENANCE_ENV].sort());
  });

  it.each(["MONO_AGENT_MANAGED_WORKER", "MONO_AGENT_MANAGED_LOG_MAINTENANCE", "MONO_AGENT_MANAGED_WEB_WORKER", "MONO_AGENT_MANAGED_WEB_LOG_MAINTENANCE"])(
    "scopes a %s child whose runtime and HOME are the same valid fixture, and passes the scope on", async (marker) => {
      const home = await validFixture();
      expect(run({ HOME: home, [marker]: "1" }, await runtimeIn(home))).toEqual({ scope: ".fixture-0123456789abcdef", home, inherited: home });
    });

  it("never derives without a managed marker, without a marker file, or for a marker other than \"1\"", async () => {
    const home = await validFixture();
    const host = await runtimeIn(home);
    expect(run({ HOME: home }, host).scope).toBe("off");
    expect(run({ HOME: home, MONO_AGENT_MANAGED_WORKER: "0" }, host).scope).toBe("off");
    const plain = join(scratch!, "plain");
    await mkdir(plain, { mode: 0o700 });
    expect(run({ HOME: plain, MONO_AGENT_MANAGED_WORKER: "1" }, await runtimeIn(plain))).toMatchObject({ scope: "off", inherited: null });
  });

  it("keeps a production runtime production-scoped even when the HOME it was given is a valid fixture (HOME alone never opts in)", async () => {
    // A normal controller preserves its caller's HOME in the plists it writes: its child runs the
    // production runtime (outside any fixture) and must stay with the controller's production paths.
    const home = await validFixture();
    const child = run({ HOME: home, MONO_AGENT_MANAGED_WORKER: "1" });
    expect(child).toEqual({ scope: "off", home: userInfo().homedir, inherited: null });
  });

  it("refuses a fixture runtime whose HOME is not exactly that fixture", async () => {
    const home = await validFixture();
    const host = await runtimeIn(home);
    const other = join(scratch!, "other");
    await mkdir(other, { mode: 0o700 });
    expect(run({ HOME: other, MONO_AGENT_MANAGED_WEB_WORKER: "1" }, host).scope).toBe("refused");
    expect(run({ HOME: userInfo().homedir, MONO_AGENT_MANAGED_WORKER: "1" }, host).scope).toBe("refused");
  });

  it("refuses (never falls back to the real home) when HOME holds a marker the seam's checks reject", async () => {
    const home = await validFixture();
    const host = await runtimeIn(home);
    await chmod(home, 0o755);
    expect(run({ HOME: home, MONO_AGENT_MANAGED_WEB_WORKER: "1" }, host).scope).toBe("refused");
    await chmod(home, 0o700);
    await chmod(join(home, FIXTURE_ACCOUNT_HOME_MARKER_FILE), 0o644);
    expect(run({ HOME: home, MONO_AGENT_MANAGED_WORKER: "1" }, host).scope).toBe("refused");
  });

  it("leaves a child whose HOME is the real account home alone without touching the filesystem", async () => {
    const { derivedManagedChildFixtureHome } = await import("../host/fixture-account-home.js");
    const lstat = (): never => { throw new Error("must not be called"); };
    expect(derivedManagedChildFixtureHome({ HOME: "/home/example", MONO_AGENT_MANAGED_WORKER: "1" }, { lstat, realAccountHome: () => "/home/example" })).toBeUndefined();
    expect(derivedManagedChildFixtureHome({ HOME: "/home/example/elsewhere", [FIXTURE_ACCOUNT_HOME_ENV]: "/tmp/x", MONO_AGENT_MANAGED_WORKER: "1" }, { lstat, realAccountHome: () => "/home/example" })).toBeUndefined();
  });
});
