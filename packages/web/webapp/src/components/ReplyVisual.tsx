import { type ReactNode, type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";

import { useDataMode } from "../data-mode";
import { diagramErrorLine, diagramRendererCached, diagramTheme, renderDiagram } from "../diagram-renderer";
import { figureSize, rememberFigureSize } from "../figure-sizes";
import type { MessagePart } from "../types";
import {
  attachVisualFrame,
  claimLiveVisual,
  noteVisualOpening,
  noteVisualSettled,
  releaseLiveVisual,
  type VisualInstance,
  type VisualMessage,
  visualFrozeLastTime,
} from "../visual-instances";
import { Icon } from "./Icon";
import { diagramTitle } from "./ReplyDiagram";
import { ReplyFigure, type ReplyFigureMenuItem } from "./ReplyFigure";
import { useReplyAttachment } from "./ReplyParts";
import { VisualDialog, VisualSourceDialog } from "./VisualDialog";
import "./reply-visual.css";

type ReplyAttachmentPart = Extract<MessagePart, { readonly type: "attachment" }>;

/** Where a visual's page comes from: the durable copy, a capability, or a fresh one. */
export interface VisualAccess {
  /** `/api/v1/uploads/<id>/visual`, when the console keeps a copy. */
  readonly stored: string | undefined;
  /** The part's current `/content` capability, if it holds one. */
  readonly signed: () => string | undefined;
  /** Mints and adopts a fresh capability. */
  readonly mint: (() => Promise<string | undefined>) | undefined;
}

/** A visual is as tall as its content, up to this guard. */
export const VISUAL_MAX_HEIGHT = 4000;
/** The space held for a visual until it reports its height, unless one is remembered. */
const VISUAL_DEFAULT_HEIGHT = 160;
/**
 * Every load starts the frame at this height, whatever is remembered, so a
 * page that follows the viewport settles at the same height on a first visit,
 * a revisit, Reload and a palette change. The remembered height only holds
 * the space meanwhile.
 */
const VISUAL_START_HEIGHT = 160;
/** Lean mode opens visuals up to this size on their own. */
export const LEAN_VISUAL_BYTES = 32 * 1024;
/** Larger visuals always wait for a tap. */
export const LARGE_VISUAL_BYTES = 2 * 1024 * 1024;
/** How long after `load` a visual may take to say it is ready. */
export const VISUAL_READY_TIMEOUT_MS = 2_000;
/** A capability this close to its expiry is minted again before use. */
const VISUAL_ACCESS_MARGIN_MS = 30_000;
const VISUAL_PRELOAD_MARGIN = "600px";

const formatBytes = (size: number): string => {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${Math.round(size / 1024)} KiB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MiB`;
};

const subscribePalette = (listener: () => void): (() => void) => {
  const observer = new MutationObserver(listener);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-console-theme"] });
  return () => observer.disconnect();
};
const paletteSnapshot = (): string => document.documentElement.dataset.consoleTheme ?? "evergreen";

/** The page route for a capability or a stored copy: `/content` becomes `/visual`, the query is kept. */
export function visualPageUrl(contentUrl: string, theme: string): string | undefined {
  const url = new URL(contentUrl, window.location.origin);
  if (url.origin !== window.location.origin || !url.pathname.endsWith("/content") && !url.pathname.endsWith("/visual")) return undefined;
  url.pathname = url.pathname.replace(/\/content$/u, "/visual");
  url.searchParams.set("theme", theme);
  return `${url.pathname}${url.search}`;
}

const nearExpiry = (contentUrl: string): boolean => {
  const expires = Number(new URL(contentUrl, window.location.origin).searchParams.get("expires"));
  return !Number.isFinite(expires) || expires * 1000 - Date.now() < VISUAL_ACCESS_MARGIN_MS;
};

/**
 * The page to load: the durable copy first, else the capability the part
 * holds, else a fresh one. `retry` skips straight to a fresh capability.
 */
async function resolveVisualUrl(access: VisualAccess, theme: string, retry: boolean): Promise<string | undefined> {
  if (!retry && access.stored !== undefined) return visualPageUrl(access.stored, theme);
  let signed = retry ? undefined : access.signed();
  if (signed !== undefined && nearExpiry(signed)) signed = undefined;
  signed ??= await access.mint?.();
  return signed === undefined ? undefined : visualPageUrl(signed, theme);
}

type Status = "waiting" | "gate" | "resolving" | "loading" | "ready" | "failed" | "evicted";
type Gate = "lean" | "large" | "froze";

/**
 * One live instance of a visual: a sandboxed frame that stays hidden behind a
 * placeholder until its page says it is ready. Inline and in the Expand dialog
 * alike; each is its own instance, counted toward the six that may run.
 */
export function VisualFrame({
  part,
  title,
  access,
  explicit = false,
  onReload,
  onEscape,
}: {
  readonly part: ReplyAttachmentPart;
  readonly title: string;
  readonly access: VisualAccess;
  /** Opened on purpose (Expand, a chip): no viewport or Lean wait. */
  readonly explicit?: boolean;
  /** Registers this instance's reload, for a menu. */
  readonly onReload?: (reload: () => void) => void;
  /** An Escape the page did not handle; only the Expand dialog listens. */
  readonly onEscape?: () => void;
}) {
  const hash = part.integrityId;
  const lean = useDataMode() === "lean";
  const theme = useSyncExternalStore(subscribePalette, paletteSnapshot, () => "evergreen");
  const lazy = !explicit && typeof IntersectionObserver === "function";
  const [status, setStatus] = useState<Status>(lazy ? "waiting" : "resolving");
  const [gate, setGate] = useState<Gate | undefined>(undefined);
  const [asked, setAsked] = useState(explicit);
  const [retry, setRetry] = useState(false);
  const [run, setRun] = useState(0);
  const [url, setUrl] = useState<string | undefined>(undefined);
  /** What this load's page reported; undefined until it does. */
  const [height, setHeight] = useState<number | undefined>(undefined);
  const [reserve] = useState(() => figureSize(hash)?.height ?? VISUAL_DEFAULT_HEIGHT);
  const [controls, setControls] = useState(false);
  const slotRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const readyRef = useRef(false);
  const onEscapeRef = useRef(onEscape);
  onEscapeRef.current = onEscape;
  const timerRef = useRef<number | undefined>(undefined);
  const leanRef = useRef(lean);
  leanRef.current = lean;
  const accessRef = useRef(access);
  accessRef.current = access;
  const retryRef = useRef(retry);
  retryRef.current = retry;
  const frameShown = status === "loading" || status === "ready";

  // The instance the page-wide registry routes this frame's messages to.
  const instanceRef = useRef<VisualInstance | null>(null);
  instanceRef.current ??= {
    element: () => slotRef.current,
    unload: () => setStatus("evicted"),
    receive: (message: VisualMessage, reply) => {
      switch (message.type) {
        case "ready":
          readyRef.current = true;
          window.clearTimeout(timerRef.current);
          setControls(message.controls);
          setStatus((current) => current === "loading" ? "ready" : current);
          return;
        case "size": {
          // Past the guard the page scrolls inside its frame.
          const next = Math.max(0, Math.min(VISUAL_MAX_HEIGHT, Math.ceil(message.height)));
          setHeight(next);
          const width = slotRef.current?.clientWidth ?? 0;
          if (next > 0 && width > 0) rememberFigureSize(hash, { width, height: next });
          return;
        }
        case "alive":
          noteVisualSettled(hash, instanceRef.current!);
          return;
        case "escape":
          onEscapeRef.current?.();
          return;
        case "diagram":
          void (async () => {
            try {
              if (leanRef.current && !(await diagramRendererCached())) throw new Error("Diagrams are not drawn in Lean mode.");
              const drawn = await renderDiagram(message.code, diagramTheme());
              reply({
                type: "diagram",
                id: message.id,
                url: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(drawn.svg)}`,
                width: drawn.width,
                height: drawn.height,
                title: diagramTitle(message.code),
              });
            } catch (error) {
              reply({ type: "diagram", id: message.id, error: diagramErrorLine(error) });
            }
          })();
      }
    },
  };
  const instance = instanceRef.current;

  /** Start over from the URL, as on a first open. */
  const restart = useCallback(() => {
    setRetry(false);
    setRun((value) => value + 1);
    setStatus("resolving");
  }, []);
  useEffect(() => { onReload?.(restart); }, [onReload, restart]);

  // Load as it comes within 600px of the viewport. A visual unloaded to make
  // room comes back the same way, once it has left that zone.
  useEffect(() => {
    if (!lazy || (status !== "waiting" && status !== "evicted")) return undefined;
    const slot = slotRef.current;
    if (slot === null) return undefined;
    let away = status === "waiting";
    const observer = new IntersectionObserver((entries) => {
      const near = entries.some((entry) => entry.isIntersecting);
      if (!near) {
        away = true;
        return;
      }
      if (!away) return;
      observer.disconnect();
      setStatus("resolving");
    }, { rootMargin: VISUAL_PRELOAD_MARGIN });
    observer.observe(slot);
    return () => observer.disconnect();
  }, [lazy, status]);

  // Before anything is fetched: a visual too large for the link, or one that
  // did not finish opening last time, waits for a tap.
  useEffect(() => {
    if (status !== "resolving" || asked) return;
    const reason: Gate | undefined = part.sizeBytes > LARGE_VISUAL_BYTES ? "large"
      : lean && part.sizeBytes > LEAN_VISUAL_BYTES ? "lean"
        : visualFrozeLastTime(hash) ? "froze" : undefined;
    if (reason === undefined) return;
    setGate(reason);
    setStatus("gate");
  }, [asked, hash, lean, part.sizeBytes, status]);

  useEffect(() => {
    if (status !== "resolving") return undefined;
    if (!asked && (part.sizeBytes > LARGE_VISUAL_BYTES || (lean && part.sizeBytes > LEAN_VISUAL_BYTES) || visualFrozeLastTime(hash))) {
      return undefined;
    }
    let current = true;
    void resolveVisualUrl(accessRef.current, theme, retryRef.current).then(
      (resolved) => {
        if (!current) return;
        if (resolved === undefined) {
          setStatus("failed");
          return;
        }
        readyRef.current = false;
        setHeight(undefined);
        setUrl(resolved);
        setStatus("loading");
      },
      () => { if (current) setStatus("failed"); },
    );
    return () => { current = false; };
  }, [asked, hash, lean, part.sizeBytes, run, status, theme]);

  // A palette change is a new page.
  const themeRef = useRef(theme);
  useEffect(() => {
    if (themeRef.current === theme) return;
    themeRef.current = theme;
    if (status === "loading" || status === "ready") restart();
  }, [restart, status, theme]);

  // Counted and noted before the frame navigates; released when it closes.
  useLayoutEffect(() => {
    if (!frameShown || url === undefined) return undefined;
    const frame = frameRef.current?.contentWindow;
    claimLiveVisual(instance);
    noteVisualOpening(hash, instance);
    const detach = frame === null || frame === undefined ? () => undefined : attachVisualFrame(frame, instance);
    return () => {
      window.clearTimeout(timerRef.current);
      detach();
      releaseLiveVisual(instance);
      noteVisualSettled(hash, instance);
    };
  }, [frameShown, hash, instance, url]);

  useEffect(() => () => {
    window.clearTimeout(timerRef.current);
    releaseLiveVisual(instance);
    noteVisualSettled(hash, instance);
  }, [hash, instance]);

  const onLoad = () => {
    if (readyRef.current) return;
    window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      if (readyRef.current) return;
      // The page loaded and never said it was ready: an expired or refused
      // address, most likely. A fresh capability gets one more try.
      if (!retryRef.current && accessRef.current.mint !== undefined) {
        setRetry(true);
        setRun((value) => value + 1);
        setStatus("resolving");
        return;
      }
      setStatus("failed");
    }, VISUAL_READY_TIMEOUT_MS);
  };

  const open = () => {
    setAsked(true);
    setGate(undefined);
    setStatus("resolving");
  };

  if (status === "failed") {
    return (
      <div className="reply-diagram-note reply-visual-failed" role="note">
        <Icon name="alert" size={14} />
        <span>Couldn’t load this visual.</span>
        <button type="button" onClick={() => { setAsked(true); restart(); }}>Retry</button>
      </div>
    );
  }

  const box = Math.max(48, (height ?? reserve) - 8);
  let cover: ReactNode = null;
  if (status === "gate") {
    cover = (
      <button type="button" className="reply-visual-gate" onClick={open} aria-label={gate === "froze" ? `Open ${title}. It didn’t finish loading last time` : `Open ${title}, ${formatBytes(part.sizeBytes)}`}>
        <span className="reply-visual-gate-title">{title}</span>
        <span aria-hidden="true">
          {gate === "froze" ? "Didn’t finish loading last time. Tap to open" : `Tap to open · ${formatBytes(part.sizeBytes)}`}
        </span>
      </button>
    );
  } else if (status === "evicted") {
    // Unloaded to make room for a sixth: one tap brings it back.
    cover = (
      <button type="button" className="reply-visual-gate is-quiet" onClick={open} aria-label={`Open ${title}`}>
        <span className="reply-visual-gate-title">{title}</span>
        <span aria-hidden="true">Tap to open</span>
      </button>
    );
  } else if (status !== "ready") {
    cover = (
      <div className="reply-visual-pending" role="img" aria-busy="true" aria-label={`Loading ${title}`}>
        <span>{title}</span>
      </div>
    );
  }

  return (
    <div ref={slotRef} className="reply-visual-slot" style={status === "ready" ? undefined : { height: box }}>
      {frameShown && url !== undefined && (
        <iframe
          key={`${url}#${run}`}
          ref={frameRef}
          className={`reply-visual${status === "ready" ? "" : " is-waiting"}`}
          title={title}
          sandbox="allow-scripts"
          // A page may keep the screen on. The sandboxed frame's origin is
          // opaque: WebKit grants the lock only with `*`, Chrome either way.
          allow="screen-wake-lock *"
          referrerPolicy="no-referrer"
          tabIndex={status === "ready" && controls ? 0 : -1}
          src={url}
          onLoad={onLoad}
          style={{ height: height ?? VISUAL_START_HEIGHT }}
        />
      )}
      {cover}
    </div>
  );
}

