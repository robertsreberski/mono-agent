import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";

import { settingsPathTrust, type PinnedExecutable } from "../../setup/settings-path-trust.js";
import { isExactVersion, PACKAGE_NAME, safeSegment } from "./layout.js";

/**
 * The agent-browser platform packages `@mono-agent/app` pins as exact optional
 * dependencies, and the placements where an installation can hold the app's
 * own copy. Shared by the request-time locator, which attests a copy before
 * every use, and by managed staging, which copies only the app's own copy into
 * a runtime. Nothing here trusts, verifies or runs a copy's bytes.
 *
 * Exactly two placements exist, in Node's resolution order: the app's own
 * `node_modules`, and the `node_modules` directory that directly contains the
 * app. No other ancestor, `NODE_PATH`, home or global folder is ever a
 * placement. A present own entry decides alone; nothing beside it is tried.
 */

/** The agent-browser CLI version Mono Agent pins for its own copy. */
export const BUNDLED_AGENT_BROWSER_VERSION = "0.45.0";

type BundledAgentBrowserTarget = "darwin-arm64" | "darwin-x64" | "linux-x64-gnu" | "linux-arm64-gnu";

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

/** The pin for one of the four platform package names, whatever the host. */
export function agentBrowserPinForPackage(packageName: string): BundledAgentBrowserPin | undefined {
  return BUNDLED_AGENT_BROWSER_PINS.find((pin) => pin.packageName === packageName);
}

const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_LOCKFILE_BYTES = 16 * 1024 * 1024;
const NPM_HIDDEN_LOCKFILE = ".package-lock.json";
const MANAGED_STORE = ".mono-agent-store";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const field = (value: unknown, key: string): unknown => isRecord(value) ? value[key] : undefined;
const inTree = (path: string, root: string) => path === root || path.startsWith(`${root}${sep}`);

/** The two placements of `packageName` for the canonical app directory `appRoot`. */
function agentBrowserPlacements(appRoot: string, packageName: string) {
  const segments = packageName.split("/");
  const parentModules = dirname(dirname(appRoot));
  const beside = basename(appRoot) === "app" && basename(dirname(appRoot)) === "@mono-agent"
    && basename(parentModules) === "node_modules" ? join(parentModules, ...segments) : undefined;
  return { nested: join(appRoot, "node_modules", ...segments), parentModules, beside };
}

/**
 * Whether the placement `<base>/<segments...>` has an entry, walking one
 * component at a time from a directory known to exist. A missing component is
 * absence. A present intermediate component must be a real directory: a file,
 * any link (even a dangling one) or an unreadable entry blocks the placement,
 * which is never absence. The final component may be anything.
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

/**
 * `<store>` when `canonical` is `<project>/node_modules/.pnpm/<slot>/node_modules/<package>`
 * and the slot is the package's: exactly `<package>@<version>` when a version
 * is given, else any of its versions.
 */
function pnpmSlotStore(canonical: string, packageName: string, version?: string): string | undefined {
  let cursor = canonical;
  for (const segment of [...packageName.split("/")].reverse()) {
    if (basename(cursor) !== segment) return undefined;
    cursor = dirname(cursor);
  }
  if (basename(cursor) !== "node_modules") return undefined;
  const slot = basename(dirname(cursor)), store = dirname(dirname(cursor));
  const prefix = `${packageName.replace("/", "+")}@`;
  const ownSlot = version === undefined ? slot.startsWith(prefix) && slot.length > prefix.length : slot === `${prefix}${version}`;
  return ownSlot && basename(store) === ".pnpm" && basename(dirname(store)) === "node_modules" ? store : undefined;
}

/** A pnpm store that belongs to the project containing the app, which is not itself inside a store. */
function pnpmStoreOfAppProject(appRoot: string, store: string): boolean {
  return inTree(appRoot, dirname(dirname(store))) && !inTree(appRoot, dirname(store));
}

