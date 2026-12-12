import { resolveBrowserCommand } from "../request-tools/browser-command.js";
import { BrowserCliSession } from "../request-tools/browser-cli.js";
import { mkdir, chmod, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { failClosedSandboxPolicy } from "@mono-agent/turn/host/sandbox";
import { resolveJsonMonoAgentConfig } from "@mono-agent/config";
import { createBrowserReadiness } from "../request-tools/browser-readiness.js";
import { toolInventory } from "../setup/agent-settings-v2-policy.js";
import { DEFAULT_SAFE_TOOLS } from "../tools/known-tools.js";
import { trustedTestScratch } from "./trusted-test-scratch.js";

let workspace: string;
let command: string;
let release: ReturnType<typeof vi.fn>;
const script = async (body: string) => {
  await writeFile(command, `#!/bin/sh\n${body}\n`, { mode: 0o700 });
};
const signal = new AbortController().signal;
function checker(patch: Partial<Parameters<typeof createBrowserReadiness>[0]> = {}) {
  return createBrowserReadiness({ sourceId: "example", command, workspace, policy: { allowedTools: ["*"] },
    hostEnv: { PATH: workspace, AGENT_BROWSER_CDP: "private", AGENT_BROWSER_SESSION: "private", OTHER: "private" },
    acquire: async () => ({ releaseAfterSettlement: release }), ...patch });
}

beforeEach(() => {
  workspace = trustedTestScratch("browser test ");
  command = join(workspace, "browser-cli");
  release = vi.fn();
});
afterEach(async () => { vi.restoreAllMocks(); await rm(workspace, { force: true, recursive: true }); });

describe("browser prerequisites", () => {
  it("includes Browser in Settings inventory without adding it to safe defaults or inferred callability", () => {
    const config = resolveJsonMonoAgentConfig({ cwd: workspace, json: { runtime: { model: "ollama:example" }, context: { identityPath: "IDENTITY.md" }, tools: { allowedTools: [] } } });
    expect(toolInventory(config).knownTools).toContain("Browser");
    expect(toolInventory(config).callableTools).not.toContain("Browser");
    expect(DEFAULT_SAFE_TOOLS).not.toContain("Browser");
  });
  it("denies before any lease or spawn, including wildcard server and qualified denials", async () => {
    const acquire = vi.fn();
    for (const policy of [{ allowedTools: [] }, { allowedTools: ["Browser"] }, { allowedTools: ["Bash", "mcp__mono-agent-shared-browser__*"] },
      { allowedTools: ["*"], disallowedTools: ["mcp__mono-agent-shared-browser__Browser"] },
      { allowedTools: ["*"], disallowedTools: ["Bash", "Exec"] }, { allowedTools: ["*"], disallowedTools: ["Browser"] }]) {
      expect((await checker({ acquire, policy }).check(signal)).cli.state).toBe("not_checked");
    }
    expect(acquire).not.toHaveBeenCalled();
  });
  it("rechecks service PATH, exact argv, cwd and clean environment, without sessions or host fallback", async () => {
    const now = vi.spyOn(performance, "now");
    const check = checker({ command: "browser-cli", policy: { allowedTools: ["Browser", "Exec"] } });
    expect((await check.check(signal)).cli.state).toBe("missing");
    expect((await check.check(signal)).cli.state).toBe("busy");
    now.mockReturnValue(performance.now() + 2_000);
    await script(`test "$#" = 1 && test "$1" = --version || exit 1
      test -z "$OTHER$AGENT_BROWSER_CDP$AGENT_BROWSER_SESSION" || exit 2
      test "$(/bin/cat "$AGENT_BROWSER_CONFIG")" = '{}' || exit 3
      echo "$AGENT_BROWSER_SOCKET_DIR" >> probe.log
      echo 'agent-browser 0.33.1'`);
    const report = await check.check(signal);
    expect(report).toMatchObject({ cli: { state: "compatible", version: "0.33.1" }, policy: { browser: true, commands: true, handoff: false, status: false } });
    expect(JSON.stringify(report)).not.toContain(workspace);
    const dir = (await readFile(join(workspace, "probe.log"), "utf8")).trim();
    expect(dir.split("\n")).toHaveLength(1);
    expect(existsSync(dir)).toBe(false);
    expect((await checker({ command: join(workspace, "absent") }).check(signal)).cli.state).toBe("missing");
    await chmod(command, 0o600);
    expect((await checker().check(signal)).cli.state).toBe("failed");
    await chmod(command, 0o777);
    expect((await checker().check(signal)).cli.state).toBe("failed");
    expect(release).toHaveBeenCalledTimes(5);
  });
  it.each([
    ["echo 'agent-browser v0.32.0'", "old"], ["echo 'agent-browser 0.34.0'", "compatible"],
    ["echo 'agent-browser 1.0.0'", "unverified"], ["echo 'agent-browser 0.33.1-beta'", "unverified"],
    ["echo 'private 0.33.1'", "unverified"], ["echo 'agent-browser 0.33.1'; echo private", "unverified"],
    ["echo 'agent-browser 0.33.1'; exit 2", "failed"], ["printf '%05000d' 1 >&2", "failed"],
  ])("rejects unexpected output or status: %s", async (body, expected) => {
    await script(body);
    const result = await checker().check(signal);
    expect(result.cli.state).toBe(expected);
    expect(JSON.stringify(result)).not.toContain("private");
  });
  it("uses native policy including loopback and never launches after unsafe fallback or late preparation", async () => {
    await script("echo launched > marker; echo 'agent-browser 0.33.1'");
    const sandboxPolicy = failClosedSandboxPolicy({ root: workspace, tempRoot: "/tmp", network: { mode: "allowlist", allowlist: ["localhost"] } });
    const cleanup = vi.fn(async () => {});
    const fallback = checker({ sandboxPolicy, prepare: async ({ command }) => ({ ...command, cwd: command.cwd!, args: command.args!, sandboxed: false, cleanup }) });
    expect((await fallback.check(signal)).sandbox.state).toBe("unavailable");
    let open!: () => void, ready!: () => void;
    const gate = new Promise<void>(resolve => { open = resolve; });
    const started = new Promise<void>(resolve => { ready = resolve; });
    const late = checker({ sandboxPolicy, prepare: async ({ command, policy }) => {
      expect(policy).toBe(sandboxPolicy);
      ready(); await gate; return { ...command, cwd: command.cwd!, args: command.args!, sandboxed: true, cleanup };
    } });
    const controller = new AbortController();
    const result = late.check(controller.signal);
    await started;
    controller.abort();
    expect((await result).cli.state).toBe("timeout");
    expect((await late.check(signal)).cli.state).toBe("busy");
    open();
    await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(2));
    expect(cleanup).toHaveBeenCalledTimes(2);
    expect(existsSync(join(workspace, "marker"))).toBe(false);
    const native = checker({ sandboxPolicy, prepare: async ({ command }) => ({ ...command, cwd: command.cwd!, args: command.args!, sandboxed: true, cleanup }) });
    expect((await native.check(signal)).sandbox).toMatchObject({ state: "native", sharedLoopback: false });
  });
  it("does not run a replacement executable that appeared during preparation", async () => {
    await script("echo 'agent-browser 0.33.1'");
    const check = checker({ prepare: async ({ command }) => {
      await script("echo launched > marker; echo 'agent-browser 0.33.1'");
      return { ...command, cwd: command.cwd!, args: command.args!, sandboxed: false };
    } });
    expect((await check.check(signal)).cli.state).toBe("failed");
    expect(existsSync(join(workspace, "marker"))).toBe(false);
  });
  it("retains trusted cleanup authority when the turn is cancelled", async () => {
    await script('echo "$@" > close.log');
    const turn = new AbortController();
    const cli = await resolveBrowserCommand({ command, workspace }, turn.signal);
    const session = await BrowserCliSession.create("isolated", cli!);
    turn.abort();
    await session.close();
    expect(await readFile(join(workspace, "close.log"), "utf8")).toMatch(/ close\n$/u);
  });
  it("rechecks earlier PATH misses during preparation and before typed launches", async () => {
    const first = join(workspace, "first");
    await mkdir(first);
    const earlier = join(first, "browser-cli");
    await script("echo started >> calls; echo 'agent-browser 0.33.1'");
    const options = { command: "browser-cli", workspace, hostEnv: { PATH: `${first}:${workspace}` } };
    const cli = await resolveBrowserCommand(options, signal);
    expect(cli?.command).toBe(command);
    const check = checker({ ...options, prepare: async ({ command: spec }) => {
      expect(spec.command).toBe(command);
      await writeFile(earlier, "#!/bin/sh\necho shadow >> calls\n", { mode: 0o700 });
      return { ...spec, cwd: spec.cwd!, args: spec.args!, sandboxed: false };
    } });
    expect((await check.check(signal)).cli.state).toBe("failed");
    const session = await BrowserCliSession.create("shared", cli!);
    try {
      await expect(session.run([["tabs"]], { timeoutMs: 1_000 })).rejects.toThrow(/command changed/u);
    } finally { await session.close(); }
    expect(existsSync(join(workspace, "calls"))).toBe(false);
  });
  it("retains ownership past unconfirmed termination and releases only after observed absence", async () => {
    await script("echo 'agent-browser 0.33.1'");
    const cleanup = vi.fn(async () => {});
    const socketsReleased = vi.fn();
    const check = checker({ prepare: async ({ command: spec }) => ({ ...spec, cwd: spec.cwd!, args: spec.args!,
      sandboxed: false, cleanup, bindSandboxSocketLifetime: settled => { void settled.then(socketsReleased); } }) });
    // The real leader exits normally. Make its first post-exit observation
    // indeterminate and keep the number unavailable for the full escalation.
    let uncertain = false, absent = false;
    const signals: unknown[] = [];
    const nativeKill = process.kill.bind(process);
    vi.spyOn(process, "kill").mockImplementation((pid, value) => {
      if (pid >= 0) return nativeKill(pid, value);
      if (value !== 0) { signals.push(value); return true; }
      uncertain = true;
      throw Object.assign(new Error(), { code: absent ? "ESRCH" : "EPERM" });
    });
    const controller = new AbortController();
    try {
      const answer = check.check(controller.signal);
      await vi.waitFor(() => expect(uncertain).toBe(true));
      controller.abort();
      expect((await answer).cli.state).toBe("timeout");
      await new Promise(resolve => setTimeout(resolve, 2_500));
      expect((await check.check(signal)).cli.state).toBe("busy");
      expect(cleanup).not.toHaveBeenCalled();
      expect(release).not.toHaveBeenCalled();
      expect(socketsReleased).not.toHaveBeenCalled();
    } finally { absent = true; }
    await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
    expect(signals).toEqual([]);
    expect(cleanup).toHaveBeenCalledOnce();
    expect(socketsReleased).toHaveBeenCalledOnce();
  }, 8_000);
  it("bounds a wrapper that exits leaving a TERM-resistant descendant holding the output pipe", async () => {
    await script(`(trap '' TERM; /bin/sleep 15) &
      echo $! > child
      echo 'agent-browser 0.33.1'`);
    const start = Date.now();
    expect((await checker().check(signal)).cli.state).toBe("timeout");
    expect(Date.now() - start).toBeLessThan(7_500);
    const pid = Number(await readFile(join(workspace, "child"), "utf8"));
    await vi.waitFor(() => expect(release).toHaveBeenCalledOnce(), { timeout: 3_000 });
    expect(() => process.kill(pid, 0)).toThrow();
  }, 10_000);
});
