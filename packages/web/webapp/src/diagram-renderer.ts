import { VISUAL_PALETTE } from "../../src/visual-palette.js";

/**
 * Draws Mermaid source to SVG text in the console's colours.
 *
 * Mermaid is imported on first use, so a console that never shows a diagram
 * never downloads it. Its chunks are built into `assets/diagram/`, kept out of
 * the service worker's precache and cached on first use under
 * {@link DIAGRAM_RENDERER_CACHE} (`vite.config.ts`).
 *
 * The SVG is meant for an `<img>` only. Inside an image nothing in it runs and
 * nothing it names is fetched, so it never joins the page's DOM.
 */

/** The service worker's runtime cache for the renderer's chunks. Same name as in `vite.config.ts`. */
export const DIAGRAM_RENDERER_CACHE = "diagram-renderer";

/** Console tokens a drawing reads, by their CSS custom property names. */
const TOKENS = [
  "--panel", "--surface", "--surface-subtle", "--text", "--text-soft", "--text-muted",
  "--line", "--line-strong", "--accent", "--accent-soft", "--on-accent",
] as const;

type Token = (typeof TOKENS)[number];

/** The console's colours for one theme and scheme, resolved to the values Mermaid reads. */
export interface DiagramTheme {
  readonly dark: boolean;
  readonly fontFamily: string;
  readonly colors: Readonly<Record<Token, string>>;
}

export interface RenderedDiagram {
  /** A standalone SVG document whose root carries its natural `width` and `height` in px. */
  readonly svg: string;
  readonly width: number;
  readonly height: number;
}

/** The colours and font in effect at `element`, which inherits the console theme and scheme. */
export function diagramTheme(element: Element = document.documentElement): DiagramTheme {
  const style = getComputedStyle(element);
  const colors = Object.fromEntries(TOKENS.map((token) => [token, style.getPropertyValue(token).trim()])) as Record<Token, string>;
  return {
    dark: matchMedia("(prefers-color-scheme: dark)").matches,
    fontFamily: style.fontFamily,
    colors,
  };
}

const hex = (value: string): [number, number, number] | undefined => {
  const match = /^#([0-9a-f]{6})$/iu.exec(value);
  if (!match) return undefined;
  const number = Number.parseInt(match[1]!, 16);
  return [number >> 16, (number >> 8) & 0xff, number & 0xff];
};

/** `color-mix(in srgb, top amount, bottom)` for two opaque hex colours. */
export function mixColors(top: string, bottom: string, amount: number): string {
  const a = hex(top);
  const b = hex(bottom);
  if (!a || !b) return top;
  return `#${a.map((channel, index) => Math.round(channel * amount + b[index]! * (1 - amount))
    .toString(16).padStart(2, "0")).join("")}`;
}

/**
 * Twelve fills for things that carry a label (mindmap branches, pie slices,
 * timeline sections, gantt bars): the six chart colours, then the same six
 * fainter. Each is mixed into the panel far enough that the theme's text
 * reads on it at 4.5:1 or more, light and dark, also where Mermaid brightens a
 * fill by 20% (timeline events) or draws it translucent (pie slices).
 */
export function paletteFills(theme: DiagramTheme): string[] {
  const panel = theme.colors["--panel"];
  const [strong, soft] = theme.dark ? [0.65, 0.4] : [0.85, 0.5];
  return [strong, soft].flatMap((amount) => VISUAL_PALETTE.map((color) => mixColors(color, panel, amount)));
}

/**
 * Mermaid's theme variables for the console theme. Nodes sit on the surface
 * with a strong line, groups take the accent's soft fill, edges and arrows are
 * muted, and labels on edges are cut out of the panel. Every label on a
 * coloured fill is the theme's text, or `--on-accent` on the accent.
 */
