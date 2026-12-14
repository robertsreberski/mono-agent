/**
 * mono-agent for Chrome: side panel. Frames the console in embed mode, shows
 * and acts on this window's active tab (Share / Stop sharing), and carries
 * picks to the console with its `mono-agent/pick` v1 message
 * (`packages/web/webapp/src/extension-bridge.ts`).
 *
 * Picks reach this panel only from tabs of its own window, already bound to
 * the conversation the console showed when the element was clicked. The
 * panel delivers each to that conversation only and says what the console
 * confirmed. Consoles without pick targeting must be updated before they
 * can receive picks.
 *
 * Nothing happens before the handshake: the panel checks that it was opened
 * from its own build's exact URL, says hello with its build and a fresh
 * nonce, and frames the console only after the worker's `worker.welcome`
 * echoes both. A refusal, a worker that predates the handshake, or a reloaded
 * extension unloads a framed console and shows how to reload. A worker that
 * is only slow or gone for now (a restart, no answer in time) suspends it
 * instead: the console and the message being written stay, but the console is
 * inert (no clicks, keys or Send), nothing reaches the worker, picks waiting
 * for it are dropped (never replayed), and a new address waits for the next
 * handshake. A welcome on a new connection resumes it.
 */
import { DESIGN_NOTES_FEATURE } from "../../src/browser-design-notes.js";
import { assetBase } from "./generation.js";
import { NotesPanel } from "./notes-panel.js";
import { tabRowView, type TabRowState } from "./panel-model.js";
import {
  CONSOLE_READY_TIMEOUT_MS, DEFAULT_CONSOLE_URL, EXTENSION_BUILD, HANDSHAKE_TIMEOUT_MS, normalizeConsoleUrl, SIDE_PANEL_PORT, STORAGE_CONSOLE_URL,
  type ConnectionState, type PanelContext, type PanelPick, type PanelRefusal, type PanelTarget, type PanelToWorker, type WorkerToPanel,
} from "./shared.js";

/** The console's limits for a pick (extension-bridge.ts `PICK_LIMITS`). */
const LIMITS = { id: 128, url: 2_048, title: 300, selector: 1_024, html: 8_192, text: 2_000, reason: 300, screenshotBytes: 8 * 1024 * 1024 } as const;
/** Picks waiting for the console to load, and how long they may wait. */
const MAX_QUEUED = 5;
const QUEUE_TTL_MS = 2 * 60_000;
/** How long a delivered pick may go unconfirmed before the panel says it is unsure. */
const ACK_TIMEOUT_MS = 10_000;
// The console holds a waiting pick for ten minutes. Allow its expiry ACK to arrive first.
const WAIT_TIMEOUT_MS = 10 * 60_000 + ACK_TIMEOUT_MS;
/** How long a confirmation stays in the bar; the composer's chips are the lasting confirmation. */
const PICK_STATUS_MS = 2_000;
const RESULT_MS = 5_000;
/** Reconnects after a connection no worker took, before the panel waits for "Try again". */
const MAX_AUTO_RETRIES = 3;
const AUTO_RETRY_MS = 2_000;

/** What the panel says instead of the console when it cannot be served. */
type Guidance = "mismatch" | "location" | "absent" | "orphan";
const RELOAD_STEPS = "Open chrome://extensions, press ↻ (Reload) on the mono-agent for Chrome card, then open this panel again.";
const GUIDANCE: Readonly<Record<Guidance, { readonly title: string; readonly detail: string; readonly status: string }>> = {
  mismatch: { title: "Reload mono-agent for Chrome", detail: `Its files changed since Chrome loaded it. ${RELOAD_STEPS}`, status: "Reload needed" },
  location: { title: "Reload mono-agent for Chrome", detail: `This panel did not open from the extension's own folder. ${RELOAD_STEPS}`, status: "Reload needed" },
  absent: {
    title: "mono-agent for Chrome isn't answering",
    detail: `If Chrome restarted after the console updated, it needs a reload. ${RELOAD_STEPS}`,
    status: "Not answering",
  },
  orphan: { title: "mono-agent for Chrome was reloaded", detail: "Close this panel and open it again.", status: "Reloaded" },
};
/** Added while a suspended console is kept. */
const KEPT = "Your message stays in the console, which works again once mono-agent for Chrome answers.";

