import {
  type CSSProperties,
  type ReactNode,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Dialog } from "@base-ui/react/dialog";

import { type FigureSize, figureSize, rememberFigureSize } from "../figure-sizes";
import { Icon } from "./Icon";

export interface GalleryImage {
  /** Stable per message: an attachment id or a reply part id. */
  readonly key: string;
  readonly src: string;
  /** What the viewer shows: a reference's title, or the file's name. */
  readonly name: string;
  /** What a download is called, when that differs from `name`. */
  readonly fileName?: string;
}

interface GalleryRegistry {
  readonly register: (image: GalleryImage) => void;
  readonly unregister: (key: string) => void;
  readonly open: (key: string) => void;
}

const GalleryContext = createContext<GalleryRegistry | undefined>(undefined);

/**
 * Collects every image in one message so the lightbox can page across them.
 *
 * Uploads arrive as one grid while reply files each render their own card, so
 * without a shared registry the two could never be paged as a single set. Images
 * are held in insertion order, which is mount order, which is the order they are
 * shown in.
 */
export function MessageGallery({ children }: { readonly children: React.ReactNode }) {
  const [images, setImages] = useState<readonly GalleryImage[]>([]);
  const [openKey, setOpenKey] = useState<string | undefined>(undefined);
  // One picture can be on screen twice -- referenced twice in one answer -- and
  // is one page in the viewer. It leaves the viewer when its last tile goes.
  const mounted = useRef(new Map<string, number>());

  const register = useCallback((image: GalleryImage) => {
    mounted.current.set(image.key, (mounted.current.get(image.key) ?? 0) + 1);
    setImages((current) => {
      const index = current.findIndex((candidate) => candidate.key === image.key);
      if (index === -1) return [...current, image];
      const known = current[index]!;
      if (known.src === image.src && known.name === image.name && known.fileName === image.fileName) return current;
      const next = [...current];
      next[index] = image;
      return next;
    });
  }, []);

  const unregister = useCallback((key: string) => {
    const count = (mounted.current.get(key) ?? 1) - 1;
    if (count > 0) {
      mounted.current.set(key, count);
      return;
    }
    mounted.current.delete(key);
    setImages((current) => current.filter((candidate) => candidate.key !== key));
  }, []);

  const registry = useMemo<GalleryRegistry>(
    () => ({ register, unregister, open: setOpenKey }),
    [register, unregister],
  );

  const index = openKey === undefined ? -1 : images.findIndex((image) => image.key === openKey);

  return (
    <GalleryContext.Provider value={registry}>
      {children}
      {index >= 0 && (
        <Lightbox
          images={images}
          index={index}
          onIndexChange={(next) => setOpenKey(images[next]?.key)}
          onClose={() => setOpenKey(undefined)}
        />
      )}
    </GalleryContext.Provider>
  );
}

/** Reuse the message's registry; standalone payloads still get a working viewer. */
export function EnsureMessageGallery({ children }: { readonly children: React.ReactNode }) {
  const registry = useContext(GalleryContext);
  return registry === undefined ? <MessageGallery>{children}</MessageGallery> : <>{children}</>;
}

/**
 * Registers one image with the surrounding message and returns how to open it.
 * Outside a `MessageGallery` the tile still renders; it simply cannot page.
 */
export function useGalleryImage(image: GalleryImage | undefined): () => void {
  const registry = useContext(GalleryContext);
  const key = image?.key;
  const src = image?.src;
  const name = image?.name;
  const fileName = image?.fileName;

  useEffect(() => {
    if (registry === undefined || key === undefined || src === undefined) return undefined;
    registry.register({ key, src, name: name ?? "", ...(fileName === undefined ? {} : { fileName }) });
    return () => registry.unregister(key);
  }, [registry, key, src, name, fileName]);

  return useCallback(() => {
    if (registry !== undefined && key !== undefined) registry.open(key);
  }, [registry, key]);
}

/** The ratio a picture is laid out at before its size is known. */
const UNKNOWN_RATIO = 4 / 3;

interface ImageRowRegistry {
  readonly report: (slot: symbol, ratio: number) => void;
  readonly withdraw: (slot: symbol) => void;
}

const ImageRowContext = createContext<ImageRowRegistry | undefined>(undefined);

const IMAGE_ROW_GAP = 8;

