import { useAui } from "@assistant-ui/react";
import { useEffect, useRef, useSyncExternalStore, type RefObject } from "react";
import {
  hasPendingPicks, reportPickResult, reportWaitingPicks, returnPendingPick, subscribeToPicks, takePendingPicks, type PendingPick, type PickTargetKey,
} from "../extension-bridge";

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

const sameKey = (a: PickTargetKey, b: PickTargetKey): boolean => a.sourceId === b.sourceId && a.threadId === b.threadId;

/**
 * Moves elements picked in the Chrome side panel into this composer as
 * ordinary attachments (Markdown note, then screenshot), through the same
 * upload path as a chosen file — but only picks made for this composer's
 * conversation; others wait for theirs. Each attachment waits for its upload
 * (`addAttachment` settles when it is uploaded and rejects when it failed),
 * and the composer must still be the pick's before the screenshot follows
 * the note. The panel hears what happened.
 */
export function ExtensionPickIntake({ canUpload, composerKey, inputRef }: {
  readonly canUpload: boolean;
  readonly composerKey: PickTargetKey;
  readonly inputRef?: RefObject<HTMLTextAreaElement | null>;
}) {
  const aui = useAui();
  const version = useSyncExternalStore(subscribe, snapshot, snapshot);
  const current = useRef(composerKey);
  current.current = composerKey;
  const { sourceId, threadId } = composerKey;
  useEffect(() => {
    if (!hasPendingPicks()) return;
    if (!canUpload) {
      reportWaitingPicks();
      return;
    }
    const key = { sourceId, threadId };
    const composer = aui.composer();
    const attach = async (item: PendingPick): Promise<void> => {
      const { pick, files } = item;
      if (!sameKey(current.current, key)) {
        // The conversation changed before this pick's turn came: it waits for its own composer again.
        returnPendingPick(item);
        return;
      }
      const label = pageLabel(pick.page.url, pick.page.title);
      const [note, screenshot] = files;
      try {
        await composer.addAttachment(note!);
      } catch {
        reportPickResult(pick.id, "failed");
        notice(`The picked element from ${label} could not be attached.`);
        return;
      }
      if (screenshot !== undefined) {
        if (!sameKey(current.current, key)) {
          // The conversation changed while the note uploaded: the picture must not follow it anywhere else.
          reportPickResult(pick.id, "partial");
          notice(`Only the note of the picked element from ${label} was added: the conversation changed.`);
          return;
        }
        try {
          await composer.addAttachment(screenshot);
        } catch {
          reportPickResult(pick.id, "partial");
          notice(`The screenshot of the picked element from ${label} could not be attached.`);
          return;
        }
      }
      reportPickResult(pick.id, "attached");
      // The chips are the confirmation; a toast would cover the composer
      // in a side panel. Focus invites the comment that goes with the pick.
      if (sameKey(current.current, key)) inputRef?.current?.focus({ preventScroll: true });
    };
    const taken = takePendingPicks(key);
    void taken.reduce((chain, item) => chain.then(() => attach(item)), Promise.resolve());
  }, [aui, canUpload, inputRef, version, sourceId, threadId]);
  return null;
}
