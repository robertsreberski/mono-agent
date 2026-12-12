import { designBrief, NOTES_LIMITS, pngSize, type DesignBrief } from "../../src/browser-design-notes.js";
import type { DesignNote, Point, Stroke } from "./notes-tray.js";

// A superseded preview may still be decoding. Wait for its bitmap to be
// released rather than allocating another full-size crop concurrently.
let decoding = Promise.resolve();
function decode(image: Blob, signal: AbortSignal): Promise<ImageBitmap> {
  const task = decoding.then(async () => {
    signal.throwIfAborted();
    const size = await pngSize(image);
    signal.throwIfAborted();
    const bitmap = await createImageBitmap(image);
    if (signal.aborted || bitmap.width !== size.width || bitmap.height !== size.height) {
      bitmap.close();
      throw new Error("Unavailable crop");
    }
    signal.addEventListener("abort", () => bitmap.close(), { once: true });
    return bitmap;
  });
  decoding = task.then(() => undefined, () => undefined);
  return task;
}

function paint(canvas: HTMLCanvasElement, original: ImageBitmap, strokes: readonly Stroke[]): CanvasRenderingContext2D {
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas unavailable");
  const { width, height } = canvas;
  ctx.clearRect(0, 0, width, height);
  ctx.drawImage(original, 0, 0, width, height);
  ctx.lineCap = ctx.lineJoin = "round";
  const pen = Math.max(2, Math.max(width, height) / 110);
  for (const stroke of strokes) {
    ctx.beginPath();
    ctx.moveTo(stroke[0]!.x * width, stroke[0]!.y * height);
    for (const point of stroke) ctx.lineTo(point.x * width, point.y * height);
    ctx.lineWidth = pen * 1.8;
    ctx.strokeStyle = "white";
    ctx.stroke();
    ctx.lineWidth = pen;
    ctx.strokeStyle = "#d10f44";
    ctx.stroke();
  }
  return ctx;
}

/** No object URLs or external image elements. Review previews are drawn
 * from the actual flattened PNG rather than a second annotation pass. */
export async function thumbnail(canvas: HTMLCanvasElement, image: Blob, strokes: readonly Stroke[], signal: AbortSignal): Promise<void> {
  const bitmap = await decode(image, signal);
  try {
    signal.throwIfAborted();
    const ratio = Math.min(1, 640 / Math.max(bitmap.width, bitmap.height));
    canvas.width = Math.max(1, Math.round(bitmap.width * ratio));
    canvas.height = Math.max(1, Math.round(bitmap.height * ratio));
    signal.addEventListener("abort", () => { canvas.width = canvas.height = 0; }, { once: true });
    paint(canvas, bitmap, strokes);
  } finally { bitmap.close(); }
}

async function flatten(image: Blob, strokes: readonly Stroke[], signal: AbortSignal): Promise<Blob> {
  const bitmap = await decode(image, signal);
  const canvas = document.createElement("canvas");
  try {
    signal.throwIfAborted();
    if (!strokes.length) return image;
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    paint(canvas, bitmap, strokes);
    signal.addEventListener("abort", () => { canvas.width = canvas.height = 0; }, { once: true });
    const png = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, "image/png"));
    signal.throwIfAborted();
    if (!png || png.size > NOTES_LIMITS.screenshot) throw new Error("Image too large");
    return png;
  } finally {
    bitmap.close();
    canvas.width = canvas.height = 0;
  }
}

export async function reviewNotes(notes: readonly DesignNote[], signal: AbortSignal): Promise<DesignBrief> {
  const items = [];
  let bytes = 0;
  for (const item of notes) {
    const image = item.image && await flatten(item.image, item.strokes, signal);
    signal.throwIfAborted();
    bytes += image?.size ?? 0;
    if (bytes > NOTES_LIMITS.images) throw new Error("Brief too large");
    const { number, comment, missing, evidence: { redactions, element, page, screenshotError } } = item;
    items.push({ number, comment, missing, url: page.url, redactions, element, image, omission: screenshotError });
  }
  const brief = designBrief(crypto.randomUUID().replaceAll("-", "").slice(0, 12), items);
  if (!brief) throw new Error("Invalid brief");
  return brief;
}

export interface Drawing {
  readonly strokes: readonly Stroke[];
  undo(): void;
  cancelStroke(): boolean;
}

