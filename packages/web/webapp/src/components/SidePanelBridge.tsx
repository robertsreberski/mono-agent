import { useEffect, useLayoutEffect, useMemo, useState } from "react";
import { DESIGN_NOTES_FEATURE } from "../../../src/browser-design-notes.js";
import { NotesReceiver } from "../design-notes";
import { useConsoleStore } from "../console-store";
import {
  CONSOLE_FEATURES,
  CONTEXT_MESSAGE_TYPE,
  READY_MESSAGE_TYPE,
  allowedExtensionOrigins,
  isSidePanelEmbed,
  isTrustedExtensionEvent,
  listenForExtensionPicks,
  postToExtension,
} from "../extension-bridge";

/**
 * Connects the console to the Chrome extension side panel that frames it:
 * announces readiness (and what it can do), reports the open conversation and
 * whether it may share a Chrome tab, and accepts picks. Does
 * nothing outside embed mode or before the server names an allowed extension.
 */
export function SidePanelBridge({ chatVisible = false }: { chatVisible?: boolean }) {
  const store = useConsoleStore();
  const ids = store.bootstrap?.browserExtension?.ids;
  const idsKey = ids?.join(",") ?? "";
  // Keyed by the ids themselves, not by the bootstrap array identity.
  const origins = useMemo(() => allowedExtensionOrigins(ids), [idsKey]);
  const active = isSidePanelEmbed() && window.parent !== window && origins.size > 0;
  const receiver = useMemo(() => active && typeof crypto.randomUUID === "function" ? new NotesReceiver(result => postToExtension(window.parent, origins, { ...result })) : undefined,
    [active, origins]);
  const [handshake, setHandshake] = useState<{ peer: string; challenge: string }>();
  const challenge = handshake && handshake.peer === receiver?.peer ? handshake.challenge : undefined;
  useEffect(() => {
    if (!active) return;
    const stop = listenForExtensionPicks(window, origins);
    if (!receiver) {
      postToExtension(window.parent, origins, { type: READY_MESSAGE_TYPE, features: [...CONSOLE_FEATURES] });
      return stop;
    }
    let accepted: string | undefined;
    const receive = (event: MessageEvent) => {
      if (!isTrustedExtensionEvent(event, window.parent, origins)) return;
      const data = event.data;
      if (data?.type === "mono-agent/design-notes-context" && data.version === 1 && data.peer === receiver.peer
        && typeof data.challenge === "string" && /^[a-zA-Z0-9-]{1,128}$/u.test(data.challenge)) {
        if (accepted === data.challenge) return;
        accepted = data.challenge;
        receiver.select();
        setHandshake({ peer: receiver.peer, challenge: data.challenge });
      } else receiver.receive(data);
    };
    const hide = () => receiver.select();
    window.addEventListener("message", receive);
    window.addEventListener("pagehide", hide);
    postToExtension(window.parent, origins, { type: READY_MESSAGE_TYPE, features: [...CONSOLE_FEATURES, DESIGN_NOTES_FEATURE], peer: receiver.peer });
    return () => { stop(); window.removeEventListener("message", receive); window.removeEventListener("pagehide", hide); };
  }, [active, receiver, origins]);
  const threadId = store.selectedThreadId ?? null;
  const sourceId = store.selectedAgentId ?? null;
  const title = store.selectedThread?.title ?? null;
  // Shared Chrome is for ordinary, unarchived web conversations (cron and webhook threads never get a tab group).
  const thread = store.selectedThread;
  const shareable = thread !== null && thread !== undefined && thread.id === threadId && thread.trigger === undefined && thread.archivedAt === null;
  const eligible = chatVisible && shareable && thread.sourceId === sourceId && !store.selectionLoading && !store.selectionError;
  // Capability controls starting and adding notes, not the current chat's
  // right to reconcile an earlier receipt. Live readiness is checked at Add.
  const notesUpload = eligible && store.selectedAgent?.sourceId === sourceId
    && store.selectedAgent.supportsAttachments === true && thread.canUpload !== false;
  const token = useMemo(() => receiver && challenge ? crypto.randomUUID() : undefined,
    [receiver, challenge, threadId, sourceId, eligible, notesUpload, store.selectionGeneration, store.selectedAgent?.generation]);
  useLayoutEffect(() => {
    if (!receiver || !eligible || !sourceId || !threadId || !token) return;
    receiver.select({ sourceId, threadId, token });
    return () => receiver.select();
  }, [receiver, eligible, sourceId, threadId, token]);
  useEffect(() => {
    if (!active) return;
    // Legacy panels never challenge. Keep their unextended context intact.
    postToExtension(window.parent, origins, { type: CONTEXT_MESSAGE_TYPE, threadId, sourceId, title, shareable,
      ...(receiver && challenge && token ? { peer: receiver.peer, challenge, contextToken: token, chatVisible: eligible, notesUpload } : {}) });
  }, [active, receiver, origins, threadId, sourceId, title, shareable, challenge, token, eligible, notesUpload]);
  return null;
}
