import { REPLY_REFERENCE_SCHEME } from "@mono-agent/contracts/reply-references";

/**
 * Plain-text helpers for inline images in reply text, `![Title](destination)`.
 *
 * Shared by the service and the browser (imported relatively, as
 * `message-cost.ts` is), so a search snippet, a thread preview, a job card and
 * the settled transcript all read a reference the same way. These are string
 * rules, not a Markdown parse, and they never resolve anything.
 *
 * Accepted syntax: the title may hold `\`-escapes, single line breaks and one
 * level of nested brackets; the destination may hold one level of balanced
 * parentheses. Neither holds a blank line. One left-to-right scanner reads it
 * for every helper, in time linear in the text: these run on the server and on
 * every streamed frame.
 */

/**
 * Which inline-image destinations are references. A `reply-part:` destination
 * names a part of its message. A local-looking path -- no scheme, not `//`,
 * `#` or under `/api/` -- is a file the agent wrote, which the host may
 * publish and rewrite. Anything else is an ordinary image.
 */
export function referenceKind(destination: string): "reply" | "local" | undefined {
  const url = destination.trim();
  if (url.startsWith(REPLY_REFERENCE_SCHEME)) return "reply";
  if (url.length === 0 || /^[a-z][a-z\d+.-]*:/iu.test(url)) return undefined;
  if (url.startsWith("//") || url.startsWith("#") || url.startsWith("/api/")) return undefined;
  return "local";
}

/** One complete image: `![` at `start`, title in `[titleStart, titleEnd)`, destination in `[destinationStart, end - 1)`. */
interface ScannedImage {
  readonly start: number;
  readonly titleStart: number;
  readonly titleEnd: number;
  readonly destinationStart: number;
  readonly end: number;
}

/** The image still arriving at the end of the text; `destinationStart` once `](` has arrived. */
interface ScannedTail {
  readonly start: number;
  readonly titleStart: number;
  readonly titleEnd: number;
  readonly destinationStart: number | undefined;
}

// Automaton states: title at bracket depth 0 or 1, after the closing `]`,
// destination at parenthesis depth 0 or 1.
const TITLE = 0;
const NESTED_TITLE = 1;
const CLOSED = 2;
const DESTINATION = 3;
const NESTED_DESTINATION = 4;
const STATES = 5;
// What a run reaches: no image, or the end of the text before the image closed.
const FAIL = -1;
const OPEN = -2;

const BACKSLASH = 92;
const NEWLINE = 10;
const OPEN_BRACKET = 91;
const CLOSE_BRACKET = 93;
const OPEN_PAREN = 40;
const CLOSE_PAREN = 41;

/**
 * One deterministic step: the next `[position, state]`, the end of a complete
 * image (`>= 0`), {@link FAIL}, or {@link OPEN} at the end of the text.
 */
function step(text: string, position: number, state: number): readonly [number, number] | number {
  if (position >= text.length) return OPEN;
  const code = text.charCodeAt(position);
  const next = position + 1 < text.length ? text.charCodeAt(position + 1) : -1;
  if (state === TITLE || state === NESTED_TITLE) {
    if (code === BACKSLASH) return next < 0 ? OPEN : next === NEWLINE ? FAIL : [position + 2, state];
    if (code === OPEN_BRACKET) return state === TITLE ? [position + 1, NESTED_TITLE] : FAIL;
    if (code === CLOSE_BRACKET) return [position + 1, state === TITLE ? CLOSED : TITLE];
    if (code === NEWLINE && next === NEWLINE) return FAIL;
    return [position + 1, state];
  }
  if (state === CLOSED) return code === OPEN_PAREN ? [position + 1, DESTINATION] : FAIL;
  if (code === NEWLINE) return FAIL;
  if (code === OPEN_PAREN) return state === DESTINATION ? [position + 1, NESTED_DESTINATION] : FAIL;
  if (code === CLOSE_PAREN) return state === DESTINATION ? position + 1 : [position + 1, DESTINATION];
  return [position + 1, state];
}

/**
 * Every complete image, leftmost first and never overlapping, and the image
 * still arriving at the end.
 *
 * Each start has at most one outcome, so the outcome of every (position,
 * state) pair is computed once, from the end backwards; looking one up for
 * each `![` is then constant time. Locating the title of a found image walks
 * only that image, and found images never overlap.
 */
