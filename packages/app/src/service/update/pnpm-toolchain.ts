import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { access, lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import process from "node:process";
import { gunzipSync } from "node:zlib";

import { activeFixtureAccountScope } from "../../host/fixture-account-home.js";
import { ensureOwnerPrivateLaunchdDirectory } from "../launchd/launchd-private-files.js";
import type { BoundedProcessResult } from "./bounded-process.js";
import { childErrorCodes } from "./diagnostic-scrub.js";
import { ensurePrivateUpdatesDirectory } from "./policy.js";
import type { UpdatePaths } from "./policy.js";
import { compareSemver, isExactSemver } from "./semver.js";

/**
 * The pnpm an update builds with. The TARGET commit's `packageManager` pins
 * the version (and normally a SHA-512 of the published tarball). A host pnpm
 * is used when it is compatible with the pin — the same major and not older —
 * and sits in one of three fixed places: next to the recorded real Node, in
 * /opt/homebrew/bin or in /usr/local/bin. Nothing else is searched (no PATH,
 * no login shell, no PNPM_HOME, volta or asdf). Otherwise the updater uses
 * its own private copy of exactly the pinned version under
 * `~/.mono-agent/updates/tools/`, installing it first when needed.
 *
 * Selection ({@link selectPnpm}) is read-only: the CLI and the console only
 * report "will install". Only the updater runner provisions
 * ({@link ensurePrivatePnpm}): `npm pack` through the npm next to the
 * recorded Node, with the owner's HOME and npm configuration, verified
 * against the target's pinned SHA-512 BEFORE anything is extracted, then
 * published atomically. Under the internal fixture account home nothing is
 * downloaded: only a fixture-local tarball, through the same verifier.
 */

/** The pnpm a commit pins: `packageManager: "pnpm@X.Y.Z[+sha512.<hex>]"`. */
export interface PnpmPin {
  readonly version: string;
  /** Lowercase hex SHA-512 of the published tarball, when the pin carries one. */
  readonly sha512?: string;
}

/** Structurally an ApplyRefusal (kept local so this module imports no planner). */
export interface PnpmRefusal {
  readonly code: "tool-unavailable" | "pnpm-version-mismatch";
  readonly message: string;
}

export type PnpmSelection =
  /** A compatible host pnpm at a fixed location. */
  | { readonly kind: "host"; readonly argv: readonly string[]; readonly version: string }
  /** The verified private copy of exactly the pin (no network). */
  | { readonly kind: "private"; readonly argv: readonly string[]; readonly version: string; readonly sha512: string }
  /** The runner must install the private copy first (selection never does). */
  | { readonly kind: "install"; readonly version: string; readonly sha512: string };

/** Runs one bounded child (the build runner's shape). */
export type ToolchainCommandRunner = (
  argv: readonly string[],
  options: {
    readonly cwd: string; readonly env: Readonly<Record<string, string>>; readonly timeoutMs: number;
    readonly maxOutputBytes: number; readonly tail: true; readonly signal?: AbortSignal;
  },
) => Promise<BoundedProcessResult>;

export interface HostPnpmProbe {
  readonly resolve: (path: string) => Promise<string | undefined>;
  readonly trusted: (path: string) => Promise<boolean>;
  /**
   * A package-manager shim (Corepack, volta, asdf, mise, proto): never run,
   * because running it can resolve or download a pnpm by itself.
   */
  readonly shim?: (path: string) => Promise<boolean>;
  readonly isScript: (path: string) => Promise<boolean>;
  readonly version: (argv: readonly string[], node: string) => Promise<string | undefined>;
  /**
   * Status only: the version from static evidence, without running anything
   * (the `package.json` of the pnpm package the resolved path lies in).
   * Undefined when that is not known statically (a wrapper, a compiled binary).
   */
  readonly packageVersion?: (resolved: string) => Promise<string | undefined>;
}

export interface PnpmSelectionContext {
  /** Canonical real Node the build children run on. */
  readonly node: string;
  readonly paths: UpdatePaths;
  /** Tests: the host probe (default: the filesystem and `pnpm --version`). */
  readonly probe?: HostPnpmProbe;
  /** Tests: the fixture home (`null`: none; default: the active fixture scope). */
  readonly fixtureHome?: string | null;
}

export interface PnpmProvisionContext extends PnpmSelectionContext {
  /** The owner's account home: npm's HOME (its ~/.npmrc, cache and proxy settings). */
  readonly homeDir: string;
  readonly run: ToolchainCommandRunner;
  readonly signal?: AbortSignal;
  readonly note?: (message: string) => void;
}

/** A provisioning failure: fixed, owner-readable text (never raw npm output). */
export class PnpmToolchainError extends Error {
  constructor(readonly code: PnpmRefusal["code"], message: string) {
    super(message);
    this.name = "PnpmToolchainError";
  }
}

const HOST_LOCATIONS = "next to this Node, in /opt/homebrew/bin or in /usr/local/bin";
const NPM_PACK_TIMEOUT_MS = 5 * 60_000;
const MAX_TARBALL_BYTES = 64 * 1024 ** 2;
const MAX_UNPACKED_BYTES = 512 * 1024 ** 2;
const MAX_ENTRIES = 20_000;
const MAX_PATH_LENGTH = 1_024;
const ENTRYPOINTS = ["bin/pnpm.cjs", "bin/pnpm.mjs"] as const;
const TARBALL_FILE = "pnpm.tgz";
const PACKAGE_DIRECTORY = "package";

const PACKAGE_MANAGER = /^pnpm@(\d+\.\d+\.\d+)(?:\+(.+))?$/u;

/** Parse a root `packageManager` value; undefined when it does not pin an exact pnpm. */
export function parsePnpmPackageManager(value: unknown): PnpmPin | undefined {
  if (typeof value !== "string") return undefined;
  const match = PACKAGE_MANAGER.exec(value);
  if (match === null || !isExactSemver(match[1])) return undefined;
  const sha512 = match[2] === undefined ? undefined : /^sha512\.([0-9a-fA-F]{128})$/u.exec(match[2])?.[1]?.toLowerCase();
  return { version: match[1]!, ...(sha512 === undefined ? {} : { sha512 }) };
}

/** Compatible with the pin: the same major version and not older than it. */
export function isCompatiblePnpm(installed: string, pinned: string): boolean {
  if (!isExactSemver(installed) || !isExactSemver(pinned)) return false;
  return installed.split(".")[0] === pinned.split(".")[0] && compareSemver(installed, pinned) >= 0;
}

/** The only host locations ever probed, in order. */
export function hostPnpmCandidates(node: string): readonly string[] {
  return [join(dirname(node), "pnpm"), "/opt/homebrew/bin/pnpm", "/usr/local/bin/pnpm"];
}

export function pnpmToolsDirectory(paths: UpdatePaths): string {
  return join(paths.directory, "tools");
}

/** `~/.mono-agent/updates/tools/pnpm-<version>-<sha512>`: one exact, verified pin. */
export function privatePnpmDirectory(paths: UpdatePaths, pin: Required<PnpmPin>): string {
  return join(pnpmToolsDirectory(paths), `pnpm-${pin.version}-${pin.sha512}`);
}

/**
 * The pin a plan's pnpm argv names when it is the private copy:
 * [node, <tools>/pnpm-<version>-<sha512>] for exactly the planned version.
 * Undefined for any other argv (a host pnpm).
 */
export function privatePnpmPinFromArgv(paths: UpdatePaths, argv: readonly string[], version: string): Required<PnpmPin> | undefined {
  if (argv.length !== 2 || dirname(argv[1]!) !== pnpmToolsDirectory(paths)) return undefined;
  const sha512 = /^pnpm-(\d+\.\d+\.\d+)-([0-9a-f]{128})$/u.exec(basename(argv[1]!));
  return sha512 === null || sha512[1] !== version ? undefined : { version, sha512: sha512[2]! };
}

/** True when the argv points into the private tools directory at all (a malformed private plan, never a host pnpm). */
export function namesPrivateTools(paths: UpdatePaths, argv: readonly string[]): boolean {
  const tools = `${pnpmToolsDirectory(paths)}/`;
  return argv.some((part) => part.startsWith(tools));
}

/** Under the fixture account home only: the explicitly supplied tarball for a version. */
export function fixturePnpmTarball(paths: UpdatePaths, version: string): string {
  return join(pnpmToolsDirectory(paths), "fixture", `pnpm-${version}.tgz`);
}

/** The npm the runner may use: `<real node dir>/../lib/node_modules/npm/bin/npm-cli.js`. */
export function adjacentNpmCli(node: string): string {
  return join(dirname(dirname(node)), "lib", "node_modules", "npm", "bin", "npm-cli.js");
}

/** Per-operation directory holding only the `pnpm` launcher the build's PATH starts with. */
export function pnpmLauncherDirectory(paths: UpdatePaths, operationId: string): string {
  return join(pnpmToolsDirectory(paths), `.launcher-${operationId}`);
}

export const DEFAULT_HOST_PNPM_PROBE: HostPnpmProbe = {
  resolve: async (path) => await realpath(path).catch(() => undefined),
  trusted: trustedExecutable,
  shim: packageManagerShim,
  isScript: isNodeScript,
  version: pnpmVersion,
  packageVersion: pnpmPackageVersion,
};

/**
 * The first compatible host pnpm, in candidate order. An incompatible one
 * does not stop the search (an old pnpm next to Node must not hide a
 * compatible one in a system location); the versions seen are reported.
 */
export async function selectHostPnpm(
  candidates: readonly string[],
  pinned: string,
  node: string,
  probe: HostPnpmProbe = DEFAULT_HOST_PNPM_PROBE,
): Promise<{ readonly argv: readonly string[]; readonly version: string } | { readonly found: readonly string[]; readonly shims?: true }> {
  const found: string[] = [];
  let shims = false;
  for (const candidate of candidates) {
    const probed = await probeHostPnpm(candidate, node, probe);
    if (probed === "shim") { shims = true; continue; }
    if (probed === undefined) continue;
    if (isCompatiblePnpm(probed.version, pinned)) return probed;
    if (!found.includes(probed.version)) found.push(probed.version);
  }
  return shims ? { found, shims: true } : { found };
}

/**
 * One fixed candidate: absent or untrusted → undefined; a package-manager
 * shim → "shim", recognized before anything runs (a shim's `--version` may
 * itself download a pnpm); otherwise its argv and the version it reports.
 * Every caller that asks a host pnpm for its version goes through this.
 */
export async function probeHostPnpm(
  candidate: string,
  node: string,
  probe: HostPnpmProbe = DEFAULT_HOST_PNPM_PROBE,
): Promise<{ readonly argv: readonly string[]; readonly version: string } | "shim" | undefined> {
  const resolved = await probe.resolve(candidate);
  if (resolved === undefined || !await probe.trusted(resolved)) return undefined;
  if (await probe.shim?.(resolved) === true) return "shim";
  const argv = await probe.isScript(resolved) ? [node, resolved] : [resolved];
  const version = await probe.version(argv, node);
  return version === undefined ? undefined : { argv, version };
}

/**
 * Read-only selection for a pin: a compatible host pnpm, else the verified
 * private copy, else "install" when the runner can install it, else a
 * refusal with fixed guidance. Never writes, never downloads.
 */
export async function selectPnpm(pin: PnpmPin, context: PnpmSelectionContext): Promise<PnpmSelection | PnpmRefusal> {
  const host = await selectHostPnpm(hostPnpmCandidates(context.node), pin.version, context.node, context.probe);
  if ("argv" in host) return { kind: "host", argv: host.argv, version: host.version };
  return await selectWithoutHostPnpm(pin, context, host);
}

/** What status can say about the pnpm a build would run, from static evidence only. */
export type PnpmReadiness =
  /** Which pnpm the build would run and its version. */
  | { readonly kind: "host" | "private" | "install"; readonly version: string }
  /** A host pnpm whose version is known only by running it (a wrapper or compiled binary): checked when the update runs. */
  | { readonly kind: "host-unverified" };

/**
 * Status's forecast of {@link selectPnpm}, running nothing: a host pnpm's
 * version is read from the `package.json` of the pnpm package its real path
 * lies in, the private copy is the verified cache, and a host pnpm whose
 * version is not known statically is left to the update (never a blocker).
 * Never writes, downloads or executes anything; admission keeps the probe.
 */
export async function forecastPnpm(pin: PnpmPin, context: PnpmSelectionContext): Promise<PnpmReadiness | PnpmRefusal> {
  const probe = context.probe ?? DEFAULT_HOST_PNPM_PROBE;
  const found: string[] = [];
  let shims = false;
  for (const candidate of hostPnpmCandidates(context.node)) {
    const resolved = await probe.resolve(candidate);
    if (resolved === undefined || !await probe.trusted(resolved)) continue;
    if (await probe.shim?.(resolved) === true) { shims = true; continue; }
    const version = await probe.packageVersion?.(resolved);
    // Admission would run it and may select it: only the update can tell.
    if (version === undefined) return { kind: "host-unverified" };
    if (isCompatiblePnpm(version, pin.version)) return { kind: "host", version };
    if (!found.includes(version)) found.push(version);
  }
  const selected = await selectWithoutHostPnpm(pin, context, shims ? { found, shims: true } : { found });
  return "code" in selected ? selected : { kind: selected.kind, version: selected.version };
}

/** No compatible host pnpm: the verified private copy, else "install" when the runner can, else a refusal with fixed guidance. */
async function selectWithoutHostPnpm(
  pin: PnpmPin,
  context: PnpmSelectionContext,
  host: { readonly found: readonly string[]; readonly shims?: true },
): Promise<PnpmSelection | PnpmRefusal> {
  const missing = (reason: string): PnpmRefusal => ({
    code: host.found.length > 0 ? "pnpm-version-mismatch" : "tool-unavailable",
    message: `No compatible pnpm was found ${HOST_LOCATIONS} (the target pins pnpm ${pin.version}; any pnpm ${major(pin.version)}.x at or above it works)`
      + `${host.found.length > 0 ? `; found pnpm ${host.found.join(", ")}` : ""}`
      + `${host.shims === true ? "; package-manager shims there (such as Corepack) are not used" : ""}, and ${reason} Install a compatible pnpm in one of those places, then retry.`,
  });
  if (pin.sha512 === undefined) {
    return missing(`the target's packageManager pin carries no sha512 hash, so the updater cannot install pnpm ${pin.version} privately.`);
  }
  const exact = { version: pin.version, sha512: pin.sha512 };
  const cached = await verifyPrivatePnpm(privatePnpmDirectory(context.paths, exact), exact, context.node);
  if ("argv" in cached) return { kind: "private", argv: cached.argv, version: exact.version, sha512: exact.sha512 };
  const fixtureHome = context.fixtureHome === undefined ? activeFixtureAccountScope()?.home : context.fixtureHome ?? undefined;
  if (fixtureHome !== undefined) {
    return await regularFile(fixturePnpmTarball(context.paths, pin.version)) ? { kind: "install", ...exact }
      : missing(`under the internal fixture account home pnpm ${pin.version} is installed only from a fixture-local tarball; nothing is downloaded.`);
  }
  if (await trustedNpmCli(context.node) === undefined) {
    return missing(`no npm was found next to this Node to install pnpm ${pin.version} privately.`);
  }
  return { kind: "install", ...exact };
}

/**
 * Runner only: the argv of the verified private copy of exactly the pin.
 * A valid cached copy is reused without any network; otherwise it is
 * installed (npm pack, or the fixture tarball), verified against the pinned
 * SHA-512 before extraction and published atomically. Throws
 * {@link PnpmToolchainError} with fixed text; nothing is ever half-published.
 */
export async function ensurePrivatePnpm(pin: PnpmPin, context: PnpmProvisionContext): Promise<readonly string[]> {
  const note = (message: string): void => context.note?.(message);
  if (pin.sha512 === undefined) {
    throw new PnpmToolchainError("tool-unavailable", `The target's packageManager pin carries no sha512 hash, so pnpm ${pin.version} cannot be installed privately.`);
  }
  const exact = { version: pin.version, sha512: pin.sha512 };
  const directory = privatePnpmDirectory(context.paths, exact);
  const cached = await verifyPrivatePnpm(directory, exact, context.node);
  if ("argv" in cached) {
    note(`pnpm ${exact.version}: reusing the verified private copy`);
    return cached.argv;
  }
  const fixtureHome = context.fixtureHome === undefined ? activeFixtureAccountScope()?.home : context.fixtureHome ?? undefined;
  let staging: string | undefined;
  try {
    staging = await mkdtemp(join(await ensureToolsDirectory(context.paths), ".staging-"));
    const tarball = fixtureHome === undefined
      ? await packFromRegistry(exact, context, staging)
      : await readFixtureTarball(context.paths, exact.version);
    // Integrity against the TARGET's pin, before a single byte is extracted.
    if (createHash("sha512").update(tarball).digest("hex") !== exact.sha512) {
      throw new PnpmToolchainError("tool-unavailable",
        `The downloaded pnpm ${exact.version} does not match the sha512 the target pins; nothing was installed. Check the npm registry configured for this account, then retry.`);
    }
    const entries = readPnpmTarball(tarball);
    if (typeof entries === "string") throw new PnpmToolchainError("tool-unavailable", `The pnpm ${exact.version} package was refused: ${entries}; nothing was installed.`);
    const entry = pnpmEntrypoint(entries, exact.version);
    if (entry === undefined) {
      throw new PnpmToolchainError("tool-unavailable", `The pnpm ${exact.version} package is not pnpm ${exact.version} with a known entrypoint; nothing was installed.`);
    }
    const built = join(staging, "tool");
    await mkdir(built, { mode: 0o700 });
    await writeFile(join(built, TARBALL_FILE), tarball, { mode: 0o600, flag: "wx" });
    await extractEntries(entries, join(built, PACKAGE_DIRECTORY));
    await publish(built, directory, exact, context.node, staging);
    const published = await verifyPrivatePnpm(directory, exact, context.node);
    if (!("argv" in published)) {
      throw new PnpmToolchainError("tool-unavailable", `The private pnpm ${exact.version} could not be verified after it was installed (${published.reason}).`);
    }
    note(`pnpm ${exact.version}: installed the private copy (sha512 verified against the target's pin)`);
    return published.argv;
  } catch (error) {
    if (error instanceof PnpmToolchainError) throw error;
    throw new PnpmToolchainError("tool-unavailable", `The private pnpm ${exact.version} could not be installed (${errorCode(error)}); nothing was installed.`);
  } finally {
    if (staging !== undefined) await rm(staging, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Write the per-operation launcher directory: exactly one `pnpm` that execs
 * the selected argv, so every nested `pnpm` a build script starts through
 * PATH runs the same tool. Returns the directory to put first on PATH.
 */
export async function writePnpmLauncher(paths: UpdatePaths, operationId: string, argv: readonly string[]): Promise<string> {
  if (argv.length === 0 || argv.some((part) => !part.startsWith("/") || /[\u0000-\u001f\u007f]/u.test(part))) {
    throw new PnpmToolchainError("tool-unavailable", "The selected pnpm is not an absolute executable path.");
  }
  await ensureToolsDirectory(paths);
  const directory = pnpmLauncherDirectory(paths, operationId);
  await rm(directory, { recursive: true, force: true });
  await mkdir(directory, { mode: 0o700 });
  const script = [
    "#!/bin/sh",
    "# mono-agent updater: every pnpm call of this build runs the one selected pnpm.",
    `exec ${argv.map(shellQuote).join(" ")} "$@"`,
    "",
  ].join("\n");
  await writeFile(join(directory, "pnpm"), script, { mode: 0o700, flag: "wx" });
  return directory;
}

export async function removePnpmLauncher(paths: UpdatePaths, operationId: string): Promise<void> {
  await rm(pnpmLauncherDirectory(paths, operationId), { recursive: true, force: true }).catch(() => undefined);
}

// ---------------------------------------------------------------- private copy

/**
 * Revalidate a private copy before every use: an owner-private directory
 * holding exactly `pnpm.tgz` (whose SHA-512 is the pin's) and `package/`,
 * whose tree is exactly the tarball's members, byte for byte, with no link,
 * device or foreign or group/world-writable entry.
 */
export async function verifyPrivatePnpm(
  directory: string,
  pin: Required<PnpmPin>,
  node: string,
): Promise<{ readonly argv: readonly string[] } | { readonly reason: string }> {
  try {
    if (!await privateEntry(directory, "directory")) return { reason: "absent or not an owner-private directory" };
    const top = (await readdir(directory)).sort();
    if (JSON.stringify(top) !== JSON.stringify([PACKAGE_DIRECTORY, TARBALL_FILE])) return { reason: "unexpected entries" };
    const tarball = await readOwnedFile(join(directory, TARBALL_FILE), { maxBytes: MAX_TARBALL_BYTES });
    if (typeof tarball === "string") return { reason: `the kept tarball ${tarball}` };
    if (createHash("sha512").update(tarball).digest("hex") !== pin.sha512) return { reason: "the tarball does not match the pin" };
    const entries = readPnpmTarball(tarball);
    if (typeof entries === "string") return { reason: entries };
    const entry = pnpmEntrypoint(entries, pin.version);
    if (entry === undefined) return { reason: "not the pinned pnpm" };
    const root = join(directory, PACKAGE_DIRECTORY);
    const expected = new Map(entries.filter((item) => item.kind === "file").map((item) => [item.path, item.data]));
    const directories = new Set<string>();
    for (const item of entries) {
      const parts = item.path.split("/");
      for (let index = 1; index < parts.length; index += 1) directories.add(parts.slice(0, index).join("/"));
      if (item.kind === "directory") directories.add(item.path);
    }
    const reason = await compareTree(root, "", expected, directories);
    if (reason !== undefined) return { reason };
    if (expected.size > 0) return { reason: "files are missing" };
    return { argv: [node, join(root, entry)] };
  } catch (error) {
    return { reason: `unreadable (${errorCode(error)})` };
  }
}

async function compareTree(root: string, relative: string, expected: Map<string, Buffer>, directories: ReadonlySet<string>): Promise<string | undefined> {
  const here = relative.length === 0 ? root : join(root, relative);
  if (!await privateEntry(here, "directory")) return "a directory is not owner-private";
  for (const name of await readdir(here)) {
    const path = relative.length === 0 ? name : `${relative}/${name}`;
    const details = await lstat(join(root, path));
    if (details.isDirectory()) {
      if (!directories.has(path)) return "an unexpected directory is present";
      const nested = await compareTree(root, path, expected, directories);
      if (nested !== undefined) return nested;
      continue;
    }
    const data = expected.get(path);
    if (data === undefined || !details.isFile()) return "an unexpected entry is present";
    const actual = await readOwnedFile(join(root, path), { size: data.length });
    if (typeof actual === "string") return `a file ${actual}`;
    if (!actual.equals(data)) return "a file differs from the tarball";
    expected.delete(path);
  }
  return undefined;
}

async function publish(built: string, directory: string, pin: Required<PnpmPin>, node: string, staging: string): Promise<void> {
  try {
    await rename(built, directory);
    return;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOTEMPTY" && code !== "EEXIST") throw error;
  }
  // Another publication won (valid: reuse it) or an invalid leftover is in the way.
  if ("argv" in await verifyPrivatePnpm(directory, pin, node)) return;
  const details = await lstat(directory);
  if (!details.isDirectory() || (typeof process.getuid === "function" && details.uid !== process.getuid())) {
    throw new PnpmToolchainError("tool-unavailable", `The private pnpm ${pin.version} location holds something the updater did not create; remove it, then retry.`);
  }
  // The rejected copy is moved into this attempt's staging (removed with it), then ours takes its place.
  await rename(directory, join(staging, "rejected"));
  await rename(built, directory);
}

/**
 * Runner only (one updater runs at a time): the private tools directory,
 * with any launcher or staging directory an interrupted runner left removed.
 */
async function ensureToolsDirectory(paths: UpdatePaths): Promise<string> {
  await ensurePrivateUpdatesDirectory(paths);
  const tools = pnpmToolsDirectory(paths);
  await ensureOwnerPrivateLaunchdDirectory(tools);
  for (const name of await readdir(tools)) {
    if (!name.startsWith(".launcher-") && !name.startsWith(".staging-")) continue;
    const details = await lstat(join(tools, name)).catch(() => undefined);
    if (details?.isDirectory() === true) await rm(join(tools, name), { recursive: true, force: true });
  }
  return tools;
}

async function packFromRegistry(pin: Required<PnpmPin>, context: PnpmProvisionContext, staging: string): Promise<Buffer> {
  const npm = await trustedNpmCli(context.node);
  if (npm === undefined) {
    throw new PnpmToolchainError("tool-unavailable", `No npm was found next to this Node to install pnpm ${pin.version} privately. Install pnpm ${major(pin.version)}.x at or above ${pin.version} ${HOST_LOCATIONS}, then retry.`);
  }
  const destination = join(staging, "pack");
  await mkdir(destination, { mode: 0o700 });
  // The owner's HOME (and so ~/.npmrc: registry, proxy, auth); no lifecycle
  // scripts, no update notifier, no debug log files. The output is never kept.
  const result = await context.run([
    context.node, npm, "pack", `pnpm@${pin.version}`, "--pack-destination", destination,
    "--ignore-scripts", "--loglevel=error", "--logs-max=0", "--no-update-notifier", "--no-fund", "--no-audit",
  ], {
    cwd: destination,
    env: { HOME: context.homeDir, PATH: `${dirname(context.node)}:/usr/bin:/bin`, LANG: "C" },
    timeoutMs: NPM_PACK_TIMEOUT_MS,
    maxOutputBytes: 4 * 1024,
    tail: true,
    ...(context.signal === undefined ? {} : { signal: context.signal }),
  });
  context.note?.(`step=pnpm-download exit=${String(result.code)} timedOut=${String(result.timedOut)}`);
  // npm's own output is never kept; only its error code (`npm error code E*`).
  const codes = childErrorCodes(`${result.stdout}\n${result.stderr}`);
  if (codes.length > 0) context.note?.(`step=pnpm-download codes=${codes.join(",")}`);
  if (context.signal?.aborted === true) throw new PnpmToolchainError("tool-unavailable", "the updater was told to stop while pnpm was being downloaded");
  if (result.timedOut) throw new PnpmToolchainError("tool-unavailable", `npm timed out downloading pnpm ${pin.version}; check the network and the npm registry configured for this account, then retry.`);
  if (result.code !== 0) {
    throw new PnpmToolchainError("tool-unavailable", `npm could not download pnpm ${pin.version} (npm pack exited ${String(result.code)}); check the network and the npm registry configured for this account, then retry.`);
  }
  const names = await readdir(destination);
  if (names.length !== 1 || !names[0]!.endsWith(".tgz")) {
    throw new PnpmToolchainError("tool-unavailable", `npm did not produce exactly one pnpm ${pin.version} tarball.`);
  }
  return await readBoundedFile(join(destination, names[0]!), `the downloaded pnpm ${pin.version} tarball`);
}

async function readFixtureTarball(paths: UpdatePaths, version: string): Promise<Buffer> {
  const path = fixturePnpmTarball(paths, version);
  if (!await regularFile(path)) {
    throw new PnpmToolchainError("tool-unavailable", `Under the internal fixture account home pnpm ${version} is installed only from a fixture-local tarball; nothing is downloaded.`);
  }
  return await readBoundedFile(path, "the fixture pnpm tarball");
}

/**
 * Every cached or probed file is opened read-only, without following a final
 * link and without blocking: a FIFO or device planted in a cache opens at
 * once and is then refused by the type check on the handle, instead of
 * hanging the updater in open(2).
 */
const READ_NO_FOLLOW = fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK;

async function readBoundedFile(path: string, what: string): Promise<Buffer> {
  const handle = await open(path, READ_NO_FOLLOW);
  try {
    const details = await handle.stat();
    if (!details.isFile() || details.size > MAX_TARBALL_BYTES) throw new PnpmToolchainError("tool-unavailable", `${capitalize(what)} is not a regular file of a plausible size.`);
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

// ---------------------------------------------------------------- tarball

export interface PnpmTarballEntry {
  /** Relative to the package root (`package/` stripped), `/`-separated. */
  readonly path: string;
  readonly kind: "file" | "directory";
  readonly executable: boolean;
  readonly data: Buffer;
}

/**
 * Parse an npm package tarball in memory. Only regular files and
 * directories under `package/` are accepted; an absolute or `..` path, a
 * link, a device or FIFO, an unknown member type, a duplicate (also by case),
 * a corrupt header or an oversized archive refuses the whole package.
 */
export function readPnpmTarball(gzipped: Buffer): PnpmTarballEntry[] | string {
  let tar: Buffer;
  try {
    tar = gunzipSync(gzipped, { maxOutputLength: MAX_UNPACKED_BYTES });
  } catch {
    return "it is not a readable gzip archive";
  }
  const entries: PnpmTarballEntry[] = [];
  const seen = new Map<string, "file" | "directory">();
  let offset = 0;
  let pax: Map<string, string> | undefined;
  let longName: string | undefined;
  for (;;) {
    if (offset + 512 > tar.length) return "the archive is truncated";
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    if (!checksumValid(header)) return "the archive has a corrupt header";
    const type = header[156] === 0 ? "0" : String.fromCharCode(header[156]!);
    const headerSize = octal(header.subarray(124, 136));
    const paxSize = pax?.get("size");
    const size = paxSize === undefined ? headerSize : /^\d{1,12}$/u.test(paxSize) ? Number(paxSize) : undefined;
    if (size === undefined || !Number.isSafeInteger(size) || size < 0) return "the archive has an unreadable member size";
    const start = offset + 512;
    if (start + size > tar.length) return "the archive is truncated";
    const data = tar.subarray(start, start + size);
    offset = start + Math.ceil(size / 512) * 512;
    if (type === "x") {
      if (pax !== undefined) return "the archive has an unsupported extended header";
      const parsed = parsePax(data);
      if (parsed === undefined || parsed.has("linkpath")) return "the archive has an unsupported extended header";
      pax = parsed;
      continue;
    }
    if (type === "L") {
      if (longName !== undefined) return "the archive has an unsupported long name";
      longName = cString(data);
      continue;
    }
    const name = pax?.get("path") ?? longName ?? ustarName(header);
    pax = undefined;
    longName = undefined;
    if (type !== "0" && type !== "5") return `the archive contains an unsafe member (${memberType(type)}: ${printable(name)})`;
    const path = packagePath(name);
    if (path === undefined) return `the archive contains an unsafe path (${printable(name)})`;
    const kind = type === "5" ? "directory" : "file";
    if (path.length === 0) {
      if (kind === "file") return "the archive contains an unsafe path (package)";
      continue;
    }
    const key = path.normalize("NFC").toLowerCase();
    const previous = seen.get(key);
    if (previous !== undefined) {
      if (previous === "directory" && kind === "directory") continue;
      return `the archive contains a duplicate member (${printable(path)})`;
    }
    seen.set(key, kind);
    if (entries.length >= MAX_ENTRIES) return "the archive has too many members";
    const mode = octal(header.subarray(100, 108));
    entries.push({ path, kind, executable: (mode & 0o111) !== 0, data: kind === "file" ? Buffer.from(data) : Buffer.alloc(0) });
  }
  // A file may not also be a directory on the way to another member.
  for (const entry of entries) {
    const parts = entry.path.split("/");
    for (let index = 1; index < parts.length; index += 1) {
      if (seen.get(parts.slice(0, index).join("/").normalize("NFC").toLowerCase()) === "file") {
        return `the archive contains a member below a file (${printable(entry.path)})`;
      }
    }
  }
  return entries;
}

/** `package.json` names exactly pnpm at the pinned version, with a known entrypoint that is present. */
export function pnpmEntrypoint(entries: readonly PnpmTarballEntry[], version: string): string | undefined {
  const manifest = entries.find((entry) => entry.kind === "file" && entry.path === "package.json");
  if (manifest === undefined) return undefined;
  let parsed: { name?: unknown; version?: unknown; bin?: unknown };
  try {
    parsed = JSON.parse(manifest.data.toString("utf8")) as typeof parsed;
  } catch {
    return undefined;
  }
  if (parsed.name !== "pnpm" || parsed.version !== version) return undefined;
  const bin = typeof parsed.bin === "string" ? parsed.bin
    : typeof parsed.bin === "object" && parsed.bin !== null ? (parsed.bin as Record<string, unknown>).pnpm : undefined;
  if (typeof bin !== "string") return undefined;
  const entry = bin.replace(/^\.\//u, "");
  if (!(ENTRYPOINTS as readonly string[]).includes(entry)) return undefined;
  return entries.some((item) => item.kind === "file" && item.path === entry) ? entry : undefined;
}

async function extractEntries(entries: readonly PnpmTarballEntry[], root: string): Promise<void> {
  await mkdir(root, { mode: 0o700 });
  for (const entry of entries) {
    const target = join(root, ...entry.path.split("/"));
    if (entry.kind === "directory") {
      await mkdir(target, { recursive: true, mode: 0o700 });
      continue;
    }
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await writeFile(target, entry.data, { mode: entry.executable ? 0o700 : 0o600, flag: "wx" });
  }
}

function packagePath(name: string): string | undefined {
  if (!name.startsWith("package/") && name !== "package") return undefined;
  const relative = name.slice("package".length).replace(/^\//u, "").replace(/\/+$/u, "");
  if (relative.length === 0) return "";
  if (relative.length > MAX_PATH_LENGTH || /[\u0000-\u001f\u007f\\]/u.test(relative)) return undefined;
  const parts = relative.split("/");
  return parts.some((part) => part.length === 0 || part === "." || part === "..") ? undefined : relative;
}

function checksumValid(header: Buffer): boolean {
  const stored = octal(header.subarray(148, 156));
  let sum = 0;
  for (let index = 0; index < 512; index += 1) sum += index >= 148 && index < 156 ? 32 : header[index]!;
  return stored === sum;
}

function octal(field: Buffer): number {
  // Base-256 (binary) sizes are never needed for a package of this size: refused as NaN.
  if ((field[0]! & 0x80) !== 0) return Number.NaN;
  const text = cString(field).trim();
  return /^[0-7]*$/u.test(text) ? Number.parseInt(text.length === 0 ? "0" : text, 8) : Number.NaN;
}

function cString(buffer: Buffer): string {
  const end = buffer.indexOf(0);
  return buffer.subarray(0, end === -1 ? buffer.length : end).toString("utf8");
}

function ustarName(header: Buffer): string {
  const name = cString(header.subarray(0, 100));
  const magic = header.subarray(257, 263).toString("latin1");
  const prefix = magic.startsWith("ustar") ? cString(header.subarray(345, 500)) : "";
  return prefix.length === 0 ? name : `${prefix}/${name}`;
}

function parsePax(data: Buffer): Map<string, string> | undefined {
  const records = new Map<string, string>();
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space === -1) return undefined;
    const length = Number(data.subarray(offset, space).toString("latin1"));
    if (!Number.isSafeInteger(length) || length <= space - offset + 1 || offset + length > data.length || data[offset + length - 1] !== 0x0a) return undefined;
    const record = data.subarray(space + 1, offset + length - 1).toString("utf8");
    const equals = record.indexOf("=");
    if (equals <= 0) return undefined;
    records.set(record.slice(0, equals), record.slice(equals + 1));
    offset += length;
  }
  return records;
}

function memberType(type: string): string {
  return ({ "1": "hard link", "2": "symbolic link", "3": "character device", "4": "block device", "6": "FIFO", g: "global header" } as Record<string, string>)[type]
    ?? `type ${JSON.stringify(type)}`;
}

function printable(text: string): string {
  return JSON.stringify(text.slice(0, 120));
}

/**
 * Read a cached file without following links, after checking on the open
 * handle that it is an owner-private regular file with one link and the
 * expected size (or at most `maxBytes`). Reads exactly that many bytes, so a
 * damaged cache can never make a reader load more than the tarball implies.
 */
async function readOwnedFile(path: string, limit: { readonly size?: number; readonly maxBytes?: number }): Promise<Buffer | string> {
  const handle = await open(path, READ_NO_FOLLOW).catch(() => undefined);
  if (handle === undefined) return "cannot be opened without following links";
  try {
    const details = await handle.stat();
    if (!details.isFile() || details.nlink !== 1 || (details.mode & 0o022) !== 0
      || (typeof process.getuid === "function" && details.uid !== process.getuid())) return "is not an owner-private regular file";
    if ((limit.size !== undefined && details.size !== limit.size) || (limit.maxBytes !== undefined && details.size > limit.maxBytes)) {
      return "has the wrong size";
    }
    const buffer = Buffer.alloc(details.size);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) return "changed while it was read";
      offset += bytesRead;
    }
    const { bytesRead } = await handle.read(Buffer.alloc(1), 0, 1, offset);
    return bytesRead === 0 ? buffer : "changed while it was read";
  } finally {
    await handle.close();
  }
}

// ---------------------------------------------------------------- probes

const MANAGER_SEGMENTS = new Set(["corepack", ".volta", ".asdf", ".proto", "shims"]);
const MANAGER_BINARIES = new Set(["corepack", "volta", "volta-shim", "asdf", "mise", "rtx", "proto"]);
const MANAGER_WORDS = /\b(?:corepack|volta|asdf|mise|rtx|proto)\b/u;

/**
 * A package-manager shim, recognized without running it: a path inside a
 * Corepack package or a version manager's shim tree, a version manager's
 * own binary, or a `#!` script that names one in its interpreter line or,
 * for a non-Node script, in its first 4 KiB (a shell wrapper that execs it).
 * Node entrypoints are judged by their real path only (pnpm's own bin/pnpm.cjs
 * mentions Corepack in a comment).
 */
export async function packageManagerShim(path: string): Promise<boolean> {
  if (path.split("/").some((segment) => MANAGER_SEGMENTS.has(segment)) || MANAGER_BINARIES.has(basename(path))) return true;
  const handle = await open(path, READ_NO_FOLLOW).catch(() => undefined);
  if (handle === undefined) return false;
  try {
    const buffer = Buffer.alloc(4_096);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const head = buffer.subarray(0, bytesRead).toString("utf8");
    if (!head.startsWith("#!")) return false;
    const interpreter = head.split("\n")[0] ?? "";
    if (MANAGER_WORDS.test(interpreter)) return true;
    return !/\bnode\b/u.test(interpreter) && MANAGER_WORDS.test(head);
  } finally {
    await handle.close();
  }
}

async function privateEntry(path: string, kind: "file" | "directory"): Promise<boolean> {
  const details = await lstat(path).catch(() => undefined);
  if (details === undefined || (kind === "file" ? !details.isFile() : !details.isDirectory())) return false;
  if (typeof process.getuid === "function" && details.uid !== process.getuid()) return false;
  return (details.mode & 0o022) === 0;
}

async function regularFile(path: string): Promise<boolean> {
  return await privateEntry(path, "file");
}

async function trustedNpmCli(node: string): Promise<string | undefined> {
  const candidate = adjacentNpmCli(node);
  const resolved = await realpath(candidate).catch(() => undefined);
  return resolved !== undefined && await trustedExecutable(resolved) ? resolved : undefined;
}

async function trustedExecutable(path: string): Promise<boolean> {
  try {
    const details = await lstat(path);
    if (!details.isFile() || (details.mode & 0o022) !== 0) return false;
    if (typeof process.getuid === "function" && details.uid !== 0 && details.uid !== process.getuid()) return false;
    await access(path, fsConstants.R_OK);
    return true;
  } catch {
    return false;
  }
}

async function isNodeScript(path: string): Promise<boolean> {
  if (/\.(?:c|m)?js$/u.test(path)) return true;
  const handle = await open(path, READ_NO_FOLLOW).catch(() => undefined);
  if (handle === undefined) return false;
  try {
    const buffer = Buffer.alloc(64);
    const { bytesRead } = await handle.read(buffer, 0, 64, 0);
    return /^#!.*\bnode\b/u.test(buffer.subarray(0, bytesRead).toString("utf8").split("\n")[0] ?? "");
  } finally {
    await handle.close();
  }
}

const PACKAGE_MANIFEST_MAX_BYTES = 64 * 1024;

/**
 * The version a pnpm package declares, for a resolved entrypoint inside it:
 * the nearest `package.json` within three directories up must be pnpm's own
 * (`"name": "pnpm"`, an exact version). Read without following a link, from
 * a regular file owned by root or this user that no one else can write, and
 * bounded. Nothing is executed.
 */
export async function pnpmPackageVersion(resolved: string): Promise<string | undefined> {
  let directory = dirname(resolved);
  for (let depth = 0; depth < 3; depth += 1) {
    const manifest = await readTrustedManifest(join(directory, "package.json"));
    if (manifest === "unreadable") return undefined;
    if (manifest !== undefined) {
      try {
        const value = JSON.parse(manifest) as { readonly name?: unknown; readonly version?: unknown } | null;
        return value?.name === "pnpm" && typeof value.version === "string" && value.version.length <= 32 && isExactSemver(value.version)
          ? value.version : undefined;
      } catch {
        return undefined;
      }
    }
    const parent = dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
  return undefined;
}

/** A small trusted manifest's text; undefined when absent, "unreadable" when present but not trusted or readable. */
async function readTrustedManifest(path: string): Promise<string | "unreadable" | undefined> {
  const handle = await open(path, READ_NO_FOLLOW).catch((error: unknown) => ((error as { code?: unknown }).code === "ENOENT" ? undefined : "unreadable" as const));
  if (handle === undefined || handle === "unreadable") return handle;
  try {
    const details = await handle.stat();
    if (!details.isFile() || details.size > PACKAGE_MANIFEST_MAX_BYTES || (details.mode & 0o022) !== 0) return "unreadable";
    if (typeof process.getuid === "function" && details.uid !== 0 && details.uid !== process.getuid()) return "unreadable";
    const buffer = Buffer.alloc(PACKAGE_MANIFEST_MAX_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return bytesRead > PACKAGE_MANIFEST_MAX_BYTES ? "unreadable" : buffer.subarray(0, bytesRead).toString("utf8");
  } catch {
    return "unreadable";
  } finally {
    await handle.close();
  }
}

async function pnpmVersion(argv: readonly string[], node: string): Promise<string | undefined> {
  const { runBoundedProcess } = await import("./bounded-process.js");
  // Explicit neutral cwd: pnpm must not pick up (or try to switch to) a
  // project's packageManager while reporting its own version.
  const result = await runBoundedProcess(argv[0]!, [...argv.slice(1), "--version"], {
    cwd: "/",
    env: { PATH: `${dirname(node)}:/usr/bin:/bin`, HOME: process.env.HOME ?? "/", LANG: "C" },
    timeoutMs: 15_000,
    maxOutputBytes: 1_024,
  });
  const version = result.stdout.trim();
  return result.code === 0 && /^\d+\.\d+\.\d+$/u.test(version) ? version : undefined;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/gu, "'\\''")}'`;
}

function major(version: string): string {
  return version.split(".")[0]!;
}

function capitalize(text: string): string {
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
}

function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | undefined)?.code;
  return typeof code === "string" && /^[A-Z0-9_]{2,32}$/u.test(code) ? code : "an unexpected error";
}
