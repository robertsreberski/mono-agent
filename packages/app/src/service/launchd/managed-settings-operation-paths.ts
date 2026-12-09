import { lstat, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { BackgroundLifecycleTarget } from "./launchd-lifecycle-lock.js";

const unavailable = () => new Error("Managed settings operation state is unavailable.");
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";

export function managedSettingsLocations(target: BackgroundLifecycleTarget) {
  if (!/^com\.mono-agent\.[a-z0-9-]+$/u.test(target.label)) throw unavailable();
  const root = resolve(dirname(target.paths.logDir));
  const directory = join(root, "managed-settings-operations");
  return { root, directory, file: join(directory, `${target.label}.json`) };
}

export async function managedSettingsDirectoryVersions({ root, directory }: ReturnType<typeof managedSettingsLocations>) {
  const versions = [];
  for (const path of [root, directory]) {
    const info = await lstat(path, { bigint: true }).catch((error: unknown) => { if (!missing(error)) throw error; });
    if (info === undefined) return undefined;
    if (!info.isDirectory() || (info.mode & 0o077n) !== 0n || (process.getuid !== undefined && info.uid !== BigInt(process.getuid()))
      || await realpath(path) !== path) throw unavailable();
    versions.push([info.dev, info.ino]);
  }
  return versions;
}

/** Cheap negative probe under the lifecycle lock. Insecure paths are not absence. */
export async function hasManagedSettingsOperation(target: BackgroundLifecycleTarget): Promise<boolean> {
  const paths = managedSettingsLocations(target);
  if (await managedSettingsDirectoryVersions(paths) === undefined) return false;
  try { await lstat(paths.file); return true; }
  catch (error) { if (missing(error)) return false; throw error; }
}
