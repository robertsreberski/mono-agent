import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import { launcherPrivacyDiscovery, resolveLauncherPrivacyHelp } from "../service/launchd/launcher-privacy-help.js";
import { SHARED_LAUNCHER_NAME, WEB_LAUNCHD_LABEL } from "../service/launchd/launcher-paths.js";
import { buildLaunchdProgramArguments, buildWebLaunchdProgramArguments, deriveLaunchdLabel } from "../service/launchd/launchd.js";
import { installedLauncherFixture } from "./fixtures/installed-launcher.js";

it.each(["agent", "console"] as const)("derives %s privacy help from the verified shared job and never from the env marker alone", async (kind) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "mono-launcher-help-")));
  try {
    const configPath = "/mock/work queue/mono-agent.config.json";
    const console = kind === "console";
    const label = console ? WEB_LAUNCHD_LABEL : deriveLaunchdLabel(configPath);
    const marker = console ? "MONO_AGENT_MANAGED_WEB_WORKER" : "MONO_AGENT_MANAGED_WORKER";
    const old = installedLauncherFixture(home, label, console ? "Mono Agent Console" : "Mono Agent – Morgan", console ? undefined : configPath);
    const shared = installedLauncherFixture(home, label, SHARED_LAUNCHER_NAME, configPath, "shared");
    const input = { label, nodePath: "/bin/node", cwd: "/mock", stdoutPath: "/mock/out", stderrPath: "/mock/err",
      cliPath: `${home}/.mono-agent/runtimes/agent-app/test/node_modules/@mono-agent/app/dist/cli.js`,
      environment: { [marker]: "1", PATH: "/usr/bin" } };
    const print = (launcherPath?: string) => {
      const spec = { ...input, ...(launcherPath === undefined ? {} : { launcherPath }) };
      const argv = console ? buildWebLaunchdProgramArguments({ ...spec, host: "127.0.0.1", port: 5051, theme: "ocean" })
        : buildLaunchdProgramArguments({ ...spec, configPath, expectedBackgroundSnapshot: "snapshot", expectedManagedRuntimeLaunch: "launch" });
      return { code: 0, stdout: `\tpath = /mock/job.plist\n\tprogram = ${argv[0]}\n\tpid = 123\n\tworking directory = /mock\n`
        + `\tstdout path = /mock/out\n\tstderr path = /mock/err\n\targuments = {\n${argv.map((arg) => `\t\t${arg}`).join("\n")}\n\t}\n`, stderr: "" };
    };
    const runner = vi.fn(async () => print(shared.executable));
    const incarnation = { schema: "mono-agent.process-incarnation.v2" as const, bootSessionId: "fixture", processStartId: "start" };
    const deps = { platform: "darwin" as const, env: { [marker]: "1" }, home, uid: 501, pid: 456, runner,
      probe: async () => ({ service: { pid: 123, incarnation }, worker: { pid: 456, incarnation } }) };
    const help = await resolveLauncherPrivacyHelp(configPath, deps);
    const restart = console ? "mono-agent web restart" : "mono-agent restart --config '/mock/work queue/mono-agent.config.json'";
    expect(help?.explain).toContain(`${SHARED_LAUNCHER_NAME} (${shared.bundle})`);
    expect(help?.explain).toContain(restart);
    expect(help?.forFailure("Operation not permitted: /mock/Library/Mail/sample")).toMatch(/Full Disk Access.*Cmd\+Shift\+G.*all managed agents and the console/u);
    for (const path of ["Library/Containers/com.apple.Photos", "./Library/Group Containers/com.example.Calendar",
      "~/Library/Safari/Contacts", "/mock/Library/Messages/Photos"]) {
      expect(help?.forFailure(`ls: ${path}: Operation not permitted`)).toContain("Full Disk Access");
    }
    for (const denial of ["kill: (123) - Operation not permitted", "chmod: /mock/ordinary: Operation not permitted",
      "chflags: immutable file: EPERM", "EPERM: operation not permitted, chmod '/mock/ordinary'", "listen EPERM: operation not permitted 127.0.0.1:42", "setuid: EPERM", "blocked by sandbox: EPERM"]) {
      expect(help?.forFailure(denial)).toBeUndefined();
    }
    for (const operation of ["chmod", "chown", "chflags"]) {
      expect(help?.forFailure(`${operation}: Library/Mail: EPERM`)).toContain("Full Disk Access");
    }
    expect(help?.forFailure("chmod: /mock/ordinary: EPERM\nls: ~/Library/Mail: Operation not permitted")).toContain("Full Disk Access");
    expect(help?.forFailure("kill: (123) - EPERM\nEPERM: Contacts API request")).toContain("Privacy & Security → Contacts");
    const ambiguous = help?.forFailure("EPERM reading Photos.sqlite");
    expect(ambiguous).toContain("may be a macOS privacy restriction");
    expect(ambiguous).not.toMatch(/Full Disk Access|→ Photos/u);
    expect(help?.forFailure("EPERM: Reminders request private detail")).toContain("Privacy & Security → Reminders");
    expect(help?.forFailure("EPERM: Reminders request private detail")).not.toContain("private detail");
    expect(help?.forFailure("EPERM: /mock/agent/Documents/report.md")).toContain("Files & Folders");
    expect(help?.forFailure("EPERM from EventKit")).toContain("missing entry");
    expect(await resolveLauncherPrivacyHelp(configPath, { ...deps, pid: 999 })).toBeNull();
    for (const program of [old.executable, undefined, "/mock/launcher"]) {
      expect(await resolveLauncherPrivacyHelp(configPath, { ...deps, runner: async () => print(program) })).toBeNull();
    }
    expect(await resolveLauncherPrivacyHelp(configPath, { ...deps, timeoutMs: 5, runner: async () => await new Promise(() => {}) })).toBeUndefined();
    runner.mockClear();
    expect(await resolveLauncherPrivacyHelp(configPath, { ...deps, env: {} })).toBeNull();
    expect(await resolveLauncherPrivacyHelp(configPath, { ...deps, platform: "linux" })).toBeNull();
    expect(runner).not.toHaveBeenCalled();
  } finally { await rm(home, { recursive: true, force: true }); }
});

it("retries failed discovery but keeps one stable prompt fact after success", async () => {
  const inspect = vi.fn<() => Promise<string | undefined>>().mockRejectedValueOnce(new Error("unavailable"))
    .mockResolvedValueOnce(undefined).mockResolvedValueOnce("verified prompt fact");
  const discover = launcherPrivacyDiscovery(inspect);
  expect(await discover()).toBeUndefined();
  expect(await discover()).toBeUndefined();
  expect(await Promise.all([discover(), discover()])).toEqual(["verified prompt fact", "verified prompt fact"]);
  expect(await discover()).toBe("verified prompt fact");
  expect(inspect).toHaveBeenCalledTimes(3);
});

it("caches definitive negative discovery instead of probing again on every turn", async () => {
  const inspect = vi.fn<() => Promise<string | null | undefined>>().mockResolvedValue(null);
  const discover = launcherPrivacyDiscovery(inspect);
  expect(await discover()).toBeNull();
  expect(await discover()).toBeNull();
  expect(inspect).toHaveBeenCalledOnce();
});
