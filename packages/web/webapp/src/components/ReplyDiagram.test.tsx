import { TextMessagePartProvider } from "@assistant-ui/react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { diagramLoadFailed } from "../diagram-renderer";
import { MessageMarkdown } from "./MessageMarkdown";
import { diagramTitle, mermaidSource } from "./ReplyDiagram";

const renderer = vi.hoisted(() => ({ renderDiagram: vi.fn() }));

vi.mock("../diagram-renderer", async (original) => ({
  ...await original<typeof import("../diagram-renderer")>(),
  renderDiagram: renderer.renderDiagram,
  diagramTheme: () => ({ dark: false, fontFamily: "sans-serif", colors: {} }),
}));

const pre = (className: unknown, text: string) => ({
  type: "element",
  tagName: "pre",
  children: [{ type: "element", tagName: "code", properties: { className }, children: [{ type: "text", value: text }] }],
});

const SOURCE = "flowchart TD\n  accTitle: Request path\n  A --> B";
const DRAWN = { svg: "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 120 80\" width=\"120\" height=\"80\"/>", width: 120, height: 80 };

/** A Mermaid block outside any message: a carried branch summary is drawn this way. */
const outsideMessage = (text: string) => render(
  <TextMessagePartProvider text={text}>
    <MessageMarkdown smooth={false} />
  </TextMessagePartProvider>,
);

const chunkFailure = () => new TypeError("Failed to fetch dynamically imported module: http://console.test/assets/diagram/flowchart-ab12.js");

let created: string[];
let revoked: string[];

beforeEach(() => {
  renderer.renderDiagram.mockReset();
  created = [];
  revoked = [];
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener: () => undefined, removeEventListener: () => undefined }));
  URL.createObjectURL = vi.fn(() => { const url = `blob:console.test/${created.length}`; created.push(url); return url; });
  URL.revokeObjectURL = vi.fn((url: string) => { revoked.push(url); });
});

afterEach(() => {
  vi.unstubAllGlobals();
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

  it("tells a renderer that could not load from source Mermaid could not read", () => {
    expect(diagramLoadFailed(chunkFailure())).toBe(true);
    expect(diagramLoadFailed(new TypeError("Importing a module script failed."))).toBe(true);
    expect(diagramLoadFailed(new Error("Extension failed to load", { cause: new TypeError("error loading dynamically imported module: x") }))).toBe(true);
    expect(diagramLoadFailed(Object.assign(new Error("Error at line 2, column 9: Expected a node id."), { code: "SYNTAX" }))).toBe(false);
    expect(diagramLoadFailed("nothing")).toBe(false);
  });

  it("offers Try again when the renderer cannot load, never the chunk address", async () => {
    renderer.renderDiagram.mockRejectedValueOnce(chunkFailure()).mockResolvedValueOnce(DRAWN);
    const view = outsideMessage(`\`\`\`mermaid\n${SOURCE}\n\`\`\``);
    await screen.findByText("Couldn't load the diagram renderer.");
    expect(view.container.textContent).not.toContain("assets/");
    expect(view.container.querySelector("pre code")?.textContent).toContain("A --> B");

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByRole("img", { name: "Request path" });
    expect(renderer.renderDiagram).toHaveBeenCalledTimes(2);
  });

  it("asks for a reload when a second try cannot load the renderer either", async () => {
    renderer.renderDiagram.mockRejectedValue(chunkFailure());
    outsideMessage(`\`\`\`mermaid\n${SOURCE}\n\`\`\``);
    await screen.findByText("Couldn't load the diagram renderer.");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByText("Couldn't load the diagram renderer. Reload the console to try again.");
  });

  it("keeps the syntax note for source Mermaid cannot read", async () => {
    renderer.renderDiagram.mockRejectedValue(new Error("Error at line 3, column 9: Expected a node id.\n3 |   A -->"));
    outsideMessage(`\`\`\`mermaid\n${SOURCE}\n\`\`\``);
    await screen.findByText("Couldn't draw this diagram: Error at line 3, column 9: Expected a node id.");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("opens a diagram outside a message in a viewer of its own", async () => {
    renderer.renderDiagram.mockResolvedValue(DRAWN);
    outsideMessage(`\`\`\`mermaid\n${SOURCE}\n\`\`\``);
    fireEvent.click(await screen.findByRole("button", { name: "View Request path" }));
    const viewer = await screen.findByRole("dialog");
    expect(viewer.querySelector("img")?.getAttribute("src")).toBe(created.at(-1));
  });

  it("revokes each image address with the drawing it showed", async () => {
    renderer.renderDiagram.mockResolvedValue(DRAWN);
    const view = outsideMessage(`\`\`\`mermaid\n${SOURCE}\n\`\`\``);
    await screen.findByRole("img", { name: "Request path" });
    expect(created).toHaveLength(1);
    expect(revoked).toEqual([]);
    act(() => view.unmount());
    await waitFor(() => expect(revoked).toEqual(created));
  });
});
