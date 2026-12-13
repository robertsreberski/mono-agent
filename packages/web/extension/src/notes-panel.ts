import { deliveryResult, sameAttempt, type Attempt, type DesignBrief, type DesignNotesMessage } from "../../src/browser-design-notes.js";
import { reviewNotes } from "./notes-images.js";
import { NotesTray } from "./notes-tray.js";
import { NotesView, type EditFocus } from "./notes-view.js";
import { NOTES_LIMITS, type NotesResult, type PanelContext, type PanelNotesRequest, type PanelTarget } from "./shared.js";

type Scope = {
  context: PanelContext & { sourceId: string; threadId: string; notes: { peer: string; token: string } };
  windowId: number; tabId: number; epoch: number; activation: number; host: string;
};
function eligible(context: PanelContext | null, target: PanelTarget | null): Scope | undefined {
  const tab = target?.tab;
  if (!context?.notes || !context.sourceId || !context.threadId || context.shareable !== true || !target || !tab || !tab.host
    || tab.restricted || tab.activation === undefined || !Number.isSafeInteger(tab.activation)
    || !(tab.group.kind === "none" || (tab.group.kind === "conversation" && tab.group.thread === context.threadId))) return;
  return { context: { ...context, sourceId: context.sourceId, threadId: context.threadId, notes: context.notes },
    windowId: target.windowId, tabId: tab.tabId, epoch: tab.epoch, activation: tab.activation, host: tab.host };
}
function sameTarget(a: Scope, b: Scope | undefined): b is Scope {
  return !!b && a.windowId === b.windowId && a.tabId === b.tabId && a.epoch === b.epoch
    && a.context.consoleOrigin === b.context.consoleOrigin && a.context.consoleGeneration === b.context.consoleGeneration
    && a.context.notes.peer === b.context.notes.peer && a.context.sourceId === b.context.sourceId && a.context.threadId === b.context.threadId;
}
function sameOperation(a: Scope, b: Scope | undefined): b is Scope {
  return sameTarget(a, b) && a.activation === b.activation && a.context.notes.token === b.context.notes.token
    && a.context.notes.canUpload === b.context.notes.canUpload;
}

const ackWait = 10_000;
type Pending = { op: PanelNotesRequest["op"]; id: string; timer: ReturnType<typeof setTimeout> };
interface Session {
  scope: Scope;
  grant: string;
  tray?: NotesTray;
  phase: "opening" | "active" | "pausing" | "paused";
  selected: number;
  pending?: Pending;
  armId?: string;
  reviewing?: boolean;
  brief?: DesignBrief;
  delivery?: { authorized?: boolean; stageDeadline?: number; identity: Attempt; count: number; phase: "checking" | "staging" | "validating" | "committing" | "revoked"; timer?: ReturnType<typeof setTimeout> };
  clock?: ReturnType<typeof setInterval>;
}
const ended = "Notes cleared. The page or panel changed.";
const expired = "Notes expired after 10 minutes and were cleared.";
const unavailable = "Cannot mark this page. Refresh it and try again.";

/** One owner per panel document. Never forwards draft state to the worker,
 * the inspected page, or the embed. Only the worker can admit a mark. */
export class NotesPanel {
  private session: Session | undefined;
  private scope: Scope | undefined;
  private readonly view: NotesView;
  private collapsed = false;
  private attempt = 0;
  private success?: ReturnType<typeof setTimeout>;

  constructor(entry: HTMLButtonElement, region: HTMLElement, private readonly post: (message: PanelNotesRequest) => void,
    private readonly send?: (message: DesignNotesMessage) => void) {
    this.view = new NotesView(entry, region, {
      arm: include => this.arm(include), cancel: () => this.cancel(),
      select: number => {
        const s = this.live();
        if (s) { s.selected = number; this.edit("comment"); }
      },
      comment: (number, value) => this.live()?.tray?.edit(number, value),
      save: (number, strokes) => { this.live()?.tray?.draw(number, strokes); this.edit("draw"); },
      remove: number => this.remove(number),
      removeImage: number => { this.live()?.tray?.removeImage(number); this.edit("comment"); },
      review: () => this.validate(), back: focus => focus ? this.edit(focus) : this.restore(), collapse: () => this.collapse(),
      discard: () => { this.end(); entry.focus(); }, resume: () => this.resume(),
    });
    entry.addEventListener("click", () => {
      this.clearSuccess();
      if (this.view.visible) { this.collapse(); return; }
      this.collapsed = false;
      this.entry();
      if (this.session) this.restore();
      else if (this.scope?.context.notes.canUpload) this.start(this.scope);
    });
    entry.hidden = true;
  }

