import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, mkdtempSync, realpathSync } from "node:fs";
import { access, cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

import { BACKGROUND_OPERATIONAL_ENV_NAMES, MANAGED_BACKGROUND_WORKER_ENV } from "../service/background/background-environment.js";
import { unloadLaunchdService } from "../service/background/background-lifecycle-utils.js";
import {
  buildLaunchdProgramArguments, buildWebLaunchdProgramArguments, deriveLaunchdLabel,
  parseLaunchdManagedWorkerDefinition, type LaunchctlRunner, type PlistInput,
} from "../service/launchd/launchd.js";
import { prepareLaunchdLauncher, type LauncherBundleDeps } from "../service/launchd/launcher-bundle.js";
import { launcherBundleAt, launcherConfigHash, launcherPaths, WEB_LAUNCHD_LABEL } from "../service/launchd/launcher-paths.js";
import { launchdWorkerInfo, LaunchdWriterHistory } from "../service/launchd/launchd-worker.js";
import { managedAppearanceStartup, WEB_APPEARANCE_STARTUP_ENV } from "../service/web/appearance.js";
import { decodeLaunchdWebWorker, MANAGED_LAUNCHD_WEB_ENV_NAMES, WEB_THEMES } from "../service/web/web-service-definition.js";

import { installedLauncherFixture } from "./fixtures/installed-launcher.js";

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
const installed = installedLauncherFixture(home, label, "Mono Agent – Morgan", config);
const consoleLauncher = installedLauncherFixture(home, WEB_LAUNCHD_LABEL, "Mono Agent Console");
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
  expect(parse([`${dirname(bundleArgs[0]!)}/./launcher`, ...legacy])).toBeUndefined();
  expect(parse(bundleArgs, "/usr/bin/env")).toBeUndefined();
  expect(parse(bundleArgs.slice(0, -2))).toBeUndefined();
  for (const [valid, invalid] of [[input.nodePath, "/mock/runtime=wrong/node"],
    [input.cliPath, input.cliPath.replace("/digest/", "/digest=wrong/")]]) {
    expect(parse(bundleArgs.map((arg) => arg === valid ? invalid! : arg))).toBeUndefined();
  }
  expect(parse([...bundleArgs.slice(0, 3), bundleArgs[4]!, bundleArgs[3]!, ...bundleArgs.slice(5)])).toBeUndefined();
  expect(parse([...bundleArgs.slice(0, 4), bundleArgs[3]!, ...bundleArgs.slice(4)])).toBeUndefined();
});

