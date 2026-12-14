import type { BigIntStats } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import type { WebStableExtensionHost } from "@mono-agent/web";

import { accountHomeDirectory } from "../../host/account-home.js";
import { activeFixtureAccountScope } from "../../host/fixture-account-home.js";
import { verifyRuntimeProvenance, type RuntimeMarker } from "../../provenance/runtime-provenance.js";
import { isLauncherRuntimePaths } from "../launchd/launcher-paths.js";
import { closureExtensionFiles } from "../managed-runtime/closure-extension-files.js";
import { readWebRecordBinding } from "../update/host-update.js";
import { createLaunchctlPrinter, servingConsoleMatchesRecord, type LaunchctlPrinter, type WebRecordBinding } from "../update/inventory.js";

/**
 * Who may publish the stable "mono-agent for Chrome" folder, and what. The
 * managed macOS console hands `@mono-agent/web` this host
 * ({@link managedChromeExtensionHost}); the console asks it once, after it
 * listens and its ingress is up, with its own liveness as the lease. macOS
 * only: Linux keeps the manual download until a systemd equivalent of every
 * check below exists.
 *
 * Prepared once, it pins the running managed runtime: this very app package
 * is a verified managed closure (`verifyRuntimeProvenance`), the process runs
 * that runtime's CLI, and the extension bytes are read from the closure's own
 * `@mono-agent/web` and checked against its pinned closure manifest. It then
 * answers the publisher's `confirm()` before every change, each time afresh
 * and never from a cache: the web state lease is still held, the runtime
 * (root, marker, closure manifest) is unchanged, and launchd's loaded console
 * is this process, running exactly what a freshly read service record
 * publishes. Nothing here reads the environment, configuration or a request
 * for a path; the fixture account home never gets an authority.
 */

export type ManagedChromeExtensionRefusal =
  | "unsupported_platform"
  | "fixture_scope"
  | "unsafe_home"
  | "lease_not_held"
  | "runtime_unverified"
  | "not_serving_console"
  | "source_unverified";

/** The host's authority as `@mono-agent/web` takes it; the console adds its own synchronous liveness for the publisher. */
export interface ManagedChromeExtensionAuthority {
  readonly home: string;
  confirm(): Promise<void>;
}

export type ManagedChromeExtensionPreparation =
  | {
    readonly ok: true;
    readonly authority: ManagedChromeExtensionAuthority;
    /** The verified extension build, by file name: the publisher's input, never re-read from a path. */
    readonly files: ReadonlyMap<string, Buffer>;
  }
  | { readonly ok: false; readonly reason: ManagedChromeExtensionRefusal };

/** Everything the authority reads about its process and host; production values come only from {@link managedChromeExtensionDeps}. */
export interface ManagedChromeExtensionDeps {
  readonly platform: NodeJS.Platform;
  readonly uid: number;
  readonly pid: number;
  readonly execPath: string;
  /** The CLI this process runs (`process.argv[1]`). */
  readonly cliPath: string | undefined;
  /** Whether the internal fixture account home is active (never an authority then). */
  readonly fixtureScope: () => boolean;
  readonly home: string;
  /** The running `@mono-agent/app` package root. */
  readonly appPackageRoot: string;
  /** The `@mono-agent/web` entry module the running app resolves (asked once, while preparing). */
  readonly webEntry: () => string;
  /** The console's own liveness from `@mono-agent/web`: its state lease held, listening, not stopping. */
  readonly lease: { held(): boolean };
  readonly launchctl: LaunchctlPrinter;
  readonly readRecord: (home: string) => Promise<WebRecordBinding | undefined>;
  readonly serving: typeof servingConsoleMatchesRecord;
  readonly provenance: (appPackageRoot: string) => Promise<RuntimeMarker | undefined>;
}

/** The production inputs: this process, this package, the account home. */
export function managedChromeExtensionDeps(lease: { held(): boolean }): ManagedChromeExtensionDeps {
  return {
    platform: process.platform,
    uid: typeof process.getuid === "function" ? process.getuid() : -1,
    pid: process.pid,
    execPath: process.execPath,
    cliPath: process.argv[1],
    fixtureScope: () => activeFixtureAccountScope() !== undefined,
    // The logged-in account's home (a fixture scope is refused above, never used).
    home: accountHomeDirectory(),
    // dist/service/web/<this>.js → the package root.
    appPackageRoot: resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", ".."),
    webEntry: runningWebEntry,
    lease,
    launchctl: createLaunchctlPrinter(),
    readRecord: readWebRecordBinding,
    serving: servingConsoleMatchesRecord,
    provenance: async (appPackageRoot) => await verifyRuntimeProvenance(appPackageRoot),
  };
}

/**
 * The managed macOS console's stable-folder host for `@mono-agent/web`: each
 * console start prepares once, with the console's own liveness (its lease
 * held, listening, not stopping) as the lease. Constructing it does no I/O.
 */
export function managedChromeExtensionHost(): WebStableExtensionHost {
  return {
    prepare: async (console) => await prepareManagedChromeExtensionPublication(managedChromeExtensionDeps(console)),
  };
}

/** The `@mono-agent/web` entry module this package resolves, exactly as Node's resolver does for the running app. */
export function runningWebEntry(): string {
  return fileURLToPath(import.meta.resolve("@mono-agent/web"));
}

class Refused extends Error {
  constructor(readonly reason: ManagedChromeExtensionRefusal) {
    super(reason);
    this.name = "ManagedChromeExtensionRefused";
  }
}

