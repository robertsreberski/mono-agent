import type { DesignBrief } from "../../src/browser-design-notes.js";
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
  return sameTarget(a, b) && a.activation === b.activation && a.context.notes.token === b.context.notes.token;
}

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

  constructor(entry: HTMLButtonElement, region: HTMLElement, private readonly post: (message: PanelNotesRequest) => void) {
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
      if (this.view.visible) { this.collapse(); return; }
      this.collapsed = false;
      this.entry();
      if (this.session) this.restore();
      else if (this.scope) this.start(this.scope);
    });
    entry.hidden = true;
  }

  /** A ready/reload, port loss, replacement or origin change is terminal. */
  invalidate(): void {
    this.scope = undefined;
    if (this.session) this.end(ended);
    this.entry();
  }

  update(context: PanelContext | null, target: PanelTarget | null): void {
    const previous = this.scope;
    this.scope = eligible(context, target);
    const s = this.session;
    if (s && s.tray && Date.now() >= s.tray.expiresAt) return this.end(expired);
    if (s && !sameOperation(s.scope, this.scope) && s.phase !== "paused" && s.phase !== "pausing") this.pause(s);
    else if (s?.phase === "paused" && !this.collapsed && sameTarget(s.scope, previous) !== sameTarget(s.scope, this.scope)) this.restore();
    this.entry();
  }

  private entry(): void {
    const entry = this.view.entry;
    entry.hidden = !this.scope && !this.session;
    entry.removeAttribute("aria-label");
    const s = this.session;
    const count = s?.tray?.retained().length;
    const showCount = this.collapsed && s && count && sameOperation(s.scope, this.scope);
    entry.textContent = showCount ? `Design notes (${count})` : "Design notes";
    entry.title = showCount && s.tray && s.tray.expiresAt - Date.now() <= 60_000 ? "Notes expire in less than a minute" : "";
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
    } else if (s.phase === "active") this.edit("comment", message);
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
    this.view.waiting("Checking page…", () => this.restore());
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
          if (this.collapsed) this.view.entry.setAttribute("aria-label", "Design notes · expire in less than a minute");
        });
        s.clock = setInterval(() => this.view.tick(), 15_000);
      } else s.tray.resume(result);
      if (s.phase === "pausing" || this.collapsed || !sameOperation(s.scope, this.scope)) return this.pause(s);
      s.phase = "active";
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
      if (pending?.op !== "arm" && pending?.op !== "validate") return this.end(ended);
      s.tray.cancel();
      delete s.armId;
      return this.edit("mark", result.reason === "agent" ? "The agent is using this tab. Try marking again when it stops." : "Cannot mark right now. Check the page and try again.");
    }
    if (this.live() !== s || !s.tray) return;
    if (result.state === "missing") {
      if (!s.tray.notes.some(item => item.number === result.number && !item.missing)) return;
      s.tray.missing(result.number);
      if (s.reviewing) this.restore("An element disappeared. Check the notes and review again.");
      else this.view.missing(result.number);
    } else if (result.state === "validated" && matching && pending?.op === "validate") {
      this.settled(s);
      if (s.brief) this.view.review(s.brief, this.destination(s), new URL(s.scope.context.consoleOrigin).host);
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
