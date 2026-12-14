import { parsePickDetails, redactText, redactUrl } from "../../src/browser-pick.js";
import { captureElement, CaptureRefused } from "./capture.js";
import { cropRect } from "./pick-dom.js";
import {
  NOTES_LIMITS, notesPortName, type NotesOperation, type NotesReason, type NotesResult,
  type PageNoteEvent, type PanelContext, type PanelNotesRequest, type PanelPick, type PickedElement, type WorkerToContent,
} from "./shared.js";

type Start = Extract<PanelNotesRequest, { op: "start" }>;
type Request = Exclude<PanelNotesRequest, Start>;
type Mark = Extract<PageNoteEvent, { op: "mark" }>;
type Armed = { requestId: string; action: string; screenshot: boolean; admitted: boolean; capturing: boolean; early?: Mark };
interface Owner {
  /** The worker's build: the page's channel must name it, and every command carries it. */
  readonly build: string;
  readonly windowId: number;
  readonly context: () => PanelContext | null;
  readonly activation: () => number;
  /** Fresh tab/window, group, restriction, console origin and navigation checks. */
  readonly page: () => Promise<{ url: string; sharedHere: boolean } | undefined>;
  readonly send: (result: NotesResult) => void;
  readonly agentInput: () => boolean;
  readonly admitted: () => void;
  readonly release: (unconfirmedArm: boolean) => void;
}

const timeout = async <T>(task: () => Promise<T>): Promise<T | undefined> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([task(), new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 1_500); })]);
  } catch { return undefined; } finally { clearTimeout(timer); }
};

/** No draft text or image cache here. A reverse port authenticates the
 * document that answered the random challenge, and ties its overlay to
 * this worker's lifetime. Commands never follow a tab into a new document. */
export class NotesLease {
  readonly session = crypto.randomUUID();
  readonly tabId: number;
  private readonly expiresAt = Date.now() + NOTES_LIMITS.lifetime;
  private readonly timer = setTimeout(() => this.close("expired"), NOTES_LIMITS.lifetime);
  private channel: chrome.runtime.Port | undefined;
  private renewal: ReturnType<typeof setInterval> | undefined;
  private readonly anchors = new Set<number>();
  private nextNumber = 1;
  private pinning: number | undefined;
  private readonly missing = new Set<number>();
  private sequence = 0;
  private armed: Armed | undefined;
  private phase: "opening" | "active" | "cancelling" | "pausing" | "paused" | "closed" = "opening";
  private revision = 0;
  private activation: number;
  private token: string;
  /** Each explicit resume gets new authority, even when the chat token is unchanged. */
  private grant = "";
  private connected!: (ok: boolean) => void;
  private readonly handshake = new Promise<boolean>(resolve => { this.connected = resolve; });

  constructor(private readonly start: Start, private readonly owner: Owner) {
    this.tabId = start.tabId;
    this.activation = start.activation;
    this.token = start.context.notes!.token;
  }

  private envelope(requestId: string) {
    return { type: "worker.notes" as const, session: this.session, requestId };
  }

  private matches(context: PanelContext | null): boolean {
    const expected = this.start.context;
    return !!context && context.consoleOrigin === expected.consoleOrigin && context.consoleGeneration === expected.consoleGeneration
      && context.sourceId === expected.sourceId && context.threadId === expected.threadId && context.shareable === true
      && !!context.notes && context.notes.peer === expected.notes?.peer;
  }

  contextChanged(): void {
    const context = this.owner.context();
    const expected = this.start.context;
    if (!context || context.consoleGeneration !== expected.consoleGeneration || context.consoleOrigin !== expected.consoleOrigin
      || (context.notes && context.notes.peer !== expected.notes?.peer)) this.close("context");
    else if (!this.matches(context) || this.token !== context.notes?.token) this.pause();
  }

  private current(revision: number): boolean {
    if (Date.now() >= this.expiresAt) this.close("expired");
    if (revision !== this.revision || (this.phase !== "opening" && this.phase !== "active")) return false;
    const context = this.owner.context();
    return this.activation === this.owner.activation() && this.matches(context) && context?.notes?.token === this.token;
  }

