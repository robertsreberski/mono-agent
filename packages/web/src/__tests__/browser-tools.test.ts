import { describe, expect, it } from "vitest";

import { sharedBrowserToolKind } from "../browser-tools.js";
import type { WebMessagePart } from "../contracts.js";
import { runActivityFromParts } from "../run-activity.js";

describe("shared-browser tool names", () => {
  it("recognises the app-owned tools bare or qualified by their own server, and nothing else", () => {
    expect(sharedBrowserToolKind("Browser")).toBe("Browser");
    expect(sharedBrowserToolKind("mcp__mono-agent-shared-browser__BrowserHandoff")).toBe("BrowserHandoff");
    expect(sharedBrowserToolKind("mcp__mono-agent-shared-browser__BrowserStatus")).toBe("BrowserStatus");
    for (const name of ["mcp__playwright__Browser", "browser", "Browser_click", "mcp__mono-agent-shared-browser__Eval", undefined]) {
      expect(sharedBrowserToolKind(name), String(name)).toBeUndefined();
    }
  });

  it("counts a BrowserHandoff waiting for the user as asking, like AskUser", () => {
    const call = (toolName: string, status: "running" | "complete"): WebMessagePart => ({ type: "tool-call", toolCallId: toolName + status, toolName, status } as WebMessagePart);
    expect(runActivityFromParts([call("mcp__mono-agent-shared-browser__Browser", "running")]).phase).toBe("working");
    expect(runActivityFromParts([call("mcp__mono-agent-shared-browser__BrowserHandoff", "running")]).phase).toBe("asking");
    expect(runActivityFromParts([call("mcp__mono-agent-shared-browser__BrowserHandoff", "complete")]).phase).toBe("working");
  });
});
