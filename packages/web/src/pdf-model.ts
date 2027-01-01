import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import { parseReplyReference } from "@mono-agent/contracts/reply-references";
import type { WebMessage } from "./contracts.js";
import { WebConsoleError } from "./errors.js";

export const PDF_LIMITS = Object.freeze({ rows: 2_000, sourceBytes: 32 * 1024 * 1024,
  textBytes: 2 * 1024 * 1024, messageCharacters: 200_000, images: 20,
  imageBytes: 5 * 1024 * 1024, totalImageBytes: 20 * 1024 * 1024,
  imagePixels: 4_000_000, totalImagePixels: 16_000_000,
  outputBytes: 32 * 1024 * 1024, pages: 500, timeoutMs: 30_000,
  nodes: 100_000, depth: 32, columns: 20, tableRows: 1_000,
  // Pictures drawn in a browser (HTML pages, Mermaid diagrams, SVG, WebP, GIF).
  // Their PNGs share `totalImageBytes` with PNG/JPEG files. An export with
  // something to draw gets `drawTimeoutMs` more than `timeoutMs`.
  // A page stays `drawQuietMs` at most waiting for its height to settle.
  drawn: 20, drawnPixels: 200_000_000, drawTimeoutMs: 60_000, drawItemMs: 10_000, drawLaunchMs: 10_000, drawQuietMs: 3_000,
  // One PNG strip of a drawing, at 2 device px per CSS px.
  drawnImagePixels: 8_000_000,
  // CSS px, drawn at 2 device px each: the column a page is laid out in, the
  // tallest page the PDF takes in full (paper is not a live frame, so well
  // past the console's 4,000 px guard), the strip a page is captured in, the
  // console's tallest diagram, and the box an image is fitted into.
  drawWidth: 640, pageHeight: 16_000, stripHeight: 3_000 });

export function pdfTooLarge(): WebConsoleError {
  return new WebConsoleError("pdf_too_large", "This conversation exceeds the PDF export limits. Export a shorter conversation.", 413);
}
export interface PdfAttachment {
  readonly key: string;
  readonly messageId: string;
  readonly threadId: string;
  readonly id: string;
  readonly origin: "upload" | "reply";
  readonly name: string;
  readonly mediaType: string;
  readonly sizeBytes: number;
}
export interface PdfMessage {
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly quote?: string;
  readonly status?: string;
  readonly attachments: readonly PdfAttachment[];
}
export interface PdfConversation {
  readonly title: string;
  readonly exportedAt: string;
  readonly messages: readonly PdfMessage[];
  readonly replyInProgress: boolean;
}
export interface PdfImage { readonly key: string; readonly bytes: Uint8Array }

/** What a browser draws: an HTML page, a Mermaid diagram, or an SVG, WebP or GIF image. */
export type PdfDrawKind = "page" | "diagram" | "image";
export type PdfDrawFailure = "no-browser" | "failed" | "timeout" | "limit" | "unavailable";
/**
 * One PNG of a drawing, placed `top` CSS px from the drawing's top and
 * `height` CSS px tall. A strip may reach a little into the next one, which
 * is drawn over it, so no seam shows.
 */
export interface PdfPictureStrip { readonly bytes: Uint8Array; readonly top: number; readonly height: number }
/** A run of quiet rows (one colour across the drawing), `[start, end)` in CSS px: a page may break inside it. */
export type PdfQuietRun = readonly [start: number, end: number];
/**
 * A drawing as PNG strips, top to bottom, with its size in CSS px, and for a
 * page the quiet runs where it may break across PDF pages; or why there is
 * none. `cut` marks a page taller than `PDF_LIMITS.pageHeight`.
 */
export type PdfPicture =
  | { readonly key: string; readonly kind: PdfDrawKind; readonly width: number; readonly height: number;
    readonly strips: readonly PdfPictureStrip[]; readonly quiet?: readonly PdfQuietRun[]; readonly cut?: boolean }
  | { readonly key: string; readonly kind: PdfDrawKind; readonly failure: PdfDrawFailure };
/** One thing to draw. Attachments carry their file; diagrams their Mermaid source. */
export type PdfDrawItem =
  | { readonly key: string; readonly kind: "page" | "image"; readonly attachment: PdfAttachment }
  | { readonly key: string; readonly kind: "diagram"; readonly code: string };

/** HTML is a page; SVG, WebP and GIF are images a browser decodes. PNG and JPEG are embedded as they are. */
export function pdfDrawKind(mediaType: string): "page" | "image" | undefined {
  const type = mediaType.split(";", 1)[0]!.trim().toLowerCase();
  return type === "text/html" ? "page" : ["image/svg+xml", "image/webp", "image/gif"].includes(type) ? "image" : undefined;
}

/** The key of a message's `ordinal`-th Mermaid block, in document order. */
export const pdfDiagramKey = (messageIndex: number, ordinal: number): string => `${messageIndex}:diagram:${ordinal}`;

