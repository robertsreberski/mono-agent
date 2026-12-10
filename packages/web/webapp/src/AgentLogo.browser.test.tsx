import { commands } from "@vitest/browser/context";
import { expect, it } from "vitest";

declare module "@vitest/browser/context" {
  interface BrowserCommands {
    checkAgentLogos(width: number, height: number, checkWorker: boolean): Promise<{ width: number; height: number; worker: boolean }>;
  }
}

// Build-dependent: starts the packaged server from packages/web/dist, which the
// standalone browser lane does not build. Opt in after a web build.
it.skipIf(import.meta.env.VITE_AGENT_LOGO_SERVER !== "1").each([[390, 844, false], [1440, 1000, true]] as const)(
  "changes agent logos across two tabs of the built console at %ix%i", async (width, height, worker) => {
    expect(await commands.checkAgentLogos(width, height, worker)).toEqual({ width, height, worker });
  }, 35_000,
);
