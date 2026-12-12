import { afterEach, describe, expect, it, vi } from "vitest";

import {
  PICK_LIMITS,
  allowedExtensionOrigins,
  detectSidePanelEmbed,
  enqueuePick,
  hasPendingPicks,
  isTrustedExtensionEvent,
  listenForExtensionPicks,
  parsePickMessage,
  pickAttachmentFiles,
  pickNote,
  PICK_WAIT_MS,
  postToExtension,
  reportPickResult,
  reportWaitingPicks,
  resetExtensionBridgeForTests,
  returnPendingPick,
  takePendingPicks,
  type ExtensionPick,
} from "./extension-bridge";

const ID = "kehghgpcncogfhnhfjcflnclopebgfcj";
const ORIGIN = `chrome-extension://${ID}`;

const message = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  type: "mono-agent/pick", version: 1, id: "pick-1",
  page: { url: "https://shop.example/checkout", title: "Checkout" },
  element: { selector: "#pay", html: "<button id=\"pay\">Pay</button>", text: "Pay" },
  ...overrides,
});

afterEach(() => {
  resetExtensionBridgeForTests();
  sessionStorage.clear();
});

describe("extension origins", () => {
  it("allows only well-formed Chrome extension ids", () => {
    expect([...allowedExtensionOrigins([ID, "*", "https://example.com", "ABCDEFGHIJKLMNOPABCDEFGHIJKLMNOP", 7, undefined])]).toEqual([ORIGIN]);
    expect(allowedExtensionOrigins(undefined).size).toBe(0);
  });

  it("trusts an event only from the parent window and an allowed origin", () => {
    const parent = {} as Window;
    const origins = allowedExtensionOrigins([ID]);
    expect(isTrustedExtensionEvent({ origin: ORIGIN, source: parent as MessageEventSource }, parent, origins)).toBe(true);
    expect(isTrustedExtensionEvent({ origin: ORIGIN, source: {} as MessageEventSource }, parent, origins)).toBe(false);
    expect(isTrustedExtensionEvent({ origin: "chrome-extension://abcdefghijklmnopabcdefghijklmnop", source: parent as MessageEventSource }, parent, origins)).toBe(false);
    expect(isTrustedExtensionEvent({ origin: ORIGIN, source: parent as MessageEventSource }, null, origins)).toBe(false);
  });
});

describe("pick messages", () => {
  it("accepts a bounded version 1 pick with an optional PNG screenshot and box", () => {
    const screenshot = new Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" });
    const rect = { x: 1, y: 2, width: 30, height: 40 };
    expect(parsePickMessage(message({ screenshot, element: { selector: "#pay", html: "", text: "", rect } }))).toEqual({
      id: "pick-1", page: { url: "https://shop.example/checkout", title: "Checkout" },
      element: { selector: "#pay", html: "", text: "", rect }, screenshot,
    });
    expect(parsePickMessage(message({ page: { url: "http://localhost:5173/", title: "" } }))?.page.url).toBe("http://localhost:5173/");
  });

  it.each([
    ["another type", { type: "mono-agent/ready" }],
    ["another version", { version: 2 }],
    ["a missing id", { id: "" }],
    ["a non-web page", { page: { url: "javascript:alert(1)", title: "x" } }],
    ["a file page", { page: { url: "file:///etc/hosts", title: "x" } }],
    ["an oversized title", { page: { url: "https://shop.example/", title: "t".repeat(PICK_LIMITS.title + 1) } }],
    ["an empty selector", { element: { selector: " ", html: "", text: "" } }],
    ["oversized HTML", { element: { selector: "#a", html: "h".repeat(PICK_LIMITS.html + 1), text: "" } }],
    ["a NUL in text", { element: { selector: "#a", html: "", text: "a\0b" } }],
    ["a negative box", { element: { selector: "#a", html: "", text: "", rect: { x: 0, y: 0, width: -1, height: 1 } } }],
    ["a non-PNG screenshot", { screenshot: new Blob(["<svg/>"], { type: "image/svg+xml" }) }],
    ["an empty screenshot", { screenshot: new Blob([], { type: "image/png" }) }],
    ["a screenshot that is not a Blob", { screenshot: "data:image/png;base64,AAAA" }],
  ])("rejects %s", (_label, overrides) => {
    expect(parsePickMessage(message(overrides))).toBeUndefined();
  });

  it("rejects non-records", () => {
    for (const value of [null, undefined, "mono-agent/pick", [message()], 1]) expect(parsePickMessage(value)).toBeUndefined();
  });
});

