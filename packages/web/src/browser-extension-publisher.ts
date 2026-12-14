import { createHash, randomBytes } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rename, rmdir, unlink } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import { CHROME_EXTENSION_ID, chromeExtensionIdFromManifestKey } from "./browser-extension.js";
import { verifyExtensionBuild, type ExtensionBuildFile } from "./browser-extension-build.js";

/**
 * Publication of the stable "mono-agent for Chrome" folder, private to this
 * package: only `browser-extension-stable-folder.ts` runs it, once per
 * managed console start. Chrome loads `~/.mono-agent/extensions/chrome/`
 * once, by hand; after that each console build is published into it and the
 * user presses ↻ (Reload) on the extension's card.
 *
 *     <home>/.mono-agent/extensions/
 *       chrome/                      the folder Chrome loads; created, never removed or replaced
 *         manifest.json              the only file that changes: one atomic rename per publication
 *         b/<build>/…                immutable, byte-exact copy of one flat build
 *       .chrome-publication/         private (0700) state, outside the folder Chrome loads
 *         record.json                what this publisher wrote: names, sizes, SHA-256, identities
 *         lock.sqlite                empty file, locked exclusively while publishing
 *
 * Ownership is only ever this durable private record of what was written,
 * including device, inode and birth time of every directory and file;
 * never a name, a mode, a self-hash or files that happen to verify. Before
 * anything is recovered or changed, the whole recorded tree (the folders, the
 * private state, the record itself) must still be the one recorded; a missing
 * or replaced part stops publication with nothing recreated or adopted.
 * Entries the record does not name are foreign: never written over, moved or
 * deleted, and any in the managed directories stops publication (only the
 * macOS Finder's `.DS_Store` is tolerated, and never touched).
 *
 * The caller's publication authority is asked on entry and again right
 * before every change, and everything a change depends on is checked again
 * after that (possibly slow) answer: the files to be renamed or removed (their
 * bytes, not only their inode), the build the pointer will name, the pointer
 * it replaces, the tree, the private state and the record. Those checks take
 * time too, so the authority's synchronous `live()` is asked last, with
 * nothing awaited between it and the call that hands the change to the OS:
 * once the caller stops, nothing more is handed over. A change already handed
 * over cannot be called back; when that was the pointer's rename the outcome
 * is `uncertain`. `current` and `published` are said only after a read-back
 * that follows the last answer, and only while `live()` still holds.
 * Nothing is deleted for age, count or because Chrome is not connected; at
 * the bound (32 builds or 64 MiB) the publisher stops and says so. The only
 * deletions are recovery of this publisher's own interrupted writes, and only
 * complete files whose bytes and identity the record names, verified after the
 * authority's answer and unchanged since; anything partial, changed or
 * ambiguous is left in place and counted against the bound.
 *
 * A crash or a stop at any point leaves either the previous pointer or the
 * new one, never a partial build behind the pointer. Before the pointer rename
 * is handed to the OS the outcome is a refusal and the pointer is the one this
 * run found (a build it staged and its own record of unfinished work may
 * remain, for the next run to recover); from that rename on, a failure (a
 * refusal included) is `uncertain` until the next publication reads it back.
 *
 * None of this defends against another process of the same user changing
 * these files on purpose between a check and the next system call. Nor can
 * we distinguish a replacement with identical bytes and metadata if the
 * filesystem reuses even the inode number and its reported birth time.
 */

/** The stable folder under the owner's home. */
export const STABLE_EXTENSION_PATH = [".mono-agent", "extensions", "chrome"] as const;
/** Private publication state, a sibling of the folder Chrome loads. */
const STATE_DIRECTORY = ".chrome-publication";
const BUILDS = "b";
const POINTER = "manifest.json";
const RECORD = "record.json";
const LOCK = "lock.sqlite";
const RECORD_KIND = "mono-agent-chrome-extension-publication";
/** Finder's per-directory metadata: tolerated where it appears, never read, written or removed. */
const OS_METADATA = ".DS_Store";
/**
 * The lock: an exclusive SQLite transaction on an empty file this publisher
 * created, held for the whole publication and released by the OS if the
 * process dies. The journal stays in memory, so the lock never writes the
 * file or creates a sidecar next to it.
 */
export const PUBLICATION_LOCK_SQL = "PRAGMA journal_mode = MEMORY; PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE;";

/** The retention bound: past it the publisher stops instead of deleting anything. */
export const STABLE_EXTENSION_MAX_BUILDS = 32;
export const STABLE_EXTENSION_MAX_BYTES = 64 * 1024 * 1024;
/** Interrupted record updates left in the private state before publication stops. */
const MAX_RECORD_TEMPS = 8;
/** The same bounds as a build itself (`browser-extension-build.ts`). */
const MAX_BUILD_FILES = 64;
const MAX_BUILD_BYTES = 16 * 1024 * 1024;
const MAX_RECORD_BYTES = 1024 * 1024;
const MAX_POINTER_BYTES = 64 * 1024;
const MAX_DIRECTORY_ENTRIES = 256;

const BUILD = /^[0-9a-f]{64}$/u;
const SHA256 = /^[0-9a-f]{64}$/u;
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const STAGING = /^\.staging-[0-9a-f]{32}$/u;
const POINTER_TEMP = /^manifest\.json\.tmp-[0-9a-f]{32}$/u;
const RECORD_TEMP = /^record\.json\.[0-9a-f]{32}\.tmp$/u;
const IDENTITY = /^(?:[0-9]{1,20}:){2}[1-9][0-9]{0,19}$/u;

/**
 * Who may publish, asked on entry and again before every change. The home is
 * the canonical account home the folder is fixed under, never `HOME`,
 * configuration or a request. `confirm` rejects once this process no longer
 * holds exclusive publication authority; it is never cached here, so each
 * publication asks it about a dozen times (once per change). `live` is the
 * last word before each change: synchronous and cheap (the caller's own
 * liveness, such as a console not stopping), asked with nothing awaited
 * between it and the call that hands the change to the OS, and again before
 * `published` or `current` is said. Anything but `true` (a throw included)
 * stops the publication.
 */
export interface ExtensionPublicationAuthority {
  readonly home: string;
  confirm(): Promise<void>;
  live(): boolean;
}

/** Points where a test may stop a publication, the way a crash there would. */
export type PublicationStep =
  | "staging-recorded"
  | "staging-file"
  | "staging-written"
  | "build-renamed"
  | "pointer-recorded"
  | "pointer-written"
  | "pointer-renamed";

/**
 * A flat build the caller already read and verified, by file name (the
 * managed console's build, checked against its runtime's closure manifest):
 * copied on entry and never read again from any path.
 */
export interface ExtensionSourceFiles {
  readonly files: ReadonlyMap<string, Uint8Array>;
}

