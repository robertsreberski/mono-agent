// Shared installed-bundle contract for the launchd reader and fleet verifier.
// This module never follows a plist-provided path or invokes a program.
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import process from "node:process";

export const WEB_LAUNCHD_LABEL = "com.mono-agent-web";
const AGENT_LABEL = /^com\.mono-agent\.[a-z0-9][a-z0-9-]{0,39}-[a-f0-9]{8}$/u;

export function launcherPaths(home, label) {
  if (!isAbsolute(home) || !isLauncherLabel(label)) {
    throw new Error("A macOS launcher requires an account home and canonical worker label.");
  }
  const root = resolve(home, ".mono-agent", "launchers");
  return { root, directory: resolve(root, label) };
}

export function isLauncherLabel(label) {
  return label === WEB_LAUNCHD_LABEL || AGENT_LABEL.test(label);
}

export function launcherConfigHash(configPath) {
  return createHash("sha256").update(configPath).digest("hex");
}

export function launcherIdentifier(configPath) {
  return configPath === undefined ? "dev.mono-agent.tcc.console" : `dev.mono-agent.tcc.agent.${launcherConfigHash(configPath)}`;
}

export function launcherBundleAt(directory, bundleName) {
  if (basename(bundleName) !== bundleName || !bundleName.endsWith(".app")) throw new Error("Invalid launcher bundle name.");
  const bundle = resolve(directory, bundleName);
  return { bundleName, bundle, executable: resolve(bundle, "Contents/MacOS/launcher") };
}

function escapeXml(value) {
  return value.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;").replace(/'/gu, "&apos;");
}

export const LAUNCHER_ABI = "1";

export function launcherInfoPlist(id, displayName) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>${id}</string>
<key>CFBundleName</key><string>${escapeXml(displayName)}</string>
<key>CFBundleDisplayName</key><string>${escapeXml(displayName)}</string>
<key>CFBundleExecutable</key><string>launcher</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>${LAUNCHER_ABI}</string>
<key>LSUIElement</key><true/>
</dict></plist>
`;
}

function check(path, uid, dir, executable = false, privateMode = true) {
  const stat = lstatSync(path);
  if (stat.uid !== uid || (stat.mode & (privateMode ? 0o7077 : 0o7022)) !== 0
    || (dir ? !stat.isDirectory() : (!stat.isFile() || stat.nlink !== 1 || stat.size === 0 || stat.size > 1024 * 1024
      || executable !== ((stat.mode & 0o100) !== 0)))) throw new Error(`Unsafe launcher entry ${path}`);
}

/** Missing is not a trusted bundle. Ambiguity or unsafe state is a hard error. */
export function readInstalledLauncher(home, label, configPath, uid = process.getuid?.()) {
  const { root, directory } = launcherPaths(home, label);
  try {
    check(home, uid, true, false, false);
    for (const dir of [dirname(root), root, directory]) check(dir, uid, true);
  } catch (error) {
    if (error?.code === "ENOENT") return undefined;
    throw error;
  }
  const apps = readdirSync(directory).filter((entry) => /\.app$/iu.test(entry));
  if (apps.length === 0) return undefined;
  if (apps.length !== 1) throw new Error(`Ambiguous launcher bundles at ${directory}`);
  const paths = launcherBundleAt(directory, apps[0]);
  const name = paths.bundleName.slice(0, -4).normalize("NFC");
  if (/^[.]|[/:\\\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\ufffe\uffff]/u.test(name)
    || Buffer.byteLength(name, "utf8") > 220
    || (label === WEB_LAUNCHD_LABEL ? name !== "Mono Agent Console" : !name.startsWith("Mono Agent – "))) {
    throw new Error(`Invalid launcher bundle name at ${directory}`);
  }
  const contents = resolve(paths.bundle, "Contents");
  for (const dir of [paths.bundle, contents, dirname(paths.executable)]) check(dir, uid, true);
  check(paths.executable, uid, false, true);
  let boundConfig;
  if (label !== WEB_LAUNCHD_LABEL) {
    const binding = resolve(contents, "Resources/config-path");
    check(dirname(binding), uid, true);
    check(binding, uid, false);
    const sealed = readFileSync(binding, "utf8");
    boundConfig = sealed.slice(0, -1);
    if (!sealed.endsWith("\n") || !isAbsolute(boundConfig) || resolve(boundConfig) !== boundConfig
      || /[\u0000-\u001f\u007f]/u.test(boundConfig) || (configPath !== undefined && configPath !== boundConfig)
      || !label.endsWith(`-${launcherConfigHash(boundConfig).slice(0, 8)}`)) {
      throw new Error(`Launcher config binding does not match ${label}`);
    }
  }
  const info = resolve(contents, "Info.plist");
  check(info, uid, false);
  if (readFileSync(info, "utf8") !== launcherInfoPlist(launcherIdentifier(boundConfig), name)) {
    throw new Error(`Launcher Info.plist does not match its filename or identity at ${directory}`);
  }
  return { ...paths, displayName: name };
}

/** Strict parsers fail closed without turning invalid filesystem data into authority. */
export function matchesInstalledLauncher(program, home, label, configPath) {
  if (typeof program !== "string") return false;
  try { return readInstalledLauncher(home, label, configPath)?.executable === program; }
  catch { return false; }
}
