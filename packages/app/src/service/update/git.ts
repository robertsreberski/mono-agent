import { spawn } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access, lstat, realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import process from "node:process";

/**
 * Bounded, shell-free git execution for the read-only update check. The
 * executable is a fixed absolute candidate (never a PATH lookup), the child
 * receives a minimal environment, every call has a timeout and an output
 * cap, and the config overrides below keep even `fetch` from running hooks,
 * background maintenance or optional index refreshes.
 */

export interface GitRunResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly truncated: boolean;
}

export interface GitRunOptions {
  readonly cwd: string;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
}

export type GitRunner = (args: readonly string[], options: GitRunOptions) => Promise<GitRunResult>;

const DEFAULT_GIT_CANDIDATES = ["/usr/bin/git", "/opt/homebrew/bin/git", "/usr/local/bin/git"] as const;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_STDERR_BYTES = 16 * 1024;
const SAFE_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";

/** Config overrides prepended to every invocation. */
const HARDENING_ARGUMENTS = [
  "-c", "core.hooksPath=/dev/null",
  "-c", "core.fsmonitor=false",
  "-c", "gc.auto=0",
  "-c", "maintenance.auto=false",
  "-c", "fetch.writeCommitGraph=false",
  "-c", "fetch.recurseSubmodules=false",
  "-c", "color.ui=false",
] as const;

/** First fixed candidate that is a regular, executable, not group/world-writable file. */
export async function resolveGitExecutable(
  candidates: readonly string[] = DEFAULT_GIT_CANDIDATES,
): Promise<string | undefined> {
  for (const candidate of candidates) {
    if (!isAbsolute(candidate)) continue;
    try {
      const resolved = await realpath(candidate);
      const details = await lstat(resolved);
      if (!details.isFile() || (details.mode & 0o022) !== 0) continue;
      if (typeof process.getuid === "function" && details.uid !== 0 && details.uid !== process.getuid()) continue;
      await access(resolved, fsConstants.X_OK);
      return candidate;
    } catch {
      continue;
    }
  }
  return undefined;
}

/** Minimal child environment: identity for credentials/ssh config, nothing else. */
export function gitChildEnvironment(source: Readonly<Record<string, string | undefined>>, home: string): Record<string, string> {
  const env: Record<string, string> = {
    HOME: home,
    PATH: SAFE_PATH,
    LC_ALL: "C",
    LANG: "C",
    GIT_TERMINAL_PROMPT: "0",
    GCM_INTERACTIVE: "never",
    GIT_OPTIONAL_LOCKS: "0",
    SSH_ASKPASS_REQUIRE: "never",
  };
  const agentSocket = source.SSH_AUTH_SOCK;
  if (agentSocket !== undefined && isAbsolute(agentSocket) && !/[\u0000-\u001f\u007f]/u.test(agentSocket)) {
    env.SSH_AUTH_SOCK = agentSocket;
  }
  return env;
}

export function createGitRunner(executable: string, env: Readonly<Record<string, string>>): GitRunner {
  if (!isAbsolute(executable)) throw new Error("The git executable must be an absolute path.");
  return (args, options) => new Promise<GitRunResult>((resolvePromise) => {
    const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    const child = spawn(executable, [...HARDENING_ARGUMENTS, ...args], {
      cwd: options.cwd,
      env: { ...env },
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let truncated = false;
    let settled = false;
    const settle = (result: GitRunResult): void => {
      if (settled) return;
      settled = true;
      resolvePromise(result);
    };
    child.stdout?.on("data", (chunk: Buffer) => {
      if (truncated) return;
      if (stdoutBytes + chunk.length > maxOutputBytes) {
        stdout.push(chunk.subarray(0, maxOutputBytes - stdoutBytes));
        stdoutBytes = maxOutputBytes;
        truncated = true;
        child.kill("SIGKILL");
        return;
      }
      stdout.push(chunk);
      stdoutBytes += chunk.length;
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrBytes >= MAX_STDERR_BYTES) return;
      const kept = chunk.subarray(0, MAX_STDERR_BYTES - stderrBytes);
      stderr.push(kept);
      stderrBytes += kept.length;
    });
    child.on("error", (error: Error) => {
      settle({ code: 127, stdout: "", stderr: error.message, timedOut: false, truncated });
    });
    child.on("close", (code, signal) => {
      settle({
        code: code ?? 124,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
        timedOut: code === null && signal !== null && !truncated,
        truncated,
      });
    });
  });
}
