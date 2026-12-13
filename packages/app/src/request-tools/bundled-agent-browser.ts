import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { PACKAGE_NAME, safeSegment } from "../service/managed-runtime/layout.js";
import { settingsPathTrust, type PinnedExecutable, type SettingsPathIdentity } from "../setup/settings-path-trust.js";

/**
 * The agent-browser CLI copy that Mono Agent's own package installs, located
 * and attested without running it. Dormant: nothing selects or launches it yet.
 *
 * Only the executing `@mono-agent/app` package is consulted, and only when its
 * manifest declares the exact pinned optional dependency for this host. Then
 * exactly two placements are considered, in Node's resolution order: the app's
 * own `node_modules`, and the `node_modules` directory that directly contains
 * the app. No other ancestor, `NODE_PATH`, home or global folder, working
 * directory or `PATH` is ever read. Each accepted layout must also prove its
 * installation boundary:
 *
 * - npm, nested: a real package directory inside the app.
 * - npm, beside the app: a real package directory whose `node_modules` belongs
 *   to a package or project declaring `@mono-agent/app`, or whose npm hidden
 *   lockfile records both packages at these versions.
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

/** glibc only when the process report names a glibc runtime, as npm's own libc check does. */
export function libcFromReport(report: unknown): HostLibc {
  const header = isRecord(report) && isRecord(report.header) ? report.header : undefined;
  return typeof header?.glibcVersionRuntime === "string" && header.glibcVersionRuntime !== "" ? "glibc" : "other";
}

let runningLibc: HostLibc | undefined;
function runningLinuxLibc(): HostLibc {
  if (runningLibc !== undefined) return runningLibc;
  const reporter = process.report as (NodeJS.ProcessReport & { excludeNetwork?: boolean }) | undefined;
  if (reporter === undefined) return runningLibc = "other";
  const previous = reporter.excludeNetwork;
  try {
    // A full report can resolve socket addresses; skip network details for
    // this one synchronous read and restore the setting immediately.
    if (typeof previous === "boolean") reporter.excludeNetwork = true;
    runningLibc = libcFromReport(reporter.getReport());
  } catch {
    runningLibc = "other";
  } finally {
    if (typeof previous === "boolean") reporter.excludeNetwork = previous;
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
const isMissing = (error: unknown) => {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
};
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

/** An optional evidence file: undefined only when it does not exist. */
async function readOptionalEvidence(trust: Trust, uid: number | undefined, directory: string, name: string, maxBytes: number) {
  try { return await readTrustedFile(trust, uid, directory, name, maxBytes); } catch (error) {
    if (isMissing(error)) return undefined;
    throw error instanceof Refused ? error : new Refused("boundary");
  }
}

async function present(path: string): Promise<boolean> {
  try { await lstat(path); return true; } catch (error) {
    // A blocked lookup is never absence.
    if (isMissing(error)) return false;
    return refuse("entry");
  }
}

/** `<store>` when `canonical` is `<project>/node_modules/.pnpm/<exact slot>/node_modules/<package>`. */
function pnpmStoreOf(canonical: string, pin: BundledAgentBrowserPin): string | undefined {
  const tail = join(`${pin.packageName.replace("/", "+")}@${pin.version}`, "node_modules", ...pin.packageName.split("/"));
  if (!canonical.endsWith(`${sep}${tail}`)) return undefined;
  const store = canonical.slice(0, -(tail.length + 1));
  return basename(store) === ".pnpm" && basename(dirname(store)) === "node_modules" ? store : undefined;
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
    const nested = join(app.canonical, "node_modules", ...segments);
    const parentModules = dirname(dirname(app.canonical));
    const beside = basename(app.canonical) === "app" && basename(dirname(app.canonical)) === "@mono-agent"
      && basename(parentModules) === "node_modules" ? join(parentModules, ...segments) : undefined;
    let entry: string;
    if (await present(nested)) entry = nested;
    else if (beside !== undefined && await present(beside)) entry = beside;
    else return { kind: "absent" };

    // Prove the installation boundary before attesting anything inside it.
    step();
    const appSlot = dirname(parentModules), slotStore = dirname(appSlot);
    const pnpmApp = entry === beside && basename(slotStore) === ".pnpm" && basename(dirname(slotStore)) === "node_modules"
      && isAppSlot(basename(appSlot), appVersion);
    let boundary: string | undefined;
    if (entry === beside && !pnpmApp) {
      const owner = await readOptionalEvidence(trust, uid, dirname(parentModules), "package.json", MAX_MANIFEST_BYTES);
      const ownerPackage = owner === undefined ? undefined : json(owner.bytes);
      const declaresApp = ["dependencies", "optionalDependencies"].some((section) =>
        typeof field(field(ownerPackage, section), PACKAGE_NAME) === "string");
      if (owner !== undefined && declaresApp) boundary = owner.evidence;
      else {
        const hidden = await readOptionalEvidence(trust, uid, parentModules, NPM_HIDDEN_LOCKFILE, MAX_LOCKFILE_BYTES);
        const packages = hidden === undefined ? undefined : field(json(hidden.bytes), "packages");
        const recordedApp = field(packages, `node_modules/${PACKAGE_NAME}`);
        if (hidden !== undefined && field(recordedApp, "version") === appVersion
          && field(field(recordedApp, "optionalDependencies"), pin.packageName) === pin.version
          && field(field(packages, `node_modules/${pin.packageName}`), "version") === pin.version) boundary = hidden.evidence;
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
      trust.attest(appPath, "directory"), trust.attest(entry, "directory"), entry === nested ? true : present(nested),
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

/** True only while a fresh location yields the same executable and evidence. */
export async function bundledAgentBrowserUnchanged(
  selected: Extract<BundledAgentBrowser, { kind: "valid" }>,
  options: BundledAgentBrowserOptions = {},
): Promise<boolean> {
  try {
    const current = await locateBundledAgentBrowser(options);
    return current.kind === "valid" && current.path === selected.path && current.evidence === selected.evidence;
  } catch { return false; }
}
