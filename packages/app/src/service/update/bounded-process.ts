import { spawn } from "node:child_process";
import process from "node:process";

/**
 * Shell-free child execution with a hard deadline, output caps and
 * cancellation. Each child leads its own process group: on deadline, overflow
 * or abort the whole group (git plus any transport helper or ssh it started)
 * is SIGKILLed and the pipes are destroyed, so the promise always settles and
 * no descendant survives. When the group leader exits, the rest of its group
 * is killed synchronously right there (a helper that outlived git never
 * survives the call). The first spawn registers a synchronous
 * `process.on("exit")` sweep, so every entry point is covered; entry points
 * that handle SIGINT/SIGTERM (the CLI) call `terminateActiveProcessGroups`,
 * and the console adapter aborts its signal on stop.
 */

export interface BoundedProcessResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly truncated: boolean;
}

export interface BoundedProcessOptions {
  readonly cwd?: string;
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  readonly maxStderrBytes?: number;
  /** Abort kills the process group and settles with code 130. */
  readonly signal?: AbortSignal;
}

const activeGroups = new Set<number>();
let exitSweepRegistered = false;

function killGroup(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // The group is already gone.
  }
}

/** Kill every process group this module still runs (CLI signal/exit forwarding). */
export function terminateActiveProcessGroups(): void {
  for (const pid of [...activeGroups]) killGroup(pid);
  activeGroups.clear();
}

/** Grace for pipes after the child itself exited (descendants may hold them). */
const PIPE_GRACE_MS = 1_000;

export function runBoundedProcess(
  executable: string,
  args: readonly string[],
  options: BoundedProcessOptions,
): Promise<BoundedProcessResult> {
  return new Promise<BoundedProcessResult>((resolvePromise) => {
    const maxStderrBytes = options.maxStderrBytes ?? 16 * 1024;
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let truncated = false;
    let timedOut = false;
    let exitCode: number | null = null;
    let settled = false;
    let graceTimer: NodeJS.Timeout | undefined;

    if (options.signal?.aborted === true) {
      resolvePromise({ code: 130, stdout: "", stderr: "cancelled", timedOut: false, truncated: false });
      return;
    }
    const child = spawn(executable, [...args], {
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      env: { ...options.env },
      shell: false,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const group = child.pid;
    if (group !== undefined) activeGroups.add(group);
    if (!exitSweepRegistered) {
      exitSweepRegistered = true;
      process.on("exit", terminateActiveProcessGroups);
    }
    const onAbort = (): void => {
      stderr.push(Buffer.from("cancelled"));
      exitCode = 130;
      abort();
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const settle = (code: number): void => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      if (graceTimer !== undefined) clearTimeout(graceTimer);
      options.signal?.removeEventListener("abort", onAbort);
      if (group !== undefined) activeGroups.delete(group);
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolvePromise({
        code,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
        timedOut,
        truncated,
      });
    };
    const abort = (): void => {
      killGroup(group);
      settle(exitCode ?? 124);
    };
    const deadline = setTimeout(() => {
      timedOut = true;
      abort();
    }, options.timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      if (settled) return;
      if (stdoutBytes + chunk.length > options.maxOutputBytes) {
        stdout.push(chunk.subarray(0, options.maxOutputBytes - stdoutBytes));
        stdoutBytes = options.maxOutputBytes;
        truncated = true;
        abort();
        return;
      }
      stdout.push(chunk);
      stdoutBytes += chunk.length;
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (settled || stderrBytes >= maxStderrBytes) return;
      const kept = chunk.subarray(0, maxStderrBytes - stderrBytes);
      stderr.push(kept);
      stderrBytes += kept.length;
    });
    child.on("error", (error: Error) => {
      stderr.push(Buffer.from(error.message.slice(0, 512)));
      settle(127);
    });
    child.on("exit", (code) => {
      exitCode = code ?? 124;
      // The leader is gone: end the rest of its group synchronously, before its
      // pgid could ever be reused, and forget it. No later signal targets it.
      killGroup(group);
      if (group !== undefined) activeGroups.delete(group);
      graceTimer = setTimeout(() => settle(exitCode ?? 124), PIPE_GRACE_MS);
    });
    child.on("close", (code) => settle(code ?? exitCode ?? 124));
  });
}
