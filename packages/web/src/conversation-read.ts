import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { WebConsoleError } from "./errors.js";
import { sqliteTextQuery } from "./sqlite-text.js";

const TEXT_BYTES = 8192;
const SOURCE_BYTES = 2 * 1024 * 1024;
const PAGE_MAX = 8;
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
type Cursor = { readonly kind: Direction; readonly id: string; readonly limit: number }
  | { readonly kind: "text"; readonly id: string; readonly offset: number; readonly digest: string };
interface Key {
  readonly id: string;
  readonly role: "user" | "assistant";
  readonly orderedAt: string;
  readonly createdAt: string;
  readonly rank: number;
  readonly rowId: number;
  readonly origin: "owner" | "wake";
}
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
  const { v, kind, id: message, binding, limit, offset, digest } = parsed as Record<string, unknown>;
  if (v !== 1 || !isId(message)) throw invalidCursor();
  let result: Cursor;
  if ((kind === "older" || kind === "newer") && validLimit(limit)) result = { kind, id: message, limit };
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
const partsFit = (alias: string) => `length(CAST(${alias}.parts_json AS BLOB)) <= ${SOURCE_BYTES} AND json_valid(${alias}.parts_json)`;
const safeParts = (alias: string) => `CASE WHEN ${partsFit(alias)} THEN ${alias}.parts_json ELSE '[]' END`;
const partObject = "CASE WHEN part.type = 'object' THEN part.value ELSE '{}' END";
const partType = `json_extract(${partObject}, '$.type')`;
const prosePart = `${partType} = 'text' AND json_type(${partObject}, '$.text') = 'text'
  AND COALESCE(json_extract(${partObject}, '$.interruptedQuestion'), 0) <> 1`;
const wakePart = `${partType} IN ('process-job-wake', 'scheduled-wake')`;
const wakeParts = (alias: string) => `EXISTS (SELECT 1 FROM json_each(${safeParts(alias)}) part WHERE ${wakePart})`;
// The message row for a steer is marked complete even while its own admission
// is pending, or after cancellation. Only a consumed steer is conversation prose.
const ownerParts = (alias: string) => `NOT EXISTS (SELECT 1 FROM json_each(${safeParts(alias)}) part
  WHERE ${wakePart} OR (${partType} = 'telemetry' AND json_extract(${partObject}, '$.event') = 'live_input'
    AND COALESCE(json_extract(${partObject}, '$.data.status'), '') <> 'applied'))`;

