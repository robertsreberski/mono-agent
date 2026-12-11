import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { readBoundedOwnerOnlyFile } from "../../durable-state/private-files.js";
import type { GitRunner } from "./git.js";
import { classifyManagedCloneRoot } from "./managed-clone.js";
import type { UpdatePolicyRead } from "./policy.js";
import type { BuildAttestation, InstallSummary, UpdateSourceKind } from "./types.js";
import { APP_PACKAGE_NAME } from "./upstream.js";
import { isExactSemver } from "./semver.js";

/**
 * Install detection from the running CLI's own package location. Nothing here
 * consults PATH, request input or command arguments: the package root is the
 * directory that contains this module's package.json.
 */

export interface DetectedInstall {
  readonly kind: UpdateSourceKind | "unsupported";
  readonly packageRoot: string;
  /** Canonical `dist/cli.js` of this install (the controller CLI services record). */
  readonly cliPath: string;
  readonly packageVersion: string | null;
  /** Canonical repository root, for a source checkout. */
  readonly checkoutRoot?: string;
  readonly build: BuildAttestation;
  readonly unsupportedReason?: string;
  /**
   * Set only for a checkout at the fixed managed-clone path: whether its
   * private layout is proven (`eligible`). Detection alone never makes it
   * the managed clone; see {@link effectiveInstall}.
   */
  readonly managedClone?: { readonly eligible: true } | { readonly eligible: false; readonly reason: string };
}

/**
 * The source kind this install acts as under the policy. A checkout at the
 * fixed path is the managed clone only while a policy enrolls it as such;
 * an ordinary enrollment of the same checkout keeps working as an ordinary
 * checkout, and with no policy it is only a candidate for clone enrollment.
 * A clone enrollment whose layout fails its proof is unsupported.
 */
export function effectiveInstall(install: DetectedInstall, read: UpdatePolicyRead): DetectedInstall {
  const clone = install.managedClone;
  if (clone === undefined || install.kind !== "existing-checkout") return install;
  const bound = read.kind === "valid" && read.policy.sourceKind === "updater-managed-clone"
    && read.policy.packageRoot === install.packageRoot && read.policy.checkoutPath === install.checkoutRoot;
  if (!bound) return install;
  return clone.eligible
    ? { ...install, kind: "updater-managed-clone" }
    : { ...install, kind: "unsupported", unsupportedReason: `the managed checkout location cannot be verified: ${clone.reason}` };
}

/**
 * Both checkout kinds build, attest and update in place the same way; only
 * the managed clone's fixed location and enrollment rules differ.
 */
export function isSourceCheckoutKind(kind: string): kind is "existing-checkout" | "updater-managed-clone" {
  return kind === "existing-checkout" || kind === "updater-managed-clone";
}

export interface DetectInstallOptions {
  /**
   * The owner's account home. Only with it is a checkout at the fixed
   * managed-clone path marked (`managedClone`) and anything else inside that
   * reservation refused; without it every checkout is a plain `existing-checkout`.
   */
  readonly homeDir?: string;
}

export function defaultPackageRoot(): string {
  // src/service/update/install.ts and dist/service/update/install.js both sit
  // three directories below the package root.
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
}

const BUILD_MARKER_FILENAME = ".mono-agent-build.json";
const BUILD_LOCK_FILENAME = ".mono-agent-build.lock";
const MAX_BUILD_MARKER_BYTES = 4_096;
const MAX_MANIFEST_BYTES = 256 * 1024;

