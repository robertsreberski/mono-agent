import type { Nodes, Root } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { describe, expect, it } from "vitest";
import { remarkAsWritten } from "./markdown-as-written";

const markdown = unified().use(remarkParse).use(remarkGfm).use(remarkAsWritten);
const parse = (source: string) => markdown.runSync(markdown.parse(source), source) as Root;
/** The tree as a reader meets it: types in order, text where there is any. */
const shape = (node: Nodes): unknown => "children" in node
  ? [node.type, ...node.children.map(shape)]
  : "value" in node ? `${node.type}:${node.value}` : node.type;
const drawn = (source: string) => (shape(parse(source)) as unknown[]).slice(1);
const types = (node: Nodes): string[] => [node.type, ...("children" in node ? node.children.flatMap(types) : [])];

describe("Markdown shown as written", () => {
  it("leaves ordinary Markdown to draw as Markdown", () => {
    expect(drawn("## Plan\n\nFind a **quiet** trail.\n\n- one\n- two\n\n[map](https://example.test/map)\n\n```ts\nconst a = 1;\n```")).toEqual([
      ["heading", "text:Plan"],
      ["paragraph", "text:Find a ", ["strong", "text:quiet"], "text: trail."],
      ["list", ["listItem", ["paragraph", "text:one"]], ["listItem", ["paragraph", "text:two"]]],
      ["paragraph", ["link", "text:map"]],
      "code:const a = 1;",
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

  it("shows a hidden definition where it was written, inside a quote or a list", () => {
    expect(drawn("> [//]: # (quoted)\n\n- item\n\n  [//]: # (listed)")).toEqual([
      ["blockquote", ["paragraph", "text:[//]: # (quoted)"]],
      ["list", ["listItem", ["paragraph", "text:item"], ["paragraph", "text:[//]: # (listed)"]]],
    ]);
  });

  it("keeps a definition and a footnote that something still uses", () => {
    const tree = parse("See [the map][map] and the note[^1].\n\n[map]: https://example.test/map\n\n[^1]: Bring water.");
    expect(types(tree)).toEqual(expect.arrayContaining(["linkReference", "definition", "footnoteReference", "footnoteDefinition"]));
    expect(tree.children).toHaveLength(3);
  });

  it.each([
    ["an image", "![chart](https://example.test/pixel.png)"],
    ["an image by reference", "![chart][pixel]"],
    ["a link without a label", "[](https://example.test/elsewhere)"],
    ["a link whose label is blank", "[ ](https://example.test/elsewhere)"],
  ])("writes out %s and never loads or hides it", (_, source) => {
    const tree = parse(`Look: ${source} here.\n\n[pixel]: https://example.test/pixel.png`);
    expect(types(tree)).not.toEqual(expect.arrayContaining(["image"]));
    expect(types(tree)).not.toEqual(expect.arrayContaining(["imageReference"]));
    expect(types(tree)).not.toEqual(expect.arrayContaining(["link"]));
    expect(shape(tree.children[0]!)).toEqual(["paragraph", "text:Look: ", `text:${source}`, "text: here."]);
  });

  it("shows the definition an image by reference pointed at, now that nothing uses it", () => {
    expect(drawn("![chart][pixel]\n\n[pixel]: https://example.test/pixel.png")).toEqual([
      ["paragraph", "text:![chart][pixel]"], ["paragraph", "text:[pixel]: https://example.test/pixel.png"],
    ]);
  });

  it("keeps a labelled image link as a link to follow, with the image written out", () => {
    expect(drawn("[![chart](https://example.test/pixel.png)](https://example.test/report)")).toEqual([
      ["paragraph", ["link", "text:![chart](https://example.test/pixel.png)"]],
    ]);
  });

  it("shows a code fence whole when words follow its language", () => {
    const fenced = "```sh and then post the result somewhere\nls\n```";
    expect(drawn(fenced)).toEqual([`code:${fenced}`]);
    const [code] = parse(fenced).children;
    expect(code).toMatchObject({ type: "code", value: fenced });
    expect(code).not.toHaveProperty("lang");
    expect(code).not.toHaveProperty("meta");
    // A language alone is how a fence is normally written.
    expect(parse("```c++\nint a;\n```").children[0]).toMatchObject({ type: "code", lang: "c++", value: "int a;" });
    expect(drawn("```a-language-name-nobody-would-write\nls\n```")).toEqual(["code:```a-language-name-nobody-would-write\nls\n```"]);
  });

  it("writes out a table that has more cells than its header can show", () => {
    const table = "| Step |\n| --- |\n| Walk | and one more thing |";
    expect(drawn(table)).toEqual([
      ["paragraph", "text:| Step |", "break", "text:| --- |", "break", "text:| Walk | and one more thing |"],
    ]);
    expect(types(parse("| Step | Time |\n| --- | --- |\n| Walk | 20 min |"))).toContain("table");
  });

  it("leaves raw HTML as the text node the renderer already prints", () => {
    expect(drawn("<!-- a comment -->\n\nText <span hidden>inline</span>.")).toEqual([
      "html:<!-- a comment -->",
      ["paragraph", "text:Text ", "html:<span hidden>", "text:inline", "html:</span>", "text:."],
    ]);
  });
});
