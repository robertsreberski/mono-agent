import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { DatabaseSync, StatementSync } from "node:sqlite";

import {
  CONSOLE_TIME_ADMISSION_WINDOW_MS,
  CONSOLE_TIME_FUTURE_TOLERANCE_MS,
  CONSOLE_TIME_LIST_LIMITS,
  CONSOLE_TIME_MAX_DEVICES,
  CONSOLE_TIME_REPORT_SCHEMA,
  CONSOLE_TIME_RETENTION_DAYS,
  CONSOLE_TIME_SLOT_MS,
  CONSOLE_TIME_SLOTS_PER_MINUTE,
  isConsoleTimeEpoch,
  minuteMasks,
  slotCountSql,
  type ConsoleTimeRange,
} from "./console-time.js";
import type {
  WebConsoleTimeAction,
  WebConsoleTimeActivity,
  WebConsoleTimeDevice,
  WebConsoleTimeDeviceRequest,
  WebConsoleTimeOmitted,
  WebConsoleTimeReport,
  WebConsoleTimeScope,
  WebConsoleTimeTracking,
} from "./contracts.js";
import { WebConsoleError } from "./errors.js";

/**
 * SQL over an open `state.sqlite`, shared by the service (inside its own
 * transactions) and the read-only CLI inspector. No content, title or device
 * identity is written: minute masks and a conversation id only.
 */
export const CONSOLE_TIME_SETTING_KEY = "console_time_tracking_v1";
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const RETENTION_MS = CONSOLE_TIME_RETENTION_DAYS * DAY_MS;
const SLOTS_MASK = (1 << CONSOLE_TIME_SLOTS_PER_MINUTE) - 1;

/**
 * First retained minute: the one holding the instant exactly 90 elapsed days
 * ago. Reports and `hasHistory` read only from here, whether or not the hourly
 * prune has physically removed older rows yet (it only runs while the console
 * service does), so a stopped console and the offline CLI agree with a running one.
 */
export function consoleTimeRetainedMinute(now: Date): number {
  return Math.floor((now.getTime() - RETENTION_MS) / MINUTE_MS);
}

/**
 * `salt` keys device hashes. It survives pause and resume, so a browser keeps
 * its name, and rotates when history is deleted, so a browser's key can never
 * be matched to anything recorded before the deletion.
 */
interface StoredSetting { readonly state: "on" | "paused"; readonly epoch: string; readonly since: string; readonly salt: string }

/** A damaged row reads as off: nothing records until the owner turns tracking on again. */
export function readConsoleTimeSetting(database: DatabaseSync): StoredSetting | undefined {
  const row = database.prepare("SELECT value FROM settings WHERE key = ?").get(CONSOLE_TIME_SETTING_KEY) as { value: string } | undefined;
  if (row === undefined) return undefined;
  try {
    const parsed = JSON.parse(row.value) as Record<string, unknown>;
    if ((parsed.state === "on" || parsed.state === "paused") && isConsoleTimeEpoch(parsed.epoch)
      && typeof parsed.since === "string" && Number.isFinite(Date.parse(parsed.since))
      && typeof parsed.salt === "string" && /^[0-9a-f]{64}$/u.test(parsed.salt) && Object.keys(parsed).length === 4) {
      return { state: parsed.state, epoch: parsed.epoch, since: new Date(parsed.since).toISOString(), salt: parsed.salt };
    }
  } catch { /* fall through */ }
  return undefined;
}

export function consoleTimeTracking(database: DatabaseSync, now: Date): WebConsoleTimeTracking {
  const setting = readConsoleTimeSetting(database);
  const hasHistory = database.prepare("SELECT 1 FROM console_time_minutes WHERE minute >= ? LIMIT 1").get(consoleTimeRetainedMinute(now)) !== undefined;
  return {
    state: setting?.state ?? "off",
    ...(setting === undefined ? {} : { epoch: setting.epoch, since: setting.since }),
    retentionDays: CONSOLE_TIME_RETENTION_DAYS,
    hasHistory,
    serverTime: now.toISOString(),
  };
}

function writeSetting(database: DatabaseSync, setting: StoredSetting | undefined): void {
  if (setting === undefined) database.prepare("DELETE FROM settings WHERE key = ?").run(CONSOLE_TIME_SETTING_KEY);
  else database.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .run(CONSOLE_TIME_SETTING_KEY, JSON.stringify(setting));
}

