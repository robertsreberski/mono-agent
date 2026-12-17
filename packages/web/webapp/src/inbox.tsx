import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { api } from "./api";
import {
  compactInboxRead,
  inboxReadSnapshot,
  isInboxItemRead,
  isThroughInboxPosition,
  markAllInboxRead,
  markInboxItemRead,
  seedInboxRead,
  subscribeInboxRead,
  updateInboxRead,
  type InboxReadable,
  type InboxReadState,
} from "./inbox-read";
import type { InboxIndexEntry, InboxItem } from "./types";

/**
 * Window event that says the Inbox may have moved. The console store
 * dispatches it for the server's `inbox.changed` hint, for every (re)connected
 * stream's `ready`, and for listing changes that can hide a row.
 */
export const INBOX_CHANGED_EVENT = "mono-agent:inbox-changed";
/**
 * Window event carrying one conversation summary the console just heard
 * (`{ id, title, archived, readRevision }`). The Inbox re-reads only when a
 * conversation it shows changed title, archive shelf or agent read watermark.
 */
export const INBOX_THREAD_EVENT = "mono-agent:inbox-thread";
export interface InboxThreadSignal {
  readonly id: string;
  readonly title: string;
  readonly archived: boolean;
  readonly readRevision?: number;
}

/** Rows per "Show older" page. */
export const INBOX_PAGE_SIZE = 30;
/** Rows one request may re-read when refreshing what is drawn. */
const INBOX_REFRESH_REQUEST = 100;
/**
 * The most rows drawn at once. Paging past it drops the NEWEST pages, so all
 * 30 days stay reachable while memory stays bounded; "Back to newest" returns.
 */
export const INBOX_WINDOW_LIMIT = 300;
/** Index rows per request, and requests per refresh: a bounded unread count. */
const INBOX_INDEX_REQUEST = 300;
const INBOX_INDEX_REQUESTS = 3;
const REFRESH_COALESCE_MS = 150;

export type InboxStatus = "idle" | "loading" | "ready" | "error";

/** One request's worth of drawn rows and the cursor that asked for it. */
interface Segment {
  readonly before?: string;
  readonly items: readonly InboxItem[];
}

interface UnreadIndex {
  /** Every row newer than the device's read-through position that the index reached. */
  readonly entries: readonly InboxIndexEntry[];
  /** The index reached the read-through position or the end of history. */
  readonly complete: boolean;
}

export interface InboxContextValue {
  /** False outside a provider: the bell still opens an Inbox that says so. */
  readonly available: boolean;
  readonly status: InboxStatus;
  readonly items: readonly InboxItem[];
  readonly hasOlder: boolean;
  /** Newer rows were dropped from what is drawn to keep it bounded. */
  readonly hasNewer: boolean;
  readonly loadingOlder: boolean;
  readonly error: string | null;
  /** Unread rows the index counted, across pages. */
  readonly unreadCount: number;
  /** Older rows beyond the bounded index may also be unread. */
  readonly unreadMayBeMore: boolean;
  readonly isUnread: (item: InboxItem) => boolean;
  readonly refresh: () => void;
  readonly loadOlder: () => void;
  readonly backToNewest: () => void;
  readonly markRead: (item: InboxItem) => void;
  /** Reads through the newest row the device knows of, never through later arrivals. */
  readonly markAllRead: () => void;
}

const noop = () => undefined;
const InboxContext = createContext<InboxContextValue>({
  available: false,
  status: "idle",
  items: [],
  hasOlder: false,
  hasNewer: false,
  loadingOlder: false,
  error: null,
  unreadCount: 0,
  unreadMayBeMore: false,
  isUnread: () => false,
  refresh: noop,
  loadOlder: noop,
  backToNewest: noop,
  markRead: noop,
  markAllRead: noop,
});

export const useInbox = (): InboxContextValue => useContext(InboxContext);

export const useInboxReadState = (): InboxReadState =>
  useSyncExternalStore(subscribeInboxRead, inboxReadSnapshot, inboxReadSnapshot);

const flatten = (segments: readonly Segment[]): readonly InboxItem[] => segments.flatMap((segment) => segment.items);

/** Drop whole leading segments until the window is bounded; never the last one. */
export const trimInboxWindow = <T extends { readonly items: readonly unknown[] }>(segments: readonly T[], limit: number): readonly T[] => {
  let trimmed = segments;
  while (trimmed.length > 1 && trimmed.reduce((total, segment) => total + segment.items.length, 0) > limit) trimmed = trimmed.slice(1);
  return trimmed;
};

/** Badge copy: the counted figure, with "+" when older rows may add to it. */
export const inboxBadgeText = (count: number, mayBeMore = false): string =>
  count > 99 ? "99+" : `${String(count)}${mayBeMore ? "+" : ""}`;

