import { NOTES_LIMITS, type DesignBrief } from "../../src/browser-design-notes.js";
import { drawOn, thumbnail, type Drawing } from "./notes-images.js";
import type { DesignNote, Stroke } from "./notes-tray.js";

export type EditFocus = "mark" | "comment" | "draw" | "review";
interface Actions {
  readonly arm: (include: boolean) => void;
  readonly cancel: () => void;
  readonly select: (number: number) => void;
  readonly comment: (number: number, value: string) => void;
  readonly save: (number: number, strokes: readonly Stroke[]) => void;
  readonly remove: (number: number) => void;
  readonly removeImage: (number: number) => void;
  readonly review: () => void;
  readonly back: (focus?: "draw" | "review") => void;
  readonly collapse: () => void;
  readonly discard: () => void;
  readonly resume: () => void;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text = "", style = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (style) node.className = style;
  return node;
}
function row(...children: HTMLElement[]): HTMLDivElement {
  const node = el("div", "", "notes-row");
  node.append(...children);
  return node;
}
function labelled<T extends HTMLElement>(node: T, label: string): T {
  node.setAttribute("aria-label", label);
  return node;
}
function alertText(text: string): HTMLElement {
  const node = el("p", text, "notes-error");
  node.setAttribute("role", "alert");
  return node;
}
const missingText = "No longer on page · captured earlier";

/** Each screen owns one abort scope. Aborting also retires detached
 * controls, thumbnail work, pointer capture and the drawing bitmap. */
export class NotesView {
  private lifetime = new AbortController();
  private escape: (() => void) | undefined;
  private clock: HTMLElement | undefined;
  private focusNext: HTMLElement | undefined;
  private expiresAt = 0;

  constructor(readonly entry: HTMLButtonElement, private readonly region: HTMLElement, private readonly actions: Actions) {
    region.addEventListener("keydown", event => {
      if (event.isComposing || event.key !== "Escape" || event.repeat || !this.escape) return;
      event.stopPropagation();
      event.preventDefault();
      this.escape();
    });
    window.addEventListener("focus", () => {
      if (this.focusNext && document.activeElement === document.body) this.focusNext.focus();
      this.focusNext = undefined;
    });
  }

  get signal(): AbortSignal { return this.lifetime.signal; }
  get visible(): boolean { return !this.region.hidden; }

  private button(title: string, handler: () => void, style = ""): HTMLButtonElement {
    const node = el("button", title, style);
    node.type = "button";
    node.addEventListener("click", () => handler(), { signal: this.signal });
    return node;
  }
  private focus(target: HTMLElement): void {
    if (document.hasFocus() && document.activeElement?.tagName !== "IFRAME") target.focus();
    else this.focusNext = target;
  }
  clear(): void {
    this.lifetime.abort();
    this.lifetime = new AbortController();
    this.escape = this.clock = this.focusNext = undefined;
    this.expiresAt = 0;
    this.entry.setAttribute("aria-expanded", "false");
    document.getElementById("notes-live")?.replaceChildren();
    for (const field of this.region.querySelectorAll("textarea")) field.value = "";
    for (const text of this.region.querySelectorAll("pre, .notes-comment")) text.textContent = "";
    this.region.replaceChildren();
    this.region.hidden = true;
  }
  private begin(title: string, escape?: () => void): void {
    const expiry = this.expiresAt;
    this.clear();
    this.region.hidden = false;
    this.region.scrollTop = 0;
    this.entry.setAttribute("aria-expanded", "true");
    this.escape = escape;
    const heading = el("h2", title);
    heading.tabIndex = -1;
    this.clock = el("span", "", "notes-clock");
    this.clock.setAttribute("role", "status");
    this.region.append(row(heading, this.clock));
    const live = document.getElementById("notes-live");
    if (live) live.textContent = title;
    this.timing(expiry);
  }
  timing(expiresAt: number): void {
    this.expiresAt = expiresAt;
    this.tick();
  }
  tick(): void {
    if (!this.clock || !this.expiresAt) return;
    const minutes = Math.ceil((this.expiresAt - Date.now()) / 60_000);
    const text = minutes > 1 ? `Expires in ${minutes} min` : "Expires in <1 min";
    if (this.clock.textContent !== text) this.clock.textContent = text;
    this.clock.classList.toggle("notes-error", minutes <= 1);
  }
  notice(text: string): void {
    this.begin("Design notes", () => this.clear());
    const dismiss = this.button("Dismiss", () => { this.clear(); (this.entry.hidden ? document.querySelector<HTMLElement>("#pick") : this.entry)?.focus(); });
    this.region.append(alertText(text), row(dismiss));
  }
  waiting(title: string, cancel?: () => void): void {
    this.begin(title, cancel);
    if (cancel) {
      const button = this.button("Cancel", cancel);
      this.region.append(row(button));
      this.focus(button);
    }
  }
  paused(canResume: boolean, message = ""): void {
    this.begin("Notes paused", this.actions.collapse);
    const resume = this.button("Resume", this.actions.resume, "notes-primary");
    resume.disabled = !canResume;
    const discard = this.button("Discard all", () => this.confirm());
    this.region.append(el("p", canResume ? "Resume on the original page and chat." : "Return to the original page and chat to resume."));
    if (message) this.region.append(alertText(message));
    this.region.append(row(discard, resume));
  }
  armed(): void {
    this.begin("Choose an element", this.actions.cancel);
    const cancel = this.button("Cancel", this.actions.cancel);
    this.region.append(el("p", "Click on the page or focus an element and press Enter. Esc cancels."), row(cancel));
    this.focus(cancel);
  }
  private confirm(number?: number): void {
    const all = number === undefined;
    this.begin(all ? "Discard all notes?" : `Delete note ${number}?`, this.actions.back);
    const keep = this.button(all ? "Keep notes" : "Keep note", this.actions.back);
    const remove = this.button(all ? "Discard" : "Delete", () => all ? this.actions.discard() : this.actions.remove(number), "notes-danger");
    this.region.append(el("p", "This cannot be undone."), row(keep, remove));
    this.focus(keep);
  }

