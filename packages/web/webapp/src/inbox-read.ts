import type { InboxIndexEntry } from "./types";

/** The fields read state is decided on; an Inbox row and its index entry both carry them. */
export type InboxReadable = Pick<InboxIndexEntry, "id" | "threadId" | "createdAt" | "revision" | "markedRead">;

/**
 * What THIS DEVICE has read in the Inbox.
 *
 * Device-local, like the sidebar's unread dots: nothing here is sent to the
 * server, every tab on the origin shares it, and clearing site data clears it.
 * Kept apart from the sidebar's seen map on purpose: that map seeds a
 * conversation as read the first time it is LISTED, which would mark a
 * scheduled result read the moment its new conversation appeared. Here only
 * three things read a row:
 *
 * - `through`: everything at or before one row, which "Mark all read" moves to
 *   the newest row the operator was shown. Rows that arrive later are newer and
 *   stay unread. A device's first Inbox load seeds it at the newest row, so a
 *   fresh device does not open on a month of history shouting at it.
 * - `read`: rows opened from the Inbox.
 * - `viewed`: the revision of each conversation this device has had ON SCREEN.
 *   A row recorded at or before that revision was already seen in place.
 */
export const INBOX_READ_STORAGE_KEY = "mono-agent.web.inbox-read";
/** Bounds for the two lists; losing an old entry can only make an old row unread. */
export const INBOX_READ_ID_LIMIT = 300;
export const INBOX_VIEWED_THREAD_LIMIT = 300;

export interface InboxPosition {
  readonly at: string;
  readonly id: string;
}

export interface InboxReadState {
  readonly seeded: boolean;
  readonly through?: InboxPosition;
  readonly read: readonly string[];
  readonly viewed: ReadonlyMap<string, number>;
}

export const EMPTY_INBOX_READ: InboxReadState = { seeded: false, read: [], viewed: new Map() };

/** Newest-first order: the newer row compares greater. */
export const compareInboxPosition = (left: InboxPosition, right: InboxPosition): number =>
  left.at === right.at ? (left.id === right.id ? 0 : left.id < right.id ? -1 : 1) : left.at < right.at ? -1 : 1;

const positionOf = (item: Pick<InboxReadable, "createdAt" | "id">): InboxPosition => ({ at: item.createdAt, id: item.id });

export const isInboxItemRead = (item: InboxReadable, state: InboxReadState): boolean => {
  if (item.markedRead === true) return true;
  if (state.through !== undefined && compareInboxPosition(positionOf(item), state.through) <= 0) return true;
  if (state.read.includes(item.id)) return true;
  const viewed = state.viewed.get(item.threadId);
  return item.revision !== undefined && viewed !== undefined && viewed >= item.revision;
};

const newestOf = (items: readonly Pick<InboxReadable, "createdAt" | "id">[]): InboxPosition | undefined => {
  let newest: InboxPosition | undefined;
  for (const item of items) {
    const position = positionOf(item);
    if (newest === undefined || compareInboxPosition(position, newest) > 0) newest = position;
  }
  return newest;
};

const laterOf = (left: InboxPosition | undefined, right: InboxPosition | undefined): InboxPosition | undefined =>
  left === undefined ? right : right === undefined ? left : compareInboxPosition(left, right) >= 0 ? left : right;

const boundedIds = (ids: readonly string[]): readonly string[] =>
  ids.length > INBOX_READ_ID_LIMIT ? ids.slice(ids.length - INBOX_READ_ID_LIMIT) : ids;

const boundedViewed = (viewed: ReadonlyMap<string, number>): ReadonlyMap<string, number> => {
  if (viewed.size <= INBOX_VIEWED_THREAD_LIMIT) return viewed;
  return new Map([...viewed].slice(viewed.size - INBOX_VIEWED_THREAD_LIMIT));
};

/** First load on this device: what is already there counts as read. */
export const seedInboxRead = (state: InboxReadState, items: readonly InboxReadable[]): InboxReadState => {
  if (state.seeded) return state;
  const newest = newestOf(items);
  return { ...state, seeded: true, ...(newest === undefined ? {} : { through: laterOf(state.through, newest)! }) };
};

/**
 * Read through the newest row the operator was SHOWN, never "now": a row that
 * arrives while the button is being pressed is newer and stays unread.
 */
export const markAllInboxRead = (state: InboxReadState, shown: readonly InboxReadable[]): InboxReadState => {
  const through = laterOf(state.through, newestOf(shown));
  if (through === undefined) return { ...state, seeded: true };
  return {
    ...state,
    seeded: true,
    through,
    read: state.read.filter((id) => !shown.some((item) => item.id === id && compareInboxPosition(positionOf(item), through) <= 0)),
  };
};

export const markInboxItemRead = (state: InboxReadState, item: InboxReadable): InboxReadState =>
  isInboxItemRead(item, state) ? state : { ...state, read: boundedIds([...state.read, item.id]) };

/** Whether a row sits at or before the device's read-through position. */
export const isThroughInboxPosition = (item: Pick<InboxReadable, "createdAt" | "id">, state: InboxReadState): boolean =>
  state.through !== undefined && compareInboxPosition(positionOf(item), state.through) <= 0;

/**
 * Fold read rows into `through` when the device knows EVERY row after it.
 *
 * `newerThanThrough` must be the complete set of rows after `through`. The
 * position then moves over the oldest run of rows that are read by any rule,
 * and stops at the first unread one, so the next count only has to look at
 * rows newer than that. Explicit reads it now covers are dropped.
 */
