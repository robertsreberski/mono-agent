import type {
  Attachment,
  AttachmentAdapter,
  CompleteAttachment,
  CreateAttachment,
  PendingAttachment,
} from "@assistant-ui/react";
import { noteRecordingDuration, recordingDuration } from "./recording-metadata";
import { VOICE_MAX_BYTES } from "./voice-recorder";
import { api, uploadContent } from "./api";
import type { UploadLimits, WebAttachment } from "./types";

type Wake = () => void;

// A waiter may leave immediately; neither the preceding reservation nor a
// non-cooperative transport is allowed to hold the cancelled draft alive.
function interruptible<T>(task: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return task;
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
    void task.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
    if (signal.aborted) stop();
  });
}

export class NotesCapacityError extends Error {}
export interface NotesBatch {
  readonly entries: readonly { readonly file: File; readonly id: string }[];
  verify(chips: readonly Attachment[]): void;
  transfer(): void;
  rollback(): void;
}


// A panel pick has its own progress and retry UI, and belongs to one composer
// lifetime. File identity (never its name) distinguishes it from manual uploads.
export class PickUploadError extends Error {}
const pickUploads = new WeakMap<File, AbortSignal>();
export function bindPickUpload(file: File, lifetime: AbortSignal): void {
  pickUploads.set(file, lifetime);
}

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".pdf": "application/pdf",
  ".json": "application/json",
  ".zip": "application/zip",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".xls": "application/vnd.ms-excel",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".csv": "text/csv",
  ".html": "text/html",
  ".htm": "text/html",
  ".ogg": "audio/ogg",
  ".oga": "audio/ogg",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".wav": "audio/wav",
  ".flac": "audio/flac",
  ".mp4": "video/mp4",
  ".mpeg": "video/mpeg",
  ".mpg": "video/mpeg",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
};

// Mirror of `canonicalizeAgentAttachmentMimeType` in
// `@mono-agent/contracts`: the webapp does not depend on that package,
// so this local table is the source of truth for the composer only. Keep it in
// sync with the contract — browsers report vendor aliases (Safari reports a
// Voice Memo `.m4a` as `audio/x-m4a`) for containers the allowlist already
// accepts under their canonical type.
const ATTACHMENT_MIME_ALIASES: Readonly<Record<string, string>> = {
  "audio/x-m4a": "audio/mp4",
  "audio/m4a": "audio/mp4",
  "audio/x-mp4": "audio/mp4",
  "audio/mp3": "audio/mpeg",
  "audio/x-mp3": "audio/mpeg",
  "audio/mpeg3": "audio/mpeg",
  "audio/x-mpeg-3": "audio/mpeg",
  "audio/x-wav": "audio/wav",
  "audio/wave": "audio/wav",
  "audio/vnd.wave": "audio/wav",
  "audio/x-pn-wav": "audio/wav",
  "audio/x-aac": "audio/aac",
  "audio/x-flac": "audio/flac",
  "audio/x-ogg": "audio/ogg",
  "audio/vorbis": "audio/ogg",
};

const canonicalizeAttachmentMimeType = (value: string): string => {
  const normalized = value.trim().toLowerCase();
  // Own-property check only: a browser-reported type such as `constructor`
  // would otherwise resolve against Object.prototype and return a function.
  return Object.hasOwn(ATTACHMENT_MIME_ALIASES, normalized)
    ? ATTACHMENT_MIME_ALIASES[normalized] ?? normalized
    : normalized;
};

export const inferAttachmentContentType = (file: Pick<File, "name" | "type">): string => {
  if (file.type.trim()) return canonicalizeAttachmentMimeType(file.type);
  const lowerName = file.name.toLowerCase();
  const extension = Object.keys(MIME_BY_EXTENSION).find((candidate) =>
    lowerName.endsWith(candidate),
  );
  return (extension && MIME_BY_EXTENSION[extension]) || "application/octet-stream";
};
const attachmentType = (contentType: string) =>
  contentType.startsWith("image/") ? ("image" as const) : ("document" as const);

