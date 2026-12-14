import { lstat } from "node:fs/promises";
import { delimiter, isAbsolute, resolve } from "node:path";
import { npmBrowserSecondLink } from "../setup/browser-executable-layout.js";
import { settingsPathTrust } from "../setup/settings-path-trust.js";
import type { BrowserCliOptions } from "./browser-cli.js";
import { bundledAgentBrowserOutcome, locateBundledAgentBrowser, type BundledAgentBrowser } from "./bundled-agent-browser.js";

/** The name looked up on the service PATH when no command is configured. */
export const DEFAULT_BROWSER_COMMAND = "agent-browser";

type LocateBundled = NonNullable<BrowserCliOptions["bundled"]>;
const locateOwnCopy: LocateBundled = (signal) => locateBundledAgentBrowser(signal === undefined ? {} : { signal });

/**
 * The Browser command options for `tools.web.fetch.browserCommand` exactly as
 * authored. Only an omitted command selects the default lookup; any configured
 * value, including `agent-browser`, is used exclusively.
 */
export function browserCommandSelection(configured: string | undefined): Pick<BrowserCliOptions, "command" | "commandSource"> {
  return configured === undefined
    ? { command: DEFAULT_BROWSER_COMMAND, commandSource: "default" }
    : { command: configured, commandSource: "configured" };
}

/** The first directory with any entry for `name`, or null when none has one.
 * A relative or parent-directory spelling, more than 128 directories or an
 * entry that cannot be checked throws: the search cannot be completed. */
async function firstPresent(dirs: readonly string[], name: string, signal?: AbortSignal): Promise<string | null> {
  if (dirs.length > 128) throw new Error();
  for (const dir of dirs) {
    signal?.throwIfAborted();
    if (!isAbsolute(dir) || dir.split("/").includes("..") || name.split("/").includes("..")) throw new Error();
    const candidate = resolve(dir, name);
    // Any entry, even a dangling link, is this lookup's first match. Only an
    // absent name continues to the next directory.
    try { await lstat(candidate); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    return candidate;
  }
  return null;
}

/**
 * The service PATH search of selection, for a bare name, without attesting or
 * running anything: the first present entry; `null` once every entry was
 * searched and none has the name; `undefined` when PATH is unset, which is not
 * a completed search. Throws when the search cannot be completed.
 */
export async function searchServicePath(name: string, path: string | undefined, signal?: AbortSignal): Promise<string | null | undefined> {
  return path === undefined ? undefined : await firstPresent(path.split(delimiter), name, signal);
}

type LookupOptions = Pick<BrowserCliOptions, "command" | "commandSource" | "hostEnv" | "bundled"> & { readonly workspace?: string };

/** Resolve only the running service's command. An unsafe first match is a
 * failure, never an invitation to try another binary or a host fallback. */
async function lookup(options: LookupOptions, signal?: AbortSignal) {
  const trust = settingsPathTrust();
  const { command, workspace } = options;
  const omitted = options.commandSource === "default";
  if (omitted && command !== DEFAULT_BROWSER_COMMAND) throw new Error();
  const bare = trust.isBareName(command);
  if (!bare && (!command.includes("/") || workspace === undefined)) throw new Error();
  const found = bare ? await searchServicePath(command, (options.hostEnv ?? process.env).PATH, signal) : await firstPresent([workspace!], command, signal);
  if (typeof found === "string") {
    const proof = await trust.attestLinkedExecutable(found, (canonical) => npmBrowserSecondLink(canonical));
    return { path: found, evidence: JSON.stringify(["path", proof.evidence]) };
  }
  // The whole service PATH was searched and has no entry for the name. Only
  // an omitted command may then use the copy installed with Mono Agent; an
  // unset PATH is not a completed search, and a configured name never falls
  // through. The copy is used by absolute path and never added to any PATH.
  if (!omitted || found === undefined) return undefined;
  signal?.throwIfAborted();
  const bundled = await (options.bundled ?? locateOwnCopy)(signal);
  const outcome = bundledAgentBrowserOutcome(bundled);
  if (outcome === "valid" && bundled.kind === "valid") return { path: bundled.path, evidence: JSON.stringify(["bundled", bundled.evidence]) };
  // Declared but not installed, or no copy for this platform: missing. A
  // missing or different declaration, or a copy that is present but refused
  // (or not provably this app's): failed.
  if (outcome === "refused") throw new Error();
  return undefined;
}

/** True only while a fresh lookup selects the same executable with the same evidence. */
async function sameSelection(options: LookupOptions, selected: { readonly path: string; readonly evidence: string }) {
  try {
    // Each launch handles its own cancellation. Closing an aborted turn's
    // private daemon still needs an independent, fully attested launch.
    const current = await lookup(options);
    return current?.path === selected.path && current.evidence === selected.evidence;
  } catch { return false; }
}

/** Pin the actual executable, but fail closed if a shadowing entry appears
 * earlier in the service PATH, the selection changes between the PATH and
 * the bundled copy, or any link or byte in the chosen binding changes. */
export async function resolveBrowserCommand(options: BrowserCliOptions, signal: AbortSignal): Promise<BrowserCliOptions | undefined> {
  const selected = await lookup(options, signal);
  if (!selected) return undefined;
  return { ...options, command: selected.path, unchanged: () => sameSelection(options, selected) };
}

/** What WebFetch rendering launches for `tools.web.fetch.browserCommand` as authored. */
export type WebFetchBrowserCommand =
  /** Exactly the configured command; nothing else is considered. */
  | { readonly kind: "configured"; readonly command: string }
  /**
   * `agent-browser` by name, found by the launch's own PATH as before: an
   * entry is present, or PATH is unset or cannot be searched completely, so
   * the copy installed with Mono Agent is not considered.
   */
  | { readonly kind: "path"; readonly command: typeof DEFAULT_BROWSER_COMMAND; readonly search: "present" | "unset" | "invalid" }
  /** The complete search found no entry and there is no copy to use: launching by name fails as before. */
  | { readonly kind: "missing"; readonly command: typeof DEFAULT_BROWSER_COMMAND; readonly bundled: BundledAgentBrowser }
  /**
   * The copy installed with Mono Agent, by absolute path. Before each launch,
   * the whole selection must still hold for that launch's own environment.
   */
  | { readonly kind: "bundled"; readonly command: string; readonly bundled: Extract<BundledAgentBrowser, { kind: "valid" }>;
    unchanged(env: Readonly<Record<string, string | undefined>>): Promise<boolean> }
  /** The complete search found no entry and the copy was refused: launch nothing. */
  | { readonly kind: "refused"; readonly bundled: BundledAgentBrowser };

/**
 * WebFetch keeps its existing command semantics: a configured command, a
 * present `agent-browser` on PATH and an unset or unsearchable PATH all launch
 * as before, by that string. Only when nothing is configured and the complete
 * PATH search finds no entry is the copy installed with Mono Agent used, by
 * absolute path; a refused copy launches nothing. Nothing here runs anything.
 */
export async function webFetchBrowserCommand(configured: string | undefined, options: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly bundled?: LocateBundled;
  readonly signal?: AbortSignal;
}): Promise<WebFetchBrowserCommand> {
  if (configured !== undefined) return { kind: "configured", command: configured };
  const { env, signal } = options;
  let entry: string | null | undefined;
  try { entry = await searchServicePath(DEFAULT_BROWSER_COMMAND, env.PATH, signal); } catch (error) {
    if (signal?.aborted) throw error;
    return { kind: "path", command: DEFAULT_BROWSER_COMMAND, search: "invalid" };
  }
  if (entry === undefined) return { kind: "path", command: DEFAULT_BROWSER_COMMAND, search: "unset" };
  if (entry !== null) return { kind: "path", command: DEFAULT_BROWSER_COMMAND, search: "present" };
  signal?.throwIfAborted();
  const bundled = await (options.bundled ?? locateOwnCopy)(signal);
  const outcome = bundledAgentBrowserOutcome(bundled);
  if (outcome === "missing") return { kind: "missing", command: DEFAULT_BROWSER_COMMAND, bundled };
  if (outcome !== "valid" || bundled.kind !== "valid") return { kind: "refused", bundled };
  const selected = { path: bundled.path, evidence: JSON.stringify(["bundled", bundled.evidence]) };
  // Checked against the PATH the launch actually receives, never a copy taken here.
  return { kind: "bundled", command: bundled.path, bundled, unchanged: (launch) => sameSelection({ ...browserCommandSelection(undefined),
    hostEnv: { PATH: launch.PATH }, ...(options.bundled === undefined ? {} : { bundled: options.bundled }) }, selected) };
}