/** pnpm names a package's own slot `<name>@<version>`, plus a peer suffix when it has peers. */
function isAppSlot(slot: string, appVersion: string): boolean {
  const base = `${PACKAGE_NAME.replace("/", "+")}@${appVersion}`;
  return slot === base || slot.startsWith(`${base}(`) || slot.startsWith(`${base}_`);
}

/** The `.pnpm` store when `parentModules` is the `node_modules` of the app's own pnpm slot. */
function pnpmAppSlotStore(parentModules: string, appVersion: string): string | undefined {
  const appSlot = dirname(parentModules), store = dirname(appSlot);
  return basename(store) === ".pnpm" && basename(dirname(store)) === "node_modules"
    && isAppSlot(basename(appSlot), appVersion) ? store : undefined;
}

/**
 * The managed runtime store slot (`<4 digits>-<package>-<version>`) when
 * `canonical` is `<parentModules>/.mono-agent-store/<slot>/package` for this
 * package: exactly the given version, else any.
 */
function managedStoreSlot(canonical: string, parentModules: string, packageName: string, version?: string): string | undefined {
  if (dirname(dirname(canonical)) !== join(parentModules, MANAGED_STORE) || basename(canonical) !== "package") return undefined;
  const slot = basename(dirname(canonical));
  const named = `-${safeSegment(packageName)}-`;
  const rest = slot.slice(4);
  const ownSlot = version === undefined
    ? rest.startsWith(named) && rest.length > named.length
    : rest === `${named}${safeSegment(version)}`;
  return /^\d{4}$/u.test(slot.slice(0, 4)) && ownSlot ? slot : undefined;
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
function npmLockResolvesBeside(
  lock: unknown,
  pin: BundledAgentBrowserPin,
  appVersion: string,
): boolean {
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

/** The package or project owning a `node_modules` declares the app as a dependency. */
function ownerDeclaresApp(owner: unknown, excludeSibling?: string): boolean {
  return DEPENDENCY_SECTIONS.slice(0, 2).some((section) => typeof field(field(owner, section), PACKAGE_NAME) === "string")
    && (excludeSibling === undefined || DEPENDENCY_SECTIONS.every((section) => field(field(owner, section), excludeSibling) === undefined));
}

export type BundledAgentBrowserLayout = "npm" | "managed" | "pnpm";

/** Why a present copy was refused. Never an invitation to look elsewhere. */
export type BundledAgentBrowserRefusal =
  | "app" | "declaration" | "entry" | "layout" | "boundary" | "metadata" | "executable" | "changed";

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
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const version = (stat: BigIntStats) => [stat.dev, stat.ino, stat.uid, stat.gid, stat.mode, stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");

function json(bytes: Buffer): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(bytes.toString("utf8"));
    return isRecord(parsed) ? parsed : undefined;
  } catch { return undefined; }
}
const sameList = (value: unknown, expected: readonly string[]) =>
  Array.isArray(value) && value.length === expected.length && value.every((entry, index) => entry === expected[index]);

type Trust = ReturnType<typeof settingsPathTrust>;
interface TrustedFile { readonly bytes: Buffer; readonly evidence: string; readonly hardlinked: boolean }

/**
 * Read one regular file directly inside an attested directory, through a
 * no-follow handle: one link (except pnpm source manifests during copying),
 * owned by this account or root, not group- or world-writable, bounded,
 * and still the same file and directory chain after
 * reading. Root-owned package files are accepted like root-owned executables.
 */
async function readTrustedFile(trust: Trust, uid: number | undefined, directory: string, name: string, maxBytes: number, pnpmSource = false): Promise<TrustedFile> {
  const folder = await trust.attest(directory, "directory");
  const path = join(folder.canonical, name);
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile() || (!pnpmSource && info.nlink !== 1n) || (info.mode & 0o6022n) !== 0n || uid === undefined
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
    return { bytes, hardlinked: info.nlink !== 1n, evidence: JSON.stringify([folder.evidence, name, version(info), sha256(bytes)]) };
  } finally { await handle.close(); }
}

