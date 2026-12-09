import { spawn, type ChildProcess } from "node:child_process";
import process from "node:process";

/**
 * Shell-free child execution with a hard deadline, output caps and
 * cancellation. Each child leads its own process group: on deadline, overflow
 * or abort the whole group (git plus any transport helper or ssh it started)
 * is SIGKILLed while the leader is still live, and the pipes are destroyed so
 * the promise always settles. Once the leader exits its numeric group ID is
 * no longer safe to signal; drain any inherited pipes only for a bounded grace.
 * The first spawn registers a synchronous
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
  /**
   * Keep only the LAST `maxOutputBytes` of stdout (and `maxStderrBytes` of
   * stderr) instead of aborting on overflow; `truncated` reports the loss.
   * For long-running build children whose output is only a diagnostic tail.
   */
  readonly tail?: boolean;
}

const activeGroups = new Set<ChildProcess>();
let exitSweepRegistered = false;

function terminateGroup(child: ChildProcess): void {
  if (!activeGroups.delete(child) || child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    // The group is already gone.
  }
}

/** Kill every process group this module still runs (CLI signal/exit forwarding). */
export function terminateActiveProcessGroups(): void {
  for (const child of activeGroups) terminateGroup(child);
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
    if (child.pid !== undefined) activeGroups.add(child);
    if (!exitSweepRegistered) {
      exitSweepRegistered = true;
      process.on("exit", terminateActiveProcessGroups);
    }
    const onAbort = (): void => {
      // Through the same cap (tail or head) as child output: the result stays bounded.
      pushStderr(Buffer.from("cancelled"));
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
      activeGroups.delete(child);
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
      terminateGroup(child);
      settle(exitCode ?? 124);
    };
    const deadline = setTimeout(() => {
      timedOut = true;
      abort();
    }, options.timeoutMs);

    const keepTail = (buffers: Buffer[], chunk: Buffer, limit: number, size: number): number => {
      buffers.push(chunk);
      let total = size + chunk.length;
      while (total > limit && buffers.length > 0) {
        const excess = total - limit;
        const first = buffers[0]!;
        if (first.length <= excess) {
          buffers.shift();
          total -= first.length;
        } else {
          buffers[0] = first.subarray(excess);
          total -= excess;
        }
        truncated = true;
      }
      return total;
    };
    child.stdout?.on("data", (chunk: Buffer) => {
      if (settled) return;
      if (options.tail === true) {
        stdoutBytes = keepTail(stdout, chunk, options.maxOutputBytes, stdoutBytes);
        return;
      }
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
    function pushStderr(chunk: Buffer): void {
      if (options.tail === true) {
        stderrBytes = keepTail(stderr, chunk, maxStderrBytes, stderrBytes);
        return;
      }
      // Head mode keeps its semantics: excess stderr is dropped (truncated reports stdout loss only).
      if (stderrBytes >= maxStderrBytes) return;
      const kept = chunk.subarray(0, maxStderrBytes - stderrBytes);
      stderr.push(kept);
      stderrBytes += kept.length;
    }
    child.stderr?.on("data", (chunk: Buffer) => {
      if (settled) return;
      pushStderr(chunk);
    });
    child.on("error", (error: Error) => {
      stderr.push(Buffer.from(error.message.slice(0, 512)));
      settle(127);
    });
    child.on("exit", (code) => {
      // Node has already reaped the leader. Retire the group capability even
      // when a descendant still holds the pipes open.
      activeGroups.delete(child);
      if (settled) return;
      exitCode = code ?? 124;
      graceTimer = setTimeout(() => settle(exitCode ?? 124), PIPE_GRACE_MS);
    });
    child.on("close", (code) => settle(code ?? exitCode ?? 124));
  });
}
