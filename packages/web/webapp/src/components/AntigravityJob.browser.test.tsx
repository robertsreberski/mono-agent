import type { ComponentProps } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { commands, page } from "@vitest/browser/context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { backgroundSubagentJob } from "../test/background-subagent-fixtures";
import type { ProcessJobProjection } from "../types";
import "../styles.css";

vi.mock("../api", async (importOriginal) => ({
  ...await importOriginal<typeof import("../api")>(),
  api: { threadJob: vi.fn() },
}));

import { api } from "../api";
import { ProcessJobPart } from "./ProcessJob";
import { SubagentPart } from "./Subagent";
import { ToolFallback } from "./Messages";

declare module "@vitest/browser/context" {
  interface BrowserCommands { emulateColorScheme(colorScheme: "light" | "dark" | null): Promise<void> }
}

/** Opt-in evidence: `VITE_ANTIGRAVITY_JOB_SHOTS=<absolute dir>` writes the card shots. Synthetic data only. */
const shotDirectory = import.meta.env.VITE_ANTIGRAVITY_JOB_SHOTS as string | undefined;
const capture = async (name: string, element: Element): Promise<void> => {
  if (!shotDirectory) return;
  await page.elementLocator(element).screenshot({ path: `${shotDirectory}/${name}.png` });
};

type ProcessJobProps = Parameters<typeof ProcessJobPart>[0];
const dock = (job: ProcessJobProjection) => (
  <section className="process-job-stack"><div className="process-job-stack-body"><div className="process-job-stack-list"><div className="process-job-stack-item">
    <ProcessJobPart {...({ data: { job } } as unknown as ProcessJobProps)} />
  </div></div></div></section>
);

/** The same background subagent card, from a child that ran in Antigravity. */
function antigravityJob(finished: boolean, state?: ProcessJobProjection["state"]): ProcessJobProjection {
  const job = backgroundSubagentJob(finished) as Extract<ProcessJobProjection, { kind: "internal" }>;
  const progress = job.subagentProgress!;
  const startedAt = new Date(Date.now() - 12 * 60_000).toISOString();
  return { ...job, ...(state === undefined ? {} : { state }), summary: "Fictional Antigravity build",
    ...(finished ? {} : { timestamps: { ...job.timestamps, admittedAt: startedAt, startedAt } }),
    subagentProgress: { ...progress, profile: "gemini-builder", runner: "antigravity-cli" as const,
      route: { requested: { model: "example-model-1", effort: "high" }, ...(finished ? { disposition: "unknown" as const } : {}) },
      recent: progress.recent.slice(0, 4).map((call, index) => ({ id: call.id, toolName: ["view_file", "run_command", "write_to_file", "view_file"][index]!, status: call.status === "failed" ? "failed" as const : finished ? "complete" as const : call.status })),
      toolCalls: 4, failedCalls: 0,
      ...(finished ? { costUsd: 0.0021, pricedAs: "google:gemini-2.5-flash", usage: { input: 600, output: 300, cacheRead: 400, cacheWrite: 0, reasoning: 200 } } : {}) } };
}

beforeEach(async () => {
  vi.mocked(api.threadJob).mockImplementation(() => new Promise(() => undefined));
  await commands.emulateColorScheme("light");
});
afterEach(async () => { cleanup(); await commands.emulateColorScheme(null); vi.restoreAllMocks(); });

