import { EditorState, TextSelection } from "prosemirror-state";
import { history, redo, undo, undoDepth } from "prosemirror-history";
import { describe, expect, it } from "vitest";
import { composerDocument, editorPosition, editorSelection, projectReferences, rawOffset, rawSelection } from "./composer-document";

const raw = "web:b767ba48-049c-4107-8a11-22058763d286";
const dated = `${raw}#2030-04-15`;
const mixed = raw.replace("ba48", "BA48");
const atoms = (source: string) => composerDocument(source).firstChild!.content.content
  .filter(node => node.type.name === "conversationReference").map(node => node.attrs.raw);

describe("plain composer projection", () => {
  it.each([
    "", " \n", "\n\n", "hello 🌿\n\n世界\n", `🌱 ${mixed},${dated};${raw} ${raw}\n`,
    `\`${dated}\``, `\`run ${mixed}\``, `https://example.test/${raw}`,
    `[${raw}](https://example.test)`, `~~~\n${raw}\n~~~`, raw.slice(0, -1), `${raw}#203`,
  ])("retains every character and maps every valid caret for %j", text => {
    const doc = composerDocument(text);
    doc.check();
    expect(doc.textContent).toBe(text);
    expect(doc.childCount).toBe(1);
    for (let pos = 1; pos < doc.content.size; pos++) {
      expect(editorPosition(doc, rawOffset(doc, pos))).toBe(pos);
    }
  });

  it("keeps independent exact occurrences and refuses incomplete and Markdown-excluded tokens", () => {
    expect(atoms(`${mixed},${dated};${raw} ${raw}`)).toEqual([mixed, dated, raw, raw]);
    expect(atoms(`\`${raw}\` \`run ${raw}\` [${mixed}](https://example.test) ${raw}#203\n~~~\n${dated}`)).toEqual([raw]);
  });

  it("snaps endpoints to whole atoms, retaining direction and UTF-16 offsets", () => {
    const doc = composerDocument(`🍎 ${dated} juice`);
    const selection = editorSelection(doc, { start: 5, end: 9, direction: "backward" });
    expect(selection.anchor - selection.head).toBe(1);
    expect(rawSelection(selection)).toEqual({ start: 3, end: 3 + dated.length, direction: "backward" });
    expect(editorPosition(doc, 4)).toBe(selection.anchor);
  });

  it.each([false, true])("groups recognition with the last typing edit (deferred: %s)", deferred => {
    const doc = composerDocument(raw.slice(0, -1));
    let state = EditorState.create({ doc, selection: TextSelection.atEnd(doc), plugins: [history(), projectReferences(() => deferred)] });
    state = state.apply(state.tr.insertText(raw.slice(-1)));
    if (deferred) {
      expect(state.doc.firstChild!.firstChild!.isText).toBe(true);
      state = state.apply(state.tr.setMeta("projectReferences", true));
    }
    expect(state.doc.eq(composerDocument(`${raw} `))).toBe(true);
    expect(rawSelection(state.selection).start).toBe(raw.length + 1);
    expect(undoDepth(state)).toBe(1);
    undo(state, tr => { state = state.apply(tr); });
    expect(state.doc.eq(doc)).toBe(true);
    redo(state, tr => { state = state.apply(tr); });
    expect(state.doc.eq(composerDocument(`${raw} `))).toBe(true);
  });

  it.each(["x", "_", "@", "#", "-", "/", "𐐀"])("protects only invalid boundaries when inserting %s", value => {
    const doc = composerDocument(`${raw} ${mixed}`);
    let state = EditorState.create({ doc, plugins: [history(), projectReferences(() => false)] });
    state = state.apply(state.tr.insertText(value, 2, 3));
    const expected = `${raw}${value === "@" ? "" : " "}${value}${value === "-" ? "" : " "}${mixed}`;
    expect(state.doc.eq(composerDocument(expected))).toBe(true);
    undo(state, tr => { state = state.apply(tr); });
    expect(state.doc.eq(doc)).toBe(true);
  });

  it("preserves restored hyphen and @ boundaries between unrelated edits", () => {
    const text = `re-${raw} and ${mixed}@x`;
    const doc = composerDocument(text);
    expect(atoms(text)).toEqual([raw, mixed]);
    const state = EditorState.create({ doc, plugins: [projectReferences(() => false)] });
    const tr = state.tr.insertText("Notes: ", 1);
    tr.insertText("!", tr.doc.content.size - 1);
    expect(state.apply(tr).doc.textContent).toBe(`Notes: ${text}!`);
  });

  it("does not consume an untouched date elsewhere when the selection moves there", () => {
    const text = `${raw} #2030-04-15`;
    const state = EditorState.create({ doc: composerDocument(text), plugins: [projectReferences(() => false)] });
    const tr = state.tr.insertText("Note: ", 1);
    tr.setSelection(TextSelection.atEnd(tr.doc));
    expect(state.apply(tr).doc.textContent).toBe(`Note: ${text}`);
  });

  it("protects composed text when deferred projection runs", () => {
    const doc = composerDocument(raw);
    let state = EditorState.create({ doc, plugins: [projectReferences(() => "composing")] });
    state = state.apply(state.tr.insertText("x", 2).setMeta("composition", 1));
    expect(state.doc.textContent).toBe(`${raw}x`);
    state = state.apply(state.tr.setMeta("projectReferences", true));
    expect(state.doc.textContent).toBe(`${raw} x`);
  });

  it("retains an existing atom across Markdown changes and respects explicit deletion", () => {
    const doc = composerDocument(raw);
    let state = EditorState.create({ doc, plugins: [history(), projectReferences(() => false)] });
    state = state.apply(state.tr.insertText("```\n", 1));
    expect(state.doc.firstChild!.lastChild!.attrs.raw).toBe(raw);
    state = state.apply(state.tr.delete(5, 6));
    expect(state.doc.textContent).toBe("```\n");
  });
});