/** All recorded time and every device name, and the device numbering restarts. */
function deleteHistory(database: DatabaseSync): void {
  database.exec(`DELETE FROM console_time_threads; DELETE FROM console_time_minutes;
    DELETE FROM console_time_device_minutes; DELETE FROM console_time_devices;
    DELETE FROM sqlite_sequence WHERE name = 'console_time_devices';`);
}

const newSalt = () => randomBytes(32).toString("hex");

/**
 * Apply one owner action. The caller owns the write transaction. Pause and
 * resume never delete; only confirmed `clear` and `disable` do. Every change
 * of state rotates the epoch, which refuses activity buffered before it.
 */
export function applyConsoleTimeAction(database: DatabaseSync, action: WebConsoleTimeAction, confirmed: boolean, now: Date): void {
  if ((action === "clear" || action === "disable") && !confirmed) {
    throw new WebConsoleError("confirmation_required", "Deleting console time history requires confirmation.", 400);
  }
  const current = readConsoleTimeSetting(database);
  const fresh = (state: "on" | "paused", salt: string): StoredSetting => ({ state, epoch: randomUUID(), since: now.toISOString(), salt });
  switch (action) {
    case "enable":
      if (current?.state !== "on") writeSetting(database, fresh("on", current?.salt ?? newSalt()));
      return;
    case "resume":
      if (current === undefined) throw new WebConsoleError("time_tracking_off", "Time tracking is off. Turn it on first.", 409);
      if (current.state === "paused") writeSetting(database, fresh("on", current.salt));
      return;
    case "pause":
      if (current === undefined) throw new WebConsoleError("time_tracking_off", "Time tracking is off.", 409);
      if (current.state === "on") writeSetting(database, fresh("paused", current.salt));
      return;
    case "clear":
      deleteHistory(database);
      if (current !== undefined) writeSetting(database, fresh(current.state, newSalt()));
      return;
    case "disable":
      deleteHistory(database);
      writeSetting(database, undefined);
      return;
  }
}

export interface ConsoleTimeWriteStatements {
  readonly upsertDeviceMinute: StatementSync;
  readonly touchDevice: StatementSync;
  readonly threadCreated: StatementSync;
  readonly upsertMinute: StatementSync;
  readonly claimed: StatementSync;
  readonly claim: StatementSync;
  readonly upsertThread: StatementSync;
}

export function consoleTimeWriteStatements(database: DatabaseSync): ConsoleTimeWriteStatements {
  return {
    upsertDeviceMinute: database.prepare(`INSERT INTO console_time_device_minutes (minute, device_id, mask) VALUES (?, ?, ?)
      ON CONFLICT(minute, device_id) DO UPDATE SET mask = mask | excluded.mask`),
    touchDevice: database.prepare("UPDATE console_time_devices SET last_minute = max(last_minute, ?) WHERE id = ?"),
    threadCreated: database.prepare("SELECT created_at FROM threads WHERE id = ?"),
    upsertMinute: database.prepare(`INSERT INTO console_time_minutes (minute, mask) VALUES (?, ?)
      ON CONFLICT(minute) DO UPDATE SET mask = mask | excluded.mask`),
    claimed: database.prepare("SELECT claimed FROM console_time_minutes WHERE minute = ?"),
    claim: database.prepare("UPDATE console_time_minutes SET claimed = claimed | ? WHERE minute = ?"),
    upsertThread: database.prepare(`INSERT INTO console_time_threads (minute, thread_id, mask) VALUES (?, ?, ?)
      ON CONFLICT(minute, thread_id) DO UPDATE SET mask = mask | excluded.mask`),
  };
}

function currentSetting(database: DatabaseSync, activity: { readonly epoch: string }, states: readonly ("on" | "paused")[]): StoredSetting {
  const setting = readConsoleTimeSetting(database);
  if (setting === undefined || !states.includes(setting.state) || setting.epoch !== activity.epoch) {
    throw new WebConsoleError("time_tracking_changed", "Time tracking changed; discard buffered activity and read the current state.", 409);
  }
  return setting;
}

/**
 * Forget devices whose newest minute (or registration) is outside retention,
 * with every device minute outside it. `last_minute` makes this a scan of at
 * most the device cap, never of device minutes.
 */
