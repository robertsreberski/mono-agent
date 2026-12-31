/**
 * The HTML visuals live on this page: which frame window belongs to which
 * visual, the cap on how many run at once, and the note that catches a visual
 * that froze the tab while it opened.
 *
 * A visual runs in a sandboxed frame with an opaque origin, so its messages
 * carry no origin worth checking. They are matched by `event.source` to a frame
 * this page made; a message from any other window is ignored.
 */

/** What a visual's host script says. */
export type VisualMessage =
  | { readonly type: "ready"; readonly controls: boolean }
  | { readonly type: "size"; readonly height: number }
  | { readonly type: "alive" }
  | { readonly type: "escape" }
  | { readonly type: "diagram"; readonly id: string; readonly code: string };

export interface VisualInstance {
  /** Where the visual is on the page, to find the one farthest from view. */
  readonly element: () => Element | null;
  readonly receive: (message: VisualMessage, reply: (message: Record<string, unknown>) => void) => void;
  /** Close the frame to make room; the visual keeps its height. */
  readonly unload: () => void;
}

/** At most this many visuals run at once, an open Expand dialog included. */
export const LIVE_VISUAL_LIMIT = 6;

const frames = new Map<MessageEventSource, VisualInstance>();
const live = new Set<VisualInstance>();
let listening = false;

function parse(data: unknown): VisualMessage | undefined {
  if (data === null || typeof data !== "object") return undefined;
  const message = data as Record<string, unknown>;
  if (message.source !== "mono-visual") return undefined;
  switch (message.type) {
    case "ready":
      return { type: "ready", controls: message.controls === true };
    case "size":
      return typeof message.height === "number" && Number.isFinite(message.height)
        ? { type: "size", height: message.height }
        : undefined;
    case "alive":
      return { type: "alive" };
    case "escape":
      return { type: "escape" };
    case "diagram":
      return typeof message.id === "string" && typeof message.code === "string"
        ? { type: "diagram", id: message.id.slice(0, 64), code: message.code }
        : undefined;
    default:
      return undefined;
  }
}

function onMessage(event: MessageEvent): void {
  const source = event.source;
  const instance = source === null ? undefined : frames.get(source);
  if (instance === undefined || source === null) return;
  const message = parse(event.data);
  if (message === undefined) return;
  instance.receive(message, (reply) => (source as Window).postMessage({ source: "mono-visual-host", ...reply }, "*"));
}

/** Route this frame window's messages to `instance` until the returned function runs. */
export function attachVisualFrame(frame: Window, instance: VisualInstance): () => void {
  if (!listening) {
    window.addEventListener("message", onMessage);
    listening = true;
  }
  frames.set(frame, instance);
  return () => {
    if (frames.get(frame) === instance) frames.delete(frame);
  };
}

/** Distance in px from the viewport; zero when any part is on screen. */
function distanceFromView(instance: VisualInstance): number {
  const element = instance.element();
  if (element === null) return Number.POSITIVE_INFINITY;
  const box = element.getBoundingClientRect();
  if (box.bottom < 0) return -box.bottom;
  if (box.top > window.innerHeight) return box.top - window.innerHeight;
  return 0;
}

/**
 * Count `instance` as running. When six already run, the one farthest from
 * view is unloaded first.
 */
export function claimLiveVisual(instance: VisualInstance): void {
  if (live.has(instance)) return;
  while (live.size >= LIVE_VISUAL_LIMIT) {
    let farthest: VisualInstance | undefined;
    let distance = -1;
    for (const candidate of live) {
      const away = distanceFromView(candidate);
      if (away > distance) {
        distance = away;
        farthest = candidate;
      }
    }
    if (farthest === undefined) break;
    live.delete(farthest);
    farthest.unload();
  }
  live.add(instance);
}

export function releaseLiveVisual(instance: VisualInstance): void {
  live.delete(instance);
}

/** Test seam: how many visuals run now. */
export const liveVisualCount = (): number => live.size;

const OPENING_PREFIX = "mono-agent.visual-opening.";
/** Instances of each content hash that this tab is opening right now. */
const opening = new Map<string, Set<object>>();
let pagehideBound = false;

function storage(): Storage | undefined {
  try {
    const store = window.localStorage;
    const probe = `${OPENING_PREFIX}probe`;
    store.setItem(probe, "1");
    store.removeItem(probe);
    return store;
  } catch {
    return undefined;
  }
}

/**
 * Whether a visual with this content did not finish opening last time: the
 * note is still there and nothing in this tab is opening it. Without storage
 * the feature is off.
 */
export function visualFrozeLastTime(hash: string): boolean {
  const store = storage();
  if (store === undefined) return false;
  return (opening.get(hash)?.size ?? 0) === 0 && store.getItem(OPENING_PREFIX + hash) !== null;
}

/** Note, just before it navigates, that this instance is opening. */
export function noteVisualOpening(hash: string, instance: object): void {
  const store = storage();
  if (store === undefined) return;
  if (!pagehideBound) {
    // Leaving normally is not a freeze.
    window.addEventListener("pagehide", () => {
      for (const key of opening.keys()) store.removeItem(OPENING_PREFIX + key);
      opening.clear();
    });
    pagehideBound = true;
  }
  let instances = opening.get(hash);
  if (instances === undefined) {
    instances = new Set();
    opening.set(hash, instances);
  }
  instances.add(instance);
  try {
    store.setItem(OPENING_PREFIX + hash, "1");
  } catch {
    // Full or refused storage: the visual opens without its note.
  }
}

/** This instance said it is alive, closed, or went away. */
export function noteVisualSettled(hash: string, instance: object): void {
  const instances = opening.get(hash);
  if (instances === undefined || !instances.delete(instance)) return;
  if (instances.size > 0) return;
  opening.delete(hash);
  try {
    window.localStorage.removeItem(OPENING_PREFIX + hash);
  } catch {
    // Storage went away; nothing to clean.
  }
}