  private clearSuccess(): void {
    clearTimeout(this.success);
    const text = document.getElementById("notes-result");
    if (text) { text.hidden = true; text.textContent = ""; }
  }
  /** A ready/reload, port loss, replacement or origin change is terminal. */
  invalidate(): void {
    this.clearSuccess();
    this.scope = undefined;
    if (this.session) this.end(ended);
    this.entry();
  }

  update(context: PanelContext | null, target: PanelTarget | null): void {
    const previous = this.scope;
    this.scope = eligible(context, target);
    if (previous && !sameOperation(previous, this.scope)) this.clearSuccess();
    const s = this.session;
    if (s && s.tray && Date.now() >= s.tray.expiresAt) return this.end(expired);
    if (s && !sameOperation(s.scope, this.scope) && s.phase !== "paused" && s.phase !== "pausing") this.pause(s);
    else if (s?.phase === "paused" && !this.collapsed && sameTarget(s.scope, previous) !== sameTarget(s.scope, this.scope)) this.restore();
    this.entry();
  }

  private entry(): void {
    const entry = this.view.entry;
    entry.hidden = !this.scope?.context.notes.canUpload && !this.session;
    entry.setAttribute("aria-live", "polite");
    const s = this.session;
    const count = s?.tray?.retained().length;
    const showCount = this.collapsed && s && count && sameOperation(s.scope, this.scope);
    const warning = showCount && s.tray && s.tray.expiresAt - Date.now() <= 60_000;
    const label = warning ? "Notes expire in <1 min" : showCount ? `Design notes (${count})` : "Design notes";
    if (entry.textContent !== label) entry.textContent = label;
  }

  private live(): Session | undefined {
    const s = this.session;
    if (!s?.tray || s.phase !== "active" || this.collapsed || !sameOperation(s.scope, this.scope)) return;
    if (Date.now() >= s.tray.expiresAt) { this.end(expired); return; }
    return s;
  }

  private wait(s: Session, request: PanelNotesRequest): void {
    this.settled(s);
    const timer = setTimeout(() => {
      if (this.session === s && s.pending?.id === request.requestId) this.end(s.tray ? ended : unavailable);
    }, 15_000);
    s.pending = { op: request.op, id: request.requestId, timer };
    this.post(request);
  }
  private settled(s: Session): void {
    clearTimeout(s.pending?.timer);
    delete s.pending;
  }
  private close(session: string): void {
    this.post({ type: "panel.notes", session, requestId: crypto.randomUUID(), op: "close" });
  }
  private end(reason?: string): void {
    const s = this.session;
    this.session = undefined;
    this.collapsed = false;
    if (s) {
      if (s.delivery) {
        this.revoke(s);
        if (reason && s.delivery.authorized) reason += " Check the message: files may already have been added.";
      }
      this.settled(s);
      clearInterval(s.clock);
      delete s.brief;
      if (s.tray) { this.close(s.tray.session); s.tray.close(); }
    }
    this.view.clear();
    this.entry();
    if (reason) this.view.notice(reason);
  }

