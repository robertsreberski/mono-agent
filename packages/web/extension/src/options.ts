/**
 * mono-agent for Chrome: options page (the console URL, default
 * http://localhost:5050). It also says when the extension needs a ↻: the
 * worker answering is another build, its own files are no longer in place,
 * or no worker answers at all (conditional: after a console update).
 */
import {
  DEFAULT_CONSOLE_URL, EXTENSION_BUILD, isSecureConsoleUrl, normalizeConsoleUrl, STORAGE_CONSOLE_URL,
  type ConnectionState, type OptionsStatus, type OptionsToWorker,
} from "./shared.js";

const RELOAD_STEPS = "Open chrome://extensions and press ↻ (Reload) on the mono-agent for Chrome card.";

const form = document.querySelector<HTMLFormElement>("#settings")!;
const input = document.querySelector<HTMLInputElement>("#console-url")!;
const warning = document.querySelector<HTMLElement>("#url-warning")!;
const status = document.querySelector<HTMLElement>("#status")!;
const reload = document.querySelector<HTMLElement>("#reload")!;

function describe(state: ConnectionState | undefined): string {
  if (state === undefined) return "";
  if (state.status === "connected") return `Connected to ${state.consoleUrl}.`;
  if (state.status === "connecting") return `Connecting to ${state.consoleUrl}…`;
  return state.detail ?? `Not connected to ${state.consoleUrl}.`;
}

/** Whether the worker that answered is this page's build with its files in place; says what to do otherwise. */
function showReload(state: Partial<OptionsStatus> | undefined): void {
  const current = state !== undefined && state.build === EXTENSION_BUILD && state.intact === true;
  reload.hidden = current;
  reload.textContent = current ? ""
    : state === undefined ? `mono-agent for Chrome isn't answering. If Chrome restarted after the console updated, it needs a reload. ${RELOAD_STEPS}`
      : `Reload mono-agent for Chrome: its files changed since Chrome loaded it. ${RELOAD_STEPS}`;
}

async function refresh(): Promise<void> {
  const state = await chrome.runtime.sendMessage({ type: "options.status", build: EXTENSION_BUILD } satisfies OptionsToWorker)
    .catch(() => undefined) as Partial<OptionsStatus> | undefined;
  status.textContent = describe(state as ConnectionState | undefined);
  showReload(state);
}

function check(): string | undefined {
  const value = normalizeConsoleUrl(input.value);
  warning.hidden = value === undefined || isSecureConsoleUrl(value);
  input.setCustomValidity(value === undefined ? "Enter an http or https URL, for example http://localhost:5050." : "");
  return value;
}

input.addEventListener("input", () => void check());
form.addEventListener("submit", (event) => {
  event.preventDefault();
  const value = check();
  if (value === undefined) {
    input.reportValidity();
    return;
  }
  input.value = value;
  void chrome.storage.local.set({ [STORAGE_CONSOLE_URL]: value }).then(() => {
    status.textContent = `Saved. Connecting to ${value}…`;
    setTimeout(() => void refresh(), 1_500);
  });
});
document.querySelector("#reconnect")!.addEventListener("click", () => {
  void chrome.runtime.sendMessage({ type: "options.reconnect", build: EXTENSION_BUILD } satisfies OptionsToWorker).catch(() => undefined).then((state) => {
    status.textContent = describe(state as ConnectionState | undefined);
    showReload(state as Partial<OptionsStatus> | undefined);
    setTimeout(() => void refresh(), 1_500);
  });
});

void chrome.storage.local.get(STORAGE_CONSOLE_URL).then((stored) => {
  input.value = normalizeConsoleUrl(stored[STORAGE_CONSOLE_URL]) ?? DEFAULT_CONSOLE_URL;
  check();
  void refresh();
});
