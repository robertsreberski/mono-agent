import { commands } from "@vitest/browser/context";
import { expect, it } from "vitest";

declare module "@vitest/browser/context" {
  interface BrowserCommands {
    /** See scripts/chrome-extension-browser-command.ts. */
    checkChromeExtension(): Promise<Record<string, unknown>>;
  }
}

// Build-dependent: the built console server and the built extension
// (packages/web/extension/dist) in Chromium with a throwaway profile. Opt in
// after `pnpm --filter @mono-agent/web... run build`.
it.skipIf(import.meta.env.VITE_CHROME_EXTENSION_E2E !== "1")(
  "drives real tabs through the built extension and the console relay, with overlay, take-over, handoff, pick and install", async () => {
    const result = await commands.checkChromeExtension();
    expect(result).toEqual({
      extensionId: "kehghgpcncogfhnhfjcflnclopebgfcj",
      driver: expect.stringMatching(/^(?:agent-browser|cdp-script)$/u),
      group: { title: "mono · Compare two example che…", color: "blue", urls: ["<site>/checkout"] },
      agentTitle: "clicked Morgan",
      popup: { origin: "agent", grouped: true },
      overlayWhileAgentDrives: { driver: "agent", cursor: true, shownInPage: ["frame", "cursor", "pill"] },
      takeover: { relayDriver: "user", agentPaused: true, handedBack: true, agentResumed: true },
      handoff: ["done", "cancelled"],
      sharedTab: { origin: "user", listedAfterOwn: true, activeStayed: true },
      consoleView: { hostsOnly: true, focusedAgentTab: true, screenshot: true, crossThreadRefused: true },
      reattach: { detached: 1, commandAfter: true, attachedAgain: true },
      pick: { attachments: ["picked-element.png", "picked-element.md"], pageClickSuppressed: true, toggleAttachments: 4 },
      pickStatus: {
        shown: ["Added to message", "Added to message"], inBar: true, coversConsole: false, clearedWithinMs: 2_500,
        error: { kind: "error", inBar: true, coversConsole: false, stayed: true, clearedByPick: true },
      },
      download: {
        available: true, zipId: "kehghgpcncogfhnhfjcflnclopebgfcj",
        files: ["background.js", "content.js", "icon.png", "manifest.json", "options.html", "options.js", "panel.css", "sidepanel.html", "sidepanel.js"],
      },
      connectChrome: {
        local: true, folderShown: true, state: "Connected", summary: true,
        test: [
          "The extension answered in <n> ms.", "Chrome granted the 7 permissions its manifest asks for.",
          "Chrome granted its access to all sites (pages Chrome protects stay off limits).", "This copy supports Show tab in conversations.",
        ],
        tabsUnchanged: true, debuggerUnchanged: true, remoteHidesFolder: true,
      },
      disconnect: { agentError: true, mint: "unavailable", reconnected: true },
      archived: { color: "grey", tabsKept: true },
      readyFallback: true,
    });
  }, 240_000,
);