function expireDevices(database: DatabaseSync, cutoff: number): void {
  database.prepare("DELETE FROM console_time_device_minutes WHERE minute < ?").run(cutoff);
  database.prepare("DELETE FROM console_time_devices WHERE last_minute < ?").run(cutoff);
}

/**
 * The device for a browser key, registering it with the default name
 * "Browser N" when it is new. A device with no retained time has expired:
 * it is forgotten before the hourly prune would, so its old name never
 * returns, and the key registers afresh. Null beyond the device limit: that
 * browser's time then counts as unattributed.
 */
function resolveDevice(database: DatabaseSync, setting: StoredSetting, key: string, now: Date): WebConsoleTimeDevice | null {
  const hash = createHash("sha256").update(`${setting.salt}:${key}`).digest("hex");
  const cutoff = consoleTimeRetainedMinute(now);
  const known = database.prepare("SELECT id, name, last_minute FROM console_time_devices WHERE key_hash = ?").get(hash) as
    { id: number; name: string; last_minute: number } | undefined;
  if (known !== undefined && known.last_minute >= cutoff) return { deviceId: known.id, name: known.name };
  if (known !== undefined) expireDevices(database, cutoff);
  let count = (database.prepare("SELECT COUNT(*) AS n FROM console_time_devices").get() as { n: number }).n;
  if (count >= CONSOLE_TIME_MAX_DEVICES) {
    expireDevices(database, cutoff); // expired devices never hold a place
    count = (database.prepare("SELECT COUNT(*) AS n FROM console_time_devices").get() as { n: number }).n;
    if (count >= CONSOLE_TIME_MAX_DEVICES) return null;
  }
  const minute = Math.floor(now.getTime() / MINUTE_MS);
  const { id } = database.prepare("INSERT INTO console_time_devices (key_hash, name, created_minute, last_minute) VALUES (?, 'Browser', ?, ?) RETURNING id")
    .get(hash, minute, minute) as { id: number };
  const name = `Browser ${String(id)}`;
  database.prepare("UPDATE console_time_devices SET name = ? WHERE id = ?").run(name, id);
  return { deviceId: id, name };
}

/**
 * Look this browser profile up (registering it) and optionally rename it. The
 * caller owns the write transaction. Allowed while on or paused under the
 * current epoch, so a stale tab cannot rename into deleted or newer history.
 */
export function consoleTimeDevice(database: DatabaseSync, request: WebConsoleTimeDeviceRequest, now: Date): WebConsoleTimeDevice | null {
  const setting = currentSetting(database, request, ["on", "paused"]);
  const device = resolveDevice(database, setting, request.device, now);
  if (device === null || request.name === undefined || request.name === device.name) return device;
  database.prepare("UPDATE console_time_devices SET name = ? WHERE id = ?").run(request.name, device.deviceId);
  return { deviceId: device.deviceId, name: request.name };
}

/** Slots of `minute` at or after `fromSlot` (a slot index since the Unix epoch). */
function slotsFrom(minute: number, fromSlot: number): number {
  const offset = fromSlot - minute * CONSOLE_TIME_SLOTS_PER_MINUTE;
  if (offset <= 0) return SLOTS_MASK;
  if (offset >= CONSOLE_TIME_SLOTS_PER_MINUTE) return 0;
  return SLOTS_MASK & ~((1 << offset) - 1);
}

/**
 * Admit one activity batch. The caller owns the write transaction.
 *
 * Timestamps were frozen on the server's clock when the browser captured them,
 * so the same batch maps to the same slots on every retry: nothing here shifts
 * a segment. Activity before the current period or the 24-hour admission
 * window is trimmed; activity ending after the service's clock is refused.
 * Every segment is kept down to the slot rounding, so many short scope
 * switches still add up.
 *
 * Each slot is counted once in the console total, and at most one
 * conversation (the first to report it) ever claims it. The claim is kept on
 * the minute row itself, so when that conversation is deleted its time stays
 * other console time: a retried or delayed batch naming another conversation,
 * or a new conversation that reuses the id, cannot take it over. A
 * conversation is also never credited with slots from before it was created.
 */
