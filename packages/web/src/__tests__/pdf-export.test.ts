import { deflateSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { getDocument, OPS } from "pdfjs-dist/legacy/build/pdf.mjs";
import { createRequire } from "node:module";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PDF_LIMITS, pdfConversation, pdfExportDate, pdfFilename, pdfImagePixels, type PdfPicture } from "../pdf-model.js";
import { boundedPng, pdfDrawingPieces, renderPdf } from "../pdf-renderer.js";
import { renderPdfWorker } from "../pdf-worker-client.js";
import type { WebMessage, WebMessagePart } from "../contracts.js";
import { fakeProcessJob } from "./helpers.js";
import { isPdfImageOperator, pdfRgbColor, stripedPng } from "./pdf-test-helpers.js";

const at = "2025-04-12T10:00:00.000Z";
const message = (parts: readonly WebMessagePart[], extra: Partial<WebMessage> = {}): WebMessage => ({
  id: "message", threadId: "thread", role: "assistant", parts, attachments: [],
  createdAt: at, updatedAt: at, status: "complete", seq: 0, ...extra,
});
const text = (value: string): WebMessagePart => ({ type: "text", text: value });
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jS1sAAAAASUVORK5CYII=", "base64");
const canvasModule = createRequire(createRequire(import.meta.url).resolve("pdfjs-dist/package.json"))("@napi-rs/canvas") as {
  createCanvas(width: number, height: number): { getContext(kind: "2d"): unknown; toBuffer(type: string): Buffer; width: number; height: number };
};

async function pdfText(bytes: Uint8Array): Promise<string> {
  const task = getDocument({ data: Uint8Array.from(bytes), useSystemFonts: false });
  const document = await task.promise;
  try {
    const pages: string[] = [];
    for (let i = 1; i <= document.numPages; i++) {
      const content = await (await document.getPage(i)).getTextContent();
      pages.push(content.items.map((item) => "str" in item ? item.str : "").join(" "));
    }
    return pages.join("\n");
  } finally { await task.destroy(); }
}

