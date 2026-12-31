import { useAui, useAuiState } from "@assistant-ui/react";
import { type ComponentProps, isValidElement, type ReactNode, useContext, useEffect, useId, useLayoutEffect, useState, useSyncExternalStore } from "react";

import { copyTextWithFallback } from "../clipboard";
import { useDataMode } from "../data-mode";
import { diagramErrorLine, diagramLoadFailed, diagramRendererCached, diagramTheme, renderDiagram } from "../diagram-renderer";
import { Icon } from "./Icon";
import { figureSize, rememberFigureSize } from "../figure-sizes";
import { SHOWN_LENGTH_PROPERTY, WholeTextLength } from "../shown-text";
import { EnsureMessageGallery, useGalleryImage } from "./ImageGallery";
import { ReplyFigure } from "./ReplyFigure";
import { startReplyAttachmentDownload } from "./ReplyParts";

/** The tallest a diagram is drawn in place; the viewer shows it whole. */
const DIAGRAM_MAX_HEIGHT = 560;

interface HastNode {
  readonly type?: string;
  readonly tagName?: string;
  readonly value?: string;
  readonly properties?: { readonly className?: unknown; readonly [SHOWN_LENGTH_PROPERTY]?: unknown };
  readonly children?: readonly HastNode[];
}

const textOf = (node: HastNode): string =>
  node.type === "text" ? node.value ?? "" : (node.children ?? []).map(textOf).join("");

const codeOf = (node: unknown): HastNode | undefined =>
  (node as HastNode | undefined)?.children?.find((child) => child.type === "element");

/** The source of a fenced ```mermaid block, from the `pre` element Markdown made of it. */
export function mermaidSource(node: unknown): string | undefined {
  const code = codeOf(node);
  const classes = code?.tagName === "code" ? code.properties?.className : undefined;
  if (!Array.isArray(classes) || !classes.includes("language-mermaid")) return undefined;
  return textOf(code!).replace(/\n$/u, "");
}

