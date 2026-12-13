import { cropBox } from "./pick-dom.js";
import { NOTES_LIMITS, type PickedElement } from "./shared.js";

/** Lets Chrome deliver tab events that happened during a capture before the capture is trusted. */
const CAPTURE_SETTLE_MS = 30;
/** Chrome's `captureVisibleTab` quota is two calls a second. */
const CAPTURE_QUOTA_WAIT_MS = 1_100;

/** A screenshot that must not be attached, with the reason the panel shows. */
export class CaptureRefused extends Error {}

/**
 * Capture the picked tab's window and crop it to the element, but only
 * when that tab stayed the active tab of its window, on the same page and
 * load, from before the capture until after it; and only when the image
 * has the page's size. Anything uncertain is a refusal, not a guess.
 */
export async function captureElement(
  windowId: number, element: PickedElement,
  stillThere: () => Promise<boolean>, probe: () => Promise<string | undefined>, notes = false,
): Promise<string | null> {
  if (notes) {
    const scale = element.devicePixelRatio;
    const width = Math.ceil(element.viewport.width * scale);
    const height = Math.ceil(element.viewport.height * scale);
    const box = cropBox(element.crop, scale, { width, height });
    if (!box || width * height > 16_000_000 || box.width * box.height > NOTES_LIMITS.pixels) {
      throw new CaptureRefused("The screenshot was too large.");
    }
  }
  let capture: string;
  try {
    capture = await chrome.tabs.captureVisibleTab(windowId, { format: "png" });
  } catch (error) {
    // Chrome allows two captures a second: picks in quick succession wait for the next slot, once.
    if (!/MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND/u.test(String(error))) throw error;
    await new Promise((resolve) => setTimeout(resolve, CAPTURE_QUOTA_WAIT_MS));
    if (await probe() !== "safe" || !await stillThere()) throw new CaptureRefused(notes ? "The crop could not be verified safely." : "The tab changed before the screenshot could be taken.");
    try {
      capture = await chrome.tabs.captureVisibleTab(windowId, { format: "png" });
    } catch {
      throw new CaptureRefused("Chrome allows only a few screenshots a second. Pick again in a moment.");
    }
  }
  await new Promise((resolve) => setTimeout(resolve, CAPTURE_SETTLE_MS));
  if (await probe() !== "safe" || !await stillThere()) throw new CaptureRefused(notes ? "The crop could not be verified safely." : "The tab changed while the screenshot was taken.");
  return await cropPng(capture, element.crop, element.devicePixelRatio, element.viewport, notes);
}

/**
 * Crop a visible-tab PNG to the element's crop rectangle and return it as a
 * PNG data URL. Refuses an image whose size is not the page's viewport at its
 * device pixel ratio: then it is not a picture of this page as measured.
 */
async function cropPng(
  capture: string,
  crop: { x: number; y: number; width: number; height: number },
  devicePixelRatio: number,
  viewport: { width: number; height: number },
  notes: boolean,
): Promise<string | null> {
  const blob = await (await fetch(capture)).blob();
  if (notes) {
    // Chrome may have resized between the measurement and capture. Check
    // PNG IHDR before allocating the full decoded visible-tab bitmap.
    const header = new DataView(await blob.slice(0, 24).arrayBuffer());
    if (header.byteLength !== 24 || header.getUint32(0) !== 0x89504e47 || header.getUint32(12) !== 0x49484452
      || header.getUint32(16) * header.getUint32(20) > 16_000_000) throw new CaptureRefused("The screenshot was too large or invalid.");
  }
  const bitmap = await createImageBitmap(blob);
  let png: Blob;
  try {
    const scale = Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1;
    if (Math.abs(bitmap.width - viewport.width * scale) > 2 || Math.abs(bitmap.height - viewport.height * scale) > 2) {
      throw new CaptureRefused("The screenshot did not match the page's size (zoom or a resize during the pick).");
    }
    const box = cropBox(crop, scale, bitmap);
    if (box === undefined) return null;
    if (notes && box.width * box.height > NOTES_LIMITS.pixels) throw new CaptureRefused("The screenshot was too large.");
    const canvas = new OffscreenCanvas(box.width, box.height);
    const context = canvas.getContext("2d");
    if (context === null) return null;
    context.drawImage(bitmap, box.x, box.y, box.width, box.height, 0, 0, box.width, box.height);
    png = await canvas.convertToBlob({ type: "image/png" });
  } finally {
    bitmap.close();
  }
  if (notes && png.size > NOTES_LIMITS.screenshot) throw new CaptureRefused("The screenshot was too large.");
  const bytes = new Uint8Array(await png.arrayBuffer());
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  return `data:image/png;base64,${btoa(binary)}`;
}
