import { createFakeSandbox, testSandboxPolicy } from "../helpers/fake-sandbox.js";
import { createToolContext } from "../../tools/shared/tool-context.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

import { passthroughSandbox } from "../../agent/sandbox-seam.js";
import { bashToolRun, execToolRun } from "../../tools/index.js";
import { getPiBuiltinTools } from "../../tools/pi-tools.js";
import {
  killProcessGroup,
  startPreparedProcess,
} from "../../tools/commands/process-runner.js";

const tempDirs: any[] = [];

function tempWorkspace() {
  const dir = mkdtempSync(resolve("/tmp", "agent-runtime-process-"));
  tempDirs.push(dir);
  return dir;
}

function options(workspace: any) {
  return { ctx: { workspace, sandbox: passthroughSandbox } as unknown as import("../../tools/shared/tool-context.js").ToolContext };
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length) rmSync(tempDirs.pop(), { recursive: true, force: true });
});

it.each(["Exec", "Bash"] as const)("keeps %s failures intact and only adds host help for ambiguous macOS permissions", async (tool) => {
  const localPermissionHelp = vi.fn(() => "Check the shared privacy app.");
  const workspace = tempWorkspace();
  const run = (message: string, sandboxed: boolean, code = 13, withHelp = true, max_output_chars?: number) => {
    const nodeArgs = ["-e", `process.stderr.write(${JSON.stringify(message)});process.exit(${code});`];
    const ctx = createToolContext({ workspace, ...(withHelp ? { localPermissionHelp } : {}), sandbox: {
      ...passthroughSandbox,
      async prepareCommand({ command }) { return { ...command, command: process.execPath, args: nodeArgs, cwd: workspace, sandboxed }; },
    } });
    return tool === "Exec" ? execToolRun({ executable: process.execPath, args: nodeArgs, ...(max_output_chars === undefined ? {} : { max_output_chars }) }, { ctx }) : bashToolRun({ command: "fixture", ...(max_output_chars === undefined ? {} : { max_output_chars }) }, { ctx });
  };
  const unsandboxed = await run("Operation not permitted: file", false);
  expect(unsandboxed).toMatchObject({ error: true, outcome: { code: "nonzero_exit", exitCode: 13 } });
  expect(unsandboxed.text).toContain("Exit code 13");
  expect(unsandboxed.text).toContain("Operation not permitted: file");
  expect(unsandboxed.text).toContain("Check the shared privacy app.");
  const ambiguous = await run("EPERM", true);
  expect(ambiguous.text).toContain("Command ran sandboxed.");
  expect(ambiguous.text).toContain("If this was not a sandbox denial");
  const sandbox = await run("blocked by sandbox: Operation not permitted", true);
  expect(sandbox.outcome.code).toBe("sandbox_denied");
  expect(sandbox.text).not.toContain("shared privacy app");
  expect((await run("EPERM", false, 0)).text).not.toContain("shared privacy app");
  expect((await run("EPERM", false, 13, false)).text).not.toContain("shared privacy app");
  expect((await run("unrelated error", false)).text).not.toContain("shared privacy app");
  expect(localPermissionHelp).toHaveBeenCalledTimes(2);
  localPermissionHelp.mockReturnValue("Check the shared privacy app. " + "Fixed guidance. ".repeat(12));
  const capped = await run(`${"x".repeat(135)} Operation not permitted`, false, 13, true, 200);
  expect(capped.text).toContain("Exit code 13");
  expect(capped.text).toContain("Operation not permitted");
  expect(capped.text).toContain("Check the shared privacy app.");
  expect(capped.text).toContain("Fixed guidance.");
});

