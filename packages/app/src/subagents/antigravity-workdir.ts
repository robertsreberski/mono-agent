import { realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { MonoAgentConfig } from "@mono-agent/config";
import type { SandboxEngine, SandboxPolicy } from "@mono-agent/turn/host/types";
import { AntigravityRefusal as Refusal } from "./antigravity-policy.js";

interface Boundary {
  readonly sandboxPolicy?: SandboxPolicy;
  readonly sandboxEngine?: SandboxEngine;
  readonly unavailable?: boolean;
}

/** Host callbacks, never model arguments or durable session data. */
export interface ChildFolderAccess extends Boundary {
  readonly currentSandbox?: () => Boundary;
  readonly workspace?: string;
  readonly permitsChildFolder: (folder: string) => boolean;
  readonly permitsInstructionFile?: (path: string) => boolean;
}

export type PrivateRoots = (policy?: SandboxPolicy) => Promise<readonly string[]>;

export function within(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export async function canonical(path: string): Promise<string | undefined> {
  try { return await realpath(path); } catch { return undefined; }
}

// A configured store need not exist yet. Preserve its nearest existing alias.
async function privateAlias(path: string): Promise<string> {
  try { return await realpath(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(path) === path) throw error;
    return resolve(await privateAlias(dirname(path)), basename(path));
  }
}

function checkChildBoundary(access: ChildFolderAccess | undefined, config: MonoAgentConfig): asserts access is ChildFolderAccess {
  const current = access?.currentSandbox?.() ?? access;
  if (!access?.permitsChildFolder || !current || current.unavailable || access.unavailable
    || !isDeepStrictEqual(current.sandboxPolicy, access.sandboxPolicy) || current.sandboxEngine !== access.sandboxEngine
    || (config.sandbox?.mode === "native" && current.sandboxPolicy?.mode !== "native")
    || (current.sandboxPolicy?.mode !== "native" && current.sandboxPolicy?.protectedRoots?.length)) {
    throw new Refusal("The native working folder permissions or sandbox are unavailable or changed.");
  }
}

/** Private targets are not working folders. An allowed ancestor, however, is
 * not a grant to bypass the native sandbox's protected descendants. */
export async function resolveAntigravityWorkdir(candidate: string, access: ChildFolderAccess | undefined, deps: {
  config: MonoAgentConfig; privateRoots: PrivateRoots; home: string | undefined; instructionFile?: string;
}): Promise<string> {
  checkChildBoundary(access, deps.config);
  if (!isAbsolute(candidate)) throw new Refusal("The working folder (workdir) must be absolute.");
  const folder = await canonical(candidate);
  if (!folder || !(await stat(folder).catch(() => undefined))?.isDirectory()) throw new Refusal("The working folder must be an existing directory.");
  const requested = resolve(candidate);
  const names = [requested, folder];
  const roots = deps.config.subagents?.antigravity?.roots ?? [deps.config.runtime.workspace];
  const allowed = await Promise.all(roots.map(async (root) => ({ lexical: resolve(root), real: await canonical(root) })));
  if (!allowed.some(({ lexical, real }) => real && (within(lexical, requested) || within(real, requested)) && within(real, folder))) {
    throw new Refusal("The working folder is outside subagents.antigravity.roots (default: runtime.workspace).");
  }
  if (!deps.home || !isAbsolute(deps.home)) throw new Refusal("Antigravity CLI needs a service HOME.");
  const account = resolve(deps.home, ".gemini");
  const accountRoots = [account, await canonical(account) ?? account];
  if (accountRoots.some((root) => names.some((name) => within(root, name) || within(name, root)))) {
    throw new Refusal("The working folder overlaps Antigravity CLI private state.");
  }
  const file = deps.instructionFile;
  try {
    const policy = access.sandboxPolicy;
    const targets = [...new Set([...await deps.privateRoots(policy), ...(policy?.protectedRoots ?? [])])];
    const privatePaths = [...targets, ...await Promise.all(targets.map((root) => privateAlias(resolve(root))))];
    if (privatePaths.some((root) => names.some((name) => within(root, name)))) {
      throw new Refusal("The working folder overlaps this agent's private state; choose a permitted project folder.");
    }
    if (file && (await canonical(file) !== file || [...privatePaths, ...accountRoots].some((root) => within(root, file))
      || !access.permitsInstructionFile?.(file))) {
      throw new Refusal("The role's instruction file is private or not readable under the native permissions.");
    }
  } catch (error) {
    if (error instanceof Refusal) throw error;
    throw new Refusal("Private state or process-job sandbox protection could not be verified.");
  }
  checkChildBoundary(access, deps.config);
  if (!names.every((name) => access.permitsChildFolder(name))) {
    throw new Refusal("The working folder needs native read and write access. Check filesystem roots and sandbox write restrictions.");
  }
  return folder;
}
