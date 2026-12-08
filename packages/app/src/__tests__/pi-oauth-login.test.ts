import { execFile, execFileSync, spawn } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { mkdtemp, open, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { loginPiOAuth, type PiOAuthLoginCallbacks } from "@mono-agent/turn/ai";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

import {
  assertPiOAuthLoginPersistenceSupported,
  createTerminalIo,
  runPiOAuthLogin,
} from "../providers/pi-oauth-login.js";

const dirs: string[] = [];
const execFileAsync = promisify(execFile);
const wrongStateFixtureReportPrefix = "mono-agent-pi-oauth-wrong-state:";
const wrongStateFixture = fileURLToPath(new URL("./fixtures/pi-oauth-wrong-state.mjs", import.meta.url));
const entryFixture = fileURLToPath(new URL("./fixtures/pi-oauth-login-entry.ts", import.meta.url));
const entryFixtureCaseTimeoutMs = 20_000;
const entryFixtureStartupLimitMs = 10_000;
const loginSettledMarker = "login settled\n";

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("Pi OAuth terminal wrapper", () => {
  it("fails closed where final-component symlink safety is unavailable", () => {
    expect(() => assertPiOAuthLoginPersistenceSupported("win32")).toThrow(
      /symlink-safe owner-only writes cannot be verified/u,
    );
    expect(() => assertPiOAuthLoginPersistenceSupported("linux")).not.toThrow();
    expect(() => assertPiOAuthLoginPersistenceSupported("darwin")).not.toThrow();
  });

  it.skipIf(process.platform === "win32")("hands a pasted full redirect URL unchanged to the provider and preserves sibling credentials", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mono-agent-pi-oauth-wrapper-"));
    dirs.push(dir);
    const authPath = join(dir, "auth.json");
    await writeFile(authPath, `${JSON.stringify({ sibling: { type: "api_key", key: "keep" } })}\n`, { mode: 0o644 });

    const redirect = "http://localhost:53692/callback?code=test-code&state=expected-state";
    const questions: string[] = [];
    let received = "";
    const login = vi.fn(async (_providerId: string, callbacks: PiOAuthLoginCallbacks) => {
      expect(callbacks.signal).toBeInstanceOf(AbortSignal);
      expect(callbacks.signal?.aborted).toBe(false);
      callbacks.onAuth({
        url: "https://claude.ai/oauth/authorize?state=expected-state",
      });
      received = await callbacks.onManualCodeInput?.() ?? "";
      const parsed = new URL(received);
      if (parsed.searchParams.get("state") !== "expected-state") throw new Error("OAuth state mismatch");
      if (parsed.searchParams.get("code") === null) throw new Error("Missing authorization code");
      return { type: "oauth", access: "access", refresh: "refresh", expires: Date.now() + 60_000 };
    });

    await runPiOAuthLogin("anthropic", {
      authPath,
      login,
      io: {
        ask: async (question) => {
          questions.push(question);
          return redirect;
        },
        write: vi.fn(),
      },
    });

    expect(received).toBe(redirect);
    expect(questions).toEqual([expect.stringMatching(/OAuth state will be validated/u)]);
    expect(JSON.parse(await readFile(authPath, "utf8"))).toEqual({
      sibling: { type: "api_key", key: "keep" },
      anthropic: { type: "oauth", access: "access", refresh: "refresh", expires: expect.any(Number) },
    });
    expect((await stat(authPath)).mode & 0o777).toBe(0o600);
  });

  it.skipIf(process.platform === "win32")("passes a durable ID across staged ChatGPT logins and a full manual redirect URL", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mono-agent-openai-oauth-wrapper-"));
    dirs.push(dir);
    const durablePath = join(dir, "durable.json");
    const stagedPath = join(dir, "staged.json");
    const redirect = "http://127.0.0.1:1455/auth/callback?code=fake&state=expected&client_id=fake-issued";
    const ids: string[] = [];
    const login: typeof loginPiOAuth = vi.fn(async (_providerId, callbacks, options) => {
      if (options?.getDeviceId === undefined) throw new Error("Missing device ID");
      ids.push(options.getDeviceId());
      expect(await callbacks.onManualCodeInput?.()).toBe(redirect);
      return { type: "oauth", access: "fake-access", refresh: "fake-refresh", expires: 4_200_000_000_000, clientId: "fake-issued" };
    });
    for (let index = 0; index < 2; index += 1) {
      await runPiOAuthLogin("openai", { authPath: stagedPath, deviceIdAuthPath: durablePath,
        login, io: { ask: async () => redirect, write: vi.fn() } });
    }
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBe(ids[1]);
    expect(JSON.parse(await readFile(stagedPath, "utf8")).openai.clientId).toBe("fake-issued");
  });

  it.skipIf(process.platform === "win32")("keeps terminal notifications, selections, prompts and cancellation wired to the login facade", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mono-agent-pi-oauth-callbacks-"));
    dirs.push(dir);
    const controller = new AbortController();
    const questions: string[] = [];
    const output: string[] = [];
    const login: typeof loginPiOAuth = async (providerId, callbacks) => {
      expect(providerId).toBe("anthropic");
      expect(callbacks.signal).toBe(controller.signal);
      callbacks.onAuth({ url: "https://example.invalid/login", instructions: "Fictional instructions" });
      callbacks.onDeviceCode({ verificationUri: "https://example.invalid/device", userCode: "FAKE-CODE" });
      callbacks.onProgress?.("Fictional progress");
      expect(await callbacks.onSelect({ message: "Choose flow", options: [{ id: "browser", label: "Browser" }] }))
        .toBe("browser");
      expect(await callbacks.onPrompt({ message: "Enter value", placeholder: "example" })).toBe("1");
      return { access: "fake-access", refresh: "fake-refresh", expires: 4_200_000_000_000 };
    };
    await runPiOAuthLogin("anthropic", {
      authPath: join(dir, "auth.json"), signal: controller.signal, login,
      io: { ask: async (question) => { questions.push(question); return "1"; }, write: (text) => output.push(text) },
    });
    expect(questions).toEqual(["Enter number (1-1): ", "Enter value (example): "]);
    expect(output.join("")).toContain("Fictional instructions\n\n");
    expect(output.join("")).toContain("Enter code: FAKE-CODE\n\n");
    expect(output.join("")).toContain("Fictional progress\n");
  });

  it.skipIf(process.platform === "win32")("shows the provider's own copy-code prompt and keeps the callback wording for browser races", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mono-agent-pi-oauth-manual-"));
    dirs.push(dir);
    const questions: string[] = [];
    const login: typeof loginPiOAuth = async (_providerId, callbacks) => {
      await callbacks.onManualCodeInput?.({
        message: "Paste the code Anthropic shows after you sign in:",
        placeholder: "code#state",
      });
      await callbacks.onManualCodeInput?.({
        message: "Complete login in your browser, or paste the authorization code / redirect URL here:",
        placeholder: "http://localhost:53692/callback",
      });
      return { access: "fake-access", refresh: "fake-refresh", expires: 4_200_000_000_000 };
    };

    await runPiOAuthLogin("anthropic", {
      authPath: join(dir, "auth.json"), login,
      io: { ask: async (question) => { questions.push(question); return "fictional"; }, write: vi.fn() },
    });

    expect(questions).toEqual([
      "Paste the code Anthropic shows after you sign in:\n> ",
      expect.stringMatching(/OAuth state will be validated\), or wait for the localhost callback:\n> $/u),
    ]);
    expect(questions[0]).not.toMatch(/localhost/u);
  });

  it("keeps Anthropic's shipped code/state validation when its fixed callback port is occupied", async () => {
    const { stdout } = await execFileAsync(process.execPath, [wrongStateFixture], {
      encoding: "utf8",
      env: { ...process.env, PI_OAUTH_CALLBACK_HOST: "127.0.0.1" },
      maxBuffer: 1024 * 1024,
      timeout: 10_000,
    });
    const reportLine = stdout.split("\n")
      .find((line) => line.startsWith(wrongStateFixtureReportPrefix));
    if (reportLine === undefined) throw new Error("Pi wrong-state fixture did not report its result");

    expect(JSON.parse(reportLine.slice(wrongStateFixtureReportPrefix.length))).toEqual({
      error: "OAuth state mismatch",
      fallbackPrompts: 0,
      fixedPort: 53692,
      interceptedBinds: 1,
      isolatedPort: expect.any(Number),
      manualInputs: 1,
      methodSelections: 1,
      occupation: expect.stringMatching(/^(ambient|fixture)$/u),
      tokenExchangeAttempts: 0,
    });
  }, 15_000);

  it.skipIf(process.platform === "win32")("refuses a symlinked auth path without changing its victim", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mono-agent-pi-oauth-wrapper-"));
    dirs.push(dir);
    const victimPath = join(dir, "victim.json");
    const authPath = join(dir, "auth.json");
    const victimContents = '{"victim":"must remain unchanged"}\n';
    await writeFile(victimPath, victimContents, { mode: 0o600 });
    await symlink(victimPath, authPath);

    await expect(withCwd(dir, () => runPiOAuthLogin("anthropic", {
      login: stubLogin({ access: "new-access", refresh: "new-refresh" }),
      io: { ask: async () => "", write: vi.fn() },
    }))).rejects.toMatchObject({
      code: expect.stringMatching(/^(?:ELOOP|EMLINK)$/u),
    });

    expect(await readFile(victimPath, "utf8")).toBe(victimContents);
  });

  it.skipIf(process.platform === "win32")("rejects a FIFO auth path without blocking", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mono-agent-pi-oauth-wrapper-"));
    dirs.push(dir);
    const authPath = join(dir, "auth.json");
    await execFileAsync("mkfifo", [authPath]);

    const pending = runPiOAuthLogin("anthropic", {
      authPath,
      login: stubLogin({ access: "new-access", refresh: "new-refresh" }),
      io: { ask: async () => "", write: vi.fn() },
    });
    let blockTimer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      pending.then(
        () => ({ kind: "resolved" as const }),
        (error: unknown) => ({ kind: "rejected" as const, error }),
      ),
      new Promise<{ readonly kind: "blocked" }>((resolveBlocked) => {
        blockTimer = setTimeout(() => resolveBlocked({ kind: "blocked" }), 500);
      }),
    ]);
    if (blockTimer !== undefined) clearTimeout(blockTimer);

    if (outcome.kind === "blocked") {
      // Let a regressed blocking reader finish so cleanup cannot strand the
      // test worker after the bounded assertion records the failure.
      const writer = await open(
        authPath,
        fsConstants.O_WRONLY | fsConstants.O_NONBLOCK,
      );
      await writer.close();
      await Promise.allSettled([pending]);
    }
    expect(outcome.kind).not.toBe("blocked");
    expect(outcome.kind).toBe("rejected");
    if (outcome.kind !== "rejected") return;
    expect(outcome.error).toEqual(expect.objectContaining({
      message: expect.stringMatching(/must be a regular file/u),
    }));
  });

  it.skipIf(process.platform === "win32")("rejects a missing auth path replaced by a FIFO before write", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mono-agent-pi-oauth-wrapper-"));
    dirs.push(dir);
    const authPath = join(dir, "auth.json");
    let fifoInstalled = false;
    const credentials = {
      access: "new-access",
      refresh: "new-refresh",
      toJSON: () => {
        if (!fifoInstalled) {
          execFileSync("mkfifo", [authPath]);
          fifoInstalled = true;
        }
        return { access: "new-access", refresh: "new-refresh" };
      },
    };

    const pending = runPiOAuthLogin("anthropic", {
      authPath,
      login: stubLogin(credentials),
      io: { ask: async () => "", write: vi.fn() },
    });
    let blockTimer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      pending.then(
        () => ({ kind: "resolved" as const }),
        (error: unknown) => ({ kind: "rejected" as const, error }),
      ),
      new Promise<{ readonly kind: "blocked" }>((resolveBlocked) => {
        blockTimer = setTimeout(() => resolveBlocked({ kind: "blocked" }), 500);
      }),
    ]);
    if (blockTimer !== undefined) clearTimeout(blockTimer);

    if (outcome.kind === "blocked") {
      const reader = await open(
        authPath,
        fsConstants.O_RDONLY | fsConstants.O_NONBLOCK,
      );
      await Promise.allSettled([pending]);
      await reader.close();
    }
    expect(outcome.kind).not.toBe("blocked");
    expect(outcome.kind).toBe("rejected");
    expect((await stat(authPath)).isFIFO()).toBe(true);
  });

  it.skipIf(process.platform === "win32")("truncates an existing auth file before writing a shorter replacement", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mono-agent-pi-oauth-wrapper-"));
    dirs.push(dir);
    const authPath = join(dir, "auth.json");
    await writeFile(authPath, `${JSON.stringify({
      anthropic: { type: "oauth", access: "x".repeat(4_096), refresh: "old-refresh" },
    }, null, 2)}\n`, { mode: 0o600 });

    const credentials = { access: "new-access", refresh: "new-refresh" };
    await runPiOAuthLogin("anthropic", {
      authPath,
      login: stubLogin(credentials),
      io: { ask: async () => "", write: vi.fn() },
    });

    expect(await readFile(authPath, "utf8")).toBe(`${JSON.stringify({
      anthropic: { type: "oauth", expires: 4_200_000_000_000, ...credentials },
    }, null, 2)}\n`);
  });

  it.skipIf(process.platform === "win32")("preserves missing-file behavior by creating an owner-only auth store", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mono-agent-pi-oauth-wrapper-"));
    dirs.push(dir);
    const authPath = join(dir, "auth.json");
    const credentials = { access: "new-access", refresh: "new-refresh" };

    await runPiOAuthLogin("anthropic", {
      authPath,
      login: stubLogin(credentials),
      io: { ask: async () => "", write: vi.fn() },
    });

    expect(JSON.parse(await readFile(authPath, "utf8"))).toEqual({
      anthropic: { type: "oauth", expires: 4_200_000_000_000, ...credentials },
    });
    expect((await stat(authPath)).mode & 0o777).toBe(0o600);
  });
});

