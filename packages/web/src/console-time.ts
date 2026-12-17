import { usageHistoryBucket } from "@mono-agent/contracts/provider-usage";

import type { WebConsoleTimeActivity, WebConsoleTimeDeviceRequest, WebConsoleTimeSegment } from "./contracts.js";
import { WebConsoleError } from "./errors.js";

/**
 * Console time tracking: the pure, dependency-free half shared by the service,
 * the read-only CLI inspector and the browser. Activity is stored as UTC minute
 * rows holding a 12-bit mask of 5-second slots, so a union across tabs, devices
 * and retries is a bitwise OR and can never count the same instant twice.
 */
export const CONSOLE_TIME_REPORT_SCHEMA = "mono-agent.console-time.v1";
export const CONSOLE_TIME_SLOT_MS = 5_000;
export const CONSOLE_TIME_SLOTS_PER_MINUTE = 12;
/** Activity keeps counting for this long after the last input: reading time. */
export const CONSOLE_TIME_IDLE_CAP_MS = 120_000;
export const CONSOLE_TIME_RETENTION_DAYS = 90;
export const CONSOLE_TIME_MAX_DAYS = 90;
/** Older activity is refused on arrival. */
export const CONSOLE_TIME_ADMISSION_WINDOW_MS = 24 * 3_600_000;
/** Activity that ends further than this after the service's clock is refused, never shifted. */
export const CONSOLE_TIME_FUTURE_TOLERANCE_MS = 120_000;
export const CONSOLE_TIME_MAX_SEGMENTS = 256;
export const CONSOLE_TIME_MAX_SEGMENT_MS = 15 * 60_000;
export const CONSOLE_TIME_MAX_REQUEST_MS = 6 * 3_600_000;
export const CONSOLE_TIME_LIST_LIMITS = { agents: 50, projects: 50, conversations: 100, devices: 20 } as const;
/** Named browser profiles kept at once; time from further profiles counts as unattributed. */
export const CONSOLE_TIME_MAX_DEVICES = 64;
export const CONSOLE_TIME_DEVICE_NAME_MAX = 40;
/** A browser profile's random device key: 128 bits as lowercase hex, never derived from the device. */
const DEVICE_KEY_PATTERN = /^[0-9a-f]{32}$/u;

export function isConsoleTimeDeviceKey(value: unknown): value is string {
  return typeof value === "string" && DEVICE_KEY_PATTERN.test(value);
}

/**
 * A device name as stored: NFC, single spaces, 1–40 characters, and no
 * control, format (bidi, zero-width), private-use or unassigned characters.
 * Undefined when the name cannot be stored.
 */
export function normalizeConsoleTimeDeviceName(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 400) return undefined;
  const name = value.normalize("NFC").replace(/[\t\n\r ]+/gu, " ").trim();
  const length = [...name].length;
  if (length < 1 || length > CONSOLE_TIME_DEVICE_NAME_MAX || /[\p{C}\p{Zl}\p{Zp}]/u.test(name)) return undefined;
  return name;
}

const DAY_MS = 86_400_000;
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/u;
const ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

export function isConsoleTimeEpoch(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

/** Number of set bits in a slot mask. */
export function slotCount(mask: number): number {
  let count = 0;
  for (let bits = mask; bits !== 0; bits &= bits - 1) count += 1;
  return count;
}

/** SQL expression with the same value as {@link slotCount} for a 12-bit column. */
export function slotCountSql(column: string): string {
  return `(${Array.from({ length: CONSOLE_TIME_SLOTS_PER_MINUTE }, (_, bit) => `((${column} >> ${String(bit)}) & 1)`).join(" + ")})`;
}

/**
 * Minute masks covered by `[start, end)` milliseconds. Boundaries round to the
 * nearest slot, so adjacent segments abut exactly and a retry maps to the same bits.
 */
export function minuteMasks(start: number, end: number): Map<number, number> {
  const masks = new Map<number, number>();
  const first = Math.round(start / CONSOLE_TIME_SLOT_MS);
  const last = Math.round(end / CONSOLE_TIME_SLOT_MS);
  for (let slot = first; slot < last; slot += 1) {
    const minute = Math.floor(slot / CONSOLE_TIME_SLOTS_PER_MINUTE);
    masks.set(minute, (masks.get(minute) ?? 0) | (1 << (slot - minute * CONSOLE_TIME_SLOTS_PER_MINUTE)));
  }
  return masks;
}

/** Midnight UTC of a strict `YYYY-MM-DD` calendar date, or undefined. */
export function civilDay(date: unknown): number | undefined {
  if (typeof date !== "string") return undefined;
  const match = DATE_PATTERN.exec(date);
  if (!match) return undefined;
  const day = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return civilDate(day) === date ? day : undefined;
}

export function civilDate(day: number): string {
  return new Date(day).toISOString().slice(0, 10);
}

const dateFormatters = new Map<string, Intl.DateTimeFormat>();
/** The local calendar date of an instant in an IANA zone. */
export function localDate(at: number, timeZone: string): string {
  let formatter = dateFormatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
    if (dateFormatters.size >= 32) dateFormatters.delete(dateFormatters.keys().next().value!);
    dateFormatters.set(timeZone, formatter);
  }
  const parts = formatter.formatToParts(at);
  const part = (type: string) => parts.find(entry => entry.type === type)!.value;
  return `${part("year")}-${part("month")}-${part("day")}`;
}

