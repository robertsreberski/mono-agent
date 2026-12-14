import { browserVersionState, type BrowserReadiness } from "@mono-agent/channel-operator/client";
import { runPreparedProbe } from "@mono-agent/turn/tools";
import { spawn } from "node:child_process";
import { constants as fsConstants, existsSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, open, realpath, rm, stat, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";

import { prepareSandboxedCommand } from "@mono-agent/turn/host/sandbox";
import type { SandboxEngine, SandboxPolicy } from "@mono-agent/turn/host/types";

import { BrowserActionError, type BrowserKind } from "./browser-actions.js";
import type { BundledAgentBrowser } from "./bundled-agent-browser.js";

/**
 * One agent-browser session owned by one Browser tool for one turn.
 *
 * Isolation: every session has its own private directory (0700) holding its
 * daemon sockets and an empty config file, and a random name. Nothing is
 * shared with another turn, thread, agent or the user's own agent-browser
 * use, and no daemon from before is ever reused. The process runs through
 * the turn's own sandbox policy and engine, exactly as Bash would, with an
 * exact environment: an allowlist of host variables plus this session's own.
 * Model-supplied values reach agent-browser only as JSON on stdin (`batch`),
 * never as command-line arguments.
 *
 * Trust: the directory is writable from inside the sandbox, so the host never
 * acts on what it finds there. It signals no process by a pid read from it,
 * and reads a screenshot only as a fresh, single-link regular file of bounded
 * size whose directory is still the one the host created, then checks that
 * it is a PNG before anything else sees it.
 */

export interface BrowserCliOptions {
  /** The trusted executable (`tools.web.fetch.browserCommand`, or `agent-browser` when it is not configured). */
  readonly command: string;
  /**
   * How `command` was chosen. `configured` (also when omitted) is used
   * exclusively. `default` means nothing was configured: `agent-browser` on
   * the service PATH and, only when that complete search finds no entry at
   * all, the copy installed with Mono Agent, by absolute path. The PATH is
   * never altered.
   */
  readonly commandSource?: "configured" | "default";
  /** Re-attest the ordered selection after sandbox preparation, on every launch. */
  readonly unchanged?: () => Promise<boolean>;
  /** Test seam: locate the copy installed with Mono Agent (production: this app's own package). */
  readonly bundled?: (signal?: AbortSignal) => Promise<BundledAgentBrowser>;
  readonly workspace: string;
  readonly sandboxPolicy?: SandboxPolicy;
  readonly sandboxEngine?: SandboxEngine;
  /** Test seam: the sandbox preparation (production: the host sandbox). */
  readonly prepare?: typeof prepareSandboxedCommand;
  /** Test seam: the host environment the allowlist reads from. */
  readonly hostEnv?: Readonly<Record<string, string | undefined>>;
}

export interface BrowserBatchStep {
  /** agent-browser ran the command and it succeeded. */
  readonly ok: boolean;
  /** agent-browser reached the command (`batch --bail` stops at the first failure). */
  readonly ran: boolean;
  readonly result: Record<string, unknown> | null;
  readonly error: string | null;
}

const HOST_ENV_KEYS = [
  "PATH", "HOME", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR", "USER", "LOGNAME", "SHELL",
  "COMSPEC", "PATHEXT", "SystemRoot", "TEMP", "TMP", "WINDIR",
];
const MAX_STDOUT_BYTES = 4 * 1024 * 1024;
/** macOS limits a Unix socket path to 104 bytes; leave room. */
const MAX_SOCKET_PATH = 100;
/**
 * A daemon nobody talks to exits on its own after this long: the backstop
 * when `close` cannot reach it. Longer than a BrowserHandoff wait (ten
 * minutes), so a turn that waited for the user keeps its page.
 */
const DAEMON_IDLE_TIMEOUT_MS = 15 * 60_000;
const CLOSE_TIMEOUT_MS = 5_000;
/** The agent's own screenshot: bounded before it is read, a PNG of sane dimensions. */
const MAX_SCREENSHOT_BYTES = 5 * 1024 * 1024;
const MAX_SCREENSHOT_SIDE = 16_384;
/** Owner and mode bits mean what they say only on POSIX systems. */
const POSIX = process.platform !== "win32";
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export class BrowserCliSession {
  private closed = false;

  private constructor(
    readonly kind: BrowserKind,
    private readonly options: BrowserCliOptions,
    /** Private directory: sockets, config, transient screenshots. */
    readonly dir: string,
    /** The directory's identity when the host created it. */
    private readonly identity: { readonly dev: number; readonly ino: number },
    readonly session: string,
    private readonly cdpEndpoint: string | undefined,
  ) {}

  static async create(kind: BrowserKind, options: BrowserCliOptions, cdpEndpoint?: string): Promise<BrowserCliSession> {
    const root = await privateRoot(options.sandboxPolicy);
    const dir = await mkdtemp(join(root, "mab-"));
    try {
      await chmod(dir, 0o700);
      const info = await lstat(dir);
      if (!info.isDirectory() || info.isSymbolicLink() || (POSIX && ((process.getuid !== undefined && info.uid !== process.getuid()) || (info.mode & 0o077) !== 0))) {
        throw new BrowserActionError("browser_unavailable", "The browser's private directory is not private.");
      }
      const session = `${kind === "shared" ? "s" : "i"}${randomBytes(6).toString("hex")}`;
      if (join(dir, `${session}.sock`).length > MAX_SOCKET_PATH) {
        throw new BrowserActionError("browser_unavailable", "The browser's private socket directory path is too long on this system.");
      }
      const config = await open(join(dir, "config.json"), fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW ?? 0), 0o600);
      try { await config.writeFile("{}\n", "utf8"); } finally { await config.close(); }
      return new BrowserCliSession(kind, options, dir, { dev: info.dev, ino: info.ino }, session, kind === "shared" ? cdpEndpoint : undefined);
    } catch (error) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      throw error instanceof BrowserActionError ? error : new BrowserActionError("browser_unavailable", "The browser's private directory could not be prepared.");
    }
  }

  /** A private config and the execution allowlist, but no session, CDP,
   * daemon, batch or close command. Only the trusted command and --version. */
  static async checkVersion(
    options: BrowserCliOptions, signal: AbortSignal,
  ): Promise<BrowserReadiness["cli"]> {
    const probe = await BrowserCliSession.create("shared", options);
    let prepared: Awaited<ReturnType<typeof prepareSandboxedCommand>> | undefined;
    let safeToClean = true;
    try {
      signal.throwIfAborted();
      const env = probe.environment();
      prepared = await (options.prepare ?? prepareSandboxedCommand)({
        ...(options.sandboxPolicy === undefined ? {} : { policy: options.sandboxPolicy }),
        ...(options.sandboxEngine === undefined ? {} : { engine: options.sandboxEngine }),
        command: { command: options.command, args: ["--version"], cwd: options.workspace, env },
      });
      if (options.sandboxPolicy?.mode === "native" && !prepared.sandboxed) throw new Error("Sandbox unavailable.");
      signal.throwIfAborted();
      if (!await options.unchanged?.()) return { state: "failed" };
      signal.throwIfAborted();
      const result = await runPreparedProbe({ ...prepared, env: prepared.env ?? env }, signal);
      safeToClean = result.groupExitConfirmed !== false;
      if (result.timedOut || result.aborted) return { state: "timeout" };
      if (!safeToClean || result.code !== 0 || result.signal || result.spawnError || result.bufferExceeded) return { state: "failed" };
      const version = /^agent-browser v?(\d+\.\d+\.\d+)(?:\r?\n)?$/u.exec(result.stdout)?.[1];
      if (!version || result.stderr.trim()) return { state: "unverified" };
      const state = browserVersionState(version);
      return state === "unverified" ? { state } : { state, version };
    } finally {
      if (safeToClean) {
        try { await prepared?.cleanup?.(); }
        finally { await rm(probe.dir, { recursive: true, force: true }); }
      }
    }
  }

  /**
   * Run commands in order (`batch --bail`): the first failure stops the
   * rest. The answer has one entry per command; a command agent-browser
   * never reached is `ran: false`, never an empty success.
   */
  async run(commands: readonly (readonly string[])[], options: { readonly signal?: AbortSignal; readonly timeoutMs: number }): Promise<BrowserBatchStep[]> {
    if (this.closed) throw new BrowserActionError("shared_browser_revoked", "This turn's browser has been closed.");
    const { stdout, code } = await this.exec([...this.baseArgs(), "batch", "--bail"], JSON.stringify(commands), options);
    const parsed = parseBatch(stdout, this.cdpEndpoint);
    if (parsed.length > commands.length) throw new BrowserActionError("browser_action_failed", "The browser answered more steps than it was given.");
    const steps = commands.map((_, index): BrowserBatchStep => parsed[index] ?? { ok: false, ran: false, result: null, error: null });
    // A process that failed but reports every step done is not believed.
    if (code !== 0 && steps.every((step) => step.ok)) throw new BrowserActionError("browser_action_failed", "The browser exited with an error.");
    return steps;
  }

  /**
   * Read and remove the screenshot agent-browser wrote at `path` (a name the
   * host chose inside this session's directory), or fail. The file must be a
   * regular file with one link, owned by this user, written after `since`,
   * within the size bound, in the directory the host created; its bytes must
   * be a PNG. Nothing is read through a link, and nothing past the bound.
   */
  async takeScreenshot(path: string, since: number): Promise<Buffer> {
    const sameDir = async (): Promise<boolean> => {
      const info = await lstat(this.dir).catch(() => undefined);
      return info !== undefined && info.isDirectory() && !info.isSymbolicLink() && info.dev === this.identity.dev && info.ino === this.identity.ino;
    };
    if (dirname(path) !== this.dir) throw new BrowserActionError("screenshot_failed", "");
    if (!await sameDir()) throw new BrowserActionError("screenshot_unsafe", "");
    let handle: Awaited<ReturnType<typeof open>>;
    try {
      handle = await open(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      throw new BrowserActionError(code === "ENOENT" ? "screenshot_failed" : "screenshot_unsafe", "");
    }
    let identity: { readonly dev: number; readonly ino: number } | undefined;
    try {
      const info = await handle.stat();
      identity = { dev: info.dev, ino: info.ino };
      const born = info.birthtimeMs > 0 ? info.birthtimeMs : info.mtimeMs;
      if (!info.isFile() || info.nlink !== 1 || (POSIX && process.getuid !== undefined && info.uid !== process.getuid()) || born < since - 2_000) {
        throw new BrowserActionError("screenshot_unsafe", "");
      }
      if (info.size === 0) throw new BrowserActionError("screenshot_invalid", "");
      if (info.size > MAX_SCREENSHOT_BYTES) throw new BrowserActionError("screenshot_too_large", "");
      const bytes = Buffer.alloc(info.size + 1);
      let length = 0;
      while (length < bytes.length) {
        const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      // It grew while being read: not the file that was measured.
      if (length !== info.size) throw new BrowserActionError(length > info.size ? "screenshot_too_large" : "screenshot_invalid", "");
      if (!await sameDir()) throw new BrowserActionError("screenshot_unsafe", "");
      const image = bytes.subarray(0, length);
      if (!isPng(image)) throw new BrowserActionError("screenshot_invalid", "");
      return image;
    } finally {
      await handle.close().catch(() => undefined);
      // Remove only the file that was opened, in the directory the host made.
      const current = await lstat(path).catch(() => undefined);
      if (identity !== undefined && current !== undefined && current.dev === identity.dev && current.ino === identity.ino && await sameDir()) {
        await unlink(path).catch(() => undefined);
      }
    }
  }

  /**
   * End the session: ask agent-browser to close it, then remove the private
   * directory. For shared Chrome the caller revokes the capability first, so
   * nothing reaches the user's tabs. A daemon `close` cannot reach exits on
   * its own after its idle timeout; the host never signals a process by an
   * id read from a directory the sandbox can write.
   */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      await this.exec([...this.baseArgs(), "close"], undefined, { timeoutMs: CLOSE_TIMEOUT_MS });
    } catch { /* the daemon may already be gone */ }
    // `rm` removes a link it finds, never what it points to.
    await rm(this.dir, { recursive: true, force: true }).catch(() => undefined);
  }

  /** Whether this session's daemon still has its socket (tests and diagnostics). */
  daemonAlive(): boolean {
    return existsSync(join(this.dir, `${this.session}.sock`));
  }

  private baseArgs(): string[] {
    const args = ["--json", "--config", join(this.dir, "config.json"), "--content-boundaries", "--max-output", "60000", "--session", this.session];
    const network = this.options.sandboxPolicy?.mode !== undefined && this.options.sandboxPolicy.mode !== "off" ? this.options.sandboxPolicy.network : undefined;
    if (this.kind === "isolated" && network?.mode === "allowlist") args.push("--allowed-domains", network.allowlist.join(","));
    return args;
  }

  private environment(): Record<string, string> {
    const host = this.options.hostEnv ?? process.env;
    const env: Record<string, string> = {};
    for (const key of HOST_ENV_KEYS) {
      const value = host[key];
      if (typeof value === "string") env[key] = value;
    }
    Object.assign(env, {
      AGENT_BROWSER_SOCKET_DIR: this.dir,
      AGENT_BROWSER_CONFIG: join(this.dir, "config.json"),
      AGENT_BROWSER_RESTORE_SAVE: "never",
      AGENT_BROWSER_AUTOSAVE_INTERVAL_MS: "0",
      AGENT_BROWSER_IDLE_TIMEOUT_MS: String(DAEMON_IDLE_TIMEOUT_MS),
      NO_COLOR: "1",
    });
    if (this.cdpEndpoint !== undefined) env.AGENT_BROWSER_CDP = this.cdpEndpoint;
    return env;
  }

  private async exec(args: string[], input: string | undefined, options: { readonly signal?: AbortSignal; readonly timeoutMs: number }): Promise<{ readonly stdout: string; readonly code: number | null }> {
    const cancelled = (): BrowserActionError => new BrowserActionError("browser_cancelled", "The browser step was cancelled.");
    const aborted = (): boolean => options.signal?.aborted === true;
    if (aborted()) throw cancelled();
    const env = this.environment();
    let prepared: Awaited<ReturnType<typeof prepareSandboxedCommand>>;
    try {
      prepared = await (this.options.prepare ?? prepareSandboxedCommand)({
        ...(this.options.sandboxPolicy === undefined ? {} : { policy: this.options.sandboxPolicy }),
        ...(this.options.sandboxEngine === undefined ? {} : { engine: this.options.sandboxEngine }),
        command: { command: this.options.command, args, cwd: this.options.workspace, env },
      });
    } catch {
      throw new BrowserActionError("sandbox_unavailable", "The agent's sandbox could not prepare the browser.");
    }
    try {
      if (this.options.sandboxPolicy?.mode === "native" && !prepared.sandboxed) {
        throw new BrowserActionError("sandbox_unavailable", "The agent's sandbox could not prepare the browser.");
      }
      if (this.options.unchanged && !await this.options.unchanged()) {
        throw new BrowserActionError("browser_unavailable", "The agent's browser command changed.");
      }
      // Cancelled while the sandbox was being prepared: nothing starts.
      if (aborted()) throw cancelled();
      return await new Promise<{ stdout: string; code: number | null }>((resolve, reject) => {
        // Exact environment: only what this session and the sandbox put there.
        const childEnv: Record<string, string> = {};
        for (const [key, value] of Object.entries(prepared.env ?? env)) if (typeof value === "string") childEnv[key] = value;
        const child = spawn(prepared.command, [...prepared.args], { cwd: prepared.cwd, env: childEnv, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
        prepared.bindSandboxSocketLifetime?.(new Promise((done) => child.once("close", () => done())));
        const chunks: Buffer[] = [];
        let bytes = 0;
        let failure: BrowserActionError | undefined;
        const stop = (error: BrowserActionError): void => {
          failure ??= error;
          child.kill("SIGKILL");
        };
        const timer = setTimeout(() => stop(new BrowserActionError("browser_timeout", "The browser did not finish in time.")), options.timeoutMs);
        const onAbort = (): void => stop(cancelled());
        options.signal?.addEventListener("abort", onAbort, { once: true });
        child.stdout!.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > MAX_STDOUT_BYTES) stop(new BrowserActionError("browser_action_failed", "The browser's answer was too large."));
          else chunks.push(chunk);
        });
        child.stderr!.resume();
        child.once("error", (error: NodeJS.ErrnoException) => {
          failure ??= error.code === "ENOENT"
            ? new BrowserActionError("browser_command_missing", "agent-browser is not installed where this agent runs.")
            : new BrowserActionError("browser_action_failed", "The browser could not start.");
        });
        child.once("close", (code: number | null, signal: NodeJS.Signals | null) => {
          clearTimeout(timer);
          options.signal?.removeEventListener("abort", onAbort);
          if (failure !== undefined) reject(failure);
          else if (signal !== null) reject(new BrowserActionError("browser_action_failed", "The browser stopped unexpectedly."));
          else resolve({ stdout: Buffer.concat(chunks).toString("utf8"), code });
        });
        if (input !== undefined) {
          child.stdin!.on("error", () => undefined);
          child.stdin!.end(input);
        }
      });
    } finally {
      await prepared.cleanup?.().catch(() => undefined);
    }
  }
}

