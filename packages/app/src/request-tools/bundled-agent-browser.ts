import { createHash } from "node:crypto";
import { closeSync, constants, openSync, readSync, type BigIntStats } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { PACKAGE_NAME, safeSegment } from "../service/managed-runtime/layout.js";
import { settingsPathTrust, type PinnedExecutable, type SettingsPathIdentity } from "../setup/settings-path-trust.js";

/**
 * The agent-browser CLI copy that Mono Agent's own package installs, located
 * and attested without running it.
 *
 * Only the executing `@mono-agent/app` package is consulted, and only when its
 * manifest declares the exact pinned optional dependency for this host. Then
 * exactly two placements are considered, in Node's resolution order: the app's
 * own `node_modules`, and the `node_modules` directory that directly contains
 * the app. Their path components are real directories; a missing one is
 * absence, anything else in the way is a refusal. No other ancestor,
 * `NODE_PATH`, home or global folder, working directory or `PATH` is ever
 * read. Each accepted layout must also prove its installation boundary:
 *
 * - npm, nested: a real package directory inside the app.
 * - npm, beside the app: a real package directory. When that `node_modules`
 *   has npm's hidden lockfile, it alone decides and must resolve the app's
 *   optional dependency to exactly this copy. Otherwise the package or
 *   project owning that `node_modules` must declare `@mono-agent/app`.
 * - managed runtime: the app's relative link into its own `.mono-agent-store`,
 *   recorded by the runtime's private `package-lock.json`.
 * - pnpm: a link to the exact `.pnpm` slot of the pinned version, either from a
 *   workspace package inside the store's project or from the app's own slot.
 *
 * The package manifest must name the pinned package, version and target, and
 * its `bin/agent-browser` must be a single-link executable with the pinned
 * size and SHA-256. Hard-linked stores (pnpm on most Linux file systems) are
 * refused, never excepted.
 */

/** The agent-browser CLI version Mono Agent pins for its own copy. */
export const BUNDLED_AGENT_BROWSER_VERSION = "0.45.0";

export type BundledAgentBrowserTarget = "darwin-arm64" | "darwin-x64" | "linux-x64-gnu" | "linux-arm64-gnu";

export interface BundledAgentBrowserPin extends PinnedExecutable {
  readonly target: BundledAgentBrowserTarget;
  readonly platform: "darwin" | "linux";
  readonly arch: "arm64" | "x64";
  /** Linux targets are glibc builds; npm declares them `libc: ["glibc"]`. */
  readonly libc?: "glibc";
  readonly packageName: string;
  readonly version: string;
}

/**
 * `bin/agent-browser` of each official platform package, re-derived from the
 * integrity-verified registry tarballs. Any other host has no copy.
 */
export const BUNDLED_AGENT_BROWSER_PINS: readonly BundledAgentBrowserPin[] = Object.freeze([
  { target: "darwin-arm64", platform: "darwin", arch: "arm64", packageName: "@agent-browser/cli-darwin-arm64",
    version: BUNDLED_AGENT_BROWSER_VERSION, size: 20_087_232, sha256: "bdd665cddefcc61488e0ffe383d7aee33d47b7a6b5b36dc75ae10d1e827826f7" },
  { target: "darwin-x64", platform: "darwin", arch: "x64", packageName: "@agent-browser/cli-darwin-x64",
    version: BUNDLED_AGENT_BROWSER_VERSION, size: 22_157_960, sha256: "4696167af4c90394c1cd1da78d461f39bd074d3e0d686ac57cf67b29e28b2171" },
  { target: "linux-x64-gnu", platform: "linux", arch: "x64", libc: "glibc", packageName: "@agent-browser/cli-linux-x64-gnu",
    version: BUNDLED_AGENT_BROWSER_VERSION, size: 23_180_784, sha256: "5eff2baaabb337ec728e4571ccfb228ad1fb6babce529fcaf7a6062fcdec6087" },
  { target: "linux-arm64-gnu", platform: "linux", arch: "arm64", libc: "glibc", packageName: "@agent-browser/cli-linux-arm64-gnu",
    version: BUNDLED_AGENT_BROWSER_VERSION, size: 20_192_928, sha256: "dcdab91ae7ce8ee3bd6a189e3e5ce41b8f713e4b07c25cb18506b984960cd224" },
] satisfies BundledAgentBrowserPin[]);

