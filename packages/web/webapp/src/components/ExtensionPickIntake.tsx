import { useAssistantRuntime } from "@assistant-ui/react";
import { bindPickUpload } from "../attachment-adapter";
import { useEffect, useLayoutEffect, useRef, useSyncExternalStore, type RefObject } from "react";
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

/**
 * Moves elements picked in the Chrome side panel into this composer as
 * ordinary attachments (Markdown note, then screenshot), through the same
 * upload path as a chosen file — but only picks made for this composer's
 * conversation; others wait for theirs.
 *
 * The composer owns a pick only while ALL of these hold: this intake is
 * still mounted (the composer is keyed by conversation, so switching unmounts
 * it), its key is the pick's conversation, and the assistant-ui runtime has
 * settled on that conversation too (the store selects first; the runtime
 * follows when the conversation loads). Ownership is checked before the note,
 * between the note and the screenshot, and after the last upload. A pick not
 * yet started goes back to the queue; one cut off part-way is reported
 * `interrupted`, never `attached`. The panel hears what happened.
 */
export function ExtensionPickIntake({ canUpload, composerKey, runtimeThreadId, inputRef }: {
  readonly canUpload: boolean;
  readonly composerKey: PickTargetKey;
  /** The conversation the assistant-ui runtime is on (`remoteId`; null for a new one). */
  readonly runtimeThreadId: string | null;
  readonly inputRef?: RefObject<HTMLTextAreaElement | null>;
}) {
  const composer = useAssistantRuntime().thread.composer;
  const version = useSyncExternalStore(subscribe, snapshot, snapshot);
  const { sourceId, threadId } = composerKey;
  const settled = runtimeThreadId === threadId;
  // Invalidate synchronously at commit, including away-and-back transitions.
  // New picks do not invalidate an upload already under way.
  const generation = useRef(0);
  const lifetime = useRef<{ owner: AbortController; files: WeakSet<File> } | null>(null);
  useLayoutEffect(() => {
    const owner = new AbortController();
    const files = new WeakSet<File>();
    lifetime.current = { owner, files };
    return () => {
      // The assistant-ui composer can survive an agent switch (new → new).
      // Retire only this intake's files, including already completed pairs.
      owner.abort();
      composer.getState().attachments.forEach((item, index) => {
        if (item.file && files.has(item.file)) void composer.getAttachmentByIndex(index).remove().catch(() => undefined);
      });
    };
  }, [composer, sourceId, threadId, runtimeThreadId]);
  useLayoutEffect(() => () => { generation.current += 1; }, [sourceId, threadId, runtimeThreadId, canUpload]);
  useEffect(() => {
    if (!hasPendingPicks()) return;
    if (!canUpload || !settled) {
      reportWaitingPicks();
      return;
    }
    const key = { sourceId, threadId };
    const token = generation.current;
    const { owner, files: tracked } = lifetime.current!;
    const owns = (): boolean => generation.current === token && !owner.signal.aborted;
    const upload = async (file: File): Promise<void> => {
      tracked.add(file);
      bindPickUpload(file, owner.signal);
      await composer.addAttachment(file);
      if (owner.signal.aborted) {
        // Catch a final yield already handed to assistant-ui at unmount.
        composer.getState().attachments.forEach((item, index) => {
          if (item.file === file) void composer.getAttachmentByIndex(index).remove().catch(() => undefined);
        });
      }
    };
    const attach = async (item: PendingPick): Promise<void> => {
      const { pick, files } = item;
      if (!owns()) {
        // The conversation changed (or uploads stopped) before this pick's turn came: it waits for its own composer again.
        returnPendingPick(item);
        return;
      }
      const label = pageLabel(pick.page.url, pick.page.title);
      const [note, screenshot] = files;
      try {
        await upload(note!);
      } catch {
        if (!owns()) {
          reportPickResult(pick.id, "interrupted");
          return;
        }
        reportPickResult(pick.id, "failed");
        notice(`The picked element from ${label} could not be attached.`);
        return;
      }
      if (!owns()) {
        // The conversation changed while the note uploaded: whether the note
        // stayed in that message box is unknown, and the picture must not
        // follow it anywhere else.
        reportPickResult(pick.id, "interrupted");
        return;
      }
      if (screenshot !== undefined) {
        try {
          await upload(screenshot);
        } catch {
          if (!owns()) {
            reportPickResult(pick.id, "interrupted");
            return;
          }
          reportPickResult(pick.id, "partial");
          notice(`The screenshot of the picked element from ${label} could not be attached.`);
          return;
        }
        if (!owns()) {
          reportPickResult(pick.id, "interrupted");
          return;
        }
      }
      reportPickResult(pick.id, "attached");
      // The chips are the confirmation; a toast would cover the composer
      // in a side panel. Focus invites the comment that goes with the pick.
      inputRef?.current?.focus({ preventScroll: true });
    };
    const taken = takePendingPicks(key);
    void taken.reduce((chain, item) => chain.then(() => attach(item)), Promise.resolve());
  }, [composer, canUpload, settled, inputRef, version, sourceId, threadId]);
  return null;
}