/**
 * The directory sessions live in: the sandbox's temporary root (which the
 * sandboxed process can write), created if missing, or the system's. Its
 * real path must be a directory owned by this user, or a sticky shared one
 * such as /tmp; never one others can rename entries in.
 */
async function privateRoot(policy: SandboxPolicy | undefined): Promise<string> {
  const sandboxed = policy !== undefined && policy.mode !== "off";
  const requested = sandboxed ? policy.tempRoot : existsSync("/tmp") ? "/tmp" : tmpdir();
  try {
    if (sandboxed) await mkdir(requested, { recursive: true, mode: 0o700 });
    const root = await realpath(requested);
    const info = await stat(root);
    const uid = process.getuid?.();
    const sticky = (info.mode & 0o1000) !== 0;
    const owned = uid === undefined || info.uid === uid;
    if (!info.isDirectory() || (POSIX && ((!owned && !(sticky && info.uid === 0)) || ((info.mode & 0o022) !== 0 && !sticky)))) {
      throw new Error("unsafe");
    }
    return root;
  } catch {
    throw new BrowserActionError("browser_unavailable", "The browser's temporary directory is missing or not private.");
  }
}

/** A PNG: the signature, then an IHDR chunk of sane dimensions. */
function isPng(image: Buffer): boolean {
  if (image.length < 33 || !image.subarray(0, 8).equals(PNG_SIGNATURE)) return false;
  if (image.readUInt32BE(8) !== 13 || image.toString("latin1", 12, 16) !== "IHDR") return false;
  const width = image.readUInt32BE(16);
  const height = image.readUInt32BE(20);
  return width > 0 && height > 0 && width <= MAX_SCREENSHOT_SIDE && height <= MAX_SCREENSHOT_SIDE;
}

