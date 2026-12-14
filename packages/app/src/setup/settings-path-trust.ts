import { createHash } from "node:crypto";
import { constants, lstatSync, opendirSync, readlinkSync, realpathSync, type BigIntStats, type Stats } from "node:fs";
import { access, lstat, mkdtemp, open, opendir, readFile, readlink, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { ensureOwnerPrivateLaunchdDirectory } from "../service/launchd/launchd-private-files.js";
import { accountHomeDirectory } from "../host/account-home.js";

/** No caller-visible distinction between a missing and a refused reference. */
export class UnsafeSettingsPath extends Error {
  constructor() { super("Unsafe or missing settings path."); }
}
export class UnsafeSettingsFolder extends Error {
  constructor(message = "Unsafe, missing or changed Markdown folder binding. Check the directory and its owner; remove untrusted write access.") { super(message); }
}

export class UnavailableSettingsFolderBinding extends UnsafeSettingsFolder {}
export class OversizedSettingsFolder extends UnsafeSettingsFolder {}

const SKIPPED_DIGEST_MODULUS = 1n << 256n;
const MAX_MARKDOWN_FILE_BYTES = 64 * 1024;
const MAX_MARKDOWN_TOTAL_BYTES = 1024 * 1024;
const preciseIdentity = (stat: BigIntStats) =>
  [stat.dev, stat.ino, stat.uid, stat.gid, stat.mode, stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");

export interface SettingsFolderManifest {
  readonly evidence: string;
  /** Internal resolved identity of a verified, present folder. */
  readonly canonical?: string;
  readonly files: readonly { readonly name: string; readonly bytes: Buffer }[];
  readonly missing?: true;
  readonly refusal?: UnsafeSettingsFolder;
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

/** From a canonical executable path, the only additional hard link a known
 * install layout accounts for, or undefined when that layout has none. */
export type ExpectedSecondLink = (canonical: string) => string | undefined;

/** The exact bytes an app-owned executable must have: lowercase hex SHA-256 and size. */
export interface PinnedExecutable {
  readonly sha256: string;
  readonly size: number;
}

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
  async function walk(path: string, mode: "attest" | "path-search" = "attest", observe?: (path: string, version: string, target?: string) => void, check?: (path: string, entry: Stats | undefined) => void) {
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
        if (isMissing(error)) check?.(at, undefined);
        if (pathSearch && isMissing(error)) return undefined;
        throw error;
      });
      if (entry === undefined) { proof.push(`missing:${at}`); current = at; missing = true; continue; }
      check?.(at, entry);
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
  // A caller's install layout may account for exactly one more directory
  // entry of the selected executable. Prove that entry rather than trusting
  // the layout: a distinct absolute path in a different directory, reached
  // without any symlink through trusted components, naming the very same
  // inode with the same metadata, and exactly two links in total.
  async function secondLinkProof(canonical: string, leaf: Stats, expected: ExpectedSecondLink) {
    const other = expected(canonical);
    if (other === undefined || !isAbsolute(other) || resolve(other) !== other || other === canonical
      || dirname(other) === dirname(canonical)) return refuse();
    const walked = await walk(other, "attest", (_at, _version, target) => { if (target !== undefined) refuse(); });
    const entry = walked.leaf;
    if (walked.current !== other || entry === undefined || !entry.isFile() || entry.nlink !== 2
      || identity(entry) !== identity(leaf)) return refuse();
    const [mine, theirs] = await Promise.all([stat(dirname(canonical)), stat(dirname(other))]);
    if (!mine.isDirectory() || !theirs.isDirectory() || directoryIdentity(mine) === directoryIdentity(theirs)) return refuse();
    return walked.proof;
  }
  async function attestPath(path: string, type: "file" | "directory" | "executable", wantBytes: boolean, secondLink?: ExpectedSecondLink, pinned?: PinnedExecutable) {
    try {
      const first = await walk(path);
      const leaf = first.leaf!;
      if (type === "directory") {
        if (!await safeDirectory(leaf) || (await walk(path)).proof !== first.proof) return refuse();
        return { evidence: first.proof, canonical: first.current, bytes: undefined };
      }
      // System shims may have many links: only a root-owned regular file in a
      // root-owned, trusted system directory qualifies for that exception.
      // A pinned executable never does: it is always exactly one link.
      const system = pinned === undefined && leaf.uid === 0 && systemPath(first.current) && (first.onlyRoot || (await walk(first.current)).onlyRoot);
      if (pinned !== undefined && leaf.size !== pinned.size) return refuse();
      // Only an explicitly requested executable may have one accounted-for
      // second link; generic file, folder and executable trust never does.
      const paired = type === "executable" && secondLink !== undefined && leaf.nlink === 2 && !system;
      if (!leaf.isFile() || (leaf.mode & 0o022) !== 0 || (leaf.nlink !== 1 && !system && !paired)
        || (type === "file" && leaf.uid !== uid && !system) || leaf.size > (type === "executable" ? MAX_EXECUTABLE : MAX_FILE)) return refuse();
      if (type === "executable") {
        if ((leaf.mode & 0o111) === 0 || (leaf.mode & 0o6000) !== 0) return refuse();
        await access(first.current, constants.X_OK);
      }
      const pair = paired ? await secondLinkProof(first.current, leaf, secondLink!) : undefined;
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
        if (identity(await file.stat()) !== identity(leaf) || second.current !== first.current || second.proof !== first.proof
          || (pair !== undefined && await secondLinkProof(first.current, leaf, secondLink!) !== pair)) return refuse();
        const hex = digest.digest("hex");
        // Compared inside the no-follow, re-walked block that produced it.
        if (pinned !== undefined && hex !== pinned.sha256) return refuse();
        return { evidence: `${first.proof}${pair === undefined ? "" : `:${pair}`}:${hex}`, canonical: first.current, bytes: wantBytes ? Buffer.concat(chunks) : undefined };
      } finally { await file.close(); }
    } catch { return refuse(); }
  }
  const attest = (path: string, type: "file" | "directory" | "executable", wantBytes = false) => attestPath(path, type, wantBytes);
  /** Strict executable trust for one digest-pinned file: a single link only
   * (no system-path or second-link exception), the pinned size, and the
   * SHA-256 of the bytes read under the no-follow handle equal to the pin.
   * Not used for configured commands or generic executables. */
  async function attestPinnedExecutable(path: string, pinned: PinnedExecutable) {
    if (!/^[0-9a-f]{64}$/u.test(pinned.sha256) || !Number.isSafeInteger(pinned.size) || pinned.size < 1) return refuse();
    return await attestPath(path, "executable", false, undefined, pinned);
  }
  /** Executable trust that additionally accepts the one second hard link
   * `secondLink` derives from the canonical path, and only after proving it.
   * Not used for settings files, folders or generic executables. */
  const attestLinkedExecutable = (path: string, secondLink: ExpectedSecondLink) => attestPath(path, "executable", false, secondLink);

  async function markdownFolder(path: string, explicit: boolean, maxMembers: number, options?: {
    readonly within?: string;
    /** Keep a non-reading fence on a previously refused binding when replacing it. */
    readonly retainRefusal?: true;
  }): Promise<SettingsFolderManifest> {
    let checkingBinding = true;
    const sameAccess: (() => void)[] = [], refusalEvidence: unknown[] = [];
    const retain = (at: string, version: string | undefined, read: () => string) => {
      if (!options?.retainRefusal) return;
      refusalEvidence.push([at, version?.slice(version.indexOf(":") + 1)]);
      sameAccess.push(() => {
        let current: string | undefined;
        try { current = read(); } catch (error) { if (!isMissing(error)) throw new UnsafeSettingsFolder(); }
        if (current !== version) throw new UnsafeSettingsFolder();
      });
    };
    const entryVersion = (entry: Stats) => entry.isDirectory() ? directoryIdentity(entry) : identity(entry);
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
        return { evidence: JSON.stringify([path, "missing-default"]), files: [], missing: true, assertCurrent };
      }
      const chain: { path: string; version: string; target?: string }[] = [];
      const first = await walk(path, "attest", (path, version, target) =>
        chain.push({ path, version, ...(target === undefined ? {} : { target }) }), (path, entry) =>
        retain(path, entry === undefined ? undefined : entryVersion(entry), () => entryVersion(lstatSync(path))));
      if (options?.within !== undefined) {
        const within = relative((await walk(options.within)).current, first.current);
        if (isAbsolute(within) || within === ".." || within.startsWith(`..${sep}`)) throw new UnavailableSettingsFolderBinding();
      }
      if (!first.leaf?.isDirectory()) throw new UnavailableSettingsFolderBinding("The Markdown folder path is not a directory. Move the existing file or use a directory binding.");
      const directory = await lstat(first.current, { bigint: true });
      if (!directory.isDirectory() || directoryIdentity(first.leaf) !==
        [directory.dev, directory.ino, directory.uid, directory.gid, directory.mode].join(":")) throw new UnsafeSettingsFolder();
      checkingBinding = false;
      const directoryVersion = preciseIdentity(directory);
      retain(first.current, directoryVersion, () => preciseIdentity(lstatSync(first.current, { bigint: true })));
      const stableVersion = (version: string) => version.slice(version.indexOf(":") + 1);
      function inventoryBuilder() {
        const members: string[] = [];
        let skipped = 0;
        let skippedDigest = 0n;
        return {
          regular(name: string) {
            members.push(name);
            if (members.length > maxMembers) throw new OversizedSettingsFolder(`Markdown folder exceeds ${maxMembers} regular Markdown files. Move extra files out of the folder.`);
          },
          skip(name: string, member: BigIntStats) {
            // Match standalone loading: record skipped entries without opening
            // or following them. An unordered commitment bounds memory without
            // making their count a condition of startup.
            if (member.isFile()) throw new UnsafeSettingsFolder();
            const digest = createHash("sha256").update(JSON.stringify([name, stableVersion(preciseIdentity(member))])).digest("hex");
            skippedDigest = (skippedDigest + BigInt(`0x${digest}`)) % SKIPPED_DIGEST_MODULUS;
            skipped++;
          },
          build() {
            if (new Set(members).size !== members.length) throw new UnsafeSettingsFolder();
            return { members: members.sort(), skipped, skippedDigest: skippedDigest.toString(16) };
          },
        };
      }
      const inventory = inventoryBuilder();
      for await (const entry of await opendir(first.current)) {
        if (!/\.md$/iu.test(entry.name)) continue;
        if (entry.isFile()) inventory.regular(entry.name);
        else inventory.skip(entry.name, await lstat(resolve(first.current, entry.name), { bigint: true }));
      }
      const listed = inventory.build();
      const listedEvidence = JSON.stringify(listed);
      const members: { name: string; path: string; version: string; size: number }[] = [];
      let total = 0;
      // Vet the complete inventory and all three caps BEFORE opening any file.
      for (const name of listed.members) {
        const at = resolve(first.current, name);
        const member = await lstat(at, { bigint: true });
        if (!member.isFile()) throw new UnsafeSettingsFolder();
        const version = preciseIdentity(member);
        retain(at, version, () => preciseIdentity(lstatSync(at, { bigint: true })));
        const label = JSON.stringify(name.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "?").slice(0, 100));
        if (member.nlink !== 1n || Number(member.uid) !== uid) {
          throw new UnsafeSettingsFolder(`${label} must be a regular file owned by the agent owner with no hard links. Replace it with an owned copy.`);
        }
        if ((member.mode & 0o022n) !== 0n) {
          throw new UnsafeSettingsFolder(`${label} is writable by other users. Run chmod go-w on that file.`);
        }
        if (member.size > BigInt(MAX_MARKDOWN_FILE_BYTES)) throw new OversizedSettingsFolder(`${label} exceeds 64 KiB. Reduce it or move it out of the folder.`);
        const size = Number(member.size);
        total += size;
        if (total > MAX_MARKDOWN_TOTAL_BYTES) throw new OversizedSettingsFolder("Markdown folder exceeds 1 MiB in total. Move extra files out of the folder.");
        members.push({ name, path: at, version, size });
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
          // Filesystems can give rapid changes the same directory timestamp.
          // Recheck names, including skipped entries, without trusting time
          // alone or opening any member a second time.
          const listing = opendirSync(first.current);
          const current = inventoryBuilder();
          try {
            for (let entry = listing.readSync(); entry !== null; entry = listing.readSync()) {
              if (!/\.md$/iu.test(entry.name)) continue;
              if (entry.isFile()) current.regular(entry.name);
              else current.skip(entry.name, lstatSync(resolve(first.current, entry.name), { bigint: true }));
            }
          } finally { listing.closeSync(); }
          if (JSON.stringify(current.build()) !== listedEvidence
            || preciseIdentity(lstatSync(first.current, { bigint: true })) !== directoryVersion) throw new UnsafeSettingsFolder();
        } catch { throw new UnsafeSettingsFolder(); }
      };
      assertCurrent();
      const files: { name: string; bytes: Buffer }[] = [];
      const digests = new Map<string, string>();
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
          digests.set(member.name, createHash("sha256").update(bytes).digest("hex"));
        } finally { await file.close(); }
      }
      assertCurrent();
      // Like other durable startup proofs, do not persist a boot-local device
      // number. It remains load-bearing in the same-access publication fence.
      const evidence = JSON.stringify([path, explicit, chain.map(({ path, version, target }) => [path, stableVersion(version), target]),
        listed.skipped, listed.skippedDigest, members.map(({ name, version }) => [name, stableVersion(version), digests.get(name)])]);
      return { evidence, canonical: first.current, files, assertCurrent };
    } catch (error) {
      const refusal = error instanceof UnsafeSettingsFolder ? error : !checkingBinding ? new UnsafeSettingsFolder()
        : isMissing(error) ? new UnavailableSettingsFolderBinding("The explicitly bound Markdown folder is missing. Create it or remove the dir binding.")
        : new UnavailableSettingsFolderBinding();
      // A refused binding has no approved bytes. Keep observation of the
      // components checked up to refusal, including missing or untrusted ones.
      // Do not turn a race while reading into a repairable snapshot.
      if (!options?.retainRefusal || !sameAccess.length) throw refusal;
      const assertCurrent = () => { for (const check of sameAccess) check(); };
      assertCurrent();
      return { evidence: JSON.stringify([path, "refused", refusal.constructor.name, refusalEvidence]), files: [], refusal, assertCurrent };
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
  /**
   * One command field whose runtime selects the first PATH entry present for
   * the name. Mirror that: an absent name continues, but any present entry,
   * even a dangling link, non-executable file or unsafe executable, is the
   * selection and must pass `attestLinkedExecutable`. Every searched directory
   * keeps the ordinary path-search proof and is rechecked after selection.
   * A complete search with no entry is refused unless the caller supplies
   * `absent`: the evidence of what runtime selects then (it throws to refuse),
   * accepted only if every searched directory still samples the same after it.
   */
  async function firstPresentLinkedExecutable(raw: string, path: string | undefined, secondLink: ExpectedSecondLink, absent?: () => Promise<string>) {
    // Refuse what runtime selection refuses, before any normalization: a
    // literal `..` can name a different directory than its lexical
    // resolution once a symlinked parent is involved.
    const parent = (spelling: string) => spelling.split("/").includes("..");
    if (isAbsolute(raw)) return parent(raw) ? refuse() : (await attestLinkedExecutable(resolve(raw), secondLink)).evidence;
    const entries = path?.split(delimiter) ?? [];
    if (!isBareName(raw) || !path || entries.length > 128 || entries.some((entry) => !entry || !isAbsolute(entry) || parent(entry))) return refuse();
    const searched: { candidate: Candidate; proof: string }[] = [];
    try {
      for (const entry of entries) {
        const candidate = { path: resolve(entry, raw), directory: resolve(entry) };
        searched.push({ candidate, proof: (await sample(candidate)).proof });
        const present = await stat(candidate.path).then(() => true, (error: unknown) => {
          if (isMissing(error)) return false;
          throw error;
        });
        if (!present) continue;
        const found = await attestLinkedExecutable(candidate.path, secondLink);
        for (const { candidate: earlier, proof } of searched) {
          if ((await sample(earlier)).proof !== proof) return refuse();
        }
        return JSON.stringify([searched.map(({ proof }) => proof), found.evidence]);
      }
      if (absent === undefined) return refuse();
      const selected = await absent();
      for (const { candidate: earlier, proof } of searched) {
        if ((await sample(earlier)).proof !== proof) return refuse();
      }
      return JSON.stringify([searched.map(({ proof }) => proof), "absent", selected]);
    } catch { return refuse(); }
  }
  return { attest, attestLinkedExecutable, attestPinnedExecutable, firstPresentLinkedExecutable, markdownFolder, candidates, isBareName };
}


/** Full agent staging needs the same trusted ancestry as a real agent. */
export async function makeTrustedSettingsStagingDirectory(prefix: string): Promise<string> {
  const trust = settingsPathTrust();
  const scratch = await realpath(tmpdir());
  // Linux's sticky /tmp is not a trusted path. Prefer an owner-private scratch
  // directory under the verified account home there, without weakening trust.
  const trustedTemp = await trust.attest(scratch, "directory").catch(() => undefined);
  if (trustedTemp !== undefined) return await mkdtemp(join(trustedTemp.canonical, prefix));
  const home = await trust.attest(accountHomeDirectory(), "directory");
  const root = join(home.canonical, ".mono-agent");
  const staging = join(root, "validation-staging");
  await ensureOwnerPrivateLaunchdDirectory(root);
  await ensureOwnerPrivateLaunchdDirectory(staging);
  return await mkdtemp(join(staging, prefix));
}
