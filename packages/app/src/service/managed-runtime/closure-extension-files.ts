import { constants as fsConstants, type BigIntStats } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { ownedPrivately, sameSourceStats, sha256 } from "./inspection-io.js";

/**
 * The "mono-agent for Chrome" build of the running managed runtime, exactly
 * as the runtime's own pinned closure manifest records it (dormant: nothing
 * calls it yet; the managed console will hand these bytes to the stable
 * folder publisher).
 *
 * The `@mono-agent/web` package is the one the running app resolves (its
 * canonical entry module, passed in), and it must lie inside the verified
 * install root along a path the closure manifest records as real
 * directories. Every file of its `extension/dist` must be a manifest `file`
 * entry with the same SHA-256, the directory must hold exactly those files,
 * and the bytes returned are the very bytes hashed: the caller never reads
 * this path again. Reads never follow a link and are bounded.
 */

const CLOSURE_MANIFEST = ".mono-agent-closure.json";
const CLOSURE_SCHEMA = "mono-agent.execution-closure.v1";
const WEB_PACKAGE = "@mono-agent/web";
const EXTENSION_DIRECTORY = ["extension", "dist"] as const;
const MAX_MANIFEST_BYTES = 64 * 1024 * 1024;
const MAX_PACKAGE_JSON_BYTES = 1024 * 1024;
const MAX_ENTRY_MODULE_BYTES = 16 * 1024 * 1024;
/** The bounds of an extension build itself (`@mono-agent/web` browser-extension-build). */
const MAX_EXTENSION_FILES = 64;
const MAX_EXTENSION_BYTES = 16 * 1024 * 1024;
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const SHA256 = /^[0-9a-f]{64}$/u;

export type ClosureExtensionRefusal =
  /** The install root is not a canonical, real, owner-private directory. */
  | "unsafe_root"
  /** The closure manifest is missing, unsafe, or not the one the marker pins. */
  | "manifest_mismatch"
  /** The resolved `@mono-agent/web` is not a package of this closure along recorded real directories. */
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
  | { readonly type: "symlink" };

const fail = (reason: ClosureExtensionRefusal): never => { throw new ClosureExtensionError(reason); };

/** The verified extension files of the running managed runtime, by name. */
export async function closureExtensionFiles(input: ClosureExtensionFilesInput): Promise<ReadonlyMap<string, Buffer>> {
  try {
    return await verifiedFiles(input);
  } catch (error) {
    if (error instanceof ClosureExtensionError) throw error;
    throw new ClosureExtensionError("extension_mismatch");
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

  // The web package the running app resolves: .../node_modules/@mono-agent/web/dist/index.js inside the root.
  const { webEntry } = input;
  if (!await canonical(webEntry)) fail("web_package_mismatch");
  const entryRelative = inside(installRoot, webEntry);
  const segments = entryRelative?.split("/") ?? [];
  if (segments.length < 5 || segments.at(-1) !== "index.js" || segments.at(-2) !== "dist"
    || segments.at(-3) !== "web" || segments.at(-4) !== "@mono-agent" || segments.at(-5) !== "node_modules") fail("web_package_mismatch");
  const webRelative = segments.slice(0, -2).join("/");
  const webRoot = dirname(dirname(webEntry));
  // Every directory from the root down to extension/dist is a real directory of the closure (never a link).
  const extensionRelative = [webRelative, ...EXTENSION_DIRECTORY].join("/");
  const parts = extensionRelative.split("/");
  for (let index = 1; index <= parts.length; index += 1) {
    if (manifest.get(parts.slice(0, index).join("/"))?.type !== "directory") fail("web_package_mismatch");
  }
  for (const [relativePath, limit] of [[`${webRelative}/package.json`, MAX_PACKAGE_JSON_BYTES], [`${webRelative}/dist/index.js`, MAX_ENTRY_MODULE_BYTES]] as const) {
    const recorded = manifest.get(relativePath);
    const bytes = await readStable(join(installRoot, ...relativePath.split("/")), limit).catch(() => fail("web_package_mismatch"));
    if (recorded?.type !== "file" || sha256(bytes) !== recorded.sha256) fail("web_package_mismatch");
    if (relativePath.endsWith("package.json") && packageName(bytes) !== WEB_PACKAGE) fail("web_package_mismatch");
  }

  // Exactly the files the manifest records under extension/dist, each with its recorded bytes.
  const expected = new Map<string, string>();
  const prefix = `${extensionRelative}/`;
  for (const [path, entry] of manifest) {
    if (!path.startsWith(prefix)) continue;
    const name = path.slice(prefix.length);
    if (entry.type !== "file" || !FILE_NAME.test(name)) fail("extension_mismatch");
    expected.set(name, (entry as { readonly sha256: string }).sha256);
  }
  if (expected.size === 0 || expected.size > MAX_EXTENSION_FILES) fail("extension_mismatch");
  const directory = join(webRoot, ...EXTENSION_DIRECTORY);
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
    const entry = item as { readonly path?: unknown; readonly type?: unknown; readonly sha256?: unknown };
    if (typeof item !== "object" || item === null || typeof entry.path !== "string" || entries.has(entry.path)) fail("manifest_mismatch");
    const path = entry.path as string;
    if (entry.type === "directory" || entry.type === "symlink") entries.set(path, { type: entry.type });
    else if (entry.type === "file" && typeof entry.sha256 === "string" && SHA256.test(entry.sha256)) entries.set(path, { type: "file", sha256: entry.sha256 });
    else fail("manifest_mismatch");
  }
  return entries;
}

function packageName(bytes: Buffer): unknown {
  try {
    return (JSON.parse(bytes.toString("utf8")) as { readonly name?: unknown }).name;
  } catch {
    return undefined;
  }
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