/** agent-browser's `--json batch` answer: an array of steps, or one envelope for a refused batch. */
export function parseBatch(output: string, cdpEndpoint?: string): BrowserBatchStep[] {
  // The CLI can echo its environment in either an envelope or a failed step.
  // Check decoded strings before truncation, including a bare relay capability.
  const capability = cdpEndpoint?.match(/\/internal\/v1\/browser\/([^/]+)\/cdp$/u)?.[1];
  const diagnostic = (value: unknown): string | null => {
    if (typeof value !== "string") return null;
    if (cdpEndpoint && (value.includes(cdpEndpoint) || (capability && value.includes(capability)))) return "Chrome connection failed.";
    return value;
  };
  const text = output.trim();
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    const line = text.split("\n").reverse().find((candidate) => /^[[{]/u.test(candidate.trim()));
    try { value = line === undefined ? undefined : JSON.parse(line); } catch { value = undefined; }
  }
  if (Array.isArray(value)) {
    return value.map((step) => {
      const record = typeof step === "object" && step !== null ? step as Record<string, unknown> : {};
      const result = record.result;
      return {
        ok: record.success === true,
        ran: true,
        result: typeof result === "object" && result !== null && !Array.isArray(result) ? result as Record<string, unknown> : null,
        error: diagnostic(record.error),
      };
    });
  }
  const envelope = typeof value === "object" && value !== null ? value as Record<string, unknown> : undefined;
  throw new BrowserActionError("browser_action_failed", diagnostic(envelope?.error) ?? "The browser returned no answer.");
}
