import { parseReplyReference } from "@mono-agent/contracts/reply-references";

/**
 * Plain-text helpers for inline images in reply text, `![Title](destination)`.
 *
 * Shared by the service and the browser (imported relatively, as
 * `message-cost.ts` is), so a search snippet, a thread preview, a job card and
 * Copy all read a reference the same way. Pure and dependency-light: these are
 * string rules, not a Markdown parse, and they never resolve anything.
 *
 * Alt text may hold one level of nested brackets and single line breaks; a
 * destination may hold one level of balanced parentheses.
 */
const ALT_CHAR = String.raw`(?:[^\[\]\\\n]|\\.|\n(?!\n))`;
const ALT = String.raw`(?:${ALT_CHAR}|\[${ALT_CHAR}*\])*`;
const DESTINATION = String.raw`(?:[^()\n]|\([^()\n]*\))*`;
const inlineImages = () => new RegExp(String.raw`!\[(${ALT})\]\((${DESTINATION})\)`, "gu");

// What may still be arriving at the very end of a streamed text: an opening
// `![`, a title (possibly inside a nested bracket), then optionally `]` or `](`
// and part of a destination.
const PARTIAL_ALT_CHAR = String.raw`(?:[^\[\]\\\n]|\\.?|\n(?!\n))`;
const PARTIAL_ALT = String.raw`(?:${PARTIAL_ALT_CHAR}|\[${PARTIAL_ALT_CHAR}*\]?)*`;
const PARTIAL_DESTINATION = String.raw`(?:[^()\n]|\([^()\n]*\)?)*`;
const UNFINISHED = new RegExp(String.raw`!\[(${PARTIAL_ALT})(?:(\]\(${PARTIAL_DESTINATION})|\])?$`, "u");

/** The unfinished inline image at the end of `text`, if any. */
function unfinishedTail(text: string): RegExpExecArray | undefined {
  const start = text.lastIndexOf("![");
  if (start < 0) return undefined;
  const match = UNFINISHED.exec(text.slice(start));
  if (match === null || match.index !== 0) return undefined;
  // A complete image that happens to be last is not unfinished.
  const complete = inlineImages().exec(text.slice(start));
  if (complete !== null && complete.index === 0) return undefined;
  match.index = start;
  return match;
}

/**
 * Every inline image as its title, including an unfinished one at the end.
 * For text a person reads where Markdown is not rendered: previews, search,
 * job cards and Copy.
 */
export function replyLabels(text: string): string {
  const labelled = text.replace(inlineImages(), (_whole, alt: string) => alt);
  const tail = unfinishedTail(labelled);
  return tail === undefined ? labelled : `${labelled.slice(0, tail.index)}${tail[1] ?? ""}`;
}

/**
 * Every inline image with its destination emptied, `![Title]()`, so a path the
 * agent wrote and the reference the host put in its place compare equal.
 * `unfinished` also cuts a destination that is still arriving at the end.
 *
 * For comparison only: offsets in the result mean nothing in the source.
 */
export function neutralReferences(text: string, options: { readonly unfinished?: boolean } = {}): string {
  const neutral = text.replace(inlineImages(), (_whole, alt: string) => `![${alt}]()`);
  if (options.unfinished !== true) return neutral;
  const tail = unfinishedTail(neutral);
  if (tail?.[2] === undefined) return neutral;
  return `${neutral.slice(0, tail.index)}![${tail[1] ?? ""}](`;
}

/** The part ids this text references in place, in order of first appearance. */
export function replyPartIds(text: string): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const match of text.matchAll(inlineImages())) {
    const reference = parseReplyReference((match[2] ?? "").trim());
    if (reference?.kind === "part") ids.add(reference.partId);
  }
  return ids;
}

/** Streamed text without an inline image that is still arriving at its end. */
export function hideUnfinishedReference(text: string): string {
  const tail = unfinishedTail(text);
  return tail === undefined ? text : text.slice(0, tail.index);
}