export function recordConsoleTimeActivity(
  database: DatabaseSync,
  statements: ConsoleTimeWriteStatements,
  activity: WebConsoleTimeActivity,
  now: Date,
): { readonly acceptedSegments: number; readonly refusedSegments: number } {
  const setting = currentSetting(database, activity, ["on"]);
  const at = now.getTime();
  const lower = Math.max(Date.parse(setting.since), at - CONSOLE_TIME_ADMISSION_WINDOW_MS);
  const upper = at + CONSOLE_TIME_FUTURE_TOLERANCE_MS;
  const createdSlot = new Map<string, number | null>();
  // Each profile's own union; 0 holds browsers without a key or beyond the limit.
  const deviceId = activity.device === undefined ? 0 : resolveDevice(database, setting, activity.device, now)?.deviceId ?? 0;
  let acceptedSegments = 0;
  let refusedSegments = 0;
  for (const segment of [...activity.segments].sort((a, b) => a.start - b.start || a.end - b.end)) {
    if (segment.end > upper) { refusedSegments += 1; continue; }
    const start = Math.max(segment.start, lower);
    if (start >= segment.end) { refusedSegments += 1; continue; }
    const threadId = segment.threadId;
    let fromSlot: number | null = null;
    if (threadId !== undefined) {
      if (!createdSlot.has(threadId)) {
        const row = statements.threadCreated.get(threadId) as { created_at: string } | undefined;
        const created = row === undefined ? Number.NaN : Date.parse(row.created_at);
        createdSlot.set(threadId, Number.isFinite(created) ? Math.floor(created / CONSOLE_TIME_SLOT_MS) : null);
      }
      fromSlot = createdSlot.get(threadId) ?? null;
    }
    for (const [minute, bits] of minuteMasks(start, segment.end)) {
      statements.upsertMinute.run(minute, bits);
      statements.upsertDeviceMinute.run(minute, deviceId, bits);
      if (threadId === undefined || fromSlot === null) continue;
      const claimed = (statements.claimed.get(minute) as { claimed: number }).claimed;
      const add = bits & ~claimed & slotsFrom(minute, fromSlot);
      if (add === 0) continue;
      statements.upsertThread.run(minute, threadId, add);
      statements.claim.run(add, minute);
    }
    acceptedSegments += 1;
    if (deviceId !== 0) statements.touchDevice.run(Math.floor((segment.end - 1) / MINUTE_MS), deviceId);
  }
  return { acceptedSegments, refusedSegments };
}

/**
 * Physically remove minutes before the retained one. Reads already ignore
 * them; this keeps the file small. Returns deleted minute rows.
 */
export function pruneConsoleTime(database: DatabaseSync, now: Date): number {
  const cutoff = consoleTimeRetainedMinute(now);
  database.prepare("DELETE FROM console_time_threads WHERE minute < ?").run(cutoff);
  // A device with no retained time is forgotten with its name.
  expireDevices(database, cutoff);
  return Number(database.prepare("DELETE FROM console_time_minutes WHERE minute < ?").run(cutoff).changes);
}

interface ThreadMeta {
  readonly sourceId: string;
  readonly projectId: string | null;
  readonly title: string;
  readonly archived: boolean;
  readonly label: string;
  readonly projectName: string | null;
}

function notFound(): WebConsoleError {
  return new WebConsoleError("time_scope_not_found", "That agent, project or conversation is not in this console.", 404);
}

function resolveScope(database: DatabaseSync, range: ConsoleTimeRange): WebConsoleTimeScope {
  const filter = range.filter;
  if (filter === undefined) return { kind: "console" };
  if ("sourceId" in filter) {
    const row = database.prepare("SELECT label FROM agents WHERE source_id = ?").get(filter.sourceId) as { label: string } | undefined;
    if (!row) throw notFound();
    return { kind: "agent", sourceId: filter.sourceId, label: row.label };
  }
  if ("projectId" in filter) {
    const row = database.prepare("SELECT source_id, name FROM projects WHERE id = ?").get(filter.projectId) as { source_id: string; name: string } | undefined;
    if (!row) throw notFound();
    return { kind: "project", projectId: filter.projectId, sourceId: row.source_id, name: row.name };
  }
  const row = database.prepare("SELECT source_id, project_id, title, archived_at FROM threads WHERE id = ?").get(filter.threadId) as
    { source_id: string; project_id: string | null; title: string; archived_at: string | null } | undefined;
  if (!row) throw notFound();
  return { kind: "conversation", threadId: filter.threadId, sourceId: row.source_id, projectId: row.project_id, title: row.title, archived: row.archived_at !== null };
}