const frame = document.querySelector<HTMLIFrameElement>("#console")!;
const fallback = document.querySelector<HTMLElement>("#fallback")!;
const pickButton = document.querySelector<HTMLButtonElement>("#pick")!;
const connectionElement = document.querySelector<HTMLElement>("#connection")!;
const status = document.querySelector<HTMLElement>("#status")!;
const retryButton = document.querySelector<HTMLButtonElement>("#retry-pick")!;
const tabRow = document.querySelector<HTMLElement>("#tab-row")!;
const tabText = document.querySelector<HTMLElement>("#tab-text")!;
const tabSwatch = document.querySelector<HTMLElement>("#tab-swatch")!;
const tabAction = document.querySelector<HTMLButtonElement>("#tab-action")!;
const reloadSection = document.querySelector<HTMLElement>("#reload")!;
const reloadTitle = document.querySelector<HTMLElement>("#reload-title")!;
const reloadDetail = document.querySelector<HTMLElement>("#reload-detail")!;
const reloadRetry = document.querySelector<HTMLButtonElement>("#reload-retry")!;

const notes = new NotesPanel(document.querySelector<HTMLButtonElement>("#design-notes")!, document.querySelector("#notes-panel")!, post, message => {
  if (message.peer !== notesPeer || !ready || !challenge) return;
  try { frame.contentWindow?.postMessage(message, consoleOrigin()); } catch { /* Unknown until status reconciliation. */ }
});
let notesPeer: string | undefined;
let challenge: string | undefined;
let consoleUrl = DEFAULT_CONSOLE_URL;
let ready = false;
/** Counts console documents: each `mono-agent/ready` starts a new one. */
let generation = 0;
let consoleFeatures = new Set<string>();
let context: PanelContext | null = null;
let readyTimer: ReturnType<typeof setTimeout> | undefined;
let statusTimer: ReturnType<typeof setTimeout> | undefined;

/**
 * The handshake with the worker: `pending` until a `worker.welcome` for this
 * connection's nonce (`ready`); `refused`, `absent` and `orphan` show
 * {@link GUIDANCE}. The console is framed only while `loaded`, which only a
 * `ready` handshake starts.
 */
let peer: "pending" | "ready" | "refused" | "absent" | "orphan" = "pending";
let loaded = false;
let consoleKnown = false;
/** The console address changed while the panel could not reframe it: the next welcome frames the new one. */
let consoleMoved = false;
let handshakeTimer: ReturnType<typeof setTimeout> | undefined;
let autoRetries = 0;
const extensionRoot = (() => { try { return chrome.runtime.getURL(""); } catch { return ""; } })();
/** This page's own generation, from its own URL and compiled build only. */
const ownBase = assetBase((globalThis as { location?: { href?: string } }).location?.href ?? "", extensionRoot, EXTENSION_BUILD, "sidepanel.html");

const row: { -readonly [K in keyof TabRowState]: TabRowState[K] } = {
  connection: null, consoleReady: false, context: null, target: null, pending: null, result: null, superseded: false,
};
let pendingRequest: { readonly requestId: string; readonly action: "share" | "unshare" } | undefined;
let resultTimer: ReturnType<typeof setTimeout> | undefined;

interface Delivery {
  readonly pick: PanelPick;
  readonly generation: number;
  timer: ReturnType<typeof setTimeout>;
  /** Why the pick went without a screenshot, if it did. */
  readonly omitted: string | undefined;
}
const queued: Array<{ readonly pick: PanelPick; readonly at: number }> = [];
let queueTimer: ReturnType<typeof setTimeout> | undefined;
const inFlight = new Map<string, Delivery>();
/** The one pick the user may add again (failed, or unconfirmed when the console reloaded). */
let retryable: PanelPick | undefined;
/** Only the latest pick may update the shared status bar and retry action. */
let statusPick: string | undefined;

/**
 * Pick feedback lives in the panel's own bar, never over the framed console.
 * A confirmation clears after {@link PICK_STATUS_MS}; a pending pick or an
 * error stays until the next pick or Pick toggle replaces it.
 */
