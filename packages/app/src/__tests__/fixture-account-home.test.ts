import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
  assertFixtureLaunchctlArguments,
  defaultFixtureAccountHomeProbe,
  FIXTURE_ACCOUNT_HOME_ENV,
  FIXTURE_ACCOUNT_HOME_MARKER_FILE,
  FIXTURE_ACCOUNT_HOME_MARKER_SCHEMA,
  fixtureScopeEnvironment,
  resolveFixtureAccountScope,
  scopedFixedServiceLabel,
} from "../host/fixture-account-home.js";
import type { FixtureAccountHomeProbe, FixtureAccountScope } from "../host/fixture-account-home.js";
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
  const scope: FixtureAccountScope = { home: "/tmp/example-fixture/home", fixtureId: FIXTURE_ID, labelSuffix: ".fixture-0123456789abcdef" };
  it.each([
    [["print", "gui/501/com.mono-agent-web"]],
    [["list"]],
    [["bootstrap", "gui/501", "/tmp/example-fixture/home/Library/LaunchAgents/com.mono-agent-web.fixture-0123456789abcdef.plist"]],
    [["bootout", "gui/501/com.mono-agent-web.fixture-0123456789abcdef"]],
    [["kickstart", "-k", "gui/501/com.mono-agent-web-maintenance.fixture-0123456789abcdef"]],
  ])("allows %j", (args) => {
    expect(() => assertFixtureLaunchctlArguments(args, scope)).not.toThrow();
  });
  it.each([
    [["bootout", "gui/501/com.mono-agent-web"]],
    [["bootstrap", "gui/501", "/home/example/Library/LaunchAgents/com.mono-agent-web.plist"]],
    [["bootstrap", "gui/501", "/tmp/example-fixture/home"]],
    [["kickstart", "-k", "gui/501/com.mono-agent-web-maintenance"]],
    [["kill", "TERM", "gui/501/com.mono-agent.example-0123abcd"]],
    [["disable", "gui/501/com.mono-agent-update"]],
    [["remove", "com.mono-agent-web.fixture-0123456789abcdef"]],
  ])("refuses %j", (args) => {
    expect(() => assertFixtureLaunchctlArguments(args, scope)).toThrow(/outside the internal fixture account home allowlist/u);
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
  const run = (env: Record<string, string>) => spawnSync(process.execPath, ["--input-type=module", "-e", script], {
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

  it("refuses to load at all for an invalid fixture instead of falling back", async () => {
    const home = await validFixture();
    await chmod(home, 0o755);
    const result = run({ HOME: home, [FIXTURE_ACCOUNT_HOME_ENV]: home });
    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Refusing to run");
  });
});