  private start(scope: Scope): void {
    const s: Session = { scope, phase: "opening", grant: "", selected: 0 };
    this.session = s;
    this.view.waiting("Checking page…");
    const { tabId, activation, epoch, context } = scope;
    this.wait(s, { type: "panel.notes", op: "start", requestId: crypto.randomUUID(), tabId, activation, epoch, context });
  }
  private collapse(): void {
    this.collapsed = true;
    this.view.clear();
    const s = this.session;
    if (s && s.phase !== "paused" && s.phase !== "pausing") this.pause(s);
    this.entry();
    this.view.entry.focus();
  }
  private pause(s: Session, fromWorker = false): void {
    if (s.tray && Date.now() >= s.tray.expiresAt) return this.end(expired);
    if (s.delivery?.phase === "checking") delete s.delivery;
    if (s.delivery?.phase !== "revoked") this.revoke(s);
    else clearTimeout(s.delivery.timer);
    s.tray?.pause();
    s.reviewing = false;
    delete s.brief;
    delete s.armId;
    const opening = s.phase === "opening";
    s.phase = "pausing";
    this.view.clear();
    if (!this.collapsed) this.view.waiting("Pausing notes…");
    // If admission raced concealment, immediately pause the returned grant.
    if (opening && !fromWorker) return;
    if (fromWorker) { this.settled(s); return; }
    if (s.tray) this.wait(s, { type: "panel.notes", op: "pause", requestId: crypto.randomUUID(), session: s.tray.session, grant: s.grant });
  }
  private resume(): void {
    const s = this.session;
    if (!s?.tray || s.phase !== "paused" || !sameTarget(s.scope, this.scope)) return;
    if (Date.now() >= s.tray.expiresAt) return this.end(expired);
    s.scope = this.scope;
    s.phase = "opening";
    this.view.waiting("Checking page…");
    this.wait(s, { type: "panel.notes", op: "resume", requestId: crypto.randomUUID(), session: s.tray.session,
      grant: s.grant, activation: s.scope.activation, context: s.scope.context, retained: s.tray.retained() });
  }
  private restore(message = ""): void {
    const s = this.session;
    if (!s || this.collapsed) return;
    if (s.phase === "paused") {
      this.view.paused(sameTarget(s.scope, this.scope), message);
      this.view.timing(s.tray!.expiresAt);
    } else if (s.phase === "active" && s.delivery) this.uncertain(s);
    else if (s.phase === "active") this.edit("comment", message);
    else this.view.waiting("Checking page…");
  }
  private destination(s: Session): string {
    return `${s.scope.host} → ${this.scope?.context.title?.trim() || s.scope.context.title?.trim() || "Current chat"}`;
  }
  private edit(focus: EditFocus, message = ""): void {
    const s = this.live();
    if (!s?.tray) return;
    s.reviewing = false;
    delete s.brief;
    if (s.pending?.op === "validate") this.settled(s);
    const notes = s.tray.notes;
    this.view.edit(notes, s.selected, this.destination(s), message, focus);
    this.view.timing(s.tray.expiresAt);
  }
  private arm(screenshot: boolean): void {
    const s = this.live();
    const requestId = crypto.randomUUID();
    if (!s?.tray || s.pending || !s.tray.beginMark(requestId, screenshot)) return;
    s.armId = requestId;
    this.view.waiting("Preparing mark…", () => this.cancel());
    this.wait(s, { type: "panel.notes", op: "arm", requestId, session: s.tray.session, grant: s.grant, screenshot });
  }
  private cancel(): void {
    const s = this.live();
    if (!s?.tray || !s.armId) return;
    s.tray.cancel();
    this.view.waiting("Cancelling…");
    this.wait(s, { type: "panel.notes", op: "cancel", session: s.tray.session, grant: s.grant,
      requestId: crypto.randomUUID(), armRequestId: s.armId });
  }
  private remove(number: number): void {
    const s = this.live();
    if (!s?.tray) return;
    const next = s.tray.notes.find(item => item.number > number);
    s.tray.remove(number);
    if (s.selected === number) s.selected = next?.number ?? s.tray.notes.at(-1)?.number ?? 0;
    this.view.waiting("Removing mark…");
    this.wait(s, { type: "panel.notes", op: "remove", requestId: crypto.randomUUID(), session: s.tray.session, grant: s.grant, number });
  }
  private validate(): void {
    const s = this.live();
    if (!s?.tray || s.pending || !s.tray.notes.length) return;
    this.view.waiting(s.delivery ? "Adding files…" : "Checking page…", s.delivery ? () => this.stopDelivery(s) : () => this.restore());
    this.wait(s, { type: "panel.notes", op: "validate", requestId: crypto.randomUUID(), session: s.tray.session, grant: s.grant });
  }
  private async review(s: Session): Promise<void> {
    if (!s.tray || this.live() !== s) return;
    s.reviewing = true;
    this.view.waiting("Preparing review…", () => this.restore());
    const signal = this.view.signal;
    try {
      const brief = await reviewNotes(s.tray.notes, signal);
      if (signal.aborted || this.live() !== s) return;
      // Flattening can take longer than a route switch. Re-check the same
      // page before displaying the prepared artifact, not just beforehand.
      s.brief = brief;
      this.validate();
    } catch {
      if (!signal.aborted && this.live() === s) this.restore("Could not prepare the files. Remove a large image or note and retry.");
    }
  }

