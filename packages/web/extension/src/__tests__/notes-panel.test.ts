// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DesignNotesMessage } from "../../../src/browser-design-notes.js";
import * as images from "../notes-images.js";
import { NotesPanel } from "../notes-panel.js";
import { NOTES_LIMITS, type NotesResult, type PanelContext, type PanelNotesRequest, type PanelTarget } from "../shared.js";

const context: PanelContext = { consoleOrigin: "https://console.example.test", consoleGeneration: 1, sourceId: "example", threadId: "layout",
  notes: { peer: "console", token: "one", canUpload: true }, title: "Sample page", shareable: true };
const target: PanelTarget = { windowId: 1, relay: { connected: false, share: false }, tab: { tabId: 1, epoch: 0, activation: 3,
  title: "Shop", host: "example.test", group: { kind: "none" }, restricted: null } };
const base = { type: "worker.notes", session: "session" } as const;
const sent: PanelNotesRequest[] = [];
const deliveries: DesignNotesMessage[] = [];
let control: NotesPanel;
let entry: HTMLButtonElement;
let region: HTMLElement;
let expiresAt: number;
const field = () => region.querySelector("textarea")!;
const check = () => region.querySelector("input")!;
const button = (text: string) => [...region.querySelectorAll("button")].find(node => node.textContent === text)!;
function last(op: PanelNotesRequest["op"]) {
  const request = sent.at(-1)!;
  expect(request.op).toBe(op);
  return request.requestId;
}
function start() {
  entry.click();
  control.receive({ ...base, requestId: last("start"), state: "open", grant: "grant", expiresAt });
}
function arm() {
  button("Mark element").click();
  const requestId = last("arm");
  control.receive({ ...base, requestId, state: "armed" });
  return requestId;
}
function marked(requestId: string, number: number): NotesResult {
  return { ...base, requestId, number, state: "marked", pick: {
    id: "capture", target: { consoleGeneration: 1, sourceId: "example", threadId: "layout", title: null },
    page: { url: "https://example.test/shop", title: "", documentId: "document" }, sharedHere: false,
    element: { selector: "<img src=never>", text: "Order", html: "<script>invalid</script>", details: null, rect: { x: 1, y: 1, width: 5, height: 5 } },
    redactions: 1, screenshot: null, screenshotError: "Private field nearby.",
  } };
}
function comment(value: string) {
  field().value = value;
  field().dispatchEvent(new Event("input"));
}
function paused() {
  control.receive({ ...base, requestId: "start", state: "pausing" });
  control.receive({ ...base, requestId: "start", state: "paused" });
}
function resume() {
  button("Resume").click();
  control.receive({ ...base, requestId: last("resume"), state: "open", grant: "new", expiresAt });
}

