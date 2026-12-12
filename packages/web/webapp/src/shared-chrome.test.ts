import { describe, expect, it } from "vitest";

import { sharedChromeChip } from "./shared-chrome";

type WebBrowserStatus = import("../../src/contracts.js").WebBrowserStatus;

const thread = { id: "thread-a" };
const status = (patch: Partial<WebBrowserStatus> = {}): WebBrowserStatus => ({
  connected: true, extension: { version: "0.1.0", protocol: 1, connectedAt: "2030-01-02T12:00:00.000Z" }, groups: [], handoffs: [], ...patch,
});
const group = (driver: "agent" | "user" | "idle", threadId = "thread-a") => ({ threadId, tabCount: 3, sharedTabCount: 1, agentConnected: true, driver });
const handoff = { handoffId: "h1", threadId: "thread-a", reason: "Sign in, then press Done.", expiresAt: "2030-01-02T12:10:00.000Z" };

describe("the shared Chrome chip state", () => {
  it("maps the relay status to one conversation's chip", () => {
    expect(sharedChromeChip(status(), thread, false)).toEqual({ kind: "on", tabCount: 0 });
    expect(sharedChromeChip(status({ groups: [group("idle")] }), thread, true)).toEqual({ kind: "on", tabCount: 3 });
    expect(sharedChromeChip(status({ groups: [group("agent")] }), thread, true)).toEqual({ kind: "agent-driving", tabCount: 3 });
    expect(sharedChromeChip(status({ groups: [group("user")] }), thread, true)).toEqual({ kind: "user-driving", tabCount: 3 });
    // Another conversation's activity is not this one's.
    expect(sharedChromeChip(status({ groups: [group("agent", "thread-b")] }), thread, true)).toEqual({ kind: "on", tabCount: 0 });
  });

  it("puts a waiting handoff first, even while Chrome is away", () => {
    expect(sharedChromeChip(status({ groups: [group("user")], handoffs: [handoff] }), thread, true)).toEqual({ kind: "needs-you", handoff });
    expect(sharedChromeChip(status({ connected: false, extension: null, handoffs: [handoff] }), thread, false)).toEqual({ kind: "needs-you", handoff });
    expect(sharedChromeChip(status({ handoffs: [{ ...handoff, threadId: "thread-b" }] }), thread, true)).toEqual({ kind: "on", tabCount: 0 });
  });

  it("shows off only to a console that has seen the extension, and nothing on trigger threads or before the first read", () => {
    const away = status({ connected: false, extension: null });
    expect(sharedChromeChip(away, thread, true)).toEqual({ kind: "off" });
    expect(sharedChromeChip(away, thread, false)).toBeNull();
    expect(sharedChromeChip(status({ groups: [group("agent")] }), { ...thread, trigger: { kind: "cron" } }, true)).toBeNull();
    expect(sharedChromeChip(null, thread, true)).toBeNull();
    expect(sharedChromeChip(status(), null, true)).toBeNull();
  });
});
