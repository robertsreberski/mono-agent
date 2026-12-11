import { useAui } from "@assistant-ui/react";
import { useEffect, useSyncExternalStore, type RefObject } from "react";
import { hasPendingPicks, subscribeToPicks, takePendingPicks } from "../extension-bridge";

let pickVersion = 0;
const subscribe = (listener: () => void) => subscribeToPicks(() => { pickVersion += 1; listener(); });
const snapshot = () => pickVersion;

const notice = (message: string) => {
  window.dispatchEvent(new CustomEvent("mono-agent:notice", { detail: { message, tone: "error" } }));
};

const pageLabel = (url: string, title: string): string => {
  const trimmed = title.trim();
  if (trimmed.length > 0) return trimmed.length > 60 ? `${trimmed.slice(0, 59)}…` : trimmed;
  try { return new URL(url).host; } catch { return "the page"; }
};

/**
 * Moves elements picked in the Chrome side panel into this composer as
 * ordinary attachments (screenshot + Markdown note), through the same upload
 * path as a chosen file. Picks wait while the composer cannot take files, for
 * example before a conversation with an upload-capable agent is open.
 */
export function ExtensionPickIntake({ canUpload, inputRef }: {
  readonly canUpload: boolean;
  readonly inputRef?: RefObject<HTMLTextAreaElement | null>;
}) {
  const aui = useAui();
  const version = useSyncExternalStore(subscribe, snapshot, snapshot);
  useEffect(() => {
    if (!canUpload || !hasPendingPicks()) return;
    for (const { pick, files } of takePendingPicks()) {
      const label = pageLabel(pick.page.url, pick.page.title);
      void Promise.all(files.map((file) => aui.composer().addAttachment(file))).then(
        // The chips are the confirmation; a toast would cover the composer
        // in a side panel. Focus invites the comment that goes with the pick.
        () => inputRef?.current?.focus({ preventScroll: true }),
        () => notice(`The picked element from ${label} could not be attached.`),
      );
    }
  }, [aui, canUpload, inputRef, version]);
  return null;
}