export class WebUploadAttachmentAdapter implements AttachmentAdapter {
  accept = "";
  private limits: UploadLimits;
  private readonly uploads = new Map<string, WebAttachment>();
  private readonly activeSizes = new Map<string, number>();
  private readonly transfers = new Map<
    string,
    { readonly controller: AbortController; readonly done: Promise<WebAttachment> }
  >();
  private readonly removing = new Set<string>();
  private readonly sending = new Set<string>();
  private readonly recovering = new Set<string>();
  private readonly files = new Map<string, File>();
  private readonly recoveryFiles = new WeakMap<File, string>();
  private readonly recorded = new WeakSet<File>();
  private readonly recordingSignals = new WeakMap<File, AbortSignal>();
  private readonly stagedOnly = new Map<string, { name: string; size: number }>();
  private readonly recordings = new Map<string, { readonly file: File; text?: string }>();

  registerRecording(file: File, signal?: AbortSignal): void {
    this.recorded.add(file);
    if (signal) this.recordingSignals.set(file, signal);
  }
  hasRecordings(attachments: readonly { id: string }[]): boolean { return attachments.some(({ id }) => this.recordings.has(id)); }
  hasIncompleteRecording(attachments: readonly { file?: File; status: { type: string } }[]): boolean {
    return attachments.some((item) => item.status.type === "incomplete" && item.file !== undefined && this.recorded.has(item.file));
  }
  recordingBudget(attachments: readonly { id: string; file?: File }[] = []): number {
    // Record interrupts private staging. Its abort can take a microtask to
    // release a pending PUT, but those reservations cannot enter the draft.
    if (this.publishing()) return 0;
    const retained = [...this.activeSizes].filter(([id]) => !this.provisional.has(id));
    // Failed chips still own browser bytes, even after their staged reservation
    // is released. Include them so repeated failed recordings remain bounded.
    const extra = attachments.filter(({ id }) => !this.activeSizes.has(id) && !this.sending.has(id) && !this.recovering.has(id));
    if (retained.length + extra.length >= this.limits.maxFilesPerTurn) return 0;
    const used = retained.reduce((sum, [, size]) => sum + size, 0)
      + extra.reduce((sum, item) => sum + (item.file?.size ?? 0), 0);
    const recordedBytes = retained.reduce((sum, [id, size]) => sum + (this.recordings.has(id) ? size : 0), 0);
    return Math.max(0, Math.min(VOICE_MAX_BYTES, this.limits.maxFileBytes, this.limits.maxTurnBytes - used, 64 * 1024 * 1024 - recordedBytes));
  }
  async prepareRecordedText(text: string, attachments: readonly { id: string; name?: string }[], threadId: string,
    signal: AbortSignal, isCurrent: () => boolean): Promise<string> {
    const sections: string[] = text ? [text] : [];
    let number = 0;
    for (const attachment of attachments) {
      const recording = this.recordings.get(attachment.id);
      if (!recording) continue; // Arbitrary audio uploads never enter transcription.
      signal.throwIfAborted();
      if (!isCurrent()) throw new DOMException("The conversation changed.", "AbortError");
      if (recording.text === undefined) {
        const result = await api.transcribe(threadId, recording.file, signal);
        signal.throwIfAborted();
        if (!isCurrent() || this.recordings.get(attachment.id) !== recording) throw new DOMException("The conversation changed.", "AbortError");
        if (!result.text?.trim() || result.text.length > 8000) throw new Error("The transcript is empty or exceeds the transcription text limit.");
        recording.text = result.text.trim();
      }
      sections.push(`Audio transcript ${++number} (${JSON.stringify(attachment.name ?? recording.file.name)}):\n${recording.text}`);
    }
    const composed = sections.join("\n\n");
    if (composed.length > 200_000) throw new Error("The message and audio transcripts exceed the 200,000-character message limit.");
    return composed;
  }
  snapshotFiles(attachments: readonly { id: string }[]) {
    return attachments.map(({ id }) => {
      const file = this.files.get(id);
      const staged = this.stagedOnly.get(id);
      if (staged) return { id, name: staged.name, size: staged.size, recorded: false, file: undefined };
      if (!file) throw new Error("The attachment is no longer available on this device.");
      const upload = this.uploads.get(id);
      return { id, file, name: upload?.name ?? file.name, size: file.size, recorded: this.recordings.has(id), duration: recordingDuration(file) };
    });
  }
  restoreFiles(files: readonly { id: string; file?: File; name: string; size?: number; recorded: boolean; duration?: number }[]): void {
    for (const entry of files) {
      if (!entry.file) {
        if (entry.recorded || entry.size === undefined) throw new Error("Missing recorded files.");
        this.stagedOnly.set(entry.id, { name: entry.name, size: entry.size });
        this.recovering.add(entry.id);
        continue;
      }
      this.files.set(entry.id, entry.file);

      if (entry.recorded) {
        this.recorded.add(entry.file);
        this.recordings.set(entry.id, { file: entry.file });
        noteRecordingDuration(entry.file, entry.duration ?? 0);
      }
      this.recovering.add(entry.id);
    }
  }
  async restage(attachments: readonly CompleteAttachment[], signal: AbortSignal): Promise<readonly CompleteAttachment[]> {
    const files = this.snapshotFiles(attachments);
    if (files.length > this.limits.maxFilesPerTurn || files.some(({ size }) => size > this.limits.maxFileBytes)
      || files.reduce((sum, { size }) => sum + size, 0) > this.limits.maxTurnBytes) throw new Error("The saved files exceed the current attachment limits.");
    const created: string[] = [];
    const next: CompleteAttachment[] = [];
    const mixed = files.some(entry => !entry.file);
    const replaced: { id: string }[] = [];
    try {
      for (const [index, entry] of files.entries()) {
        signal.throwIfAborted();
        // Avoid double-charging a near-full staged message. An immutable
        // retained ID is sufficient; never download a companion to recover it.
        if (mixed && await api.uploadAvailable(entry.id, entry.size, signal)) {
          next.push(attachments[index]!);
          continue;
        }
        if (!entry.file) throw new Error(`The staged file ${entry.name} expired. Remove this draft and reselect the file.`);
        replaced.push(entry);
        const reservation = await api.createUpload(entry.file);
        created.push(reservation.id);
        signal.throwIfAborted();
        const upload = await uploadContent(reservation, entry.file, () => undefined, signal);
        signal.throwIfAborted();
        this.uploads.set(upload.id, upload);
        this.files.set(upload.id, entry.file);
        if (entry.recorded) this.recordings.set(upload.id, { file: entry.file });
        this.sending.add(upload.id);
        const url = upload.contentUrl ?? `/api/v1/uploads/${encodeURIComponent(upload.id)}/content`;
        next.push({ ...attachments[index]!, id: upload.id, content: attachments[index]!.type === "image"
          ? [{ type: "image", image: url, filename: upload.name }]
          : [{ type: "file", data: url, mimeType: upload.contentType, filename: upload.name }] });
      }
      this.completeSend(replaced);
      void Promise.all(replaced.map(({ id }) => api.deleteUpload(id).catch(() => undefined)));
      return next;
    } catch (error) { await this.failSend(created.map(id => ({ id }))); throw error; }
  }
  clearTranscripts(attachments: readonly { id: string }[]): void {
    for (const { id } of attachments) {
      const recording = this.recordings.get(id);
      if (recording) delete recording.text;
    }
  }
  private reservationTail: Promise<void> = Promise.resolve();
  private generation = 0;

