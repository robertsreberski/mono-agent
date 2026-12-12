/**
 * mono-agent for Chrome: service worker entry.
 *
 * Every listener is registered synchronously at the top level, as MV3
 * requires for events to wake a stopped worker; each one waits for the
 * restored state before acting.
 */
import { ExtensionHost } from "./host.js";
import { registerListeners } from "./listeners.js";

const host = new ExtensionHost({ version: chrome.runtime.getManifest().version });
// Diagnostics (and the end-to-end test) reach the registry from the worker's own console.
(globalThis as { monoAgentHost?: ExtensionHost }).monoAgentHost = host;
registerListeners(host);
