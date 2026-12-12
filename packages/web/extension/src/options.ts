/** mono-agent for Chrome: options page (the console URL, default http://localhost:5050). */
import {
  DEFAULT_CONSOLE_URL, isSecureConsoleUrl, normalizeConsoleUrl, STORAGE_CONSOLE_URL,
  type ConnectionState, type OptionsToWorker,
} from "./shared.js";

const form = document.querySelector<HTMLFormElement>("#settings")!;
const input = document.querySelector<HTMLInputElement>("#console-url")!;
const warning = document.querySelector<HTMLElement>("#url-warning")!;
const status = document.querySelector<HTMLElement>("#status")!;

function describe(state: ConnectionState | undefined): string {
  if (state === undefined) return "";
  if (state.status === "connected") return `Connected to ${state.consoleUrl}.`;
  if (state.status === "connecting") return `Connecting to ${state.consoleUrl}…`;
  return state.detail ?? `Not connected to ${state.consoleUrl}.`;
}

async function refresh(): Promise<void> {
  const state = await chrome.runtime.sendMessage({ type: "options.status" } satisfies OptionsToWorker).catch(() => undefined) as ConnectionState | undefined;
  status.textContent = describe(state);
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
  void chrome.runtime.sendMessage({ type: "options.reconnect" } satisfies OptionsToWorker).then((state) => {
    status.textContent = describe(state as ConnectionState | undefined);
    setTimeout(() => void refresh(), 1_500);
  });
});

void chrome.storage.local.get(STORAGE_CONSOLE_URL).then((stored) => {
  input.value = normalizeConsoleUrl(stored[STORAGE_CONSOLE_URL]) ?? DEFAULT_CONSOLE_URL;
  check();
  void refresh();
});
