/**
 * Which agent-published files the console renders as pictures.
 *
 * Shared because two places must agree: the part itself, which drops its file
 * card for an image, and the grouping predicate, which coalesces adjacent images
 * into one row. Two copies of this rule would drift, and the failure would be
 * silent — an image laid out as a row member while still rendering as a card.
 *
 * SVG is a picture too, but only ever through `<img>` from a Blob the console
 * typed itself: the server keeps serving it as an octet-stream download, and an
 * SVG inside `<img>` runs no script and loads nothing.
 */
const REPLY_IMAGE_MEDIA_TYPES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/svg+xml",
]);

export const isReplyImage = (mediaType: unknown): boolean =>
  typeof mediaType === "string" && REPLY_IMAGE_MEDIA_TYPES.has(mediaType.toLowerCase());

/** The one picture type whose bytes the console must fetch and type itself. */
export const isReplySvg = (mediaType: unknown): boolean =>
  typeof mediaType === "string" && mediaType.toLowerCase() === "image/svg+xml";

/**
 * An agent-published HTML file, which the console shows as a live page in a
 * sandboxed frame where the agent placed it. A file nobody referenced stays a
 * download card below the answer.
 */
export const isReplyVisual = (mediaType: unknown): boolean =>
  typeof mediaType === "string" && mediaType.split(";", 1)[0]!.trim().toLowerCase() === "text/html";

/** A PDF, which the console shows as its first page and opens in its own reader. */
export const isReplyPdf = (mediaType: unknown): boolean =>
  typeof mediaType === "string" && mediaType.split(";", 1)[0]!.trim().toLowerCase() === "application/pdf";

/** Audio, which the console plays where it stands. */
export const isReplyAudio = (mediaType: unknown): boolean =>
  typeof mediaType === "string" && mediaType.toLowerCase().startsWith("audio/");