function showStatus(text: string, kind: "done" | "pending" | "error", detail = text, retry?: PanelPick): void {
  if (statusTimer !== undefined) clearTimeout(statusTimer);
  statusTimer = undefined;
  status.textContent = text;
  status.title = detail;
  status.setAttribute("aria-label", text === detail ? text : `${text}. ${detail}`);
  status.dataset.kind = kind;
  status.hidden = false;
  retryable = retry;
  retryButton.hidden = retry === undefined;
  if (kind === "done") statusTimer = setTimeout(clearStatus, PICK_STATUS_MS);
  if (retry !== undefined) statusTimer = setTimeout(() => showStatus("Retry expired", "error"), QUEUE_TTL_MS);
}

function clearStatus(): void {
  if (statusTimer !== undefined) clearTimeout(statusTimer);
  statusTimer = undefined;
  status.hidden = true;
  status.textContent = "";
  status.title = "";
  status.removeAttribute("aria-label");
  delete status.dataset.kind;
  retryable = undefined;
  retryButton.hidden = true;
}

function renderRow(): void {
  row.context = context;
  row.consoleReady = ready;
  row.pending = pendingRequest === undefined ? null : { action: pendingRequest.action };
  const view = tabRowView(row);
  tabText.textContent = view.text;
  tabText.title = view.text;
  tabRow.dataset.tone = view.tone;
  tabSwatch.hidden = view.swatch === null;
  if (view.swatch !== null) tabSwatch.style.background = view.swatch;
  tabAction.hidden = view.action === null;
  if (view.action !== null) {
    tabAction.textContent = view.action.label;
    tabAction.setAttribute("aria-label", view.action.ariaLabel);
    tabAction.title = view.action.ariaLabel;
    tabAction.dataset.kind = view.action.kind;
    tabAction.disabled = view.action.busy;
    tabAction.setAttribute("aria-busy", String(view.action.busy));
  }
}

function load(): void {
  if (peer !== "ready") return;
  loaded = true;
  consoleMoved = false;
  frame.hidden = false;
  frame.removeAttribute("inert");
  notesPeer = challenge = undefined;
  notes.invalidate();
  ready = false;
  setContext(null);
  fallback.hidden = true;
  const url = new URL("/", consoleUrl);
  url.searchParams.set("embed", "sidepanel");
  frame.src = url.href;
  if (readyTimer !== undefined) clearTimeout(readyTimer);
  // R4: a console tab that still runs an older build can keep serving a shell
  // that refuses to be framed; only a normal tab picks up the new one.
  readyTimer = setTimeout(() => { if (!ready) fallback.hidden = false; }, CONSOLE_READY_TIMEOUT_MS);
}

function setContext(next: PanelContext | null): void {
  context = next;
  post({ type: "panel.context", context });
  notes.update(context, row.target);
  renderRow();
}

function dataUrlToBlob(dataUrl: string): Blob | undefined {
  const match = /^data:image\/png;base64,(.+)$/u.exec(dataUrl);
  if (match === null) return undefined;
  const binary = atob(match[1]!);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return new Blob([bytes], { type: "image/png" });
}

function consoleOrigin(): string {
  return new URL(consoleUrl).origin;
}

/** The conversation a pick belongs to is the one the console shows now (an unconfirming console gets nothing else). */
function showsTarget(pick: PanelPick): boolean {
  return context !== null && context.sourceId === pick.target.sourceId && context.threadId === pick.target.threadId;
}

function message(pick: PanelPick): { readonly body: Record<string, unknown>; readonly omitted: string | undefined } {
  const blob = pick.screenshot === null ? undefined : dataUrlToBlob(pick.screenshot);
  const screenshot = blob !== undefined && blob.size <= LIMITS.screenshotBytes ? blob : undefined;
  const omitted = screenshot !== undefined ? undefined
    : pick.screenshotError ?? (blob === undefined ? "The element was picked without a screenshot." : "The screenshot was too large to attach.");
  const body = {
    type: "mono-agent/pick",
    version: 1,
    id: pick.id.slice(0, LIMITS.id),
    target: { sourceId: pick.target.sourceId, threadId: pick.target.threadId },
    page: { url: pick.page.url.slice(0, LIMITS.url), title: pick.page.title.slice(0, LIMITS.title), sharedHere: pick.sharedHere },
    element: {
      selector: pick.element.selector.slice(0, LIMITS.selector),
      html: pick.element.html.slice(0, LIMITS.html),
      text: pick.element.text.slice(0, LIMITS.text),
      rect: pick.element.rect,
      ...(pick.element.details === null ? {} : { details: pick.element.details }),
    },
    redactions: pick.redactions,
    ...(screenshot === undefined ? {} : { screenshot }),
    ...(omitted === undefined ? {} : { screenshotOmitted: omitted.slice(0, LIMITS.reason) }),
  };
  return { body, omitted };
}

