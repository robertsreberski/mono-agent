import { constants as fsConstants, type BigIntStats } from "node:fs";
import { lstat, open, readdir, readlink, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { ownedPrivately, sameSourceStats, sha256 } from "./inspection-io.js";
import { PACKAGE_NAME, safeSegment } from "./layout.js";

/**
 * The "mono-agent for Chrome" build of the running managed runtime, exactly
 * as the runtime's own pinned closure manifest records it (the managed
 * console hands these bytes to the stable folder publisher).
 *
 * The managed runtime is the graph `materializeExactExecutionClosure` wrote:
 * the app at `node_modules/@mono-agent/app`, every other package in its own
 * `node_modules/.mono-agent-store/<id>-<name>-<version>/package` slot, and
 * relative links between them, all recorded by `package-lock.json` and the
 * closure manifest. The web package used is the one that graph gives the
 * app, and nothing else:
 *
 * - the app's `package.json` declares `@mono-agent/web` as a direct, required
 *   dependency, and the lock records the app depending on it at one version;
 * - the app's own `node_modules/@mono-agent/web` is a link the manifest
 *   records, unchanged on disk, whose relative target stays inside the root
 *   and names exactly the store slot of that name and version, which the
 *   lock records as `@mono-agent/web` at that version;
 * - Node's resolution from the running app (`webEntry`, canonical) lands in
 *   that very slot, and the slot's `package.json` says so too.
 *
 * Every path walked is a directory the manifest records as real; every file
 * read (lock, package metadata, entry module, extension files) must match
 * its manifest hash, and the bytes returned are the very bytes hashed: the
 * caller never reads this path again. Reads never follow a link and are
 * bounded. A name, a path suffix or a file's own hash is never identity.
 */

const CLOSURE_MANIFEST = ".mono-agent-closure.json";
const CLOSURE_SCHEMA = "mono-agent.execution-closure.v1";
const PACKAGE_LOCK = "package-lock.json";
const WEB_PACKAGE = "@mono-agent/web";
const APP_RELATIVE = `node_modules/${PACKAGE_NAME}`;
const STORE = ".mono-agent-store";
const EXTENSION_DIRECTORY = ["extension", "dist"] as const;
const MAX_MANIFEST_BYTES = 64 * 1024 * 1024;
const MAX_LOCK_BYTES = 16 * 1024 * 1024;
const MAX_PACKAGE_JSON_BYTES = 1024 * 1024;
const MAX_ENTRY_MODULE_BYTES = 16 * 1024 * 1024;
/** The bounds of an extension build itself (`@mono-agent/web` browser-extension-build). */
const MAX_EXTENSION_FILES = 64;
const MAX_EXTENSION_BYTES = 16 * 1024 * 1024;
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const SHA256 = /^[0-9a-f]{64}$/u;
const SLOT_ID = /^[0-9]{4,}$/u;

export type ClosureExtensionRefusal =
  /** The install root is not a canonical, real, owner-private directory. */
  | "unsafe_root"
  /** The closure manifest is missing, unsafe, or not the one the marker pins. */
  | "manifest_mismatch"
  /** The resolved `@mono-agent/web` is not the app's own recorded dependency in this closure. */
  | "web_package_mismatch"
  /** The extension build on disk is not exactly what the closure manifest records. */
  | "extension_mismatch";

export class ClosureExtensionError extends Error {
  constructor(readonly reason: ClosureExtensionRefusal) {
    super(`The managed runtime's Chrome extension build could not be verified (${reason}).`);
    this.name = "ClosureExtensionError";
  }
}

export interface ClosureExtensionFilesInput {
  /** Canonical install root of the verified managed runtime. */
  readonly installRoot: string;
  /** SHA-256 of the closure manifest, as the verified runtime marker pins it. */
  readonly closureManifestSha256: string;
  /** Canonical path of the `@mono-agent/web` entry module the running app resolves. */
  readonly webEntry: string;
}

type ManifestEntry =
  | { readonly type: "directory" }
  | { readonly type: "file"; readonly sha256: string }
  | { readonly type: "symlink"; readonly target: string };

const fail = (reason: ClosureExtensionRefusal): never => { throw new ClosureExtensionError(reason); };

/** The verified extension files of the running managed runtime, by name. */
export async function closureExtensionFiles(input: ClosureExtensionFilesInput): Promise<ReadonlyMap<string, Buffer>> {
  try {
    return await verifiedFiles(input);
  } catch (error) {
    if (error instanceof ClosureExtensionError) throw error;
    throw new ClosureExtensionError("web_package_mismatch");
  }
}

async function verifiedFiles(input: ClosureExtensionFilesInput): Promise<ReadonlyMap<string, Buffer>> {
  const { installRoot } = input;
  if (!await canonical(installRoot)) fail("unsafe_root");
  const root = await lstat(installRoot, { bigint: true });
  if (!root.isDirectory() || root.isSymbolicLink() || !ownedPrivately(root)) fail("unsafe_root");
  if (!SHA256.test(input.closureManifestSha256)) fail("manifest_mismatch");

  const manifestBytes = await readStable(join(installRoot, CLOSURE_MANIFEST), MAX_MANIFEST_BYTES).catch(() => fail("manifest_mismatch"));
  if (sha256(manifestBytes) !== input.closureManifestSha256) fail("manifest_mismatch");
  const manifest = parseManifest(manifestBytes);
  const at = (relativePath: string): string => join(installRoot, ...relativePath.split("/"));
  /** Every directory from the root down to `relativePath` is a real directory of the closure, never a link. */
  const realDirectories = (relativePath: string): void => {
    const parts = relativePath.split("/");
    for (let index = 1; index <= parts.length; index += 1) {
      if (manifest.get(parts.slice(0, index).join("/"))?.type !== "directory") fail("web_package_mismatch");
    }
  };
  /** A file the manifest records, read and checked against its recorded hash. */
  const recordedFile = async (relativePath: string, limit: number, reason: ClosureExtensionRefusal): Promise<Buffer> => {
    const entry = manifest.get(relativePath);
    if (entry?.type !== "file") return fail(reason);
    const bytes = await readStable(at(relativePath), limit).catch(() => fail(reason));
    return sha256(bytes) === entry.sha256 ? bytes : fail(reason);
  };

  // The closure's own record of its packages: the app depends on web at one version.
  const lock = objectOf(parseJson(await recordedFile(PACKAGE_LOCK, MAX_LOCK_BYTES, "web_package_mismatch")));
  const packages = objectOf(lock.packages);
  if (lock.lockfileVersion !== 3) fail("web_package_mismatch");
  const appLock = objectOf(packages[APP_RELATIVE]);
  const locked = objectOf(appLock.dependencies)[WEB_PACKAGE];
  const version = typeof locked === "string" ? locked : fail("web_package_mismatch");
  if (appLock.name !== PACKAGE_NAME) fail("web_package_mismatch");
  realDirectories(APP_RELATIVE);
  const app = objectOf(parseJson(await recordedFile(`${APP_RELATIVE}/package.json`, MAX_PACKAGE_JSON_BYTES, "web_package_mismatch")));
  // A direct, required dependency: never an optional or peer one.
  if (app.name !== PACKAGE_NAME || app.version !== appLock.version || typeof objectOf(app.dependencies ?? {})[WEB_PACKAGE] !== "string") {
    fail("web_package_mismatch");
  }

  // The app's own link to it: recorded, unchanged on disk, relative and inside the root.
  const linkRelative = `${APP_RELATIVE}/node_modules/${WEB_PACKAGE}`;
  realDirectories(dirname(linkRelative));
  const link = manifest.get(linkRelative);
  if (link?.type !== "symlink" || isAbsolute(link.target)) fail("web_package_mismatch");
  const target = (link as { readonly target: string }).target;
  const linkPath = at(linkRelative);
  const onDisk = await lstat(linkPath, { bigint: true });
  if (!onDisk.isSymbolicLink() || await readlink(linkPath) !== target) fail("web_package_mismatch");
  const slotRelative = inside(installRoot, resolve(dirname(linkPath), target)) ?? fail("web_package_mismatch");

  // Exactly the store slot the materializer gives this name and version, recorded as that package.
  const slot = slotRelative.split("/");
  const id = /^([0-9]+)-(.+)$/u.exec(slot[2] ?? "");
  if (slot.length !== 4 || slot[0] !== "node_modules" || slot[1] !== STORE || slot[3] !== "package" || id === null
    || !SLOT_ID.test(id[1]!) || id[2] !== `${safeSegment(WEB_PACKAGE)}-${safeSegment(version)}`) fail("web_package_mismatch");
  const slotLock = objectOf(packages[slotRelative]);
  if (slotLock.name !== WEB_PACKAGE || slotLock.version !== version) fail("web_package_mismatch");
  realDirectories(slotRelative);
  const slotRoot = at(slotRelative);
  if (await realpath(linkPath) !== slotRoot) fail("web_package_mismatch");
  const web = objectOf(parseJson(await recordedFile(`${slotRelative}/package.json`, MAX_PACKAGE_JSON_BYTES, "web_package_mismatch")));
  if (web.name !== WEB_PACKAGE || web.version !== version) fail("web_package_mismatch");

  // Node's resolution from the running app lands in that very slot, on a recorded file.
  const { webEntry } = input;
  if (!await canonical(webEntry)) fail("web_package_mismatch");
  const entryRelative = inside(slotRoot, webEntry) ?? fail("web_package_mismatch");
  await recordedFile(`${slotRelative}/${entryRelative}`, MAX_ENTRY_MODULE_BYTES, "web_package_mismatch");

  // Exactly the files the manifest records under extension/dist, each with its recorded bytes.
  const extensionRelative = [slotRelative, ...EXTENSION_DIRECTORY].join("/");
  realDirectories(extensionRelative);
  const expected = new Map<string, string>();
  const prefix = `${extensionRelative}/`;
  for (const [path, entry] of manifest) {
    if (!path.startsWith(prefix)) continue;
    const name = path.slice(prefix.length);
    if (entry.type !== "file" || !FILE_NAME.test(name)) fail("extension_mismatch");
    expected.set(name, (entry as { readonly sha256: string }).sha256);
  }
  if (expected.size === 0 || expected.size > MAX_EXTENSION_FILES) fail("extension_mismatch");
  const directory = at(extensionRelative);
  const before = await lstat(directory, { bigint: true });
  if (!before.isDirectory() || before.isSymbolicLink()) fail("extension_mismatch");
  const names = (await readdir(directory)).sort();
  const wanted = [...expected.keys()].sort();
  if (names.length !== wanted.length || names.some((name, index) => name !== wanted[index])) fail("extension_mismatch");
  const files = new Map<string, Buffer>();
  let total = 0;
  for (const name of wanted) {
    const bytes = await readStable(join(directory, name), MAX_EXTENSION_BYTES - total).catch(() => fail("extension_mismatch"));
    if (sha256(bytes) !== expected.get(name)) fail("extension_mismatch");
    total += bytes.byteLength;
    files.set(name, bytes);
  }
  const after = await lstat(directory, { bigint: true });
  if (!sameSourceStats(before, after)) fail("extension_mismatch");
  // The link still names the slot read: nothing was retargeted meanwhile.
  if (await readlink(linkPath) !== target) fail("web_package_mismatch");
  return files;
}

/** An absolute path that is its own canonical form. */
async function canonical(path: string): Promise<boolean> {
  if (typeof path !== "string" || !isAbsolute(path) || resolve(path) !== path) return false;
  try {
    return await realpath(path) === path;
  } catch {
    return false;
  }
}

/** `path` relative to `root` in manifest form, when strictly inside it. */
function inside(root: string, path: string): string | undefined {
  const relativePath = relative(root, path);
  if (relativePath === "" || relativePath === ".." || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) return undefined;
  return relativePath.split(sep).join("/");
}

function parseJson(bytes: Buffer): unknown {
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    return fail("web_package_mismatch");
  }
}

