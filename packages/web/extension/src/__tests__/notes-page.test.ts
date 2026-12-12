// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PageNotes } from "../notes-page.js";
import { cropRefusal } from "../pick-dom.js";
import { NOTES_LIMITS, NOTES_PORT } from "../shared.js";
import { FakePort } from "./chrome-fake.js";

let channel: FakePort;
let notes: PageNotes;
let button: HTMLButtonElement;
let shadow: ShadowRoot;
let navigation: EventTarget & { currentEntry: { id: string } };
const base = { type: "worker.notes", session: "example" } as const;
const key = (overrides = {}) => ({ isTrusted: true, key: "Enter", ...overrides } as KeyboardEvent);
const arm = () => notes.command({ ...base, op: "arm", action: "mark", screenshot: true });

beforeEach(async () => {
  vi.useFakeTimers();
  document.body.innerHTML = "<button>Save</button><input value='fictional'>";
  button = document.querySelector("button")!;
  button.focus();
  Object.defineProperty(button, "getBoundingClientRect", { value: () => new DOMRect(100, 100, 80, 40) });
  Object.defineProperty(button, "checkVisibility", { value: () => true });
  channel = new FakePort(NOTES_PORT + base.session, {});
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
