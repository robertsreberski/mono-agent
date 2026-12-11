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
 * Contract (version 1):
 * - console → panel `{ type: "mono-agent/ready", version: 1 }` once the
 *   console has booted. The panel must wait for it before posting picks; a
 *   panel that never hears it should offer to open the console in a tab (for
 *   example while an old service worker still serves an old shell).
 * - console → panel `{ type: "mono-agent/context", version: 1, threadId,
 *   sourceId, title }` whenever the open conversation changes (null fields when
 *   none is open).
 * - panel → console `{ type: "mono-agent/pick", version: 1, id, page: { url,
 *   title }, element: { selector, html, text, rect? }, screenshot?: Blob }`.
 *   The console turns it into composer attachments: the PNG screenshot and a
 *   Markdown note with the page, selector, text and HTML excerpt.
 */

export const EMBED_SIDE_PANEL = "sidepanel";
export const EXTENSION_MESSAGE_VERSION = 1;
export const PICK_MESSAGE_TYPE = "mono-agent/pick";
export const READY_MESSAGE_TYPE = "mono-agent/ready";
export const CONTEXT_MESSAGE_TYPE = "mono-agent/context";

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
  screenshotBytes: 8 * 1024 * 1024,
});

export interface ExtensionPick {
  readonly id: string;
  readonly page: { readonly url: string; readonly title: string };
  readonly element: {
    readonly selector: string;
    readonly html: string;
    readonly text: string;
    readonly rect?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
  };
  readonly screenshot?: Blob;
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
  return {
    id,
    page: { url, title },
    element: { selector, html, text, ...(rect === undefined ? {} : { rect }) },
    ...(screenshot === undefined ? {} : { screenshot }),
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

/** The Markdown note that travels with a pick: where it came from and what it is. */
export function pickNote(pick: ExtensionPick): string {
  const title = pick.page.title.replace(/[\r\n]+/gu, " ").trim();
  const lines = [
    "# Picked element",
    "",
    `- Page: ${title.length > 0 ? `${title} — ` : ""}<${pick.page.url}>`,
    `- Selector: ${inlineCode(pick.element.selector)}`,
  ];
  if (pick.element.rect !== undefined) {
    const { x, y, width, height } = pick.element.rect;
    lines.push(`- Box: ${Math.round(width)}×${Math.round(height)} at (${Math.round(x)}, ${Math.round(y)})`);
  }
  const text = pick.element.text.trim();
  if (text.length > 0) {
    const textFence = fence(text);
    lines.push("", "## Text", "", `${textFence}text`, text, textFence);
  }
  if (pick.element.html.length > 0) {
    const htmlFence = fence(pick.element.html);
    lines.push("", "## HTML excerpt", "", `${htmlFence}html`, pick.element.html, htmlFence);
  }
  return `${lines.join("\n")}\n`;
}

let pickSequence = 0;

/** Screenshot first (when present), then the note: the two composer attachments. */
export function pickAttachmentFiles(pick: ExtensionPick): readonly File[] {
  const sequence = ++pickSequence;
  const stem = sequence === 1 ? "picked-element" : `picked-element-${String(sequence)}`;
  const files: File[] = [];
  if (pick.screenshot !== undefined) files.push(new File([pick.screenshot], `${stem}.png`, { type: "image/png" }));
  files.push(new File([pickNote(pick)], `${stem}.md`, { type: "text/markdown" }));
  return files;
}

export interface PendingPick {
  readonly pick: ExtensionPick;
  readonly files: readonly File[];
}

let pending: PendingPick[] = [];
const listeners = new Set<() => void>();

/** Queue a validated pick for the next composer that can take attachments. */
export function enqueuePick(pick: ExtensionPick): void {
  pending = [...pending, { pick, files: pickAttachmentFiles(pick) }].slice(-MAX_PENDING_PICKS);
  for (const listener of listeners) listener();
}

export function takePendingPicks(): readonly PendingPick[] {
  const taken = pending;
  pending = [];
  return taken;
}

export function hasPendingPicks(): boolean {
  return pending.length > 0;
}

export function subscribeToPicks(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Test seam: forget queued picks and the file-name sequence. */
export function resetExtensionBridgeForTests(): void {
  pending = [];
  pickSequence = 0;
  listeners.clear();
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
  win.addEventListener("message", onMessage);
  return () => win.removeEventListener("message", onMessage);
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