/** Only transcript keys enter the sorter, never raw parts or shaped UI messages. */
function keys(db: DatabaseSync, target: ReadTarget, options:
  { readonly id: string } | { readonly direction: Direction; readonly boundary?: Key; readonly inclusive?: boolean; readonly limit: number }): Key[] {
  const lookup = "id" in options;
  const after = !lookup && options.direction === "newer";
  const order = after ? "ASC" : "DESC";
  const tuple = `(orderedAt, rank, createdAt, rowId)`;
  const where = lookup ? "AND m.id = ?" : "";
  const boundary = !lookup && options.boundary !== undefined
    ? `AND ${tuple} ${after ? ">" : "<"}${options.inclusive === true ? "=" : ""} (?, ?, ?, ?)` : "";
  const values = lookup ? [options.id] : options.boundary === undefined ? [] : coordinate(options.boundary);
  return db.prepare(`WITH candidates AS (
    SELECT m.id, m.role, turn.started_at AS orderedAt, m.created_at AS createdAt,
      CASE WHEN m.role = 'user' THEN 0 ELSE 2 END AS rank, m.rowid AS rowId,
      CASE WHEN m.role = 'user' AND ${ownerParts("m")} THEN 'owner'
           WHEN m.role = 'assistant' AND turn.assistant_message_id = m.id THEN
             CASE WHEN ${wakeParts("m")} THEN 'wake'
                  WHEN EXISTS (SELECT 1 FROM messages owner
                       WHERE owner.turn_id = turn.id AND owner.thread_id = target.id
                         AND owner.role = 'user' AND owner.status = 'complete' AND owner.cron_suppressed = 0
                         AND ${ownerParts("owner")}) THEN 'owner' END
      END AS origin
    FROM threads target
    JOIN messages m ON m.thread_id = target.id
    JOIN turns turn ON turn.id = m.turn_id AND turn.thread_id = target.id
    WHERE target.id = ? AND target.source_id = ? AND target.trigger_kind IS NULL ${where}
      AND turn.status = 'complete' AND turn.finished_at IS NOT NULL
      AND m.status = 'complete' AND m.cron_suppressed = 0 AND m.role IN ('user', 'assistant') AND ${partsFit("m")}
  ) SELECT * FROM candidates WHERE origin IS NOT NULL ${boundary}
    ORDER BY orderedAt ${order}, rank ${order}, createdAt ${order}, rowId ${order} LIMIT ?`)
    .all(target.conversationId, target.sourceId, ...values, lookup ? 1 : options.limit) as unknown as Key[];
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

export function readableConversationAnchor(db: DatabaseSync, target: ReadTarget, messageId: string): boolean {
  return isId(messageId) && isId(target.conversationId) && keys(db, target, { id: messageId }).length === 1;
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
  const boundary = anchorId === undefined ? undefined : keys(db, target, { id: anchorId })[0];
  if (anchorId !== undefined && boundary === undefined) throw cursor === undefined ? invalid("conversation_anchor_unavailable", 404) : invalidCursor();

  const render = (row: Key, value: Prose, bytes: Buffer, offset: number, digest = hash(bytes)) => {
    const { text, end } = chunkFrom(bytes, offset);
    return { id: row.id, role: row.role, origin: row.origin, createdAt: row.createdAt, text, offset,
      ...(value.omittedParts === 0 ? {} : { omittedParts: value.omittedParts }),
      ...(end < bytes.length ? { textCursor: encodeCursor(scope, id, { kind: "text", id: row.id, offset: end, digest }) } : {}) };
  };
  const result = (messages: ReturnType<typeof render>[], paging: Record<string, string> = {}) => {
    const page = { conversationId: id, messages, ...paging, untrusted: true };
    // Even sixfold JSON escaping of 8192 raw bytes fits with bounded metadata.
    if (Buffer.byteLength(JSON.stringify({ result: page })) > 56 * 1024) throw invalid("conversation_read_failed", 500);
    return page;
  };
  if (cursor?.kind === "text") {
    if (boundary === undefined) throw invalidCursor();
    const value = prose(db, target, boundary), bytes = Buffer.from(value.text), digest = hash(bytes);
    if (digest !== cursor.digest || cursor.offset >= bytes.length || (bytes[cursor.offset]! & 0xc0) === 0x80) throw invalidCursor();
    return result([render(boundary, value, bytes, cursor.offset, digest)]);
  }
  const pageSize = cursor?.limit ?? limit ?? 4;
  const direction = cursor?.kind === "newer" ? "newer" : "older";
  const candidates = keys(db, target, { direction, ...(boundary === undefined ? {} : { boundary }),
    inclusive: cursor === undefined && boundary !== undefined, limit: pageSize + 1 });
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
  if (first === undefined || last === undefined) return result([]);
  const more = candidates.length > messages.length;
  const oldest = direction === "older" ? last : first;
  const newest = direction === "older" ? first : last;
  const moreOlder = direction === "older" ? more : keys(db, target, { direction: "older", boundary: oldest, limit: 1 }).length > 0;
  const moreNewer = direction === "newer" ? more : boundary !== undefined && keys(db, target, { direction: "newer", boundary: newest, limit: 1 }).length > 0;
  return result(direction === "older" ? messages.reverse() : messages, {
    ...(moreOlder ? { olderCursor: encodeCursor(scope, id, { kind: "older", id: oldest.id, limit: pageSize }) } : {}),
    ...(moreNewer ? { newerCursor: encodeCursor(scope, id, { kind: "newer", id: newest.id, limit: pageSize }) } : {}),
  });
}
