import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { runUpdateCommand } from "../cli/commands/update-command.js";
import { renderSystemdUnit, SYSTEMD_WEB_IDENTITY as LIFECYCLE_WEB_IDENTITY, systemdUnitName } from "../service/systemd/systemd.js";
import type { SystemdDefinition } from "../service/systemd/systemd.js";
import { applyFromConsole, SYSTEMD_APPLY_UNSUPPORTED } from "../service/update/console-apply.js";
import { systemdConsoleEnvironment } from "../service/update/console-adapter.js";
import type { HostUpdateEnvironment } from "../service/update/host-update.js";
import { readHostUpdateStatus } from "../service/update/host-update.js";
import { updatePaths } from "../service/update/policy.js";
import { collectUpdateInventory, ORPHANED_CONTROLLER, serviceId, StrictInventoryRefusal } from "../service/update/inventory.js";
import {
  collectSystemdUpdateInventory, createSystemctlReader, parseSystemdShow, parseSystemdWorkerArgv, servingSystemdConsole,
  SYSTEMD_LIST_ARGS, SYSTEMD_SHOW_PROPERTIES, SYSTEMD_WEB_IDENTITY,
} from "../service/update/inventory-systemd.js";
import type { SystemctlReader } from "../service/update/inventory-systemd.js";
import * as boundedProcess from "../service/update/bounded-process.js";
import { createUpdateFixture } from "./fixtures/update-check-fixture.js";
import type { UpdateFixture } from "./fixtures/update-check-fixture.js";

const roots: string[] = [];
const fixtures: UpdateFixture[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  for (const created of fixtures.splice(0)) created.cleanup();
  vi.restoreAllMocks();
});

interface Loaded {
  activeState?: string;
  pid?: number;
  fragmentPath?: string;
  dropInPaths?: string;
  needDaemonReload?: string;
  execArgv?: string;
}

/** A throwaway XDG config root with units rendered exactly as the lifecycle renders them, and a fake show/list-only systemctl. */
function host(ownCli?: string) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mono-agent-systemd-inventory-")));
  roots.push(root);
  const home = join(root, "home");
  const configDir = join(home, ".config");
  const unitDir = join(configDir, "systemd", "user");
  mkdirSync(unitDir, { recursive: true });
  const cli = ownCli ?? join(root, "checkout", "packages", "app", "dist", "cli.js");
  const foreignCli = join(root, "other", "packages", "app", "dist", "cli.js");
  for (const path of [cli, foreignCli]) {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, "");
  }
  const node = process.execPath;
  const loaded = new Map<string, Loaded | "unreadable">();
  const calls: string[][] = [];
  const systemctl: SystemctlReader = async (args) => {
    calls.push([...args]);
    if (args[1] === "list-units") {
      return { code: 0, stdout: [...loaded.keys()].map((unit) => `${unit} loaded active running Mono-agent`).join("\n"), stderr: "" };
    }
    const unit = args[2]!;
    const state = loaded.get(unit);
    if (state === "unreadable") return { code: 1, stdout: "", stderr: "Failed to connect to bus" };
    if (state === undefined) return { code: 0, stdout: "LoadState=not-found\nActiveState=inactive\nMainPID=0\n", stderr: "" };
    const definition = definitions.get(unit);
    const execArgv = state.execArgv ?? definition?.argv.join(" ") ?? "";
    return {
      code: 0,
      stdout: [
        "LoadState=loaded", `ActiveState=${state.activeState ?? "active"}`, "SubState=running", `MainPID=${String(state.pid ?? 4242)}`,
        `FragmentPath=${state.fragmentPath ?? join(unitDir, unit)}`, `DropInPaths=${state.dropInPaths ?? ""}`, `NeedDaemonReload=${state.needDaemonReload ?? "no"}`,
        `ExecStart={ path=/usr/bin/env ; argv[]=${execArgv} ; ignore_errors=no ; start_time=[n/a] ; stop_time=[n/a] ; pid=0 ; code=(null) ; status=0/0 }`,
      ].join("\n"),
      stderr: "",
    };
  };
  const definitions = new Map<string, SystemdDefinition>();
  const write = (definition: SystemdDefinition, contents = renderSystemdUnit(definition)): string => {
    const unit = systemdUnitName(definition.identity);
    definitions.set(unit, definition);
    const path = join(unitDir, unit);
    writeFileSync(path, contents, { mode: 0o600 });
    chmodSync(path, 0o600);
    return unit;
  };
  const agent = (name: string, options: { cli?: string } = {}): { unit: string; config: string; definition: SystemdDefinition } => {
    const dir = join(root, "agents", name);
    mkdirSync(dir, { recursive: true });
    const config = join(dir, "mono-agent.config.json");
    const definition: SystemdDefinition = {
      identity: config, cwd: dir, environment: {},
      argv: ["/usr/bin/env", "-i", "HOME=/home/example", "PATH=/usr/bin:/bin", node, "--", options.cli ?? cli,
        "start", "--foreground", "--config", config, "--env-file", join(dir, ".env"), "--expected-background-snapshot", "snap"],
    };
    return { unit: write(definition), config, definition };
  };
  const web = (options: { cli?: string } = {}): { unit: string; definition: SystemdDefinition } => {
    const definition: SystemdDefinition = {
      identity: "web", cwd: home, environment: {},
      argv: ["/usr/bin/env", "-i", "HOME=/home/example", node, "--", options.cli ?? cli, "web", "run", "--host", "127.0.0.1", "--port", "5050", "--theme", "plum"],
    };
    return { unit: write(definition), definition };
  };
  return { root, home, configDir, unitDir, cli, foreignCli, node, loaded, calls, systemctl, agent, web, write };
}

