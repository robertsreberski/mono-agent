import { lstat } from "node:fs/promises";
import { delimiter, isAbsolute, resolve } from "node:path";
import { npmBrowserSecondLink } from "../setup/browser-executable-layout.js";
import { settingsPathTrust } from "../setup/settings-path-trust.js";
import type { BrowserCliOptions } from "./browser-cli.js";
import { locateBundledAgentBrowser } from "./bundled-agent-browser.js";

/** The name looked up on the service PATH when no command is configured. */
export const DEFAULT_BROWSER_COMMAND = "agent-browser";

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

/** Resolve only the running service's command. An unsafe first match is a
 * failure, never an invitation to try another binary or a host fallback. */
async function lookup(options: BrowserCliOptions, signal?: AbortSignal) {
  const trust = settingsPathTrust();
  const { command, workspace } = options;
  const omitted = options.commandSource === "default";
  if (omitted && command !== DEFAULT_BROWSER_COMMAND) throw new Error();
  const bare = trust.isBareName(command);
  const path = (options.hostEnv ?? process.env).PATH;
  const dirs = bare ? path?.split(delimiter) ?? [] : [workspace];
  if (dirs.length > 128 || (!bare && !command.includes("/"))) throw new Error();
  for (const dir of dirs) {
    signal?.throwIfAborted();
    if (!isAbsolute(dir) || dir.split("/").includes("..") || command.split("/").includes("..")) throw new Error();
    const candidate = resolve(dir, command);
    // Any entry, even a dangling link, is this lookup's first match. Only an
    // absent name continues to the next service PATH directory.
    try { await lstat(candidate); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    const proof = await trust.attestLinkedExecutable(candidate, (canonical) => npmBrowserSecondLink(canonical));
    return { path: candidate, evidence: JSON.stringify(["path", proof.evidence]) };
  }
  // The whole service PATH was searched and has no entry for the name. Only
  // an omitted command may then use the copy installed with Mono Agent; an
  // unset PATH is not a completed search, and a configured name never falls
  // through. The copy is used by absolute path and never added to any PATH.
  if (!omitted || path === undefined) return undefined;
  signal?.throwIfAborted();
  const bundled = await (options.bundled ?? ((abort?: AbortSignal) => locateBundledAgentBrowser(abort === undefined ? {} : { signal: abort })))(signal);
  if (bundled.kind === "valid") return { path: bundled.path, evidence: JSON.stringify(["bundled", bundled.evidence]) };
  // Not declared, not installed or no copy for this platform: missing. A copy
  // that is present but refused (or not provably this app's): failed.
  if (bundled.kind === "invalid" || (bundled.kind === "unsupported" && bundled.reason === "layout")) throw new Error();
  return undefined;
}

/** Pin the actual executable, but fail closed if a shadowing entry appears
 * earlier in the service PATH, the selection changes between the PATH and
 * the bundled copy, or any link or byte in the chosen binding changes. */
export async function resolveBrowserCommand(options: BrowserCliOptions, signal: AbortSignal): Promise<BrowserCliOptions | undefined> {
  const selected = await lookup(options, signal);
  if (!selected) return undefined;
  return {
    ...options, command: selected.path,
    async unchanged() {
      try {
        // Each launch handles its own cancellation. Closing an aborted turn's
        // private daemon still needs an independent, fully attested launch.
        const current = await lookup(options);
        return current?.path === selected.path && current.evidence === selected.evidence;
      } catch { return false; }
    },
  };
}
