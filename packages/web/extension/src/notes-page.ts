import { safeNoteSource } from "../../src/browser-design-notes.js";
import { cropRect, inNotesEditor, pickMetadata, screenshotRefusal } from "./pick-dom.js";
import { EXTENSION_BUILD, NOTES_LIMITS, notesPortName, type NotesCommand, type PageNoteEvent, type PickRect } from "./shared.js";

type Navigation = EventTarget & { readonly currentEntry?: { readonly id?: string } };
type Arm = Extract<NotesCommand, { op: "arm" }>;
interface PendingMark {
  readonly arm: Arm;
  readonly target: Element;
  readonly rect: PickRect;
  readonly scrollX: number;
  readonly scrollY: number;
  readonly width: number;
  readonly height: number;
  readonly scale: number;
  readonly visualWidth: number | undefined;
  readonly visualHeight: number | undefined;
  visualChanged: boolean;
}

function visible(element: Element, box: DOMRect): boolean {
  return element.isConnected && element.ownerDocument === document && box.width > 0 && box.height > 0
    && box.right > 0 && box.bottom > 0 && box.left < innerWidth && box.top < innerHeight
    && element.checkVisibility({ opacityProperty: true, visibilityProperty: true });
}

/** A short-lived channel, never an addressable DOM id or a selector. The
 * original element is the only thing allowed to carry its mark on reflow. */
export class PageNotes {
  private channel: chrome.runtime.Port | undefined;
  private lifetime: AbortController | undefined;
  private route: (() => boolean) | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private frame = 0;
  private sequence = 0;
  private paused = false;
  private arm: Arm | undefined;
  private pending: PendingMark | undefined;
  private readonly pins = new Map<number, { target: Element; badge: HTMLElement }>();
  private readonly layer = document.createElement("div");
  private readonly hint = document.createElement("div");

  constructor(private readonly host: HTMLElement, shadow: ShadowRoot, private readonly mount: () => void,
    private readonly clearHighlight: () => void, private readonly overlayBusy: (crop: PickRect) => boolean) {
    this.hint.className = "hint";
    this.hint.textContent = "Mark an element · Click or focus and press Enter · Esc cancels";
    this.layer.hidden = this.hint.hidden = true;
    shadow.append(this.layer, this.hint);
  }

  /** The content script stopped (another build, or the extension was reloaded): drop the channel, pins and timers. */
  retire(): void {
    try { this.close(); } catch { /* the channel went with the extension */ }
  }

  private close(): void {
    this.lifetime?.abort();
    this.lifetime = undefined;
    this.route = undefined;
    clearTimeout(this.timer);
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.pins.clear();
    this.layer.replaceChildren();
    this.paused = true;
    this.reset();
    const old = this.channel;
    this.channel = undefined;
    old?.disconnect();
  }

  private reset(): void {
    this.arm = undefined;
    this.pending = undefined;
    this.hint.hidden = true;
    this.layer.hidden = this.paused;
    this.clearHighlight();
  }

  private post(event: PageNoteEvent): void {
    try { this.channel?.postMessage(event); } catch { this.close(); }
  }

  private live(): boolean {
    if (!this.channel) return false;
    if (this.route?.()) return true;
    this.close();
    return false;
  }