  async open(requestId = this.start.requestId): Promise<void> {
    const revision = this.revision;
    if (!this.current(revision) || !await timeout(this.owner.page) || !this.current(revision)) {
      if (revision === this.revision) this.close("unavailable", requestId);
      return;
    }
    if (!this.channel) {
      const challenge: WorkerToContent = { type: "worker.notes", op: "open", session: this.session, expiresAt: this.expiresAt, build: this.owner.build };
      const reply = await timeout(() => chrome.tabs.sendMessage(this.tabId, challenge, { frameId: 0 }));
      if (reply !== true || !await timeout(() => this.handshake)) {
        if (revision === this.revision) this.close("unavailable", requestId);
        return;
      }
    }
    if (!this.current(revision)) return;
    if (!await this.verify(revision, { op: "resume", numbers: [...this.anchors] })) return;
    if (!this.current(revision)) return;
    this.phase = "active";
    this.grant = crypto.randomUUID();
    this.owner.send({ ...this.envelope(requestId), state: "open", expiresAt: this.expiresAt, grant: this.grant });
    this.flushMissing();
  }

  accept(port: chrome.runtime.Port): boolean {
    const sender = port.sender;
    if (this.channel || this.phase !== "opening" || port.name !== notesPortName(this.session, this.owner.build) || !this.current(this.revision)
      || sender?.frameId !== 0 || !sender.documentId || sender.documentLifecycle !== "active"
      || sender.tab?.id !== this.tabId || sender.tab.windowId !== this.owner.windowId) return false;
    this.channel = port;
    // The page can lose its worker without getting a timely disconnect.
    // Renew only this bounded channel, independently of any page timers.
    this.renewal = setInterval(() => {
      if (Date.now() >= this.expiresAt) return this.close("expired");
      try { port.postMessage({ until: Math.min(this.expiresAt, Date.now() + NOTES_LIMITS.lease) }); }
      catch { this.close("page"); }
    }, NOTES_LIMITS.lease / 3);
    port.onDisconnect.addListener(() => this.close("page"));
    port.onMessage.addListener((event: PageNoteEvent) => {
      if (event?.op === "hidden") return this.pause();
      if (event?.op === "missing" && (this.anchors.has(event.number) || this.pinning === event.number)) {
        this.missing.add(event.number);
        return this.flushMissing();
      }
      if (this.phase !== "active" || !this.current(this.revision)) return;
      const arm = this.armed;
      if (!arm || arm.capturing || !(event?.op === "mark" || event?.op === "cancel") || arm.action !== event.action) return;
      if (event.op === "cancel") return this.cancel();
      // A trusted click can arrive on the port before sendMessage answers.
      // Hold at most one; no capture before the matching arm is admitted.
      if (arm.admitted) this.consume(event, arm);
      else arm.early ??= event;
    });
    this.connected(true);
    return true;
  }

  // The reverse port and sendMessage replies can arrive in either order.
  // Hold a loss until the panel has the mark and the original chat is active.
  private flushMissing(): void {
    if (this.phase !== "active" || !this.current(this.revision)) return;
    for (const number of this.missing) {
      if (!this.anchors.has(number)) continue;
      this.missing.delete(number);
      this.owner.send({ ...this.envelope(this.start.requestId), state: "missing", number });
    }
  }

  private async command(fields: NotesOperation): Promise<unknown> {
    const documentId = this.channel?.sender?.documentId;
    if (!documentId) return undefined;
    const message: WorkerToContent = { ...fields, type: "worker.notes", session: this.session, sequence: ++this.sequence, build: this.owner.build };
    return await timeout(() => chrome.tabs.sendMessage(this.tabId, message, { documentId }));
  }

  private async verify(revision: number, fields: NotesOperation = { op: "check" }) {
    if (!this.current(revision)) return;
    const page = await timeout(this.owner.page);
    if (!this.current(revision)) return;
    const reply = page && await this.command(fields);
    if (!this.current(revision)) return;
    if (!page || !reply || typeof reply !== "object" || !("url" in reply) || reply.url !== page.url) {
      this.close("page");
      return;
    }
    if (fields.op === "resume") {
      if (!("numbers" in reply) || !Array.isArray(reply.numbers) || reply.numbers.some(number => !this.anchors.has(number))) {
        this.close("page");
        return;
      }
      for (const number of this.anchors) if (!reply.numbers.includes(number)) this.missing.add(number);
    }
    return page;
  }

  get ownsInput(): boolean { return !!this.armed; }