describe("messages-only PDF export", () => {
  it("normalizes actual PDF.js colour operands and rejects empty assertions", () => {
    expect(pdfRgbColor(["#687078"])).toEqual([104, 112, 120]);
    expect(pdfRgbColor([104, 112, 120])).toEqual([104, 112, 120]);
    expect(pdfRgbColor([new Uint8Array([104, 112, 120])])).toEqual([104, 112, 120]);
    expect(() => pdfRgbColor([])).toThrow("Unexpected");
  });
  it("strictly selects final replies, never tool/reasoning/job/subagent/system/imported content", async () => {
    const parts: WebMessagePart[] = [text("FORBIDDEN_EARLY_NARRATION"),
      { type: "reasoning", text: "FORBIDDEN_REASONING" },
      { type: "tool-call", toolCallId: "call", toolName: "Read", status: "complete", args: { secret: "FORBIDDEN_INPUT" }, result: "FORBIDDEN_OUTPUT" },
      { type: "subagent", toolCallId: "agent", name: "worker", status: "complete", result: "FORBIDDEN_SUBAGENT", calls: [] },
      { type: "process-job", job: fakeProcessJob({ preview: "FORBIDDEN_JOB" }), responseText: "FORBIDDEN_JOB_RESPONSE" },
      { type: "telemetry", event: "status", data: { text: "FORBIDDEN_TELEMETRY" } },
      { type: "error", message: "FORBIDDEN_ERROR" },
      { type: "text", interruptedQuestion: true, text: "FORBIDDEN_HOST_NOTE" }, text("Final shared answer")];
    const model = pdfConversation("Sample conversation", at, [message([text("FORBIDDEN_SYSTEM")], { role: "system" }),
      message([text("Imported cron result snapshot (mono-agent.web.cron-reply-context.v1) FORBIDDEN_IMPORT")]), message(parts)]);
    expect(JSON.stringify(model)).not.toContain("FORBIDDEN_");
    const extracted = await pdfText(await renderPdf(model));
    expect(extracted).toContain("Final shared answer"); expect(extracted).not.toContain("FORBIDDEN_");
  });

  it("includes user steers once, labels queued inputs, omits cancelled and running replies", () => {
    const model = pdfConversation("Sample", at, [
      message([text("Original")], { role: "user" }),
      message([text("Steered")], { role: "user", liveInputStatus: "applied" }),
      message([{ type: "steer", inputId: "input", messageId: "message", text: "DUPLICATE" }, text("Answer")]),
      message([text("Queue")], { role: "user", liveInputStatus: "queued" }),
      message([text("Cancelled")], { role: "user", liveInputStatus: "cancelled" }),
      message([text("Draft")], { status: "running" }),
      message([text("Completed silently (no message was reported)."), { type: "telemetry", event: "cron_run", data: { silent: true, status: "succeeded" } }]),
    ]);
    expect(model.messages.map((m) => m.text)).toEqual(["Original", "Steered", "Answer", "Queue"]);
    expect(model.messages.at(-1)?.status).toBe("Input queued"); expect(model.replyInProgress).toBe(true);
  });

  it("retains attachments-only messages and visible wake prose, but not host prompts", () => {
    const attachment = { type: "attachment", id: "file", artifactId: "artifact", name: "notes.txt", mediaType: "text/plain", sizeBytes: 4, integrityId: "sha256:test" } as const;
    const model = pdfConversation("Sample", at, [message([attachment]),
      message([{ type: "scheduled-wake", occurrenceId: "wake", scheduledAt: at, firedAt: at, timezone: "UTC", message: "FORBIDDEN_PROMPT" }, text("Visible wake answer")]),
      message([{ type: "scheduled-wake", occurrenceId: "wake", scheduledAt: at, firedAt: at, timezone: "UTC" }, text("FORBIDDEN_PROMPT")], { role: "user" })]);
    expect(model.messages).toHaveLength(2); expect(JSON.stringify(model)).not.toContain("FORBIDDEN");
    expect(model.messages[0]?.attachments[0]?.name).toBe("notes.txt");
  });

  it("bounds prose and sanitizes Unicode/hostile filenames", () => {
    expect(() => pdfConversation("Sample", at, [message([text("x".repeat(PDF_LIMITS.messageCharacters + 1))])])).toThrow(/limits/u);
    expect(pdfFilename("../Żółć\r\n/plan")).toBe("_Żółć___plan.pdf");
    expect(pdfFilename("\ud800")).toBe("_.pdf"); expect(pdfFilename("")).toBe("conversation.pdf");
  });

  it("formats export dates in fixed English and UTC without locale dependence", () => {
    expect(pdfExportDate(at)).toBe("12 April 2025, 10:00 UTC");
    expect(pdfExportDate("2025-04-12T00:05:59.999+02:00")).toBe("11 April 2025, 22:05 UTC");
    expect(pdfExportDate("2024-02-29T00:00:00Z")).toBe("29 February 2024, 00:00 UTC");
    expect(pdfExportDate("invalid")).toBe("date unavailable");
    const months = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
    for (let month = 1; month <= 12; month++) expect(pdfExportDate(`2025-${String(month).padStart(2, "0")}-01T09:03:00Z`))
      .toBe(`1 ${months[month - 1]} 2025, 09:03 UTC`);
  });

  it("rejects oversized/invalid image dimensions before decoding", () => {
    expect(pdfImagePixels(png, "image/png")).toBe(1);
    const bomb = Buffer.from(png); bomb.writeUInt32BE(100_000, 16);
    expect(pdfImagePixels(bomb, "image/png")).toBe(100_000);
    bomb.writeUInt32BE(100_000, 20); expect(pdfImagePixels(bomb, "image/png")).toBeUndefined();
    expect(pdfImagePixels(png, "image/jpeg")).toBeUndefined();
  });

  it("renders parseable Markdown, embedded Unicode and PNG/JPEG images in the actual worker", async () => {
    // A visible fictional illustration, not an invisible 1-pixel artifact.
    const gardenCanvas = canvasModule.createCanvas(320, 130);
    const context = gardenCanvas.getContext("2d") as { fillStyle: string; fillRect(x: number, y: number, w: number, h: number): void };
    context.fillStyle = "#eef4ed"; context.fillRect(0, 0, 320, 130);
    context.fillStyle = "#b49778"; context.fillRect(0, 95, 320, 35);
    context.fillStyle = "#557458";
    for (const x of [65, 155, 245]) { context.fillRect(x, 30, 6, 70); context.fillRect(x - 25, 45, 25, 12); context.fillRect(x + 6, 60, 25, 12); }
    const gardenPng = gardenCanvas.toBuffer("image/png");
    const jpeg = gardenCanvas.toBuffer("image/jpeg");
    expect(pdfImagePixels(jpeg, "image/jpeg")).toBe(320 * 130);
    const model = pdfConversation("A fictional garden plan", at, [
      message([text("Morgan asks for a **small garden** plan.")], { role: "user", quote: { text: "Keep a sunny corner", messageId: "prior" } }),
      message([text("# A welcoming garden\n\nPolish: ąęłńóśźż ĄĘŁŃÓŚŹŻ. German: Grüße, schön, Straße.\n\n![Garden illustration](/api/v1/threads/thread/messages/message/reply-attachments/png/content)\n\n**Bold** and *emphasis*, ~~removed~~, `inline code`.\n\n- Herbs\n- Flowers\n\n1. Prepare soil\n2. Plant seeds\n\n> A useful quote\n\n```js\nconst garden = 'green';\nconsole.log(garden);\n```\n\n| Plant | Season |\n| --- | --- |\n| Basil | Summer |\n| Mint | Spring |\n\n[Plant guide](https://example.com/guide)\n\n![Remote image](https://example.invalid/private.png)"),
        { type: "attachment", id: "png", artifactId: "png", name: "garden.png", mediaType: "image/png", sizeBytes: gardenPng.length, integrityId: "test" },
        { type: "attachment", id: "jpeg", artifactId: "jpeg", name: "flowers.jpg", mediaType: "image/jpeg", sizeBytes: jpeg.length, integrityId: "test" },
        { type: "attachment", id: "doc", artifactId: "doc", name: "notes.txt", mediaType: "text/plain", sizeBytes: 5, integrityId: "test" }]),
    ]);
    const images = [{ key: "message:reply:png", bytes: gardenPng }, { key: "message:reply:jpeg", bytes: jpeg }];
    const bytes = await renderPdfWorker(model, images, new AbortController().signal);
    expect(bytes.subarray(0, 5).toString()).toBe("%PDF-");
    const extracted = await pdfText(bytes);
    for (const expected of ["Morgan", "ąęłńóśźż", "ĄĘŁŃÓŚŹŻ", "Grüße", "Straße", "Basil", "notes.txt", "Exported 12 April 2025, 10:00 UTC"]) expect(extracted).toContain(expected);
    const task = getDocument({ data: Uint8Array.from(bytes) });
    const parsed = await task.promise;
    expect(parsed.numPages).toBeGreaterThanOrEqual(2);
    const firstPage = await parsed.getPage(1);
    const firstContent = await firstPage.getTextContent();
    const fontSize = (text: string): number => {
      const item = firstContent.items.find((item) => "str" in item && item.str === text);
      return item && "height" in item ? item.height : 0;
    };
    expect(fontSize("A fictional garden plan")).toBe(22);
    expect(fontSize("ASSISTANT")).toBe(9);
    expect(fontSize("USER")).toBe(9);
    expect(fontSize("A welcoming garden")).toBe(12);
    const colors: number[][] = [];
    let imageCount = 0;
    for (let i = 1; i <= parsed.numPages; i++) {
      const list = await (await parsed.getPage(i)).getOperatorList();
      imageCount += list.fnArray.filter(isPdfImageOperator).length;
      list.fnArray.forEach((op: number, i: number) => { if (op === OPS.setFillRGBColor || op === OPS.setStrokeRGBColor) colors.push(pdfRgbColor(list.argsArray[i])); });
    }
    expect(imageCount).toBe(2);
    expect(colors).toEqual(expect.arrayContaining([[104, 112, 120], [89, 97, 106], [208, 213, 218], [243, 244, 245]]));
    expect(extracted).not.toContain(at);
    expect(extracted).toContain("[Attachment: notes.txt]");
    expect(extracted).toContain("[Image not included: Remote image]");
    // A placed picture is captioned with its reference's label, not its file name.
    expect(extracted.split("Garden illustration")).toHaveLength(2);
    expect(extracted).not.toContain("garden.png");
    expect(extracted.indexOf("Garden illustration")).toBeLessThan(extracted.indexOf("Basil"));
    const userLabel = firstContent.items.find((item) => "str" in item && item.str === "USER");
    const titleLabel = firstContent.items.find((item) => "str" in item && item.str === "A fictional garden plan");
    expect(userLabel && "fontName" in userLabel ? userLabel.fontName : undefined)
      .not.toBe(titleLabel && "fontName" in titleLabel ? titleLabel.fontName : undefined);
    const artifacts = process.env.PDF_EXPORT_ARTIFACTS;
    if (artifacts) {
      await mkdir(artifacts, { recursive: true }); await writeFile(join(artifacts, "sample.pdf"), bytes);
      for (const number of [1, 2]) {
        const page = await parsed.getPage(number); const viewport = page.getViewport({ scale: 1.7 });
        expect(Math.max(viewport.width, viewport.height)).toBeLessThanOrEqual(2000);
        const canvas = canvasModule.createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
        await page.render({ canvasContext: canvas.getContext("2d") as never, canvas: canvas as never, viewport }).promise;
        await writeFile(join(artifacts, `sample-page-${number}.png`), canvas.toBuffer("image/png"));
      }
    }
    await task.destroy();
  });

  it("sizes images without upscaling and keeps small muted captions next to their actual bottom edge", async () => {
    const sizes = [{ id: "small", width: 100, height: 40 }, { id: "tall", width: 1200, height: 900 }, { id: "wide", width: 1400, height: 100 }];
    const attachments = sizes.map(({ id, width, height }) => {
      const bytes = canvasModule.createCanvas(width, height).toBuffer("image/png");
      return { id, width, height, bytes };
    });
    const model = pdfConversation("Image sizing", at, [message([text("Filler line\n".repeat(36)),
      ...attachments.map(({ id, bytes }) => ({ type: "attachment" as const, id, artifactId: id, name: `${id}.png`, mediaType: "image/png", sizeBytes: bytes.length, integrityId: "test" }))])]);
    const bytes = await renderPdf(model, attachments.map(({ id, bytes }) => ({ key: `message:reply:${id}`, bytes })));
    const task = getDocument({ data: Uint8Array.from(bytes) });
    const document = await task.promise;
    let count = 0;
    try {
      expect(document.numPages).toBeGreaterThanOrEqual(2);
      for (let number = 1; number <= document.numPages; number++) {
        const page = await document.getPage(number); const operators = await page.getOperatorList();
        const content = await page.getTextContent(); const viewport = page.getViewport({ scale: 1 });
        let pageImages = 0;
        for (let index = 0; index < operators.fnArray.length; index++) if (isPdfImageOperator(operators.fnArray[index]!)) {
          pageImages++;
          const size = sizes[count++]!;
          const matrix = operators.argsArray[operators.fnArray.slice(0, index).lastIndexOf(OPS.transform)] as number[];
          const w = Math.abs(matrix[0]!); const h = Math.abs(matrix[3]!);
          const scale = Math.min(1, (viewport.width - 96) / size.width, 280 / size.height);
          expect(w).toBeCloseTo(size.width * scale); expect(h).toBeCloseTo(size.height * scale);
          expect(matrix[4]).toBeGreaterThanOrEqual(48);
          expect(matrix[5]! - h).toBeGreaterThanOrEqual(48);
          expect(matrix[5]).toBeLessThanOrEqual(viewport.height - 48);
          const caption = content.items.find((item) => "str" in item && item.str === `${size.id}.png`);
          expect(caption).toBeDefined();
          if (caption && "transform" in caption) {
            expect(caption.height).toBe(9);
            const baselineGap = viewport.height - caption.transform[5] - matrix[5]!;
            expect(baselineGap).toBeGreaterThanOrEqual(5); expect(baselineGap).toBeLessThan(18);
          }
        }
        if (pageImages > 0) expect(operators.fnArray.flatMap((op: number, i: number) => op === OPS.setFillRGBColor ? [pdfRgbColor(operators.argsArray[i])] : [])).toContainEqual([89, 97, 106]);
      }
      expect(count).toBe(3);
    } finally { await task.destroy(); }
  });

  it("distinguishes ordinary attachments, unavailable PNG/JPEG, and unsupported image formats", async () => {
    const media = [["notes.txt", "text/plain"], ["recording.wav", "audio/wav"], ["missing.png", "image/png"],
      ["broken.jpg", "image/jpeg"], ["animation.gif", "image/gif"], ["drawing.webp", "image/webp"]];
    const model = pdfConversation("Attachments", at, [message(media.map(([name, mediaType]) => ({
      type: "attachment" as const, id: name!, artifactId: name!, name: name!, mediaType: mediaType!, sizeBytes: 1, integrityId: "test",
    })))]);
    const extracted = await pdfText(await renderPdf(model, [{ key: "message:reply:broken.jpg", bytes: Buffer.from("corrupt") }]));
    for (const name of ["notes.txt", "recording.wav"]) expect(extracted).toContain(`[Attachment: ${name}]`);
    for (const name of ["missing.png", "broken.jpg"]) expect(extracted).toContain(`[Image unavailable: ${name}]`);
    for (const name of ["animation.gif", "drawing.webp"]) expect(extracted).toContain(`[Attachment: ${name} — not embedded]`);
    expect(extracted).not.toContain("image unavailable or unsupported");
  });

  it("places owned inline images in authored order, once, including references, uploads and table cells", async () => {
    const path = "/api/v1/threads/thread/messages/message/reply-attachments/png/content";
    for (const markdown of [`Before ![plant](${path}) After`, `Before ![plant][photo] After\n\n[photo]: ${path}`,
      "Before ![plant](/api/v1/uploads/png/content?download=1) After", `> Before ![plant](${path}) After`,
      `- Before ![plant](${path}) After`, `| Plot |\n| --- |\n| Before ![plant](${path}) After |`]) {
      const base = pdfConversation("Inline images", at, [message([text(markdown),
        { type: "attachment", id: "png", artifactId: "png", name: "inline.png", mediaType: "image/png", sizeBytes: png.length, integrityId: "test" },
        { type: "attachment", id: "tail", artifactId: "tail", name: "tail.txt", mediaType: "text/plain", sizeBytes: 1, integrityId: "test" }])]);
      const upload = markdown.includes("/uploads/");
      const model = upload ? { ...base, messages: base.messages.map((m) => ({ ...m, attachments: m.attachments.map((a) => a.id === "png" ? { ...a, origin: "upload" as const, key: "message:upload:png" } : a) })) } : base;
      const bytes = await renderPdf(model, [{ key: upload ? "message:upload:png" : "message:reply:png", bytes: png }]);
      const extracted = await pdfText(bytes);
      expect(extracted.split("plant")).toHaveLength(2);
      expect(extracted).not.toContain("inline.png");
      expect(extracted.indexOf("Before")).toBeLessThan(extracted.indexOf("plant"));
      expect(extracted.indexOf("plant")).toBeLessThan(extracted.indexOf("After"));
      expect(extracted.indexOf("After")).toBeLessThan(extracted.indexOf("tail.txt"));
      const task = getDocument({ data: Uint8Array.from(bytes) }); const document = await task.promise;
      try {
        let images = 0;
        for (let page = 1; page <= document.numPages; page++) images += (await (await document.getPage(page)).getOperatorList()).fnArray.filter(isPdfImageOperator).length;
        expect(images).toBe(1);
      } finally { await task.destroy(); }
    }
  });

  it("resolves in-place references to this message's own reply files", async () => {
    const markdown = "Before ![Plant photo](reply-part:png) middle ![Notes](reply-part:notes) "
      + "![Other](reply-part:foreign) ![Lost](reply-part:failed-not_found) After";
    const model = pdfConversation("References", at, [message([text(markdown),
      { type: "attachment", id: "png", artifactId: "png", name: "inline.png", mediaType: "image/png", sizeBytes: png.length, integrityId: "test" },
      { type: "attachment", id: "notes", artifactId: "notes", name: "notes.csv", mediaType: "text/csv", sizeBytes: 1, integrityId: "test" }])]);
    const bytes = await renderPdf(model, [{ key: "message:reply:png", bytes: png }]);
    const extracted = await pdfText(bytes);
    // The picture prints in place under its label, the file is a named placeholder in place,
    // and neither repeats below the message.
    expect(extracted.split("Plant photo")).toHaveLength(2);
    expect(extracted).not.toContain("inline.png");
    expect(extracted.split("[Attachment: notes.csv]")).toHaveLength(2);
    expect(extracted.indexOf("Before")).toBeLessThan(extracted.indexOf("Plant photo"));
    expect(extracted.indexOf("Plant photo")).toBeLessThan(extracted.indexOf("notes.csv"));
    expect(extracted.indexOf("notes.csv")).toBeLessThan(extracted.indexOf("After"));
    // An id that is not this message's, and a failure, keep only their titles.
    expect(extracted).toContain("[Image not included: Other]");
    expect(extracted).toContain("[Image not included: Lost]");
    expect(extracted).not.toContain("reply-part");
  });

  it("never fetches remote, data or foreign inline images", async () => {
    const model = pdfConversation("Unowned images", at, [message([text("![Remote](https://example.invalid/plant.png)\n\n![Foreign](/api/v1/threads/foreign/messages/message/reply-attachments/png/content)\n\n![Upload](/api/v1/uploads/foreign/content)\n\n![Data](data:image/png;base64,AAAA)")])]);
    const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Must not fetch"));
    let bytes: Buffer;
    try { bytes = await renderPdf(model); expect(fetch).not.toHaveBeenCalled(); } finally { fetch.mockRestore(); }
    const extracted = await pdfText(bytes);
    for (const alt of ["Remote", "Foreign", "Upload", "Data"]) expect(extracted).toContain(`[Image not included: ${alt}]`);
  });

  it("wraps unbroken code and paginates its background without dropping lines", async () => {
    const token = `BEGIN_${"x".repeat(7000)}_END`;
    const lines = Array.from({ length: 120 }, (_, i) => `line_${String(i).padStart(3, "0")} Grüße`);
    const bytes = await renderPdf(pdfConversation("Code pagination", at, [message([text(`\`\`\`text\n${token}\n${lines.join("\n")}\n\`\`\``)])]));
    const extracted = await pdfText(bytes);
    expect(extracted.replace(/\s/gu, "")).toContain(`${token}${lines.join("")}`.replace(/\s/gu, ""));
    const task = getDocument({ data: Uint8Array.from(bytes) });
    const document = await task.promise;
    try {
      expect(document.numPages).toBeGreaterThan(2);
      for (let page = 1; page <= document.numPages; page++) {
        const content = await document.getPage(page);
        const operators = await content.getOperatorList();
        expect(operators.fnArray.flatMap((op: number, i: number) => op === OPS.setFillRGBColor ? [pdfRgbColor(operators.argsArray[i])] : [])).toContainEqual([243, 244, 245]);
        for (const item of (await content.getTextContent()).items) if ("str" in item && (item.str.startsWith("line_") || item.str.startsWith("BEGIN_"))) {
          expect(item.transform[4]).toBeGreaterThanOrEqual(56);
          expect(item.transform[4] + item.width).toBeLessThanOrEqual(content.getViewport({ scale: 1 }).width - 48);
          expect(item.transform[5]).toBeGreaterThanOrEqual(48);
        }
      }
    } finally { await task.destroy(); }
  });

  it("bounds actual PNG expansion, not just dimensions", () => {
    const compressed = deflateSync(Buffer.alloc(100_000));
    const data = Buffer.concat([png.subarray(0, 33), Buffer.alloc(4), Buffer.from("IDAT"), compressed, Buffer.alloc(4)]);
    data.writeUInt32BE(compressed.length, 33);
    expect(() => boundedPng(data)).toThrow();
  });

  it("fails excessive pages and tables instead of silently truncating", async () => {
    await expect(renderPdf(pdfConversation("Sample", at, [message([text("line\n".repeat(30_000))])]))).rejects.toThrow(/limits/u);
    const table = "| A |\n| --- |\n" + "| cell |\n".repeat(1_001);
    await expect(renderPdf(pdfConversation("Sample", at, [message([text(table)])]))).rejects.toThrow(/limits/u);
  });

  it("rejects excessive Markdown structure and supports cancellation", async () => {
    const model = pdfConversation("Sample", at, [message([text("> ".repeat(40) + "deep")])]);
    await expect(renderPdf(model)).rejects.toThrow(/limits/u);
    await expect(renderPdfWorker(pdfConversation("Sample", at, []), [], AbortSignal.abort(new Error("cancelled")))).rejects.toThrow("cancelled");
  });
});