export async function detectInstall(
  packageRootInput: string,
  git: GitRunner | undefined,
  options: DetectInstallOptions = {},
): Promise<DetectedInstall> {
  let packageRoot: string;
  try {
    packageRoot = await realpath(packageRootInput);
  } catch {
    packageRoot = resolve(packageRootInput);
  }
  const cliPath = await canonicalOrLexical(join(packageRoot, "dist", "cli.js"));
  const manifest = await readJsonObject(join(packageRoot, "package.json"));
  const packageVersion = manifest?.name === APP_PACKAGE_NAME && isExactSemver(manifest.version) ? manifest.version : null;
  const base = { packageRoot, cliPath, packageVersion };
  const unsupported = (reason: string): DetectedInstall => ({
    ...base, kind: "unsupported", build: { state: "not-applicable" }, unsupportedReason: reason,
  });
  if (manifest?.name !== APP_PACKAGE_NAME) return unsupported("the running CLI is not inside an @mono-agent/app package");
  if (packageRoot.split(sep).join("/").includes("/.mono-agent/runtimes/")) {
    return unsupported("the running CLI is a managed runtime closure; run the install's own mono-agent CLI instead");
  }

  const parent = dirname(packageRoot);
  if (basename(packageRoot) === "app" && basename(parent) === "@mono-agent" && basename(dirname(parent)) === "node_modules") {
    return { ...base, kind: "npm-install", build: { state: "not-applicable" } };
  }

  if (basename(packageRoot) === "app" && basename(parent) === "packages") {
    const candidate = dirname(parent);
    const workspace = await isRegularFile(join(candidate, "pnpm-workspace.yaml"));
    const rootManifest = await readJsonObject(join(candidate, "package.json"));
    if (!workspace || rootManifest?.name !== "mono-agent") {
      return unsupported("the running CLI's package is not part of a mono-agent workspace checkout");
    }
    if (git === undefined) return unsupported("no trusted git executable was found for this source checkout");
    const topLevel = await git(["rev-parse", "--show-toplevel"], { cwd: candidate, timeoutMs: 10_000, maxOutputBytes: 8_192 });
    const reported = topLevel.code === 0 ? topLevel.stdout.replace(/\n$/u, "") : "";
    if (reported.length === 0 || await canonicalOrLexical(reported) !== candidate) {
      return unsupported("the workspace containing the running CLI is not the root of a git repository");
    }
    let managedClone: DetectedInstall["managedClone"];
    if (options.homeDir !== undefined) {
      const location = await classifyManagedCloneRoot(options.homeDir, candidate, git);
      if (location.kind === "refused" && !location.atFixedPath) {
        return unsupported(`the managed checkout location cannot be verified: ${location.reason}`);
      }
      if (location.kind === "clone") managedClone = { eligible: true };
      else if (location.kind === "refused") managedClone = { eligible: false, reason: location.reason };
    }
    return {
      ...base, kind: "existing-checkout", checkoutRoot: candidate, build: (await readBuildAttestation(candidate)).attestation,
      ...(managedClone === undefined ? {} : { managedClone }),
    };
  }
  return unsupported("the running CLI is neither a source checkout nor an npm installation");
}

interface InstallerGeneration {
  readonly root: string;
  readonly release: string;
  readonly createdAt: number;
}

/** Recognize a recorded layout only if the canonical installer root still exists and is owner-private. */
export async function installerGenerationAtRoot(packageRoot: string): Promise<InstallerGeneration | undefined> {
  // npm normally hoists the app; allow npm's nested placement under create-mono-agent too.
  const layout = /^(.*)\/releases\/(gen-([0-9]+)-[0-9]+)\/npm\/lib\/node_modules(?:\/create-mono-agent\/node_modules)?\/@mono-agent\/app$/u;
  const [, root, generationName, timestamp] = layout.exec(packageRoot) ?? [];
  const uid = process.getuid?.();
  const createdAt = Number(timestamp);
  if (!root || generationName === undefined || !Number.isSafeInteger(createdAt) || uid === undefined) return undefined;
  try {
    const stats = await lstat(root);
    if (!stats.isDirectory() || stats.uid !== uid || (stats.mode & 0o077) !== 0 || await realpath(root) !== root) return undefined;
    return { root, release: join(root, "releases", generationName), createdAt };
  } catch {
    return undefined;
  }
}

/** Policy-write equivalence only: services always use exact controller paths. */
export async function verifiedInstallerGeneration(packageRoot: string): Promise<InstallerGeneration | undefined> {
  const generation = await installerGenerationAtRoot(packageRoot);
  const uid = process.getuid?.();
  if (generation === undefined || uid === undefined) return undefined;
  try {
    if (await realpath(packageRoot) !== packageRoot) return undefined;
    for (const path of [dirname(generation.release), generation.release]) {
      const stats = await lstat(path);
      if (!stats.isDirectory() || stats.uid !== uid || (stats.mode & 0o022) !== 0) return undefined;
    }
    if ((await readJsonObject(join(packageRoot, "package.json")))?.name !== APP_PACKAGE_NAME) return undefined;
    // The exact v1 record published by scripts/installer/finish.cjs, in the generation (not current/).
    const value: unknown = JSON.parse(await readBoundedOwnerOnlyFile(join(generation.release, "install.json"), 4_096, "Installer manifest"));
    if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
    const manifest = value as Record<string, unknown>;
    if (Object.keys(manifest).length !== 8 || manifest.schemaVersion !== 1 || manifest.installer !== "mono-agent-cli-installer-v1"
      || !isExactSemver(manifest.cliVersion) || !isExactSemver(manifest.nodeVersion)
      || typeof manifest.nodeAbi !== "string" || !/^[1-9][0-9]*$/u.test(manifest.nodeAbi)
      || (manifest.platform !== "darwin" && manifest.platform !== "linux")
      || (manifest.arch !== "arm64" && manifest.arch !== "x64")
      || typeof manifest.archiveSha256 !== "string" || !/^[0-9a-f]{64}$/u.test(manifest.archiveSha256)) return undefined;
    return generation;
  } catch {
    return undefined;
  }
}

