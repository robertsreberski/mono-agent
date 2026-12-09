import { decodeLaunchdWebWorker } from "../web/web-service-definition.js";
import { readOwnerPrivateLaunchdPlist } from "./plist-files.js";
// WEB_LAUNCHD_LABEL: the console's service label as this process sees it (fixture-scoped under the seam).
import { deriveLaunchdLabel, parseLaunchdManagedWorkerArguments, readLaunchdPlistArguments, WEB_LAUNCHD_LABEL } from "./launchd.js";
import type { LauncherLayout } from "./launcher-paths.js";
import type { LaunchdWorkerServiceInfo } from "./launchd-worker.js";

/** A stopped job's existing definition still owns its launch mode. */
export async function publishedLauncherForm(
  path: string, label: string, home: string, loaded: LaunchdWorkerServiceInfo, explicit = false,
): Promise<LauncherLayout | "legacy" | "absent" | "unrecognized"> {
  if (loaded.loaded) {
    if (loaded.form === undefined && explicit) return "unrecognized";
    if (loaded.form === undefined) throw new Error("The cached worker definition is not a recognized managed launch form.");
    return loaded.form;
  }
  let xml: string;
  try { xml = (await readOwnerPrivateLaunchdPlist(path)).contents; } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "absent";
    throw error;
  }
  const args = readLaunchdPlistArguments(xml);
  if (args !== undefined) {
    const record = label === WEB_LAUNCHD_LABEL ? decodeLaunchdWebWorker(args, home) : parseLaunchdManagedWorkerArguments(args, { home, label });
    if (record !== undefined && (!("configPath" in record) || deriveLaunchdLabel(record.configPath) === label)) {
      return record.launcherLayout ?? "legacy";
    }
  }
  throw new Error("The installed worker plist is not a recognized managed launch form.");
}