beforeEach(() => {
  vi.useFakeTimers();
  expiresAt = Date.now() + NOTES_LIMITS.lifetime;
  deliveries.length = sent.length = 0;
  entry = document.createElement("button");
  region = document.createElement("section");
  region.hidden = true;
  document.body.replaceChildren(entry, region);
  control = new NotesPanel(entry, region, message => sent.push(message), message => deliveries.push(message));
  control.update(context, target);
});
afterEach(() => {
  control.invalidate();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("panel notes controller", () => {
  const validate = () => control.receive({ ...base, requestId: last("validate"), state: "validated" });
  async function review() {
    start(); control.receive(marked(arm(), 1)); comment("Review only");
    button("Review").click(); validate(); await vi.advanceTimersByTimeAsync(0); validate();
  }
  function receipt(outcome: string, count = 0) {
    const { peer, version, contextToken, target, attempt, batchId, expiresAt } = deliveries.at(-1)!;
    return { type: "mono-agent/design-notes-result", peer, version, contextToken, target, attempt, batchId, expiresAt, outcome, count };
  }

  it("does not enable Add if the exact review PNG fails to preview", async () => {
    const prepare = images.reviewNotes;
    vi.spyOn(images, "reviewNotes").mockImplementation(async (notes, signal) => {
      const brief = await prepare(notes, signal);
      const blob = new Blob(["invalid"], { type: "image/png" });
      return { ...brief, notes: [{ ...brief.notes[0]!, image: blob, omission: null }], files: [...brief.files, { name: "example.png", blob }] };
    });
    await review();
    expect(button("Add to message").disabled).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(region.textContent).toContain("Preview unavailable");
    expect(button("Add to message").disabled).toBe(true);
    expect(deliveries).toEqual([]);
  });

  it("uses two fresh lease checks, no replay after lost ACK and read-only reconciliation after resume", async () => {
    await review();
    const add = button("Add to message");
    add.click(); add.click();
    expect(deliveries).toEqual([]);
    validate();
    expect(deliveries[0]).toMatchObject({ op: "stage", notes: [{ comment: "Review only" }] });
    const staged = receipt("staged", 1);
    const before = sent.length;
    for (const change of [{ count: 2 }, { extra: true }, { attempt: 9 }, { peer: "other" }, { target: { threadId: "other", sourceId: "example" } },
      { contextToken: "stale" }, { outcome: "attached" }]) control.result({ ...staged, ...change });
    expect(sent.length).toBe(before);
    control.result(staged);
    expect(deliveries).toHaveLength(1);
    validate();
    expect(deliveries.at(-1)).toMatchObject({ op: "commit", batchId: staged.batchId });
    expect(deliveries.at(-1)).not.toHaveProperty("notes");
    vi.advanceTimersByTime(10_001);
    button("Check status").click();
    expect(deliveries.at(-1)?.op).toBe("status");
    control.update(null, target); paused();
    control.result(receipt("attached", 1));
    control.update({ ...context, notes: { peer: "console", token: "fresh", canUpload: false } }, target);
    resume();
    expect(deliveries.at(-1)).toMatchObject({ op: "status", currentToken: "fresh", contextToken: "one", batchId: staged.batchId });
    control.result(receipt("unknown"));
    expect(field()).toBeNull();
    expect(button("Review")).toBeUndefined();
    button("Check status").click();
    control.result(receipt("staged", 1));
    expect(deliveries.map(item => item.op)).toEqual(["stage", "commit", "status", "cancel", "status", "status"]);
    control.result(receipt("previous", 1));
    expect(region.hidden).toBe(true);
    last("close");
    expect(entry.hidden).toBe(true);
  });

  it("recovers an unseen precommit stage on same-peer return without replay or claiming cleanup", async () => {
    await review(); button("Add to message").click(); validate();
    const stale = receipt("staged", 1);
    control.update(null, target); paused();
    control.update({ ...context, notes: { peer: "console", token: "fresh", canUpload: true } }, target);
    resume();
    expect(deliveries.map(item => item.op)).toEqual(["stage", "cancel", "status"]);
    expect(deliveries.at(-1)).toMatchObject({ currentToken: "fresh", contextToken: "one" });
    control.result(receipt("unknown"));
    expect(field().value).toBe("Review only");
    expect(region.textContent).toContain("Uploads may remain");
    expect(button("Try again")).toBeUndefined();
    control.result(stale);
    button("Review").click(); validate(); await vi.advanceTimersByTimeAsync(0); validate();
    expect(deliveries).toHaveLength(3);
    button("Add to message").click(); validate();
    expect(deliveries.at(-1)).toMatchObject({ op: "stage", contextToken: "fresh", attempt: stale.attempt + 1,
      notes: [{ comment: "Review only" }] });
    expect(deliveries.at(-1)?.batchId).not.toBe(stale.batchId);
    const before = sent.length;
    control.result(stale);
    control.result({ ...stale, outcome: "attached" });
    expect(sent).toHaveLength(before);
    expect(deliveries).toHaveLength(4);
  });

  it.each([false, true])("cancels a missing stage ACK instead of committing on late stage (timer throttled: %s)", async throttled => {
    await review(); button("Add to message").click(); validate();
    const stale = receipt("staged", 1);
    const before = sent.length;
    if (throttled) vi.setSystemTime(Date.now() + 10_001);
    else vi.advanceTimersByTime(10_001);
    control.result(stale);
    control.result(receipt("unknown"));
    expect(field().value).toBe("Review only");
    expect(button("Check status")).toBeUndefined();
    expect(deliveries.map(item => item.op)).toEqual(["stage", "cancel"]);
    expect(sent).toHaveLength(before);
  });

  it("retires an unconfirmed cancel while validating without honoring the late validation", async () => {
    await review(); button("Add to message").click(); validate();
    control.result(receipt("staged", 1));
    const id = last("validate");
    button("Cancel").click();
    vi.advanceTimersByTime(10_001);
    control.receive({ ...base, requestId: id, state: "validated" });
    expect(field().value).toBe("Review only");
    expect(deliveries.map(item => item.op)).toEqual(["stage", "cancel"]);
  });

  it("retries an unchanged brief only after rollback, never commits after cancellation", async () => {
    await review(); button("Add to message").click(); validate();
    const old = receipt("staged", 1);
    control.result(receipt("failed"));
    expect(region.querySelector("pre")?.textContent).toContain("Review only");
    button("Try again").click(); validate();
    expect(deliveries.at(-1)).toMatchObject({ op: "stage", batchId: old.batchId, attempt: old.attempt + 1 });
    control.result(old);
    control.result(receipt("staged", 1));
    const id = last("validate");
    button("Cancel").click();
    control.receive({ ...base, requestId: id, state: "validated" });
    expect(deliveries.map(item => item.op)).toEqual(["stage", "stage", "cancel"]);
    control.result(receipt("cancelled"));
    button("Back to edit").click();
    expect(field().value).toBe("Review only");
  });

  it("keeps earlier notes editable when uploads are disabled but cannot start or add", async () => {
    await review();
    control.update({ ...context, notes: { peer: "console", token: "changed", canUpload: false } }, target);
    paused(); resume();
    expect(field().value).toBe("Review only");
    button("Review").click(); validate(); await vi.advanceTimersByTimeAsync(0); validate();
    expect(region.textContent).toContain("Attachments are unavailable");
    expect(button("Add to message").disabled).toBe(true);
    expect(deliveries).toEqual([]);
    button("Back to edit").click(); button("Discard all").click(); button("Discard").click();
    expect(entry.hidden).toBe(true);
    const before = sent.length;
    entry.click();
    expect(sent.length).toBe(before);
  });

  it("needs a visible chat and compatible target; opening alone never arms or shares", () => {
    for (const change of [{ threadId: null }, { sourceId: null }, { shareable: false }]) {
      control.update({ ...context, ...change }, target);
      expect(entry.hidden).toBe(true);
    }
    for (const tab of [null, { ...target.tab!, restricted: "pinned" as const }, { ...target.tab!, group: { kind: "unconfirmed" as const } }]) {
      control.update(context, { ...target, tab });
      expect(entry.hidden).toBe(true);
    }
    control.update(context, target);
    start();
    expect(sent).toHaveLength(1);
    expect(check().checked).toBe(false);
    expect(entry.getAttribute("aria-expanded")).toBe("true");
  });

  it("preserves edits on unrelated updates, keeps evidence inert and separates exact Markdown from chat", async () => {
    start();
    check().checked = true;
    control.receive(marked(arm(), 2));
    expect(sent.at(-1)).toMatchObject({ screenshot: true });
    expect(check().checked).toBe(false);
    const editor = field();
    editor.focus();
    comment("Line one\nLine two");
    editor.selectionStart = 2;
    editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", isComposing: true, bubbles: true }));
    control.update(context, { ...target });
    control.receive({ ...base, state: "missing", requestId: "start", number: 2 });
    expect(field()).toBe(editor);
    expect(field().selectionStart).toBe(2);
    expect(region.querySelector("img")).toBeNull();
    button("Review").click();
    control.receive({ ...base, requestId: last("validate"), state: "validated" });
    await vi.advanceTimersByTimeAsync(0);
    expect(region.querySelector("pre")).toBeNull();
    control.receive({ ...base, requestId: last("validate"), state: "validated" });
    const text = region.querySelector("pre")!.textContent;
    expect(text).toContain("Line one\nLine two");
    expect(text).toContain("Element no longer");
    expect(text).toContain("Private field nearby.");
    expect(region.querySelector("img,script")).toBeNull();
    expect(button("Add to message").disabled).toBe(false);
    button("Back to edit").click();
    expect(field().value).toBe("Line one\nLine two");
    expect(JSON.stringify(sent)).not.toContain("Line one");
    button("Delete").click();
    button("Keep note").click();
    expect(field().value).toBe("Line one\nLine two");
    button("Discard all").click();
    button("Discard").click();
    expect(region.textContent).toBe("");
    expect(last("close")).toBeTruthy();
  });

  it("cancels the exact arm, removes a late pin, resets consent and allows retry after agent conflict", () => {
    start();
    check().checked = true;
    const id = arm();
    button("Cancel").click();
    expect(sent.at(-1)).toMatchObject({ op: "cancel", grant: "grant", armRequestId: id });
    const cancel = last("cancel");
    control.receive(marked(id, 1));
    expect(sent.at(-1)).toMatchObject({ op: "remove", number: 1 });
    control.receive({ ...base, requestId: cancel, state: "failed", reason: "stale" });
    control.receive({ ...base, requestId: last("remove"), state: "removed", number: 1 });
    expect(check().checked).toBe(false);
    expect(field()).toBeNull();
    button("Mark element").click();
    control.receive({ ...base, requestId: last("arm"), state: "failed", reason: "agent" });
    expect(region.textContent).toContain("agent is using this tab");
    control.receive(marked(arm(), 2));
    expect(field().getAttribute("aria-label")).toContain("2");
  });

  it("keeps earlier work if Cancel races a refused arm, and can exit discard while paused", () => {
    start();
    control.receive(marked(arm(), 1));
    comment("Keep this edit");
    button("Mark element").click();
    const requestId = last("arm");
    button("Cancel").click();
    const cancel = last("cancel");
    control.receive({ ...base, requestId, state: "failed", reason: "agent" });
    control.receive({ ...base, requestId: cancel, state: "failed", reason: "stale" });
    expect(field().value).toBe("Keep this edit");
    paused();
    button("Discard all").click();
    button("Keep notes").click();
    expect(field()).toBeNull();
    resume();
    expect(field().value).toBe("Keep this edit");
  });

  it("hides before the worker ACK, fences stale controls and sheds a pin racing a chat switch", () => {
    start();
    control.receive(marked(arm(), 1));
    comment("Keep this edit");
    const id = arm();
    const stale = button("Cancel");
    control.update({ ...context, threadId: "other" }, target);
    stale.click();
    last("pause");
    expect(region.querySelector("textarea")).toBeNull();
    expect(region.textContent).not.toContain("example.test");
    control.receive(marked(id, 2));
    paused();
    expect(button("Resume").disabled).toBe(true);
    control.update({ ...context, notes: { peer: "console", token: "new-selection", canUpload: true } }, target);
    expect(field()).toBeNull();
    resume();
    expect(sent.at(-1)).toMatchObject({ retained: [1], grant: "grant", context: { notes: { token: "new-selection" } } });
    expect(field().value).toBe("Keep this edit");
    arm();
    expect(sent.at(-1)).toMatchObject({ grant: "new" });
  });

  it("warns while collapsed only in the owning scope", () => {
    start();
    control.receive(marked(arm(), 1));
    entry.click(); paused();
    expect(entry.textContent).toBe("Design notes (1)");
    vi.advanceTimersByTime(NOTES_LIMITS.lifetime - 60_000);
    expect(entry.textContent).toContain("expire");
    expect(entry.getAttribute("aria-live")).toBe("polite");
    control.update({ ...context, threadId: "other" }, target);
    expect(entry.textContent).toBe("Design notes");
    expect(entry.title).toBe("");
    control.update(context, target);
    expect(entry.textContent).toContain("expire");
    vi.advanceTimersByTime(60_000);
    expect(entry.textContent).toBe("Design notes");
  });

  it("collapsing an outstanding start pauses its eventual grant and requires explicit Resume", () => {
    entry.click();
    const requestId = last("start");
    entry.click();
    control.receive({ ...base, requestId, state: "open", grant: "grant", expiresAt });
    last("pause");
    paused();
    expect(region.hidden).toBe(true);
    entry.click();
    resume();
    expect(check().checked).toBe(false);
  });

  it.each(["expire", "invalidate", "pause"])("never recreates a pending review after %s", async event => {
    start();
    control.receive(marked(arm(), 1));
    comment("Private draft");
    const old = field();
    button("Review").click();
    control.receive({ ...base, requestId: last("validate"), state: "validated" });
    if (event === "expire") vi.advanceTimersByTime(NOTES_LIMITS.lifetime);
    else if (event === "invalidate") control.invalidate();
    else paused();
    await vi.advanceTimersByTimeAsync(0);
    expect(region.querySelector("pre, textarea, canvas")).toBeNull();
    expect(old.value).toBe("");
    expect(region.textContent).not.toContain("Private draft");
    if (event !== "pause") last("close");
  });
});
