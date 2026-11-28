import { constants as fsConstants } from "node:fs";
import { access, lstat, realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import process from "node:process";

import { runBoundedProcess } from "./bounded-process.js";
import type { BoundedProcessResult } from "./bounded-process.js";
import type { RemoteTransport } from "./upstream.js";

/**
 * Bounded, shell-free git execution for the read-only update check.
 *
 * - The executable is a fixed absolute candidate, never a PATH lookup.
 * - The child gets a minimal environment. System and global git config are
 *   ignored (GIT_CONFIG_NOSYSTEM, GIT_CONFIG_GLOBAL=/dev/null), replace refs
 *   and grafts are disabled, and partial-clone lazy fetches are off, so
 *   ancestry answers come from real local history only.
 * - Every call disallows all transports (`protocol.allow=never`). Only a
 *   fetch names the single transport of the approved endpoint. For the
 *   built-in public HTTPS upstream, credential helpers and askpass are off too.
 * - Hooks, background gc/maintenance, commit-graph writes and optional index
 *   refreshes are disabled.
 *
 * What remains trusted: the enrolled checkout's own `.git/config` (it belongs
 * to the owner; `url.*.insteadOf` rewriting of the approved endpoint is
 * detected and refused by the caller), the owner's ssh client configuration
 * and agent for owner-approved ssh endpoints, and the system git binary.
 */

export type GitRunResult = BoundedProcessResult;

interface GitRunOptions {
  readonly cwd: string;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  /** Allow exactly this transport (fetch only). */
  readonly transport?: { readonly kind: RemoteTransport; readonly disableCredentials: boolean };
}

export type GitRunner = (args: readonly string[], options: GitRunOptions) => Promise<GitRunResult>;

const DEFAULT_GIT_CANDIDATES = ["/usr/bin/git", "/opt/homebrew/bin/git", "/usr/local/bin/git"] as const;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;
const SAFE_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";

/** Every transport git documents (protocol.<name>.allow), plus common remote helpers. */
const KNOWN_PROTOCOLS = ["ext", "fd", "file", "git", "http", "https", "ssh", "ftp", "ftps", "persistent-https", "testgit"] as const;

/** Config overrides prepended to every invocation. */
const HARDENING_ARGUMENTS = [
  "--no-replace-objects",
  "-c", "core.hooksPath=/dev/null",
  "-c", "core.fsmonitor=false",
  "-c", "gc.auto=0",
  "-c", "maintenance.auto=false",
  "-c", "fetch.writeCommitGraph=false",
  "-c", "fetch.recurseSubmodules=false",
  "-c", "color.ui=false",
  "-c", "protocol.allow=never",
  // Closed allowlist: a checkout that enables a named protocol cannot widen it.
  ...KNOWN_PROTOCOLS.flatMap((name) => ["-c", `protocol.${name}.allow=never`]),
  // Ordinary fetch preferences in the checkout must never prune or follow tags.
  "-c", "fetch.prune=false",
  "-c", "fetch.pruneTags=false",
] as const;

function transportArguments(transport: NonNullable<GitRunOptions["transport"]>): string[] {
  // Later `-c` values win, so only the approved endpoint's transport reopens.
  return [
    "-c", `protocol.${transport.kind}.allow=always`,
    "-c", "http.followRedirects=false",
    ...(transport.disableCredentials ? ["-c", "credential.helper=", "-c", "core.askPass="] : []),
  ];
}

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

/** Minimal child environment: identity for ssh config/agent, nothing else. */
export function gitChildEnvironment(source: Readonly<Record<string, string | undefined>>, home: string): Record<string, string> {
  const env: Record<string, string> = {
    HOME: home,
    PATH: SAFE_PATH,
    LC_ALL: "C",
    LANG: "C",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_GRAFT_FILE: "/dev/null",
    GIT_NO_LAZY_FETCH: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "/usr/bin/false",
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

export function createGitRunner(executable: string, env: Readonly<Record<string, string>>, signal?: AbortSignal): GitRunner {
  if (!isAbsolute(executable)) throw new Error("The git executable must be an absolute path.");
  return async (args, options) => await runBoundedProcess(
    executable,
    [...HARDENING_ARGUMENTS, ...(options.transport === undefined ? [] : transportArguments(options.transport)), ...args],
    {
      cwd: options.cwd,
      env,
      timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      maxOutputBytes: options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
      ...(signal === undefined ? {} : { signal }),
    },
  );
}