/** FNV-1a: enough to notice a rename without holding the title. */
const titleFingerprint = (title: string): number => {
  let hash = 0x811c9dc5;
  for (let index = 0; index < title.length; index += 1) hash = Math.imul(hash ^ title.charCodeAt(index), 0x01000193);
  return hash >>> 0;
};

const errorText = (error: unknown): string =>
  error instanceof Error && error.message.length > 0 ? error.message : "The Inbox could not be loaded.";

/**
 * Read the unread index newest-first until it reaches the device's
 * read-through position, the end of history, or its request budget.
 */
async function readUnreadIndex(state: InboxReadState, signal: AbortSignal): Promise<UnreadIndex & { readonly newest?: InboxIndexEntry }> {
  const entries: InboxIndexEntry[] = [];
  let newest: InboxIndexEntry | undefined;
  let before: string | undefined;
  for (let request = 0; request < INBOX_INDEX_REQUESTS; request += 1) {
    const page = await api.inboxIndex({ limit: INBOX_INDEX_REQUEST, ...(before === undefined ? {} : { before }) }, signal);
    newest ??= page.entries[0];
    for (const entry of page.entries) {
      if (isThroughInboxPosition(entry, state)) return { entries, complete: true, ...(newest === undefined ? {} : { newest }) };
      entries.push(entry);
    }
    if (page.nextCursor === undefined) return { entries, complete: true, ...(newest === undefined ? {} : { newest }) };
    before = page.nextCursor;
  }
  return { entries, complete: false, ...(newest === undefined ? {} : { newest }) };
}

