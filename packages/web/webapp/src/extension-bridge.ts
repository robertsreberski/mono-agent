/**
 * The console's side of the "mono-agent for Chrome" side panel.
 *
 * The extension's side-panel page frames this console with
 * `?embed=sidepanel`. The two documents talk only through `postMessage`, and
 * only when ALL of these hold:
 *
 * - the console is actually framed (`window.parent !== window`) and was opened
 *   in embed mode;
 * - the message comes from that parent window (`event.source`);
 * - its origin is one of the `chrome-extension://<id>` origins the server
 *   lists in `bootstrap.browserExtension.ids` (the same list its CSP
 *   `frame-ancestors` names);
 * - it has a known `type` and `version: 1` and every field is in bounds.
 *
 * Anything else is ignored without a reply. Outbound messages are addressed to
 * each allowed extension origin, so nothing reaches any other embedder.
 *
 * The panel opens `/?embed=sidepanel`. The service worker never answers a
 * navigation carrying `embed=` from its precache (`vite.config.ts`), so each
 * time the panel opens it receives the shell with the server's current
 * `frame-ancestors`, even when the precached copy was stored under an older
 * policy. A reload inside the panel stays embedded through `sessionStorage`.
 *
 * Contract (version 1; later fields are optional and additive):
 * - console → panel `{ type: "mono-agent/ready", version: 1, features }` once
 *   the console has booted; `features` lists `pick-ack`, `pick-details` and
 *   `pick-target`. The panel must wait for it before posting picks; a panel
 *   that never hears it should offer to open the console in a tab (for
 *   example while an old service worker still serves an old shell).
 * - console → panel `{ type: "mono-agent/context", version: 1, threadId,
 *   sourceId, title, shareable }` whenever the open conversation changes (null
 *   fields when none is open; `shareable` when it may share a Chrome tab).
 * - panel → console `{ type: "mono-agent/pick", version: 1, id, target: {
 *   sourceId, threadId }, page: { url, title, sharedHere? }, element: {
 *   selector, html, text, rect?, details? }, redactions?, screenshot?: Blob,
 *   screenshotOmitted? }`. The console turns it into composer attachments —
 *   a Markdown note (page, selector, box, layout details, source hint, text,
 *   HTML excerpt), then the PNG screenshot — in the composer of exactly the
 *   `target` conversation; a pick for another conversation waits for it.
 * - console → panel `{ type: "mono-agent/pick-result", version: 1, id,
 *   outcome }`: `attached`, `partial` (note without screenshot), `waiting`
 *   (queued for its conversation), `adding` (uploads under way), `failed`,
 *   `expired` or `interrupted` (the conversation changed while it was being
 *   added, so whether it is in a message box is unknown). A pick delivered
 *   again under the same id gets the outcome this document recorded for it
 *   (never a second copy); after `failed`, `expired` or `interrupted` it is
 *   taken again, as the user's explicit retry.
 */
import { parsePickDetails, type PickDetails, type PickFlag, type PickNode } from "../../src/browser-pick.js";

export const EMBED_SIDE_PANEL = "sidepanel";
export const EXTENSION_MESSAGE_VERSION = 1;
export const PICK_MESSAGE_TYPE = "mono-agent/pick";
export const READY_MESSAGE_TYPE = "mono-agent/ready";
export const CONTEXT_MESSAGE_TYPE = "mono-agent/context";
export const PICK_RESULT_MESSAGE_TYPE = "mono-agent/pick-result";
/** What this console does beyond the first version of the contract. */
export const CONSOLE_FEATURES = Object.freeze(["pick-ack", "pick-details", "pick-target"]);
/** How long a pick waits for its conversation's composer. */
export const PICK_WAIT_MS = 10 * 60_000;
/** Outcomes remembered per pick id, so a retry hears the truth; the oldest finished ones go first. */
const MAX_LEDGER = 64;

const EMBED_SESSION_KEY = "mono-agent.embed";
const EXTENSION_ID = /^[a-p]{32}$/u;
/** Picks waiting for a composer that can take them; the oldest go first when full. */
const MAX_PENDING_PICKS = 5;

export const PICK_LIMITS = Object.freeze({
  id: 128,
  url: 2048,
  title: 300,
  selector: 1024,
  html: 8192,
  text: 2000,
  reason: 300,
  screenshotBytes: 8 * 1024 * 1024,
});

