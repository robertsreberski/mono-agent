import { createHash } from "node:crypto";

/**
 * Deterministic identity of one built "mono-agent for Chrome" folder (the flat
 * `extension/dist` this package ships). The fingerprint describes bytes, never
 * a principal: it says which build a folder holds or a worker was compiled
 * from, and grants nothing.
 *
 * Canonical form: a flat set of regular files with portable names, sorted by
 * name. The fingerprint is SHA-256 over a domain tag, then `name`, byte length
 * and SHA-256 of each file, one line each, over the *placeholder form*: the
 * build writes {@link EXTENSION_BUILD_PLACEHOLDER} where the fingerprint goes,
 * hashes, then stamps the fingerprint into exactly the sites `build.json`
 * declares. Verification reverses that: every file must contain the claimed
 * fingerprint exactly as often as declared and the placeholder never, and the
 * un-stamped form must hash to the claim. No circularity, no timestamps, every
 * byte of every file (scripts, pages, styles, icons, manifest) counted.
 */

export const EXTENSION_BUILD_ALGORITHM = "mono-agent-chrome-extension-build-v1";
/** Exactly 64 ASCII characters, the length of the fingerprint it stands for. */
export const EXTENSION_BUILD_PLACEHOLDER = "mono-agent-chrome-extension-build-placeholder-v1-000000000000000";
/** Per-build record inside the build folder (not a pointer to any other folder). */
export const EXTENSION_BUILD_FILE = "build.json";
const EXTENSION_BUILD_PATTERN = /^[0-9a-f]{64}$/u;
/** Portable flat names; a leading `_` is reserved by Chrome, a leading `.` is hidden. */
const EXTENSION_FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
/** The same bounds the console applies to the build it serves (`browser-extension-package.ts`). */
const MAX_EXTENSION_FILES = 64;
const MAX_EXTENSION_BYTES = 16 * 1024 * 1024;

if (EXTENSION_BUILD_PLACEHOLDER.length !== 64) throw new Error("The build placeholder must be 64 characters.");

export interface ExtensionBuildFile {
  readonly name: string;
  readonly data: Uint8Array;
}

/** Stamp sites: how often each file carries the fingerprint. `build.json` always carries it once. */
export type ExtensionBuildStamps = Readonly<Record<string, number>>;

export type ExtensionBuildRefusal =
  | "invalid_file_set"
  | "missing_build_record"
  | "invalid_build_record"
  | "stamp_mismatch"
  | "fingerprint_mismatch";

export type ExtensionBuildVerification =
  | { readonly ok: true; readonly build: string }
  | { readonly ok: false; readonly reason: ExtensionBuildRefusal };

export class ExtensionBuildError extends Error {
  constructor(readonly reason: ExtensionBuildRefusal, message: string) {
    super(message);
    this.name = "ExtensionBuildError";
  }
}

const compareNames = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

/** A flat, bounded, uniquely named set that includes `manifest.json` and `build.json`, sorted by name. */
function canonicalFiles(files: readonly ExtensionBuildFile[]): ExtensionBuildFile[] {
  if (files.length === 0 || files.length > MAX_EXTENSION_FILES) {
    throw new ExtensionBuildError("invalid_file_set", `A build has 1 to ${String(MAX_EXTENSION_FILES)} files.`);
  }
  const names = new Set<string>();
  let total = 0;
  for (const file of files) {
    if (typeof file.name !== "string" || !EXTENSION_FILE_NAME.test(file.name) || names.has(file.name) || !(file.data instanceof Uint8Array)) {
      throw new ExtensionBuildError("invalid_file_set", "A build file has an invalid or repeated name.");
    }
    names.add(file.name);
    total += file.data.byteLength;
    if (total > MAX_EXTENSION_BYTES) throw new ExtensionBuildError("invalid_file_set", "The build is too large.");
  }
  if (!names.has("manifest.json")) throw new ExtensionBuildError("invalid_file_set", "The build has no manifest.json.");
  if (!names.has(EXTENSION_BUILD_FILE)) throw new ExtensionBuildError("missing_build_record", "The build has no build.json.");
  return [...files].sort((left, right) => compareNames(left.name, right.name));
}

const sha256 = (data: Uint8Array | string): string => createHash("sha256").update(data).digest("hex");

/** The fingerprint of a canonical file set in placeholder form. */
export function extensionBuildFingerprint(files: readonly ExtensionBuildFile[]): string {
  const hash = createHash("sha256").update(`${EXTENSION_BUILD_ALGORITHM}\n`);
  for (const file of canonicalFiles(files)) hash.update(`${file.name}\n${String(file.data.byteLength)}\n${sha256(file.data)}\n`);
  return hash.digest("hex");
}

/** The exact bytes of `build.json` for `build` (the placeholder before stamping). */
export function extensionBuildRecord(build: string, stamps: ExtensionBuildStamps): string {
  const sorted: Record<string, number> = {};
  for (const name of Object.keys(stamps).sort(compareNames)) sorted[name] = stamps[name]!;
  return `${JSON.stringify({ schema: 1, algorithm: EXTENSION_BUILD_ALGORITHM, build, stamps: sorted })}\n`;
}

