import { readdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateRawSync } from "node:zlib";

import { CHROME_EXTENSION_ID, chromeExtensionIdFromManifestKey } from "./browser-extension.js";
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
  readonly files: ReadonlyArray<{ readonly name: string; readonly data: Buffer }>;
}

/** The built extension when it exists and carries the pinned id's key, else `undefined`. */
async function readBuild(directory: string): Promise<ExtensionBuild | undefined> {
  let manifest: { key?: unknown; version?: unknown };
  try {
    manifest = JSON.parse(await readFile(join(directory, "manifest.json"), "utf8")) as typeof manifest;
  } catch {
    return undefined;
  }
  if (typeof manifest.key !== "string" || typeof manifest.version !== "string"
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
  return { version: manifest.version, files };
}

export async function describeExtensionPackage(directory: string): Promise<WebBrowserExtensionPackage> {
  const build = await readBuild(directory);
  return build === undefined
    ? { id: CHROME_EXTENSION_ID, available: false, version: null, directory: null }
    : { id: CHROME_EXTENSION_ID, available: true, version: build.version, directory };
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