export interface PublishStableExtensionOptions {
  /** The flat build to publish: its files, or (tests and tools) a directory read once, without following links. */
  readonly source: string | ExtensionSourceFiles;
  readonly authority: ExtensionPublicationAuthority;
  /** Tests only: throw here to stop the publication as a crash would, or wait to let a test change the files. */
  readonly interrupt?: (step: PublicationStep) => void | Promise<void>;
}

export type PublicationRefusal =
  | "unsupported_platform"
  | "unsafe_home"
  | "unsafe_path"
  | "invalid_source"
  | "unsupported_manifest"
  | "authority_lost"
  | "busy"
  | "record_invalid"
  | "record_changed"
  | "foreign_root"
  | "foreign_entry"
  | "foreign_build"
  | "root_missing"
  | "root_replaced"
  | "build_modified"
  | "pointer_missing"
  | "pointer_modified"
  | "staging_mismatch"
  | "retention_full"
  | "io_error";

export type PublicationOutcome =
  /** The pointer names the build now, read back and recorded. `staged`: its files were copied in this run. */
  | { readonly status: "published"; readonly build: string; readonly staged: boolean }
  /** The pointer already named this exact build; nothing changed. */
  | { readonly status: "current"; readonly build: string }
  /**
   * Stopped before the pointer rename was handed to the OS: `manifest.json` is
   * the one this run found. A build it staged under `b/` and its record of
   * unfinished work may remain, for the next publication to recover.
   */
  | { readonly status: "refused"; readonly reason: PublicationRefusal }
  /** The pointer rename was handed to the OS (it cannot be called back); whether it (or its record) holds is unknown until the next publication reads it back. */
  | { readonly status: "uncertain"; readonly build: string };

class Refused extends Error {
  constructor(readonly reason: PublicationRefusal) {
    super(reason);
    this.name = "PublicationRefused";
  }
}

const refuse = (reason: PublicationRefusal): never => { throw new Refused(reason); };
const sha256 = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");
const token = (): string => randomBytes(16).toString("hex");
const isCode = (error: unknown, code: string): boolean =>
  typeof error === "object" && error !== null && (error as { code?: unknown }).code === code;

interface FileEntry {
  readonly size: number;
  readonly sha256: string;
}
type FileList = Readonly<Record<string, FileEntry>>;
interface Pointer {
  readonly build: string;
  readonly sha256: string;
  readonly size: number;
  /** Identity of the `manifest.json` this publisher renamed into place. */
  readonly identity: string;
}
interface BuildEntry {
  readonly files: FileList;
  readonly bytes: number;
  readonly identity: string;
  readonly inodes: Readonly<Record<string, string>>;
}
interface Leftover {
  readonly name: string;
  readonly bytes: number;
}
type Pending =
  /**
   * `identity`: of the staging directory once created; `inodes`: of its files
   * once all are written (each null before, or if a crash came first).
   */
  | {
    readonly op: "stage"; readonly build: string; readonly staging: string; readonly files: FileList;
    readonly identity: string | null; readonly inodes: Readonly<Record<string, string>> | null;
  }
  /** `identity`: of the pointer temp once written. */
  | { readonly op: "pointer"; readonly build: string; readonly temp: string; readonly sha256: string; readonly size: number; readonly previous: Pointer | null; readonly identity: string | null };
/** Identity of each directory this publisher created or adopted. */
interface Tree {
  readonly extensions: string;
  readonly state: string;
  readonly root: string;
  readonly builds: string;
}
interface PublicationRecord {
  readonly schema: 1;
  readonly kind: typeof RECORD_KIND;
  readonly tree: Tree | null;
  readonly pointer: Pointer | null;
  readonly builds: Readonly<Record<string, BuildEntry>>;
  /** This publisher's interrupted entries it could not verify: left in place, counted against the bound. */
  readonly leftovers: readonly Leftover[];
  readonly pending: Pending | null;
}

const EMPTY_RECORD: PublicationRecord = { schema: 1, kind: RECORD_KIND, tree: null, pointer: null, builds: {}, leftovers: [], pending: null };

interface Layout {
  readonly home: string;
  readonly monoAgent: string;
  readonly extensions: string;
  readonly root: string;
  readonly builds: string;
  readonly state: string;
}

function layout(home: string): Layout {
  const monoAgent = join(home, STABLE_EXTENSION_PATH[0]);
  const extensions = join(monoAgent, STABLE_EXTENSION_PATH[1]);
  const root = join(extensions, STABLE_EXTENSION_PATH[2]);
  return { home, monoAgent, extensions, root, builds: join(root, BUILDS), state: join(extensions, STATE_DIRECTORY) };
}

// ---- bounded, no-follow file system access --------------------------------

let ownUid = -1;

async function lstatOrUndefined(path: string): Promise<BigIntStats | undefined> {
  try {
    return await lstat(path, { bigint: true });
  } catch (error) {
    if (isCode(error, "ENOENT")) return undefined;
    throw error;
  }
}

/**
 * Inodes can be reused immediately. Require a positive birth time too; unlike
 * ctime it survives renaming a file and adding entries to a directory. Never
 * infer a missing generation from the object now at the recorded path.
 */
function identity(info: BigIntStats): string {
  const value = `${info.dev}:${info.ino}:${info.birthtimeNs}`;
  if (!IDENTITY.test(value)) refuse("unsupported_platform");
  return value;
}

/** The authority's last word, synchronous: anything but `true`, a throw included, stops the publication. */
function stillLive(authority: ExtensionPublicationAuthority): void {
  let live = false;
  try {
    live = authority.live() === true;
  } catch {
    live = false;
  }
  if (!live) refuse("authority_lost");
}

/**
 * Hand one change to the OS only while the authority is still live, asked
 * right before with nothing awaited in between (a `node:fs/promises` call
 * dispatches its system call when it is called). Not a function that awaits:
 * there is no gap between the answer and the change.
 */
function change<T>(authority: ExtensionPublicationAuthority, dispatch: () => Promise<T>): Promise<T> {
  stillLive(authority);
  return dispatch();
}

/** A real directory (never a link) of this user that nobody else may write. */
function isSafeDirectory(info: BigIntStats | undefined, privateOnly = false): info is BigIntStats {
  return info !== undefined && info.isDirectory() && !info.isSymbolicLink() && Number(info.uid) === ownUid
    && (Number(info.mode) & (privateOnly ? 0o077 : 0o022)) === 0;
}

/** A file exactly as this publisher writes one: regular, its own, single link, 0600. */
const isOwnFile = (info: BigIntStats): boolean =>
  info.isFile() && Number(info.uid) === ownUid && info.nlink === 1n && (Number(info.mode) & 0o777) === 0o600;

