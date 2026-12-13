import { lstat } from "node:fs/promises";
import { delimiter, isAbsolute, resolve } from "node:path";
import { settingsPathTrust } from "../setup/settings-path-trust.js";
import type { BrowserCliOptions } from "./browser-cli.js";

/**
 * A global npm install of agent-browser links `<prefix>/bin/agent-browser` to
 * the package's own native binary, `agent-browser/bin/agent-browser-<target>`.
 * The package's install step hard-links that file from its per-platform
 * dependency, `agent-browser/node_modules/@agent-browser/cli-<package>/bin/agent-browser`.
 * That nested entry is the only second link accounted for, and only for this
 * host's own platform and architecture. Everything else keeps the ordinary
 * single-link rule.
 */
const NPM_NATIVE_BINARY = /^(\/.+\/node_modules\/agent-browser)\/bin\/agent-browser-(darwin|linux)-(musl-)?(arm64|x64)$/u;

export function npmNativeBrowserSecondLink(canonical: string, platform: string = process.platform, arch: string = process.arch): string | undefined {
  const match = NPM_NATIVE_BINARY.exec(canonical);
  if (!match) return undefined;
  const [, root, os, musl, cpu] = match;
  if (os !== platform || cpu !== arch || (musl !== undefined && os !== "linux")) return undefined;
  const target = os === "darwin" ? `darwin-${cpu}` : `linux-${cpu}-${musl === undefined ? "gnu" : "musl"}`;
  return `${root}/node_modules/@agent-browser/cli-${target}/bin/agent-browser`;
}

/** Resolve only the running service's command. An unsafe first match is a
 * failure, never an invitation to try another binary or a host fallback. */
async function lookup(options: BrowserCliOptions, signal?: AbortSignal) {
  const trust = settingsPathTrust();
  const { command, workspace } = options;
  const bare = trust.isBareName(command);
  const dirs = bare ? (options.hostEnv ?? process.env).PATH?.split(delimiter) ?? [] : [workspace];
  if (dirs.length > 128 || (!bare && !command.includes("/"))) throw new Error();
  for (const dir of dirs) {
    signal?.throwIfAborted();
    if (!isAbsolute(dir) || dir.split("/").includes("..") || command.split("/").includes("..")) throw new Error();
    const path = resolve(dir, command);
    // Any entry, even a dangling link, is this lookup's first match. Only an
    // absent name continues to the next service PATH directory.
    try { await lstat(path); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    const proof = await trust.attestLinkedExecutable(path, (canonical) => npmNativeBrowserSecondLink(canonical));
    return { path, evidence: proof.evidence };
  }
  return undefined;
}

/** Pin the actual executable, but fail closed if a shadowing entry appears
 * earlier in the service PATH or any link in the chosen binding changes. */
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