describe("Exec", () => {
  it("does not place an exhausted request budget in tool definitions", () => {
    for (const tool of getPiBuiltinTools(["Exec", "Bash"], { ctx,
      processJobsAvailability: { chainDepth: 32, maxChainDepth: 32, remainingStarts: 0, unavailableReason: "chain_depth_exhausted" },
    })) {
      expect(tool.parameters.properties).toHaveProperty("background");
      expect(tool.parameters.properties.description.description).not.toContain("chainDepth");
    }
  });

  it.each([["Exec", execToolRun, { executable: process.execPath }], ["Bash", bashToolRun, { command: "true" }]])(
    "propagates explicit %s completion optout and rejects foreground use",
    async (_name, run: (...args: any[]) => Promise<any>, params: any) => {
      const workspace = tempWorkspace();
      const start = vi.fn(async (request) => {
        await request.prepared.cleanup?.();
        return { jobId: "optout", state: "queued", startedAt: null };
      });
      const result = await run({ ...params, background: true, wake_on_completion: false }, { ...options(workspace), processJobsController: { start } as unknown as import("../../tools/commands/process-jobs.js").ProcessJobsController });
      expect(start.mock.calls[0]![0]!.wakeOnCompletion).toBe(false);
      expect(result.text).toContain("will not receive a completion turn");
      expect((await run({ ...params, wake_on_completion: false }, options(workspace))).outcome.code).toBe("process_job_invalid");
      expect((await run({ ...params, background: true }, options(workspace))).outcome.code).toBe("background_unsupported");
    },
  );
  it.each([["Exec", execToolRun, { executable: process.execPath }], ["Bash", bashToolRun, { command: "true" }]])(
    "reports %s queued position and deadline without claiming a process started",
    async (_name, run: (...args: any[]) => Promise<any>, params: any) => {
      const workspace = tempWorkspace();
      const result = await run({ ...params, background: true }, { ...options(workspace), processJobsController: {
        start: async (request: any) => {
          await request.prepared.cleanup?.();
          return { jobId: "queued-job", state: "queued", startedAt: null, queuePosition: 2,
            queueDeadlineAt: "2026-01-01T00:00:00.000Z" };
        },
      } as unknown as import("../../tools/commands/process-jobs.js").ProcessJobsController });
      expect(result.text).toContain("no child or provider has started");
      expect(JSON.parse(result.text.split("\n").at(-1))).toMatchObject({
        job_id: "queued-job", state: "queued", queue_position: 2, queue_deadline_at: "2026-01-01T00:00:00.000Z",
      });
    },
  );

  it("renders only allowlisted capacity metadata and remedies", async () => {
    const workspace = tempWorkspace();
    const result = await execToolRun({ executable: process.execPath, background: true }, {
      ...options(workspace), processJobsController: { start: async () => {
        throw Object.assign(new Error("private command description"), { code: "process_job_queue_full", occupancy: 3,
          limit: 3, limitKey: "processJobs.maxQueued", conversationOccupancy: 1, conversationLimit: 1 });
      } } as unknown as import("../../tools/commands/process-jobs.js").ProcessJobsController,
    });
    expect(result.text).toContain("3/3 (processJobs.maxQueued)");
    expect(result.text).toContain("1/1 (processJobs.maxActivePerConversation)");
    expect(result.text).not.toContain("private command description");
  });

  it("keeps definitions byte-identical with and without a controller", () => {
    const withoutController = getPiBuiltinTools(["Exec", "Bash"], { ctx });
    const baseline = Object.fromEntries(withoutController.map((tool) => [tool.name, JSON.stringify(tool.parameters)]));
    expect(JSON.parse(baseline.Exec).properties).toHaveProperty("background");
    expect(JSON.parse(baseline.Bash).properties).toHaveProperty("background");

    const withController = getPiBuiltinTools(["Exec", "Bash"], { ctx,
      processJobsController: { start: vi.fn() } as unknown as import("../../tools/commands/process-jobs.js").ProcessJobsController,
    });
    expect(withController.find((tool) => tool.name === "Exec").parameters.properties.background)
      .toEqual(expect.objectContaining({ type: "boolean" }));
    expect(withController.find((tool) => tool.name === "Bash").parameters.properties.background)
      .toEqual(expect.objectContaining({ type: "boolean" }));
    expect(withController.find((tool) => tool.name === "Exec").parameters.properties.background.description)
      .toContain("Do not daemonize");
    for (const name of ["Exec", "Bash"]) {
      expect(withController.find((tool) => tool.name === name).parameters.properties.description)
        .toEqual(expect.objectContaining({ type: "string" }));
      expect(withController.find((tool) => tool.name === name).parameters.properties.description.description)
        .toContain("Always provide this when background=true");
    }

    expect(Object.fromEntries(withController.map((tool) => [tool.name, JSON.stringify(tool.parameters)]))).toEqual(baseline);
    const disabledAgain = getPiBuiltinTools(["Exec", "Bash"], { ctx });
    expect(Object.fromEntries(disabledAgain.map((tool) => [tool.name, JSON.stringify(tool.parameters)]))).toEqual(baseline);
  });

  it("hands off the exact prepared command, returns before completion, and cleans up once", async () => {
    const workspace = tempWorkspace();
    const cleanup = vi.fn(async () => {});
    const preparedCommands: any[] = [];
    const sandbox = {
      ...passthroughSandbox,
      async prepareCommand({ command }: any) {
        const prepared = { ...command, args: command.args ?? [], sandboxed: true, sandboxSettingsPath: resolve(workspace, "settings.json"), cleanup };
        preparedCommands.push(prepared);
        return prepared;
      },
    };
    let terminal: any;
    const start = vi.fn(async (request) => {
      const handle = request.launch({ timeoutMs: 5_000, maxBufferBytes: 1024 });
      await handle.release();
      terminal = handle.completion.finally(async () => {
        await request.prepared.cleanup();
        await request.prepared.cleanup();
      });
      return { jobId: "pj_runtime", state: "running", startedAt: handle.startedAt };
    });
    const started = Date.now();
    const result = await execToolRun({
      executable: process.execPath,
      args: ["--eval", "setTimeout(() => process.stdout.write('done'), 180)"],
      description: "Running the process-job handoff test",
      background: true,
    }, { ctx: { workspace, sandbox } as unknown as import("../../tools/shared/tool-context.js").ToolContext, processJobsController: { start } as unknown as import("../../tools/commands/process-jobs.js").ProcessJobsController });

    expect(Date.now() - started).toBeLessThan(150);
    expect(result).toMatchObject({
      error: false,
      outcome: { status: "ok", code: "background_started", background: true, job_id: "pj_runtime" },
    });
    // The result leads with guidance so a started job is not mistaken for one
    // the model should poll; the machine-readable payload follows it.
    const [guidance, startPayload] = result.text.split("\n");
    expect(guidance).toContain("Do not poll");
    expect(JSON.parse(startPayload)).toMatchObject({ job_id: "pj_runtime", state: "running" });
    expect(start).toHaveBeenCalledTimes(1);
    expect(start.mock.calls[0]![0]!.prepared.command).toBe(preparedCommands[0].command);
    expect(start.mock.calls[0]![0]!.prepared.sandboxSettingsPath).toBe(resolve(workspace, "settings.json"));
    expect(start.mock.calls[0]![0]!.summary).toBe("Exec command (2 arguments; values redacted)");
    expect(start.mock.calls[0]![0]!.summary).not.toContain(process.execPath);
    expect(start.mock.calls[0]![0]!.description).toBe("Running the process-job handoff test");
    expect(cleanup).not.toHaveBeenCalled();
    await terminal;
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it("hands off and launches an unsandboxed background command with no sandbox settings path", async () => {
    const workspace = tempWorkspace();
    let completion: any;
    const start = vi.fn(async (request) => {
      expect(request.prepared.sandboxed).toBe(false);
      expect(request.prepared.sandboxSettingsPath).toBeUndefined();
      const handle = request.launch({ timeoutMs: 5_000, maxBufferBytes: 1024 });
      await handle.release();
      completion = handle.completion;
      return { jobId: "pj_unsandboxed", state: "running", startedAt: handle.startedAt };
    });

    const result = await execToolRun({
      executable: process.execPath,
      args: ["--eval", "process.stdout.write('unsandboxed handoff')"],
      background: true,
    }, {
      ctx: { workspace, sandbox: passthroughSandbox } as unknown as import("../../tools/shared/tool-context.js").ToolContext,
      processJobsController: { start } as unknown as import("../../tools/commands/process-jobs.js").ProcessJobsController,
    });

    expect(result).toMatchObject({
      error: false,
      outcome: { code: "background_started", job_id: "pj_unsandboxed" },
    });
    await expect(completion).resolves.toMatchObject({
      code: 0,
      stdout: "unsandboxed handoff",
    });
    expect(start).toHaveBeenCalledOnce();
  });

  it("cleans an unlaunched prepared command once when the controller returns an invalid result", async () => {
    const workspace = tempWorkspace();
    const cleanup = vi.fn(async () => {});
    const sandbox = {
      ...passthroughSandbox,
      async prepareCommand({ command }: any) {
        return { ...command, args: command.args ?? [], cleanup };
      },
    };

    const result = await execToolRun({
      executable: process.execPath,
      args: ["--eval", "process.stdout.write('must-not-run')"],
      background: true,
    }, {
      ctx: { workspace, sandbox } as unknown as import("../../tools/shared/tool-context.js").ToolContext,
      processJobsController: { start: vi.fn(async () => ({ invalid: true })) } as unknown as import("../../tools/commands/process-jobs.js").ProcessJobsController,
    });

    expect(result).toMatchObject({
      error: true,
      outcome: { code: "process_job_controller_invalid" },
    });
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it("makes cleanup failure authoritative for an invalid unlaunched controller result", async () => {
    const workspace = tempWorkspace();
    const privateText = `private-invalid-cleanup at ${resolve(workspace, "sandbox", "settings.json")}`;
    const cleanup = vi.fn(async () => { throw new Error(privateText); });
    const sandbox = {
      ...passthroughSandbox,
      async prepareCommand({ command }: any) {
        return { ...command, args: command.args ?? [], cleanup };
      },
    };

    const result = await execToolRun({
      executable: process.execPath,
      args: ["--eval", "process.stdout.write('must-not-run')"],
      background: true,
    }, {
      ctx: { workspace, sandbox } as unknown as import("../../tools/shared/tool-context.js").ToolContext,
      processJobsController: { start: vi.fn(async () => ({ invalid: true })) } as unknown as import("../../tools/commands/process-jobs.js").ProcessJobsController,
    });

    expect(result).toMatchObject({
      error: true,
      text: "Error: Process-job cleanup could not be confirmed.",
      outcome: { code: "process_job_cleanup_incomplete" },
    });
    expect(JSON.stringify(result)).not.toContain("private-invalid-cleanup");
    expect(JSON.stringify(result)).not.toContain(workspace);
    expect(cleanup).toHaveBeenCalledOnce();
  });

  it("returns only a stable public code and generic message when background admission fails", async () => {
    const workspace = tempWorkspace();
    const cleanup = vi.fn(async () => {});
    const privateText = `arbitrary-admission-secret at ${resolve(workspace, "private", "state.json")}`;
    const failure = Object.assign(new Error(privateText), { code: "process_job_store_error" });
    const sandbox = {
      ...passthroughSandbox,
      async prepareCommand({ command }: any) {
        return { ...command, args: command.args ?? [], cleanup };
      },
    };

    const result = await execToolRun({
      executable: process.execPath,
      args: ["--eval", "process.stdout.write('must-not-run')"],
      background: true,
    }, {
      ctx: { workspace, sandbox } as unknown as import("../../tools/shared/tool-context.js").ToolContext,
      processJobsController: { start: vi.fn(async () => { throw failure; }) } as unknown as import("../../tools/commands/process-jobs.js").ProcessJobsController,
    });

    expect(result).toMatchObject({
      error: true,
      text: "Error: Process-job storage failed.",
      outcome: { code: "process_job_store_error" },
    });
    expect(JSON.stringify(result)).not.toContain("arbitrary-admission-secret");
    expect(JSON.stringify(result)).not.toContain(workspace);
  });

  it.each([
    ["throwing code accessor", Object.defineProperty(new Error("private-accessor-secret"), "code", {
      get() { throw new Error("private-getter-secret"); },
    })],
    ["hostile proxy", new Proxy(Object.assign(new Error("private-proxy-secret"), {
      code: "process_job_store_error",
    }), {})],
  ])("contains %s failures at the stable controller boundary", async (_label, failure) => {
    const workspace = tempWorkspace();
    const cleanup = vi.fn(async () => {});
    const sandbox = {
      ...passthroughSandbox,
      async prepareCommand({ command }: any) {
        return { ...command, args: command.args ?? [], cleanup };
      },
    };

    const result = await execToolRun({
      executable: process.execPath,
      args: ["--eval", "process.stdout.write('must-not-run')"],
      background: true,
    }, {
      ctx: { workspace, sandbox } as unknown as import("../../tools/shared/tool-context.js").ToolContext,
      processJobsController: { start: vi.fn(async () => { throw failure; }) } as unknown as import("../../tools/commands/process-jobs.js").ProcessJobsController,
    });

    expect(result).toMatchObject({
      error: true,
      text: "Error: The process-job controller is unavailable.",
      outcome: { code: "process_job_controller_unavailable" },
    });
    expect(JSON.stringify(result)).not.toContain("private-");
  });

  it("does not clean underneath a launched handle when the controller result is invalid", async () => {
    const workspace = tempWorkspace();
    const cleanup = vi.fn(async () => {});
    let handle: any;
    let ownedPrepared: any;
    const sandbox = {
      ...passthroughSandbox,
      async prepareCommand({ command }: any) {
        return { ...command, args: command.args ?? [], cleanup };
      },
    };
    const controller = {
      async start(request: any) {
        ownedPrepared = request.prepared;
        handle = request.launch({ timeoutMs: 5_000 });
        return { invalid: true };
      },
    };

    const result = await execToolRun({
      executable: process.execPath,
      args: ["--eval", "process.stdout.write('owned')"],
      background: true,
    }, { ctx: { workspace, sandbox } as unknown as import("../../tools/shared/tool-context.js").ToolContext, processJobsController: controller as unknown as import("../../tools/commands/process-jobs.js").ProcessJobsController });

    expect(result).toMatchObject({
      error: true,
      outcome: { code: "process_job_controller_invalid" },
    });
    expect(cleanup).not.toHaveBeenCalled();
    await handle.release();
    await handle.completion;
    await ownedPrepared.cleanup();
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it("does not spawn the target until the host releases its durable ownership gate", async () => {
    const workspace = tempWorkspace();
    const marker = resolve(workspace, "target-started");
    let terminal: any;
    const controller = {
      async start(request: any) {
        const handle = request.launch({ timeoutMs: 5_000 });
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
        expect(existsSync(marker)).toBe(false);
        await handle.release();
        terminal = handle.completion;
        return { jobId: "pj_gate", state: "running", startedAt: handle.startedAt };
      },
    };

    await execToolRun({
      executable: process.execPath,
      args: ["--eval", "require('node:fs').writeFileSync(process.argv[1], 'started')", marker],
      background: true,
    }, { ...options(workspace), processJobsController: controller as unknown as import("../../tools/commands/process-jobs.js").ProcessJobsController });
    await terminal;
    expect(existsSync(marker)).toBe(true);
  });

  it("binds the exact process environment at handoff rather than delayed launch", async () => {
    const workspace = tempWorkspace();
    const key = "MONO_AGENT_BACKGROUND_ENV_SNAPSHOT";
    const previous = process.env[key];
    process.env[key] = "value-at-handoff";
    let terminal: any;
    const controller = {
      async start(request: any) {
        process.env[key] = "changed-before-launch";
        const handle = request.launch({ timeoutMs: 5_000 });
        await handle.release();
        terminal = handle.completion;
        return { jobId: "pj_environment", state: "running", startedAt: handle.startedAt };
      },
    };
    try {
      await execToolRun({
        executable: process.execPath,
        args: ["--eval", `process.stdout.write(process.env.${key} ?? 'missing')`],
        background: true,
      }, { ...options(workspace), processJobsController: controller as unknown as import("../../tools/commands/process-jobs.js").ProcessJobsController });
      await expect(terminal).resolves.toMatchObject({ stdout: "value-at-handoff" });
    } finally {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
  });

  it("hands released input to a gated target through its stdin pipe, never argv", async () => {
    if (process.platform === "win32") return;
    const target = "let text = ''; process.stdin.on('data', (c) => { text += c; }); process.stdin.on('end', () => process.stdout.write(JSON.stringify({ text, argv: process.argv.slice(1) })));";
    const handle = startPreparedProcess({ command: process.execPath, args: ["--eval", target] },
      { waitForProcessGroup: true, timeoutMs: 10_000, input: "{\"event\":\"user\"}\n", exactEnvironment: true });
    await handle.release();
    const outcome = await handle.completion;
    expect(outcome).toMatchObject({ code: 0, groupExitConfirmed: true });
    expect(JSON.parse(outcome.stdout)).toEqual({ text: "{\"event\":\"user\"}\n", argv: [] });
  });

  it.each([true, false])("holds deferred input until the caller proves the target, gated=%s, and never sends it after a stop", async (gated) => {
    if (process.platform === "win32") return;
    // The target announces itself before reading, then echoes what it received.
    const target = "process.stdout.write('ready\\n'); let text = ''; process.stdin.on('data', (c) => { text += c; }); process.stdin.on('end', () => process.stdout.write(JSON.stringify({ text })));";
    let handle: ReturnType<typeof startPreparedProcess>;
    let output = "";
    const announced = new Promise<void>((resolveAnnounced) => {
      handle = startPreparedProcess({ command: process.execPath, args: ["--eval", target] }, {
        waitForProcessGroup: gated, timeoutMs: 10_000, deferredInput: true, exactEnvironment: true, outputMode: "stream",
        onStdout: (chunk) => { output += chunk.toString(); if (output.startsWith("ready")) resolveAnnounced(); },
      });
    });
    await handle!.release();
    await announced;
    expect(handle!.finishInput?.("{\"event\":\"user\"}\n")).toBe(true);
    expect(handle!.finishInput?.("again")).toBe(false);
    expect(await handle!.completion).toMatchObject({ code: 0 });
    expect(output).toBe("ready\n{\"text\":\"{\\\"event\\\":\\\"user\\\"}\\n\"}");

    const stopped = new AbortController();
    const held = startPreparedProcess({ command: process.execPath, args: ["--eval", target] },
      { waitForProcessGroup: gated, timeoutMs: 10_000, deferredInput: true, exactEnvironment: true, signal: stopped.signal });
    await held.release();
    stopped.abort();
    expect(held.finishInput?.("{\"event\":\"user\"}\n")).toBe(false);
    expect((await held.completion).stdout).not.toContain("event");
    expect(() => startPreparedProcess({ command: process.execPath }, { deferredInput: true, input: "x" })).toThrow(/Deferred input/u);
  });

  it("flushes bounded duplex frames after gated release and refuses further writes on EOF or cancellation", async () => {
    if (process.platform === "win32") return;
    for (const stop of [false, true]) {
      const handle = startPreparedProcess({ command: process.execPath, args: ["--eval", "process.stdin.pipe(process.stdout)"] },
        { timeoutMs: 10_000, waitForProcessGroup: true, deferredInput: true });
      await expect(handle.writeInput!("early")).rejects.toThrow();
      await handle.release();
      await expect(handle.writeInput!("x".repeat(2 * 1024 * 1024 + 1))).rejects.toThrow();
      await handle.writeInput!("first\n");
      await handle.writeInput!("second\n");
      if (stop) handle.cancel();
      else expect(handle.finishInput?.()).toBe(true);
      await expect(handle.writeInput!("late")).rejects.toThrow();
      const result = await handle.completion;
      expect(result.groupExitConfirmed).toBe(true);
      if (!stop) expect(result.stdout).toBe("first\nsecond\n");
      await expect(handle.writeInput!("settled")).rejects.toThrow();
    }
  });

  // Observe only the synchronous spawn so resets hit real ChildProcess pipes,
  // without relying on the kernel racing the gate's first read against SIGTERM.
  function observedGate(signal?: AbortSignal, resetTarget = false) {
    const starts = channel("tracing:child_process.spawn:start");
    let child!: ChildProcess;
    const capture = (event: unknown) => {
      const { process, options } = event as { process: ChildProcess; options: { args: string[] } };
      child = process;
      if (resetTarget) {
        // Prepend a one-process injector to the gate, not to the target.
        options.args[options.args.length - 1] = `
          "use strict";
          require("node:diagnostics_channel").channel("child_process").subscribe(({ process: target }) => {
            target.once("spawn", () => target.stderr.emit("error", new Error("read ECONNRESET")));
          });
        ` + options.args.at(-1);
      }
    };
    starts.subscribe(capture);
    try {
      const handle = startPreparedProcess({ command: process.execPath, args: ["--eval", "process.stdin.pipe(process.stdout)"] },
        { waitForProcessGroup: true, deferredInput: true, timeoutMs: 10_000, ...(signal ? { signal } : {}) });
      return { handle, child };
    } finally { starts.unsubscribe(capture); }
  }

  it.each([
    [3, "before release"], [3, "pending"], [3, "flushed"], [3, "stopped"],
    [0, "flushed"], [1, "flushed"], [2, "flushed"], [4, "flushed"],
  ] as const)("contains gated pipe resets on fd %i (%s) and still proves group exit", async (fd, phase) => {
    if (process.platform === "win32") return;
    const stop = new AbortController();
    const { handle, child } = observedGate(stop.signal);
    try {
      expect(child.pid).toBe(handle.pid);
      if (phase === "flushed" || phase === "stopped") await handle.release();
      if (phase === "stopped") stop.abort();
      const pending = phase === "pending" ? handle.release() : undefined;
      const reset = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET", syscall: "read" });
      expect(() => child.stdio[fd]!.emit("error", reset)).not.toThrow();
      if (pending) await expect(pending).rejects.toThrow();
      await expect(handle.release()).rejects.toThrow();
      await expect(handle.writeInput!("late")).rejects.toThrow();
      expect(handle.finishInput?.("late")).toBe(false);
      const outcome = await within(handle.completion, 4_000);
      expect(outcome).toMatchObject({ groupExitConfirmed: true, aborted: phase === "stopped", timedOut: false });
      if (phase !== "stopped") expect(outcome.spawnError).toBeInstanceOf(Error);
    } finally { handle.cancel(); await handle.completion; }
  });

  it("fences gated EOF before release and rejects a stop during the pending flush", async () => {
    if (process.platform === "win32") return;
    const { handle } = observedGate();
    try {
      expect(handle.finishInput?.("early")).toBe(false);
      const releasing = handle.release();
      handle.cancel();
      await expect(releasing).rejects.toThrow();
      await expect(handle.writeInput!("late")).rejects.toThrow();
      expect(handle.finishInput?.("late")).toBe(false);
      expect(await within(handle.completion, 4_000)).toMatchObject({ groupExitConfirmed: true, stdout: "" });
    } finally { handle.cancel(); await handle.completion; }
  });

  it("rejects a failed gated end callback even without an accompanying error event", async () => {
    if (process.platform === "win32") return;
    const { handle, child } = observedGate();
    try {
      const gate = child.stdio[3] as import("node:stream").Writable;
      vi.spyOn(gate, "end").mockImplementationOnce((...args) => {
        (args.at(-1) as (error: Error) => void)(new Error("write EPIPE"));
        return gate;
      });
      await expect(handle.release()).rejects.toThrow();
      await expect(handle.writeInput!("late")).rejects.toThrow();
      expect(handle.finishInput?.("late")).toBe(false);
      expect((await within(handle.completion, 4_000)).spawnError).toBeInstanceOf(Error);
    } finally { handle.cancel(); await handle.completion; }
  });

  it("never substitutes the gate's clean exit for missing gated target status", async () => {
    if (process.platform === "win32") return;
    const { handle, child } = observedGate();
    try {
      await handle.release();
      expect(handle.finishInput?.("finished")).toBe(true);
      child.stdio[4]!.emit("end");
      const outcome = await within(handle.completion, 4_000);
      expect(outcome).toMatchObject({ stdout: "finished", groupExitConfirmed: true, code: null, spawnError: expect.any(Error) });
    } finally { handle.cancel(); await handle.completion; }
  });

  it("drains a gated target after a source pipe reset but does not certify success", async () => {
    if (process.platform === "win32") return;
    const { handle } = observedGate(undefined, true);
    try {
      await handle.release();
      expect(handle.finishInput?.("target finished")).toBe(true);
      const outcome = await within(handle.completion, 4_000);
      expect(outcome).toMatchObject({ stdout: "target finished", stderr: "", code: null, groupExitConfirmed: true, spawnError: expect.any(Error) });
    } finally { handle.cancel(); await handle.completion; }
  });

  it("keeps the attestable group leader alive when its owning host pipe disappears", async () => {
    if (process.platform === "win32") return;
    const runnerUrl = new URL("../../../dist/tools/commands/process-runner.js", import.meta.url).href;
    const parentSource = [
      `import { startPreparedProcess } from ${JSON.stringify(runnerUrl)};`,
      "const target = \"setTimeout(() => process.stdout.write('x'.repeat(65536)), 200); setTimeout(() => {}, 5000)\";",
      "const handle = startPreparedProcess({ command: process.execPath, args: ['--eval', target] }, { waitForProcessGroup: true, timeoutMs: 10000 });",
      "await handle.release();",
      "process.stdout.write(String(handle.pid) + '\\n');",
      "setTimeout(() => process.exit(0), 50);",
    ].join("\n");
    const parent = spawn(process.execPath, ["--input-type=module", "--eval", parentSource], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let parentOutput = "";
    let parentError = "";
    parent.stdout.on("data", (chunk) => { parentOutput += chunk.toString("utf8"); });
    parent.stderr.on("data", (chunk) => { parentError += chunk.toString("utf8"); });
    await new Promise<void>((resolvePromise, reject) => {
      parent.once("error", reject);
      parent.once("close", (code) => code === 0
        ? resolvePromise()
        : reject(new Error(`owner fixture exited ${String(code)}: ${parentError}`)));
    });
    const pgid = Number(parentOutput.trim());
    expect(Number.isSafeInteger(pgid) && pgid > 0).toBe(true);
    try {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 500));
      expect(() => process.kill(pgid, 0)).not.toThrow();
    } finally {
      try { process.kill(-pgid, "SIGKILL"); } catch { /* already gone */ }
    }
  });

  it("waits for an inherited-group descendant after the target leader exits", async () => {
    if (process.platform === "win32") return;
    const workspace = tempWorkspace();
    const marker = resolve(workspace, "descendant-finished");
    let terminal: any;
    const controller = {
      async start(request: any) {
        const handle = request.launch({ timeoutMs: 5_000 });
        await handle.release();
        terminal = handle.completion;
        return { jobId: "pj_descendant", state: "running", startedAt: handle.startedAt };
      },
    };
    const target = [
      "const { spawn } = require('node:child_process');",
      "const child = spawn(process.execPath, ['--eval', `setTimeout(() => require('node:fs').writeFileSync(process.argv[1], 'done'), 350)`, process.argv[1]], { stdio: 'ignore' });",
      "child.unref();",
    ].join("\n");

    await execToolRun({
      executable: process.execPath,
      args: ["--eval", target, marker],
      background: true,
    }, { ...options(workspace), processJobsController: controller as unknown as import("../../tools/commands/process-jobs.js").ProcessJobsController });

    expect(existsSync(marker)).toBe(false);
    await terminal;
    expect(existsSync(marker)).toBe(true);
  });

  it("bounds deadline termination through SIGKILL for a long inherited-group descendant", async () => {
    if (process.platform === "win32") return;
    const workspace = tempWorkspace();
    const childPidPath = resolve(workspace, "deadline-child.pid");
    const descendant = "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)";
    const target = [
      "const { spawn } = require('node:child_process');",
      `const child = spawn(process.execPath, ['--eval', ${JSON.stringify(descendant)}], { stdio: 'ignore' });`,
      "require('node:fs').writeFileSync(process.argv[1], String(child.pid));",
      "child.unref();",
    ].join("\n");
    const handle = startPreparedProcess({
      command: process.execPath,
      args: ["--eval", target, childPidPath],
    }, { waitForProcessGroup: true, timeoutMs: 400 });
    try {
      await handle.release();
      const childPid = await waitForPid(childPidPath);
      const outcome = await within(handle.completion, 3_500);
      expect(outcome).toMatchObject({ timedOut: true, groupExitConfirmed: true });
      await waitForProcessExit(childPid);
    } finally {
      try { if (handle.pgid !== null) process.kill(-handle.pgid, "SIGKILL"); } catch { /* already gone */ }
    }
  });

  it("keeps live-leader cancellation authoritative across an over-limit event-loop stall and permits cleanup", async () => {
    if (process.platform === "win32") return;
    const workspace = tempWorkspace();
    const treePath = resolve(workspace, "stalled-cancel-tree.json");
    const settingsPath = resolve(workspace, "settings.json");
    writeFileSync(settingsPath, "{}\n");
    const cleanup = vi.fn(async () => rmSync(settingsPath, { force: true }));
    const nativeKill = process.kill.bind(process);
    const probes: any[] = [];
    let handle: any;
    let terminal: any;
    let tree: any;
    const kill = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (handle?.pgid !== null && handle?.pgid !== undefined
        && pid === -handle.pgid && signal === 0) probes.push(pid);
      return nativeKill(pid, signal);
    });
    const controller = {
      async start(request: any) {
        handle = request.launch({ timeoutMs: 10_000 });
        terminal = (async () => {
          await handle.release();
          tree = await waitForProcessTree(treePath);
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 350);
          // The known group leader stayed live throughout the stall, so long
          // jobs need no 25 ms presence polling and cancellation remains safe.
          expect(probes).toHaveLength(0);
          handle.cancel();
          const outcome = await handle.completion;
          if (outcome.groupExitConfirmed) await request.prepared.cleanup();
          return outcome;
        })();
        return { jobId: "pj_stalled_cancel", state: "running", startedAt: handle.startedAt };
      },
    };
    const sandbox = {
      ...passthroughSandbox,
      async prepareCommand({ command }: any) {
        return { ...command, args: command.args ?? [], sandboxSettingsPath: settingsPath, cleanup };
      },
    };
    try {
      await execToolRun({
        executable: process.execPath,
        args: ["--eval", inheritedProcessTreeSource(), treePath],
        background: true,
      }, { ctx: { workspace, sandbox } as unknown as import("../../tools/shared/tool-context.js").ToolContext, processJobsController: controller as unknown as import("../../tools/commands/process-jobs.js").ProcessJobsController });
      const outcome = await within(terminal, 4_000);
      expect(outcome).toMatchObject({ aborted: false, timedOut: false, groupExitConfirmed: true });
      await Promise.all([handle.pid, tree.target, tree.descendant].map(async (pid) => await waitForProcessExit(pid)));
      expect(cleanup).toHaveBeenCalledOnce();
      expect(existsSync(settingsPath)).toBe(false);
    } finally {
      kill.mockRestore();
      try { if (handle?.pgid !== null && handle?.pgid !== undefined) nativeKill(-handle.pgid, "SIGKILL"); } catch { /* already gone */ }
    }
  });

  it("keeps live-leader timeout authoritative across an over-limit event-loop stall and permits cleanup", async () => {
    if (process.platform === "win32") return;
    const workspace = tempWorkspace();
    const treePath = resolve(workspace, "stalled-timeout-tree.json");
    const settingsPath = resolve(workspace, "settings.json");
    writeFileSync(settingsPath, "{}\n");
    const cleanup = vi.fn(async () => rmSync(settingsPath, { force: true }));
    let handle: any;
    let terminal: any;
    let tree: any;
    const controller = {
      async start(request: any) {
        const timeoutMs = 1_000;
        handle = request.launch({ timeoutMs });
        terminal = (async () => {
          await handle.release();
          tree = await waitForProcessTree(treePath);
          const pastDeadlineMs = Math.max(
            350,
            Date.parse(handle.startedAt) + timeoutMs - Date.now() + 300,
          );
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, pastDeadlineMs);
          const outcome = await handle.completion;
          if (outcome.groupExitConfirmed) await request.prepared.cleanup();
          return outcome;
        })();
        return { jobId: "pj_stalled_timeout", state: "running", startedAt: handle.startedAt };
      },
    };
    const sandbox = {
      ...passthroughSandbox,
      async prepareCommand({ command }: any) {
        return { ...command, args: command.args ?? [], sandboxSettingsPath: settingsPath, cleanup };
      },
    };
    try {
      await execToolRun({
        executable: process.execPath,
        args: ["--eval", inheritedProcessTreeSource(), treePath],
        background: true,
      }, { ctx: { workspace, sandbox } as unknown as import("../../tools/shared/tool-context.js").ToolContext, processJobsController: controller as unknown as import("../../tools/commands/process-jobs.js").ProcessJobsController });
      const outcome = await within(terminal, 4_000);
      expect(outcome).toMatchObject({ timedOut: true, groupExitConfirmed: true });
      await Promise.all([handle.pid, tree.target, tree.descendant].map(async (pid) => await waitForProcessExit(pid)));
      expect(cleanup).toHaveBeenCalledOnce();
      expect(existsSync(settingsPath)).toBe(false);
    } finally {
      try { if (handle?.pgid !== null && handle?.pgid !== undefined) process.kill(-handle.pgid, "SIGKILL"); } catch { /* already gone */ }
    }
  });

  it("re-attests and cancels an owned descendant group after the gate leader exits", async () => {
    if (process.platform === "win32") return;
    const workspace = tempWorkspace();
    const childPidPath = resolve(workspace, "leader-exit-child.pid");
    const descendant = "setInterval(() => {}, 1000)";
    const target = [
      "const { spawn } = require('node:child_process');",
      `const child = spawn(process.execPath, ['--eval', ${JSON.stringify(descendant)}], { stdio: 'ignore' });`,
      "require('node:fs').writeFileSync(process.argv[1], String(child.pid));",
      "child.unref();",
    ].join("\n");
    const handle = startPreparedProcess({
      command: process.execPath,
      args: ["--eval", target, childPidPath],
    }, { waitForProcessGroup: true, timeoutMs: 10_000 });
    try {
      await handle.release();
      const childPid = await waitForPid(childPidPath);
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 150));
      try { if (handle.pid !== null) process.kill(handle.pid, "SIGKILL"); } catch { /* leader already exited */ }
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
      handle.cancel();
      const outcome = await within(handle.completion, 3_000);
      expect(outcome.groupExitConfirmed).toBe(true);
      await waitForProcessExit(childPid);
    } finally {
      try { if (handle.pgid !== null) process.kill(-handle.pgid, "SIGKILL"); } catch { /* already gone */ }
    }
  });

  it("permanently revokes group authority after a post-exit over-limit observation gap", async () => {
    if (process.platform === "win32") return;
    const workspace = tempWorkspace();
    const targetPidPath = resolve(workspace, "observation-gap-target.pid");
    const target = [
      "require('node:fs').writeFileSync(process.argv[1], String(process.pid));",
      "setInterval(() => {}, 1000);",
    ].join("\n");
    const handle = startPreparedProcess({
      command: process.execPath,
      args: ["--eval", target, targetPidPath],
    }, { waitForProcessGroup: true, timeoutMs: 10_000 });
    const nativeKill = process.kill.bind(process);
    let leaderKilled = false;
    let postExitProbeObserved = false;
    const groupSignals: any[] = [];
    const kill = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (leaderKilled && pid === -(handle.pgid ?? 0) && signal === 0) postExitProbeObserved = true;
      if (pid === -(handle.pgid ?? 0) && signal !== 0) groupSignals.push(signal);
      return nativeKill(pid, signal);
    });
    try {
      await handle.release();
      const targetPid = await waitForPid(targetPidPath);
      leaderKilled = true;
      if (handle.pid !== null) nativeKill(handle.pid, "SIGKILL");
      await vi.waitFor(() => expect(postExitProbeObserved).toBe(true));
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 350);

      handle.cancel();
      const outcome = await within(handle.completion, 3_500);
      expect(outcome).toMatchObject({ groupExitConfirmed: false });
      expect(outcome.spawnError?.message).toMatch(/identity could not be re-attested/u);
      expect(groupSignals).toEqual([]);
      expect(() => process.kill(targetPid, 0)).not.toThrow();
    } finally {
      kill.mockRestore();
      try { if (handle.pgid !== null) nativeKill(-handle.pgid, "SIGKILL"); } catch { /* already gone */ }
    }
  });

  it("never signals a numerically reused group after post-exit absence", async () => {
    if (process.platform === "win32") return;
    const workspace = tempWorkspace();
    const targetPidPath = resolve(workspace, "reused-group-target.pid");
    const target = [
      "require('node:fs').writeFileSync(process.argv[1], String(process.pid));",
      "setInterval(() => {}, 1000);",
    ].join("\n");
    const handle = startPreparedProcess({
      command: process.execPath,
      args: ["--eval", target, targetPidPath],
    }, { waitForProcessGroup: true, timeoutMs: 10_000 });
    const nativeKill = process.kill.bind(process);
    let reportPostExitAbsence = false;
    let absenceObserved = false;
    const groupSignals: any[] = [];
    const kill = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (reportPostExitAbsence && pid === -(handle.pgid ?? 0) && signal === 0) {
        reportPostExitAbsence = false;
        absenceObserved = true;
        queueMicrotask(() => handle.cancel());
        throw Object.assign(new Error("group absent"), { code: "ESRCH" });
      }
      if (pid === -(handle.pgid ?? 0) && signal !== 0) groupSignals.push(signal);
      return nativeKill(pid, signal);
    });
    try {
      await handle.release();
      const targetPid = await waitForPid(targetPidPath);
      reportPostExitAbsence = true;
      if (handle.pid !== null) nativeKill(handle.pid, "SIGKILL");
      await vi.waitFor(() => expect(absenceObserved).toBe(true));
      const outcome = await within(handle.completion, 3_000);
      // The still-live fixture stands in for a different group that reused the
      // number after the first proven absence. It must never receive a signal.
      expect(outcome.groupExitConfirmed).toBe(true);
      expect(groupSignals).toEqual([]);
      expect(() => nativeKill(targetPid, 0)).not.toThrow();
    } finally {
      kill.mockRestore();
      try { if (handle.pgid !== null) nativeKill(-handle.pgid, "SIGKILL"); } catch { /* already gone */ }
    }
  });

  it("does not restore group authority after a post-exit indeterminate observation", async () => {
    if (process.platform === "win32") return;
    const workspace = tempWorkspace();
    const targetPidPath = resolve(workspace, "indeterminate-observation-target.pid");
    const target = [
      "require('node:fs').writeFileSync(process.argv[1], String(process.pid));",
      "setInterval(() => {}, 1000);",
    ].join("\n");
    const handle = startPreparedProcess({
      command: process.execPath,
      args: ["--eval", target, targetPidPath],
    }, { waitForProcessGroup: true, timeoutMs: 10_000 });
    const nativeKill = process.kill.bind(process);
    let injectIndeterminateProbe = false;
    const groupSignals: any[] = [];
    const kill = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (injectIndeterminateProbe && pid === -(handle.pgid ?? 0) && signal === 0) {
        injectIndeterminateProbe = false;
        throw Object.assign(new Error("probe indeterminate"), { code: "EPERM" });
      }
      if (pid === -(handle.pgid ?? 0) && signal !== 0) groupSignals.push(signal);
      return nativeKill(pid, signal);
    });
    try {
      await handle.release();
      const targetPid = await waitForPid(targetPidPath);
      injectIndeterminateProbe = true;
      try { if (handle.pid !== null) nativeKill(handle.pid, "SIGKILL"); } catch { /* leader already exited */ }
      await vi.waitFor(() => expect(injectIndeterminateProbe).toBe(false));
      // Later successful presence probes must not refresh the revoked proof.
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 75));

      handle.cancel();
      const outcome = await within(handle.completion, 3_500);
      expect(outcome).toMatchObject({ groupExitConfirmed: false });
      expect(groupSignals).toEqual([]);
      expect(() => nativeKill(targetPid, 0)).not.toThrow();
    } finally {
      kill.mockRestore();
      try { if (handle.pgid !== null) nativeKill(-handle.pgid, "SIGKILL"); } catch { /* already gone */ }
    }
  });

  it("settles a shutdown abort only after its long inherited group exits", async () => {
    if (process.platform === "win32") return;
    const workspace = tempWorkspace();
    const childPidPath = resolve(workspace, "shutdown-child.pid");
    const target = [
      "const { spawn } = require('node:child_process');",
      "const child = spawn(process.execPath, ['--eval', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
      "require('node:fs').writeFileSync(process.argv[1], String(child.pid));",
      "child.unref();",
    ].join("\n");
    const shutdown = new AbortController();
    const handle = startPreparedProcess({
      command: process.execPath,
      args: ["--eval", target, childPidPath],
    }, { waitForProcessGroup: true, timeoutMs: 10_000, signal: shutdown.signal });
    try {
      await handle.release();
      const childPid = await waitForPid(childPidPath);
      shutdown.abort(new Error("runtime shutdown"));
      const outcome = await within(handle.completion, 3_000);
      expect(outcome).toMatchObject({ aborted: true, groupExitConfirmed: true });
      await waitForProcessExit(childPid);
    } finally {
      try { if (handle.pgid !== null) process.kill(-handle.pgid, "SIGKILL"); } catch { /* already gone */ }
    }
  });

  it("never falls back from an absent POSIX group to a potentially reused leader PID", () => {
    if (process.platform === "win32") return;
    const kill = vi.spyOn(process, "kill").mockImplementation((pid) => {
      if (pid < 0) throw Object.assign(new Error("gone"), { code: "ESRCH" });
      return true;
    });

    killProcessGroup({ pid: 4321 } as import("node:child_process").ChildProcess, "SIGTERM");

    expect(kill).toHaveBeenCalledOnce();
    expect(kill).toHaveBeenCalledWith(-4321, "SIGTERM");
  });

  it("restores the explicit single-PID fallback for a live Node REPL child", () => {
    if (process.platform === "win32") return;
    const kill = vi.spyOn(process, "kill").mockImplementation((pid) => {
      if (pid < 0) throw Object.assign(new Error("group unavailable"), { code: "ESRCH" });
      return true;
    });

    killProcessGroup(
      { pid: 4321, exitCode: null, signalCode: null } as import("node:child_process").ChildProcess,
      "SIGTERM",
      { fallbackToChildPid: true },
    );

    expect(kill.mock.calls).toEqual([
      [-4321, "SIGTERM"],
      [4321, "SIGTERM"],
    ]);
  });

  it.each([
    ["exit code", { pid: 4321, exitCode: 0, signalCode: null }],
    ["signal code", { pid: 4321, exitCode: null, signalCode: "SIGTERM" }],
  ])("never falls back to a reaped Node REPL child PID with a recorded %s", (_label, child) => {
    if (process.platform === "win32") return;
    const kill = vi.spyOn(process, "kill").mockImplementation((pid) => {
      if (pid < 0) throw Object.assign(new Error("group unavailable"), { code: "ESRCH" });
      return true;
    });

    killProcessGroup(child as import("node:child_process").ChildProcess, "SIGKILL", { fallbackToChildPid: true });

    expect(kill.mock.calls).toEqual([[-4321, "SIGKILL"]]);
  });

  it("preserves foreground behavior with an injected controller and narrows explicit background limits", async () => {
    const workspace = tempWorkspace();
    const controller = { start: vi.fn(async (request) => ({ jobId: "pj_limits", state: "queued", startedAt: null })) };
    const foreground = await execToolRun({ executable: process.execPath, args: ["--eval", "process.stdout.write('same')"] }, options(workspace));
    const injectedForeground = await execToolRun(
      { executable: process.execPath, args: ["--eval", "process.stdout.write('same')"] },
      { ...options(workspace), processJobsController: controller as unknown as import("../../tools/commands/process-jobs.js").ProcessJobsController },
    );
    expect({ ...injectedForeground, outcome: { ...injectedForeground.outcome, durationMs: 0 } })
      .toEqual({ ...foreground, outcome: { ...foreground.outcome, durationMs: 0 } });
    expect(controller.start).not.toHaveBeenCalled();

    const exec = getPiBuiltinTools(["Exec"], {
      cwd: workspace,
      ctx: { workspace, sandbox: passthroughSandbox } as unknown as import("../../tools/shared/tool-context.js").ToolContext,
      processJobsController: controller as unknown as import("../../tools/commands/process-jobs.js").ProcessJobsController,
      toolLimits: { bashTimeoutMs: 1_000, bashOutputLimitChars: 100 },
    }).find((tool) => tool.name === "Exec");
    await exec.execute("job-limits", {
      executable: process.execPath,
      args: ["--version"],
      timeout_ms: 9_999,
      max_output_chars: 9_999,
      background: true,
    });
    expect(controller.start).toHaveBeenCalledWith(expect.objectContaining({ timeoutMs: 1_000, maxOutputChars: 100 }));
  });

  it("hands a multi-hour background timeout to the host unclamped", async () => {
    // Regression: the foreground default (120_000) was reused as a cap, so a job
    // launched with timeout_ms: 14_400_000 was SIGTERMed at exactly 120s and the
    // model had no way to see that its own setting had been discarded.
    const workspace = tempWorkspace();
    const start: any = vi.fn(async () => ({ jobId: "pj_long", state: "queued", startedAt: null }));
    const [bash, exec] = ["Bash", "Exec"].map((name) => getPiBuiltinTools([name], {
      cwd: workspace,
      ctx: { workspace, sandbox: passthroughSandbox } as unknown as import("../../tools/shared/tool-context.js").ToolContext,
      processJobsController: { start } as unknown as import("../../tools/commands/process-jobs.js").ProcessJobsController,
    }).find((tool) => tool.name === name));

    await bash.execute("job-long-bash", {
      command: `"${process.execPath}" --version`,
      description: "Checking the Bash runtime version",
      timeout_ms: 14_400_000,
      background: true,
    });
    await exec.execute("job-long-exec", {
      executable: process.execPath,
      args: ["--version"],
      description: "Checking the Exec runtime version",
      timeout_ms: 14_400_000,
      background: true,
    });

    expect(start.mock.calls[0]![0]!).toMatchObject({
      tool: "Bash",
      description: "Checking the Bash runtime version",
      timeoutMs: 14_400_000,
    });
    expect(start.mock.calls[1][0]).toMatchObject({
      tool: "Exec",
      description: "Checking the Exec runtime version",
      timeoutMs: 14_400_000,
    });
  });

  it("keeps the legacy background timeout in seconds without capping it", async () => {
    const workspace = tempWorkspace();
    const start: any = vi.fn(async () => ({ jobId: "pj_legacy", state: "queued", startedAt: null }));
    const bash = getPiBuiltinTools(["Bash"], {
      cwd: workspace,
      ctx: { workspace, sandbox: passthroughSandbox } as unknown as import("../../tools/shared/tool-context.js").ToolContext,
      processJobsController: { start } as unknown as import("../../tools/commands/process-jobs.js").ProcessJobsController,
    }).find((tool) => tool.name === "Bash");

    const result = await bash.execute("job-legacy", {
      command: `"${process.execPath}" --version`,
      timeout: 500,
      background: true,
    });

    expect(start.mock.calls[0]![0]!).toMatchObject({ timeoutMs: 500_000 });
    expect(result.details).toMatchObject({
      tool: "Bash",
      outcome: {
        status: "ok",
        code: "background_started",
        job_id: "pj_legacy",
        legacyTimeoutUsed: true,
      },
    });
  });

  it("reports the runtime budget the host actually granted", async () => {
    // Visibility is the other half of the fix: a host that narrows the request
    // must say so, or the model reads the cap as its own mistake and relaunches.
    const workspace = tempWorkspace();
    const start: any = vi.fn(async () => ({
      jobId: "pj_budget",
      state: "queued",
      startedAt: null,
      maxRuntimeMs: 1_800_000,
    }));
    const result = await execToolRun({
      executable: process.execPath,
      args: ["--version"],
      timeout_ms: 14_400_000,
      background: true,
    }, { ctx: { workspace, sandbox: passthroughSandbox } as unknown as import("../../tools/shared/tool-context.js").ToolContext, processJobsController: { start } as unknown as import("../../tools/commands/process-jobs.js").ProcessJobsController });

    expect(result.error).toBe(false);
    const [guidance, startPayload] = result.text.split("\n");
    expect(guidance).toContain("max_runtime_ms");
    expect(JSON.parse(startPayload)).toMatchObject({ job_id: "pj_budget", max_runtime_ms: 1_800_000 });
    expect(result.outcome).toMatchObject({ code: "background_started", max_runtime_ms: 1_800_000 });
  });

  it("omits the granted budget when the host controller does not report one", async () => {
    const workspace = tempWorkspace();
    const start: any = vi.fn(async () => ({ jobId: "pj_silent", state: "queued", startedAt: null }));
    const result = await execToolRun({
      executable: process.execPath,
      args: ["--version"],
      background: true,
    }, { ctx: { workspace, sandbox: passthroughSandbox } as unknown as import("../../tools/shared/tool-context.js").ToolContext, processJobsController: { start } as unknown as import("../../tools/commands/process-jobs.js").ProcessJobsController });

    expect(result.error).toBe(false);
    expect(JSON.parse(result.text.split("\n")[1])).not.toHaveProperty("max_runtime_ms");
  });

  it("lets the host defaults own omitted background limits", async () => {
    const workspace = tempWorkspace();
    const start: any = vi.fn(async () => ({ jobId: "pj_defaults", state: "queued", startedAt: null }));
    const exec = getPiBuiltinTools(["Exec"], {
      cwd: workspace,
      ctx: { workspace, sandbox: passthroughSandbox } as unknown as import("../../tools/shared/tool-context.js").ToolContext,
      processJobsController: { start } as unknown as import("../../tools/commands/process-jobs.js").ProcessJobsController,
    }).find((tool) => tool.name === "Exec");
    await exec.execute("job-defaults", {
      executable: process.execPath,
      args: ["--version"],
      background: true,
    });
    expect(start.mock.calls[0]![0]!).not.toHaveProperty("timeoutMs");
    expect(start.mock.calls[0]![0]!).not.toHaveProperty("maxOutputChars");
  });

  it("keeps owner browser grants out of background Bash and Exec before sandbox preparation", async () => {
    const prepareCommand = vi.fn(async () => { throw new Error("fixture"); });
    const ctx = { workspace: tempWorkspace(), sandbox: { ...passthroughSandbox, prepareCommand },
      toolEnvironment: { schema: 1, values: { AGENT_BROWSER_CDP: "private", AGENT_BROWSER_SESSION: "session", OTHER: "ok" } } };
    const options = { ctx, processJobsController: {} } as never;
    await bashToolRun({ command: "true", background: true }, options);
    await execToolRun({ executable: "true", background: true }, options);
    expect(prepareCommand).toHaveBeenCalledTimes(2);
    for (const call of prepareCommand.mock.calls as unknown as [{ command: { env: Record<string, string> } }][]) {
      expect(call[0].command.env).toMatchObject({ OTHER: "ok" });
      expect(call[0].command.env).not.toHaveProperty("AGENT_BROWSER_CDP");
      expect(call[0].command.env).not.toHaveProperty("AGENT_BROWSER_SESSION");
    }
  });

  it("applies a request environment and PATH prepend only to the current tool run", async () => {
    const workspace = tempWorkspace();
    const ctx = {
      workspace,
      sandbox: passthroughSandbox,
      toolEnvironment: {
        schema: 1,
        values: { MULTICA_TASK_ID: "task-fixture" },
        pathPrepend: [workspace],
      },
    } as unknown as import("../../tools/shared/tool-context.js").ToolContext;
    const injected = await execToolRun({
      executable: process.execPath,
      args: ["--eval", "process.stdout.write(JSON.stringify({task:process.env.MULTICA_TASK_ID,path:process.env.PATH?.split(require('node:path').delimiter)[0]}))"],
    }, { ctx });
    expect(JSON.parse(injected.text)).toEqual({ task: "task-fixture", path: workspace });

    const clean = await execToolRun({
      executable: process.execPath,
      args: ["--eval", "process.stdout.write(process.env.MULTICA_TASK_ID ?? 'absent')"],
    }, options(workspace));
    expect(clean.text).toBe("absent");
  });
  it("passes argv literally without shell expansion", async () => {
    const workspace = tempWorkspace();
    const marker = resolve(workspace, "must-not-exist");
    const literal = `$(touch ${marker})`;
    const result = await execToolRun({
      executable: process.execPath,
      args: ["--eval", "process.stdout.write(process.argv[1])", literal],
    }, options(workspace));

    expect(result).toMatchObject({
      error: false,
      outcome: { status: "ok", code: "ok", attempts: 1 },
    });
    expect(result.text).toBe(literal);
    expect(existsSync(marker)).toBe(false);
  });

  it("retains partial stdout and stderr with structured nonzero and timeout outcomes", async () => {
    const workspace = tempWorkspace();
    const failed = await execToolRun({
      executable: process.execPath,
      args: ["--eval", "process.stdout.write('out'); process.stderr.write('err'); process.exit(7)"],
    }, options(workspace));
    expect(failed.text).toContain("Exit code 7");
    expect(failed.text).toContain("out");
    expect(failed.text).toContain("err");
    expect(failed).toMatchObject({
      error: true,
      outcome: { status: "error", code: "nonzero_exit", exitCode: 7 },
    });

    const timedOut = await execToolRun({
      executable: process.execPath,
      args: ["--eval", "console.log('before-timeout'); setTimeout(() => {}, 5000)"],
      // Long enough for Node to boot and flush its line on a loaded CI runner, still far below the
      // child's 5s sleep so the timeout is what ends it. At 50ms this raced Node's own startup.
      timeout_ms: 1000,
    }, options(workspace));
    expect(timedOut.text).toContain("before-timeout");
    expect(timedOut).toMatchObject({
      error: true,
      outcome: { status: "error", code: "timeout", timedOut: true },
    });
  });

  it("reports sandbox cleanup failures without losing process output", async () => {
    const workspace = tempWorkspace();
    const sandbox = {
      ...passthroughSandbox,
      async prepareCommand({ command }: any) {
        return {
          ...command,
          cleanup: async () => { throw new Error("cleanup broke"); },
        };
      },
    };
    const result = await execToolRun({
      executable: process.execPath,
      args: ["--eval", "process.stdout.write('retained output')"],
    }, { ctx: { workspace, sandbox } as unknown as import("../../tools/shared/tool-context.js").ToolContext });

    expect(result.text).toContain("cleanup broke");
    expect(result.text).toContain("retained output");
    expect(result).toMatchObject({
      error: true,
      outcome: { status: "error", code: "cleanup_failed", exitCode: 0 },
    });
  });
});