async function ensureDirectory(path: string, authority: ExtensionPublicationAuthority, privateOnly = false): Promise<BigIntStats> {
  let info = await lstatOrUndefined(path);
  if (info === undefined) {
    await confirm(authority);
    try {
      await change(authority, () => mkdir(path, { mode: 0o700 }));
    } catch (error) {
      if (!isCode(error, "EEXIST")) throw error;
    }
    info = await lstatOrUndefined(path);
  }
  if (!isSafeDirectory(info, privateOnly)) refuse("unsafe_path");
  return info!;
}

/**
 * Everything about a file a change to it or its bytes would change (never
 * the access time a read itself updates): what a removal compares against
 * the file it verified.
 */
const fingerprint = (info: BigIntStats): string =>
  [identity(info), info.mode, info.uid, info.nlink, info.size, info.mtimeNs, info.ctimeNs].map(String).join(":");

/**
 * Read a whole regular file without following a link, refusing more than
 * `limit` bytes and a file that changed while it was read. `info` describes
 * the file as read.
 */
async function readBounded(path: string, limit: number): Promise<{ readonly data: Buffer; readonly info: BigIntStats }> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile() || info.size > BigInt(limit)) throw new Error("not a bounded regular file");
    const size = Number(info.size);
    const data = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const { bytesRead } = await handle.read(data, offset, size - offset, offset);
      if (bytesRead === 0) throw new Error("file shrank while read");
      offset += bytesRead;
    }
    if ((await handle.read(Buffer.alloc(1), 0, 1, size)).bytesRead !== 0) throw new Error("file grew while read");
    if (fingerprint(await handle.stat({ bigint: true })) !== fingerprint(info)) throw new Error("file changed while read");
    return { data, info };
  } finally {
    await handle.close();
  }
}

/** The names in a directory (all of them, or without `.DS_Store`), refusing too many and a directory replaced while listed. */
async function listDirectory(path: string, limit: number, withMetadata = false): Promise<string[]> {
  const before = await lstatOrUndefined(path);
  if (before === undefined || !before.isDirectory()) throw new Error("not a directory");
  const names = await readdir(path);
  if (names.length > limit) throw new Error("too many entries");
  const after = await lstatOrUndefined(path);
  if (after === undefined || identity(after) !== identity(before)) throw new Error("directory replaced while listed");
  return names.filter((name) => withMetadata || name !== OS_METADATA).sort();
}

const entries = async (path: string, limit = MAX_DIRECTORY_ENTRIES): Promise<string[]> =>
  await listDirectory(path, limit).catch(() => refuse("unsafe_path"));

/**
 * Create a new file (never an existing one or through a link), write it
 * durably, and return its identity; each of the two changes only while the
 * authority is live.
 */
async function writeNew(authority: ExtensionPublicationAuthority, path: string, data: Uint8Array): Promise<string> {
  const handle = await change(authority, () => open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600));
  try {
    await change(authority, () => handle.writeFile(data));
    await handle.sync();
    return identity(await handle.stat({ bigint: true }));
  } finally {
    await handle.close();
  }
}

async function syncDirectory(path: string): Promise<void> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function confirm(authority: ExtensionPublicationAuthority): Promise<void> {
  try {
    await authority.confirm();
  } catch {
    refuse("authority_lost");
  }
}

// ---- the build to publish ------------------------------------------------

interface Source {
  readonly build: string;
  readonly files: ReadonlyMap<string, Buffer>;
  readonly list: FileList;
  readonly bytes: number;
  /** The root `manifest.json` that points into `b/<build>/`. */
  readonly pointer: Buffer;
}

const listOf = (files: ReadonlyMap<string, Uint8Array>): FileList =>
  Object.fromEntries([...files].sort(([left], [right]) => (left < right ? -1 : 1)).map(([name, data]) => [name, { size: data.byteLength, sha256: sha256(data) }]));
const bytesOf = (list: FileList): number => Object.values(list).reduce((total, file) => total + file.size, 0);

async function readSource(input: string | ExtensionSourceFiles): Promise<Source> {
  const files = new Map<string, Buffer>();
  try {
    if (typeof input === "string") {
      const top = await lstatOrUndefined(input);
      if (top === undefined || !top.isDirectory() || top.isSymbolicLink()) refuse("invalid_source");
      let total = 0;
      for (const name of await listDirectory(input, MAX_BUILD_FILES, true)) {
        if (!FILE_NAME.test(name)) refuse("invalid_source");
        const { data } = await readBounded(join(input, name), MAX_BUILD_BYTES - total);
        total += data.byteLength;
        files.set(name, data);
      }
    } else {
      if (!(input.files instanceof Map) || input.files.size > MAX_BUILD_FILES) refuse("invalid_source");
      let total = 0;
      for (const [name, data] of input.files) {
        if (typeof name !== "string" || !FILE_NAME.test(name) || !(data instanceof Uint8Array)) refuse("invalid_source");
        total += data.byteLength;
        if (total > MAX_BUILD_BYTES) refuse("invalid_source");
        // A copy: later changes to the caller's buffers never reach the folder.
        files.set(name, Buffer.from(data));
      }
    }
  } catch (error) {
    if (error instanceof Refused) throw error;
    refuse("invalid_source");
  }
  const verified = verifyExtensionBuild([...files].map(([name, data]): ExtensionBuildFile => ({ name, data })));
  if (!verified.ok) refuse("invalid_source");
  const build = (verified as { readonly build: string }).build;
  const list = listOf(files);
  return { build, files, list, bytes: bytesOf(list), pointer: stableRootManifest(files.get("manifest.json")!, build, new Set(files.keys())) };
}

const PLAIN_MANIFEST_KEYS = new Set([
  "manifest_version", "name", "short_name", "description", "version", "key", "minimum_chrome_version", "permissions", "host_permissions",
]);
const objectOf = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : refuse("unsupported_manifest");

/**
 * The root `manifest.json` for build `build`: the flat build's own manifest
 * with every file it names moved into `b/<build>/`. Only keys this transform
 * knows are accepted, every path must name a file of the build, and the
 * bytes are deterministic, so the folder's pointer can be checked against
 * the build it names at any time.
 */
