import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { DiffExcerpt, jobStep, stepDiff, stepInputText, StepMembers, stepOutputText, stepSummary, StepPreview, subagentCostText, type StepView } from "./subagent-step";

// Fictional steps; the same shapes the transcript and the job card receive from either harness.
const edit = (step: Partial<StepView>): StepView => ({ id: "e", toolName: "Edit", status: "complete", ...step });

describe("one step shape for every harness", () => {
  it("maps a job step: its summary as input, and its result preview only once it completed", () => {
    expect(jobStep({ id: "a", toolName: "Read", argsSummary: "notes/a.md", resultPreview: "# A", status: "complete", executionMs: 4, workdir: "/w" }))
      .toEqual({ id: "a", toolName: "Read", status: "complete", input: "notes/a.md", output: "# A", workdir: "/w", executionMs: 4 });
    expect(jobStep({ id: "b", toolName: "Bash", argsSummary: "pnpm test", resultPreview: "ok", status: "running" })).toEqual({ id: "b", toolName: "Bash", status: "running", input: "pnpm test" });
    expect(jobStep({ id: "c", toolName: "Activity", argsSummary: " ", status: "failed" })).toEqual({ id: "c", toolName: "Activity", status: "failed" });
  });

  it("reads an Edit's change from a native Edit's old and new text or the host's explicit excerpt, never from an output", () => {
    expect(stepDiff(edit({ input: { file_path: "a.ts", old_string: "one\ntwo", new_string: "three" } }))).toEqual({ removed: "one\ntwo", added: "three" });
    expect(stepDiff(edit({ input: { file_path: "a.ts", old_string: "", new_string: "new" } }))).toEqual({ added: "new" });
    expect(stepDiff(edit({ input: "a.ts", diffExcerpt: "- before\n+ after" }))).toEqual({ removed: "before", added: "after" });
    expect(stepDiff(edit({ input: "a.ts", diffExcerpt: "- first\n- second\n+ third" }))).toEqual({ removed: "first\nsecond", added: "third" });
    // Each line by its own mark: removed text that itself starts with "+ " stays removed.
    expect(stepDiff(edit({ diffExcerpt: "- intro\n- + item\n+ intro\n+ + item2" }))).toEqual({ removed: "intro\n+ item", added: "intro\n+ item2" });
    // A line with no mark is not a canonical excerpt.
    expect(stepDiff(edit({ diffExcerpt: "- first\nsecond\n+ third" }))).toBeUndefined();
    expect(stepDiff(edit({ diffExcerpt: "+ only added" }))).toEqual({ added: "only added" });
    expect(stepDiff(edit({ diffExcerpt: "- only removed" }))).toEqual({ removed: "only removed" });
    // Not a diff: an output (even one that starts like an excerpt), a failed edit, another tool, or an unchanged edit.
    expect(stepDiff(edit({ output: "The file was updated." }))).toBeUndefined();
    expect(stepDiff(edit({ input: "notes.md", output: "- Updated the heading\n+ Added a summary" }))).toBeUndefined();
    expect(stepDiff(edit({ status: "failed", diffExcerpt: "- a\n+ b" }))).toBeUndefined();
    expect(stepDiff({ id: "r", toolName: "Read", status: "complete", diffExcerpt: "- a\n+ b" })).toBeUndefined();
    expect(stepDiff(edit({ input: { old_string: "same", new_string: "same" } }))).toBeUndefined();
  });

  it("formats every harness's input and output as the same plain text", () => {
    const step = (toolName: string, input: unknown): StepView => ({ id: "s", toolName, status: "complete", input });
    // A native call's structured input and an Antigravity preview of it read the same.
    for (const [tool, native, shared, text] of [["Read", { file_path: "notes/a.md" }, "notes/a.md", "notes/a.md"], ["Grep", { pattern: "roundToDay" }, "roundToDay", "roundToDay"],
      ["Bash", { command: "pnpm test" }, "pnpm test", "pnpm test"], ["WebFetch", { url: "https://example.test/a" }, "https://example.test/a", "https://example.test/a"]] as const) {
      expect(stepInputText(step(tool, native))).toBe(text);
      expect(stepInputText(step(tool, shared))).toBe(text);
    }
    // Other arguments follow as compact key: value lines; a multi-line primary argument keeps its lines.
    expect(stepInputText(step("Grep", { pattern: "frost", path: "schedule", "-n": true, head_limit: 5 }))).toBe("schedule\npattern: frost\n-n: true\nhead_limit: 5");
    expect(stepInputText(step("Exec", { executable: "pnpm", args: ["test", "--", "frost"], timeout: 30 }))).toBe("pnpm test -- frost\ntimeout: 30");
    expect(stepInputText(step("Activity", { notes: "first\nsecond" }))).toBe("first\nsecond");
    // A command exactly as given: its leading cd (even against another workdir), quoted spacing and line breaks.
    const command = "cd '/repo/other' && printf 'a  b'\npwd";
    expect(stepInputText(step("Bash", { command, workdir: "/repo" }))).toBe(`${command}\nworkdir: /repo`);
    expect(stepInputText({ id: "s", toolName: "Bash", status: "complete", input: { command: "cd /w && pnpm test" }, workdir: "/w" })).toBe("cd /w && pnpm test");
    // Only the one-line summary normalizes it.
    expect(stepSummary(step("Bash", { command, workdir: "/repo" }))).toBe("printf 'a b' pwd");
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

  it("renders an excerpt whose removed text has a line starting with \"+ \" as two removed and two added lines", () => {
    const view = render(<StepPreview step={edit({ input: "list.md", diffExcerpt: "- intro\n- + item\n+ intro\n+ + item2" })} />);
    expect([...view.container.querySelectorAll(".activity-diff-line")].map((line) => [line.className.replace("activity-diff-line is-", ""), line.textContent]))
      .toEqual([["removed", "- intro\n"], ["removed", "- + item\n"], ["added", "+ intro\n"], ["added", "+ + item2\n"]]);
  });

  it("shows an Edit whose output is bullet prose as Output, not as a diff", () => {
    const view = render(<StepPreview step={edit({ input: "notes.md", output: "- Updated the heading\n+ Added a summary" })} />);
    expect([...view.container.querySelectorAll(".activity-payload > span")].map((label) => label.textContent)).toEqual(["Input", "Output"]);
    expect(view.container.querySelector(".activity-diff")).toBeNull();
    expect(view.container.querySelector("pre:last-of-type")!.textContent).toBe("- Updated the heading\n+ Added a summary");
  });

  it("expands each clustered member's full input: secondary arguments and line breaks kept, compact line alone only when it is all of it", () => {
    const grep = (id: string, pattern: string): StepView => ({ id, toolName: "Grep", status: "complete", input: { path: "src", pattern }, output: `${pattern} hit` });
    const view = render(<StepMembers steps={[grep("g1", "alpha"), grep("g2", "beta"),
      { id: "r1", toolName: "Read", status: "complete", input: { file_path: "a.md", offset: 10, limit: 5 } },
      { id: "b1", toolName: "Bash", status: "complete", input: { command: "pnpm test" }, output: "ok" }]} />);
    const members = [...view.container.querySelectorAll(".subagent-step-members > li")];
    const inputs = (member: Element) => [...member.querySelectorAll(".activity-payload")].flatMap((payload) => {
      const label = [...payload.children].find((child) => child.tagName === "SPAN" && child.textContent === "Input");
      return label === undefined ? [] : [label.nextElementSibling!.textContent];
    });
    expect(inputs(members[0]!)).toEqual(["src\npattern: alpha"]);
    expect(inputs(members[1]!)).toEqual(["src\npattern: beta"]);
    expect(inputs(members[2]!)).toEqual(["a.md\noffset: 10\nlimit: 5"]);
    // The compact head already is the whole command: no second copy.
    expect(inputs(members[3]!)).toEqual([]);
    expect(members[3]!.querySelector(".subagent-step-member-input")!.textContent).toBe("pnpm test");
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
