import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { DiffExcerpt, jobStep, stepDiff, stepInputText, stepOutputText, stepSummary, StepPreview, subagentCostText, type StepView } from "./subagent-step";

// Fictional steps; the same shapes the transcript and the job card receive from either harness.
const edit = (step: Partial<StepView>): StepView => ({ id: "e", toolName: "Edit", status: "complete", ...step });

describe("one step shape for every harness", () => {
  it("maps a job step: its summary as input, and its result preview only once it completed", () => {
    expect(jobStep({ id: "a", toolName: "Read", argsSummary: "notes/a.md", resultPreview: "# A", status: "complete", executionMs: 4, workdir: "/w" }))
      .toEqual({ id: "a", toolName: "Read", status: "complete", input: "notes/a.md", output: "# A", workdir: "/w", executionMs: 4 });
    expect(jobStep({ id: "b", toolName: "Bash", argsSummary: "pnpm test", resultPreview: "ok", status: "running" })).toEqual({ id: "b", toolName: "Bash", status: "running", input: "pnpm test" });
    expect(jobStep({ id: "c", toolName: "Activity", argsSummary: " ", status: "failed" })).toEqual({ id: "c", toolName: "Activity", status: "failed" });
  });

  it("reads an Edit's change from a native Edit's old and new text or a shared excerpt, and nothing else", () => {
    expect(stepDiff(edit({ input: { file_path: "a.ts", old_string: "one\ntwo", new_string: "three" } }))).toEqual({ removed: "one\ntwo", added: "three" });
    expect(stepDiff(edit({ input: { file_path: "a.ts", old_string: "", new_string: "new" } }))).toEqual({ added: "new" });
    expect(stepDiff(edit({ input: "a.ts", output: "- before\n+ after" }))).toEqual({ removed: "before", added: "after" });
    expect(stepDiff(edit({ input: "a.ts", output: "- first\nsecond\n+ third" }))).toEqual({ removed: "first\nsecond", added: "third" });
    expect(stepDiff(edit({ output: "+ only added" }))).toEqual({ added: "only added" });
    expect(stepDiff(edit({ output: "- only removed" }))).toEqual({ removed: "only removed" });
    // Not a diff: plain output, a failed edit, another tool, or an unchanged edit.
    expect(stepDiff(edit({ output: "The file was updated." }))).toBeUndefined();
    expect(stepDiff(edit({ status: "failed", output: "- a\n+ b" }))).toBeUndefined();
    expect(stepDiff({ id: "r", toolName: "Read", status: "complete", output: "- a\n+ b" })).toBeUndefined();
    expect(stepDiff(edit({ input: { old_string: "same", new_string: "same" } }))).toBeUndefined();
  });

  it("formats every harness's input and output as the same plain text", () => {
    const step = (toolName: string, input: unknown): StepView => ({ id: "s", toolName, status: "complete", input });
    // A native call's structured input and an Antigravity preview of it read the same.
    for (const [tool, native, shared, text] of [["Read", { file_path: "notes/a.md" }, "notes/a.md", "notes/a.md"], ["Grep", { pattern: "roundToDay" }, "roundToDay", "roundToDay"],
      ["Bash", { command: "cd '/w' && pnpm test" }, "cd '/w' && pnpm test", "pnpm test"], ["WebFetch", { url: "https://example.test/a" }, "https://example.test/a", "https://example.test/a"]] as const) {
      expect(stepInputText(step(tool, native))).toBe(text);
      expect(stepInputText(step(tool, shared))).toBe(text);
    }
    // Other arguments follow as compact key: value lines; a multi-line primary argument keeps its lines.
    expect(stepInputText(step("Grep", { pattern: "frost", path: "schedule", "-n": true, head_limit: 5 }))).toBe("schedule\npattern: frost\n-n: true\nhead_limit: 5");
    expect(stepInputText(step("Exec", { executable: "pnpm", args: ["test", "--", "frost"], timeout: 30 }))).toBe("pnpm test -- frost\ntimeout: 30");
    expect(stepInputText(step("Activity", { notes: "first\nsecond" }))).toBe("first\nsecond");
    expect(stepInputText(step("Read", undefined))).toBeUndefined();
    // Outputs: a string as written (real newlines, no quotes), text blocks joined, anything else as JSON.
    expect(stepOutputText("Tests  7 passed\nDone")).toBe("Tests  7 passed\nDone");
    expect(stepOutputText([{ type: "text", text: "one" }, { type: "text", text: "two" }])).toBe("one\ntwo");
    expect(stepOutputText({ ok: true })).toBe("{\n  \"ok\": true\n}");
    expect(stepOutputText("  ")).toBeUndefined();
    // A failed native step's text is its error.
    const failed = render(<StepPreview step={{ id: "f", toolName: "Bash", status: "failed", input: { command: "pnpm test" }, output: "exit 1" }} />);
    expect([...failed.container.querySelectorAll(".activity-payload > span")].map((label) => label.textContent)).toEqual(["Input", "Error"]);
  });

  it("renders a diff as marked text lines, never as markup", () => {
    const view = render(<DiffExcerpt diff={{ removed: "<b>old</b>\nkept", added: "new" }} />);
    expect([...view.container.querySelectorAll(".activity-diff-line")].map((line) => [line.className, line.textContent]))
      .toEqual([["activity-diff-line is-removed", "- <b>old</b>\n"], ["activity-diff-line is-removed", "- kept\n"], ["activity-diff-line is-added", "+ new\n"]]);
    expect(view.container.querySelector("b")).toBeNull();
  });

  it("summarises a step by its input, else its output's first line, and says when nothing was shared", () => {
    expect(stepSummary({ id: "s", toolName: "Bash", status: "complete", input: "cd '/w' && pnpm test" })).toBe("pnpm test");
    expect(stepSummary({ id: "s", toolName: "Grep", status: "complete", output: "\n a.ts:1: x\nmore" })).toBe("a.ts:1: x");
    const view = render(<StepPreview step={{ id: "s", toolName: "Activity", status: "failed" }} />);
    expect(view.container.textContent).toBe("No preview is shared for a failed step.");
  });
});

