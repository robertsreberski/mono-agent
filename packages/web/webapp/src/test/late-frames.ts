// One counter for every installation: a frame id is never reused, so a stale `cancelAnimationFrame` (Base UI keeps
// one across popups) can't cancel another test's frame, as no two real frames share an id either.
let next = 1_000_000;
/**
 * Animation frames that land a little after the tasks that asked for them, as on a loaded CI runner: each
 * `requestAnimationFrame` callback runs one timer of `delayMs` after its frame. Cancelling still works, before or
 * after the frame. Base UI picks the replacement up on its next request. Returns the function that restores both.
 */
export function lateFrames(delayMs: number): () => void {
  const raf = window.requestAnimationFrame, caf = window.cancelAnimationFrame;
  const pending = new Map<number, { frame?: number; timer?: number }>();
  window.requestAnimationFrame = (callback) => {
    const id = ++next, entry: { frame?: number; timer?: number } = {};
    entry.frame = raf.call(window, (time) => { entry.timer = window.setTimeout(() => { pending.delete(id); callback(time); }, delayMs); });
    pending.set(id, entry);
    return id;
  };
  window.cancelAnimationFrame = (id) => {
    const entry = pending.get(id);
    if (!entry) { caf.call(window, id); return; }
    if (entry.timer !== undefined) window.clearTimeout(entry.timer); else if (entry.frame !== undefined) caf.call(window, entry.frame);
    pending.delete(id);
  };
  return () => { window.requestAnimationFrame = raf; window.cancelAnimationFrame = caf; };
}
