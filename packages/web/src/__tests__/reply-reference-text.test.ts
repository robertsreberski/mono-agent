import { describe, expect, it } from "vitest";
import { hideUnfinishedReference, neutralReferences, referenceKind, replyLabels } from "../reply-reference-text.js";

const ID = "6f1c2a4e-9b0d-4e5f-8a7b-1c2d3e4f5a6b";

describe("replyLabels", () => {
  it("turns every inline image into its title", () => {
    expect(replyLabels(`Before ![Latency by release](reply-part:${ID}) after ![Notes](tmp/notes.csv).`))
      .toBe("Before Latency by release after Notes.");
    expect(replyLabels("![Tablet layout](reply-part:failed-not_found)")).toBe("Tablet layout");
  });

  it("keeps one level of nested brackets and balanced parentheses", () => {
    expect(replyLabels("![Chart [v2]](tmp/chart(1).png) done")).toBe("Chart [v2] done");
  });

  it("labels an unfinished reference at the end", () => {
    expect(replyLabels("See ![Latency by rel")).toBe("See Latency by rel");
    expect(replyLabels("See ![Latency](tmp/lat")).toBe("See Latency");
    expect(replyLabels("See ![Latency]")).toBe("See Latency");
  });

  it("leaves ordinary text and links alone", () => {
    expect(replyLabels("Wow! [docs](https://example.test) and ![b] (c)")).toBe("Wow! [docs](https://example.test) and ![b] (c)");
  });
});

describe("neutralReferences", () => {
  it("empties every destination so a path and a reference compare equal", () => {
    const written = "Here ![Before](tmp/before.png) and ![After](tmp/after-long-name.png).";
    const rewritten = `Here ![Before](reply-part:${ID}) and ![After](reply-part:failed-limit).`;
    expect(neutralReferences(written)).toBe(neutralReferences(rewritten));
    expect(neutralReferences(written)).toBe("Here ![Before]() and ![After]().");
  });

  it("keeps remote destinations as written: the host rewrites only references and local paths", () => {
    expect(neutralReferences("![Map](https://example.test/old.png)")).toBe("![Map](https://example.test/old.png)");
    expect(neutralReferences("![Map](https://example.test/old.png)")).not.toBe(neutralReferences("![Map](https://example.test/new.png)"));
    expect(neutralReferences("![Map](<https://example.test/old.png>)")).toBe("![Map](<https://example.test/old.png>)");
    expect(neutralReferences("![A](/api/v1/uploads/x/content) ![B](reply-part:failed-private) ![C](./c.png)"))
      .toBe("![A](/api/v1/uploads/x/content) ![B]() ![C]()");
  });

  it("cuts an unfinished destination at the end only when asked", () => {
    expect(neutralReferences("Look ![Chart](tmp/ch")).toBe("Look ![Chart](tmp/ch");
    expect(neutralReferences("Look ![Chart](tmp/ch", { unfinished: true })).toBe("Look ![Chart](");
    // An unfinished title stays: it is already a prefix of the neutral answer.
    expect(neutralReferences("Look ![Cha", { unfinished: true })).toBe("Look ![Cha");
  });
});

describe("hideUnfinishedReference", () => {
  it("hides only an image still arriving at the very end", () => {
    expect(hideUnfinishedReference("Text ![Lat")).toBe("Text ");
    expect(hideUnfinishedReference("Text ![Latency](tmp/la")).toBe("Text ");
    expect(hideUnfinishedReference("Text ![Latency [v2")).toBe("Text ");
    expect(hideUnfinishedReference("Text ![Latency](tmp/a.png)")).toBe("Text ![Latency](tmp/a.png)");
    expect(hideUnfinishedReference("Wow!")).toBe("Wow!");
    expect(hideUnfinishedReference("Text ![b] then more")).toBe("Text ![b] then more");
  });
});

describe("referenceKind", () => {
  it("names references and local paths, and leaves everything else alone", () => {
    expect(referenceKind(`reply-part:${ID}`)).toBe("reply");
    for (const local of ["tmp/a.png", "./a.png", "/Users/someone/a.png", "a b.png"]) expect(referenceKind(local)).toBe("local");
    for (const other of ["https://example.test/a.png", "data:image/png;base64,AA", "//example.test/a.png", "#top", "/api/v1/uploads/x/content", ""]) {
      expect(referenceKind(other)).toBeUndefined();
    }
  });
});

describe("scanning stays linear", () => {
  // Each of these took exponential or quadratic time with backtracking
  // patterns. A generous bound: linear work here is a few milliseconds.
  const SIZE = 100_000;
  const repeat = (unit: string) => unit.repeat(Math.ceil(SIZE / unit.length));
  it.each([
    ["many openings", repeat("![")],
    ["many openings with words", repeat("![a ")],
    ["one opening and many unclosed brackets", `![${repeat("[ab")}`],
    ["one opening and many escapes", `![${repeat("\\a ")}`],
    ["many escapes after many openings", repeat("![\\a ")],
    ["many parentheses in a destination", `![a](${repeat("(")}`],
    ["many balanced parentheses in a destination", `![a](${repeat("(b)")}`],
    ["many complete images", repeat("![a](tmp/a.png) ")],
  ])("%s", (_name, text) => {
    const started = performance.now();
    replyLabels(text);
    neutralReferences(text, { unfinished: true });
    hideUnfinishedReference(text);
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it("still reads every image among many unclosed openings", () => {
    const text = `${"![".repeat(5_000)}![Kept](tmp/kept.png) end`;
    expect(replyLabels(text)).toBe(`${"![".repeat(5_000)}Kept end`);
  });
});
