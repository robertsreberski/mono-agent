import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, mkdtempSync, realpathSync } from "node:fs";
import { access, cp, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

import { BACKGROUND_OPERATIONAL_ENV_NAMES, MANAGED_BACKGROUND_WORKER_ENV } from "../service/background/background-environment.js";
import { unloadLaunchdService } from "../service/background/background-lifecycle-utils.js";
import {
  buildLaunchdProgramArguments, buildWebLaunchdProgramArguments, deriveLaunchdLabel,
  parseLaunchdManagedWorkerDefinition, type LaunchctlRunner, type PlistInput,
} from "../service/launchd/launchd.js";
import { perServiceDirectoryIsUnused, prepareLaunchdLauncher, type LauncherBundleDeps } from "../service/launchd/launcher-bundle.js";
import { launcherBundleAt, launcherPaths, sharedLauncherPaths, sharedLauncherEntitlementsPlist, SHARED_LAUNCHER_NAME, SHARED_LAUNCHER_PRIVACY, WEB_LAUNCHD_LABEL } from "../service/launchd/launcher-paths.js";
import { launchdWorkerInfo, LaunchdWriterHistory } from "../service/launchd/launchd-worker.js";
import { managedAppearanceStartup, WEB_APPEARANCE_STARTUP_ENV } from "../service/web/appearance.js";
import { decodeLaunchdWebWorker, MANAGED_LAUNCHD_WEB_ENV_NAMES, WEB_THEMES } from "../service/web/web-service-definition.js";

import { addLauncherFixtureSignature, fakeLauncherCodesign, installedLauncherFixture } from "./fixtures/installed-launcher.js";

const home = realpathSync(mkdtempSync(join(tmpdir(), "mono-launcher-reader-")));
afterAll(async () => { await rm(home, { recursive: true, force: true }); });
const config = "/mock/agent/mono-agent.config.json";
const label = deriveLaunchdLabel(config);
const cli = `${home}/.mono-agent/runtimes/agent-app/v1/darwin-arm64-abi-137/digest/node_modules/@mono-agent/app/dist/cli.js`;
const input: PlistInput = {
  label, cwd: "/mock/agent", configPath: config, nodePath: "/node/bin/node", cliPath: cli,
  stdoutPath: "/mock/log/out", stderrPath: "/mock/log/err", expectedBackgroundSnapshot: "snapshot",
  expectedManagedRuntimeLaunch: "launch", environment: { PATH: "/usr/bin", MONO_AGENT_MANAGED_WORKER: "1" },
};
const loaded = (args: readonly string[], pid = 123, program = args[0]) => `
\tpath = /mock/agent.plist
\tprogram = ${program}
\tworking directory = ${input.cwd}
\tstdout path = ${input.stdoutPath}
\tstderr path = ${input.stderrPath}
\targuments = {
${args.map((arg) => `\t\t${arg}`).join("\n")}
\t}
\tpid = ${pid}
`;
const installed = installedLauncherFixture(home, label, "Mono Agent – Morgan", config, "shared");
const consoleLauncher = installed;
const bundleArgs = buildLaunchdProgramArguments({ ...input, launcherPath: installed.executable });

it("round trips the legacy and canonical bundled agent argv without changing its proofs", () => {
  const legacy = buildLaunchdProgramArguments(input);
  expect(bundleArgs.slice(1)).toEqual(legacy);
  expect(parseLaunchdManagedWorkerDefinition(loaded(legacy))).toMatchObject({ configPath: config });
  const parse = (args: readonly string[], program?: string) =>
    parseLaunchdManagedWorkerDefinition(loaded(args, 123, program), { home, label });
  expect(parse(bundleArgs)).toMatchObject({ launcherPath: bundleArgs[0], configPath: config,
    expectedBackgroundSnapshot: "snapshot", expectedManagedRuntimeLaunch: "launch" });
  expect(parseLaunchdManagedWorkerDefinition(loaded(bundleArgs))).toBeUndefined();
  expect(parseLaunchdManagedWorkerDefinition(loaded(bundleArgs), { home: "/bad/home", label })).toBeUndefined();
  expect(parse([launcherBundleAt(launcherPaths(home, deriveLaunchdLabel("/mock/elsewhere/config.json")).directory, "Mono Agent – Morgan.app").executable, ...legacy])).toBeUndefined();
  expect(parse([`${dirname(bundleArgs[0]!)}/./${basename(bundleArgs[0]!)}`, ...legacy])).toBeUndefined();
  expect(parse(bundleArgs, "/usr/bin/env")).toBeUndefined();
  expect(parse(bundleArgs.slice(0, -2))).toBeUndefined();
  for (const [valid, invalid] of [[input.nodePath, "/mock/runtime=wrong/node"],
    [input.cliPath, input.cliPath.replace("/digest/", "/digest=wrong/")]]) {
    expect(parse(bundleArgs.map((arg) => arg === valid ? invalid! : arg))).toBeUndefined();
  }
  expect(parse([...bundleArgs.slice(0, 3), bundleArgs[4]!, bundleArgs[3]!, ...bundleArgs.slice(5)])).toBeUndefined();
  expect(parse([...bundleArgs.slice(0, 4), bundleArgs[3]!, ...bundleArgs.slice(4)])).toBeUndefined();
});

it("accepts v1 agent and console argv without admitting a mismatched or symlinked executable", async () => {
  const v1Home = await mkdtemp(join(tmpdir(), "mono-launcher-v1-reader-"));
  try {
    const agent = installedLauncherFixture(v1Home, label, "Mono Agent – Morgan", config, "bundled-v1");
    const web = installedLauncherFixture(v1Home, WEB_LAUNCHD_LABEL, "Mono Agent Console", undefined, "bundled-v1");
    const cliPath = cli.replace(home, v1Home);
    const agentArgs = buildLaunchdProgramArguments({ ...input, cliPath, launcherPath: agent.executable });
    const webArgs = buildWebLaunchdProgramArguments({ ...input, cliPath, label: WEB_LAUNCHD_LABEL, launcherPath: web.executable,
      host: "127.0.0.1", port: 5051, theme: "ocean", environment: { PATH: "/usr/bin", MONO_AGENT_MANAGED_WEB_WORKER: "1" } });
    const parse = (argv: readonly string[]) => parseLaunchdManagedWorkerDefinition(loaded(argv), { home: v1Home, label });
    expect(parse(agentArgs)).toMatchObject({ launcherLayout: "bundled-v1", launcherPath: agent.executable });
    expect(decodeLaunchdWebWorker(webArgs, v1Home)).toMatchObject({ launcherLayout: "bundled-v1", launcherPath: web.executable });
    expect(parse([agent.executable.replace(/launcher$/u, "Mono Agent – Morgan"), ...agentArgs.slice(1)])).toBeUndefined();
    await rename(agent.executable, join(v1Home, "bin"));
    await symlink(join(v1Home, "bin"), agent.executable);
    expect(parse(agentArgs)).toBeUndefined();
  } finally { await rm(v1Home, { recursive: true, force: true }); }
});

it("does not search other bundles and rejects metadata inconsistent with the name and identifier", async () => {
  const foil = join(dirname(installed.bundle), "Mono Agent – Other.app");
  await mkdir(foil, { mode: 0o700 });
  try { expect(parseLaunchdManagedWorkerDefinition(loaded(bundleArgs), { home, label })).toMatchObject({ launcherLayout: "shared" }); }
  finally { await rm(foil, { recursive: true, force: true }); }
  const info = join(installed.bundle, "Contents/Info.plist");
  const original = await readFile(info, "utf8");
  try {
    for (const invalid of [original.replace("Mono Agent", "Another App"), original.replace("dev.mono-agent", "dev.foreign")]) {
      await writeFile(info, invalid);
      expect(parseLaunchdManagedWorkerDefinition(loaded(bundleArgs), { home, label })).toBeUndefined();
    }
  } finally { await writeFile(info, original); }
});

it("rejects a wrong v2 executable name even when it exists", async () => {
  const wrong = join(dirname(installed.executable), "Another name");
  await rename(installed.executable, wrong);
  try {
    const parse = (argv: readonly string[]) => parseLaunchdManagedWorkerDefinition(loaded(argv), { home, label });
    expect(parse([wrong, ...bundleArgs.slice(1)])).toBeUndefined();
    expect(parse(bundleArgs)).toBeUndefined();
  } finally { await rename(wrong, installed.executable); }
});

it("accepts the bundled web producer only in its exact ordered launchd form", () => {
  const web = { ...input, label: WEB_LAUNCHD_LABEL, host: "127.0.0.1", port: 5051, theme: "ocean",
    name: "Fixture", environment: { MONO_AGENT_MANAGED_WEB_WORKER: "1", PATH: "/usr/bin" } };
  const legacy = buildWebLaunchdProgramArguments(web);
  const bundled = buildWebLaunchdProgramArguments({ ...web, launcherPath: consoleLauncher.executable });
  expect(bundled.slice(1)).toEqual(legacy);
  expect(decodeLaunchdWebWorker(legacy, home)).toMatchObject({ nodePath: web.nodePath });
  expect(decodeLaunchdWebWorker(bundled, home)).toMatchObject({ launcherPath: bundled[0], definition: { name: "Fixture" } });
  expect(decodeLaunchdWebWorker(bundled, "/bad/home")).toBeUndefined();
  expect(decodeLaunchdWebWorker([bundleArgs[0]!, ...legacy], home)?.launcherLayout).toBe("shared");
  expect(decodeLaunchdWebWorker([...bundled.slice(0, 3), "NODE_OPTIONS=--version", ...bundled.slice(3)], home)).toBeUndefined();
  expect(decodeLaunchdWebWorker([...bundled.slice(0, -2), "--theme", "evergreen"], home)).toBeUndefined();
});

const incarnation = (pid: number) => ({ pid, incarnation: { schema: "mono-agent.process-incarnation.v2" as const,
  bootSessionId: "fixture", processStartId: String(pid) } });
const processes = { service: incarnation(123), worker: incarnation(456) };
const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });

