import { probeUnsupportedSessionsRoot } from "@mono-agent/turn/engine/sessions.js";
import { hasRetiredPiSessionsRoot, MonoAgentConfigError } from "@mono-agent/config";
import type { Stats } from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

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
  /** Workspace, memory or context roots may legitimately contain the store; they must not sit inside it. */
  readonly mayContainRoot?: boolean;
}

/**
 * Entries the managed session store creates beneath its root: the lock
 * catalogue and per-journal writer locks, plus published and staged journals,
 * all named by the 64-hex managed journal id. The store emits no alias
 * projections yet, so `aliases/` is accepted only empty. Anything else is not
 * session-store content.
 */
const STORE_LAYOUT: Readonly<Record<string, RegExp | undefined>> = {
  locks: /^(?:catalog|[a-f0-9]{64})\.sqlite$/u,
  journals: /^[a-f0-9]{64}\.jsonl(?:\.creating|\.importing|\.upgrading)?$/u,
  aliases: undefined,
};
const STORE_CATALOGUE = "catalog.sqlite";

/**
 * Read-only eligibility check for the continuous-mode default store
 * (`<cwd>/.mono-agent/sessions`) used when `runtime.session.root` is omitted.
 *
 * Filesystem ownership alone does not prove a directory belongs to the
 * framework: the session store tightens permissions on its root and
 * `restart --clear-sessions` removes the whole root. The default is therefore
 * adopted or purged only when it is absent, empty, an interrupted creation
 * (an empty `locks/`), or exactly the managed store layout with its lock
 * catalogue: real directories and regular files owned by this user, with no
 * other entries at any level. Configured neighbours are compared by lexical and
 * canonical path. Pre-release roots keep their dedicated refusal. An explicit
 * `runtime.session.root` keeps its existing adoption semantics; legacy
 * pre-catalogue layouts are adopted only through an explicit path.
 */
export async function assertDefaultSessionsRootAdoptable(
  root: string,
  neighbors: readonly DefaultSessionsRootNeighbor[] = [],
): Promise<void> {
  const store = resolve(root);
  const storeForms = await pathForms(store);
  for (const neighbor of neighbors) {
    if (neighbor.path === undefined) continue;
    const otherForms = await pathForms(neighbor.path);
    const overlaps = storeForms.some((mine) => otherForms.some((other) =>
      pathContains(mine, other) || (neighbor.mayContainRoot !== true && pathContains(other, mine))));
    if (overlaps) throw refusal(store, `overlaps ${neighbor.label} (${resolve(neighbor.path)})`);
  }
  const parent = dirname(store);
  const parentStat = await optionalLstat(parent);
  if (parentStat === undefined) return;
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    throw refusal(store, `has a parent that is not a real directory (${parent})`);
  }
  const stat = await optionalLstat(store);
  if (stat === undefined) return;
  assertOwnedEntry(store, stat, true, "exists but is not a real directory owned by this user");
  await assertSupportedSessionsRoot(store);
  const entries = (await readdir(store)).sort();
  if (entries.length === 0) return;
  let catalogue = false;
  let contents = 0;
  for (const name of entries) {
    if (!Object.hasOwn(STORE_LAYOUT, name)) throw foreign(store, name);
    const pattern = STORE_LAYOUT[name];
    const directory = join(store, name);
    assertOwnedEntry(store, await lstat(directory), true, `contains ${name}, which is not a real session-store directory`);
    for (const child of await readdir(directory)) {
      const relativeName = `${name}/${child}`;
      if (pattern === undefined || !pattern.test(child)) throw foreign(store, relativeName);
      assertOwnedEntry(store, await lstat(join(directory, child)), false, `contains ${relativeName}, which is not a regular session-store file`);
      if (name === "locks" && child === STORE_CATALOGUE) catalogue = true;
      contents += 1;
    }
  }
  // Only an interrupted creation (root plus an empty locks/) lacks the catalogue.
  if (!catalogue && (contents > 0 || entries.some((name) => name !== "locks"))) {
    throw refusal(store, `has no ${join("locks", STORE_CATALOGUE)} and is not a Mono Agent session store`);
  }
}

function assertOwnedEntry(store: string, details: Stats, directory: boolean, problem: string): void {
  const kindMatches = directory ? details.isDirectory() : details.isFile();
  if (details.isSymbolicLink() || !kindMatches
    || (typeof process.getuid === "function" && details.uid !== process.getuid())) {
    throw refusal(store, problem);
  }
}

function foreign(store: string, name: string): MonoAgentConfigError {
  return refusal(store, `already contains ${name}, which is not part of a Mono Agent session store`);
}

function refusal(root: string, problem: string): MonoAgentConfigError {
  return new MonoAgentConfigError("invalid_json",
    `Default sessions root ${root} ${problem}; it was left untouched. Set runtime.session.root to a dedicated directory (an explicit path adopts existing session data), or to false to keep sessions in memory.`,
    { path: "runtime.session.root", root, reason: "default_root_unsafe" });
}

/** Lexical path plus the canonical form of its deepest existing ancestor. */
async function pathForms(path: string): Promise<readonly string[]> {
  const lexical = resolve(path);
  let cursor = lexical;
  const missing: string[] = [];
  for (;;) {
    try {
      const canonical = resolve(await realpath(cursor), ...missing);
      return canonical === lexical ? [lexical] : [lexical, canonical];
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
    }
    const parent = dirname(cursor);
    if (parent === cursor) return [lexical];
    missing.unshift(basename(cursor));
    cursor = parent;
  }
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
