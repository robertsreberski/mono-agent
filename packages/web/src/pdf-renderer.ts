import { WebConsoleError } from "./errors.js";
import { inflateSync } from "node:zlib";
import PDFDocument from "pdfkit";
import { fileURLToPath } from "node:url";
import { PDF_LIMITS, pdfTooLarge, pdfExportDate, parsePdfMarkdown, pdfOwnedAttachment, pdfDiagramKey, isMermaid, pdfDrawKind,
  type MdNode, type PdfConversation, type PdfImage, type PdfAttachment, type PdfPicture, type PdfDrawFailure, type PdfQuietRun } from "./pdf-model.js";
import { diagramTitle } from "./diagram-title.js";

interface Run { text: string; bold?: boolean; italic?: boolean; mono?: boolean; strike?: boolean; link?: string | undefined; attachment?: PdfAttachment; label?: string }
const font = (name: string): string => fileURLToPath(new URL(`../assets/pdf-fonts/${name}.ttf`, import.meta.url));
const safeLink = (url: string | undefined): string | undefined => {
  if (!url) return undefined;
  try { const u = new URL(url); return ["https:", "http:", "mailto:"].includes(u.protocol) ? u.href : undefined; } catch { return undefined; }
};
// PNG decoders may inflate surplus IDAT bytes despite a small IHDR. Validate
// the actual expansion under a ceiling inside the resource-limited worker.
export function boundedPng(data: Buffer, pixels: number = PDF_LIMITS.imagePixels): void {
  if (data[0] !== 137) return;
  if (data.length < 33) throw new Error("Invalid PNG");
  const width = data.readUInt32BE(16); const height = data.readUInt32BE(20);
  if (width * height > pixels || width === 0 || height === 0) throw new Error("PNG too large");
  const compressed: Buffer[] = [];
  for (let offset = 8; offset + 12 <= data.length;) {
    const size = data.readUInt32BE(offset);
    if (offset + 12 + size > data.length) throw new Error("Invalid PNG");
    if (data.toString("ascii", offset + 4, offset + 8) === "IDAT") compressed.push(data.subarray(offset + 8, offset + 8 + size));
    offset += size + 12;
  }
  inflateSync(Buffer.concat(compressed), { maxOutputLength: width * height * 8 + height * 8 + 1024 });
}

/**
 * Where a drawing goes, in CSS px pieces, given the points `space` left on
 * the current PDF page, a fresh page's `pageSpace`, and the caption's `tail`.
 * A drawing that fits a fresh page is whole: here, or on the next page when
 * it does not fit here. A taller page flows: it starts in the space that is
 * left and breaks in the middle of a quiet run that fits each PDF page: the
 * widest in the last tenth of the paper, else the lowest (never closer than
 * 40 px to the last break). A new page starts only
 * when less than a fifth of a page is left or no quiet run fits; a whole page
 * with no quiet run breaks where the paper ends. When the rest fits but its
 * caption does not, a last fifth of a page at most moves on with the caption.
 */
