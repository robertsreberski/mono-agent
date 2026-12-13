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
  "drives real tabs through the built extension and the console relay, with overlay, take-over, handoff, pick, share and install", async () => {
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
      pick: { attachments: ["picked-element.md", "picked-element.png"], pageClickSuppressed: true, toggleAttachments: 4 },
      share: {
        offered: "Share with “Fix the example checkout…” | Share 127.0.0.1 with the conversation “Fix the example checkout layout”",
        groupTitle: "mono · Fix the example checkou…",
        origin: "user",
        sameWindow: true,
        relay: { tabCount: 1, sharedTabCount: 1, agentConnected: false },
        composerDetail: "Chrome connected · 1 tab · 1 shared by you",
        beforeFirstBrowse: { shared: true, active: false },
        agent: { ownTabFirst: true, sharedListed: true, selectedTitle: "Example order · layout", selectedNowOwn: true },
        otherConversation: { row: "Shared with “Compare two example che…”", action: "Stop sharing", groupKept: true },
        restricted: { row: "Chrome doesn't let mono-agent use this page.", action: null },
        stopped: { ungrouped: true, agentTabKept: true, sharedTabCount: 0 },
      },
      richPick: {
        flags: ["Clipped by", "Covered at its centre by"],
        source: "src/components/OrderSummary.tsx:42:7 on parent",
        undeclared: true,
        styles: true,
        parentChain: true,
        leaked: [],
        redacted: true,
        attachments: 6,
        status: expect.arrayContaining(["Added to message"]),
      },
      pickStatus: {
        shown: ["Added to message", "Added to message"], inBar: true, coversConsole: false, clearedWithinMs: 2_500,
        error: { kind: "error", inBar: true, coversConsole: false, stayed: true, clearedByPick: true },
      },
      download: {
        available: true, zipId: "kehghgpcncogfhnhfjcflnclopebgfcj",
        files: ["background.js", "build.json", "content.js", "icon-128.png", "icon-16.png", "icon-32.png", "icon-48.png", "manifest.json", "options.html", "options.js", "panel.css", "sidepanel.html", "sidepanel.js"],
      },
      connectChrome: {
        local: true, folderShown: true, state: "Connected", summary: true,
        test: [
          "The extension answered in <n> ms.", "Chrome granted the 7 permissions its manifest asks for.",
          "Chrome granted its access to all sites (pages Chrome protects stay off limits).", "This copy supports Show tab and Share this tab.",
        ],
        tabsUnchanged: true, debuggerUnchanged: true, remoteHidesFolder: true,
      },
      disconnect: { agentError: true, mint: "browser_binding_failed", reconnected: true },
      archived: { color: "grey", tabsKept: true },
      readyFallback: true,
    });
  }, 240_000,
);
