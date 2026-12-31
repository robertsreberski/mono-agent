import type { RenderTask, TextLayer } from "pdfjs-dist";
import { type CSSProperties, type ReactNode, type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";

import { useDataMode } from "../data-mode";
import { figureSize, rememberFigureSize } from "../figure-sizes";
import { drawFirstPage, drawPage, loadPdfJs, openPdf, pageSize, type PdfDocument, type PdfPage } from "../pdf-reader";
import type { MessagePart } from "../types";
import { Icon } from "./Icon";
import {
  acquireReplyImageBlob,
  hasReplyImageBlob,
  publishReplyImageBlob,
  releaseReplyImageBlob,
} from "./reply-image-cache";
import { downloadLabel, FileCard, useReplyAttachment } from "./ReplyParts";
import { VisualSheet } from "./VisualDialog";
import "./reply-pdf.css";

type ReplyAttachmentPart = Extract<MessagePart, { readonly type: "attachment" }>;

/** One PDF, wherever its bytes come from: an agent's reply file or a person's upload. */
export interface PdfSource {
  /** The content's identity, under which its page count and proportions are remembered. */
  readonly key: string;
  readonly title: string;
  /** The file name. */
  readonly name: string;
  readonly sizeBytes: number | undefined;
  readonly read: (signal: AbortSignal) => Promise<Blob>;
}

/** How a PDF is downloaded: a plain link to the console's own copy, or the reply file's download. */
export type PdfDownload =
  | { readonly kind: "link"; readonly href: string }
  | { readonly kind: "action"; readonly start: () => void; readonly busy: boolean; readonly label: string };

/** How wide page 1 is drawn for the card, in CSS pixels; the card shows it at up to this width. */
const PREVIEW_WIDTH = 140;
/** A page shape to hold until the real one is known: A4 portrait. */
const DEFAULT_RATIO = "210 / 297";
const PREVIEW_PRELOAD_MARGIN = "600px";

/** `7 KB`, `1.4 MB`, as the card names a size. */
export const pdfSizeLabel = (size: number): string => {
  if (size < 1000) return `${size} B`;
  if (size < 1000 * 1000) return `${Math.round(size / 1000)} KB`;
  return `${(size / (1000 * 1000)).toFixed(1)} MB`;
};

const pagesLabel = (pages: number): string => `${pages} ${pages === 1 ? "page" : "pages"}`;

type Preview = "waiting" | "tap" | "loading" | "ready" | "failed";

/**
 * Page 1 as a picture, bought the way reply pictures are: as it comes within
 * 600px of the screen, or in Lean only when asked. The picture is kept in the
 * shared reply image store, so scrolling away and back draws nothing again.
 */
function usePdfPreview(source: PdfSource, lean: boolean) {
  const imageKey = `pdf-page-1 ${source.key}`;
  const lazy = typeof IntersectionObserver === "function";
  const [wanted, setWanted] = useState(() => hasReplyImageBlob(imageKey) || (!lean && !lazy));
  const [status, setStatus] = useState<Preview>("waiting");
  const [src, setSrc] = useState<string | undefined>(undefined);
  const holderRef = useRef<HTMLElement>(null);
  const readRef = useRef(source.read);
  readRef.current = source.read;

  useEffect(() => {
    if (wanted || lean || !lazy) return undefined;
    const holder = holderRef.current;
    if (holder === null) return undefined;
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      setWanted(true);
    }, { rootMargin: PREVIEW_PRELOAD_MARGIN });
    observer.observe(holder);
    return () => observer.disconnect();
  }, [lazy, lean, wanted]);

  useEffect(() => {
    if (!wanted) return undefined;
    const shared = acquireReplyImageBlob(imageKey);
    if (shared !== undefined) {
      setSrc(shared);
      setStatus("ready");
      return () => releaseReplyImageBlob(imageKey);
    }
    const controller = new AbortController();
    let held = false;
    setStatus("loading");
    void (async () => {
      try {
        const bytes = await readRef.current(controller.signal);
        const page = await drawFirstPage(bytes, PREVIEW_WIDTH, controller.signal);
        if (controller.signal.aborted) return;
        rememberFigureSize(source.key, { width: page.width, height: page.height, pages: page.pages });
        setSrc(publishReplyImageBlob(imageKey, page.image));
        held = true;
        setStatus("ready");
      } catch {
        if (!controller.signal.aborted) setStatus("failed");
      }
    })();
    return () => {
      controller.abort();
      if (held) releaseReplyImageBlob(imageKey);
    };
  }, [imageKey, source.key, wanted]);

  return {
    status: !wanted && lean ? "tap" as const : status,
    src,
    holderRef,
    request: () => setWanted(true),
  };
}