/** An optional evidence file: undefined only when it does not exist. */
async function readOptionalEvidence(trust: Trust, uid: number | undefined, directory: string, name: string, maxBytes: number) {
  try { return await readTrustedFile(trust, uid, directory, name, maxBytes); } catch (error) {
    if (isMissing(error)) return undefined;
    throw error instanceof Refused ? error : new Refused("boundary");
  }
}

/** Placement alone never grants launch authority. Only the request-time caller
 * checks pinned executable bytes, then rechecks the placement before use. */
export async function inspectAgentBrowserPlacement(
  appPath: string,
  pin: BundledAgentBrowserPin,
  purpose: "stage" | "launch",
  trust = settingsPathTrust(),
  uid = process.getuid?.(),
  signal?: AbortSignal,
) {
  const staging = purpose === "stage";
  const step = () => signal?.throwIfAborted();
  const segments = pin.packageName.split("/");
  try {
    step();
    // The executing app and its exact production declaration for this target.
    // Every supported target is declared by the published app, so a missing
    // declaration is refused like a different one: never absence.
    const app = await trust.attest(appPath, "directory").catch(() => refuse("app"));
    const { nested, parentModules, beside } = agentBrowserPlacements(app.canonical, pin.packageName);
    const appManifest = await readTrustedFile(trust, uid, app.canonical, "package.json", MAX_MANIFEST_BYTES, staging)
      .catch(() => refuse("app"));
    const appPackage = json(appManifest.bytes);
    const appVersion = field(appPackage, "version");
    if (field(appPackage, "name") !== PACKAGE_NAME || typeof appVersion !== "string" || appVersion === "") return refuse("app");
    if (field(field(appPackage, "optionalDependencies"), pin.packageName) !== pin.version) return refuse("declaration");

    // Exactly two placements, in Node's order: inside the app, then beside it.
    step();
    const nestedSegments = ["node_modules", ...segments];
    const nestedPresent = () => placementPresent(app.canonical, nestedSegments);
    let entry: string;
    if (await nestedPresent()) entry = nested;
    else if (beside !== undefined && await placementPresent(parentModules, segments)) entry = beside;
    else return { kind: "absent" } as const;

    // Prove the installation boundary before attesting anything inside it.
    step();
    const slotStore = entry === beside ? pnpmAppSlotStore(parentModules, appVersion) : undefined;
    const pnpmApp = slotStore !== undefined;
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
        // Do not import an independently declared sibling into the runtime.
        if (owner !== undefined && ownerDeclaresApp(json(owner.bytes), staging ? pin.packageName : undefined)) {
          boundary = owner.evidence;
        }
      }
      // Not provably this app's copy: report it, never use it.
      if (boundary === undefined) return { kind: "unsupported", reason: "layout" } as const;
    }

    const packageDir = await trust.attest(entry, "directory").catch(() => refuse("entry"));
    const canonical = packageDir.canonical;
    // A different version in its own slot must remain a refusal after copying,
    // not become a missing optional. Never rebrand a wrong slot as the pin.
    const slotVersion = staging ? undefined : pin.version;
    let layout: BundledAgentBrowserLayout;
    let managedVersion: unknown;
    if (entry === nested && canonical === nested) layout = "npm";
    else if (entry === beside && !pnpmApp) {
      if (canonical !== beside) return refuse("layout");
      layout = "npm";
    } else if (pnpmApp) {
      if (pnpmSlotStore(canonical, pin.packageName, slotVersion) !== slotStore) return refuse("layout");
      layout = "pnpm";
    } else {
      // A link from the app's own node_modules: only into its managed store or
      // the pnpm store of the project that contains the app.
      const slot = beside === undefined ? undefined : managedStoreSlot(canonical, parentModules, pin.packageName, slotVersion);
      const pnpmStore = pnpmSlotStore(canonical, pin.packageName, slotVersion);
      if (slot !== undefined) {
        const lock = await readTrustedFile(trust, uid, dirname(parentModules), MANAGED_LOCKFILE, MAX_LOCKFILE_BYTES)
          .catch((error: unknown) => refuse(error instanceof Refused ? error.reason : "boundary"));
        const parsed = json(lock.bytes);
        const packages = field(parsed, "packages");
        const recordedApp = field(packages, `node_modules/${PACKAGE_NAME}`);
        const recordedCli = field(packages, `node_modules/.mono-agent-store/${slot}/package`);
        managedVersion = field(recordedCli, "version");
        if (field(parsed, "name") !== MANAGED_LOCK_NAME || field(recordedApp, "name") !== PACKAGE_NAME
          || field(recordedApp, "version") !== appVersion || field(field(recordedApp, "dependencies"), pin.packageName) !== managedVersion
          || field(recordedCli, "name") !== pin.packageName || typeof managedVersion !== "string"
          || (!staging && managedVersion !== pin.version) || managedStoreSlot(canonical, parentModules, pin.packageName, managedVersion) !== slot) return refuse("boundary");
        boundary = lock.evidence;
        layout = "managed";
      } else if (pnpmStore !== undefined && pnpmStoreOfAppProject(app.canonical, pnpmStore)) {
        layout = "pnpm";
      } else return refuse("layout");
    }

    if (appManifest.hardlinked && layout !== "pnpm") return refuse("app");
    step();
    const metadata = await readTrustedFile(trust, uid, canonical, "package.json", MAX_MANIFEST_BYTES, staging && layout === "pnpm")
      .catch((error: unknown) => refuse(error instanceof Refused && error.reason === "changed" ? "changed" : "metadata"));
    const cliPackage = json(metadata.bytes);
    const installedVersion = field(cliPackage, "version");
    if (field(cliPackage, "name") !== pin.packageName || typeof installedVersion !== "string") return refuse("metadata");
    if (staging) {
      // These official optional packages are leaves. Never import another
      // package graph through a lookalike or follow one of its dependencies.
      if (!isExactVersion(installedVersion) || ["dependencies", "optionalDependencies", "peerDependencies"].some((section) => {
        const dependencies = field(cliPackage, section);
        return dependencies !== undefined && (!isRecord(dependencies) || Object.keys(dependencies).length > 0);
      })) return refuse("metadata");
      if ((layout === "managed" && installedVersion !== managedVersion)
        || (layout === "pnpm" && pnpmSlotStore(canonical, pin.packageName, installedVersion) === undefined
          && pnpmSlotStore(canonical, pin.packageName, pin.version) === undefined)) return refuse("layout");
      const bin = join(canonical, "bin");
      if ((await trust.attest(bin, "directory")).canonical !== bin) return refuse("entry");
      const file = await lstat(join(bin, "agent-browser"));
      if (!file.isFile() || (file.mode & 0o6022) !== 0 || (file.uid !== uid && file.uid !== 0)
        || (layout !== "pnpm" && file.nlink !== 1)) return refuse("entry");
    } else if (installedVersion !== pin.version
      || !sameList(field(cliPackage, "os"), [pin.platform]) || !sameList(field(cliPackage, "cpu"), [pin.arch])
      || (pin.libc === undefined ? field(cliPackage, "libc") !== undefined : !sameList(field(cliPackage, "libc"), [pin.libc]))) {
      return refuse("metadata");
    }

    const unchanged = async () => {
      const [appAgain, packageAgain, nestedAgain] = await Promise.all([
        trust.attest(appPath, "directory"), trust.attest(entry, "directory"), entry === nested ? true : nestedPresent(),
      ]);
      return appAgain.evidence === app.evidence && packageAgain.evidence === packageDir.evidence && packageAgain.canonical === canonical
        && (entry === nested || !nestedAgain);
    };
    const evidence = [app.evidence, appManifest.evidence, boundary ?? null, packageDir.evidence, metadata.evidence];
    return { kind: "placed", entry, canonical, layout, evidence, unchanged } as const;
  } catch (error) {
    if (signal?.aborted) throw error;
    return { kind: "invalid", reason: error instanceof Refused ? error.reason : "entry" } as const;
  }
}