/** The diagram's own title: `accTitle`, else a front-matter `title`. */
export function diagramTitle(code: string): string {
  const accessible = /^\s*accTitle\s*:\s*(.+?)\s*$/mu.exec(code)?.[1];
  const front = /^\s*---\s*\n(?:.*\n)*?\s*title\s*:\s*(.+?)\s*\n(?:.*\n)*?\s*---/u.exec(code)?.[1];
  return accessible ?? front?.replace(/^(["'])(.*)\1$/u, "$2") ?? "Diagram";
}

const fileName = (title: string) =>
  (title.replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/gu, "").toLowerCase() || "diagram").slice(0, 80);

/** A short key for a diagram's source (FNV-1a), to remember its drawn size by. */
const sourceKey = (code: string): string => {
  let hash = 0x811c9dc5;
  for (let index = 0; index < code.length; index += 1) hash = Math.imul(hash ^ code.charCodeAt(index), 0x01000193);
  return `diagram:${(hash >>> 0).toString(16)}:${code.length}`;
};

/** Nothing is drawn while the message is still being written. */
function useMessageRunning(): boolean {
  const aui = useAui();
  const inMessage = aui.message.source !== null;
  const partRunning = useAuiState((state) => state.part.status.type === "running");
  const messageRunning = useAuiState((state) => inMessage && state.message.status?.type === "running");
  return partRunning || messageRunning;
}

const SCHEME_QUERY = "(prefers-color-scheme: dark)";

const subscribeToTheme = (listener: () => void): (() => void) => {
  const scheme = typeof matchMedia === "function" ? matchMedia(SCHEME_QUERY) : undefined;
  scheme?.addEventListener("change", listener);
  const palette = new MutationObserver(listener);
  palette.observe(document.documentElement, { attributes: true, attributeFilter: ["data-console-theme"] });
  return () => {
    scheme?.removeEventListener("change", listener);
    palette.disconnect();
  };
};

/** Changes whenever the console's palette or scheme does, so a drawing can be redone in it. */
const themeSnapshot = (): string =>
  `${document.documentElement.dataset.consoleTheme ?? ""}:${typeof matchMedia === "function" && matchMedia(SCHEME_QUERY).matches}`;

type Drawing =
  | { readonly status: "drawing" }
  | { readonly status: "drawn"; readonly svg: string; readonly width: number; readonly height: number }
  | { readonly status: "failed"; readonly reason: string }
  | { readonly status: "unloaded" };

/** A gantt chart is laid out for the width it is shown in, so it is redrawn when that changes. */
const GANTT = /^\s*gantt\b/mu;

function DiagramNote({ children, action }: { readonly children: ReactNode; readonly action?: ReactNode }) {
  return (
    <div className="reply-diagram-note">
      <Icon name="alert" size={14} />
      <span>{children}</span>
      {action}
    </div>
  );
}

/** The width of the column the diagram is shown in, once it has one. */
function useSlotWidth(): [(element: HTMLDivElement | null) => void, number | undefined] {
  const [slot, setSlot] = useState<HTMLDivElement | null>(null);
  const [width, setWidth] = useState<number | undefined>(undefined);
  useLayoutEffect(() => {
    if (slot === null) return undefined;
    const measure = () => setWidth(slot.clientWidth > 0 ? slot.clientWidth : undefined);
    measure();
    if (typeof ResizeObserver !== "function") return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(slot);
    return () => observer.disconnect();
  }, [slot]);
  return [setSlot, width];
}

/**
 * A Mermaid block in a finished reply, drawn as a picture in the console's
 * colours. Until it is drawn, and whenever it cannot be, the source stays on
 * screen as the code block it was written as.
 *
 * Outside a message (a carried branch summary, a system message) it brings its
 * own viewer, as tool images do.
 */
export function ReplyDiagram(props: { readonly code: string; readonly source: ReactNode; readonly whole?: boolean }) {
  return <EnsureMessageGallery><Diagram {...props} /></EnsureMessageGallery>;
}

function Diagram({ code, source, whole = true }: { readonly code: string; readonly source: ReactNode; readonly whole?: boolean }) {
  // Half-typed source is not a diagram yet: it would draw wrongly or fail.
  const running = useMessageRunning() || !whole;
  const lean = useDataMode() === "lean";
  const theme = useSyncExternalStore(subscribeToTheme, themeSnapshot, () => "");
  const [slotRef, slotWidth] = useSlotWidth();
  const [cached, setCached] = useState<boolean | undefined>(undefined);
  const [asked, setAsked] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [drawing, setDrawing] = useState<Drawing>({ status: "drawing" });
  const [url, setUrl] = useState<string | undefined>(undefined);
  const [showSource, setShowSource] = useState(false);
  const title = diagramTitle(code);
  const key = `diagram:${useId()}`;
  const gantt = GANTT.test(code);
  const fitWidth = gantt ? slotWidth : undefined;

  useEffect(() => {
    if (!lean || running) return undefined;
    let current = true;
    void diagramRendererCached().then((value) => { if (current) setCached(value); });
    return () => { current = false; };
  }, [lean, running]);

  const wanted = !running && (!lean || cached === true || asked);
  const ready = wanted && (!gantt || fitWidth !== undefined);

  // A palette, scheme or (for a gantt chart) width change redraws; the
  // previous drawing stays until then.
  useEffect(() => {
    if (!ready) return undefined;
    let current = true;
    renderDiagram(code, diagramTheme(), fitWidth).then((drawn) => {
      if (!current) return;
      rememberFigureSize(sourceKey(code), { width: drawn.width, height: drawn.height });
      setDrawing({ status: "drawn", ...drawn });
    }, (error: unknown) => {
      if (current) setDrawing(diagramLoadFailed(error) ? { status: "unloaded" } : { status: "failed", reason: diagramErrorLine(error) });
    });
    return () => { current = false; };
  }, [code, theme, ready, fitWidth, attempt]);

  // The image's address lives exactly as long as the drawing it shows.
  useEffect(() => {
    if (drawing.status !== "drawn") return undefined;
    const next = URL.createObjectURL(new Blob([drawing.svg], { type: "image/svg+xml" }));
    setUrl(next);
    return () => {
      URL.revokeObjectURL(next);
      setUrl((shown) => shown === next ? undefined : shown);
    };
  }, [drawing]);

  const drawn = wanted && drawing.status === "drawn" && url !== undefined ? { ...drawing, url } : undefined;
  const openViewer = useGalleryImage(drawn ? { key, src: drawn.url, name: title } : undefined);

  let content: ReactNode;
  if (!wanted && lean && cached === false) {
    content = (
      <div className="reply-diagram-failed">
        {source}
        <DiagramNote action={<button type="button" onClick={() => setAsked(true)}>Draw diagram</button>}>
          Diagram not drawn in Lean mode.
        </DiagramNote>
      </div>
    );
  } else if (wanted && drawing.status === "unloaded") {
    content = (
      <div className="reply-diagram-failed">
        {source}
        <DiagramNote action={<button type="button" onClick={() => { setDrawing({ status: "drawing" }); setAttempt((count) => count + 1); }}>Try again</button>}>
          {attempt === 0 ? "Couldn't load the diagram renderer." : "Couldn't load the diagram renderer. Reload the console to try again."}
        </DiagramNote>
      </div>
    );
  } else if (wanted && drawing.status === "failed") {
    content = (
      <div className="reply-diagram-failed">
        {source}
        <DiagramNote>Couldn&apos;t draw this diagram: {drawing.reason}</DiagramNote>
      </div>
    );
  } else if (!drawn) {
    // Drawn before: hold the drawing's own box, caption included, so nothing
    // below it moves when it arrives.
    const known = wanted && !gantt ? figureSize(sourceKey(code)) : undefined;
    content = known === undefined ? source : (
      <div className="reply-figure" aria-busy="true" aria-label={title}>
        <div
          className="reply-diagram-reserve"
          style={{ width: `min(100%, ${known.width}px, ${(DIAGRAM_MAX_HEIGHT * known.width) / known.height}px)`, aspectRatio: `${known.width} / ${known.height}` }}
        />
        <div className="reply-caption" />
      </div>
    );
  } else {
    const width = `min(100%, ${drawn.width}px, ${(DIAGRAM_MAX_HEIGHT * drawn.width) / drawn.height}px)`;
    content = (
      <ReplyFigure
        title={title}
        menu={[
          { label: "Copy source", icon: "copy", onSelect: () => void copyTextWithFallback(code).catch(() => undefined) },
          showSource
            ? { label: "Show diagram", icon: "eye", onSelect: () => setShowSource(false) }
            : { label: "Show source", icon: "terminal", onSelect: () => setShowSource(true) },
          {
            label: "Download SVG",
            icon: "download",
            onSelect: () => startReplyAttachmentDownload(new Blob([drawn.svg], { type: "image/svg+xml" }), `${fileName(title)}.svg`),
          },
        ]}
      >
        {showSource ? source : (
          <button type="button" className="reply-diagram-open" style={{ width }} onClick={openViewer} aria-label={`View ${title}`}>
            <img className="reply-diagram" src={drawn.url} alt={title} width={drawn.width} height={drawn.height} />
          </button>
        )}
      </ReplyFigure>
    );
  }
  return <div className="reply-diagram-slot" ref={slotRef}>{content}</div>;
}

/**
 * The Markdown `pre` element: a ```mermaid block becomes a diagram, every
 * other block stays a code block.
 */
export function MarkdownPre({ node, ...props }: ComponentProps<"pre"> & { readonly node?: unknown }) {
  // The primitive hands `node` over one render late, so the last words of an
  // answer could stay missing from it. The code element inside is current.
  const inner = isValidElement<{ readonly node?: unknown }>(props.children) ? props.children.props.node : undefined;
  const current = inner === undefined ? node : { children: [inner] };
  const code = mermaidSource(current);
  const wholeLength = useContext(WholeTextLength);
  const shownLength = codeOf(current)?.properties?.[SHOWN_LENGTH_PROPERTY];
  const source = <pre {...props} />;
  return code === undefined ? source
    : <ReplyDiagram code={code} source={source} whole={wholeLength === undefined || shownLength === undefined || shownLength === wholeLength} />;
}