const build = { version: "0.40.0", commit: "a".repeat(40), sourceState: "clean" as const };
const vendorDropIn = "/usr/lib/systemd/user/service.d/10-timeout-abort.conf";
const libDropIn = "/lib/systemd/user/service.d/20-defaults.conf";

describe("systemd update inventory", () => {
  it("proves owned agents and the console against the loaded units and binds running builds to MainPID", async () => {
    const h = host();
    const atlas = h.agent("atlas");
    const console_ = h.web();
    h.loaded.set(atlas.unit, { pid: 101 });
    h.loaded.set(console_.unit, { pid: 202 });
    const inventory = await collectSystemdUpdateInventory(h.cli, {
      homeDir: h.home, configDir: h.configDir, systemctl: h.systemctl,
      traceSources: async () => [
        { pid: 101, configPath: atlas.config, health: "running", metadata: { build } },
        // A stale manifest for another PID never matches.
        { pid: 999, configPath: atlas.config, health: "running", metadata: { build: { ...build, version: "0.1.0" } } },
      ],
      consoleProcess: { pid: 202, build },
    });
    expect(inventory.platform).toBe("systemd");
    expect(inventory.services).toEqual([
      expect.objectContaining({
        id: serviceId(atlas.unit), kind: "agent", displayName: "atlas", ownership: "owned", ownershipEvidence: "loaded", loaded: true,
        ownershipReason: "controlled by this install's CLI (verified against the loaded unit)",
        runningBuild: expect.objectContaining({ state: "known", version: "0.40.0", commit: build.commit }),
      }),
      expect.objectContaining({
        kind: "web-console", displayName: "Web console", ownership: "owned", loaded: true,
        runningBuild: expect.objectContaining({ state: "known", version: "0.40.0" }),
      }),
    ]);
    expect(inventory.details[0]).toMatchObject({ label: atlas.unit, plistPath: join(h.unitDir, atlas.unit), controllerCliPath: h.cli, configPath: atlas.config });
    // Read-only: the bounded roster list plus one show per unit, and nothing else.
    expect(h.calls).toContainEqual([...SYSTEMD_LIST_ARGS]);
    expect(h.calls.every((call) => call[0] === "--user" && (call[1] === "list-units"
      || (call[1] === "show" && call[3] === `--property=${SYSTEMD_SHOW_PROPERTIES}`)))).toBe(true);
  });

  it("classifies another install, an orphaned controller and a stopped unit", async () => {
    const h = host();
    const beacon = h.agent("beacon", { cli: h.foreignCli });
    const comet = h.agent("comet", { cli: join(h.root, "removed", "dist", "cli.js") });
    const dormant = h.agent("dormant");
    h.loaded.set(beacon.unit, {});
    h.loaded.set(comet.unit, {});
    h.loaded.set(dormant.unit, { activeState: "failed", pid: 0 });
    const inventory = await collectSystemdUpdateInventory(h.cli, { homeDir: h.home, configDir: h.configDir, systemctl: h.systemctl });
    const by = (name: string) => inventory.services.find((service) => service.displayName === name)!;
    expect(by("beacon")).toMatchObject({ ownership: "managed-elsewhere", ownershipEvidence: "loaded" });
    expect(by("comet")).toMatchObject({ ownership: "unknown", ownershipEvidence: "none", ownershipReason: ORPHANED_CONTROLLER });
    expect(by("dormant")).toMatchObject({
      ownership: "owned", ownershipEvidence: "on-disk", loaded: false, runningBuild: { state: "unknown", reason: "not_running" },
    });
  });

  it.each([
    ["the loaded command differs despite a vendor-wide drop-in", { dropInPaths: vendorDropIn, execArgv: "/usr/bin/env -i /usr/bin/node -- /elsewhere/cli.js start" }, /loaded command differs/u],
    ["a daemon-reload is pending", { needDaemonReload: "yes" }, /needs a daemon-reload/u],
    ["systemd loaded a different file", { fragmentPath: "/etc/systemd/user/mono-agent-web.service" }, /different file/u],
  ] as const)("never classifies a unit when %s", async (_name, state, reason) => {
    const h = host();
    const atlas = h.agent("atlas");
    h.loaded.set(atlas.unit, state);
    const [service] = (await collectSystemdUpdateInventory(h.cli, { homeDir: h.home, configDir: h.configDir, systemctl: h.systemctl })).services;
    expect(service).toMatchObject({ ownership: "unknown", ownershipEvidence: "none" });
    expect(service!.ownershipReason).toMatch(reason);
  });

  it("treats a unit edited outside mono-agent, a unit without a marker and an unreadable manager as unknown", async () => {
    const h = host();
    const edited = h.agent("edited");
    // The marker still records the old CLI while the ExecStart line was hand-edited (a package rename).
    const contents = readFileSync(join(h.unitDir, edited.unit), "utf8").replace(`"${h.cli}"`, `"${h.foreignCli}"`);
    writeFileSync(join(h.unitDir, edited.unit), contents, { mode: 0o600 });
    writeFileSync(join(h.unitDir, "mono-agent-0123456789abcdef01234567.service"), "[Service]\nExecStart=/bin/true\n", { mode: 0o600 });
    const silent = h.agent("silent");
    h.loaded.set(silent.unit, "unreadable");
    const services = (await collectSystemdUpdateInventory(h.cli, { homeDir: h.home, configDir: h.configDir, systemctl: h.systemctl })).services;
    const reasons = services.map((service) => [service.ownership, service.ownershipReason, service.loaded]);
    expect(reasons).toEqual(expect.arrayContaining([
      ["unknown", expect.stringMatching(/edited outside mono-agent/u), false],
      ["unknown", "the unit file is unsafe or carries no mono-agent ownership record", false],
      ["unknown", "systemd state could not be read", null],
    ]));
    // Unrelated user units are not part of the roster.
    writeFileSync(join(h.unitDir, "syncthing.service"), "[Service]\n", { mode: 0o600 });
    expect((await collectSystemdUpdateInventory(h.cli, { homeDir: h.home, configDir: h.configDir, systemctl: h.systemctl })).services).toHaveLength(3);
  });

  it("keeps a loaded unit whose file disappeared in the ordinary status roster as unknown", async () => {
    const h = host();
    const orphan = "mono-agent-ffffffffffffffffffffffff.service";
    h.loaded.set(orphan, { pid: 808 });
    const inventory = await collectSystemdUpdateInventory(h.cli, { homeDir: h.home, configDir: h.configDir, systemctl: h.systemctl });
    expect(inventory.services).toEqual([
      expect.objectContaining({
        id: serviceId(orphan), ownership: "unknown", ownershipEvidence: "none", loaded: true,
        ownershipReason: "the unit file is missing",
      }),
    ]);
    expect(inventory.details[0]).toMatchObject({ label: orphan, plistPath: join(h.unitDir, orphan) });
  });

  it("strict mode refuses unknown ownership and units loaded without their file", async () => {
    const h = host();
    const atlas = h.agent("atlas");
    h.loaded.set(atlas.unit, {});
    const strict = { homeDir: h.home, configDir: h.configDir, systemctl: h.systemctl, strict: true };
    await expect(collectSystemdUpdateInventory(h.cli, strict)).resolves.toMatchObject({ platform: "systemd" });
    h.loaded.set("mono-agent-ffffffffffffffffffffffff.service", {});
    await expect(collectSystemdUpdateInventory(h.cli, strict)).rejects.toMatchObject({ code: "loaded-without-definition" });
    h.loaded.delete("mono-agent-ffffffffffffffffffffffff.service");
    h.agent("orphan", { cli: join(h.root, "gone", "cli.js") });
    const refusal = await collectSystemdUpdateInventory(h.cli, strict).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(StrictInventoryRefusal);
    expect(refusal).toMatchObject({ code: "unknown-ownership" });
    expect(h.calls).toContainEqual([...SYSTEMD_LIST_ARGS]);
  });

  it("dispatches Linux to the systemd roster only when a systemctl reader is present", async () => {
    const h = host();
    h.agent("atlas");
    const base = { platform: "linux" as const, homeDir: h.home, uid: 1000, launchctl: async () => { throw new Error("no launchctl on Linux"); } };
    expect((await collectUpdateInventory(h.cli, base)).platform).toBe("unsupported");
    const inventory = await collectUpdateInventory(h.cli, { ...base, systemctl: h.systemctl, systemdConfigDir: h.configDir });
    expect(inventory).toMatchObject({ platform: "systemd", services: [expect.objectContaining({ displayName: "atlas" })] });
  });

  it("pins the console identity and unit name to the lifecycle's own", () => {
    expect(SYSTEMD_WEB_IDENTITY).toBe(LIFECYCLE_WEB_IDENTITY);
    expect(systemdUnitName(SYSTEMD_WEB_IDENTITY)).toBe("mono-agent-web.service");
  });

  it("parses the lifecycle's worker argv and systemctl show output strictly", () => {
    expect(parseSystemdWorkerArgv(["/usr/bin/env", "-i", "A=1", "/node", "--", "/cli.js", "web", "run"])).toEqual({ node: "/node", cli: "/cli.js", args: ["web", "run"] });
    expect(parseSystemdWorkerArgv(["/usr/bin/env", "-i", "/node", "/cli.js", "web"])).toBeUndefined();
    expect(parseSystemdWorkerArgv(["/usr/bin/node", "--", "/cli.js"])).toBeUndefined();
    expect(parseSystemdShow("LoadState=not-found\n")).toEqual({ state: "not-loaded" });
    expect(parseSystemdShow("LoadState=masked\n")).toEqual({ state: "unreadable" });
    // Two commands are never read as one.
    expect(parseSystemdShow("LoadState=loaded\nActiveState=active\nMainPID=1\nExecStart={ path=/a ; argv[]=/a ; ignore_errors=no } ; { path=/b ; argv[]=/b ; ignore_errors=no }\n"))
      .toMatchObject({ state: "loaded", execArgv: undefined, needDaemonReload: true });
  });

  it("the production reader runs only show and list-units for mono-agent units", async () => {
    const spawn = vi.spyOn(boundedProcess, "runBoundedProcess").mockResolvedValue({ code: 0, stdout: "LoadState=not-found\n", stderr: "", timedOut: false, truncated: false });
    const reader = createSystemctlReader({ XDG_RUNTIME_DIR: "/run/user/1000", PATH: "/evil" }, 1000);
    await expect(reader(["--user", "restart", "mono-agent-web.service"])).rejects.toThrow(/may only run/u);
    await expect(reader(["--user", "show", "ssh-agent.service", `--property=${SYSTEMD_SHOW_PROPERTIES}`])).rejects.toThrow(/may only run/u);
    await reader(["--user", "show", "mono-agent-web.service", `--property=${SYSTEMD_SHOW_PROPERTIES}`]);
    await reader(SYSTEMD_LIST_ARGS);
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(spawn.mock.calls[0]![2].env).toMatchObject({ PATH: "/usr/bin:/bin:/usr/sbin:/sbin", XDG_RUNTIME_DIR: "/run/user/1000", LC_ALL: "C" });
  });
});