export function pdfDrawingPieces(input: {
  readonly total: number; readonly scale: number; readonly quiet: readonly PdfQuietRun[];
  readonly space: number; readonly pageSpace: number; readonly tail: number; readonly flows: boolean;
}): Array<{ readonly from: number; readonly to: number; readonly newPage: boolean }> {
  const { total, scale, quiet, pageSpace, tail } = input;
  const atTop = (space: number): boolean => space >= pageSpace - 1;
  if (!input.flows || total * scale + tail <= pageSpace) {
    return [{ from: 0, to: total, newPage: total * scale + tail > input.space && !atTop(input.space) }];
  }
  // Near the end of the paper, the widest quiet run wins: the gap between two
  // blocks rather than the one between a heading and its line.
  const reach = Math.floor(pageSpace / scale / 10);
  const breakAt = (from: number, limit: number): number | undefined => {
    let best: { at: number; width: number } | undefined;
    for (let index = quiet.length - 1; index >= 0; index--) {
      const [start, end] = quiet[index]!;
      if (start + 2 > limit) continue;
      const at = Math.min(Math.floor((start + end) / 2), limit, end - 2);
      if (at < from + 40) break;
      const width = Math.min(end, limit) - start;
      if (best === undefined) best = { at, width };
      else if (at < limit - reach) break;
      else if (width > best.width) best = { at, width };
    }
    return best?.at;
  };
  const pieces: Array<{ from: number; to: number; newPage: boolean }> = [];
  let space = input.space; let newPage = false;
  for (let from = 0; from < total;) {
    const rest = (total - from) * scale;
    if (rest + tail <= space) { pieces.push({ from, to: total, newPage }); break; }
    if (rest <= space) {
      // The rest fits, its caption does not: keep them together if a short last part can move on.
      // Not in the quiet rows the drawing ends with: something must move on with the caption.
      const last = quiet.at(-1);
      const to = breakAt(from, (last !== undefined && last[1] >= total ? last[0] : total) - 1);
      if (to === undefined || (total - to) * scale > pageSpace / 5) { pieces.push({ from, to: total, newPage }); break; }
      pieces.push({ from, to, newPage });
      from = to; space = pageSpace; newPage = true; continue;
    }
    const limit = from + Math.floor(space / scale);
    const to = space < pageSpace / 5 ? undefined : breakAt(from, limit);
    if (to === undefined && !atTop(space)) { space = pageSpace; newPage = true; continue; }
    const end = to ?? limit;
    pieces.push({ from, to: end, newPage });
    from = end; space = pageSpace; newPage = true;
  }
  return pieces;
}

