import type { ThreadComposerRuntime } from "@assistant-ui/react";
import { flushSync } from "react-dom";
import {
  designBrief, notesEnvelope, pngSize, sameAttempt,
  type Attempt, type BriefItem, type DeliveryResult, type Outcome,
} from "../../src/browser-design-notes.js";
import { NotesCapacityError, type NotesBatch, type WebUploadAttachmentAdapter } from "./attachment-adapter";

interface Draft {
  readonly sourceId: string;
  readonly threadId: string;
  readonly adapter: WebUploadAttachmentAdapter;
  readonly composer: ThreadComposerRuntime;
  readonly signal: AbortSignal;
  readonly focus: () => void;
  readonly current: () => boolean;
}

// A document has at most one eligible, mounted composer. Changes invalidate
// even an away-and-back transition to an otherwise identical selection.
let draft: Draft | undefined;
export function bindNotesDraft(value: Omit<Draft, "signal">): () => void {
  const lifetime = new AbortController();
  const owner = draft = { ...value, signal: lifetime.signal };
  return () => {
    if (draft === owner) draft = undefined;
    lifetime.abort();
  };
}

interface Receipt {
  readonly identity: Attempt;
  outcome: Outcome;
  ids: readonly string[];
}
interface Active {
  readonly receipt: Receipt;
  readonly owner: Draft;
  readonly lifetime: AbortController;
  readonly timer: ReturnType<typeof setTimeout>;
  batch?: NotesBatch;
  committing?: boolean;
  removing?: Promise<void>;
  decoding?: boolean;
}

type Selection = Attempt["target"] & { token: string };
const sameChat = (a: Attempt["target"], b?: Attempt["target"]) => a.threadId === b?.threadId && a.sourceId === b.sourceId;

/** A peer owns only its current attempt and bounded metadata receipts.
 * Returning to a chat grants status lookup, never permission to re-commit. */
export class NotesReceiver {
  readonly peer = crypto.randomUUID();
  private context?: Selection;
  private active?: Active;
  private decoding = false;
  private highWater = 0;
  private readonly ledger = new Map<number, Receipt>();
  private readonly reply: (result: DeliveryResult) => void;
  constructor(reply: (result: DeliveryResult) => void) { this.reply = reply; }

  select(context?: Selection): void {
    this.context = context;
    if (this.active && !this.current(this.active)) this.active.lifetime.abort();
  }
  private current(a: Active): boolean {
    const { target, contextToken, expiresAt } = a.receipt.identity;
    return this.active === a && a.owner === draft && !a.owner.signal.aborted && !a.lifetime.signal.aborted && a.owner.current()
      && Date.now() < expiresAt && contextToken === this.context?.token && sameChat(target, this.context);
  }
  private report({ identity, outcome, ids }: Receipt): void {
    if (outcome === "attached") {
      const chips = draft?.composer.getState().attachments;
      if (!draft?.current() || !sameChat(identity.target, draft) || !ids.every(id => chips?.some(chip => chip.id === id && chip.status.type === "requires-action"))) outcome = "previous";
    }
    this.reply({ ...identity, type: "mono-agent/design-notes-result", outcome,
      count: outcome === "attached" || outcome === "previous" || outcome === "staged" ? ids.length : 0 });
  }
  private remember(receipt: Receipt): void {
    this.ledger.set(receipt.identity.attempt, receipt);
    if (this.ledger.size > 64) this.ledger.delete(this.ledger.keys().next().value!);
    this.report(receipt);
  }
  private finish(a: Active, outcome: Outcome): void {
    if (this.active !== a) return;
    this.active = undefined;
    clearTimeout(a.timer);
    if (outcome !== "attached") a.batch?.rollback();
    a.receipt.outcome = outcome;
    a.lifetime.abort();
    this.remember(a.receipt);
  }

