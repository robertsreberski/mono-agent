import { panelUrlShape } from "./generation.js";
import type { ExtensionHost } from "./host.js";
import {
  KEEPALIVE_ALARM, KEEPALIVE_PERIOD_MINUTES, NOTES_PORT, SIDE_PANEL_PORT, STORAGE_CONSOLE_URL,
  type ContentToWorker, type OptionsToWorker,
} from "./shared.js";

/** Wire Chrome's events to the host. Called once, synchronously, at the top of the worker. */
export function registerListeners(host: ExtensionHost): void {
  const start = (): void => {
    void chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: KEEPALIVE_PERIOD_MINUTES });
    void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => undefined);
    void host.ready.then(() => host.connection.ensure());
  };

  chrome.runtime.onInstalled.addListener(() => {
    start();
    // Tabs that were open before the install (or this ↻) have no content script of this build yet.
    void host.ready.then(() => host.contentScriptFile()).then(async (file) => {
      if (file === undefined) return;
      for (const tab of await chrome.tabs.query({ url: ["http://*/*", "https://*/*"] })) {
        if (tab.id !== undefined) void chrome.scripting.executeScript({ target: { tabId: tab.id }, files: [file] }).catch(() => undefined);
      }
    });
  });
  chrome.runtime.onStartup.addListener(start);
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === KEEPALIVE_ALARM) void host.ready.then(() => host.connection.ensure());
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && STORAGE_CONSOLE_URL in changes) {
      host.retireNotes();
      void host.ready.then(() => host.connection.restart());
    }
  });

  chrome.debugger.onEvent.addListener((source, method, params) => {
    void host.ready.then(() => host.onDebuggerEvent(source, method, params as Record<string, unknown> | undefined));
  });
  chrome.debugger.onDetach.addListener((source, reason) => {
    void host.ready.then(() => host.onDebuggerDetach(source, reason));
  });
  chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
    void host.ready.then(() => host.onTabUpdated(tabId, change, tab));
  });
  chrome.tabs.onActivated.addListener((info) => {
    void host.ready.then(() => host.onTabActivated(info));
  });
  chrome.tabs.onDetached.addListener(tabId => host.retirePage(tabId));
  chrome.tabs.onReplaced.addListener((_added, removed) => host.retirePage(removed));
  chrome.tabs.onAttached.addListener((tabId, info) => {
    void host.ready.then(() => host.onTabAttached(tabId, info.newWindowId));
  });
  chrome.tabs.onCreated.addListener((tab) => {
    void host.ready.then(() => host.onTabCreated(tab));
  });
  chrome.tabs.onRemoved.addListener((tabId) => {
    void host.ready.then(() => host.onTabRemoved(tabId));
  });
  chrome.tabGroups.onRemoved.addListener((group) => {
    void host.ready.then(() => host.onGroupRemoved(group.id));
  });
  chrome.tabGroups.onUpdated.addListener(() => {
    void host.ready.then(() => host.onGroupUpdated());
  });

  chrome.runtime.onConnect.addListener((port) => {
    const sender = port.sender;
    if (port.name.startsWith(NOTES_PORT) && sender?.id === chrome.runtime.id) {
      host.onNotesConnected(port);
      return;
    }
    // Only the extension's own side panel pages (also when opened as a tab); the
    // handshake then binds only this worker's exact one and refuses the others.
    if (port.name !== SIDE_PANEL_PORT || sender?.id !== chrome.runtime.id || typeof sender.url !== "string"
      || !panelUrlShape(sender.url, chrome.runtime.getURL(""))) return;
    // Listen at once: the panel says hello right away, and a message without a listener is lost.
    host.onPanelConnected(port);
    void host.ready.then(() => host.connection.ensure());
  });

  chrome.runtime.onMessage.addListener((message: ContentToWorker | OptionsToWorker, sender, respond) => {
    if (sender.id !== chrome.runtime.id) return false;
    if (message.type === "options.status") {
      void host.optionsStatus().then(respond, () => respond(undefined));
      return true;
    }
    if (message.type === "options.reconnect") {
      void host.ready.then(() => host.connection.restart()).then(() => host.optionsStatus()).then(respond, () => respond(undefined));
      return true;
    }
    void host.ready.then(() => host.onContentMessage(message, sender)).then(respond, () => respond(undefined));
    return true;
  });

  start();
}