  constructor(limits: UploadLimits) {
    this.limits = limits;
    this.updateLimits(limits);
  }

  updateLimits(limits: UploadLimits): void {
    this.limits = limits;
    const allowed = new Set(limits.accept.map((mime) => mime.toLowerCase()));
    const extensions = Object.entries(MIME_BY_EXTENSION)
      .filter(([, mime]) => allowed.has(mime))
      .map(([extension]) => extension);
    this.accept = limits.anyFile ? "*" : [...limits.accept, ...extensions].join(",") || "*";
  }

  // No active upload or File is public until all composer chips are retained.
  // File identity is single-use, even if a late add follows cancellation.
  private readonly noteFiles = new WeakSet<File>();
  // assistant-ui also needs an adapter to *remove* a pending chip. During
  // capability loss, keep only that operation available for rollback.
  readonly rollbackOnly: AttachmentAdapter = {
    accept: "",
    add: async () => { throw new Error("Attachments unavailable"); },
    send: async () => { throw new Error("Attachments unavailable"); },
    remove: async item => {
      if (!item.file || !this.noteFiles.has(item.file)) throw new Error("Attachments unavailable");
      await this.remove(item);
    },
  };
  private readonly permits = new WeakMap<File, PendingAttachment>();
  private readonly provisional = new Map<string, File>();
  private readonly publicationListeners = new Set<Wake>();
  private attempt?: AbortController;
  watchNotes(owner: AbortController): void {
    this.attempt = owner;
    owner.signal.addEventListener("abort", () => { if (this.attempt === owner) this.attempt = undefined; }, { once: true });
  }
  interruptNotes(): void { this.attempt?.abort(); }
  private locked = false;
  publishing = () => this.locked;
  subscribePublication = (listener: Wake) => {
    this.publicationListeners.add(listener);
    return () => { this.publicationListeners.delete(listener); };
  };
  setPublishing(value: boolean): void {
    this.locked = value;
    for (const listener of this.publicationListeners) listener();
  }
  hasProvisional(items: readonly { id: string }[]): boolean {
    return items.some(item => this.provisional.has(item.id));
  }

