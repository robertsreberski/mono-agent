import { parentPort, workerData } from "node:worker_threads";
import { pdfDrawPlan, type PdfConversation, type PdfImage, type PdfPicture } from "./pdf-model.js";
import { WebConsoleError } from "./errors.js";

/** Lists what a browser must draw, or renders the document: both read the whole Markdown, so neither runs on the server's thread. */
const input = workerData as { plan: true; conversation: PdfConversation }
  | { plan?: undefined; conversation: PdfConversation; images: PdfImage[]; pictures?: PdfPicture[] };
try {
  if (input.plan) parentPort!.postMessage({ plan: pdfDrawPlan(input.conversation) });
  else {
    const { renderPdf } = await import("./pdf-renderer.js");
    const bytes = await renderPdf(input.conversation, input.images, input.pictures ?? []);
    const data = Uint8Array.from(bytes);
    parentPort!.postMessage({ bytes: data }, [data.buffer]);
  }
} catch (error) {
  parentPort!.postMessage({ error: error instanceof WebConsoleError ? error.code : "pdf_render_failed" });
}
