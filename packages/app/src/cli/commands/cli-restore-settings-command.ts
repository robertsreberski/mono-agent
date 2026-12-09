import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { resolveGlobalTraceRegistryDir } from "../../composition/app-config.js";
import { createManagedSettingsController } from "../../service/launchd/managed-settings-controller.js";

export async function runRestoreSettings(path: string): Promise<number> {
  if (process.platform !== "darwin" || !process.stdin.isTTY || !process.stdout.isTTY) {
    process.stderr.write("Settings recovery requires the owner terminal on macOS. Nothing was changed.\n");
    return 1;
  }
  const controller = createManagedSettingsController({ registryDir: resolveGlobalTraceRegistryDir(process.env) });
  const candidate = await controller.previewOwnerRestore(path).catch(() => undefined);
  if (candidate === undefined || candidate.review.status !== "ready") {
    process.stderr.write("Guarded settings recovery is unavailable for this configuration. Nothing was changed.\n");
    return 1;
  }
  const { review } = candidate;
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  let confirmed = false;
  try {
    process.stdout.write(`Restore the exact settings saved before ${review.savedAt}. This consumes the single Undo slot and does not start the agent.\n`);
    confirmed = (await terminal.question("Type restore to confirm: ")).trim() === "restore";
  } catch { /* No confirmation. */ } finally { terminal.close(); }
  if (!confirmed) { process.stdout.write("Restore cancelled. Nothing was changed.\n"); return 1; }
  const result = await controller.restoreForOwner(candidate.sourceId, candidate.id, randomUUID(), review.receipt);
  if (result.status === "available") {
    process.stdout.write("Restored · Start not requested. Run mono-agent restart when ready.\n");
    return 0;
  }
  process.stderr.write("Restore was not confirmed. Inspect the config and backup before requesting any further changes.\n");
  return 1;
}