describe("Bash process outcomes and Pi bridge metadata", () => {
  it("cancels the detached descendant group before sandbox cleanup", async () => {
    if (process.platform === "win32") return;
    const workspace = tempWorkspace();
    const childPidPath = resolve(workspace, "child.pid");
    const cleanup = vi.fn(async () => {});
    let terminal: any;
    let childPid: any;
    const controller = {
      async start(request: any) {
        const handle = request.launch({ timeoutMs: 10_000 });
        await handle.release();
        terminal = (async () => {
          childPid = await waitForPid(childPidPath, 3_000);
          handle.cancel();
          const outcome = await handle.completion;
          await request.prepared.cleanup();
          return outcome;
        })();
        return { jobId: "pj_tree", state: "running", startedAt: handle.startedAt };
      },
    };
    const sandbox = {
      ...passthroughSandbox,
      async prepareCommand({ command }: any) {
        return { ...command, args: command.args ?? [], sandboxed: true, cleanup };
      },
    };
    const result = await bashToolRun({
      command: `sleep 30 & echo $! > ${JSON.stringify(childPidPath)}; wait`,
      background: true,
    }, { ctx: { workspace, sandbox } as unknown as import("../../tools/shared/tool-context.js").ToolContext, processJobsController: controller as unknown as import("../../tools/commands/process-jobs.js").ProcessJobsController });
    expect(result.outcome).toMatchObject({ code: "background_started" });
    const outcome = await terminal;
    expect(outcome.signal).toBeTruthy();
    expect(() => process.kill(childPid, 0)).toThrow();
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it("preserves the legacy Bash timeout warning on a successful background handoff", async () => {
    const workspace = tempWorkspace();
    const events: any[] = [];
    const start: any = vi.fn(async () => ({ jobId: "pj_legacy", state: "queued", startedAt: null }));
    const bash = getPiBuiltinTools(["Bash"], {
      cwd: workspace,
      onEvent: (event) => events.push(event),
      ctx: { workspace, sandbox: passthroughSandbox } as unknown as import("../../tools/shared/tool-context.js").ToolContext,
      processJobsController: { start } as unknown as import("../../tools/commands/process-jobs.js").ProcessJobsController,
    }).find((tool) => tool.name === "Bash");

    await bash.execute("bash-background-legacy", {
      command: "printf safe",
      timeout: 1,
      background: true,
    });
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ timeoutMs: 1_000 }));
    expect(events).toEqual([expect.objectContaining({
      type: "runtime_warning",
      warning_kind: "deprecated_bash_timeout",
    })]);
  });

  it("makes the request environment available to Bash without enabling profiles", async () => {
    const workspace = tempWorkspace();
    const result = await bashToolRun({ command: "printf %s \"$MULTICA_AGENT_ID\"" }, {
      ctx: {
        workspace,
        sandbox: passthroughSandbox,
        toolEnvironment: { schema: 1, values: { MULTICA_AGENT_ID: "agent-fixture" } },
      } as unknown as import("../../tools/shared/tool-context.js").ToolContext,
    });
    expect(result.text).toBe("agent-fixture");
  });
  it("rejects non-string and NUL-containing commands before sandbox preparation", async () => {
    const workspace = tempWorkspace();
    const prepareCommand = vi.fn();
    const sandbox = { ...passthroughSandbox, prepareCommand };

    await expect(bashToolRun({ command: ((null) as any) }, { ctx: { workspace, sandbox } as unknown as import("../../tools/shared/tool-context.js").ToolContext }))
      .resolves.toMatchObject({ error: true, outcome: { code: "invalid_command" } });
    await expect(bashToolRun({ command: "printf\0unsafe" }, { ctx: { workspace, sandbox } as unknown as import("../../tools/shared/tool-context.js").ToolContext }))
      .resolves.toMatchObject({ error: true, outcome: { code: "invalid_command" } });
    expect(prepareCommand).not.toHaveBeenCalled();
  });

  it("uses exact timeout_ms semantics and preserves partial shell output", async () => {
    const workspace = tempWorkspace();
    const result = await bashToolRun({
      command: `${JSON.stringify(process.execPath)} --eval "console.log('started'); setTimeout(() => {}, 5000)"`,
      // Same startup race as the Exec case above: the assertion needs the child's line, so the
      // budget must clear Node's boot time while staying well under the 5s sleep.
      timeout_ms: 1000,
    }, options(workspace));

    expect(result.text).toContain("started");
    expect(result).toMatchObject({
      error: true,
      outcome: {
        status: "error",
        code: "timeout",
        timedOut: true,
        legacyTimeoutUsed: false,
      },
    });
  });

  it("does not import parent Bash functions or startup option variables", async () => {
    const workspace = tempWorkspace();
    const functionKey = "BASH_FUNC_mono_agent_parent_fn%%";
    const originalFunction = process.env[functionKey];
    const originalShellopts = process.env.SHELLOPTS;
    process.env[functionKey] = "() { printf inherited; }";
    process.env.SHELLOPTS = "braceexpand:hashall:interactive-comments";
    try {
      const result = await bashToolRun({
        command: "if type mono_agent_parent_fn >/dev/null 2>&1; then exit 9; fi; printf clean",
      }, options(workspace));
      expect(result).toMatchObject({ error: false, outcome: { code: "ok" } });
      expect(result.text).toBe("clean");
    } finally {
      if (originalFunction === undefined) delete process.env[functionKey];
      else process.env[functionKey] = originalFunction;
      if (originalShellopts === undefined) delete process.env.SHELLOPTS;
      else process.env.SHELLOPTS = originalShellopts;
    }
  });

  it("emits one legacy-timeout warning and omits commands from raw result details", async () => {
    const workspace = tempWorkspace();
    const events: any[] = [];
    const bash = getPiBuiltinTools(["Bash"], {
      cwd: workspace,
      onEvent: (event) => events.push(event),
      ctx: { workspace, sandbox: passthroughSandbox } as unknown as import("../../tools/shared/tool-context.js").ToolContext,
    }).find((tool) => tool.name === "Bash");
    const result = await bash.execute("bash-1", {
      command: "printf safe",
      timeout: 1,
    });

    expect(result.content[0].text).toBe("safe");
    expect(result.details).toMatchObject({
      tool: "Bash",
      outcome: { status: "ok", legacyTimeoutUsed: true },
    });
    expect(result.details).not.toHaveProperty("params");
    expect(events).toEqual([expect.objectContaining({
      type: "runtime_warning",
      warning_kind: "deprecated_bash_timeout",
    })]);
  });

  it("marks Exec and stateful tools sequential while safe read-only tools may overlap", () => {
    const safe = getPiBuiltinTools(["Read", "WebFetch", "Bash", "Exec"], { ctx,
      toolExecutionMode: "safe-parallel",
    });
    expect(safe.find((tool) => tool.name === "Read").executionMode).toBeUndefined();
    expect(safe.find((tool) => tool.name === "WebFetch").executionMode).toBeUndefined();
    expect(safe.find((tool) => tool.name === "Bash").executionMode).toBe("sequential");
    expect(safe.find((tool) => tool.name === "Exec").executionMode).toBe("sequential");

    const sequential = getPiBuiltinTools(["Read", "WebFetch"], { ctx,
      toolExecutionMode: "sequential",
    });
    expect(sequential.every((tool) => tool.executionMode === "sequential")).toBe(true);
  });
});

