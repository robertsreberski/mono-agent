import type { PDFDocumentProxy, PDFPageProxy } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";

/**
 * Opens and draws PDFs with pdf.js, in the console's own canvas.
 *
 * pdf.js is imported on first use, so a console that never shows a PDF never
 * downloads it. Its code, its worker and the data it fetches while drawing
 * (character maps, standard fonts, the JPEG 2000 and JBIG2 decoders) are built
 * into `assets/pdf/`, kept out of the service worker's precache and cached on
 * first use under {@link PDF_RENDERER_CACHE} (`vite.config.ts`,
 * `pdf-assets.ts`). Nothing is fetched from anywhere else.
 *
 * The console's policy allows neither WebAssembly nor `eval`, so pdf.js uses
 * its JavaScript decoders and draws without colour management for ICC
 * profiles. PDF scripts never run: the scripting sandbox is never loaded and no
 * form or annotation layer is drawn.
 */

/** The service worker's runtime cache for pdf.js. Same name as in `vite.config.ts`. */
export const PDF_RENDERER_CACHE = "pdf-renderer";

export type PdfDocument = PDFDocumentProxy;
export type PdfPage = PDFPageProxy;
type PdfJs = typeof import("pdfjs-dist");

let library: Promise<PdfJs> | undefined;
let worker: InstanceType<PdfJs["PDFWorker"]> | undefined;

/** pdf.js itself, imported once. A failed import is tried again next time. */
export function loadPdfJs(): Promise<PdfJs> {
  library ??= import("pdfjs-dist").then((lib) => {
    lib.GlobalWorkerOptions.workerSrc = workerUrl;
    return lib;
  }, (error: unknown) => {
    library = undefined;
    throw error;
  });
  return library;
}

/** Where pdf.js finds its data: the same folder `pdf-assets.ts` builds. */
const dataUrl = (version: string): string => new URL(`/assets/pdf/${version}/`, window.location.origin).href;

/**
 * Opens a PDF from its bytes. Rejects for a locked or damaged file and when
 * pdf.js or its worker cannot be loaded; the caller shows the plain file then.
 * One worker serves every document, and the caller destroys the document.
 */
export async function openPdf(bytes: Blob, signal?: AbortSignal): Promise<PdfDocument> {
  const lib = await loadPdfJs();
  signal?.throwIfAborted();
  const data = new Uint8Array(await bytes.arrayBuffer());
  signal?.throwIfAborted();
  worker ??= new lib.PDFWorker();
  const base = dataUrl(lib.version);
  const task = lib.getDocument({
    data,
    worker,
    cMapUrl: `${base}cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${base}standard_fonts/`,
    wasmUrl: `${base}wasm/`,
    useWasm: false,
    enableXfa: false,
    verbosity: lib.VerbosityLevel.ERRORS,
  });
  const abort = () => { void task.destroy(); };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    return await task.promise;
  } catch (error) {
    void task.destroy();
    // A worker that never started (its script could not be loaded) is started
    // afresh next time. One that did serves every other PDF on the page still.
    const failed = worker;
    if (failed !== undefined && await failed.promise.then(() => false, () => true)) {
      failed.destroy();
      if (worker === failed) worker = undefined;
    }
    throw error;
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}

/** A page's size in CSS pixels at 100%, after its own rotation. */
export function pageSize(page: PdfPage): { readonly width: number; readonly height: number } {
  const { width, height } = page.getViewport({ scale: 1 });
  return { width, height };
}

/**
 * The most device pixels one page is drawn with. A phone's canvas memory is
 * the limit that matters: iOS refuses canvases much past 16 million pixels.
 */
const MAX_CANVAS_PIXELS = 8 * 1024 * 1024;

/** Draws `page` `cssWidth` CSS pixels wide into `canvas`, sharp on this screen. */
export function drawPage(page: PdfPage, canvas: HTMLCanvasElement, cssWidth: number) {
  const base = page.getViewport({ scale: 1 });
  const viewport = page.getViewport({ scale: cssWidth / base.width });
  const wanted = Math.min(3, window.devicePixelRatio || 1);
  const ratio = Math.min(wanted, Math.sqrt(MAX_CANVAS_PIXELS / (viewport.width * viewport.height)));
  canvas.width = Math.max(1, Math.floor(viewport.width * ratio));
  canvas.height = Math.max(1, Math.floor(viewport.height * ratio));
  const task = page.render({
    canvas,
    viewport,
    ...(ratio === 1 ? {} : { transform: [ratio, 0, 0, ratio, 0, 0] }),
  });
  return { task, viewport };
}

export interface FirstPage {
  /** Page 1 as a PNG. */
  readonly image: Blob;
  /** Page 1's own size, for its proportions. */
  readonly width: number;
  readonly height: number;
  readonly pages: number;
}

/** Page 1 of a PDF as a picture `cssWidth` wide, and how many pages there are. */
export async function drawFirstPage(bytes: Blob, cssWidth: number, signal?: AbortSignal): Promise<FirstPage> {
  const document = await openPdf(bytes, signal);
  try {
    const page = await document.getPage(1);
    signal?.throwIfAborted();
    const canvas = window.document.createElement("canvas");
    const { task } = drawPage(page, canvas, cssWidth);
    const abort = () => task.cancel();
    signal?.addEventListener("abort", abort, { once: true });
    try {
      await task.promise;
    } finally {
      signal?.removeEventListener("abort", abort);
    }
    const image = await new Promise<Blob>((resolve, reject) => canvas.toBlob(
      (blob) => blob === null ? reject(new Error("Page 1 could not be drawn.")) : resolve(blob),
      "image/png",
    ));
    canvas.width = 0;
    canvas.height = 0;
    return { image, ...pageSize(page), pages: document.numPages };
  } finally {
    void document.loadingTask.destroy();
  }
}