describe("systemd console verification", () => {
  it("accepts only the owned web unit whose MainPID, node and CLI are this process", async () => {
    const h = host();
    const unit = h.web().unit;
    const self = { pid: 202, node: h.node, cli: h.cli };
    const input = { homeDir: h.home, configDir: h.configDir, systemctl: h.systemctl, self };
    h.loaded.set(unit, { pid: 202 });
    expect(await servingSystemdConsole(input)).toEqual({ kind: "match", cli: h.cli });
    expect(await servingSystemdConsole({ ...input, self: { ...self, pid: 303 } })).toEqual({ kind: "mismatch" });
    expect(await servingSystemdConsole({ ...input, self: { ...self, cli: h.foreignCli } })).toEqual({ kind: "mismatch" });
    h.loaded.set(unit, { pid: 202, needDaemonReload: "yes" });
    expect(await servingSystemdConsole(input)).toEqual({ kind: "mismatch" });
    h.loaded.set(unit, "unreadable");
    expect(await servingSystemdConsole(input)).toEqual({ kind: "unavailable" });
    rmSync(join(h.unitDir, unit));
    expect(await servingSystemdConsole(input)).toEqual({ kind: "unrecorded" });
  });

  it.each([vendorDropIn, libDropIn, `${vendorDropIn} ${libDropIn}`])(
    "accepts vendor-wide type drop-ins (%s)", async (dropInPaths) => {
      const h = host();
      const unit = h.web().unit;
      h.loaded.set(unit, { pid: 202, dropInPaths });
      const inputs = { homeDir: h.home, configDir: h.configDir, systemctl: h.systemctl };
      expect((await collectSystemdUpdateInventory(h.cli, inputs)).services).toEqual([
        expect.objectContaining({ kind: "web-console", ownership: "owned", ownershipEvidence: "loaded" }),
      ]);
      expect(await servingSystemdConsole({ ...inputs, self: { pid: 202, node: h.node, cli: h.cli } }))
        .toEqual({ kind: "match", cli: h.cli });
    },
  );

  it.each([
    ["unit-specific", "/usr/lib/systemd/user/mono-agent-web.service.d/override.conf"],
    ["unit-prefix", "/usr/lib/systemd/user/mono-agent-.service.d/override.conf"],
    ["administrator type", "/etc/systemd/user/service.d/override.conf"],
    ["runtime type", "/run/systemd/user/service.d/override.conf"],
    ["user type", "/home/example/.config/systemd/user/service.d/override.conf"],
    ["local vendor-like type", "/usr/local/lib/systemd/user/service.d/override.conf"],
    ["nested", "/usr/lib/systemd/user/service.d/subdir/override.conf"],
    ["traversal", "/usr/lib/systemd/user/service.d/../service.d/override.conf"],
    ["quoted", `"${vendorDropIn}"`],
    ["escaped", String.raw`/usr/lib/systemd/user/service.d/10\x20defaults.conf`],
    ["unprintable", "[unprintable]"],
    ["invalid separator", `${vendorDropIn}\t${libDropIn}`],
    ["mixed", `${vendorDropIn} /etc/systemd/user/service.d/override.conf`],
  ])("rejects %s drop-ins", async (_name, dropInPaths) => {
    const h = host();
    const unit = h.web().unit;
    h.loaded.set(unit, { pid: 202, dropInPaths });
    const inputs = { homeDir: h.home, configDir: h.configDir, systemctl: h.systemctl };
    const [service] = (await collectSystemdUpdateInventory(h.cli, inputs)).services;
    expect(service).toMatchObject({ ownership: "unknown", ownershipReason: expect.stringMatching(/drop-in overrides/u) });
    expect(await servingSystemdConsole({ ...inputs, self: { pid: 202, node: h.node, cli: h.cli } })).toEqual({ kind: "mismatch" });
  });

  it("derives the console's install from the verified unit, or a fixed unsupported reason", async () => {
    const base = { platform: "linux", homeDir: "/home/example", inventory: { systemctl: async () => ({ code: 0, stdout: "", stderr: "" }) } } as unknown as HostUpdateEnvironment;
    const consoleProcess = { pid: 1, build: undefined };
    const ready = await systemdConsoleEnvironment(base, "/home/example", consoleProcess, async () => ({ kind: "match", cli: "/src/mono/packages/app/dist/cli.js" }));
    expect(ready).toMatchObject({ kind: "ready", env: { packageRoot: "/src/mono/packages/app", inventory: { consoleProcess } } });
    expect(await systemdConsoleEnvironment(base, "/h", consoleProcess, async () => ({ kind: "unrecorded" }))).toEqual({ kind: "unsupported", reason: "controller_unrecorded" });
    expect(await systemdConsoleEnvironment(base, "/h", consoleProcess, async () => ({ kind: "mismatch" }))).toEqual({ kind: "unsupported", reason: "controller_unverified" });
    expect(await systemdConsoleEnvironment(base, "/h", consoleProcess, async () => ({ kind: "unavailable" }))).toEqual({ kind: "retry" });
    expect(await systemdConsoleEnvironment(base, "/h", consoleProcess, async () => ({ kind: "match", cli: "/opt/other.js" }))).toEqual({ kind: "unsupported", reason: "controller_unverified" });
    expect(await systemdConsoleEnvironment({ ...base, inventory: {} }, "/h", consoleProcess)).toEqual({ kind: "unsupported", reason: "not_managed" });
  });
});

