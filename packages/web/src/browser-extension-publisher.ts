import { createHash, randomBytes } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rename, rmdir, unlink } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { CHROME_EXTENSION_ID, chromeExtensionIdFromManifestKey } from "./browser-extension.js";
import { verifyExtensionBuild, type ExtensionBuildFile } from "./browser-extension-build.js";

/**
 * Publication of the stable "mono-agent for Chrome" folder (dormant: nothing
 * calls it yet). Chrome loads `~/.mono-agent/extensions/chrome/` once, by
 * hand; after that each console build is published into it and the user
 * presses ↻ (Reload) on the extension's card.
 *
 *     <home>/.mono-agent/extensions/
 *       chrome/                      the folder Chrome loads; created, never removed or replaced
 *         manifest.json              the only file that changes: one atomic rename per publication
 *         b/<build>/…                immutable, byte-exact copy of one flat build
 *       .chrome-publication/         private (0700) state, outside the folder Chrome loads
 *         record.json                what this publisher wrote, with exact sizes and SHA-256
 *         lock.sqlite                exclusive while publishing (released by the OS on a crash)
 *
 * Ownership is only ever this durable private record of what was written,
 * never a name, a mode, a self-hash or files that happen to verify. Entries
 * the record does not name are foreign: never written over, moved or
 * deleted. Every step that changes the folder first asks the caller's
 * publication authority again. Nothing is deleted for age, count or because
 * Chrome is not connected; when the bound (32 builds or 64 MiB) is reached
 * the publisher stops and says so. The only deletions are recovery of this
 * publisher's own interrupted staging, verified byte for byte against the
 * record's intent.
 *
 * A crash at any point leaves either the previous pointer or the new one,
 * never a partial build behind the pointer: a build is copied into a
 * staging directory, verified, renamed into place, and only then is
 * `manifest.json` replaced. The next publication first resolves what the
 * record says was in progress. Before the pointer rename the outcome is a
 * refusal and the pointer is unchanged; from the rename on, a failure is
 * reported as `uncertain` until the next publication reads it back.
 */

/** The stable folder under the owner's home. */
export const STABLE_EXTENSION_PATH = [".mono-agent", "extensions", "chrome"] as const;
/** Private publication state, a sibling of the folder Chrome loads. */
const STATE_DIRECTORY = ".chrome-publication";
const BUILDS = "b";
const POINTER = "manifest.json";
const RECORD = "record.json";
const RECORD_NEXT = "record.json.next";
const LOCK = "lock.sqlite";
const RECORD_KIND = "mono-agent-chrome-extension-publication";

/** The retention bound: past it the publisher stops instead of deleting anything. */
export const STABLE_EXTENSION_MAX_BUILDS = 32;
export const STABLE_EXTENSION_MAX_BYTES = 64 * 1024 * 1024;
/** The same bounds as a build itself (`browser-extension-build.ts`). */
const MAX_BUILD_FILES = 64;
const MAX_BUILD_BYTES = 16 * 1024 * 1024;
const MAX_RECORD_BYTES = 1024 * 1024;
const MAX_POINTER_BYTES = 64 * 1024;
const MAX_ROOT_ENTRIES = 256;

const BUILD = /^[0-9a-f]{64}$/u;
const SHA256 = /^[0-9a-f]{64}$/u;
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const STAGING = /^\.staging-[0-9a-f]{32}$/u;
const POINTER_TEMP = /^manifest\.json\.tmp-[0-9a-f]{32}$/u;
const IDENTITY = /^[0-9]{1,20}:[0-9]{1,20}$/u;

/**
 * Who may publish, asked again before every change. The home is the
 * canonical account home the folder is fixed under, never `HOME`,
 * configuration or a request. `confirm` rejects once this process no longer
 * holds exclusive publication authority (see RESULT-7 for the managed
 * console's contract); it is not a hint and is never cached here.
 */
