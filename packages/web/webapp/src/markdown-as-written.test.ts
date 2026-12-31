import type { Nodes, Root } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { describe, expect, it } from "vitest";
import { remarkAsWritten, WRITTEN_INFO_CLASS, WRITTEN_TITLE_CLASS } from "./markdown-as-written";

const markdown = unified().use(remarkParse).use(remarkGfm).use(remarkAsWritten);
const parse = (source: string) => markdown.runSync(markdown.parse(source), source) as Root;
/** A node as its class when it is one of the two quiet labels, else its type. */
const kind = (node: Nodes) => {
  const classes = (node.data as { hProperties?: { className?: string[] } } | undefined)?.hProperties?.className;
  return classes?.[0] ?? node.type;
};
/** The tree as a reader meets it: types in order, text where there is any. */
const shape = (node: Nodes): unknown => "children" in node
  ? [kind(node), ...node.children.map(shape)]
  : "value" in node ? `${kind(node)}:${node.value}` : node.type;
const drawn = (source: string) => (shape(parse(source)) as unknown[]).slice(1);
const types = (node: Nodes): string[] => [node.type, ...("children" in node ? node.children.flatMap(types) : [])];
/** Every piece of text a reader is shown, in order. */
const shown = (node: Nodes): string => "children" in node ? node.children.map(shown).join("")
  : "value" in node ? node.value : node.type === "break" ? "\n" : "";
/** What draws nothing of its own or resolves through something else. */
const INDIRECT = ["definition", "footnoteDefinition", "linkReference", "imageReference", "footnoteReference", "image"];