export function stableRootManifest(flat: Uint8Array, build: string, names: ReadonlySet<string>): Buffer {
  if (!BUILD.test(build)) refuse("unsupported_manifest");
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(flat).toString("utf8"));
  } catch {
    refuse("unsupported_manifest");
  }
  const manifest = objectOf(parsed);
  if (manifest.manifest_version !== 3 || typeof manifest.key !== "string" || chromeExtensionIdFromManifestKey(manifest.key) !== CHROME_EXTENSION_ID) {
    refuse("unsupported_manifest");
  }
  const file = (value: unknown): string => (typeof value === "string" && names.has(value) ? `b/${build}/${value}` : refuse("unsupported_manifest"));
  const files = (value: unknown): string[] => (Array.isArray(value) && value.length > 0 ? value.map(file) : refuse("unsupported_manifest"));
  const icons = (value: unknown): Record<string, string> =>
    Object.fromEntries(Object.entries(objectOf(value)).map(([size, path]) => (/^[0-9]{1,4}$/u.test(size) ? [size, file(path)] : refuse("unsupported_manifest"))));
  /** Copy an object with only `allowed` keys, rewriting the path-bearing ones. */
  const section = (value: unknown, allowed: Readonly<Record<string, ((item: unknown) => unknown) | null>>): Record<string, unknown> =>
    Object.fromEntries(Object.entries(objectOf(value)).map(([key, item]) => {
      if (!(key in allowed)) refuse("unsupported_manifest");
      const rewrite = allowed[key];
      return [key, rewrite === null || rewrite === undefined ? item : rewrite(item)];
    }));
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(manifest)) {
    if (PLAIN_MANIFEST_KEYS.has(key)) {
      out[key] = value;
      continue;
    }
    switch (key) {
      case "background":
        out[key] = section(value, { service_worker: file, type: null });
        if (typeof (out[key] as Record<string, unknown>).service_worker !== "string") refuse("unsupported_manifest");
        break;
      case "side_panel":
        out[key] = section(value, { default_path: file });
        break;
      case "options_ui":
        out[key] = section(value, { page: file, open_in_tab: null });
        break;
      case "action":
        out[key] = section(value, { default_title: null, default_icon: icons });
        break;
      case "icons":
        out[key] = icons(value);
        break;
      case "content_scripts":
        if (!Array.isArray(value)) refuse("unsupported_manifest");
        out[key] = (value as unknown[]).map((script) =>
          section(script, { matches: null, exclude_matches: null, js: files, css: files, run_at: null, all_frames: null }));
        break;
      default:
        refuse("unsupported_manifest");
    }
  }
  return Buffer.from(`${JSON.stringify(out, null, 2)}\n`, "utf8");
}

// ---- the record ------------------------------------------------------------

const isIdentity = (value: unknown): value is string => typeof value === "string" && IDENTITY.test(value);
const keysAre = (value: Record<string, unknown>, keys: readonly string[]): boolean =>
  Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));

function parseFileList(value: unknown): FileList {
  const items = Object.entries(objectOf(value));
  if (items.length === 0 || items.length > MAX_BUILD_FILES) throw new Error("file list");
  let total = 0;
  for (const [name, entry] of items) {
    const file = objectOf(entry);
    if (!FILE_NAME.test(name) || !keysAre(file, ["size", "sha256"]) || !Number.isSafeInteger(file.size) || (file.size as number) < 0
      || typeof file.sha256 !== "string" || !SHA256.test(file.sha256)) throw new Error("file entry");
    total += file.size as number;
  }
  if (total > MAX_BUILD_BYTES) throw new Error("file list size");
  return value as FileList;
}

function parsePointer(value: unknown): Pointer | null {
  if (value === null) return null;
  const pointer = objectOf(value);
  if (!keysAre(pointer, ["build", "sha256", "size", "identity"]) || typeof pointer.build !== "string" || !BUILD.test(pointer.build)
    || typeof pointer.sha256 !== "string" || !SHA256.test(pointer.sha256) || !isIdentity(pointer.identity)
    || !Number.isSafeInteger(pointer.size) || (pointer.size as number) < 0 || (pointer.size as number) > MAX_POINTER_BYTES) throw new Error("pointer");
  return value as Pointer;
}

/** Strictly this publisher's own serialization; anything else is refused, never repaired. */
function parseRecord(data: Buffer): PublicationRecord {
  const record = objectOf(JSON.parse(data.toString("utf8")));
  if (record.schema !== 1 || record.kind !== RECORD_KIND || !keysAre(record, ["schema", "kind", "tree", "pointer", "builds", "leftovers", "pending"])) {
    throw new Error("record");
  }
  if (record.tree !== null) {
    const tree = objectOf(record.tree);
    if (!keysAre(tree, ["extensions", "state", "root", "builds"]) || !Object.values(tree).every(isIdentity)) throw new Error("tree");
  }
  parsePointer(record.pointer);
  const builds = Object.entries(objectOf(record.builds));
  if (builds.length > STABLE_EXTENSION_MAX_BUILDS) throw new Error("builds");
  for (const [build, value] of builds) {
    const entry = objectOf(value);
    const files = parseFileList(entry.files);
    const inodes = objectOf(entry.inodes);
    if (!BUILD.test(build) || !keysAre(entry, ["files", "bytes", "identity", "inodes"]) || entry.bytes !== bytesOf(files) || !isIdentity(entry.identity)
      || !keysAre(inodes, Object.keys(files)) || !Object.values(inodes).every(isIdentity)) throw new Error("build");
  }
  if (!Array.isArray(record.leftovers) || record.leftovers.length > STABLE_EXTENSION_MAX_BUILDS) throw new Error("leftovers");
  for (const item of record.leftovers as unknown[]) {
    const leftover = objectOf(item);
    if (!keysAre(leftover, ["name", "bytes"]) || typeof leftover.name !== "string" || !(STAGING.test(leftover.name) || POINTER_TEMP.test(leftover.name))
      || !Number.isSafeInteger(leftover.bytes) || (leftover.bytes as number) < 0) throw new Error("leftover");
  }
  if (record.pending !== null) {
    const pending = objectOf(record.pending);
    if (record.tree === null || typeof pending.build !== "string" || !BUILD.test(pending.build)
      || !(pending.identity === null || isIdentity(pending.identity))) throw new Error("pending");
    if (pending.op === "stage") {
      if (!keysAre(pending, ["op", "build", "staging", "files", "identity", "inodes"]) || typeof pending.staging !== "string" || !STAGING.test(pending.staging)) throw new Error("pending");
      const files = parseFileList(pending.files);
      if (pending.inodes !== null && (pending.identity === null || !keysAre(objectOf(pending.inodes), Object.keys(files))
        || !Object.values(objectOf(pending.inodes)).every(isIdentity))) throw new Error("pending");
    } else if (pending.op === "pointer") {
      if (!keysAre(pending, ["op", "build", "temp", "sha256", "size", "previous", "identity"]) || typeof pending.temp !== "string" || !POINTER_TEMP.test(pending.temp)
        || typeof pending.sha256 !== "string" || !SHA256.test(pending.sha256) || !Number.isSafeInteger(pending.size)) throw new Error("pending");
      parsePointer(pending.previous);
    } else throw new Error("pending");
  }
  if (record.tree === null && (builds.length > 0 || record.pointer !== null)) throw new Error("tree");
  return record as unknown as PublicationRecord;
}

interface RecordFile {
  readonly identity: string;
  readonly sha256: string;
}

async function readRecord(state: string): Promise<{ readonly record: PublicationRecord; readonly file: RecordFile | null }> {
  const path = join(state, RECORD);
  if (await lstatOrUndefined(path) === undefined) return { record: EMPTY_RECORD, file: null };
  try {
    const { data, info } = await readBounded(path, MAX_RECORD_BYTES);
    if (!isOwnFile(info)) throw new Error("record file");
    return { record: parseRecord(data), file: { identity: identity(info), sha256: sha256(data) } };
  } catch {
    return refuse("record_invalid");
  }
}