export type HostLibc = "glibc" | "other";

export interface BundledAgentBrowserHost {
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  /** Consulted only on Linux: the C library of the running Node. */
  readonly libc?: () => HostLibc;
}

/** Reads `length` bytes at `offset` (fewer at end of file). */
export type ElfReader = (offset: number, length: number) => Buffer;

const ELF_HEADER_BYTES = 64;
const ELF64_PHENTSIZE = 56;
const MAX_ELF_PROGRAM_HEADERS = 64;
const MAX_ELF_TABLE_OFFSET = 1024 * 1024;
const MAX_ELF_INTERP_BYTES = 256;
const PT_INTERP = 3;
const GLIBC_LOADER = /^ld-linux-(?:x86-64|aarch64)\.so\.[0-9]+$/u;

/**
 * glibc only when this little-endian 64-bit ELF executable names exactly one
 * glibc program interpreter (`ld-linux-x86-64.so.*` or `ld-linux-aarch64.so.*`).
 * A musl, static, malformed or unreadable executable is "other". Reads at most
 * the header, 64 program headers and a 256-byte interpreter path.
 */
export function libcFromElf(read: ElfReader): HostLibc {
  try {
    const header = read(0, ELF_HEADER_BYTES);
    if (header.length < ELF_HEADER_BYTES || header.readUInt32BE(0) !== 0x7f454c46 || header[4] !== 2 || header[5] !== 1) return "other";
    const tableOffset = header.readBigUInt64LE(32);
    const entrySize = header.readUInt16LE(54);
    const entries = header.readUInt16LE(56);
    if (entrySize !== ELF64_PHENTSIZE || entries === 0 || entries > MAX_ELF_PROGRAM_HEADERS || tableOffset > BigInt(MAX_ELF_TABLE_OFFSET)) return "other";
    const table = read(Number(tableOffset), entries * entrySize);
    if (table.length !== entries * entrySize) return "other";
    const interpreters = Array.from({ length: entries }, (_, index) => table.subarray(index * entrySize, (index + 1) * entrySize))
      .filter((entry) => entry.readUInt32LE(0) === PT_INTERP);
    if (interpreters.length !== 1) return "other";
    const [interpreter] = interpreters as [Buffer];
    const offset = interpreter.readBigUInt64LE(8);
    const size = interpreter.readBigUInt64LE(32);
    if (size < 2n || size > BigInt(MAX_ELF_INTERP_BYTES) || offset > BigInt(MAX_ELF_TABLE_OFFSET)) return "other";
    const path = read(Number(offset), Number(size));
    if (path.length !== Number(size) || path.at(-1) !== 0 || path.subarray(0, -1).includes(0)) return "other";
    const text = path.subarray(0, -1).toString("latin1");
    return text.startsWith("/") && GLIBC_LOADER.test(basename(text)) ? "glibc" : "other";
  } catch { return "other"; }
}