export function diagramThemeVariables(theme: DiagramTheme): Record<string, unknown> {
  const c = theme.colors;
  const fills = paletteFills(theme);
  const text = c["--text"];
  const labels = fills.map(() => text);
  return {
    darkMode: theme.dark,
    fontFamily: theme.fontFamily,
    fontSize: "13px",
    background: c["--panel"],
    primaryColor: c["--surface"],
    mainBkg: c["--surface"],
    secondaryColor: c["--surface-subtle"],
    tertiaryColor: c["--surface-subtle"],
    primaryBorderColor: c["--line-strong"],
    secondaryBorderColor: c["--line-strong"],
    tertiaryBorderColor: c["--line-strong"],
    nodeBorder: c["--line-strong"],
    primaryTextColor: text,
    secondaryTextColor: text,
    tertiaryTextColor: text,
    nodeTextColor: text,
    textColor: text,
    lineColor: c["--text-muted"],
    arrowheadColor: c["--text-muted"],
    defaultLinkColor: c["--text-muted"],
    clusterBkg: c["--accent-soft"],
    clusterBorder: mixColors(c["--accent"], c["--panel"], 0.45),
    titleColor: c["--text-soft"],
    edgeLabelBackground: c["--panel"],
    noteBkgColor: c["--surface-subtle"],
    noteBorderColor: c["--line-strong"],
    noteTextColor: text,
    actorBkg: c["--surface"],
    actorBorder: c["--line-strong"],
    lineTextColor: c["--text-soft"],
    softBorder: c["--line"],
    // Mindmap branches, timeline and journey sections; the mindmap root is the
    // first git slot, drawn in the accent.
    cScale: fills,
    cScaleLabel: labels,
    // The rule under a mindmap branch: the chart colour itself.
    cScaleInv: [...VISUAL_PALETTE, ...VISUAL_PALETTE],
    git0: c["--accent"],
    gitBranchLabel0: c["--on-accent"],
    // Pie slices: all twelve slots, labelled in the text colour, cut apart by the panel.
    seriesColorArray: fills,
    ...Object.fromEntries(fills.map((fill, index) => [`pie${index + 1}`, fill])),
    pieSectionTextColor: text,
    pieTitleTextColor: text,
    pieLegendTextColor: text,
    pieStrokeColor: c["--panel"],
    pieOuterStrokeColor: c["--line-strong"],
    // Lines and points need only stand out from the panel.
    plotColorArray: [...VISUAL_PALETTE],
    // Gantt: bars in the chart colours, text in the theme's text.
    taskBkgColor: fills[0],
    taskBorderColor: VISUAL_PALETTE[0],
    activeTaskBkgColor: fills[6],
    activeTaskBorderColor: VISUAL_PALETTE[0],
    doneTaskBkgColor: fills[8],
    doneTaskBorderColor: VISUAL_PALETTE[2],
    critBkgColor: fills[4],
    critBorderColor: VISUAL_PALETTE[4],
    taskTextColor: text,
    taskTextDarkColor: text,
    taskTextOutsideColor: text,
    critTextColor: text,
    sectionBkgColor: c["--line-strong"],
    sectionBkgColor2: c["--line-strong"],
    altSectionBkgColor: c["--panel"],
    excludeBkgColor: c["--surface-subtle"],
    gridColor: c["--line"],
    vertLineColor: c["--text-muted"],
    todayLineColor: VISUAL_PALETTE[4],
  };
}

/** The narrowest a gantt chart is laid out, so its labels stay readable on a phone. */
export const GANTT_MIN_WIDTH = 360;

type MermaidModule = typeof import("mermaid");
let mermaid: Promise<MermaidModule["default"]> | undefined;

const loadMermaid = (): Promise<MermaidModule["default"]> => {
  mermaid ??= import("mermaid").then(({ default: api }) => {
    api.initialize({ startOnLoad: false, securityLevel: "strict", suppressErrorRendering: true });
    return api;
  }, (error: unknown) => {
    mermaid = undefined;
    throw error;
  });
  return mermaid;
};

/** Whether drawing can start without the network: loaded in this tab, or in the worker's cache. */
export async function diagramRendererCached(): Promise<boolean> {
  if (mermaid !== undefined) return true;
  try {
    if (typeof caches === "undefined" || !await caches.has(DIAGRAM_RENDERER_CACHE)) return false;
    return (await (await caches.open(DIAGRAM_RENDERER_CACHE)).keys()).length > 0;
  } catch {
    return false;
  }
}

/** The drawing's size: the `viewBox`, since an SVG image reports a natural height of 150. */
export function viewBoxSize(svg: Element): { readonly width: number; readonly height: number } | undefined {
  const box = (svg.getAttribute("viewBox") ?? "").trim().split(/[\s,]+/u).map(Number);
  if (box.length !== 4 || !box.every(Number.isFinite) || box[2]! <= 0 || box[3]! <= 0) return undefined;
  return { width: box[2]!, height: box[3]! };
}

/** One line for the reader: Mermaid's own first line, without its error prefix. */
export function diagramErrorLine(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  const line = text.split("\n").map((part) => part.trim()).find((part) => part.length > 0) ?? "";
  return line.length > 0 ? line : "Mermaid could not read this diagram.";
}

/** Mermaid's error codes for source it cannot draw. */
const SOURCE_ERRORS = new Set(["SYNTAX", "SEMANTIC", "UNSUPPORTED_DIAGRAM", "UNSUPPORTED_FORMAT", "LIMIT"]);

let measure: CanvasRenderingContext2D | null | undefined;

/**
 * Mermaid draws about sixteen date ticks whatever the width, so on a narrow
 * chart their labels run together. Left to right, a label that would come
 * within 6px of the last one kept loses its text; every grid line stays.
 */
