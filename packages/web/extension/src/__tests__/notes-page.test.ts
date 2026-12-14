// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { designBrief } from "../../../src/browser-design-notes.js";
import { reviewNotes } from "../notes-images.js";
import type { PickDetails } from "../../../src/browser-pick.js";
import { PageNotes } from "../notes-page.js";
import { cropRefusal, sourceHint } from "../pick-dom.js";
import { EXTENSION_BUILD, NOTES_LIMITS, notesPortName, type PanelPick } from "../shared.js";
import { FakePort } from "./chrome-fake.js";

let channel: FakePort;
let notes: PageNotes;
let button: HTMLButtonElement;
let shadow: ShadowRoot;
let navigation: EventTarget & { currentEntry: { id: string } };
let sequence = 0;
const base = { get sequence() { return ++sequence; }, type: "worker.notes", session: "example" } as const;
const key = (overrides = {}) => ({ isTrusted: true, key: "Enter", ...overrides } as KeyboardEvent);
const viewport = () => Object.assign(new EventTarget(), { scale: 1, offsetLeft: 0, offsetTop: 0, pageLeft: scrollX, pageTop: scrollY, width: innerWidth, height: innerHeight });
const probe = () => notes.command({ ...base, op: "probe", action: "mark", paint: false });
const arm = () => notes.command({ ...base, op: "arm", action: "mark", screenshot: true });

beforeEach(async () => {
  vi.useFakeTimers();
  document.body.innerHTML = "<button>Save</button><input value='fictional'>";
  document.title = "";
  vi.stubGlobal("visualViewport", viewport());
  for (const root of [document.documentElement, document.body]) {
    Object.defineProperty(root, "clientWidth", { configurable: true, value: innerWidth });
    Object.defineProperty(root, "clientHeight", { configurable: true, value: innerHeight });
  }
  button = document.querySelector("button")!;
  button.focus();
  Object.defineProperty(button, "getBoundingClientRect", { value: () => new DOMRect(100, 100, 80, 40) });
  Object.defineProperty(button, "checkVisibility", { value: () => true });
  channel = new FakePort(notesPortName(base.session, EXTENSION_BUILD), {});
  vi.stubGlobal("chrome", { runtime: { connect: () => channel }, dom: { openOrClosedShadowRoot: () => null } });
  navigation = Object.assign(new EventTarget(), { currentEntry: { id: "entry" } });
  vi.stubGlobal("navigation", navigation);
  const host = document.createElement("div");
  shadow = host.attachShadow({ mode: "closed" });
  notes = new PageNotes(host, shadow, () => document.body.append(host), () => undefined, () => false);
  expect(await notes.command({ ...base, op: "open", expiresAt: Date.now() + NOTES_LIMITS.lifetime })).toBe(true);
});
afterEach(() => {
  if (!channel.disconnected) channel.disconnect();
  vi.restoreAllMocks(); vi.useRealTimers(); vi.unstubAllGlobals();
});

