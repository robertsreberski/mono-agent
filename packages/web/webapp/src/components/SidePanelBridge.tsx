import { useEffect, useMemo } from "react";
import { useConsoleStore } from "../console-store";
import {
  CONSOLE_FEATURES,
  CONTEXT_MESSAGE_TYPE,
  READY_MESSAGE_TYPE,
  allowedExtensionOrigins,
  isSidePanelEmbed,
  listenForExtensionPicks,
  postToExtension,
} from "../extension-bridge";

/**
 * Connects the console to the Chrome extension side panel that frames it:
 * announces readiness (and what it can do), reports the open conversation and
 * whether it may share a Chrome tab, and accepts picks. Does
 * nothing outside embed mode or before the server names an allowed extension.
 */
export function SidePanelBridge() {
  const store = useConsoleStore();
  const ids = store.bootstrap?.browserExtension?.ids;
  const idsKey = ids?.join(",") ?? "";
  // Keyed by the ids themselves, not by the bootstrap array identity.
  const origins = useMemo(() => allowedExtensionOrigins(ids), [idsKey]);
  const active = isSidePanelEmbed() && window.parent !== window && origins.size > 0;
  useEffect(() => {
    if (!active) return;
    const stop = listenForExtensionPicks(window, origins);
    postToExtension(window.parent, origins, { type: READY_MESSAGE_TYPE, features: [...CONSOLE_FEATURES] });
    return stop;
  }, [active, origins]);
  const threadId = store.selectedThreadId ?? null;
  const sourceId = store.selectedAgentId ?? null;
  const title = store.selectedThread?.title ?? null;
  // Shared Chrome is for ordinary, unarchived web conversations (cron and webhook threads never get a tab group).
  const thread = store.selectedThread;
  const shareable = thread !== null && thread !== undefined && thread.id === threadId && thread.trigger === undefined && thread.archivedAt === null;
  useEffect(() => {
    if (!active) return;
    postToExtension(window.parent, origins, { type: CONTEXT_MESSAGE_TYPE, threadId, sourceId, title, shareable });
  }, [active, origins, threadId, sourceId, title, shareable]);
  return null;
}