/** Canonical IANA zone, or undefined when the runtime does not know it. */
export function canonicalTimeZone(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0 || value.length > 100) return undefined;
  try { return new Intl.DateTimeFormat("en", { timeZone: value }).resolvedOptions().timeZone; } catch { return undefined; }
}

/** First and next-day instants of a local date, including 23/25-hour DST days. */
export function localDayBounds(date: string, timeZone: string): { start: number; end: number } {
  const day = civilDay(date);
  if (day === undefined) throw new RangeError("Invalid date.");
  // Local time at UTC noon is within [-12h, +14h] of noon: one of these is on `date`.
  for (const at of [day + 12 * 3_600_000, day, day + DAY_MS]) {
    if (localDate(at, timeZone) === date) return usageHistoryBucket(at, { bucket: "day", timeZone });
  }
  throw new RangeError("Date is not representable in this time zone.");
}

export interface ConsoleTimeRange {
  readonly timeZone: string;
  readonly startDate: string;
  readonly endDate: string;
  readonly days: readonly { readonly date: string; readonly start: number; readonly end: number }[];
  readonly filter?: { readonly sourceId: string } | { readonly projectId: string } | { readonly threadId: string };
}

function invalidQuery(message: string): WebConsoleError {
  return new WebConsoleError("invalid_time_query", message, 400);
}

/**
 * Validate a report request: an inclusive local end date that is not in the
 * future, 1–90 days, a known IANA zone and at most one scope filter.
 */
export function parseConsoleTimeQuery(value: unknown, now: number): ConsoleTimeRange {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalidQuery("Expected a time report query.");
  const query = value as Record<string, unknown>;
  const allowed = new Set(["date", "days", "timeZone", "sourceId", "projectId", "threadId"]);
  if (Object.keys(query).some(key => !allowed.has(key))) throw invalidQuery("Unknown time report parameter.");
  const timeZone = canonicalTimeZone(query.timeZone);
  if (timeZone === undefined) throw invalidQuery("Choose a valid IANA time zone.");
  const end = civilDay(query.date);
  if (end === undefined) throw invalidQuery("Choose an end date as YYYY-MM-DD.");
  if (query.date as string > localDate(now, timeZone)) throw invalidQuery("The end date cannot be in the future.");
  const rawDays = query.days ?? 1;
  const days = typeof rawDays === "number" ? rawDays : typeof rawDays === "string" && /^\d{1,3}$/u.test(rawDays) ? Number(rawDays) : Number.NaN;
  if (!Number.isInteger(days) || days < 1 || days > CONSOLE_TIME_MAX_DAYS) throw invalidQuery(`Choose 1 to ${String(CONSOLE_TIME_MAX_DAYS)} days.`);
  const filters = (["sourceId", "projectId", "threadId"] as const).filter(key => query[key] !== undefined);
  if (filters.length > 1) throw invalidQuery("Choose at most one of agent, project or conversation.");
  let filter: ConsoleTimeRange["filter"];
  if (filters.length === 1) {
    const key = filters[0]!;
    const id = query[key];
    if (typeof id !== "string" || (key === "sourceId" ? id.length === 0 || id.length > 512 || /[\u0000-\u001f\u007f]/u.test(id) : !ID_PATTERN.test(id))) {
      throw invalidQuery("Invalid scope identifier.");
    }
    filter = { [key]: id } as NonNullable<ConsoleTimeRange["filter"]>;
  }
  const list = Array.from({ length: days }, (_, index) => {
    const date = civilDate(end - (days - 1 - index) * DAY_MS);
    try {
      return { date, ...localDayBounds(date, timeZone) };
    } catch {
      // A calendar day a zone skipped entirely (e.g. a date-line change).
      throw invalidQuery(`${date} does not exist in ${timeZone}.`);
    }
  });
  return { timeZone, startDate: list[0]!.date, endDate: list.at(-1)!.date, days: list, ...(filter === undefined ? {} : { filter }) };
}