function scan(text: string): { readonly images: readonly ScannedImage[]; readonly tail: ScannedTail | undefined } {
  const first = text.indexOf("![");
  if (first < 0) return { images: [], tail: undefined };
  const length = text.length;
  const outcomes = new Int32Array((length + 1) * STATES).fill(OPEN);
  for (let position = length - 1; position >= first + 2; position -= 1) {
    for (let state = 0; state < STATES; state += 1) {
      const result = step(text, position, state);
      outcomes[position * STATES + state] = typeof result === "number"
        ? result
        : outcomes[result[0] * STATES + result[1]]!;
    }
  }

  const images: ScannedImage[] = [];
  let last = -1;
  for (let start = first; start >= 0;) {
    const outcome = outcomes[(start + 2) * STATES + TITLE]!;
    last = start;
    if (outcome >= 0) {
      images.push(locate(text, start, outcome));
      start = text.indexOf("![", outcome);
      last = -1;
    } else {
      start = text.indexOf("![", start + 1);
    }
  }
  const tail = last >= 0 && outcomes[(last + 2) * STATES + TITLE] === OPEN ? locateTail(text, last) : undefined;
  return { images, tail };
}

function locate(text: string, start: number, end: number): ScannedImage {
  let position = start + 2;
  let state = TITLE;
  // The image is known to close, so the walk stops at its title's `]`.
  while (state !== CLOSED) {
    [position, state] = step(text, position, state) as readonly [number, number];
  }
  return { start, titleStart: start + 2, titleEnd: position - 1, destinationStart: position + 1, end };
}

function locateTail(text: string, start: number): ScannedTail {
  let position = start + 2;
  let state = TITLE;
  let titleEnd = text.length;
  let destinationStart: number | undefined;
  for (;;) {
    const result = step(text, position, state);
    if (typeof result === "number") break;
    if (state === TITLE && result[1] === CLOSED) titleEnd = position;
    if (state === CLOSED) destinationStart = result[0];
    [position, state] = result;
  }
  return { start, titleStart: start + 2, titleEnd, destinationStart };
}

/**
 * Every inline image as its title, including an unfinished one at the end.
 * For text a person reads where Markdown is not rendered: previews, search
 * and job cards.
 */
export function replyLabels(text: string): string {
  const { images, tail } = scan(text);
  let result = "";
  let from = 0;
  for (const image of images) {
    result += text.slice(from, image.start) + text.slice(image.titleStart, image.titleEnd);
    from = image.end;
  }
  if (tail === undefined) return result + text.slice(from);
  return result + text.slice(from, tail.start) + text.slice(tail.titleStart, tail.titleEnd);
}

/**
 * Every reference with its destination emptied, `![Title]()`, so a path the
 * agent wrote and the reference the host put in its place compare equal. Only
 * a `reply-part:` reference or a local path is emptied -- the host rewrites
 * nothing else -- so two different remote pictures stay different.
 * `unfinished` also cuts a destination that is still arriving at the end.
 *
 * For comparison only: offsets in the result mean nothing in the source.
 */
export function neutralReferences(text: string, options: { readonly unfinished?: boolean } = {}): string {
  const { images, tail } = scan(text);
  let result = "";
  let from = 0;
  for (const image of images) {
    // `<https://…>` is the same remote address as without the brackets.
    const destination = text.slice(image.destinationStart, image.end - 1).trim().replace(/^</u, "");
    if (referenceKind(destination) === undefined) continue;
    result += `${text.slice(from, image.start)}![${text.slice(image.titleStart, image.titleEnd)}]()`;
    from = image.end;
  }
  if (options.unfinished !== true || tail?.destinationStart === undefined) return result + text.slice(from);
  return `${result}${text.slice(from, tail.start)}![${text.slice(tail.titleStart, tail.titleEnd)}](`;
}

/** Streamed text without an inline image that is still arriving at its end. */
export function hideUnfinishedReference(text: string): string {
  const { tail } = scan(text);
  return tail === undefined ? text : text.slice(0, tail.start);
}
