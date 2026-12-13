import { createHash } from "node:crypto";
import { constants as fsConstants, type BigIntStats } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import process from "node:process";

import { accountHomeDirectory } from "../../host/account-home.js";
import { MANAGED_LAUNCHD_MAINTENANCE_ENTRY_FILE } from "../launchd/launchd-maintenance-command.js";
import { decodeManagedRuntimeLaunchProof } from "./managed-runtime-launch-proof.js";
// Constants only (types.ts has type-only imports): nothing heavy loads before verification.
import { AGENT_RUNTIME_NAMESPACE } from "./types.js";
import type { ManagedRuntimeNamespace } from "./types.js";

const MAX_ENTRY_BYTES = 2 * 1024 * 1024;
const MAX_MARKER_BYTES = 16 * 1024;
const MAX_CLOSURE_MANIFEST_BYTES = 64 * 1024 * 1024;

interface MaintenanceRuntimeMarker {
  readonly schema: "mono-agent.managed-runtime.v4" | "mono-agent.managed-runtime.v5";
  readonly packageName: "@mono-agent/agent-app";
  readonly packageVersion: string;
  readonly cliSha256: string;
  readonly sourceClosureSha256: string;
  readonly nodeAbi: string;
  readonly platform: string;
  readonly arch: string;
  readonly closureManifestSha256: string;
  readonly executionProofSha256: string;
  readonly reuseProofSha256?: string;
  readonly installedAt: string;
}

interface MaintenanceEntrypointProof {
  readonly currentEntrypointPath: string;
  readonly launchProof: string;
  readonly homeDir?: string;
}

/** Verify the lightweight executable against the worker's private runtime proof. */
export async function verifyManagedRuntimeMaintenanceEntrypoint(input: MaintenanceEntrypointProof): Promise<void> {
  await readVerifiedMaintenanceEntrypoint(input);
}

/** Read only the declaration in the exact entry bytes authenticated by a loaded helper's proof. */
export async function readManagedRuntimeUpdateCapabilities(
  input: MaintenanceEntrypointProof & { readonly signal?: AbortSignal; readonly controllerCliPath?: string },
): Promise<readonly string[]> {
  const entry = await readVerifiedMaintenanceEntrypoint(input, input.signal, input.controllerCliPath);
  input.signal?.throwIfAborted();
  const declarations = [...entry.toString("utf8").matchAll(/^\/\/ mono-agent-runtime-update-capabilities: (.*)$/gmu)];
  if (declarations.length === 0) return [];
  const list = declarations[0]?.[1];
  if (declarations.length !== 1 || list === undefined
    || !/^[a-z0-9]+(?:-[a-z0-9]+)+(?: [a-z0-9]+(?:-[a-z0-9]+)+)*$/u.test(list)) {
    throw new Error("The managed runtime update capability declaration is malformed.");
  }
  return list.split(" ");
}

async function readVerifiedMaintenanceEntrypoint(input: MaintenanceEntrypointProof, signal?: AbortSignal, controllerCliPath?: string): Promise<Buffer> {
  signal?.throwIfAborted();
  const proof = decodeManagedRuntimeLaunchProof(input.launchProof);
  return (await readVerifiedClosureEntrypoint({
    entryFile: MANAGED_LAUNCHD_MAINTENANCE_ENTRY_FILE,
    entrySha256: proof.maintenanceEntrySha256,
    markerSha256: proof.markerSha256,
    installedAt: proof.installedAt,
    currentEntrypointPath: input.currentEntrypointPath,
    ...(input.homeDir === undefined ? {} : { homeDir: input.homeDir }),
    ...(controllerCliPath === undefined ? {} : { controllerCliPath }),
    label: "launchd maintenance entry",
  }, signal)).entry;
}

