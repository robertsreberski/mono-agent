import { constants as fsConstants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { createInterface, type Interface } from "node:readline";

import {
  describePiProviderAuth,
  loginPiOAuth,
  type PiOAuthLoginCallbacks,
  type PiOAuthManualCodePrompt,
} from "@mono-agent/turn/ai";
import { getOrCreatePiInstallationId } from "./pi-installation-id.js";

interface PiOAuthLoginIo {
  readonly ask: (question: string, options?: { readonly signal?: AbortSignal }) => Promise<string>;
  readonly write: (text: string) => void;
}

interface RunPiOAuthLoginOptions {
  readonly authPath?: string;
  /** Effective durable Pi auth path; never the temporary staged auth.json. */
  readonly deviceIdAuthPath?: string;
  readonly login?: typeof loginPiOAuth;
  readonly io?: PiOAuthLoginIo;
  readonly signal?: AbortSignal;
}

/**
 * Run Pi's provider-owned OAuth implementation with a complete terminal
 * callback surface. In particular, Anthropic races its localhost callback
 * against `onManualCodeInput`; Pi's generic CLI omits that callback even though
 * it prints instructions saying a final redirect URL can be pasted.
 *
 * The raw line is intentionally handed to the provider unchanged. Anthropic's
 * shipped parser extracts code/state from the full URL and validates state
 * against the PKCE verifier before token exchange.
 */
export async function runPiOAuthLogin(
  providerId: string,
  options: RunPiOAuthLoginOptions = {},
): Promise<void> {
  const supportsOAuth = describePiProviderAuth(providerId)?.methods.some((method) => method.type === "oauth");
  if (supportsOAuth !== true) {
    throw new Error(`Unknown bundled Pi OAuth provider: ${providerId}`);
  }
  assertPiOAuthLoginPersistenceSupported(process.platform);
  if (providerId === "openai" && options.deviceIdAuthPath === undefined) {
    throw new Error("ChatGPT sign-in requires the effective durable Pi auth path.");
  }
  const deviceId = providerId === "openai"
    ? await getOrCreatePiInstallationId(requireDeviceIdAuthPath(options.deviceIdAuthPath)) : undefined;

  const terminal = options.io === undefined ? createTerminalIo() : undefined;
  const io: PiOAuthLoginIo = options.io ?? terminal!.io;

  try {
    const callbacks: PiOAuthLoginCallbacks = {
      signal: options.signal ?? new AbortController().signal,
      onAuth: (info) => {
        io.write(`\nOpen this URL in your browser:\n${info.url}\n`);
        if (info.instructions !== undefined) io.write(`${info.instructions}\n`);
        io.write("\n");
      },
      onDeviceCode: (info) => {
        io.write(`\nOpen this URL in your browser:\n${info.verificationUri}\n`);
        io.write(`Enter code: ${info.userCode}\n\n`);
      },
      onProgress: (message) => io.write(`${message}\n`),
      onManualCodeInput: async (prompt) => await io.ask(
        manualCodeQuestion(providerId, prompt),
        prompt?.signal === undefined ? {} : { signal: prompt.signal },
      ),
      onSelect: async (prompt) => {
        io.write(`\n${prompt.message}\n`);
        prompt.options.forEach((option, index) => io.write(`  ${index + 1}. ${option.label}\n`));
        const answer = await io.ask(`Enter number (1-${prompt.options.length}): `);
        const selected = prompt.options[Number.parseInt(answer, 10) - 1]?.id;
        if (selected === undefined) throw new Error("No option was selected.");
        return selected;
      },
      onPrompt: async (prompt) => await io.ask(
        `${prompt.message}${prompt.placeholder === undefined ? "" : ` (${prompt.placeholder})`}: `,
      ),
    };
    // 0.83.0's OAuthCredential already carries `type: "oauth"`. Drop it from the
    // spread so the tag can stay written first, keeping the on-disk key order
    // byte-identical to what earlier versions produced.
    const { type: _tagged, ...credentials } = await (options.login ?? loginPiOAuth)(providerId, callbacks, deviceId === undefined ? undefined : { getDeviceId: () => deviceId });
    const authPath = options.authPath ?? "auth.json";
    const auth = await readAuth(authPath);
    await writeAuth(authPath, `${JSON.stringify({
      ...auth,
      [providerId]: { type: "oauth", ...credentials },
    }, null, 2)}\n`);
    io.write(`\nCredentials saved to ${authPath}\n`);
  } finally {
    terminal?.close();
  }
}

/**
 * The browser flows race a loopback callback against a pasted redirect URL,
 * and say so. Every other manual-code prompt (Anthropic's headless copy-code
 * flow) has no localhost callback, so it shows the provider's own wording.
 */
function manualCodeQuestion(providerId: string, prompt: PiOAuthManualCodePrompt | undefined): string {
  if (prompt !== undefined && !isLoopbackRedirect(prompt.placeholder)) {
    return `${prompt.message}\n> `;
  }
  return providerId === "openai"
    ? "If the localhost:1455 callback does not complete (including remote browsers or a busy port), paste the entire final redirect URL from the browser address bar:\n> "
    : "Paste the final redirect URL or authorization code " +
      "(its OAuth state will be validated), or wait for the localhost callback:\n> ";
}

function isLoopbackRedirect(placeholder: string | undefined): boolean {
  if (placeholder === undefined) return false;
  try {
    const url = new URL(placeholder);
    return (url.protocol === "http:" || url.protocol === "https:")
      && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  } catch {
    return false;
  }
}

/**
 * Terminal prompts for the helper. A pending question must never be abandoned
 * silently: readline closes when stdin reaches EOF or (in raw mode) on a typed
 * Ctrl-D, and without a listener a typed Ctrl-C byte also closes it. Each of
 * those leaves the login awaiting an answer with an empty event loop, so Node
 * would exit 0 without having logged in. Reject the pending question instead,
 * so the helper fails loudly with a non-zero exit.
 *
 * @internal Exported with injectable streams for deterministic input tests.
 */
export function createTerminalIo(streams: {
  readonly input: NodeJS.ReadableStream;
  readonly output: NodeJS.WritableStream;
  readonly terminal?: boolean;
} = { input: process.stdin, output: process.stdout }): { readonly io: PiOAuthLoginIo; readonly close: () => void } {
  const readline: Interface = createInterface({
    input: streams.input,
    output: streams.output,
    ...(streams.terminal === undefined ? {} : { terminal: streams.terminal }),
  });
  const pending = new Set<(error: Error) => void>();
  let closedByLogin = false;
  let inputError: Error | undefined;
  const failPending = (error: Error): void => {
    inputError ??= error;
    for (const reject of [...pending]) reject(error);
    pending.clear();
  };
  readline.on("SIGINT", () => {
    failPending(new Error("Login was cancelled from the terminal (Ctrl-C)."));
    readline.close();
  });
  readline.on("close", () => {
    if (!closedByLogin) {
      failPending(new Error("Terminal input closed before an answer was entered; login did not complete."));
    }
  });
  return {
    io: {
      ask: async (question, options = {}) => await new Promise<string>((resolve, reject) => {
        if (inputError !== undefined) {
          reject(inputError);
          return;
        }
        if (options.signal?.aborted === true) return;
        pending.add(reject);
        // An aborted question is superseded (for example, the localhost
        // callback won the race); its promise is intentionally left pending.
        options.signal?.addEventListener("abort", () => pending.delete(reject), { once: true });
        readline.question(question, options.signal === undefined ? {} : { signal: options.signal }, (answer) => {
          pending.delete(reject);
          resolve(answer);
        });
      }),
      write: (text) => { streams.output.write(text); },
    },
    close: () => {
      closedByLogin = true;
      readline.close();
    },
  };
}

/** @internal Exit status for the bundled helper: 0 saved, 1 failed, 2 usage. */
export async function piOAuthLoginExitCode(
  argv: readonly string[],
  options: Pick<RunPiOAuthLoginOptions, "authPath" | "io" | "login"> = {},
): Promise<number> {
  const [provider, ...extra] = argv;
  if (provider === undefined || (provider === "openai" ? extra.length !== 1 : extra.length > 0)) {
    process.stderr.write("Usage: mono-agent-pi-oauth-login <provider> [durable-auth-path-for-openai]\n");
    return 2;
  }
  try {
    await runPiOAuthLogin(provider, {
      ...options,
      ...(provider === "openai" ? { deviceIdAuthPath: extra[0]! } : {}),
    });
    return 0;
  } catch (error) {
    process.stderr.write(`Pi OAuth login failed: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

/**
 * Entry point of the bundled helper. Exit explicitly once login settles: a
 * provider's loopback callback server is closed with `server.close()` only, so
 * an idle browser connection (a preconnect or speculative socket) would
 * otherwise keep the event loop, and the waiting setup command, alive
 * indefinitely after the credential was written. auth.json is fully written and
 * closed before `runPiOAuthLogin` settles; stdout/stderr are flushed first.
 */
export async function runPiOAuthLoginEntry(
  argv: readonly string[],
  options: Pick<RunPiOAuthLoginOptions, "authPath" | "io" | "login"> = {},
): Promise<never> {
  const code = await piOAuthLoginExitCode(argv, options);
  await Promise.all([flushOutput(process.stdout), flushOutput(process.stderr)]);
  process.exit(code);
}

async function flushOutput(stream: NodeJS.WriteStream): Promise<void> {
  if (stream.destroyed || !stream.writable) return;
  await new Promise<void>((resolve) => {
    // Write callbacks run in order, so this fires after all earlier output.
    stream.write("", () => resolve());
  });
}

function requireDeviceIdAuthPath(path: string | undefined): string {
  if (path === undefined) throw new Error("ChatGPT sign-in requires the effective durable Pi auth path.");
  return path;
}

/** @internal Exported only for deterministic platform-policy tests. */
export function assertPiOAuthLoginPersistenceSupported(platform: NodeJS.Platform): void {
  if (platform === "win32") {
    throw new Error(
      "Direct Pi OAuth credential persistence is unavailable on Windows because symlink-safe owner-only writes cannot be verified.",
    );
  }
}

async function readAuth(path: string): Promise<Record<string, unknown>> {
  let handle: FileHandle | undefined;
  let contents: string;
  try {
    handle = await open(
      path,
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
    );
    if (!(await handle.stat()).isFile()) {
      throw new Error(`${path} must be a regular file.`);
    }
    contents = await handle.readFile("utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  } finally {
    await handle?.close();
  }
  const parsed: unknown = JSON.parse(contents);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${path} must contain a JSON object.`);
  }
  return parsed as Record<string, unknown>;
}

async function writeAuth(path: string, contents: string): Promise<void> {
  let handle: FileHandle | undefined;
  try {
    handle = await open(
      path,
      fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK | fsConstants.O_CREAT,
      0o600,
    );
    if (!(await handle.stat()).isFile()) {
      throw new Error(`${path} must be a regular file.`);
    }
    // Tighten an existing file through the already-open inode before replacing
    // its contents, so new credentials are never exposed under an old mode.
    await handle.chmod(0o600);
    // O_WRONLY opens at offset zero. Truncate explicitly so a shorter JSON
    // replacement cannot retain bytes from the prior credential store.
    await handle.truncate(0);
    await handle.writeFile(contents, "utf8");
  } finally {
    await handle?.close();
  }
}
