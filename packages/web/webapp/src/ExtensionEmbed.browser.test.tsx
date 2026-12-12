import { commands } from "@vitest/browser/context";
import { expect, it } from "vitest";

declare module "@vitest/browser/context" {
  interface BrowserCommands {
    /** See scripts/extension-embed-browser-command.ts. */
    checkExtensionEmbed(): Promise<Record<string, unknown>>;
  }
}

// Build-dependent: starts the packaged server from packages/web/dist and loads
// unpacked fixture extensions into Chromium. Opt in after a web build.
it.skipIf(import.meta.env.VITE_EXTENSION_EMBED_SERVER !== "1")(
  "runs the built console inside a Chrome extension page and turns a pick into sent attachments", async () => {
    const result = await commands.checkExtensionEmbed();
    expect(result).toEqual({
      pinnedId: "kehghgpcncogfhnhfjcflnclopebgfcj",
      frameBlockedForUnknownExtension: true,
      embeddedAttachments: ["picked-element.md", "picked-element.png"],
      sentAttachmentTypes: ["text/markdown", "image/png"],
      // The pick (from an extension that names no target) lands in the open composer and is confirmed.
      messageTypes: ["mono-agent/ready", "mono-agent/context", "mono-agent/pick-result"],
      embedModeSurvivesReload: true,
      proxyFramed: true,
      freshShellAfterPolicyChange: true,
      normalUnchanged: true,
    });
  }, 120_000,
);