  async stageNotes(files: readonly File[], signal: AbortSignal, chips: () => readonly Attachment[]): Promise<NotesBatch> {
    const generation = this.generation;
    const entries: { file: File; id: string; upload: WebAttachment }[] = [];
    let retired = false;
    const verify = (current: readonly Attachment[]) => {
      signal.throwIfAborted();
      if (retired || generation !== this.generation || entries.some(({ id, file }) => this.provisional.get(id) !== file)) {
        throw new Error("Draft changed");
      }
      const remaining = files.slice(entries.length);
      const extra = current.filter(item => !this.activeSizes.has(item.id));
      if (this.activeSizes.size + extra.length + remaining.length > this.limits.maxFilesPerTurn
        || files.some(file => !this.limits.accept.includes(file.type) || file.size > this.limits.maxFileBytes)
        || [...this.activeSizes.values(), ...extra.map(item => item.file?.size ?? 0), ...remaining.map(file => file.size)]
          .reduce((a, b) => a + b, 0) > this.limits.maxTurnBytes) throw new NotesCapacityError();
    };
    const rollback = () => {
      if (retired) return;
      retired = true;
      for (const { id, file } of entries) {
        this.permits.delete(file);
        if (this.provisional.get(id) !== file) continue;
        this.provisional.delete(id);
        this.activeSizes.delete(id);
        if (this.uploads.delete(id)) void api.deleteUpload(id).catch(() => undefined);
      }
    };
    try {
      for (const file of files) {
        verify(chips());
        const reservation = await this.reserveUpload(file, generation, signal, () => verify(chips()));
        const { id } = reservation;
        const entry = { file, id, upload: reservation };
        entries.push(entry);
        verify(chips());
        const result = await interruptible(uploadContent(reservation, file, () => undefined, signal), signal);
        verify(chips());
        if (result.id !== id || result.uploaded !== true || result.status !== "staged" || result.name !== file.name
          || result.contentType !== file.type || result.sizeBytes !== file.size) throw new Error("Upload mismatch");
        entry.upload = result;
        this.noteFiles.add(file);
        this.permits.set(file, { id, file, type: attachmentType(file.type), name: file.name, contentType: file.type,
          status: { type: "requires-action", reason: "composer-send" } });
      }
      const transfer = () => {
        verify(chips());
        if (entries.some(({ file }) => this.permits.has(file))) throw new Error("Files not published");
        retired = true;
        for (const { file, id, upload } of entries) {
          this.provisional.delete(id);
          this.files.set(id, file);
          this.uploads.set(id, upload);
        }
      };
      return { entries, verify, transfer, rollback };
    } catch (error) { rollback(); throw error; }
  }

