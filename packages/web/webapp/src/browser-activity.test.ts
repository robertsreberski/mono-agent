import { describe, expect, it } from "vitest";

import { browserCardModel, browserCallView, foldBrowserActivity, chromeLabel, type BrowserActivityData } from "./browser-activity";
import { clusterToolCalls } from "./activity-clustering";

const step = (action: string, summary: string, extra: Record<string, unknown> = {}) => ({
  schema: 1, browser: "shared", action, kind: action === "snapshot" ? "read" : action === "open" ? "nav" : "act", ok: true, summary,
  tab: { targetId: "T1", title: "Checkout", host: "shop.example" }, tabCount: 2, platform: "mac", ...extra,
});

const browser = (id: string, args: Record<string, unknown>, structuredResult?: unknown, status = "complete") => ({
  type: "tool-call", toolCallId: id, toolName: "mcp__mono-agent-shared-browser__Browser", args, status,
  ...(structuredResult === undefined ? {} : { structuredResult }),
});

describe("browser activity folding", () => {
  it("keeps each browser call in Activity in its original position", () => {
    const parts = [
      { type: "text", text: "Looking." },
      browser("b1", { action: "open", url: "https://shop.example/checkout?token=secret" }, step("open", "Opened “Checkout”")),
      { type: "tool-call", toolCallId: "x1", toolName: "Bash", args: { command: "agent-browser click @e2" }, status: "complete" },
      browser("b2", { action: "fill", ref: "@e1", text: "morgan-private@example.com" }, step("fill", "Filled “Email”")),
      { type: "tool-call", toolCallId: "h1", toolName: "BrowserHandoff", args: { reason: "Sign in to the shop in Chrome, then press Done." }, status: "running" },
      { type: "tool-call", toolCallId: "o1", toolName: "mcp__other__Browser", args: {}, status: "complete" },
    ];
    const folded = foldBrowserActivity(parts, new Map());
    expect(folded.map((part) => part.type === "tool-call" ? (part as { toolCallId: string }).toolCallId : part.type))
      .toEqual(["text", "data-browser-activity", "x1", "data-browser-activity", "data-browser-activity", "o1"]);
    const data = { calls: folded.flatMap(part => "data" in part ? part.data.calls : []) };
    expect(data.calls.map((call) => call.toolCallId)).toEqual(["b1", "b2", "h1"]);
    // What the card may see: no typed text, no URL path or query.
    expect(JSON.stringify(data)).not.toMatch(/morgan-private|token=secret|checkout\?/u);
    // Bash agent-browser stays an ordinary row; nothing was parsed from its command.
    expect(folded[2]).toBe(parts[2]);
    // Clustering still sees the remaining tool calls as before.
    expect(clusterToolCalls(folded as never)).toHaveLength(6);
  });

  it("keeps only site names from URLs embedded in page titles, results and handoff requests", () => {
    const title = "See https://someone@example.test/path?private#fragment";
    const call = browserCallView(browser("open", { action: "open" }, step("open", title, { tab: { title, host: "example.test/path?private" } })));
    expect(call?.step?.tab).toEqual({ title: "See example.test", host: "example.test" });
    expect(call?.step?.summary).toBe("See example.test");
    const handoff = browserCallView({ toolCallId: "handoff", toolName: "BrowserHandoff", args: { reason: `${title} or file:///private` } });
    expect(handoff?.reason).toBe("See example.test or site");
  });

  it("leaves a turn without shared-browser calls untouched", () => {
    const parts = [{ type: "tool-call", toolCallId: "r1", toolName: "Read", status: "complete" }];
    expect(foldBrowserActivity(parts, new Map())).toEqual(parts);
  });
});

