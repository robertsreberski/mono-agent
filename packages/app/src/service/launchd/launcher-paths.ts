import { basename, isAbsolute, resolve } from "node:path";

export {
  LAUNCHER_ABI, WEB_LAUNCHD_LABEL, isLauncherLabel, launcherBundleAt, launcherConfigHash, launcherIdentifier,
  launcherInfoPlist, launcherPaths, matchesInstalledLauncher, readInstalledLauncher,
} from "../../../resources/macos-launcher/launcher-directory.mjs";

export function isLauncherRuntimePaths(home: string, node: string, cli: string): boolean {
  return !node.includes("=") && !cli.includes("=") && isAbsolute(node) && resolve(node) === node && basename(node) === "node" && isAbsolute(cli) && resolve(cli) === cli
    && cli.startsWith(`${resolve(home, ".mono-agent/runtimes/agent-app")}/`)
    && cli.endsWith("/node_modules/@mono-agent/app/dist/cli.js");
}
