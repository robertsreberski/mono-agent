import { close, constants, fstat, open, openSync, read, type Stats } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { AGENT_LOGO_FORMATS, AGENT_LOGO_MAX_BYTES } from "@mono-agent/web";
import { DARWIN_O_NOFOLLOW_ANY, isSensitivePublicationComponent } from "../artifacts/protected-publication-path.js";

const openFd = promisify(open);
const closeFd = promisify(close);
const statFd = promisify(fstat);
const readFd = promisify(read);
const WORKSPACE_UNAVAILABLE = "The configured workspace is unavailable. Create or reconnect the workspace, then try again.";
const BAD_FILE = "Choose an ordinary image file inside this workspace, outside private state. Links are not allowed.";

export function workspaceAgentLogoReader(workspace: string, privateRoots: readonly string[]): (path: string) => Promise<Buffer<ArrayBuffer>> {
  const configured = resolve(workspace);
  return async (path) => {
    try {
      if (!["darwin", "linux"].includes(process.platform)
        || path.trim().length === 0 || Buffer.byteLength(path) > 4096
        || /[\u0000-\u001f\u007f\\]/u.test(path) || path.includes(":") || path.split("/").includes("..")) throw new Error(BAD_FILE);
      // Resolve only the configured workspace. Recheck on each call so a
      // workspace created after startup works and a configured alias is OK.
      // Do not resolve model-chosen components below the trusted root to open
      // the file: openWithoutLinks rejects even symlinks inside the workspace.
      const root = await realpath(configured).catch(() => undefined);
      if (root === undefined || !(await lstat(root).catch(() => undefined))?.isDirectory()) throw new Error(WORKSPACE_UNAVAILABLE);
      const requested = resolve(configured, path);
      const prefix = isInside(configured, requested) ? configured : root;
      if (!isInside(prefix, requested) || requested === prefix) throw new Error(BAD_FILE);
      const suffix = relative(prefix, requested);
      if (suffix.split(sep).some(isSensitivePublicationComponent)) throw new Error(BAD_FILE);
      const candidate = join(root, suffix);
      const blocked = await Promise.all(privateRoots.map(async (value) => {
        const absolute = resolve(value);
        return [absolute, await realpath(absolute).catch(() => absolute)];
      }));
      // Case-fold/NFD for the common case-insensitive, normalization-insensitive
      // macOS volume; be conservative on case-sensitive APFS as well.
      const comparable = (value: string) => process.platform === "darwin" ? value.normalize("NFD").toLowerCase() : value;
      if (blocked.flat().some((value) => [requested, candidate].some((file) => isInside(comparable(value), comparable(file))))) {
        throw new Error(BAD_FILE);
      }
      const before = await lstat(candidate);
      if (!before.isFile() || before.nlink !== 1) throw new Error(BAD_FILE);
      const fd = await openWithoutLinks(candidate);
      try {
        const initial = await statFd(fd);
        if (!sameRegularFile(initial, before)) throw new Error(BAD_FILE);
        if (initial.size === 0 || initial.size > AGENT_LOGO_MAX_BYTES) throw new Error(AGENT_LOGO_FORMATS);
        const bytes = Buffer.alloc(initial.size);
        for (let offset = 0; offset < bytes.length;) {
          const { bytesRead } = await readFd(fd, bytes, offset, bytes.length - offset, offset);
          if (bytesRead === 0) throw new Error(BAD_FILE);
          offset += bytesRead;
        }
        const [after, current, target] = await Promise.all([statFd(fd), lstat(candidate), realpath(candidate)]);
        if (target !== candidate || !sameRegularFile(initial, after) || !sameRegularFile(after, current)) throw new Error(BAD_FILE);
        return bytes;
      } finally { await closeFd(fd); }
    } catch (error) {
      // Never pass a system error containing an operator path to the model.
      const message = error instanceof Error ? error.message : undefined;
      throw new Error(message === AGENT_LOGO_FORMATS || message === WORKSPACE_UNAVAILABLE ? message : BAD_FILE);
    }
  };
}

function isInside(root: string, candidate: string): boolean {
  const path = relative(root, candidate);
  return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

function sameRegularFile(left: Stats, right: Stats): boolean {
  return left.isFile() && right.isFile() && left.nlink === 1 && right.nlink === 1
    && left.dev === right.dev && left.ino === right.ino && left.size === right.size
    && left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs;
}

async function openWithoutLinks(path: string): Promise<number> {
  const flags = constants.O_RDONLY | constants.O_NONBLOCK;
  if (process.platform === "darwin") return openSync(path, flags | DARWIN_O_NOFOLLOW_ANY);
  // Linux O_NOFOLLOW applies only to the last component. Anchor each lookup
  // to its verified parent descriptor via procfs rather than reopening a path
  // an untrusted process could change to a symlink between checks.
  const { root } = parse(path);
  const parts = path.slice(root.length).split(sep);
  const parentFlags = flags | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  let parent = await openFd(root, parentFlags);
  try {
    for (const part of parts.slice(0, -1)) {
      const child = await openFd(`/proc/self/fd/${parent}/${part}`, parentFlags);
      await closeFd(parent);
      parent = child;
    }
    return await openFd(`/proc/self/fd/${parent}/${parts.at(-1)!}`, flags | constants.O_NOFOLLOW);
  } finally { await closeFd(parent); }
}