  close(reason: NotesReason, requestId = this.start.requestId): void {
    if (this.phase === "closed") return;
    const unconfirmedArm = this.ownsInput;
    this.phase = "closed";
    this.revision++;
    this.armed = undefined;
    clearTimeout(this.timer);
    clearInterval(this.renewal);
    this.connected(false);
    this.channel?.disconnect();
    this.channel = undefined;
    this.owner.release(unconfirmedArm);
    this.owner.send({ ...this.envelope(requestId), state: "closed", reason });
  }

  pause(): void {
    if (this.phase === "closed" || this.phase === "paused" || this.phase === "pausing") return;
    if (!this.channel || !this.grant) return this.close("stale");
    void this.stop("pause", this.start.requestId);
  }

  cancel(): void {
    if (this.phase === "active" && this.armed) void this.stop("cancel", this.armed.requestId);
  }

  private async stop(op: "pause" | "cancel", requestId: string): Promise<void> {
    // Invalidate pending captures immediately, but retain exclusive input
    // until the document acknowledges reset. Pause can supersede cancel.
    const revision = ++this.revision;
    this.phase = op === "pause" ? "pausing" : "cancelling";
    if (this.pinning !== undefined) this.missing.delete(this.pinning);
    this.pinning = undefined;
    const result = this.envelope(requestId);
    if (op === "pause") this.owner.send({ ...result, state: "pausing" });
    const reply = await this.command({ op, numbers: [...this.anchors] });
    if (revision !== this.revision) return;
    if (reply !== true) return this.close("page");
    this.armed = undefined;
    this.phase = op === "pause" ? "paused" : "active";
    this.owner.send({ ...result, state: op === "pause" ? "paused" : "cancelled" });
    this.flushMissing();
  }

  async request(message: Request): Promise<void> {
    const result = this.envelope(message.requestId);
    const fail = (reason: NotesReason) => this.owner.send({ ...result, state: "failed", reason });
    if (this.phase === "closed" || message.session !== this.session) return fail("stale");
    if (message.op === "close") return this.close("panel", message.requestId);
    if (message.op === "resume") {
      const context = this.owner.context();
      if (this.phase !== "paused" || message.grant !== this.grant || message.activation !== this.owner.activation()
        || !this.matches(context) || !context?.notes || !this.matches(message.context)
        || context.notes.token !== message.context?.notes?.token) return fail("context");
      // A completed pin can race panel-side concealment. Drop anchors
      // absent from the paused tray before restoring the overlay. Never
      // allow the panel to mint a number or retarget an existing pin.
      if (!Array.isArray(message.retained) || message.retained.length > NOTES_LIMITS.count
        || message.retained.some(number => !this.anchors.has(number))) return fail("stale");
      for (const number of this.anchors) {
        if (message.retained.includes(number)) continue;
        this.anchors.delete(number);
        this.missing.delete(number);
      }
      this.activation = message.activation;
      this.token = context.notes.token;
      this.phase = "opening";
      return await this.open(message.requestId);
    }
    const revision = this.revision;
    if (message.grant !== this.grant) return fail("stale");
    if (message.op === "pause" && this.phase === "cancelling") return this.pause();
    // Quick Pick and the explicit Cancel control may request the same
    // reset. Its original ACK remains authoritative for both.
    if (message.op === "cancel" && this.phase === "cancelling" && this.armed?.requestId === message.armRequestId) return;
    if (this.phase !== "active" || !this.current(revision)) return fail("stale");
    if (message.op === "pause") return this.pause();
    if (message.op === "cancel") {
      if (!this.armed || this.armed.requestId !== message.armRequestId) return fail("stale");
      return this.cancel();
    }
    if (this.armed) return fail("busy");
    if (message.op === "arm") {
      if (this.anchors.size >= NOTES_LIMITS.count) return fail("limit");
      // Reserve synchronously before any page check. Input.* uses the same
      // worker event loop and refuses this tab until completion or reset.
      if (this.owner.agentInput()) return fail("agent");
      const arm: Armed = { requestId: message.requestId, action: crypto.randomUUID(), screenshot: message.screenshot === true,
        admitted: false, capturing: false };
      this.armed = arm;
      if (await this.verify(revision, { op: "arm", action: arm.action, screenshot: arm.screenshot }) && this.armed === arm && this.current(revision)) {
        arm.admitted = true;
        this.owner.admitted();
        this.owner.send({ ...result, state: "armed" });
        if (arm.early) this.consume(arm.early, arm);
      }
    } else if (message.op === "remove") {
      if (!this.anchors.has(message.number)) return fail("stale");
      if (await this.verify(revision, { op: "remove", number: message.number }) && this.current(revision)) {
        this.anchors.delete(message.number);
        this.missing.delete(message.number);
        this.owner.send({ ...result, state: "removed", number: message.number });
      }
    } else if (message.op === "validate" && await this.verify(revision) && this.current(revision) && !this.armed) {
      this.owner.send({ ...result, state: "validated" });
    }
  }

