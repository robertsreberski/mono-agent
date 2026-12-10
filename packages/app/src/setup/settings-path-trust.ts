import { createHash } from "node:crypto";
import { constants, lstatSync, readlinkSync, realpathSync, type BigIntStats, type Stats } from "node:fs";
import { access, lstat, mkdtemp, open, opendir, readFile, readlink, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { accountHomeDirectory } from "../host/account-home.js";

/** No caller-visible distinction between a missing and a refused reference. */
export class UnsafeSettingsPath extends Error {
  constructor() { super("Unsafe or missing settings path."); }
}
export class UnsafeSettingsFolder extends Error {
  constructor(message = "Unsafe, missing or changed Markdown folder binding.") { super(message); }
}

export class OversizedSettingsFolder extends UnsafeSettingsFolder {}

const MAX_MARKDOWN_MEMBERS = 32;
const MAX_MARKDOWN_FILE_BYTES = 64 * 1024;
const MAX_MARKDOWN_TOTAL_BYTES = 1024 * 1024;
const preciseIdentity = (stat: BigIntStats) =>
  [stat.dev, stat.ino, stat.uid, stat.gid, stat.mode, stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");

export interface SettingsFolderManifest {
  readonly evidence: string;
  readonly files: readonly { readonly name: string; readonly bytes: Buffer }[];
  assertCurrent(): void;
}

const refuse = (): never => { throw new UnsafeSettingsPath(); };
const MAX_FILE = 4 * 1024 * 1024;
const MAX_EXECUTABLE = 128 * 1024 * 1024;
const MAC_ADMIN_GID = 80;
const MAC_SYSTEM_PATH_GROUPS = new Set([0, 1]); // wheel and daemon
const MAC_CRYPTEX_RUN = "/private/var/run/com.apple.security.cryptexd";
const MAC_CRYPTEX_PREBOOT = "/System/Volumes/Preboot/Cryptexes/App/System";
const inTree = (path: string, root: string) => path === root || path.startsWith(`${root}/`);
function knownCryptexPath(path: string, next: readonly string[]) {
  // The walker checks the resolved components, not an authored PATH spelling.
  // /var/run resolves to /private/var/run; allow that parent only while
  // entering the cryptex subtree, never for a sibling search path.
  return inTree(path, MAC_CRYPTEX_RUN) || inTree(path, MAC_CRYPTEX_PREBOOT)
    || (path === dirname(MAC_CRYPTEX_RUN) && next[0] === "com.apple.security.cryptexd");
}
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

type ReadLocalAccountFile = (name: "/etc/nsswitch.conf" | "/etc/passwd" | "/etc/group") => Promise<string>;
const readLocalAccountFile: ReadLocalAccountFile = (name) => readFile(name, "utf8");
const accountRows = (raw: string) => raw.split(/\r?\n/u).map((line) => line.split("#", 1)[0]!.trim()).filter(Boolean);

async function userPrivatePrimaryGroup(uid: number, gid: number, read: ReadLocalAccountFile) {
  try {
    // Empty membership in /etc/group alone proves nothing: primary members
    // live in passwd, and directory services can add users not in either file.
    // Without files-only account lookups there is no complete local proof.
    const sources = accountRows(await read("/etc/nsswitch.conf"));
    if (!["passwd", "group", "initgroups"].every((key) => {
      const entries = sources.filter((line) => line.split(":", 1)[0]?.trim() === key);
      if (key === "initgroups" && entries.length === 0) return true; // defaults to the group service list
      return entries.length === 1 && /^[^:]+:\s*files$/u.test(entries[0]!);
    })) return false;
    const [passwd, group] = await Promise.all([read("/etc/passwd"), read("/etc/group")]);
    const users = accountRows(passwd).map((line) => line.split(":"));
    const groups = accountRows(group).map((line) => line.split(":"));
    if (users.some((row) => row.length !== 7 || !row[0] || !/^\d+$/u.test(row[2]!) || !/^\d+$/u.test(row[3]!))
      || groups.some((row) => row.length !== 4 || !row[0] || !/^\d+$/u.test(row[2]!))) return false;
    const owners = users.filter((row) => Number(row[2]) === uid);
    const primary = users.filter((row) => Number(row[3]) === gid);
    const groupEntries = groups.filter((row) => Number(row[2]) === gid);
    return owners.length === 1 && primary.length === 1 && owners[0] === primary[0] && groupEntries.length === 1
      && groupEntries[0]![0] === owners[0]![0] && groupEntries[0]![3]!.split(",").every((name) => !name || name === owners[0]![0]);
  } catch { return false; }
}

export function settingsPathTrust(account: SettingsPathIdentity = {}, stat = lstat, readAccountFile = readLocalAccountFile, canonicalize = realpath) {
  const uid = account.uid ?? process.getuid?.();
  const gid = account.gid ?? process.getgid?.();
  const groups = account.groups ?? process.getgroups?.() ?? [];
  const platform = account.platform ?? process.platform;
  const safeOwner = (entry: Stats) => uid !== undefined && (entry.uid === uid || entry.uid === 0);
  let privateGroup: Promise<boolean> | undefined;
  async function safeDirectory(entry: Stats, cryptexSearch = false) {
    if (!entry.isDirectory() || !safeOwner(entry) || (entry.mode & 0o002) !== 0) return false;
    if ((entry.mode & 0o020) === 0) return true;
    if (platform === "darwin") {
      if (entry.gid === MAC_ADMIN_GID && groups.includes(entry.gid)) return true;
      return cryptexSearch && entry.uid === 0 && MAC_SYSTEM_PATH_GROUPS.has(entry.gid);
    }
    if (uid === undefined || gid === undefined || entry.gid !== gid) return false;
    return await (privateGroup ??= userPrivatePrimaryGroup(uid, gid, readAccountFile));
  }

  // Walk the authored chain as well as every target chain. A symlink's mode
  // bits are not meaningful on POSIX; its owner, enclosing trusted directory,
  // link identity and target all are. No world-writable ordinary components,
  // even when a directory is sticky.
  async function walk(path: string, mode: "attest" | "path-search" = "attest", observe?: (path: string, version: string, target?: string) => void) {
    const pathSearch = mode === "path-search";
    if (!isAbsolute(path)) return refuse();
    let next = path.split("/");
    let current = "/";
    const root = await stat(current);
    if (!await safeDirectory(root)) return refuse();
    const proof = [directoryIdentity(root)];
    observe?.("/", directoryIdentity(root));
    let onlyRoot = root.uid === 0;
    let leaf = root;
    let links = 0;
    let missing = false;
    for (let steps = 0; next.length; steps++) {
      if (steps >= 4096) return refuse();
      const part = next.shift()!;
      if (part === "" || part === ".") continue;
      if (part === "..") { current = dirname(current); leaf = await stat(current); missing = false; continue; }
      if (!missing && !await safeDirectory(leaf, pathSearch && knownCryptexPath(current, [part, ...next]))) return refuse();
      const at = resolve(current, part);
      if (missing) { current = at; continue; }
      const entry = await stat(at).catch((error: unknown) => {
        if (pathSearch && isMissing(error)) return undefined;
        throw error;
      });
      if (entry === undefined) { proof.push(`missing:${at}`); current = at; missing = true; continue; }
      if (!safeOwner(entry)) return refuse();
      if (entry.isSymbolicLink()) {
        if (++links > 40) return refuse();
        const target = await readlink(at);
        proof.push(`${at}:${identity(entry)}:${target}`);
        observe?.(at, identity(entry), target);
        if (isAbsolute(target)) { current = "/"; leaf = root; }
        next = [...target.split("/"), ...next];
      } else {
        if (entry.isDirectory() && !await safeDirectory(entry, pathSearch && knownCryptexPath(at, next))) return refuse();
        const version = entry.isDirectory() ? directoryIdentity(entry) : identity(entry);
        proof.push(`${at}:${version}`);
        observe?.(at, version);
        onlyRoot &&= entry.uid === 0;
        current = at;
        leaf = entry;
      }
    }
    if (!missing && await canonicalize(path) !== current) return refuse();
    return { current, proof: JSON.stringify(proof), leaf: missing ? undefined : leaf, onlyRoot };
  }
  async function attest(path: string, type: "file" | "directory" | "executable", wantBytes = false) {
    try {
      const first = await walk(path);
      const leaf = first.leaf!;
      if (type === "directory") {
        if (!await safeDirectory(leaf) || (await walk(path)).proof !== first.proof) return refuse();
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

  async function markdownFolder(path: string, explicit: boolean): Promise<SettingsFolderManifest> {
    try {
      // A nonexistent implicit folder is not a filesystem capability. Do not
      // grant the same exception to a dangling link or an explicit binding.
      if (!explicit && await stat(path).then(() => false, (error: unknown) => {
        if (isMissing(error)) return true;
        throw error;
      })) {
        const assertCurrent = () => {
          try { lstatSync(path); } catch (error) { if (isMissing(error)) return; }
          throw new UnsafeSettingsFolder();
        };
        assertCurrent();
        return { evidence: JSON.stringify([path, "missing-default"]), files: [], assertCurrent };
      }
      const chain: { path: string; version: string; target?: string }[] = [];
      const first = await walk(path, "attest", (path, version, target) =>
        chain.push({ path, version, ...(target === undefined ? {} : { target }) }));
      if (!first.leaf?.isDirectory()) throw new UnsafeSettingsFolder();
      const directory = await lstat(first.current, { bigint: true });
      if (!directory.isDirectory() || directoryIdentity(first.leaf) !==
        [directory.dev, directory.ino, directory.uid, directory.gid, directory.mode].join(":")) throw new UnsafeSettingsFolder();
      const directoryVersion = preciseIdentity(directory);
      async function names() {
        const members: string[] = [];
        for await (const entry of await opendir(first.current)) {
          if (!/\.md$/iu.test(entry.name)) continue;
          if (!entry.isFile()) throw new UnsafeSettingsFolder("Markdown folder members must be regular files, not links or directories.");
          members.push(entry.name);
          if (members.length > MAX_MARKDOWN_MEMBERS) throw new OversizedSettingsFolder("Markdown folder exceeds 32 members.");
        }
        if (new Set(members).size !== members.length) throw new UnsafeSettingsFolder();
        return members.sort();
      }
      const listed = await names();
      const members: { name: string; path: string; version: string; size: number }[] = [];
      let total = 0;
      // Vet the complete inventory and all three caps BEFORE opening any file.
      for (const name of listed) {
        const at = resolve(first.current, name);
        const member = await lstat(at, { bigint: true });
        if (!member.isFile() || member.nlink !== 1n || Number(member.uid) !== uid || (member.mode & 0o022n) !== 0n) {
          throw new UnsafeSettingsFolder("Markdown folder members must be trusted, owner-controlled regular files.");
        }
        if (member.size > BigInt(MAX_MARKDOWN_FILE_BYTES)) throw new OversizedSettingsFolder("Markdown folder member exceeds 64 KiB.");
        const size = Number(member.size);
        total += size;
        if (total > MAX_MARKDOWN_TOTAL_BYTES) throw new OversizedSettingsFolder("Markdown folder exceeds 1 MiB in total.");
        members.push({ name, path: at, version: preciseIdentity(member), size });
      }
      const assertCurrent = () => {
        try {
          if (realpathSync(path) !== first.current) throw new UnsafeSettingsFolder();
          for (const entry of chain) {
            const current = lstatSync(entry.path);
            if ((current.isDirectory() ? directoryIdentity(current) : identity(current)) !== entry.version
              || (entry.target !== undefined && readlinkSync(entry.path) !== entry.target)) throw new UnsafeSettingsFolder();
          }
          for (const member of members) {
            if (preciseIdentity(lstatSync(member.path, { bigint: true })) !== member.version) throw new UnsafeSettingsFolder();
          }
          // Directory version fences additions/removals/renames without a
          // potentially unbounded synchronous directory scan at publication.
          if (preciseIdentity(lstatSync(first.current, { bigint: true })) !== directoryVersion) throw new UnsafeSettingsFolder();
        } catch { throw new UnsafeSettingsFolder(); }
      };
      assertCurrent();
      const files: { name: string; bytes: Buffer }[] = [];
      for (const member of members) {
        const file = await open(member.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          if (preciseIdentity(await file.stat({ bigint: true })) !== member.version) throw new UnsafeSettingsFolder();
          const bytes = Buffer.alloc(member.size);
          let offset = 0;
          while (offset < bytes.length) {
            const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
            if (bytesRead === 0) throw new UnsafeSettingsFolder();
            offset += bytesRead;
          }
          if (preciseIdentity(await file.stat({ bigint: true })) !== member.version) throw new UnsafeSettingsFolder();
          files.push({ name: member.name, bytes });
        } finally { await file.close(); }
      }
      if (JSON.stringify(await names()) !== JSON.stringify(listed)) throw new UnsafeSettingsFolder();
      assertCurrent();
      // Like other durable startup proofs, do not persist a boot-local device
      // number. It remains load-bearing in the same-access publication fence.
      const stableVersion = (version: string) => version.slice(version.indexOf(":") + 1);
      const evidence = JSON.stringify([path, explicit, chain.map(({ path, version, target }) => [path, stableVersion(version), target]),
        members.map(({ name, version }, index) => [name, stableVersion(version), createHash("sha256").update(files[index]!.bytes).digest("hex")])]);
      return { evidence, files, assertCurrent };
    } catch (error) {
      if (error instanceof UnsafeSettingsFolder) throw error;
      throw new UnsafeSettingsFolder();
    }
  }

  type Candidate = { readonly path: string; readonly directory: string; readonly relativePath?: boolean };
  async function sample(candidate: Candidate) {
    const dir = await walk(candidate.directory, "path-search");
    const resolved = await walk(candidate.path, "path-search");
    const executable = resolved.leaf?.isFile() === true && await access(candidate.path, constants.X_OK).then(() => true, () => false);
    return { executable, proof: JSON.stringify([dir.proof, resolved.proof, executable]) };
  }
  async function candidates(paths: readonly Candidate[]) {
    const searched: { candidate: Candidate; proof: string }[] = [];
    try {
      for (const candidate of paths) {
        if (searched.length >= 128 || candidate.relativePath) return refuse();
        const initial = await sample(candidate);
        searched.push({ candidate, proof: initial.proof });
        if (!initial.executable) continue;
        // Attest the chosen file without the system-prefix exception, then
        // check every skipped candidate and the selection again in lookup
        // order. This same proof is recomputed under the guarded writer in
        // both Save and restore, not cached from Preview.
        const found = await attest(candidate.path, "executable");
        for (const { candidate: earlier, proof } of searched) {
          if ((await sample(earlier)).proof !== proof) return refuse();
        }
        return JSON.stringify([searched.map(({ proof }) => proof), found.evidence]);
      }
    } catch { return refuse(); }
    return refuse();
  }
  const isBareName = (raw: string) => /^[a-zA-Z0-9_][a-zA-Z0-9._+-]{0,127}$/u.test(raw);
  async function executable(raw: string, cwd: string, path: string | undefined) {
    if (isAbsolute(raw)) return (await attest(resolve(raw), "executable")).evidence;
    if (!isBareName(raw)) return refuse();
    if (!path || path.split(delimiter).some((entry) => !entry)) return refuse();
    return candidates(path.split(delimiter).map((entry) => ({
      path: resolve(cwd, entry, raw), directory: resolve(cwd, entry), relativePath: !isAbsolute(entry),
    })));
  }
  return { attest, markdownFolder, executable, candidates, isBareName };
}


/** Full agent staging needs the same trusted ancestry as a real agent. */
export async function makeTrustedSettingsStagingDirectory(prefix: string): Promise<string> {
  const trust = settingsPathTrust();
  const scratch = await realpath(tmpdir());
  // Linux's sticky /tmp is not a trusted path. Prefer an owner-private scratch
  // directory under the verified account home there, without weakening trust.
  const root = await trust.attest(scratch, "directory").catch(() => trust.attest(accountHomeDirectory(), "directory"));
  return await mkdtemp(join(root.canonical, prefix));
}
