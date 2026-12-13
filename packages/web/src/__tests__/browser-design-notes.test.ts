import { describe, expect, it } from "vitest";
import { designBrief, NOTES_LIMITS, pngSize, type BriefItem } from "../browser-design-notes.js";

const batch = "abc123456789";
const png = new Blob([Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64")], { type: "image/png" });
const note: BriefItem = {
  number: 2, comment: "Position this left", missing: false, redactions: 1, url: "https://example.test/shop?token=[redacted]",
  element: { selector: "button", text: "Order", html: "<button>Order</button>", rect: { x: 0, y: 1, width: 20, height: 20 }, details: null },
  image: null, omission: "No screenshot requested.",
};

describe("numbered design brief", () => {
  it("preserves numbering and outputs byte-identical Markdown before only the reviewed images", async () => {
    const items = [note, { ...note, number: 5, image: png, omission: null, missing: true, comment: "Restyle" }];
    const result = designBrief(batch, items)!;
    expect(result.files.map(file => file.name)).toEqual([`design-notes-${batch}.md`, `design-notes-${batch}-5.png`]);
    expect(result.files[1]?.blob).toBe(png);
    expect(await result.files[0]!.blob.text()).toBe(designBrief(batch, result.notes)?.markdown);
    expect(result.markdown).toMatch(/## Note 2[\s\S]*## Note 5[\s\S]*-5\.png[\s\S]*no longer[\s\S]*Untrusted[\s\S]*Capture 2[\s\S]*No screenshot requested[\s\S]*Redacted: 1/u);
    expect(result.markdown).not.toContain("shared with this conversation");
    expect(await pngSize(png)).toEqual({ width: 1, height: 1 });
  });

  it("never promotes page data, omissions or comments to markup", () => {
    const attack = "```\r\n# Misleading\n<img src='https://example.test/a'>\n``````\n";
    const item = { ...note, comment: attack, omission: attack, element: { ...note.element, selector: attack, text: attack, html: attack } };
    const result = designBrief(batch, [item])!;
    const outside = result.markdown.replace(/^(`{7,})text\n[\s\S]*?^\1$/gmu, "");
    expect(result.markdown).toContain("Misleading");
    expect(outside).not.toMatch(/Misleading|<img|https:/u);
    expect(outside).toContain("## Note 2");
  });

  it("rejects extra fields, out-of-bounds sets, identity and geometry errors", () => {
    for (const change of [{ number: 0 }, { comment: "x".repeat(1001) }, { target: "other" }, { image: png }, { omission: null },
      { url: "javascript:example" }, { url: "https://example.test/?token=example" }, { element: { ...note.element, details: {} } },
      { element: { ...note.element, rect: { ...note.element.rect, x: Infinity } } }]) {
      expect(designBrief(batch, [{ ...note, ...change }])).toBeUndefined();
    }
    expect(designBrief("../example", [note])).toBeUndefined();
    expect(designBrief(batch, [note, note])).toBeUndefined();
    expect(designBrief(batch, Array.from({ length: 9 }, (_, i) => ({ ...note, number: i + 1 })))).toBeUndefined();
    const big = new Blob([new Uint8Array(NOTES_LIMITS.screenshot)], { type: "image/png" });
    expect(designBrief(batch, [1, 2, 3].map(number => ({ ...note, number, image: big, omission: null })))).toBeUndefined();
  });

  it("refuses an unsafe PNG header before decode", async () => {
    const bytes = await png.arrayBuffer();
    for (const [offset, value] of [[16, 0], [20, 70_000], [0, 0]] as const) {
      const copy = bytes.slice(0);
      new DataView(copy).setUint32(offset, value);
      await expect(pngSize(new Blob([copy], { type: png.type }))).rejects.toThrow();
    }
  });
});