  private preview(image: Blob, strokes: readonly Stroke[], number: number, small: boolean, ready?: () => void): HTMLElement {
    const container = el("div", "", small ? "notes-thumb" : "notes-preview");
    const canvas = labelled(el("canvas"), `Screenshot for note ${number}`);
    canvas.setAttribute("role", "img");
    container.setAttribute("aria-busy", "true");
    container.append(canvas);
    const signal = this.signal;
    void thumbnail(canvas, image, strokes, signal).then(() => { if (!signal.aborted) ready?.(); }, () => {
      if (!signal.aborted) container.replaceChildren(alertText("Preview unavailable. Remove this image."));
    }).finally(() => { if (!signal.aborted) container.setAttribute("aria-busy", "false"); });
    return container;
  }
  missing(number: number): void {
    const notice = this.region.querySelector<HTMLElement>(`[data-missing="${number}"]`);
    if (notice) notice.hidden = false;
  }
  edit(notes: readonly DesignNote[], selected: number, where: string, message: string, focus: EditFocus): void {
    this.begin(notes.length ? `Design notes · ${notes.length}` : "Design notes", this.actions.collapse);
    const active = notes.find(item => item.number === selected) ?? notes.at(-1);
    const destination = el("p", where, "notes-destination");
    destination.title = where;
    this.region.append(destination);
    if (message) this.region.append(alertText(message));
    let comment: HTMLTextAreaElement | undefined;
    let draw: HTMLButtonElement | undefined;
    if (active) {
      const numbers = labelled(el("div", "", "notes-numbers"), "Edit a note");
      numbers.setAttribute("role", "group");
      for (const { number } of notes) {
        const selector = labelled(this.button(String(number), () => this.actions.select(number)), `Edit note ${number}`);
        selector.setAttribute("aria-pressed", String(number === active.number));
        numbers.append(selector);
      }
      const { number, evidence, image } = active;
      const card = el("div", "", "notes-card");
      const description = el("strong", `#${number} · ${evidence.element.selector}`, "notes-descriptor");
      description.title = description.textContent;
      const remove = labelled(this.button("Delete", () => this.confirm(number), "notes-link"), `Delete note ${number}`);
      const missing = el("p", missingText);
      missing.hidden = !active.missing;
      missing.dataset.missing = String(number);
      missing.setAttribute("role", "status");
      comment = labelled(el("textarea"), `Comment for note ${number}`);
      comment.maxLength = NOTES_LIMITS.comment;
      comment.rows = 2;
      comment.placeholder = "What should change?";
      comment.autocomplete = "off";
      comment.spellcheck = false;
      comment.value = active.comment;
      comment.addEventListener("input", event => this.actions.comment(number, (event.currentTarget as HTMLTextAreaElement).value), { signal: this.signal });
      card.append(row(description, remove), missing, comment);
      if (image) {
        draw = this.button("Draw", () => this.drawing(active));
        card.append(row(this.preview(image, active.strokes, number, true), draw,
          this.button("Remove image", () => this.actions.removeImage(number), "notes-link")));
      } else card.append(el("p", evidence.screenshotError ?? "No screenshot."));
      this.region.append(numbers, card);
    } else this.region.append(el("p", "Mark elements and add comments. Notes stay here until you add them to a message."));
    const include = el("input");
    include.type = "checkbox";
    include.autocomplete = "off";
    const label = el("label");
    label.append(include, "Include screenshot for next mark");
    const mark = this.button("Mark element", () => this.actions.arm(include.checked), active ? "" : "notes-primary");
    const review = this.button("Review", this.actions.review, "notes-primary");
    if (notes.length < NOTES_LIMITS.count) this.region.append(label);
    else this.region.append(el("p", "8 notes · delete one to mark another."));
    const discard = this.button(active ? "Discard all" : "Close", active ? () => this.confirm() : this.actions.discard, "notes-link");
    const controls = row(discard);
    if (notes.length < NOTES_LIMITS.count) controls.append(mark);
    if (active) controls.append(review);
    this.region.append(controls);
    if (active && focus === "comment") {
      const live = document.getElementById("notes-live");
      if (live) live.textContent = `Editing note ${active.number}`;
    }
    this.focus((focus === "review" && review) || (focus === "draw" && draw) || (focus === "comment" && comment) || (mark.isConnected ? mark : review));
  }

