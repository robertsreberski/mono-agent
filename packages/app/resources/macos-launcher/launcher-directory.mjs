// Shared installed-bundle contract for the launchd reader and fleet verifier.
// This module never follows a plist-provided path or invokes a program.
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import process from "node:process";

/** Production identities. A process under the internal fixture account home uses scoped ones (below). */
export const SHARED_LAUNCHER_NAME = "Mono Agent";
export const SHARED_LAUNCHER_ID = "dev.mono-agent.launcher";
const TCC_ID_PREFIX = "dev.mono-agent.tcc";
const FIXTURE_SCOPE = /^\.fixture-[0-9a-f]{16}$/u;
let fixtureScope;

/**
 * Internal fixture account home only (set once by the app's launcher-paths
 * module from the validated scope): every launcher bundle identifier, TCC
 * identifier and the shared bundle's display name become fixture-scoped, so a
 * fixture bundle can never share an identity (LaunchServices registration,
 * TCC grants) with the real launcher. The bundle directory and executable keep
 * the production name: the signed launcher binary anchors its runtime to
 * `…/.mono-agent/launchers/Mono Agent.app/Contents/MacOS/Mono Agent` (ABI 2),
 * and that path lies inside the fixture home. Production never calls this.
 */
export function useFixtureLauncherScope(labelSuffix) {
  if (typeof labelSuffix !== "string" || !FIXTURE_SCOPE.test(labelSuffix)) throw new Error("Invalid fixture launcher scope.");
  if (fixtureScope !== undefined && fixtureScope !== labelSuffix) throw new Error("The fixture launcher scope cannot change.");
  fixtureScope = labelSuffix;
}

/** The shared launcher's CFBundleIdentifier for this process. */
export function sharedLauncherId() {
  return fixtureScope === undefined ? SHARED_LAUNCHER_ID : `${SHARED_LAUNCHER_ID}${fixtureScope}`;
}

/** The shared launcher's bundle directory and executable name: fixed by the launcher ABI, also under a fixture. */
export function sharedLauncherName() {
  return SHARED_LAUNCHER_NAME;
}

/** The shared launcher's CFBundleName/CFBundleDisplayName (what macOS privacy prompts show) for this process. */
export function sharedLauncherDisplayName() {
  return fixtureScope === undefined ? SHARED_LAUNCHER_NAME : `${SHARED_LAUNCHER_NAME} Fixture ${fixtureScope.slice(-16)}`;
}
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
  const prefix = fixtureScope === undefined ? TCC_ID_PREFIX : `${TCC_ID_PREFIX}${fixtureScope}`;
  return configPath === undefined ? `${prefix}.console` : `${prefix}.agent.${launcherConfigHash(configPath)}`;
}

export function launcherBundleAt(directory, bundleName, layout = "bundled-v1") {
  const name = bundleName.slice(0, -4);
  if (basename(bundleName) !== bundleName || !bundleName.endsWith(".app") || !name || name.startsWith(".")) {
    throw new Error("Invalid launcher bundle name.");
  }
  const bundle = resolve(directory, bundleName);
  return { bundleName, bundle, executable: resolve(bundle, "Contents/MacOS", layout === "shared" ? sharedLauncherName() : "launcher"), layout };
}

export function sharedLauncherPaths(home) {
  if (!isAbsolute(home)) throw new Error("A shared macOS launcher requires an account home.");
  const root = resolve(home, ".mono-agent", "launchers");
  return { root, ...launcherBundleAt(root, `${sharedLauncherName()}.app`, "shared") };
}

// Changing any of this signed metadata resets grants for every existing user.
// Keep even optional macOS 13+ purpose strings stable; EventKit and tccd use
// both the compatibility keys and the granular macOS 14+ keys.
export const SHARED_LAUNCHER_PRIVACY = Object.freeze({
  purposes: Object.freeze({
    NSRemindersUsageDescription: "A configured agent is asking to use your reminders.",
    NSRemindersFullAccessUsageDescription: "A configured agent is asking to read and update your reminders.",
    NSCalendarsUsageDescription: "A configured agent is asking to use your calendars.",
    NSCalendarsFullAccessUsageDescription: "A configured agent is asking to read and update your calendars.",
    NSCalendarsWriteOnlyAccessUsageDescription: "A configured agent is asking to add events to your calendars.",
    NSContactsUsageDescription: "A configured agent is asking to use your contacts.",
    NSPhotoLibraryUsageDescription: "A configured agent is asking to use your photo library.",
    NSPhotoLibraryAddUsageDescription: "A configured agent is asking to add items to your photo library.",
    NSAppleEventsUsageDescription: "A configured agent is asking to send commands to another app.",
    NSMicrophoneUsageDescription: "A configured agent is asking to use your microphone.",
    NSCameraUsageDescription: "A configured agent is asking to use your camera.",
    NSSpeechRecognitionUsageDescription: "A configured agent is asking to recognize speech.",
    // The WhenInUse spelling is for iOS; this is the native macOS key.
    NSLocationUsageDescription: "A configured agent is asking to use your location.",
    NSDesktopFolderUsageDescription: "A configured agent is asking to use your Desktop folder.",
    NSDocumentsFolderUsageDescription: "A configured agent is asking to use your Documents folder.",
    NSDownloadsFolderUsageDescription: "A configured agent is asking to use your Downloads folder.",
    NSRemovableVolumesUsageDescription: "A configured agent is asking to use files on a removable volume.",
    NSNetworkVolumesUsageDescription: "A configured agent is asking to use files on a network volume.",
    NSFileProviderDomainUsageDescription: "A configured agent is asking to use files managed by a file provider.",
    NSLocalNetworkUsageDescription: "A configured agent is asking to connect to your local network.",
    NSBluetoothAlwaysUsageDescription: "A configured agent is asking to connect to a Bluetooth device.",
    NSHomeKitUsageDescription: "A configured agent is asking to use your home accessories.",
    NSSystemAdministrationUsageDescription: "A configured agent is asking to manage a system setting.",
  }),
  entitlements: Object.freeze([
    "com.apple.security.automation.apple-events",
    "com.apple.security.device.audio-input",
    "com.apple.security.device.camera",
    "com.apple.security.personal-information.addressbook",
    "com.apple.security.personal-information.calendars",
    "com.apple.security.personal-information.location",
    "com.apple.security.personal-information.photos-library",
  ]),
});