/** A download that did not start, told to the reader where they asked for it. */
function DownloadFailure({ state, status }: { readonly state: string; readonly status: string }) {
  if (state !== "error" && state !== "expired" && state !== "unavailable") return null;
  return (
    <p className="reply-diagram-note reply-visual-download" role="alert">
      <Icon name="alert" size={14} />
      <span>{status}</span>
    </p>
  );
}

/** The Expand dialog and View source, shared by the figure and the chip. */
function useVisualDialogs(part: ReplyAttachmentPart, title: string, returnFocus: RefObject<HTMLElement | null>) {
  const file = useReplyAttachment(part);
  const [expanded, setExpanded] = useState(false);
  const [source, setSource] = useState(false);
  const reloadRef = useRef<(() => void) | undefined>(undefined);
  const registerReload = useCallback((reload: () => void) => { reloadRef.current = reload; }, []);
  // An Escape inside the page closes this dialog only, and focus goes back.
  const closeFromPage = useCallback(() => {
    setExpanded(false);
    window.setTimeout(() => returnFocus.current?.focus(), 0);
  }, [returnFocus]);
  const dialogs = (
    <>
      {expanded && (
        <VisualDialog
          title={title}
          onClose={() => setExpanded(false)}
          returnFocus={returnFocus}
          menu={[
            { label: "Reload", icon: "refresh", onSelect: () => reloadRef.current?.() },
            { label: "View source", icon: "terminal", onSelect: () => setSource(true) },
            { label: "Download file", icon: "download", onSelect: file.visual.download },
          ]}
        >
          <VisualFrame part={part} title={title} access={file.visual} explicit onReload={registerReload} onEscape={closeFromPage} />
          <DownloadFailure state={file.downloadState} status={file.downloadStatus} />
        </VisualDialog>
      )}
      {source && <VisualSourceDialog title={title} read={file.visual.readSource} onClose={() => setSource(false)} />}
    </>
  );
  return { file, dialogs, expand: () => setExpanded(true), viewSource: () => setSource(true) };
}