export function installSummary(install: DetectedInstall): InstallSummary {
  return {
    sourceKind: install.kind === "unsupported" ? "unsupported" : install.kind,
    packageVersion: install.packageVersion,
    build: install.build,
  };
}

/** Recognize a source controller without invoking git on every helper tick. */
export async function workspaceRootForControllerCli(cliPath: string): Promise<string | undefined> {
  const dist = dirname(cliPath);
  const app = dirname(dist);
  const packages = dirname(app);
  if (basename(cliPath) !== "cli.js" || basename(dist) !== "dist"
    || basename(app) !== "app" || basename(packages) !== "packages") return undefined;
  const root = dirname(packages);
  if (await pathPresent(join(root, BUILD_LOCK_FILENAME)) || await pathPresent(join(root, BUILD_MARKER_FILENAME))) return root;
  if (!await pathPresent(join(root, ".git")) && !await pathPresent(join(root, "pnpm-workspace.yaml"))) return undefined;
  const manifest = await readJsonObject(join(root, "package.json"));
  // A different known workspace can vendor an app at the same path. A
  // nameless or unreadable manifest in this layout still requires the guard.
  return typeof manifest?.name === "string" && manifest.name !== "mono-agent" ? undefined : root;
}

/**
 * Read `.mono-agent-build.json` with the rules of scripts/lib/build-provenance.mjs:
 * no in-progress build lock, a single-link owner-only regular file, an exact
 * key set and canonical serialization. Any other state is unattested.
 */