/** Turn's `webBrowserCommandResolver`: one host selection per WebFetch render. */
export type WebFetchBrowserCommandResolver = (request: { readonly env: Readonly<Record<string, string | undefined>>; readonly signal?: AbortSignal }) => Promise<{
  readonly command: string;
  readonly unchanged?: (env: Readonly<Record<string, string | undefined>>) => Promise<boolean>;
}>;

/**
 * WebFetch's resolver for an omitted command, or undefined when WebFetch
 * never renders, a command is configured, or the platform has no CLI copy.
 * By-name selections launch `agent-browser` as before and are not rechecked;
 * only the copy installed with Mono Agent is pinned, by absolute path, and
 * checked against each launch's own environment. A refused copy refuses the
 * render. Nothing here runs anything.
 */
export function webFetchBrowserCommandResolver(fetch: { readonly render?: string; readonly browserCommand?: string } | undefined,
  options: { readonly bundled?: LocateBundled; readonly platform?: NodeJS.Platform } = {}): WebFetchBrowserCommandResolver | undefined {
  if (fetch?.render !== "auto" || fetch.browserCommand !== undefined || (options.platform ?? process.platform) === "win32") return undefined;
  return async ({ env, signal }) => {
    const selection = await webFetchBrowserCommand(undefined, { env,
      ...(options.bundled === undefined ? {} : { bundled: options.bundled }), ...(signal === undefined ? {} : { signal }) });
    if (selection.kind === "refused") throw new Error("The agent-browser copy installed with Mono Agent was refused.");
    if (selection.kind !== "bundled") return { command: selection.command };
    return { command: selection.command, unchanged: (launch) => selection.unchanged(launch) };
  };
}