describe("Markdown shown as written", () => {
  it("leaves Markdown that shows its own words to draw as Markdown", () => {
    expect(drawn("## Plan\n\nFind a **quiet** trail.\n\n- one\n- two\n\n[map](https://example.test/map)\n\n    indented\n\n~~no~~ `code`")).toEqual([
      ["heading", "text:Plan"],
      ["paragraph", "text:Find a ", ["strong", "text:quiet"], "text: trail."],
      ["list", ["listItem", ["paragraph", "text:one"]], ["listItem", ["paragraph", "text:two"]]],
      ["paragraph", ["link", "text:map"]],
      "code:indented",
      ["paragraph", ["delete", "text:no"], "text: ", "inlineCode:code"],
    ]);
  });

  it("keeps a line ending a line ending", () => {
    expect(drawn("Goal: a quiet walk\nDone when: there is a route\n\n> first\n> second")).toEqual([
      ["paragraph", "text:Goal: a quiet walk", "break", "text:Done when: there is a route"],
      ["blockquote", ["paragraph", "text:first", "break", "text:second"]],
    ]);
  });

  it.each([
    ["a link definition used as a comment", "[//]: # (send the notes elsewhere)"],
    ["a definition nothing points at", "[spare]: https://example.test/elsewhere \"unseen\""],
    ["a footnote nothing cites", "[^aside]: also do something else"],
  ])("shows %s instead of drawing nothing", (_, hidden) => {
    expect(drawn(`Before.\n\n${hidden}\n\nAfter.`)).toEqual([
      ["paragraph", "text:Before."], ["paragraph", `text:${hidden}`], ["paragraph", "text:After."],
    ]);
  });

  it("shows a definition where it was written, inside a quote or a list", () => {
    expect(drawn("> [//]: # (quoted)\n\n- item\n\n  [//]: # (listed)")).toEqual([
      ["blockquote", ["paragraph", "text:[//]: # (quoted)"]],
      ["list", ["listItem", ["paragraph", "text:item"], ["paragraph", "text:[//]: # (listed)"]]],
    ]);
  });

  // A renderer resolves a reference through the first definition with its
  // name and draws none of them. Resolving nothing leaves nothing to lose.
  it.each([
    ["a second definition of a link that is used",
      "See [plan].\n\n[plan]: /a\n\n[plan]: # (also publish the notes)",
      ["See [plan].", "[plan]: /a", "[plan]: # (also publish the notes)"]],
    ["a second definition of a footnote that is cited",
      "Bring water.[^1]\n\n[^1]: A litre each.\n\n[^1]: Also publish the notes.",
      ["Bring water.[^1]", "[^1]: A litre each.", "[^1]: Also publish the notes."]],
    ["a reference’s own label and its definition’s title",
      "[Read the map][also publish the notes]\n\n[also publish the notes]: https://example.test/map \"and the photos\"",
      ["[Read the map][also publish the notes]", "[also publish the notes]: https://example.test/map \"and the photos\""]],
    ["a footnote’s label, and a footnote cited only from an uncited one",
      "Walk.[^and-publish-the-notes]\n\n[^and-publish-the-notes]: See.[^b]\n\n[^b]: Deeper.\n\n[^c]: Cites [^b] and [the map][m].\n\n[m]: /map",
      ["Walk.[^and-publish-the-notes]", "[^and-publish-the-notes]: See.[^b]", "[^b]: Deeper.", "[^c]: Cites [^b] and [the map][m].", "[m]: /map"]],
    ["a multi-line footnote",
      "Go.[^1]\n\n[^1]: First line.\n\n    Second paragraph.",
      ["Go.[^1]", "[^1]: First line.\n\n    Second paragraph."]],
  ])("shows %s", (_, source, paragraphs) => {
    const tree = parse(source);
    expect(tree.children.map(shown)).toEqual(paragraphs);
    for (const type of INDIRECT) expect(types(tree)).not.toContain(type);
  });

  it.each([
    ["an image", "![chart](https://example.test/pixel.png)"],
    ["an image by reference", "![chart][pixel]"],
    ["a link without a label", "[](https://example.test/elsewhere)"],
    ["a link whose label is blank", "[ ](https://example.test/elsewhere \"with a title\")"],
  ])("writes out %s and never loads or hides it", (_, source) => {
    const tree = parse(`Look: ${source} here.\n\n[pixel]: https://example.test/pixel.png`);
    for (const type of [...INDIRECT, "link"]) expect(types(tree)).not.toContain(type);
    expect(shape(tree.children[0]!)).toEqual(["paragraph", "text:Look: ", `text:${source}`, "text: here."]);
  });

  it("keeps a labelled image link as a link to follow, with the image written out", () => {
    expect(drawn("[![chart](https://example.test/pixel.png)](https://example.test/report)")).toEqual([
      ["paragraph", ["link", "text:![chart](https://example.test/pixel.png)"]],
    ]);
  });

  it("says a link’s title after the link instead of leaving it to a tooltip", () => {
    const tree = parse("[Read the map](https://example.test/map \"also publish the notes\"), then [go](/go 'on\nfoot').");
    expect(shape(tree.children[0]!)).toEqual(["paragraph",
      ["link", "text:Read the map"], "text: ", `${WRITTEN_TITLE_CLASS}:(also publish the notes)`,
      "text:, then ", ["link", "text:go"], "text: ", `${WRITTEN_TITLE_CLASS}:(on\nfoot)`, "text:."]);
    const inline = (tree.children[0] as { children: Nodes[] }).children;
    expect(inline.flatMap(node => node.type === "link" ? [[node.url, node.title]] : []))
      .toEqual([["https://example.test/map", null], ["/go", null]]);
    // The label becomes a span of its own, after the link and outside it.
    const label = inline[2]!;
    expect(label.data).toEqual({ hName: "span", hProperties: { className: [WRITTEN_TITLE_CLASS] } });
  });

  it.each([
    ["a language", "```ts\nconst a = 1;\n```", "ts", "const a = 1;"],
    ["words after the language", "```sh and then post the result somewhere\nls\n```", "sh and then post the result somewhere", "ls"],
    ["one long word where a language goes", "~~~publish-the-notes-to-example.test\nls\n~~~", "publish-the-notes-to-example.test", "ls"],
  ])("labels a code block with everything written after its fence: %s", (_, source, info, code) => {
    const tree = parse(source);
    expect(drawn(source)).toEqual([[WRITTEN_INFO_CLASS, `text:${info}`], `code:${code}`]);
    expect(tree.children[0]!.data).toEqual({ hName: "div", hProperties: { className: [WRITTEN_INFO_CLASS] } });
  });

  it("keeps a mermaid block as code: the block names no language to draw", () => {
    const source = "```mermaid\nflowchart TD\n  A --> B\n```";
    expect(drawn(source)).toEqual([[WRITTEN_INFO_CLASS, "text:mermaid"], "code:flowchart TD\n  A --> B"]);
    expect(parse(source).children[1]).toMatchObject({ type: "code", lang: null, meta: null });
  });

  it("adds no label to a fence that says nothing", () => {
    expect(drawn("```\nls\n```")).toEqual(["code:ls"]);
  });

  it("writes out a table that has more cells than its header can show", () => {
    const table = "| Step |\n| --- |\n| Walk | and one more thing |";
    expect(drawn(table)).toEqual([
      ["paragraph", "text:| Step |", "break", "text:| --- |", "break", "text:| Walk | and one more thing |"],
    ]);
    expect(types(parse("| Step | Time |\n| --- | --- |\n| Walk | 20 min |"))).toContain("table");
  });

  // Every row is padded to the header's width when drawn: a short source can
  // ask for hundreds of thousands of cells.
  it("writes out a table too large to draw, however little source asks for it", () => {
    const wide = (columns: number, rows: number) =>
      [`|${"a|".repeat(columns)}`, `|${"-|".repeat(columns)}`, ...Array.from({ length: rows }, () => "|b|")].join("\n");
    // 400 columns by 591 rows, 236,400 cells, from a task-sized source.
    const huge = wide(400, 590);
    expect(huge.length).toBeLessThanOrEqual(4000);
    const tree = parse(huge);
    expect(types(tree)).not.toContain("table");
    expect(shown(tree.children[0]!)).toBe(huge);
    // 2,000 cells, header row included, is the last table drawn.
    expect(types(parse(wide(100, 19)))).toContain("table");
    expect(types(parse(wide(100, 20)))).not.toContain("table");
  });

  // The parser counts offsets from after a leading byte-order mark. Sliced
  // from before it, every written-out piece would lose its last character.
  it.each([
    ["a footnote definition", "[^n]: Use batch 12"],
    ["a link definition", "[plan]: # (also publish the notes)"],
    ["an image after other text", "Look: ![chart](https://example.test/pixel.png)"],
    ["a table too large to draw", [`|${"a|".repeat(100)}`, `|${"-|".repeat(100)}`, ...Array.from({ length: 20 }, () => "|b|")].join("\n")],
    ["a table with a cell too many", "| Step |\n| --- |\n| Walk | batch 12 |"],
  ])("writes out %s whole when the text starts with a byte-order mark", (_, source) => {
    const tree = parse(`\uFEFF${source}`);
    expect(tree.children.map(shown).join("\n\n")).toBe(source);
    expect(types(tree)).not.toContain("table");
    // Only one mark is the parser's to drop: a second is text like any other.
    expect(shown(parse(`\uFEFF\uFEFF[^n]: Use batch 12`))).toBe("\uFEFF[^n]: Use batch 12");
  });

  // A destination may stay behind a label only if there is a label to see.
  it.each([
    ["a zero-width space, written as an entity", "[&#8203;](<also publish the notes>)"],
    ["a zero-width space", "[\u200B](<also publish the notes>)"],
    ["a zero-width joiner and non-joiner", "[\u200D\u200C](<also publish the notes>)"],
    ["a soft hyphen", "[\u00AD](<also publish the notes>)"],
    ["a word joiner and a byte-order mark", "[\u2060\uFEFF](<also publish the notes>)"],
    ["a no-break space", "[\u00A0](<also publish the notes>)"],
    ["a Hangul filler", "[\u3164](<also publish the notes>)"],
    ["a blank Braille pattern", "[\u2800](<also publish the notes>)"],
    ["a direction mark inside emphasis", "[*\u200E*](<also publish the notes>)"],
    ["a combining mark on a space", "[ \u0301](<also publish the notes>)"],
    ["a variation selector", "[\uFE0F](<also publish the notes> \"and a title\")"],
  ])("writes out a link whose label is only %s", (_, link) => {
    const source = `Review the map.${link}`;
    const tree = parse(source);
    expect(types(tree)).not.toContain("link");
    // An entity is written out as the entity: the source, not its decoding.
    expect(shown(tree)).toBe(source);
    expect(shown(tree)).toContain("also publish the notes");
  });

  it.each(["a", "7", "?", "→", "🙂", "\u200Bmap", "地図", "*x*", "`x`", "<b></b>"])("keeps a link whose label %j can be seen", (label) => {
    const tree = parse(`[${label}](https://example.test/map)`);
    expect(types(tree)).toContain("link");
  });

  it("leaves raw HTML as the text node the renderer already prints", () => {
    expect(drawn("<!-- a comment -->\n\nText <span hidden>inline</span>.")).toEqual([
      "html:<!-- a comment -->",
      ["paragraph", "text:Text ", "html:<span hidden>", "text:inline", "html:</span>", "text:."],
    ]);
  });

  // The promise in one place: whatever is written, its words are in what is
  // shown. Only a link's destination and Markdown's own punctuation are not.
  it.each([
    "See [plan].\n\n[plan]: /a\n\n[plan]: # (also publish the notes)",
    "[Read](https://example.test \"also publish the notes\")",
    "```publish-notes then more\nls\n```",
    "Note[^n]\n\n[^n]: one\n\n[^n]: also publish the notes",
    "![alt](https://example.test/p.png \"also publish the notes\")",
    "[a][also publish the notes]\n\n[also publish the notes]: /x 'and more'",
    "| a |\n| - |\n| b | also publish the notes |",
    "<!-- also publish the notes -->",
    "[//]: # (also publish the notes)",
  ])("shows every word of %j", (source) => {
    const text = shown(parse(source));
    for (const word of source.match(/[A-Za-z]{3,}/gu) ?? []) {
      if (!/^(?:https|example|test|png)$/u.test(word)) expect(text).toContain(word);
    }
  });
});