/** One dedicated entrypoint authenticated against the canonical managed runtime closure. */
export interface ClosureEntrypointProof {
  /** File name under the closure's `dist/`; each entry has its own proof. */
  readonly entryFile: string;
  readonly entrySha256: string;
  readonly markerSha256: string;
  readonly installedAt: string;
  readonly currentEntrypointPath: string;
  readonly homeDir?: string;
  /**
   * The CLI a loaded maintenance helper runs as its controller. When it is not
   * the closure's own CLI it must be the app-owned package source pinned by the
   * runtime's finalized reuse proof.
   */
  readonly controllerCliPath?: string;
  /** Human label for refusal messages. */
  readonly label: string;
  /**
   * Fixed runtime namespaces the closure may live in (default: only
   * `agent-app`, the namespace services and their helpers are pinned to).
   */
  readonly namespaces?: readonly ManagedRuntimeNamespace[];
}

/**
 * Verify a dedicated entrypoint inside the canonical immutable managed runtime
 * closure: canonical layout and private ancestry, the marker and entry bytes
 * named by the caller's proof, the marker's CLI and closure-manifest
 * fingerprints, and stability of all four files across the reads.
 */
export async function readVerifiedClosureEntrypoint(
  proof: ClosureEntrypointProof,
  signal?: AbortSignal,
): Promise<{ readonly entry: Buffer; readonly manifest: Buffer; readonly installRoot: string }> {
  signal?.throwIfAborted();
  const input = proof;
  const controllerCliPath = proof.controllerCliPath;
  if (!/^[a-z0-9][a-z0-9-]*\.js$/u.test(proof.entryFile) || !/^[0-9a-f]{64}$/u.test(proof.entrySha256)) {
    throw new Error(`The ${proof.label} proof names an invalid entrypoint.`);
  }
  const entryPath = resolve(input.currentEntrypointPath);
  const home = resolve(input.homeDir ?? accountHomeDirectory());
  const packageRoot = dirname(dirname(entryPath));
  const installRoot = dirname(dirname(dirname(packageRoot)));
  const expectedPackageRoot = join(installRoot, "node_modules", "@mono-agent", "app");
  if (!isAbsolute(input.currentEntrypointPath)
    || entryPath !== join(expectedPackageRoot, "dist", proof.entryFile)
    || packageRoot !== expectedPackageRoot) {
    throw new Error(`The ${proof.label} is outside its canonical managed runtime closure.`);
  }

  const runtimesRoot = join(home, ".mono-agent", "runtimes");
  const namespace = (proof.namespaces ?? [AGENT_RUNTIME_NAMESPACE])
    .find((candidate) => installRoot.startsWith(`${join(runtimesRoot, candidate)}${sep}`));
  const runtimeRoot = join(runtimesRoot, namespace ?? AGENT_RUNTIME_NAMESPACE);
  const installRelative = relative(runtimeRoot, installRoot);
  const segments = installRelative.split(sep);
  if (namespace === undefined
    || installRelative.length === 0
    || installRelative === ".."
    || installRelative.startsWith(`..${sep}`)
    || isAbsolute(installRelative)
    || segments.length !== 3
    || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(segments[0] ?? "")
    || !/^[0-9A-Za-z._-]+$/u.test(segments[1] ?? "")
    || !/^[0-9a-f]{64}-[0-9a-f]{64}$/u.test(segments[2] ?? "")) {
    throw new Error(`The ${proof.label} has an invalid managed runtime layout.`);
  }
  await verifyPrivateAncestors(home, installRoot, signal);
  await verifyManagedPackageDirectories(installRoot, packageRoot, signal);

  const markerPath = join(installRoot, ".mono-agent-runtime.json");
  const markerInitial = await readStableFile(markerPath, MAX_MARKER_BYTES, true, signal);
  const entryInitial = await readStableFile(entryPath, MAX_ENTRY_BYTES, false, signal);
  if (sha256(markerInitial.bytes) !== proof.markerSha256
    || sha256(entryInitial.bytes) !== proof.entrySha256) {
    throw new Error(`The ${proof.label} does not match its managed runtime launch proof.`);
  }
  let markerValue: unknown;
  try {
    markerValue = JSON.parse(markerInitial.bytes.toString("utf8")) as unknown;
  } catch {
    throw new Error("The managed runtime marker is not valid JSON.");
  }
  const marker = maintenanceRuntimeMarkerFromJson(markerValue);
  if (marker === undefined || marker.installedAt !== proof.installedAt) {
    throw new Error(`The ${proof.label} proof does not match its runtime marker.`);
  }
  const expectedInstallRoot = join(
    runtimeRoot,
    marker.packageVersion,
    `${safeSegment(marker.platform)}-${safeSegment(marker.arch)}-abi-${safeSegment(marker.nodeAbi)}`,
    `${marker.cliSha256}-${marker.sourceClosureSha256}`,
  );
  if (installRoot !== expectedInstallRoot) {
    throw new Error(`The ${proof.label} does not match its marker's canonical runtime identity.`);
  }

  const cliPath = join(packageRoot, "dist", "cli.js");
  if (controllerCliPath !== undefined && controllerCliPath !== cliPath) {
    // The marker is authenticated by the loaded worker's proof. Its finalized
    // reuse-proof digest binds the original app-owned package source rather
    // than letting observed helper argv choose a new controller source.
    const sourcePath = join(dirname(installRoot), ".reuse-proofs", `${segments[2]}.json`);
    const sourceDir = await lstat(dirname(sourcePath), { bigint: true });
    if (!sourceDir.isDirectory() || sourceDir.isSymbolicLink() || !currentUserOwns(sourceDir) || (sourceDir.mode & 0o077n) !== 0n) {
      throw new Error("The managed runtime source proof directory is unsafe.");
    }
    const source = await readStableFile(sourcePath, MAX_CLOSURE_MANIFEST_BYTES, true, signal);
    if (marker.reuseProofSha256 !== sha256(source.bytes)) {
      throw new Error("The managed maintenance controller does not match the pinned runtime source.");
    }
    const value: unknown = JSON.parse(source.bytes.toString("utf8"));
    if (!isRecord(value)
      || value.schema !== "mono-agent.managed-runtime-reuse-proof.v1" || typeof value.packageSource !== "string"
      || !isAbsolute(value.packageSource) || resolve(value.packageSource) !== value.packageSource
      || controllerCliPath !== join(value.packageSource, "dist", "cli.js")
      || !(await lstat(controllerCliPath)).isFile() || await realpath(controllerCliPath) !== controllerCliPath) {
      throw new Error("The managed maintenance controller does not match the pinned runtime source.");
    }
  }
  const manifestPath = join(installRoot, ".mono-agent-closure.json");
  const [cliInitial, manifestInitial] = await Promise.all([
    readStableFile(cliPath, MAX_ENTRY_BYTES, false, signal),
    readStableFile(manifestPath, MAX_CLOSURE_MANIFEST_BYTES, true, signal),
  ]);
  signal?.throwIfAborted();
  if (sha256(cliInitial.bytes) !== marker.cliSha256
    || sha256(manifestInitial.bytes) !== marker.closureManifestSha256) {
    throw new Error(`The ${proof.label} closure fingerprints do not match its runtime marker.`);
  }
  let manifest: unknown;
  try {
    manifest = JSON.parse(manifestInitial.bytes.toString("utf8")) as unknown;
  } catch {
    throw new Error("The managed runtime closure manifest is not valid JSON.");
  }
  if (!isRecord(manifest)
    || manifest.schema !== "mono-agent.execution-closure.v1"
    || !Array.isArray(manifest.entries)) {
    throw new Error("The managed runtime closure manifest is malformed.");
  }

  const [markerFinal, entryFinal, cliFinal, manifestFinal] = await Promise.all([
    readStableFile(markerPath, MAX_MARKER_BYTES, true, signal),
    readStableFile(entryPath, MAX_ENTRY_BYTES, false, signal),
    readStableFile(cliPath, MAX_ENTRY_BYTES, false, signal),
    readStableFile(manifestPath, MAX_CLOSURE_MANIFEST_BYTES, true, signal),
  ]);
  signal?.throwIfAborted();
  if (!markerFinal.bytes.equals(markerInitial.bytes)
    || !entryFinal.bytes.equals(entryInitial.bytes)
    || !cliFinal.bytes.equals(cliInitial.bytes)
    || !manifestFinal.bytes.equals(manifestInitial.bytes)
    || !sameStats(markerFinal.stats, markerInitial.stats)
    || !sameStats(entryFinal.stats, entryInitial.stats)
    || !sameStats(cliFinal.stats, cliInitial.stats)
    || !sameStats(manifestFinal.stats, manifestInitial.stats)) {
    throw new Error(proof.entryFile === MANAGED_LAUNCHD_MAINTENANCE_ENTRY_FILE
      ? "The managed runtime maintenance entry changed during launch attestation."
      : `The ${proof.label} changed during launch attestation.`);
  }
  return { entry: entryFinal.bytes, manifest: manifestFinal.bytes, installRoot };
}