describe("process fixture readiness", () => {
  afterEach(() => vi.useRealTimers());

  it("waits for PID content after file creation", async () => {
    vi.useFakeTimers();
    const path = resolve(tempWorkspace(), "delayed.pid");
    writeFileSync(path, "");
    let settled = false;
    const pending = waitForPid(path).then((pid) => { settled = true; return pid; });
    await vi.advanceTimersByTimeAsync(20);
    expect(settled).toBe(false);
    writeFileSync(path, " 4321\n");
    await vi.advanceTimersByTimeAsync(10);
    await expect(pending).resolves.toBe(4321);
  });

  it.each(["", "0", "-1", "1.5", "1e3", "12junk", "9007199254740992"])(
    "times out loudly on invalid PID content %j", async (content) => {
      vi.useFakeTimers();
      const path = resolve(tempWorkspace(), "invalid.pid");
      writeFileSync(path, content);
      const pending = expect(waitForPid(path, 20)).rejects.toThrow(
        `Timed out waiting for a positive safe-integer PID in ${path}.`,
      );
      await vi.advanceTimersByTimeAsync(20);
      await pending;
    },
  );

  it("waits for a complete process tree with valid PIDs", async () => {
    vi.useFakeTimers();
    const path = resolve(tempWorkspace(), "delayed-tree.json");
    let settled = false;
    const pending = waitForProcessTree(path).then((tree) => { settled = true; return tree; });
    await vi.advanceTimersByTimeAsync(10);
    writeFileSync(path, "");
    await vi.advanceTimersByTimeAsync(10);
    writeFileSync(path, '{"target":');
    await vi.advanceTimersByTimeAsync(10);
    writeFileSync(path, JSON.stringify({ target: 0, descendant: 4322 }));
    await vi.advanceTimersByTimeAsync(10);
    expect(settled).toBe(false);
    writeFileSync(path, JSON.stringify({ target: 4321, descendant: 4322 }));
    await vi.advanceTimersByTimeAsync(10);
    await expect(pending).resolves.toEqual({ target: 4321, descendant: 4322 });
  });

  it("times out loudly on an invalid process tree", async () => {
    vi.useFakeTimers();
    const path = resolve(tempWorkspace(), "invalid-tree.json");
    writeFileSync(path, JSON.stringify({ target: 4321, descendant: -1 }));
    const pending = expect(waitForProcessTree(path, 20)).rejects.toThrow(
      `Timed out waiting for valid process-tree PIDs in ${path}.`,
    );
    await vi.advanceTimersByTimeAsync(20);
    await pending;
  });

  it.each([0, -1, NaN, 1.5, 9007199254740992])("never probes an invalid PID %s", async (pid) => {
    const kill = vi.spyOn(process, "kill");
    await expect(waitForProcessExit(pid)).rejects.toThrow("Invalid process PID:");
    expect(kill).not.toHaveBeenCalled();
  });
});

