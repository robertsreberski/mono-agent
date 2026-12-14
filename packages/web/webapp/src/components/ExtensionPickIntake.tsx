import type { ComposerInputHandle } from "../composer-input";
import { useAssistantRuntime } from "@assistant-ui/react";
import { bindPickUpload, PickUploadError } from "../attachment-adapter";
import { useEffect, useLayoutEffect, useRef, useSyncExternalStore, type RefObject } from "react";
import {
  hasLegacyPick, dismissLegacyPick, hasPendingPicks, reportPickResult, reportWaitingPicks, returnPendingPick, subscribeToPicks, takePendingPicks, type PendingPick, type PickTargetKey,
} from "../extension-bridge";

let pickVersion = 0;
const subscribe = (listener: () => void) => subscribeToPicks(() => { pickVersion += 1; listener(); });
const snapshot = () => pickVersion;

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
  readonly inputRef?: RefObject<ComposerInputHandle | null>;
}) {
  const legacy = useSyncExternalStore(subscribeToPicks, hasLegacyPick, hasLegacyPick);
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
      const accept = composer.getState().attachmentAccept.split(",").map(item => item.trim().toLowerCase());
      if (!accept.some(item => item === "*" || item === "*/*" || item === file.type || item === `${file.type.split("/")[0]}/*`
        || (item.startsWith(".") && file.name.toLowerCase().endsWith(item)))) throw new PickUploadError();
      tracked.add(file);
      bindPickUpload(file, owner.signal);
      await composer.addAttachment(file);
      if (!owner.signal.aborted && !composer.getState().attachments.some(item => item.file === file && item.status.type !== "incomplete")) {
        throw new PickUploadError();
      }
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
      const [note, screenshot] = files;
      try {
        await upload(note!);
      } catch {
        if (!owns()) {
          reportPickResult(pick.id, "interrupted");
          return;
        }
        reportPickResult(pick.id, "failed");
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
  return legacy ? <div role="alert" className="composer-browser">
    Pick not added. Update the Chrome extension and pick again. <button type="button" onClick={dismissLegacyPick}>Dismiss</button>
  </div> : null;
}