  private showReview(s: Session, error = ""): void {
    const brief = s.brief!;
    const host = new URL(s.scope.context.consoleOrigin).host;
    if (!s.scope.context.notes.canUpload) {
      return this.view.review(brief, this.destination(s), host, undefined,
        "Attachments are unavailable in this chat. Add will be available if upload access returns.");
    }
    this.view.review(brief, this.destination(s), host, this.send && (() => {
      if (this.live() !== s || !s.tray || s.pending || s.delivery || s.brief !== brief) return;
      const { sourceId, threadId, notes } = s.scope.context;
      const identity: Attempt = { version: 1, peer: notes.peer, contextToken: notes.token, target: { sourceId, threadId },
        expiresAt: Math.min(s.tray.expiresAt, Date.now() + 60_000), batchId: brief.batchId, attempt: ++this.attempt };
      s.delivery = { identity, count: brief.files.length, phase: "checking" };
      this.validate();
    }), error);
  }
  private revoke(s: Session): void {
    const d = s.delivery;
    if (!d) return;
    clearTimeout(d.timer);
    d.phase = "revoked";
    this.send?.({ ...d.identity, type: "mono-agent/design-notes", op: "cancel" });
  }
  private stopDelivery(s: Session): void {
    if (this.live() !== s || !s.delivery) return;
    if (s.pending?.op === "validate") this.settled(s);
    if (s.delivery.phase === "checking") {
      delete s.delivery;
      if (s.brief) this.showReview(s);
      else this.edit("review");
      return;
    }
    this.revoke(s);
    this.awaitResult(s, "Cancelling…");
  }
  private uncertain(s: Session): void {
    if (this.live() !== s || !s.delivery) return;
    // Only the panel can authorize publication. Without a commit, retire
    // this identity and every late reply, not the user's draft. A private
    // upload may still exist even if no receipt reached us.
    if (!s.delivery.authorized) {
      if (s.delivery.phase !== "revoked") this.revoke(s);
      delete s.delivery;
      return this.edit("review", "Not added to the message. Uploads may remain until cleanup. Review again to add.");
    }
    this.view.uncertain(() => this.status(s), () => this.stopDelivery(s));
  }
  private status(s: Session): void {
    if (this.live() !== s || !s.delivery) return;
    this.awaitResult(s, "Checking status…");
    this.send?.({ ...s.delivery.identity, type: "mono-agent/design-notes", op: "status", currentToken: s.scope.context.notes.token });
  }
  private awaitResult(s: Session, title: string): void {
    const d = s.delivery!;
    clearTimeout(d.timer);
    this.view.waiting(title, d.phase === "revoked" ? undefined : () => this.stopDelivery(s));
    d.timer = setTimeout(() => { if (s.delivery === d) this.uncertain(s); }, ackWait);
  }
  private authorized(s: Session): void {
    const d = s.delivery!;
    if (!s.brief || d.identity.contextToken !== s.scope.context.notes.token || Date.now() >= d.identity.expiresAt) return this.stopDelivery(s);
    const base = { ...d.identity, type: "mono-agent/design-notes" } as const;
    if (d.phase === "checking") {
      d.phase = "staging";
      d.stageDeadline = Date.now() + ackWait;
      this.awaitResult(s, "Uploading files…");
      this.send?.({ ...base, op: "stage", notes: s.brief.notes });
    } else if (d.phase === "validating") {
      d.phase = "committing";
      d.authorized = true;
      this.awaitResult(s, "Adding to message…");
      this.send?.({ ...base, op: "commit" });
    }
  }
  result(value: unknown): void {
    const s = this.live();
    const d = s?.delivery;
    if (!s || !d || !deliveryResult(value) || !sameAttempt(value, d.identity) || (value.count && value.count !== d.count)) return;
    if (value.outcome === "working" || (!d.authorized && (value.outcome === "attached" || value.outcome === "previous"))) return;
    if (value.outcome === "staged") {
      if (d.phase === "staging") {
        if (!d.stageDeadline || Date.now() >= d.stageDeadline) return this.uncertain(s);
        clearTimeout(d.timer);
        d.phase = "validating";
        this.validate();
      }
      return;
    }
    clearTimeout(d.timer);
    if (value.outcome === "unknown") return this.uncertain(s);
    delete s.delivery;
    if (s.pending?.op === "validate") this.settled(s);
    if (value.outcome === "attached" || value.outcome === "previous") {
      this.end();
      const text = document.getElementById("notes-result");
      if (text) {
        text.hidden = false;
        text.textContent = value.outcome === "previous" ? "Previously added · Check the message" : `Added to message · ${value.count} ${value.count === 1 ? "file" : "files"}`;
        this.success = setTimeout(() => this.clearSuccess(), 6_000);
      }
      return;
    }
    const reason = { invalid: "Cannot verify the files. Edit the notes and review again.", cancelled: "Not added. Check the notes and try again.",
      capacity: "Not enough room. Remove files from the message or edit your notes.", busy: "Message box unavailable. Finish any pending actions first.",
      failed: "Could not add the files. Check your connection and try again." }[value.outcome];
    if (s.brief && value.outcome !== "invalid") this.showReview(s, reason);
    else this.edit("review", reason);
  }