/** Pure document input, with no filesystem paths or network access from Markdown. */
export async function renderPdf(input: PdfConversation, images: readonly PdfImage[] = [], pictures: readonly PdfPicture[] = []): Promise<Buffer> {
  const doc = new PDFDocument({ size: "A4", margin: 48, bufferPages: false,
    font: font("NotoSans-Regular"), info: { Title: input.title, Creator: "mono-agent conversation export" } });
  doc.registerFont("body", font("NotoSans-Regular"));
  doc.registerFont("bold", font("NotoSans-Bold"));
  doc.registerFont("mono", font("NotoSansMono-Regular"));
  let pageCount = 1; let bytes = 0; let nodes = 0;
  const chunks: Buffer[] = [];
  const finished = new Promise<Buffer>((resolve, reject) => {
    doc.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > PDF_LIMITS.outputBytes) { doc.destroy(pdfTooLarge()); return; }
      chunks.push(chunk);
    });
    doc.once("error", reject);
    doc.once("end", () => resolve(Buffer.concat(chunks)));
  });
  // The consumer may reject asynchronously while layout is still running.
  void finished.catch(() => undefined);
  doc.on("pageAdded", () => { if (++pageCount > PDF_LIMITS.pages) throw pdfTooLarge(); });
  const width = doc.page.width - 96;
  const imageMap = new Map(images.map((i) => [i.key, Buffer.from(i.bytes)]));
  const pictureMap = new Map(pictures.map((p) => [p.key, p]));
  let quoteDepth = 0;
  const proseColor = (): string => quoteDepth > 0 ? "#687078" : "#20252b";
  const body = (): void => { doc.font("body").fontSize(10).fillColor(proseColor()); };
  const gap = (): void => { doc.moveDown(0.6); doc.x = 48; };
  const inlineAttachments = new Set<string>();
  const rich = (runs: readonly Run[], indent = 0, size = 10): void => {
    let prose: Run[] = [];
    const flush = (): void => {
      if (prose.length === 0) return;
      doc.x = 48 + indent;
      prose.forEach((run, i) => {
        doc.font(run.mono ? "mono" : run.bold ? "bold" : "body").fontSize(size).fillColor(run.link ? "#24527a" : proseColor())
          .text(run.text, { width: width - indent, continued: i < prose.length - 1,
            oblique: run.italic ?? false, strike: run.strike ?? false, underline: Boolean(run.link), link: run.link ?? null });
      });
      prose = []; doc.x = 48;
    };
    for (const run of runs) {
      if (run.attachment) {
        // A picture after words in the same paragraph keeps the gap pictures have.
        const after = prose.some((run) => run.text.trim() !== "");
        flush();
        if (after) gap();
        inlineAttachments.add(run.attachment.key); image(run.attachment, indent, run.label);
      }
      else prose.push(run);
    }
    flush();
  };
  const code = (value: string, indent: number): void => {
    const padding = 8;
    const boxWidth = width - indent;
    const textWidth = Math.max(1, boxWidth - padding * 2);
    doc.font("mono").fontSize(9);
    const lineHeight = doc.currentLineHeight(true) + 2;
    // Wrap even unbroken identifiers, retaining whitespace and Unicode code points.
    // Explicit physical lines let each page receive its background before text.
    const lines: string[] = [];
    const advances = new Map<string, number>();
    for (const source of value.replace(/\r\n?/gu, "\n").replace(/\t/gu, "    ").split("\n")) {
      let line = ""; let advance = 0;
      for (const char of source) {
        let charWidth = advances.get(char);
        if (charWidth === undefined) { charWidth = doc.widthOfString(char); advances.set(char, charWidth); }
        if (line && advance + charWidth > textWidth) { lines.push(line); line = ""; advance = 0; }
        line += char; advance += charWidth;
      }
      lines.push(line);
    }
    for (let offset = 0; offset < lines.length;) {
      let available = Math.floor((doc.page.height - 48 - doc.y - padding * 2) / lineHeight);
      if (available < 1) { doc.addPage(); available = Math.floor((doc.page.height - 96 - padding * 2) / lineHeight); }
      const count = Math.min(available, lines.length - offset);
      const y = doc.y; const height = count * lineHeight + padding * 2;
      doc.save().rect(48 + indent, y, boxWidth, height).fill("#f3f4f5").restore();
      doc.font("mono").fontSize(9).fillColor(proseColor());
      for (let i = 0; i < count; i++) doc.text(lines[offset + i]!, 48 + indent + padding, y + padding + i * lineHeight,
        { width: textWidth, lineBreak: false });
      doc.y = y + height; doc.x = 48; offset += count;
      if (offset < lines.length) doc.addPage();
    }
    gap();
  };
  const captionText = (text: string, indent: number): void => {
    doc.font("body").fontSize(9).fillColor("#59616a");
    doc.text(text, 48 + indent, doc.y, { width: width - indent });
  };
  // A drawing, at the scale the console shows it: a page or diagram maps its
  // 640 CSS px column onto the text width; an image is sized like PNG/JPEG.
  // Nothing is ever shrunk. A page too tall for a PDF page starts in the space
  // that is left and breaks on quiet rows where each PDF page ends, drawn from
  // its strips clipped, each strip embedded once.
  const drawing = (p: Extract<PdfPicture, { strips: unknown }>, caption: string, indent: number): boolean => {
    const available = width - indent;
    const scale = p.kind === "image" ? Math.min(1, available / p.width, 280 / p.height) : available / PDF_LIMITS.drawWidth;
    // Every strip is opened before any is drawn: a bad one names the whole
    // drawing instead of leaving part of it.
    let strips: Array<{ readonly image: unknown; readonly top: number; readonly height: number }>;
    try {
      strips = p.strips.map((strip) => {
        const data = Buffer.from(strip.bytes);
        if (data[0] !== 137) throw new Error("Not a PNG");
        boundedPng(data, PDF_LIMITS.drawnImagePixels);
        return { image: (doc as typeof doc & { openImage(bytes: Buffer): unknown }).openImage(data), top: strip.top, height: strip.height };
      });
    } catch { return false; }
    const x = 48 + indent; const drawnWidth = p.width * scale;
    const top = 48; const bottom = doc.page.height - 48; const pageSpace = bottom - top;
    const note = p.cut ? `Shown to its first ${PDF_LIMITS.pageHeight.toLocaleString("en-US")} px; the rest of this page is not in the PDF.` : undefined;
    doc.font("body").fontSize(9);
    const tail = 5 + doc.heightOfString(caption, { width: available }) + (note ? doc.heightOfString(note, { width: available }) : 0);
    const place = (from: number, to: number): void => {
      const y = doc.y;
      doc.save().rect(x, y, drawnWidth, (to - from) * scale).clip();
      // Later strips are drawn over the overlap of earlier ones.
      for (const strip of strips) {
        if (strip.top >= to || strip.top + strip.height <= from) continue;
        doc.image(strip.image as Buffer, x, y + (strip.top - from) * scale, { width: drawnWidth, height: strip.height * scale });
      }
      doc.restore();
      doc.y = y + (to - from) * scale;
    };
    for (const piece of pdfDrawingPieces({ total: p.height, scale, quiet: p.quiet ?? [], space: doc.y > top + 1 ? bottom - doc.y : pageSpace,
      pageSpace, tail, flows: p.kind === "page" })) {
      if (piece.newPage) doc.addPage();
      place(piece.from, piece.to);
    }
    doc.y += 5;
    if (note) captionText(note, indent);
    captionText(caption, indent); gap(); return true;
  };
  const browserMissing = pictures.some((p) => "failure" in p && p.failure === "no-browser");
  const notDrawn = (noun: string, caption: string, failure: PdfDrawFailure): string => failure === "unavailable"
    ? `[${noun} unavailable: ${caption}]`
    : failure === "no-browser" ? `[${noun} not drawn: ${caption}]`
      : `[${noun} not drawn: ${caption} — ${{ failed: "it could not be drawn", timeout: "it took too long to draw",
        limit: "the export's limit for drawn pictures was reached" }[failure]}]`;
  const image = (a: PdfAttachment, indent = 0, label?: string): void => {
    const caption = label?.trim() || a.name;
    const drawKind = pdfDrawKind(a.mediaType);
    const picture = pictureMap.get(a.key);
    if (drawKind !== undefined && picture !== undefined) {
      if ("strips" in picture && drawing(picture, caption, indent)) return;
      body(); doc.text(notDrawn(drawKind === "page" ? "Page" : "Image", caption, "failure" in picture ? picture.failure : "failed"),
        48 + indent, doc.y, { width: width - indent }); gap(); return;
    }
    const data = imageMap.get(a.key);
    const supported = a.mediaType === "image/png" || a.mediaType === "image/jpeg";
    if (data && supported) {
      try {
        boundedPng(data);
        // PDFKit's metadata API is absent from @types/pdfkit. Only owned bytes,
        // never a filename/URL, reach it; respect its JPEG EXIF orientation.
        const metadata = (doc as typeof doc & { openImage(bytes: Buffer): { width: number; height: number; orientation?: number } }).openImage(data);
        let { width: intrinsicWidth, height: intrinsicHeight } = metadata;
        if ((metadata.orientation ?? 0) > 4) [intrinsicWidth, intrinsicHeight] = [intrinsicHeight, intrinsicWidth];
        if (!Number.isFinite(intrinsicWidth) || !Number.isFinite(intrinsicHeight) || intrinsicWidth <= 0 || intrinsicHeight <= 0) throw new Error("Invalid image dimensions");
        // One pixel is one point; downscale only, preserving the aspect ratio.
        const scale = Math.min(1, (width - indent) / intrinsicWidth, 280 / intrinsicHeight);
        const imageWidth = intrinsicWidth * scale; const imageHeight = intrinsicHeight * scale;
        const captionBox = { width: width - indent };
        doc.font("body").fontSize(9).fillColor("#59616a");
        const captionHeight = doc.heightOfString(caption, captionBox);
        if (doc.y + imageHeight + 5 + captionHeight > doc.page.height - 48) doc.addPage();
        const y = doc.y;
        doc.image(data, 48 + indent, y, { width: imageWidth, height: imageHeight });
        doc.y = y + imageHeight + 5;
        doc.font("body").fontSize(9).fillColor("#59616a");
        doc.text(caption, 48 + indent, doc.y, captionBox); gap(); return;
      } catch (error) {
        if (error instanceof WebConsoleError) throw error;
        // Corrupt/unavailable supported images retain their names.
      }
    }
    const placeholder = supported ? `[Image unavailable: ${caption}]`
      : a.mediaType.startsWith("image/") ? `[Attachment: ${a.name} — not embedded]` : `[Attachment: ${a.name}]`;
    body(); doc.text(placeholder, 48 + indent, doc.y, { width: width - indent }); gap();
  };
  try {
    doc.font("bold").fontSize(22).text(input.title || "Conversation");
    doc.font("body").fontSize(9).fillColor("#59616a").text(`Exported ${pdfExportDate(input.exportedAt)}`);
    // Said once, only when something was left out for it.
    if (browserMissing) doc.text("Pages, diagrams and images are not drawn: that needs Chrome, Chromium or Edge on the console's computer.");
    gap();
    if (input.replyInProgress) { body(); doc.text("An in-progress reply is not included."); gap(); }
    if (input.messages.length === 0) { body(); doc.text("No messages to export."); }
    for (const [messageIndex, message] of input.messages.entries()) {
      inlineAttachments.clear();
      let diagrams = 0;
      body();
      if (doc.y > doc.page.height - 110) doc.addPage();
      doc.save().lineWidth(0.5).strokeColor("#d0d5da").moveTo(48, doc.y).lineTo(48 + width, doc.y).stroke().restore();
      doc.y += 9;
      doc.font("body").fontSize(9).fillColor("#59616a").text(message.role === "user" ? "USER" : "ASSISTANT", 48, doc.y);
      if (message.status) doc.font("body").fontSize(9).text(message.status);
      gap(); body();
      if (message.quote) { quoteDepth++; rich([{ text: message.quote, italic: true }], 16); quoteDepth--; gap(); }
      const tree = parsePdfMarkdown(message.text);
      const definitions = new Map<string, string>();
      const validate = (node: MdNode, depth: number): void => {
        if (++nodes > PDF_LIMITS.nodes || depth > PDF_LIMITS.depth) throw pdfTooLarge();
        if (node.type === "definition" && node.identifier && node.url) definitions.set(node.identifier.toLowerCase(), node.url);
        if (node.type === "table" && ((node.children?.length ?? 0) > PDF_LIMITS.tableRows
          || node.children?.some((r) => (r.children?.length ?? 0) > PDF_LIMITS.columns))) throw pdfTooLarge();
        node.children?.forEach((n) => validate(n, depth + 1));
      };
      validate(tree, 0);
      const ownedImage = (url: string | undefined): PdfAttachment | undefined => pdfOwnedAttachment(message, url);
      const inline = (node: MdNode, style: Omit<Run, "text" | "attachment"> = {}): Run[] => {
        switch (node.type) {
          case "text": return [{ text: node.value ?? "", ...style }];
          case "inlineCode": return [{ text: node.value ?? "", ...style, mono: true }];
          case "break": return [{ text: "\n", ...style }];
          case "strong": return (node.children ?? []).flatMap((n) => inline(n, { ...style, bold: true }));
          case "emphasis": return (node.children ?? []).flatMap((n) => inline(n, { ...style, italic: true }));
          case "delete": return (node.children ?? []).flatMap((n) => inline(n, { ...style, strike: true }));
          case "link": case "linkReference": return (node.children ?? []).flatMap((n) => inline(n,
            { ...style, link: safeLink(node.url ?? definitions.get(node.identifier?.toLowerCase() ?? "")) }));
          case "image": case "imageReference": {
            const a = ownedImage(node.url ?? definitions.get(node.identifier?.toLowerCase() ?? ""));
            return a ? [{ text: "", attachment: a, ...(node.alt ? { label: node.alt } : {}) }]
              : [{ text: `[Image not included: ${node.alt || "image"}]`, ...style }];
          }
          case "html": return []; // Never export active HTML or hidden markup.
          default: return (node.children ?? []).flatMap((n) => inline(n, style));
        }
      };
      const block = (node: MdNode, indent = 0): void => {
        body();
        switch (node.type) {
          case "root": node.children?.forEach((n) => block(n, indent)); break;
          case "paragraph": rich((node.children ?? []).flatMap((n) => inline(n)), indent); gap(); break;
          case "heading": rich((node.children ?? []).flatMap((n) => inline(n, { bold: true })), indent,
            Math.max(10, 13 - Math.min(node.depth ?? 1, 6))); gap(); break;
          case "code": {
            // A diagram the browser drew; one it could not draw stays its source.
            const picture = isMermaid(node) ? pictureMap.get(pdfDiagramKey(messageIndex, diagrams++)) : undefined;
            if (picture !== undefined && "strips" in picture && drawing(picture, diagramTitle(node.value ?? ""), indent)) break;
            code(node.value ?? "", indent); break;
          }
          case "blockquote": quoteDepth++;
            try { node.children?.forEach((n) => block(n, indent + 16)); } finally { quoteDepth--; }
            break;
          case "list": node.children?.forEach((n, i) => {
            const mark = n.checked !== undefined && n.checked !== null ? n.checked ? "[x]" : "[ ]"
              : node.ordered ? `${(node.start ?? 1) + i}.` : "•";
            rich([{ text: mark }], indent);
            doc.moveUp(); n.children?.forEach((child) => block(child, indent + 20));
          }); break;
          case "table": {
            const rows = (node.children ?? []).map((row) => (row.children ?? []).map((cell) => inline(cell)));
            if (rows.some((row) => row.some((cell) => cell.some((run) => run.attachment)))) {
              // Image-bearing tables flow cell by cell, preserving authored order
              // and column labels instead of moving media past later prose.
              const labels = rows[0]?.map((cell) => cell.map((run) => run.text).join("")) ?? [];
              rows.forEach((row, i) => {
                row.forEach((cell, column) => {
                  if (i > 0 && labels[column]) rich([{ text: `${labels[column]}:`, bold: true }], indent, 9);
                  rich(i === 0 ? cell.map((run) => ({ ...run, bold: true })) : cell, indent, 9); gap();
                });
              });
              break;
            }
            doc.font("body").fontSize(9);
            doc.table({ position: { x: 48 + indent, y: doc.y }, maxWidth: width - indent,
              defaultStyle: { border: 0.5, borderColor: "#d0d5da", padding: 5 },
              data: rows.map((row, i) => row.map((cell) => ({ text: cell.map((run) => run.text).join(""),
                font: { family: i === 0 ? "bold" : "body", size: 9 }, backgroundColor: i === 0 ? "#eef1f4" : "#ffffff" }))) });
            gap(); break;
          }
          case "thematicBreak": doc.moveTo(48 + indent, doc.y).lineTo(48 + width, doc.y).strokeColor("#d0d5da").stroke(); gap(); break;
          case "definition": case "html": break;
          default: if (node.children) node.children.forEach((n) => block(n, indent)); else if (node.value) { rich([{ text: node.value }], indent); gap(); }
        }
      };
      block(tree);
      // Attachment names are always retained, including attachments-only replies.
      for (const a of message.attachments) if (!inlineAttachments.has(a.key)) image(a);
      gap();
    }
    doc.end();
  } catch (error) { doc.destroy(error instanceof Error ? error : new Error("PDF rendering failed.")); }
  return finished;
}
