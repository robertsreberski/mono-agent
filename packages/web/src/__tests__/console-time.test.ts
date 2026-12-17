import { afterEach, describe, expect, it } from "vitest";
import { chmod, mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  formatConsoleDuration, localDayBounds, minuteMasks, parseConsoleTimeActivity, parseConsoleTimeDeviceRequest, parseConsoleTimeQuery, plainConsoleLabel, slotCount, slotCountSql,
} from "../console-time.js";
import { inspectConsoleTime } from "../console-time-inspect.js";
import type { WebAgentSummary, WebConsoleTimeActivity } from "../contracts.js";
import { startWebServer } from "../server.js";
import { WebStore } from "../store.js";
import { validateWebStorageShape, WEB_STORAGE_SCHEMA_VERSION } from "../store-migrations.js";
import { fakeDiscoveredAgent } from "./helpers.js";

const roots: string[] = [];
const stores: WebStore[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function root(): Promise<string> {
  const cache = new URL("../../node_modules/.cache/", import.meta.url).pathname;
  await mkdir(cache, { recursive: true });
  const path = await mkdtemp(join(cache, "console-time-"));
  roots.push(path);
  return path;
}

const agent = (sourceId: string, label: string): WebAgentSummary => ({ sourceId, label, status: "offline", supportsAttachments: false,
  updatedAt: "2026-10-01T00:00:00.000Z", runSettings: { config: {}, override: null, effective: { modelSource: "config", effortSource: "config" } } });
const ms = (iso: string) => Date.parse(iso);

async function fixture(start = "2026-11-02T12:00:00.000Z") {
  const stateDir = join(await root(), "state");
  const clock = { now: new Date(start) };
  const store = await WebStore.open({ stateDir, clock: () => clock.now });
  stores.push(store);
  store.replaceAgents([agent("atlas", "Atlas"), agent("juniper", "Juniper")]);
  const garden = store.createThread("atlas"), notes = store.createThread("atlas"), review = store.createThread("juniper");
  const project = store.createProject({ sourceId: "atlas", name: "Garden plans" });
  const db = new DatabaseSync(join(stateDir, "state.sqlite"));
  db.exec("PRAGMA foreign_keys = ON");
  db.prepare("UPDATE threads SET project_id = ?, title = ? WHERE id = ?").run(project.id, "Seed order for Morgan", garden.id);
  db.prepare("UPDATE threads SET title = ? WHERE id = ?").run("Loose notes", notes.id);
  db.prepare("UPDATE threads SET title = ? WHERE id = ?").run("Quarterly review draft", review.id);
  const on = () => store.changeConsoleTimeTracking("enable", false);
  return { stateDir, clock, store, db, garden, notes, review, project, on };
}
const minuteRows = (db: DatabaseSync) => db.prepare("SELECT minute, mask FROM console_time_minutes ORDER BY minute").all();
const threadRows = (db: DatabaseSync) => db.prepare("SELECT minute, thread_id, mask FROM console_time_threads ORDER BY minute, thread_id").all();

describe("console time pure helpers", () => {
  it("maps segments to abutting 5-second slot masks and counts them in JS and SQL alike", () => {
    const start = ms("2026-11-02T10:00:50.000Z");
    const a = minuteMasks(start, start + 20_000), b = minuteMasks(start + 20_000, start + 30_000);
    const minute = Math.floor(start / 60_000);
    expect([...a]).toEqual([[minute, 0b1100_0000_0000], [minute + 1, 0b11]]);
    expect([...b]).toEqual([[minute + 1, 0b1100]]);
    expect(minuteMasks(start, start + 2_000).size).toBe(0);
    const db = new DatabaseSync(":memory:");
    try {
      for (const mask of [1, 4095, 0b1010_0101_0011, 2048]) {
        expect((db.prepare(`SELECT ${slotCountSql("m")} AS n FROM (SELECT ? AS m)`).get(mask) as { n: number }).n).toBe(slotCount(mask));
      }
    } finally { db.close(); }
  });

  it("validates report queries: no future dates, bounded days, one scope, known zone", () => {
    const now = ms("2026-11-02T12:00:00.000Z");
    expect(parseConsoleTimeQuery({ date: "2026-11-02", days: "7", timeZone: "Europe/Berlin" }, now)).toMatchObject({ startDate: "2026-10-27", endDate: "2026-11-02" });
    for (const query of [
      { date: "2026-11-03", timeZone: "UTC" }, { date: "2026-02-30", timeZone: "UTC" }, { date: "2026-11-02", days: "0", timeZone: "UTC" },
      { date: "2026-11-02", days: "91", timeZone: "UTC" }, { date: "2026-11-02", timeZone: "Fictional/Nowhere" },
      { date: "2026-11-02", timeZone: "UTC", sourceId: "atlas", threadId: "t" }, { date: "2026-11-02", timeZone: "UTC", extra: "x" },
      { date: "2026-11-02", timeZone: "UTC", threadId: "bad id" },
      // Samoa skipped 2011-12-30 entirely: a query error, never a RangeError (500).
      { date: "2011-12-31", days: "2", timeZone: "Pacific/Apia" },
    ]) expect(() => parseConsoleTimeQuery(query, now), JSON.stringify(query)).toThrowError(expect.objectContaining({ code: "invalid_time_query" }));
    // Today in a zone ahead of UTC is already tomorrow there, and allowed.
    expect(parseConsoleTimeQuery({ date: "2026-11-03", timeZone: "Pacific/Kiritimati" }, now).endDate).toBe("2026-11-03");
  });

  it("follows local midnights across DST and half-hour zones", () => {
    const fall = localDayBounds("2026-11-01", "America/New_York");
    expect((fall.end - fall.start) / 3_600_000).toBe(25);
    const spring = localDayBounds("2026-03-08", "America/New_York");
    expect((spring.end - spring.start) / 3_600_000).toBe(23);
    const berlin = localDayBounds("2026-03-29", "Europe/Berlin");
    expect(new Date(berlin.start).toISOString()).toBe("2026-03-28T23:00:00.000Z");
    expect((berlin.end - berlin.start) / 3_600_000).toBe(23);
    expect(new Date(localDayBounds("2026-11-02", "Asia/Kolkata").start).toISOString()).toBe("2026-11-01T18:30:00.000Z");
    expect(new Date(localDayBounds("2026-11-02", "Pacific/Kiritimati").start).toISOString()).toBe("2026-11-01T10:00:00.000Z");
  });

  it("bounds activity bodies before any write", () => {
    const epoch = "0b1c2d3e-4f50-4a61-8b72-93a4b5c6d7e8";
    const at = ms("2026-11-02T10:00:00.000Z");
    expect(parseConsoleTimeActivity({ epoch, segments: [{ start: at, end: at + 60_000, threadId: "thread-1" }] }).segments).toHaveLength(1);
    for (const body of [
      { epoch: "not-a-uuid", segments: [{ start: at, end: at + 1 }] }, { epoch, segments: [] },
      { epoch, segments: [{ start: at, end: at }] }, { epoch, segments: [{ start: at, end: at + 16 * 60_000 }] },
      { epoch, segments: [{ start: at, end: at + 1_000, title: "Private" }] }, { epoch, segments: [{ start: at, end: at + 1_000, threadId: "a b" }] },
      { epoch, segments: Array.from({ length: 257 }, (_, i) => ({ start: at + i * 1_000, end: at + i * 1_000 + 500 })) },
      { epoch, segments: Array.from({ length: 25 }, (_, i) => ({ start: at + i * 900_000, end: at + (i + 1) * 900_000 })) },
      { epoch, segments: [{ start: at, end: at + 1_000 }], sentAt: at },
    ]) expect(() => parseConsoleTimeActivity(body)).toThrowError(expect.objectContaining({ code: "invalid_time_activity" }));
  });

  it("formats durations and strips terminal control from untrusted labels", () => {
    expect([0, 30, 60, 3_900, 192_000].map(formatConsoleDuration)).toEqual(["0m", "<1m", "1m", "1h 05m", "53h 20m"]);
    expect(plainConsoleLabel("Plan\u001b[31m red\u202e\nnext")).toBe("Plan [31m red next");
    expect([...plainConsoleLabel("x".repeat(300), 10)]).toHaveLength(10);
  });
});

describe("console time store", () => {
  it("records only after opt-in and keeps pause/resume non-destructive", async () => {
    const f = await fixture();
    expect(f.store.consoleTimeTracking()).toMatchObject({ state: "off", hasHistory: false, retentionDays: 90 });
    expect(() => f.store.recordConsoleTime({ epoch: "0b1c2d3e-4f50-4a61-8b72-93a4b5c6d7e8", segments: [{ start: ms("2026-11-02T11:00:00Z"), end: ms("2026-11-02T11:01:00Z") }] }))
      .toThrowError(expect.objectContaining({ code: "time_tracking_changed", status: 409 }));
    expect(minuteRows(f.db)).toEqual([]);
    f.clock.now = new Date("2026-11-02T11:00:00Z");
    const on = f.on();
    expect(on).toMatchObject({ state: "on", since: "2026-11-02T11:00:00.000Z" });
    f.clock.now = new Date("2026-11-02T11:10:00Z");
    f.store.recordConsoleTime({ epoch: on.epoch!, segments: [{ start: ms("2026-11-02T11:01:00Z"), end: ms("2026-11-02T11:03:00Z"), threadId: f.garden.id }] });
    const paused = f.store.changeConsoleTimeTracking("pause", false);
    expect(paused).toMatchObject({ state: "paused", hasHistory: true });
    expect(paused.epoch).not.toBe(on.epoch);
    expect(f.store.changeConsoleTimeTracking("pause", false).epoch).toBe(paused.epoch); // idempotent
    expect(f.store.consoleTimeReport({ date: "2026-11-02", timeZone: "UTC" }).totals.seconds).toBe(120); // paused history stays readable
    const resumed = f.store.changeConsoleTimeTracking("resume", false);
    expect(resumed.state).toBe("on");
    expect(() => f.store.changeConsoleTimeTracking("clear", false)).toThrowError(expect.objectContaining({ code: "confirmation_required" }));
    const cleared = f.store.changeConsoleTimeTracking("clear", true);
    expect(cleared).toMatchObject({ state: "on", hasHistory: false });
    expect(cleared.epoch).not.toBe(resumed.epoch);
    // A stale tab's buffered activity from before the clear is refused.
    expect(() => f.store.recordConsoleTime({ epoch: resumed.epoch!, segments: [{ start: ms("2026-11-02T11:04:00Z"), end: ms("2026-11-02T11:05:00Z") }] }))
      .toThrowError(expect.objectContaining({ code: "time_tracking_changed" }));
    // Even with the current epoch, nothing before the clear is admitted.
    f.store.recordConsoleTime({ epoch: cleared.epoch!, segments: [{ start: ms("2026-11-02T11:08:00Z"), end: ms("2026-11-02T11:12:00Z") }] });
    // Only 11:10–11:12 counts: the earlier part predates the clear.
    expect(f.store.consoleTimeReport({ date: "2026-11-02", timeZone: "UTC" }).totals.seconds).toBe(120);
    const off = f.store.changeConsoleTimeTracking("disable", true);
    expect(off).toEqual({ state: "off", retentionDays: 90, hasHistory: false, serverTime: "2026-11-02T11:10:00.000Z" });
    expect(minuteRows(f.db)).toEqual([]);
    expect(() => f.store.changeConsoleTimeTracking("resume", false)).toThrowError(expect.objectContaining({ code: "time_tracking_off" }));
  });

  it("makes a delayed duplicate after a lost response a no-op, and refuses future activity without shifting it", async () => {
    const f = await fixture("2026-11-02T10:00:00Z");
    const { epoch } = f.on();
    const batch: WebConsoleTimeActivity = { epoch: epoch!, segments: [
      { start: ms("2026-11-02T10:01:02.400Z"), end: ms("2026-11-02T10:02:47.600Z"), threadId: f.garden.id },
      { start: ms("2026-11-02T10:02:47.600Z"), end: ms("2026-11-02T10:03:10.000Z") },
    ] };
    f.clock.now = new Date("2026-11-02T10:03:11Z");
    f.store.recordConsoleTime(batch);
    const minutes = minuteRows(f.db), threads = threadRows(f.db);
    // The response was lost; the browser retries the identical batch much later.
    f.clock.now = new Date("2026-11-02T13:47:00Z");
    f.store.recordConsoleTime(batch);
    expect(minuteRows(f.db)).toEqual(minutes);
    expect(threadRows(f.db)).toEqual(threads);
    // Ending beyond the service clock (+2 min tolerance) is refused, not moved.
    f.store.recordConsoleTime({ epoch: epoch!, segments: [{ start: ms("2026-11-02T13:48:00Z"), end: ms("2026-11-02T13:50:00Z") }] });
    expect(minuteRows(f.db)).toEqual(minutes);
    // Older than the 24-hour admission window is trimmed away.
    f.clock.now = new Date("2026-11-03T10:03:00Z");
    f.store.recordConsoleTime({ epoch: epoch!, segments: [{ start: ms("2026-11-02T10:00:00Z"), end: ms("2026-11-02T10:05:00Z") }] });
    const added = (minuteRows(f.db) as Array<{ minute: number }>).filter(row => !(minutes as Array<{ minute: number }>).some(old => old.minute === row.minute));
    expect(added.map(row => new Date(row.minute * 60_000).toISOString())).toEqual(["2026-11-02T10:04:00.000Z"]);
  });

  it("counts overlapping tabs and devices once; the first conversation to report keeps a slot", async () => {
    const f = await fixture("2026-11-02T10:00:00Z");
    const { epoch } = f.on();
    f.clock.now = new Date("2026-11-02T10:10:00Z");
    f.store.recordConsoleTime({ epoch: epoch!, segments: [{ start: ms("2026-11-02T10:01:00Z"), end: ms("2026-11-02T10:03:00Z"), threadId: f.garden.id }] });
    f.store.recordConsoleTime({ epoch: epoch!, segments: [
      { start: ms("2026-11-02T10:02:00Z"), end: ms("2026-11-02T10:04:00Z"), threadId: f.review.id },
      { start: ms("2026-11-02T10:02:30Z"), end: ms("2026-11-02T10:05:00Z") },
      { start: ms("2026-11-02T10:05:00Z"), end: ms("2026-11-02T10:06:00Z"), threadId: "deleted-or-unknown" },
    ] });
    const report = f.store.consoleTimeReport({ date: "2026-11-02", timeZone: "UTC" });
    expect(report.totals).toEqual({ seconds: 300, conversationSeconds: 180, otherSeconds: 120 });
    expect(report.conversations.map(row => [row.title, row.seconds])).toEqual([["Seed order for Morgan", 120], ["Quarterly review draft", 60]]);
    // Deleting a conversation keeps the console total; its time becomes other.
    f.db.prepare("DELETE FROM threads WHERE id = ?").run(f.review.id);
    expect(f.store.consoleTimeReport({ date: "2026-11-02", timeZone: "UTC" }).totals).toEqual({ seconds: 300, conversationSeconds: 120, otherSeconds: 180 });
  });

  it("reports local days across DST, drills down by agent/project/conversation and derives no-project time from every row", async () => {
    const f = await fixture("2026-10-31T12:00:00Z");
    const { epoch } = f.on();
    f.clock.now = new Date("2026-11-01T07:00:00Z");
    const write = (start: string, minutes: number, threadId?: string) => f.store.recordConsoleTime({ epoch: epoch!, segments: [{ start: ms(start), end: ms(start) + minutes * 60_000, ...(threadId ? { threadId } : {}) }] });
    write("2026-11-01T03:59:00Z", 2, f.garden.id); // 23:59 EDT Oct 31 → 00:01 Nov 1 local
    write("2026-11-01T05:30:00Z", 10, f.notes.id); // 01:30 EDT
    write("2026-11-01T06:30:00Z", 5, f.review.id); // 01:30 EST, same local day
    write("2026-11-01T06:40:00Z", 3);
    f.clock.now = new Date("2026-11-02T12:00:00Z");
    const report = f.store.consoleTimeReport({ date: "2026-11-01", days: "2", timeZone: "America/New_York" });
    expect(report.days.map(day => [day.date, day.seconds, day.conversationSeconds, day.otherSeconds])).toEqual([
      ["2026-10-31", 60, 60, 0], ["2026-11-01", 60 + 600 + 300 + 180, 60 + 600 + 300, 180],
    ]);
    expect(new Date(report.days[1]!.end).getTime() - new Date(report.days[1]!.start).getTime()).toBe(25 * 3_600_000);
    expect(report.agents).toEqual([
      { sourceId: "atlas", label: "Atlas", seconds: 720, unassignedSeconds: 600 },
      { sourceId: "juniper", label: "Juniper", seconds: 300, unassignedSeconds: 300 },
    ]);
    expect(report.projects).toEqual([{ projectId: f.project.id, sourceId: "atlas", name: "Garden plans", seconds: 120 }]);
    const byAgent = f.store.consoleTimeReport({ date: "2026-11-01", days: "2", timeZone: "America/New_York", sourceId: "atlas" });
    expect(byAgent.scope).toEqual({ kind: "agent", sourceId: "atlas", label: "Atlas" });
    expect(byAgent.totals).toEqual({ seconds: 720, conversationSeconds: 720 });
    expect(byAgent.conversations.map(row => row.title)).toEqual(["Loose notes", "Seed order for Morgan"]);
    const byProject = f.store.consoleTimeReport({ date: "2026-11-01", days: "2", timeZone: "America/New_York", projectId: f.project.id });
    expect(byProject.days.map(day => day.seconds)).toEqual([60, 60]);
    const byThread = f.store.consoleTimeReport({ date: "2026-11-01", timeZone: "America/New_York", threadId: f.review.id });
    expect(byThread.scope).toMatchObject({ kind: "conversation", title: "Quarterly review draft", archived: false });
    expect(byThread.totals.seconds).toBe(300);
    expect(() => f.store.consoleTimeReport({ date: "2026-11-01", timeZone: "UTC", threadId: "missing-thread" })).toThrowError(expect.objectContaining({ status: 404 }));
  });

  it("caps lists with exact omitted totals while agent no-project time still counts every conversation", async () => {
    const f = await fixture("2026-11-02T00:00:00Z");
    const { epoch } = f.on();
    const extra = Array.from({ length: 103 }, () => f.store.createThread("juniper"));
    f.clock.now = new Date("2026-11-02T23:00:00Z");
    f.store.recordConsoleTime({ epoch: epoch!, segments: extra.map((thread, index) => ({
      start: ms("2026-11-02T01:00:00Z") + index * 60_000, end: ms("2026-11-02T01:00:00Z") + index * 60_000 + 60_000, threadId: thread.id,
    })) });
    const report = f.store.consoleTimeReport({ date: "2026-11-02", timeZone: "UTC" });
    expect(report.conversations).toHaveLength(100);
    expect(report.omitted.conversations).toEqual({ count: 3, seconds: 180 });
    expect(report.agents).toEqual([{ sourceId: "juniper", label: "Juniper", seconds: 103 * 60, unassignedSeconds: 103 * 60 }]);
  });

  it("hides minutes older than 90 elapsed days from every read before the prune removes them", async () => {
    const f = await fixture("2026-07-01T00:00:00Z");
    const { epoch } = f.on();
    f.clock.now = new Date("2026-07-02T00:00:00Z");
    f.store.recordConsoleTime({ epoch: epoch!, segments: [{ start: ms("2026-07-01T10:00:00Z"), end: ms("2026-07-01T10:05:00Z"), threadId: f.garden.id }] });
    const query = { date: "2026-09-28", days: "90", timeZone: "UTC" }; // 2026-07-01 … 2026-09-28
    // Exactly 90 days later at 10:02:30: the minutes from 10:02 are retained, 10:00 and 10:01 are not,
    // in the service and in the offline CLI alike, although nothing was pruned yet.
    f.clock.now = new Date("2026-09-29T10:02:30Z");
    const report = f.store.consoleTimeReport(query);
    expect(report).toMatchObject({ partialRange: true, retainedFrom: "2026-07-01T10:02:00.000Z", totals: { seconds: 180, conversationSeconds: 180 } });
    expect(report.conversations.map(row => row.seconds)).toEqual([180]);
    expect(f.store.consoleTimeTracking().hasHistory).toBe(true);
    expect((await inspectConsoleTime({ stateDir: f.stateDir, query, now: f.clock.now })).totals).toEqual(report.totals);
    expect(minuteRows(f.db)).toHaveLength(5);
    expect(f.store.pruneConsoleTime()).toBe(2);
    expect(f.store.consoleTimeReport(query).totals.seconds).toBe(180);
    // Once every minute is older, history reads as empty even while rows remain on disk.
    f.clock.now = new Date("2026-09-29T10:05:00Z");
    expect(minuteRows(f.db)).toHaveLength(3);
    expect(f.store.consoleTimeTracking().hasHistory).toBe(false);
    expect(f.store.consoleTimeReport(query).totals.seconds).toBe(0);
    expect((await inspectConsoleTime({ stateDir: f.stateDir, query, now: f.clock.now })).tracking.hasHistory).toBe(false);
    expect(f.store.pruneConsoleTime()).toBe(3);
    expect(threadRows(f.db)).toEqual([]);
  });

  it("keeps short scope switches down to slot rounding instead of dropping them", async () => {
    const f = await fixture("2026-11-02T10:00:00Z");
    const { epoch } = f.on();
    f.clock.now = new Date("2026-11-02T10:05:00Z");
    const start = ms("2026-11-02T10:01:00Z");
    // 30 contiguous 2-second stretches alternating between two conversations: one minute in total.
    f.store.recordConsoleTime({ epoch: epoch!, segments: Array.from({ length: 30 }, (_, index) => ({
      start: start + index * 2_000, end: start + (index + 1) * 2_000, threadId: index % 2 === 0 ? f.garden.id : f.notes.id,
    })) });
    expect(f.store.consoleTimeReport({ date: "2026-11-02", timeZone: "UTC" }).totals).toEqual({ seconds: 60, conversationSeconds: 60, otherSeconds: 0 });
  });

  it("keeps a deleted conversation's time as other after retries and when its id is reused", async () => {
    const f = await fixture("2026-11-02T10:00:00Z");
    const { epoch } = f.on();
    f.clock.now = new Date("2026-11-02T10:10:00Z");
    const slot = { start: ms("2026-11-02T10:01:00Z"), end: ms("2026-11-02T10:03:00Z") };
    f.store.recordConsoleTime({ epoch: epoch!, segments: [{ ...slot, threadId: f.garden.id }] });
    const late: WebConsoleTimeActivity = { epoch: epoch!, segments: [{ ...slot, threadId: f.review.id }] };
    f.store.recordConsoleTime(late); // another device saw a different conversation at the same moment: first claim wins
    const deleted = f.db.prepare("SELECT * FROM threads WHERE id = ?").get(f.garden.id) as Record<string, unknown>;
    f.db.prepare("DELETE FROM threads WHERE id = ?").run(f.garden.id);
    const other = { seconds: 120, conversationSeconds: 0, otherSeconds: 120 };
    expect(f.store.consoleTimeReport({ date: "2026-11-02", timeZone: "UTC" }).totals).toEqual(other);
    f.store.recordConsoleTime(late); // a retry after the delete does not hand the time to the other conversation
    expect(f.store.consoleTimeReport({ date: "2026-11-02", timeZone: "UTC" }).totals).toEqual(other);
    // A new conversation reusing the id (as a recreated automation thread may) is not credited with the old time,
    // nor with activity from before it existed.
    f.clock.now = new Date("2026-11-02T10:20:00Z");
    const columns = Object.keys(deleted);
    f.db.prepare(`INSERT INTO threads (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`)
      .run(...columns.map(column => (column === "created_at" ? "2026-11-02T10:15:00.000Z" : deleted[column]) as string | number | null));
    f.store.recordConsoleTime({ epoch: epoch!, segments: [{ ...slot, threadId: f.garden.id },
      { start: ms("2026-11-02T10:14:00Z"), end: ms("2026-11-02T10:16:00Z"), threadId: f.garden.id }] });
    const after = f.store.consoleTimeReport({ date: "2026-11-02", timeZone: "UTC" });
    expect(after.totals).toEqual({ seconds: 240, conversationSeconds: 60, otherSeconds: 180 });
    expect(after.conversations.map(row => [row.threadId, row.seconds])).toEqual([[f.garden.id, 60]]);
  });
});

describe("console time devices", () => {
  const KEY_A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", KEY_B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  const span = (start: string, seconds: number, threadId?: string) => ({ start: ms(start), end: ms(start) + seconds * 1_000, ...(threadId ? { threadId } : {}) });
  const report = (f: Awaited<ReturnType<typeof fixture>>) => f.store.consoleTimeReport({ date: "2026-11-02", timeZone: "UTC" });

  it("validates device keys and names before any write", () => {
    const epoch = "0b1c2d3e-4f50-4a61-8b72-93a4b5c6d7e8";
    expect(parseConsoleTimeDeviceRequest({ epoch, device: KEY_A, name: "  Kitchen\tlaptop " })).toEqual({ epoch, device: KEY_A, name: "Kitchen laptop" });
    expect(parseConsoleTimeDeviceRequest({ epoch, device: KEY_A, name: "Café 2" }).name).toBe("Café 2");
    for (const name of ["", "   ", "x".repeat(41), "Kitchen\u001b[31m", "Right\u202eleft", "zero\u200bwidth", 7, "line\u2028break"]) {
      expect(() => parseConsoleTimeDeviceRequest({ epoch, device: KEY_A, name }), JSON.stringify(name)).toThrowError(expect.objectContaining({ code: "invalid_time_device_name" }));
    }
    for (const body of [{ epoch, device: "A".repeat(32) }, { epoch, device: KEY_A.slice(1) }, { epoch, device: KEY_A, label: "x" }, { device: KEY_A }]) {
      expect(() => parseConsoleTimeDeviceRequest(body), JSON.stringify(body)).toThrowError(expect.objectContaining({ code: "invalid_time_activity" }));
    }
    expect(() => parseConsoleTimeActivity({ epoch, device: "not-a-key", segments: [{ start: 1, end: 2 }] })).toThrowError(expect.objectContaining({ code: "invalid_time_activity" }));
  });

  it("counts each profile once across its tabs and retries, keeps the combined union and an unattributed bucket", async () => {
    const f = await fixture("2026-11-02T10:00:00Z");
    const { epoch } = f.on();
    f.clock.now = new Date("2026-11-02T10:30:00Z");
    // Profile A: two tabs overlapping, one retried. Profile B overlaps A. One browser cannot keep a key.
    f.store.recordConsoleTime({ epoch: epoch!, device: KEY_A, segments: [span("2026-11-02T10:01:00Z", 120, f.garden.id)] });
    const tab = { epoch: epoch!, device: KEY_A, segments: [span("2026-11-02T10:02:00Z", 120)] };
    f.store.recordConsoleTime(tab);
    f.store.recordConsoleTime(tab);
    f.store.recordConsoleTime({ epoch: epoch!, device: KEY_B, segments: [span("2026-11-02T10:03:00Z", 120, f.review.id)] });
    f.store.recordConsoleTime({ epoch: epoch!, segments: [span("2026-11-02T10:10:00Z", 60)] });
    const r = report(f);
    expect(r.totals).toEqual({ seconds: 300, conversationSeconds: 240, otherSeconds: 60 });
    expect(r.devices).toEqual([{ deviceId: 1, name: "Browser 1", seconds: 180 }, { deviceId: 2, name: "Browser 2", seconds: 120 }]);
    expect(r.unattributedDeviceSeconds).toBe(60);
    // Profiles overlap (10:03–10:04), so the rows add up to more than the combined total.
    expect(r.devices.reduce((sum, row) => sum + row.seconds, 0) + r.unattributedDeviceSeconds).toBe(360);
    expect(r.totals.seconds).toBeLessThan(360);
    expect(r.omitted.devices).toEqual({ count: 0, seconds: 0 });
    // Scoped reports keep conversation figures and never guess a device's conversations.
    const scoped = f.store.consoleTimeReport({ date: "2026-11-02", timeZone: "UTC", threadId: f.garden.id });
    expect(scoped).toMatchObject({ devices: [], unattributedDeviceSeconds: 0, totals: { seconds: 120 } });
    const stored = f.db.prepare("SELECT key_hash FROM console_time_devices").all() as Array<{ key_hash: string }>;
    expect(stored.every(row => /^[0-9a-f]{64}$/u.test(row.key_hash) && row.key_hash !== KEY_A && row.key_hash !== KEY_B)).toBe(true);
  });

  it("renames a profile for its past time, fences stale renames, and never lets a flush overwrite a name", async () => {
    const f = await fixture("2026-11-02T10:00:00Z");
    const { epoch } = f.on();
    f.clock.now = new Date("2026-11-02T10:30:00Z");
    expect(f.store.consoleTimeDevice({ epoch: epoch!, device: KEY_A })).toMatchObject({ device: { deviceId: 1, name: "Browser 1" } });
    f.store.recordConsoleTime({ epoch: epoch!, device: KEY_A, segments: [span("2026-11-02T10:01:00Z", 60)] });
    expect(f.store.consoleTimeDevice({ epoch: epoch!, device: KEY_A, name: "Kitchen laptop" }).device).toEqual({ deviceId: 1, name: "Kitchen laptop" });
    f.store.recordConsoleTime({ epoch: epoch!, device: KEY_A, segments: [span("2026-11-02T10:05:00Z", 60)] }); // a stale tab's flush
    expect(report(f).devices).toEqual([{ deviceId: 1, name: "Kitchen laptop", seconds: 120 }]);
    const paused = f.store.changeConsoleTimeTracking("pause", false);
    // A tab still on the old epoch cannot rename; the current epoch can, while paused.
    expect(() => f.store.consoleTimeDevice({ epoch: epoch!, device: KEY_A, name: "Old tab" })).toThrowError(expect.objectContaining({ status: 409 }));
    expect(f.store.consoleTimeDevice({ epoch: paused.epoch!, device: KEY_A, name: "Desk laptop" }).device?.name).toBe("Desk laptop");
    const resumed = f.store.changeConsoleTimeTracking("resume", false);
    expect(f.store.consoleTimeDevice({ epoch: resumed.epoch!, device: KEY_A }).device).toEqual({ deviceId: 1, name: "Desk laptop" }); // pause keeps names
  });

  it("deletes devices with history so a returning key starts unnamed and unlinked, and forgets them when off", async () => {
    const f = await fixture("2026-11-02T10:00:00Z");
    const { epoch } = f.on();
    f.clock.now = new Date("2026-11-02T10:30:00Z");
    f.store.consoleTimeDevice({ epoch: epoch!, device: KEY_B });
    f.store.consoleTimeDevice({ epoch: epoch!, device: KEY_A, name: "Kitchen laptop" });
    f.store.recordConsoleTime({ epoch: epoch!, device: KEY_A, segments: [span("2026-11-02T10:01:00Z", 60)] });
    const hashBefore = (f.db.prepare("SELECT key_hash FROM console_time_devices WHERE id = 2").get() as { key_hash: string }).key_hash;
    const cleared = f.store.changeConsoleTimeTracking("clear", true);
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM console_time_devices").get()).toEqual({ n: 0 });
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM console_time_device_minutes").get()).toEqual({ n: 0 });
    // The same browser key after the clear: a fresh default name, a new hash, numbering restarted.
    const again = f.store.consoleTimeDevice({ epoch: cleared.epoch!, device: KEY_A });
    expect(again.device).toEqual({ deviceId: 1, name: "Browser 1" });
    expect((f.db.prepare("SELECT key_hash FROM console_time_devices").get() as { key_hash: string }).key_hash).not.toBe(hashBefore);
    f.store.changeConsoleTimeTracking("disable", true);
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM console_time_devices").get()).toEqual({ n: 0 });
    expect(() => f.store.consoleTimeDevice({ epoch: cleared.epoch!, device: KEY_A })).toThrowError(expect.objectContaining({ status: 409 }));
  });

  it("never revives an expired device's name between the retention cutoff and the hourly prune", async () => {
    const f = await fixture("2026-07-01T00:00:00Z");
    const { epoch } = f.on();
    f.clock.now = new Date("2026-07-01T11:00:00Z");
    f.store.consoleTimeDevice({ epoch: epoch!, device: KEY_A, name: "Kitchen laptop" });
    f.store.recordConsoleTime({ epoch: epoch!, device: KEY_A, segments: [span("2026-07-01T10:00:00Z", 60)] });
    expect(f.db.prepare("SELECT last_minute FROM console_time_devices").get()).toEqual({ last_minute: Math.floor(ms("2026-07-01T11:00:00Z") / 60_000) });
    // Its newest minute (11:00, registration) leaves retention 90 days later; no prune has run.
    f.clock.now = new Date("2026-09-29T11:01:00Z");
    f.store.recordConsoleTime({ epoch: epoch!, device: KEY_A, segments: [span("2026-09-29T11:00:00Z", 30)] });
    const r = f.store.consoleTimeReport({ date: "2026-09-29", timeZone: "UTC" });
    expect(r.devices).toEqual([{ deviceId: 2, name: "Browser 2", seconds: 30 }]);
    expect(f.db.prepare("SELECT id, name FROM console_time_devices").all()).toEqual([{ id: 2, name: "Browser 2" }]);
    // A device that keeps being used stays itself.
    f.clock.now = new Date("2026-09-29T11:30:00Z");
    expect(f.store.consoleTimeDevice({ epoch: epoch!, device: KEY_A }).device).toEqual({ deviceId: 2, name: "Browser 2" });
  });

  it("frees places held by expired devices when the cap is reached", async () => {
    const f = await fixture("2026-07-01T00:00:00Z");
    const { epoch } = f.on();
    f.clock.now = new Date("2026-07-01T11:00:00Z");
    for (let index = 0; index < 64; index += 1) f.store.consoleTimeDevice({ epoch: epoch!, device: index.toString(16).padStart(32, "d") });
    expect(f.store.consoleTimeDevice({ epoch: epoch!, device: KEY_B }).device).toBeNull();
    f.clock.now = new Date("2026-09-29T12:00:00Z");
    expect(f.store.consoleTimeDevice({ epoch: epoch!, device: KEY_B }).device).toMatchObject({ name: expect.stringMatching(/^Browser \d+$/u) });
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM console_time_devices").get()).toEqual({ n: 1 });
  });

  it("prunes device time and unused names with retention, and caps how many devices are kept", async () => {
    const f = await fixture("2026-07-01T00:00:00Z");
    const { epoch } = f.on();
    f.clock.now = new Date("2026-07-01T11:00:00Z");
    f.store.recordConsoleTime({ epoch: epoch!, device: KEY_A, segments: [span("2026-07-01T10:00:00Z", 60)] });
    const keys = Array.from({ length: 70 }, (_, index) => index.toString(16).padStart(32, "c"));
    const answers = keys.map(device => f.store.consoleTimeDevice({ epoch: epoch!, device }).device);
    expect(answers.filter(device => device === null)).toHaveLength(70 - 63); // 64 kept, including KEY_A
    f.store.recordConsoleTime({ epoch: epoch!, device: keys.at(-1)!, segments: [span("2026-07-01T10:30:00Z", 60)] });
    expect(f.store.consoleTimeReport({ date: "2026-07-01", timeZone: "UTC" }).unattributedDeviceSeconds).toBe(60);
    f.clock.now = new Date("2026-09-29T12:00:00Z"); // 90 days on: everything is outside retention
    f.store.pruneConsoleTime();
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM console_time_devices").get()).toEqual({ n: 0 });
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM console_time_device_minutes").get()).toEqual({ n: 0 });
  });
});

describe("console time migration", () => {
  it("adds validated tables to a schema-50 store without touching history", async () => {
    const f = await fixture();
    f.store.close(); stores.splice(0);
    f.db.exec(`DROP TABLE console_time_threads; DROP TABLE console_time_minutes; DROP TABLE console_time_device_minutes;
      DROP TABLE console_time_devices; PRAGMA user_version = 50;`);
    const before = f.db.prepare("SELECT id, title FROM threads ORDER BY id").all();
    const reopened = await WebStore.open({ stateDir: f.stateDir });
    stores.push(reopened);
    expect(f.db.prepare("PRAGMA user_version").get()).toEqual({ user_version: WEB_STORAGE_SCHEMA_VERSION });
    expect(WEB_STORAGE_SCHEMA_VERSION).toBe(52);
    expect(f.db.prepare("SELECT id, title FROM threads ORDER BY id").all()).toEqual(before);
    expect(reopened.consoleTimeTracking().state).toBe("off");
    validateWebStorageShape(f.db);
    f.db.exec("DROP INDEX console_time_threads_by_thread");
    expect(() => validateWebStorageShape(f.db)).toThrowError(expect.objectContaining({ code: "storage_corrupt" }));
    f.db.close();
  });
});

describe("read-only console time inspector", () => {
  it("matches the service report, writes nothing and handles absent, older, newer and unsafe databases", async () => {
    const f = await fixture("2026-11-02T09:00:00Z");
    const { epoch } = f.on();
    f.clock.now = new Date("2026-11-02T12:00:00Z");
    f.store.recordConsoleTime({ epoch: epoch!, segments: [{ start: ms("2026-11-02T10:00:00Z"), end: ms("2026-11-02T10:30:00Z"), threadId: f.garden.id }] });
    f.store.consoleTimeDevice({ epoch: epoch!, device: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", name: "Kitchen \u00e9 laptop" });
    f.store.recordConsoleTime({ epoch: epoch!, device: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", segments: [{ start: ms("2026-11-02T10:10:00Z"), end: ms("2026-11-02T10:40:00Z") }] });
    const query = { date: "2026-11-02", days: 7, timeZone: "Europe/Berlin" };
    const service = f.store.consoleTimeReport(query);
    expect(service.devices).toEqual([{ deviceId: 1, name: "Kitchen é laptop", seconds: 1_800 }]);
    const before = await stat(join(f.stateDir, "state.sqlite"));
    expect(await inspectConsoleTime({ stateDir: f.stateDir, query, now: f.clock.now })).toEqual(service);
    expect((await stat(join(f.stateDir, "state.sqlite"))).mtimeMs).toBe(before.mtimeMs);
    const empty = await inspectConsoleTime({ stateDir: join(await root(), "missing"), query, now: f.clock.now });
    expect(empty).toMatchObject({ tracking: { state: "off", hasHistory: false }, totals: { seconds: 0, conversationSeconds: 0, otherSeconds: 0 } });
    expect(empty.days).toHaveLength(7);
    f.store.close(); stores.splice(0);
    f.db.exec(`PRAGMA user_version = ${String(WEB_STORAGE_SCHEMA_VERSION + 1)}`);
    await expect(inspectConsoleTime({ stateDir: f.stateDir, query, now: f.clock.now })).rejects.toMatchObject({ code: "unsupported_storage_schema" });
    f.db.exec("PRAGMA user_version = 50");
    expect((await inspectConsoleTime({ stateDir: f.stateDir, query, now: f.clock.now })).totals.seconds).toBe(0);
    f.db.close();
    await chmod(join(f.stateDir, "state.sqlite"), 0o644);
    await expect(inspectConsoleTime({ stateDir: f.stateDir, query, now: f.clock.now })).rejects.toMatchObject({ code: "invalid_state_database" });
  });
});

describe("console time routes", () => {
  it("require the exact console origin, never cache, bound bodies and expose only the fixed contract", async () => {
    const path = await root();
    const server = await startWebServer({ port: 0, host: "127.0.0.1", voice: false, stateDir: join(path, "web"), discoveryIntervalMs: 0, purgeIntervalMs: 0,
      discoverImpl: async () => [fakeDiscoveredAgent()], fetchImpl: async () => Response.json({ schema: 1, capabilities: {} }) });
    try {
      const base = `${server.url}api/v1/console/time`;
      const origin = new URL(server.url).origin;
      const json = { "Content-Type": "application/json" };
      for (const [url, init] of [[`${base}/tracking`, {}], [`${base}/tracking`, { method: "POST", headers: json, body: '{"action":"enable"}' }],
        [`${base}/report?date=2026-01-01&timeZone=UTC`, {}], [`${base}/tracking`, { method: "POST", headers: { ...json, Origin: "https://foreign.invalid" }, body: '{"action":"enable"}' }]] as const) {
        expect((await fetch(url, init)).status, url).toBe(403);
      }
      const read = await fetch(`${base}/tracking`, { headers: { "X-Mono-Agent-Web-Origin": origin } });
      expect(read.status).toBe(200);
      expect(read.headers.get("cache-control")).toContain("no-store");
      expect(((await read.json()) as { tracking: { state: string } }).tracking.state).toBe("off");
      const headers = { ...json, Origin: origin };
      expect((await fetch(`${base}/tracking`, { method: "POST", headers, body: '{"action":"disable"}' })).status).toBe(400);
      expect((await fetch(`${base}/tracking`, { method: "POST", headers, body: '{"action":"enable","state":"on"}' })).status).toBe(400);
      const enabled = await (await fetch(`${base}/tracking`, { method: "POST", headers, body: '{"action":"enable"}' })).json() as { tracking: { state: string; epoch: string; serverTime: string } };
      expect(enabled.tracking.state).toBe("on");
      const serverNow = Date.parse(enabled.tracking.serverTime);
      const activity = { epoch: enabled.tracking.epoch, segments: [{ start: serverNow + 1_000, end: serverNow + 31_000 }] };
      expect((await fetch(`${base}/activity`, { method: "POST", headers, body: JSON.stringify(activity) })).status).toBe(200);
      expect((await fetch(`${base}/activity`, { method: "POST", headers, body: JSON.stringify({ ...activity, epoch: "0b1c2d3e-4f50-4a61-8b72-93a4b5c6d7e8" }) })).status).toBe(409);
      expect((await fetch(`${base}/activity`, { method: "POST", headers, body: JSON.stringify({ ...activity, pad: "x".repeat(70_000) }) })).status).toBe(413);
      // The device key travels only in an exact-origin body; a foreign origin cannot register or rename.
      const deviceBody = JSON.stringify({ epoch: enabled.tracking.epoch, device: "fedcba9876543210fedcba9876543210", name: "Kitchen tablet" });
      expect((await fetch(`${base}/device`, { method: "POST", headers: { ...json, Origin: "https://foreign.invalid" }, body: deviceBody })).status).toBe(403);
      const named = await fetch(`${base}/device`, { method: "POST", headers, body: deviceBody });
      expect(named.status).toBe(200);
      expect(named.headers.get("cache-control")).toContain("no-store");
      expect(await named.json()).toMatchObject({ device: { deviceId: 1, name: "Kitchen tablet" }, tracking: { state: "on" } });
      expect((await fetch(`${base}/device`, { method: "POST", headers, body: deviceBody.replace("Kitchen tablet", "\\u001b[2J") })).status).toBe(400);
      const today = new Intl.DateTimeFormat("en-CA", { timeZone: "UTC" }).format(new Date());
      const report = await fetch(`${base}/report?${new URLSearchParams({ date: today, timeZone: "UTC" })}`, { headers: { "X-Mono-Agent-Web-Origin": origin } });
      expect(report.status).toBe(200);
      expect(report.headers.get("cache-control")).toContain("no-store");
      expect(await report.json()).toMatchObject({ schema: "mono-agent.console-time.v1", tracking: { state: "on" } });
      expect((await fetch(`${base}/report?${new URLSearchParams({ date: "2999-01-01", timeZone: "UTC" })}`, { headers })).status).toBe(400);
    } finally { await server.stop(); }
  });
});