function escapeXml(value) {
  return value.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;").replace(/'/gu, "&apos;");
}

export function launcherAbi(layout) {
  return layout === "bundled-v1" ? "1" : "2";
}

const PLIST_START = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
`;
const PLIST_END = "</dict></plist>\n";

export function launcherInfoPlist(id, displayName, layout = "bundled-v1") {
  const purposes = layout === "shared" ? Object.entries(SHARED_LAUNCHER_PRIVACY.purposes)
    .map(([key, text]) => `<key>${key}</key><string>${escapeXml(text)}</string>\n`).join("") : "";
  return `${PLIST_START}<key>CFBundleIdentifier</key><string>${id}</string>
<key>CFBundleName</key><string>${escapeXml(displayName)}</string>
<key>CFBundleDisplayName</key><string>${escapeXml(displayName)}</string>
<key>CFBundleExecutable</key><string>${layout === "shared" ? escapeXml(sharedLauncherName()) : "launcher"}</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>${launcherAbi(layout)}</string>
<key>LSUIElement</key><true/>
${purposes}${PLIST_END}`;
}

export function sharedLauncherEntitlementsPlist() {
  return PLIST_START + SHARED_LAUNCHER_PRIVACY.entitlements.map((key) => `<key>${key}</key><true/>\n`).join("") + PLIST_END;
}

function check(path, uid, dir, executable = false, privateMode = true) {
  const stat = lstatSync(path);
  if (stat.uid !== uid || (stat.mode & (privateMode ? 0o7077 : 0o7022)) !== 0
    || (dir ? !stat.isDirectory() : (!stat.isFile() || stat.nlink !== 1 || stat.size === 0 || stat.size > 1024 * 1024
      || executable !== ((stat.mode & 0o100) !== 0)))) throw new Error(`Unsafe launcher entry ${path}`);
}

/** Missing is not a trusted bundle. Ambiguity or unsafe state is a hard error. */
export function readPerServiceLauncher(home, label, configPath, uid = process.getuid?.()) {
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
  checkBundleFiles(paths, uid, launcherInfoPlist(launcherIdentifier(boundConfig), name));
  return paths;
}

export function readSharedLauncher(home, uid = process.getuid?.()) {
  const paths = sharedLauncherPaths(home);
  try {
    check(home, uid, true, false, false);
    for (const dir of [dirname(paths.root), paths.root, paths.bundle]) check(dir, uid, true);
  } catch (error) {
    if (error?.code === "ENOENT") return undefined;
    throw error;
  }
  checkBundleFiles(paths, uid, launcherInfoPlist(sharedLauncherId(), sharedLauncherDisplayName(), "shared"));
  return paths;
}

function checkBundleFiles(paths, uid, expectedInfo) {
  const contents = resolve(paths.bundle, "Contents");
  const info = resolve(contents, "Info.plist");
  const macos = dirname(paths.executable);
  check(contents, uid, true);
  check(macos, uid, true);
  check(info, uid, false);
  if (readFileSync(info, "utf8") !== expectedInfo) throw new Error(`Launcher Info.plist does not match ${paths.bundle}`);
  check(paths.executable, uid, false, true);
  const entries = readdirSync(macos);
  if (entries.length !== 1 || entries[0] !== basename(paths.executable)) throw new Error(`Unexpected files in ${macos}`);
}

/** Strict parsers fail closed without turning invalid filesystem data into authority. */
export function installedLauncherLayout(program, home, label, configPath) {
  if (typeof program !== "string" || !isLauncherLabel(label)) return undefined;
  try {
    const installed = program === sharedLauncherPaths(home).executable
      ? readSharedLauncher(home) : readPerServiceLauncher(home, label, configPath);
    return installed !== undefined && installed.executable === program ? installed.layout : undefined;
  } catch { return undefined; }
}