/**
 * The private state as the lock needs it: its directory (identity) holds
 * only what `checkState` allows, and the lock is the empty file this
 * publisher creates (identity), never someone's SQLite database.
 */
async function lockState(state: string): Promise<{ readonly directory: string; readonly lock: string }> {
  const directory = await lstatOrUndefined(state);
  if (!isSafeDirectory(directory, true)) refuse("unsafe_path");
  await checkState(state);
  const lock = await lstatOrUndefined(join(state, LOCK));
  if (lock === undefined || !isOwnFile(lock) || lock.size !== 0n) refuse("foreign_entry");
  return { directory: identity(directory!), lock: fingerprint(lock!) };
}

const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;

/**
 * Exclusive for the whole publication, across processes; the OS releases it
 * if this one dies. Returns the identity of the private state directory the
 * lock is in: every record update must land in that very directory.
 */
async function acquireLock(state: string, authority: ExtensionPublicationAuthority): Promise<{ readonly release: () => void; readonly directory: string }> {
  const path = join(state, LOCK);
  if (await lstatOrUndefined(path) === undefined) {
    await confirm(authority);
    // Nothing may have appeared beside it while the authority was asked.
    await checkState(state);
    try {
      await writeNew(authority, path, new Uint8Array(0));
    } catch (error) {
      if (!isCode(error, "EEXIST")) throw error;
    }
  }
  // Checked last, with no wait before SQLite opens the file: SQLite deletes
  // or replays a journal it finds beside an empty database. `mode=rw` never
  // creates a file if this one is gone by then.
  const before = await lockState(state);
  const location = pathToFileURL(path);
  location.searchParams.set("mode", "rw");
  let database: DatabaseSync | undefined;
  try {
    // Opened synchronously, right after the authority's last word.
    stillLive(authority);
    database = new DatabaseSync(location, { timeout: 0 });
    database.exec(PUBLICATION_LOCK_SQL);
  } catch (error) {
    database?.close();
    const code = (error as { errcode?: unknown }).errcode;
    if (code === SQLITE_BUSY || code === SQLITE_LOCKED) refuse("busy");
    throw error;
  }
  const held = database;
  const release = (): void => {
    try {
      held.exec("ROLLBACK");
    } finally {
      held.close();
    }
  };
  // The file locked is the file checked, in the directory checked.
  const after = await lockState(state).catch((error: unknown) => {
    release();
    throw error;
  });
  if (after.directory !== before.directory || after.lock !== before.lock) {
    release();
    refuse("foreign_entry");
  }
  return { release, directory: before.directory };
}

// ---- verification against the record ---------------------------------------

/**
 * The identities of a directory's files when it holds exactly these files, byte
 * for byte, as files this publisher writes (plus Finder's metadata, if any);
 * `undefined` otherwise. With `expected`, the directory and every file must
 * also be the very ones recorded.
 */
async function holdsExactly(directory: string, list: FileList, expected?: { readonly identity: string; readonly inodes?: Readonly<Record<string, string>> }):
  Promise<Record<string, string> | undefined> {
  try {
    const info = await lstatOrUndefined(directory);
    if (!isSafeDirectory(info) || (expected !== undefined && identity(info) !== expected.identity)) return undefined;
    const names = await listDirectory(directory, MAX_BUILD_FILES + 1);
    const wanted = Object.keys(list).sort();
    if (names.length !== wanted.length || names.some((name, index) => name !== wanted[index])) return undefined;
    const inodes: Record<string, string> = {};
    for (const name of names) {
      const entry = list[name]!;
      const read = await readBounded(join(directory, name), entry.size);
      const inode = identity(read.info);
      if (!isOwnFile(read.info) || read.data.byteLength !== entry.size || sha256(read.data) !== entry.sha256
        || (expected?.inodes !== undefined && expected.inodes[name] !== inode)) return undefined;
      inodes[name] = inode;
    }
    return inodes;
  } catch {
    return undefined;
  }
}

async function readPointer(root: string): Promise<{ readonly sha256: string; readonly size: number; readonly identity: string; readonly data: Buffer } | undefined> {
  const path = join(root, POINTER);
  if (await lstatOrUndefined(path) === undefined) return undefined;
  try {
    const { data, info } = await readBounded(path, MAX_POINTER_BYTES);
    if (!isOwnFile(info)) throw new Error("pointer file");
    return { sha256: sha256(data), size: data.byteLength, identity: identity(info), data };
  } catch {
    return refuse("pointer_modified");
  }
}

const samePointer = (current: { readonly sha256: string; readonly size: number; readonly identity: string } | undefined, expected: Pointer | null): boolean =>
  expected === null ? current === undefined
    : current !== undefined && current.sha256 === expected.sha256 && current.size === expected.size && current.identity === expected.identity;

// ---- publication -----------------------------------------------------------

interface Run {
  readonly paths: Layout;
  readonly source: Source;
  readonly options: PublishStableExtensionOptions;
  /** Identity of the private state directory holding the lock: the record is only ever read and written there. */
  readonly state: string;
  record: PublicationRecord;
  /** The record file as this run last read or wrote it: any other change to it stops publication. */
  recordFile: RecordFile | null;
  /** Set right before the pointer rename: from here a failure is `uncertain`. */
  committed: string | undefined;
}

const step = async (run: Run, name: PublicationStep): Promise<void> => { await run.options.interrupt?.(name); };

/**
 * Replace the record durably, only with the authority's leave and only while
 * the record is still exactly what this run last read or wrote: a fresh,
 * unpredictable temp of its own (never an existing file), one rename, read
 * back. A temp a crash leaves behind stays where it is.
 */
async function save(run: Run, record: PublicationRecord): Promise<void> {
  const { state } = run.paths;
  await confirm(run.options.authority);
  // After the answer: the same private directory, holding only what it may, and the record this run last read or wrote.
  await sameState(run);
  await recordUnchanged(run);
  const path = join(state, RECORD);
  const data = Buffer.from(`${JSON.stringify(record, null, 2)}\n`, "utf8");
  // Never replace a readable record with one that exceeds the read bound.
  if (data.byteLength > MAX_RECORD_BYTES) refuse("retention_full");
  const temp = join(state, `${RECORD}.${token()}.tmp`);
  const written = await writeNew(run.options.authority, temp, data);
  await change(run.options.authority, () => rename(temp, path));
  await syncDirectory(state);
  const back = await readBounded(path, MAX_RECORD_BYTES).catch(() => refuse("record_changed"));
  if (identity(back.info) !== written || !back.data.equals(data)) refuse("record_changed");
  await sameState(run);
  run.record = record;
  run.recordFile = { identity: written, sha256: sha256(data) };
}

