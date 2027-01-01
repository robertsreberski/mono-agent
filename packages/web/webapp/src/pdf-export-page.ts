import { diagramTitle } from "../../src/diagram-title.js";
import { PAPER_FRAME_NAME } from "../../src/reply-visual-kit.js";
import { diagramErrorLine, diagramTheme, renderDiagram } from "./diagram-renderer";

/**
 * The PDF export's drawing page. The server opens it in a headless browser,
 * on the console's own styles and theme in the light scheme, and asks it to
 * lay out one thing at a time the way the console first shows it; the server
 * then photographs the box it returns. Nothing here is part of the console.
 *
 * - A diagram: the console's renderer and theme, as wide as it draws, up to
 *   the 640 CSS px column and the console's 560 px height.
 * - An image (SVG, WebP, GIF): in an `<img>`, where an SVG runs no script and
 *   loads nothing, at its own size up to the column.
 * - An HTML page: in a sandboxed frame 640 px wide that starts 160 px tall and
 *   follows the heights the page reports, as the console's frame does, but
 *   to its full height (up to 16,000 px): paper does not scroll. Its
 *   `.mermaid` blocks are drawn as the console draws them. A page whose
 *   height never settles is taken as it is after `quietMs`.
 *
 * Everything sits on white paper: the server sets `--panel` to white, so a
 * diagram's backdrop and its edge labels are white too.
 */

interface Box { readonly x: number; readonly y: number; readonly width: number; readonly height: number }

const WIDTH = 640;
const DIAGRAM_MAX_HEIGHT = 560;
const IMAGE_MAX_HEIGHT = 1500;
const PAGE_START_HEIGHT = 160;
const PAGE_MAX_HEIGHT = 16_000;
/** Frames drawn without a new height before a page is settled, and before a changing one is taken: at full speed they pass well within the times. */
const SETTLE_FRAMES = 10;
const QUIET_FRAMES = 30;

const stage = document.createElement("div");
stage.style.cssText = `position:absolute;left:0;top:0;width:${WIDTH}px`;
document.body.append(stage);

const frame = (): Promise<void> => new Promise((resolve) => requestAnimationFrame(() => resolve()));
const svgUrl = (svg: string): string => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;

async function boxOf(element: HTMLElement): Promise<Box> {
  await document.fonts.ready;
  await frame();
  await frame();
  const rect = element.getBoundingClientRect();
  return { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
}

async function diagram(code: string): Promise<Box> {
  stage.replaceChildren();
  stage.style.background = "";
  // A gantt chart fits the width it is shown in, as in the console.
  const drawn = await renderDiagram(code, diagramTheme(), /^\s*gantt\b/mu.test(code) ? WIDTH : undefined);
  const width = Math.max(1, Math.round(Math.min(WIDTH, drawn.width, (DIAGRAM_MAX_HEIGHT * drawn.width) / drawn.height)));
  const image = new Image(width, Math.max(1, Math.round((width * drawn.height) / drawn.width)));
  image.style.display = "block";
  image.alt = diagramTitle(code);
  image.src = svgUrl(drawn.svg);
  stage.append(image);
  await image.decode();
  return boxOf(image);
}

async function image(url: string): Promise<Box> {
  stage.replaceChildren();
  stage.style.background = "";
  const picture = new Image();
  picture.src = url;
  await picture.decode();
  let width = picture.naturalWidth || 300;
  let height = picture.naturalHeight || 150;
  const scale = Math.min(1, WIDTH / width, IMAGE_MAX_HEIGHT / height);
  width = Math.max(1, Math.round(width * scale));
  height = Math.max(1, Math.round(height * scale));
  picture.width = width;
  picture.height = height;
  picture.style.display = "block";
  stage.append(picture);
  return boxOf(picture);
}

async function page(url: string, settleMs: number, quietMs: number): Promise<Box & { readonly reported: number }> {
  stage.replaceChildren();
  stage.style.background = "";
  const view = document.createElement("iframe");
  view.setAttribute("sandbox", "allow-scripts");
  view.referrerPolicy = "no-referrer";
  view.title = "Page";
  // Every height is reported at once, nested pages' too.
  view.name = PAPER_FRAME_NAME;
  view.style.cssText = `display:block;width:${WIDTH}px;height:${PAGE_START_HEIGHT}px;border:0;background:transparent`;
  let reported = 0;
  let changed = 0;
  let pending = 0;
  addEventListener("message", (event: MessageEvent) => {
    if (event.source === null || event.source !== view.contentWindow) return;
    const data = event.data as { source?: unknown; type?: unknown; height?: unknown; id?: unknown; code?: unknown } | null;
    if (data === null || typeof data !== "object" || data.source !== "mono-visual") return;
    if (data.type === "size") {
      // Past the limit the page scrolls inside its frame, as in the console past its guard.
      reported = Math.max(0, Math.ceil(Number(data.height) || 0));
      view.style.height = `${Math.min(PAGE_MAX_HEIGHT, reported)}px`;
      changed = performance.now();
    } else if (data.type === "diagram" && typeof data.code === "string") {
      const source = event.source as Window;
      const code = data.code;
      const reply = (message: Record<string, unknown>): void => source.postMessage({ source: "mono-visual-host", ...message }, "*");
      pending += 1;
      renderDiagram(code, diagramTheme()).then((drawn) => reply({
        type: "diagram", id: data.id, url: svgUrl(drawn.svg), width: drawn.width, height: drawn.height, title: diagramTitle(code),
      }), (error: unknown) => reply({ type: "diagram", id: data.id, error: diagramErrorLine(error) })).finally(() => {
        pending -= 1;
        changed = performance.now();
      });
    }
  });
  const loaded = new Promise<void>((resolve) => view.addEventListener("load", () => resolve(), { once: true }));
  view.src = url;
  stage.append(view);
  await loaded;
  // Load, then its diagrams, however long they take within the item's limit,
  // then quiet: no new height for `settleMs`. Time alone says nothing on a busy
  // computer, where the page may not have been drawn once in it, so drawn
  // frames count too. A page that keeps changing (a timer, an animation) is
  // taken after `quietMs`, or twice that while frames are slow.
  const start = performance.now();
  let frames = 0;
  let changedAt = 0;
  let seen = changed;
  for (;;) {
    await frame();
    frames += 1;
    const now = performance.now();
    if (changed !== seen) { seen = changed; changedAt = frames; }
    if (pending > 0) continue;
    if (now - Math.max(start, changed) >= settleMs && frames - changedAt >= SETTLE_FRAMES) break;
    if (now - start >= quietMs && (frames >= QUIET_FRAMES || now - start >= 2 * quietMs)) break;
  }
  return { ...(await boxOf(view)), reported };
}

declare global {
  interface Window {
    monoPdfExport?: {
      readonly diagram: typeof diagram;
      readonly image: typeof image;
      readonly page: typeof page;
    };
  }
}

window.monoPdfExport = { diagram, image, page };
