import { constants as fsConstants } from "node:fs";
import { lstat, open, readFile, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import type { GitRunner } from "./git.js";
import type { BuildAttestation, InstallSummary } from "./types.js";
import { APP_PACKAGE_NAME } from "./upstream.js";
import { isExactSemver } from "./semver.js";

/**
 * Install detection from the running CLI's own package location. Nothing here
 * consults PATH, request input or command arguments: the package root is the
 * directory that contains this module's package.json.
 */

export interface DetectedInstall {
  readonly kind: "existing-checkout" | "npm-install" | "unsupported";
  readonly packageRoot: string;
  /** Canonical `dist/cli.js` of this install (the controller CLI services record). */
  readonly cliPath: string;
  readonly packageVersion: string | null;
  /** Canonical repository root, for a source checkout. */
  readonly checkoutRoot?: string;
  readonly build: BuildAttestation;
  readonly unsupportedReason?: string;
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

export async function detectInstall(packageRootInput: string, git: GitRunner | undefined): Promise<DetectedInstall> {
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
    return { ...base, kind: "existing-checkout", checkoutRoot: candidate, build: await readBuildAttestation(candidate) };
  }
  return unsupported("the running CLI is neither a source checkout nor an npm installation");
}

export function installSummary(install: DetectedInstall): InstallSummary {
  return {
    sourceKind: install.kind === "unsupported" ? "unsupported" : install.kind,
    packageVersion: install.packageVersion,
    build: install.build,
  };
}

/**
 * Read `.mono-agent-build.json` with the rules of scripts/lib/build-provenance.mjs:
 * no in-progress build lock, a single-link owner-only regular file, an exact
 * key set and canonical serialization. Any other state is unattested.
 */
async function readBuildAttestation(repoRoot: string): Promise<BuildAttestation> {
  if (await pathPresent(join(repoRoot, BUILD_LOCK_FILENAME))) return { state: "unattested", reason: "unsafe" };
  const markerPath = join(repoRoot, BUILD_MARKER_FILENAME);
  let handle;
  try {
    handle = await open(markerPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  } catch (error) {
    return { state: "unattested", reason: (error as { code?: unknown }).code === "ENOENT" ? "missing" : "unsafe" };
  }
  try {
    const before = await handle.stat({ bigint: true });
    const uid = typeof process.getuid === "function" ? BigInt(process.getuid()) : undefined;
    if (!before.isFile() || before.nlink !== 1n || before.size <= 0n || before.size > BigInt(MAX_BUILD_MARKER_BYTES)
      || (before.mode & 0o077n) !== 0n || (uid !== undefined && before.uid !== uid)) {
      return { state: "unattested", reason: "unsafe" };
    }
    const text = await handle.readFile("utf8");
    const after = await lstat(markerPath, { bigint: true });
    if (after.ino !== before.ino || after.dev !== before.dev || after.size !== before.size
      || after.mtimeNs !== before.mtimeNs) {
      return { state: "unattested", reason: "unsafe" };
    }
    return parseBuildMarkerText(text) ?? { state: "unattested", reason: "malformed" };
  } catch {
    return { state: "unattested", reason: "unsafe" };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

const MARKER_KEYS = [
  "schemaVersion", "gitSha", "completedAt", "nodeVersion", "nodeAbi", "sourceState", "outputDigest", "dependencyDigest",
] as const;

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
  try {
    const details = await lstat(path);
    if (!details.isFile() || details.size > MAX_MANIFEST_BYTES) return undefined;
    const value = JSON.parse(await readFile(path, "utf8")) as unknown;
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  } catch {
    return undefined;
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
  } catch {
    return false;
  }
}

async function canonicalOrLexical(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return resolve(path);
  }
}