it("uses only an exact cached launcher and its proved worker; a changing lookup does not yield a worker PID", async () => {
  const probe = vi.fn(async () => processes);
  const legacy = await launchdWorkerInfo(async () => ok(loaded(bundleArgs.slice(1))), label, 501, { home, probe });
  expect(legacy).toMatchObject({ form: "legacy", pid: 123, workerPid: 123 });
  expect(probe).not.toHaveBeenCalled();
  const bundled = await launchdWorkerInfo(async () => ok(loaded(bundleArgs)), label, 501, { home, probe });
  expect(bundled).toMatchObject({ form: "shared", pid: 123, workerPid: 456, processes });
  expect(probe).toHaveBeenCalledWith({ pid: 123, uid: 501, launcherPath: bundleArgs[0], nodePath: input.nodePath });
  const runner = vi.fn<LaunchctlRunner>().mockResolvedValueOnce(ok(loaded(bundleArgs))).mockResolvedValue(ok(loaded(bundleArgs, 124)));
  expect(await launchdWorkerInfo(runner, label, 501, { home, probe })).not.toHaveProperty("workerPid");
  expect(await launchdWorkerInfo(async () => ok(loaded(bundleArgs)), label, 501,
    { home, probe: async () => ({ ...processes, service: incarnation(99) }) })).not.toHaveProperty("workerPid");
});

