import { spawn } from "node:child_process";

/**
 * Shell-free child execution with a hard deadline and output caps. The
 * promise always settles by the deadline: on timeout or overflow the child is
 * SIGKILLed and its pipes are destroyed, so a descendant that inherited and
 * keeps a pipe open (a git transport helper, ssh) cannot hold the caller; it
 * receives EOF/SIGPIPE on its next write. Children stay in the caller's
 * process group so an interrupted CLI never leaves a detached fetch behind.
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

    const child = spawn(executable, [...args], {
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      env: { ...options.env },
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const settle = (code: number): void => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      if (graceTimer !== undefined) clearTimeout(graceTimer);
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
      try {
        child.kill("SIGKILL");
      } catch {
        // Already gone.
      }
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
      graceTimer = setTimeout(() => settle(exitCode ?? 124), PIPE_GRACE_MS);
    });
    child.on("close", (code) => settle(code ?? exitCode ?? 124));
  });
}
