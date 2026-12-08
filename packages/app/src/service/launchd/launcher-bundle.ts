import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import process from "node:process";
import { promisify } from "node:util";

import { acquireOwnerPrivateLock } from "../../durable-state/owner-private-lock.js";
import { accountHomeDirectory } from "../../host/account-home.js";
import { packageRootForCli } from "../managed-runtime/layout.js";
import { deriveLaunchdLabel, type LaunchctlResult } from "./launchd.js";
import { LAUNCHER_ABI, isLauncherLabel, launcherBundleAt, launcherConfigHash, launcherIdentifier,
  launcherInfoPlist, launcherPaths, readInstalledLauncher, WEB_LAUNCHD_LABEL } from "./launcher-paths.js";

const exec = promisify(execFile);

type Identity = { readonly kind: "agent"; readonly configPath: string; readonly name: string }
  | { readonly kind: "web" };

export interface PrepareLaunchdLauncherInput {
  readonly runtimeCliPath: string;
  readonly runtimeNodePath?: string;
  readonly identity: Identity;
}

export interface LauncherBundleDeps {
  readonly platform?: NodeJS.Platform;
  readonly home?: string;
  readonly uid?: number;
  readonly codesign?: (args: readonly string[]) => Promise<LaunchctlResult>;
}

export type PrepareLaunchdLauncher = (input: PrepareLaunchdLauncherInput) => Promise<string>;

/** Called under the service lifecycle lock. Never re-sign an installed identity. */
export async function prepareLaunchdLauncher(
  input: PrepareLaunchdLauncherInput,
  deps: LauncherBundleDeps = {},
): Promise<string> {
  if ((deps.platform ?? process.platform) !== "darwin") throw new Error("App bundle provisioning requires macOS.");
  const uid = deps.uid ?? process.getuid?.();
  if (uid === undefined) throw new Error("App bundle provisioning requires a numeric account id.");
  const home = deps.home ?? accountHomeDirectory();
  const { identity } = input;
  const configPath = identity.kind === "agent" ? identity.configPath : undefined;
  const id = launcherIdentifier(configPath);
  if (identity.kind === "agent" && (!isAbsolute(identity.configPath)
    || resolve(identity.configPath) !== identity.configPath || /[\u0000-\u001f\u007f]/u.test(identity.configPath))) {
    throw new Error("A managed app bundle requires a canonical agent config path.");
  }
  const label = identity.kind === "web" ? WEB_LAUNCHD_LABEL : deriveLaunchdLabel(identity.configPath);
  const paths = launcherPaths(home, label);
  const codesign = deps.codesign ?? runCodesign;
  try {
    if (await realpath(home) !== home) {
      throw new Error("The account home must use its canonical filesystem path; correct the macOS account home setting before restarting");
    }
    if (input.runtimeCliPath.includes("=") || input.runtimeNodePath?.includes("=") === true) {
      throw new Error("Managed Node and runtime paths cannot contain '='; use an installation path without '=' before restarting");
    }
    await ownerDirectory(home, uid, false);
    for (const dir of [dirname(paths.root), paths.root, paths.directory]) {
      await mkdir(dir, { mode: 0o700 }).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      });
      await ownerDirectory(dir, uid);
    }
    const installed = readInstalledLauncher(home, label, configPath, uid);
    if (installed !== undefined) {
      await verifyBundle(installed.bundle, uid, identity, id, codesign);
      return installed.executable;
    }
    // Per-worker lifecycle locks do not serialize simultaneous first starts of
    // two different agents. Reserve names under one short account-wide lock.
    const reservation = await acquireOwnerPrivateLock({ path: resolve(paths.root, ".display-names.lock"),
      label: "macOS privacy names", schemaTag: "mono-agent.launcher-display-names.v1",
      ownerlessGraceMs: 2000, waitTimeoutMs: 20_000, invalidOwner: "error" });
    if (reservation === undefined) throw new Error("Another service is publishing its macOS privacy name; retry shortly");
    try {
      const rechecked = readInstalledLauncher(home, label, configPath, uid);
      if (rechecked !== undefined) {
        await verifyBundle(rechecked.bundle, uid, identity, id, codesign);
        return rechecked.executable;
      }
      const display = await availableDisplayName(home, paths.root, identity, uid);
      const destination = launcherBundleAt(paths.directory, `${display}.app`);
      return await createBundle(input, paths.directory, destination, display, id, uid, codesign);
    } finally {
      await reservation.release();
    }
  } catch (error) {
    throw new Error(
      `Cannot prepare the macOS privacy identity in ${paths.directory}: ${error instanceof Error ? error.message : String(error)}. `
      + "Use a complete managed runtime. If the bundle needs repair, stop the service before moving only this bundle aside; macOS may require new grants.",
      { cause: error },
    );
  }
}