export interface ExtensionPublicationAuthority {
  readonly home: string;
  confirm(): Promise<void>;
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

export interface PublishStableExtensionOptions {
  /** The flat build to publish: the running package's own `extension/dist`. */
  readonly source: string;
  readonly authority: ExtensionPublicationAuthority;
  /** Tests only: throw here to stop the publication as a crash would. It can only end the operation. */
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
  | "foreign_root"
  | "foreign_build"
  | "root_replaced"
  | "build_modified"
  | "pointer_modified"
  | "staging_mismatch"
  | "retention_full"
  | "io_error";

export type PublicationOutcome =
  /** The pointer names the build now, recorded durably. `staged`: its files were copied in this run. */
  | { readonly status: "published"; readonly build: string; readonly staged: boolean }
  /** The pointer already named this exact build; nothing changed. */
  | { readonly status: "current"; readonly build: string }
  /** Refused before the pointer changed: Chrome sees the same folder as before. */
  | { readonly status: "refused"; readonly reason: PublicationRefusal }
  /** The pointer rename was attempted; whether it (or its record) is durable is unknown until the next publication reads it back. */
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
  readonly build: string | null;
  readonly sha256: string;
  readonly size: number;
}
interface Leftover {
  readonly name: string;
  readonly bytes: number;
}
type Pending =
  | { readonly op: "stage"; readonly build: string; readonly staging: string; readonly files: FileList }
  | { readonly op: "pointer"; readonly build: string; readonly temp: string; readonly sha256: string; readonly size: number; readonly previous: Pointer | null };
interface PublicationRecord {
  readonly schema: 1;
  readonly kind: typeof RECORD_KIND;
  /** Device and inode of the folder and of its `b/`, from when this publisher created or adopted them. */
  readonly root: string | null;
  readonly buildsDirectory: string | null;
  readonly pointer: Pointer | null;
  readonly builds: Readonly<Record<string, { readonly files: FileList; readonly bytes: number }>>;
  /** This publisher's interrupted entries it could not verify byte for byte: left in place, counted against the bound. */
  readonly leftovers: readonly Leftover[];
  readonly pending: Pending | null;
}

const EMPTY_RECORD: PublicationRecord = { schema: 1, kind: RECORD_KIND, root: null, buildsDirectory: null, pointer: null, builds: {}, leftovers: [], pending: null };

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

const identity = (info: BigIntStats): string => `${String(info.dev)}:${String(info.ino)}`;

/** A real directory (never a link) of this user that nobody else may write. */
function isSafeDirectory(info: BigIntStats | undefined, privateOnly = false): info is BigIntStats {
  return info !== undefined && info.isDirectory() && !info.isSymbolicLink() && Number(info.uid) === ownUid
    && (Number(info.mode) & (privateOnly ? 0o077 : 0o022)) === 0;
}

async function ensureDirectory(path: string, authority: ExtensionPublicationAuthority, privateOnly = false): Promise<BigIntStats> {
  let info = await lstatOrUndefined(path);
  if (info === undefined) {
    await confirm(authority);
    try {
      await mkdir(path, { mode: 0o700 });
    } catch (error) {
      if (!isCode(error, "EEXIST")) throw error;
    }
    info = await lstatOrUndefined(path);
  }
  if (!isSafeDirectory(info, privateOnly)) refuse("unsafe_path");
  return info!;
}

/** Read a whole regular file without following a link, refusing more than `limit` bytes. */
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
    return { data, info };
  } finally {
    await handle.close();
  }
}

/** The names in a directory, refusing more than `limit` and a directory replaced while listed. */
async function listDirectory(path: string, limit: number): Promise<string[]> {
  const before = await lstatOrUndefined(path);
  if (before === undefined || !before.isDirectory()) throw new Error("not a directory");
  const names = await readdir(path);
  if (names.length > limit) throw new Error("too many entries");
  const after = await lstatOrUndefined(path);
  if (after === undefined || identity(after) !== identity(before)) throw new Error("directory replaced while listed");
  return names.sort();
}