/** The height every picture in a row shares, per `prototype/page.js` image rows. */
export const imageRowHeight = (width: number, ratios: readonly number[], gap = IMAGE_ROW_GAP): number | undefined => {
  if (ratios.length === 0 || width <= 0) return undefined;
  const [min, max] = width < 560 ? [110, 180] : [140, 260];
  // Gaps between tiles, plus each tile's 1px borders.
  const gaps = gap * (ratios.length - 1) + 2 * ratios.length;
  const fill = (width - gaps) / ratios.reduce((sum, ratio) => sum + ratio, 0);
  return Math.floor(Math.max(min, Math.min(max, fill)));
};

/**
 * Pictures side by side at one common height, each at its own ratio and none
 * cropped. Used for adjacent pictures written in place and for the pictures
 * gathered below an answer, so both read the same.
 */
export function ReplyImageRow({ children }: { readonly children: ReactNode }) {
  const rowRef = useRef<HTMLDivElement>(null);
  const [ratios, setRatios] = useState<ReadonlyMap<symbol, number>>(() => new Map());
  const [width, setWidth] = useState(0);

  useLayoutEffect(() => {
    const row = rowRef.current;
    if (row === null) return undefined;
    setWidth(row.clientWidth);
    if (typeof ResizeObserver !== "function") return undefined;
    const observer = new ResizeObserver(() => setWidth(row.clientWidth));
    observer.observe(row);
    return () => observer.disconnect();
  }, []);

  const registry = useMemo<ImageRowRegistry>(() => ({
    report: (slot, ratio) => setRatios((current) => {
      if (current.get(slot) === ratio) return current;
      const next = new Map(current);
      next.set(slot, ratio);
      return next;
    }),
    withdraw: (slot) => setRatios((current) => {
      if (!current.has(slot)) return current;
      const next = new Map(current);
      next.delete(slot);
      return next;
    }),
  }), []);

  const height = imageRowHeight(width, [...ratios.values()]);
  return (
    <ImageRowContext.Provider value={registry}>
      <div
        ref={rowRef}
        className="image-row reply-images"
        style={height === undefined ? undefined : { "--row-h": `${height}px` } as CSSProperties}
      >
        {children}
      </div>
    </ImageRowContext.Provider>
  );
}

interface FigureBox {
  readonly style: CSSProperties | undefined;
  /** Classes to append, each with a leading space. */
  readonly className: string;
}

/**
 * Where one reply picture sits and how big its box is, before and after its
 * bytes arrive: a tile in a row, a single picture on its own line, or a
 * thumbnail inside a sentence. The box comes from the remembered natural size,
 * so a second visit does not jump.
 */
function useFigureBox(sizeKey: string | undefined, compact: boolean, known?: FigureSize): FigureBox {
  const row = useContext(ImageRowContext);
  const [slot] = useState(() => Symbol("picture"));
  const size = known ?? figureSize(sizeKey);
  const ratio = size === undefined ? UNKNOWN_RATIO : size.width / size.height;
  const inRow = row !== undefined && !compact;
  useLayoutEffect(() => {
    if (!inRow || sizeKey === undefined) return undefined;
    row.report(slot, ratio);
    return undefined;
  }, [inRow, row, slot, ratio, sizeKey]);
  useLayoutEffect(() => () => row?.withdraw(slot), [row, slot]);
  if (sizeKey === undefined) return { style: undefined, className: "" };
  return {
    style: {
      "--ratio": String(ratio),
      ...(size === undefined ? {} : { "--natural-w": `${size.width}px` }),
    } as CSSProperties,
    className: compact ? " is-thumb" : inRow ? "" : " is-single",
  };
}

/** Lays out a placeholder for a reply picture exactly where the picture will be. */
export function PictureSlot({
  sizeKey,
  compact = false,
  children,
}: {
  readonly sizeKey: string | undefined;
  readonly compact?: boolean;
  readonly children: (box: FigureBox) => ReactNode;
}) {
  return <>{children(useFigureBox(sizeKey, compact))}</>;
}

/**
 * One picture. `sizeKey` (the content hash) marks a reply picture: it is laid
 * out at its own ratio and remembers its natural size. Without it the tile is
 * the uploaded-image tile it always was.
 */