function DownloadControl({ download, name, className, icon = false }: {
  readonly download: PdfDownload;
  readonly name: string;
  readonly className: string;
  readonly icon?: boolean;
}) {
  const label = download.kind === "link" ? "Download" : download.label;
  const content = icon
    ? <Icon name="download" size={17} />
    : <>{label}<span className="sr-only"> {name}</span></>;
  return download.kind === "link"
    ? <a className={className} href={download.href} download={name} {...(icon ? { "aria-label": `Download ${name}` } : {})}>{content}</a>
    : (
      <button
        type="button"
        className={className}
        disabled={download.busy}
        onClick={download.start}
        {...(icon ? { "aria-label": `${label} ${name}` } : {})}
      >{content}</button>
    );
}

/**
 * A PDF on a line of its own, below an answer, or sent by a person: page 1 in
 * its own proportions, the title, the file name, `PDF · 12 pages · 7 KB`, Open
 * and Download. A PDF that cannot be drawn is the plain file it was before.
 */
export function PdfCard({
  source,
  download,
  fallback,
  status,
}: {
  readonly source: PdfSource;
  readonly download: PdfDownload;
  /** What shows when the PDF cannot be drawn: the plain card or chip. */
  readonly fallback: ReactNode;
  /** A download's progress or failure, told beneath the buttons. */
  readonly status?: ReactNode;
}) {
  const lean = useDataMode() === "lean";
  // Page 1 and the reader read the bytes once between them.
  const read = useSharedRead(source.read);
  const shared = { ...source, read };
  const preview = usePdfPreview(shared, lean);
  const [reading, setReading] = useState(false);
  const [readerFailed, setReaderFailed] = useState(false);
  const openRef = useRef<HTMLButtonElement>(null);
  const slotRef = useRef<HTMLDivElement>(null);
  const failed = preview.status === "failed" || readerFailed;
  const remembered = figureSize(source.key);

  const open = () => {
    // Opening buys the bytes, so it also counts as the tap Lean waits for.
    preview.request();
    setReading(true);
  };
  const close = () => {
    setReading(false);
    // The card became the plain file while the reader was open: focus goes to its first control.
    if (failed) window.setTimeout(() => slotRef.current?.querySelector<HTMLElement>("button, a")?.focus(), 0);
  };

  const meta = ["PDF", remembered?.pages === undefined ? undefined : pagesLabel(remembered.pages),
    source.sizeBytes === undefined ? undefined : pdfSizeLabel(source.sizeBytes)].filter(Boolean).join(" · ");
  const ratio = remembered === undefined ? DEFAULT_RATIO : `${remembered.width} / ${remembered.height}`;
  const pageStyle = { aspectRatio: ratio } as CSSProperties;

  let page: ReactNode;
  if (preview.status === "tap") {
    page = (
      <button
        type="button"
        className="pdf-card-page is-tap"
        style={pageStyle}
        onClick={preview.request}
        aria-label={`Show page 1 of ${source.title}${source.sizeBytes === undefined ? "" : `, ${pdfSizeLabel(source.sizeBytes)}`}`}
      >
        <span aria-hidden="true">Show page 1</span>
        {source.sizeBytes !== undefined && <span className="pdf-card-page-size" aria-hidden="true">{pdfSizeLabel(source.sizeBytes)}</span>}
      </button>
    );
  } else if (preview.status === "ready" && preview.src !== undefined) {
    // A second way into the reader for a pointer; Open is the one for a keyboard.
    page = (
      <div className="pdf-card-page" style={pageStyle} onClick={open}>
        <img src={preview.src} alt={`Page 1 of ${source.title}`} />
      </div>
    );
  } else {
    page = (
      <div
        ref={preview.holderRef as RefObject<HTMLDivElement | null>}
        className="pdf-card-page is-loading"
        style={pageStyle}
        role="img"
        aria-busy="true"
        aria-label={`Loading page 1 of ${source.title}`}
      />
    );
  }

  return (
    <div ref={slotRef} className="pdf-slot">
      {failed ? fallback : (
        <section className="pdf-card" aria-label={`PDF: ${source.name}`}>
          {page}
          <div className="pdf-card-copy">
            <strong className="pdf-card-title">{source.title}</strong>
            {source.title !== source.name && <span className="pdf-card-name">{source.name}</span>}
            <span className="pdf-card-meta">{meta}</span>
            <span className="pdf-card-actions">
              <button ref={openRef} type="button" className="pdf-card-button is-primary" onClick={open}>
                Open<span className="sr-only"> {source.title}</span>
              </button>
              <DownloadControl download={download} name={source.name} className="pdf-card-button" />
            </span>
            {status}
          </div>
        </section>
      )}
      {reading && (
        <PdfReader
          source={shared}
          download={download}
          onClose={close}
          onFailed={() => setReaderFailed(true)}
          returnFocus={openRef}
        />
      )}
    </div>
  );
}