it("refuses an unproved launchd child and waits for both verified incarnations after bootout", async () => {
  let bootedOut = false;
  const runner = vi.fn<LaunchctlRunner>().mockImplementation(async (args) => {
    if (args[0] === "bootout") { bootedOut = true; return ok(); }
    return bootedOut ? { ...ok(), code: 113 } : ok(loaded(bundleArgs));
  });
  let now = 0;
  const deps = { runner, now: () => now, sleep: async (ms: number) => { now += ms; }, isAlive: () => false };
  const poll = { timeoutMs: 200, intervalMs: 20 };
  const unknown = await launchdWorkerInfo(runner, label, 501, { home, probe: async () => undefined });
  expect((await unloadLaunchdService(label, unknown, [], deps, 501, poll, undefined, { home })).ok).toBe(false);
  expect(bootedOut).toBe(false);
  const options = { home, probe: async () => processes,
    isProcessLive: vi.fn(async (p: { pid: number }) => p.pid === 456 && now < 80) };
  const service = await launchdWorkerInfo(runner, label, 501, options);
  expect(await unloadLaunchdService(label, service, [], deps, 501, poll, undefined, options)).toEqual({ ok: true });
  expect(options.isProcessLive).toHaveBeenCalledWith(processes.service);
  expect(options.isProcessLive).toHaveBeenCalledWith(processes.worker);
  expect(now).toBe(80);
});