let runningLibc: HostLibc | undefined;
/** The running Node's own program interpreter: no process report and no global setting is touched. */
function runningLinuxLibc(): HostLibc {
  if (runningLibc !== undefined) return runningLibc;
  let fd: number | undefined;
  try {
    fd = openSync(process.execPath, constants.O_RDONLY);
    const descriptor = fd;
    runningLibc = libcFromElf((offset, length) => {
      const bytes = Buffer.alloc(length);
      return bytes.subarray(0, readSync(descriptor, bytes, 0, length, offset));
    });
  } catch {
    runningLibc = "other";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  return runningLibc;
}

const runningHost = (): BundledAgentBrowserHost => ({ platform: process.platform, arch: process.arch });

/** This host's pin, or undefined: other platforms, architectures and non-glibc Linux (even a forced install). */
export function bundledAgentBrowserPin(
  host: BundledAgentBrowserHost = runningHost(),
  pins: readonly BundledAgentBrowserPin[] = BUNDLED_AGENT_BROWSER_PINS,
): BundledAgentBrowserPin | undefined {
  const pin = pins.find((entry) => entry.platform === host.platform && entry.arch === host.arch);
  if (pin === undefined || (pin.platform === "linux") !== (pin.libc === "glibc")) return undefined;
  if (pin.libc === "glibc" && (host.libc ?? runningLinuxLibc)() !== "glibc") return undefined;
  return pin;
}

export type BundledAgentBrowserLayout = "npm" | "managed" | "pnpm";

/** Why a present copy was refused. Never an invitation to look elsewhere. */
export type BundledAgentBrowserRefusal =
  | "app" | "declaration" | "entry" | "layout" | "boundary" | "metadata" | "executable" | "changed";

export type BundledAgentBrowser =
  | {
    readonly kind: "valid";
    /** Canonical executable path; spawn this exact path. */
    readonly path: string;
    /** Compare with a fresh location before every launch. */
    readonly evidence: string;
    readonly layout: BundledAgentBrowserLayout;
    readonly pin: BundledAgentBrowserPin;
  }
  /** No pin for this host, or a copy beside the app that is not provably its own. */
  | { readonly kind: "unsupported"; readonly reason: "platform" | "layout" }
  /** The executing app does not declare the pinned dependency: nothing else is read. */
  | { readonly kind: "undeclared" }
  /** Declared but not installed (for example an omitted optional dependency). */
  | { readonly kind: "absent" }
  | { readonly kind: "invalid"; readonly reason: BundledAgentBrowserRefusal };

/**
 * The one rule every consumer applies to a located copy. `valid`: use exactly
 * this executable. `missing`: not declared, not installed, or no copy for this
 * platform. `refused`: a present copy that failed verification or is not
 * provably this app's own; fail closed, never look elsewhere.
 */
export function bundledAgentBrowserOutcome(result: BundledAgentBrowser): "valid" | "missing" | "refused" {
  if (result.kind === "valid") return "valid";
  return result.kind === "invalid" || (result.kind === "unsupported" && result.reason === "layout") ? "refused" : "missing";
}

export interface BundledAgentBrowserOptions {
  /** The executing `@mono-agent/app` package directory. Defaults to this module's package. */
  readonly appRoot?: string;
  readonly host?: BundledAgentBrowserHost;
  readonly pins?: readonly BundledAgentBrowserPin[];
  /** Path-trust seams, as for `settingsPathTrust` (fixtures only). */
  readonly account?: SettingsPathIdentity;
  readonly stat?: typeof lstat;
  readonly signal?: AbortSignal;
}

const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_LOCKFILE_BYTES = 16 * 1024 * 1024;
const NPM_HIDDEN_LOCKFILE = ".package-lock.json";
const MANAGED_LOCKFILE = "package-lock.json";
const MANAGED_LOCK_NAME = "mono-agent-managed-runtime";

class Refused extends Error {
  constructor(readonly reason: BundledAgentBrowserRefusal) { super(reason); }
}
/** A file that exists but is not a safe, bounded, single-link regular file. */
class UnsafeFile extends Error {}
const refuse = (reason: BundledAgentBrowserRefusal): never => { throw new Refused(reason); };
/** Only a missing name is absence; ENOTDIR or EACCES means something else is in the way. */
const isMissing = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
const inTree = (path: string, root: string) => path === root || path.startsWith(`${root}${sep}`);
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const version = (stat: BigIntStats) => [stat.dev, stat.ino, stat.uid, stat.gid, stat.mode, stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function json(bytes: Buffer): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(bytes.toString("utf8"));
    return isRecord(parsed) ? parsed : undefined;
  } catch { return undefined; }
}
const field = (value: unknown, key: string): unknown => isRecord(value) ? value[key] : undefined;
const sameList = (value: unknown, expected: readonly string[]) =>
  Array.isArray(value) && value.length === expected.length && value.every((entry, index) => entry === expected[index]);

