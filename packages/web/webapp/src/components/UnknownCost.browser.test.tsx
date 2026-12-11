import { fireEvent, render, screen, within } from "@testing-library/react";
import type { DataMessagePartProps } from "@assistant-ui/react";
import { page } from "@vitest/browser/context";
import { expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { agent, project, thread } from "../test/fixtures";
import { backgroundSubagentJob } from "../test/background-subagent-fixtures";
import { RunningSection } from "./dashboard/RunningSection";
import { ProjectPage } from "./project/ProjectPage";
import { ContextDisplay } from "./assistant-ui/ContextDisplay";
import { SubagentPart } from "./Subagent";
import { ProcessJobPart } from "./ProcessJob";
import "../styles.css";

vi.mock("../console-store", () => ({ useConsoleStore: () => ({
  agents: [], closeProject: () => undefined, createThread: async () => undefined, creatingThread: false,
  hasMoreProjectMembers: false, loadMoreProjectMembers: async () => undefined, openProjectById: () => undefined,
  projectMembers: [], projectMembersError: null, projectMembersLoading: false, selectionError: null,
  selectionLoading: false, unreadThreadIds: new Set<string>(),
}) }));
vi.mock("./dashboard/DashboardFooter", () => ({ DashboardFooter: () => null }));
vi.mock("@assistant-ui/react", async (importOriginal) => ({
  ...await importOriginal<typeof import("@assistant-ui/react")>(),
  ThreadListPrimitive: { Root: ({ children }: { readonly children: ReactNode }) => <div>{children}</div>, Items: () => null },
}));

it.each([[390, 844], [1280, 900]])("renders synthetic dashboard, job and month costs with a priced floor at %i x %i", async (width, height) => {
  await page.viewport(width, height);
  const source = agent("synthetic", { label: "Synthetic agent" });
  const active = thread("synthetic-run", "synthetic", { title: "Synthetic unknown run", runState: {
    status: "running", activity: { toolCallCount: 9, phase: "working", cumulativeUsd: null, knownCostUsd: 3 },
  } });
  const finished = backgroundSubagentJob(true);
  const job = { ...finished, subagentProgress: { ...finished.subagentProgress!, costUsd: null, knownCostUsd: 0.75 } };
  const view = render(<main style={{ width: "100%", maxWidth: 800, margin: "auto", padding: 16 }}><h1>Synthetic unknown-cost states</h1>
    <RunningSection groups={[{ agent: source, threads: [active] }]} expandedAgentIds={new Set<string>()}
      onToggleAgent={() => undefined} onOpen={() => undefined} />
    <ProcessJobPart {...({ data: { type: "process-job", job } } as unknown as DataMessagePartProps)} />
    <ProjectPage project={project("synthetic-project", "synthetic", { name: "Synthetic project", monthUsd: null, monthKnownUsd: 3 })} />
  </main>);
  // Running card: the unknown total's priced part is one "$X+ so far" figure, never a second "Known cost" line.
  const card = screen.getByRole("button", { name: /Open Synthetic unknown run/u });
  expect(card.querySelector(".running-card-status")).toHaveTextContent(/^Working · 9 tool calls · \$3\.00\+ so far/u);
  expect(within(card).getByText("$3.00+ so far")).toBeVisible();
  expect(within(card).getByText("$3.00+ so far")).toHaveAttribute("aria-hidden", "true");
  expect(within(card).getByText("at least $3.00 so far, some cost unknown")).toHaveClass("sr-only");
  expect(within(card).getByText("$3.00+ so far").parentElement).toHaveAttribute("title", "at least $3.00 so far, some cost unknown");
  // Job card: the same rule on its settled detail line.
  fireEvent.click(view.container.querySelector(".process-job-card > summary")!);
  const jobMeta = view.container.querySelector<HTMLElement>(".process-job-live-meta")!;
  expect(within(jobMeta).getByText("$0.75+")).toBeVisible();
  expect(within(jobMeta).getByText("at least $0.75, some cost unknown")).toHaveClass("sr-only");
  // Project month: the same statement, with its own cost-basis title.
  expect(screen.getByText("$3.00+ this month")).toBeVisible();
  expect(screen.getByText("at least $3.00 this month, some cost unknown")).toHaveClass("sr-only");
  expect(document.body).not.toHaveTextContent(/Known cost|priced so far|≥/u);
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
  const shots = import.meta.env.VITE_UNKNOWN_COST_SHOTS;
  if (typeof shots === "string") await page.screenshot({ path: `${shots}/synthetic-priced-floor-running-job-project-${width}x${height}.png` });
});

it.each([[390, 844], [1440, 1000]])("renders a synthetic priced parent and unknown child at %i x %i", async (width, height) => {
  await page.viewport(width, height);
  render(<main style={{ width: "100%", maxWidth: 800, margin: "auto", padding: 16 }}>
    <h1>Synthetic priced parent, unknown child</h1>
    <ContextDisplay context={{ status: "unavailable" }} totals={{ total: { costUsd: null, knownCostUsd: 3 },
      subagents: { runs: 1, costUsd: null }, byModel: [], computedAt: "2026-01-01T00:00:00Z" }} />
    <SubagentPart type="data" name="subagent" status={{ type: "complete" }} data={{ type: "subagent", name: "Synthetic helper",
      status: "complete", costUsd: null, calls: [], result: "Synthetic reply" }} />
  </main>);
  expect(screen.getByText(/cost unknown/)).toBeVisible();
  expect(screen.getByRole("button", { name: /^Context usage:/ })).toHaveAccessibleName(expect.stringContaining("Estimated cost at least $3.00, some cost unknown."));
  fireEvent.click(screen.getByRole("button", { name: /^Context usage:/ }));
  expect(await screen.findByText("$3.00+")).toBeVisible();
  expect(screen.queryByText(/Known cost/u)).toBeNull();
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
  const shots = import.meta.env.VITE_UNKNOWN_COST_SHOTS;
  if (typeof shots === "string") await page.screenshot({ path: `${shots}/synthetic-priced-parent-unknown-child-${width}x${height}.png` });
});