describe("browser card model", () => {
  const data = (calls: ReturnType<typeof browserCallView>[]): BrowserActivityData => ({ calls: calls.filter((call) => call !== undefined) });

  it("tells where, what changed and whether the agent waits for the user", () => {
    const model = browserCardModel(data([
      browserCallView(browser("b1", { action: "open", url: "https://shop.example/" }, step("open", "Opened “Checkout”"))),
      browserCallView(browser("b2", { action: "snapshot" }, step("snapshot", "Read the page"))),
      browserCallView(browser("b3", { action: "select" }, step("select", "Selected an option in “Delivery”"))),
      browserCallView({ toolCallId: "h1", toolName: "BrowserHandoff", args: { reason: "Sign in to the shop in Chrome, then press Done." }, status: "running" }),
    ]), true);
    expect(chromeLabel(model.platform)).toBe("Chrome on Mac");
    expect(model.tabCount).toBe(2);
    expect(model.history.map((item) => item.text)).toEqual(["Opened “Checkout”", "Read the page", "Selected an option in “Delivery”", "Waiting for you"]);
    expect(model.waiting).toEqual({ toolCallId: "h1", reason: "Sign in to the shop in Chrome, then press Done." });
    expect(model.lastTab).toEqual({ targetId: "T1", title: "Checkout", host: "shop.example" });
    expect(model.running).toBe(true);
  });

  it("settles honestly: no waiting after the turn, handoff outcomes, failures in words, mixed modes", () => {
    const model = browserCardModel(data([
      browserCallView(browser("b1", { action: "open" }, step("open", "Opened “Checkout”"))),
      browserCallView(browser("b2", { action: "fill" }, { ...step("fill", "Fill a field"), ok: false, error: { code: "password_field_requires_user" } })),
      browserCallView({ toolCallId: "h1", toolName: "BrowserHandoff", args: { reason: "Sign in." }, status: "complete", result: [{ type: "text", text: "{\"outcome\":\"done\"}" }] }),
      browserCallView(browser("b3", { action: "open", browser: "isolated" }, step("open", "Opened “Docs”", { browser: "isolated", tab: { title: "Docs", host: "docs.example" } }))),
      browserCallView(browser("b4", { action: "click" }, undefined, "running")),
    ]), false);
    expect(model.waiting).toBeUndefined();
    expect(model.running).toBe(false);
    expect(model.history.map((item) => [item.text, item.state])).toEqual([
      ["Opened “Checkout”", "done"],
      ["Left a password or code field for you", "failed"],
      ["You finished", "done"],
      ["Opened “Docs”", "done"],
      // A call its ended turn never finished is not shown as still working.
      ["Click: didn't finish", "failed"],
    ]);
    expect(model.modes).toEqual(["shared", "isolated"]);
  });

  it("shows every status check and every call without an outcome for what it was, never as a success it cannot know", () => {
    const status = (id: string, result: unknown, callStatus = "complete") => browserCallView({ toolCallId: id, toolName: "BrowserStatus", args: {}, status: callStatus, result });
    const model = browserCardModel(data([
      status("s1", [{ type: "text", text: JSON.stringify({ connected: true, tabs: [] }) }]),
      status("s2", [{ type: "text", text: JSON.stringify({ connected: false, reason: "extension_not_connected" }) }]),
      status("s3", [{ type: "text", text: JSON.stringify({ error: "shared_browser_revoked" }) }], "failed"),
      browserCallView(browser("b1", { action: "snapshot" })),
      browserCallView(browser("b2", { action: "click" }, undefined, "failed")),
    ]), false);
    expect(model.history.map((item) => [item.text, item.state])).toEqual([
      ["Checked Chrome", "done"],
      ["Checked Chrome: not connected", "failed"],
      ["Couldn't check Chrome", "failed"],
      ["Read the page: finished", "done"],
      ["Click: failed", "failed"],
    ]);
    // A status-only turn still has a card with its steps.
    expect(browserCardModel(data([status("s1", [{ type: "text", text: "{\"connected\":true}" }], "running")]), true).history)
      .toEqual([expect.objectContaining({ text: "Checking Chrome…", state: "running" })]);
  });

  it("keeps the tab a waiting request names, and only a bounded id", () => {
    const waiting = browserCardModel(data([
      browserCallView(browser("b1", { action: "open" }, step("open", "Opened “Checkout”"))),
      browserCallView({ toolCallId: "h1", toolName: "BrowserHandoff", args: { reason: "Approve the code on the second tab.", targetId: "T2" }, status: "running" }),
    ]), true);
    expect(waiting.waiting).toEqual({ toolCallId: "h1", reason: "Approve the code on the second tab.", targetId: "T2" });
    expect(waiting.lastTab?.targetId).toBe("T1");
    expect(browserCallView({ toolCallId: "h2", toolName: "BrowserHandoff", args: { reason: "x", targetId: "T".repeat(200) }, status: "running" })?.targetId).toBeUndefined();
  });

  it("ignores structured results that are not the Browser tool's schema", () => {
    expect(browserCallView(browser("b", { action: "open" }, { schema: 2, summary: "forged" }))?.step).toBeUndefined();
    expect(browserCallView({ toolCallId: "x", toolName: "Bash", status: "complete" })).toBeUndefined();
  });
});
