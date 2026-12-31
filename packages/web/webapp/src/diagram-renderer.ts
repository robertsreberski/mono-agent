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
 * Mermaid's theme variables for the console theme. Nodes sit on the surface
 * with a strong line, groups take the accent's soft fill, edges and arrows are
 * muted, and labels on edges are cut out of the panel.
 */
export function diagramThemeVariables(theme: DiagramTheme): Record<string, unknown> {
  const c = theme.colors;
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
    primaryTextColor: c["--text"],
    secondaryTextColor: c["--text"],
    tertiaryTextColor: c["--text"],
    nodeTextColor: c["--text"],
    textColor: c["--text"],
    lineColor: c["--text-muted"],
    arrowheadColor: c["--text-muted"],
    defaultLinkColor: c["--text-muted"],
    clusterBkg: c["--accent-soft"],
    clusterBorder: mixColors(c["--accent"], c["--panel"], 0.45),
    titleColor: c["--text-soft"],
    edgeLabelBackground: c["--panel"],
    noteBkgColor: c["--surface-subtle"],
    noteBorderColor: c["--line-strong"],
    noteTextColor: c["--text"],
    actorBkg: c["--surface"],
    actorBorder: c["--line-strong"],
    lineTextColor: c["--text-soft"],
    softBorder: c["--line"],
    cScale: [...VISUAL_PALETTE],
    seriesColorArray: [...VISUAL_PALETTE],
    plotColorArray: [...VISUAL_PALETTE],
  };
}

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

/**
 * Draws `code` in `theme`. Rejects with Mermaid's error for source it cannot
 * read; nothing is left behind in the document either way.
 */
export async function renderDiagram(code: string, theme: DiagramTheme): Promise<RenderedDiagram> {
  const api = await loadMermaid();
  const result = await api.render(`diagram-${crypto.randomUUID()}`, code, {
    config: {
      theme: "base",
      themeVariables: diagramThemeVariables(theme),
      fontFamily: theme.fontFamily,
      // A centred group title sits where an incoming edge enters the group;
      // `auto` moves it to the first place no edge crosses.
      groupTitlePosition: "auto",
    },
  });
  const document = new DOMParser().parseFromString(result.svg, "image/svg+xml");
  const root = document.documentElement;
  const size = root.localName === "svg" ? viewBoxSize(root) : undefined;
  if (size === undefined) throw new Error("Mermaid returned a drawing without a size.");
  root.setAttribute("width", String(size.width));
  root.setAttribute("height", String(size.height));
  return { svg: new XMLSerializer().serializeToString(document), ...size };
}