function objectOf(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : fail("web_package_mismatch");
}

function parseManifest(bytes: Buffer): ReadonlyMap<string, ManifestEntry> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    return fail("manifest_mismatch");
  }
  const manifest = parsed as { readonly schema?: unknown; readonly entries?: unknown };
  if (typeof parsed !== "object" || parsed === null || manifest.schema !== CLOSURE_SCHEMA || !Array.isArray(manifest.entries)) fail("manifest_mismatch");
  const entries = new Map<string, ManifestEntry>();
  for (const item of manifest.entries as unknown[]) {
    const entry = item as { readonly path?: unknown; readonly type?: unknown; readonly sha256?: unknown; readonly target?: unknown };
    if (typeof item !== "object" || item === null || typeof entry.path !== "string" || entries.has(entry.path)) fail("manifest_mismatch");
    const path = entry.path as string;
    if (entry.type === "directory") entries.set(path, { type: "directory" });
    else if (entry.type === "symlink" && typeof entry.target === "string") entries.set(path, { type: "symlink", target: entry.target });
    else if (entry.type === "file" && typeof entry.sha256 === "string" && SHA256.test(entry.sha256)) entries.set(path, { type: "file", sha256: entry.sha256 });
    else fail("manifest_mismatch");
  }
  return entries;
}

/**
 * A whole regular file with a single link, read without following a link and
 * refusing more than `limit` bytes or a file that changed while it was read.
 */
async function readStable(path: string, limit: number): Promise<Buffer> {
  const handle = await open(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  try {
    const before: BigIntStats = await handle.stat({ bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.size > BigInt(limit)) throw new Error("not a bounded regular file");
    const size = Number(before.size);
    const data = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const { bytesRead } = await handle.read(data, offset, size - offset, offset);
      if (bytesRead === 0) throw new Error("file shrank while read");
      offset += bytesRead;
    }
    if ((await handle.read(Buffer.alloc(1), 0, 1, size)).bytesRead !== 0) throw new Error("file grew while read");
    const [after, atPath] = await Promise.all([handle.stat({ bigint: true }), lstat(path, { bigint: true })]);
    if (!sameSourceStats(before, after) || !sameSourceStats(after, atPath)) throw new Error("file changed while read");
    return data;
  } finally {
    await handle.close();
  }
}