/** Parse `build.json` strictly: only its own canonical serialization is accepted. */
function parseRecord(data: Uint8Array, names: ReadonlySet<string>): { readonly build: string; readonly stamps: ExtensionBuildStamps } {
  const text = Buffer.from(data).toString("utf8");
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new ExtensionBuildError("invalid_build_record", "build.json is not JSON.");
  }
  const record = typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  const stamps = typeof record?.stamps === "object" && record.stamps !== null && !Array.isArray(record.stamps) ? record.stamps as Record<string, unknown> : undefined;
  if (record === undefined || stamps === undefined || record.schema !== 1 || record.algorithm !== EXTENSION_BUILD_ALGORITHM || typeof record.build !== "string"
    || Object.keys(record).length !== 4 || stamps[EXTENSION_BUILD_FILE] !== 1
    || Object.entries(stamps).some(([name, count]) => !names.has(name) || !Number.isSafeInteger(count) || (count as number) < 1 || (count as number) > 16)) {
    throw new ExtensionBuildError("invalid_build_record", "build.json does not describe this build.");
  }
  const parsed = { build: record.build, stamps: stamps as ExtensionBuildStamps };
  if (extensionBuildRecord(parsed.build, parsed.stamps) !== text) {
    throw new ExtensionBuildError("invalid_build_record", "build.json is not in its canonical form.");
  }
  return parsed;
}

/** Non-overlapping occurrences of `needle` in `data`. */
function occurrences(data: Uint8Array, needle: string): number {
  const haystack = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const pattern = Buffer.from(needle, "ascii");
  let count = 0;
  for (let index = haystack.indexOf(pattern); index !== -1; index = haystack.indexOf(pattern, index + pattern.length)) count += 1;
  return count;
}

function replaceAll(data: Uint8Array, from: string, to: string): Uint8Array {
  return Buffer.from(Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("latin1").split(from).join(to), "latin1");
}

/**
 * Stamp a placeholder-form build: `build.json` must already declare its stamp
 * sites, each file must carry the placeholder exactly that often, and no file
 * may already contain the resulting fingerprint. Returns the stamped files.
 */
export function stampExtensionBuild(files: readonly ExtensionBuildFile[]): { readonly build: string; readonly files: ExtensionBuildFile[] } {
  const canonical = canonicalFiles(files);
  const names = new Set(canonical.map((file) => file.name));
  const record = parseRecord(canonical.find((file) => file.name === EXTENSION_BUILD_FILE)!.data, names);
  if (record.build !== EXTENSION_BUILD_PLACEHOLDER) throw new ExtensionBuildError("invalid_build_record", "build.json is already stamped.");
  for (const file of canonical) {
    if (occurrences(file.data, EXTENSION_BUILD_PLACEHOLDER) !== (record.stamps[file.name] ?? 0)) {
      throw new ExtensionBuildError("stamp_mismatch", `${file.name} does not carry the placeholder exactly where build.json says.`);
    }
  }
  const build = extensionBuildFingerprint(canonical);
  if (canonical.some((file) => occurrences(file.data, build) !== 0)) {
    throw new ExtensionBuildError("stamp_mismatch", "A file already contains the fingerprint.");
  }
  return {
    build,
    files: canonical.map((file) => (record.stamps[file.name] === undefined ? file : { name: file.name, data: replaceAll(file.data, EXTENSION_BUILD_PLACEHOLDER, build) })),
  };
}

/** Verify a stamped build folder's files; the fingerprint only when every byte and stamp site checks out. */
export function verifyExtensionBuild(files: readonly ExtensionBuildFile[]): ExtensionBuildVerification {
  try {
    const canonical = canonicalFiles(files);
    const names = new Set(canonical.map((file) => file.name));
    const record = parseRecord(canonical.find((file) => file.name === EXTENSION_BUILD_FILE)!.data, names);
    if (!EXTENSION_BUILD_PATTERN.test(record.build)) return { ok: false, reason: "invalid_build_record" };
    for (const file of canonical) {
      if (occurrences(file.data, record.build) !== (record.stamps[file.name] ?? 0) || occurrences(file.data, EXTENSION_BUILD_PLACEHOLDER) !== 0) {
        return { ok: false, reason: "stamp_mismatch" };
      }
    }
    const unstamped = canonical.map((file) => (record.stamps[file.name] === undefined ? file : { name: file.name, data: replaceAll(file.data, record.build, EXTENSION_BUILD_PLACEHOLDER) }));
    return extensionBuildFingerprint(unstamped) === record.build ? { ok: true, build: record.build } : { ok: false, reason: "fingerprint_mismatch" };
  } catch (error) {
    return { ok: false, reason: error instanceof ExtensionBuildError ? error.reason : "invalid_file_set" };
  }
}