async function verifyManagedPackageDirectories(installRoot: string, packageRoot: string, signal?: AbortSignal): Promise<void> {
  for (const path of [
    join(installRoot, "node_modules"),
    join(installRoot, "node_modules", "@mono-agent"),
    packageRoot,
    join(packageRoot, "dist"),
  ]) {
    signal?.throwIfAborted();
    const details = await lstat(path, { bigint: true });
    if (!details.isDirectory() || details.isSymbolicLink() || !currentUserOwns(details)) {
      throw new Error(`Managed runtime package ancestor ${path} is unsafe.`);
    }
  }
}

async function verifyPrivateAncestors(home: string, installRoot: string, signal?: AbortSignal): Promise<void> {
  const base = join(home, ".mono-agent");
  const pathRelative = relative(base, installRoot);
  if (pathRelative.length === 0
    || pathRelative === ".."
    || pathRelative.startsWith(`..${sep}`)
    || isAbsolute(pathRelative)) {
    throw new Error("The managed runtime maintenance entry has unsafe ancestry.");
  }
  const paths = [base];
  for (const segment of pathRelative.split(sep)) paths.push(join(paths.at(-1)!, segment));
  for (const path of paths) {
    signal?.throwIfAborted();
    const details = await lstat(path, { bigint: true });
    if (!details.isDirectory()
      || details.isSymbolicLink()
      || !currentUserOwns(details)
      || (details.mode & 0o077n) !== 0n) {
      throw new Error(`Managed runtime ancestor ${path} is not owner-private.`);
    }
  }
}