function deliver(pick: PanelPick): void {
  if (peer !== "ready") {
    showStatus("Not added: mono-agent for Chrome isn't answering", "error", "Pick again once it answers.");
    return;
  }
  statusPick = pick.id;
  if (!ready || context === null) {
    queued.push({ pick, at: Date.now() });
    while (queued.length > MAX_QUEUED) queued.shift();
    scheduleExpiry();
    showStatus("Console loading…", "pending");
    return;
  }
  const window = frame.contentWindow;
  if (window === null) return;
  if (!consoleFeatures.has("pick-target")) {
    showStatus("Update the console to add picks", "error", "This console cannot confirm which conversation owns a pick.");
    return;
  }
  if (!consoleFeatures.has("pick-ack")) {
    // An older console attaches to whatever composer it shows, unconfirmed: send only while that is the pick's conversation.
    if (!showsTarget(pick)) {
      showStatus("Not added: the conversation changed", "error", "The pick was made for another conversation than the one the console shows now. Pick again.");
      return;
    }
    window.postMessage(message(pick).body, consoleOrigin());
    showStatus("Sent to the console", "done", "This console version does not confirm picks; check the message box.");
    return;
  }
  const { body, omitted } = message(pick);
  window.postMessage(body, consoleOrigin());
  const previous = inFlight.get(pick.id);
  if (previous !== undefined) clearTimeout(previous.timer);
  const timer = setTimeout(() => uncertain(pick.id, "The console did not confirm the pick."), ACK_TIMEOUT_MS);
  inFlight.set(pick.id, { pick, generation, timer, omitted });
  while (inFlight.size > MAX_QUEUED) {
    const [oldest] = inFlight.keys();
    clearTimeout(inFlight.get(oldest!)!.timer);
    inFlight.delete(oldest!);
    earlierProblem();
  }
  showStatus("Adding…", "pending");
}

/** The console may or may not have the pick: say so and let the user add it again, never resend blindly. */
function uncertain(id: string, why: string): void {
  const delivery = inFlight.get(id);
  if (delivery === undefined) return;
  clearTimeout(delivery.timer);
  // Keep listening to this document for a late result. A new document must
  // never acknowledge an attempt made in the old one.
  if (delivery.generation !== generation) inFlight.delete(id);
  else delivery.timer = setTimeout(() => inFlight.delete(id), QUEUE_TTL_MS);
  if (statusPick === id) showStatus("Not sure the pick was added", "error", `${why} Check the message box, or add it again.`, delivery.pick);
  else earlierProblem();
}

// An older concurrent delivery must not take over the latest pick’s retry
// button, but its failure or ambiguity must not disappear behind a new ACK.
const earlier = document.querySelector<HTMLElement>("#earlier-picks")!;
function earlierProblem(): void {
  earlier.textContent = "Check earlier picks. Some files may be missing.";
  earlier.hidden = false;
}