export const compactInboxRead = (state: InboxReadState, newerThanThrough: readonly InboxReadable[]): InboxReadState => {
  const ascending = [...newerThanThrough].sort((left, right) => compareInboxPosition(positionOf(left), positionOf(right)));
  let through = state.through;
  for (const entry of ascending) {
    if (!isInboxItemRead(entry, state)) break;
    through = positionOf(entry);
  }
  if (through === state.through) return state;
  const covered = new Set(ascending.filter((entry) => compareInboxPosition(positionOf(entry), through!) <= 0).map((entry) => entry.id));
  return { ...state, through: through!, read: state.read.filter((id) => !covered.has(id)) };
};

/** Upward only: a conversation was on screen at this revision. */
export const noteInboxThreadViewed = (state: InboxReadState, threadId: string, revision: number): InboxReadState => {
  if (!Number.isSafeInteger(revision) || (state.viewed.get(threadId) ?? -1) >= revision) return state;
  const viewed = new Map(state.viewed);
  viewed.delete(threadId);
  viewed.set(threadId, revision);
  return { ...state, viewed: boundedViewed(viewed) };
};

/** Two tabs are two readings of one device: merge upward, never back. */
export const mergeInboxRead = (left: InboxReadState, right: InboxReadState): InboxReadState => {
  const viewed = new Map(left.viewed);
  for (const [threadId, revision] of right.viewed) {
    if ((viewed.get(threadId) ?? -1) < revision) {
      viewed.delete(threadId);
      viewed.set(threadId, revision);
    }
  }
  const through = laterOf(left.through, right.through);
  return {
    seeded: left.seeded || right.seeded,
    ...(through === undefined ? {} : { through }),
    read: boundedIds([...new Set([...left.read, ...right.read])]),
    viewed: boundedViewed(viewed),
  };
};

const isPosition = (value: unknown): value is InboxPosition =>
  value !== null && typeof value === "object"
  && typeof (value as { at?: unknown }).at === "string" && typeof (value as { id?: unknown }).id === "string";

/** Whatever a device wrote, which an older or newer build may have shaped differently. */
export const parseInboxRead = (raw: string | null): InboxReadState => {
  if (raw === null) return EMPTY_INBOX_READ;
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return EMPTY_INBOX_READ; }
  if (value === null || typeof value !== "object" || (value as { version?: unknown }).version !== 1) return EMPTY_INBOX_READ;
  const record = value as { seeded?: unknown; through?: unknown; read?: unknown; viewed?: unknown };
  const read = Array.isArray(record.read) ? record.read.filter((id): id is string => typeof id === "string") : [];
  const viewed = new Map<string, number>();
  if (Array.isArray(record.viewed)) {
    for (const entry of record.viewed) {
      if (Array.isArray(entry) && typeof entry[0] === "string" && Number.isSafeInteger(entry[1])) viewed.set(entry[0], entry[1] as number);
    }
  }
  return {
    seeded: record.seeded === true,
    ...(isPosition(record.through) ? { through: { at: record.through.at, id: record.through.id } } : {}),
    read: boundedIds(read),
    viewed: boundedViewed(viewed),
  };
};

export const serializeInboxRead = (state: InboxReadState): string => JSON.stringify({
  version: 1,
  seeded: state.seeded,
  ...(state.through === undefined ? {} : { through: state.through }),
  read: state.read,
  viewed: [...state.viewed],
});

/**
 * The device's one reading, shared by every component in this tab and adopted
 * from other tabs through the `storage` event.
 */
let current: InboxReadState | undefined;
const listeners = new Set<() => void>();

const load = (): InboxReadState => {
  try { return parseInboxRead(localStorage.getItem(INBOX_READ_STORAGE_KEY)); } catch { return EMPTY_INBOX_READ; }
};

export const inboxReadSnapshot = (): InboxReadState => {
  current ??= load();
  return current;
};

export const updateInboxRead = (update: (state: InboxReadState) => InboxReadState): void => {
  const before = inboxReadSnapshot();
  // Another tab may have written since this one last looked: start from both.
  const stored = load();
  const base = mergeInboxRead(before, stored);
  const next = update(base);
  const serialized = serializeInboxRead(next);
  if (serialized === serializeInboxRead(before)) return;
  current = next;
  try { localStorage.setItem(INBOX_READ_STORAGE_KEY, serialized); } catch { /* storage refused: this tab still knows */ }
  for (const listener of [...listeners]) listener();
};

export const subscribeInboxRead = (listener: () => void): (() => void) => {
  listeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (event.key !== null && event.key !== INBOX_READ_STORAGE_KEY) return;
    const adopted = event.key === null ? load() : mergeInboxRead(inboxReadSnapshot(), parseInboxRead(event.newValue));
    current = adopted;
    listener();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
};

/** Called by the console whenever a conversation is ON SCREEN at a revision. */
export const noteInboxConversationViewed = (threadId: string, revision: number): void => {
  const state = inboxReadSnapshot();
  if ((state.viewed.get(threadId) ?? -1) >= revision) return;
  updateInboxRead((latest) => noteInboxThreadViewed(latest, threadId, revision));
};

/** Test seam: forget the cached reading so the next read comes from storage. */
export const resetInboxReadCache = (): void => {
  current = undefined;
  for (const listener of [...listeners]) listener();
};