function invalidActivity(message: string): WebConsoleError {
  return new WebConsoleError("invalid_time_activity", message, 400);
}

/** Exact-shape activity body; every bound is checked before any write. */
export function parseConsoleTimeActivity(value: unknown): WebConsoleTimeActivity {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalidActivity("Expected an activity object.");
  const body = value as Record<string, unknown>;
  if (Object.keys(body).some(key => key !== "epoch" && key !== "segments" && key !== "device") || !isConsoleTimeEpoch(body.epoch)) {
    throw invalidActivity("Send the tracking epoch, segments and optional device key only.");
  }
  if (body.device !== undefined && !isConsoleTimeDeviceKey(body.device)) throw invalidActivity("Invalid device key.");
  if (!Array.isArray(body.segments) || body.segments.length < 1 || body.segments.length > CONSOLE_TIME_MAX_SEGMENTS) {
    throw invalidActivity(`Send 1 to ${String(CONSOLE_TIME_MAX_SEGMENTS)} segments.`);
  }
  let total = 0;
  const segments = body.segments.map((raw: unknown): WebConsoleTimeSegment => {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw invalidActivity("Invalid segment.");
    const segment = raw as Record<string, unknown>;
    if (Object.keys(segment).some(key => key !== "start" && key !== "end" && key !== "threadId")) throw invalidActivity("Invalid segment.");
    const { start, end, threadId } = segment;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || (start as number) <= 0 || (end as number) <= (start as number)
      || (end as number) - (start as number) > CONSOLE_TIME_MAX_SEGMENT_MS) throw invalidActivity("Invalid segment bounds.");
    if (threadId !== undefined && (typeof threadId !== "string" || !ID_PATTERN.test(threadId))) throw invalidActivity("Invalid conversation id.");
    total += (end as number) - (start as number);
    return { start: start as number, end: end as number, ...(threadId === undefined ? {} : { threadId: threadId as string }) };
  });
  if (total > CONSOLE_TIME_MAX_REQUEST_MS) throw invalidActivity("Too much activity in one request.");
  return { epoch: body.epoch, ...(body.device === undefined ? {} : { device: body.device as string }), segments };
}

/** Exact-shape device request: look this browser profile up, registering it, or rename it. */
export function parseConsoleTimeDeviceRequest(value: unknown): WebConsoleTimeDeviceRequest {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalidActivity("Expected a device object.");
  const body = value as Record<string, unknown>;
  if (Object.keys(body).some(key => key !== "epoch" && key !== "device" && key !== "name") || !isConsoleTimeEpoch(body.epoch)
    || !isConsoleTimeDeviceKey(body.device)) {
    throw invalidActivity("Send the tracking epoch, this browser's device key and an optional name only.");
  }
  if (body.name === undefined) return { epoch: body.epoch, device: body.device };
  const name = normalizeConsoleTimeDeviceName(body.name);
  if (name === undefined) {
    throw new WebConsoleError("invalid_time_device_name", `Use 1 to ${String(CONSOLE_TIME_DEVICE_NAME_MAX)} letters, digits, spaces or punctuation.`, 400);
  }
  return { epoch: body.epoch, device: body.device, name };
}

/** `0m`, `<1m`, `12m`, `1h 05m`, `53h 20m`. */
export function formatConsoleDuration(seconds: number): string {
  if (seconds <= 0) return "0m";
  if (seconds < 60) return "<1m";
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  return hours === 0 ? `${String(minutes)}m` : `${String(hours)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

/** Plain-text label for untrusted titles: no control, bidi or zero-width characters. */
export function plainConsoleLabel(value: string, max = 120): string {
  const plain = value.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/gu, " ").replace(/\s+/gu, " ").trim();
  const chars = [...plain];
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : plain;
}
