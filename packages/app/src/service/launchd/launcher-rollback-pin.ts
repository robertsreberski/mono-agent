import { lstatSync, mkdirSync, mkdtempSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { currentLifecycleArtifactOwner, lifecycleArtifactOwner, lifecycleArtifactOwnerIsDead } from "./lifecycle-artifact-owner.js";
import { readLaunchdPlistArguments } from "./launchd.js";
import { readOwnerPrivateLaunchdPlist } from "./plist-files.js";

const PIN_DIRECTORY = /^\.mono-agent-rollback-[A-Za-z0-9]{6}$/u;
const MAX_PINS_PER_SWEEP = 64;

/**
 * The CLI installer can prune a release's Node once its last service reference
 * is replaced. Its existing scanner reads regular files below LaunchAgents.
 * Publish the inert backup there while holding its lock, so even an installer
 * that already scanned cannot race the definition switch. The short lock is
 * dropped before bootout; the backup pins the release through readiness.
 */
export async function pinInstallerRollbackReferences(home: string, launchAgentsDir: string,
  definitions: readonly (string | undefined)[]): Promise<(() => void) | undefined> {
  const parent = resolve(home, ".mono-agent");
  const releases = `${resolve(parent, "cli/releases")}${sep}`;
  const relevant = definitions.filter((xml): xml is string => xml !== undefined
    && readLaunchdPlistArguments(xml)?.some((arg) => arg.startsWith(releases)) === true);
  if (relevant.length === 0) return undefined;
  for (const directory of [parent, launchAgentsDir]) inspectDirectory(directory);
  const owner = await currentLifecycleArtifactOwner();
  const lock = resolve(parent, ".cli-install-lock");
  try { mkdirSync(lock, { mode: 0o700 }); }
  catch (error) { throw new Error("Cannot pin the previous installer runtime while the CLI installer is active.", { cause: error }); }
  let directory: string | undefined;
  try {
    directory = mkdtempSync(resolve(launchAgentsDir, ".mono-agent-rollback-"));
    // Publish the owner first. A crash before this write leaves no referenced
    // definition, and no purported ownerless pin is ever treated as authority.
    writeFileSync(resolve(directory, "owner.json"), JSON.stringify(owner), { flag: "wx", mode: 0o600 });
    for (const [index, xml] of relevant.entries()) {
      writeFileSync(resolve(directory, `definition-${index}`), xml, { flag: "wx", mode: 0o600 });
    }
    const pinned = directory;
    return () => rmSync(pinned, { recursive: true, force: true });
  } catch (error) {
    if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
    throw error;
  } finally { rmdirSync(lock); }
}

/** Recover dead transaction pins before another lifecycle operation. Each
 * deletion is rechecked and serialized with the installer's reference scan. */
export async function sweepLauncherRollbackPins(home: string, launchAgentsDir: string): Promise<void> {
  const parent = resolve(home, ".mono-agent");
  try { inspectDirectory(parent); inspectDirectory(launchAgentsDir); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const names = (await readdir(launchAgentsDir)).filter((name) => PIN_DIRECTORY.test(name)).sort().slice(0, MAX_PINS_PER_SWEEP);
  for (const name of names) {
    const path = resolve(launchAgentsDir, name);
    try {
      const before = inspectDirectory(path, true);
      const ownerPath = resolve(path, "owner.json");
      const ownerStat = lstatSync(ownerPath);
      const record = await readOwnerPrivateLaunchdPlist(ownerPath);
      const owner = lifecycleArtifactOwner(JSON.parse(record.contents));
      if (owner === undefined || !await lifecycleArtifactOwnerIsDead(owner)) continue;
      const lock = resolve(parent, ".cli-install-lock");
      try { mkdirSync(lock, { mode: 0o700 }); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") return;
        throw error;
      }
      try {
        const after = inspectDirectory(path, true);
        const ownerAfter = lstatSync(ownerPath);
        if (after.dev !== before.dev || after.ino !== before.ino || !ownerAfter.isFile()
          || ownerAfter.dev !== ownerStat.dev || ownerAfter.ino !== ownerStat.ino || ownerAfter.ctimeMs !== ownerStat.ctimeMs
          || ownerAfter.mode !== ownerStat.mode || ownerAfter.size !== ownerStat.size) continue;
        rmSync(path, { recursive: true, force: true });
      } finally { rmdirSync(lock); }
    } catch (error) {
      // A damaged/legacy owner or a racing cleanup is not proof of death.
      if ((error as NodeJS.ErrnoException).code === "EACCES") throw error;
    }
  }
}

function inspectDirectory(directory: string, ownerOnly = false) {
  const info = lstatSync(directory);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & (ownerOnly ? 0o7077 : 0o7022)) !== 0) {
    throw new Error("Unsafe rollback reference directory; the previous launch definition was retained.");
  }
  return info;
}