export async function readBuildAttestation(repoRoot: string): Promise<{
  readonly attestation: BuildAttestation;
  readonly fingerprint?: string;
}> {
  const unattested = (reason: Extract<BuildAttestation, { state: "unattested" }>["reason"]) => ({
    attestation: { state: "unattested" as const, reason },
  });
  const lockPath = join(repoRoot, BUILD_LOCK_FILENAME);
  if (await pathPresent(lockPath)) return unattested("building");
  const markerPath = join(repoRoot, BUILD_MARKER_FILENAME);
  let handle;
  try {
    // Non-blocking, no-follow open: a FIFO or symlink can neither hang nor redirect the read.
    handle = await open(markerPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch (error) {
    return unattested((error as { code?: unknown }).code === "ENOENT" ? "missing" : "unsafe");
  }
  let text: string;
  let fingerprint: string;
  try {
    const before = await handle.stat({ bigint: true });
    const uid = typeof process.getuid === "function" ? BigInt(process.getuid()) : undefined;
    if (!before.isFile() || before.nlink !== 1n || before.size <= 0n || before.size > BigInt(MAX_BUILD_MARKER_BYTES)
      || (before.mode & 0o077n) !== 0n || (uid !== undefined && before.uid !== uid)) {
      return unattested("unsafe");
    }
    // Bounded descriptor read of exactly the stat'ed size.
    const size = Number(before.size);
    const bytes = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const { bytesRead } = await handle.read(bytes, offset, size - offset, offset);
      if (bytesRead === 0) return unattested("unsafe");
      offset += bytesRead;
    }
    const after = await handle.stat({ bigint: true });
    const current = await lstat(markerPath, { bigint: true });
    if (!current.isFile() || [after, current].some((details) => details.ino !== before.ino || details.dev !== before.dev
      || details.size !== before.size || details.mtimeNs !== before.mtimeNs || details.ctimeNs !== before.ctimeNs
      || details.nlink !== 1n || details.mode !== before.mode || details.uid !== before.uid)) {
      return unattested("unsafe");
    }
    text = bytes.toString("utf8");
    // Include the file identity: even a same-byte atomic republication during
    // a copy is a different build window.
    fingerprint = createHash("sha256")
      .update(`${before.dev}:${before.ino}:${before.mtimeNs}:${before.ctimeNs}:`)
      .update(bytes).digest("hex");
  } catch {
    return unattested("unsafe");
  } finally {
    await handle.close().catch(() => undefined);
  }
  // A build that started while we read can publish a new marker any moment.
  if (await pathPresent(lockPath)) return unattested("building");
  const attestation = parseBuildMarkerText(text);
  return attestation === undefined ? unattested("malformed") : { attestation, fingerprint };
}

const MARKER_KEYS = [
  "schemaVersion", "gitSha", "completedAt", "nodeVersion", "nodeAbi", "sourceState", "outputDigest", "dependencyDigest",
] as const;

/** Refuse to materialize an updater from a possibly half-written checkout build. */
export async function runnerSourceRefusal(checkout: string): Promise<{
  readonly reason: "building" | "unattested";
  /** Owner-facing CLI recovery instructions; never send checkout paths to the browser. */
  readonly detail: string;
} | undefined> {
  const { attestation } = await readBuildAttestation(checkout);
  if (attestation.state === "attested") return undefined;
  const reason = attestation.state === "unattested" && attestation.reason === "building" ? "building" : "unattested";
  if (reason === "building") {
    return { reason, detail: `a build lock is held in ${checkout}; the updater is built from it. Wait for that build to finish, then run \`mono-agent update\` again. If no build is running (the lock outlived an interrupted build), remove .mono-agent-build.lock from the checkout, run \`pnpm install --frozen-lockfile && pnpm run build\` there, then \`mono-agent update\` again.` };
  }
  return { reason, detail: `the checkout's build is not attested (a build or an earlier update did not finish); the updater is built from it. Run \`pnpm install --frozen-lockfile && pnpm run build\` in ${checkout}, then \`mono-agent update\` again.` };
}

function parseBuildMarkerText(text: string): BuildAttestation | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).length !== MARKER_KEYS.length || !MARKER_KEYS.every((key) => Object.hasOwn(record, key))) {
    return undefined;
  }
  const completedAt = record.completedAt;
  if (record.schemaVersion !== 2
    || typeof record.gitSha !== "string" || !/^[0-9a-f]{40,64}$/u.test(record.gitSha)
    || typeof completedAt !== "string" || !Number.isFinite(Date.parse(completedAt))
    || new Date(Date.parse(completedAt)).toISOString() !== completedAt
    || typeof record.nodeVersion !== "string" || !/^\d+\.\d+\.\d+$/u.test(record.nodeVersion)
    || typeof record.nodeAbi !== "string" || !/^\d+$/u.test(record.nodeAbi)
    || (record.sourceState !== "clean" && record.sourceState !== "dirty")
    || typeof record.outputDigest !== "string" || !/^[0-9a-f]{64}$/u.test(record.outputDigest)
    || typeof record.dependencyDigest !== "string" || !/^[0-9a-f]{64}$/u.test(record.dependencyDigest)) {
    return undefined;
  }
  // The producer writes exactly JSON.stringify(marker) + "\n" in key order.
  const canonical = `${JSON.stringify(Object.fromEntries(MARKER_KEYS.map((key) => [key, record[key]])))}\n`;
  if (text !== canonical) return undefined;
  return { state: "attested", commit: record.gitSha, sourceState: record.sourceState, completedAt };
}

async function readJsonObject(path: string): Promise<Record<string, unknown> | undefined> {
  let handle;
  try {
    handle = await open(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    const details = await handle.stat();
    if (!details.isFile() || details.size > MAX_MANIFEST_BYTES) return undefined;
    const bytes = Buffer.alloc(details.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const current = await lstat(path);
    if (offset !== details.size || current.dev !== details.dev || current.ino !== details.ino
      || current.size !== details.size || current.mtimeMs !== details.mtimeMs || current.ctimeMs !== details.ctimeMs) return undefined;
    const value = JSON.parse(bytes.subarray(0, offset).toString("utf8")) as unknown;
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function isRegularFile(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isFile();
  } catch {
    return false;
  }
}

async function pathPresent(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    return (error as { code?: unknown }).code !== "ENOENT"; // Unknown lock state is unsafe.
  }
}

async function canonicalOrLexical(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return resolve(path);
  }
}
