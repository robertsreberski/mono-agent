import { beforeEach, describe, expect, it } from "vitest";
import {
  compactInboxRead,
  EMPTY_INBOX_READ,
  INBOX_READ_ID_LIMIT,
  INBOX_READ_STORAGE_KEY,
  inboxReadSnapshot,
  isInboxItemRead,
  markAllInboxRead,
  markInboxItemRead,
  mergeInboxRead,
  noteInboxConversationViewed,
  noteInboxThreadViewed,
  parseInboxRead,
  resetInboxReadCache,
  seedInboxRead,
  serializeInboxRead,
  updateInboxRead,
} from "./inbox-read";
import { inboxBadgeText, trimInboxWindow } from "./inbox";
import type { InboxItem } from "./types";

const item = (id: string, createdAt: string, overrides: Partial<InboxItem> = {}): InboxItem => ({
  id,
  kind: "reply",
  threadId: `thread-${id}`,
  sourceId: "alpha",
  title: `Fictional ${id}`,
  preview: "A fictional preview.",
  createdAt,
  revision: 3,
  ...overrides,
});

const older = item("older", "2026-08-13T08:00:00.000Z");
const newer = item("newer", "2026-08-13T09:00:00.000Z");
const latest = item("latest", "2026-08-13T10:00:00.000Z");

beforeEach(() => {
  localStorage.clear();
  resetInboxReadCache();
});

describe("Inbox read state", () => {
  it("seeds a device's first load as read and leaves later arrivals unread", () => {
    const seeded = seedInboxRead(EMPTY_INBOX_READ, [older, newer]);
    expect(isInboxItemRead(older, seeded)).toBe(true);
    expect(isInboxItemRead(newer, seeded)).toBe(true);
    expect(isInboxItemRead(latest, seeded)).toBe(false);
    // Seeding happens once; a later load never re-seeds over new rows.
    expect(seedInboxRead(seeded, [latest])).toBe(seeded);
    // An empty first load still counts: everything after it is new.
    const empty = seedInboxRead(EMPTY_INBOX_READ, []);
    expect(empty.seeded).toBe(true);
    expect(isInboxItemRead(older, empty)).toBe(false);
  });

  it("marks all read only through the rows that were shown", () => {
    const shown = markAllInboxRead({ ...EMPTY_INBOX_READ, seeded: true }, [older, newer]);
    expect(isInboxItemRead(newer, shown)).toBe(true);
    // A row that arrived while the button was pressed is newer and stays unread.
    expect(isInboxItemRead(latest, shown)).toBe(false);
    // Ties at the same instant are ordered by id, never by the device clock.
    const sameInstant = item("zz-sibling", newer.createdAt);
    expect(isInboxItemRead(sameInstant, shown)).toBe(false);
    expect(markAllInboxRead(shown, []).through).toEqual(shown.through);
  });

  it("reads a row that was opened, or whose conversation was on screen at or past it", () => {
    const base = { ...EMPTY_INBOX_READ, seeded: true };
    expect(isInboxItemRead(latest, markInboxItemRead(base, latest))).toBe(true);
    const viewed = noteInboxThreadViewed(base, latest.threadId, 2);
    expect(isInboxItemRead(latest, viewed)).toBe(false);
    const caughtUp = noteInboxThreadViewed(viewed, latest.threadId, 3);
    expect(isInboxItemRead(latest, caughtUp)).toBe(true);
    // Upward only.
    expect(noteInboxThreadViewed(caughtUp, latest.threadId, 1)).toBe(caughtUp);
    // A legacy row without a revision is not read by a view.
    const legacy = item("legacy", latest.createdAt, { revision: undefined });
    expect(isInboxItemRead(legacy, noteInboxThreadViewed(base, legacy.threadId, 99))).toBe(false);
    expect(isInboxItemRead(item("marked", latest.createdAt, { markedRead: true }), base)).toBe(true);
  });

  it("merges two tabs upward, bounds what it keeps and survives a reload", () => {
    const left = noteInboxThreadViewed(markAllInboxRead(EMPTY_INBOX_READ, [older]), "thread-a", 4);
    const right = noteInboxThreadViewed(markInboxItemRead({ ...EMPTY_INBOX_READ, seeded: true }, latest), "thread-a", 2);
    const merged = mergeInboxRead(left, right);
    expect(merged.through).toEqual({ at: older.createdAt, id: older.id });
    expect(merged.read).toEqual([latest.id]);
    expect(merged.viewed.get("thread-a")).toBe(4);
    let many = { ...EMPTY_INBOX_READ, seeded: true };
    for (let index = 0; index < INBOX_READ_ID_LIMIT + 20; index += 1) {
      many = markInboxItemRead(many, item(`row-${index}`, latest.createdAt, { revision: undefined }));
    }
    expect(many.read).toHaveLength(INBOX_READ_ID_LIMIT);
    expect(parseInboxRead(serializeInboxRead(merged))).toEqual(merged);
    expect(parseInboxRead("{not json")).toBe(EMPTY_INBOX_READ);
    expect(parseInboxRead(JSON.stringify({ version: 2 }))).toBe(EMPTY_INBOX_READ);
  });

  it("persists device-local reads and adopts what another tab stored", () => {
    updateInboxRead((state) => markInboxItemRead(seedInboxRead(state, []), latest));
    expect(JSON.parse(localStorage.getItem(INBOX_READ_STORAGE_KEY)!)).toMatchObject({ version: 1, seeded: true, read: [latest.id] });
    noteInboxConversationViewed("thread-b", 7);
    resetInboxReadCache();
    expect(inboxReadSnapshot().viewed.get("thread-b")).toBe(7);
    // Another tab wrote meanwhile: an update starts from both readings.
    localStorage.setItem(INBOX_READ_STORAGE_KEY, serializeInboxRead(noteInboxThreadViewed(EMPTY_INBOX_READ, "thread-c", 1)));
    updateInboxRead((state) => markInboxItemRead(state, newer));
    const stored = parseInboxRead(localStorage.getItem(INBOX_READ_STORAGE_KEY));
    expect(stored.read).toEqual([latest.id, newer.id]);
    expect(stored.viewed.get("thread-b")).toBe(7);
    expect(stored.viewed.get("thread-c")).toBe(1);
  });
});

