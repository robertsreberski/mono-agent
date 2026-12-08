import { createHash } from "node:crypto";
import { basename, isAbsolute, resolve } from "node:path";

export const WEB_LAUNCHD_LABEL = "com.mono-agent-web";

export function launcherPaths(home: string, label: string) {
  const web = label === WEB_LAUNCHD_LABEL;
  if (!isAbsolute(home) || (!web && !/^com\.mono-agent\.[a-z0-9][a-z0-9-]{0,39}-[a-f0-9]{8}$/u.test(label))) {
    throw new Error("A macOS launcher requires an account home and canonical worker label.");
  }
  const root = resolve(home, ".mono-agent", "launchers");
  const directory = resolve(root, label);
  const bundleName = web ? "MonoAgentConsole.app" : "MonoAgent.app";
  const bundle = resolve(directory, bundleName);
  return { root, directory, bundleName, bundle, executable: resolve(bundle, "Contents/MacOS/launcher") };
}

export function launcherConfigHash(configPath: string): string {
  return createHash("sha256").update(configPath).digest("hex");
}

export function isLauncherRuntimePaths(home: string, node: string, cli: string): boolean {
  return isAbsolute(node) && resolve(node) === node && basename(node) === "node" && isAbsolute(cli) && resolve(cli) === cli
    && cli.startsWith(`${resolve(home, ".mono-agent/runtimes/agent-app")}/`)
    && cli.endsWith("/node_modules/@mono-agent/app/dist/cli.js");
}