/** The composer a pick belongs to: an agent and a conversation (null for a new one). */
export interface PickTargetKey {
  readonly sourceId: string | null;
  readonly threadId: string | null;
}

export type PickOutcome = "attached" | "partial" | "waiting" | "adding" | "failed" | "expired" | "interrupted";

export interface ExtensionPick {
  readonly id: string;
  /** Absent from older extensions: refuse rather than guess a destination. */
  readonly target?: PickTargetKey;
  readonly page: { readonly url: string; readonly title: string; readonly sharedHere?: boolean };
  readonly element: {
    readonly selector: string;
    readonly html: string;
    readonly text: string;
    readonly rect?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
    readonly details?: PickDetails;
    /** The extension sent details this console could not accept. */
    readonly detailsInvalid?: true;
  };
  readonly redactions?: number;
  readonly screenshot?: Blob;
  /** Why there is no screenshot, as the extension says. */
  readonly screenshotOmitted?: string;
}

/**
 * Whether this document is the console inside the extension side panel.
 *
 * The console's own route writes drop the query string, so the first framed
 * load remembers embed mode in this frame's `sessionStorage` (scoped to the
 * side panel's browsing context, never shared with a normal tab) and a later
 * reload inside the panel stays embedded.
 */
export function detectSidePanelEmbed(win: Window = window): boolean {
  if (win.parent === win) return false;
  let requested = false;
  try {
    requested = new URL(win.location.href).searchParams.get("embed") === EMBED_SIDE_PANEL;
  } catch { /* an unparsable location is not embed mode */ }
  try {
    if (requested) win.sessionStorage.setItem(EMBED_SESSION_KEY, EMBED_SIDE_PANEL);
    else requested = win.sessionStorage.getItem(EMBED_SESSION_KEY) === EMBED_SIDE_PANEL;
  } catch { /* storage can be unavailable; the URL alone still counts */ }
  return requested;
}

/** `chrome-extension://<id>` for each well-formed id the server allows. */
export function allowedExtensionOrigins(ids: readonly unknown[] | undefined): ReadonlySet<string> {
  const origins = new Set<string>();
  for (const id of ids ?? []) {
    if (typeof id === "string" && EXTENSION_ID.test(id)) origins.add(`chrome-extension://${id}`);
  }
  return origins;
}