describe("systemd host update status", () => {
  function fixture(): UpdateFixture {
    const created = createUpdateFixture();
    fixtures.push(created);
    return created;
  }

  it("reports the systemd roster and refuses Apply with the honest reason and manual steps", async () => {
    const f = fixture();
    const h = host(join(f.packageRoot, "dist", "cli.js"));
    const atlas = h.agent("atlas");
    h.loaded.set(atlas.unit, {});
    const env = f.env({ inventory: { systemctl: h.systemctl, systemdConfigDir: h.configDir } }) as HostUpdateEnvironment;
    const { status } = await readHostUpdateStatus(env);
    expect(status.inventory).toBe("systemd");
    expect(status.services).toEqual([expect.objectContaining({ displayName: "atlas", ownership: "owned" })]);
    expect(status.apply).toMatchObject({ available: false, reasons: [{ code: "apply_unsupported", message: expect.stringMatching(/not supported on Linux systemd hosts yet/u) }] });
    expect(status.apply.reasons[0]!.remedy).toMatch(/mono-agent web restart/u);

    const output: string[] = [];
    expect(await runUpdateCommand(["status"], env, (text) => { output.push(text); })).toBe(0);
    const text = output.join("");
    expect(text).toContain("Services (systemd user units):");
    expect(text).toContain("atlas [owned, live] loaded");
    expect(text).toContain("Console-started updates: Applying updates is not supported on Linux systemd hosts yet");
    expect(text).toContain("`mono-agent update` is not supported on systemd hosts yet");
    expect(text).not.toContain("If you run `mono-agent update` now");
  });

  it("refuses CLI Apply on Linux before changing the channel, reading a journal or calling apply seams", async () => {
    const f = fixture();
    const called = vi.fn();
    const output: string[] = [];
    const env = f.env({ platform: "linux" }) as HostUpdateEnvironment;
    expect(await runUpdateCommand(["--channel", "nightly", "--json"], env, (text) => { output.push(text); }, {
      reconcile: called, preflight: called, submit: called, submitMove: called, follow: called,
    })).toBe(1);
    expect(JSON.parse(output.join(""))).toMatchObject({
      ok: false, operation: "update",
      refusals: [{ code: "systemd-apply-unsupported", message: expect.stringMatching(/not supported on Linux systemd hosts yet/u) }],
    });
    expect(called).not.toHaveBeenCalled();
    expect(existsSync(updatePaths(f.home).policyPath)).toBe(false);
    expect(existsSync(updatePaths(f.home).directory)).toBe(false);
  });

  it("refuses a console Apply on Linux before reading any policy or starting anything", async () => {
    const read = vi.fn();
    const decision = await applyFromConsole(async () => ({ platform: "linux", homeDir: "/home/example" }) as HostUpdateEnvironment,
      { confirmed: true, selection: { all: true }, expectedTarget: { channel: "nightly", commit: "b".repeat(40), checkedAt: "2026-12-21T00:00:00.000Z" } },
      { read, preflight: read, admit: read, materialize: read, reconcile: read });
    expect(decision).toBe(SYSTEMD_APPLY_UNSUPPORTED);
    expect(decision).toMatchObject({ result: "refused", code: "console_apply_unsupported" });
    expect(read).not.toHaveBeenCalled();
  });
});