/**
 * An HTML visual placed on a line of its own: the live page, transparent and
 * unframed at its natural height, with the caption bar beneath.
 */
export function ReplyVisual({ part, title }: { readonly part: ReplyAttachmentPart; readonly title: string }) {
  const expandRef = useRef<HTMLButtonElement>(null);
  const { file, dialogs, expand, viewSource } = useVisualDialogs(part, title, expandRef);
  const [hidden, setHidden] = useState(false);
  const reloadRef = useRef<(() => void) | undefined>(undefined);
  const registerReload = useCallback((reload: () => void) => { reloadRef.current = reload; }, []);
  const menu: ReplyFigureMenuItem[] = [
    { label: "Reload", icon: "refresh", onSelect: () => { setHidden(false); reloadRef.current?.(); } },
    hidden
      ? { label: "Show", icon: "eye", onSelect: () => setHidden(false) }
      : { label: "Hide", icon: "eye-off", onSelect: () => setHidden(true) },
    { label: "View source", icon: "terminal", onSelect: viewSource },
    { label: "Download file", icon: "download", onSelect: file.visual.download },
  ];
  return (
    <>
      <ReplyFigure title={title} menu={menu} onExpand={expand} expandRef={expandRef} className="reply-visual-figure">
        {!hidden && <VisualFrame part={part} title={title} access={file.visual} onReload={registerReload} />}
        <DownloadFailure state={file.downloadState} status={file.downloadStatus} />
      </ReplyFigure>
      {dialogs}
    </>
  );
}

/** An HTML visual inside a sentence or a table cell: a chip that opens it in the Expand dialog. */
export function VisualChip({ part, title }: { readonly part: ReplyAttachmentPart; readonly title: string }) {
  const chipRef = useRef<HTMLButtonElement>(null);
  const { dialogs, expand } = useVisualDialogs(part, title, chipRef);
  return (
    <>
      <button ref={chipRef} type="button" className="reply-chip" onClick={expand}>
        <Icon name="expand" size={13} /><span>{title}</span>
        <span className="sr-only">, open visual</span>
      </button>
      {dialogs}
    </>
  );
}