const noPid = (args: readonly string[], details = "") => loaded(args).replace("\tpid = 123\n", details);
const missingService = { ...ok(), code: 113 };

it("classifies a clean dormant web worker and can unload it", async () => {
  const args = buildWebLaunchdProgramArguments({ ...input, label: WEB_LAUNCHD_LABEL, launcherPath: consoleLauncher.executable,
    host: "127.0.0.1", port: 5051, theme: "ocean", environment: { MONO_AGENT_MANAGED_WEB_WORKER: "1", PATH: "/usr/bin" } });
  let bootedOut = false;
  const runner: LaunchctlRunner = async ([verb]) => {
    if (verb === "bootout") { bootedOut = true; return ok(); }
    return bootedOut ? missingService : ok(noPid(args, "\tstate = not running\n\tlast exit code = 0\n\tsemaphores = {\n\t\tsuccessful exit => 0\n\t}\n"));
  };
  const options = { home };
  const initial = await launchdWorkerInfo(runner, WEB_LAUNCHD_LABEL, 501, options);
  expect(initial).toMatchObject({ loaded: true, form: "shared", relaunchOnFailure: true });
  expect(initial.workerPid).toBeUndefined();
  expect(await unloadLaunchdService(WEB_LAUNCHD_LABEL, initial, [], { runner, now: () => 0, sleep: async () => {},
    isAlive: () => false }, 501, { timeoutMs: 200, intervalMs: 20 }, undefined, options)).toEqual({ ok: true });
});

it("tolerates a post-bootout no-PID reading and clears dead unverified crash-loop PIDs", async () => {
  let now = 0;
  let printsAfterBootout = 0;
  let bootedOut = false;
  const runner: LaunchctlRunner = async ([verb]) => {
    if (verb === "bootout") { bootedOut = true; return ok(); }
    if (bootedOut) return ++printsAfterBootout === 1 ? ok(noPid(bundleArgs)) : missingService;
    return ok(loaded(bundleArgs));
  };
  const history = new LaunchdWriterHistory();
  history.observe({ loaded: true, form: "shared", pid: 122 });
  const options = { home, probe: async () => processes, isProcessLive: async () => false };
  const service = await launchdWorkerInfo(runner, label, 501, options);
  expect(await unloadLaunchdService(label, service, [], { runner, now: () => now, sleep: async (ms) => { now += ms; },
    isAlive: (pid) => pid === 122 && now < 80 }, 501, { timeoutMs: 200, intervalMs: 20 }, undefined, options, history)).toEqual({ ok: true });
  expect(now).toBe(80);
});