function onPickResult(id: string, outcome: string): void {
  const delivery = inFlight.get(id);
  if (delivery === undefined || delivery.generation !== generation) return;
  if (statusPick !== id) {
    clearTimeout(delivery.timer);
    if (outcome === "adding" || outcome === "waiting") {
      delivery.timer = setTimeout(() => uncertain(id, "Earlier pick not confirmed."), outcome === "adding" ? ACK_TIMEOUT_MS : WAIT_TIMEOUT_MS);
      return;
    }
    if (outcome !== "attached" || delivery.omitted !== undefined) earlierProblem();
    inFlight.delete(id);
    return;
  }
  const where = delivery.pick.target.title?.trim() || "its conversation";
  switch (outcome) {
    case "duplicate": // Earlier peers did not distinguish success from a repeated failure.
    case "interrupted":
      uncertain(id, "The console could not confirm the upload.");
      return;
    case "adding":
      clearTimeout(delivery.timer);
      delivery.timer = setTimeout(() => uncertain(id, "The upload has not finished."), ACK_TIMEOUT_MS);
      showStatus("Adding…", "pending");
      return;
    case "waiting":
      clearTimeout(delivery.timer);
      delivery.timer = setTimeout(() => uncertain(id, "The console stopped reporting the pick."), WAIT_TIMEOUT_MS);
      showStatus(`Waiting for “${where}”`, "pending", `The pick is added when “${where}” is open in this panel again.`);
      return;
    case "attached":
      clearTimeout(delivery.timer);
      inFlight.delete(id);
      if (delivery.omitted !== undefined) {
        showStatus("Added without screenshot", "error", delivery.omitted);
      } else {
        showStatus("Added to message", "done");
      }
      return;
    case "partial":
      clearTimeout(delivery.timer);
      inFlight.delete(id);
      showStatus("Added without screenshot", "error", "The note was added; the screenshot could not be.");
      return;
    case "expired":
      clearTimeout(delivery.timer);
      inFlight.delete(id);
      showStatus("Pick discarded", "error", `“${where}” was not opened again in time.`);
      return;
    case "failed":
      clearTimeout(delivery.timer);
      inFlight.delete(id);
      showStatus("Couldn't add the pick", "error", "The console could not attach it to the message.", delivery.pick);
      return;
    default:
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const idOrNull = (value: unknown): string | null | undefined =>
  value === null ? null : typeof value === "string" && /^[A-Za-z0-9._:-]{1,128}$/u.test(value) ? value : undefined;

// The iframe WindowProxy survives navigation. Bind a ready document to
// the current load, even if its first ready arrived before the load event.
function challengePeer(): void {
  if (!notesPeer || row.superseded) return;
  challenge = crypto.randomUUID();
  frame.contentWindow?.postMessage({ type: "mono-agent/design-notes-context", version: 1, peer: notesPeer, challenge }, consoleOrigin());
}
frame.addEventListener("load", () => {
  if (!notesPeer) return;
  notes.invalidate();
  if (context?.notes) {
    const { notes: _old, ...base } = context;
    setContext(base);
  }
  challengePeer();
});
window.addEventListener("pagehide", () => notes.invalidate());

window.addEventListener("message", (event: MessageEvent) => {
  // Only a console this panel framed after its handshake is heard.
  if (row.superseded || !loaded || event.source !== frame.contentWindow || event.origin !== consoleOrigin()) return;
  const data = event.data as unknown;
  if (!isRecord(data) || data.version !== 1) return;
  if (data.type === "mono-agent/design-notes-result") return notes.result(data);
  if (data.type === "mono-agent/ready") {
    ready = true;
    generation += 1;
    fallback.hidden = true;
    consoleFeatures = new Set(Array.isArray(data.features) ? data.features.filter((item): item is string => typeof item === "string").slice(0, 16) : []);
    notes.invalidate();
    notesPeer = consoleFeatures.has(DESIGN_NOTES_FEATURE) ? idOrNull(data.peer) ?? undefined : undefined;
    challenge = undefined;
    challengePeer();
    for (const [id] of [...inFlight]) uncertain(id, "The console reloaded.");
    setContext(null);
    // Even legacy consoles send context *after* ready. Never flush against null.
    return;
  }
  if (data.type === "mono-agent/context") {
    if (notesPeer && (data.peer !== notesPeer || !challenge || data.challenge !== challenge)) return;
    const threadId = idOrNull(data.threadId);
    const sourceId = data.sourceId === null ? null : typeof data.sourceId === "string" && data.sourceId.length > 0 && data.sourceId.length <= 256 ? data.sourceId : undefined;
    const title = data.title === null ? null : typeof data.title === "string" ? data.title.slice(0, 300) : undefined;
    if (!ready || threadId === undefined || sourceId === undefined || title === undefined) {
      if (notesPeer) setContext(null);
      return;
    }
    const shareable = typeof data.shareable === "boolean" ? data.shareable : null;
    const token = idOrNull(data.contextToken);
    setContext({ consoleOrigin: consoleOrigin(), consoleGeneration: generation, sourceId, threadId, title, shareable,
      ...(notesPeer && token && data.chatVisible === true ? { notes: { peer: notesPeer, token, canUpload: data.notesUpload === true } } : {}) });
    if (row.result !== null) clearResult();
    flushQueue();
    return;
  }
  if (data.type === "mono-agent/pick-result" && typeof data.id === "string" && typeof data.outcome === "string") {
    onPickResult(data.id, data.outcome);
  }
});

function scheduleExpiry(): void {
  if (queueTimer !== undefined) clearTimeout(queueTimer);
  const oldest = queued[0];
  if (oldest === undefined) return;
  queueTimer = setTimeout(() => {
    while (queued[0] !== undefined && Date.now() - queued[0].at >= QUEUE_TTL_MS) queued.shift();
    showStatus("Pick discarded", "error", "The console did not load in time.");
    scheduleExpiry();
  }, Math.max(0, oldest.at + QUEUE_TTL_MS - Date.now()));
}

function flushQueue(): void {
  if (queueTimer !== undefined) clearTimeout(queueTimer);
  const now = Date.now();
  for (const item of queued.splice(0)) if (now - item.at <= QUEUE_TTL_MS) deliver(item.pick);
}

function showConnection(state: ConnectionState): void {
  row.connection = state;
  connectionElement.dataset.status = state.status;
  const host = (() => { try { return new URL(state.consoleUrl).host; } catch { return state.consoleUrl; } })();
  connectionElement.querySelector("span")!.textContent = state.status === "connected" ? `Chrome shared with ${host}`
    : state.status === "connecting" ? `Connecting to ${host}…` : `Not connected to ${host}`;
  connectionElement.title = state.detail ?? "";
  renderRow();
}

function clearResult(): void {
  if (resultTimer !== undefined) clearTimeout(resultTimer);
  resultTimer = undefined;
  row.result = null;
  renderRow();
}

// ---- the worker port, reconnected if the worker restarts ----------------------

let port: chrome.runtime.Port | undefined;

function post(message: PanelToWorker): void {
  if (row.superseded || peer !== "ready") return;
  try { port?.postMessage(message); } catch { /* reconnecting */ }
}

async function windowOfPanel(): Promise<number | undefined> {
  return (await chrome.windows.getCurrent().catch(() => undefined))?.id;
}

function alive(): boolean {
  try { return chrome.runtime?.id !== undefined; } catch { return false; }
}

/** Frame the console once the handshake passed and its address is known. */
function maybeLoad(): void {
  if (peer === "ready" && consoleKnown && !loaded) load();
}

/** Stop framing the console: whatever it holds was trusted under a handshake that no longer stands. */
function unloadConsole(): void {
  clearTimeout(readyTimer);
  if (loaded) frame.src = "about:blank";
  loaded = false;
  consoleMoved = false;
  frame.removeAttribute("inert");
  ready = false;
  frame.hidden = true;
  fallback.hidden = true;
  notesPeer = challenge = undefined;
  notes.invalidate();
  context = null;
  clearTimeout(queueTimer);
  queued.length = 0;
  for (const delivery of inFlight.values()) clearTimeout(delivery.timer);
  inFlight.clear();
  clearStatus();
}

/**
 * Keep a framed console, and the message the user is writing in it, while the
 * worker is not answering for now, but let nobody act through it: it is inert
 * (the iframe has its own Send), nothing reaches the worker, and picks waiting
 * for it are dropped with a notice, never replayed later.
 */
function suspendConsole(): void {
  if (!loaded) return;
  frame.setAttribute("inert", "");
  if (document.activeElement === frame) frame.blur();
  if (queued.length > 0) {
    clearTimeout(queueTimer);
    queued.length = 0;
    showStatus("Pick discarded", "error", "mono-agent for Chrome stopped answering before the console took it. Pick again once it answers.");
  }
}

/**
 * Show how to recover instead of the console. Never reloads anything itself.
 * A console is kept (suspended) only while the worker is merely not answering;
 * anything definite unloads it.
 */
function showGuidance(kind: Guidance): void {
  const text = GUIDANCE[kind];
  const keep = kind === "absent" && loaded;
  if (keep) suspendConsole();
  else unloadConsole();
  reloadTitle.textContent = text.title;
  reloadDetail.textContent = keep ? `${text.detail} ${KEPT}` : text.detail;
  reloadRetry.hidden = kind === "orphan";
  reloadSection.hidden = false;
  connectionElement.dataset.status = "disconnected";
  connectionElement.querySelector("span")!.textContent = text.status;
  connectionElement.title = text.detail;
  row.connection = null;
  row.blocked = text.title;
  pendingRequest = undefined;
  row.target = null;
  pickButton.disabled = true;
  pickButton.setAttribute("aria-pressed", "false");
  renderRow();
}

/** The worker will not (or no longer) serve this panel: stop talking to it. */
function refuse(kind: Guidance): void {
  peer = kind === "orphan" ? "orphan" : kind === "absent" ? "absent" : "refused";
  clearTimeout(handshakeTimer);
  const old = port;
  port = undefined;
  try { old?.disconnect(); } catch { /* already gone */ }
  showGuidance(kind);
}

function refusal(reason: PanelRefusal): Guidance {
  return reason === "panel_location" ? "location" : "mismatch";
}

function welcomed(): void {
  peer = "ready";
  autoRetries = 0;
  clearTimeout(handshakeTimer);
  reloadSection.hidden = true;
  delete row.blocked;
  if (!row.superseded) pickButton.disabled = false;
  post({ type: "panel.context", context });
  if (loaded && consoleMoved) load();
  else if (loaded) frame.removeAttribute("inert");
  maybeLoad();
  if (loaded) frame.hidden = false;
  renderRow();
}

function connect(): void {
  if (row.superseded || peer === "orphan") return;
  if (ownBase === undefined) {
    refuse("location");
    return;
  }
  let next: chrome.runtime.Port;
  try {
    next = chrome.runtime.connect({ name: SIDE_PANEL_PORT });
  } catch {
    // The extension was reloaded or removed under this page.
    refuse("orphan");
    return;
  }
  port = next;
  peer = "pending";
  const nonce = crypto.randomUUID();
  clearTimeout(handshakeTimer);
  // Bounded: say what to do, and keep listening for a late welcome.
  handshakeTimer = setTimeout(() => { if (port === next && peer === "pending") showGuidance("absent"); }, HANDSHAKE_TIMEOUT_MS);
  next.onMessage.addListener((message: WorkerToPanel) => {
    if (port !== next || row.superseded) return;
    if (peer !== "ready") {
      if (message.type === "worker.welcome") {
        if (message.nonce === nonce && message.build === EXTENSION_BUILD) welcomed();
        else if (message.nonce === nonce) refuse("mismatch");
        return;
      }
      if (message.type === "worker.refused") {
        if (message.nonce === nonce || message.nonce === null) refuse(refusal(message.reason));
        return;
      }
      // A worker that talks before the handshake predates it: another build.
      refuse("mismatch");
      return;
    }
    switch (message.type) {
      case "worker.refused":
        refuse(refusal(message.reason));
        return;
      case "worker.welcome":
        return;
      case "worker.notes":
        notes.receive(message);
        return;
      case "worker.pick":
        if (message.pick.target.consoleGeneration !== generation) {
          showStatus("Not added: the panel changed", "error");
          return;
        }
        deliver(message.pick);
        return;
      case "worker.pick-state":
        pickButton.setAttribute("aria-pressed", String(message.pick.toggle));
        return;
      case "worker.connection":
        showConnection(message.connection);
        return;
      case "worker.pick-failed":
        statusPick = undefined;
        showStatus("Pick failed", "error", message.message);
        return;
      case "worker.target": {
        const before = row.target?.tab;
        const after = (message.target as PanelTarget).tab;
        // A result belongs to the tab it was about: another tab, or the same tab after a load, starts clean.
        if (row.result !== null && (before?.tabId !== after?.tabId || before?.epoch !== after?.epoch)) clearResult();
        row.target = message.target as PanelTarget;
        notes.update(context, row.target);
        renderRow();
        return;
      }
      case "worker.superseded":
        row.superseded = true;
        notes.invalidate();
        ready = false;
        context = null;
        pendingRequest = undefined;
        row.target = null;
        clearTimeout(resultTimer);
        clearTimeout(queueTimer);
        queued.length = 0;
        for (const delivery of inFlight.values()) clearTimeout(delivery.timer);
        inFlight.clear();
        clearStatus();
        pickButton.disabled = true;
        pickButton.setAttribute("aria-pressed", "false");
        renderRow();
        return;
      case "worker.share-result": {
        if (pendingRequest?.requestId !== message.requestId) return;
        pendingRequest = undefined;
        const title = message.title?.replace(/^mono · /u, "");
        row.result = {
          ok: message.ok, action: message.action,
          text: message.ok
            ? message.action === "share" ? `Shared with “${title ?? "the conversation"}”` : `Stopped sharing with “${title ?? "the conversation"}”`
            : message.error?.message ?? "That did not work.",
        };
        if (resultTimer !== undefined) clearTimeout(resultTimer);
        resultTimer = setTimeout(clearResult, RESULT_MS);
        renderRow();
        return;
      }
      default:
    }
  });
  next.onDisconnect.addListener(() => {
    if (port !== next || row.superseded) return;
    port = undefined;
    if (!alive()) {
      refuse("orphan");
      return;
    }
    notes.invalidate();
    pickButton.setAttribute("aria-pressed", "false");
    pendingRequest = undefined;
    row.target = null;
    renderRow();
    if (peer === "ready") {
      // The worker restarted: a new handshake; the console stays, suspended, meanwhile.
      peer = "pending";
      suspendConsole();
      setTimeout(connect, 500);
      return;
    }
    // No worker took this connection: none runs, or it stopped during the handshake.
    peer = "absent";
    clearTimeout(handshakeTimer);
    showGuidance("absent");
    if (autoRetries < MAX_AUTO_RETRIES) {
      autoRetries += 1;
      setTimeout(connect, AUTO_RETRY_MS);
    }
  });
  void windowOfPanel().then((windowId) => {
    if (port !== next || row.superseded || windowId === undefined) return;
    try { next.postMessage({ type: "panel.hello", windowId, build: EXTENSION_BUILD, nonce } satisfies PanelToWorker); } catch { /* reconnecting */ }
  });
}

reloadRetry.addEventListener("click", () => {
  if (row.superseded || peer === "orphan" || peer === "ready") return;
  autoRetries = 0;
  const old = port;
  port = undefined;
  try { old?.disconnect(); } catch { /* already gone */ }
  connect();
});

pickButton.addEventListener("click", () => {
  earlier.hidden = true;
  if (status.dataset.kind === "error") clearStatus();
  post({ type: "panel.pick-toggle", on: pickButton.getAttribute("aria-pressed") !== "true" });
});

retryButton.addEventListener("click", () => {
  const pick = retryable;
  clearStatus();
  if (pick !== undefined) deliver(pick);
});

tabAction.addEventListener("click", () => {
  const tab = row.target?.tab;
  if (tab === undefined || tab === null || pendingRequest !== undefined || tabAction.disabled) return;
  const requestId = crypto.randomUUID();
  if (resultTimer !== undefined) clearTimeout(resultTimer);
  row.result = null;
  if (tabAction.dataset.kind === "share" && context !== null) {
    pendingRequest = { requestId, action: "share" };
    post({ type: "panel.share", requestId, tabId: tab.tabId, epoch: tab.epoch, context });
  } else if (tabAction.dataset.kind === "unshare" && tab.group.kind === "conversation") {
    pendingRequest = { requestId, action: "unshare" };
    post({ type: "panel.unshare", requestId, tabId: tab.tabId, epoch: tab.epoch, groupId: tab.group.groupId });
  }
  renderRow();
});

document.querySelector("#open-console")!.addEventListener("click", () => void chrome.tabs.create({ url: consoleUrl }));
document.querySelector("#retry")!.addEventListener("click", () => { if (peer === "ready") load(); });
document.querySelector("#open-options")!.addEventListener("click", () => void chrome.runtime.openOptionsPage());

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !(STORAGE_CONSOLE_URL in changes)) return;
  const next = normalizeConsoleUrl(changes[STORAGE_CONSOLE_URL]?.newValue) ?? DEFAULT_CONSOLE_URL;
  if (new URL(next).origin !== consoleOrigin()) {
    generation += 1;
    if (queueTimer !== undefined) clearTimeout(queueTimer);
    queued.length = 0;
    for (const delivery of inFlight.values()) clearTimeout(delivery.timer);
    inFlight.clear();
    clearStatus();
  }
  consoleUrl = next;
  consoleKnown = true;
  // Never a new frame before a handshake: a suspended console is replaced after the next welcome.
  if (peer !== "ready") consoleMoved = loaded;
  else if (loaded) load();
  else maybeLoad();
});

connect();
renderRow();
void chrome.storage.local.get(STORAGE_CONSOLE_URL).then((stored) => {
  consoleUrl = normalizeConsoleUrl(stored[STORAGE_CONSOLE_URL]) ?? DEFAULT_CONSOLE_URL;
  consoleKnown = true;
  maybeLoad();
});