  async *add({ file }: { file: File }): AsyncGenerator<PendingAttachment, void> {
    const recoveryId = this.recoveryFiles.get(file);
    if (recoveryId) {
      this.recoveryFiles.delete(file);
      const upload = this.uploads.get(recoveryId);
      if (upload?.uploaded) {
        this.activeSizes.set(recoveryId, file.size);
        yield {
          id: recoveryId,
          type: upload.kind,
          name: upload.name,
          contentType: upload.contentType,
          file,
          status: { type: "requires-action", reason: "composer-send" },
        };
        return;
      }
    }

    if (this.noteFiles.has(file)) {
      const permit = this.permits.get(file);
      this.permits.delete(file);
      if (permit && this.locked && this.provisional.get(permit.id) === file) yield permit;
      return;
    }
    const generation = this.generation;
    const contentType = inferAttachmentContentType(file);
    const normalizedFile = file.type === contentType ? file : new File([file], file.name, {
      type: contentType,
      lastModified: file.lastModified,
    });
    const pickSignal = pickUploads.get(file);
    const ownerSignal = pickSignal ?? this.recordingSignals.get(file);
    let reservation: WebAttachment;
    try { reservation = await this.reserveUpload(normalizedFile, generation, ownerSignal); }
    catch (error) {
      // A cancelled capture/retry must not emit a late error or resurrect a chip
      // through assistant-ui's adapter-error upsert after its owner has left.
      if (ownerSignal?.aborted) return;
      if (pickSignal) throw new PickUploadError("Pick upload failed.");
      throw error;
    }
    if (ownerSignal?.aborted) { await this.failSend([{ id: reservation.id }]); return; }
    this.files.set(reservation.id, normalizedFile);
    if (this.recorded.has(file)) {
      this.recorded.add(normalizedFile);
      noteRecordingDuration(normalizedFile, recordingDuration(file) ?? 0);
      if (ownerSignal) this.recordingSignals.set(normalizedFile, ownerSignal);
      this.recordings.set(reservation.id, { file: normalizedFile });
    }

    let progress = 0;
    let settled = false;
    let uploaded: WebAttachment | undefined;
    let failure: unknown;
    let wake: Wake | undefined;
    const signal = () => {
      wake?.();
      wake = undefined;
    };

    const controller = new AbortController();
    const abortOwnedUpload = () => controller.abort();
    ownerSignal?.addEventListener("abort", abortOwnedUpload, { once: true });
    if (ownerSignal?.aborted) controller.abort();
    const transfer = uploadContent(reservation, normalizedFile, (next) => {
      progress = next;
      signal();
    }, controller.signal);
    this.transfers.set(reservation.id, { controller, done: transfer });
    void transfer.then(
      (result) => {
        ownerSignal?.removeEventListener("abort", abortOwnedUpload);
        uploaded = result;
        settled = true;
        signal();
      },
      (error: unknown) => {
        ownerSignal?.removeEventListener("abort", abortOwnedUpload);
        failure = error;
        settled = true;
        signal();
      },
    );

    while (!settled) {
      // assistant-ui upserts the last yielded item as a retryable chip on
      // error, even after reset. A pick must only publish a successful PUT.
      if (!pickSignal) yield {
        id: reservation.id,
        type: reservation.kind,
        name: reservation.name,
        contentType: reservation.contentType,
        file: normalizedFile,
        status: { type: "running", reason: "uploading", progress },
      };
      // The transfer may settle while the generator is paused at `yield`.
      // Re-check before sleeping so a fast local upload cannot lose its wakeup.
      if (!settled) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    }

    if (ownerSignal?.aborted && !failure) {
      this.transfers.delete(reservation.id);
      await this.failSend([{ id: reservation.id }]);
      return;
    }
    if (failure) {
      this.transfers.delete(reservation.id);
      this.activeSizes.delete(reservation.id);
      this.uploads.delete(reservation.id);
      this.files.delete(reservation.id);
      this.recordings.delete(reservation.id);
      if (!this.removing.has(reservation.id)) {
        void api.deleteUpload(reservation.id).catch(() => undefined);
      }
      if (ownerSignal?.aborted) return;
      if (pickSignal) throw new PickUploadError("Pick upload failed.");
      throw failure;
    }

    this.transfers.delete(reservation.id);
    if (this.removing.has(reservation.id) || !this.uploads.has(reservation.id)) return;
    this.uploads.set(reservation.id, uploaded ?? reservation);
    yield {
      id: reservation.id,
      type: (uploaded ?? reservation).kind,
      name: (uploaded ?? reservation).name,
      contentType: (uploaded ?? reservation).contentType,
      file: normalizedFile,
      status: { type: "requires-action", reason: "composer-send" },
    };
  }

