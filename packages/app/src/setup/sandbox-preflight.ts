import process from "node:process";

import { isAbortLike } from "../cli/cli-cancellation.js";
import * as ui from "../cli/ui.js";
import { checkSandboxRuntime, setupManagedSrt } from "../service/sandbox/sandbox-manager.js";
import { withScopedPreflightCancellation } from "./cancellation.js";
import type { ReadinessProbeResult } from "./readiness-probe.js";

export async function runInitSandboxPreflight(
  installedEarlier: boolean,
  options: { readonly keypress?: boolean; readonly source?: "managed" | "external" } = {},
): Promise<ReadinessProbeResult> {
  process.stdout.write("\n" + ui.heading("Sandbox preflight"));
  return await withScopedPreflightCancellation(async (signal) => {
    try {
      if (options.source === "external") {
        process.stdout.write(ui.style.dim("Checking native SRT on PATH. The managed installer is macOS-only.\n"));
        const check = await checkSandboxRuntime({ signal });
        if (check.status.source !== "external" || check.status.state !== "ready") {
          throw new Error("External SRT did not pass the functional check.");
        }
        process.stdout.write(`${ui.badge("ok")}External SRT verified; functional postcondition passed.\n`);
        return { ok: true };
      }
      process.stdout.write(ui.style.dim(
        installedEarlier
          ? "Rechecking the pinned managed SRT copy and its functional enforcement postcondition.\n"
          : "Installing the pinned managed SRT copy in the private user cache, then running the functional enforcement check.\n",
      ));
      const setup = await setupManagedSrt({ signal, verify: true });
      if (setup.status.source !== "managed" || setup.status.state !== "ready" || setup.check === undefined) {
        throw new Error("Managed SRT setup did not return a ready managed functional-check result.");
      }
      process.stdout.write(`${ui.badge("ok")}Managed SRT ${setup.repaired ? "repaired" : setup.installed ? "installed" : "verified"}; functional postcondition passed.\n`);
      return { ok: true };
    } catch (error) {
      if (signal.aborted || isAbortLike(error)) {
        process.stderr.write(ui.errorLine("Preflight was interrupted."));
        return {
          ok: false,
          kind: "cancelled",
          message: "Sandbox preflight was interrupted. No agent files were written.",
          interrupted: true,
        };
      }
      return {
        ok: false,
        kind: "provider_failed",
        message: `[sandbox_preflight_failed] ${error instanceof Error ? error.message : String(error)} No agent files were written; retry setup or edit the sandbox choice.`,
      };
    }
  }, options);
}
