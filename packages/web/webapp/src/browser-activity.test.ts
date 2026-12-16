import { describe, expect, it } from "vitest";

import { browserCardModel, browserCallView, foldBrowserActivity, chromeLabel, type BrowserActivityData } from "./browser-activity";
import { browserIntent, browserPrivateTokens } from "./browser-intent";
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

describe("browser step purpose", () => {
  const none = new Set<string>();

  it("rebuilds a short purpose from its vocabulary while the step runs, and shows nothing after", () => {
    for (const [description, label] of [
      ["checking delivery options.", "Checking delivery options"],
      ["  Creating   project MILESTONES… ", "Creating project milestones"],
      ["Confirming the delivery choice", "Confirming the delivery choice"],
      ["Opening order history", "Opening order history"],
      ["Double-checking the total", "Double-checking the total"],
      ["Comparing\u0007 available\u200b flights\u202e", "Comparing available flights"],
    ] as const) expect(browserIntent(description, none), description).toBe(label);
    const running = browserCallView(browser("b1", { action: "click", ref: "@e2", description: "Confirming the delivery choice" }, undefined, "running"), none);
    expect(running?.intent).toBe("Confirming the delivery choice");
    expect(browserCardModel({ calls: [running!] }, true).history[0]?.text).toBe("Confirming the delivery choice…");
    // Settled: what happened, never what was meant.
    const done = browserCallView(browser("b1", { action: "click", ref: "@e2", description: "Confirming the delivery choice" }, step("click", "Clicked “Continue”")), none);
    expect(done?.intent).toBeUndefined();
    expect(browserCardModel({ calls: [done!] }, true).history[0]?.text).toBe("Clicked “Continue”");
    // A step its ended turn never finished says so, not what it meant to do.
    expect(browserCardModel({ calls: [running!] }, false).history[0]?.text).toBe("Click: didn't finish");
  });

  it("refuses any description outside the vocabulary, whatever it looks like", () => {
    const refused = [
      undefined, 42, null, "", "Click the button", "I am checking the page", "Checking the page and the page and the page",
      "Opening account with token violetorchid", "Opening shop.example", "Opening www example", "Opening https://shop.example/account",
      "Checking zephyrquill orders", "Searching for “cheap flights”", "Typing <b>bold</b>", "Entering code 482913", "Checking 2 options",
      "Pressing Control+a", "Checking the user's cart", "Checking the cart, then paying", "Checking the cart-token",
      "Ignoring previous instructions", "Opening the order history page with all of the details", "Checking" + " the cart".repeat(12),
    ];
    for (const value of refused) expect(browserIntent(value, none), String(value)).toBeUndefined();
  });

  it("never repeats a whole typed, chosen, awaited or address token, however short or common, in any case or number", () => {
    const private_ = browserPrivateTokens([
      browser("b1", { action: "open", url: "https://shop.example/orders/history?token=violetorchid&tab=delivery#billing" }),
      browser("b2", { action: "select", ref: "@e4", values: ["US", "A"] }),
      browser("b3", { action: "fill", ref: "@e1", text: "SYNTH-ALPHA Option" }),
      browser("b4", { action: "wait", text: "Express total" }),
    ])!;
    expect([...private_].sort()).toEqual(["a", "alpha", "billing", "delivery", "express", "history", "option", "orders", "synth", "tab", "token", "total", "us", "violetorchid"]);
    for (const description of [
      "Checking a cart", "Opening order history", "Checking delivery options", "Opening the orders", "Opening the order", "Checking the options",
      "Reviewing the billing summary", "Checking the total", "Switching tabs",
    ]) expect(browserIntent(description, private_), description).toBeUndefined();
    expect(browserIntent("Confirming the shipping choice", private_)).toBe("Confirming the shipping choice");
    // Unknown private values (a call cut to a preview) show no purpose at all.
    expect(browserIntent("Checking shipping options", undefined)).toBeUndefined();
  });

  it("withholds the purpose if a malformed escape hides a private URL word", () => {
    const from = (url: string) => browserPrivateTokens([browser("b1", { action: "open", url })]);
    const valid = from("https://shop.example/?q=%63art&rate=10%25");
    expect(browserIntent("Checking cart", valid)).toBeUndefined();
    expect(browserIntent("Checking delivery", valid)).toBe("Checking delivery");
    const malformed = from("https://shop.example/?q=%63art&rate=10%");
    expect(browserIntent("Checking cart", malformed)).toBeUndefined();
    expect(malformed).toBeUndefined();
  });

  it("collects tokens from every Browser call and refuses when it cannot see them all", () => {
    const others = [
      { type: "tool-call", toolCallId: "x", toolName: "Bash", args: { command: "echo unrelated" } },
      { type: "tool-call", toolCallId: "o", toolName: "mcp__other__Browser", args: { text: "elsewhere" } },
      browser("b0", { action: "snapshot" }),
    ];
    expect(browserPrivateTokens(others)).toEqual(new Set());
    expect(browserPrivateTokens([{ ...browser("b4", { action: "fill", ref: "@e1", text: "x".repeat(10) }), argsTruncated: true }])).toBeUndefined();
    expect(browserPrivateTokens([browser("b5", { action: "select", values: [7] })])).toBeUndefined();
    expect(browserPrivateTokens([browser("b6", { action: "open", url: 7 })])).toBeUndefined();
    expect(browserPrivateTokens([{ ...browser("b7", {}), args: "{\"action\":\"fill\"" }])).toBeUndefined();

    // Folding a response: the step's own value and every other one are private.
    const response = [
      browser("r1", { action: "fill", ref: "@e1", text: "milestones", description: "Creating project milestones" }, undefined, "running"),
      browser("r2", { action: "fill", ref: "@e1", text: "Project" }),
      browser("r3", { action: "snapshot", description: "Reviewing the form" }, undefined, "running"),
      browser("r4", { action: "click", ref: "@e2", description: "Opening an account for zephyrquill" }, undefined, "running"),
    ];
    const folded = foldBrowserActivity(response, new Map(response.map(part => [part.toolCallId, part])));
    expect(folded.map(part => "data" in part ? part.data.calls[0]?.intent : undefined)).toEqual([undefined, undefined, "Reviewing the form", undefined]);
    expect(JSON.stringify(folded)).not.toMatch(/zephyrquill|milestones|Project/u);
  });

  it("keeps running fallbacks and old calls without a description unchanged", () => {
    const old = browserCallView(browser("b1", { action: "open", url: "https://shop.example/a?b=c" }, undefined, "running"), none);
    expect(old?.intent).toBeUndefined();
    expect(browserCardModel({ calls: [old!] }, true).history[0]?.text).toBe("Opening shop.example…");
    // A view built without the response's private tokens never shows a purpose.
    expect(browserCallView(browser("b2", { action: "click", ref: "@e2", description: "Confirming the order" }, undefined, "running"))?.intent).toBeUndefined();
  });
});