async function waitForPid(path: any, timeoutMs: any = 2_000) {
  return await waitForFixture(path, () => {
    const content = readFileSync(path, "utf8").trim();
    const pid = Number(content);
    if (!/^\d+$/.test(content) || !Number.isSafeInteger(pid) || pid <= 0) {
      throw new Error(`Invalid PID content: ${JSON.stringify(content)}.`);
    }
    return pid;
  }, "a positive safe-integer PID", timeoutMs);
}

async function waitForProcessTree(path: any, timeoutMs: any = 2_000) {
  return await waitForFixture(path, () => readProcessTree(path), "valid process-tree PIDs", timeoutMs);
}

async function waitForFixture(path: any, read: any, description: any, timeoutMs: any) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    // File creation precedes its write: existence alone is not readiness.
    try { return read(); }
    catch (cause: any) {
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for ${description} in ${path}.`, { cause });
      }
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
  }
}

function inheritedProcessTreeSource() {
  return [
    "const { spawn } = require('node:child_process');",
    "const child = spawn(process.execPath, ['--eval', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
    "require('node:fs').writeFileSync(process.argv[1], JSON.stringify({ target: process.pid, descendant: child.pid }));",
    "setInterval(() => {}, 1000);",
  ].join("\n");
}

function readProcessTree(path: any) {
  const value = JSON.parse(readFileSync(path, "utf8"));
  if (!Number.isSafeInteger(value?.target) || value.target <= 0
    || !Number.isSafeInteger(value?.descendant) || value.descendant <= 0) {
    throw new Error("Process-tree fixture did not publish valid PIDs.");
  }
  return value;
}

async function waitForProcessExit(pid: any, timeoutMs: any = 2_000) {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error(`Invalid process PID: ${String(pid)}.`);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try { process.kill(pid, 0); }
    catch { return; }
    if (Date.now() >= deadline) throw new Error(`Process ${String(pid)} did not exit.`);
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
  }
}

async function within(promise: any, timeoutMs: any) {
  let timer: any;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Operation exceeded ${String(timeoutMs)}ms.`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

// Inspect the real process runner's timer without spending minutes in a test.
describe("per-run foreground command ceilings", () => {
  for (const [name, run, params] of [
    ["Bash", bashToolRun, { command: `"${process.execPath}" --version` }],
    ["Exec", execToolRun, { executable: process.execPath, args: ["--version"] }],
  ] as [string, (...args: any[]) => Promise<any>, Record<string, unknown>][]) {
    it.each([undefined, 900_000, 5_000])(`${name} direct and Pi execution use the same ceiling %s`, async (bashTimeoutMs) => {
      const workspace = tempWorkspace();
      const toolLimits = bashTimeoutMs === undefined ? {} : { bashTimeoutMs };
      const cap = bashTimeoutMs ?? 120_000;
      const timer = vi.spyOn(globalThis, "setTimeout");
      const tool = getPiBuiltinTools([name], { ...options(workspace), toolLimits }).find((t) => t.name === name);
      expect(tool.description).toContain("host_turn_context");
      expect(tool.parameters.properties.timeout_ms.description).not.toContain(`${cap} ms`);
      expect(tool.parameters.properties).toHaveProperty("background");
      for (const timeout_ms of [undefined, 3_600_000]) {
        timer.mockClear();
        expect((await run({ ...params, timeout_ms }, { ...options(workspace), toolLimits })).outcome.status).toBe("ok");
        expect(timer.mock.calls.some(([, ms]) => ms === cap)).toBe(true);
        timer.mockClear();
        await tool.execute("ceiling", { ...params, timeout_ms });
        expect(timer.mock.calls.some(([, ms]) => ms === cap)).toBe(true);
      }
    });
  }
});

// Each test file binds its direct tool calls to an explicit context.
const ctx = createToolContext();

describe("subprocess sandbox provenance", () => {
  it.each(["Bash", "Exec"])("attributes recognizable %s denials and bounds stderr", async (tool) => {
    const workspace = tempWorkspace();
    const cleanup = vi.fn();
    const engine = { isAvailable: async () => true, prepareCommand: async (command: any) => ({
      ...command, command: process.execPath,
      args: ["-e", "process.stderr.write('blocked by sandbox: Operation not permitted\\n' + 'x'.repeat(1000));process.exit(127)"],
      sandboxed: true, cleanup,
    }) };
    const run: (...args: any[]) => Promise<any> = tool === "Bash" ? bashToolRun : execToolRun;
    const params = tool === "Bash" ? { command: "fictional-command", max_output_chars: 300 }
      : { executable: "fictional-command", max_output_chars: 300 };
    const result = await run(params, { ctx: { workspace, sandbox: createFakeSandbox() } as unknown as import("../../tools/shared/tool-context.js").ToolContext,
      sandboxPolicy: testSandboxPolicy({ root: workspace }), sandboxEngine: engine });
    expect(result.outcome).toMatchObject({ code: "sandbox_denied", exitCode: 127 });
    expect(result.text).toContain("Sandbox denied");
    expect(result.text).toContain("blocked by sandbox");
    expect(result.text.length).toBeLessThan(600);
    expect(cleanup).toHaveBeenCalledOnce();
  });

  it.each(["Bash", "Exec"])("qualifies bare permission errors from %s without a definitive sandbox code", async (tool) => {
    const workspace = tempWorkspace();
    const args = ["-e", "process.stderr.write('EPERM: Operation not permitted');process.exit(1)"];
    const engine = { isAvailable: async () => true, prepareCommand: async (command: any) => ({
      ...command, command: process.execPath, args, sandboxed: true,
    }) };
    const run: (...args: any[]) => Promise<any> = tool === "Bash" ? bashToolRun : execToolRun;
    const wrapped = await run(tool === "Bash" ? { command: "fictional-command" } : { executable: "fictional-command" }, {
      ctx: { workspace, sandbox: createFakeSandbox() } as unknown as import("../../tools/shared/tool-context.js").ToolContext,
      sandboxPolicy: testSandboxPolicy({ root: workspace }), sandboxEngine: engine,
    });
    expect(wrapped.outcome).toMatchObject({ code: "nonzero_exit", exitCode: 1 });
    expect(wrapped.text).toContain("Command ran sandboxed. Permission error is commonly a sandbox denial, but may be an OS permission error.");
    expect(wrapped.text).not.toContain("Sandbox denied subprocess execution");
    const host = await run(tool === "Bash" ? {
      command: `"${process.execPath}" -e ${JSON.stringify(args[1])}`,
    } : { executable: process.execPath, args }, options(workspace));
    expect(host.outcome).toMatchObject({ code: "nonzero_exit", exitCode: 1 });
    expect(host.text).toContain("Operation not permitted");
    expect(host.text).not.toContain("sandbox");
  });

  it("labels ambiguous wrapped exits without calling them denials, and keeps genuine ENOENT unchanged", async () => {
    const workspace = tempWorkspace();
    const params = { executable: "fictional-nonexistent-executable" };
    const host = await execToolRun(params, options(workspace));
    expect(host.outcome.code).toBe("spawn_error");
    expect(host.text).not.toContain("sandboxed");
    const wrapped = await execToolRun(params, { ctx: { workspace, sandbox: createFakeSandbox() } as unknown as import("../../tools/shared/tool-context.js").ToolContext,
      sandboxPolicy: testSandboxPolicy({ root: workspace }), sandboxEngine: {
        isAvailable: async () => true, prepareCommand: async (command: any) => ({ ...command, sandboxed: true }),
      } });
    expect(wrapped.outcome.code).toBe("spawn_error");
    expect(wrapped.text).toContain("Command ran sandboxed");
    expect(wrapped.text).not.toContain("Sandbox denied");
  });

  it.each([undefined, "off"])("ignores an unavailable engine under %s", async (mode) => {
    const workspace = tempWorkspace();
    const engine = { isAvailable: vi.fn(async () => false), prepareCommand: vi.fn() };
    const opts = { ctx: { workspace, sandbox: createFakeSandbox() } as unknown as import("../../tools/shared/tool-context.js").ToolContext, sandboxEngine: engine,
      ...(mode ? { sandboxPolicy: { ...testSandboxPolicy({ root: workspace }), mode } } : {}) };
    expect((await execToolRun({ executable: process.execPath, args: ["-e", "console.log('host')"] }, opts)).text).toContain("host");
    expect((await bashToolRun({ command: "printf host" }, opts)).text).toContain("host");
    expect(engine.isAvailable).not.toHaveBeenCalled();
    expect(engine.prepareCommand).not.toHaveBeenCalled();
  });
});
