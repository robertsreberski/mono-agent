import { createHash } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { access, lstat, open, realpath } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, resolve } from "node:path";

/** No caller-visible distinction between a missing and a refused reference. */
export class UnsafeSettingsPath extends Error {
  constructor() { super("Unsafe or missing settings path."); }
}
const refuse = (): never => { throw new UnsafeSettingsPath(); };
const MAX_FILE = 4 * 1024 * 1024;
const MAX_EXECUTABLE = 128 * 1024 * 1024;
const identity = (stat: Stats) => [stat.dev, stat.ino, stat.uid, stat.mode, stat.nlink, stat.size, stat.mtimeMs, stat.ctimeMs].join(":");

export function settingsPathTrust(uid = process.getuid?.()) {
  const safeOwner = (stat: Stats, system: boolean) => uid !== undefined && (stat.uid === uid || (system && stat.uid === 0));
  async function chain(path: string) {
    if (!isAbsolute(path) || await realpath(path) !== path) return refuse();
    const result = [];
    for (let parent = dirname(path); ; parent = dirname(parent)) {
      const stat = await lstat(parent);
      if (!stat.isDirectory() || !safeOwner(stat, true) || (stat.mode & 0o022) !== 0) return refuse();
      result.push(`${stat.dev}:${stat.ino}:${stat.uid}:${stat.mode}`);
      if (parent === dirname(parent)) return result.join("/");
    }
  }
  async function attest(path: string, type: "file" | "directory" | "deny" | "executable", wantBytes = false) {
    try {
      const parents = await chain(path);
      const leaf = await lstat(path);
      const system = type !== "file";
      if (!safeOwner(leaf, system) || (leaf.mode & 0o022) !== 0 || leaf.isSymbolicLink()) return refuse();
      if (type === "directory" || (type === "deny" && leaf.isDirectory())) {
        if (!leaf.isDirectory() || await chain(path) !== parents || identity(await lstat(path)) !== identity(leaf)) return refuse();
        // Directory contents are not a startup input; fence identity and trust, not child writes.
        return { evidence: `${path}:${parents}:${leaf.dev}:${leaf.ino}:${leaf.uid}:${leaf.mode}`, bytes: undefined };
      }
      if (!leaf.isFile() || leaf.nlink !== 1 || leaf.size > (type === "executable" ? MAX_EXECUTABLE : MAX_FILE)) return refuse();
      if (type === "executable") {
        if ((leaf.mode & 0o111) === 0 || (leaf.mode & 0o6000) !== 0) return refuse();
        await access(path, constants.X_OK);
      }
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        if (identity(await file.stat()) !== identity(leaf)) return refuse();
        const digest = createHash("sha256");
        const chunks: Buffer[] = [];
        let count = 0;
        const scratch = Buffer.alloc(65536);
        while (count < leaf.size) {
          const { bytesRead } = await file.read(scratch, 0, Math.min(scratch.length, leaf.size - count), count);
          if (bytesRead === 0) return refuse();
          count += bytesRead;
          const chunk = scratch.subarray(0, bytesRead);
          digest.update(chunk);
          if (wantBytes) chunks.push(Buffer.from(chunk));
        }
        if (identity(await file.stat()) !== identity(leaf) || identity(await lstat(path)) !== identity(leaf) || await chain(path) !== parents) return refuse();
        return { evidence: `${path}:${parents}:${identity(leaf)}:${digest.digest("hex")}`, bytes: wantBytes ? Buffer.concat(chunks) : undefined };
      } finally { await file.close(); }
    } catch { return refuse(); }
  }
  async function executable(raw: string, cwd: string, path: string | undefined) {
    if (isAbsolute(raw)) return (await attest(resolve(raw), "executable")).evidence;
    if (!/^[a-zA-Z0-9_][a-zA-Z0-9._+-]{0,127}$/u.test(raw)) return refuse();
    for (const root of (path ?? "").split(delimiter).slice(0, 64)) {
      if (!root) continue; // Match the driver's durable PATH lookup.
      const candidate = resolve(cwd, root, raw);
      try { await access(candidate, constants.X_OK); }
      catch (error) {
        if (["ENOENT", "ENOTDIR", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) continue;
        return refuse();
      }
      // Do not skip an unsafe executable and attest a different one than startup picks.
      if (!isAbsolute(root)) return refuse();
      return (await attest(candidate, "executable")).evidence;
    }
    return refuse();
  }
  return { attest, executable };
}
