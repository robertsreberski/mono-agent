import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import type { Response } from "express";
import type { StoredAttachment, WebStore } from "./store.js";

export interface UploadScope {
  readonly sourceId: string;
  readonly instance: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly userMessageId: string;
  readonly grant: string;
}

/** No queue: reserve the single stream slot synchronously at Send. Only a
 * successful final acknowledgement or teardown frees it. The receiver can
 * advance by one index but cannot name an upload, path or URL. */
export class UploadDispatch {
  readonly grant = randomBytes(32).toString("base64url");
  private next = -1;
  private previous: Promise<void> = Promise.resolve();
  private readonly lifetime = new AbortController();
  private readonly deadline = setTimeout(() => this.close(), 120_000).unref();
  completed = false;

  constructor(
    readonly scope: Omit<UploadScope, "grant">,
    private readonly files: readonly StoredAttachment[],
    private readonly store: WebStore,
    private readonly current: () => boolean,
    private readonly release: () => void,
    private readonly controller: AbortController,
  ) { controller.signal.addEventListener("abort", this.close, { once: true }); }

  close = (): void => {
    if (this.lifetime.signal.aborted) return;
    clearTimeout(this.deadline);
    this.controller.signal.removeEventListener("abort", this.close);
    this.lifetime.abort();
    void this.previous.finally(this.release).catch(() => undefined);
  };

  check(): void {
    this.lifetime.signal.throwIfAborted();
    if (!this.current()) throw new Error("Upload dispatch expired.");
  }

  async serve(body: Record<string, unknown>, res: Response): Promise<void> {
    if (Object.keys(body).length !== 7 || body.grant !== this.grant || body.index !== this.next
      || Object.entries(this.scope).some(([key, value]) => body[key] !== value)) throw new Error("Invalid upload scope.");
    this.check();
    const index = this.next++;
    if (index === -1) {
      res.json({ files: this.files.map(({ name, contentType, sizeBytes }) => ({ name, mimeType: contentType, sizeBytes })) });
      return;
    }
    if (index > this.files.length) throw new Error("Upload already transferred.");
    // The last network byte can reach the client before descriptor close.
    this.previous = this.previous.then(async () => {
      this.check();
      if (index === this.files.length) {
        this.completed = true;
        res.status(204).end();
        this.close();
        return;
      }
      const file = this.files[index]!;
      const stored = this.store.getStoredAttachment(file.id);
      if (!stored?.uploaded || stored.status !== "committed" || stored.origin !== "upload" || stored.threadId !== this.scope.threadId
        || stored.messageId !== this.scope.userMessageId || stored.storageName !== file.storageName || stored.sizeBytes !== file.sizeBytes) throw new Error("Upload unavailable.");
      const handle = await open(this.store.attachmentPath(file), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = await handle.stat();
        this.check();
        if (!info.isFile() || info.nlink !== 1 || info.size !== file.sizeBytes) throw new Error("Upload unavailable.");
        res.setHeader("Content-Type", "application/octet-stream");
        res.setHeader("Content-Length", info.size);
        res.setTimeout(30_000, () => res.destroy());
        if (!info.size) { res.end(); return; }
        await pipeline(handle.createReadStream({ autoClose: false, end: info.size - 1 }), res, { signal: this.lifetime.signal });
      } finally { await handle.close(); }
    });
    await this.previous;
  }
}
