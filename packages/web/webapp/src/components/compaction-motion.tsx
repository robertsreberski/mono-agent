import { createContext, useContext, useLayoutEffect, useMemo, useRef, type ReactNode, type RefObject } from "react";

interface Footprint {
  width: number;
  height: number;
  detachedAt?: number;
}
const Motion = createContext<Map<string, Footprint> | null>(null);

/** Never retain a footprint across thread selection or a dropped stream. */
export function CompactionMotionScope({ threadId, live, children }: {
  readonly threadId: string | null;
  readonly live: boolean;
  readonly children: ReactNode;
}) {
  const motions = useMemo(() => live && threadId ? new Map<string, Footprint>() : null, [threadId, live]);
  return <Motion.Provider value={motions}>{children}</Motion.Provider>;
}

/** The active footer and saved transcript row may have different React owners.
 * Hand off only geometry, once, for the exact operation observed in this view.
 */
export function useCompactionFold(element: RefObject<HTMLDivElement | null>, key: string | undefined,
  phase: "active" | "saved" | "waiting" | "discard", sequence: number | undefined) {
  const motions = useContext(Motion);
  const last = useRef<{ key: string; sequence?: number; motions: typeof motions }>(undefined);
  useLayoutEffect(() => {
    const row = element.current;
    if (!row || !key || phase === "waiting") return;
    if (phase === "active") {
      const previous = last.current;
      last.current = { key, sequence, motions };
      // A reconnect can briefly reuse the last running DTO. It is not a new
      // observation; wait for another real stage before arming motion again.
      if (!motions || (previous?.key === key && previous.sequence === sequence && previous.motions !== motions)) return;
      const footprint: Footprint = { width: 0, height: 0 };
      const card = row.firstElementChild as HTMLElement | null;
      const measure = () => {
        footprint.width = card?.offsetWidth ?? row.offsetWidth;
        footprint.height = row.offsetHeight;
      };
      measure();
      motions.delete(key);
      motions.set(key, footprint);
      if (motions.size > 16) motions.delete(motions.keys().next().value!);
      const resize = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measure);
      resize?.observe(row);
      return () => { resize?.disconnect(); footprint.detachedAt = performance.now(); };
    }
    const from = motions?.get(key);
    motions?.delete(key); // History repair, preview eligibility and rerenders don't replay the fold.
    if (phase !== "saved" || !from?.height || (from.detachedAt !== undefined && performance.now() - from.detachedAt > 900)
      || window.matchMedia("(prefers-reduced-motion: reduce)").matches || typeof row.animate !== "function") return;
    const pill = row.querySelector<HTMLElement>(".compaction-pill");
    if (!pill) return;
    const options = { duration: 220, easing: "cubic-bezier(.2,.8,.25,1)" };
    const height = row.offsetHeight;
    const footprint = row.animate([{ height: `${from.height}px` }, { height: `${height}px` }], options);
    const contour = pill.animate([
      { width: `${Math.min(from.width, row.offsetWidth)}px`, height: `${from.height}px`, borderRadius: "12px" },
      { width: `${pill.offsetWidth}px`, height: `${pill.offsetHeight}px`, borderRadius: "999px" },
    ], options);
    return () => { footprint.cancel(); contour.cancel(); };
  }, [element, key, motions, phase, sequence]);
}
