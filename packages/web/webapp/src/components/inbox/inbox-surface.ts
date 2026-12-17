import { useCallback, useEffect, useState } from "react";

/**
 * A history-state field marking entries pushed while the phone's Inbox is
 * open. It rides alongside the shell's own mobile-navigation marker, so a
 * conversation pushed from the Inbox inherits it: Back from that conversation
 * lands on the Inbox, and Back again on the Dashboard.
 */
export const INBOX_HISTORY_STATE_KEY = "monoAgentInbox";
const MOBILE_MEDIA = "(max-width: 900px)";

const isMobile = (): boolean => typeof window.matchMedia === "function" && window.matchMedia(MOBILE_MEDIA).matches;

const historyOwnsInbox = (state: unknown = window.history.state): boolean =>
  typeof state === "object" && state !== null && (state as Record<string, unknown>)[INBOX_HISTORY_STATE_KEY] === true;

export interface InboxSurface {
  readonly open: boolean;
  readonly openInbox: () => void;
  readonly close: () => void;
}

/**
 * Whether the Dashboard slot shows the Inbox. Desktop keeps no history for
 * it; a phone pushes one entry so the system Back closes it.
 */
export function useInboxSurface(): InboxSurface {
  const [open, setOpen] = useState(() => isMobile() && historyOwnsInbox());

  useEffect(() => {
    const onPopState = (event: PopStateEvent) => {
      if (!isMobile()) return;
      const owned = historyOwnsInbox(event.state);
      setOpen((current) => {
        if (current && !owned) restoreBellFocus();
        return owned;
      });
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  const openInbox = useCallback(() => {
    if (isMobile() && !historyOwnsInbox()) {
      const state = typeof window.history.state === "object" && window.history.state !== null ? window.history.state as Record<string, unknown> : {};
      window.history.pushState({ ...state, [INBOX_HISTORY_STATE_KEY]: true }, "", window.location.href);
    }
    setOpen(true);
  }, []);

  const close = useCallback(() => {
    if (isMobile() && historyOwnsInbox()) {
      // The popstate listener above closes it, as the system Back would.
      window.history.back();
      return;
    }
    setOpen(false);
    restoreBellFocus();
  }, []);

  return { open, openInbox, close };
}

function restoreBellFocus(): void {
  window.setTimeout(() => {
    document.querySelector<HTMLButtonElement>(".inbox-button")?.focus({ preventScroll: true });
  }, 0);
}
