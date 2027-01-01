import { spawn, type ChildProcess } from "node:child_process";
import { accessSync, constants as fsConstants, openSync, readSync, closeSync, rmSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The browser the PDF export draws pages, diagrams and images with: one
 * already installed on the console's computer, never downloaded, started
 * headless for one export and killed afterwards.
 *
 * It is spoken to over `--remote-debugging-pipe` (the DevTools protocol on
 * file descriptors 3 and 4), so no port is opened. Each start gets a fresh
 * temporary profile, removed when the browser is gone; Chrome's own sandbox
 * stays on. DNS, proxied connections and WebRTC are refused at start, and the
 * caller intercepts every request the pages make.
 */

/** Installed Chrome, Chromium and Edge, in order of preference. */
export function pdfBrowserCandidates(platform: NodeJS.Platform = process.platform, home: string = homedir()): string[] {
  if (platform === "darwin") {
    const apps: ReadonlyArray<readonly [string, string]> = [
      ["Google Chrome.app", "Google Chrome"], ["Chromium.app", "Chromium"], ["Microsoft Edge.app", "Microsoft Edge"],
    ];
    return apps.flatMap(([app, binary]) => ["/Applications", join(home, "Applications")]
      .map((folder) => join(folder, app, "Contents", "MacOS", binary)));
  }
  if (platform === "linux") {
    return [
      "/usr/bin/google-chrome-stable", "/usr/bin/google-chrome", "/opt/google/chrome/chrome",
      "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/lib/chromium/chromium",
      "/usr/bin/microsoft-edge-stable", "/usr/bin/microsoft-edge", "/opt/microsoft/msedge/msedge",
    ];
  }
  return [];
}

/**
 * Whether `path` can be started here: executable, and not a wrapper that
 * hands over to a Snap package, whose private `/tmp` would hide the profile.
 */
export function usablePdfBrowser(path: string): boolean {
  try {
    accessSync(path, fsConstants.X_OK);
    const handle = openSync(path, "r");
    try {
      const head = Buffer.alloc(4096);
      const length = readSync(handle, head, 0, head.length, 0);
      const text = head.subarray(0, length).toString("latin1");
      return !(text.startsWith("#!") && /\bsnap\b/u.test(text));
    } finally { closeSync(handle); }
  } catch { return false; }
}

/** The first usable installed browser, or undefined. */
export function findPdfBrowser(options: {
  readonly platform?: NodeJS.Platform;
  readonly home?: string;
  readonly usable?: (path: string) => boolean;
} = {}): string | undefined {
  const usable = options.usable ?? usablePdfBrowser;
  return pdfBrowserCandidates(options.platform, options.home).find((path) => usable(path));
}

/** Start flags. Headless, no first-run work, no background traffic, no network. */
export function pdfBrowserArguments(profile: string): string[] {
  return [
    "--headless",
    "--remote-debugging-pipe",
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--use-mock-keychain",
    "--password-store=basic",
    "--hide-scrollbars",
    // Two device pixels per CSS px everywhere, frames in other processes included.
    "--force-device-scale-factor=2",
    "--mute-audio",
    "--disable-extensions",
    "--disable-component-extensions-with-background-pages",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-default-apps",
    "--disable-sync",
    "--disable-breakpad",
    "--disable-crash-reporter",
    "--disable-domain-reliability",
    "--disable-client-side-phishing-detection",
    "--no-pings",
    "--metrics-recording-only",
    "--disable-features=Translate,OptimizationHints,MediaRouter,DialMediaRouteProvider,AutofillServerCommunication,CertificateTransparencyComponentUpdater",
    // No name resolves, IP literals included; every proxied connection goes to
    // a proxy that cannot resolve; WebRTC may only use that proxy.
    "--host-resolver-rules=MAP * ~NOTFOUND",
    "--proxy-server=http://proxy.invalid:9",
    "--proxy-bypass-list=<-loopback>",
    "--webrtc-ip-handling-policy=disable_non_proxied_udp",
    "about:blank",
  ];
}

export interface PdfBrowserEvent {
  readonly method: string;
  readonly params: Record<string, unknown>;
  readonly sessionId?: string;
}

/** One running browser. `dispose` kills it with every helper process and removes its profile. */
export interface PdfBrowser {
  send<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<T>;
  /** Returns a function that removes the listener. */
  onEvent(listener: (event: PdfBrowserEvent) => void): () => void;
  /** Kills the browser's whole process group at once. Synchronous, so it is safe in any handler. */
  kill(): void;
  /** Kills it, waits for it to exit and removes the profile. */
  dispose(): Promise<void>;
  readonly pid: number | undefined;
  readonly profile: string;
}

/** Browsers alive in this process, killed should the process exit without disposing them. */
const live = new Map<ChildProcess, string>();
let exitHook = false;
function watchExit(): void {
  if (exitHook) return;
  exitHook = true;
  process.once("exit", () => {
    for (const [child, profile] of live) {
      killGroup(child);
      try { rmSync(profile, { recursive: true, force: true }); } catch { /* best effort at exit */ }
    }
  });
}

function killGroup(child: ChildProcess): void {
  // Once it has exited its helpers are gone too (see the exit handler), and
  // its number may belong to something else.
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  // The browser leads its own process group: renderers, GPU and utility
  // helpers go with it.
  try { process.kill(-child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch { /* already gone */ } }
}

/**
 * Only what a browser needs, never the service's own variables (tokens and
 * keys among them). Its home is the temporary profile, so nothing it writes
 * outlives it.
 */
export function pdfBrowserEnvironment(profile: string, source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const kept = Object.fromEntries(["PATH", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TMPDIR", "XDG_RUNTIME_DIR", "FONTCONFIG_PATH", "FONTCONFIG_FILE"]
    .flatMap((name) => source[name] === undefined ? [] : [[name, source[name]]]));
  return { ...kept, HOME: profile, XDG_CONFIG_HOME: profile, XDG_CACHE_HOME: profile };
}

/** The profile folder's prefix in the system temporary folder. */
export const PDF_BROWSER_PROFILE_PREFIX = "mono-agent-pdf-";

/**
 * Starts `executable` and waits for its first protocol answer. Rejects (having
 * killed it and removed the profile) if it does not answer within `timeoutMs`
 * or `signal` aborts.
 */
export async function launchPdfBrowser(executable: string, options: {
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
}): Promise<PdfBrowser> {
  options.signal.throwIfAborted();
  const profile = await mkdtemp(join(tmpdir(), PDF_BROWSER_PROFILE_PREFIX));
  let child: ChildProcess;
  try {
    // Cancelled while the folder was made: start nothing.
    options.signal.throwIfAborted();
    child = spawn(executable, pdfBrowserArguments(profile), {
      stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
      // Its own process group, so one signal reaches every helper.
      detached: true,
      env: pdfBrowserEnvironment(profile),
    });
  } catch (error) {
    await rm(profile, { recursive: true, force: true });
    throw error;
  }
  watchExit();
  live.set(child, profile);
  const writer = child.stdio[3] as NodeJS.WritableStream | null;
  const reader = child.stdio[4] as NodeJS.ReadableStream | null;
  const exited = new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve();
    else { child.once("exit", () => resolve()); child.once("error", () => resolve()); }
  });
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  const listeners: Array<(event: PdfBrowserEvent) => void> = [];
  let failure: Error | undefined;
  const fail = (error: Error): void => {
    failure ??= error;
    for (const waiter of pending.values()) waiter.reject(failure);
    pending.clear();
  };
  child.once("error", (error) => fail(error));
  child.once("exit", () => {
    // A launcher, or a crashed browser, can leave helpers behind in its group.
    try { if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL"); } catch { /* none left */ }
    live.delete(child); fail(new Error("The browser exited."));
  });
  writer?.on("error", () => fail(new Error("The browser's pipe closed.")));
  let buffered: Buffer[] = [];
  reader?.on("data", (chunk: Buffer) => {
    let start = 0;
    for (let end = chunk.indexOf(0); end >= 0; end = chunk.indexOf(0, start)) {
      buffered.push(chunk.subarray(start, end));
      const text = Buffer.concat(buffered).toString("utf8");
      buffered = [];
      start = end + 1;
      let message: { id?: number; result?: unknown; error?: { message?: string }; method?: string; params?: Record<string, unknown>; sessionId?: string };
      try { message = JSON.parse(text) as typeof message; } catch { continue; }
      if (typeof message.id === "number") {
        const waiter = pending.get(message.id);
        pending.delete(message.id);
        if (message.error) waiter?.reject(new Error(message.error.message ?? "Protocol error"));
        else waiter?.resolve(message.result ?? {});
      } else if (typeof message.method === "string") {
        const event: PdfBrowserEvent = { method: message.method, params: message.params ?? {},
          ...(message.sessionId === undefined ? {} : { sessionId: message.sessionId }) };
        for (const listener of [...listeners]) {
          try { listener(event); } catch { /* a listener never breaks the connection */ }
        }
      }
    }
    if (start < chunk.length) buffered.push(chunk.subarray(start));
  });
  reader?.on("error", () => fail(new Error("The browser's pipe closed.")));
  let next = 0;
  const browser: PdfBrowser = {
    pid: child.pid,
    profile,
    send<T>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> {
      if (failure) return Promise.reject(failure);
      const id = ++next;
      return new Promise<T>((resolve, reject) => {
        pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
        writer?.write(`${JSON.stringify({ id, method, params, ...(sessionId === undefined ? {} : { sessionId }) })}\0`);
      });
    },
    onEvent(listener) {
      listeners.push(listener);
      return () => { const index = listeners.indexOf(listener); if (index >= 0) listeners.splice(index, 1); };
    },
    kill() { killGroup(child); },
    async dispose() {
      killGroup(child);
      // SIGKILL cannot be ignored; the bound only guards a stuck wait.
      await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5_000).unref())]);
      live.delete(child);
      await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
  const abort = (): void => browser.kill();
  options.signal.addEventListener("abort", abort, { once: true });
  let timer: NodeJS.Timeout | undefined;
  try {
    const racers = [
      browser.send("Browser.getVersion"),
      new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error("The browser did not start in time.")), options.timeoutMs); }),
      exited.then(() => { throw failure ?? new Error("The browser exited."); }),
    ];
    // The losers settle later; nobody waits for them.
    for (const racer of racers) racer.catch(() => undefined);
    await Promise.race(racers);
    options.signal.throwIfAborted();
    return browser;
  } catch (error) {
    await browser.dispose();
    options.signal.throwIfAborted();
    throw error;
  } finally {
    clearTimeout(timer);
    options.signal.removeEventListener("abort", abort);
  }
}