async function writeNew(path: string, data: Uint8Array): Promise<void> {
  const handle = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    await handle.writeFile(data);
    await handle.sync();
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

async function readSource(directory: string): Promise<Source> {
  const files = new Map<string, Buffer>();
  try {
    const top = await lstatOrUndefined(directory);
    if (top === undefined || !top.isDirectory() || top.isSymbolicLink()) refuse("invalid_source");
    let total = 0;
    for (const name of await listDirectory(directory, MAX_BUILD_FILES)) {
      if (!FILE_NAME.test(name)) refuse("invalid_source");
      const { data } = await readBounded(join(directory, name), MAX_BUILD_BYTES - total);
      total += data.byteLength;
      files.set(name, data);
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

function parseFileList(value: unknown): FileList {
  const entries = Object.entries(objectOf(value));
  if (entries.length === 0 || entries.length > MAX_BUILD_FILES) throw new Error("file list");
  let total = 0;
  for (const [name, entry] of entries) {
    const file = objectOf(entry);
    if (!FILE_NAME.test(name) || Object.keys(file).length !== 2 || !Number.isSafeInteger(file.size) || (file.size as number) < 0
      || typeof file.sha256 !== "string" || !SHA256.test(file.sha256)) throw new Error("file entry");
    total += file.size as number;
  }
  if (total > MAX_BUILD_BYTES) throw new Error("file list size");
  return value as FileList;
}

function parsePointer(value: unknown): Pointer | null {
  if (value === null) return null;
  const pointer = objectOf(value);
  if (Object.keys(pointer).length !== 3 || !(pointer.build === null || (typeof pointer.build === "string" && BUILD.test(pointer.build)))
    || typeof pointer.sha256 !== "string" || !SHA256.test(pointer.sha256)
    || !Number.isSafeInteger(pointer.size) || (pointer.size as number) < 0 || (pointer.size as number) > MAX_POINTER_BYTES) throw new Error("pointer");
  return value as Pointer;
}

/** Strictly this publisher's own serialization; anything else is refused, never repaired. */
function parseRecord(data: Buffer): PublicationRecord {
  const record = objectOf(JSON.parse(data.toString("utf8")));
  if (record.schema !== 1 || record.kind !== RECORD_KIND || Object.keys(record).length !== 8) throw new Error("record");
  for (const key of ["root", "buildsDirectory"] as const) {
    if (record[key] !== null && (typeof record[key] !== "string" || !IDENTITY.test(record[key]))) throw new Error(key);
  }
  parsePointer(record.pointer);
  const builds = Object.entries(objectOf(record.builds));
  if (builds.length > STABLE_EXTENSION_MAX_BUILDS) throw new Error("builds");
  for (const [build, entry] of builds) {
    const item = objectOf(entry);
    if (!BUILD.test(build) || Object.keys(item).length !== 2 || item.bytes !== bytesOf(parseFileList(item.files))) throw new Error("build");
  }
  if (!Array.isArray(record.leftovers) || record.leftovers.length > STABLE_EXTENSION_MAX_BUILDS) throw new Error("leftovers");
  for (const item of record.leftovers as unknown[]) {
    const leftover = objectOf(item);
    if (Object.keys(leftover).length !== 2 || typeof leftover.name !== "string" || !(STAGING.test(leftover.name) || POINTER_TEMP.test(leftover.name))
      || !Number.isSafeInteger(leftover.bytes) || (leftover.bytes as number) < 0) throw new Error("leftover");
  }
  if (record.pending !== null) {
    const pending = objectOf(record.pending);
    if (typeof pending.build !== "string" || !BUILD.test(pending.build)) throw new Error("pending");
    if (pending.op === "stage") {
      if (Object.keys(pending).length !== 4 || typeof pending.staging !== "string" || !STAGING.test(pending.staging)) throw new Error("pending");
      parseFileList(pending.files);
    } else if (pending.op === "pointer") {
      if (Object.keys(pending).length !== 6 || typeof pending.temp !== "string" || !POINTER_TEMP.test(pending.temp)
        || typeof pending.sha256 !== "string" || !SHA256.test(pending.sha256) || !Number.isSafeInteger(pending.size)) throw new Error("pending");
      parsePointer(pending.previous);
    } else throw new Error("pending");
  }
  return record as unknown as PublicationRecord;
}

async function readRecord(state: string): Promise<PublicationRecord> {
  const path = join(state, RECORD);
  if (await lstatOrUndefined(path) === undefined) return EMPTY_RECORD;
  try {
    const { data, info } = await readBounded(path, MAX_RECORD_BYTES);
    if (Number(info.uid) !== ownUid || info.nlink !== 1n || (Number(info.mode) & 0o077) !== 0) throw new Error("record file");
    return parseRecord(data);
  } catch {
    return refuse("record_invalid");
  }
}

/** Replace the record durably: a fixed private temp of this publisher's own, then one rename. */
async function writeRecord(state: string, record: PublicationRecord): Promise<PublicationRecord> {
  const next = join(state, RECORD_NEXT);
  const existing = await lstatOrUndefined(next);
  if (existing !== undefined && (!existing.isFile() || Number(existing.uid) !== ownUid || existing.nlink !== 1n)) refuse("unsafe_path");
  const handle = await open(next, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(record, null, 2)}\n`, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(next, join(state, RECORD));
  await syncDirectory(state);
  return record;
}

/** Exclusive for the whole publication, across processes; the OS releases it if this one dies. */
async function acquireLock(state: string): Promise<() => void> {
  const path = join(state, LOCK);
  const existing = await lstatOrUndefined(path);
  if (existing !== undefined && (!existing.isFile() || Number(existing.uid) !== ownUid || existing.nlink !== 1n)) refuse("unsafe_path");
  const database = new DatabaseSync(path, { timeout: 0 });
  try {
    database.exec("CREATE TABLE IF NOT EXISTS publication_lock (id INTEGER PRIMARY KEY CHECK (id = 1)); PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE;");
  } catch {
    database.close();
    refuse("busy");
  }
  return () => {
    try {
      database.exec("ROLLBACK");
    } finally {
      database.close();
    }
  };
}

// ---- verification against the record ---------------------------------------

/** Whether a directory holds exactly these files, byte for byte, as single-link regular files of this user. */
async function holdsExactly(directory: string, list: FileList): Promise<boolean> {
  try {
    if (!isSafeDirectory(await lstatOrUndefined(directory))) return false;
    const names = await listDirectory(directory, MAX_BUILD_FILES);
    const expected = Object.keys(list).sort();
    if (names.length !== expected.length || names.some((name, index) => name !== expected[index])) return false;
    for (const name of names) {
      const entry = list[name]!;
      const { data, info } = await readBounded(join(directory, name), entry.size);
      if (Number(info.uid) !== ownUid || info.nlink !== 1n || data.byteLength !== entry.size || sha256(data) !== entry.sha256) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether an interrupted staging directory holds nothing but this
 * publisher's own writes: intended names only, each complete and exact, or a
 * byte-exact prefix of the intended bytes when they are known (the same
 * build is being published again).
 */
async function onlyOwnWrites(directory: string, list: FileList, known: ReadonlyMap<string, Buffer> | undefined): Promise<string[] | undefined> {
  try {
    if (!isSafeDirectory(await lstatOrUndefined(directory))) return undefined;
    const names = await listDirectory(directory, MAX_BUILD_FILES);
    for (const name of names) {
      const entry = list[name];
      if (entry === undefined) return undefined;
      const { data, info } = await readBounded(join(directory, name), entry.size);
      if (Number(info.uid) !== ownUid || info.nlink !== 1n) return undefined;
      const exact = data.byteLength === entry.size && sha256(data) === entry.sha256;
      const prefix = known?.get(name)?.subarray(0, data.byteLength).equals(data) === true;
      if (!exact && !prefix) return undefined;
    }
    return names;
  } catch {
    return undefined;
  }
}

async function readPointer(root: string): Promise<{ readonly sha256: string; readonly size: number; readonly data: Buffer } | undefined> {
  const path = join(root, POINTER);
  const info = await lstatOrUndefined(path);
  if (info === undefined) return undefined;
  try {
    const { data, info: read } = await readBounded(path, MAX_POINTER_BYTES);
    if (Number(read.uid) !== ownUid || read.nlink !== 1n) throw new Error("pointer file");
    return { sha256: sha256(data), size: data.byteLength, data };
  } catch {
    return refuse("pointer_modified");
  }
}

const samePointer = (current: { readonly sha256: string; readonly size: number } | undefined, expected: Pointer | null): boolean =>
  expected === null ? current === undefined : current !== undefined && current.sha256 === expected.sha256 && current.size === expected.size;

// ---- publication -----------------------------------------------------------

interface Run {
  readonly paths: Layout;
  readonly source: Source;
  readonly options: PublishStableExtensionOptions;
  record: PublicationRecord;
  /** Set right before the pointer rename: from here a failure is `uncertain`. */
  committed: string | undefined;
}

const step = async (run: Run, name: PublicationStep): Promise<void> => { await run.options.interrupt?.(name); };
const save = async (run: Run, record: PublicationRecord): Promise<void> => { run.record = await writeRecord(run.paths.state, record); };

/**
 * Publish the build in `options.source` into the stable folder under the
 * authority's home, and point the folder's `manifest.json` at it. Dormant:
 * only the managed console may call it, after a successful bind (RESULT-7).
 */
export async function publishStableExtension(options: PublishStableExtensionOptions): Promise<PublicationOutcome> {
  let run: Run | undefined;
  try {
    if (typeof process.getuid !== "function") refuse("unsupported_platform");
    ownUid = process.getuid!();
    const source = await readSource(options.source);
    const paths = layout(await checkedHome(options.authority.home));
    run = { paths, source, options, record: EMPTY_RECORD, committed: undefined };
    await ensureDirectory(paths.monoAgent, options.authority);
    await ensureDirectory(paths.extensions, options.authority);
    await ensureDirectory(paths.state, options.authority, true);
    const release = await acquireLock(paths.state);
    try {
      run.record = await readRecord(paths.state);
      await recover(run);
      await adoptRoot(run);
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

/** The folder and its `b/`: created here, or adopted only while they hold nothing that could be anyone's. */
async function adoptRoot(run: Run): Promise<void> {
  const { paths, options } = run;
  let root = await lstatOrUndefined(paths.root);
  if (run.record.root === null) {
    if (root === undefined) {
      root = await ensureDirectory(paths.root, options.authority);
    } else {
      if (!isSafeDirectory(root)) refuse("unsafe_path");
      const names = await listDirectory(paths.root, MAX_ROOT_ENTRIES).catch(() => refuse("unsafe_path"));
      if (names.some((name) => name === POINTER || name === BUILDS || POINTER_TEMP.test(name))) refuse("foreign_root");
    }
    await save(run, { ...run.record, root: identity(root) });
  } else if (!isSafeDirectory(root) || identity(root) !== run.record.root) {
    refuse("root_replaced");
  }
  let builds = await lstatOrUndefined(paths.builds);
  if (run.record.buildsDirectory === null) {
    if (builds === undefined) {
      builds = await ensureDirectory(paths.builds, options.authority);
    } else if (!isSafeDirectory(builds) || (await listDirectory(paths.builds, 1).catch(() => refuse("foreign_root"))).length !== 0) {
      refuse("foreign_root");
    }
    await save(run, { ...run.record, buildsDirectory: identity(builds) });
  } else if (!isSafeDirectory(builds) || identity(builds) !== run.record.buildsDirectory) {
    refuse("root_replaced");
  }
}

/** Neither the folder nor its `b/` was swapped for another directory since the record named them. */
async function sameRoot(run: Run): Promise<void> {
  const root = await lstatOrUndefined(run.paths.root);
  const builds = await lstatOrUndefined(run.paths.builds);
  if (!isSafeDirectory(root) || identity(root) !== run.record.root || !isSafeDirectory(builds) || identity(builds) !== run.record.buildsDirectory) {
    refuse("root_replaced");
  }
}

/**
 * Forget recorded builds and leftovers that are gone from the folder (the
 * owner removed them by hand): nothing of anyone's is there any more. This
 * deletes nothing, and it is how the owner makes room after `retention_full`.
 */
async function forgetVanished(run: Run): Promise<void> {
  const { paths } = run;
  const builds: Record<string, { readonly files: FileList; readonly bytes: number }> = {};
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
  const { paths, source } = run;
  const current = await readPointer(paths.root);
  if (!samePointer(current, run.record.pointer)) refuse("pointer_modified");
  await forgetVanished(run);
  const recorded = run.record.builds[source.build];
  const target = join(paths.builds, source.build);
  if (recorded !== undefined) {
    if (!await holdsExactly(target, recorded.files)) refuse("build_modified");
    if (current !== undefined && current.data.equals(source.pointer) && run.record.pointer?.build === source.build) {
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

/** Copy the build into a fresh staging directory, verify it, and rename it into `b/<build>/`. */
async function stage(run: Run, target: string): Promise<void> {
  const { paths, source, options } = run;
  const staging = `.staging-${token()}`;
  const directory = join(paths.builds, staging);
  await save(run, { ...run.record, pending: { op: "stage", build: source.build, staging, files: source.list } });
  await step(run, "staging-recorded");
  await confirm(options.authority);
  await mkdir(directory, { mode: 0o700 });
  for (const [name, data] of source.files) {
    await writeNew(join(directory, name), data);
    await step(run, "staging-file");
  }
  await syncDirectory(directory);
  if (!await holdsExactly(directory, source.list)) refuse("staging_mismatch");
  await step(run, "staging-written");
  await confirm(options.authority);
  await sameRoot(run);
  if (await lstatOrUndefined(target) !== undefined) refuse("foreign_build");
  await rename(directory, target);
  await syncDirectory(paths.builds);
  await step(run, "build-renamed");
  await save(run, { ...run.record, builds: { ...run.record.builds, [source.build]: { files: source.list, bytes: source.bytes } }, pending: null });
}

/** Replace `manifest.json` with the pointer to `b/<build>/`: the one change Chrome sees, as one rename. */
async function point(run: Run, target: string): Promise<void> {
  const { paths, source, options } = run;
  // A temp file left by an interrupted change counts against the bound too.
  if (run.record.leftovers.length >= STABLE_EXTENSION_MAX_BUILDS) refuse("retention_full");
  const temp = `${POINTER}.tmp-${token()}`;
  const previous = run.record.pointer;
  const next: Pointer = { build: source.build, sha256: sha256(source.pointer), size: source.pointer.byteLength };
  await save(run, { ...run.record, pending: { op: "pointer", build: source.build, temp, sha256: next.sha256, size: next.size, previous } });
  await step(run, "pointer-recorded");
  await confirm(options.authority);
  await writeNew(join(paths.root, temp), source.pointer);
  await step(run, "pointer-written");
  // Last checks before the change: the build it names, the folder, the pointer it replaces, the authority.
  if (!await holdsExactly(target, run.record.builds[source.build]!.files)) refuse("build_modified");
  await sameRoot(run);
  if (!samePointer(await readPointer(paths.root), previous)) refuse("pointer_modified");
  await confirm(options.authority);
  run.committed = source.build;
  await rename(join(paths.root, temp), join(paths.root, POINTER));
  await step(run, "pointer-renamed");
  await syncDirectory(paths.root);
  await save(run, { ...run.record, pointer: next, pending: null });
}

/**
 * Resolve what the record says was in progress. Staging that holds only
 * this publisher's own writes is removed; anything else is left where it is
 * and counted. A pointer change is read back: the new bytes roll forward,
 * the old ones roll back, anything else stops publication.
 */
async function recover(run: Run): Promise<void> {
  const { paths, source, options } = run;
  const pending = run.record.pending;
  if (pending === null) return;
  const leftovers = [...run.record.leftovers];
  if (pending.op === "stage") {
    const directory = join(paths.builds, pending.staging);
    if (await lstatOrUndefined(directory) !== undefined) {
      const names = await onlyOwnWrites(directory, pending.files, source.build === pending.build ? source.files : undefined);
      if (names === undefined) {
        leftovers.push({ name: pending.staging, bytes: bytesOf(pending.files) });
      } else {
        await confirm(options.authority);
        for (const name of names) await unlink(join(directory, name));
        await rmdir(directory);
        await syncDirectory(paths.builds);
      }
    }
    let builds = run.record.builds;
    const target = join(paths.builds, pending.build);
    // Renamed into place before the record said so: exactly the intended bytes, so this publisher's own.
    if (builds[pending.build] === undefined && await lstatOrUndefined(target) !== undefined && await holdsExactly(target, pending.files)) {
      builds = { ...builds, [pending.build]: { files: pending.files, bytes: bytesOf(pending.files) } };
    }
    await save(run, { ...run.record, builds, leftovers, pending: null });
    return;
  }
  const tempPath = join(paths.root, pending.temp);
  if (await lstatOrUndefined(tempPath) !== undefined) {
    let ours = false;
    try {
      const { data, info } = await readBounded(tempPath, pending.size);
      const intended = source.build === pending.build ? source.pointer : undefined;
      ours = Number(info.uid) === ownUid && info.nlink === 1n
        && ((data.byteLength === pending.size && sha256(data) === pending.sha256) || intended?.subarray(0, data.byteLength).equals(data) === true);
    } catch {
      ours = false;
    }
    if (ours) {
      await confirm(options.authority);
      await unlink(tempPath);
      await syncDirectory(paths.root);
    } else {
      leftovers.push({ name: pending.temp, bytes: pending.size });
    }
  }
  const current = await readPointer(paths.root);
  const intended: Pointer = { build: pending.build, sha256: pending.sha256, size: pending.size };
  const pointer = samePointer(current, intended) ? intended : samePointer(current, pending.previous) ? pending.previous : refuse("pointer_modified");
  await save(run, { ...run.record, pointer, leftovers, pending: null });
}