interface SharedRead {
  readonly promise: Promise<Blob>;
  readonly controller: AbortController;
  waiters: number;
}

/**
 * One read of the bytes at a time for everyone asking: a second caller joins
 * the read in flight. Each caller's signal only withdraws that caller; the read
 * is abandoned when the last one leaves.
 */
function useSharedRead(read: PdfSource["read"]): PdfSource["read"] {
  const readRef = useRef(read);
  readRef.current = read;
  const flightRef = useRef<SharedRead | undefined>(undefined);
  const [shared] = useState(() => (signal: AbortSignal): Promise<Blob> => {
    let flight = flightRef.current;
    if (flight === undefined) {
      const controller = new AbortController();
      const started: SharedRead = { promise: readRef.current(controller.signal), controller, waiters: 0 };
      const settle = () => { if (flightRef.current === started) flightRef.current = undefined; };
      started.promise.then(settle, settle);
      flightRef.current = started;
      flight = started;
    }
    const joined = flight;
    joined.waiters += 1;
    return new Promise<Blob>((resolve, reject) => {
      const leave = () => {
        joined.waiters -= 1;
        if (joined.waiters === 0) {
          if (flightRef.current === joined) flightRef.current = undefined;
          joined.controller.abort();
        }
        reject(signal.reason);
      };
      if (signal.aborted) {
        leave();
        return;
      }
      signal.addEventListener("abort", leave, { once: true });
      joined.promise.then(
        (blob) => { signal.removeEventListener("abort", leave); resolve(blob); },
        (error: unknown) => { signal.removeEventListener("abort", leave); reject(error); },
      );
    });
  });
  return shared;
}

/** A PDF inside a sentence or a table cell: a chip that opens the reader. */
export function PdfChip({ source, download }: { readonly source: PdfSource; readonly download: PdfDownload }) {
  const chipRef = useRef<HTMLButtonElement>(null);
  const [reading, setReading] = useState(false);
  return (
    <>
      <button ref={chipRef} type="button" className="reply-chip" onClick={() => setReading(true)}>
        <Icon name="file" size={13} /><span>{source.title}</span>
        <span className="sr-only">, open PDF</span>
      </button>
      {reading && <PdfReader source={source} download={download} onClose={() => setReading(false)} returnFocus={chipRef} />}
    </>
  );
}

/** Zoom steps, as multiples of the page fitted to the width. */
export const PDF_ZOOMS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3] as const;
const FIT = PDF_ZOOMS.indexOf(1);
/**
 * Pages within this margin of the view are drawn; the rest are released, so a
 * long PDF holds only a few drawn pages however far it is read.
 */
export const PDF_NEAR_MARGIN = "150% 100%";

interface Size { readonly width: number; readonly height: number }

type ReaderState =
  | { readonly status: "loading" }
  | { readonly status: "failed" }
  | { readonly status: "ready"; readonly pdf: PdfDocument; readonly sizes: readonly Size[] };