export interface MdNode {
  readonly type: string;
  readonly value?: string | undefined;
  readonly url?: string | undefined;
  readonly identifier?: string | undefined;
  readonly alt?: string | null | undefined;
  readonly lang?: string | null | undefined;
  readonly depth?: number | undefined;
  readonly ordered?: boolean | null | undefined;
  readonly start?: number | null | undefined;
  readonly checked?: boolean | null | undefined;
  readonly children?: readonly MdNode[] | undefined;
}
const markdown = unified().use(remarkParse).use(remarkGfm);
/** The one Markdown reading the export uses, when it plans drawings and when it lays out text. */
export const parsePdfMarkdown = (text: string): MdNode => markdown.parse(text) as MdNode;

/** A fenced block the console draws as a diagram. */
export const isMermaid = (node: MdNode): boolean => node.type === "code" && node.lang === "mermaid";

/**
 * The file an image destination names, if it is one of THIS message's own:
 * an in-place `reply-part:` reference to a reply file, or a known
 * message-bound console route. Never a URL authority, local path, data URL or
 * arbitrary upload id.
 */
export function pdfOwnedAttachment(message: PdfMessage, url: string | undefined): PdfAttachment | undefined {
  const reference = url === undefined ? undefined : parseReplyReference(url);
  if (reference !== undefined) {
    return reference.kind === "part"
      ? message.attachments.find((a) => a.origin === "reply" && a.id === reference.partId)
      : undefined;
  }
  if (!url?.startsWith("/api/v1/")) return undefined;
  return message.attachments.find((a) => {
    if (a.origin === "upload") return url.split("?", 1)[0] === `/api/v1/uploads/${encodeURIComponent(a.id)}/content`;
    const match = /^\/api\/v1\/threads\/([^/]+)\/messages\/([^/]+)\/reply-attachments\/([^/?]+)\/content(?:\?|$)/u.exec(url);
    try { return match !== null && decodeURIComponent(match[1]!) === a.threadId
      && decodeURIComponent(match[2]!) === a.messageId && decodeURIComponent(match[3]!) === a.id; } catch { return false; }
  });
}

/** Whether a message can hold anything to draw, without parsing it. */
export const pdfMayDraw = (message: PdfMessage): boolean =>
  message.attachments.some((a) => pdfDrawKind(a.mediaType) !== undefined) || message.text.includes("mermaid");

/**
 * What the export asks a browser to draw, in document order: every Mermaid
 * block, every HTML page, SVG, WebP or GIF the text places, then the SVG, WebP
 * and GIF images gathered below a message. An HTML file gathered below stays a
 * named file, as the console shows it. The renderer reads the same tree the
 * same way, so keys match. Parsing is unbounded in time: the server asks the
 * PDF worker for this (`planPdfWorker`).
 */
export function pdfDrawPlan(conversation: PdfConversation): PdfDrawItem[] {
  const items: PdfDrawItem[] = [];
  const seen = new Set<string>();
  conversation.messages.forEach((message, index) => {
    const drawable = message.attachments.filter((a) => pdfDrawKind(a.mediaType) !== undefined);
    if (pdfMayDraw(message)) {
      const tree = parsePdfMarkdown(message.text);
      const definitions = new Map<string, string>();
      const define = (node: MdNode, depth: number): void => {
        // The renderer refuses deeper text; so does every walk before it.
        if (depth > PDF_LIMITS.depth) throw pdfTooLarge();
        if (node.type === "definition" && node.identifier && node.url) definitions.set(node.identifier.toLowerCase(), node.url);
        node.children?.forEach((child) => define(child, depth + 1));
      };
      define(tree, 0);
      let ordinal = 0;
      const visit = (node: MdNode): void => {
        if (isMermaid(node)) {
          items.push({ key: pdfDiagramKey(index, ordinal++), kind: "diagram", code: node.value ?? "" });
          return;
        }
        if (node.type === "image" || node.type === "imageReference") {
          const a = pdfOwnedAttachment(message, node.url ?? definitions.get(node.identifier?.toLowerCase() ?? ""));
          const kind = a === undefined ? undefined : pdfDrawKind(a.mediaType);
          if (a !== undefined && kind !== undefined && !seen.has(a.key)) { seen.add(a.key); items.push({ key: a.key, kind, attachment: a }); }
          return;
        }
        node.children?.forEach(visit);
      };
      visit(tree);
    }
    for (const a of drawable) {
      if (seen.has(a.key) || pdfDrawKind(a.mediaType) !== "image") continue;
      seen.add(a.key); items.push({ key: a.key, kind: "image", attachment: a });
    }
  });
  return items;
}