  private drawing(item: DesignNote): void {
    if (!item.image) return;
    let drawing: Drawing | undefined;
    const back = () => this.actions.back("draw");
    this.begin(`Draw · Note ${item.number}`, () => { if (!drawing?.cancelStroke()) back(); });
    const canvas = labelled(el("canvas", "", "notes-draw"), "Draw on screenshot");
    canvas.tabIndex = 0;
    canvas.setAttribute("role", "application");
    canvas.setAttribute("aria-describedby", "notes-draw-help");
    const help = el("p", "Drag to draw. Arrows move · Shift moves faster · Space starts or ends a line. Drawing does not hide private details.");
    help.id = "notes-draw-help";
    const status = el("p");
    status.setAttribute("role", "status");
    const done = this.button("Done", () => { if (drawing) this.actions.save(item.number, drawing.strokes); }, "notes-primary");
    const undo = this.button("Undo", () => drawing?.undo());
    done.disabled = undo.disabled = true;
    this.region.append(canvas, help, status, row(this.button("Cancel", back), undo, done));
    const signal = this.signal;
    void drawOn(canvas, item.image, item.strokes, signal, (count, pending, message) => {
      done.disabled = pending;
      undo.disabled = !count && !pending;
      status.textContent = message ?? (pending ? "Drawing… Esc cancels the line." : `${count} of ${NOTES_LIMITS.strokes} strokes`);
    }).then(result => {
      if (signal.aborted) return;
      drawing = result;
      this.focus(canvas);
    }, () => { if (!signal.aborted) status.replaceChildren(alertText("Cannot open image. Cancel and remove it.")); });
  }

  uncertain(check: () => void, cancel: () => void): void {
    this.begin("Not confirmed", this.actions.collapse);
    const status = this.button("Check status", check, "notes-primary");
    this.region.append(el("p", "Check the message before adding anything again. Cancel cannot undo files already added."),
      row(this.button("Cancel", cancel), status), this.button("Discard all", () => this.confirm(), "notes-link"));
    this.focus(status);
  }
  review(brief: DesignBrief, where: string, consoleHost: string, addFiles?: () => void, error = ""): void {
    const edit = () => this.actions.back("review");
    this.begin("Review notes", edit);
    const back = this.button("Back to edit", edit);
    let remaining = brief.files.length - 1;
    const add = this.button(error && addFiles ? "Try again" : "Add to message", () => {
      if (!add.disabled && remaining === 0) addFiles?.();
    }, "notes-primary");
    add.disabled = !addFiles || remaining > 0;
    const ready = () => { if (--remaining === 0 && addFiles) add.disabled = false; };
    const summary = el("div", "", "notes-card");
    summary.append(el("strong", where), el("p", `${brief.files.length} ${brief.files.length === 1 ? "file" : "files"} · ${brief.files.reduce((sum, file) => sum + file.blob.size, 0).toLocaleString()} bytes`),
      el("p", `Add uploads attachments to ${consoleHost}. It does not send or share the tab. Unsent uploads can remain until cleanup.`));
    this.region.append(summary);
    if (error) this.region.append(alertText(error));
    this.region.append(row(back, add));
    for (const item of brief.notes) {
      const card = el("div", "", "notes-card");
      card.append(el("strong", `#${item.number} · ${item.element.selector}`, "notes-descriptor"),
        el("div", item.comment || "No comment", "notes-comment"));
      if (item.missing) card.append(el("p", missingText));
      if (item.redactions) card.append(el("p", `Redactions: ${item.redactions}`));
      if (item.image) {
        const file = brief.files.find(file => file.blob === item.image)!;
        card.append(this.preview(item.image, [], item.number, false, ready), el("p", `${file.name} · ${file.blob.size.toLocaleString()} bytes`));
      } else card.append(el("p", item.omission ?? "No screenshot."));
      this.region.append(card);
    }
    const details = el("details");
    const markdown = brief.files[0]!;
    details.append(el("summary", `View Markdown · ${markdown.blob.size.toLocaleString()} bytes`), el("p", markdown.name), el("pre", brief.markdown));
    this.region.append(details);
    this.focus(back);
  }
}