  async send(attachment: PendingAttachment): Promise<CompleteAttachment> {
    return this.completed(attachment);
  }

  parkCompleted(attachment: Attachment): CompleteAttachment[] {
    // A pick may already have retired its reservation during unmount.
    if (this.provisional.has(attachment.id) || !this.uploads.get(attachment.id)?.uploaded) return [];
    return [this.completed(attachment)];
  }

  private completed(attachment: Attachment): CompleteAttachment {
    const upload = this.uploads.get(attachment.id);
    if (this.provisional.has(attachment.id) || !upload?.uploaded) throw new Error(`${attachment.name} has not finished uploading.`);
    const contentUrl =
      upload.contentUrl ?? `/api/v1/uploads/${encodeURIComponent(upload.id)}/content`;
    return {
      id: attachment.id,
      type: attachment.type,
      name: attachment.name,
      contentType: attachment.contentType,
      status: { type: "complete" },
      content:
        attachment.type === "image"
          ? [{ type: "image", image: contentUrl, filename: attachment.name }]
          : [
              {
                type: "file",
                data: contentUrl,
                mimeType: attachment.contentType ?? "application/octet-stream",
                filename: attachment.name,
              },
            ],
    };
  }

  async remove(attachment: Attachment): Promise<void> {
    // A stale editable chip cannot revoke bytes owned by a frozen Send. Only
    // the pending message’s explicit Remove may release that recovery.
    if (this.sending.has(attachment.id) || this.recovering.has(attachment.id)) return;
    const provisional = this.provisional.delete(attachment.id);
    this.removing.add(attachment.id);
    this.sending.delete(attachment.id);
    this.recovering.delete(attachment.id);
    this.activeSizes.delete(attachment.id);
    const existed = this.uploads.delete(attachment.id);
    this.files.delete(attachment.id);
    this.recordings.delete(attachment.id);
    const transfer = this.transfers.get(attachment.id);
    transfer?.controller.abort();
    await transfer?.done.catch(() => undefined);
    this.transfers.delete(attachment.id);
    if (!existed) {
      this.removing.delete(attachment.id);
      return;
    }
    // Removal is a local composer action first. The server also expires staged
    // reservations, so a transient cleanup failure must not trap the chip.
    const deletion = api.deleteUpload(attachment.id).catch(() => undefined);
    // Do not keep a retired pick visible in a reused draft until a network
    // round trip completes. Its local reservation is already gone.
    if (!provisional && (!attachment.file || !pickUploads.has(attachment.file))) await deletion;
    this.removing.delete(attachment.id);
  }

  beginSend(attachments: readonly { id: string }[]): readonly string[] {
    if (this.hasProvisional(attachments)) throw new Error("Files not ready");
    const ids = attachments.map(({ id }) => {
      this.recovering.delete(id);
      this.sending.add(id);
      this.activeSizes.delete(id);
      return this.uploads.get(id)?.id ?? id;
    });
    return ids;
  }

  completeSend(attachments: readonly { id: string }[]): void {
    for (const { id } of attachments) {
      this.sending.delete(id);
      this.recovering.delete(id);
      this.activeSizes.delete(id);
      this.uploads.delete(id);
      this.files.delete(id);
      this.stagedOnly.delete(id);
      this.recordings.delete(id);
    }
  }

  retainForRecovery(attachments: readonly { id: string }[]): void {
    for (const { id } of attachments) if (!this.provisional.has(id)) this.recovering.add(id);
  }

  recoverSend(attachments: readonly { id: string }[]): void {
    for (const { id } of attachments) {
      this.sending.delete(id);
      this.recovering.add(id);
    }
  }

  releaseRecovery(attachments: readonly { id: string }[]): void {
    for (const { id } of attachments) this.recovering.delete(id);
  }