describe("an Antigravity background subagent in the existing job card", () => {
  it.each([
    { name: "desktop", width: 1_440, height: 1_000 },
    { name: "mobile", width: 390, height: 844 },
  ])("labels the runner, shows its named steps and an estimated cost on $name", async ({ name, width, height }) => {
    await page.viewport(width, height);
    const view = render(dock(antigravityJob(false)));
    const card = screen.getByRole("group", { name: /background job running/u });
    card.setAttribute("open", "");
    await expect.element(page.getByText("Antigravity", { exact: true }).first()).toBeVisible();
    expect(view.container.querySelector(".process-job-runner")?.textContent).toBe("Antigravity");
    expect(view.container.textContent).not.toMatch(/Antigravity CLI/u);
    expect(view.container.textContent).toContain("gemini-builder");
    expect(view.container.textContent).not.toContain("secret");
    await capture(`antigravity-job-running-${name}`, view.container.querySelector(".process-job-stack")!);

    cleanup();
    const done = render(dock(antigravityJob(true)));
    screen.getByRole("group", { name: /background job succeeded/u }).setAttribute("open", "");
    const cost = done.container.querySelector("[title^='Estimated from reported tokens at google:gemini-2.5-flash rates']");
    expect(cost).not.toBeNull();
    expect(done.container.querySelector(".process-job-runner")?.textContent).toBe("Antigravity");
    await capture(`antigravity-job-settled-${name}`, done.container.querySelector(".process-job-stack")!);
  });

  it("keeps the real terminal statuses and never claims zero tools for unnamed steps", () => {
    for (const state of ["failed", "cancelled", "interrupted"] as const) {
      cleanup();
      const view = render(dock({ ...antigravityJob(true, state), subagentProgress: { ...(antigravityJob(true) as Extract<ProcessJobProjection, { kind: "internal" }>).subagentProgress!, toolCalls: 0, failedCalls: 0, recent: [] } } as unknown as ProcessJobProjection));
      expect(screen.getByRole("group", { name: new RegExp(`background job ${state}`, "u") })).toBeInTheDocument();
      expect(view.container.querySelector(".process-job-live-meta")?.textContent ?? "").not.toMatch(/0 tools/u);
    }
  });

  it.each([
    { name: "desktop", width: 1_440, height: 1_000 },
    { name: "mobile", width: 390, height: 844 },
  ])("alternates one role's turns between Antigravity and native with the native route badge, one model and effort, and only the Antigravity badge added, on $name", async ({ name, width, height }) => {
    await page.viewport(width, height);
    const base = antigravityJob(true) as Extract<ProcessJobProjection, { kind: "internal" }>;
    const turn = (jobId: string, alias: string, fresh: boolean, external: boolean, model: string, effort: string) => {
      const route = { requested: { model, effort }, disposition: "unknown" as const };
      const recent = base.subagentProgress!.recent.slice(0, 2).map((call, i) => ({ ...call,
        toolName: (external ? ["view_file", "list_dir"] : ["Read", "Glob"])[i]! }));
      return { ...base, jobId, tool: jobId === "job-1" ? "Agent" : "AgentManage", summary: `Review the fixture · turn ${jobId.slice(-1)}`,
        subagentProgress: { profile: "mixed-reviewer", revision: 3, label: "spoof · same source", route, recent, toolCalls: 2, failedCalls: 0,
          roleTurn: { alias, fresh, source: external ? "antigravity-cli" as const : "native" as const }, answerHead: "The empty case is covered.",
          ...(external ? { runner: "antigravity-cli" as const, pricedAs: "google:gemini-4-hydrogen", costUsd: 0.00318, usage: base.subagentProgress!.usage! }
            : { costUsd: null }) } } satisfies ProcessJobProjection;
    };
    const jobs = [turn("job-1", "local-review", true, false, "morgan:fast", "high"), turn("job-2", "external-review", true, true, "gemini-4-hydrogen-low", "low"),
      turn("job-3", "external-review", false, true, "gemini-4-hydrogen-high", "high"), turn("job-4", "local-review", true, false, "morgan:fast", "high")];
    const view = render(<section className="process-job-stack"><div className="process-job-stack-body"><div className="process-job-stack-list">
      {jobs.map((job) => <div key={job.jobId} className="process-job-stack-item"><ProcessJobPart {...({ data: { job } } as unknown as ProcessJobProps)} /></div>)}
    </div></div></section>);
    for (const card of screen.getAllByRole("group", { name: /background job/u })) card.setAttribute("open", "");
    const lines = [...view.container.querySelectorAll(".process-job-live-meta")];
    expect(lines).toHaveLength(4);
    // Each job keeps its own trusted source: only Antigravity turns carry the runner badge, and every turn the same route badge.
    expect(lines.map((line) => line.querySelector(".process-job-runner")?.textContent ?? null)).toEqual([null, "Antigravity", "Antigravity", null]);
    expect(lines.map((line) => line.querySelectorAll(".route-badge").length)).toEqual([1, 1, 1, 1]);
    // Native and external read the same: profile, (Antigravity), route, normal counts. No alias or session chip, no repeated model.
    const shape = (line: Element) => [...line.children].filter((child) => !child.classList.contains("process-job-meta-separator"))
      .map((child) => child.classList.contains("route-badge") ? "route" : child.classList.contains("process-job-runner") ? "runner" : child.classList.contains("process-job-child-profile") ? "profile" : /cost|\$/u.test(child.textContent ?? "") ? "cost" : child.textContent);
    expect(lines.map(shape)).toEqual([["profile", "route", "2 tools", "cost"], ["profile", "runner", "route", "2 tools", "cost"], ["profile", "runner", "route", "2 tools", "cost"], ["profile", "route", "2 tools", "cost"]]);
    expect(view.container.querySelectorAll(".subagent-turn")).toHaveLength(0);
    for (const line of lines) expect(line.textContent).not.toMatch(/local-review|external-review|fresh session|same source|spoof/u);
    // Each route names its own model once; the alias and session boundary wait in its tooltip.
    for (const line of lines) {
      const model = line.querySelector(".route-badge-model")!.textContent!;
      expect(line.textContent!.split(model)).toHaveLength(2);
    }
    expect(lines[0]!.querySelector(".route-badge")!.getAttribute("title")).toMatch(/Model choice local-review selected for a fresh session/u);
    expect(lines[2]!.querySelector(".route-badge")!.getAttribute("title")).toMatch(/Model choice external-review selected on the same source\. Earlier conversation and tool results may be available/u);
    expect(lines[1]!.querySelector(".process-job-runner")!.getAttribute("title")).toMatch(/^Selected Antigravity/u);
    for (const scheme of ["light", "dark"] as const) {
      await commands.emulateColorScheme(scheme);
      for (const [index, line] of lines.entries()) {
        const card = line.closest(".process-job-card")!;
        card.scrollIntoView({ block: "start" });
        expect(line.scrollWidth).toBeLessThanOrEqual(line.clientWidth + 1);
        expect(line.querySelector("[title*='gemini-4-hydrogen rates']") !== null).toBe(index === 1 || index === 2);
        expect(card.getBoundingClientRect().height).toBeLessThanOrEqual(card.closest(".process-job-stack-body")!.clientHeight);
        // One frame per expanded job, not a crop of the stack's scrollport.
        await capture(`roles-${name}-${scheme}-job-${String(index + 1)}`, card);
      }
    }
  });

  it.each([{ name: "desktop", width: 1440 }, { name: "mobile", width: 390 }])("heads a role's transcript turn like a native one and never shows the parent's switch stamp on $name", async ({ name, width }) => {
    await page.viewport(width, 900);
    const view = render(<SubagentPart {...({ data: { type: "subagent", toolCallId: "call-2", name: "mixed-reviewer", roleTurn: { alias: "external-review", source: "antigravity-cli", fresh: true }, status: "complete", runner: "antigravity-cli",
      args: { id: "review", model: "external-review", message: "Check the empty case.", handoff: { from: "7f3a".repeat(16), decisions: [], completed: [], remaining: ["Check the empty case."] } },
      result: `switchStamp: ${"9c1e".repeat(16)}\n<subagent: mixed-reviewer · instance review · turn 2 · external-review · fresh session · ok> Checked.`,
      attribution: { requested: { model: "gemini-4-hydrogen-low", effort: "low" }, disposition: "unknown", transitions: [], retries: [] }, calls: [] } } as unknown as ComponentProps<typeof SubagentPart>)} />);
    expect(view.container.querySelector(".process-job-runner")?.textContent).toBe("Antigravity");
    expect(view.container.querySelectorAll(".subagent-turn")).toHaveLength(0);
    const head = view.container.querySelector<HTMLElement>(".activity-row-badge")!;
    expect(head.querySelectorAll(".route-badge")).toHaveLength(1);
    expect(head.textContent).not.toMatch(/external-review|fresh session|same source/u);
    expect(head.querySelector(".route-badge")!.getAttribute("title")).toMatch(/Model choice external-review selected for a fresh session/u);
    // The label names the turn, not the task.
    expect(view.container.querySelector(".subagent-profile")).toBeNull();
    for (const detail of view.container.querySelectorAll("details")) detail.setAttribute("open", "");
    expect(head.scrollWidth).toBeLessThanOrEqual(head.clientWidth + 1);
    expect(view.container.querySelector(".activity-payload")?.textContent).toContain("Checked.");
    expect(view.container.textContent).not.toMatch(/7f3a7f3a|9c1e9c1e|Check the empty case|0 tools/u);
    await capture(`roles-transcript-${name}`, view.container);
    await commands.emulateColorScheme("dark");
    await capture(`roles-transcript-${name}-dark`, view.container);
  });

  it("keeps queued and cancelled admission evidence across refresh without claiming the queued turn ran", async () => {
    await page.viewport(390, 844);
    const base = backgroundSubagentJob(false, "AgentManage");
    const roleTurn = { alias: "remote", fresh: true, source: "antigravity-cli" as const };
    const progress = { revision: 1, profile: "mixed-reviewer", runner: "antigravity-cli" as const, toolCalls: 0, failedCalls: 0, recent: [] };
    const queued = { ...base, state: "queued" as const, subagentProgress: { ...progress, roleTurn },
      timestamps: { ...base.timestamps, startedAt: null, runtimeDeadlineAt: null } };
    const view = render(dock(queued));
    const check = () => {
      // No route yet: the selection's evidence waits in the trusted Antigravity badge's tooltip, never as a visible chip.
      const runner = view.container.querySelector(".process-job-runner")!;
      expect(runner.textContent).toBe("Antigravity");
      expect(runner.getAttribute("title")).toMatch(/^Selected Antigravity.*Model choice remote selected for a fresh session/u);
      expect(view.container.querySelectorAll(".subagent-turn, .route-badge")).toHaveLength(0);
      expect(view.container.querySelector(".process-job-live-meta")!.textContent).not.toMatch(/tools|\$|ran|saw|stayed available|remote/u);
    };
    check();
    view.rerender(dock({ ...queued, state: "cancelled", cancelRequested: true, subagentProgress: { ...progress, revision: 2 } }));
    await expect.element(page.getByRole("group", { name: /background job cancelled/u })).toBeInTheDocument();
    check();
    cleanup();
    const restored = render(dock({ ...queued, state: "cancelled", cancelRequested: true }));
    expect(restored.container.querySelector(".process-job-runner")!.getAttribute("title")).toMatch(/Model choice remote selected for a fresh session/u);
  });

  it("never promotes an exact legacy label, title, raw argument or report into a role note", () => {
    const label = "local-review · fresh session";
    const base = antigravityJob(true) as Extract<ProcessJobProjection, { kind: "internal" }>;
    const legacy = { ...base, summary: label, subagentProgress: { ...base.subagentProgress!, label } };
    const claimed = { alias: "local-review", fresh: true, source: "native" };
    const view = render(<>{dock(legacy)}<SubagentPart {...({ data: { type: "subagent", toolCallId: "old", name: "helper", label,
      args: { roleTurn: claimed }, result: { roleTurn: claimed }, status: "complete", calls: [] } } as unknown as ComponentProps<typeof SubagentPart>)} /></>);
    expect(view.container.querySelectorAll(".subagent-turn")).toHaveLength(0);
    expect(view.container.querySelectorAll(".process-job-runner")).toHaveLength(1);
    for (const titled of view.container.querySelectorAll("[title]")) expect(titled.getAttribute("title")).not.toMatch(/Model choice local-review/u);
  });

  it("does not leak inspect and handoff fields through a legacy generic AgentManage fallback", () => {
    const stamp = "a7".repeat(32);
    const view = render(<ToolFallback {...({ type: "tool-call", toolCallId: "check", toolName: "AgentManage", status: { type: "complete" },
      args: { id: "helper", handoff: { from: stamp, decisions: ["private step"] } }, result: JSON.stringify({ switchStamp: stamp, status: "ready" }),
    } as unknown as ComponentProps<typeof ToolFallback>)} />);
    view.container.querySelector("details")?.setAttribute("open", "");
    expect(view.container.textContent).not.toMatch(/a7a7a7a7|private step|switchStamp/u);
    expect(view.container.textContent).toContain("ready");
  });

  it("labels a foreground Antigravity delegation in the transcript", async () => {
    await page.viewport(1_440, 900);
    const view = render(<SubagentPart {...({ data: { type: "subagent", toolCallId: "call-1", name: "gemini-builder", label: "Fictional summary", status: "complete", runner: "antigravity-cli",
      pricedAs: "google:gemini-2.5-flash", costUsd: 0.0021, usage: { input: 600, output: 300, cacheRead: 400, cacheWrite: 0 },
      attribution: { requested: { model: "example-model-1", effort: "high" }, disposition: "unknown", transitions: [], retries: [] }, calls: [] } } as unknown as ComponentProps<typeof SubagentPart>)} />);
    expect(view.container.querySelector(".process-job-runner")?.textContent).toBe("Antigravity");
    expect(view.container.querySelector("[title^='Estimated from reported tokens']")).not.toBeNull();
    await capture("antigravity-foreground-desktop", view.container);
  });
});
