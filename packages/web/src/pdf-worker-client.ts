import { Worker } from "node:worker_threads";
import { statSync } from "node:fs";
import { PDF_LIMITS, pdfTooLarge, type PdfConversation, type PdfDrawItem, type PdfImage, type PdfPicture } from "./pdf-model.js";
import { WebConsoleError } from "./errors.js";

type Logger = { error?(message: string, metadata?: Readonly<Record<string, unknown>>): void };
type WorkerMessage = { readonly bytes?: Uint8Array; readonly plan?: PdfDrawItem[]; readonly error?: string };

export function renderPdfWorker(
  conversation: PdfConversation,
  images: readonly PdfImage[],
  signal: AbortSignal,
  logger?: Logger,
  pictures: readonly PdfPicture[] = [],
): Promise<Buffer> {
  return runPdfWorker({ conversation, images, pictures }, signal, logger, ({ bytes }) =>
    bytes instanceof Uint8Array && bytes.length <= PDF_LIMITS.outputBytes ? Buffer.from(bytes) : undefined);
}

/** `pdfDrawPlan` under the worker's limits: a hostile message cannot hold up the server while it is parsed. */
export function planPdfWorker(conversation: PdfConversation, signal: AbortSignal, logger?: Logger): Promise<PdfDrawItem[]> {
  return runPdfWorker({ plan: true, conversation }, signal, logger, ({ plan }) => Array.isArray(plan) ? plan : undefined);
}

async function runPdfWorker<T>(
  workerData: Readonly<Record<string, unknown>>,
  signal: AbortSignal,
  logger: Logger | undefined,
  result: (message: WorkerMessage) => T | undefined,
): Promise<T> {
  signal.throwIfAborted();
  const url = import.meta.url.endsWith(".ts") ? new URL("../dist/pdf-render-worker.js", import.meta.url)
    : new URL("./pdf-render-worker.js", import.meta.url);
  if (import.meta.url.endsWith(".ts")) {
    for (const name of ["pdf-render-worker", "pdf-renderer", "pdf-model", "diagram-title"]) {
      if (statSync(new URL(`./${name}.ts`, import.meta.url)).mtimeMs > statSync(new URL(`../dist/${name}.js`, import.meta.url)).mtimeMs) {
        throw new Error("Build @mono-agent/web before testing its PDF worker.");
      }
    }
  }
  const worker = new Worker(url, { workerData,
    resourceLimits: { maxOldGenerationSizeMb: 192, stackSizeMb: 4 }, execArgv: [] });
  // Diagnostics must never prevent settlement or worker termination.
  const log = (message: string, metadata: Readonly<Record<string, unknown>>): void => {
    try { logger?.error?.(message, metadata); } catch { /* ignore logger failures */ }
  };
  try {
    return await new Promise<T>((resolve, reject) => {
      let settled = false;
      const cleanup = (): boolean => {
        if (settled) return false;
        settled = true;
        signal.removeEventListener("abort", abort);
        return true;
      };
      const abort = (): void => { if (cleanup()) reject(signal.reason); };
      signal.addEventListener("abort", abort, { once: true });
      worker.once("message", (message: WorkerMessage) => {
        if (!cleanup()) return;
        const value = result(message);
        if (message.error === "pdf_too_large") reject(pdfTooLarge());
        else if (value === undefined) {
          log("PDF worker failed.", { code: message.error ?? "invalid_worker_response" });
          reject(new WebConsoleError("pdf_render_failed", "PDF export failed. Try again.", 500));
        } else resolve(value);
      });
      worker.once("error", (error: NodeJS.ErrnoException) => {
        if (!cleanup()) return;
        // Server-only diagnostics: never log workerData, images or transcript.
        log("PDF worker failed.", { error: error.message, code: error.code });
        reject(new WebConsoleError("pdf_render_failed", "PDF export failed. Try again.", 500));
      });
      worker.once("exit", (code) => {
        if (!cleanup()) return;
        log("PDF worker exited before producing a result.", { code });
        reject(new WebConsoleError("pdf_render_failed", "PDF export failed. Try again.", 500));
      });
    });
  } finally { await worker.terminate(); }
}
