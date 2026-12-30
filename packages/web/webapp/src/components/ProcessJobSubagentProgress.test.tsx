import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { ProcessJobSubagentProgress as Progress } from "../types";
import { ProcessJobMetaLine, ProcessJobSubagentProgress } from "./ProcessJobSubagentProgress";

const directory = "/synthetic/worktrees/mono-agent/job-card-command-display";
const progress: Progress = {
  revision: 2, profile: "implementer", toolCalls: 3, failedCalls: 0,
  recent: [
    { id: "one", toolName: "Bash", argsSummary: `cd '${directory}' && pnpm test`, status: "running" },
    { id: "two", toolName: "Exec", argsSummary: "pnpm --dir packages/web test", workdir: "/synthetic/worktrees/other", status: "complete" },
    { id: "three", toolName: "Read", argsSummary: "/synthetic/src/file.ts", status: "running" },
  ],
};

describe("background agent job directory", () => {
  it("puts only the running command's directory in metadata and per-call tooltips", () => {
    const view = render(<><ProcessJobMetaLine progress={progress} status="running" />
      <ProcessJobSubagentProgress progress={progress} open /></>);
    const meta = view.container.querySelector(".process-job-live-meta")!;
    expect(meta.querySelector(".process-job-child-directory")?.textContent).toBe("job-card-command-display");
    expect(meta.querySelector(".process-job-child-directory")?.getAttribute("title")).toBe(directory);
    expect(meta.querySelector(".process-job-child-directory")?.getAttribute("aria-label")).toBe(`Directory: ${directory}`);
    // A running command's summary drops the leading cd (the directory stays in the tooltip); its input is shown as given.
    const bash = view.container.querySelector(".process-job-subagent-progress .activity-step")!;
    expect(bash.querySelector(".process-job-command-preview")!.textContent).toBe("pnpm test");
    expect(bash.querySelector(".activity-payload pre")!.textContent).toBe(`cd '${directory}' && pnpm test`);
    expect(bash.querySelector(".process-job-command-preview")!.getAttribute("title")).toBe(directory);
    expect(view.container.querySelector(".process-job-command-location")).toBeNull();
    expect(view.container.querySelector(".activity-step-summary")?.textContent).not.toContain("job-card-command-display");
  });

  it("uses the latest command with a directory after the running call settles and omits absent directories", () => {
    const settled: Progress = { ...progress, revision: 3,
      recent: progress.recent.map((call) => ({ ...call, status: "complete" as const })) };
    const view = render(<ProcessJobMetaLine progress={settled} status="complete" />);
    expect(view.container.querySelector(".process-job-child-directory")?.textContent).toBe("other");
    expect(view.container.querySelector(".process-job-child-directory")?.getAttribute("title"))
      .toBe("/synthetic/worktrees/other");
    view.rerender(<ProcessJobMetaLine progress={{ ...settled, recent: [settled.recent[2]!] }} status="complete" />);
    expect(view.container.querySelector(".process-job-child-directory")).toBeNull();
  });
});

describe("background agent thoughts", () => {
  const thought = (id: string, afterTools: number, status: "running" | "complete" = "complete") => ({ id, afterTools, revision: 1, text: `Weighing ${id}.`, status });
  const steps = (container: Element) => [...container.querySelector(".process-job-subagent-progress > .activity-steps")!.children].map((row) =>
    row.matches(".activity-row.is-thinking") ? `thought ${row.querySelector(".activity-row-summary")!.textContent}`
      : row.matches(".activity-step") ? row.querySelector(".activity-step-tool")!.textContent : row.textContent);

  it("places thoughts against the job's window, notes a cut once, and never counts them", () => {
    const windowed: Progress = { revision: 4, profile: "implementer", toolCalls: 5, failedCalls: 0, thoughtsTruncated: true,
      recent: [{ id: "c4", toolName: "Read", status: "complete" }, { id: "c5", toolName: "Read", status: "running", argsSummary: "notes/b.md" }],
      thoughts: [thought("gone", 2), thought("kept", 4), thought("live", 5, "running")] };
    const view = render(<><ProcessJobMetaLine progress={windowed} status="running" /><ProcessJobSubagentProgress progress={windowed} open /></>);
    expect(steps(view.container)).toEqual(["Showing the latest 2 of 5 calls.", "Earlier thoughts were not kept.", "Read", "thought Weighing kept.", "Read", "thought Weighing live."]);
    expect(view.container.querySelector(".process-job-live-meta")!.textContent).toContain("5 tools");
    expect(view.container.querySelectorAll<HTMLDetailsElement>("details.activity-row.is-thinking")[1]!.open).toBe(true);
    // A settled job has nothing still arriving.
    view.rerender(<ProcessJobSubagentProgress progress={windowed} open settled />);
    expect(view.container.querySelectorAll<HTMLDetailsElement>("details.activity-row.is-thinking")[1]!.open).toBe(false);
  });

  it("does not call a job that has only thought so far empty", () => {
    const thinking: Progress = { revision: 1, profile: "implementer", toolCalls: 0, failedCalls: 0, recent: [], thoughts: [thought("start", 0, "running")] };
    const view = render(<ProcessJobSubagentProgress progress={thinking} open />);
    expect(view.container.textContent).not.toMatch(/No tool calls/u);
    view.rerender(<ProcessJobSubagentProgress progress={{ ...thinking, thoughts: [] }} open />);
    expect(view.container.textContent).toContain("No tool calls yet.");
  });
});

describe("background agent host input", () => {
  it("summarizes rows and clusters by the primary value and keeps the original text expanded", () => {
    const shared: Progress = { revision: 1, profile: "implementer", toolCalls: 3, failedCalls: 0, recent: [
      { id: "g1", toolName: "Grep", argsSummary: "export class\npath=lib", status: "complete" },
      { id: "g2", toolName: "Grep", argsSummary: "import type\npath=src", status: "complete" },
      { id: "b", toolName: "Bash", argsSummary: "pnpm test\ntimeout=30000", status: "running" },
    ] };
    const view = render(<ProcessJobSubagentProgress progress={shared} open />);
    const [grep, bash] = [...view.container.querySelectorAll(".activity-step")];
    expect(grep!.querySelector(".activity-step-summary")!.textContent).toBe("export class, import type");
    expect(bash!.querySelector(".process-job-command-preview")!.textContent).toBe("pnpm test");
    expect(bash!.querySelector(".activity-payload pre")!.textContent).toBe("pnpm test\ntimeout=30000");
  });
});