const refuse = (reason: ManagedChromeExtensionRefusal): never => { throw new Refused(reason); };

/** What a change to the runtime would change: its root, its marker, its closure manifest. */
interface RuntimePin {
  readonly root: string;
  readonly marker: string;
  readonly manifest: string;
}

const statPin = (info: BigIntStats): string =>
  [info.dev, info.ino, info.mode, info.uid, info.nlink, info.size, info.mtimeNs, info.ctimeNs].map(String).join(":");

async function runtimePin(installRoot: string): Promise<RuntimePin> {
  const [root, marker, manifest] = await Promise.all([
    lstat(installRoot, { bigint: true }),
    lstat(join(installRoot, ".mono-agent-runtime.json"), { bigint: true }),
    lstat(join(installRoot, ".mono-agent-closure.json"), { bigint: true }),
  ]);
  if (!root.isDirectory() || !marker.isFile() || !manifest.isFile()) throw new Error("runtime layout");
  return { root: statPin(root), marker: statPin(marker), manifest: statPin(manifest) };
}

const samePin = (left: RuntimePin, right: RuntimePin): boolean =>
  left.root === right.root && left.marker === right.marker && left.manifest === right.manifest;

async function canonical(path: string | undefined): Promise<string | undefined> {
  if (typeof path !== "string" || !isAbsolute(path)) return undefined;
  try {
    return await realpath(path);
  } catch {
    return undefined;
  }
}

/**
 * Prepare the managed console's publication authority and verified source,
 * or say why there is none. Call once, after the console bound its listener
 * and passed readiness.
 */
export async function prepareManagedChromeExtensionPublication(deps: ManagedChromeExtensionDeps): Promise<ManagedChromeExtensionPreparation> {
  try {
    return await prepare(deps);
  } catch (error) {
    return { ok: false, reason: error instanceof Refused ? error.reason : "runtime_unverified" };
  }
}

async function prepare(deps: ManagedChromeExtensionDeps): Promise<ManagedChromeExtensionPreparation> {
  if (deps.platform !== "darwin") refuse("unsupported_platform");
  let fixture = true;
  try {
    fixture = deps.fixtureScope();
  } catch {
    fixture = true;
  }
  if (fixture) refuse("fixture_scope");
  if (!Number.isSafeInteger(deps.uid) || deps.uid < 0) refuse("unsupported_platform");
  const home = deps.home;
  if (!isAbsolute(home) || resolve(home) !== home || await canonical(home) !== home) refuse("unsafe_home");
  if (!deps.lease.held()) refuse("lease_not_held");

  // This package is the CLI's package, at the managed runtime's canonical place.
  const packageRoot = deps.appPackageRoot;
  if (!isAbsolute(packageRoot) || resolve(packageRoot) !== packageRoot || await canonical(packageRoot) !== packageRoot) refuse("runtime_unverified");
  const cli = join(packageRoot, "dist", "cli.js");
  const node = await canonical(deps.execPath);
  if (await canonical(deps.cliPath) !== cli || node === undefined || !isLauncherRuntimePaths(home, node, cli)) refuse("runtime_unverified");
  const installRoot = dirname(dirname(dirname(packageRoot)));

  // The provenance verified is the runtime pinned: nothing changed while it was verified.
  const before = await runtimePin(installRoot).catch(() => refuse("runtime_unverified"));
  const marker = await deps.provenance(packageRoot);
  if (marker === undefined) refuse("runtime_unverified");
  const pinned = await runtimePin(installRoot).catch(() => refuse("runtime_unverified"));
  if (!samePin(before, pinned)) refuse("runtime_unverified");

  const authority: ManagedChromeExtensionAuthority = {
    home,
    confirm: async () => {
      // Each answer is fresh; any failure is a refusal, never a retry here.
      if (!await live(deps, home, installRoot, cli, node!, pinned)) throw new Error("The Chrome extension publication authority is lost.");
    },
  };
  if (!await live(deps, home, installRoot, cli, node!, pinned)) refuse("not_serving_console");

  let files: ReadonlyMap<string, Buffer>;
  try {
    files = await closureExtensionFiles({ installRoot, closureManifestSha256: marker!.closureManifestSha256, webEntry: deps.webEntry() });
  } catch {
    return refuse("source_unverified");
  }
  const after = await runtimePin(installRoot).catch(() => refuse("runtime_unverified"));
  if (!samePin(pinned, after)) refuse("runtime_unverified");
  return { ok: true, authority, files };
}

/**
 * One fresh, bounded answer: the lease is held (before and after the reads),
 * the pinned runtime is unchanged, and launchd's loaded console is this
 * process running exactly what the service record, read now, publishes.
 */
async function live(deps: ManagedChromeExtensionDeps, home: string, installRoot: string, cli: string, node: string, pinned: RuntimePin): Promise<boolean> {
  try {
    if (!deps.lease.held()) return false;
    if (!samePin(pinned, await runtimePin(installRoot))) return false;
    const record = await deps.readRecord(home);
    if (record?.controllerCli === undefined || record.runtimeCli === undefined || record.runtimeNode === undefined) return false;
    if (await canonical(record.runtimeCli) !== cli || await canonical(record.runtimeNode) !== node) return false;
    const serving = await deps.serving({
      launchctl: deps.launchctl,
      uid: deps.uid,
      homeDir: home,
      record,
      self: { pid: deps.pid, node: deps.execPath, cli: deps.cliPath },
    });
    return serving === "match" && deps.lease.held();
  } catch {
    return false;
  }
}
