import { createHash } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { access, lstat, open, readlink, realpath } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, resolve } from "node:path";

/** No caller-visible distinction between a missing and a refused reference. */
export class UnsafeSettingsPath extends Error {
  constructor() { super("Unsafe or missing settings path."); }
}
const refuse = (): never => { throw new UnsafeSettingsPath(); };
const MAX_FILE = 4 * 1024 * 1024;
const MAX_EXECUTABLE = 128 * 1024 * 1024;
const MAC_ADMIN_GID = 80;
const isMissing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const identity = (stat: Stats) => [stat.dev, stat.ino, stat.uid, stat.gid, stat.mode, stat.nlink, stat.size, stat.mtimeMs, stat.ctimeMs].join(":");
const directoryIdentity = (stat: Stats) => [stat.dev, stat.ino, stat.uid, stat.gid, stat.mode].join(":");
const systemPath = (path: string) => /^(?:\/(?:usr\/)?s?bin|\/System)\//u.test(path);

export interface SettingsPathIdentity {
  readonly uid?: number | undefined;
  readonly gid?: number | undefined;
  readonly groups?: readonly number[] | undefined;
  readonly platform?: NodeJS.Platform | undefined;
}

export function settingsPathTrust(account: SettingsPathIdentity = {}, stat = lstat) {
  const uid = account.uid ?? process.getuid?.();
  const gid = account.gid ?? process.getgid?.();
  const groups = account.groups ?? process.getgroups?.() ?? [];
  const platform = account.platform ?? process.platform;
  const safeOwner = (entry: Stats) => uid !== undefined && (entry.uid === uid || entry.uid === 0);
  const safeDirectory = (entry: Stats) => entry.isDirectory() && safeOwner(entry) && (entry.mode & 0o002) === 0
    && ((entry.mode & 0o020) === 0 || entry.gid === gid || (platform === "darwin" && entry.gid === MAC_ADMIN_GID && groups.includes(entry.gid)));

  // Walk the authored chain as well as every target chain. A symlink's mode
  // bits are not meaningful on POSIX; its owner, enclosing trusted directory,
  // link identity and target all are. Only directories can be group-writable:
  // owner/root-owned, primary group or Darwin admin with actual membership.
  // No world-writable ordinary components, even when a directory is sticky.
  async function walk(path: string, permitMissing = false) {
    if (!isAbsolute(path)) return refuse();
    let next = path.split("/");
    let current = "/";
    const root = await stat(current);
    if (!safeDirectory(root)) return refuse();
    const proof = [directoryIdentity(root)];
    let onlyRoot = root.uid === 0;
    let leaf = root;
    let links = 0;
    let missing = false;
    for (let steps = 0; next.length; steps++) {
      if (steps >= 4096) return refuse();
      const part = next.shift()!;
      if (part === "" || part === ".") continue;
      if (part === "..") { current = dirname(current); leaf = await stat(current); missing = false; continue; }
      if (!missing && !safeDirectory(leaf)) return refuse();
      const at = resolve(current, part);
      if (missing) { current = at; continue; }
      const entry = await stat(at).catch((error: unknown) => {
        if (permitMissing && isMissing(error)) return undefined;
        throw error;
      });
      if (entry === undefined) { proof.push(`missing:${at}`); current = at; missing = true; continue; }
      if (!safeOwner(entry)) return refuse();
      if (entry.isSymbolicLink()) {
        if (++links > 40) return refuse();
        const target = await readlink(at);
        proof.push(`${at}:${identity(entry)}:${target}`);
        if (isAbsolute(target)) { current = "/"; leaf = root; }
        next = [...target.split("/"), ...next];
      } else {
        if (entry.isDirectory() && !safeDirectory(entry)) return refuse();
        proof.push(`${at}:${entry.isDirectory() ? directoryIdentity(entry) : identity(entry)}`);
        onlyRoot &&= entry.uid === 0;
        current = at;
        leaf = entry;
      }
    }
    if (!missing && await realpath(path) !== current) return refuse();
    return { current, proof: JSON.stringify(proof), leaf: missing ? undefined : leaf, onlyRoot };
  }
  async function attest(path: string, type: "file" | "directory" | "executable", wantBytes = false) {
    try {
      const first = await walk(path);
      const leaf = first.leaf!;
      if (type === "directory") {
        if (!safeDirectory(leaf) || (await walk(path)).proof !== first.proof) return refuse();
        return { evidence: first.proof, canonical: first.current, bytes: undefined };
      }
      // System shims may have many links: only a root-owned regular file in a
      // root-owned, trusted system directory qualifies for that exception.
      const system = leaf.uid === 0 && systemPath(first.current) && (first.onlyRoot || (await walk(first.current)).onlyRoot);
      if (!leaf.isFile() || (leaf.mode & 0o022) !== 0 || (leaf.nlink !== 1 && !system)
        || (type === "file" && leaf.uid !== uid && !system) || leaf.size > (type === "executable" ? MAX_EXECUTABLE : MAX_FILE)) return refuse();
      if (type === "executable") {
        if ((leaf.mode & 0o111) === 0 || (leaf.mode & 0o6000) !== 0) return refuse();
        await access(first.current, constants.X_OK);
      }
      const file = await open(first.current, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        // The metadata injection seam is for directory ownership in fixtures;
        // leaf identity is proven against the actual no-follow file handle.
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
        const second = await walk(path);
        if (identity(await file.stat()) !== identity(leaf) || second.current !== first.current || second.proof !== first.proof) return refuse();
        return { evidence: `${first.proof}:${digest.digest("hex")}`, canonical: first.current, bytes: wantBytes ? Buffer.concat(chunks) : undefined };
      } finally { await file.close(); }
    } catch { return refuse(); }
  }

  async function candidates(paths: readonly { readonly path: string; readonly directory: string; readonly relativePath?: boolean }[]) {
    const skipped: string[] = [];
    try {
      for (const candidate of paths) {
        if (skipped.length >= 128 || candidate.relativePath) return refuse();
        const dir = await walk(candidate.directory, true);
        // A missing PATH directory can safely be skipped only below a trusted
        // existing prefix. Record missing/earlier entries to fence lookup drift.
        const resolved = await walk(candidate.path, true);
        if (resolved.leaf?.isFile()) {
          const executable = await access(candidate.path, constants.X_OK).then(() => true, () => false);
          if (executable) {
            const found = await attest(candidate.path, "executable");
            // Recheck the selection in the order the runtime will search.
            if ((await walk(candidate.directory, true)).proof !== dir.proof || (await walk(candidate.path, true)).proof !== resolved.proof) return refuse();
            return JSON.stringify([...skipped, dir.proof, found.evidence]);
          }
        }
        skipped.push(JSON.stringify([dir.proof, resolved.proof]));
      }
    } catch { return refuse(); }
    return refuse();
  }
  const isBareName = (raw: string) => /^[a-zA-Z0-9_][a-zA-Z0-9._+-]{0,127}$/u.test(raw);
  async function executable(raw: string, cwd: string, path: string | undefined) {
    if (isAbsolute(raw)) return (await attest(resolve(raw), "executable")).evidence;
    if (!isBareName(raw)) return refuse();
    return candidates((path ?? "").split(delimiter).filter(Boolean).map((entry) => ({
      path: resolve(cwd, entry, raw), directory: resolve(cwd, entry), relativePath: !isAbsolute(entry),
    })));
  }
  return { attest, executable, candidates, isBareName };
}