function inScope(scope: WebConsoleTimeScope, threadId: string, meta: ThreadMeta): boolean {
  switch (scope.kind) {
    case "console": return true;
    case "agent": return meta.sourceId === scope.sourceId;
    case "project": return meta.projectId === scope.projectId;
    case "conversation": return threadId === scope.threadId;
  }
}

function ranked<T extends { readonly seconds: number }>(rows: T[], id: (row: T) => string, limit: number): { rows: T[]; omitted: WebConsoleTimeOmitted } {
  rows.sort((a, b) => b.seconds - a.seconds || id(a).localeCompare(id(b)));
  const rest = rows.slice(limit);
  return { rows: rows.slice(0, limit), omitted: { count: rest.length, seconds: rest.reduce((sum, row) => sum + row.seconds, 0) } };
}

/**
 * Build one report from aggregated SQL. Minutes are grouped by local day in
 * SQLite (a range join on the minute key), so a 90-day range never
 * materialises per-minute rows in JavaScript. Callers provide a consistent
 * read snapshot.
 */
export function readConsoleTimeReport(
  database: DatabaseSync,
  range: ConsoleTimeRange,
  tracking: WebConsoleTimeTracking,
  now: Date,
): WebConsoleTimeReport {
  const scope = resolveScope(database, range);
  // Each day reads only retained minutes, even where the prune has not run yet.
  const retained = consoleTimeRetainedMinute(now);
  const days = range.days.map(day => [Math.max(retained, Math.floor(day.start / MINUTE_MS)), Math.max(retained, Math.floor(day.end / MINUTE_MS))]);
  const daysJson = JSON.stringify(days);
  const dayCte = "WITH d(i, s, e) AS (SELECT CAST(key AS INTEGER), json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?))";
  const totals = new Array<number>(range.days.length).fill(0);
  if (scope.kind === "console") {
    for (const row of database.prepare(`${dayCte}
      SELECT d.i AS day, SUM(${slotCountSql("m.mask")}) AS slots FROM d CROSS JOIN console_time_minutes m
      WHERE m.minute >= d.s AND m.minute < d.e GROUP BY d.i`).iterate(daysJson) as Iterable<{ day: number; slots: number }>) {
      totals[row.day] = row.slots * (CONSOLE_TIME_SLOT_MS / 1_000);
    }
  }
  const metadata = new Map<string, ThreadMeta>();
  const first = days[0]![0]!;
  const last = days.at(-1)![1]!;
  for (const row of database.prepare(`SELECT t.id, t.source_id, t.project_id, t.title, t.archived_at IS NOT NULL AS archived,
      coalesce(a.label, t.source_id) AS label, p.name AS project_name
    FROM threads t LEFT JOIN agents a ON a.source_id = t.source_id LEFT JOIN projects p ON p.id = t.project_id
    WHERE t.id IN (SELECT DISTINCT thread_id FROM console_time_threads WHERE minute >= ? AND minute < ?)`).iterate(first, last) as Iterable<{
      id: string; source_id: string; project_id: string | null; title: string; archived: number; label: string; project_name: string | null;
    }>) {
    metadata.set(row.id, { sourceId: row.source_id, projectId: row.project_id, title: row.title, archived: row.archived === 1, label: row.label, projectName: row.project_name });
  }
  const conversationByDay = new Array<number>(range.days.length).fill(0);
  const byThread = new Map<string, number>();
  for (const row of database.prepare(`${dayCte}
    SELECT d.i AS day, c.thread_id AS thread_id, SUM(${slotCountSql("c.mask")}) AS slots FROM d CROSS JOIN console_time_threads c
    WHERE c.minute >= d.s AND c.minute < d.e GROUP BY d.i, c.thread_id`).iterate(daysJson) as Iterable<{ day: number; thread_id: string; slots: number }>) {
    const meta = metadata.get(row.thread_id);
    if (meta === undefined || !inScope(scope, row.thread_id, meta)) continue;
    const seconds = row.slots * (CONSOLE_TIME_SLOT_MS / 1_000);
    conversationByDay[row.day] = (conversationByDay[row.day] ?? 0) + seconds;
    byThread.set(row.thread_id, (byThread.get(row.thread_id) ?? 0) + seconds);
  }
  const agents = new Map<string, { sourceId: string; label: string; seconds: number; unassignedSeconds: number }>();
  const projects = new Map<string, { projectId: string; sourceId: string; name: string; seconds: number }>();
  const conversations: WebConsoleTimeReport["conversations"][number][] = [];
  for (const [threadId, seconds] of byThread) {
    const meta = metadata.get(threadId)!;
    const agent = agents.get(meta.sourceId) ?? { sourceId: meta.sourceId, label: meta.label, seconds: 0, unassignedSeconds: 0 };
    agent.seconds += seconds;
    if (meta.projectId === null) agent.unassignedSeconds += seconds;
    agents.set(meta.sourceId, agent);
    if (meta.projectId !== null) {
      const project = projects.get(meta.projectId) ?? { projectId: meta.projectId, sourceId: meta.sourceId, name: meta.projectName ?? "Project", seconds: 0 };
      project.seconds += seconds;
      projects.set(meta.projectId, project);
    }
    conversations.push({ threadId, sourceId: meta.sourceId, projectId: meta.projectId, title: meta.title, archived: meta.archived, seconds });
  }
  const consoleScope = scope.kind === "console";
  const devices: { deviceId: number; name: string; seconds: number }[] = [];
  let unattributedDeviceSeconds = 0;
  if (consoleScope) {
    for (const row of database.prepare(`SELECT dm.device_id AS id, d.name AS name, SUM(${slotCountSql("dm.mask")}) AS slots
      FROM console_time_device_minutes dm LEFT JOIN console_time_devices d ON d.id = dm.device_id
      WHERE dm.minute >= ? AND dm.minute < ? GROUP BY dm.device_id`).iterate(first, last) as Iterable<{ id: number; name: string | null; slots: number }>) {
      const seconds = row.slots * (CONSOLE_TIME_SLOT_MS / 1_000);
      if (row.id === 0 || row.name === null) unattributedDeviceSeconds += seconds;
      else devices.push({ deviceId: row.id, name: row.name, seconds });
    }
  }
  const dayRows = range.days.map((day, index) => {
    const conversationSeconds = conversationByDay[index] ?? 0;
    const seconds = consoleScope ? Math.max(totals[index] ?? 0, conversationSeconds) : conversationSeconds;
    return {
      date: day.date, start: new Date(day.start).toISOString(), end: new Date(day.end).toISOString(), seconds, conversationSeconds,
      ...(consoleScope ? { otherSeconds: seconds - conversationSeconds } : {}),
    };
  });
  const seconds = dayRows.reduce((sum, day) => sum + day.seconds, 0);
  const conversationSeconds = dayRows.reduce((sum, day) => sum + day.conversationSeconds, 0);
  const rankedAgents = ranked([...agents.values()], row => row.sourceId, CONSOLE_TIME_LIST_LIMITS.agents);
  const rankedProjects = ranked([...projects.values()], row => row.projectId, CONSOLE_TIME_LIST_LIMITS.projects);
  const rankedConversations = ranked(conversations, row => row.threadId, CONSOLE_TIME_LIST_LIMITS.conversations);
  const rankedDevices = ranked(devices, row => String(row.deviceId).padStart(12, "0"), CONSOLE_TIME_LIST_LIMITS.devices);
  const retainedFrom = new Date(retained * MINUTE_MS);
  return {
    schema: CONSOLE_TIME_REPORT_SCHEMA,
    computedAt: now.toISOString(),
    timeZone: range.timeZone,
    startDate: range.startDate,
    endDate: range.endDate,
    from: new Date(range.days[0]!.start).toISOString(),
    to: new Date(range.days.at(-1)!.end).toISOString(),
    estimate: { idleCapSeconds: 120, slotSeconds: 5, attention: "visible-focused-input" },
    tracking,
    retainedFrom: retainedFrom.toISOString(),
    partialRange: range.days[0]!.start < retainedFrom.getTime(),
    scope,
    totals: { seconds, conversationSeconds, ...(consoleScope ? { otherSeconds: seconds - conversationSeconds } : {}) },
    days: dayRows,
    agents: rankedAgents.rows,
    projects: rankedProjects.rows,
    conversations: rankedConversations.rows,
    devices: rankedDevices.rows,
    unattributedDeviceSeconds,
    omitted: { agents: rankedAgents.omitted, projects: rankedProjects.omitted, conversations: rankedConversations.omitted, devices: rankedDevices.omitted },
  };
}