/** Edits are provisional until Done. The keyboard cursor is only a guide;
 * neither it nor incomplete pen movements can enter the flattened image. */
export async function drawOn(canvas: HTMLCanvasElement, image: Blob, saved: readonly Stroke[], signal: AbortSignal,
  changed: (count: number, drawing: boolean, message?: string) => void): Promise<Drawing> {
  const original = await decode(image, signal);
  signal.throwIfAborted();
  canvas.width = original.width;
  canvas.height = original.height;
  const strokes = [...saved];
  let current: Point[] | undefined;
  let pointer: number | undefined;
  let cursor: Point = { x: 0.5, y: 0.5 };
  let keyboard = false;
  const redraw = (message?: string) => {
    const ctx = paint(canvas, original, current ? [...strokes, current] : strokes);
    if (keyboard) {
      const radius = Math.max(3, Math.max(canvas.width, canvas.height) / 49);
      ctx.beginPath();
      ctx.arc(cursor.x * canvas.width, cursor.y * canvas.height, radius, 0, 2 * Math.PI);
      ctx.strokeStyle = "white";
      ctx.lineWidth = radius * 0.8;
      ctx.stroke();
      ctx.lineWidth = radius * 0.4;
      ctx.strokeStyle = "#173b88";
      ctx.stroke();
    }
    changed(strokes.length, !!current, message);
  };
  const begin = (point: Point): boolean => {
    if (strokes.length >= NOTES_LIMITS.strokes) {
      redraw("Stroke limit reached. Undo a line first.");
      return false;
    }
    current = [point];
    redraw();
    return true;
  };
  const finish = (keep: boolean) => {
    if (current && keep) strokes.push(current);
    const id = pointer;
    pointer = undefined;
    if (id !== undefined && canvas.hasPointerCapture(id)) canvas.releasePointerCapture(id);
    current = undefined;
    redraw();
  };
  const extend = (point: Point) => {
    if (current && current.length >= NOTES_LIMITS.points) return redraw("Line full. Finish it to start another.");
    current?.push(point);
    redraw();
  };
  const cancelStroke = () => { if (!current) return false; finish(false); return true; };
  const undo = () => { if (!cancelStroke()) { strokes.pop(); redraw(); } };
  const clamp = (n: number) => Math.min(1, Math.max(0, n));
  const at = (event: PointerEvent): Point => {
    const rect = canvas.getBoundingClientRect();
    return { x: clamp((event.clientX - rect.x) / rect.width), y: clamp((event.clientY - rect.y) / rect.height) };
  };
  canvas.addEventListener("pointerdown", event => {
    if (current || event.button !== 0 || !event.isPrimary) return;
    keyboard = false;
    if (!begin(at(event))) return;
    pointer = event.pointerId;
    canvas.setPointerCapture(pointer);
  }, { signal });
  canvas.addEventListener("pointermove", event => { if (pointer === event.pointerId) extend(at(event)); }, { signal });
  canvas.addEventListener("pointerup", event => { if (pointer === event.pointerId) { extend(at(event)); finish(true); } }, { signal });
  for (const type of ["pointercancel", "lostpointercapture"] as const) {
    canvas.addEventListener(type, event => { if (pointer === event.pointerId) finish(false); }, { signal });
  }
  canvas.addEventListener("keydown", event => {
    if (event.isComposing || event.altKey || pointer !== undefined) return;
    if (event.metaKey || event.ctrlKey) {
      if (!event.shiftKey && event.key.toLowerCase() === "z") { event.preventDefault(); undo(); }
      return;
    }
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", " "].includes(event.key)) return;
    event.preventDefault();
    keyboard = true;
    if (event.key === " ") {
      if (!event.repeat) { if (current) finish(true); else begin(cursor); }
      return;
    }
    const step = event.shiftKey ? 0.1 : 0.01;
    cursor = { x: clamp(cursor.x + (event.key === "ArrowLeft" ? -step : event.key === "ArrowRight" ? step : 0)),
      y: clamp(cursor.y + (event.key === "ArrowUp" ? -step : event.key === "ArrowDown" ? step : 0)) };
    extend(cursor);
  }, { signal });
  signal.addEventListener("abort", () => {
    if (pointer !== undefined && canvas.hasPointerCapture(pointer)) canvas.releasePointerCapture(pointer);
    canvas.width = canvas.height = 0;
  }, { once: true });
  redraw();
  return { strokes, undo, cancelStroke };
}