/** The private state is still the directory the lock is in, and holds only what it may. */
async function sameState(run: Run): Promise<void> {
  const info = await lstatOrUndefined(run.paths.state);
  if (info === undefined) refuse("root_missing");
  if (!isSafeDirectory(info, true) || identity(info!) !== run.state) refuse("root_replaced");
  await checkState(run.paths.state);
}

/** The record is still exactly the file this run last read or wrote (or still absent). */
async function recordUnchanged(run: Run): Promise<void> {
  const path = join(run.paths.state, RECORD);
  if (run.recordFile === null) {
    if (await lstatOrUndefined(path) !== undefined) refuse("record_changed");
    return;
  }
  const now = await readBounded(path, MAX_RECORD_BYTES).catch(() => refuse("record_changed"));
  if (!isOwnFile(now.info) || identity(now.info) !== run.recordFile.identity || sha256(now.data) !== run.recordFile.sha256) refuse("record_changed");
}

/**
 * Publish the build in `options.source` into the stable folder under the
 * authority's home, and point the folder's `manifest.json` at it. Only the
 * managed console's stable-folder publication calls it, after the console
 * listens and its ingress is up.
 */
export async function publishStableExtension(options: PublishStableExtensionOptions): Promise<PublicationOutcome> {
  let run: Run | undefined;
  try {
    if (typeof process.getuid !== "function") refuse("unsupported_platform");
    ownUid = process.getuid!();
    const source = await readSource(options.source);
    const paths = layout(await checkedHome(options.authority.home));
    // Nothing is created, locked or read for recovery without the authority.
    await confirm(options.authority);
    await ensureDirectory(paths.monoAgent, options.authority);
    await ensureDirectory(paths.extensions, options.authority);
    await ensureDirectory(paths.state, options.authority, true);
    await checkState(paths.state);
    const { release, directory } = await acquireLock(paths.state, options.authority);
    try {
      const { record, file } = await readRecord(paths.state);
      run = { paths, source, options, state: directory, record, recordFile: file, committed: undefined };
      await sameState(run);
      // The whole recorded tree first: nothing is recovered in a tree that is not the recorded one.
      await checkTree(run);
      await recover(run);
      await establishTree(run);
      return await publishBuild(run);
    } finally {
      release();
    }
  } catch (error) {
    if (run?.committed !== undefined) return { status: "uncertain", build: run.committed };
    return { status: "refused", reason: error instanceof Refused ? error.reason : "io_error" };
  }
}

async function checkedHome(home: string): Promise<string> {
  if (typeof home !== "string" || !isAbsolute(home) || resolve(home) !== home || /[\u0000-\u001f\u007f]/u.test(home)) refuse("unsafe_home");
  let canonical: string | undefined;
  try {
    canonical = await realpath(home);
  } catch {
    refuse("unsafe_home");
  }
  if (canonical !== home || !isSafeDirectory(await lstatOrUndefined(home))) refuse("unsafe_home");
  return home;
}

/** The private state holds only the record, the lock and a bounded number of interrupted record updates. */
async function checkState(state: string): Promise<void> {
  const names = await entries(state);
  if (names.some((name) => name !== RECORD && name !== LOCK && !RECORD_TEMP.test(name))) refuse("foreign_entry");
  if (names.filter((name) => RECORD_TEMP.test(name)).length > MAX_RECORD_TEMPS) refuse("retention_full");
}

/**
 * Before anything is recovered or changed: the recorded tree is still the
 * recorded one, whole, and holds nothing the record does not name. Without a
 * record, a folder is adopted only while it holds nothing (an empty `b/`).
 */
async function checkTree(run: Run): Promise<void> {
  const { paths, record } = run;
  const root = await lstatOrUndefined(paths.root);
  if (record.tree === null) {
    if (root === undefined) return;
    if (!isSafeDirectory(root)) refuse("unsafe_path");
    const names = await entries(paths.root);
    if (names.some((name) => name !== BUILDS)) refuse("foreign_root");
    if (names.length === 1) {
      if (!isSafeDirectory(await lstatOrUndefined(paths.builds))) refuse("unsafe_path");
      if ((await entries(paths.builds)).length !== 0) refuse("foreign_root");
    }
    return;
  }
  await sameTree(run);
  const pending = record.pending;
  const rootNames = new Set<string>([POINTER, BUILDS, ...record.leftovers.map((leftover) => leftover.name)]);
  if (pending?.op === "pointer") rootNames.add(pending.temp);
  if ((await entries(paths.root)).some((name) => !rootNames.has(name))) refuse("foreign_entry");
  const buildNames = new Set<string>([...Object.keys(record.builds), ...record.leftovers.map((leftover) => leftover.name)]);
  if (pending?.op === "stage") {
    buildNames.add(pending.staging);
    buildNames.add(pending.build);
  }
  if ((await entries(paths.builds, MAX_DIRECTORY_ENTRIES)).some((name) => !buildNames.has(name))) refuse("foreign_entry");
}

/** Every directory of the recorded tree is still the very one recorded. */
async function sameTree(run: Run): Promise<void> {
  const tree = run.record.tree;
  if (tree === null || tree.state !== run.state) return refuse("root_replaced");
  const { paths } = run;
  for (const [path, recorded, privateOnly] of [
    [paths.extensions, tree.extensions, false], [paths.state, tree.state, true], [paths.root, tree.root, false], [paths.builds, tree.builds, false],
  ] as const) {
    const info = await lstatOrUndefined(path);
    if (info === undefined) refuse("root_missing");
    if (!isSafeDirectory(info, privateOnly) || identity(info) !== recorded) refuse("root_replaced");
  }
}

/** Create the folder and `b/` (or adopt them empty) and record the tree. */
async function establishTree(run: Run): Promise<void> {
  if (run.record.tree !== null) return;
  const { paths, options } = run;
  const extensions = await ensureDirectory(paths.extensions, options.authority);
  const state = await ensureDirectory(paths.state, options.authority, true);
  if (identity(state) !== run.state) refuse("root_replaced");
  const root = await ensureDirectory(paths.root, options.authority);
  const builds = await ensureDirectory(paths.builds, options.authority);
  await save(run, { ...run.record, tree: { extensions: identity(extensions), state: identity(state), root: identity(root), builds: identity(builds) } });
  // Still empty after the authority's answers: nothing was adopted along with it.
  await checkTree(run);
}

/**
 * Forget recorded builds and leftovers that are gone from the folder (the
 * owner removed them by hand): nothing of anyone's is there any more. This
 * deletes nothing, and it is how the owner makes room after `retention_full`.
 */