/** The package directory of this module: `dist/request-tools/..` and `src/request-tools/..` alike. */
export function defaultBundledAgentBrowserAppRoot(): string {
  return fileURLToPath(new URL("../../", import.meta.url));
}

type Trust = ReturnType<typeof settingsPathTrust>;
interface TrustedFile { readonly bytes: Buffer; readonly evidence: string }

/**
 * Read one regular file directly inside an attested directory, through a
 * no-follow handle: one link, owned by this account or root, not group- or
 * world-writable, bounded, and still the same file and directory chain after
 * reading. Root-owned package files are accepted like root-owned executables.
 */
async function readTrustedFile(trust: Trust, uid: number | undefined, directory: string, name: string, maxBytes: number): Promise<TrustedFile> {
  const folder = await trust.attest(directory, "directory");
  const path = join(folder.canonical, name);
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile() || info.nlink !== 1n || (info.mode & 0o6022n) !== 0n || uid === undefined
      || (info.uid !== BigInt(uid) && info.uid !== 0n) || info.size > BigInt(maxBytes)) throw new UnsafeFile();
    const size = Number(info.size);
    const bytes = Buffer.alloc(size);
    for (let count = 0; count < size;) {
      const { bytesRead } = await handle.read(bytes, count, size - count, count);
      if (bytesRead === 0) return refuse("changed");
      count += bytesRead;
    }
    const [after, named, again] = await Promise.all([handle.stat({ bigint: true }), lstat(path, { bigint: true }), trust.attest(directory, "directory")]);
    if (version(after) !== version(info) || version(named) !== version(info)
      || again.canonical !== folder.canonical || again.evidence !== folder.evidence) return refuse("changed");
    return { bytes, evidence: JSON.stringify([folder.evidence, name, version(info), sha256(bytes)]) };
  } finally { await handle.close(); }
}

/**
 * True only when the app's own manifest, a bounded single-link regular file
 * read without following a link, plainly lacks the target's declaration. That
 * can only deny, so it needs no path trust: a dev checkout or untrusted
 * location without the declaration stays "undeclared", never "invalid".
 * Anything else, including a linked or unreadable manifest, goes on to the
 * attested read, which refuses it.
 */
async function plainlyUndeclared(appPath: string, pin: BundledAgentBrowserPin): Promise<boolean> {
  try {
    const handle = await open(join(appPath, "package.json"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.nlink !== 1 || info.size > MAX_MANIFEST_BYTES) return false;
      const bytes = Buffer.alloc(info.size);
      for (let count = 0; count < bytes.length;) {
        const { bytesRead } = await handle.read(bytes, count, bytes.length - count, count);
        if (bytesRead === 0) return false;
        count += bytesRead;
      }
      const manifest = json(bytes);
      return field(manifest, "name") === PACKAGE_NAME && typeof field(manifest, "version") === "string"
        && field(field(manifest, "optionalDependencies"), pin.packageName) === undefined;
    } finally { await handle.close(); }
  } catch { return false; }
}

/** An optional evidence file: undefined only when it does not exist. */
async function readOptionalEvidence(trust: Trust, uid: number | undefined, directory: string, name: string, maxBytes: number) {
  try { return await readTrustedFile(trust, uid, directory, name, maxBytes); } catch (error) {
    if (isMissing(error)) return undefined;
    throw error instanceof Refused ? error : new Refused("boundary");
  }
}

