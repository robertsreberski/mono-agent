import { cleanup, render, screen } from "@testing-library/react";
import { page } from "@vitest/browser/context";
import { afterEach, describe, expect, it, vi } from "vitest";
import { backgroundSubagentJob } from "../test/background-subagent-fixtures";
import "../styles.css";

vi.mock("../api", async (importOriginal) => ({
  ...await importOriginal<typeof import("../api")>(),
  api: { threadJob: vi.fn() },
}));
import { api } from "../api";
import { ProcessJobPart } from "./ProcessJob";
import { ProcessJobSubagentProgress } from "./ProcessJobSubagentProgress";

const shotDirectory = import.meta.env.VITE_JOB_COMMAND_SHOTS as string | undefined;
type Props = Parameters<typeof ProcessJobPart>[0];
const job = backgroundSubagentJob();
const progress = job.subagentProgress!;
const fixture = { ...job, subagentProgress: { ...progress, revision: 91, toolCalls: 3, failedCalls: 0, recent: [
  { id: "cmd-1", toolName: "Bash", argsSummary: "cd '/synthetic/worktrees/mono-agent/job-card-command-display' && pnpm --filter @mono-agent/web test && pnpm --dir packages/web/webapp run typecheck && node scripts/check-package-architecture.mjs", status: "complete" as const },
  { id: "cmd-2", toolName: "Bash", argsSummary: "pnpm --dir packages/web/webapp run typecheck", workdir: "/synthetic/worktrees/mono-agent/job-card-command-display", status: "running" as const },
  { id: "cmd-3", toolName: "Bash", argsSummary: "echo synthetic fixture result", workdir: "/synthetic/worktrees/mono-agent/job-card-command-display", status: "complete" as const },
] } };

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("synthetic background agent job commands", () => {
  it.each([{ width: 390, height: 844 }, { width: 1280, height: 900 }])
    ("shows collapsed and expanded commands at $width px", async ({ width, height }) => {
      vi.mocked(api.threadJob).mockImplementation(() => new Promise(() => undefined));
      await page.viewport(width, height);
      const view = render(<section className="process-job-stack" style={{ width: "100%", maxWidth: 720 }}>
        <div className="process-job-stack-body"><div className="process-job-stack-list"><div className="process-job-stack-item">
          <ProcessJobPart {...({ data: { job: fixture } } as unknown as Props)} />
        </div></div></div>
      </section>);
      const card = screen.getByRole("group", { name: "Agent background job running" });
      card.setAttribute("open", "");
      const cluster = view.container.querySelector(".process-job-subagent-progress .activity-step")!;
      const directory = "/synthetic/worktrees/mono-agent/job-card-command-display";
      const meta = card.querySelector(".process-job-live-meta")!;
      const directoryLabel = meta.querySelector(".process-job-child-directory")!;
      expect(directoryLabel.textContent).toBe("job-card-command-display");
      expect(directoryLabel.getAttribute("title")).toBe(directory);
      expect(directoryLabel.getAttribute("aria-label")).toBe(`Directory: ${directory}`);
      expect(cluster.querySelector(".process-job-command-location")).toBeNull();
      expect(cluster.querySelector(".process-job-command-preview")?.textContent)
        .toBe("pnpm --dir packages/web/webapp run typecheck");
      const displayedPreview = cluster.querySelector(width === 390 ? ".process-job-command-preview-mobile" : ".process-job-command-preview")!;
      expect(displayedPreview.getAttribute("title")).toBe(directory);
      expect(displayedPreview.textContent).not.toContain("job-card-command-display");
      expect(displayedPreview.scrollWidth).toBeLessThanOrEqual(displayedPreview.clientWidth + 1);
      if (shotDirectory) await page.elementLocator(view.container.querySelector(".process-job-stack")!).screenshot({ path: `${shotDirectory}/synthetic-job-command-collapsed-${width}.png` });
      cluster.setAttribute("open", "");
      const rows = [...cluster.querySelectorAll(".subagent-step-members > li")];
      expect(rows).toHaveLength(3);
      expect(rows[0]!.querySelector(".subagent-step-member-input")?.textContent).toContain("pnpm --filter @mono-agent/web test && pnpm --dir packages/web/webapp run typecheck && node scripts/check-package-architecture.mjs");
      expect(rows[0]!.querySelector(".subagent-step-member-input")?.textContent).not.toContain("cd '/synthetic/worktrees/mono-agent/job-card-command-display'");
      expect(rows[1]!.querySelector(".subagent-step-member-input")?.textContent).toBe("pnpm --dir packages/web/webapp run typecheck");
      expect(rows[1]!.querySelector(".subagent-step-member-status")?.textContent).toBe("running");
      for (const row of rows) {
        expect(row.querySelector(".process-job-command-location")).toBeNull();
        expect(row.querySelector(".subagent-step-member-head")!.textContent).not.toContain("job-card-command-display");
        expect(row.getAttribute("title")).toBe(directory);
      }
      // Expanded, a command reads exactly as given: the first one's leading cd stays (no workdir makes it redundant),
      // while a command whose compact line already is all of it isn't repeated.
      expect(rows[0]!.querySelector(".activity-payload pre")?.textContent).toBe(fixture.subagentProgress.recent[0]!.argsSummary);
      expect(rows[1]!.querySelector(".activity-payload pre")).toBeNull();
      const call = rows[0]!.querySelector(".subagent-step-member-input")!;
      expect(getComputedStyle(call).whiteSpace).toBe("normal");
      expect(rows[0]!.querySelector(".subagent-step-member-status")!.getBoundingClientRect().right)
        .toBeCloseTo(rows[1]!.querySelector(".subagent-step-member-status")!.getBoundingClientRect().right, 0);
      if (shotDirectory) await page.elementLocator(view.container.querySelector(".process-job-stack")!).screenshot({ path: `${shotDirectory}/synthetic-job-command-expanded-${width}.png` });

      // With no running member the same cluster should describe its latest call,
      // not the earlier command (or the previously running middle call).
      cleanup();
      const settled = render(<ProcessJobSubagentProgress open progress={{ ...fixture.subagentProgress, revision: 92,
        recent: fixture.subagentProgress.recent.map((entry) => ({ ...entry, status: "complete" as const })) }} />);
      expect(settled.container.querySelector(".process-job-command-preview")?.textContent)
        .toBe("echo synthetic fixture result");
    });
});
