import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NotesTray } from "../notes-tray.js";
import { NOTES_LIMITS, type NotesResult } from "../shared.js";

const data = "data:image/png;base64,AAAA";
function result(number: number, screenshot = data): Extract<NotesResult, { state: "marked" }> {
  return { type: "worker.notes", session: "session", requestId: String(number), state: "marked", number,
    pick: { id: "capture", target: { sourceId: "example", threadId: "layout", consoleGeneration: 1, title: null },
      page: { url: "https://example.test/", title: "Example", documentId: "document" }, sharedHere: false,
      element: { selector: "button", html: "", text: "", rect: { x: 0, y: 0, width: 10, height: 10 }, details: null },
      redactions: 0, screenshot, screenshotError: null } };
}
let tray: NotesTray;
let expiresAt: number;
const expired = vi.fn();
const warning = vi.fn();
beforeEach(() => {
  vi.useFakeTimers();
  expiresAt = Date.now() + NOTES_LIMITS.lifetime;
  tray = new NotesTray("session", expiresAt, expired, warning);
});
afterEach(() => { tray.close(); expired.mockClear(); warning.mockClear(); vi.useRealTimers(); });

describe("private notes tray", () => {
  it("never stores unrequested images, duplicate results, cancelled captures or another session's data", () => {
    tray.beginMark("1", false);
    expect(tray.accept({ ...result(1), session: "other" })).toBe(false);
    expect(tray.accept(result(1))).toBe(true);
    expect(tray.accept(result(1))).toBe(false);
    tray.beginMark("2", true);
    tray.cancel();
    expect(tray.accept(result(2))).toBe(false);
    expect(tray.notes).toHaveLength(1);
    expect(tray.notes[0]?.image).toBeNull();
    expect(JSON.stringify(tray.notes)).not.toContain(data);
  });

  it("keeps stable numbering, bounds comments, clears images and enforces the active note limit", () => {
    for (let n = 1; n <= 8; n++) {
      expect(tray.beginMark(String(n), true)).toBe(true);
      expect(tray.accept(result(n))).toBe(true);
    }
    expect(tray.beginMark("9", true)).toBe(false);
    expect(tray.notes[0]?.image?.size).toBe(3);
    tray.remove(2);
    tray.edit(1, "Make this visible");
    tray.edit(1, "a".repeat(1_001));
    tray.removeImage(1);
    tray.missing(1);
    expect(tray.notes[0]).toMatchObject({ number: 1, comment: "Make this visible", image: null, missing: true });
    expect(tray.notes[1]?.number).toBe(3);
    expect(tray.beginMark("9", true)).toBe(true);
    expect(tray.accept(result(9, "data:image/png;base64,!"))).toBe(true);
    expect(tray.notes.at(-1)?.image).toBeNull();
  });

  it("owns a bounded copy of committed strokes and releases them on image removal", () => {
    tray.beginMark("1", true); tray.accept(result(1));
    const line = [{ x: 0.1, y: 1 }];
    tray.draw(1, [line]);
    line[0]!.x = 0.5;
    for (const bad of [[{ x: 1.01, y: 0 }], [{ x: NaN, y: 1 }], [], Array(513).fill(line[0])]) tray.draw(1, [bad]);
    tray.draw(1, Array(65).fill(line));
    expect(tray.notes[0]?.strokes).toEqual([[{ x: 0.1, y: 1 }]]);
    tray.removeImage(1);
    tray.draw(1, [line]);
    expect(tray.notes[0]?.strokes).toEqual([]);
  });

  it("hides before explicit verified resume; neither resume nor late results extend expiry", () => {
    tray.beginMark("1", true); tray.accept(result(1));
    tray.beginMark("2", true);
    tray.pause();
    expect(tray.notes).toEqual([]);
    const resume = { type: "worker.notes", session: "session", requestId: "resume", state: "open", grant: "grant", expiresAt } as const;
    tray.resume({ ...resume, expiresAt: expiresAt + 1 });
    expect(tray.notes).toEqual([]);
    vi.advanceTimersByTime(60_000);
    tray.resume(resume);
    expect(tray.notes).toHaveLength(1);
    expect(tray.accept(result(2))).toBe(false);
    vi.advanceTimersByTime(NOTES_LIMITS.lifetime - 60_000);
    expect(warning).toHaveBeenCalledOnce();
    expect(expired).toHaveBeenCalledOnce();
    tray.resume(resume);
    expect(tray.notes).toEqual([]);
  });
  it("checks wall time before reading, even if a hidden panel missed its timer", () => {
    tray.beginMark("1", true); tray.accept(result(1));
    vi.setSystemTime(expiresAt);
    expect(tray.notes).toEqual([]);
    expect(tray.beginMark("2", true)).toBe(false);
  });
});
