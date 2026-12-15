import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { WebConsoleError } from "./errors.js";
import { sqliteTextQuery } from "./sqlite-text.js";

const TEXT_BYTES = 8192;
const SOURCE_BYTES = 2 * 1024 * 1024;
const PAGE_MAX = 8;
/** Shared by the main scan and opposite-direction probe, excluding cheap key lookahead. */
const INSPECTION_MAX = 128;
const CURSOR_MAX = 2048;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const HEX_DIGEST = /^[a-f0-9]{64}$/u;

const invalid = (code: string, status = 400) => new WebConsoleError(code, code, status);
const invalidCursor = () => invalid("invalid_conversation_cursor");
const notFound = () => invalid("thread_not_found", 404);
const isId = (value: unknown): value is string => typeof value === "string" && UUID.test(value);
const validLimit = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= PAGE_MAX;
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

interface ReadScope { readonly sourceId: string; readonly threadId: string; readonly turnId: string }
interface ReadTarget { readonly sourceId: string; readonly conversationId: string }
type Direction = "older" | "newer";
type Cursor = { readonly kind: Direction; readonly id: string; readonly limit: number; readonly checkpoint?: true }
  | { readonly kind: "text"; readonly id: string; readonly offset: number; readonly digest: string };
interface Key {
  readonly id: string;
  readonly role: "user" | "assistant";
  readonly orderedAt: string;
  readonly createdAt: string;
  readonly rank: number;
  readonly rowId: number;
}
type EligibleKey = Key & { readonly origin: "owner" | "wake" };
interface Prose { readonly text: string; readonly omittedParts: number }