describe("isolated marks", () => {
  it("does not consume synthetic, repeated, composing, modified, editor or unarmed keys", async () => {
    expect(notes.keyboard(key(), button)).toBe(false);
    await arm();
    for (const change of [{ isTrusted: false }, { repeat: true }, { isComposing: true }, { ctrlKey: true }, { altKey: true },
      { metaKey: true }, { shiftKey: true }, { key: "Tab" }, { key: "Escape", isTrusted: false }]) {
      expect(notes.keyboard(key(change), button)).toBe(false);
    }
    const field = document.querySelector("input")!;
    field.focus();
    expect(notes.keyboard(key(), field)).toBe(false);
    expect(channel.received).toEqual([]);
    expect(notes.keyboard(key({ key: "Escape" }), field)).toBe(true);
    expect(channel.received).toEqual([{ op: "cancel", action: "mark" }]);
    expect(notes.armed).toBe(false);
  });

  it("retains only the marked element; a navigation, TTL or worker disconnect drops pins and pending marks", async () => {
    await arm();
    expect(notes.keyboard(key(), button)).toBe(true);
    expect(channel.received[0]?.op).toBe("mark");
    await notes.command({ ...base, op: "pin", action: "mark", number: 4 });
    expect(shadow.querySelector(".note-pin")?.textContent).toBe("4");
    await arm();
    channel.disconnect();
    expect(shadow.querySelector(".note-pin")).toBeNull();
    expect(notes.armed).toBe(false);
    expect(await notes.command({ ...base, op: "resume", numbers: [4] })).toBeUndefined();
  });

  it.each(["../shared/Button.tsx", "src\\..\\shared/Button.tsx", "src/../Button.tsx", "C:Button.tsx"])("drops unsupported optional inspector hint %s without losing the review", async path => {
    button.setAttribute("data-inspector-relative-path", path);
    button.setAttribute("data-inspector-line", "7");
    const source = sourceHint(button);
    expect(source?.file).toBe(path);
    await arm(); notes.mark(button);
    const { selector, text, html, rect, details } = channel.received[0]!.element as PanelPick["element"] & { details: PickDetails };
    expect(details.source).toBeNull();
    expect(html).not.toContain(path);
    const brief = await reviewNotes([{ number: 1, missing: false, strokes: [], comment: "Reposition the button", image: null,
      evidence: { id: "capture", target: { consoleGeneration: 1, sourceId: "demo", threadId: "one", title: null }, sharedHere: false,
        redactions: 0, page: { url: "https://example.test/", title: "", documentId: "doc" }, screenshotError: "Not requested",
        element: { selector, text, html, rect, details } } }], new AbortController().signal);
    expect(brief.markdown).toContain("Reposition the button");
    const item = brief.notes[0]!;
    expect(designBrief(brief.batchId, [{ ...item, element: { ...item.element, details: { ...details, source } } }])).toBeUndefined();
  });

  it("positions each new pin before the first frame, even when tracking other pins", async () => {
    for (const number of [1, 2]) {
      await arm();
      notes.mark(button);
      await notes.command({ ...base, op: "pin", action: "mark", number });
    }
    const pins = [...shadow.querySelectorAll<HTMLElement>(".note-pin")];
    expect(pins.map(pin => pin.style.transform)).toEqual(["translate(71px, 96px)", "translate(71px, 123px)"]);
  });

  it("fails closed if the worker vanishes without delivering a disconnect or a fresh lease", async () => {
    await arm();
    vi.advanceTimersByTime(15_000);
    channel.send({ until: Date.now() + NOTES_LIMITS.lease });
    vi.advanceTimersByTime(16_000);
    expect(notes.armed).toBe(true);
    vi.advanceTimersByTime(15_000);
    expect(notes.armed).toBe(false);
    expect(channel.disconnected).toBe(true);
  });

  it.each(["event", "expired", "changed", "pagehide"])("invalidates on %s without using the URL", async change => {
    await arm();
    if (change === "event") navigation.dispatchEvent(new Event("currententrychange"));
    if (change === "changed") navigation.currentEntry.id = "another";
    if (change === "expired") vi.setSystemTime(Date.now() + NOTES_LIMITS.lifetime);
    if (change === "pagehide") window.dispatchEvent(new Event("pagehide"));
    expect(notes.armed).toBe(false);
    expect(channel.disconnected).toBe(true);
    expect(channel.received).toEqual([]);
  });

  it("excludes ordinary fields and selections from note crops and redacts refused mark evidence", async () => {
    const field = document.querySelector("input")!;
    Object.defineProperty(field, "getBoundingClientRect", { value: () => new DOMRect(120, 90, 80, 40) });
    const box = { x: 100, y: 100, width: 80, height: 40 };
    expect(cropRefusal(document, box)).toBeNull();
    expect(cropRefusal(document, box, undefined, true)).not.toBeNull();
    await arm(); notes.mark(button);
    expect(channel.received[0]).toMatchObject({ op: "mark", element: { html: "", selector: "[redacted]", text: "" } });
    expect(JSON.stringify(channel.received)).not.toContain("fictional");
    field.remove();
    vi.spyOn(document, "getSelection").mockReturnValue({ isCollapsed: false } as Selection);
    expect(cropRefusal(document, box, undefined, true)).toContain("selection");
  });
});