/** A closure file read with the entrypoint rules: no symlink, regular, bounded, unchanged while read. */
export async function readBoundedClosureFile(path: string): Promise<Buffer> {
  return (await readStableFile(path, MAX_ENTRY_BYTES, false)).bytes;
}

async function readStableFile(
  path: string,
  maxBytes: number,
  ownerOnly: boolean,
  signal?: AbortSignal,
): Promise<{ readonly bytes: Buffer; readonly stats: BigIntStats }> {
  signal?.throwIfAborted();
  const handle = await open(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  try {
    signal?.throwIfAborted();
    const before = await handle.stat({ bigint: true });
    assertSafeFile(before, path, maxBytes, ownerOnly);
    // Inventory can cancel between bounded reads; FileHandle.readFile does not
    // accept an AbortSignal. Keep the helper startup path unchanged.
    let bytes: Buffer;
    if (signal === undefined) {
      bytes = await handle.readFile();
    } else {
      bytes = Buffer.alloc(Number(before.size));
      for (let offset = 0; offset < bytes.length;) {
        signal.throwIfAborted();
        const { bytesRead } = await handle.read(bytes, offset, Math.min(bytes.length - offset, 256 * 1024), offset);
        if (bytesRead === 0) throw new Error(`Managed runtime file ${path} ended during a bounded read.`);
        offset += bytesRead;
      }
      signal.throwIfAborted();
    }
    const [after, named] = await Promise.all([
      handle.stat({ bigint: true }),
      lstat(path, { bigint: true }),
    ]);
    assertSafeFile(after, path, maxBytes, ownerOnly);
    assertSafeFile(named, path, maxBytes, ownerOnly);
    if (!sameStats(before, after) || !sameStats(before, named) || bytes.length !== Number(before.size)) {
      throw new Error(`Managed runtime file ${path} changed while it was read.`);
    }
    return { bytes, stats: before };
  } finally {
    await handle.close();
  }
}

function assertSafeFile(details: BigIntStats, path: string, maxBytes: number, ownerOnly: boolean): void {
  if (!details.isFile()
    || details.isSymbolicLink()
    || details.nlink !== 1n
    || details.size < 1n
    || details.size > BigInt(maxBytes)
    || !currentUserOwns(details)
    || (ownerOnly && (details.mode & 0o077n) !== 0n)) {
    throw new Error(`Managed runtime file ${path} is unsafe.`);
  }
}

function currentUserOwns(details: BigIntStats): boolean {
  return typeof process.getuid !== "function" || details.uid === BigInt(process.getuid());
}

function sameStats(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev
    && left.ino === right.ino
    && left.nlink === right.nlink
    && left.mode === right.mode
    && left.size === right.size
    && left.mtimeNs === right.mtimeNs
    && left.ctimeNs === right.ctimeNs;
}

function sha256(value: Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSha256(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
}

function maintenanceRuntimeMarkerFromJson(value: unknown): MaintenanceRuntimeMarker | undefined {
  if (!isRecord(value)) return undefined;
  const commonKeys = [
    "schema",
    "packageName",
    "packageVersion",
    "cliSha256",
    "sourceClosureSha256",
    "nodeAbi",
    "platform",
    "arch",
    "closureManifestSha256",
    "executionProofSha256",
    "installedAt",
  ];
  const exactKeys = value.schema === "mono-agent.managed-runtime.v5"
    ? [...commonKeys, "reuseProofSha256"]
    : commonKeys;
  const installedAtMs = typeof value.installedAt === "string" ? Date.parse(value.installedAt) : Number.NaN;
  if (Object.keys(value).length !== exactKeys.length
    || !exactKeys.every((key) => Object.hasOwn(value, key))
    || (value.schema !== "mono-agent.managed-runtime.v4" && value.schema !== "mono-agent.managed-runtime.v5")
    || value.packageName !== "@mono-agent/agent-app"
    || typeof value.packageVersion !== "string"
    || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(value.packageVersion)
    || !isSha256(value.cliSha256)
    || !isSha256(value.sourceClosureSha256)
    || typeof value.nodeAbi !== "string"
    || value.nodeAbi.length === 0
    || typeof value.platform !== "string"
    || value.platform.length === 0
    || typeof value.arch !== "string"
    || value.arch.length === 0
    || !isSha256(value.closureManifestSha256)
    || !isSha256(value.executionProofSha256)
    || (value.schema === "mono-agent.managed-runtime.v5" && !isSha256(value.reuseProofSha256))
    || typeof value.installedAt !== "string"
    || !Number.isFinite(installedAtMs)
    || new Date(installedAtMs).toISOString() !== value.installedAt
    || value.installedAt === "1970-01-01T00:00:00.000Z") {
    return undefined;
  }
  return value as unknown as MaintenanceRuntimeMarker;
}

function safeSegment(value: string): string {
  const normalized = value.replace(/[^0-9A-Za-z._-]/gu, "-").replace(/-+/gu, "-");
  if (normalized.length === 0 || normalized === "." || normalized === "..") {
    throw new Error("The managed runtime marker contains an invalid path identity.");
  }
  return normalized;
}