async function createBundle(input: PrepareLaunchdLauncherInput, directory: string,
  destination: ReturnType<typeof launcherBundleAt>, display: string, id: string, uid: number,
  codesign: NonNullable<LauncherBundleDeps["codesign"]>): Promise<string> {
  const { identity } = input;
  const artifactDir = resolve(packageRootForCli(input.runtimeCliPath), "resources", "macos-launcher");
  const artifact = resolve(artifactDir, "launcher");
  const source = await lstat(artifact);
  // npm tarballs normalize non-bin resources to 0644. The artifact is
  // inert input regardless of its source mode; only the private copy runs.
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
  const staging = await mkdtemp(resolve(directory, ".staging-"));
  try {
    const bundle = resolve(staging, destination.bundleName);
    const contents = resolve(bundle, "Contents");
    const macos = resolve(contents, "MacOS");
    for (const dir of [bundle, contents, macos]) await mkdir(dir, { mode: 0o700 });
    await writeFile(resolve(macos, "launcher"), bytes, { mode: 0o700, flag: "wx" });
    await writeFile(resolve(contents, "Info.plist"), launcherInfoPlist(id, display), { mode: 0o600, flag: "wx" });
    if (identity.kind === "agent") {
      const resources = resolve(contents, "Resources");
      await mkdir(resources, { mode: 0o700 });
      await writeFile(resolve(resources, "config-path"), `${identity.configPath}\n`, { mode: 0o600, flag: "wx" });
    }
    await sign(codesign, ["--force", "--sign", "-", "--options", "runtime", "--timestamp=none", bundle]);
    await verifyBundle(bundle, uid, identity, id, codesign);
    await rename(bundle, destination.bundle);
    return destination.executable;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function availableDisplayName(home: string, root: string, identity: Identity, uid: number): Promise<string> {
  if (identity.kind === "web") return "Mono Agent Console";
  const sanitized = identity.name.normalize("NFC").replace(/[/:\\\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\ufffe\uffff]/gu, " ")
    .replace(/^[.]+/u, "").replace(/\s+/gu, " ").trim().replace(/^[.]+/u, "").trim();
  const bounded = [...sanitized].slice(0, 48).join("").trimEnd();
  const base = `Mono Agent – ${bounded || "Agent"}`;
  const names = new Set<string>();
  for (const label of await readdir(root)) {
    if (!isLauncherLabel(label) || label === WEB_LAUNCHD_LABEL) continue;
    try {
      const installed = readInstalledLauncher(home, label, undefined, uid);
      if (installed !== undefined) names.add(installed.displayName.toLowerCase());
    } catch (error) {
      throw new Error(`Cannot check the privacy name already installed for ${label}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }
  if (!names.has(base.toLowerCase())) return base;
  const suffix = ` (${launcherConfigHash(identity.configPath).slice(0, 8)})`;
  if (names.has(`${base}${suffix}`.toLowerCase())) throw new Error("The disambiguated macOS privacy name is already in use");
  return `${base}${suffix}`;
}

async function verifyBundle(
  bundle: string, uid: number, identity: Identity, id: string, codesign: NonNullable<LauncherBundleDeps["codesign"]>,
): Promise<void> {
  const contents = resolve(bundle, "Contents");
  const macos = resolve(contents, "MacOS");
  const signature = resolve(contents, "_CodeSignature");
  const resources = resolve(contents, "Resources");
  await exactDirectory(bundle, uid, ["Contents"]);
  await exactDirectory(contents, uid, ["Info.plist", "MacOS", "_CodeSignature", ...(identity.kind === "agent" ? ["Resources"] : [])]);
  await exactDirectory(macos, uid, ["launcher"]);
  // codesign creates its own signature directory and mode under private Contents.
  await exactDirectory(signature, uid, ["CodeResources"], false);
  await verifyFile(resolve(contents, "Info.plist"), uid, false);
  await verifyFile(resolve(macos, "launcher"), uid, true);
  await verifyFile(resolve(signature, "CodeResources"), uid, false, false);
  if (identity.kind === "agent") {
    await exactDirectory(resources, uid, ["config-path"]);
    const binding = resolve(resources, "config-path");
    await verifyFile(binding, uid, false);
    if (await readFile(binding, "utf8") !== `${identity.configPath}\n`) {
      throw new Error("This launcher was bound to a different config");
    }
  }
  await sign(codesign, ["--verify", "--strict", "--all-architectures", "-R", `=identifier "${id}" and info[CFBundleVersion] = "${LAUNCHER_ABI}"`, bundle]);
  for (const arch of ["arm64", "x86_64"]) {
    const display = await sign(codesign, ["--display", "--verbose=4", "--arch", arch, "-r-", "--entitlements", "-", bundle]);
    const cdhash = /^CDHash=([a-f0-9]{40})$/mu.exec(display.stderr)?.[1];
    if (!/^CodeDirectory .* flags=0x10002\(adhoc,runtime\) /mu.test(display.stderr) || cdhash === undefined
      || display.stdout.trim() !== `# designated => cdhash H"${cdhash}"`) {
      throw new Error(`The ${arch} signature is not hardened ad-hoc with an implied code-hash requirement and no entitlements`);
    }
  }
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
