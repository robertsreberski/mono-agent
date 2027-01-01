import { parentPort, workerData } from "node:worker_threads";
import { pdfDrawPlan, type PdfConversation, type PdfImage, type PdfPicture } from "./pdf-model.js";
import { WebConsoleError } from "./errors.js";

/** Lists what a browser must draw, or renders the document: both read the whole Markdown, so neither runs on the server's thread. */
const input = workerData as { plan: true; conversation: PdfConversation }
  | { plan?: undefined; conversation: PdfConversation; images: PdfImage[]; pictures?: PdfPicture[] };
// Outside the catch: a broken installation reaches the server's log as the import error it is.
const renderer = input.plan ? undefined : await import("./pdf-renderer.js");
try {
  if (input.plan) parentPort!.postMessage({ plan: pdfDrawPlan(input.conversation) });
  else {
    const bytes = await renderer!.renderPdf(input.conversation, input.images, input.pictures ?? []);
    const data = Uint8Array.from(bytes);
    parentPort!.postMessage({ bytes: data }, [data.buffer]);
  }
} catch (error) {
  parentPort!.postMessage({ error: error instanceof WebConsoleError ? error.code : "pdf_render_failed" });
}