async function forgetVanished(run: Run): Promise<void> {
  const { paths } = run;
  const builds: Record<string, BuildEntry> = {};
  for (const [build, entry] of Object.entries(run.record.builds)) {
    if (await lstatOrUndefined(join(paths.builds, build)) !== undefined) builds[build] = entry;
  }
  const leftovers: Leftover[] = [];
  for (const leftover of run.record.leftovers) {
    const path = STAGING.test(leftover.name) ? join(paths.builds, leftover.name) : join(paths.root, leftover.name);
    if (await lstatOrUndefined(path) !== undefined) leftovers.push(leftover);
  }
  if (Object.keys(builds).length !== Object.keys(run.record.builds).length || leftovers.length !== run.record.leftovers.length) {
    await save(run, { ...run.record, builds, leftovers });
  }
}

async function publishBuild(run: Run): Promise<PublicationOutcome> {
  const { paths, source, options } = run;
  const current = await readPointer(paths.root);
  if (run.record.pointer !== null && current === undefined) refuse("pointer_missing");
  if (!samePointer(current, run.record.pointer)) refuse("pointer_modified");
  await forgetVanished(run);
  const recorded = run.record.builds[source.build];
  const target = join(paths.builds, source.build);
  if (recorded !== undefined) {
    if (await holdsExactly(target, recorded.files, recorded) === undefined) refuse("build_modified");
    if (current !== undefined && current.data.equals(source.pointer) && run.record.pointer?.build === source.build) {
      await confirm(options.authority);
      await readBack(run, target);
      // No success said for a caller that stopped meanwhile.
      stillLive(options.authority);
      return { status: "current", build: source.build };
    }
  }
  let staged = false;
  if (recorded === undefined) {
    if (await lstatOrUndefined(target) !== undefined) refuse("foreign_build");
    const builds = Object.values(run.record.builds);
    const count = builds.length + run.record.leftovers.length + 1;
    const bytes = [...builds, ...run.record.leftovers].reduce((total, item) => total + item.bytes, 0) + source.bytes;
    if (count > STABLE_EXTENSION_MAX_BUILDS || bytes > STABLE_EXTENSION_MAX_BYTES) refuse("retention_full");
    await stage(run, target);
    staged = true;
  }
  await point(run, target);
  return { status: "published", build: source.build, staged };
}

/**
 * The last check before saying `current` or `published`, after the last
 * authority answer (for `published`, the one of the final record update):
 * the tree, the private state and the record are the ones this run left,
 * the pointer is the recorded one with exactly the bytes for this build, and
 * the build is exactly the recorded one.
 */
async function readBack(run: Run, target: string): Promise<void> {
  const { paths, source } = run;
  await sameTree(run);
  await sameState(run);
  await recordUnchanged(run);
  const pointer = run.record.pointer;
  const recorded = run.record.builds[source.build];
  const now = await readPointer(paths.root);
  if (pointer?.build !== source.build || now === undefined || !samePointer(now, pointer) || !now.data.equals(source.pointer)) refuse("pointer_modified");
  if (recorded === undefined || await holdsExactly(target, recorded.files, recorded) === undefined) refuse("build_modified");
}

/** Copy the build into a fresh staging directory, verify it after the last authority check, rename it into `b/<build>/`, read it back. */
async function stage(run: Run, target: string): Promise<void> {
  const { paths, source, options } = run;
  const staging = `.staging-${token()}`;
  const directory = join(paths.builds, staging);
  const intent = { op: "stage", build: source.build, staging, files: source.list, identity: null, inodes: null } as const;
  await save(run, { ...run.record, pending: intent });
  await step(run, "staging-recorded");
  await confirm(options.authority);
  await sameTree(run);
  await change(options.authority, () => mkdir(directory, { mode: 0o700 }));
  const created = await lstatOrUndefined(directory);
  if (!isSafeDirectory(created)) refuse("staging_mismatch");
  const staged = identity(created!);
  await save(run, { ...run.record, pending: { ...intent, identity: staged } });
  const written: Record<string, string> = {};
  for (const [name, data] of source.files) {
    // Only ever into the directory it created and recorded.
    const into = await lstatOrUndefined(directory);
    if (!isSafeDirectory(into) || identity(into!) !== staged) refuse("staging_mismatch");
    written[name] = await writeNew(options.authority, join(directory, name), data);
    await step(run, "staging-file");
  }
  await syncDirectory(directory);
  // Which files are this publisher's own, should it be interrupted before the rename.
  await save(run, { ...run.record, pending: { ...intent, identity: staged, inodes: written } });
  await step(run, "staging-written");
  await confirm(options.authority);
  // Everything the rename depends on, checked after the authority's answer.
  const inodes = await holdsExactly(directory, source.list, { identity: staged, inodes: written });
  if (inodes === undefined) refuse("staging_mismatch");
  await sameTree(run);
  if (await lstatOrUndefined(target) !== undefined) refuse("foreign_build");
  await change(options.authority, () => rename(directory, target));
  await syncDirectory(paths.builds);
  if (await holdsExactly(target, source.list, { identity: staged, inodes: inodes! }) === undefined) refuse("staging_mismatch");
  await step(run, "build-renamed");
  const entry: BuildEntry = { files: source.list, bytes: source.bytes, identity: staged, inodes: inodes! };
  await save(run, { ...run.record, builds: { ...run.record.builds, [source.build]: entry }, pending: null });
}

/**
 * Replace `manifest.json` with the pointer to `b/<build>/`: the one change
 * Chrome sees, as one rename, after the last authority check and a check of
 * everything it depends on; then read it back before saying so.
 */
async function point(run: Run, target: string): Promise<void> {
  const { paths, source, options } = run;
  // A temp file left by an interrupted change counts against the bound too.
  if (run.record.leftovers.length >= STABLE_EXTENSION_MAX_BUILDS) refuse("retention_full");
  const temp = `${POINTER}.tmp-${token()}`;
  const tempPath = join(paths.root, temp);
  const previous = run.record.pointer;
  const recorded = run.record.builds[source.build]!;
  const sha = sha256(source.pointer);
  const intent = { op: "pointer", build: source.build, temp, sha256: sha, size: source.pointer.byteLength, previous, identity: null } as const;
  await save(run, { ...run.record, pending: intent });
  await step(run, "pointer-recorded");
  await confirm(options.authority);
  await sameTree(run);
  const written = await writeNew(options.authority, tempPath, source.pointer);
  await save(run, { ...run.record, pending: { ...intent, identity: written } });
  await step(run, "pointer-written");
  await confirm(options.authority);
  // Everything the rename depends on, checked after the authority's answer; the file renamed, last.
  if (await holdsExactly(target, recorded.files, recorded) === undefined) refuse("build_modified");
  await sameTree(run);
  await sameState(run);
  if (!samePointer(await readPointer(paths.root), previous)) refuse("pointer_modified");
  const staged = await readBounded(tempPath, source.pointer.byteLength).catch(() => refuse("staging_mismatch"));
  if (!isOwnFile(staged.info) || identity(staged.info) !== written || !staged.data.equals(source.pointer)) refuse("staging_mismatch");
  // Those reads took time: the authority's last word comes now, and nothing is
  // awaited between it and the rename. From the rename on, any failure (a
  // refusal included) is `uncertain`, never a refusal: it cannot be called back.
  stillLive(options.authority);
  run.committed = source.build;
  await rename(tempPath, join(paths.root, POINTER));
  await step(run, "pointer-renamed");
  const now = await readPointer(paths.root);
  if (now === undefined || now.identity !== written || now.sha256 !== sha) throw new Error("the pointer read back differently");
  await syncDirectory(paths.root);
  await save(run, { ...run.record, pointer: { build: source.build, sha256: sha, size: source.pointer.byteLength, identity: written }, pending: null });
  // The record update waited for the authority once more.
  await readBack(run, target);
  // No success said for a caller that stopped meanwhile: `uncertain`.
  stillLive(options.authority);
}