/** Listen like the side panel bridge does, and return what the console reported to the panel. */
function wireReports(): () => Array<[string, string]> {
  const parent = { postMessage: vi.fn() } as unknown as Window;
  const win = { parent, addEventListener: vi.fn(), removeEventListener: vi.fn() } as unknown as Window;
  listenForExtensionPicks(win, allowedExtensionOrigins([ID]), () => undefined);
  return () => vi.mocked(parent.postMessage).mock.calls.map(([data]) => [(data as { id: string }).id, (data as { outcome: string }).outcome]);
}

const details = {
  schema: 1,
  element: { descriptor: "button#save.primary", role: "button", name: "Save order", inShadowRoot: false },
  viewport: { width: 1280, height: 900, devicePixelRatio: 2, scrollX: 0, scrollY: 340, colorScheme: "light" },
  styles: { display: "inline-block", width: "400px", "flex-shrink": "0" },
  ancestors: [{ descriptor: "div.card", box: { x: 0, y: 600, width: 300, height: 60 }, layout: { display: "flex", overflow: "hidden" } }],
  siblings: { before: [{ descriptor: "span.label", box: { x: 12, y: 610, width: 80, height: 20 }, layout: { display: "inline" } }], after: [] },
  children: { count: 0, first: [] },
  flags: [{ kind: "clipped", by: "div.card", overflow: "hidden" }, { kind: "covered", by: "div.toast" }],
  source: { file: "src/components/OrderSummary.tsx", line: 42, column: 7, via: "react-dev-inspector", distance: 1, shortened: false },
  redactions: 0,
} as const;

describe("pick targets and details", () => {
  it("accepts the target, sharing state, details, redaction count and screenshot reason", () => {
    const parsed = parsePickMessage(message({
      target: { sourceId: "agent-one", threadId: "thread-one" },
      page: { url: "https://shop.example/checkout", title: "Checkout", sharedHere: false },
      element: { selector: "#pay", html: "", text: "", details },
      redactions: 3,
      screenshotOmitted: "A password, payment or one-time-code field is next to the element.",
    }));
    expect(parsed).toMatchObject({
      target: { sourceId: "agent-one", threadId: "thread-one" }, page: { sharedHere: false }, element: { details }, redactions: 3,
      screenshotOmitted: "A password, payment or one-time-code field is next to the element.",
    });
    // Invalid details cost the details, not the pick.
    expect(parsePickMessage(message({ element: { selector: "#pay", html: "", text: "", details: { schema: 1 } } }))?.element).toEqual({
      selector: "#pay", html: "", text: "", detailsInvalid: true,
    });
    for (const bad of [{ target: { sourceId: "agent-one", threadId: "has space" } }, { target: "thread-one" }, { redactions: -1 }, { screenshotOmitted: "" }]) {
      expect(parsePickMessage(message(bad)), JSON.stringify(bad)).toBeUndefined();
    }
  });

  it("writes the layout facts, the declared source and the sharing state into the note", () => {
    const parsed = parsePickMessage(message({
      target: { sourceId: "agent-one", threadId: "thread-one" },
      page: { url: "https://shop.example/checkout?token=[redacted]", title: "Checkout", sharedHere: true },
      element: { selector: "#save", html: "<button id=\"save\">Save</button>", text: "Save", rect: { x: 100, y: 610, width: 400, height: 40 }, details },
      redactions: 2,
    }))!;
    const note = pickNote(parsed);
    expect(note).toContain("- Element: ` button#save.primary ` (button, “Save order”)");
    expect(note).toContain("- Box: 400×40 at (100, 610) · viewport 1280×900 at 2× · scrolled to (0, 340) · light scheme");
    expect(note).toContain("- Source hint: ` src/components/OrderSummary.tsx:42:7 ` — declared on its parent by the page's development build (react-dev-inspector); not verified.");
    expect(note).toContain("- Tab: shared with this conversation");
    expect(note).toContain("- Redacted: 2 values");
    expect(note).toContain("## Layout flags\n\n- Clipped by ` div.card ` (overflow: hidden)\n- Covered at its centre by ` div.toast `");
    expect(note).toContain("```css\ndisplay: inline-block;\nwidth: 400px;\nflex-shrink: 0;\n```");
    expect(note).toContain("1. ` div.card ` — 300×60 at (0, 600); display: flex; overflow: hidden");
    expect(note).toContain("- Before: ` span.label ` — 80×20 at (12, 610); display: inline");
    const undeclared = pickNote({ ...parsed, element: { ...parsed.element, details: { ...parsed.element.details!, source: null } }, page: { ...parsed.page, sharedHere: false } });
    expect(undeclared).toContain("- Source: not declared by this page.");
    expect(undeclared).toContain("- Tab: not shared with this conversation.");
  });
});