it("allows explicit service-only bootout of unrecognized argv but never trusts its worker PID", async () => {
  let now = 0;
  let bootedOut = false;
  const runner: LaunchctlRunner = async ([verb]) => {
    if (verb === "bootout") { bootedOut = true; return ok(); }
    return bootedOut ? missingService : ok(loaded(["/usr/bin/env", "-i", "/mock/old/worker"]));
  };
  const service = await launchdWorkerInfo(runner, label, 501, { home });
  expect(service).toEqual({ loaded: true, pid: 123 });
  const onUnrecognized = vi.fn();
  const deps = { runner, now: () => now, sleep: async (ms: number) => { now += ms; }, isAlive: () => now < 40 };
  const poll = { timeoutMs: 200, intervalMs: 20 };
  expect((await unloadLaunchdService(label, service, [], deps, 501, poll, undefined, { home })).ok).toBe(false);
  expect(bootedOut).toBe(false);
  expect(await unloadLaunchdService(label, service, [], deps, 501, poll, undefined, { home, onUnrecognized })).toEqual({ ok: true });
  expect(onUnrecognized).toHaveBeenCalledOnce();
  expect(now).toBe(40);
});

it("keeps the C argument ABI in sync with both TypeScript producers", async () => {
  const source = await readFile(new URL("../../resources/macos-launcher/launcher.c", import.meta.url), "utf8");
  const quoted = (text: string) => [...text.matchAll(/"([^"\n]+)"/gu)].map((match) => match[1]!);
  const section = (name: string) => source.split(`static bool ${name}(`)[1]!.split("\n}")[0]!;
  expect(quoted(source.split("operational[] = {")[1]!.split("};")[0]!)).toEqual(BACKGROUND_OPERATIONAL_ENV_NAMES);
  expect(section("read_identity")).toContain(`/${SHARED_LAUNCHER_NAME}.app/Contents/MacOS/${SHARED_LAUNCHER_NAME}"`);
  expect(quoted(source.match(/^#define AGENT_MARKER .*$/mu)![0])).toEqual([MANAGED_BACKGROUND_WORKER_ENV]);
  expect([...quoted(source.match(/^#define WEB_MARKER .*$/mu)![0]),
    ...quoted(section("allowed_name").split("WEB_MARKER")[1]!) ]).toEqual(MANAGED_LAUNCHD_WEB_ENV_NAMES);
  expect(quoted(section("web_arguments").split("if (strcmp(args[7],")[1]!.split("return false;")[0]!)).toEqual(WEB_THEMES);
  const tokens = (args: readonly string[]) => args.filter((arg) => arg.startsWith("--") || ["start", "web", "run"].includes(arg));
  expect(tokens(quoted(section("agent_arguments")))).toEqual(tokens(buildLaunchdProgramArguments({ ...input, envFile: "/mock/agent.env" })));
  expect(tokens(quoted(section("web_arguments")))).toEqual(tokens(buildWebLaunchdProgramArguments({ ...input,
    label: WEB_LAUNCHD_LABEL, host: "127.0.0.1", port: 5051, theme: "ocean", name: "Fixture" })));
});

it("accepts real launchctl row shapes and checks new jobs without requiring a stable desktop label set", async () => {
  const rows = Array.from({ length: 560 }, (_, index) => `\t\t ${index} ${index % 2 === 0 ? "(pe)" : "(jt)"} dev.example.job-${index}`);
  const table = (extra: string[]) => `\tservices = {\n${[...rows, ...extra].join("\n")}\n\t}\n`;
  const old = "/mock/launchers/fixture";
  for (const reference of [false, true]) {
    let guiPrints = 0;
    const runner: LaunchctlRunner = async ([, target]) => {
      if (target === "gui/501") return ok(table(guiPrints++ === 0
        ? ["\t\t 777 - application.dev.example.leaving.1"] : ["\t\t 888 - application.dev.example.arriving.2"]));
      if (target === "user/501") return ok("\tservices = {\n\t}\n");
      if (target?.endsWith(".leaving.1")) return { code: 113, stdout: "", stderr: "Could not find service" };
      if (reference && target?.endsWith(".arriving.2")) return ok(`\targuments = {\n\t\t${old}/A.app/Contents/MacOS/launcher\n\t}\n`);
      return ok("\tprogram = /mock/example\n");
    };
    expect(await perServiceDirectoryIsUnused(runner, 501, old)).toBe(!reference);
    expect(guiPrints).toBeGreaterThanOrEqual(2);
  }
});

async function bundleFixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "mono-launcher-")));
  const pkg = join(root, "managed");
  const artifact = join(pkg, "resources", "macos-launcher");
  await mkdir(artifact, { recursive: true });
  await writeFile(join(artifact, "launcher"), "fixture", { mode: 0o644 });
  await writeFile(join(artifact, "SHA256"), `${createHash("sha256").update("fixture").digest("hex")}  launcher\n`);
  const prepare = { runtimeCliPath: join(pkg, "dist/cli.js"), identity: { kind: "agent" as const, configPath: config } };
  const codesign = vi.fn<NonNullable<LauncherBundleDeps["codesign"]>>(fakeLauncherCodesign);
  const deps = { home: root, platform: "darwin" as const, codesign };
  return { root, prepare, deps, paths: sharedLauncherPaths(root) };
}

describe("private shared bundle publication", () => {
  it("publishes one signed identity across simultaneous agent and console starts, then reuses bytes", async () => {
    const test = await bundleFixture();
    try {
      const launchers = await Promise.all([
        prepareLaunchdLauncher(test.prepare, test.deps),
        prepareLaunchdLauncher({ ...test.prepare, identity: { kind: "agent", configPath: "/mock/agent-two/config.json" } }, test.deps),
        prepareLaunchdLauncher({ ...test.prepare, identity: { kind: "web" } }, test.deps),
      ]);
      expect(launchers).toEqual(Array(3).fill({ executable: test.paths.executable }));
      expect(await readdir(test.paths.root)).toEqual([`${SHARED_LAUNCHER_NAME}.app`]);
      const info = join(test.paths.bundle, "Contents/Info.plist");
      const saved = await readFile(info, "utf8");
      for (const [key, text] of Object.entries(SHARED_LAUNCHER_PRIVACY.purposes)) {
        expect(saved).toContain(`<key>${key}</key><string>${text}</string>`);
      }
      for (const key of ["CFBundleName", "CFBundleDisplayName", "CFBundleExecutable"]) {
        expect(saved).toContain(`<key>${key}</key><string>${SHARED_LAUNCHER_NAME}</string>`);
      }
      // Deliberate compatibility tripwire: editing either signed plist affects grants.
      expect(createHash("sha256").update(saved).update(sharedLauncherEntitlementsPlist()).digest("hex"))
        .toBe("2d6b053d6bec1c07f0a01afcd47a2cdd167d00048f6261b29f6b54c48b00ae91");
      await prepareLaunchdLauncher({ ...test.prepare, runtimeCliPath: "/unavailable/dist/cli.js" }, test.deps);
      expect(test.deps.codesign.mock.calls.filter(([args]) => args[0] === "--force")).toHaveLength(1);
      expect(await readFile(info, "utf8")).toBe(saved);
      await access(test.paths.executable, constants.X_OK);
    } finally { await rm(test.root, { recursive: true, force: true }); }
  });

  it("rejects an aliased home, unexpected signed entitlements, symlinks, and an unavailable shared identity under recovery", async () => {
    const test = await bundleFixture();
    const alias = `${test.root}-alias`;
    try {
      await symlink(test.root, alias);
      await expect(prepareLaunchdLauncher(test.prepare, { ...test.deps, home: alias })).rejects.toThrow("canonical filesystem path");
      await expect(prepareLaunchdLauncher({ ...test.prepare, preserveLayout: "shared" }, test.deps)).rejects.toThrow("published shared launcher is missing");
      await expect(prepareLaunchdLauncher(test.prepare, { ...test.deps, platform: "linux" })).rejects.toThrow("requires macOS");
      test.deps.codesign.mockResolvedValueOnce({ code: 1, stderr: "fixture signing failure", stdout: "" });
      await expect(prepareLaunchdLauncher(test.prepare, test.deps)).rejects.toThrow("fixture signing failure");
      expect(await readdir(test.paths.root)).toEqual([]);
      await expect(prepareLaunchdLauncher(test.prepare, { ...test.deps, codesign: async (args) => {
        const result = await fakeLauncherCodesign(args);
        return args[0] === "--display" && args.includes("--entitlements")
          ? { ...result, stdout: result.stdout.replace("</dict>", "<key>com.apple.security.cs.disable-library-validation</key><true/></dict>") } : result;
      } })).rejects.toThrow("unexpected resource entitlements");
      expect(await readdir(test.paths.root)).toEqual([]);
      await symlink(test.root, test.paths.bundle);
      await expect(prepareLaunchdLauncher(test.prepare, test.deps)).rejects.toThrow("Unsafe launcher entry");
    } finally { await rm(alias, { force: true }); await rm(test.root, { recursive: true, force: true }); }
  });

  it("keeps retired paths when any dormant job references them or launchd cannot prove its inventory", async () => {
    const test = await bundleFixture();
    try {
      const old = installedLauncherFixture(test.root, label, "Mono Agent – Morgan", config);
      addLauncherFixtureSignature(old.bundle);
      const directory = dirname(old.bundle);
      const shared = await prepareLaunchdLauncher({ ...test.prepare, migrateFrom: "bundled-v1" }, test.deps);
      const runner = (program: string, snapshot = "\tservices = {\n\t\t- 0 dev.fixture\n\t}\n"): LaunchctlRunner =>
        async ([, target]) => ok(target?.split("/").length === 2 ? snapshot : `\tprogram = ${program}\n`);
      expect(await perServiceDirectoryIsUnused(runner(old.executable), 501, directory)).toBe(false);
      await expect(shared.retire?.(runner(old.executable))).rejects.toThrow("keeping it");
      expect(await readdir(directory)).toEqual([old.bundleName]);
      await expect(shared.retire?.(runner(shared.executable, "unrecognized inventory"))).rejects.toThrow("keeping it");
      const link = join(directory, "unsafe-link");
      await symlink(test.root, link);
      await expect(shared.retire?.(runner(shared.executable))).rejects.toThrow("Unexpected files");
      await rm(link);
      await shared.retire?.(runner(shared.executable));
      await expect(access(directory)).rejects.toThrow(/ENOENT/u);
      await access(shared.executable, constants.X_OK);
    } finally { await rm(test.root, { recursive: true, force: true }); }
  });
});

it.skipIf(process.platform !== "darwin")("signs and executes the real agent and web launchers on macOS", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "mono-real-launcher-")));
  const pkg = join(root, ".mono-agent/runtimes/agent-app/test/node_modules/@mono-agent/app");
  const cliPath = join(pkg, "dist/cli.js");
  const nodePath = await realpath(process.execPath);
  const response = join(root, "worker-response");
  try {
    await mkdir(dirname(cliPath), { recursive: true, mode: 0o700 });
    await mkdir(join(pkg, "resources"), { mode: 0o700 });
    await cp(new URL("../../resources/macos-launcher/", import.meta.url), join(pkg, "resources/macos-launcher"), { recursive: true });
    await writeFile(cliPath, `const fs = require('node:fs');
      const mode = fs.readFileSync('worker-response', 'utf8');
      if (mode === 'forward') {
        process.on('SIGTERM', () => process.exit(37));
        setTimeout(() => process.exit(89), 5000);
      }
      process.stdout.write(JSON.stringify(process.env) + '\\n', () => {
        if (mode === 'signal') process.kill(process.pid, 'SIGUSR2');
        else if (mode !== 'forward') process.exit(Number(mode));
      });`);
    const configPath = join(root, "mono-agent.config.json");
    const agent = await prepareLaunchdLauncher({ runtimeCliPath: cliPath, runtimeNodePath: nodePath,
      identity: { kind: "agent", configPath } }, { home: root });
    const web = await prepareLaunchdLauncher({ runtimeCliPath: cliPath, runtimeNodePath: nodePath, identity: { kind: "web" } }, { home: root });
    // Reuse also verifies both hardened codesign slices and their implied DRs.
    expect(await prepareLaunchdLauncher({ runtimeCliPath: cliPath, identity: { kind: "web" } }, { home: root })).toEqual(web);
    const agentEnv = { PATH: "/usr/bin:/bin", [MANAGED_BACKGROUND_WORKER_ENV]: "1" };
    const webEnv = { PATH: "/usr/bin:/bin", MONO_AGENT_MANAGED_WEB_WORKER: "1",
      [WEB_APPEARANCE_STARTUP_ENV]: await managedAppearanceStartup(root, { theme: "ocean", name: "Fixture" }) };
    const agentArgv = buildLaunchdProgramArguments({ ...input, label: deriveLaunchdLabel(configPath), configPath, nodePath, cliPath,
      launcherPath: agent.executable, environment: agentEnv });
    const webArgv = buildWebLaunchdProgramArguments({ ...input, label: WEB_LAUNCHD_LABEL, nodePath, cliPath, launcherPath: web.executable,
      environment: webEnv, host: "127.0.0.1", port: 5051, theme: "ocean", name: "Fixture" });
    expect(decodeLaunchdWebWorker(webArgv, root)?.definition).toMatchObject({ theme: "ocean", name: "Fixture" });
    async function run(argv: readonly string[], mode: string) {
      await writeFile(response, mode);
      return await new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string }>((done, fail) => {
        const child = spawn(argv[0]!, argv.slice(1), { cwd: root, timeout: 8000, killSignal: "SIGKILL",
          env: { AMBIENT: "not passed to Node", NODE_OPTIONS: "--require=/nonexistent-launcher-test.js" } });
        let stdout = "";
        let termSent = false;
        child.stdout.setEncoding("utf8").on("data", (value: string) => {
          stdout += value;
          if (mode === "forward" && !termSent && stdout.includes("\n")) { termSent = true; child.kill("SIGTERM"); }
        });
        child.on("error", fail);
        child.on("close", (code, signal) => done({ code, signal, stdout }));
      });
    }
    const wrongName = join(dirname(agent.executable), "launcher");
    // Copy rather than rename the installed executable. The embedded ad-hoc
    // signature still permits exec, but the v2 launcher rejects its own path.
    await cp(agent.executable, wrongName);
    expect(await run([wrongName, ...agentArgv.slice(1)], "0")).toMatchObject({ code: 64, stdout: "" });
    await rm(wrongName);
    expect(basename(web.executable)).toBe(SHARED_LAUNCHER_NAME);
    expect(web.executable).toBe(agent.executable);
    for (const [argv, environment] of [[agentArgv, agentEnv], [webArgv, webEnv]] as const) {
      for (const code of [0, 42]) {
        const launched = await run(argv, String(code));
        expect(launched).toMatchObject({ code, signal: null });
        // macOS may synthesize this value from the account after spawn; the
        // only user-supplied values must be the exact declared assignments.
        const { __CF_USER_TEXT_ENCODING: osEncoding, ...actual } = JSON.parse(launched.stdout);
        if (osEncoding !== undefined) expect(osEncoding).toMatch(/^0x[0-9a-f]+:0x[0-9a-f]+:0x[0-9a-f]+$/iu);
        expect(actual).toEqual(environment);
      }
      expect(await run(argv, "signal")).toMatchObject({ code: null, signal: "SIGUSR2" });
      expect(await run(argv, "forward")).toMatchObject({ code: 37, signal: null });
      for (const [valid, malformed] of [[nodePath, resolve(root, "bad=operand/node")], [cliPath, cliPath.replace("/test/", "/test=operand/")]]) {
        expect(await run(argv.map((arg) => arg === valid ? malformed! : arg), "0")).toMatchObject({ code: 64, stdout: "" });
      }
    }
  } finally { await rm(root, { recursive: true, force: true }); }
}, 30_000);