const coordinate = (row: Key) => [row.orderedAt, row.rank, row.createdAt, row.rowId] as const;
const scopeDigest = (scope: ReadScope, id: string, data: Cursor) => hash(JSON.stringify([
  "console-read-v1", scope.sourceId, scope.threadId, scope.turnId, id, data,
]));
function encodeCursor(scope: ReadScope, id: string, data: Cursor): string {
  return Buffer.from(JSON.stringify({ v: 1, ...data, binding: scopeDigest(scope, id, data) })).toString("base64url");
}
function decodeCursor(scope: ReadScope, id: string, raw: unknown): Cursor {
  if (typeof raw !== "string" || raw.length > CURSOR_MAX || !/^[a-zA-Z0-9_-]+$/u.test(raw)) throw invalidCursor();
  let parsed: unknown;
  try { parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")); } catch { throw invalidCursor(); }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw invalidCursor();
  const { v, kind, id: message, binding, limit, offset, digest, checkpoint } = parsed as Record<string, unknown>;
  if (v !== 1 || !isId(message)) throw invalidCursor();
  let result: Cursor;
  if ((kind === "older" || kind === "newer") && validLimit(limit) && (checkpoint === undefined || checkpoint === true)) {
    result = { kind, id: message, limit, ...(checkpoint === true ? { checkpoint } : {}) };
  }
  else if (kind === "text" && typeof offset === "number" && Number.isSafeInteger(offset) && offset > 0 && offset <= SOURCE_BYTES
    && typeof digest === "string" && HEX_DIGEST.test(digest)) result = { kind, id: message, offset, digest };
  else throw invalidCursor();
  // Canonical encoding also rejects extra fields and noncanonical base64. This is
  // misuse detection, not an authorization token; all reads reauthorize the target.
  if (binding !== scopeDigest(scope, id, result) || raw !== encodeCursor(scope, id, result)) throw invalidCursor();
  return result;
}

// Keep this independent of owner-tool authorization: payload adornments do not
// disqualify an actual user turn as historical evidence. Assistant-only rows
// require explicit wake provenance, not merely an assistant role/turn id.
// SQLite can determine a column's octet length from record metadata without
// loading overflow pages for an oversized payload.
const partsSize = (alias: string) => `octet_length(${alias}.parts_json)`;
// CASE selects its branches lazily; JSON is not validated for oversized rows.
const safeParts = (alias: string) => `CASE WHEN ${partsSize(alias)} > ${SOURCE_BYTES} THEN '[]'
  WHEN json_valid(${alias}.parts_json) THEN ${alias}.parts_json ELSE '[]' END`;
const partObject = "CASE WHEN part.type = 'object' THEN part.value ELSE '{}' END";
const partType = `json_extract(${partObject}, '$.type')`;
const prosePart = `${partType} = 'text' AND json_type(${partObject}, '$.text') = 'text'
  AND COALESCE(json_extract(${partObject}, '$.interruptedQuestion'), 0) <> 1`;
const wakePart = `${partType} IN ('process-job-wake', 'scheduled-wake', 'branch-start')`;
const wakeParts = (parts: string) => `EXISTS (SELECT 1 FROM json_each(${parts}) part WHERE ${wakePart})`;
// The message row for a steer is marked complete even while its own admission
// is pending, or after cancellation. Only a consumed steer is conversation prose.
const ownerParts = (parts: string) => `NOT EXISTS (SELECT 1 FROM json_each(${parts}) part
  WHERE ${wakePart} OR (${partType} = 'telemetry' AND json_extract(${partObject}, '$.event') = 'live_input'
    AND COALESCE(json_extract(${partObject}, '$.data.status'), '') <> 'applied'))`;

const roleRank = "CASE WHEN m.role = 'user' THEN 0 ELSE 2 END";
const keyColumns = (start: string) => `m.id, m.role, ${start} AS orderedAt,
    m.created_at AS createdAt, ${roleRank} AS rank, m.rowid AS rowId`;
const keyScope = `target.id = ? AND target.source_id = ? AND target.trigger_kind IS NULL
    AND turn.status = 'complete' AND turn.finished_at IS NOT NULL
    AND m.status = 'complete' AND m.cron_suppressed = 0 AND m.role IN ('user', 'assistant')`;
const fallbackStart = "COALESCE(turn.started_at, m.created_at)";

function findKey(db: DatabaseSync, target: ReadTarget, id: string): Key | undefined {
  // An exact message/anchor lookup starts from the message primary key.
  return db.prepare(`SELECT ${keyColumns(fallbackStart)} FROM messages m
    JOIN threads target ON target.id = m.thread_id
    JOIN turns turn ON turn.id = m.turn_id AND turn.thread_id = target.id
    WHERE ${keyScope} AND m.id = ?`).get(target.conversationId, target.sourceId, id) as Key | undefined;
}

/** No parts_json access or provenance parsing in the thread sort or key probes. */
function keyBatch(db: DatabaseSync, target: ReadTarget, hasMissingStart: boolean,
  direction: Direction, boundary: Key | undefined, inclusive: boolean, limit: number): Key[] {
  const after = direction === "newer";
  const order = after ? "ASC" : "DESC";
  const comparison = after ? ">" : "<";
  // The actual schema has NOT NULL started_at. Where no historical start is
  // missing, the first ordering term and its bound can walk the turn index;
  // only sort the rest within a start-time tie. COALESCE would disable that
  // order and force SQLite to visit all the target's message rows on each page.
  const start = hasMissingStart ? fallbackStart : "turn.started_at";
  const startBound = hasMissingStart || boundary === undefined ? "" : `AND turn.started_at ${comparison}= ?`;
  const tupleBound = boundary === undefined ? "" : `AND (${start}, ${roleRank}, m.created_at, m.rowid) ${comparison}${inclusive ? "=" : ""} (?, ?, ?, ?)`;
  return db.prepare(`SELECT ${keyColumns(start)} FROM threads target
    CROSS JOIN turns turn INDEXED BY turns_by_thread_started ON turn.thread_id = target.id
    CROSS JOIN messages m INDEXED BY messages_by_turn ON m.turn_id = turn.id AND m.thread_id = target.id
    WHERE ${keyScope} ${startBound} ${tupleBound}
    ORDER BY orderedAt ${order}, rank ${order}, m.created_at ${order}, m.rowid ${order} LIMIT ?`)
    .all(target.conversationId, target.sourceId, ...(startBound === "" ? [] : [boundary!.orderedAt]),
      ...(boundary === undefined ? [] : coordinate(boundary)), limit) as unknown as Key[];
}

function classifier(db: DatabaseSync): (key: Key) => EligibleKey | undefined {
  const statement = db.prepare(`SELECT CASE
    WHEN ${partsSize("m")} > ${SOURCE_BYTES} THEN NULL
    WHEN NOT json_valid(m.parts_json) THEN NULL
    WHEN m.role = 'user' AND ${ownerParts("m.parts_json")} THEN 'owner'
    WHEN m.role = 'assistant' AND turn.assistant_message_id = m.id THEN
      CASE WHEN ${wakeParts("m.parts_json")} THEN 'wake'
           WHEN EXISTS (SELECT 1 FROM messages owner
             WHERE owner.turn_id = turn.id AND owner.thread_id = m.thread_id
               AND owner.role = 'user' AND owner.status = 'complete' AND owner.cron_suppressed = 0
               AND ${ownerParts(safeParts("owner"))}) THEN 'owner' END
    END AS origin
    FROM messages m JOIN turns turn ON turn.id = m.turn_id WHERE m.rowid = ?`);
  const seen = new Map<number, EligibleKey | undefined>();
  return (key) => {
    if (seen.has(key.rowId)) return seen.get(key.rowId);
    // This rowid was scoped before reaching the classifier, in the same store read.
    const origin = statement.get(key.rowId)?.origin;
    const row: EligibleKey | undefined = origin === "owner" || origin === "wake" ? { ...key, origin } : undefined;
    seen.set(key.rowId, row);
    return row;
  };
}

/** Scan sorted keys in small batches; a cheap extra key tells us when the range is exhausted. */
function scanKeys(db: DatabaseSync, target: ReadTarget, classify: ReturnType<typeof classifier>, budget: { left: number },
  hasMissingStart: boolean, direction: Direction, boundary: Key | undefined, inclusive: boolean, count: number): { rows: EligibleKey[]; checkpoint?: Key } {
  const rows: EligibleKey[] = [];
  let last = boundary;
  for (;;) {
    const width = Math.min(4 * count, budget.left);
    const batch = keyBatch(db, target, hasMissingStart, direction, last, inclusive, width + 1);
    for (const candidate of batch.slice(0, width)) {
      last = candidate;
      budget.left--;
      const key = classify(candidate);
      if (key !== undefined) rows.push(key);
      if (rows.length === count) return { rows };
    }
    if (batch.length <= width) return { rows };
    // Continue after the last inspected key, even if it wasn't eligible. A
    // probe can arrive with no budget left; its known boundary still resumes.
    if (budget.left === 0) return { rows, checkpoint: last! };
    inclusive = false;
  }
}

function prose(db: DatabaseSync, target: ReadTarget, key: Key): Prose {
  // Read only positive string text parts, plus a count of the omitted parts
  // and separately stored attachments. Cast projected prose to BLOB for NUL safety.
  const row = sqliteTextQuery(db, `SELECT
    CAST(COALESCE(group_concat(CASE WHEN admitted THEN text END, char(10) || char(10) ORDER BY index_in_message), '') AS BLOB) AS text,
    COALESCE(SUM(CASE WHEN admitted THEN 0 ELSE 1 END), 0)
      + (SELECT COUNT(*) FROM attachments WHERE message_id = ? AND thread_id = ?) AS omittedParts
    FROM (SELECT part.key AS index_in_message, ${prosePart} AS admitted,
      CASE WHEN ${prosePart} THEN json_extract(${partObject}, '$.text') END AS text
      FROM messages m, json_each(${safeParts("m")}) part WHERE m.rowid = ?)`)
    .get(key.id, target.conversationId, key.rowId) as Prose | undefined;
  if (row === undefined) throw invalid("conversation_read_failed", 500);
  return row;
}

/** Same settled-prose and provenance rules as ReadConversation, without
 * exposing its cursors or accepting a model-selected conversation. */
export function branchPreviews(db: DatabaseSync, target: ReadTarget) {
  const classify = classifier(db);
  const budget = { left: 16 };
  const previews: Array<{ role: Key["role"]; origin: EligibleKey["origin"]; text: string; truncated: boolean }> = [];
  let boundary: Key | undefined;
  while (previews.length < 2 && budget.left > 0) {
    const scan = scanKeys(db, target, classify, budget, false, "older", boundary, false, 2 - previews.length);
    if (!scan.rows.length) break;
    for (const row of scan.rows) {
      boundary = row;
      const { text } = prose(db, target, row);
      if (!text.trim()) continue;
      const excerpt = Array.from(text.slice(0, 1200)).slice(0, 600).join("");
      previews.push({ role: row.role, origin: row.origin, text: excerpt, truncated: excerpt.length < text.length });
    }
  }
  return previews.reverse();
}

export function readableConversationAnchor(db: DatabaseSync, target: ReadTarget, messageId: string): boolean {
  if (!isId(messageId) || !isId(target.conversationId)) return false;
  const key = findKey(db, target, messageId);
  return key !== undefined && classifier(db)(key) !== undefined;
}

function chunkFrom(bytes: Buffer, offset: number) {
  let end = Math.min(bytes.length, offset + TEXT_BYTES);
  while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
  return { text: bytes.toString("utf8", offset, end), end };
}

export function readConversation(db: DatabaseSync, scope: ReadScope, args: Record<string, unknown>): Record<string, unknown> {
  const id = args.conversationId;
  if (!isId(id) || id === scope.threadId) throw notFound();
  const target = { conversationId: id, sourceId: scope.sourceId };
  // Do not follow retired thread redirects (including cross-source redirects).
  if (db.prepare("SELECT 1 FROM threads WHERE id = ? AND source_id = ? AND trigger_kind IS NULL").get(id, scope.sourceId) === undefined) throw notFound();
  const { anchorMessageId, limit, cursor: raw } = args;
  if (raw !== undefined && (anchorMessageId !== undefined || limit !== undefined)) throw invalidCursor();
  if (limit !== undefined && !validLimit(limit)) throw invalid("invalid_console_tool");
  const cursor = raw === undefined ? undefined : decodeCursor(scope, id, raw);
  const anchorId = cursor?.id ?? anchorMessageId;
  if (anchorId !== undefined && !isId(anchorId)) throw invalid("conversation_anchor_unavailable", 404);
  const classify = classifier(db);
  const key = anchorId === undefined ? undefined : findKey(db, target, anchorId);
  const checkpoint = cursor?.kind !== "text" && cursor?.checkpoint === true;
  const eligible = key === undefined || checkpoint ? undefined : classify(key);
  const boundary = checkpoint ? key : eligible;
  if (anchorId !== undefined && boundary === undefined) throw cursor === undefined ? invalid("conversation_anchor_unavailable", 404) : invalidCursor();

  const render = (row: EligibleKey, value: Prose, bytes: Buffer, offset: number, digest = hash(bytes)) => {
    const { text, end } = chunkFrom(bytes, offset);
    return { id: row.id, role: row.role, origin: row.origin, createdAt: row.createdAt, text, offset,
      ...(value.omittedParts === 0 ? {} : { omittedParts: value.omittedParts }),
      ...(end < bytes.length ? { textCursor: encodeCursor(scope, id, { kind: "text", id: row.id, offset: end, digest }) } : {}) };
  };
  const result = (messages: ReturnType<typeof render>[], paging: { olderCursor?: string; newerCursor?: string; scanLimited?: true } = {}) => {
    const page = { conversationId: id, messages, ...paging, untrusted: true };
    // Even sixfold JSON escaping of 8192 raw bytes fits with bounded metadata.
    if (Buffer.byteLength(JSON.stringify({ result: page })) > 56 * 1024) throw invalid("conversation_read_failed", 500);
    return page;
  };
  if (cursor?.kind === "text") {
    if (eligible === undefined) throw invalidCursor();
    const value = prose(db, target, eligible), bytes = Buffer.from(value.text), digest = hash(bytes);
    if (digest !== cursor.digest || cursor.offset >= bytes.length || (bytes[cursor.offset]! & 0xc0) === 0x80) throw invalidCursor();
    return result([render(eligible, value, bytes, cursor.offset, digest)]);
  }
  const pageSize = cursor?.limit ?? limit ?? 4;
  const direction = cursor?.kind === "newer" ? "newer" : "older";
  const hasMissingStart = db.prepare("SELECT 1 FROM turns WHERE thread_id = ? AND started_at IS NULL LIMIT 1").get(id) !== undefined;
  const budget = { left: INSPECTION_MAX - (eligible === undefined ? 0 : 1) };
  const scan = scanKeys(db, target, classify, budget, hasMissingStart, direction, boundary, cursor === undefined && boundary !== undefined, pageSize + 1);
  const candidates = scan.rows;
  const messages: ReturnType<typeof render>[] = [];
  let remaining = TEXT_BYTES;
  for (const row of candidates.slice(0, pageSize)) {
    const value = prose(db, target, row), bytes = Buffer.from(value.text);
    const message = render(row, value, bytes, 0);
    const returnedBytes = Buffer.byteLength(message.text);
    if (remaining < returnedBytes) break;
    messages.push(message);
    remaining -= returnedBytes;
  }
  const first = candidates[0], last = candidates[messages.length - 1];
  const pageCursor = (kind: Direction, position: Key, scanned = false) => encodeCursor(scope, id, {
    kind, id: position.id, limit: pageSize, ...(scanned ? { checkpoint: true } : {}),
  });
  // Don't skip eligible messages held back by the message limit or byte budget.
  const onward = last !== undefined && candidates.length > messages.length
    ? pageCursor(direction, last)
    : scan.checkpoint === undefined ? undefined : pageCursor(direction, scan.checkpoint, true);
  const opposite = direction === "older" ? "newer" : "older";
  const probe = first === undefined || (direction === "older" && boundary === undefined) ? undefined
    : scanKeys(db, target, classify, budget, hasMissingStart, opposite, first, false, 1);
  const back = probe?.checkpoint !== undefined ? pageCursor(opposite, probe.checkpoint, true)
    : probe?.rows.length && first !== undefined ? pageCursor(opposite, first) : undefined;
  const olderCursor = direction === "older" ? onward : back;
  const newerCursor = direction === "newer" ? onward : back;
  return result(direction === "older" ? messages.reverse() : messages, {
    ...(olderCursor === undefined ? {} : { olderCursor }),
    ...(newerCursor === undefined ? {} : { newerCursor }),
    ...(scan.checkpoint === undefined && probe?.checkpoint === undefined ? {} : { scanLimited: true }),
  });
}
