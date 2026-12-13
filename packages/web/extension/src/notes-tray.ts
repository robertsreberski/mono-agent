import { NOTES_LIMITS, type NotesResult, type PanelPick } from "./shared.js";

export interface Point { readonly x: number; readonly y: number }
export type Stroke = readonly Point[];
export interface DesignNote {
  readonly strokes: readonly Stroke[];
  readonly number: number;
  readonly evidence: Omit<PanelPick, "screenshot">;
  readonly image: Blob | null;
  readonly missing: boolean;
  readonly comment: string;
}

/** Panel memory only. Do not retain runtime data URLs alongside PNGs. */
function decodeCrop(data: string, remaining: number): Blob | null {
  const prefix = "data:image/png;base64,";
  if (!data.startsWith(prefix) || data.length - prefix.length > 4 * Math.ceil(Math.min(remaining, NOTES_LIMITS.screenshot) / 3)) return null;
  try {
    const binary = atob(data.slice(prefix.length));
    if (!binary.length || binary.length > remaining || binary.length > NOTES_LIMITS.screenshot) return null;
    const bytes = Uint8Array.from(binary, char => char.charCodeAt(0));
    return new Blob([bytes], { type: "image/png" });
  } catch { return null; }
}

/** One per confirmed session. Paused notes cannot be read, edited or resumed by a late mark. */
export class NotesTray {
  private items: DesignNote[] = [];
  private phase: "open" | "paused" | "closed" = "open";
  private arm: { id: string; screenshot: boolean } | null = null;
  private highWater = 0;
  private readonly timer: ReturnType<typeof setTimeout>;
  private readonly warning: ReturnType<typeof setTimeout>;

  constructor(readonly session: string, readonly expiresAt: number, private readonly onExpire: () => void, warn?: () => void) {
    const delay = Math.min(NOTES_LIMITS.lifetime, expiresAt - Date.now());
    this.warning = setTimeout(() => {
      if (Date.now() >= this.expiresAt) this.expire();
      else if (this.phase !== "closed") warn?.();
    }, delay - 60_000);
    this.timer = setTimeout(() => this.expire(), delay);
  }

  get notes(): readonly DesignNote[] {
    return this.active() ? this.items : [];
  }

  /** Only numbers cross back to the worker, to shed late pins that never
   * reached this tray before pause. No access to hidden content. */
  retained(): number[] { return this.items.map(item => item.number); }

  private expire(): void {
    if (this.phase === "closed") return;
    this.close();
    this.onExpire();
  }
  private active(): boolean {
    if (Date.now() >= this.expiresAt) this.expire();
    return this.phase === "open";
  }

  beginMark(id: string, screenshot: boolean): boolean {
    if (!this.active() || this.arm || this.items.length >= NOTES_LIMITS.count) return false;
    this.arm = { id, screenshot };
    return true;
  }

  cancel(): void { this.arm = null; }
  pause(): void {
    this.cancel();
    if (this.active()) this.phase = "paused";
  }
  /** Caller matches the outstanding explicit Resume and revalidated target. */
  resume(result: Extract<NotesResult, { state: "open" }>): void {
    if (this.phase === "paused" && result.session === this.session && this.expiresAt === result.expiresAt && Date.now() < this.expiresAt) this.phase = "open";
  }
  close(): void {
    clearTimeout(this.timer);
    clearTimeout(this.warning);
    this.phase = "closed";
    this.cancel();
    this.items = [];
  }

  accept(result: Extract<NotesResult, { state: "marked" }>): boolean {
    if (!this.active() || result.session !== this.session || !this.arm || this.arm.id !== result.requestId
      || this.items.length >= NOTES_LIMITS.count || !Number.isSafeInteger(result.number) || result.number <= this.highWater) return false;
    const { screenshot, ...evidence } = result.pick;
    const remaining = NOTES_LIMITS.images - this.items.reduce((sum, item) => sum + (item.image?.size ?? 0), 0);
    const image = this.arm.screenshot && screenshot && !evidence.screenshotError ? decodeCrop(screenshot, remaining) : null;
    const screenshotError = image ? null : evidence.screenshotError ?? "The image was not included or exceeded the tray limit.";
    this.cancel();
    this.highWater = result.number;
    this.items = [...this.items, { number: result.number, evidence: { ...evidence, screenshotError }, image, missing: false, comment: "", strokes: [] }];
    return true;
  }

  edit(number: number, comment: string): void {
    if (!this.active() || comment.length > NOTES_LIMITS.comment || comment.includes("\0")) return;
    this.items = this.items.map(item => item.number === number ? { ...item, comment } : item);
  }
  draw(number: number, strokes: readonly Stroke[]): void {
    if (!this.active() || strokes.length > NOTES_LIMITS.strokes || strokes.some(stroke => !stroke.length || stroke.length > NOTES_LIMITS.points
      || stroke.some(({ x, y }) => !(x >= 0 && x <= 1 && y >= 0 && y <= 1)))) return;
    this.items = this.items.map(item => item.number === number && item.image ? { ...item, strokes: structuredClone(strokes) } : item);
  }
  missing(number: number): void {
    this.items = this.items.map(item => item.number === number ? { ...item, missing: true } : item);
  }
  removeImage(number: number): void {
    if (this.active()) this.items = this.items.map(item => item.number === number ? {
      ...item, image: null, strokes: [], evidence: { ...item.evidence, screenshotError: "Image removed." },
    } : item);
  }
  remove(number: number): void {
    if (this.active()) this.items = this.items.filter(item => item.number !== number);
  }
}