  receive(value: unknown): void {
    if (!notesEnvelope(value) || value.peer !== this.peer) return;
    const { version, peer, contextToken, target, attempt, batchId, expiresAt, op } = value;
    const identity = { version, peer, contextToken, target, attempt, batchId, expiresAt };
    const a = this.active;
    const known = a?.receipt.identity.attempt === attempt ? a.receipt : this.ledger.get(attempt);
    if (known && !sameAttempt(identity, known.identity)) return;
    if (op === "cancel" && known && a?.receipt === known) { a.lifetime.abort(); return; }
    if (!sameChat(target, this.context) || (op === "status" ? value.currentToken : contextToken) !== this.context?.token) return;
    if (known) {
      if (op === "commit" && a?.receipt === known && known.outcome === "staged" && this.current(a)) {
        a.committing = true;
        known.outcome = "working";
        void this.publish(a);
      } else this.report(known);
      return;
    }
    const receipt: Receipt = { identity, ids: [], outcome: "unknown" };
    if (attempt <= this.highWater || op === "status" || op === "commit") return this.report(receipt);
    this.highWater = attempt;
    if (op === "cancel" || expiresAt <= Date.now()) return this.remember({ ...receipt, outcome: "cancelled" });
    if (op !== "stage" || expiresAt > Date.now() + 60_000) return this.remember({ ...receipt, outcome: "invalid" });
    if (a || this.decoding || !draft || !sameChat(target, draft) || !draft.current() || draft.adapter.publishing()) return this.remember({ ...receipt, outcome: "busy" });
    const lifetime = new AbortController();
    receipt.outcome = "working";
    const next: Active = { owner: draft, receipt, lifetime, timer: setTimeout(() => lifetime.abort(), expiresAt - Date.now()) };
    this.active = next;
    draft.adapter.watchNotes(lifetime);
    draft.signal.addEventListener("abort", () => lifetime.abort(), { signal: lifetime.signal, once: true });
    lifetime.signal.addEventListener("abort", () => {
      if (this.active !== next) return;
      if (next.committing) {
        // A yield may already be in assistant-ui's microtask queue. Keep
        // Send locked until publication settles and rollback is observed.
        next.batch?.rollback();
        next.removing = this.removeChips(next);
        next.receipt.outcome = "unknown";
        this.report(next.receipt);
      } else if (next.batch || next.decoding) this.finish(next, "cancelled");
    }, { once: true });
    void this.stage(next, value.notes);
  }

  private async stage(a: Active, notes: readonly BriefItem[]): Promise<void> {
    let failure: Outcome = "invalid";
    try {
      const brief = designBrief(a.receipt.identity.batchId, notes);
      if (!brief) return this.finish(a, "invalid");
      a.decoding = true;
      for (const { image } of brief.notes) {
        if (!image) continue;
        const size = await pngSize(image);
        if (!this.current(a)) return this.finish(a, "cancelled");
        // Browser decode itself isn't abortable. Refuse another batch
        // until even a cancelled decode has released its surface.
        this.decoding = true;
        let bitmap: ImageBitmap | undefined;
        try {
          bitmap = await createImageBitmap(image);
          if (bitmap.width !== size.width || bitmap.height !== size.height) return this.finish(a, "invalid");
        } finally { bitmap?.close(); this.decoding = false; }
        if (!this.current(a)) return this.finish(a, "cancelled");
      }
      if (!this.current(a)) return this.finish(a, "cancelled");
      a.decoding = false;
      failure = "failed";
      const files = brief.files.map(({ name, blob }) => new File([blob], name, { type: blob.type }));
      a.batch = await a.owner.adapter.stageNotes(files, a.lifetime.signal, () => a.owner.composer.getState().attachments);
      if (!this.current(a)) return this.finish(a, "cancelled");
      a.receipt.ids = a.batch.entries.map(item => item.id);
      a.receipt.outcome = "staged";
      this.report(a.receipt);
    } catch (error) {
      this.finish(a, !this.current(a) ? "cancelled" : error instanceof NotesCapacityError ? "capacity" : failure);
    }
  }

  private async removeChips(a: Active): Promise<void> {
    const { composer } = a.owner;
    for (const { file } of a.batch!.entries) {
      const index = composer.getState().attachments.findIndex(chip => chip.file === file);
      if (index >= 0) await composer.getAttachmentByIndex(index).remove().catch(() => undefined);
    }
  }

  private async publish(a: Active): Promise<void> {
    const { composer, adapter } = a.owner;
    const batch = a.batch!;
    const { entries } = batch;
    const ours = () => composer.getState().attachments.filter(item => entries.some(entry => item.file === entry.file || item.id === entry.id));
    const check = (count: number) => {
      if (!this.current(a) || !adapter.publishing() || composer.getState().canSend) throw new Error("Draft changed");
      batch.verify(composer.getState().attachments);
      const chips = ours();
      if (chips.length !== count || !chips.every((chip, i) => chip.id === entries[i]!.id && chip.file === entries[i]!.file
        && chip.status.type === "requires-action" && chip.status.reason === "composer-send")) throw new Error("Files not retained");
    };
    try {
      // Set assistant-ui's own isSendDisabled before the first yield. A
      // conversion rejection alone would already have cleared text/quote.
      flushSync(() => adapter.setPublishing(true));
      check(0);
      for (const [index, { file }] of entries.entries()) {
        await composer.addAttachment(file);
        check(index + 1);
      }
      // Last cancellable point. Transfer and terminal receipt are synchronous.
      batch.transfer();
      this.finish(a, "attached");
      if (a.owner === draft) a.owner.focus();
    } catch {
      if (this.active !== a) return;
      batch.rollback();
      // Cancellation sweeps immediately. Check again after any late yield.
      await a.removing;
      await this.removeChips(a);
      this.finish(a, ours().length ? "unknown" : a.lifetime.signal.aborted ? "cancelled" : "failed");
    } finally { adapter.setPublishing(false); }
  }
}
