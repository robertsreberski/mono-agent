import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, resolve, sep } from "node:path";
import process from "node:process";
import { promisify } from "node:util";

import { acquireOwnerPrivateLock } from "../../durable-state/owner-private-lock.js";
import { accountHomeDirectory } from "../../host/account-home.js";
import { packageRootForCli } from "../managed-runtime/layout.js";
import { deriveLaunchdLabel, readLaunchdArguments, readLaunchdField, type LaunchctlResult, type LaunchctlRunner } from "./launchd.js";
import { launcherAbi, launcherIdentifier, launcherInfoPlist, launcherPaths, readPerServiceLauncher,
  readSharedLauncher, sharedLauncherDisplayName, sharedLauncherEntitlementsPlist, sharedLauncherId, sharedLauncherName, sharedLauncherPaths,
  SHARED_LAUNCHER_PRIVACY, WEB_LAUNCHD_LABEL, type LauncherBundlePaths, type LauncherLayout } from "./launcher-paths.js";

const exec = promisify(execFile);
type Identity = { readonly kind: "agent"; readonly configPath: string } | { readonly kind: "web" };

export interface PrepareLaunchdLauncherInput {
  readonly runtimeCliPath: string;
  readonly runtimeNodePath?: string;
  readonly identity: Identity;
  /** Automatic controllers must preserve the published layout, never replace it. */
  readonly preserveLayout?: LauncherLayout;
  /** Replace the prior launch definition, retaining it until the replacement proves ready. */
  readonly migrateFrom?: "legacy" | "bundled-v1";
  /** A stopped web start retains ABI 1 if it has no published definition. */
  readonly reusePerService?: boolean;
  readonly checkRetiredBundle?: boolean;
}

export interface LauncherBundleDeps {
  readonly platform?: NodeJS.Platform;
  readonly home?: string;
  readonly uid?: number;
  readonly codesign?: (args: readonly string[]) => Promise<LaunchctlResult>;
}

export interface LauncherMigration {
  readonly previousExecutable?: string;
}

export interface PreparedLauncher {
  readonly executable: string;
  readonly migration?: LauncherMigration;
  /** Best effort after readiness, including retries on an already-shared job. */
  readonly retire?: (runner: LaunchctlRunner) => Promise<void>;
}

export type PrepareLaunchdLauncher = (input: PrepareLaunchdLauncherInput) => Promise<PreparedLauncher>;

/** Publish independently of the old bundle: a failed restart can restore its
 * definition without moving either identity or changing the old executable. */
export async function prepareLaunchdLauncher(input: PrepareLaunchdLauncherInput, deps: LauncherBundleDeps = {}): Promise<PreparedLauncher> {
  if ((deps.platform ?? process.platform) !== "darwin") throw new Error("App bundle provisioning requires macOS.");
  const uid = deps.uid ?? process.getuid?.();
  if (uid === undefined) throw new Error("App bundle provisioning requires a numeric account id.");
  const home = deps.home ?? accountHomeDirectory();
  const configPath = input.identity.kind === "agent" ? input.identity.configPath : undefined;
  if (configPath !== undefined && (!isAbsolute(configPath) || resolve(configPath) !== configPath
    || /[\u0000-\u001f\u007f]/u.test(configPath))) throw new Error("A managed app bundle requires a canonical agent config path.");
  const label = configPath === undefined ? WEB_LAUNCHD_LABEL : deriveLaunchdLabel(configPath);
  const destination = sharedLauncherPaths(home);
  const codesign = deps.codesign ?? runCodesign;
  try {
    if (await realpath(home) !== home) throw new Error("The account home must use its canonical filesystem path");
    if (input.runtimeCliPath.includes("=") || input.runtimeNodePath?.includes("=") === true) {
      throw new Error("Managed Node and runtime paths cannot contain '='; use an installation path without '=' before restarting");
    }
    await ownerDirectory(home, uid, false);
    // Only consult the retired layout if it is relevant for preservation or cleanup.
    const old = input.preserveLayout === "bundled-v1" || input.reusePerService === true || input.migrateFrom === "bundled-v1"
      ? readPerServiceLauncher(home, label, configPath, uid) : undefined;
    if (input.preserveLayout === "bundled-v1" || (input.reusePerService === true && old !== undefined)) {
      if (old === undefined) throw new Error("The published per-service launcher is missing");
      await verifyBundle(old, uid, launcherIdentifier(configPath), configPath, codesign);
      return { executable: old.executable };
    }
    if (input.migrateFrom === "bundled-v1" && old === undefined) throw new Error("The previous per-service launcher is missing");
    if (old !== undefined) await verifyBundle(old, uid, launcherIdentifier(configPath), configPath, codesign);

    const installed = readSharedLauncher(home, uid);
    if (installed !== undefined) {
      await verifyBundle(installed, uid, sharedLauncherId(), undefined, codesign);
    } else {
      if (input.preserveLayout === "shared") throw new Error("The published shared launcher is missing");
      for (const dir of [dirname(destination.root), destination.root]) {
        await mkdir(dir, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "EEXIST") throw error;
        });
        await ownerDirectory(dir, uid);
      }
      await withPublicationLock(destination.root, async () => {
        const existing = readSharedLauncher(home, uid);
        if (existing === undefined) await createSharedBundle(input.runtimeCliPath, destination, uid, codesign);
        else await verifyBundle(existing, uid, sharedLauncherId(), undefined, codesign);
      });
    }
    return {
      executable: destination.executable,
      ...(input.migrateFrom === undefined ? {} : { migration: {
        ...(old === undefined ? {} : { previousExecutable: old.executable }),
      } }),
      ...(old === undefined && input.checkRetiredBundle !== true && input.migrateFrom !== "legacy" ? {} : {
        retire: async (runner: LaunchctlRunner) => {
          const installed = old ?? readPerServiceLauncher(home, label, configPath, uid);
          if (installed !== undefined) await retirePerServiceLauncher(installed, home, label, configPath, uid, codesign, runner);
        },
      }),
    };
  } catch (error) {
    throw new Error(`Cannot prepare the macOS privacy identity: ${error instanceof Error ? error.message : String(error)}. `
      + "Use a complete managed runtime. Leave existing privacy bundles in place; a replacement can require new grants.", { cause: error });
  }
}