describe("pick attachments", () => {
  const pick = (overrides: Partial<ExtensionPick> = {}): ExtensionPick => ({
    id: "pick-1",
    page: { url: "https://shop.example/checkout", title: "Checkout\nstep 2" },
    element: { selector: "a[href=`x`]", html: "<code>```</code>", text: "Pay ``now``", rect: { x: 10.4, y: 20.6, width: 80, height: 30 } },
    ...overrides,
  });

  it("writes a note whose fences cannot be closed by the page content", () => {
    expect(pickNote(pick())).toBe([
      "# Picked element",
      "",
      "- Page: Checkout step 2 — <https://shop.example/checkout>",
      "- Selector: `` a[href=`x`] ``",
      "- Box: 80×30 at (10, 21)",
      "",
      "## Text",
      "",
      "```text",
      "Pay ``now``",
      "```",
      "",
      "## HTML excerpt",
      "",
      "````html",
      "<code>```</code>",
      "````",
      "",
    ].join("\n"));
  });

  it("names the note and screenshot per pick, note first", () => {
    const screenshot = new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" });
    const [note, png] = pickAttachmentFiles(pick({ screenshot }));
    expect([png?.name, png?.type, note?.name, note?.type]).toEqual(["picked-element.png", "image/png", "picked-element.md", "text/markdown"]);
    expect(note?.size).toBe(new TextEncoder().encode(pickNote(pick({ screenshot }))).length);
    expect(pickAttachmentFiles(pick()).map((file) => file.name)).toEqual(["picked-element-2.md"]);
  });

  it("keeps at most five picks waiting for a composer, oldest dropped first and reported expired", () => {
    const reports = wireReports();
    for (let index = 1; index <= 7; index += 1) enqueuePick(pick({ id: `pick-${String(index)}`, target: { sourceId: "agent-one", threadId: null } }), index);
    expect(reports()).toEqual([["pick-1", "expired"], ["pick-2", "expired"]]);
    expect(hasPendingPicks()).toBe(true);
    expect(takePendingPicks({ sourceId: "agent-one", threadId: null }, 10).map((entry) => entry.pick.id)).toEqual(["pick-3", "pick-4", "pick-5", "pick-6", "pick-7"]);
    expect(hasPendingPicks()).toBe(false);
  });

  it("gives a pick only to its own conversation's composer, says it waits, and expires it", () => {
    const reports = wireReports();
    const forOne = pick({ id: "pick-one", target: { sourceId: "agent-one", threadId: "thread-one" } });
    const forDraft = pick({ id: "pick-draft", target: { sourceId: "agent-one", threadId: null } });
    enqueuePick(forOne, 1_000);
    enqueuePick(forDraft, 1_000);
    expect(takePendingPicks({ sourceId: "agent-one", threadId: "thread-two" }, 2_000)).toEqual([]);
    expect(takePendingPicks({ sourceId: "agent-two", threadId: "thread-one" }, 2_000)).toEqual([]);
    expect(reports()).toEqual([["pick-one", "waiting"], ["pick-draft", "waiting"]]);
    expect(takePendingPicks({ sourceId: "agent-one", threadId: "thread-one" }, 3_000).map((entry) => entry.pick.id)).toEqual(["pick-one"]);
    reportWaitingPicks();
    // Each waiting pick says so once; an unopened conversation's pick expires.
    expect(reports()).toHaveLength(2);
    expect(takePendingPicks({ sourceId: "agent-one", threadId: "thread-one" }, 1_000 + PICK_WAIT_MS + 1)).toEqual([]);
    expect(reports().at(-1)).toEqual(["pick-draft", "expired"]);
    expect(hasPendingPicks()).toBe(false);
  });

  it("answers a repeated pick with what really became of it, and takes it again only after it failed, expired or was interrupted", () => {
    const reports = wireReports();
    const key = { sourceId: "agent-one", threadId: "thread-one" };
    const again = () => enqueuePick(pick({ id: "pick-again", target: key }));
    again();
    again();
    // Still queued: it waits, and there is one copy.
    expect(reports()).toEqual([["pick-again", "waiting"]]);
    const [taken] = takePendingPicks(key);
    expect(taken?.pick.id).toBe("pick-again");
    // Being added: a retry is told so, never "attached" before the uploads finished.
    again();
    expect(reports().at(-1)).toEqual(["pick-again", "adding"]);
    expect(hasPendingPicks()).toBe(false);
    reportPickResult("pick-again", "failed");
    // Failed: the user's Add again is taken as a new attempt.
    again();
    expect(takePendingPicks(key)).toHaveLength(1);
    reportPickResult("pick-again", "attached");
    again();
    expect(reports().at(-1)).toEqual(["pick-again", "attached"]);
    expect(hasPendingPicks()).toBe(false);
    // A partial pick stays partial (its note is in the message box).
    enqueuePick(pick({ id: "pick-partial", target: key }));
    takePendingPicks(key);
    reportPickResult("pick-partial", "partial");
    enqueuePick(pick({ id: "pick-partial", target: key }));
    expect(reports().at(-1)).toEqual(["pick-partial", "partial"]);
    // Interrupted (the conversation changed during the uploads): the retry is taken.
    enqueuePick(pick({ id: "pick-cut", target: key }));
    takePendingPicks(key);
    reportPickResult("pick-cut", "interrupted");
    enqueuePick(pick({ id: "pick-cut", target: key }));
    expect(takePendingPicks(key).map((item) => item.pick.id)).toEqual(["pick-cut"]);
  });

  it("puts a returned pick back by age, keeps its expiry, and never returns one that already ended", () => {
    const reports = wireReports();
    const key = { sourceId: "agent-one", threadId: "thread-one" };
    enqueuePick(pick({ id: "pick-old", target: key }), 1_000);
    const [old] = takePendingPicks(key, 1_000);
    for (let index = 1; index <= 5; index += 1) enqueuePick(pick({ id: `pick-${String(index)}`, target: { sourceId: "agent-one", threadId: "thread-two" } }), 2_000 + index);
    // Returned into a full queue: the oldest (itself) is what goes, reported expired.
    returnPendingPick(old!, 3_000);
    expect(reports().at(-1)).toEqual(["pick-old", "expired"]);
    expect(takePendingPicks(key, 3_000)).toEqual([]);
    // A pick whose outcome is known is not queued again by a late return.
    enqueuePick(pick({ id: "pick-done", target: key }), 4_000);
    const [done] = takePendingPicks(key, 4_000);
    reportPickResult("pick-done", "attached");
    returnPendingPick(done!, 4_000);
    expect(takePendingPicks(key, 4_000)).toEqual([]);
    // A returned pick still expires from when it arrived, not from its return.
    resetExtensionBridgeForTests();
    const later = wireReports();
    enqueuePick(pick({ id: "pick-wait", target: key }), 10_000);
    const [wait] = takePendingPicks(key, 10_000);
    returnPendingPick(wait!, 10_000 + PICK_WAIT_MS - 1);
    expect(takePendingPicks({ sourceId: "agent-one", threadId: "thread-three" }, 10_000 + PICK_WAIT_MS)).toEqual([]);
    expect(later().at(-1)).toEqual(["pick-wait", "expired"]);
  });

  it("wakes to expire the oldest waiting pick on time, even while newer picks keep arriving", () => {
    vi.useFakeTimers({ now: 0 });
    try {
      const reports = wireReports();
      const elsewhere = { sourceId: "agent-one", threadId: "thread-two" };
      enqueuePick(pick({ id: "pick-first", target: elsewhere }));
      vi.advanceTimersByTime(PICK_WAIT_MS - 1_000);
      enqueuePick(pick({ id: "pick-second", target: elsewhere }));
      vi.advanceTimersByTime(1_000);
      expect(reports()).toEqual([["pick-first", "expired"]]);
      vi.advanceTimersByTime(PICK_WAIT_MS);
      expect(reports()).toEqual([["pick-first", "expired"], ["pick-second", "expired"]]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("window wiring", () => {
  it("listens only to the parent and posts only to allowed origins", () => {
    const listeners: ((event: MessageEvent) => void)[] = [];
    const parent = { postMessage: vi.fn() } as unknown as Window;
    const win = {
      parent,
      addEventListener: (_type: string, listener: (event: MessageEvent) => void) => listeners.push(listener),
      removeEventListener: vi.fn(),
    } as unknown as Window;
    const onPick = vi.fn();
    const stop = listenForExtensionPicks(win, allowedExtensionOrigins([ID]), onPick);
    listeners[0]?.({ origin: ORIGIN, source: parent, data: message() } as unknown as MessageEvent);
    listeners[0]?.({ origin: ORIGIN, source: win, data: message() } as unknown as MessageEvent);
    expect(onPick).toHaveBeenCalledTimes(1);
    stop();
    expect(win.removeEventListener).toHaveBeenCalledTimes(1);
    postToExtension(parent, allowedExtensionOrigins([ID, "abcdefghijklmnopabcdefghijklmnop"]), { type: "mono-agent/ready" });
    expect(vi.mocked(parent.postMessage).mock.calls).toEqual([
      [{ type: "mono-agent/ready", version: 1 }, ORIGIN],
      [{ type: "mono-agent/ready", version: 1 }, "chrome-extension://abcdefghijklmnopabcdefghijklmnop"],
    ]);
  });

  it("is embedded only when framed and asked, and stays embedded across a reload of the frame", () => {
    const framed = (search: string): Window => ({
      parent: {} as Window,
      location: { href: `http://localhost:5050/${search}` },
      sessionStorage,
    }) as unknown as Window;
    expect(detectSidePanelEmbed(window)).toBe(false); // jsdom's top-level window
    expect(detectSidePanelEmbed(framed(""))).toBe(false);
    expect(detectSidePanelEmbed(framed("?embed=other"))).toBe(false);
    expect(detectSidePanelEmbed(framed("?embed=sidepanel"))).toBe(true);
    expect(detectSidePanelEmbed(framed(""))).toBe(true);
    const top = { parent: undefined as unknown as Window, location: { href: "http://localhost:5050/?embed=sidepanel" }, sessionStorage } as unknown as Window;
    (top as { parent: Window }).parent = top;
    expect(detectSidePanelEmbed(top)).toBe(false);
  });
});