describe("subagent cost", () => {
  it("shows a measured zero, a known part of an unknown total as a minimum, an unknown total as unknown, and nothing when nothing was measured", () => {
    expect(subagentCostText(0)).toEqual({ text: "$0.00", spoken: "$0.00" });
    expect(subagentCostText(0.18)).toEqual({ text: "$0.18", spoken: "$0.18" });
    expect(subagentCostText(null, 0.04)).toEqual({ text: "$0.04+", spoken: "at least $0.04, some cost unknown" });
    expect(subagentCostText(null)).toEqual({ text: "cost unknown", spoken: "cost unknown" });
    expect(subagentCostText(null, 0)).toEqual({ text: "cost unknown", spoken: "cost unknown" });
    expect(subagentCostText(undefined)).toBeUndefined();
    expect(subagentCostText(0.27, undefined, "so far")?.text).toBe("$0.27 so far");
  });
});

describe("no Antigravity-only step renderer remains", () => {
  const sources = import.meta.glob(["/src/**/*.{ts,tsx,css}", "!/src/**/*.test.{ts,tsx}", "!/src/test/**"], { query: "?raw", import: "default", eager: true }) as Record<string, string>;
  it("has one step renderer and no provider pill on subagent cards", () => {
    expect(Object.keys(sources).length).toBeGreaterThan(100);
    for (const [path, text] of Object.entries(sources)) {
      expect(text, path).not.toMatch(/ExternalToolPreview|ExternalToolPayload|ExternalToolGroup|external-tool-step|process-job-runner|ANTIGRAVITY_RUNNER_TITLE|is-external/u);
    }
    for (const card of ["/src/components/Subagent.tsx", "/src/components/ProcessJobSubagentProgress.tsx", "/src/components/subagent-step.tsx"]) {
      expect(sources[card], card).toBeDefined();
      // No provider word on a card, and no step renderer chosen by harness: the runner only reaches the route
      // resolver (the model's verified name) and the role-turn check.
      expect(sources[card], card).not.toMatch(/Antigravity|runner === "antigravity-cli" \?\s*</u);
    }
    expect(sources["/src/components/subagent-step.tsx"]).not.toMatch(/runner|antigravity/iu);
  });
});