async function withPublicationLock<T>(root: string, operation: () => Promise<T>): Promise<T> {
  const reservation = await acquireOwnerPrivateLock({ path: resolve(root, ".shared-launcher.lock"),
    label: "shared macOS privacy identity", schemaTag: "mono-agent.shared-launcher.v1",
    ownerlessGraceMs: 2000, waitTimeoutMs: 20_000, invalidOwner: "error" });
  if (reservation === undefined) throw new Error("Another service is publishing the shared launcher; retry shortly");
  try { return await operation(); } finally { await reservation.release(); }
}

async function createSharedBundle(runtimeCliPath: string, destination: ReturnType<typeof sharedLauncherPaths>, uid: number,
  codesign: NonNullable<LauncherBundleDeps["codesign"]>): Promise<void> {
  const artifactDir = resolve(packageRootForCli(runtimeCliPath), "resources", "macos-launcher");
  const artifact = resolve(artifactDir, "launcher");
  const source = await lstat(artifact);
  if (!source.isFile() || (source.mode & 0o7022) !== 0 || source.size === 0 || source.size > 1024 * 1024) {
    throw new Error("The prepared runtime is missing its regular launcher artifact.");
  }
  const digestPath = resolve(artifactDir, "SHA256");
  const digestInfo = await lstat(digestPath);
  if (!digestInfo.isFile() || (digestInfo.mode & 0o7022) !== 0 || digestInfo.size !== 75) {
    throw new Error("The prepared runtime has an invalid launcher digest file.");
  }
  const bytes = await readFile(artifact);
  const digest = await readFile(digestPath, "utf8");
  if (digest !== `${createHash("sha256").update(bytes).digest("hex")}  launcher\n`) {
    throw new Error("The prepared runtime launcher digest does not match.");
  }
  const staging = await mkdtemp(resolve(destination.root, ".staging-"));
  try {
    const bundle = resolve(staging, destination.bundleName);
    const contents = resolve(bundle, "Contents");
    const macos = resolve(contents, "MacOS");
    const executable = resolve(macos, sharedLauncherName());
    const entitlements = resolve(staging, "entitlements.plist");
    for (const dir of [bundle, contents, macos]) await mkdir(dir, { mode: 0o700 });
    await writeFile(executable, bytes, { mode: 0o700, flag: "wx" });
    await writeFile(resolve(contents, "Info.plist"), launcherInfoPlist(sharedLauncherId(), sharedLauncherDisplayName(), "shared"), { mode: 0o600, flag: "wx" });
    await writeFile(entitlements, sharedLauncherEntitlementsPlist(), { mode: 0o600, flag: "wx" });
    await sign(codesign, ["--force", "--sign", "-", "--options", "runtime", "--entitlements", entitlements, "--timestamp=none", bundle]);
    await verifyBundle({ ...destination, bundle, executable }, uid, sharedLauncherId(), undefined, codesign);
    await rename(bundle, destination.bundle);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function verifyBundle(paths: LauncherBundlePaths, uid: number, id: string, configPath: string | undefined,
  codesign: NonNullable<LauncherBundleDeps["codesign"]>): Promise<void> {
  const { bundle, executable, layout } = paths;
  const contents = resolve(bundle, "Contents");
  const signature = resolve(contents, "_CodeSignature");
  const resources = resolve(contents, "Resources");
  const hasBinding = layout === "bundled-v1" && configPath !== undefined;
  await exactDirectory(bundle, uid, ["Contents"]);
  await exactDirectory(contents, uid, ["Info.plist", "MacOS", "_CodeSignature", ...(hasBinding ? ["Resources"] : [])]);
  await exactDirectory(dirname(executable), uid, [basename(executable)]);
  // codesign creates its own signature directory and mode under private Contents.
  await exactDirectory(signature, uid, ["CodeResources"], false);
  await verifyFile(resolve(contents, "Info.plist"), uid, false);
  await verifyFile(executable, uid, true);
  await verifyFile(resolve(signature, "CodeResources"), uid, false, false);
  if (hasBinding) {
    await exactDirectory(resources, uid, ["config-path"]);
    const binding = resolve(resources, "config-path");
    await verifyFile(binding, uid, false);
    if (await readFile(binding, "utf8") !== `${configPath}\n`) throw new Error("This launcher was bound to a different config");
  }
  await sign(codesign, ["--verify", "--strict", "--all-architectures", "-R", `=identifier "${id}" and info[CFBundleVersion] = "${launcherAbi(layout)}"`, bundle]);
  for (const arch of ["arm64", "x86_64"]) {
    const display = await sign(codesign, ["--display", "--verbose=4", "--arch", arch, "-r-", bundle]);
    const cdhash = /^CDHash=([a-f0-9]{40})$/mu.exec(display.stderr)?.[1];
    if (!/^CodeDirectory .* flags=0x10002\(adhoc,runtime\) /mu.test(display.stderr) || cdhash === undefined
      || display.stdout.trim() !== `# designated => cdhash H"${cdhash}"`) {
      throw new Error(`The ${arch} signature is not hardened ad-hoc with an implied code-hash requirement`);
    }
    const { stdout } = await sign(codesign, ["--display", "--xml", "--arch", arch, "--entitlements", "-", bundle]);
    if (!matchesResourceEntitlements(stdout, layout)) throw new Error(`The ${arch} signature has unexpected resource entitlements`);
  }
}

function matchesResourceEntitlements(xml: string, layout: LauncherLayout): boolean {
  if (layout === "bundled-v1") return xml.trim() === "";
  const dict = /^<\?xml[^>]+>\s*<!DOCTYPE plist[^>]+>\s*<plist version="1.0">\s*<dict>([\s\S]*?)<\/dict>\s*<\/plist>$/u.exec(xml.trim())?.[1];
  if (dict === undefined) return false;
  const entries = /<key>([a-z.-]+)<\/key>\s*<true\s*\/>/gu;
  return dict.replace(entries, "").trim() === "" && JSON.stringify([...dict.matchAll(entries)].map((hit) => hit[1]).sort())
    === JSON.stringify([...SHARED_LAUNCHER_PRIVACY.entitlements].sort());
}

async function retirePerServiceLauncher(old: LauncherBundlePaths, home: string, label: string, configPath: string | undefined,
  uid: number, codesign: NonNullable<LauncherBundleDeps["codesign"]>, runner: LaunchctlRunner): Promise<void> {
  const { root, directory } = launcherPaths(home, label);
  await withPublicationLock(root, async () => {
    const installed = readPerServiceLauncher(home, label, configPath, uid);
    if (installed?.executable !== old.executable) throw new Error("The per-service launcher changed; keeping it");
    await exactDirectory(directory, uid, [old.bundleName]);
    const priorDir = await lstat(directory);
    const priorExecutable = await lstat(installed.executable);
    await verifyBundle(installed, uid, launcherIdentifier(configPath), configPath, codesign);
    if (!(await perServiceDirectoryIsUnused(runner, uid, directory))) {
      throw new Error("Could not exclude a loaded reference to the old launcher; keeping it");
    }
    const checked = readPerServiceLauncher(home, label, configPath, uid);
    if (checked?.executable !== installed.executable) throw new Error("The per-service launcher changed; keeping it");
    await exactDirectory(directory, uid, [old.bundleName]);
    const currentDir = await lstat(directory);
    const currentExecutable = await lstat(checked.executable);
    if (currentDir.dev !== priorDir.dev || currentDir.ino !== priorDir.ino
      || currentExecutable.dev !== priorExecutable.dev || currentExecutable.ino !== priorExecutable.ino) {
      throw new Error("The per-service launcher changed during reference inspection; keeping it");
    }
    // Remove the canonical directory in one rename, never recursively delete an
    // in-place label tree. The validated private tree is the only thing moved.
    const staging = await mkdtemp(resolve(root, ".retired-"));
    try { await rename(directory, resolve(staging, label)); }
    finally { await rm(staging, { recursive: true, force: true }); }
  });
}

export async function perServiceDirectoryIsUnused(runner: LaunchctlRunner, uid: number, directory: string): Promise<boolean> {
  const domainLabels = async (domain: string) => {
    const result = await runner(["print", domain]);
    const tables = [...result.stdout.matchAll(/^\tservices = \{\n([\s\S]*?)^\t\}/gmu)];
    if (result.code !== 0 || tables.length !== 1) return undefined;
    const labels = tables[0]![1]!.trim().split("\n").filter(Boolean).map((row) =>
      /^\s*(?:[0-9]+|-)\s+(?:-?[0-9]+|-|\([a-z]{2}\))\s+([a-z0-9_.-]+)\s*$/iu.exec(row)?.[1]);
    return labels.every((label) => label !== undefined) && new Set(labels).size === labels.length ? labels.sort() : undefined;
  };
  // A dormant loaded definition can still reference the old app. Examine every
  // job in the account's domains, not only running PIDs or recognized workers.
  try {
    for (const domain of [`gui/${uid}`, `user/${uid}`]) {
      const inspected = new Set<string>();
      let complete = false;
      for (let round = 0; round < 4; round++) {
        const labels = await domainLabels(domain);
        if (labels === undefined || labels.length > 1024) return false;
        const pending = labels.filter((label) => !inspected.has(label));
        if (pending.length === 0) {
          complete = true;
          break;
        }
        for (let i = 0; i < pending.length; i += 16) {
          const batch = pending.slice(i, i + 16);
          const reports = await Promise.all(batch.map((label) => runner(["print", `${domain}/${label}`])));
          for (const [j, report] of reports.entries()) {
            if (report.code !== 0) {
              // A transient GUI application may exit between inventory and
              // inspection. Accept that only once a later inventory omits it.
              if (report.code === 113 || /Could not find service|No such process/iu.test(report.stderr)) continue;
              return false;
            }
            if (report.stdout.includes(`${directory}${sep}`)) return false;
            const operands = [readLaunchdField(report.stdout, "program"), ...(readLaunchdArguments(report.stdout) ?? [])];
            if (operands.some((value) => value !== undefined && isAbsolute(value) && resolve(value).startsWith(`${directory}${sep}`))) return false;
            inspected.add(batch[j]!);
          }
        }
      }
      if (!complete) return false;
    }
    return true;
  } catch { return false; }
}

async function runCodesign(args: readonly string[]): Promise<LaunchctlResult> {
  try {
    return { code: 0, ...await exec("/usr/bin/codesign", args, {
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C" }, timeout: 15_000, maxBuffer: 128 * 1024,
    }) };
  } catch (error) {
    const failed = error as { code?: string | number; stdout?: string; stderr?: string };
    return { code: typeof failed.code === "number" ? failed.code : 1, stdout: failed.stdout ?? "", stderr: failed.stderr ?? "" };
  }
}

async function sign(codesign: NonNullable<LauncherBundleDeps["codesign"]>, args: readonly string[]) {
  const result = await codesign(args);
  if (result.code !== 0) throw new Error(`codesign ${args[0]} failed (${result.code}): ${result.stderr.trim()}`);
  return result;
}

async function ownerDirectory(path: string, uid: number, privateMode = true): Promise<void> {
  const info = await lstat(path);
  if (!info.isDirectory() || info.uid !== uid || (info.mode & (privateMode ? 0o7077 : 0o7022)) !== 0) {
    throw new Error(`Unsafe owner or mode for ${path}`);
  }
}

async function exactDirectory(path: string, uid: number, entries: string[], privateMode = true): Promise<void> {
  await ownerDirectory(path, uid, privateMode);
  if (JSON.stringify((await readdir(path)).sort()) !== JSON.stringify(entries.sort())) throw new Error(`Unexpected files in ${path}`);
}

async function verifyFile(path: string, uid: number, executable: boolean, privateMode = true): Promise<void> {
  const info = await lstat(path);
  if (!info.isFile() || info.uid !== uid || info.nlink !== 1 || info.size === 0 || info.size > 1024 * 1024
    || (info.mode & (privateMode ? 0o7077 : 0o7022)) !== 0 || ((info.mode & 0o100) !== 0) !== executable) {
    throw new Error(`Unsafe launcher file ${path}`);
  }
}