describe("private editors and viewport mapping", () => {
  it.each(["direct", "ancestor", "descendant", "adjacent", "overflow", "shadow", "editContext"])("does not project %s editor data", async kind => {
    const editor = document.createElement("div");
    editor.setAttribute("role", "custom TEXTBOX");
    editor.textContent = editor.id = document.title = "321456";
    button.setAttribute("aria-label", "321456");
    if (kind === "direct") button.setAttribute("role", "searchbox");
    if (kind === "editContext") Object.defineProperty(button, "editContext", { value: {} });
    if (kind === "ancestor") { document.body.append(editor); editor.append(button); }
    if (kind === "descendant") button.append(editor);
    if (kind === "adjacent" || kind === "overflow" || kind === "shadow") {
      const container = document.createElement("div");
      document.body.append(container);
      if (kind === "shadow") {
        const root = container.attachShadow({ mode: "closed" });
        root.append(editor);
        vi.spyOn(chrome.dom, "openOrClosedShadowRoot").mockImplementation(node => node === container ? root : null);
      } else container.append(editor);
      const visible = kind === "overflow" ? editor.appendChild(document.createElement("span")) : editor;
      Object.defineProperty(visible, "getBoundingClientRect", { value: () => new DOMRect(80, 90, 8, 24) });
    }
    await arm();
    if (["direct", "ancestor", "editContext"].includes(kind)) expect(notes.keyboard(key(), button)).toBe(false);
    notes.mark(button);
    expect(channel.received[0]).toMatchObject({ op: "mark", page: { title: "" }, element: { selector: "[redacted]", html: "", text: "",
      screenshotRefusal: expect.stringContaining("private") } });
    expect(JSON.stringify(channel.received)).not.toContain("321456");
    expect(await probe()).not.toBe("safe");
  });

  it("keeps a safe button at ordinary zoom, without echoing unrelated field identifiers", async () => {
    vi.stubGlobal("devicePixelRatio", 1.25);
    const field = document.querySelector("input")!;
    field.id = document.title = "321456";
    await arm(); notes.mark(button);
    expect(channel.received[0]).toMatchObject({ element: { text: "Save", devicePixelRatio: 1.25, screenshotRefusal: null } });
    expect(JSON.stringify(channel.received)).not.toContain("321456");
    expect(await probe()).toBe("safe");
    button.setAttribute("role", "combobox");
    expect(await probe()).not.toBe("safe");
  });

  it("invalidates an observed change even when the bounds return to identity between probes", async () => {
    await arm(); notes.mark(button);
    expect(await probe()).toBe("safe");
    window.visualViewport!.dispatchEvent(new Event("resize"));
    expect(await probe()).not.toBe("safe");
  });

  it.each([null, { scale: 2 }, { offsetLeft: 3 }, { offsetTop: 4 }, { width: 120 }, { height: NaN }, { pageLeft: 1 }, { pageTop: 1 }])(
    "refuses unknown or non-identity visual mapping at mark and probe: %j", async change => {
      const changed = change && { ...viewport(), ...change };
      vi.stubGlobal("visualViewport", changed);
      await arm(); notes.mark(button);
      expect(channel.received[0]).toMatchObject({ element: { screenshotRefusal: expect.stringContaining("viewport") } });
      await notes.command({ ...base, op: "cancel", numbers: [] });
      vi.stubGlobal("visualViewport", viewport());
      await arm(); notes.mark(button);
      expect(await probe()).toBe("safe");
      vi.stubGlobal("visualViewport", changed);
      expect(await probe()).not.toBe("safe");
    });
});


describe("ordered resets", () => {
  it("rejects obsolete arm, cancel and pause commands after a fresh resume", async () => {
    const old = { ...base, op: "arm", action: "old", screenshot: true } as const;
    const cancel = { ...base, op: "cancel", numbers: [] } as const;
    const pause = { ...base, op: "pause", numbers: [] } as const;
    expect(await notes.command(pause)).toBe(true);
    expect(await notes.command({ ...base, op: "resume", numbers: [] })).toMatchObject({ numbers: [] });
    expect(await notes.command(old)).toBeUndefined();
    await arm();
    expect(await notes.command(cancel)).toBeUndefined();
    expect(await notes.command(pause)).toBeUndefined();
    expect(notes.armed).toBe(true);
    notes.mark(button);
    expect(channel.received[0]).toMatchObject({ op: "mark", action: "mark" });
  });

  it("returns only surviving original elements after a hidden replacement", async () => {
    await arm(); notes.mark(button);
    await notes.command({ ...base, op: "pin", action: "mark", number: 1 });
    await notes.command({ ...base, op: "pause", numbers: [1] });
    button.replaceWith(button.cloneNode(true));
    expect(await notes.command({ ...base, op: "resume", numbers: [1] })).toMatchObject({ numbers: [] });
    expect(shadow.querySelector(".note-pin")).toBeNull();
  });
});