it("rejects extra bundles or metadata inconsistent with the name and identifier", async () => {
  const foil = join(dirname(installed.bundle), "Mono Agent – Other.app");
  await mkdir(foil, { mode: 0o700 });
  try { expect(parseLaunchdManagedWorkerDefinition(loaded(bundleArgs), { home, label })).toBeUndefined(); }
  finally { await rm(foil, { recursive: true, force: true }); }
  const info = join(installed.bundle, "Contents/Info.plist");
  const original = await readFile(info, "utf8");
  try {
    for (const invalid of [original.replace("Mono Agent – Morgan", "Mono Agent – Someone"), original.replace("dev.mono-agent", "dev.foreign")]) {
      await writeFile(info, invalid);
      expect(parseLaunchdManagedWorkerDefinition(loaded(bundleArgs), { home, label })).toBeUndefined();
    }
  } finally { await writeFile(info, original); }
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
  expect(decodeLaunchdWebWorker([bundleArgs[0]!, ...legacy], home)).toBeUndefined();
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
  expect(bundled).toMatchObject({ form: "bundled", pid: 123, workerPid: 456, processes });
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
  expect(initial).toMatchObject({ loaded: true, form: "bundled", relaunchOnFailure: true });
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
  history.observe({ loaded: true, form: "bundled", pid: 122 });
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
  expect(quoted(source.match(/^#define AGENT_MARKER .*$/mu)![0])).toEqual([MANAGED_BACKGROUND_WORKER_ENV]);
  expect([...quoted(source.match(/^#define WEB_MARKER .*$/mu)![0]),
    ...quoted(section("allowed_name").split("WEB_MARKER")[1]!) ]).toEqual(MANAGED_LAUNCHD_WEB_ENV_NAMES);
  expect(quoted(section("web_arguments").split("if (strcmp(args[7],")[1]!.split("return false;")[0]!)).toEqual(WEB_THEMES);
  const tokens = (args: readonly string[]) => args.filter((arg) => arg.startsWith("--") || ["start", "web", "run"].includes(arg));
  expect(tokens(quoted(section("agent_arguments")))).toEqual(tokens(buildLaunchdProgramArguments({ ...input, envFile: "/mock/agent.env" })));
  expect(tokens(quoted(section("web_arguments")))).toEqual(tokens(buildWebLaunchdProgramArguments({ ...input,
    label: WEB_LAUNCHD_LABEL, host: "127.0.0.1", port: 5051, theme: "ocean", name: "Fixture" })));
});

async function bundleFixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "mono-launcher-")));
  const pkg = join(root, "managed");
  const artifact = join(pkg, "resources", "macos-launcher");
  await mkdir(artifact, { recursive: true });
  await writeFile(join(artifact, "launcher"), "fixture", { mode: 0o644 });
  await writeFile(join(artifact, "SHA256"), `${createHash("sha256").update("fixture").digest("hex")}  launcher\n`);
  const prepare = { runtimeCliPath: join(pkg, "dist/cli.js"), identity: { kind: "agent" as const, configPath: config, name: "Morgan & <Team>\u202e" } };
  const codesign = vi.fn<NonNullable<LauncherBundleDeps["codesign"]>>().mockImplementation(async (args) => {
    if (args[0] === "--force") {
      const signature = join(args.at(-1)!, "Contents/_CodeSignature");
      await mkdir(signature, { mode: 0o755 });
      await writeFile(join(signature, "CodeResources"), "signature");
    }
    const hash = "1".repeat(40);
    return { ...ok(`# designated => cdhash H"${hash}"\n`), stderr: `CodeDirectory v=20500 flags=0x10002(adhoc,runtime) hashes=3+3\nCDHash=${hash}\n` };
  });
  const deps = { home: root, platform: "darwin" as const, codesign };
  const dirs = launcherPaths(root, label);
  return { root, prepare, deps, paths: { ...dirs, ...launcherBundleAt(dirs.directory, "Mono Agent – Morgan & <Team>.app") } };
}

describe("private bundle publication", () => {
  it("signs a bounded, escaped display name and reuses the bytes regardless of runtime and name changes", async () => {
    const test = await bundleFixture();
    try {
      await prepareLaunchdLauncher(test.prepare, test.deps);
      const info = join(test.paths.bundle, "Contents/Info.plist");
      const saved = await readFile(info, "utf8");
      expect(saved).toContain("Mono Agent – Morgan &amp; &lt;Team&gt;</string>");
      expect(saved).not.toContain("\u202e");
      await prepareLaunchdLauncher({ runtimeCliPath: "/unavailable/dist/cli.js",
        identity: { ...test.prepare.identity, name: "Renamed" } }, test.deps);
      expect(test.deps.codesign.mock.calls.filter(([args]) => args[0] === "--force")).toHaveLength(1);
      expect(await readFile(info, "utf8")).toBe(saved);
      await access(test.paths.executable, constants.X_OK);
    } finally { await rm(test.root, { recursive: true, force: true }); }
  });

  it("reserves NFC names, suffixes only duplicates, and retains the original name after rename", async () => {
    const test = await bundleFixture();
    try {
      const configPath = "/mock/agent-two/config.json";
      const name = " . /:Cafe\u0301 ";
      const a = { ...test.prepare, identity: { ...test.prepare.identity, name } };
      const b = { ...a, identity: { ...a.identity, configPath } };
      const first = await prepareLaunchdLauncher(a, test.deps);
      const second = await prepareLaunchdLauncher(b, test.deps);
      expect(first).toContain("Mono Agent – Café.app/Contents/MacOS/launcher");
      expect(second).toContain(`Mono Agent – Café (${launcherConfigHash(configPath).slice(0, 8)}).app/Contents/MacOS/launcher`);
      expect(await prepareLaunchdLauncher({ ...a, identity: { ...a.identity, name: "Renamed" } }, test.deps)).toBe(first);
    } finally { await rm(test.root, { recursive: true, force: true }); }
  });

  it("rejects an aliased account home and names the conflicting label when a name inventory is unsafe", async () => {
    const test = await bundleFixture();
    const alias = `${test.root}-alias`;
    try {
      await symlink(test.root, alias);
      await expect(prepareLaunchdLauncher(test.prepare, { ...test.deps, home: alias })).rejects.toThrow("canonical filesystem path");
      expect(test.deps.codesign).not.toHaveBeenCalled();
      const offending = deriveLaunchdLabel("/mock/elsewhere/config.json");
      const paths = launcherPaths(test.root, offending);
      await mkdir(join(paths.directory, "One.app"), { recursive: true, mode: 0o700 });
      await mkdir(join(paths.directory, "Two.app"), { mode: 0o700 });
      await expect(prepareLaunchdLauncher(test.prepare, test.deps)).rejects.toThrow(`already installed for ${offending}`);
    } finally { await rm(alias, { force: true }); await rm(test.root, { recursive: true, force: true }); }
  });

  it("does not write a bundle on signing failure, refuses symlinks, and is Darwin-only", async () => {
    const test = await bundleFixture();
    try {
      await expect(prepareLaunchdLauncher(test.prepare, { ...test.deps, platform: "linux" })).rejects.toThrow("requires macOS");
      expect(test.deps.codesign).not.toHaveBeenCalled();
      test.deps.codesign.mockResolvedValueOnce({ code: 1, stderr: "fixture signing failure", stdout: "" });
      await expect(prepareLaunchdLauncher(test.prepare, test.deps)).rejects.toThrow("fixture signing failure");
      expect(await readdir(test.paths.directory)).toEqual([]);
      await symlink(test.root, test.paths.bundle);
      await expect(prepareLaunchdLauncher(test.prepare, test.deps)).rejects.toThrow("Unsafe launcher entry");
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
      identity: { kind: "agent", configPath, name: "Launch test" } }, { home: root });
    const web = await prepareLaunchdLauncher({ runtimeCliPath: cliPath, runtimeNodePath: nodePath, identity: { kind: "web" } }, { home: root });
    // Reuse also verifies both hardened codesign slices and their implied DRs.
    expect(await prepareLaunchdLauncher({ runtimeCliPath: cliPath, identity: { kind: "web" } }, { home: root })).toBe(web);
    const agentEnv = { PATH: "/usr/bin:/bin", [MANAGED_BACKGROUND_WORKER_ENV]: "1" };
    const webEnv = { PATH: "/usr/bin:/bin", MONO_AGENT_MANAGED_WEB_WORKER: "1",
      [WEB_APPEARANCE_STARTUP_ENV]: await managedAppearanceStartup(root, { theme: "ocean", name: "Fixture" }) };
    const agentArgv = buildLaunchdProgramArguments({ ...input, label: deriveLaunchdLabel(configPath), configPath, nodePath, cliPath,
      launcherPath: agent, environment: agentEnv });
    const webArgv = buildWebLaunchdProgramArguments({ ...input, label: WEB_LAUNCHD_LABEL, nodePath, cliPath, launcherPath: web,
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