/**
 * The files of an interrupted staging of this publisher, when the directory
 * and every file in it are the very ones the record names, complete and
 * unchanged, each with the fingerprint it was read with; `undefined` when
 * anything is partial, changed, unrecorded or someone else's.
 */
async function ownCompleteFiles(directory: string, recorded: string, inodes: Readonly<Record<string, string>>, list: FileList):
  Promise<ReadonlyArray<{ readonly name: string; readonly fingerprint: string }> | undefined> {
  try {
    const info = await lstatOrUndefined(directory);
    if (!isSafeDirectory(info) || identity(info) !== recorded) return undefined;
    const files: Array<{ name: string; fingerprint: string }> = [];
    for (const name of await listDirectory(directory, MAX_BUILD_FILES + 1, true)) {
      const entry = list[name];
      if (entry === undefined) return undefined;
      const read = await readBounded(join(directory, name), entry.size);
      if (!isOwnFile(read.info) || identity(read.info) !== inodes[name] || read.data.byteLength !== entry.size || sha256(read.data) !== entry.sha256) return undefined;
      files.push({ name, fingerprint: fingerprint(read.info) });
    }
    return files;
  } catch {
    return undefined;
  }
}

/**
 * Remove a file only while it is still, by every attribute a change would
 * touch, the very file verified; `false` (nothing removed) otherwise.
 */
async function removeIfUnchanged(authority: ExtensionPublicationAuthority, path: string, verified: string): Promise<boolean> {
  const info = await lstatOrUndefined(path);
  if (info === undefined || !isOwnFile(info) || fingerprint(info) !== verified) return false;
  try {
    await change(authority, () => unlink(path));
    return true;
  } catch (error) {
    if (isCode(error, "ENOENT")) return false;
    throw error;
  }
}

/**
 * Remove an interrupted staging directory of this publisher, verified after
 * the authority's answer: every file complete, unchanged and the very one
 * recorded. `false` when anything is ambiguous; whatever is left stays.
 */
async function removeOwnStaging(run: Run, directory: string, pending: Extract<Pending, { op: "stage" }>): Promise<boolean> {
  if (pending.identity === null || pending.inodes === null) return false;
  await confirm(run.options.authority);
  await sameTree(run);
  const own = await ownCompleteFiles(directory, pending.identity, pending.inodes, pending.files);
  if (own === undefined) return false;
  for (const file of own) {
    if (!await removeIfUnchanged(run.options.authority, join(directory, file.name), file.fingerprint)) return false;
  }
  const info = await lstatOrUndefined(directory);
  if (!isSafeDirectory(info) || identity(info!) !== pending.identity) return false;
  try {
    // Only an empty directory: anything that appeared in it meanwhile stays.
    await change(run.options.authority, () => rmdir(directory));
  } catch (error) {
    if (isCode(error, "ENOTEMPTY") || isCode(error, "EEXIST") || isCode(error, "ENOENT")) return false;
    throw error;
  }
  await syncDirectory(run.paths.builds);
  return true;
}

/**
 * Remove an interrupted pointer temp of this publisher, verified after the
 * authority's answer: the very file recorded, with exactly the recorded
 * bytes. `false` when anything is ambiguous; it then stays.
 */
async function removeOwnPointerTemp(run: Run, path: string, pending: Extract<Pending, { op: "pointer" }>): Promise<boolean> {
  if (pending.identity === null) return false;
  await confirm(run.options.authority);
  await sameTree(run);
  const read = await readBounded(path, pending.size).catch(() => undefined);
  if (read === undefined || !isOwnFile(read.info) || identity(read.info) !== pending.identity
    || read.data.byteLength !== pending.size || sha256(read.data) !== pending.sha256) return false;
  if (!await removeIfUnchanged(run.options.authority, path, fingerprint(read.info))) return false;
  await syncDirectory(run.paths.root);
  return true;
}

/**
 * Resolve what the record says was in progress, in the verified tree.
 * Staging and pointer temps are removed only when, after the authority's
 * answer, every file is complete and exactly the one recorded; anything
 * else is left where it is and counted. A pointer change is read back: the
 * new file rolls forward, the old one rolls back, anything else stops
 * publication.
 */
async function recover(run: Run): Promise<void> {
  const { paths } = run;
  const pending = run.record.pending;
  if (pending === null) return;
  const leftovers = [...run.record.leftovers];
  if (pending.op === "stage") {
    const directory = join(paths.builds, pending.staging);
    if (await lstatOrUndefined(directory) !== undefined && !await removeOwnStaging(run, directory, pending)) {
      leftovers.push({ name: pending.staging, bytes: bytesOf(pending.files) });
    }
    let builds = run.record.builds;
    const target = join(paths.builds, pending.build);
    // Renamed into place before the record said so: the very directory staged, with exactly the intended bytes.
    if (builds[pending.build] === undefined && pending.identity !== null && pending.inodes !== null && await lstatOrUndefined(target) !== undefined) {
      const inodes = await holdsExactly(target, pending.files, { identity: pending.identity, inodes: pending.inodes });
      if (inodes !== undefined) {
        builds = { ...builds, [pending.build]: { files: pending.files, bytes: bytesOf(pending.files), identity: pending.identity, inodes } };
      }
    }
    await save(run, { ...run.record, builds, leftovers, pending: null });
    return;
  }
  const tempPath = join(paths.root, pending.temp);
  if (await lstatOrUndefined(tempPath) !== undefined && !await removeOwnPointerTemp(run, tempPath, pending)) {
    leftovers.push({ name: pending.temp, bytes: pending.size });
  }
  const current = await readPointer(paths.root);
  const intended: Pointer | null = pending.identity === null ? null
    : { build: pending.build, sha256: pending.sha256, size: pending.size, identity: pending.identity };
  const pointer = intended !== null && samePointer(current, intended) ? intended
    : samePointer(current, pending.previous) ? pending.previous : refuse("pointer_modified");
  await save(run, { ...run.record, pointer, leftovers, pending: null });
}