  prepareRecoveryAttachment(attachment: CompleteAttachment): File | CreateAttachment {
    const file = this.files.get(attachment.id);
    if (file) {
      this.recoveryFiles.set(file, attachment.id);
      return file;
    }
    return {
      id: attachment.id,
      type: attachment.type,
      name: attachment.name,
      contentType: attachment.contentType,
      content: attachment.content,
    };
  }

  async failSend(attachments: readonly { id: string }[]): Promise<void> {
    const ids = attachments.map(({ id }) => this.uploads.get(id)?.id ?? id);
    for (const { id } of attachments) {
      this.sending.delete(id);
      this.recovering.delete(id);
      this.activeSizes.delete(id);
      this.uploads.delete(id);
      this.files.delete(id);
      this.stagedOnly.delete(id);
      this.recordings.delete(id);
    }
    await Promise.all(ids.map((id) => api.deleteUpload(id).catch(() => undefined)));
  }

  disposeUnsent({ includeRecovering = false }: { readonly includeRecovering?: boolean } = {}): void {
    this.interruptNotes();
    this.generation += 1;
    this.provisional.clear();
    const ids = [...this.uploads.keys()].filter(
      (id) => !this.sending.has(id) && (includeRecovering || !this.recovering.has(id)),
    );
    for (const id of ids) {
      this.removing.add(id);
      this.activeSizes.delete(id);
      this.uploads.delete(id);
      this.files.delete(id);
      this.stagedOnly.delete(id);
      this.recordings.delete(id);
    }
    const transfers = ids.flatMap((id) => {
      const transfer = this.transfers.get(id);
      this.transfers.delete(id);
      return transfer ? [transfer] : [];
    });
    for (const transfer of transfers) transfer?.controller.abort();
    void Promise.all(transfers.map((transfer) => transfer?.done.catch(() => undefined))).then(
      async () => {
        await Promise.all(ids.map((id) => api.deleteUpload(id).catch(() => undefined)));
        for (const id of ids) this.removing.delete(id);
      },
    );
  }

  private async reserveUpload(file: File, generation: number, signal?: AbortSignal, batchCheck?: () => void): Promise<WebAttachment> {
    const previous = this.reservationTail;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    // Cancelling a waiter opens its gate, not the predecessor's.
    this.reservationTail = previous.then(() => gate);
    try {
      await interruptible(previous, signal);
      batchCheck?.();
      if (generation !== this.generation || signal?.aborted) {
        throw new DOMException("The attachment context changed.", "AbortError");
      }
      if (file.size > this.limits.maxFileBytes) {
        throw new Error(
          `${file.name} is larger than the ${formatBytes(this.limits.maxFileBytes)} per-file limit.`,
        );
      }
      if (this.activeSizes.size >= this.limits.maxFilesPerTurn) {
        throw new Error(`You can attach up to ${this.limits.maxFilesPerTurn} files per message.`);
      }
      const nextTotal =
        [...this.activeSizes.values()].reduce((sum, size) => sum + size, 0) + file.size;
      if (nextTotal > this.limits.maxTurnBytes) {
        throw new Error(
          `Attachments exceed the ${formatBytes(this.limits.maxTurnBytes)} per-message limit.`,
        );
      }
      const request = batchCheck ? api.createUpload(file, signal) : api.createUpload(file);
      let reservation: WebAttachment;
      try { reservation = await interruptible(request, batchCheck ? signal : undefined); }
      catch (error) {
        if (signal?.aborted) void request.then(late => {
          if (late.id && !this.uploads.has(late.id) && !this.files.has(late.id)) return api.deleteUpload(late.id);
        }).catch(() => undefined);
        throw error;
      }
      if (batchCheck && (!reservation.id || this.uploads.has(reservation.id) || this.files.has(reservation.id))) throw new Error("Invalid reservation");
      if (generation !== this.generation || signal?.aborted) {
        void api.deleteUpload(reservation.id).catch(() => undefined);
        throw new DOMException("The attachment context changed.", "AbortError");
      }
      this.uploads.set(reservation.id, reservation);
      this.activeSizes.set(reservation.id, file.size);
      if (batchCheck) this.provisional.set(reservation.id, file);
      return reservation;
    } finally {
      release();
    }
  }
}

export const formatBytes = (bytes: number): string => {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.ceil(bytes / 1024)} KB`;
  return `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MB`;
};