export function ImageTile({
  image,
  sizeKey,
  compact = false,
}: {
  readonly image: GalleryImage;
  readonly sizeKey?: string;
  readonly compact?: boolean;
}) {
  const open = useGalleryImage(image);
  // Kept with the content it belongs to, so a tile reused for another picture
  // never lays that one out at this one's size.
  const [loaded, setLoaded] = useState<{ readonly key: string; readonly size: FigureSize } | undefined>(undefined);
  const box = useFigureBox(sizeKey, compact, loaded?.key === sizeKey ? loaded?.size : undefined);
  const imageRef = useRef<HTMLImageElement>(null);
  const measure = useCallback((element: HTMLImageElement | null) => {
    if (sizeKey === undefined || element === null || !element.complete) return;
    // A size already known wins: it came from the content itself (an SVG's
    // own markup, which an `<img>` reports only as a default), or from
    // another tile of the same picture that loaded first.
    const known = figureSize(sizeKey);
    if (known !== undefined) {
      setLoaded({ key: sizeKey, size: known });
      return;
    }
    const { naturalWidth: width, naturalHeight: height } = element;
    if (width <= 0 || height <= 0) return;
    rememberFigureSize(sizeKey, { width, height });
    setLoaded({ key: sizeKey, size: { width, height } });
  }, [sizeKey]);
  // Bytes already decoded -- the same picture shown a moment ago -- can be
  // complete before React would see a load event.
  useLayoutEffect(() => measure(imageRef.current), [measure, image.src]);
  return (
    <button
      type="button"
      className={`image-tile${box.className}`}
      style={box.style}
      onClick={open}
      aria-label={`View ${image.name}`}
    >
      <img
        ref={imageRef}
        src={image.src}
        alt={image.name}
        loading="lazy"
        decoding="async"
        onLoad={sizeKey === undefined ? undefined : (event) => measure(event.currentTarget)}
      />
    </button>
  );
}

export function ImageGrid({ images }: { readonly images: readonly GalleryImage[] }) {
  if (images.length === 0) return null;
  return (
    <div className="image-row">
      {images.map((image) => <ImageTile key={image.key} image={image} />)}
    </div>
  );
}

function Lightbox({
  images,
  index,
  onIndexChange,
  onClose,
}: {
  readonly images: readonly GalleryImage[];
  readonly index: number;
  readonly onIndexChange: (index: number) => void;
  readonly onClose: () => void;
}) {
  const current = images[index]!;
  const many = images.length > 1;
  // Read through a ref so the key handler is not rebound on every step.
  const state = useRef({ index, length: images.length, onIndexChange });
  state.current = { index, length: images.length, onIndexChange };

  useEffect(() => {
    if (!many) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      event.preventDefault();
      const { index: at, length, onIndexChange: change } = state.current;
      change(event.key === "ArrowLeft" ? (at - 1 + length) % length : (at + 1) % length);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [many]);

  const step = (delta: number) => onIndexChange((index + delta + images.length) % images.length);
  // A tall picture -- a long screenshot, a page -- is unreadable fitted to the
  // screen; fit to width it scrolls instead.
  const [fitWidth, setFitWidth] = useState(false);

  return (
    <Dialog.Root open onOpenChange={(next) => { if (!next) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Backdrop className="lightbox-backdrop" />
        <Dialog.Popup
          className={`lightbox-popup${fitWidth ? " is-fit-width" : ""}`}
          aria-label={`Image ${index + 1} of ${images.length}`}
        >
          <Dialog.Title className="sr-only">{current.name}</Dialog.Title>
          <div className="lightbox-stage">
            <img className="lightbox-image" src={current.src} alt={current.name} />
          </div>
          <div className="lightbox-bar">
            {many && (
              <button type="button" className="icon-button" onClick={() => step(-1)} aria-label="Previous image">
                <Icon name="chevron-left" size={18} />
              </button>
            )}
            <span className="lightbox-name">{current.name}</span>
            {many && <span className="lightbox-count">{index + 1} / {images.length}</span>}
            {many && (
              <button type="button" className="icon-button" onClick={() => step(1)} aria-label="Next image">
                <Icon name="chevron" size={18} />
              </button>
            )}
            <button
              type="button"
              className="icon-button"
              aria-pressed={fitWidth}
              onClick={() => setFitWidth((value) => !value)}
              aria-label="Fit to width"
            >
              <Icon name="expand" size={17} />
            </button>
            <a
              className="icon-button"
              href={current.src}
              download={current.fileName ?? current.name}
              aria-label={`Download ${current.name}`}
            >
              <Icon name="download" size={17} />
            </a>
            <Dialog.Close className="icon-button" aria-label="Close image">
              <Icon name="close" size={17} />
            </Dialog.Close>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