  private open(session: string, expiresAt: number): boolean {
    const navigation = (window as Window & { navigation?: Navigation }).navigation;
    const entry = navigation?.currentEntry?.id;
    if (!navigation || !entry || document.visibilityState !== "visible" || expiresAt <= Date.now()) return false;
    if (this.live()) return false;
    this.sequence = 0;
    // The name carries this content script's build: the worker accepts only its own.
    const channel = chrome.runtime.connect({ name: notesPortName(session, EXTENSION_BUILD) });
    this.channel = channel;
    this.paused = false;
    let until = Math.min(expiresAt, Date.now() + NOTES_LIMITS.lease);
    this.route = () => navigation.currentEntry?.id === entry && Date.now() < until;
    this.lifetime = new AbortController();
    const options = { capture: true, signal: this.lifetime.signal };
    const retire = () => { if (this.channel === channel) this.close(); };
    const schedule = () => {
      clearTimeout(this.timer);
      this.timer = setTimeout(retire, Math.max(0, until - Date.now()));
    };
    schedule();
    channel.onMessage.addListener((message: { until: number }) => {
      if (this.channel !== channel || !this.live() || !Number.isSafeInteger(message.until)) return;
      until = Math.min(expiresAt, Date.now() + NOTES_LIMITS.lease, message.until);
      schedule();
    });
    channel.onDisconnect.addListener(retire);
    navigation.addEventListener("currententrychange", retire, options);
    // Even if visual pan or zoom returns to identity between the probes,
    // an observed viewport change invalidates this capture.
    const invalidate = () => { if (this.pending) this.pending.visualChanged = true; };
    for (const name of ["resize", "scroll"]) window.visualViewport?.addEventListener(name, invalidate, options);
    for (const name of ["pagehide", "popstate", "hashchange"]) window.addEventListener(name, retire, options);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState !== "visible" && !this.paused) {
        this.paused = true;
        this.reset();
        this.post({ op: "hidden" });
      }
    }, options);
    return true;
  }

  async command(message: NotesCommand): Promise<unknown> {
    if (message.op === "open") return this.open(message.session, message.expiresAt);
    const channel = this.channel;
    if (!channel || channel.name !== notesPortName(message.session, EXTENSION_BUILD) || !this.live()) return;
    // A delayed arm or reset must not cross a newer pause/resume fence.
    if (!Number.isSafeInteger(message.sequence) || message.sequence <= this.sequence) return;
    this.sequence = message.sequence;
    // A pin may have painted just as its acknowledgement was overtaken
    // by a pause or cancellation. Only worker-confirmed marks survive.
    if ("numbers" in message) {
      for (const [number, pin] of this.pins) {
        const detached = !pin.target.isConnected || pin.target.ownerDocument !== document;
        if (message.numbers.includes(number) && (message.op !== "resume" || !detached)) continue;
        pin.badge.remove();
        this.pins.delete(number);
      }
    }
    if (message.op === "pause" || message.op === "cancel") {
      if (message.op === "pause") this.paused = true;
      this.reset();
      return true;
    }
    if (document.visibilityState !== "visible") return;
    if (message.op === "resume") {
      this.paused = false;
      this.reset();
      this.track();
      return { url: location.href, numbers: [...this.pins.keys()] };
    }
    if (this.paused) return;
    switch (message.op) {
      case "arm":
        if (this.arm || this.pending) return;
        this.arm = message;
        this.hint.hidden = false;
        this.mount();
        break;
      case "probe": {
        if (message.paint) await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
        if (this.channel !== channel || !this.live() || document.visibilityState !== "visible") return;
        const mark = this.pending;
        if (!mark?.arm.screenshot || mark.arm.action !== message.action) return;
        return this.checkCrop(mark) ?? "safe";
      }
      case "pin": {
        if (!this.pending || this.pending.arm.action !== message.action || this.pins.size >= NOTES_LIMITS.count) return;
        const badge = document.createElement("div");
        badge.className = "note-pin";
        badge.textContent = String(message.number);
        this.pins.set(message.number, { target: this.pending.target, badge });
        this.layer.append(badge);
        this.reset();
        this.mount();
        this.track();
        break;
      }
      case "remove":
        this.pins.get(message.number)?.badge.remove();
        this.pins.delete(message.number);
        break;
    }
    // The full address is compared only inside the extension. Never use it
    // as a substitute for the navigation entry, channel or documentId.
    return { url: location.href };
  }

  get armed(): boolean { return this.arm !== undefined && this.live(); }
  get capturing(): boolean { return this.pending !== undefined; }

  keyboard(event: KeyboardEvent, target: Element | undefined): boolean {
    if (!event.isTrusted || !this.armed || event.repeat || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return false;
    if (event.key === "Escape") {
      this.post({ op: "cancel", action: this.arm!.action });
      this.reset();
      return true;
    }
    if (event.key !== "Enter" || !(target instanceof HTMLElement) || target !== document.activeElement || target === document.body
      || target === document.documentElement || document.designMode === "on" || inNotesEditor(target)
      || chrome.dom.openOrClosedShadowRoot(target)?.activeElement
      || !visible(target, target.getBoundingClientRect())) return false;
    this.mark(target);
    return true;
  }

  mark(target: Element): void {
    if (!this.armed || document.visibilityState !== "visible") return;
    const arm = this.arm!;
    const { x, y, width, height } = target.getBoundingClientRect();
    const rect = { x, y, width, height };
    const mark = { arm, target, rect, width: innerWidth, height: innerHeight, scrollX, scrollY, scale: devicePixelRatio,
      visualWidth: window.visualViewport?.width, visualHeight: window.visualViewport?.height, visualChanged: false };
    this.arm = undefined;
    this.pending = mark;
    this.clearHighlight();
    this.layer.hidden = this.hint.hidden = true;
    try {
      // A refused field, selection or embedded document must not become an
      // alternate source of its private contents through HTML or labels.
      const refusal = this.checkCrop(mark);
      const metadata = refusal ? { selector: "[redacted]", html: "", text: "", redactions: 1 } : pickMetadata(target, window, true);
      // A page title or the id/classes of a nearby sibling outside the crop
      // can reflect an editor value. Neither belongs to the marked element.
      const source = metadata.details?.source;
      const details = metadata.details && { ...metadata.details, source: source && safeNoteSource(source.file) ? source : null, siblings: { before: [], after: [] } };
      this.post({ op: "mark", action: arm.action, page: { url: location.href, title: "" }, element: {
        ...metadata, ...(details ? { details } : {}), rect, crop: cropRect(rect), devicePixelRatio, viewport: { width: innerWidth, height: innerHeight }, screenshotRefusal: refusal,
      } });
    } catch {
      this.post({ op: "cancel", action: arm.action });
      this.reset();
    }
  }

  private checkCrop(mark: PendingMark): string | null {
    const box = mark.target.getBoundingClientRect();
    if (!visible(mark.target, box) || mark.scrollX !== scrollX || mark.scrollY !== scrollY || mark.scale !== devicePixelRatio
      || mark.width !== innerWidth || mark.height !== innerHeight || mark.rect.x !== box.x || mark.rect.y !== box.y
      || mark.rect.width !== box.width || mark.rect.height !== box.height) return "The element moved.";
    // A pinch or visual pan changes the capture origin/scale without a
    // layout resize. Normal desktop zoom changes DPR, not visual scale.
    const view = window.visualViewport;
    const root = document.compatMode === "BackCompat" ? document.body : document.documentElement;
    if (mark.visualChanged || !view || !root || view.scale !== 1 || view.offsetLeft !== 0 || view.offsetTop !== 0
      || view.pageLeft !== scrollX || view.pageTop !== scrollY || view.width !== mark.visualWidth || view.height !== mark.visualHeight
      || !(view.width > 0 && view.height > 0 && view.width <= innerWidth + 0.5 && view.height <= innerHeight + 0.5)
      || !(Math.abs(view.width - root.clientWidth) <= 0.5 && Math.abs(view.height - root.clientHeight) <= 0.5)) return "The visual viewport could not be mapped safely.";
    if (this.overlayBusy(cropRect(mark.rect))) return "An extension overlay is visible.";
    return screenshotRefusal(mark.target, cropRect(mark.rect), this.host, true);
  }

  private track(): void {
    // Place every new or resumed badge before it can paint. Waiting for
    // the throttled reflow loop briefly showed new pins at the origin.
    cancelAnimationFrame(this.frame);
    let last = -Infinity;
    const update = (now: number) => {
      this.frame = 0;
      if (!this.live() || this.paused || !this.pins.size) return;
      this.frame = requestAnimationFrame(update);
      if (now - last < 100) return;
      last = now;
      const occupied: Array<{ x: number; y: number }> = [];
      for (const [number, { target, badge }] of this.pins) {
        if (!target.isConnected || target.ownerDocument !== document) {
          this.pins.delete(number);
          badge.remove();
          this.post({ op: "missing", number });
          continue;
        }
        const box = target.getBoundingClientRect();
        badge.hidden = !visible(target, box);
        if (badge.hidden) continue;
        const x = Math.max(2, Math.min(innerWidth - 28, box.x - 29));
        let y = Math.max(2, Math.min(innerHeight - 28, box.y - 4));
        while (occupied.some(point => Math.abs(point.x - x) < 26 && Math.abs(point.y - y) < 26)) y += box.y > innerHeight / 2 ? -27 : 27;
        occupied.push({ x, y });
        badge.style.transform = `translate(${x}px, ${y}px)`;
      }
    };
    update(performance.now());
  }
}