/**
 * The PDF reader: every page below the one before, fitted to the width, in the
 * visual dialog's sheet (full screen on a phone). Pages near the view are
 * drawn, each with pdf.js's own text layer for selection and screen readers;
 * pages far away are released.
 */
export function PdfReader({
  source,
  download,
  onClose,
  onFailed,
  returnFocus,
}: {
  readonly source: PdfSource;
  readonly download: PdfDownload;
  readonly onClose: () => void;
  readonly onFailed?: () => void;
  readonly returnFocus: RefObject<HTMLElement | null>;
}) {
  const [state, setState] = useState<ReaderState>({ status: "loading" });
  const [zoom, setZoom] = useState(FIT);
  const [current, setCurrent] = useState(1);
  const bodyRef = useRef<HTMLDivElement>(null);
  const readRef = useRef(source.read);
  readRef.current = source.read;
  const onFailedRef = useRef(onFailed);
  onFailedRef.current = onFailed;

  useEffect(() => {
    const controller = new AbortController();
    let opened: PdfDocument | undefined;
    void (async () => {
      try {
        const bytes = await readRef.current(controller.signal);
        opened = await openPdf(bytes, controller.signal);
        const document = opened;
        const first = pageSize(await document.getPage(1));
        if (controller.signal.aborted) return;
        const sizes: Size[] = Array.from({ length: document.numPages }, () => first);
        setState({ status: "ready", pdf: document, sizes: [...sizes] });
        // Every page's own shape, in the background, so a landscape page has
        // its place before it is reached.
        for (let index = 1; index < document.numPages; index += 1) {
          try {
            sizes[index] = pageSize(await document.getPage(index + 1));
          } catch {
            // A page that cannot be read keeps the first page's shape; the rest still open.
          }
          if (controller.signal.aborted) return;
          if (index % 25 === 0 || index === document.numPages - 1) {
            const known = [...sizes];
            setState((previous) => previous.status === "ready" && previous.pdf === document ? { ...previous, sizes: known } : previous);
          }
        }
      } catch {
        if (controller.signal.aborted) return;
        setState({ status: "failed" });
        onFailedRef.current?.();
      }
    })();
    return () => {
      controller.abort();
      void opened?.loadingTask.destroy();
    };
  }, []);

  const total = state.status === "ready" ? state.sizes.length : undefined;

  return (
    <VisualSheet
      title={source.title}
      label={source.title}
      className="is-reader"
      bodyClassName="pdf-reader-body"
      bodyRef={bodyRef}
      bodyLabel={`Pages of ${source.title}`}
      initialFocus={bodyRef}
      onClose={onClose}
      returnFocus={returnFocus}
      actions={(
        <span className="pdf-reader-actions">
          {total !== undefined && <span className="pdf-reader-position" aria-label={`Page ${current} of ${total}`}>{current} / {total}</span>}
          <button type="button" className="icon-button" aria-label="Zoom out" disabled={total === undefined || zoom === 0} onClick={() => setZoom((value) => Math.max(0, value - 1))}>
            <Icon name="zoom-out" size={17} />
          </button>
          <button type="button" className="icon-button" aria-label="Zoom in" disabled={total === undefined || zoom === PDF_ZOOMS.length - 1} onClick={() => setZoom((value) => Math.min(PDF_ZOOMS.length - 1, value + 1))}>
            <Icon name="zoom-in" size={17} />
          </button>
          <DownloadControl download={download} name={source.name} className="icon-button" icon />
        </span>
      )}
    >
      {state.status === "loading" && <p className="visual-dialog-status" role="status">Opening the PDF…</p>}
      {state.status === "failed" && (
        <p className="reply-diagram-note pdf-reader-failed" role="alert">
          <Icon name="alert" size={14} />
          <span>Couldn’t open this PDF.</span>
          <DownloadControl download={download} name={source.name} className="pdf-reader-download" />
        </p>
      )}
      {state.status === "ready" && (
        <ReaderPages body={bodyRef} pdf={state.pdf} sizes={state.sizes} zoom={PDF_ZOOMS[zoom]!} onPosition={setCurrent} />
      )}
    </VisualSheet>
  );
}

/**
 * The pages inside the sheet's body, which is what scrolls. Mounted inside it,
 * so the body is there to measure and watch.
 */