describe("Inbox window and index", () => {
  it("drops whole leading pages to stay bounded and never the last one", () => {
    const page = (count: number) => ({ items: Array.from({ length: count }, (_, index) => index) });
    expect(trimInboxWindow([page(100), page(100), page(100), page(30)], 300).map((segment) => segment.items.length)).toEqual([100, 100, 30]);
    expect(trimInboxWindow([page(100), page(100), page(30)], 300)).toHaveLength(3);
    expect(trimInboxWindow([page(400)], 300)).toHaveLength(1);
  });

  it("folds the oldest run of read rows into the read-through position and stops at the first unread", () => {
    const seeded = { ...EMPTY_INBOX_READ, seeded: true, through: { at: "2026-08-13T07:00:00.000Z", id: "base" } };
    const viewed = noteInboxThreadViewed(markInboxItemRead(seeded, older), latest.threadId, 3);
    // older: read explicitly; newer: unread; latest: viewed in place.
    const compacted = compactInboxRead(viewed, [latest, newer, older]);
    expect(compacted.through).toEqual({ at: older.createdAt, id: older.id });
    expect(compacted.read).toEqual([]);
    expect(isInboxItemRead(newer, compacted)).toBe(false);
    expect(isInboxItemRead(latest, compacted)).toBe(true);
    const caughtUp = compactInboxRead(markInboxItemRead(compacted, newer), [latest, newer]);
    expect(caughtUp.through).toEqual({ at: latest.createdAt, id: latest.id });
  });

  it("says when older rows may add to the count", () => {
    expect(inboxBadgeText(3)).toBe("3");
    expect(inboxBadgeText(3, true)).toBe("3+");
    expect(inboxBadgeText(140, true)).toBe("99+");
  });
});
