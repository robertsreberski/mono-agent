import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

import { prepareSandboxedCommand } from "@mono-agent/turn/host/sandbox";
import type { SandboxEngine, SandboxPolicy } from "@mono-agent/turn/host/types";

import { BrowserActionError, type BrowserKind } from "./browser-actions.js";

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
 */

export interface BrowserCliOptions {
  /** The trusted executable (`tools.web.fetch.browserCommand`, default `agent-browser`). */
  readonly command: string;
  readonly workspace: string;
  readonly sandboxPolicy?: SandboxPolicy;
  readonly sandboxEngine?: SandboxEngine;
  /** Test seam: the sandbox preparation (production: the host sandbox). */
  readonly prepare?: typeof prepareSandboxedCommand;
  /** Test seam: the host environment the allowlist reads from. */
  readonly hostEnv?: Readonly<Record<string, string | undefined>>;
}

export interface BrowserBatchStep {
  readonly ok: boolean;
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
/** A daemon nobody talks to exits on its own after this long, even if cleanup never ran. */
const DAEMON_IDLE_TIMEOUT_MS = 10 * 60_000;
const CLOSE_TIMEOUT_MS = 5_000;

export class BrowserCliSession {
  private closed = false;

  private constructor(
    readonly kind: BrowserKind,
    private readonly options: BrowserCliOptions,
    /** Private directory: sockets, config, transient screenshots. */
    readonly dir: string,
    readonly session: string,
    private readonly cdpEndpoint: string | undefined,
  ) {}

  static async create(kind: BrowserKind, options: BrowserCliOptions, cdpEndpoint?: string): Promise<BrowserCliSession> {
    const policy = options.sandboxPolicy;
    const root = policy !== undefined && policy.mode !== "off" ? policy.tempRoot : existsSync("/tmp") ? "/tmp" : tmpdir();
    const dir = await mkdtemp(join(root, "mab-"));
    await chmod(dir, 0o700);
    const session = `${kind === "shared" ? "s" : "i"}${randomBytes(6).toString("hex")}`;
    if (join(dir, `${session}.sock`).length > MAX_SOCKET_PATH) {
      await rm(dir, { recursive: true, force: true });
      throw new BrowserActionError("browser_unavailable", "The browser's private socket directory path is too long on this system.");
    }
    await writeFile(join(dir, "config.json"), "{}\n", { encoding: "utf8", mode: 0o600 });
    return new BrowserCliSession(kind, options, dir, session, kind === "shared" ? cdpEndpoint : undefined);
  }

  /** Run commands in order (`batch --bail`): the first failure stops the rest. */
  async run(commands: readonly (readonly string[])[], options: { readonly signal?: AbortSignal; readonly timeoutMs: number }): Promise<BrowserBatchStep[]> {
    if (this.closed) throw new BrowserActionError("shared_browser_revoked", "This turn's browser has been closed.");
    const output = await this.exec([...this.baseArgs(), "batch", "--bail"], JSON.stringify(commands), options);
    return parseBatch(output);
  }

  /**
   * End the session: ask agent-browser to close it, then make sure its daemon
   * is gone and remove the private directory. For shared Chrome the caller
   * revokes the capability first, so nothing reaches the user's tabs.
   */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      await this.exec([...this.baseArgs(), "close"], undefined, { timeoutMs: CLOSE_TIMEOUT_MS });
    } catch { /* the daemon may already be gone */ }
    try {
      const pid = Number.parseInt(await readFile(join(this.dir, `${this.session}.pid`), "utf8"), 10);
      if (Number.isSafeInteger(pid) && pid > 1) process.kill(pid, "SIGTERM");
    } catch { /* no pid file, or the process already exited */ }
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

  private async exec(args: string[], input: string | undefined, options: { readonly signal?: AbortSignal; readonly timeoutMs: number }): Promise<string> {
    if (options.signal?.aborted === true) throw new BrowserActionError("browser_cancelled", "The browser step was cancelled.");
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
      return await new Promise<string>((resolve, reject) => {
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
        const onAbort = (): void => stop(new BrowserActionError("browser_cancelled", "The browser step was cancelled."));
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
        child.once("close", () => {
          clearTimeout(timer);
          options.signal?.removeEventListener("abort", onAbort);
          if (failure !== undefined) reject(failure);
          else resolve(Buffer.concat(chunks).toString("utf8"));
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

/** agent-browser's `--json batch` answer: an array of steps, or one envelope for a refused batch. */
export function parseBatch(output: string): BrowserBatchStep[] {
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
        result: typeof result === "object" && result !== null && !Array.isArray(result) ? result as Record<string, unknown> : null,
        error: typeof record.error === "string" ? record.error : null,
      };
    });
  }
  const envelope = typeof value === "object" && value !== null ? value as Record<string, unknown> : undefined;
  throw new BrowserActionError("browser_action_failed", typeof envelope?.error === "string" ? envelope.error : "The browser returned no answer.");
}
