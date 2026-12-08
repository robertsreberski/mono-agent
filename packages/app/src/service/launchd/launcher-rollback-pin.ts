import { lstatSync, mkdirSync, mkdtempSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { resolve, sep } from "node:path";
import { readLaunchdPlistArguments } from "./launchd.js";

/**
 * The CLI installer can prune a release's Node once its last service reference
 * is replaced. Its existing scanner reads regular files below LaunchAgents.
 * Publish the inert backup there while holding its lock, so even an installer
 * that already scanned cannot race the definition switch. The short lock is
 * dropped before bootout; the backup pins the release through readiness.
 */
export function pinInstallerRollbackReferences(home: string, launchAgentsDir: string,
  definitions: readonly (string | undefined)[]): (() => void) | undefined {
  const parent = resolve(home, ".mono-agent");
  const releases = `${resolve(parent, "cli/releases")}${sep}`;
  const relevant = definitions.filter((xml): xml is string => xml !== undefined
    && readLaunchdPlistArguments(xml)?.some((arg) => arg.startsWith(releases)) === true);
  if (relevant.length === 0) return undefined;
  for (const directory of [parent, launchAgentsDir]) {
    const info = lstatSync(directory);
    if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o022) !== 0) {
      throw new Error("Unsafe rollback reference directory; the previous launch definition was retained.");
    }
  }
  const lock = resolve(parent, ".cli-install-lock");
  try { mkdirSync(lock, { mode: 0o700 }); }
  catch (error) { throw new Error("Cannot pin the previous installer runtime while the CLI installer is active.", { cause: error }); }
  let directory: string | undefined;
  try {
    directory = mkdtempSync(resolve(launchAgentsDir, ".mono-agent-rollback-"));
    for (const [index, xml] of relevant.entries()) {
      // Neither a top-level service nor a plist filename. Never bootstrapped.
      writeFileSync(resolve(directory, `definition-${index}`), xml, { flag: "wx", mode: 0o600 });
    }
    const pinned = directory;
    return () => rmSync(pinned, { recursive: true, force: true });
  } catch (error) {
    if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
    throw error;
  } finally { rmdirSync(lock); }
}
