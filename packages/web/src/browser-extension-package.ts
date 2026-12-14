import { readdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateRawSync } from "node:zlib";

import { CHROME_EXTENSION_ID, chromeExtensionIdFromManifestKey } from "./browser-extension.js";
import { verifyExtensionBuild } from "./browser-extension-build.js";
import { BROWSER_EXTENSION_DEFAULT_CONSOLE_URL, BROWSER_EXTENSION_FEATURES } from "./browser-relay/protocol.js";
import type { WebBrowserExtensionPackage } from "./contracts.js";

/**
 * The unpacked "mono-agent for Chrome" build this console serves from
 * Settings → Console → Chrome extension (D1): the package's own
 * `extension/dist`, checked to be the pinned extension id.
 */

/** Folder name inside the download, so "Load unpacked" points at one obvious directory. */
export const EXTENSION_ARCHIVE_ROOT = "mono-agent-for-chrome";
const MAX_FILES = 64;
const MAX_BYTES = 16 * 1024 * 1024;

export function defaultExtensionDir(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "../extension/dist");
}

interface ExtensionBuild {
  readonly version: string;
  /** The verified fingerprint of exactly these files, or `null` when they do not verify. */
  readonly build: string | null;
  readonly permissions: readonly string[];
  readonly hostPermissions: readonly string[];
  readonly files: ReadonlyArray<{ readonly name: string; readonly data: Buffer }>;
}

/** What the build itself says about the extension, independent of who asks. */
export interface ExtensionPackageBuild {
  readonly id: string;
  readonly available: boolean;
  readonly version: string | null;
  readonly directory: string | null;
  readonly permissions: readonly string[];
  readonly hostPermissions: readonly string[];
  /** The verified build fingerprint; `null` without a build or when it does not verify. */
  readonly build: string | null;
}

const stringList = (value: unknown): string[] | undefined =>
  Array.isArray(value) && value.length <= 64 && value.every((item) => typeof item === "string" && item.length > 0 && item.length <= 256) ? [...value as string[]] : undefined;

/** The built extension when it exists and carries the pinned id's key, else `undefined`. */
async function readBuild(directory: string): Promise<ExtensionBuild | undefined> {
  let manifest: { key?: unknown; version?: unknown; permissions?: unknown; host_permissions?: unknown };
  try {
    manifest = JSON.parse(await readFile(join(directory, "manifest.json"), "utf8")) as typeof manifest;
  } catch {
    return undefined;
  }
  const permissions = stringList(manifest.permissions ?? []);
  const hostPermissions = stringList(manifest.host_permissions ?? []);
  if (typeof manifest.key !== "string" || typeof manifest.version !== "string" || permissions === undefined || hostPermissions === undefined
    || chromeExtensionIdFromManifestKey(manifest.key) !== CHROME_EXTENSION_ID) return undefined;
  const entries = (await readdir(directory, { withFileTypes: true })).filter((entry) => entry.isFile()).map((entry) => entry.name).sort();
  if (entries.length > MAX_FILES) return undefined;
  const files: Array<{ name: string; data: Buffer }> = [];
  let total = 0;
  for (const name of entries) {
    const data = await readFile(join(directory, name));
    total += data.length;
    if (total > MAX_BYTES) return undefined;
    files.push({ name, data });
  }
  const verified = verifyExtensionBuild(files);
  return { version: manifest.version, build: verified.ok ? verified.build : null, permissions, hostPermissions, files };
}

/** The build in `directory`: its version and the permissions its manifest asks for. */
export async function describeExtensionPackage(directory: string): Promise<ExtensionPackageBuild> {
  const build = await readBuild(directory);
  return build === undefined
    ? { id: CHROME_EXTENSION_ID, available: false, version: null, directory: null, permissions: [], hostPermissions: [], build: null }
    : { id: CHROME_EXTENSION_ID, available: true, version: build.version, directory, permissions: build.permissions, hostPermissions: build.hostPermissions, build: build.build };
}

/**
 * What Settings shows one viewer. Chrome connects only from the console's
 * own computer, so set-up (the folder, the address, the OS's folder
 * shortcut) is offered only to a viewer on that computer; another device
 * gets the build's version, permissions and the console's loopback address
 * (where to open set-up), never a local path.
 */
export function extensionPackageForViewer(build: ExtensionPackageBuild, viewer: {
  readonly local: boolean;
  /** The console's own listening address and port, as the server bound them. */
  readonly bound: { readonly address: string; readonly port: number } | undefined;
  readonly platform: NodeJS.Platform;
}): WebBrowserExtensionPackage {
  const hostPlatform = viewer.platform === "darwin" ? "mac" : viewer.platform === "win32" ? "win" : viewer.platform === "linux" ? "linux" : null;
  return {
    ...build,
    directory: viewer.local ? build.directory : null,
    local: viewer.local,
    // Not a path: another device needs it to say where set-up opens on the console's computer.
    consoleUrl: loopbackConsoleUrl(viewer.bound),
    defaultConsoleUrl: BROWSER_EXTENSION_DEFAULT_CONSOLE_URL,
    hostPlatform: viewer.local ? hostPlatform : null,
    features: build.available ? [...BROWSER_EXTENSION_FEATURES] : [],
  };
}

/**
 * The address Chrome on this computer reaches the console at: the default
 * `localhost` name the extension already uses, with the console's port, when
 * the console listens on every interface or on a loopback one. A console
 * bound only to another interface cannot be reached that way (`null`).
 */
export function loopbackConsoleUrl(bound: { readonly address: string; readonly port: number } | undefined): string | null {
  if (bound === undefined) return null;
  const reachable = ["0.0.0.0", "::", "127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(bound.address) || bound.address.startsWith("127.");
  return reachable ? `http://localhost:${String(bound.port)}` : null;
}

/** The build as a zip with one top-level folder, or `undefined` when there is no valid build. */
export async function extensionPackageZip(directory: string): Promise<{ readonly version: string; readonly zip: Buffer } | undefined> {
  const build = await readBuild(directory);
  if (build === undefined) return undefined;
  return { version: build.version, zip: zipArchive(build.files.map((file) => ({ name: `${EXTENSION_ARCHIVE_ROOT}/${file.name}`, data: file.data }))) };
}

// 1980-01-01 00:00 in MS-DOS format: the same bytes for the same build, every time.
const DOS_TIME = 0;
const DOS_DATE = (0 << 9) | (1 << 5) | 1;
const UTF8_NAMES = 0x0800;

/** A minimal deterministic ZIP (deflate when it helps, else stored). */
export function zipArchive(files: ReadonlyArray<{ readonly name: string; readonly data: Buffer }>): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.name, "utf8");
    const deflated = deflateRawSync(file.data, { level: 9 });
    const stored = deflated.length >= file.data.length;
    const body = stored ? file.data : deflated;
    const checksum = crc32(file.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(UTF8_NAMES, 6);
    local.writeUInt16LE(stored ? 0 : 8, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(file.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, body);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(UTF8_NAMES, 8);
    entry.writeUInt16LE(stored ? 0 : 8, 10);
    entry.writeUInt16LE(DOS_TIME, 12);
    entry.writeUInt16LE(DOS_DATE, 14);
    entry.writeUInt32LE(checksum, 16);
    entry.writeUInt32LE(body.length, 20);
    entry.writeUInt32LE(file.data.length, 24);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, name);
    offset += local.length + name.length + body.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}
