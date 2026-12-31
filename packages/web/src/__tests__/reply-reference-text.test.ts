import { describe, expect, it } from "vitest";
import { hideUnfinishedReference, neutralReferences, replyLabels, replyPartIds } from "../reply-reference-text.js";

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

  it("cuts an unfinished destination at the end only when asked", () => {
    expect(neutralReferences("Look ![Chart](tmp/ch")).toBe("Look ![Chart](tmp/ch");
    expect(neutralReferences("Look ![Chart](tmp/ch", { unfinished: true })).toBe("Look ![Chart](");
    // An unfinished title stays: it is already a prefix of the neutral answer.
    expect(neutralReferences("Look ![Cha", { unfinished: true })).toBe("Look ![Cha");
  });
});

describe("replyPartIds", () => {
  it("collects part ids in order, once each, ignoring failures and forged destinations", () => {
    const other = "0a1b2c3d-0000-4000-8000-000000000001";
    const ids = replyPartIds(
      `![A](reply-part:${ID}) ![B](reply-part:${other}) ![A again](reply-part:${ID}) `
      + "![C](reply-part:failed-private) ![D](reply-part:../escape) ![E](tmp/e.png)",
    );
    expect([...ids]).toEqual([ID, other]);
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