describe("drawn pages, diagrams and images", () => {
  const drawnFiles: WebMessagePart[] = [
    { type: "attachment", id: "chart", artifactId: "chart", name: "visitors.html", mediaType: "text/html", sizeBytes: 64, integrityId: "test" },
    { type: "attachment", id: "logo", artifactId: "logo", name: "logo.svg", mediaType: "image/svg+xml", sizeBytes: 64, integrityId: "test" },
    { type: "attachment", id: "photo", artifactId: "photo", name: "patch.webp", mediaType: "image/webp", sizeBytes: 64, integrityId: "test" },
    { type: "attachment", id: "loose", artifactId: "loose", name: "loose.html", mediaType: "text/html", sizeBytes: 64, integrityId: "test" },
  ];
  const diagramSource = "flowchart LR\n  accTitle: Watering plan\n  A[Check soil] --> B[Water]";
  const answer = `Before the chart.\n\n![Weekly visitors](reply-part:chart)\n\nBetween.\n\n\`\`\`mermaid\n${diagramSource}\n\`\`\`\n\nThe logo ![Garden logo](reply-part:logo) inline.\n\nAfter everything.`;
  const model = pdfConversation("Drawn", at, [message([text(answer), ...drawnFiles])]);
  const slice = (width: number, height: number, top = 0) => ({ bytes: stripedPng(width * 2, height * 2, () => false), top, height });
  /** Drawn images, with their top edge from the page's top (PDFKit draws in top-down space). */
  const images = async (bytes: Uint8Array): Promise<Array<{ page: number; width: number; height: number; top: number }>> => {
    const task = getDocument({ data: Uint8Array.from(bytes) }); const document = await task.promise;
    const found: Array<{ page: number; width: number; height: number; top: number }> = [];
    try {
      for (let number = 1; number <= document.numPages; number++) {
        const page = await document.getPage(number); const operators = await page.getOperatorList();
        operators.fnArray.forEach((op: number, index: number) => {
          if (!isPdfImageOperator(op)) return;
          const matrix = operators.argsArray[operators.fnArray.slice(0, index).lastIndexOf(OPS.transform)] as number[];
          found.push({ page: number, width: Math.abs(matrix[0]!), height: Math.abs(matrix[3]!), top: matrix[5]! - Math.abs(matrix[3]!) });
        });
      }
    } finally { await task.destroy(); }
    return found;
  };

  it("places each where the answer puts it, captioned with its title, and draws gathered images after the text", async () => {
    const pictures: PdfPicture[] = [
      { key: "message:reply:chart", kind: "page", width: 640, height: 200, strips: [slice(640, 200)] },
      { key: "0:diagram:0", kind: "diagram", width: 320, height: 120, strips: [slice(320, 120)] },
      { key: "message:reply:logo", kind: "image", width: 200, height: 80, strips: [slice(200, 80)] },
      { key: "message:reply:photo", kind: "image", width: 300, height: 120, strips: [slice(300, 120)] },
    ];
    const bytes = await renderPdfWorker(model, [], new AbortController().signal, undefined, pictures);
    const extracted = await pdfText(bytes);
    const order = ["Before the chart.", "Weekly visitors", "Between.", "Watering plan", "The logo", "Garden logo", "inline.", "After everything.", "patch.webp", "[Attachment: loose.html]"];
    for (let index = 1; index < order.length; index++) expect(extracted.indexOf(order[index - 1]!)).toBeLessThan(extracted.indexOf(order[index]!));
    // A drawn diagram replaces its source; a page's caption is its label, not its file name.
    expect(extracted).not.toMatch(/Check\s+soil/u);
    expect(extracted).not.toContain("visitors.html");
    const drawn = await images(bytes);
    expect(drawn).toHaveLength(4);
    // A page and a diagram take the 640 CSS px column as the text width; images are sized like PNGs.
    const columnScale = (595.28 - 96) / 640;
    expect(drawn[0]!.width).toBeCloseTo(640 * columnScale, 1); expect(drawn[0]!.height).toBeCloseTo(200 * columnScale, 1);
    expect(drawn[1]!.width).toBeCloseTo(320 * columnScale, 1);
    expect(drawn[2]!.width).toBeCloseTo(200, 1); expect(drawn[3]!.height).toBeCloseTo(120, 1);
  });

  it("keeps a diagram it could not draw as its code, and names each page or image it could not draw", async () => {
    const reasons = ["no-browser", "timeout", "failed", "limit", "unavailable"] as const;
    for (const failure of reasons) {
      const extracted = await pdfText(await renderPdf(model, [], [
        { key: "message:reply:chart", kind: "page", failure },
        { key: "0:diagram:0", kind: "diagram", failure },
        { key: "message:reply:logo", kind: "image", failure },
      ]));
      expect(extracted).toMatch(/Check\s+soil/u);
      expect(extracted).toContain({
        "no-browser": "[Page not drawn: Weekly visitors]",
        timeout: "[Page not drawn: Weekly visitors — it took too long to draw]",
        failed: "[Page not drawn: Weekly visitors — it could not be drawn]",
        limit: "[Page not drawn: Weekly visitors — the export's limit for drawn pictures was reached]",
        unavailable: "[Page unavailable: Weekly visitors]",
      }[failure]);
      expect(extracted).toContain({
        "no-browser": "[Image not drawn: Garden logo]",
        timeout: "[Image not drawn: Garden logo — it took too long to draw]",
        failed: "[Image not drawn: Garden logo — it could not be drawn]",
        limit: "[Image not drawn: Garden logo — the export's limit for drawn pictures was reached]",
        unavailable: "[Image unavailable: Garden logo]",
      }[failure]);
      // Without a browser the reason is said once, under the export date, and only then.
      const reason = "Pages, diagrams and images are not drawn: that needs Chrome, Chromium or Edge on the console's computer.";
      expect(extracted.split(reason)).toHaveLength(failure === "no-browser" ? 2 : 1);
      if (failure === "no-browser") {
        expect(extracted.indexOf("Exported")).toBeLessThan(extracted.indexOf(reason));
        expect(extracted.indexOf(reason)).toBeLessThan(extracted.indexOf("Before the chart."));
        expect(extracted).toContain("[Image not drawn: Garden logo]");
      }
    }
    expect(await pdfText(await renderPdf(model))).not.toContain("needs Chrome");
    // A corrupt drawing is named too, never drawn half.
    const corrupt = await pdfText(await renderPdf(model, [], [{ key: "message:reply:chart", kind: "page", width: 640, height: 10, strips: [{ bytes: Buffer.from("not a png"), top: 0, height: 10 }] }]));
    expect(corrupt).toContain("[Page not drawn: Weekly visitors — it could not be drawn]");
  });

  it("starts a tall page in the space left, breaks it on quiet rows where each PDF page ends, and embeds each strip once", async () => {
    const tall = pdfConversation("Tall", at, [message([text("Intro line.\n\n![Every bed](reply-part:chart)\n\nAfter the page."), drawnFiles[0]!])]);
    // 2,500 CSS px in two strips that overlap by 2 px; a quiet gap every 100 px.
    const quiet = Array.from({ length: 25 }, (_, index) => [index * 100 + 80, index * 100 + 100] as const);
    const bytes = await renderPdf(tall, [], [{ key: "message:reply:chart", kind: "page", width: 640, height: 2_500, quiet,
      strips: [slice(640, 1_502, 0), slice(640, 1_000, 1_500)] }]);
    const drawn = await images(bytes);
    const columnScale = (595.28 - 96) / 640;
    // The first part is on the first PDF page, under the intro: no half-empty page.
    expect(drawn[0]!.page).toBe(1);
    expect(drawn[0]!.top).toBeGreaterThan(100);
    expect(drawn.every((image) => Math.abs(image.width - 640 * columnScale) < 0.01)).toBe(true);
    // Each strip is one image object in the file, however many pieces draw it.
    expect(bytes.toString("latin1").match(/\/Subtype \/Image/gu)).toHaveLength(2);
    expect(new Set(drawn.map((image) => image.page)).size).toBeGreaterThanOrEqual(3);
    const extracted = await pdfText(bytes);
    expect(extracted).not.toContain("the rest of this page");
    expect(extracted.indexOf("Intro line.")).toBeLessThan(extracted.indexOf("Every bed"));
    expect(extracted.indexOf("Every bed")).toBeLessThan(extracted.indexOf("After the page."));
  });

  it("chooses each break in the middle of the lowest quiet run that fits, and a new page only when little is left", () => {
    const scale = 0.78; const pageSpace = 745.89;
    const quiet = Array.from({ length: 40 }, (_, index) => [index * 100 + 80, index * 100 + 100] as const);
    const pieces = pdfDrawingPieces({ total: 4_000, scale, quiet, space: 400, pageSpace, tail: 20, flows: true });
    // Starts here: 400 pt hold 512 CSS px, so the break is in the gap at 480-500.
    expect(pieces[0]).toEqual({ from: 0, to: 490, newPage: false });
    for (const piece of pieces.slice(1)) {
      expect(piece.newPage).toBe(true);
      expect((piece.to - piece.from) * scale).toBeLessThanOrEqual(pageSpace);
    }
    for (const piece of pieces.slice(0, -1)) expect(piece.to % 100).toBe(90);
    expect(pieces.at(-1)!.to).toBe(4_000);
    // Near the end of the paper the widest quiet run wins: between two blocks, not under a heading.
    const rows = [[850, 858], [880, 904], [930, 938]] as const;
    expect(pdfDrawingPieces({ total: 4_000, scale, quiet: rows, space: pageSpace, pageSpace, tail: 20, flows: true })[0])
      .toEqual({ from: 0, to: 892, newPage: false });
    // Less than a fifth of a page left: the page starts on the next one.
    expect(pdfDrawingPieces({ total: 4_000, scale, quiet, space: 100, pageSpace, tail: 20, flows: true })[0]!.newPage).toBe(true);
    // No quiet run in the space left: next page; none on a whole page: break where the paper ends.
    expect(pdfDrawingPieces({ total: 4_000, scale, quiet: [], space: 500, pageSpace, tail: 20, flows: true })[0])
      .toEqual({ from: 0, to: Math.floor(pageSpace / scale), newPage: true });
    // A drawing that fits a fresh page but not here moves there whole, like a picture.
    expect(pdfDrawingPieces({ total: 900, scale, quiet, space: 300, pageSpace, tail: 20, flows: true })).toEqual([{ from: 0, to: 900, newPage: true }]);
    expect(pdfDrawingPieces({ total: 500, scale, quiet, space: 300, pageSpace, tail: 20, flows: false })).toEqual([{ from: 0, to: 500, newPage: true }]);
    expect(pdfDrawingPieces({ total: 200, scale, quiet, space: 300, pageSpace, tail: 20, flows: true })).toEqual([{ from: 0, to: 200, newPage: false }]);
    // The rest fits but its caption does not: a short last part moves on with the caption,
    // never just the quiet rows the page ends with; a long one stays and the caption follows alone.
    const below = (total: number) => quiet.filter(([start]) => start < total);
    expect(pdfDrawingPieces({ total: 950, scale, quiet: below(950), space: pageSpace, pageSpace, tail: 20, flows: true }))
      .toEqual([{ from: 0, to: 890, newPage: false }, { from: 890, to: 950, newPage: true }]);
    expect(pdfDrawingPieces({ total: 950, scale, quiet: [...below(950), [930, 950]], space: pageSpace, pageSpace, tail: 20, flows: true }))
      .toEqual([{ from: 0, to: 890, newPage: false }, { from: 890, to: 950, newPage: true }]);
    expect(pdfDrawingPieces({ total: 950, scale, quiet: [[100, 120]], space: pageSpace, pageSpace, tail: 20, flows: true }))
      .toEqual([{ from: 0, to: 950, newPage: false }]);
  });

  it("says where a page past 16,000 px stops", async () => {
    const tall = pdfConversation("Tall", at, [message([text("![Every bed](reply-part:chart)"), drawnFiles[0]!])]);
    const extracted = await pdfText(await renderPdf(tall, [], [{ key: "message:reply:chart", kind: "page", width: 640, height: 1_200, cut: true,
      quiet: [[580, 600]], strips: [slice(640, 1_200)] }]));
    expect(extracted).toContain("Shown to its first 16,000 px; the rest of this page is not in the PDF.");
    expect(extracted.indexOf("the rest of this page")).toBeLessThan(extracted.indexOf("Every bed"));
  });

  it("keeps the usual gap between words and a picture in the same paragraph", async () => {
    const words = pdfConversation("Gap", at, [message([text("The logo: ![Garden logo](reply-part:logo)"), drawnFiles[1]!])]);
    const bytes = await renderPdf(words, [], [{ key: "message:reply:logo", kind: "image", width: 200, height: 80, strips: [slice(200, 80)] }]);
    const task = getDocument({ data: Uint8Array.from(bytes) }); const document = await task.promise;
    try {
      const page = await document.getPage(1); const height = page.getViewport({ scale: 1 }).height;
      const label = (await page.getTextContent()).items.find((item) => "str" in item && item.str.startsWith("The logo"));
      const bottomOfWords = height - (label && "transform" in label ? label.transform[5] as number : 0);
      const [picture] = await images(bytes);
      // Baseline to picture: at least the 0.6-line gap pictures get from text elsewhere.
      expect(picture!.top - bottomOfWords).toBeGreaterThanOrEqual(8);
    } finally { await task.destroy(); }
  });
});