describe("Pi OAuth helper process lifecycle", () => {
  it.skipIf(process.platform === "win32")("exits once login settles even while an idle callback connection stays open", async () => {
    const result = await runEntryFixture("idle-callback", { keepStdinOpen: true, killAfterMs: 10_000 });

    expect(result).toMatchObject({ code: 0, signal: null, killed: false });
    expect(result.stdout).toContain("Credentials saved to auth.json");
    expect(JSON.parse(await readFile(join(result.cwd, "auth.json"), "utf8"))).toEqual({
      anthropic: { type: "oauth", access: "fictional-access", refresh: "fictional-refresh", expires: 4_200_000_000_000 },
    });
  }, entryFixtureCaseTimeoutMs);

  it.skipIf(process.platform === "win32")("control: the same idle connection keeps a process alive without the explicit exit", async () => {
    const result = await runEntryFixture("idle-callback-no-exit", {
      keepStdinOpen: true, killAfterMs: 3_000, waitForLoginSettlement: true,
    });

    // The credential was written and login settled, yet the process had to be
    // killed: this is the hang the explicit exit removes.
    expect(result.stdout).toContain("login settled");
    expect(result.killed).toBe(true);
    expect(result.signal).toBe("SIGKILL");
  }, entryFixtureCaseTimeoutMs);

  it.skipIf(process.platform === "win32")("fails loudly when terminal input closes before a selection is answered", async () => {
    const result = await runEntryFixture("terminal-select", { keepStdinOpen: false, killAfterMs: 10_000 });

    expect(result).toMatchObject({ code: 1, killed: false });
    expect(result.stdout).toContain("Enter number (1-2): ");
    expect(result.stderr).toContain(
      "Pi OAuth login failed: Terminal input closed before an answer was entered; login did not complete.",
    );
    await expect(stat(join(result.cwd, "auth.json"))).rejects.toMatchObject({ code: "ENOENT" });
  }, entryFixtureCaseTimeoutMs);

  it("joins delayed scratch allocation when the lifecycle fixture times out", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "mono-agent-pi-oauth-delayed-"));
    dirs.push(scratch);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let finish!: () => Promise<void>;
    const run = runEntryFixture("idle-callback-no-exit", { keepStdinOpen: true, killAfterMs: 3_000 }, {
      allocate: async () => { await gate; return scratch; },
      onFinished: (cleanup) => { finish = cleanup; },
    });
    const aborted = expect(run).rejects.toMatchObject({ name: "AbortError" });
    // Fire the real finish hook at the timeout boundary, before allocation
    // returns. No real Vitest failure or extra wall-clock budget is needed.
    const teardown = finish();
    const waited = await Promise.race([
      teardown.then(() => false),
      new Promise<boolean>((resolve) => setImmediate(() => resolve(true))),
    ]);
    release();
    await Promise.all([teardown, aborted]);
    expect(waited).toBe(true);
    await expect(stat(scratch)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("Pi OAuth terminal input", () => {
  it("answers a question from terminal input", async () => {
    const { input, output, terminal } = fakeTerminal();
    const answer = terminal.io.ask("Enter number (1-2): ");
    input.write("2\r");
    await expect(answer).resolves.toBe("2");
    terminal.close();
    expect(output.read()?.toString()).toContain("Enter number (1-2): ");
  });

  it("rejects a pending question when input reaches EOF instead of settling silently", async () => {
    const { input, terminal } = fakeTerminal();
    const answer = terminal.io.ask("Enter number (1-2): ");
    input.end();
    await expect(answer).rejects.toThrow(/Terminal input closed before an answer was entered/u);
    await expect(terminal.io.ask("Again: ")).rejects.toThrow(/Terminal input closed/u);
  });

  it("rejects a pending question on a typed Ctrl-C or Ctrl-D byte", async () => {
    for (const key of ["\u0003", "\u0004"]) {
      const { input, terminal } = fakeTerminal();
      const answer = terminal.io.ask("Enter number (1-2): ");
      input.write(key);
      await expect(answer).rejects.toThrow(key === "\u0003"
        ? /cancelled from the terminal \(Ctrl-C\)/u
        : /Terminal input closed before an answer was entered/u);
    }
  });

  it("withdraws a superseded question so the next one receives the answer", async () => {
    const { input, terminal } = fakeTerminal();
    const controller = new AbortController();
    const superseded = terminal.io.ask("Paste the redirect URL:\n> ", { signal: controller.signal });
    controller.abort();
    const next = terminal.io.ask("Enter value: ");
    input.write("fictional\r");
    await expect(next).resolves.toBe("fictional");
    terminal.close();
    // Closing deliberately after login neither answers nor rejects it.
    await expect(Promise.race([superseded, Promise.resolve("still pending")])).resolves.toBe("still pending");
  });
});

function fakeTerminal(): { input: PassThrough; output: PassThrough; terminal: ReturnType<typeof createTerminalIo> } {
  const input = new PassThrough();
  const output = new PassThrough();
  return { input, output, terminal: createTerminalIo({ input, output, terminal: true }) };
}

type EntryFixtureLifecycle = {
  allocate: () => Promise<string>;
  onFinished: (cleanup: () => Promise<void>) => void;
};

async function runEntryFixture(
  mode: string,
  options: { readonly keepStdinOpen: boolean; readonly killAfterMs: number; readonly waitForLoginSettlement?: true },
  lifecycle: EntryFixtureLifecycle = {
    allocate: () => mkdtemp(join(tmpdir(), "mono-agent-pi-oauth-entry-")),
    onFinished: onTestFinished,
  },
) {
  const deadline = performance.now() + entryFixtureCaseTimeoutMs;
  const cancellation = new AbortController();
  let closed: Promise<[number | null, NodeJS.Signals | null]> | undefined;
  let stop: (() => void) | undefined;
  // Defer allocation so the hook owns its promise before work can begin.
  const allocation = Promise.resolve().then(lifecycle.allocate);
  lifecycle.onFinished(async () => {
    cancellation.abort();
    stop?.();
    await closed;
    const scratch = await allocation.catch(() => undefined);
    if (scratch) await rm(scratch, { recursive: true, force: true });
  });

  const require = createRequire(import.meta.url);
  const viteNode = createRequire(require.resolve("vitest/package.json")).resolve("vite-node/vite-node.mjs");
  const cwd = await allocation;
  cancellation.signal.throwIfAborted();
  if (performance.now() >= deadline) throw new Error("OAuth fixture deadline expired before launch.");
  const child = spawn(process.execPath, [viteNode, entryFixture, mode], {
    cwd,
    env: { ...process.env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let spawnError: Error | undefined;
  child.once("error", (error) => { spawnError = error; });
  closed = new Promise((resolve) => child.once("close", (code, signal) => resolve([code, signal])));
  type StopReason = "startup" | "observation" | "deadline" | "teardown";
  let stopReason: StopReason | undefined;
  let killed = false;
  const kill = (reason: StopReason) => {
    if (stopReason !== undefined) return;
    stopReason = reason;
    killed = child.kill("SIGKILL");
  };
  stop = () => kill("teardown");
  const awaitingSettlement = options.waitForLoginSettlement === true;
  let observing = !awaitingSettlement;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = (delay: number, reason: "startup" | "observation") => {
    const remaining = Math.floor(deadline - performance.now());
    // Never count a shortened post-settlement window as proof of liveness.
    if (remaining < delay) kill("deadline");
    else timer = setTimeout(() => kill(reason), delay);
  };
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk;
    if (!observing && stopReason === undefined && stdout.includes(loginSettledMarker)) {
      observing = true;
      clearTimeout(timer);
      arm(options.killAfterMs, "observation");
    }
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  arm(awaitingSettlement ? entryFixtureStartupLimitMs : options.killAfterMs,
    awaitingSettlement ? "startup" : "observation");
  if (!options.keepStdinOpen) child.stdin.end();
  try {
    const [code, signal] = await closed;
    if (spawnError) throw spawnError;
    if (stopReason === "startup") throw new Error("OAuth fixture did not report login settlement before the startup watchdog.");
    if (stopReason === "deadline") throw new Error("OAuth fixture could not complete its observation within the case deadline.");
    return { cwd, code, signal, killed, stdout, stderr };
  } finally {
    clearTimeout(timer);
    stop = undefined;
    child.stdin.destroy();
  }
}

function stubLogin(credentials: { access: string; refresh: string; toJSON?: () => unknown }): typeof loginPiOAuth {
  return vi.fn(async () => ({ expires: 4_200_000_000_000, ...credentials }));
}

async function withCwd<T>(cwd: string, run: () => Promise<T>): Promise<T> {
  const previous = process.cwd();
  try {
    process.chdir(cwd);
    return await run();
  } finally {
    process.chdir(previous);
  }
}
