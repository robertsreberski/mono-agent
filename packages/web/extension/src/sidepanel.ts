/**
 * mono-agent for Chrome: side panel. Frames the console in embed mode and
 * carries picks to it with the console's `mono-agent/pick` v1 message
 * (`packages/web/webapp/src/extension-bridge.ts`).
 */
import {
  CONSOLE_READY_TIMEOUT_MS, DEFAULT_CONSOLE_URL, normalizeConsoleUrl, SIDE_PANEL_PORT, STORAGE_CONSOLE_URL,
  type ConnectionState, type PanelPick, type PanelToWorker, type WorkerToPanel,
} from "./shared.js";

/** The console's limits for a pick (extension-bridge.ts `PICK_LIMITS`). */
const LIMITS = { id: 128, url: 2_048, title: 300, selector: 1_024, html: 8_192, text: 2_000, screenshotBytes: 8 * 1024 * 1024 } as const;

const frame = document.querySelector<HTMLIFrameElement>("#console")!;
const fallback = document.querySelector<HTMLElement>("#fallback")!;
const pickButton = document.querySelector<HTMLButtonElement>("#pick")!;
const connection = document.querySelector<HTMLElement>("#connection")!;
const status = document.querySelector<HTMLElement>("#status")!;

let consoleUrl = DEFAULT_CONSOLE_URL;
let ready = false;
let readyTimer: ReturnType<typeof setTimeout> | undefined;
let statusTimer: ReturnType<typeof setTimeout> | undefined;
/** Why the worker could not attach a screenshot to the pick that follows. */
let screenshotError: string | undefined;
const queued: PanelPick[] = [];

/** How long a pick confirmation stays in the bar; the composer's chips are the lasting confirmation. */
const PICK_STATUS_MS = 2_000;

/**
 * Pick feedback lives in the panel's own bar, never over the framed console.
 * A confirmation clears after {@link PICK_STATUS_MS}; a pending pick or an
 * error stays until the next pick or Pick toggle replaces it.
 */
function showStatus(text: string, kind: "done" | "pending" | "error", detail = text): void {
  if (statusTimer !== undefined) clearTimeout(statusTimer);
  statusTimer = undefined;
  status.textContent = text;
  status.title = detail;
  status.dataset.kind = kind;
  status.hidden = false;
  if (kind === "done") statusTimer = setTimeout(clearStatus, PICK_STATUS_MS);
}

function clearStatus(): void {
  if (statusTimer !== undefined) clearTimeout(statusTimer);
  statusTimer = undefined;
  status.hidden = true;
  status.textContent = "";
  status.title = "";
  delete status.dataset.kind;
}

function load(): void {
  ready = false;
  fallback.hidden = true;
  const url = new URL("/", consoleUrl);
  url.searchParams.set("embed", "sidepanel");
  frame.src = url.href;
  if (readyTimer !== undefined) clearTimeout(readyTimer);
  // R4: a console tab that still runs an older build can keep serving a shell
  // that refuses to be framed; only a normal tab picks up the new one.
  readyTimer = setTimeout(() => { if (!ready) fallback.hidden = false; }, CONSOLE_READY_TIMEOUT_MS);
}

function dataUrlToBlob(dataUrl: string): Blob | undefined {
  const match = /^data:image\/png;base64,(.+)$/u.exec(dataUrl);
  if (match === null) return undefined;
  const binary = atob(match[1]!);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return new Blob([bytes], { type: "image/png" });
}

function deliver(pick: PanelPick): void {
  const screenshot = pick.screenshot === null ? undefined : dataUrlToBlob(pick.screenshot);
  const message = {
    type: "mono-agent/pick",
    version: 1,
    id: pick.id.slice(0, LIMITS.id),
    page: { url: pick.page.url.slice(0, LIMITS.url), title: pick.page.title.slice(0, LIMITS.title) },
    element: {
      selector: pick.element.selector.slice(0, LIMITS.selector),
      html: pick.element.html.slice(0, LIMITS.html),
      text: pick.element.text.slice(0, LIMITS.text),
      rect: pick.element.rect,
    },
    ...(screenshot === undefined || screenshot.size > LIMITS.screenshotBytes ? {} : { screenshot }),
  };
  frame.contentWindow?.postMessage(message, new URL(consoleUrl).origin);
  if ("screenshot" in message) showStatus("Added to message", "done");
  else {
    // The pick still went in; say so, but keep the missing screenshot visible.
    showStatus("Added without screenshot", "error",
      screenshotError ?? (screenshot === undefined ? "The element was picked without a screenshot." : "The screenshot was too large to attach."));
  }
  screenshotError = undefined;
}

window.addEventListener("message", (event: MessageEvent) => {
  if (event.source !== frame.contentWindow || event.origin !== new URL(consoleUrl).origin) return;
  const data = event.data as { type?: unknown; version?: unknown } | null;
  if (data?.version !== 1) return;
  if (data.type === "mono-agent/ready") {
    ready = true;
    fallback.hidden = true;
    for (const pick of queued.splice(0)) deliver(pick);
  }
});

function showConnection(state: ConnectionState): void {
  connection.dataset.status = state.status;
  const host = (() => { try { return new URL(state.consoleUrl).host; } catch { return state.consoleUrl; } })();
  connection.querySelector("span")!.textContent = state.status === "connected" ? `Chrome shared with ${host}`
    : state.status === "connecting" ? `Connecting to ${host}…` : `Not connected to ${host}`;
  connection.title = state.detail ?? "";
}

const port = chrome.runtime.connect({ name: SIDE_PANEL_PORT });
port.onMessage.addListener((message: WorkerToPanel) => {
  switch (message.type) {
    case "worker.pick":
      if (ready) deliver(message.pick);
      else {
        queued.push(message.pick);
        showStatus("Console loading…", "pending");
      }
      return;
    case "worker.pick-state":
      pickButton.setAttribute("aria-pressed", String(message.pick.toggle));
      return;
    case "worker.connection":
      showConnection(message.connection);
      return;
    case "worker.pick-failed":
      screenshotError = message.message;
      showStatus("Screenshot failed", "error", message.message);
  }
});

pickButton.addEventListener("click", () => {
  if (status.dataset.kind === "error") clearStatus();
  port.postMessage({ type: "panel.pick-toggle", on: pickButton.getAttribute("aria-pressed") !== "true" } satisfies PanelToWorker);
});
document.querySelector("#open-console")!.addEventListener("click", () => void chrome.tabs.create({ url: consoleUrl }));
document.querySelector("#retry")!.addEventListener("click", load);
document.querySelector("#open-options")!.addEventListener("click", () => void chrome.runtime.openOptionsPage());

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !(STORAGE_CONSOLE_URL in changes)) return;
  consoleUrl = normalizeConsoleUrl(changes[STORAGE_CONSOLE_URL]?.newValue) ?? DEFAULT_CONSOLE_URL;
  load();
});

void chrome.storage.local.get(STORAGE_CONSOLE_URL).then((stored) => {
  consoleUrl = normalizeConsoleUrl(stored[STORAGE_CONSOLE_URL]) ?? DEFAULT_CONSOLE_URL;
  load();
});
