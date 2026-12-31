/**
 * In-place reply references: `![Title](reply-part:<part id>)`, or
 * `![Title](reply-part:failed-<code>)` where a file could not be published.
 * Dependency-free, so browser code can import it.
 *
 * A reference grants nothing. A reader resolves an id only against the
 * attachments of the message that contains it.
 */
export const REPLY_REFERENCE_SCHEME = "reply-part:";

export const REPLY_REFERENCE_FAILURE_CODES = ["not_found", "private", "too_large", "limit", "failed"] as const;

export type ReplyReferenceFailureCode = (typeof REPLY_REFERENCE_FAILURE_CODES)[number];

export type ReplyReference =
  | { readonly kind: "part"; readonly partId: string }
  | { readonly kind: "failure"; readonly code: ReplyReferenceFailureCode };

const FAILURE_PREFIX = "failed-";
const PART_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u;

/** Format a Markdown image destination. Throws on an id that could not be read back. */
export function formatReplyReference(reference: ReplyReference): string {
  const value = reference.kind === "part" ? reference.partId : `${FAILURE_PREFIX}${reference.code}`;
  const destination = `${REPLY_REFERENCE_SCHEME}${value}`;
  if (parseReplyReference(destination)?.kind !== reference.kind) throw new Error("Invalid reply reference.");
  return destination;
}

/** Read a Markdown image destination. Anything outside the grammar is undefined. */
export function parseReplyReference(destination: string): ReplyReference | undefined {
  if (!destination.startsWith(REPLY_REFERENCE_SCHEME)) return undefined;
  const value = destination.slice(REPLY_REFERENCE_SCHEME.length);
  if (value.startsWith(FAILURE_PREFIX)) {
    const code = REPLY_REFERENCE_FAILURE_CODES.find((candidate) => candidate === value.slice(FAILURE_PREFIX.length));
    return code === undefined ? undefined : { kind: "failure", code };
  }
  return PART_ID.test(value) ? { kind: "part", partId: value } : undefined;
}
