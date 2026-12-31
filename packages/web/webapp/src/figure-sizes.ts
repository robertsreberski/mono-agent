/**
 * Natural sizes of reply pictures, remembered per content hash.
 *
 * A picture's size is only known once its bytes have loaded, so the first visit
 * lays it out at a guess and settles. Remembering the size by the content's own
 * hash (the part's integrity id) lets every later visit -- another message
 * showing the same bytes, a reload, a restored transcript -- reserve the right
 * box at once, so nothing below it jumps.
 *
 * Kept in local storage as one small map, most recent last. A browser without
 * storage just keeps the sizes for this page.
 */
export interface FigureSize {
  readonly width: number;
  readonly height: number;
  /** A PDF's page count, beside its first page's size. */
  readonly pages?: number;
}

const STORAGE_KEY = "mono-agent.figure-sizes";
/** Enough for every picture in a long run of conversations; oldest go first. */
const REMEMBERED = 400;

let sizes: Map<string, FigureSize> | undefined;

const valid = (value: unknown): value is FigureSize => {
  if (value === null || typeof value !== "object") return false;
  const { width, height, pages } = value as Record<string, unknown>;
  return typeof width === "number" && typeof height === "number"
    && Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0
    && (pages === undefined || (Number.isSafeInteger(pages) && (pages as number) > 0));
};

function load(): Map<string, FigureSize> {
  if (sizes !== undefined) return sizes;
  sizes = new Map();
  try {
    const stored: unknown = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "[]");
    if (Array.isArray(stored)) {
      for (const entry of stored) {
        if (Array.isArray(entry) && typeof entry[0] === "string" && valid(entry[1])) sizes.set(entry[0], entry[1]);
      }
    }
  } catch {
    // Unavailable or damaged storage: start from nothing.
  }
  return sizes;
}

/** The remembered natural size for this content, if it has been seen. */
export function figureSize(key: string | undefined): FigureSize | undefined {
  return key === undefined ? undefined : load().get(key);
}

/** Remember a natural size once the content has loaded. */
export function rememberFigureSize(key: string | undefined, size: FigureSize): void {
  if (key === undefined || !valid(size)) return;
  const map = load();
  const known = map.get(key);
  if (known?.width === size.width && known.height === size.height && known.pages === size.pages) return;
  map.delete(key);
  map.set(key, { width: size.width, height: size.height, ...(size.pages === undefined ? {} : { pages: size.pages }) });
  while (map.size > REMEMBERED) map.delete(map.keys().next().value!);
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify([...map]));
  } catch {
    // Quota or private mode: the in-memory copy still serves this page.
  }
}

/** Test seam: forget the in-memory copy so the next read reloads storage. */
export function resetFigureSizes(): void {
  sizes = undefined;
}