/**
 * Whether the placement `<base>/<segments...>` has an entry, walking one
 * component at a time from a directory known to exist. A missing component is
 * absence. A present intermediate component must be a real directory: a file,
 * any link (even a dangling one) or an unreadable entry blocks the lookup and
 * is never absence. The final component may be anything; it is attested next,
 * so the package's own link (managed store, pnpm slot) is allowed there.
 */
async function placementPresent(base: string, segments: readonly string[]): Promise<boolean> {
  let path = base;
  for (const [index, segment] of segments.entries()) {
    path = join(path, segment);
    let entry;
    try { entry = await lstat(path); } catch (error) {
      if (isMissing(error)) return false;
      return refuse("entry");
    }
    if (index === segments.length - 1) return true;
    if (!entry.isDirectory()) return refuse("entry");
  }
  return refuse("entry");
}

/** `<store>` when `canonical` is `<project>/node_modules/.pnpm/<exact slot>/node_modules/<package>`. */
function pnpmStoreOf(canonical: string, pin: BundledAgentBrowserPin): string | undefined {
  const tail = join(`${pin.packageName.replace("/", "+")}@${pin.version}`, "node_modules", ...pin.packageName.split("/"));
  if (!canonical.endsWith(`${sep}${tail}`)) return undefined;
  const store = canonical.slice(0, -(tail.length + 1));
  return basename(store) === ".pnpm" && basename(dirname(store)) === "node_modules" ? store : undefined;
}

const DEPENDENCY_SECTIONS = ["dependencies", "optionalDependencies", "devDependencies", "peerDependencies"] as const;

/**
 * npm's hidden lockfile (keys relative to the directory owning this
 * `node_modules`) resolves the app's optional dependency to the copy beside it:
 * the app is installed here at its version (not a link) and declares the exact
 * pin; no record places another copy where Node would find it first (inside
 * the app or its scope); the copy beside it is the pinned version, not a link,
 * and present only through optional edges; and the root itself does not
 * depend on it (a separately installed sibling is not the app's).
 */
function npmLockResolvesBeside(lock: Record<string, unknown> | undefined, pin: BundledAgentBrowserPin, appVersion: string): boolean {
  const packages = field(lock, "packages");
  if (!isRecord(packages) || typeof field(lock, "lockfileVersion") !== "number") return false;
  const app = field(packages, `node_modules/${PACKAGE_NAME}`);
  const copy = field(packages, `node_modules/${pin.packageName}`);
  const shadows = [`node_modules/${PACKAGE_NAME}/node_modules/${pin.packageName}`, `node_modules/${dirname(PACKAGE_NAME)}/node_modules/${pin.packageName}`];
  return isRecord(app) && field(app, "link") !== true && field(app, "version") === appVersion
    && field(field(app, "optionalDependencies"), pin.packageName) === pin.version
    && shadows.every((key) => !Object.hasOwn(packages, key))
    && isRecord(copy) && field(copy, "link") !== true && field(copy, "version") === pin.version && field(copy, "optional") === true
    && DEPENDENCY_SECTIONS.every((section) => field(field(packages[""], section), pin.packageName) === undefined);
}

/** pnpm names a package's own slot `<name>@<version>`, plus a peer suffix when it has peers. */
function isAppSlot(slot: string, appVersion: string): boolean {
  const base = `${PACKAGE_NAME.replace("/", "+")}@${appVersion}`;
  return slot === base || slot.startsWith(`${base}(`) || slot.startsWith(`${base}_`);
}

/**
 * Locate and attest this host's pinned agent-browser copy installed with the
 * executing app. Never executes, writes, or consults anything outside the two
 * placements described above.
 */
