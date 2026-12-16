import { describe, expect, it } from "vitest";

import { browserCardModel, browserCallView, browserIntent, browserTypedValues, foldBrowserActivity, chromeLabel, type BrowserActivityData } from "./browser-activity";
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
  const TYPED = ["morgan-private@example.com", "Morgan Rivers 1990-05-17", "Express"];

  it("shows a short present-participle purpose while the step runs, and nothing after", () => {
    expect(browserIntent("checking delivery options.", TYPED)).toBe("Checking delivery options");
    expect(browserIntent("  Opening   the order history…  ", [])).toBe("Opening the order history");
    expect(browserIntent("Double-checking the total", [])).toBe("Double-checking the total");
    const running = browserCallView(browser("b1", { action: "click", ref: "@e2", description: "Confirming the delivery choice" }, undefined, "running"), []);
    expect(running?.intent).toBe("Confirming the delivery choice");
    expect(browserCardModel({ calls: [running!] }, true).history[0]?.text).toBe("Confirming the delivery choice…");
    // Settled: what happened, never what was meant.
    const done = browserCallView(browser("b1", { action: "click", ref: "@e2", description: "Confirming the delivery choice" }, step("click", "Clicked “Continue”")), []);
    expect(done?.intent).toBeUndefined();
    expect(browserCardModel({ calls: [done!] }, true).history[0]?.text).toBe("Clicked “Continue”");
    // A step its ended turn never finished says so, not what it meant to do.
    expect(browserCardModel({ calls: [running!] }, false).history[0]?.text).toBe("Click: didn't finish");
  });

  it("falls back to the action for anything that is not a plain purpose", () => {
    const refused = [
      undefined, 42, "", "ok", "Click the button", "I am checking things", "Checking" + " the page".repeat(10),
      "Opening https://shop.example/account?id=7", "Opening shop.example/orders", "Visiting www.example.test", "Emailing morgan@example.test",
      "Searching for “cheap flights”", "Searching for \"cheap flights\"", "Typing <b>bold</b>", "Entering code 482913", "Using token sk9f8a7b6",
      "Paying with card 4111 1111", "Pressing Control+a", "Reading averylongtokenlikewordthatgoesonandon",
      "Selecting ${secret}", "Filling the 1990 field",
    ];
    for (const value of refused) expect(browserIntent(value, []), String(value)).toBeUndefined();
    // Control and direction characters are removed, not rendered.
    expect(browserIntent("Checking\u0007 the\u200b page\u202e", [])).toBe("Checking the page");
  });

  it("never repeats anything typed, filled, chosen or awaited in the response, in any case or part", () => {
    expect(browserIntent("Entering morgan's email", TYPED)).toBeUndefined();
    expect(browserIntent("Filling in RIVERS as the name", TYPED)).toBeUndefined();
    expect(browserIntent("Choosing express delivery", TYPED)).toBeUndefined();
    expect(browserIntent("Entering MORGAN-PRIVATE details", TYPED)).toBeUndefined();
    // Common words alone are not a match.
    expect(browserIntent("Filling in the email field", ["the email of a fictional person"])).toBeUndefined();
    expect(browserIntent("Filling in the contact field", ["the email of a fictional person"])).toBe("Filling in the contact field");
    // Unknown typed values (a call the server cut to a preview) show no purpose at all.
    expect(browserIntent("Checking delivery options", undefined)).toBeUndefined();
  });

  it("collects typed values from every Browser call, earlier or later, and refuses when it cannot see them all", () => {
    const parts = [
      browser("b1", { action: "fill", ref: "@e1", text: "Morgan Rivers" }),
      browser("b2", { action: "select", ref: "@e4", values: ["Express", "Gift wrap"] }),
      browser("b3", { action: "wait", text: "Order placed" }),
      { type: "tool-call", toolCallId: "x", toolName: "Bash", args: { command: "echo unrelated" } },
      { type: "tool-call", toolCallId: "o", toolName: "mcp__other__Browser", args: { text: "elsewhere" } },
    ];
    expect(browserTypedValues(parts)).toEqual(["Morgan Rivers", "Express", "Gift wrap", "Order placed"]);
    expect(browserTypedValues([...parts, { ...browser("b4", { action: "fill", ref: "@e1", text: "x".repeat(10) }), argsTruncated: true }])).toBeUndefined();
    expect(browserTypedValues([browser("b5", { action: "select", values: [7] })])).toBeUndefined();
    expect(browserTypedValues([{ ...browser("b6", {}), args: "{\"action\":\"fill\"" }])).toBeUndefined();

    // Folding a response: a purpose naming a value typed in a LATER step is refused too.
    const response = [
      browser("r1", { action: "click", ref: "@e2", description: "Opening Morgan's profile" }, undefined, "running"),
      browser("r2", { action: "fill", ref: "@e1", text: "Morgan" }),
      browser("r3", { action: "snapshot", description: "Reviewing the form" }, undefined, "running"),
    ];
    const folded = foldBrowserActivity(response, new Map(response.map(part => [part.toolCallId, part])));
    const intents = folded.map(part => "data" in part ? part.data.calls[0]?.intent : undefined);
    expect(intents).toEqual([undefined, undefined, "Reviewing the form"]);
    expect(JSON.stringify(folded)).not.toMatch(/Morgan/u);
  });

  it("keeps running fallbacks and old calls without a description unchanged", () => {
    const old = browserCallView(browser("b1", { action: "open", url: "https://shop.example/a?b=c" }, undefined, "running"), []);
    expect(old?.intent).toBeUndefined();
    expect(browserCardModel({ calls: [old!] }, true).history[0]?.text).toBe("Opening shop.example…");
    // A view built without the response's typed values never shows a purpose.
    expect(browserCallView(browser("b2", { action: "click", ref: "@e2", description: "Confirming the order" }, undefined, "running"))?.intent).toBeUndefined();
  });
});
