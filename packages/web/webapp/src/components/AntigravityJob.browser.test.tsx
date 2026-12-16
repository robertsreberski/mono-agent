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

/** The same background subagent card, from a child that ran in Antigravity CLI. */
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

describe("an Antigravity CLI background subagent in the existing job card", () => {
  it.each([
    { name: "desktop", width: 1_440, height: 1_000 },
    { name: "mobile", width: 390, height: 844 },
  ])("labels the runner, shows its named steps and an estimated cost on $name", async ({ name, width, height }) => {
    await page.viewport(width, height);
    const view = render(dock(antigravityJob(false)));
    const card = screen.getByRole("group", { name: /background job running/u });
    card.setAttribute("open", "");
    await expect.element(page.getByText("Antigravity CLI").first()).toBeVisible();
    expect(view.container.querySelector(".process-job-runner")).toHaveTextContent("Antigravity CLI");
    expect(view.container.textContent).toContain("gemini-builder");
    expect(view.container.textContent).not.toContain("secret");
    await capture(`antigravity-job-running-${name}`, view.container.querySelector(".process-job-stack")!);

    cleanup();
    const done = render(dock(antigravityJob(true)));
    screen.getByRole("group", { name: /background job succeeded/u }).setAttribute("open", "");
    const cost = done.container.querySelector("[title^='Estimated from reported tokens at google:gemini-2.5-flash rates']");
    expect(cost).not.toBeNull();
    expect(done.container.querySelector(".process-job-runner")).toHaveTextContent("Antigravity CLI");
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

  it("labels a foreground Antigravity delegation in the transcript", async () => {
    await page.viewport(1_440, 900);
    const view = render(<SubagentPart {...({ data: { type: "subagent", toolCallId: "call-1", name: "gemini-builder", label: "Fictional summary", status: "complete", runner: "antigravity-cli",
      pricedAs: "google:gemini-2.5-flash", costUsd: 0.0021, usage: { input: 600, output: 300, cacheRead: 400, cacheWrite: 0 },
      attribution: { requested: { model: "example-model-1", effort: "high" }, disposition: "unknown", transitions: [], retries: [] }, calls: [] } } as unknown as ComponentProps<typeof SubagentPart>)} />);
    expect(view.container.querySelector(".process-job-runner")).toHaveTextContent("Antigravity CLI");
    expect(view.container.querySelector("[title^='Estimated from reported tokens']")).not.toBeNull();
    await capture("antigravity-foreground-desktop", view.container);
  });
});
