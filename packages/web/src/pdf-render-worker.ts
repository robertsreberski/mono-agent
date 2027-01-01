import { parentPort, workerData } from "node:worker_threads";
import { renderPdf } from "./pdf-renderer.js";
import type { PdfConversation, PdfImage, PdfPicture } from "./pdf-model.js";
import { WebConsoleError } from "./errors.js";

const input = workerData as { conversation: PdfConversation; images: PdfImage[]; pictures?: PdfPicture[] };
try {
  const bytes = await renderPdf(input.conversation, input.images, input.pictures ?? []);
  const data = Uint8Array.from(bytes);
  parentPort!.postMessage({ bytes: data }, [data.buffer]);
} catch (error) {
  parentPort!.postMessage({ error: error instanceof WebConsoleError ? error.code : "pdf_render_failed" });
}
