import { describe, expect, it } from "vitest";

import { tabRowView, type TabRowState } from "../panel-model.js";
import type { PanelTab } from "../shared.js";

const tab = (overrides: Partial<PanelTab> = {}): PanelTab => ({
  tabId: 7, epoch: 3, host: "shop.example.test", title: "Example shop", restricted: null, group: { kind: "none" }, ...overrides,
});

const state = (overrides: Partial<TabRowState> = {}): TabRowState => ({
  connection: { consoleUrl: "http://localhost:5050", status: "connected", detail: null },
  consoleReady: true,
  context: { consoleOrigin: "http://localhost:5050", consoleGeneration: 1, sourceId: "agent-one", threadId: "thread-layout", title: "Fix the example checkout layout", shareable: true },
  target: { windowId: 1, relay: { connected: true, share: true }, tab: tab() },
  pending: null, result: null, superseded: false,
  ...overrides,
});

describe("the panel's tab row", () => {
  it("offers nothing while the panel shows how to reload the extension", () => {
    const shared = tab({ group: { kind: "conversation", groupId: 101, thread: "thread-layout", title: "mono · Fix the example…", color: "blue", origin: "user" } });
    for (const target of [state().target, { windowId: 1, relay: { connected: true, share: true }, tab: shared }]) {
      expect(tabRowView(state({ target, blocked: "Reload mono-agent for Chrome" }))).toEqual({
        text: "Reload mono-agent for Chrome: Chrome is not shared from this panel.", tone: "muted", swatch: null, action: null,
      });
    }
  });

  it("offers Share naming the conversation, with the full title in the accessible name", () => {
    expect(tabRowView(state())).toEqual({
      text: "shop.example.test", tone: "muted", swatch: null,
      action: { kind: "share", label: "Share with “Fix the example checkout…”", ariaLabel: "Share shop.example.test with the conversation “Fix the example checkout layout”", busy: false },
    });
    expect(tabRowView(state({ pending: { action: "share" } })).action).toMatchObject({ label: "Sharing…", busy: true });
  });

  it("offers Stop sharing on a shared tab, for this or another conversation", () => {
    const shared = tab({ group: { kind: "conversation", groupId: 101, thread: "thread-layout", title: "mono · Fix the example…", color: "blue", origin: "user" } });
    expect(tabRowView(state({ target: { windowId: 1, relay: { connected: true, share: true }, tab: shared } }))).toEqual({
      text: "Shared with this conversation · shop.example.test", tone: "shared", swatch: "#1a73e8",
      action: { kind: "unshare", label: "Stop sharing", ariaLabel: "Stop sharing shop.example.test with this conversation", busy: false },
    });
    const elsewhere = tab({ group: { kind: "conversation", groupId: 102, thread: "thread-other", title: "mono · Compare plans", color: "green", origin: "agent" } });
    // Offline too: stopping is a local edit.
    const view = tabRowView(state({ connection: { consoleUrl: "http://localhost:5050", status: "disconnected", detail: null }, target: { windowId: 1, relay: { connected: false, share: false }, tab: elsewhere } }));
    expect(view).toMatchObject({ text: "Shared with “Compare plans”", action: { kind: "unshare", ariaLabel: "Stop sharing shop.example.test with “mono · Compare plans”" } });
  });

  it("explains every state in which nothing can be shared, without an action", () => {
    const cases: Array<[Partial<TabRowState>, string]> = [
      [{ target: { windowId: 1, relay: { connected: true, share: true }, tab: tab({ restricted: "chrome_page" }) } }, "Chrome doesn't let mono-agent use this page."],
      [{ target: { windowId: 1, relay: { connected: true, share: true }, tab: tab({ restricted: "console_page" }) } }, "This is the console."],
      [{ target: { windowId: 1, relay: { connected: true, share: true }, tab: tab({ restricted: "pinned" }) } }, "Unpin this tab to share it."],
      [{ target: { windowId: 1, relay: { connected: true, share: true }, tab: tab({ restricted: "private_window" }) } }, "Tabs in private windows aren't shared."],
      [{ target: { windowId: 1, relay: { connected: true, share: true }, tab: tab({ group: { kind: "other", groupId: 5, title: "Work" } }) } }, "In the tab group “Work”. Drag it out of the group to share it."],
      [{ connection: { consoleUrl: "http://localhost:5050", status: "disconnected", detail: null } }, "Not connected to the console."],
      [{ consoleReady: false }, "Waiting for the console…"],
      [{ context: null }, "Waiting for the console…"],
      [{ target: { windowId: 1, relay: { connected: true, share: false }, tab: tab() } }, "Update the console to share from here, or drag the tab into the conversation's group."],
      [{ context: { consoleOrigin: "http://localhost:5050", consoleGeneration: 1, sourceId: null, threadId: null, title: null, shareable: null } }, "Open a conversation to share this tab."],
      [{ context: { consoleOrigin: "http://localhost:5050", consoleGeneration: 1, sourceId: "agent-one", threadId: null, title: null, shareable: null } }, "Send a first message to share tabs with this conversation."],
      [{ context: { consoleOrigin: "http://localhost:5050", consoleGeneration: 1, sourceId: "agent-one", threadId: "cron-1", title: "Nightly", shareable: false } }, "This conversation can't use Chrome."],
      [{ superseded: true }, "Another mono-agent panel is open for this window."],
      [{ target: { windowId: 1, relay: { connected: true, share: true }, tab: null } }, "No tab is open in this window."],
    ];
    for (const [overrides, text] of cases) expect(tabRowView(state(overrides)), text).toEqual({ text, tone: "muted", swatch: null, action: null });
  });

  it("shows the outcome of the last request in the row", () => {
    expect(tabRowView(state({ result: { ok: false, action: "share", text: "The tab changed. Check it and try again." } })))
      .toMatchObject({ text: "The tab changed. Check it and try again.", tone: "error", action: { kind: "share" } });
  });
});
