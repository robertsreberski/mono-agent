import { basename, isAbsolute, resolve } from "node:path";

import { activeFixtureAccountScope } from "../../host/fixture-account-home.js";
import { useFixtureLauncherScope } from "../../../resources/macos-launcher/launcher-directory.mjs";

export {
  launcherAbi, WEB_LAUNCHD_LABEL, isLauncherLabel, launcherBundleAt, launcherConfigHash, launcherIdentifier,
  launcherInfoPlist, launcherPaths, installedLauncherLayout, readPerServiceLauncher, readSharedLauncher, sharedLauncherPaths, sharedLauncherEntitlementsPlist,
  SHARED_LAUNCHER_ID, SHARED_LAUNCHER_NAME, SHARED_LAUNCHER_PRIVACY, sharedLauncherDisplayName, sharedLauncherId, sharedLauncherName, type LauncherLayout, type LauncherBundlePaths,
} from "../../../resources/macos-launcher/launcher-directory.mjs";

// Under the internal fixture account home, every launcher identity is
// fixture-scoped before any bundle is read, created or verified (the scope is
// validated, and refuses here when misconfigured). Production: unchanged.
const fixtureScope = activeFixtureAccountScope();
if (fixtureScope !== undefined) useFixtureLauncherScope(fixtureScope.labelSuffix);

export function isLauncherRuntimePaths(home: string, node: string, cli: string): boolean {
  return !node.includes("=") && !cli.includes("=") && isAbsolute(node) && resolve(node) === node && basename(node) === "node" && isAbsolute(cli) && resolve(cli) === cli
    && cli.startsWith(`${resolve(home, ".mono-agent/runtimes/agent-app")}/`)
    && cli.endsWith("/node_modules/@mono-agent/app/dist/cli.js");
}