/** No raw parts, activity metadata, URLs or tool payloads can cross this boundary. */
export function pdfConversation(title: string, exportedAt: string, messages: readonly WebMessage[]): PdfConversation {
  let textBytes = Buffer.byteLength(title);
  let replyInProgress = false;
  const result: PdfMessage[] = [];
  for (const message of messages) {
    if (message.role === "system") continue;
    if (message.role === "assistant" && message.status === "running") { replyInProgress = true; continue; }
    if (message.role === "user" && (message.liveInputStatus === "cancelled"
      || message.parts.some((part) => part.type === "scheduled-wake" || part.type === "process-job-wake"))) continue;
    // Legacy synthetic silent cron rows have no shared reply, even before the
    // store gained cron_suppressed. Never hide real delivered prose or files.
    if (message.role === "assistant" && message.attachments.length === 0
      && message.parts.some((p) => p.type === "telemetry" && p.event === "cron_run"
        && p.data !== null && typeof p.data === "object" && "silent" in p.data && p.data.silent === true && "status" in p.data && p.data.status === "succeeded")
      && message.parts.every((p) => p.type === "telemetry" || p.type === "text"
        && (p.text.trim() === "" || p.text === "Completed silently (no message was reported)."))) continue;
    const prose = message.parts.filter((p): p is Extract<WebMessage["parts"][number], { type: "text" }> => p.type === "text" && !p.interruptedQuestion);
    const text = message.role === "assistant" ? prose.at(-1)?.text ?? "" : prose.map((p) => p.text).join("\n\n");
    // Imported cron context is a host-owned snapshot wrapper, not an answer.
    if (message.role === "assistant" && text.startsWith("Imported cron result snapshot (mono-agent.web.cron-reply-context.v1)")) continue;
    const quote = message.role === "user" ? message.quote?.text : undefined;
    const attachments: PdfAttachment[] = [
      ...message.attachments.filter((a) => a.status === "committed" && a.uploaded).map((a) => ({
        key: `${message.id}:upload:${a.id}`, messageId: message.id, threadId: message.threadId, id: a.id, origin: "upload" as const,
        name: a.name, mediaType: a.contentType, sizeBytes: a.sizeBytes,
      })),
      ...message.parts.flatMap((p) => p.type === "attachment" ? [{
        key: `${message.id}:reply:${p.id}`, messageId: message.id, threadId: message.threadId, id: p.id, origin: "reply" as const,
        name: p.name, mediaType: p.mediaType, sizeBytes: p.sizeBytes,
      }] : []),
    ];
    if (!text.trim() && attachments.length === 0) continue;
    textBytes += Buffer.byteLength(text) + Buffer.byteLength(quote ?? "")
      + attachments.reduce((sum, a) => sum + Buffer.byteLength(a.name), 0);
    if (text.length > PDF_LIMITS.messageCharacters || (quote?.length ?? 0) > PDF_LIMITS.messageCharacters
      || textBytes > PDF_LIMITS.textBytes) throw pdfTooLarge();
    const status = message.role === "assistant" && message.status !== "complete" ? "Incomplete reply"
      : message.liveInputStatus && message.liveInputStatus !== "applied" ? `Input ${message.liveInputStatus}` : undefined;
    result.push({ role: message.role, text, ...(quote ? { quote } : {}), ...(status ? { status } : {}), attachments });
  }
  return { title, exportedAt, messages: result, replyInProgress };
}

/** Stable English/UTC presentation, independent of the server's locale or zone. */
export function pdfExportDate(value: string): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "date unavailable";
  const months = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  const two = (n: number): string => String(n).padStart(2, "0");
  return `${date.getUTCDate()} ${months[date.getUTCMonth()]} ${date.getUTCFullYear()}, ${two(date.getUTCHours())}:${two(date.getUTCMinutes())} UTC`;
}

export function pdfFilename(title: string): string {
  const safe = Array.from(title, (c) => c.length === 1 && /[\ud800-\udfff]/u.test(c) ? "_" : c).join("").replace(/[\x00-\x1f\x7f/\\<>:"|?*]/gu, "_").replace(/^\.+|[. ]+$/gu, "");
  return `${Array.from(safe).slice(0, 100).join("") || "conversation"}.pdf`;
}

/** Inspect dimensions before any decompression (including PNG decompression bombs). */
export function pdfImagePixels(bytes: Uint8Array, mediaType: string): number | undefined {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let width = 0; let height = 0;
  if (mediaType === "image/png" && b.length >= 33 && b.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))
    && b.toString("ascii", 12, 16) === "IHDR") {
    width = b.readUInt32BE(16); height = b.readUInt32BE(20);
  } else if (mediaType === "image/jpeg" && b[0] === 255 && b[1] === 216) {
    let offset = 2;
    while (offset + 4 <= b.length) {
      if (b[offset] !== 255) return undefined;
      const marker = b[offset + 1]!;
      if (marker === 255) { offset++; continue; }
      const size = b.readUInt16BE(offset + 2);
      if (size < 2 || offset + 2 + size > b.length) return undefined;
      if ([192,193,194,195,197,198,199,201,202,203,205,206,207].includes(marker) && size >= 7) {
        height = b.readUInt16BE(offset + 5); width = b.readUInt16BE(offset + 7); break;
      }
      offset += size + 2;
    }
  }
  const pixels = width * height;
  return width > 0 && height > 0 && pixels <= PDF_LIMITS.imagePixels ? pixels : undefined;
}