function ReaderPages({ body, pdf, sizes, zoom, onPosition }: {
  readonly body: RefObject<HTMLDivElement | null>;
  readonly pdf: PdfDocument;
  readonly sizes: readonly Size[];
  readonly zoom: number;
  readonly onPosition: (page: number) => void;
}) {
  const [fit, setFit] = useState(0);
  const [near, setNear] = useState<ReadonlySet<number>>(() => new Set());
  const pagesRef = useRef<HTMLDivElement>(null);
  /** The page at the top of the view and how far into it, kept as the reader scrolls. */
  const anchorRef = useRef({ page: 1, fraction: 0, scrollTop: 0 });
  const onPositionRef = useRef(onPosition);
  onPositionRef.current = onPosition;

  const pageElements = (): HTMLElement[] => [...(pagesRef.current?.querySelectorAll<HTMLElement>("[data-page]") ?? [])];

  // Fitted to the width the sheet gives the pages.
  useLayoutEffect(() => {
    const element = body.current;
    if (element === null) return undefined;
    const measure = () => {
      const style = getComputedStyle(element);
      setFit(Math.max(0, element.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)));
    };
    measure();
    if (typeof ResizeObserver !== "function") return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [body]);

  const width = Math.floor(fit * zoom);

  // Which pages are near the view.
  useEffect(() => {
    const element = body.current;
    if (element === null || width === 0 || typeof IntersectionObserver !== "function") return undefined;
    const observer = new IntersectionObserver((entries) => {
      setNear((previous) => {
        const next = new Set(previous);
        for (const entry of entries) {
          const number = Number((entry.target as HTMLElement).dataset.page);
          if (entry.isIntersecting) next.add(number);
          else next.delete(number);
        }
        return next;
      });
    }, { root: element, rootMargin: PDF_NEAR_MARGIN });
    for (const page of pageElements()) observer.observe(page);
    return () => observer.disconnect();
  }, [body, pdf, sizes.length, width === 0]);

  // The page at a third of the way down the view is the one being read.
  useEffect(() => {
    const element = body.current;
    if (element === null) return undefined;
    let frame: number | undefined;
    const measure = () => {
      frame = undefined;
      const pages = pageElements();
      if (pages.length === 0) return;
      const probe = element.scrollTop + element.clientHeight / 3;
      let found = pages[0]!;
      for (const page of pages) {
        if (page.offsetTop > probe) break;
        found = page;
      }
      // A zoom keeps the page at the very top in place, which is not always the one being read.
      let top = pages[0]!;
      for (const page of pages) {
        if (page.offsetTop > element.scrollTop) break;
        top = page;
      }
      anchorRef.current = {
        page: Number(top.dataset.page),
        fraction: Math.max(0, (element.scrollTop - top.offsetTop) / Math.max(1, top.offsetHeight)),
        scrollTop: element.scrollTop,
      };
      const end = element.scrollTop + element.clientHeight >= element.scrollHeight - 2;
      onPositionRef.current(end ? pages.length : Number(found.dataset.page));
    };
    const listener = () => { frame ??= window.requestAnimationFrame(measure); };
    element.addEventListener("scroll", listener, { passive: true });
    return () => {
      element.removeEventListener("scroll", listener);
      if (frame !== undefined) window.cancelAnimationFrame(frame);
    };
  }, [body]);

  // After a zoom, a new width or a page's own shape arriving, the same place in
  // the same page is at the top again. The very top stays the very top.
  const laidOutWidth = useRef(0);
  useLayoutEffect(() => {
    const element = body.current;
    if (element === null || width === 0) return;
    const before = laidOutWidth.current;
    laidOutWidth.current = width;
    if (before === 0) return;
    const { page: number, fraction, scrollTop } = anchorRef.current;
    // Scrolled since the place was noted: a shape arriving must not pull the reader back.
    if (before === width && element.scrollTop !== scrollTop) return;
    const page = pageElements()[number - 1];
    if (page === undefined) return;
    if (element.scrollTop > 0) element.scrollTop = page.offsetTop + fraction * page.offsetHeight;
    if (before !== width) element.scrollLeft = Math.max(0, (element.scrollWidth - element.clientWidth) / 2);
  }, [body, sizes, width]);

  if (width === 0) return null;
  return (
    <div ref={pagesRef} className="pdf-pages">
      {sizes.map((size, index) => (
        <PdfPageView
          key={index}
          pdf={pdf}
          number={index + 1}
          width={width}
          height={Math.round(width * size.height / size.width)}
          near={near.has(index + 1)}
        />
      ))}
    </div>
  );
}