  receive(result: NotesResult): void {
    const s = this.session;
    const pending = s?.pending;
    const matching = pending?.id === result.requestId;
    if (result.state === "open" && (!s || !matching || (pending?.op !== "start" && pending?.op !== "resume"))) {
      if (s?.tray?.session !== result.session) this.close(result.session);
      return;
    }
    if (!s || (s.tray ? s.tray.session !== result.session : !matching)) return;
    if (s.tray && Date.now() >= s.tray.expiresAt) return this.end(expired);
    if (result.state === "closed") return this.end(result.reason === "expired" ? expired : s.tray ? ended : unavailable);
    if (result.state === "open") {
      this.settled(s);
      if (!result.session || !result.grant || !Number.isSafeInteger(result.expiresAt) || result.expiresAt <= Date.now()
        || result.expiresAt > Date.now() + NOTES_LIMITS.lifetime || (s.tray && s.tray.expiresAt !== result.expiresAt)) {
        this.close(result.session);
        return this.end(expired);
      }
      s.grant = result.grant;
      if (!s.tray) {
        s.tray = new NotesTray(result.session, result.expiresAt, () => this.end(expired), () => {
          this.view.tick();
          this.entry();
        });
        s.clock = setInterval(() => this.view.tick(), 15_000);
      } else s.tray.resume(result);
      if (s.phase === "pausing" || this.collapsed || !sameOperation(s.scope, this.scope)) return this.pause(s);
      s.phase = "active";
      if (s.delivery) { this.status(s); this.view.timing(s.tray.expiresAt); return; }
      this.edit(s.selected ? "comment" : "mark");
      return;
    }
    if (result.state === "pausing") return this.pause(s, true);
    if (result.state === "paused") {
      this.settled(s);
      s.phase = "paused";
      s.tray?.pause();
      this.restore();
      this.entry();
      return;
    }
    // If admission was refused while the panel was already cancelling,
    // there is no action to reset. Its stale cancel reply must not erase
    // earlier notes (worker port responses are ordered).
    if (result.state === "failed" && pending?.op === "cancel" && result.requestId === s.armId) {
      this.settled(s);
      delete s.armId;
      return this.edit("mark");
    }
    if (result.state === "failed" && matching) {
      this.settled(s);
      if (!s.tray) return this.end(unavailable);
      if (pending?.op === "resume") {
        s.phase = "paused";
        return this.restore("Cannot resume yet. Check the page and chat.");
      }
      if (s.delivery) return this.stopDelivery(s);
      if (pending?.op !== "arm" && pending?.op !== "validate") return this.end(ended);
      s.tray.cancel();
      delete s.armId;
      return this.edit("mark", result.reason === "agent" ? "The agent is using this tab. Try marking again when it stops." : "Cannot mark right now. Check the page and try again.");
    }
    if (this.live() !== s || !s.tray) return;
    if (result.state === "missing") {
      if (!s.tray.notes.some(item => item.number === result.number && !item.missing)) return;
      s.tray.missing(result.number);
      if (s.delivery) { delete s.brief; return this.stopDelivery(s); }
      if (s.reviewing) this.restore("An element disappeared. Check the notes and review again.");
      else this.view.missing(result.number);
    } else if (result.state === "validated" && matching && pending?.op === "validate") {
      this.settled(s);
      if (s.delivery) this.authorized(s);
      else if (s.brief) this.showReview(s);
      else void this.review(s);
    } else if (result.state === "removed" && matching && pending?.op === "remove") {
      this.settled(s);
      this.edit("comment");
    } else if (result.requestId === s.armId) {
      if (result.state === "armed" && pending?.op === "arm") {
        this.settled(s);
        this.view.armed();
      } else if (result.state === "cancelled" || result.state === "marked") {
        this.settled(s);
        delete s.armId;
        if (result.state === "marked") {
          const { target } = result.pick;
          const { context } = s.scope;
          if (target.consoleGeneration !== context.consoleGeneration || target.sourceId !== context.sourceId || target.threadId !== context.threadId) return this.end(ended);
          if (!s.tray.accept(result)) return this.remove(result.number);
          s.selected = result.number;
          this.edit("comment");
        } else {
          s.tray.cancel();
          this.edit("mark");
        }
      }
    }
  }
}