/** The event came from the framing extension page, and from nobody else. */
export function isTrustedExtensionEvent(
  event: Pick<MessageEvent, "origin" | "source">,
  parent: Window | null,
  origins: ReadonlySet<string>,
): boolean {
  return parent !== null && event.source === parent && origins.has(event.origin);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const boundedString = (value: unknown, max: number, { allowEmpty = true } = {}): string | undefined =>
  typeof value === "string" && value.length <= max && (allowEmpty || value.trim().length > 0) && !value.includes("\0")
    ? value
    : undefined;

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** A validated pick, or `undefined` for anything that is not exactly one. */
export function parsePickMessage(data: unknown): ExtensionPick | undefined {
  if (!isRecord(data) || data.type !== PICK_MESSAGE_TYPE || data.version !== EXTENSION_MESSAGE_VERSION) return undefined;
  const id = boundedString(data.id, PICK_LIMITS.id, { allowEmpty: false });
  if (!isRecord(data.page) || !isRecord(data.element) || id === undefined) return undefined;
  const url = boundedString(data.page.url, PICK_LIMITS.url, { allowEmpty: false });
  const title = boundedString(data.page.title, PICK_LIMITS.title);
  let protocol: string | undefined;
  try { protocol = url === undefined ? undefined : new URL(url).protocol; } catch { protocol = undefined; }
  if (url === undefined || title === undefined || (protocol !== "http:" && protocol !== "https:")) return undefined;
  const selector = boundedString(data.element.selector, PICK_LIMITS.selector, { allowEmpty: false });
  const html = boundedString(data.element.html, PICK_LIMITS.html);
  const text = boundedString(data.element.text, PICK_LIMITS.text);
  if (selector === undefined || html === undefined || text === undefined) return undefined;
  const rawRect = data.element.rect;
  let rect: ExtensionPick["element"]["rect"];
  if (rawRect !== undefined) {
    if (!isRecord(rawRect) || !finite(rawRect.x) || !finite(rawRect.y) || !finite(rawRect.width) || !finite(rawRect.height)
      || rawRect.width < 0 || rawRect.height < 0) return undefined;
    rect = { x: rawRect.x, y: rawRect.y, width: rawRect.width, height: rawRect.height };
  }
  const screenshot = data.screenshot;
  if (screenshot !== undefined && !(screenshot instanceof Blob
    && screenshot.type === "image/png" && screenshot.size > 0 && screenshot.size <= PICK_LIMITS.screenshotBytes)) return undefined;
  let target: PickTargetKey | undefined;
  if (data.target !== undefined) {
    if (!isRecord(data.target)) return undefined;
    const sourceId = data.target.sourceId === null ? null : boundedString(data.target.sourceId, 256, { allowEmpty: false });
    const threadId = data.target.threadId === null ? null
      : typeof data.target.threadId === "string" && /^[A-Za-z0-9._:-]{1,128}$/u.test(data.target.threadId) ? data.target.threadId : undefined;
    if (sourceId === undefined || threadId === undefined) return undefined;
    target = { sourceId, threadId };
  }
  if (data.page.sharedHere !== undefined && typeof data.page.sharedHere !== "boolean") return undefined;
  const redactions = data.redactions === undefined ? undefined
    : typeof data.redactions === "number" && Number.isSafeInteger(data.redactions) && data.redactions >= 0 && data.redactions <= 100_000 ? data.redactions : null;
  if (redactions === null) return undefined;
  const screenshotOmitted = data.screenshotOmitted === undefined ? undefined : boundedString(data.screenshotOmitted, PICK_LIMITS.reason, { allowEmpty: false });
  if (data.screenshotOmitted !== undefined && screenshotOmitted === undefined) return undefined;
  // Details are an enhancement: invalid ones are dropped (and said so), never a reason to lose the pick.
  const details = data.element.details === undefined ? undefined : parsePickDetails(data.element.details);
  return {
    id,
    ...(target === undefined ? {} : { target }),
    page: { url, title, ...(typeof data.page.sharedHere === "boolean" ? { sharedHere: data.page.sharedHere } : {}) },
    element: {
      selector, html, text, ...(rect === undefined ? {} : { rect }),
      ...(details === undefined ? {} : { details }),
      ...(data.element.details !== undefined && details === undefined ? { detailsInvalid: true as const } : {}),
    },
    ...(redactions === undefined ? {} : { redactions }),
    ...(screenshot === undefined ? {} : { screenshot }),
    ...(screenshotOmitted === undefined ? {} : { screenshotOmitted }),
  };
}

const longestBacktickRun = (content: string): number =>
  Math.max(0, ...[...content.matchAll(/`+/gu)].map(([run]) => run.length));

/** A fence longer than any backtick run inside the content it wraps. */
function fence(content: string): string {
  return "`".repeat(Math.max(3, longestBacktickRun(content) + 1));
}

function inlineCode(content: string): string {
  const ticks = "`".repeat(longestBacktickRun(content) + 1);
  return `${ticks} ${content.replace(/[\r\n]+/gu, " ")} ${ticks}`;
}

const round = (value: number): string => String(Math.round(value));
const boxText = (box: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }): string =>
  `${round(box.width)}×${round(box.height)} at (${round(box.x)}, ${round(box.y)})`;
const layoutText = (layout: Readonly<Record<string, string>>): string =>
  Object.entries(layout).map(([name, value]) => `${name}: ${value}`).join("; ");
const nodeText = (node: PickNode): string => {
  const layout = layoutText(node.layout);
  return `${inlineCode(node.descriptor)} — ${boxText(node.box)}${layout.length > 0 ? `; ${layout}` : ""}`;
};
const ordinal = (value: number): string => value === 1 ? "parent" : value === 2 ? "2nd ancestor" : value === 3 ? "3rd ancestor" : `${String(value)}th ancestor`;

function flagText(flag: PickFlag): string {
  switch (flag.kind) {
    case "clipped": return `Clipped by ${inlineCode(flag.by)} (overflow: ${flag.overflow})`;
    case "covered": return `Covered at its centre by ${inlineCode(flag.by)}`;
    case "outside-viewport": return "Partly or wholly outside the viewport";
    case "page-overflow-x": return `The page is wider than the viewport: ${round(flag.scrollWidth)}px of content in ${round(flag.clientWidth)}px`;
    case "text-overflow": return `Its content overflows it: ${round(flag.scrollWidth)}px in ${round(flag.clientWidth)}px`;
    case "zero-size": return "It has zero width or height";
  }
}

/** The note's sections for one pick, so a later brief can number several picks. */
export function pickNoteSections(pick: ExtensionPick): string[] {
  const title = pick.page.title.replace(/[\r\n]+/gu, " ").trim();
  const details = pick.element.details;
  const lines = [
    `- Page: ${title.length > 0 ? `${title} — ` : ""}<${pick.page.url}>`,
  ];
  if (details !== undefined) {
    const about = [details.element.role, details.element.name === null ? null : `“${details.element.name.replace(/[\r\n]+/gu, " ")}”`].filter((item) => item !== null);
    lines.push(`- Element: ${inlineCode(details.element.descriptor)}${about.length > 0 ? ` (${about.join(", ")})` : ""}${details.element.inShadowRoot ? ", inside a shadow root" : ""}`);
  }
  lines.push(`- Selector: ${inlineCode(pick.element.selector)}`);
  if (pick.element.rect !== undefined) {
    const viewport = details?.viewport;
    lines.push(`- Box: ${boxText(pick.element.rect)}${viewport === undefined ? "" : ` · viewport ${round(viewport.width)}×${round(viewport.height)} at ${String(Math.round(viewport.devicePixelRatio * 100) / 100)}× · scrolled to (${round(viewport.scrollX)}, ${round(viewport.scrollY)}) · ${viewport.colorScheme} scheme`}`);
  }
  if (details !== undefined) {
    const source = details.source;
    lines.push(source === null
      ? "- Source: not declared by this page. (Development builds that add react-dev-inspector or code-inspector-plugin attributes name a file and line.)"
      : `- Source hint: ${inlineCode(`${source.file}:${String(source.line)}${source.column === undefined ? "" : `:${String(source.column)}`}`)} — declared ${source.distance === 0 ? "on the element" : `on its ${ordinal(source.distance)}`} by the page's development build (${source.via}${source.shortened ? ", absolute path shortened" : ""}); not verified.`);
  } else if (pick.element.detailsInvalid === true) {
    lines.push("- Element details were invalid and omitted.");
  }
  if (pick.page.sharedHere !== undefined) {
    lines.push(pick.page.sharedHere
      ? "- Tab: shared with this conversation (BrowserStatus lists it; select it before acting on it)."
      : "- Tab: not shared with this conversation. The agent cannot use it unless the user shares it from the side panel.");
  }
  if (pick.screenshotOmitted !== undefined) lines.push(`- Screenshot: omitted. ${pick.screenshotOmitted.replace(/[\r\n]+/gu, " ")}`);
  const redactions = pick.redactions ?? 0;
  if (redactions > 0) lines.push(`- Redacted: ${String(redactions)} ${redactions === 1 ? "value" : "values"} (form fields, hidden values or credentials) replaced with [redacted].`);
  const sections = [lines.join("\n")];
  if (details !== undefined) {
    if (details.flags.length > 0) sections.push(["## Layout flags", "", ...details.flags.map((flag) => `- ${flagText(flag)}`)].join("\n"));
    const styles = Object.entries(details.styles).map(([name, value]) => `${name}: ${value};`).join("\n");
    if (styles.length > 0) {
      const cssFence = fence(styles);
      sections.push(["## Computed styles", "", `${cssFence}css`, styles, cssFence].join("\n"));
    }
    if (details.ancestors.length > 0) sections.push(["## Parent chain (nearest first)", "", ...details.ancestors.map((node, index) => `${String(index + 1)}. ${nodeText(node)}`)].join("\n"));
    const neighbours = [
      ...details.siblings.before.map((node) => `- Before: ${nodeText(node)}`),
      ...details.siblings.after.map((node) => `- After: ${nodeText(node)}`),
      ...(details.children.count > 0 ? [`- Children: ${String(details.children.count)} (${details.children.first.map(inlineCode).join(", ")}${details.children.count > details.children.first.length ? ", …" : ""})`] : []),
    ];
    if (neighbours.length > 0) sections.push(["## Neighbours", "", ...neighbours].join("\n"));
  }
  const text = pick.element.text.trim();
  if (text.length > 0) {
    const textFence = fence(text);
    sections.push(["## Text", "", `${textFence}text`, text, textFence].join("\n"));
  }
  if (pick.element.html.length > 0) {
    const htmlFence = fence(pick.element.html);
    sections.push(["## HTML excerpt", "", `${htmlFence}html`, pick.element.html, htmlFence].join("\n"));
  }
  return sections;
}

/** The Markdown note that travels with a pick: where it came from, what it is and how it is laid out. */
export function pickNote(pick: ExtensionPick): string {
  return `${["# Picked element", ...pickNoteSections(pick)].join("\n\n")}\n`;
}

let pickSequence = 0;

/**
 * The note first, then the screenshot (when present): the composer adds them
 * in this order, so a failure never leaves a picture without its note.
 */
export function pickAttachmentFiles(pick: ExtensionPick): readonly File[] {
  const sequence = ++pickSequence;
  const stem = sequence === 1 ? "picked-element" : `picked-element-${String(sequence)}`;
  const files: File[] = [new File([pickNote(pick)], `${stem}.md`, { type: "text/markdown" })];
  if (pick.screenshot !== undefined) files.push(new File([pick.screenshot], `${stem}.png`, { type: "image/png" }));
  return files;
}

export interface PendingPick {
  readonly pick: ExtensionPick;
  readonly files: readonly File[];
  readonly receivedAt: number;
  waitingReported: boolean;
}

let pending: PendingPick[] = [];
const listeners = new Set<() => void>();
/**
 * What this document did with each pick id: queued, being added, or how it
 * ended. A repeated delivery answers from here instead of attaching again.
 */
type LedgerState = "queued" | "adding" | "attached" | "partial" | "failed" | "expired" | "interrupted";
const ledger = new Map<string, LedgerState>();
/** Outcomes after which the same pick may be taken again (the user pressed Add again). */
const RETRYABLE: ReadonlySet<LedgerState> = new Set(["failed", "expired", "interrupted"]);
let reporter: ((id: string, outcome: PickOutcome) => void) | undefined;
let expiryTimer: ReturnType<typeof setTimeout> | undefined;

function record(id: string, state: LedgerState): void {
  ledger.delete(id);
  ledger.set(id, state);
  if (ledger.size <= MAX_LEDGER) return;
  // Forget the oldest finished picks first; queued or in-progress ones are bounded by the queue.
  for (const [key, value] of ledger) {
    if (ledger.size <= MAX_LEDGER) break;
    if (value !== "queued" && value !== "adding") ledger.delete(key);
  }
}

/** Tell the panel what became of a pick (only while a panel listens), and remember it. */
export function reportPickResult(id: string, outcome: PickOutcome): void {
  if (outcome !== "waiting" && outcome !== "adding") record(id, outcome);
  reporter?.(id, outcome);
}

const notifyExpired = (count: number): void => {
  if (count === 0 || typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent("mono-agent:notice", {
    detail: { message: count === 1 ? "A picked element waited too long for its conversation and was discarded." : `${String(count)} picked elements waited too long for their conversation and were discarded.`, tone: "error" },
  }));
};

/** Drop picks past their wait, and the oldest beyond the queue's bound; then wake when the oldest left would expire. */
function prune(now: number): void {
  const expired = pending.filter((item) => now - item.receivedAt >= PICK_WAIT_MS);
  pending = pending.filter((item) => !expired.includes(item)).sort((a, b) => a.receivedAt - b.receivedAt);
  while (pending.length > MAX_PENDING_PICKS) expired.push(pending.shift()!);
  for (const item of expired) reportPickResult(item.pick.id, "expired");
  notifyExpired(expired.length);
  if (expiryTimer !== undefined) clearTimeout(expiryTimer);
  expiryTimer = undefined;
  const oldest = pending[0];
  if (oldest !== undefined) {
    expiryTimer = setTimeout(() => { expiryTimer = undefined; prune(Date.now()); }, Math.max(0, oldest.receivedAt + PICK_WAIT_MS - now));
  }
}

/**
 * Queue a validated pick for the composer of its conversation. A pick this
 * document already has answers with what became of it; one that failed,
 * expired or was interrupted is taken again.
 */
export function enqueuePick(pick: ExtensionPick, now = Date.now()): void {
  if (pick.target?.sourceId == null) {
    // Older extensions broadcast picks without a target. Even the current
    // selection cannot prove this window or composer owns one.
    reporter?.(pick.id, "failed");
    window.dispatchEvent(new CustomEvent("mono-agent:notice", { detail: {
      tone: "error", message: "Pick not added. Update the Chrome extension and pick again.",
    } }));
    return;
  }
  const known = ledger.get(pick.id);
  if (known !== undefined && !RETRYABLE.has(known)) {
    reporter?.(pick.id, known === "queued" ? "waiting" : known);
    return;
  }
  // Uploads can outlive a composer; never let a stalled runtime consume the whole ledger.
  if ([...ledger.values()].filter((state) => state === "adding").length >= MAX_PENDING_PICKS) {
    reportPickResult(pick.id, "failed");
    return;
  }
  record(pick.id, "queued");
  pending = [...pending, { pick, files: pickAttachmentFiles(pick), receivedAt: now, waitingReported: false }];
  prune(now);
  for (const listener of listeners) listener();
}

const belongsTo = (pick: ExtensionPick, key: PickTargetKey): boolean =>
  pick.target !== undefined && pick.target.sourceId === key.sourceId && pick.target.threadId === key.threadId;

/**
 * Take the picks that belong to this composer (they are being added from
 * now on). Picks for another conversation stay queued, and the panel hears
 * once that they wait.
 */
export function takePendingPicks(key: PickTargetKey, now = Date.now()): readonly PendingPick[] {
  prune(now);
  const taken = pending.filter((item) => belongsTo(item.pick, key));
  pending = pending.filter((item) => !taken.includes(item));
  for (const item of taken) record(item.pick.id, "adding");
  reportWaitingPicks();
  prune(now);
  return taken;
}

/**
 * Give back a pick taken for a composer that went away or changed before it
 * could be added. It keeps its place by age and its expiry; the queue stays
 * bounded.
 */
export function returnPendingPick(item: PendingPick, now = Date.now()): void {
  if (ledger.get(item.pick.id) !== "adding") return;
  record(item.pick.id, "queued");
  pending = [...pending, item];
  prune(now);
  for (const listener of listeners) listener();
}

/** Every queued pick that has not said so yet tells the panel it waits for its composer. */
export function reportWaitingPicks(): void {
  for (const item of pending) {
    if (item.waitingReported) continue;
    item.waitingReported = true;
    reportPickResult(item.pick.id, "waiting");
  }
}

export function hasPendingPicks(): boolean {
  return pending.length > 0;
}

export function subscribeToPicks(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Test seam: forget queued picks, recorded outcomes and the file-name sequence. */
export function resetExtensionBridgeForTests(): void {
  pending = [];
  pickSequence = 0;
  ledger.clear();
  listeners.clear();
  reporter = undefined;
  if (expiryTimer !== undefined) clearTimeout(expiryTimer);
  expiryTimer = undefined;
}

/** Post one message to every allowed extension origin (never `*`). */
export function postToExtension(parent: Window, origins: ReadonlySet<string>, message: Record<string, unknown>): void {
  for (const origin of origins) {
    try { parent.postMessage({ ...message, version: EXTENSION_MESSAGE_VERSION }, origin); } catch { /* a closed panel */ }
  }
}

/**
 * Listen for picks from the framing extension. Returns the uninstaller.
 * Invalid or foreign messages are dropped silently.
 */
export function listenForExtensionPicks(
  win: Window,
  origins: ReadonlySet<string>,
  onPick: (pick: ExtensionPick) => void = enqueuePick,
): () => void {
  const onMessage = (event: MessageEvent) => {
    if (!isTrustedExtensionEvent(event, win.parent === win ? null : win.parent, origins)) return;
    const pick = parsePickMessage(event.data);
    if (pick !== undefined) onPick(pick);
  };
  const report = (id: string, outcome: PickOutcome): void => {
    if (win.parent !== win) postToExtension(win.parent, origins, { type: PICK_RESULT_MESSAGE_TYPE, id, outcome });
  };
  reporter = report;
  win.addEventListener("message", onMessage);
  return () => {
    win.removeEventListener("message", onMessage);
    if (reporter === report) reporter = undefined;
  };
}

let sidePanelEmbed = false;

/**
 * Decide embed mode once, before the app writes any history, and mark the
 * document for the side-panel layout (`html[data-embed="sidepanel"]`).
 */
export function initSidePanelEmbed(win: Window = window): boolean {
  sidePanelEmbed = detectSidePanelEmbed(win);
  if (sidePanelEmbed) win.document.documentElement.dataset.embed = EMBED_SIDE_PANEL;
  return sidePanelEmbed;
}

export const isSidePanelEmbed = (): boolean => sidePanelEmbed;

/** Test seam for {@link isSidePanelEmbed}. */
export function setSidePanelEmbedForTests(value: boolean): void {
  sidePanelEmbed = value;
}
