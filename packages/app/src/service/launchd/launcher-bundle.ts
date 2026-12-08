import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import process from "node:process";
import { promisify } from "node:util";

import { accountHomeDirectory } from "../../host/account-home.js";
import { packageRootForCli } from "../managed-runtime/layout.js";
import { deriveLaunchdLabel, escapeXml, type LaunchctlResult } from "./launchd.js";
import { launcherConfigHash, launcherPaths, WEB_LAUNCHD_LABEL } from "./launcher-paths.js";

const ABI = "1";
const exec = promisify(execFile);

type Identity = { readonly kind: "agent"; readonly configPath: string; readonly name: string }
  | { readonly kind: "web" };

export interface PrepareLaunchdLauncherInput {
  readonly runtimeCliPath: string;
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
  const id = identity.kind === "web" ? "dev.mono-agent.tcc.console"
    : `dev.mono-agent.tcc.agent.${launcherConfigHash(identity.configPath)}`;
  if (identity.kind === "agent" && (!isAbsolute(identity.configPath)
    || resolve(identity.configPath) !== identity.configPath || /[\u0000-\u001f\u007f]/u.test(identity.configPath))) {
    throw new Error("A managed app bundle requires a canonical agent config path.");
  }
  const paths = launcherPaths(home, identity.kind === "web" ? WEB_LAUNCHD_LABEL : deriveLaunchdLabel(identity.configPath));
  const codesign = deps.codesign ?? runCodesign;
  try {
    await ownerDirectory(home, uid, false);
    for (const dir of [dirname(paths.root), paths.root, paths.directory]) {
      await mkdir(dir, { mode: 0o700 }).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      });
      await ownerDirectory(dir, uid);
    }
    if (await exists(paths.bundle)) {
      await verifyBundle(paths.bundle, uid, identity, id, codesign);
      return home;
    }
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
    const staging = await mkdtemp(resolve(paths.directory, ".staging-"));
    try {
      const bundle = resolve(staging, paths.bundleName);
      const contents = resolve(bundle, "Contents");
      const macos = resolve(contents, "MacOS");
      for (const dir of [bundle, contents, macos]) await mkdir(dir, { mode: 0o700 });
      await writeFile(resolve(macos, "launcher"), bytes, { mode: 0o700, flag: "wx" });
      await writeFile(resolve(contents, "Info.plist"), infoPlist(id, displayName(identity)), { mode: 0o600, flag: "wx" });
      if (identity.kind === "agent") {
        const resources = resolve(contents, "Resources");
        await mkdir(resources, { mode: 0o700 });
        await writeFile(resolve(resources, "config-path"), `${identity.configPath}\n`, { mode: 0o600, flag: "wx" });
      }
      await sign(codesign, ["--force", "--sign", "-", "--options", "runtime", "--timestamp=none", bundle]);
      await verifyBundle(bundle, uid, identity, id, codesign);
      await rename(bundle, paths.bundle);
      return home;
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  } catch (error) {
    throw new Error(
      `Cannot prepare the macOS privacy identity at ${paths.bundle}: ${error instanceof Error ? error.message : String(error)}. `
      + "Use a complete managed runtime. If the bundle needs repair, stop the service before moving only this bundle aside; macOS may require new grants.",
      { cause: error },
    );
  }
}

function displayName(identity: Identity): string {
  if (identity.kind === "web") return "Mono Agent Console";
  const sanitized = identity.name.replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\ufffe\uffff]/gu, " ").replace(/\s+/gu, " ").trim();
  const bounded = [...sanitized].slice(0, 64).join("").trimEnd();
  return `Mono Agent – ${bounded || "Agent"} (${launcherConfigHash(identity.configPath).slice(0, 8)})`;
}

function infoPlist(id: string, name: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>${id}</string>
<key>CFBundleName</key><string>${escapeXml(name)}</string>
<key>CFBundleDisplayName</key><string>${escapeXml(name)}</string>
<key>CFBundleExecutable</key><string>launcher</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>${ABI}</string>
<key>LSUIElement</key><true/>
</dict></plist>
`;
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
  await sign(codesign, ["--verify", "--strict", "--all-architectures", "-R", `=identifier "${id}" and info[CFBundleVersion] = "${ABI}"`, bundle]);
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

async function exists(path: string): Promise<boolean> {
  try { await lstat(path); return true; } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