export async function locateBundledAgentBrowser(options: BundledAgentBrowserOptions = {}): Promise<BundledAgentBrowser> {
  const pin = bundledAgentBrowserPin(options.host ?? runningHost(), options.pins);
  if (pin === undefined) return { kind: "unsupported", reason: "platform" };
  const trust = settingsPathTrust(options.account ?? {}, options.stat);
  const uid = options.account?.uid ?? process.getuid?.();
  const step = () => options.signal?.throwIfAborted();
  const segments = pin.packageName.split("/");
  try {
    step();
    // The executing app and its exact production declaration for this target.
    const appPath = options.appRoot ?? defaultBundledAgentBrowserAppRoot();
    if (await plainlyUndeclared(appPath, pin)) return { kind: "undeclared" };
    const app = await trust.attest(appPath, "directory").catch(() => refuse("app"));
    const appManifest = await readTrustedFile(trust, uid, app.canonical, "package.json", MAX_MANIFEST_BYTES).catch(() => refuse("app"));
    const appPackage = json(appManifest.bytes);
    const appVersion = field(appPackage, "version");
    if (field(appPackage, "name") !== PACKAGE_NAME || typeof appVersion !== "string" || appVersion === "") return refuse("app");
    const declared = field(field(appPackage, "optionalDependencies"), pin.packageName);
    if (declared === undefined) return { kind: "undeclared" };
    if (declared !== pin.version) return refuse("declaration");

    // Exactly two placements, in Node's order: inside the app, then beside it.
    step();
    const nestedSegments = ["node_modules", ...segments];
    const nested = join(app.canonical, ...nestedSegments);
    const parentModules = dirname(dirname(app.canonical));
    const beside = basename(app.canonical) === "app" && basename(dirname(app.canonical)) === "@mono-agent"
      && basename(parentModules) === "node_modules" ? join(parentModules, ...segments) : undefined;
    const nestedPresent = () => placementPresent(app.canonical, nestedSegments);
    let entry: string;
    if (await nestedPresent()) entry = nested;
    else if (beside !== undefined && await placementPresent(parentModules, segments)) entry = beside;
    else return { kind: "absent" };

    // Prove the installation boundary before attesting anything inside it.
    step();
    const appSlot = dirname(parentModules), slotStore = dirname(appSlot);
    const pnpmApp = entry === beside && basename(slotStore) === ".pnpm" && basename(dirname(slotStore)) === "node_modules"
      && isAppSlot(basename(appSlot), appVersion);
    let boundary: string | undefined;
    if (entry === beside && !pnpmApp) {
      // npm's hidden lockfile, when present, alone decides: it must resolve
      // the app's dependency to exactly this copy, reached only through the
      // app's optional edge. Without one, the directory's owner must declare
      // the app (the installer's global create-mono-agent writes no lockfile).
      const hidden = await readOptionalEvidence(trust, uid, parentModules, NPM_HIDDEN_LOCKFILE, MAX_LOCKFILE_BYTES);
      if (hidden !== undefined) {
        if (npmLockResolvesBeside(json(hidden.bytes), pin, appVersion)) boundary = hidden.evidence;
      } else {
        const owner = await readOptionalEvidence(trust, uid, dirname(parentModules), "package.json", MAX_MANIFEST_BYTES);
        const ownerPackage = owner === undefined ? undefined : json(owner.bytes);
        if (owner !== undefined && DEPENDENCY_SECTIONS.slice(0, 2).some((section) =>
          typeof field(field(ownerPackage, section), PACKAGE_NAME) === "string")) boundary = owner.evidence;
      }
      // Not provably this app's copy: report it, never use it.
      if (boundary === undefined) return { kind: "unsupported", reason: "layout" };
    }

    const packageDir = await trust.attest(entry, "directory").catch(() => refuse("entry"));
    const canonical = packageDir.canonical;
    let layout: BundledAgentBrowserLayout;
    if (entry === nested && canonical === nested) layout = "npm";
    else if (entry === beside && !pnpmApp) {
      if (canonical !== beside) return refuse("layout");
      layout = "npm";
    } else if (pnpmApp) {
      if (pnpmStoreOf(canonical, pin) !== slotStore) return refuse("layout");
      layout = "pnpm";
    } else {
      // A link from the app's own node_modules: only into its managed store or
      // the pnpm store of the project that contains the app.
      const store = join(parentModules, ".mono-agent-store");
      const managedSegment = `-${safeSegment(pin.packageName)}-${safeSegment(pin.version)}`;
      const slot = basename(dirname(canonical));
      const pnpmStore = pnpmStoreOf(canonical, pin);
      if (beside !== undefined && dirname(dirname(canonical)) === store && basename(canonical) === "package"
        && slot.endsWith(managedSegment) && /^\d{4}$/u.test(slot.slice(0, -managedSegment.length))) {
        const lock = await readTrustedFile(trust, uid, dirname(parentModules), MANAGED_LOCKFILE, MAX_LOCKFILE_BYTES)
          .catch((error: unknown) => refuse(error instanceof Refused ? error.reason : "boundary"));
        const parsed = json(lock.bytes);
        const packages = field(parsed, "packages");
        const recordedApp = field(packages, `node_modules/${PACKAGE_NAME}`);
        const recordedCli = field(packages, `node_modules/.mono-agent-store/${slot}/package`);
        if (field(parsed, "name") !== MANAGED_LOCK_NAME || field(recordedApp, "name") !== PACKAGE_NAME
          || field(recordedApp, "version") !== appVersion || field(field(recordedApp, "dependencies"), pin.packageName) !== pin.version
          || field(recordedCli, "name") !== pin.packageName || field(recordedCli, "version") !== pin.version) return refuse("boundary");
        boundary = lock.evidence;
        layout = "managed";
      } else if (pnpmStore !== undefined && inTree(app.canonical, dirname(dirname(pnpmStore)))
        && !inTree(app.canonical, dirname(pnpmStore))) {
        layout = "pnpm";
      } else return refuse("layout");
    }

    // The package must be exactly the pinned target.
    step();
    const metadata = await readTrustedFile(trust, uid, canonical, "package.json", MAX_MANIFEST_BYTES)
      .catch((error: unknown) => refuse(error instanceof Refused && error.reason === "changed" ? "changed" : "metadata"));
    const cliPackage = json(metadata.bytes);
    if (field(cliPackage, "name") !== pin.packageName || field(cliPackage, "version") !== pin.version
      || !sameList(field(cliPackage, "os"), [pin.platform]) || !sameList(field(cliPackage, "cpu"), [pin.arch])
      || (pin.libc === undefined ? field(cliPackage, "libc") !== undefined : !sameList(field(cliPackage, "libc"), [pin.libc]))) {
      return refuse("metadata");
    }

    step();
    const binary = await trust.attestPinnedExecutable(join(entry, "bin", "agent-browser"), pin).catch(() => refuse("executable"));
    if (binary.canonical !== join(canonical, "bin", "agent-browser")) return refuse("layout");

    // The same selection must still hold after reading: nothing appeared
    // earlier and no link or directory in the chain moved.
    const [appAgain, packageAgain, nestedAgain] = await Promise.all([
      trust.attest(appPath, "directory"), trust.attest(entry, "directory"), entry === nested ? true : nestedPresent(),
    ]).catch(() => refuse("changed"));
    if (appAgain.evidence !== app.evidence || packageAgain.evidence !== packageDir.evidence || packageAgain.canonical !== canonical
      || (entry !== nested && nestedAgain)) return refuse("changed");

    const evidence = JSON.stringify(["mono-agent.bundled-agent-browser.v1", pin.target, layout, entry,
      app.evidence, appManifest.evidence, boundary ?? null, packageDir.evidence, metadata.evidence, binary.evidence]);
    return { kind: "valid", path: binary.canonical, evidence, layout, pin };
  } catch (error) {
    if (options.signal?.aborted) throw error;
    return { kind: "invalid", reason: error instanceof Refused ? error.reason : "entry" };
  }
}
