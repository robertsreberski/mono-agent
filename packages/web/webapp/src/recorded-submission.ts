import { formatQuotedTurn } from "../../src/project-context";
import type { CompleteAttachment } from "@assistant-ui/react";
import type { RecordedDraft } from "./recorded-draft-store";
import type { AttachmentSubmissionSession } from "./console-store";
import type { WebQuote } from "./types";
import type { WebUploadAttachmentAdapter } from "./attachment-adapter";

// One preparation budget, not one full provider deadline per recording.
export const AUDIO_PREPARATION_TIMEOUT_MS = 150_000;
export const AUDIO_CONFIRMATION_TIMEOUT_MS = 30_000;
function abortable<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason ?? new DOMException("Audio preparation cancelled.", "AbortError"));
    signal.addEventListener("abort", abort, { once: true });
    void pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    if (signal.aborted) abort();
  });
}
export class RecordedSubmissionAttempt {
  controller = new AbortController();
  attachments: readonly CompleteAttachment[];
  private needsRestaging = false;
  private sending?: Promise<void>;
  private submission?: Promise<void>;
  submissionPending = false;
  reposted = false;
  readonly quote?: WebQuote;
  readonly text: string;
  dispatched = false;
  threadId: string | null;
  private composed?: string;
  private session: AttachmentSubmissionSession;
  get owner(): AttachmentSubmissionSession { return this.session; }
  /** Only the explicit retry path, after receipt lookup and a fresh preflight,
   * may replace the ephemeral target. Keep the attempt and its payload intact. */
  rebind(session: AttachmentSubmissionSession): void {
    const before = this.snapshot().owner;
    const after = session.snapshot();
    if (this.submissionPending || before.submissionId !== after.submissionId || before.threadId !== after.threadId
      || before.sourceId !== after.sourceId || before.browserMode !== after.browserMode
      || (before.computerUse === true) !== (after.computerUse === true) || before.settings !== after.settings) {
      throw new Error("Recording destination changed. Check the conversation before retrying.");
    }
    this.session = session;
  }
  private readonly adapter: WebUploadAttachmentAdapter;
  constructor(owner: AttachmentSubmissionSession, adapter: WebUploadAttachmentAdapter,
    input: { text: string; attachments: readonly CompleteAttachment[]; quote?: WebQuote; threadId: string | null }) {
    this.session = owner; this.adapter = adapter;
    this.text = input.text;
    this.attachments = input.attachments.map((value) => ({ ...value }));
    this.quote = input.quote && { ...input.quote };
    this.threadId = input.threadId;
  }
  cancelPreparation(): void { if (!this.dispatched) this.controller.abort(); }
  snapshot(possiblyDispatched = this.dispatched): RecordedDraft {
    const owner = this.owner.snapshot();
    const entries = this.adapter.snapshotFiles(this.attachments);
    // Recordings first. Never send oversized companions through IndexedDB or
    // increase the old 64 MiB per-draft / 80 MiB per-device budgets.
    let remaining = 64 * 1024 * 1024 - entries.reduce((sum, item) => sum + (item.recorded ? item.file!.size : 0), 0);
    const files = entries.map(({ file, ...metadata }) => {
      if (!file || (!metadata.recorded && (file.size > 20 * 1024 * 1024 || file.size > remaining))) return metadata;
      if (!metadata.recorded) remaining -= file.size;
      return { ...metadata, file };
    });
    return { owner: { ...owner, threadId: this.threadId }, text: this.text, quote: this.quote,
      attachments: this.attachments, files,
      composed: this.composed, dispatched: possiblyDispatched };
  }
  restore(draft: RecordedDraft): void { this.composed = draft.composed; this.dispatched = draft.dispatched; this.needsRestaging = !draft.dispatched; }
  waitForSubmission(): Promise<void> | undefined { return this.submission; }
  send(checkpoint?: (draft: RecordedDraft) => Promise<void>): Promise<void> {
    // A confirmation deadline does not cancel the HTTP request. Keep and join
    // that request rather than starting another POST while it is unsettled.
    if (this.submissionPending) return this.submission!;
    if (this.sending) return this.sending;
    const sending = this.performSend(checkpoint);
    this.sending = sending;
    const release = () => { if (this.sending === sending) this.sending = undefined; };
    void sending.then(release, release);
    return sending;
  }
  private async performSend(checkpoint?: (draft: RecordedDraft) => Promise<void>): Promise<void> {
    const reposting = this.dispatched;
    this.reposted = false;
    if (this.controller.signal.aborted) this.controller = new AbortController();
    if (!this.dispatched) { this.composed = undefined; this.adapter.clearTranscripts(this.attachments); }
    await checkpoint?.(this.snapshot());
    let timeout = setTimeout(() => this.controller.abort(new Error("Audio preparation timed out. Retry Send.")), AUDIO_PREPARATION_TIMEOUT_MS);
    try {
      if (this.needsRestaging && !this.dispatched) {
        // Staged IDs expire server-side; durable bytes do not. A restored,
        // definitely undispatched attempt may safely reserve fresh uploads.
        this.attachments = await abortable(this.adapter.restage(this.attachments, this.controller.signal), this.controller.signal);
        this.needsRestaging = false;
        await checkpoint?.(this.snapshot());
      }
      if (this.composed !== undefined) await abortable(this.owner.prepare(this.controller.signal), this.controller.signal);
      if (this.composed === undefined) {
        const withQuote = (text: string) => this.quote ? formatQuotedTurn(this.quote.text, text) : text;
        if (withQuote(this.text).length > 200_000) throw new Error("The message and quote exceed the message text limit.");
        this.threadId = await abortable(this.owner.prepare(this.controller.signal), this.controller.signal);
        this.controller.signal.throwIfAborted();
        // Bind durable recovery to an owned new conversation before provider work.
        await checkpoint?.(this.snapshot());
        if (!this.dispatched) this.owner.assertCanSendAttachments();
        const composed = await abortable(this.adapter.prepareRecordedText(this.text, this.attachments, this.threadId, this.controller.signal,
          () => { this.owner.assertCanSendAttachments(); return this.owner.isCurrent(); }), this.controller.signal);
        if (withQuote(composed).length > 200_000) throw new Error("The message, quote and audio transcripts exceed the message text limit.");
        this.composed = composed;
      }
      this.controller.signal.throwIfAborted();
      if (!this.owner.isCurrent()) throw new DOMException("The conversation changed.", "AbortError");
      // Save exact prepared content before any possible POST. A reload never
      // retranscribes an uncertain attempt or invents a new UUID.
      if (!this.dispatched) this.owner.assertCanSendAttachments();
      await checkpoint?.(this.snapshot(true));
      this.submission = this.owner.submit(this.composed, this.attachments.map(({ id }) => id), this.quote, () => {
        this.reposted = reposting; this.dispatched = true; clearTimeout(timeout);
        timeout = setTimeout(() => this.controller.abort(new Error("Send confirmation timed out. Retry checks the same message.")), AUDIO_CONFIRMATION_TIMEOUT_MS);
      });
      this.submissionPending = true;
      const settle = () => { this.submissionPending = false; };
      void this.submission.then(settle, settle);
      await abortable(this.submission, this.controller.signal);
    } finally { clearTimeout(timeout); }
  }
}