export function InboxProvider({ children }: { readonly children: ReactNode }) {
  const [segments, setSegments] = useState<readonly Segment[]>([]);
  const [nextCursor, setNextCursor] = useState<string | undefined>(undefined);
  const [index, setIndex] = useState<UnreadIndex>({ entries: [], complete: true });
  const [status, setStatus] = useState<InboxStatus>("idle");
  const [error, setError] = useState<string | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const readState = useInboxReadState();
  const segmentsRef = useRef(segments);
  segmentsRef.current = segments;
  const nextCursorRef = useRef(nextCursor);
  nextCursorRef.current = nextCursor;
  /** Bumped by every refresh; an answer from an earlier one is dropped. */
  const generationRef = useRef(0);
  const controllerRef = useRef<AbortController | null>(null);
  const timerRef = useRef<number | undefined>(undefined);
  const mountedRef = useRef(true);
  const loadingOlderRef = useRef(false);
  const indexRef = useRef(index);
  indexRef.current = index;
  /**
   * A short fingerprint of the last title heard per DRAWN conversation, never
   * the title itself; pruned to what is drawn, so it is bounded by the window.
   */
  const titlesRef = useRef(new Map<string, number>());

  /**
   * Re-read exactly the window that is drawn, from where it starts, plus the
   * unread index. Replacing the window wholesale is what keeps a burst from
   * leaving a hole and a deleted conversation from lingering in older pages.
   */
  const load = useCallback(async (fromTop = false) => {
    const generation = ++generationRef.current;
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    loadingOlderRef.current = false;
    setLoadingOlder(false);
    setStatus((current) => current === "ready" ? current : "loading");
    const held = fromTop ? [] : segmentsRef.current;
    const start = held[0]?.before;
    const target = Math.min(INBOX_WINDOW_LIMIT, Math.max(INBOX_PAGE_SIZE, flatten(held).length));
    try {
      const [window, unread] = await Promise.all([
        (async () => {
          const fetched: Segment[] = [];
          let before = start;
          let count = 0;
          let next: string | undefined;
          do {
            const page = await api.inbox({ limit: Math.min(INBOX_REFRESH_REQUEST, target - count), ...(before === undefined ? {} : { before }) }, controller.signal);
            fetched.push({ ...(before === undefined ? {} : { before }), items: page.items });
            count += page.items.length;
            next = page.nextCursor;
            before = next;
          } while (next !== undefined && count < target);
          return { segments: fetched, next };
        })(),
        readUnreadIndex(inboxReadSnapshot(), controller.signal),
      ]);
      if (!mountedRef.current || generation !== generationRef.current) return;
      // A device's first look counts what is already there as read.
      updateInboxRead((state) => {
        const seeded = seedInboxRead(state, unread.newest === undefined ? [] : [unread.newest]);
        // The index is complete only up to the position it was read against.
        return unread.complete && seeded === state ? compactInboxRead(seeded, unread.entries) : seeded;
      });
      setSegments(window.segments);
      setNextCursor(window.next);
      setIndex({ entries: unread.entries, complete: unread.complete });
      setError(null);
      setStatus("ready");
    } catch (failure) {
      if (controller.signal.aborted || !mountedRef.current || generation !== generationRef.current) return;
      setError(errorText(failure));
      setStatus("error");
    }
  }, []);

  const refresh = useCallback(() => {
    if (timerRef.current !== undefined) return;
    timerRef.current = window.setTimeout(() => {
      timerRef.current = undefined;
      void load();
    }, REFRESH_COALESCE_MS);
  }, [load]);

  const loadOlder = useCallback(() => {
    const cursor = nextCursorRef.current;
    if (cursor === undefined || loadingOlderRef.current) return;
    const generation = generationRef.current;
    const signal = controllerRef.current?.signal;
    loadingOlderRef.current = true;
    setLoadingOlder(true);
    void api.inbox({ limit: INBOX_PAGE_SIZE, before: cursor }, signal).then((page) => {
      // A refresh since this was asked re-read the window; this page may no
      // longer follow it.
      if (!mountedRef.current || generation !== generationRef.current) return;
      setSegments((current) => trimInboxWindow([...current, { before: cursor, items: page.items }], INBOX_WINDOW_LIMIT));
      setNextCursor(page.nextCursor);
      setError(null);
    }, (failure: unknown) => {
      if (mountedRef.current && generation === generationRef.current && signal?.aborted !== true) setError(errorText(failure));
    }).finally(() => {
      if (mountedRef.current && generation === generationRef.current) {
        loadingOlderRef.current = false;
        setLoadingOlder(false);
      }
    });
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void load();
    const onChanged = () => refresh();
    const onVisible = () => { if (document.visibilityState === "visible") refresh(); };
    const onThread = (event: Event) => {
      const signal = (event as CustomEvent<InboxThreadSignal | undefined>).detail;
      if (signal === undefined) return;
      const readMoved = (entries: readonly InboxReadable[]) => signal.readRevision !== undefined
        && entries.some((entry) => entry.revision !== undefined && (signal.readRevision! >= entry.revision) !== (entry.markedRead === true));
      const rows = flatten(segmentsRef.current).filter((item) => item.threadId === signal.id);
      if (rows.length === 0) {
        // Not drawn, but it may be counted: an agent read moves the badge.
        if (readMoved(indexRef.current.entries.filter((entry) => entry.threadId === signal.id))) refresh();
        return;
      }
      const title = titleFingerprint(signal.title);
      const previous = titlesRef.current.get(signal.id);
      titlesRef.current.set(signal.id, title);
      // The rows carry the server's redacted title; with nothing heard before,
      // a differing title is a rename (or a masked one, re-read at most once).
      const titleMoved = previous === undefined ? rows.some((item) => item.title !== signal.title) : previous !== title;
      const archivedMoved = rows.some((item) => (item.archived === true) !== signal.archived);
      if (archivedMoved || readMoved(rows) || titleMoved) refresh();
    };
    window.addEventListener(INBOX_CHANGED_EVENT, onChanged);
    window.addEventListener(INBOX_THREAD_EVENT, onThread);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      mountedRef.current = false;
      controllerRef.current?.abort();
      if (timerRef.current !== undefined) window.clearTimeout(timerRef.current);
      timerRef.current = undefined;
      window.removeEventListener(INBOX_CHANGED_EVENT, onChanged);
      window.removeEventListener(INBOX_THREAD_EVENT, onThread);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [load, refresh]);

  const items = useMemo(() => flatten(segments), [segments]);
  useEffect(() => {
    const drawn = new Set(items.map((item) => item.threadId));
    for (const id of titlesRef.current.keys()) if (!drawn.has(id)) titlesRef.current.delete(id);
  }, [items]);
  const isUnread = useCallback((item: InboxItem) => !isInboxItemRead(item, readState), [readState]);
  const unreadCount = useMemo(() => index.entries.filter((entry) => !isInboxItemRead(entry, readState)).length, [index, readState]);
  // Rows past the bounded index may be unread -- unless the read-through
  // position already covers its oldest entry (as Mark all read does), when
  // every older row is read too.
  const oldestIndexed = index.entries.at(-1);
  const unreadMayBeMore = !index.complete && (oldestIndexed === undefined || !isThroughInboxPosition(oldestIndexed, readState));
  const markRead = useCallback((item: InboxItem) => updateInboxRead((state) => markInboxItemRead(state, item)), []);
  const markAllRead = useCallback(() => {
    // Everything this device was told about: the drawn rows and the index.
    // A row recorded after these were read is newer, and stays unread.
    const known: InboxReadable[] = [...index.entries, ...items];
    updateInboxRead((state) => markAllInboxRead(state, known));
  }, [index, items]);

  const value = useMemo<InboxContextValue>(() => ({
    available: true,
    status,
    items,
    hasOlder: nextCursor !== undefined,
    hasNewer: segments[0]?.before !== undefined,
    loadingOlder,
    error,
    unreadCount,
    unreadMayBeMore,
    isUnread,
    refresh: () => { void load(); },
    loadOlder,
    backToNewest: () => { void load(true); },
    markRead,
    markAllRead,
  }), [error, isUnread, items, load, loadOlder, loadingOlder, markAllRead, markRead, nextCursor, segments, status, unreadCount, unreadMayBeMore]);

  return <InboxContext.Provider value={value}>{children}</InboxContext.Provider>;
}
