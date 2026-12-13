import { probeUnsupportedSessionsRoot } from "@mono-agent/turn/engine/sessions.js";
import { hasRetiredPiSessionsRoot, MonoAgentConfigError } from "@mono-agent/config";
import type { Stats } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/** Raw-config readers must reject the rename before any lifecycle mutation. */
export function assertNoOldSessionsRoot(json: unknown): void {
  const providers = (json as { providers?: { piNative?: unknown } } | undefined)?.providers;
  const native = providers?.piNative;
  if (hasRetiredPiSessionsRoot(native)) {
    throw new MonoAgentConfigError("invalid_json",
      "providers.piNative.piSessionsRoot was renamed to runtime.session.root; move the value there",
      { path: "providers.piNative.piSessionsRoot" });
  }
}

/** Read-only preflight, before harness composition or any destructive purge. */
export async function assertSupportedSessionsRoot(root: string | undefined): Promise<void> {
  if (root === undefined) return;
  const path = await probeUnsupportedSessionsRoot(root);
  if (path === undefined) return;
  throw new MonoAgentConfigError("invalid_json",
    `Sessions root contains ${path}, written by a pre-release build; restore a backup or remove it after checking nothing in it is needed. No automatic migration is supported.`,
    { path: "runtime.session.root" });
}

/** Another configured location the implicit default store must not overlap. */
export interface DefaultSessionsRootNeighbor {
  readonly label: string;
  readonly path: string | undefined;
  /** Workspace or memory roots may legitimately contain the store; they must not sit inside it. */
  readonly mayContainRoot?: boolean;
}

/**
 * Read-only ownership preflight for the continuous-mode default store
 * (`<cwd>/.mono-agent/sessions`) when `runtime.session.root` is omitted.
 *
 * Filesystem ownership alone does not prove a directory belongs to the
 * framework: the session store tightens permissions on its root and
 * `restart --clear-sessions` removes the whole root. The default is therefore
 * adopted only when it is absent, empty, or already carries the session-store
 * lock catalogue, and only through real (non-symlink) directories. An explicit
 * `runtime.session.root` keeps its existing adoption semantics.
 */
export async function assertDefaultSessionsRootAdoptable(
  root: string,
  neighbors: readonly DefaultSessionsRootNeighbor[] = [],
): Promise<void> {
  const store = resolve(root);
  for (const neighbor of neighbors) {
    if (neighbor.path === undefined) continue;
    const other = resolve(neighbor.path);
    if (pathContains(store, other) || (neighbor.mayContainRoot !== true && pathContains(other, store))) {
      throw refusal(store, `overlaps ${neighbor.label} (${other})`);
    }
  }
  const parent = dirname(store);
  const parentStat = await optionalLstat(parent);
  if (parentStat === undefined) return;
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    throw refusal(store, `has a parent that is not a real directory (${parent})`);
  }
  const stat = await optionalLstat(store);
  if (stat === undefined) return;
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw refusal(store, "exists but is not a real directory");
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
    throw refusal(store, "exists but is owned by another user");
  }
  const entries = await readdir(store);
  if (entries.length === 0) return;
  const locks = join(store, "locks");
  const locksStat = await optionalLstat(locks);
  if (locksStat !== undefined && !locksStat.isSymbolicLink() && locksStat.isDirectory()) {
    const catalog = await optionalLstat(join(locks, "catalog.sqlite"));
    if (catalog !== undefined && !catalog.isSymbolicLink() && catalog.isFile()) return;
    // A store interrupted before creating its catalogue holds only `locks/`.
    if (catalog === undefined && entries.length === 1 && (await readdir(locks)).length === 0) return;
  }
  throw refusal(store, "already contains files that are not a Mono Agent session store");
}

function refusal(root: string, problem: string): MonoAgentConfigError {
  return new MonoAgentConfigError("invalid_json",
    `Default sessions root ${root} ${problem}; it was left untouched. Set runtime.session.root to a dedicated directory (an explicit path adopts existing session data), or to false to keep sessions in memory.`,
    { path: "runtime.session.root", root, reason: "default_root_unsafe" });
}

async function optionalLstat(path: string): Promise<Stats | undefined> {
  try { return await lstat(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function pathContains(parent: string, child: string): boolean {
  const candidate = relative(parent, child);
  return candidate.length === 0
    || (candidate !== ".." && !candidate.startsWith(`..${sep}`) && !isAbsolute(candidate));
}
