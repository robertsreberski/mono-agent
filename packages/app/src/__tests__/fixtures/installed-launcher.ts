import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { launcherBundleAt, launcherIdentifier, launcherInfoPlist, launcherPaths } from "../../service/launchd/launcher-paths.js";

/** Recognizable cached metadata; signature behavior is tested in provisioning tests. */
export function installedLauncherFixture(home: string, label: string, name: string, config?: string) {
  const paths = launcherBundleAt(launcherPaths(home, label).directory, `${name}.app`);
  mkdirSync(dirname(paths.executable), { recursive: true, mode: 0o700 });
  writeFileSync(paths.executable, "fixture", { mode: 0o700 });
  writeFileSync(join(paths.bundle, "Contents/Info.plist"), launcherInfoPlist(launcherIdentifier(config), name), { mode: 0o600 });
  if (config !== undefined) {
    const binding = join(paths.bundle, "Contents/Resources/config-path");
    mkdirSync(dirname(binding), { mode: 0o700 });
    writeFileSync(binding, `${config}\n`, { mode: 0o600 });
  }
  return paths;
}
