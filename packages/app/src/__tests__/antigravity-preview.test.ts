import { describe, expect, it } from "vitest";
import { AntigravityPreviews, ToolPreview } from "../subagents/antigravity-preview.js";

const path = "lib/orbits.py";
const turn = () => new AntigravityPreviews(["hidden value one", "hidden value two"], ["Private fixture instructions"]);
const edit = (oldText: string, newText: string) => {
  const previews = turn();
  const tool = new ToolPreview("edit");
  previews.update(tool, { content: [{ type: "diff", path, oldText, newText }] });
  return previews.finish(tool);
};

describe("Antigravity preview filtering", () => {
  it("keeps ordinary code with an indented standalone control label", () => {
    const previews = turn();
    const tool = new ToolPreview("read");
    previews.update(tool, { rawInput: { path } });
    previews.update(tool, { rawOutput: "def direction(near):\n    if near:\n        return 1\n    else:\n        return 2" });
    expect(previews.finish(tool)).toEqual({ argsSummary: path, resultPreview: "def direction(near): if near: return 1 else: return 2" });
  });

  it("keeps just the safe input if output is private or oversized, never a stale or alternate result", () => {
    for (const rawOutput of ["X-Private: withheld", "else: withheld", "Private fixture instructions", "oversized".repeat(2_000)]) {
      const previews = turn();
      const tool = new ToolPreview("read");
      previews.update(tool, { rawInput: { path }, rawOutput: "earlier excerpt" });
      previews.update(tool, { rawOutput, content: [{ type: "content", content: { type: "text", text: "alternative excerpt" } }] });
      expect(previews.finish(tool)).toEqual({ argsSummary: path });
    }
  });

  it("still withholds both sides for private inputs, sensitive targets, conflicting kinds and denial evidence", () => {
    for (const update of [
      { rawInput: { path: ".env" } }, { locations: [{ path: "test/.ssh/id_rsa" }] }, { kind: "think" },
      { rawInput: { path: "Private fixture instructions" } }, { rawInput: { path: "oversized".repeat(2_000) } },
      { rawOutput: "permission denied" }, { rawOutput: "access denied" }, { rawOutput: "unauthorized" },
    ]) {
      const previews = turn();
      const tool = new ToolPreview("read");
      previews.update(tool, { rawInput: { path }, rawOutput: "earlier excerpt" });
      previews.update(tool, update);
      expect(previews.finish(tool)).toBeUndefined();
    }
    const previews = turn();
    const tool = new ToolPreview("edit");
    previews.update(tool, { rawInput: { path }, content: [{ type: "diff", path: ".env", oldText: "one", newText: "two" }] });
    expect(previews.finish(tool)).toBeUndefined();
  });

  it("does not charge rejected over-limit fields against later small tools", () => {
    const previews = turn();
    for (let index = 0; index < 2; index++) {
      const tool = new ToolPreview("read");
      previews.update(tool, { rawInput: { path }, rawOutput: "orbit ".repeat(30_000) });
      previews.finish(tool);
    }
    const later = new ToolPreview("read");
    previews.update(later, { rawInput: { path: "map.md" }, rawOutput: "north" });
    expect(previews.finish(later)).toEqual({ argsSummary: "map.md", resultPreview: "north" });
  });

  it("still charges in-limit updates against the shared scan ceiling", () => {
    const previews = turn();
    const tool = new ToolPreview("read");
    for (let index = 0; index < 16; index++) previews.update(tool, { rawOutput: "map ".repeat(4096) });
    const later = new ToolPreview("read");
    previews.update(later, { rawInput: { path }, rawOutput: "north" });
    expect(previews.finish(later)).toBeUndefined();
  });

  it("can spend the remaining output budget on a safe path without a partial result", () => {
    const previews = turn();
    const rawOutput = "map ".repeat(128).trim(); // 511 bytes per completion, leaving 128 bytes.
    for (let index = 0; index < 128; index++) {
      const tool = new ToolPreview("read");
      previews.update(tool, { rawOutput });
      expect(previews.finish(tool)?.resultPreview).toBe(rawOutput);
    }
    const last = new ToolPreview("read");
    previews.update(last, { rawInput: { path }, rawOutput });
    expect(previews.finish(last)).toEqual({ argsSummary: path });
  });

  it("shows a real change past a long common prefix only after full filtering", () => {
    const prefix = "unchanged content\n".repeat(50);
    const result = edit(`${prefix}old hidden value one`, `${prefix}new hidden value two`);
    expect(result?.argsSummary).toBe(path);
    expect(result?.resultPreview).toMatch(/^- .*old .*\n\+ .*new /u);
    expect(result?.resultPreview).not.toContain("hidden");
    expect(edit(`${prefix}hidden value one`, `${prefix}hidden value two`)).toEqual({ argsSummary: path });
    expect(edit(`${prefix}old`, `${prefix}new\nX-Private: withheld`)).toEqual({ argsSummary: path });
    const unbroken = "🧭".repeat(100);
    expect(edit(`${unbroken}old`, `${unbroken}new`)).toEqual({ argsSummary: path });
  });
});
