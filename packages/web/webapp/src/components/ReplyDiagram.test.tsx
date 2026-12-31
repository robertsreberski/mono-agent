import { describe, expect, it } from "vitest";
import { diagramTitle, mermaidSource } from "./ReplyDiagram";

const pre = (className: unknown, text: string) => ({
  type: "element",
  tagName: "pre",
  children: [{ type: "element", tagName: "code", properties: { className }, children: [{ type: "text", value: text }] }],
});

describe("Mermaid blocks in replies", () => {
  it("finds the source of a mermaid fence only", () => {
    expect(mermaidSource(pre(["language-mermaid"], "flowchart TD\n  A --> B\n"))).toBe("flowchart TD\n  A --> B");
    expect(mermaidSource(pre(["language-ts"], "const a = 1;\n"))).toBeUndefined();
    expect(mermaidSource(pre(undefined, "flowchart TD\n"))).toBeUndefined();
    expect(mermaidSource(undefined)).toBeUndefined();
  });

  it("titles a diagram from accTitle, then front matter", () => {
    expect(diagramTitle("flowchart TD\n  accTitle: Request path\n  A --> B")).toBe("Request path");
    expect(diagramTitle("---\ntitle: \"Release train\"\n---\nflowchart TD\n  A --> B")).toBe("Release train");
    expect(diagramTitle("sequenceDiagram\n  A->>B: hi")).toBe("Diagram");
  });
});
