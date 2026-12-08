import { createHash } from "node:crypto";
import type { LauncherBundleDeps } from "../../service/launchd/launcher-bundle.js";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { launcherBundleAt, launcherIdentifier, launcherInfoPlist, launcherPaths, sharedLauncherPaths, sharedLauncherEntitlementsPlist, SHARED_LAUNCHER_ID, SHARED_LAUNCHER_NAME, type LauncherLayout } from "../../service/launchd/launcher-paths.js";

/** Recognizable cached metadata; signature behavior is tested in provisioning tests. */
export function installedLauncherFixture(home: string, label: string, name: string, config?: string, layout?: LauncherLayout) {
  const paths = layout === "shared" ? sharedLauncherPaths(home) : launcherBundleAt(launcherPaths(home, label).directory, `${name}.app`);
  mkdirSync(dirname(paths.executable), { recursive: true, mode: 0o700 });
  writeFileSync(paths.executable, "fixture", { mode: 0o700 });
  writeFileSync(join(paths.bundle, "Contents/Info.plist"), launcherInfoPlist(layout === "shared" ? SHARED_LAUNCHER_ID : launcherIdentifier(config), layout === "shared" ? SHARED_LAUNCHER_NAME : name, layout), { mode: 0o600 });
  if (config !== undefined && layout !== "shared") {
    const binding = join(paths.bundle, "Contents/Resources/config-path");
    mkdirSync(dirname(binding), { mode: 0o700 });
    writeFileSync(binding, `${config}\n`, { mode: 0o600 });
  }
  return paths;
}

/** Sign/verify seam for lifecycle tests that exercise the real filesystem transaction. */
export const fakeLauncherCodesign: NonNullable<LauncherBundleDeps["codesign"]> = async (args) => {
  if (args[0] === "--force") addLauncherFixtureSignature(args.at(-1)!);
  if (args[0] === "--display" && args.includes("--entitlements")) {
    return { code: 0, stdout: args.at(-1)?.endsWith(`/${SHARED_LAUNCHER_NAME}.app`) ? sharedLauncherEntitlementsPlist() : "", stderr: "" };
  }
  const hash = "1".repeat(40);
  return { code: 0, stdout: `# designated => cdhash H"${hash}"\n`,
    stderr: `CodeDirectory v=20500 flags=0x10002(adhoc,runtime) hashes=3+3\nCDHash=${hash}\n` };
};

export function addLauncherFixtureSignature(bundle: string): void {
  const directory = join(bundle, "Contents/_CodeSignature");
  mkdirSync(directory, { mode: 0o755 });
  writeFileSync(join(directory, "CodeResources"), "signature");
}

export function launcherArtifactFixture(home: string): string {
  const pkg = join(home, ".mono-agent/runtimes/agent-app/test/node_modules/@mono-agent/app");
  const artifact = join(pkg, "resources/macos-launcher");
  mkdirSync(artifact, { recursive: true, mode: 0o700 });
  writeFileSync(join(artifact, "launcher"), "replacement launcher", { mode: 0o644 });
  writeFileSync(join(artifact, "SHA256"), `${createHash("sha256").update("replacement launcher").digest("hex")}  launcher\n`);
  return join(pkg, "dist/cli.js");
}
