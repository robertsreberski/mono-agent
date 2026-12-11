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
  postToExtension,
  resetExtensionBridgeForTests,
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

  it("names the screenshot and note per pick, screenshot first", () => {
    const screenshot = new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" });
    const [png, note] = pickAttachmentFiles(pick({ screenshot }));
    expect([png?.name, png?.type, note?.name, note?.type]).toEqual(["picked-element.png", "image/png", "picked-element.md", "text/markdown"]);
    expect(note?.size).toBe(new TextEncoder().encode(pickNote(pick({ screenshot }))).length);
    expect(pickAttachmentFiles(pick()).map((file) => file.name)).toEqual(["picked-element-2.md"]);
  });

  it("keeps at most five picks waiting for a composer, oldest dropped first", () => {
    for (let index = 1; index <= 7; index += 1) enqueuePick(pick({ id: `pick-${String(index)}` }));
    expect(hasPendingPicks()).toBe(true);
    expect(takePendingPicks().map((entry) => entry.pick.id)).toEqual(["pick-3", "pick-4", "pick-5", "pick-6", "pick-7"]);
    expect(hasPendingPicks()).toBe(false);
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