  private consume(event: Mark, arm: Armed): void {
    arm.capturing = true;
    void this.mark(event, arm, this.revision).catch(() => { if (this.armed === arm) this.cancel(); });
  }

  private async mark(event: Mark, arm: Armed, revision: number): Promise<void> {
    const { element, page } = event;
    if (!bounded(element) || typeof page?.url !== "string" || typeof page.title !== "string") return this.cancel();
    const stillThere = async () => {
      const verified = await this.verify(revision);
      return verified !== undefined && verified.url === page.url && this.current(revision);
    };
    if (!await stillThere()) {
      if (this.current(revision)) this.close("page");
      return;
    }
    const probe = async (paint: boolean) => {
      if (!this.current(revision)) return undefined;
      const result = await this.command({ op: "probe", action: arm.action, paint });
      return typeof result === "string" && this.current(revision) ? result : undefined;
    };
    let screenshot: string | null = null;
    let screenshotError = arm.screenshot ? element.screenshotRefusal : "Screenshot not requested.";
    if (screenshotError === null) {
      const checked = await probe(true);
      if (checked === "safe" && await stillThere()) {
        try {
          screenshot = await captureElement(this.owner.windowId, element, stillThere, () => probe(false), true);
          if (!screenshot || await probe(false) !== "safe") {
            screenshot = null;
            screenshotError = "The crop could not be verified.";
          }
        } catch (error) {
          screenshotError = error instanceof CaptureRefused ? error.message : "Chrome could not take the screenshot.";
        }
      } else screenshotError = "The crop could not be verified.";
    }
    if (!this.current(revision)) return;
    const number = this.pinning = this.nextNumber++;
    const verified = await this.verify(revision, { op: "pin", action: arm.action, number });
    if (!verified || !this.current(revision)) return;
    if (verified.url !== page.url) return this.close("page");
    const details = parsePickDetails(element.details) ?? null;
    const url = redactUrl(page.url);
    const title = redactText(page.title);
    const { consoleGeneration, sourceId, threadId } = this.start.context;
    const pick: PanelPick = {
      id: arm.action, target: { consoleGeneration, sourceId: sourceId!, threadId, title: null },
      page: { url: url.url.slice(0, 2048), title: title.text.slice(0, 300), documentId: this.channel!.sender!.documentId! },
      element: { selector: element.selector, html: element.html, text: element.text, rect: element.rect, details },
      screenshot, screenshotError, sharedHere: verified.sharedHere,
      redactions: element.redactions + url.redacted + title.redacted + (details?.redactions ?? 0),
    };
    this.pinning = undefined;
    this.anchors.add(number);
    this.armed = undefined;
    this.owner.send({ ...this.envelope(arm.requestId), state: "marked", number, pick });
    this.flushMissing();
  }
}

function bounded(element: PickedElement): boolean {
  const { rect, viewport, devicePixelRatio: scale, crop } = element;
  if (!rect || !viewport || !crop || ![rect.x, rect.y, rect.width, rect.height, scale, viewport.width, viewport.height].every(Number.isFinite)
    || rect.width < 0 || rect.height < 0 || scale <= 0 || scale > 16 || viewport.width <= 0 || viewport.height <= 0) return false;
  const expected = cropRect(rect);
  return crop.x === expected.x && crop.y === expected.y && crop.width === expected.width && crop.height === expected.height
    && typeof element.selector === "string" && element.selector.length <= 1024 && typeof element.text === "string" && element.text.length <= 300
    && typeof element.html === "string" && element.html.length <= 2048 && Number.isSafeInteger(element.redactions) && element.redactions >= 0
    && (element.screenshotRefusal === null || (typeof element.screenshotRefusal === "string" && element.screenshotRefusal.length <= 300));
}