export function thinGanttAxis(root: Element, fontFamily: string): void {
  measure ??= typeof document === "undefined" ? null : document.createElement("canvas").getContext("2d");
  for (const grid of root.querySelectorAll(".grid")) {
    const labels = [...grid.querySelectorAll(".tick text")].map((text) => {
      const size = Number(text.getAttribute("font-size")) || 10;
      const label = text.textContent ?? "";
      if (measure) measure.font = `${size}px ${fontFamily}`;
      const width = measure ? measure.measureText(label).width : label.length * size * 0.6;
      const anchor = text.getAttribute("text-anchor");
      const left = Number(text.getAttribute("x")) - (anchor === "end" ? width : anchor === "start" ? 0 : width / 2);
      return { text, left, right: left + width };
    }).sort((a, b) => a.left - b.left);
    let edge = -Infinity;
    for (const { text, left, right } of labels) {
      if (left < edge + 6) text.remove();
      else edge = right;
    }
  }
}

/**
 * Whether drawing failed because the renderer or one of its chunks could not
 * be loaded, rather than because of the source. Browsers word a failed
 * dynamic import differently; Vite reports a failed preload as its own error.
 */
export function diagramLoadFailed(error: unknown): boolean {
  // Mermaid quotes the source in its own errors, so its source-error codes
  // decide before any wording does.
  const code = (error as { readonly code?: unknown } | null)?.code;
  if (typeof code === "string" && SOURCE_ERRORS.has(code)) return false;
  for (let cause = error, depth = 0; cause instanceof Error && depth < 5; cause = cause.cause, depth += 1) {
    if (/dynamically imported module|importing a module script failed|unable to preload|failed to fetch|load failed/iu.test(cause.message)) return true;
  }
  return false;
}

/**
 * Draws `code` in `theme`. Rejects with Mermaid's error for source it cannot
 * read; nothing is left behind in the document either way.
 *
 * `width` is the space the drawing will be shown in. Gantt charts, which
 * otherwise lay out 1200px wide, are fitted to it, down to
 * {@link GANTT_MIN_WIDTH}; other diagrams keep their natural size.
 */
export async function renderDiagram(code: string, theme: DiagramTheme, width?: number): Promise<RenderedDiagram> {
  const api = await loadMermaid();
  const draw = async (shortDates: boolean) => {
    const result = await api.render(`diagram-${crypto.randomUUID()}`, code, {
      config: {
        theme: "base",
        themeVariables: diagramThemeVariables(theme),
        fontFamily: theme.fontFamily,
        // A centred group title sits where an incoming edge enters the group;
        // `auto` moves it to the first place no edge crosses.
        groupTitlePosition: "auto",
        // A gantt chart fits the space it is shown in; its axis says "5 Jan"
        // rather than "2026-01-05", so the dates fit beside each other. An
        // author's own `axisFormat` wins over both.
        ...(width === undefined ? {} : {
          gantt: { useWidth: Math.max(GANTT_MIN_WIDTH, Math.floor(width)), ...(shortDates ? { axisFormat: "%-d %b" } : {}) },
        }),
      },
    });
    return { result, document: new DOMParser().parseFromString(result.svg, "image/svg+xml") };
  };
  let { result, document } = await draw(true);
  if (result.diagramType === "gantt") {
    // Ticks a year or more apart all read "1 Jan": draw again with the year.
    const labels = [...document.querySelectorAll(".grid .tick text")].map((text) => text.textContent);
    if (new Set(labels).size < labels.length) ({ result, document } = await draw(false));
  }
  const root = document.documentElement;
  const size = root.localName === "svg" ? viewBoxSize(root) : undefined;
  if (size === undefined) throw new Error("Mermaid returned a drawing without a size.");
  root.setAttribute("width", String(size.width));
  root.setAttribute("height", String(size.height));
  if (result.diagramType === "gantt") {
    thinGanttAxis(root, theme.fontFamily);
    // Mermaid paints a clickable task's label a fixed dark blue; it takes the
    // theme's text, as every other bar label does.
    for (const label of root.querySelectorAll("text.clickable")) label.setAttribute("fill", theme.colors["--text"]);
  }
  // On the panel, not transparent: the viewer's dark backdrop and a downloaded
  // copy on any background keep the contrast the drawing was made for.
  const [x, y] = root.getAttribute("viewBox")!.trim().split(/[\s,]+/u);
  const backdrop = document.createElementNS("http://www.w3.org/2000/svg", "rect");
  for (const [name, value] of [["x", x!], ["y", y!], ["width", String(size.width)], ["height", String(size.height)], ["fill", theme.colors["--panel"]]]) {
    backdrop.setAttribute(name!, value!);
  }
  // After the title and description, which stay the drawing's first children.
  root.insertBefore(backdrop, [...root.children].find((child) => child.localName !== "title" && child.localName !== "desc") ?? null);
  return { svg: new XMLSerializer().serializeToString(document), ...size };
}