/** One page: drawn with its text layer while near the view, an empty sheet of its size otherwise. */
function PdfPageView({ pdf, number, width, height, near }: {
  readonly pdf: PdfDocument;
  readonly number: number;
  readonly width: number;
  readonly height: number;
  readonly near: boolean;
}) {
  const pageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const textRef = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!near) return undefined;
    setFailed(false);
    let cancelled = false;
    let shown = false;
    let page: PdfPage | undefined;
    let render: RenderTask | undefined;
    let text: TextLayer | undefined;
    void (async () => {
      try {
        page = await pdf.getPage(number);
        const canvas = canvasRef.current;
        const container = textRef.current;
        if (cancelled || canvas === null || container === null) return;
        const drawn = drawPage(page, canvas, width);
        render = drawn.task;
        await render.promise;
        if (cancelled) return;
        shown = true;
        pageRef.current?.style.setProperty("--total-scale-factor", String(drawn.viewport.scale * page.userUnit));
        const { TextLayer } = await loadPdfJs();
        if (cancelled) return;
        container.replaceChildren();
        text = new TextLayer({ textContentSource: page.streamTextContent(), container, viewport: drawn.viewport });
        await text.render();
      } catch {
        // Released before it finished is no failure; a page pdf.js cannot draw
        // says so. Without its text layer a drawn page is still the page.
        if (!cancelled && !shown) setFailed(true);
      }
    })();
    return () => {
      cancelled = true;
      render?.cancel();
      text?.cancel();
      const canvas = canvasRef.current;
      if (canvas !== null) {
        canvas.width = 0;
        canvas.height = 0;
      }
      textRef.current?.replaceChildren();
      page?.cleanup();
    };
  }, [near, number, pdf, width]);

  return (
    <div ref={pageRef} className="pdf-page" data-page={number} style={{ width, height }} role="group" aria-label={`Page ${number}`}>
      <canvas ref={canvasRef} width={0} height={0} aria-hidden="true" />
      <div ref={textRef} className="textLayer" />
      {failed && <p className="pdf-page-failed" role="note">Couldn’t draw this page.</p>}
    </div>
  );
}

/**
 * An agent's PDF: the card where the answer places it or below the answer, a
 * chip inside a sentence. Its bytes come from the console's durable copy
 * first, then the authorized read through the agent.
 */
export function ReplyPdf({ part, title, layout }: {
  readonly part: ReplyAttachmentPart;
  readonly title?: string;
  readonly layout: "block" | "compact";
}) {
  const file = useReplyAttachment(part);
  const label = title?.trim() || part.name;
  const compact = layout === "compact";
  if (file.unavailable) {
    return compact
      ? <span className="reply-chip is-quiet" title={file.downloadStatus}><Icon name="file" size={13} /><span>{label}</span></span>
      : <FileCard part={part} file={file} {...(title === undefined ? {} : { title })} />;
  }
  const source: PdfSource = { key: part.integrityId, title: label, name: part.name, sizeBytes: part.sizeBytes, read: file.readBytes };
  const download: PdfDownload = {
    kind: "action",
    start: file.startDownload,
    busy: file.downloadState === "refreshing",
    label: downloadLabel(file.downloadState),
  };
  // Another file in this place is a new card or chip, with nothing carried over.
  const identity = `${part.id} ${part.integrityId}`;
  if (compact) return <PdfChip key={identity} source={source} download={download} />;
  return (
    <PdfCard
      key={identity}
      source={source}
      download={download}
      fallback={<FileCard part={part} file={file} {...(title === undefined ? {} : { title })} />}
      status={(
        <span className="reply-part-status pdf-card-status" role="status" aria-live="polite" aria-atomic="true">
          {file.downloadStatus}
        </span>
      )}
    />
  );
}
