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

  const note = { type: "content", content: { type: "text", text: "orbit report" } };
  const diff = { type: "diff", path, oldText: "north", newText: "east" };
  const privatePath = "fixtures/.env";
  it.each([
    ["secondary location", "read", { locations: [{ path }, { path: privatePath }] }],
    ["location alias", "read", { locations: [{ path, TargetFile: privatePath }] }],
    ["output target echo", "read", { rawOutput: { path: privatePath, text: "orbit report" } }],
    ["diff alias", "edit", { content: [{ ...diff, absolutePath: privatePath }] }],
    ["secondary file alias", "edit", { rawInput: { path, TargetFile: privatePath } }],
    ["hidden input", "read", { rawInput: { annotations: { audience: ["assistant"] }, path: privatePath } }],
    ["unrecognized wrapper", "edit", { rawInput: { type: "other", filePath: privatePath } }],
    ["search path", "search", { rawInput: { query: "orbit", SearchPath: privatePath } }],
    ["search file alias", "search", { rawInput: { Query: "orbit", file_path: privatePath } }],
    ["secondary command", "execute", { rawInput: { command: "echo orbit", CommandLine: "cat fixtures/.env" } }],
    ["secondary URL", "fetch", { rawInput: { url: "https://example.test/", URL: "https://example.test/orbit?private" } }],
    ["diff after text", "edit", { content: [note, { ...diff, path: privatePath }] }],
    ["diff after diff", "edit", { content: [diff, { ...diff, path: privatePath }] }],
    ["diff on another kind", "read", { content: [{ ...diff, path: privatePath }] }],
    ["uncheckable alias", "edit", { rawInput: { path, TargetFile: [privatePath] } }],
  ] as const)("withholds the whole call for a private or uncheckable %s", (_label, kind, update) => {
    const previews = turn();
    const tool = new ToolPreview(kind);
    previews.update(tool, { rawOutput: "earlier excerpt" });
    previews.update(tool, update);
    previews.update(tool, { locations: [{ path }], rawOutput: "later excerpt", content: [note] });
    expect(previews.finish(tool)).toBeUndefined();
  });

  it("does not forget private targets that arrived before the kind", () => {
    const previews = turn();
    const tool = new ToolPreview("tool");
    previews.update(tool, { rawInput: { path: privatePath } });
    previews.update(tool, { kind: "read", rawInput: { path }, rawOutput: "orbit report" });
    expect(previews.finish(tool)).toBeUndefined();
  });

  it("marks only canonical edit content as a diff, never bullet prose, raw output or replaced content", () => {
    const previews = turn();
    const text = "- Revised the lunar map";
    for (const update of [{ rawOutput: text }, { content: [{ type: "content", content: { type: "text", text } }] }]) {
      const tool = new ToolPreview("edit");
      previews.update(tool, { rawInput: { path }, content: [diff] });
      previews.update(tool, update);
      expect(previews.finish(tool)).toEqual({ argsSummary: path, resultPreview: text });
    }
  });

  it("preserves display priority and independent output filtering on safe multi-target calls", () => {
    const previews = turn();
    const search = new ToolPreview("search");
    previews.update(search, { rawInput: { SearchPath: "docs", query: "orbit", path }, rawOutput: "two matches" });
    expect(previews.finish(search)).toEqual({ argsSummary: "orbit", resultPreview: "two matches" });
    const edit = new ToolPreview("edit");
    previews.update(edit, { locations: [{ path, line: 8 }, { path: "map.md" }], content: [note, diff] });
    expect(previews.finish(edit)).toEqual({ argsSummary: `${path}:8`, resultPreview: "orbit report" });
    const read = new ToolPreview("read");
    previews.update(read, { rawInput: { TargetFile: "map.md", path }, rawOutput: "X-Private: withheld" });
    expect(previews.finish(read)).toEqual({ argsSummary: path });
  });

  it("fails closed on over-limit collections and repeated targets without disabling the next call", () => {
    const previews = turn();
    for (const change of [{ locations: Array(9).fill({ path }) }, { content: Array(9).fill(note) }]) {
      const tool = new ToolPreview("edit");
      previews.update(tool, { rawInput: { path }, rawOutput: "early result" });
      previews.update(tool, change);
      expect(previews.finish(tool)).toBeUndefined();
    }
    const many = new ToolPreview("read");
    for (let i = 0; i < 256; i++) previews.update(many, { locations: [{ path }] });
    expect(previews.finish(many)).toBeUndefined();
    const later = new ToolPreview("edit");
    previews.update(later, { locations: Array(8).fill({ path }), content: Array(8).fill(diff) });
    expect(previews.finish(later)).toEqual({ argsSummary: path, diffExcerpt: "- north\n+ east" });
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

  it("marks every removed and added line, even when the file contains signed list items", () => {
    expect(edit("map\n+ moon", "map\n+ moons")).toEqual({ argsSummary: path, diffExcerpt: "- map\n- + moon\n+ map\n+ + moons" });
    expect(edit("sky\r\n\r\n- day", "sky\r+ night")?.diffExcerpt).toBe("- sky\n- \n- - day\n+ sky\n+ + night");
    expect(edit("", "sky\n- day")?.diffExcerpt).toBe("+ sky\n+ - day");
    expect(edit("sky\n- day", "")?.diffExcerpt).toBe("- sky\n- - day");
  });

  it("counts line markers in the byte budget and never emits a partial line or a partial pair", () => {
    const old = "🌊".repeat(60), next = "🌙".repeat(60);
    const result = edit(`${old}\nabc\nlonger`, `${next}\nxyz\nlonger`);
    expect(result?.diffExcerpt).toBe(`- ${old}\n- abc\n+ ${next}\n+ xyz`);
    expect(Buffer.byteLength(result!.diffExcerpt!)).toBeLessThanOrEqual(512);
    expect(edit("🌊".repeat(70), "shore")).toEqual({ argsSummary: path });
    expect(edit("first\nhidden value\none", "second")).toEqual({ argsSummary: path });
    expect(edit("first\u2028X-Private: withheld", "second")).toEqual({ argsSummary: path });
  });

  it("keeps a late MCP-labelled edit's safe target and output as plain activity", () => {
    const previews = turn();
    const tool = new ToolPreview("edit");
    previews.update(tool, { content: [diff] });
    previews.update(tool, { title: "mcp__orbit" });
    expect(tool.stepName()).toBe("Activity");
    expect(previews.finish(tool)).toEqual({ argsSummary: path, resultPreview: "- north\n+ east" });
  });

  it("shows a real change past a long common prefix only after full filtering", () => {
    const prefix = "unchanged content\n".repeat(50);
    const result = edit(`${prefix}old hidden value one`, `${prefix}new hidden value two`);
    expect(result?.argsSummary).toBe(path);
    expect(result?.diffExcerpt).toMatch(/^- .*old .*\n\+ .*new /u);
    expect(result?.diffExcerpt).not.toContain("hidden");
    expect(edit(`${prefix}hidden value one`, `${prefix}hidden value two`)).toEqual({ argsSummary: path });
    expect(edit(`${prefix}old`, `${prefix}new\nX-Private: withheld`)).toEqual({ argsSummary: path });
    const unbroken = "🧭".repeat(100);
    expect(edit(`${unbroken}old`, `${unbroken}new`)).toEqual({ argsSummary: path });
  });
});
